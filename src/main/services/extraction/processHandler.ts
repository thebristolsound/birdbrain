import { createHash } from 'crypto'
import { existsSync, readFileSync } from 'fs'
import type { Selector } from '@shared/types'
import { extractData } from '@main/services/dataExtractor'
import type { ExtractedDatum } from '@main/services/dataExtractor'
import { htmlFromStoredPage } from '@main/services/extraction/extractionSource'
import { walkMhtml } from '@main/services/mhtmlDecoder'
import { DEFAULT_REGEX_TIMEOUT_MS, type SafeRegexOutcome } from '@main/services/safeRegex'
import { extractFields, type FieldBuildData } from '@main/services/search/fieldExtractor'
import { selectorMatchOutcome } from '@main/services/selectorMatch'

// The work the extraction utility process does for one Capture (#598), and for the launched
// browser's live Selector check (#2423), kept out of its entry file so unit tests, which run
// without `utilityProcess`, can call it directly. The main process names the stored files; the
// Capture Store is still the only module that decides where they live.

export interface ExtractionRequest {
  mhtmlPath: string
  // A legacy pre-v11 Capture's page, read only when there is no MHTML.
  htmlPath: string
  fieldUrl?: string
  textPath?: string
}

export interface ExtractionRequestMessage extends ExtractionRequest {
  id: number
}

// What crosses back to the main process when extraction throws: an Error's name
// and errno code survive the trip, the stack does not.
export interface ExtractionErrorInfo {
  name: string
  code: string | null
  message: string
}

// Why an answer with no rows had no HTML to extract from: neither page file was there, the one
// read is empty or damaged so that no part of a page is found in it, or it has parts and none
// is HTML. A Capture of an image, an SVG or an XHTML page is a sound MHTML with no text/html
// part, so `empty-page` alone does not mean a damaged file.
export type NoHtmlReason = 'no-file' | 'unreadable-page' | 'empty-page'

export type ExtractionReplyMessage =
  | {
      id: number
      ok: true
      rows: ExtractedDatum[]
      noHtml?: NoHtmlReason
      durationMs: number
      fieldBuild?: FieldBuildReply
    }
  | {
      id: number
      ok: false
      error: ExtractionErrorInfo
      durationMs: number
      fieldBuild?: FieldBuildReply
    }

export type FieldBuildReply =
  | { ok: true; result: FieldBuildData; durationMs: number }
  | { ok: false; error: ExtractionErrorInfo; durationMs: number }

// A launched page's text and the Active Case's enabled Selectors, which the main process reads
// from the database; this process never opens it.
export interface SelectorCheckRequest {
  kind: 'selectors'
  text: string
  selectors: Selector[]
}

export interface SelectorCheckRequestMessage extends SelectorCheckRequest {
  id: number
}

// One outcome per Selector, in the order the request listed them.
export interface SelectorCheckReplyMessage {
  id: number
  kind: 'selectors'
  outcomes: SafeRegexOutcome[]
  durationMs: number
}

// An extraction request carries no `kind`, as it did before the check existed.
export type ProcessRequestMessage = ExtractionRequestMessage | SelectorCheckRequestMessage
export type ProcessReplyMessage = ExtractionReplyMessage | SelectorCheckReplyMessage

function readIfPresent(path: string): Buffer | null {
  return existsSync(path) ? readFileSync(path) : null
}

function errorInfo(err: unknown): ExtractionErrorInfo {
  if (!(err instanceof Error)) return { name: 'Error', code: null, message: String(err) }
  const { code } = err as NodeJS.ErrnoException
  return { name: err.name, code: typeof code === 'string' ? code : null, message: err.message }
}

function noHtmlReason(mhtml: Buffer | null, legacyHtml: Buffer | null): NoHtmlReason {
  if (mhtml) return walkMhtml(mhtml, () => {}).totalParts > 0 ? 'empty-page' : 'unreadable-page'
  return legacyHtml ? 'unreadable-page' : 'no-file'
}

