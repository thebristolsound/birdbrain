import { createHash } from 'crypto'
import { currentEgress } from '@main/services/egress'
import { getSettings, updateSettings } from '@main/services/settings'
import {
  detectNetwork,
  type NetworkIdentity,
  type NetworkReading
} from '@main/services/vpnDetection'
import type { VpnStatus, VpnWarningCheck, VpnWarningChoice, VpnWarningOccasion } from '@shared/ipc'
import type { EgressSetting } from '@shared/types'

// ADR-0032 rule 2: while the Egress is Direct and a VPN is not seen, the first contact with a
// site in each Case warns, and "stop warning on this network" ends that for the network. Rule
// 3: the first Capture Session start in each Case warns too, apart from the site warning. The
// warned Cases are held for this run only; the muted networks are kept in settings. Nothing
// here reaches a Manifest Entry or a capture row (rule 4).

/** "This network": a hash of its name and the router's hardware address. */
export function networkHash({ name, routerMac }: NetworkIdentity): string {
  return createHash('sha256')
    .update(JSON.stringify([name, routerMac]))
    .digest('hex')
}

export interface VpnWarningDeps {
  detect: () => Promise<NetworkReading>
  egressKind: () => EgressSetting['kind']
  mutedNetworks: () => string[]
  muteNetwork: (hash: string) => void
  unmuteNetwork: (hash: string) => void
}

const settingsDeps: VpnWarningDeps = {
  detect: () => detectNetwork(),
  egressKind: () => currentEgress().kind,
  mutedNetworks: () => getSettings().vpnWarningMutedNetworks,
  muteNetwork: (hash) => {
    const muted = getSettings().vpnWarningMutedNetworks
    if (!muted.includes(hash)) updateSettings({ vpnWarningMutedNetworks: [...muted, hash] })
  },
  unmuteNetwork: (hash) => {
    const muted = getSettings().vpnWarningMutedNetworks
    if (!muted.includes(hash)) return
    updateSettings({ vpnWarningMutedNetworks: muted.filter((held) => held !== hash) })
  }
}

export interface VpnWarningService {
  status(): Promise<VpnStatus>
  check(caseId: string, occasion: VpnWarningOccasion): Promise<VpnWarningCheck>
  /** True when the answer is recorded; false when its id was withdrawn before it arrived. */
  answer(
    caseId: string,
    occasion: VpnWarningOccasion,
    choice: VpnWarningChoice,
    shownNetwork?: string,
    answerId?: string
  ): boolean
  /** Takes back the one answer that carried this id, and the mute only it asked for (#2428). */
  withdraw(answerId: string): void
}

const warningKey = (caseId: string, occasion: VpnWarningOccasion): string => `${occasion}:${caseId}`

export function createVpnWarningService(deps: VpnWarningDeps = settingsDeps): VpnWarningService {
  // The answers that keep each warning quiet: the id of one from the popup, null for one without
  // an id, which nothing withdraws.
  const warned = new Map<string, Set<string | null>>()
  // The answers that muted each network in this run. A network muted before them, or by an
  // answer without an id, has no entry, so no withdrawal lifts its mute.
  const mutedBy = new Map<string, Set<string>>()
  // Kept so that an answer that arrives after its own withdrawal is not recorded.
  const withdrawn = new Set<string>()
  // The network each warning was last raised on, so the mute applies to the network the Operator
  // was warned about. Kept after an answer: the popup and the app's window can both show a
  // warning for one Case, and each answer counts.
  const raisedOn = new Map<string, string | null>()
  // One read at a time: the indicator's poll and a warning check share it.
  let reading: Promise<NetworkReading> | null = null

  function read(): Promise<NetworkReading> {
    reading ??= deps.detect().finally(() => {
      reading = null
    })
    return reading
  }

  function mute(hash: string, answerId: string | undefined): void {
    const mutedBefore = deps.mutedNetworks().includes(hash)
    deps.muteNetwork(hash)
    if (answerId === undefined) mutedBy.delete(hash)
    else if (mutedBefore) mutedBy.get(hash)?.add(answerId)
    else mutedBy.set(hash, new Set([answerId]))
  }

  return {
    async status() {
      const { vpnSeen } = await read()
      return { vpnSeen }
    },

    async check(caseId, occasion) {
      const quiet = { caseId, warn: false, canMute: false }
      const key = warningKey(caseId, occasion)
      if (deps.egressKind() !== 'direct' || warned.has(key)) return quiet
      const { vpnSeen, network } = await read()
      if (vpnSeen) return quiet
      const hash = network ? networkHash(network) : null
      if (hash && deps.mutedNetworks().includes(hash)) return quiet
      raisedOn.set(key, hash)
      return { caseId, warn: true, canMute: hash !== null, ...(hash ? { network: hash } : {}) }
    },

    answer(caseId, occasion, choice, shownNetwork, answerId) {
      if (answerId !== undefined && withdrawn.has(answerId)) return false
      const key = warningKey(caseId, occasion)
      warned.set(key, (warned.get(key) ?? new Set()).add(answerId ?? null))
      const hash = raisedOn.get(key)
      // A later check for the same Case and occasion may have replaced the network held here.
      const shown = shownNetwork === undefined || shownNetwork === hash
      if (choice === 'mute-network' && hash && shown) mute(hash, answerId)
      return true
    },

    withdraw(answerId) {
      withdrawn.add(answerId)
      for (const [hash, answers] of mutedBy) {
        if (!answers.has(answerId)) continue
        // Lifted before the entry goes, so a settings write that throws can be tried again.
        if (answers.size === 1) deps.unmuteNetwork(hash)
        answers.delete(answerId)
        if (answers.size === 0) mutedBy.delete(hash)
      }
      for (const [key, answers] of warned) {
        if (answers.delete(answerId) && answers.size === 0) warned.delete(key)
      }
    }
  }
}
