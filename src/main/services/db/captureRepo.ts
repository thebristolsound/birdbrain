import { v4 as uuid } from 'uuid'
import type { z } from 'zod'
import type {
  BoundTlsAbsence,
  Capture,
  CaptureFormat,
  CaptureMethod,
  ConsentSuppression,
  HashVerification,
  TrustedTime,
  TlsCertChainResult
} from '@shared/types'
import { BOUND_TLS_ABSENCES } from '@shared/types'
import {
  BoundTlsSchema,
  CaptureInventorySchema,
  ScrollToLoadRecordSchema,
  TlsCertChainResultSchema
} from '@shared/schemas'
import type { BoundTls, CaptureInventory, ScrollToLoadRecord } from '@shared/schemas'
import { getDb, type ImportCtx } from '@main/services/db/core'
import { toFtsMatchQuery } from '@main/services/db/ftsQuery'
import {
  deleteExhibit,
  backfillExhibitsForCaptures,
  insertExhibitForCapture,
  rerootPath,
  type ExhibitAuthor
} from '@main/services/db/exhibitRepo'
import {
  exhibitCitationResolver,
  type ExhibitCitationResolver
} from '@main/services/db/caseMemberRepo'
import { settleRowsOnDeletedCapture } from '@main/services/sharing/workingRows'
import { importedRowCheck } from '@main/services/db/workingRowRepo'

// The list and single reads join the Capture's Exhibit row so the screens can
// cite it (#1510). A Capture's Exhibit id IS its capture id, so the join is by
// equality; LEFT, because a row the backfill has not reached yet still lists.
const CAPTURE_WITH_EXHIBIT_SQL = `
  SELECT c.*, e.exhibit_number, e.member_code, e.author_installation_id
    FROM captures c
    LEFT JOIN exhibits e ON e.id = c.id`

export function listCaptures(caseId: string): Capture[] {
  const rows = getDb()
    .prepare(`${CAPTURE_WITH_EXHIBIT_SQL} WHERE c.case_id = ? ORDER BY c.timestamp DESC`)
    .all(caseId) as Array<Record<string, unknown>>
  const cite = exhibitCitationResolver(caseId, 'app')
  return rows.map((row) => withCitation(rowToCapture(row), row, cite))
}

export function getCapture(id: string): Capture | undefined {
  const row = getDb().prepare(`${CAPTURE_WITH_EXHIBIT_SQL} WHERE c.id = ?`).get(id) as
    Record<string, unknown> | undefined
  if (!row) return undefined
  return withCitation(rowToCapture(row), row, exhibitCitationResolver(row.case_id as string, 'app'))
}

function withCitation(
  capture: Capture,
  row: Record<string, unknown>,
  cite: ExhibitCitationResolver
): Capture {
  const exhibitNumber = row.exhibit_number as number | null | undefined
  if (exhibitNumber === null || exhibitNumber === undefined) return capture
  return {
    ...capture,
    exhibitNumber,
    exhibitCitation: cite({
      exhibitNumber,
      memberCode: (row.member_code as string | null) ?? null,
      authorInstallationId: (row.author_installation_id as string | null) ?? null
    })
  }
}

// One bound variable per id, so an unbounded IN list throws past SQLite's
// variable limit (32766 in the better-sqlite3 build); the deletion
// reconciliation scan passes one id per distinct deletion in a case's manifest (#692).
const CAPTURE_ID_CHUNK = 500

// A batch snapshot (#394). Unordered and deduplicated: callers map rows back
// to their own id list. Ids with no row are simply absent, and no case filter
// is applied — the caller decides whether a foreign-case row is a fault.
export function getCapturesByIds(ids: string[]): Capture[] {
  // Deduplicated here because a repeated id in two chunks would return its row twice.
  const unique = [...new Set(ids)]
  const rows: Array<Record<string, unknown>> = []
  for (let start = 0; start < unique.length; start += CAPTURE_ID_CHUNK) {
    const chunk = unique.slice(start, start + CAPTURE_ID_CHUNK)
    const placeholders = chunk.map(() => '?').join(', ')
    const chunkRows = getDb()
      .prepare(`SELECT * FROM captures WHERE id IN (${placeholders})`)
      .all(...chunk) as Array<Record<string, unknown>>
    rows.push(...chunkRows)
  }
  return rows.map(rowToCapture)
}

