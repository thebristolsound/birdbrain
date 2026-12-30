// Entry point for the types alone, so code that only shows a reading loads no PDF library.

/**
 * The version of the library that reads the PDFs. A signed `derivation` entry carries it, and
 * tests/pdfLibrary.test.ts holds it to the version installed.
 */
export const UNPDF_VERSION = '3.1.1'

/** One entry of the document information dictionary: text as the file writes it, a number by value. */
export interface PdfInfoField {
  name: string
  value: string
  /** Not one of the names the PDF standard gives the dictionary. */
  custom: boolean
}

export interface PdfMetadata {
  info: PdfInfoField[]
  /** Whether the information dictionary has a field left out of `info` for its kind of value. */
  fieldsLeftOut: boolean
  /** The document language the file states, outside the information dictionary. */
  language: string | null
  /**
   * The XMP packet's text after the library's repairs, or null when it read none. The file can
   * still hold one: a packet in UTF-16, for example, is not read, and nothing reports it.
   */
  xmp: string | null
  /** Whether a limit left out a field, or cut a value or the packet short. */
  cut: boolean
  /** Whether the library reported damage while it read these, so a value may be wrong or missing. */
  damaged: boolean
}

/** What the reader worked out about the file, as opposed to what the file says of itself. */
export interface PdfFacts {
  pdfVersion: string | null
  /** The security handler's name, or null when the file is not encrypted. */
  encryption: string | null
  linearized: boolean
  form: boolean
  xfa: boolean
  portfolio: boolean
  /** The file is marked as holding signatures. None is checked. */
  signatures: boolean
}

export interface PdfReading {
  status: 'read'
  pageCount: number
  /**
   * The text of each page from the first, `''` for one with none and null for one that could not
   * be read. Fewer than `pageCount` when a limit stopped the reading.
   */
  pages: (string | null)[]
  /** Whether the length limit cut the last page in `pages` short. */
  lastPageCut: boolean
  /**
   * The character maps the file's fonts name that this reader does not carry. Text set in those
   * fonts is missing from `pages`.
   */
  missingCharacterMaps: string[]
  /** Whether the library reported damage when it opened the file, and worked around it. */
  repaired: boolean
  /**
   * The pages, counted from 1, on which the library reported damage or something it does not
   * support and went on, so text may be missing from them. It reports a broken font only on the
   * first page that uses it, and some losses not at all: a content stream the file lacks is one.
   * Nor does it report a font that does not say which letters it shows, and its text can be wrong.
   */
  incompletePages: number[]
  /** Null when it could not be read. */
  metadata: PdfMetadata | null
  /** Null when they could not be read. */
  facts: PdfFacts | null
}

export type PdfResult =
  | PdfReading
  /** The file opens only with a password. */
  | { status: 'password' }
  /** Not a PDF the reader can open. */
  | { status: 'damaged' }
