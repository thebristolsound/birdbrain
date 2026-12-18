import { motion } from 'motion/react'
import { TriangleAlert } from 'lucide-react'
import { useReduceMotion } from '@renderer/hooks/useReduceMotion'

export interface BannerAction {
  label: string
  onClick: () => void
  disabled?: boolean
}

/**
 * What failed with the annotations, and what to do, in a banner across the top of the
 * screenshot. A failed load and a failed save use the one position, so the two errors look
 * alike. `title` and `body` together are the approved sentence, so they keep its full stops.
 */
export function AnnotationBanner({
  title,
  body,
  actions
}: {
  title: string
  body: string
  actions: BannerAction[]
}) {
  const reduce = useReduceMotion()
  return (
    <div className="pointer-events-none absolute inset-x-0 top-0 z-30 flex justify-center p-3">
      <motion.div
        role="alert"
        data-testid="annotation-banner"
        initial={reduce ? false : { opacity: 0, y: -12 }}
        animate={{ opacity: 1, y: 0 }}
        transition={reduce ? { duration: 0 } : { duration: 0.24, ease: [0.16, 0.84, 0.32, 1] }}
        className="pointer-events-auto flex w-full items-center gap-3 rounded-md border border-danger-line bg-card px-4 py-2.5 shadow-[var(--shadow-menu)]"
      >
        <TriangleAlert aria-hidden className="h-4 w-4 shrink-0 self-start text-danger-fg" />
        <p className="min-w-0 flex-1 text-xs leading-5 text-text-secondary">
          <span className="block text-[13px] font-semibold text-text-primary">{title}</span>{' '}
          <span>{body}</span>
        </p>
        {actions.map(({ label, onClick, disabled }, i) => (
          <button
            key={label}
            type="button"
            onClick={onClick}
            disabled={disabled}
            className={
              i === 0
                ? 'h-7 shrink-0 rounded-md border border-control bg-card px-2.5 text-xs font-medium text-text-primary hover:bg-hover disabled:opacity-50'
                : 'h-7 shrink-0 rounded-md px-2.5 text-xs font-medium text-text-secondary hover:bg-hover hover:text-text-primary disabled:opacity-50'
            }
          >
            {label}
          </button>
        ))}
      </motion.div>
    </div>
  )
}

/** The text Copy details puts on the clipboard: what failed, on which Capture, and why. */
export function failureDetails(what: string, captureId: string, error: unknown): string {
  const code = (error as { code?: unknown } | null)?.code
  const message = error instanceof Error ? error.message : String(error)
  return [
    what,
    `Capture: ${captureId}`,
    ...(typeof code === 'string' ? [`Code: ${code}`] : []),
    `Error: ${message}`,
    `Time: ${new Date().toISOString()}`
  ].join('\n')
}
