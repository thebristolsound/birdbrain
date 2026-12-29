import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { createHash } from 'node:crypto'
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  readlinkSync,
  renameSync,
  rmSync,
  symlinkSync,
  truncateSync,
  unlinkSync,
  utimesSync,
  writeFileSync
} from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import Database from 'better-sqlite3'

// The copy and the restore fail on a full disk or a refused rename, which real
// files do not produce on demand. The calls are wrapped as
// dbSnapshotsRestore.test.ts wraps them: they pass through unless a test names
// the file a call must fail on.
type FailingOp = 'copyFileSync' | 'copyFile' | 'renameSync' | 'linkSync' | 'rmSync'

const fsHooks = vi.hoisted(() => ({
  failOn: null as null | ((op: FailingOp, target: string) => string | null),
  // After either copy has written `dest`.
  afterCopy: null as null | ((dest: string) => void),
  // Before a read stream of the file at `path` starts.
  onRead: null as null | ((path: string) => void),
  // Once that stream has read the whole file, before the code under test hears of it.
  afterRead: null as null | ((path: string) => void),
  // Gives every file the same change time in a look that asked for `bigint`, so that a test
  // holds the other values of the stamp: a swap and a rewrite both move the change time.
  hideChangeTime: false,
  // Gives the file at this path another device number in such a look.
  otherDevice: null as null | string,
  // While this is a list, every synchronous file-system call is added to it by name, and so
  // are the asynchronous copy, the flush of a file handle and the start of a read stream.
  calls: null as null | string[]
}))

vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>()
  const fail = (op: FailingOp, target: string): void => {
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
    },
    linkSync: (existing: string, path: string) => {
      fsHooks.calls?.push('linkSync')
      fail('linkSync', path)
      return actual.linkSync(existing, path)
    },
    rmSync: (path: string, options?: Parameters<typeof actual.rmSync>[1]) => {
      fsHooks.calls?.push('rmSync')
      fail('rmSync', path)
      return actual.rmSync(path, options)
    },
    statSync: (...args: Parameters<typeof actual.statSync>) => {
      fsHooks.calls?.push('statSync')
      const found = actual.statSync(...args)
      if (found && 'ctimeNs' in found) {
        if (fsHooks.hideChangeTime) found.ctimeNs = 0n
        if (fsHooks.otherDevice === String(args[0])) found.dev += 1n
      }
      return found
    },
    createReadStream: (...args: Parameters<typeof actual.createReadStream>) => {
      fsHooks.calls?.push('createReadStream')
      fsHooks.onRead?.(String(args[0]))
      const stream = actual.createReadStream(...args)
      stream.once('end', () => fsHooks.afterRead?.(String(args[0])))
      return stream
    }
  }
})

vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>()
  return {
    ...actual,
    copyFile: async (src: string, dest: string, mode?: number) => {
      fsHooks.calls?.push('copyFile')
      const code = fsHooks.failOn?.('copyFile', dest)
      if (code) throw Object.assign(new Error('injected copyFile failure'), { code })
      await actual.copyFile(src, dest, mode)
      fsHooks.afterCopy?.(dest)
    },
    open: async (...args: Parameters<typeof actual.open>) => {
      const handle = await actual.open(...args)
      const sync = handle.sync.bind(handle)
      handle.sync = () => {
        fsHooks.calls?.push('sync')
        return sync()
      }
      return handle
    }
  }
})