// URL-resolution candidates for the extension attach routes (#392). Canonical
// matching is a JS rule (@shared/urlCanonicalize), so the rows come out raw
// and the resolution happens in the caller.
export function listCaptureUrlCandidates(
  caseId: string
): Array<{ id: string; url: string; title: string; timestamp: string }> {
  return getDb()
    .prepare('SELECT id, url, title, timestamp FROM captures WHERE case_id = ?')
    .all(caseId) as Array<{ id: string; url: string; title: string; timestamp: string }>
}

export interface InsertCaptureParams {
  caseId: string
  url: string
  title: string
  hash: string
  timestamp: string
  htmlPath?: string
  screenshotPath?: string
  headers?: string
  textContent?: string
  // Whether the page had text to read, '' included (#2164). Absent when the writer cannot say.
  textRead?: boolean
  format?: 'html' | 'mhtml'
  mhtmlPath?: string
  screenshotHash?: string
  textHash?: string
  // JSON-serialized corroboration-only TLS cert chain (#123).
  tlsCertChain?: string
  sizeBytes?: number
  manifestIndex?: number
  prevHash?: string
  entryHash?: string
  toolVersion?: string
  extensionVersion?: string
  browserVersion?: string
  userAgent?: string
  httpStatus?: number
  operatorId?: string
  operatorName?: string
  method?: CaptureMethod
  supersedesCaptureId?: string
  duplicateOfCaptureId?: string
  // A link Capture's source (ADR-0040), all three or none.
  linkedFromCaptureId?: string
  linkedFromContentHash?: string
  linkHref?: string
  // The Persona the signed entry names (ADR-0030), the label as passed at ingest.
  personaId?: string
  personaLabel?: string
  consentSuppression?: ConsentSuppression
  // Mirrors of the signed entry's capture engine fields: the objects as JSON,
  // the hash and the absence reason as text.
  inventory?: CaptureInventory
  scrollToLoad?: ScrollToLoadRecord
  transactionRecordHash?: string
  boundTls?: BoundTls
  boundTlsAbsent?: BoundTlsAbsence
  pdfHash?: string
  // The Exhibit Number the capture entry carries (X46), so the row and the
  // entry state one number. Not a `captures` column: it lands on `exhibits`.
  exhibitNumber?: number
  // Another member's Capture, received by sync (#1811). Absent means this installation's.
  author?: ExhibitAuthor
  // The Exhibit row's `committed_at`. Defaults to now; a received Capture passes its page
  // timestamp, because no entry carries the author's ingest time.
  committedAt?: string
}

// The single declaration of the captures row shape: every column in schema
// order, with the DDL default where the DDL declares one. Drift-tested against
// PRAGMA table_info; feeds insertCapture and the archive bulk import.
export const CAPTURE_COLUMNS: ReadonlyArray<{ column: string; default: unknown }> = [
  { column: 'id', default: null },
  { column: 'case_id', default: null },
  { column: 'url', default: null },
  { column: 'title', default: null },
  { column: 'html_path', default: null },
  { column: 'screenshot_path', default: null },
  { column: 'hash', default: null },
  { column: 'timestamp', default: null },
  { column: 'headers', default: null },
  { column: 'created_at', default: null },
  { column: 'format', default: 'html' },
  { column: 'mhtml_path', default: null },
  { column: 'size_bytes', default: null },
  { column: 'manifest_index', default: null },
  { column: 'prev_hash', default: null },
  { column: 'entry_hash', default: null },
  { column: 'tool_version', default: null },
  { column: 'extension_version', default: null },
  { column: 'browser_version', default: null },
  { column: 'user_agent', default: null },
  { column: 'http_status', default: null },
  { column: 'operator_id', default: null },
  { column: 'operator_name', default: null },
  { column: 'last_verified_at', default: null },
  { column: 'last_verified_hash', default: null },
  { column: 'last_verified_status', default: null },
  { column: 'trusted_time_status', default: null },
  { column: 'screenshot_hash', default: null },
  { column: 'text_hash', default: null },
  { column: 'tls_cert_chain', default: null },
  { column: 'method', default: 'extension' },
  { column: 'supersedes_capture_id', default: null },
  { column: 'consent_suppression', default: null },
  { column: 'duplicate_of_capture_id', default: null },
  { column: 'transaction_record_hash', default: null },
  { column: 'pdf_hash', default: null },
  { column: 'inventory', default: null },
  { column: 'scroll_to_load', default: null },
  { column: 'bound_tls', default: null },
  { column: 'bound_tls_absent', default: null },
  { column: 'linked_from_capture_id', default: null },
  { column: 'linked_from_content_hash', default: null },
  { column: 'link_href', default: null },
  { column: 'persona_id', default: null },
  { column: 'persona_label', default: null },
  { column: 'text_read', default: null }
]

