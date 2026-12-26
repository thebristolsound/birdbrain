import type { UndrawnCapture } from '@shared/types'
import { Button } from '@renderer/components/ui'
import { RedactionIcon } from '@renderer/components/captures/annotation/RedactionIcon'
import { captureCount } from '@renderer/components/export/captureCount'

// The approved wording (#2550).
export const undrawnQuestion = (count: number): string =>
  `Couldn't draw annotations on ${captureCount(count)}. Export without them?`

// Not approved yet: what the approved question leaves to be said when a Redaction is among them.
function redactionLine(count: number, workingCopy: boolean, pageArchives: boolean): string {
  const where = workingCopy ? 'the Working Copy' : 'the report'
  if (workingCopy && pageArchives) {
    return count === 1
      ? `1 Capture has a Redaction that cannot be drawn. Its image and its saved page would show what the Redaction hides, so both are left out of ${where}.`
      : `${count} Captures have a Redaction that cannot be drawn. Their images and their saved pages would show what the Redactions hide, so they are left out of ${where}.`
  }
  return count === 1
    ? `1 Capture has a Redaction that cannot be drawn. Its image would show what the Redaction hides, so it is left out of ${where}.`
    : `${count} Captures have a Redaction that cannot be drawn. Their images would show what the Redactions hide, so they are left out of ${where}.`
}

interface UndrawnPromptProps {
  captures: UndrawnCapture[]
  workingCopy: boolean
  // Whether the export includes the saved pages. An Evidence Package keeps every one.
  pageArchives: boolean
  onCancel: () => void
  onContinue: () => void
}

/** Asks before an export goes on without annotations it cannot draw. Nothing is written yet. */
export function UndrawnPrompt({
  captures,
  workingCopy,
  pageArchives,
  onCancel,
  onContinue
}: UndrawnPromptProps) {
  const redacted = captures.filter(({ redaction }) => redaction).length
  return (
    <div className="flex min-h-0 flex-col" data-testid="export-undrawn">
      <div className="min-h-0 flex-1 overflow-y-auto px-6 pt-6">
        <h2 className="mb-3 text-sm font-semibold text-text-primary">
          {undrawnQuestion(captures.length)}
        </h2>
        {redacted > 0 && (
          <p
            className="mb-3 flex gap-2 text-sm text-danger-fg"
            data-testid="export-undrawn-redactions"
          >
            <span className="mt-0.5 shrink-0">
              <RedactionIcon />
            </span>
            {redactionLine(redacted, workingCopy, pageArchives)}
          </p>
        )}
        <ul className="mb-4 overflow-hidden rounded-md border border-border">
          {captures.map(({ captureId, citation, title, reason }) => (
            <li key={captureId} className="border-b border-border px-3 py-2 last:border-b-0">
              <p className="break-words text-sm text-text-primary">
                Exhibit {citation} · {title}
              </p>
              <p className="break-words text-[11px] text-text-muted">{reason}</p>
            </li>
          ))}
        </ul>
      </div>
      <div className="flex shrink-0 justify-end gap-2 border-t border-border px-6 py-4">
        <Button variant="ghost" size="sm" onClick={onCancel}>
          Cancel
        </Button>
        <Button size="sm" onClick={onContinue}>
          Export without
        </Button>
      </div>
    </div>
  )
}
