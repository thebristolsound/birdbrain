import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'fs'
import { join } from 'path'
import { tmpdir } from 'os'
import { irohBinding } from '@main/services/sharing/irohTransport'
import {
  NODE_KEY_BYTES,
  NODE_KEY_FILENAME,
  NodeKeyUnreadableError,
  loadOrCreateNodeKey
} from '@main/services/sharing/nodeKey'
import { createOsKeyStore } from '@main/services/osKeyStore'
import { fakeSafeStorage } from '../../../helpers/fakeSafeStorage'

// The transport's node key (#1809): one per installation, kept across
// restarts so the node id every roster records stays this installation's.

// A credential store that reverses the text, standing in for safeStorage.
const reversing = createOsKeyStore(fakeSafeStorage('v11'), 'linux')

const locked = async (): Promise<never> => {
  throw new Error('keychain locked')
}

describe('node key (#1809)', () => {
  let root: string
  let dir: string

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'bb-node-key-'))
  })

  afterEach(() => {
    rmSync(root, { recursive: true, force: true })
  })

  const fresh = (name: string): string => mkdtempSync(join(root, `${name}-`))

  it('writes a 32-byte key once and reads the same key back', async () => {
    dir = fresh('a')
    const first = await loadOrCreateNodeKey(dir, null)
    expect(first).toHaveLength(NODE_KEY_BYTES)
    expect(Buffer.from(await loadOrCreateNodeKey(dir, null))).toEqual(Buffer.from(first))
    if (process.platform !== 'win32') {
      expect(statSync(join(dir, NODE_KEY_FILENAME)).mode & 0o777).toBe(0o600)
    }
  })

  it('makes a different key in a fresh user-data directory', async () => {
    const a = await loadOrCreateNodeKey(fresh('a'), null)
    const b = await loadOrCreateNodeKey(fresh('b'), null)
    expect(Buffer.from(a)).not.toEqual(Buffer.from(b))
  })

  it('gives the same node id across restarts and a different one in a fresh directory', async () => {
    const binding = irohBinding()
    if (binding === null) return
    const idOf = (key: Uint8Array): string => binding.SecretKey.fromBytes(key).public().toString()
    dir = fresh('a')
    const id = idOf(await loadOrCreateNodeKey(dir, null))
    expect(idOf(await loadOrCreateNodeKey(dir, null))).toBe(id)
    expect(idOf(await loadOrCreateNodeKey(fresh('b'), null))).not.toBe(id)
  })

  // Rosters record the node id, so a stored key must keep the id it had under
  // the binding that shipped before. 1.2.0 gave these ids for these keys.
  it.each([
    [0x11, 'd04ab232742bb4ab3a1368bd4615e4e6d0224ab71a016baf8520a332c9778737'],
    [0x22, 'a09aa5f47a6759802ff955f8dc2d2a14a5c99d23be97f864127ff9383455a4f0']
  ])('gives a stored key the node id version 1.2.0 of the binding gave it', async (fill, id) => {
    const binding = irohBinding()
    if (binding === null) throw new Error('the real binding did not load')
    dir = fresh('a')
    writeFileSync(join(dir, NODE_KEY_FILENAME), Buffer.alloc(32, fill).toString('base64'))
    const key = await loadOrCreateNodeKey(dir, null)
    expect(binding.SecretKey.fromBytes(key).public().toString()).toBe(id)
  })

  it('wraps the key with the credential store when one is available', async () => {
    dir = fresh('a')
    const key = await loadOrCreateNodeKey(dir, reversing)
    const stored = readFileSync(join(dir, NODE_KEY_FILENAME), 'utf-8')
    expect(stored.startsWith('enc:')).toBe(true)
    expect(stored).not.toContain(Buffer.from(key).toString('base64'))
    expect(Buffer.from(await loadOrCreateNodeKey(dir, reversing))).toEqual(Buffer.from(key))
  })

  it('stores the key unwrapped when no credential store is available', async () => {
    dir = fresh('a')
    const unavailable = createOsKeyStore(
      fakeSafeStorage('v11', { isAsyncEncryptionAvailable: async () => false }),
      'linux'
    )
    const key = await loadOrCreateNodeKey(dir, unavailable)
    expect(readFileSync(join(dir, NODE_KEY_FILENAME), 'utf-8')).toBe(
      Buffer.from(key).toString('base64')
    )
  })

  it('never replaces a wrapped key it cannot unwrap', async () => {
    dir = fresh('a')
    await loadOrCreateNodeKey(dir, reversing)
    const before = readFileSync(join(dir, NODE_KEY_FILENAME), 'utf-8')
    await expect(loadOrCreateNodeKey(dir, null)).rejects.toThrow(NodeKeyUnreadableError)
    const refusing = createOsKeyStore(
      fakeSafeStorage('v11', { decryptStringAsync: locked }),
      'linux'
    )
    await expect(loadOrCreateNodeKey(dir, refusing)).rejects.toThrow('keychain locked')
    expect(readFileSync(join(dir, NODE_KEY_FILENAME), 'utf-8')).toBe(before)
  })

  it('refuses a key file that does not hold 32 bytes of base64', async () => {
    dir = fresh('a')
    for (const text of ['', 'AAAA', 'not base64 at all!', Buffer.alloc(33).toString('base64')]) {
      writeFileSync(join(dir, NODE_KEY_FILENAME), text)
      await expect(loadOrCreateNodeKey(dir, null)).rejects.toThrow(NodeKeyUnreadableError)
    }
  })

  it('stores the key unwrapped when the credential store refuses to wrap it', async () => {
    const dir = fresh('a')
    const refusing = createOsKeyStore(
      fakeSafeStorage('v11', { encryptStringAsync: locked }),
      'linux'
    )
    const key = await loadOrCreateNodeKey(dir, refusing)
    expect(readFileSync(join(dir, NODE_KEY_FILENAME), 'utf-8')).toBe(
      Buffer.from(key).toString('base64')
    )
  })

  it('wraps a key stored unwrapped once a credential store is available', async () => {
    const dir = fresh('a')
    const key = await loadOrCreateNodeKey(dir, null)
    expect(Buffer.from(await loadOrCreateNodeKey(dir, reversing))).toEqual(Buffer.from(key))
    expect(readFileSync(join(dir, NODE_KEY_FILENAME), 'utf-8').startsWith('enc:')).toBe(true)
    expect(Buffer.from(await loadOrCreateNodeKey(dir, reversing))).toEqual(Buffer.from(key))
  })

  it('counts the key fixed in Chromium on Linux as no credential store (#588)', async () => {
    const dir = fresh('a')
    const fixedKey = createOsKeyStore(fakeSafeStorage('v10'), 'linux')
    const key = await loadOrCreateNodeKey(dir, fixedKey)
    expect(readFileSync(join(dir, NODE_KEY_FILENAME), 'utf-8')).toBe(
      Buffer.from(key).toString('base64')
    )
    expect(Buffer.from(await loadOrCreateNodeKey(dir, reversing))).toEqual(Buffer.from(key))
    expect(readFileSync(join(dir, NODE_KEY_FILENAME), 'utf-8').startsWith('enc:')).toBe(true)
    await expect(loadOrCreateNodeKey(dir, fixedKey)).rejects.toThrow(NodeKeyUnreadableError)
  })

  it('leaves no partial file beside the key', async () => {
    const dir = fresh('a')
    await loadOrCreateNodeKey(dir, null)
    expect(readdirSync(dir)).toEqual([NODE_KEY_FILENAME])
  })
})
