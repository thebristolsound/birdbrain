import { traceStroke, type Stroke } from '@shared/freehand'
import { labelLayout, MIN_LABEL_WIDTH } from '@shared/annotationLabel'
import { PIN_WIDTH, pinNumberCenter, pinTilt } from '@shared/pinMarker'
import type { AnnotationShape } from '@shared/types'

// Geometry the editor needs to select and move annotations, in image pixels.

export type Point = { x: number; y: number }
export type Box = { x: number; y: number; w: number; h: number }

// What a pin needs to find its marker, which keeps its screen size at every zoom.
export interface PinView {
  scale: number
  imageWidth: number
  imageHeight: number
}

export function translateShape<T extends AnnotationShape>(shape: T, dx: number, dy: number): T {
  if (shape.kind === 'arrow') {
    return { ...shape, x1: shape.x1 + dx, y1: shape.y1 + dy, x2: shape.x2 + dx, y2: shape.y2 + dy }
  }
  if (shape.kind === 'draw')
    return { ...shape, points: shape.points.map((n, i) => n + (i % 2 === 0 ? dx : dy)) }
  return { ...shape, x: shape.x + dx, y: shape.y + dy }
}

/** The box with two opposite corners at these points, whichever way it was dragged. */
export function boxFromPoints(a: Point, b: Point): Box {
  return {
    x: Math.min(a.x, b.x),
    y: Math.min(a.y, b.y),
    w: Math.abs(b.x - a.x),
    h: Math.abs(b.y - a.y)
  }
}

function boxesTouch(a: Box, b: Box): boolean {
  return a.x <= b.x + b.w && b.x <= a.x + a.w && a.y <= b.y + b.h && b.y <= a.y + a.h
}

function containsPoint(box: Box, p: Point): boolean {
  return p.x >= box.x && p.x <= box.x + box.w && p.y >= box.y && p.y <= box.y + box.h
}

// Whether the segment crosses the box: Liang-Barsky clipping, which keeps a
// part of the segment exactly when some of it lies inside.
function segmentTouches(box: Box, a: Point, b: Point): boolean {
  const dx = b.x - a.x
  const dy = b.y - a.y
  let t0 = 0
  let t1 = 1
  const edges: [number, number][] = [
    [-dx, a.x - box.x],
    [dx, box.x + box.w - a.x],
    [-dy, a.y - box.y],
    [dy, box.y + box.h - a.y]
  ]
  for (const [p, q] of edges) {
    if (p === 0) {
      if (q < 0) return false
      continue
    }
    const t = q / p
    if (p < 0) t0 = Math.max(t0, t)
    else t1 = Math.min(t1, t)
    if (t0 > t1) return false
  }
  return true
}

/** The circle of a pin's marker, in image pixels. */
export function pinHead(
  shape: Extract<AnnotationShape, { kind: 'pin' }>,
  view: PinView
): Point & { r: number } {
  const tilt = pinTilt(shape.x, shape.y, view.imageWidth, view.imageHeight, view.scale)
  const center = pinNumberCenter(tilt)
  return {
    x: shape.x + center.x / view.scale,
    y: shape.y + center.y / view.scale,
    r: PIN_WIDTH / 2 / view.scale
  }
}

function strokeBox({ points }: Stroke): Box {
  let x = points[0],
    y = points[1],
    right = x,
    bottom = y
  for (let i = 2; i < points.length; i += 2) {
    x = Math.min(x, points[i])
    y = Math.min(y, points[i + 1])
    right = Math.max(right, points[i])
    bottom = Math.max(bottom, points[i + 1])
  }
  return { x, y, w: right - x, h: bottom - y }
}

function padded({ x, y, w, h }: Box, half: number): Box {
  return { x: x - half, y: y - half, w: w + 2 * half, h: h + 2 * half }
}

