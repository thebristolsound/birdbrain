import { useState, useCallback, useRef, useEffect, useLayoutEffect, useMemo } from 'react'
import { AnimatePresence, motion } from 'motion/react'
import { useNavigate, useParams } from '@tanstack/react-router'
import { useQuery } from '@tanstack/react-query'
import { useAppStore, type CaptureViewerTab } from '@renderer/stores/appStore'
import type { Capture } from '@shared/types'
import { annotationsQueryOptions, useAnnotationsMutations } from '@renderer/lib/api/annotations'
import { capturesQueryOptions, captureContentQueryOptions } from '@renderer/lib/api/captures'
import {
  Archive,
  ChevronLeft,
  ChevronRight,
  ArrowLeft,
  FileCode,
  FileText,
  History,
  Info,
  Link as LinkIcon,
  ImageIcon,
  type LucideIcon
} from 'lucide-react'
import { MhtmlViewer } from '@renderer/components/captures/MhtmlViewer'
import { CaptureTextPanel } from '@renderer/components/captures/CaptureTextPanel'
import { LegacyHtmlViewer } from '@renderer/components/captures/LegacyHtmlViewer'
import { AnnotationEditor } from '@renderer/components/captures/annotation/AnnotationEditor'
import {
  useHiddenMembers,
  useLayersStore
} from '@renderer/components/captures/annotation/layersStore'
import { OWN_LAYER } from '@renderer/components/captures/annotation/memberLayers'
import { caseQueryOptions } from '@renderer/lib/api/cases'
import {
  ReadOnlyToast,
  TOAST_STEP,
  useReadOnlyToast
} from '@renderer/components/captures/annotation/ReadOnlyToast'
import {
  AnnotationBanner,
  failureDetails
} from '@renderer/components/captures/annotation/AnnotationBanner'
import { DeleteToast, useDeleteToast } from '@renderer/components/captures/annotation/DeleteToast'
import { copyValue } from '@renderer/components/data/copy'
import type { RedactionScope } from '@renderer/components/captures/annotation/redactionScope'
import { SaveStatusChip } from '@renderer/components/captures/annotation/SaveStatusChip'
import { useLayerAutosave } from '@renderer/components/captures/annotation/useLayerAutosave'
import type { SaveFailure } from '@renderer/components/captures/annotation/saveFailure'
import { Button } from '@renderer/components/ui'
import {
  AnnotateButton,
  AnnotatingHeader,
  AnnotationsEyeButton,
  TOOL_RAIL_WIDTH,
  CaptureViewerToolbar,
  ToolHint,
  hintBottom,
  isDrawingTool
} from '@renderer/components/captures/CaptureViewerToolbar'
import { CaptureDownloadMenu } from '@renderer/components/captures/CaptureDownloadMenu'
import { WaybackCompare } from '@renderer/components/captures/WaybackCompare'
import { LinksTab } from '@renderer/components/captures/LinksTab'
import { FieldHitCheck } from '@renderer/components/captures/FieldHitCheck'
import { useAnnotationEditor } from '@renderer/components/captures/annotation/useAnnotationEditor'
import { useZoomPan } from '@renderer/components/captures/annotation/useZoomPan'
import {
  setToolbarPosition,
  useToolbarPosition
} from '@renderer/components/captures/annotation/toolbarPosition'
import { ErrorBoundary } from '@renderer/components/ErrorBoundary'
import { CAPTURE_METHOD_LABELS } from '@renderer/components/captures/captureMethodLabel'
import { formatUtcTimestamp } from '@renderer/components/captures/waybackPanelModel'
import { useReduceMotion } from '@renderer/hooks/useReduceMotion'

// How long a zoom from the buttons or keys takes to settle.
const ZOOM_MS = 280

// Source is gone: Page *is* the MHTML, so the two tabs rendered the same
// artifact twice. The raw file is still one click away in the download menu.
const TABS: CaptureViewerTab[] = ['screenshot', 'page', 'text', 'links', 'wayback']

const TAB_LABELS: Record<CaptureViewerTab, string> = {
  screenshot: 'Screenshot',
  page: 'Page',
  text: 'Text',
  links: 'Links',
  wayback: 'Wayback'
}

// Stands in for the label below the toolbar's wide tier (#466). Each tab keeps
// its label as an aria-label, so the icon-only strip is named the same way the
// labelled one is.
const TAB_ICONS: Record<CaptureViewerTab, LucideIcon> = {
  screenshot: ImageIcon,
  page: FileCode,
  text: FileText,
  links: LinkIcon,
  wayback: History
}

