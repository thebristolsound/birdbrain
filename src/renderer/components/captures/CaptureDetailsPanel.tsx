import { useEffect, useRef, useState } from 'react'
import { useQuery } from '@tanstack/react-query'
import { motion } from 'motion/react'
import {
  Star,
  Copy,
  CopyPlus,
  Hash,
  ExternalLink,
  Trash2,
  Globe,
  Calendar,
  Shield,
  ShieldCheck,
  RefreshCcw,
  MoreHorizontal,
  Plus,
  StickyNote,
  ChevronRight,
  ChevronDown,
  Pencil,
  UserRound
} from 'lucide-react'
import type { Capture, CaptureMethod } from '@shared/types'
import {
  Menu,
  MenuContent,
  MenuItem,
  MenuSeparator,
  MenuShortcut,
  MenuTrigger,
  ReadFailed,
  failedRead
} from '@renderer/components/ui'
import { MemberCodeChip } from '@renderer/components/sharing/MemberCodeChip'
import {
  captureAttribution,
  useCaptureSharing
} from '@renderer/components/sharing/useCaptureSharing'
import { CaptureSharingDetails } from '@renderer/components/sharing/CaptureSharingDetails'
import { notesQueryOptions, useNotesMutations } from '@renderer/lib/api/notes'
import { annotationsQueryOptions } from '@renderer/lib/api/annotations'
import { useRecaptureMutations } from '@renderer/lib/api/recapture'
import { captureContentQueryOptions, useVerifyCapture } from '@renderer/lib/api/captures'
import { settingsQueryOptions, useSettingsMutations } from '@renderer/lib/api/settings'
import { personasQueryOptions } from '@renderer/lib/api/personas'
import { useAppStore } from '@renderer/stores/appStore'
import { ContactStoppedError } from '@renderer/lib/vpnWarning'
import { useFavorites } from '@renderer/hooks/useFavorites'
import { useReduceMotion } from '@renderer/hooks/useReduceMotion'
import { useTimeTick } from '@renderer/hooks/useTimeTick'
import { presets } from '@renderer/lib/motion/presets'
import { formatRelativeTime } from '@renderer/lib/formatRelativeTime'
import { formatUtcTimestamp } from '@renderer/components/captures/waybackPanelModel'
import { lastVerificationLine } from '@renderer/components/captures/lastVerification'
import { accelerator } from '@renderer/lib/accelerator'
import { TagBadge } from '@renderer/components/tags/TagBadge'
import { TagEditorPopover } from '@renderer/components/captures/TagEditorPopover'
import { useCaptureTagEditor } from '@renderer/components/captures/useCaptureTagEditor'
import { useInlineNoteEditor } from '@renderer/components/captures/useInlineNoteEditor'
import { UNREAD_FAVORITES_LABEL } from '@renderer/components/contextmenu/entityMenu'
import { NoteEditor } from '@renderer/components/notes/NoteEditor'
import { useNoteEditor } from '@renderer/components/notes/useNoteEditor'
import { getProvenanceColor } from '@renderer/components/captures/getProvenanceColor'
import { ForensicsTab } from '@renderer/components/captures/ForensicsTab'
import { CaptureMethodSection } from '@renderer/components/captures/CaptureMethodSection'
import { CAPTURE_METHOD_LABELS } from '@renderer/components/captures/captureMethodLabel'
import { RecaptureWithPersonaDialog } from '@renderer/components/captures/RecaptureWithPersonaDialog'
import { PinsTab, type MemberPins } from '@renderer/components/captures/annotation/PinsTab'
import {
  layerRows,
  memberLayerViews,
  memberName
} from '@renderer/components/captures/annotation/memberLayers'
import {
  useHiddenMembers,
  useLayersStore
} from '@renderer/components/captures/annotation/layersStore'

