import { v4 as uuid } from 'uuid'
import type { Case, CaseAutoCapturePolicy } from '@shared/types'
import { isAutoCaptureExclusionMode } from '@shared/types'
import type { CreateCaseParams, UpdateCaseParams } from '@shared/ipc'
import { getDb, type ImportCtx } from '@main/services/db/core'
import { removeCaseDependentsSigned } from '@main/services/sharing/workingRows'

// Every case id, archived ones included, in a stable order. The Exhibit-model
// backfill needs the archived Cases too: an archived Case is still evidence and
// still gets its Exhibit Numbers.
export function listAllCaseIds(): string[] {
  return (
    getDb().prepare('SELECT id FROM cases ORDER BY created_at, rowid').all() as Array<{
      id: string
    }>
  ).map((row) => row.id)
}

export function listCases(): Case[] {
  const rows = getDb()
    .prepare('SELECT * FROM cases WHERE archived = 0 ORDER BY updated_at DESC, rowid DESC')
    .all() as Array<Record<string, unknown>>
  return rows.map(rowToCase)
}

// Every Case, archived ones included, in `listCases` order. The unreconciled-
// deletion scan reads these: an archived Case keeps its manifest and capture
// rows, so it can carry the same crash artefact (#670).
export function listAllCases(): Case[] {
  const rows = getDb()
    .prepare('SELECT * FROM cases ORDER BY updated_at DESC, rowid DESC')
    .all() as Array<Record<string, unknown>>
  return rows.map(rowToCase)
}

export function getCase(id: string): Case | undefined {
  const row = getDb().prepare('SELECT * FROM cases WHERE id = ?').get(id) as
    Record<string, unknown> | undefined
  return row ? rowToCase(row) : undefined
}

// Whether the database shows that this Case holds, or once held, something kept in its directory.
// True when the Case has a Capture, an Exhibit, a pooled file, a roster row, a record of a Capture
// deleted while the Case was shared, or a change log row for an Exhibit. Every Capture has an
// Exhibit row, and the log keeps its rows when that one is deleted, so the log is what shows a
// deleted Capture in a Case nobody shared. The log starts at migration 40: a Capture deleted from
// such a Case before that leaves nothing to find. Neither does an export or an import of a Case
// that held nothing, nor an import of a Case whose Captures were all deleted before it was
// archived: the import writes the source chain into the new directory and none of these rows.
export function hasStoredRecord(caseId: string): boolean {
  return (
    getDb()
      .prepare(
        `SELECT 1 FROM captures WHERE case_id = @caseId
         UNION ALL SELECT 1 FROM exhibits WHERE case_id = @caseId
         UNION ALL SELECT 1 FROM staging_files WHERE case_id = @caseId
         UNION ALL SELECT 1 FROM case_members WHERE case_id = @caseId
         UNION ALL SELECT 1 FROM deleted_captures WHERE case_id = @caseId
         UNION ALL SELECT 1 FROM case_change_log WHERE case_id = @caseId AND kind = 'exhibit'
         LIMIT 1`
      )
      .get({ caseId }) !== undefined
  )
}

export function createCase(params: CreateCaseParams): Case {
  const id = uuid()
  const now = new Date().toISOString()
  getDb()
    .prepare(
      'INSERT INTO cases (id, name, description, type, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)'
    )
    .run(id, params.name, params.description ?? null, params.type ?? 'custom', now, now)
  return getCase(id)!
}

// Marks a Case shared, once (#1810). The Owner's own `member-add` is the
// record; these two columns are the cache the Shared Case rules read
// (`listSharedCaseIds`, the Database Admin refusal, row signing). A Case
// already marked keeps its first `shared_at`. True when this call marked it.
export function markCaseShared(caseId: string, ownerInstallationId: string): boolean {
  return (
    getDb()
      .prepare(
        'UPDATE cases SET shared_at = ?, owner_installation_id = ? WHERE id = ? AND shared_at IS NULL'
      )
      .run(new Date().toISOString(), ownerInstallationId, caseId).changes > 0
  )
}

// The Case a joiner creates from the Owner's `welcome` (#1810): under the
// Owner's id, which every member chain's entries carry, and shared from the
// start. `createCase` always makes a new id, so it cannot be used here.
export function createJoinedCase(params: {
  id: string
  name: string
  ownerInstallationId: string
}): Case {
  const now = new Date().toISOString()
  getDb()
    .prepare(
      `INSERT INTO cases (id, name, description, type, created_at, updated_at, shared_at, owner_installation_id)
       VALUES (?, ?, NULL, 'custom', ?, ?, ?, ?)`
    )
    .run(params.id, params.name, now, now, now, params.ownerInstallationId)
  return getCase(params.id)!
}

