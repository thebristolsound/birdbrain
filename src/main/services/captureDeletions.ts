import type { CaptureDeletion } from '@shared/types'
import { defaultCaptureStore, type CaptureStore } from '@main/services/captureStore'
import { readChainFileSnapshots, readManifestSnapshot } from '@main/services/manifest'
import { storedEntries } from '@main/services/sharing/entryAcceptance'

// Who deleted each Capture of a Case, and when, for Notes to say so beside a pin note it kept
// (#2540). Read from the signed `deletion` entries of this installation's chain and of every
// member chain stored beside it; lineage chains belong to other Cases and are not read. Display
// only: nothing here writes, and a chain that cannot be read gives no names rather than failing
// the list.
export function captureDeletions(
  caseId: string,
  store: CaptureStore = defaultCaptureStore
): CaptureDeletion[] {
  const caseDir = store.caseDir(caseId)
  const entries: Array<Record<string, unknown>> = [...readManifestSnapshot(caseDir).entries]
  for (const chain of readChainFileSnapshots(caseDir)) {
    if (chain.sourceCaseId !== undefined) continue
    entries.push(...(storedEntries(chain.jsonl) as Array<Record<string, unknown>>))
  }
  const found = new Map<string, CaptureDeletion>()
  for (const { type, captureId, caseId: entryCase, operatorName, timestamp } of entries) {
    if (type !== 'deletion' || entryCase !== caseId) continue
    if (typeof captureId !== 'string' || typeof timestamp !== 'string') continue
    // The first record of a deletion is the one that took the Capture out.
    if (found.has(captureId)) continue
    found.set(captureId, {
      captureId,
      operatorName: typeof operatorName === 'string' ? operatorName : '',
      timestamp
    })
  }
  return [...found.values()]
}
