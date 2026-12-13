import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import Database from 'better-sqlite3'

// A restore is three writes — stage the snapshot beside the live database,
// delete that database's sidecars, then rename the staged copy over it — and
// the ordering between them is the whole of its failure behaviour. The faults
// that matter (a copy that dies part-way, a sidecar that cannot be deleted, a
// rename that fails) are not provokable deterministically with real files on
// every platform. So the calls the restore makes are wrapped: by default they
// pass straight through, and a test opts one path into failing by naming the
// file it acts on. `onFailedCopy` models the destination a real interrupted
// copy leaves behind, since `copyFileSync` truncates before it writes.
const fsHooks = vi.hoisted(() => ({
  failOn: null as
    null | ((op: 'copyFileSync' | 'renameSync' | 'rmSync', target: string) => boolean),
  onFailedCopy: null as null | ((dest: string) => void),
  // The errno a failed copy carries, for the result that names its cause.
  copyCode: null as string | null
}))

vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>()
  return {
    ...actual,
    copyFileSync: (src: string, dest: string) => {
      if (fsHooks.failOn?.('copyFileSync', dest)) {
        fsHooks.onFailedCopy?.(dest)
        throw Object.assign(
          new Error('injected copyFileSync failure'),
          fsHooks.copyCode ? { code: fsHooks.copyCode } : {}
        )
      }
      return actual.copyFileSync(src, dest)
    },
    renameSync: (from: string, to: string) => {
      if (fsHooks.failOn?.('renameSync', to)) throw new Error('injected renameSync failure')
      return actual.renameSync(from, to)
    },
    rmSync: (target: string, options?: Parameters<typeof actual.rmSync>[1]) => {
      if (fsHooks.failOn?.('rmSync', target)) throw new Error('injected rmSync failure')
      return actual.rmSync(target, options)
    }
  }
})

import {
  BeforeRestoreCopyError,
  createBeforeRestoreCopy,
  listSnapshots,
  restoreSnapshotFile,
  restoreSnapshotFileAsync,
  snapshotDirFor
} from '@main/services/db/dbSnapshots'

// `restoreSnapshotFileAsync` repeats `restoreSnapshotFile`'s steps for the startup window
// (#2392), so the cases that clear the staging file run against both.
const VARIANTS = [
  {
    variant: 'restoreSnapshotFile',
    restoreFile: async (path: string, name: string, beforeReplace?: () => void) =>
      restoreSnapshotFile(path, name, beforeReplace)
  },
  {
    variant: 'restoreSnapshotFileAsync',
    restoreFile: (path: string, name: string, beforeReplace?: () => void) =>
      restoreSnapshotFileAsync(path, name, beforeReplace && (async () => beforeReplace()))
  }
]

// A one-table database carrying a single marker row, so which file ended up
// where is readable rather than inferred from sizes or timestamps.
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

