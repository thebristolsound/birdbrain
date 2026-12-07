import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import Database from 'better-sqlite3'

// The copy and the restore fail on a full disk or a refused rename, which real
// files do not produce on demand. The two calls are wrapped as
// dbSnapshotsRestore.test.ts wraps them: they pass through unless a test names
// the file a call must fail on.
const fsHooks = vi.hoisted(() => ({
  failOn: null as null | ((op: 'copyFileSync' | 'renameSync', target: string) => string | null),
  afterCopy: null as null | ((dest: string) => void)
}))

vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>()
  const fail = (op: 'copyFileSync' | 'renameSync', target: string): void => {
    const code = fsHooks.failOn?.(op, target)
    if (code) throw Object.assign(new Error(`injected ${op} failure`), { code })
  }
  return {
    ...actual,
    copyFileSync: (src: string, dest: string, mode?: number) => {
      fail('copyFileSync', dest)
      actual.copyFileSync(src, dest, mode)
      fsHooks.afterCopy?.(dest)
    },
    renameSync: (from: string, to: string) => {
      fail('renameSync', to)
      return actual.renameSync(from, to)
    }
  }
})

import { closeDatabase, initDatabase } from '@main/services/db/core'
import { isRestorableSnapshot, listSnapshots, snapshotDirFor } from '@main/services/db/dbSnapshots'
import {
  UNREADABLE_COPY_PREFIX,
  UnreadableCopyError,
  createUnreadableDatabaseRecovery,
  keepUnreadableDatabase,
  startupDatabaseState,
  startupRecoveryFailure
} from '@main/services/db/dbStartupRecovery'
import { code, context, sanitizeError } from '@main/services/logSafe'

function writeDb(path: string, marker: string, userVersion: number): void {
  const db = new Database(path)
  try {
    db.exec(`CREATE TABLE marker (name TEXT)`)
    db.prepare(`INSERT INTO marker VALUES (?)`).run(marker)
    db.pragma(`user_version = ${userVersion}`)
  } finally {
    db.close()
  }
}

function markerOf(path: string): string {
  const db = new Database(path, { readonly: true })
  try {
    return (db.prepare(`SELECT name FROM marker`).get() as { name: string }).name
  } finally {
    db.close()
  }
}

// A database whose table is in the file and whose write-ahead log drops it: unreadable to
// the startup check with the log beside it, and readable once a restore has removed the log.
function writeDbEmptiedByItsLog(path: string, marker: string): void {
  const db = new Database(path)
  let main: Buffer
  let log: Buffer
  try {
    db.pragma('journal_mode = WAL')
    db.pragma('wal_autocheckpoint = 0')
    db.exec(`CREATE TABLE marker (name TEXT)`)
    db.prepare(`INSERT INTO marker VALUES (?)`).run(marker)
    db.pragma('wal_checkpoint(TRUNCATE)')
    db.exec(`DROP TABLE marker`)
    main = readFileSync(path)
    log = readFileSync(`${path}-wal`)
  } finally {
    db.close()
  }
  writeFileSync(path, main)
  writeFileSync(`${path}-wal`, log)
  rmSync(`${path}-shm`, { force: true })
}

// Puts a write-ahead log holding one committed change beside the WAL-mode database at
// `path`, and leaves the bytes of the file itself as they were.
function addLogWithUpdate(path: string, marker: string): void {
  const main = readFileSync(path)
  const db = new Database(path)
  let log: Buffer
  try {
    db.pragma('wal_autocheckpoint = 0')
    db.prepare(`UPDATE marker SET name = ?`).run(marker)
    log = readFileSync(`${path}-wal`)
  } finally {
    db.close()
  }
  writeFileSync(path, main)
  writeFileSync(`${path}-wal`, log)
  rmSync(`${path}-shm`, { force: true })
}

const NEWER = 'pre-migration-v46-to-v47-2026-11-28T14-02-00-000Z.db'
const OLDER = 'pre-migration-v45-to-v46-2026-11-02T17-40-00-000Z.db'
const UNREADABLE = Buffer.from('what a bad write left where birdbrain.db was')