export function CaptureViewer() {
  const { caseId } = useParams({ from: '/cases/$caseId/captures' })
  const selectedCaptureId = useAppStore((s) => s.selectedCaptureId)
  const selectCapture = useAppStore((s) => s.selectCapture)
  const { data: captures = [] } = useQuery(capturesQueryOptions(caseId))

  const activeTab = useAppStore((s) => s.activeViewerTab)
  const setActiveTab = useAppStore((s) => s.setActiveViewerTab)
  const viewerHit = useAppStore((s) => s.viewerHit)
  const viewerHitOpening = useAppStore((s) => s.viewerHitOpening)
  const captureTrail = useAppStore((s) => s.captureTrail)
  const goBackInTrail = useAppStore((s) => s.goBackInTrail)
  const annotating = useAppStore((s) => s.annotating)
  const setAnnotating = useAppStore((s) => s.setAnnotating)
  const reduce = useReduceMotion()
  const listed = captures.find((item) => item.id === selectedCaptureId) ?? null
  // A Capture another member deletes stays open while it is being annotated, so the editor can
  // say that its change was not saved, and by whom (#2535). Leaving annotating closes it.
  const [lastListed, setLastListed] = useState<Capture | null>(null)
  if (annotating && listed && listed !== lastListed) setLastListed(listed)
  const capture = listed ?? (annotating && lastListed?.id === selectedCaptureId ? lastListed : null)
  // The Capture whose annotations the Operator hid, while reading or annotating (#2543). Another
  // Capture opens with its own shown.
  const [hiddenOn, setHiddenOn] = useState<string | null>(null)
  const overlayVisible = hiddenOn === null || hiddenOn !== selectedCaptureId
  const setOverlayVisible = (next: boolean) => setHiddenOn(next ? null : selectedCaptureId)

  // Determine content type based on active tab and capture format. Wayback
  // reads archive.org rather than an artifact, so it fetches nothing here.
  const contentType =
    activeTab === 'screenshot'
      ? 'png'
      : activeTab === 'page'
        ? 'html'
        : activeTab === 'text'
          ? 'txt'
          : null

  // Only fetch content if we have a capture and a content type. Page is excluded
  // for both formats now (#906): each renders its artifact in a guest that loads it
  // by file URL, so pulling the bytes across IPC as a string would be for nothing.
  const shouldFetchContent = selectedCaptureId && contentType && activeTab !== 'page'

  const { data: content, isFetched: contentFetched } = useQuery({
    ...captureContentQueryOptions(selectedCaptureId || '', contentType || 'html'),
    enabled: !!shouldFetchContent
  })

  // A Capture with no screenshot has nothing to annotate, so moving to one ends annotating.
  const nothingToAnnotate = activeTab === 'screenshot' && contentFetched && !content
  useEffect(() => {
    if (annotating && nothingToAnnotate) setAnnotating(false)
  }, [annotating, nothingToAnnotate, setAnnotating])
  // The header gives way to the annotation controls only once the screenshot is there to edit.
  const editing = annotating && activeTab === 'screenshot' && !!content
  // The viewer's header fades back in after annotating, not on every first open.
  const [hasEdited, setHasEdited] = useState(false)
  if (editing && !hasEdited) setHasEdited(true)

  // Navigation walks the list as displayed: its narrowings and its sort. With
  // no list mounted (collapsed to the rail) nothing is narrowed on screen, so
  // the whole case is the list.
  const displayedCaptureIds = useAppStore((s) => s.displayedCaptureIds)
  const pagerIds = useMemo(
    () => displayedCaptureIds ?? captures.map((c) => c.id),
    [displayedCaptureIds, captures]
  )
  const currentIndex = selectedCaptureId ? pagerIds.indexOf(selectedCaptureId) : -1
  const goPrev = useCallback(() => {
    if (currentIndex > 0) selectCapture(pagerIds[currentIndex - 1])
  }, [currentIndex, pagerIds, selectCapture])
  const goNext = useCallback(() => {
    if (currentIndex < pagerIds.length - 1) selectCapture(pagerIds[currentIndex + 1])
  }, [currentIndex, pagerIds, selectCapture])

  // Keyboard navigation. While annotating the arrow keys move annotations instead.
  useEffect(() => {
    const handler = (e: KeyboardEvent) => {
      if (e.defaultPrevented || editing) return
      const target = e.target as HTMLElement | null
      const tag = target?.tagName
      if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || target?.isContentEditable)
        return
      if (e.key === 'ArrowLeft') goPrev()
      if (e.key === 'ArrowRight') goNext()
    }
    window.addEventListener('keydown', handler)
    return () => window.removeEventListener('keydown', handler)
  }, [goPrev, goNext, editing])

  if (!selectedCaptureId || !capture || capture.caseId !== caseId) {
    if (captures.length === 0) return <main className="flex-1 bg-canvas" />
    return (
      <main className="flex flex-1 items-center justify-center bg-canvas text-text-muted">
        Select a capture to view
      </main>
    )
  }

  // The search hit opened on this Capture, if any (docs/plans/2026-10-09-case-retrieval-
  // first-slice.md, D7).
  const hit = viewerHit?.exhibitId === capture.id ? viewerHit : null
  // The exact check sits in the tab the hit opened, whatever that tab can show of it.
  const checkedHit =
    hit && activeTab === (hit.locator.source === 'text' ? 'text' : 'links') ? hit : null

  let hostname: string
  try {
    hostname = new URL(capture.url).hostname
  } catch {
    hostname = capture.url
  }

  const supersededOriginal = capture.supersedesCaptureId
    ? captures.find((c) => c.id === capture.supersedesCaptureId)
    : undefined
  const recaptureOf = captures.find((c) => c.supersedesCaptureId === capture.id)
  // Lenient like the recapture links above it: the source may have been
  // deleted, and the duplicate stays legible as a duplicate either way — the
  // badge comes from its own method, not from finding the row.
  const duplicateOf = capture.duplicateOfCaptureId
    ? captures.find((c) => c.id === capture.duplicateOfCaptureId)
    : undefined
  // A link Capture's source (ADR-0040), shown only while the Case still holds it.
  const linkedFrom = capture.linkedFromCaptureId
    ? captures.find((c) => c.id === capture.linkedFromCaptureId)
    : undefined
  // Back names the Capture it returns to, which skips any deleted since it was pushed.
  const liveIds = new Set(captures.map(({ id }) => id))
  const backId = captureTrail.filter((id) => liveIds.has(id)).at(-1)
  const backTo = backId ? captures.find(({ id }) => id === backId) : undefined
  const hasTrailLink = Boolean(
    backTo || duplicateOf || linkedFrom || supersededOriginal || recaptureOf
  )

  return (
    <main className="@container/viewer flex flex-1 flex-col overflow-hidden bg-canvas">
      {/* Merged viewer toolbar: breadcrumb + view switcher.

          Sized against the pane rather than the window (#466): the pane is what
          runs out of room, so a viewport breakpoint would still clip the
          controls whenever the details panel is docked. Below 36rem the tab
          labels give way to their icons; the Download label waits for 48rem,
          where the title has room beside it. The method badge comes back at
          42rem: on the Wayback tab the details panel that also carries the
          method is hidden, and at the default 1200px window that layout leaves
          the viewer 716px, so a 48rem tier would leave a background or
          duplicate capture reading as an ordinary one exactly where the
          operator has no other marker to check. The title is the only item
          here that flexes and the download error hangs below the trigger
          rather than sitting in the row, so from 340px up the tab strip, the
          download trigger and the pager all stay on screen. */}
      {!editing && (
        <motion.div
          initial={reduce || !hasEdited ? false : { opacity: 0 }}
          animate={{ opacity: 1 }}
          transition={reduce ? { duration: 0 } : { duration: 0.22 }}
          className="flex h-11 items-center gap-1.5 border-b border-border px-3 @xl/viewer:gap-2.5"
        >
          <Button
            variant="ghost"
            size="icon-sm"
            className="shrink-0"
            onClick={() => useAppStore.getState().setSelectedCaptureId(null)}
            title="Back"
          >
            <ArrowLeft className="h-3.5 w-3.5" />
          </Button>
          {/* The title shortens to about eight characters and then hides, never to one letter
            (design review of 2026-11-04); the links beside it give way first. */}
          <div className="@container/title flex min-w-0 flex-1 items-center gap-2">
            <span
              data-testid="capture-viewer-title"
              className="hidden min-w-16 truncate text-sm font-medium text-text-primary @min-[4rem]/title:block"
            >
              {capture.title || hostname}
            </span>
            {CAPTURE_METHOD_LABELS[capture.method] && (
              <span
                data-testid="method-badge"
                className="hidden shrink-0 rounded-lg bg-surface px-2 py-0.5 text-[11px] text-text-muted @2xl/viewer:inline-block"
              >
                {CAPTURE_METHOD_LABELS[capture.method]}
              </span>
            )}
            {backTo && (
              <button
                data-testid="capture-trail-back"
                className="min-w-0 truncate text-xs text-accent underline underline-offset-2"
                onClick={() => goBackInTrail(liveIds)}
              >
                ← Back to {backTo.title || backTo.url}
              </button>
            )}
            {duplicateOf && (
              <button
                data-testid="duplicate-link-source"
                className="min-w-0 truncate text-xs text-accent underline underline-offset-2"
                onClick={() => useAppStore.getState().setSelectedCaptureId(duplicateOf.id)}
              >
                ← Duplicate of {formatUtcTimestamp(duplicateOf.timestamp)}
              </button>
            )}
            {linkedFrom && (
              <button
                data-testid="linked-from-source"
                className="min-w-0 truncate text-xs text-accent underline underline-offset-2"
                onClick={() => useAppStore.getState().setSelectedCaptureId(linkedFrom.id)}
              >
                ← From a link in {linkedFrom.title || linkedFrom.url}
              </button>
            )}
            {supersededOriginal && (
              <button
                data-testid="supersedes-link-original"
                className="min-w-0 truncate text-xs text-accent underline underline-offset-2"
                onClick={() => useAppStore.getState().setSelectedCaptureId(supersededOriginal.id)}
              >
                ← Recapture of {formatUtcTimestamp(supersededOriginal.timestamp)}
              </button>
            )}
            {recaptureOf && (
              <button
                data-testid="supersedes-link-recapture"
                className="min-w-0 truncate text-xs text-accent underline underline-offset-2"
                onClick={() => useAppStore.getState().setSelectedCaptureId(recaptureOf.id)}
              >
                Recaptured {formatUtcTimestamp(recaptureOf.timestamp)} →
              </button>
            )}
          </div>
          <div
            role="tablist"
            data-tour="viewertabs"
            className="flex shrink-0 items-center gap-0.5 rounded-lg border border-border bg-surface p-0.5"
          >
            {TABS.map((tab) => {
              const isActive = activeTab === tab
              const Icon = TAB_ICONS[tab]
              return (
                <button
                  key={tab}
                  role="tab"
                  aria-label={TAB_LABELS[tab]}
                  title={TAB_LABELS[tab]}
                  aria-selected={isActive}
                  tabIndex={isActive ? 0 : -1}
                  onClick={() => setActiveTab(tab)}
                  onKeyDown={(e) => {
                    const currentIndex = TABS.indexOf(tab)
                    let nextIndex = currentIndex
                    if (e.key === 'ArrowLeft') {
                      e.stopPropagation()
                      nextIndex = currentIndex > 0 ? currentIndex - 1 : TABS.length - 1
                    } else if (e.key === 'ArrowRight') {
                      e.stopPropagation()
                      nextIndex = currentIndex < TABS.length - 1 ? currentIndex + 1 : 0
                    } else if (e.key === 'Home') {
                      e.stopPropagation()
                      nextIndex = 0
                    } else if (e.key === 'End') {
                      e.stopPropagation()
                      nextIndex = TABS.length - 1
                    } else {
                      return
                    }
                    const nextTab = TABS[nextIndex]
                    setActiveTab(nextTab)
                    // React clears currentTarget once the handler returns, so read it here
                    const tablist = e.currentTarget.parentElement
                    // Focus the new button after state update
                    requestAnimationFrame(() => {
                      const buttons = tablist?.querySelectorAll<HTMLButtonElement>('[role="tab"]')
                      buttons?.[nextIndex]?.focus()
                    })
                  }}
                  className={`flex items-center rounded-md px-1.5 py-1 text-[11px] transition-colors @xl/viewer:px-2.5 ${
                    isActive
                      ? 'bg-card font-semibold text-text-primary shadow-sm'
                      : 'font-medium text-text-muted hover:text-text-secondary'
                  }`}
                >
                  <Icon aria-hidden className="h-3.5 w-3.5 @xl/viewer:hidden" />
                  <span className="hidden @xl/viewer:inline">{TAB_LABELS[tab]}</span>
                </button>
              )
            })}
          </div>
          {/* Only the Screenshot tab has annotations to hide. Beside a trail link the eye waits
            for 28rem while the annotations show, so at the default window the link keeps the room
            it had before (#2543); Shift+A still hides them, and once hidden the eye is there. */}
          {activeTab === 'screenshot' && (
            <div
              className={
                overlayVisible && hasTrailLink ? 'hidden shrink-0 @md/viewer:flex' : 'flex shrink-0'
              }
            >
              <AnnotationsEyeButton
                visible={overlayVisible}
                disabled={!content}
                onToggle={() => setOverlayVisible(!overlayVisible)}
              />
            </div>
          )}
          <AnnotateButton
            disabled={activeTab !== 'screenshot' || !content}
            onClick={() => setAnnotating(true)}
          />
          <CaptureDownloadMenu capture={capture} />
          <Button
            variant="ghost"
            size="icon-sm"
            className="shrink-0"
            onClick={goPrev}
            disabled={currentIndex <= 0}
            title="Previous capture (←)"
          >
            <ChevronLeft className="h-3.5 w-3.5" />
          </Button>
          <span data-testid="capture-pager-count" className="shrink-0 text-[11px] text-text-faint">
            {currentIndex + 1} / {pagerIds.length}
          </span>
          <Button
            variant="ghost"
            size="icon-sm"
            className="shrink-0"
            onClick={goNext}
            disabled={currentIndex >= pagerIds.length - 1}
            title="Next capture (→)"
          >
            <ChevronRight className="h-3.5 w-3.5" />
          </Button>
        </motion.div>
      )}

      {/* Keyed by the opening, so an answer never outlives the opening it answers. */}
      {checkedHit && <FieldHitCheck key={viewerHitOpening} hit={checkedHit} />}

      {/* Content area — keep existing content branches except analysis */}
      <div className="flex-1 overflow-hidden min-h-0">
        <ErrorBoundary source="captureViewer">
          {activeTab === 'screenshot' &&
            (content ? (
              <ScreenshotTabPanel
                key={capture.id}
                captureId={capture.id}
                caseId={capture.caseId}
                imageUrl={`data:image/png;base64,${content}`}
                title={capture.title || hostname}
                annotating={annotating}
                gone={listed === null}
                onStartAnnotating={() => setAnnotating(true)}
                onStopAnnotating={() => setAnnotating(false)}
                overlayVisible={overlayVisible}
                setOverlayVisible={setOverlayVisible}
              />
            ) : (
              <div className="flex flex-col items-center justify-center gap-1 p-8 text-center">
                <p className="text-sm text-text-muted">No screenshot available</p>
                <p className="text-xs text-text-faint">
                  Screenshot may not have been captured or exceeded the size limit.
                </p>
              </div>
            ))}
          {activeTab === 'page' ? (
            <div className="flex h-full w-full flex-col overflow-hidden">
              <ArchivedCopyBanner timestamp={capture.timestamp} />
              <div className="relative min-h-0 flex-1 overflow-hidden">
                {capture.format === 'mhtml' ? (
                  <MhtmlViewer captureId={capture.id} caseId={capture.caseId} linkClicks />
                ) : (
                  <LegacyHtmlViewer captureId={capture.id} />
                )}
                <ScreenshotOnlyNote onOpen={() => setActiveTab('screenshot')} />
              </div>
            </div>
          ) : null}
          {activeTab === 'links' && (
            <LinksTab
              key={capture.id}
              capture={capture}
              hit={hit?.locator.source === 'html-part' ? hit : undefined}
            />
          )}
          {activeTab === 'wayback' && <WaybackCompare capture={capture} />}
          {activeTab === 'text' &&
            (content ? (
              <CaptureTextPanel
                key={capture.id}
                caseId={caseId}
                captureId={capture.id}
                heading={capture.title || hostname}
                content={content}
                highlight={
                  hit?.locator.source === 'text'
                    ? {
                        start: hit.locator.startOffset,
                        end: hit.locator.endOffset,
                        preview: hit.preview
                      }
                    : undefined
                }
              />
            ) : (
              <div className="p-4 text-text-muted">No text content available</div>
            ))}
        </ErrorBoundary>
      </div>
    </main>
  )
}

