import type { MhtmlPartRow, MhtmlPartsListing, MhtmlPartsRefusal } from '@shared/types'
import { formatBytes, formatExactUtc, overLimitText } from '@renderer/components/data/dataFormat'

// The words of the Data screen's MHTML parts tab (#991). A part is a view inside one
// Exhibit's bytes, not an Exhibit (ADR-0023), so nothing here calls a part's hash anything
// but computed now: ruling R6 (docs/plans/2026-08-24-wave3-phase2-intake-rulings.md) rules out
// a shield and the word "verified".

export type ListedParts = Extract<MhtmlPartsListing, { status: 'listed' }>

export const PARTS_COLUMNS = {
  position: '#',
  htmlPart: 'HTML part',
  contentLocation: 'Address',
  contentType: 'Type',
  encoding: 'Encoding',
  offset: 'Offset',
  size: 'Size',
  sha256: 'SHA-256 (computed now)',
  copy: 'Copy'
} as const

export const OFFSET_TITLE = 'Where the hashed bytes start in the file'

const PART_HASHES =
  'Part hashes are computed now from the part as stored, before decoding. If the end of a ' +
  "part's headers was not found, its hash covers the headers too."

export const PARTS_CAPTION = `The Manifest records a hash of the whole file, not of its parts. ${PART_HASHES}`

// For a Capture whose Exhibit has no Manifest Entry.
export const UNANCHORED_PARTS_CAPTION = `The Manifest has no entry for this file or its parts. ${PART_HASHES}`

/** What was read: how many parts, from a file of what size, and when. */
export function partsSummary({ totalParts, fileSize, readAt }: ListedParts): string {
  const parts = `${countText(totalParts)} ${totalParts === 1 ? 'part' : 'parts'}`
  return `${parts}, ${formatBytes(fileSize)}, read from the stored file at ${formatExactUtc(readAt)}.`
}

export const NO_STORED_MHTML = 'No MHTML file is stored for this Capture.'

export const COPY_LABELS = {
  sha256: 'SHA-256 of the part (computed now)',
  contentLocation: 'part address',
  byteRange: 'byte range'
} as const

// The walker decodes header values as latin1, so each of their characters is at most U+00FF.
// These are the ones in that range that render as nothing or move the text, plus the backslash,
// so a value that holds a literal `\x0a` cannot read as an escaped line feed.
function escapes(code: number): boolean {
  return code < 0x20 || (code >= 0x7f && code <= 0xa0) || code === 0xad || code === 0x5c
}

/** A header value as the tab shows it, with each invisible character written as `\xNN`. */
export function showValue(value: string): string {
  let out = ''
  for (const char of value) {
    const code = char.charCodeAt(0)
    out += escapes(code) ? `\\x${code.toString(16).padStart(2, '0')}` : char
  }
  return out
}

export function countText(count: number): string {
  return count.toLocaleString('en-US')
}

export function refusalSentence(refusal: MhtmlPartsRefusal): string {
  switch (refusal.reason) {
    case 'file-missing':
      return `The stored MHTML file is not on disk at ${showValue(refusal.path)}.`
    case 'too-large':
      return overLimitText(refusal.size, refusal.limit, 'Parts are listed for files')
    case 'no-mime-header':
    case 'no-boundary':
      return 'This file is not a multipart MHTML file, so it has no parts to list.'
    case 'no-parts': {
      const boundary = showValue(refusal.boundary)
      const named = refusal.fieldsTruncated
        ? `a boundary starting ${boundary}`
        : `the boundary ${boundary}`
      return `No parts found. The file's headers name ${named}, but it does not appear in the file.`
    }
  }
}

export interface PartsBanner {
  id: 'unclosed' | 'ceiling' | 'unterminated' | 'fields-cut'
  text: string
}

// Each banner states a failure the reader detects beside the list. A damaged separator line or
// separator text inside a part's body is not detected, so those lists carry no banner.
export function partsBanners(listing: ListedParts): PartsBanner[] {
  const banners: PartsBanner[] = []
  if (!listing.closed) {
    banners.push({
      id: 'unclosed',
      text: 'The file has no end marker. The last part may be cut short, and parts may be missing.'
    })
  }
  if (listing.truncated) {
    banners.push({
      id: 'ceiling',
      text: `Only the first ${countText(listing.parts.length)} of ${countText(listing.totalParts)} parts are listed.`
    })
  }
  const unterminated = listing.unterminatedParts
  if (unterminated === 1) {
    banners.push({
      id: 'unterminated',
      text: '1 part has headers that could not be read. The Links tab, extracted data and page search leave it out.'
    })
  } else if (unterminated > 1) {
    banners.push({
      id: 'unterminated',
      text: `${countText(unterminated)} parts have headers that could not be read. The Links tab, extracted data and page search leave them out.`
    })
  }
  if (listing.fieldsTruncated || listing.parts.some(({ fieldsTruncated }) => fieldsTruncated)) {
    banners.push({
      id: 'fields-cut',
      text: 'Some long header values are cut short. You cannot copy a cut address.'
    })
  }
  return banners
}

// The `part N` wording search hits and field hit checks print, so a hit's part can be found.
export function htmlPartLabel({ htmlPart }: MhtmlPartRow): string {
  return htmlPart === null ? '' : `part ${htmlPart}`
}

export function encodingText({ transferEncoding }: MhtmlPartRow): string {
  return transferEncoding === null ? '(none)' : showValue(transferEncoding)
}

export function byteRange({ offset, size }: MhtmlPartRow): string {
  return `offset ${offset} length ${size}`
}