const ARTIFACT_PATH_COLUMNS = new Set(['html_path', 'screenshot_path', 'mhtml_path'])

// The exporting installation's saved verification result. An archive still
// carries it, but the import writes null: a result is what verification on
// this installation found, so an imported Capture starts unverified (#1523).
const VERIFICATION_RESULT_COLUMNS = new Set([
  'last_verified_at',
  'last_verified_hash',
  'last_verified_status'
])

const CAPTURE_INSERT_SQL = `INSERT INTO captures (${CAPTURE_COLUMNS.map((c) => c.column).join(
  ', '
)}) VALUES (${CAPTURE_COLUMNS.map(() => '?').join(', ')})`

export const insertCapture = function (params: InsertCaptureParams & { id?: string }): Capture {
  const id = params.id || uuid()
  const now = new Date().toISOString()
  const d = getDb()

  const row: Record<string, unknown> = {
    id,
    case_id: params.caseId,
    url: params.url,
    title: params.title,
    html_path: params.htmlPath ?? null,
    screenshot_path: params.screenshotPath ?? null,
    hash: params.hash,
    timestamp: params.timestamp,
    headers: params.headers ?? null,
    created_at: now,
    format: params.format ?? null,
    mhtml_path: params.mhtmlPath ?? null,
    size_bytes: params.sizeBytes ?? null,
    manifest_index: params.manifestIndex ?? null,
    prev_hash: params.prevHash ?? null,
    entry_hash: params.entryHash ?? null,
    tool_version: params.toolVersion ?? null,
    extension_version: params.extensionVersion ?? null,
    browser_version: params.browserVersion ?? null,
    user_agent: params.userAgent ?? null,
    http_status: params.httpStatus ?? null,
    operator_id: params.operatorId ?? null,
    operator_name: params.operatorName ?? null,
    last_verified_at: null,
    last_verified_hash: null,
    last_verified_status: null,
    trusted_time_status: null,
    screenshot_hash: params.screenshotHash ?? null,
    text_hash: params.textHash ?? null,
    text_read: params.textRead === undefined ? null : params.textRead ? 1 : 0,
    tls_cert_chain: params.tlsCertChain ?? null,
    method: params.method ?? null,
    supersedes_capture_id: params.supersedesCaptureId ?? null,
    consent_suppression: params.consentSuppression ?? null,
    duplicate_of_capture_id: params.duplicateOfCaptureId ?? null,
    linked_from_capture_id: params.linkedFromCaptureId ?? null,
    linked_from_content_hash: params.linkedFromContentHash ?? null,
    link_href: params.linkHref ?? null,
    persona_id: params.personaId ?? null,
    persona_label: params.personaLabel ?? null,
    inventory: params.inventory !== undefined ? JSON.stringify(params.inventory) : null,
    scroll_to_load: params.scrollToLoad !== undefined ? JSON.stringify(params.scrollToLoad) : null,
    transaction_record_hash: params.transactionRecordHash ?? null,
    pdf_hash: params.pdfHash ?? null,
    bound_tls: params.boundTls !== undefined ? JSON.stringify(params.boundTls) : null,
    bound_tls_absent: params.boundTlsAbsent ?? null
  }

  const run = d.transaction(() => {
    d.prepare(CAPTURE_INSERT_SQL).run(
      ...CAPTURE_COLUMNS.map((c) => row[c.column] ?? c.default ?? null)
    )

    // Every capture gets a capture_texts row; triggers keep captures_fts in sync
    d.prepare(
      'INSERT INTO capture_texts (capture_id, title, url, content) VALUES (?, ?, ?, ?)'
    ).run(id, params.title ?? '', params.url ?? '', params.textContent ?? '')

    // ...and its Exhibit row, in the SAME transaction (ADR-0023). A Capture is
    // one kind of Exhibit and its Exhibit id IS its capture id, so this is not
    // a second record of the capture: it is the identity and numbering row
    // every kind shares, and Exhibit Numbers are assigned at ingest for
    // Captures (X18). Writing it here rather than at each call site is what
    // keeps `exhibit_tags`, whose rows must name a held Exhibit, usable for a
    // capture the moment it lands.
    insertExhibitForCapture({
      id,
      caseId: params.caseId,
      title: params.title,
      url: params.url,
      hash: params.hash,
      path: params.mhtmlPath ?? params.htmlPath ?? null,
      sizeBytes: params.sizeBytes ?? null,
      committedAt: params.committedAt ?? now,
      manifestSeq: params.manifestIndex ?? null,
      method: params.method ?? null,
      ...(params.exhibitNumber !== undefined ? { exhibitNumber: params.exhibitNumber } : {}),
      ...(params.author ? { author: params.author } : {})
    })

    // Touch the case's updated_at
    d.prepare('UPDATE cases SET updated_at = ? WHERE id = ?').run(now, params.caseId)
  })

  run()
  return getCapture(id)!
}

