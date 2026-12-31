// The extension's half of pairing (#2379) against the app's real one, with fetch carrying the
// messages between them.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { CAPTURE_SERVER_BASE_URL } from '@shared/constants'
import { PAIRING_ANSWER_MS, PAIRING_ROUTES, randomNonce } from '@shared/companionPairing'
import type { PairingState } from '@shared/ipc'
import type { LaunchedPairing } from '@shared/launchedCompanion'
import type { AppSide } from '../helpers/companionPairing'

// Named here and not imported: tests of the extension typecheck against the DOM, and code of the
// main process does not (tsconfig.test.web.json).
interface PairingService extends AppSide {
  state(): PairingState
  showCode(): PairingState
  remove(id: string): PairingState
  authenticate(token: string | undefined): boolean
  authenticateLaunched(token: string | undefined): boolean
  openLaunched(): { pairing: LaunchedPairing; end: () => void }
}
const { createPairingService } = await vi.importActual<{
  createPairingService: () => PairingService
}>('@main/services/companionPairing')

let app: PairingService
let stored: Record<string, unknown>
let requests: { path: string; body: string }[]
// Changes what the app answered before the extension reads it, or stands in for the app.
let tamper: (path: string, answer: object | null) => object | null

let extension: typeof import('@extension/utils/pairing')

async function answerFor(path: string, body: never): Promise<object | null> {
  if (path === PAIRING_ROUTES.start) return app.start(body)
  if (path === PAIRING_ROUTES.finish) return app.finish(body)
  return app.openSession(body)
}

beforeEach(async () => {
  app = createPairingService()
  stored = {}
  requests = []
  tamper = (_path, answer) => answer
  vi.stubGlobal('chrome', {
    storage: {
      local: {
        get: async (key: string) => (key in stored ? { [key]: stored[key] } : {}),
        set: async (items: Record<string, unknown>) => void Object.assign(stored, items)
      }
    }
  })
  vi.stubGlobal('navigator', {
    userAgentData: {
      brands: [{ brand: 'Not_A Brand' }, { brand: 'Chromium' }, { brand: 'Google Chrome' }]
    }
  })
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string, init: RequestInit) => {
      const path = url.replace(CAPTURE_SERVER_BASE_URL, '')
      const body = init.body as string
      requests.push({ path, body })
      const answer = tamper(path, await answerFor(path, JSON.parse(body) as never))
      return answer ? Response.json(answer) : Response.json({ error: 'refused' }, { status: 403 })
    })
  )
  // A fresh module for each test, as a restarted service worker has.
  vi.resetModules()
  extension = await import('@extension/utils/pairing')
})

