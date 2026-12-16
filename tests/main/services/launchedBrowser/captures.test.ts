import { describe, expect, it, vi } from 'vitest'
import type { CdpClient, CdpSession } from '@main/services/launchedBrowser/cdpClient'
import { createLaunchedCaptures } from '@main/services/launchedBrowser/captures'
import type { PassiveCaptureSink } from '@main/services/launchedBrowser/passiveCapture'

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

// The Capture sequence itself, as the engine runs it for each route, on a page that answers no
// screenshot command. The artifact bound outlasts every test here, so a Capture
// that waited for it would time the test out.
describe('a tab that goes behind another while its Capture waits for quiet', () => {
  const PAGE = 'https://a.test/page'
  const TIMINGS = { networkIdleMs: 1, networkIdleMaxMs: 50, artifactMs: 60_000 }

  function open({ passive }: { passive: boolean }) {
    let visibilityReads = 0
    const handlers = new Map<string, Set<(params: unknown) => void>>()
    const sent: string[] = []
    const answer = (method: string, expression = ''): unknown => {
      if (method === 'Page.createIsolatedWorld') return { executionContextId: 7 }
      if (method === 'Page.getLayoutMetrics' || method === 'Page.captureScreenshot') {
        return new Promise(() => {})
      }
      if (expression === 'document.readyState') return { result: { value: 'complete' } }
      if (expression !== 'document.visibilityState') return { body: '', base64Encoded: false }
      // In front as the Capture starts, and behind another tab from then on.
      visibilityReads += 1
      return { result: { value: visibilityReads === 1 ? 'visible' : 'hidden' } }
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
    emit('Network.requestWillBeSent', {
      requestId: 'D1',
      loaderId: 'D1',
      frameId: TAB,
      type: 'Document',
      wallTime: 1,
      request: { url: PAGE, method: 'GET', headers: {} }
    })
    emit('Page.frameNavigated', { frame: { id: TAB, loaderId: 'D1', url: PAGE } })
    emit('Network.loadingFinished', { requestId: 'D1' })
    return { captures, sent, warn, admit, sink }
  }

  it('refuses a clicked Capture as not in front, and frees the Capture slot', async () => {
    const { captures, sent, warn, admit } = open({ passive: false })
    const refused = {
      state: 'refused',
      targetId: TAB,
      message: 'This tab is behind another in its window. Bring it to the front, then capture.'
    }
    expect(await captures.capture(TAB, { scrollToLoad: false })).toEqual(refused)
    expect(sent).not.toContain('Page.getLayoutMetrics')
    expect(warn).not.toHaveBeenCalled()
    expect(admit).not.toHaveBeenCalled()
    // The slot is free: the next click runs its own sequence, and is refused at its first read.
    expect(await captures.capture(TAB, { scrollToLoad: false })).toEqual(refused)
  })

  it('skips a passive Capture as `Tab not in front`, and logs no failure', async () => {
    const { sent, warn, admit, sink } = open({ passive: true })
    await vi.waitFor(() =>
      expect(sink.skippedPassive).toHaveBeenCalledExactlyOnceWith(PAGE, 'Tab not in front')
    )
    expect(sent).not.toContain('Page.getLayoutMetrics')
    expect(sink.failedPassive).not.toHaveBeenCalled()
    expect(warn).not.toHaveBeenCalled()
    expect(admit).not.toHaveBeenCalled()
  })
})
