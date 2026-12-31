import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { mkdtempSync, rmSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { COMPANION_EXTENSION_ID, NO_OPERATOR_NAME } from '@shared/constants'
import type {
  BrowserConnection,
  EgressSetting,
  LaunchedBrowserStatus,
  PassiveCaptureRule,
  Selector
} from '@shared/types'
import { createCdpClient } from '@main/services/launchedBrowser/cdpClient'
import type {
  AdmissionOutcome,
  AdmissionRefusal,
  LaunchedAdmissionRequest
} from '@main/services/captureLifecycle'
import { createSessionService } from '@main/services/session'
import { closeDatabase, initDatabase } from '@main/services/db/core'
import { createPersona, softDeletePersona } from '@main/services/db/personaRepo'
import type {
  TabCaptureArtifacts,
  TabCaptureInput
} from '@main/services/launchedBrowser/captureTab'
import { LAUNCHED_BROWSER_COMMANDS } from '@main/services/launchedBrowser/commands'
import { prepareEgressChecks } from '@main/services/launchedBrowser/egressChecks'
import { launchBrowser } from '@main/services/launchedBrowser/launcher'
import {
  PASSIVE_SKIP_REASONS,
  type PassiveCaptureSink
} from '@main/services/launchedBrowser/passiveCapture'
import type { SelectorCheckDeps } from '@main/services/launchedBrowser/selectorCheck'
import {
  CAPTURE_SHORTCUT,
  createLaunchedBrowserService,
  MACOS_UNAVAILABLE,
  type LaunchedBrowserServiceDeps
} from '@main/services/launchedBrowser/service'
import {
  fakeBrowser,
  settle,
  targetInfo,
  type FakeBrowserOptions
} from '../../../helpers/fakeLaunchedBrowser'

// Clicked Captures through the launched-browser service (#1832): the tab flags, the refusals,
// the shortcut and the macOS gate, on the fake browser with the Capture sequence stood in for.

// The real engine, counting its releases: once the browser's pipe closes, a held recording has
// no other trace a test can read. It keeps the passive capture each engine was built with too.
const released = vi.hoisted(() => ({ count: 0, passive: [] as unknown[] }))
vi.mock('@main/services/launchedBrowser/captures', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@main/services/launchedBrowser/captures')>()
  return {
    ...actual,
    createLaunchedCaptures: (...args: Parameters<typeof actual.createLaunchedCaptures>) => {
      released.passive.push(args[0].passive)
      const captures = actual.createLaunchedCaptures(...args)
      return {
        ...captures,
        dispose: () => {
          released.count += 1
          captures.dispose()
        }
      }
    }
  }
})

const CHROME = {
  family: 'chrome' as const,
  label: 'Google Chrome',
  executablePath: '/opt/google/chrome/chrome'
}
const FIRST = { ...targetInfo('first-tab'), browserContextId: 'default-context' }

let sessionData: string

beforeEach(() => {
  sessionData = mkdtempSync(join(tmpdir(), 'birdbrain-launched-captures-'))
})

afterEach(() => {
  rmSync(sessionData, { recursive: true, force: true })
})

function artifacts(url: string): TabCaptureArtifacts {
  return {
    capturedAt: '2026-11-05T12:00:00.000Z',
    url,
    title: 'Page',
    httpStatus: 200,
    mhtml: Buffer.from('mhtml'),
    screenshot: Buffer.from('png'),
    text: 'text',
    inventory: {
      mhtml: { present: true, pinnedImages: 0, pinnedImagesNotLoaded: 0 },
      transactionRecord: { present: false, reason: 'page-not-recorded' },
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
      pdf: { present: false, reason: 'failed' }
    },
    boundTlsAbsent: 'not-recorded',
    errors: []
  }
}

const PAIRING = {
  pairingId: 'pairing-1',
  secret: 'S3CRET',
  pairedAt: '2026-12-31T00:00:00.000Z',
  launched: true as const
}

interface Options {
  egress?: EgressSetting
  screen?: (caseId: string, url: string, committedUrl?: string) => AdmissionRefusal | null
  admit?: (request: LaunchedAdmissionRequest) => Promise<AdmissionOutcome>
  platform?: NodeJS.Platform
  registers?: boolean
  browser?: FakeBrowserOptions
  capture?: (input: TabCaptureInput) => Promise<TabCaptureArtifacts>
  connection?: BrowserConnection
  selectorCheck?: Omit<SelectorCheckDeps, 'caseId'>
  readPersona?: LaunchedBrowserServiceDeps['readPersona']
  passiveSink?: PassiveCaptureSink
  // The passive rule every launch names, or none.
  passive?: PassiveCaptureRule
  // Birdbrain's extension: its folder, or null for an install without one. Absent loads none.
  extensionPath?: string | null
}

function harness(options: Options = {}) {
  const statuses: LaunchedBrowserStatus[] = []
  const admitted: LaunchedAdmissionRequest[] = []
  const register = vi.fn(() => options.registers ?? true)
  const unregister = vi.fn()
  const emitPickTab = vi.fn()
  const log = { info: vi.fn(), warn: vi.fn(), error: vi.fn() }
  const abandonedLaunched = vi.fn()
  const endPairing = vi.fn()
  const { extensionPath } = options
  const capture = vi.fn(
    options.capture ?? (async (input) => artifacts(`https://a.test/${input.tabId}`))
  )
  const fakes: ReturnType<typeof fakeBrowser>[] = []
  const ref: { stop?: () => void; changed?: () => void } = {}
  // Wired as main wires them.
  const session = createSessionService({
    emitSessionChange: () => ref.changed?.(),
    onSessionEnded: () => ref.stop?.()
  })
  const service = createLaunchedBrowserService({
    session,
    sessionDataPath: sessionData,
    readSettings: () => ({ operatorName: 'Matt', egress: options.egress ?? { kind: 'direct' } }),
    saveVersion: () => {},
    launch: (request) => {
      const fake = fakeBrowser({ initialTargets: [FIRST], ...options.browser })
      fakes.push(fake)
      // In port mode the fake's descriptors stand in for the WebSocket behind the port.
      return launchBrowser(request, {
        spawn: fake.spawn,
        readCommandLine: fake.readCommandLine,
        timeouts: { tabRefreshMs: 3_600_000 },
        pickPort: async () => 9333,
        readEndpoint: async () => ({
          webSocketDebuggerUrl: 'ws://127.0.0.1:9333/devtools/browser/x'
        }),
        connectSocket: async () =>
          createCdpClient({
            toBrowser: fake.browser.toBrowser,
            fromBrowser: fake.browser.fromBrowser
          })
      })
    },
    prepareEgress: (setting, label) =>
      prepareEgressChecks(setting, label, { connect: async () => {} }),
    subscribeEgressChange: () => () => {},
    emitStatus: (status) => statuses.push(status),
    readPersona: options.readPersona,
    log,
    platform: options.platform ?? 'linux',
    shortcut: { register, unregister },
    emitPickTab,
    ...(extensionPath === undefined
      ? {}
      : {
          companion: {
            extensionPath: () => extensionPath,
            pair: () => ({ pairing: PAIRING, end: endPairing })
          }
        }),
    captures: {
      sink: {
        screenLaunched: options.screen ?? (() => null),
        abandonedLaunched,
        admit: async (request) => {
          admitted.push(request)
          if (options.admit) return options.admit(request)
          return {
            ok: true,
            capture: { id: 'capture-1', exhibitNumber: 12 } as never,
            contentHash: 'h',
            screenshotStatus: 'saved'
          }
        }
      },
      birdbrainVersion: 'test',
      citationOf: (_id, exhibitNumber) => `NK-${exhibitNumber}`,
      capture,
      ...(options.selectorCheck ? { selectorCheck: options.selectorCheck } : {}),
      ...(options.passiveSink ? { passiveSink: options.passiveSink } : {})
    }
  })
  ref.stop = () => service.sessionEnded()
  ref.changed = () => service.sessionChanged()
  const browser = () => {
    const fake = fakes.at(-1)
    if (!fake) throw new Error('no browser was spawned')
    return fake.browser
  }
  // The first tab commits an http page whose document request its session reported.
  const loadFirstTab = async (url = 'https://a.test/'): Promise<void> => {
    browser().event(
      'Network.requestWillBeSent',
      {
        requestId: 'D1',
        loaderId: 'D1',
        frameId: 'first-tab',
        type: 'Document',
        wallTime: 1,
        request: { url, method: 'GET', headers: {} }
      },
      'session-1'
    )
    browser().event(
      'Page.frameNavigated',
      { frame: { id: 'first-tab', loaderId: 'D1', url } },
      'session-1'
    )
    browser().event('Target.targetInfoChanged', { targetInfo: { ...FIRST, url, title: 'A' } })
    await settle()
  }
  const open = async (personaId?: string) => {
    session.activateCase('case-1')
    await service.launch(CHROME, {
      connection: options.connection ?? 'pipe',
      ...(personaId === undefined ? {} : { personaId }),
      ...(options.passive ? { passive: options.passive } : {})
    })
  }
  const tabs = () => {
    const status = service.status()
    return status.state === 'open' ? status.browser.tabs : []
  }
  return {
    service,
    session,
    statuses,
    admitted,
    register,
    unregister,
    emitPickTab,
    capture,
    log,
    abandonedLaunched,
    endPairing,
    browser,
    loadFirstTab,
    open,
    tabs
  }
}

