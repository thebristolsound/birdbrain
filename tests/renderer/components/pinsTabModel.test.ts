import { describe, it, expect } from 'vitest'
import type { AnnotationPin } from '@shared/types'
import { matchParts } from '@shared/textMatch'
import type { PinAnnotation } from '@renderer/components/captures/annotation/pinGeometry'
import { pinsTabRows, stepPin } from '@renderer/components/captures/annotation/pinsTabModel'

const pin = (number: number, body: string): AnnotationPin => ({
  id: `p${number}`,
  captureId: 'cap1',
  number,
  body,
  createdAt: '2026-12-01T00:00:00.000Z',
  updatedAt: '2026-12-01T00:00:00.000Z'
})

const shape = (number: number): PinAnnotation => ({
  kind: 'pin',
  id: `shape-p${number}`,
  x: number * 10,
  y: number * 10,
  number,
  pinId: `p${number}`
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

describe('stepPin', () => {
  const pins = [shape(3), shape(1), shape(2)]

  it('moves forward and back in number order, going round', () => {
    expect(stepPin(pins, 'shape-p1', 1)?.number).toBe(2)
    expect(stepPin(pins, 'shape-p3', 1)?.number).toBe(1)
    expect(stepPin(pins, 'shape-p2', -1)?.number).toBe(1)
    expect(stepPin(pins, 'shape-p1', -1)?.number).toBe(3)
  })

  it('starts ] from the first pin and [ from the last with none selected', () => {
    expect(stepPin(pins, null, 1)?.number).toBe(1)
    expect(stepPin(pins, null, -1)?.number).toBe(3)
    expect(stepPin(pins, 'shape-rect', 1)?.number).toBe(1)
  })

  it('stays on the only pin, and finds none with no pins', () => {
    expect(stepPin([shape(1)], 'shape-p1', 1)?.number).toBe(1)
    expect(stepPin([], null, 1)).toBeNull()
  })
})
