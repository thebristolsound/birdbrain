import { runInNewContext } from 'vm'
import { describe, expect, it } from 'vitest'
import { createHash } from 'crypto'
import { PassThrough } from 'stream'
import sharp from 'sharp'
import { createCdpClient, type CdpSession } from '@main/services/launchedBrowser/cdpClient'
import {
  CaptureAbandoned,
  captureTab,
  PageNotRecorded,
  TabNotInFront,
  type TabCaptureInput
} from '@main/services/launchedBrowser/captureTab'
import {
  createTabRecording,
  TAB_RECORDING_BUDGET
} from '@main/services/launchedBrowser/tabRecording'
import { readWarc } from '../../../../src/packages/transaction-record/warcReader'
import { BIRDBRAIN_NODES_SCRIPT } from '@main/services/birdbrainUi'
import {
  writeTransactionRecord,
  type WriterInput
} from '../../../../src/packages/transaction-record/writer'
import { recordTexts } from '../../../helpers/transactionRecordText'

// The Capture sequence over a fake page session (#1832; spec, "The Capture sequence"). The live
// suite runs it against real browsers; this pins its order and its failure paths without one.

const TAB = 'TAB-1'
const TIMINGS = { networkIdleMs: 1, networkIdleMaxMs: 50, scrollMaxMs: 2_000, artifactMs: 500 }

type Reply = (params: Record<string, unknown>) => unknown

interface FakePage extends CdpSession {
  emit: (method: string, params: unknown) => void
  sent: string[]
  params: Array<{ method: string; params: Record<string, unknown> }>
  replies: Map<string, Reply>
}

const PNG = await sharp({
  create: { width: 20, height: 10, channels: 3, background: { r: 255, g: 0, b: 0 } }
})
  .png()
  .toBuffer()