export function updateCase(params: UpdateCaseParams): Case | undefined {
  const existing = getCase(params.id)
  if (!existing) return undefined
  const now = new Date().toISOString()
  getDb()
    .prepare(
      'UPDATE cases SET name = ?, description = ?, case_number = ?, archived = ?, updated_at = ? WHERE id = ?'
    )
    .run(
      params.name ?? existing.name,
      params.description ?? existing.description ?? null,
      // A blank submission clears to NULL rather than storing '': an empty
      // case number is "never assigned", not a value (#399).
      params.caseNumber !== undefined
        ? params.caseNumber.trim() || null
        : (existing.caseNumber ?? null),
      params.archived !== undefined ? (params.archived ? 1 : 0) : existing.archived ? 1 : 0,
      now,
      params.id
    )
  return getCase(params.id)
}

/**
 * Marks a case as (or as not) the demonstration case (#405).
 *
 * The only production writer of `is_demo` is the archive import, which carries
 * the flag on the imported case row. This setter exists for the fixture
 * generator (`scripts/demo-fixture/build.ts`), which has to raise the flag on
 * the case it exports so the shipped archive identifies itself as a demo on the
 * way back in.
 */
export function setCaseDemo(id: string, isDemo: boolean): void {
  getDb()
    .prepare('UPDATE cases SET is_demo = ? WHERE id = ?')
    .run(isDemo ? 1 : 0, id)
}

/**
 * Whether any case row carries `is_demo`, archived ones included.
 *
 * One of the two database probes `seedDemoCaseIfNeeded` runs behind its
 * settings latch (#1301); the other, and what the pair leaves open, is stated
 * there. The latch lives in settings.json, where the write can fail, and this
 * still answers when it has. Archived rows count: an archived demo case is one
 * the operator already has.
 */
export function hasDemoCase(): boolean {
  return getDb().prepare('SELECT 1 FROM cases WHERE is_demo = 1 LIMIT 1').get() !== undefined
}

export function deleteCase(id: string): boolean {
  const d = getDb()
  const run = d.transaction(() => {
    // A note of another Case nobody shared that links a Capture of this one loses its link, and
    // this installation's is signed again when it verified (storage design, "Clearing a link
    // must not break a signature").
    removeCaseDependentsSigned([id])
    return d.prepare('DELETE FROM cases WHERE id = ?').run(id)
  })
  const result = run()
  return result.changes > 0
}

// The columns that name a case, a capture or an exhibit without a foreign key
// on some tables (v41, #1877), each with the rows of a case under it.
const CASE_ROW_OWNERS: Record<string, string> = {
  case_id: 'case_id = @id',
  capture_id: 'capture_id IN (SELECT id FROM captures WHERE case_id = @id)',
  exhibit_id: 'exhibit_id IN (SELECT id FROM exhibits WHERE case_id = @id)'
}

// A SQL condition over `table`'s own columns that holds for the rows belonging
// to case `@id`, or null when nothing ties the table to a case. A row belongs
// when one of the three columns above names the case, or when a foreign key of
// the table points at a row that belongs, through any number of tables. A key
// back to a table already on the path is not followed.
function caseRowsCondition(table: string, path: string[]): string | null {
  if (table === 'cases') return 'id = @id'
  const d = getDb()
  const columns = (
    d.prepare('SELECT name FROM pragma_table_info(?)').all(table) as Array<{ name: string }>
  ).map(({ name }) => name)
  const conditions = Object.entries(CASE_ROW_OWNERS)
    .filter(([column]) => columns.includes(column))
    .map(([, condition]) => condition)
  const keys = d
    .prepare(
      'SELECT "table" AS parent, "from" AS child, "to" AS target FROM pragma_foreign_key_list(?)'
    )
    .all(table) as Array<{ parent: string; child: string; target: string | null }>
  for (const { parent, child, target } of keys) {
    if (parent === table || path.includes(parent)) continue
    const parentRows = caseRowsCondition(parent, [...path, table])
    if (parentRows === null) continue
    // A key that names no column points at the parent's primary key.
    const parentKey =
      target ??
      (
        d.prepare('SELECT name FROM pragma_table_info(?) WHERE pk = 1').get(parent) as {
          name: string
        }
      ).name
    conditions.push(`"${child}" IN (SELECT "${parentKey}" FROM "${parent}" WHERE ${parentRows})`)
  }
  return conditions.length > 0 ? conditions.map((condition) => `(${condition})`).join(' OR ') : null
}

// Every table other than `cases` holding a row that belongs to this case, as
// `caseRowsCondition` defines belonging. The tables and their keys are read
// from the live schema, so a table a later migration adds is listed when it
// has one of the three columns or a foreign key that leads to a case. A table
// that names a case by neither is not found.
export function listCaseDependentTables(id: string): string[] {
  const d = getDb()
  const tables = d
    .prepare(
      "SELECT name FROM sqlite_master WHERE type = 'table' AND name <> 'cases' ORDER BY name"
    )
    .all() as Array<{ name: string }>
  return tables
    .map(({ name }) => ({ name, rows: caseRowsCondition(name, []) }))
    .filter(
      ({ name, rows }) =>
        rows !== null &&
        d.prepare(`SELECT 1 FROM "${name}" WHERE ${rows} LIMIT 1`).get({ id }) !== undefined
    )
    .map(({ name }) => name)
}

