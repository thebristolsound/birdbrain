import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { mkdtempSync, rmSync, existsSync, readdirSync, readFileSync, writeFileSync } from 'fs'
import { createRequire, Module } from 'module'
import { join } from 'path'
import { tmpdir } from 'os'
import { execFileSync } from 'child_process'
import { HAS_OPENSSL } from '../../helpers/openssl'
import { fakeSafeStorage } from '../../helpers/fakeSafeStorage'
import { createOsKeyStore, type OsKeyStore } from '@main/services/osKeyStore'
import {
  initSigningKey,
  initVerifyOnlyKey,
  signEntryHash,
  verifyEntrySignature,
  getPublicKeyPem,
  resetSigningKey,
  isSigningKeyProtected,
  SigningKeyUnacknowledgedError,
  unprotectedKeyDialogOptions
} from '@main/services/signingKey'

// A representative entryHash: sha256 hex of some canonical body.
const SAMPLE_HASH = 'a'.repeat(64)

// A test that passes no credential store has none, and there is no real
// dialog to show, so a generation-path test acknowledges or declines
// explicitly. The production default refuses when there is no GUI to ask
// through; only the test of that refusal and the tests of the box itself,
// further down, rely on it.
const ACK = { confirmUnprotectedKey: () => true }
const DECLINE = { confirmUnprotectedKey: () => false }

describe('signingKey: keypair generation', () => {
  let dir: string

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'birdbrain-signkey-'))
    resetSigningKey()
  })

  afterEach(() => {
    resetSigningKey()
    rmSync(dir, { recursive: true, force: true })
  })

  it('generates an RSA public key PEM on first init', async () => {
    await initSigningKey(dir, ACK)
    const pem = getPublicKeyPem()
    expect(pem).toContain('-----BEGIN PUBLIC KEY-----')
    expect(pem).toContain('-----END PUBLIC KEY-----')
  })

  it('writes the public key to disk in plaintext', async () => {
    await initSigningKey(dir, ACK)
    const pubPath = join(dir, 'signing-public-key.pem')
    expect(existsSync(pubPath)).toBe(true)
    expect(readFileSync(pubPath, 'utf-8')).toContain('-----BEGIN PUBLIC KEY-----')
  })
})

