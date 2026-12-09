import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const loggerInfo = vi.hoisted(() => vi.fn())

vi.mock('@main/services/logger', () => ({ logger: { info: loggerInfo } }))

import {
  BLOCKED_LOG_INTERVAL_MS,
  BLOCKED_PUSH_INTERVAL_MS,
  createBlockedRequestCounter,
  type BlockedRequestCounter,
  type CountedFrame,
  type CountedGuest,
  type RefusedRequest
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
// An event to emit, one built from the guest's main frame at that point, or `commit`, where the
// document on its way takes the screen.
type Step = Emitted | ((main: CountedFrame) => Emitted) | 'commit'

// What Electron 45.2.3 emits on a guest for each kind of navigation, in order, as probes of a
// webview on that version showed (#898). Every new main-frame document, an error page included,
// commits in a main frame of its own.
const NAVIGATIONS = {
  newDocument: (url: string): Step[] => [
    ['did-start-navigation', { url, isMainFrame: true, isSameDocument: false }],
    'commit',
    ({ processId, routingId }) => [
      'did-frame-navigate',
      {},
      url,
      200,
      'OK',
      true,
      processId,
      routingId
    ],
    ['did-navigate', {}, url, 200, 'OK'],
    ['did-stop-loading']
  ],
  // A link that ends in a network error: an error page takes the screen, with no did-navigate.
  errorPage: (url: string): Step[] => [
    ['did-start-navigation', { url, isMainFrame: true, isSameDocument: false }],
    'commit',
    ...['did-fail-provisional-load', 'did-fail-load'].map(
      (event) =>
        ({ processId, routingId }: CountedFrame): Emitted => [
          event,
          {},
          -102,
          'ERR_CONNECTION_REFUSED',
          url,
          true,
          processId,
          routingId
        ]
    ),
    ['did-stop-loading']
  ],
  sameDocument: (url: string): Step[] => [
    ['did-start-navigation', { url, isMainFrame: true, isSameDocument: true }],
    ['did-navigate-in-page', {}, url, true, 1, 1],
    ['did-stop-loading']
  ],
  subframe: (url: string): Step[] => [
    ['did-start-navigation', { url, isMainFrame: false, isSameDocument: false }],
    ['did-frame-navigate', {}, url, 200, 'OK', false, 1, 2],
    ['did-fail-load', {}, -102, 'ERR_CONNECTION_REFUSED', url, false, 1, 2]
  ],
  // A link the navigation guard refuses, a download, a reply with no content and a main-frame
  // request the filter refuses each commit nothing, and the page on screen stays.
  noCommit: (url: string): Step[] => [
    ['did-start-navigation', { url, isMainFrame: true, isSameDocument: false }],
    ['did-stop-loading']
  ],
  // A link followed while the page on screen still loads cuts that load short first.
  loadCutShort: (url: string): Step[] => [
    ({ processId, routingId }) => [
      'did-fail-load',
      {},
      -3,
      'ERR_ABORTED',
      url,
      true,
      processId,
      routingId
    ]
  ]
}

// Stands in for a webview's WebContents, holding the listeners the counter registers so a
// test can navigate or destroy the guest. Its requests resolve `frame` when it is read, as
// Electron 45.2.3's do.
function fakeGuest(id: number, host: ReturnType<typeof fakeHost> | null) {
  type Listener = (...args: unknown[]) => void
  const listeners = new Map<string, Listener[]>()
  // Each event's listener takes its own arguments, which `emit` hands over as they come.
  const listen = (event: string, listener: (...args: never[]) => void): void => {
    listeners.set(event, [...(listeners.get(event) ?? []), listener as Listener])
  }
  let frames = 0
  const newFrame = (): CountedFrame => {
    frames += 1
    const frame: { processId: number; routingId: number; top: CountedFrame | null } = {
      processId: 100 + id,
      routingId: frames,
      top: null
    }
    frame.top = frame
    return frame
  }
  // The empty document a guest starts with, then the document on screen.
  let mainFrame = newFrame()
  // The main frame of a document on its way, until it commits or the navigation ends.
  let next: CountedFrame | null = null
  const guest: CountedGuest = {
    id,
    hostWebContents: host,
    get mainFrame() {
      return mainFrame
    },
    on: listen,
    once: listen
  }
  const emit = (event: string, ...args: unknown[]): void => {
    for (const listener of listeners.get(event) ?? []) listener(...args)
  }
  // A refusal from the document whose main frame is `main`, from a frame inside it if asked.
  // Before that document commits its frame reads as the one on screen; once it has gone, as
  // none.
  const refusal = (main: CountedFrame, { inSubframe = false } = {}): RefusedRequest => ({
    webContentsId: id,
    get frame() {
      const top = main === mainFrame ? main : main === next ? mainFrame : null
      return top && inSubframe ? { processId: 100 + id, routingId: 1000, top } : top
    }
  })
  return {
    guest,
    destroy: () => emit('destroyed'),
    navigate: (steps: Step[]) => {
      for (const step of steps) {
        if (step === 'commit') {
          mainFrame = next ?? newFrame()
          next = null
          continue
        }
        const [event, ...args] = typeof step === 'function' ? step(mainFrame) : step
        const [details] = args as [{ isMainFrame?: boolean; isSameDocument?: boolean }]
        if (event === 'did-start-navigation' && details.isMainFrame && !details.isSameDocument) {
          next ??= newFrame()
        }
        if (event === 'did-stop-loading') next = null
        emit(event, ...args)
      }
    },
    /** A refusal from the document on screen. */
    refused: (options?: { inSubframe?: boolean }) => refusal(mainFrame, options),
    /** A refusal from the document on its way, before Electron reports its commit. */
    refusedAhead: () => {
      if (!next) throw new Error('no document is on its way')
      return refusal(next)
    }
  }
}

const FIRST_PAGE = 'https://web.archive.org/web/20260610000000/https://example.com/'
const SECOND_PAGE = 'https://web.archive.org/web/20260610000000/https://example.com/second'

// A guest the counter watches, with its first document on screen and that document's zero sent.
function shownGuest(
  counter: BlockedRequestCounter,
  id: number,
  host: ReturnType<typeof fakeHost> | null
) {
  const fake = fakeGuest(id, host)
  counter.watchGuest(fake.guest)
  fake.navigate(NAVIGATIONS.newDocument(FIRST_PAGE))
  host?.send.mockClear()
  return fake
}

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
    const counter = createBlockedRequestCounter()
    const { refused } = shownGuest(counter, 7, host)

    for (let i = 0; i < 5; i += 1) counter.record(WAYBACK_PARTITION, refused())
    vi.advanceTimersByTime(BLOCKED_PUSH_INTERVAL_MS - 1)
    expect(host.send).not.toHaveBeenCalled()

    vi.advanceTimersByTime(1)
    expect(host.send).toHaveBeenCalledExactlyOnceWith(IPC_CHANNELS.WEBVIEW_REQUESTS_BLOCKED, {
      guestWebContentsId: 7,
      count: 5
    })

    counter.record(WAYBACK_PARTITION, refused())
    counter.record(WAYBACK_PARTITION, refused())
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
    const counter = createBlockedRequestCounter()
    const first = shownGuest(counter, 7, host)
    for (let i = 0; i < 4; i += 1) counter.record(WAYBACK_PARTITION, first.refused())
    vi.advanceTimersByTime(BLOCKED_PUSH_INTERVAL_MS)
    first.destroy()

    const second = shownGuest(counter, 8, host)
    counter.record(WAYBACK_PARTITION, second.refused())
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
    const counter = createBlockedRequestCounter()
    const { navigate, refused } = shownGuest(counter, 7, host)
    for (let i = 0; i < 3; i += 1) counter.record(WAYBACK_PARTITION, refused())
    vi.advanceTimersByTime(BLOCKED_PUSH_INTERVAL_MS)
    counter.record(WAYBACK_PARTITION, refused())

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
    const counter = createBlockedRequestCounter()
    const { navigate, refused } = shownGuest(counter, 7, host)
    for (let i = 0; i < 3; i += 1) counter.record(WAYBACK_PARTITION, refused())
    navigate(NAVIGATIONS.newDocument(SECOND_PAGE))

    counter.record(WAYBACK_PARTITION, refused())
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

  it('resets nothing on a same-document or subframe navigation, or one that commits nothing', () => {
    const host = fakeHost()
    const counter = createBlockedRequestCounter()
    const { navigate, refused } = shownGuest(counter, 7, host)
    for (let i = 0; i < 3; i += 1) counter.record(WAYBACK_PARTITION, refused())
    vi.advanceTimersByTime(BLOCKED_PUSH_INTERVAL_MS)

    navigate(NAVIGATIONS.sameDocument(`${SECOND_PAGE}#section`))
    navigate(NAVIGATIONS.subframe(SECOND_PAGE))
    navigate(NAVIGATIONS.loadCutShort(SECOND_PAGE))
    // A refusal while a navigation is on its way counts on the page on screen, and stays there
    // when the navigation ends with nothing committed.
    const [setOff, end] = NAVIGATIONS.noCommit('https://example.com/live-page')
    navigate([setOff])
    counter.record(WAYBACK_PARTITION, refused())
    navigate([end])
    counter.record(WAYBACK_PARTITION, refused())
    vi.advanceTimersByTime(BLOCKED_PUSH_INTERVAL_MS)

    const counts = () =>
      host.send.mock.calls.map(([, payload]) => (payload as { count: number }).count)
    expect(counts()).toEqual([3, 5])
    navigate(NAVIGATIONS.newDocument(SECOND_PAGE))
    expect(counts()).toEqual([3, 5, 0])
  })

  // A new document's first refusal can reach the filter before Electron reports its commit.
  it("counts a new document's refusal on its page when it comes before did-navigate", () => {
    const host = fakeHost()
    const counter = createBlockedRequestCounter()
    const { navigate, refused, refusedAhead } = shownGuest(counter, 7, host)
    for (let i = 0; i < 3; i += 1) counter.record(WAYBACK_PARTITION, refused())
    const [setOff, ...commit] = NAVIGATIONS.newDocument(SECOND_PAGE)

    navigate([setOff])
    counter.record(WAYBACK_PARTITION, refused())
    counter.record(WAYBACK_PARTITION, refusedAhead())
    navigate(commit)

    expect(host.send).toHaveBeenLastCalledWith(IPC_CHANNELS.WEBVIEW_REQUESTS_BLOCKED, {
      guestWebContentsId: 7,
      count: 1
    })
    counter.record(WAYBACK_PARTITION, refused())
    vi.advanceTimersByTime(BLOCKED_PUSH_INTERVAL_MS)
    expect(host.send).toHaveBeenLastCalledWith(IPC_CHANNELS.WEBVIEW_REQUESTS_BLOCKED, {
      guestWebContentsId: 7,
      count: 2
    })
  })

  // The page left can still send a beacon as it goes, before or after the new page commits; a
  // refusal from a frame inside the new page counts on it.
  it('carries no refusal from the page left onto the new one, whenever it comes', () => {
    const host = fakeHost()
    const counter = createBlockedRequestCounter()
    const { guest, navigate, refused } = shownGuest(counter, 7, host)
    const left = guest.mainFrame
    const [setOff, ...commit] = NAVIGATIONS.newDocument(SECOND_PAGE)

    navigate([setOff])
    counter.record(WAYBACK_PARTITION, refused())
    const late = refused()
    navigate(commit)
    counter.record(WAYBACK_PARTITION, late)
    counter.record(WAYBACK_PARTITION, { webContentsId: 7, frame: left })
    counter.record(WAYBACK_PARTITION, { webContentsId: 7 })
    counter.record(WAYBACK_PARTITION, refused({ inSubframe: true }))
    vi.advanceTimersByTime(BLOCKED_PUSH_INTERVAL_MS)

    const counts = host.send.mock.calls.map(([, payload]) => (payload as { count: number }).count)
    expect(counts).toEqual([0, 1])
  })

  // So a page that stays on screen does not pile up the refusals it makes.
  it('lets go of what it held once a navigation ends with nothing committed', () => {
    const host = fakeHost()
    const counter = createBlockedRequestCounter()
    const { navigate, refused } = shownGuest(counter, 7, host)
    const request = refused()
    const reads = vi.fn()
    const [setOff, end] = NAVIGATIONS.noCommit('https://example.com/live-page')

    navigate([setOff])
    counter.record(WAYBACK_PARTITION, {
      webContentsId: 7,
      get frame() {
        reads()
        return request.frame
      }
    })
    navigate([end])
    navigate(NAVIGATIONS.newDocument(SECOND_PAGE))

    expect(reads).toHaveBeenCalledOnce()
  })

  // A link that ends in a network error puts an error page on screen without did-navigate.
  it('tells the window zero when an error page replaces the page', () => {
    const host = fakeHost()
    const counter = createBlockedRequestCounter()
    const { guest, navigate, refused } = shownGuest(counter, 7, host)
    for (let i = 0; i < 3; i += 1) counter.record(WAYBACK_PARTITION, refused())
    vi.advanceTimersByTime(BLOCKED_PUSH_INTERVAL_MS)
    const left = guest.mainFrame

    navigate(NAVIGATIONS.errorPage(SECOND_PAGE))
    counter.record(WAYBACK_PARTITION, { webContentsId: 7, frame: left })
    vi.advanceTimersByTime(BLOCKED_PUSH_INTERVAL_MS)
    navigate(NAVIGATIONS.newDocument(SECOND_PAGE))
    counter.record(WAYBACK_PARTITION, refused())
    vi.advanceTimersByTime(BLOCKED_PUSH_INTERVAL_MS)

    const counts = host.send.mock.calls.map(([, payload]) => (payload as { count: number }).count)
    expect(counts).toEqual([3, 0, 0, 1])
  })

  it('sends nothing for a guest once it is destroyed, a pending update included', () => {
    const host = fakeHost()
    const counter = createBlockedRequestCounter()
    const { destroy, refused } = shownGuest(counter, 7, host)

    counter.record(WAYBACK_PARTITION, refused())
    destroy()
    counter.record(WAYBACK_PARTITION, refused())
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
    const counter = createBlockedRequestCounter()
    const { destroy, refused } = shownGuest(counter, 7, host)
    destroy()

    counter.record(WAYBACK_PARTITION, refused())
    vi.advanceTimersByTime(BLOCKED_PUSH_INTERVAL_MS)

    expect(host.send).not.toHaveBeenCalled()
  })

  it('sends nothing to a window that has gone, or for a guest with none', () => {
    const host = fakeHost()
    const counter = createBlockedRequestCounter()
    const withHost = shownGuest(counter, 7, host)
    const orphan = shownGuest(counter, 9, null)

    host.destroyed = true
    counter.record(WAYBACK_PARTITION, withHost.refused())
    counter.record(WAYBACK_PARTITION, orphan.refused())

    expect(() => vi.advanceTimersByTime(BLOCKED_PUSH_INTERVAL_MS)).not.toThrow()
    expect(host.send).not.toHaveBeenCalled()
  })

  it('counts a refusal Electron names no guest for, or an unwatched guest, toward its partition', () => {
    const host = fakeHost()
    const counter = createBlockedRequestCounter()
    shownGuest(counter, 7, host)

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
    const counter = createBlockedRequestCounter()
    const { guest, navigate } = shownGuest(counter, 7, host)

    const details = () => ({
      id: 1,
      url,
      method: 'GET',
      resourceType: 'image',
      webContentsId: 7,
      frame: guest.mainFrame
    })
    counter.record(WAYBACK_PARTITION, details())
    const [setOff, ...commit] = NAVIGATIONS.newDocument(url)
    navigate([setOff])
    counter.record(WAYBACK_PARTITION, details())
    navigate(commit)
    counter.record(WAYBACK_PARTITION, details())
    navigate(NAVIGATIONS.errorPage(url))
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
      "const refused = !unrouted && decideWebviewRequest({ partition, url: details.url }) === 'block'"
    )
    expect(filter).toContain('callback({ cancel: unrouted || refused })')
    expect(filter.match(/callback\(/g)).toHaveLength(1)
    expect(filter.match(/blockedRequests\.\w+/g)).toEqual(['blockedRequests.record'])
    expect(filter.indexOf('callback(')).toBeLessThan(filter.indexOf('blockedRequests.record'))
    expect(filter).toContain('if (refused) blockedRequests.record(partition, details)')
  })

  // The quit path, not the filter: the filter's own test above still finds only `record` in it.
  it('writes the pending lines at quit, after the clean-exit mark and before the logger closes', () => {
    const quit = block("app.on('before-quit', async () => {", '\n  })')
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
