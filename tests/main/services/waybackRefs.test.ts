import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { mkdtempSync, rmSync } from 'fs'
import { join } from 'path'
import { tmpdir } from 'os'
import { initDatabase, closeDatabase, getDb, type ImportCtx } from '@main/services/db/core'
import { createCase } from '@main/services/db/caseRepo'
import { insertCapture } from '@main/services/db/captureRepo'
import {
  createWaybackRef,
  listWaybackRefs,
  listWaybackRefsForCase,
  deleteWaybackRef,
  collectWaybackRefsForCase,
  importWaybackRefRows
} from '@main/services/db/waybackRefRepo'
import type { WaybackSnapshot } from '@shared/types'

let dir = ''

const snapshot: WaybackSnapshot = {
  timestamp: '2020-01-15T12:00:00.000Z',
  snapshotUrl: 'https://web.archive.org/web/20200115120000/https://example.com/',
  originalUrl: 'https://example.com/',
  statusCode: 200,
  mimeType: 'text/html',
  digest: 'ABC'
}

function makeCapture(caseId: string, timestamp = '2020-01-15T12:00:00.000Z') {
  return insertCapture({
    caseId,
    url: 'https://example.com/',
    title: 'Example',
    hash: 'deadbeef',
    timestamp,
    format: 'mhtml'
  })
}

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), 'bb-archive-'))
  await initDatabase(join(dir, 'test.db'))
})

afterEach(() => {
  closeDatabase()
  rmSync(dir, { recursive: true, force: true })
})

describe('archive refs CRUD', () => {
  it('creates and lists a pinned ref for a capture', () => {
    const c = createCase({ name: 'Case' })
    const cap = makeCapture(c.id)
    const ref = createWaybackRef({
      captureId: cap.id,
      snapshot,
      checkedAt: '2026-06-30T00:00:00.000Z'
    })
    expect(ref.id).toBeTruthy()
    expect(ref.snapshotUrl).toBe(snapshot.snapshotUrl)
    expect(ref.pinnedAt).toMatch(/^\d{4}-/)

    const refs = listWaybackRefs(cap.id)
    expect(refs).toHaveLength(1)
    expect(refs[0].snapshotTimestamp).toBe('2020-01-15T12:00:00.000Z')
    expect(refs[0].statusCode).toBe(200)
  })

  it('deletes a ref by id', () => {
    const c = createCase({ name: 'Case' })
    const cap = makeCapture(c.id)
    const ref = createWaybackRef({
      captureId: cap.id,
      snapshot,
      checkedAt: '2026-06-30T00:00:00.000Z'
    })
    expect(deleteWaybackRef(ref.id)).toBe(true)
    expect(listWaybackRefs(cap.id)).toHaveLength(0)
    expect(deleteWaybackRef(ref.id)).toBe(false)
  })

  it('cascade-deletes refs when the capture is deleted', () => {
    const c = createCase({ name: 'Case' })
    const cap = makeCapture(c.id)
    createWaybackRef({ captureId: cap.id, snapshot, checkedAt: '2026-06-30T00:00:00.000Z' })
    // initDatabase sets `foreign_keys = ON`, so deleting the capture cascades.
    getDb().prepare('DELETE FROM captures WHERE id = ?').run(cap.id)
    expect(listWaybackRefs(cap.id)).toHaveLength(0)
  })
})

