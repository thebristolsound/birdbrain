import { existsSync, readFileSync, writeFileSync } from 'fs'
import { join } from 'path'
import { generateKeyPairSync, createSign } from 'crypto'
import { verifyEntrySignature as verifyEntrySignatureCore } from '@shared/verify'
import type { KeyProtectionState } from '@shared/types'
import type { OsKeyStore } from '@main/services/osKeyStore'

const PRIVATE_KEY_FILENAME = 'signing-key.pem'
const PUBLIC_KEY_FILENAME = 'signing-public-key.pem'

// Marks a private key file whose content the OS credential store encrypted.
const WRAPPED_PREFIX = 'enc:'

// Wrap the private key at rest with the OS credential store (osKeyStore.ts).
// Falls back to plaintext when the store cannot protect it (e.g. tests,
// headless Linux), except that generating a fresh key while unprotected is
// gated on an explicit operator acknowledgement (see initSigningKey below).
// Decided in #289/#414: the signing key is evidence and the threat model
// asserts it is wrapped at rest, so silently degrading would be a
// mis-attestation.
//
// electron/dialog is reached only through this guarded require — never a
// static top-level `import` — because this module is pulled in by
// tests/setup/signing-key.ts for every unit test file. A static
// import of anything that itself statically imports 'electron' (e.g.
// @main/services/logger, via ipcWrap) gets evaluated during that shared
// setup phase, before a test file's own `vi.mock('electron', ...)` is
// established, and permanently shadows it for the rest of that file's run.
// InitSigningKeyDeps.logEvent and keyStore below exist for the same reason:
// production wires the real logger and credential store in from index.ts.
let _dialog: typeof import('electron').dialog | null = null
try {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const electron = require('electron')
  _dialog = electron.dialog
} catch {
  /* not in Electron context (e.g. tests) */
}

let privateKeyPem: string | null = null
let publicKeyPem: string | null = null
// Whether the currently loaded private key is wrapped by the OS credential
// store, or sitting on disk unprotected. Backs isSigningKeyProtected() below.
let signingKeyProtected: KeyProtectionState = 'plaintext'

// Thrown when key generation would leave the private key unprotected at rest
// and the operator declined the acknowledgement prompt. Caught by name in
// src/main/index.ts so a deliberate "quit" reads as a deliberate quit, not a
// generic startup crash.
export class SigningKeyUnacknowledgedError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'SigningKeyUnacknowledgedError'
  }
}

async function wrapPrivateKey(pem: string, keyStore: OsKeyStore | null): Promise<string> {
  const encrypted = (await keyStore?.encrypt(pem)) ?? null
  return encrypted === null ? pem : WRAPPED_PREFIX + encrypted.toString('base64')
}

interface UnwrappedKey {
  pem: string
  protection: KeyProtectionState
  shouldReEncrypt: boolean
}

// Rejects, with the reason, when the file gives no key: it is empty, or the
// key is wrapped and the credential store does not give it back.
async function unwrapPrivateKey(
  stored: string,
  keyStore: OsKeyStore | null
): Promise<UnwrappedKey> {
  if (stored === '') throw new Error('the key file is empty')
  if (!stored.startsWith(WRAPPED_PREFIX)) {
    return { pem: stored, protection: 'plaintext', shouldReEncrypt: false }
  }
  if (keyStore === null) throw new Error('there is no OS credential store')
  const encrypted = Buffer.from(stored.slice(WRAPPED_PREFIX.length), 'base64')
  const { result, shouldReEncrypt } = await keyStore.decrypt(encrypted)
  if (result === '') throw new Error('the OS credential store gave back an empty key')
  const protection = keyStore.isProtected(encrypted) ? 'protected' : 'plaintext'
  return { pem: result, protection, shouldReEncrypt }
}

