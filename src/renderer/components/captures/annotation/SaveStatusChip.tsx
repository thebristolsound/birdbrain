import { AnimatePresence, motion } from 'motion/react'
import { LoaderCircle, TriangleAlert } from 'lucide-react'
import { useReduceMotion } from '@renderer/hooks/useReduceMotion'
import type { SaveStatus } from '@renderer/components/captures/annotation/useLayerAutosave'

/**
 * Whether the annotations are saved, in the header while annotating (#2535): `Saving…` with a
 * spinner, then a check that draws itself beside `Saved`, or a red `Not saved` that nudges once
 * and offers Retry when trying again can help.
 */
export function SaveStatusChip({ status, onRetry }: { status: SaveStatus; onRetry: () => void }) {
  const reduce = useReduceMotion()
  const fade = reduce ? { duration: 0 } : { duration: 0.2 }
  return (
    <span role="status" data-testid="annotation-save-status" className="flex shrink-0 items-center">
      <AnimatePresence mode="wait" initial={false}>
        {status.status === 'saving' && (
          <motion.span
            key="saving"
            initial={reduce ? false : { opacity: 0 }}
            animate={{ opacity: 1 }}
            exit={reduce ? undefined : { opacity: 0 }}
            transition={fade}
            className="flex items-center gap-1.5 text-xs text-text-muted"
          >
            <LoaderCircle
              aria-hidden
              className={`h-3.5 w-3.5 ${reduce ? '' : 'animate-spin'}`}
              strokeWidth={2}
            />
            Saving…
          </motion.span>
        )}
        {status.status === 'saved' && (
          <motion.span
            key="saved"
            initial={reduce ? false : { opacity: 0 }}
            animate={{ opacity: 1 }}
            exit={reduce ? undefined : { opacity: 0 }}
            transition={fade}
            className="flex items-center gap-1.5 text-xs text-text-muted"
          >
            <svg
              aria-hidden
              width={14}
              height={14}
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              strokeWidth={2.4}
              strokeLinecap="round"
              strokeLinejoin="round"
            >
              <motion.path
                d="M5 12.5 10 17.5 19 7"
                initial={reduce ? false : { pathLength: 0 }}
                animate={{ pathLength: 1 }}
                transition={reduce ? { duration: 0 } : { duration: 0.32, ease: 'easeOut' }}
              />
            </svg>
            Saved
          </motion.span>
        )}
        {status.status === 'failed' && (
          <motion.span
            // A new failure nudges again.
            key={`failed-${String(status.failure.kind)}`}
            initial={reduce ? false : { x: 0 }}
            animate={reduce ? { x: 0 } : { x: [0, -4, 4, -2, 0] }}
            transition={reduce ? { duration: 0 } : { duration: 0.32 }}
            className="flex h-7 items-center gap-1.5 rounded-full border border-danger-line bg-danger-surface py-0.5 pr-0.5 pl-2 text-xs font-medium text-danger-fg"
          >
            <TriangleAlert aria-hidden className="h-3.5 w-3.5" strokeWidth={2} />
            <span className={status.failure.retries ? '' : 'pr-1.5'}>Not saved</span>
            {status.failure.retries && (
              <button
                type="button"
                onClick={onRetry}
                className="h-6 rounded-full bg-card px-2 text-xs font-medium text-text-primary hover:bg-hover"
              >
                Retry
              </button>
            )}
          </motion.span>
        )}
      </AnimatePresence>
    </span>
  )
}
