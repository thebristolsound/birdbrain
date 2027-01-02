import { describe, it, expect } from 'vitest'
import type {
  ExhibitVerification,
  HashVerification,
  InventoryExhibitRow,
  InventoryRow,
  Selector
} from '@shared/types'
import type { CaseManifestSnapshot } from '@shared/manifestSnapshot'
import {
  VERIFY_DID_NOT_COMPLETE,
  type CheckCounts,
  type RowContext
} from '@renderer/components/data/checkState'
import {
  checkCountsText,
  manifestProblem,
  noProblemsText,
  problemLines,
  selectorLines,
  toDoLines,
  uncheckedText
} from '@renderer/components/data/summaryModel'
import { CAPTURE_A, LEDGER_PDF, STAGED_PDF, THUMB_A } from '../dataFixtures'

const counts = (overrides: Partial<CheckCounts> = {}): CheckCounts => ({
  total: 0,
  problems: 0,
  danger: false,
  matched: 0,
  unchecked: 0,
  madeUnchecked: 0,
  ...overrides
})

type Status = HashVerification['status']

// Captures a, b and so on, each with the result given for it.
function captures(...statuses: (Status | null)[]) {
  const rows = statuses.map((_, n): InventoryExhibitRow => {
    const id = `cap-${n}`
    return { ...CAPTURE_A, id, name: `Page ${n}`, exhibitNumber: n + 1 }
  })
  const context: RowContext = {
    captures: new Map(
      rows.map(({ id }, n) => [id, { lastVerifiedStatus: statuses[n] ?? undefined }])
    )
  }
  return { rows, context }
}

