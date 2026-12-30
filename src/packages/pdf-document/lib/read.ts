import { extractText, getDocumentProxy, getMeta, getResolvedPDFJS } from 'unpdf'
import type { PdfFacts, PdfInfoField, PdfMetadata, PdfResult } from '../types'

export interface PdfLimits {
  maxPages: number
  /** Characters of page text, over all pages. */
  maxText: number
  /** Characters of metadata: every information dictionary value and the XMP packet together. */
  maxMetadata: number
}

// A small file can hold pages and text without end, and every character of a reading is sent
// between processes and shown.
const LIMITS: PdfLimits = { maxPages: 5_000, maxText: 5_000_000, maxMetadata: 1_000_000 }

type PdfDocument = Awaited<ReturnType<typeof getDocumentProxy>>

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

async function readMeta(
  pdf: PdfDocument,
  maxMetadata: number
): Promise<{ metadata: PdfMetadata; facts: PdfFacts } | null> {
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
    for (const [name, value, isCustom] of present) {
      if (room.wasCut()) break
      fields.push({ name: room.take(name), value: room.take(written(value)), custom: isCustom })
    }
    const xmp = packet === null ? null : room.take(packet.getRaw())
    const text = (value: unknown): string | null => (typeof value === 'string' ? value : null)
    return {
      metadata: { info: fields, xmp, cut: room.wasCut() },
      facts: {
        pdfVersion: text(info.PDFFormatVersion),
        language: text(info.Language),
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

/**
 * Reads a PDF's text by page and its metadata. Nothing in the file runs and nothing is fetched:
 * the library is given bytes, no address to load from, and never the code that runs a PDF's
 * scripts. It takes over the bytes, so hash them first.
 */
export async function readPdf(
  bytes: Uint8Array,
  limits: Partial<PdfLimits> = {}
): Promise<PdfResult> {
  const { maxPages, maxText, maxMetadata } = { ...LIMITS, ...limits }
  // Apart from the open below, so that a library that does not load is a fault, not a damaged file.
  await getResolvedPDFJS()

  const missingCharacterMaps = new Set<string>()
  // pdf.js asks this for each file it does not carry. A character map it goes without leaves the
  // text of that font out, with nothing but a console warning to say so.
  class NoFiles {
    fetch({ kind, filename }: { kind: string; filename: string }): Promise<never> {
      if (kind === 'cMapUrl') missingCharacterMaps.add(filename.replace(/\.bcmap$/, ''))
      return Promise.reject(new Error(`${filename} is not carried`))
    }
  }

  let pdf: PdfDocument
  try {
    pdf = await getDocumentProxy(bytes, {
      BinaryDataFactory: NoFiles,
      useWorkerFetch: false,
      // The console would otherwise get text from the file.
      verbosity: 0
    })
  } catch (err) {
    return { status: (err as Error).name === 'PasswordException' ? 'password' : 'damaged' }
  }

  try {
    const pageCount = pdf.numPages
    if (pageCount === 0) return { status: 'damaged' }
    const room = allowance(maxText)
    const pages: (string | null)[] = []
    while (pages.length < Math.min(pageCount, maxPages) && !room.wasCut()) {
      try {
        const { text } = await extractText(pdf, { pages: [pages.length + 1] })
        pages.push(room.take(text[0]))
      } catch {
        pages.push(null)
      }
    }
    const meta = await readMeta(pdf, maxMetadata)
    return {
      status: 'read',
      pageCount,
      pages,
      lastPageCut: room.wasCut(),
      missingCharacterMaps: [...missingCharacterMaps],
      metadata: meta?.metadata ?? null,
      facts: meta?.facts ?? null
    }
  } finally {
    await pdf.loadingTask.destroy()
  }
}
