import type { PdfVersion, PdfVersions } from '../types'
import { inTurn, withPdf } from './document'
import { readText, TEXT_LIMITS } from './read'
import { findSaves } from './saves'

export interface PdfVersionLimits {
  /** Saves to follow back from the latest. */
  maxSaves: number
  /** Versions to read the text of. */
  maxVersions: number
  /** Characters of page text, over all versions. */
  maxText: number
  /** After this long no other version or page is started. */
  maxMilliseconds: number
}

const LIMITS: PdfVersionLimits = {
  maxSaves: 10_000,
  maxVersions: 20,
  maxText: TEXT_LIMITS.maxText,
  // The process that calls this is stopped after 60 seconds, and its answer is lost.
  maxMilliseconds: 40_000
}

/**
 * Finds the earlier versions a PDF still holds, and reads the text of the latest of them, each as
 * `readPdf` reads a file. It leaves the bytes as they are.
 */
export function readPdfVersions(
  bytes: Uint8Array,
  limits: Partial<PdfVersionLimits> = {}
): Promise<PdfVersions> {
  return inTurn(() => readVersions(bytes, { ...LIMITS, ...limits }))
}

async function readVersions(
  bytes: Uint8Array,
  { maxSaves, maxVersions, maxText, maxMilliseconds }: PdfVersionLimits
): Promise<PdfVersions> {
  const until = Date.now() + maxMilliseconds
  const latin1 = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString('latin1')
  const { ends, record } = findSaves(latin1, maxSaves)
  const versions: PdfVersion[] = []
  let room = maxText
  let stopped: PdfVersions['stopped'] = null
  for (const [index, size] of ends.entries()) {
    if (versions.length === maxVersions) stopped = 'count'
    else if (room <= 0) stopped = 'text'
    else if (Date.now() >= until) stopped = 'time'
    if (stopped) break
    // A copy, since the library takes over what it is given. A Buffer's own `slice` makes none.
    const copy = new Uint8Array(bytes.subarray(0, size))
    const text = await withPdf<PdfVersion['text']>(copy, async (open) => ({
      status: 'read',
      ...(await readText(open, { ...TEXT_LIMITS, maxText: room, until }))
    }))
    if (text.status === 'read') {
      room -= text.pages.reduce((sum, page) => sum + (page?.length ?? 0), 0)
    }
    versions.push({ number: ends.length - index, size, text })
  }
  return { status: 'read', found: ends.length, versions, stopped, record }
}
