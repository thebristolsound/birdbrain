import { describe, it, expect } from 'vitest'
import { AnnotationShapeSchema } from '@shared/schemas'
import type { AnnotationShape } from '@shared/types'
import {
  boxFromPoints,
  finishDrawn,
  handlePoint,
  pinHead,
  readout,
  resizeBox,
  resizeShape,
  snap45,
  squareCorner,
  touchesBox,
  translateShape
} from '@renderer/components/captures/annotation/shapeGeometry'

const view = { scale: 1, imageWidth: 1000, imageHeight: 1000 }
const PIN = { kind: 'pin' as const, id: 'p', pinId: 'q', number: 1, x: 5, y: 5 }

describe('freehand geometry', () => {
  const draw: AnnotationShape = {
    kind: 'draw',
    id: 'd',
    points: [2, 22, 12, 2, 22, 22],
    stroke: '#a855f7',
    strokeWidth: 4
  }
  it('selects a curve through the box but misses empty space in its bounds', () => {
    expect(touchesBox(draw, { x: 12, y: 8, w: 2, h: 1 }, view)).toBe(true)
    expect(touchesBox(draw, { x: 12, y: 17, w: 2, h: 1 }, view)).toBe(false)
    expect(touchesBox(draw, { x: 21, y: 21, w: 1, h: 1 }, view)).toBe(true)
  })
  it('scales a line along its one axis without changing the pen', () => {
    const flat = { ...draw, points: [0, 5, 5, 5, 10, 5] }
    expect(resizeShape(flat, 'nw', -10, -10, false)).toEqual({
      ...flat,
      points: [-10, 5, 0, 5, 10, 5]
    })
    expect(resizeShape({ ...draw, points: [5, 0, 5, 5, 5, 10] }, 'se', 12, 10, false)).toEqual({
      ...draw,
      points: [5, 0, 5, 10, 5, 20]
    })
    expect(readout(draw)).toBe('24 × 24')
  })
})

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
    const pin: AnnotationShape = { ...PIN, x: 150, y: 230 }
    // The marker stands 32 screen pixels tall above its tip, at 230.
    expect(touchesBox(pin, box, view)).toBe(true)
    expect(touchesBox(pin, box, { ...view, scale: 4 })).toBe(false)
    expect(touchesBox({ ...pin, y: 150 }, box, { ...view, scale: 4 })).toBe(true)
  })
})

describe('pinHead', () => {
  it('is the marker circle, at screen size whatever the zoom', () => {
    const pin = { ...PIN, x: 500, y: 500 }
    expect(pinHead(pin, view)).toEqual({ x: 500, y: 500 - 18.4, r: 13 })
    expect(pinHead(pin, { ...view, scale: 2 })).toEqual({ x: 500, y: 500 - 9.2, r: 6.5 })
  })
})

const BOX = { x: 100, y: 100, w: 200, h: 100 }
const FREE = { square: false, minW: 6, minH: 6 }
const RECT = { kind: 'rect' as const, id: 'r', ...BOX, stroke: '#000', strokeWidth: 2 }
const ARROW = {
  kind: 'arrow' as const,
  id: 'a',
  x1: 0,
  y1: 0,
  x2: 100,
  y2: 0,
  stroke: '#000',
  strokeWidth: 2
}

describe('handlePoint', () => {
  it('puts a handle on each corner and the middle of each edge', () => {
    expect(handlePoint(BOX, 'nw')).toEqual({ x: 100, y: 100 })
    expect(handlePoint(BOX, 'n')).toEqual({ x: 200, y: 100 })
    expect(handlePoint(BOX, 'e')).toEqual({ x: 300, y: 150 })
    expect(handlePoint(BOX, 'se')).toEqual({ x: 300, y: 200 })
    expect(handlePoint(BOX, 'sw')).toEqual({ x: 100, y: 200 })
  })
})

describe('resizeBox', () => {
  it('moves the dragged edges and keeps the opposite ones', () => {
    expect(resizeBox(BOX, 'se', 50, 20, FREE)).toEqual({ x: 100, y: 100, w: 250, h: 120 })
    expect(resizeBox(BOX, 'nw', -10, 30, FREE)).toEqual({ x: 90, y: 130, w: 210, h: 70 })
    // An edge handle moves one axis only.
    expect(resizeBox(BOX, 'e', 50, 999, FREE)).toEqual({ x: 100, y: 100, w: 250, h: 100 })
    expect(resizeBox(BOX, 'n', 999, -40, FREE)).toEqual({ x: 100, y: 60, w: 200, h: 140 })
  })

  it('stops at the minimum instead of turning inside out', () => {
    expect(resizeBox(BOX, 'nw', 500, 500, FREE)).toEqual({ x: 294, y: 194, w: 6, h: 6 })
    expect(resizeBox(BOX, 's', 0, -500, { ...FREE, minH: 12 })).toEqual({
      x: 100,
      y: 100,
      w: 200,
      h: 12
    })
  })

  it('keeps a square: a corner takes the larger side, an edge keeps the other axis centered', () => {
    const square = { ...FREE, square: true }
    expect(resizeBox(BOX, 'se', 0, 0, square)).toEqual({ x: 100, y: 100, w: 200, h: 200 })
    expect(resizeBox(BOX, 'nw', 0, 0, square)).toEqual({ x: 100, y: 0, w: 200, h: 200 })
    expect(resizeBox(BOX, 'e', -50, 0, square)).toEqual({ x: 100, y: 75, w: 150, h: 150 })
    expect(resizeBox(BOX, 's', 0, 50, square)).toEqual({ x: 125, y: 100, w: 150, h: 150 })
  })
})

