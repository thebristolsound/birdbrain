import { test, expect, type ElectronApplication, type Page } from '@playwright/test'
import { createHash } from 'crypto'
import {
  access,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  rm,
  stat,
  symlink,
  writeFile
} from 'fs/promises'
import { join } from 'path'
import { tmpdir } from 'os'
import type { LogEntry } from '@shared/types'
import { launchBirdbrain, readyPage } from './fixtures/electronApp'
// @ts-expect-error - build script with no type declarations; the tsconfigs exclude scripts/
import { prepareProfile } from '../scripts/dev-seed/profile.mjs'

const present = (path: string): Promise<boolean> =>
  access(path).then(
    () => true,
    () => false
  )

// What startup logged about the database, oldest first. The log holds one entry a line, and is
// written on a timer: quit the app first, which writes it out.
const startupCodes = async (userData: string): Promise<string[]> =>
  (await readFile(join(userData, 'logs', 'birdbrain.log'), 'utf8'))
    .split('\n')
    .filter(Boolean)
    .map((line) => (JSON.parse(line) as LogEntry).code as string)
    .filter((code) => code.startsWith('db.startup_'))

// Leaves at `path` the file a first launch leaves when it stops before its first table. It is
// made from a running app, which has the SQLite that Electron loads.
const leaveUnfinishedDatabase = async (path: string): Promise<void> => {
  const maker = await mkdtemp(join(tmpdir(), 'birdbrain-maker-'))
  let app: ElectronApplication | undefined
  try {
    await prepareProfile(maker, { operatorName: 'E2E Test Operator' })
    app = await launchBirdbrain(maker)
    await readyPage(app)
    const pageSize = await app.evaluate((_electron, path) => {
      const { createRequire } = process.getBuiltinModule('module')
      const Database = createRequire(process.execPath)(
        'better-sqlite3'
      ) as typeof import('better-sqlite3')
      const db = new Database(path)
      try {
        db.pragma('journal_mode = WAL')
        return db.pragma('page_size', { simple: true })
      } finally {
        db.close()
      }
    }, path)
    expect((await stat(path)).size).toBe(pageSize)
  } finally {
    await app?.close().catch(() => {})
    await rm(maker, { recursive: true, force: true })
  }
}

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

  // #2391. The file a first launch leaves when it stops before its first table.
  test('finishes a first launch that stopped before its first table', async () => {
    test.setTimeout(120_000)
    const profile = await mkdtemp(join(tmpdir(), 'birdbrain-unfinished-'))
    try {
      await prepareProfile(profile, { operatorName: 'E2E Test Operator' })
      const dbPath = join(profile, 'birdbrain.db')
      await leaveUnfinishedDatabase(dbPath)

      app = await launchBirdbrain(profile)
      expect((await readyPage(app)).url()).not.toContain('recovery.html')
      const cases = await app.evaluate((_electron, path) => {
        const { createRequire } = process.getBuiltinModule('module')
        const Database = createRequire(process.execPath)(
          'better-sqlite3'
        ) as typeof import('better-sqlite3')
        const db = new Database(path, { readonly: true })
        try {
          return db.prepare('SELECT id FROM cases').all()
        } finally {
          db.close()
        }
      }, dbPath)
      expect(cases).toEqual([])
      await app.close()
      expect(await startupCodes(profile)).toEqual(['db.startup_first_launch_finished'])

      app = await launchBirdbrain(profile)
      expect((await readyPage(app)).url()).not.toContain('recovery.html')
      await app.close()
      expect(await startupCodes(profile)).toEqual(['db.startup_first_launch_finished'])
    } finally {
      await app?.close().catch(() => {})
      await rm(profile, { recursive: true, force: true })
    }
  })
})

