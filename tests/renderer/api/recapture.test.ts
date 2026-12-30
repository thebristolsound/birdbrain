import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { createElement, type ReactNode } from 'react'
import { act, renderHook } from '@testing-library/react'
import { QueryClient, QueryClientProvider, QueryObserver } from '@tanstack/react-query'
import type {
  BackgroundJobState,
  BackgroundJobView,
  EnqueueResult,
  RecaptureCapturesPayload,
  RecaptureEnqueuePayload
} from '@shared/ipc'
import { fakeBridge, quietVpnWarning } from '../fakeBridge'
import {
  enqueueEventRecapture,
  followWaitingJobs,
  recaptureQueueQueryOptions,
  testCaptureHttp,
  testCapturePipeline,
  useCancelBackgroundJobs,
  useRecaptureMutations,
  useRetryBackgroundJobs,
  waitingJobsQueryOptions
} from '@renderer/lib/api/recapture'
import { queryKeys } from '@renderer/lib/api/keys'
import { notify } from '@renderer/lib/notify'
import { ContactStoppedError, settleVpnWarning, useVpnWarningStore } from '@renderer/lib/vpnWarning'

describe('recaptureQueueQueryOptions', () => {
  it('reads the queue under the shared key without a poll interval', async () => {
    const queueStatus = vi.fn(async () => ({ pending: 0, inFlight: 0 }))
    fakeBridge({ recapture: { queueStatus } })

    expect(recaptureQueueQueryOptions.queryKey).toEqual(queryKeys.recaptureQueue)
    // The popover owns the interval — polling a closed popover is what the
    // enabled/refetchInterval pair at the call site exists to prevent.
    expect(recaptureQueueQueryOptions).not.toHaveProperty('refetchInterval')
    await expect(recaptureQueueQueryOptions.queryFn?.({} as never)).resolves.toEqual({
      pending: 0,
      inFlight: 0
    })
  })
})

describe('pipeline self-tests', () => {
  it('returns the pipeline test result', async () => {
    const testPipeline = vi.fn(async () => ({ success: true, durationMs: 12 }))
    fakeBridge({ testPipeline })

    await expect(testCapturePipeline()).resolves.toEqual({ success: true, durationMs: 12 })
  })

  it('returns a failed http test with its error intact', async () => {
    const testHttp = vi.fn(async () => ({ success: false, durationMs: 0, error: 'ECONNREFUSED' }))
    fakeBridge({ testHttp })

    await expect(testCaptureHttp()).resolves.toEqual({
      success: false,
      durationMs: 0,
      error: 'ECONNREFUSED'
    })
  })
})

// Every enqueue contacts a site, so each passes the VPN warning first (ADR-0032).
describe('the VPN warning before a recapture', () => {
  const accepted = { accepted: 1, rejected: [] }

  function wrapper({ children }: { children: ReactNode }) {
    const client = new QueryClient({ defaultOptions: { mutations: { retry: false } } })
    return createElement(QueryClientProvider, { client }, children)
  }

  it("queues an event's recapture once the warning lets it through", async () => {
    const checkVpnWarning = vi.fn(async () => ({ caseId: 'case-a', warn: false, canMute: false }))
    const enqueueCaptures = vi.fn(async () => accepted)
    fakeBridge({ recapture: { enqueueCaptures }, egress: { checkVpnWarning } })

    await expect(enqueueEventRecapture('case-a', 'cap-1')).resolves.toEqual(accepted)
    expect(checkVpnWarning).toHaveBeenCalledWith({ caseId: 'case-a' }, 'site')
    expect(enqueueCaptures).toHaveBeenCalledWith({ caseId: 'case-a', captureIds: ['cap-1'] })
  })

  it('queues nothing when the Operator stops at the warning', async () => {
    useVpnWarningStore.setState({ open: false, request: null, settle: null })
    const checkVpnWarning = vi.fn(async () => ({ caseId: 'case-a', warn: true, canMute: true }))
    const enqueue = vi.fn(async () => accepted)
    fakeBridge({ recapture: { enqueue }, egress: { checkVpnWarning } })
    const { result } = renderHook(() => useRecaptureMutations('case-a'), { wrapper })

    let outcome: unknown
    await act(async () => {
      const pending = result.current.enqueue
        .mutateAsync({ urls: ['https://example.com'] })
        .catch((err: unknown) => err)
      await vi.waitFor(() => expect(useVpnWarningStore.getState().open).toBe(true))
      settleVpnWarning('set-up-proxy')
      outcome = await pending
    })
    expect(outcome).toBeInstanceOf(ContactStoppedError)
    expect(enqueue).not.toHaveBeenCalled()
  })
})

