import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import Database from 'better-sqlite3'
import { mkdtempSync, rmSync } from 'fs'
import { join } from 'path'
import { tmpdir } from 'os'
import { closeDatabase, getDb, initDatabase, LATEST_SCHEMA_VERSION } from '@main/services/db/core'
import { createCase } from '@main/services/db/caseRepo'
import { insertCapture } from '@main/services/db/captureRepo'
import { listStoredSnapshots } from '@main/services/db/dbSnapshots'

// Migration 50: one pinned Wayback reference per snapshot of a Capture (#913). It deletes the
// repeats an earlier release stored, keeps the earliest pin, and adds the unique index.

const INDEX = 'idx_archive_refs_capture_snapshot'
const SNAPSHOT_URL = 'https://web.archive.org/web/20250101000000/https://example.com/'
const OTHER_URL = 'https://web.archive.org/web/20250202000000/https://example.com/'

interface StoredRef {
  id: string
  capture_id: string
  snapshot_timestamp: string
  snapshot_url: string
  original_url: string
  digest: string | null
  status_code: number | null
  mime_type: string | null
  checked_at: string
  pinned_at: string
}

const storedRefs = (db: Database.Database): unknown[] =>
  db.prepare('SELECT rowid, * FROM capture_archive_refs ORDER BY rowid').all()

const allTables = (): Record<string, unknown[]> =>
  Object.fromEntries(
    (
      getDb()
        .prepare(
          `SELECT name FROM sqlite_master
            WHERE type = 'table' AND sql NOT LIKE '%VIRTUAL%' AND name <> 'capture_archive_refs'`
        )
        .pluck()
        .all() as string[]
    ).map((name) => [name, getDb().prepare(`SELECT * FROM "${name}"`).all()])
  )

const version = (): unknown => getDb().pragma('user_version', { simple: true })

const indexes = (): unknown[] =>
  getDb()
    .prepare(
      `SELECT name, "unique" FROM pragma_index_list('capture_archive_refs')
        WHERE origin = 'c' ORDER BY name`
    )
    .all()

const indexColumns = (): unknown[] =>
  getDb().prepare('SELECT name FROM pragma_index_info(?) ORDER BY seqno').pluck().all(INDEX)