// `chained` is whether other members can hold the Capture (#1877): its
// `capture` entry is in the current segment of a chain they read. Only the
// caller can read the chain; the default, a Capture with a chain entry, is
// wrong for one this copy imported, whose entry sits before the `import`.
export function deleteCapture(id: string, chained?: boolean): boolean {
  const d = getDb()
  const capture = getCapture(id)
  if (!capture) return false

  const run = d.transaction(() => {
    // The working-layer rows on the Capture first, while its rows still name
    // its Case (#1877): in a Shared Case this installation's own are
    // tombstoned and every other author's stay as signed; in a Case nobody
    // shared they go, as the foreign keys took them before v41.
    settleRowsOnDeletedCapture(id, capture.caseId, chained ?? capture.manifestIndex !== undefined)
    // `exhibits` hangs off `cases`, not off `captures`, so nothing cascades to
    // it when the capture row goes. Left behind, the row would put a phantom
    // Exhibit in the inventory.
    deleteExhibit(id)
    return d.prepare('DELETE FROM captures WHERE id = ?').run(id)
  })

  const result = run()
  return result.changes > 0
}

export function updateCaptureHash(captureId: string, hash: string): void {
  getDb().prepare('UPDATE captures SET hash = ? WHERE id = ?').run(hash, captureId)
}

export function setCaptureVerification(
  captureId: string,
  result: { status: HashVerification['status']; computedHash: string; verifiedAt: string }
): void {
  getDb()
    .prepare(
      'UPDATE captures SET last_verified_at = ?, last_verified_hash = ?, last_verified_status = ? WHERE id = ?'
    )
    .run(result.verifiedAt, result.computedHash || null, result.status, captureId)
}

// Updates the trusted-time mirror column for a capture (#120). The manifest is
// authoritative; this column is a rebuildable cache that drives the retry queue.
export function setCaptureTrustedTime(captureId: string, status: TrustedTime): void {
  getDb().prepare('UPDATE captures SET trusted_time_status = ? WHERE id = ?').run(status, captureId)
}

// The retry-worker queue: captures still awaiting a trusted timestamp. Returns
// the minimum the worker needs to re-stamp (capture id, case, content hash).
// Another member's Capture is never queued: only its author stamps it (#1811).
export function listPendingTimestampCaptures(): Array<{
  id: string
  caseId: string
  hash: string
}> {
  const rows = getDb()
    .prepare(
      `SELECT c.id, c.case_id, c.hash FROM captures c
         LEFT JOIN exhibits e ON e.id = c.id
        WHERE c.trusted_time_status = 'pending' AND e.author_installation_id IS NULL
        ORDER BY c.created_at ASC`
    )
    .all() as Array<{ id: string; case_id: string; hash: string }>
  return rows.map((r) => ({ id: r.id, caseId: r.case_id, hash: r.hash }))
}

