import type { AnnotationShape } from '@shared/types'

/**
 * The order annotations are drawn in, on screen and in the report: as stored, with every
 * Redaction moved to the end, so nothing drawn after a Redaction can show over what it hides.
 */
export function inDrawingOrder<T extends Pick<AnnotationShape, 'kind'>>(shapes: readonly T[]): T[] {
  return [
    ...shapes.filter((shape) => shape.kind !== 'redact'),
    ...shapes.filter((shape) => shape.kind === 'redact')
  ]
}
