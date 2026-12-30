import { randomBytes } from 'crypto'
import { closeSync, existsSync, fsyncSync, openSync, readFileSync, renameSync, writeSync } from 'fs'
import { join } from 'path'
import type { OsKeyStore } from '@main/services/osKeyStore'

// The transport's node key (#1809, the collaborative cases design's open
// question 1). The node id a peer dials is the public half of this key, and
// the Owner's `member-add` records it, so the key must survive restarts: a
// new key would leave every roster naming a node this installation no longer
// is. It sits in its own file beside the signing key and is wrapped with the
// operating system's credential store the way signingKey.ts wraps that key.
// It signs no entry, so an unprotected one needs no acknowledgement.

export const NODE_KEY_FILENAME = 'sharing-node-key'
export const NODE_KEY_BYTES = 32

// A key file that is present but cannot be turned back into a key. Never
// replaced by a fresh key: that would change the node id behind every roster.
export class NodeKeyUnreadableError extends Error {
  constructor(path: string, reason: string) {
    super(`${path} holds no usable node key: ${reason}`)
    this.name = 'NodeKeyUnreadableError'
  }
}

// Wrapped when the credential store can protect it. Otherwise the key is left
// unwrapped, as signingKey.ts does, and the next start tries again.
async function wrap(key: Buffer, keyStore: OsKeyStore | null): Promise<string> {
  const plain = key.toString('base64')
  const encrypted = (await keyStore?.encrypt(plain)) ?? null
  return encrypted === null ? plain : 'enc:' + encrypted.toString('base64')
}

// Written whole under a temporary name, fsynced and renamed, so a crash
// cannot leave a partial key file that every later start refuses.
function writeKeyFile(path: string, text: string): void {
  const partial = `${path}.partial`
  const fd = openSync(partial, 'w', 0o600)
  try {
    writeSync(fd, text)
    fsyncSync(fd)
  } finally {
    closeSync(fd)
  }
  renameSync(partial, path)
}

async function unwrap(stored: string, keyStore: OsKeyStore | null, path: string): Promise<Buffer> {
  let plain = stored.trim()
  if (plain.startsWith('enc:')) {
    if (keyStore === null) {
      throw new NodeKeyUnreadableError(path, 'the credential store that wrapped it is unavailable')
    }
    try {
      plain = (await keyStore.decrypt(Buffer.from(plain.slice(4), 'base64'))).result
    } catch (err) {
      const reason = err instanceof Error ? err.message : String(err)
      throw new NodeKeyUnreadableError(path, `the credential store refused it (${reason})`)
    }
  }
  const key = Buffer.from(plain, 'base64')
  if (key.length !== NODE_KEY_BYTES || key.toString('base64') !== plain) {
    throw new NodeKeyUnreadableError(path, `expected ${NODE_KEY_BYTES} bytes in base64`)
  }
  return key
}

// The stored key, or a new one written first. Any 32 random bytes are an
// ed25519 secret key, so the key is made here and not by the binding. A key
// stored unwrapped is wrapped once a credential store is available.
export async function loadOrCreateNodeKey(
  userDataDir: string,
  keyStore: OsKeyStore | null
): Promise<Uint8Array> {
  const path = join(userDataDir, NODE_KEY_FILENAME)
  if (existsSync(path)) {
    const stored = readFileSync(path, 'utf-8')
    const key = await unwrap(stored, keyStore, path)
    if (!stored.startsWith('enc:')) {
      const wrapped = await wrap(key, keyStore)
      if (wrapped !== stored) writeKeyFile(path, wrapped)
    }
    return key
  }
  const key = randomBytes(NODE_KEY_BYTES)
  writeKeyFile(path, await wrap(key, keyStore))
  return key
}