/**
 * Says that the Page tab is a stored copy, and when it was taken (#704).
 *
 * The two claims are the two the tab cannot make for itself: the guest below
 * renders like a browser, so nothing on screen distinguishes an archived page
 * from a live one. Both hold for every format, which is why the copy does not
 * vary — a pre-v11 capture has no page.mhtml and the banner must not name one.
 *
 * Deliberately no more than that. Integrity is the details panel's to state and
 * the viewer's security posture is the viewer's, so neither can drift out of
 * step with this bar by being restated here.
 */
function ArchivedCopyBanner({ timestamp }: { timestamp: string }) {
  return (
    <div
      data-testid="archived-copy-banner"
      className="flex shrink-0 items-center gap-2.5 border-b border-border bg-surface px-3.5 py-1.5"
    >
      <span className="flex shrink-0 items-center gap-1.5 rounded-full border border-warning-line bg-warning-surface px-2.5 py-0.5 text-[10px] font-bold uppercase tracking-wide text-warning-fg">
        <Archive className="h-2.5 w-2.5" strokeWidth={2.4} />
        Archived copy
      </span>
      <span className="min-w-0 flex-1 truncate text-xs text-text-muted">
        Captured {formatUtcTimestamp(timestamp)}
      </span>
    </div>
  )
}

