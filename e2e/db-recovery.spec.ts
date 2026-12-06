import { test, expect, type ElectronApplication } from '@playwright/test'
import { mkdtemp, readdir, rm, stat, writeFile } from 'fs/promises'
import { join } from 'path'
import { tmpdir } from 'os'
import { launchBirdbrain } from './fixtures/electronApp'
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
})
