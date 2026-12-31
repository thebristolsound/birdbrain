import { useCallback, useEffect, useMemo, useState } from 'react'
import { useNavigate, useParams } from '@tanstack/react-router'
import { useQueries, useQuery, type UseQueryResult } from '@tanstack/react-query'
import { Search, ShieldCheck, Upload, X } from 'lucide-react'
import type { ExhibitVerification, InventoryRow, Selector } from '@shared/types'
import { Button, ReadFailed, failedRead } from '@renderer/components/ui'
import {
  captureContentQueryOptions,
  captureMhtmlPartsQueryOptions,
  capturesQueryOptions
} from '@renderer/lib/api/captures'
import {
  exhibitInventoryQueryOptions,
  exhibitToolReportQueryOptions,
  manifestSnapshotQueryOptions,
  storedImageQueryOptions,
  useExhibitsMutations,
  useVerifyAll
} from '@renderer/lib/api/exhibits'
import {
  extractedDataCategoriesQueryOptions,
  extractedDataSubcategoriesQueryOptions
} from '@renderer/lib/api/extractedData'
import { stagingToolReportQueryOptions, useStagingMutations } from '@renderer/lib/api/staging'
import { useAppStore } from '@renderer/stores/appStore'
import {
  selectorMatchCountsQueryOptions,
  selectorMatchingCapturesQueryOptions,
  selectorsQueryOptions
} from '@renderer/lib/api/selectors'
import { DataTree } from '@renderer/components/data/DataTree'
import { ArtifactTable, type StagingRowActions } from '@renderer/components/data/ArtifactTable'
import { ArtifactTabs, type ArtifactTab } from '@renderer/components/data/ArtifactTabs'
import { PropertiesTab } from '@renderer/components/data/PropertiesTab'
import { StoredExifRead } from '@renderer/components/data/ExifSection'
import { ToolReportTab } from '@renderer/components/data/ToolReportTab'
import { useToolReportCapture } from '@renderer/components/data/useToolReportCapture'
import { useToolReportRecorder } from '@renderer/components/data/useToolReportRecorder'
import {
  offersRecording,
  propertiesLine,
  readsAsToolReport,
  toolReportOutcome
} from '@renderer/components/data/toolReportModel'
import { ExtractedTextTab } from '@renderer/components/data/ExtractedTextTab'
import { HeadersTlsTab, hasHeadersOrTls } from '@renderer/components/data/HeadersTlsTab'
import {
  IMAGE_TAB_HINT,
  ImageExhibitEditor,
  ImageTab,
  type ImageAnnotations
} from '@renderer/components/data/ImageTab'
import { MhtmlPartsTab } from '@renderer/components/data/MhtmlPartsTab'
import { PARTS_TAB_HINT } from '@renderer/components/data/mhtmlPartsModel'
import { StoredPdfRead } from '@renderer/components/data/PdfTab'
import { PDF_TAB_HINT } from '@renderer/components/data/pdfModel'
import {
  ChainVerdict,
  ManifestLedgerTab,
  ManifestLedgerView
} from '@renderer/components/data/ManifestLedger'
import { IntegrityStrip } from '@renderer/components/data/IntegrityStrip'
import { rowsNaming } from '@renderer/components/data/ledgerModel'
import { IndicatorsView } from '@renderer/components/data/IndicatorsView'
import { UnreviewedView } from '@renderer/components/data/UnreviewedView'
import { DiscardStagedDialog } from '@renderer/components/data/DiscardStagedDialog'
import { useDataContextMenu } from '@renderer/components/data/useDataContextMenu'
import { copyDigest, copyValue } from '@renderer/components/data/copy'
import { notifyExportWritten } from '@renderer/components/export/exportNotice'
import { targetExhibitId, type LedgerRow } from '@renderer/components/data/ledgerModel'
import {
  buildDataTree,
  DEFAULT_EXPANDED,
  descendantKeys,
  indicatorCategoryKey,
  indicatorSelection,
  indicatorSubcategoryKey,
  kindLabel,
  type DataNodeKey,
  type IndicatorCategoryNode
} from '@renderer/components/data/dataTreeModel'
import {
  countUnfinishedChecks,
  exhibitLabel,
  filterRows,
  integrityCounts,
  rowsForNode,
  stripBreadcrumb,
  toArtifactRow,
  VERIFY_DID_NOT_COMPLETE,
  type CaptureFacts,
  type RowContext
} from '@renderer/components/data/dataTableModel'

// The Data screen (#1149, #1150, #803): the inventory and integrity cross-cut
// over every Exhibit kind (X8). A rail of five groups, an artifact table, and
// a per-row tab strip. Everything integrity-shaped here is read off the main
// process — the inventory's anchored flag, the snapshot's verdict, a Capture's
// persisted verify state, this session's `exhibits:verify` results — and never
// computed in this file (X36).