function fakePage(): FakePage {
  const handlers = new Map<string, Set<(params: unknown) => void>>()
  const sent: string[] = []
  const params: FakePage['params'] = []
  const replies = new Map<string, Reply>([
    ['Page.createIsolatedWorld', () => ({ executionContextId: 7 })],
    [
      'Runtime.evaluate',
      ({ expression }) => {
        const text = String(expression)
        if (text === 'document.visibilityState') return { result: { value: 'visible' } }
        if (text.includes('innerText')) {
          return { result: { value: { text: 'Page text', title: 'Page title' } } }
        }
        // The scroll step finds nothing to scroll; the reset returns nothing.
        return { result: { value: null } }
      }
    ],
    ['Page.bringToFront', () => ({})],
    ['Page.getLayoutMetrics', () => ({ cssContentSize: { x: 0, y: 0, width: 20, height: 10 } })],
    ['Page.captureScreenshot', () => ({ data: PNG.toString('base64') })],
    ['Page.captureSnapshot', () => ({ data: 'MIME-Version: 1.0\r\n\r\npage' })],
    ['Page.printToPDF', () => ({ data: Buffer.from('%PDF-1.4 page').toString('base64') })],
    [
      'Network.getResponseBody',
      () => ({ body: Buffer.from('<p>body</p>').toString('base64'), base64Encoded: true })
    ]
  ])
  const page = {
    sessionId: 'page-session',
    sent,
    params,
    replies,
    send: async (method: string, commandParams: Record<string, unknown>) => {
      sent.push(method)
      params.push({ method, params: commandParams })
      const reply = replies.get(method)
      if (!reply) throw new Error(`${method} has no reply`)
      return reply(commandParams)
    },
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
  return page as unknown as FakePage
}

function loadDocument(page: FakePage, url = 'http://a.test/'): void {
  page.emit('Network.requestWillBeSent', {
    requestId: 'D1',
    loaderId: 'D1',
    frameId: TAB,
    type: 'Document',
    wallTime: 1_700_000_000,
    request: { url, method: 'GET', headers: { Cookie: 'sid=SECRET' } }
  })
  page.emit('Network.responseReceived', {
    requestId: 'D1',
    response: { url, status: 200, statusText: 'OK', headers: {}, mimeType: 'text/html' }
  })
  page.emit('Network.loadingFinished', { requestId: 'D1' })
  page.emit('Page.frameNavigated', { frame: { id: TAB, loaderId: 'D1', url } })
}

const UNANSWERED = (): unknown => new Promise(() => {})

function answerVisibility(page: FakePage, state: string): void {
  const evaluate = page.replies.get('Runtime.evaluate')!
  page.replies.set('Runtime.evaluate', (params) =>
    params.expression === 'document.visibilityState'
      ? { result: { value: state } }
      : evaluate(params)
  )
}

// A new document commits in the tab.
function leavePage(page: FakePage): void {
  page.emit('Page.frameNavigated', {
    frame: { id: TAB, loaderId: 'D2', url: 'http://a.test/b' }
  })
}

function setUp() {
  const page = fakePage()
  const recording = createTabRecording({ tabId: TAB })
  recording.addSession(page, 'page', Promise.resolve())
  const input = (overrides: Partial<TabCaptureInput> = {}): TabCaptureInput => ({
    session: page,
    recording,
    tabId: TAB,
    scrollToLoad: false,
    captureId: 'capture-1',
    recordingBudget: TAB_RECORDING_BUDGET,
    timings: TIMINGS,
    writer: {
      birdbrainVersion: 'test',
      browserVersion: 'Chrome/154.0.8037.97',
      userAgent: 'Mozilla/5.0',
      egress: 'direct',
      warcinfo: { transport: 'pipe' }
    },
    ...overrides
  })
  return { page, recording, input }
}

describe('captureTab', () => {
  it.each(['failed', 'unanswered'])(
    'omits the record and Bound TLS when page setup is %s',
    async (state) => {
      const { page, input } = setUp()
      const recording = createTabRecording({ tabId: TAB })
      const setup =
        state === 'failed'
          ? Promise.reject(new Error('Network.setCacheDisabled failed'))
          : new Promise<never>(() => {})
      recording.addSession(page, 'page', setup)
      loadDocument(page)
      const artifacts = await captureTab(input({ recording }))
      expect(artifacts.inventory.transactionRecord).toEqual({
        present: false,
        reason: 'page-not-recorded'
      })
      expect(artifacts.transactionRecord).toBeUndefined()
      expect(artifacts.boundTls).toBeUndefined()
      expect(artifacts.boundTlsAbsent).toBe('not-recorded')
    }
  )

  it.each([
    { page: 'a body with no text', document: { body: { innerText: '' }, title: 'T' }, text: '' },
    { page: 'no body', document: { body: null, title: 'T' }, text: undefined },
    { page: 'a body that is no HTML', document: { body: {}, title: 'T' }, text: undefined }
  ])('gives text $text for a page with $page (#2164)', async ({ document, text }) => {
    const { page, input } = setUp()
    loadDocument(page)
    const evaluate = page.replies.get('Runtime.evaluate')!
    page.replies.set('Runtime.evaluate', (params) => {
      const expression = String(params.expression)
      if (!expression.includes('innerText')) return evaluate(params)
      return { result: { value: runInNewContext(expression, { document }) } }
    })
    const artifacts = await captureTab(input())
    expect(artifacts.title).toBe('T')
    expect(artifacts.text).toBe(text)
  })

  it('takes the artifacts in order and writes the record from the cut', async () => {
    const { page, input } = setUp()
    loadDocument(page)
    const artifacts = await captureTab(input({ scrollToLoad: true }))
    const artifactCommands = page.sent.filter((method) => method.startsWith('Page.'))
    expect(artifactCommands).toEqual([
      'Page.createIsolatedWorld',
      'Page.getLayoutMetrics',
      'Page.captureScreenshot',
      'Page.captureSnapshot',
      'Page.printToPDF'
    ])
    expect(artifacts).toMatchObject({
      url: 'http://a.test/',
      title: 'Page title',
      text: 'Page text',
      httpStatus: 200,
      boundTlsAbsent: 'not-https',
      scrollToLoad: { requested: true, ran: true, outcome: 'nothing-to-scroll' },
      errors: []
    })
    expect(artifacts.mhtml.toString('utf8')).toContain('MIME-Version')
    expect(artifacts.pdf?.toString('latin1')).toBe('%PDF-1.4 page')
    expect(artifacts.inventory).toMatchObject({
      mhtml: { present: true, pinnedImages: 0, pinnedImagesNotLoaded: 0 },
      transactionRecord: {
        present: true,
        exchanges: 1,
        httpCacheDisabled: true,
        requestBodiesWithheld: 0,
        servedByServiceWorker: 0,
        replacedHeaders: ['cookie']
      },
      screenshot: { present: true, width: 20, height: 10 },
      pdf: { present: true, afterCollection: true }
    })
    const records = readWarc(artifacts.transactionRecord!)
    expect(records[0].block.toString('utf8')).toMatch(/^transport: pipe/m)
    expect(records.map((record) => record.warc('WARC-Type'))).toEqual([
      'warcinfo',
      'request',
      'response'
    ])
  })

  it('signs the address a same-document navigation moved the page to', async () => {
    const { page, input } = setUp()
    loadDocument(page, 'http://a.test/home')
    page.emit('Page.navigatedWithinDocument', { frameId: TAB, url: 'http://a.test/private/x' })
    const artifacts = await captureTab(input())
    expect(artifacts.url).toBe('http://a.test/private/x')
    expect(artifacts.committedUrl).toBe('http://a.test/home')
    // Bound TLS still reads the document that loaded, which matched its request.
    expect(artifacts.boundTlsAbsent).toBe('not-https')
  })

  it("runs every page read in the isolated world, never the page's own", async () => {
    const { page, input } = setUp()
    loadDocument(page)
    await captureTab(input({ scrollToLoad: true }))
    const reads = page.params.filter(({ method }) => method === 'Runtime.evaluate')
    // The visibility check, the scroll steps and reset, and the text and title read.
    expect(reads.length).toBeGreaterThan(2)
    for (const { params } of reads) expect(params.contextId).toBe(7)
    expect(page.params.find(({ method }) => method === 'Page.createIsolatedWorld')?.params).toEqual(
      { frameId: TAB, worldName: 'birdbrain-capture' }
    )
  })

  it('carries no record for a page its recording lacks the document request of', async () => {
    const { page, input } = setUp()
    page.emit('Page.frameNavigated', {
      frame: { id: TAB, loaderId: 'UNSEEN', url: 'http://a.test/' }
    })
    const artifacts = await captureTab(input())
    expect(artifacts.inventory.transactionRecord).toEqual({
      present: false,
      reason: 'page-not-recorded'
    })
    expect(artifacts.transactionRecord).toBeUndefined()
    expect(artifacts.boundTlsAbsent).toBe('not-recorded')
    expect(artifacts.httpStatus).toBe(0)
  })

  it('records the Transaction Record failed when the writer fails, and stores the rest', async () => {
    const { page, input } = setUp()
    loadDocument(page)
    const broken = new Error('writer broke')
    const artifacts = await captureTab(
      input({
        write: async () => {
          throw broken
        }
      })
    )
    expect(artifacts.inventory.transactionRecord).toEqual({ present: false, reason: 'failed' })
    expect(artifacts.boundTlsAbsent).toBe('not-recorded')
    expect(artifacts.errors).toEqual([broken])
    expect(artifacts.pdf).toBeDefined()
  })

  it('records the PDF failed when the print fails', async () => {
    const { page, input } = setUp()
    loadDocument(page)
    page.replies.set('Page.printToPDF', () => {
      throw new Error('Printing failed')
    })
    const artifacts = await captureTab(input())
    expect(artifacts.inventory.pdf).toEqual({ present: false, reason: 'failed' })
    expect(artifacts.pdf).toBeUndefined()
    expect(String(artifacts.errors[0])).toMatch(/Printing failed/)
  })

  it('does not print a page taller than the PDF limit', async () => {
    const { page, input } = setUp()
    loadDocument(page)
    page.replies.set('Page.getLayoutMetrics', () => ({
      cssContentSize: { x: 0, y: 0, width: 20, height: 60_000 }
    }))
    const artifacts = await captureTab(input())
    expect(artifacts.inventory.pdf).toEqual({ present: false, reason: 'failed' })
    expect(page.sent).not.toContain('Page.printToPDF')
  })

  describe('a tab behind another when its Capture starts', () => {
    const activations = (page: FakePage): number =>
      page.sent.filter((method) => method === 'Page.bringToFront').length
    // The browser's answer to the activation can come before the page reads visible.
    const TO_FRONT = { ...TIMINGS, bringToFrontMs: 1_000 }

    function setUpHidden() {
      const set = setUp()
      loadDocument(set.page)
      answerVisibility(set.page, 'hidden')
      return set
    }

    // The page reads visible `ms` after the browser is told to bring its tab forward.
    function comesForwardIn(page: FakePage, ms: number): void {
      page.replies.set('Page.bringToFront', () => {
        setTimeout(() => answerVisibility(page, 'visible'), ms)
        return {}
      })
    }

    it('brings the tab forward once, waits for it to read visible, and takes the Capture', async () => {
      const { page, input } = setUpHidden()
      comesForwardIn(page, 120)
      const startedAt = Date.now()
      const artifacts = await captureTab(input({ timings: TO_FRONT }))
      expect(Date.now() - startedAt).toBeGreaterThanOrEqual(110)
      expect(page.sent.filter((method) => method.startsWith('Page.'))).toEqual([
        'Page.createIsolatedWorld',
        'Page.bringToFront',
        'Page.getLayoutMetrics',
        'Page.captureScreenshot',
        'Page.captureSnapshot',
        'Page.printToPDF'
      ])
      expect(artifacts).toMatchObject({ url: 'http://a.test/', title: 'Page title', errors: [] })
      expect(artifacts.inventory.screenshot).toMatchObject({ present: true })
    })

    it.each<[string, Reply]>([
      ['answers the command', () => ({})],
      ['never answers the command', UNANSWERED]
    ])(
      'refuses a tab still hidden at the bound, taking nothing, when the browser %s',
      async (_name, reply) => {
        const { page, input } = setUpHidden()
        page.replies.set('Page.bringToFront', reply)
        const timings = { ...TIMINGS, artifactMs: 60_000, bringToFrontMs: 80 }
        await expect(captureTab(input({ timings }))).rejects.toBeInstanceOf(TabNotInFront)
        expect(page.sent.filter((method) => method.startsWith('Page.'))).toEqual([
          'Page.createIsolatedWorld',
          'Page.bringToFront'
        ])
      }
    )

    it('refuses a tab whose page stops answering once it is brought forward', async () => {
      const { page, input } = setUpHidden()
      page.replies.set('Page.bringToFront', () => {
        const evaluate = page.replies.get('Runtime.evaluate')!
        page.replies.set('Runtime.evaluate', (params) =>
          params.expression === 'document.visibilityState' ? UNANSWERED() : evaluate(params)
        )
        return {}
      })
      const timings = { ...TIMINGS, artifactMs: 60_000, bringToFrontMs: 80 }
      await expect(captureTab(input({ timings }))).rejects.toBeInstanceOf(TabNotInFront)
      expect(page.sent).not.toContain('Page.captureScreenshot')
    })

    it('takes a tab that came forward though the browser never answered the command', async () => {
      const { page, input } = setUpHidden()
      page.replies.set('Page.bringToFront', () => {
        answerVisibility(page, 'visible')
        return UNANSWERED()
      })
      const timings = { ...TIMINGS, bringToFrontMs: 50 }
      expect((await captureTab(input({ timings }))).screenshot.length).toBeGreaterThan(0)
    })

    it("ends with the browser's own error when it refuses the command", async () => {
      const { page, input } = setUpHidden()
      const failed = new Error('Page.bringToFront failed: Not attached to an active page')
      page.replies.set('Page.bringToFront', () => {
        throw failed
      })
      await expect(captureTab(input({ timings: TO_FRONT }))).rejects.toBe(failed)
      expect(page.sent).not.toContain('Page.captureScreenshot')
    })

    it.each(['hidden', 'visible'])(
      'abandons the Capture when a new document commits as the tab comes forward, and it reads %s',
      async (state) => {
        const { page, input } = setUpHidden()
        page.replies.set('Page.bringToFront', () => {
          setTimeout(() => {
            answerVisibility(page, state)
            leavePage(page)
          }, 20)
          return {}
        })
        await expect(captureTab(input({ timings: TO_FRONT }))).rejects.toBeInstanceOf(
          CaptureAbandoned
        )
        expect(page.sent).not.toContain('Page.getLayoutMetrics')
      }
    )

    it('signs the address a page moved to, without a navigation, as it came forward', async () => {
      const { page, input } = setUpHidden()
      page.replies.set('Page.bringToFront', () => {
        page.emit('Page.navigatedWithinDocument', { frameId: TAB, url: 'http://a.test/#shown' })
        answerVisibility(page, 'visible')
        return {}
      })
      const artifacts = await captureTab(input({ timings: TO_FRONT }))
      expect(artifacts.url).toBe('http://a.test/#shown')
      expect(artifacts.committedUrl).toBe('http://a.test/')
    })

    it('does not bring the tab forward again when it is hidden again at the cut', async () => {
      const { page, input } = setUpHidden()
      let shown = 0
      page.replies.set('Page.bringToFront', () => {
        answerVisibility(page, 'visible')
        const evaluate = page.replies.get('Runtime.evaluate')!
        page.replies.set('Runtime.evaluate', (params) => {
          if (params.expression === 'document.visibilityState' && ++shown === 2) {
            return { result: { value: 'hidden' } }
          }
          return evaluate(params)
        })
        return {}
      })
      page.replies.set('Page.captureScreenshot', UNANSWERED)
      const timings = { ...TO_FRONT, artifactMs: 60_000, hiddenScreenshotMs: 30 }
      await expect(captureTab(input({ timings }))).rejects.toBeInstanceOf(TabNotInFront)
      expect(shown).toBe(2)
      expect(activations(page)).toBe(1)
      expect(page.sent).toContain('Page.captureScreenshot')
    })

    it('brings the tab forward before it waits for an earlier unanswered screenshot', async () => {
      const { page, input } = setUp()
      loadDocument(page)
      let answerEarlier = (): void => {}
      page.replies.set('Page.captureScreenshot', () => {
        page.replies.set('Page.captureScreenshot', () => ({ data: PNG.toString('base64') }))
        return new Promise((resolve) => {
          answerEarlier = () => resolve({ data: PNG.toString('base64') })
        })
      })
      await expect(captureTab(input({ timings: { ...TIMINGS, artifactMs: 30 } }))).rejects.toThrow(
        /Page.captureScreenshot/
      )
      answerVisibility(page, 'hidden')
      // The browser answers the screenshot it kept once the tab is back in front.
      page.replies.set('Page.bringToFront', () => {
        answerVisibility(page, 'visible')
        setTimeout(() => answerEarlier(), 20)
        return {}
      })
      const timings = { ...TO_FRONT, hiddenScreenshotMs: 2_000 }
      expect((await captureTab(input({ timings }))).screenshot.length).toBeGreaterThan(0)
      expect(activations(page)).toBe(1)
    })

    it('refuses a passive Capture of it at once, and leaves the tab where it is', async () => {
      const { page, input } = setUpHidden()
      comesForwardIn(page, 0)
      await expect(captureTab(input({ timings: TO_FRONT, passive: true }))).rejects.toBeInstanceOf(
        TabNotInFront
      )
      expect(page.sent.filter((method) => !method.startsWith('Network.'))).toEqual([
        'Page.createIsolatedWorld',
        'Runtime.evaluate'
      ])
    })

    it('leaves a tab already in front alone', async () => {
      const { page, input } = setUp()
      loadDocument(page)
      await captureTab(input())
      expect(activations(page)).toBe(0)
    })
  })

  // The tab's second visibility read, after the quiet wait. `duringWait` runs 10 ms from
  // now, and a request the page never finishes keeps the wait going to `networkIdleMaxMs`.
  // #2951. The caller has had the extension clear the page; this reads the page for itself.
  describe("the check for Birdbrain's own interface", () => {
    // Answers each count of its nodes in turn, and lists what was sent before each.
    function countsNodes(page: FakePage, counts: unknown[]): string[][] {
      const before: string[][] = []
      const evaluate = page.replies.get('Runtime.evaluate')!
      page.replies.set('Runtime.evaluate', (params) => {
        if (params.expression !== BIRDBRAIN_NODES_SCRIPT) return evaluate(params)
        before.push(page.sent.filter((method) => method.startsWith('Page.')))
        return { result: { value: counts[before.length - 1] } }
      })
      return before
    }

    it('reads the page before the first artifact, after its text and after the PDF', async () => {
      const { page, input } = setUp()
      loadDocument(page)
      const before = countsNodes(page, [0, 0, 0])
      await captureTab(input({ checkBirdbrainUi: true }))
      expect(before).toEqual([
        ['Page.createIsolatedWorld'],
        [
          'Page.createIsolatedWorld',
          'Page.getLayoutMetrics',
          'Page.captureScreenshot',
          'Page.captureSnapshot'
        ],
        [
          'Page.createIsolatedWorld',
          'Page.getLayoutMetrics',
          'Page.captureScreenshot',
          'Page.captureSnapshot',
          'Page.printToPDF'
        ]
      ])
    })

    it('reads a page twice for a passive Capture, which prints none', async () => {
      const { page, input } = setUp()
      loadDocument(page)
      const before = countsNodes(page, [0, 0])
      await captureTab(input({ checkBirdbrainUi: true, passive: true }))
      expect(before).toHaveLength(2)
    })

    it('abandons the Capture when it finds some once the PDF is made', async () => {
      const { page, input } = setUp()
      loadDocument(page)
      countsNodes(page, [0, 0, 1])
      await expect(captureTab(input({ checkBirdbrainUi: true }))).rejects.toMatchObject({
        code: 'BIRDBRAIN_UI_ON_PAGE'
      })
      expect(page.sent).toContain('Page.printToPDF')
    })

    it.each([
      { found: 'before the cut', counts: [2, 0], screenshots: 0 },
      { found: 'after the artifacts', counts: [0, 1], screenshots: 1 },
      { found: 'as an answer that is no count', counts: [undefined], screenshots: 0 }
    ])('abandons the Capture when it finds some $found', async ({ counts, screenshots }) => {
      const { page, input } = setUp()
      loadDocument(page)
      countsNodes(page, counts)
      await expect(captureTab(input({ checkBirdbrainUi: true }))).rejects.toMatchObject({
        code: 'BIRDBRAIN_UI_ON_PAGE'
      })
      expect(page.sent.filter((method) => method === 'Page.captureScreenshot')).toHaveLength(
        screenshots
      )
      expect(page.sent).not.toContain('Page.printToPDF')
    })

    it('reads nothing in a browser that cannot hold the extension', async () => {
      const { page, input } = setUp()
      loadDocument(page)
      const before = countsNodes(page, [1])
      await captureTab(input())
      expect(before).toEqual([])
    })
  })

  describe('the visibility read before the cut', () => {
    function holdQuietWait(page: FakePage, duringWait: () => void): void {
      page.emit('Network.requestWillBeSent', {
        requestId: 'HELD',
        loaderId: 'D1',
        frameId: TAB,
        type: 'Fetch',
        wallTime: 1_700_000_001,
        request: { url: 'http://a.test/hold', method: 'GET', headers: {} }
      })
      setTimeout(duringWait, 10)
    }

    function visibilityReads(page: FakePage): number {
      return page.params.filter(({ params }) => params.expression === 'document.visibilityState')
        .length
    }

    // Answers the first visibility read `visible`, and the second with `second`.
    function answerSecondRead(page: FakePage, second: () => unknown): void {
      const evaluate = page.replies.get('Runtime.evaluate')!
      page.replies.set('Runtime.evaluate', (params) =>
        visibilityReads(page) === 2 && params.expression === 'document.visibilityState'
          ? second()
          : evaluate(params)
      )
    }

    // Hides the tab during the wait.
    function hideDuringWait(page: FakePage): void {
      holdQuietWait(page, () => answerVisibility(page, 'hidden'))
    }

    it.each([false, true])(
      'refuses a tab hidden by the cut whose screenshot does not come (Scroll-to-load %s)',
      async (scrollToLoad) => {
        const { page, input } = setUp()
        loadDocument(page)
        hideDuringWait(page)
        page.replies.set('Page.captureScreenshot', UNANSWERED)
        // The artifact bound outlasts the test, so a Capture that waited for it would fail here.
        const timings = { ...TIMINGS, artifactMs: 60_000, hiddenScreenshotMs: 30 }
        const capture = captureTab(input({ scrollToLoad, timings }))
        await expect(capture).rejects.toBeInstanceOf(TabNotInFront)
        expect(page.sent.filter((method) => method.startsWith('Page.'))).toEqual([
          'Page.createIsolatedWorld',
          'Page.getLayoutMetrics',
          'Page.captureScreenshot'
        ])
      }
    )

    it('takes a tab hidden by the cut whose screenshot comes, and times the answer only', async () => {
      const { page, input } = setUp()
      loadDocument(page)
      hideDuringWait(page)
      // The fake answers at once, and trimming the picture takes longer than this limit.
      const timings = { ...TIMINGS, hiddenScreenshotMs: 1 }
      const { screenshot, inventory } = await captureTab(input({ timings }))
      expect(screenshot.length).toBeGreaterThan(0)
      expect(inventory.screenshot).toMatchObject({ present: true, width: 20, height: 10 })
    })

    const in60ms = (answer: unknown): Promise<unknown> =>
      new Promise((resolve) => setTimeout(() => resolve(answer), 60))

    // Each of the two commands is answered inside the limit, and both together are not.
    function answerSlowly(page: FakePage): void {
      page.replies.set('Page.getLayoutMetrics', () => in60ms({}))
      page.replies.set('Page.captureScreenshot', () => in60ms({ data: PNG.toString('base64') }))
    }

    it("gives a hidden tab's layout metrics and screenshot one limit together", async () => {
      const { page, input } = setUp()
      loadDocument(page)
      hideDuringWait(page)
      answerSlowly(page)
      const timings = { ...TIMINGS, hiddenScreenshotMs: 100 }
      await expect(captureTab(input({ timings }))).rejects.toBeInstanceOf(TabNotInFront)
      expect(page.sent).toContain('Page.captureScreenshot')
    })

    it('gives each of the two the artifact bound for a tab still in front', async () => {
      const { page, input } = setUp()
      loadDocument(page)
      answerSlowly(page)
      const timings = { ...TIMINGS, artifactMs: 100 }
      expect((await captureTab(input({ timings }))).screenshot.length).toBeGreaterThan(0)
    })

    it('gives the screenshot of a tab still in front the artifact bound', async () => {
      const { page, input } = setUp()
      loadDocument(page)
      page.replies.set(
        'Page.captureScreenshot',
        () =>
          new Promise((resolve) => setTimeout(() => resolve({ data: PNG.toString('base64') }), 100))
      )
      const timings = { ...TIMINGS, hiddenScreenshotMs: 10 }
      expect((await captureTab(input({ timings }))).screenshot.length).toBeGreaterThan(0)
    })

    it("keeps the browser's own error for a hidden tab's screenshot", async () => {
      const { page, input } = setUp()
      loadDocument(page)
      hideDuringWait(page)
      const failed = new Error('Page.captureScreenshot failed: Unable to capture screenshot')
      page.replies.set('Page.captureScreenshot', () => {
        throw failed
      })
      await expect(captureTab(input())).rejects.toBe(failed)
    })

    it('abandons the Capture when the page leaves while its hidden screenshot is awaited', async () => {
      const { page, input } = setUp()
      loadDocument(page)
      hideDuringWait(page)
      page.replies.set('Page.captureScreenshot', () => {
        leavePage(page)
        return UNANSWERED()
      })
      await expect(captureTab(input())).rejects.toBeInstanceOf(CaptureAbandoned)
    })

    it('sends no screenshot to a page that came in during the layout metrics', async () => {
      const { page, input } = setUp()
      loadDocument(page)
      page.replies.set('Page.getLayoutMetrics', () => {
        leavePage(page)
        return {}
      })
      await expect(captureTab(input())).rejects.toBeInstanceOf(CaptureAbandoned)
      expect(page.sent).not.toContain('Page.captureScreenshot')
    })

    it('reads the visibility last before the cut, and sends nothing between it and the screenshot', async () => {
      const { page, recording, input } = setUp()
      loadDocument(page)
      const cut = (): ReturnType<typeof recording.cut> => {
        page.params.push({ method: 'cut', params: {} })
        return recording.cut()
      }
      await captureTab(input({ recording: { ...recording, cut }, scrollToLoad: true }))
      const steps = page.params.map(({ method, params }) => params.expression ?? method)
      const at = steps.indexOf('cut')
      expect(steps.slice(at - 1, at + 2)).toEqual([
        'document.visibilityState',
        'cut',
        'Page.getLayoutMetrics'
      ])
    })

    it.each<[string, () => unknown]>([
      ['answers hidden', () => ({ result: { value: 'hidden' } })],
      [
        'fails for a context that has gone',
        () => {
          throw new Error('Runtime.evaluate failed: Cannot find context with specified id')
        }
      ],
      ['never answers', UNANSWERED]
    ])('abandons the Capture when the page leaves and the read %s', async (_name, answer) => {
      const { page, input } = setUp()
      loadDocument(page)
      answerSecondRead(page, () => {
        leavePage(page)
        return answer()
      })
      await expect(captureTab(input())).rejects.toBeInstanceOf(CaptureAbandoned)
      expect(visibilityReads(page)).toBe(2)
      expect(page.sent).not.toContain('Page.getLayoutMetrics')
    })

    it('abandons the Capture when the page leaves during the quiet wait, and reads nothing more', async () => {
      const { page, input } = setUp()
      loadDocument(page)
      holdQuietWait(page, () => leavePage(page))
      await expect(captureTab(input())).rejects.toBeInstanceOf(CaptureAbandoned)
      expect(visibilityReads(page)).toBe(1)
    })

    it("fails with the closed tab's own error when the tab has closed by the read", async () => {
      const { page, input } = setUp()
      loadDocument(page)
      const closed = new Error('Runtime.evaluate was not answered: its target detached')
      answerSecondRead(page, () => {
        throw closed
      })
      await expect(captureTab(input())).rejects.toBe(closed)
      expect(page.sent).not.toContain('Page.getLayoutMetrics')
    })
  })

  // The browser keeps a screenshot command that Birdbrain gave up on, and a picture taken as it
  // answers is wrong (#2495).
  describe('an earlier screenshot the browser has not answered', () => {
    const shots = (page: FakePage): number =>
      page.sent.filter((method) => method === 'Page.captureScreenshot').length
    const soon = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 80))
    const LIMITS = { ...TIMINGS, artifactMs: 30, hiddenScreenshotMs: 2_000 }
    const NO_ANSWER = /An earlier screenshot of this tab did not answer/
    const ANSWERED = /answered an earlier screenshot/

    interface Settle {
      resolve: (value: unknown) => void
      reject: (error: Error) => void
    }
    const PICTURE = { data: PNG.toString('base64') }
    const ANSWERS: Array<[string, (settle: Settle) => void]> = [
      ['a picture', ({ resolve }) => resolve(PICTURE)],
      [
        'an error',
        ({ reject }) => reject(Object.assign(new Error('failed'), { code: 'CDP_COMMAND_FAILED' }))
      ]
    ]

    // The next screenshot stays open until `settle` runs, and every later one is answered at once.
    function holdNextShot(page: FakePage): Settle {
      const settle: Settle = { resolve: () => {}, reject: () => {} }
      page.replies.set('Page.captureScreenshot', () => {
        page.replies.set('Page.captureScreenshot', () => PICTURE)
        return new Promise((resolve, reject) => Object.assign(settle, { resolve, reject }))
      })
      return settle
    }

    // Runs `act` as the browser gets the next `method`, and then answers it as before.
    function actDuring(page: FakePage, method: string, act: () => void): void {
      const reply = page.replies.get(method)!
      page.replies.set(method, (params) => {
        page.replies.set(method, reply)
        act()
        return reply(params)
      })
    }

    // A Capture given up on at the artifact bound, its screenshot open.
    async function giveUp() {
      const set = setUp()
      const { page, input } = set
      loadDocument(page)
      const settle = holdNextShot(page)
      const again = (overrides: Partial<TabCaptureInput> = {}) =>
        captureTab(input({ timings: LIMITS, ...overrides }))
      await expect(again()).rejects.toThrow(/Page.captureScreenshot/)
      return { ...set, again, settle }
    }

    it.each(ANSWERS)(
      'holds the next Capture until the browser answers it with %s',
      async (_name, answer) => {
        const { page, again, settle } = await giveUp()
        const before = page.sent.length
        const next = again()
        await soon()
        expect(page.sent.slice(before)).toEqual(['Page.createIsolatedWorld', 'Runtime.evaluate'])
        answer(settle)
        expect((await next).screenshot.length).toBeGreaterThan(0)
        expect(shots(page)).toBe(2)
      }
    )

    it('ends the next Capture of that page without a screenshot when no answer comes', async () => {
      const { page, again } = await giveUp()
      const timings = { ...LIMITS, hiddenScreenshotMs: 30 }
      await expect(again({ timings })).rejects.toThrow(NO_ANSWER)
      expect(shots(page)).toBe(1)
    })

    it.each(['CDP_TIMEOUT', 'CDP_SESSION_DETACHED', 'CDP_DISCONNECTED'])(
      'does not take %s for an answer',
      async (code) => {
        const { page, again, settle } = await giveUp()
        const gone = Object.assign(new Error('not answered'), { code })
        settle.reject(gone)
        await expect(again()).rejects.toBe(gone)
        expect(shots(page)).toBe(1)
      }
    )

    it("holds the next Capture after the client's own timeout has passed", async () => {
      const toBrowser = new PassThrough()
      const fromBrowser = new PassThrough()
      const session = createCdpClient({ toBrowser, fromBrowser, timeoutMs: 20 }).session('page')
      const { page, input } = setUp()
      loadDocument(page)
      let answerOld = (): void => {}
      // The browser's side: the fake page's answers, but none for the first screenshot.
      toBrowser.on('data', (frame: Buffer) => {
        const { id, method, params } = JSON.parse(frame.subarray(0, -1).toString('utf8'))
        void page.send(method, params).then((result) => {
          const reply = (): void => void fromBrowser.write(`${JSON.stringify({ id, result })}\0`)
          if (method === 'Page.captureScreenshot' && shots(page) === 1) answerOld = reply
          else reply()
        })
      })
      const again = () => captureTab(input({ session, timings: LIMITS }))
      await expect(again()).rejects.toThrow(/Page.captureScreenshot did not answer within 30 ms/)
      const next = again()
      await soon()
      expect(shots(page)).toBe(1)
      answerOld()
      expect((await next).screenshot.length).toBeGreaterThan(0)
      expect(shots(page)).toBe(2)
    })

    it('refuses the next Capture as not in front when the tab goes behind again meanwhile', async () => {
      const { page, again } = await giveUp()
      const next = again({ timings: { ...LIMITS, hiddenScreenshotMs: 60 } })
      setTimeout(() => answerVisibility(page, 'hidden'), 20)
      await expect(next).rejects.toBeInstanceOf(TabNotInFront)
      expect(shots(page)).toBe(1)
    })

    it('ends the wait at once for a passive Capture that is no longer to be taken', async () => {
      const { page, again } = await giveUp()
      const stopped = new Error('Capture Session ended before its turn')
      let running = true
      setTimeout(() => {
        running = false
      }, 20)
      const atCut = (): void => {
        if (!running) throw stopped
      }
      const timings = { ...LIMITS, hiddenScreenshotMs: 60_000 }
      await expect(again({ timings, passive: true, atCut })).rejects.toBe(stopped)
      expect(shots(page)).toBe(1)
    })

    it('does not hold a Capture of another tab', async () => {
      await giveUp()
      const other = setUp()
      loadDocument(other.page)
      const timings = { ...LIMITS, artifactMs: 500, hiddenScreenshotMs: 60_000 }
      const { screenshot } = await captureTab(other.input({ timings }))
      expect(screenshot.length).toBeGreaterThan(0)
    })

    describe('from before the tab moved to another page', () => {
      const timings = { ...LIMITS, artifactMs: 500, hiddenScreenshotMs: 30 }

      it('is waited for, and then passed over', async () => {
        const { page, again } = await giveUp()
        leavePage(page)
        const startedAt = Date.now()
        expect((await again({ timings })).screenshot.length).toBeGreaterThan(0)
        expect(Date.now() - startedAt).toBeGreaterThanOrEqual(25)
        // Only the last one sent is waited for, and it was answered, so the next Capture waits for
        // nothing, with the first still open.
        await again({ timings: { ...timings, hiddenScreenshotMs: 60_000 } })
        expect(shots(page)).toBe(3)
      })

      describe.each(ANSWERS)('answered with %s', (_name, answer) => {
        it.each(['Page.captureScreenshot', 'Page.captureSnapshot'])(
          'fails the Capture when that comes during %s',
          async (method) => {
            const { page, again, settle } = await giveUp()
            leavePage(page)
            actDuring(page, method, () => answer(settle))
            await expect(again({ timings })).rejects.toThrow(ANSWERED)
          }
        )

        it('fails a later Capture too, though a newer one was sent and answered since', async () => {
          const { page, again, settle } = await giveUp()
          leavePage(page)
          await again({ timings })
          actDuring(page, 'Page.captureScreenshot', () => answer(settle))
          await expect(again({ timings })).rejects.toThrow(ANSWERED)
          // It counts once: the Capture after that is stored.
          expect((await again({ timings })).screenshot.length).toBeGreaterThan(0)
        })

        it.each([0, 1])(
          'fails one with two open at its cut, when number %i is answered',
          async (which) => {
            const { page, again, settle } = await giveUp()
            leavePage(page)
            const newer = holdNextShot(page)
            await expect(again({ timings: { ...timings, artifactMs: 30 } })).rejects.toThrow(
              /Page.captureScreenshot did not answer/
            )
            page.emit('Page.frameNavigated', {
              frame: { id: TAB, loaderId: 'D3', url: 'http://a.test/c' }
            })
            actDuring(page, 'Page.captureScreenshot', () => answer([settle, newer][which]))
            await expect(again({ timings })).rejects.toThrow(ANSWERED)
            expect(shots(page)).toBe(3)
          }
        )

        it('fails one that waited for a newer one to be answered', async () => {
          const { page, again, settle } = await giveUp()
          leavePage(page)
          const newer = holdNextShot(page)
          await expect(again({ timings: { ...timings, artifactMs: 30 } })).rejects.toThrow(
            /Page.captureScreenshot did not answer/
          )
          const next = again()
          await soon()
          expect(shots(page)).toBe(2)
          actDuring(page, 'Page.captureScreenshot', () => answer(settle))
          newer.resolve(PICTURE)
          await expect(next).rejects.toThrow(ANSWERED)
        })
      })

      // The artifact bound outlasts the test, so a Capture that waited for it would fail here.
      const hiddenMeanwhile = { ...timings, artifactMs: 60_000, hiddenScreenshotMs: 60 }

      it("tries a tab's own screenshot when the tab is hidden as the wait ends", async () => {
        const { page, again } = await giveUp()
        leavePage(page)
        setTimeout(() => answerVisibility(page, 'hidden'), 20)
        const { screenshot } = await again({ timings: hiddenMeanwhile })
        expect(screenshot.length).toBeGreaterThan(0)
        expect(shots(page)).toBe(2)
      })

      it('refuses that tab as not in front when its own screenshot does not come either', async () => {
        const { page, again } = await giveUp()
        leavePage(page)
        page.replies.set('Page.captureScreenshot', UNANSWERED)
        setTimeout(() => answerVisibility(page, 'hidden'), 20)
        await expect(again({ timings: hiddenMeanwhile })).rejects.toBeInstanceOf(TabNotInFront)
        expect(shots(page)).toBe(2)
      })

      it('ends the Capture with the error when the tab closes during the wait', async () => {
        const { page, again, settle } = await giveUp()
        leavePage(page)
        const gone = Object.assign(new Error('not answered'), { code: 'CDP_SESSION_DETACHED' })
        setTimeout(() => settle.reject(gone), 20)
        await expect(again({ timings: hiddenMeanwhile })).rejects.toBe(gone)
        expect(shots(page)).toBe(1)
      })

      it('lets the Capture go on when its answer comes before the cut', async () => {
        const { page, again, settle } = await giveUp()
        leavePage(page)
        let reads = 0
        const evaluate = page.replies.get('Runtime.evaluate')!
        page.replies.set('Runtime.evaluate', (params) => {
          // The second read is the one before the cut, with the wait run out.
          if (params.expression === 'document.visibilityState' && ++reads === 2) {
            settle.resolve({ data: PNG.toString('base64') })
          }
          return evaluate(params)
        })
        expect((await again({ timings })).screenshot.length).toBeGreaterThan(0)
        expect(reads).toBe(2)
      })
    })
  })

  // A passive Capture (#600; spec, "Passive capture").
  it('prints nothing for a passive Capture, and records the PDF absent for that reason', async () => {
    const { page, input } = setUp()
    loadDocument(page)
    const artifacts = await captureTab(input({ passive: true }))
    expect(page.sent).not.toContain('Page.printToPDF')
    expect(artifacts.pdf).toBeUndefined()
    expect(artifacts.inventory.pdf).toEqual({ present: false, reason: 'not-taken-passive' })
    expect(artifacts.inventory.transactionRecord).toMatchObject({ present: true, exchanges: 1 })
    expect(artifacts.transactionRecord).toBeDefined()
    expect(artifacts).not.toHaveProperty('scrollToLoad')
    expect(artifacts.errors).toEqual([])
  })

  it("hands atCut the page's address at the cut, and ends the Capture before any artifact when it throws", async () => {
    const { page, input } = setUp()
    loadDocument(page)
    page.emit('Page.navigatedWithinDocument', { frameId: TAB, url: 'http://a.test/#moved' })
    const declined = new Error('not this page')
    const seen: Array<string | undefined> = []
    const atCut = (pageUrl: string | undefined): void => {
      seen.push(pageUrl)
      throw declined
    }
    await expect(captureTab(input({ passive: true, atCut }))).rejects.toBe(declined)
    expect(seen).toEqual(['http://a.test/#moved'])
    expect(page.sent.filter((method) => method.startsWith('Page.'))).toEqual([
      'Page.createIsolatedWorld'
    ])
  })

  it('refuses a passive Capture of a page its recording lacks, at the cut, before any artifact', async () => {
    const { page, input } = setUp()
    page.emit('Page.frameNavigated', {
      frame: { id: TAB, loaderId: 'UNSEEN', url: 'http://a.test/' }
    })
    await expect(captureTab(input({ passive: true }))).rejects.toBeInstanceOf(PageNotRecorded)
    expect(page.sent.filter((method) => method.startsWith('Page.'))).toEqual([
      'Page.createIsolatedWorld'
    ])
  })

  it('refuses one for that when the tab went behind another during the wait too', async () => {
    const { page, input } = setUp()
    page.emit('Page.frameNavigated', {
      frame: { id: TAB, loaderId: 'UNSEEN', url: 'http://a.test/' }
    })
    const evaluate = page.replies.get('Runtime.evaluate')!
    page.replies.set('Runtime.evaluate', (params) => {
      page.replies.set('Runtime.evaluate', () => ({ result: { value: 'hidden' } }))
      return evaluate(params)
    })
    await expect(captureTab(input({ passive: true }))).rejects.toBeInstanceOf(PageNotRecorded)
  })

  it('abandons the Capture when a new document commits while an artifact command waits', async () => {
    const { page, input } = setUp()
    loadDocument(page)
    page.replies.set('Page.captureSnapshot', () => {
      // The page leaves during the snapshot, which then never answers.
      page.emit('Page.frameNavigated', {
        frame: { id: TAB, loaderId: 'D2', url: 'http://a.test/b' }
      })
      return new Promise(() => {})
    })
    await expect(captureTab(input())).rejects.toBeInstanceOf(CaptureAbandoned)
    expect(page.sent).not.toContain('Page.printToPDF')
  })

  // A chat app that shows another conversation without loading a page.
  describe('the page shows another view, with no new document', () => {
    const ALICE = 'http://a.test/chat#alice'
    const BOB = 'http://a.test/chat#bob'
    const showView = (page: FakePage, url: string): void =>
      page.emit('Page.navigatedWithinDocument', { frameId: TAB, url })

    function setUpChat(view = BOB) {
      const set = setUp()
      loadDocument(set.page, ALICE)
      return {
        ...set,
        // The view changes while the browser works on `method`, which then answers as ever.
        changeDuring: (method: string, only = ''): void => {
          const reply = set.page.replies.get(method)!
          set.page.replies.set(method, (params) => {
            if (String(params.expression ?? '').includes(only)) showView(set.page, view)
            return reply(params)
          })
        },
        changeDuringWrite: async (input: WriterInput) => {
          showView(set.page, view)
          return writeTransactionRecord(input)
        }
      }
    }

    describe.each([
      ['clicked', {}],
      ['passive', { passive: true }]
    ])('during a %s Capture', (_kind, mode) => {
      it.each([
        ['layout metrics', 'Page.getLayoutMetrics', ''],
        ['screenshot', 'Page.captureScreenshot', ''],
        ['MHTML', 'Page.captureSnapshot', ''],
        ['text and title', 'Runtime.evaluate', 'innerText']
      ])('abandons it when that happens during the %s', async (_name, method, only) => {
        const { input, changeDuring } = setUpChat()
        changeDuring(method, only)
        await expect(captureTab(input(mode))).rejects.toBeInstanceOf(CaptureAbandoned)
      })

      it('abandons it at once when the command does not answer', async () => {
        const { page, input } = setUpChat()
        page.replies.set('Page.captureSnapshot', () => {
          showView(page, BOB)
          return UNANSWERED()
        })
        const startedAt = Date.now()
        await expect(
          captureTab(input({ ...mode, timings: { ...TIMINGS, artifactMs: 5_000 } }))
        ).rejects.toBeInstanceOf(CaptureAbandoned)
        expect(Date.now() - startedAt).toBeLessThan(2_500)
      })

      it('takes it when the page rewrites its history without changing its address', async () => {
        const { input, changeDuring } = setUpChat(ALICE)
        changeDuring('Page.captureScreenshot')
        expect((await captureTab(input(mode))).url).toBe(ALICE)
      })
    })

    it('abandons a clicked Capture when that happens during the print', async () => {
      const { input, changeDuring } = setUpChat()
      changeDuring('Page.printToPDF')
      await expect(captureTab(input())).rejects.toBeInstanceOf(CaptureAbandoned)
    })

    it('abandons a clicked Capture when that happens as its record is written', async () => {
      const { page, input, changeDuringWrite } = setUpChat()
      await expect(captureTab(input({ write: changeDuringWrite }))).rejects.toBeInstanceOf(
        CaptureAbandoned
      )
      expect(page.sent).not.toContain('Page.printToPDF')
    })

    it('keeps a passive Capture then, because nothing more is read from the page', async () => {
      const { recording, input, changeDuringWrite } = setUpChat()
      const artifacts = await captureTab(input({ passive: true, write: changeDuringWrite }))
      expect(recording.pageUrl()).toBe(BOB)
      expect(artifacts).toMatchObject({ url: ALICE, title: 'Page title', text: 'Page text' })
      expect(artifacts.transactionRecord).toBeDefined()
    })
  })

  it('fails when a script in the isolated world throws', async () => {
    const { page, input } = setUp()
    loadDocument(page)
    page.replies.set('Runtime.evaluate', () => ({
      result: { type: 'undefined' },
      exceptionDetails: { exceptionId: 1, text: 'Uncaught', lineNumber: 0, columnNumber: 0 }
    }))
    await expect(captureTab(input())).rejects.toThrow(/isolated world failed: Uncaught/)
  })
})

