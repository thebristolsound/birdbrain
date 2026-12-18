import { useEffect, useState, type CSSProperties } from 'react'
import { Lock, TriangleAlert, Trash2 } from 'lucide-react'

interface Props {
  open: boolean
  // Another member's pin (#2546): its note shows, and nothing edits or deletes it.
  readOnly?: boolean
  // A pin dropped in this sitting and not yet given its note. Cancel discards
  // it; a saved pin opens on its note instead, with a delete control.
  isDraft: boolean
  initialBody: string
  meta: string
  // Shown above the note: what the report does with this pin.
  warning?: string
  // Where the popover sits over the canvas, already resolved to the pin's
  // on-screen position by the editor.
  style?: CSSProperties
  saving?: boolean
  onSave: (body: string) => void
  onCancelDraft: () => void
  onDelete: () => void
  onClose: () => void
}

const PLACEHOLDER = 'What does this pin mark?'

export function PinCommentPopover({
  open,
  readOnly = false,
  isDraft,
  initialBody,
  meta,
  warning,
  style,
  saving,
  onSave,
  onCancelDraft,
  onDelete,
  onClose
}: Props) {
  const [body, setBody] = useState(initialBody)
  const [editing, setEditing] = useState(false)

  useEffect(() => {
    // Only reset on open transition; intentionally omit initialBody from deps
    // to avoid clobbering user input when bundle refetches after a save
    if (open) {
      setBody(initialBody)
      setEditing(false)
    }
  }, [open])

  if (!open) return null

  const composing = !readOnly && (isDraft || editing)
  const cancel = () => {
    if (isDraft) onCancelDraft()
    else setEditing(false)
  }

  return (
    <div
      role="dialog"
      aria-label={meta}
      data-testid="pin-popover"
      style={style}
      onKeyDown={(e) => {
        if (e.key !== 'Escape') return
        e.stopPropagation()
        if (isDraft) onCancelDraft()
        else onClose()
      }}
      className="absolute z-[25] w-56 cursor-default rounded-md border border-border-strong bg-card p-2.5 text-left shadow-xl"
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
        <>
          <textarea
            value={body}
            onChange={(e) => setBody(e.target.value)}
            rows={2}
            autoFocus
            placeholder={PLACEHOLDER}
            className="w-full resize-none rounded border border-input bg-canvas px-2 py-1.5 text-[11px] leading-normal text-text-primary outline-none"
          />
          <div className="mt-2 flex justify-end gap-1.5">
            <button
              type="button"
              onClick={cancel}
              className="h-6 rounded px-2 text-[11px] text-text-muted hover:bg-elevated"
            >
              Cancel
            </button>
            <button
              type="button"
              onClick={() => onSave(body)}
              disabled={saving}
              className="h-6 rounded bg-accent-fill px-2.5 font-display text-[11px] font-semibold text-white hover:bg-accent-fill-hover disabled:opacity-40"
            >
              {isDraft ? 'Add pin' : 'Save'}
            </button>
          </div>
        </>
      ) : (
        <>
          {readOnly ? (
            <p
              data-testid="pin-note-read-only"
              className="whitespace-pre-wrap break-words text-[11px] leading-[1.55] text-text-primary"
            >
              {initialBody || <span className="italic text-text-faint">No note</span>}
            </p>
          ) : (
            /* The design shows the note read-only; clicking it is how a pin's
               note is still corrected after it is saved. */
            <button
              type="button"
              onClick={() => setEditing(true)}
              title="Edit note"
              className="block w-full whitespace-pre-wrap break-words text-left text-[11px] leading-[1.55] text-text-primary"
            >
              {initialBody || <span className="italic text-text-faint">No note</span>}
            </button>
          )}
          <div className="mt-2 flex items-center gap-1.5">
            {readOnly && <Lock aria-hidden className="h-3 w-3 shrink-0 text-text-faint" />}
            <span className="text-[10px] text-text-faint">{meta}</span>
            <span className="flex-1" />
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
  )
}
