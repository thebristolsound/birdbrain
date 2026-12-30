import { Decrypter, Encrypter } from 'age-encryption'

// Locks a Case Archive with a passphrase, in the age format (ADR-0071), so that the age
// command-line tool opens it without Birdbrain. The bytes inside are the archive unchanged. This is
// the only file that uses the age package, and it takes nothing from signingKey.ts: the key that
// signs a Case never encrypts one.
//
// The passphrase is used exactly as it was typed, spaces included. It is an argument here and
// nothing more: no caller may log it, store it or put it in an error.
//
// Deriving the key takes one long blocking call. It needs about 256 MB at the usual work factor,
// and up to 1 GB for a file made with the highest one accepted.

// The first line of every binary age file of this version, which is how one is known. The armored
// text form, which `age -a` writes, starts with another line and is not recognised.
const AGE_FIRST_LINE = Buffer.from('age-encryption.org/v1\n')

// The start of a file that a passphrase can open. The number is the work factor, and the package
// refuses one above 20, whose key would need more than 1 GB to derive.
const PASSPHRASE_HEADER = /^age-encryption\.org\/v1\n-> scrypt \S+ (?:[1-9]|1\d|20)\n/

/** What stopped an encrypted archive from opening. */
type ArchiveDecryptProblem =
  // Nobody gave a passphrase, so nothing about the contents was read.
  | 'not-opened'
  // The header did not open. A changed salt or wrapped key cannot be told from a wrong passphrase,
  // so both are reported alike. That includes a file cut off within the 16 bytes after the header,
  // which the package reads before it answers.
  | 'passphrase-or-header'
  // No passphrase can open the file here: its header names a recipient's key or a work factor above
  // the package's limit, or damage makes it look so. The package never compared the passphrase.
  | 'unsupported-lock'
  // The passphrase opened the header, and what follows it was changed, or cut off later than that.
  | 'contents'
  // The passphrase opened the file, and what it held is an age file too.
  | 'encrypted-again'

const PROBLEM_MESSAGES: Record<ArchiveDecryptProblem, string> = {
  'not-opened': 'This Case Archive is encrypted. Enter its passphrase to open it.',
  'passphrase-or-header': 'The passphrase is wrong, or the file is damaged.',
  'unsupported-lock':
    'This file is damaged, or it is not locked with a passphrase in a way that Birdbrain can open.',
  contents: 'The passphrase is right, but the file is damaged.',
  'encrypted-again':
    'The passphrase is right, but the file inside is encrypted again. Birdbrain cannot import it.'
}

// Running out of memory says nothing about the passphrase or the file, so it is not one of the
// problems above. The engine reports it as a RangeError, which no damage to a file raises: the
// package refuses a damaged file with a plain Error.
const NO_MEMORY = 'This computer does not have enough free memory to open the file.'

export class ArchiveDecryptError extends Error {
  constructor(
    readonly problem: ArchiveDecryptProblem,
    cause?: unknown
  ) {
    super(PROBLEM_MESSAGES[problem], { cause })
    this.name = 'ArchiveDecryptError'
  }
}

/** The compiler does not check what a window sends, so this takes any value (ADR-0070). */
export function isUsablePassphrase(value: unknown): value is string {
  return typeof value === 'string' && value !== ''
}

/** Reads the file's first bytes and never its name, which anyone can change. */
export function isEncryptedArchive(file: Buffer): boolean {
  return file.subarray(0, AGE_FIRST_LINE.length).equals(AGE_FIRST_LINE)
}

export async function encryptArchive(archive: Buffer, passphrase: string): Promise<Buffer> {
  if (!isUsablePassphrase(passphrase)) {
    throw new Error('Enter a passphrase to encrypt the Case Archive.')
  }
  const encrypter = new Encrypter()
  encrypter.setPassphrase(passphrase)
  return asBuffer(await encrypter.encrypt(archive))
}

/**
 * Returns the archive's bytes, or throws and returns none of them. The error is an
 * ArchiveDecryptError, or a plain one when there is too little free memory.
 */
export async function decryptArchive(encrypted: Buffer, passphrase: string): Promise<Buffer> {
  const decrypter = new Decrypter()
  decrypter.addPassphrase(passphrase)
  // Given a stream, the package answers once it has read the header and the 16 bytes after it,
  // before it reads the contents, which is what separates the two problems.
  const file = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(encrypted)
      controller.close()
    }
  })
  let contents: ReadableStream<Uint8Array>
  try {
    contents = await decrypter.decrypt(file)
  } catch (err) {
    if (err instanceof RangeError) throw new Error(NO_MEMORY, { cause: err })
    const takesPassphrase = PASSPHRASE_HEADER.test(encrypted.toString('latin1', 0, 128))
    throw new ArchiveDecryptError(
      takesPassphrase ? 'passphrase-or-header' : 'unsupported-lock',
      err
    )
  }
  let archive: Buffer
  try {
    archive = Buffer.from(await new Response(contents).arrayBuffer())
  } catch (err) {
    if (err instanceof RangeError) throw new Error(NO_MEMORY, { cause: err })
    throw new ArchiveDecryptError('contents', err)
  }
  if (isEncryptedArchive(archive)) throw new ArchiveDecryptError('encrypted-again')
  return archive
}

// The same memory seen as a Buffer, not a copy: an archive can be large.
function asBuffer(bytes: Uint8Array): Buffer {
  return Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength)
}
