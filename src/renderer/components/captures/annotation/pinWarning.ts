import type { AnnotationShape } from '@shared/types'
import { redactionCovers } from '@shared/annotationOrder'

export const PIN_UNDER_REDACTION = 'Under a Redaction. The report hides the pin and keeps its note.'

/**
 * The pins among `shapes` whose tip the report prints a Redaction over, by shape id. The Redactions
 * are those of `printed`: every author's, since the report draws them all last.
 */
export function pinsUnderRedaction(
  shapes: readonly AnnotationShape[],
  printed: readonly AnnotationShape[] = shapes
): Set<string> {
  const redactions = printed.filter((s) => s.kind === 'redact')
  return new Set(
    shapes
      .filter((s) => s.kind === 'pin' && redactions.some((r) => redactionCovers(r, s.x, s.y)))
      .map((s) => s.id)
  )
}
