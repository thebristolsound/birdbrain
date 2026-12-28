// Known answers for the messages the app and the Companion pair with (#2379). Every expected value
// below was computed outside this code, from Python's hashlib and hmac and a plain P-256 written
// for the purpose. A changed answer means an app and an extension from different releases can no
// longer recognise each other, so it goes with a raised COMPANION_PROTOCOL.
import { describe, expect, it } from 'vitest'
import {
  checkPairing,
  checkSession,
  createExchangeKeys,
  deriveCodeKey,
  derivePairingSecret,
  deriveSessionToken,
  importPairingSecret,
  provePairing,
  proveSession,
  randomPairingCode
} from '@shared/companionPairing'

const COMPANION_JWK = {
  kty: 'EC',
  crv: 'P-256',
  d: 'ERERERERERERERERERERERERERERERERERERERERERE',
  x: 'AhfmF_C2RDkoJ4-WmZ5pojpPLBUr321s32bluAKC1O0',
  y: 'GUp968uXcS0t2jyoWqh2Wlb0X8dYWZZS8ol8ZTBuV5Q'
}
const APP_JWK = {
  kty: 'EC',
  crv: 'P-256',
  d: 'IiIiIiIiIiIiIiIiIiIiIiIiIiIiIiIiIiIiIiIiIiI',
  x: '1lqTl3yqPRsIGFL_V6eeRl8WYFdzBLrq1QXdOkhYnPM',
  y: 'UBheiVNy32Ih6joTdVfkc_3bZ1XwW9UHw8Uz_OnJEoU'
}
const TRANSCRIPT = {
  exchangeId: 'exchange-1',
  companionKey:
    'BAIX5hfwtkQ5KCePlpmeaaI6TywVK99tbN9m5bgCgtTtGUp968uXcS0t2jyoWqh2Wlb0X8dYWZZS8ol8ZTBuV5Q=',
  companionNonce: 'AwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwM=',
  appKey:
    'BNZak5d8qj0bCBhS/1ennkZfFmBXcwS66tUF3TpIWJzzUBheiVNy32Ih6joTdVfkc/3bZ1XwW9UHw8Uz/OnJEoU=',
  appNonce: 'BAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQ='
}
const CODE = '48217730'
const SECRET = '6sMlS5iBGgReUNI+jvFsBxikHrWX2AZNZsV4OhNSe7g='
const COMPANION_PROOF = '23cYnp8GW+UkcgA6KoK5fK3WQ1VmOeR21zDn+NVDabo='
const APP_PROOF = 'iminjtrq9FlT7vP0hxAxTxzy8qKIIxOx+7Bmj2jDhxE='
const OPENING = { pairingId: 'pairing-1', companionNonce: TRANSCRIPT.companionNonce, appNonce: '' }
const AGREED = { ...OPENING, appNonce: TRANSCRIPT.appNonce }
const SESSION_OPENING_PROOF = 'nXt4ygajvP80Gn6dFHNOEhcSOBukpYIvXdj9Wox0Egw='
const SESSION_ANSWER_PROOF = 'rFSduEqcbiX14yXN9U18n9GycN09fahfqAs4zgBfjuo='
const SESSION_TOKEN = 'Vp6h/yNfhlT2YRG1CDhfuRDs7PEwQY3H3yiwJ5A+n+0='

const privateKey = (jwk: typeof COMPANION_JWK): Promise<CryptoKey> =>
  crypto.subtle.importKey('jwk', jwk, { name: 'ECDH', namedCurve: 'P-256' }, false, ['deriveBits'])

