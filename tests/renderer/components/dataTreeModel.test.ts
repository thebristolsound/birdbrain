import { describe, it, expect } from 'vitest'
import {
  buildDataTree,
  DEFAULT_EXPANDED,
  descendantKeys,
  fileTypeOf,
  indicatorCategoryKey,
  indicatorSelection,
  indicatorSubcategoryKey,
  kindLabel,
  kindSingular
} from '@renderer/components/data/dataTreeModel'
import { CAPTURE_A, CAPTURE_LEGACY, INVENTORY, STAGED_PDF, THUMB_A } from '../dataFixtures'

const RESULTS = { keywordHits: 2, integrityExceptions: 1, manifestLedger: 7 }

const INDICATORS = [
  { category: 'Accounts', count: 70 },
  {
    category: 'Tracking Code',
    count: 1,
    subcategories: [{ subcategory: 'Google Tag Manager', count: 1 }]
  }
]

describe('buildDataTree', () => {
  it('renders the five groups with Staging beside Data Sources, never under it', () => {
    const nodes = buildDataTree({ rows: INVENTORY, expanded: new Set(), results: RESULTS })
    expect(nodes.filter((n) => n.group).map((n) => [n.key, n.depth])).toEqual([
      ['data-sources', 0],
      ['staging', 0],
      ['views', 0],
      ['indicators', 0],
      ['results', 0]
    ])
  })

  it('lists the indicator categories under their own group, with subcategories once opened', () => {
    const tracking = indicatorCategoryKey('Tracking Code')
    const nodes = buildDataTree({
      rows: INVENTORY,
      expanded: new Set(['indicators', tracking]),
      results: RESULTS,
      indicators: INDICATORS
    })
    const keys = nodes.map((n) => n.key)
    const gtm = indicatorSubcategoryKey('Tracking Code', 'Google Tag Manager')
    expect(keys.slice(keys.indexOf('indicators'), keys.indexOf('results'))).toEqual([
      'indicators',
      indicatorCategoryKey('Accounts'),
      tracking,
      gtm
    ])
    expect(nodes.find((n) => n.key === 'indicators')).toMatchObject({
      group: true,
      hasChildren: true,
      count: null
    })
    expect(nodes.find((n) => n.key === tracking)).toMatchObject({
      label: 'Tracking Code',
      depth: 1,
      count: 1,
      hasChildren: true
    })
    expect(nodes.find((n) => n.key === gtm)).toMatchObject({
      label: 'Google Tag Manager',
      depth: 2,
      count: 1
    })
    // A category opened before its subcategories have been read shows none.
    const loading = buildDataTree({
      rows: INVENTORY,
      expanded: new Set(['indicators', indicatorCategoryKey('Accounts')]),
      results: RESULTS,
      indicators: INDICATORS
    })
    expect(loading.filter((n) => n.depth === 2)).toEqual([])
    // Results no longer holds Indicators.
    expect(keys.slice(keys.indexOf('results'))).not.toContain('indicators')
  })

  it('reads the Indicators view selection back out of a node key, whatever the names hold', () => {
    expect(indicatorSelection('indicators')).toEqual({ category: null, subcategory: null })
    expect(indicatorSelection(indicatorCategoryKey('a/b:c'))).toEqual({
      category: 'a/b:c',
      subcategory: null
    })
    expect(indicatorSelection(indicatorSubcategoryKey('a/b', 'c/d'))).toEqual({
      category: 'a/b',
      subcategory: 'c/d'
    })
    expect(indicatorSelection('results')).toBeNull()
  })

  it('counts every selectable row and no group head: file types and the Results nodes', () => {
    const nodes = buildDataTree({
      rows: INVENTORY,
      expanded: new Set([...DEFAULT_EXPANDED, 'file-types']),
      results: RESULTS
    })
    const count = (key: string) => nodes.find((n) => n.key === key)?.count
    // The mock draws no count on a group eyebrow (#1552); the four heads
    // carried one before, which was the superseded design.
    for (const group of ['data-sources', 'staging', 'views', 'indicators', 'results']) {
      expect(count(group)).toBeNull()
    }
    // Two Captures and one thumbnail are anchored rows; the pooled PDF is not,
    // and no file-type count includes it (X16).
    expect(count('file-types')).toBe(3)
    expect(count('file-type:MHTML')).toBe(1)
    expect(nodes.find((n) => n.key === 'file-type:PDF')).toBeUndefined()
    expect(count('keyword-hits')).toBe(2)
    expect(count('integrity-exceptions')).toBe(1)
    expect(count('manifest-ledger')).toBe(7)
  })

  // The unreviewed view (docs/plans/2026-10-09-case-retrieval-first-slice.md, D8, Ruling 1):
  // last under Views, so it sits directly above Indicators.
  it('puts Unreviewed Captures last under Views, its count absent until the view reports', () => {
    const viewsOnly = (unreviewed?: number | null, expanded = ['views']) => {
      const nodes = buildDataTree({
        rows: INVENTORY,
        expanded: new Set(expanded),
        results: { ...RESULTS, unreviewed }
      })
      const keys = nodes.map((n) => n.key)
      return { nodes, keys, row: nodes.find((n) => n.key === 'unreviewed') }
    }
    const { keys, row } = viewsOnly()
    expect(keys.slice(keys.indexOf('views'), keys.indexOf('indicators') + 1)).toEqual([
      'views',
      'file-types',
      'unreviewed',
      'indicators'
    ])
    expect(row).toMatchObject({
      label: 'Unreviewed Captures',
      depth: 1,
      group: false,
      hasChildren: false,
      count: null
    })
    expect(viewsOnly(null).row?.count).toBeNull()
    expect(viewsOnly(631).row?.count).toBe(631)
    expect(viewsOnly(0).row?.count).toBe(0)
    // With File Types open, the row follows its file types.
    const open = viewsOnly(4, ['views', 'file-types']).keys
    expect(open[open.indexOf('indicators') - 1]).toBe('unreviewed')
    expect(open[open.indexOf('unreviewed') - 1]).toMatch(/^file-type:/)
    // Collapsed with Views.
    expect(viewsOnly(4, []).row).toBeUndefined()
  })

  it('groups Data Sources by kind with Derived Files as child rows and no raw/derived folders', () => {
    const nodes = buildDataTree({
      rows: INVENTORY,
      expanded: new Set(['data-sources', 'kind:capture', `exhibit:${CAPTURE_A.id}`]),
      results: RESULTS
    })
    const keys = nodes.map((n) => n.key)
    expect(keys).toContain('kind:capture')
    expect(keys.indexOf(`exhibit:${CAPTURE_A.id}`)).toBeGreaterThan(keys.indexOf('kind:capture'))
    expect(keys.indexOf(`derived:${THUMB_A.id}`)).toBe(keys.indexOf(`exhibit:${CAPTURE_A.id}`) + 1)
    expect(keys).toContain(`exhibit:${CAPTURE_LEGACY.id}`)
    expect(keys.some((k) => /raw|derived-folder/.test(k))).toBe(false)
    // The Captures subgroup counts its Exhibits and their Derived Files.
    expect(nodes.find((n) => n.key === 'kind:capture')?.count).toBe(3)
    expect(nodes.find((n) => n.key === `exhibit:${CAPTURE_A.id}`)?.count).toBe(2)
  })

  it('never lists a pooled row under Data Sources', () => {
    const nodes = buildDataTree({
      rows: INVENTORY,
      expanded: new Set(['data-sources', 'kind:document', 'kind:capture']),
      results: RESULTS
    })
    expect(nodes.map((n) => n.key)).not.toContain(`exhibit:${STAGED_PDF.id}`)
    expect(nodes.map((n) => n.key)).not.toContain('kind:document')
  })

  it('marks Integrity Exceptions with the alert only when there are exceptions', () => {
    const with1 = buildDataTree({ rows: INVENTORY, expanded: DEFAULT_EXPANDED, results: RESULTS })
    expect(with1.find((n) => n.key === 'integrity-exceptions')?.alert).toBe(true)
    const none = buildDataTree({
      rows: INVENTORY,
      expanded: DEFAULT_EXPANDED,
      results: { ...RESULTS, integrityExceptions: 0 }
    })
    expect(none.find((n) => n.key === 'integrity-exceptions')?.alert).toBe(false)
  })

  it('reports a count it does not own as null rather than 0', () => {
    const nodes = buildDataTree({
      rows: INVENTORY,
      expanded: DEFAULT_EXPANDED,
      results: {
        keywordHits: null,
        integrityExceptions: null,
        manifestLedger: null
      }
    })
    expect(nodes.find((n) => n.key === 'integrity-exceptions')?.count).toBeNull()
    expect(nodes.find((n) => n.key === 'integrity-exceptions')?.alert).toBe(false)
  })

  it('lists one Keyword Hits child per Selector with its match count (X39)', () => {
    const nodes = buildDataTree({
      rows: INVENTORY,
      expanded: new Set(['results', 'keyword-hits']),
      results: RESULTS,
      keywordHits: [
        { selectorId: 's1', label: 'proton.me', count: 3 },
        { selectorId: 's2', label: 'bc1q', count: 0 }
      ]
    })
    const keys = nodes.map((n) => n.key)
    expect(keys.indexOf('keyword:s1')).toBe(keys.indexOf('keyword-hits') + 1)
    expect(nodes.find((n) => n.key === 'keyword:s1')).toMatchObject({
      label: 'proton.me',
      depth: 2,
      count: 3
    })
    expect(nodes.find((n) => n.key === 'keyword-hits')?.hasChildren).toBe(true)
    // Collapsed by default: no children until the node is opened.
    const closed = buildDataTree({
      rows: INVENTORY,
      expanded: new Set(['results']),
      results: RESULTS,
      keywordHits: [{ selectorId: 's1', label: 'proton.me', count: 3 }]
    })
    expect(closed.map((n) => n.key)).not.toContain('keyword:s1')
  })

  it('reports a keyword whose matches were not read as null rather than 0 (#683)', () => {
    const nodes = buildDataTree({
      rows: INVENTORY,
      expanded: new Set(['results', 'keyword-hits']),
      results: { ...RESULTS, keywordHits: null },
      keywordHits: [{ selectorId: 's1', label: 'proton.me', count: null }]
    })
    expect(nodes.find((n) => n.key === 'keyword-hits')?.count).toBeNull()
    expect(nodes.find((n) => n.key === 'keyword:s1')?.count).toBeNull()
  })

  it('marks a category whose subcategories failed to load only while it is open (#683)', () => {
    const emails = indicatorCategoryKey('emails')
    const failure = { what: 'subcategories', error: new Error('locked'), onRetry: () => {} }
    const failureWith = (expanded: string[]) =>
      buildDataTree({
        rows: INVENTORY,
        expanded: new Set(expanded),
        results: RESULTS,
        indicators: [{ category: 'emails', count: 1, failure }]
      }).find((n) => n.key === emails)?.failure
    expect(failureWith(['indicators', emails])).toBe(failure)
    expect(failureWith(['indicators'])).toBeUndefined()
  })

  it('hides a collapsed subtree', () => {
    const nodes = buildDataTree({ rows: INVENTORY, expanded: new Set(), results: RESULTS })
    expect(nodes.map((n) => n.key)).toEqual([
      'data-sources',
      'staging',
      'views',
      'indicators',
      'results'
    ])
  })
})

