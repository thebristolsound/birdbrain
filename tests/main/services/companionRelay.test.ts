// The app's end of the relay (#2379), with the test playing the Companion.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { CdpClient } from '@main/services/launchedBrowser/cdpClient'
import type { CdpMethod } from '@main/services/launchedBrowser/commands'
import { createPairingService, type PairingService } from '@main/services/companionPairing'
import { createCompanionRelay, type CompanionRelay } from '@main/services/companionRelay'
import { logger } from '@main/services/logger'
import {
  RELAY_COMMANDS_MS,
  RELAY_WAIT_MS,
  type RelayOutcome,
  type RelayTurn
} from '@shared/companionRelay'
import { randomNonce } from '@shared/companionPairing'
import { pairCompanion, type PairedCompanion } from '../../helpers/companionPairing'
import { askRelay, openRelay, stepRelay } from '../../helpers/companionRelay'
import { NEVER_SENT } from '../../helpers/launchedBrowserSuite'

const HISTORY = {
  currentIndex: 1,
  entries: [
    { url: 'https://example.test/', title: 'Before' },
    { url: 'https://example.test/crew', title: 'Crew list' }
  ]
}

let pairing: PairingService
let companion: PairedCompanion
let relay: CompanionRelay
let logged: () => unknown[]

beforeEach(async () => {
  pairing = createPairingService()
  companion = (await pairCompanion(pairing, pairing.showCode().code!.digits))!
  relay = createCompanionRelay({ pairing })
  const info = vi.spyOn(logger, 'info').mockReturnValue('')
  const warn = vi.spyOn(logger, 'warn').mockReturnValue('')
  logged = () => [...info.mock.calls, ...warn.mock.calls]
})

afterEach(() => {
  vi.useRealTimers()
  vi.restoreAllMocks()
})

async function opened(app = relay): Promise<{ relayId: string; commands: unknown[] }> {
  const answer = await openRelay(app, companion)
  if (!answer || !('commands' in answer)) throw new Error('The app opened no session')
  return answer
}

describe('a relay session', () => {
  it('asks for the navigation history and answers with the current entry', async () => {
    const { relayId, commands } = await opened()
    expect(commands).toEqual([{ id: 1, method: 'Page.getNavigationHistory', params: {} }])

    const answer = await stepRelay(relay, companion, 1, relayId, [{ id: 1, result: HISTORY }])
    expect(answer).toEqual({ outcome: { url: 'https://example.test/crew', title: 'Crew list' } })
    expect(logged().map((call) => (call as unknown[])[1])).toEqual(['companionRelay.finished'])
    expect(JSON.stringify(logged())).not.toContain('example.test')
    expect(await stepRelay(relay, companion, 2, relayId, [])).toBeNull()
  })

  it.each([
    [{ id: 1, error: 'Not allowed' }, 'Page.getNavigationHistory failed: Not allowed'],
    [{ id: 1, error: '' }, 'Page.getNavigationHistory failed: '],
    [{ id: 1 }, 'Page.getNavigationHistory failed: the Companion sent no result'],
    [{ id: 1, result: { currentIndex: 0, entries: [] } }, 'The tab named no current page'],
    [
      { id: 1, result: { currentIndex: 0, entries: [{ title: '' }] } },
      'The tab named no current page'
    ],
    [
      { id: 1, result: { currentIndex: 0, entries: [{ url: '' }] } },
      'The tab named no current page'
    ]
  ])('answers with what went wrong when the browser gives %j', async (result, error) => {
    const { relayId } = await opened()
    expect(await stepRelay(relay, companion, 1, relayId, [result])).toEqual({ outcome: { error } })
    expect(logged()).toEqual([
      ['companionRelay', 'companionRelay.failed', undefined, expect.any(Error)]
    ])
  })

  it('sends commands made together in one turn, and hands events to the task', async () => {
    const urls: string[] = []
    const task = async (client: CdpClient): Promise<RelayOutcome> => {
      client.on('Page.frameNavigated', ({ frame }) => urls.push(frame.url))
      await Promise.all([
        client.send('Page.getFrameTree', {}),
        client.send('Page.getNavigationHistory', {})
      ])
      return { url: urls[0], title: 'both answered' }
    }
    const app = createCompanionRelay({ pairing, task })
    const { relayId, commands } = await opened(app)
    expect(commands).toHaveLength(2)
    const events = [{ method: 'Page.frameNavigated', params: { frame: { url: 'about:blank' } } }]
    const results = [
      { id: 1, result: {} },
      { id: 2, result: HISTORY }
    ]
    expect(await stepRelay(app, companion, 1, relayId, results, events)).toEqual({
      outcome: { url: 'about:blank', title: 'both answered' }
    })
  })
})

