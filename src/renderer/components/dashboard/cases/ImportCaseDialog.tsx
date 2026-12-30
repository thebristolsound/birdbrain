import { useEffect, useId, useRef, useState } from 'react'
import { useNavigate } from '@tanstack/react-router'
import { motion } from 'motion/react'
import { Lock, ShieldCheck, ShieldAlert, ShieldQuestion } from 'lucide-react'
import type {
  ArchiveInspectReport,
  ArchiveVerificationResult,
  EncryptedArchive
} from '@shared/types'
import { refusalCode } from '@shared/ipc'
import { presets } from '@renderer/lib/motion'
import { openEncryptedCaseArchive, useCasesMutations } from '@renderer/lib/api/cases'
import {
  Button,
  Input,
  Label,
  trapTab,
  useModalEscape,
  useModalFocus
} from '@renderer/components/ui'
import { ExportProgress } from '@renderer/components/export/ExportProgress'

interface ImportCaseDialogProps {
  // An encrypted archive has no report until its passphrase opens it.
  report: ArchiveInspectReport | EncryptedArchive
  onClose: () => void
}

// An archive that can be imported. The passphrase that opened it is kept here, because the import
// decrypts the file again, and goes when the dialog closes.
interface OpenArchive {
  report: ArchiveInspectReport
  passphrase?: string
}

type ImportArchive = ReturnType<typeof useCasesMutations>['importArchive']

