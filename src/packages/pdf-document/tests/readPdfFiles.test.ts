import { describe, expect, it, vi } from 'vitest'
import { gzipSync } from 'zlib'
import { readPdfFiles } from '../index'
import type { PdfFiles } from '../types'
import {
  assemblePdf,
  attachmentList,
  fileSpec,
  flate,
  makePdf,
  pdfStream,
  savedAgain,
  sha256,
  textPage
} from '../../../../tests/helpers/makePdf'

const EMPTY: PdfFiles = {
  status: 'read',
  files: [],
  cut: false,
  pagesLeftOut: false,
  damaged: false,
  stopped: null
}

const LEDGER = 'date,amount\n2026-01-02,100\n'
const NOTE = 'A second file'

async function files(pdf: Buffer, limits?: Parameters<typeof readPdfFiles>[1]): Promise<PdfFiles> {
  const result = await readPdfFiles(new Uint8Array(pdf), limits)
  if (result.status !== 'read') throw new Error(`expected files, got ${result.status}`)
  return result
}

const whole = (content: string) => ({
  status: 'read',
  size: content.length,
  sha256: sha256(Buffer.from(content, 'latin1')),
  damaged: false
})

/** A page's comment that holds a file. */
const comment = (spec: string, more = ''): string =>
  `<< /Type /Annot /Subtype /FileAttachment /Rect [9 9 29 29] /FS ${spec} ${more} >>`

const compressed = (content: string, damage?: (bytes: Buffer) => Buffer): string => {
  const { data, entries } = flate(content, damage)
  return pdfStream(data, `/Type /EmbeddedFile ${entries}`)
}

const pages = [textPage('x')]

