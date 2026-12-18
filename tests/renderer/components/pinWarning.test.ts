import { describe, it, expect } from 'vitest'
import type { AnnotationShape } from '@shared/types'
import { pinsUnderRedaction } from '@renderer/components/captures/annotation/pinWarning'

const redaction = (x: number, y: number, w: number, h: number): AnnotationShape => ({
  kind: 'redact',
  id: `r-${x}-${y}-${w}-${h}`,
  x,
  y,
  w,
  h,
  mode: 'solid'
})
const pin = (id: string, x: number, y: number): AnnotationShape => ({
  kind: 'pin',
  id,
  pinId: `pin-${id}`,
  x,
  y,
  number: 1
})

describe('pinsUnderRedaction', () => {
  it('names a pin whose tip is under a Redaction, and no other', () => {
    const shapes = [redaction(10, 10, 20, 20), pin('in', 20, 20), pin('out', 40, 20)]
    expect([...pinsUnderRedaction(shapes)]).toEqual(['in'])
  })

  it('counts the whole pixels the report prints black, edges included', () => {
    // The report prints pixels 10 to 30 for a box from 10.5 to 29.5 (renderAnnotationsSvg).
    const shapes = [
      redaction(10.5, 10.5, 19, 19),
      pin('first-pixel', 10.2, 10.2),
      pin('last-pixel', 29.9, 29.9),
      pin('past-the-edge', 30, 20)
    ]
    expect([...pinsUnderRedaction(shapes)]).toEqual(['first-pixel', 'last-pixel'])
  })

  it('reads a Redaction stored with a negative size from its far corner', () => {
    const shapes = [redaction(30, 30, -20, -20), pin('in', 15, 15)]
    expect([...pinsUnderRedaction(shapes)]).toEqual(['in'])
  })

  it('names nothing when there is no Redaction, or one with no size', () => {
    expect(pinsUnderRedaction([pin('a', 5, 5)]).size).toBe(0)
    expect(pinsUnderRedaction([redaction(5, 5, 0, 10), pin('a', 5, 5)]).size).toBe(0)
  })
})
