import {
  getStatus,
  getCaptureCard,
  setCaptureCardTag,
  captureLaunchedTab,
  sendMhtmlCapture,
  getActiveSelectors,
  createSelector,
  lookupCaptureByUrl,
  applyTagToUrl,
  createNoteOnUrl,
  type AttachCapturePayload
} from '@extension/utils/api'
import { relayFrontTab } from '@extension/relay'
import { storePairing } from '@extension/utils/pairing'
import {
  isSelectionBarMode,
  readSelectionBarMode,
  storeSelectionBarMode,
  type SelectionBarMode
} from '@extension/utils/selectionBarMode'
import { normalizeResponseHeaders, responseFactsForCapture } from '@extension/utils/headers'
import type { CachedResponse, CaptureResponseFacts } from '@extension/utils/headers'
import { removeInjectedBirdbrainUi } from '@extension/captureHygiene'
import { CaptureUiSuppressionError, createCaptureSuppression } from '@extension/captureSuppression'
import { protocolDiffers } from '@shared/companionPairing'
import {
  MANUAL_DEDUPE_WINDOW_MS,
  MAX_SCREENSHOT_BITMAP_BYTES,
  NO_OPERATOR_NAME
} from '@shared/constants'
import { matchIgnoredUrl } from '@shared/urlPatterns'
import {
  isActionableSelection,
  isQuoteTextOf,
  normalizeSelection,
  SELECTION_MAX_LENGTH,
  SELECTION_MIN_LENGTH,
  selectionQuoteText,
  selectionToTagName
} from '@shared/selectionKind'
import { canonicalizeUrl } from '@shared/urlCanonicalize'
import { extensionVersionOf } from '@shared/extensionVersion'
import {
  LAUNCHED_COMPANION_CALLS,
  type LaunchedCaptureResult,
  type LaunchedCompanionCalls
} from '@shared/launchedCompanion'
import type {
  CaptureCardDetails,
  ActiveSelectorsResult,
  ScreenshotKind,
  ScreenshotStatus,
  SelectorMatchInfo
} from '@shared/schemas'
import type { ScreenshotCut, StoredScreenshot } from '@extension/toast'
import type {
  ManualCaptureResponse,
  PopupBlock,
  PopupPageStatus,
  SelectionActionKind,
  SelectionActionResponse
} from '@extension/messages'

function saveAsMhtml(tabId: number): Promise<Blob> {
  return new Promise((resolve, reject) => {
    chrome.pageCapture.saveAsMHTML({ tabId }, (blob) => {
      if (chrome.runtime.lastError || !blob) {
        reject(new Error(chrome.runtime.lastError?.message || 'pageCapture failed'))
        return
      }
      resolve(blob)
    })
  })
}

// The first archive after the browser starts can come back with its file already gone, and the
// upload would then fail before it sends anything. A second archive has read each time this was
// measured, so one is taken, once.
async function captureMhtml(tabId: number): Promise<Blob> {
  const archive = await saveAsMhtml(tabId)
  try {
    await archive.slice(0, 1).arrayBuffer()
    return archive
  } catch (err) {
    console.warn('[Birdbrain] Page archive could not be read, taking it once more:', String(err))
    return saveAsMhtml(tabId)
  }
}

function getExtensionVersion(): string {
  return extensionVersionOf(chrome.runtime.getManifest())
}

function getUserAgentString(): string {
  return typeof navigator !== 'undefined' ? navigator.userAgent : ''
}

function getBrowserVersion(): string {
  const match = typeof navigator !== 'undefined' ? navigator.userAgent.match(/Chrome\/(\S+)/) : null
  return match ? 'Chrome/' + match[1] : ''
}

// Undefined when there is no text to read: the read failed, or the page has no body. A body whose
// text is empty gives '' (#2164).
async function getPlainTextFromTab(tabId: number): Promise<string | undefined> {
  try {
    const results = await chrome.scripting.executeScript({
      target: { tabId },
      func: () => document.body?.innerText
    })
    const text: unknown = results[0]?.result
    return typeof text === 'string' ? text : undefined
  } catch {
    return undefined
  }
}

// A screenshot path that reports it could not clear the page aborts the whole
// capture rather than just the screenshot: the MHTML collected in the same
// bracket is a snapshot of that same uncleaned page, and shipping it as an
// ordinary screenshot-less capture would store evidence that cannot be shown
// clean while telling the operator nothing (#386).
function pageNotCleanError(detail: unknown): CaptureUiSuppressionError {
  return new CaptureUiSuppressionError([detail ?? 'teardown failed'])
}

/**
 * A picture of the visible part of this tab. `captureVisibleTab` takes whatever tab is in front in
 * the window at that moment, so when the operator switches tabs the picture can be of another page.
 * It is refused when another tab came to the front while it was taken, even if this one is back.
 */
async function takeFrameOfTab(tabId: number, windowId: number): Promise<string> {
  let switched = false
  const onActivated = (active: { windowId: number }): void => {
    if (active.windowId === windowId) switched = true
  }
  chrome.tabs.onActivated.addListener(onActivated)
  try {
    const frame = chrome.tabs.captureVisibleTab(windowId, { format: 'png' })
    // The tab is checked after a refusal too: Chrome also refuses because the other tab is one the
    // extension has no permission for, and that passes when this tab is back.
    await frame.catch(() => {})
    const tab = await chrome.tabs.get(tabId)
    if (switched || !tab.active || tab.windowId !== windowId) {
      throw new Error('Another tab came to the front; the picture may be of that tab')
    }
    return await frame
  } finally {
    chrome.tabs.onActivated.removeListener(onActivated)
  }
}

async function captureScreenshot(tabId: number): Promise<Blob | undefined> {
  let windowId: number
  try {
    const tab = await chrome.tabs.get(tabId)
    if (!tab.active || tab.windowId === chrome.windows.WINDOW_ID_NONE) {
      return undefined
    }
    windowId = tab.windowId
  } catch {
    return undefined
  }
  // The viewport path is reached directly and as the fallback of the two
  // full-page paths, so it re-runs suppression immediately before its frame
  // (#386). Deliberately outside the catch below: a page that cannot be
  // cleared aborts the capture rather than dropping only the screenshot,
  // because the MHTML collected alongside it carries the same injected nodes.
  await prepareTabForCapture(tabId)
  try {
    const dataUrl = await takeFrameOfTab(tabId, windowId)
    const res = await fetch(dataUrl)
    return await res.blob()
  } catch (err) {
    console.warn('[Birdbrain] Viewport screenshot failed:', String(err))
    return undefined
  }
}

// The two full-page helpers fall back down ScreenshotKind's list rather than
// fail, so they report what they produced and the caller tells the operator
// when it is less than what was asked for (#1667). `cut` is set when either
// full-page kind stopped before the end of the page (#2336, #2896).
interface ScreenshotResult {
  blob: Blob | undefined
  kind: ScreenshotKind
  cut?: ScreenshotCut
}

const SCREENSHOT_KIND_RANK: Record<ScreenshotKind, number> = {
  scrolling: 3,
  'full-page': 2,
  viewport: 1,
  none: 0
}

const PRODUCED_SCREENSHOT_NOTE: Record<ScreenshotKind, string> = {
  scrolling: 'scrolling screenshot taken',
  'full-page': 'full-page screenshot taken',
  viewport: 'visible part of the page only',
  none: 'no screenshot taken'
}

function cutNote({ reachedHeight, pageHeight, frameFailed }: ScreenshotCut): string {
  const reached = reachedHeight.toLocaleString('en-US')
  const full = pageHeight.toLocaleString('en-US')
  const where = frameFailed ? 'cut where a picture failed' : 'cut at the size limit'
  return `partial screenshot: ${where}, ${reached} pixels down a ${full}-pixel page`
}

/**
 * How the screenshot taken falls short of the one asked for: a fallback, a cut,
 * or both. Undefined when it does not.
 */
function screenshotShortfallNote(
  requested: 'scrolling' | 'full-page',
  { kind, cut }: ScreenshotResult
): string | undefined {
  const taken = cut ? cutNote(cut) : PRODUCED_SCREENSHOT_NOTE[kind]
  if (SCREENSHOT_KIND_RANK[kind] < SCREENSHOT_KIND_RANK[requested]) {
    return `${requested} screenshot failed; ${taken}`
  }
  return cut ? taken : undefined
}

async function viewportFallback(tabId: number): Promise<ScreenshotResult> {
  const blob = await captureScreenshot(tabId)
  return { blob, kind: blob ? 'viewport' : 'none' }
}

async function captureFullPageScreenshot(tabId: number): Promise<ScreenshotResult> {
  try {
    const response = await chrome.tabs.sendMessage(tabId, {
      type: 'CAPTURE_FULL_PAGE',
      maxBytes: MAX_SCREENSHOT_BITMAP_BYTES
    })
    if (response?.screenshot) {
      const res = await fetch(response.screenshot)
      return { blob: await res.blob(), kind: 'full-page', cut: response.cut }
    }
    if (response?.suppressionFailed) throw pageNotCleanError(response.error)
    if (response?.error) {
      console.warn(
        '[Birdbrain] Full-page capture failed, falling back to viewport:',
        response.error
      )
    }
    return viewportFallback(tabId)
  } catch (err) {
    if (err instanceof CaptureUiSuppressionError) throw err
    console.warn('[Birdbrain] Full-page capture threw, falling back to viewport:', String(err))
    return viewportFallback(tabId)
  }
}

async function captureScrollingPageScreenshot(tabId: number): Promise<ScreenshotResult> {
  try {
    const response = await chrome.tabs.sendMessage(tabId, {
      type: 'CAPTURE_FULL_PAGE_SCROLLING',
      maxBytes: MAX_SCREENSHOT_BITMAP_BYTES,
      scrollTimeoutMs: 120_000
    })
    if (response?.screenshot) {
      const res = await fetch(response.screenshot)
      return { blob: await res.blob(), kind: 'scrolling', cut: response.cut }
    }
    if (response?.suppressionFailed) throw pageNotCleanError(response.error)
    if (response?.error) {
      console.warn(
        '[Birdbrain] Scrolling capture failed, falling back to full-page:',
        response.error
      )
    }
    // Fallback to non-scrolling full-page capture
    return captureFullPageScreenshot(tabId)
  } catch (err) {
    if (err instanceof CaptureUiSuppressionError) throw err
    console.warn('[Birdbrain] Scrolling capture threw, falling back to full-page:', String(err))
    return captureFullPageScreenshot(tabId)
  }
}

