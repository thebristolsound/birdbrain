import { finishFields } from '../../packages/capture-finish/inventory'
import { printPdf } from '../../packages/capture-finish/pdf'
import type { ScreenshotRecord } from '../../packages/capture-finish/inventory'
import { MAX_SCREENSHOT_SIZE } from '@shared/constants'
import type { CaptureInventory, ScrollToLoadRecord } from '@shared/schemas'
import type { BoundTlsAbsence } from '@shared/types'
import { canonicalizeUrl } from '@shared/urlCanonicalize'
import {
  fullPageScreenshotWith,
  INITIAL_NETWORK_IDLE_MAX_MS,
  MAX_CAPTURE_PIXELS,
  NETWORK_IDLE_MS,
  scrollToLoadWith
} from '@main/services/backgroundRenderer'
import { readTab } from '@main/services/companionRelay'
import { CaptureAbandoned } from '@main/services/launchedBrowser/captureTab'
import { codedError, type CdpClient } from '@main/services/launchedBrowser/cdpClient'
import type { CdpMethod, CdpParams, CdpResult } from '@main/services/launchedBrowser/commands'

// The Capture sequence for a tab of the Operator's own browser (#2380; Companion design, D6 to D9),
// steps 2 to 10 of D7: Scroll-to-load when asked, a bounded wait for quiet, the cut, the
// screenshot, MHTML, the page text, the PDF last. It drives the tab over the Companion relay and
// returns the artifacts. It writes nothing, and nothing calls it yet: the relay's own task is still
// `readTab`.
//
// The Companion was not attached when the page loaded, so there is no Transaction Record and no
// recording to say that the tab moved on. Each command is therefore sent in one turn with
// `Page.getFrameTree` after it, and an answer counts only while the main frame still holds the
// document the Capture began on. A new page can give the number of this session's isolated world to
// a world of its own, and choose what a script returns there.

const COMPANION_TIMINGS = {
  networkIdleMs: NETWORK_IDLE_MS,
  networkIdleMaxMs: INITIAL_NETWORK_IDLE_MAX_MS,
  pollMs: 250,
  // The ceiling the extension's own scrolling Capture has (D9).
  scrollMaxMs: 120_000
}

const WORLD_NAME = 'birdbrain-capture'
// The browser rounds the clip to whole pixels, which moves the width by one.
const WIDTH_TOLERANCE_PX = 2

// The scripts, which run in the session's isolated world. RELAY_SCRIPTS in @shared/companionRelay
// lists each by the hash of its text, so an edit here has to change the hash there, and an older
// Companion refuses the new text. Scroll-to-load's two are in backgroundRenderer.ts.
export const PIXEL_RATIO_SCRIPT = 'devicePixelRatio'

// `application/pdf` in the browser's PDF viewer (amendment A5).
export const CONTENT_TYPE_SCRIPT = 'document.contentType'

export const PAGE_TEXT_SCRIPT = 'document.body ? document.body.innerText : ""'

// How many of the page's loads have finished since the first call, by an observer and not the
// page's own list, which holds 250 entries and which the page can clear (amendment A6). A load
// still in flight does not show, nor does one inside a frame.
export const FINISHED_LOADS_SCRIPT = `(() => {
  if (!Object.hasOwn(globalThis, 'birdbrainLoads')) {
    globalThis.birdbrainLoads = 0
    new PerformanceObserver((list) => {
      globalThis.birdbrainLoads += list.getEntries().length
    }).observe({ type: 'resource' })
  }
  return globalThis.birdbrainLoads
})()`

// What `removeInjectedBirdbrainUi` (extension/src/captureHygiene.ts) takes out, by the same
// selectors (D6): nodes, and the Selector highlight, which is an entry in the page's registry of
// highlights and no node. The unmarked one is a toast of an extension version from before the marker.
export const BIRDBRAIN_NODES_SCRIPT = `(() => {
  const marked = document.querySelectorAll(
    'div[data-birdbrain-ui="capture-toast"], div[data-birdbrain-ui="selection-bar"], ' +
      'mark.birdbrain-selector-highlight, style[data-birdbrain-highlight="true"], ' +
      'div[id^="birdbrain-styles-"]'
  )
  const unmarked = Array.from(document.querySelectorAll('div#birdbrain-capture-toast')).filter(
    (node) => node.shadowRoot && node.shadowRoot.querySelector('.toast')
  )
  const highlights = CSS.highlights.has('birdbrain-selector-highlight') ? 1 : 0
  return marked.length + unmarked.length + highlights
})()`

export interface CompanionCaptureInput {
  /** The relay session's client, on the tab. */
  client: CdpClient
  /** The address the Capture was admitted for. */
  url: string
  scrollToLoad: boolean
  /** The `captureScreenshots` setting. */
  captureScreenshots: boolean
  timings?: Partial<typeof COMPANION_TIMINGS>
}

