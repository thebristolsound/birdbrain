import { sendEvent } from '@main/ipcWrap'
import { logger } from '@main/services/logger'
import { tag } from '@main/services/logSafe'
import { IPC_CHANNELS } from '@shared/ipc'

// The requests a <webview> partition's allow-list refused (#898), counted rather than logged one
// by one: a replay page can ask for hundreds, and a line for each would bury the failure beside
// it. Two counts leave this module: a log line per partition, and a running total for each
// guest's main-frame document, for the window that embeds it. No part of a refused request's
// address does; `record` reads the guest's id and nothing else. Kept out of index.ts so it is
// reachable by tests, for the reason windowSize.ts gives.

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

/** Structural, so the counter is testable without a guest. A webview's WebContents satisfies it. */
export interface CountedGuest {
  readonly id: number
  readonly hostWebContents: CountHost | null
  on(event: 'did-navigate', listener: () => void): unknown
  on(
    event: 'did-fail-provisional-load',
    listener: (
      event: unknown,
      errorCode: number,
      errorDescription: string,
      validatedURL: string,
      isMainFrame: boolean
    ) => void
  ): unknown
  once(event: 'destroyed', listener: () => void): unknown
}

/** The part of a refused request the counter reads: the guest that issued it, when Electron names one. */
export interface RefusedRequest {
  webContentsId?: number
}

export interface BlockedRequestCounter {
  /**
   * Keeps a running total for the guest's main-frame document, sent to the window that embeds
   * it, until the guest is destroyed.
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
}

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

  return {
    watchGuest(guest) {
      const watched: WatchedGuest = { guest, count: 0, push: null }
      guests.set(guest.id, watched)
      // A new page's request can be refused just before the event that calls this. That refusal is
      // in the old page's count and is dropped with it. The undercount is accepted, and the pane
      // says "at least": https://github.com/thebristolsound/birdbrain/issues/2453
      const startAgain = (): void => {
        if (watched.push) clearTimeout(watched.push)
        watched.count = 0
        sendCount(watched)
      }
      // A link followed inside a replay loads another document in the same guest. `did-navigate`
      // fires when a new main-frame document commits; not for a same-document or subframe
      // navigation, nor when the guard or the request filter stops one and the earlier document
      // stays on screen. Its arguments, the address among them, are not read.
      guest.on('did-navigate', startAgain)
      // A link that ends on a network error commits an error page, which Electron reports here
      // and not as `did-navigate` (#2454). Electron 45 raises it for nothing else, though its
      // typings say a cancelled load does: a stopped or refused navigation commits nothing.
      // `did-fail-load` cannot stand in for it, as that also reports a document's own load cut
      // short, on screen or already left. Only `isMainFrame` is read.
      guest.on('did-fail-provisional-load', (_event, _code, _text, _url, isMainFrame) => {
        if (isMainFrame) startAgain()
      })
      guest.once('destroyed', () => {
        if (watched.push) clearTimeout(watched.push)
        guests.delete(guest.id)
      })
    },
    record(partition, { webContentsId }) {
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
      const watched = webContentsId === undefined ? undefined : guests.get(webContentsId)
      if (!watched) return
      watched.count += 1
      watched.push ??= setTimeout(() => sendCount(watched), BLOCKED_PUSH_INTERVAL_MS)
    },
    writePendingLines() {
      for (const [partition, line] of pendingLines) writeLine(partition, line)
    }
  }
}
