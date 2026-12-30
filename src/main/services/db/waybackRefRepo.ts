// Pinned Wayback Machine corroboration references (#wayback).
//
// Name mapping: this module reads and writes the SQLite table
// `capture_archive_refs` (index `idx_archive_refs_capture`), created in
// migration v21 under the domain's older "archive" name, and the unique index
// `idx_archive_refs_capture_snapshot` that v50 added. The table keeps that
// name — renaming it would be a migration for zero user value — so "archive"
// in a SQL string here means this Wayback table, not the .birdbrain case
// archive and not the `archived` soft-delete flag.

import { v4 as uuid } from 'uuid'
import type { CaseWaybackRef, WaybackRef, WaybackSnapshot } from '@shared/types'
import { getDb, type ImportCtx } from '@main/services/db/core'
import { importedRowCheck } from '@main/services/db/workingRowRepo'

// Pinning a snapshot again keeps the reference already stored. The conflict target is named so
// that a repeated `id` still throws.
const KEEP_STORED_REF = 'ON CONFLICT(capture_id, snapshot_url) DO NOTHING'

/** Pins a snapshot to a Capture. For one already pinned there, returns the stored reference. */
export function createWaybackRef(params: {
  captureId: string
  snapshot: WaybackSnapshot
  checkedAt: string
}): WaybackRef {
  const now = new Date().toISOString()
  const { snapshot } = params
  getDb()
    .prepare(
      `INSERT INTO capture_archive_refs
         (id, capture_id, snapshot_timestamp, snapshot_url, original_url, digest, status_code, mime_type, checked_at, pinned_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ${KEEP_STORED_REF}`
    )
    .run(
      uuid(),
      params.captureId,
      snapshot.timestamp,
      snapshot.snapshotUrl,
      snapshot.originalUrl,
      snapshot.digest ?? null,
      snapshot.statusCode ?? null,
      snapshot.mimeType ?? null,
      params.checkedAt,
      now
    )
  const row = getDb()
    .prepare('SELECT * FROM capture_archive_refs WHERE capture_id = ? AND snapshot_url = ?')
    .get(params.captureId, snapshot.snapshotUrl) as Record<string, unknown>
  return rowToWaybackRef(row)
}

export function listWaybackRefs(captureId: string): WaybackRef[] {
  const rows = getDb()
    .prepare(
      'SELECT * FROM capture_archive_refs WHERE capture_id = ? ORDER BY snapshot_timestamp DESC'
    )
    .all(captureId) as Array<Record<string, unknown>>
  return rows.map(rowToWaybackRef)
}

/**
 * Every pinned reference in a case, newest snapshot first, each carrying the
 * timestamp of the capture it hangs off. One read for surfaces that show pins
 * across captures — the export dialog and the export itself — rather than one
 * query per capture.
 */
export function listWaybackRefsForCase(caseId: string): CaseWaybackRef[] {
  const rows = getDb()
    .prepare(
      `SELECT ar.*, c.timestamp AS capture_timestamp
       FROM capture_archive_refs ar
       JOIN captures c ON c.id = ar.capture_id
       WHERE c.case_id = ?
       ORDER BY ar.snapshot_timestamp DESC`
    )
    .all(caseId) as Array<Record<string, unknown>>
  return rows.map((row) => ({
    ...rowToWaybackRef(row),
    captureTimestamp: row.capture_timestamp as string
  }))
}

export function deleteWaybackRef(id: string): boolean {
  const result = getDb().prepare('DELETE FROM capture_archive_refs WHERE id = ?').run(id)
  return result.changes > 0
}

/**
 * The CDX HTTP status, or nothing. `status_code` is declared INTEGER, but SQLite
 * affinity stores a non-numeric string as TEXT, so a row written by a path that
 * never validated it — a Case Archive import — can carry arbitrary text under a
 * column the rest of the app reads as a number. Dropped rather than surfaced: a
 * value that is not a number is not an HTTP status, and every consumer already
 * renders a reference that has none (the CDX row may legitimately omit it).
 */
function toStatusCode(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined
}

/**
 * `snapshot_timestamp` is unvalidated text too when it comes from a Case Archive import. (The
 * table editor does not offer this table.) It is passed through as stored: the column is NOT NULL
 * and the field is required, so there is no neutral value to put in its place, and another time
 * would misstate the record. A consumer must handle a value that does not parse as a date.
 */
function rowToWaybackRef(row: Record<string, unknown>): WaybackRef {
  return {
    id: row.id as string,
    captureId: row.capture_id as string,
    snapshotTimestamp: row.snapshot_timestamp as string,
    snapshotUrl: row.snapshot_url as string,
    originalUrl: row.original_url as string,
    digest: (row.digest as string) || undefined,
    statusCode: toStatusCode(row.status_code),
    mimeType: (row.mime_type as string) || undefined,
    checkedAt: row.checked_at as string,
    pinnedAt: row.pinned_at as string
  }
}

// --- Case-archive bulk ops (export/import of a .birdbrain package) ---

/**
 * The stored rows, except that a `status_code` which is not a number is exported as null. The
 * import keeps whatever an archive carried, so the column can hold unvalidated text, and a plain
 * copy would write that text into the next archive (#871). Every other column is as stored.
 */
export function collectWaybackRefsForCase(caseId: string): Record<string, unknown>[] {
  const rows = getDb()
    .prepare(
      `SELECT ar.* FROM capture_archive_refs ar
       JOIN captures c ON c.id = ar.capture_id
       WHERE c.case_id = ?`
    )
    .all(caseId) as Record<string, unknown>[]
  return rows.map((row) => ({ ...row, status_code: toStatusCode(row.status_code) ?? null }))
}

// Orders archived rows by `pinned_at`, by code unit rather than locale. A row without one compares
// equal here and is refused by its insert.
function byPinnedAt(a: Record<string, unknown>, b: Record<string, unknown>): number {
  const [first, second] = [a.pinned_at as string, b.pinned_at as string]
  if (first < second) return -1
  return first > second ? 1 : 0
}

/**
 * An earlier release could archive one snapshot of a Capture several times (#913). The earliest
 * pin is stored; of repeats pinned at one time, the first in the archive. A dropped row still
 * goes through the Case check and the insert, so a bad one refuses the archive.
 */
export function importWaybackRefRows(rows: Record<string, unknown>[], ctx: ImportCtx): void {
  const insert = getDb().prepare(
    `INSERT INTO capture_archive_refs (id, capture_id, snapshot_timestamp, snapshot_url, original_url, digest, status_code, mime_type, checked_at, pinned_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ${KEEP_STORED_REF}`
  )
  const inCase = importedRowCheck('captures', ctx, 'An archived Wayback reference')
  for (const ar of [...rows].sort(byPinnedAt)) {
    const captureId = ctx.mapId(ar.capture_id as string)
    inCase(captureId, 'Capture')
    insert.run(
      ctx.mapId(ar.id as string),
      captureId,
      ar.snapshot_timestamp ?? null,
      ar.snapshot_url ?? null,
      ar.original_url ?? null,
      ar.digest ?? null,
      ar.status_code ?? null,
      ar.mime_type ?? null,
      ar.checked_at ?? null,
      ar.pinned_at ?? null
    )
  }
}
