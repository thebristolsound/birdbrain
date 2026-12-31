import { describe, it, expect, vi, beforeEach, beforeAll, afterEach } from 'vitest'
import { createReadStream, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { createHash } from 'crypto'
import { gunzipSync } from 'zlib'
import sharp from 'sharp'
import type { WebContents } from 'electron'
import { ElectronBlocker } from '@ghostery/adblocker-electron'
import { createContext, runInContext, runInNewContext, type Context } from 'vm'
import {
  IMAGE_SETS_LOADING_SCRIPT,
  PINNED_COUNTS_SCRIPT,
  PINNED_LOADING_SCRIPT,
  PIN_IMAGE_SOURCES_SCRIPT,
  PIN_WORLD_ID,
  SCROLL_STEP_SCRIPT,
  captureFullPageScreenshot,
  countPinnedImages,
  pinImageSources,
  renderPageInHiddenWindow,
  settleImageSets,
  scrollToLoadLazyContent,
  trimTrailingBackground
} from '@main/services/backgroundRenderer'
import { ConsentBlockingUndoFailed, getConsentBlocker } from '@main/services/consentBlocker'
import { disposeLogger, initLogger, logger, readRecentEntries } from '@main/services/logger'
import { sanitizeError } from '@main/services/logSafe'
import { ManifestEntrySchema, ScrollToLoadRecordSchema } from '@shared/schemas'
import { RefusedAddressError } from '@main/services/localAddressPolicy'
import { EgressUnavailableError } from '@main/services/egress'
import { E2E_TRUSTED_CERT_SWITCH } from '@main/services/testCertificateAllowance'
import {
  CANCELLED_JOB_ERROR,
  PersonaSessionUnusable,
  RecaptureCancelled,
  RecaptureTimeout,
  createRecaptureService,
  type PdfOutcome
} from '@main/services/recapture'
import { createCaptureLifecycle, verifyCapture } from '@main/services/captureLifecycle'
import type { SelectorLifecycle } from '@main/services/selectorLifecycle'
import { initStorage, ensureCaseDir, getStorageRoot } from '@main/services/storage'
import { initDatabase, closeDatabase } from '@main/services/db/core'
import { createCase } from '@main/services/db/caseRepo'
import { getCapture, listCaptures } from '@main/services/db/captureRepo'
import { initInstallationId, resetInstallationId } from '@main/services/installationId'
import { initSettings, updateSettings } from '@main/services/settings'
import { MANIFEST_FILENAME, MAX_PDF_CONTENT_HEIGHT_PX, MAX_PDF_SIZE } from '@shared/constants'
import type { BackgroundJobView } from '@shared/ipc'
import type { CaptureEvent, EgressSetting } from '@shared/types'
import { recordTexts } from '../../helpers/transactionRecordText'

// Mutable harness the fake BrowserWindow/webContents read from, so each test can
// steer the render (network, scroll steps, load failure, consent blocker).
const ctl = vi.hoisted(() => ({
  pngBase64: '',
  loadUrlShouldReject: false,
  loadUrlShouldHang: false,
  blocker: null as unknown,
  lastWindow: null as FakeWindow | null,
  createdWindows: 0,
  // The options the render made its last window with.
  windowOptions: null as { webPreferences?: Record<string, unknown> } | null,
  // Each partition `session.fromPartition` opened, with the options of every call: a Persona's
  // session, which outlives the windows that render on it.
  partitions: new Map<string, { session: unknown; options: unknown[] }>(),
  // A navigation hop the fake load reports before it settles, as Chromium does for a
  // server redirect (`will-redirect`) or a page that navigates itself (`will-navigate`).
  hop: null as { event: string; url: string; isMainFrame: boolean } | null,
  lastHop: null as { preventDefault: ReturnType<typeof vi.fn> } | null,
  // The Egress the render reads at start, and the order of the session and load
  // calls, so a test can see the proxy go on before the first navigation.
  egress: { kind: 'direct' } as EgressSetting,
  loadUrlError: null as string | null,
  calls: [] as string[],
  // The Transaction Record half (step 9): every load and CDP command in order,
  // the commands that fail, whether a body fetch never answers, whether the
  // writer throws, and whether the build is packaged.
  order: [] as string[],
  failingCommands: new Set<string>(),
  bodyHangs: false,
  writerThrows: false,
  writerHangs: false,
  // How long the writer runs before it answers, and what happens as it starts: the step a cancel
  // can land in that touches no window, so the render goes on after it.
  writerDelayMs: 0,
  duringWrite: null as (() => void) | null,
  // Every temp file path the fake save wrote to.
  savedPaths: [] as string[],
  isPackaged: false,
  securityDetails: {
    protocol: 'TLS 1.3',
    keyExchange: '',
    keyExchangeGroup: 'X25519',
    cipher: 'AES_128_GCM',
    certificateId: 7,
    subjectName: 'example.test',
    sanList: ['example.test'],
    issuer: 'Birdbrain Test CA',
    validFrom: 1767225600,
    validTo: 1798761600,
    signedCertificateTimestampList: [],
    certificateTransparencyCompliance: 'unknown',
    encryptedClientHello: false
  },
  // An event the page sends while the screenshot is taken, after collection stops.
  lateEvent: false,
  // A same-address reload of the target while the page is saved, after collection stops.
  reloadsBeforeSave: false,
  // The PDF half (step 10): the content height the layout metrics report, what
  // `printToPDF` returns or whether it never settles or throws, the options it
  // was given, and a request the page starts while it prints, as the probe's
  // print-only image does.
  contentHeight: 100,
  pdfBytes: null as Buffer | null,
  printHangs: false,
  printThrows: false,
  printOptions: [] as unknown[],
  printEvent: false,
  // The page the window holds, and a navigation it makes after the save, once
  // the text is read: to another page, a reload of the same one, or an in-page
  // change of its address (the review of #2000, finding 2). `setProxyDelayMs`
  // holds the proxy setup back (finding 5).
  currentUrl: 'https://example.test/final',
  currentTitle: 'Mock Title',
  // The page's `document.body`, which the text read runs over.
  pageBody: { innerText: 'hello world' } as null | { innerText: string },
  navigateAfterSave: null as null | 'other-page' | 'reload' | 'in-page' | 'back-to-target',
  // The same navigations, made while the page prints (the review of #2000, a later round).
  navigateDuringPrint: null as null | 'other-page' | 'reload' | 'in-page',
  setProxyDelayMs: 0,
  // The one step of a Persona session's preparation that is held back, as `setProxyDelayMs`
  // holds the proxy setup.
  slowSessionStep: null as null | 'closeAllConnections' | 'clearStorageData',
  // A URL the page navigates to after it loads without sending a request, as going back to the
  // blank page does: the window reports `did-navigate` and the debugger reports nothing.
  navigatesTo: null as string | null,
  // Image Source Pinning (#1843): the page's images, each isolated-world call with
  // its world and time, a pin script that throws, counts that replace the last
  // script's, a request the page makes while the pin runs and one during the
  // screenshot, the content height the layout metrics report once the pin has
  // run, and what happens to the page just before the pin, during its load wait and
  // while the screenshot is taken. `runPinWorld` runs a script in the window's
  // isolated world; it is set below the imports.
  images: [] as unknown[],
  pinCalls: [] as Array<{ worldId: number; code: string; at: number }>,
  pinThrows: false,
  pinCounts: undefined as unknown,
  pinEvent: false,
  screenshotEvent: false,
  contentHeightAfterPin: null as number | null,
  beforePin: null as (() => void) | null,
  duringPinLoad: null as (() => void) | null,
  duringScreenshot: null as (() => void) | null,
  runPinWorld: null as unknown as (wc: object, code: string) => unknown,
  // The global `ipcMain` invoke handlers by channel, which take one handler each, as Electron's
  // do, and a load of one URL that waits until the test opens it.
  ipcHandlers: new Map<string, (...args: unknown[]) => unknown>(),
  loadGate: null as { url: string; entered: boolean; opened: Promise<void> } | null
}))

type Handler = (...args: unknown[]) => void

interface FakeWindow {
  destroyed: boolean
  webContents: FakeWebContents
  isDestroyed(): boolean
  destroy(): void
}

type MessageListener = (event: unknown, method: string, params: unknown, sessionId: string) => void

interface FakeWebContents {
  handlers: Map<string, Handler>
  session: unknown
  debugger: {
    attached: boolean
    listeners: Set<MessageListener>
    attach(): void
    isAttached(): boolean
    detach(): void
    on(event: string, listener: MessageListener): void
    removeListener(event: string, listener: MessageListener): void
    emit(method: string, params: unknown): void
    sendCommand(cmd: string, params?: unknown, sessionId?: string): Promise<unknown>
  }
  setFrameRate(): void
  setWebRTCIPHandlingPolicy(policy: string): void
  setWindowOpenHandler(): void
  setAudioMuted(): void
  setPermissionRequestHandler(): void
  on(event: string, cb: Handler): void
  loadURL(url: string): Promise<void>
  executeJavaScript(script: string): Promise<unknown>
  executeJavaScriptInIsolatedWorld(
    worldId: number,
    scripts: Array<{ code: string }>
  ): Promise<unknown>
  savePage(path: string): Promise<void>
  printToPDF(options: unknown): Promise<Buffer>
  getTitle(): string
  getURL(): string
  getUserAgent(): string
  session_setPermissionRequestHandler?: unknown
}

// Defined via vi.hoisted so the class exists before the hoisted vi.mock factory
// below references it. It closes over `ctl` (also hoisted) for per-test steering.
const { MockBrowserWindow, fromPartition } = vi.hoisted(() => {
  let preloads = 0
  const nextPreloadId = () => `preload-${++preloads}`
  const makeSession = () => ({
    webRequest: {
      onSendHeaders: vi.fn(),
      onCompleted: vi.fn(),
      onErrorOccurred: vi.fn(),
      onBeforeRequest: vi.fn(),
      onHeadersReceived: vi.fn()
    },
    registerPreloadScript: vi.fn(() => nextPreloadId()),
    unregisterPreloadScript: vi.fn(),
    setPermissionRequestHandler: vi.fn(),
    setPermissionCheckHandler: vi.fn(),
    setCertificateVerifyProc: vi.fn(() => {
      ctl.order.push('setCertificateVerifyProc')
    }),
    setProxy: vi.fn(async (config: unknown) => {
      ctl.calls.push(`setProxy ${JSON.stringify(config)}`)
      if (ctl.setProxyDelayMs > 0) {
        await new Promise((resolve) => setTimeout(resolve, ctl.setProxyDelayMs))
      }
    }),
    closeAllConnections: vi.fn(async () => {
      ctl.calls.push('closeAllConnections')
      if (ctl.slowSessionStep === 'closeAllConnections') {
        await new Promise((resolve) => setTimeout(resolve, 200))
      }
    }),
    clearStorageData: vi.fn(async (options: unknown) => {
      ctl.calls.push(`clearStorageData ${JSON.stringify(options)}`)
      if (ctl.slowSessionStep === 'clearStorageData') {
        await new Promise((resolve) => setTimeout(resolve, 200))
      }
    })
  })
  const fromPartition = (partition: string, options: unknown) => {
    const opened = ctl.partitions.get(partition) ?? { session: makeSession(), options: [] }
    opened.options.push(options)
    ctl.partitions.set(partition, opened)
    return opened.session
  }

  // The page's navigation after the save, as Chromium reports each kind: a
  // cross-document one emits `did-navigate`, an in-page one changes only the URL.
  const navigate = (
    handlers: Map<string, Handler>,
    kind: typeof ctl.navigateAfterSave | typeof ctl.navigateDuringPrint
  ): void => {
    if (kind === 'other-page') {
      ctl.currentUrl = 'https://example.test/elsewhere'
      ctl.currentTitle = 'Elsewhere'
      handlers.get('did-navigate')?.({}, ctl.currentUrl, 404)
    } else if (kind === 'reload') {
      handlers.get('did-navigate')?.({}, ctl.currentUrl, 200)
    } else if (kind === 'in-page') {
      ctl.currentUrl = 'https://example.test/final#later'
    } else if (kind === 'back-to-target') {
      // Back to the loaded page without a request, as a history step can.
      handlers.get('did-navigate')?.({}, 'https://example.test/', 200)
    }
  }

  // One finished request on the page's own session; the https main document
  // carries the details Bound TLS Details are made from.
  const emitPage = (
    dbg: FakeWebContents['debugger'],
    requestId: string,
    url: string,
    type: string
  ): void => {
    dbg.emit('Network.requestWillBeSent', {
      requestId,
      wallTime: 1791751674.5,
      type,
      frameId: 'main-frame',
      request: { url, method: 'GET', headers: { Cookie: 'session=fixture-secret' } }
    })
    dbg.emit('Network.responseReceived', {
      requestId,
      response: {
        url,
        status: 200,
        statusText: 'OK',
        headers: { 'content-type': 'text/html' },
        mimeType: 'text/html',
        protocol: 'h2',
        ...(url.startsWith('https:') ? { securityDetails: ctl.securityDetails } : {})
      }
    })
    dbg.emit('Network.dataReceived', { requestId, dataLength: 12 })
    dbg.emit('Network.loadingFinished', { requestId })
  }

  class MockBrowserWindow implements FakeWindow {
    destroyed = false
    webContents: FakeWebContents
    constructor(options?: { webPreferences?: Record<string, unknown> }) {
      ctl.createdWindows += 1
      ctl.windowOptions = options ?? null
      const session = options?.webPreferences?.session ?? makeSession()
      const handlers = new Map<string, Handler>()
      this.webContents = {
        handlers,
        session,
        debugger: {
          attached: false,
          listeners: new Set<MessageListener>(),
          attach() {
            this.attached = true
          },
          isAttached() {
            return this.attached
          },
          detach() {
            this.attached = false
          },
          on(_event: string, listener: MessageListener) {
            this.listeners.add(listener)
          },
          removeListener(_event: string, listener: MessageListener) {
            this.listeners.delete(listener)
          },
          emit(method: string, params: unknown) {
            for (const listener of this.listeners) listener({}, method, params, '')
          },
          async sendCommand(cmd: string, params?: unknown) {
            ctl.order.push(cmd)
            if (ctl.failingCommands.has(cmd)) throw new Error(`${cmd} failed`)
            if (cmd === 'Page.getLayoutMetrics') {
              return { cssContentSize: { x: 0, y: 0, width: 100, height: ctl.contentHeight } }
            }
            if (cmd === 'Page.captureScreenshot') {
              if (ctl.screenshotEvent) {
                emitPage(this, 'shot', 'https://example.test/reloaded.png', 'Image')
              }
              ctl.duringScreenshot?.()
              return { data: ctl.pngBase64 }
            }
            if (cmd === 'Network.getResponseBody') {
              if (ctl.bodyHangs) return new Promise(() => {})
              const { requestId } = params as { requestId: string }
              return { body: `<p>${requestId}</p>`, base64Encoded: false }
            }
            return {}
          }
        },
        setFrameRate() {},
        setWebRTCIPHandlingPolicy(policy: string) {
          ctl.calls.push(`webrtc ${policy}`)
        },
        setWindowOpenHandler() {},
        setAudioMuted() {},
        setPermissionRequestHandler() {},
        on(event, cb) {
          handlers.set(event, cb)
        },
        async loadURL(url: string) {
          ctl.calls.push(`loadURL ${url}`)
          ctl.order.push(`loadURL ${url}`)
          if (url === 'about:blank') return
          if (ctl.loadUrlError) throw new Error(ctl.loadUrlError)
          if (ctl.loadUrlShouldReject) throw new Error('navigation failed')
          if (ctl.loadUrlShouldHang) return new Promise<void>(() => {})
          if (ctl.loadGate?.url === url) {
            ctl.loadGate.entered = true
            await ctl.loadGate.opened
          }
          if (ctl.hop) {
            const details = { ...ctl.hop, preventDefault: vi.fn() }
            ctl.lastHop = details
            handlers.get(ctl.hop.event)?.(details)
            // A prevented hop aborts the load, as Chromium does.
            if (details.preventDefault.mock.calls.length > 0) throw new Error('ERR_ABORTED (-3)')
          }
          handlers.get('did-navigate')?.({}, url, 200)
          // The main document, as the debugger reports it once Network is enabled.
          emitPage(this.debugger, 'doc', url, 'Document')
          if (ctl.navigatesTo) handlers.get('did-navigate')?.({}, ctl.navigatesTo, -1)
        },
        async executeJavaScriptInIsolatedWorld(worldId: number, scripts: Array<{ code: string }>) {
          const [{ code }] = scripts
          ctl.pinCalls.push({ worldId, code, at: Date.now() })
          if (code.includes('globalThis.birdbrainPinned = pinned')) {
            ctl.beforePin?.()
            if (ctl.pinThrows) throw new Error('the page navigated away during the pin')
            if (ctl.pinEvent) {
              emitPage(this.debugger, 'pin', 'https://example.test/pinned.png', 'Image')
            }
            if (ctl.contentHeightAfterPin !== null) ctl.contentHeight = ctl.contentHeightAfterPin
          }
          if (code.includes('pinned.filter(({ img }) => !img.complete)')) ctl.duringPinLoad?.()
          return ctl.runPinWorld(this, code)
        },
        async executeJavaScript(script: string) {
          if (script.includes('readyState')) return undefined
          if (script.includes("style.overflow = 'visible'")) return null
          if (script.includes('root.scrollTop + viewportHeight')) {
            // height at/above the scroll cap => the loop breaks after one step.
            return { y: 0, height: 25000, viewportHeight: 900 }
          }
          if (script.includes('window.scrollTo(0, 0)')) return undefined
          if (script.includes('innerText')) {
            navigate(handlers, ctl.navigateAfterSave)
            return runInNewContext(script, { document: { body: ctl.pageBody } })
          }
          return undefined
        },
        async savePage(path: string) {
          ctl.order.push('savePage')
          ctl.savedPaths.push(path)
          if (ctl.lateEvent)
            emitPage(this.debugger, 'late', 'https://example.test/late.js', 'Script')
          if (ctl.reloadsBeforeSave)
            handlers.get('did-navigate')?.({}, 'https://example.test/', 200)
          writeFileSync(path, 'From: test\r\n\r\nMHTML body')
        },
        async printToPDF(options: unknown) {
          ctl.order.push('printToPDF')
          ctl.printOptions.push(options)
          if (ctl.printEvent) {
            emitPage(this.debugger, 'print-only', 'https://example.test/print-only.png', 'Image')
          }
          if (ctl.printHangs) return new Promise<Buffer>(() => {})
          if (ctl.printThrows) throw new Error('Printing failed')
          navigate(handlers, ctl.navigateDuringPrint)
          return ctl.pdfBytes ?? Buffer.from('%PDF-1.4 invented print')
        },
        getTitle() {
          return ctl.currentTitle
        },
        getURL() {
          return ctl.currentUrl
        },
        getUserAgent() {
          return 'MockAgent/1.0'
        }
      }
      ctl.lastWindow = this
    }
    isDestroyed() {
      return this.destroyed
    }
    destroy() {
      this.destroyed = true
    }
  }

  return { MockBrowserWindow, fromPartition }
})

vi.mock('electron', () => ({
  BrowserWindow: MockBrowserWindow,
  session: { fromPartition },
  ipcMain: {
    handle: (channel: string, handler: (...args: unknown[]) => unknown) => {
      if (ctl.ipcHandlers.has(channel)) {
        throw new Error(`Attempted to register a second handler for '${channel}'`)
      }
      ctl.ipcHandlers.set(channel, handler)
    },
    removeHandler: (channel: string) => {
      ctl.ipcHandlers.delete(channel)
    }
  },
  app: {
    getPath: vi.fn(() => '/tmp'),
    get isPackaged() {
      return ctl.isPackaged
    }
  }
}))

vi.mock('../../../src/packages/transaction-record/writer', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('../../../src/packages/transaction-record/writer')>()
  return {
    ...actual,
    writeTransactionRecord: vi.fn((input: Parameters<typeof actual.writeTransactionRecord>[0]) => {
      ctl.order.push('writeTransactionRecord')
      ctl.duringWrite?.()
      const write = () =>
        ctl.writerHangs
          ? new Promise<never>(() => {})
          : ctl.writerThrows
            ? Promise.reject(new Error('the writer broke'))
            : actual.writeTransactionRecord(input)
      return ctl.writerDelayMs > 0
        ? new Promise((resolve) => setTimeout(resolve, ctl.writerDelayMs)).then(write)
        : write()
    })
  }
})

// Spied, so a test can tell whether a render opened a stream on its temp file.
vi.mock('fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('fs')>()
  return { ...actual, default: actual, createReadStream: vi.fn(actual.createReadStream) }
})

vi.mock('@main/services/egress', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@main/services/egress')>()
  return {
    ...actual,
    currentEgress: () => ctl.egress,
    knownEgress: (egress: EgressSetting = ctl.egress) => actual.knownEgress(egress)
  }
})

vi.mock('@main/services/consentBlocker', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@main/services/consentBlocker')>()),
  getConsentBlocker: vi.fn(async () => ctl.blocker)
}))

// The ingest's TLS Cert Chain re-fetch would open a socket to the fixture's host.
vi.mock('@main/services/tlsCertChain', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@main/services/tlsCertChain')>()
  return { ...actual, fetchCertChain: vi.fn(async () => null) }
})

type Rgb = { r: number; g: number; b: number }
const WHITE: Rgb = { r: 255, g: 255, b: 255 }
const DARK: Rgb = { r: 24, g: 24, b: 24 }
const RED: Rgb = { r: 255, g: 0, b: 0 }

// A page-like image: `background` everywhere, with a solid `content` band
// covering rows [0, contentHeight).
async function pageWithTrailingBackground(
  width: number,
  height: number,
  contentHeight: number,
  background: Rgb,
  content: Rgb
): Promise<Buffer> {
  const band = await sharp({
    create: { width, height: contentHeight, channels: 3, background: content }
  })
    .png()
    .toBuffer()
  return sharp({ create: { width, height, channels: 3, background } })
    .composite([{ input: band, left: 0, top: 0 }])
    .png()
    .toBuffer()
}

async function heightOf(png: Buffer): Promise<number> {
  return (await sharp(png).metadata()).height ?? -1
}

// What an <img> holds: an image it displayed, a load still running, or a load
// that failed (`complete` with no natural size).
type ImageState = 'shown' | 'loading' | 'failed'

// An <img> as the pin scripts read it, with the browser's `currentSrc`. `onPin`
// is what assigning a `src` does.
class FakeImage {
  readonly attributes: Map<string, string>
  readonly assigned: string[] = []
  complete = true
  naturalWidth = 1
  naturalHeight = 1
  isConnected = true
  constructor(
    attributes: Record<string, string>,
    readonly currentSrc: string,
    state: ImageState = 'shown',
    readonly onPin: ImageState = 'shown',
    readonly parentElement: { localName: string } | null = { localName: 'body' }
  ) {
    this.attributes = new Map(Object.entries(attributes))
    this.hold(state)
  }
  hold(state: ImageState): void {
    this.complete = state !== 'loading'
    this.naturalWidth = this.naturalHeight = state === 'shown' ? 1 : 0
  }
  removeAttribute(name: string): void {
    this.attributes.delete(name)
  }
  getAttribute(name: string): string | null {
    return this.attributes.get(name) ?? null
  }
  get src(): string {
    return this.attributes.get('src') ?? ''
  }
  set src(value: string) {
    this.attributes.set('src', value)
    this.assigned.push(value)
    this.hold(this.onPin)
  }
  set srcset(value: string) {
    this.attributes.set('srcset', value)
  }
  set sizes(value: string) {
    this.attributes.set('sizes', value)
  }
}

