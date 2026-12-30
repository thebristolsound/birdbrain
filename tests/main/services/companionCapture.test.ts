// The capture engine (#2380, Companion design D6 to D9) over the app's real relay, with the test
// playing the Companion and a page. relayBrowser.test.ts runs it in a browser.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import sharp from 'sharp'
import { captureThroughCompanion } from '@main/services/companionCapture'
import type { CompanionArtifacts, CompanionCaptureInput } from '@main/services/companionCapture'
import { createPairingService, type PairingService } from '@main/services/companionPairing'
import { createCompanionRelay } from '@main/services/companionRelay'
import { MAX_PDF_CONTENT_HEIGHT_PX, MAX_SCREENSHOT_SIZE } from '@shared/constants'
import {
  RELAY_COMMANDS,
  RELAY_SCRIPTS,
  sha256Hex,
  type RelayCommand,
  type RelayResult
} from '@shared/companionRelay'
import { CaptureInventorySchema, ScrollToLoadRecordSchema } from '@shared/schemas'
import { pairCompanion, type PairedCompanion } from '../../helpers/companionPairing'
import { openRelay, stepRelay } from '../../helpers/companionRelay'

const ADDRESS = 'https://example.test/crew'
const TIMINGS = { networkIdleMs: 20, networkIdleMaxMs: 200, pollMs: 5, scrollMaxMs: 3_000 }
const WORLD = 7

const pause = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms))

/** The page the test's Companion holds, as the browser would answer for it. */
interface FakePage {
  url: string
  loaderId: string
  /** `devicePixelRatio`, which is the display's ratio times the browser's zoom. */
  ratio: number
  zoom: number
  size: { width: number; height: number }
  scripts: Record<string, unknown>
}

let pairing: PairingService
let companion: PairedCompanion
let page: FakePage
/** Stands in for the page's own answer to a method, or to a script by its name on the list. */
let answers: Record<string, (params: Record<string, unknown>) => unknown>
/** What crossed, one list of names for each turn. */
let turns: string[][]
let clips: { width: number; height: number; scale: number }[]

const png = (width: number, height: number): Promise<Buffer> =>
  sharp({ create: { width, height, channels: 3, background: '#208040' } })
    .png()
    .toBuffer()

beforeEach(async () => {
  pairing = createPairingService()
  companion = (await pairCompanion(pairing, pairing.showCode().code!.digits))!
  page = {
    url: ADDRESS,
    loaderId: 'L1',
    ratio: 1,
    zoom: 1,
    size: { width: 100, height: 240 },
    scripts: {
      'content type': 'text/html',
      'finished loads': 0,
      'Birdbrain nodes': 0,
      'page text': 'The crew list',
      'scroll step': null
    }
  }
  turns = []
  clips = []
  answers = {
    'Page.getFrameTree': () => ({
      frameTree: { frame: { id: 'main', loaderId: page.loaderId, url: page.url } }
    }),
    'Page.createIsolatedWorld': () => ({ executionContextId: WORLD }),
    'Page.getNavigationHistory': () => ({
      currentIndex: 1,
      entries: [
        { url: 'https://example.test/', title: 'Before' },
        { url: page.url, title: 'Crew' }
      ]
    }),
    'Page.getLayoutMetrics': () => ({
      cssContentSize: { x: 0, y: 0, ...page.size },
      cssLayoutViewport: { clientWidth: page.size.width, clientHeight: 100 },
      cssVisualViewport: { zoom: page.zoom }
    }),
    // The clip is in pixels the zoom has enlarged, and the image in the display's (amendment A1).
    'Page.captureScreenshot': async ({ clip }) => {
      const { width, height, scale } = clip as (typeof clips)[number]
      clips.push({ width, height, scale })
      const pixels = (css: number): number => Math.round((css * scale * page.ratio) / page.zoom)
      return { data: (await png(pixels(width), pixels(height))).toString('base64') }
    },
    'Page.captureSnapshot': () => ({ data: 'MIME-Version: 1.0\r\n\r\npage' }),
    'Page.printToPDF': () => ({ data: Buffer.from('%PDF-1.4 page').toString('base64') }),
    'device pixel ratio': () => page.ratio
  }
})

afterEach(() => vi.restoreAllMocks())

async function nameOf({ method, params }: RelayCommand): Promise<string> {
  if (method !== 'Runtime.evaluate') return method
  expect(params.contextId).toBe(WORLD)
  return RELAY_SCRIPTS.get(await sha256Hex(String(params.expression))) ?? 'an unlisted script'
}

