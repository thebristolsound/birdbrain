// @vitest-environment node
// Relay sessions in the pinned Chrome for Testing, with the built Companion loaded, against the
// real Capture Server (#2379), and the capture engine over them (#2380). `pnpm build:extension` has
// to have run. The Companion knows one address, so this suite takes the app's own port and fails
// when a running Birdbrain holds it.
//
// Run it with `pnpm test:real-browser <this file>`. It clicks and types with xdotool, because the
// debugging bar and the developer tools are the browser's own and no page can reach them.
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { execFileSync } from 'child_process'
import { existsSync, mkdtempSync, readdirSync, rmSync } from 'fs'
import { createServer, type Server } from 'http'
import type { AddressInfo } from 'net'
import { tmpdir } from 'os'
import { join } from 'path'
import { chromium, type BrowserContext, type Page, type Worker } from '@playwright/test'
import sharp from 'sharp'
import {
  captureThroughCompanion,
  type CompanionArtifacts,
  type CompanionCaptureInput
} from '@main/services/companionCapture'
import { createCaptureLifecycle } from '@main/services/captureLifecycle'
import { startCaptureServer, stopCaptureServer } from '@main/services/captureServer'
import { createPairingService, type PairingService } from '@main/services/companionPairing'
import { createCompanionRelay, type CompanionRelay } from '@main/services/companionRelay'
import { listCaptures } from '@main/services/db/captureRepo'
import { createCase } from '@main/services/db/caseRepo'
import { closeDatabase, initDatabase } from '@main/services/db/core'
import { getManifestHead } from '@main/services/manifest'
import { walkMhtml } from '@main/services/mhtmlDecoder'
import { createSelectorLifecycle } from '@main/services/selectorLifecycle'
import { createSessionService } from '@main/services/session'
import { initSettings } from '@main/services/settings'
import { initStorage } from '@main/services/storage'
import { CAPTURE_SERVER_PORT, COMPANION_EXTENSION_ID } from '@shared/constants'
import {
  RELAY_COMMANDS_MS,
  RELAY_OPTIONAL_MS,
  type RelayCommand,
  type RelayResult
} from '@shared/companionRelay'
import { scriptedApp, type ScriptedTurn } from '../../../helpers/companionRelay'
import {
  NEVER_SENT,
  PINNED_BROWSER,
  realBrowserSkipReason
} from '../../../helpers/launchedBrowserSuite'

const EXTENSION = join(__dirname, '../../../../extension/dist')
const skipReason = realBrowserSkipReason()
if (skipReason) console.warn(`[relay suite] skipped: ${skipReason}`)

const PIXEL = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==',
  'base64'
)
const PDF = `%PDF-1.4
1 0 obj<</Type/Catalog/Pages 2 0 R>>endobj
2 0 obj<</Type/Pages/Kids[3 0 R]/Count 1>>endobj
3 0 obj<</Type/Page/Parent 2 0 R/MediaBox[0 0 200 200]>>endobj
trailer<</Root 1 0 R>>`

// The browser's own globals, for the functions that run in it. This file typechecks without the DOM.
declare const window: Record<
  'innerWidth' | 'innerHeight' | 'outerWidth' | 'outerHeight' | 'devicePixelRatio',
  number
> & {
  addEventListener: (type: 'resize', heard: () => void, options: { once: true }) => void
  location: { hash: string }
}
declare const document: {
  body: { append: (node: object) => void }
  documentElement: { clientWidth: number }
  createElement: (tag: 'div') => { setAttribute: (name: string, value: string) => void }
  querySelector: (selector: string) => { firstChild: { nodeValue: string }; remove: () => void }
}
declare const chrome: {
  tabs: {
    query: (query: { active: true; lastFocusedWindow: true }) => Promise<{ id: number }[]>
    sendMessage: (tabId: number, message: object) => Promise<unknown>
    update: (tabId: number, change: { url: string }) => Promise<unknown>
    setZoom: (factor: number) => Promise<void>
  }
  debugger: { detach: (target: { tabId: number }) => Promise<void> }
  storage: { local: { get: (key: string) => Promise<Record<string, unknown>> } }
}

