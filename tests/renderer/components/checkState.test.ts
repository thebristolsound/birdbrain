import { describe, it, expect } from 'vitest'
import type { ExhibitVerification, InventoryExhibitRow, InventoryRow } from '@shared/types'
import {
  checkCounts,
  checkFindings,
  checkLabel,
  checkSentence,
  checkTone,
  derivedFinding,
  VERIFY_DID_NOT_COMPLETE,
  type CaptureFacts,
  type CheckState,
  type RowContext
} from '@renderer/components/data/checkState'
import { CAPTURE_A, CAPTURE_LEGACY, INVENTORY, LEDGER_PDF, THUMB_A } from '../dataFixtures'

const AT = '2026-12-01T10:00:00.000Z'
const LATER = '2026-12-01T11:00:00.000Z'

const session = (overrides: Partial<ExhibitVerification> = {}, checkedAt = AT): RowContext => ({
  captures: new Map(),
  verifications: new Map([
    [
      'cap-a',
      {
        checkedAt,
        result: {
          exhibitId: 'cap-a',
          caseId: 'case1',
          kind: 'capture',
          status: 'verified',
          ...overrides
        }
      }
    ]
  ])
})
const stored = (facts: CaptureFacts): RowContext => ({ captures: new Map([['cap-a', facts]]) })

const states = (row: InventoryExhibitRow, context: RowContext, rows: InventoryRow[] = [row]) =>
  checkFindings(row, rows, context).map(({ state }) => state)

const thumbIs = (status: 'verified' | 'tampered' | 'missing' | 'unverified') =>
  session({ derived: [{ derivedFileId: 'thumb-a', derivation: 'thumbnail', status }] })

