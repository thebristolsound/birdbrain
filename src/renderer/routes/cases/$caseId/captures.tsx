import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { useParams } from '@tanstack/react-router'
import { Camera } from 'lucide-react'
import { useQuery } from '@tanstack/react-query'
import { Group, Panel, Separator, useDefaultLayout } from 'react-resizable-panels'
import { capturesQueryOptions, useCapturesMutations } from '@renderer/lib/api/captures'
import { settingsQueryOptions, useSettingsMutations } from '@renderer/lib/api/settings'
import { CaptureList } from '@renderer/components/captures/CaptureList'
import { CaptureViewer } from '@renderer/components/captures/CaptureViewer'
import { CaptureDetailsPanel } from '@renderer/components/captures/CaptureDetailsPanel'
import { CaptureDetailsRail } from '@renderer/components/captures/CaptureDetailsRail'
import {
  CaptureRightPanel,
  CaptureRightStrip,
  type RightPanelTab
} from '@renderer/components/captures/CaptureRightPanel'
import { ListColumnRail } from '@renderer/components/layout/ListColumn'
import { SEPARATOR_CLASS } from '@renderer/components/layout/listColumnSize'
import { WaybackPanel } from '@renderer/components/captures/WaybackPanel'
import {
  capturePanelIds,
  visibleCaptureColumns,
  detailsFoldRoomPx,
  viewerMinPx,
  DETAILS_PANEL,
  LIST_PANEL,
  PANEL_GROUP_ID,
  SIDE_RAIL_PX,
  VIEWER_PANEL
} from '@renderer/components/captures/captureColumns'
import { useHostedCaptureSessionPanel } from '@renderer/components/launchedBrowser/CaptureSessionDock'
import { selectionAfterDelete } from '@renderer/components/captures/captureListModel'
import { useCaptureView } from '@renderer/components/captures/useCaptureView'
import { useListColumnCollapsed } from '@renderer/hooks/useListColumnCollapsed'
import { useListColumnWidth } from '@renderer/hooks/useListColumnWidth'
import { useCopyCaptureUrl } from '@renderer/components/captures/useCopyCaptureUrl'
import { useCopyCaptureHash } from '@renderer/components/captures/useCopyCaptureHash'
import { useDuplicateCapture } from '@renderer/components/captures/useDuplicateCapture'
import { AddNoteModal } from '@renderer/components/notes/AddNoteModal'
import {
  Button,
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
  DialogDescription,
  DialogFooter
} from '@renderer/components/ui'
import { useAppStore } from '@renderer/stores/appStore'
import { useLayersStore } from '@renderer/components/captures/annotation/layersStore'
import { useViewWidth } from '@renderer/components/investigate/useViewWidth'
import { openCaptureExternal } from '@renderer/lib/api/system'
import { notify } from '@renderer/lib/notify'
import { NO_OPERATOR_NAME } from '@shared/constants'
import type { BatchDeleteOutcome, BatchDeleteResult } from '@shared/ipc'
import type { Capture } from '@shared/types'

// How a refusal names a Capture: its title, and its Exhibit Number when it has one.
function captureName(capture: Capture | undefined): string {
  if (!capture) return 'A capture'
  const citation = capture.exhibitCitation ? ` (Exhibit ${capture.exhibitCitation})` : ''
  return `"${capture.title || capture.url}"${citation}`
}

// The delete dialog's question. The Exhibit Number comes first, because the dialog cuts a long name
// at its end and the number tells two Captures of one page apart.
function deleteQuestion(capture: Capture | null): string {
  if (!capture) return 'Delete Capture?'
  const citation = capture.exhibitCitation ? `Exhibit ${capture.exhibitCitation}, ` : ''
  return `Delete ${citation}"${capture.title || capture.url}"?`
}

