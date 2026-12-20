import { useEffect, useRef, useState, type CSSProperties, type KeyboardEvent } from 'react'
import { EditorContent } from '@tiptap/react'
import { Lock, TriangleAlert, Trash2 } from 'lucide-react'
import { useNoteEditor, useNoteEditorState } from '@renderer/components/notes/useNoteEditor'
import { mentionSuggestionOpen } from '@renderer/components/notes/mention/mentionSuggestion'

// What a pin's note saves: its text, and the document that carries its Mentions (#2540).
export interface PinNoteText {
  body: string
  bodyDoc?: string
}

interface Props {
  open: boolean
  // Another member's pin (#2546): its note shows, and nothing edits or deletes it.
  readOnly?: boolean
  // A pin dropped in this sitting and not yet given its note. Cancel discards
  // it; a saved pin opens on its note instead, with a delete control.
  isDraft: boolean
  // The pin, whose Note has the same id: its note cannot mention itself.
  pinId?: string
  // The Case the note is saved in, which its Mentions are offered from.
  caseId: string
  caseName: string
  initialBody: string
  initialBodyDoc?: string | null
  // The text of this pin's note whose write failed, kept for the Operator to save again.
  unsaved?: PinNoteText
  // The text is kept as plain text on the pin alone, with no Note behind it.
  plainText?: boolean
  meta: string
  // Shown above the note: what the report does with this pin.
  warning?: string
  // Where the popover sits over the canvas, already resolved to the pin's
  // on-screen position by the editor.
  style?: CSSProperties
  saving?: boolean
  onSave: (text: PinNoteText) => void
  onDiscardUnsaved?: () => void
  onCancelDraft: () => void
  onDelete: () => void
  onClose: () => void
  // Goes to the note in Notes, offered under a note that is read-only here.
  onOpenInNotes?: () => void
}

export const PIN_NOTE_PLACEHOLDER = 'Add a note. @ to mention.'
export const PIN_NOTE_PLAIN_PLACEHOLDER = 'Add a note.'

export function PinCommentPopover({
  open,
  readOnly = false,
  isDraft,
  pinId,
  caseId,
  caseName,
  initialBody,
  initialBodyDoc,
  unsaved,
  plainText = false,
  meta,
  warning,
  style,
  saving,
  onSave,
  onDiscardUnsaved,
  onCancelDraft,
  onDelete,
  onClose,
  onOpenInNotes
}: Props) {
  const [editing, setEditing] = useState(false)

  useEffect(() => {
    // Only on the open transition, so a refetch after a save does not close an edit.
    if (open) setEditing(false)
  }, [open])

  if (!open) return null

  const composing = !readOnly && (isDraft || editing || unsaved !== undefined)
  const cancel = () => {
    onDiscardUnsaved?.()
    if (isDraft) onCancelDraft()
    else setEditing(false)
  }
  const escape = isDraft ? onCancelDraft : onClose

  return (
    <div
      role="dialog"
      aria-label={meta}
      data-testid="pin-popover"
      style={style}
      onKeyDown={(e) => {
        // An open Mention list takes Escape first, and marks the key handled.
        if (e.key !== 'Escape' || e.defaultPrevented) return
        e.stopPropagation()
        escape()
      }}
      className="absolute z-[25] w-56 cursor-default"
    >
      {/* The entrance is on an inner box: the outer one's transform places the popover. */}
      <div
        className={`pin-note-enter ${isDraft ? 'pin-note-enter-dropped' : ''} rounded-md border border-border-strong bg-card p-2.5 text-left shadow-xl`}
      >
        {warning && (
          <p
            role="note"
            data-testid="pin-warning"
            className="mb-2 flex gap-1.5 rounded border border-warning-line bg-warning-surface px-2 py-1.5 text-[11px] leading-[1.45] text-warning-fg"
          >
            <TriangleAlert aria-hidden className="mt-px h-3 w-3 shrink-0" strokeWidth={2} />
            {warning}
          </p>
        )}
        {composing ? (
          <PinNoteComposer
            pinId={pinId}
            caseId={caseId}
            caseName={caseName}
            body={unsaved ? unsaved.body : initialBody}
            bodyDoc={unsaved ? (unsaved.bodyDoc ?? null) : (initialBodyDoc ?? null)}
            failed={unsaved !== undefined && !saving}
            plainText={plainText}
            submitLabel={isDraft ? 'Add pin' : 'Save'}
            saving={saving}
            onSubmit={onSave}
            onCancel={cancel}
            onEscape={escape}
          />
        ) : (
          <>
            {/* Clicking the note is how a pin's own note is corrected after it is saved. */}
            {readOnly ? (
              <p
                data-testid="pin-note-read-only"
                className="whitespace-pre-wrap break-words text-[11px] leading-[1.55] text-text-primary"
              >
                {initialBody || <span className="italic text-text-faint">No note</span>}
              </p>
            ) : (
              <button
                type="button"
                onClick={() => setEditing(true)}
                title="Edit note"
                data-testid="pin-note-text"
                className="block w-full whitespace-pre-wrap break-words text-left text-[11px] leading-[1.55] text-text-primary"
              >
                {initialBody || <span className="italic text-text-faint">No note</span>}
              </button>
            )}
            <div className="mt-2 flex items-center gap-1.5">
              {readOnly && (
                <Lock
                  role="img"
                  aria-label="Read-only"
                  className="h-3 w-3 shrink-0 text-text-faint"
                />
              )}
              <span className="text-[10px] text-text-faint">{meta}</span>
              <span className="flex-1" />
              {readOnly && onOpenInNotes && (
                <button
                  type="button"
                  onClick={onOpenInNotes}
                  className="shrink-0 rounded px-1 py-0.5 text-[10px] text-accent hover:bg-accent-subtle"
                >
                  Open in Notes
                </button>
              )}
              {!readOnly && (
                <button
                  type="button"
                  onClick={onDelete}
                  title="Delete pin"
                  aria-label="Delete pin"
                  className="grid h-[22px] w-[22px] place-items-center rounded text-danger-fg hover:bg-elevated"
                >
                  <Trash2 className="h-3 w-3" strokeWidth={1.9} />
                </button>
              )}
            </div>
          </>
        )}
      </div>
    </div>
  )
}