/**
 * Says where annotations live: the Page view shows the archived page, which takes none.
 */
function ScreenshotOnlyNote({ onOpen }: { onOpen: () => void }) {
  return (
    <div className="pointer-events-none absolute inset-x-0 bottom-4 z-10 flex justify-center px-3">
      <div
        data-testid="page-view-annotations-note"
        className="pointer-events-auto flex items-center gap-2.5 rounded-full border border-border-strong bg-elevated py-1 pr-1 pl-3 text-xs text-text-secondary shadow-[var(--shadow-menu)]"
      >
        <Info aria-hidden className="h-3.5 w-3.5 shrink-0 text-text-muted" />
        <span>Annotations are drawn on the Screenshot view.</span>
        <button
          type="button"
          onClick={onOpen}
          className="h-6 shrink-0 rounded-full bg-accent-subtle px-2.5 text-xs font-medium text-accent hover:bg-accent/20"
        >
          Open Screenshot
        </button>
      </div>
    </div>
  )
}

interface ScreenshotTabPanelProps {
  // The Capture whose screenshot this is, or an image Exhibit (#2552): its id names the layer.
  captureId: string
  // The Case a pin's note is saved in (#2540), whose members Layers can switch off (#2547).
  caseId: string
  // False on an image Exhibit, which has no Layers tab to switch anyone back on, so the switches
  // do not reach it.
  layers?: boolean
  imageUrl: string
  title: string
  annotating: boolean
  // The Capture has left its Case's list while it is annotated: another member deleted it.
  gone: boolean
  onStartAnnotating: () => void
  onStopAnnotating: () => void
  overlayVisible: boolean
  setOverlayVisible: (next: boolean) => void
  // Which export hides what a Redaction covers: on an image Exhibit, a Working Copy (#1195). The
  // report does not print one yet, so there the Preview report switch is left out too (#2552).
  redactionScope?: RedactionScope
  // The header's Back while annotating closes the Capture. On an image Exhibit it leaves the
  // editor as Done does, and waits as Done does while a save has failed (#2552).
  backLeaves?: boolean
  // Placed at Fit, in the middle, once its size and the box's are known, as an image Exhibit
  // is (#2552). A Capture's screenshot stays where it first showed, at the top left.
  placeAtFit?: boolean
}

