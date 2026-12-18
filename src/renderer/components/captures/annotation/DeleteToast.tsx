import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import { motion } from 'motion/react'
import { Trash2 } from 'lucide-react'
import type { AnnotationShape } from '@shared/types'
import type {
  Deletion,
  useAnnotationEditor
} from '@renderer/components/captures/annotation/useAnnotationEditor'
import { useReduceMotion } from '@renderer/hooks/useReduceMotion'

type EditorApi = ReturnType<typeof useAnnotationEditor>

export const DELETE_TOAST_MS = 6000

// A pin deleted alone says its number is retired: the next pin never takes it (#2538).
export function deletedText(gone: AnnotationShape[]): string {
  const [only] = gone
  if (gone.length === 1 && only.kind === 'pin') {
    return `Pin ${only.number} deleted. Its number is retired.`
  }
  return gone.length === 1 ? 'Annotation deleted' : `${gone.length} annotations deleted`
}

/**
 * The toast a delete of the selection raises, for as long as its Undo would
 * undo that delete: 6 seconds, until the next change, or until annotating ends.
 */
export function useDeleteToast(editor: EditorApi, annotating: boolean) {
  const { deletion, step, undo } = editor
  // The delete the viewer opened with was already reported.
  const [seen, setSeen] = useState(deletion)
  const [shown, setShown] = useState<Deletion | null>(null)
  if (deletion !== seen) {
    setSeen(deletion)
    setShown(deletion)
  }
  // Leaving annotating ends the offer, so starting again does not bring it back.
  if (!annotating && shown) setShown(null)
  const current = shown && annotating && shown.step === step ? shown : null
  // The editor's latest step and whether the offer stands, which a click on a toast still fading
  // out reads: one that fades because the offer ended undoes nothing.
  const stepRef = useRef(step)
  const offeredRef = useRef(annotating)
  useLayoutEffect(() => {
    stepRef.current = step
    offeredRef.current = annotating
  })

  useEffect(() => {
    if (!current) return
    const timer = setTimeout(() => setShown(null), DELETE_TOAST_MS)
    return () => clearTimeout(timer)
  }, [current])

  return {
    deletion: current,
    undo: () => {
      // Only the delete it reports, once: a second click on the fading toast undoes nothing.
      if (offeredRef.current && current && current.step === stepRef.current) undo()
      setShown(null)
    }
  }
}

interface Props {
  deletion: Deletion
  onUndo: () => void
  // Where the hint sits: above the bar, or lower with the tools on the rail.
  bottom?: number
}

/** Above the tool bar, where the hint shows, which steps aside for it. */
export function DeleteToast({ deletion, onUndo, bottom = 74 }: Props) {
  const reduce = useReduceMotion()
  return (
    <div
      className="pointer-events-none absolute inset-x-0 z-30 flex justify-center px-3"
      style={{ bottom }}
    >
      <motion.div
        role="status"
        data-testid="annotation-delete-toast"
        initial={reduce ? false : { opacity: 0, y: 8 }}
        animate={reduce ? { opacity: 1, y: 0 } : { opacity: 1, y: [8, -2, 0] }}
        exit={reduce ? undefined : { opacity: 0, y: 8 }}
        transition={reduce ? { duration: 0 } : { duration: 0.26, ease: 'easeOut' }}
        className="pointer-events-auto relative flex items-center gap-2.5 overflow-hidden rounded-[6px] border border-border bg-elevated py-1.5 pr-1.5 pl-3 text-xs text-text-primary shadow-[var(--shadow-menu)]"
      >
        <Trash2 aria-hidden className="h-3.5 w-3.5 text-text-muted" />
        <span className="font-medium">{deletedText(deletion.gone)}</span>
        <button
          type="button"
          onClick={onUndo}
          aria-keyshortcuts="Control+Z"
          className="flex h-6 items-center gap-1.5 rounded-md px-2 font-medium text-accent hover:bg-hover"
        >
          Undo
          <kbd className="rounded border border-border px-1 font-mono text-[10px] text-text-muted">
            Ctrl Z
          </kbd>
        </button>
        {!reduce && (
          <motion.span
            aria-hidden
            className="absolute inset-x-0 bottom-0 h-0.5 origin-left bg-accent"
            initial={{ scaleX: 1 }}
            animate={{ scaleX: 0 }}
            transition={{ duration: DELETE_TOAST_MS / 1000, ease: 'linear' }}
          />
        )}
      </motion.div>
    </div>
  )
}
