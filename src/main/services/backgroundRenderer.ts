import { BrowserWindow, app } from 'electron'
import type { WebContents, Session } from 'electron'
import sharp from 'sharp'
import { createReadStream } from 'fs'
import { unlink } from 'fs/promises'
import { join } from 'path'
import { randomUUID } from 'crypto'
import {
  ConsentBlockingUndoFailed,
  disableConsentBlocking,
  enableConsentBlocking,
  getConsentBlocker
} from '@main/services/consentBlocker'
import { captureEgressOf, knownEgress, proxyConfigFor } from '@main/services/egress'
import { RefusedAddressError, refusedAddressClass } from '@main/services/localAddressPolicy'
import { testCertificateAllowance } from '@main/services/testCertificateAllowance'
import {
  createTransactionRecorder,
  finishTransactionRecord
} from '@main/services/transactionRecorder'
import type {
  TransactionRecordOutcome,
  TransactionRecorder
} from '@main/services/transactionRecorder'
import { openRenderSession } from '@main/services/persona/personaSessions'
import {
  PersonaSessionUnusable,
  RecaptureCancelled,
  RecaptureTimeout
} from '@main/services/recapture'
import type { RenderPage, RenderStep, RenderedPage } from '@main/services/recapture'
import { printPdf } from '../../packages/capture-finish/pdf'
import type { PrintChannel } from '../../packages/capture-finish/pdf'
import type { ImageSourcePinning, ScreenshotRecord } from '../../packages/capture-finish/inventory'
import { CaptureInventorySchema } from '@shared/schemas'
import type { ScrollToLoadRecord } from '@shared/schemas'
import type {
  ConsentSuppression,
  KnownEgress,
  LogContextKey,
  ScrollToLoadOutcome
} from '@shared/types'
import { logger } from '@main/services/logger'
import { ident, tag } from '@main/services/logSafe'
import type { LogContext } from '@main/services/logSafe'

const VIEWPORT = { width: 1280, height: 900 }
export const NETWORK_IDLE_MS = 1200
export const INITIAL_NETWORK_IDLE_MAX_MS = 10_000
const POST_SCROLL_NETWORK_IDLE_MAX_MS = 15_000
const SCROLL_PAUSE_MS = 500
const SCROLL_STALL_THRESHOLD = 3
export const MAX_SCROLL_PHASE_MS = 75_000
const FINAL_SETTLE_MS = 500
// Image Source Pinning's two waits, each taken from the time left before the end
// reserve below and never from it (ruled 2026-10-26): for images offered as sets
// to settle before the pin, and for the pinned images to load what the pin set.
const IMAGE_SET_SETTLE_MAX_MS = 5_000
const PIN_LOAD_MAX_MS = 5_000
const PIN_POLL_MS = 50
// For screenshot + MHTML + text extraction. Sized for the worst case the scroll
// cap below allows — a page at the full screenshot pixel budget — so the
// artifact phase can't be starved into the outer deadline.
const ARTIFACT_PHASE_MS = 20_000
// The Transaction Record's two end phases, each under its own bound (step 9 of
// docs/plans/2026-10-10-capture-engine-first-slice.md, "Time"): the body
// fetches still out when collection stops, and the writer. Both are also held
// to the time the render has left, less END_MARGIN_MS for handing the page
// back, so the render never runs past its deadline for them (ruled
// 2026-10-26). A wait for bodies that runs out keeps the record with what
// arrived and counts the rest as left out (ruled 2026-12-29); a writer that
// runs out records the Transaction Record absent as `failed`. The Capture
// stores either way.
const BODY_COLLECT_MAX_MS = 30_000
// What the end reserve below holds for the body fetches. A longer wait uses only
// time the earlier phases left, so it takes none from Scroll-to-load.
const BODY_COLLECT_RESERVE_MS = 5_000
const RECORD_WRITE_TIMEOUT_MS = 10_000
// The print, the render's last phase (step 10), under its own bound and cut to
// the time left by the same rule, so a print that runs out records the PDF
// absent as `failed` and the Capture stores.
const PRINT_TIMEOUT_MS = 5_000
const END_MARGIN_MS = 1_000
// Reserved at the end of the render, so the phases before it can't starve the
// artifacts, the Transaction Record and the PDF into the outer deadline.
const FINAL_ARTIFACT_RESERVE_MS =
  ARTIFACT_PHASE_MS + BODY_COLLECT_RESERVE_MS + RECORD_WRITE_TIMEOUT_MS + PRINT_TIMEOUT_MS
// Chromium's max texture dimension; captures beyond it fail or OOM.
const MAX_CAPTURE_DIMENSION_PX = 16_384
export const MAX_CAPTURE_PIXELS = 32_000_000
// Infinite-scroll feeds grow without bound (the render kicks in the scroll
// loop make their IntersectionObservers fire for real), so scroll discovery
// stops once the page reaches the height the screenshot budget can render at
// scale 1 — content past it would only be downscaled away and bloat the MHTML.
const MAX_SCROLL_CONTENT_HEIGHT_PX = Math.floor(MAX_CAPTURE_PIXELS / VIEWPORT.width)