describe('clicked Captures in the launched browser', () => {
  it('keeps progress for the active Capture when the shortcut triggers again', async () => {
    let finish: (value: TabCaptureArtifacts) => void = () => {}
    const pending = new Promise<TabCaptureArtifacts>((resolve) => {
      finish = resolve
    })
    const h = harness({
      capture: () => pending,
      browser: {
        respond: ({ method }) => {
          if (method === 'Page.createIsolatedWorld') return { result: { executionContextId: 3 } }
          if (method === 'Runtime.evaluate') {
            return { result: { result: { value: { visible: true, focused: true } } } }
          }
          return undefined
        }
      }
    })
    await h.open()
    await h.loadFirstTab()
    const first = h.service.capture('first-tab', { scrollToLoad: false })
    await h.service.shortcutPressed()
    const busy = h.service.status()
    expect(busy.state === 'open' && busy.browser.capture).toMatchObject({ state: 'capturing' })
    expect(h.capture).toHaveBeenCalledTimes(1)
    finish(artifacts('https://a.test/'))
    const done = await first
    expect(done.state === 'open' && done.browser.capture).toMatchObject({
      state: 'captured',
      citation: 'NK-12'
    })
  })

  it('captures a recorded tab through the launched route and shows its Exhibit Number', async () => {
    const h = harness()
    await h.open()
    await h.loadFirstTab()
    expect(h.tabs()).toEqual([
      expect.objectContaining({ targetId: 'first-tab', firstRequest: true })
    ])
    expect(h.tabs()[0]).not.toHaveProperty('refusal')
    const status = await h.service.capture('first-tab', { scrollToLoad: true })
    expect(h.capture).toHaveBeenCalledWith(expect.objectContaining({ scrollToLoad: true }))
    expect(h.admitted).toEqual([
      expect.objectContaining({
        route: 'launched',
        caseId: 'case-1',
        url: 'https://a.test/first-tab',
        browser: {
          product: 'Chrome',
          version: '149.0.7827.55',
          family: 'chrome',
          connection: 'pipe'
        }
      })
    ])
    expect(h.admitted[0]).not.toHaveProperty('egress')
    expect(status.state === 'open' && status.browser.capture).toEqual({
      state: 'captured',
      targetId: 'first-tab',
      captureId: 'capture-1',
      citation: 'NK-12'
    })
  })

  it('stamps each Capture with the Persona the launch took, whatever it is renamed to', async () => {
    let label = 'Harbor Desk'
    const h = harness({ readPersona: (id) => ({ id, label }) })
    await h.open('p-harbor')
    label = 'Renamed'
    await h.loadFirstTab()
    await h.service.capture('first-tab', { scrollToLoad: false })
    await h.service.capture('first-tab', { scrollToLoad: false })
    expect(h.admitted).toHaveLength(2)
    for (const request of h.admitted) {
      expect(request.persona).toEqual({ id: 'p-harbor', label: 'Harbor Desk' })
    }
  })

  it('stamps no Persona on a Capture from a browser launched without one', async () => {
    const h = harness({ readPersona: (id) => ({ id, label: 'Harbor Desk' }) })
    await h.open()
    await h.loadFirstTab()
    await h.service.capture('first-tab', { scrollToLoad: false })
    expect(h.admitted).toHaveLength(1)
    expect(h.admitted[0]).not.toHaveProperty('persona')
  })

  // The service's own Persona read, the source of the stamp, against the Persona repository.
  describe('with the default Persona read', () => {
    beforeEach(async () => {
      await initDatabase(join(sessionData, 'birdbrain.db'))
    })

    afterEach(() => {
      closeDatabase()
    })

    it("stamps each Capture with the live row's id and label", async () => {
      const row = createPersona({ label: 'Harbor Desk' })
      const h = harness()
      await h.open(row.id)
      await h.loadFirstTab()
      await h.service.capture('first-tab', { scrollToLoad: false })
      expect(h.admitted).toHaveLength(1)
      expect(h.admitted[0].persona).toEqual({ id: row.id, label: 'Harbor Desk' })
    })

    it('refuses a launch under a deleted or absent row, and starts nothing', async () => {
      const row = createPersona({ label: 'Harbor Desk' })
      softDeletePersona(row.id)
      const h = harness()
      h.session.activateCase('case-1')
      for (const id of [row.id, 'p-absent']) {
        await expect(
          h.service.launch(CHROME, { connection: 'pipe', personaId: id })
        ).rejects.toMatchObject({
          code: 'PERSONA_NOT_FOUND',
          message: 'That Persona was deleted. Choose another Persona, or none.'
        })
      }
      expect(h.statuses).toEqual([])
      expect(h.service.status()).toEqual({ state: 'none' })
    })
  })

  it('screens the address a same-document navigation moved the tab to', async () => {
    const screened: [string, string | undefined][] = []
    const h = harness({
      screen: (_caseId, url, committedUrl) => {
        screened.push([url, committedUrl])
        return { kind: 'excluded', pattern: 'a.test/private/*' }
      }
    })
    await h.open()
    await h.loadFirstTab('https://a.test/home')
    h.browser().event(
      'Page.navigatedWithinDocument',
      { frameId: 'first-tab', url: 'https://a.test/private/x' },
      'session-1'
    )
    await settle()
    await h.service.capture('first-tab', { scrollToLoad: false })
    expect(screened).toEqual([['https://a.test/private/x', 'https://a.test/home']])
    expect(h.capture).not.toHaveBeenCalled()
  })

  it('hands admission the committed URL the capture read, so exclusion screens it too', async () => {
    const h = harness({
      capture: async () => ({
        ...artifacts('https://a.test/settings'),
        committedUrl: 'https://a.test/inbox'
      })
    })
    await h.open()
    await h.loadFirstTab()
    await h.service.capture('first-tab', { scrollToLoad: false })
    expect(h.admitted).toEqual([
      expect.objectContaining({
        url: 'https://a.test/settings',
        committedUrl: 'https://a.test/inbox'
      })
    ])
  })

  it('refuses a tab whose address is not http or https, and takes nothing from it', async () => {
    const h = harness()
    await h.open()
    h.browser().event('Target.targetCreated', { targetInfo: FIRST })
    await settle()
    expect(h.tabs()[0]).toMatchObject({ targetId: 'first-tab', refusal: 'not-http' })
    const status = await h.service.capture('first-tab', { scrollToLoad: false })
    expect(status.state === 'open' && status.browser.capture).toMatchObject({
      state: 'refused',
      message: 'http and https pages only'
    })
    expect(h.capture).not.toHaveBeenCalled()
  })

  // A finished exchange on a session: a recorded tab fetches its body, an unrecorded one does not.
  const finishOn = (h: ReturnType<typeof harness>, sessionId: string, requestId: string) => {
    const url = 'https://a.test/x'
    h.browser().event(
      'Network.requestWillBeSent',
      { requestId, loaderId: requestId, type: 'Other', wallTime: 2, request: { url } },
      sessionId
    )
    h.browser().event('Network.responseReceived', { requestId, response: { url } }, sessionId)
    h.browser().event('Network.loadingFinished', { requestId }, sessionId)
  }
  const respond: FakeBrowserOptions['respond'] = ({ method }) =>
    method === 'Network.getResponseBody'
      ? { result: { body: Buffer.from('x').toString('base64'), base64Encoded: true } }
      : undefined
  const bodyFetches = (h: ReturnType<typeof harness>): string[] =>
    h
      .browser()
      .methods()
      .filter((method) => method.startsWith('Network.getResponseBody'))

  it.each(['file:///etc/hosts', 'chrome://settings/', 'data:text/html,x'])(
    'refuses a tab that committed %s, and takes nothing from it',
    async (url) => {
      const h = harness()
      await h.open()
      await h.loadFirstTab(url)
      expect(h.tabs()[0]).toMatchObject({ targetId: 'first-tab', refusal: 'not-http' })
      await h.service.capture('first-tab', { scrollToLoad: false })
      expect(h.capture).not.toHaveBeenCalled()
    }
  )

  it('lists a tab in a private window with the reason, and never records or captures it', async () => {
    const h = harness({ browser: { respond } })
    await h.open()
    await h.loadFirstTab()
    const priv = {
      ...targetInfo('private-tab', 'page', 'https://a.test/'),
      browserContextId: 'other'
    }
    const privateSession = h.browser().attach(priv)
    h.browser().event('Target.targetCreated', { targetInfo: priv })
    await settle()
    finishOn(h, privateSession, 'P1')
    finishOn(h, 'session-1', 'R1')
    await settle()
    expect(bodyFetches(h)).toEqual(['Network.getResponseBody@session-1'])
    expect(h.tabs().find(({ targetId }) => targetId === 'private-tab')).toMatchObject({
      refusal: 'private'
    })
    const status = await h.service.capture('private-tab', { scrollToLoad: false })
    expect(status.state === 'open' && status.browser.capture).toMatchObject({
      state: 'refused',
      message: 'Private windows are not captured.'
    })
    expect(h.capture).not.toHaveBeenCalled()
  })

  it("records and captures no tab when the browser does not name the first tab's context", async () => {
    const h = harness({ browser: { initialTargets: [targetInfo('first-tab')], respond } })
    await h.open()
    await h.loadFirstTab()
    finishOn(h, 'session-1', 'R1')
    await settle()
    expect(bodyFetches(h)).toEqual([])
    expect(h.tabs()[0]).toMatchObject({ targetId: 'first-tab', refusal: 'private' })
    await h.service.capture('first-tab', { scrollToLoad: false })
    expect(h.capture).not.toHaveBeenCalled()
  })

  it('records and captures no tab whose own context the browser does not name', async () => {
    const h = harness({ browser: { respond } })
    await h.open()
    const unnamed = targetInfo('unnamed-tab', 'page', 'https://a.test/')
    const unnamedSession = h.browser().attach(unnamed)
    h.browser().event('Target.targetCreated', { targetInfo: unnamed })
    await settle()
    finishOn(h, unnamedSession, 'U1')
    await settle()
    expect(bodyFetches(h)).toEqual([])
    expect(h.tabs().find(({ targetId }) => targetId === 'unnamed-tab')).toMatchObject({
      refusal: 'private'
    })
    await h.service.capture('unnamed-tab', { scrollToLoad: false })
    expect(h.capture).not.toHaveBeenCalled()
  })

  it('refuses a crashed tab until it loads again', async () => {
    const h = harness()
    await h.open()
    await h.loadFirstTab()
    h.browser().event('Target.targetCrashed', {
      targetId: 'first-tab',
      status: 'crashed',
      errorCode: 1
    })
    await settle()
    expect(h.tabs()[0]).toMatchObject({ refusal: 'crashed' })
    await h.service.capture('first-tab', { scrollToLoad: false })
    expect(h.capture).not.toHaveBeenCalled()
    await h.loadFirstTab()
    expect(h.tabs()[0]).not.toHaveProperty('refusal')
  })

  it('refuses a second Capture while the first is running', async () => {
    let finish: () => void = () => {}
    const h = harness({
      capture: (input) =>
        new Promise((resolve) => {
          finish = () => resolve(artifacts(`https://a.test/${input.tabId}`))
        })
    })
    await h.open()
    await h.loadFirstTab()
    const first = h.service.capture('first-tab', { scrollToLoad: false })
    await settle()
    expect(h.service.status()).toMatchObject({ browser: { capture: { state: 'capturing' } } })
    const second = await h.service.capture('first-tab', { scrollToLoad: false })
    expect(second.state === 'open' && second.browser.capture).toMatchObject({
      state: 'capturing'
    })
    expect(h.capture).toHaveBeenCalledTimes(1)
    finish()
    await first
    expect(h.admitted).toHaveLength(1)
  })

  it('refuses a tab behind another in its window, storing nothing', async () => {
    const { TabNotInFront } = await import('@main/services/launchedBrowser/captureTab')
    const h = harness({ capture: async () => Promise.reject(new TabNotInFront()) })
    await h.open()
    await h.loadFirstTab()
    const status = await h.service.capture('first-tab', { scrollToLoad: false })
    expect(status.state === 'open' && status.browser.capture).toEqual({
      state: 'refused',
      targetId: 'first-tab',
      message: 'This tab is not visible. Bring it to the front, then capture.'
    })
    expect(h.admitted).toEqual([])
  })

  it('shows an abandoned Capture and reports it, storing nothing', async () => {
    const { CaptureAbandoned } = await import('@main/services/launchedBrowser/captureTab')
    const h = harness({ capture: async () => Promise.reject(new CaptureAbandoned()) })
    await h.open()
    await h.loadFirstTab()
    const status = await h.service.capture('first-tab', { scrollToLoad: false })
    expect(status.state === 'open' && status.browser.capture).toEqual({
      state: 'abandoned',
      targetId: 'first-tab'
    })
    expect(h.abandonedLaunched).toHaveBeenCalledWith('https://a.test/')
    expect(h.admitted).toEqual([])
  })
})