describe('checkFindings', () => {
  // One outcome of `exhibits:verify` for each state: none is dropped or read as a match.
  it.each<[ExhibitVerification['status'], CheckState, 'danger' | 'warning' | null]>([
    ['verified', 'matched', null],
    ['tampered', 'changed', 'danger'],
    ['missing', 'missing', 'danger'],
    ['chain-broken', 'manifest-failed', 'danger'],
    ['legacy', 'no-entry', 'warning'],
    ['verifier-too-old', 'cannot-check', 'warning'],
    ['unsupported', 'cannot-check', 'warning']
  ])('reads %s as %s', (status, state, tone) => {
    const [finding] = checkFindings(CAPTURE_A, [CAPTURE_A], session({ status }))
    expect(finding.state).toBe(state)
    expect(checkTone(finding)).toBe(tone)
    expect(states(CAPTURE_A, stored({ lastVerifiedStatus: status as 'verified' }))).toEqual([state])
  })

  it('tells a check that did not finish from one that could not be made', () => {
    const reason = VERIFY_DID_NOT_COMPLETE
    expect(states(CAPTURE_A, session({ status: 'unsupported', reason }))).toEqual(['unfinished'])
    // The same words on another outcome are not read.
    expect(states(CAPTURE_A, session({ status: 'tampered', reason }))).toEqual(['changed'])
  })

  it('has no result for an Exhibit nothing checked, and does not call it a match', () => {
    const findings = checkFindings(CAPTURE_A, [CAPTURE_A], session({ exhibitId: 'x' }))
    expect(findings).toHaveLength(1)
    const none: RowContext = { captures: new Map() }
    expect(states(CAPTURE_A, none)).toEqual(['none'])
    expect(checkTone(checkFindings(CAPTURE_A, [CAPTURE_A], none)[0])).toBeNull()
  })

  it('takes the newer of this session and the stored result', () => {
    const both = (lastVerifiedAt: string | undefined): RowContext => ({
      ...session({ status: 'tampered' }, AT),
      captures: new Map([['cap-a', { lastVerifiedStatus: 'verified', lastVerifiedAt }]])
    })
    expect(states(CAPTURE_A, both(LATER))).toEqual(['matched'])
    expect(states(CAPTURE_A, both('2026-12-01T09:00:00.000Z'))).toEqual(['changed'])
    // A stored result with no time never hides this session's.
    expect(states(CAPTURE_A, both(undefined))).toEqual(['changed'])
  })

  it('puts a file that is gone before the last result, and drops a match it can no longer have', () => {
    const gone = { ...CAPTURE_A, exists: false }
    expect(states(gone, session())).toEqual(['missing-now'])
    expect(states(gone, session({ status: 'missing' }))).toEqual(['missing-now'])
    expect(states(gone, session({ status: 'tampered' }))).toEqual(['missing-now', 'changed'])
    // Nothing recorded is not a file that went missing.
    expect(states({ ...gone, path: null }, session())).toEqual(['matched'])
  })

  it('reports an Exhibit with no Manifest entry, whatever its last result', () => {
    const unfiled = { ...CAPTURE_A, anchored: false }
    expect(states(unfiled, session())).toEqual(['no-entry'])
    expect(states(unfiled, session({ status: 'tampered' }))).toEqual(['changed', 'no-entry'])
    const legacy = stored({})
    expect(states(CAPTURE_LEGACY, legacy)).toEqual(['missing-now', 'no-entry'])
  })

  it('reports a repeated Exhibit number on a file that matched (X48)', () => {
    const context = session({
      exceptions: [
        {
          category: 'repeated-exhibit-number',
          exhibitNumber: 3,
          exhibitIds: ['gone', 'cap-a'],
          reason: 'Integrity Exception: Exhibit Number 3 is assigned to 2 exhibits'
        }
      ]
    })
    const [finding] = checkFindings(CAPTURE_A, [CAPTURE_A], context)
    expect(finding).toMatchObject({
      state: 'repeated-number',
      repeated: { number: 3, others: 1 }
    })
    expect(checkSentence(finding, CAPTURE_A)).toBe(
      'Exhibit number 3 is also used by another Exhibit.'
    )
  })

  it('reports a changed or missing file made from it, by name', () => {
    for (const status of ['tampered', 'missing'] as const) {
      const [finding] = checkFindings(CAPTURE_A, INVENTORY, thumbIs(status))
      expect(finding).toMatchObject({ state: 'derived-problem', derived: ['Thumbnail'] })
      expect(checkLabel(finding)).toBe('Thumbnail problem')
      expect(checkSentence(finding, CAPTURE_A)).toBe(
        'Thumbnail, made from this file, is changed or missing. Checked 2026-12-01 10:00 UTC.'
      )
    }
    expect(states(CAPTURE_A, thumbIs('verified'), INVENTORY)).toEqual(['matched'])
  })

  it('reports a file made from it that the Manifest does not confirm', () => {
    const [finding] = checkFindings(CAPTURE_A, INVENTORY, thumbIs('unverified'))
    expect(finding).toMatchObject({ state: 'derived-unconfirmed', derived: ['Thumbnail'] })
    expect(checkTone(finding)).toBe('warning')
    expect(checkLabel(finding)).toBe('Thumbnail not confirmed')
    expect(checkSentence(finding, CAPTURE_A)).toBe(
      'The Manifest does not confirm Thumbnail, made from this file.'
    )
    const unfiled = [CAPTURE_A, { ...THUMB_A, anchored: false }]
    expect(states(CAPTURE_A, stored({ lastVerifiedStatus: 'verified' }), unfiled)).toEqual([
      'derived-unconfirmed'
    ])
    // An Exhibit that is itself not confirmed says it once.
    expect(states(CAPTURE_A, stored({ lastVerifiedStatus: 'chain-broken' }), unfiled)).toEqual([
      'manifest-failed'
    ])
    expect(states(CAPTURE_A, stored({ lastVerifiedStatus: 'tampered' }), unfiled)).toEqual([
      'changed',
      'derived-unconfirmed'
    ])
  })

  it('counts the other Exhibits of a repeated number when an import renamed this one', () => {
    const context = session({
      exceptions: [
        {
          category: 'repeated-exhibit-number',
          exhibitNumber: 3,
          exhibitIds: ['id-before-import', 'other'],
          reason: 'r'
        }
      ]
    })
    expect(checkFindings(CAPTURE_A, [CAPTURE_A], context)[0].repeated).toEqual({
      number: 3,
      others: 1
    })
  })
})

describe('derivedFinding', () => {
  it('reads the file’s own outcome, and infers nothing from its Exhibit (X36)', () => {
    const state = (context: RowContext) => derivedFinding(THUMB_A, context).state
    expect(state(thumbIs('verified'))).toBe('matched')
    expect(state(thumbIs('tampered'))).toBe('changed')
    expect(state(thumbIs('missing'))).toBe('missing')
    expect(state(thumbIs('unverified'))).toBe('no-entry')
    expect(state(session())).toBe('none')
    expect(state(stored({ lastVerifiedStatus: 'verified' }))).toBe('none')
    expect(derivedFinding({ ...THUMB_A, exists: false }, thumbIs('verified')).state).toBe(
      'missing-now'
    )
    expect(derivedFinding({ ...THUMB_A, anchored: false }, stored({})).state).toBe('no-entry')
  })

  it('says the Manifest does not confirm it when that is why it was not checked', () => {
    const context = session({
      status: 'chain-broken',
      derived: [
        {
          derivedFileId: 'thumb-a',
          derivation: 'thumbnail',
          status: 'unverified',
          unanchoredCause: 'chain-unverified'
        }
      ]
    })
    expect(derivedFinding(THUMB_A, context).state).toBe('manifest-failed')
  })
})