describe('migration v50 (one pinned reference per snapshot of a Capture)', () => {
  let root: string
  let dbPath: string
  let captureId: string
  let otherCaptureId: string

  const ref = (id: string, pinnedAt: string, extra: Partial<StoredRef> = {}): StoredRef => ({
    id,
    capture_id: captureId,
    snapshot_timestamp: '2025-01-01T00:00:00.000Z',
    snapshot_url: SNAPSHOT_URL,
    original_url: 'https://example.com/',
    digest: `digest-${id}`,
    status_code: 200,
    mime_type: 'text/html',
    checked_at: `checked-${id}`,
    pinned_at: pinnedAt,
    ...extra
  })

  const insertRefs = (refs: StoredRef[]): void => {
    const insert = getDb().prepare(
      `INSERT INTO capture_archive_refs
         (id, capture_id, snapshot_timestamp, snapshot_url, original_url, digest, status_code,
          mime_type, checked_at, pinned_at)
       VALUES (@id, @capture_id, @snapshot_timestamp, @snapshot_url, @original_url, @digest,
          @status_code, @mime_type, @checked_at, @pinned_at)`
    )
    for (const row of refs) insert.run(row)
  }

  // The database as the release before this one left it: version 49, without the unique index.
  const backTo49 = (): void => {
    getDb().exec(`DROP INDEX IF EXISTS ${INDEX}`)
    getDb().pragma('user_version = 49')
  }

  const makeCapture = (title: string): string =>
    insertCapture({
      caseId: createCase({ name: title }).id,
      url: 'https://example.com/',
      title,
      hash: 'a'.repeat(64),
      timestamp: '2026-01-01T00:00:00.000Z'
    }).id

  beforeEach(async () => {
    root = mkdtempSync(join(tmpdir(), 'bb-migration-50-'))
    dbPath = join(root, 'birdbrain.db')
    await initDatabase(dbPath)
    captureId = makeCapture('Harbor')
    otherCaptureId = makeCapture('Quay')
    backTo49()
  })

  afterEach(() => {
    closeDatabase()
    rmSync(root, { recursive: true, force: true })
  })

  it('keeps the earliest of a repeated pin, and every other row, as stored', async () => {
    const early = ref('early', '2026-02-01T00:00:00.000Z', { status_code: null })
    // The same URL on another Capture, pinned later than every row of the repeated pair.
    const elsewhere = ref('elsewhere', '2026-05-01T00:00:00.000Z', { capture_id: otherCaptureId })
    // Another URL on the same Capture, pinned at the time of a deleted row.
    const otherUrl = ref('other-url', '2026-03-01T00:00:00.000Z', { snapshot_url: OTHER_URL })
    // The other Capture's own repeated pair, a millisecond apart.
    const elsewhereOther = ref('elsewhere-other', '2026-01-01T00:00:00.000Z', {
      capture_id: otherCaptureId,
      snapshot_url: OTHER_URL,
      digest: null,
      mime_type: null
    })
    insertRefs([
      ref('late', '2026-03-01T00:00:00.000Z'),
      early,
      ref('latest', '2026-04-01T00:00:00.000Z'),
      elsewhere,
      otherUrl,
      { ...elsewhereOther, id: 'elsewhere-late', pinned_at: '2026-01-01T00:00:00.001Z' },
      elsewhereOther
    ])
    const refsBefore = storedRefs(getDb())
    expect(refsBefore).toHaveLength(7)
    const tablesBefore = allTables()
    closeDatabase()

    await initDatabase(dbPath)

    expect(version()).toBe(LATEST_SCHEMA_VERSION)
    expect(storedRefs(getDb())).toEqual([
      { rowid: 2, ...early },
      { rowid: 4, ...elsewhere },
      { rowid: 5, ...otherUrl },
      { rowid: 7, ...elsewhereOther }
    ])
    expect(allTables()).toEqual(tablesBefore)
    expect(indexes()).toEqual([
      { name: 'idx_archive_refs_capture', unique: 0 },
      { name: INDEX, unique: 1 }
    ])
    expect(indexColumns()).toEqual(['capture_id', 'snapshot_url'])
    expect(() => insertRefs([ref('again', '2026-06-01T00:00:00.000Z')])).toThrow(/UNIQUE/)

    // The copy taken before the migration still holds the deleted rows.
    const [copy] = listStoredSnapshots(dbPath)
    const raw = new Database(copy.path, { readonly: true })
    try {
      expect(raw.pragma('user_version', { simple: true })).toBe(49)
      expect(storedRefs(raw)).toEqual(refsBefore)
    } finally {
      raw.close()
    }
  })

  it('keeps the row inserted first when repeats have one pinned_at', async () => {
    const at = '2026-02-01T00:00:00.000Z'
    // Ids in descending order, so an order by id would keep another row.
    insertRefs([ref('c', at), ref('b', at), ref('a', at)])
    closeDatabase()

    await initDatabase(dbPath)

    expect(storedRefs(getDb())).toEqual([{ rowid: 1, ...ref('c', at) }])
  })

  it('reruns over a database that already has the index, and changes no row', async () => {
    insertRefs([
      ref('kept', '2026-02-01T00:00:00.000Z'),
      ref('other-url', '2026-03-01T00:00:00.000Z', { snapshot_url: OTHER_URL })
    ])
    closeDatabase()
    await initDatabase(dbPath)
    const before = storedRefs(getDb())
    const indexesBefore = indexes()
    expect(before).toHaveLength(2)
    expect(indexesBefore).toHaveLength(2)
    getDb().pragma('user_version = 49')
    closeDatabase()

    await initDatabase(dbPath)

    expect(version()).toBe(LATEST_SCHEMA_VERSION)
    expect(storedRefs(getDb())).toEqual(before)
    expect(indexes()).toEqual(indexesBefore)
  })

  // A table holds the index's name, so the create fails after the delete ran.
  it('leaves the database at v49 with every row when a step fails', async () => {
    insertRefs([ref('late', '2026-03-01T00:00:00.000Z'), ref('early', '2026-02-01T00:00:00.000Z')])
    getDb().exec(`CREATE TABLE ${INDEX} (taken INTEGER)`)
    const before = storedRefs(getDb())
    expect(before).toHaveLength(2)
    closeDatabase()

    await expect(initDatabase(dbPath)).rejects.toThrow(new RegExp(INDEX))

    closeDatabase()
    const raw = new Database(dbPath, { readonly: true })
    try {
      expect(raw.pragma('user_version', { simple: true })).toBe(49)
      expect(storedRefs(raw)).toEqual(before)
    } finally {
      raw.close()
    }
  })
})
