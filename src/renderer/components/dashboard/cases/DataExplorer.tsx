import { useCallback, useEffect, useMemo, useState, type ReactNode } from 'react'
import { useNavigate, useParams } from '@tanstack/react-router'
import { useQueries, useQuery, type UseQueryResult } from '@tanstack/react-query'
import { Plus, Search, ShieldCheck, X } from 'lucide-react'
import type { Capture, InventoryRow, Selector } from '@shared/types'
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
import {
  ArtifactTable,
  COMMIT_TITLE,
  type StagingRowActions
} from '@renderer/components/data/ArtifactTable'
import {
  ArtifactTabs,
  type ArtifactNote,
  type ArtifactTab
} from '@renderer/components/data/ArtifactTabs'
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
  ImageExhibitEditor,
  ImageTab,
  type ImageAnnotations
} from '@renderer/components/data/ImageTab'
import { MhtmlPartsTab } from '@renderer/components/data/MhtmlPartsTab'
import { StoredPdfRead } from '@renderer/components/data/PdfTab'
import { ManifestLedgerTab, ManifestLedgerView } from '@renderer/components/data/ManifestLedger'
import { SummaryView } from '@renderer/components/data/SummaryView'
import {
  checkCountsText,
  manifestProblem,
  noProblemsText,
  problemLines,
  selectorLines,
  toDoLines,
  uncheckedText,
  type SummaryTarget
} from '@renderer/components/data/summaryModel'
import { IndicatorsView } from '@renderer/components/data/IndicatorsView'
import { UnreviewedView } from '@renderer/components/data/UnreviewedView'
import { DiscardStagedDialog } from '@renderer/components/data/DiscardStagedDialog'
import { useDataContextMenu } from '@renderer/components/data/useDataContextMenu'
import { copyDigest, copyValue } from '@renderer/components/data/copy'
import { notifyExportWritten } from '@renderer/components/export/exportNotice'
import { rowsNaming, targetExhibitId, type LedgerRow } from '@renderer/components/data/ledgerModel'
import { inventoryGaps } from '@renderer/components/captures/captureMethodModel'
import { verifyCountLabel } from '@renderer/components/contextmenu/entityMenu'
import {
  buildDataTree,
  DEFAULT_EXPANDED,
  derivedName,
  descendantKeys,
  indicatorCategoryKey,
  indicatorSelection,
  indicatorSubcategoryKey,
  kindLabel,
  type DataNodeKey,
  type IndicatorCategoryNode
} from '@renderer/components/data/dataTreeModel'
import {
  exhibitLabel,
  listedRows,
  parentOf,
  UNNUMBERED_NO_OPERATOR,
  type ArtifactRow
} from '@renderer/components/data/dataTableModel'
import {
  checkCounts,
  checkFindings,
  checkSentence,
  checkTone,
  derivedFinding,
  VERIFY_DID_NOT_COMPLETE,
  type CaptureFacts,
  type RowContext,
  type SessionCheck
} from '@renderer/components/data/checkState'
import { formatUtc } from '@renderer/components/data/dataFormat'
import { cn } from '@renderer/lib/utils'

// The Data screen (#1149, #1150, #803): the inventory and integrity cross-cut
// over every Exhibit kind (X8). It opens on a Summary of what needs attention;
// the tree, the table and the selected file's details hold the rest. Everything integrity-shaped here is read off the main
// process — the inventory's anchored flag, the snapshot's verdict, a Capture's
// persisted verify state, this session's `exhibits:verify` results — and never
// computed in this file (X36).

const NODE_TITLES: Partial<Record<DataNodeKey, string>> = {
  summary: 'Summary',
  'data-sources': 'Files',
  'file-types': 'By file type',
  staging: 'Uncommitted files',
  'keyword-hits': 'Selector matches',
  'integrity-exceptions': 'Problems',
  'manifest-ledger': 'Manifest'
}