describe('the Egress checks with Captures on', () => {
  const PROXY: EgressSetting = {
    kind: 'proxy',
    proxyUrl: 'socks5://10.0.0.2:1080',
    label: 'Office'
  }
  const responseFrom = (remoteIPAddress: string) => ({
    requestId: 'r1',
    loaderId: 'l1',
    timestamp: 1,
    type: 'Document',
    response: { url: 'https://a.test/', status: 200, remoteIPAddress, remotePort: 443 }
  })

  it('closes the browser on a response from outside the proxy, as the app runs it', async () => {
    // The WebRTC check at launch finds no peer connection.
    const h = harness({
      egress: PROXY,
      browser: {
        respond: ({ method }) => {
          if (method === 'Page.createIsolatedWorld') return { result: { executionContextId: 7 } }
          if (method === 'Runtime.evaluate') {
            return { result: { result: { type: 'number', value: 0 } } }
          }
          return undefined
        }
      }
    })
    await h.open()
    h.browser().event('Network.responseReceived', responseFrom('198.51.100.1'), 'session-1')
    await vi.waitFor(() => expect(h.service.status().state).toBe('none'))
    expect(h.service.status()).toMatchObject({ notice: { code: 'EGRESS_BYPASS' } })
    expect(h.browser().exited).toBe(true)
  })
})