interface NetworkIdleTracker {
  waitForIdle: (idleMs: number, maxWaitMs: number) => Promise<void>
  dispose: () => void
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

function clampPhaseMs(remainingMs: number, maxMs: number): number {
  return Math.max(0, Math.min(remainingMs, maxMs))
}

// Tracks in-flight requests via Electron's session webRequest API rather than the
// CDP Network domain. #180 added it on the reading that enabling a CDP event
// domain from webContents.debugger evicts Playwright's own session in E2E; the
// renderer spike (docs/specs/2026-10-11-capture-engine-renderer-spike.md,
// question 1) found both Recapture specs passing with Network enabled, and the
// Transaction Record now enables it. Idle tracking stays here, apart from it.
function createNetworkIdleTracker(session: Session): NetworkIdleTracker {
  const pending = new Set<number>()
  let lastActivityAt = Date.now()

  const markActivity = () => {
    lastActivityAt = Date.now()
  }

  // Requests are observed at onSendHeaders, NOT onBeforeRequest: Electron's
  // webRequest allows a single listener per event, and the consent blocker owns
  // the onBeforeRequest slot for this session. Requests the blocker cancels
  // never reach onSendHeaders, so they never pend; their onErrorOccurred below
  // still marks activity.
  session.webRequest.onSendHeaders((details) => {
    // WebSocket connections never fire onCompleted/onErrorOccurred until they
    // close, so counting them would peg waitForIdle at maxWaitMs on any page
    // holding a live socket. Skip them; short-lived requests still gate idle.
    // (Electron's resourceType enum has no distinct SSE value — EventSource
    // streams surface as 'other', so they can't be excluded without also
    // dropping legitimate short requests.)
    if (details.resourceType !== 'webSocket') pending.add(details.id)
    markActivity()
  })

  const settle = (details: { id: number }): void => {
    pending.delete(details.id)
    markActivity()
  }
  session.webRequest.onCompleted((details) => settle(details))
  session.webRequest.onErrorOccurred((details) => settle(details))

  return {
    waitForIdle(idleMs, maxWaitMs) {
      if (maxWaitMs <= 0) return Promise.resolve()

      const startedAt = Date.now()
      return new Promise((resolve) => {
        const check = () => {
          const now = Date.now()
          const quietForMs = now - lastActivityAt
          if (pending.size === 0 && quietForMs >= idleMs) {
            resolve()
            return
          }
          if (now - startedAt >= maxWaitMs) {
            resolve()
            return
          }
          setTimeout(check, Math.min(250, Math.max(50, idleMs - quietForMs)))
        }
        check()
      })
    },
    dispose() {
      session.webRequest.onSendHeaders(null)
      session.webRequest.onCompleted(null)
      session.webRequest.onErrorOccurred(null)
    }
  }
}

async function waitForDocumentComplete(wc: WebContents, timeoutMs: number): Promise<void> {
  if (timeoutMs <= 0) return

  await wc.executeJavaScript(
    `(async () => {
      if (document.readyState === 'complete') return
      await new Promise((resolve) => {
        const done = () => resolve(undefined)
        window.addEventListener('load', done, { once: true })
        setTimeout(done, ${Math.max(0, Math.floor(timeoutMs))})
      })
    })()`,
    true
  )
}

// Shared by the scroll-phase scripts below. The probes test actual movement
// rather than styles: in Chromium a document with overflow: hidden still moves
// from script in standards mode, and a full-height one does not in quirks mode.
// pickRoot prefers the document, falling back to the largest scrollable
// candidate among the descendants of body (app-shell layouts scroll an inner
// container) and, in standards mode, body itself: a page with html and body at
// full height and overflow: hidden scrolls its content there (#2005). Quirks
// mode keeps body out, so its full-height locked pages still have the lock lifted.
const SCROLL_HELPERS = `
  // scrollTo with behavior 'instant' so CSS scroll-behavior: smooth can't turn
  // programmatic scrolls into animations the probes would misread.
  const setScrollTop = (el, y) => {
    if (el.scrollTo) el.scrollTo({ top: y, behavior: 'instant' })
    else el.scrollTop = y
  }
  const moves = (el, delta) => {
    if (!el || el.scrollHeight <= el.clientHeight + 2) return false
    const prev = el.scrollTop
    if (prev + delta < 0) return false
    setScrollTop(el, prev + delta)
    const moved = el.scrollTop !== prev
    setScrollTop(el, prev)
    return moved
  }
  const canScroll = (el) => moves(el, 1)
  const atEnd = (el) => !canScroll(el) && moves(el, -1)
  const doc = document.scrollingElement || document.documentElement || document.body
  // A root that can still move down wins: the document, else the candidate
  // with the most overflow. With allowAtEnd, and only when no root can move
  // down, it returns the root at its end with the most overflow, so the step
  // loop ends on its stall detector at a real bottom rather than on "nothing
  // to scroll".
  const pickRoot = (allowAtEnd) => {
    if (canScroll(doc)) return doc
    let best = null
    let bestGain = 0
    let end = allowAtEnd && atEnd(doc) ? doc : null
    let endGain = end ? doc.scrollHeight - doc.clientHeight : 0
    const minHeight = Math.max((window.innerHeight || 0) / 2, 150)
    const inner = document.querySelectorAll('body *')
    const candidates = document.compatMode === 'CSS1Compat' ? [document.body, ...inner] : inner
    for (const el of candidates) {
      // An SVG document has no body.
      if (!el) continue
      const gain = el.scrollHeight - el.clientHeight
      if (el.clientHeight < minHeight) continue
      if (gain > bestGain && canScroll(el)) {
        best = el
        bestGain = gain
      } else if (allowAtEnd && gain > endGain && atEnd(el)) {
        end = el
        endGain = gain
      }
    }
    return best || end
  }
`

// Consent walls scroll-lock the page with overflow: hidden on <html>/<body>.
// When nothing scrolls but content overflows the viewport, lift the lock for
// the scroll phase ONLY. Returns the original inline overflow values
// ([html, body]) for the restore script, or null when no lock was lifted.
// A root at its end is not locked: a page loaded at a fragment near its
// bottom starts there.
const SCROLL_UNLOCK_SCRIPT = `(() => {
  ${SCROLL_HELPERS}
  if (pickRoot(true)) return null
  if (!doc || doc.scrollHeight <= doc.clientHeight + 2) return null
  const prior = []
  for (const el of [document.documentElement, document.body]) {
    prior.push(el ? el.style.overflow : '')
    if (el) el.style.overflow = 'visible'
  }
  return prior
})()`

// One scroll step: advance the root by one viewport (re-picked each step so a
// layout change mid-phase can't strand the loop) and report position/height
// for the main-process stall detector. null = nothing scrollable.
// The Companion relay admits this script and `scrollResetScript(null)` by the hash of their text, so
// an edit to either, or to SCROLL_HELPERS, has to change RELAY_SCRIPTS in @shared/companionRelay.
export const SCROLL_STEP_SCRIPT = `(() => {
  ${SCROLL_HELPERS}
  const root = pickRoot(true)
  if (!root) return null
  const viewportHeight = Math.max(root.clientHeight || 0, window.innerHeight || 0, 1)
  const maxY = Math.max(0, root.scrollHeight - viewportHeight)
  setScrollTop(root, Math.min(maxY, root.scrollTop + viewportHeight))
  return { y: root.scrollTop, height: root.scrollHeight, viewportHeight }
})()`

export function scrollResetScript(priorOverflow: string[] | null): string {
  return `(() => {
    ${SCROLL_HELPERS}
    const root = pickRoot()
    if (root) setScrollTop(root, 0)
    // pickRoot returns no root at its end, so a body the steps scrolled to its
    // end is reset here, and the artifacts start at the top of the page (#2005).
    if (document.compatMode === 'CSS1Compat' && document.body) setScrollTop(document.body, 0)
    window.scrollTo(0, 0)
    const prior = ${JSON.stringify(priorOverflow)}
    if (prior) {
      const els = [document.documentElement, document.body]
      for (let i = 0; i < els.length; i++) {
        if (els[i]) els[i].style.overflow = prior[i] ?? ''
      }
    }
  })()`
}

// A height the page reports goes into the signed entry, whose schema admits only
// a non-negative integer. The step script runs in the page's world, where a
// hostile page can redefine `scrollHeight`, so any other value is not recorded.
function recordableHeight(height: unknown): number | undefined {
  return typeof height === 'number' && Number.isSafeInteger(height) && height >= 0
    ? height
    : undefined
}

// Scrolls through the complete document (main-process-driven loop) to trigger
// lazy-loaded/infinite-scroll content before the artifacts are captured. The
// scroll lock lifted by SCROLL_UNLOCK_SCRIPT is restored before the screenshot
// and MHTML are taken, so they reflect what the page actually set.
// Returns where the loop ended (D5 of
// docs/plans/2026-10-10-capture-engine-first-slice.md). A step that throws, or
// a lifted lock that cannot be restored, fails the render, so no record says
// the phase failed.
export async function scrollToLoadLazyContent(
  wc: WebContents,
  timeoutMs: number
): Promise<ScrollToLoadRecord> {
  return scrollToLoadWith((script) => wc.executeJavaScript(script, true), timeoutMs, {
    unlock: true
  })
}

// The same loop for any way of running a script in the page. A launched browser runs the scripts
// over CDP in an isolated world and passes `unlock: false`: the overflow unlock is a style edit the
// page can observe, and the Operator is present to dismiss a consent wall (spec, "The Capture
// sequence", step 2). `maxContentHeight` is for a window that is not VIEWPORT.width wide.
export async function scrollToLoadWith(
  evaluate: (script: string) => Promise<unknown>,
  timeoutMs: number,
  {
    unlock,
    maxContentHeight = MAX_SCROLL_CONTENT_HEIGHT_PX
  }: { unlock: boolean; maxContentHeight?: number }
): Promise<ScrollToLoadRecord> {
  if (timeoutMs <= 0) return { requested: true, ran: false, scrollLockLifted: false }
  const deadlineAt = Date.now() + timeoutMs

  const priorOverflow = unlock ? ((await evaluate(SCROLL_UNLOCK_SCRIPT)) as string[] | null) : null
  let outcome: ScrollToLoadOutcome = 'time-budget'
  let endHeight: number | undefined
  let restoreFailed = false

  try {
    let stalls = 0
    let lastHeight = 0
    let lastY = -1

    while (Date.now() < deadlineAt) {
      const state = (await evaluate(SCROLL_STEP_SCRIPT)) as {
        y: number
        height: number
        viewportHeight: number
      } | null
      if (!state) {
        outcome = 'nothing-to-scroll'
        break
      }
      endHeight = recordableHeight(state.height)
      if (state.height >= maxContentHeight) {
        outcome = 'height-cap'
        break
      }

      // OSR composites continuously, so IntersectionObserver/rAF-driven lazy
      // loaders fire on their own between scroll steps — no forced frame needed.
      await sleep(SCROLL_PAUSE_MS)

      const atBottom = state.y + state.viewportHeight >= state.height - 2
      // A height that differs from the last step's, up or down, is either new
      // content or a step that moved on to another root (a second pane), and
      // either restarts the stall count.
      const noHeightGrowth = state.height === lastHeight
      const noScrollProgress = state.y <= lastY + 1

      if ((atBottom && noHeightGrowth) || (noHeightGrowth && noScrollProgress)) {
        stalls += 1
        if (stalls >= SCROLL_STALL_THRESHOLD) {
          outcome = 'stopped-growing'
          break
        }
      } else {
        stalls = 0
      }

      lastHeight = state.height
      lastY = state.y
    }
  } finally {
    try {
      await evaluate(scrollResetScript(priorOverflow))
    } catch (err) {
      restoreFailed = true
      logger.error('backgroundRenderer', 'backgroundRenderer.scroll_reset_failed', undefined, err)
    }
    await sleep(SCROLL_PAUSE_MS)
  }

  // A reset that only returns the scroll position to the top is cosmetic. One
  // that leaves a lifted lock in place would have the screenshot and MHTML taken
  // of a page the entry cannot describe (D5 has no field for it), so the render
  // fails, as it does for a step that throws.
  if (restoreFailed && priorOverflow !== null) {
    throw new Error("Could not restore the page's scroll lock after Scroll-to-load")
  }

  return {
    requested: true,
    ran: true,
    outcome,
    ...(endHeight !== undefined ? { endHeight } : {}),
    scrollLockLifted: priorOverflow !== null
  }
}

// The pixel dimensions a PNG states in its IHDR chunk, which the format puts
// first, straight after the 8-byte signature.
const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])

