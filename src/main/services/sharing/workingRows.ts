import { createHash } from 'crypto'
import type { CaseMember, SyncErrorKind } from '@shared/types'
import { canonicalStringify, verifyEntrySignature } from '@shared/verify'
import { withTransaction } from '@main/services/db/core'
import { getInstallationId } from '@main/services/installationId'
import { getPublicKeyPem, signEntryHash } from '@main/services/signingKey'
import {
  CURSOR_FREE_TABLES,
  applyRows,
  captureIdsOfCases,
  caseOfRow,
  clearUnsharedNoteLinks,
  hardDeleteLocalRow,
  isCaptureExhibit,
  isInSharedCase,
  isNonImageExhibit,
  isSharedCaseId,
  isSyncedTable,
  isTableSyncedTable,
  maxLocalVersion,
  noteReferencedCases,
  ownLiveRowsOnCapture,
  ownNotesLinkingUnshared,
  ownUnsignedRowsInCase,
  readRow,
  recordAuthorRowCursor,
  recordDeletedCapture,
  recordTableRowCursor,
  referenceError,
  referenceOf,
  removeCaptureDependents,
  removeCaseDependents,
  removeExhibitDependents,
  removeOwnRowsOnCapture,
  rowIdCollision,
  signedColumns,
  writeRowSync,
  type RemoteRow,
  type RowFields,
  type RowKey,
  type RowTable,
  type StoredRow,
  type TableOffer,
  type TableSyncedTable
} from '@main/services/db/workingRowRepo'
import type { WireRow } from '@main/services/sharing/messages'
import { localVersionHighWater, recordLocalVersion } from '@main/services/sharing/syncState'

// Working-layer rows as evidence of who wrote what (docs/specs/2026-09-19-
// collaborative-cases-design.md, "Working-layer rows"). This installation
// signs each of its rows on every write: the signature is RSA-SHA256 by the
// installation key over the SHA-256 of the canonical JSON of the row's
// envelope (table, author, version, the Case the row belongs to, tombstone,
// content columns), the same key and primitive a manifest entry uses. A
// remote row is applied only when that envelope verifies under the key the
// roster holds for its author, only when the Case it names is the one being
// synced and the row it references is of that Case, and only above the
// version already stored for it. The Case is in the envelope because a
// roster member of one Case must not be able to write into another Case the
// receiver holds: the row's own columns name the Case directly or through
// an Exhibit or Capture, and the author signs which one it meant.
//
// Versions are one sequence per installation across every table and Case:
// each write takes the next one, so a peer's "rows above version n" request
// names exactly what it has not seen. A row this installation deletes in a
// Shared Case keeps its row, tombstoned and re-signed, so the deletion syncs
// (ruling 3 of 2026-10-13); in a Case nobody shared the row is removed, as
// before.

export interface RowEnvelope {
  table: RowTable
  author: string
  version: number
  // The Case the row belongs to (caseOfRow); null for a tag, which belongs
  // to Cases through its applications.
  caseId: string | null
  deletedAt: string | null
  fields: RowFields
}

export function rowDigest(envelope: RowEnvelope): string {
  return createHash('sha256').update(canonicalStringify(envelope)).digest('hex')
}

// The next version for a local write: above every version this installation
// has given a row, as the rows say and as the high-water mark in every
// Shared Case's sync state says. The mark survives a database restore, which
// the rows do not, so a restored installation never reissues a version a
// peer already holds. The mark is raised before the row is written: a mark
// above the rows loses nothing, a mark below them would.
export function allocateLocalVersion(): number {
  return allocateLocalVersions(1)
}

// `count` consecutive versions, the first returned, with the mark raised once to the last.
export function allocateLocalVersions(count: number): number {
  const first = Math.max(maxLocalVersion(), localVersionHighWater()) + 1
  recordLocalVersion(first + count - 1)
  return first
}

export interface SignOptions {
  // The tombstone to write; absent keeps the row's current one.
  deletedAt?: string | null
  // A version allocated by the caller, so a batch of writes shares one.
  version?: number
}

