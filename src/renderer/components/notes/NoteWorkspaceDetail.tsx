import { useEffect, useMemo, useState, type MutableRefObject } from 'react'
import { useBlocker, useNavigate } from '@tanstack/react-router'
import { useQuery, type UseQueryResult } from '@tanstack/react-query'
import { ArrowRight, Camera, PanelRight, Trash2, TriangleAlert } from 'lucide-react'
import type { Note, Tag } from '@shared/types'
import type { MentionTargetType } from '@shared/noteDoc'
import { captureDeletionsQueryOptions, useNotesMutations } from '@renderer/lib/api/notes'
import { choosePin } from '@renderer/components/captures/annotation/openPin'
import { useAppStore } from '@renderer/stores/appStore'
import { ReadFailed, failedRead } from '@renderer/components/ui'
import { NoteEditor } from '@renderer/components/notes/NoteEditor'
import {
  useFollowedNote,
  useNoteEditor,
  useNoteEditorState
} from '@renderer/components/notes/useNoteEditor'
import { NoteAuthorName } from '@renderer/components/notes/NoteAuthorName'
import { useNoteAutosave } from '@renderer/components/notes/useNoteAutosave'
import {
  deletedCaptureNotices,
  editorMentions,
  isReadOnlyNote,
  noteAge,
  noteMentions
} from '@renderer/components/notes/notesWorkspaceModel'
import { useNoteCaptureLink } from '@renderer/components/notes/useNoteCaptureLink'
import { useMentionResolver } from '@renderer/components/notes/mention/useMentionSources'
import {
  mentionKindName,
  mentionRoute,
  mentionSelection,
  noteLabel
} from '@renderer/components/notes/mention/mentionModel'
import { TagBadge } from '@renderer/components/tags/TagBadge'
import { PinNumber } from '@renderer/components/notes/PinNumber'
import { pinCaptureName } from '@shared/pinNoteLabel'

export interface NoteWorkspaceDetailProps {
  requestDelete?: boolean
  clearDeleteRequest?: () => void
  note: Note
  notes: Note[]
  noteTagsRead: UseQueryResult<Record<string, Tag[]>>
  flushRef: MutableRefObject<(() => Promise<boolean>) | null>
  onDelete: (id: string) => Promise<void>
}