const TITLE = 'Invented crew list'
// A page 1,463 px tall under a header that stays in view, with a foot of its own colour at the end.
const LONG_PAGE_HEIGHT = 1_463
const LONG_PAGE = `<title>${TITLE}</title><style>body { margin: 0; background: #fff }
  header { position: fixed; top: 0; width: 100%; height: 20px; background: #f00 }
  nav { position: sticky; top: 20px; height: 20px; background: #00f }
  main { height: 1443px; padding-top: 20px; box-sizing: border-box }
  footer { height: 20px; background: #0f0 }</style>
  <header></header><main><nav></nav>Deck, engine, galley</main><footer></footer>`
// A page that adds a screenful, and then an image, each time its end comes into view.
const GROWING_PAGE = `<title>${TITLE}</title><style>p { height: 600px }</style><p>Watch 1</p><i>.</i>
  <script>let watch = 1
    new IntersectionObserver(([end]) => {
      if (!end.isIntersecting || watch === 4) return
      const more = document.createElement('p')
      more.innerHTML = 'Watch ' + ++watch + '<img src="/slow.png?' + watch + '">'
      end.target.before(more)
    }).observe(document.querySelector('i'))</script>`
// The last image comes after the scroll loop has ended, which is 3 s from the last growth (three
// steps that find nothing new, and the pauses around them), and before the page could count as
// quiet, 1.2 s later. Only the wait after the loop can see it.
const LAST_IMAGE = '/slow.png?4'
const LAST_IMAGE_MS = 3_700
const LEDGER = `<title>${TITLE}</title><style>body { margin: 0; font-size: 40px }</style>
  <p>alice has 5 coins</p>`
const NAVIGATION_HISTORY: RelayCommand = { id: 1, method: 'Page.getNavigationHistory', params: {} }
const FRAME_TREE: RelayCommand = { id: 1, method: 'Page.getFrameTree', params: {} }
const makeWorld = ([{ result }]: RelayResult[]): RelayCommand[] => {
  const { frameTree } = result as { frameTree: { frame: { id: string } } }
  return [{ id: 2, method: 'Page.createIsolatedWorld', params: { frameId: frameTree.frame.id } }]
}

const evaluate = (params: Record<string, unknown>): RelayCommand => ({
  id: 3,
  method: 'Runtime.evaluate',
  params: { returnByValue: true, ...params }
})
const runScript = ([{ result }]: RelayResult[]): RelayCommand[] => {
  const { executionContextId } = result as { executionContextId: number }
  return [evaluate({ expression: 'devicePixelRatio', contextId: executionContextId })]
}

interface Report {
  ended: string
  detail?: string
  url?: string
  title?: string
  sent: string[]
}

type App = ReturnType<typeof scriptedApp>
const closedFor = ({ received }: App): unknown =>
  received.find(({ kind }) => kind === 'close')?.body.reason
const resultsOf = ({ received }: App, step: number): RelayResult[] =>
  received.filter(({ kind }) => kind === 'step')[step].body.results as RelayResult[]

const pause = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms))

const until = async (what: string, met: () => boolean | Promise<boolean>): Promise<void> => {
  for (let tries = 0; tries < 100; tries += 1) {
    if (await met()) return
    await pause(100)
  }
  throw new Error(`Not in ten seconds: ${what}`)
}