// #2951. Its own behaviour is in companion.test.ts; this is its place in a launch.
describe("Birdbrain's extension in the launched browser", () => {
  const WORKER = targetInfo(
    'worker',
    'service_worker',
    `chrome-extension://${COMPANION_EXTENSION_ID}/background.js`
  )

  // A browser that starts the extension's worker once it is told to load it.
  function withExtension(options: Options = {}) {
    const h = harness({
      extensionPath: '/app/extension',
      ...options,
      browser: {
        respond: ({ method, params }) => {
          if (method === 'Extensions.loadUnpacked') {
            h.browser().attach(WORKER)
            return { result: { id: COMPANION_EXTENSION_ID } }
          }
          if (method === 'Runtime.evaluate' && String(params.expression).startsWith('typeof ')) {
            return { result: { result: { value: 'object' } } }
          }
          return undefined
        }
      }
    })
    const calls = () =>
      h
        .browser()
        .commands.filter(({ method }) => method === 'Runtime.evaluate')
        .map(({ params }) => /birdbrainLaunched\.(\w+)\(/.exec(String(params.expression))?.[1])
        .filter(Boolean)
    return { ...h, calls }
  }

  it('is loaded once the browser is open, and is asked to clear the page before a Capture', async () => {
    const h = withExtension()
    await h.open()
    await h.loadFirstTab()
    const status = await h.service.capture('first-tab', { scrollToLoad: false })
    expect(status.state === 'open' && status.browser.capture).toMatchObject({ state: 'captured' })
    await settle()
    expect(h.calls()).toEqual(['pair', 'clear', 'release'])
    expect(h.capture.mock.calls[0][0].writer.warcinfo).toHaveProperty('browser-extension')
    expect(status).not.toHaveProperty('browser.extensionMissing')
    expect(h.endPairing).not.toHaveBeenCalled()
    h.session.stop()
    await vi.waitFor(() => expect(h.service.status().state).toBe('none'))
    expect(h.endPairing).toHaveBeenCalled()
  })

  it('says when the extension is missing, and captures without it', async () => {
    const h = harness({ extensionPath: null })
    await h.open()
    await h.loadFirstTab()
    expect(h.service.status()).toMatchObject({ state: 'open', browser: { extensionMissing: true } })
    const status = await h.service.capture('first-tab', { scrollToLoad: false })
    expect(status.state === 'open' && status.browser.capture).toMatchObject({ state: 'captured' })
    expect(h.capture.mock.calls[0][0].writer.warcinfo).not.toHaveProperty('browser-extension')
  })

  it('ends the pairing of a launch that failed', async () => {
    const h = harness({
      extensionPath: '/app/extension',
      browser: { spawnError: Object.assign(new Error('spawn ENOENT'), { code: 'ENOENT' }) }
    })
    await h.open().catch(() => {})
    expect(h.service.status().state).toBe('none')
    expect(h.endPairing).toHaveBeenCalled()
  })

  it('tells the extension what became of its own click', async () => {
    const h = withExtension()
    const capture = () => h.service.captureForCompanion('first-tab', { scrollToLoad: true })
    const none = {
      state: 'refused',
      targetId: 'first-tab',
      message: 'No launched browser is open.'
    }
    expect(await capture()).toEqual(none)
    await h.open()
    await h.loadFirstTab()
    expect(await capture()).toEqual({
      state: 'captured',
      targetId: 'first-tab',
      captureId: 'capture-1',
      citation: 'NK-12'
    })
    expect(h.capture).toHaveBeenCalledWith(expect.objectContaining({ scrollToLoad: true }))
  })
})

describe('why a clicked Capture stored nothing', () => {
  const progressOf = (status: LaunchedBrowserStatus) =>
    status.state === 'open' ? status.browser.capture : undefined

  it('names the exclusion pattern that refused the page, before anything is taken', async () => {
    const h = harness({ screen: () => ({ kind: 'excluded', pattern: 'a.test' }) })
    await h.open()
    await h.loadFirstTab()
    expect(progressOf(await h.service.capture('first-tab', { scrollToLoad: false }))).toEqual({
      state: 'refused',
      targetId: 'first-tab',
      message: 'Ignored by your rule a.test',
      unshown: 'rule'
    })
    expect(h.capture).not.toHaveBeenCalled()
  })

  it.each([
    [{ kind: 'operator_name_required' } as const, NO_OPERATOR_NAME],
    [{ kind: 'case_not_found' } as const, 'The Active Case no longer exists.'],
    [{ kind: 'case_archived' } as const, 'The Active Case is archived.'],
    [{ kind: 'failed', error: new Error('disk full') } as const, 'Could not be stored: disk full'],
    [{ kind: 'duplicate' } as const, '']
  ])('says why admission refused it (%o)', async (refusal, message) => {
    const h = harness({ admit: async () => ({ ok: false, refusal }) })
    await h.open()
    await h.loadFirstTab()
    expect(progressOf(await h.service.capture('first-tab', { scrollToLoad: false }))).toMatchObject(
      {
        state: 'refused',
        message
      }
    )
  })

  // The extension shows a refusal on the page, and an error's text can hold a path on this computer.
  it('marks what a failed save says as not for the page', async () => {
    const error = new Error("ENOSPC: no space left on device, open '/home/op/captures/x.mhtml'")
    const h = harness({ admit: async () => ({ ok: false, refusal: { kind: 'failed', error } }) })
    await h.open()
    await h.loadFirstTab()
    expect(progressOf(await h.service.capture('first-tab', { scrollToLoad: false }))).toEqual({
      state: 'refused',
      targetId: 'first-tab',
      message: `Could not be stored: ${error.message}`,
      unshown: 'error'
    })
  })

  it('reports an artifact that failed, and the tab that has closed', async () => {
    const h = harness({ capture: async () => Promise.reject(new Error('screenshot failed')) })
    await h.open()
    await h.loadFirstTab()
    expect(progressOf(await h.service.capture('first-tab', { scrollToLoad: false }))).toEqual({
      state: 'failed',
      targetId: 'first-tab',
      message: 'screenshot failed'
    })
    h.browser().event('Target.targetDestroyed', { targetId: 'first-tab' })
    await settle()
    expect(progressOf(await h.service.capture('first-tab', { scrollToLoad: false }))).toMatchObject(
      {
        state: 'refused',
        message: 'That tab has closed.'
      }
    )
  })

  it('logs a Transaction Record or PDF that failed while the Capture stored', async () => {
    const part = new Error('print failed')
    const h = harness({
      capture: async (input) => ({ ...artifacts(`https://a.test/${input.tabId}`), errors: [part] })
    })
    await h.open()
    await h.loadFirstTab()
    expect(progressOf(await h.service.capture('first-tab', { scrollToLoad: false }))).toMatchObject(
      {
        state: 'captured'
      }
    )
    expect(h.log.warn).toHaveBeenCalledWith(
      'launchedBrowser',
      'launchedBrowser.capture_part_failed',
      undefined,
      part
    )
  })

  it('logs no stored Capture with a failed part when admission refuses it', async () => {
    const h = harness({
      capture: async (input) => ({
        ...artifacts(`https://a.test/${input.tabId}`),
        errors: [new Error('print failed')]
      }),
      admit: async () => ({ ok: false, refusal: { kind: 'excluded', pattern: 'a.test' } })
    })
    await h.open()
    await h.loadFirstTab()
    expect(progressOf(await h.service.capture('first-tab', { scrollToLoad: false }))).toMatchObject(
      { state: 'refused' }
    )
    expect(h.log.warn).not.toHaveBeenCalledWith(
      'launchedBrowser',
      'launchedBrowser.capture_part_failed',
      undefined,
      expect.anything()
    )
  })

  it('records the frames of a tab in the tab’s recording', async () => {
    const h = harness()
    await h.open()
    h.browser().attach(targetInfo('frame', 'iframe', 'https://b.test/'), {
      parentSessionId: 'session-1'
    })
    await settle()
    await h.loadFirstTab()
    expect(h.tabs()[0]).toMatchObject({ firstRequest: true })
  })
})

describe('the capture shortcut', () => {
  function focus(visible: boolean, focused: boolean): FakeBrowserOptions['respond'] {
    return ({ method }) => {
      if (method === 'Page.createIsolatedWorld') return { result: { executionContextId: 3 } }
      if (method === 'Runtime.evaluate') {
        return { result: { result: { type: 'object', value: { visible, focused } } } }
      }
      return undefined
    }
  }

  it('registers once the browser is open, never reports it as working, and unregisters at close', async () => {
    const h = harness()
    await h.open()
    expect(h.register).toHaveBeenCalledWith(CAPTURE_SHORTCUT, expect.any(Function))
    const status = h.service.status()
    expect(status.state === 'open' && status.browser.shortcut).toEqual({
      accelerator: CAPTURE_SHORTCUT,
      state: 'unknown'
    })
    await h.service.endCaptureSession()
    expect(h.unregister).toHaveBeenCalledWith(CAPTURE_SHORTCUT)
  })

  it('says so when Electron refuses the shortcut', async () => {
    const h = harness({ registers: false })
    await h.open()
    const status = h.service.status()
    expect(status.state === 'open' && status.browser.shortcut).toMatchObject({ state: 'failed' })
  })

  it('says so when registering the shortcut throws', async () => {
    const h = harness()
    h.register.mockImplementationOnce(() => {
      throw new Error('accelerator taken')
    })
    await h.open()
    const status = h.service.status()
    expect(status.state === 'open' && status.browser.shortcut).toMatchObject({ state: 'failed' })
  })

  it('captures the one visible, focused tab, without Scroll-to-load', async () => {
    const h = harness({ browser: { respond: focus(true, true) } })
    await h.open()
    await h.loadFirstTab()
    await h.service.shortcutPressed()
    expect(h.capture).toHaveBeenCalledTimes(1)
    expect(h.capture).toHaveBeenCalledWith(expect.objectContaining({ scrollToLoad: false }))
    expect(h.emitPickTab).not.toHaveBeenCalled()
  })

  it('opens the tab picker and captures nothing when no tab qualifies', async () => {
    const h = harness({ browser: { respond: focus(true, false) } })
    await h.open()
    await h.loadFirstTab()
    await h.service.shortcutPressed()
    expect(h.capture).not.toHaveBeenCalled()
    expect(h.emitPickTab).toHaveBeenCalledTimes(1)
  })

  it('counts a tab whose focus cannot be read as not in front, and opens the tab picker', async () => {
    const h = harness({
      browser: {
        respond: ({ method }) =>
          method === 'Page.createIsolatedWorld' ? { error: { message: 'no frame' } } : undefined
      }
    })
    await h.open()
    await h.loadFirstTab()
    await expect(h.service.shortcutPressed()).resolves.toBeUndefined()
    expect(h.capture).not.toHaveBeenCalled()
    expect(h.emitPickTab).toHaveBeenCalledTimes(1)
  })
})

describe('releasing the recordings', () => {
  it('lets them go when the Operator closes the browser', async () => {
    const h = harness()
    await h.open()
    await h.loadFirstTab()
    const before = released.count
    h.browser().exit(0)
    await settle()
    expect(h.service.status()).toMatchObject({ state: 'closed' })
    expect(released.count).toBe(before + 1)
  })

  it('lets them go when the Capture Session ends', async () => {
    const h = harness()
    await h.open()
    await h.loadFirstTab()
    const before = released.count
    await h.service.endCaptureSession()
    expect(released.count).toBe(before + 1)
  })
})

// The live Selector check (#2423) as the service wires it: the Active Case of the running Capture
// Session, and the panel's status.
describe('the live Selector check', () => {
  const TEXT = 'Acme Widgets order'
  const BRAND: Selector = {
    id: 'brand',
    caseId: 'case-1',
    pattern: 'acme widgets',
    isRegex: false,
    enabled: true,
    label: 'Brand',
    createdAt: '2026-12-07T00:00:00.000Z'
  }
  const pageText: NonNullable<FakeBrowserOptions['respond']> = ({ method }) => {
    if (method === 'Page.createIsolatedWorld') return { result: { executionContextId: 5 } }
    if (method === 'Runtime.evaluate') {
      return { result: { result: { type: 'string', value: TEXT } } }
    }
    return undefined
  }
  const checking = () => {
    const matchSelectors = vi.fn(async () => ({
      ok: true as const,
      outcomes: ['match' as const],
      durationMs: 1
    }))
    const readSelectors = vi.fn(() => [BRAND])
    return {
      matchSelectors,
      readSelectors,
      deps: {
        client: { matchSelectors },
        readSelectors,
        exclusion: () => ({ kind: 'no-match' as const }),
        timings: { networkIdleMs: 0, networkIdleMaxMs: 0, loadMaxMs: 0, retryMs: 0 }
      }
    }
  }
  const selectorWorlds = (h: ReturnType<typeof harness>) =>
    h
      .browser()
      .commands.filter(
        ({ method, params }) =>
          method === 'Page.createIsolatedWorld' && params.worldName === 'birdbrain-selector-check'
      )

  it("lists a tab's matches on the panel's status, sending only the engine's listed commands", async () => {
    const check = checking()
    const h = harness({ browser: { respond: pageText }, selectorCheck: check.deps })
    await h.open()
    await h.loadFirstTab()
    const listed = [{ id: 'brand', pattern: 'acme widgets', label: 'Brand' }]
    await vi.waitFor(() => expect(h.tabs()[0]).toMatchObject({ matchesNow: listed }))
    const last = h.statuses.at(-1)
    expect(last?.state === 'open' && last.browser.tabs[0]).toMatchObject({ matchesNow: listed })
    expect(check.matchSelectors).toHaveBeenCalledWith(TEXT, [BRAND])
    expect(check.readSelectors.mock.calls).toEqual([['case-1']])
    const methods = h
      .browser()
      .methods()
      .map((method) => method.split('@')[0])
    for (const method of methods) expect(LAUNCHED_BROWSER_COMMANDS).toContain(method)
    expect(methods).not.toContain('Runtime.enable')
  })

  it('reads no page once the Capture Session has stopped, while the browser closes', async () => {
    const check = checking()
    const h = harness({
      browser: {
        respond: (command) => (command.method === 'Browser.close' ? 'silent' : pageText(command)),
        exitOnKill: false
      },
      selectorCheck: check.deps
    })
    await h.open()
    h.session.stop()
    await h.loadFirstTab()
    await settle()
    expect(h.service.status().state).toBe('closing')
    expect(selectorWorlds(h)).toEqual([])
    expect(check.readSelectors).not.toHaveBeenCalled()
    expect(check.matchSelectors).not.toHaveBeenCalled()
  })

  it('reads no page without the check, as before it existed', async () => {
    const h = harness({ browser: { respond: pageText } })
    await h.open()
    await h.loadFirstTab()
    await settle()
    expect(selectorWorlds(h)).toEqual([])
    expect(h.tabs()[0]).not.toHaveProperty('matchesNow')
  })
})

// The maintainer's ruling of 2026-11-05 on P7.
describe('on macOS', () => {
  it('refuses the launch before anything starts, and the status says why', async () => {
    const h = harness({ platform: 'darwin' })
    const none = { state: 'none', launchUnavailable: MACOS_UNAVAILABLE }
    expect(h.service.status()).toEqual(none)
    await expect(h.open()).rejects.toMatchObject({
      code: 'LAUNCHED_BROWSER_UNAVAILABLE',
      message: MACOS_UNAVAILABLE
    })
    expect(h.browser).toThrow('no browser was spawned')
    expect(h.statuses).toEqual([])
    expect(h.service.status()).toEqual(none)
  })

  it('refuses a Capture with the same reason, and the shortcut captures nothing', async () => {
    const h = harness({ platform: 'darwin' })
    await expect(h.open()).rejects.toThrow(MACOS_UNAVAILABLE)
    await expect(h.service.capture('first-tab', { scrollToLoad: false })).rejects.toMatchObject({
      code: 'LAUNCHED_CAPTURE_UNAVAILABLE',
      message: MACOS_UNAVAILABLE
    })
    await h.service.shortcutPressed()
    expect(h.capture).not.toHaveBeenCalled()
    expect(h.admitted).toEqual([])
  })
})

// Passive capture (#600) as the service wires it. No caller names a passive rule yet.
describe('passive capture', () => {
  const STORED: AdmissionOutcome = {
    ok: true,
    capture: { id: 'capture-1', exhibitNumber: 12 } as never,
    contentHash: 'h',
    screenshotStatus: 'saved'
  }
  // A page that has loaded, its document's body, and no peer connection for the Egress check at
  // launch.
  const loaded: NonNullable<FakeBrowserOptions['respond']> = ({ method, params }) => {
    if (method === 'Page.createIsolatedWorld') return { result: { executionContextId: 5 } }
    if (method === 'Network.getResponseBody') {
      return { result: { body: '<p>page</p>', base64Encoded: false } }
    }
    if (method === 'Runtime.evaluate') {
      return params.expression === 'document.readyState'
        ? { result: { result: { type: 'string', value: 'complete' } } }
        : { result: { result: { type: 'number', value: 0 } } }
    }
    return undefined
  }
  const passiveSink = () => ({
    screenPassive: vi.fn(() => null),
    admit: vi.fn<PassiveCaptureSink['admit']>(async () => STORED),
    skippedPassive: vi.fn(),
    failedPassive: vi.fn()
  })
  // The first tab's page loads, and its network goes quiet.
  const loadQuietly = async (h: ReturnType<typeof harness>): Promise<void> => {
    await h.loadFirstTab()
    h.browser().event('Network.loadingFinished', { requestId: 'D1' }, 'session-1')
  }

  it('refuses a launch that names a rule this build cannot take, before anything starts', async () => {
    const unwired = harness({ passive: 'every-page' })
    await expect(unwired.open()).rejects.toMatchObject({
      code: 'PASSIVE_CAPTURE_UNAVAILABLE',
      message: 'Passive capture is not available in this build.'
    })
    // `selector-match` waits on the live Selector check, which this one does not run.
    const unchecked = harness({ passive: 'selector-match', passiveSink: passiveSink() })
    await expect(unchecked.open()).rejects.toMatchObject({ code: 'PASSIVE_CAPTURE_UNAVAILABLE' })
    for (const h of [unwired, unchecked]) {
      expect(() => h.browser()).toThrow('no browser was spawned')
      expect(h.service.status()).toEqual({ state: 'none' })
    }
  })

  it("is off for a launch that names no rule, and takes the running session's Case under one", async () => {
    const sink = passiveSink()
    const off = harness({ passiveSink: sink })
    await off.open()
    expect(released.passive.at(-1)).toBeUndefined()
    await off.service.endCaptureSession()

    const on = harness({
      passive: 'selector-match',
      passiveSink: sink,
      selectorCheck: { client: { matchSelectors: vi.fn() } }
    })
    await on.open()
    const passive = released.passive.at(-1) as {
      rule: string
      sink: PassiveCaptureSink
      caseId: () => unknown
    }
    expect(passive.rule).toBe('selector-match')
    // The scheduler's sink hands every report on to the lifecycle's (#2497 holds route changes
    // for the panel on the way, so it is not the lifecycle's own object).
    expect(passive.sink.screenPassive('case-1', 'https://a.test/x', 'https://a.test/')).toBeNull()
    expect(sink.screenPassive).toHaveBeenCalledWith('case-1', 'https://a.test/x', 'https://a.test/')
    const request = { route: 'launched-passive' } as Parameters<PassiveCaptureSink['admit']>[0]
    await expect(passive.sink.admit(request)).resolves.toBe(STORED)
    expect(sink.admit).toHaveBeenCalledWith(request)
    passive.sink.failedPassive('https://a.test/', 'gone')
    expect(sink.failedPassive).toHaveBeenCalledWith('https://a.test/', 'gone')
    passive.sink.skippedPassive('https://a.test/', PASSIVE_SKIP_REASONS.noMatch)
    expect(sink.skippedPassive).toHaveBeenCalledWith(
      'https://a.test/',
      PASSIVE_SKIP_REASONS.noMatch
    )
    // A skip that is not a route change is no route change.
    expect(on.service.status()).not.toHaveProperty('browser.routeChange')
    expect(passive.caseId()).toBe('case-1')
    on.session.stop()
    expect(passive.caseId()).toBeNull()
  })

  it('names the rule the launch named in the status, and none for a launch that named none', async () => {
    const off = harness({ passiveSink: passiveSink() })
    await off.open()
    expect(off.service.status()).not.toHaveProperty('browser.passive')
    await off.service.endCaptureSession()

    const on = harness({ passive: 'every-page', passiveSink: passiveSink() })
    await on.open()
    expect(on.service.status()).toMatchObject({ state: 'open', browser: { passive: 'every-page' } })
    // The Capture Session runs on once the browser closes, and a launch that joins it reads the
    // rule here.
    on.browser().exit(0)
    await settle()
    expect(on.service.status()).toMatchObject({
      state: 'closed',
      browser: { passive: 'every-page' }
    })
    await on.service.endCaptureSession()
  })

  // Ruling 4 of 2026-12-13: a launch that joins takes the rule the session's earlier launch named,
  // as it takes the connection.
  it('refuses a launch that joins with another rule, either way, and starts nothing', async () => {
    const selectorCheck = { client: { matchSelectors: vi.fn() } }
    const ruled = harness({ passive: 'every-page', passiveSink: passiveSink(), selectorCheck })
    await ruled.open()
    ruled.browser().exit(0)
    await settle()
    const emitted = ruled.statuses.length
    await expect(ruled.service.launch(CHROME, { connection: 'pipe' })).rejects.toMatchObject({
      code: 'PASSIVE_RULE_MISMATCH',
      message:
        'This Capture Session captures pages as they load without a click, so a browser that ' +
        'joins it must do the same. Stop the Capture Session to change what it captures ' +
        'without a click.'
    })
    await expect(
      ruled.service.launch(CHROME, { connection: 'pipe', passive: 'selector-match' })
    ).rejects.toMatchObject({ code: 'PASSIVE_RULE_MISMATCH' })
    expect(ruled.statuses).toHaveLength(emitted)
    expect(ruled.service.status().state).toBe('closed')
    const joined = await ruled.service.launch(CHROME, { connection: 'pipe', passive: 'every-page' })
    expect(joined).toMatchObject({ state: 'open', browser: { passive: 'every-page' } })
    await ruled.service.endCaptureSession()

    const none = harness({ passiveSink: passiveSink(), selectorCheck })
    await none.open()
    none.browser().exit(0)
    await settle()
    await expect(
      none.service.launch(CHROME, { connection: 'pipe', passive: 'selector-match' })
    ).rejects.toMatchObject({
      code: 'PASSIVE_RULE_MISMATCH',
      message:
        'This Capture Session captures nothing without a click, so a browser that joins it ' +
        'must do the same. Stop the Capture Session to change what it captures without a click.'
    })
    expect(none.service.status().state).toBe('closed')
    await none.service.endCaptureSession()
  })

  it('keeps the rule in the status after a failed launch, and clears it when the session ends', async () => {
    const options: Options = { passive: 'every-page', passiveSink: passiveSink() }
    const h = harness(options)
    await h.open()
    h.browser().exit(0)
    await settle()
    options.browser = { spawnError: Object.assign(new Error('gone'), { code: 'ENOENT' }) }
    await expect(
      h.service.launch(CHROME, { connection: 'pipe', passive: 'every-page' })
    ).rejects.toMatchObject({ code: 'BROWSER_SPAWN_FAILED' })
    expect(h.service.status()).toEqual({
      state: 'none',
      sessionConnection: 'pipe',
      sessionPassive: 'every-page'
    })

    h.session.stop()
    expect(h.service.status()).toEqual({ state: 'none' })

    // A new Capture Session takes whichever rule its first launch names, none included.
    options.browser = undefined
    h.session.activateCase('case-1')
    const off = await h.service.launch(CHROME, { connection: 'pipe' })
    expect(off).toMatchObject({ state: 'open' })
    expect(off).not.toHaveProperty('browser.passive')
    await h.service.endCaptureSession()
  })

  // Ruling 2 of 2026-12-13: one line for the Capture Session, which a burst updates and the
  // session's end clears. The pop-out reads it from the status, as it gets no capture activity.
  it('holds the route changes it reports for the panel until the Capture Session stops', async () => {
    const sink = passiveSink()
    const h = harness({ passive: 'every-page', passiveSink: sink, browser: { respond: loaded } })
    await h.open()
    await h.loadFirstTab()
    const routeChange = (url: string): void =>
      h.browser().event('Page.navigatedWithinDocument', { frameId: 'first-tab', url }, 'session-1')
    routeChange('https://a.test/#one')
    await settle()
    expect(h.service.status()).toMatchObject({
      state: 'open',
      browser: { routeChange: { url: 'https://a.test/#one', earlier: 0 } }
    })
    routeChange('https://a.test/#two')
    routeChange('https://a.test/#three')
    await settle()
    expect(h.statuses.at(-1)).toMatchObject({
      state: 'open',
      browser: { routeChange: { url: 'https://a.test/#three', earlier: 2 } }
    })
    // The capture activity feed still gets each one.
    for (const url of ['https://a.test/#one', 'https://a.test/#two', 'https://a.test/#three']) {
      expect(sink.skippedPassive).toHaveBeenCalledWith(url, PASSIVE_SKIP_REASONS.sameDocument)
    }

    // A browser that joins the same Capture Session shows the same line.
    h.browser().exit(0)
    await settle()
    const joined = await h.service.launch(CHROME, { connection: 'pipe', passive: 'every-page' })
    expect(joined).toMatchObject({
      browser: { routeChange: { url: 'https://a.test/#three', earlier: 2 } }
    })

    await h.service.endCaptureSession()
    expect(h.service.status()).toEqual({ state: 'none' })
    h.session.activateCase('case-1')
    const fresh = await h.service.launch(CHROME, { connection: 'pipe', passive: 'every-page' })
    expect(fresh).toMatchObject({ state: 'open' })
    expect(fresh).not.toHaveProperty('browser.routeChange')
    await h.service.endCaptureSession()
  })

  // Ruling 2 of 2026-12-13 clears the line when the Capture Session stops, not when the browser
  // closes.
  it("keeps the route change in a closed browser's status until the Capture Session stops", async () => {
    const h = harness({
      passive: 'every-page',
      passiveSink: passiveSink(),
      browser: { respond: loaded }
    })
    await h.open()
    await h.loadFirstTab()
    for (const url of ['https://a.test/#one', 'https://a.test/#two']) {
      h.browser().event('Page.navigatedWithinDocument', { frameId: 'first-tab', url }, 'session-1')
    }
    await settle()
    h.browser().exit(0)
    await settle()
    expect(h.statuses.at(-1)).toMatchObject({
      state: 'closed',
      browser: { routeChange: { url: 'https://a.test/#two', earlier: 1 } }
    })
    h.session.stop()
    expect(h.statuses.at(-1)).toEqual({ state: 'none' })
  })

  // Closing the browser lifts the pin, so opening another Case moves the running Capture Session
  // there; no surface then shows an address from the earlier Case.
  it('drops the route change once the Capture Session moves to another Case', async () => {
    const h = harness({
      passive: 'every-page',
      passiveSink: passiveSink(),
      browser: { respond: loaded }
    })
    await h.open()
    await h.loadFirstTab()
    h.browser().event(
      'Page.navigatedWithinDocument',
      { frameId: 'first-tab', url: 'https://a.test/#one' },
      'session-1'
    )
    await settle()
    h.browser().exit(0)
    await settle()
    h.session.activateCase('case-1')
    expect(h.statuses.at(-1)).toMatchObject({
      state: 'closed',
      browser: { routeChange: { url: 'https://a.test/#one', earlier: 0 } }
    })

    h.session.activateCase('case-2')
    expect(h.session.snapshot()).toMatchObject({ sessionActive: true, activeCaseId: 'case-2' })
    expect(h.statuses.at(-1)).toMatchObject({ state: 'closed' })
    expect(h.statuses.at(-1)).not.toHaveProperty('browser.routeChange')
    const joined = await h.service.launch(CHROME, { connection: 'pipe', passive: 'every-page' })
    expect(joined).toMatchObject({ state: 'open', browser: { caseId: 'case-2' } })
    expect(joined).not.toHaveProperty('browser.routeChange')
    await h.service.endCaptureSession()
  })

  it('takes a loaded page by the rule, and a session stopped after its cut closes the browser once it is admitted', async () => {
    let finish: () => void = () => {}
    const sink = passiveSink()
    const h = harness({
      passive: 'every-page',
      passiveSink: sink,
      browser: { respond: loaded },
      capture: (input) => {
        input.atCut?.(input.recording.pageUrl())
        return new Promise((resolve) => {
          finish = () =>
            resolve({
              ...artifacts(`https://a.test/${input.tabId}`),
              transactionRecord: Buffer.from('warc.gz')
            })
        })
      }
    })
    await h.open()
    await loadQuietly(h)
    // The network has to stay quiet for the passive wait before the page is taken.
    await vi.waitFor(() => expect(h.capture).toHaveBeenCalledTimes(1), { timeout: 5_000 })
    expect(h.capture.mock.calls[0][0]).toMatchObject({
      tabId: 'first-tab',
      scrollToLoad: false,
      passive: true
    })
    let closedBeforeAdmission: boolean | undefined
    sink.admit.mockImplementationOnce(async () => {
      closedBeforeAdmission = h.browser().methods().includes('Browser.close')
      return STORED
    })
    h.session.stop()
    await settle()
    expect(h.service.status().state).toBe('closing')
    expect(h.browser().methods()).not.toContain('Browser.close')
    finish()
    await vi.waitFor(() => expect(h.service.status().state).toBe('none'))
    expect(closedBeforeAdmission).toBe(false)
    expect(h.browser().exited).toBe(true)
    expect(sink.admit).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        route: 'launched-passive',
        passiveRule: 'every-page',
        caseId: 'case-1',
        url: 'https://a.test/first-tab',
        browser: expect.objectContaining({ connection: 'pipe' })
      })
    )
    expect(h.admitted).toEqual([])
  })

  it('admits nothing of a page whose cut came after the session stopped, and then closes the browser', async () => {
    let cut: () => void = () => {}
    const sink = passiveSink()
    const h = harness({
      passive: 'every-page',
      passiveSink: sink,
      browser: { respond: loaded },
      capture: (input) =>
        new Promise((resolve, reject) => {
          cut = () => {
            try {
              input.atCut?.(input.recording.pageUrl())
              resolve({
                ...artifacts('https://a.test/'),
                transactionRecord: Buffer.from('warc.gz')
              })
            } catch (error) {
              reject(error)
            }
          }
        })
    })
    await h.open()
    await loadQuietly(h)
    await vi.waitFor(() => expect(h.capture).toHaveBeenCalledTimes(1), { timeout: 5_000 })
    h.session.stop()
    await settle()
    expect(h.service.status().state).toBe('closing')
    expect(h.browser().methods()).not.toContain('Browser.close')
    cut()
    await vi.waitFor(() => expect(h.service.status().state).toBe('none'))
    expect(h.browser().exited).toBe(true)
    expect(sink.admit).not.toHaveBeenCalled()
    expect(sink.skippedPassive).toHaveBeenCalledExactlyOnceWith(
      'https://a.test/',
      PASSIVE_SKIP_REASONS.sessionEnded
    )
  })

  it('closes the browser without waiting for a passive Capture when the Egress fails', async () => {
    const sink = passiveSink()
    const h = harness({
      egress: { kind: 'proxy', proxyUrl: 'socks5://10.0.0.2:1080', label: 'Office' },
      passive: 'every-page',
      passiveSink: sink,
      browser: { respond: loaded },
      capture: () => new Promise(() => {})
    })
    await h.open()
    await loadQuietly(h)
    await vi.waitFor(() => expect(h.capture).toHaveBeenCalledTimes(1), { timeout: 5_000 })
    h.browser().event(
      'Network.responseReceived',
      {
        requestId: 'r1',
        loaderId: 'l1',
        timestamp: 1,
        type: 'Document',
        response: {
          url: 'https://a.test/',
          status: 200,
          remoteIPAddress: '198.51.100.1',
          remotePort: 443
        }
      },
      'session-1'
    )
    await vi.waitFor(() => expect(h.service.status().state).toBe('none'))
    expect(h.service.status()).toMatchObject({ notice: { code: 'EGRESS_BYPASS' } })
    expect(h.browser().exited).toBe(true)
    expect(sink.admit).not.toHaveBeenCalled()
  })
})