export function NoteWorkspaceDetail({
  note,
  notes,
  noteTagsRead,
  flushRef,
  onDelete,
  requestDelete,
  clearDeleteRequest
}: NoteWorkspaceDetailProps) {
  const { update } = useNotesMutations(note.caseId)
  const { title, changeTitle, changeBody, state, flush, savedAt } = useNoteAutosave(
    note,
    update.mutateAsync
  )
  const readOnly = isReadOnlyNote(note)
  const editor = useNoteEditor({
    caseId: note.caseId,
    noteId: note.id,
    bodyDoc: note.bodyDoc,
    plainText: note.body,
    editable: !readOnly,
    onChange: changeBody,
    testId: 'note-body-input'
  })
  useFollowedNote(editor, note, readOnly)
  const deletionsRead = useQuery(captureDeletionsQueryOptions(note.caseId))
  const deletions = deletionsRead.data
  // The notice stays, in its form for a deletion nobody recorded, so the failure shows under it.
  const deletionsFailure = failedRead(['who deleted the Capture and when', deletionsRead])
  const noteTagsFailure = failedRead(["the note's tags", noteTagsRead])
  // A pin's own copy is no Note, and a Note of another author can hold its id.
  const tags = note.pin?.copy ? [] : (noteTagsRead.data?.[note.id] ?? [])
  const navigate = useNavigate()
  const resolve = useMentionResolver(note.caseId)
  const captureLink = useNoteCaptureLink(note, resolve)
  const [railOpen, setRailOpen] = useState(true)
  const [confirmDelete, setConfirmDelete] = useState(false)
  useEffect(() => {
    if (requestDelete) {
      setConfirmDelete(true)
      clearDeleteRequest?.()
    }
  }, [requestDelete, clearDeleteRequest])
  useEffect(() => {
    flushRef.current = flush
    return () => {
      flushRef.current = null
    }
  }, [flushRef, flush])
  useBlocker({ shouldBlockFn: async () => !(await flush()), enableBeforeUnload: state !== 'saved' })

  async function openTarget(type: MentionTargetType, id: string) {
    if (!(await flush())) return
    const store = useAppStore.getState()
    const selection = mentionSelection(type)
    if (selection === 'capture') store.setSelectedCaptureId(id)
    else if (selection === 'note') store.setSelectedNoteId(id)
    else if (selection === 'exhibit') store.openFileExhibit(id)
    else store.setSelectedSignalId(id)
    void navigate({ to: mentionRoute(type), params: { caseId: note.caseId } })
  }
  // The way back from a pin's Note to its pin: the Capture's Screenshot view, or the image
  // Exhibit's editor, with the pin selected.
  async function showPin() {
    if (!note.pin || !(await flush())) return
    void navigate({ to: choosePin(note.pin, note.id), params: { caseId: note.caseId } })
  }
  // From the editor rather than the saved draft so the rail follows typing; the
  // subscription re-renders only when the list of mentions changes.
  const mentions = useNoteEditorState(
    editor,
    (editor) => editorMentions(editor.state.doc),
    noteMentions(note.bodyDoc)
  )
  const outgoing = [...new Map(mentions.map((m) => [`${m.targetType}:${m.targetId}`, m])).values()]
  // Parses every note in the case, so it must not rerun on each keystroke.
  const incoming = useMemo(
    () =>
      notes.filter(
        (n) =>
          n.id !== note.id &&
          noteMentions(n.bodyDoc).some((m) => m.targetType === 'note' && m.targetId === note.id)
      ),
    [notes, note.id]
  )
  const notices = useMemo(
    () => deletedCaptureNotices(note, mentions, notes, deletions ?? []),
    [note, mentions, notes, deletions]
  )

  return (
    <main
      className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden bg-canvas"
      aria-label="Note workspace"
    >
      <header className="border-b border-border px-7 pb-3 pt-5">
        {note.pin || readOnly ? (
          // A pin's Note has no title of its own; it is named by its pin and Capture. A member's
          // note has one, which only its author can change (#2771).
          <h1
            data-testid="note-title"
            className="font-display text-[22px] font-extrabold tracking-tight text-text-primary"
          >
            {noteLabel(note, 'Untitled note')}
          </h1>
        ) : (
          <input
            aria-label="Note title"
            data-testid="note-title-input"
            value={title}
            placeholder="Untitled note"
            onChange={(e) => changeTitle(e.target.value)}
            onBlur={() => void flush()}
            className="w-full border-0 bg-transparent font-display text-[22px] font-extrabold tracking-tight text-text-primary outline-none"
          />
        )}
        <div className="mt-2 flex flex-wrap items-center gap-2 text-[11px] text-text-faint">
          {note.author ? <NoteAuthorName author={note.author} /> : null}
          <span>{noteAge(note.createdAt)}</span>
          {captureLink === 'deleted' ? (
            <span
              data-testid="note-deleted-capture"
              title="The linked capture was deleted"
              className="inline-flex max-w-[280px] items-center gap-1 rounded-full border border-border bg-surface px-2 py-0.5 text-[10px] text-text-faint"
            >
              <Camera className="h-3 w-3 shrink-0" />
              <span className="truncate">Deleted capture</span>
            </span>
          ) : note.captureId ? (
            <button
              title="Open linked capture"
              onClick={() => void openTarget('capture', note.captureId!)}
              className="inline-flex max-w-[280px] items-center gap-1 rounded-full border border-border bg-surface px-2 py-0.5 text-[10px] text-text-muted hover:text-accent"
            >
              <Camera className="h-3 w-3 shrink-0" />
              <span className="truncate">{note.sourceUrl || 'Linked capture'}</span>
            </button>
          ) : null}
          <span className="flex-1" />
          <button
            title="Toggle note context"
            aria-label="Toggle note context"
            aria-expanded={railOpen}
            onClick={() => setRailOpen((v) => !v)}
            className="rounded p-1 hover:bg-elevated"
          >
            <PanelRight className="h-3.5 w-3.5" />
          </button>
          {readOnly ? (
            <span
              data-testid="note-read-only"
              className="rounded-full border border-border px-2 py-0.5 text-[10px] text-text-muted"
            >
              Read-only
            </span>
          ) : confirmDelete ? (
            <>
              <button
                data-testid="note-confirm-delete"
                onClick={async () => {
                  if (await flush()) await onDelete(note.id)
                }}
                className="text-danger-fg"
              >
                Confirm delete
              </button>
              <button onClick={() => setConfirmDelete(false)}>Cancel</button>
            </>
          ) : (
            <button
              data-testid="note-delete"
              title="Delete note"
              aria-label="Delete note"
              onClick={() => setConfirmDelete(true)}
              className="rounded p-1 hover:bg-elevated"
            >
              <Trash2 className="h-3.5 w-3.5" />
            </button>
          )}
        </div>
        {tags.length > 0 ? (
          <ul
            aria-label="Note tags"
            data-testid="note-tags"
            className="mt-2 flex flex-wrap items-center gap-1"
          >
            {tags.map((tag) => (
              <li key={tag.id} className="flex">
                <TagBadge tag={tag} />
              </li>
            ))}
          </ul>
        ) : null}
        {noteTagsFailure ? <ReadFailed {...noteTagsFailure} compact className="mt-2" /> : null}
      </header>
      <div className="flex min-h-0 flex-1 overflow-hidden">
        <div className="min-w-0 flex-1 overflow-y-auto">
          {notices.length > 0 ? (
            <div
              role="note"
              data-testid="note-deleted-capture-notice"
              className="mx-7 mt-4 space-y-1 rounded-md border border-warning-line bg-warning-surface px-3 py-2 text-xs text-warning-fg"
            >
              {notices.map((notice) => (
                <p key={notice.key} className="flex gap-2">
                  <TriangleAlert aria-hidden className="mt-0.5 h-3.5 w-3.5 shrink-0" />
                  <span>
                    {notice.mention ? (
                      <span className="font-semibold">{notice.mention} </span>
                    ) : null}
                    {notice.text}
                  </span>
                </p>
              ))}
            </div>
          ) : null}
          {notices.length > 0 && deletionsFailure ? (
            <ReadFailed {...deletionsFailure} compact className="mx-7 mt-2" />
          ) : null}
          {note.pin ? (
            <div
              data-testid="note-pin-card"
              className="mx-7 mt-4 flex items-center gap-2 rounded-md border border-border bg-surface px-3 py-2"
            >
              <PinNumber number={note.pin.number} hue={note.pin.authorHue} />
              <span className="min-w-0 truncate text-xs font-semibold text-text-primary">
                Pin {note.pin.number} on {pinCaptureName(note)}
              </span>
              <span className="shrink-0 rounded-full bg-accent/10 px-2 py-0.5 text-[10px] text-accent">
                Pin note
              </span>
              <span className="flex-1" />
              {note.pin.captureDeleted ? null : (
                <button
                  type="button"
                  data-testid="note-show-on-screenshot"
                  onClick={() => void showPin()}
                  className="inline-flex shrink-0 items-center gap-1.5 rounded border border-border px-2.5 py-1 text-xs text-text-secondary hover:bg-elevated"
                >
                  <ArrowRight className="h-3.5 w-3.5" />
                  {note.pin.onImage ? 'Show on image' : 'Show on screenshot'}
                </button>
              )}
            </div>
          ) : null}
          <NoteEditor
            editor={editor}
            showToolbar={!readOnly}
            workspace
            placeholder="Start writing — type @ to link captures, notes and files, # for selectors and tags."
            minHeightClass="min-h-64"
            onBlur={() => void flush()}
            selectionActions={{
              caseId: note.caseId,
              resolveNoteId: async () => {
                if (!(await flush())) throw new Error('Save the note before tagging it')
                return note.id
              }
            }}
          />
        </div>
        {railOpen ? (
          <aside
            aria-label="Note context"
            className="w-60 shrink-0 overflow-y-auto border-l border-border bg-surface/60 p-4"
          >
            <h2 className="font-display text-xs font-semibold text-text-primary">Context</h2>
            <details open className="mt-5">
              <summary className="cursor-pointer text-[10px] font-semibold uppercase tracking-wide text-text-muted">
                Links out · {outgoing.length}
              </summary>
              {outgoing.length ? (
                outgoing.map((m) => {
                  const target = resolve(m.targetType, m.targetId)
                  return (
                    <button
                      key={`${m.targetType}:${m.targetId}`}
                      disabled={target.status !== 'resolved'}
                      onClick={() => void openTarget(m.targetType, m.targetId)}
                      className="mt-2 block w-full truncate rounded px-2 py-1 text-left text-xs text-text-secondary hover:bg-elevated disabled:opacity-50"
                    >
                      {target.label || m.label}{' '}
                      <span className="text-text-faint">
                        · {target.status === 'missing' ? 'Deleted' : mentionKindName(m.targetType)}
                      </span>
                    </button>
                  )
                })
              ) : (
                <p className="mt-2 text-[11px] text-text-faint">
                  This note doesn’t link to anything yet.
                </p>
              )}
            </details>
            <details open className="mt-5">
              <summary className="cursor-pointer text-[10px] font-semibold uppercase tracking-wide text-text-muted">
                Linked mentions · {incoming.length}
              </summary>
              {incoming.length ? (
                incoming.map((n) => (
                  <button
                    key={n.id}
                    onClick={() => void openTarget('note', n.id)}
                    className="mt-2 block w-full border-l-2 border-accent/45 bg-surface p-2 text-left text-xs"
                  >
                    <span className="block truncate font-semibold text-text-primary">
                      {noteLabel(n, 'Untitled note')}
                    </span>
                    <span className="line-clamp-2 text-[11px] text-text-muted">{n.body}</span>
                  </button>
                ))
              ) : (
                <p className="mt-2 text-[11px] text-text-faint">Nothing links here yet.</p>
              )}
            </details>
          </aside>
        ) : null}
      </div>
      <footer className="flex flex-wrap items-center justify-between gap-2 border-t border-border bg-surface px-7 py-2 text-[10px] text-text-faint">
        <span>
          <kbd className="rounded border border-border px-1 font-mono">@</kbd> links captures, notes
          &amp; files · <kbd className="rounded border border-border px-1 font-mono">#</kbd>{' '}
          selectors &amp; tags
        </span>
        <span role="status">
          {state === 'saved'
            ? `Saved ${noteAge(readOnly ? note.updatedAt : savedAt)}`
            : state === 'saving'
              ? 'Saving…'
              : state === 'error'
                ? 'Could not save'
                : 'Unsaved changes'}
          {state === 'error' ? (
            <button className="ml-2 text-accent" onClick={() => void flush()}>
              Retry save
            </button>
          ) : null}
        </span>
      </footer>
    </main>
  )
}