const closeCapture = () => useAppStore.getState().setSelectedCaptureId(null)

/** A Capture's screenshot, or an image Exhibit's picture, with its annotations and their editor. */
export function ScreenshotTabPanel({
  captureId,
  caseId,
  imageUrl,
  title,
  annotating,
  gone,
  onStartAnnotating,
  onStopAnnotating,
  overlayVisible,
  setOverlayVisible,
  layers = true,
  redactionScope = 'report',
  backLeaves = false,
  placeAtFit = false
}: ScreenshotTabPanelProps) {
  const navigate = useNavigate()
  const containerRef = useRef<HTMLDivElement | null>(null)
  const [dims, setDims] = useState<{ w: number; h: number } | null>(null)
  const [container, setContainer] = useState<{ w: number; h: number }>({ w: 0, h: 0 })
  const [styleOpen, setStyleOpen] = useState(false)
  const [previewOn, setPreviewOn] = useState(false)
  // Only while annotating, so annotating again starts outside the preview.
  const previewing = annotating && previewOn
  // Counts the presses of a drawing tool while annotations are hidden; each nudges the eye.
  const [eyeNudges, setEyeNudges] = useState(0)
  const nudgeEye = () => setEyeNudges((n) => n + 1)
  const toolbarPosition = useToolbarPosition()
  const docked = annotating && toolbarPosition === 'rail'
  // Set once the Operator moves the tools, so the bar then rises a short way, not from the edge.
  const [movedTools, setMovedTools] = useState(false)
  const [barHeight, setBarHeight] = useState<number>()
  const reduce = useReduceMotion()
  const zoomMs = reduce ? 0 : ZOOM_MS

  useEffect(() => {
    const img = new window.Image()
    img.onload = () => setDims({ w: img.naturalWidth, h: img.naturalHeight })
    img.src = imageUrl
  }, [imageUrl])

  useEffect(() => {
    if (!containerRef.current) return
    const el = containerRef.current
    const ro = new ResizeObserver(() => {
      setContainer({ w: el.clientWidth, h: el.clientHeight })
    })
    ro.observe(el)
    setContainer({ w: el.clientWidth, h: el.clientHeight })
    return () => ro.disconnect()
  }, [])

  const { deletePin, restorePin } = useAnnotationsMutations(captureId)
  // The editor takes no change until the stored layer is here (#2562): a save replaces it. Only
  // whether it is here matters to this panel, so a save's cache writes do not render it again.
  const layer = useQuery({ ...annotationsQueryOptions(captureId), select: isHere })
  const loaded = layer.data !== undefined
  const editor = useAnnotationEditor({
    initialShapes: [],
    onPinRemoved: deletePin.mutate,
    onPinRestored: restorePin.mutate
  })
  const zoomPan = useZoomPan({
    imageWidth: dims?.w ?? 0,
    imageHeight: dims?.h ?? 0,
    containerWidth: container.w,
    containerHeight: container.h
  })
  const autosave = useLayerAutosave({
    captureId,
    editor,
    imageWidth: dims?.w ?? 0,
    imageHeight: dims?.h ?? 0,
    loaded
  })
  // Done and Esc wait while a save has failed, until the work is safe (#2535).
  const saveFailed = autosave.status.status === 'failed' ? autosave.status.failure : null

  // A deleted Capture stays open only while a change to it is not stored, so the save's refusal
  // can say who deleted it. With nothing to store it closes, as it does when not annotated.
  const unsaved = autosave.status.status === 'saving' || saveFailed !== null
  useEffect(() => {
    if (gone && !unsaved) onStopAnnotating()
  }, [gone, unsaved, onStopAnnotating])

  // The drawing tools are disabled while annotations are hidden, so hiding them puts a drawing
  // tool down.
  // Hiding lets go of a shape half drawn and of the selection, so nothing hidden is drawn,
  // restyled or removed (#2565).
  const requestOverlayVisible = (next: boolean) => {
    if (!next) {
      if (isDrawingTool(editor.tool)) editor.setTool('select')
      editor.cancelDraft()
      editor.select(null)
    }
    setOverlayVisible(next)
  }

  // The Layers tab is there only in a Shared Case (#2547). Its first row can switch this Operator's
  // own annotations off, and then, as behind the eye, nothing of theirs can be drawn or changed.
  const { data: caseRecord } = useQuery({ ...caseQueryOptions(caseId), enabled: layers })
  const hasLayers = layers && !!caseRecord?.sharedAt
  const ownHidden = useHiddenMembers(caseId).includes(OWN_LAYER) && hasLayers
  const canEdit = overlayVisible && !ownHidden && !previewing
  useEffect(() => {
    if (!ownHidden) return
    if (isDrawingTool(editor.tool)) editor.setTool('select')
    editor.cancelDraft()
    editor.select(null)
    // Only the switch acts; the editor it reads is the one current then.
  }, [ownHidden])

  // Lets go of what editing holds: the color panel, the selection and the shape half drawn.
  const putEditingDown = () => {
    setStyleOpen(false)
    editor.cancelDraft()
    editor.select(null)
  }

  // The preview draws every annotation, hidden ones too, and edits none, so it also puts any
  // drawing tool down.
  const requestPreview = (next: boolean) => {
    if (next) {
      putEditingDown()
      setOverlayVisible(true)
      if (isDrawingTool(editor.tool)) editor.setTool('select')
    }
    setPreviewOn(next)
  }

  const closeMenu = () => {
    if (!styleOpen) return false
    setStyleOpen(false)
    return true
  }

  // Reading starts with no tool, nothing selected and no shape half drawn. Hidden annotations stay
  // hidden: reading has its own eye button and Shift+A.
  const leave = () => {
    if (saveFailed) return
    putEditingDown()
    setMovedTools(false)
    setPreviewOn(false)
    editor.setTool('select')
    onStopAnnotating()
  }

  // A view at Fit stays fitted, and so centered, while the rail takes or gives back its width: on
  // docking and undocking, and on starting or leaving annotating with the tools docked (#2531). A
  // view the Operator zoomed or panned stays where it is.
  const refitRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const { fit: fitNow } = zoomPan
  useEffect(() => {
    if (refitRef.current) fitNow(0)
  }, [fitNow])
  useEffect(() => () => clearTimeout(refitRef.current ?? undefined), [])
  const placed = useRef(false)
  useLayoutEffect(() => {
    if (!placeAtFit || placed.current || !dims || container.w === 0) return
    placed.current = true
    fitNow(0)
  }, [placeAtFit, dims, container.w, fitNow])
  const fitX = Math.max(0, (container.w - (dims?.w ?? 0) * zoomPan.fitScale) / 2)
  const fitY = Math.max(0, (container.h - (dims?.h ?? 0) * zoomPan.fitScale) / 2)
  const atFit =
    zoomPan.userScale === 1 &&
    Math.abs(zoomPan.panX - fitX) < 0.5 &&
    Math.abs(zoomPan.panY - fitY) < 0.5
  const dockedBefore = useRef(docked)
  // Runs before the box takes its new width, so `atFit` still reads the view as it was.
  useLayoutEffect(() => {
    if (dockedBefore.current === docked) return
    dockedBefore.current = docked
    clearTimeout(refitRef.current ?? undefined)
    // Outlasts the 280 ms the image box takes to change its width.
    refitRef.current = atFit ? setTimeout(() => (refitRef.current = null), 400) : null
  }, [docked, atFit])

  const toggleToolbarPosition = () => {
    setStyleOpen(false)
    setMovedTools(true)
    setToolbarPosition(toolbarPosition === 'rail' ? 'bar' : 'rail')
  }

  // The preview undoes nothing, so it ends the toast's offer as leaving annotating does.
  const deleteToast = useDeleteToast(editor, annotating && !previewing)
  // Its Undo would bring back a shape the Operator cannot see, so it waits while hidden (#2565).
  const deleteOffer = overlayVisible && !ownHidden ? deleteToast.deletion : null
  // A try at changing another member's annotation (#2546). It stands above the delete toast when
  // both show.
  const readOnlyToast = useReadOnlyToast(annotating && !previewing && overlayVisible)
  const openLayers = () => {
    readOnlyToast.dismiss()
    useLayersStore.getState().openLayers()
  }
  // A dimmed tool points at what hid the annotations: the eye, or the switch in Layers.
  const pointAtHidden = () => {
    if (overlayVisible && ownHidden) openLayers()
    else nudgeEye()
  }

  const openInNotes = (rowKey: string) => {
    useAppStore.getState().setSelectedNoteId(rowKey)
    void navigate({ to: '/cases/$caseId/notes', params: { caseId } })
  }

  const zoomBy = (delta: number) => zoomPan.zoomStep(delta, zoomMs)
  const fit = () => zoomPan.fit(zoomMs)
  const oneToOne = () => zoomPan.actualSize(zoomMs)

  const toolbarProps = {
    onTogglePosition: toggleToolbarPosition,
    tool: editor.tool,
    setTool: editor.setTool,
    color: editor.color,
    setColor: editor.setColor,
    offersColor: editor.offersColor,
    strokeWidth: editor.strokeWidth,
    setStrokeWidth: editor.setStrokeWidth,
    showStroke: editor.showStroke,
    size: editor.size,
    setSize: editor.setSize,
    overlayVisible,
    ownHidden,
    setOverlayVisible: requestOverlayVisible,
    previewing,
    eyeNudges,
    onDimmedTool: pointAtHidden,
    styleOpen,
    setStyleOpen,
    redactionScope,
    disabled: !loaded
  }

  return (
    <div className="flex h-full w-full flex-col">
      {annotating && (
        <AnnotatingHeader
          title={title}
          onBack={backLeaves ? leave : closeCapture}
          backWaiting={backLeaves && saveFailed !== null}
          // Nothing hidden changes where the Operator cannot see it (#2565), and the preview changes
          // nothing stored.
          canUndo={canEdit && editor.canUndo}
          canRedo={canEdit && editor.canRedo}
          onUndo={editor.undo}
          onRedo={editor.redo}
          canDelete={canEdit && editor.selectedIds.length > 0}
          onDelete={() => {
            if (canEdit) editor.removeSelected()
          }}
          previewing={previewing}
          onPreviewChange={redactionScope === 'report' ? requestPreview : undefined}
          canPreview={loaded}
          scale={zoomPan.scale}
          zoomIn={() => zoomBy(1.25)}
          zoomOut={() => zoomBy(0.8)}
          fit={fit}
          onDone={leave}
          saveStatus={<SaveStatusChip status={autosave.status} onRetry={autosave.retry} />}
          waiting={saveFailed !== null}
        />
      )}
      {/* Docked, the rail takes the left of this box and the image is laid out beside it. */}
      <div
        className={`relative flex-1 min-h-0 p-3 ${reduce ? '' : 'transition-[padding] duration-[280ms] ease-out'}`}
        style={docked ? { paddingLeft: TOOL_RAIL_WIDTH + 12 } : undefined}
      >
        <AnimatePresence initial={false}>
          {docked && <CaptureViewerToolbar key="rail" position="rail" {...toolbarProps} />}
        </AnimatePresence>
        <div className="h-full w-full overflow-hidden rounded-md border border-border bg-canvas">
          <div ref={containerRef} className="relative h-full w-full">
            {saveFailed && (
              <SaveFailedBanner
                failure={saveFailed}
                captureId={captureId}
                onRetry={autosave.retry}
                onLeave={onStopAnnotating}
              />
            )}
            {!loaded && layer.isError && (
              <AnnotationBanner
                title="Annotations not loaded."
                body="The stored ones are unchanged. Retry to see and edit them."
                actions={[
                  {
                    label: 'Retry now',
                    onClick: () => void layer.refetch(),
                    disabled: layer.isFetching
                  },
                  copyDetails('Annotations not loaded', captureId, layer.error)
                ]}
              />
            )}
            {dims && container.w > 0 && (
              <AnnotationEditor
                key={captureId}
                captureId={captureId}
                caseId={caseId}
                ownVisible={!ownHidden}
                imageUrl={imageUrl}
                imageWidth={dims.w}
                imageHeight={dims.h}
                containerWidth={container.w}
                containerHeight={container.h}
                editor={editor}
                zoomPan={zoomPan}
                overlayVisible={overlayVisible}
                toggleOverlay={() => requestOverlayVisible(!overlayVisible)}
                nudgeHidden={pointAtHidden}
                annotating={annotating}
                previewing={previewing}
                onStartAnnotating={onStartAnnotating}
                onStopAnnotating={leave}
                closeMenu={closeMenu}
                zoomBy={zoomBy}
                fit={fit}
                oneToOne={oneToOne}
                redactionScope={redactionScope}
                reveal={(x, y) => zoomPan.reveal(x, y, zoomMs)}
                onReadOnly={readOnlyToast.show}
                endPreview={() => setPreviewOn(false)}
                onOpenInNotes={openInNotes}
              />
            )}
            {/* Leaving plays the bar's rise backwards before it goes. */}
            <AnimatePresence>
              {annotating && loaded && !previewing && (
                <ToolHint
                  key="hint"
                  tool={editor.tool}
                  overlayVisible={overlayVisible}
                  ownHidden={ownHidden}
                  drawing={
                    (editor.draft !== null && editor.draft.kind !== 'label') ||
                    deleteOffer !== null ||
                    readOnlyToast.shown !== null
                  }
                  labelHint={
                    editor.draft?.kind === 'label'
                      ? editor.draft.text
                        ? 'Enter to finish · Esc cancels'
                        : 'Enter to finish. Shift+Enter for a new line.'
                      : editor.tool === 'select' &&
                          editor.shapes.some(
                            (s) => s.id === editor.selectedId && s.kind === 'label'
                          )
                        ? 'Double-click to edit the text'
                        : undefined
                  }
                  selectedCount={editor.selectedIds.length}
                  redactionScope={redactionScope}
                  docked={docked}
                  barHeight={barHeight}
                />
              )}
              {readOnlyToast.shown && (
                <ReadOnlyToast
                  key={`read-only-${readOnlyToast.shown.seq}`}
                  name={readOnlyToast.shown.name}
                  // Above a delete's Undo, which stays in reach.
                  bottom={hintBottom(docked, barHeight) + (deleteOffer ? TOAST_STEP : 0)}
                  onOpenLayers={hasLayers ? openLayers : undefined}
                />
              )}
              {deleteOffer && (
                <DeleteToast
                  key={`delete-${deleteOffer.step}`}
                  deletion={deleteOffer}
                  onUndo={deleteToast.undo}
                  bottom={hintBottom(docked, barHeight)}
                />
              )}
              {annotating && !docked && (
                <CaptureViewerToolbar
                  key="bar"
                  position="bar"
                  fromRail={movedTools}
                  onBarHeight={setBarHeight}
                  {...toolbarProps}
                />
              )}
            </AnimatePresence>
          </div>
        </div>
      </div>
    </div>
  )
}