// An isolated world over `images` as the page's document. Its globals last
// between scripts, as Electron's isolated worlds do.
function pinWorld(images: () => FakeImage[]): Context {
  return createContext({
    URL,
    document: {
      baseURI: `${ORIGIN}/page`,
      querySelectorAll: (selector: string) => {
        expect(selector).toBe('img[srcset]')
        return images().filter((img) => img.attributes.has('srcset'))
      }
    }
  })
}

// Runs a pin script in `world` and hands back what structured cloning would.
function inWorld(world: Context, code: string): unknown {
  const result: unknown = runInContext(code, world)
  return result === undefined ? undefined : JSON.parse(JSON.stringify(result))
}

// The step each pin script is, for the order the render calls them in.
const PIN_STEPS = new Map([
  [IMAGE_SETS_LOADING_SCRIPT, 'settleImageSets'],
  [PIN_IMAGE_SOURCES_SCRIPT, 'pinImageSources'],
  [PINNED_LOADING_SCRIPT, 'pinnedLoading'],
  [PINNED_COUNTS_SCRIPT, 'pinnedCounts']
])

// Replaced to drop every world, as a page replaced since the pin does.
let pinWorlds = new WeakMap<object, Context>()
ctl.runPinWorld = (wc, code) => {
  ctl.order.push(PIN_STEPS.get(code) ?? 'unknown pin script')
  if (code === PINNED_COUNTS_SCRIPT && ctl.pinCounts !== undefined) return ctl.pinCounts
  let world = pinWorlds.get(wc)
  if (!world) {
    world = pinWorld(() => ctl.images as FakeImage[])
    pinWorlds.set(wc, world)
  }
  return inWorld(world, code)
}

// When each call of a pin step was made.
const callsOf = (code: string): number[] =>
  ctl.pinCalls.filter((call) => call.code === code).map(({ at }) => at)

const ORIGIN = 'https://example.test'

// The triage's five images (#1843), and three `srcset` images pinning leaves as
// they are: one still loading, which Chromium gives no `currentSrc` until it
// has loaded, one whose load failed, and one shown from a `blob:` address.
// Three are pinned.
function fiveImagePage(): Record<string, FakeImage> {
  const picture = { localName: 'picture' }
  return {
    srcsetOnly: new FakeImage(
      { srcset: '/srcset-only-1x.png 1x, /srcset-only-2x.png 2x' },
      `${ORIGIN}/srcset-only-1x.png`
    ),
    srcAndSrcset: new FakeImage(
      {
        src: '/src-fallback.png',
        srcset: '/srcset-with-src-1x.png 1x, /srcset-with-src-2x.png 2x'
      },
      `${ORIGIN}/srcset-with-src-1x.png`
    ),
    widths: new FakeImage(
      { srcset: '/srcset-w-400.png 400w, /srcset-w-800.png 800w', sizes: '10px' },
      `${ORIGIN}/srcset-w-400.png`
    ),
    picture: new FakeImage(
      { src: '/picture-fallback.png', srcset: '/picture-own.png 1x' },
      `${ORIGIN}/picture-source.png`,
      'shown',
      'shown',
      picture
    ),
    plain: new FakeImage({ src: '/plain.png' }, `${ORIGIN}/plain.png`),
    loading: new FakeImage({ srcset: '/slow.png 1x' }, '', 'loading'),
    failed: new FakeImage({ srcset: '/missing.png 1x' }, `${ORIGIN}/missing.png`, 'failed'),
    blob: new FakeImage({ srcset: `blob:${ORIGIN}/7f3c 1x` }, `blob:${ORIGIN}/7f3c`)
  }
}

function resetPin(): void {
  ctl.images = []
  ctl.pinCalls = []
  ctl.pinThrows = false
  ctl.pinCounts = undefined
  ctl.pinEvent = false
  ctl.screenshotEvent = false
  ctl.contentHeightAfterPin = null
  ctl.beforePin = null
  ctl.duringPinLoad = null
  ctl.duringScreenshot = null
}

// Every control back to a page that loads, records and prints.
function resetRender(): void {
  ctl.loadUrlShouldReject = false
  ctl.loadUrlShouldHang = false
  ctl.blocker = null
  ctl.hop = null
  ctl.lastHop = null
  ctl.egress = { kind: 'direct' }
  ctl.loadUrlError = null
  ctl.calls = []
  ctl.order = []
  ctl.failingCommands = new Set()
  ctl.bodyHangs = false
  ctl.writerThrows = false
  ctl.writerHangs = false
  ctl.writerDelayMs = 0
  ctl.duringWrite = null
  ctl.savedPaths = []
  ctl.isPackaged = false
  ctl.lateEvent = false
  resetPrint()
  resetPin()
  delete process.env[E2E_TRUSTED_CERT_SWITCH]
}

function resetPrint(): void {
  ctl.contentHeight = 100
  ctl.pdfBytes = null
  ctl.printHangs = false
  ctl.printThrows = false
  ctl.printOptions = []
  ctl.printEvent = false
  ctl.currentUrl = 'https://example.test/final'
  ctl.currentTitle = 'Mock Title'
  ctl.pageBody = { innerText: 'hello world' }
  ctl.navigateAfterSave = null
  ctl.navigateDuringPrint = null
  ctl.reloadsBeforeSave = false
  ctl.setProxyDelayMs = 0
  ctl.slowSessionStep = null
}

describe('trimTrailingBackground', () => {
  it('crops the trailing background band below the last content row', async () => {
    const png = await pageWithTrailingBackground(400, 3000, 1000, WHITE, RED)
    const { png: out, trimmed } = await trimTrailingBackground(png)
    // Last content row (999) + 1 + 8px padding.
    expect(await heightOf(out)).toBe(1008)
    expect(trimmed).toBe(true)
  })

  it('adapts to a non-white page background', async () => {
    const png = await pageWithTrailingBackground(400, 3000, 1000, DARK, WHITE)
    const { png: out, trimmed } = await trimTrailingBackground(png)
    expect(await heightOf(out)).toBe(1008)
    expect(trimmed).toBe(true)
  })

  it('leaves a page whose content ends within the padding of its bottom edge untouched', async () => {
    // Content to row 995 on a white page 1000 rows tall: the crop would keep
    // 995 + 1 + 8 rows, no fewer than the image has, so nothing is cut.
    const png = await pageWithTrailingBackground(400, 1000, 996, WHITE, RED)
    const out = await trimTrailingBackground(png)
    expect(out).toEqual({ png, trimmed: false })
    expect(out.png).toBe(png)
  })

  it('trims a page whose content ends one row above the padding', async () => {
    // The boundary beside the case above: 991 + 1 + 8 = 1000 keeps every row,
    // and content ending at row 990 crops to 999.
    const untouched = await pageWithTrailingBackground(400, 1000, 992, WHITE, RED)
    expect((await trimTrailingBackground(untouched)).trimmed).toBe(false)

    const png = await pageWithTrailingBackground(400, 1000, 991, WHITE, RED)
    const { png: out, trimmed } = await trimTrailingBackground(png)
    expect(trimmed).toBe(true)
    expect(await heightOf(out)).toBe(999)
  })

  it('trims a page whose only content is its first row', async () => {
    const png = await pageWithTrailingBackground(400, 1000, 1, WHITE, RED)
    const { png: out, trimmed } = await trimTrailingBackground(png)
    expect(trimmed).toBe(true)
    expect(await heightOf(out)).toBe(9)
  })

  it('leaves an all-background (blank) capture untouched', async () => {
    const png = await sharp({
      create: { width: 400, height: 2000, channels: 3, background: WHITE }
    })
      .png()
      .toBuffer()
    const out = await trimTrailingBackground(png)
    expect(out).toEqual({ png, trimmed: false })
    expect(out.png).toBe(png)
  })

  it('preserves interior background gaps between content blocks', async () => {
    // Content at top, a big gap, then a second block — only rows past the
    // SECOND block may be cropped.
    const width = 400
    const top = await sharp({
      create: { width, height: 300, channels: 3, background: RED }
    })
      .png()
      .toBuffer()
    const bottom = await sharp({
      create: { width, height: 100, channels: 3, background: RED }
    })
      .png()
      .toBuffer()
    const png = await sharp({ create: { width, height: 4000, channels: 3, background: WHITE } })
      .composite([
        { input: top, left: 0, top: 0 },
        { input: bottom, left: 0, top: 2500 }
      ])
      .png()
      .toBuffer()

    const { png: out } = await trimTrailingBackground(png)
    expect(await heightOf(out)).toBe(2608)
  })

  it('returns the original buffer, untrimmed, on undecodable input (fail-soft)', async () => {
    const junk = Buffer.from('not a png at all')
    const out = await trimTrailingBackground(junk)
    expect(out.png).toBe(junk)
    expect(out.trimmed).toBe(false)
  })

  it('ignores sub-threshold speckle when deciding what counts as content', async () => {
    // A handful of noisy pixels deep in the trailing band must not stop the
    // crop: minContentPx = max(4, 0.4% of width) → 4 for a 400px-wide image.
    const width = 400
    const content = await sharp({
      create: { width, height: 500, channels: 3, background: RED }
    })
      .png()
      .toBuffer()
    const speck = await sharp({
      create: { width: 3, height: 1, channels: 3, background: DARK }
    })
      .png()
      .toBuffer()
    const png = await sharp({ create: { width, height: 3000, channels: 3, background: WHITE } })
      .composite([
        { input: content, left: 0, top: 0 },
        { input: speck, left: 200, top: 2000 }
      ])
      .png()
      .toBuffer()

    const { png: out } = await trimTrailingBackground(png)
    expect(await heightOf(out)).toBe(508)
  })
})

type StepState = { y: number; height: number; viewportHeight: number } | null

// A WebContents that answers only the scroll phase's three scripts: the unlock
// probe, one step per call, and the reset. `step` receives the 0-based call;
// `resetFails` makes the reset reject.
function scrollingContents(opts: {
  unlock?: string[] | null
  step: (call: number) => StepState
  resetFails?: boolean
}): {
  wc: WebContents
  scripts: string[]
} {
  const scripts: string[] = []
  let call = 0
  const wc = {
    async executeJavaScript(script: string) {
      scripts.push(script)
      if (script.includes("style.overflow = 'visible'")) return opts.unlock ?? null
      if (script.includes('root.scrollTop + viewportHeight')) return opts.step(call++)
      if (opts.resetFails) throw new Error('page navigated away during the reset')
      return undefined
    }
  }
  return { wc: wc as unknown as WebContents, scripts }
}

async function scrollUnderFakeTime(wc: WebContents, timeoutMs: number) {
  const pending = scrollToLoadLazyContent(wc, timeoutMs)
  await vi.runAllTimersAsync()
  const record = await pending
  // Each record is what the entry signs, so each must pass the strict schema.
  expect(ScrollToLoadRecordSchema.safeParse(record).success).toBe(true)
  return record
}

// D5 of docs/plans/2026-10-10-capture-engine-first-slice.md: one test per row.
describe('scrollToLoadLazyContent', () => {
  beforeEach(() => {
    vi.useFakeTimers()
  })

  afterEach(() => {
    vi.useRealTimers()
  })

  it('records a phase that did not run when the budget is zero at the start', async () => {
    const { wc, scripts } = scrollingContents({ step: () => null })

    const record = await scrollUnderFakeTime(wc, 0)

    expect(record).toEqual({ requested: true, ran: false, scrollLockLifted: false })
    expect(scripts).toEqual([])
  })

  it('records nothing-to-scroll when the step script finds no scrollable root', async () => {
    const { wc } = scrollingContents({ step: () => null })

    const record = await scrollUnderFakeTime(wc, 10_000)

    expect(record).toEqual({
      requested: true,
      ran: true,
      outcome: 'nothing-to-scroll',
      scrollLockLifted: false
    })
  })

  it('records height-cap and the height when the page reaches the scroll cap', async () => {
    const { wc } = scrollingContents({
      step: () => ({ y: 0, height: 25_000, viewportHeight: 900 })
    })

    const record = await scrollUnderFakeTime(wc, 10_000)

    expect(record).toEqual({
      requested: true,
      ran: true,
      outcome: 'height-cap',
      endHeight: 25_000,
      scrollLockLifted: false
    })
  })

  it('records stopped-growing and the last height once the page stops growing', async () => {
    // A 3000px page scrolled one 900px viewport per step: at the bottom from
    // the third step, then three steps without growth.
    const { wc, scripts } = scrollingContents({
      step: (call) => ({ y: Math.min(2100, (call + 1) * 900), height: 3000, viewportHeight: 900 })
    })

    const record = await scrollUnderFakeTime(wc, 60_000)

    expect(record).toEqual({
      requested: true,
      ran: true,
      outcome: 'stopped-growing',
      endHeight: 3000,
      scrollLockLifted: false
    })
    expect(scripts.filter((s) => s.includes('root.scrollTop + viewportHeight'))).toHaveLength(5)
  })

  it('records time-budget when a page keeps growing until the phase deadline', async () => {
    const { wc } = scrollingContents({
      step: (call) => ({ y: call * 900, height: 2000 + call * 1000, viewportHeight: 900 })
    })

    // Steps at 0, 500, 1000 and 1500 ms; the deadline stops a fifth.
    const record = await scrollUnderFakeTime(wc, 1600)

    expect(record).toEqual({
      requested: true,
      ran: true,
      outcome: 'time-budget',
      endHeight: 5000,
      scrollLockLifted: false
    })
  })

  it('records that it lifted a scroll lock, and restores the lock it lifted', async () => {
    const { wc, scripts } = scrollingContents({
      unlock: ['hidden', ''],
      step: () => ({ y: 0, height: 25_000, viewportHeight: 900 })
    })

    const record = await scrollUnderFakeTime(wc, 10_000)

    expect(record.scrollLockLifted).toBe(true)
    expect(scripts.at(-1)).toContain('const prior = ["hidden",""]')
  })

  it('records an end height of 0 when the page reports 0 for its height', async () => {
    const { wc } = scrollingContents({
      step: (call) => (call === 0 ? { y: 0, height: 0, viewportHeight: 900 } : null)
    })

    const record = await scrollUnderFakeTime(wc, 10_000)

    expect(record).toMatchObject({ outcome: 'nothing-to-scroll', endHeight: 0 })
  })

  it.each([
    ['a fraction', 1500.5],
    ['a negative number', -1],
    ['text', '3000']
  ])('records no end height when the page reports %s for its height', async (_name, height) => {
    const { wc } = scrollingContents({
      step: (call) =>
        call === 0 ? ({ y: 0, height, viewportHeight: 900 } as unknown as StepState) : null
    })

    const record = await scrollUnderFakeTime(wc, 10_000)

    expect(record).toEqual({
      requested: true,
      ran: true,
      outcome: 'nothing-to-scroll',
      scrollLockLifted: false
    })
  })

  it('records no end height when the last height read is not recordable', async () => {
    const heights = [3000, 1500.5]
    const { wc } = scrollingContents({
      step: (call) =>
        call < heights.length ? { y: 0, height: heights[call], viewportHeight: 900 } : null
    })

    const record = await scrollUnderFakeTime(wc, 10_000)

    expect(record).toEqual({
      requested: true,
      ran: true,
      outcome: 'nothing-to-scroll',
      scrollLockLifted: false
    })
  })

  it('fails, rather than records, a scroll step that throws, and still restores the page', async () => {
    const { wc, scripts } = scrollingContents({
      step: () => {
        throw new Error('page navigated away')
      }
    })

    const pending = scrollToLoadLazyContent(wc, 10_000)
    const settled = expect(pending).rejects.toThrow('page navigated away')
    await vi.runAllTimersAsync()
    await settled
    expect(scripts.at(-1)).toContain('window.scrollTo(0, 0)')
  })

  it('fails, rather than records, a phase whose lifted scroll lock cannot be restored', async () => {
    const { wc } = scrollingContents({
      unlock: ['hidden', ''],
      step: () => ({ y: 0, height: 25_000, viewportHeight: 900 }),
      resetFails: true
    })

    const pending = scrollToLoadLazyContent(wc, 10_000)
    const settled = expect(pending).rejects.toThrow(
      "Could not restore the page's scroll lock after Scroll-to-load"
    )
    await vi.runAllTimersAsync()
    await settled
  })

  it('keeps the step error when both a step and the restore fail', async () => {
    const { wc } = scrollingContents({
      unlock: ['hidden', ''],
      step: () => {
        throw new Error('page navigated away')
      },
      resetFails: true
    })

    const pending = scrollToLoadLazyContent(wc, 10_000)
    const settled = expect(pending).rejects.toThrow(/^page navigated away$/)
    await vi.runAllTimersAsync()
    await settled
  })

  it('records the phase and logs a failed reset when no scroll lock was lifted', async () => {
    const logged = vi.spyOn(logger, 'error').mockImplementation(() => 'log-id')
    const { wc } = scrollingContents({
      step: () => ({ y: 0, height: 25_000, viewportHeight: 900 }),
      resetFails: true
    })

    const record = await scrollUnderFakeTime(wc, 10_000)

    expect(record).toMatchObject({ outcome: 'height-cap', scrollLockLifted: false })
    expect(logged).toHaveBeenCalledWith(
      'backgroundRenderer',
      'backgroundRenderer.scroll_reset_failed',
      undefined,
      expect.any(Error)
    )
    logged.mockRestore()
  })

  it('keeps scrolling past a bottom when the page grows before the stall count ends', async () => {
    // A feed whose next chunk lands two steps after each bottom: 3000px, then
    // 4000px, and so on, until the deadline.
    const { wc } = scrollingContents({
      step: (call) => {
        const height = 3000 + Math.floor(call / 3) * 1000
        return { y: height - 900, height, viewportHeight: 900 }
      }
    })

    const record = await scrollUnderFakeTime(wc, 10_000)

    expect(record).toMatchObject({ outcome: 'time-budget', endHeight: 9000 })
  })

  it.each([
    ['falls at every step', (call: number) => 20_000 - call * 100],
    ['moves down and up at every step', (call: number) => (call % 2 === 0 ? 3000 : 2900)]
  ])('runs to the deadline at the bottom of a page whose height %s', async (_name, heightAt) => {
    const { wc } = scrollingContents({
      step: (call) => {
        const height = heightAt(call)
        return { y: height - 900, height, viewportHeight: 900 }
      }
    })

    const record = await scrollUnderFakeTime(wc, 10_000)

    expect(record).toMatchObject({ outcome: 'time-budget' })
  })

  it('restarts the stall count when a step moves on to a second pane', async () => {
    // Pane A (6000px) at its end for two steps, then pane B (3000px) for two
    // steps that each count as a stall on their own pane, then A again: no
    // three stalls run together until A has three steps to itself.
    const heights = [6000, 6000, 3000, 3000, 6000, 6000, 6000, 6000]
    const { wc, scripts } = scrollingContents({
      step: (call) => {
        const height = heights[Math.min(call, heights.length - 1)]
        return { y: height - 900, height, viewportHeight: 900 }
      }
    })

    const record = await scrollUnderFakeTime(wc, 60_000)

    expect(record).toMatchObject({ outcome: 'stopped-growing', endHeight: 6000 })
    expect(scripts.filter((s) => s.includes('root.scrollTop + viewportHeight'))).toHaveLength(8)
  })
})

// A scrollable box with the browser's clamping: scrollTop stays within
// [0, scrollHeight - clientHeight]. With overflow: hidden it does not move,
// which models a document that cannot move from script, as in a Chromium page
// with no doctype. A standards-mode document with overflow: hidden still moves.
class FakeScroller {
  scrollTop = 0
  style = { overflow: '' }
  constructor(
    readonly name: string,
    public scrollHeight: number,
    readonly clientHeight: number
  ) {}
  scrollTo({ top }: { top: number }) {
    if (this.style.overflow === 'hidden') return
    this.scrollTop = Math.max(0, Math.min(top, this.scrollHeight - this.clientHeight))
  }
}

// Runs the step script against a standards-mode document root and the inner
// boxes `querySelectorAll('body *')` returns, in a 900px-tall window, and names
// the box each step moved. `body` is a box with no size unless one is given, and
// null for a document with no body.
function stepRunner(doc: FakeScroller, inner: FakeScroller[], body?: FakeScroller | null) {
  const context = {
    document: {
      compatMode: 'CSS1Compat',
      scrollingElement: doc,
      documentElement: doc,
      body: body === undefined ? {} : body,
      querySelectorAll: () => inner
    },
    window: { innerHeight: 900 }
  }
  const boxes = body ? [doc, body, ...inner] : [doc, ...inner]
  return () => {
    const before = boxes.map((box) => box.scrollTop)
    const state = runInNewContext(SCROLL_STEP_SCRIPT, context) as StepState
    const moved = boxes.filter((box, i) => box.scrollTop !== before[i])
    return { state, moved: moved.map((box) => box.name) }
  }
}

