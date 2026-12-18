import type { AnnotationShape } from '@shared/types'

/**
 * The order the report prints annotations in, and Preview report draws them in: as stored, with
 * every Redaction moved to the end, so nothing drawn after a Redaction can show over what it
 * hides. The editor draws the Redactions last too, and keeps its pins over the markup.
 */
export function inDrawingOrder<T extends Pick<AnnotationShape, 'kind'>>(shapes: readonly T[]): T[] {
  return [
    ...shapes.filter((shape) => shape.kind !== 'redact'),
    ...shapes.filter((shape) => shape.kind === 'redact')
  ]
}

/**
 * The whole pixels a box covers along one axis, as a start and a length. A pixel the box only
 * partly covers is taken whole, so no edge of a Redaction prints part see-through, and a box
 * stored with a negative size covers the same pixels as its positive twin. A box with no size
 * covers nothing.
 */
export function coveredPixels(start: number, size: number): [number, number] {
  if (size === 0) return [start, 0]
  const first = Math.floor(Math.min(start, start + size))
  return [first, Math.ceil(Math.max(start, start + size)) - first]
}

/** Whether the report prints the Redaction over the pixel that holds the point. */
export function redactionCovers(
  redaction: Pick<Extract<AnnotationShape, { kind: 'redact' }>, 'x' | 'y' | 'w' | 'h'>,
  x: number,
  y: number
): boolean {
  const [left, width] = coveredPixels(redaction.x, redaction.w)
  const [top, height] = coveredPixels(redaction.y, redaction.h)
  return x >= left && x < left + width && y >= top && y < top + height
}