// Known answers for what a clicked Capture signs and writes once the cut is taken: the Transaction
// Record, Bound TLS Details, the PDF and the inventory. The inventory, the details, the status,
// the PDF and a digest of the written record are literals, and the record's date is checked
// against the cut, so a change to how the finish is put together that alters any of them fails
// here.
describe('captureTab, known answers for the record, the PDF and the inventory', () => {
  const TLS = {
    protocol: 'TLS 1.3',
    keyExchange: '',
    keyExchangeGroup: 'X25519',
    cipher: 'AES_128_GCM',
    certificateId: 7,
    subjectName: 'a.test',
    sanList: ['a.test'],
    issuer: 'Birdbrain Test CA',
    validFrom: 1767225600,
    validTo: 1798761600,
    signedCertificateTimestampList: [],
    certificateTransparencyCompliance: 'unknown',
    encryptedClientHello: false
  }

  // A page over https with a credential header, a form post a service worker answered, and an
  // image that failed.
  function loadSignedInPage(page: FakePage, securityDetails: unknown = TLS): void {
    page.emit('Network.requestWillBeSent', {
      requestId: 'D1',
      loaderId: 'D1',
      frameId: TAB,
      type: 'Document',
      wallTime: 1_700_000_000,
      request: { url: 'https://a.test/', method: 'GET', headers: { Cookie: 'sid=SECRET' } }
    })
    page.emit('Network.responseReceived', {
      requestId: 'D1',
      response: {
        url: 'https://a.test/',
        status: 203,
        statusText: 'Non-Authoritative Information',
        headers: { 'content-type': 'text/html' },
        mimeType: 'text/html',
        protocol: 'h2',
        securityDetails
      }
    })
    page.emit('Network.dataReceived', { requestId: 'D1', dataLength: 11 })
    page.emit('Network.loadingFinished', { requestId: 'D1' })
    page.emit('Page.frameNavigated', { frame: { id: TAB, loaderId: 'D1', url: 'https://a.test/' } })
    page.emit('Network.requestWillBeSent', {
      requestId: 'P1',
      loaderId: 'D1',
      frameId: TAB,
      type: 'Fetch',
      wallTime: 1_700_000_001,
      request: {
        url: 'https://a.test/search',
        method: 'POST',
        headers: { Authorization: 'Bearer SECRET', 'Content-Type': 'text/plain' },
        hasPostData: true,
        postData: 'q=secret'
      }
    })
    page.emit('Network.responseReceived', {
      requestId: 'P1',
      response: {
        url: 'https://a.test/search',
        status: 200,
        statusText: 'OK',
        headers: {},
        mimeType: 'application/json',
        fromServiceWorker: true
      }
    })
    page.emit('Network.loadingFinished', { requestId: 'P1' })
    page.emit('Network.requestWillBeSent', {
      requestId: 'F1',
      loaderId: 'D1',
      frameId: TAB,
      type: 'Image',
      wallTime: 1_700_000_002,
      request: { url: 'https://a.test/missing.png', method: 'GET', headers: {} }
    })
    page.emit('Network.loadingFailed', {
      requestId: 'F1',
      errorText: 'net::ERR_FAILED',
      canceled: false
    })
  }

  const SCREENSHOT_PART = {
    present: true,
    scaled: false,
    truncated: false,
    trimmed: false,
    contentWidth: 20,
    contentHeight: 10,
    width: 20,
    height: 10
  }
  const MHTML_PART = { present: true, pinnedImages: 0, pinnedImagesNotLoaded: 0 }
  const RECORD_PART = {
    present: true,
    exchanges: 2,
    cached: 0,
    cancelled: 0,
    failed: 1,
    inFlight: 0,
    finishedWithoutResponse: 0,
    bodiesOmitted: 0,
    incompleteRequestBodies: 0,
    webSockets: 0,
    recordedTargets: 1,
    unrecordedTargets: 0,
    replacedHeaders: ['authorization', 'cookie'],
    budget: { totalBytes: 50_000_000, resourceBytes: 10_000_000 },
    servedByServiceWorker: 1,
    requestBodiesWithheld: 1,
    httpCacheDisabled: true
  }
  const PDF_PART = { present: true, afterCollection: true }
  const PDF_FAILED = { present: false, reason: 'failed' }

  it('signs every part, Bound TLS Details and the status of a page loaded over https', async () => {
    const { page, input } = setUp()
    loadSignedInPage(page)
    const artifacts = await captureTab(input())
    expect(Object.keys(artifacts)).toEqual([
      'capturedAt',
      'url',
      'committedUrl',
      'title',
      'httpStatus',
      'mhtml',
      'screenshot',
      'text',
      'inventory',
      'transactionRecord',
      'boundTls',
      'pdf',
      'errors'
    ])
    expect(artifacts.inventory).toEqual({
      mhtml: MHTML_PART,
      transactionRecord: RECORD_PART,
      screenshot: SCREENSHOT_PART,
      pdf: PDF_PART
    })
    expect(Object.keys(artifacts.inventory)).toEqual([
      'mhtml',
      'transactionRecord',
      'screenshot',
      'pdf'
    ])
    expect(Object.keys(artifacts.inventory.transactionRecord)).toEqual(Object.keys(RECORD_PART))
    expect(artifacts.boundTls).toEqual({
      protocol: 'TLS 1.3',
      keyExchange: '',
      keyExchangeGroup: 'X25519',
      cipher: 'AES_128_GCM',
      subjectName: 'a.test',
      sanList: ['a.test'],
      issuer: 'Birdbrain Test CA',
      validFrom: '2026-01-01T00:00:00.000Z',
      validTo: '2027-01-01T00:00:00.000Z',
      signedCertificateTimestampList: [],
      certificateTransparencyCompliance: 'unknown',
      encryptedClientHello: false
    })
    expect(artifacts.httpStatus).toBe(203)
    expect(artifacts.pdf?.toString('latin1')).toBe('%PDF-1.4 page')
    expect(artifacts.errors).toEqual([])
  })

  it('keeps the order of its fields when Scroll-to-load ran', async () => {
    const { page, input } = setUp()
    loadSignedInPage(page)
    const artifacts = await captureTab(input({ scrollToLoad: true }))
    expect(Object.keys(artifacts)).toEqual([
      'capturedAt',
      'url',
      'committedUrl',
      'title',
      'httpStatus',
      'mhtml',
      'screenshot',
      'text',
      'inventory',
      'scrollToLoad',
      'transactionRecord',
      'boundTls',
      'pdf',
      'errors'
    ])
    expect(artifacts.scrollToLoad).toEqual({
      requested: true,
      ran: true,
      outcome: 'nothing-to-scroll',
      scrollLockLifted: false
    })
  })

  it('writes the same Transaction Record for the same recording', async () => {
    const { page, input } = setUp()
    loadSignedInPage(page)
    const inputs: unknown[] = []
    const artifacts = await captureTab(
      input({
        write: async (writerInput) => {
          inputs.push(writerInput)
          return writeTransactionRecord(writerInput)
        }
      })
    )
    const [handed] = inputs as Array<Record<string, unknown>>
    expect(Object.keys(handed).sort()).toEqual([
      'birdbrainVersion',
      'browserVersion',
      'captureId',
      'date',
      'egress',
      'exchanges',
      'userAgent',
      'warcinfo'
    ])
    expect(handed).toMatchObject({
      birdbrainVersion: 'test',
      browserVersion: 'Chrome/154.0.8037.97',
      userAgent: 'Mozilla/5.0',
      egress: 'direct',
      warcinfo: { transport: 'pipe' },
      captureId: 'capture-1',
      date: artifacts.capturedAt
    })
    const records = readWarc(artifacts.transactionRecord!)
    expect(
      records.map((record) => `${record.warc('WARC-Type')} ${record.http?.statusLine}`)
    ).toEqual([
      'warcinfo undefined',
      'request GET / HTTP/1.1',
      'response HTTP/1.1 203 Non-Authoritative Information',
      'request POST /search HTTP/1.1',
      'response HTTP/1.1 200 OK',
      'request GET /missing.png HTTP/1.1'
    ])
    // Every byte the writer wrote, apart from each record's random id and the `warcinfo` date.
    const texts = recordTexts(artifacts.transactionRecord!)
    expect(createHash('sha256').update(texts.join('')).digest('hex'), texts.join('')).toBe(
      'efd811e8c2ccd5790481e43beb2e9c67da6dad40acc2cbececf3af07edcd279b'
    )
  })

  it.each([
    ['page-not-recorded', undefined],
    ['back-forward-cache', 'BackForwardCacheRestore']
  ])('carries no record, as %s, for a page no recorded request loaded', async (reason, type) => {
    const { page, input } = setUp()
    page.emit('Page.frameNavigated', {
      frame: { id: TAB, loaderId: 'UNSEEN', url: 'https://a.test/' },
      ...(type ? { type } : {})
    })
    const artifacts = await captureTab(input())
    expect(Object.keys(artifacts)).toEqual([
      'capturedAt',
      'url',
      'committedUrl',
      'title',
      'httpStatus',
      'mhtml',
      'screenshot',
      'text',
      'inventory',
      'boundTlsAbsent',
      'pdf',
      'errors'
    ])
    expect(artifacts.inventory).toEqual({
      mhtml: MHTML_PART,
      transactionRecord: { present: false, reason },
      screenshot: SCREENSHOT_PART,
      pdf: PDF_PART
    })
    expect(artifacts.boundTlsAbsent).toBe('not-recorded')
    expect(artifacts.httpStatus).toBe(0)
    expect(artifacts.errors).toEqual([])
  })

  it.each([
    [
      'the writer throws',
      {
        write: async () => {
          throw new Error('writer broke')
        }
      },
      TLS,
      'Error: writer broke'
    ],
    [
      'the writer outlasts its bound',
      { write: () => new Promise<never>(() => {}), timings: { ...TIMINGS, writeMs: 20 } },
      TLS,
      'Error: The Transaction Record writer did not answer within 20 ms'
    ],
    [
      'the main document reports details the schema refuses',
      {},
      // Year 33658: `toISOString` writes a six-digit year, which ISO 8601 parsing refuses.
      { ...TLS, validTo: 1e12 },
      /"validTo"[\s\S]*Invalid ISO datetime/
    ]
  ] as const)(
    'records the Transaction Record failed, and stores the rest, when %s',
    async (_name, overrides, securityDetails, error) => {
      const { page, input } = setUp()
      loadSignedInPage(page, securityDetails)
      const artifacts = await captureTab(input(overrides as Partial<TabCaptureInput>))
      expect(Object.keys(artifacts)).toEqual([
        'capturedAt',
        'url',
        'committedUrl',
        'title',
        'httpStatus',
        'mhtml',
        'screenshot',
        'text',
        'inventory',
        'boundTlsAbsent',
        'pdf',
        'errors'
      ])
      expect(artifacts.inventory).toEqual({
        mhtml: MHTML_PART,
        transactionRecord: { present: false, reason: 'failed' },
        screenshot: SCREENSHOT_PART,
        pdf: PDF_PART
      })
      expect(artifacts.boundTlsAbsent).toBe('not-recorded')
      expect(artifacts.httpStatus).toBe(0)
      expect(artifacts.errors).toHaveLength(1)
      expect(String(artifacts.errors[0])).toMatch(error)
    }
  )

  it('records the Transaction Record failed when a body fetch outlasts the collection bound', async () => {
    const { page, input } = setUp()
    page.replies.set('Network.getResponseBody', () => new Promise(() => {}))
    loadSignedInPage(page)
    const artifacts = await captureTab(input({ timings: { ...TIMINGS, collectMs: 20 } }))
    expect(artifacts.inventory).toEqual({
      mhtml: MHTML_PART,
      transactionRecord: { present: false, reason: 'failed' },
      screenshot: SCREENSHOT_PART,
      pdf: PDF_PART
    })
    expect(artifacts.boundTlsAbsent).toBe('not-recorded')
    expect(artifacts.httpStatus).toBe(0)
    expect(artifacts.errors.map(String)).toEqual([
      'Error: The body fetches did not settle within 20ms'
    ])
  })

  it.each([
    [
      'the print throws',
      (page: FakePage) =>
        page.replies.set('Page.printToPDF', () => {
          throw new Error('Printing failed')
        }),
      'Error: Printing failed',
      true
    ],
    [
      'the print outlasts its bound',
      (page: FakePage) => page.replies.set('Page.printToPDF', () => new Promise(() => {})),
      'Error: Page.printToPDF did not answer within 20 ms',
      true
    ],
    [
      'the page is taller than the layout bound',
      (page: FakePage) =>
        page.replies.set('Page.getLayoutMetrics', () => ({
          cssContentSize: { x: 0, y: 0, width: 20, height: 50_001 }
        })),
      'Error: The page is 50001 CSS pixels tall, over MAX_PDF_CONTENT_HEIGHT_PX (50000), so it ' +
        'was not printed',
      false
    ],
    [
      'the PDF is over the size limit',
      (page: FakePage) =>
        page.replies.set('Page.printToPDF', () => ({
          data: Buffer.alloc(100 * 1024 * 1024 + 1).toString('base64')
        })),
      'Error: The PDF is 104857601 bytes, over MAX_PDF_SIZE (104857600), so it was discarded',
      true
    ]
  ] as const)(
    'records the PDF failed, and keeps the record, when %s',
    async (_name, arrange, error, prints) => {
      const { page, input } = setUp()
      loadSignedInPage(page)
      arrange(page)
      const artifacts = await captureTab(input({ timings: { ...TIMINGS, printMs: 20 } }))
      expect(Object.keys(artifacts)).toEqual([
        'capturedAt',
        'url',
        'committedUrl',
        'title',
        'httpStatus',
        'mhtml',
        'screenshot',
        'text',
        'inventory',
        'transactionRecord',
        'boundTls',
        'errors'
      ])
      expect(artifacts.inventory.pdf).toEqual(PDF_FAILED)
      expect(artifacts.inventory.transactionRecord).toEqual(RECORD_PART)
      expect(page.sent.includes('Page.printToPDF')).toBe(prints)
      expect(artifacts.errors.map(String)).toEqual([error])
    }
  )

  it('lists the record failure before the print failure when both fail', async () => {
    const { page, input } = setUp()
    loadSignedInPage(page)
    page.replies.set('Page.printToPDF', () => {
      throw new Error('Printing failed')
    })
    const artifacts = await captureTab(
      input({
        write: async () => {
          throw new Error('writer broke')
        }
      })
    )
    expect(artifacts.errors.map(String)).toEqual(['Error: writer broke', 'Error: Printing failed'])
    expect(artifacts.inventory).toEqual({
      mhtml: MHTML_PART,
      transactionRecord: { present: false, reason: 'failed' },
      screenshot: SCREENSHOT_PART,
      pdf: PDF_FAILED
    })
  })

  it.each([
    ['fails', () => Promise.reject(new Error('Printing failed'))],
    ['never answers', () => new Promise(() => {})]
  ])(
    'abandons the Capture, and records no failed PDF, when the page changes and the print %s',
    async (_name, answer) => {
      const { page, input } = setUp()
      loadSignedInPage(page)
      page.replies.set('Page.printToPDF', () => {
        page.emit('Page.frameNavigated', {
          frame: { id: TAB, loaderId: 'D2', url: 'https://a.test/b' }
        })
        return answer()
      })
      await expect(captureTab(input())).rejects.toBeInstanceOf(CaptureAbandoned)
    }
  )
})