// Which root the step script scrolls, in the root choice the Electron runs in
// the validation record exercise on real pages.
describe('the Scroll-to-load step script', () => {
  it('scrolls an inner panel once the document, overflowing by its margin, is at its end', () => {
    // body{height:100vh} with the default 8px margin: the document overflows
    // by 16px, and the content scrolls in <main>.
    const doc = new FakeScroller('document', 916, 900)
    const main = new FakeScroller('main', 10_001, 900)
    const step = stepRunner(doc, [main])

    expect(step().moved).toEqual(['document'])
    const rest = Array.from({ length: 12 }, step)

    expect(rest[0].moved).toEqual(['main'])
    expect(main.scrollTop).toBe(9101)
    // With every root at its end, the step reports the panel, not the
    // document, so the stall detector reads the panel's height.
    expect(rest.at(-1)).toEqual({
      state: { y: 9101, height: 10_001, viewportHeight: 900 },
      moved: []
    })
  })

  it('scrolls both panes of a two-pane page, the larger first, and ends on the larger', () => {
    const doc = new FakeScroller('document', 900, 900)
    const nav = new FakeScroller('nav', 3000, 900)
    const main = new FakeScroller('main', 6000, 900)
    const step = stepRunner(doc, [nav, main])

    const moved = Array.from({ length: 12 }, step)

    expect(moved.map((s) => s.moved.join())).toEqual([
      ...Array(6).fill('main'),
      ...Array(3).fill('nav'),
      '',
      '',
      ''
    ])
    expect(nav.scrollTop).toBe(2100)
    expect(main.scrollTop).toBe(5100)
    expect(moved.at(-1)!.state).toEqual({ y: 5100, height: 6000, viewportHeight: 900 })
  })

  it('reports a document at its end rather than nothing to scroll', () => {
    const doc = new FakeScroller('document', 3000, 900)
    doc.scrollTop = 2100

    expect(stepRunner(doc, [])()).toEqual({
      state: { y: 2100, height: 3000, viewportHeight: 900 },
      moved: []
    })
  })

  it('returns to an inner panel that grew after reaching its end', () => {
    const doc = new FakeScroller('document', 916, 900)
    const main = new FakeScroller('main', 2001, 900)
    const step = stepRunner(doc, [main])
    for (let i = 0; i < 4; i++) step()
    expect(main.scrollTop).toBe(1101)

    main.scrollHeight = 4001

    expect(step().moved).toEqual(['main'])
  })

  it('finds nothing to scroll on a page that does not overflow', () => {
    const doc = new FakeScroller('document', 900, 900)
    const short = new FakeScroller('short', 900, 900)

    expect(stepRunner(doc, [short])().state).toBeNull()
  })

  // #2005: a doctype and html, body { height: 100%; overflow: hidden }. The
  // document overflows by body's 8px margin and the content scrolls in body,
  // which a script can still move.
  it('scrolls body once the document, overflowing by its margin, is at its end', () => {
    const doc = new FakeScroller('document', 908, 900)
    const body = new FakeScroller('body', 5042, 900)
    const step = stepRunner(doc, [], body)

    const moved = Array.from({ length: 9 }, step)

    expect(moved.map((s) => s.moved.join())).toEqual([
      'document',
      ...Array(5).fill('body'),
      '',
      '',
      ''
    ])
    expect(body.scrollTop).toBe(4142)
    expect(moved.at(-1)!.state).toEqual({ y: 4142, height: 5042, viewportHeight: 900 })
  })

  it('scrolls a larger inner panel before a body that can move, and ends on the panel', () => {
    const doc = new FakeScroller('document', 900, 900)
    const body = new FakeScroller('body', 3000, 900)
    const main = new FakeScroller('main', 6000, 900)
    const step = stepRunner(doc, [main], body)

    const moved = Array.from({ length: 12 }, step)

    expect(moved.map((s) => s.moved.join())).toEqual([
      ...Array(6).fill('main'),
      ...Array(3).fill('body'),
      '',
      '',
      ''
    ])
    expect(moved.at(-1)!.state).toEqual({ y: 5100, height: 6000, viewportHeight: 900 })
  })

  it('scrolls a body with more overflow before an inner panel, and ends on body', () => {
    const doc = new FakeScroller('document', 900, 900)
    const body = new FakeScroller('body', 6000, 900)
    const main = new FakeScroller('main', 3000, 900)
    const step = stepRunner(doc, [main], body)

    const moved = Array.from({ length: 12 }, step)

    expect(moved.map((s) => s.moved.join())).toEqual([
      ...Array(6).fill('body'),
      ...Array(3).fill('main'),
      '',
      '',
      ''
    ])
    expect(moved.at(-1)!.state).toEqual({ y: 5100, height: 6000, viewportHeight: 900 })
  })

  it('finds nothing to scroll, rather than throwing, in a document with no body', () => {
    // An SVG document has no body.
    const doc = new FakeScroller('document', 900, 900)

    expect(stepRunner(doc, [], null)().state).toBeNull()
  })
})

// Image Source Pinning (#1843, ADR-0055, rulings of 2026-10-26): the
// isolated-world scripts, run over fake images.
describe('the Image Source Pinning scripts', () => {
  // The settle wait's last check, then the pin, as the render runs them.
  const settleThenPin = (world: Context): unknown => {
    inWorld(world, IMAGE_SETS_LOADING_SCRIPT)
    return inWorld(world, PIN_IMAGE_SOURCES_SCRIPT)
  }

  it('sets the src of each displayed srcset image outside a picture to its currentSrc', () => {
    const page = fiveImagePage()
    const world = pinWorld(() => Object.values(page))

    expect(settleThenPin(world)).toBe(3)

    expect(Object.fromEntries(page.srcsetOnly.attributes)).toEqual({
      srcset: '/srcset-only-1x.png 1x, /srcset-only-2x.png 2x',
      src: `${ORIGIN}/srcset-only-1x.png`
    })
    expect(Object.fromEntries(page.srcAndSrcset.attributes)).toEqual({
      src: `${ORIGIN}/srcset-with-src-1x.png`,
      srcset: '/srcset-with-src-1x.png 1x, /srcset-with-src-2x.png 2x'
    })
    expect(Object.fromEntries(page.widths.attributes)).toEqual({
      srcset: `${ORIGIN}/srcset-w-400.png 400w`,
      sizes: '10px',
      src: `${ORIGIN}/srcset-w-400.png`
    })
    expect(inWorld(world, PINNED_COUNTS_SCRIPT)).toEqual({
      pinnedImages: 3,
      pinnedImagesNotLoaded: 0
    })
  })

  // Ruled 2026-10-30 (#1843): an image displayed from a candidate whose density is not 1x keeps
  // it. The browser adds `src` to a set with no width descriptor as a 1x candidate, so the set
  // is narrowed to one width candidate with a `sizes` that gives the same density.
  it.each([
    ['2x', '/only-2x.png 2x', '/only-2x.png', '500px'],
    ['1.5x', '/only-1-5x.png 1.5x', '/only-1-5x.png', '666.6666666666666px'],
    [
      '3x, after a 0.5x one',
      '/half.png 0.5x, /triple.png 3x',
      '/triple.png',
      '333.3333333333333px'
    ],
    ['2x, with a src it did not display', '/two.png 2x', '/two.png', '500px', '/fallback.png']
  ])(
    'narrows the set of an image displayed at %s to that candidate, keeping its density',
    (_name, srcset, displayed, sizes, src?: string) => {
      const img = new FakeImage(
        src === undefined ? { srcset } : { src, srcset },
        `${ORIGIN}${displayed}`
      )
      expect(settleThenPin(pinWorld(() => [img]))).toBe(1)
      expect(Object.fromEntries(img.attributes)).toEqual({
        srcset: `${ORIGIN}${displayed} 1000w`,
        sizes,
        src: `${ORIGIN}${displayed}`
      })
    }
  )

  it('narrows an image displayed from a width candidate to it, keeping the page sizes', () => {
    const img = new FakeImage(
      { srcset: '/w-800.png 800w, /w-400.png 400w', sizes: '(min-width: 1px) 200px, 50vw' },
      `${ORIGIN}/w-400.png`
    )
    settleThenPin(pinWorld(() => [img]))
    expect(Object.fromEntries(img.attributes)).toEqual({
      srcset: `${ORIGIN}/w-400.png 400w`,
      sizes: '(min-width: 1px) 200px, 50vw',
      src: `${ORIGIN}/w-400.png`
    })
  })

  // A set with a width candidate takes no 1x candidate from `src`, so a `src` that is also one
  // of the width candidates still names one candidate.
  it('narrows an image whose src is also its displayed width candidate to that candidate', () => {
    const img = new FakeImage(
      { src: '/a-400.png', srcset: '/a-400.png 400w, /a-800.png 800w', sizes: '200px' },
      `${ORIGIN}/a-400.png`
    )
    settleThenPin(pinWorld(() => [img]))
    expect(Object.fromEntries(img.attributes)).toEqual({
      src: `${ORIGIN}/a-400.png`,
      srcset: `${ORIGIN}/a-400.png 400w`,
      sizes: '200px'
    })
  })

  it('leaves the set of an image displayed from its src or a 1x candidate as it was', () => {
    const fromSrc = new FakeImage({ src: '/e.png', srcset: '/e-2x.png 2x' }, `${ORIGIN}/e.png`)
    const bare = new FakeImage({ srcset: '/bare.png, /bare-2x.png 2x' }, `${ORIGIN}/bare.png`)
    settleThenPin(pinWorld(() => [fromSrc, bare]))
    expect(Object.fromEntries(fromSrc.attributes)).toEqual({
      src: `${ORIGIN}/e.png`,
      srcset: '/e-2x.png 2x'
    })
    expect(Object.fromEntries(bare.attributes)).toEqual({
      srcset: '/bare.png, /bare-2x.png 2x',
      src: `${ORIGIN}/bare.png`
    })
  })

  it('keeps the whole set when the displayed candidate cannot be told apart, or is not in it', () => {
    // `src` joins the set at 1x with the URL of its 2x candidate.
    const twice = new FakeImage({ src: '/f.png', srcset: '/f.png 2x' }, `${ORIGIN}/f.png`)
    const listedTwice = new FakeImage({ srcset: '/g.png 2x, /g.png 3x' }, `${ORIGIN}/g.png`)
    const notListed = new FakeImage({ srcset: '/h.png 2x' }, `${ORIGIN}/elsewhere.png`)
    expect(settleThenPin(pinWorld(() => [twice, listedTwice, notListed]))).toBe(3)
    expect(twice.attributes.get('srcset')).toBe('/f.png 2x')
    expect(listedTwice.attributes.get('srcset')).toBe('/g.png 2x, /g.png 3x')
    expect(notListed.attributes.get('srcset')).toBe('/h.png 2x')
    for (const img of [twice, listedTwice, notListed]) {
      expect(img.attributes.has('sizes')).toBe(false)
      expect(img.src).toBe(img.currentSrc)
    }
  })

  // The standard's srcset parser: a URL may hold a comma, a descriptor list may hold one inside
  // parentheses, and a candidate with an invalid descriptor is dropped.
  it.each([
    ['a URL holding a comma', ' /j,x.png 2x ,/k.png 3x', '/j,x.png', { x: 2 }],
    ['a URL ending in commas', '/l.png,, /l.png 2x', '/l.png', null],
    ['a bare URL ending in a comma beside its own 2x', '/u.png, /u.png 2x', '/u.png', null],
    ['a width with a future height', '/n.png 400w 300h, /o.png 800w', '/n.png', { w: 400 }],
    ['a dropped height with no width', '/p.png 300h, /p.png 2x', '/p.png', { x: 2 }],
    ['a dropped zero width', '/q.png 0w, /q.png 3x', '/q.png', { x: 3 }],
    ['a dropped bad density', '/r.png 2q, /r.png 1.5e0x', '/r.png', { x: 1.5 }],
    ['a dropped parenthesised list', '/s.png (2x 3x), /s.png 2x', '/s.png', { x: 2 }],
    ['a dropped negative density', '/t.png -2x, /t.png 4x', '/t.png', { x: 4 }]
  ])(
    'parses %s as the browser does',
    (_name, srcset, displayed, candidate: { x?: number; w?: number } | null) => {
      const img = new FakeImage({ srcset }, `${ORIGIN}${displayed}`)
      settleThenPin(pinWorld(() => [img]))
      const narrowed = candidate?.w
        ? `${ORIGIN}${displayed} ${candidate.w}w`
        : candidate?.x
          ? `${ORIGIN}${displayed} 1000w`
          : srcset
      expect(img.attributes.get('srcset')).toBe(narrowed)
      if (candidate?.x) expect(img.attributes.get('sizes')).toBe(`${1000 / candidate.x}px`)
    }
  )

  it('leaves a picture image, a plain one, one still loading, a failed one and a blob: one as they were', () => {
    const page = fiveImagePage()
    settleThenPin(pinWorld(() => Object.values(page)))

    const { picture, plain, loading, failed, blob } = page
    for (const img of [picture, plain, loading, failed, blob]) expect(img.assigned).toEqual([])
    expect(Object.fromEntries(picture.attributes)).toEqual({
      src: '/picture-fallback.png',
      srcset: '/picture-own.png 1x'
    })
    expect(Object.fromEntries(loading.attributes)).toEqual({ srcset: '/slow.png 1x' })
    expect(Object.fromEntries(failed.attributes)).toEqual({ srcset: '/missing.png 1x' })
    expect(Object.fromEntries(blob.attributes)).toEqual({ srcset: `blob:${ORIGIN}/7f3c 1x` })
  })

  it('pins nothing and counts 0 on a page with no srcset image', () => {
    const world = pinWorld(() => [new FakeImage({ src: '/plain.png' }, `${ORIGIN}/plain.png`)])
    expect(settleThenPin(world)).toBe(0)
    expect(inWorld(world, PINNED_COUNTS_SCRIPT)).toEqual({
      pinnedImages: 0,
      pinnedImagesNotLoaded: 0
    })
  })

  it('counts the images offered as sets still loading, outside a picture', () => {
    const page = fiveImagePage()
    const pictureLoading = new FakeImage({ srcset: '/p.png 1x' }, '', 'loading', 'shown', {
      localName: 'picture'
    })
    const plainLoading = new FakeImage({ src: '/q.png' }, '', 'loading')
    const world = pinWorld(() => [...Object.values(page), pictureLoading, plainLoading])

    expect(inWorld(world, IMAGE_SETS_LOADING_SCRIPT)).toBe(1)
    page.loading.hold('failed')
    expect(inWorld(world, IMAGE_SETS_LOADING_SCRIPT)).toBe(0)
  })

  it('counts a pinned image as not loaded while it loads, and after the load fails', () => {
    const loads = new FakeImage({ srcset: '/a.png 1x' }, `${ORIGIN}/a.png`, 'shown', 'loading')
    const fails = new FakeImage({ srcset: '/b.png 1x' }, `${ORIGIN}/b.png`, 'shown', 'failed')
    const shown = new FakeImage({ srcset: '/c.png 1x' }, `${ORIGIN}/c.png`)
    const world = pinWorld(() => [loads, fails, shown])

    expect(settleThenPin(world)).toBe(3)
    expect(inWorld(world, PINNED_LOADING_SCRIPT)).toBe(1)
    expect(inWorld(world, PINNED_COUNTS_SCRIPT)).toEqual({
      pinnedImages: 3,
      pinnedImagesNotLoaded: 2
    })
    loads.hold('shown')
    expect(inWorld(world, PINNED_LOADING_SCRIPT)).toBe(0)
    expect(inWorld(world, PINNED_COUNTS_SCRIPT)).toEqual({
      pinnedImages: 3,
      pinnedImagesNotLoaded: 1
    })
  })

  it('counts again over the DOM: an image the page removed or pointed elsewhere is not pinned', () => {
    const removed = new FakeImage({ srcset: '/a.png 1x' }, `${ORIGIN}/a.png`)
    const moved = new FakeImage({ srcset: '/b.png 1x' }, `${ORIGIN}/b.png`)
    const kept = new FakeImage({ srcset: '/c.png 1x' }, `${ORIGIN}/c.png`)
    const world = pinWorld(() => [removed, moved, kept])
    expect(settleThenPin(world)).toBe(3)

    removed.isConnected = false
    moved.attributes.set('src', '/elsewhere.png')

    expect(inWorld(world, PINNED_COUNTS_SCRIPT)).toEqual({
      pinnedImages: 1,
      pinnedImagesNotLoaded: 0
    })
  })

  it('leaves an image with a natural width or height of 0 as it is, as not displayed', () => {
    const noHeight = new FakeImage({ srcset: '/h.png 1x' }, `${ORIGIN}/h.png`)
    const noWidth = new FakeImage({ srcset: '/w.png 1x' }, `${ORIGIN}/w.png`)
    noHeight.naturalHeight = 0
    noWidth.naturalWidth = 0

    expect(settleThenPin(pinWorld(() => [noHeight, noWidth]))).toBe(0)
    expect(noHeight.assigned).toEqual([])
    expect(noWidth.assigned).toEqual([])
  })

  // Ruled 2026-10-26: an image still loading when the settle wait ends is left out of the pin.
  it('leaves out an image still loading when the settle wait ended, though it has loaded since', () => {
    const late = new FakeImage({ srcset: '/late.png 1x' }, `${ORIGIN}/late.png`, 'loading')
    const shown = new FakeImage({ srcset: '/shown.png 1x' }, `${ORIGIN}/shown.png`)
    const world = pinWorld(() => [late, shown])

    expect(inWorld(world, IMAGE_SETS_LOADING_SCRIPT)).toBe(1)
    late.hold('shown')

    expect(inWorld(world, PIN_IMAGE_SOURCES_SCRIPT)).toBe(1)
    expect(late.assigned).toEqual([])
    expect(Object.fromEntries(late.attributes)).toEqual({ srcset: '/late.png 1x' })
    expect(inWorld(world, PINNED_COUNTS_SCRIPT)).toEqual({
      pinnedImages: 1,
      pinnedImagesNotLoaded: 0
    })
  })

  it('pins an image that settled by the last check of the settle wait', () => {
    const late = new FakeImage({ srcset: '/late.png 1x' }, `${ORIGIN}/late.png`, 'loading')
    const world = pinWorld(() => [late])

    expect(inWorld(world, IMAGE_SETS_LOADING_SCRIPT)).toBe(1)
    late.hold('shown')
    expect(inWorld(world, IMAGE_SETS_LOADING_SCRIPT)).toBe(0)

    expect(inWorld(world, PIN_IMAGE_SOURCES_SCRIPT)).toBe(1)
  })

  it('throws when the world holds no settle record or no pin, as after the page was replaced', () => {
    const world = pinWorld(() => [])
    expect(() => inWorld(world, PIN_IMAGE_SOURCES_SCRIPT)).toThrow('The settle wait left no record')
    expect(() => inWorld(world, PINNED_LOADING_SCRIPT)).toThrow('The pinned images are gone')
    expect(() => inWorld(world, PINNED_COUNTS_SCRIPT)).toThrow('The pinned images are gone')
  })
})

// The main process's side: its clock bounds both waits, and every script runs
// in the pin's isolated world.
describe('settleImageSets, pinImageSources and countPinnedImages', () => {
  beforeEach(() => {
    vi.useFakeTimers()
  })

  afterEach(() => {
    vi.useRealTimers()
  })

  // A WebContents whose isolated world holds `images`, recording each call.
  function worldContents(images: FakeImage[]) {
    const world = pinWorld(() => images)
    const calls: Array<{ worldId: number; code: string; at: number }> = []
    const wc = {
      async executeJavaScriptInIsolatedWorld(worldId: number, [{ code }]: Array<{ code: string }>) {
        calls.push({ worldId, code, at: Date.now() })
        return inWorld(world, code)
      }
    }
    return { wc: wc as unknown as WebContents, calls }
  }

  async function underFakeTime<T>(pending: Promise<T>): Promise<T> {
    await vi.runAllTimersAsync()
    return pending
  }

  it('waits for an image offered as a set to settle, and no longer', async () => {
    const late = new FakeImage({ srcset: '/late.png 1x' }, '', 'loading')
    const { wc } = worldContents([late])
    const startedAt = Date.now()
    setTimeout(() => late.hold('shown'), 120)

    await underFakeTime(settleImageSets(wc, 5_000))

    expect(Date.now() - startedAt).toBeGreaterThanOrEqual(120)
    expect(Date.now() - startedAt).toBeLessThan(250)
  })

  it('stops waiting for images that never settle when the wait ends on the main clock', async () => {
    const { wc, calls } = worldContents([new FakeImage({ srcset: '/x.png 1x' }, '', 'loading')])
    const startedAt = Date.now()

    await underFakeTime(settleImageSets(wc, 2_000))

    expect(Date.now() - startedAt).toBe(2_000)
    expect(calls.at(-1)!.at - startedAt).toBe(2_000)
  })

  it('checks once, and does not wait, with no time', async () => {
    const { wc, calls } = worldContents([new FakeImage({ srcset: '/x.png 1x' }, '', 'loading')])
    await underFakeTime(settleImageSets(wc, 0))
    expect(calls).toHaveLength(1)
  })

  it('pins, waits on the main clock for a pinned image that loads, then counts the parsed part', async () => {
    const page = fiveImagePage()
    page.widths = new FakeImage({ srcset: '/w.png 400w' }, `${ORIGIN}/w.png`, 'shown', 'loading')
    const { wc, calls } = worldContents(Object.values(page))
    await underFakeTime(settleImageSets(wc, 0))
    calls.length = 0
    const startedAt = Date.now()

    await underFakeTime(pinImageSources(wc, 1_000))

    expect(Date.now() - startedAt).toBe(1_000)
    expect(calls[0].code).toBe(PIN_IMAGE_SOURCES_SCRIPT)
    expect(calls.slice(1).every(({ code }) => code === PINNED_LOADING_SCRIPT)).toBe(true)

    const part = await countPinnedImages(wc)
    expect(part).toEqual({ present: true, pinnedImages: 3, pinnedImagesNotLoaded: 1 })
    expect(new Set(calls.map(({ worldId }) => worldId))).toEqual(new Set([PIN_WORLD_ID]))
    expect(calls.at(-1)!.code).toBe(PINNED_COUNTS_SCRIPT)
  })

  const contents = (answer: () => unknown): WebContents =>
    ({
      executeJavaScriptInIsolatedWorld: async (_worldId: number, [{ code }]: { code: string }[]) =>
        code === PINNED_COUNTS_SCRIPT ? answer() : 0
    }) as unknown as WebContents

  it.each([
    ['a not-loaded count above the pinned count', { pinnedImages: 1, pinnedImagesNotLoaded: 2 }],
    ['a fraction', { pinnedImages: 1.5, pinnedImagesNotLoaded: 0 }],
    ['a negative count', { pinnedImages: -1, pinnedImagesNotLoaded: 0 }],
    ['a missing count', { pinnedImages: 1 }],
    ['no object at all', null]
  ])('fails on %s, rather than signing it', async (_name, answer) => {
    await expect(countPinnedImages(contents(() => answer))).rejects.toThrow(
      /^Image Source Pinning returned counts the schema refuses: /
    )
  })

  it('fails when a script throws', async () => {
    const throwing = {
      executeJavaScriptInIsolatedWorld: async () => {
        throw new Error('Script failed to execute')
      }
    } as unknown as WebContents
    await expect(pinImageSources(throwing, 0)).rejects.toThrow('Script failed to execute')
    await expect(countPinnedImages(throwing)).rejects.toThrow('Script failed to execute')
  })
})

// A WebContents that runs every script of the phase, the unlock, the steps and
// the reset, against a standards-mode document root with no inner boxes, in a
// 900px-tall window. `quirks` models Chromium's quirks mode with a body that is
// itself scrollable: no scrolling element, so the document root is `html`.
// `afterScript` runs after each script.
function pageContents(
  doc: FakeScroller,
  body: { style: { overflow: string } },
  { quirks = false, afterScript = () => {} }: { quirks?: boolean; afterScript?: () => void } = {}
): WebContents {
  const context = {
    document: {
      compatMode: quirks ? 'BackCompat' : 'CSS1Compat',
      scrollingElement: quirks ? null : doc,
      documentElement: doc,
      body,
      querySelectorAll: () => []
    },
    window: { innerHeight: 900, scrollTo: () => {} }
  }
  const wc = {
    async executeJavaScript(script: string) {
      const result: unknown = runInNewContext(script, context)
      afterScript()
      return result
    }
  }
  return wc as unknown as WebContents
}

