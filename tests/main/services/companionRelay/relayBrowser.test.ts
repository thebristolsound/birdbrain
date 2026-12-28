// @vitest-environment node
// Relay sessions in the pinned Chrome for Testing, with the built Companion loaded, against the
// real Capture Server (#2379). `pnpm build:extension` has to have run. The Companion knows one
// address, so this suite takes the app's own port and fails when a running Birdbrain holds it.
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
import { createCaptureLifecycle } from '@main/services/captureLifecycle'
import { startCaptureServer, stopCaptureServer } from '@main/services/captureServer'
import { createPairingService, type PairingService } from '@main/services/companionPairing'
import { createCompanionRelay, type CompanionRelay } from '@main/services/companionRelay'
import { listCaptures } from '@main/services/db/captureRepo'
import { createCase } from '@main/services/db/caseRepo'
import { closeDatabase, initDatabase } from '@main/services/db/core'
import { getManifestHead } from '@main/services/manifest'
import { createSelectorLifecycle } from '@main/services/selectorLifecycle'
import { createSessionService } from '@main/services/session'
import { initSettings } from '@main/services/settings'
import { initStorage } from '@main/services/storage'
import { CAPTURE_SERVER_PORT, COMPANION_EXTENSION_ID } from '@shared/constants'
import type { RelayCommand, RelayResult } from '@shared/companionRelay'
import { scriptedApp, type ScriptedTurn } from '../../../helpers/companionRelay'
import {
  NEVER_SENT,
  PINNED_BROWSER,
  realBrowserSkipReason
} from '../../../helpers/launchedBrowserSuite'

const EXTENSION = join(__dirname, '../../../../extension/dist')
const skipReason = realBrowserSkipReason()
if (skipReason) console.warn(`[relay suite] skipped: ${skipReason}`)

// The browser's own globals, for the functions that run in it. This file typechecks without the DOM.
declare const window: Record<'innerWidth' | 'innerHeight' | 'outerWidth' | 'outerHeight', number>
declare const chrome: {
  tabs: {
    query: (query: { active: true; lastFocusedWindow: true }) => Promise<{ id: number }[]>
    update: (tabId: number, change: { url: string }) => Promise<unknown>
  }
  debugger: { detach: (target: { tabId: number }) => Promise<void> }
  storage: { local: { get: (key: string) => Promise<Record<string, unknown>> } }
}

const TITLE = 'Invented crew list'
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
  const commandsSent: string[] = []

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

    site = createServer((_request, response) => {
      response.setHeader('Content-Type', 'text/html')
      response.end(`<title>${TITLE}</title><h1>${TITLE}</h1>`)
    })
    await new Promise<void>((resolve) => site.listen(0, '127.0.0.1', resolve))
    url = `http://127.0.0.1:${(site.address() as AddressInfo).port}/crew`

    const env = { ...process.env } as Record<string, string>
    for (const name of ['ELECTRON_RUN_AS_NODE', 'WAYLAND_DISPLAY', 'XDG_SESSION_TYPE']) {
      delete env[name]
    }
    context = await chromium.launchPersistentContext(join(tempDir, 'browser'), {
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
        '--window-size=640,480'
      ]
    })
    worker = context.serviceWorkers()[0] ?? (await context.waitForEvent('serviceworker'))
    expect(new URL(worker.url()).host).toBe(COMPANION_EXTENSION_ID)

    const options = await context.newPage()
    await options.goto(`chrome-extension://${COMPANION_EXTENSION_ID}/options.html`)
    expect(await relayCheck()).toMatchObject({ ended: 'not_paired', sent: [] })
    await options.getByLabel('Pairing code').fill(pairing.showCode().code!.digits)
    await options.getByText(/^Paired with Birdbrain on this computer since/).waitFor()
    await options.close()
    secret = await worker.evaluate(async () => {
      const { birdbrainPairing } = await chrome.storage.local.get('birdbrainPairing')
      return (birdbrainPairing as { secret: string }).secret
    })
  }, 60_000)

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

  /** Runs one session on the tab in front, as the service worker's console does. */
  async function relayCheck(): Promise<Report> {
    const report = await worker.evaluate(() =>
      (globalThis as unknown as { relayCheck: () => Promise<Report> }).relayCheck()
    )
    commandsSent.push(...report.sent)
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

  it('sent no command that returns a cookie value in any of these', () => {
    expect(commandsSent.length).toBeGreaterThan(0)
    for (const method of NEVER_SENT) expect(commandsSent).not.toContain(method)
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
