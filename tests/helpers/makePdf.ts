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

/** PDF syntax: a stream object with this data. */
export const pdfStream = (data: string, entries = ''): string =>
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
  /** PDF syntax of more objects. In a PDF of one page with one font, the first is number 6. */
  objects?: string[]
}

/** A content stream that prints each line, in Helvetica unless told otherwise. */
export const textPage = (...lines: string[]): string =>
  `BT /F1 12 Tf 72 720 Td ${lines.map((line) => `(${line}) Tj 0 -14 Td`).join(' ')} ET`

export function makePdf(made: TestPdf): Buffer {
  const { pages, info, xmp, catalog = '', font, page = '', trailer, objects: more = [] } = made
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
  more.forEach(add)
  const metadata = xmp ? `/Metadata ${add(pdfStream(xmp, '/Type /Metadata /Subtype /XML'))}` : ''
  objects[0] = `<< /Type /Catalog /Pages 2 0 R ${metadata} ${catalog} >>`
  objects[1] = `<< /Type /Pages /Count ${pages.length} /Kids [${kids.join(' ')}] >>`
  const infoEntry = info ? `/Info ${add(`<< ${info} >>`)}` : ''
  return assemblePdf(objects, `${infoEntry} ${trailer ?? ''}`)
}

/** Where the file says its latest cross-reference section starts. */
const lastSection = (pdf: Buffer): number =>
  Number(/startxref\s+(\d+)\s+%%EOF\s*$/.exec(pdf.toString('latin1'))![1])

/** The object that holds the first page's content in what `makePdf` makes with one font. */
export const FIRST_CONTENT = 4

/**
 * The file saved again the way most programs do it (#1191): what it held stays as it is, and the
 * changed objects follow with a cross-reference section, as a table or as a stream.
 */
export function savedAgain(
  pdf: Buffer,
  changed: Record<number, string>,
  { as = 'table', trailer = '' }: { as?: 'table' | 'stream'; trailer?: string } = {}
): Buffer {
  let added = ''
  const entries: [number: number, at: number][] = []
  for (const [number, object] of Object.entries(changed)) {
    entries.push([Number(number), pdf.length + added.length])
    added += `${number} 0 obj\n${object}\nendobj\n`
  }
  const at = pdf.length + added.length
  const shared = `/Size 100 /Root 1 0 R /Prev ${lastSection(pdf)} ${trailer}`
  if (as === 'table') {
    const table = entries.map(
      ([number, offset]) => `${number} 1\n${String(offset).padStart(10, '0')} 00000 n \n`
    )
    added += `xref\n${table.join('')}trailer\n<< ${shared} >>\n`
  } else {
    entries.push([99, at])
    const rows = entries.map(([, offset]) => {
      const row = Buffer.alloc(6)
      row[0] = 1
      row.writeUInt32BE(offset, 1)
      return row.toString('latin1')
    })
    const index = entries.map(([number]) => `${number} 1`).join(' ')
    added += `99 0 obj\n${pdfStream(
      rows.join(''),
      `/Type /XRef /W [1 4 1] /Index [${index}] ${shared}`
    )}\nendobj\n`
  }
  return Buffer.concat([pdf, latin1(`${added}startxref\n${at}\n%%EOF\n`)])
}

/** The file with an empty cross-reference section after it, as Microsoft Word's PDF export has one. */
export function withEmptySection(pdf: Buffer, { root = '1 0 R', before = '' } = {}): Buffer {
  const trailer = `<< /Size 6 /Root ${root} /Prev ${lastSection(pdf)} /XRefStm 9 >>`
  return Buffer.concat([
    pdf,
    latin1(
      `${before}xref\n0 0\ntrailer\n${trailer}\nstartxref\n${pdf.length + before.length}\n%%EOF\n`
    )
  ])
}

/**
 * A one-page PDF arranged for fast web viewing: a cross-reference section for the first page at
 * the start of the file, and the other, which the first names as the one before it, at the end.
 * The end mark after the first says 0, or with `nameFirst` where that section starts.
 */
export function webOptimisedPdf(content: string, { nameFirst = false } = {}): Buffer {
  const objects: Record<number, string> = {
    1: '<< /Type /Catalog /Pages 2 0 R >>',
    2: '<< /Type /Pages /Count 1 /Kids [3 0 R] >>',
    3: `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R
/Resources << /Font << /F1 5 0 R >> >> >>`,
    4: pdfStream(content),
    5: LATIN_FONT
  }
  const ten = (value: number): string => String(value).padStart(10, '0')
  const start = '%PDF-1.7\n6 0 obj\n<< /Linearized 1 /N 1 /O 3 >>\nendobj\n'
  const firstSection = (offsets: number[], main: number): string =>
    `xref\n3 4\n${offsets.map((at) => `${ten(at)} 00000 n \n`).join('')}` +
    `trailer\n<< /Size 7 /Root 1 0 R /Prev ${ten(main)} >>\nstartxref\n${nameFirst ? start.length : 0}\n%%EOF\n`
  let body = ''
  const at: number[] = []
  const bodyStart = start.length + firstSection([0, 0, 0, 0], 0).length
  for (const number of [3, 4, 5, 1, 2]) {
    at[number] = bodyStart + body.length
    body += `${number} 0 obj\n${objects[number]}\nendobj\n`
  }
  const main =
    `xref\n0 3\n0000000000 65535 f \n${ten(at[1])} 00000 n \n${ten(at[2])} 00000 n \n` +
    `trailer\n<< /Size 3 >>\nstartxref\n${start.length}\n%%EOF\n`
  const first = firstSection(
    [at[3], at[4], at[5], start.indexOf('6 0 obj')],
    bodyStart + body.length
  )
  return latin1(start + first + body + main)
}

/** PDF syntax: what names a packed file, whose bytes are in the object with this number. */
export const fileSpec = (name: string, object: number): string =>
  `<< /Type /Filespec /F (${name}) /EF << /F ${object} 0 R >> >>`

/** PDF syntax for the catalog: a list of attachments, each file's bytes in an object. */
export const attachmentList = (...files: [name: string, object: number][]): string =>
  `/Names << /EmbeddedFiles << /Names [${files
    .map(([name, object], index) => `(${index}) ${fileSpec(name, object)}`)
    .join(' ')}] >> >>`

export const sha256 = (bytes: Buffer): string => createHash('sha256').update(bytes).digest('hex')
