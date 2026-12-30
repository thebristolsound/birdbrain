import { describe, it, expect, vi } from 'vitest'
import { createOsKeyStore } from '@main/services/osKeyStore'
import { fakeSafeStorage } from '../../helpers/fakeSafeStorage'

const refuse = async (): Promise<never> => {
  throw new Error('keychain locked')
}

describe('osKeyStore: can this machine protect a secret', () => {
  it.each([
    ['linux', 'v10', false],
    ['linux', 'v11', true],
    ['linux', 'v12', true],
    ['win32', 'v10', true],
    ['darwin', 'v10', true]
  ] as const)('on %s, the prefix %s: %s', async (platform, prefix, expected) => {
    const store = createOsKeyStore(fakeSafeStorage(prefix), platform)
    expect(await store.canProtect()).toBe(expected)
    const encrypted = await store.encrypt('secret')
    if (expected) expect(encrypted?.toString()).toBe(`${prefix}terces`)
    else expect(encrypted).toBeNull()
    expect(store.isProtected(Buffer.from(`${prefix}terces`))).toBe(expected)
  })

  it.each([
    ['a refused encrypt', { encryptStringAsync: refuse }],
    ['an empty result', { encryptStringAsync: async () => Buffer.alloc(0) }]
  ])('takes %s for unprotected on every platform', async (_, overrides) => {
    for (const platform of ['linux', 'win32', 'darwin'] as const) {
      const store = createOsKeyStore(fakeSafeStorage('v11', overrides), platform)
      expect(await store.canProtect()).toBe(false)
      expect(await store.encrypt('secret')).toBeNull()
    }
  })

  it.each([
    ['answers no', async () => false],
    ['fails', refuse]
  ])('encrypts nothing when the availability call %s', async (_, isAsyncEncryptionAvailable) => {
    const encryptStringAsync = vi.fn(async () => Buffer.from('v11x'))
    const store = createOsKeyStore(
      fakeSafeStorage('v11', { isAsyncEncryptionAvailable, encryptStringAsync }),
      'linux'
    )
    expect(await store.canProtect()).toBe(false)
    expect(await store.encrypt('secret')).toBeNull()
    expect(encryptStringAsync).not.toHaveBeenCalled()
  })
})

describe('osKeyStore: decrypt', () => {
  it('gives the text and whether the store asks for it to be encrypted again', async () => {
    const store = createOsKeyStore(
      fakeSafeStorage('v11', {
        decryptStringAsync: async () => ({ result: 'secret', shouldReEncrypt: true })
      }),
      'linux'
    )
    expect(await store.decrypt(Buffer.from('v11x'))).toEqual({
      result: 'secret',
      shouldReEncrypt: true
    })
  })

  it('rejects when the store refuses', async () => {
    const store = createOsKeyStore(fakeSafeStorage('v11', { decryptStringAsync: refuse }), 'linux')
    await expect(store.decrypt(Buffer.from('v11x'))).rejects.toThrow('keychain locked')
  })
})
