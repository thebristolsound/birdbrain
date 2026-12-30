import { describe, expect, it, vi } from 'vitest'
import { readPdfVersions } from '../index'
import type { PdfVersions } from '../types'
import {
  assemblePdf,
  FIRST_CONTENT,
  makePdf,
  pdfStream,
  savedAgain,
  textPage,
  webOptimisedPdf,
  withEmptySection
} from '../../../../tests/helpers/makePdf'

const read = (pdf: Buffer, limits?: Parameters<typeof readPdfVersions>[1]): Promise<PdfVersions> =>
  readPdfVersions(new Uint8Array(pdf), limits)

/** Each version found, as its number, its size, and its text or why it has none. */
const outline = ({ versions }: PdfVersions) =>
  versions.map(({ number, size, text }) => [
    number,
    size,
    text.status === 'read' ? text.pages : text.status
  ])

const says = (...lines: string[]) => ({ [FIRST_CONTENT]: pdfStream(textPage(...lines)) })

const first = makePdf({ pages: [textPage('Amount 100')] })
const second = savedAgain(first, says('Amount 900'))
const third = savedAgain(second, says('Amount 950'), { as: 'stream' })

const NONE: PdfVersions = {
  status: 'read',
  found: 0,
  versions: [],
  stopped: null,
  record: 'whole'
}

