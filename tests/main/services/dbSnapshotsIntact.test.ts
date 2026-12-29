import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { createHash } from 'node:crypto'
import {
  appendFileSync,
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  truncateSync,
  writeFileSync
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import Database from 'better-sqlite3'

// A file system that cannot link, a full disk, and a folder that cannot be removed, which real
// files do not produce on demand. Each call passes through unless a test names the path to
// refuse; `linkSync` and `copyFileSync` are named by their destination.
type FsOp = 'linkSync' | 'copyFileSync' | 'rmSync' | 'statSync'

const fsHooks = vi.hoisted(() => ({
  refuse: null as null | ((op: FsOp, path: string) => string | null)
}))

vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>()
  const refuse = (op: FsOp, path: unknown): void => {
    const code = fsHooks.refuse?.(op, String(path))
    if (code) throw Object.assign(new Error(`injected ${op} failure`), { code })
  }
  return {
    ...actual,
    linkSync: (...args: Parameters<typeof actual.linkSync>) => {
      refuse('linkSync', args[1])
      return actual.linkSync(...args)
    },
    copyFileSync: (...args: Parameters<typeof actual.copyFileSync>) => {
      refuse('copyFileSync', args[1])
      return actual.copyFileSync(...args)
    },
    rmSync: (...args: Parameters<typeof actual.rmSync>) => {
      refuse('rmSync', args[0])
      return actual.rmSync(...args)
    },
    statSync: (...args: Parameters<typeof actual.statSync>) => {
      refuse('statSync', args[0])
      return actual.statSync(...args)
    }
  }
})

// Another program opening the database while the check runs: the hook runs once, just before
// the next connection opens.
const sqliteHooks = vi.hoisted(() => ({ beforeOpen: null as null | (() => void) }))

vi.mock('better-sqlite3', async (importOriginal) => {
  const { default: Actual } = await importOriginal<{ default: typeof Database }>()
  function HookedDatabase(...args: ConstructorParameters<typeof Actual>): Database.Database {
    const hook = sqliteHooks.beforeOpen
    sqliteHooks.beforeOpen = null
    hook?.()
    return new Actual(...args)
  }
  return { default: HookedDatabase }
})

import { databaseContents, isIntactDatabase } from '@main/services/db/dbSnapshots'
import { logger } from '@main/services/logger'

// `isIntactDatabase` is the last thing between a failed restore and a
// migration that builds a fresh schema over the operator's data (#428), and it
// answers by opening the file rather than by looking at it. So the cases that
// matter are the ones where opening is the only way to tell: a file that is
// the right size and the wrong thing, and a real database with a valid header
// and a missing tail. A zero-length file returns early and never reaches the
// probe, which is why the branch below it needs its own coverage.

// A database large enough that `sqlite_master` does not fit on page 1, so a
// file cut in half is one SQLite has to read past the end of to answer.
// Verified at these sizes: the probe reports "database disk image is
// malformed" rather than opening it and reporting a schema.
function writeMultiPageDb(path: string): void {
  const db = new Database(path)
  try {
    // One transaction instead of 140 autocommit ones: each autocommit fsyncs,
    // which put this fixture at ~4.6s under coverage against the 5s default
    // test timeout (#446). The committed file is byte-for-byte the same size.
    db.exec('BEGIN')
    for (let i = 0; i < 40; i++) db.exec(`CREATE TABLE t${i} (a TEXT, b TEXT)`)
    const insert = db.prepare(`INSERT INTO t0 VALUES (?, ?)`)
    for (let i = 0; i < 100; i++) insert.run('x'.repeat(300), String(i))
    db.exec('COMMIT')
  } finally {
    db.close()
  }
}

// A database in write-ahead-log mode as a process that stopped without closing leaves it: the
// file, a log holding its only table, and an index read before that table was written. The
// file alone holds no schema, so only a check that reads the log accepts it.
function writeDbInItsLog(path: string): void {
  const db = new Database(path)
  let main: Buffer
  let log: Buffer
  let index: Buffer
  try {
    db.pragma('journal_mode = WAL')
    db.pragma('wal_autocheckpoint = 0')
    db.prepare('SELECT count(*) FROM sqlite_master').get()
    index = readFileSync(`${path}-shm`)
    db.exec('CREATE TABLE marker (name TEXT)')
    main = readFileSync(path)
    log = readFileSync(`${path}-wal`)
  } finally {
    db.close()
  }
  writeFileSync(path, main)
  writeFileSync(`${path}-wal`, log)
  writeFileSync(`${path}-shm`, index)
}

// A write-ahead-log database closed cleanly, so no sidecar is beside it.
function writeClosedWalDb(path: string): void {
  const db = new Database(path)
  try {
    db.pragma('journal_mode = WAL')
    db.exec('CREATE TABLE marker (name TEXT)')
  } finally {
    db.close()
  }
}

