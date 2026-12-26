import type { AnnotationSummary } from '@shared/types'

/** The preflight's annotation counts for Captures that have no annotations. */
export const NO_ANNOTATIONS: AnnotationSummary = {
  captureCount: 0,
  groups: { boxes: 0, highlights: 0, labels: 0, strokes: 0, pins: 0, redactions: 0 },
  redactedCaptureCount: 0,
  pagesLeftOutCount: 0,
  unverifiedAuthors: []
}
