import type { JSONContent } from '@tiptap/core'
import { getCapture } from '@main/services/db/captureRepo'
import { getNote, listNotes } from '@main/services/db/noteRepo'
import type { NoteAnchor } from '@shared/noteAnchor'
import { noteDocToText } from '@shared/noteDoc'
import { pinNoteLabel } from '@shared/pinNoteLabel'
import type { Capture, Note, NoteBacklink, NoteReference } from '@shared/types'
import { WITHHELD_MARK, withheldIn } from './withheld'

// A Note is the Operator's text, and an AI client reads it whole. Birdbrain itself writes page
// content beside that text, though: the passage or value an anchor holds, and the page title it
// copies into a Mention's label, a pin's name and the title of a Note made on a Capture. For a
// Capture Withheld from analysis those are left out, or give way to its citation or address
// (#1827). Stored text does not change.

const UNCHECKED_TEXT =
  '[Text not shown: this version of Birdbrain cannot check it for Exhibits withheld from analysis]'

// As long as the excerpt `backlinksForTarget` cuts.
const SNIPPET_LENGTH = 240

// The title the extension's Quote action gives its Note (`quoteNoteTitle` in its background.ts).
const quoteTitle = (page: string): string => `Quote - ${page}`.slice(0, 160)

// A Note title or a Mention label that is `capture`'s page title as Birdbrain copied it, with the
// address in its place; any other text as it is.
function withAddress(text: string, { title, url }: Capture): string {
  const page = title?.trim()
  if (!page) return text
  if (text.trim() === page) return url
  return text === quoteTitle(page) ? quoteTitle(url) : text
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

  function title(note: Note): string {
    const capture = captures.get(note.captureId ?? '') ?? captures.get(note.anchor?.captureId ?? '')
    return capture ? withAddress(note.title, capture) : note.title
  }

  // The Notes whose name in a list or a Mention would hold a withheld page title, by id, with the
  // name to give instead. A pin's Note is named after its pin and Capture.
  let names: Map<string, string> | undefined
  function name(noteId: string): string | undefined {
    if (captures.size === 0) return undefined
    names ??= new Map(
      listNotes(caseId).flatMap((note): Array<[string, string]> => {
        const pinned = note.pin && captures.get(note.pin.captureId)
        if (note.pin && pinned) {
          const pin = { number: note.pin.number, captureTitle: null }
          return [[note.id, pinNoteLabel({ pin, sourceUrl: pinned.url })]]
        }
        const shown = title(note)
        return shown === note.title ? [] : [[note.id, shown]]
      })
    )
    return names.get(noteId)
  }

  // A Mention keeps the label of the day it was written, so one of a Note renamed or deleted since
  // can still hold the page title. With no label it reads `@note`.
  function mentionLabel({ targetType, targetId, label }: Record<string, unknown>): unknown {
    const capture = targetType === 'capture' ? captures.get(String(targetId)) : undefined
    if (capture) return `Exhibit ${capture.exhibitCitation ?? capture.id}`
    if (targetType !== 'note') return label
    const named = name(String(targetId))
    if (named !== undefined || typeof label !== 'string') return named ?? label
    const unpinned = label.replace(/^Pin \d+ · /, '')
    const copied = [...captures.values()].some((c) => withAddress(unpinned, c) !== unpinned)
    return copied ? '' : label
  }

  // A text derived from a Note's document, and the document, with the Mentions relabelled.
  function text<T extends { body: string; bodyDoc?: string }>(given: T): T {
    if (captures.size === 0 || !given.bodyDoc) return given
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
    text,
    note(note: Note): ReadNote {
      const { anchor } = note
      return {
        ...text(note),
        title: title(note),
        anchor: anchor && captures.has(anchor.captureId) ? withoutContent(anchor) : anchor
      }
    },
    reference(row: NoteReference) {
      if (row.targetType === 'capture' && captures.has(row.targetId)) {
        return { ...row, label: null, ...WITHHELD_MARK }
      }
      // A pin's Note has no title, and keeps the empty label.
      if (row.targetType !== 'note' || !row.label) return row
      return { ...row, label: name(row.targetId) ?? row.label }
    },
    backlink(row: NoteBacklink): NoteBacklink {
      const note = captures.size > 0 ? getNote(row.noteId) : undefined
      if (!note) return row
      const { body } = text(note)
      const snippet = body === note.body ? row.snippet : [...body].slice(0, SNIPPET_LENGTH).join('')
      return { ...row, noteTitle: title(note), snippet }
    }
  }
}