// Signs this installation's row under `key` as it is stored now, with a fresh
// version. Runs inside the caller's transaction when there is one. An
// annotation layer, pin or tag application must name a Capture or Exhibit
// this database holds, or, for a tombstone, one recorded as deleted: the
// check the foreign keys made before v41 (#1877), so no row is ever signed
// with no Case. A note is not held to it, so its author can still edit a note
// that keeps its link to a deleted Capture; createNote checks a new link.
export function signLocalRow(table: RowTable, key: RowKey, options: SignOptions = {}): StoredRow {
  return withTransaction(() => {
    const row = readRow(table, key, null)
    if (!row) throw new Error(`${table} row to sign is missing`)
    const version = options.version ?? allocateLocalVersion()
    const deletedAt = options.deletedAt === undefined ? row.deletedAt : options.deletedAt
    const reference = table === 'notes' ? null : referenceOf(table, row.fields)
    if (
      reference !== null &&
      reference.state !== 'live' &&
      (deletedAt === null || reference.state === 'missing')
    ) {
      throw referenceError(
        `${table} row names ${reference.noun} ${reference.id}, which this copy does not hold`
      )
    }
    const digest = rowDigest({
      table,
      author: getInstallationId(),
      version,
      caseId: caseOfRow(table, row.fields) ?? null,
      deletedAt,
      fields: row.fields
    })
    const signature = signEntryHash(digest)
    writeRowSync(table, key, { version, deletedAt, signature })
    return { ...row, version, deletedAt, signature }
  })
}

// Changes this installation's row under `key` through `write`, and signs it again only when its
// signature verified before, as a member's copy would check it. A row that did not verify keeps
// the signature it had (storage design, "Clearing a link must not break a signature").
export function rewriteLocalRow(table: RowTable, key: RowKey, write: () => void): void {
  withTransaction(() => {
    const row = readRow(table, key, null)
    if (!row) throw new Error(`${table} row to rewrite is missing`)
    const verified = verifiesAsOwn(row)
    write()
    if (verified) signLocalRow(table, key)
  })
}

// Deletes this installation's live row under `key`: a tombstone, re-signed,
// when the row belongs to a Shared Case; removed outright otherwise. False
// when there is no live local row to delete.
export function deleteLocalRow(table: RowTable, key: RowKey): boolean {
  return withTransaction(() => {
    const row = readRow(table, key, null)
    if (!row || row.deletedAt !== null) return false
    if (isInSharedCase(table, key)) {
      signLocalRow(table, key, { deletedAt: new Date().toISOString() })
      return true
    }
    return hardDeleteLocalRow(table, key)
  })
}

// The working-layer rows on a Capture about to be deleted (#1877, ruling of
// 21 October 2026), inside the transaction that deletes it and before its
// Capture and Exhibit rows go, while they still name its Case. In a Shared
// Case, on the author's copy and on a copy applying the author's deletion
// alike, this installation's own annotation layer, pins and tag applications
// on it are tombstoned at one version, so they travel as one group, and the
// deletion is recorded; every other author's row, and every note of a Shared
// Case, stays as signed, and a note of a Case nobody shared loses its link.
// In a Case nobody shared the rows go as the foreign keys took them.
// A Capture no other member reads (`chained` false: a legacy html Capture, or
// one whose entry sits before this chain's `import`) never reaches another
// member, so no peer could place a tombstone of it: this installation's rows
// on it are removed instead. The deletion is still recorded: the record stays
// on this copy and keeps the id dead for the notes that keep their link.
export function settleRowsOnDeletedCapture(
  captureId: string,
  caseId: string,
  chained: boolean
): void {
  withTransaction(() => {
    if (!isSharedCaseId(caseId)) {
      clearNoteLinksSigned([captureId], () => {
        removeExhibitDependents(captureId)
        removeCaptureDependents(captureId)
      })
      return
    }
    clearNoteLinksSigned([captureId], () => clearUnsharedNoteLinks(captureId))
    if (!chained) {
      removeOwnRowsOnCapture(captureId)
    } else {
      const own = ownLiveRowsOnCapture(captureId)
      if (own.length > 0) {
        const version = allocateLocalVersion()
        const deletedAt = new Date().toISOString()
        for (const { table, key } of own) signLocalRow(table, key, { deletedAt, version })
      }
    }
    recordDeletedCapture(captureId, caseId)
  })
}

