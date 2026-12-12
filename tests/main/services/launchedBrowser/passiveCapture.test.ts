import { afterEach, describe, expect, it, vi } from 'vitest'
import { readdirSync, readFileSync, statSync } from 'fs'
import { join, relative, sep } from 'path'
import { runInNewContext } from 'vm'
import type { PassiveCaptureRule, Selector } from '@shared/types'
import type { LocalAddressKind } from '@shared/localAddress'
import { CaptureSourceSchema } from '@shared/schemas'
import type {
  AdmissionOutcome,
  AdmissionRefusal,
  LaunchedAdmissionRequest,
  PassiveAdmissionRequest
} from '@main/services/captureLifecycle'
import type { SafeRegexOutcome } from '@main/services/safeRegex'
import type { SelectorCheckOutcome } from '@main/services/extraction/processClient'
import type { CdpClient, CdpSession } from '@main/services/launchedBrowser/cdpClient'
import { createLaunchedCaptures } from '@main/services/launchedBrowser/captures'
import {
  CaptureAbandoned,
  PageNotRecorded,
  TabNotInFront,
  type TabCaptureArtifacts,
  type TabCaptureInput
} from '@main/services/launchedBrowser/captureTab'
import {
  localAddressSkipReason,
  PASSIVE_SKIP_REASONS,
  type PassiveCaptureSink
} from '@main/services/launchedBrowser/passiveCapture'

// Passive capture (#600) through the engine that runs it: recorded tabs on fake page sessions, the
// Capture sequence and the Capture Lifecycle stood in for by functions the test scripts, and, under
// `selector-match`, the real live Selector check with the extraction process stood in for.

const TAB = 'TAB-1'
const OTHER = 'TAB-2'
const THIRD = 'TAB-3'
const TEXT = 'Acme Widgets order ACME-4471 shipped'
const NO_WAIT = { networkIdleMs: 0, networkIdleMaxMs: 0, loadMaxMs: 0, retryMs: 0 }
const IDENTITY = {
  product: 'Chrome',
  version: '149.0.7827.55',
  family: 'chrome-for-testing' as const,
  userAgent: 'Mozilla/5.0 passive'
}
const BRAND: Selector = {
  id: 'brand',
  caseId: 'case-1',
  pattern: 'acme widgets',
  isRegex: false,
  enabled: true,
  createdAt: '2026-12-11T00:00:00.000Z'
}
const STORED: AdmissionOutcome = {
  ok: true,
  capture: { id: 'capture-1', exhibitNumber: 1 } as never,
  contentHash: 'h',
  screenshotStatus: 'saved'
}

function artifacts(url: string, extra: Partial<TabCaptureArtifacts> = {}): TabCaptureArtifacts {
  return {
    capturedAt: '2026-12-11T12:00:00.000Z',
    url,
    committedUrl: url,
    title: 'Page',
    httpStatus: 200,
    mhtml: Buffer.from('mhtml'),
    screenshot: Buffer.from('png'),
    text: TEXT,
    inventory: {
      mhtml: { present: true, pinnedImages: 0, pinnedImagesNotLoaded: 0 },
      transactionRecord: {
        present: true,
        exchanges: 1,
        cached: 0,
        cancelled: 0,
        failed: 0,
        inFlight: 0,
        finishedWithoutResponse: 0,
        bodiesOmitted: 0,
        incompleteRequestBodies: 0,
        webSockets: 0,
        recordedTargets: 1,
        unrecordedTargets: 0,
        replacedHeaders: [],
        budget: { totalBytes: 50_000_000, resourceBytes: 10_000_000 },
        servedByServiceWorker: 0,
        requestBodiesWithheld: 0,
        httpCacheDisabled: true
      },
      screenshot: {
        present: true,
        scaled: false,
        truncated: false,
        trimmed: false,
        contentWidth: 1,
        contentHeight: 1,
        width: 1,
        height: 1
      },
      pdf: { present: false, reason: 'not-taken-passive' }
    },
    transactionRecord: Buffer.from('warc.gz'),
    boundTlsAbsent: 'not-reported',
    errors: [],
    ...extra
  }
}

interface FakePage {
  href: string
}

type Fake = CdpSession & {
  emit: (method: string, params: unknown) => void
  sent: string[]
  page: FakePage
}

interface PageHooks {
  // The page's text once it has loaded, or null while it loads.
  read: (tabId: string) => string | null
  // Runs as the isolated world is made; a throw fails the command.
  world?: (tabId: string) => void
}

