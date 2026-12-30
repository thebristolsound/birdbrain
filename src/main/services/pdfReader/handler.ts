import { createHash } from 'crypto'
import { open } from 'fs/promises'
import type { StoredPdfRefusal } from '@shared/ipc'
import { readPdf } from '../../../packages/pdf-document/index'
import type { PdfResult } from '../../../packages/pdf-document/types'

// What the PDF process does with its one message (#1190), kept out of its entry file so unit
// tests, which run without `utilityProcess`, can call it directly.

export interface PdfFileRequest {
  absolutePath: string
  /** The SHA-256 the file's row records. A file that no longer has it is not parsed. */
  contentHash: string
  /** The largest file to read, in bytes. */
  maxFileBytes: number
}

export type PdfFileResult =
  PdfResult | Extract<StoredPdfRefusal, { status: 'changed' | 'too-large' }>

export type PdfFileReply =
  | { ok: true; result: PdfFileResult }
  | { ok: false; error: { name: string; code: string | null; message: string } }

async function readPdfFile(request: PdfFileRequest): Promise<PdfFileResult> {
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
    const bytes = buffer.subarray(0, length)
    // Hashed first: the reader takes over the bytes, and these are the ones it parses.
    if (createHash('sha256').update(bytes).digest('hex') !== contentHash) {
      return { status: 'changed' }
    }
    return await readPdf(bytes)
  } finally {
    await handle.close()
  }
}

// Never rejects: a file that cannot be read is an `ok: false` answer.
export async function handlePdfMessage(request: PdfFileRequest): Promise<PdfFileReply> {
  try {
    return { ok: true, result: await readPdfFile(request) }
  } catch (err) {
    const { name, code, message } = err as NodeJS.ErrnoException
    return { ok: false, error: { name, code: code ?? null, message } }
  }
}