async function answerTo(name: string, { id, method, params }: RelayCommand): Promise<RelayResult> {
  try {
    if (method !== 'Runtime.evaluate') return { id, result: await answers[name](params) }
    if (name === 'scroll reset') return { id, result: { result: { type: 'undefined' } } }
    const value = name in answers ? await answers[name](params) : page.scripts[name]
    return { id, result: { result: { value } } }
  } catch (error) {
    return { id, error: (error as Error).message }
  }
}

/** Runs one Capture over the relay. Rejects as the engine does. */
async function capture(input: Partial<CompanionCaptureInput> = {}): Promise<CompanionArtifacts> {
  let taken: Promise<CompanionArtifacts> | undefined
  const relay = createCompanionRelay({
    pairing,
    task: async (client) => {
      taken = captureThroughCompanion({
        client,
        url: ADDRESS,
        scrollToLoad: false,
        captureScreenshots: true,
        timings: TIMINGS,
        ...input
      })
      const { url, title } = await taken
      return { url, title }
    }
  })
  let answer = (await openRelay(relay, companion))!
  const { relayId } = answer
  for (let seq = 1; 'commands' in answer; seq += 1) {
    const names: string[] = []
    const results: RelayResult[] = []
    for (const command of answer.commands) {
      names.push(await nameOf(command))
      results.push(await answerTo(names[names.length - 1], command))
    }
    turns.push(names)
    answer = { relayId, ...(await stepRelay(relay, companion, seq, relayId, results))! }
  }
  return taken!
}

const sent = (): string[] => turns.flat().filter((name) => name !== 'Page.getFrameTree')
/** Turns this answer into one given by the page the tab moved to. */
const leaveDuring = (name: string, value?: unknown): void => {
  const before = answers[name]
  answers[name] = (params) => {
    page.loaderId = 'L2'
    return value ?? before?.(params) ?? page.scripts[name]
  }
}

/** Fails the frame tree that shares a turn with this answer, and no other. */
const failTreeBeside = (name: string): void => {
  const answer = answers[name]
  const tree = answers['Page.getFrameTree']
  answers[name] = (params) => {
    answers['Page.getFrameTree'] = () => {
      answers['Page.getFrameTree'] = tree
      throw new Error('No frame tree')
    }
    return answer ? answer(params) : page.scripts[name]
  }
}

describe('a Capture', () => {
  it('takes each artifact in order from the page it began on', async () => {
    const artifacts = await capture()
    expect(artifacts).toMatchObject({
      url: ADDRESS,
      title: 'Crew',
      text: 'The crew list',
      mhtml: Buffer.from('MIME-Version: 1.0\r\n\r\npage'),
      pdf: Buffer.from('%PDF-1.4 page'),
      scrollToLoad: { requested: false, ran: false, scrollLockLifted: false },
      boundTlsAbsent: 'not-recorded',
      errors: []
    })
    expect(artifacts.inventory).toEqual({
      mhtml: { present: true, pinnedImages: 0, pinnedImagesNotLoaded: 0 },
      transactionRecord: { present: false, reason: 'page-not-recorded' },
      screenshot: {
        present: true,
        scaled: false,
        truncated: false,
        trimmed: false,
        contentWidth: 100,
        contentHeight: 240,
        width: 100,
        height: 240
      },
      pdf: { present: true, afterCollection: true }
    })
    expect(CaptureInventorySchema.safeParse(artifacts.inventory).success).toBe(true)
    expect(ScrollToLoadRecordSchema.safeParse(artifacts.scrollToLoad).success).toBe(true)
    expect(sent().filter((name) => name !== 'finished loads')).toEqual([
      'Page.createIsolatedWorld',
      'content type',
      'Birdbrain nodes',
      'Page.getNavigationHistory',
      'Page.getLayoutMetrics',
      'device pixel ratio',
      'Page.captureScreenshot',
      'Page.captureSnapshot',
      'page text',
      'Page.printToPDF',
      'Birdbrain nodes',
      'Page.getNavigationHistory'
    ])
  })

  // The main process's clock, at the cut: once the page is shown to be clean and to have the admitted
  // address, and before the first artifact.
  it('is timed at the cut', async () => {
    const times: Record<string, number> = {}
    for (const name of ['Page.getNavigationHistory', 'Page.getLayoutMetrics']) {
      const answer = answers[name]
      answers[name] = async (params) => {
        const askedAt = Date.now()
        await pause(30)
        // The first of each. The later ones are at the end.
        times[`${name} asked`] ??= askedAt
        times[`${name} answered`] ??= Date.now()
        return answer(params)
      }
    }
    const { capturedAt } = await capture()
    const at = Date.parse(capturedAt)
    expect(at).toBeGreaterThanOrEqual(times['Page.getNavigationHistory answered'])
    expect(at).toBeLessThanOrEqual(times['Page.getLayoutMetrics asked'])
  })

  it('sends every command with a frame tree after it in the same turn', async () => {
    await capture({ scrollToLoad: true })
    expect(turns[0]).toEqual(['Page.getFrameTree'])
    for (const turn of turns.slice(1)) expect(turn).toEqual([turn[0], 'Page.getFrameTree'])
  })

  it('uses every command and script on the list, and no other', async () => {
    await capture({ scrollToLoad: true })
    const listed = [...Object.keys(RELAY_COMMANDS), ...RELAY_SCRIPTS.values()]
    const used = new Set(turns.flat())
    expect([...used, 'Runtime.evaluate'].sort()).toEqual(listed.sort())
  })

  it('waits until no load has finished for the idle time', async () => {
    let polls = 0
    answers['finished loads'] = () => Math.min((polls += 1), 6)
    await capture()
    expect(polls).toBeGreaterThan(6)
    const busy = { ...TIMINGS, networkIdleMs: 1_000, networkIdleMaxMs: 60 }
    polls = 0
    answers['finished loads'] = () => (polls += 1)
    await capture({ timings: busy })
    expect(polls).toBeGreaterThan(1)
  })
})

