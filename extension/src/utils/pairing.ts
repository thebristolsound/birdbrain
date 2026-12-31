import { CAPTURE_SERVER_BASE_URL } from '@shared/constants'
import {
  checkPairing,
  checkSession,
  COMPANION_PROTOCOL,
  createExchangeKeys,
  deriveCodeKey,
  derivePairingSecret,
  deriveSessionToken,
  importPairingSecret,
  PAIRING_ANSWER_MS,
  PAIRING_ROUTES,
  provePairing,
  proveSession,
  randomNonce,
  type PairingFinish,
  type PairingFinishAnswer,
  type PairingStart,
  type PairingStartAnswer,
  type SessionOpen,
  type SessionOpenAnswer
} from '@shared/companionPairing'

// The extension's half of pairing with the app (#2379). The secret stays in this browser profile's
// extension storage and is never sent. A session's token stays in this module's memory, so the
// popup, the options page and the service worker each open their own.

const STORAGE_KEY = 'birdbrainPairing'

export interface Pairing {
  pairingId: string
  secret: string
  pairedAt: string
  /** The app made it for the browser it launched this in, and ends it with that browser (#2951). */
  launched?: true
}

function isPairing(value: unknown): value is Pairing {
  const { pairingId, secret, pairedAt } = (value ?? {}) as Record<string, unknown>
  return [pairingId, secret, pairedAt].every((field) => typeof field === 'string' && field !== '')
}

export async function readPairing(): Promise<Pairing | null> {
  const { [STORAGE_KEY]: stored } = await chrome.storage.local.get(STORAGE_KEY)
  return isPairing(stored) ? stored : null
}

export async function storePairing(pairing: Pairing): Promise<void> {
  await chrome.storage.local.set({ [STORAGE_KEY]: pairing })
}

function post(path: string, body: object): Promise<Response> {
  return fetch(`${CAPTURE_SERVER_BASE_URL}${path}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(PAIRING_ANSWER_MS)
  })
}

// The product's name, for the app's list of paired browsers. Chromium's brand list carries the
// engine's name and a made-up one beside it, so the known products are looked for by name.
const KNOWN_BRANDS = ['Brave', 'Microsoft Edge', 'Opera', 'Vivaldi', 'Google Chrome']

function browserName(): string {
  const { userAgentData } = navigator as { userAgentData?: { brands: { brand: string }[] } }
  const brands = userAgentData?.brands.map(({ brand }) => brand) ?? []
  const known = KNOWN_BRANDS.find((name) => brands.includes(name)) ?? 'Chromium'
  return known === 'Google Chrome' ? 'Chrome' : known
}

/** `refused` is a wrong, used or expired code: the app does not say which. */
export type PairingOutcome = 'paired' | 'refused' | 'unreachable' | 'failed'

export async function pairWithApp(code: string): Promise<PairingOutcome> {
  const keys = await createExchangeKeys()
  const start: PairingStart = { publicKey: keys.publicKey, nonce: randomNonce() }
  let started: Response
  try {
    started = await post(PAIRING_ROUTES.start, start)
  } catch {
    return 'unreachable'
  }
  if (started.status === 403) return 'refused'
  if (!started.ok) return 'failed'

  try {
    const app = (await started.json()) as PairingStartAnswer
    const transcript = {
      exchangeId: app.exchangeId,
      companionKey: start.publicKey,
      companionNonce: start.nonce,
      appKey: app.publicKey,
      appNonce: app.nonce
    }
    const secret = await derivePairingSecret(keys.privateKey, app.publicKey, transcript)
    const codeKey = await deriveCodeKey(code, transcript)
    const browser = browserName()
    const finish: PairingFinish = {
      exchangeId: app.exchangeId,
      browser,
      proof: await provePairing(codeKey, 'companion', browser)
    }
    const finished = await post(PAIRING_ROUTES.finish, finish)
    if (finished.status === 403) return 'refused'
    if (!finished.ok) return 'failed'
    const { pairingId, proof } = (await finished.json()) as PairingFinishAnswer
    // Whoever answered did not know the code, so it is not the app that is showing it.
    if (!(await checkPairing(codeKey, 'app', pairingId, proof))) return 'failed'
    const pairing: Pairing = { pairingId, secret, pairedAt: new Date().toISOString() }
    await storePairing(pairing)
    return 'paired'
  } catch {
    return 'failed'
  }
}

/** The app speaks another version than this copy of the Companion, so it answers nothing (D4). */
export class ProtocolMismatchError extends Error {}

interface Session {
  pairingId: string
  token: string
}

let session: Session | null = null
let opening: { pairingId: string; session: Promise<Session | null> } | null = null

async function openSession({ pairingId, secret }: Pairing): Promise<Session | null> {
  const key = await importPairingSecret(secret)
  const nonces = { pairingId, companionNonce: randomNonce(), appNonce: '' }
  const request: SessionOpen = {
    protocol: COMPANION_PROTOCOL,
    pairingId,
    nonce: nonces.companionNonce,
    proof: await proveSession(key, 'companion', nonces)
  }
  const res = await post(PAIRING_ROUTES.session, request)
  if (res.status === 409) throw new ProtocolMismatchError()
  if (!res.ok) return null
  const answer = (await res.json()) as SessionOpenAnswer
  const agreed = { ...nonces, appNonce: answer.nonce }
  // Whoever answered does not hold the secret, so it gets no token.
  if (!(await checkSession(key, 'app', agreed, answer.proof))) return null
  return { pairingId, token: await deriveSessionToken(key, agreed) }
}

/**
 * The token to send with a request. Null when this browser is not paired, or when what answers on
 * the port does not know the pairing. The stored pairing is kept in the second case, because it
 * need not be the app that answered. Rejects when nothing answers, and with a ProtocolMismatchError
 * when the app and this copy of the Companion do not match.
 *
 * `refused` is a token the app just turned down, so a session with it is not used again.
 */
export async function sessionToken(refused?: string): Promise<string | null> {
  const pairing = await readPairing()
  if (!pairing) return null
  if (session && session.pairingId === pairing.pairingId && session.token !== refused) {
    return session.token
  }
  session = null
  // One still opening for an earlier pairing is not waited for.
  if (opening?.pairingId !== pairing.pairingId) {
    const started = { pairingId: pairing.pairingId, session: openSession(pairing) }
    opening = started
    const done = (): void => {
      if (opening === started) opening = null
    }
    started.session.then(done, done)
  }
  const opened = await opening.session
  session = opened
  return opened?.token ?? null
}