// Exported so a test can check the text: under vitest _dialog is always null,
// so the box itself never shows there. A function, because the text names the
// key file in the profile in use.
export function unprotectedKeyDialogOptions(userDataPath: string) {
  return {
    type: 'warning' as const,
    buttons: ['Continue unprotected', 'Quit Birdbrain'],
    defaultId: 1,
    cancelId: 1,
    noLink: true,
    title: 'Signing key cannot be protected at rest',
    message: "This installation's signing key will not be encrypted at rest.",
    detail:
      'Birdbrain could not use an OS credential store (Keychain, DPAPI, or a Linux Secret ' +
      'Service such as gnome-keyring). The private key that signs the Manifest Entries this ' +
      'installation writes will be saved unencrypted in ' +
      `${join(userDataPath, PRIVATE_KEY_FILENAME)}. ` +
      'Anyone who can read that file can sign entries as this installation.\n\n' +
      'To protect the key, choose Quit Birdbrain, make sure a credential store is installed and ' +
      'unlocked, then start Birdbrain again. If you continue, this key stays unencrypted. ' +
      'Settings → Diagnostics shows this later.'
  }
}

// Blocks — a native modal, no parent window, since this runs before the main
// window exists — until the operator explicitly accepts that this
// installation's signing key will be written unprotected at rest. Decided
// 2026-08-12 in #289: "warn and require acknowledgement", not silently
// degrading (the prior behaviour) or refusing to run at all. Returns false
// (refuse) when there is no way to show the dialog, e.g. outside a real
// Electron GUI process — tests inject their own confirmUnprotectedKey instead
// of relying on this default.
function requestUnprotectedKeyAcknowledgement(userDataPath: string): boolean {
  return _dialog?.showMessageBoxSync(unprotectedKeyDialogOptions(userDataPath)) === 0
}

export interface InitSigningKeyDeps {
  // Overrides the acknowledgement gate above. Tests inject a stub since there
  // is no real Electron GUI to show a modal against.
  confirmUnprotectedKey?: () => boolean
  // The OS credential store. Left out or null, there is none: a new key needs
  // the acknowledgement above, and a wrapped key does not load.
  keyStore?: OsKeyStore | null
  // Durable-log hook for the events below. Defaults to a no-op: this
  // module must not statically depend on @main/services/logger (see the
  // top-of-file note), so index.ts wires the real logger in explicitly.
  logEvent?: (
    code:
      | 'signingKey.unprotected_key_acknowledged'
      | 'signingKey.generation_declined'
      | 'signingKey.re_encrypt_suggested'
  ) => void
}

const noopLogEvent: NonNullable<InitSigningKeyDeps['logEvent']> = () => {}

// Confirms with the operator (or throws) before a plaintext key is persisted.
// Shared by both acknowledgement points in initSigningKey below: the normal
// pre-generation gate, and the TOCTOU fallback when wrapping degrades to
// plaintext despite the gate reporting encryption as available.
function requireAcknowledgementOrThrow(
  confirmUnprotectedKey: () => boolean,
  logEvent: NonNullable<InitSigningKeyDeps['logEvent']>
): void {
  if (confirmUnprotectedKey()) return
  logEvent('signingKey.generation_declined')
  throw new SigningKeyUnacknowledgedError(
    'Signing key generation was not acknowledged. Birdbrain could not use an OS credential ' +
      'store, so the installation signing key would be written unprotected at ' +
      'rest, and generation was refused pending operator acknowledgement. Restart Birdbrain and ' +
      'acknowledge the warning to continue, or make a credential store available (e.g. install ' +
      'and unlock gnome-keyring on Linux) and restart.'
  )
}