interface Props {
  capture: Capture
  caseId: string
  onCollapse: () => void
  onOpenExternal: () => void
  onCopyUrl: () => void
  onCopyHash: () => void
  onDuplicate: () => void
  isDuplicating: boolean
  onDelete: () => void
  onOpenAddNote: () => void
}

// The Persona row's wording per Capture Method (ADR-0030; #1833 and #600, ruling 47). Any other
// method shows no row, a duplicate that carries a Persona included (#1499, "Out of scope"). A
// Map, so a method column that holds an inherited object key such as `constructor` finds no
// wording.
const PERSONA_WORDING = new Map<CaptureMethod, string>([
  ['background', 'persona session used'],
  ['launched', "captured in the Persona's launched browser"],
  ['launched-passive', "taken without a click in the Persona's launched browser"]
])

export function CaptureDetailsPanel({
  capture,
  caseId,
  onCollapse,
  onOpenExternal,
  onCopyUrl,
  onCopyHash,
  onDuplicate,
  isDuplicating,
  onDelete,
  onOpenAddNote
}: Props) {
  const reduce = useReduceMotion()
  const sharing = useCaptureSharing(caseId, !!capture.exhibitCitation?.includes('-'))
  const author = captureAttribution(capture, sharing.members)
  const now = useTimeTick(60_000)
  const notesRead = useQuery(notesQueryOptions(caseId))
  const notesFailure = failedRead(['notes', notesRead])
  const { create: createNote, update: updateNote } = useNotesMutations(caseId)
  const { favorites, favoritesUnread, toggleFavorite } = useFavorites(caseId)
  const { tags, captureTagsRead, captureTagsFailure } = useCaptureTagEditor(capture.id)
  const verify = useVerifyCapture(capture.id, caseId)
  const { enqueue } = useRecaptureMutations(caseId)
  const { data: settings } = useQuery(settingsQueryOptions)
  const { update: updateSettings } = useSettingsMutations()
  // An unread list offers no second Recapture, as no Persona does.
  const { data: personas = [] } = useQuery(personasQueryOptions)
  const [personaDialogOpen, setPersonaDialogOpen] = useState(false)
  // Read before it says there are none, so a Capture with annotations never flashes the empty
  // state while they load.
  const { data: annotationBundle, isSuccess: annotationsRead } = useQuery(
    annotationsQueryOptions(capture.id)
  )
  // The viewer's own query and test: a Capture with no screenshot has nothing to annotate.
  const { data: screenshot } = useQuery(captureContentQueryOptions(capture.id, 'png'))
  const annotationsKnown = !!screenshot && annotationsRead
  // Every other member's annotations shown here (#2546).
  const memberLayers = memberLayerViews(annotationBundle?.others)
  const memberPins: MemberPins[] = (annotationBundle?.others ?? []).map((m) => ({
    authorInstallationId: m.authorInstallationId,
    name: memberName(m),
    hue: m.authorHue,
    verified: m.verified,
    pins: m.pins,
    deletedPins: m.deletedPins
  }))
  const annotationCount =
    (annotationBundle?.annotations?.shapes.length ?? 0) +
    memberLayers.reduce((n, m) => n + m.shapes.length, 0)
  // Every Capture with a screenshot has the Pins tab, with its own empty state when there are no
  // pins (#2541). A deleted pin's row counts as one: its number stays retired.
  const noAnnotations =
    annotationsKnown &&
    annotationCount === 0 &&
    annotationBundle.deletedPins.length === 0 &&
    memberPins.every((m) => m.deletedPins.length === 0)
  const ownName = sharing.members?.members.find(
    (m) => m.installationId === sharing.members?.installationId
  )?.operatorName
  // The Layers tab, in a Shared Case only (#2547).
  const hiddenMembers = useHiddenMembers(caseId)
  const setMemberHidden = useLayersStore((s) => s.setHidden)
  const layers =
    sharing.caseShared && sharing.members && annotationBundle
      ? {
          rows: layerRows({
            roster: sharing.members,
            others: annotationBundle.others ?? [],
            own: {
              shapes: annotationBundle.annotations?.shapes ?? [],
              pins: annotationBundle.pins.length
            },
            hidden: hiddenMembers
          }),
          onSwitch: (installationId: string, hidden: boolean) =>
            setMemberHidden(caseId, installationId, hidden)
        }
      : undefined

  const [tagPopoverOpen, setTagPopoverOpen] = useState(false)
  const tagAnchorRef = useRef<HTMLButtonElement>(null)

  const [recaptureError, setRecaptureError] = useState<{
    captureId: string
    message: string
  } | null>(null)

  // The section opens and closes on the click. The settings write remembers the choice for the
  // next mount and the next launch, and a write that fails must not keep the section shut.
  const [custodyChoice, setCustodyChoice] = useState<boolean | null>(null)
  const custodyOpen = custodyChoice ?? settings?.custodySectionOpen ?? false

  // A background recapture emits a 'received' event at the start of its job and a
  // terminal 'stored'/'failed' event when it finishes; the store keeps the
  // 'received' entry alive for the whole run. The enqueue mutation's isPending
  // only covers the millisecond IPC hand-off, so drive the in-progress UI off the
  // live event instead. Scope by supersedesCaptureId (the exact capture being
  // recaptured), not URL — recapture creates same-URL siblings. Select the
  // derived boolean so Zustand's Object.is check skips unrelated event updates.
  const isRecapturing = useAppStore((s) =>
    s.captureEvents.some(
      (e) =>
        e.type === 'received' && e.source === 'recapture' && e.supersedesCaptureId === capture.id
    )
  )

  // Close tag popover on capture switch.
  useEffect(() => {
    setTagPopoverOpen(false)
  }, [capture.id])

  // Without the Notes of its pins (#2540): the field edits the latest note here, and typing in it
  // would otherwise write over a pin's note.
  const captureNotes = (notesRead.data ?? []).filter((n) => n.captureId === capture.id && !n.pin)
  const noteCount = captureNotes.length

  const inline = useInlineNoteEditor({
    notes: captureNotes,
    captureId: capture.id,
    captureTitle: capture.title || '',
    onCreate: async ({ title, bodyDoc }) => {
      return createNote.mutateAsync({
        caseId,
        captureId: capture.id,
        title,
        bodyDoc,
        sourceUrl: capture.url
      })
    },
    onUpdate: async ({ id, bodyDoc }) => {
      return updateNote.mutateAsync({ id, bodyDoc })
    }
  })

  const noteEditor = useNoteEditor({
    caseId,
    noteId: inline.boundNoteId ?? undefined,
    onChange: inline.change,
    testId: 'inline-note-editor'
  })

  // Push the hook's document into the editor when it changes from outside —
  // the bound note changes, a newer server copy lands, or Esc reverts. Moving
  // between two captures that both have no note binds no new note, so the
  // draft carries over. Typing does not change `loaded`, so this does not run
  // per keystroke. The equality guard keeps a reload of the same document from
  // resetting the cursor.
  const { loaded } = inline
  useEffect(() => {
    if (!noteEditor) return
    if (JSON.stringify(noteEditor.getJSON()) === loaded.doc) return
    try {
      noteEditor.commands.setContent(JSON.parse(loaded.doc), { emitUpdate: false })
    } catch {
      noteEditor.commands.clearContent()
    }
  }, [noteEditor, loaded])

  const isFavorite = favorites.has(capture.id)
  const provenance = getProvenanceColor(capture.lastVerifiedStatus)
  const lastVerification = lastVerificationLine(capture)
  const personaWording = PERSONA_WORDING.get(capture.method)

  let hostname = capture.url
  try {
    hostname = new URL(capture.url).hostname
  } catch {
    /* keep raw url */
  }

  const animationProps = reduce
    ? {}
    : {
        initial: presets.fadeUp.initial,
        animate: presets.fadeUp.animate,
        transition: presets.fadeUp.transition
      }

  async function handleAddNote() {
    if (inline.isDirty()) {
      await inline.flush()
    }
    onOpenAddNote()
  }

  function startAnnotating() {
    const { setActiveViewerTab, setAnnotating } = useAppStore.getState()
    setActiveViewerTab('screenshot')
    setAnnotating(true)
  }

  function setCustodyOpen(open: boolean) {
    setCustodyChoice(open)
    updateSettings.mutate({ custodySectionOpen: open })
  }

  function toggleCustody() {
    setCustodyOpen(!custodyOpen)
  }

  function handleRecapture() {
    setRecaptureError(null)
    enqueue.mutate(
      { urls: [capture.url], supersedesCaptureId: capture.id },
      {
        onSuccess: (result) => {
          const reason = result.rejected[0]?.reason
          if (reason) {
            setRecaptureError({ captureId: capture.id, message: reason })
          }
        },
        onError: (err) => {
          // Stopped at the VPN warning: nothing was sent, and nothing failed.
          if (err instanceof ContactStoppedError) return
          setRecaptureError({
            captureId: capture.id,
            message: err instanceof Error ? err.message : 'Recapture failed'
          })
        }
      }
    )
  }

  return (
    <motion.div
      key={capture.id}
      {...animationProps}
      className="flex h-full flex-col overflow-y-auto"
    >
      {/* Header: title + provenance chip + actions menu */}
      <section className="border-b border-border px-5 py-4 [&:last-child]:border-b-0">
        <div className="flex flex-wrap items-center gap-2">
          <h2 className="text-sm font-semibold tracking-tight text-text-primary">Capture</h2>
          {capture.exhibitCitation && author ? (
            <MemberCodeChip
              code={capture.exhibitCitation}
              hue={author.hue}
              size={20}
              dot
              title={author.title}
              data-testid="capture-details-citation"
            />
          ) : capture.exhibitCitation ? (
            <span
              data-testid="capture-details-citation"
              title="Exhibit Number"
              className="rounded border border-border-strong px-1.5 font-mono text-[11px] leading-4 text-text-secondary"
            >
              {capture.exhibitCitation}
            </span>
          ) : null}
          <span
            data-testid="capture-details-provenance-chip"
            className={`flex items-center gap-1.5 rounded-full border border-border px-2 py-0.5 ${provenance.bg}`}
          >
            <ShieldCheck className={`h-3 w-3 ${provenance.text}`} />
            <span
              data-testid="capture-details-provenance-label"
              className={`whitespace-nowrap text-[11px] font-semibold ${provenance.text}`}
            >
              {provenance.label}
            </span>
          </span>
          <div className="ml-auto flex items-center gap-0.5">
            <Menu>
              <MenuTrigger
                title="Capture actions"
                aria-label="Capture actions"
                data-testid="capture-details-actions-btn"
                className="flex h-7 w-7 items-center justify-center rounded-md text-text-muted hover:bg-elevated hover:text-text-secondary"
              >
                <MoreHorizontal className="h-3.5 w-3.5" />
              </MenuTrigger>
              <MenuContent>
                <MenuItem
                  data-testid="capture-details-star-btn"
                  disabled={!!favoritesUnread}
                  onSelect={() => toggleFavorite(capture.id)}
                >
                  <Star
                    className={`h-3.5 w-3.5 shrink-0 ${
                      isFavorite ? 'fill-amber-400 text-amber-600' : 'text-text-muted'
                    }`}
                  />
                  {favoritesUnread
                    ? UNREAD_FAVORITES_LABEL[favoritesUnread]
                    : isFavorite
                      ? 'Unstar'
                      : 'Star'}
                </MenuItem>
                <MenuItem onSelect={onOpenExternal}>
                  <ExternalLink className="h-3.5 w-3.5 shrink-0 text-text-muted" />
                  Open URL
                </MenuItem>
                <MenuItem data-testid="capture-details-copy-url-btn" onSelect={onCopyUrl}>
                  <Copy className="h-3.5 w-3.5 shrink-0 text-text-muted" />
                  Copy URL
                  <MenuShortcut>{accelerator('C')}</MenuShortcut>
                </MenuItem>
                <MenuItem data-testid="capture-details-copy-hash-btn" onSelect={onCopyHash}>
                  <Hash className="h-3.5 w-3.5 shrink-0 text-text-muted" />
                  Copy SHA-256
                </MenuItem>
                <MenuItem
                  data-testid="capture-details-recapture-btn"
                  disabled={enqueue.isPending || isRecapturing}
                  onSelect={handleRecapture}
                >
                  <RefreshCcw
                    className={`h-3.5 w-3.5 shrink-0 text-text-muted ${
                      isRecapturing ? 'animate-spin' : ''
                    }`}
                  />
                  {isRecapturing ? 'Recapturing…' : 'Recapture current page'}
                </MenuItem>
                {personas.length > 0 && (
                  <MenuItem
                    data-testid="capture-details-recapture-persona-btn"
                    disabled={isRecapturing}
                    onSelect={() => setPersonaDialogOpen(true)}
                  >
                    <UserRound className="h-3.5 w-3.5 shrink-0 text-text-muted" />
                    Recapture with Persona…
                  </MenuItem>
                )}
                <MenuItem
                  data-testid="capture-details-duplicate-btn"
                  disabled={isDuplicating}
                  onSelect={onDuplicate}
                >
                  <CopyPlus className="h-3.5 w-3.5 shrink-0 text-text-muted" />
                  {isDuplicating ? 'Duplicating…' : 'Duplicate'}
                </MenuItem>
                <MenuSeparator />
                <MenuItem danger onSelect={onDelete}>
                  <Trash2 className="h-3.5 w-3.5 shrink-0" />
                  Delete capture
                </MenuItem>
              </MenuContent>
            </Menu>
            <button
              onClick={onCollapse}
              title="Collapse details"
              aria-label="Collapse details panel"
              className="flex h-7 w-7 items-center justify-center rounded-md text-text-muted hover:bg-elevated hover:text-text-secondary"
            >
              <ChevronRight className="h-3.5 w-3.5" />
            </button>
          </div>
        </div>
        {lastVerification && (
          <p
            data-testid="capture-details-last-verification"
            className="mt-1.5 text-[11px] text-text-muted"
          >
            {lastVerification}
          </p>
        )}
        {recaptureError && recaptureError.captureId === capture.id && !isRecapturing && (
          <p
            data-testid="capture-details-recapture-error"
            title={recaptureError.message}
            className="mt-2 text-[11px] text-danger-fg"
          >
            Recapture failed: {recaptureError.message}
          </p>
        )}
        <CaptureSharingDetails key={capture.id} capture={capture} sharing={sharing} />
        {/* Sends recapture:enqueueCaptures with this one id, as the other two places do. Main
            sets supersedesCaptureId on the job, which isRecapturing above reads. */}
        <RecaptureWithPersonaDialog
          caseId={caseId}
          captureIds={[capture.id]}
          open={personaDialogOpen}
          onOpenChange={setPersonaDialogOpen}
        />
      </section>

      {/* Metadata */}
      <section className="space-y-3.5 border-b border-border px-5 py-4 [&:last-child]:border-b-0">
        <MetadataRow
          icon={<Globe className="h-3.5 w-3.5" />}
          label="Source"
          value={
            <button
              onClick={onOpenExternal}
              className="truncate text-left text-text-secondary hover:text-accent"
              title={capture.url}
            >
              {hostname}
            </button>
          }
        />
        <MetadataRow
          icon={<Calendar className="h-3.5 w-3.5" />}
          label="Captured"
          value={
            <span title={formatUtcTimestamp(capture.timestamp)}>
              {[
                formatRelativeTime(capture.timestamp, now),
                capture.format === 'mhtml' ? 'MHTML Archive' : 'HTML Page',
                CAPTURE_METHOD_LABELS[capture.method] ?? ''
              ]
                .filter(Boolean)
                .join(' · ')}
            </span>
          }
        />
        {personaWording && capture.personaLabel && (
          <MetadataRow
            icon={<UserRound className="h-3.5 w-3.5" />}
            label="Persona"
            value={
              <span data-testid="capture-details-persona" className="flex flex-wrap gap-x-1">
                <span
                  className="max-w-full truncate text-text-primary"
                  title={capture.personaLabel}
                >
                  {capture.personaLabel}
                </span>
                <span className="text-text-muted">{`· ${personaWording}`}</span>
              </span>
            }
          />
        )}
      </section>

      {noAnnotations && (
        <section
          data-testid="capture-details-annotations-empty"
          className="border-b border-border px-5 py-4 [&:last-child]:border-b-0"
        >
          <span className="text-[10px] font-semibold uppercase tracking-wider text-text-faint">
            Annotations
          </span>
          <p className="mt-2 text-xs font-medium text-text-primary">No annotations yet</p>
          <p className="mt-0.5 text-[11px] text-text-muted">The stored screenshot never changes.</p>
          <button
            type="button"
            onClick={startAnnotating}
            className="mt-2 -ml-2 flex items-center gap-1 rounded-md px-2 py-0.5 text-[11px] text-accent hover:bg-accent-subtle"
          >
            <Pencil className="h-3 w-3" />
            Annotate
          </button>
        </section>
      )}

      {annotationsKnown && (
        <PinsTab
          // Its filter and flashes belong to one Capture.
          key={capture.id}
          captureId={capture.id}
          pins={annotationBundle.pins}
          deletedPins={annotationBundle.deletedPins}
          hue={annotationBundle.annotations?.authorHue}
          members={memberPins}
          ownName={ownName}
          layers={layers}
        />
      )}

      <CaptureMethodSection
        capture={capture}
        caseId={caseId}
        onShowCustody={() => setCustodyOpen(true)}
      />

      {/* Chain of custody (absorbs the old Forensics tab) */}
      <section className="border-b border-border [&:last-child]:border-b-0">
        <div className="flex items-center gap-2 px-5 py-3.5">
          <button
            onClick={toggleCustody}
            aria-expanded={custodyOpen}
            data-testid="custody-section-toggle"
            className="flex min-w-0 flex-1 items-center gap-2 text-left"
          >
            <Shield className="h-3.5 w-3.5 shrink-0 text-text-muted" />
            <span className="text-[11px] font-semibold uppercase tracking-wider text-text-secondary">
              Chain of custody
            </span>
          </button>
          <button
            type="button"
            onClick={verify.verify}
            disabled={verify.isPending}
            className="rounded-md px-2 py-0.5 text-[11px] text-accent hover:bg-accent-subtle disabled:opacity-50"
            data-testid="forensics-reverify-btn"
          >
            {verify.isPending ? 'Verifying…' : 'Re-verify'}
          </button>
          <button
            onClick={toggleCustody}
            aria-label={custodyOpen ? 'Collapse chain of custody' : 'Expand chain of custody'}
            className="text-text-muted hover:text-text-secondary"
          >
            <ChevronDown
              className={`h-3.5 w-3.5 transition-transform ${custodyOpen ? '' : '-rotate-90'}`}
            />
          </button>
        </div>
        {custodyOpen && (
          <div data-testid="custody-section-body" className="border-t border-border">
            <ForensicsTab capture={capture} caseId={caseId} />
          </div>
        )}
      </section>

      {/* Tags */}
      <section className="border-b border-border px-5 py-4 [&:last-child]:border-b-0">
        <div className="mb-2 flex items-center justify-between">
          <span className="text-[10px] font-semibold uppercase tracking-wider text-text-faint">
            Tags
          </span>
          <div className="relative">
            <button
              ref={tagAnchorRef}
              onClick={() => setTagPopoverOpen((v) => !v)}
              className="flex items-center gap-1 rounded-md px-2 py-0.5 text-[11px] text-accent hover:bg-accent-subtle"
            >
              <Plus className="h-3 w-3" />
              Add
            </button>
            <TagEditorPopover
              captureId={capture.id}
              open={tagPopoverOpen}
              onClose={() => setTagPopoverOpen(false)}
              anchorRef={tagAnchorRef}
            />
          </div>
        </div>
        {captureTagsFailure ? (
          <ReadFailed {...captureTagsFailure} compact />
        ) : !captureTagsRead ? null : tags.length === 0 ? (
          <p className="text-[11px] text-text-faint">No tags yet.</p>
        ) : (
          <div className="flex flex-wrap gap-1">
            {tags.map((tag) => (
              <TagBadge key={tag.id} tag={tag} />
            ))}
          </div>
        )}
      </section>

      {/* Notes */}
      <section className="border-b border-border px-5 py-4 [&:last-child]:border-b-0">
        <div className="mb-2 flex items-center justify-between">
          <div className="flex items-center gap-2">
            <span className="text-[10px] font-semibold uppercase tracking-wider text-text-faint">
              Notes
            </span>
            {noteCount > 1 && (
              <span className="rounded-full bg-accent-subtle px-1.5 text-[10px] font-semibold text-accent">
                {noteCount} notes
              </span>
            )}
          </div>
          <button
            onClick={handleAddNote}
            title="New note"
            className="flex h-6 w-6 items-center justify-center rounded-md text-text-muted hover:bg-elevated hover:text-text-secondary"
          >
            <Plus className="h-3.5 w-3.5" />
          </button>
        </div>
        {/* The editor writes a second note when it knows of none, so it waits for the read (#683). */}
        {notesFailure && <ReadFailed {...notesFailure} compact />}
        {notesRead.data && (
          <NoteEditor
            editor={noteEditor}
            placeholder="Add a quick note…"
            minHeightClass="min-h-20"
            selectionActions={{
              caseId,
              // The inline editor autosaves, so the note may not exist yet when
              // the Tag action fires; flushing first is what gives it one (#391).
              resolveNoteId: async () => {
                const id = await inline.flush()
                if (!id) throw new Error('Write the note before tagging it')
                return id
              }
            }}
            onBlur={() => void inline.flush()}
            onKeyDown={(e) => {
              // An Escape the editor already handled — dismissing the Mention
              // autocomplete — must not also throw the draft away.
              if (e.defaultPrevented) return
              if (e.key === 'Escape') {
                e.preventDefault()
                inline.revert()
                noteEditor?.commands.blur()
              }
              if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) {
                e.preventDefault()
                void inline.flush()
                noteEditor?.commands.blur()
              }
            }}
          />
        )}
        {inline.savedAt && (
          <p className="mt-1.5 flex items-center gap-1 text-[10px] text-text-faint">
            <StickyNote className="h-3 w-3" />
            Saved {formatRelativeTime(inline.savedAt, now)}
          </p>
        )}
      </section>
    </motion.div>
  )
}

function MetadataRow({
  icon,
  label,
  value
}: {
  icon: React.ReactNode
  label: string
  value: React.ReactNode
}) {
  return (
    <div className="flex items-start gap-2">
      <span className="mt-0.5 shrink-0 text-text-muted">{icon}</span>
      <div className="min-w-0 flex-1">
        <div className="text-[10px] font-semibold uppercase tracking-wider text-text-faint">
          {label}
        </div>
        <div className="text-xs text-text-secondary">{value}</div>
      </div>
    </div>
  )
}