// Clears, through `clear`, the link of notes of a Case nobody shared to the Captures `captureIds`,
// and signs this installation's notes among them again when their signature verified before the
// change: `capture_id` is a signed column, and a Note left with its old signature would be refused
// by every member after a later share (storage design, "Clearing a link must not break a
// signature"). Every pin has a Note linked to its Capture (#2540), so this is the common case.
export function clearNoteLinksSigned(
  captureIds: string[],
  clear: () => void,
  exceptCaseIds: string[] = []
): void {
  withTransaction(() => {
    const verified = ownNotesLinkingUnshared(captureIds, exceptCaseIds).filter((id) =>
      rowVerifiesAsOwn('notes', { id })
    )
    clear()
    for (const id of verified) signLocalRow('notes', { id })
  })
}

// removeCaptureDependents and removeCaseDependents with that rule, for every path that deletes a
// Capture or a Case row outside a Shared Case's own deletion.
export function removeCaptureDependentsSigned(captureId: string): void {
  clearNoteLinksSigned([captureId], () => removeCaptureDependents(captureId))
}

export function removeCaseDependentsSigned(caseIds: string[]): void {
  clearNoteLinksSigned(captureIdsOfCases(caseIds), () => removeCaseDependents(caseIds), caseIds)
}

export interface OlderRowsReach {
  // Whether a member's copy can hold the Capture or Exhibit with this id.
  membersHold: (id: string) => boolean
  // The Case's chain imports an archive. The exporter's rows arrived with no author and read
  // as this installation's, and nothing the import records proves who exported it, so only a
  // row that needs a Capture or Exhibit a member can hold, which this installation created
  // after the import, is known to be its own; nothing is signed for another author.
  imported: boolean
}

// The rows a tag application's foreign keys name, which a member's copy must hold too.
const PARENT_ROWS: Partial<Record<RowTable, Array<{ parent: RowTable; column: string }>>> = {
  exhibit_tags: [{ parent: 'tags', column: 'tag_id' }],
  note_tags: [
    { parent: 'notes', column: 'note_id' },
    { parent: 'tags', column: 'tag_id' }
  ]
}

// Whether this installation's stored row verifies as a member's copy checks it once offered.
// An archive import keeps a signature made over the source Case, and #1877 clears a note's
// link without re-signing it, so a signed row can fail. A row of a table asked for by name is
// checked as that request checks it (#2552).
function verifiesAsOwn(row: StoredRow): boolean {
  const [wire] = toWireRows([row], getInstallationId())
  if (wire === undefined) return false
  const accepts = isTableSyncedTable(wire.table) ? isTableSyncedTable : isSyncedTable
  return verifyWireRow(wire, getPublicKeyPem(), accepts)
}

// Whether this installation's row under `key` is held and verifies as a member's copy checks it.
export function rowVerifiesAsOwn(table: RowTable, key: RowKey): boolean {
  const row = readRow(table, key, null)
  return row !== undefined && verifiesAsOwn(row)
}