// Why a delete keeps Captures whose ids no signed record of the case confirms (ADR-0059).
function unconfirmedIdReason(count: number): string {
  return count === 1
    ? "the case's signed records do not confirm which entry it is, so its deletion cannot be signed"
    : "the case's signed records do not confirm which entries they are, so their deletions " +
        'cannot be signed'
}

// What a delete removes and what outlives it, shared by the single and the batch dialog so the
// two cannot drift apart.
function DeleteDisclosure({ count }: { count: number }) {
  if (count === 1) {
    return (
      <>
        This deletes the Capture and its files from this Case and cannot be undone. Database copies
        and backups saved earlier can still hold its address, title and text. Earlier exports, and
        other members&apos; copies of a Shared Case, can still hold the Capture itself.
        <br />
        <br />
        <strong className="text-text-primary">Deleting is not redacting.</strong> If the Capture has
        a Manifest Entry, its URL, capture time and hashes stay in the Case&apos;s Manifest
        permanently and ship in every Evidence Package and Case Archive, and a deletion entry
        records that you deleted it.
      </>
    )
  }
  return (
    <>
      This deletes these Captures and their files from this Case and cannot be undone. Database
      copies and backups saved earlier can still hold their addresses, titles and text. Earlier
      exports, and other members&apos; copies of a Shared Case, can still hold the Captures
      themselves.
      <br />
      <br />
      <strong className="text-text-primary">Deleting is not redacting.</strong> For each Capture
      that has a Manifest Entry, its URL, capture time and hashes stay in the Case&apos;s Manifest
      permanently and ship in every Evidence Package and Case Archive, and a deletion entry records
      that you deleted it.
    </>
  )
}

// Prefix-commit result, stated without an atomicity claim (batch-ops brief):
// committed entries, the single rolled-back failure and its stage, the ids
// never attempted, and rejected ids shown but excluded from retry.
function BatchDeleteSummary({
  result,
  captures
}: {
  result: BatchDeleteResult
  captures: Capture[]
}) {
  const rolledBack = result.outcomes.find(
    (o): o is Extract<BatchDeleteOutcome, { status: 'rolled_back' }> => o.status === 'rolled_back'
  )
  const notAttempted = result.outcomes.filter((o) => o.status === 'not_attempted').length
  const rejectedGone = result.outcomes.filter(
    (o) => o.status === 'rejected' && o.reason === 'not_found'
  ).length
  const rejectedDuplicate = result.outcomes.filter(
    (o) => o.status === 'rejected' && o.reason === 'duplicate'
  ).length
  const rejectedNotAuthor = result.outcomes.filter(
    (o) => o.status === 'rejected' && o.reason === 'not_author'
  ).length
  const rejectedNoOperator = result.outcomes.filter(
    (o) => o.status === 'rejected' && o.reason === 'operator_name_required'
  ).length
  const unconfirmed = result.outcomes.flatMap((o) =>
    o.status === 'rejected' && o.reason === 'unconfirmed_id'
      ? [captureName(captures.find(({ id }) => id === o.captureId))]
      : []
  )
  const { committedEntries } = result.manifest
  const clean =
    !rolledBack &&
    notAttempted === 0 &&
    rejectedGone === 0 &&
    rejectedDuplicate === 0 &&
    rejectedNotAuthor === 0 &&
    rejectedNoOperator === 0 &&
    unconfirmed.length === 0
  return (
    <>
      {clean && <span>All selected Captures were deleted from this Case.</span>}
      {committedEntries > 0 && (
        <span>
          {' '}
          {committedEntries} deletion entr{committedEntries === 1 ? 'y was' : 'ies were'} appended
          to the case manifest.
        </span>
      )}
      {rolledBack && (
        <span className="mt-1.5 block">
          One capture could not be deleted
          {rolledBack.stage === 'artifacts'
            ? ' — its files could not be removed, so it is intact'
            : ' — its files were removed but its database record remains'}{' '}
          ({rolledBack.error}). Retry to attempt it again.
        </span>
      )}
      {notAttempted > 0 && (
        <span className="mt-1.5 block">
          {notAttempted} {notAttempted === 1 ? 'capture was' : 'captures were'} not attempted —
          deletion stops at the first failure.
        </span>
      )}
      {rejectedGone > 0 && (
        <span className="mt-1.5 block">
          {rejectedGone} {rejectedGone === 1 ? 'was' : 'were'} already gone (removed elsewhere) and
          will not be retried.
        </span>
      )}
      {rejectedDuplicate > 0 && (
        <span className="mt-1.5 block">
          {rejectedDuplicate} duplicate id{rejectedDuplicate === 1 ? ' was' : 's were'} ignored.
        </span>
      )}
      {rejectedNotAuthor > 0 && (
        <span className="mt-1.5 block">
          {rejectedNotAuthor} {rejectedNotAuthor === 1 ? 'was' : 'were'} kept: only the member who
          captured {rejectedNotAuthor === 1 ? 'it' : 'them'} can delete{' '}
          {rejectedNotAuthor === 1 ? 'it' : 'them'}.
        </span>
      )}
      {rejectedNoOperator > 0 && (
        <span className="mt-1.5 block">
          {rejectedNoOperator} {rejectedNoOperator === 1 ? 'was' : 'were'} kept:{' '}
          {NO_OPERATOR_NAME.replace(/^No /, 'no ')}
        </span>
      )}
      {unconfirmed.length > 0 && (
        <span className="mt-1.5 block" data-testid="batch-delete-unconfirmed">
          {unconfirmed.join(', ')} {unconfirmed.length === 1 ? 'was' : 'were'} kept:{' '}
          {unconfirmedIdReason(unconfirmed.length)}.
        </span>
      )}
    </>
  )
}

