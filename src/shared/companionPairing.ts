// How the Companion extension and the app pair once and then recognise each other (#2379,
// Companion design Q1). Both sides run this one file, on the Web Crypto each already has, so
// neither can drift from the other's message shapes.
//
// Pairing. The Operator reads a one-time code in the app and types it into the extension. The two
// sides agree a secret by ephemeral Diffie-Hellman, so nothing that crosses the loopback port
// yields it, and each proves over the whole exchange that it knows the code. The extension proves
// first and the app only answers a proof that was right, so asking the app questions tells a
// caller nothing it could search the code against. A program that holds the port in the app's
// place does receive the extension's proof, and has to find the code from it before
// PAIRING_ANSWER_MS is up, or before the code runs out when it refuses the proof and the Operator
// types the same code again. The slow derivation below is what stands in its way. The secret does
// not depend on the code, so finding the code after that gives nothing.
//
// Sessions. The secret never travels. To send a request the extension opens a session: each side
// proves it holds the secret, and both derive the same token from the two nonces. The token lives
// in the app's memory only, so one that reaches another program is refused after the app closes.

// Which version of this exchange, and of the messages that will follow it, the app speaks.
export const COMPANION_PROTOCOL = 1

/** Whether a status answer is an app of another version's. One from before pairing names none. */
export const protocolDiffers = ({ protocol }: { protocol?: unknown }): boolean =>
  protocol !== COMPANION_PROTOCOL

export const PAIRING_CODE_LENGTH = 8
export const PAIRING_CODE_LIFETIME_MS = 10 * 60_000
export const PAIRING_MAX_WRONG_CODES = 5
// How long the extension waits for the app's half of a pairing. Fixed here, like the iteration
// count, so neither can be set by whoever answers on the port.
export const PAIRING_ANSWER_MS = 10_000
const CODE_ITERATIONS = 600_000

// The routes a caller with no token yet may POST to. Each checks its own proof.
export const PAIRING_ROUTES = {
  start: '/api/pairing/start',
  finish: '/api/pairing/finish',
  session: '/api/pairing/session'
} as const

export interface PairingStart {
  publicKey: string
  nonce: string
}

export interface PairingStartAnswer {
  exchangeId: string
  publicKey: string
  nonce: string
}

export interface PairingFinish {
  exchangeId: string
  /** The browser's product name, as the extension reads it. Shown to the Operator, never trusted. */
  browser: string
  proof: string
}

export interface PairingFinishAnswer {
  pairingId: string
  proof: string
}

export interface SessionOpen {
  /** The Companion's COMPANION_PROTOCOL. The app opens no session for one that is not its own. */
  protocol: number
  pairingId: string
  nonce: string
  proof: string
}

export interface SessionOpenAnswer {
  nonce: string
  proof: string
}

export type Side = 'companion' | 'app'

// Web Crypto takes bytes over a plain ArrayBuffer, which a bare `Uint8Array` does not promise.
type Bytes = Uint8Array<ArrayBuffer>

const CURVE = { name: 'ECDH', namedCurve: 'P-256' } as const
const HMAC = { name: 'HMAC', hash: 'SHA-256' } as const

function toBase64(bytes: Uint8Array): string {
  let binary = ''
  for (const byte of bytes) binary += String.fromCharCode(byte)
  return btoa(binary)
}

function fromBase64(text: string): Bytes {
  return Uint8Array.from(atob(text), (char) => char.charCodeAt(0))
}

// A JSON array of strings, so no two different lists of fields can encode to the same bytes.
function encode(fields: readonly string[]): Bytes {
  return new TextEncoder().encode(JSON.stringify(fields))
}

export function randomNonce(): string {
  return toBase64(crypto.getRandomValues(new Uint8Array(32)))
}

/** Eight digits, each equally likely. */
export function randomPairingCode(): string {
  const limit = 10 ** PAIRING_CODE_LENGTH
  // Values past the last whole multiple would make the low codes likelier, so they are redrawn.
  const usable = Math.floor(2 ** 32 / limit) * limit
  const draw = new Uint32Array(1)
  do crypto.getRandomValues(draw)
  while (draw[0] >= usable)
  return String(draw[0] % limit).padStart(PAIRING_CODE_LENGTH, '0')
}

export interface ExchangeKeys {
  publicKey: string
  privateKey: CryptoKey
}

export async function createExchangeKeys(): Promise<ExchangeKeys> {
  const pair = await crypto.subtle.generateKey(CURVE, false, ['deriveBits'])
  const raw = await crypto.subtle.exportKey('raw', pair.publicKey)
  return { publicKey: toBase64(new Uint8Array(raw)), privateKey: pair.privateKey }
}