// A database with no table, at version 0 as a first launch that stopped early leaves it (#2391)
// or at a later one.
function writeTablelessDb(path: string, userVersion: number): void {
  const db = new Database(path)
  try {
    db.pragma('journal_mode = WAL')
    db.pragma(`user_version = ${userVersion}`)
  } finally {
    db.close()
  }
  expect(statSync(path).size).toBeGreaterThan(0)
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

describe('isIntactDatabase', () => {
  let dir: string
  let dbPath: string

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'bb-intact-'))
    dbPath = join(dir, 'birdbrain.db')
  })

  afterEach(() => {
    sqliteHooks.beforeOpen = null
    fsHooks.refuse = null
    vi.restoreAllMocks()
    rmSync(dir, { recursive: true, force: true })
  })

  // #2403. The startup recovery keeps a copy of an unreadable database after this check has
  // run, and promises it holds the files as they were.
  it('leaves the file, its log and its index byte for byte as it found them', () => {
    writeDbInItsLog(dbPath)
    const found = bytesAt(dbPath)
    expect(Object.values(found)).not.toContain(null)

    expect(isIntactDatabase(dbPath)).toBe(true)

    expect(bytesAt(dbPath)).toEqual(found)
  })

  it('leaves the folder as it found it, with or without sidecars', () => {
    writeClosedWalDb(dbPath)
    expect(isIntactDatabase(dbPath)).toBe(true)
    expect(readdirSync(dir)).toEqual(['birdbrain.db'])

    rmSync(dbPath)
    writeDbInItsLog(dbPath)
    expect(isIntactDatabase(dbPath)).toBe(true)
    expect(readdirSync(dir).sort()).toEqual([
      'birdbrain.db',
      'birdbrain.db-shm',
      'birdbrain.db-wal'
    ])
  })

  it('leaves the log and index another program opens while it runs', () => {
    writeClosedWalDb(dbPath)
    const others: Database.Database[] = []
    sqliteHooks.beforeOpen = () => {
      // Read-only, as the MCP server opens it (ADR-0038). Its first read creates both sidecars.
      const other = new Database(dbPath, { readonly: true, fileMustExist: true })
      others.push(other)
      other.prepare('SELECT count(*) FROM sqlite_master').get()
    }

    try {
      expect(isIntactDatabase(dbPath)).toBe(true)

      expect(others).toHaveLength(1)
      expect(existsSync(`${dbPath}-wal`)).toBe(true)
      expect(existsSync(`${dbPath}-shm`)).toBe(true)
    } finally {
      for (const other of others) other.close()
    }
  })

  it('refuses a database with a hot rollback journal beside it, and leaves the journal', () => {
    // A read-only connection cannot roll the journal back, so SQLite refuses the file.
    writeMultiPageDb(dbPath)
    writeFileSync(`${dbPath}-journal`, 'hot')

    expect(isIntactDatabase(dbPath)).toBe(false)

    expect(readFileSync(`${dbPath}-journal`, 'utf8')).toBe('hot')
  })

  it('reads a copy of the file where the file system cannot link it', () => {
    writeDbInItsLog(dbPath)
    const found = bytesAt(dbPath)
    const refused: string[] = []
    fsHooks.refuse = (op, path) => {
      if (op !== 'linkSync') return null
      refused.push(path)
      return 'EPERM'
    }

    expect(isIntactDatabase(dbPath)).toBe(true)

    expect(refused).toHaveLength(1)
    expect(bytesAt(dbPath)).toEqual(found)
    expect(readdirSync(dir).sort()).toEqual([
      'birdbrain.db',
      'birdbrain.db-shm',
      'birdbrain.db-wal'
    ])
  })

  it('reads the file a symbolic link points at, and leaves its sidecars as they were', () => {
    const elsewhere = join(dir, 'elsewhere')
    mkdirSync(elsewhere)
    const target = join(elsewhere, 'birdbrain.db')
    writeDbInItsLog(target)
    const found = bytesAt(target)
    symlinkSync(target, dbPath)

    expect(isIntactDatabase(dbPath)).toBe(true)

    expect(bytesAt(target)).toEqual(found)
    expect(readdirSync(elsewhere).sort()).toEqual([
      'birdbrain.db',
      'birdbrain.db-shm',
      'birdbrain.db-wal'
    ])
    expect(readdirSync(dir).sort()).toEqual(['birdbrain.db', 'elsewhere'])
  })

  it('removes the folder an earlier check could not, and answers while it cannot', () => {
    writeClosedWalDb(dbPath)
    const leftovers = (): string[] =>
      readdirSync(dir).filter((name) => name.startsWith('birdbrain.db.check-'))
    fsHooks.refuse = (op, path) => (op === 'rmSync' && path.includes('.check-') ? 'EBUSY' : null)

    expect(isIntactDatabase(dbPath)).toBe(true)
    expect(leftovers()).toHaveLength(1)
    expect(isIntactDatabase(dbPath)).toBe(true)
    expect(leftovers()).toHaveLength(2)

    fsHooks.refuse = null
    expect(isIntactDatabase(dbPath)).toBe(true)

    expect(readdirSync(dir)).toEqual(['birdbrain.db'])
  })

  it('leaves a folder whose name only starts like the ones it makes', () => {
    writeClosedWalDb(dbPath)
    const backup = join(dir, 'birdbrain.db.check-manual-backup')
    mkdirSync(backup)
    writeFileSync(join(backup, 'birdbrain.db'), 'kept by hand')

    expect(isIntactDatabase(dbPath)).toBe(true)

    expect(readFileSync(join(backup, 'birdbrain.db'), 'utf8')).toBe('kept by hand')
  })

  // #2403 review. A replica that cannot be built is no answer about the file, so the file is
  // opened in place, as before #2403, and the error is logged with its code.
  it.each<[string, (op: FsOp, path: string) => string | null]>([
    [
      'a sidecar',
      (op, path) => (op === 'copyFileSync' && path.endsWith('.db-wal') ? 'ENOSPC' : null)
    ],
    [
      'the file where it cannot be linked',
      (op, path) => {
        if (op === 'linkSync') return 'EPERM'
        return op === 'copyFileSync' && path.endsWith('.db') ? 'ENOSPC' : null
      }
    ]
  ])('reads the file in place when the disk has no room to copy %s', (_copied, refuse) => {
    writeDbInItsLog(dbPath)
    const info = vi.spyOn(logger, 'info')
    fsHooks.refuse = refuse

    expect(isIntactDatabase(dbPath)).toBe(true)

    expect(info).toHaveBeenCalledWith(
      'db',
      'db.intact_check_in_place',
      undefined,
      expect.objectContaining({ code: 'ENOSPC' })
    )
    expect(readdirSync(dir).sort()).toEqual([
      'birdbrain.db',
      'birdbrain.db-shm',
      'birdbrain.db-wal'
    ])
  })

  it.skipIf(process.platform === 'win32' || process.getuid?.() === 0)(
    'reads the file in place in a folder it cannot write to',
    () => {
      writeMultiPageDb(dbPath)
      chmodSync(dir, 0o555)
      try {
        expect(isIntactDatabase(dbPath)).toBe(true)
      } finally {
        chmodSync(dir, 0o755)
      }
    }
  )

  // A writer that checkpoints and closes after the file was copied: the copy holds no schema,
  // and the log that held it is gone by the time the sidecars are copied.
  it('reads the file in place when it changes while the replica is built', () => {
    writeDbInItsLog(dbPath)
    fsHooks.refuse = (op, path) => {
      if (op === 'linkSync') return 'EPERM'
      if (op === 'copyFileSync' && path.endsWith('.db-wal')) {
        fsHooks.refuse = null
        const writer = new Database(dbPath)
        writer.prepare('SELECT count(*) FROM sqlite_master').get()
        writer.close()
      }
      return null
    }

    expect(isIntactDatabase(dbPath)).toBe(true)

    expect(existsSync(`${dbPath}-wal`)).toBe(false)
  })

  it('accepts a database that opens and has a schema in it', () => {
    writeMultiPageDb(dbPath)

    expect(isIntactDatabase(dbPath)).toBe(true)
  })

  it('leaves no sidecars behind for a database that had none', () => {
    // The probe opens the file, and opening a WAL-mode database creates
    // -wal/-shm beside it. A check run before a migration must not be what
    // leaves them there for the next open to find.
    writeMultiPageDb(dbPath)

    expect(isIntactDatabase(dbPath)).toBe(true)
    expect(existsSync(`${dbPath}-wal`)).toBe(false)
    expect(existsSync(`${dbPath}-shm`)).toBe(false)
  })

  it('rejects a file that is not a database', () => {
    // Non-zero length, so the size check passes it through to the probe — this
    // is the branch the function exists for. SQLite refuses it on the header.
    writeFileSync(dbPath, 'this is definitely not a sqlite database, just bytes')
    expect(statSync(dbPath).size).toBeGreaterThan(0)

    expect(isIntactDatabase(dbPath)).toBe(false)
  })

  it('rejects a real database with its body truncated away', () => {
    // The #428 shape short of zero length: a valid SQLite header, so nothing
    // about the first bytes says the file is unusable, over a body that is
    // half missing. Only opening it and reading the schema catches this.
    writeMultiPageDb(dbPath)
    const size = statSync(dbPath).size
    truncateSync(dbPath, Math.floor(size / 2))

    expect(statSync(dbPath).size).toBeGreaterThan(0)
    expect(isIntactDatabase(dbPath)).toBe(false)
  })

  it('rejects a zero-length file rather than treating it as a new database', () => {
    // SQLite opens a zero-length file as a brand new, empty database rather
    // than refusing, so this one cannot be delegated to the probe.
    writeFileSync(dbPath, '')

    expect(isIntactDatabase(dbPath)).toBe(false)
  })

  it('rejects a database that opens cleanly but holds no schema', () => {
    // A real header on a file with nothing in it — what migrating a truncated
    // remnant forward would produce before the first migration block runs. It
    // has to fail on the schema count, not on the size check.
    const db = new Database(dbPath)
    try {
      db.pragma('user_version = 27')
    } finally {
      db.close()
    }
    expect(statSync(dbPath).size).toBeGreaterThan(0)

    expect(isIntactDatabase(dbPath)).toBe(false)
  })

  // #2391. Startup may build such a file; a restore still refuses it.
  it('rejects the file a first launch leaves when it stops before its first table', () => {
    writeTablelessDb(dbPath, 0)

    expect(isIntactDatabase(dbPath)).toBe(false)
  })

  it('rejects a missing file', () => {
    expect(isIntactDatabase(join(dir, 'nothing-here.db'))).toBe(false)
  })

  it('rejects a directory in the database file position', () => {
    // Not a stat failure but an open failure, and it must not escape as a
    // throw: the caller is deciding whether to migrate, not handling errors.
    expect(isIntactDatabase(dir)).toBe(false)
  })
})