afterEach(() => {
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

const shownCode = (): string => app.showCode().code?.digits ?? ''

describe('pairWithApp', () => {
  it('pairs with the code on show, and never sends the code or the secret', async () => {
    const code = shownCode()
    expect(await extension.pairWithApp(code)).toBe('paired')

    const pairing = await extension.readPairing()
    expect(app.state().pairings).toMatchObject([{ id: pairing?.pairingId, browser: 'Chrome' }])
    expect(app.authenticate((await extension.sessionToken()) ?? undefined)).toBe(true)
    const sent = JSON.stringify(requests)
    expect(sent).not.toContain(code)
    expect(sent).not.toContain(pairing?.secret)
  })

  it('stores nothing for a wrong code', async () => {
    const code = shownCode()
    expect(await extension.pairWithApp(code === '00000000' ? '00000001' : '00000000')).toBe(
      'refused'
    )
    expect(stored).toEqual({})
  })

  it('is refused at once when no code is on show', async () => {
    expect(await extension.pairWithApp('12345678')).toBe('refused')
    expect(requests.map(({ path }) => path)).toEqual([PAIRING_ROUTES.start])
  })

  it('stores nothing when whoever answers cannot prove the code', async () => {
    tamper = (path, answer) =>
      path === PAIRING_ROUTES.finish ? { pairingId: 'squatter', proof: randomNonce() } : answer
    expect(await extension.pairWithApp(shownCode())).toBe('failed')
    expect(stored).toEqual({})
  })

  it('is refused by the app when the keys were swapped on the way', async () => {
    const other = createPairingService()
    other.showCode()
    const swapped = await other.start(JSON.parse(await startBody()) as never)
    tamper = (path, answer) =>
      path === PAIRING_ROUTES.start ? { ...answer, publicKey: swapped?.publicKey } : answer
    expect(await extension.pairWithApp(shownCode())).toBe('refused')
    expect(stored).toEqual({})
  })

  it('says when nothing answers, and when an answer makes no sense', async () => {
    vi.mocked(fetch).mockRejectedValueOnce(new TypeError('Failed to fetch'))
    expect(await extension.pairWithApp('12345678')).toBe('unreachable')
    vi.mocked(fetch).mockResolvedValueOnce(Response.json({}))
    expect(await extension.pairWithApp('12345678')).toBe('failed')
    vi.mocked(fetch).mockResolvedValueOnce(Response.json({}, { status: 500 }))
    expect(await extension.pairWithApp('12345678')).toBe('failed')
  })

  // The bound on how long a program in the app's place has to find the code from the proof.
  it('stops waiting for each answer after ten seconds', async () => {
    const timeout = vi.spyOn(AbortSignal, 'timeout')
    await extension.pairWithApp(shownCode())
    expect(PAIRING_ANSWER_MS).toBe(10_000)
    expect(timeout.mock.calls).toEqual([[PAIRING_ANSWER_MS], [PAIRING_ANSWER_MS]])
    const signals = vi.mocked(fetch).mock.calls.map(([, init]) => init?.signal)
    expect(signals).toEqual(timeout.mock.results.map(({ value }) => value))
  })

  async function startBody(): Promise<string> {
    await extension.pairWithApp('12345678')
    const { body } = requests[0]
    requests = []
    return body
  }
})

describe('sessionToken', () => {
  const sessions = () => requests.filter(({ path }) => path === PAIRING_ROUTES.session).length

  beforeEach(async () => {
    await extension.pairWithApp(shownCode())
    requests = []
  })

  it('is null, and asks nothing, in a browser that is not paired', async () => {
    for (const damaged of [undefined, null, {}, { pairingId: 'one', secret: '', pairedAt: 'x' }]) {
      stored = { birdbrainPairing: damaged }
      expect(await extension.sessionToken()).toBeNull()
    }
    expect(requests).toEqual([])
  })

  it('opens one session for requests made together, and keeps it', async () => {
    const [first, second] = await Promise.all([extension.sessionToken(), extension.sessionToken()])
    expect(second).toBe(first)
    expect(await extension.sessionToken()).toBe(first)
    expect(sessions()).toBe(1)
  })

  it('opens another when the app turned the token down', async () => {
    const first = await extension.sessionToken()
    const second = await extension.sessionToken(first ?? undefined)
    expect(second).not.toBe(first)
    expect(app.authenticate(second ?? undefined)).toBe(true)
  })

  it('opens another after the browser was paired again', async () => {
    const first = await extension.sessionToken()
    await extension.pairWithApp(shownCode())
    expect(await extension.sessionToken()).not.toBe(first)
  })

  // #2951. A Persona's profile still holds the pairing of its last launch when the app stores this
  // launch's, and a session can be opening under the old one at that moment.
  it('opens one under the pairing the app stored, and waits for none opening under the last', async () => {
    const last = app.openLaunched()
    await extension.storePairing(last.pairing)
    last.end()
    let answered: () => void = () => {}
    const held = new Promise<void>((resolve) => (answered = resolve))
    const send = vi.mocked(fetch).getMockImplementation()!
    vi.mocked(fetch).mockImplementationOnce(async (...request) => {
      await held
      return send(...request)
    })
    const stale = extension.sessionToken()
    await vi.waitFor(() => expect(fetch).toHaveBeenCalled())

    const { pairing } = app.openLaunched()
    await extension.storePairing(pairing)
    const token = await extension.sessionToken()
    expect(app.authenticateLaunched(token ?? undefined)).toBe(true)
    answered()
    expect(await stale).toBeNull()
    expect(app.authenticateLaunched((await extension.sessionToken()) ?? undefined)).toBe(true)
    expect(await extension.readPairing()).toEqual(pairing)
  })

  it('is null once the app has removed the pairing, which stays stored', async () => {
    app.remove(app.state().pairings[0].id)
    expect(await extension.sessionToken()).toBeNull()
    expect(await extension.readPairing()).not.toBeNull()
  })

  it('is null when whoever answers cannot prove the secret', async () => {
    tamper = () => ({ nonce: randomNonce(), proof: randomNonce() })
    expect(await extension.sessionToken()).toBeNull()
  })

  it('names its version, and rejects when the app speaks another', async () => {
    vi.mocked(fetch).mockResolvedValueOnce(Response.json({ protocol: 2 }, { status: 409 }))
    await expect(extension.sessionToken()).rejects.toBeInstanceOf(extension.ProtocolMismatchError)
    expect(await extension.sessionToken()).not.toBeNull()
    expect(JSON.parse(requests[0].body)).toMatchObject({ protocol: 1 })
  })

  it('rejects when nothing answers, and works again when the app does', async () => {
    vi.mocked(fetch).mockRejectedValueOnce(new TypeError('Failed to fetch'))
    await expect(extension.sessionToken()).rejects.toThrow('Failed to fetch')
    expect(await extension.sessionToken()).not.toBeNull()
  })
})
