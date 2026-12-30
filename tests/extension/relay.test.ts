// The Companion's end of the relay (#2379) against the app's real one, or against an app that
// holds the pairing and asks for what it must not. `chrome.debugger` is a stand-in here; the
// real-browser suite runs the same sessions in Chrome (tests/main/services/companionRelay).
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { CAPTURE_SERVER_BASE_URL } from '@shared/constants'
import { PAIRING_ROUTES } from '@shared/companionPairing'
import {
  RELAY_COMMANDS_MS,
  RELAY_OPTIONAL_MS,
  RELAY_PROOF_HEADER,
  RELAY_ROUTES,
  type RelayCommand,
  type RelayTurn
} from '@shared/companionRelay'
import { pairCompanion, type AppSide } from '../helpers/companionPairing'
import { scriptedApp, type AppRelay } from '../helpers/companionRelay'

// Named here and not imported, for the reason pairing.test.ts gives.
interface PairingService extends AppSide {
  showCode(): { code: { digits: string } | null }
  remove(id: string): unknown
  authenticate(token: string | undefined): boolean
}
const { createPairingService } = await vi.importActual<{
  createPairingService: () => PairingService
}>('@main/services/companionPairing')
const { createCompanionRelay } = await vi.importActual<{
  createCompanionRelay: (options: { pairing: PairingService }) => AppRelay
}>('@main/services/companionRelay')

const TAB = 41
const HISTORY = { currentIndex: 0, entries: [{ url: 'https://example.test/', title: 'Example' }] }
const navigationHistory: RelayCommand = { id: 1, method: 'Page.getNavigationHistory', params: {} }

type DetachListener = (source: { tabId?: number }, reason: string) => void
type EventListener = (source: { tabId?: number }, method: string, params?: object) => void

let pairing: PairingService
let relay: AppRelay
let secret: string
let answers: Record<string, (params: Record<string, unknown>) => unknown>
let detachListeners: Set<DetachListener>
let eventListeners: Set<EventListener>
let chromeDebugger: Record<'attach' | 'detach' | 'sendCommand', ReturnType<typeof vi.fn>>
// Changes an answer on its way to the Companion, or stands in for it.
let tamper: (kind: RelayTurn['kind'], res: Response) => Response | Promise<Response>
let runRelay: typeof import('@extension/relay').runRelay
let relayFrontTab: typeof import('@extension/relay').relayFrontTab

const signedJson = (answer: { text: string; proof: string } | null): Response =>
  answer
    ? new Response(answer.text, { headers: { [RELAY_PROOF_HEADER]: answer.proof } })
    : Response.json({ error: 'Relay refused' }, { status: 403 })

const cdpError = (message: string): Error => new Error(JSON.stringify({ code: -32000, message }))
const detach = (reason: string, tabId = TAB): void =>
  detachListeners.forEach((listener) => listener({ tabId }, reason))

beforeEach(async () => {
  pairing = createPairingService()
  relay = createCompanionRelay({ pairing })
  const companion = await pairCompanion(pairing, pairing.showCode().code!.digits)
  secret = companion!.secret
  const stored: Record<string, unknown> = {
    birdbrainPairing: { ...companion, pairedAt: '2026-12-28T00:00:00.000Z' }
  }
  tamper = (_kind, res) => res
  answers = { 'Page.getNavigationHistory': () => HISTORY }
  detachListeners = new Set()
  eventListeners = new Set()
  chromeDebugger = {
    attach: vi.fn(async () => {}),
    detach: vi.fn(async () => {}),
    sendCommand: vi.fn(async (_target, method: string, params) => answers[method](params))
  }
  const listeners = <T>(set: Set<T>) => ({
    addListener: (listener: T) => set.add(listener),
    removeListener: (listener: T) => set.delete(listener)
  })
  vi.stubGlobal('chrome', {
    storage: {
      local: { get: async (key: string) => (key in stored ? { [key]: stored[key] } : {}) }
    },
    windows: {
      getLastFocused: vi.fn(async () => ({
        tabs: [
          { id: 40, active: false },
          { id: TAB, active: true }
        ]
      }))
    },
    debugger: {
      ...chromeDebugger,
      onDetach: listeners(detachListeners),
      onEvent: listeners(eventListeners)
    }
  })
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string, init: RequestInit) => {
      const path = url.replace(CAPTURE_SERVER_BASE_URL, '')
      const body = init.body as string
      if (path === PAIRING_ROUTES.session) {
        const answer = await pairing.openSession(JSON.parse(body) as never)
        return answer ? Response.json(answer) : Response.json({}, { status: 403 })
      }
      const headers = new Headers(init.headers)
      if (!pairing.authenticate(headers.get('X-Birdbrain-Token') ?? undefined)) {
        return Response.json({}, { status: 401 })
      }
      const kind = (Object.keys(RELAY_ROUTES) as RelayTurn['kind'][]).find(
        (name) => RELAY_ROUTES[name] === path
      )!
      return tamper(
        kind,
        signedJson(await relay[kind](body, headers.get(RELAY_PROOF_HEADER) ?? ''))
      )
    })
  )
  vi.spyOn(console, 'warn').mockImplementation(() => {})
  vi.resetModules()
  ;({ runRelay, relayFrontTab } = await import('@extension/relay'))
})

afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

const script = (...turns: RelayCommand[][]) => {
  const app = scriptedApp(() => secret, turns)
  relay = app
  return app
}
const closings = (app: ReturnType<typeof scriptedApp>): unknown[] =>
  app.received.filter(({ kind }) => kind === 'close').map(({ body }) => body.reason)

describe('a relay session', () => {
  it('attaches, reads the address and title of the tab in front, and detaches', async () => {
    expect(await relayFrontTab()).toEqual({
      ended: 'finished',
      url: 'https://example.test/',
      title: 'Example',
      sent: ['Page.getNavigationHistory']
    })
    expect(chromeDebugger.attach.mock.calls).toEqual([[{ tabId: TAB }, '1.3']])
    expect(chromeDebugger.detach.mock.calls).toEqual([[{ tabId: TAB }]])
    expect(chrome.windows.getLastFocused).toHaveBeenCalledWith({
      populate: true,
      windowTypes: ['normal']
    })
    expect(detachListeners.size + eventListeners.size).toBe(0)
  })

  it('returns a failed command as the browser worded it, and its own tab’s events', async () => {
    const app = script([navigationHistory])
    answers['Page.getNavigationHistory'] = () => {
      for (const tabId of [TAB, 7]) {
        eventListeners.forEach((listener) => listener({ tabId }, 'Page.example', { tabId }))
      }
      throw cdpError('Internal error')
    }
    expect((await runRelay(TAB)).ended).toBe('finished')
    expect(app.received[1].body).toEqual({
      relayId: 'scripted',
      results: [{ id: 1, error: 'Internal error' }],
      events: [{ method: 'Page.example', params: { tabId: TAB } }]
    })
  })

  it('says so when no tab is in front', async () => {
    vi.mocked(chrome.windows.getLastFocused).mockResolvedValue({ tabs: [] } as never)
    expect(await relayFrontTab()).toMatchObject({ ended: 'attach_refused' })
    expect(fetch).not.toHaveBeenCalled()
  })
})

