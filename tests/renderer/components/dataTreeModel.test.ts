import { describe, it, expect } from 'vitest'
import {
  buildDataTree,
  DEFAULT_EXPANDED,
  derivedFilesOf,
  derivedName,
  descendantKeys,
  fileTypeOf,
  indicatorCategoryKey,
  indicatorSelection,
  indicatorSubcategoryKey,
  kindLabel,
  kindSingular,
  type ResultCounts
} from '@renderer/components/data/dataTreeModel'
import { CAPTURE_A, CAPTURE_LEGACY, INVENTORY, STAGED_PDF, THUMB_A } from '../dataFixtures'

const RESULTS: ResultCounts = { problems: { count: 1, alert: 'danger' }, manifestLedger: 7 }

const TOP_LEVEL = [
  'summary',
  'data-sources',
  'integrity-exceptions',
  'staging',
  'unreviewed',
  'keyword-hits',
  'indicators',
  'manifest-ledger'
]

const INDICATORS = [
  { category: 'Accounts', count: 70 },
  {
    category: 'Tracking Code',
    count: 1,
    subcategories: [{ subcategory: 'Google Tag Manager', count: 1 }]
  }
]

describe('buildDataTree', () => {
  it('starts with Summary and keeps Uncommitted files beside Files, never under it', () => {
    const nodes = buildDataTree({ rows: INVENTORY, expanded: new Set(), results: RESULTS })
    expect(nodes.map((n) => n.key)).toEqual(TOP_LEVEL)
    expect(nodes.every((n) => n.depth === 0)).toBe(true)
    expect(nodes.map((n) => n.label)).toEqual([
      'Summary',
      'Files',
      'Problems',
      'Uncommitted files',
      'Unreviewed Captures',
      'Selector matches',
      'Extracted data',
      'Manifest'
    ])
  })

  it('lists the extracted data categories, with subcategories once opened', () => {
    const tracking = indicatorCategoryKey('Tracking Code')
    const nodes = buildDataTree({
      rows: INVENTORY,
      expanded: new Set(['indicators', tracking]),
      results: RESULTS,
      indicators: INDICATORS
    })
    const keys = nodes.map((n) => n.key)
    const gtm = indicatorSubcategoryKey('Tracking Code', 'Google Tag Manager')
    expect(keys.slice(keys.indexOf('indicators'), keys.indexOf('manifest-ledger'))).toEqual([
      'indicators',
      indicatorCategoryKey('Accounts'),
      tracking,
      gtm
    ])
    expect(nodes.find((n) => n.key === 'indicators')).toMatchObject({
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
    expect(indicatorSelection('summary')).toBeNull()
  })

  it('counts Exhibits alone: not the files made from them, and not the uncommitted ones', () => {
    const nodes = buildDataTree({
      rows: INVENTORY,
      expanded: new Set([...DEFAULT_EXPANDED, 'kind:capture', 'file-types']),
      results: RESULTS
    })
    const count = (key: string) => nodes.find((n) => n.key === key)?.count
    // Two Captures. The thumbnail and the pooled PDF are neither (X16).
    expect(count('data-sources')).toBe(2)
    expect(count('kind:capture')).toBe(2)
    expect(count('file-type:MHTML')).toBe(1)
    expect(count('file-type:HTML')).toBe(1)
    for (const type of ['PDF', 'JPG']) {
      expect(nodes.find((n) => n.key === `file-type:${type}`)).toBeUndefined()
    }
    expect(count('staging')).toBe(1)
    expect(count('integrity-exceptions')).toBe(1)
    expect(count('manifest-ledger')).toBe(7)
    // One that no count belongs to shows none.
    for (const key of ['summary', `exhibit:${CAPTURE_A.id}`, 'file-types', 'keyword-hits']) {
      expect(count(key)).toBeNull()
    }
  })

  it('gives Unreviewed Captures a count once its view reports', () => {
    const row = (unreviewed?: number | null) =>
      buildDataTree({
        rows: INVENTORY,
        expanded: new Set(),
        results: { ...RESULTS, unreviewed }
      }).find((n) => n.key === 'unreviewed')
    expect(row()).toMatchObject({ label: 'Unreviewed Captures', hasChildren: false, count: null })
    expect(row(null)?.count).toBeNull()
    expect(row(631)?.count).toBe(631)
    expect(row(0)?.count).toBe(0)
  })

  it('groups Files by kind, with the files Birdbrain made under their Exhibit', () => {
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
    expect(nodes.find((n) => n.key === `derived:${THUMB_A.id}`)?.label).toBe('Thumbnail')
    // The same files by type are at the end of Files, closed.
    expect(keys[keys.indexOf('integrity-exceptions') - 1]).toBe('file-types')
  })

  it('never lists an uncommitted file under Files', () => {
    const nodes = buildDataTree({
      rows: INVENTORY,
      expanded: new Set(['data-sources', 'kind:document', 'kind:capture']),
      results: RESULTS
    })
    expect(nodes.map((n) => n.key)).not.toContain(`exhibit:${STAGED_PDF.id}`)
    expect(nodes.map((n) => n.key)).not.toContain('kind:document')
  })

  it('marks Problems with the tone it is given, and never says 0', () => {
    const problems = (value: ResultCounts['problems']) => {
      const nodes = buildDataTree({
        rows: INVENTORY,
        expanded: DEFAULT_EXPANDED,
        results: { ...RESULTS, problems: value }
      })
      const { count, alert } = nodes.find((n) => n.key === 'integrity-exceptions')!
      return { count, alert }
    }
    expect(problems({ count: 2, alert: 'danger' })).toEqual({ count: 2, alert: 'danger' })
    expect(problems({ count: 2, alert: null })).toEqual({ count: 2, alert: null })
    // A Manifest that cannot be checked is a problem of no file.
    expect(problems({ count: 0, alert: 'warning' })).toEqual({ count: null, alert: 'warning' })
    // No problem found is not the same as every file checked.
    expect(problems({ count: 0, alert: null })).toEqual({ count: null, alert: null })
    expect(problems(null)).toEqual({ count: null, alert: null })
  })

  it('shows no count on Uncommitted files when there are none', () => {
    const nodes = buildDataTree({ rows: [CAPTURE_A], expanded: new Set(), results: RESULTS })
    expect(nodes.find((n) => n.key === 'staging')?.count).toBeNull()
  })

  it('lists one child per Selector under Selector matches with its match count (X39)', () => {
    const nodes = buildDataTree({
      rows: INVENTORY,
      expanded: new Set(['keyword-hits']),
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
      depth: 1,
      count: 3
    })
    expect(nodes.find((n) => n.key === 'keyword-hits')?.hasChildren).toBe(true)
    // Collapsed by default: no children until the node is opened.
    const closed = buildDataTree({
      rows: INVENTORY,
      expanded: new Set<string>(),
      results: RESULTS,
      keywordHits: [{ selectorId: 's1', label: 'proton.me', count: 3 }]
    })
    expect(closed.map((n) => n.key)).not.toContain('keyword:s1')
  })

  it('reports a keyword whose matches were not read as null rather than 0 (#683)', () => {
    const nodes = buildDataTree({
      rows: INVENTORY,
      expanded: new Set(['keyword-hits']),
      results: RESULTS,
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
})

describe('descendantKeys', () => {
  it('walks what each node can show', () => {
    const captures = [
      `exhibit:${CAPTURE_A.id}`,
      `derived:${THUMB_A.id}`,
      `exhibit:${CAPTURE_LEGACY.id}`
    ]
    const types = ['file-type:MHTML', 'file-type:HTML']
    expect(descendantKeys(INVENTORY, 'kind:capture')).toEqual(captures)
    expect(descendantKeys(INVENTORY, 'file-types')).toEqual(types)
    expect(descendantKeys(INVENTORY, 'data-sources')).toEqual([
      'kind:capture',
      ...captures,
      'file-types',
      ...types
    ])
    expect(descendantKeys(INVENTORY, `exhibit:${CAPTURE_A.id}`)).toEqual([`derived:${THUMB_A.id}`])
    expect(descendantKeys(INVENTORY, 'staging')).toEqual([])
    expect(descendantKeys(INVENTORY, 'indicators', ['Accounts', 'Tracking Code'])).toEqual([
      indicatorCategoryKey('Accounts'),
      indicatorCategoryKey('Tracking Code')
    ])
  })
})

describe('labels', () => {
  it('names the known kinds and pluralizes an unknown one', () => {
    expect(kindLabel('capture')).toBe('Captures')
    expect(kindLabel('attachment')).toBe('Other files')
    expect(kindLabel('recording')).toBe('Recordings')
    expect(kindSingular('capture')).toBe('Capture')
    expect(kindSingular('attachment')).toBe('Other file')
    expect(kindLabel('document')).toBe('PDFs')
    expect(kindSingular('recording')).toBe('Recording')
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
    expect(fileTypeOf({ ...CAPTURE_A, path: null })).toBe('No stored file')
    expect(fileTypeOf({ ...CAPTURE_A, path: 'case1/blob' })).toBe('No extension')
  })
  it('names the files Birdbrain makes, and shows one it does not know as stored', () => {
    expect(
      ['text', 'pdf-metadata', 'exif', 'transform:maigret-ndjson.v1', 'hologram'].map(derivedName)
    ).toEqual(['Extracted text', 'PDF metadata', 'EXIF data', 'Tool report list', 'hologram'])
  })
})

describe('derivedFilesOf', () => {
  it('gives the files made from one Exhibit, and none for another', () => {
    expect(derivedFilesOf(INVENTORY, CAPTURE_A.id)).toEqual([THUMB_A])
    expect(derivedFilesOf(INVENTORY, CAPTURE_LEGACY.id)).toEqual([])
    expect(derivedFilesOf([CAPTURE_A], CAPTURE_A.id)).toEqual([])
  })
})
