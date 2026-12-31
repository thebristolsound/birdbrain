import { extractText, getMeta } from 'unpdf'
import type { PdfFacts, PdfInfoField, PdfMetadata, PdfResult, PdfText } from '../types'
import { inTurn, withPdf, type OpenPdf } from './document'

export interface PdfTextLimits {
  maxPages: number
  /** Characters of page text, over all pages. */
  maxText: number
  /** The time to stop at, in milliseconds since the epoch. The first page is read whatever it is. */
  until?: number
}

export interface PdfLimits extends PdfTextLimits {
  /** Fields of the information dictionary. */
  maxFields: number
  /** Characters of metadata: every information dictionary field and the XMP packet together. */
  maxMetadata: number
}

// A small file can hold pages and text without end, and every character of a reading is sent
// between processes and shown.
export const TEXT_LIMITS: PdfTextLimits = { maxPages: 5_000, maxText: 5_000_000 }

const LIMITS: PdfLimits = {
  ...TEXT_LIMITS,
  maxFields: 1_000,
  maxMetadata: 1_000_000
}

const STANDARD_FIELDS = [
  'Title',
  'Author',
  'Subject',
  'Keywords',
  'Creator',
  'Producer',
  'CreationDate',
  'ModDate',
  'Trapped'
]

// Hands out text until `limit` characters are gone.
function allowance(limit: number) {
  let left = limit
  let cut = false
  return {
    take(text: string): string {
      const kept = text.slice(0, left)
      left -= kept.length
      cut ||= kept.length < text.length
      return kept
    },
    wasCut: () => cut
  }
}

// pdf.js gives text decoded, a number or a boolean as such, and a name as `{ name }`, which is
// written back the way a PDF writes it.
function written(value: unknown): string {
  if (typeof value === 'object' && value !== null && 'name' in value) return `/${value.name}`
  return String(value)
}

type ReadMeta = {
  metadata: Omit<PdfMetadata, 'fieldsLeftOut' | 'damaged'>
  facts: PdfFacts
}

async function readMeta(
  pdf: OpenPdf['pdf'],
  { maxFields, maxMetadata }: PdfLimits
): Promise<ReadMeta | null> {
  try {
    const { info: read, metadata: packet } = await getMeta(pdf)
    const info: Record<string, unknown> = { ...read }
    const room = allowance(maxMetadata)
    // A Map, so a file's own field can carry any name, one of the reader's included.
    const custom = (info.Custom ?? new Map()) as Map<string, unknown>
    const present: [name: string, value: unknown, custom: boolean][] = [
      ...STANDARD_FIELDS.filter((name) => name in info).map(
        (name) => [name, info[name], false] as [string, unknown, boolean]
      ),
      ...Array.from(custom, ([name, value]) => [name, value, true] as [string, unknown, boolean])
    ]
    const fields: PdfInfoField[] = []
    for (const [name, value, isCustom] of present.slice(0, maxFields)) {
      if (room.wasCut()) break
      fields.push({ name: room.take(name), value: room.take(written(value)), custom: isCustom })
    }
    const text = (value: unknown): string | null => (typeof value === 'string' ? value : null)
    const stated = text(info.Language)
    const language = stated && room.take(stated)
    const xmp = packet === null ? null : room.take(packet.getRaw())
    const cut = room.wasCut() || present.length > maxFields
    return {
      metadata: { info: fields, language, xmp, cut },
      facts: {
        pdfVersion: text(info.PDFFormatVersion),
        encryption: text(info.EncryptFilterName),
        linearized: info.IsLinearized === true,
        form: info.IsAcroFormPresent === true,
        xfa: info.IsXFAPresent === true,
        portfolio: info.IsCollectionPresent === true,
        signatures: info.IsSignaturesPresent === true
      }
    }
  } catch {
    return null
  }
}

/** Reads the text of each page, up to the limits. */
export async function readText(
  { pdf, damageSince, missingCharacterMaps }: OpenPdf,
  { maxPages, maxText, until = Infinity }: PdfTextLimits
): Promise<PdfText> {
  const pageCount = pdf.numPages
  const repaired = damageSince()
  const room = allowance(maxText)
  const pages: (string | null)[] = []
  const incompletePages: number[] = []
  while (
    pages.length < Math.min(pageCount, maxPages) &&
    !room.wasCut() &&
    (pages.length === 0 || Date.now() < until)
  ) {
    const number = pages.length + 1
    try {
      const { text } = await extractText(pdf, { pages: [number] })
      pages.push(room.take(text[0]))
      if (damageSince()) incompletePages.push(number)
    } catch {
      damageSince()
      pages.push(null)
    }
  }
  return {
    pageCount,
    pages,
    lastPageCut: room.wasCut(),
    missingCharacterMaps: [...missingCharacterMaps],
    repaired,
    incompletePages
  }
}

/**
 * Reads a PDF's text by page and its metadata. Nothing in the file runs and nothing is fetched:
 * the library is given bytes, no address to load from, and never the code that runs a PDF's
 * scripts. It takes over the bytes, so hash them first. The text is what lies in each page's
 * visible area, without annotations. `console.warn` prints nothing until the read is done.
 */
export function readPdf(bytes: Uint8Array, limits: Partial<PdfLimits> = {}): Promise<PdfResult> {
  const all = { ...LIMITS, ...limits }
  return inTurn(() =>
    withPdf<PdfResult>(bytes, async (open) => {
      const text = await readText(open, all)
      const meta = await readMeta(open.pdf, all)
      const damaged = open.damageSince()
      return {
        status: 'read',
        ...text,
        metadata: meta && { ...meta.metadata, fieldsLeftOut: open.fieldsLeftOut(), damaged },
        facts: meta?.facts ?? null
      }
    })
  )
}
