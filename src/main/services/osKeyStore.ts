// Whether this machine can protect a secret at rest, and the encryption itself, on Electron's
// asynchronous `safeStorage` calls (#588). Electron 46 removes the synchronous ones.
//
// `isAsyncEncryptionAvailable()` alone does not answer the question. On Linux without a Secret
// Service it still says yes, and Chromium then encrypts with a key that is fixed in its source
// (components/os_crypt/async/browser/posix_key_provider.cc). Only the prefix of the result shows
// it: `v10` for the fixed key, another for a key of the operating system. On Windows and macOS
// `v10` is the operating system's own key.
//
// This module imports nothing from Electron: signingKey.ts imports it, and is itself loaded for
// every unit test before a test file can mock Electron.

const LINUX_FIXED_KEY_PREFIX = 'v10'

export interface DecryptedSecret {
  result: string
  // The store has a newer key than the one that encrypted this.
  shouldReEncrypt: boolean
}

// The part of Electron's `safeStorage` this module uses.
export interface AsyncSafeStorage {
  isAsyncEncryptionAvailable(): Promise<boolean>
  encryptStringAsync(plain: string): Promise<Buffer>
  decryptStringAsync(encrypted: Buffer): Promise<DecryptedSecret>
}

export interface OsKeyStore {
  canProtect(): Promise<boolean>
  // Null when the store refuses or can use the fixed key only, so that no caller stores such a
  // result as if it were protected.
  encrypt(plain: string): Promise<Buffer | null>
  // Rejects when the store refuses.
  decrypt(encrypted: Buffer): Promise<DecryptedSecret>
  // Whether bytes that were encrypted earlier need a key of the operating system to read.
  isProtected(encrypted: Buffer): boolean
}

export function createOsKeyStore(
  safeStorage: AsyncSafeStorage,
  platform: NodeJS.Platform
): OsKeyStore {
  function isProtected(encrypted: Buffer): boolean {
    if (encrypted.length === 0) return false
    const prefix = encrypted.subarray(0, LINUX_FIXED_KEY_PREFIX.length).toString('latin1')
    return platform !== 'linux' || prefix !== LINUX_FIXED_KEY_PREFIX
  }

  async function encrypt(plain: string): Promise<Buffer | null> {
    try {
      if (!(await safeStorage.isAsyncEncryptionAvailable())) return null
      const encrypted = await safeStorage.encryptStringAsync(plain)
      return isProtected(encrypted) ? encrypted : null
    } catch {
      return null
    }
  }

  return {
    canProtect: async () => (await encrypt('probe')) !== null,
    encrypt,
    decrypt: (encrypted) => safeStorage.decryptStringAsync(encrypted),
    isProtected
  }
}