// A page session whose reads run their own expression against the page as it stands.
function fakeSession(tabId: string, hooks: PageHooks): Fake {
  const handlers = new Map<string, Set<(params: unknown) => void>>()
  const sent: string[] = []
  const page: FakePage = { href: 'about:blank' }
  const evaluate = (expression: string): unknown => {
    const text = hooks.read(tabId)
    const document = {
      readyState: text === null ? 'loading' : 'complete',
      body: { innerText: text }
    }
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
        return { result: { type: 'string', value: evaluate(params?.expression ?? '') } }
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
        page.href = (params as { frame: { url: string } }).frame.url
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

interface Pending {
  input: TabCaptureInput
  finish: () => void
  fail: (error: unknown) => void
}

interface Options extends Partial<PageHooks> {
  rule?: PassiveCaptureRule
  // The Capture sequence, given the address the tab shows.
  capture?: (input: TabCaptureInput, url: string) => Promise<TabCaptureArtifacts>
  // Each Capture waits for the test to finish or fail it.
  hold?: boolean
  // A held Capture reaches its cut when the test finishes it, not as it starts.
  cutOnFinish?: boolean
  screen?: PassiveCaptureSink['screenPassive']
  admit?: (request: PassiveAdmissionRequest) => Promise<AdmissionOutcome>
  // The production classifier when absent.
  addressKind?: (url: string) => LocalAddressKind | null
  timings?: Partial<typeof NO_WAIT>
  // The live check's answer for the Active Case's Selectors.
  match?: (selectors: Selector[]) => SelectorCheckOutcome
  selectors?: Selector[]
  // Whether the live Selector check runs, which by default it does under `selector-match` only.
  check?: boolean
}

function harness(options: Options = {}) {
  const state: { caseId: string | null } = { caseId: 'case-1' }
  const warn = vi.fn((_source: string, code: string) => code)
  const pending: Pending[] = []
  const sessions = new Map<string, Fake>()
  const sessionOf = (tabId: string): Fake => {
    const session = sessions.get(tabId)
    if (!session) throw new Error(`no tab ${tabId}`)
    return session
  }
  const capture = vi.fn(async (input: TabCaptureInput): Promise<TabCaptureArtifacts> => {
    const { page } = sessionOf(input.tabId)
    if (options.capture) return options.capture(input, page.href)
    // The cut, which hands the page's address there to the scheduler as the sequence does.
    const cut = (): TabCaptureArtifacts => {
      input.atCut?.(page.href)
      return artifacts(page.href)
    }
    if (!options.hold) return cut()
    const taken = options.cutOnFinish ? undefined : cut()
    return new Promise((resolve, reject) => {
      const finish = (): void => {
        try {
          resolve(taken ?? cut())
        } catch (error) {
          reject(error)
        }
      }
      pending.push({ input, finish, fail: reject })
    })
  })
  const sink = {
    screenPassive: vi.fn<PassiveCaptureSink['screenPassive']>(options.screen ?? (() => null)),
    admit: vi.fn<PassiveCaptureSink['admit']>(options.admit ?? (async () => STORED)),
    skippedPassive: vi.fn<PassiveCaptureSink['skippedPassive']>(),
    failedPassive: vi.fn<PassiveCaptureSink['failedPassive']>()
  }
  const clicked = {
    screenLaunched: vi.fn((): AdmissionRefusal | null => null),
    admit: vi.fn<(request: LaunchedAdmissionRequest) => Promise<AdmissionOutcome>>(
      async () => STORED
    ),
    abandonedLaunched: vi.fn()
  }
  const matchSelectors = vi.fn(
    async (_text: string, selectors: Selector[]): Promise<SelectorCheckOutcome> =>
      options.match?.(selectors) ?? {
        ok: true,
        outcomes: selectors.map((): SafeRegexOutcome => 'match'),
        durationMs: 1
      }
  )
  const timings = { ...NO_WAIT, ...options.timings }
  const hooks: PageHooks = { read: options.read ?? (() => TEXT), world: options.world }
  const rule = options.rule ?? 'every-page'
  const captures = createLaunchedCaptures({
    sink: clicked,
    activeCaseId: () => state.caseId,
    birdbrainVersion: 'test',
    citationOf: () => '',
    onChange: () => {},
    log: { warn },
    capture,
    ...(!(options.check ?? rule === 'selector-match')
      ? {}
      : {
          selectorCheck: {
            caseId: () => state.caseId,
            client: { matchSelectors },
            readSelectors: () => options.selectors ?? [BRAND],
            exclusion: () => ({ kind: 'no-match' as const }),
            timings
          }
        }),
    passive: {
      rule,
      sink,
      caseId: () => state.caseId,
      timings,
      ...(options.addressKind ? { addressKind: options.addressKind } : {})
    }
  })
  const handlers = new Map<string, (params: unknown) => void>()
  const client = {
    on: (event: string, handler: (params: unknown) => void) => {
      handlers.set(event, handler)
      return () => handlers.delete(event)
    }
  }
  captures.attach(client as unknown as CdpClient, IDENTITY, {} as never, 'pipe')
  captures.setEgress({ kind: 'direct' })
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
  // The pages each admission named, in order.
  const admitted = (): string[] => sink.admit.mock.calls.map(([request]) => request.url)
  const skipped = (): Array<[string, string]> => sink.skippedPassive.mock.calls
  return {
    state,
    captures,
    capture,
    pending,
    sink,
    clicked,
    warn,
    matchSelectors,
    open,
    sessionOf,
    admitted,
    skipped,
    commit: (tabId: string, url: string) => commitOn(sessionOf(tabId), tabId, url),
    // A same-document move the session reports.
    move: (tabId: string, url: string) =>
      sessionOf(tabId).emit('Page.navigatedWithinDocument', { frameId: tabId, url }),
    browserEvent: (event: string, params: unknown) => handlers.get(event)?.(params)
  }
}

afterEach(() => {
  vi.restoreAllMocks()
})

describe('passive capture of every page', () => {
  it('takes a page once it has loaded, with no PDF or Scroll-to-load, through the passive route', async () => {
    const h = harness()
    const session = h.open(TAB)
    h.commit(TAB, 'https://a.test/page')
    await vi.waitFor(() => expect(h.sink.admit).toHaveBeenCalledTimes(1))
    expect(h.sink.screenPassive).toHaveBeenCalledWith(
      'case-1',
      'https://a.test/page',
      'https://a.test/page'
    )
    expect(h.capture).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ tabId: TAB, scrollToLoad: false, passive: true })
    )
    const [request] = h.sink.admit.mock.calls[0]
    expect(request).toMatchObject({
      route: 'launched-passive',
      passiveRule: 'every-page',
      caseId: 'case-1',
      url: 'https://a.test/page',
      committedUrl: 'https://a.test/page',
      userAgent: IDENTITY.userAgent,
      browser: {
        product: 'Chrome',
        version: '149.0.7827.55',
        family: 'chrome-for-testing',
        connection: 'pipe'
      },
      transactionRecord: Buffer.from('warc.gz')
    })
    expect(request).not.toHaveProperty('scrollToLoad')
    expect(request).not.toHaveProperty('pdf')
    expect(request).not.toHaveProperty('egress')
    // Nothing went through the clicked route, and nothing brought the tab to the front: past the
    // recording's body fetches, the readiness read is the page's only commands.
    expect(h.clicked.admit).not.toHaveBeenCalled()
    expect(session.sent.filter((method) => !method.startsWith('Network.'))).toEqual([
      'Page.createIsolatedWorld',
      'Runtime.evaluate'
    ])
    expect(h.skipped()).toEqual([])
    expect(h.warn).not.toHaveBeenCalled()
  })

  it('takes a reload or a revisit again, since each is a navigation of its own', async () => {
    const h = harness()
    h.open(TAB)
    h.commit(TAB, 'https://a.test/page')
    await vi.waitFor(() => expect(h.admitted()).toHaveLength(1))
    h.commit(TAB, 'https://a.test/page')
    await vi.waitFor(() => expect(h.admitted()).toHaveLength(2))
    h.commit(TAB, 'https://a.test/other')
    h.commit(TAB, 'https://a.test/page')
    await vi.waitFor(() => expect(h.admitted()).toHaveLength(3))
    expect(h.admitted()).toEqual([
      'https://a.test/page',
      'https://a.test/page',
      'https://a.test/page'
    ])
    expect(h.skipped()).toEqual([['https://a.test/other', PASSIVE_SKIP_REASONS.left]])
  })

  it('waits for a page still loading, and skips one that has not loaded by its bound', async () => {
    let loaded = false
    const h = harness({ read: () => (loaded ? TEXT : null), timings: { loadMaxMs: 60_000 } })
    h.open(TAB)
    h.commit(TAB, 'https://a.test/slow')
    await flush()
    expect(h.capture).not.toHaveBeenCalled()
    loaded = true
    await vi.waitFor(() => expect(h.admitted()).toEqual(['https://a.test/slow']))

    const late = harness({ read: () => null })
    late.open(TAB)
    late.commit(TAB, 'https://a.test/never')
    await vi.waitFor(() =>
      expect(late.skipped()).toEqual([['https://a.test/never', PASSIVE_SKIP_REASONS.notLoaded]])
    )
    expect(late.capture).not.toHaveBeenCalled()
  })

  it('reports a route change inside the page as not captured', async () => {
    const h = harness()
    h.open(TAB)
    // Before any document commits, a move has no page to belong to.
    h.move(TAB, 'https://a.test/#early')
    h.commit(TAB, 'https://a.test/app')
    await vi.waitFor(() => expect(h.admitted()).toHaveLength(1))
    h.move(TAB, 'https://a.test/app#inbox')
    expect(h.skipped()).toEqual([['https://a.test/app#inbox', PASSIVE_SKIP_REASONS.sameDocument]])
    await flush()
    expect(h.capture).toHaveBeenCalledTimes(1)
  })

  it("skips a page on the Operator's own machine or network before anything is collected", async () => {
    const h = harness()
    const session = h.open(TAB)
    h.commit(TAB, 'http://127.0.0.1:8080/admin')
    h.open(OTHER)
    h.commit(OTHER, 'http://192.168.1.10/')
    await flush()
    expect(h.skipped()).toEqual([
      ['http://127.0.0.1:8080/admin', 'Points at a loopback address'],
      ['http://192.168.1.10/', 'Points at a private address']
    ])
    expect(localAddressSkipReason('private-name')).toBe('Points at a private network')
    expect(h.sink.screenPassive).not.toHaveBeenCalled()
    expect(h.capture).not.toHaveBeenCalled()
    expect(session.sent.filter((method) => !method.startsWith('Network.'))).toEqual([])
  })

  it('takes a loopback page when the address classifier the seam gives passes it', async () => {
    const addressKind = vi.fn(() => null)
    const h = harness({ addressKind })
    h.open(TAB)
    h.commit(TAB, 'http://127.0.0.1:8080/fixture')
    await vi.waitFor(() => expect(h.admitted()).toEqual(['http://127.0.0.1:8080/fixture']))
    expect(addressKind).toHaveBeenCalledWith('http://127.0.0.1:8080/fixture')
  })

  it('waits for the network to go quiet before taking a page', async () => {
    const h = harness({ timings: { networkIdleMaxMs: 60_000 } })
    const session = h.open(TAB)
    h.commit(TAB, 'https://a.test/busy')
    session.emit('Network.requestWillBeSent', {
      requestId: 'POLL',
      loaderId: 'POLL',
      frameId: TAB,
      type: 'XHR',
      wallTime: 1,
      request: { url: 'https://a.test/poll', method: 'GET', headers: {} }
    })
    await flush()
    expect(h.capture).not.toHaveBeenCalled()
    session.emit('Network.loadingFinished', { requestId: 'POLL' })
    await vi.waitFor(() => expect(h.admitted()).toEqual(['https://a.test/busy']))
  })

  it("leaves a page the Case excludes to admission's screen, which reports it", async () => {
    const refusal: AdmissionRefusal = { kind: 'excluded', pattern: 'a.test/private' }
    const h = harness({ screen: (_caseId, url) => (url.includes('/private') ? refusal : null) })
    const session = h.open(TAB)
    h.commit(TAB, 'https://a.test/private')
    await flush()
    expect(h.sink.screenPassive).toHaveBeenCalledTimes(1)
    expect(h.capture).not.toHaveBeenCalled()
    expect(h.skipped()).toEqual([])
    expect(session.sent.filter((method) => !method.startsWith('Network.'))).toEqual([])
  })

  it('takes nothing without an Active Case, in a private window, or on a page that is not http', async () => {
    const h = harness()
    h.state.caseId = null
    h.open(TAB)
    h.commit(TAB, 'https://a.test/no-case')
    h.state.caseId = 'case-1'
    h.open(OTHER, 'private-context')
    h.commit(OTHER, 'https://a.test/private-window')
    h.open(THIRD)
    h.commit(THIRD, 'chrome://settings/')
    h.move(THIRD, 'chrome://settings/#moved')
    await flush()
    expect(h.sink.screenPassive).not.toHaveBeenCalled()
    expect(h.capture).not.toHaveBeenCalled()
    expect(h.skipped()).toEqual([])
  })
})

