import { useEffect, useRef } from 'react'
import { WAYBACK_PARTITION, WAYBACK_REPLAY_PREFIX } from '@shared/constants'

/** How many of the guest's requests the main process refused, and whether it is still loading. */
export interface BlockedRequests {
  snapshotUrl: string
  count: number
  loading: boolean
}

/** The archived page the guest has moved to, or null while it is on the selected snapshot's. */
export interface MovedPage {
  snapshotUrl: string
  url: string | null
}

const withoutFragment = (url: string): string => url.split('#', 1)[0]

// What Electron 45's <webview> throws from `getWebContentsId` before the element has its guest.
const GUEST_NOT_ATTACHED =
  'The WebView must be attached to the DOM and the dom-ready event emitted before this method can be called.'

interface Props {
  snapshotUrl: string
  /** Told the count for this snapshot's guest whenever it or the loading state changes (#898). */
  onBlockedRequests?: (blocked: BlockedRequests) => void
  /** Told where the guest is on mount and each time its main frame commits a page (#912). */
  onMoved?: (moved: MovedPage) => void
}

/**
 * The archive.org replay pane: remote, third-party content in an Electron
 * <webview> on its own session.
 *
 * The posture this element asks for is only half of it. The other half is enforced
 * in the main process, which is the half that matters — `will-attach-webview`
 * rewrites these preferences whatever the attribute says, refuses any `src` outside
 * the replay prefix, denies every permission and download on this partition, and
 * confines guest navigation to the same prefix (`src/main/webviewPolicy.ts`).
 *
 * JavaScript is deliberately ON here, unlike the MHTML evidence viewer: an
 * archive.org replay renders through its own scripts, and a scriptless pane would
 * misrepresent the archived page rather than reproduce it. Nothing in this pane is
 * evidence — it is fetched now, from a third party, and never stored.
 */
export function WaybackReplayView({ snapshotUrl, onBlockedRequests, onMoved }: Props) {
  const ref = useRef<HTMLElement | null>(null)

  // Renderer-side belt to the main process's braces: a guest that somehow reaches
  // for a new window gets nothing here either.
  useEffect(() => {
    const view = ref.current as Electron.WebviewTag | null
    if (!view) return
    const block = (e: Event): void => e.preventDefault()
    view.addEventListener('new-window', block)
    return () => view.removeEventListener('new-window', block)
  }, [snapshotUrl])

  // The main process sends each guest's running total of refused requests for the page on
  // screen. The element is keyed on the snapshot, so every snapshot gets a guest of its own.
  // A total that arrives before the guest's id is known is kept, and read once it is.
  useEffect(() => {
    const view = ref.current as Electron.WebviewTag | null
    if (!view || !onBlockedRequests) return
    const totals = new Map<number, number>()
    let guestId: number | null = null
    let loading = true
    const report = (): void => {
      const count = guestId === null ? 0 : (totals.get(guestId) ?? 0)
      onBlockedRequests({ snapshotUrl, count, loading })
    }
    // In the app Electron 45 answers `getWebContentsId` at `did-attach`, before the page loads.
    // It can dispatch that event before the element has the id, and then throws its
    // not-attached error; by `load-commit`, which precedes the page's own requests, it answers.
    // Any other error goes on to the window's handler for uncaught errors.
    const readGuestId = (): void => {
      if (guestId !== null) return
      try {
        guestId = view.getWebContentsId()
      } catch (error) {
        if (error instanceof Error && error.message === GUEST_NOT_ATTACHED) return
        throw error
      }
      report()
    }
    const onStartLoading = (): void => {
      loading = true
      report()
    }
    const onStopLoading = (): void => {
      loading = false
      report()
    }
    const stopCount = window.birdbrain.onWebviewRequestsBlocked(({ guestWebContentsId, count }) => {
      if (guestId !== null && guestWebContentsId !== guestId) return
      totals.set(guestWebContentsId, count)
      if (guestWebContentsId === guestId) report()
    })
    report()
    view.addEventListener('did-attach', readGuestId)
    view.addEventListener('load-commit', readGuestId)
    view.addEventListener('did-start-loading', onStartLoading)
    view.addEventListener('did-stop-loading', onStopLoading)
    return () => {
      view.removeEventListener('did-attach', readGuestId)
      view.removeEventListener('load-commit', readGuestId)
      view.removeEventListener('did-start-loading', onStartLoading)
      view.removeEventListener('did-stop-loading', onStopLoading)
      stopCount()
    }
  }, [snapshotUrl, onBlockedRequests])

  // A link, the replay toolbar or the page's own script can move the guest to another archived
  // page. The first page it commits stands for the selected snapshot, because archive.org
  // redirects a replay URL to the nearest snapshot it holds.
  useEffect(() => {
    const view = ref.current as Electron.WebviewTag | null
    if (!view || !onMoved) return
    let first: string | null = null
    const onCommit = (url: string): void => {
      if (!url.startsWith(WAYBACK_REPLAY_PREFIX)) return
      if (first === null) first = withoutFragment(url)
      onMoved({ snapshotUrl, url: withoutFragment(url) === first ? null : url })
    }
    // Electron sends `did-navigate` for the main frame only.
    const onNavigate = (e: Electron.DidNavigateEvent): void => onCommit(e.url)
    const onNavigateInPage = (e: Electron.DidNavigateInPageEvent): void => {
      if (e.isMainFrame) onCommit(e.url)
    }
    onMoved({ snapshotUrl, url: null })
    view.addEventListener('did-navigate', onNavigate)
    view.addEventListener('did-navigate-in-page', onNavigateInPage)
    return () => {
      view.removeEventListener('did-navigate', onNavigate)
      view.removeEventListener('did-navigate-in-page', onNavigateInPage)
    }
  }, [snapshotUrl, onMoved])

  if (!snapshotUrl.startsWith(WAYBACK_REPLAY_PREFIX)) {
    return (
      <div data-testid="wayback-replay-refused" className="p-4 text-xs text-danger-fg">
        This snapshot URL is not an archive.org replay address and was not loaded.
      </div>
    )
  }

  return (
    // `nodeintegration` and `allowpopups` are intentionally absent: an HTML
    // attribute counts as present whatever its value, so passing "false" would
    // enable them. The main process forces both off regardless.
    <webview
      key={snapshotUrl}
      ref={ref as unknown as React.RefObject<HTMLElement>}
      data-testid="wayback-replay-webview"
      src={snapshotUrl}
      partition={WAYBACK_PARTITION}
      webpreferences="contextIsolation=yes,sandbox=yes"
      style={{ width: '100%', height: '100%', background: 'white' }}
    />
  )
}