export interface CompanionArtifacts {
  /** The cut, by the main process's clock, as ISO 8601. */
  capturedAt: string
  url: string
  title: string
  mhtml: Buffer
  screenshot?: Buffer
  text: string
  pdf?: Buffer
  inventory: CaptureInventory
  scrollToLoad: ScrollToLoadRecord
  boundTlsAbsent?: BoundTlsAbsence
  /** Why the screenshot or the PDF failed, for the diagnostic log; never signed. */
  errors: unknown[]
}

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms))

/**
 * Takes one Capture of the tab. Rejects when the Capture is abandoned, and then nothing of it may
 * be stored: the tab left the page or its address changed (`CaptureAbandoned`), a Birdbrain node was
 * on the page (`BIRDBRAIN_UI_ON_PAGE`), the tab shows the browser's PDF viewer
 * (`PDF_NOT_CAPTURED`), Scroll-to-load, the MHTML or the page text failed, or the page did not answer
 * within a turn's limit, which ends the session. A screenshot or a PDF that fails, or that takes
 * longer than `RELAY_OPTIONAL_MS`, is absent from what it returns, and the inventory says so.
 */
export async function captureThroughCompanion(
  input: CompanionCaptureInput
): Promise<CompanionArtifacts> {
  const { client, captureScreenshots } = input
  const timings = { ...COMPANION_TIMINGS, ...input.timings }

  const { frame } = (await client.send('Page.getFrameTree', {})).frameTree
  if (!frame.loaderId) throw new Error('The browser names no document in this tab')

  // Once the tab has left the page, nothing more is sent to it and the Capture stays abandoned.
  let left = false
  const onSamePage = async <T>(command: () => Promise<T>): Promise<T> => {
    if (left) throw new CaptureAbandoned()
    const [answer, tree] = await Promise.allSettled([
      command(),
      client.send('Page.getFrameTree', {})
    ])
    if (tree.status === 'fulfilled' && tree.value.frameTree.frame.loaderId !== frame.loaderId) {
      left = true
      throw new CaptureAbandoned()
    }
    if (answer.status === 'rejected') throw answer.reason
    if (tree.status === 'rejected') throw tree.reason
    return answer.value
  }
  const send = <M extends CdpMethod>(method: M, params: CdpParams<M>): Promise<CdpResult<M>> =>
    onSamePage(() => client.send(method, params))

  const { executionContextId: contextId } = await send('Page.createIsolatedWorld', {
    frameId: frame.id,
    worldName: WORLD_NAME
  })
  const evaluate = async (expression: string): Promise<unknown> => {
    const { result, exceptionDetails } = await send('Runtime.evaluate', {
      expression,
      contextId,
      returnByValue: true
    })
    if (exceptionDetails) {
      throw new Error(`A script in the isolated world failed: ${exceptionDetails.text}`)
    }
    // The scroll step's `null` means that nothing scrolls, so an answer that lost its value fails.
    if (!('value' in result) && result.type !== 'undefined') {
      throw new Error('A script in the isolated world gave no value')
    }
    return result.value
  }
  const evaluateTo = async <T extends 'number' | 'string'>(
    type: T,
    what: string,
    script: string
  ): Promise<T extends 'number' ? number : string> => {
    const value = await evaluate(script)
    if (typeof value !== type) throw new Error(`The page gave no ${what}`)
    return value as T extends 'number' ? number : string
  }

  // The address and title, once the page is shown to hold nothing of Birdbrain's (D6).
  const readCleanPage = async (): Promise<{ url: string; title: string }> => {
    const nodes = await evaluateTo('number', 'count of Birdbrain nodes', BIRDBRAIN_NODES_SCRIPT)
    if (nodes !== 0) {
      throw codedError(
        "Birdbrain's own interface was still on the page, so the Capture was abandoned.",
        'BIRDBRAIN_UI_ON_PAGE'
      )
    }
    return onSamePage(() => readTab(client))
  }

  const waitForQuiet = async (): Promise<void> => {
    const startedAt = Date.now()
    let quietSince = startedAt
    let finished: number | undefined
    for (;;) {
      const count = await evaluateTo('number', 'count of finished loads', FINISHED_LOADS_SCRIPT)
      const now = Date.now()
      if (count !== finished) quietSince = now
      finished = count
      if (now - quietSince >= timings.networkIdleMs) return
      if (now - startedAt >= timings.networkIdleMaxMs) return
      await sleep(timings.pollMs)
    }
  }

  // The page's height budget is the screenshot's, at the width of the Operator's window (D9).
  const scroll = async (): Promise<ScrollToLoadRecord> => {
    const { cssLayoutViewport } = await send('Page.getLayoutMetrics', {})
    if (!cssLayoutViewport?.clientWidth) throw new Error('The page gave no window width')
    return scrollToLoadWith(evaluate, timings.scrollMaxMs, {
      unlock: false,
      maxContentHeight: Math.floor(MAX_CAPTURE_PIXELS / cssLayoutViewport.clientWidth)
    })
  }

  const contentSize = async () => {
    const { cssContentSize, cssVisualViewport } = await send('Page.getLayoutMetrics', {})
    if (!cssContentSize) throw new Error('The page gave no content size')
    return { ...cssContentSize, zoom: cssVisualViewport?.zoom }
  }

  // The image comes back at the CSS size (amendment A1). The browser returns the clip in the
  // display's pixels, so its scale is divided by the ratio. It reads the clip itself in pixels that
  // the browser's zoom has already enlarged, and the zoom is part of the ratio, so the clip is
  // multiplied by it. The record keeps the renderer's own factor, so `scaled` never means the
  // display or the zoom.
  const takeScreenshot = async (
    size: Awaited<ReturnType<typeof contentSize>>
  ): Promise<{ png: Buffer; record: ScreenshotRecord }> => {
    const ratio = await evaluateTo('number', 'device pixel ratio', PIXEL_RATIO_SCRIPT)
    const { zoom } = size
    if (!(ratio > 0) || !zoom) throw new Error('The page gave no device pixel ratio or zoom')
    let expectedWidth = 0
    const taken = await fullPageScreenshotWith(async (method, params) => {
      if (method === 'Page.getLayoutMetrics') return { cssContentSize: size }
      const { clip, ...rest } = params as Required<CdpParams<'Page.captureScreenshot'>>
      expectedWidth = clip.width * clip.scale
      return send('Page.captureScreenshot', {
        ...rest,
        clip: {
          x: clip.x * zoom,
          y: clip.y * zoom,
          width: clip.width * zoom,
          height: clip.height * zoom,
          scale: clip.scale / ratio
        }
      })
    }, size)
    // An image of another width shows another part of the page than the record states.
    if (Math.abs(taken.record.width - expectedWidth) > WIDTH_TOLERANCE_PX) {
      throw new Error(`The screenshot is ${taken.record.width} px wide, not ${expectedWidth}`)
    }
    if (taken.png.length > MAX_SCREENSHOT_SIZE) {
      throw codedError(
        `The screenshot is ${taken.png.length} bytes, over MAX_SCREENSHOT_SIZE ` +
          `(${MAX_SCREENSHOT_SIZE}), so it was discarded`,
        'SCREENSHOT_TOO_LARGE'
      )
    }
    return taken
  }

  if ((await evaluateTo('string', 'content type', CONTENT_TYPE_SCRIPT)) === 'application/pdf') {
    throw codedError('A PDF cannot be captured this way yet.', 'PDF_NOT_CAPTURED')
  }
  const scrollToLoad = input.scrollToLoad
    ? await scroll()
    : { requested: false, ran: false, scrollLockLifted: false }
  await waitForQuiet()

  // The cut.
  const page = await readCleanPage()
  const capturedAt = new Date().toISOString()
  if (canonicalizeUrl(page.url) !== canonicalizeUrl(input.url)) throw new CaptureAbandoned()

  const errors: unknown[] = []
  const orAbsent = (error: unknown): undefined => {
    if (error instanceof CaptureAbandoned) throw error
    errors.push(error)
  }
  const size = await contentSize().catch(orAbsent)
  const screenshot =
    size && captureScreenshots ? await takeScreenshot(size).catch(orAbsent) : undefined

  const { data: mhtml } = await send('Page.captureSnapshot', { format: 'mhtml' })
  if (!mhtml) throw new Error('The browser gave no MHTML')
  const text = await evaluateTo('string', 'text', PAGE_TEXT_SCRIPT)

  // Last, because printing fires `beforeprint` and starts requests.
  const pdf = await printPdf(size?.height ?? 0, {
    check: () => {
      if (!size) throw new Error('The page gave no height to print')
    },
    print: async () => {
      const { data } = await send('Page.printToPDF', {})
      if (!data) throw new Error('The browser gave no PDF')
      return Buffer.from(data, 'base64')
    }
  })
  if (!pdf.present) errors.push(pdf.error)

  // Compared whole, because an app can show another view by changing only the fragment.
  const after = await readCleanPage()
  if (after.url !== page.url) throw new CaptureAbandoned()

  return {
    capturedAt,
    ...page,
    mhtml: Buffer.from(mhtml, 'utf8'),
    ...(screenshot ? { screenshot: screenshot.png } : {}),
    text,
    scrollToLoad,
    // No Image Source Pinning, which is for background renders only (ADR-0055), and no record,
    // because the document's request came before the attach.
    ...finishFields({
      mhtml: { present: true, pinnedImages: 0, pinnedImagesNotLoaded: 0 },
      screenshot: screenshot?.record ?? {
        present: false,
        reason: captureScreenshots ? 'failed' : 'turned-off'
      },
      transactionRecord: { present: false, reason: 'page-not-recorded' },
      pdf
    }),
    errors
  }
}