// URL patterns to ignore
const DEFAULT_IGNORE = [
  /^chrome:\/\//,
  /^chrome-extension:\/\//,
  /^about:/,
  /^devtools:/,
  /^data:/,
  /^file:/,
  /localhost:19845/
]

function matchesDefaultIgnore(url: string): boolean {
  return DEFAULT_IGNORE.some((pattern) => pattern.test(url))
}

const CONTEXT_MENU_PARENT_ID = 'birdbrain-parent'
const CONTEXT_MENU_FULL_PAGE_ID = 'birdbrain-capture-full-page'
const CONTEXT_MENU_SCROLLING_ID = 'birdbrain-capture-scrolling'
const SELECTOR_CONTEXT_MENU_ID = 'birdbrain-create-selector'
const TAG_CONTEXT_MENU_ID = 'birdbrain-tag-selection'
const QUOTE_CONTEXT_MENU_ID = 'birdbrain-quote-selection'

// One capture per tab (#963), shared by manual captures and selection Tags and
// Quotes, whatever case each targets. A second capture that overlaps refuses
// with a notice rather than queueing behind or joining the running one; the
// ruling on #963 gives why.
const captureRunningTabs = new Set<number>()
const CAPTURE_RUNNING_NOTICE =
  'Not captured: a capture, Tag or Quote in this tab is already running.'

// Manual captures in flight, tabId:caseId: what STOP_CAPTURE and the popup's
// "capturing" state read
const pendingManualCaptures = new Set<string>()
const cancelledManualCaptures = new Set<string>()
const uploadingManualCaptures = new Set<string>()
// Only the originating tab may act on a card; never accept arbitrary capture ids from page UI.
const captureCardByTab = new Map<number, CaptureCardDetails>()

function isCapturingTab(tabId: number): boolean {
  const prefix = `${tabId}:`
  for (const key of pendingManualCaptures) {
    if (key.startsWith(prefix)) return true
  }
  return false
}

// Recent worker captures supplement the persisted URL lookup.
const lastCaptureByTab = new Map<
  number,
  { url: string; at: number; manifestIndex: number | null }
>()
const selectorSummaryByTab = new Map<number, { url: string; selectors: number; hits: number }>()

// Capture-UI suppression (#379, #386): the single suppress/restore boundary
// every capture runs inside. While a tab is collecting frames nothing may
// inject UI into it — checkSelectorsOnTab bails and capture toasts are skipped
// — or a concurrent capture's MHTML/screenshots would pick the injected nodes
// up. Restore runs when the capture settles, including on the failure path.
const captureSuppression = createCaptureSuppression({
  suppress: prepareTabForCapture,
  restore: async (tabId) => {
    // Release the page-side latch (#393) before re-injecting anything.
    await releaseCaptureUiWhenIdle(tabId)
    await restoreSelectorHighlights(tabId)
    // A capture that settled while another was mid-frame had its toast held
    // back; the tab may be idle now that this one has released its slot.
    flushHeldToast(tabId)
  }
})

// Un-latches the page (#393) only when no capture on the tab is still
// collecting frames: the first of two concurrent captures to finish must not
// un-latch the page while the second is mid-frame. The check and the send run
// in one synchronous step, so a capture that opens later sends its
// PREPARE_FOR_CAPTURE after this release. Safe self-reference: it is only
// called after createCaptureSuppression has returned.
function releaseCaptureUiWhenIdle(tabId: number): Promise<void> {
  if (captureSuppression.isCollectingFrames(tabId)) return Promise.resolve()
  return chrome.tabs.sendMessage(tabId, { type: 'RELEASE_CAPTURE_UI' }).then(
    () => {},
    () => {}
  )
}

// Progress toasts are dropped while the tab is collecting frames: showing one
// would inject it into another capture's frames, and by the time the tab is
// idle it no longer describes anything.
function sendToastWhenCaptureIdle(tabId: number, message: Record<string, unknown>): void {
  if (captureSuppression.isCollectingFrames(tabId)) return
  deliverToast(tabId, message).catch(() => {})
}

// How a capture ended is the operator's only signal that it succeeded or
// failed, so it is held rather than dropped and delivered once the tab goes
// idle. One held message per tab, latest wins: the toast is a single element
// that each message overwrites anyway.
const heldToastByTab = new Map<number, Record<string, unknown>>()

function sendCaptureOutcomeToast(tabId: number, message: Record<string, unknown>): void {
  if (captureSuppression.isCollectingFrames(tabId)) {
    heldToastByTab.set(tabId, message)
    return
  }
  // Anything already held belongs to a capture that settled earlier and is
  // left for the flush below, so a failure is not overwritten by a later
  // capture's success.
  void deliverOutcomeToast(tabId, message)
}

function flushHeldToast(tabId: number): void {
  if (captureSuppression.isCollectingFrames(tabId)) return
  const message = heldToastByTab.get(tabId)
  if (!message) return
  heldToastByTab.delete(tabId)
  void deliverOutcomeToast(tabId, message)
}

// --- Pages without a content script (#2890) ---
//
// Chrome runs content.js when a page loads. A page that was open before the extension was
// installed, updated or reloaded has none that this worker can reach, so it could show no toast
// and take no full-page screenshot until the operator refreshed it. The worker starts the script
// there when a capture or a toast needs it.

/** What tabs.sendMessage rejects with when nothing in the page listens. */
const NO_RECEIVER = /Receiving end does not exist/

const contentScriptStarts = new Map<number, Promise<void>>()

// Shared by every message that waits for the same page, so that they reach it in the order sent.
function startContentScript(tabId: number): Promise<void> {
  const running = contentScriptStarts.get(tabId)
  if (running) return running
  const target = { tabId }
  const start = (async () => {
    // The elements an earlier copy of the script added to the page go first: the new copy's own
    // teardown does not know the earlier copy's style host. The selection stays, for the new copy to
    // hold. A page element that a capture cut off by a reload left moved is not put back (#2895).
    await chrome.scripting.executeScript({ target, func: removeInjectedBirdbrainUi, args: [true] })
    // Tells the new copy that an earlier one can still be scrolling the page: see content.ts.
    await chrome.scripting.executeScript({
      target,
      func: () => {
        ;(globalThis as { birdbrainStartedLate?: true }).birdbrainStartedLate = true
      }
    })
    await chrome.scripting.executeScript({ target, files: ['content.js'] })
  })().finally(() => contentScriptStarts.delete(tabId))
  contentScriptStarts.set(tabId, start)
  return start
}

/**
 * Sends a message to a tab's content script, and starts the script first where the page has none.
 * `stillWanted` is asked again after a start, because a capture can open meanwhile; the message is
 * then not sent, and the answer is false.
 */
async function sendStartingScript(
  tabId: number,
  message: Record<string, unknown>,
  stillWanted: () => boolean = () => true
): Promise<{ sent: boolean; response?: unknown }> {
  const starting = contentScriptStarts.get(tabId)
  if (!starting) {
    try {
      return { sent: true, response: await chrome.tabs.sendMessage(tabId, message) }
    } catch (err) {
      if (!NO_RECEIVER.test(String(err))) throw err
    }
  }
  await startContentScript(tabId)
  if (!stillWanted()) return { sent: false }
  return { sent: true, response: await chrome.tabs.sendMessage(tabId, message) }
}

/** False when a capture began to collect frames first, and the toast was not shown. */
async function deliverToast(tabId: number, message: Record<string, unknown>): Promise<boolean> {
  const { sent } = await sendStartingScript(
    tabId,
    message,
    () => !captureSuppression.isCollectingFrames(tabId)
  )
  return sent
}

async function deliverOutcomeToast(tabId: number, message: Record<string, unknown>): Promise<void> {
  let shown: boolean
  try {
    shown = await deliverToast(tabId, message)
  } catch {
    showOutcomeOnIcon(tabId, message)
    return
  }
  if (shown) clearIconOutcome(tabId)
  // One held since this one was sent is newer, and stays.
  else if (!heldToastByTab.has(tabId)) heldToastByTab.set(tabId, message)
}

// Where a page cannot show how a capture ended, the toolbar icon does, for that tab alone: a badge,
// and the text as its tooltip. Chrome drops both when the tab goes to another page.
function showOutcomeOnIcon(tabId: number, message: Record<string, unknown>): void {
  const card = message.card as CaptureCardDetails | undefined
  const title = [card && `Captured to ${card.caseName}`, message.message].filter(Boolean).join('. ')
  const succeeded = message.status === 'success'
  // Each rejects when the tab has closed, and then there is no icon to show it on.
  void Promise.all([
    chrome.action.setBadgeText({ tabId, text: succeeded ? '✓' : '!' }),
    chrome.action.setBadgeBackgroundColor({ tabId, color: succeeded ? '#22c55e' : '#f59e0b' }),
    chrome.action.setTitle({ tabId, title })
  ]).catch(() => {})
}

function clearIconOutcome(tabId: number): void {
  void Promise.all([
    chrome.action.setBadgeText({ tabId }),
    chrome.action.setTitle({ tabId, title: chrome.runtime.getManifest().name })
  ]).catch(() => {})
}

async function prepareTabForCapture(tabId: number): Promise<void> {
  try {
    const { response } = (await sendStartingScript(tabId, { type: 'PREPARE_FOR_CAPTURE' })) as {
      response?: { ok?: boolean; failures?: string[] }
    }
    if (response?.ok === true) return
    console.warn('[Birdbrain] In-page suppression incomplete:', response?.failures)
  } catch (err) {
    console.warn('[Birdbrain] No content script to prepare the page:', String(err))
  }
  // Reached when the content script is unreachable or could not clear its own
  // UI. Execute the cleanup from the current extension before collecting
  // evidence; if this also fails, the rejection aborts the capture rather than
  // capturing DOM whose cleanliness cannot be established.
  await chrome.scripting.executeScript({
    target: { tabId },
    func: removeInjectedBirdbrainUi
  })
}