describe('the words of a check', () => {
  // The table and the details word each state by themselves, so each is pinned here.
  it.each<[CheckState, string, string]>([
    ['missing-now', 'Missing', 'The stored file is not on disk at case1/cap-a.mhtml.'],
    [
      'missing',
      'Missing',
      'The stored file was missing or could not be read when checked, 2026-12-01 10:00 UTC.'
    ],
    [
      'changed',
      'Changed',
      'A stored file of this Capture does not match its recorded hash. Checked 2026-12-01 10:00 UTC.'
    ],
    [
      'manifest-failed',
      'Manifest check failed',
      'The Manifest does not confirm this file. Checked 2026-12-01 10:00 UTC.'
    ],
    ['unfinished', 'Did not finish', 'The last check did not finish. Verify it again.'],
    [
      'no-entry',
      'No Manifest entry',
      'No Manifest entry, so the Manifest does not confirm this file.'
    ],
    ['cannot-check', 'Cannot check', 'This version of Birdbrain cannot check this file.'],
    ['matched', 'Matched', 'Matched its recorded hash when last checked, 2026-12-01 10:00 UTC.']
  ])('words %s in the table and in the details', (state, label, sentence) => {
    const finding = { state, checkedAt: AT }
    expect(checkLabel(finding)).toBe(label)
    expect(checkSentence(finding, CAPTURE_A)).toBe(sentence)
  })

  it('leaves the time out of a missing file’s sentence when none is stored', () => {
    expect(checkSentence({ state: 'missing' }, CAPTURE_A)).toBe(
      'The stored file was missing or could not be read when last checked.'
    )
  })

  it('words a repeated number, and several files made from one Exhibit', () => {
    const repeated = { state: 'repeated-number', repeated: { number: 3, others: 2 } } as const
    expect(checkLabel(repeated)).toBe('Repeated number')
    expect(checkSentence(repeated, CAPTURE_A)).toBe(
      'Exhibit number 3 is also used by 2 other Exhibits.'
    )
    const derived = ['Thumbnail', 'Text']
    expect(checkLabel({ state: 'derived-problem', derived })).toBe('Problem in made files')
    expect(checkSentence({ state: 'derived-problem', derived }, CAPTURE_A)).toBe(
      'Thumbnail and Text, made from this file, are changed or missing.'
    )
    expect(checkLabel({ state: 'derived-unconfirmed', derived })).toBe('Made files not confirmed')
  })

  it('never says that a file is verified, and gives the time of the check', () => {
    const context = session()
    const [finding] = checkFindings(CAPTURE_A, [CAPTURE_A], context)
    expect(checkLabel(finding)).toBe('Matched')
    expect(checkSentence(finding, CAPTURE_A)).toBe(
      'Matched its recorded hash when last checked, 2026-12-01 10:00 UTC.'
    )
  })

  it('tells a Capture, which has several stored files, from a single file', () => {
    const changed = { state: 'changed' } as const
    expect(checkSentence(changed, CAPTURE_A)).toBe(
      'A stored file of this Capture does not match its recorded hash.'
    )
    expect(checkSentence(changed, LEDGER_PDF)).toBe(
      'The stored file does not match its recorded hash.'
    )
  })
})

describe('checkCounts', () => {
  it('counts each Exhibit once, the files made from them apart, and the uncommitted ones not at all', () => {
    const rows = [...INVENTORY, LEDGER_PDF]
    expect(checkCounts(rows, session())).toEqual({
      total: 3,
      problems: 1,
      danger: true,
      matched: 1,
      unchecked: 1,
      madeUnchecked: 1
    })
    expect(checkCounts([], session())).toMatchObject({ total: 0, matched: 0 })
  })

  it('counts the files Birdbrain made that have no result, apart from the Exhibits', () => {
    const rows = [CAPTURE_A, THUMB_A]
    // What a restart leaves: the stored result of the Capture, and none of the file made from it.
    const restarted = stored({ lastVerifiedStatus: 'verified' })
    expect(checkCounts(rows, restarted)).toMatchObject({ total: 1, matched: 1, madeUnchecked: 1 })
    expect(checkCounts(rows, thumbIs('verified'))).toMatchObject({ matched: 1, madeUnchecked: 0 })
  })

  it('counts a warning as a problem that is not danger', () => {
    const rows = [{ ...CAPTURE_A, anchored: false }]
    expect(checkCounts(rows, session())).toMatchObject({ problems: 1, danger: false, matched: 0 })
  })
})
