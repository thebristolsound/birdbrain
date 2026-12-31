// @vitest-environment node
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'fs'
import { createServer, type Server } from 'http'
import type { AddressInfo } from 'net'
import { tmpdir } from 'os'
import { join } from 'path'
import { inflateSync } from 'zlib'
import sharp from 'sharp'
import { BIRDBRAIN_NODES_SCRIPT } from '@main/services/birdbrainUi'
import {
  createCaptureLifecycle,
  type CaptureLifecycle,
  type LaunchedAdmissionRequest,
  type PassiveAdmissionRequest
} from '@main/services/captureLifecycle'
import { startCaptureServer, stopCaptureServer } from '@main/services/captureServer'
import { createPairingService, type PairingService } from '@main/services/companionPairing'
import { getCapture, listCaptures } from '@main/services/db/captureRepo'
import { createCase } from '@main/services/db/caseRepo'
import { closeDatabase, initDatabase } from '@main/services/db/core'
import { listNotes } from '@main/services/db/noteRepo'
import { listSelectors } from '@main/services/db/selectorRepo'
import { initInstallationId, resetInstallationId } from '@main/services/installationId'
import {
  createLaunchedCaptures,
  type LaunchedCaptures
} from '@main/services/launchedBrowser/captures'
import { captureTab } from '@main/services/launchedBrowser/captureTab'
import type { CdpSession } from '@main/services/launchedBrowser/cdpClient'
import {
  createLaunchedCompanion,
  type LaunchedCompanion
} from '@main/services/launchedBrowser/companion'
import { launchBrowser, type LaunchedBrowser } from '@main/services/launchedBrowser/launcher'
import { initManifest } from '@main/services/manifest'
import { walkMhtml } from '@main/services/mhtmlDecoder'
import { createSelectorLifecycle } from '@main/services/selectorLifecycle'
import { createSessionService, type SessionService } from '@main/services/session'
import { initSettings, updateSettings } from '@main/services/settings'
import { ensureCaseDir, initStorage } from '@main/services/storage'
import { CAPTURE_SERVER_PORT } from '@shared/constants'
import { readWarc } from '../../../../src/packages/transaction-record/warcReader'
import { writeTransactionRecord } from '../../../../src/packages/transaction-record/writer'
import {
  buildSuiteLaunchArgs,
  PINNED_BROWSER,
  PINNED_VERSION,
  realBrowserSkipReason,
  suiteSpawn
} from '../../../helpers/launchedBrowserSuite'

// Birdbrain's extension in a launched browser (#2951), in the pinned Chrome for Testing build under
// xvfb-run: the built extension (`pnpm build:extension`) loads and is paired with the real Capture
// Server, and a Capture of a page it has drawn on holds the same bytes as one taken in a browser
// without it. The extension knows one address, so the suite takes the app's own port and fails when
// a running Birdbrain holds it.

const EXTENSION = join(__dirname, '../../../../extension/dist')
const skipReason = realBrowserSkipReason()

const SELECTOR = 'evil@example.com'
const PAGE = `<!doctype html><meta charset="utf-8"><title>Invented contact list</title>
  <style>body { margin: 0; font: 24px sans-serif } p { margin: 20px }</style>
  <p id="contact">Write to ${SELECTOR} for the invented price list.</p><p>Second line</p>`

type Admitted = LaunchedAdmissionRequest | PassiveAdmissionRequest

