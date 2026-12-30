import { useEffect, useId, useRef, useState } from 'react'
import { motion, AnimatePresence, useIsPresent } from 'motion/react'
import { useQuery } from '@tanstack/react-query'
import { Archive, ChevronDown, Circle, CircleAlert, Clock, X } from 'lucide-react'
import type {
  CaseWaybackRef,
  ExportClass,
  ExportContentsSummary,
  ExportDialogPreflight,
  ExportOptions,
  UndrawnAgreement,
  UndrawnCapture
} from '@shared/types'
import { ANNOTATION_GROUPS, pinsIncluded, type AnnotationGroup } from '@shared/annotationGroups'
import {
  OPERATOR_STATEMENT_TITLE,
  operatorAttribution,
  operatorStatement
} from '@shared/operatorStatement'
import { safeFilename } from '@shared/safeFilename'
import { presets } from '@renderer/lib/motion'
import { cn } from '@renderer/lib/utils'
import {
  Badge,
  Button,
  Input,
  Label,
  trapTab,
  useModalEscape,
  useModalFocus
} from '@renderer/components/ui'
import { ExportProgress } from '@renderer/components/export/ExportProgress'
import {
  DeletedCapturesNotice,
  type DeletedCapturesState
} from '@renderer/components/export/DeletedCapturesNotice'
import {
  ArchiveEncryption,
  passphraseProblem,
  type ArchivePassphrase
} from '@renderer/components/export/ArchiveEncryption'
import {
  AnnotationChoices,
  OriginalImagesLeftOut,
  PagesLeftOut
} from '@renderer/components/export/AnnotationChoices'
import { captureCount } from '@renderer/components/export/captureCount'
import { formatBytes } from '@renderer/components/data/dataTableModel'
import { UndrawnPrompt, undrawnQuestion } from '@renderer/components/export/UndrawnPrompt'
import { notify } from '@renderer/lib/notify'
import { notifyExportWritten } from '@renderer/components/export/exportNotice'
import { useCaseExport } from '@renderer/components/export/useCaseExport'
import { exportPreflightQueryOptions, useExportMutations } from '@renderer/lib/api/export'
import { caseQueryOptions } from '@renderer/lib/api/cases'
import {
  selectorMatchCountsQueryOptions,
  useSaveSelectorMatches
} from '@renderer/lib/api/selectors'
import { settingsQueryOptions } from '@renderer/lib/api/settings'
import { EntityContextMenu } from '@renderer/components/contextmenu/EntityContextMenu'
import { waybackCasePinsQueryOptions, useWaybackMutations } from '@renderer/lib/api/wayback'
import { formatSnapshotDelta } from '@shared/wayback'

interface ExportDialogProps {
  caseId: string
  caseName: string
  // Selection scope (#398/#399): when present, only these Captures are exported; the title
  // gives their count and, for an Evidence Package, the scope row says the full Manifest chain
  // still ships. Absent means the whole Case.
  selectedCaptureIds?: string[]
  // The Selector whose matched Captures `selectedCaptureIds` holds. It names the export, and
  // Files then saves this Selector's matches.
  selector?: { id: string; name: string }
  // Opens with Files chosen, where Files is offered.
  startWithFiles?: boolean
  onClose: () => void
}

type Phase = 'form' | 'exporting' | 'undrawn'

// The Case Archive and Files have no item set, so they are kept apart from `ExportSelection`,
// which `package` stands for.
type Choice = 'package' | 'archive' | 'files'

// What the operator has selected: the export class plus the item set. The two
// travel together because the class decides which items exist at all.
export interface ExportSelection {
  exportClass: ExportClass
  include: ExportOptions['include']
}

export type ExportPresetId = 'full' | 'working'

// The two choices that write a zip (ADR-0010). `full` is an Evidence Package with every item;
// `working` is the Working Copy. Operator notes are the one item an Evidence Package may leave
// out and still be that choice, so they are its checkbox, not a choice of their own.
export const EXPORT_PRESETS: Record<
  ExportPresetId,
  { label: string; fileType: string; description: string; selection: ExportSelection }
> = {
  full: {
    label: 'Evidence Package',
    fileType: '.zip',
    description: 'For handing over. A recipient can check its integrity.',
    selection: {
      exportClass: 'evidence',
      include: {
        captures: true,
        screenshots: true,
        auditTrail: true,
        notes: true,
        annotations: 'burned'
      }
    }
  },
  working: {
    label: 'Working Copy',
    fileType: '.zip',
    description: 'For your own use. No Certification, and a recipient cannot check it.',
    selection: {
      exportClass: 'working-copy',
      include: {
        captures: true,
        screenshots: true,
        auditTrail: false,
        notes: true,
        annotations: 'burned'
      }
    }
  }
}

const PRESET_IDS = Object.keys(EXPORT_PRESETS) as ExportPresetId[]

// The checked choice is whichever one the current selection equals, falling back to 'custom'.
// An Evidence Package with or without Operator notes is the same choice.
export function detectPreset(selection: ExportSelection): ExportPresetId | 'custom' {
  const match = PRESET_IDS.find((id) => {
    const preset = EXPORT_PRESETS[id].selection
    return (
      preset.exportClass === selection.exportClass &&
      preset.include.captures === selection.include.captures &&
      preset.include.screenshots === selection.include.screenshots &&
      preset.include.auditTrail === selection.include.auditTrail &&
      (id === 'full' || preset.include.notes === selection.include.notes) &&
      preset.include.annotations === selection.include.annotations
    )
  })
  return match ?? 'custom'
}

