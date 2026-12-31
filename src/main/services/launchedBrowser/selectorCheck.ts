import type { LaunchedTabSelector, Selector } from '@shared/types'
import type { IgnoredUrlOutcome } from '@shared/urlPatterns'
import { INITIAL_NETWORK_IDLE_MAX_MS, NETWORK_IDLE_MS } from '@main/services/backgroundRenderer'
import { listActiveSelectors } from '@main/services/db/selectorRepo'
import { caseExclusionOutcome } from '@main/services/exclusionPolicy'
import type { SelectorCheckClient } from '@main/services/extraction/processClient'
import type { Logger } from '@main/services/logger'
import type { SafeRegexOutcome } from '@main/services/safeRegex'
import type { CdpSession } from '@main/services/launchedBrowser/cdpClient'
import { waitForQuiet } from '@main/services/launchedBrowser/captureTab'
import type { TabRecording } from '@main/services/launchedBrowser/tabRecording'

// The live Selector check (#2423; spec, "Selector matching and passive capture"). After a
// main-frame document commits in a recorded tab, goes quiet and has loaded, the engine reads the
// page's text in an isolated world, and the extraction process tests the Active Case's enabled
// Selectors against it with the ingest rule, except that a page with no body is checked as empty
// text, where ingest skips it (#2164). A result belongs to the navigation it was read from. The
// check writes nothing: Persisted Matches still come only from ingest.
//
// Checks reach the extraction process one at a time, and a tab is read only when its turn comes,
// so a burst of page loads puts at most one check ahead of a stored Capture's extraction, and a
// tab that moved on before its turn is never read.

export const SELECTOR_CHECK_TIMINGS = {
  networkIdleMs: NETWORK_IDLE_MS,
  networkIdleMaxMs: INITIAL_NETWORK_IDLE_MAX_MS,
  // How long after its commit a page may take to load before it is left unchecked.
  loadMaxMs: 60_000,
  // The wait before a page that had not finished loading is read again.
  retryMs: 1_000
}

const WORLD_NAME = 'birdbrain-selector-check'

// The text a clicked Capture stores (captureTab.ts), or "" for a page with no body, where that
// Capture has no text. It is read once the document has loaded and only while the page's own
// address is one the exclusion screen passed: null while it loads, false once it is elsewhere.
// The addresses enter as a JSON array, which is a JavaScript literal, so no character of one can
// change what the expression does.
function readTextExpression(addresses: readonly string[]): string {
  return (
    `${JSON.stringify(addresses)}.includes(location.href) ? (document.readyState === ` +
    '"complete" ? (document.body ? document.body.innerText : "") : null) : false'
  )
}

export interface SelectorOutcome {
  selector: Selector
  outcome: SafeRegexOutcome
}

// What the last check of a tab found, for the Case and the navigation it read. A Selector that
// timed out keeps its own outcome, apart from one that did not match.
export interface TabSelectorResult {
  navigationId: number
  caseId: string
  outcomes: SelectorOutcome[]
}

export interface CheckableTab {
  session: CdpSession
  recording: TabRecording
}

export interface SelectorCheckDeps {
  // The Active Case while the Capture Session runs, or null.
  caseId: () => string | null
  client: SelectorCheckClient
  // The enabled Selectors of one Case that is not archived.
  readSelectors?: (caseId: string) => Selector[]
  // The Case's exclusion policy for one address, a timeout apart from no match (#2383).
  exclusion?: (url: string, caseId: string) => IgnoredUrlOutcome
  timings?: Partial<typeof SELECTOR_CHECK_TIMINGS>
}

export interface SelectorChecksOptions extends SelectorCheckDeps {
  // A tab the engine records and does not refuse, or undefined.
  tab: (tabId: string) => CheckableTab | undefined
  onChange: () => void
  log: Pick<Logger, 'warn'>
  // Once per navigation a commit queued a check for, when that check has ended: with the result it
  // stored, or undefined when it stored none (the page never loaded within `loadMaxMs`, left the
  // addresses the screen passed, or the check failed or stopped). Passive capture waits on it.
  onSettled?: (tabId: string, navigationId: number, result: TabSelectorResult | undefined) => void
}

