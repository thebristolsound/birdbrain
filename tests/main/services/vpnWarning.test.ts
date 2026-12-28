import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { mkdtempSync, rmSync } from 'fs'
import { join } from 'path'
import { tmpdir } from 'os'
import type { NetworkIdentity, NetworkReading } from '@main/services/vpnDetection'
import type { EgressSetting } from '@shared/types'

const detectNetwork = vi.hoisted(() => vi.fn())
vi.mock('@main/services/vpnDetection', () => ({ detectNetwork }))

import {
  createVpnWarningService,
  networkHash,
  type VpnWarningDeps
} from '@main/services/vpnWarning'
import { getSettings, initSettings, updateSettings } from '@main/services/settings'

const HOME: NetworkIdentity = { name: 'Example Network', routerMac: '00:00:5e:00:53:02' }
const CAFE: NetworkIdentity = { name: 'Cafe', routerMac: '00:00:5e:00:53:03' }

function harness(initial: NetworkReading = { vpnSeen: false, network: HOME }) {
  const state = {
    reading: initial,
    egress: 'direct' as EgressSetting['kind'],
    muted: [] as string[]
  }
  const deps: VpnWarningDeps = {
    detect: vi.fn(async () => state.reading),
    egressKind: () => state.egress,
    mutedNetworks: () => state.muted,
    muteNetwork: vi.fn((hash: string) => {
      state.muted.push(hash)
    }),
    unmuteNetwork: vi.fn((hash: string) => {
      state.muted = state.muted.filter((muted) => muted !== hash)
    })
  }
  return { state, deps, service: createVpnWarningService(deps) }
}

describe('networkHash', () => {
  // Known answer: SHA-256 of the JSON array [name, routerMac]. A change to the input shape
  // would move every muted network's hash, and every muted network would warn again.
  it('hashes the network name and the router address', () => {
    expect(networkHash(HOME)).toBe(
      'ba8e1be531cb8b1d61963ffcc7ea006d1222cbb0989d558fb1b0064a748f6c2c'
    )
    expect(networkHash({ ...HOME, name: '' })).not.toBe(networkHash(HOME))
    expect(networkHash({ ...HOME, routerMac: CAFE.routerMac })).not.toBe(networkHash(HOME))
  })
})

