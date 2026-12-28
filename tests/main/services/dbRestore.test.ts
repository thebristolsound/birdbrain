import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import {
  closeSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  truncateSync,
  writeFileSync,
  writeSync
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import Database from 'better-sqlite3'

// The rename is the one step that touches the live database, and its failures
// (antivirus holding the file on Windows, a rename that leaves the target
// damaged) cannot be provoked with real files on Linux. So it is wrapped:
// by default it passes straight through, and a test opts in by supplying a
// fault for the target it acts on.
const fsHooks = vi.hoisted(() => ({
  renameFault: null as null | ((to: string) => Error | null),
  renameCalls: 0,
  statFault: null as null | ((path: string) => Error | null),
  copyFault: null as null | ((to: string) => Error | null)
}))

vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>()
  return {
    ...actual,
    // The copy of the live database a restore saves first (#1740), which a full disk stops.
    copyFileSync: (from: string, to: string, mode?: number) => {
      const fault = fsHooks.copyFault?.(to)
      if (fault) throw fault
      return actual.copyFileSync(from, to, mode)
    },
    renameSync: (from: string, to: string) => {
      fsHooks.renameCalls++
      const fault = fsHooks.renameFault?.(to)
      if (fault) throw fault
      return actual.renameSync(from, to)
    },
    // A permission error on the picked file, which a root test runner cannot
    // provoke with modes.
    statSync: ((path: string, options?: { bigint?: boolean }) => {
      const fault = fsHooks.statFault?.(path)
      if (fault) throw fault
      return actual.statSync(path, options)
    }) as typeof actual.statSync
  }
})

// Likewise the re-open and the scratch migration, for the outcomes no real file
// produces once it has passed the checks.
const coreHooks = vi.hoisted(() => ({
  failInit: false,
  afterMigrate: null as null | ((path: string) => void)
}))

vi.mock('@main/services/db/core', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@main/services/db/core')>()
  return {
    ...actual,
    initDatabase: async (path: string) => {
      if (coreHooks.failInit) {
        coreHooks.failInit = false
        throw new Error('injected initDatabase failure')
      }
      return actual.initDatabase(path)
    },
    migrateFile: async (path: string) => {
      await actual.migrateFile(path)
      coreHooks.afterMigrate?.(path)
    }
  }
})

import { closeDatabase, getDb, initDatabase, LATEST_SCHEMA_VERSION } from '@main/services/db/core'
import { createCase, getCase } from '@main/services/db/caseRepo'
import {
  listSnapshots,
  listStoredSnapshots,
  SNAPSHOT_RETENTION,
  snapshotDirFor
} from '@main/services/db/dbSnapshots'
import { isLiveDatabaseFile, restoreDatabase, scratchPathFor } from '@main/services/db/dbRestore'
import { startupDatabaseState } from '@main/services/db/dbStartupRecovery'
import { logger } from '@main/services/logger'

let dir: string
let dbPath: string

function errno(code: string): Error {
  return Object.assign(new Error(`injected ${code}`), { code })
}

// A copy of the live database as it is now: a real Birdbrain schema.
async function backupTo(name: string): Promise<string> {
  const path = join(dir, name)
  await getDb().backup(path)
  return path
}

function setUserVersion(path: string, version: number): void {
  const conn = new Database(path)
  try {
    conn.pragma(`user_version = ${version}`)
  } finally {
    conn.close()
  }
}

// Anything at `birdbrain.db.<something>` is a second copy of the database:
// the staging folder, or something renamed aside. `-wal`/`-shm` belong to the
// open connection and are not counted.
function dottedSiblings(): string[] {
  return readdirSync(dir).filter((f) => f.startsWith('birdbrain.db.'))
}

// Three snapshots of the operator's own database, already in the live folder:
// a full retention set, so one more snapshot there would evict the oldest.
const SEEDED_SNAPSHOTS = [
  'pre-migration-v30-to-v37-2026-03-01T00-00-00-000Z.db',
  'pre-migration-v30-to-v37-2026-02-01T00-00-00-000Z.db',
  'pre-migration-v30-to-v37-2026-01-01T00-00-00-000Z.db'
]

function seedSnapshots(): void {
  const snapshots = snapshotDirFor(dbPath)
  mkdirSync(snapshots, { recursive: true })
  for (const name of SEEDED_SNAPSHOTS) writeFileSync(join(snapshots, name), 'a snapshot')
}

function snapshotNames(): string[] {
  return listStoredSnapshots(dbPath).map(({ fileName }) => fileName)
}

function updateCopies(): string[] {
  return listStoredSnapshots(dbPath)
    .filter(({ kind }) => kind === 'pre-migration')
    .map(({ fileName }) => fileName)
}

