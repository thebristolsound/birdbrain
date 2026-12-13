import type { SessionStateEvent } from '@shared/ipc'
import * as caseRepo from '@main/services/db/caseRepo'
import type { SessionService } from '@main/services/session'
import { IpcFailure } from '@main/ipcWrap'
import type { IpcHandlers } from '@main/ipc/handlers'

export interface SessionPorts {
  sessionService: Pick<SessionService, 'snapshot' | 'activateCase' | 'start' | 'stop'>
}

type SessionChannel = 'session:snapshot' | 'session:activateCase' | 'session:start' | 'session:stop'

// The extension drives sessions over HTTP; these are the renderer's equivalent,
// backed by the same service instance.
export function sessionHandlers({ sessionService }: SessionPorts): IpcHandlers<SessionChannel> {
  const sessionSnapshot = (): SessionStateEvent => {
    const { sessionActive, activeCaseId, captureCount } = sessionService.snapshot()
    return { sessionActive, activeCaseId, captureCount }
  }

  return {
    'session:snapshot': () => sessionSnapshot(),

    'session:activateCase': (_, caseId) => {
      if (!caseRepo.getCase(caseId)) throw new IpcFailure('Case not found', 'NOT_FOUND')
      sessionService.activateCase(caseId)
      return sessionSnapshot()
    },

    'session:start': () => {
      if (!sessionService.snapshot().activeCaseId) {
        throw new IpcFailure('No active case selected', 'NO_ACTIVE_CASE')
      }
      sessionService.start()
      return sessionSnapshot()
    },

    'session:stop': () => {
      sessionService.stop()
      return sessionSnapshot()
    }
  }
}
