import { useEffect, useState } from 'react'
import { motion } from 'motion/react'
import { Lock } from 'lucide-react'
import { readOnlyText } from '@renderer/components/captures/annotation/memberLayers'
import { useReduceMotion } from '@renderer/hooks/useReduceMotion'

// How long the message stays.
export const READ_ONLY_TOAST_MS = 4000
// One toast's height and a gap, for this one to stand above another.
export const TOAST_STEP = 46

// The message a try at changing another member's annotation raises (#2546), until it times out,
// the next try replaces it, or annotating ends.
export function useReadOnlyToast(annotating: boolean) {
  const [shown, setShown] = useState<{ name: string; seq: number } | null>(null)
  if (!annotating && shown) setShown(null)
  useEffect(() => {
    if (!shown) return
    const timer = setTimeout(() => setShown(null), READ_ONLY_TOAST_MS)
    return () => clearTimeout(timer)
  }, [shown])
  return {
    shown,
    show: (name: string) => setShown((held) => ({ name, seq: (held?.seq ?? 0) + 1 })),
    dismiss: () => setShown(null)
  }
}

interface Props {
  name: string
  // Where the hint sits: above the bar, or lower with the tools on the rail.
  bottom?: number
  // Opens the Layers tab, where the member's annotations can be hidden (#2547).
  onOpenLayers?: () => void
}

/** Above the tool bar, where the hint and the delete toast show. */
export function ReadOnlyToast({ name, bottom = 74, onOpenLayers }: Props) {
  const reduce = useReduceMotion()
  return (
    <div
      className="pointer-events-none absolute inset-x-0 z-30 flex justify-center px-3"
      style={{ bottom }}
    >
      <motion.div
        role="status"
        data-testid="annotation-read-only-toast"
        initial={reduce ? false : { opacity: 0, y: 8 }}
        animate={reduce ? { opacity: 1, y: 0 } : { opacity: 1, y: [8, -2, 0] }}
        exit={reduce ? undefined : { opacity: 0, y: 8 }}
        transition={reduce ? { duration: 0 } : { duration: 0.26, ease: 'easeOut' }}
        className="pointer-events-auto flex items-center gap-2.5 rounded-[6px] border border-border bg-elevated py-1.5 pr-1.5 pl-3 text-xs text-text-primary shadow-[var(--shadow-menu)]"
      >
        <Lock aria-hidden className="h-3.5 w-3.5 shrink-0 text-text-muted" />
        <span className="font-medium">{readOnlyText(name, onOpenLayers !== undefined)}</span>
        {onOpenLayers && (
          <button
            type="button"
            onClick={onOpenLayers}
            className="flex h-6 items-center rounded-md px-2 font-medium text-accent hover:bg-hover"
          >
            Open Layers
          </button>
        )}
      </motion.div>
    </div>
  )
}