export function getCaptureCount(caseId: string): number {
  const row = getDb()
    .prepare('SELECT COUNT(*) as count FROM captures WHERE case_id = ?')
    .get(caseId) as { count: number }
  return row.count
}

export function getCaptureCountsByCase(): Record<string, number> {
  const rows = getDb()
    .prepare('SELECT case_id, COUNT(*) as count FROM captures GROUP BY case_id')
    .all() as Array<{ case_id: string; count: number }>
  const counts: Record<string, number> = {}
  for (const row of rows) {
    counts[row.case_id] = row.count
  }
  return counts
}

// --- Search ---

// The captures_fts columns, so a column filter such as `url:` survives query preparation.
const CAPTURES_FTS_COLUMNS = ['title', 'url', 'content']

// Within one Case a row also carries its Exhibit citation, so a search result can name
// the Exhibit (docs/plans/2026-10-09-case-retrieval-first-slice.md, D6).
export function searchCaptures(query: string, caseId?: string): Capture[] {
  const match = toFtsMatchQuery(query, CAPTURES_FTS_COLUMNS)
  const rows = getDb()
    .prepare(
      `${CAPTURE_WITH_EXHIBIT_SQL}
       JOIN capture_texts t ON t.capture_id = c.id
       JOIN captures_fts fts ON fts.rowid = t.id
       WHERE captures_fts MATCH ?${caseId ? ' AND c.case_id = ?' : ''}
       ORDER BY rank`
    )
    .all(...(caseId ? [match, caseId] : [match])) as Array<Record<string, unknown>>
  if (!caseId) return rows.map(rowToCapture)
  const cite = exhibitCitationResolver(caseId, 'app')
  return rows.map((row) => withCitation(rowToCapture(row), row, cite))
}

export function getCaptureTextContent(captureId: string): string | null {
  const row = getDb()
    .prepare('SELECT content FROM capture_texts WHERE capture_id = ?')
    .get(captureId) as { content: string } | undefined
  return row?.content || null
}

// --- Favorites ---

export function toggleFavorite(captureId: string): boolean {
  const existing = getDb()
    .prepare('SELECT 1 FROM capture_favorites WHERE capture_id = ?')
    .get(captureId)

  if (existing) {
    getDb().prepare('DELETE FROM capture_favorites WHERE capture_id = ?').run(captureId)
    return false
  } else {
    const now = new Date().toISOString()
    getDb()
      .prepare('INSERT INTO capture_favorites (capture_id, created_at) VALUES (?, ?)')
      .run(captureId, now)
    return true
  }
}

// Idempotent SET over a validated id list (#394): every given id ends in the
// requested state, already-favorited / already-unfavorited ids included, so
// the count is the ids applied, not the rows that happened to flip. Runs in
// one transaction so a mid-list failure leaves nothing half-applied.
export function setFavoriteMany(captureIds: string[], favorite: boolean): number {
  if (captureIds.length === 0) return 0
  const d = getDb()
  const run = d.transaction(() => {
    if (favorite) {
      const now = new Date().toISOString()
      const insert = d.prepare(
        'INSERT OR IGNORE INTO capture_favorites (capture_id, created_at) VALUES (?, ?)'
      )
      for (const id of captureIds) insert.run(id, now)
    } else {
      const remove = d.prepare('DELETE FROM capture_favorites WHERE capture_id = ?')
      for (const id of captureIds) remove.run(id)
    }
    return captureIds.length
  })
  return run()
}

export function isFavorite(captureId: string): boolean {
  const row = getDb().prepare('SELECT 1 FROM capture_favorites WHERE capture_id = ?').get(captureId)
  return !!row
}

export function listFavorites(caseId: string): string[] {
  const rows = getDb()
    .prepare(
      `SELECT cf.capture_id
       FROM capture_favorites cf
       JOIN captures c ON cf.capture_id = c.id
       WHERE c.case_id = ?
       ORDER BY cf.created_at DESC`
    )
    .all(caseId) as Array<{ capture_id: string }>

  return rows.map((r) => r.capture_id)
}

