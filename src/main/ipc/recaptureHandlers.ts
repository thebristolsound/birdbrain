import type {
  RecaptureCapturesPayload,
  RecaptureJobTarget,
  RecaptureRetryTarget
} from '@shared/ipc'
import type { RecaptureService } from '@main/services/recapture'
import { IpcFailure } from '@main/ipcWrap'
import { snapshotSameCase, validateBatchPayload } from '@main/ipc/batchPayload'
import type { IpcHandlers } from '@main/ipc/handlers'

// An absent Persona id queues with no Persona. One that is not a non-empty string names
// nothing the queue could look up, so it fails here as a malformed payload does.
function recapturePersonaId(personaId: unknown): string | undefined {
  if (personaId === undefined) return undefined
  if (typeof personaId !== 'string' || personaId === '') {
    throw new IpcFailure('Invalid recapture payload', 'INVALID_RECAPTURE_PAYLOAD')
  }
  return personaId
}

// An absent recapture link is a first-time capture; a present one that names
// nothing would be signed as written, so it fails here, before anything is
// queued (#1000).
function refuseBlankRecaptureLink(link: unknown): void {
  if (link === undefined) return
  if (typeof link !== 'string' || link.trim() === '') {
    throw new IpcFailure('Invalid recapture link', 'INVALID_RECAPTURE_LINK')
  }
}

// A non-empty string field of a job channel's payload, or undefined for anything else.
function idField(payload: unknown, key: string): string | undefined {
  if (!payload || typeof payload !== 'object') return undefined
  const value = (payload as Record<string, unknown>)[key]
  return typeof value === 'string' && value !== '' ? value : undefined
}

// A job or a Batch, never both or neither.
function jobTarget(payload: unknown, refusal: string): RecaptureJobTarget {
  const jobId = idField(payload, 'jobId')
  const batchId = idField(payload, 'batchId')
  if (jobId !== undefined && batchId === undefined) return { jobId }
  if (batchId !== undefined && jobId === undefined) return { batchId }
  throw new IpcFailure(refusal, 'INVALID_RECAPTURE_PAYLOAD')
}

// A flag that is not a boolean, or one beside a job, fails: read as absent, it would send requests
// for the Batch's cancelled jobs too.
function retryTarget(payload: unknown): RecaptureRetryTarget {
  const refusal = 'Invalid retry target'
  const target = jobTarget(payload, refusal)
  const { failedOnly } = payload as { failedOnly?: unknown }
  if (failedOnly === undefined || (failedOnly === false && 'batchId' in target)) return target
  if (failedOnly === true && 'batchId' in target) return { ...target, failedOnly }
  throw new IpcFailure(refusal, 'INVALID_RECAPTURE_PAYLOAD')
}

export interface RecapturePorts {
  recaptureService: Pick<
    RecaptureService,
    | 'enqueue'
    | 'enqueueLink'
    | 'status'
    | 'listJobs'
    | 'listBatches'
    | 'resume'
    | 'dismiss'
    | 'cancel'
    | 'retry'
  >
}

type RecaptureChannel =
  | 'recapture:enqueue'
  | 'recapture:enqueueCaptures'
  | 'recapture:queueStatus'
  | 'recapture:listJobs'
  | 'recapture:listBatches'
  | 'recapture:resume'
  | 'recapture:dismiss'
  | 'recapture:cancel'
  | 'recapture:retry'

export function recaptureHandlers({
  recaptureService
}: RecapturePorts): IpcHandlers<RecaptureChannel> {
  return {
    'recapture:enqueue': (_, payload) => {
      if (!payload || !Array.isArray(payload.urls) || typeof payload.caseId !== 'string') {
        throw new IpcFailure('Invalid recapture payload', 'INVALID_RECAPTURE_PAYLOAD')
      }
      refuseBlankRecaptureLink(payload.supersedesCaptureId)
      const personaId = recapturePersonaId(payload.personaId)
      if (payload.linkedFrom !== undefined) return recaptureService.enqueueLink(payload)
      const jobs = payload.urls.map((url) => ({
        url,
        caseId: payload.caseId,
        supersedesCaptureId: payload.supersedesCaptureId
      }))
      return personaId === undefined
        ? recaptureService.enqueue(jobs)
        : recaptureService.enqueue(jobs, { personaId })
    },

    // Batch recapture (#394): fan the snapshot out to the existing queue, one job
    // per capture superseding itself. Stale ids are dropped; the queue's own
    // EnqueueResult reports what it accepted.
    'recapture:enqueueCaptures': (_, payload) => {
      const { caseId, captureIds } = validateBatchPayload(payload)
      const jobs = snapshotSameCase(caseId, captureIds).map((capture) => ({
        url: capture.url,
        caseId,
        supersedesCaptureId: capture.id
      }))
      for (const { supersedesCaptureId } of jobs) refuseBlankRecaptureLink(supersedesCaptureId)
      // Read here and not in `validateBatchPayload`, which the delete, favorite and tag channels
      // share: a Persona id on one of those names nothing.
      const personaId = recapturePersonaId((payload as RecaptureCapturesPayload).personaId)
      return personaId === undefined
        ? recaptureService.enqueue(jobs)
        : recaptureService.enqueue(jobs, { personaId })
    },

    'recapture:queueStatus': () => recaptureService.status(),

    // A Case or a Batch, never both: the renderer reloads a job list it lost to a reload or a restart.
    'recapture:listJobs': (_, query) => {
      const caseId = idField(query, 'caseId')
      const batchId = idField(query, 'batchId')
      if (caseId !== undefined && batchId === undefined)
        return recaptureService.listJobs({ caseId })
      if (batchId !== undefined && caseId === undefined)
        return recaptureService.listJobs({ batchId })
      throw new IpcFailure('Invalid job query', 'INVALID_RECAPTURE_PAYLOAD')
    },

    'recapture:listBatches': () => recaptureService.listBatches(),

    'recapture:resume': (_, payload) => {
      const batchId = idField(payload, 'batchId')
      if (batchId === undefined) throw new IpcFailure('Invalid batch', 'INVALID_RECAPTURE_PAYLOAD')
      return recaptureService.resume(batchId)
    },

    'recapture:dismiss': (_, target) =>
      recaptureService.dismiss(jobTarget(target, 'Invalid dismiss target')),

    'recapture:cancel': (_, target) =>
      recaptureService.cancel(jobTarget(target, 'Invalid cancel target')),

    // The renderer passes the VPN warning before it asks, as for an enqueue: a retry sends requests.
    'recapture:retry': (_, target) => recaptureService.retry(retryTarget(target))
  }
}