describe('the VPN warning', () => {
  it('warns on the first contact in a Case, not the second, and again in a new Case', async () => {
    const { service } = harness()
    expect(await service.check('case-a', 'site')).toEqual({
      caseId: 'case-a',
      warn: true,
      canMute: true,
      network: networkHash(HOME)
    })
    service.answer('case-a', 'site', 'continue')
    expect(await service.check('case-a', 'site')).toMatchObject({ warn: false })
    expect(await service.check('case-b', 'site')).toMatchObject({ warn: true })
  })

  // ADR-0032 rule 3: the session warning carries its own caveat, so a site warning in the
  // Case does not use it up, nor the other way round.
  it('warns on the first Capture Session start in a Case apart from its site warning', async () => {
    const { service } = harness()
    await service.check('case-a', 'site')
    service.answer('case-a', 'site', 'continue')
    expect(await service.check('case-a', 'session')).toEqual({
      caseId: 'case-a',
      warn: true,
      canMute: true,
      network: networkHash(HOME)
    })
    service.answer('case-a', 'session', 'continue')
    expect(await service.check('case-a', 'session')).toMatchObject({ warn: false })

    await service.check('case-b', 'session')
    service.answer('case-b', 'session', 'continue')
    expect(await service.check('case-b', 'site')).toMatchObject({ warn: true })
  })

  it('mutes the network from a session warning for both occasions', async () => {
    const { deps, service } = harness()
    await service.check('case-a', 'session')
    service.answer('case-a', 'session', 'mute-network')
    expect(deps.muteNetwork).toHaveBeenCalledWith(networkHash(HOME))
    expect(await service.check('case-a', 'site')).toMatchObject({ warn: false })
  })

  it('warns again in a Case whose warning was not answered', async () => {
    const { service } = harness()
    expect(await service.check('case-a', 'site')).toMatchObject({ warn: true })
    expect(await service.check('case-a', 'site')).toMatchObject({ warn: true })
  })

  it('stops warning on a muted network, and warns on a different one', async () => {
    const { state, deps, service } = harness()
    await service.check('case-a', 'site')
    service.answer('case-a', 'site', 'mute-network')
    expect(deps.muteNetwork).toHaveBeenCalledWith(networkHash(HOME))
    expect(await service.check('case-b', 'site')).toMatchObject({ warn: false })

    state.reading = { vpnSeen: false, network: CAFE }
    expect(await service.check('case-b', 'site')).toMatchObject({ warn: true, canMute: true })
  })

  it('mutes the network the warning was raised on, even after a move', async () => {
    const { state, deps, service } = harness()
    await service.check('case-a', 'site')
    state.reading = { vpnSeen: false, network: CAFE }
    service.answer('case-a', 'site', 'mute-network')
    expect(deps.muteNetwork).toHaveBeenCalledWith(networkHash(HOME))
  })

  it('mutes when the answer names the network the warning was raised on', async () => {
    const { deps, service } = harness()
    const { network } = await service.check('case-a', 'session')
    service.answer('case-a', 'session', 'mute-network', network)
    expect(deps.muteNetwork).toHaveBeenCalledExactlyOnceWith(networkHash(HOME))
  })

  // Two surfaces can check the same Case and occasion. The later check replaces the network
  // held for the warning, so an answer from the earlier one must not mute it.
  it('mutes nothing when a later check moved the warning to another network', async () => {
    const { state, deps, service } = harness()
    const shown = await service.check('case-a', 'session')
    state.reading = { vpnSeen: false, network: CAFE }
    expect(await service.check('case-a', 'session')).toMatchObject({
      warn: true,
      network: networkHash(CAFE)
    })
    service.answer('case-a', 'session', 'mute-network', shown.network)
    expect(deps.muteNetwork).not.toHaveBeenCalled()
    // The answer still counts as the Operator going ahead in this Case.
    expect(await service.check('case-a', 'session')).toMatchObject({ warn: false })
  })

  it('cannot mute a network whose router address was not read', async () => {
    const { deps, service } = harness({ vpnSeen: false, network: null })
    expect(await service.check('case-a', 'site')).toEqual({
      caseId: 'case-a',
      warn: true,
      canMute: false
    })
    service.answer('case-a', 'site', 'mute-network')
    expect(deps.muteNetwork).not.toHaveBeenCalled()
    expect(await service.check('case-a', 'site')).toMatchObject({ warn: false })
  })

  it('does not warn while a VPN is seen', async () => {
    const { service } = harness({ vpnSeen: true, network: null })
    expect(await service.check('case-a', 'site')).toEqual({
      caseId: 'case-a',
      warn: false,
      canMute: false
    })
  })

  it('does not warn, or read the route, while the Egress is a Proxy or Tor', async () => {
    const { state, deps, service } = harness()
    for (const kind of ['proxy', 'tor'] as const) {
      state.egress = kind
      expect(await service.check('case-a', 'site')).toMatchObject({ warn: false })
    }
    expect(deps.detect).not.toHaveBeenCalled()
  })

  it('reports whether a VPN is seen, sharing one read between callers', async () => {
    const { deps, service } = harness({ vpnSeen: true, network: null })
    const [status, check] = await Promise.all([service.status(), service.check('case-a', 'site')])
    expect(status).toEqual({ vpnSeen: true })
    expect(check).toMatchObject({ warn: false })
    expect(deps.detect).toHaveBeenCalledTimes(1)
    await service.status()
    expect(deps.detect).toHaveBeenCalledTimes(2)
  })
})

