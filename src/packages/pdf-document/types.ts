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

/** The text of a PDF by page, and what the reader reports missing from it. */
export interface PdfText {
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
}

export interface PdfReading extends PdfText {
  status: 'read'
  /** Null when it could not be read. */
  metadata: PdfMetadata | null
  /** Null when they could not be read. */
  facts: PdfFacts | null
}

export type PdfUnopened =
  /** The file opens only with a password. */
  | { status: 'password' }
  /** Not a PDF the reader can open. */
  | { status: 'damaged' }

export type PdfResult = PdfReading | PdfUnopened

/** An earlier version of a PDF: the file as it was before a program added a later save to its end. */
export interface PdfVersion {
  /** Its place among the versions found, from 1 for the earliest of them. */
  number: number
  /** How many bytes from the start of the file it is. */
  size: number
  text: ({ status: 'read' } & PdfText) | PdfUnopened
}

/**
 * The earlier versions a PDF still holds (#1191). A program that rewrites the whole file leaves
 * none, so finding none does not say that the PDF never changed.
 */
export interface PdfVersions {
  status: 'read'
  /** How many earlier versions were found. */
  found: number
  /** The latest of those found first. Fewer than `found` when a limit stopped the reading. */
  versions: PdfVersion[]
  /** The limit that left out a version: their count, the characters of their text, or the time. */
  stopped: 'count' | 'text' | 'time' | null
  /**
   * How far the file's own record of its saves could be followed. `broken` when a part of it is not
   * where the file says, when the latest save has no end mark, or when a part of a later save
   * follows that mark, as in a file that was cut short. `limit` when it is longer than the reader
   * follows. The file may hold more versions than `found` in both cases.
   */
  record: 'whole' | 'broken' | 'limit'
}

/** A file packed inside a PDF. */
export interface PdfFile {
  /**
   * The name the PDF gives it, `''` for none. The library turns each backslash into a slash, and
   * a name over the length limit ends with an ellipsis.
   */
  name: string
  /** The page whose comment holds it, from 1, or null for one in the PDF's list of attachments. */
  page: number | null
  content:
    | {
        status: 'read'
        /** Unpacked, in bytes. */
        size: number
        sha256: string
        /** Whether the library reported damage, so that these may not be of the whole file. */
        damaged: boolean
      }
    /** The PDF names the file and its content could not be read. */
    | { status: 'unreadable' }
    /** A limit stopped the unpacking before this file. */
    | { status: 'not-reached' }
}

/**
 * The files found in a PDF's list of attachments and in the file comments on its pages, as last
 * saved (#1191). A PDF can hold a file elsewhere, and nothing reports one. Nor does anything report
 * two entries of the list under the same key: they show as one file, whose size and SHA-256 can be
 * those of the entry whose name does not show.
 */
export interface PdfFiles {
  status: 'read'
  /** The list of attachments first, then page by page. */
  files: PdfFile[]
  /** Whether the count limit left out a file. */
  cut: boolean
  /** Whether a limit left the comments of some pages unread. */
  pagesLeftOut: boolean
  /**
   * Whether the library reported damage while it looked, or a part of the list of attachments or
   * a comment is not where the PDF says, so a file may be missing.
   */
  damaged: boolean
  /** The limit that left the later files `not-reached`: the bytes unpacked, or the time. */
  stopped: 'size' | 'time' | null
}

export type PdfFilesResult = PdfFiles | PdfUnopened
