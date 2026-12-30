import { useId } from 'react'
import { CircleAlert, Info } from 'lucide-react'
import type { AnnotationSummary } from '@shared/types'
import type { AnnotationGroup } from '@shared/annotationGroups'
import { Switch } from '@renderer/components/ui'
import { RedactionIcon } from '@renderer/components/captures/annotation/RedactionIcon'
import { captureCount, imageCount } from '@renderer/components/export/captureCount'

// The approved wording (#2550).
const KINDS: ReadonlyArray<readonly [Exclude<AnnotationGroup, 'redactions'>, string]> = [
  ['boxes', 'Rectangles and arrows'],
  ['highlights', 'Highlights'],
  ['labels', 'Text labels'],
  ['strokes', 'Free-draw'],
  ['pins', 'Pins and notes']
]
const REDACTIONS_EVIDENCE =
  'Solid black in the report only. The Evidence Package keeps every original.'
// Not approved yet: the uploaded images, and the two exports beside the Case (#1195).
const REDACTIONS_WORKING_COPY =
  'Solid black in the copied screenshots and uploaded images. The Case, a Case Archive and an Evidence Package keep every original.'
const EVERY_MEMBER = "Includes every member's annotations. Legends name each author."

// Not approved yet (#2615). The count is of AnnotationSummary.pagesLeftOutCount, so what it calls a
// Redaction can be an annotation or a layer that cannot be read.
function pagesLeftOutLine(count: number | null): string {
  if (count === null) {
    return 'The saved page of each Capture with a Redaction is left out, because the page would show what the Redaction hides.'
  }
  return count === 1
    ? 'The saved page of 1 Capture is left out, because the page would show what a Redaction hides.'
    : `The saved pages of ${captureCount(count)} are left out, because the pages would show what a Redaction hides.`
}

// Not approved yet (#1195). As for the pages, what it counts can be an annotation that could be a
// Redaction. The export asks about one it cannot draw.
function redactedImagesLine(count: number | null): string {
  if (count === null) {
    return 'Each uploaded image with a Redaction is replaced by a PNG copy with its Redactions drawn in, without the files Birdbrain made from it.'
  }
  return count === 1
    ? `${imageCount(count)} has a Redaction. The Working Copy holds a PNG copy of it with the Redaction drawn in, and not the original or the files Birdbrain made from it.`
    : `${imageCount(count)} have a Redaction. The Working Copy holds a PNG copy of each with its Redactions drawn in, and not the originals or the files Birdbrain made from them.`
}

function RedactionLine({ testId, children }: { testId: string; children: string }) {
  return (
    <p className="mb-4 flex gap-1.5 text-xs text-text-secondary" data-testid={testId}>
      <Info aria-hidden className="mt-px h-3.5 w-3.5 shrink-0" strokeWidth={1.8} />
      <span className="min-w-0">{children}</span>
    </p>
  )
}

/** The saved pages a Working Copy leaves out. `count` is null when it could not be read. */
export function PagesLeftOut({ count }: { count: number | null }) {
  if (count === 0) return null
  return <RedactionLine testId="export-pages-left-out">{pagesLeftOutLine(count)}</RedactionLine>
}

/** The uploaded images a Working Copy redacts. `count` is null when it could not be read. */
export function RedactedImages({ count }: { count: number | null }) {
  if (count === 0) return null
  return <RedactionLine testId="export-redacted-images">{redactedImagesLine(count)}</RedactionLine>
}

/** The Redactions the export would draw: an Evidence Package draws none on an uploaded image. */
function redactionTally(summary: AnnotationSummary, workingCopy: boolean): string {
  const { groups, redactedCaptureCount, imageRedactions, redactedImageCount } = summary
  const parts = [
    ...(groups.redactions > 0
      ? [`${groups.redactions} on ${captureCount(redactedCaptureCount)}`]
      : []),
    ...(workingCopy && imageRedactions > 0
      ? [`${imageRedactions} on ${imageCount(redactedImageCount)}`]
      : [])
  ]
  return parts.join(' · ') || '0'
}

