import { useEffect, useMemo, useRef } from 'react'
import { useEditor, useEditorState, type Editor } from '@tiptap/react'
import { EMPTY_NOTE_DOC, plainTextToNoteDoc } from '@shared/noteDoc'
import type { Note } from '@shared/types'
import type { JSONContent } from '@tiptap/core'
import type { Node as PMNode } from '@tiptap/pm/model'
import {
  isMentionTargetType,
  mentionPlainText
} from '@renderer/components/notes/mention/mentionModel'
import { rendererNoteExtensions } from '@renderer/components/notes/mention/rendererNoteExtensions'
import { useMentionSources } from '@renderer/components/notes/mention/useMentionSources'
import { useMentionCreate } from '@renderer/components/notes/mention/useMentionCreate'

export interface UseNoteEditorArgs {
  /** Which case's entities the @/# autocompletes offer. */
  caseId: string
  /** Serialized ProseMirror JSON, or null for a note that predates rich text. */
  bodyDoc?: string | null
  /** Plain text of a legacy note, wrapped into paragraphs when bodyDoc is absent. */
  plainText?: string
  editable?: boolean
  /**
   * Called on every edit with a reader for the serialized document, so a host
   * that needs the document only when it saves does not serialize per keystroke.
   */
  onChange?: (readBodyDoc: () => string) => void
  /**
   * Lands on the contenteditable element itself, not a wrapper — Playwright's
   * fill() needs the element that actually accepts text.
   */
  testId?: string
  /** The note being edited, so it is not offered as a target of itself. */
  noteId?: string
  /** False for a text stored as plain text alone, which cannot hold a Mention. */
  offerMentions?: boolean
  /**
   * False where Enter saves: the list then offers what exists and no `Create …` row, which Enter
   * would take, and the Case would gain a record nobody asked for (#2540).
   */
  offerCreate?: boolean
}

/**
 * Resolve what the editor opens with. A legacy note is lifted into document
 * form here rather than at write time: nothing is rewritten in the database
 * until the investigator actually edits the note.
 */
export function initialNoteDoc(bodyDoc?: string | null, plainText?: string): JSONContent {
  if (bodyDoc) {
    try {
      return JSON.parse(bodyDoc) as JSONContent
    } catch {
      // A body_doc that will not parse is a bug, but losing the note over it
      // would be worse — fall through to the plain text we still have.
    }
  }
  if (plainText) return plainTextToNoteDoc(plainText)
  return EMPTY_NOTE_DOC
}

/**
 * Subscribe to a value derived from the editor, re-rendering only when it changes. The
 * selector reads the `editor` argument rather than the snapshot's: Tiptap hands the snapshot
 * the editor the hook was first given until the next transaction, which on a host's first
 * render is null, so a note that opens with content would read as empty.
 */
export function useNoteEditorState<T>(
  editor: Editor | null,
  select: (editor: Editor) => T,
  withoutEditor: T
): T {
  return (
    useEditorState({ editor, selector: () => (editor ? select(editor) : withoutEditor) }) ??
    withoutEditor
  )
}

/**
 * Keeps a read-only editor on a member's note showing the note as its author last wrote it: the
 * editor reads its content once, when it is built.
 */
export function useFollowedNote(
  editor: Editor | null,
  note: Pick<Note, 'body' | 'bodyDoc'>,
  readOnly: boolean
): void {
  const { body, bodyDoc } = note
  useEffect(() => {
    if (!editor || !readOnly) return
    const doc = initialNoteDoc(bodyDoc, body)
    if (JSON.stringify(editor.getJSON()) === JSON.stringify(doc)) return
    editor.commands.setContent(doc, { emitUpdate: false })
  }, [editor, readOnly, body, bodyDoc])
}

/** What a Mention contributes to a leaf-aware plain-text walk. */
function mentionLeafText(node: PMNode): string {
  if (node.type.name !== 'mention') return ''
  const { targetType, label } = node.attrs
  if (!isMentionTargetType(targetType)) return ''
  return mentionPlainText(targetType, typeof label === 'string' && label ? label : targetType)
}

export function useNoteEditor({
  caseId,
  bodyDoc,
  plainText,
  editable = true,
  onChange,
  testId,
  noteId,
  offerMentions = true,
  offerCreate = true
}: UseNoteEditorArgs): Editor | null {
  const { ref: sourcesRef } = useMentionSources(caseId)
  const createTarget = useMentionCreate(caseId)

  // Behind a ref for the same reason the sources are, plus one of its own: the
  // inline editor on a capture has no note to exclude until autosave creates
  // one, and rebuilding the editor at that moment would destroy the view the
  // investigator is mid-sentence in.
  const excludeRef = useRef(noteId)
  useEffect(() => {
    excludeRef.current = noteId
  }, [noteId])

  // Rebuilding this list rebuilds the editor, so it is keyed on the case
  // alone. The autocompletes read live data through the getters, not from here.
  const extensions = useMemo(
    () =>
      rendererNoteExtensions({
        caseId,
        getSources: () => sourcesRef.current,
        getExcludeNoteId: () => excludeRef.current,
        createTarget: offerCreate ? createTarget : null,
        offerMentions
      }),
    [caseId, sourcesRef, createTarget, offerMentions, offerCreate]
  )

  return useEditor(
    {
      extensions,
      content: initialNoteDoc(bodyDoc, plainText),
      editable,
      editorProps: {
        attributes: {
          class: 'outline-none',
          ...(testId ? { 'data-testid': testId } : {})
        },
        /**
         * Without this a copied Mention contributes the empty string.
         *
         * Tiptap's `renderText` writes `schema.spec.toText`, which only
         * `generateText` reads; ProseMirror's clipboard falls back to
         * `textBetween`, which reads `spec.leafText` — a field Tiptap never
         * sets. So the atom serializes to nothing and a copied paragraph loses
         * the entity it was about.
         */
        clipboardTextSerializer: (slice) =>
          slice.content.textBetween(0, slice.content.size, '\n\n', mentionLeafText)
      },
      // React 19 StrictMode double-invokes effects; deferring the first render
      // keeps the editor from mounting twice into the same element.
      immediatelyRender: false,
      // Re-rendering per transaction stays off (the v3 default): it re-rendered
      // the whole host on every keystroke and cursor move. Anything that reads
      // editor state during render subscribes through useEditorState instead.
      onUpdate: ({ editor }) => onChange?.(() => JSON.stringify(editor.getJSON()))
    },
    // useEditor defaults to `[]`, which builds the editor once and then ignores
    // every later extension list. The chip's node view closes over the case, so
    // without this a case switch that reuses this component leaves chips
    // navigating into the case the operator has left.
    [caseId]
  )
}