describe('problemLines', () => {
  it('lists nothing for files that matched or were not checked', () => {
    const { rows, context } = captures('verified', null)
    expect(problemLines(rows, context, { valid: true })).toEqual([])
  })

  it('names one file with a problem, and counts several of the same kind', () => {
    const one = captures('tampered', 'verified')
    expect(problemLines(one.rows, one.context, { valid: true })).toEqual([
      {
        id: 'changed',
        tone: 'danger',
        text: 'Page 0',
        detail: 'The stored file does not match its recorded hash',
        target: { row: 'cap-0' }
      }
    ])
    const two = captures('tampered', 'tampered')
    expect(problemLines(two.rows, two.context, { valid: true })).toEqual([
      {
        id: 'changed',
        tone: 'danger',
        text: '2 Exhibits do not match their recorded hashes',
        target: { node: 'integrity-exceptions' }
      }
    ])
  })

  it('names the made file when one Exhibit has a problem in it', () => {
    const { rows, context } = captures('verified')
    const thumb = { ...THUMB_A, exists: false, parentExhibitId: 'cap-0' }
    expect(problemLines([...rows, thumb], context, { valid: true })).toEqual([
      {
        id: 'derived-problem',
        tone: 'danger',
        text: 'Page 0',
        detail: 'Thumbnail: changed or missing',
        target: { row: 'cap-0' }
      }
    ])
  })

  it.each<[Status, string]>([
    ['missing', '2 stored files were missing or could not be read when last checked'],
    ['chain-broken', 'The Manifest does not confirm 2 Exhibits'],
    ['legacy', '2 Exhibits have no Manifest entry'],
    ['verifier-too-old', 'This version of Birdbrain cannot check 2 Exhibits']
  ])('words two Exhibits whose stored result is %s', (status, words) => {
    const { rows, context } = captures(status, status)
    expect(problemLines(rows, context, { valid: true }).map(({ text }) => text)).toEqual([words])
  })

  it('words two Exhibits for a problem that is not a stored result', () => {
    const { rows, context } = captures('verified', 'verified')
    const text = (listed: InventoryRow[], known: RowContext) =>
      problemLines(listed, known, { valid: true }).map((line) => line.text)
    // The same result of this session for each Exhibit.
    const session = (result: Partial<ExhibitVerification>): RowContext => ({
      captures: new Map(),
      verifications: new Map(
        rows.map(({ id }) => [
          id,
          {
            checkedAt: '2026-12-01T10:00:00.000Z',
            result: {
              exhibitId: id,
              caseId: 'case1',
              kind: 'capture',
              status: 'verified',
              ...result
            }
          }
        ])
      )
    })
    const gone = { exists: false }
    expect(
      text(
        rows.map((row) => ({ ...row, ...gone })),
        context
      )
    ).toEqual(['2 stored files are not on disk'])
    const thumbs = rows.map(({ id }) => ({
      ...THUMB_A,
      ...gone,
      id: `thumb-${id}`,
      parentExhibitId: id
    }))
    expect(text([...rows, ...thumbs], context)).toEqual([
      '2 Exhibits have a changed or missing file that Birdbrain made from them'
    ])
    const threw = { status: 'unsupported', reason: VERIFY_DID_NOT_COMPLETE } as const
    expect(text(rows, session(threw))).toEqual(['2 checks did not finish'])
    const exceptions: ExhibitVerification['exceptions'] = [
      {
        category: 'repeated-exhibit-number',
        exhibitNumber: 1,
        exhibitIds: ['cap-0', 'cap-1'],
        reason: 'r'
      }
    ]
    expect(text(rows, session({ exceptions }))).toEqual([
      '2 Exhibits share an Exhibit number with another'
    ])
  })

  it('counts an Exhibit once, under the first problem it has', () => {
    const { rows, context } = captures('tampered')
    const gone = rows.map((row) => ({ ...row, exists: false, anchored: false }))
    expect(problemLines(gone, context, { valid: true }).map(({ id }) => id)).toEqual([
      'missing-now'
    ])
  })

  // The file can be a teammate's, which is checked against the teammate's own Manifest.
  it.each<[string, CaseManifestSnapshot['chain'] | undefined, string[]]>([
    ['failed', { valid: false, brokenAt: 4, reason: 'hash mismatch' }, ['manifest']],
    [
      'is from a newer version',
      { valid: false, unsupported: { index: 3, supportedSchemaVersion: 3 } },
      ['manifest']
    ],
    ['passed', { valid: true }, []],
    ['was not read', undefined, []]
  ])('keeps a file its Manifest does not confirm when this Manifest %s', (_, chain, first) => {
    const { rows, context } = captures('chain-broken', 'tampered')
    const lines = problemLines(rows, context, chain)
    expect(lines.map(({ id }) => id)).toEqual([...first, 'changed', 'manifest-failed'])
    expect(lines.at(-1)).toMatchObject({ tone: 'danger', text: 'Page 0', target: { row: 'cap-0' } })
  })

  it('warns of a file made by Birdbrain that the Manifest does not confirm', () => {
    const { rows, context } = captures('verified', 'verified')
    const thumbs = rows.map(({ id }) => ({
      ...THUMB_A,
      id: `thumb-${id}`,
      parentExhibitId: id,
      anchored: false
    }))
    expect(problemLines([...rows, thumbs[0]], context, { valid: true })).toEqual([
      {
        id: 'derived-unconfirmed',
        tone: 'warning',
        text: 'Page 0',
        detail: 'Thumbnail: not confirmed by the Manifest',
        target: { row: 'cap-0' }
      }
    ])
    expect(problemLines([...rows, ...thumbs], context, { valid: true })[0].text).toBe(
      '2 Exhibits have a file made by Birdbrain that the Manifest does not confirm'
    )
  })
})

describe('manifestProblem', () => {
  it('is none for a check that passed', () => {
    expect(manifestProblem({ valid: true })).toBeNull()
  })

  it('says where the check failed and why', () => {
    expect(manifestProblem({ valid: false, brokenAt: 4, reason: 'hash mismatch' })).toMatchObject({
      tone: 'danger',
      text: 'The Manifest check failed at entry 4',
      detail: 'Hash mismatch'
    })
    expect(manifestProblem({ valid: false })?.text).toBe('The Manifest check failed')
  })

  it('does not call a Manifest from a newer version failed (X25)', () => {
    const unsupported = { index: 3, supportedSchemaVersion: 3 }
    expect(manifestProblem({ valid: false, unsupported })).toMatchObject({
      tone: 'warning',
      text: 'This version of Birdbrain cannot check the Manifest',
      detail: 'Entry 3 was written by a newer version'
    })
  })
})

describe('toDoLines', () => {
  const ids = (...args: Parameters<typeof toDoLines>) => toDoLines(...args).map(({ id }) => id)

  it('is empty when nothing waits', () => {
    expect(ids([CAPTURE_A], counts({ total: 1, matched: 1 }), 0)).toEqual([])
    // A count that has not been read is not a 0, and is not given as a task either.
    expect(ids([CAPTURE_A], counts({ total: 1, matched: 1 }), null)).toEqual([])
  })

  it('names what waits, each with its route', () => {
    const waiting: InventoryExhibitRow = {
      ...CAPTURE_A,
      unnumberedReason: 'operator_name_required'
    }
    const lines = toDoLines([waiting, STAGED_PDF], counts({ total: 1, unchecked: 1 }), 3)
    expect(lines.map(({ text, target }) => [text, target])).toEqual([
      ['1 file is not committed', { node: 'staging' }],
      ['1 Exhibit has no number. Set an operator name.', { settings: 'operator' }],
      ['3 Captures are unreviewed', { node: 'unreviewed' }],
      ['1 Exhibit has no check result', { node: 'data-sources' }]
    ])
  })
})