describe('resizeShape', () => {
  it('stops a label at 60 px wide from any position, and the schema takes what it stores', () => {
    const label = {
      kind: 'label' as const,
      id: 'l',
      y: 10,
      text: 'WW WW',
      color: '#ef4444',
      size: 'M' as const
    }
    for (let i = 0; i < 200; i++) {
      for (const handle of ['e', 'w'] as const) {
        const x = i * 7.3 + 1 / 3
        const next = resizeShape({ ...label, x }, handle, handle === 'e' ? -500 : 500, 0, false)
        expect(next).toMatchObject({ wrapWidth: expect.closeTo(60, 9) })
        expect(AnnotationShapeSchema.safeParse(next).success).toBe(true)
      }
    }
  })

  it('squares only a rectangle under Shift', () => {
    expect(resizeShape(RECT, 'se', 0, 0, true)).toEqual({ ...RECT, w: 200, h: 200 })
    const redact = { kind: 'redact' as const, id: 'x', ...BOX, mode: 'solid' as const }
    expect(resizeShape(redact, 'se', 0, 0, true)).toEqual(redact)
  })

  it('keeps a highlight at least 12 tall', () => {
    const band = { kind: 'highlight' as const, id: 'h', ...BOX, color: '#ff0' }
    expect(resizeShape(band, 's', 0, -500, false)).toEqual({ ...band, h: 12 })
  })

  it('moves one end of an arrow, on 45 degree steps under Shift, never closer than 6', () => {
    expect(resizeShape(ARROW, 'end', 0, 30, false)).toEqual({ ...ARROW, x2: 100, y2: 30 })
    expect(resizeShape(ARROW, 'start', 10, -5, false)).toEqual({ ...ARROW, x1: 10, y1: -5 })
    const snapped = resizeShape(ARROW, 'end', -10, 80, true) as typeof ARROW
    expect(snapped.x2).toBeCloseTo(Math.hypot(90, 80) / Math.SQRT2)
    expect(snapped.y2).toBeCloseTo(Math.hypot(90, 80) / Math.SQRT2)
    expect(resizeShape(ARROW, 'end', -98, 0, false)).toEqual({ ...ARROW, x2: 6 })
    expect(resizeShape(ARROW, 'end', -100, 0, false)).toEqual({ ...ARROW, x2: 6 })
  })

  it('leaves a pin, and a box dragged by an arrow end, as they are', () => {
    expect(resizeShape(PIN, 'se', 10, 10, false)).toBe(PIN)
    expect(resizeShape(RECT, 'end', 10, 10, false)).toBe(RECT)
    expect(resizeShape(ARROW, 'se', 10, 10, false)).toBe(ARROW)
  })
})

describe('Shift while drawing', () => {
  it('makes the far corner of a square, in the direction dragged', () => {
    expect(squareCorner({ x: 10, y: 10 }, { x: 50, y: 20 })).toEqual({ x: 50, y: 50 })
    expect(squareCorner({ x: 10, y: 10 }, { x: 0, y: -30 })).toEqual({ x: -30, y: -30 })
  })

  it('keeps the length of a line and turns it to the nearest 45 degrees', () => {
    const end = snap45({ x: 0, y: 0 }, { x: 100, y: 10 })
    expect(end.x).toBeCloseTo(Math.hypot(100, 10))
    expect(end.y).toBeCloseTo(0)
    const diagonal = snap45({ x: 0, y: 0 }, { x: -30, y: 40 })
    expect(diagonal.x).toBeCloseTo(-50 / Math.SQRT2)
    expect(diagonal.y).toBeCloseTo(50 / Math.SQRT2)
  })
})

describe('finishDrawn', () => {
  it('discards a box under 4 by 4 and an arrow under 10', () => {
    expect(finishDrawn({ ...RECT, w: 3, h: 50 })).toBeNull()
    expect(finishDrawn({ ...RECT, w: 50, h: 3 })).toBeNull()
    expect(finishDrawn({ ...RECT, w: 4, h: 4 })).toEqual({ ...RECT, w: 4, h: 4 })
    expect(finishDrawn({ ...ARROW, x2: 6, y2: 7 })).toBeNull()
    expect(finishDrawn({ ...ARROW, x2: 6, y2: 8 })).toEqual({ ...ARROW, x2: 6, y2: 8 })
  })

  it('grows a thin highlight to 12 about its middle, and discards a narrow one', () => {
    const band = { kind: 'highlight' as const, id: 'h', x: 0, y: 100, w: 80, h: 4, color: '#ff0' }
    expect(finishDrawn(band)).toEqual({ ...band, y: 96, h: 12 })
    expect(finishDrawn({ ...band, h: 20 })).toEqual({ ...band, h: 20 })
    expect(finishDrawn({ ...band, w: 3 })).toBeNull()
  })

  it('keeps a pin', () => {
    expect(finishDrawn(PIN)).toBe(PIN)
  })
})

describe('readout', () => {
  it('gives a box its width by height, rounded', () => {
    expect(readout({ ...RECT, w: 200.4, h: 99.6 })).toBe('200 × 100')
  })

  it('gives an arrow its length and its angle counterclockwise from pointing right', () => {
    expect(readout(ARROW)).toBe('100 px · 0°')
    expect(readout({ ...ARROW, x2: 30, y2: -40 })).toBe('50 px · 53°')
    expect(readout({ ...ARROW, x2: 0, y2: 100 })).toBe('100 px · 270°')
  })

  it('gives a pin none', () => {
    expect(readout(PIN)).toBeNull()
  })
})
