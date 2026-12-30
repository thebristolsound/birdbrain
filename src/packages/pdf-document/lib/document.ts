import { getDocumentProxy, getResolvedPDFJS } from 'unpdf'
import type { PdfUnopened } from '../types'

// Warnings that cost no text: a fault in a TrueType font's hinting program, a file NoFiles
// below refused, whose loss it records itself, and pdf.js starting without a worker. Any other
// one counts as damage, so a warning a later version adds is shown and not lost.
const HARMLESS =
  /^Warning: (?:TT: |(?:loadFont - translateFont failed: ")?UnknownErrorException: \S+ is not carried|Setting up fake worker)/

const FIELD_LEFT_OUT = /^Warning: Bad value, for .* in Info: /s

// What pdf.js says, and not as a warning, of deflated data that ends early or cannot be unpacked.
// It gives the part it has. It does not compare the checksum, so other damage goes unreported.
const UNPACKED_IN_PART = /^Info: .* in flate stream/

// What it says of a comment it would draw, where there is nothing to draw on. No file is lost.
const DRAWING = /^Warning: \w+: OffscreenCanvas is not supported/

/** A PDF the library has opened, and what it reported of it so far. */
export interface OpenPdf {
  pdf: Awaited<ReturnType<typeof getDocumentProxy>>
  /** Whether the library reported damage since the last call, or since it began to open the file. */
  damageSince: () => boolean
  /** Whether the library left out a field of the information dictionary. */
  fieldsLeftOut: () => boolean
  /** The character maps the library asked for and did not get. */
  missingCharacterMaps: Set<string>
}

// The reads take turns: pdf.js reports damage only on the console, which all of them share.
let lastRead: Promise<unknown> = Promise.resolve()

/** Runs a read once every earlier one is done. */
export function inTurn<T>(read: () => Promise<T>): Promise<T> {
  const turn = lastRead.then(read)
  lastRead = turn.catch(() => undefined)
  return turn
}

/**
 * Opens a PDF, hands it to `use`, and closes it. The library takes over the bytes. Call it in turn
 * only: `console.warn` prints nothing until it is done, and nor does `console.info` when `forFiles`
 * asks for the damage that matters to a list of the packed files.
 */
export async function withPdf<T>(
  bytes: Uint8Array,
  use: (open: OpenPdf) => Promise<T>,
  { forFiles = false } = {}
): Promise<T | PdfUnopened> {
  // Apart from the open below, so that a library that does not load is a fault, not a damaged file.
  await getResolvedPDFJS()

  // pdf.js goes on past damage and returns what it has, with nothing but a console warning to say
  // so. The warnings hold text from the file, so none is printed.
  let damage = false
  let fieldsLeftOut = false
  const { warn, info } = console
  console.warn = (message: unknown) => {
    const warning = String(message)
    if (FIELD_LEFT_OUT.test(warning)) fieldsLeftOut = true
    else if (!HARMLESS.test(warning) && !(forFiles && DRAWING.test(warning))) damage = true
  }
  if (forFiles) {
    console.info = (message: unknown) => {
      if (UNPACKED_IN_PART.test(String(message))) damage = true
    }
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

  let pdf: OpenPdf['pdf'] | null = null
  try {
    try {
      pdf = await getDocumentProxy(bytes, {
        BinaryDataFactory: NoFiles,
        useWorkerFetch: false,
        // Warnings, and nothing below them unless asked for.
        verbosity: forFiles ? 5 : 1
      })
    } catch (err) {
      return { status: (err as Error).name === 'PasswordException' ? 'password' : 'damaged' }
    }
    if (pdf.numPages === 0) return { status: 'damaged' }
    return await use({
      pdf,
      damageSince,
      fieldsLeftOut: () => fieldsLeftOut,
      missingCharacterMaps
    })
  } finally {
    try {
      await pdf?.loadingTask.destroy()
    } finally {
      Object.assign(console, { warn, info })
    }
  }
}
