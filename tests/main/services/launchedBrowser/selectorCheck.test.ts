import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { mkdtempSync, rmSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { runInNewContext } from 'vm'
import type { LaunchedBrowserTab, Selector } from '@shared/types'
import type { IgnoredUrlOutcome } from '@shared/urlPatterns'
import { closeDatabase, getDb, initDatabase } from '@main/services/db/core'
import { createCase, setAutoCapturePolicy, updateCase } from '@main/services/db/caseRepo'
import { createSelector } from '@main/services/db/selectorRepo'
import { initSettings } from '@main/services/settings'
import type { SafeRegexOutcome } from '@main/services/safeRegex'
import * as safeRegex from '@main/services/safeRegex'
import * as selectorMatch from '@main/services/selectorMatch'
import { handleSelectorCheckMessage } from '@main/services/extraction/processHandler'
import type { SelectorCheckOutcome } from '@main/services/extraction/processClient'
import type { CdpClient, CdpSession } from '@main/services/launchedBrowser/cdpClient'
import { createLaunchedCaptures } from '@main/services/launchedBrowser/captures'
import {
  createSelectorChecks,
  SELECTOR_CHECK_TIMINGS,
  type SelectorCheckDeps,
  type SelectorChecksOptions
} from '@main/services/launchedBrowser/selectorCheck'
import { createTabRecording } from '@main/services/launchedBrowser/tabRecording'

// The live Selector check (#2423), through the engine that runs it: recorded tabs on fake page
// sessions, and the extraction process stood in for by a client the test scripts.

const TAB = 'TAB-1'
const OTHER = 'TAB-2'
const TEXT = 'Acme Widgets order ACME-4471 shipped'
const NO_WAIT = { networkIdleMs: 0, networkIdleMaxMs: 0, loadMaxMs: 0, retryMs: 0 }

const selector = (id: string, pattern: string, extra: Partial<Selector> = {}): Selector => ({
  id,
  caseId: 'case-1',
  pattern,
  isRegex: false,
  enabled: true,
  createdAt: '2026-12-07T00:00:00.000Z',
  ...extra
})
const BRAND = selector('brand', 'acme widgets', { label: 'Acme brand' })
const ORDER = selector('order', 'ACME-\\d{4}', { isRegex: true })
const HARBOR = selector('harbor', 'harbor')

interface PageHooks {
  // The page's text once it has loaded, or null while it loads.
  read: (tabId: string) => string | null
  // The read's whole answer, in place of the page's own.
  evaluate?: (tabId: string) => unknown
  // Runs as the isolated world is made; a throw fails the command.
  world?: (tabId: string) => void
}

// The page behind a session runs each read's own expression. Its address follows the commits and
// moves the session reports; setting `href` moves it with no report, as one Chrome has not sent yet.
interface FakePage {
  href: string
  textReads: number
}

type Fake = CdpSession & {
  emit: (method: string, params: unknown) => void
  sent: string[]
  page: FakePage
}

function fakeSession(tabId: string, hooks: PageHooks): Fake {
  const handlers = new Map<string, Set<(params: unknown) => void>>()
  const sent: string[] = []
  const page: FakePage = { href: 'about:blank', textReads: 0 }
  const evaluate = (expression: string): unknown => {
    const text = hooks.read(tabId)
    const body = {
      get innerText() {
        page.textReads++
        return text
      }
    }
    const document = { readyState: text === null ? 'loading' : 'complete', body }
    return runInNewContext(expression, { location: { href: page.href }, document })
  }
  const session = {
    sessionId: `${tabId}-session`,
    sent,
    page,
    send: vi.fn(async (method: string, params?: { expression?: string }) => {
      sent.push(method)
      if (method === 'Page.createIsolatedWorld') {
        hooks.world?.(tabId)
        return { executionContextId: 7 }
      }
      if (method === 'Runtime.evaluate') {
        return (
          hooks.evaluate?.(tabId) ?? {
            result: { type: 'string', value: evaluate(params?.expression ?? '') }
          }
        )
      }
      return { body: '', base64Encoded: false }
    }),
    on: (event: string, handler: (params: unknown) => void) => {
      const set = handlers.get(event) ?? new Set()
      handlers.set(event, set)
      set.add(handler)
      return () => set.delete(handler)
    },
    emit: (method: string, params: unknown) => {
      if (method === 'Page.frameNavigated') {
        const { frame } = params as { frame: { url: string; urlFragment?: string } }
        page.href = `${frame.url}${frame.urlFragment ?? ''}`
      } else if (method === 'Page.navigatedWithinDocument') {
        page.href = (params as { url: string }).url
      }
      for (const handler of handlers.get(method) ?? []) handler(params)
    }
  }
  return session as unknown as Fake
}

// A main-frame document commit, its request first, as a recording sees one.
let loads = 0
function commitOn(session: Fake, tabId: string, url: string): void {
  const requestId = `D${++loads}`
  session.emit('Network.requestWillBeSent', {
    requestId,
    loaderId: requestId,
    frameId: tabId,
    type: 'Document',
    wallTime: 1,
    request: { url, method: 'GET', headers: {} }
  })
  session.emit('Page.frameNavigated', { frame: { id: tabId, loaderId: requestId, url } })
  session.emit('Network.loadingFinished', { requestId })
}

async function flush(): Promise<void> {
  for (let i = 0; i < 20; i++) await new Promise((resolve) => setImmediate(resolve))
}

interface Options extends Partial<PageHooks> {
  caseId?: () => string | null
  selectors?: (caseId: string) => Selector[]
  exclusion?: (url: string, caseId: string) => IgnoredUrlOutcome
  match?: (text: string, selectors: Selector[]) => Promise<SelectorCheckOutcome>
  timings?: SelectorCheckDeps['timings']
  // The production Selector reader and exclusion screen, in place of the test's.
  defaults?: boolean
}

function harness(options: Options = {}) {
  const matchSelectors = vi.fn(
    options.match ??
      (async (_text: string, selectors: Selector[]): Promise<SelectorCheckOutcome> => ({
        ok: true,
        outcomes: selectors.map(({ id }) => (id === HARBOR.id ? 'no-match' : 'match')),
        durationMs: 1
      }))
  )
  const readSelectors = vi.fn(options.selectors ?? (() => [BRAND, ORDER, HARBOR]))
  const exclusion = vi.fn(options.exclusion ?? ((): IgnoredUrlOutcome => ({ kind: 'no-match' })))
  const warn = vi.fn((_source: string, code: string) => code)
  const onChange = vi.fn()
  const hooks: PageHooks = {
    read: options.read ?? (() => TEXT),
    evaluate: options.evaluate,
    world: options.world
  }
  const captures = createLaunchedCaptures({
    sink: {
      screenLaunched: () => null,
      admit: async () => ({ ok: false, refusal: { kind: 'duplicate' } }),
      abandonedLaunched: () => {}
    },
    activeCaseId: () => 'case-1',
    birdbrainVersion: 'test',
    citationOf: () => '',
    onChange,
    log: { warn },
    selectorCheck: {
      caseId: options.caseId ?? (() => 'case-1'),
      client: { matchSelectors },
      timings: { ...NO_WAIT, ...options.timings },
      ...(options.defaults ? {} : { readSelectors, exclusion })
    }
  })
  const handlers = new Map<string, (params: unknown) => void>()
  const client = {
    on: (event: string, handler: (params: unknown) => void) => {
      handlers.set(event, handler)
      return () => handlers.delete(event)
    }
  }
  captures.attach(client as unknown as CdpClient, {} as never, {} as never, 'pipe')
  const sessions = new Map<string, Fake>()
  const open = (tabId: string, browserContextId = 'default'): Fake => {
    const session = fakeSession(tabId, hooks)
    sessions.set(tabId, session)
    captures.onRecordedSession(
      session,
      {
        targetId: tabId,
        type: 'page',
        title: '',
        url: 'about:blank',
        attached: true,
        browserContextId
      },
      { tabId, setup: Promise.resolve(), firstTab: sessions.size === 1 }
    )
    return session
  }
  const sessionOf = (tabId: string): Fake => {
    const session = sessions.get(tabId)
    if (!session) throw new Error(`no tab ${tabId}`)
    return session
  }
  return {
    captures,
    open,
    commit: (tabId: string, url: string) => commitOn(sessionOf(tabId), tabId, url),
    // A same-document move the session reports.
    move: (tabId: string, url: string) =>
      sessionOf(tabId).emit('Page.navigatedWithinDocument', { frameId: tabId, url }),
    page: (tabId: string): FakePage => sessionOf(tabId).page,
    // The browser connection's events, which crash and close a tab.
    browserEvent: (event: string, params: unknown) => handlers.get(event)?.(params),
    row: (tabId: string): LaunchedBrowserTab =>
      captures.decorate([{ targetId: tabId, title: '', url: '' }])[0],
    reads: (tabId: string): number =>
      sessionOf(tabId).sent.filter((method) => method === 'Runtime.evaluate').length,
    matchSelectors,
    readSelectors,
    exclusion,
    warn,
    onChange
  }
}

// A client whose answers the test releases one at a time.
function heldClient() {
  const held: Array<(outcome: SelectorCheckOutcome) => void> = []
  const match = (): Promise<SelectorCheckOutcome> =>
    new Promise((answer) => {
      held.push(answer)
    })
  const release = (outcomes: SafeRegexOutcome[]): void => {
    const answer = held.shift()
    if (!answer) throw new Error('no check is waiting')
    answer({ ok: true, outcomes, durationMs: 1 })
  }
  return { held, match, release }
}

const excludesPrivate = (url: string): IgnoredUrlOutcome =>
  url.includes('/private/') ? { kind: 'match', pattern: '/private/' } : { kind: 'no-match' }

afterEach(() => {
  vi.useRealTimers()
  vi.restoreAllMocks()
})

describe('the live Selector check', () => {
  it("hands the page's text and the Active Case's Selectors to the extraction process", async () => {
    const spies = [
      vi.spyOn(selectorMatch, 'selectorMatchOutcome'),
      vi.spyOn(selectorMatch, 'selectorMatchesText'),
      vi.spyOn(safeRegex, 'safeRegexOutcome'),
      vi.spyOn(safeRegex, 'safeRegexTest')
    ]
    const h = harness()
    h.open(TAB)
    h.commit(TAB, 'https://acme.test/order')
    await flush()
    expect(h.matchSelectors).toHaveBeenCalledExactlyOnceWith(TEXT, [BRAND, ORDER, HARBOR])
    expect(h.row(TAB).matchesNow).toEqual([
      { id: 'brand', pattern: 'acme widgets', label: 'Acme brand' },
      { id: 'order', pattern: 'ACME-\\d{4}' }
    ])
    // Every pattern ran where the client sent it, which the test's client stands in for.
    for (const spy of spies) expect(spy).not.toHaveBeenCalled()
  })

  it('reads the text a clicked Capture stores, in an isolated world, once the page has loaded', async () => {
    const h = harness()
    const session = h.open(TAB)
    h.commit(TAB, 'https://acme.test/order')
    await flush()
    expect(session.send).toHaveBeenCalledWith('Page.createIsolatedWorld', {
      frameId: TAB,
      worldName: 'birdbrain-selector-check'
    })
    expect(session.send).toHaveBeenCalledWith('Runtime.evaluate', {
      expression:
        '["https://acme.test/order"].includes(location.href) ? (document.readyState === ' +
        '"complete" ? (document.body ? document.body.innerText : "") : null) : false',
      contextId: 7,
      returnByValue: true
    })
    // The recording's own body fetches aside, those are the check's only commands: it brings no
    // tab to the front.
    expect(session.sent.filter((method) => !method.startsWith('Network.'))).toEqual([
      'Page.createIsolatedWorld',
      'Runtime.evaluate'
    ])
  })

  it('waits for a page that has not loaded, and leaves one unchecked past its bound', async () => {
    let loaded = false
    const h = harness({ read: () => (loaded ? TEXT : null), timings: { loadMaxMs: 60_000 } })
    h.open(TAB)
    h.commit(TAB, 'https://a.test/')
    await flush()
    expect(h.matchSelectors).not.toHaveBeenCalled()
    loaded = true
    await vi.waitFor(() => expect(h.row(TAB).matchesNow).toHaveLength(2))
    expect(h.matchSelectors).toHaveBeenCalledTimes(1)

    // The clock stands still, so the read lands exactly at the bound, where a page still loading
    // is left unchecked.
    vi.useFakeTimers({ toFake: ['Date'] })
    const late = harness({ read: () => null })
    late.open(TAB)
    late.commit(TAB, 'https://a.test/')
    await flush()
    await new Promise((resolve) => setTimeout(resolve, 20))
    await flush()
    expect(late.reads(TAB)).toBe(1)
    expect(late.matchSelectors).not.toHaveBeenCalled()
    expect(late.row(TAB)).not.toHaveProperty('matchesNow')
  })

  it('reads nothing and asks for no Selectors with no Active Case, and lists none', async () => {
    let caseId: string | null = null
    const h = harness({ caseId: () => caseId })
    h.open(TAB)
    h.commit(TAB, 'https://a.test/')
    await flush()
    expect(h.reads(TAB)).toBe(0)
    expect(h.readSelectors).not.toHaveBeenCalled()
    expect(h.row(TAB)).not.toHaveProperty('matchesNow')

    caseId = 'case-1'
    h.commit(TAB, 'https://a.test/next')
    await flush()
    expect(h.row(TAB).matchesNow).toHaveLength(2)
    expect(h.readSelectors.mock.calls).toEqual([['case-1']])
    // A list read for one Case is no list once there is none.
    caseId = null
    expect(h.row(TAB)).not.toHaveProperty('matchesNow')
  })

  // The read was already sent, so the page answers it, and the text goes no further.
  it.each([
    ['the Active Case changes', 'case-2'],
    ['the Capture Session stops', null]
  ])('lists nothing when %s during the read', async (_, next) => {
    let caseId: string | null = 'case-1'
    const h = harness({
      caseId: () => caseId,
      evaluate: () => {
        caseId = next
        return undefined
      }
    })
    h.open(TAB)
    h.commit(TAB, 'https://a.test/')
    await flush()
    expect(h.page(TAB).textReads).toBe(1)
    expect(h.matchSelectors).not.toHaveBeenCalled()
    expect(h.row(TAB)).not.toHaveProperty('matchesNow')
  })

  it('reads the Selectors as they stand at each check', async () => {
    const lists = [[BRAND], [HARBOR, ORDER]]
    const h = harness({ selectors: () => lists.shift() ?? [] })
    h.open(TAB)
    h.commit(TAB, 'https://a.test/one')
    await flush()
    expect(h.row(TAB).matchesNow?.map(({ id }) => id)).toEqual(['brand'])
    h.commit(TAB, 'https://a.test/two')
    await flush()
    expect(h.matchSelectors).toHaveBeenLastCalledWith(TEXT, [HARBOR, ORDER])
    expect(h.row(TAB).matchesNow?.map(({ id }) => id)).toEqual(['order'])
  })

  it('reads no page and sends nothing when the Case has no enabled Selector', async () => {
    const h = harness({ selectors: () => [] })
    h.open(TAB)
    h.commit(TAB, 'https://a.test/')
    await flush()
    expect(h.reads(TAB)).toBe(0)
    expect(h.matchSelectors).not.toHaveBeenCalled()
    expect(h.row(TAB).matchesNow).toEqual([])
  })
})

describe('a Selector that timed out', () => {
  it('stays apart from one that did not match in the result, and is not listed', async () => {
    // The process's own handler, with a budget the backtracking pattern cannot finish in.
    const slow = selector('slow', '(a+)+b', { isRegex: true })
    const plain = selector('plain', 'aaab')
    const session = fakeSession(TAB, { read: () => `${'a'.repeat(23)}X/aaab` })
    const recording = createTabRecording({ tabId: TAB, onChange: () => checks.changed(TAB) })
    recording.addSession(session, 'page', Promise.resolve())
    const checks = createSelectorChecks({
      caseId: () => 'case-1',
      client: {
        matchSelectors: async (text, selectors) => {
          const reply = handleSelectorCheckMessage({ id: 1, kind: 'selectors', text, selectors }, 1)
          return { ok: true, outcomes: reply.outcomes, durationMs: reply.durationMs }
        }
      },
      readSelectors: () => [slow, HARBOR, plain],
      exclusion: () => ({ kind: 'no-match' }),
      timings: NO_WAIT,
      tab: () => ({ session, recording }),
      onChange: () => {},
      log: { warn: (_source, code) => code }
    })
    commitOn(session, TAB, 'https://a.test/')
    await flush()
    expect(
      checks.result(TAB)?.outcomes.map(({ selector: { id }, outcome }) => [id, outcome])
    ).toEqual([
      ['slow', 'timeout'],
      ['harbor', 'no-match'],
      ['plain', 'match']
    ])
    expect(checks.matchesNow(TAB)).toEqual([{ id: 'plain', pattern: 'aaab' }])
  })
})

describe('pages the check leaves alone', () => {
  it.each(['chrome://newtab/', 'about:blank', 'file:///etc/hosts'])(
    'reads no page at %s',
    async (url) => {
      const h = harness()
      h.open(TAB)
      h.commit(TAB, url)
      await flush()
      expect(h.reads(TAB)).toBe(0)
      expect(h.row(TAB)).toMatchObject({ refusal: 'not-http' })
      expect(h.row(TAB)).not.toHaveProperty('matchesNow')
    }
  )

  it('reads no tab in a private window', async () => {
    const h = harness()
    h.open(TAB)
    const priv = h.open(OTHER, 'private-context')
    h.commit(OTHER, 'https://a.test/')
    await flush()
    expect(priv.sent).toEqual([])
    expect(h.matchSelectors).not.toHaveBeenCalled()
    expect(h.row(OTHER)).toMatchObject({ refusal: 'private' })
  })

  it('reads no crashed tab, and checks it again once it loads', async () => {
    const h = harness()
    h.open(TAB)
    h.commit(TAB, 'https://a.test/')
    h.browserEvent('Target.targetCrashed', { targetId: TAB, status: 'crashed', errorCode: 1 })
    await flush()
    expect(h.reads(TAB)).toBe(0)
    expect(h.row(TAB)).toMatchObject({ refusal: 'crashed' })
    expect(h.row(TAB)).not.toHaveProperty('matchesNow')
    h.commit(TAB, 'https://a.test/')
    await flush()
    expect(h.row(TAB).matchesNow).toHaveLength(2)
  })

  it('reads no page the Case excludes, and lists no Selector for it', async () => {
    const h = harness({ exclusion: excludesPrivate })
    h.open(TAB)
    h.commit(TAB, 'https://a.test/private/inbox')
    await flush()
    expect(h.reads(TAB)).toBe(0)
    expect(h.matchSelectors).not.toHaveBeenCalled()
    expect(h.row(TAB)).not.toHaveProperty('matchesNow')
  })

  it('screens the committed URL behind a different address, as a clicked Capture does', async () => {
    const h = harness({ exclusion: excludesPrivate })
    const session = h.open(TAB)
    h.commit(TAB, 'https://a.test/private/inbox')
    session.emit('Page.navigatedWithinDocument', { frameId: TAB, url: 'https://a.test/home' })
    await flush()
    expect(h.exclusion).toHaveBeenCalledWith('https://a.test/private/inbox', 'case-1')
    expect(h.reads(TAB)).toBe(0)
    expect(h.row(TAB)).not.toHaveProperty('matchesNow')
  })

  it('skips a page whose exclusion check timed out', async () => {
    const h = harness({ exclusion: () => ({ kind: 'timeout', pattern: '/(a+)+b/' }) })
    h.open(TAB)
    h.commit(TAB, 'https://a.test/')
    await flush()
    expect(h.reads(TAB)).toBe(0)
    expect(h.row(TAB)).not.toHaveProperty('matchesNow')
  })

  it('screens both addresses of a page it then reads', async () => {
    const h = harness({ exclusion: excludesPrivate })
    const session = h.open(TAB)
    h.commit(TAB, 'https://a.test/inbox')
    session.emit('Page.navigatedWithinDocument', { frameId: TAB, url: 'https://a.test/settings' })
    await flush()
    // Once before the isolated world is made, and again before the read.
    const both = [
      ['https://a.test/inbox', 'case-1'],
      ['https://a.test/settings', 'case-1']
    ]
    expect(h.exclusion.mock.calls).toEqual([...both, ...both])
    expect(h.row(TAB).matchesNow).toHaveLength(2)
  })
})

describe('a page that changes while the isolated world is made', () => {
  it('sends no read once the Capture Session has stopped', async () => {
    let caseId: string | null = 'case-1'
    const h = harness({
      caseId: () => caseId,
      world: () => {
        caseId = null
      }
    })
    h.open(TAB)
    h.commit(TAB, 'https://a.test/')
    await flush()
    expect(h.reads(TAB)).toBe(0)
    expect(h.page(TAB).textReads).toBe(0)
    expect(h.matchSelectors).not.toHaveBeenCalled()
  })

  it('sends no read when a document the Case excludes commits', async () => {
    let moved = false
    const h = harness({
      exclusion: excludesPrivate,
      world: (tabId) => {
        if (moved) return
        moved = true
        h.commit(tabId, 'https://a.test/private/inbox')
      }
    })
    h.open(TAB)
    h.commit(TAB, 'https://a.test/')
    await flush()
    expect(h.reads(TAB)).toBe(0)
    expect(h.page(TAB).textReads).toBe(0)
    expect(h.matchSelectors).not.toHaveBeenCalled()
    expect(h.row(TAB)).not.toHaveProperty('matchesNow')
  })

  it('sends no read after a same-document move to an address the Case excludes', async () => {
    const h = harness({
      exclusion: excludesPrivate,
      world: (tabId) => h.move(tabId, 'https://a.test/private/inbox')
    })
    h.open(TAB)
    h.commit(TAB, 'https://a.test/')
    await flush()
    expect(h.exclusion).toHaveBeenLastCalledWith('https://a.test/private/inbox', 'case-1')
    expect(h.reads(TAB)).toBe(0)
    expect(h.page(TAB).textReads).toBe(0)
    expect(h.matchSelectors).not.toHaveBeenCalled()
    expect(h.row(TAB)).not.toHaveProperty('matchesNow')
  })

  it('reads no text at an address the screen did not pass, and leaves the page unchecked', async () => {
    const h = harness({
      // A move Chrome has not reported by the time the read runs.
      world: (tabId) => {
        h.page(tabId).href = 'https://a.test/private/inbox'
      },
      timings: { loadMaxMs: 60_000 }
    })
    const session = h.open(TAB)
    h.commit(TAB, 'https://a.test/')
    await flush()
    await new Promise((resolve) => setTimeout(resolve, 20))
    await flush()
    expect(h.reads(TAB)).toBe(1)
    const answers = await Promise.all(
      vi.mocked(session.send).mock.results.map(({ value }) => value)
    )
    expect(answers).toContainEqual({ result: { type: 'string', value: false } })
    expect(h.page(TAB).textReads).toBe(0)
    expect(h.matchSelectors).not.toHaveBeenCalled()
    expect(h.row(TAB)).not.toHaveProperty('matchesNow')
  })

  it('takes the screened addresses as data, which no character of one can change', async () => {
    const address = 'https://a.test/x", location.href, "y'
    const h = harness()
    h.open(TAB)
    h.open(OTHER)
    h.commit(TAB, address)
    h.commit(OTHER, address)
    // Only the second tab moves before its read.
    h.page(OTHER).href = 'https://a.test/elsewhere'
    await flush()
    expect(h.row(TAB).matchesNow).toHaveLength(2)
    expect(h.page(OTHER).textReads).toBe(0)
    expect(h.row(OTHER)).not.toHaveProperty('matchesNow')
  })
})

describe('which navigation a result belongs to', () => {
  it('starts no check on a same-document navigation, and the next document replaces the list', async () => {
    const h = harness()
    const session = h.open(TAB)
    h.commit(TAB, 'https://a.test/')
    await flush()
    const listed = h.row(TAB).matchesNow
    expect(listed).toHaveLength(2)

    session.emit('Page.navigatedWithinDocument', { frameId: TAB, url: 'https://a.test/#later' })
    await flush()
    expect(h.matchSelectors).toHaveBeenCalledTimes(1)
    expect(h.reads(TAB)).toBe(1)
    expect(h.row(TAB).matchesNow).toEqual(listed)

    h.matchSelectors.mockResolvedValueOnce({
      ok: true,
      outcomes: ['no-match', 'no-match', 'match'],
      durationMs: 1
    })
    h.commit(TAB, 'https://a.test/next')
    await flush()
    expect(h.row(TAB).matchesNow).toEqual([{ id: 'harbor', pattern: 'harbor' }])
  })

  it('drops an answer that arrives after the tab committed another document', async () => {
    const client = heldClient()
    const h = harness({ match: client.match })
    h.open(TAB)
    h.commit(TAB, 'https://a.test/first')
    await flush()
    expect(client.held).toHaveLength(1)
    h.commit(TAB, 'https://a.test/second')
    await flush()
    const changes = h.onChange.mock.calls.length
    client.release(['match', 'match', 'match'])
    await flush()
    expect(h.row(TAB)).not.toHaveProperty('matchesNow')
    // The second document's own check, which waited its turn, is the one that lists.
    expect(client.held).toHaveLength(1)
    client.release(['no-match', 'match', 'no-match'])
    await flush()
    expect(h.row(TAB).matchesNow).toEqual([{ id: 'order', pattern: 'ACME-\\d{4}' }])
    expect(h.onChange).toHaveBeenCalledTimes(changes + 1)
  })

  it('drops an answer for a tab that closed', async () => {
    const client = heldClient()
    const h = harness({ match: client.match })
    h.open(TAB)
    h.commit(TAB, 'https://a.test/')
    await flush()
    h.browserEvent('Target.targetDestroyed', { targetId: TAB })
    const changes = h.onChange.mock.calls.length
    client.release(['match', 'match', 'match'])
    await flush()
    expect(h.onChange).toHaveBeenCalledTimes(changes)
    expect(h.captures.decorate([{ targetId: TAB, title: '', url: '' }])).toEqual([
      { targetId: TAB, title: '', url: '' }
    ])
  })

  it('reads no waiting tab, sends nothing, and drops a late answer once the browser has gone', async () => {
    const client = heldClient()
    const h = harness({ match: client.match })
    h.open(TAB)
    h.open(OTHER)
    h.commit(TAB, 'https://a.test/')
    h.commit(OTHER, 'https://b.test/')
    await flush()
    expect(client.held).toHaveLength(1)
    expect(h.reads(OTHER)).toBe(0)

    h.captures.dispose()
    const changes = h.onChange.mock.calls.length
    client.release(['match', 'match', 'match'])
    await flush()
    expect(h.onChange).toHaveBeenCalledTimes(changes)
    expect(h.reads(OTHER)).toBe(0)
    expect(client.held).toHaveLength(0)
    expect(h.matchSelectors).toHaveBeenCalledTimes(1)
  })
})

describe('sharing the extraction process', () => {
  it('sends one check at a time, and reads a tab only when its turn comes', async () => {
    const client = heldClient()
    const h = harness({ match: client.match })
    h.open(TAB)
    h.open(OTHER)
    h.commit(TAB, 'https://a.test/')
    h.commit(OTHER, 'https://b.test/')
    await flush()
    expect(client.held).toHaveLength(1)
    expect(h.reads(TAB)).toBe(1)
    expect(h.reads(OTHER)).toBe(0)

    // The waiting tab moves on, so its first page is never read.
    h.commit(OTHER, 'https://b.test/next')
    await flush()
    client.release(['match', 'match', 'no-match'])
    await flush()
    expect(h.reads(OTHER)).toBe(1)
    expect(client.held).toHaveLength(1)
    client.release(['no-match', 'no-match', 'match'])
    await flush()
    expect(h.row(TAB).matchesNow).toHaveLength(2)
    expect(h.row(OTHER).matchesNow).toEqual([{ id: 'harbor', pattern: 'harbor' }])
  })
})

describe('a check that fails', () => {
  it('logs a failed answer for a page still open, and lists nothing', async () => {
    const error = Object.assign(new Error('timed out'), { code: 'EXTRACTION_TIMEOUT' })
    const h = harness({ match: async () => ({ ok: false, error, durationMs: 60_000 }) })
    h.open(TAB)
    h.commit(TAB, 'https://a.test/')
    await flush()
    expect(h.warn).toHaveBeenCalledWith(
      'launchedBrowser',
      'launchedBrowser.selector_check_failed',
      undefined,
      error
    )
    expect(h.row(TAB)).not.toHaveProperty('matchesNow')
  })

  it('logs a read that failed on a page still open, and goes on to the next tab', async () => {
    const h = harness({
      evaluate: (tabId) =>
        tabId === TAB
          ? { result: { type: 'undefined' }, exceptionDetails: { text: 'Uncaught' } }
          : undefined
    })
    h.open(TAB)
    h.open(OTHER)
    h.commit(TAB, 'https://a.test/')
    h.commit(OTHER, 'https://b.test/')
    await flush()
    expect(h.warn).toHaveBeenCalledWith(
      'launchedBrowser',
      'launchedBrowser.selector_check_failed',
      undefined,
      new Error('A script in the isolated world failed: Uncaught')
    )
    expect(h.row(TAB)).not.toHaveProperty('matchesNow')
    expect(h.row(OTHER).matchesNow).toHaveLength(2)
  })

  it('logs nothing for a read that failed because the page went away', async () => {
    let moved = false
    const h = harness({
      world: (tabId) => {
        if (moved) return
        moved = true
        h.commit(tabId, 'https://a.test/next')
        throw new Error('Cannot find context with specified id')
      }
    })
    h.open(TAB)
    h.commit(TAB, 'https://a.test/')
    await flush()
    expect(h.warn).not.toHaveBeenCalled()
    expect(h.row(TAB).matchesNow).toHaveLength(2)
  })
})

// The row of a page whose check ended with no result (#2432, #2433).
describe('a page that was not checked', () => {
  const failing = async (): Promise<SelectorCheckOutcome> => ({
    ok: false,
    error: new Error('gone'),
    durationMs: 1
  })

  it.each<[string, (h: () => ReturnType<typeof harness>) => Options]>([
    ['a page still loading at the limit', () => ({ read: () => null })],
    [
      'a page whose address changed just as it was read',
      (h) => ({
        // The session has not reported the move when the read runs.
        world: (tabId) => {
          h().page(tabId).href = 'https://a.test/elsewhere'
        }
      })
    ],
    ['a check the extraction process failed', () => ({ match: failing })],
    [
      'a read that failed',
      () => ({
        evaluate: () => ({ result: { type: 'undefined' }, exceptionDetails: { text: 'Uncaught' } })
      })
    ],
    [
      'a page the Case excludes',
      () => ({ exclusion: () => ({ kind: 'match', pattern: 'a.test' }) })
    ],
    [
      'a page the Case excludes, with no enabled Selector',
      () => ({ exclusion: () => ({ kind: 'match', pattern: 'a.test' }), selectors: () => [] })
    ],
    [
      'a page whose exclusion check timed out',
      () => ({ exclusion: () => ({ kind: 'timeout', pattern: '/(a+)+b/' }) })
    ]
  ])('is marked: %s', async (_, optionsOf) => {
    const h: ReturnType<typeof harness> = harness(optionsOf(() => h))
    h.open(TAB)
    h.commit(TAB, 'https://a.test/')
    // The commit's own signal, before its check has run.
    const changes = h.onChange.mock.calls.length
    expect(h.row(TAB)).not.toHaveProperty('notChecked')
    await flush()
    expect(h.row(TAB)).toMatchObject({ notChecked: true })
    expect(h.row(TAB)).not.toHaveProperty('matchesNow')
    // The panel hears of it once.
    expect(h.onChange).toHaveBeenCalledTimes(changes + 1)
  })

  it('marks no page while it loads, within the limit of 60 seconds', async () => {
    expect(SELECTOR_CHECK_TIMINGS.loadMaxMs).toBe(60_000)
    vi.useFakeTimers({ toFake: ['Date'] })
    const h = harness({
      read: () => null,
      timings: { loadMaxMs: SELECTOR_CHECK_TIMINGS.loadMaxMs }
    })
    h.open(TAB)
    h.commit(TAB, 'https://a.test/')
    // `vi.waitFor` moves a fake clock on, so the retries are waited for on the real one.
    const retried = async (): Promise<void> => {
      const reads = h.reads(TAB)
      for (let i = 0; i < 100 && h.reads(TAB) === reads; i++) {
        await new Promise((resolve) => setTimeout(resolve, 5))
      }
      await flush()
    }
    vi.setSystemTime(Date.now() + 59_999)
    await retried()
    await retried()
    expect(h.reads(TAB)).toBeGreaterThan(2)
    expect(h.row(TAB)).not.toHaveProperty('notChecked')

    vi.setSystemTime(Date.now() + 1)
    await retried()
    expect(h.row(TAB)).toMatchObject({ notChecked: true })
  })

  it('marks no page whose check is running or waits its turn', async () => {
    const client = heldClient()
    const h = harness({ match: client.match })
    h.open(TAB)
    h.open(OTHER)
    h.commit(TAB, 'https://a.test/')
    h.commit(OTHER, 'https://b.test/')
    await flush()
    expect(client.held).toHaveLength(1)
    expect(h.row(TAB)).not.toHaveProperty('notChecked')
    expect(h.row(OTHER)).not.toHaveProperty('notChecked')
  })

  it('marks no page that was checked, with a match, with none, or with no Selector', async () => {
    const matched = harness()
    const unmatched = harness({ selectors: () => [HARBOR] })
    const none = harness({ selectors: () => [] })
    for (const h of [matched, unmatched, none]) {
      h.open(TAB)
      h.commit(TAB, 'https://a.test/')
    }
    await flush()
    expect(matched.row(TAB).matchesNow).toHaveLength(2)
    expect(unmatched.row(TAB).matchesNow).toEqual([])
    expect(none.row(TAB).matchesNow).toEqual([])
    for (const h of [matched, unmatched, none]) {
      expect(h.row(TAB)).not.toHaveProperty('notChecked')
    }
  })

  it('marks no page whose reported move inside the page came before the read', async () => {
    const h: ReturnType<typeof harness> = harness({
      world: (tabId) => h.move(tabId, 'https://a.test/elsewhere')
    })
    h.open(TAB)
    h.open(OTHER)
    h.commit(TAB, 'https://a.test/')
    h.commit(OTHER, 'https://a.test/')
    h.move(OTHER, 'https://a.test/just-after')
    await flush()
    for (const tabId of [TAB, OTHER]) {
      expect(h.row(tabId).matchesNow).toHaveLength(2)
      expect(h.row(tabId)).not.toHaveProperty('notChecked')
    }
  })

  it('clears when another document commits, and not on a move inside the page', async () => {
    const h = harness({ exclusion: excludesPrivate })
    h.open(TAB)
    h.commit(TAB, 'https://a.test/private/inbox')
    await flush()
    h.move(TAB, 'https://a.test/home')
    expect(h.row(TAB)).toMatchObject({ notChecked: true })

    h.commit(TAB, 'https://a.test/next')
    expect(h.row(TAB)).not.toHaveProperty('notChecked')
    await flush()
    expect(h.row(TAB).matchesNow).toHaveLength(2)
    expect(h.row(TAB)).not.toHaveProperty('notChecked')
  })

  it('marks no new document for the one a tab left mid-check', async () => {
    const client = heldClient()
    const h = harness({ match: client.match })
    h.open(TAB)
    h.commit(TAB, 'https://a.test/first')
    await flush()
    h.commit(TAB, 'https://a.test/second')
    client.release(['match', 'match', 'match'])
    await flush()
    expect(client.held).toHaveLength(1)
    expect(h.row(TAB)).not.toHaveProperty('notChecked')
  })

  it('belongs to the Active Case the check was for', async () => {
    let caseId: string | null = 'case-1'
    const h = harness({ caseId: () => caseId, match: failing })
    h.open(TAB)
    h.commit(TAB, 'https://a.test/')
    await flush()
    expect(h.row(TAB)).toMatchObject({ notChecked: true })
    for (const other of ['case-2', null]) {
      caseId = other
      expect(h.row(TAB)).not.toHaveProperty('notChecked')
    }
  })

  it.each([
    ['another Case becomes the Active Case', 'case-2'],
    ['the Capture Session stops', null]
  ])('marks nothing when %s during the check', async (_, next) => {
    let caseId: string | null = 'case-1'
    const h = harness({
      caseId: () => caseId,
      world: () => {
        caseId = next
      }
    })
    h.open(TAB)
    h.commit(TAB, 'https://a.test/')
    await flush()
    expect(h.reads(TAB)).toBe(0)
    expect(h.row(TAB)).not.toHaveProperty('notChecked')
  })

  it('marks no tab that cannot be captured, which shows why instead', async () => {
    const h = harness({ match: failing })
    h.open(TAB)
    h.open(OTHER, 'private-context')
    h.commit(TAB, 'about:blank')
    h.commit(OTHER, 'https://a.test/')
    await flush()
    expect(h.row(TAB)).toMatchObject({ refusal: 'not-http' })
    expect(h.row(TAB)).not.toHaveProperty('notChecked')
    expect(h.row(OTHER)).toMatchObject({ refusal: 'private' })
    expect(h.row(OTHER)).not.toHaveProperty('notChecked')

    h.commit(TAB, 'https://a.test/')
    await flush()
    expect(h.row(TAB)).toMatchObject({ notChecked: true })
    h.browserEvent('Target.targetCrashed', { targetId: TAB, status: 'crashed', errorCode: 1 })
    expect(h.row(TAB)).toMatchObject({ refusal: 'crashed' })
    expect(h.row(TAB)).not.toHaveProperty('notChecked')
  })
})

// Passive capture (#600) waits on the end of each navigation's check.
describe('the end of each check', () => {
  function direct(
    read: () => string | null,
    extra: Partial<SelectorChecksOptions> & { caseId?: () => string | null } = {}
  ) {
    const session = fakeSession(TAB, { read })
    const recording = createTabRecording({ tabId: TAB, onChange: () => checks.changed(TAB) })
    recording.addSession(session, 'page', Promise.resolve())
    const onSettled = vi.fn<NonNullable<SelectorChecksOptions['onSettled']>>()
    const checks = createSelectorChecks({
      caseId: () => 'case-1',
      client: {
        matchSelectors: async (_text, selectors) => ({
          ok: true,
          outcomes: selectors.map(() => 'match'),
          durationMs: 1
        })
      },
      readSelectors: () => [BRAND],
      exclusion: () => ({ kind: 'no-match' }),
      timings: NO_WAIT,
      tab: () => ({ session, recording }),
      onChange: () => {},
      log: { warn: (_source, code) => code },
      onSettled,
      ...extra
    })
    return { session, recording, checks, onSettled }
  }

  it('is told once per navigation, with the result the check stored', async () => {
    const { session, recording, checks, onSettled } = direct(() => TEXT)
    commitOn(session, TAB, 'https://a.test/')
    await flush()
    const result = checks.result(TAB)
    expect(result?.outcomes.map(({ outcome }) => outcome)).toEqual(['match'])
    expect(onSettled).toHaveBeenCalledExactlyOnceWith(TAB, recording.navigationId(), result)
  })

  it('is told only once a page that was loading has been read', async () => {
    let loaded = false
    const { session, checks, onSettled } = direct(() => (loaded ? TEXT : null), {
      timings: { ...NO_WAIT, loadMaxMs: 60_000 }
    })
    commitOn(session, TAB, 'https://a.test/')
    await flush()
    expect(onSettled).not.toHaveBeenCalled()
    loaded = true
    await vi.waitFor(() => expect(onSettled).toHaveBeenCalledTimes(1))
    expect(onSettled.mock.calls[0][2]).toBe(checks.result(TAB))
  })

  it('is told with no result when the page never loaded, failed, or had no Active Case', async () => {
    const never = direct(() => null)
    commitOn(never.session, TAB, 'https://a.test/')
    const failed = direct(() => TEXT, {
      client: {
        matchSelectors: async () => ({ ok: false, error: new Error('gone'), durationMs: 1 })
      }
    })
    commitOn(failed.session, TAB, 'https://a.test/')
    const noCase = direct(() => TEXT, { caseId: () => null })
    commitOn(noCase.session, TAB, 'https://a.test/')
    await flush()
    for (const { recording, onSettled } of [never, failed, noCase]) {
      expect(onSettled).toHaveBeenCalledExactlyOnceWith(TAB, recording.navigationId(), undefined)
    }
  })

  it('is told with no result for a navigation the tab left before its read', async () => {
    const { session, recording, checks, onSettled } = direct(() => TEXT)
    commitOn(session, TAB, 'https://a.test/one')
    const left = recording.navigationId()
    commitOn(session, TAB, 'https://a.test/two')
    await flush()
    expect(onSettled.mock.calls).toEqual([
      [TAB, left, undefined],
      [TAB, recording.navigationId(), checks.result(TAB)]
    ])
  })
})

describe('with the database', () => {
  let dir: string

  beforeEach(async () => {
    dir = mkdtempSync(join(tmpdir(), 'birdbrain-selector-check-'))
    initSettings(dir)
    await initDatabase(':memory:')
  })

  afterEach(() => {
    closeDatabase()
    rmSync(dir, { recursive: true, force: true })
  })

  it("reads the Active Case's enabled Selectors and screens with its exclusion policy", async () => {
    const active = createCase({ name: 'Active' })
    const other = createCase({ name: 'Other' })
    const brand = createSelector({ caseId: active.id, pattern: 'acme widgets', label: 'Brand' })
    createSelector({ caseId: active.id, pattern: 'harbor', enabled: false })
    createSelector({ caseId: other.id, pattern: 'order' })
    setAutoCapturePolicy(active.id, { exclusions: ['a.test/private/*'], mode: 'stack' })
    const h = harness({ caseId: () => active.id, defaults: true })
    h.open(TAB)
    h.open(OTHER)
    h.commit(TAB, 'https://a.test/order')
    h.commit(OTHER, 'https://a.test/private/inbox')
    await flush()
    expect(h.matchSelectors).toHaveBeenCalledExactlyOnceWith(TEXT, [brand])
    expect(h.row(TAB).matchesNow).toEqual([
      { id: brand.id, pattern: 'acme widgets', label: 'Brand' }
    ])
    expect(h.reads(OTHER)).toBe(0)
    // The list is the panel's alone: the check stores no Persisted Match.
    expect(getDb().prepare('SELECT COUNT(*) AS n FROM selector_matches').get()).toEqual({ n: 0 })
  })

  it('reads no Selector of an archived Case', async () => {
    const archived = createCase({ name: 'Archived' })
    createSelector({ caseId: archived.id, pattern: 'acme widgets' })
    updateCase({ id: archived.id, archived: true })
    const h = harness({ caseId: () => archived.id, defaults: true })
    h.open(TAB)
    h.commit(TAB, 'https://a.test/order')
    await flush()
    expect(h.reads(TAB)).toBe(0)
    expect(h.matchSelectors).not.toHaveBeenCalled()
    expect(h.row(TAB).matchesNow).toEqual([])
  })
})