// Load the installation signing keypair, generating + persisting it on first
// run. The public key is stored in plaintext so it can feed `openssl`
// verification and later be bundled into exports.
export async function initSigningKey(
  userDataPath: string,
  deps: InitSigningKeyDeps = {}
): Promise<void> {
  const confirmUnprotectedKey =
    deps.confirmUnprotectedKey ?? (() => requestUnprotectedKeyAcknowledgement(userDataPath))
  const logEvent = deps.logEvent ?? noopLogEvent
  const keyStore = deps.keyStore ?? null
  const privPath = join(userDataPath, PRIVATE_KEY_FILENAME)
  const pubPath = join(userDataPath, PUBLIC_KEY_FILENAME)

  if (existsSync(privPath) && existsSync(pubPath)) {
    const stored = readFileSync(privPath, 'utf-8')
    const unwrapped = await unwrapPrivateKey(stored, keyStore).catch((cause: unknown) => {
      // Fail closed: the keypair exists but the private key could not be
      // unwrapped (OS credential store unavailable). Regenerating here would
      // silently rotate the installation key and invalidate every previously
      // signed manifest entry — refuse instead.
      throw new Error(
        `Failed to unwrap installation signing key at ${privPath} ` +
          `(public key: ${pubPath}). The OS credential store may be ` +
          `unavailable; refusing to generate a new keypair to avoid silently ` +
          `rotating the installation signing key.`,
        { cause }
      )
    })
    // The file is left as it is: it still loads, and a rewrite that failed
    // part way would lose the key.
    if (unwrapped.shouldReEncrypt) logEvent('signingKey.re_encrypt_suggested')
    signingKeyProtected = unwrapped.protection
    privateKeyPem = unwrapped.pem
    publicKeyPem = readFileSync(pubPath, 'utf-8')
    return
  }

  // First run (or a wiped userData dir): about to generate a fresh key. If it
  // cannot be protected at rest, block on operator acknowledgement before
  // writing anything — see #289/#414. No acknowledgement, no key.
  let acknowledged = false
  if (!(await keyStore?.canProtect())) {
    requireAcknowledgementOrThrow(confirmUnprotectedKey, logEvent)
    acknowledged = true
  }

  const { privateKey, publicKey } = generateKeyPairSync('rsa', {
    modulusLength: 2048,
    publicKeyEncoding: { type: 'spki', format: 'pem' },
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' }
  })
  const wrapped = await wrapPrivateKey(privateKey, keyStore)
  const nowProtected = wrapped.startsWith(WRAPPED_PREFIX)

  // TOCTOU: the gate above can report that the store protects a secret while
  // wrapPrivateKey's own (separate) call still falls back to plaintext
  // moments later — e.g. a keyring that locks between the two calls. The
  // operator was never asked in that case; ask now, before touching module
  // state or disk, so a decline leaves both unchanged.
  if (!nowProtected && !acknowledged) {
    requireAcknowledgementOrThrow(confirmUnprotectedKey, logEvent)
  }

  privateKeyPem = privateKey
  publicKeyPem = publicKey
  signingKeyProtected = nowProtected ? 'protected' : 'plaintext'
  if (signingKeyProtected === 'plaintext') {
    logEvent('signingKey.unprotected_key_acknowledged')
  }
  writeFileSync(privPath, wrapped, 'utf-8')
  writeFileSync(pubPath, publicKey, 'utf-8')
}

// The MCP server's key (ADR-0038): the public half only, read without the OS
// credential store that node mode lacks. The private key stays unset, so
// signEntryHash throws and that process can never sign a manifest entry.
export function initVerifyOnlyKey(userDataPath: string): void {
  privateKeyPem = null
  publicKeyPem = readFileSync(join(userDataPath, PUBLIC_KEY_FILENAME), 'utf-8')
}

// Backs the Settings/Diagnostics indicator from #414: whether the currently
// loaded signing key is wrapped by the OS credential store, or was written to
// disk unprotected. Meaningless before initSigningKey has run.
export function isSigningKeyProtected(): KeyProtectionState {
  return signingKeyProtected
}

// RSA-SHA256 (PKCS#1 v1.5) signature over the entryHash hex string, base64.
// Verifiable by stock `openssl dgst -sha256 -verify`.
export function signEntryHash(entryHashHex: string): string {
  if (!privateKeyPem) throw new Error('Signing key not initialized')
  return createSign('sha256').update(entryHashHex).sign(privateKeyPem, 'base64')
}

// Resolves the PEM (override or this installation's key) and delegates the
// actual check to the shared verify-core, which is fail-closed on crypto
// errors. Key management stays here; verification logic lives in one place.
export function verifyEntrySignature(
  entryHashHex: string,
  signatureB64: string,
  publicKeyOverridePem?: string
): boolean {
  const pem = publicKeyOverridePem ?? publicKeyPem
  if (!pem) throw new Error('Signing key not initialized')
  return verifyEntrySignatureCore(entryHashHex, signatureB64, pem)
}

export function getPublicKeyPem(): string {
  if (!publicKeyPem) throw new Error('Signing key not initialized')
  return publicKeyPem
}

// For testing - clears cached module state between test cases.
export function resetSigningKey(): void {
  privateKeyPem = null
  publicKeyPem = null
  signingKeyProtected = 'plaintext'
}