describe('passive capture of the pages a Selector matches', () => {
  it('takes a page the live check found an enabled Selector in', async () => {
    const h = harness({ rule: 'selector-match' })
    h.open(TAB)
    h.commit(TAB, 'https://a.test/acme')
    await vi.waitFor(() => expect(h.admitted()).toEqual(['https://a.test/acme']))
    expect(h.matchSelectors).toHaveBeenCalledExactlyOnceWith(TEXT, [BRAND])
    expect(h.sink.admit.mock.calls[0][0]).toMatchObject({ passiveRule: 'selector-match' })
    // The entry records the rule and no Selector.
    expect(JSON.stringify(h.sink.admit.mock.calls[0][0])).not.toContain('acme widgets')
  })

  it('takes a page any Selector matched, whatever another timed out', async () => {
    const h = harness({
      rule: 'selector-match',
      selectors: [BRAND, { ...BRAND, id: 'slow', pattern: '(a+)+b', isRegex: true }],
      match: () => ({ ok: true, outcomes: ['timeout', 'match'], durationMs: 1 })
    })
    h.open(TAB)
    h.commit(TAB, 'https://a.test/acme')
    await vi.waitFor(() => expect(h.admitted()).toEqual(['https://a.test/acme']))
  })

  it.each<[string, Partial<Options>, string]>([
    [
      'no Selector matched',
      { match: () => ({ ok: true, outcomes: ['no-match'], durationMs: 1 }) },
      PASSIVE_SKIP_REASONS.noMatch
    ],
    ['the Case has no enabled Selector', { selectors: [] }, PASSIVE_SKIP_REASONS.noMatch],
    [
      'a Selector check timed out and none matched',
      { match: () => ({ ok: true, outcomes: ['no-match', 'timeout'], durationMs: 1 }) },
      PASSIVE_SKIP_REASONS.checkTimedOut
    ],
    [
      'the check failed',
      { match: () => ({ ok: false, error: new Error('worker gone'), durationMs: 1 }) },
      PASSIVE_SKIP_REASONS.checkUnsettled
    ],
    [
      'the page never loaded for the check',
      { read: () => null },
      PASSIVE_SKIP_REASONS.checkUnsettled
    ]
  ])('skips a page when %s', async (_name, extra, reason) => {
    const selectors = extra.selectors ?? [BRAND, { ...BRAND, id: 'slow' }]
    const h = harness({ rule: 'selector-match', ...extra, selectors })
    h.open(TAB)
    h.commit(TAB, 'https://a.test/page')
    await vi.waitFor(() => expect(h.skipped()).toEqual([['https://a.test/page', reason]]))
    expect(h.capture).not.toHaveBeenCalled()
  })

  it('skips a page whose Active Case changed while the live check read it', async () => {
    let answer: (outcome: SelectorCheckOutcome) => void = () => {}
    const h = harness({ rule: 'selector-match' })
    h.matchSelectors.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          answer = resolve
        })
    )
    h.open(TAB)
    h.commit(TAB, 'https://a.test/page')
    await vi.waitFor(() => expect(h.matchSelectors).toHaveBeenCalledTimes(1))
    h.state.caseId = 'case-2'
    answer({ ok: true, outcomes: ['match'], durationMs: 1 })
    await vi.waitFor(() =>
      expect(h.skipped()).toEqual([['https://a.test/page', PASSIVE_SKIP_REASONS.checkUnsettled]])
    )
    expect(h.capture).not.toHaveBeenCalled()
  })

  it('takes no page unclicked without the live check', async () => {
    const h = harness({ rule: 'selector-match', check: false })
    h.open(TAB)
    h.commit(TAB, 'https://a.test/acme')
    h.move(TAB, 'https://a.test/acme#more')
    await flush()
    expect(h.sink.screenPassive).not.toHaveBeenCalled()
    expect(h.capture).not.toHaveBeenCalled()
    expect(h.skipped()).toEqual([])
    await expect(h.captures.stopPassive()).resolves.toBeUndefined()
  })
})