function pngDimensions(png: Buffer): { width: number; height: number } {
  if (
    png.length < 24 ||
    !png.subarray(0, 8).equals(PNG_SIGNATURE) ||
    png.toString('ascii', 12, 16) !== 'IHDR'
  ) {
    throw new Error('The screenshot is not a PNG')
  }
  return { width: png.readUInt32BE(16), height: png.readUInt32BE(20) }
}

// Returns the stored PNG with the D6 facts about it
// (docs/plans/2026-10-10-capture-engine-first-slice.md).
export async function captureFullPageScreenshot(
  wc: WebContents
): Promise<{ png: Buffer; record: ScreenshotRecord }> {
  return fullPageScreenshotWith(
    (method, params) => wc.debugger.sendCommand(method, params),
    VIEWPORT
  )
}

// The same screenshot for any way of sending the two `Page` commands. A launched browser sends
// them over its own CDP session, with its own fallback viewport.
export async function fullPageScreenshotWith(
  send: (method: string, params?: object) => Promise<unknown>,
  fallbackViewport: { width: number; height: number }
): Promise<{ png: Buffer; record: ScreenshotRecord }> {
  const metrics = (await send('Page.getLayoutMetrics')) as {
    cssContentSize?: { x: number; y: number; width: number; height: number }
  }

  // cssContentSize is the CSS-pixel content bounds captureScreenshot's clip
  // expects. The deprecated device-pixel contentSize would mis-scale on non-1 DPR
  // pages, so on the rare page that omits cssContentSize fall back to the known
  // viewport bounds. Capturing with no clip at all would bypass the MAX_CAPTURE_*
  // caps below and risk exceeding GPU texture limits on a large page.
  const contentSize = metrics.cssContentSize ?? { x: 0, y: 0, ...fallbackViewport }

  // getLayoutMetrics can omit dimensions on some pages; coalesce so a missing
  // field yields a valid 1px clip rather than NaN (which fails captureScreenshot).
  const width = Math.max(1, Math.ceil(contentSize.width ?? 0))
  const fullHeight = Math.max(1, Math.ceil(contentSize.height ?? 0))
  // Downscale so the output width fits the texture ceiling, and cap the
  // captured height so the total bitmap stays bounded — scroll discovery grows
  // infinite feeds up to MAX_SCROLL_CONTENT_HEIGHT_PX. The screenshot is
  // truncated at the cap; the MHTML and extracted text keep everything.
  const scale = Math.min(1, MAX_CAPTURE_DIMENSION_PX / width)
  const height = Math.min(
    fullHeight,
    MAX_CAPTURE_DIMENSION_PX,
    Math.max(1, Math.floor(MAX_CAPTURE_PIXELS / (width * scale * scale)))
  )

  // One beyond-viewport shot of the whole content box. This rasterizes the
  // entire content surface in one pass, which hung for minutes on tall pages
  // in the pre-OSR hidden window (never composited) — with OSR compositing
  // continuously it completes in ~1s even at the MAX_CAPTURE_* caps, so no
  // stitched-strip fallback is needed.
  const { data } = (await send('Page.captureScreenshot', {
    format: 'png',
    fromSurface: true,
    captureBeyondViewport: true,
    clip: {
      x: Math.max(0, contentSize.x || 0),
      y: Math.max(0, contentSize.y || 0),
      width,
      height,
      scale
    }
  })) as { data: string }

  const { png, trimmed } = await trimTrailingBackground(Buffer.from(data, 'base64'))
  const stored = pngDimensions(png)
  return {
    png,
    record: {
      scaled: scale < 1,
      truncated: height < fullHeight,
      trimmed,
      contentWidth: width,
      contentHeight: fullHeight,
      width: stored.width,
      height: stored.height
    }
  }
}