// Follow the painted path rather than selecting empty space inside a loop.
function strokeTouches(shape: Stroke, box: Box) {
  const target = padded(box, shape.strokeWidth / 2)
  let prev: Point
  let hit = false
  function lineTo(x: number, y: number) {
    const next = { x, y }
    hit ||= segmentTouches(target, prev, next)
    prev = next
  }
  traceStroke(shape.points, {
    moveTo(x, y) {
      prev = { x, y }
    },
    lineTo,
    quadraticCurveTo(cx, cy, x, y) {
      if (hit) return
      const a = prev
      // Subdivide until the curve deviates from each chord by at most 0.25 px.
      const steps = Math.min(
        128,
        Math.max(1, Math.ceil(Math.sqrt(Math.hypot(a.x - 2 * cx + x, a.y - 2 * cy + y))))
      )
      for (let i = 1; i <= steps; i++) {
        const t = i / steps,
          u = 1 - t
        lineTo(u * u * a.x + 2 * u * t * cx + t * t * x, u * u * a.y + 2 * u * t * cy + t * t * y)
      }
    }
  })
  return hit
}

/** The area a box shape covers, its stroke included. */
export type BoxShape = Exclude<AnnotationShape, { kind: 'arrow' | 'pin' }>

export function paintedBox(shape: BoxShape): Box {
  if (shape.kind === 'label') return labelLayout(shape)
  if (shape.kind === 'draw') return padded(strokeBox(shape), shape.strokeWidth / 2)
  return padded(shape, shape.kind === 'rect' ? shape.strokeWidth / 2 : 0)
}

/** Whether any part of the annotation lies in the box, as a box select decides. */
export function touchesBox(shape: AnnotationShape, box: Box, view: PinView): boolean {
  if (shape.kind === 'arrow') {
    return segmentTouches(box, { x: shape.x1, y: shape.y1 }, { x: shape.x2, y: shape.y2 })
  }
  if (shape.kind === 'pin') {
    const head = pinHead(shape, view)
    const headBox = { x: head.x - head.r, y: head.y - head.r, w: 2 * head.r, h: 2 * head.r }
    return containsPoint(box, shape) || boxesTouch(box, headBox)
  }
  if (shape.kind === 'draw') return strokeTouches(shape, box)
  return boxesTouch(box, paintedBox(shape))
}

// Resizing and drawing limits, in image pixels (#2533).
export const MIN_SIZE = 6
export const MIN_HIGHLIGHT_HEIGHT = 12
const MIN_DRAWN_BOX = 4
const MIN_DRAWN_ARROW = 10

export type BoxHandle = 'nw' | 'n' | 'ne' | 'e' | 'se' | 's' | 'sw' | 'w'
export type ArrowHandle = 'start' | 'end'
export type Handle = BoxHandle | ArrowHandle

export const BOX_HANDLES: BoxHandle[] = ['nw', 'n', 'ne', 'e', 'se', 's', 'sw', 'w']

/** Where a handle sits on a box: each corner, and the middle of each edge. */
export function handlePoint(box: Box, handle: BoxHandle): Point {
  const x = handle.includes('w') ? box.x : handle.includes('e') ? box.x + box.w : box.x + box.w / 2
  const y = handle.includes('n') ? box.y : handle.includes('s') ? box.y + box.h : box.y + box.h / 2
  return { x, y }
}

/** The corner Shift makes of a drag from `start`: the far corner of a square. */
export function squareCorner(start: Point, to: Point): Point {
  const side = Math.max(Math.abs(to.x - start.x), Math.abs(to.y - start.y))
  return {
    x: start.x + (to.x < start.x ? -side : side),
    y: start.y + (to.y < start.y ? -side : side)
  }
}

/** Where Shift puts the end of a line from `start`: the same length, on a 45 degree step. */
export function snap45(start: Point, to: Point): Point {
  const length = Math.hypot(to.x - start.x, to.y - start.y)
  const step = Math.PI / 4
  const angle = Math.round(Math.atan2(to.y - start.y, to.x - start.x) / step) * step
  return { x: start.x + length * Math.cos(angle), y: start.y + length * Math.sin(angle) }
}

