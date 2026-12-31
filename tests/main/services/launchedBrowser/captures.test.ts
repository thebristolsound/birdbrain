import { describe, expect, it, vi } from 'vitest'
import type { CdpClient, CdpSession } from '@main/services/launchedBrowser/cdpClient'
import type {
  TabCaptureArtifacts,
  TabCaptureInput
} from '@main/services/launchedBrowser/captureTab'
import { createLaunchedCaptures } from '@main/services/launchedBrowser/captures'
import {
  PASSIVE_SKIP_REASONS,
  type PassiveCaptureSink
} from '@main/services/launchedBrowser/passiveCapture'

// The engine's release of its recordings when the browser closes (`dispose`), on a fake session.

const TAB = 'TAB-1'

function fakeSession(): CdpSession & { emit: (method: string, params: unknown) => void } {
  const handlers = new Map<string, Set<(params: unknown) => void>>()
  const session = {
    sessionId: 'page-session',
    send: vi.fn(async () => ({ body: '', base64Encoded: false })),
    on: (event: string, handler: (params: unknown) => void) => {
      const set = handlers.get(event) ?? new Set()
      handlers.set(event, set)
      set.add(handler)
      return () => set.delete(handler)
    },
    emit: (method: string, params: unknown) => {
      for (const handler of handlers.get(method) ?? []) handler(params)
    }
  }
  return session as unknown as CdpSession & { emit: (method: string, params: unknown) => void }
}

describe('launched captures', () => {
  it('lets every recording go at dispose, so a tab records nothing more', async () => {
    const captures = createLaunchedCaptures({
      sink: {
        screenLaunched: () => null,
        admit: async () => ({ ok: false, refusal: { kind: 'duplicate' } }),
        abandonedLaunched: () => {}
      },
      activeCaseId: () => 'case-1',
      birdbrainVersion: 'test',
      citationOf: () => '',
      onChange: () => {},
      log: { warn: (_source, code) => code }
    })
    const session = fakeSession()
    const target = {
      targetId: TAB,
      type: 'page',
      title: '',
      url: 'about:blank',
      attached: true,
      browserContextId: 'default'
    }
    captures.onRecordedSession(session, target, {
      tabId: TAB,
      setup: Promise.resolve(),
      firstTab: true
    })
    const row = { targetId: TAB, title: '', url: '' }
    const document = (requestId: string, url: string) => {
      session.emit('Network.requestWillBeSent', {
        requestId,
        loaderId: requestId,
        frameId: TAB,
        type: 'Document',
        wallTime: 1,
        request: { url, method: 'GET', headers: {} }
      })
      session.emit('Page.frameNavigated', { frame: { id: TAB, loaderId: requestId, url } })
      session.emit('Network.loadingFinished', { requestId })
    }
    document('D1', 'https://a.test/')
    await new Promise((resolve) => setImmediate(resolve))
    expect(captures.decorate([row])[0]).toMatchObject({ firstRequest: true })
    expect(session.send).toHaveBeenCalledWith('Network.getResponseBody', { requestId: 'D1' })

    captures.dispose()
    vi.mocked(session.send).mockClear()
    document('D2', 'https://a.test/next')
    await new Promise((resolve) => setImmediate(resolve))
    expect(session.send).not.toHaveBeenCalled()
    expect(captures.decorate([row])).toEqual([row])
  })
})