// The screenshot clips to the full document height, but ad/embed-heavy and
// lazy-recirculation pages reserve tall containers that never fill in the clean
// background session — leaving the capture with a large band of trailing
// whitespace below the real content (often >75% of a news article's height).
// Scan the captured screenshot from the bottom up and crop off the run of
// trailing rows that are uniformly the page's background colour (sampled from
// the bottom edge, so it adapts to white/grey/dark). Only trailing whitespace —
// below the last row with content — is removed; interior gaps are preserved,
// and a page that fills to its footer (or is all one colour) is left untouched.
// Cosmetic-only and fail-soft: any error returns the original screenshot.
// `trimmed` says whether the returned image is a crop of the input.
const TRIM_TOLERANCE = 8
const TRIM_PADDING_PX = 8

export async function trimTrailingBackground(
  png: Buffer
): Promise<{ png: Buffer; trimmed: boolean }> {
  const untouched = { png, trimmed: false }
  try {
    const { data, info } = await sharp(png).greyscale().raw().toBuffer({ resolveWithObject: true })
    const w = info.width
    const h = info.height
    const bg = data[(h - 1) * w + (w >> 1)]
    // A row counts as content when more than this many pixels differ from the
    // background — high enough to ignore JPEG/anti-alias speckle, low enough to
    // keep a thin divider rule or a short line of text.
    const minContentPx = Math.max(4, Math.round(w * 0.004))

    let lastContentRow = -1
    for (let y = h - 1; y >= 0; y--) {
      let diff = 0
      const base = y * w
      for (let x = 0; x < w; x++) {
        if (Math.abs(data[base + x] - bg) > TRIM_TOLERANCE && ++diff > minContentPx) break
      }
      if (diff > minContentPx) {
        lastContentRow = y
        break
      }
    }

    // Entirely background (blank capture) or nothing to trim: leave as-is.
    if (lastContentRow < 0) return untouched
    const cropHeight = Math.min(h, lastContentRow + 1 + TRIM_PADDING_PX)
    if (cropHeight >= h) return untouched

    const cropped = await sharp(png)
      .extract({ left: 0, top: 0, width: w, height: cropHeight })
      .png()
      .toBuffer()
    return { png: cropped, trimmed: true }
  } catch (err) {
    logger.error('backgroundRenderer', 'backgroundRenderer.trim_failed', undefined, err)
    return untouched
  }
}

// Image Source Pinning (ADR-0055, D4 of
// docs/plans/2026-10-10-capture-engine-first-slice.md). The MHTML serializer
// drops `srcset` and `sizes` from every <img> and keeps `src`, so an image the
// page displayed from a set of sources has its `src` set to the one it displayed,
// before the screenshot and the save. The scripts run in an isolated world: the
// page shares its DOM but not its JavaScript, so it cannot replace what they call
// or reach what they keep between calls. The main process keeps the clock and
// polls them.
export const PIN_WORLD_ID = 1843

// The images offered as sets that pinning considers: each <img> with `srcset`
// in the document, except a <picture>'s, whose sources the serializer keeps.
const IMAGE_SET_HELPERS = `
  const imageSets = () => Array.from(document.querySelectorAll('img[srcset]')).filter(
    (img) => !(img.parentElement && img.parentElement.localName === 'picture')
  )
  const shown = (img) => img.complete && img.naturalWidth > 0 && img.naturalHeight > 0
`

// How many images offered as sets are still loading. Each call keeps those
// images, so the last call of the settle wait holds the ones still loading when
// it ended, which the pin leaves out even if they finish before it runs
// (ruled 2026-10-26).
export const IMAGE_SETS_LOADING_SCRIPT = `(() => {
  ${IMAGE_SET_HELPERS}
  const loading = imageSets().filter((img) => !img.complete)
  globalThis.birdbrainUnsettled = new WeakSet(loading)
  return loading.length
})()`

// The candidates of an image's `srcset`, parsed as the HTML standard's "parse a
// srcset attribute" does, each URL resolved against the document. A candidate
// with an invalid descriptor is dropped, as the browser drops it. `src` joins as
// a 1x candidate when no candidate has a width or a density of 1, as the
// standard's "update the source set" adds it.
const SRCSET_HELPERS = `
  const DENSITY_WIDTH = 1000
  const WS = /[\\t\\n\\f\\r ]/
  const INTEGER = /^\\d+$/
  const FLOAT = /^-?(\\d+(\\.\\d+)?|\\.\\d+)([eE][+-]?\\d+)?$/
  const descriptorsOf = (tokens) => {
    let w
    let x
    let h
    for (const token of tokens) {
      const value = token.slice(0, -1)
      const kind = token.slice(-1)
      if (kind === 'w' && w === undefined && x === undefined && INTEGER.test(value)) {
        w = Number(value)
        if (w === 0) return null
      } else if (kind === 'x' && w === undefined && x === undefined && h === undefined) {
        if (!FLOAT.test(value) || Number(value) < 0) return null
        x = Number(value)
      } else if (kind === 'h' && h === undefined && x === undefined && INTEGER.test(value)) {
        h = Number(value)
        if (h === 0) return null
      } else {
        return null
      }
    }
    if (h !== undefined && w === undefined) return null
    return w !== undefined ? { w } : { x: x === undefined ? 1 : x }
  }
  const parseSrcset = (input) => {
    const candidates = []
    let pos = 0
    for (;;) {
      while (pos < input.length && (WS.test(input[pos]) || input[pos] === ',')) pos++
      if (pos >= input.length) return candidates
      const start = pos
      while (pos < input.length && !WS.test(input[pos])) pos++
      let url = input.slice(start, pos)
      const tokens = []
      if (/,$/.test(url)) {
        url = url.replace(/,+$/, '')
      } else {
        while (pos < input.length && WS.test(input[pos])) pos++
        let current = ''
        let state = 'in'
        for (;;) {
          const c = input[pos]
          if (state === 'in') {
            if (c === undefined) {
              if (current) tokens.push(current)
              break
            } else if (WS.test(c)) {
              if (current) tokens.push(current)
              current = ''
              state = 'after'
            } else if (c === ',') {
              pos++
              if (current) tokens.push(current)
              break
            } else {
              current += c
              if (c === '(') state = 'paren'
            }
          } else if (state === 'paren') {
            if (c === undefined) {
              tokens.push(current)
              break
            }
            current += c
            if (c === ')') state = 'in'
          } else if (c === undefined) {
            break
          } else if (!WS.test(c)) {
            state = 'in'
            pos--
          }
          pos++
        }
      }
      const descriptor = descriptorsOf(tokens)
      let resolved
      try {
        resolved = new URL(url, document.baseURI).href
      } catch {
        resolved = undefined
      }
      if (descriptor && resolved !== undefined) candidates.push({ url: resolved, ...descriptor })
    }
  }
  const sourceSetOf = (img) => {
    const set = parseSrcset(img.getAttribute('srcset') || '')
    const src = img.getAttribute('src')
    if (src && !set.some((c) => c.w !== undefined || c.x === 1)) {
      try {
        set.push({ url: new URL(src, document.baseURI).href, x: 1 })
      } catch {}
    }
    return set
  }
  // The candidate the image displayed: the one whose URL is its currentSrc, or
  // undefined when none is, or when candidates with that URL differ in descriptor.
  const displayedCandidate = (img, src) => {
    const matches = sourceSetOf(img).filter((c) => c.url === src)
    const [first] = matches
    if (!first) return undefined
    return matches.every((c) => c.w === first.w && c.x === first.x) ? first : undefined
  }
`

