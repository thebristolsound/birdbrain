import type { AnnotationSummary } from '@shared/types'

/** The preflight's annotation counts for a Case that has no annotations. */
export const NO_ANNOTATIONS: AnnotationSummary = {
  captureCount: 0,
  groups: { boxes: 0, highlights: 0, labels: 0, strokes: 0, pins: 0, redactions: 0 },
  redactedCaptureCount: 0,
  pagesLeftOutCount: 0,
  imageRedactions: 0,
  redactedImageCount: 0,
  originalImagesLeftOutCount: 0,
  unverifiedAuthors: []
}