function parseTlsCertChain(value: unknown): TlsCertChainResult | undefined {
  if (typeof value !== 'string' || value.length === 0) return undefined
  let parsed: unknown
  try {
    parsed = JSON.parse(value)
  } catch {
    return undefined
  }
  const result = TlsCertChainResultSchema.safeParse(parsed)
  return result.success ? result.data : undefined
}

// The capture engine's mirror columns. Settings → Database can hand-edit the row, so each
// column reads back undefined when it fails its own entry field's check, as parseTlsCertChain
// does. No rule across columns applies: the row is a cache, and can hold a combination the
// signed entry would refuse.
const SHA256_HEX = /^[0-9a-f]{64}$/

function parseMirroredHash(value: unknown): string | undefined {
  return typeof value === 'string' && SHA256_HEX.test(value) ? value : undefined
}

function parseMirroredJson<T>(value: unknown, schema: z.ZodType<T>): T | undefined {
  if (typeof value !== 'string' || value.length === 0) return undefined
  let parsed: unknown
  try {
    parsed = JSON.parse(value)
  } catch {
    return undefined
  }
  const result = schema.safeParse(parsed)
  return result.success ? result.data : undefined
}

function parseBoundTlsAbsent(value: unknown): BoundTlsAbsence | undefined {
  return BOUND_TLS_ABSENCES.find((absence) => absence === value)
}

function rowToCapture(row: Record<string, unknown>): Capture {
  return {
    id: row.id as string,
    caseId: row.case_id as string,
    url: row.url as string,
    title: row.title as string,
    htmlPath: (row.html_path as string) || undefined,
    screenshotPath: (row.screenshot_path as string) || undefined,
    hash: row.hash as string,
    timestamp: row.timestamp as string,
    headers: (row.headers as string) || undefined,
    createdAt: row.created_at as string,
    format: ((row.format as string) || 'html') as CaptureFormat,
    method: ((row.method as string) || 'extension') as CaptureMethod,
    supersedesCaptureId: (row.supersedes_capture_id as string) || undefined,
    duplicateOfCaptureId: (row.duplicate_of_capture_id as string) || undefined,
    linkedFromCaptureId: (row.linked_from_capture_id as string) || undefined,
    linkedFromContentHash: (row.linked_from_content_hash as string) || undefined,
    linkHref: (row.link_href as string) || undefined,
    personaId: (row.persona_id as string) || undefined,
    personaLabel: (row.persona_label as string) || undefined,
    consentSuppression: (row.consent_suppression as ConsentSuppression) || undefined,
    mhtmlPath: (row.mhtml_path as string) || undefined,
    screenshotHash: (row.screenshot_hash as string) || undefined,
    textHash: (row.text_hash as string) || undefined,
    textRead: row.text_read === 1 ? true : row.text_read === 0 ? false : undefined,
    tlsCertChain: parseTlsCertChain(row.tls_cert_chain),
    transactionRecordHash: parseMirroredHash(row.transaction_record_hash),
    pdfHash: parseMirroredHash(row.pdf_hash),
    inventory: parseMirroredJson(row.inventory, CaptureInventorySchema),
    scrollToLoad: parseMirroredJson(row.scroll_to_load, ScrollToLoadRecordSchema),
    boundTls: parseMirroredJson(row.bound_tls, BoundTlsSchema),
    boundTlsAbsent: parseBoundTlsAbsent(row.bound_tls_absent),
    sizeBytes: (row.size_bytes as number) ?? undefined,
    manifestIndex: (row.manifest_index as number) ?? undefined,
    prevHash: (row.prev_hash as string) || undefined,
    entryHash: (row.entry_hash as string) || undefined,
    toolVersion: (row.tool_version as string) || undefined,
    extensionVersion: (row.extension_version as string) || undefined,
    browserVersion: (row.browser_version as string) || undefined,
    userAgent: (row.user_agent as string) || undefined,
    httpStatus: (row.http_status as number) ?? undefined,
    operatorId: (row.operator_id as string) || undefined,
    operatorName: (row.operator_name as string) || undefined,
    lastVerifiedAt: (row.last_verified_at as string) || undefined,
    lastVerifiedHash: (row.last_verified_hash as string) || undefined,
    lastVerifiedStatus: (row.last_verified_status as HashVerification['status']) || undefined,
    trustedTimeStatus: (row.trusted_time_status as TrustedTime) || undefined
  }
}