// Puts back the selector highlights suppression stripped. Runs on the error
// path too, so a failed capture never leaves the page unhighlighted. The tab's
// URL is re-read rather than reused from capture time: the tab may have
// navigated during the capture, and the ignore-pattern checks must run against
// the page that is there now. checkSelectorsOnTab bails while any capture on
// the tab is still collecting frames, so a concurrent capture never has marks
// re-injected under its snapshot.
async function restoreSelectorHighlights(tabId: number): Promise<void> {
  if (activeSelectors.length === 0) return
  try {
    const tab = await chrome.tabs.get(tabId)
    if (tab.url) await checkSelectorsOnTab(tabId, tab.url)
  } catch {
    // The tab may have closed during the capture — nothing left to restore
  }
}

// --- Response capture (#119 headers, #797 status) ---
// Cache the latest main_frame response per tab so the capture paths can attach
// what it said. Keyed by tabId; we store the URL alongside the headers and
// status and only hand them to a capture when the URL still matches, guarding
// against a tab that navigated away between onHeadersReceived and the capture
// call. A redirect is a fresh main_frame request, so what is cached here is
// always the response that served the page the tab is showing.
const responseHeadersByTab = new Map<number, CachedResponse>()

chrome.webRequest.onHeadersReceived.addListener(
  (details) => {
    if (details.tabId < 0) return undefined
    responseHeadersByTab.set(details.tabId, {
      url: details.url,
      headers: normalizeResponseHeaders(details.responseHeaders),
      // The real status of the response whose bytes are about to be captured.
      // Until R7 every capture request carried a hard-coded 200, which the app
      // now anchors into the signed manifest entry — so a guess here would be a
      // false provenance claim rather than a cosmetic default.
      status: details.statusCode
    })
    return undefined
  },
  { urls: ['http://*/*', 'https://*/*'], types: ['main_frame'] },
  ['responseHeaders']
)

// Clear a tab's cached headers on navigation start so we never attach stale
// headers from a previous page to a capture of the new one.
chrome.webRequest.onBeforeRequest.addListener(
  (details) => {
    if (details.tabId < 0) return undefined
    responseHeadersByTab.delete(details.tabId)
    return undefined
  },
  { urls: ['http://*/*', 'https://*/*'], types: ['main_frame'] }
)

chrome.tabs.onRemoved.addListener((tabId) => {
  responseHeadersByTab.delete(tabId)
  heldToastByTab.delete(tabId)
  lastCaptureByTab.delete(tabId)
  captureCardByTab.delete(tabId)
  selectorSummaryByTab.delete(tabId)
})

// The headers and status a capture may attest for a tab, from the cached
// response for the URL being captured; empty when the cache holds another
// page's response (nothing anchored rather than something wrong).
function getResponseFactsForCapture(tabId: number, url: string): CaptureResponseFacts {
  return responseFactsForCapture(responseHeadersByTab.get(tabId), url)
}

let connected = false
// The app launched this browser and takes every Capture in it (#2951).
let launchedBrowser = false
let sessionActive = false
let captureCount = 0

// Selector state
let activeSelectors: ActiveSelectorsResult = []
let availableCases: Array<{ id: string; name: string }> = []
let activeCaseId: string | null = null
let userIgnoredPatterns: string[] = []
// The ignore rules live only here, and only from the first successful poll
// onwards. Before that the list is empty, and an empty list matches nothing —
// so every URL would read as allowed. Nothing that refuses a capture may run
// while this is false; see PopupPageStatus.rulesLoaded.
let ignoreRulesLoaded = false
let captureScreenshotsEnabled = true

// --- Connection management ---

// Scan whichever tab the operator is looking at right now. The passive scan
// runs on page load, so anything that changes what a scan would say without the
// page reloading has to ask for one: the active case changing, and a capture
// session starting (#682).
function rescanActiveTab(): void {
  if (activeSelectors.length === 0) return
  chrome.tabs.query({ active: true, currentWindow: true }, (tabs) => {
    const activeTab = tabs[0]
    if (activeTab?.id && activeTab.url) {
      checkSelectorsOnTab(activeTab.id, activeTab.url)
    }
  })
}

// What the app's status named, for a click that files into the Case it names.
type StatusRead = {
  connected: boolean
  paired: boolean
  mismatched: boolean
  activeCaseId: string | null
  // True only when the app says that no Operator name is saved (#2748). An app from before that
  // answer says nothing, and it decides once it has the Capture.
  noOperatorName: boolean
}

// The app is running and answers this browser nothing (#2379): the two are not paired, or they speak
// different versions. So everything last read from it goes, and the menu items with it. Pairing
// again reads the Case as a changed one.
function forgetApp(): void {
  connected = false
  sessionActive = false
  activeCaseId = null
  availableCases = []
  activeSelectors = []
  updateIcon('disconnected')
  setMenusEnabled(false)
}

function setMenusEnabled(enabled: boolean): void {
  chrome.contextMenus.update(CONTEXT_MENU_PARENT_ID, { enabled }).catch(() => {})
  chrome.contextMenus.update(SELECTOR_CONTEXT_MENU_ID, { enabled }).catch(() => {})
  chrome.contextMenus.update(TAG_CONTEXT_MENU_ID, { enabled }).catch(() => {})
  chrome.contextMenus.update(QUOTE_CONTEXT_MENU_ID, { enabled }).catch(() => {})
}

// How many pairings the app has put in this worker itself (`birdbrainLaunched` below).
let pairingsStored = 0

// `onAnswered` hears the status as soon as it is read, before the selector list is asked for.
async function checkStatus(onAnswered?: (answer: StatusRead) => void): Promise<void> {
  const pairing = pairingsStored
  try {
    const status = await getStatus()
    // Asked under the pairing the app has just replaced, so it says nothing about this one.
    if (pairing !== pairingsStored) return
    if (!status.paired) {
      const mismatched = protocolDiffers(status)
      onAnswered?.({
        connected: false,
        paired: false,
        mismatched,
        activeCaseId: null,
        noOperatorName: false
      })
      forgetApp()
      return
    }
    const wasConnected = connected
    const wasSessionActive = sessionActive
    const previousCaseId = activeCaseId
    connected = status.running
    launchedBrowser = status.launchedBrowser === true
    sessionActive = status.sessionActive
    captureCount = status.captureCount
    availableCases = status.cases || []
    activeCaseId = status.activeCase?.id || null
    // The effective list for the active case (#400): global plus that case's
    // exclusions, or the case's alone under 'override'. Falls back to the
    // global list so an older server degrades to global-only filtering rather
    // than to none. Advisory either way — the server is the enforcement point.
    userIgnoredPatterns = status.effectiveIgnoredUrlPatterns || status.ignoredUrlPatterns || []
    ignoreRulesLoaded = true
    captureScreenshotsEnabled = status.captureScreenshots !== false
    onAnswered?.({
      connected: status.running,
      paired: true,
      mismatched: false,
      activeCaseId: status.activeCase?.id || null,
      noOperatorName: status.operatorNameSaved === false
    })

    if (connected && !wasConnected) {
      updateIcon('connected')
    } else if (!connected && wasConnected) {
      updateIcon('disconnected')
    }

    if (sessionActive) {
      updateIcon('active')
      chrome.action.setBadgeText({ text: String(captureCount) })
    } else if (connected) {
      updateIcon('connected')
      chrome.action.setBadgeText({ text: '' })
    }

    // Fetch active selectors whenever connected
    if (connected) {
      try {
        activeSelectors = await getActiveSelectors()
      } catch {
        activeSelectors = []
      }
    } else {
      activeSelectors = []
    }

    // If active case changed, clear old highlights and re-scan active tab
    const caseChanged = connected && activeCaseId !== previousCaseId
    if (caseChanged) {
      // The cached per-tab match summaries counted the previous case's
      // selectors, so the popup would otherwise attribute them to the new one.
      selectorSummaryByTab.clear()
      // Same reason, and it matters more: a manifest index is meaningful only
      // inside the case directory that produced it. Left in place, the popup
      // would report "captured, index #36" under the new case's name and the
      // operator would skip a page that case does not have.
      lastCaptureByTab.clear()
      // Clear highlights on all tabs
      chrome.tabs.query({}, (tabs) => {
        for (const t of tabs) {
          if (t.id) {
            chrome.tabs.sendMessage(t.id, { type: 'CLEAR_HIGHLIGHTS' }).catch(() => {})
          }
        }
      })

      // Re-scan the active tab with new case's selectors
      if (activeCaseId) rescanActiveTab()
    }

    // Starting a session does not reload the tab the operator is already on, so
    // the page-load scan never fires for it and the popup's match-summary line
    // stays blank until the operator navigates (#682, #387 AC4). Scan on the
    // session's false-to-true edge instead. Skipped when the case changed in the
    // same poll, because that branch has just scanned the same tab.
    //
    // The app starts a session over IPC, so nothing tells the worker: it finds
    // out on the next ALARM_STATUS_CHECK poll below, whose 30 s period is the
    // MV3 floor. The line therefore trails the app by up to that long, which is
    // accepted for this round rather than adding a push signal.
    if (!caseChanged && connected && sessionActive && !wasSessionActive) {
      rescanActiveTab()
    }

    // Update context menu enabled state
    setMenusEnabled(connected && !!activeCaseId)
  } catch {
    if (pairing !== pairingsStored) return
    connected = false
    sessionActive = false
    updateIcon('disconnected')
  }
}

// How long a click waits for the app's status before it is refused.
const CLICK_STATUS_MS = 10_000

type StatusRefusal = 'unanswered' | 'mismatched' | 'not-paired'
type ClickRefusal = StatusRefusal | 'no-case'
type ClickTarget = { caseId: string; noOperatorName: boolean }

