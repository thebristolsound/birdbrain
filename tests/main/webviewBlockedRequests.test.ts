import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const loggerInfo = vi.hoisted(() => vi.fn())

vi.mock('@main/services/logger', () => ({ logger: { info: loggerInfo } }))

import {
  BLOCKED_LOG_INTERVAL_MS,
  BLOCKED_PUSH_INTERVAL_MS,
  createBlockedRequestCounter,
  type CountedGuest
} from '@main/webviewBlockedRequests'
import { context } from '@main/services/logSafe'
import {
  decideWebviewRequest,
  MHTML_PARTITION,
  WAYBACK_PARTITION,
  WEBVIEW_PARTITIONS
} from '@main/webviewPolicy'
import { IPC_CHANNELS } from '@shared/ipc'

function fakeHost() {
  return {
    destroyed: false,
    isDestroyed() {
      return this.destroyed
    },
    send: vi.fn<(channel: string, ...args: unknown[]) => void>()
  }
}

type Emitted = readonly [event: string, ...args: unknown[]]

// What Electron 45.2.3 emits on a guest for each kind of navigation, in order, as a probe of a
// webview on that version showed (#898). Only a new main-frame document raises `did-navigate`;
// a link the navigation guard refuses raises `did-start-navigation` and nothing after it.
const NAVIGATIONS = {
  newDocument: (url: string): Emitted[] => [
    ['did-start-navigation', { url, isMainFrame: true, isSameDocument: false }],
    ['did-frame-navigate', {}, url, 200, 'OK', true, 1, 1],
    ['did-navigate', {}, url, 200, 'OK']
  ],
  sameDocument: (url: string): Emitted[] => [
    ['did-start-navigation', { url, isMainFrame: true, isSameDocument: true }],
    ['did-navigate-in-page', {}, url, true, 1, 1]
  ],
  subframe: (url: string): Emitted[] => [
    ['did-start-navigation', { url, isMainFrame: false, isSameDocument: false }],
    ['did-frame-navigate', {}, url, 200, 'OK', false, 1, 2]
  ],
  refusedByGuard: (url: string): Emitted[] => [
    ['did-start-navigation', { url, isMainFrame: true, isSameDocument: false }]
  ]
}

// The failures Electron 45.6.1 reports on the replay pane's guest, as the built app logged them
// for #2454. The last two arguments of each are the process and routing ids of the frame the
// failure is for: FRAME is on screen when the link is followed, and a link that leaves the site
// or fails commits in NEW_FRAME.
const FRAME = [1, 1] as const
const NEW_FRAME = [2, 4] as const
const FAILURES = {
  // A refused connection. An address that does not resolve differs in the code and text only.
  errorPage: (url: string): Emitted[] => [
    ['did-start-navigation', { url, isMainFrame: true, isSameDocument: false }],
    ['did-fail-provisional-load', {}, -102, 'ERR_CONNECTION_REFUSED', url, true, ...NEW_FRAME],
    ['did-fail-load', {}, -102, 'ERR_CONNECTION_REFUSED', url, true, ...NEW_FRAME],
    ['did-stop-loading']
  ],
  // A cross-site link followed from a page that is still loading: the load it cuts short is
  // reported after the new page commits, for the frame just left.
  crossSiteWhileLoading: (url: string, left: string): Emitted[] => [
    ['did-start-navigation', { url, isMainFrame: true, isSameDocument: false }],
    ['did-frame-navigate', {}, url, 200, 'OK', true, ...NEW_FRAME],
    ['did-navigate', {}, url, 200, 'OK'],
    ['did-fail-load', {}, -3, '', left, true, ...FRAME],
    ['did-stop-loading']
  ],
  // The page on screen stopped while it loads, and one the network cuts off part way.
  loadStopped: (url: string): Emitted[] => [['did-fail-load', {}, -3, '', url, true, ...FRAME]],
  bodyCutOff: (url: string): Emitted[] => [['did-fail-load', {}, -354, '', url, true, ...FRAME]],
  subframeErrorPage: (url: string): Emitted[] => [
    ['did-start-navigation', { url, isMainFrame: false, isSameDocument: false }],
    ['did-fail-provisional-load', {}, -324, 'ERR_EMPTY_RESPONSE', url, false, 1, 5],
    ['did-fail-load', {}, -324, 'ERR_EMPTY_RESPONSE', url, false, 1, 5]
  ]
}

