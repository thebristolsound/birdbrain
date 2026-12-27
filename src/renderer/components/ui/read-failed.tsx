import { Button } from '@renderer/components/ui/button'
import { cn } from '@renderer/lib/utils'

// The parts of a React Query result these helpers read.
interface Read {
  data: unknown
  isError: boolean
  error: unknown
  refetch: () => unknown
}

/** A read that failed with nothing cached, in the shape `ReadFailed` shows. */
export interface ReadFailure {
  what: string
  error: unknown
  onRetry: () => void
}

/**
 * The first of these reads that failed and holds no rows, or null. Its Retry
 * runs every one that did. A failed refetch keeps its earlier rows, so it is
 * not a failure here: the rows stay on screen (#683).
 */
export function failedRead(...reads: (readonly [what: string, read: Read])[]): ReadFailure | null {
  const failed = reads.filter(([, read]) => read.isError && read.data === undefined)
  if (failed.length === 0) return null
  const [what, { error }] = failed[0]
  return { what, error, onRetry: () => failed.forEach(([, read]) => void read.refetch()) }
}

interface ReadFailedProps extends ReadFailure {
  /** One left-aligned line, for a menu, a popover or a notice above rows that were read. */
  compact?: boolean
  className?: string
}

/** What a view shows in place of its empty text when the read behind it failed. */
export function ReadFailed({ what, error, onRetry, compact, className }: ReadFailedProps) {
  return (
    <div
      data-testid="read-failed"
      className={cn(
        'flex gap-2',
        compact ? 'flex-wrap items-center' : 'flex-col items-center justify-center p-9 text-center',
        className
      )}
    >
      <div
        className={cn('min-w-0 break-words text-danger-fg', compact ? 'text-[11px]' : 'text-xs')}
      >
        Failed to load {what}: {error instanceof Error ? error.message : 'Unknown error'}
      </div>
      <Button variant="outline" size="sm" onClick={onRetry}>
        Retry
      </Button>
    </div>
  )
}

/** Stands where a number would, when the read that gives the number has not succeeded. */
export function UnreadValue() {
  return (
    <span role="img" aria-label="Not read" title="Not read">
      —
    </span>
  )
}