// ADR-0034, amended 2026-12-01: the `warcinfo` statement and the signed entry name the
// connection actually used. The pipe's sentence is byte-identical to the one every launched
// Capture has carried, so earlier known answers hold.
describe('the connection each launched Capture states', () => {
  const PIPE_SENTENCE =
    'Birdbrain launched this browser and recorded it over the Chrome DevTools Protocol on ' +
    '--remote-debugging-pipe.'
  const PORT_SENTENCE =
    'Birdbrain launched this browser and recorded it over the Chrome DevTools Protocol on ' +
    '--remote-debugging-port, a port on the loopback address that other programs on this ' +
    'computer could also connect to.'

  const HTTP_CACHE_SENTENCE =
    "The browser's HTTP cache was disabled with Network.setCacheDisabled on every recorded target " +
    'for the whole Capture Session. A service worker can still answer from its own storage.'

  it.each([
    ['pipe', PIPE_SENTENCE],
    ['port', PORT_SENTENCE]
  ] as const)(
    'over the %s, states it in warcinfo and on the admitted entry',
    async (connection, sentence) => {
      const h = harness({ connection })
      await h.open()
      await h.loadFirstTab()
      await h.service.capture('first-tab', { scrollToLoad: false })
      const [input] = h.capture.mock.calls[0]
      expect(input.writer.warcinfo?.transport).toBe(sentence)
      expect(input.writer.warcinfo?.['http-cache']).toBe(HTTP_CACHE_SENTENCE)
      expect(h.admitted[0].browser.connection).toBe(connection)
      await h.service.endCaptureSession()
    }
  )
})