// Said when Files has written its file, which carries no such words itself.
const NOT_A_PACKAGE = 'Not an Evidence Package: no Manifest or Certification.'

const CHOICE_CLASS = 'rounded-lg border px-3 py-2'
const CHOICE_ON = 'border-accent bg-accent-subtle'
const CHOICE_OFF = 'border-border hover:bg-elevated'

function ChoiceText({
  label,
  fileType,
  description,
  descriptionId,
  dimmed = false
}: {
  label: string
  fileType?: string
  description: string
  descriptionId?: string
  dimmed?: boolean
}) {
  return (
    <span className="min-w-0">
      <span className={cn('flex items-baseline gap-1.5', dimmed && 'opacity-60')}>
        <span className="text-sm font-medium text-text-primary">{label}</span>
        {fileType && <span className="font-mono text-[10px] text-text-muted">{fileType}</span>}
      </span>
      <span id={descriptionId} className="block text-[11px] leading-snug text-text-muted">
        {description}
      </span>
    </span>
  )
}

type ItemKey = keyof typeof ITEM_LABELS

const ITEM_LABELS = {
  manifest: 'Manifest (always the full chain)',
  certification: 'Certification',
  captures: 'Captures (page archives)',
  screenshots: 'Screenshots',
  notes: 'Operator notes',
  auditTrail: 'Integrity verification'
}
// An Evidence Package's invariants: always on, never deselectable. A package without them is not
// an Evidence Package but a Working Copy (#399). Page archives join them: the evidence zip ships
// every one whatever the toggle says (#844), and the pinned snapshot promise needs the report's
// capture modules the toggle would drop (#887).
const INVARIANT_ITEMS = ['manifest', 'certification', 'captures'] as const
const EVIDENCE_ITEMS = ['screenshots', 'notes', 'auditTrail'] as const
// The Working Copy zip honours the captures toggle, and holds no verification materials.
const WORKING_COPY_ITEMS = ['captures', 'screenshots', 'notes'] as const

const filesOf = (type: string, count: number, bytes?: number): string =>
  [
    type,
    `${count} ${count === 1 ? 'file' : 'files'}`,
    ...(bytes === undefined ? [] : [formatBytes(bytes)])
  ].join(' · ')

/**
 * What the checklist says each item holds (#1555). An item that was not counted, or that the
 * export leaves out, has nothing said of it: a figure is only ever of what the export will hold.
 */
function itemDetails(
  { exportClass, include }: ExportSelection,
  contents: ExportContentsSummary | undefined,
  withPins: boolean,
  pagesLeftOut: number
): Partial<Record<ItemKey, string>> {
  const always = {
    manifest: 'SHA-256 per Exhibit',
    certification: 'HTML · covered by the Package Hash'
  }
  if (!contents) return always
  const { pageArchives, screenshots, noteCount } = contents
  const noteTotal = withPins ? noteCount.withPins : noteCount.withoutPins
  const notes = include.notes
    ? { notes: `${noteTotal} ${noteTotal === 1 ? 'note' : 'notes'}` }
    : undefined
  if (exportClass === 'evidence') {
    // The package keeps every screenshot a signed entry records, asked for or not (#1986).
    const { files, bytes } = include.screenshots ? screenshots.stored : screenshots.recorded
    return {
      ...always,
      captures: filesOf('MHTML', pageArchives.files, pageArchives.bytes),
      screenshots: filesOf('PNG', files, bytes),
      ...notes
    }
  }
  return {
    // The sizes of the pages left out are not known one by one, so the rest have no size.
    ...(include.captures && {
      captures:
        pagesLeftOut > 0
          ? filesOf('MHTML', pageArchives.files - pagesLeftOut)
          : filesOf('MHTML', pageArchives.files, pageArchives.bytes)
    }),
    // An image for each Capture, with its annotations drawn in, so the stored size is not its own.
    ...(include.screenshots && { screenshots: filesOf('PNG', screenshots.captureCount) }),
    ...notes
  }
}

/** One item of the checklist. Without `onToggle` it is always in the export. */
function ChecklistItem({
  label,
  detail,
  checked = true,
  onToggle
}: {
  label: string
  detail: string | undefined
  checked?: boolean
  onToggle?: () => void
}) {
  const detailId = useId()
  return (
    <div className="flex items-center gap-3">
      <label
        className={cn(
          'flex shrink-0 items-center gap-2',
          onToggle ? 'cursor-pointer' : 'opacity-80'
        )}
      >
        <input
          type="checkbox"
          checked={checked}
          disabled={!onToggle}
          onChange={onToggle}
          aria-describedby={detail === undefined ? undefined : detailId}
          className="rounded"
        />
        <span className="text-sm text-text-secondary">{label}</span>
      </label>
      {/* Outside the label, so that it describes the checkbox and is no part of its name. */}
      {detail !== undefined && (
        <span id={detailId} className="ml-auto min-w-0 truncate text-[11px] text-text-faint">
          {detail}
        </span>
      )}
    </div>
  )
}