interface BoxLimits {
  square: boolean
  minW: number
  minH: number
}

/**
 * Drags one handle of a box by (dx, dy). The opposite edge or corner stays,
 * and the dragged one stops at the minimum, so the box never turns inside out.
 */
export function resizeBox(
  box: Box,
  handle: BoxHandle,
  dx: number,
  dy: number,
  limits: BoxLimits
): Box {
  const west = handle.includes('w')
  const east = handle.includes('e')
  const north = handle.includes('n')
  const south = handle.includes('s')
  let left = box.x
  let top = box.y
  let right = box.x + box.w
  let bottom = box.y + box.h
  if (west) left = Math.min(left + dx, right - limits.minW)
  if (east) right = Math.max(right + dx, left + limits.minW)
  if (north) top = Math.min(top + dy, bottom - limits.minH)
  if (south) bottom = Math.max(bottom + dy, top + limits.minH)
  let w = right - left
  let h = bottom - top
  if (limits.square) {
    if ((west || east) && (north || south)) {
      // A corner: the larger side wins, from the opposite corner.
      const side = Math.max(w, h)
      if (west) left = right - side
      if (north) top = bottom - side
      w = side
      h = side
    } else if (west || east) {
      // A side edge: the height follows, about the middle.
      top += (h - w) / 2
      h = w
    } else {
      left += (w - h) / 2
      w = h
    }
  }
  return { x: left, y: top, w, h }
}

/** Drags one end of an arrow; the other stays, and the two never come closer than MIN_SIZE. */
export function resizeArrow(
  shape: Extract<AnnotationShape, { kind: 'arrow' }>,
  handle: ArrowHandle,
  dx: number,
  dy: number,
  snap: boolean
): Extract<AnnotationShape, { kind: 'arrow' }> {
  const fixed = handle === 'end' ? { x: shape.x1, y: shape.y1 } : { x: shape.x2, y: shape.y2 }
  const moved = handle === 'end' ? { x: shape.x2, y: shape.y2 } : { x: shape.x1, y: shape.y1 }
  let to = { x: moved.x + dx, y: moved.y + dy }
  if (snap) to = snap45(fixed, to)
  const length = Math.hypot(to.x - fixed.x, to.y - fixed.y)
  if (length < MIN_SIZE) {
    // Along the line as it is, or as it was when the end reaches the other.
    const along =
      length > 0
        ? { x: to.x - fixed.x, y: to.y - fixed.y }
        : { x: moved.x - fixed.x, y: moved.y - fixed.y }
    const scale = MIN_SIZE / (Math.hypot(along.x, along.y) || 1)
    to = { x: fixed.x + along.x * scale, y: fixed.y + along.y * scale }
  }
  return handle === 'end' ? { ...shape, x2: to.x, y2: to.y } : { ...shape, x1: to.x, y1: to.y }
}