// One Persona id covers every job of the call; a call made without one sends no such key, so
// main queues it with none (#1499).
describe('the Persona on a queued call', () => {
  const accepted: EnqueueResult = { batchId: 'b', accepted: 1, jobIds: ['j'], rejected: [] }

  function wrapper({ children }: { children: ReactNode }) {
    const client = new QueryClient({ defaultOptions: { mutations: { retry: false } } })
    return createElement(QueryClientProvider, { client }, children)
  }

  it('passes the Persona id on a pasted address, and no key without one', async () => {
    const enqueue = vi
      .fn<(payload: RecaptureEnqueuePayload) => Promise<EnqueueResult>>()
      .mockResolvedValue(accepted)
    fakeBridge({ recapture: { enqueue }, egress: quietVpnWarning() })
    const { result } = renderHook(() => useRecaptureMutations('case-a'), { wrapper })

    await act(async () => {
      await result.current.enqueue.mutateAsync({ urls: ['https://a.test'], personaId: 'p-1' })
      await result.current.enqueue.mutateAsync({ urls: ['https://b.test'] })
    })
    expect(enqueue.mock.calls[0]).toEqual([
      { urls: ['https://a.test'], caseId: 'case-a', personaId: 'p-1' }
    ])
    expect(enqueue.mock.calls[1][0]).not.toHaveProperty('personaId')
  })

  it('passes the Persona id with the Capture ids, and no key without one', async () => {
    const enqueueCaptures = vi
      .fn<(payload: RecaptureCapturesPayload) => Promise<EnqueueResult>>()
      .mockResolvedValue(accepted)
    fakeBridge({ recapture: { enqueueCaptures }, egress: quietVpnWarning() })
    const { result } = renderHook(() => useRecaptureMutations('case-a'), { wrapper })

    await act(async () => {
      await result.current.enqueueCaptures.mutateAsync({
        captureIds: ['cap-1', 'cap-2'],
        personaId: 'p-1'
      })
      await result.current.enqueueCaptures.mutateAsync({ captureIds: ['cap-3'] })
    })
    expect(enqueueCaptures.mock.calls).toEqual([
      [{ caseId: 'case-a', captureIds: ['cap-1', 'cap-2'], personaId: 'p-1' }],
      [{ caseId: 'case-a', captureIds: ['cap-3'] }]
    ])
    expect(enqueueCaptures.mock.calls[1][0]).not.toHaveProperty('personaId')
  })
})

