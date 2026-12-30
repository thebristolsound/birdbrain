import { describe, expect, it } from 'vitest'
import { createServer, type AddressInfo } from 'net'
import { readPdf } from '../index'
import type { PdfReading } from '../types'
import { assemblePdf, japaneseFont, makePdf, textPage } from '../../../../tests/helpers/makePdf'

const XMP =
  '<?xpacket begin="" id="W5M0MpCehiHzreSzNTczkc9d"?><x:xmpmeta xmlns:x="adobe:ns:meta/">' +
  '<rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#"><rdf:Description rdf:about="" ' +
  'xmlns:dc="http://purl.org/dc/elements/1.1/"><dc:title>Another title</dc:title>' +
  '</rdf:Description></rdf:RDF></x:xmpmeta><?xpacket end="w"?>'

// The reader takes over the array it is given, so each call gets its own.
const read = (pdf: Buffer, limits?: Parameters<typeof readPdf>[1]) =>
  readPdf(new Uint8Array(pdf), limits)

async function reading(...args: Parameters<typeof read>): Promise<PdfReading> {
  const result = await read(...args)
  if (result.status !== 'read') throw new Error(`expected a reading, got ${result.status}`)
  return result
}

const showsJapanese = 'BT /F2 12 Tf 72 700 Td <65E5672C> Tj ET'

