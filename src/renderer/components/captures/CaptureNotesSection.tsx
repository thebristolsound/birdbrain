import { useEffect } from 'react'
import { useQuery } from '@tanstack/react-query'
import { Plus, StickyNote } from 'lucide-react'
import type { Capture, Note } from '@shared/types'
import { ReadFailed, failedRead } from '@renderer/components/ui'
import { notesQueryOptions, useNotesMutations } from '@renderer/lib/api/notes'
import { formatRelativeTime } from '@renderer/lib/formatRelativeTime'
import { useInlineNoteEditor } from '@renderer/components/captures/useInlineNoteEditor'
import { NoteAuthorName } from '@renderer/components/notes/NoteAuthorName'
import { NoteEditor } from '@renderer/components/notes/NoteEditor'
import { useFollowedNote, useNoteEditor } from '@renderer/components/notes/useNoteEditor'

interface Props {
  capture: Capture
  caseId: string
  now: number
  onOpenAddNote: () => void
}

/**
 * The Notes of one Capture in the details panel. The editor lives here, inside the panel's
 * per-Capture key, so each Capture has its own: Undo reaches back to that note's edits alone (#2772).
 */
export function CaptureNotesSection({ capture, caseId, now, onOpenAddNote }: Props) {
  const notesRead = useQuery(notesQueryOptions(caseId))
  const notesFailure = failedRead(['notes', notesRead])
  const { create: createNote, update: updateNote } = useNotesMutations(caseId)

  // Without the Notes of its pins (#2540): the field edits the latest note here, and typing in it
  // would otherwise write over a pin's note.
  const captureNotes = (notesRead.data ?? []).filter((n) => n.captureId === capture.id && !n.pin)
  const noteCount = captureNotes.length
  // Only its author can change a note, so the field never holds a member's (#2771).
  const ownNotes = captureNotes.filter((n) => !n.author)
  const memberNotes = captureNotes.filter((n) => n.author)

  const inline = useInlineNoteEditor({
    notes: ownNotes,
    captureId: capture.id,
    captureTitle: capture.title || '',
    onCreate: async ({ title, bodyDoc }) => {
      return createNote.mutateAsync({
        caseId,
        captureId: capture.id,
        title,
        bodyDoc,
        sourceUrl: capture.url
      })
    },
    onUpdate: async ({ id, bodyDoc }) => {
      return updateNote.mutateAsync({ id, bodyDoc })
    }
  })

  const noteEditor = useNoteEditor({
    caseId,
    noteId: inline.boundNoteId ?? undefined,
    onChange: inline.change,
    testId: 'inline-note-editor'
  })

  // Push the hook's document into the editor when it changes from outside —
  // the bound note changes, a newer server copy lands, or Esc reverts. Typing
  // does not change `loaded`, so this does not run per keystroke. The equality
  // guard keeps a reload of the same document from resetting the cursor.
  const { loaded } = inline
  useEffect(() => {
    if (!noteEditor) return
    if (JSON.stringify(noteEditor.getJSON()) === loaded.doc) return
    try {
      noteEditor.commands.setContent(JSON.parse(loaded.doc), { emitUpdate: false })
    } catch {
      noteEditor.commands.clearContent()
    }
  }, [noteEditor, loaded])

  async function handleAddNote() {
    if (inline.isDirty()) {
      await inline.flush()
    }
    onOpenAddNote()
  }

  return (
    <section className="border-b border-border px-5 py-4 [&:last-child]:border-b-0">
      <div className="mb-2 flex items-center justify-between">
        <div className="flex items-center gap-2">
          <span className="text-[10px] font-semibold uppercase tracking-wider text-text-faint">
            Notes
          </span>
          {noteCount > 1 && (
            <span className="rounded-full bg-accent-subtle px-1.5 text-[10px] font-semibold text-accent">
              {noteCount} notes
            </span>
          )}
        </div>
        <button
          onClick={handleAddNote}
          title="New note"
          className="flex h-6 w-6 items-center justify-center rounded-md text-text-muted hover:bg-elevated hover:text-text-secondary"
        >
          <Plus className="h-3.5 w-3.5" />
        </button>
      </div>
      {/* The editor writes a second note when it knows of none, so it waits for the read (#683). */}
      {notesFailure && <ReadFailed {...notesFailure} compact />}
      {notesRead.data && (
        <NoteEditor
          editor={noteEditor}
          placeholder="Add a quick note…"
          minHeightClass="min-h-20"
          selectionActions={{
            caseId,
            // The inline editor autosaves, so the note may not exist yet when
            // the Tag action fires; flushing first is what gives it one (#391).
            resolveNoteId: async () => {
              const id = await inline.flush()
              if (!id) throw new Error('Write the note before tagging it')
              return id
            }
          }}
          onBlur={() => void inline.flush()}
          onKeyDown={(e) => {
            // An Escape the editor already handled — dismissing the Mention
            // autocomplete — must not also throw the draft away.
            if (e.defaultPrevented) return
            if (e.key === 'Escape') {
              e.preventDefault()
              inline.revert()
              noteEditor?.commands.blur()
            }
            if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) {
              e.preventDefault()
              void inline.flush()
              noteEditor?.commands.blur()
            }
          }}
        />
      )}
      {inline.savedAt && (
        <p className="mt-1.5 flex items-center gap-1 text-[10px] text-text-faint">
          <StickyNote className="h-3 w-3" />
          Saved {formatRelativeTime(inline.savedAt, now)}
        </p>
      )}
      {memberNotes.map((note) => (
        <MemberNote key={note.id} note={note} now={now} />
      ))}
    </section>
  )
}

function MemberNote({ note, now }: { note: Note; now: number }) {
  const editor = useNoteEditor({
    caseId: note.caseId,
    noteId: note.id,
    bodyDoc: note.bodyDoc,
    plainText: note.body,
    editable: false
  })
  useFollowedNote(editor, note, true)
  return (
    <article data-testid={`member-note-${note.id}`} className="mt-3">
      <div className="mb-1 flex min-w-0 items-center gap-1.5 text-[10px] text-text-faint">
        {note.author ? <NoteAuthorName author={note.author} /> : null}
        <span className="shrink-0">· {formatRelativeTime(note.updatedAt, now)}</span>
        <span className="flex-1" />
        <span className="shrink-0">Read-only</span>
      </div>
      <NoteEditor editor={editor} showToolbar={false} placeholder="" minHeightClass="min-h-0" />
    </article>
  )
}