function nodeTitle(
  key: DataNodeKey,
  rows: InventoryRow[],
  selector: Selector | undefined
): { title: string; subtitle?: string } {
  const fixed = NODE_TITLES[key]
  if (fixed) return { title: fixed }
  if (key.startsWith('keyword:')) {
    return { title: selector ? `Matches for ${selector.label || selector.pattern}` : 'Matches' }
  }
  if (key.startsWith('kind:')) return { title: kindLabel(key.slice('kind:'.length)) }
  if (key.startsWith('file-type:')) return { title: key.slice('file-type:'.length) }
  const row = rows.find(({ id }) => key === `exhibit:${id}` || key === `derived:${id}`)
  if (row?.entity === 'exhibit') return { title: row.name, subtitle: exhibitLabel(row) }
  if (row?.entity === 'derived-file') {
    const parent = parentOf(row, rows)
    return {
      title: derivedName(row.derivation),
      ...(parent ? { subtitle: `From ${parent.name}` } : {})
    }
  }
  return { title: key.startsWith('derived:') ? 'File made by Birdbrain' : 'Exhibit' }
}

// Another view stands in the table's place under these nodes, so a search there has no rows to
// narrow and goes to Files.
function hasTable(key: DataNodeKey): boolean {
  return !(
    key === 'summary' ||
    key === 'manifest-ledger' ||
    key === 'unreviewed' ||
    key === 'keyword-hits' ||
    indicatorSelection(key)
  )
}

// What the selected file is, under its name.
function fileSubtitle({ raw, kind, date }: ArtifactRow, rows: InventoryRow[]): string {
  if (raw.entity === 'exhibit') return `${exhibitLabel(raw)} · ${kind} · ${formatUtc(date)}`
  if (raw.entity === 'derived-file') {
    const parent = parentOf(raw, rows)
    return parent ? `${kind} from ${parent.name}` : kind
  }
  return `${kind} · added ${formatUtc(date)}`
}

// What to know of the selected file before opening anything: every finding of its last check,
// and what stands out about a Capture.
function fileNotes(
  row: InventoryRow,
  rows: InventoryRow[],
  context: RowContext,
  capture: Capture | undefined
): ArtifactNote[] {
  if (row.entity === 'staged-file') {
    const notes: ArtifactNote[] = [
      { text: 'Not committed. The Manifest has no record of this file.', tone: null }
    ]
    if (row.path !== null && !row.exists) {
      notes.unshift({ text: checkSentence({ state: 'missing-now' }, row), tone: 'danger' })
    }
    return notes
  }
  const findings =
    row.entity === 'exhibit' ? checkFindings(row, rows, context) : [derivedFinding(row, context)]
  const notes = findings.map((finding) => ({
    text: checkSentence(finding, row),
    tone: checkTone(finding)
  }))
  if (row.entity === 'exhibit' && row.unnumberedReason) {
    notes.push({ text: UNNUMBERED_NO_OPERATOR, tone: null })
  }
  if (capture?.httpStatus !== undefined && capture.httpStatus >= 400) {
    notes.push({ text: `The server answered HTTP ${capture.httpStatus}.`, tone: 'warning' })
  }
  const gaps = capture?.inventory ? inventoryGaps(capture.inventory) : []
  if (gaps.length > 0) {
    notes.push({ text: `Gaps in this Capture: ${gaps.join(', ')}.`, tone: 'warning' })
  }
  return notes
}

const VERIFY_TITLE = 'Reads each stored file again and compares its hash with the Manifest'

// One sentence above the table, on what its rows are.
function ListNote({ children, testId }: { children: ReactNode; testId?: string }) {
  return (
    <p
      className="shrink-0 border-b border-border bg-surface px-3.5 py-2 text-xs text-text-muted"
      data-testid={testId}
    >
      {children}
    </p>
  )
}

// Module-level so `useQueries` sees one `combine` and keeps its result stable
// while no read changes.
function subcategoryReads(
  results: UseQueryResult<NonNullable<IndicatorCategoryNode['subcategories']>>[]
): Pick<IndicatorCategoryNode, 'subcategories' | 'failure'>[] {
  return results.map((read) => ({
    subcategories: read.data,
    failure: failedRead(['the types', read])
  }))
}

// One array for each read without rows, so the memos below keep their result.
const NO_SELECTORS: Selector[] = []
const NO_CATEGORIES: { category: string; count: number }[] = []
const NO_CHECKS: ReadonlyMap<string, SessionCheck> = new Map()

