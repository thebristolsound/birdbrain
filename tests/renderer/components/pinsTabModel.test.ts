import { describe, it, expect } from 'vitest'
import type { AnnotationPin } from '@shared/types'
import { matchParts, pinsTabRows } from '@renderer/components/captures/annotation/pinsTabModel'

const pin = (number: number, body: string): AnnotationPin => ({
  id: `p${number}`,
  captureId: 'cap1',
  number,
  body,
  createdAt: '2026-12-01T00:00:00.000Z',
  updatedAt: '2026-12-01T00:00:00.000Z'
})

const label = (rows: ReturnType<typeof pinsTabRows>) =>
  rows.map((row) => (row.kind === 'pin' ? row.pin.number : `deleted ${row.number}`))

describe('pinsTabRows', () => {
  it('puts the pins and the deleted numbers in number order', () => {
    const rows = pinsTabRows([pin(4, 'd'), pin(1, 'a'), pin(3, 'c')], [5, 2], '')
    expect(label(rows)).toEqual([1, 'deleted 2', 3, 4, 'deleted 5'])
  })

  it('keeps the pins whose note holds the filter, whatever its case, and no deleted number', () => {
    const pins = [pin(1, 'Login form'), pin(2, 'Footer link'), pin(3, 'the LOGO')]
    expect(label(pinsTabRows(pins, [4], '  lo  '))).toEqual([1, 3])
    expect(label(pinsTabRows(pins, [4], 'LINK'))).toEqual([2])
    expect(pinsTabRows(pins, [4], 'nothing')).toEqual([])
  })

  it('keeps only the rows whose note it can mark', () => {
    const pins = [pin(1, 'İstanbul'), pin(2, 'is it')]
    const rows = pinsTabRows(pins, [], 'i')
    expect(label(rows)).toEqual([2])
    expect(matchParts('İstanbul', 'i').some((part) => part.match)).toBe(false)
  })

  it('treats a filter of spaces as no filter', () => {
    expect(label(pinsTabRows([pin(1, 'a')], [2], '   '))).toEqual([1, 'deleted 2'])
  })
})

describe('matchParts', () => {
  it('splits a note around every match, keeping the case it was written in', () => {
    expect(matchParts('Login and LOGout', 'log')).toEqual([
      { text: 'Log', match: true },
      { text: 'in and ', match: false },
      { text: 'LOG', match: true },
      { text: 'out', match: false }
    ])
  })

  it('returns the note whole with no filter or no match', () => {
    expect(matchParts('a note', '')).toEqual([{ text: 'a note', match: false }])
    expect(matchParts('a note', 'zz')).toEqual([{ text: 'a note', match: false }])
  })

  it('marks the match after a letter whose lower case is longer', () => {
    expect(matchParts('İstanbul gate', 'gate')).toEqual([
      { text: 'İstanbul ', match: false },
      { text: 'gate', match: true }
    ])
  })

  it('takes the filter as plain text', () => {
    expect(matchParts('a (b) a.b', '(b)')).toEqual([
      { text: 'a ', match: false },
      { text: '(b)', match: true },
      { text: ' a.b', match: false }
    ])
    expect(matchParts('axb', 'a.b')).toEqual([{ text: 'axb', match: false }])
  })

  it('marks a note that is all match', () => {
    expect(matchParts('pin', 'PIN')).toEqual([{ text: 'pin', match: true }])
  })
})