async function waitFor<T>(
  read: () => T | false | undefined | Promise<T | false | undefined>,
  what: string
): Promise<T> {
  const deadline = Date.now() + 20_000
  for (;;) {
    const value = await read()
    if (value) return value
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`)
    await new Promise((resolve) => setTimeout(resolve, 50))
  }
}

const pixels = (png: Buffer): Promise<Buffer> => sharp(png).removeAlpha().raw().toBuffer()

// Each part's address and content, without the ids the browser draws at random for each archive.
function partsOf(mhtml: Buffer): string[] {
  const parts: string[] = []
  const walk = walkMhtml(mhtml, ({ contentType, contentLocation, bodyStart, bodyEnd }) => {
    const body = mhtml.toString('latin1', bodyStart, bodyEnd).replaceAll('=\r\n', '')
    parts.push(`${contentType} ${contentLocation} ${body}`.replace(/cid:(\w+)-[\w-]+@/g, 'cid:$1@'))
  })
  expect(walk.status).toBe('walked')
  return parts
}

// What the PDF draws: each compressed stream's content, without the date and ids around them.
function drawingsOf(pdf: Buffer): string[] {
  const drawings: string[] = []
  for (let at = pdf.indexOf('stream\n'); at !== -1; at = pdf.indexOf('stream\n', at)) {
    const end = pdf.indexOf('endstream', at)
    const isEnd = pdf.toString('latin1', at - 3, at) === 'end'
    if (!isEnd) drawings.push(inflateSync(pdf.subarray(at + 7, end)).toString('latin1'))
    at = isEnd ? at + 7 : end + 9
  }
  expect(drawings.length).toBeGreaterThan(0)
  return drawings
}

describe.skipIf(skipReason !== null)(
  `Birdbrain's extension in a launched browser, Chrome for Testing ${PINNED_VERSION}` +
    (skipReason ? ` (skipped: ${skipReason})` : ''),
  () => {
    let root: string
    let caseId: string
    let server: Server
    let pageUrl: string
    let lifecycle: CaptureLifecycle
    let session: SessionService
    let pairing: PairingService
    let open: Opened | null = null
    const admitted: Admitted[] = []
    // Runs as the next Capture's Transaction Record is written, between the page's text and its PDF.
    let duringRecord: (() => Promise<unknown>) | null = null

    interface Opened {
      browser: LaunchedBrowser
      captures: LaunchedCaptures
      companion: LaunchedCompanion | null
      // The extension's service worker.
      worker: () => CdpSession
      // What the extension had on the page as each Capture asked for it to be cleared.
      drawn: number[]
    }

    const inPage = async ({ browser }: Opened, expression: string): Promise<unknown> => {
      const { result } = await browser.firstTab.session.send('Runtime.evaluate', {
        expression,
        returnByValue: true
      })
      return result.value
    }
    const drawnOn = async (opened: Opened): Promise<number> =>
      Number(await inPage(opened, BIRDBRAIN_NODES_SCRIPT))
    const inWorker = async ({ worker }: Opened, expression: string): Promise<unknown> => {
      const { result, exceptionDetails } = await worker().send('Runtime.evaluate', {
        expression,
        awaitPromise: true,
        returnByValue: true
      })
      expect(exceptionDetails).toBeUndefined()
      return result.value
    }

    async function launch({ extension = true, passive = false } = {}): Promise<Opened> {
      const drawn: number[] = []
      const warnings: string[] = []
      const log = {
        warn: (_source: string, code: string, _data?: unknown, error?: unknown) => {
          warnings.push(`${code}: ${String(error)}`)
          return code
        }
      }
      let worker: CdpSession | null = null
      const companion = extension
        ? createLaunchedCompanion({
            extensionPath: EXTENSION,
            pairing: pairing.openLaunched(),
            onChange: () => {},
            log
          })
        : null
      const admit = async (request: Admitted) => {
        admitted.push(request)
        return lifecycle.admit(request)
      }
      const captures = createLaunchedCaptures({
        sink: { ...lifecycle, admit },
        activeCaseId: () => caseId,
        birdbrainVersion: 'extension-known-answer',
        citationOf: () => '',
        onChange: () => {},
        log,
        capture: async (input) =>
          captureTab({
            ...input,
            write: async (writing) => {
              await duringRecord?.()
              return writeTransactionRecord(writing)
            }
          }),
        ...(companion
          ? {
              companion: {
                loaded: companion.loaded,
                releasePage: companion.releasePage,
                clearPage: async (targetId) => {
                  if (open) drawn.push(await drawnOn(open))
                  return companion.clearPage(targetId)
                }
              }
            }
          : {}),
        ...(passive
          ? {
              passive: {
                rule: 'every-page' as const,
                sink: { ...lifecycle, admit },
                caseId: () => caseId,
                // The fixture is on loopback, which production passes over.
                addressKind: () => null
              }
            }
          : {})
      })
      captures.setEgress({ kind: 'direct' })
      const browser = await launchBrowser(
        {
          browser: {
            family: 'chrome-for-testing',
            label: 'Google Chrome for Testing',
            executablePath: PINNED_BROWSER ?? ''
          },
          egress: { kind: 'direct' },
          sessionDataPath: join(root, 'sessionData'),
          hooks: {
            onRecordedSession: captures.onRecordedSession,
            ...(companion
              ? {
                  onExtensionWorker: (started: CdpSession) => {
                    worker = started
                    companion.onWorker(started)
                  }
                }
              : {})
          }
        },
        { spawn: suiteSpawn, buildArgs: buildSuiteLaunchArgs }
      )
      captures.attach(browser.client, browser.identity, browser.firstTab, browser.connection)
      open = {
        browser,
        captures,
        companion,
        drawn,
        worker: () => {
          if (!worker) throw new Error('The extension has no worker')
          return worker
        }
      }
      await companion?.start(browser.client)
      expect(warnings).toEqual([])
      expect(companion?.loaded() ?? false).toBe(extension)
      return open
    }

    async function visit(opened: Opened, url = pageUrl): Promise<void> {
      await inPage(opened, `location.href = ${JSON.stringify(url)}`)
      await waitFor(
        async () =>
          (await inPage(opened, 'location.href + document.readyState')) === `${url}complete`,
        `${url} to load`
      )
      const row = { targetId: opened.browser.firstTab.targetId, title: '', url: '' }
      await waitFor(
        () => opened.captures.decorate([row])[0].refusal === undefined,
        'the page to be recorded'
      )
    }

    const highlighted = (opened: Opened): Promise<unknown> =>
      waitFor(async () => (await drawnOn(opened)) > 0, 'the Selector highlight')

    const capture = async ({ captures, browser }: Opened): Promise<Admitted> => {
      const progress = await captures.capture(browser.firstTab.targetId, { scrollToLoad: false })
      expect(progress).toMatchObject({ state: 'captured' })
      return admitted.at(-1)!
    }

    const warcinfoOf = ({ transactionRecord }: Admitted): string =>
      readWarc(transactionRecord!)[0].block.toString('utf8')

    let reference: Admitted

    beforeAll(async () => {
      if (!existsSync(join(EXTENSION, 'manifest.json'))) {
        throw new Error('Build the extension first: pnpm build:extension')
      }
      root = mkdtempSync(join(tmpdir(), 'birdbrain-extension-known-answer-'))
      initStorage(join(root, 'captures'))
      await initDatabase(':memory:')
      resetInstallationId()
      initInstallationId(root)
      initSettings(root)
      updateSettings({ operatorName: 'Known Answer', operatorRole: '', operatorOrganization: '' })
      caseId = createCase({ name: 'Extension known answers', description: '' }).id
      ensureCaseDir(caseId)
      initManifest(join(root, 'captures', caseId))
      const selectorLifecycle = createSelectorLifecycle({ emitRematched: () => {} })
      selectorLifecycle.createSelector({ caseId, pattern: SELECTOR })
      session = createSessionService()
      session.activateCase(caseId)
      session.start()
      pairing = createPairingService()
      lifecycle = createCaptureLifecycle({
        selectorLifecycle,
        sessionService: session,
        egressIsDirect: () => true,
        fetchTlsCertChain: async () => null
      })
      await startCaptureServer(
        {
          selectorLifecycle,
          captureLifecycle: lifecycle,
          sessionService: session,
          pairing,
          token: 'suite-token',
          captureLaunched: async (targetId, request) => {
            if (!open) throw new Error('no browser is open')
            return open.captures.capture(targetId, request)
          }
        },
        CAPTURE_SERVER_PORT
      )
      server = createServer((request, response) => {
        const found = request.url?.startsWith('/page')
        response.writeHead(found ? 200 : 404, { 'content-type': 'text/html; charset=utf-8' })
        response.end(found ? PAGE : '')
      })
      await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
      pageUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}/page`

      const without = await launch({ extension: false })
      await visit(without)
      reference = await capture(without)
      await close()
    }, 60_000)

    async function close(): Promise<void> {
      const opened = open
      open = null
      await opened?.captures.stopPassive()
      opened?.captures.dispose()
      opened?.companion?.dispose()
      await opened?.browser.stop()
    }

    afterEach(close, 30_000)

    afterAll(async () => {
      await stopCaptureServer()
      await new Promise((resolve) => server?.close(resolve))
      closeDatabase()
      rmSync(root, { recursive: true, force: true })
    }, 30_000)

    async function expectReference(taken: Admitted): Promise<void> {
      expect((await pixels(taken.screenshot!)).equals(await pixels(reference.screenshot!))).toBe(
        true
      )
      expect(partsOf(taken.mhtml)).toEqual(partsOf(reference.mhtml))
      expect(taken.mhtml.toString('latin1').toLowerCase()).not.toContain('birdbrain')
      expect(taken.textContent).toBe(reference.textContent)
      expect(reference.textContent).toContain(SELECTOR)
      const without = { ...taken.inventory, transactionRecord: null }
      if (taken.route === 'launched' && reference.route === 'launched') {
        expect(drawingsOf(taken.pdf!)).toEqual(drawingsOf(reference.pdf!))
        expect(without).toEqual({ ...reference.inventory, transactionRecord: null })
      }
      expect(warcinfoOf(taken)).toMatch(/^browser-extension: Birdbrain's own extension was loaded/m)
      expect(warcinfoOf(reference)).not.toContain('browser-extension')
    }

    it('takes a clicked Capture of a page with a highlight and a message on it as one without', async () => {
      const opened = await launch()
      await visit(opened)
      await highlighted(opened)
      const before = await drawnOn(opened)
      await inWorker(
        opened,
        "chrome.tabs.query({ active: true }).then(([tab]) => chrome.tabs.sendMessage(tab.id, { type: 'SHOW_CAPTURE_TOAST' }))"
      )
      await waitFor(async () => (await drawnOn(opened)) > before, 'the message')
      // What the picture would hold if nothing were cleared.
      const shown = await opened.browser.firstTab.session.send('Page.captureScreenshot', {
        format: 'png',
        captureBeyondViewport: false
      })
      const dirty = await sharp(Buffer.from(shown.data, 'base64')).metadata()
      const clean = sharp(reference.screenshot!).extract({
        left: 0,
        top: 0,
        width: dirty.width,
        height: Math.min(dirty.height, (await sharp(reference.screenshot!).metadata()).height)
      })
      expect(
        (await pixels(Buffer.from(shown.data, 'base64'))).equals(
          await clean.removeAlpha().raw().toBuffer()
        )
      ).toBe(false)

      await expectReference(await capture(opened))
      expect(opened.drawn).toHaveLength(1)
      expect(opened.drawn[0]).toBeGreaterThan(before)
      await highlighted(opened)
    }, 60_000)

    it('stores nothing when a highlight comes back between the page and its PDF', async () => {
      const opened = await launch()
      await visit(opened)
      await highlighted(opened)
      const from = admitted.length
      let drawn = 0
      duringRecord = async () => {
        await inWorker(
          opened,
          `chrome.tabs.query({ active: true }).then(([tab]) => chrome.tabs.sendMessage(tab.id, {
             type: 'CHECK_SELECTORS',
             selectors: ${JSON.stringify([{ caseId, caseName: '', selectors: listSelectors(caseId) }])}
           }))`
        )
        drawn = await drawnOn(opened)
      }
      const { targetId } = opened.browser.firstTab
      const outcome = await opened.captures
        .capture(targetId, { scrollToLoad: false })
        .finally(() => (duringRecord = null))
      expect(drawn).toBeGreaterThan(0)
      expect(outcome).toMatchObject({
        state: 'failed',
        message: expect.stringContaining("still held Birdbrain's own interface")
      })
      expect(admitted).toHaveLength(from)
    }, 60_000)

    it('takes a passive Capture of a page with a highlight on it as one without', async () => {
      const opened = await launch({ passive: true })
      const from = admitted.length
      await visit(opened)
      const taken = await waitFor(() => admitted[from], 'the passive Capture')
      expect(taken.route).toBe('launched-passive')
      expect(opened.drawn).toEqual([expect.any(Number)])
      expect(opened.drawn[0]).toBeGreaterThan(0)
      await expectReference(taken)
    }, 60_000)

    it('creates a Selector, and has the app capture the page, from the right-click menu', async () => {
      const opened = await launch()
      await visit(opened, `${pageUrl}?menu`)
      const click = (item: string, selectionText?: string): Promise<unknown> =>
        inWorker(
          opened,
          `chrome.tabs.query({ active: true }).then(([tab]) =>
             void chrome.contextMenus.onClicked.dispatch(
               ${JSON.stringify({ menuItemId: item, selectionText })}, tab))`
        )
      await click('birdbrain-create-selector', 'invented price')
      const created = await waitFor(
        () => listSelectors(caseId).find(({ pattern }) => pattern === 'invented price'),
        'the Selector'
      )
      expect(created.enabled).toBe(true)

      const from = admitted.length
      await click('birdbrain-capture-full-page')
      const taken = await waitFor(() => admitted[from], 'the Capture')
      expect(taken).toMatchObject({ route: 'launched', url: `${pageUrl}?menu` })
      const stored = await waitFor(
        () => listCaptures(caseId).find(({ url }) => url === `${pageUrl}?menu`),
        'the Capture to be stored'
      )
      expect(getCapture(stored.id)?.method).toBe('launched')
      expect(partsOf(readFileSync(join(root, 'captures', stored.mhtmlPath!)))).toHaveLength(
        partsOf(reference.mhtml).length
      )
      expect(listNotes(caseId)).toEqual([])
    }, 60_000)
  }
)
