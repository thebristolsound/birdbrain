import type { Capture } from '@shared/types'
import { UnreadValue } from '@renderer/components/ui'

interface CoverageStripProps {
  /** The recent captures, newest first — one cell each. Undefined while unread. */
  captures: Capture[] | undefined
  /** Which of those this signal covers. Undefined while unread. */
  captureIds: string[] | undefined
  /** Fill for a covered cell: the tag's own colour, or the accent. */
  fill: string
  label: string
}

// One cell per recent capture, filled where the signal covers it. Read as a
// shape, not as data: the point is whether a selector fires across the case or
// only at one end of it.
export function CoverageStrip({ captures, captureIds, fill, label }: CoverageStripProps) {
  // An empty cell says the signal missed that capture, so an unread strip draws none.
  if (!captures || !captureIds) {
    return (
      <div
        className="shrink-0 text-xs text-text-faint"
        role="img"
        aria-label={`${label}: recent captures not read`}
        data-testid="coverage-strip"
      >
        <UnreadValue />
      </div>
    )
  }
  const covered = new Set(captureIds)

  return (
    <div
      // Once the name is at its smallest, the cells narrow so the count stays in the row.
      className="flex min-w-0 gap-[3px]"
      role="img"
      aria-label={`${label}: ${captureIds.length} of ${captures.length} recent captures`}
      data-testid="coverage-strip"
    >
      {captures.map((capture) => (
        <span
          key={capture.id}
          // The capture's own title, so hovering a cell answers "which page?"
          // without leaving the screen.
          title={capture.title || capture.url}
          data-covered={covered.has(capture.id) ? 'true' : 'false'}
          className="h-[10px] w-[10px] rounded-[2px]"
          style={{
            background: covered.has(capture.id)
              ? fill
              : 'color-mix(in srgb, var(--color-text-primary) 9%, transparent)'
          }}
        />
      ))}
    </div>
  )
}
