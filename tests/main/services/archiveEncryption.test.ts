import { readFileSync } from 'fs'
import { join } from 'path'
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import {
  ArchiveDecryptError,
  decryptArchive,
  encryptArchive,
  isEncryptedArchive
} from '@main/services/archiveEncryption'

// Leading, trailing and doubled spaces, so a passphrase that is trimmed or collapsed opens nothing.
const PASSPHRASE = '  brass anchor  tidal maple '

// More than one 64 KiB chunk, so the chunk counter and the last-chunk flag both matter.
const PLAINTEXT = Buffer.from(Uint8Array.from({ length: 70_000 }, (_, i) => i % 251))

const HEADER_PROBLEM = 'The passphrase is wrong, or the file is damaged.'
const CONTENTS_PROBLEM = 'The passphrase is right, but the file is damaged.'

const withByteChanged = (bytes: Buffer, at: number): Buffer => {
  const changed = Buffer.from(bytes)
  changed[at] ^= 0x01
  return changed
}

// Most tests here derive a key, which takes about ten seconds on a busy CI runner.
describe('archiveEncryption', { timeout: 60_000 }, () => {
  let encrypted: Buffer
  // The header ends with the line that starts `--- `; the encrypted contents follow it.
  let contentsStart: number

  afterEach(() => {
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
  })

  beforeAll(async () => {
    encrypted = await encryptArchive(PLAINTEXT, PASSPHRASE)
    contentsStart = encrypted.indexOf('\n', encrypted.indexOf('\n--- ') + 1) + 1
  })

  // Written by the age command-line tool, version 1.3.2 (`age -p -o age-cli-1.3.2.age <file>`),
  // from the bytes of PLAINTEXT and with PASSPHRASE typed at its prompt.
  it('opens a file the age command-line tool wrote', async () => {
    const file = readFileSync(join(__dirname, '../../fixtures/age/age-cli-1.3.2.age'))
    expect((await decryptArchive(file, PASSPHRASE)).equals(PLAINTEXT)).toBe(true)
  })

  it('writes an age file locked by one passphrase at work factor 18, and opens it again', async () => {
    const [version, stanza] = encrypted.toString('latin1').split('\n')
    expect(version).toBe('age-encryption.org/v1')
    expect(stanza).toMatch(/^-> scrypt [A-Za-z0-9+/]{22} 18$/)
    expect((await decryptArchive(encrypted, PASSPHRASE)).equals(PLAINTEXT)).toBe(true)
  })

  // The size limit of a Case Archive leaves room for this much and no more than a few mebibytes.
  it('adds 166 bytes and 16 for each 64 KiB begun', () => {
    expect(encrypted.length).toBe(PLAINTEXT.length + 166 + 2 * 16)
  })

  it.each([
    ['another passphrase', 'brass anchor'],
    ['the same words with the outer spaces dropped', PASSPHRASE.trim()]
  ])('does not open with %s, and does not repeat it in the error', async (_, attempt) => {
    const error = await decryptArchive(encrypted, attempt).catch((err: unknown) => err)
    expect(error).toMatchObject({ message: HEADER_PROBLEM, problem: 'passphrase-or-header' })
    expect(String((error as Error).stack)).not.toContain(attempt)
  })

  // The package reads the 16 bytes after the header along with it, so a cut there counts as the
  // header's. The next test has the first cut that does not.
  it.each([
    ['its salt changed', () => withByteChanged(encrypted, encrypted.indexOf('-> scrypt ') + 10)],
    ['its header MAC changed', () => withByteChanged(encrypted, encrypted.indexOf('\n--- ') + 5)],
    ['nothing after its header', () => encrypted.subarray(0, contentsStart)],
    ['15 bytes after its header', () => encrypted.subarray(0, contentsStart + 15)]
  ])('reports a file with %s as it does a wrong passphrase', async (_, damage) => {
    await expect(decryptArchive(damage(), PASSPHRASE)).rejects.toMatchObject({
      message: HEADER_PROBLEM,
      problem: 'passphrase-or-header'
    })
  })

  // The header is read before any key is derived, so an edited one stands for a file made that way.
  it.each([
    ['a work factor above 20', ' 18\n', ' 21\n'],
    ["a recipient's key", '-> scrypt ', '-> X25519 ']
  ])('says that no passphrase opens a file locked with %s', async (_, from, to) => {
    const at = encrypted.indexOf(from)
    const file = Buffer.concat([
      encrypted.subarray(0, at),
      Buffer.from(to),
      encrypted.subarray(at + from.length)
    ])
    await expect(decryptArchive(file, PASSPHRASE)).rejects.toMatchObject({
      message:
        'Birdbrain cannot open this file: it is damaged, or it is locked in a way that Birdbrain does not support.',
      problem: 'unsupported-lock'
    })
  })

  it('says that a file is encrypted twice', async () => {
    const twice = await encryptArchive(encrypted, PASSPHRASE)
    await expect(decryptArchive(twice, PASSPHRASE)).rejects.toMatchObject({
      message: 'Birdbrain cannot import this file because it is encrypted twice.',
      problem: 'encrypted-again'
    })
  })

  it.each([
    ['16 bytes after its header', () => encrypted.subarray(0, contentsStart + 16)],
    ['a byte changed in the middle', () => withByteChanged(encrypted, encrypted.length >> 1)],
    ['its last byte changed', () => withByteChanged(encrypted, encrypted.length - 1)],
    ['its last byte cut off', () => encrypted.subarray(0, -1)],
    ['its last chunk cut short', () => encrypted.subarray(0, contentsStart + 16 + 65_536 + 31)],
    ['its last chunk cut off', () => encrypted.subarray(0, contentsStart + 16 + 65_536 + 16)]
  ])('reports a file with %s as damaged', async (_, damage) => {
    await expect(decryptArchive(damage(), PASSPHRASE)).rejects.toMatchObject({
      message: CONTENTS_PROBLEM,
      problem: 'contents'
    })
  })

  // The damaged files above are the other half of this: none of them may give this message.
  it.each([
    [
      'derive the key',
      () => {
        // The package's one large array is the workspace for the key. This one asks for more than
        // the engine can give, so the error is the engine's own.
        class Int32ArrayTooLarge extends Int32Array {
          constructor(length: number) {
            super(length > 1_000_000 ? Number.MAX_SAFE_INTEGER : length)
          }
        }
        vi.stubGlobal('Int32Array', Int32ArrayTooLarge)
      }
    ],
    [
      'hold the archive',
      () => {
        vi.spyOn(Response.prototype, 'arrayBuffer').mockImplementation(
          async () => new ArrayBuffer(Number.MAX_SAFE_INTEGER)
        )
      }
    ]
  ])(
    'blames neither passphrase nor file when too little memory is free to %s',
    async (_, limit) => {
      limit()
      const error = await decryptArchive(encrypted, PASSPHRASE).catch((err: unknown) => err)
      expect(error).toMatchObject({
        message: 'This computer does not have enough free memory to open the file.',
        cause: expect.any(RangeError)
      })
      expect(error).not.toBeInstanceOf(ArchiveDecryptError)
    }
  )

  it('knows an encrypted archive by its first bytes', () => {
    expect(isEncryptedArchive(encrypted)).toBe(true)
    expect(isEncryptedArchive(PLAINTEXT)).toBe(false)
    expect(isEncryptedArchive(encrypted.subarray(0, 21))).toBe(false)
    expect(isEncryptedArchive(Buffer.concat([Buffer.from('\n'), encrypted]))).toBe(false)
    expect(isEncryptedArchive(Buffer.alloc(0))).toBe(false)
    // The armored text form, which Birdbrain does not open.
    expect(isEncryptedArchive(Buffer.from('-----BEGIN AGE ENCRYPTED FILE-----\n'))).toBe(false)
  })

  // `undefined` and `null` stand for a caller the compiler did not check.
  it.each(['', undefined, null])('refuses to encrypt with %j as the passphrase', async (value) => {
    await expect(encryptArchive(PLAINTEXT, value as string)).rejects.toThrow(
      'Enter a passphrase to encrypt the Case Archive.'
    )
  })
})
