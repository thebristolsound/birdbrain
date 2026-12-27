// @vitest-environment jsdom
import { describe, it, expect, afterEach, vi } from 'vitest'
import { render, screen, cleanup, fireEvent } from '@testing-library/react'
import { WaybackReplayView } from '@renderer/components/captures/WaybackReplayView'
import { MHTML_PARTITION, WAYBACK_PARTITION, WAYBACK_REPLAY_PREFIX } from '@shared/constants'
import type { WebviewRequestsBlockedEvent } from '@shared/ipc'
import { fakeBridge } from '../renderer/fakeBridge'

const REPLAY_URL = `${WAYBACK_REPLAY_PREFIX}20260610000000/https://example.com/`
// The error Electron 45.2.3's <webview> throws from getWebContentsId before it has its guest.
const NOT_ATTACHED =
  'The WebView must be attached to the DOM and the dom-ready event emitted before this method can be called.'

afterEach(cleanup)

// Installs a bridge whose blocked-request subscription the test can push through.
function blockedBridge() {
  let push: (event: WebviewRequestsBlockedEvent) => void = () => {}
  const stop = vi.fn()
  fakeBridge({
    onWebviewRequestsBlocked: (callback: typeof push) => {
      push = callback
      return stop
    }
  })
  return { push: (event: WebviewRequestsBlockedEvent) => push(event), stop }
}

