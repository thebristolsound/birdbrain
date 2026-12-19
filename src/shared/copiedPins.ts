import type { AnnotationShape } from '@shared/types'

/**
 * Gives each pin back to the member who holds it. A release before #2546 could save a copy of a
 * member's pin in this installation's layer. The report and Preview report draw such a pin once, as
 * the member's: the copy goes, or it stands in where their own layer does not draw the pin.
 */
export function returnCopiedPins(
  own: readonly AnnotationShape[],
  members: ReadonlyArray<{
    shapes: readonly AnnotationShape[]
    pins: ReadonlyArray<{ id: string }>
  }>
): { own: AnnotationShape[]; members: AnnotationShape[][] } {
  const theirs = members.map(({ shapes }) => [...shapes])
  const kept = own.filter((shape) => {
    if (shape.kind !== 'pin') return true
    const holder = members.findIndex(({ pins }) => pins.some(({ id }) => id === shape.pinId))
    if (holder < 0) return true
    const drawn = theirs[holder].some((s) => s.kind === 'pin' && s.pinId === shape.pinId)
    if (!drawn) theirs[holder].push(shape)
    return false
  })
  return { own: kept, members: theirs }
}
