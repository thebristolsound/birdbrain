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

/** The area a box shape covers, its stroke included. */
export function paintedBox(shape: Extract<AnnotationShape, { w: number }>): Box {
  const half = shape.kind === 'rect' ? shape.strokeWidth / 2 : 0
  return { x: shape.x - half, y: shape.y - half, w: shape.w + 2 * half, h: shape.h + 2 * half }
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
  return boxesTouch(box, paintedBox(shape))
}
