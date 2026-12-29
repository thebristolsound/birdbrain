import { Decrypter, Encrypter } from 'age-encryption'

// Locks a Case Archive with a passphrase, in the age format (ADR-0071), so that the age
// command-line tool opens it without Birdbrain. The bytes inside are the archive unchanged. This is
// the only file that uses the age package, and it takes nothing from signingKey.ts: the key that
// signs a Case never encrypts one.
//
// The passphrase is used exactly as it was typed, spaces included. It is an argument here and
// nothing more: no caller may log it, store it or put it in an error.
//
// Deriving the key takes one long blocking call and about 256 MB, whatever the archive's size.

/** What stopped an encrypted archive from opening. */
type ArchiveDecryptProblem =
  // A changed header looks the same as a wrong passphrase, so nothing here can tell them apart.
  | 'passphrase-or-header'
  // The passphrase opened the header, and the contents after it were changed or cut off.
  | 'contents'

const PROBLEM_MESSAGES: Record<ArchiveDecryptProblem, string> = {
  'passphrase-or-header': 'The passphrase is wrong, or the file is damaged.',
  contents: 'The passphrase is right, but the file is damaged.'
}

class ArchiveDecryptError extends Error {
  constructor(
    readonly problem: ArchiveDecryptProblem,
    cause: unknown
  ) {
    super(PROBLEM_MESSAGES[problem], { cause })
    this.name = 'ArchiveDecryptError'
  }
}

/** The compiler does not check what a window sends, so this takes any value (ADR-0070). */
export function isUsablePassphrase(value: unknown): value is string {
  return typeof value === 'string' && value !== ''
}

export async function encryptArchive(archive: Buffer, passphrase: string): Promise<Buffer> {
  if (!isUsablePassphrase(passphrase)) {
    throw new Error('Enter a passphrase to encrypt the Case Archive.')
  }
  const encrypter = new Encrypter()
  encrypter.setPassphrase(passphrase)
  return asBuffer(await encrypter.encrypt(archive))
}

/** Returns the archive's bytes, or throws an ArchiveDecryptError and returns none of them. */
export async function decryptArchive(encrypted: Buffer, passphrase: string): Promise<Buffer> {
  const decrypter = new Decrypter()
  decrypter.addPassphrase(passphrase)
  // Given a stream, the package answers once it has read the header, before it reads the contents,
  // which is what separates the two problems.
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
    throw new ArchiveDecryptError('passphrase-or-header', err)
  }
  try {
    return Buffer.from(await new Response(contents).arrayBuffer())
  } catch (err) {
    throw new ArchiveDecryptError('contents', err)
  }
}

// The same memory seen as a Buffer, not a copy: an archive can be large.
function asBuffer(bytes: Uint8Array): Buffer {
  return Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength)
}