describe('one Capture at a time', () => {
  it('takes pages in the order they are ready, and refuses a click while one is taken', async () => {
    const h = harness({ hold: true })
    h.open(TAB)
    h.open(OTHER)
    h.commit(TAB, 'https://a.test/first')
    await vi.waitFor(() => expect(h.pending).toHaveLength(1))
    h.commit(OTHER, 'https://a.test/second')
    await flush()
    expect(h.pending).toHaveLength(1)
    await expect(h.captures.capture(OTHER, { scrollToLoad: false })).resolves.toEqual({
      state: 'refused',
      targetId: OTHER,
      message: 'A Capture is already running. Wait for it to finish.'
    })
    h.pending[0].finish()
    await vi.waitFor(() => expect(h.pending).toHaveLength(2))
    expect(h.pending[1].input.tabId).toBe(OTHER)
    h.pending[1].finish()
    await vi.waitFor(() =>
      expect(h.admitted()).toEqual(['https://a.test/first', 'https://a.test/second'])
    )
  })

  it('waits for a clicked Capture to finish before taking a page', async () => {
    const h = harness({
      hold: true,
      screen: (_caseId, url) =>
        url.includes('/clicked') ? { kind: 'excluded', pattern: '/clicked' } : null
    })
    h.open(TAB)
    h.open(OTHER)
    h.commit(TAB, 'https://a.test/clicked')
    await flush()
    const clicked = h.captures.capture(TAB, { scrollToLoad: true })
    await vi.waitFor(() => expect(h.pending).toHaveLength(1))
    h.commit(OTHER, 'https://a.test/passive')
    await flush()
    expect(h.pending).toHaveLength(1)
    h.pending[0].finish()
    await expect(clicked).resolves.toMatchObject({ state: 'captured' })
    await vi.waitFor(() => expect(h.pending).toHaveLength(2))
    expect(h.pending[1].input).toMatchObject({ tabId: OTHER, passive: true })
    h.pending[1].finish()
    await vi.waitFor(() => expect(h.admitted()).toEqual(['https://a.test/passive']))
    expect(h.clicked.admit).toHaveBeenCalledTimes(1)
  })

  it('keeps one page waiting per tab, and skips a page the tab left before its turn', async () => {
    const h = harness({ hold: true })
    h.open(TAB)
    h.open(OTHER)
    h.commit(TAB, 'https://a.test/first')
    await vi.waitFor(() => expect(h.pending).toHaveLength(1))
    h.commit(OTHER, 'https://a.test/one')
    await flush()
    h.commit(OTHER, 'https://a.test/two')
    await flush()
    expect(h.skipped()).toEqual([['https://a.test/one', PASSIVE_SKIP_REASONS.left]])
    h.pending[0].finish()
    await vi.waitFor(() => expect(h.pending).toHaveLength(2))
    h.pending[1].finish()
    await vi.waitFor(() =>
      expect(h.admitted()).toEqual(['https://a.test/first', 'https://a.test/two'])
    )
  })

  it('finishes the page being taken when its tab moves on', async () => {
    const h = harness({ hold: true })
    h.open(TAB)
    h.commit(TAB, 'https://a.test/first')
    await vi.waitFor(() => expect(h.pending).toHaveLength(1))
    h.commit(TAB, 'https://a.test/second')
    await flush()
    expect(h.skipped()).toEqual([])
    h.pending[0].finish()
    await vi.waitFor(() => expect(h.pending).toHaveLength(2))
    h.pending[1].finish()
    await vi.waitFor(() => expect(h.admitted()).toHaveLength(2))
  })

  it('skips a waiting page whose tab closed', async () => {
    const h = harness({ hold: true })
    h.open(TAB)
    h.open(OTHER)
    h.commit(TAB, 'https://a.test/first')
    await vi.waitFor(() => expect(h.pending).toHaveLength(1))
    h.commit(OTHER, 'https://a.test/closing')
    await flush()
    h.browserEvent('Target.targetDestroyed', { targetId: OTHER })
    expect(h.skipped()).toEqual([['https://a.test/closing', PASSIVE_SKIP_REASONS.left]])
    h.pending[0].finish()
    await vi.waitFor(() => expect(h.admitted()).toEqual(['https://a.test/first']))
    await flush()
    expect(h.capture).toHaveBeenCalledTimes(1)
  })

  it('skips a waiting page whose Active Case changed before its turn, and files the one taken under its own', async () => {
    const h = harness({ hold: true })
    h.open(TAB)
    h.open(OTHER)
    h.commit(TAB, 'https://a.test/first')
    await vi.waitFor(() => expect(h.pending).toHaveLength(1))
    h.commit(OTHER, 'https://a.test/second')
    await flush()
    h.state.caseId = 'case-2'
    h.pending[0].finish()
    await vi.waitFor(() =>
      expect(h.skipped()).toEqual([['https://a.test/second', PASSIVE_SKIP_REASONS.sessionEnded]])
    )
    expect(h.sink.admit.mock.calls.map(([request]) => request.caseId)).toEqual(['case-1'])
    expect(h.capture).toHaveBeenCalledTimes(1)
  })

  it('takes one of several waiting pages at a time', async () => {
    const h = harness({ hold: true })
    for (const tab of [TAB, OTHER, THIRD]) h.open(tab)
    h.commit(TAB, 'https://a.test/first')
    await vi.waitFor(() => expect(h.pending).toHaveLength(1))
    h.commit(OTHER, 'https://a.test/second')
    h.commit(THIRD, 'https://a.test/third')
    await flush()
    for (const taken of [1, 2]) {
      h.pending[taken - 1].finish()
      await vi.waitFor(() => expect(h.pending).toHaveLength(taken + 1))
      await flush()
      expect(h.pending).toHaveLength(taken + 1)
    }
    h.pending[2].finish()
    await vi.waitFor(() =>
      expect(h.admitted()).toEqual([
        'https://a.test/first',
        'https://a.test/second',
        'https://a.test/third'
      ])
    )
  })

  it('lets no click take the slot between a Capture ending and a waiting page taking it', async () => {
    const h = harness({
      hold: true,
      screen: (_caseId, url) =>
        url.includes('/clicked') ? { kind: 'excluded', pattern: '/clicked' } : null
    })
    for (const tab of [TAB, OTHER, THIRD]) h.open(tab)
    h.commit(TAB, 'https://a.test/clicked-1')
    h.commit(THIRD, 'https://a.test/clicked-3')
    await flush()
    const first = h.captures.capture(TAB, { scrollToLoad: false })
    await vi.waitFor(() => expect(h.pending).toHaveLength(1))
    h.commit(OTHER, 'https://a.test/passive')
    await flush()
    // A click that lands in the same turn as the first Capture ends.
    let second: unknown
    void first
      .then(() => h.captures.capture(THIRD, { scrollToLoad: false }))
      .then((progress) => {
        second = progress
      })
    h.pending[0].finish()
    await vi.waitFor(() =>
      expect(second).toEqual({
        state: 'refused',
        targetId: THIRD,
        message: 'A Capture is already running. Wait for it to finish.'
      })
    )
    await vi.waitFor(() => expect(h.pending).toHaveLength(2))
    expect(h.pending[1].input).toMatchObject({ tabId: OTHER, passive: true })
    h.pending[1].finish()
    await vi.waitFor(() => expect(h.admitted()).toEqual(['https://a.test/passive']))
    expect(h.capture).toHaveBeenCalledTimes(2)
  })
})