// D3: the list holds whatever answers on the port, even an app that holds the pairing.
describe('a command that is not on the list', () => {
  const world: RelayCommand = {
    id: 1,
    method: 'Page.createIsolatedWorld',
    params: { frameId: 'main' }
  }
  const evaluate = (params: Record<string, unknown>): RelayCommand => ({
    id: 2,
    method: 'Runtime.evaluate',
    params
  })

  it.each<[string, RelayCommand]>([
    ['Network.getCookies', { id: 2, method: 'Network.getCookies', params: {} }],
    ['Page.navigate', { id: 2, method: 'Page.navigate', params: { url: 'about:blank' } }],
    ['another script', evaluate({ expression: 'document.cookie', contextId: 7 })],
    ['a script in the page’s world', evaluate({ expression: 'devicePixelRatio' })],
    ['a script in another world', evaluate({ expression: 'devicePixelRatio', contextId: 1 })],
    [
      'an extra parameter',
      evaluate({ expression: 'devicePixelRatio', contextId: 7, includeCommandLineAPI: true })
    ]
  ])('is refused and ends the session: %s', async (_what, command) => {
    const app = script([world, command, navigationHistory])
    answers['Page.createIsolatedWorld'] = () => ({ executionContextId: 7 })
    const report = await runRelay(TAB)
    expect(report).toMatchObject({
      ended: 'command_refused',
      detail: expect.stringContaining(command.method),
      sent: ['Page.createIsolatedWorld']
    })
    expect(chromeDebugger.sendCommand).toHaveBeenCalledOnce()
    expect(chromeDebugger.detach).toHaveBeenCalledOnce()
    expect(closings(app)).toEqual(['command_refused'])
    expect(vi.mocked(console.warn).mock.calls[0][0]).toContain(command.method)
  })

  it('is told apart from the listed script in the world this session made', async () => {
    const params = { expression: 'devicePixelRatio', contextId: 7, returnByValue: true }
    script([world], [evaluate(params)])
    answers['Page.createIsolatedWorld'] = () => ({ executionContextId: 7 })
    answers['Runtime.evaluate'] = () => ({ result: { type: 'number', value: 1 } })
    expect((await runRelay(TAB)).sent).toEqual(['Page.createIsolatedWorld', 'Runtime.evaluate'])
  })
})

describe('an app that is not the paired one', () => {
  it.each<[string, (res: Response) => Response | Promise<Response>, string]>([
    ['no proof', async (res) => new Response(await res.text()), 'app_unproven'],
    [
      'a wrong proof',
      async (res) => new Response(await res.text(), { headers: { [RELAY_PROOF_HEADER]: 'AAAA' } }),
      'app_unproven'
    ],
    [
      'a changed answer',
      async (res) => new Response(`${await res.text()} `, { headers: res.headers }),
      'app_unproven'
    ],
    ['a refusal', () => Response.json({}, { status: 403 }), 'app_refused'],
    ['another version', () => Response.json({ protocol: 2 }, { status: 409 }), 'protocol_mismatch'],
    ['nothing', () => Promise.reject(new TypeError('Failed to fetch')), 'app_unreachable']
  ])('gets no attach when it answers the opening with %s', async (_what, change, ended) => {
    tamper = (_kind, res) => change(res)
    expect(await runRelay(TAB)).toMatchObject({ ended, sent: [] })
    expect(chromeDebugger.attach).not.toHaveBeenCalled()
  })

  it('ends the session and detaches when a later answer has no proof', async () => {
    tamper = async (kind, res) => (kind === 'step' ? new Response(await res.text()) : res)
    expect((await runRelay(TAB)).ended).toBe('app_unproven')
    expect(chromeDebugger.detach).toHaveBeenCalledOnce()
  })
})

describe('a browser the app does not serve', () => {
  it('opens nothing when it is not paired', async () => {
    chrome.storage.local.get = (async () => ({})) as never
    expect((await runRelay(TAB)).ended).toBe('not_paired')
    expect(fetch).not.toHaveBeenCalled()
  })

  it('opens nothing once its pairing is removed', async () => {
    expect((await runRelay(TAB)).ended).toBe('finished')
    pairing.remove(
      (
        (await chrome.storage.local.get('birdbrainPairing')) as never as {
          birdbrainPairing: { pairingId: string }
        }
      ).birdbrainPairing.pairingId
    )
    chromeDebugger.attach.mockClear()
    expect((await runRelay(TAB)).ended).toBe('not_paired')
    expect(chromeDebugger.attach).not.toHaveBeenCalled()
  })

  it('attaches to nothing when the app speaks another version', async () => {
    vi.mocked(fetch).mockResolvedValue(Response.json({ protocol: 2 }, { status: 409 }))
    expect((await runRelay(TAB)).ended).toBe('protocol_mismatch')
    expect(chromeDebugger.attach).not.toHaveBeenCalled()
  })
})

