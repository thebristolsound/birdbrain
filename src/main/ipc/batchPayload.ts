import { MAX_BATCH_CAPTURE_IDS } from '@shared/constants'
import type { CaptureBatchPayload } from '@shared/ipc'
import type { Capture } from '@shared/types'
import * as captureRepo from '@main/services/db/captureRepo'
import { IpcFailure } from '@main/ipcWrap'

// Shape and size check for every batch channel (#394). Rejects before any
// lookup so a malformed or oversized payload can never reach a repo or the
// lifecycle.
export function validateBatchPayload(payload: unknown): CaptureBatchPayload {
  const p = payload as Partial<CaptureBatchPayload> | null | undefined
  if (
    !p ||
    typeof p.caseId !== 'string' ||
    !Array.isArray(p.captureIds) ||
    p.captureIds.length > MAX_BATCH_CAPTURE_IDS ||
    !p.captureIds.every((id) => typeof id === 'string')
  ) {
    throw new IpcFailure('Invalid batch payload', 'INVALID_BATCH_PAYLOAD')
  }
  return { caseId: p.caseId, captureIds: p.captureIds }
}

// Same-case snapshot for the metadata batches (#394): ids whose row lives in
// another case fail the whole call before any write, stale ids are dropped so
// `affected` tells the truth. These batches touch no manifest and no lifecycle
// — tags and favorites are not evidence — so there is nothing here to roll
// back beyond the repo's own transaction.
export function snapshotSameCase(caseId: string, captureIds: string[]): Capture[] {
  const rows = captureRepo.getCapturesByIds([...new Set(captureIds)])
  const crossCase = rows.filter((c) => c.caseId !== caseId).map((c) => c.id)
  if (crossCase.length > 0) {
    throw new IpcFailure(
      'Capture ids belong to a different case: ' + crossCase.join(', '),
      'BATCH_CROSS_CASE'
    )
  }
  return rows
}

// The pooled-row batches take a plain id list; the same shape and size rule
// as the capture batches, so a malformed payload never reaches the pool.
export function validateIds(ids: unknown): string[] {
  if (
    !Array.isArray(ids) ||
    ids.length > MAX_BATCH_CAPTURE_IDS ||
    !ids.every((id) => typeof id === 'string')
  ) {
    throw new IpcFailure('Invalid id list', 'INVALID_BATCH_PAYLOAD')
  }
  return ids
}