describe('signingKey: unprotected-key acknowledgement gate (#414)', () => {
  let dir: string

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'birdbrain-signkey-'))
    resetSigningKey()
  })

  afterEach(() => {
    resetSigningKey()
    rmSync(dir, { recursive: true, force: true })
  })

  it('names the key file and what continuing means, and quits by default', () => {
    expect(unprotectedKeyDialogOptions(dir)).toMatchObject({
      buttons: ['Continue unprotected', 'Quit Birdbrain'],
      defaultId: 1,
      cancelId: 1,
      detail:
        'Birdbrain could not use an OS credential store (Keychain, DPAPI, or a Linux Secret ' +
        'Service such as gnome-keyring). The private key that signs the Manifest Entries this ' +
        `installation writes will be saved unencrypted in ${join(dir, 'signing-key.pem')}. ` +
        'Anyone who can read that file can sign entries as this installation.\n\n' +
        'To protect the key, choose Quit Birdbrain, make sure a credential store is installed and ' +
        'unlocked, then start Birdbrain again. If you continue, this key stays unencrypted. ' +
        'Settings → Diagnostics shows this later.'
    })
  })

  it('refuses to generate a key when the operator declines', async () => {
    await expect(initSigningKey(dir, DECLINE)).rejects.toThrow(SigningKeyUnacknowledgedError)
    await expect(initSigningKey(dir, DECLINE)).rejects.toThrow(
      'could not use an OS credential store'
    )
    expect(existsSync(join(dir, 'signing-key.pem'))).toBe(false)
    expect(existsSync(join(dir, 'signing-public-key.pem'))).toBe(false)
  })

  it('refuses by default when there is no dialog to ask through', async () => {
    // No deps injected: no credential store, and a dialog that returns false
    // (refuse) outside a real Electron GUI process.
    await expect(initSigningKey(dir)).rejects.toThrow(SigningKeyUnacknowledgedError)
  })

  it('generates the key once acknowledged, and marks it unprotected', async () => {
    await initSigningKey(dir, ACK)
    expect(getPublicKeyPem()).toContain('-----BEGIN PUBLIC KEY-----')
    expect(isSigningKeyProtected()).toBe('plaintext')
  })

  it('does not ask again once a key already exists on disk', async () => {
    await initSigningKey(dir, ACK)
    resetSigningKey()
    // A second init reads the existing (already-acknowledged) key back; a
    // deps that always declines must never be consulted on this path.
    await initSigningKey(dir, DECLINE)
    expect(getPublicKeyPem()).toContain('-----BEGIN PUBLIC KEY-----')
  })

  it('logs the acknowledged-unprotected event through the injected hook', async () => {
    const logEvent = vi.fn()
    await initSigningKey(dir, { confirmUnprotectedKey: () => true, logEvent })
    expect(logEvent).toHaveBeenCalledWith('signingKey.unprotected_key_acknowledged')
  })

  it('logs the declined event through the injected hook before throwing', async () => {
    const logEvent = vi.fn()
    await expect(
      initSigningKey(dir, { confirmUnprotectedKey: () => false, logEvent })
    ).rejects.toThrow(SigningKeyUnacknowledgedError)
    expect(logEvent).toHaveBeenCalledWith('signingKey.generation_declined')
  })

  // The store can report that it protects a secret and still refuse the key a moment later,
  // for example when a keyring locks between the two calls.
  const lockedAfterCheck: OsKeyStore = {
    ...createOsKeyStore(fakeSafeStorage('v11'), 'linux'),
    encrypt: async () => null
  }

  it('still asks for acknowledgement when the store refuses the key after the check', async () => {
    const confirmUnprotectedKey = vi.fn(() => true)
    await initSigningKey(dir, { confirmUnprotectedKey, keyStore: lockedAfterCheck })
    expect(confirmUnprotectedKey).toHaveBeenCalledTimes(1)
    expect(isSigningKeyProtected()).toBe('plaintext')
  })

  it('refuses and writes nothing when that acknowledgement is declined', async () => {
    const confirmUnprotectedKey = vi.fn(() => false)
    await expect(
      initSigningKey(dir, { confirmUnprotectedKey, keyStore: lockedAfterCheck })
    ).rejects.toThrow(SigningKeyUnacknowledgedError)
    expect(readdirSync(dir)).toEqual([])
  })

  // Electron's asynchronous calls report encryption as available on Linux without a Secret
  // Service, and encrypt with a key that is fixed in Chromium's source, under the prefix v10.
  describe('on Linux with the fixed key only (#588)', () => {
    const keyStore = createOsKeyStore(fakeSafeStorage('v10'), 'linux')

    it('asks, and writes nothing when the operator declines', async () => {
      const confirmUnprotectedKey = vi.fn(() => false)
      await expect(initSigningKey(dir, { confirmUnprotectedKey, keyStore })).rejects.toThrow(
        SigningKeyUnacknowledgedError
      )
      expect(confirmUnprotectedKey).toHaveBeenCalledTimes(1)
      expect(readdirSync(dir)).toEqual([])
    })

    it('asks once, and stores the key as unprotected when the operator continues', async () => {
      const confirmUnprotectedKey = vi.fn(() => true)
      await initSigningKey(dir, { confirmUnprotectedKey, keyStore })
      expect(confirmUnprotectedKey).toHaveBeenCalledTimes(1)
      expect(isSigningKeyProtected()).toBe('plaintext')
      expect(readFileSync(join(dir, 'signing-key.pem'), 'utf-8')).toContain(
        '-----BEGIN PRIVATE KEY-----'
      )
    })
  })
})