// The Owner's rows a Case held before rows were signed (#1910, rulings of 21 and 22 October
// 2026), signed when the Case is first shared, inside the transaction that marks it shared, so
// the first sync offers them. Each row takes its own version, so the backlog pages like any
// other writes, and each is checked as a new write is (signLocalRow), which refuses a live row
// on a Capture recorded as deleted (#1877). Only rows provably the Owner's are signed. An
// older tag never is: tags are global, and one an archive brought, the demo Case's among them,
// carries the same id on every installation that imported it. A row stays local and unsigned
// when a member's copy would refuse it and, with it, every row of that session: one that needs
// a Capture or Exhibit no member can hold (`membersHold` false), and a tag application whose
// note or tag does not arrive with it, because that row stays unsigned or is this
// installation's row signed over content it no longer holds (verifiesAsOwn). A row another copy
// may hold under its id is the caller's to rule out: the first share does not call this for a
// Case whose chain records an archive export or holds a line that does not parse (membership.ts).
// Returns the number of rows signed.
export function signOwnUnsignedRows(caseId: string, reach: OlderRowsReach): number {
  return withTransaction(() => {
    const { membersHold, imported } = reach
    const candidates = ownUnsignedRowsInCase(caseId).filter(({ table, needs }) => {
      if (table === 'tags') return false
      return needs === null ? !imported : membersHold(needs)
    })
    const name = (table: RowTable, key: RowKey): string => `${table} ${JSON.stringify(key)}`
    const signing = new Set(candidates.map(({ table, key }) => name(table, key)))
    const arrives = (table: RowTable, key: RowKey): boolean => {
      if (signing.has(name(table, key))) return true
      // No row of this installation: the parent is another author's, which that author sends.
      const own = readRow(table, key, null)
      return own === undefined || verifiesAsOwn(own)
    }
    const rows = candidates.filter(({ table, key }) =>
      (PARENT_ROWS[table] ?? []).every(({ parent, column }) => arrives(parent, { id: key[column] }))
    )
    if (rows.length === 0) return 0
    const first = allocateLocalVersions(rows.length)
    rows.forEach(({ table, key }, i) => signLocalRow(table, key, { version: first + i }))
    return rows.length
  })
}

export type EnsureOutcome = 'inserted' | 'restored' | 'unchanged'

// Makes sure this installation holds a live row under `key`: a tombstoned
// one is restored and re-signed, an absent one is written by `insert` and
// signed, a live one is left as it is.
export function ensureLocalRow(
  table: RowTable,
  key: RowKey,
  insert: () => void,
  version?: number
): EnsureOutcome {
  return withTransaction(() => {
    const row = readRow(table, key, null)
    if (row && row.deletedAt === null) return 'unchanged'
    if (row) {
      signLocalRow(table, key, { deletedAt: null, version })
      return 'restored'
    }
    insert()
    signLocalRow(table, key, { version })
    return 'inserted'
  })
}

export interface RowPage {
  rows: WireRow[]
  more: boolean
}

// One page of an author's rows from what the tables offer (rowsOfAuthorByTable):
// every cursor-free row, then the cursor-bound rows in version order up to
// the highest version every table is complete to. A table whose offer is
// not complete holds more above its last version, so nothing above that
// version is known to be complete and is left for the next page. The page is
// cut again at a version boundary once `maxBytes` is reached, measured on the
// rows' JSON, which is close to their CBOR; the first version group always
// travels whole, so a page always makes progress and never splits a group.
// `more` says rows above the page remain, so the dialer asks again from the
// page's cursor (`cursorAfter`).
export function offerPage(byTable: Map<string, TableOffer<WireRow>>, maxBytes: number): RowPage {
  const byVersion = (a: WireRow, b: WireRow): number => a.version - b.version
  const free: WireRow[] = []
  const bound: WireRow[] = []
  let ceiling = Number.POSITIVE_INFINITY
  let more = false
  for (const [table, { rows, complete }] of byTable) {
    if (CURSOR_FREE_TABLES.has(table)) {
      free.push(...rows)
      continue
    }
    bound.push(...rows)
    if (!complete) {
      more = true
      if (rows.length > 0) ceiling = Math.min(ceiling, rows[rows.length - 1].version)
    }
  }
  free.sort(byVersion)
  const complete = bound.filter((row) => row.version <= ceiling).sort(byVersion)
  const size = (row: WireRow): number => JSON.stringify(row).length
  let bytes = free.reduce((total, row) => total + size(row), 0)
  const page: WireRow[] = []
  for (let i = 0; i < complete.length; i++) {
    const row = complete[i]
    const startsGroup = i === 0 || row.version !== complete[i - 1].version
    if (startsGroup && page.length > 0 && bytes + size(row) > maxBytes) {
      more = true
      break
    }
    page.push(row)
    bytes += size(row)
  }
  return { rows: [...free, ...page], more }
}