// #2391. The same file beside what startup must look at before it builds the database.
test.describe('Startup on an unfinished first launch', () => {
  test.setTimeout(120_000)

  // Bytes SQLite does not take for a log: it ignores them, and writes over them.
  const LOST_LOG = Buffer.alloc(8192, 'a log that does not check out ')

  let userData: string
  let dbPath: string
  let app: ElectronApplication | undefined

  test.beforeEach(async () => {
    userData = await mkdtemp(join(tmpdir(), 'birdbrain-unfinished-'))
    dbPath = join(userData, 'birdbrain.db')
  })

  test.afterEach(async () => {
    await app?.close().catch(() => {})
    await rm(userData, { recursive: true, force: true })
  })

  test('keeps a log that holds bytes before it builds the database', async () => {
    await prepareProfile(userData, { operatorName: 'E2E Test Operator' })
    await leaveUnfinishedDatabase(dbPath)
    await writeFile(`${dbPath}-wal`, LOST_LOG)

    app = await launchBirdbrain(userData)
    expect((await readyPage(app)).url()).not.toContain('recovery.html')

    const copies = join(userData, 'db-snapshots')
    const logs = (await present(copies))
      ? (await readdir(copies)).filter((name) => /^unreadable-database-.*\.db-wal$/.test(name))
      : []
    expect(logs).toHaveLength(1)
    expect((await readFile(join(copies, logs[0]))).equals(LOST_LOG)).toBe(true)
    await app.close()
    expect(await startupCodes(userData)).toEqual([
      'db.startup_log_kept',
      'db.startup_first_launch_finished'
    ])
  })

  // Startup does not copy a log beside the file a link points at, so this one is never kept.
  test('builds nothing and opens the recovery window when the log cannot be kept', async () => {
    await prepareProfile(userData, { operatorName: 'E2E Test Operator' })
    const elsewhere = join(userData, 'elsewhere')
    await mkdir(elsewhere)
    const target = join(elsewhere, 'birdbrain.db')
    await leaveUnfinishedDatabase(target)
    await writeFile(`${target}-wal`, LOST_LOG)
    await symlink(target, dbPath)
    const blank = await readFile(target)

    app = await launchBirdbrain(userData)
    const page = await app.firstWindow()

    await expect(
      page.getByRole('heading', { name: 'Birdbrain could not read its database' })
    ).toBeVisible()
    expect(page.url()).toContain('recovery.html')
    expect(app.windows()).toHaveLength(1)
    expect((await readFile(target)).equals(blank)).toBe(true)
    expect((await readFile(`${target}-wal`)).equals(LOST_LOG)).toBe(true)
    expect(await present(join(userData, 'db-snapshots'))).toBe(false)

    // Quitting writes the log out. The app can be gone before the click reports back.
    const closed = app.waitForEvent('close')
    await page
      .getByRole('button', { name: 'Quit' })
      .click()
      .catch(() => {})
    await closed
    expect((await readFile(target)).equals(blank)).toBe(true)
    expect(await startupCodes(userData)).toEqual([
      'db.startup_recovery_failed',
      'db.startup_unreadable'
    ])
  })

  // The settings file is written after the database is built, so this launch leaves none.
  test('opens as a new installation does when there is no settings file', async () => {
    await prepareProfile(userData)
    await leaveUnfinishedDatabase(dbPath)
    expect(await present(join(userData, 'settings.json'))).toBe(false)

    app = await launchBirdbrain(userData)
    const page = await readyPage(app)

    expect(page.url()).not.toContain('recovery.html')
    await expect(page.locator('[data-testid="tour-screen"]')).toContainText('demo case')
    await app.close()
    expect(await startupCodes(userData)).toEqual(['db.startup_first_launch_finished'])
  })
})

