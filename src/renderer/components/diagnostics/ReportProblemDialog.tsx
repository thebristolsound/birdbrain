import { useState } from 'react'
import {
  Button,
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
  DialogFooter,
  Label,
  Textarea
} from '@renderer/components/ui'
import { notify } from '@renderer/lib/notify'
import { createBugReport } from '@renderer/lib/api/diagnostics'

interface ReportProblemDialogProps {
  open: boolean
  onOpenChange: (open: boolean) => void
  correlationId?: string
}

// Mirrors BUG_REPORT_ENTRIES in src/main/services/bugReport.ts. Restated here
// rather than imported — the renderer must not import a main-process module
// (see eslint's import boundary for src/main), so this list is the disclosure
// contract's renderer-side copy. If bugReport.ts's entry list ever changes,
// this must change with it for the "what's included" disclosure to stay true.
// birdbrain.log and birdbrain.log.1 collapse into one display line below,
// since .1 is the same log rotated out at its size cap.
const DISCLOSURE_ITEMS: Array<{ name: string; detail: string }> = [
  {
    name: 'report.md',
    detail:
      "your description, the date, app version, platform, installation ID, and the error's log entry ID if any"
  },
  {
    name: 'diagnostics.json',
    detail:
      'versions, performance figures, database size and schema version, record counts, whether the signing key is encrypted and timestamping is on, and the last 20 launches that found Birdbrain already open (when, and their version, platform and install format)'
  },
  { name: 'sessions.json', detail: 'a record of your last 20 app launches (for crash detection)' },
  {
    name: 'birdbrain.log',
    detail:
      "the app's log and the one before it, with ids, error codes and stack traces but no URLs, Case names or paths from your computer"
  }
]

export function ReportProblemDialog({
  open,
  onOpenChange,
  correlationId
}: ReportProblemDialogProps) {
  const [whatYouDid, setWhatYouDid] = useState('')
  const [whatYouExpected, setWhatYouExpected] = useState('')
  const [whatHappened, setWhatHappened] = useState('')
  const [submitting, setSubmitting] = useState(false)

  async function handleSubmit(): Promise<void> {
    setSubmitting(true)
    try {
      const result = await createBugReport({
        whatYouDid,
        whatYouExpected,
        whatHappened,
        correlationId
      })
      // null means the tester cancelled the save-file dialog — leave this
      // dialog open with what they typed intact so they can try again.
      if (result) onOpenChange(false)
    } catch (cause) {
      // An unwritable destination, a full disk, or a failure building the zip
      // rejects here. Without this catch the rejection is unhandled (the submit
      // handler is invoked with `void`), the dialog just stops spinning, and the
      // tester is given no reason and no next step — in the one workflow whose
      // entire job is reporting that something went wrong. notify.error is both
      // visible and durable, so the failure to file a report is itself in the
      // log. The dialog stays open and the typed text is untouched.
      notify.error('Could not save the diagnostic report. Try a different folder.', {
        code: 'app.bug_report_failed',
        cause
      })
    } finally {
      setSubmitting(false)
    }
  }

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent onClose={() => onOpenChange(false)} className="max-w-lg">
        <DialogHeader>
          <DialogTitle>Report a problem</DialogTitle>
        </DialogHeader>

        <div className="space-y-3">
          <div>
            <Label htmlFor="report-what-did">What did you do?</Label>
            <Textarea
              id="report-what-did"
              rows={2}
              value={whatYouDid}
              onChange={(e) => setWhatYouDid(e.target.value)}
            />
          </div>
          <div>
            <Label htmlFor="report-what-expected">What did you expect?</Label>
            <Textarea
              id="report-what-expected"
              rows={2}
              value={whatYouExpected}
              onChange={(e) => setWhatYouExpected(e.target.value)}
            />
          </div>
          <div>
            <Label htmlFor="report-what-happened">What happened?</Label>
            <Textarea
              id="report-what-happened"
              rows={2}
              value={whatHappened}
              onChange={(e) => setWhatHappened(e.target.value)}
            />
          </div>

          <div className="rounded-md border border-border bg-surface p-3 text-xs text-text-muted">
            <p className="mb-1.5 font-medium text-text-secondary">This bundle will contain:</p>
            <ul className="list-inside list-disc space-y-0.5">
              {DISCLOSURE_ITEMS.map(({ name, detail }) => (
                <li key={name}>
                  <span className="font-mono text-text-secondary">{name}</span> — {detail}
                </li>
              ))}
            </ul>
            <p className="mt-2">
              No captures, database or settings file. Saved on your computer and never sent: you
              attach it yourself.
            </p>
            <p className="mt-2">
              Exports carry your installation ID and the Case and Capture ids in the log, so a
              public issue with this file can be linked to them.
            </p>
          </div>
        </div>

        <DialogFooter>
          <Button variant="ghost" size="sm" onClick={() => onOpenChange(false)}>
            Cancel
          </Button>
          <Button size="sm" onClick={() => void handleSubmit()} disabled={submitting}>
            {submitting ? 'Creating…' : 'Create report'}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