function nodeTitle(key: DataNodeKey, rows: InventoryRow[]): { title: string; subtitle: string } {
  if (key === 'data-sources') return { title: 'All data sources', subtitle: '' }
  if (key === 'staging') return { title: 'Staging', subtitle: '' }
  if (key === 'views' || key === 'file-types') return { title: 'File types', subtitle: '' }
  if (key === 'results') return { title: 'Results', subtitle: '' }
  if (key === 'keyword-hits') return { title: 'Selector matches', subtitle: '' }
  if (key === 'integrity-exceptions') return { title: 'Integrity exceptions', subtitle: '' }
  if (key === 'manifest-ledger') return { title: 'Manifest', subtitle: '' }
  if (key === 'unreviewed') return { title: 'Unreviewed captures', subtitle: '' }
  if (key.startsWith('keyword:')) return { title: 'Selector matches', subtitle: '' }
  if (key.startsWith('kind:')) return { title: kindLabel(key.slice('kind:'.length)), subtitle: '' }
  if (key.startsWith('file-type:')) return { title: key.slice('file-type:'.length), subtitle: '' }
  if (key.startsWith('exhibit:')) {
    const id = key.slice('exhibit:'.length)
    const row = rows.find((r) => r.entity === 'exhibit' && r.id === id)
    return row && row.entity === 'exhibit'
      ? { title: row.name, subtitle: exhibitLabel(row) }
      : { title: 'Exhibit', subtitle: '' }
  }
  if (key.startsWith('derived:')) {
    const id = key.slice('derived:'.length)
    const row = rows.find((r) => r.entity === 'derived-file' && r.id === id)
    return row && row.entity === 'derived-file'
      ? { title: row.derivation, subtitle: 'Derived File' }
      : { title: 'Derived File', subtitle: '' }
  }
  return { title: key, subtitle: '' }
}

// The empty Integrity Exceptions table. The first sentence speaks of verified
// rows only: a result found earlier can be forgotten when the screen is left,
// so the list cannot speak for rows that are not verified now. A check that did
// not finish takes its row out of the exceptions without clearing it, so the
// message counts those Exhibits.
function noExceptionsMessage(unfinishedChecks: number): string {
  const verified = 'No exceptions among the verified rows.'
  if (unfinishedChecks === 0) return verified
  const count = unfinishedChecks === 1 ? '1 Exhibit' : `${unfinishedChecks} Exhibits`
  return `${verified} A check did not finish for ${count}.`
}

// Module-level so `useQueries` sees one `combine` and keeps its result stable
// while no read changes.
function subcategoryReads(
  results: UseQueryResult<NonNullable<IndicatorCategoryNode['subcategories']>>[]
): Pick<IndicatorCategoryNode, 'subcategories' | 'failure'>[] {
  return results.map((read) => ({
    subcategories: read.data,
    failure: failedRead(['subcategories', read])
  }))
}

// One array for each read without rows, so the memos below keep their result.
const NO_SELECTORS: Selector[] = []
const NO_CATEGORIES: { category: string; count: number }[] = []

// Mounted only while its tab shows, so the archive is read every time the tab is shown,
// including when it leads the strip as soon as a row is selected (#991).
function MhtmlPartsRead({ captureId, anchored }: { captureId: string; anchored: boolean }) {
  const { data, isPending, isError, error, refetch } = useQuery(
    captureMhtmlPartsQueryOptions(captureId)
  )
  if (isError) {
    return <ReadFailed what="the MHTML parts" error={error} onRetry={() => void refetch()} />
  }
  if (isPending) {
    return <p className="p-4 text-xs text-text-muted">Reading the stored MHTML…</p>
  }
  return (
    <MhtmlPartsTab
      listing={data}
      anchored={anchored}
      onCopy={(value, label) => void copyValue(value, label)}
      onCopyDigest={(value, label) => void copyDigest(value, label)}
    />
  )
}

// Mounted only while its tab shows, as the parts read is.
function StoredImageRead({
  caseId,
  id,
  name,
  annotations
}: {
  caseId: string
  id: string
  name: string
  annotations?: ImageAnnotations
}) {
  const { data, isPending, isError, error, refetch } = useQuery(storedImageQueryOptions(caseId, id))
  if (isError) return <ReadFailed what="the image" error={error} onRetry={() => void refetch()} />
  if (isPending) return <p className="p-4 text-xs text-text-muted">Reading the stored image…</p>
  return <ImageTab name={name} result={data} annotations={annotations} />
}