describe('the screenshot', () => {
  // Amendment A1: the browser returns the clip's size times its scale times the ratio.
  it.each([1.25, 1.5, 2])('has the CSS content size at a ratio of %d', async (ratio) => {
    page.ratio = ratio
    const { screenshot, inventory } = await capture()
    expect(clips).toEqual([{ width: 100, height: 240, scale: 1 / ratio }])
    expect(await sharp(screenshot).metadata()).toMatchObject({ width: 100, height: 240 })
    expect(inventory.screenshot).toMatchObject({ scaled: false, truncated: false, width: 100 })
  })

  it('covers the whole page when the browser zooms it', async () => {
    page.ratio = 3
    page.zoom = 1.5
    const { inventory } = await capture()
    expect(clips).toEqual([{ width: 150, height: 360, scale: 1 / 3 }])
    expect(inventory.screenshot).toMatchObject({ contentWidth: 100, width: 100, height: 240 })
  })

  it('is scaled only by the renderer’s own factor', async () => {
    page.ratio = 2
    page.size = { width: 32_768, height: 40 }
    const { inventory } = await capture()
    expect(clips).toEqual([{ width: 32_768, height: 40, scale: 0.25 }])
    expect(inventory.screenshot).toMatchObject({
      scaled: true,
      contentWidth: 32_768,
      width: 16_384,
      height: 20
    })
  })

  it('stops at the cap and says so', async () => {
    page.size = { width: 10, height: 20_000 }
    expect((await capture()).inventory.screenshot).toMatchObject({
      truncated: true,
      contentHeight: 20_000,
      height: 16_384
    })
  })

  it.each<[string, string, () => unknown]>([
    ['the command fails', 'Page.captureScreenshot', () => Promise.reject(new Error('No frame'))],
    ['the answer is no image', 'Page.captureScreenshot', () => ({ data: 'AAAA' })],
    [
      'it is over the size limit',
      'Page.captureScreenshot',
      async () => ({
        data: Buffer.concat([await png(100, 240), Buffer.alloc(MAX_SCREENSHOT_SIZE)]).toString(
          'base64'
        )
      })
    ],
    [
      'it is not as wide as the page',
      'Page.captureScreenshot',
      async () => ({ data: (await png(97, 240)).toString('base64') })
    ],
    [
      'the zoom is unknown',
      'Page.getLayoutMetrics',
      () => ({ cssContentSize: { x: 0, y: 0, ...page.size } })
    ],
    ['the ratio is not a number', 'device pixel ratio', () => null],
    ['the ratio is zero', 'device pixel ratio', () => 0]
  ])('is absent as failed when %s, and the rest is taken', async (_what, name, answer) => {
    answers[name] = answer
    const { screenshot, inventory, pdf, errors } = await capture()
    expect(screenshot).toBeUndefined()
    expect(inventory.screenshot).toEqual({ present: false, reason: 'failed' })
    expect(inventory.pdf).toEqual({ present: true, afterCollection: true })
    expect(pdf).toBeDefined()
    expect(errors).toEqual([expect.any(Error)])
  })

  it('is absent as failed when nothing shows which document it is of', async () => {
    failTreeBeside('Page.captureScreenshot')
    const { screenshot, inventory, errors } = await capture()
    expect(screenshot).toBeUndefined()
    expect(inventory.screenshot).toEqual({ present: false, reason: 'failed' })
    expect(String(errors)).toContain('No frame tree')
  })

  it('is absent as turned-off with the setting off, and the page is not asked for one', async () => {
    const { screenshot, inventory, pdf, errors } = await capture({ captureScreenshots: false })
    expect(screenshot).toBeUndefined()
    expect(inventory.screenshot).toEqual({ present: false, reason: 'turned-off' })
    expect(CaptureInventorySchema.safeParse(inventory).success).toBe(true)
    expect(sent()).not.toContain('Page.captureScreenshot')
    expect(pdf).toBeDefined()
    expect(errors).toEqual([])
  })

  it('is absent with the PDF when the page gives no size', async () => {
    answers['Page.getLayoutMetrics'] = () => ({})
    const { inventory, errors } = await capture()
    expect(inventory.screenshot).toEqual({ present: false, reason: 'failed' })
    expect(inventory.pdf).toEqual({ present: false, reason: 'failed' })
    expect(sent()).not.toContain('Page.printToPDF')
    expect(errors).toHaveLength(2)
  })
})