// #429. The database file goes missing while the app is closed and a copy of it is stored.
test.describe('Startup with the database file gone', () => {
  test.setTimeout(120_000)

  let userData: string
  let dbPath: string
  let copies: string
  let app: ElectronApplication | undefined

  // Runs `sql` on the database, from the main process, which has the SQLite that Electron loads.
  const query = (sql: string): Promise<unknown[]> =>
    app!.evaluate(
      (_electron, { from, sql }) => {
        const { createRequire } = process.getBuiltinModule('module')
        const Database = createRequire(process.execPath)(
          'better-sqlite3'
        ) as typeof import('better-sqlite3')
        const db = new Database(from)
        try {
          const statement = db.prepare(sql)
          if (statement.reader) return statement.all()
          statement.run()
          return []
        } finally {
          db.close()
        }
      },
      { from: dbPath, sql }
    )

  // The bytes of every file in the copies folder, by name.
  const copyDigests = async (): Promise<Record<string, string>> => {
    const digests: Record<string, string> = {}
    for (const name of await readdir(copies)) {
      digests[name] = createHash('sha256')
        .update(await readFile(join(copies, name)))
        .digest('hex')
    }
    return digests
  }

  // Quits from the recovery window. The app can be gone before the click reports back.
  const quit = async (page: Page): Promise<void> => {
    const closed = app!.waitForEvent('close')
    await page
      .getByRole('button', { name: 'Quit' })
      .click()
      .catch(() => {})
    await closed
  }

  const openRecovery = async (): Promise<Page> => {
    app = await launchBirdbrain(userData)
    const page = await app.firstWindow()
    await expect(
      page.getByRole('heading', { name: 'Birdbrain could not find its database' })
    ).toBeVisible()
    expect(page.url()).toContain('recovery.html')
    expect(app.windows()).toHaveLength(1)
    expect(await present(dbPath)).toBe(false)
    return page
  }

  test.beforeEach(async () => {
    userData = await mkdtemp(join(tmpdir(), 'birdbrain-missing-'))
    dbPath = join(userData, 'birdbrain.db')
    copies = join(userData, 'db-snapshots')
    await prepareProfile(userData, { operatorName: 'E2E Test Operator' })
    app = await launchBirdbrain(userData)
    await readyPage(app)
    await query(
      `INSERT INTO cases (id, name, created_at, updated_at) VALUES
       ('in-the-copy', 'In the copy', '2026-12-01T09:00:00.000Z', '2026-12-01T09:00:00.000Z')`
    )
    await mkdir(copies)
    const [{ user_version: version }] = (await query('PRAGMA user_version')) as Array<{
      user_version: number
    }>
    const name = `pre-migration-v${version}-to-v${version + 1}-2026-12-01T10-00-00-000Z.db`
    await query(`VACUUM INTO '${join(copies, name)}'`)
    await app.close()
    for (const suffix of ['', '-wal', '-shm']) await rm(`${dbPath}${suffix}`, { force: true })
  })

  test.afterEach(async () => {
    await app?.close().catch(() => {})
    await rm(userData, { recursive: true, force: true })
  })

  test('creates no database until a copy is restored', async () => {
    const before = await copyDigests()
    expect(Object.keys(before)).toHaveLength(1)

    await quit(await openRecovery())
    expect((await readdir(userData)).filter((name) => name.startsWith('birdbrain.db'))).toEqual([])
    expect(await copyDigests()).toEqual(before)

    const page = await openRecovery()
    const mainWindow = app!.waitForEvent('window')
    await page.getByRole('button', { name: 'Restore' }).click()
    await page.getByRole('button', { name: 'Restore' }).click()
    await (await mainWindow).waitForSelector('[data-testid="app-ready"]', { timeout: 30_000 })
    expect(await present(dbPath)).toBe(true)
    expect(await query('SELECT id FROM cases')).toEqual([{ id: 'in-the-copy' }])
    expect(await copyDigests()).toEqual(before)
    // One launch that was quit, and the one that restored.
    expect(await startupCodes(userData)).toEqual([
      'db.startup_missing',
      'db.startup_missing',
      'db.startup_restored'
    ])
  })

  test('starts with an empty database once the operator confirms it', async () => {
    const before = await copyDigests()
    const page = await openRecovery()
    const mainWindow = app!.waitForEvent('window')
    await page.getByRole('button', { name: 'Start with an empty database' }).click()
    await page.getByRole('button', { name: 'Start', exact: true }).click()
    await (await mainWindow).waitForSelector('[data-testid="app-ready"]', { timeout: 30_000 })
    expect(await present(dbPath)).toBe(true)
    expect(await query('SELECT id FROM cases')).toEqual([])
    expect(await copyDigests()).toEqual(before)
    expect(await startupCodes(userData)).toEqual(['db.startup_missing', 'db.startup_started_empty'])
    await app!.close()

    app = await launchBirdbrain(userData)
    expect((await readyPage(app)).url()).not.toContain('recovery.html')
    expect(await copyDigests()).toEqual(before)
  })
})
