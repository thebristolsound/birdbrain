import { describe, it, expect } from 'vitest'
import type { InventoryDerivedFileRow, InventoryExhibitRow, InventoryRow } from '@shared/types'
import {
  canSaveCopy,
  dateTitle,
  exhibitLabel,
  filterRows,
  listedRows,
  rowsForNode,
  toArtifactRow
} from '@renderer/components/data/dataTableModel'
import type {
  CaptureFacts,
  CaptureFactsById,
  RowContext
} from '@renderer/components/data/checkState'
import { formatStamp } from '@renderer/components/data/dataFormat'
import {
  indicatorCategoryKey,
  indicatorSubcategoryKey
} from '@renderer/components/data/dataTreeModel'
import {
  CAPTURE_A,
  CAPTURE_LEGACY,
  HASH_A,
  HASH_THUMB,
  INVENTORY,
  STAGED_PDF,
  THUMB_A
} from '../dataFixtures'

const FACTS = new Map<string, CaptureFacts>([
  ['cap-a', { url: 'https://example.com/page', lastVerifiedStatus: 'tampered' }],
  ['cap-legacy', { url: 'https://old.example.org/', lastVerifiedStatus: 'legacy' }]
])
const CONTEXT: RowContext = { captures: FACTS }

const ids = (rows: { id: string }[]) => rows.map((row) => row.id)
const rows = (key: Parameters<typeof rowsForNode>[1]) =>
  rowsForNode(INVENTORY, key, CONTEXT).map((row) => toArtifactRow(row, INVENTORY, CONTEXT))

describe('toArtifactRow', () => {
  it('cites the Exhibit a row belongs to, its parent for a made file, and none for a pooled one', () => {
    const exhibit = (row: InventoryRow) => toArtifactRow(row, INVENTORY, CONTEXT).exhibit
    expect([CAPTURE_A, CAPTURE_LEGACY, THUMB_A, STAGED_PDF].map(exhibit)).toEqual([
      '1',
      '2',
      '1',
      ''
    ])
    expect(exhibit({ ...THUMB_A, parentExhibitId: 'gone' })).toBe('')
  })

  it('cites a Shared Case row by its prefixed citation (#1510)', () => {
    const prefixed = { ...CAPTURE_A, citation: 'NK-1' }
    const inventory = INVENTORY.map((row) => (row.id === 'cap-a' ? prefixed : row))
    expect(toArtifactRow(prefixed, inventory, CONTEXT)).toMatchObject({
      exhibit: 'NK-1',
      citation: 'NK-1'
    })
    expect(toArtifactRow(THUMB_A, inventory, CONTEXT)).toMatchObject({
      exhibit: 'NK-1',
      citation: null
    })
  })

  // X47 (#1332): main marks a row whose number no entry records yet because no operator name
  // is set; the table shows it unnumbered with the reason, never the database's number.
  it('shows an Exhibit waiting on a name as having no number, with the reason', () => {
    const waiting: InventoryExhibitRow = {
      ...CAPTURE_A,
      unnumberedReason: 'operator_name_required'
    }
    const inventory = INVENTORY.map((row) => (row.id === CAPTURE_A.id ? waiting : row))

    const exhibit = toArtifactRow(waiting, inventory, CONTEXT)
    expect(exhibit).toMatchObject({
      exhibit: 'No number',
      exhibitDetail: 'No number yet. Set an operator name in Settings.',
      exhibitNumber: null,
      citation: null
    })
    expect(toArtifactRow(THUMB_A, inventory, CONTEXT).exhibit).toBe('')
    expect(filterRows([exhibit], '1')).toEqual([])
    expect(exhibitLabel(waiting)).toBe('No number')
    expect(exhibitLabel(CAPTURE_A)).toBe('Exhibit 1')
  })

  it('names the kind in the screen’s words, and a made file by what it is', () => {
    const shown = (row: InventoryRow) => {
      const { name, kind } = toArtifactRow(row, INVENTORY, CONTEXT)
      return [name, kind]
    }
    expect(shown(CAPTURE_A)).toEqual(['Example page', 'Capture'])
    expect(shown(THUMB_A)).toEqual(['Thumbnail', 'Made by Birdbrain'])
    expect(shown(STAGED_PDF)).toEqual(['report.pdf', 'PDF'])
  })

  it('gives every file its last check, except an uncommitted one, which no check reads', () => {
    const state = (row: InventoryRow) => toArtifactRow(row, INVENTORY, CONTEXT).check?.state
    expect(state(CAPTURE_A)).toBe('changed')
    expect(state(THUMB_A)).toBe('none')
    const staged = toArtifactRow(STAGED_PDF, INVENTORY, CONTEXT)
    expect(staged).toMatchObject({ staged: true, check: null })
  })

  it('offers a copy of an Exhibit’s stored file alone (#1194)', () => {
    expect([CAPTURE_A, THUMB_A, STAGED_PDF].map(canSaveCopy)).toEqual([true, false, false])
    expect(canSaveCopy({ ...CAPTURE_A, path: null })).toBe(false)
  })
})