// --- Auto-capture exclusions (#400) ---

// The empty policy, and what a case that has never been given one reads as:
// no exclusions, stacking on the operator's global ignore list. Both columns
// are nullable and NULL means exactly this, so a pre-v30 case needs no backfill.
const DEFAULT_POLICY: CaseAutoCapturePolicy = { exclusions: [], mode: 'stack' }

/**
 * The case's exclusion policy, or the default when it has none.
 *
 * Every value is re-checked rather than asserted. The columns are plain TEXT,
 * the Database Admin hatch can hand-edit them, and an archive written by
 * another install supplies them — so malformed JSON, a non-array, a non-string
 * element or an unknown mode all degrade to the default rather than reaching
 * the matcher. Degrading here is fail-open in the same direction the matcher
 * already fails, and it is visible: the screen shows an empty list.
 */
export function getAutoCapturePolicy(caseId: string): CaseAutoCapturePolicy {
  const row = getDb()
    .prepare('SELECT exclusions, exclusion_mode FROM cases WHERE id = ?')
    .get(caseId) as { exclusions: string | null; exclusion_mode: string | null } | undefined
  if (!row) return DEFAULT_POLICY
  return {
    exclusions: parseExclusions(row.exclusions),
    mode: isAutoCaptureExclusionMode(row.exclusion_mode) ? row.exclusion_mode : 'stack'
  }
}

/**
 * Replaces the case's exclusion policy and returns what was stored.
 *
 * Deliberately not routed through `updateCase`: that rewrites `updated_at` on
 * every call, so editing an exclusion would bump the case's "last updated" time
 * on the dashboard as though evidence had changed. A narrow single write path
 * is also what the evidence review needs to audit.
 *
 * Patterns are stored as given, trimmed. Validating them is the caller's job
 * (`validateIgnorePattern` at the IPC seam) so a rejection can name the
 * offending pattern back to the operator instead of failing anonymously here.
 */
export function setAutoCapturePolicy(
  caseId: string,
  policy: CaseAutoCapturePolicy
): CaseAutoCapturePolicy | undefined {
  const existing = getCase(caseId)
  if (!existing) return undefined
  const exclusions = policy.exclusions.map((p) => p.trim()).filter((p) => p.length > 0)
  getDb()
    .prepare('UPDATE cases SET exclusions = ?, exclusion_mode = ? WHERE id = ?')
    .run(JSON.stringify(exclusions), policy.mode, caseId)
  return getAutoCapturePolicy(caseId)
}

function parseExclusions(raw: string | null): string[] {
  if (!raw) return []
  try {
    const parsed: unknown = JSON.parse(raw)
    if (!Array.isArray(parsed)) return []
    return parsed.filter((p): p is string => typeof p === 'string' && p.trim().length > 0)
  } catch {
    return []
  }
}

function rowToCase(row: Record<string, unknown>): Case {
  return {
    id: row.id as string,
    name: row.name as string,
    description: (row.description as string) || undefined,
    type: (row.type as Case['type']) || 'custom',
    caseNumber: (row.case_number as string) || undefined,
    isDemo: row.is_demo === 1,
    sharedAt: (row.shared_at as string) || undefined,
    ownerInstallationId: (row.owner_installation_id as string) || undefined,
    createdAt: row.created_at as string,
    updatedAt: row.updated_at as string,
    archived: row.archived === 1
  }
}

// Safely parses the JSON-serialized corroboration-only TLS cert chain (#123)
// from its DB column. Returns undefined for NULL/legacy rows or any malformed

// --- Archive bulk ops ---

export function collectCaseRow(caseId: string): Record<string, unknown> {
  const row = getDb().prepare('SELECT * FROM cases WHERE id = ?').get(caseId) as
    Record<string, unknown> | undefined
  if (!row) throw new Error(`Case not found: ${caseId}`)
  return row
}

export function importCaseRow(caseRow: Record<string, unknown>, ctx: ImportCtx): void {
  getDb()
    .prepare(
      `INSERT INTO cases
         (id, name, description, type, created_at, updated_at, archived, exclusions,
          exclusion_mode, case_number, is_demo)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    )
    .run(
      ctx.newCaseId,
      caseRow.name ?? null,
      caseRow.description ?? null,
      caseRow.type ?? 'custom',
      caseRow.created_at ?? null,
      caseRow.updated_at ?? null,
      caseRow.archived ?? 0,
      // Explicit column list, so an archive from a pre-v30 release has no key
      // here and imports as NULL — the same "no exclusions, stack" default a
      // case that never set one reads as. The list travels with the case so a
      // re-imported case enforces the policy it was exported under (#400).
      caseRow.exclusions ?? null,
      caseRow.exclusion_mode ?? null,
      // Same pattern for the #399 columns: a pre-v31 archive imports as
      // never-numbered and not-a-demo, and a demo case survives the round trip
      // still identifying itself as one (#405).
      caseRow.case_number ?? null,
      caseRow.is_demo ?? 0
    )
}