export function DataExplorer() {
  const { caseId } = useParams({ from: '/cases/$caseId/data' })
  const [node, setNode] = useState<DataNodeKey>('data-sources')
  const [expanded, setExpanded] = useState<ReadonlySet<string>>(DEFAULT_EXPANDED)
  const [query, setQuery] = useState('')
  const [selectedId, setSelectedId] = useState<string | null>(null)
  // The modifier-click multi-selection (#1552), apart from the single
  // selection the strip follows, and cleared with it on a node change.
  const [multiIds, setMultiIds] = useState<ReadonlySet<string>>(() => new Set())
  const [discardTarget, setDiscardTarget] = useState<{ id: string; name: string } | null>(null)
  // The unreviewed view's last total, for its rail row. Keyed by Case, so another Case's
  // total never shows on this one.
  const [unreviewed, setUnreviewed] = useState<{ caseId: string; total: number } | null>(null)
  const reportUnreviewed = useCallback(
    (total: number) => setUnreviewed({ caseId, total }),
    [caseId]
  )
  const navigate = useNavigate()
  const selectCapture = useAppStore((s) => s.selectCapture)
  // This session's `exhibits:verify` results, keyed by Exhibit id. Nothing
  // persists for a non-Capture Exhibit yet, so this map is the only place its
  // bucket can come from until Verify runs again.
  const [verifications, setVerifications] = useState<ReadonlyMap<string, ExhibitVerification>>(
    () => new Map()
  )

  const {
    data: inventory,
    isLoading,
    isError: inventoryFailed,
    isFetching: inventoryFetching,
    error: inventoryError,
    refetch: refetchInventory
  } = useQuery(exhibitInventoryQueryOptions(caseId))
  const {
    data: captures = [],
    isLoading: capturesLoading,
    isError: capturesFailed,
    error: capturesError,
    refetch: refetchCaptures
  } = useQuery(capturesQueryOptions(caseId))
  const selectorsRead = useQuery(selectorsQueryOptions(caseId))
  const matchCountsRead = useQuery(selectorMatchCountsQueryOptions(caseId))
  const categoriesRead = useQuery(extractedDataCategoriesQueryOptions(caseId))
  const selectors = selectorsRead.data ?? NO_SELECTORS
  // Left undefined when unread: a node then shows no count, not 0 (#683).
  const selectorCount = selectorsRead.data?.length
  const matchCounts = matchCountsRead.data
  const indicatorCategories = categoriesRead.data ?? NO_CATEGORIES
  // These cost the rail its rows or counts and not the screen, so they show above the tree.
  const railFailure = failedRead(
    ['Extracted Data categories', categoriesRead],
    ['selectors', selectorsRead],
    ['selector match counts', matchCountsRead]
  )
  // Subcategories are read only for the categories open in the rail.
  const openCategories = useMemo(
    () =>
      indicatorCategories
        .map(({ category }) => category)
        .filter((category) => expanded.has(indicatorCategoryKey(category))),
    [indicatorCategories, expanded]
  )
  const openReads = useQueries({
    queries: openCategories.map((category) =>
      extractedDataSubcategoriesQueryOptions(caseId, category)
    ),
    combine: subcategoryReads
  })
  const indicatorNodes = useMemo<IndicatorCategoryNode[]>(
    () =>
      indicatorCategories.map(({ category, count }) => {
        const at = openCategories.indexOf(category)
        return { category, count, ...(at === -1 ? undefined : openReads[at]) }
      }),
    [indicatorCategories, openCategories, openReads]
  )
  const {
    data: lastSnapshot,
    isError: snapshotFailed,
    error: snapshotError,
    refetch: refetchSnapshot
  } = useQuery(manifestSnapshotQueryOptions(caseId))
  // A failed re-read still returns the previous snapshot as data; treat it as
  // absent, the same as a first read that failed.
  const snapshot = snapshotFailed ? undefined : lastSnapshot
  const { run: verifyAll, progress } = useVerifyAll(caseId)
  const { mutateAsync: saveCopy } = useExhibitsMutations(caseId).saveCopy
  const { upload, commit } = useStagingMutations(caseId)

  const keywordSelectorId = node.startsWith('keyword:') ? node.slice('keyword:'.length) : null
  const keywordRead = useQuery(
    selectorMatchingCapturesQueryOptions(caseId, keywordSelectorId ? [keywordSelectorId] : [])
  )
  const keywordCaptureIds = keywordRead.data
  const keywordFailure = failedRead(['the matching captures', keywordRead])

  const rows = useMemo(() => inventory?.rows ?? [], [inventory])
  const captureFacts = useMemo(() => {
    const map = new Map<string, CaptureFacts>()
    for (const capture of captures) {
      map.set(capture.id, {
        url: capture.url,
        lastVerifiedStatus: capture.lastVerifiedStatus,
        capturedAt: capture.timestamp
      })
    }
    return map
  }, [captures])
  const captureById = useMemo(() => new Map(captures.map((c) => [c.id, c])), [captures])
  const keywordMatches = useMemo(() => {
    const map = new Map<string, ReadonlySet<string>>()
    if (keywordSelectorId && keywordCaptureIds) {
      map.set(keywordSelectorId, new Set(keywordCaptureIds))
    }
    return map
  }, [keywordSelectorId, keywordCaptureIds])
  const context = useMemo<RowContext>(
    () => ({ captures: captureFacts, verifications, keywordMatches }),
    [captureFacts, verifications, keywordMatches]
  )
  const buckets = useMemo(() => integrityCounts(rows, context), [rows, context])
  const unfinishedChecks = useMemo(
    () => countUnfinishedChecks(rows, verifications),
    [rows, verifications]
  )

  const tree = useMemo(
    () =>
      buildDataTree({
        rows,
        expanded,
        results: {
          keywordHits: selectorCount ?? null,
          // The same bucket rule the node's table uses, so the count and the
          // rows cannot disagree.
          integrityExceptions: buckets.exception,
          manifestLedger: snapshot ? snapshot.entries.length : null,
          unreviewed: unreviewed?.caseId === caseId ? unreviewed.total : null
        },
        keywordHits: selectors.map((selector) => ({
          selectorId: selector.id,
          label: selector.label || selector.pattern,
          // A Selector absent from counts that were read matched nothing.
          count: matchCounts ? (matchCounts[selector.id] ?? 0) : null
        })),
        indicators: indicatorNodes
      }),
    [
      rows,
      expanded,
      selectors,
      selectorCount,
      buckets.exception,
      snapshot,
      matchCounts,
      indicatorNodes,
      unreviewed,
      caseId
    ]
  )

  const tableRows = useMemo(
    () =>
      filterRows(
        rowsForNode(rows, node, captureFacts, { verifications, keywordMatches }).map((row) =>
          toArtifactRow(row, rows, captureFacts)
        ),
        query
      ),
    [rows, node, captureFacts, verifications, keywordMatches, query]
  )

  // Resolved from the table as filtered, so a row the search has hidden does
  // not keep its strip open. With nothing selected the strip shows the table's
  // first row, as the mock does (#1552), so it is absent only when the table
  // is empty.
  const shownRow = tableRows.find((row) => row.id === selectedId) ?? tableRows[0]
  const selectedRow = shownRow?.raw ?? null

  // The image Exhibit being annotated (#2552), whose editor takes the table's and the strip's
  // place. Another row, or another node, ends it.
  const [annotatingId, setAnnotatingId] = useState<string | null>(null)
  if (annotatingId !== null && annotatingId !== selectedRow?.id) setAnnotatingId(null)
  const stopAnnotating = useCallback(() => setAnnotatingId(null), [])
  // The image Exhibit whose annotations the Operator hid, as a Capture's are (#2543): reading
  // and annotating share it, and another image opens with its own shown.
  const [hiddenOn, setHiddenOn] = useState<string | null>(null)
  const annotatedImage =
    selectedRow?.entity === 'exhibit' && selectedRow.kind === 'image' ? selectedRow : null
  const overlayVisible = annotatedImage === null || hiddenOn !== annotatedImage.id
  const setOverlayVisible = (next: boolean) =>
    setHiddenOn(next ? null : (annotatedImage?.id ?? null))
  // An image Exhibit opened at one of its pins from a pin note or the pin note search (#2540),
  // whatever the table shows. It waits for the inventory, and one this Case does not hold is
  // dropped, so it cannot open on a later visit.
  const imageRequest = useAppStore((s) => s.imageRequest)
  const takeImageRequest = useAppStore((s) => s.takeImageRequest)
  useEffect(() => {
    if (imageRequest === null || !inventory) return
    const held = inventory.rows.some((row) => row.entity === 'exhibit' && row.id === imageRequest)
    if (!held && inventoryFetching) return
    takeImageRequest()
    if (!held) return
    setNode('data-sources')
    setQuery('')
    setMultiIds(new Set())
    setSelectedId(imageRequest)
    setAnnotatingId(imageRequest)
    setHiddenOn(null)
  }, [imageRequest, inventory, inventoryFetching, takeImageRequest])
  const selectedCapture =
    selectedRow?.entity === 'exhibit' ? captureById.get(selectedRow.id) : undefined
  const { data: extractedText, isPending: textPending } = useQuery({
    ...captureContentQueryOptions(selectedCapture?.id ?? '', 'txt'),
    enabled: selectedCapture !== undefined
  })
  // Read whichever tab shows, since an unrecognized file's line belongs in Properties.
  const reportRow = selectedRow && readsAsToolReport(selectedRow) ? selectedRow : null
  const pooledRead = useQuery({
    ...stagingToolReportQueryOptions(caseId, reportRow?.id ?? ''),
    enabled: reportRow?.entity === 'staged-file'
  })
  const committedRead = useQuery({
    ...exhibitToolReportQueryOptions(caseId, reportRow?.id ?? ''),
    enabled: reportRow?.entity === 'exhibit'
  })
  const {
    data: toolReportRead,
    isFetching: toolReportReading,
    isError: toolReportFailed,
    error: toolReportError,
    refetch: refetchToolReport
  } = reportRow?.entity === 'exhibit' ? committedRead : pooledRead
  const reportCapture = useToolReportCapture(caseId, reportRow?.id ?? null)
  const reportRecorder = useToolReportRecorder(
    caseId,
    reportRow?.entity === 'exhibit' ? reportRow.id : null
  )
  const highlightSelector = keywordSelectorId
    ? selectors.find((selector) => selector.id === keywordSelectorId)
    : undefined
  const { title, subtitle } = nodeTitle(node, rows)

  const recordVerification = useCallback((result: ExhibitVerification) => {
    setVerifications((current) => {
      const next = new Map(current)
      next.set(result.exhibitId, result)
      return next
    })
  }, [])
  // A verify that threw is recorded as not completed, so the row's bucket
  // reads unverified for the session instead of whatever was persisted before.
  const recordVerifyFailure = useCallback(
    (exhibitId: string) => {
      const row = rows.find((r) => r.id === exhibitId)
      recordVerification({
        exhibitId,
        caseId,
        kind: row?.entity === 'exhibit' ? row.kind : 'unknown',
        status: 'unsupported',
        reason: VERIFY_DID_NOT_COMPLETE
      })
    },
    [rows, caseId, recordVerification]
  )
  const verifyIds = useCallback(
    (exhibitIds: string[]) => {
      if (exhibitIds.length > 0) {
        void verifyAll(exhibitIds, recordVerification, recordVerifyFailure)
      }
    },
    [verifyAll, recordVerification, recordVerifyFailure]
  )

  // The notice names its path, so it shows even when the Operator has left the screen meanwhile.
  // A failure raises its own notice, from the mutation.
  const saveACopy = useCallback(
    (exhibitId: string) => {
      saveCopy(exhibitId).then(
        (filePath) => {
          if (filePath) notifyExportWritten('Copy saved', filePath, filePath)
        },
        () => {}
      )
    },
    [saveCopy]
  )

  // Discard always goes through the dialog (X38); the inline button and the
  // menu item both land here.
  const requestDiscard = useCallback(
    (file: { id: string; name: string }) => setDiscardTarget(file),
    []
  )
  const stagingActions: StagingRowActions = {
    commit: (id) => commit.mutate([id]),
    discard: (id) => {
      const row = rows.find((r) => r.id === id)
      if (row) requestDiscard({ id, name: row.name })
    },
    pending: commit.isPending || upload.isPending
  }

  // Open in viewer: the Captures screen with this Capture selected. Only a
  // Capture has a viewer; the menu disables the item for other kinds.
  const openCapture = useCallback(
    (captureId: string) => {
      selectCapture(captureId)
      void navigate({ to: '/cases/$caseId/captures', params: { caseId } })
    },
    [selectCapture, navigate, caseId]
  )

  const selectNode = useCallback((key: DataNodeKey) => {
    setNode(key)
    setSelectedId(null)
    setMultiIds(new Set())
  }, [])
  const setExpandedKeys = useCallback((keys: DataNodeKey[], open: boolean) => {
    setExpanded((current) => {
      const next = new Set(current)
      for (const key of keys) {
        if (open) next.add(key)
        else next.delete(key)
      }
      return next
    })
  }, [])
  // Counts rail clicks so the Extracted Data view can leave search mode even when
  // the click re-picks the node already selected.
  const [railPicks, setRailPicks] = useState(0)
  const pickFromRail = useCallback(
    (key: DataNodeKey) => {
      selectNode(key)
      setRailPicks((picks) => picks + 1)
      // The Extracted Data group's view asks for a category from the rail, so a
      // pick of the group opens it to show its categories (#2346).
      if (key === 'indicators') setExpandedKeys(['indicators'], true)
    },
    [selectNode, setExpandedKeys]
  )
  const toggleMulti = useCallback((id: string) => {
    setMultiIds((current) => {
      const next = new Set(current)
      if (next.has(id)) next.delete(id)
      else next.add(id)
      return next
    })
  }, [])

  function toggle(key: DataNodeKey) {
    setExpanded((current) => {
      const next = new Set(current)
      if (next.has(key)) next.delete(key)
      else next.add(key)
      return next
    })
  }

  // Show target (ledger) and Show only this: land on the row under its own
  // node so the selection is visible whatever the rail was showing.
  const showRow = useCallback(
    (rowId: string) => {
      const row = rows.find((r) => r.id === rowId)
      if (!row) return
      selectNode(
        row.rowType === 'staged'
          ? 'staging'
          : row.entity === 'derived-file'
            ? `derived:${row.id}`
            : `exhibit:${row.id}`
      )
      setSelectedId(row.id)
    },
    [rows, selectNode]
  )
  // A file mentioned in a note (#1192), taken as an image request is, but only selected.
  const fileRequest = useAppStore((s) => s.fileRequest)
  const takeFileRequest = useAppStore((s) => s.takeFileRequest)
  useEffect(() => {
    if (fileRequest === null || !inventory) return
    const held = inventory.rows.some((row) => row.entity === 'exhibit' && row.id === fileRequest)
    if (!held && inventoryFetching) return
    takeFileRequest()
    if (!held) return
    setQuery('')
    setAnnotatingId(null)
    showRow(fileRequest)
  }, [fileRequest, inventory, inventoryFetching, takeFileRequest, showRow])

  const selectIndicatorSubcategory = useCallback(
    (category: string, subcategory: string) => {
      selectNode(indicatorSubcategoryKey(category, subcategory))
      // Open the category in the rail so the selected row is visible.
      setExpandedKeys(['indicators', indicatorCategoryKey(category)], true)
    },
    [selectNode, setExpandedKeys]
  )
  const indicatorPick = indicatorSelection(node)

  const captureIds = useMemo(() => new Set(captureById.keys()), [captureById])
  const indicatorCategoryNames = useMemo(
    () => indicatorCategories.map(({ category }) => category),
    [indicatorCategories]
  )
  const { rowTarget, nodeTarget } = useDataContextMenu({
    rows,
    indicatorCategories: indicatorCategoryNames,
    context,
    query,
    captureIds,
    onOpenCapture: openCapture,
    onVerify: verifyIds,
    onSaveCopy: saveACopy,
    onSelectNode: pickFromRail,
    onSetExpanded: setExpandedKeys,
    onCommit: (id) => commit.mutate([id]),
    onDiscard: requestDiscard
  })
  const ledgerActions = {
    onShowTarget: (row: LedgerRow) => {
      const line = snapshot?.entries.find((entry) => entry.index === row.index)
      const targetId = line ? targetExhibitId(line, rows) : null
      if (targetId) showRow(targetId)
    },
    onCopyHash: (value: string, label: string) => void copyDigest(value, label)
  }

  // Without the inventory the integrity buckets and the table would read as
  // empty, and without the captures the buckets lose each Capture's persisted
  // verify state, so the screen waits for both and either failed read
  // replaces it.
  if (isLoading || capturesLoading) {
    return (
      <div className="flex h-full items-center justify-center text-text-muted">
        Loading case data...
      </div>
    )
  }
  if (inventoryFailed || capturesFailed) {
    return (
      <div className="flex h-full items-center justify-center">
        {inventoryFailed ? (
          <ReadFailed
            what="case data"
            error={inventoryError}
            onRetry={() => void refetchInventory()}
          />
        ) : (
          <ReadFailed
            what="captures"
            error={capturesError}
            onRetry={() => void refetchCaptures()}
          />
        )}
      </div>
    )
  }

  // A tab with no data for the row's kind is absent, not empty (#1150).
  const tabs: ArtifactTab[] = []
  if (selectedRow) {
    // A pooled image too, so the Operator sees what a Commit would anchor.
    if (selectedRow.entity !== 'derived-file' && selectedRow.kind === 'image') {
      tabs.push({
        id: 'image',
        label: 'Image',
        hint: IMAGE_TAB_HINT,
        content: (
          <StoredImageRead
            key={selectedRow.id}
            caseId={caseId}
            id={selectedRow.id}
            name={selectedRow.name}
            annotations={
              annotatedImage
                ? {
                    exhibitId: annotatedImage.id,
                    overlayVisible,
                    toggleOverlay: () => setOverlayVisible(!overlayVisible),
                    // Selects it as well: unselected, it shows only while it is the first row, and
                    // a row a sync brings above it would end the edit.
                    onAnnotate: () => {
                      setSelectedId(annotatedImage.id)
                      setAnnotatingId(annotatedImage.id)
                    }
                  }
                : undefined
            }
          />
        )
      })
    }
    // A pooled PDF too, for the same reason.
    if (selectedRow.entity !== 'derived-file' && selectedRow.kind === 'document') {
      tabs.push({
        id: 'pdf',
        label: 'PDF',
        hint: PDF_TAB_HINT,
        content: <StoredPdfRead key={selectedRow.id} caseId={caseId} id={selectedRow.id} />
      })
    }
    // A zero-byte sidecar is no text, not one empty line.
    if (selectedCapture && typeof extractedText === 'string' && extractedText.length > 0) {
      tabs.push({
        id: 'text',
        label: 'Extracted Text',
        hint: `${extractedText.split(/\r?\n/).length} lines · extracted at capture`,
        content: (
          <ExtractedTextTab
            text={extractedText}
            highlight={
              highlightSelector
                ? { pattern: highlightSelector.pattern, isRegex: highlightSelector.isRegex }
                : undefined
            }
          />
        )
      })
    }
    // Pushed once the text read settles, failed or not: before then the tab would lead for a
    // moment and start a read the strip then drops.
    if (selectedCapture?.format === 'mhtml' && selectedCapture.mhtmlPath && !textPending) {
      tabs.push({
        id: 'parts',
        label: 'MHTML Parts',
        hint: PARTS_TAB_HINT,
        content: (
          <MhtmlPartsRead
            key={selectedCapture.id}
            captureId={selectedCapture.id}
            anchored={selectedRow.rowType === 'anchored' && selectedRow.anchored}
          />
        )
      })
    }
    if (selectedCapture && hasHeadersOrTls(selectedCapture)) {
      tabs.push({
        id: 'headers',
        label: 'Headers & TLS',
        hint: selectedCapture.httpStatus ? `HTTP ${selectedCapture.httpStatus}` : undefined,
        content: <HeadersTlsTab capture={selectedCapture} />
      })
    }
    // Present only when an entry this build can read names the row; a row
    // whose only entry is an unreadable newer-schema line gets no empty tab.
    if (
      snapshot &&
      selectedRow.rowType === 'anchored' &&
      rowsNaming(
        snapshot.entries,
        { id: selectedRow.id, contentHash: selectedRow.contentHash },
        snapshot.citationRule
      ).length > 0
    ) {
      tabs.push({
        id: 'ledger',
        label: 'Manifest',
        hint: `${snapshot.entries.length} entries`,
        content: (
          <ManifestLedgerTab
            snapshot={snapshot}
            exhibit={{ id: selectedRow.id, contentHash: selectedRow.contentHash }}
            actions={ledgerActions}
          />
        )
      })
    }
    // A failed re-read keeps the earlier reading as data; it shows as failed, not as read.
    const lastReport =
      reportRow && toolReportRead && !toolReportFailed
        ? toolReportOutcome(toolReportRead, reportRow)
        : undefined
    // Nothing the earlier reading said shows while the file is read again.
    const toolReport = toolReportReading ? undefined : lastReport
    const offersReading =
      toolReport !== undefined && toolReportRead !== undefined && offersRecording(toolReportRead)
    tabs.push({
      id: 'properties',
      label: 'Properties',
      hint: 'file and source metadata',
      content: (
        <>
          <PropertiesTab
            row={selectedRow}
            rows={rows}
            capture={selectedCapture}
            toolReport={toolReport && propertiesLine(toolReport, offersReading)}
            recorder={offersReading ? reportRecorder : undefined}
            onCopy={(value, label) => void copyValue(value, label)}
            onCopyDigest={(value, label) => void copyDigest(value, label)}
            onSaveCopy={saveACopy}
          />
          {selectedRow.entity !== 'derived-file' && selectedRow.kind === 'image' && (
            <StoredExifRead key={selectedRow.id} caseId={caseId} id={selectedRow.id} />
          )}
        </>
      )
    })
    // A file an earlier reading found to be no report gets no tab while it is read again.
    if (reportRow && lastReport?.place !== 'properties') {
      const outcome = toolReportReading ? undefined : lastReport
      const count = outcome?.place === 'list' ? outcome.report.records.length : null
      tabs.push({
        id: 'tool-report',
        label: 'Tool report',
        hint: count === null ? undefined : String(count),
        content: toolReportFailed ? (
          <ReadFailed
            what="the tool report"
            error={toolReportError}
            onRetry={() => void refetchToolReport()}
          />
        ) : (
          <ToolReportTab
            key={reportRow.id}
            outcome={outcome}
            captures={captures}
            capture={reportCapture}
            recorder={reportRecorder}
            onOpenCapture={openCapture}
          />
        )
      })
    }
  }

  const anchoredExhibitIds = rows
    .filter((row) => row.entity === 'exhibit' && row.rowType === 'anchored')
    .map((row) => row.id)
  // The Exhibits the table lists for the current node, for "Verify listed" above it: the rows
  // of the node that a typed search has left. Same context as the table, so a Selector's hits
  // are the rows it verifies, and a row the search hid is not verified unseen.
  const listedIds = new Set(tableRows.map((row) => row.id))
  const listedExhibitIds = rowsForNode(rows, node, captureFacts, { verifications, keywordMatches })
    .filter((row) => row.entity === 'exhibit' && listedIds.has(row.id))
    .map((row) => row.id)
  const showNodeVerify =
    listedExhibitIds.length > 0 && node !== 'integrity-exceptions' && node !== 'manifest-ledger'
  const selectedExhibitId =
    selectedRow && selectedRow.rowType === 'anchored'
      ? selectedRow.entity === 'derived-file'
        ? selectedRow.parentExhibitId
        : selectedRow.id
      : null

  return (
    <div className="flex h-full min-h-0" data-testid="data-explorer">
      <aside className="flex w-[276px] shrink-0 flex-col border-r border-border bg-surface">
        <div className="border-b border-border p-2.5">
          <div className="flex items-center gap-1.5 rounded border border-input bg-canvas px-2 py-[5px]">
            <Search size={13} className="shrink-0 text-text-muted" />
            <input
              type="text"
              aria-label="Search files, exhibits, kinds and hashes"
              placeholder="Search files, exhibits, hashes…"
              value={query}
              onChange={(event) => setQuery(event.target.value)}
              className="min-w-0 flex-1 bg-transparent text-xs text-text-primary outline-none placeholder:text-text-faint"
              data-testid="data-search"
            />
            {query && (
              <button
                type="button"
                aria-label="Clear search"
                onClick={() => setQuery('')}
                className="grid h-4 w-4 shrink-0 place-items-center rounded text-text-muted hover:bg-elevated"
              >
                <X size={11} strokeWidth={2.2} />
              </button>
            )}
          </div>
        </div>
        {railFailure && (
          <ReadFailed {...railFailure} compact className="border-b border-border p-2.5" />
        )}
        <div className="min-h-0 flex-1 overflow-y-auto">
          <DataTree
            nodes={tree}
            selected={node}
            onSelect={pickFromRail}
            onToggle={toggle}
            onToggleBelow={(key, open) =>
              setExpandedKeys([key, ...descendantKeys(rows, key, indicatorCategoryNames)], open)
            }
            menuTargetFor={nodeTarget}
          />
        </div>
      </aside>

      <div className="flex min-w-0 flex-1 flex-col">
        {indicatorPick ? (
          <IndicatorsView
            caseId={caseId}
            category={indicatorPick.category}
            subcategory={indicatorPick.subcategory}
            railPicks={railPicks}
            onSelectSubcategory={selectIndicatorSubcategory}
          />
        ) : node === 'unreviewed' ? (
          <UnreviewedView caseId={caseId} onTotal={reportUnreviewed} />
        ) : annotatedImage && annotatingId === annotatedImage.id ? (
          <ImageExhibitEditor
            caseId={caseId}
            exhibitId={annotatedImage.id}
            name={annotatedImage.name}
            overlayVisible={overlayVisible}
            setOverlayVisible={setOverlayVisible}
            onDone={stopAnnotating}
          />
        ) : (
          <>
            <section className="flex min-h-0 min-w-0 flex-1 flex-col">
              <div className="flex h-[38px] shrink-0 items-center gap-2.5 border-b border-border bg-surface px-3.5">
                <span
                  className="font-display text-xs font-bold text-text-primary"
                  data-testid="data-node-title"
                >
                  {title}
                </span>
                {subtitle && (
                  <span
                    className="min-w-0 truncate text-[11px] text-text-faint"
                    data-testid="data-node-subtitle"
                  >
                    {subtitle}
                  </span>
                )}
                <div className="flex-1" />
                {(node === 'integrity-exceptions' || node === 'manifest-ledger') && snapshot && (
                  <ChainVerdict snapshot={snapshot} />
                )}
                {showNodeVerify && (
                  <Button
                    variant="outline"
                    size="sm"
                    className="gap-1.5"
                    disabled={progress !== null}
                    title="Verify every Exhibit the table lists"
                    onClick={() => verifyIds(listedExhibitIds)}
                    data-testid="node-verify"
                  >
                    <ShieldCheck size={12} strokeWidth={1.8} />
                    Verify listed
                  </Button>
                )}
                {node === 'staging' && (
                  <Button
                    variant="outline"
                    size="sm"
                    className="gap-1.5"
                    disabled={upload.isPending}
                    title="Add files to the Staging Pool"
                    onClick={() => upload.mutate()}
                    data-testid="staging-upload"
                  >
                    <Upload size={12} strokeWidth={1.8} />
                    {upload.isPending ? 'Adding…' : 'Upload'}
                  </Button>
                )}
              </div>
              {node === 'manifest-ledger' ? (
                snapshot ? (
                  <ManifestLedgerView snapshot={snapshot} actions={ledgerActions} />
                ) : snapshotFailed ? (
                  <ReadFailed
                    what="the Manifest"
                    error={snapshotError}
                    onRetry={() => void refetchSnapshot()}
                  />
                ) : (
                  <div className="p-9 text-center text-xs text-text-faint">
                    Loading the Manifest…
                  </div>
                )
              ) : keywordFailure ? (
                <ReadFailed {...keywordFailure} />
              ) : (
                <>
                  {node === 'integrity-exceptions' && (
                    <IntegrityStrip
                      counts={buckets}
                      progress={progress}
                      disabled={anchoredExhibitIds.length === 0}
                      onVerifyAll={() =>
                        void verifyAll(anchoredExhibitIds, recordVerification, recordVerifyFailure)
                      }
                    />
                  )}
                  <ArtifactTable
                    rows={tableRows}
                    selectedId={selectedId}
                    onSelect={setSelectedId}
                    multiSelectedIds={multiIds}
                    onToggleMulti={toggleMulti}
                    onOpen={(row) => {
                      const parent =
                        row.raw.entity === 'derived-file' ? row.raw.parentExhibitId : row.id
                      if (captureIds.has(parent)) openCapture(parent)
                    }}
                    menuTargetFor={rowTarget}
                    stagingActions={stagingActions}
                    emptyMessage={
                      node === 'staging'
                        ? 'Nothing in the pool.'
                        : node === 'integrity-exceptions' && !query.trim()
                          ? noExceptionsMessage(unfinishedChecks)
                          : keywordSelectorId && keywordRead.isFetching
                            ? 'Loading matches…'
                            : query
                              ? 'No files match this search.'
                              : 'No files under this node.'
                    }
                  />
                </>
              )}
            </section>
            {shownRow && selectedRow && node !== 'manifest-ledger' && (
              <ArtifactTabs
                title={selectedRow.name}
                subtitle={stripBreadcrumb(shownRow)}
                tabs={tabs}
                action={
                  selectedExhibitId ? (
                    <Button
                      variant="outline"
                      size="sm"
                      className="gap-1.5"
                      disabled={progress !== null}
                      onClick={() => verifyIds([selectedExhibitId])}
                      data-testid="row-verify"
                    >
                      <ShieldCheck size={12} strokeWidth={1.8} />
                      Verify Exhibit
                    </Button>
                  ) : undefined
                }
              />
            )}
          </>
        )}
      </div>
      {discardTarget && (
        <DiscardStagedDialog
          caseId={caseId}
          open
          onOpenChange={(open) => {
            if (!open) setDiscardTarget(null)
          }}
          file={discardTarget}
        />
      )}
    </div>
  )
}