import { LATEST_SCHEMA_VERSION, closeDatabase, initDatabase } from '@main/services/db/core'
import {
  isIntactDatabase,
  isRestorableSnapshot,
  listSnapshots,
  snapshotDirFor
} from '@main/services/db/dbSnapshots'
import {
  RecoveryBusyError,
  UNREADABLE_COPY_PREFIX,
  UnreadableCopyError,
  createUnreadableDatabaseRecovery,
  keepLogBeforeBuild,
  keepUnreadableDatabase,
  readRestoreEndedMarker,
  restoreEndedMarkerPath,
  sha256OfFile,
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

// The file a first launch leaves when it stops before its first table (#2391): `connect` in
// core.ts creates it, and turning the write-ahead log on writes its first page.
function writeUnfinishedDb(path: string, userVersion = 0): void {
  const db = new Database(path)
  let pageSize: unknown
  try {
    db.pragma('journal_mode = WAL')
    if (userVersion) db.pragma(`user_version = ${userVersion}`)
    pageSize = db.pragma('page_size', { simple: true })
  } finally {
    db.close()
  }
  expect(readFileSync(path)).toHaveLength(pageSize as number)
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
const BEFORE_RESTORE = 'before-restore-v46-2026-11-20T08-30-00-000Z.db'
const UNREADABLE = Buffer.from('what a bad write left where birdbrain.db was')

describe('startup recovery of an unreadable database', () => {
  let dir: string
  let dbPath: string
  let snapshotDir: string

  const keptCopies = (): string[] =>
    readdirSync(snapshotDir).filter((name) => name.startsWith(UNREADABLE_COPY_PREFIX))

  const removeSnapshots = (): void => {
    for (const name of [NEWER, OLDER]) rmSync(join(snapshotDir, name))
  }

  // The first read of the live index proves its copy. The second is in the comparison before
  // the replace, which has read the log by then.
  const rewriteLogWhileIndexIsCompared = (bytes: string, modified?: Date): void => {
    let reads = 0
    fsHooks.onRead = (path) => {
      if (path !== `${dbPath}-shm` || ++reads !== 2) return
      writeFileSync(`${dbPath}-wal`, bytes)
      if (modified) utimesSync(`${dbPath}-wal`, modified, modified)
    }
  }

  // The live index is the last file the comparison reads, so `change` runs after every hash
  // and before the last look.
  const onceIndexIsCompared = (change: () => void): void => {
    let reads = 0
    fsHooks.afterRead = (path) => {
      if (path === `${dbPath}-shm` && ++reads === 2) change()
    }
  }

  // The one modification time of a file and of what is put in its place.
  const SAME_TIME = new Date('2026-12-01T09:00:00.000Z')
  const setSameTime = (path: string): void => utimesSync(path, SAME_TIME, SAME_TIME)

  // Another program writes a file beside the one at `path` and renames it into place.
  const swapFor = (path: string, bytes: string | Buffer): void => {
    writeFileSync(`${path}.other`, bytes)
    setSameTime(`${path}.other`)
    renameSync(`${path}.other`, path)
  }

  // A path no look can examine, on any account.
  const linkToItself = (path: string): void => symlinkSync(basename(path), path)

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
    fsHooks.onRead = null
    fsHooks.afterRead = null
    fsHooks.hideChangeTime = false
    fsHooks.otherDevice = null
    fsHooks.calls = null
    vi.useRealTimers()
    closeDatabase()
    rmSync(dir, { recursive: true, force: true })
  })

  describe('startupDatabaseState', () => {
    it('reads no file and no stored copy as a first launch, which creates a database', async () => {
      removeSnapshots()

      expect(startupDatabaseState(dbPath)).toBe('first_launch')
      expect(existsSync(dbPath)).toBe(false)

      await initDatabase(dbPath)
      closeDatabase()

      expect(startupDatabaseState(dbPath)).toBe('intact')
    })

    // #429. Both halves in one test: before the fix every absent file read as `missing`.
    it.each([
      ['an update', NEWER],
      ['a restore', BEFORE_RESTORE]
    ])('tells a missing file with a stored copy from before %s from a first launch', (_, name) => {
      removeSnapshots()
      writeDb(join(snapshotDir, name), 'the only copy', 46)

      expect(startupDatabaseState(dbPath)).toBe('missing')
      expect(readdirSync(dir)).toEqual([basename(snapshotDir)])
      expect(readdirSync(snapshotDir)).toEqual([name])

      rmSync(join(snapshotDir, name))
      expect(startupDatabaseState(dbPath)).toBe('first_launch')
    })

    it.each<[string, () => void]>([
      ['no copies folder', () => rmSync(snapshotDir, { recursive: true })],
      ['an empty copies folder', () => removeSnapshots()],
      [
        'a copies folder with only names the listing ignores',
        () => {
          removeSnapshots()
          for (const name of [
            `${NEWER}.partial`,
            'unreadable-database-2026-12-06T10-00-00-000Z.db',
            'notes.txt'
          ]) {
            writeFileSync(join(snapshotDir, name), name)
          }
        }
      ]
    ])('reads no file and %s as a first launch', (_what, arrange) => {
      arrange()

      expect(startupDatabaseState(dbPath)).toBe('first_launch')
    })

    it.each<[string, string, () => void]>([
      ['is a plain file', 'ENOTDIR', () => writeFileSync(snapshotDir, 'not a folder')],
      ['is a link to a folder that is gone', 'ENOENT', () => symlinkSync('gone', snapshotDir)]
    ])(
      'does not read an unlistable copies folder as a first launch: it %s',
      (_what, errno, arrange) => {
        rmSync(snapshotDir, { recursive: true })
        arrange()

        expect(() => startupDatabaseState(dbPath)).toThrow(errno)
        expect(existsSync(dbPath)).toBe(false)
      }
    )

    it('does not read a copy it cannot examine as a first launch', () => {
      removeSnapshots()
      symlinkSync('gone', join(snapshotDir, OLDER))

      expect(() => startupDatabaseState(dbPath)).toThrow('ENOENT')
      expect(existsSync(dbPath)).toBe(false)

      writeDb(join(snapshotDir, NEWER), 'newer', 46)
      expect(startupDatabaseState(dbPath)).toBe('missing')
    })

    it('does not read a database path it cannot examine as missing', () => {
      symlinkSync(basename(dbPath), dbPath)

      expect(() => startupDatabaseState(dbPath)).toThrow('ELOOP')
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

  // #2391, ruling of 2026-12-27: a database with no table is a first launch that did not
  // finish, and is built, but only with no saved copy and no Case folder on disk.
  describe('a first launch that stopped before its first table', () => {
    // Bytes SQLite does not take for a log: it ignores them, and writes over them.
    const LOST_LOG = Buffer.alloc(8192, 'a log that does not check out ')

    const elsewhere = (): string => join(dir, 'elsewhere')

    const saveSettings = (settings: unknown): void =>
      writeFileSync(join(dir, 'settings.json'), JSON.stringify(settings))

    const expectRefused = (): void => {
      const found = bytesAt(dbPath)

      expect(startupDatabaseState(dbPath)).toBe('unreadable')

      expect(bytesAt(dbPath)).toEqual(found)
    }

    beforeEach(() => {
      rmSync(snapshotDir, { recursive: true })
    })

    it('is built into the database a first launch with no file builds', async () => {
      const describeDb = (path: string): unknown => {
        const db = new Database(path, { readonly: true })
        try {
          return {
            schema: db
              .prepare('SELECT type, name, tbl_name, sql FROM sqlite_master ORDER BY type, name')
              .all(),
            version: db.pragma('user_version', { simple: true }),
            cases: db.prepare('SELECT * FROM cases').all()
          }
        } finally {
          db.close()
        }
      }
      mkdirSync(elsewhere())
      const reference = join(elsewhere(), 'birdbrain.db')
      await initDatabase(reference)
      closeDatabase()
      writeUnfinishedDb(dbPath)

      expect(startupDatabaseState(dbPath)).toBe('unfinished_first_launch')
      await initDatabase(dbPath)
      closeDatabase()

      const built = describeDb(dbPath)
      expect(built).toEqual(describeDb(reference))
      expect(built).toMatchObject({ version: LATEST_SCHEMA_VERSION, cases: [] })
      expect(existsSync(snapshotDir)).toBe(false)
      expect(startupDatabaseState(dbPath)).toBe('intact')
    })

    it('is recognised with an empty log and an index beside it, and nothing is written', async () => {
      const db = new Database(dbPath)
      let main: Buffer
      let log: Buffer
      let index: Buffer
      try {
        db.pragma('journal_mode = WAL')
        db.prepare('SELECT count(*) FROM sqlite_master').get()
        main = readFileSync(dbPath)
        log = readFileSync(`${dbPath}-wal`)
        index = readFileSync(`${dbPath}-shm`)
      } finally {
        db.close()
      }
      expect(log).toHaveLength(0)
      writeFileSync(dbPath, main)
      writeFileSync(`${dbPath}-wal`, log)
      writeFileSync(`${dbPath}-shm`, index)
      const found = bytesAt(dbPath)
      const onError = vi.fn()
      const onKept = vi.fn()

      expect(startupDatabaseState(dbPath)).toBe('unfinished_first_launch')
      expect(await keepLogBeforeBuild(dbPath, onError, onKept)).toBe('unfinished_first_launch')

      expect(bytesAt(dbPath)).toEqual(found)
      expect(existsSync(snapshotDir)).toBe(false)
      expect(onError).not.toHaveBeenCalled()
      expect(onKept).not.toHaveBeenCalled()
    })

    it.each<[string, string, (path: string) => void]>([
      ['from before an update', NEWER, (path) => writeDb(path, 'newer', 46)],
      ['from before a restore', BEFORE_RESTORE, (path) => writeDb(path, 'replaced', 46)],
      ['that is not a database', OLDER, (path) => writeFileSync(path, UNREADABLE)]
    ])('stays refused with a saved copy %s', (_what, name, write) => {
      writeUnfinishedDb(dbPath)
      mkdirSync(snapshotDir)
      write(join(snapshotDir, name))

      expectRefused()
    })

    it('stays refused when the folder of saved copies cannot be listed', () => {
      writeUnfinishedDb(dbPath)
      writeFileSync(snapshotDir, 'not a folder')

      expectRefused()
    })

    it.each<[string, () => void]>([
      [
        'a folder in the default location',
        () => mkdirSync(join(dir, 'captures', 'case-1'), { recursive: true })
      ],
      [
        'a folder in the configured location',
        () => {
          mkdirSync(join(elsewhere(), 'case-1'), { recursive: true })
          saveSettings({ storagePath: elsewhere() })
        }
      ],
      [
        'a folder in the default location while the configured one is empty',
        () => {
          mkdirSync(elsewhere())
          saveSettings({ storagePath: elsewhere() })
          mkdirSync(join(dir, 'captures', 'case-1'), { recursive: true })
        }
      ],
      [
        'a link in the default location',
        () => {
          mkdirSync(join(dir, 'captures'))
          symlinkSync('gone', join(dir, 'captures', 'case-1'))
        }
      ],
      [
        'a link in the configured location',
        () => {
          mkdirSync(elsewhere())
          symlinkSync('gone', join(elsewhere(), 'case-1'))
          saveSettings({ storagePath: elsewhere() })
        }
      ]
    ])('stays refused with %s', (_what, arrange) => {
      writeUnfinishedDb(dbPath)
      arrange()

      expectRefused()
    })

    it.each<[string, () => void]>([
      ['settings that are cut off', () => writeFileSync(join(dir, 'settings.json'), '{"stor')],
      ['a folder in place of the settings file', () => mkdirSync(join(dir, 'settings.json'))],
      ['settings that are a list', () => saveSettings([])],
      ['settings that are null', () => saveSettings(null)],
      ['settings that are a number', () => saveSettings(7)],
      ['settings that are a text', () => saveSettings('elsewhere')],
      ['a storage location that is a number', () => saveSettings({ storagePath: 7 })],
      ['a storage location that is null', () => saveSettings({ storagePath: null })],
      [
        'a settings file that is a link to nothing',
        () => symlinkSync('gone', join(dir, 'settings.json'))
      ],
      ['a configured location that is absent', () => saveSettings({ storagePath: elsewhere() })],
      [
        'a configured location that is a plain file',
        () => {
          writeFileSync(elsewhere(), 'not a folder')
          saveSettings({ storagePath: elsewhere() })
        }
      ],
      [
        'a configured location that is a link to nothing',
        () => {
          symlinkSync('gone', elsewhere())
          saveSettings({ storagePath: elsewhere() })
        }
      ],
      [
        'a default location that is a plain file',
        () => writeFileSync(join(dir, 'captures'), 'not a folder')
      ],
      [
        'a default location that is a link to nothing',
        () => symlinkSync('gone', join(dir, 'captures'))
      ]
    ])('stays refused when it cannot tell whether there is a Case folder: %s', (_what, arrange) => {
      writeUnfinishedDb(dbPath)
      arrange()

      expectRefused()
    })

    it.each<[string, () => void]>([
      ['settings that name no storage location', () => saveSettings({ operatorName: 'A' })],
      ['settings with an empty storage location', () => saveSettings({ storagePath: '' })],
      [
        'a configured location that is empty',
        () => {
          mkdirSync(elsewhere())
          saveSettings({ storagePath: elsewhere() })
        }
      ],
      [
        'only a plain file in the default location',
        () => {
          mkdirSync(join(dir, 'captures'))
          writeFileSync(join(dir, 'captures', 'notes.txt'), 'no Case')
        }
      ]
    ])('is recognised with %s', (_what, arrange) => {
      writeUnfinishedDb(dbPath)
      arrange()

      expect(startupDatabaseState(dbPath)).toBe('unfinished_first_launch')
    })

    it.each<[string, () => void]>([
      ['a file of zero bytes', () => writeFileSync(dbPath, '')],
      ['a file that is not a database', () => writeFileSync(dbPath, UNREADABLE)],
      [
        'a file with a hot journal',
        () => {
          writeUnfinishedDb(dbPath)
          writeFileSync(`${dbPath}-journal`, 'hot')
        }
      ],
      ['a file with no table and a later version', () => writeUnfinishedDb(dbPath, 27)],
      [
        'a file with no table and a page of bytes after its first',
        () => {
          writeUnfinishedDb(dbPath)
          appendFileSync(dbPath, Buffer.alloc(readFileSync(dbPath).length, 'a record '))
        }
      ],
      [
        'a file with no table and less than one page',
        () => {
          writeUnfinishedDb(dbPath)
          truncateSync(dbPath, 2048)
        }
      ]
    ])('is not read into %s, with no saved copy and no Case folder', (_what, write) => {
      write()

      expectRefused()
    })

    it('comes after the marker of an ended restore', () => {
      writeUnfinishedDb(dbPath)
      writeFileSync(restoreEndedMarkerPath(dbPath), 'any bytes')

      expect(startupDatabaseState(dbPath)).toBe('restore_ended')
    })

    it('is not recognised when the marker of an ended restore cannot be examined', () => {
      writeUnfinishedDb(dbPath)
      const marker = restoreEndedMarkerPath(dbPath)
      symlinkSync(basename(marker), marker)
      const found = bytesAt(dbPath)

      expect(() => startupDatabaseState(dbPath)).toThrow(expect.objectContaining({ code: 'ELOOP' }))

      expect(bytesAt(dbPath)).toEqual(found)
    })

    it('stays refused after a confirmed empty start that was cut off, while a copy is stored', async () => {
      mkdirSync(snapshotDir)
      writeDb(join(snapshotDir, NEWER), 'newer', 46)
      const copy = bytesAt(join(snapshotDir, NEWER))
      const recovery = createUnreadableDatabaseRecovery(dbPath, () => {}, 'missing')
      expect(await recovery.startEmpty()).toEqual({ status: 'started' })
      writeUnfinishedDb(dbPath)

      expectRefused()

      expect(readdirSync(snapshotDir)).toEqual([NEWER])
      expect(bytesAt(join(snapshotDir, NEWER))).toEqual(copy)
    })

    // Until its first checkpoint a new installation has its whole database in the log, and a
    // Case with no Capture has no folder. SQLite writes over a log it cannot read.
    describe('with a log that holds bytes SQLite cannot use', () => {
      const onError = vi.fn()
      const onKept = vi.fn()

      const leaveLostLog = (path: string): void => {
        writeUnfinishedDb(path)
        writeFileSync(`${path}-wal`, LOST_LOG)
      }

      // Runs `change` once the copy of the index is made, the last of the three.
      const onceIndexIsCopied = (change: () => void): void => {
        writeFileSync(`${dbPath}-shm`, 'an index')
        fsHooks.afterCopy = (dest) => {
          if (dest.startsWith(snapshotDir) && dest.endsWith('-shm.partial')) change()
        }
      }

      beforeEach(() => {
        onError.mockReset()
        onKept.mockReset()
        leaveLostLog(dbPath)
      })

      it('keeps the log before the build', async () => {
        const found = bytesAt(dbPath)
        expect(startupDatabaseState(dbPath)).toBe('unfinished_first_launch')

        expect(await keepLogBeforeBuild(dbPath, onError, onKept)).toBe('unfinished_first_launch')

        expect(onKept).toHaveBeenCalledTimes(1)
        const [kept, keptLog, ...others] = keptCopies().sort()
        expect(others).toEqual([])
        expect(keptLog).toBe(`${kept}-wal`)
        expect(bytesAt(join(snapshotDir, kept))).toEqual(found)
        expect(bytesAt(dbPath)).toEqual(found)
        expect(onError).not.toHaveBeenCalled()

        await initDatabase(dbPath)
        closeDatabase()
        expect(startupDatabaseState(dbPath)).toBe('intact')
        expect(readFileSync(join(snapshotDir, keptLog))).toEqual(LOST_LOG)
      })

      it('refuses when the log changes once it is copied', async () => {
        onceIndexIsCopied(() => writeFileSync(`${dbPath}-wal`, 'written since'))

        expect(await keepLogBeforeBuild(dbPath, onError, onKept)).toBe('unreadable')

        expect(onKept).toHaveBeenCalledTimes(1)
        expect(onError).toHaveBeenCalledTimes(1)
        expect(readFileSync(`${dbPath}-wal`, 'utf8')).toBe('written since')
      })

      it('refuses when another log of the same size and time takes its place', async () => {
        const other = Buffer.alloc(LOST_LOG.length, 'another log ')
        expect(other.equals(LOST_LOG)).toBe(false)
        setSameTime(`${dbPath}-wal`)
        onceIndexIsCopied(() => swapFor(`${dbPath}-wal`, other))
        fsHooks.hideChangeTime = true

        expect(await keepLogBeforeBuild(dbPath, onError, onKept)).toBe('unreadable')

        expect(onKept).toHaveBeenCalledTimes(1)
        expect(onError).toHaveBeenCalledTimes(1)
        expect(readFileSync(`${dbPath}-wal`)).toEqual(other)
      })

      it('refuses with the error of the look when the log cannot be examined once it is copied', async () => {
        onceIndexIsCopied(() => {
          rmSync(`${dbPath}-wal`)
          linkToItself(`${dbPath}-wal`)
        })

        expect(await keepLogBeforeBuild(dbPath, onError, onKept)).toBe('unreadable')

        expect(onKept).toHaveBeenCalledTimes(1)
        expect(onError).toHaveBeenCalledTimes(1)
        expect(onError.mock.calls[0][0]).toMatchObject({ code: 'ELOOP' })
      })

      it('looks at the disk again after the copy', async () => {
        onceIndexIsCopied(() => writeDb(join(snapshotDir, NEWER), 'newer', 46))

        expect(await keepLogBeforeBuild(dbPath, onError)).toBe('unreadable')

        expect(onError).not.toHaveBeenCalled()
      })

      it('refuses a link to a file with such a log, which it would not copy', async () => {
        for (const suffix of ['', '-wal']) rmSync(`${dbPath}${suffix}`)
        mkdirSync(elsewhere())
        const target = join(elsewhere(), 'birdbrain.db')
        leaveLostLog(target)
        symlinkSync(target, dbPath)
        const found = bytesAt(target)

        expect(await keepLogBeforeBuild(dbPath, onError)).toBe('unreadable')

        expect(onError).toHaveBeenCalledTimes(1)
        expect(bytesAt(target)).toEqual(found)
      })

      it('refuses when the disk has no room for the copy', async () => {
        const found = bytesAt(dbPath)
        fsHooks.failOn = (op) => (op === 'copyFile' ? 'ENOSPC' : null)

        expect(await keepLogBeforeBuild(dbPath, onError, onKept)).toBe('unreadable')

        expect(onError).toHaveBeenCalledTimes(1)
        expect(onError.mock.calls[0][0]).toMatchObject({ failure: 'disk-full' })
        expect(onKept).not.toHaveBeenCalled()
        expect(bytesAt(dbPath)).toEqual(found)
        expect(keptCopies()).toEqual([])
      })

      it('refuses when the log cannot be examined', async () => {
        rmSync(`${dbPath}-wal`)
        symlinkSync('birdbrain.db-wal', `${dbPath}-wal`)

        expect(await keepLogBeforeBuild(dbPath, onError)).toBe('unreadable')

        expect(onError).toHaveBeenCalledTimes(1)
        expect(onError.mock.calls[0][0]).toMatchObject({ code: 'ELOOP' })
      })

      // `startupDatabaseState` removes such a link, so it is not called first.
      it('refuses when the index cannot be examined', async () => {
        linkToItself(`${dbPath}-shm`)

        expect(await keepLogBeforeBuild(dbPath, onError, onKept)).toBe('unreadable')

        expect(onError).toHaveBeenCalledTimes(1)
        expect(onError.mock.calls[0][0]).toMatchObject({ code: 'ELOOP' })
        expect(onKept).not.toHaveBeenCalled()
        // The first copy would have made the folder.
        expect(existsSync(snapshotDir)).toBe(false)
        expect(readlinkSync(`${dbPath}-shm`)).toBe('birdbrain.db-shm')
      })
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

    it('throws for a database that reads when the marker cannot be examined', () => {
      writeDb(dbPath, 'reads', 47)
      expect(startupDatabaseState(dbPath)).toBe('intact')
      const marker = restoreEndedMarkerPath(dbPath)
      symlinkSync(basename(marker), marker)

      expect(() => startupDatabaseState(dbPath)).toThrow(expect.objectContaining({ code: 'ELOOP' }))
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

    it('keeps a copy of the file, its log and its index as the launch check found them', async () => {
      leaveLogWithStaleIndex(dbPath, 'DROP TABLE marker')
      const found = bytesAt(dbPath)
      expect(startupDatabaseState(dbPath)).toBe('unreadable')
      const recovery = createUnreadableDatabaseRecovery(dbPath)
      vi.setSystemTime(new Date('2026-12-06T10:00:00.000Z'))
      const copy = 'unreadable-database-2026-12-06T10-00-00-000Z.db'

      expect(await recovery.keep(NEWER)).toEqual({ status: 'kept' })

      expect(bytesAt(dbPath)).toEqual(found)
      expect(bytesAt(join(snapshotDir, copy))).toEqual(found)
      // The restore checks the file again first, and reuses the copy only while the file and
      // both sidecars still match it.
      vi.setSystemTime(new Date('2026-12-06T10:00:01.000Z'))
      expect(await recovery.restore(NEWER)).toEqual({ status: 'restored' })
      expect(keptCopies().filter((name) => name.endsWith('.db'))).toEqual([copy])
    })

    it('leaves them as they were when the file reads by the time the snapshot is staged', async () => {
      leaveLogWithStaleIndex(dbPath, 'DROP TABLE marker')
      const recovery = createUnreadableDatabaseRecovery(dbPath)
      let staged: Record<string, string | null> | null = null
      fsHooks.afterCopy = (dest) => {
        if (dest !== `${dbPath}.restore.partial`) return
        for (const suffix of ['', '-wal', '-shm']) rmSync(`${dbPath}${suffix}`)
        leaveLogWithStaleIndex(dbPath, `UPDATE marker SET name = 'repaired'`)
        staged = bytesAt(dbPath)
      }

      expect(await recovery.restore(NEWER)).toEqual({ status: 'readable' })

      expect(staged).not.toBeNull()
      expect(bytesAt(dbPath)).toEqual(staged)
    })

    it('leaves them as they were when the operator starts on the file after an ended restore', () => {
      leaveLogWithStaleIndex(dbPath, `UPDATE marker SET name = 'updated'`)
      writeFileSync(restoreEndedMarkerPath(dbPath), 'any bytes')
      const found = bytesAt(dbPath)

      expect(
        createUnreadableDatabaseRecovery(dbPath, () => {}, 'restore_ended').startAsIs()
      ).toEqual({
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
    it('copies the file byte for byte, and the write-ahead log beside it', async () => {
      writeFileSync(dbPath, UNREADABLE)
      writeFileSync(`${dbPath}-wal`, 'pages not yet in the file')

      const copy = await keepUnreadableDatabase(dbPath, null, new Date('2026-12-06T10:00:00.000Z'))

      expect(copy).toBe(join(snapshotDir, 'unreadable-database-2026-12-06T10-00-00-000Z.db'))
      expect(readFileSync(copy)).toEqual(UNREADABLE)
      expect(readFileSync(`${copy}-wal`, 'utf8')).toBe('pages not yet in the file')
      expect(existsSync(`${copy}-shm`)).toBe(false)
      expect(readFileSync(dbPath)).toEqual(UNREADABLE)
      // Nothing is left under a staging name.
      expect(keptCopies().sort()).toEqual([basename(copy), `${basename(copy)}-wal`])
    })

    it('copies a zero-byte file as a zero-byte file', async () => {
      writeFileSync(dbPath, '')

      expect(readFileSync(await keepUnreadableDatabase(dbPath))).toHaveLength(0)
    })

    it('creates the snapshot folder when there is none', async () => {
      rmSync(snapshotDir, { recursive: true })
      writeFileSync(dbPath, UNREADABLE)

      expect(readFileSync(await keepUnreadableDatabase(dbPath))).toEqual(UNREADABLE)
    })

    it('returns the earlier copy, and writes nothing, while it still holds the same bytes', async () => {
      writeFileSync(dbPath, UNREADABLE)
      const first = await keepUnreadableDatabase(dbPath, null, new Date('2026-12-06T10:00:00.000Z'))
      fsHooks.calls = []

      expect(await keepUnreadableDatabase(dbPath, first)).toBe(first)
      const calls = fsHooks.calls
      fsHooks.calls = null
      expect(keptCopies()).toHaveLength(1)
      expect(calls).not.toContain('copyFile')
      expect(calls.filter((name) => name === 'createReadStream')).toHaveLength(2)
    })

    it('copies again when the earlier copy no longer matches the file, or is gone', async () => {
      writeFileSync(dbPath, UNREADABLE)
      const first = await keepUnreadableDatabase(dbPath, null, new Date('2026-12-06T10:00:00.000Z'))
      writeFileSync(dbPath, 'different bytes')

      const second = await keepUnreadableDatabase(
        dbPath,
        first,
        new Date('2026-12-06T10:00:01.000Z')
      )
      expect(second).not.toBe(first)
      expect(readFileSync(second, 'utf8')).toBe('different bytes')

      rmSync(second)
      const third = await keepUnreadableDatabase(
        dbPath,
        second,
        new Date('2026-12-06T10:00:02.000Z')
      )
      expect(readFileSync(third, 'utf8')).toBe('different bytes')
    })

    it('copies again when a sidecar changed, appeared or went since the earlier copy', async () => {
      writeFileSync(dbPath, UNREADABLE)
      writeFileSync(`${dbPath}-wal`, 'first log')
      const first = await keepUnreadableDatabase(dbPath, null, new Date('2026-12-06T10:00:00.000Z'))
      writeFileSync(`${dbPath}-wal`, 'later log')
      writeFileSync(`${dbPath}-shm`, 'its index')

      const second = await keepUnreadableDatabase(
        dbPath,
        first,
        new Date('2026-12-06T10:00:01.000Z')
      )
      expect(second).not.toBe(first)
      expect(readFileSync(`${second}-wal`, 'utf8')).toBe('later log')
      expect(readFileSync(`${second}-shm`, 'utf8')).toBe('its index')

      rmSync(`${dbPath}-wal`)
      const third = await keepUnreadableDatabase(
        dbPath,
        second,
        new Date('2026-12-06T10:00:02.000Z')
      )
      expect(third).not.toBe(second)
      expect(existsSync(`${third}-wal`)).toBe(false)
      expect(readFileSync(`${third}-shm`, 'utf8')).toBe('its index')

      expect(await keepUnreadableDatabase(dbPath, third)).toBe(third)
    })

    it('copies again when the earlier copy cannot be read', async () => {
      writeFileSync(dbPath, UNREADABLE)
      const notAFile = join(snapshotDir, 'unreadable-database-a-folder.db')
      mkdirSync(notAFile)

      const copy = await keepUnreadableDatabase(dbPath, notAFile)

      expect(copy).not.toBe(notAFile)
      expect(readFileSync(copy)).toEqual(UNREADABLE)
    })

    it('never overwrites a file already at the name it would take', async () => {
      writeFileSync(dbPath, UNREADABLE)
      const now = new Date('2026-12-06T10:00:00.000Z')
      const taken = join(snapshotDir, 'unreadable-database-2026-12-06T10-00-00-000Z.db')
      writeFileSync(taken, 'an earlier copy')

      await expect(keepUnreadableDatabase(dbPath, null, now)).rejects.toThrow(UnreadableCopyError)
      expect(readFileSync(taken, 'utf8')).toBe('an earlier copy')
      expect(keptCopies()).toEqual([basename(taken)])
    })

    it('never overwrites a file at the name a sidecar would take, and leaves no copy', async () => {
      writeFileSync(dbPath, UNREADABLE)
      writeFileSync(`${dbPath}-wal`, 'pages not yet in the file')
      const now = new Date('2026-12-06T10:00:00.000Z')
      const taken = join(snapshotDir, 'unreadable-database-2026-12-06T10-00-00-000Z.db-wal')
      writeFileSync(taken, 'an earlier log')

      await expect(keepUnreadableDatabase(dbPath, null, now)).rejects.toThrow(UnreadableCopyError)
      expect(readFileSync(taken, 'utf8')).toBe('an earlier log')
      expect(keptCopies()).toEqual([basename(taken)])
    })

    it('removes every part of a copy whose file cannot take its name', async () => {
      writeFileSync(dbPath, UNREADABLE)
      writeFileSync(`${dbPath}-wal`, 'pages not yet in the file')
      const now = new Date('2026-12-06T10:00:00.000Z')
      const copy = join(snapshotDir, 'unreadable-database-2026-12-06T10-00-00-000Z.db')
      fsHooks.failOn = (op, target) =>
        (op === 'linkSync' || op === 'copyFile') && target === copy ? 'EIO' : null

      await expect(keepUnreadableDatabase(dbPath, null, now)).rejects.toThrow(UnreadableCopyError)
      // The write-ahead log had taken its name before the file failed to.
      expect(keptCopies()).toEqual([])
    })

    it('never replaces a file put at its name after the copy was proved', async () => {
      writeFileSync(dbPath, UNREADABLE)
      writeFileSync(`${dbPath}-wal`, 'pages not yet in the file')
      const now = new Date('2026-12-06T10:00:00.000Z')
      const copy = join(snapshotDir, 'unreadable-database-2026-12-06T10-00-00-000Z.db')
      const tried: string[] = []
      fsHooks.failOn = (op, target) => {
        if (target !== copy) return null
        tried.push(op)
        if (op === 'linkSync') writeFileSync(copy, 'written in the meantime')
        return null
      }

      await expect(keepUnreadableDatabase(dbPath, null, now)).rejects.toThrow(UnreadableCopyError)
      expect(readFileSync(copy, 'utf8')).toBe('written in the meantime')
      // A taken name ends the copy: it is not tried again another way.
      expect(tried).toEqual(['linkSync'])
      expect(keptCopies()).toEqual([basename(copy)])
    })

    it('never replaces a link at its name that points nowhere', async () => {
      writeFileSync(dbPath, UNREADABLE)
      const now = new Date('2026-12-06T10:00:00.000Z')
      const taken = join(snapshotDir, 'unreadable-database-2026-12-06T10-00-00-000Z.db')
      const nowhere = join(dir, 'nowhere')
      symlinkSync(nowhere, taken)

      await expect(keepUnreadableDatabase(dbPath, null, now)).rejects.toThrow(UnreadableCopyError)
      expect(readlinkSync(taken)).toBe(nowhere)
      expect(keptCopies()).toEqual([basename(taken)])
    })

    describe('where a hard link cannot be made', () => {
      beforeEach(() => {
        fsHooks.failOn = (op) => (op === 'linkSync' ? 'EPERM' : null)
      })

      it('gives each proved copy its name by an exclusive copy, proved in turn', async () => {
        writeFileSync(dbPath, UNREADABLE)
        writeFileSync(`${dbPath}-wal`, 'pages not yet in the file')
        const proofs: string[] = []
        fsHooks.afterCopy = (dest) => proofs.push(basename(dest))

        const copy = await keepUnreadableDatabase(
          dbPath,
          null,
          new Date('2026-12-06T10:00:00.000Z')
        )

        expect(readFileSync(copy)).toEqual(UNREADABLE)
        expect(readFileSync(`${copy}-wal`, 'utf8')).toBe('pages not yet in the file')
        expect(keptCopies().sort()).toEqual([basename(copy), `${basename(copy)}-wal`])
        const name = basename(copy)
        expect(proofs).toEqual([`${name}.partial`, `${name}-wal.partial`, `${name}-wal`, name])
      })

      it('removes a copy that does not match the proved one, and throws', async () => {
        writeFileSync(dbPath, UNREADABLE)
        const copy = join(snapshotDir, 'unreadable-database-2026-12-06T10-00-00-000Z.db')
        fsHooks.afterCopy = (dest) => {
          if (dest === copy) writeFileSync(dest, 'a short write')
        }

        await expect(
          keepUnreadableDatabase(dbPath, null, new Date('2026-12-06T10:00:00.000Z'))
        ).rejects.toThrow(UnreadableCopyError)
        expect(keptCopies()).toEqual([])
      })

      it('never overwrites a file already at the name', async () => {
        writeFileSync(dbPath, UNREADABLE)
        const taken = join(snapshotDir, 'unreadable-database-2026-12-06T10-00-00-000Z.db')
        writeFileSync(taken, 'an earlier copy')

        await expect(
          keepUnreadableDatabase(dbPath, null, new Date('2026-12-06T10:00:00.000Z'))
        ).rejects.toThrow(UnreadableCopyError)
        expect(readFileSync(taken, 'utf8')).toBe('an earlier copy')
        expect(keptCopies()).toEqual([basename(taken)])
      })
    })

    it('removes a copy that does not match its source, and throws', async () => {
      writeFileSync(dbPath, UNREADABLE)
      fsHooks.afterCopy = (dest) => writeFileSync(dest, 'a short write')

      await expect(keepUnreadableDatabase(dbPath)).rejects.toThrow(UnreadableCopyError)
      expect(keptCopies()).toEqual([])
    })

    it.each([
      ['ENOSPC', 'disk-full'],
      ['EACCES', 'no-permission'],
      ['EROFS', 'no-permission'],
      ['EIO', 'unknown']
    ])('names a %s failure as %s', async (code, failure) => {
      writeFileSync(dbPath, UNREADABLE)
      fsHooks.failOn = (op) => (op === 'copyFile' ? code : null)

      let thrown: unknown
      try {
        await keepUnreadableDatabase(dbPath)
      } catch (err) {
        thrown = err
      }
      expect(thrown).toBeInstanceOf(UnreadableCopyError)
      expect((thrown as UnreadableCopyError).failure).toBe(failure)
      expect(keptCopies()).toEqual([])
    })

    it('removes what a stopped copy left under a staging name, and no other file', async () => {
      writeFileSync(dbPath, UNREADABLE)
      const abandoned = ['', '-wal', '-shm'].map(
        (suffix) => `unreadable-database-2026-12-05T09-00-00-000Z.db${suffix}.partial`
      )
      const others = [
        'unreadable-database-2026-12-05T08-00-00-000Z.db',
        'unreadable-database-2026-12-05T08-00-00-000Z.db-wal',
        'unreadable-database-2026-12-05T09-00-00-000Z.db.restore',
        'unreadable-database-2026-12-05T09-00-00-000Z.db-journal.partial',
        'unreadable-database-notes.txt.partial',
        `${NEWER}.partial`
      ]
      for (const name of [...abandoned, ...others]) writeFileSync(join(snapshotDir, name), name)

      const copy = await keepUnreadableDatabase(dbPath, null, new Date('2026-12-06T10:00:00.000Z'))

      expect(readdirSync(snapshotDir).sort()).toEqual(
        [NEWER, OLDER, basename(copy), ...others].sort()
      )
      for (const name of others) expect(readFileSync(join(snapshotDir, name), 'utf8')).toBe(name)
    })

    it('copies anyway when a staging name it would remove cannot be removed', async () => {
      writeFileSync(dbPath, UNREADABLE)
      // `rmSync` refuses a folder without `recursive`.
      const stuck = join(snapshotDir, 'unreadable-database-2026-12-05T09-00-00-000Z.db.partial')
      mkdirSync(stuck)

      expect(readFileSync(await keepUnreadableDatabase(dbPath))).toEqual(UNREADABLE)
      expect(existsSync(stuck)).toBe(true)
    })
  })

  // Known answers for the proof a kept copy carries (#2392): the digest is SHA-256, taken from
  // the bytes on disk after the copy is flushed, and a copy that differs from its source is
  // removed rather than kept.
  describe('the proof that a kept copy matches its source', () => {
    it.each([
      [
        'no bytes',
        Buffer.alloc(0),
        'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855'
      ],
      // FIPS 180-2, appendix B.1 and B.3.
      [
        '"abc"',
        Buffer.from('abc'),
        'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad'
      ],
      [
        'a million "a"',
        Buffer.alloc(1_000_000, 'a'),
        'cdc76e5c9914fb9281a1c7e284d73e67f1809a48a497200e046d39ccc7112cd0'
      ],
      // Over three read chunks; the digest coreutils `sha256sum` gives for the same bytes.
      [
        '3 MiB and one byte of "a"',
        Buffer.alloc(3 * 1024 * 1024 + 1, 'a'),
        '2b98b70051781969f52a33c9cd0e8392bb7a634a92a3be4597b25e13feb41ee6'
      ]
    ])('digests a file of %s as its known answer', async (_what, bytes, digest) => {
      writeFileSync(dbPath, bytes)

      expect(await sha256OfFile(dbPath)).toBe(digest)
    })

    it('flushes each copy, then reads it and its source back, before any copy takes its name', async () => {
      writeFileSync(dbPath, UNREADABLE)
      writeFileSync(`${dbPath}-wal`, 'pages not yet in the file')
      const linked: string[] = []
      fsHooks.failOn = (op, target) => {
        if (op === 'linkSync') linked.push(basename(target))
        return null
      }
      fsHooks.calls = []

      const copy = await keepUnreadableDatabase(dbPath, null, new Date('2026-12-06T10:00:00.000Z'))

      const calls = fsHooks.calls.filter((name) =>
        ['copyFile', 'sync', 'createReadStream', 'linkSync'].includes(name)
      )
      fsHooks.calls = null
      const proved = ['copyFile', 'sync', 'createReadStream', 'createReadStream']
      expect(calls).toEqual([...proved, ...proved, 'linkSync', 'linkSync'])
      // The log first, so the file takes the kept-copy name with its log already beside it.
      expect(linked).toEqual([`${basename(copy)}-wal`, basename(copy)])
    })

    it.each(['', '-wal'])(
      'removes the copy and raises UnreadableCopyError when the copy of "%s" changed after it was written',
      async (suffix) => {
        writeFileSync(dbPath, UNREADABLE)
        writeFileSync(`${dbPath}-wal`, 'pages not yet in the file')
        fsHooks.afterCopy = (dest) => {
          if (dest.endsWith(`.db${suffix}.partial`)) writeFileSync(dest, 'a short write')
        }

        await expect(keepUnreadableDatabase(dbPath)).rejects.toThrow(UnreadableCopyError)

        expect(keptCopies()).toEqual([])
        expect(readFileSync(dbPath)).toEqual(UNREADABLE)
      }
    )

    // An app that quits during the copy stops wherever it is.
    it('gives no file a kept-copy name while a part of the copy is still unproved', async () => {
      writeFileSync(dbPath, UNREADABLE)
      writeFileSync(`${dbPath}-wal`, 'pages not yet in the file')
      writeFileSync(`${dbPath}-shm`, 'its index')
      const keptCopyName = /^unreadable-database-[0-9TZ-]+\.db$/
      const named: string[][] = []
      fsHooks.afterCopy = () => named.push(keptCopies().filter((name) => keptCopyName.test(name)))

      const copy = await keepUnreadableDatabase(dbPath)

      expect(named).toEqual([[], [], []])
      expect(keptCopies().filter((name) => keptCopyName.test(name))).toEqual([basename(copy)])
    })
  })

  describe('startupRecoveryFailure', () => {
    it('gives the log a failed copy by its step, with the file-system error it wraps', async () => {
      writeFileSync(dbPath, UNREADABLE)
      fsHooks.failOn = (op) => (op === 'copyFile' ? 'ENOSPC' : null)
      const failures: ReturnType<typeof startupRecoveryFailure>[] = []
      const recovery = createUnreadableDatabaseRecovery(dbPath, (step, err) =>
        failures.push(startupRecoveryFailure(step, err))
      )

      await recovery.restore(NEWER)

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

    it('gives the log a failed restore by its step, with its own error', async () => {
      writeFileSync(dbPath, UNREADABLE)
      fsHooks.failOn = (op, target) => (op === 'renameSync' && target === dbPath ? 'EIO' : null)
      const failures: ReturnType<typeof startupRecoveryFailure>[] = []
      const recovery = createUnreadableDatabaseRecovery(dbPath, (step, err) =>
        failures.push(startupRecoveryFailure(step, err))
      )

      await recovery.restore(NEWER)

      expect(failures.map(({ errorCode }) => errorCode)).toEqual(['RESTORE_FAILED'])
      expect(context({ errorCode: code(failures[0].errorCode) })).toEqual({
        errorCode: 'RESTORE_FAILED'
      })
      expect(sanitizeError(failures[0].error)).toMatchObject({ code: 'EIO' })
    })
  })

  describe('createUnreadableDatabaseRecovery', () => {
    it('copies the unreadable file, then restores the chosen snapshot over it', async () => {
      writeFileSync(dbPath, UNREADABLE)
      const recovery = createUnreadableDatabaseRecovery(dbPath)

      expect(await recovery.restore(OLDER)).toEqual({ status: 'restored' })

      expect(markerOf(dbPath)).toBe('older')
      expect(startupDatabaseState(dbPath)).toBe('intact')
      const [copy] = keptCopies()
      expect(readFileSync(join(snapshotDir, copy))).toEqual(UNREADABLE)
    })

    it('keeps the copy out of the restore list and out of the snapshot slots', async () => {
      writeFileSync(dbPath, UNREADABLE)

      await createUnreadableDatabaseRecovery(dbPath).restore(NEWER)

      expect(keptCopies()).toHaveLength(1)
      expect(listSnapshots(dbPath).map(({ fileName }) => fileName)).toEqual([NEWER, OLDER])
    })

    it('makes the copy in keep and replaces nothing there', async () => {
      writeFileSync(dbPath, UNREADABLE)
      const recovery = createUnreadableDatabaseRecovery(dbPath)

      expect(await recovery.keep(NEWER)).toEqual({ status: 'kept' })

      expect(readFileSync(dbPath)).toEqual(UNREADABLE)
      expect(keptCopies()).toHaveLength(1)
      // The restore that follows uses that copy rather than storing the file twice.
      expect(await recovery.restore(NEWER)).toEqual({ status: 'restored' })
      expect(keptCopies()).toHaveLength(1)
    })

    it('replaces nothing when the unreadable file cannot be copied', async () => {
      writeFileSync(dbPath, UNREADABLE)
      const errors: string[] = []
      const recovery = createUnreadableDatabaseRecovery(dbPath, (step) => errors.push(step))
      fsHooks.failOn = (op, target) =>
        op === 'copyFile' && target.startsWith(snapshotDir) ? 'ENOSPC' : null

      expect(await recovery.restore(NEWER)).toEqual({ status: 'copy_failed', cause: 'disk-full' })

      expect(readFileSync(dbPath)).toEqual(UNREADABLE)
      expect(keptCopies()).toEqual([])
      expect(errors).toEqual(['copy'])
    })

    it('refuses a snapshot that cannot be read before copying or replacing anything', async () => {
      writeFileSync(dbPath, UNREADABLE)
      writeFileSync(join(snapshotDir, NEWER), 'not a database')
      const recovery = createUnreadableDatabaseRecovery(dbPath)

      expect(await recovery.restore(NEWER)).toEqual({ status: 'snapshot_refused' })

      expect(readFileSync(dbPath)).toEqual(UNREADABLE)
      expect(keptCopies()).toEqual([])
      // The others are still offered, and one of them restores.
      expect(await recovery.restore(OLDER)).toEqual({ status: 'restored' })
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

    it('ends the recovery when a restore fails after its last check, and names the copy', async () => {
      writeFileSync(dbPath, UNREADABLE)
      const errors: string[] = []
      const recovery = createUnreadableDatabaseRecovery(dbPath, (step) => errors.push(step))
      vi.setSystemTime(new Date('2026-12-06T10:00:00.000Z'))
      fsHooks.failOn = failRename
      const copy = join(snapshotDir, 'unreadable-database-2026-12-06T10-00-00-000Z.db')

      expect(await recovery.restore(NEWER)).toEqual({ status: 'ended', keptCopyPath: copy })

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
    ])('touches no file after the recovery has ended, when %s', async (_when, change) => {
      writeDbEmptiedByItsLog(dbPath, 'original')
      const errors: string[] = []
      const recovery = createUnreadableDatabaseRecovery(dbPath, (step) => errors.push(step))
      fsHooks.failOn = failRename
      const ended = await recovery.restore(NEWER)
      expect(ended).toMatchObject({ status: 'ended' })
      fsHooks.failOn = null
      change()
      const before = everyFile()

      fsHooks.calls = []
      expect(await recovery.keep(OLDER)).toEqual(ended)
      expect(await recovery.restore(OLDER)).toEqual(ended)
      expect(await recovery.restore(NEWER)).toEqual(ended)
      const calls = fsHooks.calls
      fsHooks.calls = null

      // Not one file-system call: nothing was read, copied, removed or replaced.
      expect(calls).toEqual([])
      expect(everyFile()).toEqual(before)
      expect(errors).toEqual(['restore'])
    })

    it('ends the recovery when the restored file fails the startup check', async () => {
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

      expect(await recovery.restore(NEWER)).toEqual(ended)
      expect(errors).toEqual(['restore'])

      // The restored file reads once the journal is gone, and is still not restored over.
      fsHooks.failOn = null
      rmSync(`${dbPath}-journal`)
      expect(await recovery.restore(OLDER)).toEqual(ended)
      expect(markerOf(dbPath)).toBe('newer')
    })

    it('replaces nothing on a call that follows a restore', async () => {
      writeFileSync(dbPath, UNREADABLE)
      const recovery = createUnreadableDatabaseRecovery(dbPath)
      expect(await recovery.restore(NEWER)).toEqual({ status: 'restored' })

      expect(await recovery.restore(OLDER)).toEqual({ status: 'readable' })
      expect(markerOf(dbPath)).toBe('newer')
    })

    it('copies and replaces nothing when the file reads again', async () => {
      writeDb(dbPath, 'live', 47)
      const errors: string[] = []
      const recovery = createUnreadableDatabaseRecovery(dbPath, (step) => errors.push(step))

      expect(await recovery.keep(NEWER)).toEqual({ status: 'readable' })
      expect(await recovery.restore(NEWER)).toEqual({ status: 'readable' })

      expect(markerOf(dbPath)).toBe('live')
      expect(keptCopies()).toEqual([])
      expect(errors).toEqual([])
    })

    // Second-model review of #2390. A copy is reused only while it holds the file and
    // both sidecars as they are now.
    it('keeps the write-ahead log and index as they are when the restore replaces them', async () => {
      writeFileSync(dbPath, UNREADABLE)
      writeFileSync(`${dbPath}-wal`, 'first log')
      const recovery = createUnreadableDatabaseRecovery(dbPath)
      vi.setSystemTime(new Date('2026-12-06T10:00:00.000Z'))
      expect(await recovery.keep(NEWER)).toEqual({ status: 'kept' })
      writeFileSync(`${dbPath}-wal`, 'later log')
      writeFileSync(`${dbPath}-shm`, 'its index')
      vi.setSystemTime(new Date('2026-12-06T10:00:01.000Z'))

      expect(await recovery.restore(NEWER)).toEqual({ status: 'restored' })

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
      op === 'copyFile' && target === `${dbPath}.restore.partial` ? 'ENOSPC' : null

    it('restores on a second attempt after a restore that failed while staging', async () => {
      writeFileSync(dbPath, UNREADABLE)
      const recovery = createUnreadableDatabaseRecovery(dbPath)
      fsHooks.failOn = failStaging
      expect(await recovery.restore(NEWER)).toEqual({ status: 'restore_failed' })
      expect(readFileSync(dbPath)).toEqual(UNREADABLE)
      fsHooks.failOn = null

      expect(await recovery.restore(OLDER)).toEqual({ status: 'restored' })
      expect(markerOf(dbPath)).toBe('older')
      // The second attempt used the copy the first one made.
      expect(keptCopies()).toHaveLength(1)
    })

    it('starts on a database repaired after a restore that failed while staging', async () => {
      writeFileSync(dbPath, UNREADABLE)
      const recovery = createUnreadableDatabaseRecovery(dbPath)
      fsHooks.failOn = failStaging
      expect(await recovery.restore(NEWER)).toEqual({ status: 'restore_failed' })
      expect(readFileSync(dbPath)).toEqual(UNREADABLE)
      fsHooks.failOn = null
      rmSync(dbPath)
      writeDb(dbPath, 'repaired', 47)

      expect(await recovery.restore(OLDER)).toEqual({ status: 'readable' })
      expect(markerOf(dbPath)).toBe('repaired')
    })

    // A staging that fails never reached the last check, so it does not end the recovery,
    // whatever is at the database path by then (#2390 review).
    it('starts on a database put in place during a staging that then fails', async () => {
      writeFileSync(dbPath, UNREADABLE)
      const recovery = createUnreadableDatabaseRecovery(dbPath)
      fsHooks.failOn = (op, target) => {
        if (!failStaging(op, target)) return null
        rmSync(dbPath)
        writeDb(dbPath, 'repaired', 47)
        return 'ENOSPC'
      }
      expect(await recovery.restore(NEWER)).toEqual({ status: 'restore_failed' })
      fsHooks.failOn = null

      expect(await recovery.restore(OLDER)).toEqual({ status: 'readable' })
      expect(markerOf(dbPath)).toBe('repaired')
    })

    // The file is checked again after staging, immediately before a live file is changed.
    it('starts on a database that reads by the time the snapshot is staged', async () => {
      writeFileSync(dbPath, UNREADABLE)
      const errors: string[] = []
      const recovery = createUnreadableDatabaseRecovery(dbPath, (step) => errors.push(step))
      fsHooks.afterCopy = (dest) => {
        if (dest !== `${dbPath}.restore.partial`) return
        rmSync(dbPath)
        writeDb(dbPath, 'repaired', 47)
      }

      expect(await recovery.restore(NEWER)).toEqual({ status: 'readable' })

      expect(markerOf(dbPath)).toBe('repaired')
      expect(existsSync(`${dbPath}.restore.partial`)).toBe(false)
      expect(errors).toEqual([])
      // The copy made before staging stays, and holds the file as it was then.
      expect(keptCopies().map((name) => readFileSync(join(snapshotDir, name)))).toEqual([
        UNREADABLE
      ])
    })

    it('stops when the unreadable file changed while the snapshot was staged', async () => {
      writeFileSync(dbPath, UNREADABLE)
      writeFileSync(`${dbPath}-wal`, 'pages not yet in the file')
      const errors: string[] = []
      const recovery = createUnreadableDatabaseRecovery(dbPath, (step) => errors.push(step))
      vi.setSystemTime(new Date('2026-12-06T10:00:00.000Z'))
      fsHooks.afterCopy = (dest) => {
        if (dest === `${dbPath}.restore.partial`) writeFileSync(dbPath, 'a later bad write')
      }

      expect(await recovery.restore(NEWER)).toEqual({ status: 'restore_failed' })

      expect(readFileSync(dbPath, 'utf8')).toBe('a later bad write')
      expect(readFileSync(`${dbPath}-wal`, 'utf8')).toBe('pages not yet in the file')
      expect(existsSync(`${dbPath}.restore.partial`)).toBe(false)
      expect(errors).toEqual(['restore'])

      // The next attempt copies the file as it is now, then restores.
      fsHooks.afterCopy = null
      vi.setSystemTime(new Date('2026-12-06T10:00:01.000Z'))
      expect(await recovery.restore(NEWER)).toEqual({ status: 'restored' })
      const kept = keptCopies()
        .filter((name) => name.endsWith('.db'))
        .map((name) => readFileSync(join(snapshotDir, name), 'utf8'))
      expect(kept.sort()).toEqual(['a later bad write', UNREADABLE.toString()].sort())
    })

    it('stops when a sidecar changed while the snapshot was staged', async () => {
      writeFileSync(dbPath, UNREADABLE)
      writeFileSync(`${dbPath}-wal`, 'first log')
      const recovery = createUnreadableDatabaseRecovery(dbPath)
      fsHooks.afterCopy = (dest) => {
        if (dest === `${dbPath}.restore.partial`) writeFileSync(`${dbPath}-wal`, 'later log')
      }

      expect(await recovery.restore(NEWER)).toEqual({ status: 'restore_failed' })

      expect(readFileSync(dbPath)).toEqual(UNREADABLE)
      expect(readFileSync(`${dbPath}-wal`, 'utf8')).toBe('later log')
    })

    it('stops when the write-ahead log is rewritten while the index is compared', async () => {
      writeFileSync(dbPath, UNREADABLE)
      writeFileSync(`${dbPath}-wal`, 'first log')
      writeFileSync(`${dbPath}-shm`, 'index')
      rewriteLogWhileIndexIsCompared('a later, longer log')

      expect(await createUnreadableDatabaseRecovery(dbPath).restore(NEWER)).toEqual({
        status: 'restore_failed'
      })

      expect(readFileSync(dbPath)).toEqual(UNREADABLE)
      expect(readFileSync(`${dbPath}-wal`, 'utf8')).toBe('a later, longer log')
      expect(readFileSync(`${dbPath}-shm`, 'utf8')).toBe('index')
    })

    it('stops when the file is rewritten while its write-ahead log is compared', async () => {
      writeFileSync(dbPath, UNREADABLE)
      writeFileSync(`${dbPath}-wal`, 'pages not yet in the file')
      let reads = 0
      fsHooks.onRead = (path) => {
        if (path === `${dbPath}-wal` && ++reads === 2) writeFileSync(dbPath, 'a later bad write')
      }

      expect(await createUnreadableDatabaseRecovery(dbPath).restore(NEWER)).toEqual({
        status: 'restore_failed'
      })

      expect(readFileSync(dbPath, 'utf8')).toBe('a later bad write')
      expect(readFileSync(`${dbPath}-wal`, 'utf8')).toBe('pages not yet in the file')
    })

    // #2484, and the known answer of the check: these bytes, and this answer.
    it('stops when the file is replaced by another of the same size and time', async () => {
      const repaired = Buffer.from('what a repair tool put where birdbrain.db is')
      expect(repaired).toHaveLength(UNREADABLE.length)
      writeFileSync(dbPath, UNREADABLE)
      setSameTime(dbPath)
      writeFileSync(`${dbPath}-wal`, 'pages not yet in the file')
      writeFileSync(`${dbPath}-shm`, 'index')
      fsHooks.hideChangeTime = true
      let reads = 0
      fsHooks.onRead = (path) => {
        if (path === `${dbPath}-wal` && ++reads === 2) swapFor(dbPath, repaired)
      }
      const errors: string[] = []

      const recovery = createUnreadableDatabaseRecovery(dbPath, (step) => errors.push(step))
      expect(await recovery.restore(NEWER)).toEqual({ status: 'restore_failed' })

      expect(readFileSync(dbPath)).toEqual(repaired)
      expect(readFileSync(`${dbPath}-wal`, 'utf8')).toBe('pages not yet in the file')
      expect(readFileSync(`${dbPath}-shm`, 'utf8')).toBe('index')
      expect(existsSync(`${dbPath}.restore.partial`)).toBe(false)
      expect(errors).toEqual(['restore'])
    })

    // The same file with the same size and modification time: only its change time tells.
    it('stops when the file is rewritten in place and its time is set back', async () => {
      const later = Buffer.from('what a later write left where birdbrain.db i')
      expect(later).toHaveLength(UNREADABLE.length)
      writeFileSync(dbPath, UNREADABLE)
      setSameTime(dbPath)
      writeFileSync(`${dbPath}-shm`, 'index')
      onceIndexIsCompared(() => {
        // The check just before the first look links the file and removes the link, which moves
        // its change time. The wait is between that look and the rewrite, so that a coarse clock
        // cannot give both looks one change time.
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 50)
        writeFileSync(dbPath, later)
        setSameTime(dbPath)
      })

      expect(await createUnreadableDatabaseRecovery(dbPath).restore(NEWER)).toEqual({
        status: 'restore_failed'
      })

      expect(readFileSync(dbPath)).toEqual(later)
      expect(readFileSync(`${dbPath}-shm`, 'utf8')).toBe('index')
    })

    // The same file with the same times: only its size tells.
    it('stops when the file grows in place and its time is set back', async () => {
      writeFileSync(dbPath, UNREADABLE)
      setSameTime(dbPath)
      writeFileSync(`${dbPath}-shm`, 'index')
      fsHooks.hideChangeTime = true
      onceIndexIsCompared(() => {
        appendFileSync(dbPath, ' and more')
        setSameTime(dbPath)
      })

      expect(await createUnreadableDatabaseRecovery(dbPath).restore(NEWER)).toEqual({
        status: 'restore_failed'
      })

      expect(readFileSync(dbPath, 'utf8')).toBe(`${UNREADABLE} and more`)
      expect(readFileSync(`${dbPath}-shm`, 'utf8')).toBe('index')
    })

    // Two file systems can give two files one number, and a test cannot mount another one.
    it('stops when only the device number of the file differs', async () => {
      writeFileSync(dbPath, UNREADABLE)
      writeFileSync(`${dbPath}-shm`, 'index')
      onceIndexIsCompared(() => {
        fsHooks.otherDevice = dbPath
      })

      expect(await createUnreadableDatabaseRecovery(dbPath).restore(NEWER)).toEqual({
        status: 'restore_failed'
      })

      expect(readFileSync(dbPath)).toEqual(UNREADABLE)
      expect(readFileSync(`${dbPath}-shm`, 'utf8')).toBe('index')
    })

    it.each<[string, string | null, () => void, Record<string, string>]>([
      [
        'a log appears',
        null,
        () => writeFileSync(`${dbPath}-wal`, 'a new log'),
        { 'birdbrain.db': UNREADABLE.toString(), 'birdbrain.db-wal': 'a new log' }
      ],
      [
        'a log goes',
        'a log',
        () => rmSync(`${dbPath}-wal`),
        { 'birdbrain.db': UNREADABLE.toString() }
      ],
      ['the file goes', 'a log', () => rmSync(dbPath), { 'birdbrain.db-wal': 'a log' }]
    ])('stops when %s once the files were compared', async (_what, log, change, left) => {
      writeFileSync(dbPath, UNREADABLE)
      if (log) writeFileSync(`${dbPath}-wal`, log)
      writeFileSync(`${dbPath}-shm`, 'index')
      onceIndexIsCompared(change)

      expect(await createUnreadableDatabaseRecovery(dbPath).restore(NEWER)).toEqual({
        status: 'restore_failed'
      })

      const files = readdirSync(dir).filter((name) => name !== basename(snapshotDir))
      expect(
        Object.fromEntries(files.map((name) => [name, readFileSync(join(dir, name), 'utf8')]))
      ).toEqual({ ...left, 'birdbrain.db-shm': 'index' })
    })

    it.each(['', '-wal', '-shm'])(
      'stops with the error of the look when "birdbrain.db%s" cannot be examined any more',
      async (suffix) => {
        writeFileSync(dbPath, UNREADABLE)
        writeFileSync(`${dbPath}-wal`, 'a log')
        writeFileSync(`${dbPath}-shm`, 'index')
        onceIndexIsCompared(() => {
          rmSync(`${dbPath}${suffix}`)
          linkToItself(`${dbPath}${suffix}`)
        })
        const errors: unknown[] = []

        const recovery = createUnreadableDatabaseRecovery(dbPath, (_step, err) => errors.push(err))
        expect(await recovery.restore(NEWER)).toEqual({ status: 'restore_failed' })

        expect(errors).toEqual([expect.objectContaining({ code: 'ELOOP' })])
        expect(readdirSync(dir).sort()).toEqual([
          'birdbrain.db',
          'birdbrain.db-shm',
          'birdbrain.db-wal',
          basename(snapshotDir)
        ])
        expect(readlinkSync(`${dbPath}${suffix}`)).toBe(`birdbrain.db${suffix}`)
      }
    )

    describe.each([
      ['a restore of an unreadable file', 'unreadable', 'restore', { status: 'restore_failed' }],
      ['a restore with no file', 'missing', 'restore', { status: 'restore_failed' }],
      ['an empty start', 'missing', 'startEmpty', { status: 'copy_failed', cause: 'unknown' }]
    ] as const)('a log that changes once it was compared, in %s', (_what, launch, run, answer) => {
      const FIRST = 'first log'
      const LATER = 'later log'

      beforeEach(() => {
        if (launch === 'unreadable') writeFileSync(dbPath, UNREADABLE)
        writeFileSync(`${dbPath}-wal`, FIRST)
        writeFileSync(`${dbPath}-shm`, 'index')
      })

      afterEach(() => {
        expect(existsSync(dbPath)).toBe(launch === 'unreadable')
        if (launch === 'unreadable') expect(readFileSync(dbPath)).toEqual(UNREADABLE)
      })

      // SQLite reuses a log from its start after a checkpoint and does not shorten it. The time
      // is set, so that a coarse clock cannot give both writes the same one.
      it('stops on other bytes of the same length', async () => {
        expect(LATER).toHaveLength(FIRST.length)
        rewriteLogWhileIndexIsCompared(LATER, new Date('2001-01-01T00:00:00.000Z'))
        fsHooks.hideChangeTime = true

        const recovery = createUnreadableDatabaseRecovery(dbPath, () => {}, launch)
        expect(await recovery[run](NEWER)).toEqual(answer)

        expect(readFileSync(`${dbPath}-wal`, 'utf8')).toBe(LATER)
        expect(readFileSync(`${dbPath}-shm`, 'utf8')).toBe('index')
      })

      it('stops on another log of the same size and time', async () => {
        expect(LATER).toHaveLength(FIRST.length)
        setSameTime(`${dbPath}-wal`)
        onceIndexIsCompared(() => swapFor(`${dbPath}-wal`, LATER))
        fsHooks.hideChangeTime = true

        const recovery = createUnreadableDatabaseRecovery(dbPath, () => {}, launch)
        expect(await recovery[run](NEWER)).toEqual(answer)

        expect(readFileSync(`${dbPath}-wal`, 'utf8')).toBe(LATER)
        expect(readFileSync(`${dbPath}-shm`, 'utf8')).toBe('index')
      })

      it('stops when only the index changed', async () => {
        onceIndexIsCompared(() => writeFileSync(`${dbPath}-shm`, 'a later, longer index'))

        const recovery = createUnreadableDatabaseRecovery(dbPath, () => {}, launch)
        expect(await recovery[run](NEWER)).toEqual(answer)

        expect(readFileSync(`${dbPath}-wal`, 'utf8')).toBe(FIRST)
        expect(readFileSync(`${dbPath}-shm`, 'utf8')).toBe('a later, longer index')
      })
    })

    // #2403 review. The comparison runs after the last check, so a log written while that
    // check runs is never removed without a copy.
    it('stops when a write-ahead log appears during the check before the replace', async () => {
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

      expect(await recovery.restore(NEWER)).toEqual({ status: 'restore_failed' })

      expect(readFileSync(dbPath)).toEqual(UNREADABLE)
      expect(readFileSync(`${dbPath}-wal`, 'utf8')).toBe('written during the check')
    })

    // On a `restore_ended` launch, because the check of an `unreadable` one opens the database
    // in place and removes such a link before the comparison.
    it('stops while a log cannot be examined, and restores once it can', async () => {
      writeFileSync(dbPath, UNREADABLE)
      linkToItself(`${dbPath}-wal`)
      const errors: Array<[string, unknown]> = []
      const recovery = createUnreadableDatabaseRecovery(
        dbPath,
        (step, err) => errors.push([step, err]),
        'restore_ended'
      )

      expect(await recovery.restore(NEWER)).toEqual({ status: 'restore_failed' })

      expect(errors).toEqual([['restore', expect.objectContaining({ code: 'ELOOP' })]])
      expect(readlinkSync(`${dbPath}-wal`)).toBe('birdbrain.db-wal')
      expect(readFileSync(dbPath)).toEqual(UNREADABLE)

      unlinkSync(`${dbPath}-wal`)
      expect(await recovery.restore(NEWER)).toEqual({ status: 'restored' })
      expect(markerOf(dbPath)).toBe('newer')
    })

    // What a failed restore leaves behind (#2390 review): the file's bytes can stay and
    // its write-ahead log still be gone, so the window may not say nothing changed.
    it('leaves a failed rename without the write-ahead log, which the kept copy holds', async () => {
      writeFileSync(dbPath, UNREADABLE)
      writeFileSync(`${dbPath}-wal`, 'pages not yet in the file')
      const recovery = createUnreadableDatabaseRecovery(dbPath)
      fsHooks.failOn = failRename

      const ended = await recovery.restore(NEWER)

      expect(readFileSync(dbPath)).toEqual(UNREADABLE)
      expect(existsSync(`${dbPath}-wal`)).toBe(false)
      const [copy] = keptCopies().filter((name) => name.endsWith('.db'))
      expect(ended).toEqual({ status: 'ended', keptCopyPath: join(snapshotDir, copy) })
      expect(readFileSync(join(snapshotDir, copy))).toEqual(UNREADABLE)
      expect(readFileSync(join(snapshotDir, `${copy}-wal`), 'utf8')).toBe(
        'pages not yet in the file'
      )
    })

    it('leaves a restore that cannot be read in place of the file, which the kept copy holds', async () => {
      writeFileSync(dbPath, UNREADABLE)
      const recovery = createUnreadableDatabaseRecovery(dbPath)
      // The staged copy is emptied as it is renamed into place.
      fsHooks.failOn = (op, target) => {
        if (op === 'renameSync' && target === dbPath) writeFileSync(`${dbPath}.restore.partial`, '')
        return null
      }

      const ended = await recovery.restore(NEWER)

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
      const endAtTheRename = async (): Promise<void> => {
        writeDbEmptiedByItsLog(dbPath, 'original')
        vi.setSystemTime(new Date('2026-12-06T10:00:00.000Z'))
        fsHooks.failOn = failRename
        expect(await createUnreadableDatabaseRecovery(dbPath).restore(NEWER)).toMatchObject({
          status: 'ended'
        })
        fsHooks.failOn = null
        vi.setSystemTime(new Date('2026-12-07T09:00:00.000Z'))
      }
      const nextLaunch = (errors: string[] = []) =>
        createUnreadableDatabaseRecovery(dbPath, (step) => errors.push(step), 'restore_ended')

      it('opens the window on the next launch when the failed restore left a file that reads', async () => {
        writeDbEmptiedByItsLog(dbPath, 'original')
        expect(startupDatabaseState(dbPath)).toBe('unreadable')
        const recovery = createUnreadableDatabaseRecovery(dbPath)
        fsHooks.failOn = failRename

        expect(await recovery.restore(NEWER)).toMatchObject({ status: 'ended' })

        fsHooks.failOn = null
        expect(existsSync(`${dbPath}-wal`)).toBe(false)
        expect(isIntactDatabase(dbPath)).toBe(true)
        expect(markerOf(dbPath)).toBe('original')
        expect(startupDatabaseState(dbPath)).toBe('restore_ended')
      })

      it('writes the marker, naming the kept copy, before the result is returned', async () => {
        writeFileSync(dbPath, UNREADABLE)
        vi.setSystemTime(new Date('2026-12-06T10:00:00.000Z'))
        const seen: Array<string | null> = []
        const recovery = createUnreadableDatabaseRecovery(dbPath, () =>
          seen.push(existsSync(markerPath()) ? readFileSync(markerPath(), 'utf8') : null)
        )
        fsHooks.failOn = failRename

        const ended = await recovery.restore(NEWER)

        // The log callback runs before the return, and the marker was there by then.
        expect(seen).toEqual([FIRST_MARKER])
        expect(readFileSync(markerPath(), 'utf8')).toBe(FIRST_MARKER)
        expect(readRestoreEndedMarker(dbPath)).toEqual({ keptCopy: join(snapshotDir, FIRST_COPY) })
        expect(ended).toEqual({ status: 'ended', keptCopyPath: join(snapshotDir, FIRST_COPY) })
        fsHooks.failOn = null
        expect(await recovery.keep(NEWER)).toEqual(ended)
        expect(recovery.startAsIs()).toEqual(ended)
        expect(readFileSync(markerPath(), 'utf8')).toBe(FIRST_MARKER)
      })

      it('writes it when the restored file fails the startup check', async () => {
        writeFileSync(dbPath, UNREADABLE)
        fsHooks.failOn = (op, target) => {
          if (op === 'renameSync' && target === dbPath) writeFileSync(`${dbPath}-journal`, 'hot')
          return null
        }

        expect(await createUnreadableDatabaseRecovery(dbPath).restore(NEWER)).toMatchObject({
          status: 'ended'
        })

        const [copy] = keptCopies()
        expect(readRestoreEndedMarker(dbPath)).toEqual({ keptCopy: join(snapshotDir, copy) })
      })

      it('has ended, with the marker written, even when the log callback throws', async () => {
        writeFileSync(dbPath, UNREADABLE)
        const recovery = createUnreadableDatabaseRecovery(dbPath, () => {
          throw new Error('the log is gone')
        })
        fsHooks.failOn = failRename

        await expect(recovery.restore(NEWER)).rejects.toThrow('the log is gone')

        fsHooks.failOn = null
        expect(await recovery.keep(NEWER)).toMatchObject({ status: 'ended' })
        expect(await recovery.restore(OLDER)).toMatchObject({ status: 'ended' })
        expect(readFileSync(dbPath)).toEqual(UNREADABLE)
        expect(startupDatabaseState(dbPath)).toBe('restore_ended')
      })

      it('still ends the recovery, and logs it, when the marker cannot be written', async () => {
        writeFileSync(dbPath, UNREADABLE)
        // A folder at the marker's path: it cannot be opened for writing.
        mkdirSync(markerPath())
        const errors: string[] = []
        const recovery = createUnreadableDatabaseRecovery(dbPath, (step) => errors.push(step))
        fsHooks.failOn = failRename

        expect(await recovery.restore(NEWER)).toMatchObject({ status: 'ended' })

        expect(errors).toEqual(['marker', 'restore'])
        expect(await recovery.keep(NEWER)).toMatchObject({ status: 'ended' })
      })

      it('writes none for a restore that stopped before the replace, or that restored', async () => {
        writeFileSync(dbPath, UNREADABLE)
        const recovery = createUnreadableDatabaseRecovery(dbPath)
        fsHooks.failOn = (op, target) =>
          op === 'copyFile' && target.endsWith('.restore.partial') ? 'ENOSPC' : null
        expect(await recovery.restore(NEWER)).toEqual({ status: 'restore_failed' })
        expect(existsSync(markerPath())).toBe(false)
        fsHooks.failOn = null

        expect(await recovery.restore(NEWER)).toEqual({ status: 'restored' })

        expect(existsSync(markerPath())).toBe(false)
        expect(startupDatabaseState(dbPath)).toBe('intact')
      })

      it('does not start on a file that reads on the next launch: the copy step copies it', async () => {
        await endAtTheRename()
        const main = readFileSync(dbPath)
        const recovery = nextLaunch()

        expect(await recovery.keep(OLDER)).toEqual({ status: 'kept' })

        expect(readFileSync(dbPath)).toEqual(main)
        expect(markerOf(dbPath)).toBe('original')
        expect(
          readFileSync(join(snapshotDir, 'unreadable-database-2026-12-07T09-00-00-000Z.db'))
        ).toEqual(main)
        expect(readFileSync(markerPath(), 'utf8')).toBe(FIRST_MARKER)
      })

      it('restores over a file that reads on the next launch, and removes the marker', async () => {
        await endAtTheRename()
        const main = readFileSync(dbPath)
        const errors: string[] = []

        expect(await nextLaunch(errors).restore(OLDER)).toEqual({ status: 'restored' })

        expect(markerOf(dbPath)).toBe('older')
        expect(
          readFileSync(join(snapshotDir, 'unreadable-database-2026-12-07T09-00-00-000Z.db'))
        ).toEqual(main)
        expect(existsSync(markerPath())).toBe(false)
        expect(startupDatabaseState(dbPath)).toBe('intact')
        expect(errors).toEqual([])
      })

      it('starts on the file as it is when the operator chooses that, and removes the marker', async () => {
        await endAtTheRename()
        const before = everyFile().filter(([path]) => path !== markerPath())
        const errors: string[] = []

        expect(nextLaunch(errors).startAsIs()).toEqual({ status: 'started' })

        expect(existsSync(markerPath())).toBe(false)
        expect(everyFile()).toEqual(before)
        expect(startupDatabaseState(dbPath)).toBe('intact')
        expect(errors).toEqual([])
      })

      it('keeps the marker through everything short of a restore or that start', async () => {
        await endAtTheRename()
        const recovery = nextLaunch()
        writeFileSync(join(snapshotDir, NEWER), 'not a database')
        expect(await recovery.restore(NEWER)).toEqual({ status: 'snapshot_refused' })
        expect(await recovery.keep(OLDER)).toEqual({ status: 'kept' })
        fsHooks.failOn = (op, target) =>
          op === 'copyFile' && target.endsWith('.restore.partial') ? 'ENOSPC' : null
        expect(await recovery.restore(OLDER)).toEqual({ status: 'restore_failed' })
        fsHooks.failOn = null
        // Nor does a launch that offers no such start remove it.
        expect(createUnreadableDatabaseRecovery(dbPath).startAsIs()).toEqual({
          status: 'not_offered'
        })

        expect(readFileSync(markerPath(), 'utf8')).toBe(FIRST_MARKER)
        expect(startupDatabaseState(dbPath)).toBe('restore_ended')
      })

      it('keeps the marker when the copy it names is gone', async () => {
        await endAtTheRename()
        for (const name of keptCopies()) rmSync(join(snapshotDir, name))

        expect(readRestoreEndedMarker(dbPath)).toEqual({ keptCopy: join(snapshotDir, FIRST_COPY) })
        expect(readFileSync(markerPath(), 'utf8')).toBe(FIRST_MARKER)
        expect(startupDatabaseState(dbPath)).toBe('restore_ended')
      })

      it('refuses the start, and keeps the marker, when the file cannot be read', async () => {
        await endAtTheRename()
        writeFileSync(dbPath, UNREADABLE)

        expect(nextLaunch().startAsIs()).toEqual({ status: 'unreadable' })

        expect(readFileSync(markerPath(), 'utf8')).toBe(FIRST_MARKER)
        expect(readFileSync(dbPath)).toEqual(UNREADABLE)
      })

      // The maintainer's ruling of 2026-12-27 on #429: with the file gone and a copy stored,
      // this launch offers the restore and the empty start too.
      describe('when the file is gone on the next launch', () => {
        beforeEach(async () => {
          await endAtTheRename()
          rmSync(dbPath)
        })

        it('creates no database by itself', () => {
          expect(startupDatabaseState(dbPath)).toBe('restore_ended')
          expect(nextLaunch().startAsIs()).toEqual({ status: 'unreadable' })

          expect(existsSync(dbPath)).toBe(false)
          expect(readFileSync(markerPath(), 'utf8')).toBe(FIRST_MARKER)
        })

        it('restores a copy, and removes the marker', async () => {
          const kept = keptCopies()
          const errors: string[] = []

          expect(await nextLaunch(errors).restore(OLDER)).toEqual({ status: 'restored' })

          expect(markerOf(dbPath)).toBe('older')
          expect(existsSync(markerPath())).toBe(false)
          expect(keptCopies()).toEqual(kept)
          expect(startupDatabaseState(dbPath)).toBe('intact')
          expect(errors).toEqual([])
        })

        it('starts empty, creates no file itself, and removes the marker', async () => {
          const copies = readdirSync(snapshotDir)

          expect(await nextLaunch().startEmpty()).toEqual({ status: 'started' })

          expect(readdirSync(dir)).toEqual([basename(snapshotDir)])
          expect(readdirSync(snapshotDir)).toEqual(copies)
        })

        it('keeps leftover logs before a restore, and before an empty start', async () => {
          const log = join(snapshotDir, 'unreadable-database-2026-12-07T09-00-00-000Z.db-wal')
          for (const run of ['restore', 'startEmpty'] as const) {
            rmSync(dbPath, { force: true })
            writeFileSync(`${dbPath}-wal`, UNREADABLE)

            expect((await nextLaunch()[run](NEWER)).status).toMatch(/^(restored|started)$/)

            expect(existsSync(`${dbPath}-wal`)).toBe(false)
            expect(readFileSync(log)).toEqual(UNREADABLE)
            rmSync(log)
          }
        })

        it('keeps the marker bytes when a restore fails at the rename again', async () => {
          fsHooks.failOn = failRename

          expect(await nextLaunch().restore(OLDER)).toEqual({ status: 'ended', keptCopyPath: null })

          expect(readFileSync(markerPath(), 'utf8')).toBe(FIRST_MARKER)
          expect(startupDatabaseState(dbPath)).toBe('restore_ended')
        })

        it('offers no empty start with no copy stored, and keeps the marker', async () => {
          removeSnapshots()

          expect(await nextLaunch().startEmpty()).toEqual({ status: 'not_offered' })

          expect(existsSync(dbPath)).toBe(false)
          expect(readFileSync(markerPath(), 'utf8')).toBe(FIRST_MARKER)
        })

        it.each<[string, () => void]>([
          ['an unreadable file', () => writeFileSync(dbPath, UNREADABLE)],
          ['a database that reads', () => writeDb(dbPath, 'came back', 47)]
        ])('refuses the empty start on %s that is there, and keeps the marker', async (_, put) => {
          put()
          const found = readFileSync(dbPath)

          expect(await nextLaunch().startEmpty()).toEqual({ status: 'file_present' })

          expect(readFileSync(dbPath)).toEqual(found)
          expect(readFileSync(markerPath(), 'utf8')).toBe(FIRST_MARKER)
        })
      })

      it('keeps naming the first copy when a restore on the next launch ends it again', async () => {
        await endAtTheRename()
        const recovery = nextLaunch()
        fsHooks.failOn = failRename

        expect(await recovery.restore(OLDER)).toEqual({
          status: 'ended',
          keptCopyPath: join(snapshotDir, 'unreadable-database-2026-12-07T09-00-00-000Z.db')
        })

        fsHooks.failOn = null
        expect(readFileSync(markerPath(), 'utf8')).toBe(FIRST_MARKER)
        expect(recovery.startAsIs()).toMatchObject({ status: 'ended' })
        expect(existsSync(markerPath())).toBe(true)
      })

      it('writes a marker over one that names no copy', async () => {
        writeFileSync(dbPath, UNREADABLE)
        writeFileSync(markerPath(), 'half a mark')
        expect(readRestoreEndedMarker(dbPath)).toEqual({ keptCopy: null })
        vi.setSystemTime(new Date('2026-12-06T10:00:00.000Z'))
        fsHooks.failOn = failRename

        await nextLaunch().restore(NEWER)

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

      it('flushes the marker to disk before it closes it', async () => {
        writeFileSync(dbPath, UNREADABLE)
        const recovery = createUnreadableDatabaseRecovery(dbPath)
        fsHooks.failOn = failRename
        fsHooks.calls = []

        await recovery.restore(NEWER)

        const calls = fsHooks.calls
        fsHooks.calls = null
        // The marker is the only file here written through a descriptor.
        expect(calls.filter((name) => name === 'writeSync')).toHaveLength(1)
        const written = calls.indexOf('writeSync')
        expect(calls.slice(written, written + 3)).toEqual(['writeSync', 'fsyncSync', 'closeSync'])
      })

      it('still restores, and logs it, when the marker cannot be removed', async () => {
        writeFileSync(dbPath, UNREADABLE)
        // A folder with a file in it at the marker's path: removing it fails.
        mkdirSync(markerPath())
        writeFileSync(join(markerPath(), 'held'), '')
        const errors: string[] = []

        expect(await nextLaunch(errors).restore(NEWER)).toEqual({ status: 'restored' })

        expect(errors).toEqual(['marker'])
        expect(markerOf(dbPath)).toBe('newer')
      })
    })

    // #429: the launch found no database file and at least one copy.
    describe('with no database file', () => {
      const errors: string[] = []
      const missing = () =>
        createUnreadableDatabaseRecovery(dbPath, (step) => errors.push(step), 'missing')
      const digest = (path: string): string =>
        createHash('sha256').update(readFileSync(path)).digest('hex')
      const copyDigests = (): Record<string, string> =>
        Object.fromEntries(
          readdirSync(snapshotDir).map((name) => [name, digest(join(snapshotDir, name))])
        )
      const LOG = Buffer.from('changes that never reached the database file')
      const INDEX = Buffer.from('the index of those changes')
      const KEPT = 'unreadable-database-2026-12-06T10-00-00-000Z.db'
      const leaveLogs = (): void => {
        writeFileSync(`${dbPath}-wal`, LOG)
        writeFileSync(`${dbPath}-shm`, INDEX)
      }
      const refuseCopies = (): void => {
        fsHooks.failOn = (op, target) =>
          op === 'copyFile' && target.startsWith(snapshotDir) ? 'ENOSPC' : null
      }

      beforeEach(() => {
        errors.length = 0
        vi.setSystemTime(new Date('2026-12-06T10:00:00.000Z'))
      })

      it('restores with no file there, keeps nothing, and leaves the copies as they were', async () => {
        const before = copyDigests()

        expect(await missing().restore(OLDER)).toEqual({ status: 'restored' })

        expect(markerOf(dbPath)).toBe('older')
        expect(copyDigests()).toEqual(before)
        expect(startupDatabaseState(dbPath)).toBe('intact')
        expect(errors).toEqual([])
      })

      it('answers kept, and writes nothing, when there is nothing to keep', async () => {
        const before = copyDigests()

        expect(await missing().keep(NEWER)).toEqual({ status: 'kept' })

        expect(copyDigests()).toEqual(before)
        expect(existsSync(dbPath)).toBe(false)
      })

      it('refuses a copy that cannot be read, and restores another', async () => {
        writeFileSync(join(snapshotDir, NEWER), 'not a database')
        const recovery = missing()

        expect(await recovery.restore(NEWER)).toEqual({ status: 'snapshot_refused' })
        expect(existsSync(dbPath)).toBe(false)
        expect(await recovery.restore(OLDER)).toEqual({ status: 'restored' })
      })

      it('keeps leftover logs byte for byte before a restore removes them', async () => {
        leaveLogs()

        expect(await missing().restore(NEWER)).toEqual({ status: 'restored' })

        expect(readFileSync(join(snapshotDir, `${KEPT}-wal`))).toEqual(LOG)
        expect(readFileSync(join(snapshotDir, `${KEPT}-shm`))).toEqual(INDEX)
        expect(keptCopies().sort()).toEqual([`${KEPT}-shm`, `${KEPT}-wal`])
        expect(existsSync(`${dbPath}-wal`)).toBe(false)
        expect(existsSync(`${dbPath}-shm`)).toBe(false)
        expect(markerOf(dbPath)).toBe('newer')
        expect(listSnapshots(dbPath).map(({ fileName }) => fileName)).toEqual([NEWER, OLDER])
      })

      it('uses the logs keep copied in the restore that follows', async () => {
        leaveLogs()
        const recovery = missing()
        expect(await recovery.keep(NEWER)).toEqual({ status: 'kept' })
        vi.setSystemTime(new Date('2026-12-06T10:00:01.000Z'))

        expect(await recovery.restore(NEWER)).toEqual({ status: 'restored' })

        expect(keptCopies().sort()).toEqual([`${KEPT}-shm`, `${KEPT}-wal`])
      })

      it('replaces nothing when the leftover logs cannot be kept', async () => {
        leaveLogs()
        refuseCopies()

        expect(await missing().restore(NEWER)).toEqual({
          status: 'copy_failed',
          cause: 'disk-full'
        })

        expect(readFileSync(`${dbPath}-wal`)).toEqual(LOG)
        expect(readFileSync(`${dbPath}-shm`)).toEqual(INDEX)
        expect(existsSync(dbPath)).toBe(false)
        expect(keptCopies()).toEqual([])
        expect(errors).toEqual(['copy'])
      })

      it('does not take a log it cannot examine for no log', async () => {
        symlinkSync(`${basename(dbPath)}-wal`, `${dbPath}-wal`)

        expect(await missing().restore(NEWER)).toEqual({ status: 'copy_failed', cause: 'unknown' })

        expect(readlinkSync(`${dbPath}-wal`)).toBe(`${basename(dbPath)}-wal`)
        expect(existsSync(dbPath)).toBe(false)
      })

      it.each(['', '-wal', '-shm'])(
        'stops when a file at "birdbrain.db%s" appears while the snapshot is staged',
        async (suffix) => {
          fsHooks.afterCopy = (dest) => {
            if (dest === `${dbPath}.restore.partial`)
              writeFileSync(`${dbPath}${suffix}`, UNREADABLE)
          }
          const recovery = missing()

          expect(await recovery.restore(NEWER)).toEqual({ status: 'restore_failed' })

          expect(readFileSync(`${dbPath}${suffix}`)).toEqual(UNREADABLE)
          expect(readdirSync(dir).sort()).toEqual([`birdbrain.db${suffix}`, 'db-snapshots'])
          expect(errors).toEqual(['restore'])
          // Not ended: a second restore keeps what appeared first, and then goes through.
          fsHooks.afterCopy = null
          expect(await recovery.restore(NEWER)).toEqual({ status: 'restored' })
          expect(readFileSync(join(snapshotDir, `${KEPT}${suffix}`))).toEqual(UNREADABLE)
        }
      )

      // The kept log is read back in a stream, so other programs run between the two checks.
      it.each(['', '-wal'])(
        'stops when a file at "birdbrain.db%s" appears while a kept log is compared',
        async (suffix) => {
          writeFileSync(`${dbPath}-shm`, INDEX)
          let staged = false
          fsHooks.afterCopy = (dest) => {
            if (dest === `${dbPath}.restore.partial`) staged = true
          }
          fsHooks.onRead = () => {
            if (staged) writeFileSync(`${dbPath}${suffix}`, UNREADABLE)
          }

          expect(await missing().restore(NEWER)).toEqual({ status: 'restore_failed' })

          expect(readFileSync(`${dbPath}${suffix}`)).toEqual(UNREADABLE)
          expect(readFileSync(`${dbPath}-shm`)).toEqual(INDEX)
        }
      )

      it('stops when a kept log changed while the snapshot was staged', async () => {
        writeFileSync(`${dbPath}-wal`, LOG)
        const recovery = missing()
        fsHooks.afterCopy = (dest) => {
          if (dest === `${dbPath}.restore.partial`) writeFileSync(`${dbPath}-wal`, UNREADABLE)
        }

        expect(await recovery.restore(NEWER)).toEqual({ status: 'restore_failed' })

        expect(readFileSync(`${dbPath}-wal`)).toEqual(UNREADABLE)
        expect(existsSync(dbPath)).toBe(false)
        expect(errors).toEqual(['restore'])

        // The next attempt keeps the log as it is now, then restores.
        fsHooks.afterCopy = null
        vi.setSystemTime(new Date('2026-12-06T10:00:01.000Z'))
        expect(await recovery.restore(NEWER)).toEqual({ status: 'restored' })
        const kept = keptCopies().map((name) => readFileSync(join(snapshotDir, name), 'utf8'))
        expect(kept.sort()).toEqual([LOG.toString(), UNREADABLE.toString()].sort())
      })

      it.each([
        ['restore', { status: 'restore_failed' }, 'restore'],
        ['startEmpty', { status: 'copy_failed', cause: 'unknown' }, 'copy']
      ] as const)(
        'stops %s when the log is rewritten while the index is compared',
        async (run, answer, step) => {
          leaveLogs()
          rewriteLogWhileIndexIsCompared('rewritten once it had been read')

          expect(await missing()[run](NEWER)).toEqual(answer)

          expect(readFileSync(`${dbPath}-wal`, 'utf8')).toBe('rewritten once it had been read')
          expect(readFileSync(`${dbPath}-shm`)).toEqual(INDEX)
          expect(existsSync(dbPath)).toBe(false)
          expect(errors).toEqual([step])
        }
      )

      it('starts on a database that comes back before the restore, or while it is staged', async () => {
        writeDb(dbPath, 'came back', 47)
        const found = digest(dbPath)
        expect(await missing().restore(NEWER)).toEqual({ status: 'readable' })
        expect(digest(dbPath)).toBe(found)

        rmSync(dbPath)
        fsHooks.afterCopy = (dest) => {
          if (dest === `${dbPath}.restore.partial`) writeDb(dbPath, 'came back later', 47)
        }
        expect(await missing().restore(NEWER)).toEqual({ status: 'readable' })
        expect(markerOf(dbPath)).toBe('came back later')
        expect(keptCopies()).toEqual([])
      })

      it('keeps an unreadable file that came back before a restore replaces it', async () => {
        writeFileSync(dbPath, UNREADABLE)

        expect(await missing().restore(NEWER)).toEqual({ status: 'restored' })

        expect(readFileSync(join(snapshotDir, KEPT))).toEqual(UNREADABLE)
      })

      it('ends without a marker on a rename that fails, and the next launch asks again', async () => {
        fsHooks.failOn = failRename
        const recovery = missing()
        const ended = { status: 'ended', keptCopyPath: null }

        expect(await recovery.restore(NEWER)).toEqual(ended)

        fsHooks.failOn = null
        expect(await recovery.restore(OLDER)).toEqual(ended)
        expect(errors).toEqual(['restore'])
        expect(readdirSync(dir)).toEqual([basename(snapshotDir)])
        expect(startupDatabaseState(dbPath)).toBe('missing')
      })

      it('names the kept log when only logs were kept', async () => {
        leaveLogs()
        fsHooks.failOn = failRename

        expect(await missing().restore(NEWER)).toEqual({
          status: 'ended',
          keptCopyPath: join(snapshotDir, `${KEPT}-wal`)
        })

        expect(existsSync(restoreEndedMarkerPath(dbPath))).toBe(false)
        expect(startupDatabaseState(dbPath)).toBe('missing')
      })

      it('asks again on the next launch when the restored file fails the check', async () => {
        fsHooks.failOn = (op, target) => {
          if (op === 'renameSync' && target === dbPath) writeFileSync(`${dbPath}-journal`, 'hot')
          return null
        }

        expect(await missing().restore(NEWER)).toEqual({ status: 'ended', keptCopyPath: null })

        expect(existsSync(restoreEndedMarkerPath(dbPath))).toBe(false)
        expect(startupDatabaseState(dbPath)).toBe('unreadable')
      })

      describe('the empty start', () => {
        it('creates no file itself, and the new database leaves every copy as it was', async () => {
          writeFileSync(join(snapshotDir, KEPT), UNREADABLE)
          const before = copyDigests()

          expect(await missing().startEmpty()).toEqual({ status: 'started' })

          expect(readdirSync(dir)).toEqual([basename(snapshotDir)])
          await initDatabase(dbPath)
          closeDatabase()
          expect(copyDigests()).toEqual(before)
          expect(startupDatabaseState(dbPath)).toBe('intact')
          expect(errors).toEqual([])
        })

        it('keeps leftover logs byte for byte before it removes them', async () => {
          leaveLogs()

          expect(await missing().startEmpty()).toEqual({ status: 'started' })

          expect(readFileSync(join(snapshotDir, `${KEPT}-wal`))).toEqual(LOG)
          expect(readFileSync(join(snapshotDir, `${KEPT}-shm`))).toEqual(INDEX)
          expect(readdirSync(dir)).toEqual([basename(snapshotDir)])
        })

        it('is still there when every saved copy went after the window opened', async () => {
          const recovery = missing()
          removeSnapshots()

          expect(await recovery.startEmpty()).toEqual({ status: 'started' })

          expect(readdirSync(snapshotDir)).toEqual([])
          expect(existsSync(dbPath)).toBe(false)
        })

        it('starts nothing when the leftover logs cannot be kept', async () => {
          leaveLogs()
          refuseCopies()

          expect(await missing().startEmpty()).toEqual({
            status: 'copy_failed',
            cause: 'disk-full'
          })

          expect(readFileSync(`${dbPath}-wal`)).toEqual(LOG)
          expect(readFileSync(`${dbPath}-shm`)).toEqual(INDEX)
          expect(existsSync(dbPath)).toBe(false)
          expect(errors).toEqual(['copy'])
        })

        it.each([
          ['a log that changed', '-shm', 'changed since'],
          ['a log that was not there', '-wal', 'new']
        ])('starts nothing on %s after the copy was made', async (_what, suffix, bytes) => {
          writeFileSync(`${dbPath}-shm`, INDEX)
          // Two reads prove the copy, and the third is the first of the comparison after it.
          let reads = 0
          fsHooks.onRead = () => {
            if (++reads === 3) writeFileSync(`${dbPath}${suffix}`, bytes)
          }

          expect(await missing().startEmpty()).toEqual({ status: 'copy_failed', cause: 'unknown' })

          expect(readFileSync(`${dbPath}${suffix}`, 'utf8')).toBe(bytes)
          expect(existsSync(`${dbPath}-shm`)).toBe(true)
          expect(errors).toEqual(['copy'])
        })

        it('refuses an unreadable file that appeared, and leaves its bytes', async () => {
          writeFileSync(dbPath, UNREADABLE)

          expect(await missing().startEmpty()).toEqual({ status: 'file_present' })

          expect(readFileSync(dbPath)).toEqual(UNREADABLE)
          expect(keptCopies()).toEqual([])
        })

        it('starts on a database that came back, and leaves its bytes', async () => {
          writeDb(dbPath, 'came back', 47)
          const found = digest(dbPath)

          expect(await missing().startEmpty()).toEqual({ status: 'readable' })

          expect(digest(dbPath)).toBe(found)
        })

        it.each<[string, () => void, string]>([
          ['an unreadable file', () => writeFileSync(dbPath, UNREADABLE), 'file_present'],
          ['a database', () => writeDb(dbPath, 'came back', 47), 'readable']
        ])('looks again after the logs are kept, and finds %s', async (_what, arrive, status) => {
          writeFileSync(`${dbPath}-shm`, INDEX)
          fsHooks.afterCopy = (dest) => {
            if (dest.endsWith('-shm.partial')) arrive()
          }

          expect(await missing().startEmpty()).toEqual({ status })

          expect(readFileSync(`${dbPath}-shm`)).toEqual(INDEX)
          expect(existsSync(dbPath)).toBe(true)
        })

        it('throws when it cannot tell whether a file is there', async () => {
          symlinkSync(basename(dbPath), dbPath)

          await expect(missing().startEmpty()).rejects.toThrow('ELOOP')
        })

        it('reports a log it cannot remove, and does not start', async () => {
          leaveLogs()
          fsHooks.failOn = (op, target) =>
            op === 'rmSync' && target === `${dbPath}-wal` ? 'EPERM' : null

          await expect(missing().startEmpty()).rejects.toThrow('injected rmSync failure')

          expect(readFileSync(`${dbPath}-wal`)).toEqual(LOG)
          expect(errors).toEqual(['copy'])
        })

        it('keeps the log it removed when it cannot remove the index, and can start later', async () => {
          leaveLogs()
          fsHooks.failOn = (op, target) =>
            op === 'rmSync' && target === `${dbPath}-shm` ? 'EPERM' : null
          const recovery = missing()

          await expect(recovery.startEmpty()).rejects.toThrow('injected rmSync failure')

          expect(existsSync(`${dbPath}-wal`)).toBe(false)
          expect(readFileSync(join(snapshotDir, `${KEPT}-wal`))).toEqual(LOG)
          expect(readFileSync(`${dbPath}-shm`)).toEqual(INDEX)

          fsHooks.failOn = null
          vi.setSystemTime(new Date('2026-12-06T10:00:01.000Z'))
          expect(await recovery.startEmpty()).toEqual({ status: 'started' })
          expect(readdirSync(dir)).toEqual([basename(snapshotDir)])
          expect(readFileSync(join(snapshotDir, `${KEPT}-wal`))).toEqual(LOG)
        })

        // A link that points at itself is a path the look cannot examine, on any account.
        it('starts nothing on a log it cannot examine once the logs were compared', async () => {
          leaveLogs()
          onceIndexIsCompared(() => {
            rmSync(`${dbPath}-shm`)
            symlinkSync(`${basename(dbPath)}-shm`, `${dbPath}-shm`)
          })

          expect(await missing().startEmpty()).toEqual({ status: 'copy_failed', cause: 'unknown' })

          expect(readFileSync(`${dbPath}-wal`)).toEqual(LOG)
          expect(readlinkSync(`${dbPath}-shm`)).toBe(`${basename(dbPath)}-shm`)
          expect(errors).toEqual(['copy'])
        })

        // The log takes its kept name last, after the copy of the index was proved.
        it('starts nothing on a log it cannot examine before the logs are compared', async () => {
          leaveLogs()
          fsHooks.failOn = (op, target) => {
            if (op === 'linkSync' && target === join(snapshotDir, `${KEPT}-wal`)) {
              rmSync(`${dbPath}-shm`)
              linkToItself(`${dbPath}-shm`)
            }
            return null
          }
          const failures: Array<[string, unknown]> = []
          const recovery = createUnreadableDatabaseRecovery(
            dbPath,
            (step, err) => failures.push([step, err]),
            'missing'
          )

          expect(await recovery.startEmpty()).toEqual({ status: 'copy_failed', cause: 'unknown' })

          expect(failures).toEqual([['copy', expect.objectContaining({ code: 'ELOOP' })]])
          expect(readFileSync(`${dbPath}-wal`)).toEqual(LOG)
          expect(readlinkSync(`${dbPath}-shm`)).toBe('birdbrain.db-shm')
        })

        it('answers for a file that came back before a log it cannot examine', async () => {
          leaveLogs()
          fsHooks.failOn = (op, target) => {
            if (op === 'linkSync' && target === join(snapshotDir, `${KEPT}-wal`)) {
              rmSync(`${dbPath}-shm`)
              linkToItself(`${dbPath}-shm`)
              writeFileSync(dbPath, UNREADABLE)
            }
            return null
          }

          expect(await missing().startEmpty()).toEqual({ status: 'file_present' })

          expect(errors).toEqual([])
          expect(readFileSync(dbPath)).toEqual(UNREADABLE)
          expect(readFileSync(`${dbPath}-wal`)).toEqual(LOG)
        })

        it('is not offered on a launch that found an unreadable file', async () => {
          writeFileSync(dbPath, UNREADABLE)
          const recovery = createUnreadableDatabaseRecovery(dbPath)
          expect(await recovery.startEmpty()).toEqual({ status: 'not_offered' })

          rmSync(dbPath)
          expect(await recovery.startEmpty()).toEqual({ status: 'not_offered' })
        })

        it('is refused while another step runs, and once the recovery has ended', async () => {
          const recovery = missing()
          const running = recovery.keep(NEWER)
          await expect(recovery.startEmpty()).rejects.toThrow(RecoveryBusyError)
          expect(await running).toEqual({ status: 'kept' })

          fsHooks.failOn = failRename
          const ended = await recovery.restore(NEWER)
          expect(await recovery.startEmpty()).toEqual(ended)
        })
      })
    })

    // #2392. The copy, its proof and the restore wait on the disk, so the window's other work
    // runs while they do. A timer callback stands in for that work.
    it('serves a timer before keep answers, and before restore answers, on a 64 MiB file', async () => {
      const bytes = Buffer.alloc(64 * 1024 * 1024, 'what a bad write left ')
      writeFileSync(dbPath, bytes)
      const recovery = createUnreadableDatabaseRecovery(dbPath)
      const order: string[] = []
      const answered = async <T>(call: Promise<T>, name: string): Promise<T> => {
        setTimeout(() => order.push('timer'), 0)
        const result = await call
        order.push(name)
        return result
      }

      expect(await answered(recovery.keep(NEWER), 'kept')).toEqual({ status: 'kept' })
      expect(order).toEqual(['timer', 'kept'])
      const [copy] = keptCopies()
      expect(readFileSync(join(snapshotDir, copy)).equals(bytes)).toBe(true)

      order.length = 0
      expect(await answered(recovery.restore(NEWER), 'restored')).toEqual({ status: 'restored' })
      expect(order).toEqual(['timer', 'restored'])
      expect(markerOf(dbPath)).toBe('newer')
    })

    it('refuses a call while a keep runs, copies once, and answers again once it is done', async () => {
      writeFileSync(dbPath, UNREADABLE)
      const recovery = createUnreadableDatabaseRecovery(dbPath)
      const copiedTo: string[] = []
      const refusals: unknown[] = []
      fsHooks.afterCopy = (dest) => {
        copiedTo.push(dest)
        if (refusals.length > 0) return
        // The first keep has written its copy and not yet proved it.
        refusals.push(
          recovery.keep(NEWER).catch((err: unknown) => err),
          recovery.restore(OLDER).catch((err: unknown) => err)
        )
        try {
          refusals.push(recovery.startAsIs())
        } catch (err) {
          refusals.push(err)
        }
      }

      expect(await recovery.keep(NEWER)).toEqual({ status: 'kept' })

      const refused = await Promise.all(refusals)
      expect(refused).toHaveLength(3)
      for (const refusal of refused) expect(refusal).toBeInstanceOf(RecoveryBusyError)
      expect(copiedTo.filter((dest) => dest.startsWith(snapshotDir))).toHaveLength(1)
      expect(readFileSync(dbPath)).toEqual(UNREADABLE)
      expect(await recovery.restore(NEWER)).toEqual({ status: 'restored' })
      expect(keptCopies()).toHaveLength(1)
    })

    it('refuses a keep while a restore runs, and replaces once', async () => {
      writeFileSync(dbPath, UNREADABLE)
      const recovery = createUnreadableDatabaseRecovery(dbPath)
      let refusal: Promise<unknown> | null = null
      fsHooks.afterCopy = (dest) => {
        if (dest === `${dbPath}.restore.partial` && !refusal) {
          refusal = recovery.keep(OLDER).catch((err: unknown) => err)
        }
      }

      expect(await recovery.restore(NEWER)).toEqual({ status: 'restored' })

      expect(await refusal).toBeInstanceOf(RecoveryBusyError)
      expect(markerOf(dbPath)).toBe('newer')
      expect(keptCopies()).toHaveLength(1)
    })

    it('touches no Capture file', async () => {
      const captureDir = join(dir, 'captures', 'case-1')
      mkdirSync(captureDir, { recursive: true })
      writeFileSync(join(captureDir, 'page.mhtml'), 'stored page')
      writeFileSync(join(captureDir, 'manifest.json'), '{"entries":[]}')
      writeFileSync(dbPath, UNREADABLE)

      expect(startupDatabaseState(dbPath)).toBe('unreadable')
      await createUnreadableDatabaseRecovery(dbPath).restore(NEWER)

      expect(readdirSync(captureDir).sort()).toEqual(['manifest.json', 'page.mhtml'])
      expect(readFileSync(join(captureDir, 'page.mhtml'), 'utf8')).toBe('stored page')
      expect(readFileSync(join(captureDir, 'manifest.json'), 'utf8')).toBe('{"entries":[]}')
    })
  })
})
