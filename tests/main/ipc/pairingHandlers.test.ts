import { describe, expect, it, vi } from 'vitest'
import { pairingHandlers } from '@main/ipc/pairingHandlers'
import type { IpcCaller } from '@main/ipc/handlers'
import { createPairingService } from '@main/services/companionPairing'
import { openCompanionSession, pairCompanion } from '../../helpers/companionPairing'

const caller: IpcCaller = { send: vi.fn() }

describe('pairingHandlers', () => {
  it('shows a code, lists the browser that used it, and removes it', async () => {
    const pairing = createPairingService()
    const handlers = pairingHandlers({ pairing })
    const shown = await handlers['pairing:showCode'](caller)
    const companion = await pairCompanion(pairing, shown.code?.digits ?? '')
    if (!companion) throw new Error('The app refused the code')

    const listed = await handlers['pairing:state'](caller)
    expect(listed.pairings.map(({ id }) => id)).toEqual([companion.pairingId])
    // The renderer never holds what a browser proves itself with.
    expect(JSON.stringify(listed)).not.toContain(companion.secret)

    expect((await handlers['pairing:remove'](caller, companion.pairingId)).pairings).toEqual([])
    expect(await openCompanionSession(pairing, companion)).toBeNull()
  })
})