// #2391. Only startup acts on `blank`; for every other caller it is not intact.
describe('databaseContents', () => {
  let dir: string
  let dbPath: string

  beforeEach(() => {
    // The check resolves links, and the temporary folder is behind one on macOS.
    dir = realpathSync(mkdtempSync(join(tmpdir(), 'bb-contents-')))
    dbPath = join(dir, 'birdbrain.db')
  })

  afterEach(() => {
    fsHooks.refuse = null
    rmSync(dir, { recursive: true, force: true })
  })

  it.each<[string, string, () => void]>([
    ['blank', 'no table at version 0', () => writeTablelessDb(dbPath, 0)],
    ['schema', 'a table only in its log', () => writeDbInItsLog(dbPath)],
    ['unreadable', 'no table at a later version', () => writeTablelessDb(dbPath, 27)],
    ['unreadable', 'zero bytes', () => writeFileSync(dbPath, '')],
    ['unreadable', 'other bytes', () => writeFileSync(dbPath, 'not a database')],
    ['unreadable', 'no file', () => {}]
  ])('is %s for %s', (contents, _what, arrange) => {
    arrange()

    expect(databaseContents(dbPath)).toBe(contents)
  })

  // A first page that was lost while later ones reached the disk lists no table, and the
  // records are still in the pages after it.
  it.each([
    ['a page', 4096],
    ['less than a page', 100]
  ])('is unreadable for no table at version 0 with %s of bytes after the first', (_what, bytes) => {
    writeTablelessDb(dbPath, 0)
    expect(databaseContents(dbPath)).toBe('blank')
    appendFileSync(dbPath, Buffer.alloc(bytes, 'a record '))

    expect(databaseContents(dbPath)).toBe('unreadable')
  })

  it('is unreadable for no table at version 0 with less than one page', () => {
    writeTablelessDb(dbPath, 0)
    truncateSync(dbPath, 2048)

    expect(databaseContents(dbPath)).toBe('unreadable')
  })

  it('is unreadable when the size of the file SQLite opened cannot be read', () => {
    writeTablelessDb(dbPath, 0)
    const refused: string[] = []
    // The replica the check opens is the one file of this name outside `dir` itself.
    fsHooks.refuse = (op, path) => {
      if (op !== 'statSync' || path === dbPath || !path.endsWith('birdbrain.db')) return null
      refused.push(path)
      return 'EIO'
    }

    expect(databaseContents(dbPath)).toBe('unreadable')

    expect(refused).toHaveLength(1)
  })

  it('is blank, and leaves no sidecar, for a file opened in place', () => {
    writeTablelessDb(dbPath, 0)
    const refused: string[] = []
    fsHooks.refuse = (op) => {
      if (op === 'rmSync' || op === 'statSync') return null
      refused.push(op)
      return 'EPERM'
    }

    expect(databaseContents(dbPath)).toBe('blank')

    expect(refused).toEqual(['linkSync', 'copyFileSync'])
    expect(readdirSync(dir)).toEqual(['birdbrain.db'])
  })
})