describe('WaybackReplayView', () => {
  it('mounts the guest on the wayback partition, never the evidence viewer’s', () => {
    render(<WaybackReplayView snapshotUrl={REPLAY_URL} />)

    const guest = screen.getByTestId('wayback-replay-webview')
    expect(guest.getAttribute('partition')).toBe(WAYBACK_PARTITION)
    expect(guest.getAttribute('partition')).not.toBe(MHTML_PARTITION)
    expect(guest.getAttribute('src')).toBe(REPLAY_URL)
  })

  it('asks for isolation and omits the attributes whose presence enables them', () => {
    render(<WaybackReplayView snapshotUrl={REPLAY_URL} />)

    const guest = screen.getByTestId('wayback-replay-webview')
    const prefs = guest.getAttribute('webpreferences') ?? ''
    expect(prefs).toContain('contextIsolation=yes')
    expect(prefs).toContain('sandbox=yes')
    expect(guest.getAttribute('nodeintegration')).toBeNull()
    expect(guest.getAttribute('allowpopups')).toBeNull()
    // JavaScript is deliberately left on for this partition (ruling R3), so the
    // attribute must not disable it.
    expect(prefs).not.toContain('javascript=no')
  })

  it.each([
    ['https://web.archive.org/about/', 'archive.org outside the replay path'],
    ['https://example.com/', 'an arbitrary origin'],
    ['file:///etc/passwd', 'a local file']
  ])('refuses to load %s (%s)', (url) => {
    render(<WaybackReplayView snapshotUrl={url} />)

    expect(screen.getByTestId('wayback-replay-refused')).toBeDefined()
    expect(screen.queryByTestId('wayback-replay-webview')).toBeNull()
  })

  // #898. The main process sends the guest's total; the view passes on its own guest's only.
  it("reports its own guest's refused requests and whether the page is still loading", () => {
    const { push } = blockedBridge()
    const onBlocked = vi.fn()
    render(<WaybackReplayView snapshotUrl={REPLAY_URL} onBlockedRequests={onBlocked} />)
    const guest = screen.getByTestId('wayback-replay-webview')
    const last = () => onBlocked.mock.lastCall?.[0]

    expect(last()).toEqual({ snapshotUrl: REPLAY_URL, count: 0, loading: true })

    // A total can arrive before the guest names its id; the id is read at did-attach, before
    // the page has loaded, so a slow script cannot hold the count back.
    push({ guestWebContentsId: 7, count: 3 })
    expect(last()).toEqual({ snapshotUrl: REPLAY_URL, count: 0, loading: true })
    Object.assign(guest, { getWebContentsId: () => 7 })
    fireEvent(guest, new Event('did-attach'))
    expect(last()).toEqual({ snapshotUrl: REPLAY_URL, count: 3, loading: true })

    push({ guestWebContentsId: 7, count: 5 })
    expect(last()).toEqual({ snapshotUrl: REPLAY_URL, count: 5, loading: true })
    const calls = onBlocked.mock.calls.length
    push({ guestWebContentsId: 8, count: 40 })
    expect(onBlocked.mock.calls).toHaveLength(calls)

    fireEvent(guest, new Event('did-stop-loading'))
    expect(last()).toEqual({ snapshotUrl: REPLAY_URL, count: 5, loading: false })
    fireEvent(guest, new Event('did-start-loading'))
    expect(last()).toEqual({ snapshotUrl: REPLAY_URL, count: 5, loading: true })
  })

  // Electron 45 can dispatch did-attach before the element knows its id, and getWebContentsId
  // throws then; by load-commit it answers.
  it('reads its id at load-commit when did-attach comes before the element has it', () => {
    const { push } = blockedBridge()
    const onBlocked = vi.fn()
    render(<WaybackReplayView snapshotUrl={REPLAY_URL} onBlockedRequests={onBlocked} />)
    const guest = screen.getByTestId('wayback-replay-webview')
    const uncaught = vi.fn()
    window.addEventListener('error', uncaught)
    push({ guestWebContentsId: 7, count: 2 })

    Object.assign(guest, {
      getWebContentsId: () => {
        throw new Error(NOT_ATTACHED)
      }
    })
    fireEvent(guest, new Event('did-attach'))
    expect(onBlocked.mock.lastCall?.[0]).toEqual({
      snapshotUrl: REPLAY_URL,
      count: 0,
      loading: true
    })

    Object.assign(guest, { getWebContentsId: () => 7 })
    fireEvent(guest, new Event('load-commit'))
    window.removeEventListener('error', uncaught)

    expect(uncaught).not.toHaveBeenCalled()
    expect(onBlocked.mock.lastCall?.[0]).toEqual({
      snapshotUrl: REPLAY_URL,
      count: 2,
      loading: true
    })
  })

  it('lets any other error from reading its id reach the handler for uncaught errors', () => {
    blockedBridge()
    const onBlocked = vi.fn()
    render(<WaybackReplayView snapshotUrl={REPLAY_URL} onBlockedRequests={onBlocked} />)
    const guest = screen.getByTestId('wayback-replay-webview')
    const uncaught = vi.fn((event: ErrorEvent) => event.preventDefault())
    window.addEventListener('error', uncaught)
    const failure = new Error('an error the view does not expect')

    Object.assign(guest, {
      getWebContentsId: () => {
        throw failure
      }
    })
    fireEvent(guest, new Event('did-attach'))
    window.removeEventListener('error', uncaught)

    expect(uncaught).toHaveBeenCalledOnce()
    expect(uncaught.mock.calls[0][0].error).toBe(failure)
  })

  it('stops listening for counts when it goes', () => {
    const { stop } = blockedBridge()
    const { unmount } = render(
      <WaybackReplayView snapshotUrl={REPLAY_URL} onBlockedRequests={vi.fn()} />
    )

    unmount()

    expect(stop).toHaveBeenCalledOnce()
  })

  it('listens for no counts when nothing asks for them', () => {
    const subscribe = vi.fn(() => () => {})
    fakeBridge({ onWebviewRequestsBlocked: subscribe })

    render(<WaybackReplayView snapshotUrl={REPLAY_URL} />)

    expect(subscribe).not.toHaveBeenCalled()
  })

  // #912. The event order and fields are those Electron's <webview> sent in the running app:
  // did-navigate comes for the main frame only and carries no isMainFrame.
  describe('the page the guest has moved to', () => {
    const FIRST = `${WAYBACK_REPLAY_PREFIX}20260610010203/https://example.com/`
    const OTHER = `${WAYBACK_REPLAY_PREFIX}20250101000000/https://example.com/other`

    function mount() {
      const onMoved = vi.fn()
      const view = render(<WaybackReplayView snapshotUrl={REPLAY_URL} onMoved={onMoved} />)
      const guest = screen.getByTestId('wayback-replay-webview')
      const navigate = (type: string, detail: { url: string; isMainFrame?: boolean }) =>
        fireEvent(guest, Object.assign(new Event(type), detail))
      return { ...view, guest, onMoved, navigate, last: () => onMoved.mock.lastCall?.[0] }
    }

    const at = (url: string | null) => ({ snapshotUrl: REPLAY_URL, url })

    // Going back to an earlier snapshot must not bring its old notice back before it commits.
    it('reports the guest on the selected page at mount, before any page commits', () => {
      const { onMoved } = mount()
      expect(onMoved.mock.calls).toEqual([[at(null)]])
    })

    it('takes the first committed page, a redirect to the nearest snapshot included, as the selected one', () => {
      const { last, navigate, onMoved } = mount()
      navigate('did-navigate', { url: FIRST })
      expect(last()).toEqual(at(null))
      expect(onMoved.mock.calls.every(([moved]) => moved.url === null)).toBe(true)
    })

    it.each([
      ['did-navigate', { url: OTHER }],
      ['did-navigate-in-page', { url: OTHER, isMainFrame: true }]
    ])('reports another archived page committed by %s, and the return', (type, detail) => {
      const { last, navigate } = mount()
      navigate('did-navigate', { url: FIRST })
      navigate(type, detail)
      expect(last()).toEqual(at(OTHER))
      navigate(type, { ...detail, url: FIRST })
      expect(last()).toEqual(at(null))
    })

    it.each([
      ['a fragment', 'did-navigate-in-page', { url: `${FIRST}#part`, isMainFrame: true }],
      ['a subframe', 'did-navigate-in-page', { url: OTHER, isMainFrame: false }],
      ['an address outside the replay path', 'did-navigate', { url: 'https://example.com/' }]
    ])('does not report %s', (_, type, detail) => {
      const { last, navigate } = mount()
      navigate('did-navigate', { url: FIRST })
      navigate(type, detail)
      expect(last()).toEqual(at(null))
    })

    it('takes a first page whose address has a fragment as the selected one', () => {
      const { last, navigate } = mount()
      navigate('did-navigate', { url: `${FIRST}#part` })
      expect(last()).toEqual(at(null))
    })

    it('does not take an address outside the replay path for the first page', () => {
      const { last, navigate } = mount()
      navigate('did-navigate', { url: 'about:blank' })
      navigate('did-navigate', { url: FIRST })
      expect(last()).toEqual(at(null))
    })

    it('stops listening when it goes', () => {
      const { navigate, onMoved, unmount } = mount()
      navigate('did-navigate', { url: FIRST })
      unmount()
      onMoved.mockClear()
      navigate('did-navigate', { url: OTHER })
      navigate('did-navigate-in-page', { url: OTHER, isMainFrame: true })
      expect(onMoved).not.toHaveBeenCalled()
    })
  })
})