// Keyed on the Case, as Notes is. A link can open a Capture of another Case while the delete
// question is up, and a question left open would then name, and delete, that Capture.
export function CapturesRoute() {
  const { caseId } = useParams({ from: '/cases/$caseId/captures' })
  return <CapturesScreen key={caseId} caseId={caseId} />
}

function CapturesScreen({ caseId }: { caseId: string }) {
  const selectedCaptureId = useAppStore((s) => s.selectedCaptureId)
  const setSelectedCaptureId = useAppStore((s) => s.setSelectedCaptureId)
  const selectCapture = useAppStore((s) => s.selectCapture)
  const setPanelCollapsedForced = useAppStore((s) => s.setPanelCollapsedForced)
  const panelCollapsedForced = useAppStore((s) => s.panelCollapsedForced)

  const { data: captures = [] } = useQuery(capturesQueryOptions(caseId))
  const { data: settings } = useQuery(settingsQueryOptions)
  const { update: updateSettings } = useSettingsMutations()
  const { remove: removeCapture, removeMany } = useCapturesMutations(caseId)
  const deselectCaptures = useAppStore((s) => s.deselectCaptures)
  const activeViewerTab = useAppStore((s) => s.activeViewerTab)
  const rootRef = useRef<HTMLDivElement>(null)
  const screenWidth = useViewWidth(rootRef, window.innerWidth - SIDE_RAIL_PX)
  // The Capture Session panel is a tab of this screen's right panel, not a rail beside it.
  const sessionView = useHostedCaptureSessionPanel()
  const sessionPanel = sessionView !== null
  const { view, setView } = useCaptureView()
  const { collapsed: listCollapsed, setCollapsed: setListCollapsed } = useListColumnCollapsed()
  // Annotating folds the list to its rail without touching the saved choice, so leaving brings
  // it back at the width it had. Expanding the rail while annotating unfolds it for that sitting.
  const annotating = useAppStore((s) => s.annotating)
  const [listOpenedWhileAnnotating, setListOpenedWhileAnnotating] = useState(false)
  const [wasAnnotating, setWasAnnotating] = useState(annotating)
  if (annotating !== wasAnnotating) {
    setWasAnnotating(annotating)
    setListOpenedWhileAnnotating(false)
  }
  const listFolded = listCollapsed || (annotating && !listOpenedWhileAnnotating)
  // Leaving the screen ends annotating, so the next visit opens for reading.
  useEffect(() => () => useAppStore.getState().setAnnotating(false), [])

  const [showDeleteConfirm, setShowDeleteConfirm] = useState(false)
  // The capture the note composer is open for, rather than a bare boolean: a
  // row's context menu can start a note against a capture that is not the
  // selected one (#701), and binding the modal to the selection would compose
  // the note against the wrong page.
  const [addNoteCaptureId, setAddNoteCaptureId] = useState<string | null>(null)
  // Batch delete (#396): the selection bar hands its ids up here, so the
  // confirm and result dialogs outlive the bar once the selection empties.
  const [pendingDeleteIds, setPendingDeleteIds] = useState<string[] | null>(null)
  const [batchDelete, setBatchDelete] = useState<{
    requested: number
    result: BatchDeleteResult
  } | null>(null)
  // When the viewport forces the rail, the panel can still be opened as an
  // overlay so custody/tags/notes stay reachable on narrow windows. Not
  // Wayback: it is a viewer tab now, and the overlay is dropped while it is up.
  const [forcedPanelOpen, setForcedPanelOpen] = useState(false)
  const [rightTab, setRightTab] = useState<RightPanelTab>(selectedCaptureId ? 'details' : 'session')
  // The Operator's fold of the panel while it holds the Capture Session tab. It is not the saved
  // preference, which is for the details alone.
  const [sessionCollapsed, setSessionCollapsed] = useState(false)

  // A starting Capture Session shows its tab, in an open panel.
  const [hadSessionPanel, setHadSessionPanel] = useState(sessionPanel)
  if (sessionPanel !== hadSessionPanel) {
    setHadSessionPanel(sessionPanel)
    if (sessionPanel) {
      setRightTab('session')
      setSessionCollapsed(false)
    }
  }
  // Selecting a Capture shows its details.
  const [shownCaptureId, setShownCaptureId] = useState(selectedCaptureId)
  if (selectedCaptureId !== shownCaptureId) {
    setShownCaptureId(selectedCaptureId)
    if (selectedCaptureId) setRightTab('details')
  }

  // Sync forced flag from the screen's width.
  useEffect(() => {
    setPanelCollapsedForced(screenWidth < detailsFoldRoomPx(sessionPanel))
  }, [screenWidth, sessionPanel, setPanelCollapsedForced])

  const userPref = settings?.detailsPanelCollapsed ?? false

  const selectedCapture = useMemo(
    () => captures.find((c) => c.id === selectedCaptureId) ?? null,
    [captures, selectedCaptureId]
  )

  // Mounted on the surface, not inside the details panel: the panel is absent
  // whenever the details column is a rail or hidden, and it is rendered from
  // two separate call sites (docked and overlay). A listener living inside it
  // would follow the column rather than the screen.
  const handleCopyUrl = useCopyCaptureUrl(selectedCapture)
  // Bound alongside it so both copy actions read the one capture the operator is
  // looking at, and one binding serves both panel call sites. Not for the
  // listener reason above: this hook registers no accelerator.
  const handleCopyHash = useCopyCaptureHash(selectedCapture)

  // Mounted here for the same reason, and once: a second mount would give the
  // menu item a second mutation, and one click two duplicates.
  const { duplicate: handleDuplicate, isPending: isDuplicating } = useDuplicateCapture(
    selectedCapture,
    caseId
  )

  // The Wayback tab takes the width (compare panes plus the archive.org
  // slide-out), but only once there is something to show it for — without this
  // guard, deselecting from that tab would leave the operator on an empty viewer
  // with no list to pick a row from.
  const waybackActive = activeViewerTab === 'wayback' && selectedCapture !== null

  // Folded by the layout, not by the Operator: the strip then opens the panel as an overlay.
  // The Wayback tab takes the width, and a panel that holds the Capture Session keeps its strip
  // there.
  const foldedForWayback = waybackActive && sessionPanel
  const panelFolded = panelCollapsedForced || foldedForWayback
  const panelDisplayedCollapsed = panelFolded || (sessionPanel ? sessionCollapsed : userPref)

  useEffect(() => {
    if (!panelFolded) setForcedPanelOpen(false)
  }, [panelFolded])

  // An overlay left up from before would cover the compare panes; the strip opens it again.
  const [wasFoldedForWayback, setWasFoldedForWayback] = useState(foldedForWayback)
  if (foldedForWayback !== wasFoldedForWayback) {
    setWasFoldedForWayback(foldedForWayback)
    if (foldedForWayback) setForcedPanelOpen(false)
  }

  const columns = useMemo(
    () =>
      visibleCaptureColumns({
        waybackActive,
        listCollapsed: listFolded,
        detailsCollapsed: panelDisplayedCollapsed,
        hasSelection: selectedCapture !== null,
        sessionPanel,
        forcedPanelOpen: panelFolded && forcedPanelOpen
      }),
    [
      waybackActive,
      listFolded,
      panelDisplayedCollapsed,
      selectedCapture,
      sessionPanel,
      panelFolded,
      forcedPanelOpen
    ]
  )
  const panelIds = useMemo(() => capturePanelIds(columns), [columns])
  // Keyed on the panel set, so collapsing a column cannot overwrite the widths
  // the full three-column configuration was last dragged to.
  const { defaultLayout, onLayoutChanged } = useDefaultLayout({ id: PANEL_GROUP_ID, panelIds })
  const listWidth = useListColumnWidth(LIST_PANEL.id)

  const currentIndex = captures.findIndex((c) => c.id === selectedCaptureId)
  const goPrev = useCallback(() => {
    if (currentIndex > 0) selectCapture(captures[currentIndex - 1].id)
  }, [currentIndex, captures, selectCapture])
  const goNext = useCallback(() => {
    if (currentIndex >= 0 && currentIndex < captures.length - 1) {
      selectCapture(captures[currentIndex + 1].id)
    }
  }, [currentIndex, captures, selectCapture])

  function toggleUserPref() {
    updateSettings.mutate({ detailsPanelCollapsed: !userPref })
  }

  function collapsePanel() {
    if (sessionPanel) setSessionCollapsed(true)
    else toggleUserPref()
  }

  function expandPanel(tab: RightPanelTab) {
    setRightTab(tab)
    if (panelFolded) setForcedPanelOpen(true)
    else if (sessionPanel) setSessionCollapsed(false)
    else toggleUserPref()
  }

  // Open Layers, in the message a try at changing another member's annotation raises, shows the
  // details with their Layers tab, opening a folded panel (#2547).
  const openLayersSeq = useLayersStore((s) => s.openSeq)
  const handledLayersSeq = useRef(openLayersSeq)
  useEffect(() => {
    if (openLayersSeq === handledLayersSeq.current) return
    handledLayersSeq.current = openLayersSeq
    if (panelDisplayedCollapsed) expandPanel('details')
    else setRightTab('details')
    // Only a new press acts; the panel it reads is the one current then.
  }, [openLayersSeq])

  // The list as displayed, or the whole Case with no list mounted, as the viewer's pager reads it.
  // A delete takes it before its call, because the list can drop the deleted rows before the call
  // is answered.
  function shownIdsBeforeDelete(): string[] {
    return useAppStore.getState().displayedCaptureIds ?? captures.map((c) => c.id)
  }

  // Drop deleted rows from the selection, and move the detail selection off a deleted Capture to
  // its neighbour in the list the Operator was looking at, never to one a filter hides.
  function reconcileAfterDelete(deletedIds: string[], shownIds: string[]) {
    if (deletedIds.length === 0) return
    deselectCaptures(deletedIds)
    const current = useAppStore.getState().selectedCaptureId
    if (current && deletedIds.includes(current)) {
      setSelectedCaptureId(selectionAfterDelete(shownIds, current, deletedIds))
    }
  }

  async function handleDelete() {
    if (!selectedCaptureId) return
    const id = selectedCaptureId
    const shownIds = shownIdsBeforeDelete()
    const result = await removeCapture.mutateAsync(id)
    setShowDeleteConfirm(false)
    if (!result.deleted && result.reason === 'operator_name_required') {
      notify.warn(NO_OPERATOR_NAME)
      return
    }
    if (!result.deleted && result.reason === 'unconfirmed_id') {
      notify.warn(
        `${captureName(captures.find((c) => c.id === id))} was kept: ${unconfirmedIdReason(1)}`
      )
      return
    }
    reconcileAfterDelete([id], shownIds)
  }

  async function handleBatchDelete() {
    if (!pendingDeleteIds) return
    const ids = pendingDeleteIds
    const shownIds = shownIdsBeforeDelete()
    try {
      const result = await removeMany.mutateAsync(ids)
      setPendingDeleteIds(null)
      setBatchDelete({ requested: ids.length, result })
      reconcileAfterDelete(result.deletedIds, shownIds)
    } catch {
      // Whole-call failures (cross-case ids, malformed payload) are surfaced
      // by the global mutation error toast; keep the confirm dialog open.
    }
  }

  async function handleRetryFailed() {
    if (!batchDelete || batchDelete.result.failedIds.length === 0) return
    const ids = batchDelete.result.failedIds
    const shownIds = shownIdsBeforeDelete()
    try {
      const result = await removeMany.mutateAsync(ids)
      setBatchDelete({ requested: ids.length, result })
      reconcileAfterDelete(result.deletedIds, shownIds)
    } catch {
      // Same contract as handleBatchDelete: the toast reports it.
    }
  }

  // Takes the URL rather than reading the selection: the details panel passes
  // the capture it is showing, a row's context menu the row under the pointer.
  async function handleOpenExternal(url: string) {
    try {
      await openCaptureExternal(url)
    } catch (cause) {
      notify.error("Couldn't open the link in your browser", { cause })
    }
  }

  const addNoteCapture = useMemo(
    () => captures.find((c) => c.id === addNoteCaptureId) ?? null,
    [captures, addNoteCaptureId]
  )

  // The one right panel, docked in its column or over the screen from the folded strip.
  function rightPanel(form: 'rail' | 'overlay') {
    const collapse = form === 'overlay' ? () => setForcedPanelOpen(false) : collapsePanel
    return (
      <CaptureRightPanel
        session={sessionView}
        form={form}
        tab={rightTab}
        onTabChange={setRightTab}
        onCollapse={collapse}
        details={
          selectedCapture && (
            <CaptureDetailsPanel
              capture={selectedCapture}
              caseId={caseId}
              onCollapse={collapse}
              onOpenExternal={() => void handleOpenExternal(selectedCapture.url)}
              onCopyUrl={handleCopyUrl}
              onCopyHash={handleCopyHash}
              onDuplicate={handleDuplicate}
              isDuplicating={isDuplicating}
              onDelete={() => setShowDeleteConfirm(true)}
              onOpenAddNote={() => setAddNoteCaptureId(selectedCapture.id)}
            />
          )
        }
      />
    )
  }

  return (
    <div ref={rootRef} className="relative flex h-full flex-1 overflow-hidden">
      {columns.list === 'rail' && (
        <ListColumnRail
          noun="capture"
          icon={Camera}
          testId="capture-list-rail"
          count={captures.length}
          onExpand={() => {
            setListCollapsed(false)
            if (annotating) setListOpenedWhileAnnotating(true)
          }}
          onPrev={goPrev}
          onNext={goNext}
          canGoPrev={currentIndex > 0}
          canGoNext={currentIndex >= 0 && currentIndex < captures.length - 1}
        />
      )}
      {/* The rails sit outside the Group: they are fixed 40px chrome, not
          resizable columns, and keeping them out of the layout maths is what
          the design does too. */}
      <Group
        id={PANEL_GROUP_ID}
        orientation="horizontal"
        defaultLayout={defaultLayout}
        onLayoutChanged={(layout, meta) => {
          onLayoutChanged(layout, meta)
          listWidth.onLayoutChanged(layout, meta)
        }}
        style={{ flex: '1 1 0%', width: 'auto', minWidth: 0 }}
      >
        {columns.list === 'panel' && (
          <>
            <Panel
              id={LIST_PANEL.id}
              defaultSize={LIST_PANEL.defaultSize}
              minSize={LIST_PANEL.minSize}
              maxSize={LIST_PANEL.maxSize}
              groupResizeBehavior="preserve-pixel-size"
              panelRef={listWidth.panelRef}
              className="flex min-w-0 border-r border-border"
              style={{ overflow: 'hidden' }}
            >
              <CaptureList
                caseId={caseId}
                view={view}
                onChangeView={setView}
                onCollapse={() => setListCollapsed(true)}
                onDeleteSelection={setPendingDeleteIds}
                onOpenExternal={(url) => void handleOpenExternal(url)}
                onQuoteIntoNote={setAddNoteCaptureId}
              />
            </Panel>
            <Separator id="capture-list-separator" className={SEPARATOR_CLASS} />
          </>
        )}
        <Panel
          id={VIEWER_PANEL.id}
          minSize={viewerMinPx(sessionPanel && columns.details === 'panel')}
          className="flex min-w-0"
          style={{ overflow: 'hidden' }}
        >
          <CaptureViewer />
        </Panel>
        {columns.details === 'panel' && (
          <>
            <Separator id="capture-details-separator" className={SEPARATOR_CLASS} />
            <Panel
              id={DETAILS_PANEL.id}
              defaultSize={DETAILS_PANEL.defaultSize}
              minSize={DETAILS_PANEL.minSize}
              maxSize={DETAILS_PANEL.maxSize}
              className="flex min-w-0"
              style={{ overflow: 'hidden' }}
            >
              <aside
                data-testid="capture-details-aside"
                className="flex min-w-0 flex-1 flex-col overflow-hidden border-l border-border bg-surface"
              >
                {rightPanel('rail')}
              </aside>
            </Panel>
          </>
        )}
      </Group>
      {/* The archive.org slide-out sits outside the Group beside the viewer, as
          the rails do: it is chrome with no separator, 436px wide except near
          the minimum window width (#920), and it is bound to the Wayback tab
          rather than toggled on its own. */}
      {columns.waybackPanel && selectedCapture && (
        <WaybackPanel
          key={selectedCapture.id}
          capture={selectedCapture}
          onClose={() => useAppStore.getState().setActiveViewerTab('screenshot')}
        />
      )}
      {columns.details === 'rail' && (
        <CaptureRightStrip session={sessionView} onExpandSession={() => expandPanel('session')}>
          {selectedCapture && (
            <CaptureDetailsRail
              capture={selectedCapture}
              caseId={caseId}
              forced={panelFolded}
              onExpand={() => expandPanel('details')}
              onOpenExternal={() => void handleOpenExternal(selectedCapture.url)}
            />
          )}
        </CaptureRightStrip>
      )}

      {/* The right panel as an overlay, where the layout leaves no room to dock it */}
      {columns.detailsOverlay && (
        <div
          data-testid="capture-details-overlay"
          className="absolute right-0 top-0 z-40 h-full w-[400px] border-l border-border bg-surface shadow-xl"
        >
          {rightPanel('overlay')}
        </div>
      )}

      <Dialog open={showDeleteConfirm} onOpenChange={setShowDeleteConfirm}>
        <DialogContent onClose={() => setShowDeleteConfirm(false)} className="w-96 max-w-96 p-5">
          <DialogHeader className="mb-2">
            {/* A title can be a whole page address: it wraps anywhere, up to four lines. */}
            <DialogTitle className="line-clamp-4 text-sm wrap-anywhere">
              {deleteQuestion(selectedCapture)}
            </DialogTitle>
            <DialogDescription className="text-xs">
              <DeleteDisclosure count={1} />
            </DialogDescription>
          </DialogHeader>
          <DialogFooter className="mt-4">
            <Button variant="ghost" onClick={() => setShowDeleteConfirm(false)}>
              Cancel
            </Button>
            <Button variant="destructive" onClick={handleDelete}>
              Delete
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* Batch delete: confirm with count, keep the manifest disclosure */}
      <Dialog
        open={pendingDeleteIds !== null}
        onOpenChange={(open) => {
          if (!open) setPendingDeleteIds(null)
        }}
      >
        <DialogContent
          onClose={() => setPendingDeleteIds(null)}
          data-testid="batch-delete-confirm"
          className="w-96 max-w-96 p-5"
        >
          <DialogHeader className="mb-2">
            <DialogTitle className="text-sm">
              Delete {pendingDeleteIds?.length ?? 0} capture
              {pendingDeleteIds?.length === 1 ? '' : 's'}?
            </DialogTitle>
            <DialogDescription className="text-xs">
              <DeleteDisclosure count={pendingDeleteIds?.length ?? 0} />
            </DialogDescription>
          </DialogHeader>
          <DialogFooter className="mt-4">
            <Button variant="ghost" onClick={() => setPendingDeleteIds(null)}>
              Cancel
            </Button>
            <Button
              variant="destructive"
              onClick={handleBatchDelete}
              disabled={removeMany.isPending}
            >
              Delete {pendingDeleteIds?.length ?? 0} capture
              {pendingDeleteIds?.length === 1 ? '' : 's'}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* Batch delete result: prefix-commit truth — deleted / rolled back /
          not attempted / rejected, with failedIds as the retry payload */}
      <Dialog
        open={batchDelete !== null}
        onOpenChange={(open) => {
          if (!open) setBatchDelete(null)
        }}
      >
        <DialogContent
          onClose={() => setBatchDelete(null)}
          data-testid="batch-delete-result"
          className="w-[26rem] max-w-[26rem] p-5"
        >
          {batchDelete && (
            <>
              <DialogHeader className="mb-2">
                <DialogTitle className="text-sm">
                  Deleted {batchDelete.result.deletedIds.length} of {batchDelete.requested}
                </DialogTitle>
                <DialogDescription className="text-xs">
                  <BatchDeleteSummary result={batchDelete.result} captures={captures} />
                </DialogDescription>
              </DialogHeader>
              <DialogFooter className="mt-4">
                {batchDelete.result.failedIds.length > 0 && (
                  <Button
                    variant="destructive"
                    onClick={handleRetryFailed}
                    disabled={removeMany.isPending}
                  >
                    Retry {batchDelete.result.failedIds.length} failed
                  </Button>
                )}
                <Button variant="ghost" onClick={() => setBatchDelete(null)}>
                  Close
                </Button>
              </DialogFooter>
            </>
          )}
        </DialogContent>
      </Dialog>
      {addNoteCapture && (
        <AddNoteModal
          open
          caseId={caseId}
          captureId={addNoteCapture.id}
          captureTitle={addNoteCapture.title || ''}
          captureUrl={addNoteCapture.url}
          onClose={() => setAddNoteCaptureId(null)}
        />
      )}
    </div>
  )
}