describe('signingKey: a key wrapped by the credential store (#588)', () => {
  const PRIVATE = 'signing-key.pem'
  const PUBLIC = 'signing-public-key.pem'
  let dir: string

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'birdbrain-signkey-'))
    resetSigningKey()
  })

  afterEach(() => {
    resetSigningKey()
    rmSync(dir, { recursive: true, force: true })
  })

  const bytesOnDisk = (): Record<string, string> =>
    Object.fromEntries(readdirSync(dir).map((f) => [f, readFileSync(join(dir, f), 'base64')]))

  it('wraps a new key without asking, and loads it again', async () => {
    const keyStore = createOsKeyStore(fakeSafeStorage('v11'), 'linux')
    const confirmUnprotectedKey = vi.fn(() => false)
    await initSigningKey(dir, { confirmUnprotectedKey, keyStore })
    expect(confirmUnprotectedKey).not.toHaveBeenCalled()
    expect(isSigningKeyProtected()).toBe('protected')
    const stored = readFileSync(join(dir, PRIVATE), 'utf-8')
    expect(stored.startsWith('enc:')).toBe(true)
    expect(Buffer.from(stored.slice(4), 'base64').toString()).not.toContain('BEGIN PRIVATE KEY')
    expect(readFileSync(join(dir, PUBLIC), 'utf-8')).toBe(getPublicKeyPem())

    const before = bytesOnDisk()
    const sig = signEntryHash(SAMPLE_HASH)
    resetSigningKey()
    await initSigningKey(dir, { keyStore })
    expect(isSigningKeyProtected()).toBe('protected')
    // RSA PKCS#1 v1.5 is deterministic, so the same bytes mean the same private key.
    expect(signEntryHash(SAMPLE_HASH)).toBe(sig)
    expect(bytesOnDisk()).toEqual(before)
  })

  const refused: Array<[string, OsKeyStore | null, string]> = [
    [
      'the store refuses',
      createOsKeyStore(
        fakeSafeStorage('v11', {
          decryptStringAsync: async () => {
            throw new Error('temporarily unavailable')
          }
        }),
        'linux'
      ),
      'temporarily unavailable'
    ],
    [
      'only the fixed key is left',
      createOsKeyStore(fakeSafeStorage('v10'), 'linux'),
      'Error while decrypting the ciphertext'
    ],
    [
      'the store gives nothing back',
      createOsKeyStore(
        fakeSafeStorage('v11', {
          decryptStringAsync: async () => ({ result: '', shouldReEncrypt: false })
        }),
        'linux'
      ),
      'the OS credential store gave back an empty key'
    ],
    ['there is no store', null, 'there is no OS credential store']
  ]

  it.each(refused)(
    'keeps both files as they were and says why when %s',
    async (_, keyStore, reason) => {
      await initSigningKey(dir, { keyStore: createOsKeyStore(fakeSafeStorage('v11'), 'linux') })
      const before = bytesOnDisk()
      resetSigningKey()
      const confirmUnprotectedKey = vi.fn(() => true)
      await expect(initSigningKey(dir, { confirmUnprotectedKey, keyStore })).rejects.toMatchObject({
        message: expect.stringContaining('refusing to generate a new keypair'),
        cause: { message: reason }
      })
      expect(confirmUnprotectedKey).not.toHaveBeenCalled()
      expect(() => signEntryHash(SAMPLE_HASH)).toThrow('Signing key not initialized')
      expect(bytesOnDisk()).toEqual(before)
    }
  )

  it('logs a request to encrypt the key again, and rewrites nothing', async () => {
    const storage = fakeSafeStorage('v11')
    await initSigningKey(dir, { keyStore: createOsKeyStore(storage, 'linux') })
    const before = bytesOnDisk()
    resetSigningKey()
    const logEvent = vi.fn()
    const rotated = fakeSafeStorage('v11', {
      decryptStringAsync: async (encrypted) => ({
        ...(await storage.decryptStringAsync(encrypted)),
        shouldReEncrypt: true
      })
    })
    await initSigningKey(dir, { keyStore: createOsKeyStore(rotated, 'linux'), logEvent })
    expect(logEvent.mock.calls).toEqual([['signingKey.re_encrypt_suggested']])
    expect(isSigningKeyProtected()).toBe('protected')
    expect(bytesOnDisk()).toEqual(before)
  })

  it('reports a stored key under the fixed key as unprotected', async () => {
    // No released version writes one: the store refuses to wrap with the fixed key.
    await initSigningKey(dir, { keyStore: createOsKeyStore(fakeSafeStorage('v10'), 'win32') })
    resetSigningKey()
    await initSigningKey(dir, { keyStore: createOsKeyStore(fakeSafeStorage('v10'), 'linux') })
    expect(isSigningKeyProtected()).toBe('plaintext')
  })
})