// The app's status, asked for at a click. The copy the 30 s alarm keeps can be out of date, and
// nothing tells the worker about a change made in the app.
async function statusAtClick(): Promise<StatusRead | { refusal: StatusRefusal }> {
  let answer: StatusRead | undefined
  let timer: ReturnType<typeof setTimeout> | undefined
  const timeUp = new Promise<void>((resolve) => {
    timer = setTimeout(resolve, CLICK_STATUS_MS)
  })
  // A status that answered within the limit stands, even when the selector list the check
  // asks for next is still outstanding there.
  await Promise.race([checkStatus((read) => (answer = read)), timeUp])
  clearTimeout(timer)
  if (!answer) return { refusal: 'unanswered' }
  if (answer.mismatched) return { refusal: 'mismatched' }
  if (!answer.paired) return { refusal: 'not-paired' }
  return answer
}

// The Case a right-click item or a selection-bar button files into (#2516). Selectors need no
// Operator name, so a missing one is for the caller to refuse, before it starts a Capture.
async function activeCaseAtClick(): Promise<ClickTarget | { refusal: ClickRefusal }> {
  const read = await statusAtClick()
  if ('refusal' in read) return read
  if (!read.connected || !read.activeCaseId) return { refusal: 'no-case' }
  return { caseId: read.activeCaseId, noOperatorName: read.noOperatorName }
}

const CLICK_REFUSAL_REASON: Record<ClickRefusal, string> = {
  unanswered: 'Birdbrain did not answer',
  mismatched:
    "the Companion's version does not match Birdbrain. " +
    'Reload Birdbrain Capture at chrome://extensions',
  'not-paired': 'this browser is not paired with Birdbrain',
  'no-case': 'no case is active in Birdbrain'
}

// Poll for status using chrome.alarms for MV3 service worker persistence.
// MV3 enforces a minimum repeating alarm period of 0.5 minutes (30 s);
// values below that are silently clamped by Chrome.
const ALARM_STATUS_CHECK = 'birdbrain-status-check'

// Initial check on startup
checkStatus()

// Set up alarm for periodic status checks (30 s — the MV3 minimum)
chrome.alarms.get(ALARM_STATUS_CHECK, (existing) => {
  if (!existing) {
    chrome.alarms.create(ALARM_STATUS_CHECK, { periodInMinutes: 0.5 })
  }
})

// Handle alarm to check status
chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name === ALARM_STATUS_CHECK) {
    checkStatus()
  }
})

// --- Context menu for manual capture ---

function createMenus(selectionBar: SelectionBarMode): void {
  // The app can have answered before the items exist, and nothing would then turn them on.
  const enabled = connected && !!activeCaseId
  chrome.contextMenus.create({
    id: CONTEXT_MENU_PARENT_ID,
    title: 'Birdbrain',
    contexts: ['page'],
    enabled
  })
  chrome.contextMenus.create({
    id: CONTEXT_MENU_FULL_PAGE_ID,
    parentId: CONTEXT_MENU_PARENT_ID,
    title: 'Capture Full Page',
    contexts: ['page']
  })
  chrome.contextMenus.create({
    id: CONTEXT_MENU_SCROLLING_ID,
    parentId: CONTEXT_MENU_PARENT_ID,
    title: 'Capture Full Page (Scrolling)',
    contexts: ['page']
  })
  chrome.contextMenus.create({
    id: SELECTOR_CONTEXT_MENU_ID,
    title: 'Create Selector from Selection',
    contexts: ['selection'],
    enabled
  })
  // Chrome puts two or more items for one selection in a submenu, a click further away. So these
  // two are there only while the page does not offer them (#2954).
  if (selectionBar !== 'off') return
  chrome.contextMenus.create({
    id: TAG_CONTEXT_MENU_ID,
    title: 'Tag Page with Selection',
    contexts: ['selection'],
    enabled
  })
  chrome.contextMenus.create({
    id: QUOTE_CONTEXT_MENU_ID,
    title: 'Save Selection as Quote',
    contexts: ['selection'],
    enabled
  })
}

let menusBuilt: Promise<void> = Promise.resolve()

// One build at a time: two at once would each create every item.
function rebuildMenus(): Promise<void> {
  menusBuilt = menusBuilt.then(async () => {
    const selectionBar = await readSelectionBarMode()
    await new Promise<void>((resolve) => {
      chrome.contextMenus.removeAll(() => {
        createMenus(selectionBar)
        resolve()
      })
    })
  })
  return menusBuilt
}

// A launched browser loads the extension anew each time, and keeps the items of a Persona's last
// launch, so those go first.
chrome.runtime.onInstalled.addListener(() => void rebuildMenus())

// Creates a Selector from `pattern` as given, then re-fetches selectors and
// re-highlights the page. The context menu passes the selected text on one click
// (R8); the in-page selection bar passes the value its confirm step showed (#824).
// Each caller renders the outcome its own way (toast versus inline bar).
async function createSelectorFromSelection(
  tabId: number,
  url: string,
  caseId: string,
  pattern: string
): Promise<void> {
  // Derive label from page hostname
  let label: string | undefined
  try {
    label = `from ${new URL(url).hostname}`
  } catch {
    // Invalid URL, skip label
  }

  await createSelector({ caseId, pattern, label })

  // Re-fetch selectors and rehighlight current page
  try {
    activeSelectors = await getActiveSelectors()
    checkSelectorsOnTab(tabId, url)
  } catch {
    // Non-critical — highlights will appear on next page load
  }
}

function selectorFailureMessage(err: unknown): string {
  let message = 'Failed to create selector'
  if (err && typeof err === 'object' && 'status' in err) {
    const apiErr = err as { status: number; detail: string }
    if (apiErr.status === 400) message = `Selector rejected: ${apiErr.detail}`
    else if (apiErr.status === 404) message = 'Case not found'
  } else if (err instanceof TypeError) {
    message = "Can't reach the Birdbrain app. Is it running?"
  }
  return message
}

// `selectionText` comes without the page's line breaks, which a Quote keeps (#1003), so the passage
// is read from the page. One that no longer matches the click is not used.
async function selectionAsLaidOut(
  tabId: number,
  frameId: number | undefined,
  text: string
): Promise<string> {
  try {
    const [read] = await chrome.scripting.executeScript({
      target: { tabId, frameIds: [frameId ?? 0] },
      func: () => window.getSelection()?.toString()
    })
    const quoteText = selectionQuoteText(String(read?.result ?? ''))
    if (isQuoteTextOf(quoteText, text)) return quoteText
  } catch {
    // The frame lets no extension run a script in it, or has gone.
  }
  return text
}

// Tag and Quote from the right-click menu, while the page shows no bar (#2954). They do what the
// bar's buttons do, with the bar's limits on the text, and answer in a toast. Text in a frame counts
// as the page's, as it does for the Selector item.
async function attachFromMenu(
  action: Exclude<SelectionActionKind, 'selector'>,
  info: chrome.contextMenus.OnClickData,
  tabId: number,
  url: string
): Promise<void> {
  const text = normalizeSelection(info.selectionText ?? '')
  if (!isActionableSelection(text)) {
    sendCaptureOutcomeToast(tabId, {
      type: 'UPDATE_CAPTURE_TOAST',
      status: 'error',
      message: `Nothing attached: select ${SELECTION_MIN_LENGTH} to ${SELECTION_MAX_LENGTH} characters, not only punctuation.`
    })
    return
  }
  const message = action === 'tag' ? 'Tagging page...' : 'Saving quote...'
  sendToastWhenCaptureIdle(tabId, { type: 'SHOW_CAPTURE_TOAST', status: 'capturing', message })
  sendToastWhenCaptureIdle(tabId, { type: 'UPDATE_CAPTURE_TOAST', status: 'capturing', message })
  const rawText = action === 'quote' ? await selectionAsLaidOut(tabId, info.frameId, text) : text
  const outcome = await handleSelectionAction(tabId, url, action, text, rawText)
  sendCaptureOutcomeToast(tabId, {
    type: 'UPDATE_CAPTURE_TOAST',
    status: outcome.ok ? 'success' : 'error',
    message: outcome.ok ? outcome.detail : outcome.error
  })
}

chrome.contextMenus.onClicked.addListener(async (info, tab) => {
  if (info.menuItemId === TAG_CONTEXT_MENU_ID || info.menuItemId === QUOTE_CONTEXT_MENU_ID) {
    if (!tab?.id || !tab.url) return
    const action = info.menuItemId === TAG_CONTEXT_MENU_ID ? 'tag' : 'quote'
    await attachFromMenu(action, info, tab.id, tab.url)
    return
  }

  if (info.menuItemId === SELECTOR_CONTEXT_MENU_ID) {
    if (!tab?.id || !tab.url) return

    const selectedText = info.selectionText?.trim()
    if (!selectedText) return

    sendToastWhenCaptureIdle(tab.id, {
      type: 'SHOW_CAPTURE_TOAST',
      status: 'capturing',
      message: 'Creating selector...'
    })
    sendToastWhenCaptureIdle(tab.id, {
      type: 'UPDATE_CAPTURE_TOAST',
      status: 'capturing',
      message: 'Creating selector...'
    })
    const target = await activeCaseAtClick()
    if ('refusal' in target) {
      sendToastWhenCaptureIdle(tab.id, {
        type: 'UPDATE_CAPTURE_TOAST',
        status: 'error',
        message: `Selector not created — ${CLICK_REFUSAL_REASON[target.refusal]}`
      })
      return
    }
    try {
      await createSelectorFromSelection(tab.id, tab.url, target.caseId, selectedText)

      sendToastWhenCaptureIdle(tab.id, {
        type: 'UPDATE_CAPTURE_TOAST',
        status: 'success',
        message: 'Selector created'
      })
    } catch (err) {
      console.error('[Birdbrain] Create selector failed:', err)

      sendToastWhenCaptureIdle(tab.id, {
        type: 'UPDATE_CAPTURE_TOAST',
        status: 'error',
        message: selectorFailureMessage(err)
      })
    }
    return
  }

  if (
    info.menuItemId !== CONTEXT_MENU_FULL_PAGE_ID &&
    info.menuItemId !== CONTEXT_MENU_SCROLLING_ID
  )
    return
  if (!tab?.id || !tab.url) return

  // Asked even when the copy says the app is not running: a worker started for
  // this click has not heard from the app yet.
  const target = await activeCaseAtClick()
  if ('refusal' in target) {
    sendCaptureOutcomeToast(tab.id, {
      type: 'UPDATE_CAPTURE_TOAST',
      status: 'error',
      message: `Not captured — ${CLICK_REFUSAL_REASON[target.refusal]}`
    })
    return
  }
  // Read after the check, which loaded the ignore rules from its answer. A status check
  // already in flight can replace them first; they are advisory either way (see checkStatus).
  if (blockedCaptureReason(tab.url) !== null) return
  if (target.noOperatorName) {
    sendCaptureOutcomeToast(tab.id, {
      type: 'UPDATE_CAPTURE_TOAST',
      status: 'error',
      message: NO_OPERATOR_NAME
    })
    return
  }

  const scrolling = info.menuItemId === CONTEXT_MENU_SCROLLING_ID
  manualCaptureTab(tab.id, tab.url, target.caseId, scrolling)
})