describe('snapshot restore', () => {
  let dir: string
  let dbPath: string
  let snapshotName: string

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'bb-restore-'))
    dbPath = join(dir, 'birdbrain.db')
    writeDb(dbPath, 'live', 27)

    snapshotName = 'pre-migration-v24-to-v27-2026-01-01T00-00-00-000Z.db'
    mkdirSync(snapshotDirFor(dbPath), { recursive: true })
    writeDb(join(snapshotDirFor(dbPath), snapshotName), 'snapshot', 24)
  })

  afterEach(() => {
    fsHooks.failOn = null
    fsHooks.onFailedCopy = null
    fsHooks.copyCode = null
    rmSync(dir, { recursive: true, force: true })
  })

  it('overwrites the live database and keeps no copy of it', () => {
    restoreSnapshotFile(dbPath, snapshotName)

    expect(markerOf(dbPath)).toBe('snapshot')
    // The database it replaced is gone, not renamed aside under some other
    // name: this function keeps no copy, and nothing beside the database
    // survives the call. The copy a restore can be undone to is the caller's,
    // saved first as a listed before-restore copy (#1740).
    expect(readdirSync(dir).sort()).toEqual(['birdbrain.db', 'db-snapshots'])
  })

  // #1740: the copy of the live database a restore saves before replacing it.
  describe('the before-restore copy', () => {
    const SAVED_AT = new Date(Date.UTC(2026, 11, 1, 10, 21))
    const SAVED_NAME = 'before-restore-v27-2026-12-01T10-21-00-000Z.db'

    it('is the live database, read back and listed under its own name', () => {
      const copy = createBeforeRestoreCopy(dbPath, 27, SAVED_AT)

      expect(copy).toEqual({
        fileName: SAVED_NAME,
        path: join(snapshotDirFor(dbPath), SAVED_NAME),
        kind: 'before-restore',
        fromVersion: 27,
        toVersion: null,
        createdAt: '2026-12-01T10:21:00.000Z',
        sizeBytes: statSync(dbPath).size
      })
      expect(readFileSync(copy.path).equals(readFileSync(dbPath))).toBe(true)
      // No staging name and no read-back sidecars left beside it.
      expect(readdirSync(snapshotDirFor(dbPath)).sort()).toEqual([SAVED_NAME, snapshotName])
      expect(listSnapshots(dbPath).map(({ fileName }) => fileName)).toEqual([
        SAVED_NAME,
        snapshotName
      ])
      expect(markerOf(copy.path)).toBe('live')
    })

    it.each([
      { code: 'ENOSPC', failure: 'disk-full' },
      { code: 'EACCES', failure: 'no-permission' },
      { code: 'EPERM', failure: 'no-permission' },
      { code: 'EROFS', failure: 'no-permission' },
      { code: null, failure: 'unknown' }
    ])('names a $code copy failure $failure and leaves nothing behind', ({ code, failure }) => {
      fsHooks.copyCode = code
      fsHooks.failOn = (op, target) => op === 'copyFileSync' && target.includes('before-restore-')
      // What an interrupted copy leaves: the staging file, part-written.
      fsHooks.onFailedCopy = (dest) => writeFileSync(dest, 'half a database')

      let thrown: unknown
      try {
        createBeforeRestoreCopy(dbPath, 27, SAVED_AT)
      } catch (err) {
        thrown = err
      }

      expect(thrown).toBeInstanceOf(BeforeRestoreCopyError)
      expect((thrown as BeforeRestoreCopyError).failure).toBe(failure)
      expect(readdirSync(snapshotDirFor(dbPath))).toEqual([snapshotName])
      expect(markerOf(dbPath)).toBe('live')
    })

    it('is refused when it does not read back at the schema it was saved for', () => {
      expect(() => createBeforeRestoreCopy(dbPath, 28, SAVED_AT)).toThrow(BeforeRestoreCopyError)
      expect(readdirSync(snapshotDirFor(dbPath))).toEqual([snapshotName])
    })

    it('can itself be restored over the live database', () => {
      writeDb(join(snapshotDirFor(dbPath), SAVED_NAME), 'replaced earlier', 27)

      restoreSnapshotFile(dbPath, SAVED_NAME)

      expect(markerOf(dbPath)).toBe('replaced earlier')
    })
  })

  it('removes the replaced database sidecars rather than leaving them to be replayed', () => {
    // What a crash leaves behind. The -wal holds pages of the database being
    // replaced, and SQLite would replay them over the restored file on the
    // next open — evidence from the wrong database, silently.
    writeFileSync(`${dbPath}-wal`, 'wal')
    writeFileSync(`${dbPath}-shm`, 'shm')

    restoreSnapshotFile(dbPath, snapshotName)

    expect(existsSync(`${dbPath}-wal`)).toBe(false)
    expect(existsSync(`${dbPath}-shm`)).toBe(false)
    expect(markerOf(dbPath)).toBe('snapshot')
  })

  // Known answer for the two-argument restore (#2390 review): the point where it
  // first touches a live file. Everything before that point is staging, so a
  // check placed there sees the database exactly as the caller left it.
  it('has the snapshot staged and every live file untouched when it reaches the sidecars', () => {
    writeFileSync(`${dbPath}-wal`, 'wal')
    writeFileSync(`${dbPath}-shm`, 'shm')
    const live = readFileSync(dbPath)
    const partial = `${dbPath}.restore.partial`
    const atFirstRemoval: Array<Record<string, unknown>> = []
    fsHooks.failOn = (op, target) => {
      if (op === 'rmSync' && target === `${dbPath}-wal`) {
        atFirstRemoval.push({
          stagedBytes: statSync(partial).size > 0,
          liveUnchanged: readFileSync(dbPath).equals(live),
          wal: readFileSync(`${dbPath}-wal`, 'utf8'),
          shm: readFileSync(`${dbPath}-shm`, 'utf8')
        })
      }
      return false
    }

    restoreSnapshotFile(dbPath, snapshotName)

    expect(atFirstRemoval).toEqual([
      { stagedBytes: true, liveUnchanged: true, wal: 'wal', shm: 'shm' }
    ])
    expect(markerOf(dbPath)).toBe('snapshot')
    expect(existsSync(`${dbPath}-wal`)).toBe(false)
    expect(existsSync(`${dbPath}-shm`)).toBe(false)
    expect(readdirSync(dir).filter((f) => f.endsWith('.partial'))).toEqual([])
  })

  it('asks the caller once, after staging and before it touches a live file', () => {
    writeFileSync(`${dbPath}-wal`, 'wal')
    writeFileSync(`${dbPath}-shm`, 'shm')
    const live = readFileSync(dbPath)
    const asked: Array<Record<string, unknown>> = []

    restoreSnapshotFile(dbPath, snapshotName, () => {
      asked.push({
        stagedBytes: statSync(`${dbPath}.restore.partial`).size > 0,
        liveUnchanged: readFileSync(dbPath).equals(live),
        wal: readFileSync(`${dbPath}-wal`, 'utf8'),
        shm: readFileSync(`${dbPath}-shm`, 'utf8')
      })
    })

    expect(asked).toEqual([{ stagedBytes: true, liveUnchanged: true, wal: 'wal', shm: 'shm' }])
    expect(markerOf(dbPath)).toBe('snapshot')
    expect(existsSync(`${dbPath}-wal`)).toBe(false)
    expect(existsSync(`${dbPath}-shm`)).toBe(false)
  })

  it.each(VARIANTS)(
    'changes no live file when the caller stops it, and clears the staged copy ($variant)',
    async ({ restoreFile }) => {
      writeFileSync(`${dbPath}-wal`, 'wal')
      writeFileSync(`${dbPath}-shm`, 'shm')
      const live = readFileSync(dbPath)

      await expect(
        restoreFile(dbPath, snapshotName, () => {
          throw new Error('the caller stopped the restore')
        })
      ).rejects.toThrow('the caller stopped the restore')

      expect(readFileSync(dbPath).equals(live)).toBe(true)
      expect(readFileSync(`${dbPath}-wal`, 'utf8')).toBe('wal')
      expect(readFileSync(`${dbPath}-shm`, 'utf8')).toBe('shm')
      expect(readdirSync(dir).filter((f) => f.endsWith('.partial'))).toEqual([])
    }
  )

  it('does not ask the caller when the snapshot cannot be staged', () => {
    fsHooks.failOn = (op, target) => op === 'copyFileSync' && target.startsWith(dbPath)
    let asked = 0

    expect(() => restoreSnapshotFile(dbPath, snapshotName, () => void asked++)).toThrow(
      'injected copyFileSync failure'
    )

    expect(asked).toBe(0)
  })

  it('leaves the live database alone when a sidecar cannot be removed', () => {
    // The sidecars are deleted before the rename for exactly this reason: every
    // step that can fail happens while the database is still whole, so the
    // operator is left with a working database and a failed restore rather
    // than a restored one carrying the previous database's WAL.
    writeFileSync(`${dbPath}-wal`, 'wal')
    fsHooks.failOn = (op, target) => op === 'rmSync' && target === `${dbPath}-wal`

    expect(() => restoreSnapshotFile(dbPath, snapshotName)).toThrow('injected rmSync failure')

    expect(markerOf(dbPath)).toBe('live')
    expect(existsSync(`${dbPath}-wal`)).toBe(true)
    // And the staging copy taken before this step is cleaned up rather than
    // left beside the database as a second copy of it. Filtered rather than
    // listed whole: reading the marker above opens the database, and a
    // WAL-mode open leaves a -shm behind that has nothing to do with this.
    expect(readdirSync(dir).filter((f) => f.endsWith('.partial'))).toEqual([])
  })

  it.each(VARIANTS)(
    'clears a staging file left behind by an earlier interrupted restore ($variant)',
    async ({ restoreFile }) => {
      // The leak the sweep exists for: a crash or power loss between the staging
      // copy and the rename leaves a full-size copy of the database beside it,
      // under a name `sweepPartials` never sees — that only scans the snapshot
      // directory, and this lives next to `dbPath`. Nothing else would ever
      // remove it.
      const orphan = `${dbPath}.restore.partial`
      writeFileSync(orphan, 'x'.repeat(4096))

      await restoreFile(dbPath, snapshotName)

      expect(existsSync(orphan)).toBe(false)
      expect(markerOf(dbPath)).toBe('snapshot')
      expect(readdirSync(dir).sort()).toEqual(['birdbrain.db', 'db-snapshots'])
    }
  )

  it.each(VARIANTS)(
    'restores anyway when the orphaned staging file cannot be removed ($variant)',
    async ({ restoreFile }) => {
      // The sweep is housekeeping, not a precondition: `copyFileSync` truncates
      // its destination before it writes, so a leftover that refuses to be
      // deleted is a disk-space problem and nothing the restore depends on. It
      // must not be the thing that turns a working restore into a failed one.
      const orphan = `${dbPath}.restore.partial`
      writeFileSync(orphan, 'x'.repeat(4096))
      fsHooks.failOn = (op, target) => op === 'rmSync' && target === orphan

      await restoreFile(dbPath, snapshotName)

      expect(markerOf(dbPath)).toBe('snapshot')
    }
  )

  it.each(VARIANTS)(
    'clears an orphaned staging file even when the restore then stops ($variant)',
    async ({ restoreFile }) => {
      // Cleared before the snapshot is checked, so the space comes back on a
      // restore that never gets as far as writing anything. Otherwise a bad
      // snapshot would leave the operator paying for both copies indefinitely.
      const orphan = `${dbPath}.restore.partial`
      writeFileSync(orphan, 'x'.repeat(4096))
      writeFileSync(join(snapshotDirFor(dbPath), snapshotName), 'not a database at all')

      await expect(restoreFile(dbPath, snapshotName)).rejects.toThrow()

      expect(existsSync(orphan)).toBe(false)
      expect(markerOf(dbPath)).toBe('live')
    }
  )

  it('reports a copy that cannot be written rather than reporting success', () => {
    fsHooks.failOn = (op, target) => op === 'copyFileSync' && target.startsWith(dbPath)

    expect(() => restoreSnapshotFile(dbPath, snapshotName)).toThrow('injected copyFileSync failure')

    // The copy is staged beside the database and renamed over it, so a copy
    // that cannot be written never reaches the database at all.
    expect(markerOf(dbPath)).toBe('live')
    expect(existsSync(join(snapshotDirFor(dbPath), snapshotName))).toBe(true)
    // And it left nothing behind: no staging file beside the database, which
    // would otherwise be a second full-size copy nothing ever removes.
    expect(readdirSync(dir).sort()).toEqual(['birdbrain.db', 'db-snapshots'])
  })

  it('leaves the previous database whole when the copy dies part-way through', () => {
    // The #428 shape, and the reason the copy is staged: `copyFileSync`
    // truncates its destination before the first page lands, so a copy that
    // dies part-way leaves a zero-length file — which SQLite opens as a brand
    // new empty database rather than refusing. Written straight onto the
    // database that is exactly the empty-database outcome; written to a
    // staging file it is a discarded remnant.
    fsHooks.failOn = (op, target) => op === 'copyFileSync' && target.startsWith(dbPath)
    fsHooks.onFailedCopy = (dest) => writeFileSync(dest, '')

    expect(() => restoreSnapshotFile(dbPath, snapshotName)).toThrow('injected copyFileSync failure')

    expect(statSync(dbPath).size).toBeGreaterThan(0)
    expect(markerOf(dbPath)).toBe('live')
    expect(readdirSync(dir).sort()).toEqual(['birdbrain.db', 'db-snapshots'])
  })

  it('leaves the previous database in place when the staged copy cannot be renamed over it', () => {
    fsHooks.failOn = (op, target) => op === 'renameSync' && target === dbPath

    expect(() => restoreSnapshotFile(dbPath, snapshotName)).toThrow('injected renameSync failure')

    // The rename is the only step that replaces the database, and it either
    // happens or it does not: there is no half-renamed file.
    expect(markerOf(dbPath)).toBe('live')
    expect(existsSync(join(snapshotDirFor(dbPath), snapshotName))).toBe(true)
    expect(readdirSync(dir).sort()).toEqual(['birdbrain.db', 'db-snapshots'])
  })
})
