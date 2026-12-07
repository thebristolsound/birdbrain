import { test, expect, type ElectronApplication } from '@playwright/test'
import { access, mkdtemp, readFile, readdir, rm, stat, writeFile } from 'fs/promises'
import { join } from 'path'
import { tmpdir } from 'os'
import { launchBirdbrain, readyPage } from './fixtures/electronApp'
// @ts-expect-error - build script with no type declarations; the tsconfigs exclude scripts/
import { prepareProfile } from '../scripts/dev-seed/profile.mjs'

// The check startup runs before it opens the database (#1739). A file that is present and
// is not a database must reach the recovery window and never the migration, which would
// build an empty schema in it. No unit test reaches that line of src/main/index.ts.

test.describe('Startup on an unreadable database', () => {
  let userData: string
  let app: ElectronApplication | undefined

  test.beforeEach(async () => {
    userData = await mkdtemp(join(tmpdir(), 'birdbrain-recovery-'))
    await prepareProfile(userData, { operatorName: 'E2E Test Operator' })
  })

  test.afterEach(async () => {
    await app?.close().catch(() => {})
    await rm(userData, { recursive: true, force: true })
  })

  test('opens the recovery window and leaves a zero-byte file as it was', async () => {
    const dbPath = join(userData, 'birdbrain.db')
    await writeFile(dbPath, '')
    const databaseFiles = async (): Promise<string[]> =>
      (await readdir(userData)).filter((name) => name.startsWith('birdbrain.db'))

    app = await launchBirdbrain(userData)
    const page = await app.firstWindow()

    await expect(page.getByTestId('db-recovery')).toBeVisible()
    expect(page.url()).toContain('recovery.html')
    await expect(
      page.getByRole('heading', { name: 'Birdbrain could not read its database' })
    ).toBeVisible()
    // The main window never opened, and nothing migrated the file or opened it for writing.
    expect(app.windows()).toHaveLength(1)
    expect((await stat(dbPath)).size).toBe(0)
    expect(await databaseFiles()).toEqual(['birdbrain.db'])

    const closed = app.waitForEvent('close')
    await page.getByRole('button', { name: 'Quit' }).click()
    await closed
    expect((await stat(dbPath)).size).toBe(0)
    expect(await databaseFiles()).toEqual(['birdbrain.db'])
  })

  // The marker of a restore that ended a recovery (#2390 review): the file may pass the
  // check by the next launch, and the window opens all the same.
  test('opens the recovery window on a database that reads when a restore ended earlier', async () => {
    const dbPath = join(userData, 'birdbrain.db')
    const marker = `${dbPath}.restore-ended`
    const present = (path: string): Promise<boolean> =>
      access(path).then(
        () => true,
        () => false
      )
    // A first launch makes the database this launch would otherwise open.
    app = await launchBirdbrain(userData)
    await readyPage(app)
    await app.close()
    const body = JSON.stringify({
      version: 1,
      keptCopy: 'unreadable-database-2026-12-06T10-00-00-000Z.db'
    })
    await writeFile(marker, body)

    app = await launchBirdbrain(userData)
    const page = await app.firstWindow()
    await expect(page.getByRole('heading', { name: 'An earlier restore failed' })).toBeVisible()
    expect(page.url()).toContain('recovery.html')
    expect(app.windows()).toHaveLength(1)
    await expect(page.getByText('Birdbrain did not find this copy.')).toBeVisible()
    const closed = app.waitForEvent('close')
    // The app can be gone before the click reports back, which rejects the click.
    await page
      .getByRole('button', { name: 'Quit' })
      .click()
      .catch(() => {})
    await closed
    // Quitting is not the operator's choice, so the next launch asks again.
    expect(await readFile(marker, 'utf8')).toBe(body)

    app = await launchBirdbrain(userData)
    const again = await app.firstWindow()
    const mainWindow = app.waitForEvent('window')
    await again.getByRole('button', { name: 'Start on the file as it is' }).click()
    await again.getByRole('button', { name: 'Start', exact: true }).click()
    await (await mainWindow).waitForSelector('[data-testid="app-ready"]', { timeout: 30_000 })
    expect(await present(marker)).toBe(false)
  })
})
