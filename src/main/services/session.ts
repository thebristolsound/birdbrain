// Capture-session state machine: which case is active, whether recording is on,
// how many captures this session has taken, and whether the companion extension
// is still talking to us.
//
// This module is pure state plus a heartbeat timer. It never touches a
// BrowserWindow — change notification is injected as callbacks, so the state
// machine is testable without Electron and the capture server stops owning
// broadcast responsibility for session events.

import type { SessionStateEvent } from '@shared/ipc'

// The extension is considered present if it has polled within this window. Its
// poll period is 30 s — the MV3 `chrome.alarms` floor, so it cannot be shortened
// (extension/src/background.ts:479) — and service-worker teardown makes delivery
// unpunctual, so the window is three poll periods and survives one missed alarm.
// A window shorter than the poll period reads a healthy extension as gone (#628).
const DEFAULT_EXTENSION_TIMEOUT_MS = 90_000
// How often the heartbeat monitor looks for an expired extension. Worst-case
// disconnect detection is the window plus one poll interval: 105 s.
const DEFAULT_HEARTBEAT_POLL_MS = 15_000

export interface SessionSnapshot {
  activeCaseId: string | null
  sessionActive: boolean
  captureCount: number
  extensionLastSeen: number
  // When the running Capture Session started, from `now()`, or null while none runs. The
  // launched browser's panel shows how long it has run.
  startedAt: number | null
}

export interface SessionServiceDeps {
  // Fired whenever active case / recording / capture count changes.
  emitSessionChange?: (state: SessionStateEvent) => void
  // Fired on the rising and falling edge of extension reachability, and when a connected
  // extension reports a version other than the one it reported before. The version is null when
  // the extension reported none, and on the falling edge.
  emitExtensionConnection?: (connected: boolean, version: string | null) => void
  // Fired once when a running Capture Session stops, after the change is notified: from
  // stop(), or from deactivateCase() for a Case deleted while one ran. A launched browser
  // closes from here, so every path that stops a session closes it.
  onSessionEnded?: () => void
  // Injection seams for tests; both default to the constants above.
  extensionTimeoutMs?: number
  heartbeatPollMs?: number
  now?: () => number
}

export interface SessionService {
  snapshot: () => SessionSnapshot
  // Returns whether the Case asked for is now the Active Case: false when a pin refused it.
  activateCase: (caseId: string) => boolean
  deactivateCase: () => void
  start: () => void
  stop: () => void
  // A launched browser pins the Active Case it launched into: while pinned, activating another
  // Case leaves the Active Case as it is and notifies nothing. The pin lifts when the Capture
  // Session stops or the Case is deactivated.
  pinActiveCase: () => void
  unpinActiveCase: () => void
  countCapture: () => void
  // `version` is what the extension reported on its status check; it defaults to none.
  touchExtension: (version?: string | null) => void
  // Falling-edge check. Called by the heartbeat monitor, and directly by tests.
  expireExtensionIfStale: () => void
  isExtensionConnected: () => boolean
  startHeartbeatMonitor: () => void
  stopHeartbeatMonitor: () => void
  reset: () => void
}

export function createSessionService(deps: SessionServiceDeps = {}): SessionService {
  const {
    emitSessionChange,
    emitExtensionConnection,
    onSessionEnded,
    extensionTimeoutMs = DEFAULT_EXTENSION_TIMEOUT_MS,
    heartbeatPollMs = DEFAULT_HEARTBEAT_POLL_MS,
    now = Date.now
  } = deps

  let activeCaseId: string | null = null
  let sessionActive = false
  let captureCount = 0
  let extensionLastSeen = 0
  let extensionVersion: string | null = null
  let casePinned = false
  let startedAt: number | null = null
  let heartbeatInterval: ReturnType<typeof setInterval> | null = null

  const snapshot = (): SessionSnapshot => ({
    activeCaseId,
    sessionActive,
    captureCount,
    extensionLastSeen,
    startedAt
  })

  const notifyChange = (): void => {
    emitSessionChange?.({ sessionActive, activeCaseId, captureCount })
  }

  const endSession = (): void => {
    const wasActive = sessionActive
    sessionActive = false
    startedAt = null
    if (wasActive) casePinned = false
    notifyChange()
    if (wasActive) onSessionEnded?.()
  }

  // 0 is the never-seen sentinel, not a timestamp. Without the guard a clock
  // whose epoch is near zero — any injected one — reads "never seen" as
  // connected, which would also swallow the first rising edge in
  // touchExtension().
  const isExtensionConnected = (): boolean =>
    extensionLastSeen > 0 && now() - extensionLastSeen < extensionTimeoutMs

  // Zeroing last-seen is what makes this edge-triggered: without it the monitor
  // would re-emit `false` on every tick, and the next extension poll would not
  // register as a rising edge.
  const expireExtensionIfStale = (): void => {
    if (!isExtensionConnected() && extensionLastSeen > 0) {
      emitExtensionConnection?.(false, null)
      extensionLastSeen = 0
    }
  }

  return {
    snapshot,

    // Opening a Case in the app calls this and ignores the answer, so a pin refuses silently
    // there: reading another Case mid-session still works, and the Capture Session stays where it
    // was. The capture server reports a refusal to the popup, which names the Case it sends to.
    activateCase: (caseId) => {
      if (casePinned && caseId !== activeCaseId) return false
      activeCaseId = caseId
      notifyChange()
      return true
    },

    // Clears the active case and stops recording, for a case that has just
    // stopped existing (#405). Distinct from `reset()`, which is deliberately
    // silent and zeroes the extension heartbeat too: this one notifies, because
    // a renderer left holding a session state that names a deleted case goes on
    // offering to record into it, and `start()` would then be refused.
    deactivateCase: () => {
      activeCaseId = null
      casePinned = false
      endSession()
    },

    start: () => {
      sessionActive = true
      captureCount = 0
      startedAt = now()
      notifyChange()
    },

    stop: endSession,

    pinActiveCase: () => {
      casePinned = true
    },

    unpinActiveCase: () => {
      casePinned = false
    },

    // Deliberately silent: the pre-refactor code incremented the count without
    // notifying, so the renderer learns the new count on the next session
    // change. Preserved exactly rather than "fixed" here.
    countCapture: () => {
      captureCount++
    },

    // An extension reloaded at chrome://extensions can poll again before the window closes, so
    // its first poll need be no rising edge. Its new version is pushed all the same, or the
    // warning about the old copy would stay.
    touchExtension: (version = null) => {
      const wasConnected = isExtensionConnected()
      const versionChanged = version !== extensionVersion
      extensionLastSeen = now()
      extensionVersion = version
      if (!wasConnected || versionChanged) emitExtensionConnection?.(true, version)
    },

    expireExtensionIfStale,

    isExtensionConnected,

    startHeartbeatMonitor: () => {
      if (heartbeatInterval) return
      heartbeatInterval = setInterval(expireExtensionIfStale, heartbeatPollMs)
    },

    stopHeartbeatMonitor: () => {
      if (heartbeatInterval) {
        clearInterval(heartbeatInterval)
        heartbeatInterval = null
      }
    },

    reset: () => {
      activeCaseId = null
      sessionActive = false
      captureCount = 0
      extensionLastSeen = 0
      casePinned = false
      startedAt = null
    }
  }
}