describe('cancel and retry of background jobs', () => {
  function withClient() {
    const client = new QueryClient({ defaultOptions: { mutations: { retry: false } } })
    const invalidate = vi.spyOn(client, 'invalidateQueries')
    const wrapper = ({ children }: { children: ReactNode }) =>
      createElement(QueryClientProvider, { client }, children)
    return { wrapper, invalidate }
  }

  it('cancels without the VPN warning, which only a contact asks', async () => {
    const checkVpnWarning = vi.fn(async () => ({ caseId: 'case-a', warn: true, canMute: true }))
    const cancel = vi.fn(async () => ({ cancelled: 2, refused: 0 }))
    fakeBridge({ recapture: { cancel }, egress: { checkVpnWarning } })
    const { wrapper, invalidate } = withClient()
    const { result } = renderHook(() => useCancelBackgroundJobs(), { wrapper })

    let outcome: unknown
    await act(async () => {
      outcome = await result.current.mutateAsync({ batchId: 'batch-1' })
    })
    expect(outcome).toEqual({ cancelled: 2, refused: 0 })
    expect(cancel).toHaveBeenCalledWith({ batchId: 'batch-1' })
    expect(checkVpnWarning).not.toHaveBeenCalled()
    expect(invalidate).toHaveBeenCalledWith({ queryKey: queryKeys.recaptureQueue })
  })

  it("retries once the warning for the jobs' Case lets it through", async () => {
    const checkVpnWarning = vi.fn(async () => ({ caseId: 'case-a', warn: false, canMute: false }))
    const retry = vi.fn(async () => ({ retried: 1 }))
    fakeBridge({ recapture: { retry }, egress: { checkVpnWarning } })
    const { wrapper, invalidate } = withClient()
    const { result } = renderHook(() => useRetryBackgroundJobs(), { wrapper })

    let outcome: unknown
    await act(async () => {
      outcome = await result.current.mutateAsync({ caseId: 'case-a', target: { jobId: 'job-1' } })
    })
    expect(outcome).toEqual({ retried: 1 })
    expect(checkVpnWarning).toHaveBeenCalledWith({ caseId: 'case-a' }, 'site')
    expect(retry).toHaveBeenCalledWith({ jobId: 'job-1' })
    expect(invalidate).toHaveBeenCalledWith({ queryKey: queryKeys.recaptureQueue })
  })

  it("asks one warning to retry a Batch's failed jobs, and hands the target on whole", async () => {
    const checkVpnWarning = vi.fn(async () => ({ caseId: 'case-a', warn: false, canMute: false }))
    const retry = vi.fn(async () => ({ retried: 3 }))
    fakeBridge({ recapture: { retry }, egress: { checkVpnWarning } })
    const { wrapper } = withClient()
    const { result } = renderHook(() => useRetryBackgroundJobs(), { wrapper })

    const target = { batchId: 'batch-1', failedOnly: true }
    await act(async () => {
      await result.current.mutateAsync({ caseId: 'case-a', target })
    })
    expect(checkVpnWarning).toHaveBeenCalledTimes(1)
    expect(retry.mock.calls).toEqual([[target]])
  })

  it('shows the reason when the queue refuses a retry, and nothing when it accepts one', async () => {
    const warn = vi.spyOn(notify, 'warn').mockImplementation(() => {})
    const checkVpnWarning = vi.fn(async () => ({ caseId: 'case-a', warn: false, canMute: false }))
    const retry = vi
      .fn<() => Promise<{ retried: number; reason?: string }>>()
      .mockResolvedValueOnce({ retried: 0, reason: 'Operator name required' })
      .mockResolvedValueOnce({ retried: 1 })
    fakeBridge({ recapture: { retry }, egress: { checkVpnWarning } })
    const { wrapper } = withClient()
    const { result } = renderHook(() => useRetryBackgroundJobs(), { wrapper })

    await act(async () => {
      await result.current.mutateAsync({ caseId: 'case-a', target: { jobId: 'job-1' } })
    })
    expect(warn).toHaveBeenCalledWith('Retry rejected: Operator name required')

    await act(async () => {
      await result.current.mutateAsync({ caseId: 'case-a', target: { jobId: 'job-1' } })
    })
    expect(warn).toHaveBeenCalledTimes(1)
    warn.mockRestore()
  })

  it('retries nothing when the Operator stops at the warning', async () => {
    useVpnWarningStore.setState({ open: false, request: null, settle: null })
    const checkVpnWarning = vi.fn(async () => ({ caseId: 'case-a', warn: true, canMute: true }))
    const retry = vi.fn(async () => ({ retried: 1 }))
    fakeBridge({ recapture: { retry }, egress: { checkVpnWarning } })
    const { wrapper } = withClient()
    const { result } = renderHook(() => useRetryBackgroundJobs(), { wrapper })

    let outcome: unknown
    await act(async () => {
      const pending = result.current
        .mutateAsync({ caseId: 'case-a', target: { batchId: 'batch-1' } })
        .catch((err: unknown) => err)
      await vi.waitFor(() => expect(useVpnWarningStore.getState().open).toBe(true))
      settleVpnWarning('set-up-proxy')
      outcome = await pending
    })
    expect(outcome).toBeInstanceOf(ContactStoppedError)
    expect(retry).not.toHaveBeenCalled()
  })
})

