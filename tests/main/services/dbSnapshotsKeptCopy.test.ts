import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import Database from 'better-sqlite3'
import {
  SNAPSHOT_RETENTION,
  isIntactDatabase,
  listSnapshots,
  pruneSnapshots,
  resolveSnapshot,
  restoreSnapshotFile,
  restoreSnapshotFileAsync,
  snapshotDirFor
} from '@main/services/db/dbSnapshots'

// Known answers for the startup recovery of an unreadable database (#1739).
// The recovery keeps a copy of the unreadable file in the snapshot folder, so
// these pin what the snapshot module does with a file of that name beside its
// own snapshots: it never lists it, never restores it, and never prunes it.

// The name the recovery gives its copy, and the write-ahead log kept with it.
const KEPT_COPY = 'unreadable-database-2026-12-06T10-00-00-000Z.db'
const KEPT_BYTES = Buffer.from('not a database: what was left of birdbrain.db')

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

describe('a kept copy of an unreadable database in the snapshot folder', () => {
  let dir: string
  let dbPath: string
  let snapshotDir: string

  const snapshotName = (day: number): string =>
    `pre-migration-v${40 + day}-to-v47-2026-11-0${day}T00-00-00-000Z.db`

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'bb-kept-copy-'))
    dbPath = join(dir, 'birdbrain.db')
    snapshotDir = snapshotDirFor(dbPath)
    mkdirSync(snapshotDir, { recursive: true })
    writeFileSync(join(snapshotDir, KEPT_COPY), KEPT_BYTES)
    writeFileSync(join(snapshotDir, `${KEPT_COPY}-wal`), 'its write-ahead log')
  })

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true })
  })

  it('is never listed for restore', () => {
    writeDb(join(snapshotDir, snapshotName(1)), 'snapshot', 41)

    expect(listSnapshots(dbPath).map(({ fileName }) => fileName)).toEqual([snapshotName(1)])
    expect(resolveSnapshot(dbPath, KEPT_COPY)).toBeNull()
  })

  it('is refused by the restore, which leaves the database file as it was', async () => {
    writeFileSync(dbPath, '')

    expect(() => restoreSnapshotFile(dbPath, KEPT_COPY)).toThrow(/was not found/)
    // The startup window's restore (#2392) takes the same listing as its allowlist.
    await expect(restoreSnapshotFileAsync(dbPath, KEPT_COPY)).rejects.toThrow(/was not found/)
    expect(readFileSync(dbPath)).toHaveLength(0)
  })

  it('takes none of the snapshot slots and survives the prune', () => {
    for (let day = 1; day <= SNAPSHOT_RETENTION + 1; day++) {
      writeDb(join(snapshotDir, snapshotName(day)), `snapshot ${day}`, 40 + day)
    }

    pruneSnapshots(dbPath)

    expect(listSnapshots(dbPath)).toHaveLength(SNAPSHOT_RETENTION)
    expect(readFileSync(join(snapshotDir, KEPT_COPY))).toEqual(KEPT_BYTES)
    expect(readFileSync(join(snapshotDir, `${KEPT_COPY}-wal`), 'utf8')).toBe('its write-ahead log')
  })

  it('stays byte-identical through a restore of a snapshot beside it', () => {
    writeFileSync(dbPath, '')
    writeDb(join(snapshotDir, snapshotName(1)), 'snapshot', 41)

    restoreSnapshotFile(dbPath, snapshotName(1))

    expect(markerOf(dbPath)).toBe('snapshot')
    expect(readFileSync(join(snapshotDir, KEPT_COPY))).toEqual(KEPT_BYTES)
  })
})

describe('the startup check and the restore beside Capture files', () => {
  let dir: string
  let dbPath: string

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'bb-kept-captures-'))
    dbPath = join(dir, 'birdbrain.db')
  })

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true })
  })

  it('tells a missing file, a zero-byte file and a file that is not a database apart', () => {
    expect(isIntactDatabase(dbPath)).toBe(false)

    writeFileSync(dbPath, '')
    expect(isIntactDatabase(dbPath)).toBe(false)
    expect(readFileSync(dbPath)).toHaveLength(0)

    const notADatabase = Buffer.alloc(8192, 'x')
    writeFileSync(dbPath, notADatabase)
    expect(isIntactDatabase(dbPath)).toBe(false)
    expect(readFileSync(dbPath)).toEqual(notADatabase)
    expect(readdirSync(dir)).toEqual(['birdbrain.db'])
  })

  it('leaves every Capture file as it was', () => {
    const captureDir = join(dir, 'captures', 'case-1')
    mkdirSync(captureDir, { recursive: true })
    writeFileSync(join(captureDir, 'page.mhtml'), 'stored page')
    writeFileSync(join(captureDir, 'manifest.json'), '{"entries":[]}')
    const before = readdirSync(captureDir).map((name) => [
      name,
      readFileSync(join(captureDir, name), 'utf8')
    ])
    writeFileSync(dbPath, '')
    const snapshot = 'pre-migration-v41-to-v47-2026-11-01T00-00-00-000Z.db'
    mkdirSync(snapshotDirFor(dbPath), { recursive: true })
    writeDb(join(snapshotDirFor(dbPath), snapshot), 'snapshot', 41)

    expect(isIntactDatabase(dbPath)).toBe(false)
    restoreSnapshotFile(dbPath, snapshot)

    expect(
      readdirSync(captureDir).map((name) => [name, readFileSync(join(captureDir, name), 'utf8')])
    ).toEqual(before)
  })
})
