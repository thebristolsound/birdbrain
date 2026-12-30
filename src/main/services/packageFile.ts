import { closeSync, openSync, readFileSync, readSync } from 'fs'
import { createHash } from 'crypto'
import type { PackageFile } from '../../packages/evidence-package-contents/index'

// The most of one file an export holds in memory while it hashes or packages it.
export const PACKAGE_FILE_CHUNK_BYTES = 1024 * 1024

function* chunksOf(path: string): Generator<Buffer> {
  const fd = openSync(path, 'r')
  try {
    const chunk = Buffer.allocUnsafe(PACKAGE_FILE_CHUNK_BYTES)
    for (;;) {
      const read = readSync(fd, chunk, 0, chunk.length, null)
      if (read === 0) return
      yield chunk.subarray(0, read)
    }
  } finally {
    closeSync(fd)
  }
}

// How much of a file is made base64 text at once. A multiple of three, so only the last piece of
// a file can carry padding, and small, because the text of a whole chunk is held outside the
// JavaScript heap, where one export of large images piles it up faster than it is collected.
const BASE64_SLICE_BYTES = 48 * 1024

// The base64 text of one file, as ASCII bytes. What a read leaves over goes before the next. The
// yielded buffer is used again for the next piece.
function* base64ChunksOf(file: PackageFile): Generator<Buffer> {
  const text = Buffer.allocUnsafe((BASE64_SLICE_BYTES / 3) * 4)
  const slice = Buffer.allocUnsafe(BASE64_SLICE_BYTES)
  let held = 0
  const encoded = (): Buffer =>
    text.subarray(0, text.write(slice.toString('base64', 0, held), 'latin1'))
  for (const chunk of file.chunks()) {
    let from = 0
    while (from < chunk.length) {
      const copied = chunk.copy(slice, held, from)
      from += copied
      held += copied
      if (held < slice.length) continue
      yield encoded()
      held = 0
    }
  }
  if (held > 0) yield encoded()
}

/** One part of a document: text, or a file whose base64 text goes there. */
export type DocumentPart = string | PackageFile

/** The bytes of a document in order, one chunk of one file in memory at a time. */
export function* documentChunks(parts: Iterable<DocumentPart>): Generator<Buffer> {
  for (const part of parts) {
    if (typeof part === 'string') yield Buffer.from(part, 'utf-8')
    else yield* base64ChunksOf(part)
  }
}

/**
 * A document as an export packages it: hashed here, and its files read again as it is written.
 * A file that changed since the export first read it stops either read (`readPackageFile`).
 */
export function documentFile(parts: readonly DocumentPart[]): Omit<PackageFile, 'bytes'> {
  const hash = createHash('sha256')
  let sizeBytes = 0
  for (const chunk of documentChunks(parts)) {
    hash.update(chunk)
    sizeBytes += chunk.length
  }
  return { sha256: hash.digest('hex'), sizeBytes, chunks: () => documentChunks(parts) }
}

const sha256 = (bytes: Buffer): string => createHash('sha256').update(bytes).digest('hex')

/**
 * A file on disk as a `PackageFile`: hashed here, one chunk at a time, and read
 * again in chunks or whole when it is packaged or reproduced. Throws when the
 * file cannot be read. Synchronous, as a whole read was, so an export that
 * reads its files between its manifest snapshot and its export entry still
 * awaits nothing in between.
 */
export function readPackageFile(path: string): PackageFile {
  const hash = createHash('sha256')
  let sizeBytes = 0
  for (const chunk of chunksOf(path)) {
    hash.update(chunk)
    sizeBytes += chunk.length
  }
  const digest = hash.digest('hex')
  const changed = (): Error =>
    new Error(`${path} changed on disk after the export first read it; no package was written.`)
  return {
    sha256: digest,
    sizeBytes,
    *chunks() {
      const again = createHash('sha256')
      let read = 0
      for (const chunk of chunksOf(path)) {
        again.update(chunk)
        read += chunk.length
        yield chunk
      }
      if (read !== sizeBytes || again.digest('hex') !== digest) throw changed()
    },
    bytes() {
      const bytes = readFileSync(path)
      if (sha256(bytes) !== digest) throw changed()
      return bytes
    }
  }
}