// Known answers for the Date cell per row kind (#1552): the capture time wherever one exists, and
// every time named in the tooltip for what it is.
describe('Date known answers', () => {
  const CAPTURED_AT = '2026-09-01T09:58:12.000Z'
  const facts = new Map<string, CaptureFacts>([
    ['cap-a', { url: 'https://example.com/page', capturedAt: CAPTURED_AT }]
  ])
  const DOC: InventoryExhibitRow = {
    ...CAPTURE_A,
    id: 'doc-1',
    kind: 'document',
    origin: 'manual-upload',
    exhibitNumber: 3,
    name: 'report.pdf',
    committedAt: '2026-09-12T08:00:00.000Z'
  }
  const DOC_TEXT: InventoryDerivedFileRow = {
    ...THUMB_A,
    id: 'doc-text',
    parentExhibitId: 'doc-1',
    derivation: 'text',
    name: 'text',
    createdAt: '2026-09-12T08:00:03.000Z'
  }
  const ORPHAN: InventoryDerivedFileRow = { ...THUMB_A, id: 'orphan', parentExhibitId: 'gone' }
  const inventory: InventoryRow[] = [...INVENTORY, DOC, DOC_TEXT, ORPHAN]
  const cell = (row: InventoryRow, captureFacts: CaptureFactsById = facts) => {
    const artifact = toArtifactRow(row, inventory, { captures: captureFacts })
    return [artifact.dateClock, formatStamp(artifact.date), dateTitle(artifact)]
  }

  it('shows a Capture its own capture time, not its commit time', () => {
    expect(cell(CAPTURE_A)).toEqual([
      'captured',
      '2026-09-01 09:58',
      'Captured 2026-09-01 09:58:12 UTC'
    ])
  })

  it('shows a Derived File of a Capture its parent’s capture time, not its creation time', () => {
    expect(cell(THUMB_A)).toEqual([
      'captured',
      '2026-09-01 09:58',
      'Captured 2026-09-01 09:58:12 UTC'
    ])
  })

  it('names the commit time on an Exhibit that has no capture time, and on its Derived Files', () => {
    const committed = ['committed', '2026-09-12 08:00', 'Committed 2026-09-12 08:00:00 UTC']
    expect(cell(DOC)).toEqual(committed)
    expect(cell(DOC_TEXT)).toEqual(committed)
    // A Capture whose facts have not loaded is never given its commit time as
    // a capture time.
    expect(cell(CAPTURE_A, new Map())).toEqual([
      'committed',
      '2026-09-01 10:00',
      'Committed 2026-09-01 10:00:00 UTC'
    ])
  })

  it('names the time an uncommitted file was added', () => {
    expect(cell(STAGED_PDF)).toEqual(['added', '2026-09-10 12:00', 'Added 2026-09-10 12:00:00 UTC'])
  })

  it('names the creation time on a Derived File whose parent is not in the inventory', () => {
    expect(cell(ORPHAN)).toEqual([
      'created',
      '2026-09-01 10:00',
      'Created 2026-09-01 10:00:05 UTC. Its Exhibit was not found in this Case.'
    ])
  })
})

