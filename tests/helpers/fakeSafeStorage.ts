import type { AsyncSafeStorage } from '@main/services/osKeyStore'

// Electron's asynchronous `safeStorage`, as Electron 45 behaves: it reports itself available
// whatever it encrypts with, and only the prefix tells the operating system's key ("v11" under
// Linux's Secret Service) from the key fixed in Chromium's source ("v10" on Linux). The text is
// reversed, not encrypted, so a test sees that it was wrapped.
export function fakeSafeStorage(
  prefix: string,
  overrides: Partial<AsyncSafeStorage> = {}
): AsyncSafeStorage {
  return {
    isAsyncEncryptionAvailable: async () => true,
    encryptStringAsync: async (plain) => Buffer.from(prefix + [...plain].reverse().join('')),
    decryptStringAsync: async (encrypted) => {
      const text = encrypted.toString()
      if (!text.startsWith(prefix)) throw new Error('Error while decrypting the ciphertext')
      return {
        result: [...text.slice(prefix.length)].reverse().join(''),
        shouldReEncrypt: false
      }
    },
    ...overrides
  }
}