export function ExportDialog({
  caseId,
  caseName,
  selectedCaptureIds,
  selector,
  startWithFiles = false,
  onClose
}: ExportDialogProps) {
  const [selection, setSelection] = useState<ExportSelection>(EXPORT_PRESETS.full.selection)
  // Files holds Selector matches, so it is offered for the whole Case and for one Selector.
  const filesOffered = selector !== undefined || selectedCaptureIds === undefined
  const [choice, setChoice] = useState<Choice>(startWithFiles && filesOffered ? 'files' : 'package')
  const packageChosen = choice === 'package'
  const archiveChosen = choice === 'archive'
  const filesChosen = choice === 'files'
  // The Operator closed the last save box of Files, so no file was written.
  const [saveBoxClosed, setSaveBoxClosed] = useState(false)
  // Whether the Evidence Package holds Operator notes, kept while another choice is selected so
  // that coming back to Evidence Package does not put left-out notes back in.
  const [evidenceNotes, setEvidenceNotes] = useState(true)
  // The groups of annotations switched off. No choice of export changes them, so leaving Redactions
  // out is only ever the press of their own switch (#2550).
  const [withoutAnnotations, setWithoutAnnotations] = useState<ReadonlySet<AnnotationGroup>>(
    new Set()
  )
  // The Captures the last export stopped at, while the Operator is asked about them.
  const [undrawn, setUndrawn] = useState<UndrawnCapture[] | null>(null)
  // Those agreed to before, kept for an export that stops again at others.
  const [accepted, setAccepted] = useState<UndrawnAgreement[]>([])
  const [archiveRun, setArchiveRun] = useState(false)
  // The passphrase to encrypt a Case Archive with, null once it is switched off, and undefined
  // until the Operator uses the switch or a field. It is kept here for another try, and goes when
  // it is switched off or the dialog closes.
  const [typedPassphrase, setTypedPassphrase] = useState<ArchivePassphrase | null | undefined>()
  // What is wrong with it is said when Export is pressed, until it is next changed.
  const [passphraseChecked, setPassphraseChecked] = useState(false)
  const passphraseProblemId = useId()
  const passphraseFields = {
    first: useRef<HTMLInputElement>(null),
    second: useRef<HTMLInputElement>(null)
  }
  const [purposeOrAuthority, setPurposeOrAuthority] = useState('')
  const [showChecklist, setShowChecklist] = useState(false)
  const [progress, setProgress] = useState({ step: 'Preparing export…', percent: 0 })
  const [closing, setClosing] = useState(false)
  const archiveReasonId = useId()
  const filesReasonId = useId()
  // Parents pass a plain setter, so a run that finishes after Close would otherwise
  // close whichever export window the operator has opened since.
  const mounted = useRef(true)
  useEffect(() => {
    mounted.current = true
    return () => {
      mounted.current = false
    }
  }, [])
  const panelRef = useRef<HTMLDivElement>(null)
  // Mounted only while open, so presence stands in for `open`: it turns false
  // when the export menu's AnimatePresence starts the exit, which hands focus
  // back then rather than when the exit ends. Outside a presence it stays
  // true, and the hand-back happens on unmount instead.
  const present = useIsPresent()

  // Focus, Tab and Escape only. Escape does what Cancel and Close already do
  // in both phases: close.
  useModalFocus(present, panelRef)
  useModalEscape(present, onClose)
  // Land on the panel, not on its first control: that is the checked preset
  // radio, where one arrow key turns an evidence export into a Working Copy.
  // A passive effect, so the hook above has already recorded the opener.
  useEffect(() => {
    if (present) panelRef.current?.focus()
  }, [present])

  // A failed preflight leaves `data` undefined, which the trusted-time notice
  // reads as "no warning to show". The deleted-Captures notice does not: it
  // reads the pending and failed states as states of their own (#608).
  const {
    data: preflight,
    isPending: preflightPending,
    isError: preflightFailed
  } = useQuery(exportPreflightQueryOptions(caseId, selectedCaptureIds))
  const deletedCaptures: DeletedCapturesState = preflightPending
    ? { kind: 'reading' }
    : preflightFailed || preflight.deletedCaptures.status === 'unreadable'
      ? { kind: 'failed' }
      : {
          kind: 'read',
          count: preflight.deletedCaptures.count,
          sites: preflight.deletedCaptures.sites
        }
  // For the demonstration-case notice (#405): a demo case must say so before
  // the operator exports it. A failed read shows no notice, same as preflight.
  const { data: caseData } = useQuery(caseQueryOptions(caseId))
  const isDemo = caseData?.isDemo ?? false
  // Pinned archive.org references that will ship in the report as corroboration
  // (#401). Scoped with the capture selection, since a pin on a capture the
  // operator did not select will not be in the package.
  const { data: casePins } = useQuery(waybackCasePinsQueryOptions(caseId))
  const pinnedRefs = (casePins ?? []).filter(
    (ref) => !selectedCaptureIds || selectedCaptureIds.includes(ref.captureId)
  )

  // The rows the CSV will hold, one for each match. Read again on each opening, since a cached
  // count can be of matches found or removed since. A failed read leaves the number out.
  const { data: matchCounts, isError: matchCountsFailed } = useQuery({
    ...selectorMatchCountsQueryOptions(caseId),
    enabled: filesOffered,
    refetchOnMount: 'always'
  })
  const matchTotal =
    !matchCounts || matchCountsFailed
      ? undefined
      : selector
        ? (matchCounts[selector.id] ?? 0)
        : Object.values(matchCounts).reduce((sum, count) => sum + count, 0)
  const filesHeld = matchTotal === 0

  const { generate } = useExportMutations()
  const saveMatches = useSaveSelectorMatches()
  // A Case Archive export is kept by its Case, outside this dialog, so it outlives a Close.
  const archive = useCaseExport(caseId)
  // Null for an archive that is not to be encrypted. The switch is off at first, unless the Case's
  // last export was to be encrypted and failed, and its dialog has closed: Try again must then ask
  // for the passphrase, and not write a file that anyone can read.
  const passphrase =
    typedPassphrase === undefined
      ? archive.failedEncrypted
        ? { first: '', second: '' }
        : null
      : typedPassphrase

  const workingCopy = selection.exportClass === 'working-copy'
  // Read apart from the Screenshots choice, since the export leaves the pages out and redacts the
  // uploaded images either way.
  const redacts = workingCopy && !withoutAnnotations.has('redactions')
  const leavesPagesOut = redacts && selection.include.captures
  // The uploaded images a Working Copy redacts, or null when they could not be counted.
  const originalImagesLeftOut =
    !workingCopy || preflightPending
      ? 0
      : preflightFailed
        ? null
        : preflight.annotations.originalImagesLeftOutCount
  const activePreset = detectPreset(selection)
  const details = itemDetails(
    selection,
    preflight?.contents,
    pinsIncluded({ include: selection.include, withoutAnnotations: [...withoutAnnotations] }),
    leavesPagesOut ? (preflight?.annotations.pagesLeftOutCount ?? 0) : 0
  )
  const scopedCount = selectedCaptureIds?.length
  // A Case Archive holds the whole Case, so a selection cannot be exported as one.
  const archiveUnavailable = scopedCount !== undefined
  const subject =
    selector?.name ?? (scopedCount !== undefined ? captureCount(scopedCount) : caseName)
  const title = `Export ${subject}`

  // `archiveRun` holds the progress view from the press of Export until this dialog has acted on
  // how the run ended: the Case's own state clears a turn before that, which would show the form.
  const archiveExporting = archiveRun || (archiveChosen && archive.isExporting)
  // The phase is a reading of the mutation, not a machine kept alongside it. A
  // canceled save dialog resolves rather than throws, so it falls back to the
  // form. A written package closes the dialog, and `closing` holds the progress
  // view through the exit animation: the promise settles before the mutation's
  // own success render, which would otherwise flash the form on the way out.
  const phase: Phase =
    generate.isPending || saveMatches.isPending || archiveExporting || closing
      ? 'exporting'
      : undrawn
        ? 'undrawn'
        : 'form'
  const shownProgress = (archiveExporting && archive.progress) || progress
  const failure = archiveChosen
    ? archive.archiveError
    : ((filesChosen ? saveMatches : generate).error?.message ?? '')
  const exportError = failure ? `Error: ${failure}` : ''
  const shownPassphraseProblem =
    archiveChosen && passphrase && passphraseChecked ? passphraseProblem(passphrase) : null

  useEffect(() => {
    const unsubscribe = window.birdbrain.onExportProgress((event) => {
      if (event.caseId === caseId) setProgress({ step: event.step, percent: event.percent })
    })
    return unsubscribe
  }, [caseId])

  const handleArchiveExport = () => {
    const problem = passphrase && passphraseProblem(passphrase)
    if (problem) {
      setPassphraseChecked(true)
      passphraseFields[problem.field].current?.focus()
      return
    }
    setArchiveRun(true)
    // The completion notice and a failure are the Case's to raise and to keep. This only
    // decides what the dialog does next, if it is still open.
    void archive.startArchive(passphrase?.first).then((outcome) => {
      if (!mounted.current) return
      if (outcome !== 'written') {
        setArchiveRun(false)
        return
      }
      setProgress({ step: 'Case Archive saved', percent: 100 })
      setClosing(true)
      onClose()
    })
  }

  // `undrawnAccepted` holds the Captures the Operator agreed to export without the annotations
  // that cannot be drawn.
  const startExport = (undrawnAccepted: UndrawnAgreement[]) => {
    const safeName = safeFilename(caseName, 'case')
    // The default filename already tells the two classes apart on disk.
    const outputPath = workingCopy ? `${safeName}_working_copy.zip` : `${safeName}_evidence.zip`

    const options: ExportOptions = {
      format: 'zip',
      exportClass: selection.exportClass,
      include: selection.include,
      ...(purposeOrAuthority.trim() ? { purposeOrAuthority: purposeOrAuthority.trim() } : {}),
      outputPath,
      ...(selectedCaptureIds ? { captureIds: selectedCaptureIds } : {}),
      ...(withoutAnnotations.size > 0
        ? { withoutAnnotations: ANNOTATION_GROUPS.filter((group) => withoutAnnotations.has(group)) }
        : {}),
      ...(undrawnAccepted.length > 0 ? { undrawnAccepted } : {})
    }

    setUndrawn(null)
    setProgress({ step: 'Preparing export…', percent: 0 })
    // The promise, not mutate's per-call onSuccess: React Query drops that
    // callback once the dialog unmounts, and Close mid-run unmounts it. The
    // promise still settles, so the completion notice reaches an operator who
    // closed the dialog while the package was being written.
    generate
      .mutateAsync({ caseId, options })
      .then(({ canceled, filePath, undrawn: stoppedAt }) => {
        if (stoppedAt) {
          if (mounted.current) {
            setAccepted(undrawnAccepted)
            setUndrawn(stoppedAt)
          } else {
            // Nobody is left to ask, so the export stays stopped, and the question is not.
            notify.error(
              `Export stopped: no file was written. ${undrawnQuestion(stoppedAt)} Open Export to choose.`
            )
          }
          return
        }
        if (canceled || !filePath) return
        const kind = workingCopy ? 'Working Copy' : 'Evidence Package'
        notifyExportWritten('Export written', `${kind} · ${filePath}`, filePath)
        if (!mounted.current) return
        setClosing(true)
        onClose()
      })
      // A failure is already surfaced: inline below while the dialog is open,
      // and by the app-wide mutation error toast whether or not it is.
      .catch(() => undefined)
  }

  const handleSaveFiles = () => {
    setSaveBoxClosed(false)
    setProgress({ step: 'Saving 1 file…', percent: 0 })
    // The promise, for the reason `startExport` gives.
    saveMatches
      .mutateAsync({ caseId, selectorId: selector?.id })
      .then(({ exported, path }) => {
        if (exported && path) {
          notifyExportWritten('Saved 1 file', `${NOT_A_PACKAGE} ${path}`, path, { wrap: true })
        }
        if (!mounted.current) return
        if (!exported) {
          setSaveBoxClosed(true)
          return
        }
        setProgress({ step: 'Saved 1 file', percent: 100 })
        setClosing(true)
        onClose()
      })
      .catch(() => undefined)
  }

  const handleExport = () => {
    if (archiveChosen) handleArchiveExport()
    else if (filesChosen) handleSaveFiles()
    else startExport([])
  }

  const switchAnnotations = (group: AnnotationGroup, on: boolean) => {
    setWithoutAnnotations((prev) => {
      const next = new Set(prev)
      if (on) next.delete(group)
      else next.add(group)
      return next
    })
  }

  const applyPreset = (id: ExportPresetId) => {
    const notes = selection.exportClass === 'evidence' ? selection.include.notes : evidenceNotes
    setEvidenceNotes(notes)
    setChoice('package')
    const preset = EXPORT_PRESETS[id].selection
    setSelection(id === 'full' ? { ...preset, include: { ...preset.include, notes } } : preset)
  }

  const toggleInclude = (key: 'captures' | 'screenshots' | 'auditTrail' | 'notes') => {
    setSelection((prev) => ({
      ...prev,
      include: { ...prev.include, [key]: !prev.include[key] }
    }))
  }

  return (
    <motion.div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/60"
      onClick={onClose}
      {...presets.overlay}
    >
      <motion.div
        ref={panelRef}
        role="dialog"
        aria-modal="true"
        // One name for both phases: each phase swaps its own heading in.
        aria-label={title}
        tabIndex={-1}
        className="neu-overlay flex max-h-[85vh] w-[30rem] flex-col overflow-hidden rounded-2xl"
        onClick={(e) => e.stopPropagation()}
        onKeyDown={(e) => trapTab(e, panelRef.current)}
        {...presets.modal}
      >
        <AnimatePresence mode="wait">
          {phase === 'exporting' ? (
            <motion.div key="exporting" className="p-6" {...presets.fadeIn}>
              <h2 className="mb-4 break-words text-sm font-semibold text-text-primary">
                {`Exporting ${subject}`}
              </h2>
              <ExportProgress step={shownProgress.step} percent={shownProgress.percent} />
              <p className="mb-4 text-xs text-text-muted" data-testid="export-close-note">
                {archiveExporting || filesChosen
                  ? 'The export continues if you close this.'
                  : 'If you close this, the export continues unless it needs to ask about an annotation.'}
              </p>
              <div className="flex justify-end">
                <Button variant="ghost" size="sm" onClick={onClose}>
                  Close
                </Button>
              </div>
            </motion.div>
          ) : phase === 'undrawn' && undrawn ? (
            <motion.div key="undrawn" className="flex min-h-0 flex-col" {...presets.fadeIn}>
              <UndrawnPrompt
                captures={undrawn}
                workingCopy={workingCopy}
                pageArchives={selection.include.captures}
                onCancel={() => setUndrawn(null)}
                onContinue={() =>
                  startExport([
                    // Asked again about a Capture, the Operator's newer answer stands.
                    ...accepted.filter((a) => !undrawn.some((u) => u.captureId === a.captureId)),
                    ...undrawn.map(({ captureId, redaction }) => ({ captureId, redaction }))
                  ])
                }
              />
            </motion.div>
          ) : (
            // The heading and the actions stay in view; only the form between them scrolls.
            <motion.div key="form" className="flex min-h-0 flex-col" {...presets.fadeIn}>
              <div className="shrink-0 border-b border-border px-6 pb-4 pt-6">
                <div className="flex items-start justify-between gap-2">
                  <h2 className="min-w-0 break-words text-sm font-semibold text-text-primary">
                    {title}
                  </h2>
                  <Button
                    variant="ghost"
                    size="icon-sm"
                    onClick={onClose}
                    aria-label="Close"
                    className="-mr-1.5 -mt-1 shrink-0 text-text-muted"
                  >
                    <X size={14} aria-hidden="true" />
                  </Button>
                </div>
                {/* Scope row (#398/#399): what this export covers. A Working Copy ships no
                    Manifest, so the chain note is for an Evidence Package only. */}
                <p className="mt-1.5 text-xs text-text-muted" data-testid="export-scope-row">
                  {scopedCount !== undefined
                    ? selector
                      ? `Selector · ${captureCount(scopedCount)} from ${caseName}`
                      : `Selection from ${caseName}`
                    : `Whole Case${preflight ? ` · ${captureCount(preflight.captureCount)}` : ''}`}
                </p>
                {scopedCount !== undefined && !filesChosen && !workingCopy && (
                  <p
                    className="mt-1 text-[11px] text-text-muted"
                    data-testid="export-scope-manifest-note"
                  >
                    The full Manifest chain is included.
                  </p>
                )}
              </div>

              <div
                data-testid="export-form-scroll"
                className="min-h-0 flex-1 overflow-y-auto px-6 pt-4"
              >
                {isDemo && (
                  <p
                    data-testid="export-demo-notice"
                    className="mb-4 flex gap-2 text-sm text-danger-fg"
                  >
                    <CircleAlert className="mt-0.5 h-4 w-4 shrink-0" strokeWidth={1.8} />
                    <span>
                      Demonstration Case: the Captures it was seeded with are fixture data, not
                      evidence.{!filesChosen && ' An Evidence Package and a Working Copy say so.'}
                    </span>
                  </p>
                )}

                <div className="mb-4">
                  <Label className="mb-2">Export as</Label>
                  <div className="space-y-1.5" role="radiogroup" aria-label="Export as">
                    {PRESET_IDS.map((id) => {
                      const { label, fileType, description } = EXPORT_PRESETS[id]
                      const checked = packageChosen && activePreset === id
                      return (
                        <div
                          key={id}
                          className={cn(CHOICE_CLASS, checked ? CHOICE_ON : CHOICE_OFF)}
                        >
                          <label className="flex cursor-pointer items-start gap-2">
                            <input
                              type="radio"
                              name="export-preset"
                              checked={checked}
                              onChange={() => applyPreset(id)}
                              className="mt-0.5"
                            />
                            <ChoiceText
                              label={label}
                              fileType={fileType}
                              description={description}
                            />
                          </label>
                          {id === 'full' && checked && (
                            <label className="mt-2 flex cursor-pointer items-center gap-2 pl-5 text-xs text-text-secondary">
                              <input
                                type="checkbox"
                                checked={!selection.include.notes}
                                onChange={() => toggleInclude('notes')}
                                className="rounded"
                              />
                              Leave out Operator notes
                            </label>
                          )}
                        </div>
                      )
                    })}
                    <div className={cn(CHOICE_CLASS, archiveChosen ? CHOICE_ON : CHOICE_OFF)}>
                      <label
                        className={cn(
                          'flex items-start gap-2',
                          archiveUnavailable ? 'cursor-not-allowed' : 'cursor-pointer'
                        )}
                      >
                        <input
                          type="radio"
                          name="export-preset"
                          checked={archiveChosen}
                          disabled={archiveUnavailable}
                          aria-describedby={archiveUnavailable ? archiveReasonId : undefined}
                          onChange={() => setChoice('archive')}
                          className="mt-0.5"
                        />
                        <ChoiceText
                          label="Case Archive"
                          fileType={passphrase ? '.birdbrain.age' : '.birdbrain'}
                          description={
                            archiveUnavailable
                              ? 'For the whole Case only. Not available for a selection.'
                              : 'The whole Case, to import into another installation.'
                          }
                          descriptionId={archiveReasonId}
                          dimmed={archiveUnavailable}
                        />
                      </label>
                      {archiveChosen && (
                        <ArchiveEncryption
                          passphrase={passphrase}
                          onChange={(next) => {
                            setTypedPassphrase(next)
                            setPassphraseChecked(false)
                          }}
                          problem={
                            shownPassphraseProblem && {
                              field: shownPassphraseProblem.field,
                              messageId: passphraseProblemId
                            }
                          }
                          fieldRefs={passphraseFields}
                        />
                      )}
                    </div>
                    {filesOffered && (
                      <>
                        {/* Apart from the packages, so that a file saved here is not taken for
                            one: below a rule, in a dashed box, and named for what it is not. */}
                        <div className="flex items-center gap-2.5 py-1 text-[11px] text-text-muted before:h-px before:flex-1 before:bg-border after:h-px after:flex-1 after:bg-border">
                          or
                        </div>
                        <div
                          className={cn(
                            'rounded-lg border',
                            filesChosen && !filesHeld
                              ? 'border-accent'
                              : 'border-dashed border-border-strong',
                            !filesChosen && !filesHeld && 'hover:bg-elevated'
                          )}
                        >
                          <label
                            className={cn(
                              'flex items-start gap-2 px-3 py-2',
                              filesHeld ? 'cursor-not-allowed' : 'cursor-pointer'
                            )}
                          >
                            {/* Held, it is not checked even while it is the choice: a checked
                                radio that is disabled would take the others out of the Tab order. */}
                            <input
                              type="radio"
                              name="export-preset"
                              checked={filesChosen && !filesHeld}
                              disabled={filesHeld}
                              aria-describedby={filesHeld ? filesReasonId : undefined}
                              onChange={() => {
                                setSaveBoxClosed(false)
                                setChoice('files')
                              }}
                              className="mt-0.5"
                            />
                            <ChoiceText
                              label="Single files, not an Evidence Package"
                              description={
                                !filesHeld
                                  ? 'No Manifest or Certification, and a recipient cannot check these files.'
                                  : selector
                                    ? 'This Selector has no matches to save.'
                                    : 'This Case has no matches to save.'
                              }
                              descriptionId={filesReasonId}
                              dimmed={filesHeld}
                            />
                          </label>
                          {filesChosen && !filesHeld && (
                            <div
                              data-testid="export-files-matches"
                              className="flex items-center justify-between gap-3 border-t border-border py-1.5 pl-8 pr-3"
                            >
                              {/* The one file there is, so it cannot be left out. */}
                              <label className="flex items-center gap-2 text-sm text-text-secondary">
                                <input type="checkbox" checked disabled className="rounded" />
                                {matchTotal === undefined
                                  ? 'Matches'
                                  : `Matches · ${matchTotal} ${matchTotal === 1 ? 'row' : 'rows'}`}
                              </label>
                              <span className="font-mono text-[10px] text-text-muted">CSV</span>
                            </div>
                          )}
                        </div>
                      </>
                    )}
                  </div>
                </div>

                {/* A Case Archive and Files have no contents to choose, no Certification to carry
                    a purpose and no Trusted Time statement, so none of the three shows for them. */}
                {packageChosen && (
                  <>
                    {/* Item checklist, collapsed until customised */}
                    <div className="mb-4">
                      <button
                        type="button"
                        onClick={() => setShowChecklist((v) => !v)}
                        aria-expanded={showChecklist || activePreset === 'custom'}
                        className="flex items-center gap-1.5 text-xs font-medium text-text-secondary hover:text-text-primary"
                      >
                        <ChevronDown
                          className={`h-3 w-3 transition-transform ${
                            showChecklist || activePreset === 'custom' ? '' : '-rotate-90'
                          }`}
                          strokeWidth={2}
                        />
                        {activePreset === 'custom' ? 'Custom selection' : 'Customise contents'}
                      </button>
                      {(showChecklist || activePreset === 'custom') && (
                        <div className="mt-2 space-y-2 pl-1" data-testid="export-checklist">
                          {!workingCopy && (
                            <>
                              {INVARIANT_ITEMS.map((key) => (
                                <ChecklistItem
                                  key={key}
                                  label={ITEM_LABELS[key]}
                                  detail={details[key]}
                                />
                              ))}
                              <p
                                className="text-[11px] text-text-muted"
                                data-testid="export-captures-invariant-note"
                              >
                                Always in an Evidence Package
                              </p>
                            </>
                          )}
                          {(workingCopy ? WORKING_COPY_ITEMS : EVIDENCE_ITEMS).map((key) => (
                            <ChecklistItem
                              key={key}
                              label={ITEM_LABELS[key]}
                              detail={details[key]}
                              checked={selection.include[key]}
                              onToggle={() => toggleInclude(key)}
                            />
                          ))}
                        </div>
                      )}
                    </div>

                    {/* Without screenshots there is nothing to draw into but the uploaded images
                        a Working Copy redacts. */}
                    {(selection.include.screenshots || originalImagesLeftOut !== 0) && (
                      <AnnotationChoices
                        summary={preflight?.annotations}
                        total={preflight?.captureCount}
                        without={withoutAnnotations}
                        onSwitch={switchAnnotations}
                        workingCopy={workingCopy}
                        sharedCase={caseData?.sharedAt !== undefined}
                        screenshots={selection.include.screenshots}
                      />
                    )}
                    {leavesPagesOut && !preflightPending && (
                      <PagesLeftOut
                        count={preflightFailed ? null : preflight.annotations.pagesLeftOutCount}
                      />
                    )}
                    {redacts && <OriginalImagesLeftOut count={originalImagesLeftOut} />}

                    {/* Pinned Wayback snapshots: what the report will carry as
                        corroboration references, stated before the operator exports
                        rather than discovered in the document afterwards. Evidence
                        Package only — a Working Copy is built by buildWorkingCopyZip
                        and has no report to carry them, so promising one here would
                        describe a document the operator is not about to get (#399). */}
                    {!workingCopy && pinnedRefs.length > 0 && (
                      <div className="mb-4" data-testid="export-pinned-wayback">
                        <Label className="mb-2">Pinned Wayback snapshots</Label>
                        <div className="flex flex-col overflow-hidden rounded-md border border-border [&>div:last-child>div]:border-b-0">
                          {pinnedRefs.map((ref) => (
                            <PinnedSnapshot key={ref.id} snapshot={ref} />
                          ))}
                        </div>
                        <p className="mt-1.5 text-[11px] text-text-muted">
                          Listed as archive.org references. Snapshots are not packaged.
                        </p>
                      </div>
                    )}

                    {/* Purpose or authority — rendered on the Certification for an
                        Evidence Package and recorded in the Working Copy marker. */}
                    <div className="mb-4">
                      <Label>Purpose or authority</Label>
                      <Input
                        type="text"
                        value={purposeOrAuthority}
                        onChange={(e) => setPurposeOrAuthority(e.target.value)}
                        placeholder="e.g. Disclosure under CPS request 2026/114"
                      />
                    </div>

                    {preflight && preflight.unstampedCaptureCount > 0 && (
                      <p
                        data-testid="export-trusted-time-notice"
                        className="mb-4 flex gap-2 text-sm text-warning-fg"
                      >
                        <Clock className="mt-0.5 h-4 w-4 shrink-0" strokeWidth={1.8} />
                        <span>
                          {captureCount(preflight.unstampedCaptureCount)} will export without RFC
                          3161 trusted time.
                        </span>
                      </p>
                    )}
                  </>
                )}

                {/* The last notice in the scrolling form. It says what the Manifest or a Working Copy
                    does, so Files has none. For an Evidence Package the Operator statement follows
                    it, in the footer. */}
                {!filesChosen && (
                  <DeletedCapturesNotice
                    state={deletedCaptures}
                    carriesManifest={archiveChosen || !workingCopy}
                    severalManifests={preflight?.carriesOtherManifests ?? false}
                    selection={scopedCount !== undefined}
                  />
                )}
              </div>

              <div className="shrink-0 border-t border-border px-6 py-4">
                {packageChosen && !workingCopy && (
                  <OperatorStatement
                    preflight={preflight}
                    preflightFailed={preflightFailed}
                    verifies={selection.include.auditTrail}
                  />
                )}
                {/* A failure and a passphrase to correct are said beside the button that tries
                    again, so neither is ever scrolled out of view. A press that a passphrase
                    stopped started no export, so the last failure does not show beside it. */}
                {exportError && !shownPassphraseProblem && (
                  <p data-testid="export-error" className="mb-3 flex gap-2 text-sm text-danger-fg">
                    <CircleAlert className="mt-0.5 h-4 w-4 shrink-0" strokeWidth={1.8} />
                    <span className="min-w-0 break-words">{exportError}</span>
                  </p>
                )}
                {shownPassphraseProblem && (
                  <p
                    id={passphraseProblemId}
                    role="alert"
                    className="mb-3 flex gap-2 text-sm text-danger-fg"
                  >
                    <CircleAlert className="mt-0.5 h-4 w-4 shrink-0" strokeWidth={1.8} />
                    <span>{shownPassphraseProblem.message}</span>
                  </p>
                )}
                {filesChosen && saveBoxClosed && (
                  <p role="status" className="mb-3 text-sm text-text-secondary">
                    Nothing saved. You closed the save box.
                  </p>
                )}
                <div className="flex items-center justify-end gap-2">
                  <Button variant="ghost" size="sm" onClick={onClose}>
                    Cancel
                  </Button>
                  <Button
                    size="sm"
                    data-testid="export-submit"
                    disabled={filesChosen && filesHeld}
                    onClick={handleExport}
                  >
                    {exportError ? 'Try again' : filesChosen ? 'Save 1 file' : 'Export'}
                  </Button>
                </div>
              </div>
            </motion.div>
          )}
        </AnimatePresence>
      </motion.div>
    </motion.div>
  )
}