// The cursor a page moves the dialer to: the highest version among its
// cursor-bound rows, or `since` when it carried none. A cursor-free row
// travels on every page whatever its version and must move nothing, or the
// cursor-bound rows between would never be asked for.
export function cursorAfter(
  rows: ReadonlyArray<{ table: string; version: number }>,
  since: number
): number {
  return rows.reduce(
    (max, row) => (CURSOR_FREE_TABLES.has(row.table) ? max : Math.max(max, row.version)),
    since
  )
}

// Rows as they travel: this installation's carry its id in place of NULL,
// and each names its Case as this database reads it, which for a row that
// was received is the Case its author signed (caseRefusal).
export function toWireRows(rows: StoredRow[], localInstallationId: string): WireRow[] {
  return rows.flatMap(({ table, author, version, deletedAt, signature, fields }) =>
    signature === null
      ? []
      : [
          {
            table,
            author: author ?? localInstallationId,
            version,
            caseId: caseOfRow(table, fields) ?? null,
            deletedAt,
            fields,
            signature
          }
        ]
  )
}

// Whether a received row is exactly a row of a table `accepts` names, with exactly that table's
// content columns, signed by the key given over its envelope. A `rows` answer accepts the
// tables of SYNCED_TABLES alone, so a row of a table asked for by name is refused there.
export function verifyWireRow(
  row: WireRow,
  publicKeyPem: string,
  accepts: (table: string) => table is RowTable = isSyncedTable
): boolean {
  if (!accepts(row.table)) return false
  const columns = signedColumns(row.table)
  const keys = Object.keys(row.fields)
  if (keys.length !== columns.length || !columns.every((c) => keys.includes(c))) return false
  const digest = rowDigest({
    table: row.table,
    author: row.author,
    version: row.version,
    caseId: row.caseId,
    deletedAt: row.deletedAt,
    fields: row.fields
  })
  return verifyEntrySignature(digest, row.signature, publicKeyPem)
}

// Why a verified row is not this Case's, or null. Its signed envelope must
// name the Case being synced (a tag names none), and the Case this replica
// reads for it, from its own column or from the Exhibit, Note or Capture it
// references, must be that Case whenever the referenced row is held here or
// recorded as deleted (caseOfRow); a row referencing one neither held nor
// recorded fails applyRows' reference check, which rolls the session back.
// A note's Capture column and anchor are held to the same rule a local write
// is (noteReferencedCases): an anchor naming a row not held here is kept, as
// locally, and one naming a row of another Case is refused.
function caseRefusal(row: WireRow, caseId: string): string | null {
  const held = caseOfRow(row.table as RowTable, row.fields)
  if (held === null) return row.caseId === null ? null : 'a tag names no Case'
  if (row.caseId !== caseId) return `names Case ${row.caseId}, this session syncs ${caseId}`
  if (held !== undefined && held !== caseId) return `references a row of Case ${held}`
  if (row.table === 'notes') {
    let referenced: string[]
    try {
      referenced = noteReferencedCases(row.fields)
    } catch (err) {
      return `anchor refused: ${(err as Error).message}`
    }
    const other = referenced.find((id) => id !== caseId)
    if (other !== undefined) return `references a row of Case ${other}`
  }
  return null
}

export interface RowRefusal {
  kind: SyncErrorKind
  detail: string
  installationId: string
}

export interface RemoteApplyOutcome {
  applied: number
  skipped: number
  refused: RowRefusal[]
}

export interface VerifiedRows {
  accepted: RemoteRow[]
  refused: RowRefusal[]
  // Signed for this Case, but their note id is held in a different Case. They remain refused;
  // their versions may advance progress without ever writing into the held note's Case.
  refusedDependencies: RemoteRow[]
}

