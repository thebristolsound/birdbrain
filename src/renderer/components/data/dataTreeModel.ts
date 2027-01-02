import type { ReadFailure } from '@renderer/components/ui'
import type { InventoryDerivedFileRow, InventoryRow } from '@shared/types'

// The Data screen's tree as a pure function of the inventory (X33, R21).
//
// Summary is the opening view. Files holds one node per Exhibit kind, one node per Exhibit and
// the files Birdbrain made from it, then the same Exhibits by file type. Uncommitted files is its
// own top-level node (ADR-0024), never under Files, because pooled rows are not evidence and a
// reader must not find them where the Exhibits are.

export type DataNodeKey =
  | 'summary'
  | 'data-sources'
  | `kind:${string}`
  | `exhibit:${string}`
  | `derived:${string}`
  | 'staging'
  | 'file-types'
  | `file-type:${string}`
  | 'unreviewed'
  | 'indicators'
  | `indicator-category:${string}`
  | `indicator-subcategory:${string}`
  | 'keyword-hits'
  | `keyword:${string}`
  | 'integrity-exceptions'
  | 'manifest-ledger'

export interface DataTreeNode {
  key: DataNodeKey
  label: string
  depth: number
  hasChildren: boolean
  expanded: boolean
  // Null where the node has no count of its own, where the count is owned by a view that has not
  // reported, and for no problems and no uncommitted files. It renders as absent and never as 0,
  // so nobody reads "0 problems" off files that were not checked.
  count: number | null
  // Problems carries a mark when a file is changed, missing or not confirmed, and when the
  // Manifest has a problem, which no count includes.
  alert: 'danger' | 'warning' | null
  // The failed read behind an open node that has no children to show, under which
  // the tree says so (#683).
  failure?: ReadFailure
}

// Counts the tree cannot derive from the inventory alone. Each is owned by
// another query; the shell supplies what it has and leaves the rest null.
export interface ResultCounts {
  problems: { count: number; alert: DataTreeNode['alert'] } | null
  manifestLedger: number | null
  // The unreviewed Captures, once the unreviewed view has read them.
  unreviewed?: number | null
}

// One child per Selector under Selector matches (X39): the label the Signals
// screen shows and how many Captures it matched, or null when the match counts
// have not been read (#683).
export interface KeywordHitNode {
  selectorId: string
  label: string
  count: number | null
}

// One child per extracted-data category under Extracted data. Subcategories are
// read per category, so they are absent until the category is first opened.
export interface IndicatorCategoryNode {
  category: string
  count: number
  subcategories?: { subcategory: string; count: number }[]
  // Set when that read failed with no rows from an earlier one (#683).
  failure?: ReadFailure | null
}

// Category and subcategory names are free text, so each part is encoded to
// keep the separator unambiguous.
export function indicatorCategoryKey(category: string): DataNodeKey {
  return `indicator-category:${encodeURIComponent(category)}`
}

export function indicatorSubcategoryKey(category: string, subcategory: string): DataNodeKey {
  return `indicator-subcategory:${encodeURIComponent(category)}/${encodeURIComponent(subcategory)}`
}

// What the extracted data view should show for a node, or null when the node is
// not under Extracted data.
export function indicatorSelection(
  key: DataNodeKey
): { category: string | null; subcategory: string | null } | null {
  if (key === 'indicators') return { category: null, subcategory: null }
  if (key.startsWith('indicator-category:')) {
    return {
      category: decodeURIComponent(key.slice('indicator-category:'.length)),
      subcategory: null
    }
  }
  if (key.startsWith('indicator-subcategory:')) {
    const [category, subcategory] = key.slice('indicator-subcategory:'.length).split('/')
    return { category: decodeURIComponent(category), subcategory: decodeURIComponent(subcategory) }
  }
  return null
}

// The screen's words for a stored kind. `document` is given only to PDFs, so it is named as one.
const KIND_WORDS: Record<string, [one: string, many: string]> = {
  capture: ['Capture', 'Captures'],
  image: ['Image', 'Images'],
  document: ['PDF', 'PDFs'],
  attachment: ['Other file', 'Other files']
}

// Kinds this build populates sort first; a kind a newer build wrote sorts after them by name
// rather than being dropped.
const KIND_ORDER = Object.keys(KIND_WORDS)

