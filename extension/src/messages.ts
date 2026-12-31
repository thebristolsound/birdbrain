// The popup/content ↔ background message payloads.
//
// Type-only, and deliberately so: all halves ship in the same extension
// bundle, so this is a compile-time contract rather than a wire format. It
// lives outside popup/ because the background service worker is the side that
// produces every value in it — the popup and the content script only render
// what they are told.

import type { SelectionBarMode } from './utils/selectionBarMode'

/** Which rule refused a URL: the built-in scheme list, or an operator pattern. */
export type PopupBlockReason = 'default' | 'user'

/** The refusing rule, and the operator pattern behind it when there was one. */
export interface PopupBlock {
  reason: PopupBlockReason
  /** The matched Settings pattern; null for the built-in scheme list. */
  pattern: string | null
}

/** Current tab status, including the active case's persisted URL lookup. */
export interface PopupPageStatus {
  /** The tab's URL when the status was taken; null when it could not be read. */
  url: string | null
  /** Non-null when a capture of this URL would be refused before it starts. */
  blocked: PopupBlock | null
  /** A manual capture of this tab is between request and settle. */
  capturing: boolean
  /** The last successful manual capture of this exact URL in this tab. */
  lastCapture: { at: number; manifestIndex: number | null; format?: string } | null
  lookupFailed?: boolean
  /** Selector hits from the last scan of this URL; null when never scanned. */
  selectorSummary: { selectors: number; hits: number } | null
  /** Enabled selectors on the active case, across all its groups. */
  activeSelectorCount: number
  /**
   * The operator's ignore rules have reached this service worker at least once.
   *
   * They live only in worker memory and arrive with the first successful status
   * poll, so between a cold start and that poll the worker holds an empty list.
   * An empty list matches nothing, which would answer `blocked: null` for a URL
   * the operator has excluded. While this is false, `blocked` says nothing and
   * the popup must not offer a capture.
   */
  rulesLoaded: boolean
}

// --- In-page selection bar (#393) ------------------------------------------

/** The three actions the in-page selection bar offers. */
export type SelectionActionKind = 'selector' | 'tag' | 'quote'

/** Content → background: run one selection-bar action on the sender's tab. */
export interface SelectionActionRequest {
  type: 'SELECTION_ACTION'
  action: SelectionActionKind
  /**
   * For a Selector, the value the confirm step showed, which is stored as it is (#824). Otherwise
   * the selected passage, whitespace collapsed: what a Tag derives from.
   */
  text: string
  /**
   * The selected passage with its line breaks kept, from `selectionQuoteText`: a
   * Quote's body (#1003). The background trims both fields and refuses a Quote
   * whose `rawText` then fails `isQuoteTextOf(rawText, text)`.
   */
  rawText: string
}

/**
 * The background's answer to a SELECTION_ACTION request. `detail` and `error`
 * are operator-facing strings the bar renders verbatim.
 *
 * A failure is usually a refusal that acquired nothing — the attach routes
 * capture and attach in one transaction and refuse before acquiring on every
 * rejection they can foresee. The one exception is the 500 those routes raise
 * when a Capture was resolved or freshly ingested and the Tag or Note
 * creation then failed: the server names that Capture, and the id is carried
 * here rather than dropped, so the bar can tell the operator it exists. The
 * operator-facing account of whether that capture was fresh rides `error`
 * (worded by the background from the server's `captured` flag). `captureId`
 * absent is the assertion that nothing was created.
 */
export type SelectionActionResponse =
  | {
      ok: true
      detail: string
      /** True when the action auto-captured the page before attaching (#392). */
      captured: boolean
    }
  | {
      ok: false
      error: string
      /** The Capture stored before the attach failed; absent when none was. */
      captureId?: string
    }

/** The slice of GET_STATE the selection bar shows itself on. */
export interface SelectionBarState {
  connected: boolean
  activeCaseId: string | null
  selectionBar: SelectionBarMode
}

/** Options page → background: keep this browser's choice (#2954). Answered with `{ ok }`. */
export interface SetSelectionBarRequest {
  type: 'SET_SELECTION_BAR'
  mode: SelectionBarMode
}

/** The background's answer to a popup MANUAL_CAPTURE request. */
export interface ManualCaptureResponse {
  /** True once the capture is under way; false means nothing was sent. */
  started: boolean
  /** Non-null when the pre-filter refused the URL, so the popup can say why. */
  blocked: PopupBlock | null
  /**
   * Nothing was sent because the operator's ignore rules had not loaded yet, so
   * the pre-filter could not decide. Distinct from `blocked`: the rules may or
   * may not refuse this URL, and the worker declines to guess.
   */
  notReady: boolean
  /** Nothing was sent because a capture, Tag or Quote in this tab was already running (#963). */
  alreadyRunning?: true
}