function restoreCopies(): string[] {
  return listStoredSnapshots(dbPath)
    .filter(({ kind }) => kind === 'before-restore')
    .map(({ fileName }) => fileName)
}

function caseNamesAt(path: string): string[] {
  const conn = new Database(path, { readonly: true, fileMustExist: true })
  try {
    return (conn.prepare('SELECT name FROM cases').all() as Array<{ name: string }>).map(
      ({ name }) => name
    )
  } finally {
    conn.close()
  }
}

// The cases a stored copy holds, read from the file itself.
function caseNamesIn(fileName: string): string[] {
  return caseNamesAt(join(snapshotDirFor(dbPath), fileName))
}

// The cases the live database's main file holds on its own, without its write-ahead log.
function caseNamesInMainFile(): string[] {
  const mainOnly = join(dir, 'main-file-only.db')
  copyFileSync(dbPath, mainOnly)
  try {
    return caseNamesAt(mainOnly)
  } finally {
    for (const suffix of ['', '-wal', '-shm']) rmSync(`${mainOnly}${suffix}`, { force: true })
  }
}

// A committed case the main file does not hold yet. The log is emptied into the main file first,
// so that file holds the schema, and nothing checkpoints the case into it afterwards.
function createCaseOnlyInTheLog(name: string): ReturnType<typeof createCase> {
  getDb().pragma('wal_checkpoint(TRUNCATE)')
  getDb().pragma('wal_autocheckpoint = 0')
  const created = createCase({ name })
  expect(statSync(`${dbPath}-wal`).size).toBeGreaterThan(0)
  expect(caseNamesInMainFile()).not.toContain(name)
  return created
}

async function olderBackup(): Promise<string> {
  const older = await backupTo('older.db')
  setUserVersion(older, LATEST_SCHEMA_VERSION - 1)
  return older
}

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), 'bb-file-restore-'))
  dbPath = join(dir, 'birdbrain.db')
  await initDatabase(dbPath)
})

afterEach(() => {
  fsHooks.renameFault = null
  fsHooks.renameCalls = 0
  fsHooks.statFault = null
  fsHooks.copyFault = null
  coreHooks.failInit = false
  coreHooks.afterMigrate = null
  vi.restoreAllMocks()
  closeDatabase()
  rmSync(dir, { recursive: true, force: true })
})