// Checks received rows before any is applied. A row is refused when it names
// an author this replica did not ask for, one the roster does not hold a key
// for, a table that does not sync, when its signature does not verify, or
// when it is not a row of `caseId`, the Case being synced (caseRefusal).
// Progress includes accepted rows and Case-bound, verified applications of a foreign note
// id. Those applications remain refused; unverifiable rows and other Cases move nothing.
export function verifyRemoteRows(
  rows: WireRow[],
  roster: CaseMember[],
  requested: ReadonlySet<string>,
  caseId: string
): VerifiedRows {
  const accepted: RemoteRow[] = []
  const refused: RowRefusal[] = []
  const refusedDependencies: RemoteRow[] = []
  const refuse = (installationId: string, detail: string): void => {
    refused.push({ kind: 'rejected-entry', detail, installationId })
  }
  for (const row of rows) {
    const { author, table, version } = row
    const member = roster.find((m) => m.installationId === author)
    const name = `${table} row of ${author} at version ${version}`
    if (!requested.has(author)) {
      refuse(author, `${name}: author not requested`)
      continue
    }
    if (!member) {
      refuse(author, `${name}: author not on the roster`)
      continue
    }
    if (!isSyncedTable(table)) {
      refuse(author, `${name}: table does not sync`)
      continue
    }
    if (!verifyWireRow(row, member.publicKeyPem)) {
      refuse(author, `${name}: invalid signature`)
      continue
    }
    const elsewhere = caseRefusal(row, caseId)
    if (elsewhere !== null) {
      refuse(author, `${name}: ${elsewhere}`)
      if (table === 'note_tags' && row.caseId === caseId) {
        refusedDependencies.push({ ...row, table })
      }
      continue
    }
    accepted.push({ ...row, table })
  }
  return { accepted, refused, refusedDependencies }
}

// Refuse demonstrated id collisions and their tag applications individually, after all pages
// verify. Keeping a colliding tag's application would attach it to the held author's tag.
export function applyVerifiedRows(
  rows: RemoteRow[],
  caseId: string,
  refusedDependencies: RemoteRow[] = []
): RemoteApplyOutcome {
  return withTransaction(() => {
    const collisions = new Map<RemoteRow, string>()
    const parentKey = (table: RowTable, id: RowFields[string]): string => `${table}\u0000${id}`
    const blocked = new Set<string>()
    for (const row of rows) {
      const collision = rowIdCollision(row)
      if (collision === null) continue
      collisions.set(row, collision)
      blocked.add(parentKey(row.table, row.fields.id))
    }
    const accepted: RemoteRow[] = []
    const refused: RowRefusal[] = []
    for (const row of rows) {
      const parent = (PARENT_ROWS[row.table] ?? []).find(({ parent, column }) =>
        blocked.has(parentKey(parent, row.fields[column]))
      )
      const reason =
        collisions.get(row) ??
        (parent
          ? `references colliding ${parent.parent} row ${row.fields[parent.column]}`
          : undefined)
      if (reason === undefined) {
        accepted.push(row)
      } else {
        refused.push({
          kind: 'rejected-entry',
          installationId: row.author,
          detail: `${row.table} row of ${row.author} at version ${row.version}: ${reason}`
        })
      }
    }
    const outcome = applyRows(accepted)
    const versions = new Map<string, number>()
    for (const row of [...rows, ...refusedDependencies]) {
      if (CURSOR_FREE_TABLES.has(row.table)) continue
      versions.set(row.author, Math.max(versions.get(row.author) ?? 0, row.version))
    }
    for (const [author, version] of versions) recordAuthorRowCursor(caseId, author, version)
    return { ...outcome, refused }
  })
}

// Verifies received rows and applies the accepted ones in one transaction
// (applyRows); a batch whose references are not satisfied is refused whole.
// The session verifies page by page and applies once at its end; this is
// the one-batch form.
export function applyRemoteRows(
  rows: WireRow[],
  roster: CaseMember[],
  requested: ReadonlySet<string>,
  caseId: string
): RemoteApplyOutcome {
  const { accepted, refused, refusedDependencies } = verifyRemoteRows(
    rows,
    roster,
    requested,
    caseId
  )
  const outcome: RemoteApplyOutcome = { applied: 0, skipped: 0, refused }
  if (accepted.length === 0 && refusedDependencies.length === 0) return outcome
  try {
    const { applied, skipped, refused } = applyVerifiedRows(accepted, caseId, refusedDependencies)
    outcome.applied = applied
    outcome.skipped = skipped
    outcome.refused.push(...refused)
  } catch (err) {
    outcome.refused.push({
      kind: 'peer',
      detail: `rows received could not be applied: ${(err as Error).message}`,
      installationId: [...new Set(accepted.map((row) => row.author))].join(',')
    })
  }
  return outcome
}