type Listener = (...args: never[]) => void

// Stands in for a webview's WebContents, holding the listeners the counter registers so a
// test can navigate or destroy the guest.
function fakeGuest(id: number, host: ReturnType<typeof fakeHost> | null) {
  const listeners = new Map<string, Listener[]>()
  const listen = (event: string, listener: Listener): void => {
    listeners.set(event, [...(listeners.get(event) ?? []), listener])
  }
  const guest: CountedGuest = { id, hostWebContents: host, on: listen, once: listen }
  const emit = (event: string, ...args: unknown[]): void => {
    for (const listener of listeners.get(event) ?? []) listener(...(args as never[]))
  }
  return {
    guest,
    destroy: () => emit('destroyed'),
    navigate: (events: Emitted[]) => {
      for (const [event, ...args] of events) emit(event, ...args)
    }
  }
}

const FIRST_PAGE = 'https://web.archive.org/web/20260610000000/https://example.com/first'
const SECOND_PAGE = 'https://web.archive.org/web/20260610000000/https://example.com/second'

const LINE = ['app', 'app.webview_requests_blocked'] as const

beforeEach(() => {
  vi.useFakeTimers()
})

afterEach(() => {
  vi.useRealTimers()
  loggerInfo.mockReset()
})

describe('createBlockedRequestCounter', () => {
  it('writes one line per partition per interval, with the partition and its count', () => {
    const counter = createBlockedRequestCounter()
    for (let i = 0; i < 500; i += 1) counter.record(WAYBACK_PARTITION, {})
    counter.record(MHTML_PARTITION, {})
    counter.record(MHTML_PARTITION, {})

    vi.advanceTimersByTime(BLOCKED_LOG_INTERVAL_MS - 1)
    expect(loggerInfo).not.toHaveBeenCalled()

    vi.advanceTimersByTime(1)
    expect(loggerInfo).toHaveBeenCalledTimes(2)
    expect(loggerInfo).toHaveBeenCalledWith(...LINE, { partition: WAYBACK_PARTITION, count: 500 })
    expect(loggerInfo).toHaveBeenCalledWith(...LINE, { partition: MHTML_PARTITION, count: 2 })
  })

  it('counts each line from the line before it, and writes nothing while nothing is refused', () => {
    const counter = createBlockedRequestCounter()
    counter.record(WAYBACK_PARTITION, {})
    vi.advanceTimersByTime(BLOCKED_LOG_INTERVAL_MS)
    loggerInfo.mockReset()

    vi.advanceTimersByTime(BLOCKED_LOG_INTERVAL_MS * 3)
    expect(loggerInfo).not.toHaveBeenCalled()

    counter.record(WAYBACK_PARTITION, {})
    counter.record(WAYBACK_PARTITION, {})
    vi.advanceTimersByTime(BLOCKED_LOG_INTERVAL_MS)
    expect(loggerInfo).toHaveBeenCalledExactlyOnceWith(...LINE, {
      partition: WAYBACK_PARTITION,
      count: 2
    })
  })

  // Criterion 3 for a session that ends within a minute of its first refusal: index.ts calls
  // this at quit, before the logger closes.
  it('writes the pending line at quit, once, with the partition and its count', () => {
    const counter = createBlockedRequestCounter()
    counter.record(WAYBACK_PARTITION, {})

    counter.writePendingLines()

    expect(loggerInfo).toHaveBeenCalledExactlyOnceWith(...LINE, {
      partition: WAYBACK_PARTITION,
      count: 1
    })
    vi.advanceTimersByTime(BLOCKED_LOG_INTERVAL_MS * 2)
    expect(loggerInfo).toHaveBeenCalledOnce()
  })

  it('writes nothing at quit once every line is written, and keeps the interval after it', () => {
    const counter = createBlockedRequestCounter()
    counter.record(WAYBACK_PARTITION, {})
    vi.advanceTimersByTime(BLOCKED_LOG_INTERVAL_MS)
    loggerInfo.mockReset()

    counter.writePendingLines()
    expect(loggerInfo).not.toHaveBeenCalled()

    counter.record(MHTML_PARTITION, {})
    vi.advanceTimersByTime(BLOCKED_LOG_INTERVAL_MS - 1)
    expect(loggerInfo).not.toHaveBeenCalled()
    vi.advanceTimersByTime(1)
    expect(loggerInfo).toHaveBeenCalledExactlyOnceWith(...LINE, {
      partition: MHTML_PARTITION,
      count: 1
    })
  })

  it('names every partition a webview may run on in a form the log accepts', () => {
    const counter = createBlockedRequestCounter()
    for (const partition of WEBVIEW_PARTITIONS) counter.record(partition, {})

    vi.advanceTimersByTime(BLOCKED_LOG_INTERVAL_MS)

    expect(loggerInfo.mock.calls.map(([, , ctx]) => ctx.partition)).toEqual([...WEBVIEW_PARTITIONS])
  })

  it("sends a guest's running total to the window that embeds it, four times a second at most", () => {
    const host = fakeHost()
    const { guest } = fakeGuest(7, host)
    const counter = createBlockedRequestCounter()
    counter.watchGuest(guest)

    for (let i = 0; i < 5; i += 1) counter.record(WAYBACK_PARTITION, { webContentsId: 7 })
    vi.advanceTimersByTime(BLOCKED_PUSH_INTERVAL_MS - 1)
    expect(host.send).not.toHaveBeenCalled()

    vi.advanceTimersByTime(1)
    expect(host.send).toHaveBeenCalledExactlyOnceWith(IPC_CHANNELS.WEBVIEW_REQUESTS_BLOCKED, {
      guestWebContentsId: 7,
      count: 5
    })

    counter.record(WAYBACK_PARTITION, { webContentsId: 7 })
    counter.record(WAYBACK_PARTITION, { webContentsId: 7 })
    vi.advanceTimersByTime(BLOCKED_PUSH_INTERVAL_MS)
    expect(host.send).toHaveBeenCalledTimes(2)
    expect(host.send).toHaveBeenLastCalledWith(IPC_CHANNELS.WEBVIEW_REQUESTS_BLOCKED, {
      guestWebContentsId: 7,
      count: 7
    })
  })

  // Criterion 7: the pane mounts a new guest for each snapshot, so its number starts at zero.
  it("keeps each guest's total apart, and a new guest starts from zero", () => {
    const host = fakeHost()
    const first = fakeGuest(7, host)
    const second = fakeGuest(8, host)
    const counter = createBlockedRequestCounter()
    counter.watchGuest(first.guest)
    for (let i = 0; i < 4; i += 1) counter.record(WAYBACK_PARTITION, { webContentsId: 7 })
    vi.advanceTimersByTime(BLOCKED_PUSH_INTERVAL_MS)
    first.destroy()

    counter.watchGuest(second.guest)
    counter.record(WAYBACK_PARTITION, { webContentsId: 8 })
    vi.advanceTimersByTime(BLOCKED_PUSH_INTERVAL_MS)

    expect(host.send).toHaveBeenLastCalledWith(IPC_CHANNELS.WEBVIEW_REQUESTS_BLOCKED, {
      guestWebContentsId: 8,
      count: 1
    })
  })

  // Criterion 7 again: a link followed inside the replay loads another document in the same
  // guest, and the pane's number describes the document on screen.
  it('tells the window zero at a new main-frame document, with no stale update after it', () => {
    const host = fakeHost()
    const { guest, navigate } = fakeGuest(7, host)
    const counter = createBlockedRequestCounter()
    counter.watchGuest(guest)
    for (let i = 0; i < 3; i += 1) counter.record(WAYBACK_PARTITION, { webContentsId: 7 })
    vi.advanceTimersByTime(BLOCKED_PUSH_INTERVAL_MS)
    counter.record(WAYBACK_PARTITION, { webContentsId: 7 })

    navigate(NAVIGATIONS.newDocument(SECOND_PAGE))

    expect(host.send).toHaveBeenLastCalledWith(IPC_CHANNELS.WEBVIEW_REQUESTS_BLOCKED, {
      guestWebContentsId: 7,
      count: 0
    })
    const sent = host.send.mock.calls.length
    vi.advanceTimersByTime(BLOCKED_PUSH_INTERVAL_MS * 4)
    expect(host.send).toHaveBeenCalledTimes(sent)
  })

  it("counts a new document's refusals from one, and the log line keeps the partition's total", () => {
    const host = fakeHost()
    const { guest, navigate } = fakeGuest(7, host)
    const counter = createBlockedRequestCounter()
    counter.watchGuest(guest)
    for (let i = 0; i < 3; i += 1) counter.record(WAYBACK_PARTITION, { webContentsId: 7 })
    navigate(NAVIGATIONS.newDocument(SECOND_PAGE))

    counter.record(WAYBACK_PARTITION, { webContentsId: 7 })
    vi.advanceTimersByTime(BLOCKED_PUSH_INTERVAL_MS)
    expect(host.send).toHaveBeenLastCalledWith(IPC_CHANNELS.WEBVIEW_REQUESTS_BLOCKED, {
      guestWebContentsId: 7,
      count: 1
    })

    vi.advanceTimersByTime(BLOCKED_LOG_INTERVAL_MS)
    expect(loggerInfo).toHaveBeenCalledExactlyOnceWith(...LINE, {
      partition: WAYBACK_PARTITION,
      count: 4
    })
  })

  it('resets nothing on a same-document or subframe navigation, or one the guard refuses', () => {
    const host = fakeHost()
    const { guest, navigate } = fakeGuest(7, host)
    const counter = createBlockedRequestCounter()
    counter.watchGuest(guest)
    for (let i = 0; i < 3; i += 1) counter.record(WAYBACK_PARTITION, { webContentsId: 7 })
    vi.advanceTimersByTime(BLOCKED_PUSH_INTERVAL_MS)

    navigate(NAVIGATIONS.sameDocument(`${SECOND_PAGE}#section`))
    navigate(NAVIGATIONS.subframe(SECOND_PAGE))
    navigate(NAVIGATIONS.refusedByGuard('https://example.com/live-page'))
    counter.record(WAYBACK_PARTITION, { webContentsId: 7 })
    vi.advanceTimersByTime(BLOCKED_PUSH_INTERVAL_MS)

    const counts = () =>
      host.send.mock.calls.map(([, payload]) => (payload as { count: number }).count)
    expect(counts()).toEqual([3, 4])
    navigate(NAVIGATIONS.newDocument(SECOND_PAGE))
    expect(counts()).toEqual([3, 4, 0])
  })

  // A watched guest whose page had three requests refused, which the window has been told.
  function replayWithThreeRefusals() {
    const host = fakeHost()
    const { guest, navigate } = fakeGuest(7, host)
    const counter = createBlockedRequestCounter()
    counter.watchGuest(guest)
    const refuse = (): void => counter.record(WAYBACK_PARTITION, { webContentsId: 7 })
    for (let i = 0; i < 3; i += 1) refuse()
    vi.advanceTimersByTime(BLOCKED_PUSH_INTERVAL_MS)
    const counts = () =>
      host.send.mock.calls.map(([, payload]) => (payload as { count: number }).count)
    return { navigate, refuse, counts }
  }

  // #2454, criterion 1.
  it('tells the window zero when a link ends on a network error page, with no stale update', () => {
    const { navigate, refuse, counts } = replayWithThreeRefusals()
    refuse()

    navigate(FAILURES.errorPage(SECOND_PAGE))
    vi.advanceTimersByTime(BLOCKED_PUSH_INTERVAL_MS * 4)

    expect(counts()).toEqual([3, 0])
  })

  // #2454, criterion 2: the case the withdrawn fix (2fa7a1613) read as an error page.
  it("keeps the new page's count when the load of the page just left is reported late", () => {
    const { navigate, refuse, counts } = replayWithThreeRefusals()
    const events = FAILURES.crossSiteWhileLoading(SECOND_PAGE, FIRST_PAGE)
    const late = events.findIndex(([event]) => event === 'did-fail-load')

    navigate(events.slice(0, late))
    refuse()
    refuse()
    vi.advanceTimersByTime(BLOCKED_PUSH_INTERVAL_MS)
    navigate(events.slice(late))
    refuse()
    vi.advanceTimersByTime(BLOCKED_PUSH_INTERVAL_MS)

    expect(counts()).toEqual([3, 0, 2, 3])
  })

  it.each(['loadStopped', 'bodyCutOff', 'subframeErrorPage'] as const)(
    'keeps the count when the page stays on screen after a failure: %s',
    (failure) => {
      const { navigate, refuse, counts } = replayWithThreeRefusals()

      navigate(FAILURES[failure](FIRST_PAGE))
      refuse()
      vi.advanceTimersByTime(BLOCKED_PUSH_INTERVAL_MS)

      expect(counts()).toEqual([3, 4])
    }
  )

  it('sends nothing for a guest once it is destroyed, a pending update included', () => {
    const host = fakeHost()
    const { guest, destroy } = fakeGuest(7, host)
    const counter = createBlockedRequestCounter()
    counter.watchGuest(guest)

    counter.record(WAYBACK_PARTITION, { webContentsId: 7 })
    destroy()
    counter.record(WAYBACK_PARTITION, { webContentsId: 7 })
    vi.advanceTimersByTime(BLOCKED_PUSH_INTERVAL_MS * 4)

    expect(host.send).not.toHaveBeenCalled()
    vi.advanceTimersByTime(BLOCKED_LOG_INTERVAL_MS)
    expect(loggerInfo).toHaveBeenCalledExactlyOnceWith(...LINE, {
      partition: WAYBACK_PARTITION,
      count: 2
    })
  })

  // Main keeps a total only for a live guest, so its map does not grow for the whole session.
  // A request under a destroyed guest's id finds no entry, and starts no update for it.
  it('forgets a guest once it is destroyed', () => {
    const host = fakeHost()
    const { guest, destroy } = fakeGuest(7, host)
    const counter = createBlockedRequestCounter()
    counter.watchGuest(guest)
    destroy()

    counter.record(WAYBACK_PARTITION, { webContentsId: 7 })
    vi.advanceTimersByTime(BLOCKED_PUSH_INTERVAL_MS)

    expect(host.send).not.toHaveBeenCalled()
  })

  it('sends nothing to a window that has gone, or for a guest with none', () => {
    const host = fakeHost()
    const withHost = fakeGuest(7, host)
    const orphan = fakeGuest(9, null)
    const counter = createBlockedRequestCounter()
    counter.watchGuest(withHost.guest)
    counter.watchGuest(orphan.guest)

    host.destroyed = true
    counter.record(WAYBACK_PARTITION, { webContentsId: 7 })
    counter.record(WAYBACK_PARTITION, { webContentsId: 9 })

    expect(() => vi.advanceTimersByTime(BLOCKED_PUSH_INTERVAL_MS)).not.toThrow()
    expect(host.send).not.toHaveBeenCalled()
  })

  it('counts a refusal Electron names no guest for, or an unwatched guest, toward its partition', () => {
    const host = fakeHost()
    const { guest } = fakeGuest(7, host)
    const counter = createBlockedRequestCounter()
    counter.watchGuest(guest)

    counter.record(WAYBACK_PARTITION, {})
    counter.record(WAYBACK_PARTITION, { webContentsId: 42 })
    vi.advanceTimersByTime(BLOCKED_LOG_INTERVAL_MS)

    expect(host.send).not.toHaveBeenCalled()
    expect(loggerInfo).toHaveBeenCalledExactlyOnceWith(...LINE, {
      partition: WAYBACK_PARTITION,
      count: 2
    })
  })

  // Criterion 6. index.ts hands `record` Electron's whole request details, the address
  // included, and a navigation event carries the address it goes to, so the test does the same
  // with an address no line or count may carry.
  it('lets no part of a refused or navigated address reach the log line or the window', () => {
    const url = 'https://tracker-898.distinctive-host.example/pixel.gif?case=Operation%20Blackbird'
    expect(decideWebviewRequest({ partition: WAYBACK_PARTITION, url })).toBe('block')
    const host = fakeHost()
    const { guest, navigate } = fakeGuest(7, host)
    const counter = createBlockedRequestCounter()
    counter.watchGuest(guest)

    const details = { id: 1, url, method: 'GET', resourceType: 'image', webContentsId: 7 }
    counter.record(WAYBACK_PARTITION, details)
    navigate(NAVIGATIONS.newDocument(url))
    navigate(FAILURES.errorPage(url))
    counter.record(WAYBACK_PARTITION, details)
    vi.advanceTimersByTime(BLOCKED_LOG_INTERVAL_MS)
    expect(host.send).toHaveBeenCalled()

    const [, , ctx] = loggerInfo.mock.calls[0]
    expect(Object.keys(ctx).sort()).toEqual(['count', 'partition'])
    expect(context(ctx)).toEqual(ctx)
    const emitted = JSON.stringify([loggerInfo.mock.calls, host.send.mock.calls])
    for (const part of ['distinctive-host', 'tracker-898', 'pixel.gif', 'Operation', 'https']) {
      expect(emitted).not.toContain(part)
    }
    expect(emitted).toContain(WAYBACK_PARTITION)
  })
})