// --- Capture orchestration ---

// Same matcher the capture server runs, so a URL this side skips is the one the
// server would refuse. Regex literals use the platform RegExp here: the service
// worker has no vm sandbox, and a runaway pattern stalls only the extension,
// not the app. The cost is that this side has no timeout where the server does,
// so a pattern that exhausts the server's budget is skipped here and accepted
// there — see matchIgnoredUrl.
//
// THE seam: this is the only function in the extension that reads the
// operator's ignore patterns, and every route that needs an answer asks it —
// the context-menu capture handler above, the popup's MANUAL_CAPTURE message
// and its page-status query, and checkSelectorsOnTab, all through
// blockedCaptureReason below. Anything that widens or narrows the list (the
// per-case exclusions of #400) changes it here and nowhere else; in particular
// the popup never matches patterns itself, it asks.
//
// It returns the matched pattern rather than a boolean because every caller
// that blocks something also has to say which rule did it — the server's 403
// names the pattern for the same reason — and a second lookup for the text
// would be a second place patterns are read.
function isIgnoredByUser(url: string): string | null {
  return matchIgnoredUrl(url, userIgnoredPatterns)
}

// Why a capture of `url` would be refused before it is attempted, or null when
// nothing refuses it. The built-in scheme list is reported without a pattern —
// it is not an operator rule and there is nothing useful to name.
function blockedCaptureReason(url: string): PopupBlock | null {
  if (matchesDefaultIgnore(url)) return { reason: 'default', pattern: null }
  const pattern = isIgnoredByUser(url)
  return pattern === null ? null : { reason: 'user', pattern }
}

// The synchronous worker view supplements the authenticated stored lookup below.
function pageStatusForTab(tabId: number, url: string | undefined): PopupPageStatus {
  const activeSelectorCount = activeSelectors.reduce((sum, g) => sum + g.selectors.length, 0)
  if (!url) {
    return {
      url: null,
      blocked: null,
      capturing: false,
      lastCapture: null,
      selectorSummary: null,
      activeSelectorCount,
      rulesLoaded: ignoreRulesLoaded
    }
  }
  // Both caches are keyed by tab but matched on URL: a tab that navigated away
  // must not inherit the previous page's capture record or match counts.
  const lastCapture = lastCaptureByTab.get(tabId)
  const summary = selectorSummaryByTab.get(tabId)
  return {
    url,
    blocked: blockedCaptureReason(url),
    capturing: isCapturingTab(tabId),
    lastCapture:
      lastCapture?.url === url
        ? { at: lastCapture.at, manifestIndex: lastCapture.manifestIndex }
        : null,
    selectorSummary:
      summary?.url === url ? { selectors: summary.selectors, hits: summary.hits } : null,
    activeSelectorCount,
    rulesLoaded: ignoreRulesLoaded
  }
}

// The app's refusal is a sentence ("Ignored by your rule ‹pattern›"); here it follows a colon.
function ignoredDetail(detail: string): string {
  return detail.replace(/^Ignored /, 'ignored ')
}

// --- In a browser the app launched (#2951) ---
//
// The app holds the debugging connection and records each tab, so it takes every Capture there: one
// taken here as well would put this extension's own scrolling and requests in the app's record. The
// Capture Server refuses one from here for the same reason. The app calls `clear` before it reads a
// page, its own Captures included, and `release` once it has read it.

async function targetIdOf(tabId: number): Promise<string> {
  const targets = await chrome.debugger.getTargets()
  const target = targets.find((entry) => entry.type === 'page' && entry.tabId === tabId)
  if (!target) throw new Error('This tab has no debugging target')
  return target.id
}

async function captureThroughApp(
  tabId: number,
  caseId: string,
  scrollToLoad: boolean
): Promise<LaunchedCaptureResult> {
  const targetId = await targetIdOf(tabId)
  const stored = await captureLaunchedTab({ caseId, targetId, scrollToLoad })
  lastCaptureByTab.set(tabId, { url: stored.url, at: Date.now(), manifestIndex: null })
  return stored
}

// What ends the bracket of each page the app is reading, by target id.
const readByApp = new Map<string, () => void>()

const launchedCalls: LaunchedCompanionCalls = {
  async pair(pairing) {
    await storePairing(pairing)
    pairingsStored += 1
    launchedBrowser = false
    await checkStatus()
    if (!launchedBrowser) throw new Error('Birdbrain did not answer this pairing')
  },

  async clear(targetId) {
    const targets = await chrome.debugger.getTargets()
    const tabId = targets.find((target) => target.id === targetId)?.tabId
    if (tabId === undefined) throw new Error('No tab has this debugging target')
    let release = (): void => {}
    const read = new Promise<void>((resolve) => (release = resolve))
    // Set before the page is cleared, so a release that comes first is not lost.
    launchedCalls.release(targetId)
    readByApp.set(targetId, release)
    await new Promise<void>((cleared, notCleared) => {
      captureSuppression
        .withSuppression(tabId, ({ collectFrames }) =>
          collectFrames(() => {
            cleared()
            return read
          })
        )
        // A page the browser lets no extension script holds nothing of this one's, and cannot.
        .catch((error: unknown) =>
          chrome.scripting.executeScript({ target: { tabId }, func: () => {} }).then(
            () => notCleared(error),
            () => cleared()
          )
        )
    })
  },

  async release(targetId) {
    readByApp.get(targetId)?.()
    readByApp.delete(targetId)
  }
}
Object.assign(globalThis, { [LAUNCHED_COMPANION_CALLS]: launchedCalls })