describe('readPdf', () => {
  it('gives the text of each page in order, with its line breaks', async () => {
    const pdf = makePdf({ pages: [textPage('First page', 'its second line'), textPage('Second')] })
    expect(await reading(pdf)).toMatchObject({
      pageCount: 2,
      pages: ['First page\nits second line', 'Second'],
      lastPageCut: false,
      missingCharacterMaps: []
    })
  })

  it('gives the information dictionary as the file writes it, custom fields apart', async () => {
    const info = `/Title (Ledger) /Author () /CreationDate (D:20260102030405+01'00')
/ModDate (last Tuesday) /Trapped /True
/CaseRef (X-1) /Copies 12 /Draft false /Status /Final /PDFFormatVersion (9.9)`
    const { metadata, facts } = await reading(makePdf({ pages: [textPage('x')], info }))
    expect(metadata).toEqual({
      info: [
        { name: 'Title', value: 'Ledger', custom: false },
        { name: 'Author', value: '', custom: false },
        { name: 'CreationDate', value: "D:20260102030405+01'00'", custom: false },
        { name: 'ModDate', value: 'last Tuesday', custom: false },
        { name: 'Trapped', value: '/True', custom: false },
        { name: 'CaseRef', value: 'X-1', custom: true },
        { name: 'Copies', value: '12', custom: true },
        { name: 'Draft', value: 'false', custom: true },
        { name: 'Status', value: '/Final', custom: true },
        { name: 'PDFFormatVersion', value: '9.9', custom: true }
      ],
      xmp: null,
      cut: false
    })
    // The header says 1.7, whatever a custom field claims.
    expect(facts?.pdfVersion).toBe('1.7')
  })

  it('gives the XMP packet unchanged, and the facts it worked out', async () => {
    const catalog = '/Lang (en-GB) /AcroForm << /Fields [(a field)] /SigFlags 1 >>'
    const { metadata, facts } = await reading(
      makePdf({ pages: [textPage('x')], xmp: XMP, catalog })
    )
    expect(metadata).toEqual({ info: [], xmp: XMP, cut: false })
    expect(facts).toEqual({
      pdfVersion: '1.7',
      language: 'en-GB',
      encryption: null,
      linearized: false,
      form: true,
      xfa: false,
      portfolio: false,
      signatures: true
    })
  })

  // The Data screen says so beside `form`.
  it('leaves the values of form fields out of the text', async () => {
    const field = `<< /Type /Annot /Subtype /Widget /FT /Tx /T (name) /V (typed value) /Rect [0 0 90 20]
/DA (/F1 12 Tf 0 g) >>`
    const { pages, facts } = await reading(
      makePdf({
        pages: [textPage('Name:')],
        catalog: `/AcroForm << /Fields [${field}] >>`,
        page: `/Annots [${field}]`
      })
    )
    expect(pages).toEqual(['Name:'])
    expect(facts?.form).toBe(true)
  })

  it('gives a page with no text as empty', async () => {
    const drawing = '0 0 100 100 re f'
    expect(await reading(makePdf({ pages: [drawing, drawing] }))).toMatchObject({
      pages: ['', ''],
      missingCharacterMaps: []
    })
  })

  // Without the name, the page would read as one with no text on it.
  it.each([
    ['UniJIS-UTF16-H', 'UniJIS-UTF16-H'],
    // The file names no map, and the reader needs one to turn the glyph numbers into text.
    ['Identity-H', 'Adobe-Japan1-UCS2']
  ])('names the character map it lacks for a font encoded with %s', async (encoding, missing) => {
    const pdf = makePdf({
      pages: [showsJapanese, textPage('Latin text')],
      font: japaneseFont(encoding)
    })
    expect(await reading(pdf)).toMatchObject({
      pages: ['', 'Latin text'],
      missingCharacterMaps: [missing]
    })
  })

  it('reads a font whose file it does not carry, and names no character map for it', async () => {
    const font = '<< /Type /Font /Subtype /Type1 /BaseFont /Symbol >>'
    const pdf = makePdf({ pages: ['BT /F2 12 Tf 72 700 Td (abc) Tj ET'], font })
    expect(await reading(pdf)).toMatchObject({ pages: ['αβχ'], missingCharacterMaps: [] })
  })

  it('says when a password is needed', async () => {
    const key = (byte: string) => `<${byte.repeat(32)}>`
    const trailer = `/Encrypt << /Filter /Standard /V 1 /R 2 /O ${key('41')} /U ${key('42')} /P -4 >>
/ID [<00> <00>]`
    expect(await read(makePdf({ pages: [textPage('x')], trailer }))).toEqual({ status: 'password' })
  })

  it('says when it cannot open the file as a PDF', async () => {
    const whole = makePdf({ pages: [textPage('x')] })
    const noPages = assemblePdf([
      '<< /Type /Catalog /Pages 2 0 R >>',
      '<< /Type /Pages /Count 0 /Kids [] >>'
    ])
    for (const pdf of [
      Buffer.alloc(0),
      Buffer.from('%PDF-1.7\nnothing more'),
      whole.subarray(0, whole.indexOf('xref\n0')),
      noPages
    ]) {
      expect(await read(pdf)).toEqual({ status: 'damaged' })
    }
  })

  it('marks a page it cannot read and gives the others', async () => {
    const page = '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 9 9] >>'
    const pdf = assemblePdf([
      '<< /Type /Catalog /Pages 2 0 R >>',
      '<< /Type /Pages /Count 3 /Kids [3 0 R 4 0 R 9 0 R] >>',
      page,
      page
    ])
    expect(await reading(pdf)).toMatchObject({ pageCount: 3, pages: ['', '', null] })
  })

  it('stops at the page limit, and says how many pages there are', async () => {
    const pdf = makePdf({ pages: ['one', 'two', 'three'].map((text) => textPage(text)) })
    expect(await reading(pdf, { maxPages: 2 })).toMatchObject({
      pageCount: 3,
      pages: ['one', 'two'],
      lastPageCut: false
    })
  })

  it('stops at the text limit, and says the last page is cut', async () => {
    const pdf = makePdf({ pages: ['one', 'two', 'three'].map((text) => textPage(text)) })
    expect(await reading(pdf, { maxText: 5 })).toMatchObject({
      pageCount: 3,
      pages: ['one', 'tw'],
      lastPageCut: true
    })
    expect(await reading(pdf, { maxText: 11 })).toMatchObject({
      pages: ['one', 'two', 'three'],
      lastPageCut: false
    })
  })

  it('stops at the metadata limit, and says it is cut', async () => {
    const pdf = makePdf({
      pages: [textPage('x')],
      info: '/Title (Ledger) /Author (A) /CaseRef (X-1)',
      xmp: XMP
    })
    const { metadata } = await reading(pdf, { maxMetadata: 8 })
    expect(metadata).toEqual({
      info: [{ name: 'Title', value: 'Led', custom: false }],
      xmp: '',
      cut: true
    })
  })

  it('requests nothing the file names, and runs none of its scripts', async () => {
    let connections = 0
    const server = createServer((socket) => {
      connections += 1
      socket.destroy()
    })
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/asked`
    const script = `<< /S /JavaScript
/JS (globalThis.ranFromPdf = true; app.launchURL\\("${url}"\\)) >>`
    const pdf = makePdf({
      pages: [textPage('x')],
      catalog: `/OpenAction ${script} /AA << /WC ${script} >> /URI << /Base (${url}) >>
/Names << /JavaScript << /Names [(a) ${script}] >> >>`,
      page: `/AA << /O ${script} >>
/Annots [<< /Type /Annot /Subtype /Link /Rect [0 0 9 9] /A << /S /URI /URI (${url}) >> >>]`
    })
    try {
      expect((await reading(pdf)).pages).toEqual(['x'])
      // Long enough for a request the reading did not wait for.
      await new Promise((resolve) => setTimeout(resolve, 100))
    } finally {
      await new Promise((resolve) => server.close(resolve))
    }
    expect(connections).toBe(0)
    expect(globalThis).not.toHaveProperty('ranFromPdf')
  })
})