describe('a tab that goes away', () => {
  it('ends the session when Chrome refuses the attach, and detaches nothing', async () => {
    const app = script([navigationHistory])
    chromeDebugger.attach.mockRejectedValue(new Error('Cannot access a chrome:// URL'))
    expect(await runRelay(TAB)).toEqual({
      ended: 'attach_refused',
      detail: 'Cannot access a chrome:// URL',
      sent: []
    })
    expect(chromeDebugger.detach).not.toHaveBeenCalled()
    expect(closings(app)).toEqual(['attach_refused'])
  })

  // A7: Chrome reports no detach, and answers the next command from the new page.
  it.each(['Inspected target navigated or closed', 'Not attached to an active page'])(
    'ends the session on %s',
    async (message) => {
      const app = script([navigationHistory, navigationHistory])
      answers['Page.getNavigationHistory'] = () => {
        throw cdpError(message)
      }
      expect(await runRelay(TAB)).toMatchObject({ ended: 'navigated', detail: message })
      expect(chromeDebugger.sendCommand).toHaveBeenCalledOnce()
      expect(chromeDebugger.detach).toHaveBeenCalledOnce()
      expect(closings(app)).toEqual(['navigated'])
    }
  )

  // A3: Cancel and the bar's close button both give this reason.
  it.each(['canceled_by_user', 'target_closed'])('ends the session on %s', async (reason) => {
    const app = script([navigationHistory])
    answers['Page.getNavigationHistory'] = () => {
      // Chrome fails the command first and gives the reason after it.
      setTimeout(() => detach(reason), 5)
      throw new Error('Detached while handling command.')
    }
    expect((await runRelay(TAB)).ended).toBe(reason)
    expect(chromeDebugger.detach).not.toHaveBeenCalled()
    expect(closings(app)).toEqual([reason])
  })

  it('ends it too when that happens while the app is answering, but not for another tab', async () => {
    script([navigationHistory], [navigationHistory])
    tamper = (kind, res) => {
      if (kind === 'step') detach('canceled_by_user', 7)
      return res
    }
    expect((await runRelay(TAB)).ended).toBe('finished')
    script([navigationHistory], [navigationHistory])
    tamper = (kind, res) => {
      if (kind === 'step') detach('canceled_by_user')
      return res
    }
    chromeDebugger.sendCommand.mockClear()
    expect((await runRelay(TAB)).ended).toBe('canceled_by_user')
    expect(chromeDebugger.sendCommand).toHaveBeenCalledOnce()
  })

  // The session goes on, so the Capture keeps everything but that artifact (#2380).
  it.each([
    ['screenshot', 'Page.captureScreenshot'],
    ['PDF', 'Page.printToPDF']
  ])(
    'answers a %s that is late with an error, and runs the rest of the turn',
    async (_, method) => {
      const app = script([{ id: 2, method, params: {} }, navigationHistory])
      answers[method] = () => new Promise(() => {})
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
      const session = runRelay(TAB)
      await vi.waitFor(() => expect(chromeDebugger.sendCommand).toHaveBeenCalledOnce())
      vi.advanceTimersByTime(RELAY_OPTIONAL_MS)
      expect((await session).ended).toBe('finished')
      expect(app.received[1].body.results).toEqual([
        { id: 2, error: `The browser took over ${RELAY_OPTIONAL_MS} ms for ${method}` },
        { id: 1, result: HISTORY }
      ])
    }
  )

  it('gives up on a tab that does not answer, and sends it nothing more', async () => {
    const app = script([navigationHistory, navigationHistory])
    let answerLate = (): void => {}
    answers['Page.getNavigationHistory'] = () =>
      new Promise((resolve) => (answerLate = () => resolve(HISTORY)))
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    const session = runRelay(TAB)
    await vi.waitFor(() => expect(chromeDebugger.sendCommand).toHaveBeenCalledOnce())
    vi.advanceTimersByTime(RELAY_COMMANDS_MS)
    expect((await session).ended).toBe('browser_timeout')
    expect(chromeDebugger.detach).toHaveBeenCalledOnce()
    expect(closings(app)).toEqual(['browser_timeout'])
    answerLate()
    await new Promise((resolve) => setImmediate(resolve))
    expect(chromeDebugger.sendCommand).toHaveBeenCalledOnce()
  })
})