describe('descendantKeys', () => {
  it('walks each group and node kind', () => {
    expect(descendantKeys(INVENTORY, 'kind:capture')).toEqual([
      `exhibit:${CAPTURE_A.id}`,
      `derived:${THUMB_A.id}`,
      `exhibit:${CAPTURE_LEGACY.id}`
    ])
    expect(descendantKeys(INVENTORY, 'views')).toEqual([
      'file-types',
      'file-type:MHTML',
      'file-type:HTML',
      'file-type:JPG',
      'unreviewed'
    ])
    expect(descendantKeys(INVENTORY, 'file-types')).toEqual([
      'file-type:MHTML',
      'file-type:HTML',
      'file-type:JPG'
    ])
    expect(descendantKeys(INVENTORY, 'results')).toEqual([
      'keyword-hits',
      'integrity-exceptions',
      'manifest-ledger'
    ])
    expect(descendantKeys(INVENTORY, 'indicators', ['Accounts', 'Tracking Code'])).toEqual([
      indicatorCategoryKey('Accounts'),
      indicatorCategoryKey('Tracking Code')
    ])
  })

  it('walks kinds, Exhibits and Derived Files under Data Sources', () => {
    expect(descendantKeys(INVENTORY, 'data-sources')).toEqual([
      'kind:capture',
      `exhibit:${CAPTURE_A.id}`,
      `derived:${THUMB_A.id}`,
      `exhibit:${CAPTURE_LEGACY.id}`
    ])
    expect(descendantKeys(INVENTORY, `exhibit:${CAPTURE_A.id}`)).toEqual([`derived:${THUMB_A.id}`])
    expect(descendantKeys(INVENTORY, 'staging')).toEqual([])
  })
})

