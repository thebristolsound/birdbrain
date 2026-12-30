/**
 * Re-reads a span an engine shows, from the stored files alone (engine plan, E17). The hashing,
 * slicing and comparison are its own, so a fault in those steps of the app's check in
 * `claimCheck.ts` cannot hide itself here. The two share the page decoder,
 * `listHtmlPartsInMhtml()` (under `readHtmlParts()` here), the manifest reader
 * `readManifestSnapshot()` and the Capture store's `readArtifact()`: a fault in one of those is
 * hidden from both.
 */

import { createHash } from 'crypto'
import type { CaptureStore } from '@main/services/captureStore'
import { readHtmlParts } from '@main/services/htmlParts'
import { readManifestSnapshot } from '@main/services/manifest'
import type { SpanView } from '@shared/investigation'

type StoredSpan = Pick<SpanView, 'exhibitId' | 'contentHash' | 'locator' | 'value'>

/** Null when the span resolves, and otherwise why it does not. */
export type SpanResolver = (span: StoredSpan) => string | null

type FileStore = Pick<CaptureStore, 'caseDir' | 'readArtifact'>

const sha256 = (bytes: Buffer): string => createHash('sha256').update(bytes).digest('hex')

/**
 * A resolver over one Case. It takes each Capture's hashes and URL from the Case's signed chain,
 * never from the database, and reads each Exhibit's files once, so the Case must not change while
 * it is in use. It does not verify the chain itself.
 */
export function spanResolver(store: FileStore, caseId: string): SpanResolver {
  const { entries } = readManifestSnapshot(store.caseDir(caseId))
  const exhibits = new Map<string, ExhibitText>()
  return (span) => {
    const { exhibitId } = span
    const exhibit = exhibits.get(exhibitId) ?? readExhibit(store, caseId, exhibitId, entries)
    exhibits.set(exhibitId, exhibit)
    return typeof exhibit === 'string' ? exhibit : resolveIn(exhibit, span)
  }
}

/** Each representation of a stored Exhibit, or why it or one of them cannot be used. */
type ExhibitText = string | { contentHash: string; url: Read; text: Read; parts: Read[] }
type Read = { content: string } | { refused: string }

function readExhibit(
  store: FileStore,
  caseId: string,
  exhibitId: string,
  entries: Record<string, unknown>[]
): ExhibitText {
  const signed = entries.filter((e) => e.type === 'capture' && e.captureId === exhibitId)
  if (signed.length !== 1) return `${signed.length} signed capture entries, not 1`
  const { contentHash, textHash, url } = signed[0]
  if (typeof contentHash !== 'string' || typeof url !== 'string') {
    return 'the signed entry lacks its Content Hash or URL'
  }
  const page = store.readArtifact(caseId, exhibitId, 'mhtml')
  if (!page) return 'the stored page is missing'
  if (sha256(page) !== contentHash) return 'the stored page does not hash to its Content Hash'
  const parts: Read[] = []
  for (const { html, part } of readHtmlParts(page, url).parts) parts[part] = { content: html }
  const text = readText(store, caseId, exhibitId, textHash)
  return { contentHash, url: { content: url }, text, parts }
}

function readText(store: FileStore, caseId: string, exhibitId: string, textHash: unknown): Read {
  if (typeof textHash !== 'string') return { refused: 'the signed entry has no text hash' }
  const file = store.readArtifact(caseId, exhibitId, 'txt')
  if (!file) return { refused: 'the text file is missing' }
  if (sha256(file) !== textHash) return { refused: 'the text file does not hash to its text hash' }
  return { content: file.toString('utf-8') }
}

function resolveIn(exhibit: Exclude<ExhibitText, string>, span: StoredSpan): string | null {
  const { representation, part, start, end } = span.locator
  if (span.contentHash !== exhibit.contentHash) return 'the span names another Content Hash'
  const read = {
    'capture-url': exhibit.url,
    text: exhibit.text,
    'html-part': exhibit.parts[part ?? -1]
  }[representation]
  if (!read) return `part ${part} is not a readable part of the stored page`
  if ('refused' in read) return read.refused
  if (representation === 'capture-url' && span.value !== read.content) {
    return "the value is not the signed entry's URL"
  }
  // slice() counts a negative offset from the end, and an empty value is in every text.
  const within = Number.isInteger(start) && start >= 0 && start < end && end <= read.content.length
  return within && read.content.slice(start, end) === span.value
    ? null
    : 'the value is not at its place'
}
