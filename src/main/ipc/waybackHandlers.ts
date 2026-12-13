import { captureLinkBlockReason } from '@shared/localAddress'
import { confirmedBatchRefusal, WAYBACK_LINK_BATCH_CAP } from '@shared/waybackLinkBatch'
import type { LookupWaybackLinkParams, LookupWaybackLinksParams } from '@shared/ipc'
import * as captureRepo from '@main/services/db/captureRepo'
import * as waybackRefRepo from '@main/services/db/waybackRefRepo'
import { currentEgress, egressFetch } from '@main/services/egress'
import { isPersistableSnapshot, lookupSnapshots } from '@main/services/waybackMachine'
import {
  egressRouteMatches,
  lookupLinkSnapshots,
  runLinkBatch
} from '@main/services/waybackLinkCheck'
import { IpcFailure } from '@main/ipcWrap'
import type { IpcHandlers } from '@main/ipc/handlers'

type WaybackChannel =
  | 'wayback:lookup'
  | 'wayback:lookupLink'
  | 'wayback:lookupLinks'
  | 'wayback:cancelLookupLinks'
  | 'wayback:list'
  | 'wayback:listForCase'
  | 'wayback:pin'
  | 'wayback:unpin'

export function waybackHandlers(): IpcHandlers<WaybackChannel> {
  // Every listed link of a stored page (#1738), one batch at a time, so archive.org never
  // sees two batches' requests interleaved. Main takes the list the confirmation showed
  // and sends it whole or not at all (`confirmedBatchRefusal`); the Egress must still be
  // the route the Operator confirmed, and the window that asked must still be there.
  let linkBatch: { captureId: string; controller: AbortController } | null = null

  return {
    'wayback:lookup': async (_, captureId) => {
      const capture = captureRepo.getCapture(captureId)
      if (!capture) throw new IpcFailure('Capture not found', 'NOT_FOUND')
      try {
        // The lookup follows the Egress (ADR-0032); through a stopped proxy it fails here.
        return await lookupSnapshots(capture.url, capture.timestamp, { fetchImpl: egressFetch })
      } catch (err) {
        throw new IpcFailure(
          err instanceof Error ? err.message : 'Wayback lookup failed',
          'WAYBACK_LOOKUP_FAILED'
        )
      }
    },

    // A link in a stored page (#1737). Each lookup discloses the address to archive.org, so
    // main refuses here what the link menu refuses, by the same rule, before any request.
    // The stored page's capture time is the moment the snapshots are ranked against.
    'wayback:lookupLink': async (_, params) => {
      const p = params as Partial<LookupWaybackLinkParams> | null | undefined
      if (!p || typeof p.captureId !== 'string' || typeof p.url !== 'string') {
        throw new IpcFailure('Invalid Wayback link payload', 'INVALID_WAYBACK_LINK_PAYLOAD')
      }
      const capture = captureRepo.getCapture(p.captureId)
      if (!capture) throw new IpcFailure('Capture not found', 'NOT_FOUND')
      const refused = captureLinkBlockReason(p.url)
      if (refused) throw new IpcFailure(refused, 'WAYBACK_LINK_REFUSED')
      try {
        return await lookupLinkSnapshots(p.url, capture.timestamp, egressFetch)
      } catch (err) {
        throw new IpcFailure(
          err instanceof Error ? err.message : 'Wayback lookup failed',
          'WAYBACK_LOOKUP_FAILED'
        )
      }
    },

    'wayback:lookupLinks': async (caller, params) => {
      const p = params as Partial<LookupWaybackLinksParams> | null | undefined
      if (
        !p ||
        typeof p.captureId !== 'string' ||
        !Array.isArray(p.urls) ||
        typeof p.egress !== 'object' ||
        p.egress === null
      ) {
        throw new IpcFailure('Invalid Wayback batch payload', 'INVALID_WAYBACK_LINK_PAYLOAD')
      }
      // Bounded before any entry is read.
      if (p.urls.length > WAYBACK_LINK_BATCH_CAP) {
        throw new IpcFailure(
          `A Wayback batch sends at most ${WAYBACK_LINK_BATCH_CAP} addresses`,
          'WAYBACK_BATCH_TOO_LARGE'
        )
      }
      if (!p.urls.every((url) => typeof url === 'string')) {
        throw new IpcFailure('Invalid Wayback batch payload', 'INVALID_WAYBACK_LINK_PAYLOAD')
      }
      const { captureId, urls, egress } = p as LookupWaybackLinksParams
      const refused = confirmedBatchRefusal(urls)
      if (refused) throw new IpcFailure(refused, 'WAYBACK_LINK_REFUSED')
      const capture = captureRepo.getCapture(captureId)
      if (!capture) throw new IpcFailure('Capture not found', 'NOT_FOUND')
      if (linkBatch) {
        throw new IpcFailure('A Wayback batch is already running', 'WAYBACK_BATCH_RUNNING')
      }
      const routeHolds = () => egressRouteMatches(currentEgress(), egress)
      if (!routeHolds()) {
        throw new IpcFailure(
          'The Egress setting is not the route you confirmed, so nothing was sent',
          'WAYBACK_EGRESS_CHANGED'
        )
      }
      const controller = new AbortController()
      linkBatch = { captureId, controller }
      // The Cancel control lives in the window that asked. When that window closes, crashes
      // or loads a new document, nothing is left on screen to stop the batch, so it stops.
      const unwatch = caller.onLeave?.(() => controller.abort()) ?? (() => {})
      try {
        return await runLinkBatch({
          urls,
          pageCapturedAt: capture.timestamp,
          fetchImpl: egressFetch,
          signal: controller.signal,
          routeHolds,
          onUpdate: (update) => {
            caller.send('event:waybackLinkProgress', { captureId, ...update })
          }
        })
      } finally {
        unwatch()
        linkBatch = null
      }
    },

    'wayback:cancelLookupLinks': (_, captureId) => {
      if (linkBatch?.captureId !== captureId) return false
      linkBatch.controller.abort()
      return true
    },

    'wayback:list': (_, captureId) => waybackRefRepo.listWaybackRefs(captureId),

    'wayback:listForCase': (_, caseId) => waybackRefRepo.listWaybackRefsForCase(caseId),

    'wayback:pin': async (_, params) => {
      const capture = captureRepo.getCapture(params.captureId)
      if (!capture) throw new IpcFailure('Capture not found', 'NOT_FOUND')
      // The snapshot/checkedAt provenance arrives over IPC from the renderer.
      // Reject malformed or internally-inconsistent input before persisting so a
      // buggy renderer can't pin a forged reference. (No re-lookup: a pin must not
      // disclose the URL to archive.org.)
      if (!isPersistableSnapshot(params.snapshot, params.checkedAt)) {
        throw new IpcFailure('Invalid Wayback snapshot', 'WAYBACK_INVALID_SNAPSHOT')
      }
      return waybackRefRepo.createWaybackRef({
        captureId: params.captureId,
        snapshot: params.snapshot,
        checkedAt: params.checkedAt
      })
    },

    'wayback:unpin': async (_, refId) => waybackRefRepo.deleteWaybackRef(refId)
  }
}