describe('restoreDatabase from a file', () => {
  it('replaces the live database with the chosen backup and re-opens it', async () => {
    const before = createCase({ name: 'Before the backup' })
    const backup = await backupTo('backup.db')
    const after = createCase({ name: 'After the backup' })

    const outcome = await restoreDatabase({ kind: 'file', path: backup }, { dbPath })

    expect(outcome).toMatchObject({ status: 'restored' })
    expect(getCase(before.id)).toMatchObject({ name: 'Before the backup' })
    expect(getCase(after.id)).toBeUndefined()
    expect(dottedSiblings()).toEqual([])
    // The chosen file itself is left where it was.
    expect(existsSync(backup)).toBe(true)
  })

  // #1740: the database a restore replaces is saved first, as a listed copy that holds what the
  // restore took out of the app.
  it('saves a copy of the database it replaces into the snapshot folder', async () => {
    const backup = await backupTo('backup.db')
    createCaseOnlyInTheLog('Only in the replaced database')

    const outcome = await restoreDatabase({ kind: 'file', path: backup }, { dbPath })

    const [copy] = listSnapshots(dbPath)
    expect(outcome).toEqual({ status: 'restored', savedCopy: copy.fileName })
    expect(copy).toMatchObject({
      kind: 'before-restore',
      fromVersion: LATEST_SCHEMA_VERSION,
      toVersion: null
    })
    expect(copy.fileName).toMatch(
      new RegExp(`^before-restore-v${LATEST_SCHEMA_VERSION}-\\d{4}-\\d{2}-\\d{2}T[\\d-]+Z\\.db$`)
    )
    // Nothing but the copy: its staging name is gone, and so are the read-back's sidecars.
    expect(readdirSync(snapshotDirFor(dbPath))).toEqual([copy.fileName])
    expect(caseNamesIn(copy.fileName)).toContain('Only in the replaced database')
  })

  it('refuses when the copy cannot be saved, leaving a checkpointed database byte-identical', async () => {
    const warn = vi.spyOn(logger, 'warn')
    const backup = await backupTo('backup.db')
    const kept = createCase({ name: 'Kept' })
    getDb().pragma('wal_checkpoint(TRUNCATE)')
    const bytesBefore = readFileSync(dbPath)
    fsHooks.copyFault = (to) =>
      to.startsWith(join(snapshotDirFor(dbPath), 'before-restore-')) ? errno('ENOSPC') : null

    const outcome = await restoreDatabase({ kind: 'file', path: backup }, { dbPath })

    expect(outcome).toEqual({ status: 'copy_not_saved', failure: 'disk-full' })
    expect(readFileSync(dbPath).equals(bytesBefore)).toBe(true)
    expect(getCase(kept.id)).toMatchObject({ name: 'Kept' })
    expect(readdirSync(snapshotDirFor(dbPath))).toEqual([])
    expect(dottedSiblings()).toEqual([])
    expect(
      warn.mock.calls.map(([, code, , err]) => [code, (err as { code?: string }).code])
    ).toEqual([['db.restore_rejected', 'ENOSPC']])
  })

  // Review of #2424, S1. The in-use check folds the write-ahead log into the main file before the
  // copy is tried, as it did before #1740, so the main file's bytes change and no write is lost.
  it('refuses when the copy cannot be saved with writes still in the write-ahead log, losing none', async () => {
    const backup = await backupTo('backup.db')
    const kept = createCase({ name: 'Kept' })
    const logged = createCaseOnlyInTheLog('Only in the write-ahead log')
    fsHooks.copyFault = (to) =>
      to.startsWith(join(snapshotDirFor(dbPath), 'before-restore-')) ? errno('ENOSPC') : null

    const outcome = await restoreDatabase({ kind: 'file', path: backup }, { dbPath })

    expect(outcome).toEqual({ status: 'copy_not_saved', failure: 'disk-full' })
    expectOpen()
    expect(getCase(kept.id)).toMatchObject({ name: 'Kept' })
    // Not in the chosen backup, so still being here means nothing replaced the database.
    expect(getCase(logged.id)).toMatchObject({ name: 'Only in the write-ahead log' })
    expect(statSync(`${dbPath}-wal`).size).toBe(0)
    expect(caseNamesInMainFile()).toContain('Only in the write-ahead log')
    expect(readdirSync(snapshotDirFor(dbPath))).toEqual([])
    expect(dottedSiblings()).toEqual([])
  })

  // Review of #2141, finding 3: a caller reads the live database's last state here, not before
  // the copy is prepared.
  it('runs the before-close hook on the live database, after writes made while the copy was prepared', async () => {
    const backup = await backupTo('backup.db')
    const seen: Array<string | undefined> = []
    let during = ''
    const pending = restoreDatabase(
      { kind: 'file', path: backup },
      { dbPath, beforeClose: () => seen.push(getCase(during)?.name) }
    )
    during = createCase({ name: 'Written during the copy' }).id

    expect(await pending).toMatchObject({ status: 'restored' })
    expect(seen).toEqual(['Written during the copy'])
    expect(getCase(during)).toBeUndefined()
  })

  it('leaves no staging copy, and the database open, when the before-close hook throws', async () => {
    const kept = createCase({ name: 'Kept' })
    const backup = await backupTo('backup.db')

    await expect(
      restoreDatabase(
        { kind: 'file', path: backup },
        {
          dbPath,
          beforeClose: () => {
            throw new Error('hook threw')
          }
        }
      )
    ).rejects.toThrow('hook threw')

    expect(dottedSiblings()).toEqual([])
    expect(getCase(kept.id)).toMatchObject({ name: 'Kept' })
    // The hook runs before the copy is saved, so there is none to leave behind.
    expect(snapshotNames()).toEqual([])
    // The in-progress flag is cleared, so a restore can follow.
    expect(await restoreDatabase({ kind: 'file', path: backup }, { dbPath })).toMatchObject({
      status: 'restored'
    })
  })

  it('does not run the before-close hook for a file it refuses', async () => {
    const notDb = join(dir, 'notes.db')
    writeFileSync(notDb, 'Meeting notes, not a database.\n'.repeat(200))
    const beforeClose = vi.fn()

    const outcome = await restoreDatabase({ kind: 'file', path: notDb }, { dbPath, beforeClose })

    expect(outcome).toEqual({ status: 'rejected', reason: 'not_a_database' })
    expect(beforeClose).not.toHaveBeenCalled()
  })

  it("brings across rows that exist only in the chosen copy's -wal", async () => {
    const source = await backupTo('source.db')
    const writer = new Database(source)
    let walOnly: string
    try {
      writer.pragma('journal_mode = WAL')
      writer.pragma('wal_autocheckpoint = 0')
      walOnly = 'case-in-the-wal'
      writer
        .prepare(
          `INSERT INTO cases (id, name, description, created_at, updated_at)
           VALUES (?, 'Only in the WAL', '', '2026-10-09T00:00:00Z', '2026-10-09T00:00:00Z')`
        )
        .run(walOnly)
      // Copied while the writer is still open, so the rows have not been
      // checkpointed into the main file.
      copyFileSync(source, join(dir, 'copy.db'))
      copyFileSync(`${source}-wal`, join(dir, 'copy.db-wal'))
    } finally {
      writer.close()
    }
    const copy = join(dir, 'copy.db')

    const outcome = await restoreDatabase({ kind: 'file', path: copy }, { dbPath })

    expect(outcome).toMatchObject({ status: 'restored' })
    expect(getCase(walOnly)).toMatchObject({ name: 'Only in the WAL' })
    // The read of the copy created its -shm and removed it again; the -wal
    // was there before and is left alone.
    expect(existsSync(`${copy}-shm`)).toBe(false)
    expect(existsSync(`${copy}-wal`)).toBe(true)
  })

  it('migrates an older backup before installing it, snapshotting it first', async () => {
    const kept = createCase({ name: 'In the older backup' })
    const older = await backupTo('older.db')
    setUserVersion(older, LATEST_SCHEMA_VERSION - 1)

    const outcome = await restoreDatabase({ kind: 'file', path: older }, { dbPath })

    expect(outcome).toMatchObject({ status: 'restored' })
    expect(getDb().pragma('user_version', { simple: true })).toBe(LATEST_SCHEMA_VERSION)
    expect(getCase(kept.id)).toMatchObject({ name: 'In the older backup' })
    expect(listStoredSnapshots(dbPath).filter(({ kind }) => kind === 'pre-migration')).toEqual([
      expect.objectContaining({
        fromVersion: LATEST_SCHEMA_VERSION - 1,
        toVersion: LATEST_SCHEMA_VERSION
      })
    ])
    expect(dottedSiblings()).toEqual([])
  })

  it('refuses a copy whose migration fails, keeping the live database open', async () => {
    const kept = createCase({ name: 'Kept' })
    seedSnapshots()
    // Reports schema v26, so the v27 block runs against it, and it has no
    // notes table for that block to alter.
    const broken = join(dir, 'broken.db')
    const conn = new Database(broken)
    try {
      conn.exec('CREATE TABLE cases (id TEXT PRIMARY KEY)')
      conn.pragma('user_version = 26')
    } finally {
      conn.close()
    }

    const outcome = await restoreDatabase({ kind: 'file', path: broken }, { dbPath })

    expect(outcome).toEqual({ status: 'rejected', reason: 'migration_failed' })
    expect(getCase(kept.id)).toMatchObject({ name: 'Kept' })
    expect(dottedSiblings()).toEqual([])
    // The snapshot taken of the refused copy before its migration is not
    // listed for restore, and no snapshot of the operator's was pruned for it.
    expect(snapshotNames()).toEqual(SEEDED_SNAPSHOTS)
  })

  it("adds the restored file's snapshot to the live list, keeping the usual number", async () => {
    seedSnapshots()
    const older = await olderBackup()

    const outcome = await restoreDatabase({ kind: 'file', path: older }, { dbPath })

    expect(outcome).toMatchObject({ status: 'restored' })
    const [newest, ...rest] = listStoredSnapshots(dbPath).filter(
      ({ kind }) => kind === 'pre-migration'
    )
    expect(newest).toMatchObject({ fromVersion: LATEST_SCHEMA_VERSION - 1 })
    expect(rest.map(({ fileName }) => fileName)).toEqual(SEEDED_SNAPSHOTS.slice(0, 2))
    expect(dottedSiblings()).toEqual([])
  })

  // #1740: the before-restore copy has a slot of its own. Restores in a row keep the newest
  // one, and neither kind of copy pushes out the other.
  it('keeps one before-restore copy beside a full set of update copies', async () => {
    seedSnapshots()
    const backup = await backupTo('backup.db')

    const first = await restoreDatabase({ kind: 'file', path: backup }, { dbPath })
    const second = await restoreDatabase({ kind: 'file', path: backup }, { dbPath })

    expect(first.status).toBe('restored')
    expect(second).toEqual({ status: 'restored', savedCopy: restoreCopies()[0] })
    expect(restoreCopies()).toHaveLength(1)
    expect(updateCopies()).toEqual(SEEDED_SNAPSHOTS)
    expect(SEEDED_SNAPSHOTS).toHaveLength(SNAPSHOT_RETENTION)
  })

  // Review of #2424, S3: a clock set back between two restores stamps the later copy earlier.
  it('keeps the copy the latest restore saved when the clock went back since the one before', async () => {
    const backup = await backupTo('backup.db')
    vi.useFakeTimers({ toFake: ['Date'] })
    try {
      vi.setSystemTime(new Date('2026-12-02T00:00:00.000Z'))
      const first = await restoreDatabase({ kind: 'file', path: backup }, { dbPath })
      vi.setSystemTime(new Date('2026-12-01T00:00:00.000Z'))
      const second = await restoreDatabase({ kind: 'file', path: backup }, { dbPath })

      const saved = `before-restore-v${LATEST_SCHEMA_VERSION}-2026-12-01T00-00-00-000Z.db`
      expect(first).toEqual({
        status: 'restored',
        savedCopy: `before-restore-v${LATEST_SCHEMA_VERSION}-2026-12-02T00-00-00-000Z.db`
      })
      expect(second).toEqual({ status: 'restored', savedCopy: saved })
      expect(restoreCopies()).toEqual([saved])
    } finally {
      vi.useRealTimers()
    }
  })

  it('keeps the restore when its snapshot cannot be moved into the live list', async () => {
    const warn = vi.spyOn(logger, 'warn')
    const older = await olderBackup()
    // Only the move of the restored file's own snapshot; the copy saved first lands.
    fsHooks.renameFault = (to) =>
      to.startsWith(join(snapshotDirFor(dbPath), 'pre-migration-')) ? errno('EIO') : null

    const outcome = await restoreDatabase({ kind: 'file', path: older }, { dbPath })

    expect(outcome).toMatchObject({ status: 'restored' })
    expectOpen()
    expect(updateCopies()).toEqual([])
    expect(warn.mock.calls.map(([, code]) => code)).toEqual(['db.restore_snapshot_move_failed'])
    expect(dottedSiblings()).toEqual([])
  })

  it('keeps the restore when pruning the live list fails', async () => {
    const warn = vi.spyOn(logger, 'warn')
    seedSnapshots()
    // The snapshot retention evicts, made a folder so removing it throws.
    const oldest = join(snapshotDirFor(dbPath), SEEDED_SNAPSHOTS[2])
    rmSync(oldest)
    mkdirSync(oldest)

    const outcome = await restoreDatabase({ kind: 'file', path: await olderBackup() }, { dbPath })

    expect(outcome).toMatchObject({ status: 'restored' })
    expectOpen()
    expect(warn.mock.calls.map(([, code]) => code)).toEqual(['db.snapshot_prune_failed'])
  })

  it('reports a picked file it cannot read as not copied, not as missing', async () => {
    const backup = await backupTo('backup.db')
    fsHooks.statFault = (path) => (path === backup ? errno('EACCES') : null)

    const outcome = await restoreDatabase({ kind: 'file', path: backup }, { dbPath })

    expect(outcome).toEqual({ status: 'rejected', reason: 'copy_failed' })
  })

  it('logs the cause of a refusal, naming the reason when there is no error behind it', async () => {
    const warn = vi.spyOn(logger, 'warn')
    const notDb = join(dir, 'notes.db')
    writeFileSync(notDb, 'Meeting notes, not a database.\n'.repeat(200))
    const newer = await backupTo('newer.db')
    setUserVersion(newer, LATEST_SCHEMA_VERSION + 1)

    expect(await restoreDatabase({ kind: 'file', path: notDb }, { dbPath })).toEqual({
      status: 'rejected',
      reason: 'not_a_database'
    })
    expect(await restoreDatabase({ kind: 'file', path: newer }, { dbPath })).toEqual({
      status: 'rejected',
      reason: 'newer_schema'
    })

    expect(
      warn.mock.calls.map(([, code, , err]) => [code, (err as { code?: string }).code])
    ).toEqual([
      ['db.restore_rejected', 'SQLITE_NOTADB'],
      ['db.restore_rejected', 'RESTORE_NEWER_SCHEMA']
    ])
  })

  it('refuses a truncated database as not a database', async () => {
    const kept = createCase({ name: 'Kept' })
    const truncated = await backupTo('truncated.db')
    truncateSync(truncated, Math.floor(statSync(truncated).size / 2))

    const outcome = await restoreDatabase({ kind: 'file', path: truncated }, { dbPath })

    expect(outcome).toEqual({ status: 'rejected', reason: 'not_a_database' })
    expect(getCase(kept.id)).toMatchObject({ name: 'Kept' })
    expect(dottedSiblings()).toEqual([])
  })

  it('refuses a database whose schema page is corrupt, which only the check on the copy reads', async () => {
    const corrupt = await backupTo('corrupt.db')
    // Byte 100 is the page type of the schema table's root page. The header
    // before it stays valid, so the copy goes through page by page.
    const fd = openSync(corrupt, 'r+')
    try {
      writeSync(fd, Buffer.from([0xff]), 0, 1, 100)
    } finally {
      closeSync(fd)
    }

    const outcome = await restoreDatabase({ kind: 'file', path: corrupt }, { dbPath })

    expect(outcome).toEqual({ status: 'rejected', reason: 'not_a_database' })
    expect(dottedSiblings()).toEqual([])
  })

  it('refuses the live database reached through a symlink', async () => {
    const kept = createCase({ name: 'Kept' })
    const link = join(dir, 'link.db')
    symlinkSync(dbPath, link)

    const outcome = await restoreDatabase({ kind: 'file', path: link }, { dbPath })

    expect(outcome).toEqual({ status: 'rejected', reason: 'same_file' })
    expect(getCase(kept.id)).toMatchObject({ name: 'Kept' })
  })

  it('refuses a directory as not a database', async () => {
    const folder = join(dir, 'folder.db')
    mkdirSync(folder)

    const outcome = await restoreDatabase({ kind: 'file', path: folder }, { dbPath })

    expect(outcome).toEqual({ status: 'rejected', reason: 'not_a_database' })
  })

  it('refuses the scratch file itself without deleting it', async () => {
    const scratch = scratchPathFor(dbPath)
    mkdirSync(dirname(scratch))
    copyFileSync(await backupTo('backup.db'), scratch)

    const outcome = await restoreDatabase({ kind: 'file', path: scratch }, { dbPath })

    expect(outcome).toEqual({ status: 'rejected', reason: 'same_file' })
    expect(existsSync(scratch)).toBe(true)
  })

  it('refuses a file in the staging folder reached through a symlink', async () => {
    const staged = join(dirname(scratchPathFor(dbPath)), 'db-snapshots', 'staged.db')
    mkdirSync(dirname(staged), { recursive: true })
    copyFileSync(await backupTo('backup.db'), staged)
    const link = join(dir, 'link.db')
    symlinkSync(staged, link)

    const outcome = await restoreDatabase({ kind: 'file', path: link }, { dbPath })

    expect(outcome).toEqual({ status: 'rejected', reason: 'same_file' })
    expect(existsSync(staged)).toBe(true)
  })

  it('refuses a second restore while one is running, and accepts one afterwards', async () => {
    const backup = await backupTo('backup.db')

    const first = restoreDatabase({ kind: 'file', path: backup }, { dbPath })
    const second = await restoreDatabase({ kind: 'file', path: backup }, { dbPath })

    expect(second).toEqual({ status: 'rejected', reason: 'in_progress' })
    expect(await first).toMatchObject({ status: 'restored' })
    expect(await restoreDatabase({ kind: 'file', path: backup }, { dbPath })).toMatchObject({
      status: 'restored'
    })
  })

  it('refuses a chosen file another program holds locked', async () => {
    const backup = await backupTo('locked.db')
    const holder = new Database(backup)
    // A rollback journal: in WAL mode a writer does not block readers.
    holder.pragma('journal_mode = DELETE')
    try {
      holder.exec('BEGIN EXCLUSIVE')
      holder.prepare(`UPDATE cases SET name = name`).run()

      const outcome = await restoreDatabase({ kind: 'file', path: backup }, { dbPath })

      expect(outcome).toEqual({ status: 'rejected', reason: 'source_busy' })
    } finally {
      holder.exec('ROLLBACK')
      holder.close()
    }
    expect(dottedSiblings()).toEqual([])
  })

  it('stops a copy whose source is locked part-way through, rather than waiting on it', async () => {
    const backup = await backupTo('locked-later.db')
    const holder = new Database(backup)
    holder.pragma('journal_mode = DELETE')
    // Takes the lock after the copy's first step, which is the point where
    // `backup()` stops failing and starts retrying.
    const original = Database.prototype.backup
    vi.spyOn(Database.prototype, 'backup').mockImplementation(function (
      this: Database.Database,
      file: string,
      options?: Database.BackupOptions
    ) {
      let locked = false
      return original.call(this, file, {
        progress: (info) => {
          if (!locked) {
            locked = true
            holder.exec('BEGIN EXCLUSIVE')
            holder.prepare(`UPDATE cases SET name = name`).run()
          }
          return options?.progress(info) ?? 100
        }
      })
    })
    try {
      const outcome = await restoreDatabase({ kind: 'file', path: backup }, { dbPath })

      expect(outcome).toEqual({ status: 'rejected', reason: 'source_busy' })
    } finally {
      holder.exec('ROLLBACK')
      holder.close()
    }
    expect(dottedSiblings()).toEqual([])
  })

  it('refuses when the scratch copy cannot be written', async () => {
    const kept = createCase({ name: 'Kept' })
    const backup = await backupTo('backup.db')
    vi.spyOn(Database.prototype, 'backup').mockRejectedValue(errno('ENOSPC'))

    const outcome = await restoreDatabase({ kind: 'file', path: backup }, { dbPath })

    expect(outcome).toEqual({ status: 'rejected', reason: 'copy_failed' })
    expect(getCase(kept.id)).toMatchObject({ name: 'Kept' })
  })

  it('refuses a migrated copy that still has a WAL sidecar beside it', async () => {
    const backup = await backupTo('backup.db')
    coreHooks.afterMigrate = (path) => writeFileSync(`${path}-wal`, 'pages the rename would drop')

    const outcome = await restoreDatabase({ kind: 'file', path: backup }, { dbPath })

    expect(outcome).toEqual({ status: 'rejected', reason: 'copy_failed' })
    expect(dottedSiblings()).toEqual([])
  })

  it('refuses when another connection starts reading while the copy is prepared', async () => {
    const backup = await backupTo('backup.db')
    // Not waited on: the app's five-second busy timeout would only delay the refusal.
    getDb().pragma('busy_timeout = 0')
    const reader = new Database(dbPath, { readonly: true })
    try {
      const pending = restoreDatabase({ kind: 'file', path: backup }, { dbPath })
      // The restore is now copying, with the live database open: a write lands
      // in its WAL and a reader holds that WAL in place.
      const kept = createCase({ name: 'Written during the copy' })
      reader.exec('BEGIN')
      reader.prepare('SELECT COUNT(*) FROM cases').get()

      expect(await pending).toEqual({ status: 'rejected', reason: 'in_use' })
      expect(getCase(kept.id)).toMatchObject({ name: 'Written during the copy' })
    } finally {
      reader.exec('COMMIT')
      reader.close()
    }
    expect(dottedSiblings()).toEqual([])
  })

  it('retries a rename refused with EPERM and installs the copy once it goes through', async () => {
    const backup = await backupTo('backup.db')
    const after = createCase({ name: 'After the backup' })
    let refusals = 2
    fsHooks.renameFault = (to) => (to === dbPath && refusals-- > 0 ? errno('EPERM') : null)

    const outcome = await restoreDatabase({ kind: 'file', path: backup }, { dbPath })

    expect(outcome).toMatchObject({ status: 'restored' })
    // The saved copy's rename, two refusals, and the attempt that went through.
    expect(fsHooks.renameCalls).toBe(4)
    expect(getCase(after.id)).toBeUndefined()
  })

  it('keeps the previous database open and readable when the rename keeps failing', async () => {
    const kept = createCase({ name: 'Kept' })
    const backup = await backupTo('backup.db')
    fsHooks.renameFault = (to) => (to === dbPath ? errno('EPERM') : null)

    const pending = restoreDatabase({ kind: 'file', path: backup }, { dbPath })
    // Written while the copy is prepared, so it is still in the live WAL when
    // the restore deletes the sidecars ahead of the rename.
    const during = createCase({ name: 'Written during the copy' })
    const outcome = await pending

    expect(outcome).toEqual({ status: 'replace_failed', databaseIntact: true, savedCopy: null })
    // Five attempts at the database, and the one that put the saved copy in place.
    expect(fsHooks.renameCalls).toBe(6)
    expect(getCase(kept.id)).toMatchObject({ name: 'Kept' })
    expect(getCase(during.id)).toMatchObject({ name: 'Written during the copy' })
    expect(dottedSiblings()).toEqual([])
    // The copy saved for this attempt holds what is still open, so it is not kept.
    expect(snapshotNames()).toEqual([])
  })

  it('keeps the copy an earlier restore saved when a later one fails with the database intact', async () => {
    const backup = await backupTo('backup.db')
    expect(await restoreDatabase({ kind: 'file', path: backup }, { dbPath })).toMatchObject({
      status: 'restored'
    })
    const earlier = restoreCopies()
    fsHooks.renameFault = (to) => (to === dbPath ? errno('EPERM') : null)

    const second = await restoreDatabase({ kind: 'file', path: backup }, { dbPath })

    expect(second).toMatchObject({ status: 'replace_failed', databaseIntact: true })
    expect(earlier).toHaveLength(1)
    expect(restoreCopies()).toEqual(earlier)
  })

  it('leaves a damaged database unopened, and a restore can follow without a restart', async () => {
    const backup = await backupTo('backup.db')
    createCase({ name: 'Only in the replaced database' })
    // A rename that fails having left the target unreadable. Not retried: the
    // code is not one antivirus raises.
    fsHooks.renameFault = (to) => {
      if (to !== dbPath) return null
      truncateSync(dbPath, 0)
      return errno('EIO')
    }

    const outcome = await restoreDatabase({ kind: 'file', path: backup }, { dbPath })

    const [saved] = restoreCopies()
    expect(outcome).toEqual({ status: 'replace_failed', databaseIntact: false, savedCopy: saved })
    // The rename of the saved copy, then the one at the database.
    expect(fsHooks.renameCalls).toBe(2)
    // Not migrated forward into a fresh, empty schema.
    expect(statSync(dbPath).size).toBe(0)
    expect(() => getDb()).toThrow('Database not initialized')
    expect(dottedSiblings()).toEqual([])
    // What the next start finds: a file the recovery window opens for, and the saved copy in
    // the list it offers.
    expect(startupDatabaseState(dbPath)).toBe('unreadable')
    expect(listSnapshots(dbPath).map(({ fileName }) => fileName)).toEqual([saved])
    expect(caseNamesIn(saved)).toContain('Only in the replaced database')

    // A restore can still follow in this session. With no database open there is nothing to
    // copy, and the copy the failed restore saved keeps the slot.
    fsHooks.renameFault = null
    expect(await restoreDatabase({ kind: 'file', path: backup }, { dbPath })).toEqual({
      status: 'restored',
      savedCopy: null
    })
    expectOpen()
    expect(restoreCopies()).toEqual([saved])
  })

  it('reports a failed re-open after the copy was installed', async () => {
    const backup = await backupTo('backup.db')
    coreHooks.failInit = true

    const outcome = await restoreDatabase({ kind: 'file', path: backup }, { dbPath })

    // #2431: the copy saved first is named, since the file was replaced.
    const [saved] = restoreCopies()
    expect(saved).toBeDefined()
    expect(outcome).toEqual({ status: 'reopen_failed', replaced: true, savedCopy: saved })
    expect(() => getDb()).toThrow('Database not initialized')
  })

  it('names no copy for a failed re-open when no database was open to copy', async () => {
    const backup = await backupTo('backup.db')
    closeDatabase()
    coreHooks.failInit = true

    expect(await restoreDatabase({ kind: 'file', path: backup }, { dbPath })).toEqual({
      status: 'reopen_failed',
      replaced: true,
      savedCopy: null
    })
  })

  it('says that nothing was replaced when the rename and then the re-open fail', async () => {
    const backup = await backupTo('backup.db')
    createCase({ name: 'Still in the database' })
    fsHooks.renameFault = (to) => (to === dbPath ? errno('EIO') : null)
    coreHooks.failInit = true

    expect(await restoreDatabase({ kind: 'file', path: backup }, { dbPath })).toEqual({
      status: 'reopen_failed',
      replaced: false
    })
    expect(() => getDb()).toThrow('Database not initialized')
    await initDatabase(dbPath)
    expect(
      getDb().prepare('SELECT 1 FROM cases WHERE name = ?').get('Still in the database')
    ).toBeDefined()
  })
})

