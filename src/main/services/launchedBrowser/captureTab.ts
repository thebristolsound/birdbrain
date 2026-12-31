import type {
  WriterInput,
  WrittenTransactionRecord
} from '../../../packages/transaction-record/writer'
import { finishFields } from '../../../packages/capture-finish/inventory'
import { printPdf, type PdfOutcome } from '../../../packages/capture-finish/pdf'
import { finishRecord } from '../../../packages/capture-finish/record'
import type { RecordOutcome } from '../../../packages/capture-finish/record'
import type { BoundTls, CaptureInventory, ScrollToLoadRecord } from '@shared/schemas'
import type { BoundTlsAbsence } from '@shared/types'
import {
  fullPageScreenshotWith,
  INITIAL_NETWORK_IDLE_MAX_MS,
  MAX_SCROLL_PHASE_MS,
  NETWORK_IDLE_MS,
  scrollToLoadWith
} from '@main/services/backgroundRenderer'
import { BIRDBRAIN_NODES_SCRIPT, BirdbrainUiOnPage } from '@main/services/birdbrainUi'
import type { CdpSession } from '@main/services/launchedBrowser/cdpClient'
import type { CdpMethod, CdpParams } from '@main/services/launchedBrowser/commands'
import type { CutRecording, TabRecording } from '@main/services/launchedBrowser/tabRecording'

// The Capture sequence for a clicked Capture of one tab (spec, "The Capture sequence"), in its
// order: the tab brought to the front when it is behind another, Scroll-to-load when the Operator
// asked, bounded network quiet, the cut, the screenshot, MHTML, the page text, the Transaction
// Record, the PDF last. Every page read runs in an isolated world. A new document committing before
// every artifact is taken abandons the Capture, and so does a page whose address changes between the
// cut and its last read.

export const CAPTURE_TIMINGS = {
  networkIdleMs: NETWORK_IDLE_MS,
  networkIdleMaxMs: INITIAL_NETWORK_IDLE_MAX_MS,
  scrollMaxMs: MAX_SCROLL_PHASE_MS,
  // The first slice's two end phases of the Transaction Record.
  collectMs: 5_000,
  writeMs: 10_000,
  printMs: 5_000,
  artifactMs: 20_000,
  // For a tab behind another to read visible once Birdbrain asks the browser to bring it forward,
  // which took at most 0.2 seconds on Chrome for Testing 149 on a loaded Linux machine.
  bringToFrontMs: 5_000,
  // For a hidden tab's layout metrics and screenshot together, and for the answer to an earlier
  // screenshot. On Linux a hidden page of ordinary length answered within 3.9 seconds or not within
  // 25. One of about 16,000 px full of images can need 8, and is lost (#2495).
  hiddenScreenshotMs: 5_000
}

const QUIET_POLL_MS = 100
const NAVIGATION_POLL_MS = 50
const VISIBILITY_POLL_MS = 50
// What a visibility read gets at least while a tab comes forward, so one read still follows a browser
// that spent the whole bound on the command.
const VISIBILITY_READ_MS = 500
const WORLD_NAME = 'birdbrain-capture'
// The browser's own fallback when the page reports no content size.
const FALLBACK_VIEWPORT = { width: 1280, height: 900 }

export class CaptureAbandoned extends Error {
  readonly code = 'CAPTURE_ABANDONED'
  constructor() {
    super('The page changed while Birdbrain was capturing it, so the Capture was abandoned.')
    this.name = 'CaptureAbandoned'
  }
}

// A tab its page reports as hidden (`document.visibilityState`): one behind another in its window,
// or one in a minimized window. The full-page screenshot of a tab behind another may not answer: on
// Chromium 154 in the probe (P2), and on Chrome for Testing 149 in this step's suite. So a clicked
// Capture that starts on a hidden tab brings the tab to the front first, once (maintainer's ruling of
// 2026-12-04, #1832), and is refused before anything is taken when the tab stays hidden. A passive
// Capture brings no tab forward, so one of a hidden tab is refused at once. A tab hidden by the cut
// is refused when its screenshot does not answer in time.
export class TabNotInFront extends Error {
  readonly code = 'TAB_NOT_IN_FRONT'
  constructor() {
    super('This tab is not visible. Bring it to the front, then capture.')
    this.name = 'TabNotInFront'
  }
}