interface OperatorStatementProps {
  preflight: ExportDialogPreflight | undefined
  preflightFailed: boolean
  // The Integrity verification choice.
  verifies: boolean
}

/**
 * What the report of an Evidence Package will state in the Operator's name (#2594), from the
 * module the report prints it from. In the footer, so that it is in view beside Export.
 */
function OperatorStatement({ preflight, preflightFailed, verifies }: OperatorStatementProps) {
  const titleId = useId()
  const { data: settings, isError: settingsFailed } = useQuery(settingsQueryOptions)

  // The export refuses to start without a name, so no report would make the statement.
  if (settings && !settings.operatorName.trim()) return null
  if (settingsFailed || preflightFailed) {
    return (
      <p
        data-testid="export-statement-unread"
        className="mb-3 flex gap-2 text-xs text-text-secondary"
      >
        <Circle className="mt-0.5 h-3 w-3 shrink-0 text-warning-fg" strokeWidth={2.5} />
        <span>
          Birdbrain could not show the Operator statement. The report still makes it in your name.
        </span>
      </p>
    )
  }
  // Which form the report prints is not known yet, so neither is shown.
  if (!settings || !preflight) return null

  const pieces = operatorStatement({
    verificationRan: verifies && preflight.holdsExhibits
  })
  return (
    <section aria-labelledby={titleId} className="mb-3 space-y-1 text-xs text-text-secondary">
      <h3 id={titleId} className="font-semibold text-text-primary">
        {OPERATOR_STATEMENT_TITLE}
      </h3>
      <p>
        {pieces.map(({ text, strong }) =>
          strong ? (
            <strong key={text} className="font-semibold text-text-primary">
              {text}
            </strong>
          ) : (
            text
          )
        )}
      </p>
      <p className="break-words">{operatorAttribution(settings)}</p>
    </section>
  )
}

