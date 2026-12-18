import type { AnnotationShape } from '@shared/types'

// One stored layer, read by the report renderer's test (renderAnnotationsSvg.test.ts) and the
// editor's Preview report test (AnnotationCanvasRedaction.test.tsx). Both must draw it in
// PRINTED_ORDER, so the preview cannot pass while it draws in an order the report does not.
export const LAYER: AnnotationShape[] = [
  { kind: 'redact', id: 'r', x: 10, y: 10, w: 20, h: 20, mode: 'solid' },
  { kind: 'arrow', id: 'w', x1: 0, y1: 0, x2: 40, y2: 30, stroke: '#3b82f6', strokeWidth: 3 },
  { kind: 'pin', id: 'p', pinId: 'pin-1', x: 20, y: 20, number: 1 },
  { kind: 'highlight', id: 'h', x: 5, y: 5, w: 30, h: 6, color: '#facc15' },
  { kind: 'rect', id: 'a', x: 15, y: 15, w: 20, h: 20, stroke: '#ef4444', strokeWidth: 3 }
]

// As stored, with the Redaction moved to the end.
export const PRINTED_ORDER = ['arrow', 'pin', 'highlight', 'rect', 'redact']
