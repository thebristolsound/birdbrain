import { afterEach, describe, expect, it, vi } from 'vitest'
import type { CdpClient, CdpSession } from '@main/services/launchedBrowser/cdpClient'
import {
  createLaunchedCompanion,
  type LaunchedCompanion
} from '@main/services/launchedBrowser/companion'
import { COMPANION_EXTENSION_ID } from '@shared/constants'

// Loading, pairing and calling Birdbrain's extension in a launched browser (#2951), on a fake
// connection whose worker answers each call by its name.

const PAIRING = {
  pairingId: 'pairing-1',
  secret: 'S3CRET',
  pairedAt: '2026-12-31T00:00:00.000Z',
  launched: true as const
}
const TIMINGS = { workerMs: 60, pollMs: 1, callMs: 50 }

type Answer = (expression: string) => unknown
const DONE = { result: {} }
const THREW = { result: {}, exceptionDetails: { text: 'Uncaught S3CRET' } }

function fakeWorker(sessionId: string, answers: Partial<Record<string, Answer>> = {}) {
  const expressions: string[] = []
  const session = {
    sessionId,
    send: async (_method: string, { expression }: { expression: string }) => {
      expressions.push(expression)
      if (expression.startsWith('typeof ')) {
        return answers.ready?.(expression) ?? { result: { value: 'object' } }
      }
      const name = /^globalThis\.birdbrainLaunched\.(\w+)\(/.exec(expression)?.[1] ?? ''
      return answers[name]?.(expression) ?? DONE
    }
  } as unknown as CdpSession
  return { session, expressions, calls: () => expressions.filter((e) => !e.startsWith('typeof ')) }
}

function setUp({
  extensionPath = '/app/extension' as string | null,
  id = COMPANION_EXTENSION_ID,
  worker = fakeWorker('worker-1') as ReturnType<typeof fakeWorker> | null,
  load = undefined as (() => unknown) | undefined
} = {}) {
  const sent: Array<[string, object]> = []
  let detached: ((params: { sessionId: string }) => void) | undefined
  const end = vi.fn()
  const onChange = vi.fn()
  const warn = vi.fn((_source: string, _code: string, _data?: unknown, error?: unknown) =>
    String(error)
  )
  const companion: LaunchedCompanion = createLaunchedCompanion({
    extensionPath,
    pairing: { pairing: PAIRING, end },
    onChange,
    log: { warn },
    timings: TIMINGS
  })
  const client = {
    send: async (method: string, params: object) => {
      sent.push([method, params])
      if (method !== 'Extensions.loadUnpacked') return {}
      load?.()
      if (worker) companion.onWorker(worker.session)
      return { id }
    },
    on: (_event: string, handler: (params: { sessionId: string }) => void) => {
      detached = handler
      return () => {}
    }
  } as unknown as CdpClient
  return {
    companion,
    client,
    sent,
    worker,
    end,
    onChange,
    warn,
    detach: (sessionId: string) => detached?.({ sessionId })
  }
}

afterEach(() => {
  vi.restoreAllMocks()
})

describe('the extension in a launched browser', () => {
  it('loads from its folder and is paired by a call into its worker, once that has started', async () => {
    let polls = 0
    const worker = fakeWorker('worker-1', {
      ready: () => ({ result: { value: (polls += 1) < 3 ? 'undefined' : 'object' } })
    })
    const h = setUp({ worker })
    await h.companion.start(h.client)
    expect(h.sent).toEqual([['Extensions.loadUnpacked', { path: '/app/extension' }]])
    expect(polls).toBe(3)
    expect(worker.calls()).toEqual([
      `globalThis.birdbrainLaunched.pair(${JSON.stringify(PAIRING)})`
    ])
    expect(h.companion.loaded()).toBe(true)
    expect(h.companion.missing()).toBe(false)
    expect(h.onChange).not.toHaveBeenCalled()
    expect(h.warn).not.toHaveBeenCalled()
  })

  it.each([
    { why: 'this install has no extension', options: { extensionPath: null }, uninstalled: null },
    {
      why: 'the browser refuses to load it',
      options: {
        load: () => {
          throw new Error('Method not available')
        }
      },
      uninstalled: null
    },
    {
      why: 'the folder holds another extension',
      options: { id: 'other', worker: null },
      uninstalled: 'other'
    },
    {
      why: 'its worker never starts',
      options: { worker: null },
      uninstalled: COMPANION_EXTENSION_ID
    },
    {
      why: 'an older copy has nothing to call',
      options: { worker: fakeWorker('w', { ready: () => ({ result: { value: 'undefined' } }) }) },
      uninstalled: COMPANION_EXTENSION_ID
    },
    {
      why: 'it cannot be paired',
      options: { worker: fakeWorker('w', { pair: () => THREW }) },
      uninstalled: COMPANION_EXTENSION_ID
    }
  ])('is missing, and is taken out again, when $why', async ({ options, uninstalled }) => {
    const h = setUp(options)
    await h.companion.start(h.client)
    expect(h.companion.missing()).toBe(true)
    // One that was in the browser at all could have drawn on a page.
    expect(h.companion.loaded()).toBe(uninstalled !== null)
    expect(h.onChange).toHaveBeenCalledTimes(1)
    expect(h.sent.filter(([method]) => method === 'Extensions.uninstall')).toEqual(
      uninstalled ? [['Extensions.uninstall', { id: uninstalled }]] : []
    )
    expect(h.warn.mock.calls[0]?.slice(0, 2)).toEqual([
      'launchedBrowser',
      'launchedBrowser.extension_failed'
    ])
    // Neither the secret nor what the worker threw, which can quote it.
    expect(h.warn.mock.results.map(({ value }) => String(value)).join()).not.toContain('S3CRET')
    // A Capture then asks it nothing.
    await h.companion.clearPage('TAB')
    expect(h.worker?.calls().some((call) => call.includes('clear')) ?? false).toBe(false)
  })

  it('counts as loaded when the profile held a copy already and this install has none', async () => {
    const h = setUp({ extensionPath: null })
    const { session } = fakeWorker('from-the-profile')
    h.companion.onWorker(session)
    await h.companion.start(h.client)
    expect(h.companion.loaded()).toBe(true)
    // It goes by the Operator's hand like any other: no Capture then waits for it.
    h.detach('from-the-profile')
    await expect(h.companion.clearPage('TAB')).resolves.toBeUndefined()
  })

  it('has a Capture that starts early wait until it is paired, then clears that page', async () => {
    let paired: (value: unknown) => void = () => {}
    const worker = fakeWorker('worker-1', {
      pair: () => new Promise((resolve) => (paired = resolve))
    })
    const h = setUp({ worker })
    void h.companion.start(h.client)
    const cleared = vi.fn()
    const clearing = h.companion.clearPage('TAB').then(cleared)
    await vi.waitFor(() => expect(worker.calls()).toHaveLength(1))
    expect(cleared).not.toHaveBeenCalled()
    paired(DONE)
    await clearing
    expect(worker.calls()[1]).toBe('globalThis.birdbrainLaunched.clear("TAB")')
    h.companion.releasePage('TAB')
    expect(worker.calls()[2]).toBe('globalThis.birdbrainLaunched.release("TAB")')
  })

  it('refuses the Capture when the worker says that it could not clear the page', async () => {
    const h = setUp({ worker: fakeWorker('worker-1', { clear: () => THREW }) })
    await h.companion.start(h.client)
    await expect(h.companion.clearPage('TAB')).rejects.toMatchObject({
      code: 'COMPANION_NOT_CLEAR'
    })
  })

  it('refuses the Capture when a worker that is there does not answer', async () => {
    const worker = fakeWorker('worker-1', {
      clear: () => Promise.reject(new Error('not answered within 50 ms'))
    })
    const h = setUp({ worker })
    await h.companion.start(h.client)
    await expect(h.companion.clearPage('TAB')).rejects.toMatchObject({
      code: 'COMPANION_NO_ANSWER'
    })
  })

  it('goes on without a worker the Operator took out, and pairs one that starts again', async () => {
    const h = setUp({
      worker: fakeWorker('worker-1', {
        clear: () => {
          h.detach('worker-1')
          return Promise.reject(new Error('its target detached'))
        }
      })
    })
    await h.companion.start(h.client)
    await expect(h.companion.clearPage('TAB')).resolves.toBeUndefined()
    // Its record still says that the extension was there.
    expect(h.companion.loaded()).toBe(true)

    const again = fakeWorker('worker-2')
    h.companion.onWorker(again.session)
    await vi.waitFor(() => expect(again.calls()).toHaveLength(1))
    await h.companion.clearPage('TAB')
    expect(again.calls().at(-1)).toContain('clear("TAB")')
  })

  it('ends the pairing at dispose, and says nothing after it', async () => {
    const h = setUp({ worker: null })
    const starting = h.companion.start(h.client)
    h.companion.dispose()
    await starting
    expect(h.end).toHaveBeenCalledTimes(1)
    expect(h.onChange).not.toHaveBeenCalled()
  })
})