describe('rowsForNode', () => {
  it('shows pooled rows under Uncommitted files and nowhere else (X16)', () => {
    expect(ids(rows('staging'))).toEqual(['staged-1'])
    for (const key of ['data-sources', 'kind:document', 'file-types', 'file-type:PDF'] as const) {
      expect(ids(rows(key))).not.toContain('staged-1')
    }
  })

  it('lists Exhibits alone, and the files made from one under its own node', () => {
    for (const key of ['data-sources', 'kind:capture', 'file-types'] as const) {
      expect(ids(rows(key))).toEqual(['cap-a', 'cap-legacy'])
    }
    expect(ids(rows('file-type:MHTML'))).toEqual(['cap-a'])
    expect(ids(rows('exhibit:cap-a'))).toEqual(['cap-a', 'thumb-a'])
    expect(ids(rows('derived:thumb-a'))).toEqual(['thumb-a'])
  })

  // Another view replaces the table there, so these nodes name no rows and
  // their menu offers no Verify.
  it('names no rows under a node that another view shows', () => {
    for (const key of [
      'summary',
      'manifest-ledger',
      'unreviewed',
      'indicators',
      indicatorCategoryKey('emails'),
      indicatorSubcategoryKey('emails', 'personal')
    ] as const) {
      expect(rows(key)).toEqual([])
    }
  })

  it('lists under Problems a failed check before one that only could not be made', () => {
    const unfiled = { ...CAPTURE_A, id: 'cap-b', exhibitNumber: 1, anchored: false }
    const changed = { ...CAPTURE_A, exhibitNumber: 7 }
    const clean = { ...CAPTURE_A, id: 'cap-c', exhibitNumber: 3 }
    const found = rowsForNode([unfiled, clean, changed], 'integrity-exceptions', CONTEXT)
    expect(ids(found)).toEqual(['cap-a', 'cap-b'])
  })

  it('filters a Selector node to the matched Exhibits and nothing else (X39)', () => {
    const keywordMatches = new Map([['s1', new Set(['cap-legacy'])]])
    const matched = { ...CONTEXT, keywordMatches }
    expect(ids(rowsForNode(INVENTORY, 'keyword:s1', matched))).toEqual(['cap-legacy'])
    expect(rowsForNode(INVENTORY, 'keyword:s9', matched)).toEqual([])
    expect(rowsForNode(INVENTORY, 'keyword:s1', CONTEXT)).toEqual([])
  })
})

describe('listedRows', () => {
  const listed = (key: Parameters<typeof rowsForNode>[1], query: string) =>
    ids(listedRows(INVENTORY, key, CONTEXT, query))

  it('finds in Files a file Birdbrain made, by its hash alone', () => {
    expect(listed('data-sources', '')).toEqual(['cap-a', 'cap-legacy'])
    expect(listed('data-sources', HASH_THUMB)).toEqual(['thumb-a'])
    expect(listed('data-sources', 'thumbnail')).toEqual([])
    expect(listed('kind:capture', HASH_THUMB)).toEqual([])
  })
})

describe('filterRows', () => {
  const all = [...rows('data-sources'), ...rows('derived:thumb-a')]

  it('matches name, kind, hash prefix and Exhibit Number', () => {
    expect(filterRows(all, 'old').map((r) => r.id)).toEqual(['cap-legacy'])
    expect(filterRows(all, 'thumbnail').map((r) => r.id)).toEqual(['thumb-a'])
    expect(filterRows(all, HASH_A.slice(0, 8).toUpperCase()).map((r) => r.id)).toEqual(['cap-a'])
    expect(filterRows(all, 'Exhibit 2').map((r) => r.id)).toEqual(['cap-legacy'])
    expect(filterRows(all, '2').map((r) => r.id)).toEqual(['cap-legacy'])
    expect(filterRows(all, 'Captures').map((r) => r.id)).toEqual(['cap-a', 'cap-legacy'])
    // By the screen's word and by the stored one.
    const pooled = rows('staging')
    expect(ids(filterRows(pooled, 'pdf'))).toEqual(['staged-1'])
    expect(ids(filterRows(pooled, 'document'))).toEqual(['staged-1'])
  })

  it('matches the prefixed citation of a Shared Case row (#1510)', () => {
    const shared = all.map((row) => (row.id === 'cap-a' ? { ...row, citation: 'NK-1' } : row))
    expect(filterRows(shared, 'nk-1').map((r) => r.id)).toEqual(['cap-a'])
    expect(filterRows(shared, 'Exhibit NK-1').map((r) => r.id)).toEqual(['cap-a'])
  })

  it('reads a short hex query as a number, not a hash fragment', () => {
    // Every fixture hash contains a "2"; only Exhibit 2 may answer to it.
    expect(filterRows(all, '2').map((r) => r.id)).toEqual(['cap-legacy'])
    expect(filterRows(all, HASH_A.slice(3, 8))).toEqual([])
    expect(filterRows(all, HASH_A.slice(3, 9)).map((r) => r.id)).toEqual(['cap-a'])
  })

  it('does not search the address or the origin, only the four fields (R21)', () => {
    expect(filterRows(all, 'example.com')).toEqual([])
    expect(filterRows(all, 'extension')).toEqual([])
  })

  it('returns everything for a blank query', () => {
    expect(filterRows(all, '   ')).toBe(all)
  })
})