async function manualCaptureTab(
  tabId: number,
  url: string,
  caseId: string,
  scrolling: boolean = false
): Promise<void> {
  if (captureRunningTabs.has(tabId)) {
    sendCaptureOutcomeToast(tabId, {
      type: 'UPDATE_CAPTURE_TOAST',
      status: 'skipped',
      message: CAPTURE_RUNNING_NOTICE
    })
    return
  }
  captureRunningTabs.add(tabId)
  const key = `${tabId}:${caseId}`
  pendingManualCaptures.add(key)
  let card: CaptureCardDetails | undefined
  let outcome: Record<string, unknown> | undefined
  let navigatedAway = false
  try {
    if (launchedBrowser) {
      // A stop cannot reach the app, so it is told that the Capture is already saving.
      uploadingManualCaptures.add(key)
      const { captureId } = await captureThroughApp(tabId, caseId, scrolling)
      const stored = await getCaptureCard(caseId, captureId).catch(() => undefined)
      if (stored) captureCardByTab.set(tabId, stored)
      sendCaptureOutcomeToast(tabId, {
        type: 'UPDATE_CAPTURE_TOAST',
        status: 'success',
        ...(stored ? { card: stored, scrolling } : { message: 'Captured' })
      })
      return
    }
    // The whole capture runs inside the suppression boundary: injected
    // extension UI (toast, selector highlights) is stripped before any frame or
    // DOM snapshot is taken — otherwise the toast is baked into the screenshots
    // and every injected node is serialised into the MHTML — and restored when
    // the capture settles. Toasts are deferred until the frames are collected.
    await captureSuppression.withSuppression(tabId, async ({ collectFrames }) => {
      const { frames, lastOnTab } = await collectFrames(() => {
        const archive = captureMhtml(tabId)
        return Promise.all([
          archive,
          chrome.tabs.get(tabId),
          getPlainTextFromTab(tabId),
          // Not until the archive is in: the screenshot scrolls the page and repositions its
          // fixed elements, and a second archive taken meanwhile would store them that way.
          captureScreenshotsEnabled
            ? archive.then(() =>
                scrolling ? captureScrollingPageScreenshot(tabId) : captureFullPageScreenshot(tabId)
              )
            : Promise.resolve(undefined)
        ])
      })
      const [mhtmlBlob, tab, textContent, shot] = frames
      const shortfallNote =
        shot && screenshotShortfallNote(scrolling ? 'scrolling' : 'full-page', shot)

      // The last capture to finish collecting frames owns the upload toast.
      if (lastOnTab) sendToastWhenCaptureIdle(tabId, { type: 'SHOW_CAPTURE_TOAST' })
      // A capture refused while these frames were taken says so now, during
      // the upload, rather than when this capture's own outcome replaces it.
      flushHeldToast(tabId)

      // `url` was read by the caller before the bracket opened. The same
      // two-sample, canonical check as the ingest branch of
      // handleSelectionAction, whose comment explains both samples. The stop
      // check follows the read so a stop sent during it still lands.
      const settledTab = await chrome.tabs.get(tabId)
      if (cancelledManualCaptures.has(key)) return
      if (
        canonicalizeUrl(tab.url ?? '') !== canonicalizeUrl(url) ||
        canonicalizeUrl(settledTab.url ?? '') !== canonicalizeUrl(url)
      ) {
        navigatedAway = true
        return
      }

      uploadingManualCaptures.add(key)
      const result = await sendMhtmlCapture({
        source: 'manual',
        caseId,
        url,
        title: tab.title || url,
        timestamp: new Date().toISOString(),
        textContent,
        screenshot: shot?.blob,
        mhtml: mhtmlBlob,
        browserVersion: getBrowserVersion(),
        userAgent: getUserAgentString(),
        extensionVersion: getExtensionVersion(),
        ...getResponseFactsForCapture(tabId, url)
      })

      // The only record the extension keeps of a capture. It backs the popup's
      // "Captured N min ago" line and nothing else — no evidence claim rides
      // on it, and the app remains the authority on what was stored.
      lastCaptureByTab.set(tabId, {
        url,
        at: Date.now(),
        manifestIndex: result.manifestIndex ?? null
      })

      // A dropped screenshot outranks a fallback or a cut: no screenshot of any kind was stored.
      const toastMessage =
        result.screenshotStatus === 'dropped'
          ? 'Captured (screenshot too large)'
          : shortfallNote && `Captured (${shortfallNote})`
      const toastStatus = toastMessage ? 'degraded' : 'success'
      // What the capture actually stored, so the card names it instead of the
      // mode that was asked for: a fallback or a cut stored less, a drop stored none.
      // Absent when no screenshot path ran (screenshots turned off).
      const storedScreenshot: StoredScreenshot | undefined =
        result.screenshotStatus === 'dropped' ? 'none' : shot?.cut ? 'partial' : shot?.kind
      if (lastOnTab) {
        card = {
          caseId,
          captureId: result.captureId,
          caseName: availableCases.find((entry) => entry.id === caseId)?.name ?? 'case',
          title: tab.title || url,
          format: 'mhtml',
          hash: result.hash,
          manifestIndex: result.manifestIndex ?? null,
          tags: []
        }
        outcome = {
          type: 'UPDATE_CAPTURE_TOAST',
          status: toastStatus,
          message: toastMessage,
          storedScreenshot
        }
      }
    })
    // The card mounts only after upload AND suppression restoration have settled.
    if (card && outcome) {
      try {
        card = await getCaptureCard(caseId, card.captureId)
      } catch {
        /* Stored capture still succeeded. */
      }
      captureCardByTab.set(tabId, card)
      sendCaptureOutcomeToast(tabId, { ...outcome, card, scrolling })
    } else if (cancelledManualCaptures.has(key)) {
      sendCaptureOutcomeToast(tabId, {
        type: 'UPDATE_CAPTURE_TOAST',
        status: 'skipped',
        message: 'Capture stopped. Nothing saved.'
      })
    } else if (navigatedAway) {
      sendCaptureOutcomeToast(tabId, {
        type: 'UPDATE_CAPTURE_TOAST',
        status: 'error',
        message: 'Not captured: the page navigated during capture.'
      })
    }
  } catch (err) {
    console.error('[Birdbrain] Manual capture failed:', err)
    let message = 'Capture failed'
    if (err instanceof CaptureUiSuppressionError) {
      message = 'Not captured: Birdbrain could not clear its own controls from the page.'
    } else if (err && typeof err === 'object' && 'status' in err) {
      const apiErr = err as { status: number; detail: string }
      if (apiErr.status === 400) message = 'Capture rejected: ' + apiErr.detail
      // A fixed text: the detail can hold the Operator's ignore rule, and the visited page can
      // read this notice.
      else if (apiErr.status === 403)
        message = 'Not captured: the app refused the page. Check your ignore rules.'
      else if (apiErr.status === 404) message = 'Case not found'
      else if (launchedBrowser) message = `Not captured: ${apiErr.detail}`
      else if (apiErr.status === 409) {
        message = `Not captured: Birdbrain received this page less than ${MANUAL_DEDUPE_WINDOW_MS / 1000} seconds ago. Check the Case, then try again.`
      } else if (apiErr.status === 500) message = 'Not captured: the app could not store the page.'
    } else if (err instanceof TypeError) {
      message = "Can't reach the Birdbrain app. Is it running?"
    }
    // Reported outside the boundary, so this capture no longer counts as
    // collecting: the toast is shown only when the tab has no capture left
    // mid-frame that it would appear inside — and held until that one settles
    // otherwise, so a failure is never silent.
    sendCaptureOutcomeToast(tabId, { type: 'UPDATE_CAPTURE_TOAST', status: 'error', message })
  } finally {
    captureRunningTabs.delete(tabId)
    pendingManualCaptures.delete(key)
    cancelledManualCaptures.delete(key)
    uploadingManualCaptures.delete(key)
  }
}

// The capture card's Capture again, into the card's own Case. The status is asked for at the click,
// as for the right-click items (#2748). While it is out, a second click can start its own Capture and
// the page can change, so the tab is looked at again before this one starts.
async function recaptureFromCard(
  tabId: number,
  card: CaptureCardDetails,
  url: string,
  scrolling: boolean
): Promise<{ ok: true } | { ok: false; error: string }> {
  const read = await statusAtClick()
  if ('refusal' in read) {
    return { ok: false, error: `Not captured — ${CLICK_REFUSAL_REASON[read.refusal]}` }
  }
  const tab = await chrome.tabs.get(tabId).catch(() => undefined)
  if (captureCardByTab.get(tabId) !== card) {
    return { ok: false, error: 'This capture card has expired.' }
  }
  if (canonicalizeUrl(tab?.url ?? '') !== canonicalizeUrl(url) || blockedCaptureReason(url)) {
    return { ok: false, error: 'This page cannot be captured now.' }
  }
  if (captureRunningTabs.has(tabId)) return { ok: false, error: CAPTURE_RUNNING_NOTICE }
  if (read.noOperatorName) return { ok: false, error: NO_OPERATOR_NAME }
  void manualCaptureTab(tabId, url, card.caseId, scrolling)
  return { ok: true }
}

// --- In-page selection bar actions (#393) ----------------------------------

// Maps an attach-route failure to the operator-facing line the bar renders
// verbatim. ApiError details are already written for the operator ('Failed to
// capture page; nothing was attached', 'Operator name required', ...), so
// they pass through. A 403 gets the lead "Nothing attached".
function selectionAttachFailureMessage(err: unknown): string {
  if (err instanceof CaptureUiSuppressionError) {
    return 'Nothing attached: Birdbrain could not clear its own controls from the page.'
  }
  if (err && typeof err === 'object' && 'status' in err) {
    const apiErr = err as {
      status: number
      detail: string
      captureId?: string | null
      captured?: boolean | null
    }
    const detail = apiErr.detail || 'Request failed'
    // The one failure that is not a clean refusal: the route resolved or
    // stored a capture and then could not create the Tag or Note. Saying only
    // that the action failed would tell the operator the case is unchanged
    // when it holds evidence — but "the page was captured" is claimed only
    // when the route says this failure ingested it. A pre-existing capture is
    // old evidence, and a body that does not say gets the agnostic wording.
    if (apiErr.captureId) {
      const clause =
        apiErr.captured === true
          ? 'The page was captured.'
          : apiErr.captured === false
            ? 'The Case already held a Capture of this page.'
            : 'The Case holds a Capture of this page.'
      return `${detail}. ${clause}`
    }
    if (apiErr.status === 403) return 'Nothing attached: ' + ignoredDetail(detail)
    return detail
  }
  if (err instanceof TypeError) return "Can't reach the Birdbrain app. Is it running?"
  return 'Action failed'
}

function quoteNoteTitle(pageTitle: string, url: string): string {
  return `Quote - ${pageTitle.trim() || url}`.slice(0, 160)
}

// The manual path reports a dropped, fallen-back or cut-short screenshot as a
// 'degraded' toast. The bar has no toast, so the same fact rides its inline
// result — without it a capture lands short of a frame and reads as an
// unqualified success. A dropped screenshot wins, as it does on the toast.
// When the route bound to a capture the case already held, this action
// acquired nothing and stored no screenshot, so no note rides the result: the
// shortfall of the frames taken en route describes bytes the route discarded.
function attachDetail(
  base: string,
  result: { captured: boolean; screenshotStatus: ScreenshotStatus; screenshotWarning?: string },
  shortfallNote?: string
): string {
  if (!result.captured) return base
  if (result.screenshotStatus === 'dropped') {
    return `${base} — ${result.screenshotWarning || 'screenshot too large'}`
  }
  return shortfallNote ? `${base} — ${shortfallNote}` : base
}

/**
 * Note an attach-ingested capture in the popup's page-status map (#962).
 *
 * Until this, only `manualCaptureTab` wrote to it, so a page Tag or Quote had
 * just captured still reported as never seen and invited a duplicate manual
 * capture. The attach routes return no manifest index, so that field stays
 * null — the map backs one popup line and carries no evidence claim either
 * way, with the app remaining the authority on what was stored.
 */
function recordSelectionCapture(tabId: number, url: string, captured: boolean): void {
  if (!captured) return
  lastCaptureByTab.set(tabId, { url, at: Date.now(), manifestIndex: null })
}

interface NavigationWatch {
  /** True once any URL the tab reported differed canonically from the watched one. */
  navigatedAway: () => boolean
  stop: () => void
}

/**
 * Records every URL change one tab reports while armed (#1006). Sampling the
 * tab URL cannot see a navigation that lands and reverts between two reads;
 * the event stream reports both legs. Canonical comparison, so a fragment-only
 * move is no stricter here than in the samplers it supplements.
 */
function watchTabNavigation(tabId: number, url: string): NavigationWatch {
  const expected = canonicalizeUrl(url)
  let navigated = false
  const listener = (updatedTabId: number, changeInfo: chrome.tabs.OnUpdatedInfo): void => {
    if (updatedTabId !== tabId || changeInfo.url === undefined) return
    if (canonicalizeUrl(changeInfo.url) !== expected) navigated = true
  }
  chrome.tabs.onUpdated.addListener(listener)
  return {
    navigatedAway: () => navigated,
    stop: () => chrome.tabs.onUpdated.removeListener(listener)
  }
}