// Pins each image offered as a set that the page displayed (loaded, with a
// natural size) by setting its `src` to its `currentSrc`, before the screenshot
// (ruled 2026-10-30). `srcset` and `sizes` stay, so the browser chooses from the
// set again and keeps the copy it displayed, except for an image displayed from a
// candidate whose density is not 1x, which would then be shown from `src` at 1x
// or loaded again: its set is narrowed to the one candidate it displayed, keeping
// its density (ruled 2026-10-30, #1843). A width candidate keeps its width and
// the page's `sizes`. A density candidate is written as a width with a `sizes`
// that gives the same density, because the browser adds `src` to a set with no
// width descriptor as a 1x candidate and shows that one (measured 2026-10-30).
// An image whose displayed candidate cannot be told apart keeps its whole set. An
// image still loading when the settle wait ended, or that failed to load, is left
// as it is, and so is one shown from a `blob:` address (ruled 2026-10-29).
export const PIN_IMAGE_SOURCES_SCRIPT = `(() => {
  ${IMAGE_SET_HELPERS}
  ${SRCSET_HELPERS}
  const unsettled = globalThis.birdbrainUnsettled
  if (!unsettled) {
    throw new Error('The settle wait left no record: the page was replaced before the pin')
  }
  const pinned = []
  for (const img of imageSets()) {
    const src = img.currentSrc
    if (!src || src.startsWith('blob:') || unsettled.has(img) || !shown(img)) continue
    const displayed = displayedCandidate(img, src)
    if (displayed && displayed.w !== undefined) {
      img.srcset = src + ' ' + displayed.w + 'w'
    } else if (displayed && displayed.x > 0 && displayed.x !== 1) {
      img.srcset = src + ' ' + DENSITY_WIDTH + 'w'
      img.sizes = DENSITY_WIDTH / displayed.x + 'px'
    }
    img.src = src
    pinned.push({ img, src })
  }
  globalThis.birdbrainPinned = pinned
  return pinned.length
})()`

const PINNED_HELPERS = `
  const pinned = globalThis.birdbrainPinned
  if (!pinned) throw new Error('The pinned images are gone: the page was replaced since the pin')
`

// How many pinned images are loading, which they do only if the browser chose
// another source from the set when the pin set `src`.
export const PINNED_LOADING_SCRIPT = `(() => {
  ${PINNED_HELPERS}
  return pinned.filter(({ img }) => !img.complete).length
})()`

// The counts, taken after the screenshot over the DOM as it is then: an image the
// page removed or pointed elsewhere since the pin is not counted as pinned, and
// a pinned image counts as not loaded unless it holds an image with a natural size.
export const PINNED_COUNTS_SCRIPT = `(() => {
  ${IMAGE_SET_HELPERS}
  ${PINNED_HELPERS}
  const held = pinned.filter(({ img, src }) => img.isConnected && img.getAttribute('src') === src)
  return {
    pinnedImages: held.length,
    pinnedImagesNotLoaded: held.filter(({ img }) => !shown(img)).length
  }
})()`

function inPinWorld(wc: WebContents, code: string): Promise<unknown> {
  return wc.executeJavaScriptInIsolatedWorld(PIN_WORLD_ID, [{ code }])
}

// Polls `code` until it reports 0, or until `waitMs` has passed on the main
// process's clock.
async function untilNoneLeft(wc: WebContents, code: string, waitMs: number): Promise<void> {
  const deadlineAt = Date.now() + waitMs
  while ((await inPinWorld(wc, code)) !== 0 && Date.now() < deadlineAt) {
    await sleep(Math.min(PIN_POLL_MS, deadlineAt - Date.now()))
  }
}

// Gives the images offered as sets up to `waitMs` to finish loading, or fail,
// before the pin, which leaves out any still loading after it.
export function settleImageSets(wc: WebContents, waitMs: number): Promise<void> {
  return untilNoneLeft(wc, IMAGE_SETS_LOADING_SCRIPT, waitMs)
}

// Pins the image sources, and waits up to `waitMs` for any pinned image that
// started loading. A script that throws fails the render, as a Scroll-to-load
// step that throws does.
export async function pinImageSources(wc: WebContents, waitMs: number): Promise<void> {
  await inPinWorld(wc, PIN_IMAGE_SOURCES_SCRIPT)
  await untilNoneLeft(wc, PINNED_LOADING_SCRIPT, waitMs)
}

const MhtmlPartSchema = CaptureInventorySchema.shape.mhtml

// Counts the pinned images and returns the inventory's MHTML part, parsed with
// the strict schema. That part has no failed form (D4), so a script that throws,
// or counts the schema refuses, fails the render. A pinned image still loading
// is counted, not a failure.
export async function countPinnedImages(wc: WebContents): Promise<ImageSourcePinning> {
  const counts = (await inPinWorld(wc, PINNED_COUNTS_SCRIPT)) as {
    pinnedImages?: unknown
    pinnedImagesNotLoaded?: unknown
  } | null
  const parsed = MhtmlPartSchema.safeParse({
    present: true,
    pinnedImages: counts?.pinnedImages,
    pinnedImagesNotLoaded: counts?.pinnedImagesNotLoaded
  })
  if (!parsed.success) {
    const issues = parsed.error.issues.map(({ message }) => message).join('; ')
    throw new Error(`Image Source Pinning returned counts the schema refuses: ${issues}`)
  }
  return parsed.data
}

class PrintTimeout extends Error {
  constructor(ms: number) {
    super(`The print did not settle within ${ms}ms`)
    this.name = 'PrintTimeout'
  }
}

// The page as the render saved it, which the stored Capture describes.
interface SavedPage {
  url: string
  title: string
  httpStatus: number
  // Main-frame navigations committed by the save.
  navigations: number
  // The last of them, so Bound TLS Details follow the saved page, not a later one;
  // undefined when a navigation committed after collection stopped, a same-address
  // reload included, since no recorded request loaded the saved page (ruling of
  // 2026-10-30 on #2000).
  committedUrl: string | undefined
}

