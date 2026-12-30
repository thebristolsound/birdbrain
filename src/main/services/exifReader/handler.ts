import { createHash } from 'crypto'
import { open } from 'fs/promises'
import type { StoredExifRefusal } from '@shared/ipc'
import { readExif } from '../../../packages/image-exif/index'
import type { ExifResult } from '../../../packages/image-exif/types'

// What the EXIF process does with its one message (#47), kept out of its entry file so unit
// tests, which run without `utilityProcess`, can call it directly.

export interface ExifFileRequest {
  absolutePath: string
  /** The SHA-256 the file's row records. A file that no longer has it is not parsed. */
  contentHash: string
  /** The largest file to read, in bytes. */
  maxFileBytes: number
}

export type ExifFileResult =
  ExifResult | Extract<StoredExifRefusal, { status: 'changed' | 'too-large' }>

export type ExifFileReply =
  | { ok: true; result: ExifFileResult }
  | { ok: false; error: { name: string; code: string | null; message: string } }

async function readExifFile(request: ExifFileRequest): Promise<ExifFileResult> {
  const { absolutePath, contentHash, maxFileBytes: limit } = request
  const handle = await open(absolutePath, 'r')
  try {
    const { size } = await handle.stat()
    if (size > limit) return { status: 'too-large', size, limit }
    // One byte more than the size, so a file that grew meanwhile does not have the recorded hash.
    const buffer = Buffer.alloc(size + 1)
    let length = 0
    while (length < buffer.length) {
      const { bytesRead } = await handle.read(buffer, length, buffer.length - length, length)
      if (bytesRead === 0) break
      length += bytesRead
    }
    // The bytes hashed are the ones parsed.
    const bytes = buffer.subarray(0, length)
    if (createHash('sha256').update(bytes).digest('hex') !== contentHash) {
      return { status: 'changed' }
    }
    return readExif(bytes)
  } finally {
    await handle.close()
  }
}

// Never rejects: a file that cannot be read is an `ok: false` answer.
export async function handleExifMessage(request: ExifFileRequest): Promise<ExifFileReply> {
  try {
    return { ok: true, result: await readExifFile(request) }
  } catch (err) {
    const { name, code, message } = err as NodeJS.ErrnoException
    return { ok: false, error: { name, code: code ?? null, message } }
  }
}
