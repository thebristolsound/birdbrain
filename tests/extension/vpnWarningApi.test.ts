// The popup's two calls for the VPN warning (#2060). The popup test mocks this module and the
// server test posts to the routes directly, so this is what ties the two to one path and shape.
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { BASE_URL, answerVpnWarning, checkVpnWarning } from '@extension/utils/api'

const TOKEN = 'vpn-route-token'
const CHECK = { caseId: 'case-a', warn: true, canMute: true, network: 'net-1' }

let requests: Array<{ url: string; init?: RequestInit }> = []

beforeEach(() => {
  requests = []
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string, init?: RequestInit) => {
      requests.push({ url, init })
      const bodies: Record<string, unknown> = {
        [`${BASE_URL}/api/status`]: { running: true, serverToken: TOKEN },
        [`${BASE_URL}/api/vpn-warning/check`]: CHECK,
        [`${BASE_URL}/api/vpn-warning/answer`]: { ok: true }
      }
      const body = bodies[url]
      return { ok: true, status: 200, statusText: 'OK', json: async () => body } as Response
    })
  )
})

afterEach(() => {
  vi.unstubAllGlobals()
})

const posted = (path: string) => requests.find(({ url }) => url === `${BASE_URL}${path}`)

describe('the VPN warning calls', () => {
  it('asks whether the warning is due for a case, with the token', async () => {
    expect(await checkVpnWarning('case-a')).toEqual(CHECK)

    const sent = posted('/api/vpn-warning/check')
    expect(sent?.init?.method).toBe('POST')
    expect(JSON.parse(sent?.init?.body as string)).toEqual({ caseId: 'case-a' })
    expect((sent?.init?.headers as Record<string, string>)['X-Birdbrain-Token']).toBe(TOKEN)
  })

  it('records the choice with the network the warning named', async () => {
    const answer = { caseId: 'case-a', choice: 'mute-network' as const, network: 'net-1' }
    expect(await answerVpnWarning(answer)).toEqual({ ok: true })

    const sent = posted('/api/vpn-warning/answer')
    expect(sent?.init?.method).toBe('POST')
    expect(JSON.parse(sent?.init?.body as string)).toEqual(answer)
  })
})