describe('readPdfFiles (#1191)', () => {
  it('gives the name, unpacked size and SHA-256 of a listed file, and of one in a comment', async () => {
    const pdf = makePdf({
      pages,
      catalog: attachmentList(['ledger.csv', 6]),
      page: `/Annots [${comment(fileSpec('note.txt', 7))}]`,
      objects: [compressed(LEDGER), pdfStream(NOTE, '/Type /EmbeddedFile')]
    })
    expect(await files(pdf)).toEqual({
      ...EMPTY,
      files: [
        { name: 'ledger.csv', page: null, content: whole(LEDGER) },
        { name: 'note.txt', page: 1, content: whole(NOTE) }
      ]
    })
    // A value worked out with sha256sum and not by this code.
    expect(sha256(Buffer.from(NOTE))).toBe(
      '87980e1010b5e82f882787fbc82d418a50240c0f065198ae8f6f8172aaea33ca'
    )
  })

  it('finds none in a PDF without files', async () => {
    expect(await files(makePdf({ pages }))).toEqual(EMPTY)
  })

  // The bytes of the packed PDF itself, not of what a reader makes of it.
  it('takes a packed PDF as a file like any other', async () => {
    const inner = makePdf({ pages: [textPage('Inside')] })
    const pdf = makePdf({
      pages,
      catalog: attachmentList(['inside.pdf', 6]),
      objects: [pdfStream(inner.toString('latin1'))]
    })
    expect((await files(pdf)).files).toEqual([
      { name: 'inside.pdf', page: null, content: whole(inner.toString('latin1')) }
    ])
  })

  it('does not unpack a file that is packed twice', async () => {
    const packed = gzipSync('text').toString('latin1')
    const pdf = makePdf({
      pages,
      catalog: attachmentList(['a.gz', 6]),
      objects: [pdfStream(packed)]
    })
    expect((await files(pdf)).files[0].content).toEqual(whole(packed))
  })

  // Why the Data screen says that a file can be missing from the list.
  it('does not find a file that the PDF only marks as associated', async () => {
    const pdf = makePdf({
      pages,
      catalog: `/AF [${fileSpec('associated.xml', 6)}]`,
      objects: [pdfStream(LEDGER)]
    })
    expect(await files(pdf)).toEqual(EMPTY)
  })

  it('looks only in the PDF as last saved', async () => {
    const pdf = makePdf({
      pages,
      catalog: attachmentList(['ledger.csv', 6]),
      objects: [pdfStream(LEDGER)]
    })
    const removed = savedAgain(pdf, { 1: '<< /Type /Catalog /Pages 2 0 R >>' })
    expect(await files(removed)).toEqual(EMPTY)
  })

  // The key is not shown, so the Data screen says both that an entry can be missing from the list
  // and that a size and hash can be those of an entry whose name does not show.
  describe('two listed files under the same key', () => {
    const under = (first: string, second: string) =>
      makePdf({
        pages,
        catalog: `/Names << /EmbeddedFiles << /Names [
${first} ${fileSpec('invoice.pdf', 6)} ${second} ${fileSpec('payload.exe', 7)}] >> >>`,
        objects: [pdfStream('one'), pdfStream('two!')]
      })

    it('gives only the last one when the key is written the same', async () => {
      expect(await files(under('(a)', '(a)'))).toEqual({
        ...EMPTY,
        files: [{ name: 'payload.exe', page: null, content: whole('two!') }]
      })
    })

    it('gives the name of the last and the hash of the first when it is written two ways', async () => {
      // Both are the letter a, the second in UTF-16.
      expect(await files(under('(a)', '<FEFF0061>'))).toEqual({
        ...EMPTY,
        files: [{ name: 'payload.exe', page: null, content: whole('one') }]
      })
    })

    it('gives both, each with its own hash, when the keys differ', async () => {
      expect((await files(under('(a)', '(b)'))).files).toEqual([
        { name: 'invoice.pdf', page: null, content: whole('one') },
        { name: 'payload.exe', page: null, content: whole('two!') }
      ])
    })
  })

  it('gives a name with its folders, a backslash as a slash, and shortens a long one', async () => {
    const pdf = makePdf({
      pages,
      // Within a string, PDF syntax writes a backslash as two.
      catalog: attachmentList(
        ['C:/Users/op/../run.exe', 6],
        ['C:\\\\Users\\\\run.exe', 6],
        ['n'.repeat(1_001), 6],
        ['', 6]
      ),
      objects: [pdfStream(NOTE)]
    })
    expect((await files(pdf)).files.map(({ name }) => name)).toEqual([
      'C:/Users/op/../run.exe',
      'C:/Users/run.exe',
      `${'n'.repeat(1_000)}…`,
      ''
    ])
  })

  it('says when a file is named and its content is not there', async () => {
    const pdf = makePdf({
      pages,
      catalog: attachmentList(['gone.txt', 40], ['note.txt', 6]),
      page: `/Annots [${comment('<< /Type /Filespec /F (only a name.txt) >>')}]`,
      objects: [pdfStream(NOTE)]
    })
    expect((await files(pdf)).files).toEqual([
      { name: 'gone.txt', page: null, content: { status: 'unreadable' } },
      { name: 'note.txt', page: null, content: whole(NOTE) },
      { name: 'only a name.txt', page: 1, content: { status: 'unreadable' } }
    ])
  })

  describe('damage in a packed file', () => {
    const long = Array.from({ length: 400 }, (_, n) => `${(n * 7919) % 1000}`).join('\n')
    const packed = (damage: (bytes: Buffer) => Buffer) =>
      makePdf({
        pages,
        catalog: attachmentList(['broken.txt', 6], ['note.txt', 7]),
        objects: [compressed(long, damage), pdfStream(NOTE)]
      })

    it.each([
      ['cut short', (bytes: Buffer) => bytes.subarray(0, 300)],
      ['overwritten', (bytes: Buffer) => bytes.fill(0xff, 150)]
    ])('says so when one is %s, and only for that file', async (_name, damage) => {
      const [broken, note] = (await files(packed(damage))).files
      expect(broken.content).toMatchObject({ status: 'read', damaged: true })
      expect(note.content).toEqual(whole(NOTE))
    })

    // Why the Data screen says that a size or hash can be wrong without a notice.
    it('does not notice damage that still unpacks', async () => {
      const [{ content }] = (
        await files(packed((bytes) => bytes.fill(bytes[200] ^ 0x10, 200, 201)))
      ).files
      expect(content).toMatchObject({ status: 'read', damaged: false })
      expect(content).not.toMatchObject({ sha256: sha256(Buffer.from(long)) })
    })
  })

  it('finds a file in a comment that is marked as hidden', async () => {
    // Hidden, and not shown on a screen.
    for (const flag of [2, 32]) {
      const hidden = comment(fileSpec('note.txt', 6), `/F ${flag}`)
      const pdf = makePdf({ pages, page: `/Annots [${hidden}]`, objects: [pdfStream(NOTE)] })
      expect((await files(pdf)).files, `flag ${flag}`).toEqual([
        { name: 'note.txt', page: 1, content: whole(NOTE) }
      ])
    }
  })

  it('gives no size or hash for a file it cannot unpack, and notes one it takes as it is', async () => {
    const pdf = makePdf({
      pages,
      catalog: attachmentList(['picture', 6], ['flate', 7], ['unknown', 8], ['note.txt', 9]),
      objects: [
        pdfStream(NOTE, '/Filter /DCTDecode'),
        pdfStream(NOTE, '/Filter /FlateDecode'),
        pdfStream(NOTE, '/Filter /Unknown'),
        pdfStream(NOTE)
      ]
    })
    expect((await files(pdf)).files.map(({ content }) => content)).toEqual([
      { status: 'unreadable' },
      { status: 'unreadable' },
      { ...whole(NOTE), damaged: true },
      whole(NOTE)
    ])
  })

  it('gives an empty file as one of no bytes', async () => {
    const pdf = makePdf({ pages, catalog: attachmentList(['empty', 6]), objects: [pdfStream('')] })
    expect((await files(pdf)).files[0].content).toEqual(whole(''))
  })

  it('looks at the other pages when it cannot read one, and says a file may be missing', async () => {
    const page = `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 9 9] /Annots [${comment('(a)')}] >>`
    const pdf = assemblePdf([
      '<< /Type /Catalog /Pages 2 0 R >>',
      '<< /Type /Pages /Count 3 /Kids [3 0 R 4 0 R 5 0 R] >>',
      page,
      '<< /Type /Pages /Count 1 /Kids [9 0 R] >>',
      page
    ])
    expect(await files(pdf)).toMatchObject({ files: [{ page: 1 }, { page: 3 }], damaged: true })
  })

  // The library mends this file without an error, so only what it reports tells of the damage.
  it('says a file may be missing from a PDF whose end mark points to the wrong place', async () => {
    const pdf = makePdf({
      pages,
      catalog: attachmentList(['note.txt', 6]),
      objects: [pdfStream(NOTE)]
    })
    const broken = pdf.toString('latin1').replace(/startxref\n\d+/, 'startxref\n3')
    expect(await files(Buffer.from(broken, 'latin1'))).toEqual({
      ...EMPTY,
      files: [{ name: 'note.txt', page: null, content: whole(NOTE) }],
      damaged: true
    })
  })

  // The library leaves out what is not there and reports nothing.
  describe('a part missing from where the files are listed', () => {
    const list = (names: string, ...objects: string[]) =>
      makePdf({ pages, catalog: `/Names ${names}`, objects: [pdfStream(NOTE), ...objects] })
    const tree = (root: string, ...objects: string[]) =>
      list(`<< /EmbeddedFiles ${root} >>`, ...objects)
    const node = (key: string) => `<< /Names [(${key}) ${fileSpec(`${key}.txt`, 6)}] >>`
    const entry = (key: string) => ({ name: `${key}.txt`, page: null, content: whole(NOTE) })
    const LOST = { ...EMPTY, damaged: true }

    it('gives the files of a list in several parts, and no notice, when each part is there', async () => {
      const pdf = tree('<< /Kids [7 0 R 8 0 R] >>', node('a'), '<< /Kids [9 0 R] >>', node('b'))
      expect(await files(pdf)).toEqual({ ...EMPTY, files: [entry('a'), entry('b')] })
      for (const none of ['null', '<< /EmbeddedFiles null >>', '<< /Dests 7 0 R >>']) {
        expect(await files(list(none)), none).toEqual(EMPTY)
      }
    })

    it.each([
      ['a part', '<< /Kids [7 0 R 40 0 R] >>'],
      ['a part of a part', '<< /Kids [7 0 R << /Kids [40 0 R] >>] >>'],
      ['the parts of a part', '<< /Kids [7 0 R << /Kids 40 0 R >>] >>'],
      ['the files of a part', '<< /Kids [7 0 R << /Names 40 0 R >>] >>'],
      ['what a part holds', '<< /Kids [7 0 R << /Limits [(b) (b)] >>] >>'],
      ['a part, which is a number instead,', '<< /Kids [7 0 R 5] >>']
    ])(
      'gives the other files and says one may be missing when %s is not there',
      async (_n, root) => {
        expect(await files(tree(root, node('a')))).toEqual({ ...LOST, files: [entry('a')] })
      }
    )

    it('says so when a part has both files and parts, of which the library reads the parts', async () => {
      const both = `<< /Kids [7 0 R] /Names [(b) ${fileSpec('b.txt', 6)}] >>`
      expect(await files(tree(both, node('a')))).toEqual({ ...LOST, files: [entry('a')] })
    })

    it('says so when only one of two pages lacks a comment', async () => {
      const sheet = (comments: string) =>
        `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 9 9] /Annots [${comments}] >>`
      for (const sheets of [
        ['40 0 R', ''],
        ['', '40 0 R']
      ]) {
        const pdf = assemblePdf([
          '<< /Type /Catalog /Pages 2 0 R >>',
          '<< /Type /Pages /Count 2 /Kids [3 0 R 4 0 R] >>',
          ...sheets.map(sheet)
        ])
        expect(await files(pdf), sheets.join('|')).toEqual(LOST)
      }
    })

    it('says so when a part names no other part and the library skips its files', async () => {
      const none = `<< /Kids null /Names [(b) ${fileSpec('b.txt', 6)}] >>`
      expect(await files(tree(`<< /Kids [7 0 R ${none}] >>`, node('a')))).toEqual({
        ...LOST,
        files: [entry('a')]
      })
    })

    it('says so when a file has a key and no entry', async () => {
      const { files: listed, damaged } = await files(
        tree(`<< /Names [(a) ${fileSpec('a.txt', 6)} (b)] >>`)
      )
      expect(listed[0]).toEqual(entry('a'))
      expect(damaged).toBe(true)
    })

    it('says so when the whole list is not there', async () => {
      expect(await files(tree('40 0 R'))).toEqual(LOST)
      expect(await files(list('40 0 R'))).toEqual(LOST)
    })

    it("says so when a comment, or the list of a page's comments, is not there", async () => {
      const page = (annotations: string) =>
        makePdf({ pages, page: `/Annots ${annotations}`, objects: [pdfStream(NOTE)] })
      const note = comment(fileSpec('a.txt', 6))
      expect(await files(page(`[${note} 40 0 R]`))).toEqual({
        ...LOST,
        files: [{ ...entry('a'), page: 1 }]
      })
      expect(await files(page('40 0 R'))).toEqual(LOST)
      expect(await files(page('null'))).toEqual(EMPTY)
    })
  })

  it('says when it met damage while it looked, and not for a comment it cannot draw', async () => {
    const looped = makePdf({
      pages,
      catalog: '/Names << /EmbeddedFiles 6 0 R >>',
      objects: ['<< /Kids [6 0 R] >>']
    })
    expect(await files(looped)).toEqual({ ...EMPTY, damaged: true })

    const note =
      '<< /Type /Annot /Subtype /FreeText /Rect [9 9 99 99] /DA (/F1 9 Tf) /Contents (x) >>'
    expect(await files(makePdf({ pages, page: `/Annots [${note}]` }))).toEqual(EMPTY)
  })

  it('prints nothing, and gives back the console and what it watches the lists with', async () => {
    const spies = (['warn', 'info'] as const).map((name) => vi.spyOn(console, name))
    const { warn, info } = console
    const { defineProperty } = Object
    try {
      await files(makePdf({ pages: [flate('x', (bytes) => bytes.subarray(0, 3))] }))
      for (const spy of spies) expect(spy).not.toHaveBeenCalled()
      expect(console).toMatchObject({ warn, info })
      expect(Object.defineProperty).toBe(defineProperty)
    } finally {
      for (const spy of spies) spy.mockRestore()
    }
  })

  it('says that a file needs a password, and that one is no PDF', async () => {
    const key = (byte: string) => `<${byte.repeat(32)}>`
    const trailer = `/Encrypt << /Filter /Standard /V 1 /R 2 /O ${key('41')} /U ${key('42')} /P -4 >>
/ID [<00> <00>]`
    const result = (pdf: Buffer) => readPdfFiles(new Uint8Array(pdf))
    expect(await result(makePdf({ pages, trailer }))).toEqual({ status: 'password' })
    expect(await result(Buffer.from('%PDF-1.7\nnothing'))).toEqual({ status: 'damaged' })
  })

  describe('limits', () => {
    const three = makePdf({
      pages,
      catalog: attachmentList(['a', 6], ['b', 6], ['c', 6]),
      objects: [compressed('x'.repeat(5_000))]
    })

    // The docs state the first two, and the process is stopped after 60 seconds.
    describe('unless told otherwise', () => {
      const same = (count: number, content: string) =>
        makePdf({
          pages,
          catalog: attachmentList(
            ...Array.from({ length: count }, (_, n): [string, number] => [`${n}`, 6])
          ),
          objects: [pdfStream(content)]
        })

      it('lists 1,000 files', async () => {
        const { files: listed, cut } = await files(same(1_001, 'x'))
        expect(listed).toHaveLength(1_000)
        expect(cut).toBe(true)
      })

      it('unpacks no more after 250 MB', { timeout: 30_000 }, async () => {
        const { files: listed, stopped } = await files(same(252, 'x'.repeat(1_000_000)))
        expect(stopped).toBe('size')
        const read = listed.filter(({ content }) => content.status === 'read')
        expect(read).toHaveLength(251)
      })

      it('stops after 40 seconds', async () => {
        const clock = vi.spyOn(Date, 'now')
        try {
          clock.mockReturnValueOnce(0).mockReturnValue(39_999)
          expect((await files(same(1, 'x'))).stopped).toBeNull()
          clock.mockReturnValueOnce(0).mockReturnValue(40_000)
          expect((await files(same(1, 'x'))).stopped).toBe('time')
        } finally {
          clock.mockRestore()
        }
      })
    })

    it('unpacks no more files after the one that goes over the size limit', async () => {
      const content = { status: 'read', size: 5_000 }
      const over = await files(three, { maxUnpacked: 9_999 })
      expect(over).toMatchObject({ stopped: 'size', cut: false })
      expect(over.files).toMatchObject([
        { name: 'a', content },
        { name: 'b', content },
        { name: 'c', content: { status: 'not-reached' } }
      ])
      expect((await files(three, { maxUnpacked: 10_000 })).stopped).toBeNull()
    })

    it('stops at the count limit and at the time limit', async () => {
      const cut = await files(three, { maxFiles: 2 })
      expect(cut.files).toHaveLength(2)
      expect(cut).toMatchObject({ cut: true, stopped: null })
      expect((await files(three, { maxFiles: 3 })).cut).toBe(false)

      const late = await files(three, { maxMilliseconds: 0 })
      expect(late.stopped).toBe('time')
      expect(late.pagesLeftOut).toBe(true)
      expect(late.files.map(({ content }) => content.status)).toEqual([
        'not-reached',
        'not-reached',
        'not-reached'
      ])
    })

    it('stops at the page limit', async () => {
      const pdf = makePdf({
        pages: [...pages, ...pages],
        page: `/Annots [${comment('(a.txt)')}]`
      })
      const limited = await files(pdf, { maxPages: 1 })
      expect(limited).toMatchObject({ files: [{ page: 1 }], pagesLeftOut: true })
      expect(await files(pdf)).toMatchObject({
        files: [{ page: 1 }, { page: 2 }],
        pagesLeftOut: false
      })
    })
  })
})
