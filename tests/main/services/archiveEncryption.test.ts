import { readFileSync } from 'fs'
import { join } from 'path'
import { beforeAll, describe, expect, it } from 'vitest'
import {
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
        'This file is damaged, or it is not locked with a passphrase in a way that Birdbrain can open.',
      problem: 'unsupported-lock'
    })
  })

  it('says that a file encrypted twice is encrypted again inside', async () => {
    const twice = await encryptArchive(encrypted, PASSPHRASE)
    await expect(decryptArchive(twice, PASSPHRASE)).rejects.toMatchObject({
      message:
        'The passphrase is right, but the file inside is encrypted again. Birdbrain cannot import it.',
      problem: 'encrypted-again'
    })
  })

  it.each([
    ['16 bytes after its header', () => encrypted.subarray(0, contentsStart + 16)],
    ['a byte changed in the middle', () => withByteChanged(encrypted, encrypted.length >> 1)],
    ['its last byte changed', () => withByteChanged(encrypted, encrypted.length - 1)],
    ['its last byte cut off', () => encrypted.subarray(0, -1)],
    ['its last chunk cut off', () => encrypted.subarray(0, contentsStart + 16 + 65_536 + 16)]
  ])('reports a file with %s as damaged', async (_, damage) => {
    await expect(decryptArchive(damage(), PASSPHRASE)).rejects.toMatchObject({
      message: CONTENTS_PROBLEM,
      problem: 'contents'
    })
  })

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
