// Entry point for the types alone, so code that only shows a reading loads no PDF library.

/** One entry of the document information dictionary, with its value as the file writes it. */
export interface PdfInfoField {
  name: string
  value: string
  /** Not one of the names the PDF standard gives the dictionary. */
  custom: boolean
}

export interface PdfMetadata {
  info: PdfInfoField[]
  /** The XMP packet's text, or null when the file has none this reader can parse. */
  xmp: string | null
  /** Whether the length limit cut a value or the packet short. */
  cut: boolean
}

/** What the reader worked out about the file, as opposed to what the file says of itself. */
export interface PdfFacts {
  pdfVersion: string | null
  language: string | null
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