describe('isLiveDatabaseFile (#90)', () => {
  it('is true for the database, a link to it and its log files', () => {
    const link = join(dir, 'link.db')
    symlinkSync(dbPath, link)

    for (const path of [dbPath, link, `${dbPath}-wal`, `${dbPath}-shm`]) {
      expect(isLiveDatabaseFile(path, dbPath)).toBe(true)
    }
  })

  it('is false for another file, for a missing one, and when there is no log', () => {
    const other = join(dir, 'other.db')
    writeFileSync(other, 'another file')

    expect(isLiveDatabaseFile(other, dbPath)).toBe(false)
    expect(isLiveDatabaseFile(join(dir, 'missing.db'), dbPath)).toBe(false)
    closeDatabase()
    expect(existsSync(`${dbPath}-wal`)).toBe(false)
    expect(isLiveDatabaseFile(other, dbPath)).toBe(false)
  })

  it('throws when it cannot tell, and never answers that the file is another one', () => {
    const other = join(dir, 'other.db')
    writeFileSync(other, 'another file')

    expect(() => isLiveDatabaseFile(other, join(dir, 'no-database.db'))).toThrow(/ENOENT/)
    for (const unreadable of [other, dbPath, `${dbPath}-wal`]) {
      fsHooks.statFault = (path) => (path === unreadable ? errno('EACCES') : null)
      expect(() => isLiveDatabaseFile(other, dbPath)).toThrow('injected EACCES')
    }
  })
})

function expectOpen(): void {
  expect(getDb().pragma('user_version', { simple: true })).toBe(LATEST_SCHEMA_VERSION)
}