// #2951. What the extension drew is off the page for as long as a Capture reads it, clicked or
// passive, and the Capture's record says that the extension was in the browser.
describe("a Capture in a browser that holds Birdbrain's extension", () => {
  const PAGE = 'https://a.test/page'

  function open({
    passive = false,
    loaded = true,
    clear = async (): Promise<void> => {},
    take = async (): Promise<TabCaptureArtifacts> => {
      throw new Error('the browser closed')
    }
  } = {}) {
    const steps: string[] = []
    const inputs: TabCaptureInput[] = []
    const failed = vi.fn()
    const captures = createLaunchedCaptures({
      sink: {
        screenLaunched: () => null,
        admit: async () => ({ ok: false, refusal: { kind: 'duplicate' } }),
        abandonedLaunched: () => {}
      },
      activeCaseId: () => 'case-1',
      birdbrainVersion: 'test',
      citationOf: () => '',
      onChange: () => {},
      log: { warn: (_source, code) => code },
      companion: {
        clearPage: async (targetId) => {
          steps.push(`clear ${targetId}`)
          await clear()
        },
        releasePage: (targetId) => steps.push(`release ${targetId}`),
        loaded: () => loaded
      },
      capture: async (input) => {
        steps.push('take')
        inputs.push(input)
        return take()
      },
      ...(passive
        ? {
            passive: {
              rule: 'every-page' as const,
              sink: {
                screenPassive: () => null,
                admit: async () => ({
                  ok: false as const,
                  refusal: { kind: 'duplicate' as const }
                }),
                skippedPassive: () => {},
                failedPassive: failed
              },
              caseId: () => 'case-1',
              timings: { networkIdleMs: 0, networkIdleMaxMs: 0, loadMaxMs: 0, retryMs: 0 }
            }
          }
        : {})
    })
    captures.attach(
      { on: () => () => {} } as unknown as CdpClient,
      {
        product: 'Chrome',
        version: '149.0.7827.55',
        family: 'chrome-for-testing',
        userAgent: 'Mozilla/5.0'
      },
      {} as never,
      'pipe'
    )
    captures.setEgress({ kind: 'direct' })
    const session = fakeSession()
    vi.mocked(session.send).mockImplementation((async (method: string, params?: object) => {
      if (method === 'Page.createIsolatedWorld') return { executionContextId: 7 }
      if (method === 'Runtime.evaluate') {
        const { expression } = params as { expression: string }
        return { result: { value: expression.includes('ready') ? 'complete' : 'visible' } }
      }
      return { body: '', base64Encoded: false }
    }) as never)
    captures.onRecordedSession(
      session,
      {
        targetId: TAB,
        type: 'page',
        title: '',
        url: 'about:blank',
        attached: true,
        browserContextId: 'default'
      },
      { tabId: TAB, setup: Promise.resolve(), firstTab: true }
    )
    session.emit('Network.requestWillBeSent', {
      requestId: 'D1',
      loaderId: 'D1',
      frameId: TAB,
      type: 'Document',
      wallTime: 1,
      request: { url: PAGE, method: 'GET', headers: {} }
    })
    session.emit('Page.frameNavigated', { frame: { id: TAB, loaderId: 'D1', url: PAGE } })
    session.emit('Network.loadingFinished', { requestId: 'D1' })
    return { captures, steps, inputs, failed }
  }

  it('clears the page first, has the sequence check it, and lets go of it after a failure', async () => {
    const { captures, steps, inputs } = open()
    expect(await captures.capture(TAB, { scrollToLoad: true })).toMatchObject({ state: 'failed' })
    expect(steps).toEqual([`clear ${TAB}`, 'take', `release ${TAB}`])
    expect(inputs[0]).toMatchObject({ checkBirdbrainUi: true, scrollToLoad: true })
    expect(inputs[0].writer.warcinfo?.['browser-extension']).toBe(
      "Birdbrain's own extension was loaded in this browser. It is asked to take its Selector " +
        'highlights, selection bar and messages off the page before each Capture. Birdbrain found ' +
        'none of them on the page right before the first artifact, or after the last read of the page.'
    )
  })

  it('does the same for a passive Capture', async () => {
    const { steps, inputs } = open({ passive: true })
    await vi.waitFor(() => expect(steps).toContain(`release ${TAB}`), { timeout: 5_000 })
    expect(steps).toEqual([`clear ${TAB}`, 'take', `release ${TAB}`])
    expect(inputs[0]).toMatchObject({ checkBirdbrainUi: true, scrollToLoad: false })
    expect(inputs[0].writer.warcinfo).toHaveProperty('browser-extension')
  })

  it('takes nothing when the page could not be cleared, and frees the tab for the next click', async () => {
    const { captures, steps } = open({
      clear: () => Promise.reject(new Error('The extension did not answer'))
    })
    for (let click = 0; click < 2; click++) {
      expect(await captures.capture(TAB, { scrollToLoad: false })).toMatchObject({
        state: 'failed',
        message: expect.stringContaining('The extension did not answer')
      })
    }
    expect(steps).toEqual([`clear ${TAB}`, `release ${TAB}`, `clear ${TAB}`, `release ${TAB}`])
  })

  it('names no extension in the record when it never ran, and still has the page checked', async () => {
    const { captures, inputs } = open({ loaded: false })
    await captures.capture(TAB, { scrollToLoad: false })
    expect(inputs[0].writer.warcinfo).not.toHaveProperty('browser-extension')
    expect(inputs[0].checkBirdbrainUi).toBe(true)
  })
})