describe('one reference per snapshot of a Capture (#913)', () => {
  const AT = '2026-06-30T00:00:00.000Z'
  const LATER = '2026-07-01T00:00:00.000Z'
  const other: WaybackSnapshot = {
    ...snapshot,
    timestamp: '2021-02-01T00:00:00.000Z',
    snapshotUrl: 'https://web.archive.org/web/20210201000000/https://example.com/'
  }
  const importCtx = (newCaseId: string): ImportCtx => ({
    newCaseId,
    mapId: (id) => id,
    mapTag: (id) => id,
    getText: () => ''
  })
  const archivedRow = (id: string, captureId: string, extra: Record<string, unknown> = {}) => ({
    id,
    capture_id: captureId,
    snapshot_timestamp: snapshot.timestamp,
    snapshot_url: snapshot.snapshotUrl,
    original_url: snapshot.originalUrl,
    digest: `digest-${id}`,
    status_code: 200,
    mime_type: 'text/html',
    checked_at: `checked-${id}`,
    pinned_at: AT,
    ...extra
  })
  const stored = () => getDb().prepare('SELECT * FROM capture_archive_refs ORDER BY rowid').all()

  it('keeps one row when a snapshot is pinned twice, and returns the first reference', () => {
    const cap = makeCapture(createCase({ name: 'Case' }).id)
    const first = createWaybackRef({ captureId: cap.id, snapshot, checkedAt: AT })
    // Back-dated, so a second pin that restamped the row would show.
    getDb().prepare('UPDATE capture_archive_refs SET pinned_at = ?').run(AT)
    const before = stored()

    const second = createWaybackRef({
      captureId: cap.id,
      snapshot: { ...snapshot, digest: 'OTHER', statusCode: 301 },
      checkedAt: LATER
    })

    expect(second).toEqual({ ...first, pinnedAt: AT })
    expect(stored()).toEqual(before)
    expect(before).toHaveLength(1)
  })

  it('keeps one snapshot on two Captures, and two snapshots on one Capture, apart', () => {
    const c = createCase({ name: 'Case' })
    const cap = makeCapture(c.id)
    const second = makeCapture(c.id)
    const refs = [
      createWaybackRef({ captureId: cap.id, snapshot, checkedAt: AT }),
      createWaybackRef({ captureId: second.id, snapshot, checkedAt: AT }),
      createWaybackRef({ captureId: cap.id, snapshot: other, checkedAt: AT })
    ]

    expect(new Set(refs.map(({ id }) => id)).size).toBe(3)
    expect(refs.map(({ captureId, snapshotUrl }) => [captureId, snapshotUrl])).toEqual([
      [cap.id, snapshot.snapshotUrl],
      [second.id, snapshot.snapshotUrl],
      [cap.id, other.snapshotUrl]
    ])
    expect(stored()).toHaveLength(3)
  })

  it('still refuses a pin with a required value missing', () => {
    const cap = makeCapture(createCase({ name: 'Case' }).id)
    createWaybackRef({ captureId: cap.id, snapshot, checkedAt: AT })
    expect(() =>
      createWaybackRef({
        captureId: cap.id,
        snapshot,
        checkedAt: null as unknown as string
      })
    ).toThrow(/NOT NULL/)
  })

  it.each([
    ['the later pin first', ['late', 'early']],
    ['the earlier pin first', ['early', 'late']]
  ])('imports the earliest of a repeated reference, %s', (_, order) => {
    const c = createCase({ name: 'Imported' })
    const cap = makeCapture(c.id)
    const rows: Record<string, Record<string, unknown>> = {
      early: archivedRow('early', cap.id, { pinned_at: AT }),
      late: archivedRow('late', cap.id, { pinned_at: LATER })
    }

    importWaybackRefRows(
      order.map((id) => rows[id]),
      importCtx(c.id)
    )

    expect(stored()).toEqual([rows.early])
  })

  it('imports the first archived row when repeats have one pinned_at', () => {
    const c = createCase({ name: 'Imported' })
    const cap = makeCapture(c.id)
    const rows = ['b', 'a', 'c'].map((id) => archivedRow(id, cap.id))

    importWaybackRefRows(rows, importCtx(c.id))

    expect(stored()).toEqual([rows[0]])
  })

  it('refuses a row that names a Capture of another Case, though a repeat of it is held', () => {
    const elsewhere = makeCapture(createCase({ name: 'Elsewhere' }).id)
    createWaybackRef({ captureId: elsewhere.id, snapshot, checkedAt: AT })
    const c = createCase({ name: 'Imported' })
    const cap = makeCapture(c.id)

    expect(() =>
      importWaybackRefRows(
        [archivedRow('own', cap.id), archivedRow('foreign', elsewhere.id, { pinned_at: LATER })],
        importCtx(c.id)
      )
    ).toThrow(`names Capture ${elsewhere.id}, which the archive does not carry`)
  })

  it('still refuses a repeated id that names another snapshot', () => {
    const c = createCase({ name: 'Imported' })
    const cap = makeCapture(c.id)
    expect(() =>
      importWaybackRefRows(
        [archivedRow('one', cap.id), archivedRow('one', cap.id, { snapshot_url: 'https://other' })],
        importCtx(c.id)
      )
    ).toThrow(/UNIQUE constraint failed: capture_archive_refs\.id/)
  })

  it.each(['pinned_at', 'snapshot_url', 'checked_at'])(
    'still refuses a repeated row whose %s is missing',
    (column) => {
      const c = createCase({ name: 'Imported' })
      const cap = makeCapture(c.id)
      const broken: Record<string, unknown> = archivedRow('broken', cap.id)
      delete broken[column]
      for (const rows of [
        [archivedRow('kept', cap.id), broken],
        [broken, archivedRow('kept', cap.id)]
      ]) {
        getDb().prepare('DELETE FROM capture_archive_refs').run()
        expect(() => importWaybackRefRows(rows, importCtx(c.id))).toThrow(
          `NOT NULL constraint failed: capture_archive_refs.${column}`
        )
      }
    }
  )
})