// Whether the phase lifts a scroll lock, decided by the page's own scripts
// rather than a canned unlock result.
describe('the Scroll-to-load scroll lock', () => {
  beforeEach(() => {
    vi.useFakeTimers()
  })

  afterEach(() => {
    vi.useRealTimers()
  })

  it('lifts no lock on a page that starts at its end', async () => {
    // A page loaded at a fragment near its bottom.
    const doc = new FakeScroller('document', 5000, 900)
    doc.scrollTop = 4100
    const body = { style: { overflow: '' } }

    const record = await scrollUnderFakeTime(pageContents(doc, body), 60_000)

    expect(record).toEqual({
      requested: true,
      ran: true,
      outcome: 'stopped-growing',
      endHeight: 5000,
      scrollLockLifted: false
    })
    expect([doc.style.overflow, body.style.overflow]).toEqual(['', ''])
  })

  it.each([
    ['at its top', 0],
    ['after it scrolled itself to its end', 4100]
  ])('lifts and restores the lock of a page locked %s', async (_name, startTop) => {
    const doc = new FakeScroller('document', 5000, 900)
    doc.scrollTop = startTop
    doc.style.overflow = 'hidden'
    const body = { style: { overflow: 'hidden' } }

    const record = await scrollUnderFakeTime(pageContents(doc, body), 60_000)

    expect(record).toEqual({
      requested: true,
      ran: true,
      outcome: 'stopped-growing',
      endHeight: 5000,
      scrollLockLifted: true
    })
    expect([doc.style.overflow, body.style.overflow]).toEqual(['hidden', 'hidden'])
  })

  // With no doctype and html, body { height: 100%; overflow: hidden }, Chromium
  // moves body from script, as in standards mode, but the phase keeps lifting
  // the lock there rather than scrolling body. Body starts where a fragment
  // left it, and the reset, which returns only a standards-mode body to its
  // top, leaves it there too.
  it('lifts and restores the lock of a quirks-mode page whose body could move', async () => {
    const html = new FakeScroller('html', 5042, 900)
    html.style.overflow = 'hidden'
    const body = new FakeScroller('body', 5042, 900)
    body.scrollTop = 2000
    let bodyMoved = false
    const afterScript = () => {
      bodyMoved ||= body.scrollTop !== 2000
    }

    const wc = pageContents(html, body, { quirks: true, afterScript })
    const record = await scrollUnderFakeTime(wc, 60_000)

    expect(record).toEqual({
      requested: true,
      ran: true,
      outcome: 'stopped-growing',
      endHeight: 5042,
      scrollLockLifted: true
    })
    expect(bodyMoved).toBe(false)
    expect([html.style.overflow, body.style.overflow]).toEqual(['hidden', ''])
  })

  // #2005: a doctype and html, body { height: 100%; overflow: hidden } set in a
  // style sheet, with the content in body. The document overflows by body's
  // margin, or not at all with the margin set to 0.
  it.each([
    ['loaded at its top', 908, 0, 0],
    ['loaded at its top, with no margin on body', 900, 0, 0],
    ['loaded at a fragment near its end', 908, 8, 4142]
  ])(
    'scrolls body to its end and lifts no lock on a full-height locked page %s',
    async (_name, docHeight, docTop, bodyTop) => {
      const doc = new FakeScroller('document', docHeight, 900)
      doc.scrollTop = docTop
      const body = new FakeScroller('body', 5042, 900)
      body.scrollTop = bodyTop
      const overflow: string[][] = []
      const bodyTops: number[] = []
      const afterScript = () => {
        overflow.push([doc.style.overflow, body.style.overflow])
        bodyTops.push(body.scrollTop)
      }

      const record = await scrollUnderFakeTime(pageContents(doc, body, { afterScript }), 60_000)

      expect(record).toEqual({
        requested: true,
        ran: true,
        outcome: 'stopped-growing',
        endHeight: 5042,
        scrollLockLifted: false
      })
      expect(overflow.length).toBeGreaterThan(3)
      expect(overflow.every(([h, b]) => h === '' && b === '')).toBe(true)
      // The steps leave body at its end, and the reset returns it to its top
      // for the artifacts.
      expect(bodyTops.at(-2)).toBe(4142)
      expect(body.scrollTop).toBe(0)
    }
  )
})

// A WebContents whose debugger reports `content` as the CSS content size and
// returns `png` as the captured image.
function screenshotContents(
  content: { width: number; height: number },
  png: Buffer
): { wc: WebContents; clips: unknown[] } {
  const clips: unknown[] = []
  const wc = {
    debugger: {
      async sendCommand(cmd: string, params?: { clip?: unknown }) {
        if (cmd === 'Page.getLayoutMetrics') return { cssContentSize: { x: 0, y: 0, ...content } }
        clips.push(params?.clip)
        return { data: png.toString('base64') }
      }
    }
  }
  return { wc: wc as unknown as WebContents, clips }
}

async function solid(width: number, height: number): Promise<Buffer> {
  return sharp({ create: { width, height, channels: 3, background: RED } })
    .png()
    .toBuffer()
}

// D6 of docs/plans/2026-10-10-capture-engine-first-slice.md.
describe('captureFullPageScreenshot', () => {
  it('records a screenshot that was neither scaled, cut short, nor trimmed', async () => {
    const image = await solid(1280, 3000)
    const { wc } = screenshotContents({ width: 1280, height: 3000 }, image)

    const { png, record } = await captureFullPageScreenshot(wc)

    expect(png.equals(image)).toBe(true)
    expect(record).toEqual({
      scaled: false,
      truncated: false,
      trimmed: false,
      contentWidth: 1280,
      contentHeight: 3000,
      width: 1280,
      height: 3000
    })
  })

  it('records a trim and the trimmed PNG dimensions', async () => {
    const image = await pageWithTrailingBackground(400, 3000, 1000, WHITE, RED)
    const { wc } = screenshotContents({ width: 400, height: 3000 }, image)

    const { png, record } = await captureFullPageScreenshot(wc)

    expect(await heightOf(png)).toBe(1008)
    expect(record).toMatchObject({ trimmed: true, contentHeight: 3000, width: 400, height: 1008 })
    expect(record).toMatchObject({ scaled: false, truncated: false })
  })

  it('records a scale below 1 for content wider than the texture ceiling', async () => {
    const { wc, clips } = screenshotContents({ width: 20_000, height: 1000 }, await solid(16, 8))

    const { record } = await captureFullPageScreenshot(wc)

    expect(clips[0]).toMatchObject({ width: 20_000, height: 1000, scale: 16_384 / 20_000 })
    expect(record).toEqual({
      scaled: true,
      truncated: false,
      trimmed: false,
      contentWidth: 20_000,
      contentHeight: 1000,
      width: 16,
      height: 8
    })
  })

  it('records a screenshot cut short of a page taller than the pixel budget', async () => {
    const { wc, clips } = screenshotContents({ width: 1280, height: 40_000 }, await solid(16, 8))

    const { record } = await captureFullPageScreenshot(wc)

    expect(clips[0]).toMatchObject({ height: 16_384, scale: 1 })
    expect(record).toMatchObject({
      scaled: false,
      truncated: true,
      contentWidth: 1280,
      contentHeight: 40_000
    })
  })

  it('records no trim when the trim fails, and keeps the image it was given', async () => {
    // A PNG signature and header with no image data: sharp cannot decode it,
    // and its header still states its dimensions.
    const headerOnly = (await solid(640, 480)).subarray(0, 33)
    const { wc } = screenshotContents({ width: 640, height: 480 }, headerOnly)

    const { png, record } = await captureFullPageScreenshot(wc)

    expect(png.equals(headerOnly)).toBe(true)
    expect(record).toMatchObject({ trimmed: false, width: 640, height: 480 })
  })

  it('fails the render on an image that is not a PNG', async () => {
    const { wc } = screenshotContents({ width: 10, height: 10 }, Buffer.from('not a png at all'))

    await expect(captureFullPageScreenshot(wc)).rejects.toThrow('The screenshot is not a PNG')
  })

  // Each check on its own: the rest of the image is a real PNG's.
  it.each([
    ['is cut off before the end of its header', (png: Buffer) => png.subarray(0, 23)],
    [
      'has a wrong signature byte',
      (png: Buffer) => Buffer.concat([Buffer.from([0]), png.subarray(1)])
    ],
    [
      'does not start with an IHDR chunk',
      (png: Buffer) => Buffer.concat([png.subarray(0, 12), Buffer.from('IDAT'), png.subarray(16)])
    ]
  ])('fails the render on an image that %s', async (_name, damage) => {
    const { wc } = screenshotContents({ width: 16, height: 8 }, damage(await solid(16, 8)))

    await expect(captureFullPageScreenshot(wc)).rejects.toThrow('The screenshot is not a PNG')
  })
})

const IDS = { captureId: 'capture-1929', toolVersion: '1.0.1-test' }

describe('renderPageInHiddenWindow', () => {
  beforeAll(async () => {
    // A tiny valid PNG for the mocked CDP captureScreenshot to return.
    const png = await sharp({ create: { width: 100, height: 100, channels: 3, background: WHITE } })
      .png()
      .toBuffer()
    ctl.pngBase64 = png.toString('base64')
  })

  beforeEach(() => {
    ctl.loadUrlShouldReject = false
    ctl.loadUrlShouldHang = false
    ctl.blocker = null
    ctl.createdWindows = 0
    ctl.hop = null
    ctl.lastHop = null
    ctl.egress = { kind: 'direct' }
    ctl.loadUrlError = null
    ctl.calls = []
    ctl.order = []
    ctl.failingCommands = new Set()
    ctl.bodyHangs = false
    ctl.writerThrows = false
    ctl.writerHangs = false
    ctl.writerDelayMs = 0
    ctl.duringWrite = null
    ctl.savedPaths = []
    ctl.isPackaged = false
    ctl.lateEvent = false
    resetPrint()
    resetPin()
    ctl.navigatesTo = null
    delete process.env[E2E_TRUSTED_CERT_SWITCH]
    vi.spyOn(console, 'error').mockImplementation(() => {})
  })

  it.each([
    { page: 'a body with no text', body: { innerText: '' }, text: '' },
    { page: 'no body', body: null, text: undefined }
  ])('returns text $text for a page with $page (#2164)', async ({ body, text }) => {
    ctl.pageBody = body
    const result = await renderPageInHiddenWindow('https://example.test/', {
      timeoutMs: 60_000,
      ...IDS
    })
    expect(result.title).toBe('Mock Title')
    expect(result.text).toBe(text)
    // Drained first, or the lazily opened stream fails on the file cleanup unlinks.
    for await (const chunk of result.mhtmlStream) void chunk
    await result.cleanup()
  })

  it('renders a page end-to-end and returns forensic artifacts', async () => {
    const consentBlocker = {
      enableBlockingInSession: vi.fn(),
      isBlockingEnabled: vi.fn(() => true),
      disableBlockingInSession: vi.fn()
    }
    ctl.blocker = consentBlocker

    // Past the end reserve, so the scroll phase gets a budget.
    const result = await renderPageInHiddenWindow('https://example.test/', {
      timeoutMs: 60_000,
      ...IDS
    })

    expect(Buffer.isBuffer(result.screenshot)).toBe(true)
    expect(result.text).toBe('hello world')
    expect(result.title).toBe('Mock Title')
    expect(result.finalUrl).toBe('https://example.test/final')
    expect(result.httpStatus).toBe(200)
    expect(result.userAgent).toBe('MockAgent/1.0')
    expect(result.browserVersion).toContain('Chrome/')
    // The fake's first scroll step reports a height at the cap.
    expect(result.scrollToLoad).toEqual({
      requested: true,
      ran: true,
      outcome: 'height-cap',
      endHeight: 25000,
      scrollLockLifted: false
    })
    expect(result.screenshotRecord).toEqual({
      scaled: false,
      truncated: false,
      trimmed: false,
      contentWidth: 100,
      contentHeight: 100,
      width: 100,
      height: 100
    })
    // Consent blocker was present, so it was enabled and its suppression recorded.
    expect(consentBlocker.enableBlockingInSession).toHaveBeenCalled()
    expect(result.consentSuppression).toBe('filter-list')
    // Cleanup released the blocker for this job (avoids leaking global handlers).
    expect(consentBlocker.disableBlockingInSession).toHaveBeenCalled()

    // Drain the MHTML stream (the caller's contract) before cleanup unlinks the
    // temp file, so the lazily-opened read stream doesn't race the delete.
    const chunks: Uint8Array[] = []
    for await (const chunk of result.mhtmlStream) chunks.push(chunk)
    expect(Buffer.concat(chunks).toString()).toContain('MHTML body')

    // The MHTML temp file exists until cleanup() removes it and destroys the window.
    const win = ctl.lastWindow!
    expect(win.isDestroyed()).toBe(false)
    await result.cleanup()
    expect(win.isDestroyed()).toBe(true)
  }, 30_000)

  it('denies every permission check as well as every permission request', async () => {
    const result = await renderPageInHiddenWindow('https://example.test/', {
      timeoutMs: 30_000,
      ...IDS
    })
    const session = ctl.lastWindow!.webContents.session as {
      setPermissionRequestHandler: ReturnType<typeof vi.fn>
      setPermissionCheckHandler: ReturnType<typeof vi.fn>
    }

    expect(session.setPermissionCheckHandler).toHaveBeenCalledTimes(1)
    const [checkHandler] = session.setPermissionCheckHandler.mock.calls[0] as [
      (...args: unknown[]) => boolean
    ]
    for (const permission of ['notifications', 'geolocation', 'media', 'clipboard-read']) {
      expect(checkHandler(null, permission, 'https://example.test', {})).toBe(false)
    }

    const [requestHandler] = session.setPermissionRequestHandler.mock.calls[0] as [
      (wc: unknown, permission: string, callback: (granted: boolean) => void) => void
    ]
    const callback = vi.fn()
    requestHandler(null, 'notifications', callback)
    expect(callback).toHaveBeenCalledWith(false)

    for await (const _chunk of result.mhtmlStream) void _chunk
    await result.cleanup()
  }, 30_000)

  // The pin a job with no Persona keeps (#2404): a partition of its own, in memory, per render.
  it('renders on a new in-memory recapture-<uuid> partition each time', async () => {
    const partitions: unknown[] = []
    for (let i = 0; i < 2; i++) {
      const result = await renderPageInHiddenWindow('https://example.test/', {
        timeoutMs: 30_000,
        ...IDS
      })
      const { webPreferences } = ctl.windowOptions!
      partitions.push(webPreferences?.partition)
      expect(webPreferences).toMatchObject({
        sandbox: true,
        contextIsolation: true,
        nodeIntegration: false,
        offscreen: true
      })
      expect(webPreferences).not.toHaveProperty('session')
      for await (const _chunk of result.mhtmlStream) void _chunk
      await result.cleanup()
    }
    for (const partition of partitions) {
      expect(partition).toMatch(
        /^recapture-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/
      )
    }
    expect(partitions[0]).not.toBe(partitions[1])
  }, 30_000)

  it('records no suppression when the consent blocker is unavailable', async () => {
    ctl.blocker = null
    const result = await renderPageInHiddenWindow('https://example.test/', {
      timeoutMs: 30_000,
      ...IDS
    })
    expect(result.consentSuppression).toBeUndefined()
    for await (const _chunk of result.mhtmlStream) void _chunk
    await result.cleanup()
  }, 30_000)

  // Slice 5 of the batch capture design: the pinned library's enable registers global
  // `ipcMain` handlers, so a second render's enable threw and it stored no suppression.
  describe('two renders at once with the pinned consent blocker', () => {
    const INJECT = '@ghostery/adblocker/inject-cosmetic-filters'
    const MUTATION_OBSERVER = '@ghostery/adblocker/is-mutation-observer-enabled'
    type Page = Awaited<ReturnType<typeof renderPageInHiddenWindow>>

    const drain = async (page: Page) => {
      for await (const _chunk of page.mhtmlStream) void _chunk
      await page.cleanup()
    }

    // Every render a test starts, settled and torn down before the next test runs.
    let started: Array<Promise<Page>> = []
    const start = (url: string): Promise<Page> => {
      const page = renderPageInHiddenWindow(url, { timeoutMs: 30_000, ...IDS })
      started.push(page)
      return page
    }

    // A render of `url` waits in its page load, with its blocker enabled, until opened.
    let openLoad: () => void = () => {}
    const holdLoad = async (url: string, render: () => Promise<Page>) => {
      ctl.loadGate = { url, entered: false, opened: new Promise((resolve) => (openLoad = resolve)) }
      const held = render()
      await vi.waitFor(() => expect(ctl.loadGate?.entered).toBe(true))
      // Wrapped: an async function returning the render's promise would wait for it.
      return { held }
    }

    afterEach(async () => {
      openLoad()
      for (const outcome of await Promise.allSettled(started)) {
        if (outcome.status === 'fulfilled') await drain(outcome.value)
      }
      started = []
      ctl.loadGate = null
      ctl.ipcHandlers.clear()
    })

    it('records filter-list for both', async () => {
      ctl.blocker = ElectronBlocker.parse('example.test##.consent-wall')
      const { held: second } = await holdLoad('https://example.test/second', () =>
        start('https://example.test/second')
      )
      const firstPage = await start('https://example.test/first')
      openLoad()
      const secondPage = await second

      expect(firstPage.consentSuppression).toBe('filter-list')
      expect(secondPage.consentSuppression).toBe('filter-list')
    }, 30_000)

    it('keeps the cosmetic filter bridge for the render still running when the other ends', async () => {
      ctl.blocker = ElectronBlocker.parse('example.test##.consent-wall')
      const { held: second } = await holdLoad('https://example.test/second', () =>
        start('https://example.test/second')
      )
      await drain(await start('https://example.test/first'))

      // The first render's teardown ran the library's disable, which removes both channels.
      expect([...ctl.ipcHandlers.keys()].sort()).toEqual([INJECT, MUTATION_OBSERVER])
      const sender = { insertCSS: vi.fn(), executeJavaScript: vi.fn() }
      await ctl.ipcHandlers.get(INJECT)!(
        { sender, frameId: 1, processId: 1 },
        'https://example.test/second'
      )
      expect(sender.insertCSS).toHaveBeenCalledWith(
        expect.stringContaining('.consent-wall'),
        expect.anything()
      )

      openLoad()
      await drain(await second)
      expect(ctl.ipcHandlers.size).toBe(0)
    }, 30_000)

    it('records no suppression for a render whose engine differs from a running one', async () => {
      const errors = vi.spyOn(logger, 'error')
      errors.mockClear()
      ctl.blocker = ElectronBlocker.parse('example.test##.consent-wall')
      const { held: first } = await holdLoad('https://example.test/first', () =>
        start('https://example.test/first')
      )

      ctl.blocker = ElectronBlocker.parse('example.test##.other-wall')
      const secondPage = await start('https://example.test/second')
      expect(secondPage.consentSuppression).toBeUndefined()
      expect(
        errors.mock.calls.filter(
          ([, code]) => code === 'backgroundRenderer.consent_blocker_enable_failed'
        )
      ).toHaveLength(1)
      // The refused render's teardown leaves the running render's bridge in place.
      await drain(secondPage)
      expect([...ctl.ipcHandlers.keys()].sort()).toEqual([INJECT, MUTATION_OBSERVER])

      openLoad()
      expect((await first).consentSuppression).toBe('filter-list')
    }, 30_000)
  })

  it('ends the render when the blocker fails to enable and the undo fails too', async () => {
    const errors = vi.spyOn(logger, 'error')
    errors.mockClear()
    ctl.blocker = {
      enableBlockingInSession: vi.fn(() => {
        throw new Error('enable broke')
      }),
      isBlockingEnabled: vi.fn(() => true),
      disableBlockingInSession: vi.fn(() => {
        throw new Error('undo broke')
      })
    }
    const render = renderPageInHiddenWindow('https://example.test/', { timeoutMs: 30_000, ...IDS })

    await expect(render).rejects.toBeInstanceOf(ConsentBlockingUndoFailed)
    await expect(render).rejects.toHaveProperty('cause', new Error('enable broke'))
    // No page was loaded, so nothing could be stored that records no suppression.
    expect(ctl.calls).not.toContain('loadURL https://example.test/')
    expect(ctl.lastWindow!.isDestroyed()).toBe(true)
    expect(
      errors.mock.calls.filter(
        ([, code]) => code === 'backgroundRenderer.consent_blocker_enable_failed'
      )
    ).toHaveLength(1)
  }, 30_000)

  // The proxy setup outlasts the deadline, so the enable comes after the deadline's cleanup and
  // only the render's own cleanup can undo it.
  it('disables the blocker when the idle tracker throws on a render the deadline ended', async () => {
    ctl.egress = { kind: 'proxy', proxyUrl: 'socks5://127.0.0.1:1080', label: '' }
    ctl.setProxyDelayMs = 200
    const consentBlocker = {
      enableBlockingInSession: vi.fn(),
      isBlockingEnabled: vi.fn(() => true),
      disableBlockingInSession: vi.fn()
    }
    // The tracker's first call on the session throws once the blocker is enabled.
    consentBlocker.enableBlockingInSession.mockImplementation(() => {
      const session = ctl.lastWindow!.webContents.session as {
        webRequest: { onSendHeaders: ReturnType<typeof vi.fn> }
      }
      session.webRequest.onSendHeaders.mockImplementation(() => {
        throw new Error('tracker broke')
      })
    })
    ctl.blocker = consentBlocker

    await expect(
      renderPageInHiddenWindow('https://example.test/', { timeoutMs: 50, ...IDS })
    ).rejects.toBeInstanceOf(RecaptureTimeout)
    expect(consentBlocker.enableBlockingInSession).toHaveBeenCalledTimes(1)
    expect(consentBlocker.disableBlockingInSession).toHaveBeenCalledTimes(1)
    expect(ctl.calls).not.toContain('loadURL https://example.test/')
  }, 30_000)

  it('destroys the window and cleans up when the navigation fails', async () => {
    ctl.loadUrlShouldReject = true

    await expect(
      renderPageInHiddenWindow('https://example.test/', { timeoutMs: 30_000, ...IDS })
    ).rejects.toThrow(/navigation failed/)

    // The error path destroys the window and removes the temp MHTML file.
    expect(ctl.lastWindow!.isDestroyed()).toBe(true)
  }, 30_000)

  it('rejects when the render exceeds the timeout budget', async () => {
    // A load that never settles lets the deadline timer win the race.
    ctl.loadUrlShouldHang = true

    await expect(
      renderPageInHiddenWindow('https://example.test/hang', { timeoutMs: 50, ...IDS })
    ).rejects.toThrow(/Timed out/)

    // The timeout path also tears the window down.
    expect(ctl.lastWindow!.isDestroyed()).toBe(true)
  }, 30_000)

  // The fake window refuses nothing once destroyed, so a render that ended before its network
  // tracker was set up, or during the record's writer, goes on to the print.
  async function renderGoesOnToThePrint(): Promise<void> {
    await vi.waitFor(() => expect(ctl.order).toContain('printToPDF'), { timeout: 10_000 })
    await new Promise((resolve) => setTimeout(resolve, 50))
  }

  // A stream a render opened on its temp file.
  const streamsOnTempFiles = (): unknown[] =>
    vi.mocked(createReadStream).mock.calls.filter(([path]) => ctl.savedPaths.includes(String(path)))

  it('ends the render the way the deadline does when its signal aborts, and hears no step after', async () => {
    const controller = new AbortController()
    const info = vi.spyOn(logger, 'info')
    const heard: string[] = []
    const render = renderPageInHiddenWindow('https://example.test/', {
      timeoutMs: 60_000,
      ...IDS,
      signal: controller.signal,
      onStep: (step) => {
        heard.push(step)
        if (step === 'scroll') controller.abort()
      }
    })
    await expect(render).rejects.toBeInstanceOf(RecaptureCancelled)
    await expect(render).rejects.toThrow(CANCELLED_JOB_ERROR)
    expect(heard).toEqual(['setup', 'load', 'network-idle', 'scroll'])
    expect(ctl.lastWindow!.isDestroyed()).toBe(true)
    const [[, , context, error]] = info.mock.calls.filter(
      ([, code]) => code === 'backgroundRenderer.render_failed'
    )
    expect(context).toMatchObject({ captureId: IDS.captureId, step: 'scroll' })
    expect(error).toBeInstanceOf(RecaptureCancelled)
    // The teardown took the network idle tracker the next step waits on, so the render stopped
    // there, before the save.
    expect(ctl.order).not.toContain('savePage')
    expect(streamsOnTempFiles()).toEqual([])
    info.mockRestore()
  }, 30_000)

  // Slice 1's finding: a page returned after the end path removed its temp file opened a stream
  // on the missing file, whose error no listener heard. A cancel during the record's writer, which
  // touches no window, lets the render outlast the end path's 2 s wait.
  it('opens no stream and leaves no temp file when the render returns after a cancel ended it', async () => {
    const controller = new AbortController()
    ctl.writerDelayMs = 2_500
    ctl.duringWrite = () => controller.abort()
    await expect(
      renderPageInHiddenWindow('https://example.test/', {
        timeoutMs: 30_000,
        ...IDS,
        signal: controller.signal
      })
    ).rejects.toBeInstanceOf(RecaptureCancelled)
    // The end path gave up waiting before the writer answered, and removed the file.
    expect(ctl.order).not.toContain('printToPDF')
    const [saved] = ctl.savedPaths
    expect(existsSync(saved)).toBe(false)

    await renderGoesOnToThePrint()
    expect(streamsOnTempFiles()).toEqual([])
    expect(existsSync(saved)).toBe(false)
  }, 30_000)

  it('removes a temp file a late save writes after the end path removed it', async () => {
    const controller = new AbortController()
    ctl.writerDelayMs = 2_500
    // The file comes back while the writer runs, after the end path has given up on the render.
    ctl.duringWrite = () => {
      controller.abort()
      setTimeout(() => writeFileSync(ctl.savedPaths[0], 'late MHTML'), 2_200)
    }
    await expect(
      renderPageInHiddenWindow('https://example.test/', {
        timeoutMs: 30_000,
        ...IDS,
        signal: controller.signal
      })
    ).rejects.toBeInstanceOf(RecaptureCancelled)
    await renderGoesOnToThePrint()
    expect(existsSync(ctl.savedPaths[0])).toBe(false)
  }, 30_000)

  it('ends at once when its signal was aborted before it started', async () => {
    const controller = new AbortController()
    controller.abort()
    const heard: string[] = []
    await expect(
      renderPageInHiddenWindow('https://example.test/', {
        timeoutMs: 30_000,
        ...IDS,
        signal: controller.signal,
        onStep: (step) => heard.push(step)
      })
    ).rejects.toBeInstanceOf(RecaptureCancelled)
    expect(heard).toEqual(['setup'])
    expect(ctl.lastWindow!.isDestroyed()).toBe(true)
    await renderGoesOnToThePrint()
    expect(ctl.savedPaths.filter((path) => existsSync(path))).toEqual([])
    expect(streamsOnTempFiles()).toEqual([])
  }, 30_000)

  it.each([
    {
      ending: 'the deadline',
      arrange: () => {
        ctl.loadUrlShouldHang = true
      },
      timeoutMs: 50,
      error: RecaptureTimeout
    },
    {
      ending: 'a refused hop',
      arrange: () => {
        ctl.hop = { event: 'will-redirect', url: 'http://127.0.0.1:8080/', isMainFrame: true }
      },
      timeoutMs: 30_000,
      error: RefusedAddressError
    },
    {
      ending: 'its own failure',
      arrange: () => {
        ctl.loadUrlShouldReject = true
      },
      timeoutMs: 30_000,
      error: Error
    }
  ])(
    'tells onEnd once when $ending ends it, and keeps that error through a later abort',
    async ({ arrange, timeoutMs, error }) => {
      arrange()
      const controller = new AbortController()
      const onEnd = vi.fn(() => controller.abort())
      const render = renderPageInHiddenWindow('https://example.test/', {
        timeoutMs,
        ...IDS,
        signal: controller.signal,
        onEnd
      })
      await expect(render).rejects.toBeInstanceOf(error)
      await expect(render).rejects.not.toBeInstanceOf(RecaptureCancelled)
      expect(onEnd).toHaveBeenCalledTimes(1)
    },
    30_000
  )

  it('does not tell onEnd of a render that returns its page', async () => {
    const onEnd = vi.fn()
    const result = await renderPageInHiddenWindow('https://example.test/', {
      timeoutMs: 30_000,
      ...IDS,
      onEnd
    })
    for await (const _chunk of result.mhtmlStream) void _chunk
    await result.cleanup()
    expect(onEnd).not.toHaveBeenCalled()
  }, 30_000)

  it('returns its page as before when its signal is not aborted', async () => {
    const controller = new AbortController()
    const result = await renderPageInHiddenWindow('https://example.test/', {
      timeoutMs: 30_000,
      ...IDS,
      signal: controller.signal
    })
    const chunks: Uint8Array[] = []
    for await (const chunk of result.mhtmlStream) chunks.push(chunk)
    expect(Buffer.concat(chunks).toString()).toContain('MHTML body')
    expect(ctl.lastWindow!.isDestroyed()).toBe(false)
    await result.cleanup()
  }, 30_000)

  it.each([
    ['will-redirect', 'http://127.0.0.1:8080/admin', 'Redirects to a loopback address'],
    ['will-redirect', 'http://192.168.1.1/', 'Redirects to a private address'],
    ['will-navigate', 'http://10.0.0.5/', 'Redirects to a private address'],
    ['will-redirect', 'http://localhost/', 'Redirects to this computer'],
    ['will-redirect', 'http://intranet/', 'Redirects to a private network']
  ])(
    'refuses a %s hop to %s before following it',
    async (event, url, reason) => {
      ctl.hop = { event, url, isMainFrame: true }

      const render = renderPageInHiddenWindow('https://example.test/', {
        timeoutMs: 30_000,
        ...IDS
      })
      await expect(render).rejects.toThrow(RefusedAddressError)
      await expect(render).rejects.toThrow(reason)

      expect(ctl.lastHop!.preventDefault).toHaveBeenCalledTimes(1)
      expect(ctl.lastWindow!.isDestroyed()).toBe(true)
    },
    30_000
  )

  it('follows a redirect hop to a public address', async () => {
    ctl.hop = { event: 'will-redirect', url: 'https://example.org/next', isMainFrame: true }

    const result = await renderPageInHiddenWindow('https://example.test/', {
      timeoutMs: 30_000,
      ...IDS
    })

    expect(ctl.lastHop!.preventDefault).not.toHaveBeenCalled()
    for await (const _chunk of result.mhtmlStream) void _chunk
    await result.cleanup()
  }, 30_000)

  it('puts the Egress proxy and the WebRTC policy on the partition before the first load', async () => {
    ctl.egress = { kind: 'tor', proxyUrl: 'socks5://127.0.0.1:9150', label: 'Tor Browser' }

    const result = await renderPageInHiddenWindow('https://example.test/', {
      timeoutMs: 30_000,
      ...IDS
    })

    expect(ctl.calls.slice(0, 4)).toEqual([
      'setProxy {"mode":"fixed_servers","proxyRules":"socks5://127.0.0.1:9150","proxyBypassRules":"<-loopback>"}',
      'webrtc disable_non_proxied_udp',
      'loadURL about:blank',
      'loadURL https://example.test/'
    ])
    expect(result.egress).toEqual({ kind: 'tor', label: 'Tor Browser' })
    for await (const _chunk of result.mhtmlStream) void _chunk
    await result.cleanup()
  }, 30_000)

  it('leaves the partition alone and reports no Egress while it is Direct', async () => {
    const result = await renderPageInHiddenWindow('https://example.test/', {
      timeoutMs: 30_000,
      ...IDS
    })

    expect(ctl.calls).toEqual(['loadURL about:blank', 'loadURL https://example.test/'])
    expect(result.egress).toBeUndefined()
    for await (const _chunk of result.mhtmlStream) void _chunk
    await result.cleanup()
  }, 30_000)

  it('names the proxy when the load fails at it', async () => {
    ctl.egress = { kind: 'proxy', proxyUrl: 'socks5://127.0.0.1:1080', label: '' }
    ctl.loadUrlError = "ERR_PROXY_CONNECTION_FAILED (-130) loading 'https://example.test/'"

    await expect(
      renderPageInHiddenWindow('https://example.test/', { timeoutMs: 30_000, ...IDS })
    ).rejects.toThrow(
      "Could not go through the Egress proxy socks5://127.0.0.1:1080: ERR_PROXY_CONNECTION_FAILED (-130) loading 'https://example.test/'"
    )
    expect(ctl.lastWindow!.isDestroyed()).toBe(true)
  }, 30_000)

  it('names the proxy when Chromium finds no usable proxy in the rules', async () => {
    ctl.egress = { kind: 'proxy', proxyUrl: 'socks5://127.0.0.1:1080', label: '' }
    ctl.loadUrlError = "ERR_NO_SUPPORTED_PROXIES (-336) loading 'https://example.test/'"

    await expect(
      renderPageInHiddenWindow('https://example.test/', { timeoutMs: 30_000, ...IDS })
    ).rejects.toThrow('Could not go through the Egress proxy socks5://127.0.0.1:1080')
  }, 30_000)

  it('passes any other load failure through unchanged while a proxy is set', async () => {
    ctl.egress = { kind: 'proxy', proxyUrl: 'http://10.1.2.3:3128', label: '' }
    ctl.loadUrlError = "ERR_NAME_NOT_RESOLVED (-105) loading 'https://example.test/'"

    await expect(
      renderPageInHiddenWindow('https://example.test/', { timeoutMs: 30_000, ...IDS })
    ).rejects.toThrow(/^ERR_NAME_NOT_RESOLVED/)
  }, 30_000)
  it('makes no window and sends nothing while the saved Egress cannot be read', async () => {
    ctl.egress = { kind: 'unavailable' }
    const before = ctl.createdWindows

    const render = renderPageInHiddenWindow('https://example.test/', { timeoutMs: 30_000, ...IDS })
    await expect(render).rejects.toThrow(EgressUnavailableError)
    // The name is what the job's failed line keeps of the error.
    const error: unknown = await render.catch((err: unknown) => err)
    expect(sanitizeError(error).name).toBe('EgressUnavailableError')

    expect(ctl.createdWindows).toBe(before)
    expect(ctl.calls).toEqual([])
  }, 30_000)
})

