import { describe, it, expect } from 'vitest'
import type { AnnotationShape } from '@shared/types'
import {
  boxFromPoints,
  pinHead,
  touchesBox,
  translateShape
} from '@renderer/components/captures/annotation/shapeGeometry'

const view = { scale: 1, imageWidth: 1000, imageHeight: 1000 }

describe('translateShape', () => {
  it('moves each kind and keeps every other field', () => {
    const arrow: AnnotationShape = {
      kind: 'arrow',
      id: 'a',
      x1: 1,
      y1: 2,
      x2: 3,
      y2: 4,
      stroke: '#000',
      strokeWidth: 2
    }
    expect(translateShape(arrow, 10, -1)).toEqual({ ...arrow, x1: 11, y1: 1, x2: 13, y2: 3 })
    const redact: AnnotationShape = {
      kind: 'redact',
      id: 'x',
      x: 5,
      y: 6,
      w: 7,
      h: 8,
      mode: 'solid'
    }
    expect(translateShape(redact, -5, 4)).toEqual({ ...redact, x: 0, y: 10 })
  })
})

describe('boxFromPoints', () => {
  it('gives the same box whichever way it was dragged', () => {
    const box = { x: 10, y: 20, w: 30, h: 40 }
    expect(boxFromPoints({ x: 10, y: 20 }, { x: 40, y: 60 })).toEqual(box)
    expect(boxFromPoints({ x: 40, y: 60 }, { x: 10, y: 20 })).toEqual(box)
    expect(boxFromPoints({ x: 10, y: 60 }, { x: 40, y: 20 })).toEqual(box)
  })
})

describe('touchesBox', () => {
  const box = { x: 100, y: 100, w: 100, h: 100 }

  it('counts a box shape that overlaps by its stroke', () => {
    const rect: AnnotationShape = {
      kind: 'rect',
      id: 'r',
      x: 202,
      y: 150,
      w: 50,
      h: 20,
      stroke: '#000',
      strokeWidth: 6
    }
    expect(touchesBox(rect, box, view)).toBe(true)
    expect(touchesBox({ ...rect, strokeWidth: 2 }, box, view)).toBe(false)
  })

  it('counts a highlight or Redaction that lies inside or across the box', () => {
    const inside: AnnotationShape = {
      kind: 'redact',
      id: 'x',
      x: 120,
      y: 120,
      w: 5,
      h: 5,
      mode: 'solid'
    }
    const across: AnnotationShape = {
      kind: 'highlight',
      id: 'h',
      x: 0,
      y: 150,
      w: 900,
      h: 10,
      color: '#ff0'
    }
    const away: AnnotationShape = { ...across, y: 300 }
    expect(touchesBox(inside, box, view)).toBe(true)
    expect(touchesBox(across, box, view)).toBe(true)
    expect(touchesBox(away, box, view)).toBe(false)
  })

  it('counts an arrow only where its line crosses the box', () => {
    const arrow = (x1: number, y1: number, x2: number, y2: number): AnnotationShape => ({
      kind: 'arrow',
      id: 'a',
      x1,
      y1,
      x2,
      y2,
      stroke: '#000',
      strokeWidth: 2
    })
    // Through the box, with both ends outside it.
    expect(touchesBox(arrow(0, 150, 300, 150), box, view)).toBe(true)
    // One end inside.
    expect(touchesBox(arrow(150, 150, 400, 400), box, view)).toBe(true)
    // Its bounds overlap the box, its line passes the corner.
    expect(touchesBox(arrow(0, 180, 120, 0), box, view)).toBe(false)
    expect(touchesBox(arrow(250, 0, 250, 400), box, view)).toBe(false)
  })

  it('counts a pin by its tip or its marker, at the zoom it is drawn', () => {
    const pin: AnnotationShape = { kind: 'pin', id: 'p', pinId: 'q', number: 1, x: 150, y: 230 }
    // The marker stands 32 screen pixels tall above its tip, at 230.
    expect(touchesBox(pin, box, view)).toBe(true)
    expect(touchesBox(pin, box, { ...view, scale: 4 })).toBe(false)
    expect(touchesBox({ ...pin, y: 150 }, box, { ...view, scale: 4 })).toBe(true)
  })
})

describe('pinHead', () => {
  it('is the marker circle, at screen size whatever the zoom', () => {
    const pin = { kind: 'pin' as const, id: 'p', pinId: 'q', number: 1, x: 500, y: 500 }
    expect(pinHead(pin, view)).toEqual({ x: 500, y: 500 - 18.4, r: 13 })
    expect(pinHead(pin, { ...view, scale: 2 })).toEqual({ x: 500, y: 500 - 9.2, r: 6.5 })
  })
})