// The popup withdraws an answer whose press sent nothing (#2428).
describe('withdrawing an answer', () => {
  const HOME_HASH = networkHash(HOME)
  type Service = ReturnType<typeof harness>['service']

  async function answerIn(
    service: Service,
    caseId: string,
    choice: 'continue' | 'mute-network',
    answerId?: string
  ): Promise<boolean> {
    await service.check(caseId, 'site')
    return service.answer(caseId, 'site', choice, undefined, answerId)
  }

  it('warns again in the Case', async () => {
    const { service } = harness()
    expect(await answerIn(service, 'case-a', 'continue', 'one')).toBe(true)
    expect(await service.check('case-a', 'site')).toMatchObject({ warn: false })
    service.withdraw('one')
    expect(await service.check('case-a', 'site')).toMatchObject({ warn: true })
    service.withdraw('one')
    expect(await service.check('case-a', 'site')).toMatchObject({ warn: true })
  })

  it.each(['continue', 'mute-network'] as const)(
    'records nothing for a %s answer that arrives after its withdrawal',
    async (choice) => {
      const { deps, service } = harness()
      service.withdraw('one')
      expect(await answerIn(service, 'case-a', choice, 'one')).toBe(false)
      expect(deps.muteNetwork).not.toHaveBeenCalled()
      expect(await service.check('case-a', 'site')).toMatchObject({ warn: true })
    }
  )

  it('lifts the mute it asked for', async () => {
    const { state, service } = harness()
    await answerIn(service, 'case-a', 'mute-network', 'one')
    expect(state.muted).toEqual([HOME_HASH])
    service.withdraw('one')
    expect(state.muted).toEqual([])
    expect(await service.check('case-a', 'site')).toMatchObject({ warn: true })
  })

  it('leaves a network muted that was muted before the answer', async () => {
    const { state, deps, service } = harness()
    await service.check('case-a', 'site')
    state.muted = [HOME_HASH]
    service.answer('case-a', 'site', 'mute-network', undefined, 'one')
    service.withdraw('one')
    expect(deps.unmuteNetwork).not.toHaveBeenCalled()
    expect(state.muted).toContain(HOME_HASH)
  })

  it.each<[string, Array<string | undefined>]>([
    ['another press', ['one', 'two']],
    ["the app's own window", ['one', undefined]],
    ['another press made first', ['two', 'one']],
    ["the app's own window made first", [undefined, 'one']]
  ])('keeps the Case quiet for an answer from %s', async (_from, [first, second]) => {
    const { service } = harness()
    await answerIn(service, 'case-a', 'continue', first)
    service.answer('case-a', 'site', 'continue', undefined, second)
    service.withdraw('one')
    expect(await service.check('case-a', 'site')).toMatchObject({ warn: false })
  })

  it.each([
    ['another press', 'two'],
    ["the app's own window", undefined]
  ])('keeps a mute that %s also asked for', async (_from, other) => {
    const { state, deps, service } = harness()
    await service.check('case-a', 'site')
    await service.check('case-b', 'site')
    service.answer('case-a', 'site', 'mute-network', undefined, 'one')
    service.answer('case-b', 'site', 'mute-network', undefined, other)
    service.withdraw('one')
    expect(deps.unmuteNetwork).not.toHaveBeenCalled()
    expect(state.muted).toContain(HOME_HASH)
    if (other) {
      service.withdraw(other)
      expect(state.muted).toEqual([])
    }
  })

  // The popup's warning and the app's own are open for one Case, and both are answered.
  it.each([
    ['after', ['answer', 'withdraw']],
    ['before', ['withdraw', 'answer']]
  ])(
    "keeps the mute of the app's warning when the popup's is withdrawn %s it",
    async (_when, steps) => {
      const { state, service } = harness()
      const { network } = await service.check('case-a', 'site')
      await service.check('case-a', 'site')
      service.answer('case-a', 'site', 'mute-network', network, 'one')
      for (const step of steps) {
        if (step === 'withdraw') service.withdraw('one')
        else service.answer('case-a', 'site', 'mute-network', network)
      }
      expect(state.muted).toContain(HOME_HASH)
      expect(await service.check('case-b', 'site')).toMatchObject({ warn: false })
    }
  )

  it("keeps the mute of the app's warning after the popup's Continue", async () => {
    const { state, service } = harness()
    const { network } = await service.check('case-a', 'site')
    await service.check('case-a', 'site')
    service.answer('case-a', 'site', 'continue', undefined, 'one')
    service.answer('case-a', 'site', 'mute-network', network)
    expect(state.muted).toContain(HOME_HASH)
    expect(await service.check('case-b', 'site')).toMatchObject({ warn: false })
  })

  it('leaves the session answer of the Case', async () => {
    const { service } = harness()
    await answerIn(service, 'case-a', 'continue', 'site-answer')
    await service.check('case-a', 'session')
    service.answer('case-a', 'session', 'continue', undefined, 'session-answer')
    service.withdraw('site-answer')
    expect(await service.check('case-a', 'site')).toMatchObject({ warn: true })
    expect(await service.check('case-a', 'session')).toMatchObject({ warn: false })
  })

  it('can be tried again after the mute could not be lifted', async () => {
    const { state, deps, service } = harness()
    await answerIn(service, 'case-a', 'mute-network', 'one')
    vi.mocked(deps.unmuteNetwork).mockImplementationOnce(() => {
      throw new Error('disk full')
    })
    expect(() => service.withdraw('one')).toThrow('disk full')
    expect(state.muted).toEqual([HOME_HASH])
    service.withdraw('one')
    expect(state.muted).toEqual([])
    expect(await service.check('case-a', 'site')).toMatchObject({ warn: true })
  })

  // Resetting the settings empties the list while the app runs.
  it('lifts a mute made after the list was emptied', async () => {
    const { state, service } = harness()
    await answerIn(service, 'case-a', 'mute-network', 'one')
    state.muted = []
    await answerIn(service, 'case-b', 'mute-network', 'two')
    expect(state.muted).toEqual([HOME_HASH])
    service.withdraw('two')
    expect(state.muted).toEqual([])
  })
})

