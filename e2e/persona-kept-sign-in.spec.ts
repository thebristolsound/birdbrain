import { test, expect, type ElectronApplication, type Page } from '@playwright/test'
import { access, mkdir, mkdtemp, readdir, readFile, rename, rm, writeFile } from 'fs/promises'
import { join } from 'path'
import { tmpdir } from 'os'
import type { BirdbrainAPI } from '@shared/birdbrainApi'
// @ts-expect-error - build script with no type declarations; the tsconfigs exclude scripts/
import { prepareProfile } from '../scripts/dev-seed/profile.mjs'
import { launchBirdbrain, readyPage } from './fixtures/electronApp'

// One start on an empty database, as after the database file went missing, keeps the sign-in of
// every Persona (#1628): the cookies in its Electron partition and its launched browser profiles.
// When the database comes back, the Persona is signed in as before.

const DB_FILES = ['birdbrain.db', 'birdbrain.db-wal', 'birdbrain.db-shm']

const exists = (path: string): Promise<boolean> =>
  access(path).then(
    () => true,
    () => false
  )

async function importPersona(
  app: ElectronApplication,
  page: Page,
  cookieFile: string
): Promise<string> {
  await app.evaluate(({ dialog }, path) => {
    dialog.showOpenDialog = () => Promise.resolve({ canceled: false, filePaths: [path] })
  }, cookieFile)
  return page.evaluate(async () => {
    const { birdbrain } = window as unknown as { birdbrain: BirdbrainAPI }
    const { id } = await birdbrain.persona.create({ label: 'Harbor Desk' })
    const imported = await birdbrain.persona.import(id)
    if (imported?.accepted !== 1) throw new Error(`import accepted ${imported?.accepted}`)
    return id
  })
}

const describePersona = (page: Page, id: string) =>
  page.evaluate(
    (personaId) =>
      (window as unknown as { birdbrain: BirdbrainAPI }).birdbrain.persona.describe(personaId),
    id
  )

test('a Persona stays signed in after one start on an empty database', async () => {
  test.setTimeout(120_000)
  const tempDir = await mkdtemp(join(tmpdir(), 'birdbrain-kept-sign-in-'))
  const userData = join(tempDir, 'user-data')
  const aside = join(tempDir, 'aside')
  await mkdir(userData)
  await mkdir(aside)
  const cookieFile = join(tempDir, 'cookies.json')
  await writeFile(
    cookieFile,
    JSON.stringify([
      {
        domain: '127.0.0.1',
        hostOnly: true,
        httpOnly: true,
        name: 'bb_persona',
        value: 'harbor-desk-cookie',
        path: '/',
        sameSite: 'lax',
        secure: false,
        session: false,
        expirationDate: 4102444800
      }
    ])
  )
  await prepareProfile(userData, { operatorName: 'E2E Test Operator', completedOnboarding: false })
  // Sharing off also keeps the database beside the session folders, where the startup sweep runs.
  const launch = () => launchBirdbrain(userData, { BIRDBRAIN_E2E_SHARING_OFF: '1' })
  let app = await launch()
  try {
    let page = await readyPage(app)
    const personaId = await importPersona(app, page, cookieFile)
    const signIn = await describePersona(page, personaId)
    expect(signIn.count).toBe(1)
    const browsers = join(userData, 'launched-browsers')
    const marker = join(browsers, `persona-${personaId}`, 'marker.txt')
    await mkdir(join(browsers, `persona-${personaId}`), { recursive: true })
    await writeFile(marker, 'kept')
    await mkdir(join(browsers, 'session-old'))
    await app.close()

    for (const name of DB_FILES) {
      if (await exists(join(userData, name))) await rename(join(userData, name), join(aside, name))
    }
    app = await launch()
    page = await readyPage(app)
    const personas = await page.evaluate(() =>
      (window as unknown as { birdbrain: BirdbrainAPI }).birdbrain.persona.list()
    )
    expect(personas).toEqual([])
    // The startup sweep ran: the throwaway profile of an earlier run is gone.
    expect(await exists(join(browsers, 'session-old'))).toBe(false)
    await app.close()

    for (const name of DB_FILES) await rm(join(userData, name), { force: true })
    for (const name of await readdir(aside)) await rename(join(aside, name), join(userData, name))
    app = await launch()
    page = await readyPage(app)
    expect(await describePersona(page, personaId)).toEqual(signIn)
    expect(await readFile(marker, 'utf8')).toBe('kept')
  } finally {
    await app.close().catch(() => {})
    await rm(tempDir, { recursive: true, force: true }).catch(() => {})
  }
})