describe('selectorLines', () => {
  const selector = (id: string, label = ''): Selector => ({
    id,
    caseId: 'case1',
    pattern: `pattern-${id}`,
    label,
    isRegex: false,
    enabled: true,
    createdAt: '2026-12-01T00:00:00.000Z'
  })

  it('lists the Selectors that matched, most Captures first', () => {
    const lines = selectorLines([selector('a'), selector('b', 'Wallet'), selector('c')], {
      a: 1,
      b: 4,
      c: 0
    })
    expect(lines.map(({ text, aside }) => [text, aside])).toEqual([
      ['Wallet', '4 Captures'],
      ['pattern-a', '1 Capture']
    ])
  })

  it('stops at five and counts the rest', () => {
    const many = ['a', 'b', 'c', 'd', 'e', 'f', 'g'].map((id) => selector(id))
    const lines = selectorLines(many, Object.fromEntries(many.map(({ id }) => [id, 1])))
    expect(lines).toHaveLength(6)
    expect(lines[5]).toMatchObject({
      text: '2 more Selectors with matches',
      target: { node: 'keyword-hits' }
    })
  })

  it('says nothing while the match counts have not been read', () => {
    expect(selectorLines([selector('a')], undefined)).toEqual([])
  })
})

describe('noProblemsText', () => {
  it('speaks only for the files that were checked', () => {
    expect(noProblemsText(counts({ total: 3, matched: 3 }), false)).toBe(
      'All 3 Exhibits matched their recorded hashes when last checked.'
    )
    expect(noProblemsText(counts({ total: 1, matched: 1 }), false)).toBe(
      'The Exhibit in this Case matched its recorded hash when last checked.'
    )
    expect(noProblemsText(counts({ total: 3, matched: 1, unchecked: 2 }), false)).toBe(
      '1 of 3 Exhibits matched its recorded hash when last checked.'
    )
    expect(noProblemsText(counts({ total: 3, unchecked: 3 }), false)).toMatch(
      /^No Exhibit has a check result yet\./
    )
  })

  it('says a Case is empty only when it also has no uncommitted file', () => {
    expect(noProblemsText(counts(), false)).toBe(
      'No files in this Case. Capture a page or add a file.'
    )
    expect(noProblemsText(counts(), true)).toBeNull()
  })
})

describe('uncheckedText', () => {
  it('names the Exhibits and the made files that have no result', () => {
    expect(uncheckedText(counts({ matched: 2, unchecked: 1, madeUnchecked: 3 }))).toBe(
      '1 Exhibit has no check result. 3 files made by Birdbrain have no check result.'
    )
    expect(uncheckedText(counts({ matched: 2, madeUnchecked: 1 }))).toBe(
      '1 file made by Birdbrain has no check result.'
    )
    // With no match to qualify, the Exhibits say it.
    expect(uncheckedText(counts({ unchecked: 2, madeUnchecked: 3 }))).toBe(
      '2 Exhibits have no check result.'
    )
    expect(uncheckedText(counts({ matched: 2 }))).toBe('')
  })
})

describe('checkCountsText', () => {
  it('adds up: problems, matches and files with no result', () => {
    expect(checkCountsText(counts({ total: 4, problems: 1, matched: 2, unchecked: 1 }))).toBe(
      '1 of 4 Exhibits has a problem. 2 matched when last checked. 1 Exhibit has no check result.'
    )
    expect(checkCountsText(counts({ total: 2, problems: 2 }))).toBe(
      '2 of 2 Exhibits have a problem.'
    )
  })
})

describe('a committed PDF', () => {
  it('is an Exhibit like any other in the lines', () => {
    const rows = [{ ...LEDGER_PDF, exists: false }]
    expect(problemLines(rows, { captures: new Map() }, { valid: true })[0]).toMatchObject({
      text: 'ledger.pdf',
      detail: 'The stored file is not on disk'
    })
  })
})