describe('case-wide pinned refs', () => {
  it('reads every pin in a case with the capture time it corroborates', () => {
    const target = createCase({ name: 'Case' })
    const other = createCase({ name: 'Other case' })
    const first = makeCapture(target.id, '2020-01-15T12:00:00.000Z')
    const second = makeCapture(target.id, '2021-03-01T09:00:00.000Z')
    const elsewhere = makeCapture(other.id)

    createWaybackRef({ captureId: first.id, snapshot, checkedAt: '2026-06-30T00:00:00.000Z' })
    createWaybackRef({
      captureId: second.id,
      snapshot: {
        ...snapshot,
        timestamp: '2021-02-01T00:00:00.000Z',
        snapshotUrl: 'https://web.archive.org/web/20210201000000/https://example.com/'
      },
      checkedAt: '2026-06-30T00:00:00.000Z'
    })
    createWaybackRef({ captureId: elsewhere.id, snapshot, checkedAt: '2026-06-30T00:00:00.000Z' })

    const refs = listWaybackRefsForCase(target.id)

    // Newest snapshot first, scoped to the case, each carrying its capture time.
    expect(refs.map((ref) => ref.snapshotTimestamp)).toEqual([
      '2021-02-01T00:00:00.000Z',
      '2020-01-15T12:00:00.000Z'
    ])
    expect(refs.map((ref) => ref.captureTimestamp)).toEqual([
      '2021-03-01T09:00:00.000Z',
      '2020-01-15T12:00:00.000Z'
    ])
    expect(refs.every((ref) => ref.captureId !== elsewhere.id)).toBe(true)
  })

  it('returns nothing for a case with no pins', () => {
    const c = createCase({ name: 'Unpinned' })
    makeCapture(c.id)
    expect(listWaybackRefsForCase(c.id)).toEqual([])
  })
})

/**
 * `status_code` is declared INTEGER, but SQLite affinity leaves a non-numeric
 * string as TEXT, and `importWaybackRefRows` binds whatever `data.json` carried —
 * a `.birdbrain` archive is parsed with a bare cast and validated by no schema.
 * The column is therefore an untrusted channel, and this repo is the boundary
 * that has to make the declared `statusCode?: number` true for everything
 * downstream of it, the report included.
 */