// --- Tables asked for by name (#2552, storage design "How these rows travel instead") ---

export interface VerifiedTableRows {
  accepted: RemoteRow[]
  refused: RowRefusal[]
  // Rows whose signature and Case verified and that a rule of this release refuses. They stay
  // refused, and move this table's cursor past them, so no later session asks for them again.
  refusedByRule: RemoteRow[]
}

// Checks one page of a table asked for by name, as verifyRemoteRows checks a `rows` page: only
// rows of that table, by the author asked for, under the roster's key, of this Case. A row on
// an Exhibit this database holds as a Capture is refused by rule: the Capture's screenshot keeps
// its annotations in `annotations`, and one screenshot would otherwise have them in two places.
// So is a row on an Exhibit held as another kind than an image, which the local writer refuses
// too: stored, it would be exported and then refused by the archive import.
export function verifyTableRows(
  rows: WireRow[],
  table: TableSyncedTable,
  roster: CaseMember[],
  author: string,
  caseId: string
): VerifiedTableRows {
  const accepted: RemoteRow[] = []
  const refused: RowRefusal[] = []
  const refusedByRule: RemoteRow[] = []
  const member = roster.find((m) => m.installationId === author)
  for (const row of rows) {
    const name = `${row.table} row of ${row.author} at version ${row.version}`
    const refuse = (detail: string): void => {
      refused.push({ kind: 'rejected-entry', detail: `${name}: ${detail}`, installationId: author })
    }
    if (row.table !== table || !isTableSyncedTable(row.table)) {
      refuse(`not a row of ${table}`)
      continue
    }
    if (row.author !== author || !member) {
      refuse('author not requested')
      continue
    }
    if (!verifyWireRow(row, member.publicKeyPem, isTableSyncedTable)) {
      refuse('invalid signature')
      continue
    }
    const elsewhere = caseRefusal(row, caseId)
    if (elsewhere !== null) {
      refuse(elsewhere)
      continue
    }
    const remote: RemoteRow = { ...row, table: row.table }
    if (isCaptureExhibit(String(row.fields.exhibit_id))) {
      refuse(`names Capture ${row.fields.exhibit_id}, whose annotations are not kept here`)
      refusedByRule.push(remote)
      continue
    }
    if (isNonImageExhibit(String(row.fields.exhibit_id))) {
      refuse(`names Exhibit ${row.fields.exhibit_id}, which is not an image`)
      refusedByRule.push(remote)
      continue
    }
    accepted.push(remote)
  }
  return { accepted, refused, refusedByRule }
}

// Applies the verified rows of one table asked for by name in a transaction of their own, so a
// missing Exhibit rolls back these rows alone. A row whose id another author holds is refused
// on its own, as in a `rows` batch. The table's stored cursor moves only past a verified row a
// rule of this release refuses; the rows held already move the cursor read beside it.
export function applyVerifiedTableRows(
  table: TableSyncedTable,
  rows: RemoteRow[],
  caseId: string,
  refusedByRule: RemoteRow[] = []
): RemoteApplyOutcome {
  return withTransaction(() => {
    const refused: RowRefusal[] = []
    const passed = [...refusedByRule]
    const accepted = rows.filter((row) => {
      const collision = rowIdCollision(row)
      if (collision === null) return true
      passed.push(row)
      refused.push({
        kind: 'rejected-entry',
        installationId: row.author,
        detail: `${row.table} row of ${row.author} at version ${row.version}: ${collision}`
      })
      return false
    })
    const outcome = applyRows(accepted)
    const versions = new Map<string, number>()
    for (const row of passed) {
      versions.set(row.author, Math.max(versions.get(row.author) ?? 0, row.version))
    }
    for (const [author, version] of versions) recordTableRowCursor(caseId, author, table, version)
    return { ...outcome, refused }
  })
}