// How the hidden window prints (step 10 of
// docs/plans/2026-10-10-capture-engine-first-slice.md), for `printPdf` to run
// last. A print shows whatever the window holds, so a page that left the saved
// document, or changed its address in place, would be printed as another page:
// it is not printed, and a PDF of a page the window reports navigated while it
// printed is discarded (review of #2000). The print runs under `boundMs`, with
// Electron's defaults, the options the probe printed with.
function hiddenWindowPrint(
  wc: WebContents,
  { saved, navigations, boundMs }: { saved: SavedPage; navigations: () => number; boundMs: number }
): PrintChannel {
  const navigatedTo = (): string | null => {
    const url = wc.getURL()
    return url !== saved.url || navigations() !== saved.navigations ? url : null
  }
  // Each refusal carries a code because the log drops the message that names it (#2268).
  return {
    check() {
      const before = navigatedTo()
      if (before !== null) {
        throw Object.assign(
          new Error(`The page navigated after it was saved, to ${before}, so it was not printed`),
          { code: 'NAVIGATED_BEFORE_PRINT' }
        )
      }
    },
    async print() {
      if (boundMs <= 0) {
        throw Object.assign(new Error('The Recapture timeout left no time for the print'), {
          code: 'NO_TIME_FOR_PRINT'
        })
      }
      let timer: NodeJS.Timeout | undefined
      const bound = new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new PrintTimeout(boundMs)), boundMs)
      })
      const bytes = await Promise.race([wc.printToPDF({}), bound]).finally(() =>
        clearTimeout(timer)
      )
      const during = navigatedTo()
      if (during !== null) {
        throw Object.assign(
          new Error(`The page navigated while it printed, to ${during}, so the PDF was discarded`),
          { code: 'NAVIGATED_DURING_PRINT' }
        )
      }
      return bytes
    }
  }
}

// A load that failed at the proxy names the proxy, so the Operator can tell a
// stopped Tor from an unreachable site. Chromium reports those failures as
// ERR_PROXY_*, ERR_SOCKS_*, ERR_TUNNEL_* or ERR_NO_SUPPORTED_PROXIES. The address
// appears only in the failure message, never in a stored Capture.
function proxyFailure(err: unknown, egress: KnownEgress): Error | null {
  if (egress.kind === 'direct') return null
  const message = err instanceof Error ? err.message : String(err)
  if (!/ERR_(PROXY_|SOCKS_|TUNNEL_|NO_SUPPORTED_PROXIES)/.test(message)) return null
  return new Error(`Could not go through the Egress proxy ${egress.proxyUrl}: ${message}`)
}

const STEP_DURATION_KEYS = {
  setup: 'setupMs',
  load: 'loadMs',
  'network-idle': 'networkIdleMs',
  scroll: 'scrollMs',
  'post-scroll-idle': 'postScrollIdleMs',
  settle: 'settleMs',
  images: 'imagesMs',
  artifacts: 'artifactsMs',
  'transaction-record': 'transactionRecordMs',
  pdf: 'pdfMs'
} as const satisfies Record<RenderStep, LogContextKey>

interface StepClock {
  enter: (step: RenderStep) => void
  // Ends the clock and closes the step it is in, so a failed render's last step
  // is timed to the failure. Steps entered after it are neither timed nor heard,
  // and a second call returns what the first did.
  stop: () => { reached: RenderStep; durations: LogContext }
}

// Times each step of a render for its log line (#2127), from `first`, and tells
// `onStep` of each.
function createStepClock(first: RenderStep, onStep?: (step: RenderStep) => void): StepClock {
  const durations: LogContext = {}
  let current = first
  let enteredAt = Date.now()
  let stopped = false
  onStep?.(first)
  const close = (): void => {
    durations[STEP_DURATION_KEYS[current]] = Date.now() - enteredAt
  }
  return {
    enter(step) {
      if (stopped) return
      close()
      current = step
      enteredAt = Date.now()
      onStep?.(step)
    },
    stop() {
      if (!stopped) close()
      stopped = true
      return { reached: current, durations }
    }
  }
}

