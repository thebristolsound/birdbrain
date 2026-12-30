import { useCallback, useMemo, type ReactNode } from 'react'
import { useNavigate, useParams } from '@tanstack/react-router'
import { useQuery } from '@tanstack/react-query'
import {
  Activity,
  Camera,
  ChevronRight,
  Crosshair,
  Globe,
  Link as LinkIcon,
  ListTodo,
  ShieldCheck,
  StickyNote,
  Tags
} from 'lucide-react'
import type { LucideIcon } from 'lucide-react'
import type { MentionTargetType } from '@shared/noteDoc'
import { caseQueryOptions } from '@renderer/lib/api/cases'
import { capturesQueryOptions } from '@renderer/lib/api/captures'
import { exhibitInventoryQueryOptions } from '@renderer/lib/api/exhibits'
import { selectorMatchCountsQueryOptions, selectorsQueryOptions } from '@renderer/lib/api/selectors'
import {
  tagCountForCaseQueryOptions,
  tagsQueryOptions,
  tagUsageCountsForCaseQueryOptions
} from '@renderer/lib/api/tags'
import { noteReferenceEdgesQueryOptions, notesQueryOptions } from '@renderer/lib/api/notes'
import { todosQueryOptions } from '@renderer/lib/api/todos'
import { useLastVisit } from '@renderer/hooks/useLastVisit'
import { useAppStore } from '@renderer/stores/appStore'
import { ReadFailed, Skeleton, failedRead, type ReadFailure } from '@renderer/components/ui'
import { committedFiles, noteLabel } from '@renderer/components/notes/mention/mentionModel'
import { ACTIVITY_DAYS, computeOverview } from '@renderer/components/overview/overviewModel'
import { CaseSubhead } from '@renderer/components/overview/CaseSubhead'
import { SinceLastVisitBanner } from '@renderer/components/overview/SinceLastVisitBanner'
import { MetricRow } from '@renderer/components/overview/MetricRow'
import { ActivityTimeline } from '@renderer/components/overview/ActivityTimeline'
import { SourcesBlock } from '@renderer/components/overview/SourcesBlock'
import { VerifyBar } from '@renderer/components/overview/VerifyBar'
import { RecentCapturesStrip } from '@renderer/components/overview/RecentCapturesStrip'
import { BacklinkMap } from '@renderer/components/overview/BacklinkMap'
import { QuickNotesBlock } from '@renderer/components/overview/QuickNotesBlock'
import { TodoBlock } from '@renderer/components/overview/TodoBlock'
import { OverviewTagsBlock } from '@renderer/components/overview/OverviewTagsBlock'
import { OverviewSelectorsBlock } from '@renderer/components/overview/OverviewSelectorsBlock'
import type { BacklinkMapLabels } from '@renderer/components/overview/backlinkMapModel'

// One array for every read without rows, so the memos below keep their result.
const NONE: never[] = []

interface SectionCardProps {
  icon: LucideIcon
  title: string
  action?: string
  onAction?: () => void
  className?: string
  children: ReactNode
}

function SectionCard({
  icon: Icon,
  title,
  action,
  onAction,
  className,
  children
}: SectionCardProps) {
  return (
    <div className={`neu-card rounded-2xl p-[var(--d-card)] ${className ?? ''}`}>
      <div className="mb-3 flex items-center gap-[7px]">
        <Icon size={13} strokeWidth={1.8} className="shrink-0 text-text-faint" />
        <span className="font-display text-[10px] font-semibold uppercase tracking-[0.06em] text-text-faint">
          {title}
        </span>
        <span className="flex-1" />
        {action ? (
          <button
            onClick={onAction}
            className="inline-flex shrink-0 items-center gap-1 font-display text-[11px] font-semibold text-text-muted hover:text-text-secondary"
          >
            {action}
            <ChevronRight size={12} strokeWidth={1.8} />
          </button>
        ) : null}
      </div>
      {children}
    </div>
  )
}

// A card's body: the failed read, or the block once every read it needs has succeeded. Before
// that it is blank, because each block states its empty text when it is given no rows.
function CardBody({
  failure,
  ready,
  children
}: {
  failure: ReadFailure | null
  ready: boolean
  children: ReactNode
}) {
  if (failure) return <ReadFailed {...failure} />
  return ready ? <>{children}</> : null
}

