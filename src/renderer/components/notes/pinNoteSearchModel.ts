import type { Note, NotePin } from '@shared/types'
import { matchParts } from '@shared/textMatch'
import { pinCaptureName } from '@shared/pinNoteLabel'

// The pin note search's results as it shows them (#2548).

export type PinNote = Note & { pin: NotePin }

export interface PinNoteGroup {
  captureId: string
  onImage: boolean
  // The Capture's title, or the host of its address once it is deleted; an image Exhibit's name.
  title: string
  address: string
  // Each with its place in the whole list, which the arrow keys walk across the groups.
  rows: Array<{ note: PinNote; index: number }>
}

// One group per Capture or image Exhibit, in the order the search returns them.
export function groupByCapture(notes: Note[]): PinNoteGroup[] {
  const groups = new Map<string, PinNoteGroup>()
  let index = 0
  for (const note of notes) {
    if (!note.pin) continue
    const { captureId } = note.pin
    const group = groups.get(captureId) ?? {
      captureId,
      onImage: note.pin.onImage === true,
      title: pinCaptureName(note),
      address: note.pin.onImage
        ? 'Image Exhibit'
        : (note.sourceUrl ?? '').replace(/^https?:\/\//, ''),
      rows: []
    }
    group.rows.push({ note: note as PinNote, index: index++ })
    groups.set(captureId, group)
  }
  return [...groups.values()]
}

// How much of a note shows before its first match, so the match is on the row's one line.
const LEAD = 40

// A note split around its matches, cut so the first match is near the start.
export function snippetParts(body: string, query: string): Array<{ text: string; match: boolean }> {
  const parts = matchParts(body, query)
  const [first] = parts
  if (!first || first.match || parts.length === 1 || first.text.length <= LEAD) return parts
  const tail = first.text.slice(-LEAD)
  // From the next whole word, when the cut falls inside one.
  const text = `…${/^\S*\s(?=\S)/.test(tail) ? tail.replace(/^\S*\s+/, '') : tail}`
  return [{ text, match: false }, ...parts.slice(1)]
}

const count = (n: number, one: string) => `${n} ${one}${n === 1 ? '' : 's'}`

// The approved footer, `4 pins in 3 Captures`, with the images beside them when there are any.
export function resultSummary(groups: PinNoteGroup[]): string {
  const pins = groups.reduce((n, g) => n + g.rows.length, 0)
  const images = groups.filter((g) => g.onImage).length
  const captures = groups.length - images
  const places = [
    ...(captures > 0 ? [count(captures, 'Capture')] : []),
    ...(images > 0 ? [count(images, 'image')] : [])
  ]
  return `${count(pins, 'pin')} in ${places.join(' and ')}`
}

// The author a result names: the roster's name for a member, this Operator's for their own pins.
// `accent` is this installation's hue alone (memberHues.ts).
export function pinAuthor(pin: NotePin, operatorName: string | undefined): string {
  if (pin.authorHue === 'accent') return operatorName?.trim() || 'You'
  return pin.authorName ?? 'Unknown member'
}