describe('labels', () => {
  it('names the known kinds and pluralizes an unknown one', () => {
    expect(kindLabel('capture')).toBe('Captures')
    expect(kindLabel('attachment')).toBe('Attachments')
    expect(kindLabel('recording')).toBe('Recordings')
    expect(kindSingular('capture')).toBe('Capture')
    expect(kindSingular('attachment')).toBe('Attachment')
  })

  it('sorts the ruling’s kinds first and an unknown kind after them by name', () => {
    const mixed = [
      { ...CAPTURE_A, id: 'r1', kind: 'recording', exhibitNumber: 3 },
      { ...CAPTURE_A, id: 'a1', kind: 'attachment', exhibitNumber: 4 },
      CAPTURE_A
    ]
    const nodes = buildDataTree({
      rows: mixed,
      expanded: new Set(['data-sources']),
      results: RESULTS
    })
    expect(nodes.filter((n) => n.key.startsWith('kind:')).map((n) => n.key)).toEqual([
      'kind:capture',
      'kind:attachment',
      'kind:recording'
    ])
  })

  it('types a row by its stored extension and says so when there is no file', () => {
    expect(fileTypeOf(CAPTURE_A)).toBe('MHTML')
    expect(fileTypeOf(THUMB_A)).toBe('JPG')
    expect(fileTypeOf({ ...CAPTURE_A, path: null })).toBe('No file')
    expect(fileTypeOf({ ...CAPTURE_A, path: 'case1/blob' })).toBe('No extension')
  })
})
