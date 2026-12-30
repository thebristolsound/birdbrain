/** Finds a page's planted spans in what the Case stored for it. Pure: the caller reads the files. */

import type { SpanLocator } from '@shared/investigation'
import { FIELD_EXTRACTOR_VERSION } from '@main/services/search/fieldExtractor'
import { PLANTED, representationOf, type PageId, type PlantedSpan } from './planted'

export interface StoredPage {
  /** The URL in the signed capture entry. */
  url: string
  /** The `.txt` file, read as UTF-8. */
  text: string
  /** The decoded HTML parts, as `readHtmlParts()` returns them. */
  parts: { html: string; part: number }[]
  /** The app's field records for the Capture. */
  records: { field: string; part: number | null; start: number; end: number }[]
}

export interface LocatedSpan {
  value: string
  locator: SpanLocator
}

// Fields the app records none of: a passage, an extent of markup and the Capture's own URL.
const UNRECORDED = new Set(['text.passage', 'html.passage', 'capture.url'])

/**
 * Each planted span of `page` at its place, in UTF-16 code units of its representation. Throws
 * when a span is missing, stands in more than one place, or has no field record of the app's at
 * that place, because a key row that cites it could then never be met.
 */
export function locateSpans(
  page: PageId,
  spans: Record<string, PlantedSpan>,
  stored: StoredPage
): Record<string, LocatedSpan> {
  const fields: Record<string, string> = PLANTED[page].spans
  return Object.fromEntries(
    Object.entries(fields).map(([id, field]) => {
      const { value, after = '' } = spans[id]
      const representation = representationOf(field)
      const sources =
        representation === 'html-part'
          ? stored.parts.map(({ html, part }) => ({ content: html, part }))
          : [{ content: representation === 'text' ? stored.text : stored.url, part: null }]
      const places = sources.flatMap(({ content, part }) =>
        occurrences(content, after + value).map((at) => ({ part, start: at + after.length }))
      )
      if (places.length !== 1) {
        throw new Error(`Span ${id} of ${page} stands in ${places.length} places, not 1`)
      }
      const [{ part, start }] = places
      const end = start + value.length
      if (representation === 'capture-url' && value !== stored.url) {
        throw new Error(`Span ${id} of ${page} is not the whole Capture URL`)
      }
      if (
        !UNRECORDED.has(field) &&
        !stored.records.some(
          (record) =>
            record.field === field &&
            record.part === part &&
            record.start === start &&
            record.end === end
        )
      ) {
        throw new Error(`Span ${id} of ${page} has no ${field} record at its place`)
      }
      return [
        id,
        {
          value,
          locator: { representation, field, part, start, end, extractor: FIELD_EXTRACTOR_VERSION }
        }
      ]
    })
  )
}

function occurrences(content: string, needle: string): number[] {
  const found: number[] = []
  for (let at = content.indexOf(needle); at !== -1; at = content.indexOf(needle, at + 1)) {
    found.push(at)
  }
  return found
}