// #2404, slice 2 of #1499: with `personaId` the render loads its page on that Persona's
// persistent session, which the Persona's next render gets as this one left it.
describe("renderPageInHiddenWindow, on a Persona's session", () => {
  const PERSONA = '0b0e7a52-3c1d-4f6a-9d2e-5a1c8e7f4b21'
  const PARTITION = `persist:persona-${PERSONA}`
  const TARGET = 'https://example.test/'
  type Page = Awaited<ReturnType<typeof renderPageInHiddenWindow>>
  type Listener = ReturnType<typeof vi.fn>
  interface PersonaSession {
    webRequest: { onSendHeaders: Listener; onCompleted: Listener; onErrorOccurred: Listener }
    setPermissionRequestHandler: Listener
    setPermissionCheckHandler: Listener
  }

  beforeAll(async () => {
    const png = await sharp({ create: { width: 100, height: 100, channels: 3, background: WHITE } })
      .png()
      .toBuffer()
    ctl.pngBase64 = png.toString('base64')
  })

  beforeEach(() => {
    ctl.loadUrlShouldReject = false
    ctl.loadUrlShouldHang = false
    ctl.blocker = null
    ctl.hop = null
    ctl.egress = { kind: 'direct' }
    ctl.loadUrlError = null
    ctl.calls = []
    ctl.order = []
    ctl.failingCommands = new Set()
    ctl.savedPaths = []
    ctl.writerDelayMs = 0
    ctl.duringWrite = null
    ctl.loadGate = null
    ctl.partitions.clear()
    ctl.ipcHandlers.clear()
    resetPrint()
    resetPin()
    vi.spyOn(console, 'error').mockImplementation(() => {})
  })

  afterEach(() => {
    ctl.ipcHandlers.clear()
  })

  const render = (opts: Partial<Parameters<typeof renderPageInHiddenWindow>[1]> = {}) =>
    renderPageInHiddenWindow(TARGET, { timeoutMs: 30_000, ...IDS, personaId: PERSONA, ...opts })

  const drain = async (page: Page): Promise<void> => {
    for await (const _chunk of page.mhtmlStream) void _chunk
    await page.cleanup()
  }

  const personaSession = (): PersonaSession =>
    ctl.partitions.get(PARTITION)!.session as PersonaSession

  // The three listeners the network idle tracker sets: every one was set, and is now cleared.
  function expectListenersCleared(): void {
    const { onSendHeaders, onCompleted, onErrorOccurred } = personaSession().webRequest
    for (const listener of [onSendHeaders, onCompleted, onErrorOccurred]) {
      expect(listener.mock.calls.some(([handler]) => typeof handler === 'function')).toBe(true)
      expect(listener.mock.calls.at(-1)).toEqual([null])
    }
  }

  it("opens the Persona's partition with the HTTP cache off and gives the window that session", async () => {
    const page = await render()

    expect([...ctl.partitions.keys()]).toEqual([PARTITION])
    expect(ctl.partitions.get(PARTITION)!.options).toEqual([{ cache: false }])
    const { webPreferences } = ctl.windowOptions!
    expect(webPreferences).toMatchObject({
      sandbox: true,
      contextIsolation: true,
      nodeIntegration: false,
      offscreen: true,
      backgroundThrottling: false
    })
    expect(webPreferences?.session).toBe(personaSession())
    expect(webPreferences).not.toHaveProperty('partition')
    await drain(page)
  }, 30_000)

  it('denies every permission request and check on the session, as on a throwaway one', async () => {
    const page = await render()
    const { setPermissionRequestHandler, setPermissionCheckHandler } = personaSession()
    const [check] = setPermissionCheckHandler.mock.calls[0] as [(...args: unknown[]) => boolean]
    for (const permission of ['notifications', 'geolocation']) {
      expect(check(null, permission, 'https://example.test', {})).toBe(false)
    }
    const [request] = setPermissionRequestHandler.mock.calls[0] as [
      (wc: unknown, permission: string, callback: (granted: boolean) => void) => void
    ]
    const callback = vi.fn()
    request(null, 'geolocation', callback)
    expect(callback).toHaveBeenCalledWith(false)
    await drain(page)
  }, 30_000)

  it('sets the Egress, drops open connections and clears service workers and cache storage before the first load', async () => {
    await drain(await render())
    expect(ctl.calls).toEqual([
      'setProxy {"mode":"direct"}',
      'closeAllConnections',
      'clearStorageData {"storages":["serviceworkers","cachestorage"]}',
      'loadURL about:blank',
      `loadURL ${TARGET}`
    ])
  }, 30_000)

  it('follows the Egress on every render, from a proxy to Direct and back', async () => {
    const proxy =
      'setProxy {"mode":"fixed_servers","proxyRules":"socks5://127.0.0.1:9150","proxyBypassRules":"<-loopback>"}'
    const routes: Array<[string[], unknown]> = []
    const egresses: EgressSetting[] = [
      { kind: 'tor', proxyUrl: 'socks5://127.0.0.1:9150', label: 'Tor Browser' },
      { kind: 'direct' },
      { kind: 'tor', proxyUrl: 'socks5://127.0.0.1:9150', label: 'Tor Browser' }
    ]
    for (const egress of egresses) {
      ctl.egress = egress
      ctl.calls = []
      const page = await render()
      routes.push([ctl.calls.filter((call) => /^(setProxy|webrtc)/.test(call)), page.egress])
      await drain(page)
    }
    expect(routes).toEqual([
      [[proxy, 'webrtc disable_non_proxied_udp'], { kind: 'tor', label: 'Tor Browser' }],
      [['setProxy {"mode":"direct"}'], undefined],
      [[proxy, 'webrtc disable_non_proxied_udp'], { kind: 'tor', label: 'Tor Browser' }]
    ])
    // One session throughout, opened with the cache off each time.
    expect(ctl.partitions.get(PARTITION)!.options).toEqual(egresses.map(() => ({ cache: false })))
  }, 30_000)

  it.each([
    { ending: 'returning its page', arrange: () => {}, timeoutMs: 30_000, error: null },
    {
      ending: 'a failed load',
      arrange: () => {
        ctl.loadUrlShouldReject = true
      },
      timeoutMs: 30_000,
      error: Error
    },
    {
      ending: 'the deadline',
      arrange: () => {
        ctl.loadUrlShouldHang = true
      },
      timeoutMs: 50,
      error: RecaptureTimeout
    },
    {
      ending: 'a refused hop',
      arrange: () => {
        ctl.hop = { event: 'will-redirect', url: 'http://127.0.0.1:8080/', isMainFrame: true }
      },
      timeoutMs: 30_000,
      error: RefusedAddressError
    }
  ])(
    'leaves the session with no consent blocking and no request listener after $ending, and the next render gets both again',
    async ({ arrange, timeoutMs, error }) => {
      const blocker = ElectronBlocker.parse('example.test##.consent-wall')
      ctl.blocker = blocker
      arrange()
      const first = render({ timeoutMs })
      if (error) await expect(first).rejects.toBeInstanceOf(error)
      else await drain(await first)

      const session = personaSession() as unknown as Parameters<typeof blocker.isBlockingEnabled>[0]
      expect(blocker.isBlockingEnabled(session)).toBe(false)
      expectListenersCleared()
      expect(ctl.ipcHandlers.size).toBe(0)

      ctl.loadUrlShouldReject = false
      ctl.loadUrlShouldHang = false
      ctl.hop = null
      const before = personaSession().webRequest.onSendHeaders.mock.calls.length
      const second = await render()
      expect(second.consentSuppression).toBe('filter-list')
      // The second render set its own listeners, and waited on them, then cleared them.
      const later = personaSession().webRequest.onSendHeaders.mock.calls.slice(before)
      expect(later.map(([handler]) => typeof handler)).toEqual(['function', 'object'])
      expect(blocker.isBlockingEnabled(session)).toBe(false)
      await drain(second)
    },
    30_000
  )

  it('clears both after a cancel, and the next render gets both again', async () => {
    const blocker = ElectronBlocker.parse('example.test##.consent-wall')
    ctl.blocker = blocker
    const controller = new AbortController()
    await expect(
      render({
        signal: controller.signal,
        onStep: (step) => {
          if (step === 'scroll') controller.abort()
        }
      })
    ).rejects.toBeInstanceOf(RecaptureCancelled)

    const session = personaSession() as unknown as Parameters<typeof blocker.isBlockingEnabled>[0]
    expect(blocker.isBlockingEnabled(session)).toBe(false)
    expectListenersCleared()
    const second = await render()
    expect(second.consentSuppression).toBe('filter-list')
    await drain(second)
  }, 30_000)

  it('tells the queue the session is unusable when the blocker fails to enable and the undo fails too', async () => {
    ctl.blocker = {
      enableBlockingInSession: vi.fn(() => {
        throw new Error('enable broke')
      }),
      isBlockingEnabled: vi.fn(() => true),
      disableBlockingInSession: vi.fn(() => {
        throw new Error('undo broke')
      })
    }
    const failed = render()
    await expect(failed).rejects.toBeInstanceOf(PersonaSessionUnusable)
    const error = (await failed.catch((err: unknown) => err)) as Error
    expect(error.cause).toBeInstanceOf(ConsentBlockingUndoFailed)
    expect(ctl.calls).not.toContain(`loadURL ${TARGET}`)
    expect(ctl.lastWindow!.isDestroyed()).toBe(true)
  }, 30_000)

  // On a throwaway session a render the deadline ended goes on to enable the blocker and undo
  // it. A Persona's session may belong to the next render by then.
  it('does nothing more to the session once the deadline has ended the render during its setup', async () => {
    ctl.egress = { kind: 'proxy', proxyUrl: 'socks5://127.0.0.1:1080', label: '' }
    ctl.setProxyDelayMs = 200
    const consentBlocker = {
      enableBlockingInSession: vi.fn(),
      isBlockingEnabled: vi.fn(() => true),
      disableBlockingInSession: vi.fn()
    }
    ctl.blocker = consentBlocker

    await expect(render({ timeoutMs: 50 })).rejects.toBeInstanceOf(RecaptureTimeout)
    expect(ctl.calls).toEqual([
      'setProxy {"mode":"fixed_servers","proxyRules":"socks5://127.0.0.1:1080","proxyBypassRules":"<-loopback>"}'
    ])
    expect(consentBlocker.enableBlockingInSession).not.toHaveBeenCalled()
    expect(personaSession().webRequest.onSendHeaders).not.toHaveBeenCalled()
  }, 30_000)

  it.each([
    {
      step: 'closeAllConnections' as const,
      calls: ['setProxy {"mode":"direct"}', 'closeAllConnections']
    },
    {
      step: 'clearStorageData' as const,
      calls: [
        'setProxy {"mode":"direct"}',
        'closeAllConnections',
        'clearStorageData {"storages":["serviceworkers","cachestorage"]}'
      ]
    }
  ])(
    'does nothing more to the session once the deadline has ended the render during $step',
    async ({ step, calls }) => {
      ctl.slowSessionStep = step
      const consentBlocker = {
        enableBlockingInSession: vi.fn(),
        isBlockingEnabled: vi.fn(() => true),
        disableBlockingInSession: vi.fn()
      }
      ctl.blocker = consentBlocker

      await expect(render({ timeoutMs: 50 })).rejects.toBeInstanceOf(RecaptureTimeout)
      // Past the held step's 200 ms, so a render that went on would have made its next call.
      await new Promise((resolve) => setTimeout(resolve, 300))
      expect(ctl.calls).toEqual(calls)
      expect(personaSession().setPermissionCheckHandler).not.toHaveBeenCalled()
      expect(consentBlocker.enableBlockingInSession).not.toHaveBeenCalled()
      expect(personaSession().webRequest.onSendHeaders).not.toHaveBeenCalled()
    },
    30_000
  )

  it('does nothing more to the session once the render has ended while the consent blocker loaded', async () => {
    const consentBlocker = {
      enableBlockingInSession: vi.fn(),
      isBlockingEnabled: vi.fn(() => true),
      disableBlockingInSession: vi.fn()
    }
    let entered = false
    let load: () => void = () => {}
    const loading = new Promise<void>((resolve) => (load = resolve))
    vi.mocked(getConsentBlocker).mockImplementationOnce(async () => {
      entered = true
      await loading
      return consentBlocker as unknown as ElectronBlocker
    })
    const controller = new AbortController()
    const cancelled = render({ signal: controller.signal })
    await vi.waitFor(() => expect(entered).toBe(true))
    controller.abort()
    load()

    await expect(cancelled).rejects.toBeInstanceOf(RecaptureCancelled)
    expect(consentBlocker.enableBlockingInSession).not.toHaveBeenCalled()
    expect(personaSession().webRequest.onSendHeaders).not.toHaveBeenCalled()
    expect(ctl.calls).not.toContain(`loadURL ${TARGET}`)
  }, 30_000)

  // Only the failed undo of an enable is reported to the queue (the test above that expects
  // PersonaSessionUnusable). A disable that throws as the render ends is not.
  it('logs a consent blocking disable that throws at teardown, returns the page, and renders on the session again', async () => {
    const consentBlocker = {
      enableBlockingInSession: vi.fn(),
      isBlockingEnabled: vi.fn(() => true),
      disableBlockingInSession: vi.fn(() => {
        throw new Error('disable broke')
      })
    }
    ctl.blocker = consentBlocker
    const error = vi.spyOn(logger, 'error')
    const disableFailures = (): number =>
      error.mock.calls.filter(
        ([, code]) => code === 'backgroundRenderer.consent_blocker_disable_failed'
      ).length

    const first = await render()
    expect(first.consentSuppression).toBe('filter-list')
    await drain(first)
    expect(disableFailures()).toBe(1)

    const second = await render()
    expect(second.consentSuppression).toBe('filter-list')
    expect(consentBlocker.enableBlockingInSession).toHaveBeenCalledTimes(2)
    await drain(second)
    error.mockRestore()
  }, 30_000)

  // A cancel during the record's writer lets the first render outlast the end path's 2 s wait, so
  // its own teardown runs while the next render on the session holds the blocking.
  it("keeps the next render's consent blocking when an ended render's teardown runs late", async () => {
    const blocker = ElectronBlocker.parse('example.test##.consent-wall')
    ctl.blocker = blocker
    const controller = new AbortController()
    ctl.writerDelayMs = 2_500
    ctl.duringWrite = () => controller.abort()
    await expect(render({ signal: controller.signal })).rejects.toBeInstanceOf(RecaptureCancelled)
    ctl.writerDelayMs = 0
    ctl.duringWrite = null

    let open: () => void = () => {}
    const second = 'https://example.test/second'
    ctl.loadGate = {
      url: second,
      entered: false,
      opened: new Promise((resolve) => (open = resolve))
    }
    const held = renderPageInHiddenWindow(second, {
      timeoutMs: 30_000,
      ...IDS,
      personaId: PERSONA
    })
    await vi.waitFor(() => expect(ctl.loadGate?.entered).toBe(true))
    const session = personaSession() as unknown as Parameters<typeof blocker.isBlockingEnabled>[0]
    expect(blocker.isBlockingEnabled(session)).toBe(true)

    // The first render's writer answers, and its teardown runs.
    await vi.waitFor(() => expect(ctl.order).toContain('printToPDF'), { timeout: 10_000 })
    await new Promise((resolve) => setTimeout(resolve, 50))
    expect(blocker.isBlockingEnabled(session)).toBe(true)
    expect(personaSession().webRequest.onSendHeaders.mock.calls.at(-1)).not.toEqual([null])

    open()
    const page = await held
    expect(page.consentSuppression).toBe('filter-list')
    await drain(page)
  }, 30_000)
})

