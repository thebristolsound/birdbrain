import { afterEach, describe, expect, it, vi } from 'vitest'
vi.mock('@renderer/lib/notify', () => ({ notify: { error: vi.fn(), warn: vi.fn() } }))

import { MutationObserver, onlineManager } from '@tanstack/react-query'
import { failureMessage, queryClient } from '@renderer/lib/queryClient'
import { notify } from '@renderer/lib/notify'
import { ContactStoppedError } from '@renderer/lib/vpnWarning'
import { fakeBridge } from '../fakeBridge'

describe('failureMessage', () => {
  it('takes the words a caller gives in place of its action', () => {
    expect(
      failureMessage({
        options: { meta: { action: 'queue recapture', failure: 'May be queued.' } }
      })
    ).toBe('May be queued.')
  })

  it('uses the action from mutation meta', () => {
    expect(failureMessage({ options: { meta: { action: 'save note' } } })).toBe(
      "Couldn't save note."
    )
  })

  it('falls back to a generic message when meta is absent', () => {
    expect(failureMessage({ options: {} })).toBe('Something went wrong. Please try again.')
  })
})

// A paused call never settles, so each check races it against a short timer.
function settledOrPaused<T>(promise: Promise<T>): Promise<T | 'paused'> {
  return Promise.race([
    promise,
    new Promise<'paused'>((resolve) => setTimeout(() => resolve('paused'), 200))
  ])
}

describe('shared client while the network is down (#1665)', () => {
  afterEach(() => {
    onlineManager.setOnline(true)
    queryClient.clear()
  })

  it('still runs a query', async () => {
    onlineManager.setOnline(false)
    const queryFn = vi.fn(async () => 'local row')

    const result = await settledOrPaused(
      queryClient.fetchQuery({ queryKey: ['offline-read'], queryFn })
    )

    expect(result).toBe('local row')
    expect(queryFn).toHaveBeenCalledTimes(1)
  })

  it('still commits a mutation', async () => {
    onlineManager.setOnline(false)
    const mutationFn = vi.fn(async (title: string) => ({ title }))
    const observer = new MutationObserver(queryClient, { mutationFn })

    const result = await settledOrPaused(observer.mutate('Offline title'))

    expect(result).toEqual({ title: 'Offline title' })
    expect(mutationFn).toHaveBeenCalledTimes(1)
  })
})

// A contact the Operator stopped at the VPN warning sent nothing, so nothing failed.
describe('a contact stopped at the VPN warning', () => {
  afterEach(() => {
    queryClient.clear()
    vi.mocked(notify.error).mockClear()
  })

  it('does not toast a stopped mutation, and still toasts a failed one', async () => {
    const stopped = new MutationObserver(queryClient, {
      mutationFn: async () => {
        throw new ContactStoppedError()
      }
    })
    await stopped.mutate().catch(() => undefined)
    expect(notify.error).not.toHaveBeenCalled()

    const failed = new MutationObserver(queryClient, {
      mutationFn: async () => {
        throw new Error('disk full')
      }
    })
    await failed.mutate().catch(() => undefined)
    expect(notify.error).toHaveBeenCalledOnce()
  })

  it('does not log a stopped query as failed, and still logs a failed one', async () => {
    const log = vi.fn(async () => undefined)
    fakeBridge({ diagnostics: { log } })

    await queryClient
      .fetchQuery({
        queryKey: ['wayback', 'stopped'],
        queryFn: async () => {
          throw new ContactStoppedError()
        }
      })
      .catch(() => undefined)
    expect(log).not.toHaveBeenCalled()

    await queryClient
      .fetchQuery({
        queryKey: ['wayback', 'failed'],
        queryFn: async () => {
          throw new Error('offline')
        }
      })
      .catch(() => undefined)
    expect(log).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ code: 'query.failed' }))
  })
})

// A screen that shows its own failure, as the annotation editor's banner does (#2535).
describe('a mutation whose screen says when it fails', () => {
  afterEach(() => {
    queryClient.clear()
    vi.mocked(notify.error).mockClear()
  })

  it('does not toast when its meta says so, and toasts otherwise', async () => {
    const fail = async () => {
      throw new Error('disk full')
    }
    const quiet = new MutationObserver(queryClient, {
      mutationFn: fail,
      meta: { action: 'save annotations', toast: false }
    })
    await quiet.mutate().catch(() => undefined)
    expect(notify.error).not.toHaveBeenCalled()

    const loud = new MutationObserver(queryClient, {
      mutationFn: fail,
      meta: { action: 'save annotations' }
    })
    await loud.mutate().catch(() => undefined)
    expect(notify.error).toHaveBeenCalledWith("Couldn't save annotations.", expect.anything())
  })
})