const INVALID_TIMESTAMP = 'Invalid timestamp'

function PinnedSnapshot({ snapshot }: { snapshot: CaseWaybackRef }) {
  const { unpin } = useWaybackMutations(snapshot.captureId)
  const stored = snapshot.snapshotTimestamp
  // Unvalidated text (see `rowToWaybackRef`), and `toISOString` throws on a date it cannot read.
  const taken = new Date(stored)
  const readable = !Number.isNaN(taken.getTime())
  const invalidLabel = stored.trim() ? `${INVALID_TIMESTAMP}: ${stored}` : INVALID_TIMESTAMP
  return (
    <EntityContextMenu
      target={{
        kind: 'snapshot',
        label: readable ? stored : invalidLabel,
        exportRow: true,
        actions: { unpin: () => unpin.mutate(snapshot.id) }
      }}
    >
      <div
        data-testid="export-pinned-wayback-row"
        className="flex items-center gap-2 border-b border-border px-3 py-2"
      >
        <Archive className="h-3 w-3 shrink-0 text-text-muted" />
        {readable ? (
          <>
            <span className="shrink-0 text-xs tabular-nums text-text-secondary">
              {taken.toISOString().replace('T', ' ').slice(0, 16)} UTC
            </span>
            <span className="ml-auto min-w-0 truncate text-[11px] text-text-faint">
              {formatSnapshotDelta(stored, snapshot.captureTimestamp) ?? ''}
            </span>
          </>
        ) : (
          <>
            <Badge variant="warning">{INVALID_TIMESTAMP}</Badge>
            <span className="min-w-0 truncate text-xs text-text-secondary" title={stored}>
              {stored}
            </span>
          </>
        )}
      </div>
    </EntityContextMenu>
  )
}