export interface SelectorChecks {
  // The tab's recording changed: a main-frame document committed, or the tab crashed.
  changed: (tabId: string) => void
  // The last check of the page the tab holds now, for the Active Case, or undefined.
  result: (tabId: string) => TabSelectorResult | undefined
  // The Selectors that result matched, as the panel names them.
  matchesNow: (tabId: string) => LaunchedTabSelector[] | undefined
  // Whether the check of the page the tab holds now ended with no result, for the Active Case
  // (#2433). False while that check is still to end.
  notChecked: (tabId: string) => boolean
  closed: (tabId: string) => void
  dispose: () => void
}

function activeSelectorsOf(caseId: string): Selector[] {
  return listActiveSelectors(caseId).find((group) => group.caseId === caseId)?.selectors ?? []
}

// The page's text; null while it loads; false when it is at none of `addresses`.
async function readText(
  session: CdpSession,
  contextId: number,
  addresses: readonly string[]
): Promise<string | null | false> {
  const { result, exceptionDetails } = await session.send('Runtime.evaluate', {
    expression: readTextExpression(addresses),
    contextId,
    returnByValue: true
  })
  if (exceptionDetails) {
    throw new Error(`A script in the isolated world failed: ${exceptionDetails.text}`)
  }
  const { value } = result
  return typeof value === 'string' || value === false ? value : null
}

interface Job {
  tabId: string
  navigationId: number
  deadline: number
  // The Active Case when the page's turn last came, or absent before its first turn with one.
  caseId?: string
}