// Step 9 of docs/plans/2026-10-10-capture-engine-first-slice.md.
describe('renderPageInHiddenWindow, the Transaction Record', () => {
  beforeAll(async () => {
    const png = await sharp({ create: { width: 100, height: 100, channels: 3, background: WHITE } })
      .png()
      .toBuffer()
    ctl.pngBase64 = png.toString('base64')
  })

  beforeEach(() => {
    ctl.loadUrlShouldReject = false
    ctl.loadUrlShouldHang = false
    ctl.blocker = null
    ctl.hop = null
    ctl.egress = { kind: 'direct' }
    ctl.loadUrlError = null
    ctl.calls = []
    ctl.order = []
    ctl.failingCommands = new Set()
    ctl.bodyHangs = false
    ctl.writerThrows = false
    ctl.writerHangs = false
    ctl.writerDelayMs = 0
    ctl.duringWrite = null
    ctl.savedPaths = []
    ctl.isPackaged = false
    ctl.lateEvent = false
    resetPrint()
    resetPin()
    ctl.navigatesTo = null
    delete process.env[E2E_TRUSTED_CERT_SWITCH]
    vi.spyOn(console, 'error').mockImplementation(() => {})
  })

  afterEach(() => {
    delete process.env[E2E_TRUSTED_CERT_SWITCH]
  })

  async function render(url = 'https://example.test/', timeoutMs = 30_000) {
    const result = await renderPageInHiddenWindow(url, { timeoutMs, ...IDS })
    for await (const _chunk of result.mhtmlStream) void _chunk
    await result.cleanup()
    return result
  }

  it('loads a blank page, sets up the page session, then loads the target', async () => {
    await render()
    const target = ctl.order.indexOf('loadURL https://example.test/')
    expect(ctl.order.slice(0, target + 1)).toEqual([
      'loadURL about:blank',
      'Network.enable',
      'Network.configureDurableMessages',
      'Target.setAutoAttach',
      'loadURL https://example.test/'
    ])
  }, 30_000)

  it('records the main document, with Bound TLS Details and its credential header replaced', async () => {
    const { transactionRecord } = await render()
    if (!transactionRecord.present) throw transactionRecord.error
    expect(transactionRecord.inventory).toMatchObject({
      present: true,
      exchanges: 1,
      bodiesOmitted: 0,
      recordedTargets: 1,
      unrecordedTargets: 0,
      replacedHeaders: ['cookie'],
      budget: { totalBytes: 50_000_000, resourceBytes: 10_000_000 }
    })
    expect(transactionRecord.boundTls).toMatchObject({
      subjectName: 'example.test',
      issuer: 'Birdbrain Test CA',
      validFrom: '2026-01-01T00:00:00.000Z',
      validTo: '2027-01-01T00:00:00.000Z'
    })
    expect(transactionRecord.boundTlsAbsent).toBeUndefined()
    const warc = gunzipSync(transactionRecord.warcGz).toString()
    expect(warc).toContain('capture-id: capture-1929')
    expect(warc).toContain('software: Birdbrain 1.0.1-test')
    expect(warc).toContain('<p>doc</p>')
    expect(warc).not.toContain('fixture-secret')
  }, 30_000)

  it('states not-https for an http page', async () => {
    const { transactionRecord } = await render('http://example.test/')
    expect(transactionRecord).toMatchObject({ present: true, boundTlsAbsent: 'not-https' })
  }, 30_000)

  it('states the details absent when the page ends on the blank page it went back to', async () => {
    ctl.navigatesTo = 'about:blank'
    const { transactionRecord } = await render()
    expect(transactionRecord).toMatchObject({ present: true, boundTlsAbsent: 'not-reported' })
    expect(transactionRecord).not.toHaveProperty('boundTls')
  }, 30_000)

  // The Capture is stored as the page the save took, so the committed page is read there too.
  it('states the details absent when the saved page is the blank page, though the page comes back after', async () => {
    ctl.navigatesTo = 'about:blank'
    ctl.navigateAfterSave = 'back-to-target'
    const { transactionRecord } = await render()
    expect(transactionRecord).toMatchObject({ present: true, boundTlsAbsent: 'not-reported' })
    expect(transactionRecord).not.toHaveProperty('boundTls')
  }, 30_000)

  // The reloaded page came from a request the record does not hold (ruling of 2026-10-30 on #2000).
  it('states the details absent when the page reloads its own address before the save', async () => {
    ctl.reloadsBeforeSave = true
    const { transactionRecord } = await render()
    expect(transactionRecord).toMatchObject({ present: true, boundTlsAbsent: 'not-reported' })
    expect(transactionRecord).not.toHaveProperty('boundTls')
  }, 30_000)

  it('signs the details of the saved page when the page navigates after the save', async () => {
    ctl.navigateAfterSave = 'other-page'
    const { transactionRecord } = await render()
    if (!transactionRecord.present) throw transactionRecord.error
    expect(transactionRecord.boundTls).toMatchObject({ subjectName: 'example.test' })
    expect(transactionRecord.boundTlsAbsent).toBeUndefined()
  }, 30_000)

  // Collection stopped before the screenshot until the ruling of 2026-10-26 on #1843 moved it
  // after Image Source Pinning; the save is still outside it.
  it('stops collection before the save, so a request made during it is not recorded', async () => {
    ctl.lateEvent = true
    const { transactionRecord } = await render()
    expect(transactionRecord).toMatchObject({ present: true, inventory: { exchanges: 1 } })
  }, 30_000)

  it('stores the Capture with the record failed when Network.enable fails', async () => {
    ctl.failingCommands.add('Network.enable')
    const result = await render()
    expect(result.transactionRecord).toMatchObject({ present: false, reason: 'failed' })
    expect(Buffer.isBuffer(result.screenshot)).toBe(true)
    expect(ctl.order).not.toContain('Target.setAutoAttach')
    expect(ctl.order).toContain('loadURL https://example.test/')
  }, 30_000)

  it('keeps the record and counts the page unrecorded when its auto-attach fails', async () => {
    ctl.failingCommands.add('Target.setAutoAttach')
    const { transactionRecord } = await render()
    expect(transactionRecord).toMatchObject({
      present: true,
      inventory: { exchanges: 1, recordedTargets: 0, unrecordedTargets: 1 }
    })
  }, 30_000)

  // The ruling of 2026-12-29 on #2121. The wait's own timer is the only one shortened, so the
  // test reads how long the render asked to wait without waiting it.
  it.each([
    { name: '30 s on a render with time left', timeoutMs: 120_000, least: 30_000, most: 30_000 },
    {
      name: "what the writer's 10 s and the print's 5 s leave of a shorter one",
      timeoutMs: 29_000,
      least: 10_000,
      // 29 s, less the 1 s for handing the page back and the 15 s.
      most: 13_000
    }
  ])(
    'waits $name for a body that never arrives, then keeps the record',
    async ({ timeoutMs, least, most }) => {
      ctl.bodyHangs = true
      const real = globalThis.setTimeout
      const waits: number[] = []
      const timers = vi.spyOn(globalThis, 'setTimeout').mockImplementation(((
        run: () => void,
        ms = 0
      ) => {
        // Not the writer's 10 s, the print's 5 s or the render's own deadline.
        const isWait = ms > 10_000 && ms <= 30_000 && ms !== timeoutMs
        if (isWait) waits.push(ms)
        return real(run, isWait ? 20 : ms)
      }) as typeof setTimeout)
      try {
        const { transactionRecord } = await render('https://example.test/', timeoutMs)
        if (!transactionRecord.present) throw transactionRecord.error
        expect(transactionRecord.inventory).toMatchObject({ exchanges: 1, bodiesOmitted: 1 })
        expect(transactionRecord.boundTls).toMatchObject({ subjectName: 'example.test' })
      } finally {
        timers.mockRestore()
      }
      expect(waits).toHaveLength(1)
      expect(waits[0]).toBeGreaterThanOrEqual(least)
      expect(waits[0]).toBeLessThanOrEqual(most)
    },
    30_000
  )

  // Ruling (c) of 2026-10-26 on the review of #1999: the end reserve stayed at 35 s for the
  // record phases, and each is cut to the time left, so the render stores before its deadline.
  // Step 10 raises the reserve by the print's 5 s bound, as the plan's step 10 says.
  it('reserves 40 s at the end: no Scroll-to-load budget below it, some above it', async () => {
    const below = await render('https://example.test/', 39_000)
    expect(below.scrollToLoad.ran).toBe(false)
    const above = await render('https://example.test/', 42_500)
    expect(above.scrollToLoad.ran).toBe(true)
  }, 30_000)

  it('cuts the wait for bodies to half a short time left, so the record is still written', async () => {
    ctl.bodyHangs = true
    const startedAt = Date.now()
    const result = await render('https://example.test/', 3_000)
    expect(Date.now() - startedAt).toBeLessThan(3_000)
    expect(result.transactionRecord).toMatchObject({
      present: true,
      inventory: { exchanges: 1, bodiesOmitted: 1 }
    })
  }, 30_000)

  it('cuts the writer to the time left, so the render returns before its deadline', async () => {
    ctl.writerHangs = true
    const result = await render('https://example.test/', 3_000)
    expect(result.transactionRecord).toMatchObject({ present: false, reason: 'failed' })
    const error = String(result.transactionRecord.present || result.transactionRecord.error)
    expect(error).toMatch(/The Transaction Record writer did not settle within (1\d{3}|2000)ms/)
  }, 30_000)

  it('records the Transaction Record failed when the writer throws', async () => {
    ctl.writerThrows = true
    const result = await render()
    expect(result.transactionRecord).toMatchObject({ present: false, reason: 'failed' })
    expect(Buffer.isBuffer(result.screenshot)).toBe(true)
  }, 30_000)

  it('removes its debugger listener when the render ends', async () => {
    await render()
    expect(ctl.lastWindow!.webContents.debugger.listeners.size).toBe(0)
  }, 30_000)

  describe('the test certificate allowance', () => {
    const LEAF = 'aa'.repeat(32)

    it('installs none without the switch', async () => {
      await render()
      expect(ctl.order).not.toContain('setCertificateVerifyProc')
    }, 30_000)

    it('installs none in a packaged build, even with the switch set', async () => {
      ctl.isPackaged = true
      process.env[E2E_TRUSTED_CERT_SWITCH] = LEAF
      await render()
      expect(ctl.order).not.toContain('setCertificateVerifyProc')
    }, 30_000)

    it('installs it before the first load in an unpackaged build with the switch set', async () => {
      process.env[E2E_TRUSTED_CERT_SWITCH] = LEAF
      await render()
      expect(ctl.order.indexOf('setCertificateVerifyProc')).toBe(0)
    }, 30_000)
  })
})

// Step 10 of docs/plans/2026-10-10-capture-engine-first-slice.md.
describe('renderPageInHiddenWindow, the PDF', () => {
  beforeAll(async () => {
    const png = await sharp({ create: { width: 100, height: 100, channels: 3, background: WHITE } })
      .png()
      .toBuffer()
    ctl.pngBase64 = png.toString('base64')
  })

  beforeEach(() => {
    resetRender()
    vi.spyOn(console, 'error').mockImplementation(() => {})
  })

  async function render(timeoutMs = 30_000) {
    const result = await renderPageInHiddenWindow('https://example.test/', { timeoutMs, ...IDS })
    for await (const _chunk of result.mhtmlStream) void _chunk
    await result.cleanup()
    return result
  }

  const errorOf = (pdf: PdfOutcome): string => String(pdf.present || pdf.error)
  // What the log keeps of the error, which drops its message (#2268).
  const loggedAs = (pdf: PdfOutcome) => {
    const { name, code } = sanitizeError(pdf.present || pdf.error)
    return { name, code }
  }

  it('prints last, after the screenshot, the MHTML and the record, with the print defaults', async () => {
    const { pdf } = await render()
    expect(pdf).toEqual({
      present: true,
      bytes: Buffer.from('%PDF-1.4 invented print'),
      inventory: { present: true, afterCollection: true }
    })
    const at = (step: string) => ctl.order.indexOf(step)
    expect(at('Page.captureScreenshot')).toBeLessThan(at('savePage'))
    expect(at('savePage')).toBeLessThan(at('writeTransactionRecord'))
    expect(at('writeTransactionRecord')).toBeLessThan(at('printToPDF'))
    expect(ctl.order.filter((step) => step === 'printToPDF')).toHaveLength(1)
    expect(ctl.printOptions).toEqual([{}])
  }, 30_000)

  it('leaves a request the page starts while printing out of the Transaction Record', async () => {
    ctl.printEvent = true
    const { transactionRecord, pdf } = await render()
    if (!transactionRecord.present) throw transactionRecord.error
    expect(transactionRecord.inventory.exchanges).toBe(1)
    expect(gunzipSync(transactionRecord.warcGz).toString()).not.toContain('print-only.png')
    expect(pdf.present).toBe(true)
  }, 30_000)

  it('records the PDF failed, inside the Recapture timeout, when printToPDF never settles', async () => {
    ctl.printHangs = true
    const startedAt = Date.now()
    const result = await render()
    expect(Date.now() - startedAt).toBeLessThan(30_000)
    expect(result.pdf).toMatchObject({ present: false, reason: 'failed' })
    expect(errorOf(result.pdf)).toContain('The print did not settle within 5000ms')
    expect(loggedAs(result.pdf)).toEqual({ name: 'PrintTimeout', code: null })
    expect(result.transactionRecord.present).toBe(true)
  }, 30_000)

  // The rule of 2026-10-26 for the record phases: the print takes its time from what is left,
  // so a print that runs out records the PDF failed and the render returns before its deadline.
  it('cuts the print to the time left, so the render returns before its deadline', async () => {
    ctl.printHangs = true
    const startedAt = Date.now()
    const result = await render(3_000)
    expect(Date.now() - startedAt).toBeLessThan(3_000)
    expect(result.pdf).toMatchObject({ present: false, reason: 'failed' })
    expect(errorOf(result.pdf)).toMatch(/The print did not settle within (1\d{3}|2000)ms/)
  }, 30_000)

  // The clock is faked from the writer's call on. A real timer can fire a few milliseconds
  // before Date.now() says its delay has passed, and the print then starts with those
  // milliseconds as its bound.
  it('does not start the print when the record phases used the time left', async () => {
    const { writeTransactionRecord } =
      await import('../../../src/packages/transaction-record/writer')
    ctl.printHangs = true
    const writerCalled = new Promise<void>((resolve) => {
      vi.mocked(writeTransactionRecord).mockImplementationOnce(() => {
        ctl.order.push('writeTransactionRecord')
        vi.useFakeTimers({ toFake: ['setTimeout', 'Date'] })
        resolve()
        return new Promise<never>(() => {})
      })
    })
    const rendering = render(3_000)
    try {
      await writerCalled
      await vi.advanceTimersByTimeAsync(3_000)
    } finally {
      vi.useRealTimers()
    }
    const result = await rendering
    expect(result.transactionRecord).toMatchObject({ present: false, reason: 'failed' })
    expect(result.pdf).toMatchObject({ present: false, reason: 'failed' })
    expect(errorOf(result.pdf)).toBe('Error: The Recapture timeout left no time for the print')
    expect(loggedAs(result.pdf)).toEqual({ name: 'Error', code: 'NO_TIME_FOR_PRINT' })
    expect(ctl.order).not.toContain('printToPDF')
  }, 30_000)

  it('records the PDF failed when printToPDF throws', async () => {
    ctl.printThrows = true
    const result = await render()
    expect(result.pdf).toMatchObject({ present: false, reason: 'failed' })
    expect(errorOf(result.pdf)).toContain('Printing failed')
  }, 30_000)

  it('never calls printToPDF for a page taller than the layout bound', async () => {
    ctl.contentHeight = MAX_PDF_CONTENT_HEIGHT_PX + 1
    const result = await render()
    expect(ctl.order).not.toContain('printToPDF')
    expect(result.pdf).toMatchObject({ present: false, reason: 'failed' })
    expect(errorOf(result.pdf)).toContain(
      `The page is ${MAX_PDF_CONTENT_HEIGHT_PX + 1} CSS pixels tall, over MAX_PDF_CONTENT_HEIGHT_PX`
    )
    expect(loggedAs(result.pdf)).toEqual({ name: 'Error', code: 'PDF_TOO_TALL' })
    expect(result.screenshotRecord.contentHeight).toBe(MAX_PDF_CONTENT_HEIGHT_PX + 1)
  }, 30_000)

  it('prints a page exactly at the layout bound', async () => {
    ctl.contentHeight = MAX_PDF_CONTENT_HEIGHT_PX
    const { pdf } = await render()
    expect(ctl.order).toContain('printToPDF')
    expect(pdf.present).toBe(true)
  }, 30_000)

  it('discards a PDF over MAX_PDF_SIZE and keeps one exactly at it', async () => {
    ctl.pdfBytes = Buffer.allocUnsafe(MAX_PDF_SIZE + 1)
    const over = await render()
    expect(over.pdf).toMatchObject({ present: false, reason: 'failed' })
    expect(errorOf(over.pdf)).toContain(
      `The PDF is ${MAX_PDF_SIZE + 1} bytes, over MAX_PDF_SIZE (${MAX_PDF_SIZE})`
    )
    expect(loggedAs(over.pdf)).toEqual({ name: 'Error', code: 'PDF_TOO_LARGE' })

    ctl.pdfBytes = Buffer.allocUnsafe(MAX_PDF_SIZE)
    const at = await render()
    expect(at.pdf.present && at.pdf.bytes.length).toBe(MAX_PDF_SIZE)
  }, 30_000)

  // Finding 2 of the review of #2000: a page that navigates after the save would be printed,
  // and the Capture stored, as the later page.
  it.each([
    ['to another page', 'other-page', 'https://example.test/elsewhere'],
    ['by reloading itself', 'reload', 'https://example.test/final'],
    ['to another address in place', 'in-page', 'https://example.test/final#later']
  ] as const)(
    'keeps the address, title and status of the save, and does not print, when the page navigates %s',
    async (_how, navigation, later) => {
      ctl.navigateAfterSave = navigation
      const result = await render()
      expect(ctl.currentUrl).toBe(later)
      expect(result).toMatchObject({
        finalUrl: 'https://example.test/final',
        title: 'Mock Title',
        httpStatus: 200
      })
      expect(ctl.order).not.toContain('printToPDF')
      expect(result.pdf).toMatchObject({ present: false, reason: 'failed' })
      expect(errorOf(result.pdf)).toContain(
        `The page navigated after it was saved, to ${later}, so it was not printed`
      )
      expect(loggedAs(result.pdf)).toEqual({ name: 'Error', code: 'NAVIGATED_BEFORE_PRINT' })
    },
    30_000
  )

  // The pre-pass reviews of #2000 at 39ae663a: a navigation the window reports only once the
  // print is under way passed the check made before it.
  it.each([
    ['to another page', 'other-page', 'https://example.test/elsewhere'],
    ['by reloading itself', 'reload', 'https://example.test/final'],
    ['to another address in place', 'in-page', 'https://example.test/final#later']
  ] as const)(
    'discards the PDF, and keeps the saved page, when the page navigates %s while it prints',
    async (_how, navigation, later) => {
      ctl.navigateDuringPrint = navigation
      const result = await render()
      expect(ctl.order).toContain('printToPDF')
      expect(result).toMatchObject({
        finalUrl: 'https://example.test/final',
        title: 'Mock Title',
        httpStatus: 200
      })
      expect(result.pdf).toMatchObject({ present: false, reason: 'failed' })
      expect(errorOf(result.pdf)).toContain(
        `The page navigated while it printed, to ${later}, so the PDF was discarded`
      )
      expect(loggedAs(result.pdf)).toEqual({ name: 'Error', code: 'NAVIGATED_DURING_PRINT' })
    },
    30_000
  )

  // Finding 5 of the review of #2000: the time left is counted from the deadline timer, so a
  // slow proxy setup before the first load cannot carry the print past the deadline.
  it('cuts the print to the deadline when the proxy setup was slow', async () => {
    ctl.egress = { kind: 'proxy', proxyUrl: 'socks5://127.0.0.1:1080', label: '' }
    ctl.setProxyDelayMs = 2_000
    ctl.printHangs = true
    const startedAt = Date.now()
    const result = await render(4_000)
    expect(Date.now() - startedAt).toBeLessThan(4_000)
    expect(result.pdf).toMatchObject({ present: false, reason: 'failed' })
    expect(errorOf(result.pdf)).toMatch(/The print did not settle within (\d{1,3}|1000)ms/)
  }, 30_000)
})