const isHere = (): true => true

function copyDetails(what: string, captureId: string, error: unknown) {
  return {
    label: 'Copy details',
    onClick: () => void copyValue(failureDetails(what, captureId, error), 'details')
  }
}

/** A failed save's reason and what to do, in the position of a failed load (#2535). */
function SaveFailedBanner({
  failure,
  captureId,
  onRetry,
  onLeave
}: {
  failure: SaveFailure
  captureId: string
  onRetry: () => void
  onLeave: () => void
}) {
  if (failure.kind === 'capture-deleted') {
    return <DeletedCaptureBanner failure={failure} onLeave={onLeave} />
  }
  const copy = copyDetails('Annotations not saved', captureId, failure.error)
  return (
    <AnnotationBanner
      title={failure.title}
      body={failure.body}
      actions={[
        { label: 'Retry now', onClick: onRetry },
        // A full disk needs space, not details.
        ...(failure.kind === 'disk-full' ? [] : [copy])
      ]}
    />
  )
}

// Its own component, so only a deleted Capture's banner reaches for the router.
function DeletedCaptureBanner({ failure, onLeave }: { failure: SaveFailure; onLeave: () => void }) {
  const navigate = useNavigate()
  const { caseId } = useParams({ from: '/cases/$caseId/captures' })
  return (
    <AnnotationBanner
      title={failure.title}
      body={failure.body}
      actions={[
        {
          label: 'Open Notes',
          onClick: () => {
            onLeave()
            void navigate({ to: '/cases/$caseId/notes', params: { caseId } })
          }
        }
      ]}
    />
  )
}