export function createSelectorChecks(options: SelectorChecksOptions): SelectorChecks {
  const {
    caseId: activeCaseId,
    client,
    tab: tabOf,
    onChange,
    log,
    readSelectors = activeSelectorsOf,
    exclusion = caseExclusionOutcome,
    onSettled
  } = options
  const timings = { ...SELECTOR_CHECK_TIMINGS, ...options.timings }
  const results = new Map<string, TabSelectorResult>()
  // The page each tab's last check ended for with no result, and the Case the check was for.
  const unchecked = new Map<string, Pick<TabSelectorResult, 'navigationId' | 'caseId'>>()
  const turns: Job[] = []
  let running = false
  let disposed = false

  // The tab while it still holds the page a check is for.
  function current({
    tabId,
    navigationId
  }: Pick<Job, 'tabId' | 'navigationId'>): CheckableTab | undefined {
    if (disposed) return undefined
    const tab = tabOf(tabId)
    return tab?.recording.navigationId() === navigationId ? tab : undefined
  }

  // The recording signals each main-frame commit with a new navigation id, and a crash, which
  // leaves the tab refused until its next commit.
  function changed(tabId: string): void {
    const tab = disposed ? undefined : tabOf(tabId)
    if (!tab) return
    const navigationId = tab.recording.navigationId()
    void settle({ tabId, navigationId, deadline: Date.now() + timings.loadMaxMs })
  }

  // The job's check has ended, with or without a result for its navigation.
  function ended(job: Job): void {
    const { tabId, navigationId, caseId } = job
    const found = results.get(tabId)
    const stored = found?.navigationId === navigationId ? found : undefined
    onSettled?.(tabId, navigationId, stored)
    // A page the tab has left has no row to mark.
    if (stored || !caseId || !current(job)) return
    unchecked.set(tabId, { navigationId, caseId })
    onChange()
  }

  async function settle(job: Job): Promise<void> {
    const tab = current(job)
    if (!tab) return ended(job)
    await waitForQuiet(tab.recording, timings.networkIdleMs, timings.networkIdleMaxMs)
    if (!current(job)) return ended(job)
    turns.push(job)
    void next()
  }

  async function next(): Promise<void> {
    if (running) return
    const job = turns.shift()
    if (!job) return
    running = true
    let retrying = false
    try {
      retrying = await check(job)
    } catch (error) {
      // A page that went away fails the commands sent to it, which is no news.
      if (current(job)) {
        log.warn('launchedBrowser', 'launchedBrowser.selector_check_failed', undefined, error)
      }
    } finally {
      running = false
      if (!retrying) ended(job)
      void next()
    }
  }

  // A clicked Capture's screen: the committed URL and the address now, and a pattern that timed
  // out skips the page as one that matched does. The addresses it passed, or undefined.
  function screened(recording: TabRecording, caseId: string): string[] | undefined {
    const addresses: string[] = []
    for (const url of new Set([recording.committedUrl(), recording.pageUrl()])) {
      if (url === undefined || exclusion(url, caseId).kind !== 'no-match') return undefined
      addresses.push(url)
    }
    return addresses
  }

  // True when the page had not loaded and is read again later, so the check has not ended.
  async function check(job: Job): Promise<boolean> {
    const tab = current(job)
    const caseId = activeCaseId()
    if (caseId) job.caseId = caseId
    if (!tab || !caseId || !screened(tab.recording, caseId)) return false
    const holds = (): boolean => current(job) !== undefined && activeCaseId() === caseId
    const { session, recording } = tab
    const selectors = readSelectors(caseId)
    if (selectors.length === 0) {
      store(job, caseId, [])
      return false
    }
    const { executionContextId } = await session.send('Page.createIsolatedWorld', {
      frameId: job.tabId,
      worldName: WORLD_NAME
    })
    // The session may have stopped, or the page moved on, while the world was made. The read goes
    // out only for the same page and Case at addresses that pass the screen again, and a page
    // that left them before the read runs is not read, nor checked again before its next document.
    const addresses = holds() ? screened(recording, caseId) : undefined
    if (!addresses) return false
    const text = await readText(session, executionContextId, addresses)
    if (!holds() || text === false) return false
    if (text === null) {
      if (Date.now() >= job.deadline) return false
      setTimeout(() => void settle(job), timings.retryMs)
      return true
    }
    const answer = await client.matchSelectors(text, selectors)
    if (!holds()) return false
    if (!answer.ok) {
      log.warn('launchedBrowser', 'launchedBrowser.selector_check_failed', undefined, answer.error)
      return false
    }
    const { outcomes } = answer
    store(
      job,
      caseId,
      selectors.map((selector, index) => ({ selector, outcome: outcomes[index] }))
    )
    return false
  }

  function store(job: Job, caseId: string, outcomes: SelectorOutcome[]): void {
    results.set(job.tabId, { navigationId: job.navigationId, caseId, outcomes })
    onChange()
  }

  // What `found` holds for the tab, while it is for the page the tab holds now and the Active Case.
  function live<T extends Pick<TabSelectorResult, 'navigationId' | 'caseId'>>(
    tabId: string,
    found: T | undefined
  ): T | undefined {
    if (!found) return undefined
    const holds = current({ tabId, navigationId: found.navigationId })
    return holds && activeCaseId() === found.caseId ? found : undefined
  }

  const result = (tabId: string): TabSelectorResult | undefined => live(tabId, results.get(tabId))

  return {
    changed,
    result,
    matchesNow: (tabId) =>
      result(tabId)
        ?.outcomes.filter(({ outcome }) => outcome === 'match')
        .map(({ selector: { id, pattern, label } }) => ({
          id,
          pattern,
          ...(label ? { label } : {})
        })),
    notChecked: (tabId) => live(tabId, unchecked.get(tabId)) !== undefined,
    closed: (tabId) => {
      results.delete(tabId)
      unchecked.delete(tabId)
    },
    dispose: () => {
      disposed = true
      turns.length = 0
      results.clear()
      unchecked.clear()
    }
  }
}