// Everything both sides said before the proofs. A program between the two that swaps in its own
// key leaves them with different transcripts, so a proof made for one is wrong for the other.
export interface PairingTranscript {
  exchangeId: string
  companionKey: string
  companionNonce: string
  appKey: string
  appNonce: string
}

async function transcriptHash(transcript: PairingTranscript): Promise<Bytes> {
  const { exchangeId, companionKey, companionNonce, appKey, appNonce } = transcript
  const fields = ['birdbrain pairing 1', exchangeId, companionKey, companionNonce, appKey, appNonce]
  return new Uint8Array(await crypto.subtle.digest('SHA-256', encode(fields)))
}

/** The key both sides prove the code with. Slow on purpose: see the note at the top. */
export async function deriveCodeKey(
  code: string,
  transcript: PairingTranscript
): Promise<CryptoKey> {
  const typed = await crypto.subtle.importKey(
    'raw',
    new TextEncoder().encode(code),
    'PBKDF2',
    false,
    ['deriveKey']
  )
  return crypto.subtle.deriveKey(
    {
      name: 'PBKDF2',
      hash: 'SHA-256',
      salt: await transcriptHash(transcript),
      iterations: CODE_ITERATIONS
    },
    typed,
    { ...HMAC, length: 256 },
    false,
    ['sign', 'verify']
  )
}

/** The pairing's lasting secret, base64. Throws when the other side's key is not a usable point. */
export async function derivePairingSecret(
  privateKey: CryptoKey,
  otherPublicKey: string,
  transcript: PairingTranscript
): Promise<string> {
  const other = await crypto.subtle.importKey('raw', fromBase64(otherPublicKey), CURVE, false, [])
  const shared = await crypto.subtle.deriveBits({ name: 'ECDH', public: other }, privateKey, 256)
  const material = await crypto.subtle.importKey('raw', shared, 'HKDF', false, ['deriveBits'])
  const secret = await crypto.subtle.deriveBits(
    {
      name: 'HKDF',
      hash: 'SHA-256',
      salt: await transcriptHash(transcript),
      info: new TextEncoder().encode('birdbrain pairing secret 1')
    },
    material,
    256
  )
  return toBase64(new Uint8Array(secret))
}

/** An HMAC over the fields. Their first names what is proved, so no proof passes for another. */
export async function signFields(key: CryptoKey, fields: readonly string[]): Promise<string> {
  return toBase64(new Uint8Array(await crypto.subtle.sign('HMAC', key, encode(fields))))
}

// `subtle.verify` compares in constant time. A proof that is not base64 is a wrong proof.
export async function checkFields(
  key: CryptoKey,
  proof: string,
  fields: readonly string[]
): Promise<boolean> {
  let signature: Bytes
  try {
    signature = fromBase64(proof)
  } catch {
    return false
  }
  return crypto.subtle.verify('HMAC', key, signature, encode(fields))
}

// What each side proves at the end of a pairing: the extension its browser name, the app the id it
// gave the pairing. The side is in the text, so neither can answer with the other's own proof.
const finishFields = (side: Side, claim: string): string[] => ['pairing', side, claim]

export const provePairing = (codeKey: CryptoKey, side: Side, claim: string): Promise<string> =>
  signFields(codeKey, finishFields(side, claim))

export const checkPairing = (
  codeKey: CryptoKey,
  side: Side,
  claim: string,
  proof: string
): Promise<boolean> => checkFields(codeKey, proof, finishFields(side, claim))

export function importPairingSecret(secret: string): Promise<CryptoKey> {
  return crypto.subtle.importKey('raw', fromBase64(secret), HMAC, false, ['sign', 'verify'])
}

export interface SessionNonces {
  pairingId: string
  companionNonce: string
  // Empty in the extension's proof, which is made before the app has answered.
  appNonce: string
}

const sessionFields = (label: string, nonces: SessionNonces): string[] => [
  'session',
  label,
  nonces.pairingId,
  nonces.companionNonce,
  nonces.appNonce
]

export const proveSession = (key: CryptoKey, side: Side, nonces: SessionNonces): Promise<string> =>
  signFields(key, sessionFields(side, nonces))

export const checkSession = (
  key: CryptoKey,
  side: Side,
  nonces: SessionNonces,
  proof: string
): Promise<boolean> => checkFields(key, proof, sessionFields(side, nonces))

/** The token both sides derive and neither sends while opening the session. */
export const deriveSessionToken = (key: CryptoKey, nonces: SessionNonces): Promise<string> =>
  signFields(key, sessionFields('token', nonces))