describe('a route change inside the page', () => {
  it.each<PassiveCaptureRule>(['every-page', 'selector-match'])(
    'skips a page waiting its turn that a route change moved, under %s, and reports both addresses',
    async (rule) => {
      const h = harness({ rule, hold: true })
      h.open(TAB)
      h.open(OTHER)
      h.commit(TAB, 'https://a.test/first')
      await vi.waitFor(() => expect(h.pending).toHaveLength(1))
      h.commit(OTHER, 'https://a.test/app')
      // Under `selector-match` the live check has read the page and matched it.
      if (rule === 'selector-match') {
        await vi.waitFor(() => expect(h.matchSelectors).toHaveBeenCalledTimes(2))
      }
      await flush()
      h.move(OTHER, 'https://a.test/app/inbox')
      expect(h.skipped()).toEqual([
        ['https://a.test/app', PASSIVE_SKIP_REASONS.moved],
        ['https://a.test/app/inbox', PASSIVE_SKIP_REASONS.sameDocument]
      ])
      h.pending[0].finish()
      await vi.waitFor(() => expect(h.admitted()).toEqual(['https://a.test/first']))
      await flush()
      expect(h.capture).toHaveBeenCalledTimes(1)
    }
  )

  it('skips the page being taken when a route change moved it before its cut', async () => {
    const h = harness({ hold: true, cutOnFinish: true })
    h.open(TAB)
    h.commit(TAB, 'https://a.test/app')
    await vi.waitFor(() => expect(h.pending).toHaveLength(1))
    h.move(TAB, 'https://a.test/app?view=inbox')
    h.pending[0].finish()
    await vi.waitFor(() =>
      expect(h.skipped()).toEqual([
        ['https://a.test/app?view=inbox', PASSIVE_SKIP_REASONS.sameDocument],
        ['https://a.test/app', PASSIVE_SKIP_REASONS.moved]
      ])
    )
    expect(h.sink.admit).not.toHaveBeenCalled()
    expect(h.sink.failedPassive).not.toHaveBeenCalled()
    expect(h.warn).not.toHaveBeenCalled()
  })

  it('takes the page being taken when the route change came after its cut', async () => {
    const h = harness({ hold: true })
    h.open(TAB)
    h.commit(TAB, 'https://a.test/app')
    await vi.waitFor(() => expect(h.pending).toHaveLength(1))
    h.move(TAB, 'https://a.test/app?view=inbox')
    h.pending[0].finish()
    await vi.waitFor(() => expect(h.admitted()).toEqual(['https://a.test/app']))
    expect(h.skipped()).toEqual([
      ['https://a.test/app?view=inbox', PASSIVE_SKIP_REASONS.sameDocument]
    ])
  })

  it('reports nothing for a navigation to the address a Capture of the page names', async () => {
    // A history update that keeps a waiting page's address leaves the page waiting.
    const h = harness({ hold: true, cutOnFinish: true })
    h.open(TAB)
    h.open(OTHER)
    h.commit(TAB, 'https://a.test/first')
    await vi.waitFor(() => expect(h.pending).toHaveLength(1))
    h.commit(OTHER, 'https://a.test/app')
    await flush()
    h.move(OTHER, 'https://a.test/app')
    h.pending[0].finish()
    await vi.waitFor(() => expect(h.pending).toHaveLength(2))
    // The page being taken moves away and back before its cut, so the cut finds it in place.
    h.move(OTHER, 'https://a.test/app#compose')
    h.move(OTHER, 'https://a.test/app')
    h.pending[1].finish()
    await vi.waitFor(() =>
      expect(h.admitted()).toEqual(['https://a.test/first', 'https://a.test/app'])
    )
    expect(h.skipped()).toEqual([['https://a.test/app#compose', PASSIVE_SKIP_REASONS.sameDocument]])
  })
})