// The Capture sequence itself, as the engine runs it for each route, on a page that answers no
// screenshot command unless the test says so, and holds a request open, so the wait for quiet runs
// to its limit. The artifact bound outlasts every test here, so a Capture that waited for it would
// time the test out.
describe('a tab or a Capture Session that changes before the cut', () => {
  const PAGE = 'https://a.test/page'
  const MOVED = 'https://a.test/page?view=next'
  const TIMINGS = {
    networkIdleMs: 1,
    networkIdleMaxMs: 50,
    artifactMs: 60_000,
    bringToFrontMs: 50,
    hiddenScreenshotMs: 50
  }
  const NOT_SENT = 'Runtime.evaluate was not sent: the browser closed its debugging connection'

  // One white pixel.
  const PNG =
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+ip1sAAAAASUVORK5CYII='

  const VISIBLE = (): unknown => ({ result: { value: 'visible' } })
  const HIDDEN = (): unknown => ({ result: { value: 'hidden' } })
  const UNANSWERED = (): unknown => new Promise(() => {})
  const GONE = (): unknown => {
    throw new Error(NOT_SENT)
  }

  const THROWN = (): unknown => ({ result: {}, exceptionDetails: { text: 'Uncaught' } })

  // `duringWait` runs while the sequence waits for quiet, and `secondRead` as the visibility read
  // after that wait is sent. `visibility.answer` is what each visibility read gets.
  function open({ passive }: { passive: boolean }) {
    let visibilityReads = 0
    const visibility = { answer: VISIBLE }
    const screenshot = { answer: UNANSWERED }
    const steps = { duringWait: (): void => {}, secondRead: (): void => {} }
    const handlers = new Map<string, Set<(params: unknown) => void>>()
    const sent: string[] = []
    const answer = (method: string, expression = ''): unknown => {
      if (method === 'Page.createIsolatedWorld') return { executionContextId: 7 }
      if (method === 'Page.getLayoutMetrics') return {}
      if (method === 'Page.captureScreenshot') return screenshot.answer()
      if (method === 'Page.captureSnapshot') return { data: 'page' }
      if (expression.includes('innerText')) return { result: { value: null } }
      if (expression === 'document.readyState') return { result: { value: 'complete' } }
      if (expression !== 'document.visibilityState') return { body: '', base64Encoded: false }
      visibilityReads += 1
      if (visibilityReads === 1) setTimeout(() => steps.duringWait(), 10)
      if (visibilityReads === 2) steps.secondRead()
      return visibility.answer()
    }
    const session = {
      sessionId: 'page-session',
      send: async (method: string, params?: { expression?: string }) => {
        sent.push(method)
        return answer(method, params?.expression)
      },
      on: (event: string, handler: (params: unknown) => void) => {
        const set = handlers.get(event) ?? new Set()
        handlers.set(event, set)
        set.add(handler)
        return () => set.delete(handler)
      }
    } as unknown as CdpSession
    const emit = (method: string, params: unknown): void => {
      for (const handler of handlers.get(method) ?? []) handler(params)
    }
    const request = (requestId: string, type: string, url: string): void =>
      emit('Network.requestWillBeSent', {
        requestId,
        loaderId: 'D1',
        frameId: TAB,
        type,
        wallTime: 1,
        request: { url, method: 'GET', headers: {} }
      })
    const warn = vi.fn((_source: string, code: string) => code)
    const admit = vi.fn(async () => ({
      ok: false as const,
      refusal: { kind: 'duplicate' as const }
    }))
    const sink = {
      screenPassive: () => null,
      admit,
      skippedPassive: vi.fn<PassiveCaptureSink['skippedPassive']>(),
      failedPassive: vi.fn<PassiveCaptureSink['failedPassive']>()
    }
    const captures = createLaunchedCaptures({
      sink: { screenLaunched: () => null, admit, abandonedLaunched: () => {} },
      activeCaseId: () => 'case-1',
      birdbrainVersion: 'test',
      citationOf: () => '',
      onChange: () => {},
      log: { warn },
      timings: TIMINGS,
      ...(passive
        ? {
            passive: {
              rule: 'every-page' as const,
              sink,
              caseId: () => 'case-1',
              timings: { networkIdleMs: 0, networkIdleMaxMs: 0, loadMaxMs: 0, retryMs: 0 }
            }
          }
        : {})
    })
    const identity = {
      product: 'Chrome',
      version: '149.0.7827.55',
      family: 'chrome-for-testing' as const,
      userAgent: 'Mozilla/5.0'
    }
    captures.attach({ on: () => () => {} } as unknown as CdpClient, identity, {} as never, 'pipe')
    captures.setEgress({ kind: 'direct' })
    captures.onRecordedSession(
      session,
      {
        targetId: TAB,
        type: 'page',
        title: '',
        url: 'about:blank',
        attached: true,
        browserContextId: 'default'
      },
      { tabId: TAB, setup: Promise.resolve(), firstTab: true }
    )
    request('D1', 'Document', PAGE)
    emit('Page.frameNavigated', { frame: { id: TAB, loaderId: 'D1', url: PAGE } })
    emit('Network.loadingFinished', { requestId: 'D1' })
    request('HELD', 'Fetch', 'https://a.test/hold')
    const moveRoute = (): void => emit('Page.navigatedWithinDocument', { frameId: TAB, url: MOVED })
    // Every skip of the page itself; a route change is also reported for the address it moved to.
    const skips = (): string[] =>
      sink.skippedPassive.mock.calls.filter(([url]) => url === PAGE).map(([, reason]) => reason)
    const reads = (): number => visibilityReads
    return {
      captures,
      visibility,
      screenshot,
      steps,
      moveRoute,
      sent,
      warn,
      admit,
      sink,
      skips,
      reads
    }
  }

  type Page = ReturnType<typeof open>

  // The page ended as one skip with `reason`, with nothing stored or logged, and no screenshot
  // asked for unless `tried`.
  async function expectSkipped(page: Page, reason: string, tried = false): Promise<void> {
    await vi.waitFor(
      () => expect(page.skips().length + page.sink.failedPassive.mock.calls.length).toBe(1),
      { timeout: 5_000 }
    )
    expect(page.sink.failedPassive).not.toHaveBeenCalled()
    expect(page.skips()).toEqual([reason])
    expect(page.warn).not.toHaveBeenCalled()
    expect(page.admit).not.toHaveBeenCalled()
    expect(page.sent.includes('Page.getLayoutMetrics')).toBe(tried)
  }

  it('refuses a clicked Capture of a hidden tab that gives no screenshot, and frees the Capture slot', async () => {
    const { captures, visibility, steps, sent, warn, admit } = open({ passive: false })
    steps.duringWait = () => {
      visibility.answer = HIDDEN
    }
    const refused = {
      state: 'refused',
      targetId: TAB,
      message: 'This tab is not visible. Bring it to the front, then capture.'
    }
    expect(await captures.capture(TAB, { scrollToLoad: false })).toEqual(refused)
    expect(warn).not.toHaveBeenCalled()
    expect(admit).not.toHaveBeenCalled()
    expect(sent).not.toContain('Page.bringToFront')
    // The slot is free: the next click runs its own sequence, and is refused before any screenshot
    // when the tab it asks the browser to bring forward stays hidden.
    expect(await captures.capture(TAB, { scrollToLoad: false })).toEqual(refused)
    expect(sent.filter((method) => method === 'Page.bringToFront')).toHaveLength(1)
    expect(sent.filter((method) => method === 'Page.captureScreenshot')).toHaveLength(1)
  })

  it('skips a passive Capture of one as `Tab not in front`, and logs no failure', async () => {
    const page = open({ passive: true })
    page.steps.duringWait = () => {
      page.visibility.answer = HIDDEN
    }
    await expectSkipped(page, PASSIVE_SKIP_REASONS.notInFront, true)
  })

  it('hands a passive Capture of a hidden tab to admission when its screenshot comes', async () => {
    const page = open({ passive: true })
    page.screenshot.answer = () => ({ data: PNG })
    page.steps.duringWait = () => {
      page.visibility.answer = HIDDEN
    }
    await vi.waitFor(() => expect(page.admit).toHaveBeenCalledOnce(), { timeout: 5_000 })
    expect(page.skips()).toEqual([])
    expect(page.sink.failedPassive).not.toHaveBeenCalled()
  })

  // Past the cut, a stop waits for the attempt and leaves its outcome alone.
  it('lets the attempt at a hidden tab end before a stop settles', async () => {
    const page = open({ passive: true })
    let stopped: Promise<string[]> | undefined
    page.screenshot.answer = () => {
      stopped = page.captures.stopPassive().then(page.skips)
      return UNANSWERED()
    }
    page.steps.duringWait = () => {
      page.visibility.answer = HIDDEN
    }
    await expectSkipped(page, PASSIVE_SKIP_REASONS.notInFront, true)
    expect(await stopped).toEqual([PASSIVE_SKIP_REASONS.notInFront])
  })

  // The scheduler's word at the cut goes before whatever the second visibility read says.
  it.each<[string, string, (page: Page) => void]>([
    [
      'the browser closes',
      PASSIVE_SKIP_REASONS.browserClosed,
      ({ captures, visibility }) => {
        visibility.answer = GONE
        captures.dispose()
      }
    ],
    [
      'the Capture Session stops, then the browser goes',
      PASSIVE_SKIP_REASONS.sessionEnded,
      ({ captures, visibility }) => {
        void captures.stopPassive()
        visibility.answer = GONE
        captures.dispose()
      }
    ],
    [
      'the tab goes behind another, then the Capture Session stops',
      PASSIVE_SKIP_REASONS.sessionEnded,
      ({ captures, visibility }) => {
        visibility.answer = HIDDEN
        void captures.stopPassive()
      }
    ],
    [
      "the page's script is busy, then the Capture Session stops",
      PASSIVE_SKIP_REASONS.sessionEnded,
      ({ captures, visibility }) => {
        visibility.answer = UNANSWERED
        void captures.stopPassive()
      }
    ],
    [
      'the route changes, then the tab goes behind another',
      PASSIVE_SKIP_REASONS.moved,
      ({ moveRoute, visibility }) => {
        moveRoute()
        visibility.answer = HIDDEN
      }
    ]
  ])(
    'skips a passive Capture under its own reason when, during the wait, %s',
    async (_name, reason, act) => {
      const page = open({ passive: true })
      page.steps.duringWait = () => act(page)
      await expectSkipped(page, reason)
      // Nothing more was asked of the page once the wait ended.
      expect(page.reads()).toBe(1)
    }
  )

  describe.each<[string, string, (page: Page) => void]>([
    [
      'the Capture Session stops',
      PASSIVE_SKIP_REASONS.sessionEnded,
      ({ captures }) => void captures.stopPassive()
    ],
    ['the route changes', PASSIVE_SKIP_REASONS.moved, ({ moveRoute }) => moveRoute()]
  ])('when %s while the second visibility read is unanswered', (_name, reason, act) => {
    it.each([
      ['answers visible', VISIBLE],
      ['answers hidden', HIDDEN],
      ['fails', GONE],
      ['throws in the page', THROWN],
      ['never answers', UNANSWERED]
    ])('skips a passive Capture for that, and the read %s', async (_answer, late) => {
      const page = open({ passive: true })
      page.steps.secondRead = () => {
        page.visibility.answer = () =>
          new Promise((resolve) => {
            setTimeout(() => {
              act(page)
              resolve(undefined)
            }, 10)
          }).then(late)
      }
      await expectSkipped(page, reason)
    })
  })
})