describe.skipIf(skipReason !== null)('the relay in Chrome for Testing', () => {
  let tempDir: string
  let caseId: string
  let pairing: PairingService
  let ownRelay: CompanionRelay
  let relay: CompanionRelay
  let site: Server
  let url: string
  let context: BrowserContext
  let worker: Worker
  let page: Page
  let secret: string

  beforeAll(async () => {
    if (!existsSync(join(EXTENSION, 'background.js'))) {
      throw new Error('No built extension: run pnpm build:extension')
    }
    tempDir = mkdtempSync(join(tmpdir(), 'birdbrain-relay-'))
    await initDatabase(':memory:')
    initStorage(join(tempDir, 'captures'))
    initSettings(tempDir)
    const selectorLifecycle = createSelectorLifecycle({ emitRematched: () => {} })
    const sessionService = createSessionService()
    const captureLifecycle = createCaptureLifecycle({ selectorLifecycle, sessionService })
    caseId = createCase({ name: 'Invented case' }).id
    sessionService.activateCase(caseId)
    pairing = createPairingService()
    ownRelay = createCompanionRelay({ pairing })
    await startCaptureServer(
      {
        selectorLifecycle,
        captureLifecycle,
        sessionService,
        pairing,
        token: 'relay-suite',
        relay: {
          open: (text, proof) => relay.open(text, proof),
          step: (text, proof) => relay.step(text, proof),
          close: (text, proof) => relay.close(text, proof)
        }
      },
      CAPTURE_SERVER_PORT
    )

    site = createServer(({ url: path, headers: { host } }, response) => {
      const image = path?.startsWith('/slow.png')
      response.setHeader(
        'Content-Type',
        path === '/list.pdf' ? 'application/pdf' : image ? 'image/png' : 'text/html'
      )
      if (path === '/list.pdf') response.end(PDF)
      else if (path === '/long') response.end(LONG_PAGE)
      else if (path === '/growing') response.end(GROWING_PAGE)
      else if (path === '/ledger') response.end(LEDGER)
      else if (path === '/framed') {
        const other = host!.replace('127.0.0.1', 'localhost')
        response.end(`<title>${TITLE}</title><p>Deck</p><iframe src="//${other}/crew"></iframe>`)
      } else if (image) {
        setTimeout(() => response.end(PIXEL), path === LAST_IMAGE ? LAST_IMAGE_MS : 600)
      } else response.end(`<title>${TITLE}</title><h1>${TITLE}</h1>`)
    })
    await new Promise<void>((resolve) => site.listen(0, '127.0.0.1', resolve))
    url = `http://127.0.0.1:${(site.address() as AddressInfo).port}/crew`

    ;({ context, worker } = await openBrowser('browser'))
    secret = await worker.evaluate(async () => {
      const { birdbrainPairing } = await chrome.storage.local.get('birdbrainPairing')
      return (birdbrainPairing as { secret: string }).secret
    })
  }, 60_000)

  /** A paired browser with the Companion, on a profile of its own. */
  async function openBrowser(profile: string, ...more: string[]) {
    const env = { ...process.env } as Record<string, string>
    for (const name of ['ELECTRON_RUN_AS_NODE', 'WAYLAND_DISPLAY', 'XDG_SESSION_TYPE']) {
      delete env[name]
    }
    const opened = await chromium.launchPersistentContext(join(tempDir, profile), {
      executablePath: PINNED_BROWSER!,
      headless: false,
      viewport: null,
      env,
      ignoreDefaultArgs: ['--disable-extensions'],
      args: [
        `--disable-extensions-except=${EXTENSION}`,
        `--load-extension=${EXTENSION}`,
        '--disable-field-trial-config',
        '--window-position=0,0',
        '--window-size=640,480',
        ...more
      ]
    })
    const background = opened.serviceWorkers()[0] ?? (await opened.waitForEvent('serviceworker'))
    expect(new URL(background.url()).host).toBe(COMPANION_EXTENSION_ID)

    const options = await opened.newPage()
    await options.goto(`chrome-extension://${COMPANION_EXTENSION_ID}/options.html`)
    expect(await relayCheck(background)).toMatchObject({ ended: 'not_paired', sent: [] })
    await options.getByLabel('Pairing code').fill(pairing.showCode().code!.digits)
    await options.getByText(/^Paired with Birdbrain on this computer since/).waitFor()
    await options.close()
    return { context: opened, worker: background }
  }

  afterAll(async () => {
    await context?.close()
    site?.close()
    await stopCaptureServer()
    closeDatabase()
    if (tempDir) rmSync(tempDir, { recursive: true, force: true })
  })

  beforeEach(async () => {
    relay = ownRelay
    page = await context.newPage()
    await page.goto(url)
    await page.bringToFront()
  })

  afterEach(async () => {
    // Whatever ended the session, the Companion holds no debugger on the tab after it.
    await expect(
      worker.evaluate(async () => {
        const [tab] = await chrome.tabs.query({ active: true, lastFocusedWindow: true })
        await chrome.debugger.detach({ tabId: tab.id })
      })
    ).rejects.toThrow('Debugger is not attached')
    await page.close()
  })

  /** Runs one session on the tab in front, as the service worker's console does. No session may send a
   *  command that returns a cookie value. */
  async function relayCheck(from = worker): Promise<Report> {
    const report = await from.evaluate(() =>
      (globalThis as unknown as { relayCheck: () => Promise<Report> }).relayCheck()
    )
    for (const method of NEVER_SENT) expect(report.sent).not.toContain(method)
    return report
  }

  /** Has the paired app send these commands, a list for each turn, whatever they are. */
  function script(...turns: ScriptedTurn[]) {
    const app = scriptedApp(() => secret, turns)
    relay = app
    return app
  }

  /** A session whose script waits, because the page's own thread is busy. */
  async function heldSession() {
    const app = script([FRAME_TREE], makeWorld, runScript)
    const { step } = app
    let steps = 0
    app.step = async (text, proof) => {
      steps += 1
      if (steps === 2) {
        await page.evaluate(() => {
          setTimeout(() => {
            const end = Date.now() + 8_000
            while (Date.now() < end);
          })
        })
        await pause(300)
      }
      return step(text, proof)
    }
    const report = relayCheck()
    await until('the session waits on the page', () => app.received.length === 3)
    await pause(500)
    return { closedFor: () => closedFor(app), report }
  }

  /** Loads the page at this path in the tab in front. */
  async function visit(path: string, tab = page): Promise<string> {
    const address = new URL(path, url).href
    await tab.goto(address)
    await tab.bringToFront()
    return address
  }

  /**
   * Takes one Capture of the tab in front. `before` runs once, when the app has answered with the
   * command it names and the browser does not have it yet.
   */
  async function capture(
    input: Partial<CompanionCaptureInput> & { url: string },
    before?: [command: string, act: () => Promise<unknown>],
    from = worker
  ): Promise<{ report: Report; taken: Promise<CompanionArtifacts> }> {
    let taken: Promise<CompanionArtifacts> | undefined
    const app = createCompanionRelay({
      pairing,
      task: async (client) => {
        taken = captureThroughCompanion({
          client,
          scrollToLoad: false,
          captureScreenshots: true,
          ...input
        })
        const { url: address, title } = await taken
        return { url: address, title }
      }
    })
    let waiting = before
    relay = {
      ...app,
      step: async (text, proof) => {
        const answer = await app.step(text, proof)
        if (waiting && answer?.text.includes(`"${waiting[0]}"`)) {
          const [, act] = waiting
          waiting = undefined
          await act()
        }
        return answer
      }
    }
    return { report: await relayCheck(from), taken: taken! }
  }

  /** The colours down the picture's left edge, each with the row it starts on. */
  async function edgeOf(png: Buffer | undefined): Promise<[number, string][]> {
    const { data, info } = await sharp(png)
      .removeAlpha()
      .raw()
      .toBuffer({ resolveWithObject: true })
    const edge: [number, string][] = []
    for (let y = 0; y < info.height; y += 1) {
      const at = y * info.width * 3
      const colour = data.subarray(at, at + 3).toString('hex')
      if (colour !== edge.at(-1)?.[1]) edge.push([y, colour])
    }
    return edge
  }

  /** That the picture is the long page: each header once, at the top, and the foot at the end. */
  async function expectLongPage({ screenshot, inventory }: CompanionArtifacts): Promise<void> {
    const edge = (await edgeOf(screenshot)).filter(([, c]) => /^(ff0000|0000ff|00ff00)$/.test(c))
    expect(edge.map(([, colour]) => colour)).toEqual(['ff0000', '0000ff', '00ff00'])
    // A fractional zoom or ratio blends the row between two colours.
    const rows = [0, 20, LONG_PAGE_HEIGHT - 20]
    edge.forEach(([row], i) => expect(Math.abs(row - rows[i])).toBeLessThanOrEqual(1))
    expect(inventory.screenshot).toMatchObject({ present: true, scaled: false, truncated: false })
  }

  // What the browser makes anew on every save.
  const withoutIds = (mhtml: Buffer): string =>
    mhtml
      .toString('utf8')
      .replace(/^Date: .*$|MultipartBoundary--\w+|[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}/gm, '')

  it('attaches, reads the address and title, detaches, and stores nothing', async () => {
    const files = () =>
      readdirSync(tempDir, { recursive: true })
        .map(String)
        .filter((name) => !name.startsWith('browser'))
    const before = files()
    const head = getManifestHead(caseId)
    expect(await relayCheck()).toEqual({
      ended: 'finished',
      url,
      title: TITLE,
      sent: ['Page.getNavigationHistory']
    })
    expect(files()).toEqual(before)
    expect(listCaptures(caseId)).toEqual([])
    expect(getManifestHead(caseId)).toEqual(head)
  })

  // The app here holds the pairing, so the list alone is what stops it.
  describe('an app that asks for more', () => {
    it('runs the listed script in the isolated world of this session', async () => {
      const app = script([FRAME_TREE], makeWorld, runScript)
      expect((await relayCheck()).ended).toBe('finished')
      expect(resultsOf(app, 2)).toMatchObject([
        { result: { result: { type: 'number', value: 1 } } }
      ])
    })

    it.each([
      ['a command that is not listed', { id: 2, method: 'Network.getAllCookies', params: {} }],
      ['a script that is not listed', evaluate({ expression: 'document.cookie', contextId: 1 })],
      ['the listed script in the page’s own world', evaluate({ expression: 'devicePixelRatio' })],
      [
        'the listed script in a world it did not make',
        evaluate({ expression: 'devicePixelRatio', contextId: 1 })
      ]
    ])('is refused %s', async (_what, command) => {
      const app = script([NAVIGATION_HISTORY, command])
      expect(await relayCheck()).toMatchObject({
        ended: 'command_refused',
        sent: ['Page.getNavigationHistory']
      })
      expect(closedFor(app)).toBe('command_refused')
    })
  })

  // A7: Chrome reports no detach for this.
  it('ends when the tab navigates during a command', async () => {
    const { closedFor, report } = await heldSession()
    await worker.evaluate(
      async (elsewhere) => {
        const [tab] = await chrome.tabs.query({ active: true, lastFocusedWindow: true })
        await chrome.tabs.update(tab.id, { url: elsewhere })
      },
      url.replace('127.0.0.1', 'localhost')
    )
    expect(await report).toEqual({
      ended: 'navigated',
      detail: 'Inspected target navigated or closed',
      sent: ['Page.getFrameTree', 'Page.createIsolatedWorld', 'Runtime.evaluate']
    })
    expect(closedFor()).toBe('navigated')
  })

  // A3: the bar has two buttons, and Chrome gives the same reason for both. The close button is at
  // the bar's right end. Cancel follows the bar's text, so where it is depends on the font: the
  // clicks go left from the close button until one lands.
  it.each([
    ['the close button', [31]],
    ['Cancel', Array.from({ length: 12 }, (_, step) => 70 + 20 * step)]
  ])('ends when the Operator presses %s', async (_button, fromRight) => {
    const bar = await page.evaluate(() => ({
      right: window.outerWidth,
      middle: window.outerHeight - window.innerHeight + 28
    }))
    const { closedFor, report } = await heldSession()
    let over = false
    void report.then(() => (over = true))
    for (const distance of fromRight) {
      if (over) break
      const at = [bar.right - distance, bar.middle].map(String)
      execFileSync('xdotool', ['mousemove', ...at, 'click', '1'])
      await pause(300)
    }
    expect(over, 'the session ended on a click').toBe(true)
    expect((await report).ended).toBe('canceled_by_user')
    expect(closedFor()).toBe('canceled_by_user')
  })

  it('goes on when the developer tools open', async () => {
    const width = await page.evaluate(() => window.innerWidth)
    const app = script([NAVIGATION_HISTORY], [NAVIGATION_HISTORY])
    const { step } = app
    app.step = async (text, proof) => {
      app.step = step
      execFileSync('xdotool', ['key', 'F12'])
      await until(
        'the developer tools are open',
        async () => (await page.evaluate(() => window.innerWidth)) !== width
      )
      return step(text, proof)
    }
    expect(await relayCheck()).toMatchObject({
      ended: 'finished',
      sent: ['Page.getNavigationHistory', 'Page.getNavigationHistory']
    })
  })

  describe('a Capture', () => {
    it('takes the picture, the saved page, the text and the PDF, and stores nothing', async () => {
      const address = await visit('/long')
      const { report, taken } = await capture({ url: address })
      const artifacts = await taken
      expect(report).toMatchObject({ ended: 'finished', url: address, title: TITLE })
      expect(artifacts).toMatchObject({ url: address, title: TITLE, errors: [] })
      expect(artifacts.text.trim()).toBe('Deck, engine, galley')
      expect(artifacts.mhtml.toString('utf8')).toContain('Deck, engine, galley')
      expect(artifacts.pdf?.toString('latin1', 0, 5)).toBe('%PDF-')
      await expectLongPage(artifacts)
      expect(artifacts.inventory.screenshot).toMatchObject({ contentHeight: LONG_PAGE_HEIGHT })
      expect(listCaptures(caseId)).toEqual([])
    })

    // The browser's own zoom is part of `devicePixelRatio`, and the clip has to follow it.
    it.each([1.25, 0.8])('takes the whole page at a zoom of %d', async (zoom) => {
      const address = await visit('/long')
      await worker.evaluate((factor) => chrome.tabs.setZoom(factor), zoom)
      try {
        const { taken } = await capture({ url: address })
        const artifacts = await taken
        await expectLongPage(artifacts)
        const { contentWidth, width } = artifacts.inventory.screenshot as Record<string, unknown>
        expect(Math.abs(Number(contentWidth) - Number(width))).toBeLessThanOrEqual(1)
      } finally {
        await worker.evaluate(() => chrome.tabs.setZoom(1))
      }
    })

    // The two Captures take about nine seconds on an idle machine, nearly all of it the waits a
    // Capture makes: half a second after each scroll step, and then for the page to be quiet.
    it('scrolls when asked, and waits for what the page loads then', async () => {
      const address = await visit('/growing')
      const still = await (await capture({ url: address })).taken
      expect(still.text).not.toContain('Watch 4')
      const { scrollToLoad, text, mhtml, inventory } = await (
        await capture({ url: address, scrollToLoad: true })
      ).taken
      expect(scrollToLoad).toMatchObject({
        requested: true,
        ran: true,
        outcome: 'stopped-growing',
        scrollLockLifted: false
      })
      expect(text).toContain('Watch 4')
      // The address alone would prove nothing, because the saved page names an image that never came.
      const images: string[] = []
      walkMhtml(mhtml, ({ contentLocation, contentType, bodyStart, bodyEnd }) => {
        if (!contentLocation?.endsWith(LAST_IMAGE)) return
        expect(contentType).toBe('image/png')
        images.push(mhtml.toString('latin1', bodyStart, bodyEnd).replace(/\s/g, ''))
      })
      expect(images).toEqual([PIXEL.toString('base64')])
      expect(inventory.screenshot).toMatchObject({ contentHeight: scrollToLoad.endHeight })
    }, 60_000)

    it('is abandoned when the tab moves to another page between two commands', async () => {
      const address = await visit('/long')
      const elsewhere = url.replace('127.0.0.1', 'localhost')
      const { taken } = await capture({ url: address }, [
        'Page.captureSnapshot',
        () => page.goto(elsewhere)
      ])
      await expect(taken).rejects.toMatchObject({ code: 'CAPTURE_ABANDONED' })
    })

    it('is abandoned when the page changes the end of its own address', async () => {
      const address = await visit('/long')
      const { taken } = await capture({ url: address }, [
        'Page.captureSnapshot',
        () => page.evaluate(() => void (window.location.hash = '#/ledger'))
      ])
      await expect(taken).rejects.toMatchObject({ code: 'CAPTURE_ABANDONED' })
    })

    it('is abandoned when a Birdbrain node is on the page', async () => {
      const address = await visit('/long')
      await page.evaluate(() => {
        const toast = document.createElement('div')
        toast.setAttribute('data-birdbrain-ui', 'capture-toast')
        document.body.append(toast)
      })
      const { taken } = await capture({ url: address })
      await expect(taken).rejects.toMatchObject({ code: 'BIRDBRAIN_UI_ON_PAGE' })
    })

    // The Companion's own marks, in a real browser: jsdom has no such highlights.
    it('is abandoned while a Selector is highlighted, which leaves the page its nodes', async () => {
      const address = await visit('/ledger')
      const kept = await page.evaluateHandle(() => document.querySelector('p').firstChild)
      const tell = (message: object) =>
        worker.evaluate(async (message) => {
          const [tab] = await chrome.tabs.query({ active: true, lastFocusedWindow: true })
          return chrome.tabs.sendMessage(tab.id, message)
        }, message)
      const underline = async (png?: Buffer) =>
        (await edgeOf(png)).filter(([, colour]) => colour === 'f59e0b').length

      const selector = { id: 'selector-1', pattern: 'alice', isRegex: false, enabled: true }
      const selectors = [{ caseId, caseName: 'Invented case', selectors: [selector] }]
      expect(await tell({ type: 'CHECK_SELECTORS', selectors })).toHaveLength(1)
      expect(await underline(await page.screenshot())).toBe(1)

      // Without its style, the highlight is all that is left of Birdbrain's.
      await page.evaluate(() => document.querySelector('style[data-birdbrain-highlight]').remove())
      const { taken } = await capture({ url: address })
      await expect(taken).rejects.toMatchObject({ code: 'BIRDBRAIN_UI_ON_PAGE' })

      await kept.evaluate((node) => void (node.nodeValue = 'alice has 6 coins'))
      expect(await tell({ type: 'CHECK_SELECTORS', selectors })).toHaveLength(1)
      expect(await underline(await page.screenshot())).toBe(1)
      expect(await tell({ type: 'PREPARE_FOR_CAPTURE' })).toEqual({ ok: true })
      const artifacts = await (await capture({ url: address })).taken
      expect(artifacts.text.trim()).toBe('alice has 6 coins')
      expect(artifacts.mhtml.toString()).toContain('alice has 6 coins')
      expect(await underline(artifacts.screenshot)).toBe(0)
    })

    // Amendment A5: `document.contentType` tells the browser's PDF viewer.
    it('is abandoned when the tab shows a PDF', async () => {
      const address = await visit('/list.pdf')
      const { report, taken } = await capture({ url: address })
      await expect(taken).rejects.toMatchObject({ code: 'PDF_NOT_CAPTURED' })
      expect(report.detail).toBe('A PDF cannot be captured this way yet.')
    })

    // The page answers the screenshot after its limit and before the turn's. In a launched browser
    // a later screenshot could then be wrong (#2495); here each Capture attaches anew.
    it('keeps the rest when the screenshot is late, and the next picture is right', async () => {
      const address = await visit('/long')
      const holdScreenshot = () =>
        page.evaluate((ms) => {
          const hold = (): void => {
            const end = Date.now() + ms
            while (Date.now() < end);
          }
          // The browser resizes the page to take the picture.
          window.addEventListener('resize', hold, { once: true })
        }, RELAY_OPTIONAL_MS + 1_500)
      const { taken } = await capture({ url: address }, ['Page.captureScreenshot', holdScreenshot])
      const { screenshot, inventory, pdf } = await taken
      expect(screenshot).toBeUndefined()
      expect(inventory.screenshot).toEqual({ present: false, reason: 'failed' })
      expect(pdf).toBeDefined()
      await expectLongPage(await (await capture({ url: address })).taken)
    }, 60_000)

    // The frame's own process is busy for longer than a turn, and the print waits for it. When the
    // page's own thread is busy for that long, nothing can answer and the session ends.
    it('keeps the rest when the PDF is late, and the next PDF comes', async () => {
      const address = await visit('/framed')
      const frame = page.frames()[1]
      const holdFrame = async (): Promise<void> => {
        await frame.evaluate((ms) => {
          setTimeout(() => {
            const end = Date.now() + ms
            while (Date.now() < end);
          })
        }, RELAY_COMMANDS_MS + 1_500)
        await pause(300)
      }
      const { taken } = await capture({ url: address }, ['Page.printToPDF', holdFrame])
      const { pdf, inventory, errors } = await taken
      expect(pdf).toBeUndefined()
      expect(inventory.pdf).toEqual({ present: false, reason: 'failed' })
      expect(inventory.screenshot.present).toBe(true)
      expect(String(errors)).toContain(`over ${RELAY_OPTIONAL_MS} ms`)
      await frame.evaluate(() => 'answers again')
      expect((await (await capture({ url: address })).taken).pdf).toBeDefined()
    }, 60_000)

    // Amendment A2. The developer tools draw the window's size over the top right corner of the
    // picture; the left edge, the saved page and the text are the page's own.
    it('completes with the developer tools docked, at the width they leave', async () => {
      const address = await visit('/long')
      const before = await (await capture({ url: address })).taken
      const width = await page.evaluate(() => window.innerWidth)
      execFileSync('xdotool', ['key', 'F12'])
      await until(
        'the developer tools are open',
        async () => (await page.evaluate(() => window.innerWidth)) !== width
      )
      const docked = await (await capture({ url: address })).taken
      await expectLongPage(docked)
      expect(docked.inventory.screenshot).toMatchObject({
        contentWidth: await page.evaluate(() => document.documentElement.clientWidth)
      })
      expect(docked.text).toBe(before.text)
      expect(withoutIds(docked.mhtml)).toBe(withoutIds(before.mhtml))
    })

    // Amendment A1.
    it.each([1.25, 1.5, 2])(
      'has the CSS content size at a display ratio of %d',
      async (ratio) => {
        const other = await openBrowser(`ratio-${ratio}`, `--force-device-scale-factor=${ratio}`)
        try {
          const tab = await other.context.newPage()
          const address = await visit('/long', tab)
          expect(await tab.evaluate(() => window.devicePixelRatio)).toBe(ratio)
          const artifacts = await (await capture({ url: address }, undefined, other.worker)).taken
          await expectLongPage(artifacts)
          const { contentWidth } = artifacts.inventory.screenshot as { contentWidth: number }
          expect(contentWidth).toBeLessThanOrEqual(640)
          expect(artifacts.inventory.screenshot).toMatchObject({
            contentHeight: LONG_PAGE_HEIGHT,
            width: contentWidth
          })
        } finally {
          await other.context.close()
        }
      },
      60_000
    )
  })

  it('opens nothing once the app has removed the pairing', async () => {
    pairing.remove(pairing.state().pairings[0].id)
    expect(await relayCheck()).toMatchObject({ ended: 'not_paired', sent: [] })
  })

  // D4. An app of version 2 stands in here, because both halves of this build speak version 1.
  it('attaches to nothing and asks for a reload when the app speaks another version', async () => {
    await stopCaptureServer()
    const newer = createServer((request, response) => {
      response.statusCode = request.method === 'POST' ? 409 : 200
      response.setHeader('Content-Type', 'application/json')
      response.end(JSON.stringify({ running: true, paired: false, protocol: 2, theme: 'dark' }))
    })
    await new Promise<void>((resolve) => newer.listen(CAPTURE_SERVER_PORT, '127.0.0.1', resolve))
    try {
      expect(await relayCheck()).toMatchObject({ ended: 'protocol_mismatch', sent: [] })
      const popup = await context.newPage()
      await popup.goto(`chrome-extension://${COMPANION_EXTENSION_ID}/popup.html`)
      await popup
        .getByText(
          "The Companion's version does not match Birdbrain. " +
            'Reload Birdbrain Capture at chrome://extensions. Captures are refused until then.'
        )
        .waitFor()
      await popup.close()
    } finally {
      await new Promise((resolve) => {
        newer.close(resolve)
        newer.closeAllConnections()
      })
    }
  })
})