// Renders a URL in a locked-down, invisible BrowserWindow with a fresh
// in-memory session (no persist: prefix = nothing touches disk, nothing is
// shared with the app or previous jobs). A hostile page runs in our process,
// so: sandboxed, isolated, no node, every permission denied, popups denied,
// window destroyed in finally. The only preload is the consent blocker's
// isolated cosmetic-filter bridge (see below).
//
// With `personaId` the session is that Persona's instead (#1499): persistent, so
// the page gets the Persona's cookies, and shared with the Persona's earlier and
// later renders. The queue runs one render on it at a time. Each render sets the
// Egress again, clears the service workers and cache storage a page left, and
// takes off its own consent blocking and request listeners as it ends. Only a
// failed undo of the consent blocking enable is reported to the queue
// (`PersonaSessionUnusable`); a disable that throws at teardown is logged, and
// the session is used again.
export const renderPageInHiddenWindow: RenderPage = async (
  url,
  { timeoutMs, captureId, toolVersion, onStep, signal, onEnd, personaId }
) => {
  // An Egress that could not be read sends nothing, so no window is made (ADR-0032).
  const egress = knownEgress()
  // A window's `partition` cannot turn the HTTP cache off, so the window takes the session.
  const personaSession = personaId === undefined ? undefined : openRenderSession(personaId)

  // Offscreen rendering (OSR), NOT a plain show:false window. A hidden window
  // never composites, so JS/SPA sites (CNN, most news) never lay out or hydrate,
  // and IntersectionObserver/requestAnimationFrame never fire — lazy content
  // stays unloaded. OSR runs the compositor to an offscreen surface: the page
  // renders and IO/rAF fire naturally, while nothing is ever shown on screen
  // (silent background preserved). This also removed the per-scroll-step forced
  // CDP screenshot, which rasterized the whole surface (~6.5s/call on heavy
  // pages) and blew the recapture budget on ad-heavy sites.
  const win = new BrowserWindow({
    show: false,
    width: VIEWPORT.width,
    height: VIEWPORT.height,
    webPreferences: {
      sandbox: true,
      contextIsolation: true,
      nodeIntegration: false,
      ...(personaSession
        ? { session: personaSession }
        : { partition: `recapture-${randomUUID()}` }),
      backgroundThrottling: false,
      offscreen: true
    }
  })
  win.webContents.setFrameRate(30)

  const tmpPath = join(app.getPath('temp'), `birdbrain-recapture-${randomUUID()}.mhtml`)

  // The time left counts from the moment the deadline timer starts, so setup before the
  // first load, such as a slow `setProxy`, cannot let a phase settle after the deadline.
  const startedAt = Date.now()
  const steps = createStepClock('setup', onStep)
  const remainingMs = (reserveMs = 0) =>
    Math.max(0, timeoutMs - (Date.now() - startedAt) - reserveMs)
  // The render will return no page: `onEnd` hears it once, as soon as it is known.
  let endHeard = false
  const hearEnd = (): void => {
    if (endHeard) return
    endHeard = true
    onEnd?.()
  }

  // The deadline, a cancel through `signal` and a refused hop end the render the same way, and
  // the first of them decides its error. `abandoned` is set as it ends, before anything else
  // runs, because the render itself goes on until a call on the destroyed window throws, and the
  // Transaction Record and PDF steps catch their own failures.
  let abandoned = false
  let endRender: (err: Error) => void = () => {}
  const ended = new Promise<never>((_, reject) => {
    endRender = (err) => {
      if (abandoned) return
      abandoned = true
      hearEnd()
      reject(err)
    }
  })
  const deadlineTimer = setTimeout(() => endRender(new RecaptureTimeout(timeoutMs)), timeoutMs)
  const cancel = (): void => endRender(new RecaptureCancelled())
  if (signal?.aborted) cancel()
  else signal?.addEventListener('abort', cancel, { once: true })

  // A public page can send the render to the Operator's own machine or network by a
  // server redirect or by navigating itself (#1726). Chromium asks before each main-frame
  // hop; a refused hop is stopped before any request goes to the address, and ends the
  // render the way the deadline does, so nothing from it is rendered or stored.
  const checkHop = (details: { url: string; isMainFrame: boolean; preventDefault: () => void }) => {
    if (!details.isMainFrame) return
    const addressClass = refusedAddressClass(details.url)
    if (!addressClass) return
    details.preventDefault()
    endRender(new RefusedAddressError(addressClass))
  }

  const wc = win.webContents
  // Captured up front: cleanup can run after win.destroy() (the timeout path),
  // when wc.session would throw — but the partition session object outlives the
  // window and the blocker/webRequest teardown still needs it.
  const session = wc.session
  let networkTracker: NetworkIdleTracker | undefined
  let recorder: TransactionRecorder | undefined
  // Whether this render's own enable is in force. A Persona's session outlives the render, so a
  // teardown that runs late must not take the blocking of the render that followed.
  let blocking = false
  // An ended render does nothing more to a Persona's session, which the next render may hold.
  const stopIfEnded = (): void => {
    if (abandoned && personaSession) throw new Error('The render ended before it returned its page')
  }

  // Step-level idempotent teardown — NOT a single once-guard. Both the inner
  // finally and the outer timeout path invoke this, and the blocker may only be
  // enabled AFTER the timeout already ran cleanup (render() is still awaiting
  // getConsentBlocker() when the deadline fires). A single guard would skip the
  // blocker teardown in that race and leave the session enabled. Each release
  // re-checks its own state instead, and is wrapped so a post-destroy call can't
  // throw out of cleanup.
  const cleanup = () => {
    try {
      // Per session: a render running at the same time keeps its blocking.
      if (blocking) {
        blocking = false
        disableConsentBlocking(session)
      }
    } catch (err) {
      logger.error(
        'backgroundRenderer',
        'backgroundRenderer.consent_blocker_disable_failed',
        undefined,
        err
      )
    }
    try {
      networkTracker?.dispose()
    } catch {
      // Session already torn down with the window — listeners went with it.
    }
    networkTracker = undefined
    recorder?.dispose()
    recorder = undefined
    try {
      if (wc.debugger.isAttached()) wc.debugger.detach()
    } catch {
      // webContents already destroyed — its debugger went with it.
    }
  }

  async function render(): Promise<RenderedPage> {
    // The Egress goes on the partition before anything loads (ADR-0032): every
    // request of the render, the first included, leaves through the proxy or fails.
    // WebRTC may then use UDP only through it. Direct leaves the session as it was.
    // A Persona's session may carry the proxy of an earlier render, so it takes the
    // Egress every time, Direct included. Its connections are then closed, as
    // Electron's `setProxy` documentation advises, so no pooled socket of the
    // earlier route is reused.
    if (egress.kind !== 'direct' || personaSession) {
      await session.setProxy(proxyConfigFor(egress))
      stopIfEnded()
    }
    if (egress.kind !== 'direct') wc.setWebRTCIPHandlingPolicy('disable_non_proxied_udp')
    if (personaSession) {
      await session.closeAllConnections()
      stopIfEnded()
      // A service worker an earlier page left answers this render's document without
      // the network (e2e/recapture-persona.spec.ts fails without this clear). The
      // cookies, local storage and IndexedDB stay (#1499, ruling 2).
      await session.clearStorageData({ storages: ['serviceworkers', 'cachestorage'] })
      stopIfEnded()
    }

    wc.session.setPermissionRequestHandler((_wc, _permission, callback) => callback(false))
    // Without a check handler, permission checks (Notification.permission,
    // navigator.permissions.query) report `granted` while every request above is
    // refused; denying checks makes the page see the policy the render enforces.
    wc.session.setPermissionCheckHandler(() => false)
    wc.setWindowOpenHandler(() => ({ action: 'deny' }))
    wc.setAudioMuted(true)
    // Test-only: a build that reads the switch accepts the e2e fixture's TLS
    // leaf. A packaged build installs nothing here.
    const certificateAllowance = testCertificateAllowance()
    if (certificateAllowance) session.setCertificateVerifyProc(certificateAllowance)

    wc.on('will-redirect', checkHop)
    wc.on('will-navigate', checkHop)

    let httpStatus = 0
    let navigations = 0
    // Bound TLS Details are signed only for the page this names (`boundTlsOf`).
    let committedUrl = ''
    wc.on('did-navigate', (_event, navUrl, httpResponseCode) => {
      httpStatus = httpResponseCode
      navigations += 1
      committedUrl = navUrl
    })

    // The debugger is attached for the whole render, and its Network domain
    // records the Transaction Record. Network idle is still tracked on the
    // session's webRequest API.
    wc.debugger.attach('1.3')

    // `Network.enable` gets no answer on a window that has not navigated, so a
    // blank page loads first (probe spike). The page then reads one more
    // `history.length` entry than a direct load gives it, a known limitation
    // (renderer spike, question 7), and can go back to the blank page, which
    // `boundTlsOf` then signs no details for.
    recorder = createTransactionRecorder(wc.debugger)
    const activeRecorder = recorder
    await wc.loadURL('about:blank')
    const recording = await activeRecorder.start()

    // Neutralize consent/cookie-notice overlays before the page loads: the fresh
    // session guarantees every consent wall fires, and walls scroll-lock the page
    // (starving the lazy-load phase) and obscure the screenshot. Fail-soft — a
    // capture without suppression beats no capture. Enabled before the idle
    // tracker so blocked requests never register as pending. Note this DOES add
    // the blocker's isolated preload to this otherwise preload-free window; it
    // only bridges cosmetic-filter lookups over IPC and exposes nothing to the
    // page (contextIsolation holds).
    let consentSuppression: ConsentSuppression | undefined
    const blocker = await getConsentBlocker()
    stopIfEnded()
    if (blocker) {
      try {
        enableConsentBlocking(blocker, session)
        blocking = true
        consentSuppression = 'filter-list'
      } catch (err) {
        logger.error(
          'backgroundRenderer',
          'backgroundRenderer.consent_blocker_enable_failed',
          undefined,
          err
        )
        // Filters may still apply to this session, so no Capture may record none: the render ends.
        // A Persona's session would carry them into its next render, so the queue is told.
        if (err instanceof ConsentBlockingUndoFailed) {
          throw personaSession ? new PersonaSessionUnusable(err) : err
        }
      }
    }

    try {
      networkTracker = createNetworkIdleTracker(session)
      steps.enter('load')
      try {
        await wc.loadURL(url)
      } catch (err) {
        throw proxyFailure(err, egress) ?? err
      }
      steps.enter('network-idle')
      await waitForDocumentComplete(wc, remainingMs(FINAL_ARTIFACT_RESERVE_MS))
      await networkTracker.waitForIdle(
        NETWORK_IDLE_MS,
        clampPhaseMs(remainingMs(FINAL_ARTIFACT_RESERVE_MS), INITIAL_NETWORK_IDLE_MAX_MS)
      )

      // Scroll through the complete document to trigger lazy-loaded/infinite-scroll
      // content before saving the MHTML. Unlike the original 30-viewport cap, this
      // runs until the page bottom is stable or the recapture budget is exhausted.
      steps.enter('scroll')
      const scrollToLoad = await scrollToLoadLazyContent(
        wc,
        clampPhaseMs(remainingMs(FINAL_ARTIFACT_RESERVE_MS), MAX_SCROLL_PHASE_MS)
      )
      steps.enter('post-scroll-idle')
      await networkTracker.waitForIdle(
        NETWORK_IDLE_MS,
        clampPhaseMs(remainingMs(FINAL_ARTIFACT_RESERVE_MS), POST_SCROLL_NETWORK_IDLE_MAX_MS)
      )
      steps.enter('settle')
      await sleep(Math.min(FINAL_SETTLE_MS, remainingMs(FINAL_ARTIFACT_RESERVE_MS)))
      steps.enter('images')
      await settleImageSets(
        wc,
        clampPhaseMs(remainingMs(FINAL_ARTIFACT_RESERVE_MS), IMAGE_SET_SETTLE_MAX_MS)
      )

      // Before the screenshot: once it has run, the browser no longer holds in memory
      // the images it displayed, so a pin after it would load again each one with no
      // fresh copy in the HTTP cache (ruled 2026-10-30).
      await pinImageSources(
        wc,
        clampPhaseMs(remainingMs(FINAL_ARTIFACT_RESERVE_MS), PIN_LOAD_MAX_MS)
      )

      steps.enter('artifacts')
      const { png: screenshot, record: screenshotRecord } = await captureFullPageScreenshot(wc)
      const imageSourcePinning = await countPinnedImages(wc)

      // Collection stops after the pin, so a request the pin makes is in the
      // Transaction Record (ruled 2026-10-26), and after the screenshot, which can
      // load a pinned image again, and just before the save, during which the
      // renderer spike saw no request and no event.
      activeRecorder.stop()
      const navigationsAtStop = navigations
      const recordedAt = new Date().toISOString()
      await wc.savePage(tmpPath, 'MHTML')
      // The Capture is stored under the page the save took, read before anything else
      // awaits: a page can navigate itself during the steps that follow (review of #2000).
      const saved: SavedPage = {
        url: wc.getURL(),
        title: wc.getTitle(),
        httpStatus,
        navigations,
        committedUrl: navigations === navigationsAtStop ? committedUrl : undefined
      }

      // Undefined for a page with no body, which has no text; '' is a body whose text is empty.
      const read: unknown = await wc.executeJavaScript(
        'document.body ? document.body.innerText : null'
      )
      const text = typeof read === 'string' ? read : undefined

      const userAgent = wc.getUserAgent()
      const browserVersion = `Chrome/${process.versions.chrome}`
      steps.enter('transaction-record')
      const transactionRecord: TransactionRecordOutcome = recording
        ? await finishTransactionRecord(activeRecorder, {
            collectMs: BODY_COLLECT_MAX_MS,
            collectReserveMs: BODY_COLLECT_RESERVE_MS,
            writeMs: RECORD_WRITE_TIMEOUT_MS,
            printMs: PRINT_TIMEOUT_MS,
            timeLeftMs: () => remainingMs(END_MARGIN_MS),
            committedUrl: saved.committedUrl,
            writer: {
              captureId,
              birdbrainVersion: toolVersion,
              browserVersion,
              userAgent,
              egress: egress.kind,
              date: recordedAt
            }
          })
        : {
            present: false,
            reason: 'failed',
            error: new Error('Network.enable failed or did not answer on the page')
          }

      // Last, under its own bound cut to the time left (PRINT_TIMEOUT_MS).
      steps.enter('pdf')
      const pdf = await printPdf(
        screenshotRecord.contentHeight,
        hiddenWindowPrint(wc, {
          saved,
          navigations: () => navigations,
          boundMs: Math.min(PRINT_TIMEOUT_MS, remainingMs(END_MARGIN_MS))
        })
      )
      // The print is the last step timed; the teardown below is not part of it.
      steps.stop()

      // An ended render's temp file is removed, or is about to be, and a stream opened on it
      // would fail with no listener, an uncaught exception in the main process.
      if (abandoned) throw new Error('The render ended before it returned its page')
      return {
        mhtmlStream: createReadStream(tmpPath) as unknown as AsyncIterable<Uint8Array>,
        screenshot,
        screenshotRecord,
        scrollToLoad,
        imageSourcePinning,
        text,
        title: saved.title,
        finalUrl: saved.url,
        httpStatus: saved.httpStatus,
        userAgent,
        browserVersion,
        consentSuppression,
        transactionRecord,
        pdf,
        egress: captureEgressOf(egress),
        cleanup: async () => {
          if (!win.isDestroyed()) win.destroy()
          await unlink(tmpPath).catch(() => {})
        }
      }
    } finally {
      cleanup()
      // A save still in flight as the render ended can write the file after it was removed.
      if (abandoned) await unlink(tmpPath).catch(() => {})
    }
  }

  // A line's context: the job's capture id, the time since the deadline started,
  // and each step timed so far.
  const timings = (durations: LogContext, ms = Date.now() - startedAt): LogContext => ({
    captureId: ident(captureId),
    ms,
    ...durations
  })

  const rendering = render()
  let page: RenderedPage
  try {
    page = await Promise.race([rendering, ended])
  } catch (err) {
    hearEnd()
    const { reached, durations } = steps.stop()
    const failedMs = Date.now() - startedAt
    // Destroying the window cancels the in-flight render: its next webContents
    // call rejects. Wait for it to settle so a mid-flight savePage can't
    // recreate the temp file after we delete it — but bound the wait, since
    // Electron doesn't guarantee an already in-flight webContents promise ever
    // settles after destroy (electron/electron#9102).
    cleanup()
    if (!win.isDestroyed()) win.destroy()
    await Promise.race([rendering.catch(() => {}), sleep(2000)])
    await unlink(tmpPath).catch(() => {})
    // Logged after the teardown, so a log call that throws leaves no window. A refused hop
    // ends the job skipped, which the job's own line records.
    if (!(err instanceof RefusedAddressError)) {
      logger.info(
        'backgroundRenderer',
        'backgroundRenderer.render_failed',
        { ...timings(durations, failedMs), step: tag(reached, 'backgroundJobStep') },
        err
      )
    }
    throw err
  } finally {
    clearTimeout(deadlineTimer)
    signal?.removeEventListener('abort', cancel)
  }
  logger.info(
    'backgroundRenderer',
    'backgroundRenderer.render_completed',
    timings(steps.stop().durations)
  )
  return page
}
