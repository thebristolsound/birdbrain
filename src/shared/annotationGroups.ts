import type { AnnotationShape } from '@shared/types'

// The groups the export dialog switches (#2550), in its order. Redactions are a group of their
// own, so that leaving them out is never part of leaving out anything else.
export const ANNOTATION_GROUPS = [
  'boxes',
  'highlights',
  'labels',
  'strokes',
  'pins',
  'redactions'
] as const
export type AnnotationGroup = (typeof ANNOTATION_GROUPS)[number]

const GROUPS: Record<AnnotationShape['kind'], AnnotationGroup> = {
  rect: 'boxes',
  arrow: 'boxes',
  highlight: 'highlights',
  label: 'labels',
  draw: 'strokes',
  pin: 'pins',
  redact: 'redactions'
}

export const groupOf = (kind: AnnotationShape['kind']): AnnotationGroup => GROUPS[kind]