describe('the PDF', () => {
  it.each<[string, () => unknown]>([
    ['the print fails', () => Promise.reject(new Error('Printing failed'))],
    ['the print is empty', () => ({ data: '' })]
  ])('is absent as failed when %s', async (_what, answer) => {
    answers['Page.printToPDF'] = answer
    const { pdf, inventory, errors } = await capture()
    expect(pdf).toBeUndefined()
    expect(inventory.pdf).toEqual({ present: false, reason: 'failed' })
    expect(inventory.screenshot.present).toBe(true)
    expect(errors).toEqual([expect.any(Error)])
  })

  it('is absent as failed when the page is over the height limit, and is not asked for', async () => {
    page.size = { width: 10, height: MAX_PDF_CONTENT_HEIGHT_PX }
    expect((await capture()).pdf).toBeDefined()
    turns = []
    page.size.height += 1
    const { pdf, inventory, errors } = await capture()
    expect(pdf).toBeUndefined()
    expect(inventory.pdf).toEqual({ present: false, reason: 'failed' })
    expect(errors).toEqual([expect.objectContaining({ code: 'PDF_TOO_TALL' })])
    expect(sent()).not.toContain('Page.printToPDF')
  })
})

describe('Scroll-to-load', () => {
  it('runs without lifting a scroll lock, and records where it ended', async () => {
    expect((await capture({ scrollToLoad: true })).scrollToLoad).toEqual({
      requested: true,
      ran: true,
      outcome: 'nothing-to-scroll',
      scrollLockLifted: false
    })
    expect(sent().filter((name) => name.startsWith('scroll'))).toEqual([
      'scroll step',
      'scroll reset'
    ])
  })

  it('comes before the wait for quiet, so the cut follows what it made the page load', async () => {
    await capture({ scrollToLoad: true })
    const order = sent()
    const polled = order.indexOf('finished loads')
    expect(polled).toBeGreaterThan(order.indexOf('scroll reset'))
    expect(polled).toBeLessThan(order.indexOf('Birdbrain nodes'))
  })

  // 32,000,000 pixels over the window's width.
  it.each([
    [2_000, 16_000, 'height-cap'],
    [2_000, 15_999, 'time-budget'],
    [1_000, 16_000, 'time-budget']
  ])('at %d px wide and %d px tall ends by the %s', async (width, height, outcome) => {
    page.size.width = width
    page.scripts['scroll step'] = { y: 0, height, viewportHeight: 100 }
    const timings = { ...TIMINGS, scrollMaxMs: 100 }
    const { scrollToLoad } = await capture({ scrollToLoad: true, timings })
    expect(scrollToLoad).toMatchObject({ outcome, endHeight: height })
  })

  it.each<[string, string, () => unknown]>([
    ['a step fails', 'scroll step', () => Promise.reject(new Error('No context'))],
    ['a step gives no answer', 'scroll step', () => undefined],
    ['the window has no width', 'Page.getLayoutMetrics', () => ({})]
  ])('abandons the Capture when %s', async (_what, name, answer) => {
    answers[name] = answer
    await expect(capture({ scrollToLoad: true })).rejects.toThrow()
    expect(sent()).not.toContain('Page.captureSnapshot')
  })
})