describe('stopping passive capture', () => {
  it('drops every waiting page at once, and settles once the page taken past its cut is admitted', async () => {
    const h = harness({
      hold: true,
      read: (tabId) => (tabId === THIRD ? null : TEXT),
      timings: { loadMaxMs: 60_000 }
    })
    for (const tab of [TAB, OTHER, THIRD]) h.open(tab)
    h.commit(TAB, 'https://a.test/taking')
    await vi.waitFor(() => expect(h.pending).toHaveLength(1))
    h.commit(OTHER, 'https://a.test/waiting')
    h.commit(THIRD, 'https://a.test/loading')
    await flush()
    let stopped = false
    const stopping = h.captures.stopPassive().then(() => {
      stopped = true
    })
    expect(h.skipped()).toEqual([
      ['https://a.test/waiting', PASSIVE_SKIP_REASONS.sessionEnded],
      ['https://a.test/loading', PASSIVE_SKIP_REASONS.sessionEnded]
    ])
    await flush()
    expect(stopped).toBe(false)
    h.pending[0].finish()
    await stopping
    expect(h.admitted()).toEqual(['https://a.test/taking'])

    // Nothing is taken or reported afterwards.
    h.commit(OTHER, 'https://a.test/after')
    h.move(OTHER, 'https://a.test/after#moved')
    h.browserEvent('Target.targetDestroyed', { targetId: OTHER })
    await flush()
    expect(h.capture).toHaveBeenCalledTimes(1)
    expect(h.skipped()).toHaveLength(2)
    await expect(h.captures.stopPassive()).resolves.toBeUndefined()
  })

  it('drops the page being taken at its cut when the session stopped before it, under the reason it stopped for', async () => {
    const h = harness({ hold: true, cutOnFinish: true })
    h.open(TAB)
    h.open(OTHER)
    h.commit(TAB, 'https://a.test/taking')
    await vi.waitFor(() => expect(h.pending).toHaveLength(1))
    h.commit(OTHER, 'https://a.test/waiting')
    await flush()
    let stopped = false
    const stopping = h.captures.stopPassive().then(() => {
      stopped = true
    })
    expect(h.skipped()).toEqual([['https://a.test/waiting', PASSIVE_SKIP_REASONS.sessionEnded]])
    await flush()
    expect(stopped).toBe(false)
    h.pending[0].finish()
    await stopping
    expect(h.skipped()).toEqual([
      ['https://a.test/waiting', PASSIVE_SKIP_REASONS.sessionEnded],
      ['https://a.test/taking', PASSIVE_SKIP_REASONS.sessionEnded]
    ])
    expect(h.sink.admit).not.toHaveBeenCalled()
    expect(h.sink.failedPassive).not.toHaveBeenCalled()

    const closing = harness({ hold: true, cutOnFinish: true })
    closing.open(TAB)
    closing.commit(TAB, 'https://a.test/taking')
    await vi.waitFor(() => expect(closing.pending).toHaveLength(1))
    closing.captures.dispose()
    closing.pending[0].finish()
    await vi.waitFor(() =>
      expect(closing.skipped()).toEqual([
        ['https://a.test/taking', PASSIVE_SKIP_REASONS.browserClosed]
      ])
    )
    expect(closing.sink.admit).not.toHaveBeenCalled()
  })

  it('ends the wait for a live check that has not answered', async () => {
    const h = harness({ rule: 'selector-match' })
    h.matchSelectors.mockImplementationOnce(() => new Promise(() => {}))
    h.open(TAB)
    h.commit(TAB, 'https://a.test/page')
    await vi.waitFor(() => expect(h.matchSelectors).toHaveBeenCalledTimes(1))
    await h.captures.stopPassive()
    await flush()
    expect(h.skipped()).toEqual([['https://a.test/page', PASSIVE_SKIP_REASONS.sessionEnded]])
    expect(h.capture).not.toHaveBeenCalled()
  })

  it('drops a waiting page as closed with the browser, unless the session already dropped it', async () => {
    const h = harness({ read: () => null, timings: { loadMaxMs: 60_000 } })
    h.open(TAB)
    h.commit(TAB, 'https://a.test/loading')
    await flush()
    h.captures.dispose()
    expect(h.skipped()).toEqual([['https://a.test/loading', PASSIVE_SKIP_REASONS.browserClosed]])

    const stopped = harness({ read: () => null, timings: { loadMaxMs: 60_000 } })
    stopped.open(TAB)
    stopped.commit(TAB, 'https://a.test/loading')
    await flush()
    await stopped.captures.stopPassive()
    stopped.captures.dispose()
    expect(stopped.skipped()).toEqual([
      ['https://a.test/loading', PASSIVE_SKIP_REASONS.sessionEnded]
    ])
  })
})

