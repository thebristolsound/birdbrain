import {
  queryOptions,
  useMutation,
  useQueryClient,
  type Query,
  type QueryClient
} from '@tanstack/react-query'
import type {
  BackgroundBatch,
  BackgroundJobState,
  BackgroundJobView,
  EnqueueResult,
  LinkedFrom,
  RecaptureJobTarget,
  RecaptureRetryTarget
} from '@shared/ipc'
import { queryKeys } from '@renderer/lib/api/keys'
import { notify } from '@renderer/lib/notify'
import { requireContact } from '@renderer/lib/vpnWarning'
import { birdbrain } from '@renderer/lib/birdbrain'

// The status group and the capture log each decide when to poll, so the interval
// stays at the call site.
export const recaptureQueueQueryOptions = queryOptions({
  queryKey: queryKeys.recaptureQueue,
  queryFn: () => birdbrain.recapture.queueStatus()
})

// The requested address of each of a Case's jobs that has not ended, by job id (#2448).
export type WaitingJobs = ReadonlyMap<string, string>

// `held` is a job a restart left waiting for its Batch to resume.
const WAITING: ReadonlySet<BackgroundJobState> = new Set(['queued', 'held', 'running'])

// followWaitingJobs keeps the list from main's events, so the query fetches only to start from.
export const waitingJobsQueryOptions = (caseId: string) =>
  queryOptions({
    queryKey: queryKeys.waitingJobs(caseId),
    queryFn: async (): Promise<WaitingJobs> => {
      const jobs = await birdbrain.recapture.listJobs({ caseId })
      return new Map(
        jobs.filter(({ state }) => WAITING.has(state)).map(({ jobId, url }) => [jobId, url])
      )
    }
  })

const JOB_EVENTS_SETTLE_MS = 50

// Main sends one event per job in a burst, for up to 25,000 jobs, so the changes are kept until
// the events pause and are then applied together. A `running` event changes nothing: its job was
// waiting already.
export function followWaitingJobs(client: QueryClient): () => void {
  // By Case, then job: the address of a job that waits, or null for one that has ended.
  const changes = new Map<string, Map<string, string | null>>()
  let timer: ReturnType<typeof setTimeout> | undefined

  function schedule() {
    clearTimeout(timer)
    timer = setTimeout(apply, JOB_EVENTS_SETTLE_MS)
  }

  function apply() {
    for (const [caseId, jobs] of changes) {
      const queryKey = queryKeys.waitingJobs(caseId)
      const state = client.getQueryState<WaitingJobs>(queryKey)
      // A read under way may predate these changes, so they wait for its answer.
      if (state?.fetchStatus === 'fetching') continue
      changes.delete(caseId)
      if (!state) continue
      // Changes alone are not the list, and writing them would clear a failed read (#683).
      if (state.status !== 'success' || !state.data) {
        void client.invalidateQueries({ queryKey })
        continue
      }
      const next = new Map(state.data)
      for (const [jobId, url] of jobs) {
        if (url === null) next.delete(jobId)
        else next.set(jobId, url)
      }
      client.setQueryData<WaitingJobs>(queryKey, next)
    }
    if (changes.size > 0) schedule()
  }

  const unsubscribe = window.birdbrain.onRecaptureJob(({ jobId, caseId, url, state }) => {
    if (state === 'running') return
    const jobs = changes.get(caseId) ?? new Map<string, string | null>()
    changes.set(caseId, jobs.set(jobId, WAITING.has(state) ? url : null))
    schedule()
  })
  return () => {
    clearTimeout(timer)
    unsubscribe()
  }
}

// Every Batch that has rows, across Cases, and one Batch's rows (#2124). Only the open status
// popover reads them, and only while it is open does followBackgroundJobs keep them, so each
// opening reads them again.
export const backgroundBatchesQueryOptions = queryOptions({
  queryKey: queryKeys.backgroundBatches,
  queryFn: () => birdbrain.recapture.listBatches(),
  staleTime: 0
})

export const batchJobsQueryOptions = (batchId: string) =>
  queryOptions({
    queryKey: queryKeys.batchJobs(batchId),
    queryFn: () => birdbrain.recapture.listJobs({ batchId }),
    staleTime: 0
  })

