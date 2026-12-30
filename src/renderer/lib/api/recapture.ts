import { queryOptions, useMutation, useQueryClient, type QueryClient } from '@tanstack/react-query'
import type {
  BackgroundJobState,
  EnqueueResult,
  HeldBatch,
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
    mutationFn: async ({ caseId, batchId }: HeldBatch) => {
      await requireContact({ caseId }, 'site')
      return birdbrain.recapture.resume({ batchId })
    },
    // The queue refuses a resume while no operator name is set, as it refuses a new Batch.
    onSuccess: ({ reason }) => {
      if (reason) notify.warn(`Resume rejected: ${reason}`)
    },
    onSettled: () => {
      queryClient.invalidateQueries({ queryKey: queryKeys.recaptureQueue })
    },
    meta: { action: 'resume held captures' }
  })
}

// Cancel sends nothing, so it asks no warning.
export function useCancelBackgroundJobs() {
  const queryClient = useQueryClient()
  return useMutation({
    mutationFn: (target: RecaptureJobTarget) => birdbrain.recapture.cancel(target),
    onSettled: () => {
      queryClient.invalidateQueries({ queryKey: queryKeys.recaptureQueue })
    },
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
    onSettled: () => {
      queryClient.invalidateQueries({ queryKey: queryKeys.recaptureQueue })
    },
    meta: { action: 'retry background captures' }
  })
}