// Something this sequence asked for that did not come within its bound.
class NotAnswered extends Error {
  constructor(what: string, ms: number) {
    super(`${what} did not answer within ${ms} ms`)
  }
}

// A passive Capture's page whose recording lacks its document request (E1), found by the cut. A
// passive Capture always carries a Transaction Record, so it is refused before any artifact.
export class PageNotRecorded extends Error {
  readonly code = 'PAGE_NOT_RECORDED'
  constructor() {
    super("The recording does not cover this page's document request.")
    this.name = 'PageNotRecorded'
  }
}

export interface TabCaptureInput {
  session: CdpSession
  recording: TabRecording
  tabId: string
  scrollToLoad: boolean
  // A passive Capture (#600): no PDF, recorded absent as `not-taken-passive`, and `PageNotRecorded`
  // at the cut for a page the recording does not cover. The caller passes no Scroll-to-load.
  passive?: boolean
  // The browser can hold Birdbrain's extension (#2951), whose highlights, bar and messages the caller
  // has had taken off the page. The page is read for them right before the cut, after its text and
  // again after a PDF, and any found ends the Capture with `BirdbrainUiOnPage`.
  checkBirdbrainUi?: boolean
  // Asked with the page's address, before any artifact is taken: a throw ends the Capture with that
  // error. It is asked again from the end of the wait for quiet to the cut, so it changes nothing.
  // Passive capture's scheduler passes one; a clicked Capture none.
  atCut?: (pageUrl: string | undefined) => void
  captureId: string
  writer: Omit<WriterInput, 'exchanges' | 'captureId' | 'date'>
  // The limits the recording held the tab's bodies under, which the inventory states.
  recordingBudget: { totalBytes: number; resourceBytes: number }
  timings?: Partial<typeof CAPTURE_TIMINGS>
  // The PDF's and the record's writers, for a test to stand in.
  write?: (input: WriterInput) => Promise<WrittenTransactionRecord>
}

export interface TabCaptureArtifacts {
  // The cut, as ISO 8601: the moment of Capture the record runs up to.
  capturedAt: string
  url: string
  // The URL the page's document committed at, which exclusion screens alongside `url`.
  committedUrl?: string
  title: string
  httpStatus: number
  mhtml: Buffer
  screenshot: Buffer
  // Undefined when the page had no text to read, which is not a page whose text is empty (#2164).
  text: string | undefined
  inventory: CaptureInventory
  scrollToLoad?: ScrollToLoadRecord
  transactionRecord?: Buffer
  boundTls?: BoundTls
  boundTlsAbsent?: BoundTlsAbsence
  pdf?: Buffer
  // Why the Transaction Record or the PDF failed, for the diagnostic log; never signed.
  errors: unknown[]
}

function bounded<T>(promise: Promise<T>, ms: number, what: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined
  const late = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new NotAnswered(what, ms)), ms)
  })
  return Promise.race([promise, late]).finally(() => clearTimeout(timer))
}

// The screenshot commands sent on each page session. The browser keeps one that Birdbrain gave up
// on, and can answer it once the tab is back in front, or pages later. When that answer came while
// another screenshot was being taken, the picture of that one could repeat the visible part of the
// page down its full height, with no error (measured on Chrome for Testing 149 and Chrome 157,
// #2495).
interface SentScreenshot {
  // The navigation it was sent in.
  navigationId: number
  // The browser's answer came, an error included.
  answered: boolean
  // Settles with that answer, and rejects when none can come.
  answer: Promise<void>
}
interface SessionScreenshots {
  last: SentScreenshot
  // Every one that has not settled. Several can be, and the browser answers them in any order.
  open: Set<SentScreenshot>
}
const sentScreenshots = new WeakMap<CdpSession, SessionScreenshots>()

// The longest delay a timer takes. The client forgets a command at its timeout and the browser does
// not, so a screenshot command is sent with one that does not pass.
const NEVER_MS = 2 ** 31 - 1

