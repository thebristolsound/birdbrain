import type { AnnotationPin } from '@shared/types'
import { textMatcher } from '@shared/textMatch'
import type { PinAnnotation } from '@renderer/components/captures/annotation/pinGeometry'

// One row of the Pins tab: a pin with its note, or the number of a deleted pin, which no pin
// takes again (#2538).
export type PinsTabRow = { kind: 'pin'; pin: AnnotationPin } | { kind: 'deleted'; number: number }

// The rows in number order. A filter keeps the pins whose note holds the text, whatever its case,
// and leaves the deleted numbers out: they have no note to match.
export function pinsTabRows(pins: AnnotationPin[], deleted: number[], query: string): PinsTabRow[] {
  const q = query.trim()
  const matches = textMatcher(q)
  const kept: PinsTabRow[] = pins
    .filter((pin) => matches(pin.body))
    .map((pin) => ({ kind: 'pin', pin }))
  const gaps: PinsTabRow[] = q === '' ? deleted.map((number) => ({ kind: 'deleted', number })) : []
  const numberOf = (row: PinsTabRow) => (row.kind === 'pin' ? row.pin.number : row.number)
  return [...kept, ...gaps].sort((a, b) => numberOf(a) - numberOf(b))
}

// The pin `]` (forward) or `[` (back) moves to from the selected one, in number order, going round
// from the last to the first. With no pin selected, `]` takes the first and `[` the last.
export function stepPin(
  pins: PinAnnotation[],
  selectedId: string | null,
  direction: 1 | -1
): PinAnnotation | null {
  if (pins.length === 0) return null
  const ordered = [...pins].sort((a, b) => a.number - b.number)
  const at = ordered.findIndex((p) => p.id === selectedId)
  if (at === -1) return direction === 1 ? ordered[0] : ordered[ordered.length - 1]
  return ordered[(at + direction + ordered.length) % ordered.length]
}