// signingKey.ts reaches Electron through a plain require, which vi.doMock does not intercept. These
// tests put a fake in Node's require cache and import a fresh copy of the module that picks it up.
// Every assertion is on that copy: the instance imported at the top of this file never sees the fake.
describe('signingKey: the answer to the unprotected-key box', () => {
  const nodeRequire = createRequire(import.meta.url)
  const electronId = nodeRequire.resolve('electron')
  const showMessageBoxSync = vi.fn<(options: unknown) => number>()
  let dir: string
  let realElectron: NodeJS.Module | undefined
  let fresh: typeof import('@main/services/signingKey')

  beforeEach(async () => {
    dir = mkdtempSync(join(tmpdir(), 'birdbrain-signkey-'))
    showMessageBoxSync.mockReset()
    realElectron = nodeRequire.cache[electronId]
    const fakeElectron = new Module(electronId)
    fakeElectron.loaded = true
    // No key store reaches initSigningKey below, so nothing here can protect the key.
    fakeElectron.exports = { dialog: { showMessageBoxSync } }
    nodeRequire.cache[electronId] = fakeElectron
    vi.resetModules()
    fresh = await import('@main/services/signingKey')
  })

  afterEach(() => {
    if (realElectron) nodeRequire.cache[electronId] = realElectron
    else delete nodeRequire.cache[electronId]
    vi.resetModules()
    rmSync(dir, { recursive: true, force: true })
  })

  it('writes the unencrypted key when the answer is Continue unprotected', async () => {
    showMessageBoxSync.mockReturnValue(0)

    await fresh.initSigningKey(dir)

    expect(showMessageBoxSync).toHaveBeenCalledTimes(1)
    const [options] = showMessageBoxSync.mock.calls[0]
    expect(options).toEqual(fresh.unprotectedKeyDialogOptions(dir))
    expect(options).toHaveProperty(['buttons', 0], 'Continue unprotected')
    expect(existsSync(join(dir, 'signing-public-key.pem'))).toBe(true)
    // In pieces: the secret scanner reads the whole header as the start of a real one.
    const pkcs8Header = ['-----BEGIN', 'PRIVATE', 'KEY-----'].join(' ')
    const written = readFileSync(join(dir, 'signing-key.pem'), 'utf-8')
    expect(written.slice(0, pkcs8Header.length)).toBe(pkcs8Header)
    expect(fresh.getPublicKeyPem()).toContain('-----BEGIN PUBLIC KEY-----')
    expect(fresh.isSigningKeyProtected()).toBe('plaintext')
  })

  it('refuses and writes no key when the answer is Quit Birdbrain, the default', async () => {
    showMessageBoxSync.mockReturnValue(1)

    await expect(fresh.initSigningKey(dir)).rejects.toThrow(fresh.SigningKeyUnacknowledgedError)

    expect(showMessageBoxSync).toHaveBeenCalledTimes(1)
    const [options] = showMessageBoxSync.mock.calls[0]
    expect(options).toHaveProperty(['buttons', 1], 'Quit Birdbrain')
    expect(options).toMatchObject({ defaultId: 1, cancelId: 1 })
    expect(existsSync(join(dir, 'signing-key.pem'))).toBe(false)
    expect(existsSync(join(dir, 'signing-public-key.pem'))).toBe(false)
  })

  it.each([2, -1])(
    'refuses and writes no key when the answer is %i, which is no button',
    async (answer) => {
      showMessageBoxSync.mockReturnValue(answer)

      await expect(fresh.initSigningKey(dir)).rejects.toThrow(fresh.SigningKeyUnacknowledgedError)

      expect(showMessageBoxSync).toHaveBeenCalledTimes(1)
      expect(existsSync(join(dir, 'signing-key.pem'))).toBe(false)
      expect(existsSync(join(dir, 'signing-public-key.pem'))).toBe(false)
    }
  )
})

describe('signingKey: sign / verify', () => {
  let dir: string

  beforeEach(async () => {
    dir = mkdtempSync(join(tmpdir(), 'birdbrain-signkey-'))
    resetSigningKey()
    await initSigningKey(dir, ACK)
  })

  afterEach(() => {
    resetSigningKey()
    rmSync(dir, { recursive: true, force: true })
  })

  it('produces a base64 signature that verifies against the same hash', () => {
    const sig = signEntryHash(SAMPLE_HASH)
    expect(typeof sig).toBe('string')
    expect(sig.length).toBeGreaterThan(0)
    expect(verifyEntrySignature(SAMPLE_HASH, sig)).toBe(true)
  })

  it('rejects a signature checked against a different hash', () => {
    const sig = signEntryHash(SAMPLE_HASH)
    expect(verifyEntrySignature('b'.repeat(64), sig)).toBe(false)
  })

  it('rejects a tampered signature', () => {
    const sig = signEntryHash(SAMPLE_HASH)
    const tampered = Buffer.from(sig, 'base64')
    tampered[0] ^= 0xff
    expect(verifyEntrySignature(SAMPLE_HASH, tampered.toString('base64'))).toBe(false)
  })

  it('verifies against an explicitly supplied public key PEM', () => {
    const sig = signEntryHash(SAMPLE_HASH)
    const pem = getPublicKeyPem()
    expect(verifyEntrySignature(SAMPLE_HASH, sig, pem)).toBe(true)
  })
})

