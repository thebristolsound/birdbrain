import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { createHash } from 'node:crypto'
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
  afterCopy: null as null | ((dest: string) => void),
  // While this is a list, every synchronous file-system call is added to it by name.
  calls: null as null | string[]
}))

vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>()
  const fail = (op: 'copyFileSync' | 'renameSync', target: string): void => {
    const code = fsHooks.failOn?.(op, target)
    if (code) throw Object.assign(new Error(`injected ${op} failure`), { code })
  }
  const recorded = Object.fromEntries(
    Object.entries(actual)
      .filter(([name, value]) => typeof value === 'function' && name.endsWith('Sync'))
      .map(([name, value]) => [
        name,
        (...args: unknown[]) => {
          fsHooks.calls?.push(name)
          return (value as (...args: unknown[]) => unknown)(...args)
        }
      ])
  )
  return {
    ...actual,
    ...recorded,
    copyFileSync: (src: string, dest: string, mode?: number) => {
      fsHooks.calls?.push('copyFileSync')
      fail('copyFileSync', dest)
      actual.copyFileSync(src, dest, mode)
      fsHooks.afterCopy?.(dest)
    },
    renameSync: (from: string, to: string) => {
      fsHooks.calls?.push('renameSync')
      fail('renameSync', to)
      return actual.renameSync(from, to)
    }
  }
})

