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
// Selectors against it with the ingest rule. A result belongs to the navigation it was read from.
// The check writes nothing: Persisted Matches still come only from ingest.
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
// The text a clicked Capture stores (captureTab.ts), read once the document has loaded.
const READ_LOADED_TEXT =
  'document.readyState === "complete" ? (document.body ? document.body.innerText : "") : null'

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
}

export interface SelectorChecks {
  // The tab's recording changed: a main-frame document committed, or the tab crashed.
  changed: (tabId: string) => void
  // The last check of the page the tab holds now, for the Active Case, or undefined.
  result: (tabId: string) => TabSelectorResult | undefined
  // The Selectors that result matched, as the panel names them.
  matchesNow: (tabId: string) => LaunchedTabSelector[] | undefined
  closed: (tabId: string) => void
  dispose: () => void
}

function activeSelectorsOf(caseId: string): Selector[] {
  return listActiveSelectors(caseId).find((group) => group.caseId === caseId)?.selectors ?? []
}

async function readLoadedText(session: CdpSession, tabId: string): Promise<string | null> {
  const { executionContextId } = await session.send('Page.createIsolatedWorld', {
    frameId: tabId,
    worldName: WORLD_NAME
  })
  const { result, exceptionDetails } = await session.send('Runtime.evaluate', {
    expression: READ_LOADED_TEXT,
    contextId: executionContextId,
    returnByValue: true
  })
  if (exceptionDetails) {
    throw new Error(`A script in the isolated world failed: ${exceptionDetails.text}`)
  }
  return typeof result.value === 'string' ? result.value : null
}

interface Job {
  tabId: string
  navigationId: number
  deadline: number
}

export function createSelectorChecks(options: SelectorChecksOptions): SelectorChecks {
  const {
    caseId: activeCaseId,
    client,
    tab: tabOf,
    onChange,
    log,
    readSelectors = activeSelectorsOf,
    exclusion = caseExclusionOutcome
  } = options
  const timings = { ...SELECTOR_CHECK_TIMINGS, ...options.timings }
  // The navigation each tab was last checked for, so a repeated signal starts no second check.
  const started = new Map<string, number>()
  const results = new Map<string, TabSelectorResult>()
  const turns: Job[] = []
  let running = false
  let disposed = false

  // The tab while it still holds the page a check is for.
  function current({ tabId, navigationId }: Omit<Job, 'deadline'>): CheckableTab | undefined {
    if (disposed) return undefined
    const tab = tabOf(tabId)
    return tab?.recording.navigationId() === navigationId ? tab : undefined
  }

  function changed(tabId: string): void {
    const tab = disposed ? undefined : tabOf(tabId)
    if (!tab) return
    const navigationId = tab.recording.navigationId()
    if (started.get(tabId) === navigationId) return
    started.set(tabId, navigationId)
    void settle({ tabId, navigationId, deadline: Date.now() + timings.loadMaxMs })
  }

  async function settle(job: Job): Promise<void> {
    const tab = current(job)
    if (!tab) return
    await waitForQuiet(tab.recording, timings.networkIdleMs, timings.networkIdleMaxMs)
    if (!current(job)) return
    turns.push(job)
    void next()
  }

  async function next(): Promise<void> {
    if (running) return
    const job = turns.shift()
    if (!job) return
    running = true
    try {
      await check(job)
    } catch (error) {
      // A page that went away fails the commands sent to it, which is no news.
      if (current(job)) {
        log.warn('launchedBrowser', 'launchedBrowser.selector_check_failed', undefined, error)
      }
    } finally {
      running = false
      void next()
    }
  }

  async function check(job: Job): Promise<void> {
    const tab = current(job)
    const caseId = activeCaseId()
    if (!tab || !caseId) return
    const { session, recording } = tab
    // A clicked Capture's screen: the committed URL and the address now, and a pattern that
    // timed out skips the page as one that matched does.
    for (const url of new Set([recording.committedUrl(), recording.pageUrl()])) {
      if (url === undefined || exclusion(url, caseId).kind !== 'no-match') return
    }
    const selectors = readSelectors(caseId)
    if (selectors.length === 0) return store(job, caseId, [])
    const text = await readLoadedText(session, job.tabId)
    if (!current(job) || activeCaseId() !== caseId) return
    if (text === null) {
      if (Date.now() < job.deadline) setTimeout(() => void settle(job), timings.retryMs)
      return
    }
    const answer = await client.matchSelectors(text, selectors)
    if (!current(job) || activeCaseId() !== caseId) return
    if (!answer.ok) {
      log.warn('launchedBrowser', 'launchedBrowser.selector_check_failed', undefined, answer.error)
      return
    }
    const { outcomes } = answer
    store(
      job,
      caseId,
      selectors.map((selector, index) => ({ selector, outcome: outcomes[index] }))
    )
  }

  function store(job: Job, caseId: string, outcomes: SelectorOutcome[]): void {
    results.set(job.tabId, { navigationId: job.navigationId, caseId, outcomes })
    onChange()
  }

  function result(tabId: string): TabSelectorResult | undefined {
    const found = results.get(tabId)
    if (!found) return undefined
    const holds = current({ tabId, navigationId: found.navigationId })
    return holds && activeCaseId() === found.caseId ? found : undefined
  }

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
    closed: (tabId) => {
      started.delete(tabId)
      results.delete(tabId)
    },
    dispose: () => {
      disposed = true
      turns.length = 0
      started.clear()
      results.clear()
    }
  }
}