// `src/main/index.ts` is outside the unit runner, so its wiring is read from source, as
// tests/main/services/captureServer.test.ts does for the VPN warning service.
describe('the request filter in index.ts', () => {
  const boot = readFileSync(join(process.cwd(), 'src/main/index.ts'), 'utf-8')

  // The text from `opening` to the line that closes its callback.
  function block(opening: string, closing: string): string {
    expect(boot.split(opening)).toHaveLength(2)
    const start = boot.indexOf(opening)
    return boot.slice(start, boot.indexOf(closing, start))
  }

  it('gives the answer it gave before, and counts only an allow-list refusal, after answering', () => {
    const filter = block('guestSession.webRequest.onBeforeRequest(', '\n    })')
    // While the Wayback route is not ready the request is cancelled and the allow-list is not
    // asked; otherwise the allow-list's answer is the answer.
    expect(filter).toContain(
      "!unrouted && decideWebviewRequest({ partition, url: details.url, attachedUrl }) === 'block'"
    )
    expect(filter).toContain('callback({ cancel: unrouted || refused })')
    expect(filter.match(/callback\(/g)).toHaveLength(1)
    expect(filter.match(/blockedRequests\.\w+/g)).toEqual(['blockedRequests.record'])
    expect(filter.indexOf('callback(')).toBeLessThan(filter.indexOf('blockedRequests.record'))
    expect(filter).toContain('if (refused) blockedRequests.record(partition, details)')
  })

  // The quit path, not the filter: the filter's own test above still finds only `record` in it.
  it('writes the pending lines at quit, after the clean-exit mark and before the logger closes', () => {
    const quit = block("app.on('before-quit', async (event) => {", '\n  })')
    const at = (call: string): number => {
      expect(quit.split(call)).toHaveLength(2)
      return quit.indexOf(call)
    }
    expect(at('markCleanExit(sessionLogDir())')).toBeLessThan(
      at('blockedRequests.writePendingLines()')
    )
    expect(at('blockedRequests.writePendingLines()')).toBeLessThan(at('disposeLogger()'))
    // Before the handler's first await, which Electron does not wait for.
    expect(at('blockedRequests.writePendingLines()')).toBeLessThan(quit.search(/^\s+await /m))
  })

  it('keeps a count for every webview guest', () => {
    const created = block("app.on('web-contents-created'", '\n})')
    expect(created).toContain("if (contents.getType() !== 'webview') return")
    expect(created).toContain('blockedRequests.watchGuest(contents)')
  })
})