describe('untrusted status_code and snapshot_timestamp', () => {
  const HOSTILE = '"><script>alert(1)</script>'

  // The import of the Case the Capture is in: one naming a Capture of another Case is refused.
  const importCtx = (newCaseId: string): ImportCtx => ({
    newCaseId,
    mapId: (id) => id,
    mapTag: (id) => id,
    getText: () => ''
  })

  function importRef(
    caseId: string,
    captureId: string,
    statusCode: unknown,
    snapshotTimestamp = snapshot.timestamp
  ) {
    importWaybackRefRows(
      [
        {
          id: 'imported-ref',
          capture_id: captureId,
          snapshot_timestamp: snapshotTimestamp,
          snapshot_url: snapshot.snapshotUrl,
          original_url: snapshot.originalUrl,
          digest: null,
          status_code: statusCode,
          mime_type: 'text/html',
          checked_at: '2026-06-30T00:00:00.000Z',
          pinned_at: '2026-06-30T00:00:00.000Z'
        }
      ],
      importCtx(caseId)
    )
  }

  it('drops a non-numeric status_code instead of handing it on as a number', () => {
    const c = createCase({ name: 'Imported' })
    const cap = makeCapture(c.id)
    importRef(c.id, cap.id, HOSTILE)

    // Kept deliberately, against CodeRabbit's suggestion to drop it as an
    // internal detail. The coercion only earns its place if INTEGER affinity
    // really does store the markup verbatim, so this is the known answer the
    // rest of the case rests on: without it, an import-side normalisation
    // added later would leave this test green with toStatusCode never run.
    const stored = getDb()
      .prepare('SELECT status_code AS code, typeof(status_code) AS ty FROM capture_archive_refs')
      .get() as { code: unknown; ty: string }
    expect(stored.ty).toBe('text')
    expect(stored.code).toBe(HOSTILE)

    expect(listWaybackRefs(cap.id)[0].statusCode).toBeUndefined()
    expect(listWaybackRefsForCase(c.id)[0].statusCode).toBeUndefined()
  })

  it('keeps a genuine status_code', () => {
    const c = createCase({ name: 'Imported' })
    const cap = makeCapture(c.id)
    importRef(c.id, cap.id, 404)

    expect(listWaybackRefs(cap.id)[0].statusCode).toBe(404)
  })

  // The Case Archive export copies these rows, so the stored text must not reach the next archive
  // (#871). Every other key, and the key order that data.json is written in, is the table's own.
  it.each([
    ['text', HOSTILE, null],
    ['a number', 404, 404],
    ['nothing', null, null]
  ])('exports a status_code stored as %s as a number or null', (_, stored, exported) => {
    const c = createCase({ name: 'Imported' })
    const cap = makeCapture(c.id)
    importRef(c.id, cap.id, stored)
    const row = getDb().prepare('SELECT * FROM capture_archive_refs').get() as Record<
      string,
      unknown
    >
    expect(row.status_code).toBe(stored)

    const collected = collectWaybackRefsForCase(c.id)
    const columns = getDb().pragma('table_info(capture_archive_refs)') as Array<{ name: string }>

    expect(collected).toEqual([{ ...row, status_code: exported }])
    expect(Object.keys(collected[0])).toEqual(columns.map(({ name }) => name))
  })

  // Unlike status_code, the timestamp is required and has no neutral value to fall back to, so
  // the stored text reaches the consumer, which has to show it as unreadable (#870).
  it.each(['not-a-date', ''])('hands on the snapshot_timestamp "%s" as stored', (text) => {
    const c = createCase({ name: 'Imported' })
    const cap = makeCapture(c.id)
    importRef(c.id, cap.id, 200, text)

    expect(getDb().prepare('SELECT snapshot_timestamp FROM capture_archive_refs').all()).toEqual([
      { snapshot_timestamp: text }
    ])
    expect(listWaybackRefs(cap.id).map((ref) => ref.snapshotTimestamp)).toEqual([text])
    expect(listWaybackRefsForCase(c.id).map((ref) => ref.snapshotTimestamp)).toEqual([text])
  })
})