describe('a passive Capture that cannot be taken', () => {
  it.each<[string, unknown, string]>([
    ['a tab behind another', new TabNotInFront(), PASSIVE_SKIP_REASONS.notInFront],
    ['a page the recording lacks', new PageNotRecorded(), PASSIVE_SKIP_REASONS.notRecorded]
  ])('skips %s with its reason, and logs nothing', async (_name, error, reason) => {
    const h = harness({ capture: async () => Promise.reject(error) })
    h.open(TAB)
    h.commit(TAB, 'https://a.test/page')
    await vi.waitFor(() => expect(h.skipped()).toEqual([['https://a.test/page', reason]]))
    expect(h.sink.failedPassive).not.toHaveBeenCalled()
    expect(h.warn).not.toHaveBeenCalled()
  })

  it('reports an abandoned Capture as failed, and logs nothing', async () => {
    const h = harness({ capture: async () => Promise.reject(new CaptureAbandoned()) })
    h.open(TAB)
    h.commit(TAB, 'https://a.test/page')
    await vi.waitFor(() =>
      expect(h.sink.failedPassive).toHaveBeenCalledExactlyOnceWith(
        'https://a.test/page',
        'The page changed while Birdbrain was capturing it, so the Capture was abandoned.'
      )
    )
    expect(h.warn).not.toHaveBeenCalled()
  })

  it('logs and reports a Capture sequence that failed, and takes the next page', async () => {
    const failure = new Error('Page.captureSnapshot did not answer')
    const h = harness({
      capture: async (_input, url) => {
        if (url.endsWith('/broken')) throw failure
        return artifacts(url)
      }
    })
    h.open(TAB)
    h.commit(TAB, 'https://a.test/broken')
    await vi.waitFor(() =>
      expect(h.sink.failedPassive).toHaveBeenCalledExactlyOnceWith(
        'https://a.test/broken',
        failure.message
      )
    )
    expect(h.warn).toHaveBeenCalledExactlyOnceWith(
      'launchedBrowser',
      'launchedBrowser.capture_failed',
      undefined,
      failure
    )
    h.commit(TAB, 'https://a.test/fine')
    await vi.waitFor(() => expect(h.admitted()).toEqual(['https://a.test/fine']))
  })

  it('reports a Capture with no Transaction Record as failed, and admits nothing', async () => {
    const writeError = new Error('disk full')
    const h = harness({
      capture: async (_input, url) =>
        artifacts(url, { transactionRecord: undefined, errors: [writeError] })
    })
    h.open(TAB)
    h.commit(TAB, 'https://a.test/page')
    await vi.waitFor(() =>
      expect(h.sink.failedPassive).toHaveBeenCalledExactlyOnceWith(
        'https://a.test/page',
        'The Transaction Record could not be written'
      )
    )
    expect(h.sink.admit).not.toHaveBeenCalled()
    expect(h.warn).toHaveBeenCalledExactlyOnceWith(
      'launchedBrowser',
      'launchedBrowser.capture_failed',
      undefined,
      writeError
    )
  })

  it('logs a part that failed on a Capture admission stored, and nothing for one it refused', async () => {
    const partError = new Error('screenshot trimmed')
    let refuse = false
    const h = harness({
      capture: async (_input, url) => artifacts(url, { errors: [partError] }),
      admit: async () => (refuse ? { ok: false, refusal: { kind: 'case_archived' } } : STORED)
    })
    h.open(TAB)
    h.commit(TAB, 'https://a.test/stored')
    await vi.waitFor(() => expect(h.warn).toHaveBeenCalledTimes(1))
    expect(h.warn).toHaveBeenCalledWith(
      'launchedBrowser',
      'launchedBrowser.capture_part_failed',
      undefined,
      partError
    )
    refuse = true
    h.commit(TAB, 'https://a.test/refused')
    await vi.waitFor(() => expect(h.admitted()).toHaveLength(2))
    await flush()
    expect(h.warn).toHaveBeenCalledTimes(1)
  })

  it('logs and reports a readiness read that failed on a page still open, and nothing for one it left', async () => {
    let worlds = 0
    const failure = new Error('No frame with given id found')
    const h = harness({
      world: (tabId) => {
        worlds++
        if (worlds === 1) throw failure
        if (worlds === 2) {
          // The tab moves on as the read of the page it held fails.
          commitOn(h.sessionOf(tabId), tabId, 'https://a.test/third')
          throw failure
        }
      }
    })
    h.open(TAB)
    h.commit(TAB, 'https://a.test/first')
    await vi.waitFor(() =>
      expect(h.sink.failedPassive).toHaveBeenCalledExactlyOnceWith(
        'https://a.test/first',
        failure.message
      )
    )
    expect(h.warn).toHaveBeenCalledExactlyOnceWith(
      'launchedBrowser',
      'launchedBrowser.capture_failed',
      undefined,
      failure
    )
    h.commit(TAB, 'https://a.test/second')
    await vi.waitFor(() => expect(h.admitted()).toEqual(['https://a.test/third']))
    expect(h.sink.failedPassive).toHaveBeenCalledTimes(1)
    expect(h.skipped()).toEqual([['https://a.test/second', PASSIVE_SKIP_REASONS.left]])
  })
})

