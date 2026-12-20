import { localAddressKind, localAddressLabel, type LocalAddressKind } from '@shared/localAddress'
import type { PassiveCaptureRule } from '@shared/types'
import type {
  AdmissionOutcome,
  AdmissionRefusal,
  PassiveAdmissionRequest
} from '@main/services/captureLifecycle'
import type { Logger } from '@main/services/logger'
import { INITIAL_NETWORK_IDLE_MAX_MS, NETWORK_IDLE_MS } from '@main/services/backgroundRenderer'
import {
  CaptureAbandoned,
  PageNotRecorded,
  TabNotInFront,
  waitForQuiet,
  type TabCaptureArtifacts
} from '@main/services/launchedBrowser/captureTab'
import {
  SELECTOR_CHECK_TIMINGS,
  type CheckableTab,
  type TabSelectorResult
} from '@main/services/launchedBrowser/selectorCheck'

// Passive capture in the launched browser (#600; spec, "Selector matching and passive capture").
// While a Capture Session runs under a passive rule, each committed main-frame navigation of a
// recorded tab gets at most one `launched-passive` Capture, once the page has loaded and the
// bounded wait for network quiet has ended, as it does for a clicked Capture: every page under
// `every-page`, and under `selector-match` a page the live Selector check found an enabled Active
// Case Selector in. A reload or a revisit is a new navigation, so it is taken again; nothing
// re-checks a page as it grows. Every page it does not take is reported on the capture activity
// feed with the reason.
//
// A tab holds at most one page waiting here, the last it committed: an older page cannot be
// captured once the tab has left it. A same-document navigation to another address leaves it too,
// so a Capture is only ever of the page at the address its document committed at. Pages take
// their turn one at a time, in the order they are ready, through the engine's one Capture slot,
// which clicked Captures share. Stopping drops every page still waiting and the one being
// captured if it has not reached its cut; one past its cut is admitted or refused before `stop`
// settles. Nothing here brings a tab to the front: the Capture sequence refuses a tab behind
// another when the Capture starts, or when its screenshot is not answered in time.

export const PASSIVE_TIMINGS = {
  networkIdleMs: NETWORK_IDLE_MS,
  networkIdleMaxMs: INITIAL_NETWORK_IDLE_MAX_MS,
  // The live Selector check's load limit and retry, so both rules wait for a page alike.
  loadMaxMs: SELECTOR_CHECK_TIMINGS.loadMaxMs,
  retryMs: SELECTOR_CHECK_TIMINGS.retryMs
}

// The `skipped` event's reason for each page passive capture did not take. An excluded address
// is reported by admission's own screen, in the words every route uses.
export const PASSIVE_SKIP_REASONS = {
  noMatch: 'No Selector matched',
  checkTimedOut: 'Selector check timed out',
  checkUnsettled: 'Selector check did not finish',
  notLoaded: 'Page did not finish loading',
  notRecorded: "Recording lacks the page's document request",
  notInFront: 'Tab not in front',
  sameDocument: 'Route change inside the page, not captured',
  moved: 'Route changed inside the page before its Capture',
  left: 'Tab left the page before its turn',
  sessionEnded: 'Capture Session ended before its turn',
  browserClosed: 'Browser closed before its turn'
} as const

// A passive Capture's page on the Operator's own machine or network.
export function localAddressSkipReason(kind: LocalAddressKind): string {
  return `Points at ${localAddressLabel(kind)}`
}

// What the engine needs of the Capture Lifecycle for passive Captures.
export interface PassiveCaptureSink {
  screenPassive: (caseId: string, url: string, committedUrl?: string) => AdmissionRefusal | null
  admit: (request: PassiveAdmissionRequest) => Promise<AdmissionOutcome>
  skippedPassive: (url: string, skipReason: string) => void
  failedPassive: (url: string, error: string) => void
}

// One passive Capture the engine took, and the admission fields it has for it.
export interface PassiveTake {
  artifacts: TabCaptureArtifacts
  admission: Omit<PassiveAdmissionRequest, 'route' | 'passiveRule' | 'caseId'>
}

export interface PassiveSchedulerOptions {
  rule: PassiveCaptureRule
  sink: PassiveCaptureSink
  // The Capture Session's Active Case while it runs, or null.
  caseId: () => string | null
  // A tab the engine records and does not refuse, or undefined.
  tab: (tabId: string) => CheckableTab | undefined
  // Settles once the scheduler holds the engine's one Capture slot, which clicked Captures share.
  claim: () => Promise<void>
  // Gives the slot back unused.
  release: () => void
  // Runs the Capture sequence on the tab, passive, in the slot `claim` took, and gives the slot
  // back once it ends. `atCut` is the sequence's `TabCaptureInput.atCut`.
  take: (tabId: string, atCut: (pageUrl: string | undefined) => void) => Promise<PassiveTake>
  // The address classifier, a seam so the real-browser suites can capture their loopback
  // fixture pages. Production classifies with `localAddressKind`.
  addressKind?: (url: string) => LocalAddressKind | null
  timings?: Partial<typeof PASSIVE_TIMINGS>
  log: Pick<Logger, 'warn'>
}

