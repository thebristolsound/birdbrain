import type { InventoryExhibitRow, InventoryRow } from '@shared/types'
import {
  derivedName,
  fileTypeOf,
  kindLabel,
  kindSingular,
  type DataNodeKey
} from '@renderer/components/data/dataTreeModel'
import {
  checkFindings,
  checkTone,
  derivedFinding,
  type CaptureFactsById,
  type CheckFinding,
  type RowContext
} from '@renderer/components/data/checkState'
import { formatExactUtc } from '@renderer/components/data/dataFormat'

// The artifact table as a pure function of the inventory and the selected
// node (#1149). Everything the table shows about a row is derived here, so the
// component renders values and never decides them.

export interface ArtifactRow {
  id: string
  entity: InventoryRow['entity']
  name: string
  // The Exhibit's number as the app cites it (`NK-12` in a Shared Case, `12` otherwise), which
  // for a Derived File is its parent's. Empty for a pooled file, which is no Exhibit.
  exhibit: string
  // Why an Exhibit has no number, as the cell's tooltip (X47).
  exhibitDetail?: string
  // The kind in the screen's words; `raw.kind` is the stored one.
  kind: string
  sizeBytes: number | null
  hash: string
  // The instant `dateClock` names. Only `captured` is a capture instant; the tooltip and the
  // details name every other, so none is passed off as one.
  date: string
  dateClock: DateClock
  // Null for a pooled file, which no Manifest entry covers and no check reads (X16).
  check: CheckFinding | null
  staged: boolean
  exists: boolean
  exhibitNumber: number | null
  citation: string | null
  path: string | null
  raw: InventoryRow
}

// Which clock the Date cell carries (#1552). `captured` is the Capture's own observation time, the
// value the Evidence Package writes as `capturedAt`; a Derived File of a Capture shows its
// parent's. An Exhibit of another kind has no capture instant, so it and its Derived Files show
// the commit time; a pooled file shows when it was added; a Derived File whose parent is not in
// the inventory shows its own creation time.
type DateClock = 'captured' | 'committed' | 'added' | 'created'

// Why an Exhibit row shows no number, as the Data screen states it (X47).
export const UNNUMBERED_NO_OPERATOR = 'No number yet. Set an operator name in Settings.'

// An Exhibit as the Data screen cites it: by number, or as having none when the
// chain records none for it yet (X47). The database's number is not shown then,
// because no entry vouches for it.
export function exhibitLabel({ citation, unnumberedReason }: InventoryExhibitRow): string {
  return unnumberedReason ? 'No number' : `Exhibit ${citation}`
}

// The acquisition instant of an Exhibit: its capture time when it is a
// Capture whose facts are loaded, and otherwise the commit time, named as such.
function exhibitInstant(
  row: InventoryExhibitRow,
  captures: CaptureFactsById
): { date: string; dateClock: DateClock } {
  const capturedAt = row.kind === 'capture' ? captures.get(row.id)?.capturedAt : undefined
  return capturedAt
    ? { date: capturedAt, dateClock: 'captured' }
    : { date: row.committedAt, dateClock: 'committed' }
}

// Whether "Save a copy…" has a file to copy (#1194): an Exhibit's stored one. A Derived File is
// computed from an Exhibit, so it is not offered as one, and a pooled file is not evidence yet.
export function canSaveCopy(row: InventoryRow): boolean {
  return row.entity === 'exhibit' && row.path !== null
}

export function parentOf(row: InventoryRow, rows: InventoryRow[]): InventoryExhibitRow | undefined {
  if (row.entity !== 'derived-file') return undefined
  return rows.find(
    (r): r is InventoryExhibitRow => r.entity === 'exhibit' && r.id === row.parentExhibitId
  )
}

export function toArtifactRow(
  row: InventoryRow,
  rows: InventoryRow[],
  context: RowContext
): ArtifactRow {
  const common = {
    id: row.id,
    entity: row.entity,
    name: row.name,
    hash: row.contentHash,
    sizeBytes: row.sizeBytes,
    exists: row.exists,
    path: row.path,
    raw: row
  }
  if (row.entity === 'exhibit') {
    const unnumbered = row.unnumberedReason !== undefined
    return {
      ...common,
      exhibit: unnumbered ? 'No number' : row.citation,
      ...(unnumbered ? { exhibitDetail: UNNUMBERED_NO_OPERATOR } : {}),
      kind: kindSingular(row.kind),
      ...exhibitInstant(row, context.captures),
      check: checkFindings(row, rows, context)[0],
      staged: false,
      exhibitNumber: unnumbered ? null : row.exhibitNumber,
      citation: unnumbered ? null : row.citation
    }
  }
  if (row.entity === 'derived-file') {
    const parent = parentOf(row, rows)
    return {
      ...common,
      name: derivedName(row.derivation),
      exhibit: parent && !parent.unnumberedReason ? parent.citation : '',
      kind: 'Made by Birdbrain',
      ...(parent
        ? exhibitInstant(parent, context.captures)
        : { date: row.createdAt, dateClock: 'created' as const }),
      check: derivedFinding(row, context),
      staged: false,
      exhibitNumber: null,
      citation: null
    }
  }
  return {
    ...common,
    exhibit: '',
    kind: kindSingular(row.kind),
    date: row.arrivedAt,
    dateClock: 'added',
    check: null,
    staged: true,
    exhibitNumber: null,
    citation: null
  }
}