// --- Archive bulk ops ---

export function collectCapturesForCase(caseId: string): Record<string, unknown>[] {
  return getDb()
    .prepare('SELECT * FROM captures WHERE case_id = ? ORDER BY timestamp')
    .all(caseId) as Record<string, unknown>[]
}

export function collectCaptureFavoritesForCase(caseId: string): Record<string, unknown>[] {
  return getDb()
    .prepare(
      `SELECT cf.* FROM capture_favorites cf
       JOIN captures c ON c.id = cf.capture_id
       WHERE c.case_id = ?`
    )
    .all(caseId) as Record<string, unknown>[]
}

// Rows come from a (possibly old-epoch) archive: missing keys fall back to the
// drift-tested CAPTURE_COLUMNS defaults. id/case_id/supersedes_capture_id/
// duplicate_of_capture_id/linked_from_capture_id are remapped, the verification
// result is cleared, and a `text_read` other than 0 or 1 becomes null; every capture gets a
// capture_texts row via ctx.getText.
export function importCaptureRows(rows: Record<string, unknown>[], ctx: ImportCtx): void {
  const d = getDb()
  const insertCap = d.prepare(CAPTURE_INSERT_SQL)
  const insertText = d.prepare(
    'INSERT INTO capture_texts (capture_id, title, url, content) VALUES (?, ?, ?, ?)'
  )
  for (const cap of rows) {
    const oldId = cap.id as string
    const newId = ctx.mapId(oldId)
    insertCap.run(
      ...CAPTURE_COLUMNS.map((c) => {
        if (c.column === 'id') return newId
        if (c.column === 'case_id') return ctx.newCaseId
        if (VERIFICATION_RESULT_COLUMNS.has(c.column)) return null
        // The archive's files land under the new case and id, so a path left
        // verbatim names the source case: missing elsewhere, and on the same
        // install it reads the source case's bytes (#1592).
        if (ARTIFACT_PATH_COLUMNS.has(c.column)) {
          const path = cap[c.column] as string | null | undefined
          return path ? rerootPath(path, ctx.newCaseId, oldId, newId) : null
        }
        if (c.column === 'supersedes_capture_id') {
          return cap.supersedes_capture_id ? ctx.mapId(cap.supersedes_capture_id as string) : null
        }
        if (c.column === 'duplicate_of_capture_id') {
          return cap.duplicate_of_capture_id
            ? ctx.mapId(cap.duplicate_of_capture_id as string)
            : null
        }
        if (c.column === 'linked_from_capture_id') {
          return cap.linked_from_capture_id ? ctx.mapId(cap.linked_from_capture_id as string) : null
        }
        // Unknown unless the archive says 0 or 1: Selector matching reads this column.
        if (c.column === 'text_read') {
          return cap.text_read === 0 || cap.text_read === 1 ? cap.text_read : null
        }
        return cap[c.column] ?? c.default ?? null
      })
    )
    insertText.run(
      newId,
      (cap.title as string) ?? '',
      (cap.url as string) ?? '',
      ctx.getText(cap.id as string, newId)
    )
  }
  // Every imported Capture that still lacks an Exhibit row gets one here. A
  // schema-6 archive carries the rows (#1148) and caseArchive inserts them
  // BEFORE this runs, so the numbers survive the round trip and this is a
  // no-op; an older archive has none and is numbered here, by the shared
  // helper, in the order X41 fixes rather than the payload's. The tag import
  // that follows has a foreign key onto `exhibits`, so this cannot move later.
  backfillExhibitsForCaptures(ctx.newCaseId)
}

export function importCaptureFavoriteRows(rows: Record<string, unknown>[], ctx: ImportCtx): void {
  const insert = getDb().prepare(
    'INSERT INTO capture_favorites (capture_id, created_at) VALUES (?, ?)'
  )
  const inCase = importedRowCheck('captures', ctx, 'An archived favorite')
  for (const f of rows) {
    const captureId = ctx.mapId(f.capture_id as string)
    inCase(captureId, 'Capture')
    insert.run(captureId, f.created_at ?? null)
  }
}