export interface PassiveScheduler {
  // The tab's recording changed: a main-frame document committed, or the tab crashed.
  changed: (tabId: string) => void
  // A same-document navigation moved the tab's page to `url`.
  sameDocument: (tabId: string, url: string) => void
  // The live Selector check of a navigation ended (`SelectorChecksOptions.onSettled`).
  settled: (tabId: string, navigationId: number, result: TabSelectorResult | undefined) => void
  closed: (tabId: string) => void
  // Drops every page still waiting, and the page being captured if it has not reached its cut,
  // under `reason` (the Capture Session ended, by default), then settles once the page being
  // captured, if any, has been dropped at its cut, admitted or refused. Nothing more is taken
  // afterwards, and a later stop drops nothing.
  stop: (reason?: string) => Promise<void>
}

interface Job {
  tabId: string
  navigationId: number
  caseId: string
  // The committed URL, which every event before the Capture names.
  url: string
  running: boolean
  // Ends the wait for the live Selector check under `selector-match`.
  checked?: (result: TabSelectorResult | undefined) => void
}

const WORLD_NAME = 'birdbrain-passive-capture'

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

// Thrown by the cut for a page that is no longer to be taken, with the skip reason as its message.
class NotTaken extends Error {
  constructor(reason: string) {
    super(reason)
    this.name = 'NotTaken'
  }
}