/** A shape dragged by one of its handles. Shift keeps a rectangle square and an arrow on 45 degrees. */
export function resizeShape(
  shape: AnnotationShape,
  handle: Handle,
  dx: number,
  dy: number,
  shift: boolean
): AnnotationShape {
  if (shape.kind === 'arrow') {
    return handle === 'start' || handle === 'end'
      ? resizeArrow(shape, handle, dx, dy, shift)
      : shape
  }
  if (shape.kind === 'pin' || handle === 'start' || handle === 'end') return shape
  if (shape.kind === 'label') {
    if (handle !== 'w' && handle !== 'e') return shape
    const { x, w } = resizeBox(paintedBox(shape), handle, dx, 0, {
      square: false,
      minW: MIN_LABEL_WIDTH,
      minH: 0
    })
    // Subtracting fractional edges can land just under the minimum, which the schema refuses.
    return { ...shape, x, wrapWidth: Math.max(MIN_LABEL_WIDTH, w) }
  }
  if (shape.kind === 'draw') {
    const from = strokeBox(shape)
    const to = resizeBox(from, handle, dx, dy, { square: false, minW: MIN_SIZE, minH: MIN_SIZE })
    // A perfectly vertical or horizontal line has no span on one axis.
    const points = shape.points.map((n, i) =>
      i % 2 === 0
        ? from.w
          ? to.x + ((n - from.x) * to.w) / from.w
          : n
        : from.h
          ? to.y + ((n - from.y) * to.h) / from.h
          : n
    )
    return { ...shape, points }
  }
  const box = resizeBox(shape, handle, dx, dy, {
    square: shift && shape.kind === 'rect',
    minW: MIN_SIZE,
    minH: shape.kind === 'highlight' ? MIN_HIGHLIGHT_HEIGHT : MIN_SIZE
  })
  return { ...shape, ...box }
}

/**
 * What a drawn shape becomes on release: a rectangle or Redaction under 4 x 4
 * and an arrow under 10 px are discarded, and a highlight is at least 12 px
 * tall. A shape already stored below these sizes stays as it is.
 */
export function finishDrawn(shape: AnnotationShape): AnnotationShape | null {
  if (shape.kind === 'draw') return shape.points.length < 6 ? null : shape
  if (shape.kind === 'arrow') {
    return Math.hypot(shape.x2 - shape.x1, shape.y2 - shape.y1) < MIN_DRAWN_ARROW ? null : shape
  }
  if (shape.kind === 'rect' || shape.kind === 'redact') {
    return shape.w < MIN_DRAWN_BOX || shape.h < MIN_DRAWN_BOX ? null : shape
  }
  if (shape.kind === 'highlight') {
    if (shape.w < MIN_DRAWN_BOX) return null
    if (shape.h >= MIN_HIGHLIGHT_HEIGHT) return shape
    // Grown about the middle of the band that was drawn.
    return {
      ...shape,
      y: shape.y + shape.h / 2 - MIN_HIGHLIGHT_HEIGHT / 2,
      h: MIN_HIGHLIGHT_HEIGHT
    }
  }
  return shape
}

/** The handle a drag from `start` to `to` draws with: the corner across from where it began. */
export function drawnHandle(start: Point, to: Point): BoxHandle {
  return `${to.y < start.y ? 'n' : 's'}${to.x < start.x ? 'w' : 'e'}`
}

/** Where a handle of a shape sits, which is where the readout of its drag sits. */
export function handleAt(shape: AnnotationShape, handle: Handle): Point {
  if (shape.kind === 'arrow') {
    return handle === 'start' ? { x: shape.x1, y: shape.y1 } : { x: shape.x2, y: shape.y2 }
  }
  if (shape.kind === 'pin' || handle === 'start' || handle === 'end') {
    if (shape.kind === 'draw') return { x: shape.points[0], y: shape.points[1] }
    return { x: shape.x, y: shape.y }
  }
  return handlePoint(
    shape.kind === 'label' || shape.kind === 'draw' ? paintedBox(shape) : shape,
    handle
  )
}

/** The size readout: width by height, or an arrow's length and angle, in image pixels. */
export function readout(shape: AnnotationShape): string | null {
  if (shape.kind === 'arrow') {
    const dx = shape.x2 - shape.x1
    const dy = shape.y2 - shape.y1
    // Counterclockwise from pointing right, as on a protractor.
    const angle = Math.round((Math.atan2(-dy, dx) * 180) / Math.PI + 360) % 360
    return `${Math.round(Math.hypot(dx, dy))} px · ${angle}°`
  }
  if (shape.kind === 'pin') return null
  const box = shape.kind === 'label' || shape.kind === 'draw' ? paintedBox(shape) : shape
  return `${Math.round(box.w)} × ${Math.round(box.h)}`
}
