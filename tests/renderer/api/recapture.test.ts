import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { createElement, type ReactNode } from 'react'
import { act, renderHook } from '@testing-library/react'
import { QueryClient, QueryClientProvider, QueryObserver } from '@tanstack/react-query'
import type {
  BackgroundBatch,
  BackgroundJobState,
  BackgroundJobView,
  EnqueueResult,
  RecaptureCapturesPayload,
  RecaptureEnqueuePayload
} from '@shared/ipc'
import { fakeBridge, quietVpnWarning } from '../fakeBridge'
import {
  backgroundBatchesQueryOptions,
  batchJobsQueryOptions,
  enqueueEventRecapture,
  followBackgroundJobs,
  followBatchEnds,
  followWaitingJobs,
  recaptureQueueQueryOptions,
  testCaptureHttp,
  testCapturePipeline,
  useCancelBackgroundJobs,
  useDismissBackgroundJobs,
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

  it('says that a cancel was refused, and how many jobs it did end', async () => {
    const warn = vi.spyOn(notify, 'warn').mockImplementation(() => {})
    const cancel = vi
      .fn<() => Promise<{ cancelled: number; refused: number }>>()
      .mockResolvedValueOnce({ cancelled: 1, refused: 0 })
      .mockResolvedValueOnce({ cancelled: 0, refused: 1 })
      .mockResolvedValueOnce({ cancelled: 15, refused: 1 })
    fakeBridge({ recapture: { cancel } })
    const { wrapper } = withClient()
    const { result } = renderHook(() => useCancelBackgroundJobs(), { wrapper })

    await act(async () => {
      await result.current.mutateAsync({ jobId: 'job-1' })
    })
    expect(warn).not.toHaveBeenCalled()
    await act(async () => {
      await result.current.mutateAsync({ jobId: 'job-1' })
      await result.current.mutateAsync({ batchId: 'batch-1' })
    })
    expect(warn.mock.calls).toEqual([
      ['Cancel refused: already saving'],
      ['15 cancelled. Cancel refused for 1: already saving']
    ])
    warn.mockRestore()
  })

  it('dismisses without the VPN warning, and reads the queue again', async () => {
    const checkVpnWarning = vi.fn(async () => ({ caseId: 'case-a', warn: true, canMute: true }))
    const dismiss = vi.fn(async () => ({ dismissed: 1 }))
    fakeBridge({ recapture: { dismiss }, egress: { checkVpnWarning } })
    const { wrapper, invalidate } = withClient()
    const { result } = renderHook(() => useDismissBackgroundJobs(), { wrapper })

    await act(async () => {
      await result.current.mutateAsync({ jobId: 'job-1' })
    })
    expect(dismiss).toHaveBeenCalledWith({ jobId: 'job-1' })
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

// The open popover's list (#2124): places are on no event, so the rows are read again.
describe('the Batches and their rows', () => {
  const job = (
    jobId: string,
    batchId: string,
    state: BackgroundJobState,
    rest: Partial<BackgroundJobView> = {}
  ): BackgroundJobView => ({
    jobId,
    batchId,
    caseId: 'case-a',
    url: `https://${jobId}.example/`,
    state,
    attempts: 1,
    queuedAt: '2026-12-28T09:00:00.000Z',
    ...rest
  })

  let client: QueryClient
  let push: (job: BackgroundJobView) => void
  let stop: () => void
  let rows: Record<string, BackgroundJobView[]>
  let unobserve: Array<() => void>
  const unsubscribe = vi.fn()
  const listBatches = vi.fn<() => Promise<BackgroundBatch[]>>()
  const listJobs = vi.fn<(query: { batchId: string }) => Promise<BackgroundJobView[]>>()
  const reads = () => listJobs.mock.calls.map(([{ batchId }]) => batchId)
  const shown = (batchId: string) =>
    client.getQueryData<BackgroundJobView[]>(queryKeys.batchJobs(batchId))

  async function watch(...batchIds: string[]) {
    unobserve = [
      new QueryObserver(client, backgroundBatchesQueryOptions).subscribe(() => {}),
      ...batchIds.map((id) =>
        new QueryObserver(client, batchJobsQueryOptions(id)).subscribe(() => {})
      )
    ]
    await vi.advanceTimersByTimeAsync(0)
  }

  beforeEach(() => {
    vi.useFakeTimers()
    unsubscribe.mockClear()
    rows = {
      ended: [job('e1', 'ended', 'stored')],
      waits: [job('w1', 'waits', 'queued', { place: { inLine: 1 } })],
      runs: [job('r1', 'runs', 'running')]
    }
    listBatches.mockReset().mockResolvedValue([])
    listJobs.mockReset().mockImplementation(async ({ batchId }) => rows[batchId])
    fakeBridge({
      recapture: { listBatches, listJobs },
      onRecaptureJob: (callback: typeof push) => {
        push = callback
        return unsubscribe
      }
    })
    client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    unobserve = []
    stop = followBackgroundJobs(client)
  })

  afterEach(() => {
    for (const end of unobserve) end()
    stop()
    client.clear()
    vi.useRealTimers()
  })

  it('reads the Batches once for a burst, with the rows it named and those that wait', async () => {
    await watch('ended', 'waits', 'runs')
    expect([listBatches.mock.calls.length, reads()]).toEqual([1, ['ended', 'waits', 'runs']])
    listJobs.mockClear()

    rows.waits = [job('w1', 'waits', 'queued', { place: { site: 'r.example', ahead: 1 } })]
    for (let i = 0; i < 1000; i++) push(job(`n${i}`, 'new', 'queued'))
    await vi.advanceTimersByTimeAsync(40)
    push(job('r1', 'runs', 'stored'))
    await vi.advanceTimersByTimeAsync(40)
    expect(listBatches).toHaveBeenCalledTimes(1)
    await vi.advanceTimersByTimeAsync(1000)
    expect(listBatches).toHaveBeenCalledTimes(2)
    // The Batch that ended is left alone.
    expect(reads().sort()).toEqual(['runs', 'waits'])
    expect(shown('waits')?.[0].place).toEqual({ site: 'r.example', ahead: 1 })
  })

  it('writes a new phase in place and reads nothing', async () => {
    await watch('runs')
    push(job('r1', 'runs', 'running', { phase: 'scrolling' }))
    expect(shown('runs')?.[0].phase).toBe('scrolling')
    // A Batch whose rows are not on screen has no row to change.
    push(job('x1', 'unread', 'running', { phase: 'pdf' }))
    await vi.advanceTimersByTimeAsync(1000)
    expect([listBatches.mock.calls.length, reads()]).toEqual([1, ['runs']])
    expect(client.getQueryState(queryKeys.batchJobs('unread'))).toBeUndefined()
    // One that starts has no phase yet, and moves its Batch's counts.
    push(job('x2', 'unread', 'running'))
    await vi.advanceTimersByTimeAsync(1000)
    expect(listBatches).toHaveBeenCalledTimes(2)
  })

  it('reads again for a phase of an attempt it does not show', async () => {
    await watch('runs')
    rows.runs = [job('r1', 'runs', 'running', { attempts: 2, phase: 'loading' })]
    push(rows.runs[0])
    expect(shown('runs')?.[0].attempts).toBe(1)
    await vi.advanceTimersByTimeAsync(1000)
    expect(shown('runs')).toEqual(rows.runs)
  })

  // The first read's answer may predate an event that arrives while it is under way.
  it('reads again after a first read that an event overtook', async () => {
    let answer: (jobs: BackgroundJobView[]) => void = () => {}
    listJobs.mockImplementationOnce(() => new Promise((resolve) => (answer = resolve)))
    await watch('runs')
    rows.runs = [job('r1', 'runs', 'stored')]
    push(rows.runs[0])
    await vi.advanceTimersByTimeAsync(1000)
    expect(shown('runs')).toBeUndefined()
    answer([job('r1', 'runs', 'running')])
    await vi.advanceTimersByTimeAsync(1000)
    expect(shown('runs')).toEqual(rows.runs)
  })

  it('leaves a failed read failed until a read succeeds', async () => {
    listJobs.mockRejectedValueOnce(new Error('locked'))
    await watch('runs')
    const state = () => client.getQueryState(queryKeys.batchJobs('runs'))?.status
    push(job('r1', 'runs', 'running', { phase: 'loading' }))
    expect(state()).toBe('error')
    await vi.advanceTimersByTimeAsync(1000)
    expect([state(), shown('runs')]).toEqual(['success', rows.runs])
  })

  it('unsubscribes, and drops what it has not applied', async () => {
    await watch('runs')
    push(job('r1', 'runs', 'stored'))
    stop()
    await vi.advanceTimersByTimeAsync(1000)
    expect(unsubscribe).toHaveBeenCalledTimes(1)
    expect(reads()).toEqual(['runs'])
  })
})

describe('the end of a Batch (#2124)', () => {
  const NONE = { queued: 0, held: 0, running: 0, stored: 0, skipped: 0, failed: 0, cancelled: 0 }
  const ENDED = '2026-12-28T09:05:00.000Z'
  const batch = (
    batchId: string,
    counts: Partial<Record<BackgroundJobState, number>>,
    endedAt?: string
  ): BackgroundBatch => ({
    batchId,
    caseId: 'case-a',
    caseName: 'Ferry Line',
    kind: 'pasted',
    counts: { ...NONE, ...counts },
    ...(endedAt && { endedAt })
  })

  let client: QueryClient
  let push: (batchId: string, state: BackgroundJobState) => void
  let stop: () => void
  const unsubscribe = vi.fn()
  const listBatches = vi.fn<() => Promise<BackgroundBatch[]>>()
  const cancel = vi.fn()
  const onEnd = vi.fn<(batch: BackgroundBatch) => void>()
  const settle = () => vi.advanceTimersByTimeAsync(50)

  beforeEach(() => {
    vi.useFakeTimers()
    for (const mock of [unsubscribe, listBatches, cancel, onEnd]) mock.mockReset()
    fakeBridge({
      recapture: { listBatches, cancel },
      onRecaptureJob: (callback: (job: BackgroundJobView) => void) => {
        push = (batchId, state) =>
          callback({
            jobId: 'job',
            batchId,
            caseId: 'case-a',
            url: 'https://ferrylog.example/',
            state,
            attempts: 1,
            queuedAt: '2026-12-28T09:00:00.000Z'
          })
        return unsubscribe
      }
    })
    client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    stop = followBatchEnds(client, onEnd)
  })

  afterEach(() => {
    stop()
    client.clear()
    vi.useRealTimers()
  })

  const cancelAll = async (batchId: string, answer: { cancelled: number; refused: number }) => {
    cancel.mockResolvedValueOnce(answer)
    const { result } = renderHook(() => useCancelBackgroundJobs(), {
      wrapper: ({ children }: { children: ReactNode }) =>
        createElement(QueryClientProvider, { client }, children)
    })
    await act(() => result.current.mutateAsync({ batchId }))
  }

  it('tells of a Batch once, when its last job has ended and some failed', async () => {
    listBatches.mockResolvedValue([batch('b1', { failed: 1, running: 1 })])
    push('b1', 'failed')
    await settle()
    expect(onEnd).not.toHaveBeenCalled()

    const ended = batch('b1', { failed: 1, stored: 1 }, ENDED)
    listBatches.mockResolvedValue([ended, batch('other', { failed: 2 }, ENDED)])
    push('b1', 'stored')
    await settle()
    // The Batch that no event named ended before, and is not told again.
    expect(onEnd.mock.calls).toEqual([[ended]])
  })

  it('reads nothing for a job that only starts or waits', async () => {
    for (const state of ['queued', 'held', 'running'] as const) push('b2', state)
    await vi.advanceTimersByTimeAsync(1000)
    expect(listBatches).not.toHaveBeenCalled()
  })

  it('says nothing of a Batch with no failure', async () => {
    listBatches.mockResolvedValue([batch('b3', { stored: 2, skipped: 1, cancelled: 1 }, ENDED)])
    push('b3', 'stored')
    await settle()
    expect(listBatches).toHaveBeenCalledTimes(1)
    expect(onEnd).not.toHaveBeenCalled()
  })

  // The last event can arrive while a read is under way, whose answer holds the end already.
  it('tells an end once when an event overtakes the read, and reads again for it', async () => {
    let answer: (batches: BackgroundBatch[]) => void = () => {}
    listBatches.mockImplementationOnce(() => new Promise((resolve) => (answer = resolve)))
    const ended = [batch('b4', { failed: 2 }, ENDED)]
    listBatches.mockResolvedValue(ended)
    push('b4', 'failed')
    await settle()
    push('b4', 'failed')
    await settle()
    expect(listBatches).toHaveBeenCalledTimes(1)
    answer(ended)
    await settle()
    expect(listBatches).toHaveBeenCalledTimes(2)
    expect(onEnd).toHaveBeenCalledTimes(1)
  })

  it('tells of the Batch again when a retry ends with failures', async () => {
    listBatches.mockResolvedValue([batch('b5', { failed: 1 }, ENDED)])
    push('b5', 'failed')
    await settle()
    push('b5', 'queued')
    push('b5', 'running')
    listBatches.mockResolvedValue([batch('b5', { failed: 1 }, '2026-12-28T09:09:00.000Z')])
    push('b5', 'failed')
    await settle()
    expect(onEnd).toHaveBeenCalledTimes(2)
  })

  it('says nothing of a Batch the Operator cancelled, though some had failed before', async () => {
    listBatches.mockResolvedValue([batch('b6', { failed: 2, running: 1 })])
    push('b6', 'failed')
    await settle()
    await cancelAll('b6', { cancelled: 1, refused: 0 })
    listBatches.mockResolvedValue([batch('b6', { failed: 2, cancelled: 1 }, ENDED)])
    push('b6', 'cancelled')
    await settle()
    expect(onEnd).not.toHaveBeenCalled()
  })

  it('tells of a cancelled Batch when a job fails after the cancel, or is retried', async () => {
    listBatches.mockResolvedValue([batch('b7', { failed: 1, cancelled: 3 }, ENDED)])
    await cancelAll('b7', { cancelled: 3, refused: 1 })
    push('b7', 'cancelled')
    push('b7', 'failed')
    await settle()
    expect(onEnd).toHaveBeenCalledTimes(1)

    await cancelAll('b7', { cancelled: 1, refused: 0 })
    push('b7', 'cancelled')
    push('b7', 'queued')
    listBatches.mockResolvedValue([batch('b7', { failed: 1, stored: 3 }, '2026-12-28T09:09:00Z')])
    push('b7', 'stored')
    await settle()
    expect(onEnd).toHaveBeenCalledTimes(2)
  })

  // Each page the cancel named was past stopping, so the Batch ends as it would have.
  it('tells of a Batch whose cancel stopped nothing', async () => {
    await cancelAll('b8', { cancelled: 0, refused: 1 })
    listBatches.mockResolvedValue([batch('b8', { failed: 1, stored: 1 }, ENDED)])
    push('b8', 'stored')
    await settle()
    expect(onEnd).toHaveBeenCalledTimes(1)
  })

  it('tries a failed read again, and with the next event once it has given up', async () => {
    listBatches.mockRejectedValue(new Error('database closed'))
    push('b9', 'failed')
    await vi.advanceTimersByTimeAsync(60_000)
    expect(listBatches).toHaveBeenCalledTimes(4)
    listBatches.mockResolvedValue([batch('b9', { failed: 1 }, ENDED)])
    push('b10', 'stored')
    await settle()
    expect(onEnd).toHaveBeenCalledTimes(1)
  })

  it('unsubscribes, and says nothing after', async () => {
    push('b11', 'failed')
    stop()
    await vi.advanceTimersByTimeAsync(1000)
    expect(unsubscribe).toHaveBeenCalledTimes(1)
    expect(listBatches).not.toHaveBeenCalled()

    // A read already under way says nothing either.
    let answer: (batches: BackgroundBatch[]) => void = () => {}
    listBatches.mockImplementationOnce(() => new Promise((resolve) => (answer = resolve)))
    stop = followBatchEnds(client, onEnd)
    push('b11', 'failed')
    await settle()
    stop()
    answer([batch('b11', { failed: 1 }, ENDED)])
    await settle()
    expect(listBatches).toHaveBeenCalledTimes(1)
    expect(onEnd).not.toHaveBeenCalled()
  })
})