async function handleSelectionAction(
  tabId: number,
  url: string,
  action: SelectionActionKind,
  requestText: string,
  requestRawText: string
): Promise<SelectionActionResponse> {
  // The bar does not show without an active case, but it may have gone stale
  // between its render and the click; the answer of record is taken now.
  const target = await activeCaseAtClick()
  if ('refusal' in target) {
    return {
      ok: false,
      error:
        target.refusal === 'no-case'
          ? 'Not connected to Birdbrain with an active case'
          : target.refusal === 'not-paired'
            ? 'This browser is not paired with Birdbrain; nothing was done'
            : target.refusal === 'mismatched'
              ? `Nothing was done: ${CLICK_REFUSAL_REASON.mismatched}`
              : `${CLICK_REFUSAL_REASON.unanswered}; nothing was done`
    }
  }
  const text = requestText.trim()
  if (!text) return { ok: false, error: 'Nothing selected' }
  const quoteText = requestRawText.trim()
  if (action === 'quote' && !isQuoteTextOf(quoteText, text)) {
    return { ok: false, error: 'Could not read the selected passage; select it again' }
  }

  if (action === 'selector') {
    try {
      await createSelectorFromSelection(tabId, url, target.caseId, text)
      return { ok: true, detail: 'Selector created', captured: false }
    } catch (err) {
      console.error('[Birdbrain] Selection bar selector failed:', err)
      return { ok: false, error: selectorFailureMessage(err) }
    }
  }

  // Held from before the lookup: a manual capture that started after a lookup
  // missed would store the same page the attach is about to store.
  if (captureRunningTabs.has(tabId)) {
    return {
      ok: false,
      error: 'Nothing attached: a capture, Tag or Quote in this tab is already running.'
    }
  }
  captureRunningTabs.add(tabId)
  try {
    return await attachSelection(tabId, url, action, target, text, quoteText)
  } finally {
    captureRunningTabs.delete(tabId)
  }
}

// A Tag or a Quote on a page the Case has no Capture of, in a launched browser: the app takes the
// Capture, and the Tag or Quote then attaches to it as to any other.
async function attachToAppCapture(
  tabId: number,
  url: string,
  caseId: string,
  attach: (payload: AttachCapturePayload, pageTitle: string) => Promise<SelectionActionResponse>
): Promise<SelectionActionResponse> {
  const stored = await captureThroughApp(tabId, caseId, false)
  const { captureId } = stored
  if (canonicalizeUrl(stored.url) !== canonicalizeUrl(url)) {
    return {
      ok: false,
      error: 'Nothing attached: the page navigated first. The page it went to was captured.',
      captureId
    }
  }
  try {
    const attached = await attach({}, stored.title)
    return attached.ok ? { ...attached, captured: true } : attached
  } catch (err) {
    // The app names a Capture the Case already held, which this action has just had it take.
    if (err && typeof err === 'object' && 'status' in err) {
      throw Object.assign(err, { captureId, captured: true })
    }
    throw err
  }
}

async function attachSelection(
  tabId: number,
  url: string,
  action: Exclude<SelectionActionKind, 'selector'>,
  { caseId, noOperatorName }: ClickTarget,
  text: string,
  quoteText: string
): Promise<SelectionActionResponse> {
  // Tag and Quote ride the auto-capture-then-attach endpoints (#392): a
  // failed capture is a refusal on the server and no attach ever runs, so an
  // error here means nothing was created.
  const attach = async (
    payload: AttachCapturePayload,
    pageTitle: string,
    shortfallNote?: string
  ): Promise<SelectionActionResponse> => {
    if (action === 'tag') {
      const result = await applyTagToUrl({
        caseId,
        url,
        tagName: selectionToTagName(text),
        payload
      })
      recordSelectionCapture(tabId, url, result.captured)
      return {
        ok: true,
        detail: attachDetail(`Tagged "${result.tag.name}"`, result, shortfallNote),
        captured: result.captured
      }
    }
    const result = await createNoteOnUrl({
      caseId,
      url,
      noteTitle: quoteNoteTitle(pageTitle, url),
      noteText: quoteText,
      payload
    })
    recordSelectionCapture(tabId, url, result.captured)
    return {
      ok: true,
      detail: attachDetail('Quote saved to case notes', result, shortfallNote),
      captured: result.captured
    }
  }

  try {
    const lookup = await lookupCaptureByUrl({ caseId, url })
    if (lookup.found) {
      // Attaching to an existing Capture acquires nothing, so no suppression
      // bracket opens and the bar keeps showing its own progress state. The
      // title is the resolved capture's, not the live tab's: the tab can have
      // navigated while the lookup was in flight (#1007).
      return await attach({}, lookup.capture?.title || '')
    }

    // Courtesy pre-check, on the ingest branch only to match the server
    // (attaching to an existing capture of an excluded URL is allowed): skip
    // the capture work a 403 would discard. The server stays the enforcement
    // point either way.
    const blocked = blockedCaptureReason(url)
    if (blocked) {
      return {
        ok: false,
        error: blocked.pattern
          ? `Nothing attached: ignored by your rule ${blocked.pattern}`
          : "Nothing attached: this page can't be captured."
      }
    }
    // Here and not before the lookup: attaching to a Capture the Case holds takes no archive.
    if (noOperatorName) return { ok: false, error: NO_OPERATOR_NAME }

    if (launchedBrowser) return await attachToAppCapture(tabId, url, caseId, attach)

    // The case holds no capture of this URL, so the extension supplies the
    // bytes (R2) — collected inside the same suppression bracket every
    // capture runs in, or the bar and the rest of the injected UI would be
    // serialised into the MHTML and rendered in the screenshot (#386).
    // Armed before suppression starts and read after the settled sample.
    const navigation = watchTabNavigation(tabId, url)
    try {
      return await captureSuppression.withSuppression(tabId, async ({ collectFrames }) => {
        const { frames } = await collectFrames(() => {
          const archive = captureMhtml(tabId)
          return Promise.all([
            archive,
            chrome.tabs.get(tabId),
            getPlainTextFromTab(tabId),
            // Not until the archive is in, as on the manual path.
            captureScreenshotsEnabled
              ? archive.then(() => captureFullPageScreenshot(tabId))
              : Promise.resolve(undefined)
          ])
        })
        // This capture takes no more frames, so the bar may show its progress
        // through the attach POST (#1002). No other capture opens on the tab
        // meanwhile: this action holds the tab's guard until it settles (#963).
        void releaseCaptureUiWhenIdle(tabId)
        // As on the manual path: a capture refused during these frames says so now.
        flushHeldToast(tabId)
        const [mhtmlBlob, tab, textContent, shot] = frames

        // The frames describe whatever the tab was showing while they were
        // taken, while `url` came from the sender at message time. If the tab
        // navigated in between, the attach would store one page's bytes under
        // another page's URL — an evidence-attribution error, not a UI glitch,
        // so it is refused rather than corrected. Two samples: `tab` resolved
        // concurrently with the frames, so alone it reads t=0 while the MHTML
        // and a long screenshot stitch keep running; `settledTab` is read fresh
        // after every frame settled, closing the collection window. A
        // navigation that lands and reverts between the two samples is
        // invisible to both, so the watcher armed above refuses on any URL the
        // tab reported in the bracket (#1006). What remains unseen is a
        // reload or navigation that keeps the canonical URL, and an update
        // event Chrome delivers only after the settled read. Compared
        // canonically, so a fragment-only move stays the same page under
        // exactly the identity rule the lookup used.
        const settledTab = await chrome.tabs.get(tabId)
        if (
          navigation.navigatedAway() ||
          canonicalizeUrl(tab.url ?? '') !== canonicalizeUrl(url) ||
          canonicalizeUrl(settledTab.url ?? '') !== canonicalizeUrl(url)
        ) {
          return {
            ok: false,
            error: 'Nothing attached: the page navigated during capture.'
          }
        }

        return attach(
          {
            title: tab.title || url,
            timestamp: new Date().toISOString(),
            textContent,
            mhtml: mhtmlBlob,
            screenshot: shot?.blob,
            browserVersion: getBrowserVersion(),
            userAgent: getUserAgentString(),
            extensionVersion: getExtensionVersion(),
            ...getResponseFactsForCapture(tabId, url)
          },
          tab.title || '',
          shot && screenshotShortfallNote('full-page', shot)
        )
      })
    } finally {
      navigation.stop()
    }
  } catch (err) {
    console.error('[Birdbrain] Selection bar action failed:', err)
    // Duck-typed like the `'status' in err` checks above rather than an
    // ApiError instanceof: the same reason those are, and it keeps this
    // reading true for any error shape carrying the field.
    const captureId =
      err &&
      typeof err === 'object' &&
      typeof (err as { captureId?: unknown }).captureId === 'string'
        ? (err as { captureId: string }).captureId
        : null
    // The capture the failed route did store is real evidence in the case, so
    // it is both reported to the operator and noted in the page-status map —
    // but the routes also name a capture the case already held, which is not
    // "captured just now". Only a failure the server marks as having ingested
    // the capture stamps the map; an unmarked body stamps nothing, since a
    // stale absence there costs one duplicate offer while a false freshness
    // misdates evidence to the operator.
    const captured =
      err && typeof err === 'object' && (err as { captured?: unknown }).captured === true
    if (captureId && captured) recordSelectionCapture(tabId, url, true)
    return {
      ok: false,
      error: selectionAttachFailureMessage(err),
      ...(captureId ? { captureId } : {})
    }
  }
}

async function checkSelectorsOnTab(tabId: number, url: string): Promise<void> {
  if (activeSelectors.length === 0) return
  // Capture-UI suppression (#379, #386): never inject highlights while a
  // capture is collecting frames on this tab — onUpdated, checkStatus's
  // case-change and session-start re-scans, creating a selector from a
  // selection, and a finished concurrent capture's restore all route through
  // here. The suppression boundary re-runs this when the capture ends.
  if (captureSuppression.isCollectingFrames(tabId)) return
  if (blockedCaptureReason(url) !== null) return

  try {
    const matches = (await chrome.tabs.sendMessage(tabId, {
      type: 'CHECK_SELECTORS',
      selectors: activeSelectors
    })) as SelectorMatchInfo[]

    // The scan is the only thing that knows which selectors hit this page, and
    // it has been discarding that after the badge update. Keep the counts the
    // popup's match-summary line reports — including a scan that matched
    // nothing, which is the difference between "no selectors matched" and
    // "this page was never scanned".
    const hits = matches ?? []
    selectorSummaryByTab.set(tabId, {
      url,
      selectors: new Set(hits.map((m) => m.selectorId)).size,
      hits: hits.length
    })

    if (hits.length === 0) return

    // Update badge to show match count
    chrome.action.setBadgeText({ text: String(hits.length) })
    chrome.action.setBadgeBackgroundColor({ color: '#3b82f6' })
  } catch {
    // Content script may not be ready
  }
}