describe('the everyday browser (#600, criterion 2)', () => {
  const SRC = join(__dirname, '..', '..', '..', '..', 'src')
  const sourceFiles = (dir: string): string[] =>
    readdirSync(dir).flatMap((entry) => {
      const full = join(dir, entry)
      if (statSync(full).isDirectory()) return sourceFiles(full)
      return /\.(ts|tsx)$/.test(full) ? [full] : []
    })
  const naming = (pattern: RegExp): string[] =>
    sourceFiles(SRC)
      .filter((file) => pattern.test(readFileSync(file, 'utf8')))
      .map((file) => relative(SRC, file).split(sep).join('/'))

  it('admits a launched-passive Capture only from the scheduler the launched browser runs', () => {
    // The lifecycle declares the passive route's request, the scheduler alone builds one, and the
    // launched browser's engine alone builds the scheduler.
    const lifecycle = 'main/services/captureLifecycle.ts'
    const scheduler = 'main/services/launchedBrowser/passiveCapture.ts'
    expect(naming(/route:\s*'launched-passive'/)).toEqual([lifecycle, scheduler])
    expect(naming(/\bPassiveAdmissionRequest\b/)).toEqual([lifecycle, scheduler])
    expect(naming(/createPassiveScheduler\(\{/)).toEqual([
      'main/services/launchedBrowser/captures.ts'
    ])
    // The extension's upload names its route from the wire source, which cannot be either
    // launched route.
    expect(CaptureSourceSchema.options).toEqual(['auto', 'manual', 'selector'])
    expect(CaptureSourceSchema.safeParse('launched-passive').success).toBe(false)
  })
})
