import type { PairingService } from '@main/services/companionPairing'
import type { IpcHandlers } from '@main/ipc/handlers'

export interface PairingPorts {
  pairing: Pick<PairingService, 'state' | 'showCode' | 'remove'>
}

type PairingChannel = 'pairing:state' | 'pairing:showCode' | 'pairing:remove'

export function pairingHandlers({ pairing }: PairingPorts): IpcHandlers<PairingChannel> {
  return {
    'pairing:state': () => pairing.state(),
    'pairing:showCode': () => pairing.showCode(),
    'pairing:remove': (_, id) => pairing.remove(id)
  }
}
