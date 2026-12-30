import { createHash } from 'crypto'
import { deflateSync } from 'zlib'

// Small PDFs written by hand for the tests (#1190). Each object is the PDF syntax between
// `N 0 obj` and `endobj`, and the first one is the catalog.

const latin1 = (text: string): Buffer => Buffer.from(text, 'latin1')

/** The bytes of a PDF with these objects, numbered from 1, and a cross-reference table. */
export function assemblePdf(objects: string[], trailer = ''): Buffer {
  let body = '%PDF-1.7\n'
  const offsets = objects.map((object, index) => {
    const at = body.length
    body += `${index + 1} 0 obj\n${object}\nendobj\n`
    return `${String(at).padStart(10, '0')} 00000 n \n`
  })
  const size = objects.length + 1
  return latin1(
    `${body}xref\n0 ${size}\n0000000000 65535 f \n${offsets.join('')}` +
      `trailer\n<< /Size ${size} /Root 1 0 R ${trailer} >>\nstartxref\n${body.length}\n%%EOF\n`
  )
}

const pdfStream = (data: string, entries = ''): string =>
  `<< /Length ${data.length} ${entries} >>\nstream\n${data}\nendstream`

/** A page's content stream whose bytes are not its text: `entries` name the filter that reads it. */
export interface EncodedContent {
  data: string
  entries: string
}

/** The content deflated as most PDF writers do, after `damage` changed the compressed bytes. */
export function flate(content: string, damage = (bytes: Buffer): Buffer => bytes): EncodedContent {
  const data = damage(deflateSync(latin1(content))).toString('latin1')
  return { data, entries: '/Filter /FlateDecode' }
}

const LATIN_FONT =
  '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>'

/** A composite font that names a character map the reader does not carry, as `encoding`. */
export const japaneseFont = (encoding: string): string =>
  `<< /Type /Font /Subtype /Type0 /BaseFont /Ryumin-Light /Encoding /${encoding}
/DescendantFonts [<< /Type /Font /Subtype /CIDFontType0 /BaseFont /Ryumin-Light /DW 1000
/CIDSystemInfo << /Registry (Adobe) /Ordering (Japan1) /Supplement 2 >>
/FontDescriptor << /Type /FontDescriptor /FontName /Ryumin-Light /Flags 4 /Ascent 880
/Descent -120 /CapHeight 700 /StemV 80 /ItalicAngle 0 /FontBBox [0 -120 1000 880] >> >>] >>`

export interface TestPdf {
  /** One content stream for each page. */
  pages: (string | EncodedContent)[]
  /** PDF syntax: the entries of the document information dictionary. */
  info?: string
  xmp?: string
  /** PDF syntax added to the catalog. */
  catalog?: string
  /** The font a page's content calls `/F2`. `/F1` is Helvetica. */
  font?: string
  /** PDF syntax added to every page. */
  page?: string
  trailer?: string
}

/** A content stream that prints each line, in Helvetica unless told otherwise. */
export const textPage = (...lines: string[]): string =>
  `BT /F1 12 Tf 72 720 Td ${lines.map((line) => `(${line}) Tj 0 -14 Td`).join(' ')} ET`

export function makePdf({ pages, info, xmp, catalog = '', font, page = '', trailer }: TestPdf) {
  const objects: string[] = []
  const add = (object: string): string => `${objects.push(object)} 0 R`
  add('')
  add('')
  const fonts = `/F1 ${add(LATIN_FONT)} ${font ? `/F2 ${add(font)}` : ''}`
  const kids = pages.map((content) => {
    const { data, entries } = typeof content === 'string' ? { data: content, entries: '' } : content
    const contents = add(pdfStream(data, entries))
    return add(
      `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents ${contents}
/Resources << /Font << ${fonts} >> >> ${page} >>`
    )
  })
  const metadata = xmp ? `/Metadata ${add(pdfStream(xmp, '/Type /Metadata /Subtype /XML'))}` : ''
  objects[0] = `<< /Type /Catalog /Pages 2 0 R ${metadata} ${catalog} >>`
  objects[1] = `<< /Type /Pages /Count ${pages.length} /Kids [${kids.join(' ')}] >>`
  const infoEntry = info ? `/Info ${add(`<< ${info} >>`)}` : ''
  return assemblePdf(objects, `${infoEntry} ${trailer ?? ''}`)
}

export const sha256 = (bytes: Buffer): string => createHash('sha256').update(bytes).digest('hex')