describe('signingKey: persistence', () => {
  let dir: string

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'birdbrain-signkey-'))
    resetSigningKey()
  })

  afterEach(() => {
    resetSigningKey()
    rmSync(dir, { recursive: true, force: true })
  })

  it('reuses the existing keypair across a second init (survives restart)', async () => {
    await initSigningKey(dir, ACK)
    const pub1 = getPublicKeyPem()
    const sig = signEntryHash(SAMPLE_HASH)

    resetSigningKey()
    // No ACK: the key already exists, so the acknowledgement gate must not
    // fire on this path — only on generating a fresh key.
    await initSigningKey(dir)

    expect(getPublicKeyPem()).toBe(pub1)
    // Signature made before the "restart" still verifies → same private key reloaded.
    expect(verifyEntrySignature(SAMPLE_HASH, sig)).toBe(true)
  })

  it('persists the private key as plaintext PKCS#8 when there is no credential store', async () => {
    await initSigningKey(dir, ACK)
    const keyPath = join(dir, 'signing-key.pem')
    expect(existsSync(keyPath)).toBe(true)
    expect(readFileSync(keyPath, 'utf-8')).toContain('-----BEGIN PRIVATE KEY-----')
  })

  it('reports the reloaded key as plaintext-protected on a second init', async () => {
    await initSigningKey(dir, ACK)
    resetSigningKey()
    await initSigningKey(dir)
    expect(isSigningKeyProtected()).toBe('plaintext')
  })

  it('fails closed when an existing key cannot be unwrapped', async () => {
    // A wrapped (enc:-prefixed) private key alongside a public key, but no OS
    // credential store to decrypt it. Regenerating would silently rotate the
    // installation key, so init must throw instead.
    writeFileSync(join(dir, 'signing-key.pem'), 'enc:' + Buffer.from('opaque').toString('base64'))
    writeFileSync(join(dir, 'signing-public-key.pem'), '-----BEGIN PUBLIC KEY-----\n')

    await expect(initSigningKey(dir)).rejects.toThrow(/refusing to generate a new keypair/)
  })

  it('fails closed when the private key file is empty', async () => {
    await initSigningKey(dir, ACK)
    resetSigningKey()
    writeFileSync(join(dir, 'signing-key.pem'), '')

    await expect(initSigningKey(dir, ACK)).rejects.toThrow(/refusing to generate a new keypair/)
    expect(readFileSync(join(dir, 'signing-key.pem'), 'utf-8')).toBe('')
  })
})

describe('signingKey: openssl interop', () => {
  let dir: string

  beforeEach(async () => {
    dir = mkdtempSync(join(tmpdir(), 'birdbrain-signkey-'))
    resetSigningKey()
    await initSigningKey(dir, ACK)
  })

  afterEach(() => {
    resetSigningKey()
    rmSync(dir, { recursive: true, force: true })
  })

  it.skipIf(!HAS_OPENSSL)('signature verifies under stock `openssl dgst -sha256 -verify`', () => {
    const sig = signEntryHash(SAMPLE_HASH)
    const pubPath = join(dir, 'signing-public-key.pem')
    const hashPath = join(dir, 'entryhash.txt')
    const sigPath = join(dir, 'sig.bin')
    writeFileSync(hashPath, SAMPLE_HASH) // exact signed bytes, no trailing newline
    writeFileSync(sigPath, Buffer.from(sig, 'base64'))

    const out = execFileSync(
      'openssl',
      ['dgst', '-sha256', '-verify', pubPath, '-signature', sigPath, hashPath],
      { encoding: 'utf-8' }
    )
    expect(out).toContain('Verified OK')
  })
})

describe('signingKey: verify-only key (ADR-0038)', () => {
  let dir: string

  beforeEach(async () => {
    dir = mkdtempSync(join(tmpdir(), 'birdbrain-signkey-'))
    resetSigningKey()
    await initSigningKey(dir, ACK)
  })

  afterEach(() => {
    resetSigningKey()
    rmSync(dir, { recursive: true, force: true })
  })

  it('loads the public key and verifies, but refuses to sign', () => {
    const sig = signEntryHash(SAMPLE_HASH)
    const pem = getPublicKeyPem()
    resetSigningKey()

    initVerifyOnlyKey(dir)

    expect(getPublicKeyPem()).toBe(pem)
    expect(verifyEntrySignature(SAMPLE_HASH, sig)).toBe(true)
    expect(() => signEntryHash(SAMPLE_HASH)).toThrow('Signing key not initialized')
  })

  it('drops a private key already loaded in the process', () => {
    initVerifyOnlyKey(dir)

    expect(() => signEntryHash(SAMPLE_HASH)).toThrow('Signing key not initialized')
  })
})