export function ImportCaseDialog({ report, onClose }: ImportCaseDialogProps) {
  const [unlocked, setUnlocked] = useState<OpenArchive | null>(null)
  const archive: OpenArchive | null = 'encrypted' in report ? unlocked : { report }
  const { importArchive } = useCasesMutations()

  const panelRef = useRef<HTMLDivElement>(null)
  const titleId = useId()

  // Mounted only while open, so the modal hooks run with `open` fixed true and
  // hand focus back when the dialog unmounts. Escape follows the overlay
  // click: it cannot abandon an import that is already running.
  useModalFocus(true, panelRef)
  useModalEscape(true, () => {
    if (!importArchive.isPending) onClose()
  })

  return (
    <motion.div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/60"
      onClick={importArchive.isPending ? undefined : onClose}
      {...presets.overlay}
    >
      <motion.div
        ref={panelRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        tabIndex={-1}
        className="neu-overlay flex max-h-[80vh] w-[30rem] flex-col overflow-hidden rounded-2xl"
        onClick={(e) => e.stopPropagation()}
        onKeyDown={(e) => trapTab(e, panelRef.current)}
        {...presets.modal}
      >
        {/* The heading and the actions stay in view; the report between them scrolls. The panel
            stops at 80vh so the toast for a failed import, at the foot of the window, does not
            cover the actions. */}
        <div className="shrink-0 border-b border-border px-6 pb-4 pt-6">
          <h2 id={titleId} className="text-lg font-semibold text-text-primary">
            Import Case Archive
          </h2>
        </div>

        {archive ? (
          <ReportStep
            {...archive}
            titleId={titleId}
            importArchive={importArchive}
            onClose={onClose}
          />
        ) : (
          <PassphraseStep
            archivePath={report.archivePath}
            onOpened={setUnlocked}
            onClose={onClose}
          />
        )}
      </motion.div>
    </motion.div>
  )
}

// Asks for the passphrase of an encrypted archive. It says nothing about the contents and offers
// no way past a file that does not open: there is no report to judge and no Case to import.
function PassphraseStep({
  archivePath,
  onOpened,
  onClose
}: {
  archivePath: string
  onOpened: (archive: OpenArchive) => void
  onClose: () => void
}) {
  const [passphrase, setPassphrase] = useState('')
  const [opening, setOpening] = useState(false)
  const [error, setError] = useState('')
  const [canRetry, setCanRetry] = useState(true)
  const inputRef = useRef<HTMLInputElement>(null)
  const inputId = useId()
  const errorId = useId()

  const handleOpen = async () => {
    if (opening || passphrase === '') return
    setError('')
    setOpening(true)
    try {
      const report = await openEncryptedCaseArchive(archivePath, passphrase)
      onOpened({ report, passphrase })
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
      setOpening(false)
      // Only this refusal can mean a wrong passphrase. After any other failure, such as damage
      // behind the header or an archive from a newer version, no passphrase helps.
      if (refusalCode(err, 'cases:openEncryptedArchive') === undefined) {
        setCanRetry(false)
        setPassphrase('')
        return
      }
      // Ready for another try, which replaces the whole of the last one.
      inputRef.current?.focus()
      inputRef.current?.select()
    }
  }

  if (!canRetry) return <CannotImportStep reason={error} onClose={onClose} />

  return (
    <form
      className="flex min-h-0 flex-1 flex-col"
      onSubmit={(e) => {
        e.preventDefault()
        void handleOpen()
      }}
    >
      <div className="min-h-0 flex-1 overflow-y-auto break-words px-6 py-4">
        <div
          data-testid="archive-encrypted"
          className="mb-4 rounded border border-border bg-elevated px-3 py-2 text-sm text-text-primary"
        >
          <div className="mb-2 flex items-center gap-2 font-medium">
            <Lock className="h-4 w-4 shrink-0" strokeWidth={1.8} />
            This Case Archive is encrypted
          </div>
          <p className="text-xs text-text-secondary">
            Birdbrain has not opened it, so nothing about its contents has been checked. Enter its
            passphrase to check it before you import it.
          </p>
        </div>

        <Label htmlFor={inputId}>Passphrase</Label>
        <Input
          ref={inputRef}
          id={inputId}
          type="password"
          autoComplete="off"
          value={passphrase}
          onChange={(e) => setPassphrase(e.target.value)}
          aria-invalid={error !== ''}
          aria-describedby={error ? errorId : undefined}
        />
        {error && (
          <div
            id={errorId}
            role="alert"
            className="mt-3 rounded border border-danger-line bg-danger-surface px-3 py-2 text-sm text-danger-fg"
          >
            {error}
          </div>
        )}
      </div>

      <div className="flex shrink-0 justify-end gap-2 border-t border-border px-6 py-4">
        <Button type="button" variant="ghost" size="sm" onClick={onClose}>
          Cancel
        </Button>
        <Button type="submit" size="sm" disabled={passphrase === '' || opening}>
          {opening ? 'Opening…' : 'Open archive'}
        </Button>
      </div>
    </form>
  )
}

// The end of the way for an encrypted archive that no passphrase will bring in. It gives the reason
// alone, because Birdbrain may have opened the file by then.
function CannotImportStep({ reason, onClose }: { reason: string; onClose: () => void }) {
  const closeRef = useRef<HTMLButtonElement>(null)
  useEffect(() => closeRef.current?.focus(), [])

  return (
    <>
      <div className="min-h-0 flex-1 overflow-y-auto break-words px-6 py-4">
        <div
          role="alert"
          className="rounded border border-danger-line bg-danger-surface px-3 py-2 text-sm text-danger-fg"
        >
          {reason}
        </div>
      </div>
      <div className="flex shrink-0 justify-end border-t border-border px-6 py-4">
        <Button ref={closeRef} variant="ghost" size="sm" onClick={onClose}>
          Close
        </Button>
      </div>
    </>
  )
}

function ReportStep({
  report,
  passphrase,
  titleId,
  importArchive,
  onClose
}: OpenArchive & { titleId: string; importArchive: ImportArchive; onClose: () => void }) {
  const [overrideTamper, setOverrideTamper] = useState(false)
  const [importError, setImportError] = useState('')
  const [importProgress, setImportProgress] = useState({ step: 'Preparing import…', percent: 0 })
  const navigate = useNavigate()

  const bodyRef = useRef<HTMLDivElement>(null)
  const cancelRef = useRef<HTMLButtonElement>(null)

  const { verification, verifierTooOld } = report
  // No override for a manifest this build cannot read: the override records a
  // failed verification in the new case's manifest, and an unreadable entry is
  // not a failure (X25).
  const canImport = verification.overallValid || (overrideTamper && !verifierTooOld)
  const offersOverride = !verification.overallValid && !verifierTooOld

  // Lands on Cancel rather than the first control, which on a failing archive
  // is the tamper override: one reflexive Space must not tick it. useModalFocus
  // focuses that first control before this runs, which scrolls a long report
  // down to it, so the report goes back to its top.
  useEffect(() => {
    cancelRef.current?.focus()
    if (bodyRef.current) bodyRef.current.scrollTop = 0
  }, [])

  // Always-on subscription (matching CaseSubhead) so a progress event fired
  // immediately after mutateAsync can't be missed. Import events carry no
  // caseId; the dialog only exists while its own import runs.
  useEffect(() => {
    const unsubscribe = window.birdbrain.onArchiveProgress((event) => {
      if (!event.caseId) setImportProgress({ step: event.step, percent: event.percent })
    })
    return unsubscribe
  }, [])

  const handleImport = async () => {
    setImportError('')
    setImportProgress({ step: 'Preparing import…', percent: 0 })
    try {
      const { newCaseId } = await importArchive.mutateAsync({
        archivePath: report.archivePath,
        overrideTamper,
        passphrase
      })
      navigate({ to: '/cases/$caseId', params: { caseId: newCaseId } })
      onClose()
    } catch (err) {
      setImportError(err instanceof Error ? err.message : String(err))
    }
  }

  return (
    <>
      {/* With no override inside it, the report is a Tab stop of its own: the trap skips the
          browser's stop on a scrolling box, and the keyboard could not scroll it. */}
      <div
        ref={bodyRef}
        data-testid="import-dialog-scroll"
        {...(offersOverride ? {} : { role: 'group', tabIndex: 0, 'aria-labelledby': titleId })}
        className="min-h-0 flex-1 overflow-y-auto break-words px-6 pt-4 focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring"
      >
        {/* First, so the verdict is in view on open however long the archive's own description
            is. */}
        {verification.overallValid ? (
          <div
            data-testid="archive-checks-passed"
            className="mb-4 rounded border border-success-line bg-success-surface px-3 py-2 text-sm text-success-fg"
          >
            <div className="mb-2 flex items-center gap-2 font-medium">
              <ShieldCheck className="h-4 w-4 shrink-0" strokeWidth={1.8} />
              Archive checks passed
            </div>
            <ul className="mb-2 list-inside list-disc space-y-1 text-xs">
              <li>Custody chain valid against the archive&apos;s own signing key</li>
              <li>Packaged files match the hashes the archive records</li>
              <li>Packaged Captures match their recorded hashes</li>
            </ul>
            <p className="text-xs">
              The imported Case lists every Capture as unverified until you run Verify all on this
              installation.
            </p>
          </div>
        ) : verifierTooOld ? (
          <div
            data-testid="archive-verifier-too-old"
            className="mb-4 rounded border border-warning-line bg-warning-surface px-3 py-2 text-sm text-warning-fg"
          >
            <div className="mb-2 flex items-center gap-2 font-medium">
              <ShieldQuestion className="h-4 w-4 shrink-0" strokeWidth={1.8} />
              This build is too old to read this archive&apos;s manifest
            </div>
            <p className="mb-2 text-xs">{verifierTooOld.reason}</p>
            <HashFailures verification={verification} />
            <p className="text-xs">Update Birdbrain to verify and import this archive.</p>
          </div>
        ) : (
          <div className="mb-4 rounded border border-danger-line bg-danger-surface px-3 py-2 text-sm text-danger-fg">
            <div className="mb-2 flex items-center gap-2 font-medium">
              <ShieldAlert className="h-4 w-4 shrink-0" strokeWidth={1.8} />
              Verification failed
            </div>
            <ul className="mb-3 list-inside list-disc space-y-1 text-xs">
              {!verification.chainValid && (
                <li>
                  Custody chain invalid
                  {verification.chainReason ? `: ${verification.chainReason}` : ''}
                </li>
              )}
              <HashFailureItems verification={verification} />
            </ul>
            <label className="flex cursor-pointer items-start gap-2">
              <input
                type="checkbox"
                checked={overrideTamper}
                onChange={(e) => setOverrideTamper(e.target.checked)}
                className="mt-0.5 rounded"
              />
              <span className="text-xs">
                Import anyway — the failed verification will be permanently recorded
              </span>
            </label>
          </div>
        )}

        <div className="mb-4">
          <p className="font-display text-base font-bold text-text-primary">{report.caseName}</p>
          {report.caseDescription && (
            <p className="mt-1 text-sm text-text-secondary">{report.caseDescription}</p>
          )}
          <p className="mt-2 text-xs text-text-muted">
            Exported {new Date(report.exportedAt).toLocaleString()} by{' '}
            {report.sourceOperatorName || 'Unknown operator'} (installation{' '}
            {report.sourceInstallationId})
          </p>
        </div>

        <div className="mb-4 grid grid-cols-3 gap-2 text-center">
          <CountCell label="Captures" value={report.counts.captures} />
          <CountCell label="Notes" value={report.counts.notes} />
          <CountCell label="Tags" value={report.counts.tags} />
          <CountCell label="Selectors" value={report.counts.selectors} />
          <CountCell label="Annotations" value={report.counts.annotations} />
          <CountCell label="Extracted data" value={report.counts.extractedData} />
          <CountCell label="Archive refs" value={report.counts.archiveRefs} />
        </div>
      </div>

      <div className="shrink-0 border-t border-border px-6 py-4">
        {/* Beside the button that retries it, so a failure is never scrolled out of view. */}
        {importArchive.isPending && (
          <ExportProgress step={importProgress.step} percent={importProgress.percent} />
        )}

        {importError && (
          <div
            data-testid="import-error"
            // A Tab stop, so the keyboard can scroll an error longer than the cap.
            role="group"
            aria-label="Import error"
            tabIndex={0}
            className="mb-4 max-h-24 overflow-y-auto break-words rounded border border-danger-line bg-danger-surface px-3 py-2 text-sm text-danger-fg focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring"
          >
            {importError}
          </div>
        )}

        <div className="flex justify-end gap-2">
          <Button
            ref={cancelRef}
            variant="ghost"
            size="sm"
            onClick={onClose}
            disabled={importArchive.isPending}
          >
            Cancel
          </Button>
          <Button size="sm" onClick={handleImport} disabled={!canImport || importArchive.isPending}>
            {importArchive.isPending ? 'Importing…' : 'Import case'}
          </Button>
        </div>
      </div>
    </>
  )
}

// The byte-level findings, which stand on their own whether or not the chain
// could be read.
function HashFailureItems({ verification }: { verification: ArchiveVerificationResult }) {
  const { artifactFailureCount, captureHashFailureCount } = verification
  return (
    <>
      {artifactFailureCount > 0 && (
        <li>
          {artifactFailureCount} artifact
          {artifactFailureCount === 1 ? '' : 's'} failed hash verification
        </li>
      )}
      {captureHashFailureCount > 0 && (
        <li>
          {captureHashFailureCount} capture
          {captureHashFailureCount === 1 ? '' : 's'} failed hash verification
        </li>
      )}
    </>
  )
}

function HashFailures({ verification }: { verification: ArchiveVerificationResult }) {
  if (verification.artifactFailureCount === 0 && verification.captureHashFailureCount === 0) {
    return null
  }
  return (
    <ul className="mb-2 list-inside list-disc space-y-1 text-xs">
      <HashFailureItems verification={verification} />
    </ul>
  )
}

function CountCell({ label, value }: { label: string; value: number }) {
  return (
    <div className="rounded-lg bg-elevated px-2 py-2">
      <p className="font-mono text-base font-semibold text-text-primary">{value}</p>
      <p className="text-[10.5px] text-text-muted">{label}</p>
    </div>
  )
}