// Reads the Batches again once main's job events pause, and with them the rows of each Batch an
// event named. A job's place is on no event, and any job that starts or ends moves it, so the rows
// of every Batch with a queued job are read again too.
export function followBackgroundJobs(client: QueryClient): () => void {
  const changed = new Set<string>()
  let timer: ReturnType<typeof setTimeout> | undefined

  function schedule() {
    clearTimeout(timer)
    timer = setTimeout(apply, JOB_EVENTS_SETTLE_MS)
  }

  const isStale = ({ queryKey, state }: Query): boolean => {
    const jobs = state.data as BackgroundJobView[] | undefined
    return (
      !jobs || changed.has(String(queryKey.at(-1))) || jobs.some((job) => job.state === 'queued')
    )
  }

  function apply() {
    const { backgroundBatches, batchJobsAll } = queryKeys
    const stale = [
      ...client.getQueryCache().findAll({ queryKey: backgroundBatches }),
      ...client.getQueryCache().findAll({ queryKey: batchJobsAll, predicate: isStale })
    ]
    // An invalidation joins a first read already under way, which may predate these changes.
    if (stale.some(({ state }) => state.data === undefined && state.fetchStatus === 'fetching')) {
      schedule()
      return
    }
    changed.clear()
    for (const { queryKey } of stale) void client.invalidateQueries({ queryKey, exact: true })
  }

  // A new phase of a running job changes its row and nothing else, so it is written in place: a
  // long Batch would otherwise be read whole for each of a render's seven phases.
  function showPhase(job: BackgroundJobView): boolean {
    if (job.state !== 'running' || job.phase === undefined || changed.size > 0) return false
    const queryKey = queryKeys.batchJobs(job.batchId)
    const state = client.getQueryState<BackgroundJobView[]>(queryKey)
    if (!state) return true
    if (state.status !== 'success' || state.fetchStatus !== 'idle' || state.isInvalidated) {
      return false
    }
    const shown = state.data?.find(({ jobId }) => jobId === job.jobId)
    if (shown?.state !== 'running' || shown.attempts !== job.attempts) return false
    client.setQueryData<BackgroundJobView[]>(queryKey, (jobs) =>
      jobs?.map((view) => (view === shown ? job : view))
    )
    return true
  }

  const unsubscribe = window.birdbrain.onRecaptureJob((job) => {
    if (showPhase(job)) return
    changed.add(job.batchId)
    schedule()
  })
  return () => {
    clearTimeout(timer)
    unsubscribe()
  }
}

// The Batches the Operator cancelled whole, until each has ended. One failure after the cancel, or a
// retry, makes the Batch's next end worth telling again.
const cancelledBatches = new Set<string>()

// Calls `onEnd` once for each time a Batch ends with failures (#2124). A job's event does not say
// whether its Batch has more to do, so the Batches are read once the events of the jobs that ended
// pause. It says nothing of a Batch the Operator cancelled, nor of one that ended while no window
// was open.
export function followBatchEnds(
  client: QueryClient,
  onEnd: (batch: BackgroundBatch) => void
): () => void {
  // The Batches that had a job end since they were last read.
  const changed = new Set<string>()
  // By Batch, the end it was last judged by. An event can arrive while the read that holds its end
  // is under way, and the read that follows finds the same end.
  const judged = new Map<string, string>()
  let timer: ReturnType<typeof setTimeout> | undefined
  let reading = false
  let stopped = false

  function schedule() {
    clearTimeout(timer)
    timer = setTimeout(() => void apply(), JOB_EVENTS_SETTLE_MS)
  }

  async function apply() {
    // This read may predate the change, so another follows it.
    if (reading) return schedule()
    const named = [...changed]
    changed.clear()
    reading = true
    const batches = await client
      .fetchQuery({
        queryKey: queryKeys.batchEnds,
        queryFn: () => birdbrain.recapture.listBatches(),
        staleTime: 0,
        gcTime: 0,
        retry: 3
      })
      // The query cache logs the failure. The next job to end reads for these Batches too.
      .catch(() => undefined)
    reading = false
    if (stopped) return
    if (!batches) {
      for (const batchId of named) changed.add(batchId)
      return
    }
    for (const batch of batches) {
      const { batchId, counts, endedAt } = batch
      if (!endedAt || !named.includes(batchId) || judged.get(batchId) === endedAt) continue
      judged.set(batchId, endedAt)
      const cancelled = cancelledBatches.delete(batchId)
      if (counts.failed > 0 && !cancelled) onEnd(batch)
    }
  }

  const unsubscribe = window.birdbrain.onRecaptureJob(({ batchId, state }) => {
    if (state === 'failed' || state === 'queued') cancelledBatches.delete(batchId)
    if (WAITING.has(state)) return
    changed.add(batchId)
    schedule()
  })
  return () => {
    stopped = true
    clearTimeout(timer)
    unsubscribe()
  }
}

// Two top-level bridge commands rather than members of the recapture
// namespace, but they exercise the recapture path end to end and CaptureHealth
// is their only caller.
export function testCapturePipeline(): Promise<{
  success: boolean
  durationMs: number
  error?: string
}> {
  return birdbrain.testPipeline()
}

export function testCaptureHttp(): Promise<{
  success: boolean
  durationMs: number
  error?: string
}> {
  return birdbrain.testHttp()
}

