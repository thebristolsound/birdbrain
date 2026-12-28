// The popup's three calls for the VPN warning (#2060). The popup test mocks this module and the
// server test posts to the routes directly, so this is what ties them to one path and shape.
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'

const TOKEN = 'vpn-route-token'
vi.mock('@extension/utils/pairing', () => ({ sessionToken: async () => TOKEN }))

import {
  BASE_URL,
  answerVpnWarning,
  checkVpnWarning,
  withdrawVpnAnswer
} from '@extension/utils/api'

const CHECK = { caseId: 'case-a', warn: true, canMute: true, network: 'net-1' }

let requests: Array<{ url: string; init?: RequestInit }> = []
let checkBody: unknown
let answerBody: unknown
let withdrawBody: unknown

beforeEach(() => {
  requests = []
  checkBody = CHECK
  answerBody = { ok: true }
  withdrawBody = { ok: true }
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string, init?: RequestInit) => {
      requests.push({ url, init })
      const bodies: Record<string, unknown> = {
        [`${BASE_URL}/api/vpn-warning/check`]: checkBody,
        [`${BASE_URL}/api/vpn-warning/answer`]: answerBody,
        [`${BASE_URL}/api/vpn-warning/withdraw`]: withdrawBody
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

  it('reads a check with no warning due and no network', async () => {
    checkBody = { caseId: 'case-a', warn: false, canMute: false }

    expect(await checkVpnWarning('case-a')).toEqual(checkBody)
  })

  it('records the choice with the network the warning named', async () => {
    const answer = {
      caseId: 'case-a',
      choice: 'mute-network' as const,
      network: 'net-1',
      answerId: 'answer-1'
    }
    expect(await answerVpnWarning(answer)).toEqual({ ok: true })

    const sent = posted('/api/vpn-warning/answer')
    expect(sent?.init?.method).toBe('POST')
    expect(JSON.parse(sent?.init?.body as string)).toEqual(answer)
  })

  it('withdraws an answer by its id, with the token', async () => {
    expect(await withdrawVpnAnswer('answer-1')).toEqual({ ok: true })

    const sent = posted('/api/vpn-warning/withdraw')
    expect(sent?.init?.method).toBe('POST')
    expect(JSON.parse(sent?.init?.body as string)).toEqual({ answerId: 'answer-1' })
    expect((sent?.init?.headers as Record<string, string>)['X-Birdbrain-Token']).toBe(TOKEN)
  })

  // A successful response whose body is not the app's answer decides nothing: the popup sends a
  // Capture only on a check it can read, and only after the app confirmed the choice.
  it.each([
    ['an empty body', {}],
    ['null', null],
    ['a list', [CHECK]],
    ['no warn', { caseId: 'case-a', canMute: false }],
    ['warn as text', { caseId: 'case-a', warn: 'false', canMute: false }],
    ['no canMute', { caseId: 'case-a', warn: false }],
    ['another case', { ...CHECK, caseId: 'case-b' }],
    ['no case', { warn: false, canMute: false }],
    ['a network that is not text', { ...CHECK, network: 7 }],
    ['an empty network', { ...CHECK, network: '' }]
  ])('refuses a check with %s', async (_shape, body) => {
    checkBody = body

    await expect(checkVpnWarning('case-a')).rejects.toThrow('Unreadable VPN warning check')
  })

  it.each([
    ['an empty body', {}],
    ['null', null],
    ['ok false', { ok: false }],
    ['ok as text', { ok: 'true' }],
    ['a list', [{ ok: true }]]
  ])('refuses an acknowledgment with %s', async (_shape, body) => {
    answerBody = body
    withdrawBody = body

    await expect(
      answerVpnWarning({ caseId: 'case-a', choice: 'continue', answerId: 'answer-1' })
    ).rejects.toThrow('Unconfirmed VPN warning answer')
    await expect(withdrawVpnAnswer('answer-1')).rejects.toThrow(
      'Unconfirmed VPN warning withdrawal'
    )
  })
})