// Listen for page load completions
chrome.tabs.onUpdated.addListener((tabId, changeInfo, tab) => {
  if (changeInfo.status === 'complete' && tab.url) {
    // Selector matching only: a page load never captures
    if (sessionActive && activeSelectors.length > 0) {
      checkSelectorsOnTab(tabId, tab.url)
    }
  }
})

// --- Icon/badge management ---

type IconState = 'active' | 'connected' | 'disconnected'

function updateIcon(state: IconState): void {
  const suffix = state === 'active' ? '-active' : ''
  const iconPath = {
    16: `icons/icon-16${suffix}.png`,
    48: `icons/icon-48${suffix}.png`,
    128: `icons/icon-128${suffix}.png`
  }

  chrome.action.setIcon({ path: iconPath }).catch(() => {
    // Icon files may not exist yet
  })

  if (state === 'disconnected') {
    chrome.action.setBadgeText({ text: '!' })
    chrome.action.setBadgeBackgroundColor({ color: '#6b7280' })
  } else if (state === 'active') {
    chrome.action.setBadgeBackgroundColor({ color: '#ef4444' })
  } else {
    chrome.action.setBadgeText({ text: '' })
  }
}

// --- Message handling from popup and content script ---

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  // Reject messages from other extensions
  if (sender.id !== chrome.runtime.id) return false

  if (message.type === 'REQUEST_VIEWPORT_CAPTURE') {
    const tab = sender.tab
    if (
      tab?.id == null ||
      tab?.windowId == null ||
      tab.windowId === chrome.windows.WINDOW_ID_NONE
    ) {
      sendResponse({ error: 'No tab ID or window ID' })
      return true
    }
    if (!tab.active) {
      sendResponse({ error: 'Tab is not the active tab; cannot capture visible tab' })
      return true
    }
    takeFrameOfTab(tab.id, tab.windowId)
      .then((dataUrl) => sendResponse({ dataUrl }))
      .catch((err) => sendResponse({ error: String(err) }))
    return true // keep channel open for async
  }

  if (message.type === 'GET_STATE') {
    void readSelectionBarMode().then(async (before) => {
      // The page shows something only while a Case is active, and the copy kept here is empty in a
      // worker that has just started and up to 30 s behind the app.
      // An app that does not answer in time counts as not connected.
      const unanswered = before !== 'off' && 'refusal' in (await statusAtClick())
      // Read again, because the choice can change while the app is asked.
      const selectionBar = await readSelectionBarMode()
      sendResponse({
        connected: connected && !unanswered,
        sessionActive,
        captureCount,
        activeSelectorCount: activeSelectors.reduce((sum, g) => sum + g.selectors.length, 0),
        activeCaseCount: activeSelectors.length,
        activeCaseId,
        availableCases,
        selectionBar
      })
    })
    return true
  }

  if (message.type === 'SET_SELECTION_BAR' && isSelectionBarMode(message.mode)) {
    storeSelectionBarMode(message.mode)
      .then(rebuildMenus)
      .then(
        () => sendResponse({ ok: true }),
        () => sendResponse({ ok: false })
      )
    return true
  }

  if (message.type === 'CASE_ACTIVATED') {
    // The popup switches the active case against the capture server directly,
    // so the background would not notice until the next 30 s status alarm — and
    // until then its selectors, highlights and cached per-tab match summaries
    // all still belong to the case the operator just left. Re-poll now, and
    // answer only once that has landed so the popup's next page-status read
    // sees the new case rather than the old one's counts.
    checkStatus().then(() => sendResponse({ ok: true }))
    return true
  }

  if (message.type === 'GET_PAGE_STATUS' && typeof message.tabId === 'number') {
    chrome.tabs.get(message.tabId, async (tab) => {
      // Set when the tab has closed; reading it stops Chrome logging the unchecked-error warning.
      void chrome.runtime.lastError
      const status = pageStatusForTab(message.tabId, tab?.url)
      const caseId = activeCaseId
      if (caseId && status.url && status.rulesLoaded && !status.blocked && !status.capturing) {
        try {
          const lookup = await lookupCaptureByUrl({ caseId, url: status.url })
          // An activation during lookup must not publish the previous case's result.
          if (caseId !== activeCaseId) {
            sendResponse(pageStatusForTab(message.tabId, tab?.url))
            return
          }
          status.lastCapture = lookup.capture
            ? {
                at: Date.parse(lookup.capture.timestamp),
                manifestIndex: lookup.capture.manifestIndex ?? null,
                format: lookup.capture.format
              }
            : null
        } catch {
          status.lookupFailed = true
        }
      }
      sendResponse(status)
    })
    return true
  }

  if (message.type === 'STOP_CAPTURE' && typeof message.tabId === 'number') {
    let uploading = false
    for (const key of pendingManualCaptures) {
      if (!key.startsWith(`${message.tabId}:`)) continue
      if (uploadingManualCaptures.has(key)) uploading = true
      else cancelledManualCaptures.add(key)
    }
    sendResponse({
      message: uploading
        ? 'Capture is already saving; its result will be shown.'
        : 'Stopping capture before saving.'
    })
    return true
  }

  if (message.type === 'CAPTURE_CARD_ACTION') {
    const tabId = sender.tab?.id
    const card = tabId === undefined ? undefined : captureCardByTab.get(tabId)
    if (!card || tabId === undefined || message.captureId !== card.captureId) {
      sendResponse({ ok: false, error: 'This capture card has expired.' })
      return true
    }
    if (message.action === 'view') {
      void chrome.tabs.create({
        url: `birdbrain://capture?caseId=${encodeURIComponent(card.caseId)}&captureId=${encodeURIComponent(card.captureId)}`
      })
      sendResponse({ ok: true })
    } else if (message.action === 'recapture') {
      const url = sender.tab?.url
      if (!url || !ignoreRulesLoaded || blockedCaptureReason(url)) {
        sendResponse({ ok: false, error: "This page can't be captured." })
      } else if (captureRunningTabs.has(tabId)) {
        // Answered here rather than by manualCaptureTab's in-page toast: the
        // card closes the toast host once its action is acknowledged, which
        // would take the notice with it.
        sendResponse({ ok: false, error: CAPTURE_RUNNING_NOTICE })
      } else {
        void recaptureFromCard(tabId, card, url, message.scrolling === true).then(sendResponse)
      }
    } else if (
      message.action === 'tag' &&
      card.tags.some((tag) => tag.id === message.tagId) &&
      typeof message.applied === 'boolean'
    ) {
      setCaptureCardTag({
        caseId: card.caseId,
        captureId: card.captureId,
        tagId: message.tagId,
        applied: message.applied
      })
        .then(() => sendResponse({ ok: true }))
        .catch(() => sendResponse({ ok: false, error: 'Could not update this tag. Try again.' }))
    } else sendResponse({ ok: false, error: 'Unknown capture action.' })
    return true
  }

  if (message.type === 'SELECTION_ACTION') {
    // The tab of record is the sender's own: the bar can only act on the page
    // it is mounted in, never on a tab id it names.
    const tabId = sender.tab?.id
    const url = sender.tab?.url
    if (tabId == null || !url) {
      sendResponse({
        ok: false,
        error: 'No tab for this request'
      } satisfies SelectionActionResponse)
      return true
    }
    handleSelectionAction(
      tabId,
      url,
      message.action,
      String(message.text ?? ''),
      String(message.rawText ?? '')
    ).then(sendResponse)
    return true
  }

  if (message.type === 'MANUAL_CAPTURE' && typeof message.tabId === 'number' && message.caseId) {
    // Refused before the tab is even read: with no rules loaded the pre-filter
    // cannot decide, and starting anyway would send a capture the operator may
    // have excluded. The popup asks the operator to retry rather than silently
    // capturing or silently doing nothing.
    if (!ignoreRulesLoaded) {
      sendResponse({
        started: false,
        blocked: null,
        notReady: true
      } satisfies ManualCaptureResponse)
      return true
    }
    chrome.tabs.get(message.tabId, (tab) => {
      // Read for the same reason as in GET_PAGE_STATUS above.
      void chrome.runtime.lastError
      // The URL is re-read here rather than taken from the popup: the tab may
      // have navigated between the popup rendering its Capture button and the
      // click, and the ignore rules must be applied to the page that is there
      // now — the same reason restoreSelectorHighlights re-reads it.
      const url = tab?.url
      if (!url) {
        sendResponse({
          started: false,
          blocked: null,
          notReady: false
        } satisfies ManualCaptureResponse)
        return
      }
      const blocked = blockedCaptureReason(url)
      if (blocked) {
        sendResponse({ started: false, blocked, notReady: false } satisfies ManualCaptureResponse)
        return
      }
      // Answered here rather than by manualCaptureTab's in-page toast: the
      // operator is looking at the popup.
      if (captureRunningTabs.has(message.tabId)) {
        sendResponse({
          started: false,
          blocked: null,
          notReady: false,
          alreadyRunning: true
        } satisfies ManualCaptureResponse)
        return
      }
      manualCaptureTab(message.tabId, url, message.caseId)
      sendResponse({
        started: true,
        blocked: null,
        notReady: false
      } satisfies ManualCaptureResponse)
    })
    return true
  }

  return true
})

// Clear state when session stops
chrome.runtime.onMessage.addListener((message, sender) => {
  // Reject messages from other extensions
  if (sender.id !== chrome.runtime.id) return false

  if (message.type === 'SESSION_STOPPED') {
    captureCount = 0
    activeSelectors = []

    // Clear highlights on all tabs
    chrome.tabs.query({}, (tabs) => {
      for (const tab of tabs) {
        if (tab.id) {
          chrome.tabs.sendMessage(tab.id, { type: 'CLEAR_HIGHLIGHTS' }).catch(() => {
            // Tab may not have content script
          })
        }
      }
    })
  }
})

// One relay session on the tab in front, from the service worker's console (#2379). Nothing in the
// Companion's own screens starts one yet.
Object.assign(globalThis, { relayCheck: relayFrontTab })