// Image Source Pinning (#1843, ADR-0055) inside the render.
describe('renderPageInHiddenWindow, Image Source Pinning', () => {
  beforeAll(async () => {
    const png = await sharp({ create: { width: 100, height: 100, channels: 3, background: WHITE } })
      .png()
      .toBuffer()
    ctl.pngBase64 = png.toString('base64')
  })

  beforeEach(() => {
    resetRender()
    vi.spyOn(console, 'error').mockImplementation(() => {})
  })

  async function render(timeoutMs = 30_000) {
    const result = await renderPageInHiddenWindow('https://example.test/', { timeoutMs, ...IDS })
    for await (const _chunk of result.mhtmlStream) void _chunk
    await result.cleanup()
    return result
  }

  // Ruled 2026-10-30: the pin runs before the screenshot, and the counts after it.
  it('lets image sets settle, pins, takes the screenshot, counts, then saves the page', async () => {
    ctl.images = Object.values(fiveImagePage())
    const { imageSourcePinning } = await render()

    expect(imageSourcePinning).toEqual({ present: true, pinnedImages: 3, pinnedImagesNotLoaded: 0 })
    const steps = ctl.order.filter((step) =>
      [
        'settleImageSets',
        'pinImageSources',
        'pinnedLoading',
        'Page.captureScreenshot',
        'pinnedCounts',
        'savePage'
      ].includes(step)
    )
    expect(steps).toEqual([
      'settleImageSets',
      'pinImageSources',
      'pinnedLoading',
      'Page.captureScreenshot',
      'pinnedCounts',
      'savePage'
    ])
    expect(new Set(ctl.pinCalls.map(({ worldId }) => worldId))).toEqual(new Set([PIN_WORLD_ID]))
  }, 30_000)

  it('takes the screenshot of the page with the pinned sources set', async () => {
    const page = fiveImagePage()
    ctl.images = Object.values(page)
    let seen: Array<string | null> = []
    ctl.duringScreenshot = () => {
      seen = [page.srcsetOnly, page.srcAndSrcset, page.widths].map((img) => img.getAttribute('src'))
    }
    await render()

    expect(seen).toEqual([
      `${ORIGIN}/srcset-only-1x.png`,
      `${ORIGIN}/srcset-with-src-1x.png`,
      `${ORIGIN}/srcset-w-400.png`
    ])
  }, 30_000)

  it('records both counts 0 for a page with no srcset image', async () => {
    const { imageSourcePinning } = await render()
    expect(imageSourcePinning).toEqual({ present: true, pinnedImages: 0, pinnedImagesNotLoaded: 0 })
  }, 30_000)

  // Ruled 2026-10-26: the pin runs while the network is recorded. The screenshot can load a
  // pinned image again, so it is recorded too; the save is not.
  it('records requests made during the pin and the screenshot, and none made during the save', async () => {
    ctl.images = Object.values(fiveImagePage())
    ctl.pinEvent = true
    ctl.lateEvent = true
    ctl.screenshotEvent = true
    const { transactionRecord } = await render()

    if (!transactionRecord.present) throw transactionRecord.error
    expect(transactionRecord.inventory.exchanges).toBe(3)
    const warc = gunzipSync(transactionRecord.warcGz).toString()
    expect(warc).toContain('https://example.test/pinned.png')
    expect(warc).toContain('https://example.test/reloaded.png')
    expect(warc).not.toContain('late.js')
  }, 30_000)

  // Both waits take their time from what is left before the 40 s end reserve, never from it,
  // each up to its own 5 s (ruled 2026-10-26).
  it('waits nothing below the end reserve, and up to 5 s for each wait above it', async () => {
    const page = () => [
      new FakeImage({ srcset: '/never.png 1x' }, '', 'loading'),
      new FakeImage({ srcset: '/a.png 1x' }, `${ORIGIN}/a.png`, 'shown', 'loading')
    ]
    const spans = () =>
      [IMAGE_SETS_LOADING_SCRIPT, PINNED_LOADING_SCRIPT].map((code) => {
        const at = callsOf(code)
        return at.at(-1)! - at[0]
      })

    ctl.images = page()
    await render(39_000)
    expect(callsOf(IMAGE_SETS_LOADING_SCRIPT)).toHaveLength(1)
    expect(callsOf(PINNED_LOADING_SCRIPT)).toHaveLength(1)

    ctl.pinCalls = []
    ctl.images = page()
    const { imageSourcePinning } = await render(60_000)
    for (const span of spans()) {
      expect(span).toBeGreaterThanOrEqual(4_900)
      expect(span).toBeLessThan(5_500)
    }
    expect(imageSourcePinning).toEqual({ present: true, pinnedImages: 1, pinnedImagesNotLoaded: 1 })
  }, 30_000)

  // Ruled 2026-10-26: an image still loading when the settle wait ends is left out of the pin.
  it('leaves out an image still loading when the settle wait ended that loads before the pin', async () => {
    const late = new FakeImage({ srcset: '/late.png 1x' }, `${ORIGIN}/late.png`, 'loading')
    ctl.images = [...Object.values(fiveImagePage()), late]
    ctl.beforePin = () => late.hold('shown')
    // Below the end reserve the settle wait checks once and ends.
    const { imageSourcePinning } = await render(39_000)

    expect(callsOf(IMAGE_SETS_LOADING_SCRIPT)).toHaveLength(1)
    expect(late.complete).toBe(true)
    expect(late.assigned).toEqual([])
    expect(imageSourcePinning).toEqual({ present: true, pinnedImages: 3, pinnedImagesNotLoaded: 0 })
  }, 30_000)

  it('counts a pinned image that does not load in the time left, and returns before its deadline', async () => {
    ctl.images = [new FakeImage({ srcset: '/a.png 1x' }, `${ORIGIN}/a.png`, 'shown', 'loading')]
    const startedAt = Date.now()
    const { imageSourcePinning } = await render(3_000)

    expect(Date.now() - startedAt).toBeLessThan(3_000)
    expect(imageSourcePinning).toEqual({ present: true, pinnedImages: 1, pinnedImagesNotLoaded: 1 })
    expect(ctl.order).toContain('savePage')
  }, 30_000)

  it("reads the screenshot's content height, and the print's height bound, after the pin", async () => {
    ctl.images = Object.values(fiveImagePage())
    ctl.contentHeightAfterPin = MAX_PDF_CONTENT_HEIGHT_PX + 1
    const { screenshotRecord, pdf } = await render()

    expect(screenshotRecord.contentHeight).toBe(MAX_PDF_CONTENT_HEIGHT_PX + 1)
    expect(ctl.order).not.toContain('printToPDF')
    expect(pdf).toMatchObject({ present: false, reason: 'failed' })
    expect(String(pdf.present || pdf.error)).toContain(
      `The page is ${MAX_PDF_CONTENT_HEIGHT_PX + 1} CSS pixels tall`
    )
  }, 30_000)

  it.each([
    [
      'the pin script throws',
      () => {
        ctl.pinThrows = true
      },
      'the page navigated away during the pin',
      false
    ],
    [
      'the counts contradict each other',
      () => {
        ctl.pinCounts = { pinnedImages: 1, pinnedImagesNotLoaded: 2 }
      },
      'Image Source Pinning returned counts the schema refuses',
      true
    ],
    [
      'the page is replaced during the screenshot',
      () => {
        ctl.duringScreenshot = () => {
          pinWorlds = new WeakMap()
        }
      },
      'The pinned images are gone: the page was replaced since the pin',
      true
    ]
  ])(
    'fails the render, and saves no page, when %s',
    async (_name, arrange, message, screenshotTaken) => {
      arrange()
      await expect(
        renderPageInHiddenWindow('https://example.test/', { timeoutMs: 30_000, ...IDS })
      ).rejects.toThrow(message)
      expect(ctl.order.includes('Page.captureScreenshot')).toBe(screenshotTaken)
      expect(ctl.order).not.toContain('savePage')
      expect(ctl.lastWindow!.isDestroyed()).toBe(true)
    },
    30_000
  )

  // Ruled 2026-10-30 on #1843: a navigation during the pin or the screenshot fails the Capture
  // and nothing is stored. Collection stops after the screenshot, so the ruling of 2026-10-30 on
  // #2000, Bound TLS Details absent after a navigation between the stop and the save, does not
  // reach it: the reloaded page holds no pin.
  it.each([
    [
      'the pin',
      'beforePin',
      'The settle wait left no record: the page was replaced before the pin'
    ],
    [
      "the pin's load wait",
      'duringPinLoad',
      'The pinned images are gone: the page was replaced since the pin'
    ],
    [
      'the screenshot',
      'duringScreenshot',
      'The pinned images are gone: the page was replaced since the pin'
    ]
  ] as const)(
    'fails the render, so no Bound TLS Details are signed, when the page reloads during %s',
    async (_name, hook, message) => {
      ctl.images = Object.values(fiveImagePage())
      ctl[hook] = () => {
        pinWorlds = new WeakMap()
        ctl.lastWindow!.webContents.handlers.get('did-navigate')?.({}, 'https://example.test/', 200)
      }
      await expect(
        renderPageInHiddenWindow('https://example.test/', { timeoutMs: 30_000, ...IDS })
      ).rejects.toThrow(message)
      expect(ctl.order).not.toContain('savePage')
      expect(ctl.lastWindow!.isDestroyed()).toBe(true)
    },
    30_000
  )
})

// The same render handed to the Recapture queue and the Capture's ingest, so each outcome is
// shown stored, as the step's acceptance asks.
describe('a Recapture of a rendered page, through ingest, and its PDF', () => {
  let tempDir: string
  let caseId: string
  let events: CaptureEvent[]
  const selectorLifecycle = {
    runActiveSelectorsForCapture: vi.fn()
  } as unknown as SelectorLifecycle

  beforeAll(async () => {
    const png = await sharp({ create: { width: 100, height: 100, channels: 3, background: WHITE } })
      .png()
      .toBuffer()
    ctl.pngBase64 = png.toString('base64')
  })

  beforeEach(async () => {
    resetRender()
    vi.spyOn(console, 'error').mockImplementation(() => {})
    tempDir = mkdtempSync(join(tmpdir(), 'birdbrain-render-pdf-'))
    initStorage(join(tempDir, 'captures'))
    await initDatabase(':memory:')
    initSettings(tempDir)
    resetInstallationId()
    initInstallationId(tempDir)
    updateSettings({ operatorName: 'Op' })
    caseId = createCase({ name: 'Render PDF' }).id
    ensureCaseDir(caseId)
    events = []
  })

  afterEach(() => {
    vi.restoreAllMocks()
    closeDatabase()
    rmSync(tempDir, { recursive: true, force: true })
  })

  // One Recapture under a 30 s timeout; resolves with the stored Capture's id and entry.
  async function recaptureOnce(): Promise<{ id: string; entry: Record<string, unknown> }> {
    const service = createRecaptureService({
      renderPage: renderPageInHiddenWindow,
      // Admission reports the stored Capture through the lifecycle, on the queue's feed.
      captureLifecycle: createCaptureLifecycle({
        selectorLifecycle,
        emitCaptureEvent: (event) => events.push(event)
      }),
      emitEvent: (event) => events.push(event),
      timeoutMs: 30_000
    })
    service.enqueue([{ url: 'https://example.test/', caseId }])
    await service.idle()
    expect(events.map(({ type }) => type)).toEqual(['queued', 'received', 'stored'])
    const stored = events.find((event) => event.type === 'stored') as { captureId: string }
    const entry = readFileSync(join(getStorageRoot(), caseId, MANIFEST_FILENAME), 'utf-8')
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line) as Record<string, unknown>)
      .find((candidate) => candidate.captureId === stored.captureId)!
    const parsed = ManifestEntrySchema.safeParse(entry)
    expect(parsed.success ? [] : parsed.error.issues).toEqual([])
    return { id: stored.captureId, entry }
  }

  const pdfFile = (id: string): string => join(getStorageRoot(), caseId, `${id}.pdf`)

  it("signs the pinned counts in the entry's MHTML part, mirrors them, and re-anchors them on a Duplicate", async () => {
    const page = fiveImagePage()
    page.widths = new FakeImage({ srcset: '/w.png 400w' }, `${ORIGIN}/w.png`, 'shown', 'failed')
    ctl.images = Object.values(page)
    const { id, entry } = await recaptureOnce()
    const mhtml = { present: true, pinnedImages: 3, pinnedImagesNotLoaded: 1 }
    expect(entry).toMatchObject({ inventory: { mhtml }, schemaVersion: 6 })
    expect(getCapture(id)!.inventory).toEqual(entry.inventory)
    await expect(verifyCapture(id)).resolves.toMatchObject({ status: 'verified' })

    const duplicated = await createCaptureLifecycle({ selectorLifecycle }).duplicate(id)
    if (duplicated.status !== 'duplicated') throw new Error('expected a duplicate')
    const copy = readFileSync(join(getStorageRoot(), caseId, MANIFEST_FILENAME), 'utf-8')
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line) as Record<string, unknown>)
      .at(-1)!
    const parsed = ManifestEntrySchema.safeParse(copy)
    expect(parsed.success ? [] : parsed.error.issues).toEqual([])
    expect(copy).toMatchObject({ method: 'duplicate', inventory: entry.inventory })
    expect(getCapture(duplicated.capture.id)!.inventory).toEqual(entry.inventory)
  }, 30_000)

  it('stores nothing, and reports the job failed, when the pinning fails', async () => {
    ctl.pinThrows = true
    const service = createRecaptureService({
      renderPage: renderPageInHiddenWindow,
      // Admission reports the stored Capture through the lifecycle, on the queue's feed.
      captureLifecycle: createCaptureLifecycle({
        selectorLifecycle,
        emitCaptureEvent: (event) => events.push(event)
      }),
      emitEvent: (event) => events.push(event),
      timeoutMs: 30_000
    })
    service.enqueue([{ url: 'https://example.test/', caseId }])
    await service.idle()

    expect(events.map(({ type }) => type)).toEqual(['queued', 'received', 'failed'])
    expect(events.at(-1)).toMatchObject({ error: 'the page navigated away during the pin' })
    const manifest = join(getStorageRoot(), caseId, MANIFEST_FILENAME)
    const written = existsSync(manifest) ? readFileSync(manifest, 'utf-8') : ''
    expect(written).not.toContain('"type":"capture"')
    expect(listCaptures(caseId)).toEqual([])
  }, 30_000)

  it('stores the printed PDF, signs its hash and part, and mirrors the hash on the row', async () => {
    const printed = Buffer.from('%PDF-1.4 the printed page')
    ctl.pdfBytes = printed
    const { id, entry } = await recaptureOnce()
    const hash = createHash('sha256').update(printed).digest('hex')
    expect(entry).toMatchObject({
      pdfHash: hash,
      inventory: { pdf: { present: true, afterCollection: true } },
      schemaVersion: 6
    })
    expect(readFileSync(pdfFile(id)).equals(printed)).toBe(true)
    expect(getCapture(id)!.pdfHash).toBe(hash)
    await expect(verifyCapture(id)).resolves.toMatchObject({ status: 'verified' })

    writeFileSync(pdfFile(id), Buffer.from('%PDF-1.4 the printed pagE'))
    await expect(verifyCapture(id)).resolves.toMatchObject({ status: 'tampered' })
  }, 30_000)

  it('stores a page that navigated after the save under the address and title it saved', async () => {
    ctl.navigateAfterSave = 'other-page'
    const { id, entry } = await recaptureOnce()
    expect(entry).toMatchObject({
      url: 'https://example.test/final',
      finalUrl: 'https://example.test/final',
      httpStatus: 200,
      inventory: { pdf: { present: false, reason: 'failed' } }
    })
    expect(entry).not.toHaveProperty('pdfHash')
    expect(getCapture(id)).toMatchObject({ url: 'https://example.test/final', title: 'Mock Title' })
    expect(existsSync(pdfFile(id))).toBe(false)
    await expect(verifyCapture(id)).resolves.toMatchObject({ status: 'verified' })
  }, 30_000)

  it.each([
    {
      name: 'printToPDF never settles',
      arrange: () => {
        ctl.printHangs = true
      },
      bound: 'The print did not settle within 5000ms',
      prints: true
    },
    {
      name: 'the page is taller than the layout bound',
      arrange: () => {
        ctl.contentHeight = MAX_PDF_CONTENT_HEIGHT_PX + 1
      },
      bound: 'over MAX_PDF_CONTENT_HEIGHT_PX',
      prints: false
    },
    {
      name: 'printToPDF returns a PDF over MAX_PDF_SIZE',
      arrange: () => {
        ctl.pdfBytes = Buffer.allocUnsafe(MAX_PDF_SIZE + 1)
      },
      bound: 'over MAX_PDF_SIZE',
      prints: true
    }
  ])(
    'stores the Capture with the PDF absent as failed, and no .pdf file, when $name',
    async ({ arrange, bound, prints }) => {
      arrange()
      const logged = vi.spyOn(logger, 'error')
      const startedAt = Date.now()
      const { id, entry } = await recaptureOnce()
      expect(Date.now() - startedAt).toBeLessThan(30_000)
      expect(ctl.order.includes('printToPDF')).toBe(prints)
      expect(entry).toMatchObject({ inventory: { pdf: { present: false, reason: 'failed' } } })
      expect(entry).not.toHaveProperty('pdfHash')
      expect(existsSync(pdfFile(id))).toBe(false)
      expect(getCapture(id)!.pdfHash).toBeUndefined()
      await expect(verifyCapture(id)).resolves.toMatchObject({ status: 'verified' })
      // Logged once the Capture is stored, naming the bound.
      const notices = logged.mock.calls.filter(
        ([, code]) => code === 'backgroundRenderer.pdf_failed'
      )
      expect(notices).toHaveLength(1)
      expect(String(notices[0][3])).toContain(bound)
    },
    30_000
  )

  // #2127: the render's line and the job's share the id the Capture is stored under.
  it("logs the render's steps and the job's end under the stored Capture's id", async () => {
    const info = vi.spyOn(logger, 'info')
    const { id } = await recaptureOnce()
    const lines = info.mock.calls.filter(([, code]) =>
      ['backgroundRenderer.render_completed', 'backgroundRenderer.job_stored'].includes(code)
    )
    expect(lines.map(([, code, context]) => [code, context?.captureId])).toEqual([
      ['backgroundRenderer.render_completed', id],
      ['backgroundRenderer.job_stored', id]
    ])
    expect(JSON.stringify(info.mock.calls)).not.toContain('example.test')
  }, 30_000)

  it('logs the step a failed render reached on its line and on the job line', async () => {
    ctl.pinThrows = true
    const info = vi.spyOn(logger, 'info')
    const warn = vi.spyOn(logger, 'warn')
    const service = createRecaptureService({
      renderPage: renderPageInHiddenWindow,
      // Admission reports the stored Capture through the lifecycle, on the queue's feed.
      captureLifecycle: createCaptureLifecycle({
        selectorLifecycle,
        emitCaptureEvent: (event) => events.push(event)
      }),
      emitEvent: (event) => events.push(event),
      timeoutMs: 30_000
    })
    service.enqueue([{ url: 'https://example.test/', caseId }])
    await service.idle()
    const [render] = info.mock.calls.filter(
      ([, code]) => code === 'backgroundRenderer.render_failed'
    )
    const [job] = warn.mock.calls.filter(([, code]) => code === 'backgroundRenderer.job_failed')
    expect(render[2]).toMatchObject({ step: 'images' })
    expect(job[2]).toMatchObject({
      captureId: render[2]?.captureId,
      failureKind: 'render',
      step: 'images'
    })
  }, 30_000)

  // Slice 4 of the same design: the phases a job's view moves through, and cancel.
  function serviceWithJobs(onJob: (job: BackgroundJobView) => void = () => {}) {
    const jobs: BackgroundJobView[] = []
    const service = createRecaptureService({
      renderPage: renderPageInHiddenWindow,
      // Admission reports the stored Capture through the lifecycle, on the queue's feed.
      captureLifecycle: createCaptureLifecycle({
        selectorLifecycle,
        emitCaptureEvent: (event) => events.push(event)
      }),
      emitEvent: (event) => events.push(event),
      emitJob: (job) => {
        jobs.push(job)
        onJob(job)
      },
      timeoutMs: 30_000
    })
    return { service, jobs }
  }

  it('moves a stored job through the seven phases, in order', async () => {
    const { service, jobs } = serviceWithJobs()
    service.enqueue([{ url: 'https://example.test/', caseId }])
    await service.idle()
    expect(events.map(({ type }) => type)).toEqual(['queued', 'received', 'stored'])
    expect(jobs.filter(({ phase }) => phase).map(({ phase }) => phase)).toEqual([
      'loading',
      'scrolling',
      'settling',
      'artifacts',
      'transaction-record',
      'pdf',
      'ingesting'
    ])
    expect(jobs.at(-1)).toMatchObject({ state: 'stored' })
    expect(jobs.at(-1)).not.toHaveProperty('phase')
  }, 30_000)

  it('keeps a refused hop as the ending of a job cancelled after the hop ended its render', async () => {
    ctl.hop = { event: 'will-redirect', url: 'http://127.0.0.1:8080/', isMainFrame: true }
    const cancels: unknown[] = []
    const jobs: BackgroundJobView[] = []
    const service = createRecaptureService({
      renderPage: (url, opts) =>
        renderPageInHiddenWindow(url, {
          ...opts,
          onEnd: () => {
            opts.onEnd?.()
            cancels.push(service.cancel({ batchId: jobs[0].batchId }))
          }
        }),
      // Admission reports the stored Capture through the lifecycle, on the queue's feed.
      captureLifecycle: createCaptureLifecycle({
        selectorLifecycle,
        emitCaptureEvent: (event) => events.push(event)
      }),
      emitEvent: (event) => events.push(event),
      emitJob: (job) => jobs.push(job),
      timeoutMs: 30_000
    })
    service.enqueue([{ url: 'https://example.test/', caseId }])
    await service.idle()

    expect(cancels).toEqual([{ cancelled: 0, refused: 1 }])
    expect(jobs.at(-1)).toMatchObject({
      state: 'skipped',
      failureKind: 'refused-address',
      error: 'Redirects to a loopback address'
    })
    expect(events.at(-1)).toMatchObject({
      type: 'skipped',
      skipReason: 'Redirects to a loopback address'
    })
  }, 30_000)

  it('leaves no Capture, no manifest entry and no temp file when a job is cancelled before its ingest', async () => {
    const { service } = serviceWithJobs(({ jobId, phase }) => {
      // After the save, so the temp file exists when the cancel lands.
      if (phase === 'transaction-record') service.cancel({ jobId })
    })
    const {
      jobIds: [id]
    } = service.enqueue([{ url: 'https://example.test/', caseId }])
    await service.idle()

    expect(service.listJobs({ caseId })).toEqual([
      expect.objectContaining({ jobId: id, state: 'cancelled', error: CANCELLED_JOB_ERROR })
    ])
    expect(events.map(({ type, skipReason }) => [type, skipReason])).toEqual([
      ['queued', undefined],
      ['received', undefined],
      ['skipped', CANCELLED_JOB_ERROR]
    ])
    expect(listCaptures(caseId)).toEqual([])
    const manifest = join(getStorageRoot(), caseId, MANIFEST_FILENAME)
    const written = existsSync(manifest) ? readFileSync(manifest, 'utf-8') : ''
    expect(written).not.toContain('"type":"capture"')
    expect(ctl.savedPaths).toHaveLength(1)
    expect(existsSync(ctl.savedPaths[0])).toBe(false)
    expect(ctl.lastWindow!.isDestroyed()).toBe(true)
  }, 30_000)
})