interface ComposerProps {
  pinId?: string
  caseId: string
  caseName: string
  body: string
  bodyDoc: string | null
  // The last write of this text failed.
  failed: boolean
  plainText: boolean
  submitLabel: string
  saving?: boolean
  onSubmit: (text: PinNoteText) => void
  onCancel: () => void
  onEscape: () => void
}

// The note being written: the Notes editor, with its Mentions, saved as a Note in the Case. Enter
// saves and Shift+Enter starts a new line; while a Mention list is open, Enter is the list's. The
// text stays here until it is stored, so a write that fails loses none of it.
function PinNoteComposer({
  pinId,
  caseId,
  caseName,
  body,
  bodyDoc,
  failed,
  plainText,
  submitLabel,
  saving = false,
  onSubmit,
  onCancel,
  onEscape
}: ComposerProps) {
  const placeholder = plainText ? PIN_NOTE_PLAIN_PLACEHOLDER : PIN_NOTE_PLACEHOLDER
  const editor = useNoteEditor({
    caseId,
    noteId: pinId,
    bodyDoc,
    plainText: body,
    testId: 'pin-note-input',
    offerMentions: !plainText,
    offerCreate: false
  })
  const empty = useNoteEditorState(editor, (e) => e.isEmpty, true)

  // The caret goes in the note as soon as it opens.
  useEffect(() => {
    editor?.commands.focus('end')
  }, [editor])
  // While a write is under way the note takes no typing, which its answer would discard. After one
  // that failed the caret goes back, unless the Operator has moved on to another field.
  const wasSaving = useRef(false)
  useEffect(() => {
    if (!editor || wasSaving.current === saving) return
    wasSaving.current = saving
    editor.setEditable(!saving, false)
    const active = document.activeElement
    if (!saving && (active === null || active === document.body)) editor.commands.focus('end')
  }, [editor, saving])

  const submit = () => {
    if (!editor || saving) return
    onSubmit(
      editor.isEmpty ? { body: '' } : { body: '', bodyDoc: JSON.stringify(editor.getJSON()) }
    )
  }

  // In the capture phase, so the editor never sees an Enter that saves, nor takes an Escape for a
  // `#` or `@` word that has no list open.
  const onKeyDownCapture = (e: KeyboardEvent<HTMLDivElement>) => {
    const save = e.key === 'Enter' && !e.shiftKey
    if ((!save && e.key !== 'Escape') || e.nativeEvent.isComposing || !editor) return
    if (mentionSuggestionOpen(editor)) return
    e.preventDefault()
    e.stopPropagation()
    if (save) submit()
    else onEscape()
  }

  return (
    <div onKeyDownCapture={onKeyDownCapture}>
      <div className="relative rounded border border-input bg-canvas px-2 py-1.5 text-[11px] leading-normal text-text-primary focus-within:border-accent">
        {empty ? (
          <p
            aria-hidden
            className="pointer-events-none absolute left-2 top-1.5 text-[11px] text-text-faint"
          >
            {placeholder}
          </p>
        ) : null}
        <EditorContent
          editor={editor}
          aria-label={placeholder}
          className="max-h-40 min-h-[34px] overflow-y-auto [&_.tiptap]:outline-none"
        />
      </div>
      {failed ? (
        <p
          role="alert"
          data-testid="pin-note-failed"
          className="mt-1.5 text-[10px] font-medium text-danger-fg"
        >
          Not saved
        </p>
      ) : plainText ? null : (
        <p data-testid="pin-note-footer" className="mt-1.5 truncate text-[10px] text-text-faint">
          Saves as a Note in {caseName}
        </p>
      )}
      <div className="mt-2 flex justify-end gap-1.5">
        <button
          type="button"
          onClick={onCancel}
          className="h-6 rounded px-2 text-[11px] text-text-muted hover:bg-elevated"
        >
          Cancel
        </button>
        <button
          type="button"
          onClick={submit}
          disabled={saving || !editor}
          className="h-6 rounded bg-accent-fill px-2.5 font-display text-[11px] font-semibold text-white hover:bg-accent-fill-hover disabled:opacity-40"
        >
          {submitLabel}
        </button>
      </div>
    </div>
  )
}