// The engine cannot send what the Companion would have to refuse.
describe('what the engine can send', () => {
  /** Runs one session whose task tries the command after making an isolated world, number 7. */
  async function tried(method: string, params: object): Promise<unknown> {
    const task = async (client: CdpClient): Promise<RelayOutcome> => {
      await client.send('Page.createIsolatedWorld', { frameId: 'main' })
      await client.send(method as CdpMethod, params as never)
      return { url: 'sent', title: 'sent' }
    }
    const app = createCompanionRelay({ pairing, task })
    const { relayId } = await opened(app)
    const world = { id: 1, result: { executionContextId: 7 } }
    return stepRelay(app, companion, 1, relayId, [world])
  }

  it('is a listed script in the isolated world this session made', async () => {
    const params = { expression: 'devicePixelRatio', contextId: 7, returnByValue: true }
    expect(await tried('Runtime.evaluate', params)).toEqual({
      commands: [{ id: 2, method: 'Runtime.evaluate', params }]
    })
  })

  it.each([
    ...NEVER_SENT.map((method): [string, object] => [method, {}]),
    ['Page.navigate', { url: 'https://example.test' }],
    ['Input.dispatchKeyEvent', {}],
    ['toString', {}],
    ['Runtime.evaluate', { expression: 'document.cookie', contextId: 7 }],
    ['Runtime.evaluate', { contextId: 7 }],
    ['Runtime.evaluate', { expression: 'devicePixelRatio' }],
    ['Runtime.evaluate', { expression: 'devicePixelRatio', contextId: 1 }],
    ['Runtime.evaluate', { expression: 'devicePixelRatio', contextId: 7, uniqueContextId: 'x' }],
    ['Page.createIsolatedWorld', { frameId: 'main', grantUniveralAccess: true }]
  ])('is not %s with %j', async (method, params) => {
    expect(await tried(method, params)).toEqual({
      outcome: { error: expect.stringContaining(method) }
    })
  })
})

describe('what the app refuses', () => {
  const signedOpen = (nonce: string, change: object = {}) =>
    askRelay(
      relay,
      companion.secret,
      { kind: 'open', id: nonce, seq: 0 },
      { protocol: 1, pairingId: companion.pairingId, nonce, ...change }
    )

  it('refuses to open for a browser that is not paired', async () => {
    expect(await signedOpen(randomNonce(), { pairingId: 'none' })).toBeNull()
    pairing.remove(companion.pairingId)
    expect(await openRelay(relay, companion)).toBeNull()
  })

  it.each(['', 'null', '{}', 'not json'])('refuses the message %j', async (text) => {
    for (const kind of ['open', 'step', 'close'] as const) {
      expect(await relay[kind](text, 'AA==')).toBeNull()
    }
  })

  it('refuses a message with no proof, another secret, or a proof of another turn', async () => {
    const other = { ...companion, secret: btoa('\x02'.repeat(32)) }
    expect(await openRelay(relay, other)).toBeNull()

    const { relayId } = await opened()
    const message = { relayId, results: [{ id: 1, result: HISTORY }], events: [] }
    expect(await relay.step(JSON.stringify(message), '')).toBeNull()
    expect(await stepRelay(relay, other, 1, relayId, message.results)).toBeNull()
    expect(await stepRelay(relay, companion, 2, relayId, message.results)).toBeNull()
    const close: RelayTurn = { kind: 'close', id: relayId, seq: 1 }
    expect(await askRelay(relay, companion.secret, close, message)).toBeNull()
    // None of those ended the session or used up its turn.
    expect(await stepRelay(relay, companion, 1, relayId, message.results)).toHaveProperty('outcome')
  })

  it('takes one of two copies of a step sent together', async () => {
    const { relayId } = await opened()
    const step = () => stepRelay(relay, companion, 1, relayId, [{ id: 1, result: HISTORY }])
    const answers = await Promise.all([step(), step()])
    expect(answers.filter((answer) => answer !== null)).toHaveLength(1)
  })

  it('takes one of two copies of an opening', async () => {
    const nonce = randomNonce()
    expect(await signedOpen(nonce)).toHaveProperty('commands')
    expect(await signedOpen(nonce)).toBeNull()
  })

  it('refuses the next step once the pairing is removed', async () => {
    const { relayId } = await opened()
    pairing.remove(companion.pairingId)
    expect(await stepRelay(relay, companion, 1, relayId, [{ id: 1, result: HISTORY }])).toBeNull()
  })
})

describe('a session that does not finish', () => {
  it('ends when the Companion closes it, and logs the reason once', async () => {
    const { relayId } = await opened()
    const turn: RelayTurn = { kind: 'close', id: relayId, seq: 1 }
    const closing = { relayId, reason: 'canceled_by_user' }
    expect(await askRelay(relay, companion.secret, turn, closing)).toEqual({})
    expect(logged()).toEqual([
      ['companionRelay', 'companionRelay.closed_by_companion', { errorCode: 'CANCELED_BY_USER' }]
    ])
    expect(await stepRelay(relay, companion, 2, relayId, [])).toBeNull()
  })

  it('still takes a result the browser needed its whole time for', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    const { relayId } = await opened()
    vi.advanceTimersByTime(RELAY_COMMANDS_MS + 1_000)
    expect(
      await stepRelay(relay, companion, 1, relayId, [{ id: 1, result: HISTORY }])
    ).toHaveProperty('outcome.title', 'Crew list')
  })

  it('is given up when the next step does not come in time', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    const task = () => new Promise<RelayOutcome>(() => {})
    const app = createCompanionRelay({
      pairing,
      task: async (client) => {
        await client.send('Page.getFrameTree', {}, { timeoutMs: RELAY_WAIT_MS * 2 })
        return task()
      }
    })
    const { relayId } = await opened(app)
    vi.advanceTimersByTime(RELAY_WAIT_MS - 1)
    expect(logged()).toEqual([])
    vi.advanceTimersByTime(1)
    expect(logged()).toEqual([['companionRelay', 'companionRelay.timed_out']])
    expect(await stepRelay(app, companion, 1, relayId, [])).toBeNull()
  })
})
