import { beforeEach, describe, expect, it, vi } from 'vitest'
import { IpcFailure } from '@main/ipcWrap'
import type { IpcCaller } from '@main/ipc/handlers'
import { SharingError } from '@main/services/sharing/errors'

const caseRepo = vi.hoisted(() => ({ getCase: vi.fn() }))
const getSyncState = vi.hoisted(() => vi.fn())
const isSharingAvailable = vi.hoisted(() => vi.fn(() => true))
const setRelayUrl = vi.hoisted(() => vi.fn())

vi.mock('@main/services/db/caseRepo', () => caseRepo)
vi.mock('@main/services/sharing/syncState', () => ({ getSyncState }))
vi.mock('@main/services/sharing/irohTransport', () => ({ isSharingAvailable, setRelayUrl }))

const { sharingHandlers } = await import('@main/ipc/sharingHandlers')

const caller: IpcCaller = { send: vi.fn() }

describe('sharingHandlers', () => {
  function setup() {
    const sharingService = {
      createInvite: vi.fn(),
      cancelInvite: vi.fn(),
      readInvite: vi.fn(),
      joinCase: vi.fn(),
      approveJoin: vi.fn(),
      declineJoin: vi.fn(),
      revoke: vi.fn(),
      excludeExhibit: vi.fn(),
      syncNow: vi.fn(),
      getMembers: vi.fn()
    }
    const handlers = sharingHandlers({ sharingService })
    return { sharingService, handlers }
  }

  beforeEach(() => {
    vi.clearAllMocks()
    caseRepo.getCase.mockReturnValue({ id: 'case-1' })
  })

  it('requires an existing Case for case-scoped sharing channels', () => {
    const { sharingService, handlers } = setup()
    caseRepo.getCase.mockReturnValue(undefined)

    expect(() => handlers['sharing:createInvite'](caller, 'missing')).toThrow(IpcFailure)
    expect(() => handlers['sharing:syncNow'](caller, 'missing')).toThrow(IpcFailure)
    expect(sharingService.createInvite).not.toHaveBeenCalled()
    expect(sharingService.syncNow).not.toHaveBeenCalled()
  })

  it('maps SharingError into a structured IpcFailure with its code', async () => {
    const { sharingService, handlers } = setup()
    sharingService.readInvite.mockRejectedValueOnce(
      new SharingError('invite-malformed', 'Bad invite')
    )

    await expect(handlers['sharing:readInvite'](caller, 'bad')).rejects.toMatchObject({
      message: 'Bad invite',
      code: 'invite-malformed'
    })
  })

  it('forwards availability, sync state, and relay URL updates', async () => {
    const { handlers } = setup()
    getSyncState.mockReturnValueOnce({ role: 'owner' })
    setRelayUrl.mockResolvedValueOnce(undefined)

    expect(handlers['sharing:getSyncState'](caller, 'case-1')).toEqual({ role: 'owner' })
    expect(handlers['sharing:isAvailable'](caller)).toBe(true)
    await handlers['sharing:setRelayUrl'](caller, 'https://relay.example/')
    expect(setRelayUrl).toHaveBeenCalledWith('https://relay.example/')
  })
})