// The rows a tree node selects. Pooled rows appear ONLY under Uncommitted files (X16): every other
// node reads the Exhibits, so a consumer that forgets the discriminator still cannot show a
// pooled file beside evidence. A file Birdbrain made shows only under its own Exhibit's node.
export function rowsForNode(
  rows: InventoryRow[],
  key: DataNodeKey,
  context: RowContext
): InventoryRow[] {
  if (key === 'staging') return rows.filter((row) => row.rowType === 'staged')
  const exhibits = rows.filter((row) => row.entity === 'exhibit')
  if (key === 'data-sources' || key === 'file-types') return exhibits
  if (key.startsWith('kind:')) {
    const kind = key.slice('kind:'.length)
    return exhibits.filter((row) => row.kind === kind)
  }
  if (key.startsWith('exhibit:')) {
    const id = key.slice('exhibit:'.length)
    return rows.filter(
      (row) =>
        (row.entity === 'exhibit' && row.id === id) ||
        (row.entity === 'derived-file' && row.parentExhibitId === id)
    )
  }
  if (key.startsWith('derived:')) {
    const id = key.slice('derived:'.length)
    return rows.filter((row) => row.entity === 'derived-file' && row.id === id)
  }
  if (key.startsWith('file-type:')) {
    const type = key.slice('file-type:'.length)
    return exhibits.filter((row) => fileTypeOf(row) === type)
  }
  if (key === 'integrity-exceptions') {
    const weight = { danger: 0, warning: 1 }
    return exhibits
      .flatMap((row) => {
        const tone = checkTone(checkFindings(row, rows, context)[0])
        return tone ? [{ row, weight: weight[tone] }] : []
      })
      .sort((a, b) => a.weight - b.weight || a.row.exhibitNumber - b.row.exhibitNumber)
      .map(({ row }) => row)
  }
  if (key.startsWith('keyword:')) {
    // Matched Exhibits only, no snippet (X39): `selector_matches` stores no
    // offset, and nothing from pooled content can appear here (X15).
    const matched = context.keywordMatches?.get(key.slice('keyword:'.length))
    return matched ? exhibits.filter((row) => matched.has(row.id)) : []
  }
  // Another view takes the table's place under each remaining node, so it names no rows and its
  // menu offers no Verify.
  return []
}

// The shortest query that is read as a hash fragment. A hex string this short
// matches almost every digest by chance, and "2" must reach Exhibit 2, not
// every row whose hash contains a 2.
export const MIN_HASH_QUERY = 6

const hashQuery = (query: string): string | null => {
  const q = query.trim().toLowerCase()
  return q.length >= MIN_HASH_QUERY && /^[0-9a-f]+$/.test(q) ? q : null
}

// Search filters by name, Exhibit, kind and hash only (R21, Q8) — never page
// text or a row's URL, which is why the shell's placeholder does not say
// "text". "Exhibit 7" and "7" both reach Exhibit 7; a hash matches by prefix
// or substring, case-insensitively, once the query is long enough to mean one.
// A kind matches by the screen's word for it and by the stored one.
export function filterRows(rows: ArtifactRow[], query: string): ArtifactRow[] {
  const q = query.trim().toLowerCase()
  if (!q) return rows
  const number = q.replace(/^exhibit\s+/, '')
  const hash = hashQuery(query)
  return rows.filter((row) => {
    const { raw } = row
    const stored = raw.entity === 'derived-file' ? raw.derivation : raw.kind
    const words = [row.name, raw.name, row.kind, stored, kindLabel(stored)]
    if (words.some((word) => word.toLowerCase().includes(q))) return true
    if (hash && row.hash.toLowerCase().includes(hash)) return true
    if (row.exhibitNumber !== null && String(row.exhibitNumber) === number) return true
    if (row.citation !== null && row.citation.toLowerCase() === number) return true
    return false
  })
}

// The table's rows for a node and a search. The Files list leaves out the files Birdbrain made,
// so a hash that names one of them, in a Manifest or a package, finds it here.
export function listedRows(
  rows: InventoryRow[],
  key: DataNodeKey,
  context: RowContext,
  query: string
): ArtifactRow[] {
  const listed = filterRows(
    rowsForNode(rows, key, context).map((row) => toArtifactRow(row, rows, context)),
    query
  )
  const hash = key === 'data-sources' ? hashQuery(query) : null
  if (!hash) return listed
  const made = rows.filter(
    (row) => row.entity === 'derived-file' && row.contentHash.toLowerCase().includes(hash)
  )
  return [...listed, ...made.map((row) => toArtifactRow(row, rows, context))]
}

// The Date cell's tooltip: which time it is.
export function dateTitle({ date, dateClock }: ArtifactRow): string {
  switch (dateClock) {
    case 'captured':
      return `Captured ${formatExactUtc(date)}`
    case 'committed':
      return `Committed ${formatExactUtc(date)}`
    case 'added':
      return `Added ${formatExactUtc(date)}`
    case 'created':
      return `Created ${formatExactUtc(date)}. Its Exhibit was not found in this Case.`
  }
}