interface AnnotationChoicesProps {
  // Absent while it is read, and when the read failed: the switches still work, without counts.
  summary: AnnotationSummary | undefined
  // How many Captures the export covers.
  total: number | undefined
  without: ReadonlySet<AnnotationGroup>
  onSwitch: (group: AnnotationGroup, on: boolean) => void
  workingCopy: boolean
  sharedCase: boolean
}

/** The annotations the export draws: a switch for each group, and Redactions on their own. */
export function AnnotationChoices({
  summary,
  total,
  without,
  onSwitch,
  workingCopy,
  sharedCase
}: AnnotationChoicesProps) {
  const id = useId()
  const unverified = summary?.unverifiedAuthors ?? []
  return (
    <section className="mb-4" aria-labelledby={`${id}-heading`} data-testid="export-annotations">
      <h3 id={`${id}-heading`} className="mb-2 text-sm text-text-muted">
        {workingCopy ? 'Annotations in the copied screenshots' : 'Annotations in the report'}
        {summary && total !== undefined && ` · ${summary.captureCount} of ${captureCount(total)}`}
      </h3>
      <ul className="overflow-hidden rounded-md border border-border">
        {KINDS.map(([group, label]) => (
          <li
            key={group}
            className="flex items-center gap-2 border-b border-border px-3 py-2 last:border-b-0"
          >
            <span id={`${id}-${group}`} className="text-sm font-medium text-text-primary">
              {label}
            </span>
            {summary && (
              <span
                className="font-mono text-[11px] text-text-muted"
                data-testid={`export-annotations-${group}`}
              >
                {summary.groups[group]}
              </span>
            )}
            <Switch
              className="ml-auto"
              aria-labelledby={`${id}-${group}`}
              checked={!without.has(group)}
              onChange={(on) => onSwitch(group, on)}
            />
          </li>
        ))}
      </ul>
      <div className="mt-2 flex items-start gap-2 rounded-md border border-border-strong px-3 py-2">
        <span className="mt-0.5 shrink-0 text-text-primary">
          <RedactionIcon />
        </span>
        <div className="min-w-0 flex-1">
          <span id={`${id}-redactions`} className="text-sm font-medium text-text-primary">
            Redactions
          </span>
          {summary && (
            <span
              className="ml-2 font-mono text-[11px] text-text-muted"
              data-testid="export-annotations-redactions"
            >
              {redactionTally(summary, workingCopy)}
            </span>
          )}
          <p id={`${id}-redactions-line`} className="text-xs text-text-secondary">
            {workingCopy ? REDACTIONS_WORKING_COPY : REDACTIONS_EVIDENCE}
          </p>
        </div>
        <Switch
          className="mt-0.5"
          aria-labelledby={`${id}-redactions`}
          aria-describedby={`${id}-redactions-line`}
          checked={!without.has('redactions')}
          onChange={(on) => onSwitch('redactions', on)}
        />
      </div>
      {sharedCase && (
        <p className="mt-2 flex gap-1.5 text-[11px] text-text-muted">
          <Info aria-hidden className="mt-px h-3.5 w-3.5 shrink-0" strokeWidth={1.8} />
          {EVERY_MEMBER}
        </p>
      )}
      {/* Not approved yet: the report names the same authors. */}
      {unverified.length > 0 && (
        <p
          className="mt-2 flex gap-1.5 text-[11px] text-warning-fg"
          data-testid="export-annotations-unverified"
        >
          <CircleAlert aria-hidden className="mt-px h-3.5 w-3.5 shrink-0" strokeWidth={1.8} />
          <span className="min-w-0 break-words">
            Left out, because their signatures did not verify: annotations by{' '}
            {unverified.join(', ')}.
          </span>
        </p>
      )}
    </section>
  )
}
