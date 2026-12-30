import { extractText, getDocumentProxy, getMeta, getResolvedPDFJS } from 'unpdf'
import type { PdfFacts, PdfInfoField, PdfMetadata, PdfResult } from '../types'

export interface PdfLimits {
  maxPages: number
  /** Characters of page text, over all pages. */
  maxText: number
  /** Fields of the information dictionary. */
  maxFields: number
  /** Characters of metadata: every information dictionary field and the XMP packet together. */
  maxMetadata: number
}

// A small file can hold pages and text without end, and every character of a reading is sent
// between processes and shown.
const LIMITS: PdfLimits = {
  maxPages: 5_000,
  maxText: 5_000_000,
  maxFields: 1_000,
  maxMetadata: 1_000_000
}

// Warnings that cost no text: a fault in a TrueType font's hinting program, a file NoFiles
// below refused, whose loss it records itself, and pdf.js starting without a worker. Any other
// one counts as damage, so a warning a later version adds is shown and not lost.
const HARMLESS =
  /^Warning: (?:TT: |(?:loadFont - translateFont failed: ")?UnknownErrorException: \S+ is not carried|Setting up fake worker)/

const FIELD_LEFT_OUT = /^Warning: Bad value, for .* in Info: /s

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

type ReadMeta = {
  metadata: Omit<PdfMetadata, 'fieldsLeftOut' | 'damaged'>
  facts: PdfFacts
}

async function readMeta(
  pdf: PdfDocument,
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

// The reads take turns: pdf.js reports damage only on the console, which all of them share.
let lastRead: Promise<unknown> = Promise.resolve()

/**
 * Reads a PDF's text by page and its metadata. Nothing in the file runs and nothing is fetched:
 * the library is given bytes, no address to load from, and never the code that runs a PDF's
 * scripts. It takes over the bytes, so hash them first. The text is what lies in each page's
 * visible area, without annotations. `console.warn` prints nothing until the read is done.
 */
export function readPdf(bytes: Uint8Array, limits: Partial<PdfLimits> = {}): Promise<PdfResult> {
  const read = lastRead.then(() => readAlone(bytes, { ...LIMITS, ...limits }))
  lastRead = read.catch(() => undefined)
  return read
}

async function readAlone(bytes: Uint8Array, limits: PdfLimits): Promise<PdfResult> {
  // Apart from the open below, so that a library that does not load is a fault, not a damaged file.
  await getResolvedPDFJS()

  // pdf.js goes on past damage and returns what it has, with nothing but a console warning to say
  // so. The warnings hold text from the file, so none is printed.
  let damage = false
  let fieldsLeftOut = false
  const { warn } = console
  console.warn = (message: unknown) => {
    const warning = String(message)
    if (FIELD_LEFT_OUT.test(warning)) fieldsLeftOut = true
    else if (!HARMLESS.test(warning)) damage = true
  }
  const damageSince = (): boolean => {
    const found = damage
    damage = false
    return found
  }

  const missingCharacterMaps = new Set<string>()
  // pdf.js asks this for each file it does not carry. A character map it goes without leaves the
  // text of that font out.
  class NoFiles {
    fetch({ kind, filename }: { kind: string; filename: string }): Promise<never> {
      if (kind === 'cMapUrl') missingCharacterMaps.add(filename.replace(/\.bcmap$/, ''))
      // HARMLESS knows these words.
      return Promise.reject(new Error(`${filename} is not carried`))
    }
  }

  let pdf: PdfDocument | null = null
  try {
    try {
      pdf = await getDocumentProxy(bytes, {
        BinaryDataFactory: NoFiles,
        useWorkerFetch: false,
        // Warnings, and nothing below them.
        verbosity: 1
      })
    } catch (err) {
      return { status: (err as Error).name === 'PasswordException' ? 'password' : 'damaged' }
    }
    const pageCount = pdf.numPages
    if (pageCount === 0) return { status: 'damaged' }
    const repaired = damageSince()
    const room = allowance(limits.maxText)
    const pages: (string | null)[] = []
    const incompletePages: number[] = []
    while (pages.length < Math.min(pageCount, limits.maxPages) && !room.wasCut()) {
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
    const meta = await readMeta(pdf, limits)
    const damaged = damageSince()
    return {
      status: 'read',
      pageCount,
      pages,
      lastPageCut: room.wasCut(),
      missingCharacterMaps: [...missingCharacterMaps],
      repaired,
      incompletePages,
      metadata: meta && { ...meta.metadata, fieldsLeftOut, damaged },
      facts: meta?.facts ?? null
    }
  } finally {
    try {
      await pdf?.loadingTask.destroy()
    } finally {
      console.warn = warn
    }
  }
}