// `durationMs` covers reading, decoding and extracting: the extraction's own
// cost, without the wait in the main process's queue.
export function handleExtractionMessage({
  id,
  mhtmlPath,
  htmlPath,
  fieldUrl,
  textPath
}: ExtractionRequestMessage): ExtractionReplyMessage {
  const t0 = performance.now()
  let mhtml: Buffer | null = null
  let legacyHtml: Buffer | null = null
  let rows: ExtractedDatum[] = []
  let noHtml: NoHtmlReason | undefined
  let extractionError: ExtractionErrorInfo | null = null
  let artifactReadError: ExtractionErrorInfo | null = null
  try {
    mhtml = readIfPresent(mhtmlPath)
    legacyHtml = mhtml ? null : readIfPresent(htmlPath)
  } catch (err) {
    artifactReadError = errorInfo(err)
    extractionError = artifactReadError
  }
  if (!artifactReadError) {
    try {
      const html = htmlFromStoredPage((type) => (type === 'mhtml' ? mhtml : legacyHtml))
      rows = html ? extractData(html) : []
      if (!html) noHtml = noHtmlReason(mhtml, legacyHtml)
    } catch (err) {
      extractionError = errorInfo(err)
    }
  }

  const durationMs = performance.now() - t0
  const fieldBuild: FieldBuildReply | undefined =
    fieldUrl === undefined
      ? undefined
      : artifactReadError
        ? { ok: false as const, error: artifactReadError, durationMs: 0 }
        : buildFields(fieldUrl, mhtml, legacyHtml, textPath)
  return extractionError
    ? { id, ok: false, error: extractionError, durationMs, fieldBuild }
    : { id, ok: true, rows, ...(noHtml ? { noHtml } : {}), durationMs, fieldBuild }
}

function buildFields(
  fieldUrl: string,
  mhtml: Buffer | null,
  legacyHtml: Buffer | null,
  textPath: string | undefined
): FieldBuildReply {
  const t0 = performance.now()
  try {
    if (!mhtml && !legacyHtml) {
      return {
        ok: true,
        result: { fields: [], textHash: null, outcome: 'no-source', skippedJson: null },
        durationMs: performance.now() - t0
      }
    }
    const text = textPath ? readIfPresent(textPath) : null
    const textHash = text ? createHash('sha256').update(text).digest('hex') : null
    const { fields, skippedParts, mainDocumentSkipped, truncated } = extractFields({
      captureUrl: fieldUrl,
      mhtml,
      html: legacyHtml,
      text: text ? text.toString('utf-8') : null
    })
    const { tooLarge, overPartCount, overTotalSize } = skippedParts
    const partial = tooLarge + overPartCount + overTotalSize > 0 || mainDocumentSkipped || truncated
    const result: FieldBuildData = {
      fields,
      textHash,
      outcome: partial ? 'partial' : 'built',
      skippedJson: partial
        ? JSON.stringify({ ...skippedParts, mainDocumentSkipped, truncated })
        : null
    }
    return { ok: true, result, durationMs: performance.now() - t0 }
  } catch (err) {
    return { ok: false, error: errorInfo(err), durationMs: performance.now() - t0 }
  }
}

// The ingest rule (`selectorMatchOutcome`), with a timeout kept apart from no match. Every
// Selector gets the production budget; a test passes a smaller one.
export function handleSelectorCheckMessage(
  { id, text, selectors }: SelectorCheckRequestMessage,
  budgetMs: number = DEFAULT_REGEX_TIMEOUT_MS
): SelectorCheckReplyMessage {
  const t0 = performance.now()
  const outcomes = selectors.map((selector) => selectorMatchOutcome(selector, text, budgetMs))
  return { id, kind: 'selectors', outcomes, durationMs: performance.now() - t0 }
}

// What the process entry answers each message with.
export function handleProcessMessage(message: ProcessRequestMessage): ProcessReplyMessage {
  return 'kind' in message ? handleSelectorCheckMessage(message) : handleExtractionMessage(message)
}