function remember(session: CdpSession, navigationId: number, reply: Promise<unknown>): void {
  const open = sentScreenshots.get(session)?.open ?? new Set()
  const settled = (answered: boolean): void => {
    sent.answered = answered
    open.delete(sent)
  }
  const answer = reply.then(
    () => settled(true),
    (error: { code?: unknown }) => {
      settled(error.code === 'CDP_COMMAND_FAILED')
      if (!sent.answered) throw error
    }
  )
  answer.catch(() => {})
  const sent: SentScreenshot = { navigationId, answered: false, answer }
  open.add(sent)
  sentScreenshots.set(session, { last: sent, open })
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

export async function waitForQuiet(recording: TabRecording, idleMs: number, maxMs: number) {
  const startedAt = Date.now()
  for (;;) {
    const { open, lastActivityAt } = recording.activity()
    const now = Date.now()
    if (open === 0 && now - lastActivityAt >= idleMs) return
    if (now - startedAt >= maxMs) return
    await sleep(QUIET_POLL_MS)
  }
}

// The Transaction Record from the frozen recording, with the status of the page's document. A
// page whose document request the recording lacks carries none, with the reason; a write or
// budget failure records it `failed`. Either way the status is 0.
async function recordOf(
  cut: CutRecording,
  input: TabCaptureInput,
  timings: typeof CAPTURE_TIMINGS,
  date: string
): Promise<{ record: RecordOutcome; httpStatus: number }> {
  if (!cut.fromFirstRequest) {
    return {
      record: { present: false, reason: cut.unrecorded ?? 'page-not-recorded' },
      httpStatus: 0
    }
  }
  let documentStatus = 0
  const record = await finishRecord({
    // What only a launched record signs: the exchanges a service worker served, the request
    // bodies withheld (ADR-0051), and that the browser ran with its HTTP cache disabled.
    collect: async () => {
      const { servedByServiceWorker, requestBodiesWithheld, ...collected } = await cut.collect(
        timings.collectMs
      )
      documentStatus = collected.mainDocument?.response?.status ?? 0
      return {
        ...collected,
        methodFacts: { servedByServiceWorker, requestBodiesWithheld, httpCacheDisabled: true }
      }
    },
    boundWrite: (writing) => bounded(writing, timings.writeMs, 'The Transaction Record writer'),
    writer: { ...input.writer, captureId: input.captureId, date },
    committedUrl: cut.committedUrl,
    budget: input.recordingBudget,
    write: input.write
  })
  return { record, httpStatus: record.present ? documentStatus : 0 }
}

/**
 * Takes one clicked or passive Capture of the tab. A clicked Capture first brings a hidden tab to
 * the front. Throws `TabNotInFront`, before anything is taken, for a tab that stays hidden, or that a
 * passive Capture finds hidden, and for one hidden by the cut when its screenshot is not answered in
 * time; what `atCut` throws, and `PageNotRecorded` for a passive Capture, by the cut;
 * `BirdbrainUiOnPage` when it was asked to check for Birdbrain's own interface and found some;
 * `CaptureAbandoned` when a new document committed before every artifact was taken, or when the
 * page's address changed between the cut and the last read of the page; any other throw means an
 * artifact the Capture cannot do without (the screenshot, MHTML, the text) failed, or may be wrong.
 */
export async function captureTab(input: TabCaptureInput): Promise<TabCaptureArtifacts> {
  const { session, recording, tabId } = input
  const timings = { ...CAPTURE_TIMINGS, ...input.timings }
  const startedOn = recording.navigationId()
  // The cut, from then until nothing more is read from the page. An application can show another view
  // with no new document, and the Capture is signed under the address at the cut. Addresses are
  // compared whole, because it can do that by changing only the fragment.
  let heldTo: CutRecording | undefined
  const unchanged = (): void => {
    if (recording.navigationId() !== startedOn) throw new CaptureAbandoned()
    if (heldTo && recording.pageUrl() !== heldTo.pageUrl) throw new CaptureAbandoned()
  }
  // A command the browser cannot answer for a page that has gone, such as a snapshot during a
  // navigation, abandons the Capture at once instead of running out its bound, and a command that
  // fails because the page changed is an abandoned Capture, not a failed one.
  // `check` is asked while the answer is awaited, and its throw ends the wait.
  const whileAwaiting = <T>(answer: Promise<T>, check: () => void): Promise<T> => {
    let poll: ReturnType<typeof setInterval> | undefined
    const left = new Promise<never>((_, reject) => {
      poll = setInterval(() => {
        try {
          check()
        } catch (error) {
          reject(error)
        }
      }, NAVIGATION_POLL_MS)
    })
    return Promise.race([answer, left])
      .catch((error: unknown) => {
        unchanged()
        throw error
      })
      .finally(() => clearInterval(poll))
  }
  const send = <M extends CdpMethod>(
    method: M,
    params: CdpParams<M>,
    check = unchanged,
    ms = timings.artifactMs
  ) => {
    const isScreenshot = method === 'Page.captureScreenshot'
    const reply = session.send(method, params, isScreenshot ? { timeoutMs: NEVER_MS } : undefined)
    if (isScreenshot) remember(session, startedOn, reply)
    return whileAwaiting(bounded(reply, ms, method), check)
  }

  const { executionContextId } = await send('Page.createIsolatedWorld', {
    frameId: tabId,
    worldName: WORLD_NAME
  })
  const evaluate = async (
    expression: string,
    check = unchanged,
    ms = timings.artifactMs
  ): Promise<unknown> => {
    const { result, exceptionDetails } = await send(
      'Runtime.evaluate',
      { expression, contextId: executionContextId, returnByValue: true },
      check,
      ms
    )
    if (exceptionDetails) {
      throw new Error(`A script in the isolated world failed: ${exceptionDetails.text}`)
    }
    return result.value
  }

  // What the cut settles without asking the browser, so a page that is not to be taken ends under
  // its own reason: what this throws goes before the visibility read's answer or error.
  const takeable = (): void => {
    unchanged()
    input.atCut?.(recording.pageUrl())
    if (input.passive && !recording.fromFirstRequest()) throw new PageNotRecorded()
  }
  // An answer that is no number is not a clean page.
  const expectNoBirdbrainUi = async (check = unchanged): Promise<void> => {
    if (!input.checkBirdbrainUi) return
    const nodes = await evaluate(BIRDBRAIN_NODES_SCRIPT, check)
    check()
    if (nodes !== 0) throw new BirdbrainUiOnPage()
  }
  const isBehind = async (check = unchanged, ms = timings.artifactMs): Promise<boolean> => {
    try {
      return (await evaluate('document.visibilityState', check, ms)) === 'hidden'
    } finally {
      check()
    }
  }
  // Runs at most once in a Capture. A browser that has not answered may still have brought the tab
  // forward, so what the page reads decides. A page that does not answer in the time left counts as
  // still behind.
  const bringToFront = async (): Promise<void> => {
    const until = Date.now() + timings.bringToFrontMs
    try {
      await send('Page.bringToFront', {}, unchanged, timings.bringToFrontMs)
    } catch (error) {
      if (!(error instanceof NotAnswered)) throw error
    }
    const stillBehind = async (): Promise<boolean> => {
      const left = Math.max(until - Date.now(), VISIBILITY_READ_MS)
      try {
        return await isBehind(unchanged, left)
      } catch (error) {
        throw error instanceof NotAnswered ? new TabNotInFront() : error
      }
    }
    while (await stillBehind()) {
      if (Date.now() >= until) throw new TabNotInFront()
      await sleep(VISIBILITY_POLL_MS)
    }
  }
  if (await isBehind()) {
    if (input.passive) throw new TabNotInFront()
    await bringToFront()
  }

  // The wait is for the last screenshot sent. While that is one of this navigation, no other is
  // sent without its answer. The browser may never answer one of an earlier navigation, so a Capture
  // goes on without it, and a tab hidden by then gets its own attempt below. Any that is open at
  // the cut, that one or an older one, fails the Capture below if its answer comes by the end.
  const earlier = sentScreenshots.get(session)?.last
  if (earlier) {
    const { answer, navigationId } = earlier
    const what = 'An earlier screenshot of this tab'
    try {
      await whileAwaiting(bounded(answer, timings.hiddenScreenshotMs, what), takeable)
    } catch (error) {
      takeable()
      const goesOn = navigationId !== startedOn && error instanceof NotAnswered
      if (!goesOn) {
        if (await isBehind(takeable)) throw new TabNotInFront()
        throw error
      }
    }
  }

  const scrollToLoad = input.scrollToLoad
    ? await scrollToLoadWith(evaluate, timings.scrollMaxMs, { unlock: false })
    : undefined
  unchanged()
  await waitForQuiet(recording, timings.networkIdleMs, timings.networkIdleMaxMs)
  takeable()
  // Again, because the Operator can open a tab in front while the page scrolls or goes quiet.
  const behind = await isBehind(takeable)
  await expectNoBirdbrainUi(takeable)

  // The cut: nothing is sent between it and the first artifact command.
  const cut = recording.cut()
  heldTo = cut
  const recordedAt = new Date().toISOString()
  const openAtCut = [...(sentScreenshots.get(session)?.open ?? [])]
  // One limit for a hidden tab's two commands together. A visible tab's have the artifact bound each.
  const hiddenUntil = Date.now() + timings.hiddenScreenshotMs
  const limitMs = (): number =>
    behind ? Math.max(0, hiddenUntil - Date.now()) : timings.artifactMs
  const { png: screenshot, record: screenshotRecord } = await fullPageScreenshotWith(
    (method, params) => {
      // A page that came in since the last answer would keep the screenshot open under this
      // navigation's number, and the next Capture would go on without its answer.
      unchanged()
      return send(method as CdpMethod, (params ?? {}) as never, unchanged, limitMs())
    },
    FALLBACK_VIEWPORT
  ).catch((error: unknown) => {
    throw behind && error instanceof NotAnswered ? new TabNotInFront() : error
  })
  unchanged()
  const { data: mhtmlText } = await send('Page.captureSnapshot', { format: 'mhtml' })
  unchanged()
  const read = (await evaluate(
    '({ text: document.body ? document.body.innerText : null, title: document.title })'
  )) as { text?: unknown; title?: unknown } | null
  const text = typeof read?.text === 'string' ? read.text : undefined
  const title = typeof read?.title === 'string' ? read.title : ''
  unchanged()
  await expectNoBirdbrainUi()
  // A passive Capture reads nothing more from the page. Its record can take seconds to collect, and a
  // view that changes meanwhile does not queue the page again.
  if (input.passive) heldTo = undefined

  const { record, httpStatus } = await recordOf(cut, input, timings, recordedAt)
  unchanged()

  // `Page.printToPDF`, last, because printing fires `beforeprint` and starts requests. A print
  // that fails records the PDF absent as `failed`, as the background renderer's does, unless a
  // new document committed or the page's address changed during it, which abandons the whole
  // Capture. A passive Capture prints nothing in a page the Operator may be reading (spec, "Passive
  // capture").
  const pdf: PdfOutcome = input.passive
    ? { present: false, reason: 'not-taken-passive' }
    : await printPdf(screenshotRecord.contentHeight, {
        print: async () => {
          const { data } = await bounded(
            send('Page.printToPDF', {}),
            timings.printMs,
            'Page.printToPDF'
          )
          return Buffer.from(data, 'base64')
        }
      })
  unchanged()
  // The record took up to seconds to write before the print, long enough for something to be drawn.
  if (pdf.present) await expectNoBirdbrainUi()
  if (openAtCut.some(({ answered }) => answered)) {
    throw new Error(
      'The browser answered an earlier screenshot of this tab during this Capture, so its picture ' +
        'may be wrong.'
    )
  }

  const errors = [record, pdf]
    .map((part) => (part.present ? undefined : part.error))
    .filter((error) => error !== undefined)
  // A launched Capture runs no Image Source Pinning (ADR-0055 is background renders only), so
  // the MHTML part counts no pinned image.
  const { inventory, ...finished } = finishFields({
    mhtml: { present: true, pinnedImages: 0, pinnedImagesNotLoaded: 0 },
    screenshot: screenshotRecord,
    transactionRecord: record,
    pdf
  })
  return {
    capturedAt: recordedAt,
    url: cut.pageUrl ?? '',
    ...(cut.committedUrl ? { committedUrl: cut.committedUrl } : {}),
    title,
    httpStatus,
    mhtml: Buffer.from(mhtmlText, 'utf8'),
    screenshot,
    text,
    inventory,
    ...(scrollToLoad ? { scrollToLoad } : {}),
    ...finished,
    errors
  }
}
