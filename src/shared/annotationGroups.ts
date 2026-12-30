import type { AnnotationShape, ExportOptions } from '@shared/types'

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

/**
 * A pin's note leaves the app only with its pin (storage design, "One rule for a pin's note";
 * #2540). Pins are included when the screenshots are, with annotations burned in and the `Pins and
 * notes` switch on (#2550). A pin whose Capture was deleted can no longer be shown, and its Note
 * follows the Notes choice alone, as an ordinary Note does.
 */
export function pinsIncluded({
  include,
  withoutAnnotations
}: Pick<ExportOptions, 'include' | 'withoutAnnotations'>): boolean {
  return (
    include.screenshots &&
    include.annotations === 'burned' &&
    !(withoutAnnotations ?? []).includes('pins')
  )
}