const capitalized = (kind: string): string => kind.charAt(0).toUpperCase() + kind.slice(1)

export function kindLabel(kind: string): string {
  return KIND_WORDS[kind]?.[1] ?? `${capitalized(kind)}s`
}

export function kindSingular(kind: string): string {
  return KIND_WORDS[kind]?.[0] ?? capitalized(kind)
}

const DERIVED_NAMES: Record<string, string> = {
  text: 'Extracted text',
  'pdf-metadata': 'PDF metadata',
  exif: 'EXIF data',
  thumbnail: 'Thumbnail'
}

// What a Derived File is called on the screen. A derivation this build does not know shows as
// stored.
export function derivedName(derivation: string): string {
  if (derivation.startsWith('transform:')) return 'Tool report list'
  return DERIVED_NAMES[derivation] ?? derivation
}

function kindSortIndex(kind: string): number {
  const index = KIND_ORDER.indexOf(kind)
  return index === -1 ? KIND_ORDER.length : index
}

// The file type of a row, from the extension of its stored path. A row with no
// recorded path (a legacy Capture whose artifact path was never written) is
// typed as such rather than guessed from its kind.
export function fileTypeOf(row: InventoryRow): string {
  if (!row.path) return 'No stored file'
  const base = row.path.split('/').pop() ?? row.path
  const dot = base.lastIndexOf('.')
  if (dot === -1 || dot === base.length - 1) return 'No extension'
  return base.slice(dot + 1).toUpperCase()
}

// Indexed once for each inventory read: the tree, the table and the Summary each ask for the
// files of every Exhibit.
const derivedIndexes = new WeakMap<InventoryRow[], Map<string, InventoryDerivedFileRow[]>>()

export function derivedFilesOf(rows: InventoryRow[], exhibitId: string): InventoryDerivedFileRow[] {
  let index = derivedIndexes.get(rows)
  if (!index) {
    index = new Map()
    for (const row of rows) {
      if (row.entity !== 'derived-file') continue
      const files = index.get(row.parentExhibitId)
      if (files) files.push(row)
      else index.set(row.parentExhibitId, [row])
    }
    derivedIndexes.set(rows, index)
  }
  return index.get(exhibitId) ?? []
}

export interface BuildTreeInput {
  rows: InventoryRow[]
  expanded: ReadonlySet<string>
  results: ResultCounts
  keywordHits?: KeywordHitNode[]
  indicators?: IndicatorCategoryNode[]
}