describe('the Capture Session holds its connection', () => {
  it('sets the connection at the first launch and shows it in the status', async () => {
    const h = harness({ connection: 'port' })
    await h.open()
    const status = h.service.status()
    expect(status.state === 'open' && status.browser.connection).toBe('port')
    await h.service.endCaptureSession()
  })

  it('lets a launch join with the same connection, and refuses another one', async () => {
    const h = harness({ connection: 'port' })
    await h.open()
    h.browser().exit(0)
    await settle()
    expect(h.service.status()).toMatchObject({ state: 'closed', browser: { connection: 'port' } })

    await expect(h.service.launch(CHROME, { connection: 'pipe' })).rejects.toMatchObject({
      code: 'BROWSER_CONNECTION_MISMATCH',
      message:
        'This Capture Session uses port mode, so a browser that joins it must use port mode ' +
        'too. Stop the Capture Session to change the connection.'
    })
    await expect(h.service.launch(CHROME)).rejects.toMatchObject({
      code: 'BROWSER_CONNECTION_MISMATCH'
    })

    const joined = await h.service.launch(CHROME, { connection: 'port' })
    expect(joined).toMatchObject({ state: 'open', browser: { connection: 'port' } })
    await h.service.endCaptureSession()
  })

  it('keeps the connection in the status after a failed launch, and clears it when the session ends', async () => {
    const options: Options = { connection: 'port' }
    const h = harness(options)
    await h.open()
    h.browser().exit(0)
    await settle()
    // The next browser cannot start; the Capture Session runs on in port mode.
    options.browser = { spawnError: Object.assign(new Error('gone'), { code: 'ENOENT' }) }
    await expect(h.service.launch(CHROME, { connection: 'port' })).rejects.toMatchObject({
      code: 'BROWSER_SPAWN_FAILED'
    })
    expect(h.service.status()).toEqual({ state: 'none', sessionConnection: 'port' })

    h.session.stop()
    expect(h.service.status()).toEqual({ state: 'none' })

    // A new Capture Session takes whichever connection its first launch asks for.
    options.browser = undefined
    h.session.activateCase('case-1')
    const piped = await h.service.launch(CHROME, { connection: 'pipe' })
    expect(piped).toMatchObject({ state: 'open', browser: { connection: 'pipe' } })
    await h.service.endCaptureSession()
  })
})