describe('an abandoned Capture', () => {
  const changed = { code: 'CAPTURE_ABANDONED' }

  // The new page can choose what a script returns once the context number is its own.
  it.each([
    'Page.createIsolatedWorld',
    'content type',
    'finished loads',
    'Birdbrain nodes',
    'Page.getNavigationHistory',
    'Page.getLayoutMetrics',
    'device pixel ratio',
    'Page.captureScreenshot',
    'Page.captureSnapshot',
    'page text',
    'Page.printToPDF'
  ])('is one whose tab had left the page by the answer to %s', async (name) => {
    leaveDuring(name)
    await expect(capture()).rejects.toMatchObject(changed)
  })

  it('discards what a script returned from another page', async () => {
    leaveDuring('Birdbrain nodes', 3)
    await expect(capture()).rejects.toMatchObject(changed)
    expect(sent().at(-1)).toBe('Birdbrain nodes')
  })

  it('sends nothing more, even to put the scroll position back', async () => {
    leaveDuring('scroll step', { y: 0, height: 900, viewportHeight: 100 })
    await expect(capture({ scrollToLoad: true })).rejects.toMatchObject(changed)
    expect(sent().at(-1)).toBe('scroll step')
  })

  it('names the change, not the command that failed for it', async () => {
    answers['Page.captureSnapshot'] = () => {
      page.loaderId = 'L2'
      throw new Error('Cannot take a snapshot')
    }
    await expect(capture()).rejects.toMatchObject(changed)
  })

  it.each([undefined, ''])('is one whose browser names no document: %j', async (loaderId) => {
    page.loaderId = loaderId as string
    await expect(capture()).rejects.toThrow('names no document')
  })

  it('is one whose page is not the one that was admitted', async () => {
    page.url = 'https://example.test/other'
    await expect(capture()).rejects.toMatchObject(changed)
    expect(sent()).not.toContain('Page.captureScreenshot')
    page.url = `${ADDRESS}/#top`
    expect((await capture()).url).toBe(`${ADDRESS}/#top`)
  })

  // An app can show another view by the fragment alone.
  it.each(['https://example.test/crew/2', `${ADDRESS}#/ledger`])(
    'is one whose address changed without a new document: %s',
    async (address) => {
      answers['Page.printToPDF'] = () => {
        page.url = address
        return { data: 'JVBERg==' }
      }
      await expect(capture()).rejects.toMatchObject(changed)
    }
  )

  // Nothing shows then which document the answer came from.
  it.each(['Page.createIsolatedWorld', 'Birdbrain nodes', 'Page.captureSnapshot', 'page text'])(
    'is one whose frame tree failed beside the answer to %s',
    async (name) => {
      failTreeBeside(name)
      await expect(capture()).rejects.toThrow('No frame tree')
    }
  )

  it.each([
    ['before the first artifact', 1],
    ['after the last', 2]
  ])('is one with a Birdbrain node on the page %s', async (_when, found) => {
    let checks = 0
    answers['Birdbrain nodes'] = () => ((checks += 1) === found ? 1 : 0)
    await expect(capture()).rejects.toMatchObject({ code: 'BIRDBRAIN_UI_ON_PAGE' })
    expect(sent().includes('Page.printToPDF')).toBe(found === 2)
  })

  it('is one whose check for Birdbrain nodes gave no number', async () => {
    answers['Birdbrain nodes'] = () => ({})
    await expect(capture()).rejects.toThrow('Birdbrain')
  })

  it('is one of a PDF in the browser’s viewer', async () => {
    page.scripts['content type'] = 'application/pdf'
    await expect(capture()).rejects.toMatchObject({
      code: 'PDF_NOT_CAPTURED',
      message: 'A PDF cannot be captured this way yet.'
    })
    expect(sent()).toEqual(['Page.createIsolatedWorld', 'content type'])
  })

  it.each<[string, () => unknown]>([
    ['fails', () => Promise.reject(new Error('Out of memory'))],
    ['is empty', () => ({ data: '' })],
    ['is missing', () => ({})]
  ])('is one whose MHTML %s', async (_what, answer) => {
    answers['Page.captureSnapshot'] = answer
    await expect(capture()).rejects.toThrow()
    expect(sent()).not.toContain('Page.printToPDF')
  })

  it('is one whose page text did not come', async () => {
    answers['page text'] = () => ({})
    await expect(capture()).rejects.toThrow('text')
  })
})