// The visible rows of the rail, in order, with collapsed subtrees omitted.
export function buildDataTree({
  rows,
  expanded,
  results,
  keywordHits = [],
  indicators = []
}: BuildTreeInput): DataTreeNode[] {
  const out: DataTreeNode[] = []
  const isOpen = (key: string) => expanded.has(key)

  const exhibits = rows.filter((row) => row.entity === 'exhibit')
  const staged = rows.filter((row) => row.rowType === 'staged')

  const push = (
    node: Omit<DataTreeNode, 'expanded' | 'alert'> & Partial<Pick<DataTreeNode, 'alert'>>
  ) => {
    out.push({ alert: null, ...node, expanded: node.hasChildren && isOpen(node.key) })
  }
  const leaf = { depth: 0, hasChildren: false }

  push({ ...leaf, key: 'summary', label: 'Summary', count: null })

  // Every count here is of Exhibits: a file Birdbrain made and a pooled file are neither.
  push({
    key: 'data-sources',
    label: 'Files',
    depth: 0,
    hasChildren: exhibits.length > 0,
    count: exhibits.length
  })
  if (isOpen('data-sources')) {
    const kinds = [...new Set(exhibits.map((row) => row.kind))].sort(
      (a, b) => kindSortIndex(a) - kindSortIndex(b) || a.localeCompare(b)
    )
    for (const kind of kinds) {
      const ofKind = exhibits.filter((row) => row.kind === kind)
      const kindKey: DataNodeKey = `kind:${kind}`
      push({
        key: kindKey,
        label: kindLabel(kind),
        depth: 1,
        hasChildren: true,
        count: ofKind.length
      })
      if (!isOpen(kindKey)) continue
      for (const exhibit of ofKind) {
        const derived = derivedFilesOf(rows, exhibit.id)
        const exhibitKey: DataNodeKey = `exhibit:${exhibit.id}`
        push({
          key: exhibitKey,
          label: exhibit.name,
          depth: 2,
          hasChildren: derived.length > 0,
          count: null
        })
        if (!isOpen(exhibitKey)) continue
        for (const file of derived) {
          push({
            key: `derived:${file.id}`,
            label: derivedName(file.derivation),
            depth: 3,
            hasChildren: false,
            count: null
          })
        }
      }
    }
    if (exhibits.length > 0) {
      push({
        key: 'file-types',
        label: 'By file type',
        depth: 1,
        hasChildren: true,
        count: null
      })
    }
    if (isOpen('file-types')) {
      const types = [...new Set(exhibits.map(fileTypeOf))].sort((a, b) => a.localeCompare(b))
      for (const type of types) {
        push({
          key: `file-type:${type}`,
          label: type,
          depth: 2,
          hasChildren: false,
          count: exhibits.filter((row) => fileTypeOf(row) === type).length
        })
      }
    }
  }

  push({
    ...leaf,
    key: 'integrity-exceptions',
    label: 'Problems',
    count: results.problems?.count || null,
    alert: results.problems?.alert ?? null
  })
  push({ ...leaf, key: 'staging', label: 'Uncommitted files', count: staged.length || null })
  push({
    ...leaf,
    key: 'unreviewed',
    label: 'Unreviewed Captures',
    count: results.unreviewed ?? null
  })

  push({
    key: 'keyword-hits',
    label: 'Selector matches',
    depth: 0,
    hasChildren: keywordHits.length > 0,
    count: null
  })
  if (isOpen('keyword-hits')) {
    for (const hit of keywordHits) {
      push({
        key: `keyword:${hit.selectorId}`,
        label: hit.label,
        depth: 1,
        hasChildren: false,
        count: hit.count
      })
    }
  }

  push({
    key: 'indicators',
    label: 'Extracted data',
    depth: 0,
    hasChildren: indicators.length > 0,
    count: null
  })
  if (isOpen('indicators')) {
    for (const { category, count, subcategories = [], failure } of indicators) {
      const categoryKey = indicatorCategoryKey(category)
      push({
        key: categoryKey,
        label: category,
        depth: 1,
        hasChildren: count > 0,
        count,
        ...(failure && isOpen(categoryKey) ? { failure } : {})
      })
      if (!isOpen(categoryKey)) continue
      for (const { subcategory, count: subCount } of subcategories) {
        push({
          key: indicatorSubcategoryKey(category, subcategory),
          label: subcategory,
          depth: 2,
          hasChildren: false,
          count: subCount
        })
      }
    }
  }

  push({ ...leaf, key: 'manifest-ledger', label: 'Manifest', count: results.manifestLedger })

  return out
}

// Files alone opens, so a fresh Case reads as its top-level nodes and its kinds.
export const DEFAULT_EXPANDED: ReadonlySet<string> = new Set(['data-sources'])

// Every node key the tree could show under a node, for "Expand all" and the tests.
export function descendantKeys(
  rows: InventoryRow[],
  key: DataNodeKey,
  indicatorCategories: string[] = []
): DataNodeKey[] {
  const exhibits = rows.filter((row) => row.entity === 'exhibit')
  const under = (id: string): DataNodeKey[] => [
    `exhibit:${id}`,
    ...derivedFilesOf(rows, id).map((file): DataNodeKey => `derived:${file.id}`)
  ]
  const types = () =>
    [...new Set(exhibits.map(fileTypeOf))].map((type): DataNodeKey => `file-type:${type}`)
  if (key === 'data-sources') {
    const kinds = [...new Set(exhibits.map((row) => row.kind))]
    return [
      ...kinds.flatMap((kind) => [
        `kind:${kind}` as DataNodeKey,
        ...exhibits.filter((row) => row.kind === kind).flatMap((row) => under(row.id))
      ]),
      'file-types',
      ...types()
    ]
  }
  if (key.startsWith('kind:')) {
    const kind = key.slice('kind:'.length)
    return exhibits.filter((row) => row.kind === kind).flatMap((row) => under(row.id))
  }
  if (key.startsWith('exhibit:')) return under(key.slice('exhibit:'.length)).slice(1)
  if (key === 'file-types') return types()
  if (key === 'indicators') return indicatorCategories.map(indicatorCategoryKey)
  return []
}