export function CaseOverview() {
  const { caseId } = useParams({ strict: false }) as { caseId?: string }
  const navigate = useNavigate()
  const lastVisitAt = useLastVisit(caseId ?? '')

  const caseRead = useQuery({ ...caseQueryOptions(caseId ?? ''), enabled: !!caseId })
  const capturesRead = useQuery(capturesQueryOptions(caseId ?? ''))
  const selectorsRead = useQuery(selectorsQueryOptions(caseId ?? ''))
  const matchCountsRead = useQuery(selectorMatchCountsQueryOptions(caseId ?? ''))
  const tagCountRead = useQuery(tagCountForCaseQueryOptions(caseId ?? ''))
  const tagsRead = useQuery(tagsQueryOptions)
  const tagUsageRead = useQuery(tagUsageCountsForCaseQueryOptions(caseId ?? ''))
  const notesRead = useQuery(notesQueryOptions(caseId ?? ''))
  const edgesRead = useQuery(noteReferenceEdgesQueryOptions(caseId ?? ''))
  const todosRead = useQuery(todosQueryOptions(caseId ?? ''))

  const caseData = caseRead.data
  const captures = capturesRead.data ?? NONE
  const selectors = selectorsRead.data ?? NONE
  const tags = tagsRead.data ?? NONE
  const notes = notesRead.data ?? NONE
  const referenceEdges = edgesRead.data ?? NONE

  const caseFailure = failedRead(['the case', caseRead])
  const capturesFailure = failedRead(['captures', capturesRead])
  const matchCountsFailure = failedRead(['selector match counts', matchCountsRead])
  const tagCountFailure = failedRead(['the tag count', tagCountRead])
  // The map names a mentioned entity from its own list, and calls one it does not find missing,
  // so a list that failed matters once a note mentions something in it.
  const mentions = (type: MentionTargetType) =>
    referenceEdges.some((edge) => edge.targetType === type)
  // The inventory read checks each file on disk, so it runs only when the map needs a file's name.
  const inventoryRead = useQuery({
    ...exhibitInventoryQueryOptions(caseId ?? ''),
    enabled: !!caseId && mentions('exhibit')
  })
  const mapFailure = failedRead(
    ['notes', notesRead],
    ['note mentions', edgesRead],
    ...(mentions('capture') ? [['captures', capturesRead] as const] : []),
    ...(mentions('exhibit') ? [['files', inventoryRead] as const] : []),
    ...(mentions('selector') ? [['selectors', selectorsRead] as const] : []),
    ...(mentions('tag') ? [['tags', tagsRead] as const] : [])
  )

  const derived = useMemo(
    () => computeOverview({ captures, selectors, notes, lastVisitAt }),
    [captures, selectors, notes, lastVisitAt]
  )

  const mapNotes = useMemo(() => notes.map((n) => ({ id: n.id, title: noteLabel(n, '') })), [notes])

  // Mention targets carry no label in the index — a Mention is identity, so the
  // display name is whatever the target is called now. Resolved here against
  // the list queries already mounted for this screen rather than in SQL
  // (maintainer ruling 2026-08-21).
  const mapLabels = useMemo<BacklinkMapLabels>(
    () => ({
      capture: capturesRead.data
        ? Object.fromEntries(capturesRead.data.map((c) => [c.id, c.title || c.url]))
        : null,
      exhibit: inventoryRead.data
        ? Object.fromEntries(committedFiles(inventoryRead.data.rows).map((f) => [f.id, f.name]))
        : null,
      selector: selectorsRead.data
        ? Object.fromEntries(selectorsRead.data.map((s) => [s.id, s.label || s.pattern]))
        : null,
      tag: tagsRead.data ? Object.fromEntries(tagsRead.data.map((t) => [t.id, t.name])) : null,
      note: Object.fromEntries(notes.map((n) => [n.id, noteLabel(n)]))
    }),
    [capturesRead.data, inventoryRead.data, selectorsRead.data, tagsRead.data, notes]
  )

  const openNote = useCallback(
    (noteId: string) => {
      if (!caseId) return
      useAppStore.getState().setSelectedNoteId(noteId)
      navigate({ to: '/cases/$caseId/notes', params: { caseId } })
    },
    [caseId, navigate]
  )

  if (!caseId) return null

  if (caseFailure) return <ReadFailed {...caseFailure} />

  if (!caseData) {
    return (
      <div className="flex flex-col gap-[var(--d-gap)]">
        <Skeleton className="h-10 w-72" />
        <Skeleton className="h-28 w-full rounded-2xl" />
        <Skeleton className="h-24 w-full rounded-2xl" />
        <Skeleton className="h-64 w-full rounded-2xl" />
      </div>
    )
  }

  const goToCaptures = () => navigate({ to: '/cases/$caseId/captures', params: { caseId } })
  const goToSignals = () => navigate({ to: '/cases/$caseId/signals', params: { caseId } })
  const goToNotes = () => navigate({ to: '/cases/$caseId/notes', params: { caseId } })
  const openCapture = (captureId: string) => {
    useAppStore.getState().setSelectedCaptureId(captureId)
    navigate({ to: '/cases/$caseId/captures', params: { caseId } })
  }

  const showDeltas = lastVisitAt != null && derived.newCount > 0
  // The banner drops a zero, so it waits for the three reads its numbers come from.
  const showBanner = showDeltas && !!capturesRead.data && !!selectorsRead.data && !!notesRead.data

  return (
    <div className="flex flex-col gap-[var(--d-gap)]" data-testid="case-overview">
      <CaseSubhead caseData={caseData} glow={false} />

      <MetricRow
        captures={capturesRead.data?.length}
        sources={capturesRead.data && derived.sourceCount}
        selectors={selectorsRead.data?.length}
        tags={tagCountRead.data}
        notes={notesRead.data?.length}
        deltas={showDeltas ? derived.deltas : undefined}
      />
      {/* No card below reads the tag count, so its failure shows under the tiles. */}
      {tagCountFailure && <ReadFailed {...tagCountFailure} compact />}

      <div className="flex items-stretch gap-[var(--d-gap)]">
        <div className="flex min-w-0 flex-[1.55] flex-col gap-[var(--d-gap)]">
          {mapFailure ? (
            <SectionCard
              icon={LinkIcon}
              title="Link map"
              action="All notes"
              onAction={goToNotes}
              className="flex-1"
            >
              <ReadFailed {...mapFailure} />
            </SectionCard>
          ) : notesRead.data && edgesRead.data ? (
            <BacklinkMap
              notes={mapNotes}
              edges={referenceEdges}
              labels={mapLabels}
              onOpenNote={openNote}
              onAllNotes={goToNotes}
            />
          ) : null}
        </div>
        <div className="flex min-w-0 flex-1 flex-col gap-[var(--d-gap)]">
          <SectionCard
            icon={StickyNote}
            title="Quick notes"
            action="All notes"
            onAction={goToNotes}
          >
            <CardBody failure={failedRead(['notes', notesRead])} ready={!!notesRead.data}>
              {/* The key drops typed text on a move to another Case, where Enter would save it. */}
              <QuickNotesBlock key={caseId} caseId={caseId} notes={notes} />
            </CardBody>
          </SectionCard>
          <SectionCard icon={ListTodo} title="To do">
            <CardBody failure={failedRead(['to-do items', todosRead])} ready={!!todosRead.data}>
              {/* The key drops typed text on a move to another Case, which keeps this screen
                  mounted: Enter would add the text to that other Case. */}
              <TodoBlock key={caseId} caseId={caseId} todos={todosRead.data ?? NONE} />
            </CardBody>
          </SectionCard>
          {showBanner && lastVisitAt != null ? (
            <SinceLastVisitBanner
              deltas={derived.deltas}
              lastVisitAt={lastVisitAt}
              newCount={derived.newCount}
              onReview={goToCaptures}
            />
          ) : null}
          <SectionCard
            icon={Crosshair}
            title="Selectors"
            action="Edit in Signals"
            onAction={goToSignals}
          >
            <CardBody
              failure={failedRead(['selectors', selectorsRead])}
              ready={!!selectorsRead.data}
            >
              {matchCountsFailure && (
                <ReadFailed {...matchCountsFailure} compact className="mb-2.5" />
              )}
              <OverviewSelectorsBlock selectors={selectors} matchCounts={matchCountsRead.data} />
            </CardBody>
          </SectionCard>
          <SectionCard icon={Tags} title="Tags" action="Edit in Signals" onAction={goToSignals}>
            <CardBody
              failure={failedRead(['tags', tagsRead], ['tag counts', tagUsageRead])}
              ready={!!tagsRead.data && !!tagUsageRead.data}
            >
              <OverviewTagsBlock tags={tags} usageCounts={tagUsageRead.data ?? {}} />
            </CardBody>
          </SectionCard>
        </div>
      </div>

      <div className="flex items-stretch gap-[var(--d-gap)]">
        <div className="flex min-w-0 flex-[1.55] flex-col gap-[var(--d-gap)]">
          <SectionCard
            icon={Camera}
            title="Recent captures"
            action="All captures"
            onAction={goToCaptures}
          >
            <CardBody failure={capturesFailure} ready={!!capturesRead.data}>
              <RecentCapturesStrip
                captures={derived.recent}
                lastVisitAt={lastVisitAt}
                onOpen={openCapture}
              />
            </CardBody>
          </SectionCard>
          <SectionCard
            icon={Activity}
            title="Capture activity"
            action="All captures"
            onAction={goToCaptures}
            className="flex-1"
          >
            <CardBody failure={capturesFailure} ready={!!capturesRead.data}>
              <ActivityTimeline days={derived.dayBuckets} rangeDays={ACTIVITY_DAYS} />
            </CardBody>
          </SectionCard>
        </div>
        <div className="flex min-w-0 flex-1 flex-col gap-[var(--d-gap)]">
          {/* Kept against the mock's consolidated branch, which drops it: this
              is the app's only case-level verified/tampered display. */}
          <SectionCard icon={ShieldCheck} title="Evidence integrity">
            <CardBody failure={capturesFailure} ready={!!capturesRead.data}>
              <VerifyBar
                verified={derived.verified}
                unverified={derived.unverified}
                tampered={derived.tampered}
                chainBroken={derived.chainBroken}
                missing={derived.missing}
              />
            </CardBody>
          </SectionCard>
          <SectionCard
            icon={Globe}
            title="Top sources"
            action="All captures"
            onAction={goToCaptures}
            className="flex-1"
          >
            <CardBody failure={capturesFailure} ready={!!capturesRead.data}>
              <SourcesBlock sources={derived.sources} />
            </CardBody>
          </SectionCard>
        </div>
      </div>
    </div>
  )
}
