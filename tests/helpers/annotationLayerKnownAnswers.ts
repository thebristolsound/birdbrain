import type { AnnotationShape } from '@shared/types'

// What the editor's resize and move give for the known-answer layer, and what the report prints.
export const RESIZED_BOX: AnnotationShape = {
  kind: 'rect',
  id: 'b',
  x: 4,
  y: 8,
  w: 28,
  h: 16,
  stroke: '#ef4444',
  strokeWidth: 3
}
export const MOVED_LINE: AnnotationShape = {
  kind: 'arrow',
  id: 'a',
  x1: 3,
  y1: 2,
  x2: 18,
  y2: 5,
  stroke: '#f97316',
  strokeWidth: 2
}
