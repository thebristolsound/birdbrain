import type { AnnotationPin } from '@shared/types'
import type { PinAnnotation } from '@renderer/components/captures/annotation/pinGeometry'

// One row of the Pins tab: a pin with its note, or the number of a deleted pin, which no pin
// takes again (#2538).
export type PinsTabRow = { kind: 'pin'; pin: AnnotationPin } | { kind: 'deleted'; number: number }

// The filter as plain text, whatever its case: the same match keeps a row and marks its note.
const filterPattern = (q: string, flags: string) =>
  new RegExp(q.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), flags)

// The rows in number order. A filter keeps the pins whose note holds the text, whatever its case,
// and leaves the deleted numbers out: they have no note to match.
export function pinsTabRows(pins: AnnotationPin[], deleted: number[], query: string): PinsTabRow[] {
  const q = query.trim()
  const pattern = filterPattern(q, 'i')
  const kept: PinsTabRow[] = pins
    .filter((pin) => q === '' || pattern.test(pin.body))
    .map((pin) => ({ kind: 'pin', pin }))
  const gaps: PinsTabRow[] = q === '' ? deleted.map((number) => ({ kind: 'deleted', number })) : []
  const numberOf = (row: PinsTabRow) => (row.kind === 'pin' ? row.pin.number : row.number)
  return [...kept, ...gaps].sort((a, b) => numberOf(a) - numberOf(b))
}

// A note split around each match of the filter, for the tab to mark the matches. The match runs on
// the note as written: a lower-cased copy can differ in length (İ becomes two characters), and its
// positions would then cut the note in the wrong places.
export function matchParts(body: string, query: string): Array<{ text: string; match: boolean }> {
  const q = query.trim()
  if (q === '') return [{ text: body, match: false }]
  const pattern = filterPattern(q, 'gi')
  const parts: Array<{ text: string; match: boolean }> = []
  let at = 0
  for (const found of body.matchAll(pattern)) {
    if (found.index > at) parts.push({ text: body.slice(at, found.index), match: false })
    parts.push({ text: found[0], match: true })
    at = found.index + found[0].length
  }
  if (at < body.length) parts.push({ text: body.slice(at), match: false })
  return parts
}

// The pin `]` (forward) or `[` (back) moves to from the selected one, in number order, going round
// from the last to the first. With no pin selected, `]` takes the first and `[` the last.
export function stepPin(
  pins: PinAnnotation[],
  selectedId: string | null,
  direction: 1 | -1
): PinAnnotation | null {
  const ordered = [...pins].sort((a, b) => a.number - b.number)
  return stepThrough(ordered, selectedId, direction, (p) => p.id)
}

// The same step through pins already in their order, each found by `keyOf`: this installation's
// pins and then each member's, where two members can each have a pin 1 (#2546).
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
