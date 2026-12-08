// @vitest-environment jsdom
import { describe, it, expect, afterEach, vi } from 'vitest'
import { render, screen, cleanup, fireEvent } from '@testing-library/react'
import { WaybackReplayView } from '@renderer/components/captures/WaybackReplayView'
import { MHTML_PARTITION, WAYBACK_PARTITION, WAYBACK_REPLAY_PREFIX } from '@shared/constants'
import type { WebviewRequestsBlockedEvent } from '@shared/ipc'
import { fakeBridge } from '../renderer/fakeBridge'

const REPLAY_URL = `${WAYBACK_REPLAY_PREFIX}20260610000000/https://example.com/`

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

    // A total can arrive before the guest is ready to name its id; it is read at dom-ready.
    push({ guestWebContentsId: 7, count: 3 })
    expect(last()).toEqual({ snapshotUrl: REPLAY_URL, count: 0, loading: true })
    Object.assign(guest, { getWebContentsId: () => 7 })
    fireEvent(guest, new Event('dom-ready'))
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
})
