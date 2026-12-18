import type { AnnotationPin } from '@shared/types'
import { textMatcher } from '@shared/textMatch'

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

// The pin `]` (forward) or `[` (back) moves to from the current one, going round from the last to
// the first. With none current, `]` takes the first and `[` the last. The pins come in their order,
// each found by `keyOf`: this installation's and then each member's, where two members can each
// have a pin 1 (#2546).
export function stepThrough<T>(
  steps: T[],
  currentKey: string | null,
  direction: 1 | -1,
  keyOf: (step: T) => string
): T | null {
  if (steps.length === 0) return null
  const at = steps.findIndex((step) => keyOf(step) === currentKey)
  if (at === -1) return direction === 1 ? steps[0] : steps[steps.length - 1]
  return steps[(at + direction + steps.length) % steps.length]
}