import { closeDatabase, initDatabase } from '@main/services/db/core'
import {
  isIntactDatabase,
  isRestorableSnapshot,
  listSnapshots,
  snapshotDirFor
} from '@main/services/db/dbSnapshots'
import {
  UNREADABLE_COPY_PREFIX,
  UnreadableCopyError,
  createUnreadableDatabaseRecovery,
  keepUnreadableDatabase,
  readRestoreEndedMarker,
  restoreEndedMarkerPath,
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

// A WAL-mode database as a process that stopped without closing leaves it: the file, a log
// holding `change`, and the index as it was before that change (#2403).
function leaveLogWithStaleIndex(path: string, change: string): void {
  const db = new Database(path)
  let main: Buffer
  let log: Buffer
  let index: Buffer
  try {
    db.pragma('journal_mode = WAL')
    db.pragma('wal_autocheckpoint = 0')
    db.exec(`CREATE TABLE marker (name TEXT)`)
    db.prepare(`INSERT INTO marker VALUES ('original')`).run()
    db.pragma('wal_checkpoint(TRUNCATE)')
    index = readFileSync(`${path}-shm`)
    db.exec(change)
    main = readFileSync(path)
    log = readFileSync(`${path}-wal`)
  } finally {
    db.close()
  }
  writeFileSync(path, main)
  writeFileSync(`${path}-wal`, log)
  writeFileSync(`${path}-shm`, index)
}

// The SHA-256 of the file and of each sidecar, null for one that is not there.
function bytesAt(path: string): Record<string, string | null> {
  return Object.fromEntries(
    ['', '-wal', '-shm'].map((suffix) => [
      `file${suffix}`,
      existsSync(`${path}${suffix}`)
        ? createHash('sha256')
            .update(readFileSync(`${path}${suffix}`))
            .digest('hex')
        : null
    ])
  )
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
    fsHooks.calls = null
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

  // The marker of a restore that ended a recovery asks for the window whatever is at the
  // database path (#2390 review): that restore can leave a file that passes the check.
  describe('startupDatabaseState with the marker of an ended restore', () => {
    const mark = (): void => writeFileSync(restoreEndedMarkerPath(dbPath), 'any bytes')

    it('asks for the window on a database that reads', () => {
      writeDb(dbPath, 'reads', 47)
      expect(startupDatabaseState(dbPath)).toBe('intact')
      mark()

      expect(startupDatabaseState(dbPath)).toBe('restore_ended')
    })

    it('asks for the window on an unreadable file, and with no file at all', () => {
      mark()
      expect(startupDatabaseState(dbPath)).toBe('restore_ended')
      writeFileSync(dbPath, UNREADABLE)

      expect(startupDatabaseState(dbPath)).toBe('restore_ended')
    })

    it('is beside the database, outside the snapshot folder', () => {
      expect(restoreEndedMarkerPath(dbPath)).toBe(join(dir, 'birdbrain.db.restore-ended'))
    })
  })

  // #2403. The launch check runs before any copy is kept, and the recovery runs it again
  // during a restore: none of them may change the file or a sidecar beside it.
  describe('the files beside the database through each check', () => {
    it.each([
      ['intact', `UPDATE marker SET name = 'updated'`],
      ['unreadable', 'DROP TABLE marker']
    ])(
      'leaves the file, its log and its index as they were at a launch that finds it %s',
      (state, change) => {
        leaveLogWithStaleIndex(dbPath, change)
        const found = bytesAt(dbPath)
        expect(Object.values(found)).not.toContain(null)

        expect(startupDatabaseState(dbPath)).toBe(state)

        expect(bytesAt(dbPath)).toEqual(found)
      }
    )

    it('keeps a copy of the file, its log and its index as the launch check found them', () => {
      leaveLogWithStaleIndex(dbPath, 'DROP TABLE marker')
      const found = bytesAt(dbPath)
      expect(startupDatabaseState(dbPath)).toBe('unreadable')
      const recovery = createUnreadableDatabaseRecovery(dbPath)
      vi.setSystemTime(new Date('2026-12-06T10:00:00.000Z'))
      const copy = 'unreadable-database-2026-12-06T10-00-00-000Z.db'

      expect(recovery.keep(NEWER)).toEqual({ status: 'kept' })

      expect(bytesAt(dbPath)).toEqual(found)
      expect(bytesAt(join(snapshotDir, copy))).toEqual(found)
      // The restore checks the file again first, and reuses the copy only while the file and
      // both sidecars still match it.
      vi.setSystemTime(new Date('2026-12-06T10:00:01.000Z'))
      expect(recovery.restore(NEWER)).toEqual({ status: 'restored' })
      expect(keptCopies().filter((name) => name.endsWith('.db'))).toEqual([copy])
    })

    it('leaves them as they were when the file reads by the time the snapshot is staged', () => {
      leaveLogWithStaleIndex(dbPath, 'DROP TABLE marker')
      const recovery = createUnreadableDatabaseRecovery(dbPath)
      let staged: Record<string, string | null> | null = null
      fsHooks.afterCopy = (dest) => {
        if (dest !== `${dbPath}.restore.partial`) return
        for (const suffix of ['', '-wal', '-shm']) rmSync(`${dbPath}${suffix}`)
        leaveLogWithStaleIndex(dbPath, `UPDATE marker SET name = 'repaired'`)
        staged = bytesAt(dbPath)
      }

      expect(recovery.restore(NEWER)).toEqual({ status: 'readable' })

      expect(staged).not.toBeNull()
      expect(bytesAt(dbPath)).toEqual(staged)
    })

    it('leaves them as they were when the operator starts on the file after an ended restore', () => {
      leaveLogWithStaleIndex(dbPath, `UPDATE marker SET name = 'updated'`)
      writeFileSync(restoreEndedMarkerPath(dbPath), 'any bytes')
      const found = bytesAt(dbPath)

      expect(createUnreadableDatabaseRecovery(dbPath, () => {}, true).startAsIs()).toEqual({
        status: 'started'
      })

      expect(bytesAt(dbPath)).toEqual(found)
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

    it('gives the log a marker that could not be written or removed by its step', () => {
      const err = Object.assign(new Error('read-only'), { code: 'EROFS' })

      expect(startupRecoveryFailure('marker', err)).toEqual({
        errorCode: 'MARKER_FAILED',
        error: err
      })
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

    // One restore may reach the replace (the maintainer's decision of 2026-12-07 on #2390).
    // A restore that passed its last check and then failed ends the recovery: no later call
    // copies, removes or replaces a file, whatever is at the database path by then.
    const failRename = (op: string, target: string): string | null =>
      op === 'renameSync' && target === dbPath ? 'EIO' : null

    const everyFile = (): Array<[string, Buffer]> =>
      [dir, snapshotDir].flatMap((folder) =>
        readdirSync(folder, { withFileTypes: true })
          .filter((entry) => entry.isFile())
          .map((entry): [string, Buffer] => [
            join(folder, entry.name),
            readFileSync(join(folder, entry.name))
          ])
      )

    it('ends the recovery when a restore fails after its last check, and names the copy', () => {
      writeFileSync(dbPath, UNREADABLE)
      const errors: string[] = []
      const recovery = createUnreadableDatabaseRecovery(dbPath, (step) => errors.push(step))
      vi.setSystemTime(new Date('2026-12-06T10:00:00.000Z'))
      fsHooks.failOn = failRename
      const copy = join(snapshotDir, 'unreadable-database-2026-12-06T10-00-00-000Z.db')

      expect(recovery.restore(NEWER)).toEqual({ status: 'ended', keptCopyPath: copy })

      expect(readFileSync(dbPath)).toEqual(UNREADABLE)
      expect(readFileSync(copy)).toEqual(UNREADABLE)
      expect(errors).toEqual(['restore'])
    })

    it.each<[string, () => void]>([
      ['the file is as the restore left it', () => {}],
      [
        'a readable database is put in place',
        () => {
          rmSync(dbPath)
          writeDb(dbPath, 'repaired', 47)
        }
      ],
      ['a new write-ahead log makes the file read', () => addLogWithUpdate(dbPath, 'updated')]
    ])('touches no file after the recovery has ended, when %s', (_when, change) => {
      writeDbEmptiedByItsLog(dbPath, 'original')
      const errors: string[] = []
      const recovery = createUnreadableDatabaseRecovery(dbPath, (step) => errors.push(step))
      fsHooks.failOn = failRename
      const ended = recovery.restore(NEWER)
      expect(ended).toMatchObject({ status: 'ended' })
      fsHooks.failOn = null
      change()
      const before = everyFile()

      fsHooks.calls = []
      expect(recovery.keep(OLDER)).toEqual(ended)
      expect(recovery.restore(OLDER)).toEqual(ended)
      expect(recovery.restore(NEWER)).toEqual(ended)
      const calls = fsHooks.calls
      fsHooks.calls = null

      // Not one file-system call: nothing was read, copied, removed or replaced.
      expect(calls).toEqual([])
      expect(everyFile()).toEqual(before)
      expect(errors).toEqual(['restore'])
    })

    it('ends the recovery when the restored file fails the startup check', () => {
      writeFileSync(dbPath, UNREADABLE)
      const errors: string[] = []
      const recovery = createUnreadableDatabaseRecovery(dbPath, (step) => errors.push(step))
      vi.setSystemTime(new Date('2026-12-06T10:00:00.000Z'))
      // A rollback journal beside a database makes the check refuse it, and a restore
      // neither reads nor removes one: the snapshot lands and then fails its check.
      fsHooks.failOn = (op, target) => {
        if (op === 'renameSync' && target === dbPath) writeFileSync(`${dbPath}-journal`, 'hot')
        return null
      }
      const ended = {
        status: 'ended',
        keptCopyPath: join(snapshotDir, 'unreadable-database-2026-12-06T10-00-00-000Z.db')
      }

      expect(recovery.restore(NEWER)).toEqual(ended)
      expect(errors).toEqual(['restore'])

      // The restored file reads once the journal is gone, and is still not restored over.
      fsHooks.failOn = null
      rmSync(`${dbPath}-journal`)
      expect(recovery.restore(OLDER)).toEqual(ended)
      expect(markerOf(dbPath)).toBe('newer')
    })

    it('replaces nothing on a call that follows a restore', () => {
      writeFileSync(dbPath, UNREADABLE)
      const recovery = createUnreadableDatabaseRecovery(dbPath)
      expect(recovery.restore(NEWER)).toEqual({ status: 'restored' })

      expect(recovery.restore(OLDER)).toEqual({ status: 'readable' })
      expect(markerOf(dbPath)).toBe('newer')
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

      expect(recovery.restore(NEWER)).toEqual({ status: 'restored' })

      expect(existsSync(`${dbPath}-wal`)).toBe(false)
      expect(existsSync(`${dbPath}-shm`)).toBe(false)
      const latest = join(snapshotDir, 'unreadable-database-2026-12-06T10-00-01-000Z.db')
      expect(readFileSync(latest)).toEqual(UNREADABLE)
      expect(readFileSync(`${latest}-wal`, 'utf8')).toBe('later log')
      expect(readFileSync(`${latest}-shm`, 'utf8')).toBe('its index')
    })

    // A restore that stopped before its last check changed nothing, so it can be tried again,
    // and the readability check is on for every attempt.
    const failStaging = (op: string, target: string): string | null =>
      op === 'copyFileSync' && target === `${dbPath}.restore.partial` ? 'ENOSPC' : null

    it('restores on a second attempt after a restore that failed while staging', () => {
      writeFileSync(dbPath, UNREADABLE)
      const recovery = createUnreadableDatabaseRecovery(dbPath)
      fsHooks.failOn = failStaging
      expect(recovery.restore(NEWER)).toEqual({ status: 'restore_failed' })
      expect(readFileSync(dbPath)).toEqual(UNREADABLE)
      fsHooks.failOn = null

      expect(recovery.restore(OLDER)).toEqual({ status: 'restored' })
      expect(markerOf(dbPath)).toBe('older')
      // The second attempt used the copy the first one made.
      expect(keptCopies()).toHaveLength(1)
    })

    it('starts on a database repaired after a restore that failed while staging', () => {
      writeFileSync(dbPath, UNREADABLE)
      const recovery = createUnreadableDatabaseRecovery(dbPath)
      fsHooks.failOn = failStaging
      expect(recovery.restore(NEWER)).toEqual({ status: 'restore_failed' })
      expect(readFileSync(dbPath)).toEqual(UNREADABLE)
      fsHooks.failOn = null
      rmSync(dbPath)
      writeDb(dbPath, 'repaired', 47)

      expect(recovery.restore(OLDER)).toEqual({ status: 'readable' })
      expect(markerOf(dbPath)).toBe('repaired')
    })

    // A staging that fails never reached the last check, so it does not end the recovery,
    // whatever is at the database path by then (#2390 review).
    it('starts on a database put in place during a staging that then fails', () => {
      writeFileSync(dbPath, UNREADABLE)
      const recovery = createUnreadableDatabaseRecovery(dbPath)
      fsHooks.failOn = (op, target) => {
        if (!failStaging(op, target)) return null
        rmSync(dbPath)
        writeDb(dbPath, 'repaired', 47)
        return 'ENOSPC'
      }
      expect(recovery.restore(NEWER)).toEqual({ status: 'restore_failed' })
      fsHooks.failOn = null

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

    // #2403 review. The comparison runs after the last check, so a log written while that
    // check runs is never removed without a copy.
    it('stops when a write-ahead log appears during the check before the replace', () => {
      writeFileSync(dbPath, UNREADABLE)
      const recovery = createUnreadableDatabaseRecovery(dbPath)
      let staged = false
      fsHooks.afterCopy = (dest) => {
        if (dest === `${dbPath}.restore.partial`) staged = true
      }
      fsHooks.failOn = (op, target) => {
        if (staged && op === 'copyFileSync' && target.includes('.check-')) {
          staged = false
          writeFileSync(`${dbPath}-wal`, 'written during the check')
        }
        return null
      }

      expect(recovery.restore(NEWER)).toEqual({ status: 'restore_failed' })

      expect(readFileSync(dbPath)).toEqual(UNREADABLE)
      expect(readFileSync(`${dbPath}-wal`, 'utf8')).toBe('written during the check')
    })

    // What a failed restore leaves behind (#2390 review): the file's bytes can stay and
    // its write-ahead log still be gone, so the window may not say nothing changed.
    it('leaves a failed rename without the write-ahead log, which the kept copy holds', () => {
      writeFileSync(dbPath, UNREADABLE)
      writeFileSync(`${dbPath}-wal`, 'pages not yet in the file')
      const recovery = createUnreadableDatabaseRecovery(dbPath)
      fsHooks.failOn = failRename

      const ended = recovery.restore(NEWER)

      expect(readFileSync(dbPath)).toEqual(UNREADABLE)
      expect(existsSync(`${dbPath}-wal`)).toBe(false)
      const [copy] = keptCopies().filter((name) => name.endsWith('.db'))
      expect(ended).toEqual({ status: 'ended', keptCopyPath: join(snapshotDir, copy) })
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

      const ended = recovery.restore(NEWER)

      expect(readFileSync(dbPath)).toHaveLength(0)
      const [copy] = keptCopies()
      expect(ended).toEqual({ status: 'ended', keptCopyPath: join(snapshotDir, copy) })
      expect(readFileSync(join(snapshotDir, copy))).toEqual(UNREADABLE)
    })

    describe('the marker a recovery that ended leaves for the next launch', () => {
      const markerPath = (): string => restoreEndedMarkerPath(dbPath)
      const FIRST_COPY = 'unreadable-database-2026-12-06T10-00-00-000Z.db'
      const FIRST_MARKER = `{"version":1,"keptCopy":"${FIRST_COPY}","endedAt":"2026-12-06T10:00:00.000Z"}\n`

      // The file the fourth review reproduced with: unreadable with its write-ahead log, and
      // readable once a restore that fails at the rename has removed the log.
      const endAtTheRename = (): void => {
        writeDbEmptiedByItsLog(dbPath, 'original')
        vi.setSystemTime(new Date('2026-12-06T10:00:00.000Z'))
        fsHooks.failOn = failRename
        expect(createUnreadableDatabaseRecovery(dbPath).restore(NEWER)).toMatchObject({
          status: 'ended'
        })
        fsHooks.failOn = null
        vi.setSystemTime(new Date('2026-12-07T09:00:00.000Z'))
      }
      const nextLaunch = (errors: string[] = []) =>
        createUnreadableDatabaseRecovery(dbPath, (step) => errors.push(step), true)

      it('opens the window on the next launch when the failed restore left a file that reads', () => {
        writeDbEmptiedByItsLog(dbPath, 'original')
        expect(startupDatabaseState(dbPath)).toBe('unreadable')
        const recovery = createUnreadableDatabaseRecovery(dbPath)
        fsHooks.failOn = failRename

        expect(recovery.restore(NEWER)).toMatchObject({ status: 'ended' })

        fsHooks.failOn = null
        expect(existsSync(`${dbPath}-wal`)).toBe(false)
        expect(isIntactDatabase(dbPath)).toBe(true)
        expect(markerOf(dbPath)).toBe('original')
        expect(startupDatabaseState(dbPath)).toBe('restore_ended')
      })

      it('writes the marker, naming the kept copy, before the result is returned', () => {
        writeFileSync(dbPath, UNREADABLE)
        vi.setSystemTime(new Date('2026-12-06T10:00:00.000Z'))
        const seen: Array<string | null> = []
        const recovery = createUnreadableDatabaseRecovery(dbPath, () =>
          seen.push(existsSync(markerPath()) ? readFileSync(markerPath(), 'utf8') : null)
        )
        fsHooks.failOn = failRename

        const ended = recovery.restore(NEWER)

        // The log callback runs before the return, and the marker was there by then.
        expect(seen).toEqual([FIRST_MARKER])
        expect(readFileSync(markerPath(), 'utf8')).toBe(FIRST_MARKER)
        expect(readRestoreEndedMarker(dbPath)).toEqual({ keptCopy: join(snapshotDir, FIRST_COPY) })
        expect(ended).toEqual({ status: 'ended', keptCopyPath: join(snapshotDir, FIRST_COPY) })
        fsHooks.failOn = null
        expect(recovery.keep(NEWER)).toEqual(ended)
        expect(recovery.startAsIs()).toEqual(ended)
        expect(readFileSync(markerPath(), 'utf8')).toBe(FIRST_MARKER)
      })

      it('writes it when the restored file fails the startup check', () => {
        writeFileSync(dbPath, UNREADABLE)
        fsHooks.failOn = (op, target) => {
          if (op === 'renameSync' && target === dbPath) writeFileSync(`${dbPath}-journal`, 'hot')
          return null
        }

        expect(createUnreadableDatabaseRecovery(dbPath).restore(NEWER)).toMatchObject({
          status: 'ended'
        })

        const [copy] = keptCopies()
        expect(readRestoreEndedMarker(dbPath)).toEqual({ keptCopy: join(snapshotDir, copy) })
      })

      it('has ended, with the marker written, even when the log callback throws', () => {
        writeFileSync(dbPath, UNREADABLE)
        const recovery = createUnreadableDatabaseRecovery(dbPath, () => {
          throw new Error('the log is gone')
        })
        fsHooks.failOn = failRename

        expect(() => recovery.restore(NEWER)).toThrow('the log is gone')

        fsHooks.failOn = null
        expect(recovery.keep(NEWER)).toMatchObject({ status: 'ended' })
        expect(recovery.restore(OLDER)).toMatchObject({ status: 'ended' })
        expect(readFileSync(dbPath)).toEqual(UNREADABLE)
        expect(startupDatabaseState(dbPath)).toBe('restore_ended')
      })

      it('still ends the recovery, and logs it, when the marker cannot be written', () => {
        writeFileSync(dbPath, UNREADABLE)
        // A folder at the marker's path: it cannot be opened for writing.
        mkdirSync(markerPath())
        const errors: string[] = []
        const recovery = createUnreadableDatabaseRecovery(dbPath, (step) => errors.push(step))
        fsHooks.failOn = failRename

        expect(recovery.restore(NEWER)).toMatchObject({ status: 'ended' })

        expect(errors).toEqual(['marker', 'restore'])
        expect(recovery.keep(NEWER)).toMatchObject({ status: 'ended' })
      })

      it('writes none for a restore that stopped before the replace, or that restored', () => {
        writeFileSync(dbPath, UNREADABLE)
        const recovery = createUnreadableDatabaseRecovery(dbPath)
        fsHooks.failOn = (op, target) =>
          op === 'copyFileSync' && target.endsWith('.restore.partial') ? 'ENOSPC' : null
        expect(recovery.restore(NEWER)).toEqual({ status: 'restore_failed' })
        expect(existsSync(markerPath())).toBe(false)
        fsHooks.failOn = null

        expect(recovery.restore(NEWER)).toEqual({ status: 'restored' })

        expect(existsSync(markerPath())).toBe(false)
        expect(startupDatabaseState(dbPath)).toBe('intact')
      })

      it('does not start on a file that reads on the next launch: the copy step copies it', () => {
        endAtTheRename()
        const main = readFileSync(dbPath)
        const recovery = nextLaunch()

        expect(recovery.keep(OLDER)).toEqual({ status: 'kept' })

        expect(readFileSync(dbPath)).toEqual(main)
        expect(markerOf(dbPath)).toBe('original')
        expect(
          readFileSync(join(snapshotDir, 'unreadable-database-2026-12-07T09-00-00-000Z.db'))
        ).toEqual(main)
        expect(readFileSync(markerPath(), 'utf8')).toBe(FIRST_MARKER)
      })

      it('restores over a file that reads on the next launch, and removes the marker', () => {
        endAtTheRename()
        const main = readFileSync(dbPath)
        const errors: string[] = []

        expect(nextLaunch(errors).restore(OLDER)).toEqual({ status: 'restored' })

        expect(markerOf(dbPath)).toBe('older')
        expect(
          readFileSync(join(snapshotDir, 'unreadable-database-2026-12-07T09-00-00-000Z.db'))
        ).toEqual(main)
        expect(existsSync(markerPath())).toBe(false)
        expect(startupDatabaseState(dbPath)).toBe('intact')
        expect(errors).toEqual([])
      })

      it('starts on the file as it is when the operator chooses that, and removes the marker', () => {
        endAtTheRename()
        const before = everyFile().filter(([path]) => path !== markerPath())
        const errors: string[] = []

        expect(nextLaunch(errors).startAsIs()).toEqual({ status: 'started' })

        expect(existsSync(markerPath())).toBe(false)
        expect(everyFile()).toEqual(before)
        expect(startupDatabaseState(dbPath)).toBe('intact')
        expect(errors).toEqual([])
      })

      it('keeps the marker through everything short of a restore or that start', () => {
        endAtTheRename()
        const recovery = nextLaunch()
        writeFileSync(join(snapshotDir, NEWER), 'not a database')
        expect(recovery.restore(NEWER)).toEqual({ status: 'snapshot_refused' })
        expect(recovery.keep(OLDER)).toEqual({ status: 'kept' })
        fsHooks.failOn = (op, target) =>
          op === 'copyFileSync' && target.endsWith('.restore.partial') ? 'ENOSPC' : null
        expect(recovery.restore(OLDER)).toEqual({ status: 'restore_failed' })
        fsHooks.failOn = null
        // Nor does a launch that offers no such start remove it.
        expect(createUnreadableDatabaseRecovery(dbPath).startAsIs()).toEqual({
          status: 'not_offered'
        })

        expect(readFileSync(markerPath(), 'utf8')).toBe(FIRST_MARKER)
        expect(startupDatabaseState(dbPath)).toBe('restore_ended')
      })

      it('keeps the marker when the copy it names is gone', () => {
        endAtTheRename()
        for (const name of keptCopies()) rmSync(join(snapshotDir, name))

        expect(readRestoreEndedMarker(dbPath)).toEqual({ keptCopy: join(snapshotDir, FIRST_COPY) })
        expect(readFileSync(markerPath(), 'utf8')).toBe(FIRST_MARKER)
        expect(startupDatabaseState(dbPath)).toBe('restore_ended')
      })

      it('refuses the start, and keeps the marker, when the file cannot be read', () => {
        endAtTheRename()
        writeFileSync(dbPath, UNREADABLE)

        expect(nextLaunch().startAsIs()).toEqual({ status: 'unreadable' })

        expect(readFileSync(markerPath(), 'utf8')).toBe(FIRST_MARKER)
        expect(readFileSync(dbPath)).toEqual(UNREADABLE)
      })

      it('creates no database when the file is gone on the next launch', () => {
        endAtTheRename()
        rmSync(dbPath)
        const recovery = nextLaunch()

        expect(recovery.startAsIs()).toEqual({ status: 'unreadable' })
        expect(recovery.restore(OLDER)).toEqual({ status: 'copy_failed', cause: 'unknown' })

        expect(existsSync(dbPath)).toBe(false)
        expect(startupDatabaseState(dbPath)).toBe('restore_ended')
      })

      it('keeps naming the first copy when a restore on the next launch ends it again', () => {
        endAtTheRename()
        const recovery = nextLaunch()
        fsHooks.failOn = failRename

        expect(recovery.restore(OLDER)).toEqual({
          status: 'ended',
          keptCopyPath: join(snapshotDir, 'unreadable-database-2026-12-07T09-00-00-000Z.db')
        })

        fsHooks.failOn = null
        expect(readFileSync(markerPath(), 'utf8')).toBe(FIRST_MARKER)
        expect(recovery.startAsIs()).toMatchObject({ status: 'ended' })
        expect(existsSync(markerPath())).toBe(true)
      })

      it('writes a marker over one that names no copy', () => {
        writeFileSync(dbPath, UNREADABLE)
        writeFileSync(markerPath(), 'half a mark')
        expect(readRestoreEndedMarker(dbPath)).toEqual({ keptCopy: null })
        vi.setSystemTime(new Date('2026-12-06T10:00:00.000Z'))
        fsHooks.failOn = failRename

        nextLaunch().restore(NEWER)

        expect(readFileSync(markerPath(), 'utf8')).toBe(FIRST_MARKER)
      })

      it('reads no marker where there is none, and no copy from a name outside the folder', () => {
        expect(readRestoreEndedMarker(dbPath)).toBeNull()
        writeFileSync(markerPath(), JSON.stringify({ keptCopy: '../birdbrain.db' }))

        expect(readRestoreEndedMarker(dbPath)).toEqual({ keptCopy: null })
      })

      it.each([
        ['a path after the prefix', 'unreadable-database-/../../birdbrain.db'],
        ['a folder before the prefix', `../unreadable-database-2026-12-06T10-00-00-000Z.db`],
        ['a path after a whole kept-copy name', `${FIRST_COPY}/../../birdbrain.db`],
        ['a line break after the name', `${FIRST_COPY}\n`]
      ])('reads no copy from a name that holds a kept-copy name and %s', (_what, keptCopy) => {
        writeFileSync(markerPath(), JSON.stringify({ keptCopy: FIRST_COPY }))
        expect(readRestoreEndedMarker(dbPath)).toEqual({ keptCopy: join(snapshotDir, FIRST_COPY) })

        writeFileSync(markerPath(), JSON.stringify({ keptCopy }))

        expect(readRestoreEndedMarker(dbPath)).toEqual({ keptCopy: null })
      })

      it('flushes the marker to disk before it closes it', () => {
        writeFileSync(dbPath, UNREADABLE)
        const recovery = createUnreadableDatabaseRecovery(dbPath)
        fsHooks.failOn = failRename
        fsHooks.calls = []

        recovery.restore(NEWER)

        const calls = fsHooks.calls
        fsHooks.calls = null
        // The marker is the only file here written through a descriptor.
        expect(calls.filter((name) => name === 'writeSync')).toHaveLength(1)
        const written = calls.indexOf('writeSync')
        expect(calls.slice(written, written + 3)).toEqual(['writeSync', 'fsyncSync', 'closeSync'])
      })

      it('still restores, and logs it, when the marker cannot be removed', () => {
        writeFileSync(dbPath, UNREADABLE)
        // A folder with a file in it at the marker's path: removing it fails.
        mkdirSync(markerPath())
        writeFileSync(join(markerPath(), 'held'), '')
        const errors: string[] = []

        expect(nextLaunch(errors).restore(NEWER)).toEqual({ status: 'restored' })

        expect(errors).toEqual(['marker'])
        expect(markerOf(dbPath)).toBe('newer')
      })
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