describe('the VPN warning on the installed settings', () => {
  let dir = ''

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'birdbrain-vpn-warning-'))
    initSettings(dir)
    detectNetwork.mockResolvedValue({ vpnSeen: false, network: HOME })
  })

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true })
  })

  it('keeps the muted network in settings, once, as its hash alone', async () => {
    const service = createVpnWarningService()
    // Two warnings open on one network, both answered with the mute.
    await service.check('case-a', 'site')
    await service.check('case-b', 'site')
    service.answer('case-a', 'site', 'mute-network')
    service.answer('case-b', 'site', 'mute-network')
    expect(getSettings().vpnWarningMutedNetworks).toEqual([networkHash(HOME)])
    expect(await service.check('case-c', 'site')).toMatchObject({ warn: false })
  })

  it('takes only its own network out of settings when a mute is withdrawn', async () => {
    const service = createVpnWarningService()
    updateSettings({ vpnWarningMutedNetworks: [networkHash(CAFE)] })
    await service.check('case-a', 'site')
    service.answer('case-a', 'site', 'mute-network', undefined, 'one')
    expect(getSettings().vpnWarningMutedNetworks).toEqual([networkHash(CAFE), networkHash(HOME)])
    service.withdraw('one')
    expect(getSettings().vpnWarningMutedNetworks).toEqual([networkHash(CAFE)])
    expect(await service.check('case-a', 'site')).toMatchObject({ warn: true })
  })

  it('reads the Egress from settings', async () => {
    updateSettings({ egress: { kind: 'tor', proxyUrl: 'socks5://127.0.0.1:9150', label: '' } })
    const service = createVpnWarningService()
    expect(await service.check('case-a', 'site')).toMatchObject({ warn: false })
  })
})
