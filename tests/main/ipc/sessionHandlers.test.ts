import { beforeEach, describe, expect, it, vi } from 'vitest'
import { IpcFailure } from '@main/ipcWrap'
import type { IpcCaller } from '@main/ipc/handlers'
import { createSessionService } from '@main/services/session'

const getCase = vi.hoisted(() => vi.fn())
vi.mock('@main/services/db/caseRepo', () => ({ getCase }))

const { sessionHandlers } = await import('@main/ipc/sessionHandlers')

const caller: IpcCaller = { send: vi.fn() }

function setup() {
  const sessionService = createSessionService()
  const handlers = sessionHandlers({ sessionService })
  return { sessionService, handlers }
}

describe('sessionHandlers', () => {
  beforeEach(() => {
    getCase.mockReset()
    getCase.mockReturnValue({ id: 'case-1', name: 'Harbor' })
  })

  it('reports an empty snapshot before anything is activated', () => {
    const { handlers } = setup()

    expect(handlers['session:snapshot'](caller)).toEqual({
      sessionActive: false,
      activeCaseId: null,
      captureCount: 0
    })
  })

  it('activates a Case and reflects it in the snapshot', () => {
    const { handlers } = setup()

    expect(handlers['session:activateCase'](caller, 'case-1')).toMatchObject({
      activeCaseId: 'case-1'
    })
    expect(handlers['session:snapshot'](caller)).toMatchObject({
      activeCaseId: 'case-1'
    })
  })

  // Opening another Case in the app while a launched browser pins the Active Case still works, and
  // says nothing: only the popup is told of the refusal (#2337).
  it('answers the pinned Case, with no failure, when a launched browser refuses the switch', () => {
    const { sessionService, handlers } = setup()
    handlers['session:activateCase'](caller, 'case-1')
    sessionService.pinActiveCase()

    expect(handlers['session:activateCase'](caller, 'case-2')).toEqual({
      sessionActive: false,
      activeCaseId: 'case-1',
      captureCount: 0
    })
  })

  it('rejects activating a Case that does not exist', () => {
    const { handlers } = setup()
    getCase.mockReturnValueOnce(undefined)

    expect(() => handlers['session:activateCase'](caller, 'nope')).toThrow(IpcFailure)
    try {
      getCase.mockReturnValueOnce(undefined)
      handlers['session:activateCase'](caller, 'nope')
    } catch (err) {
      expect(err).toMatchObject({ message: 'Case not found', code: 'NOT_FOUND' })
    }
  })

  it('refuses to start without an Active Case', () => {
    const { handlers } = setup()

    expect(() => handlers['session:start'](caller)).toThrow(IpcFailure)
    try {
      handlers['session:start'](caller)
    } catch (err) {
      expect(err).toMatchObject({ message: 'No active case selected', code: 'NO_ACTIVE_CASE' })
    }
  })

  it('starts and stops a Capture Session', () => {
    const { handlers } = setup()
    handlers['session:activateCase'](caller, 'case-1')

    expect(handlers['session:start'](caller)).toMatchObject({ sessionActive: true })
    expect(handlers['session:stop'](caller)).toMatchObject({ sessionActive: false })
  })

  it('shares one session instance with external readers', () => {
    const { sessionService, handlers } = setup()
    handlers['session:activateCase'](caller, 'case-1')

    expect(sessionService.snapshot().activeCaseId).toBe('case-1')
  })
})
