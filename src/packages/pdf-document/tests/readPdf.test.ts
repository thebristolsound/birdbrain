import { describe, expect, it, vi } from 'vitest'
import { createServer, type AddressInfo } from 'net'
import { readPdf } from '../index'
import type { PdfReading } from '../types'
import {
  assemblePdf,
  flate,
  japaneseFont,
  makePdf,
  textPage
} from '../../../../tests/helpers/makePdf'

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
      missingCharacterMaps: [],
      repaired: false,
      incompletePages: []
    })
  })

  it('gives the information dictionary as the file writes it, custom fields apart', async () => {
    const info = `/Title (Ledger) /Author () /CreationDate (D:20260102030405+01'00')
/ModDate (last Tuesday) /Trapped /True
/CaseRef (X-1) /Copies 12 /Rate 1.50 /Draft false /Status /Final /PDFFormatVersion (9.9)`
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
        // By value: the reader is not told how the file writes it.
        { name: 'Rate', value: '1.5', custom: true },
        { name: 'Draft', value: 'false', custom: true },
        { name: 'Status', value: '/Final', custom: true },
        { name: 'PDFFormatVersion', value: '9.9', custom: true }
      ],
      fieldsLeftOut: false,
      language: null,
      xmp: null,
      cut: false,
      damaged: false
    })
    // The header says 1.7, whatever a custom field claims.
    expect(facts?.pdfVersion).toBe('1.7')
  })

  it('says that it left out a field whose value is of a kind it does not take', async () => {
    const left = '/Title 12 /Author /Bob /Trapped true /ModDate 5'
    for (const info of [left, '/Parts [1 2]']) {
      const { metadata } = await reading(makePdf({ pages: [textPage('x')], info }))
      expect(metadata, info).toMatchObject({ info: [], fieldsLeftOut: true })
    }
  })

  // The library takes what it can of a broken value and gives it as if it were the whole.
  it('says that it met damage in the metadata, and not on a page', async () => {
    const info = '/Title <4C65zz64> /CaseRef (X-1)'
    const { metadata, repaired, incompletePages } = await reading(
      makePdf({ pages: [textPage('x')], info })
    )
    expect(metadata).toMatchObject({ damaged: true, fieldsLeftOut: false })
    expect({ repaired, incompletePages }).toEqual({ repaired: false, incompletePages: [] })
  })

  // Nothing tells it apart from a file with no packet, so the Data screen says that one may be there.
  it.each([
    ['in UTF-16', Buffer.from('\ufeff<a>b</a>', 'utf16le').toString('latin1')],
    ['with a byte that is not UTF-8', '<a>\xe9</a>']
  ])('gives no XMP for a packet %s', async (_name, xmp) => {
    const { metadata } = await reading(makePdf({ pages: [textPage('x')], xmp }))
    expect(metadata?.xmp).toBeNull()
  })

  it('gives the XMP packet and the language the file states, and the facts it worked out', async () => {
    const catalog = '/Lang (en-GB) /AcroForm << /Fields [(a field)] /SigFlags 1 >>'
    const { metadata, facts } = await reading(
      makePdf({ pages: [textPage('x')], xmp: XMP, catalog })
    )
    expect(metadata).toEqual({
      info: [],
      fieldsLeftOut: false,
      language: 'en-GB',
      xmp: XMP,
      cut: false,
      damaged: false
    })
    expect(facts).toEqual({
      pdfVersion: '1.7',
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
      missingCharacterMaps: [],
      incompletePages: []
    })
  })

  // The Data screen says both, above the text.
  it('leaves out text in annotations and outside the visible area, and reports neither', async () => {
    const outside = 'BT /F1 12 Tf 72 100 Td (Cropped away) Tj ET'
    const pdf = makePdf({
      pages: [`${textPage('Shown')} ${outside}`],
      page: `/CropBox [0 400 612 792] /Annots [<< /Type /Annot /Subtype /FreeText
/Rect [72 500 300 520] /DA (/F1 12 Tf 0 g) /Contents (PAID IN FULL) >>]`
    })
    expect(await reading(pdf)).toMatchObject({ pages: ['Shown'], incompletePages: [] })
  })

  describe('damage', () => {
    const lines = Array.from({ length: 45 }, (_, n) => `Entry ${n}: ${(n * 7919) % 1000}`)
    const content = textPage(...lines)
    const headless = flate(content, (bytes) => bytes.fill(0, 0, 2))

    it('reports none for a compressed page that is whole', async () => {
      expect(await reading(makePdf({ pages: [flate(content)] }))).toMatchObject({
        pages: [lines.join('\n')],
        repaired: false,
        incompletePages: []
      })
    })

    // pdf.js gives what it has of such a page, as if it were all of it.
    it.each([
      ['overwritten from the middle', flate(content, (bytes) => bytes.fill(0xff, 150))],
      ['cut short', flate(content, (bytes) => bytes.subarray(0, bytes.length / 2))],
      ['without its header', headless],
      ['in a filter it does not know', { data: '(x)', entries: '/Filter /Unknown' }],
      ['of bytes that are no content', '\x01\x02 ((( ']
    ])('names a page whose content stream is %s', async (_name, broken) => {
      const { pages, incompletePages } = await reading(
        makePdf({ pages: [textPage('Whole'), broken, textPage('Also whole')] })
      )
      expect(pages).toHaveLength(3)
      expect([pages[0], pages[2]]).toEqual(['Whole', 'Also whole'])
      expect(pages[1]!.length).toBeLessThan(lines.join('\n').length)
      expect(incompletePages).toEqual([2])
    })

    it.each([
      [
        'without descendants',
        '<< /Type /Font /Subtype /Type0 /BaseFont /X /Encoding /Identity-H >>'
      ],
      ['that names a character map nobody knows', japaneseFont('NoSuchMap-H')]
    ])('names a page set in a font %s', async (_name, font) => {
      expect(await reading(makePdf({ pages: [showsJapanese], font }))).toMatchObject({
        pages: [''],
        missingCharacterMaps: [],
        incompletePages: [1]
      })
    })

    it('does not pass the damage of a page it cannot read on to the next one', async () => {
      const unreadable = { data: ')', entries: '/Filter /Unknown' }
      expect(await reading(makePdf({ pages: [unreadable, textPage('x')] }))).toMatchObject({
        pages: [null, 'x'],
        incompletePages: []
      })
    })

    it('says that it rebuilt the index of a file whose own is wrong', async () => {
      const pdf = makePdf({ pages: [textPage('x')] }).toString('latin1')
      const moved = Buffer.from(pdf.replace(/startxref\n\d+/, 'startxref\n5'), 'latin1')
      expect(await reading(moved)).toMatchObject({
        pages: ['x'],
        repaired: true,
        incompletePages: []
      })
    })

    // Why the Data screen says that damage can go unnoticed.
    it('does not notice a content stream the file lacks', async () => {
      const pdf = makePdf({ pages: [textPage('x')] }).toString('latin1')
      const lacking = Buffer.from(pdf.replace(/\/Contents \d /, '/Contents 9 '), 'latin1')
      expect(await reading(lacking)).toMatchObject({
        pages: [''],
        repaired: false,
        incompletePages: []
      })
    })

    it('prints nothing, gives the console back, and keeps reads made at once apart', async () => {
      const warn = vi.spyOn(console, 'warn')
      try {
        const spied = console.warn
        const [broken, whole] = await Promise.all([
          reading(makePdf({ pages: [headless] })),
          reading(makePdf({ pages: [textPage('x')] }))
        ])
        expect(broken.incompletePages).toEqual([1])
        expect(whole.incompletePages).toEqual([])
        expect(warn).not.toHaveBeenCalled()
        expect(console.warn).toBe(spied)
      } finally {
        warn.mockRestore()
      }
    })
  })

  // Why the Data screen says that a font can change text unnoticed. Neither font has a ToUnicode
  // map, and what its glyphs draw is not looked at: the first gives the codes, the second the names.
  it.each([
    ['does not say which letters it shows', '/g1 /g2 /g3', 'ABC'],
    ['names its glyphs after letters', '/T /w /o', 'Two']
  ])('takes the text of a font that %s as it stands', async (_name, glyphs, text) => {
    const font = `<< /Type /Font /Subtype /Type3 /FontBBox [0 0 1 1] /FontMatrix [1 0 0 1 0 0]
/FirstChar 65 /LastChar 67 /Widths [1 1 1] /CharProcs << >>
/Encoding << /Type /Encoding /Differences [65 ${glyphs}] >> >>`
    const pdf = makePdf({ pages: ['BT /F2 12 Tf 72 700 Td (ABC) Tj ET'], font })
    expect(await reading(pdf)).toMatchObject({
      pages: [text],
      missingCharacterMaps: [],
      repaired: false,
      incompletePages: []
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
      missingCharacterMaps: [missing],
      incompletePages: []
    })
  })

  it('reads a font whose file it does not carry, and names no character map for it', async () => {
    const font = '<< /Type /Font /Subtype /Type1 /BaseFont /Symbol >>'
    const pdf = makePdf({ pages: ['BT /F2 12 Tf 72 700 Td (abc) Tj ET'], font })
    expect(await reading(pdf)).toMatchObject({
      pages: ['αβχ'],
      missingCharacterMaps: [],
      incompletePages: []
    })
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
      fieldsLeftOut: false,
      language: null,
      xmp: '',
      cut: true,
      damaged: false
    })
  })

  // A hundred thousand empty fields hold few characters, and each is a row to lay out.
  it('stops at the field limit, and says it is cut', async () => {
    const info = Array.from({ length: 1_001 }, (_, n) => `/F${n} ()`)
    const fields = async (entries: string[]) =>
      (await reading(makePdf({ pages: [textPage('x')], info: entries.join(' ') }))).metadata!
    const over = await fields(info)
    expect(over.info).toHaveLength(1_000)
    expect(over.cut).toBe(true)
    const at = await fields(info.slice(1))
    expect(at.info).toHaveLength(1_000)
    expect(at.cut).toBe(false)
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
