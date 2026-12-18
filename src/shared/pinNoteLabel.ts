import type { Note, NotePin } from '@shared/types'

// How a pin's Note is named (#2540). It has no title of its own, so it reads as its pin and the
// Capture the pin is on. Here so the activity feed, which the main process titles, says the same
// as Notes does.

// The Capture a pin note is on, by name: its title, or once it is deleted the host of the address
// the note kept.
export function pinCaptureName(note: {
  pin?: Pick<NotePin, 'captureTitle'>
  sourceUrl?: Note['sourceUrl']
}): string {
  if (note.pin?.captureTitle) return note.pin.captureTitle
  if (note.sourceUrl) {
    try {
      return new URL(note.sourceUrl).host || note.sourceUrl
    } catch {
      return note.sourceUrl
    }
  }
  return 'Deleted capture'
}

// `Pin 2 · Schedule change notice`.
export function pinNoteLabel(note: {
  pin: Pick<NotePin, 'number' | 'captureTitle'>
  sourceUrl?: Note['sourceUrl']
}): string {
  return `Pin ${note.pin.number} · ${pinCaptureName(note)}`
}