// Every recapture and added URL contacts a site, so each passes the VPN warning first
// (ADR-0032). A contact stopped there rejects with ContactStoppedError, which the mutation
// cache does not toast. A call with no `personaId` sends no such key, so main reads none.
//
// `failure` replaces the global notice's "Couldn't queue recapture.", for the Paste URLs dialog:
// a list whose call failed may be queued. It is per hook instance, and only `enqueue` reads it.
export function useRecaptureMutations(caseId: string, { failure }: { failure?: string } = {}) {
  const queryClient = useQueryClient()
  const enqueue = useMutation({
    mutationFn: async ({
      personaId,
      ...params
    }: {
      urls: string[]
      supersedesCaptureId?: string
      linkedFrom?: LinkedFrom
      personaId?: string
    }) => {
      await requireContact({ caseId }, 'site')
      return birdbrain.recapture.enqueue({
        urls: params.urls,
        caseId,
        supersedesCaptureId: params.supersedesCaptureId,
        linkedFrom: params.linkedFrom,
        ...(personaId !== undefined ? { personaId } : {})
      })
    },
    meta: { action: 'queue recapture', failure }
  })
  // No cache invalidation here: completion arrives via the NEW_CAPTURE event,
  // which useServerStatus already folds into the captures cache.

  // Batch recapture (#394): one job per capture, each superseding itself.
  const enqueueCaptures = useMutation<
    EnqueueResult,
    unknown,
    { captureIds: string[]; personaId?: string }
  >({
    mutationFn: async ({ captureIds, personaId }) => {
      await requireContact({ caseId }, 'site')
      return birdbrain.recapture.enqueueCaptures({
        caseId,
        captureIds,
        ...(personaId !== undefined ? { personaId } : {})
      })
    },
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: queryKeys.recaptureQueue })
    },
    meta: { action: 'queue recapture' }
  })
  return { enqueue, enqueueCaptures }
}

export async function enqueueEventRecapture(
  caseId: string,
  captureId: string
): Promise<EnqueueResult> {
  await requireContact({ caseId }, 'site')
  return birdbrain.recapture.enqueueCaptures({ caseId, captureIds: [captureId] })
}

// A held Batch sends its requests once resumed, so resuming passes the VPN warning first, as
// queueing it did in its own session.
export function useResumeHeldBatch() {
  const queryClient = useQueryClient()
  return useMutation({
    mutationFn: async ({ caseId, batchId }: { caseId: string; batchId: string }) => {
      await requireContact({ caseId }, 'site')
      return birdbrain.recapture.resume({ batchId })
    },
    // The queue refuses a resume while no operator name is set, as it refuses a new Batch.
    onSuccess: ({ reason }) => {
      if (reason) notify.warn(`Resume rejected: ${reason}`)
    },
    onSettled: () => queryClient.invalidateQueries({ queryKey: queryKeys.recaptureQueue }),
    meta: { action: 'resume held captures' }
  })
}

// The mutations below stay pending until the queue is read again, so a button that waits for one
// does not come back over a row that is out of date.

// Cancel sends nothing, so it asks no warning. A job whose render has ended is past cancelling, and
// its own row says how it ends.
export function useCancelBackgroundJobs() {
  const queryClient = useQueryClient()
  return useMutation({
    mutationFn: async (target: RecaptureJobTarget) => {
      if (!('batchId' in target)) return birdbrain.recapture.cancel(target)
      // Before the call: main's events for the jobs it ends arrive ahead of its answer.
      cancelledBatches.add(target.batchId)
      let stopped = false
      try {
        const result = await birdbrain.recapture.cancel(target)
        stopped = result.cancelled > 0
        return result
      } finally {
        if (!stopped) cancelledBatches.delete(target.batchId)
      }
    },
    onSuccess: ({ cancelled, refused }) => {
      if (refused === 0) return
      notify.warn(
        cancelled === 0
          ? 'Cancel refused: already saving'
          : `${cancelled} cancelled. Cancel refused for ${refused}: already saving`
      )
    },
    onSettled: () => queryClient.invalidateQueries({ queryKey: queryKeys.recaptureQueue }),
    meta: { action: 'cancel background captures' }
  })
}

// A retry sends its requests again, so it passes the VPN warning for the jobs' Case first.
export function useRetryBackgroundJobs() {
  const queryClient = useQueryClient()
  return useMutation({
    mutationFn: async ({ caseId, target }: { caseId: string; target: RecaptureRetryTarget }) => {
      await requireContact({ caseId }, 'site')
      return birdbrain.recapture.retry(target)
    },
    // The queue refuses a retry while no operator name is set, as it refuses a resume.
    onSuccess: ({ reason }) => {
      if (reason) notify.warn(`Retry rejected: ${reason}`)
    },
    onSettled: () => queryClient.invalidateQueries({ queryKey: queryKeys.recaptureQueue }),
    meta: { action: 'retry background captures' }
  })
}

// Dismiss deletes the rows of jobs that left no Capture, and sends nothing. Main sends no event for
// it, so the read that follows is what takes them off the list.
export function useDismissBackgroundJobs() {
  const queryClient = useQueryClient()
  return useMutation({
    mutationFn: (target: RecaptureJobTarget) => birdbrain.recapture.dismiss(target),
    onSettled: () => queryClient.invalidateQueries({ queryKey: queryKeys.recaptureQueue }),
    meta: { action: 'dismiss background captures' }
  })
}