export function createPassiveScheduler(options: PassiveSchedulerOptions): PassiveScheduler {
  const {
    rule,
    sink,
    tab: tabOf,
    claim,
    release,
    take,
    log,
    addressKind = localAddressKind
  } = options
  const timings = { ...PASSIVE_TIMINGS, ...options.timings }
  // Each tab's page waiting or being captured.
  const jobs = new Map<string, Job>()
  const turns: Job[] = []
  let pumping = false
  let stopped = false
  let stopReason: string = PASSIVE_SKIP_REASONS.sessionEnded
  let capturing: Promise<void> = Promise.resolve()

  // Whether the job is still its tab's page to capture.
  const holds = (job: Job): boolean => !stopped && jobs.get(job.tabId) === job

  // The tab while it holds the job's page.
  function current(job: Job): CheckableTab | undefined {
    if (!holds(job)) return undefined
    const tab = tabOf(job.tabId)
    return tab?.recording.navigationId() === job.navigationId ? tab : undefined
  }

  function done(job: Job): void {
    if (jobs.get(job.tabId) === job) jobs.delete(job.tabId)
  }

  function skip(job: Job, reason: string): void {
    done(job)
    sink.skippedPassive(job.url, reason)
  }

  // A job its tab or the session has left, unless it is being captured: the Capture sequence and
  // the scheduler's word at the cut decide that one.
  function drop(job: Job | undefined, reason: string): void {
    if (job && !job.running) skip(job, reason)
  }

  // Each commit and crash gives the tab a new navigation, so the page it held is left.
  function changed(tabId: string): void {
    if (stopped) return
    drop(jobs.get(tabId), PASSIVE_SKIP_REASONS.left)
    jobs.delete(tabId)
    const tab = tabOf(tabId)
    const caseId = options.caseId()
    if (!tab || !caseId) return
    const { recording } = tab
    const job: Job = {
      tabId,
      navigationId: recording.navigationId(),
      caseId,
      url: recording.committedUrl() ?? '',
      running: false
    }
    jobs.set(tabId, job)
    void prepare(job).catch((error: unknown) => {
      if (!current(job)) return
      log.warn('launchedBrowser', 'launchedBrowser.capture_failed', undefined, error)
      done(job)
      sink.failedPassive(job.url, messageOf(error))
    })
  }

  // The checks before anything is collected, then the wait for the page.
  async function prepare(job: Job): Promise<void> {
    const { caseId, url } = job
    const kind = addressKind(url)
    if (kind) return skip(job, localAddressSkipReason(kind))
    // Admission's screen emits the event for a page it refuses.
    const pageUrl = tabOf(job.tabId)?.recording.pageUrl() ?? url
    if (sink.screenPassive(caseId, pageUrl, url)) return done(job)
    const unready = rule === 'selector-match' ? await unmatched(job) : await unloaded(job)
    // A page its tab or the session left was reported as it was dropped.
    if (!holds(job)) return
    if (unready) return skip(job, unready)
    turns.push(job)
    void pump()
  }

  // Why the live check gives no reason to take the page, or undefined when it matched.
  function unmatched(job: Job): Promise<string | undefined> {
    return new Promise((resolve) => {
      job.checked = (result) => {
        job.checked = undefined
        const outcomes = result?.caseId === job.caseId ? result.outcomes : undefined
        if (!outcomes) resolve(PASSIVE_SKIP_REASONS.checkUnsettled)
        else if (outcomes.some(({ outcome }) => outcome === 'match')) resolve(undefined)
        else if (outcomes.some(({ outcome }) => outcome === 'timeout')) {
          resolve(PASSIVE_SKIP_REASONS.checkTimedOut)
        } else resolve(PASSIVE_SKIP_REASONS.noMatch)
      }
    })
  }

  // Why the page is not ready, or undefined once it has loaded and gone quiet, or once it has
  // left, which the caller tells apart.
  async function unloaded(job: Job): Promise<string | undefined> {
    const deadline = Date.now() + timings.loadMaxMs
    let contextId: number | undefined
    for (;;) {
      const tab = current(job)
      if (!tab) return undefined
      await waitForQuiet(tab.recording, timings.networkIdleMs, timings.networkIdleMaxMs)
      if (!current(job)) return undefined
      const { session } = tab
      contextId ??= (
        await session.send('Page.createIsolatedWorld', {
          frameId: job.tabId,
          worldName: WORLD_NAME
        })
      ).executionContextId
      const { result } = await session.send('Runtime.evaluate', {
        expression: 'document.readyState',
        contextId,
        returnByValue: true
      })
      if (result.value === 'complete') return undefined
      if (Date.now() >= deadline) return PASSIVE_SKIP_REASONS.notLoaded
      await sleep(timings.retryMs)
    }
  }

  async function pump(): Promise<void> {
    if (pumping) return
    pumping = true
    try {
      for (let job = turns.shift(); job; job = turns.shift()) {
        await claim()
        if (!holds(job)) {
          release()
          continue
        }
        if (options.caseId() !== job.caseId) {
          release()
          skip(job, PASSIVE_SKIP_REASONS.sessionEnded)
          continue
        }
        job.running = true
        capturing = capture(job)
        await capturing
      }
    } finally {
      pumping = false
    }
  }

  // The scheduler's word on the page, which the Capture sequence asks for until the cut: one the
  // session stopped for before then, or one a same-document navigation has moved off its committed
  // address, is not taken.
  function atCut(job: Job, pageUrl: string | undefined): void {
    if (stopped) throw new NotTaken(stopReason)
    if (pageUrl !== job.url) throw new NotTaken(PASSIVE_SKIP_REASONS.moved)
  }

  async function capture(job: Job): Promise<void> {
    let taken: PassiveTake
    try {
      taken = await take(job.tabId, (pageUrl) => atCut(job, pageUrl))
    } catch (error) {
      if (error instanceof NotTaken) return skip(job, error.message)
      if (error instanceof TabNotInFront) return skip(job, PASSIVE_SKIP_REASONS.notInFront)
      if (error instanceof PageNotRecorded) return skip(job, PASSIVE_SKIP_REASONS.notRecorded)
      if (!(error instanceof CaptureAbandoned)) {
        log.warn('launchedBrowser', 'launchedBrowser.capture_failed', undefined, error)
      }
      done(job)
      return sink.failedPassive(job.url, messageOf(error))
    }
    // At the cut the page was at its committed address, which `prepare` screened.
    const { artifacts, admission } = taken
    // Every passive Capture carries a Transaction Record (ADR-0037).
    if (!artifacts.transactionRecord) {
      for (const error of artifacts.errors) {
        log.warn('launchedBrowser', 'launchedBrowser.capture_failed', undefined, error)
      }
      done(job)
      return sink.failedPassive(job.url, 'The Transaction Record could not be written')
    }
    const outcome = await sink.admit({
      route: 'launched-passive',
      passiveRule: rule,
      caseId: job.caseId,
      ...admission
    })
    done(job)
    if (!outcome.ok) return
    for (const error of artifacts.errors) {
      log.warn('launchedBrowser', 'launchedBrowser.capture_part_failed', undefined, error)
    }
  }

  return {
    changed,
    // A route change takes no Capture and is reported as not captured. It drops the tab's page
    // still waiting, and the cut refuses the page being captured if it has moved by then. A
    // navigation to the address the tab's Capture names does not move that page: nothing to report.
    sameDocument: (tabId, url) => {
      if (stopped || !tabOf(tabId)) return
      const job = jobs.get(tabId)
      if (job?.url === url) return
      drop(job, PASSIVE_SKIP_REASONS.moved)
      sink.skippedPassive(url, PASSIVE_SKIP_REASONS.sameDocument)
    },
    settled: (tabId, navigationId, result) => {
      const job = jobs.get(tabId)
      if (job?.navigationId === navigationId) job.checked?.(result)
    },
    closed: (tabId) => {
      drop(jobs.get(tabId), PASSIVE_SKIP_REASONS.left)
      jobs.delete(tabId)
    },
    stop: (reason = PASSIVE_SKIP_REASONS.sessionEnded) => {
      if (!stopped) {
        const waiting = [...jobs.values()]
        stopped = true
        stopReason = reason
        turns.length = 0
        for (const job of waiting) drop(job, reason)
        for (const job of waiting) job.checked?.(undefined)
      }
      return capturing
    }
  }
}