describe('the waiting jobs of a Case (#2448)', () => {
  const KEY = queryKeys.waitingJobs('case-a')
  const job = (jobId: string, state: BackgroundJobState, caseId = 'case-a'): BackgroundJobView => ({
    jobId,
    batchId: 'b',
    caseId,
    url: `https://${jobId}.example/`,
    state,
    attempts: 0,
    queuedAt: '2026-12-28T09:00:00.000Z'
  })

  let client: QueryClient
  let push: (job: BackgroundJobView) => void
  let stop: () => void
  const unsubscribe = vi.fn()
  const listJobs = vi.fn<() => Promise<BackgroundJobView[]>>()
  const waiting = () => {
    const jobs = client.getQueryData<ReadonlyMap<string, string>>(KEY)
    return jobs && [...jobs.keys()]
  }

  beforeEach(() => {
    vi.useFakeTimers()
    unsubscribe.mockClear()
    listJobs.mockReset().mockResolvedValue([])
    fakeBridge({
      recapture: { listJobs },
      onRecaptureJob: (callback: typeof push) => {
        push = callback
        return unsubscribe
      }
    })
    client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    stop = followWaitingJobs(client)
  })

  afterEach(() => {
    stop()
    client.clear()
    vi.useRealTimers()
  })

  it('reads the requested address of each job that has not ended', async () => {
    const states = [
      'queued',
      'held',
      'running',
      'stored',
      'skipped',
      'failed',
      'cancelled'
    ] as const
    listJobs.mockResolvedValue(states.map((state) => job(state, state)))
    expect(await client.fetchQuery(waitingJobsQueryOptions('case-a'))).toEqual(
      new Map([
        ['queued', 'https://queued.example/'],
        ['held', 'https://held.example/'],
        ['running', 'https://running.example/']
      ])
    )
    expect(listJobs).toHaveBeenCalledWith({ caseId: 'case-a' })
  })

  it('applies a burst in one write, and a running job writes nothing', async () => {
    client.setQueryData(KEY, new Map([['j0', 'https://j0.example/']]))
    const write = vi.spyOn(client, 'setQueryData')
    for (let i = 1; i <= 1000; i++) push(job(`j${i}`, 'queued'))
    push(job('j0', 'cancelled'))
    await vi.advanceTimersByTimeAsync(40)
    push(job('j1', 'stored'))
    await vi.advanceTimersByTimeAsync(40)
    push(job('other', 'queued', 'case-b'))
    expect(write).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(1000)
    expect(write).toHaveBeenCalledTimes(1)
    expect(waiting()).toHaveLength(999)
    expect(waiting()).toEqual(expect.not.arrayContaining(['j0', 'j1', 'other']))

    push({ ...job('j2', 'running'), phase: 'loading' })
    push({ ...job('j2', 'running'), phase: 'pdf' })
    await vi.advanceTimersByTimeAsync(1000)
    expect(write).toHaveBeenCalledTimes(1)
    expect(listJobs).not.toHaveBeenCalled()
  })

  it('writes no list for a Case whose jobs nothing has read', async () => {
    push(job('j1', 'queued'))
    await vi.advanceTimersByTimeAsync(1000)
    expect(client.getQueryState(KEY)).toBeUndefined()
    expect(listJobs).not.toHaveBeenCalled()
  })

  // The read's answer may predate the events, so writing them first would lose them to it.
  it('applies what arrives during a read over its answer', async () => {
    let answer: (jobs: BackgroundJobView[]) => void = () => {}
    listJobs.mockImplementationOnce(() => new Promise((resolve) => (answer = resolve)))
    const read = client.fetchQuery(waitingJobsQueryOptions('case-a'))
    push(job('j1', 'stored'))
    push(job('j2', 'queued'))
    await vi.advanceTimersByTimeAsync(1000)
    expect(waiting()).toBeUndefined()
    answer([job('j1', 'running'), job('j0', 'queued')])
    await read
    await vi.advanceTimersByTimeAsync(1000)
    expect(waiting()).toEqual(['j0', 'j2'])
  })

  it('reads the list again after a failed read, rather than writing the change alone', async () => {
    listJobs.mockRejectedValueOnce(new Error('locked')).mockRejectedValueOnce(new Error('locked'))
    const observer = new QueryObserver(client, waitingJobsQueryOptions('case-a'))
    const unobserve = observer.subscribe(() => {})
    await vi.advanceTimersByTimeAsync(0)
    expect(observer.getCurrentResult().isError).toBe(true)

    push(job('j1', 'queued'))
    await vi.advanceTimersByTimeAsync(1000)
    expect(listJobs).toHaveBeenCalledTimes(2)
    expect([observer.getCurrentResult().isError, waiting()]).toEqual([true, undefined])

    listJobs.mockResolvedValue([job('j0', 'held'), job('j1', 'running')])
    push(job('j1', 'queued'))
    await vi.advanceTimersByTimeAsync(1000)
    expect(waiting()).toEqual(['j0', 'j1'])
    unobserve()
  })

  it('unsubscribes, and drops what it has not applied', async () => {
    client.setQueryData(KEY, new Map())
    push(job('j1', 'queued'))
    stop()
    await vi.advanceTimersByTimeAsync(1000)
    expect(unsubscribe).toHaveBeenCalledTimes(1)
    expect(waiting()).toEqual([])
  })
})
