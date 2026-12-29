import type { JSONContent } from '@tiptap/core'
import { getCapture } from '@main/services/db/captureRepo'
import { getExhibit } from '@main/services/db/exhibitRepo'
import { getNote, listNotes } from '@main/services/db/noteRepo'
import type { NoteAnchor } from '@shared/noteAnchor'
import { noteDocToText } from '@shared/noteDoc'
import { pinNoteLabel } from '@shared/pinNoteLabel'
import type { AnnotationPin, Capture, Note, NoteBacklink, NoteReference } from '@shared/types'
import { WITHHELD_MARK, withheldIn } from './withheld'

// A Note is the Operator's text, and an AI client reads it whole. Birdbrain itself writes page
// content beside that text, though: the passage or value an anchor holds, and the page title it
// copies into a Mention's label, a pin's name and the title of a Note made on a Capture. For a
// Capture Withheld from analysis those are left out, or give way to its citation or address
// (#1827). Stored text does not change.
//
// Once such a Capture is deleted, a page title copied into the title of a Note is no longer compared
// with anything, and is returned as if it were the Operator's words.

const UNCHECKED_TEXT =
  '[Text not shown: this version of Birdbrain cannot check it for Exhibits withheld from analysis]'

// As long as the excerpt `backlinksForTarget` cuts.
const SNIPPET_LENGTH = 240

// How a title starts that the extension's Quote action gives its Note (`quoteNoteTitle` in its
// background.ts).
const QUOTE = 'Quote - '

// The title of a Note on `capture`, with the address in place of a page title Birdbrain or the
// extension copied; any other title as it is. The extension names a Note after the tab as it is
// when the Operator quotes it, which can differ from the title the Capture holds, so the start of
// the title tells.
function withAddress(text: string, { title, url }: Capture): string {
  if (text.startsWith(QUOTE)) return `${QUOTE}${url}`.slice(0, 160)
  return text.trim() && text.trim() === title?.trim() ? url : text
}

function withoutContent(anchor: NoteAnchor): Partial<NoteAnchor> {
  const { captureId } = anchor
  switch (anchor.kind) {
    case 'capture':
    case 'region':
      return anchor
    case 'text':
      return { kind: 'text', captureId, textOffset: anchor.textOffset }
    case 'finding': {
      if (anchor.finding === 'selectorMatch') {
        return { kind: 'finding', finding: 'selectorMatch', captureId }
      }
      const { category, subcategory } = anchor
      return { kind: 'finding', finding: 'extractedData', captureId, category, subcategory }
    }
  }
}

// A Note as an AI client reads it: an anchor on a withheld Capture lacks its passage or value.
export type ReadNote = Omit<Note, 'anchor'> & { anchor?: Partial<NoteAnchor> }

// How the Notes of one Case read to an AI client. Built once per tool call.
export function noteReader(caseId: string) {
  const withheld = withheldIn(caseId)
  const captures = new Map<string, Capture>()
  for (const id of withheld) {
    const capture = getCapture(id)
    if (capture) captures.set(id, capture)
  }
  // Settings > Database deletes a Capture's row and leaves its Exhibit, so look for the Capture.
  const deleted = [...withheld].some(
    (id) => !captures.has(id) && (getExhibit(id)?.kind ?? 'capture') === 'capture'
  )
  // Whether a text in this Case can hold the title of a withheld Capture.
  const guarded = captures.size > 0 || deleted

  function title(note: Note): string {
    const capture = captures.get(note.captureId ?? '') ?? captures.get(note.anchor?.captureId ?? '')
    return capture ? withAddress(note.title, capture) : note.title
  }

  // What each Note of a guarded Case is called now, by id, with no withheld page title Birdbrain
  // can recognise. A pin's Note is named after its pin and Capture.
  let names: Map<string, string> | undefined
  function name(noteId: string): string | undefined {
    if (!guarded) return undefined
    names ??= new Map(
      listNotes(caseId).map((note): [string, string] => {
        if (!note.pin) return [note.id, title(note)]
        const pinned = captures.get(note.pin.captureId)
        const { number, captureTitle } = note.pin
        const pin = { number, captureTitle: pinned ? null : captureTitle }
        return [note.id, pinNoteLabel({ pin, sourceUrl: pinned?.url ?? note.sourceUrl })]
      })
    )
    return names.get(noteId)
  }

  // A Mention keeps the label of the day it was written, which can hold the page title long after
  // the Note it names was renamed or deleted, so it takes the Note's present name instead. With no
  // label it reads `@note` or `@capture`.
  function mentionLabel({ targetType, targetId, label }: Record<string, unknown>): unknown {
    const id = String(targetId)
    if (targetType === 'note') return name(id) ?? ''
    if (targetType !== 'capture' || !withheld.has(id)) return label
    const capture = captures.get(id)
    return capture ? `Exhibit ${capture.exhibitCitation ?? id}` : ''
  }

  // A text derived from a Note's document, and the document, with the Mentions relabelled.
  function text<T extends { body: string; bodyDoc?: string }>(given: T): T {
    if (!guarded || !given.bodyDoc) return given
    let changed = false
    const relabel = (node: JSONContent): JSONContent => {
      if (node.type === 'mention' && node.attrs) {
        const label = mentionLabel(node.attrs)
        if (label === node.attrs.label) return node
        changed = true
        return { ...node, attrs: { ...node.attrs, label } }
      }
      return node.content ? { ...node, content: node.content.map(relabel) } : node
    }
    try {
      const doc = relabel(JSON.parse(given.bodyDoc) as JSONContent)
      if (!changed) return given
      return { ...given, body: noteDocToText(doc), bodyDoc: JSON.stringify(doc) }
    } catch {
      return { ...given, body: UNCHECKED_TEXT, bodyDoc: undefined }
    }
  }

  return {
    withheld,
    name,
    // A pin with no Note of its author's here shows its own plain copy, where a Mention is only its
    // label after an `@`.
    pin(given: AnnotationPin): AnnotationPin {
      const copy = given.noteState === 'pin' || given.noteState === 'taken'
      if (guarded && copy && given.body.includes('@')) return { ...given, body: UNCHECKED_TEXT }
      return text(given)
    },
    note(note: Note): ReadNote {
      const { anchor } = note
      return {
        ...text(note),
        title: title(note),
        anchor: anchor && withheld.has(anchor.captureId) ? withoutContent(anchor) : anchor
      }
    },
    reference(row: NoteReference) {
      if (row.targetType === 'capture' && withheld.has(row.targetId)) {
        return { ...row, label: null, ...WITHHELD_MARK }
      }
      // A pin's Note has no title, and keeps the empty label.
      if (row.targetType !== 'note' || !row.label) return row
      return { ...row, label: name(row.targetId) ?? row.label }
    },
    backlink(row: NoteBacklink): NoteBacklink {
      const note = guarded ? getNote(row.noteId) : undefined
      if (!note) return row
      const { body } = text(note)
      const snippet = body === note.body ? row.snippet : [...body].slice(0, SNIPPET_LENGTH).join('')
      return { ...row, noteTitle: title(note), snippet }
    }
  }
}
