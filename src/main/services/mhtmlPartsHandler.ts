import type { MhtmlPartsListing } from '@shared/types'
import type { ExtractionErrorInfo } from '@main/services/extraction/processHandler'
import { readMhtmlPartsFile, type MhtmlPartsRequest } from '@main/services/mhtmlParts'

// What the parts process does with its one message (#2183), kept out of its entry file so unit
// tests, which run without `utilityProcess`, can call it directly.

export type MhtmlPartsReply =
  { ok: true; listing: MhtmlPartsListing } | { ok: false; error: ExtractionErrorInfo }

function errorInfo(err: unknown): ExtractionErrorInfo {
  const { name, code, message } = err as NodeJS.ErrnoException
  return { name, code: code ?? null, message }
}

// Never rejects: a file that cannot be read is an `ok: false` answer.
export async function handleMhtmlPartsMessage(
  request: MhtmlPartsRequest
): Promise<MhtmlPartsReply> {
  try {
    return { ok: true, listing: await readMhtmlPartsFile(request) }
  } catch (err) {
    return { ok: false, error: errorInfo(err) }
  }
}
