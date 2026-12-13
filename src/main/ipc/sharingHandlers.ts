import * as caseRepo from '@main/services/db/caseRepo'
import { getSyncState } from '@main/services/sharing/syncState'
import { SharingError } from '@main/services/sharing/errors'
import { isSharingAvailable, setRelayUrl } from '@main/services/sharing/irohTransport'
import type { SharingService } from '@main/services/sharing/sharingService'
import { IpcFailure } from '@main/ipcWrap'
import type { IpcHandlers } from '@main/ipc/handlers'

export interface SharingPorts {
  sharingService: Pick<
    SharingService,
    | 'createInvite'
    | 'cancelInvite'
    | 'readInvite'
    | 'joinCase'
    | 'approveJoin'
    | 'declineJoin'
    | 'revoke'
    | 'excludeExhibit'
    | 'syncNow'
    | 'getMembers'
  >
}

type SharingChannel =
  | 'sharing:getSyncState'
  | 'sharing:createInvite'
  | 'sharing:cancelInvite'
  | 'sharing:readInvite'
  | 'sharing:join'
  | 'sharing:approveJoin'
  | 'sharing:declineJoin'
  | 'sharing:revoke'
  | 'sharing:excludeExhibit'
  | 'sharing:syncNow'
  | 'sharing:getMembers'
  | 'sharing:isAvailable'
  | 'sharing:setRelayUrl'

// Shared Cases (#1512, #1810, #1809). A SharingError becomes the structured
// refusal under its code, as the batch handlers do for BatchCrossCaseError;
// anything else is this installation's failure and surfaces as such.
async function sharing<T>(run: () => T | Promise<T>): Promise<T> {
  try {
    return await run()
  } catch (err) {
    if (err instanceof SharingError) throw new IpcFailure(err.message, err.code)
    throw err
  }
}

function existingCaseOrThrow(caseId: string): void {
  if (!caseRepo.getCase(caseId)) throw new IpcFailure('Case not found', 'NOT_FOUND')
}

export function sharingHandlers({ sharingService }: SharingPorts): IpcHandlers<SharingChannel> {
  return {
    'sharing:getSyncState': (_, caseId) => getSyncState(caseId),
    'sharing:createInvite': (_, caseId, ownerMemberCode) => {
      existingCaseOrThrow(caseId)
      return sharing(() => sharingService.createInvite(caseId, ownerMemberCode))
    },
    'sharing:cancelInvite': (_, caseId, inviteId) => {
      existingCaseOrThrow(caseId)
      return sharing(() => sharingService.cancelInvite(caseId, inviteId))
    },
    'sharing:readInvite': (_, invite) => sharing(() => sharingService.readInvite(invite)),
    'sharing:join': (_, invite) => sharing(() => sharingService.joinCase(invite)),
    'sharing:approveJoin': (_, caseId, requestId, memberCode) => {
      existingCaseOrThrow(caseId)
      return sharing(() => sharingService.approveJoin(caseId, requestId, memberCode))
    },
    'sharing:declineJoin': (_, caseId, requestId) => {
      existingCaseOrThrow(caseId)
      return sharing(() => sharingService.declineJoin(caseId, requestId))
    },
    'sharing:revoke': (_, caseId, installationId) => {
      existingCaseOrThrow(caseId)
      return sharing(() => sharingService.revoke(caseId, installationId))
    },
    'sharing:excludeExhibit': (_, caseId, exhibitId, reason) => {
      existingCaseOrThrow(caseId)
      return sharing(() => sharingService.excludeExhibit(caseId, exhibitId, reason))
    },
    'sharing:syncNow': (_, caseId) => {
      existingCaseOrThrow(caseId)
      return sharing(() => sharingService.syncNow(caseId))
    },
    'sharing:getMembers': (_, caseId) => {
      existingCaseOrThrow(caseId)
      return sharing(() => sharingService.getMembers(caseId))
    },
    'sharing:isAvailable': () => isSharingAvailable(),
    'sharing:setRelayUrl': (_, relayUrl) => sharing(() => setRelayUrl(relayUrl))
  }
}