// Mounted only while its tab shows, so the archive is read every time the tab is shown,
// (#991).
function MhtmlPartsRead({ captureId, anchored }: { captureId: string; anchored: boolean }) {
  const { data, isPending, isError, error, refetch } = useQuery(
    captureMhtmlPartsQueryOptions(captureId)
  )
  if (isError) {
    return <ReadFailed what="the MHTML parts" error={error} onRetry={() => void refetch()} />
  }
  if (isPending) {
    return <p className="p-4 text-xs text-text-muted">Reading the file…</p>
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
  if (isPending) return <p className="p-4 text-xs text-text-muted">Reading the file…</p>
  return <ImageTab name={name} result={data} annotations={annotations} />
}

export function DataExplorer() {
  const { caseId } = useParams({ from: '/cases/$caseId/data' })
  const [node, setNode] = useState<DataNodeKey>('summary')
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
  // persists for a non-Capture Exhibit yet, so they are held in the app's store
  // and outlive a visit to another screen.
  const verifications = useAppStore((s) => s.exhibitChecks[caseId]) ?? NO_CHECKS
  const recordVerification = useAppStore((s) => s.recordExhibitCheck)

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
  const matchCounts = matchCountsRead.data
  const indicatorCategories = categoriesRead.data ?? NO_CATEGORIES
  // These cost the rail its rows or counts and not the screen, so they show above the tree.
  const railFailure = failedRead(
    ['the extracted data categories', categoriesRead],
    ['Selectors', selectorsRead],
    ['the Selector match counts', matchCountsRead]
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
  const keywordFailure = failedRead(['the matching Captures', keywordRead])

  const rows = useMemo(() => inventory?.rows ?? [], [inventory])
  const captureFacts = useMemo(() => {
    const map = new Map<string, CaptureFacts>()
    for (const capture of captures) {
      map.set(capture.id, {
        url: capture.url,
        lastVerifiedStatus: capture.lastVerifiedStatus,
        lastVerifiedAt: capture.lastVerifiedAt,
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
  const counts = useMemo(() => checkCounts(rows, context), [rows, context])
  const manifestLine = useMemo(
    () => (snapshot ? manifestProblem(snapshot.chain) : null),
    [snapshot]
  )
  const unreviewedTotal = unreviewed?.caseId === caseId ? unreviewed.total : null

  const tree = useMemo(
    () =>
      buildDataTree({
        rows,
        expanded,
        results: {
          problems: {
            count: counts.problems,
            alert: counts.danger
              ? 'danger'
              : (manifestLine?.tone ?? (snapshotFailed ? 'warning' : null))
          },
          manifestLedger: snapshot ? snapshot.entries.length : null,
          unreviewed: unreviewedTotal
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
      counts,
      manifestLine,
      snapshot,
      snapshotFailed,
      matchCounts,
      indicatorNodes,
      unreviewedTotal
    ]
  )

  const tableRows = useMemo(
    () => listedRows(rows, node, context, query),
    [rows, node, context, query]
  )

  // Resolved from the table as filtered, so a row the search has hidden does
  // not keep its details open. With nothing selected there are none.
  const shownRow = tableRows.find((row) => row.id === selectedId)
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
  // Read whichever tab shows, since an unrecognized file's line belongs in Details.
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
  const { title, subtitle } = nodeTitle(node, rows, highlightSelector)

  // A verify that threw is recorded as not completed, so the row says so for the
  // session instead of whatever was persisted before.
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

  // Open in Captures, with this Capture selected. The menu disables the item for other kinds.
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
      // These two ask for a choice from the tree, so a pick opens them to show it (#2346).
      if (key === 'indicators' || key === 'keyword-hits') setExpandedKeys([key], true)
      if (key === 'summary') setQuery('')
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

  // A Manifest row's file, a Summary line's or a made file: land on the row under its own
  // node so the selection is visible whatever the tree was showing or the search was for.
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
      setQuery('')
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
  const selectIndicatorCategory = (category: string) => {
    selectNode(indicatorCategoryKey(category))
    setExpandedKeys(['indicators', indicatorCategoryKey(category)], true)
  }
  const indicatorPick = indicatorSelection(node)
  const openSummaryTarget = (target: SummaryTarget) => {
    if ('row' in target) showRow(target.row)
    else if ('settings' in target) {
      void navigate({ to: '/settings', search: { section: target.settings } })
    } else {
      if (target.node.startsWith('keyword:')) setExpandedKeys(['keyword-hits'], true)
      pickFromRail(target.node)
    }
  }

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
  const entryTarget = ({ index }: LedgerRow): string | null => {
    const line = snapshot?.entries.find((entry) => entry.index === index)
    const id = line ? targetExhibitId(line, rows) : null
    // The tab of a file lists the entries that name it, which lead nowhere else.
    return id !== selectedId && rows.some((row) => row.id === id) ? id : null
  }
  const nameOf = (id: string) => rows.find((row) => row.id === id)?.name
  const ledgerActions = {
    hasTarget: (row: LedgerRow) => entryTarget(row) !== null,
    onShowTarget: (row: LedgerRow) => {
      const targetId = entryTarget(row)
      if (targetId) showRow(targetId)
    },
    onCopyHash: (value: string, label: string) => void copyDigest(value, label)
  }

  // Without the inventory the Summary and the table would read as empty, and
  // without the captures they lose each Capture's persisted verify state, so
  // the screen waits for both and either failed read replaces it.
  if (isLoading || capturesLoading) {
    return (
      <div className="flex h-full items-center justify-center text-text-muted">Loading files…</div>
    )
  }
  if (inventoryFailed || capturesFailed) {
    return (
      <div className="flex h-full items-center justify-center">
        {inventoryFailed ? (
          <ReadFailed
            what="the files"
            error={inventoryError}
            onRetry={() => void refetchInventory()}
          />
        ) : (
          <ReadFailed
            what="the Captures"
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
                    onAnnotate: () => setAnnotatingId(annotatedImage.id)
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
        content: <StoredPdfRead key={selectedRow.id} caseId={caseId} id={selectedRow.id} />
      })
    }
    // A failed re-read keeps the earlier reading as data; it shows as failed, not as read.
    const lastReport =
      reportRow && toolReportRead && !toolReportFailed
        ? toolReportOutcome(toolReportRead, reportRow)
        : undefined
    // Nothing the earlier reading said shows while the file is read again.
    const toolReport = toolReportReading ? undefined : lastReport
    // Absent until the file is known to be a report, so an ordinary one shows no tab that goes.
    if (reportRow && (toolReportFailed || (lastReport && lastReport.place !== 'properties'))) {
      tabs.push({
        id: 'tool-report',
        label: 'Tool report',
        content: toolReportFailed ? (
          <ReadFailed
            what="the tool report"
            error={toolReportError}
            onRetry={() => void refetchToolReport()}
          />
        ) : (
          <ToolReportTab
            key={reportRow.id}
            outcome={toolReport?.place === 'properties' ? undefined : toolReport}
            captures={captures}
            capture={reportCapture}
            recorder={reportRecorder}
            onOpenCapture={openCapture}
          />
        )
      })
    }
    // A zero-byte sidecar is no text, not one empty line. The tab is there while the text is
    // read, so the details do not open on another tab and then move.
    if (selectedCapture && (textPending || extractedText)) {
      tabs.push({
        id: 'text',
        label: 'Text',
        content: extractedText ? (
          <ExtractedTextTab
            text={extractedText}
            highlight={
              highlightSelector
                ? { pattern: highlightSelector.pattern, isRegex: highlightSelector.isRegex }
                : undefined
            }
          />
        ) : null
      })
    }
    const offersReading =
      toolReport !== undefined && toolReportRead !== undefined && offersRecording(toolReportRead)
    tabs.push({
      id: 'properties',
      label: 'Details',
      content: (
        <>
          {selectedRow.entity !== 'derived-file' && selectedRow.kind === 'image' && (
            <StoredExifRead key={selectedRow.id} caseId={caseId} id={selectedRow.id} />
          )}
          <PropertiesTab
            key={`details-${selectedRow.id}`}
            row={selectedRow}
            rows={rows}
            context={context}
            capture={selectedCapture}
            toolReport={toolReport && propertiesLine(toolReport, offersReading)}
            recorder={offersReading ? reportRecorder : undefined}
            onCopy={(value, label) => void copyValue(value, label)}
            onCopyDigest={(value, label) => void copyDigest(value, label)}
            onSaveCopy={saveACopy}
            onShowRow={showRow}
          />
        </>
      )
    })
    if (selectedCapture && hasHeadersOrTls(selectedCapture)) {
      tabs.push({
        id: 'headers',
        label: 'Headers & TLS',
        content: <HeadersTlsTab key={selectedCapture.id} capture={selectedCapture} />
      })
    }
    if (selectedCapture?.format === 'mhtml' && selectedCapture.mhtmlPath) {
      tabs.push({
        id: 'parts',
        label: 'MHTML parts',
        content: (
          <MhtmlPartsRead
            key={selectedCapture.id}
            captureId={selectedCapture.id}
            anchored={selectedRow.rowType === 'anchored' && selectedRow.anchored}
          />
        )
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
        content: (
          <ManifestLedgerTab
            snapshot={snapshot}
            exhibit={{ id: selectedRow.id, contentHash: selectedRow.contentHash }}
            actions={ledgerActions}
            nameOf={nameOf}
            onShowAll={() => pickFromRail('manifest-ledger')}
          />
        )
      })
    }
  }

  const exhibitIds = rows.filter((row) => row.entity === 'exhibit').map((row) => row.id)
  // The Exhibits the table lists: the rows of the node that a typed search has left, so a row the
  // search hid is not verified unseen.
  const listedExhibitIds = tableRows.filter((row) => row.entity === 'exhibit').map((row) => row.id)
  const verifiesAll = node === 'summary' || node === 'integrity-exceptions'
  const addsFiles = node === 'summary' || node === 'data-sources' || node === 'staging'
  const hasStaged = rows.some((row) => row.rowType === 'staged')
  const noProblems = noProblemsText(counts, hasStaged)
  const manifestFailure = snapshotFailed
    ? { what: 'the Manifest', error: snapshotError, onRetry: () => void refetchSnapshot() }
    : null
  const addFiles = () =>
    upload.mutate(undefined, {
      onSuccess: (added) => {
        if (added.length > 0) pickFromRail('staging')
      }
    })

  const emptyMessage = (): string => {
    if (keywordSelectorId && keywordRead.isFetching) return 'Loading matches…'
    if (query.trim()) return 'No files match this search.'
    if (node === 'staging') return 'No uncommitted files.'
    if (node === 'integrity-exceptions') {
      // Without the Manifest, no sentence here may read as the whole answer.
      if (!snapshot) return snapshotFailed ? 'Incomplete without the Manifest.' : ''
      return [
        manifestLine && counts.matched > 0
          ? 'No other problem was found when last checked.'
          : (noProblems ?? 'No Exhibits in this Case.'),
        counts.matched > 0 && uncheckedText(counts)
      ]
        .filter(Boolean)
        .join(' ')
    }
    return 'No files here.'
  }

  const verifyButton = (label: string, exhibitIds: string[], testId: string) => (
    <Button
      variant="outline"
      size="sm"
      className="shrink-0 gap-1.5"
      disabled={progress !== null || exhibitIds.length === 0}
      title={VERIFY_TITLE}
      onClick={() => verifyIds(exhibitIds)}
      data-testid={testId}
    >
      <ShieldCheck size={12} strokeWidth={1.8} />
      {label}
    </Button>
  )

  function rowActions(row: InventoryRow) {
    if (row.entity === 'staged-file') {
      return (
        <>
          <Button
            variant="outline"
            size="sm"
            className="shrink-0"
            disabled={stagingActions.pending}
            title={COMMIT_TITLE}
            onClick={() => stagingActions.commit(row.id)}
            data-testid="details-commit"
          >
            Commit
          </Button>
          <Button
            variant="outline"
            size="sm"
            className="shrink-0"
            disabled={stagingActions.pending}
            onClick={() => stagingActions.discard(row.id)}
            data-testid="details-discard"
          >
            Discard…
          </Button>
        </>
      )
    }
    const parent = parentOf(row, rows)
    return (
      <>
        {selectedCapture && (
          <Button
            variant="outline"
            size="sm"
            className="shrink-0"
            onClick={() => openCapture(selectedCapture.id)}
            data-testid="open-in-captures"
          >
            Open in Captures
          </Button>
        )}
        {row.entity === 'derived-file'
          ? verifyButton(
              parent && !parent.unnumberedReason
                ? `Verify ${exhibitLabel(parent)}`
                : 'Verify Exhibit',
              [row.parentExhibitId],
              'row-verify'
            )
          : verifyButton('Verify', [row.id], 'row-verify')}
      </>
    )
  }

  return (
    <div className="flex h-full min-h-0" data-testid="data-explorer">
      <aside className="flex w-[276px] shrink-0 flex-col border-r border-border bg-surface">
        <div className="border-b border-border p-2.5">
          <div className="flex items-center gap-1.5 rounded border border-input bg-canvas px-2 py-[5px]">
            <Search size={13} className="shrink-0 text-text-muted" />
            <input
              type="text"
              aria-label="Search files by name, kind, Exhibit number or SHA-256"
              placeholder="Name, Exhibit number or SHA-256"
              value={query}
              onChange={({ target: { value } }) => {
                setQuery(value)
                if (value.trim() && !hasTable(node)) selectNode('data-sources')
              }}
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
            onSelectCategory={selectIndicatorCategory}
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
                {progress && (
                  <span className="text-xs text-text-muted" data-testid="verify-all-progress">
                    {progress.done} of {progress.total}
                  </span>
                )}
                {addsFiles && (
                  <Button
                    variant="outline"
                    size="sm"
                    className="gap-1.5"
                    disabled={upload.isPending}
                    onClick={addFiles}
                    data-testid="staging-upload"
                  >
                    <Plus size={12} strokeWidth={1.8} />
                    {upload.isPending ? 'Adding…' : 'Add files…'}
                  </Button>
                )}
                {verifiesAll
                  ? verifyButton(progress ? 'Verifying…' : 'Verify all', exhibitIds, 'verify-all')
                  : listedExhibitIds.length > 0 &&
                    verifyButton(
                      verifyCountLabel(listedExhibitIds.length),
                      listedExhibitIds,
                      'node-verify'
                    )}
              </div>
              {node === 'summary' ? (
                <SummaryView
                  problems={problemLines(rows, context, snapshot?.chain)}
                  // With nothing checked yet, the line under To do says it.
                  noProblems={
                    !snapshot
                      ? 'Loading…'
                      : counts.unchecked > 0 && counts.matched === 0
                        ? null
                        : [noProblems, uncheckedText({ ...counts, unchecked: 0 })]
                            .filter(Boolean)
                            .join(' ') || null
                  }
                  manifestFailure={manifestFailure}
                  toDo={toDoLines(rows, counts, unreviewedTotal)}
                  selectors={selectorLines(selectors, matchCounts)}
                  onOpen={openSummaryTarget}
                />
              ) : node === 'keyword-hits' ? (
                <p className="p-9 text-center text-xs text-text-muted">
                  {selectorsRead.data?.length === 0
                    ? 'No Selectors in this Case.'
                    : 'Choose a Selector on the left to see the Captures it matched.'}
                </p>
              ) : node === 'manifest-ledger' ? (
                snapshot ? (
                  <ManifestLedgerView snapshot={snapshot} actions={ledgerActions} nameOf={nameOf} />
                ) : manifestFailure ? (
                  <ReadFailed {...manifestFailure} />
                ) : (
                  <div className="p-9 text-center text-xs text-text-faint">
                    Loading the Manifest…
                  </div>
                )
              ) : keywordFailure ? (
                <ReadFailed {...keywordFailure} />
              ) : (
                <>
                  {node === 'staging' && hasStaged && (
                    <ListNote>
                      The Manifest has no record of these files. Commit a file to add it to the Case
                      as an Exhibit.
                    </ListNote>
                  )}
                  {node === 'integrity-exceptions' && manifestFailure && (
                    <ReadFailed
                      {...manifestFailure}
                      compact
                      className="border-b border-border px-3.5 py-2.5"
                    />
                  )}
                  {node === 'integrity-exceptions' && !snapshot && !manifestFailure && (
                    <ListNote>Loading the Manifest…</ListNote>
                  )}
                  {node === 'integrity-exceptions' && (manifestLine || counts.problems > 0) && (
                    <ListNote testId="problem-counts">
                      {manifestLine && (
                        <span
                          className={cn(
                            'block',
                            manifestLine.tone === 'danger' ? 'text-danger-fg' : 'text-warning-fg'
                          )}
                        >
                          {[manifestLine.text, manifestLine.detail].filter(Boolean).join('. ')}.
                        </span>
                      )}
                      {counts.problems > 0 && checkCountsText(counts)}
                    </ListNote>
                  )}
                  <ArtifactTable
                    rows={tableRows}
                    staging={node === 'staging'}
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
                    emptyMessage={emptyMessage()}
                  />
                </>
              )}
            </section>
            {shownRow && selectedRow && (
              <ArtifactTabs
                title={shownRow.name}
                subtitle={fileSubtitle(shownRow, rows)}
                notes={fileNotes(selectedRow, rows, context, selectedCapture)}
                tabs={tabs}
                actions={rowActions(selectedRow)}
                onClose={() => setSelectedId(null)}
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