describe('startup recovery of an unreadable database', () => {
  let dir: string
  let dbPath: string
  let snapshotDir: string

  const keptCopies = (): string[] =>
    readdirSync(snapshotDir).filter((name) => name.startsWith(UNREADABLE_COPY_PREFIX))

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'bb-startup-recovery-'))
    dbPath = join(dir, 'birdbrain.db')
    snapshotDir = snapshotDirFor(dbPath)
    mkdirSync(snapshotDir, { recursive: true })
    writeDb(join(snapshotDir, NEWER), 'newer', 46)
    writeDb(join(snapshotDir, OLDER), 'older', 45)
  })

  afterEach(() => {
    fsHooks.failOn = null
    fsHooks.afterCopy = null
    vi.useRealTimers()
    closeDatabase()
    rmSync(dir, { recursive: true, force: true })
  })

  describe('startupDatabaseState', () => {
    it('reads a missing file as a first launch, which still creates a database', async () => {
      expect(startupDatabaseState(dbPath)).toBe('missing')

      await initDatabase(dbPath)
      closeDatabase()

      expect(startupDatabaseState(dbPath)).toBe('intact')
    })

    it('reads a zero-byte file as unreadable and leaves it zero bytes', () => {
      writeFileSync(dbPath, '')

      expect(startupDatabaseState(dbPath)).toBe('unreadable')
      expect(readFileSync(dbPath)).toHaveLength(0)
    })

    it('reads a file that is not a database as unreadable and leaves its bytes', () => {
      writeFileSync(dbPath, UNREADABLE)

      expect(startupDatabaseState(dbPath)).toBe('unreadable')
      expect(readFileSync(dbPath)).toEqual(UNREADABLE)
    })

    it('reads a database with a schema as intact', () => {
      writeDb(dbPath, 'live', 47)

      expect(startupDatabaseState(dbPath)).toBe('intact')
    })
  })

  describe('isRestorableSnapshot', () => {
    it('accepts a listed snapshot that opens at the schema its name gives', () => {
      expect(isRestorableSnapshot(dbPath, NEWER)).toBe(true)
    })

    it('refuses a listed snapshot that is not a database, and a name that is not listed', () => {
      writeFileSync(join(snapshotDir, NEWER), 'not a database')

      expect(isRestorableSnapshot(dbPath, NEWER)).toBe(false)
      expect(isRestorableSnapshot(dbPath, 'pre-migration-v1-to-v2-nowhere.db')).toBe(false)
    })
  })

  describe('keepUnreadableDatabase', () => {
    it('copies the file byte for byte, and the write-ahead log beside it', () => {
      writeFileSync(dbPath, UNREADABLE)
      writeFileSync(`${dbPath}-wal`, 'pages not yet in the file')

      const copy = keepUnreadableDatabase(dbPath, null, new Date('2026-12-06T10:00:00.000Z'))

      expect(copy).toBe(join(snapshotDir, 'unreadable-database-2026-12-06T10-00-00-000Z.db'))
      expect(readFileSync(copy)).toEqual(UNREADABLE)
      expect(readFileSync(`${copy}-wal`, 'utf8')).toBe('pages not yet in the file')
      expect(existsSync(`${copy}-shm`)).toBe(false)
      expect(readFileSync(dbPath)).toEqual(UNREADABLE)
    })

    it('copies a zero-byte file as a zero-byte file', () => {
      writeFileSync(dbPath, '')

      expect(readFileSync(keepUnreadableDatabase(dbPath))).toHaveLength(0)
    })

    it('creates the snapshot folder when there is none', () => {
      rmSync(snapshotDir, { recursive: true })
      writeFileSync(dbPath, UNREADABLE)

      expect(readFileSync(keepUnreadableDatabase(dbPath))).toEqual(UNREADABLE)
    })

    it('returns the earlier copy, and writes nothing, while it still holds the same bytes', () => {
      writeFileSync(dbPath, UNREADABLE)
      const first = keepUnreadableDatabase(dbPath, null, new Date('2026-12-06T10:00:00.000Z'))

      expect(keepUnreadableDatabase(dbPath, first)).toBe(first)
      expect(keptCopies()).toHaveLength(1)
    })

    it('copies again when the earlier copy no longer matches the file, or is gone', () => {
      writeFileSync(dbPath, UNREADABLE)
      const first = keepUnreadableDatabase(dbPath, null, new Date('2026-12-06T10:00:00.000Z'))
      writeFileSync(dbPath, 'different bytes')

      const second = keepUnreadableDatabase(dbPath, first, new Date('2026-12-06T10:00:01.000Z'))
      expect(second).not.toBe(first)
      expect(readFileSync(second, 'utf8')).toBe('different bytes')

      rmSync(second)
      const third = keepUnreadableDatabase(dbPath, second, new Date('2026-12-06T10:00:02.000Z'))
      expect(readFileSync(third, 'utf8')).toBe('different bytes')
    })

    it('copies again when a sidecar changed, appeared or went since the earlier copy', () => {
      writeFileSync(dbPath, UNREADABLE)
      writeFileSync(`${dbPath}-wal`, 'first log')
      const first = keepUnreadableDatabase(dbPath, null, new Date('2026-12-06T10:00:00.000Z'))
      writeFileSync(`${dbPath}-wal`, 'later log')
      writeFileSync(`${dbPath}-shm`, 'its index')

      const second = keepUnreadableDatabase(dbPath, first, new Date('2026-12-06T10:00:01.000Z'))
      expect(second).not.toBe(first)
      expect(readFileSync(`${second}-wal`, 'utf8')).toBe('later log')
      expect(readFileSync(`${second}-shm`, 'utf8')).toBe('its index')

      rmSync(`${dbPath}-wal`)
      const third = keepUnreadableDatabase(dbPath, second, new Date('2026-12-06T10:00:02.000Z'))
      expect(third).not.toBe(second)
      expect(existsSync(`${third}-wal`)).toBe(false)
      expect(readFileSync(`${third}-shm`, 'utf8')).toBe('its index')

      expect(keepUnreadableDatabase(dbPath, third)).toBe(third)
    })

    it('copies again when the earlier copy cannot be read', () => {
      writeFileSync(dbPath, UNREADABLE)
      const notAFile = join(snapshotDir, 'unreadable-database-a-folder.db')
      mkdirSync(notAFile)

      const copy = keepUnreadableDatabase(dbPath, notAFile)

      expect(copy).not.toBe(notAFile)
      expect(readFileSync(copy)).toEqual(UNREADABLE)
    })

    it('never overwrites a file already at the name it would take', () => {
      writeFileSync(dbPath, UNREADABLE)
      const now = new Date('2026-12-06T10:00:00.000Z')
      const taken = join(snapshotDir, 'unreadable-database-2026-12-06T10-00-00-000Z.db')
      writeFileSync(taken, 'an earlier copy')

      expect(() => keepUnreadableDatabase(dbPath, null, now)).toThrow(UnreadableCopyError)
      expect(readFileSync(taken, 'utf8')).toBe('an earlier copy')
    })

    it('removes a copy that does not match its source, and throws', () => {
      writeFileSync(dbPath, UNREADABLE)
      fsHooks.afterCopy = (dest) => writeFileSync(dest, 'a short write')

      expect(() => keepUnreadableDatabase(dbPath)).toThrow(UnreadableCopyError)
      expect(keptCopies()).toEqual([])
    })

    it.each([
      ['ENOSPC', 'disk-full'],
      ['EACCES', 'no-permission'],
      ['EROFS', 'no-permission'],
      ['EIO', 'unknown']
    ])('names a %s failure as %s', (code, failure) => {
      writeFileSync(dbPath, UNREADABLE)
      fsHooks.failOn = (op) => (op === 'copyFileSync' ? code : null)

      let thrown: unknown
      try {
        keepUnreadableDatabase(dbPath)
      } catch (err) {
        thrown = err
      }
      expect(thrown).toBeInstanceOf(UnreadableCopyError)
      expect((thrown as UnreadableCopyError).failure).toBe(failure)
    })
  })

  describe('startupRecoveryFailure', () => {
    it('gives the log a failed copy by its step, with the file-system error it wraps', () => {
      writeFileSync(dbPath, UNREADABLE)
      fsHooks.failOn = (op) => (op === 'copyFileSync' ? 'ENOSPC' : null)
      const failures: ReturnType<typeof startupRecoveryFailure>[] = []
      const recovery = createUnreadableDatabaseRecovery(dbPath, (step, err) =>
        failures.push(startupRecoveryFailure(step, err))
      )

      recovery.restore(NEWER)

      expect(failures.map(({ errorCode }) => errorCode)).toEqual(['COPY_FAILED'])
      expect(context({ errorCode: code(failures[0].errorCode) })).toEqual({
        errorCode: 'COPY_FAILED'
      })
      expect(sanitizeError(failures[0].error)).toMatchObject({ name: 'Error', code: 'ENOSPC' })
    })

    it('gives the log a failed restore by its step, with its own error', () => {
      writeFileSync(dbPath, UNREADABLE)
      fsHooks.failOn = (op, target) => (op === 'renameSync' && target === dbPath ? 'EIO' : null)
      const failures: ReturnType<typeof startupRecoveryFailure>[] = []
      const recovery = createUnreadableDatabaseRecovery(dbPath, (step, err) =>
        failures.push(startupRecoveryFailure(step, err))
      )

      recovery.restore(NEWER)

      expect(failures.map(({ errorCode }) => errorCode)).toEqual(['RESTORE_FAILED'])
      expect(context({ errorCode: code(failures[0].errorCode) })).toEqual({
        errorCode: 'RESTORE_FAILED'
      })
      expect(sanitizeError(failures[0].error)).toMatchObject({ code: 'EIO' })
    })
  })

  describe('createUnreadableDatabaseRecovery', () => {
    it('copies the unreadable file, then restores the chosen snapshot over it', () => {
      writeFileSync(dbPath, UNREADABLE)
      const recovery = createUnreadableDatabaseRecovery(dbPath)

      expect(recovery.restore(OLDER)).toEqual({ status: 'restored' })

      expect(markerOf(dbPath)).toBe('older')
      expect(startupDatabaseState(dbPath)).toBe('intact')
      const [copy] = keptCopies()
      expect(readFileSync(join(snapshotDir, copy))).toEqual(UNREADABLE)
    })

    it('keeps the copy out of the restore list and out of the snapshot slots', () => {
      writeFileSync(dbPath, UNREADABLE)

      createUnreadableDatabaseRecovery(dbPath).restore(NEWER)

      expect(keptCopies()).toHaveLength(1)
      expect(listSnapshots(dbPath).map(({ fileName }) => fileName)).toEqual([NEWER, OLDER])
    })

    it('makes the copy in keep and replaces nothing there', () => {
      writeFileSync(dbPath, UNREADABLE)
      const recovery = createUnreadableDatabaseRecovery(dbPath)

      expect(recovery.keep(NEWER)).toEqual({ status: 'kept' })

      expect(readFileSync(dbPath)).toEqual(UNREADABLE)
      expect(keptCopies()).toHaveLength(1)
      // The restore that follows uses that copy rather than storing the file twice.
      expect(recovery.restore(NEWER)).toEqual({ status: 'restored' })
      expect(keptCopies()).toHaveLength(1)
    })

    it('replaces nothing when the unreadable file cannot be copied', () => {
      writeFileSync(dbPath, UNREADABLE)
      const errors: string[] = []
      const recovery = createUnreadableDatabaseRecovery(dbPath, (step) => errors.push(step))
      fsHooks.failOn = (op, target) =>
        op === 'copyFileSync' && target.startsWith(snapshotDir) ? 'ENOSPC' : null

      expect(recovery.restore(NEWER)).toEqual({ status: 'copy_failed', cause: 'disk-full' })

      expect(readFileSync(dbPath)).toEqual(UNREADABLE)
      expect(keptCopies()).toEqual([])
      expect(errors).toEqual(['copy'])
    })

    it('refuses a snapshot that cannot be read before copying or replacing anything', () => {
      writeFileSync(dbPath, UNREADABLE)
      writeFileSync(join(snapshotDir, NEWER), 'not a database')
      const recovery = createUnreadableDatabaseRecovery(dbPath)

      expect(recovery.restore(NEWER)).toEqual({ status: 'snapshot_refused' })

      expect(readFileSync(dbPath)).toEqual(UNREADABLE)
      expect(keptCopies()).toEqual([])
      // The others are still offered, and one of them restores.
      expect(recovery.restore(OLDER)).toEqual({ status: 'restored' })
      expect(markerOf(dbPath)).toBe('older')
    })

    it('reports a failed restore, with the unreadable file in place and its copy kept', () => {
      writeFileSync(dbPath, UNREADABLE)
      const errors: string[] = []
      const recovery = createUnreadableDatabaseRecovery(dbPath, (step) => errors.push(step))
      fsHooks.failOn = (op, target) => (op === 'renameSync' && target === dbPath ? 'EIO' : null)

      expect(recovery.restore(NEWER)).toEqual({ status: 'restore_failed' })

      expect(readFileSync(dbPath)).toEqual(UNREADABLE)
      const [copy] = keptCopies()
      expect(readFileSync(join(snapshotDir, copy))).toEqual(UNREADABLE)
      expect(errors).toEqual(['restore'])

      // A second attempt restores, and does not copy the same file again.
      fsHooks.failOn = null
      expect(recovery.restore(OLDER)).toEqual({ status: 'restored' })
      expect(keptCopies()).toEqual([copy])
    })

    it('reports a restore that leaves no readable database as failed', () => {
      writeFileSync(dbPath, UNREADABLE)
      const errors: string[] = []
      const recovery = createUnreadableDatabaseRecovery(dbPath, (step) => errors.push(step))
      // The staged copy is emptied as it is renamed into place.
      fsHooks.failOn = (op, target) => {
        if (op === 'renameSync' && target === dbPath) writeFileSync(`${dbPath}.restore.partial`, '')
        return null
      }

      expect(recovery.restore(NEWER)).toEqual({ status: 'restore_failed' })
      expect(errors).toEqual(['restore'])
    })

    it('copies and replaces nothing when the file reads again', () => {
      writeDb(dbPath, 'live', 47)
      const errors: string[] = []
      const recovery = createUnreadableDatabaseRecovery(dbPath, (step) => errors.push(step))

      expect(recovery.keep(NEWER)).toEqual({ status: 'readable' })
      expect(recovery.restore(NEWER)).toEqual({ status: 'readable' })

      expect(markerOf(dbPath)).toBe('live')
      expect(keptCopies()).toEqual([])
      expect(errors).toEqual([])
    })

    it('restores over a file that reads once a failed restore has removed its log', () => {
      writeDbEmptiedByItsLog(dbPath, 'leftover')
      expect(startupDatabaseState(dbPath)).toBe('unreadable')
      const original = readFileSync(dbPath)
      const recovery = createUnreadableDatabaseRecovery(dbPath)
      vi.setSystemTime(new Date('2026-12-06T10:00:00.000Z'))
      fsHooks.failOn = (op, target) => (op === 'renameSync' && target === dbPath ? 'EIO' : null)
      expect(recovery.restore(NEWER)).toEqual({ status: 'restore_failed' })
      fsHooks.failOn = null
      // What the failed restore left now reads: the same file, without its log.
      expect(existsSync(`${dbPath}-wal`)).toBe(false)
      expect(readFileSync(dbPath)).toEqual(original)
      expect(startupDatabaseState(dbPath)).toBe('intact')
      vi.setSystemTime(new Date('2026-12-06T10:00:01.000Z'))

      expect(recovery.keep(OLDER)).toEqual({ status: 'kept' })
      expect(recovery.restore(OLDER)).toEqual({ status: 'restored' })
      expect(markerOf(dbPath)).toBe('older')
    })

    // Second-model review of #2390, round 2. A file that reads after such a restore is its
    // leftover only while its main file still has the bytes of the copy that restore kept.
    it('starts on a different database put in place after a failed restore removed the log', () => {
      writeFileSync(dbPath, UNREADABLE)
      writeFileSync(`${dbPath}-wal`, 'pages not yet in the file')
      const recovery = createUnreadableDatabaseRecovery(dbPath)
      fsHooks.failOn = (op, target) => (op === 'renameSync' && target === dbPath ? 'EIO' : null)
      expect(recovery.restore(NEWER)).toEqual({ status: 'restore_failed' })
      expect(existsSync(`${dbPath}-wal`)).toBe(false)
      fsHooks.failOn = null
      rmSync(dbPath)
      writeDb(dbPath, 'repaired', 47)
      const repaired = readFileSync(dbPath)
      const copies = keptCopies()

      expect(recovery.keep(OLDER)).toEqual({ status: 'readable' })
      expect(recovery.restore(OLDER)).toEqual({ status: 'readable' })

      expect(readFileSync(dbPath)).toEqual(repaired)
      expect(markerOf(dbPath)).toBe('repaired')
      expect(keptCopies()).toEqual(copies)
    })

    it('starts on a different database put in place while a retry stages its snapshot', () => {
      writeDbEmptiedByItsLog(dbPath, 'leftover')
      const recovery = createUnreadableDatabaseRecovery(dbPath)
      vi.setSystemTime(new Date('2026-12-06T10:00:00.000Z'))
      fsHooks.failOn = (op, target) => (op === 'renameSync' && target === dbPath ? 'EIO' : null)
      expect(recovery.restore(NEWER)).toEqual({ status: 'restore_failed' })
      fsHooks.failOn = null
      vi.setSystemTime(new Date('2026-12-06T10:00:01.000Z'))
      fsHooks.afterCopy = (dest) => {
        if (dest !== `${dbPath}.restore.partial`) return
        rmSync(dbPath)
        writeDb(dbPath, 'repaired', 47)
      }

      expect(recovery.restore(OLDER)).toEqual({ status: 'readable' })

      expect(markerOf(dbPath)).toBe('repaired')
    })

    // Final review round of #2390. The recovery records what the last restore that changed
    // a live file left there, and only a file that matches that record is its leftover.
    // A rollback journal beside a database makes the check refuse it and is no file a
    // restore reads or removes, so it stands in for a cause that passes, such as a lock.
    it('starts on the same file once it reads, after a failed restore that changed nothing', () => {
      writeDb(dbPath, 'live', 47)
      const live = readFileSync(dbPath)
      writeFileSync(`${dbPath}-journal`, 'a journal another program left')
      expect(startupDatabaseState(dbPath)).toBe('unreadable')
      const recovery = createUnreadableDatabaseRecovery(dbPath)
      fsHooks.failOn = (op, target) => (op === 'renameSync' && target === dbPath ? 'EIO' : null)
      expect(recovery.restore(NEWER)).toEqual({ status: 'restore_failed' })
      expect(readFileSync(dbPath)).toEqual(live)
      fsHooks.failOn = null
      rmSync(`${dbPath}-journal`)

      expect(recovery.restore(OLDER)).toEqual({ status: 'readable' })

      expect(readFileSync(dbPath)).toEqual(live)
      expect(markerOf(dbPath)).toBe('live')
    })

    it('starts on a leftover that has gained a write-ahead log, and removes nothing', () => {
      writeDbEmptiedByItsLog(dbPath, 'leftover')
      const recovery = createUnreadableDatabaseRecovery(dbPath)
      fsHooks.failOn = (op, target) => (op === 'renameSync' && target === dbPath ? 'EIO' : null)
      expect(recovery.restore(NEWER)).toEqual({ status: 'restore_failed' })
      fsHooks.failOn = null
      expect(existsSync(`${dbPath}-wal`)).toBe(false)
      const main = readFileSync(dbPath)
      addLogWithUpdate(dbPath, 'updated since')
      const log = readFileSync(`${dbPath}-wal`)
      expect(readFileSync(dbPath)).toEqual(main)
      const copies = keptCopies()

      expect(recovery.keep(OLDER)).toEqual({ status: 'readable' })
      expect(recovery.restore(OLDER)).toEqual({ status: 'readable' })

      expect(readFileSync(dbPath)).toEqual(main)
      expect(readFileSync(`${dbPath}-wal`)).toEqual(log)
      expect(keptCopies()).toEqual(copies)
      expect(markerOf(dbPath)).toBe('updated since')
    })

    it('restores over the leftover of a second failed restore, on a different file', () => {
      const failRename = (op: string, target: string): string | null =>
        op === 'renameSync' && target === dbPath ? 'EIO' : null
      writeDbEmptiedByItsLog(dbPath, 'first')
      const recovery = createUnreadableDatabaseRecovery(dbPath)
      vi.setSystemTime(new Date('2026-12-06T10:00:00.000Z'))
      fsHooks.failOn = failRename
      expect(recovery.restore(NEWER)).toEqual({ status: 'restore_failed' })
      rmSync(dbPath)
      writeDbEmptiedByItsLog(dbPath, 'second')
      vi.setSystemTime(new Date('2026-12-06T10:00:01.000Z'))
      expect(recovery.restore(NEWER)).toEqual({ status: 'restore_failed' })
      fsHooks.failOn = null
      // The second file reads now that its log is gone, as the first did.
      expect(existsSync(`${dbPath}-wal`)).toBe(false)
      expect(startupDatabaseState(dbPath)).toBe('intact')
      vi.setSystemTime(new Date('2026-12-06T10:00:02.000Z'))

      expect(recovery.restore(OLDER)).toEqual({ status: 'restored' })
      expect(markerOf(dbPath)).toBe('older')
    })

    it('restores over a restored file that failed its check and reads later', () => {
      writeFileSync(dbPath, UNREADABLE)
      const recovery = createUnreadableDatabaseRecovery(dbPath)
      vi.setSystemTime(new Date('2026-12-06T10:00:00.000Z'))
      // The snapshot is renamed into place with a journal beside it, so it fails its check.
      fsHooks.failOn = (op, target) => {
        if (op === 'renameSync' && target === dbPath) writeFileSync(`${dbPath}-journal`, 'hot')
        return null
      }
      expect(recovery.restore(NEWER)).toEqual({ status: 'restore_failed' })
      fsHooks.failOn = null
      rmSync(`${dbPath}-journal`)
      expect(markerOf(dbPath)).toBe('newer')
      vi.setSystemTime(new Date('2026-12-06T10:00:01.000Z'))

      expect(recovery.restore(OLDER)).toEqual({ status: 'restored' })
      expect(markerOf(dbPath)).toBe('older')
    })

    // Second-model review of #2390. A copy is reused only while it holds the file and
    // both sidecars as they are now.
    it('keeps the write-ahead log and index as they are when the restore replaces them', () => {
      writeFileSync(dbPath, UNREADABLE)
      writeFileSync(`${dbPath}-wal`, 'first log')
      const recovery = createUnreadableDatabaseRecovery(dbPath)
      vi.setSystemTime(new Date('2026-12-06T10:00:00.000Z'))
      expect(recovery.keep(NEWER)).toEqual({ status: 'kept' })
      writeFileSync(`${dbPath}-wal`, 'later log')
      writeFileSync(`${dbPath}-shm`, 'its index')
      vi.setSystemTime(new Date('2026-12-06T10:00:01.000Z'))
      // The readability check opens the file and can rewrite the index beside it, so the
      // index the restore removes is read as the staged snapshot lands.
      let indexRemoved: Buffer | null = null
      fsHooks.afterCopy = (dest) => {
        if (dest === `${dbPath}.restore.partial`) indexRemoved = readFileSync(`${dbPath}-shm`)
      }

      expect(recovery.restore(NEWER)).toEqual({ status: 'restored' })

      expect(existsSync(`${dbPath}-wal`)).toBe(false)
      expect(existsSync(`${dbPath}-shm`)).toBe(false)
      const latest = join(snapshotDir, 'unreadable-database-2026-12-06T10-00-01-000Z.db')
      expect(readFileSync(latest)).toEqual(UNREADABLE)
      expect(readFileSync(`${latest}-wal`, 'utf8')).toBe('later log')
      expect(indexRemoved).not.toBeNull()
      expect(readFileSync(`${latest}-shm`)).toEqual(indexRemoved)
    })

    // A restore that stopped before it changed a live file leaves the readability check on.
    it.each([
      ['while staging', 'copyFileSync', '.restore.partial'],
      ['at the rename, with no sidecar to remove', 'renameSync', '']
    ])('starts on a database repaired after a restore that failed %s', (_when, failing, suffix) => {
      writeFileSync(dbPath, UNREADABLE)
      const recovery = createUnreadableDatabaseRecovery(dbPath)
      fsHooks.failOn = (op, target) =>
        op === failing && target === `${dbPath}${suffix}` ? 'ENOSPC' : null
      expect(recovery.restore(NEWER)).toEqual({ status: 'restore_failed' })
      expect(readFileSync(dbPath)).toEqual(UNREADABLE)
      fsHooks.failOn = null
      rmSync(dbPath)
      writeDb(dbPath, 'repaired', 47)

      expect(recovery.restore(OLDER)).toEqual({ status: 'readable' })
      expect(markerOf(dbPath)).toBe('repaired')
    })

    // The file is checked again after staging, immediately before a live file is changed.
    it('starts on a database that reads by the time the snapshot is staged', () => {
      writeFileSync(dbPath, UNREADABLE)
      const errors: string[] = []
      const recovery = createUnreadableDatabaseRecovery(dbPath, (step) => errors.push(step))
      fsHooks.afterCopy = (dest) => {
        if (dest !== `${dbPath}.restore.partial`) return
        rmSync(dbPath)
        writeDb(dbPath, 'repaired', 47)
      }

      expect(recovery.restore(NEWER)).toEqual({ status: 'readable' })

      expect(markerOf(dbPath)).toBe('repaired')
      expect(existsSync(`${dbPath}.restore.partial`)).toBe(false)
      expect(errors).toEqual([])
      // The copy made before staging stays, and holds the file as it was then.
      expect(keptCopies().map((name) => readFileSync(join(snapshotDir, name)))).toEqual([
        UNREADABLE
      ])
    })

    it('stops when the unreadable file changed while the snapshot was staged', () => {
      writeFileSync(dbPath, UNREADABLE)
      writeFileSync(`${dbPath}-wal`, 'pages not yet in the file')
      const errors: string[] = []
      const recovery = createUnreadableDatabaseRecovery(dbPath, (step) => errors.push(step))
      vi.setSystemTime(new Date('2026-12-06T10:00:00.000Z'))
      fsHooks.afterCopy = (dest) => {
        if (dest === `${dbPath}.restore.partial`) writeFileSync(dbPath, 'a later bad write')
      }

      expect(recovery.restore(NEWER)).toEqual({ status: 'restore_failed' })

      expect(readFileSync(dbPath, 'utf8')).toBe('a later bad write')
      expect(readFileSync(`${dbPath}-wal`, 'utf8')).toBe('pages not yet in the file')
      expect(existsSync(`${dbPath}.restore.partial`)).toBe(false)
      expect(errors).toEqual(['restore'])

      // The next attempt copies the file as it is now, then restores.
      fsHooks.afterCopy = null
      vi.setSystemTime(new Date('2026-12-06T10:00:01.000Z'))
      expect(recovery.restore(NEWER)).toEqual({ status: 'restored' })
      const kept = keptCopies()
        .filter((name) => name.endsWith('.db'))
        .map((name) => readFileSync(join(snapshotDir, name), 'utf8'))
      expect(kept.sort()).toEqual(['a later bad write', UNREADABLE.toString()].sort())
    })

    it('stops when a sidecar changed while the snapshot was staged', () => {
      writeFileSync(dbPath, UNREADABLE)
      writeFileSync(`${dbPath}-wal`, 'first log')
      const recovery = createUnreadableDatabaseRecovery(dbPath)
      fsHooks.afterCopy = (dest) => {
        if (dest === `${dbPath}.restore.partial`) writeFileSync(`${dbPath}-wal`, 'later log')
      }

      expect(recovery.restore(NEWER)).toEqual({ status: 'restore_failed' })

      expect(readFileSync(dbPath)).toEqual(UNREADABLE)
      expect(readFileSync(`${dbPath}-wal`, 'utf8')).toBe('later log')
    })

    // What a failed restore leaves behind (#2390 review): the file's bytes can stay and
    // its write-ahead log still be gone, so the window may not say nothing changed.
    it('leaves a failed rename without the write-ahead log, which the kept copy holds', () => {
      writeFileSync(dbPath, UNREADABLE)
      writeFileSync(`${dbPath}-wal`, 'pages not yet in the file')
      const recovery = createUnreadableDatabaseRecovery(dbPath)
      fsHooks.failOn = (op, target) => (op === 'renameSync' && target === dbPath ? 'EIO' : null)

      expect(recovery.restore(NEWER)).toEqual({ status: 'restore_failed' })

      expect(readFileSync(dbPath)).toEqual(UNREADABLE)
      expect(existsSync(`${dbPath}-wal`)).toBe(false)
      const [copy] = keptCopies().filter((name) => name.endsWith('.db'))
      expect(readFileSync(join(snapshotDir, copy))).toEqual(UNREADABLE)
      expect(readFileSync(join(snapshotDir, `${copy}-wal`), 'utf8')).toBe(
        'pages not yet in the file'
      )
    })

    it('leaves a restore that cannot be read in place of the file, which the kept copy holds', () => {
      writeFileSync(dbPath, UNREADABLE)
      const recovery = createUnreadableDatabaseRecovery(dbPath)
      // The staged copy is emptied as it is renamed into place.
      fsHooks.failOn = (op, target) => {
        if (op === 'renameSync' && target === dbPath) writeFileSync(`${dbPath}.restore.partial`, '')
        return null
      }

      expect(recovery.restore(NEWER)).toEqual({ status: 'restore_failed' })

      expect(readFileSync(dbPath)).toHaveLength(0)
      const [copy] = keptCopies()
      expect(readFileSync(join(snapshotDir, copy))).toEqual(UNREADABLE)
    })

    it('touches no Capture file', () => {
      const captureDir = join(dir, 'captures', 'case-1')
      mkdirSync(captureDir, { recursive: true })
      writeFileSync(join(captureDir, 'page.mhtml'), 'stored page')
      writeFileSync(join(captureDir, 'manifest.json'), '{"entries":[]}')
      writeFileSync(dbPath, UNREADABLE)

      expect(startupDatabaseState(dbPath)).toBe('unreadable')
      createUnreadableDatabaseRecovery(dbPath).restore(NEWER)

      expect(readdirSync(captureDir).sort()).toEqual(['manifest.json', 'page.mhtml'])
      expect(readFileSync(join(captureDir, 'page.mhtml'), 'utf8')).toBe('stored page')
      expect(readFileSync(join(captureDir, 'manifest.json'), 'utf8')).toBe('{"entries":[]}')
    })
  })
})