// Slice 1 of docs/specs/2026-11-09-batch-capture-throughput-design.md (#2127).
describe("renderPageInHiddenWindow's log lines", () => {
  const RENDER_STEPS = [
    'setup',
    'load',
    'network-idle',
    'scroll',
    'post-scroll-idle',
    'settle',
    'images',
    'artifacts',
    'transaction-record',
    'pdf'
  ]
  const STEP_KEYS = [
    'setupMs',
    'loadMs',
    'networkIdleMs',
    'scrollMs',
    'postScrollIdleMs',
    'settleMs',
    'imagesMs',
    'artifactsMs',
    'transactionRecordMs',
    'pdfMs'
  ]
  type Line = [string, string, Record<string, unknown>, unknown]

  beforeAll(async () => {
    const png = await sharp({ create: { width: 100, height: 100, channels: 3, background: WHITE } })
      .png()
      .toBuffer()
    ctl.pngBase64 = png.toString('base64')
  })

  beforeEach(() => {
    resetRender()
    ctl.navigatesTo = null
    vi.spyOn(console, 'error').mockImplementation(() => {})
  })

  afterEach(() => {
    vi.restoreAllMocks()
  })

  function logged(spy: { mock: { calls: unknown[][] } }, code: string): Line[] {
    return spy.mock.calls.filter(([, c]) => c === code) as Line[]
  }

  async function renderLogged(timeoutMs = 30_000) {
    const info = vi.spyOn(logger, 'info')
    const heard: string[] = []
    const result = await renderPageInHiddenWindow('https://example.test/', {
      timeoutMs,
      ...IDS,
      onStep: (step) => heard.push(step)
    })
    for await (const _chunk of result.mhtmlStream) void _chunk
    await result.cleanup()
    return { info, heard, result }
  }

  it('logs one line for a completed render, with the duration of each step it heard', async () => {
    const startedAt = Date.now()
    // Past the end reserve, so the waits before the artifacts get time.
    const { info, heard } = await renderLogged(60_000)
    const elapsed = Date.now() - startedAt
    expect(heard).toEqual(RENDER_STEPS)
    expect(logged(info, 'backgroundRenderer.render_failed')).toEqual([])
    const lines = logged(info, 'backgroundRenderer.render_completed')
    expect(lines).toHaveLength(1)
    const [[source, , context, error]] = lines
    expect(source).toBe('backgroundRenderer')
    expect(error).toBeUndefined()
    expect(Object.keys(context).sort()).toEqual(['captureId', 'ms', ...STEP_KEYS].sort())
    expect(context.captureId).toBe(IDS.captureId)
    // The steps follow each other with no gap, so together they are the render's time.
    const steps = STEP_KEYS.map((key) => context[key] as number)
    for (const ms of steps) expect(ms).toBeGreaterThanOrEqual(0)
    const sum = steps.reduce((total, ms) => total + ms, 0)
    expect(sum).toBeLessThanOrEqual(context.ms as number)
    expect((context.ms as number) - sum).toBeLessThan(500)
    expect(context.ms as number).toBeLessThanOrEqual(elapsed)
    // The settle step waits FINAL_SETTLE_MS, so its time is on its own key.
    expect(context.settleMs as number).toBeGreaterThanOrEqual(450)
  }, 30_000)

  it('names the bound that expired when the writer runs out, and keeps the time left at the start', async () => {
    ctl.writerHangs = true
    // Under the 40 s end reserve, so the record's bounds are cut to the time left.
    const { info, result } = await renderLogged(3_000)
    const { transactionRecord } = result
    if (transactionRecord.present) throw new Error('expected the record to fail')
    const { error } = transactionRecord
    expect(error).toMatchObject({ name: 'TransactionRecordWriteTimeout' })
    // The name is what the log keeps of the error.
    expect(sanitizeError(error).name).toBe('TransactionRecordWriteTimeout')
    const boundMs = Number(
      String(error).match(/The Transaction Record writer did not settle within (\d+)ms/)?.[1]
    )
    const { timeLeftMs } = transactionRecord
    expect(timeLeftMs).toBeGreaterThan(0)
    expect(timeLeftMs).toBeLessThanOrEqual(2_000)
    // The bound is the time left, read as the end phases start, less the collect.
    // 100 ms of slack absorbs timer drift on a loaded machine; a bound from any other source
    // (the 10 s constant) would miss by seconds.
    expect(Math.abs((timeLeftMs as number) - boundMs)).toBeLessThanOrEqual(100)
    const [[, , context]] = logged(info, 'backgroundRenderer.render_completed')
    expect(context).not.toHaveProperty('timeLeftMs')
  }, 30_000)

  // Review of #2127, finding 7: the teardown after the print is no step's time.
  it('stops timing the PDF step when the print ends, before the teardown', async () => {
    ctl.blocker = {
      enableBlockingInSession: vi.fn(),
      isBlockingEnabled: vi.fn(() => true),
      // Released in the teardown; a slow release would land on the last step timed.
      disableBlockingInSession: vi.fn(() => {
        const until = Date.now() + 200
        while (Date.now() < until) {
          // busy: the release is synchronous
        }
      })
    }
    const { info } = await renderLogged()
    const [[, , context]] = logged(info, 'backgroundRenderer.render_completed')
    const sum = STEP_KEYS.reduce((total, key) => total + (context[key] as number), 0)
    expect((context.ms as number) - sum).toBeGreaterThanOrEqual(200)
  }, 30_000)

  it('logs the step a timed-out render reached, and the time of each step up to it', async () => {
    ctl.loadUrlShouldHang = true
    const info = vi.spyOn(logger, 'info')
    const heard: string[] = []
    const render = renderPageInHiddenWindow('https://example.test/hang', {
      timeoutMs: 50,
      ...IDS,
      onStep: (step) => heard.push(step)
    })
    await expect(render).rejects.toBeInstanceOf(RecaptureTimeout)
    await expect(render).rejects.toThrow('Timed out after 0.05 s')
    expect(heard).toEqual(['setup', 'load'])
    expect(logged(info, 'backgroundRenderer.render_completed')).toEqual([])
    const lines = logged(info, 'backgroundRenderer.render_failed')
    expect(lines).toHaveLength(1)
    const [[, , context, error]] = lines
    expect(error).toBeInstanceOf(RecaptureTimeout)
    expect(context).toEqual({
      captureId: IDS.captureId,
      ms: expect.any(Number),
      setupMs: expect.any(Number),
      loadMs: expect.any(Number),
      step: 'load'
    })
  }, 30_000)

  it('hears no step after the deadline, though the render goes on to its next', async () => {
    // The proxy setup outlasts the deadline, and the render then goes on to the load.
    ctl.egress = { kind: 'proxy', proxyUrl: 'socks5://127.0.0.1:1080', label: '' }
    ctl.setProxyDelayMs = 200
    ctl.loadUrlShouldHang = true
    const info = vi.spyOn(logger, 'info')
    const heard: string[] = []
    await expect(
      renderPageInHiddenWindow('https://example.test/', {
        timeoutMs: 50,
        ...IDS,
        onStep: (step) => heard.push(step)
      })
    ).rejects.toBeInstanceOf(RecaptureTimeout)
    expect(ctl.calls).toContain('loadURL https://example.test/')
    expect(heard).toEqual(['setup'])
    expect(logged(info, 'backgroundRenderer.render_completed')).toEqual([])
    expect(logged(info, 'backgroundRenderer.render_failed').map(([, , c]) => c.step)).toEqual([
      'setup'
    ])
  }, 30_000)

  it('logs the step a render that threw reached, with its error', async () => {
    ctl.loadUrlShouldReject = true
    const info = vi.spyOn(logger, 'info')
    await expect(
      renderPageInHiddenWindow('https://example.test/', { timeoutMs: 30_000, ...IDS })
    ).rejects.toThrow('navigation failed')
    const [[, , context, error]] = logged(info, 'backgroundRenderer.render_failed')
    expect(context).toMatchObject({ captureId: IDS.captureId, step: 'load' })
    expect(String(error)).toContain('navigation failed')
  }, 30_000)

  // Review of #2133, finding 7: a development build's log call can throw (logSafe.ts).
  it('tears the window down before the failed line, so a line that throws leaks none', async () => {
    ctl.loadUrlShouldReject = true
    vi.spyOn(logger, 'info').mockImplementation((_source, code) => {
      if (code === 'backgroundRenderer.render_failed') throw new Error('log call threw')
      return 'log-id'
    })
    await expect(
      renderPageInHiddenWindow('https://example.test/', { timeoutMs: 30_000, ...IDS })
    ).rejects.toThrow()
    expect(ctl.lastWindow!.isDestroyed()).toBe(true)
  }, 30_000)

  it('logs no render line for a refused hop, which the job logs as skipped', async () => {
    ctl.hop = { event: 'will-redirect', url: 'http://127.0.0.1:8080/admin', isMainFrame: true }
    const info = vi.spyOn(logger, 'info')
    await expect(
      renderPageInHiddenWindow('https://example.test/', { timeoutMs: 30_000, ...IDS })
    ).rejects.toThrow(RefusedAddressError)
    expect(
      info.mock.calls.filter(([, code]) => String(code).startsWith('backgroundRenderer.'))
    ).toEqual([])
  }, 30_000)
})

// Known answers for what a background Capture signs and stores once collection has stopped: the
// Transaction Record, Bound TLS Details, the PDF and the inventory, through the render, the
// Recapture queue and the ingest. The inventory, the details, the PDF's hash and the digests of the
// written record are literals, and the record's hash is checked against the stored file, so a
// change to how the finish is put together that alters any of them fails here.
describe('a background Capture, known answers for the record, the PDF and the inventory', () => {
  let tempDir: string
  let caseId: string
  let events: CaptureEvent[]
  const selectorLifecycle = {
    runActiveSelectorsForCapture: vi.fn()
  } as unknown as SelectorLifecycle

  beforeAll(async () => {
    const png = await sharp({ create: { width: 100, height: 100, channels: 3, background: WHITE } })
      .png()
      .toBuffer()
    ctl.pngBase64 = png.toString('base64')
  })

  beforeEach(async () => {
    resetRender()
    ctl.navigatesTo = null
    vi.spyOn(console, 'error').mockImplementation(() => {})
    tempDir = mkdtempSync(join(tmpdir(), 'birdbrain-finish-known-'))
    initStorage(join(tempDir, 'captures'))
    await initDatabase(':memory:')
    initSettings(tempDir)
    resetInstallationId()
    initInstallationId(tempDir)
    updateSettings({ operatorName: 'Op' })
    caseId = createCase({ name: 'Finish known answers' }).id
    ensureCaseDir(caseId)
    events = []
  })

  afterEach(() => {
    vi.restoreAllMocks()
    closeDatabase()
    rmSync(tempDir, { recursive: true, force: true })
  })

  const file = (id: string, extension: string): string =>
    join(getStorageRoot(), caseId, `${id}.${extension}`)
  const sha256 = (bytes: Buffer | string): string =>
    createHash('sha256').update(bytes).digest('hex')

  // One background Capture under a 30 s timeout: its signed entry, the names of the fields the
  // queue handed the ingest, and what it logged for a part that failed.
  async function captureOnce() {
    // Admission reports the stored Capture through the lifecycle, on the queue's feed.
    const captureLifecycle = createCaptureLifecycle({
      selectorLifecycle,
      emitCaptureEvent: (event) => events.push(event)
    })
    const ingest = vi.spyOn(captureLifecycle, 'ingest')
    const logged = vi.spyOn(logger, 'error')
    const service = createRecaptureService({
      renderPage: renderPageInHiddenWindow,
      captureLifecycle,
      emitEvent: (event) => events.push(event),
      timeoutMs: 30_000
    })
    service.enqueue([{ url: 'https://example.test/', caseId }])
    await service.idle()
    expect(events.map(({ type }) => type)).toEqual(['queued', 'received', 'stored'])
    const { captureId: id } = events.find((event) => event.type === 'stored') as {
      captureId: string
    }
    const entry = readFileSync(join(getStorageRoot(), caseId, MANIFEST_FILENAME), 'utf-8')
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line) as Record<string, unknown>)
      .find((candidate) => candidate.captureId === id)!
    const parsed = ManifestEntrySchema.safeParse(entry)
    expect(parsed.success ? [] : parsed.error.issues).toEqual([])
    expect(getCapture(id)!.inventory).toEqual(entry.inventory)
    await expect(verifyCapture(id)).resolves.toMatchObject({ status: 'verified' })
    const handed = ingest.mock.calls[0][0] as unknown as Record<string, unknown>
    const failures = logged.mock.calls
      .filter(([, code]) => /\.(transaction_record|pdf)_failed$/.test(code))
      .map(([, code, context, error]) => ({
        code,
        context: Object.keys(context ?? {}),
        error: String(error)
      }))
    return { id, entry, handed, failures }
  }

  const MHTML_PART = { present: true, pinnedImages: 0, pinnedImagesNotLoaded: 0 }
  const SCREENSHOT_PART = {
    present: true,
    scaled: false,
    truncated: false,
    trimmed: false,
    contentWidth: 100,
    contentHeight: 100,
    width: 100,
    height: 100
  }
  const RECORD_PART = {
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
    replacedHeaders: ['cookie'],
    budget: { totalBytes: 50_000_000, resourceBytes: 10_000_000 }
  }
  const PDF_PART = { present: true, afterCollection: true }
  const FAILED = { present: false, reason: 'failed' }
  const PRINTED = '%PDF-1.4 invented print'

  // Which of the record's and the PDF's fields the queue hands the ingest with a value.
  const finishFields = (handed: Record<string, unknown>): string[] =>
    ['inventory', 'transactionRecord', 'boundTls', 'boundTlsAbsent', 'pdf'].filter(
      (name) => handed[name] !== undefined
    )

  it('signs every part, Bound TLS Details and both hashes of a page loaded over https', async () => {
    const { id, entry, handed, failures } = await captureOnce()
    expect(entry.inventory).toEqual({
      mhtml: MHTML_PART,
      transactionRecord: RECORD_PART,
      screenshot: SCREENSHOT_PART,
      pdf: PDF_PART
    })
    expect(Object.keys(handed.inventory as object)).toEqual([
      'mhtml',
      'transactionRecord',
      'screenshot',
      'pdf'
    ])
    expect(
      Object.keys((handed.inventory as { transactionRecord: object }).transactionRecord)
    ).toEqual(Object.keys(RECORD_PART))
    expect(entry.boundTls).toEqual({
      protocol: 'TLS 1.3',
      keyExchange: '',
      keyExchangeGroup: 'X25519',
      cipher: 'AES_128_GCM',
      subjectName: 'example.test',
      sanList: ['example.test'],
      issuer: 'Birdbrain Test CA',
      validFrom: '2026-01-01T00:00:00.000Z',
      validTo: '2027-01-01T00:00:00.000Z',
      signedCertificateTimestampList: [],
      certificateTransparencyCompliance: 'unknown',
      encryptedClientHello: false
    })
    expect(entry).not.toHaveProperty('boundTlsAbsent')
    expect(entry.transactionRecordHash).toBe(sha256(readFileSync(file(id, 'warc.gz'))))
    expect(entry.pdfHash).toBe('b56c7ee0b326fe3934561d85fe324c3753c54fb61a5a60e7865981aecb458be3')
    expect(readFileSync(file(id, 'pdf')).toString('latin1')).toBe(PRINTED)
    expect(finishFields(handed)).toEqual(['inventory', 'transactionRecord', 'boundTls', 'pdf'])
    expect(failures).toEqual([])
  }, 30_000)

  it('writes the same Transaction Record for the same recording', async () => {
    const { writeTransactionRecord } =
      await import('../../../src/packages/transaction-record/writer')
    vi.mocked(writeTransactionRecord).mockClear()
    const { id, entry } = await captureOnce()
    const [handed] = vi.mocked(writeTransactionRecord).mock.calls.at(-1)!
    expect(Object.keys(handed).sort()).toEqual([
      'birdbrainVersion',
      'browserVersion',
      'captureId',
      'date',
      'egress',
      'exchanges',
      'userAgent'
    ])
    expect(handed).toMatchObject({
      captureId: id,
      birdbrainVersion: entry.toolVersion,
      browserVersion: `Chrome/${process.versions.chrome}`,
      userAgent: 'MockAgent/1.0',
      egress: 'direct',
      date: expect.stringMatching(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/)
    })
    const [warcinfo, ...exchanges] = recordTexts(readFileSync(file(id, 'warc.gz')))
    expect(warcinfo).toContain(`\r\ncapture-id: ${id}\r\n`)
    expect(warcinfo).toContain(`\r\nbrowser: Chrome/${process.versions.chrome}\r\n`)
    expect(warcinfo).not.toContain('transport:')
    expect(warcinfo).toContain(`\r\nsoftware: Birdbrain ${entry.toolVersion}\r\n`)
    // Every other byte of `warcinfo`: the Capture's id, the Chrome version and the tool version
    // vary by run, Electron or release, and the block's length follows them.
    const fixed = warcinfo
      .replace(id, 'ID')
      .replaceAll(process.versions.chrome, 'CHROME')
      .replace(String(entry.toolVersion), 'VERSION')
      .replace(/^Content-Length: \d+$/m, 'Content-Length: N')
    expect(sha256(fixed), fixed).toBe(
      '3d365f77cf0ee3ef7fee21d4182151f35d618827dec2fef1d61e84db68fbaa2b'
    )
    // Every byte the writer wrote for the exchanges, apart from each record's random id.
    expect(sha256(exchanges.join('')), exchanges.join('')).toBe(
      '6d5a136feccba21594ea08b333179c8a4b054f8746cf9dad62805e852dc55740'
    )
  }, 30_000)

  it('stores the Capture with no record, as failed, when the page session could not be set up', async () => {
    ctl.failingCommands.add('Network.enable')
    const { id, entry, handed, failures } = await captureOnce()
    expect(entry.inventory).toEqual({
      mhtml: MHTML_PART,
      transactionRecord: FAILED,
      screenshot: SCREENSHOT_PART,
      pdf: PDF_PART
    })
    expect(entry.boundTlsAbsent).toBe('not-recorded')
    expect(entry).not.toHaveProperty('boundTls')
    expect(entry).not.toHaveProperty('transactionRecordHash')
    expect(existsSync(file(id, 'warc.gz'))).toBe(false)
    expect(entry.pdfHash).toBe(sha256(PRINTED))
    expect(finishFields(handed)).toEqual(['inventory', 'boundTlsAbsent', 'pdf'])
    expect(failures).toEqual([
      {
        code: 'backgroundRenderer.transaction_record_failed',
        context: ['captureId'],
        error: 'Error: Network.enable failed or did not answer on the page'
      }
    ])
  }, 30_000)

  it('stores the Capture with the record failed, and the time left logged, when the writer throws', async () => {
    ctl.writerThrows = true
    const { id, entry, handed, failures } = await captureOnce()
    expect(entry.inventory).toEqual({
      mhtml: MHTML_PART,
      transactionRecord: FAILED,
      screenshot: SCREENSHOT_PART,
      pdf: PDF_PART
    })
    expect(entry.boundTlsAbsent).toBe('not-recorded')
    expect(entry).not.toHaveProperty('boundTls')
    expect(entry).not.toHaveProperty('transactionRecordHash')
    expect(existsSync(file(id, 'warc.gz'))).toBe(false)
    expect(finishFields(handed)).toEqual(['inventory', 'boundTlsAbsent', 'pdf'])
    expect(failures).toEqual([
      {
        code: 'backgroundRenderer.transaction_record_failed',
        context: ['captureId', 'timeLeftMs'],
        error: 'Error: the writer broke'
      }
    ])
  }, 30_000)

  it('stores the Capture with the PDF failed, and keeps the record, when the print throws', async () => {
    ctl.printThrows = true
    const { id, entry, handed, failures } = await captureOnce()
    expect(entry.inventory).toEqual({
      mhtml: MHTML_PART,
      transactionRecord: RECORD_PART,
      screenshot: SCREENSHOT_PART,
      pdf: FAILED
    })
    expect(entry).not.toHaveProperty('pdfHash')
    expect(existsSync(file(id, 'pdf'))).toBe(false)
    expect(entry.transactionRecordHash).toBe(sha256(readFileSync(file(id, 'warc.gz'))))
    expect(entry).not.toHaveProperty('boundTlsAbsent')
    expect(finishFields(handed)).toEqual(['inventory', 'transactionRecord', 'boundTls'])
    expect(failures).toEqual([
      { code: 'backgroundRenderer.pdf_failed', context: [], error: 'Error: Printing failed' }
    ])
  }, 30_000)

  it('logs the record failure before the print failure when both fail', async () => {
    ctl.writerThrows = true
    ctl.printThrows = true
    const { entry, failures } = await captureOnce()
    expect(entry.inventory).toEqual({
      mhtml: MHTML_PART,
      transactionRecord: FAILED,
      screenshot: SCREENSHOT_PART,
      pdf: FAILED
    })
    expect(failures.map(({ code, error }) => `${code}: ${error}`)).toEqual([
      'backgroundRenderer.transaction_record_failed: Error: the writer broke',
      'backgroundRenderer.pdf_failed: Error: Printing failed'
    ])
  }, 30_000)

  // #2268 gives each PDF refusal a cause the log keeps; these hold what the Capture signs and
  // the error it hands the logger.
  it('stores the Capture with the PDF failed, and keeps the record, when the page is taller than the PDF bound', async () => {
    ctl.contentHeight = MAX_PDF_CONTENT_HEIGHT_PX + 1
    const { id, entry, handed, failures } = await captureOnce()
    expect(entry.inventory).toEqual({
      mhtml: MHTML_PART,
      transactionRecord: RECORD_PART,
      screenshot: { ...SCREENSHOT_PART, truncated: true, contentHeight: 50_001 },
      pdf: FAILED
    })
    expect(entry).not.toHaveProperty('pdfHash')
    expect(existsSync(file(id, 'pdf'))).toBe(false)
    expect(entry.transactionRecordHash).toBe(sha256(readFileSync(file(id, 'warc.gz'))))
    expect(finishFields(handed)).toEqual(['inventory', 'transactionRecord', 'boundTls'])
    expect(failures).toEqual([
      {
        code: 'backgroundRenderer.pdf_failed',
        context: [],
        error:
          'Error: The page is 50001 CSS pixels tall, over MAX_PDF_CONTENT_HEIGHT_PX (50000), ' +
          'so it was not printed'
      }
    ])
  }, 30_000)

  it('stores the Capture with the PDF failed, and keeps the record, when the print does not settle', async () => {
    ctl.printHangs = true
    const { id, entry, handed, failures } = await captureOnce()
    expect(entry.inventory).toEqual({
      mhtml: MHTML_PART,
      transactionRecord: RECORD_PART,
      screenshot: SCREENSHOT_PART,
      pdf: FAILED
    })
    expect(entry).not.toHaveProperty('pdfHash')
    expect(existsSync(file(id, 'pdf'))).toBe(false)
    expect(finishFields(handed)).toEqual(['inventory', 'transactionRecord', 'boundTls'])
    expect(failures).toEqual([
      {
        code: 'backgroundRenderer.pdf_failed',
        context: [],
        error: 'PrintTimeout: The print did not settle within 5000ms'
      }
    ])
  }, 30_000)

  // The path the report behind #2268 came through: the queue's log line, read back from the log
  // file the logger wrote.
  it.each([
    [
      'a page taller than the PDF bound',
      (): void => {
        ctl.contentHeight = MAX_PDF_CONTENT_HEIGHT_PX + 1
      },
      { name: 'Error', code: 'PDF_TOO_TALL' }
    ],
    [
      'a print that does not settle',
      (): void => {
        ctl.printHangs = true
      },
      { name: 'PrintTimeout', code: null }
    ]
  ] as const)(
    'logs the cause of the PDF failure for %s',
    async (_case, arrange, error) => {
      arrange()
      initLogger(tempDir, 'pdf-cause-session')
      try {
        await captureOnce()
        const written = readRecentEntries(100)
          .filter(({ code }) => code === 'backgroundRenderer.pdf_failed')
          .map(({ code, error: logged }) => ({
            code,
            error: { name: logged?.name, code: logged?.code }
          }))
        expect(written).toEqual([{ code: 'backgroundRenderer.pdf_failed', error }])
      } finally {
        disposeLogger()
      }
    },
    30_000
  )
})