describe('readPdfVersions (#1191)', () => {
  it('finds none in a PDF that was saved once', async () => {
    expect(await read(first)).toEqual(NONE)
  })

  it('gives the text of each earlier version, the latest first, and not that of the file', async () => {
    expect(await read(second)).toEqual({
      ...NONE,
      found: 1,
      versions: [
        {
          number: 1,
          size: first.length,
          text: {
            status: 'read',
            pageCount: 1,
            pages: ['Amount 100'],
            lastPageCut: false,
            missingCharacterMaps: [],
            repaired: false,
            incompletePages: []
          }
        }
      ]
    })
    expect(outline(await read(third))).toEqual([
      [2, second.length, ['Amount 900']],
      [1, first.length, ['Amount 100']]
    ])
    const fourth = savedAgain(third, says('Amount 999'))
    expect(outline(await read(fourth))[0]).toEqual([3, third.length, ['Amount 950']])
  })

  // The process hands over a Buffer, whose own `slice` shares its memory.
  it('leaves the bytes it is given as they are, those of a Buffer included', async () => {
    const given = Buffer.from(third)
    expect(outline(await readPdfVersions(given))).toHaveLength(2)
    expect(given.equals(third)).toBe(true)
  })

  // The end marks do not count the saves: this file has three of each and was saved once.
  it('finds none in a PDF that holds another PDF whole', async () => {
    const inner = second.toString('latin1')
    const outer = makePdf({
      pages: [textPage('Cover')],
      objects: [pdfStream(inner, '/Type /EmbeddedFile')]
    })
    expect(outer.toString('latin1').match(/%%EOF/g)).toHaveLength(3)
    expect(await read(outer)).toEqual(NONE)
    expect(outline(await read(savedAgain(outer, says('New cover'))))).toEqual([
      [1, outer.length, ['Cover']]
    ])
  })

  it('finds none in a PDF arranged for fast web viewing, and one once it is saved again', async () => {
    const web = webOptimisedPdf(textPage('Amount 100'))
    expect(web.toString('latin1').match(/%%EOF/g)).toHaveLength(2)
    expect(await read(web)).toEqual(NONE)
    expect(outline(await read(savedAgain(web, says('Amount 900'))))).toEqual([
      [1, web.length, ['Amount 100']]
    ])
  })

  // The standard gives the first of its two end marks no meaning. Most programs write 0 there.
  it('reads a PDF arranged for fast web viewing whose first end mark names its section too', async () => {
    const web = webOptimisedPdf(textPage('Amount 100'), { nameFirst: true })
    expect(web.toString('latin1').match(/startxref\n(\d+)/g)).toEqual(
      Array(2).fill('startxref\n54')
    )
    expect(await read(web)).toEqual(NONE)
    expect(await read(savedAgain(web, says('Amount 900')))).toMatchObject({
      found: 1,
      versions: [{ size: web.length, text: { pages: ['Amount 100'] } }],
      record: 'whole'
    })
  })

  it('takes a save that adds nothing, as Word exports, for part of the one before it', async () => {
    const exported = withEmptySection(first)
    expect(await read(exported)).toEqual(NONE)
    expect(outline(await read(savedAgain(exported, says('Amount 900'))))).toEqual([
      [1, exported.length, ['Amount 100']]
    ])
    // One that names another object as the root shows another document.
    expect((await read(withEmptySection(first, { root: '3 0 R' }))).found).toBe(1)
    // An object added before it can be a stream that lists others.
    const before = '9 0 obj\nnull\nendobj\n'
    expect((await read(withEmptySection(first, { before }))).found).toBe(1)
    expect((await read(withEmptySection(first, { before: '\r\n' }))).found).toBe(0)
  })

  it('reads a file with bytes before its header, and counts them in the size', async () => {
    const shifted = Buffer.concat([Buffer.from('junk\n'), second])
    expect(outline(await read(shifted))).toEqual([[1, first.length + 5, ['Amount 100']]])
  })

  it('reads line ends of either kind, and comments before an end mark', async () => {
    const pdf = first.toString('latin1').replace(/startxref\n(\d+)\n%%EOF\n/, (_, at) => {
      return `%Made-by-hand\r\nstartxref\r\n${at}\r\n%%EOF\r\n`
    })
    const saved = savedAgain(Buffer.from(pdf, 'latin1'), says('Amount 900'))
    expect(outline(await read(saved))).toEqual([[1, pdf.length, ['Amount 100']]])
  })

  it('counts a save that lists objects and adds none, which can remove some', async () => {
    const saved = savedAgain(first, {}, { as: 'stream' })
    expect(outline(await read(saved))).toEqual([[1, first.length, ['Amount 100']]])
  })

  it('reads the link to an earlier save however it is written', async () => {
    const written = second.toString('latin1').replace(/\/Prev (\d+)/, '/P#72ev $1 0 R')
    expect(outline(await read(Buffer.from(written, 'latin1')))).toEqual([
      [1, first.length, ['Amount 100']]
    ])
  })

  it('takes the data of a cross-reference stream for data, whatever it spells', async () => {
    const data = 'endstream endobj startxref 9 %%EOF'
    const start = '%PDF-1.7\n'
    const pdf = Buffer.from(
      `${start}1 0 obj\n${pdfStream(data, '/Type /XRef')}\nendobj\nstartxref\n9\n%%EOF\n`
    )
    expect(await read(pdf)).toEqual(NONE)
    expect(outline(await read(savedAgain(pdf, says('x'))))).toEqual([[1, pdf.length, 'damaged']])
  })

  it('does not take a name in a string or an inner dictionary for the link to an earlier save', async () => {
    for (const trailer of [
      '/Note (a \\) (b) /Prev 9 \\( ) /ID [<00> <00>] /X << /Prev 9 >> /Y [/Prev 9]',
      '/Note (a (b) /Prev 9)'
    ]) {
      expect(await read(makePdf({ pages: [textPage('x')], trailer })), trailer).toEqual(NONE)
    }
  })

  describe('encryption', () => {
    const locked = (() => {
      const key = (byte: string) => `<${byte.repeat(32)}>`
      return `/Encrypt << /Filter /Standard /V 1 /R 2 /O ${key('41')} /U ${key('42')} /P -4 >>
/ID [<00> <00>]`
    })()

    it('counts the versions of a PDF that needs a password, and says why they have no text', async () => {
      const pdf = makePdf({ pages: [textPage('Secret')], trailer: locked })
      const saved = savedAgain(pdf, says('Changed'), { trailer: locked })
      expect(outline(await read(saved))).toEqual([[1, pdf.length, 'password']])
      expect(await read(pdf)).toEqual(NONE)
    })
  })

  describe('damage', () => {
    const latin1 = (text: string) => Buffer.from(text, 'latin1')

    it.each([
      ['no end mark', latin1('%PDF-1.7\nnothing more')],
      ['nothing', Buffer.alloc(0)],
      ['an end mark that points outside the file', latin1('%PDF-1.7\nstartxref\n999\n%%EOF')],
      ['an end mark that points at no section', latin1('%PDF-1.7\nstartxref\n3\n%%EOF')],
      ['a table with no trailer', latin1('%PDF-1.7\nxref\n0 0\nstartxref\n9\n%%EOF')],
      ['a trailer that never ends', latin1('%PDF-1.7\nxref\n0 0\ntrailer\n<< /A (\nstartxref\n9')],
      ['an object that is no stream', latin1('%PDF-1.7\n1 0 obj\n<< >>\nendobj\nstartxref\n9\n')],
      [
        'an object that is no stream before one that is',
        latin1(
          `%PDF-1.7\n1 0 obj\n<< >>\nendobj\n2 0 obj\n${pdfStream('')}\nendobj\nstartxref\n9\n%%EOF`
        )
      ],
      ['a stream that never ends', latin1('%PDF-1.7\n1 0 obj\n<< >>\nstream\nstartxref\n9\n%%EOF')]
    ])('says it cannot follow the record of a file with %s', async (_name, pdf) => {
      expect(await read(pdf)).toEqual({ ...NONE, record: 'broken' })
    })

    it('gives the versions it found before the record broke off', async () => {
      // The first version's own section is gone, and so is the way to that version.
      const lost = latin1(second.toString('latin1').replace('xref\n0 6', 'gone\n0 6'))
      expect(await read(lost)).toEqual({ ...NONE, record: 'broken' })
      expect(await read(savedAgain(lost, says('Amount 950')))).toMatchObject({
        found: 1,
        versions: [{ number: 1, size: second.length }],
        record: 'broken'
      })
    })

    it('does not follow a record that leads back to itself, or to no whole number', async () => {
      const pages = [textPage('x')]
      const at = makePdf({ pages }).indexOf('xref\n0')
      for (const prev of [String(at), '-1', '1.5', '/None']) {
        const pdf = makePdf({ pages, trailer: `/Prev ${prev}` })
        expect(await read(pdf), prev).toEqual({ ...NONE, record: 'broken' })
      }
    })

    it('counts no version whose end mark is gone', async () => {
      const unmarked = latin1(second.toString('latin1').replace('startxref', 'startxxxx'))
      expect(await read(unmarked)).toEqual({ ...NONE, record: 'broken' })
      expect(await read(savedAgain(unmarked, says('Amount 950')))).toMatchObject({
        found: 1,
        versions: [{ number: 1, size: second.length }],
        record: 'broken'
      })
    })

    describe('an older end mark altered to name the save after it', () => {
      /** The PDF with only the number in one end mark changed, and the numbers it had in all. */
      const altered = (pdf: Buffer, mark: number): { pdf: Buffer; named: number[] } => {
        const text = pdf.toString('latin1')
        const marks = [...text.matchAll(/(?<=startxref\n)\d+/g)]
        const named = marks.map(([digits]) => Number(digits))
        const { index } = marks[mark]
        const digits = String(named[mark + 1])
        expect(digits).toHaveLength(marks[mark][0].length)
        return {
          pdf: latin1(text.slice(0, index) + digits + text.slice(index + digits.length)),
          named
        }
      }

      it('counts the version it still finds of three saves, and says that the record is damaged', async () => {
        const { pdf, named } = altered(third, 0)
        expect(named).toEqual([443, 729, 926])
        expect([...pdf.keys()].filter((at) => pdf[at] !== third[at])).toEqual([618, 619, 620])
        const { versions, ...rest } = await read(pdf)
        expect(rest).toEqual({ status: 'read', found: 1, stopped: null, record: 'broken' })
        expect(versions).toMatchObject([
          { number: 1, size: second.length, text: { status: 'read', pages: ['Amount 900'] } }
        ])
      })

      it.each([
        ['two saves', second, 0, []],
        ['four saves, in the first', savedAgain(third, says('Amount 999')), 0, [950, 900]],
        ['four saves, in the second', savedAgain(third, says('Amount 999')), 1, [950]]
      ])('says that the record is damaged with %s', async (_name, whole, mark, amounts) => {
        const { found, versions, record } = await read(altered(whole, mark).pdf)
        expect({ found, record }).toEqual({ found: amounts.length, record: 'broken' })
        expect(versions.map(({ text }) => text)).toMatchObject(
          amounts.map((amount) => ({ pages: [`Amount ${amount}`] }))
        )
      })
    })

    // Where a file was cut short, the save that is lost can follow the last one read.
    it('says so when the end mark of the latest save is gone, and still counts the others', async () => {
      const unmarked = (pdf: Buffer): Buffer =>
        latin1(pdf.toString('latin1').replace(/%%EOF\s*$/, ''))
      expect(await read(unmarked(first))).toEqual({ ...NONE, record: 'broken' })
      expect(await read(unmarked(second))).toMatchObject({ found: 1, record: 'broken' })
      expect(await read(unmarked(webOptimisedPdf(textPage('Amount 100'))))).toMatchObject({
        found: 0,
        record: 'broken'
      })
    })

    describe('a file that was cut short in its latest save', () => {
      const web = webOptimisedPdf(textPage('Amount 100'))
      const added = pdfStream(first.toString('latin1'), '/Type /EmbeddedFile')
      // The older end mark is then the last one, and the file reads as it did before that save.
      const cutAfter = (whole: Buffer, saved: Buffer, found: string): Buffer => {
        const at = saved.indexOf(found, whole.length)
        expect(at).toBeGreaterThan(-1)
        return saved.subarray(0, at + found.length)
      }

      it.each([
        ['the header of an added object', first, second, '4 0 obj'],
        ['an added object', first, second, '(Amount'],
        ['the word that ends an added object', first, second, 'endobj'],
        ['the cross-reference table', first, second, 'xref\n4 1\n00000'],
        ['the trailer', first, second, '/Prev'],
        ['the word startxref', first, second, 'startxre'],
        ['a cross-reference stream', first, savedAgain(first, {}, { as: 'stream' }), '/XRef'],
        ['the table of a save that adds no object', first, withEmptySection(first), 'xref\n0 0'],
        ['an added file that is this one', first, savedAgain(first, { 9: added }), '%%EOF'],
        ['a save of a file arranged for the web', web, savedAgain(web, says('9')), 'startxre'],
        [
          'a save after other bytes',
          Buffer.concat([first, latin1('<!-- served -->\0\0')]),
          Buffer.concat([first, latin1('<!-- served -->\0\0\n'), second.subarray(first.length)]),
          'endstream'
        ],
        [
          'a save right after an end mark with no line end',
          first.subarray(0, -1),
          Buffer.concat([first.subarray(0, -1), second.subarray(first.length)]),
          'endstream'
        ]
      ])('says so when the cut is in %s', async (_name, whole, saved, found) => {
        expect(await read(whole)).toEqual(NONE)
        expect(await read(cutAfter(whole, saved, found))).toEqual({ ...NONE, record: 'broken' })
      })

      // Each cut that leaves a byte of the save, up to the first that leaves a whole header.
      it.each([
        ['object header', savedAgain(third, says('Amount 999')), '4 0 obj'],
        ['table', withEmptySection(third), 'xref\n0 0']
      ])(
        'says so wherever the cut is in the first %s, also after two saves',
        async (_n, saved, start) => {
          expect(saved.toString('latin1', third.length)).toMatch(new RegExp(`^${start}\n`))
          for (let kept = 1; kept <= start.length + 1; kept += 1) {
            const cut = await read(saved.subarray(0, third.length + kept))
            expect(cut, `${kept} bytes`).toMatchObject({ found: 2, record: 'broken' })
          }
          expect(await read(third)).toMatchObject({ found: 2, record: 'whole' })
        }
      )

      // With more than one digit and space in each place, and on one line.
      it.each([
        ['object header', '12 \t 10 \r\n obj'],
        ['table', 'xref \t 12 \r\n 34']
      ])('reads the first %s however it is spaced', async (_n, start) => {
        for (let kept = 1; kept <= start.length; kept += 1) {
          const rest = latin1(` \t${start.slice(0, kept)}`)
          const { record } = await read(Buffer.concat([first, rest]))
          expect(record, `${kept} characters`).toBe('broken')
        }
        const more = latin1(` \t${start}\nand more`)
        expect((await read(Buffer.concat([first, more]))).record).toBe('broken')
      })

      it('still counts the versions before the one that was cut into', async () => {
        const cut = await read(cutAfter(second, third, 'endobj'))
        expect(outline(cut)).toEqual([[1, first.length, ['Amount 100']]])
        expect(cut.record).toBe('broken')
      })
    })

    it.each([
      ['nulls', '\0'.repeat(4_096)],
      ['line ends', '\r\n\r\n'],
      ['a web page', '\n<html>\n<p>4 0 obj</p>\n2 0 objects of 10\n</html>\n'],
      ['bytes', Buffer.from(Array.from({ length: 256 }, (_, n) => n)).toString('latin1')],
      ['a comment', '% 4 0 obj\n%4 0 obj << >> endobj\n\t% xref 0 1\n'],
      ['a comment that ends as a save starts', '% 4 0'],
      ['words that end as a save starts', '\nserved 4 0\nindex\nxrefs'],
      ['numbers in a line before the last', '\n4 0\nend\n'],
      ['its end mark once more', '']
    ])('takes %s after the end of a file for no part of a save', async (_name, rest) => {
      const web = webOptimisedPdf(textPage('Amount 100'))
      for (const [pdf, found] of [
        [first, 0],
        [third, 2],
        [savedAgain(first, {}, { as: 'stream' }), 1],
        [web, 0]
      ] as const) {
        const more = rest || pdf.subarray(pdf.lastIndexOf('startxref')).toString('latin1')
        const { record, found: counted } = await read(Buffer.concat([pdf, latin1(more)]))
        expect({ record, counted }).toEqual({ record: 'whole', counted: found })
      }
    })

    it('counts no version that ends after the save that follows it', async () => {
      const section = (at: number, more = '') =>
        `xref\n0 1\n0000000000 65535 f \ntrailer\n<< /Size 1 ${more} >>\nstartxref\n${at}\n%%EOF\n`
      const start = '%PDF-1.7\n'
      const later = section(start.length, '/Prev 100')
      const pdf =
        `${start}${later}`.padEnd(100) + section(100) + `startxref\n${start.length}\n%%EOF`
      expect(await read(latin1(pdf))).toEqual({ ...NONE, record: 'broken' })
    })

    it('says when a version cannot be opened, and still reads the others', async () => {
      const empty = assemblePdf(['<< /Type /Catalog /Pages 2 0 R >>', '<< /Count 0 /Kids [] >>'])
      const page = '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 9 9] >>'
      const filled = savedAgain(empty, { 2: '<< /Type /Pages /Count 1 /Kids [3 0 R] >>', 3: page })
      expect(outline(await read(savedAgain(filled, { 3: page })))).toEqual([
        [2, filled.length, ['']],
        [1, empty.length, 'damaged']
      ])
    })
  })

  describe('limits', () => {
    // The process is stopped after 60 seconds, and what it had read is lost with it.
    it('stops after 40 seconds unless told otherwise', async () => {
      const clock = vi.spyOn(Date, 'now')
      try {
        clock.mockReturnValueOnce(0).mockReturnValue(39_999)
        expect(await read(third)).toMatchObject({ versions: [{}, {}], stopped: null })
        clock.mockReturnValueOnce(0).mockReturnValue(40_000)
        expect(await read(third)).toMatchObject({ versions: [], stopped: 'time' })
      } finally {
        clock.mockRestore()
      }
    })

    it('says so when it stops between the two sections of one save', async () => {
      const web = savedAgain(webOptimisedPdf(textPage('Amount 100')), says('Amount 900'))
      expect(await read(web, { maxSaves: 2 })).toEqual({ ...NONE, record: 'limit' })
    })

    it(
      'counts thousands of versions and reads the latest twenty',
      { timeout: 30_000 },
      async () => {
        const parts = [first]
        let length = first.length
        let previous = first.indexOf('xref\n0')
        for (let n = 0; n < 3_000; n += 1) {
          const at = length
          const part = Buffer.from(
            `xref\n${FIRST_CONTENT} 0\n9 1\n0000000009 00000 n \ntrailer\n` +
              `<< /Size 10 /Root 1 0 R /Prev ${previous} >>\nstartxref\n${at}\n%%EOF\n`
          )
          parts.push(part)
          length += part.length
          previous = at
        }
        const pdf = Buffer.concat(parts)
        const result = await read(pdf)
        expect(result).toMatchObject({ found: 3_000, stopped: 'count', record: 'whole' })
        expect(result.versions.map(({ number }) => number)).toEqual(
          Array.from({ length: 20 }, (_, index) => 3_000 - index)
        )
        expect(await read(pdf, { maxSaves: 100, maxVersions: 1 })).toMatchObject({
          found: 99,
          versions: [{ number: 99 }],
          record: 'limit'
        })
      }
    )

    it('says so only when a version is left out', async () => {
      expect(await read(third, { maxVersions: 2 })).toMatchObject({ found: 2, stopped: null })
      expect(await read(third, { maxSaves: 3 })).toMatchObject({ found: 2, record: 'whole' })
      expect(await read(third, { maxVersions: 1 })).toMatchObject({
        found: 2,
        versions: [{ number: 2 }],
        stopped: 'count'
      })
    })

    it('stops when the text of the versions together is over the limit', async () => {
      const cut = await read(third, { maxText: 6 })
      expect(cut).toMatchObject({ found: 2, stopped: 'text' })
      expect(cut.versions).toMatchObject([
        { number: 2, text: { pages: ['Amount'], lastPageCut: true } }
      ])
      expect(outline(await read(third, { maxText: 20 }))).toHaveLength(2)
    })

    it('stops when the time is up, and gives what it had read', async () => {
      const pages = [textPage('one'), textPage('two')]
      const pdf = savedAgain(savedAgain(makePdf({ pages }), says('three')), says('four'))
      expect(await read(pdf, { maxMilliseconds: 0 })).toMatchObject({
        found: 2,
        versions: [],
        stopped: 'time'
      })
    })

    it('stops within a version when the time is up, and gives the pages it had read', async () => {
      const long = makePdf({ pages: Array.from({ length: 30 }, (_, n) => textPage(`page ${n}`)) })
      const pdf = savedAgain(savedAgain(long, says('three')), says('four'))
      // A clock that moves on by one each time it is read, which is before each page but the first.
      let time = 0
      const clock = vi.spyOn(Date, 'now').mockImplementation(() => (time += 1))
      try {
        const result = await read(pdf, { maxMilliseconds: 10 })
        expect(result).toMatchObject({ found: 2, versions: [{ number: 2 }], stopped: 'time' })
        const { text } = result.versions[0]
        if (text.status !== 'read') throw new Error(`expected a text, got ${text.status}`)
        expect(text).toMatchObject({ pageCount: 30, lastPageCut: false })
        expect(text.pages[0]).toBe('three')
        expect(text.pages.length).toBeLessThan(11)
      } finally {
        clock.mockRestore()
      }
    })
  })
})
