import { sendEvent } from '@main/ipcWrap'
import { logger } from '@main/services/logger'
import { tag } from '@main/services/logSafe'
import { IPC_CHANNELS } from '@shared/ipc'

// The requests a <webview> partition's allow-list refused (#898), counted rather than logged one
// by one: a replay page can ask for hundreds, and a line for each would bury the failure beside
// it. Two counts leave this module: a log line per partition, and a running total for the
// document each guest shows, for the window that embeds it. No part of a refused request's
// address does; `record` reads the guest's id and the requesting frame, and nothing else. Kept
// out of index.ts so it is reachable by tests, for the reason windowSize.ts gives.

/**
 * The shortest gap between two log lines for one partition, in milliseconds: one a minute. The
 * app's quit writes a pending line before its interval is up (`writePendingLines`).
 */
export const BLOCKED_LOG_INTERVAL_MS = 60_000
/** The shortest gap between two count updates for one guest, in milliseconds: four a second. */
export const BLOCKED_PUSH_INTERVAL_MS = 250

interface CountHost {
  isDestroyed(): boolean
  send(channel: string, ...args: unknown[]): void
}

interface FrameId {
  readonly processId: number
  readonly routingId: number
}

/** A frame as the counter reads it. A WebFrameMain satisfies it. */
export interface CountedFrame extends FrameId {
  readonly top: CountedFrame | null
}

/** Structural, so the counter is testable without a guest. A webview's WebContents satisfies it. */
export interface CountedGuest {
  readonly id: number
  readonly hostWebContents: CountHost | null
  readonly mainFrame: CountedFrame
  on(event: 'did-start-navigation', listener: () => void): unknown
  on(event: 'did-navigate', listener: () => void): unknown
  on(
    event: 'did-fail-load',
    listener: (
      event: unknown,
      errorCode: number,
      errorDescription: string,
      validatedURL: string,
      isMainFrame: boolean,
      frameProcessId: number,
      frameRoutingId: number
    ) => void
  ): unknown
  on(event: 'did-stop-loading', listener: () => void): unknown
  once(event: 'destroyed', listener: () => void): unknown
}

/**
 * The part of a refused request the counter reads: the guest and the frame that made it, when
 * Electron names them. Electron resolves `frame` each time it is read (see `watchGuest`).
 */
export interface RefusedRequest {
  webContentsId?: number
  readonly frame?: CountedFrame | null
}

export interface BlockedRequestCounter {
  /**
   * Keeps a running total for the document the guest shows, sent to the window that embeds it,
   * until the guest is destroyed.
   */
  watchGuest(guest: CountedGuest): void
  /** Counts one request the allow-list of `partition` refused. */
  record(partition: string, request: RefusedRequest): void
  /** Writes every pending line now, so a session that quits within a minute loses none. */
  writePendingLines(): void
}

interface WatchedGuest {
  guest: CountedGuest
  count: number
  push: ReturnType<typeof setTimeout> | null
  // The main frame of the document on screen, from its commit; none before the first.
  shown: FrameId | null
  // Refusals made while a navigation is on its way.
  inFlight: RefusedRequest[] | null
}

const sameFrame = (frame: FrameId | null | undefined, other: FrameId | null): boolean =>
  !!frame && !!other && frame.processId === other.processId && frame.routingId === other.routingId

// Whether the request came from the document whose main frame is `main`: from that frame, or
// from a frame inside it.
const madeIn = ({ frame }: RefusedRequest, main: FrameId | null): boolean =>
  sameFrame(frame?.top, main)

interface PendingLine {
  count: number
  timer: ReturnType<typeof setTimeout>
}

export function createBlockedRequestCounter(): BlockedRequestCounter {
  // Refused since the partition's last line, for each partition with a line pending.
  const pendingLines = new Map<string, PendingLine>()
  const guests = new Map<number, WatchedGuest>()

  const writeLine = (partition: string, { count, timer }: PendingLine): void => {
    clearTimeout(timer)
    pendingLines.delete(partition)
    logger.info('app', 'app.webview_requests_blocked', {
      partition: tag(partition, 'webviewPartition'),
      count
    })
  }

  const sendCount = (watched: WatchedGuest): void => {
    watched.push = null
    const { guest, count } = watched
    const host = guest.hostWebContents
    if (!host || host.isDestroyed()) return
    sendEvent(host, IPC_CHANNELS.WEBVIEW_REQUESTS_BLOCKED, { guestWebContentsId: guest.id, count })
  }

  // A new document is on screen: its count starts from the refusals it made on its way.
  const show = (watched: WatchedGuest, main: FrameId): void => {
    if (watched.push) clearTimeout(watched.push)
    watched.shown = main
    watched.count = (watched.inFlight ?? []).filter((request) => madeIn(request, main)).length
    watched.inFlight = null
    sendCount(watched)
  }

  return {
    watchGuest(guest) {
      const watched: WatchedGuest = { guest, count: 0, push: null, shown: null, inFlight: null }
      guests.set(guest.id, watched)
      // A link followed inside a replay commits another document in a main frame of its own.
      // Electron resolves a request's frame when it is read, and a refusal the new document
      // makes before its commit is reported names the frame being left until then. So refusals
      // are held while a navigation is on its way, and those that name the new main frame when
      // read again at the commit start its count. A navigation that commits nothing, a refused
      // link or a download, ends at `did-stop-loading`. No listener reads an event's address.
      guest.on('did-start-navigation', () => {
        watched.inFlight ??= []
      })
      guest.on('did-navigate', () => {
        const { processId, routingId } = guest.mainFrame
        show(watched, { processId, routingId })
      })
      // A link that ends in a network error commits an error page in a main frame of its own,
      // with `did-fail-load` and no `did-navigate`. A failure in the frame on screen is that
      // document's own load cut short, and it stays.
      guest.on('did-fail-load', (_event, _code, _text, _url, isMainFrame, processId, routingId) => {
        const main = { processId, routingId }
        if (isMainFrame && !sameFrame(main, watched.shown)) show(watched, main)
      })
      guest.on('did-stop-loading', () => {
        watched.inFlight = null
      })
      guest.once('destroyed', () => {
        if (watched.push) clearTimeout(watched.push)
        guests.delete(guest.id)
      })
    },
    record(partition, request) {
      const pending = pendingLines.get(partition)
      if (pending) {
        pending.count += 1
      } else {
        const line: PendingLine = {
          count: 1,
          timer: setTimeout(() => writeLine(partition, line), BLOCKED_LOG_INTERVAL_MS)
        }
        pendingLines.set(partition, line)
      }
      const { webContentsId } = request
      const watched = webContentsId === undefined ? undefined : guests.get(webContentsId)
      if (!watched) return
      watched.inFlight?.push(request)
      if (!madeIn(request, watched.shown)) return
      watched.count += 1
      watched.push ??= setTimeout(() => sendCount(watched), BLOCKED_PUSH_INTERVAL_MS)
    },
    writePendingLines() {
      for (const [partition, line] of pendingLines) writeLine(partition, line)
    }
  }
}