describe('pairing messages', () => {
  it('derives the known secret on both sides', async () => {
    const companion = await privateKey(COMPANION_JWK)
    const app = await privateKey(APP_JWK)
    expect(await derivePairingSecret(companion, TRANSCRIPT.appKey, TRANSCRIPT)).toBe(SECRET)
    expect(await derivePairingSecret(app, TRANSCRIPT.companionKey, TRANSCRIPT)).toBe(SECRET)
  })

  it('proves the code with the known proofs, and checks them', async () => {
    const key = await deriveCodeKey(CODE, TRANSCRIPT)
    expect(await provePairing(key, 'companion', 'Chrome')).toBe(COMPANION_PROOF)
    expect(await provePairing(key, 'app', 'pairing-1')).toBe(APP_PROOF)
    expect(await checkPairing(key, 'companion', 'Chrome', COMPANION_PROOF)).toBe(true)
    expect(await checkPairing(key, 'app', 'pairing-1', APP_PROOF)).toBe(true)
  })

  it.each([
    ['another code', '48217731', TRANSCRIPT],
    ['another exchange', CODE, { ...TRANSCRIPT, exchangeId: 'exchange-2' }],
    ['another extension key', CODE, { ...TRANSCRIPT, companionKey: TRANSCRIPT.appKey }],
    ['another app key', CODE, { ...TRANSCRIPT, appKey: TRANSCRIPT.companionKey }],
    ['another extension nonce', CODE, { ...TRANSCRIPT, companionNonce: TRANSCRIPT.appNonce }],
    ['another app nonce', CODE, { ...TRANSCRIPT, appNonce: TRANSCRIPT.companionNonce }]
  ])('refuses a proof made for %s', async (_what, code, transcript) => {
    const key = await deriveCodeKey(code, transcript)
    expect(await checkPairing(key, 'companion', 'Chrome', COMPANION_PROOF)).toBe(false)
  })

  it('refuses a proof for another name, the other side, or that is no proof', async () => {
    const key = await deriveCodeKey(CODE, TRANSCRIPT)
    expect(await checkPairing(key, 'companion', 'Brave', COMPANION_PROOF)).toBe(false)
    expect(await checkPairing(key, 'app', 'Chrome', COMPANION_PROOF)).toBe(false)
    expect(await checkPairing(key, 'companion', 'Chrome', '')).toBe(false)
    expect(await checkPairing(key, 'companion', 'Chrome', 'not base64!')).toBe(false)
  })

  it('refuses a public key that is not a point on the curve', async () => {
    const { privateKey: own } = await createExchangeKeys()
    const offCurve = btoa('\x04' + '\x01'.repeat(64))
    await expect(derivePairingSecret(own, offCurve, TRANSCRIPT)).rejects.toThrow()
    await expect(derivePairingSecret(own, '', TRANSCRIPT)).rejects.toThrow()
  })
})

describe('session messages', () => {
  it('opens a session with the known proofs and token', async () => {
    const key = await importPairingSecret(SECRET)
    expect(await proveSession(key, 'companion', OPENING)).toBe(SESSION_OPENING_PROOF)
    expect(await proveSession(key, 'app', AGREED)).toBe(SESSION_ANSWER_PROOF)
    expect(await deriveSessionToken(key, AGREED)).toBe(SESSION_TOKEN)
    expect(await checkSession(key, 'companion', OPENING, SESSION_OPENING_PROOF)).toBe(true)
    expect(await checkSession(key, 'app', AGREED, SESSION_ANSWER_PROOF)).toBe(true)
  })

  it('refuses an answer sent back as its own question, and one for other nonces', async () => {
    const key = await importPairingSecret(SECRET)
    expect(await checkSession(key, 'app', OPENING, SESSION_OPENING_PROOF)).toBe(false)
    const replayed = { ...AGREED, companionNonce: AGREED.appNonce }
    expect(await checkSession(key, 'app', replayed, SESSION_ANSWER_PROOF)).toBe(false)
  })
})

describe('randomPairingCode', () => {
  it('gives eight digits each time, and not the same ones', () => {
    const codes = Array.from({ length: 200 }, randomPairingCode)
    expect(codes.every((code) => /^\d{8}$/.test(code))).toBe(true)
    expect(new Set(codes).size).toBeGreaterThan(190)
  })
})
