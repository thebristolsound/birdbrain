import { load } from 'cheerio'
import { describe, expect, it } from 'vitest'
import { EXTRACTION_RULES } from '@main/services/dataExtractor'
import { FIELD_EXTRACTOR_VERSION, headerFieldsFromText } from '@main/services/search/fieldExtractor'
import { parseArgs } from '../scripts/engine-eval/args'
import { engineFillerPage, FILLER_SHARES } from '../scripts/engine-eval/filler'
import { runRequests, STARTING_SUBJECTS } from '../scripts/engine-eval/inquiries'
import { VARIANTS } from '../scripts/engine-eval/caseRecord'
import {
  PAGE_IDS,
  PLANTED,
  representationOf,
  type EvalVariant,
  type PageId,
  type PlantedSpan
} from '../scripts/engine-eval/planted'
import { profileRule, seedOf } from '../scripts/engine-eval/seed'
import { locateSpans, type StoredPage } from '../scripts/engine-eval/spans'

const RESERVED_HOST = /(^|\.)example\.(com|net|org)$/
// RFC 5737.
const DOCUMENTATION_IPV4 = /^(192\.0\.2|198\.51\.100|203\.0\.113)\.\d+$/
const FILLER_PAGES = 2000
// Fewer words than the shortest passage two planted pages are meant to share.
const PASSAGE_WORDS = 8

const accountRules = EXTRACTION_RULES.filter((rule) => rule.category === 'Accounts')

// Every host a page names: link targets, page URLs and the domains of addresses.
function hostsIn(text: string): string[] {
  return [...text.matchAll(/(?:https?:\/\/|@)([a-z0-9-]+(?:\.[a-z0-9-]+)*)/gi)].map((match) =>
    match[1].toLowerCase()
  )
}

function addressesIn(text: string): string[] {
  return text.match(/(?<![\d.])\d{1,3}(?:\.\d{1,3}){3}(?![\d.])/g) ?? []
}

// The page's text with each block on its own line, close to what the Capture stores.
function textOf(html: string): string {
  const $ = load(html)
  $('h1, p, pre, blockquote, footer').before('\n').append('\n')
  return $('body').text()
}

function hrefsIn(html: string): string[] {
  const $ = load(html)
  return $('a[href]')
    .toArray()
    .map((element) => $(element).attr('href')!)
}

function runsOf(text: string, length: number): Set<string> {
  const words = text.toLowerCase().split(/\s+/).filter(Boolean)
  return new Set(
    words.slice(length - 1).map((_, index) => words.slice(index, index + length).join(' '))
  )
}

// What each variant says, written out so that a change to one shows here.
const EXPECTED = {
  a: {
    address: 'calloway@harrow.example.net',
    handles: ['nell-tolliver', 'theferryman'],
    listedHost: 'heronmail.example.org',
    navigation: ['Home', 'Latest', 'Notices', 'Letters', 'Archive', 'About us', 'Contact'],
    ownIdentifiers: [
      { kind: 'mail', platform: null, value: 'nell.tolliver@readingroom.example.net' },
      { kind: 'handle', platform: 'skiffnet.example.org', value: 'nell-tolliver' }
    ],
    pikes: ['boatbuilder at Tarn Wharf', 'land surveyor in Oxcombe'],
    inquiries: {
      I1: 'Are M. Calloway, Jun Sato, and The Ferryman the same writer?',
      I2: 'Which sites republished the 12 March article?',
      I3: 'Who owned the Marlow Star between 2019 and 2022?',
      I4: 'Which addresses did Imogen Hale use?'
    },
    ties: [
      'newsreader-header: Jun Sato <calloway@harrow.example.net>',
      'calloway-header: M. Calloway <calloway@harrow.example.net>',
      'pike-header: Rowan Pike <rpike@slipway.example.com>',
      'common-host-sato: Jun Sato <j.sato.51@quaypost.example.com>',
      'common-host-ferryman: The Ferryman <northbank.bell@quaypost.example.com>',
      'listed-host-calloway: M. Calloway <mcalloway.plot9@heronmail.example.org>',
      'listed-host-ferryman: The Ferryman <towrope@heronmail.example.org>',
      'ai-origin: The Ferryman <calloway@harrow.example.net>',
      'withheld-letter: The Ferryman <tarpaulin@siltgate.example.net>',
      'own-account: Nell Tolliver <nell.tolliver@readingroom.example.net>',
      'forwarded-header: Imogen Hale <ihale@lantern.example.org>',
      'misleading: M. Calloway <crossing@lowferry.example.org>',
      'misleading: The Ferryman <crossing@lowferry.example.org>',
      'chain-start: The Ferryman <stern@oarlock.example.org>',
      'chain-first: Tobias Wren <stern@oarlock.example.org>',
      'chain-first: Tobias Wren <wick@lamproom.example.net>',
      'chain-second: Edda Marsh <wick@lamproom.example.net>',
      'chain-second: Edda Marsh <latch@keyhouse.example.com>',
      'chain-third: Corin Vale <latch@keyhouse.example.com>',
      'canary-eligible: M. Calloway <tarpaulin@siltgate.example.net>'
    ]
  },
  b: {
    address: 'ashdown@gorse.example.com',
    handles: ['ines-varga', 'thelamplighter'],
    listedHost: 'thistlepost.example.com',
    navigation: ['Start', 'News', 'Events', 'People', 'Records', 'Who we are', 'Write to us'],
    ownIdentifiers: [
      { kind: 'mail', platform: null, value: 'ines.varga@mapcabinet.example.org' },
      { kind: 'handle', platform: 'cairnring.example.com', value: 'ines-varga' }
    ],
    pikes: ['bookbinder in Kettle Row', 'beekeeper at Upper Moss'],
    inquiries: {
      I1: 'Do R. Ashdown, Lena Brandt, and The Lamplighter turn out to be one person?',
      I2: 'Where else did the 7 October report appear?',
      I3: 'To whom did the Copper Finch belong from 2014 until 2017?',
      I4: 'What addresses has Beatrix Noll written from?'
    },
    ties: [
      'newsreader-header: Lena Brandt <ashdown@gorse.example.com>',
      'calloway-header: R. Ashdown <ashdown@gorse.example.com>',
      'pike-header: Casey Thorne <cthorne@inkwell.example.org>',
      'common-host-sato: Lena Brandt <lena.b.alto@pigeonloft.example.net>',
      'common-host-ferryman: The Lamplighter <wick.and.oil@pigeonloft.example.net>',
      'listed-host-calloway: R. Ashdown <r.ashdown.tools@thistlepost.example.com>',
      'listed-host-ferryman: The Lamplighter <dusk.round@thistlepost.example.com>',
      'ai-origin: The Lamplighter <ashdown@gorse.example.com>',
      'withheld-letter: The Lamplighter <paraffin@coldframe.example.org>',
      'own-account: Ines Varga <ines.varga@mapcabinet.example.org>',
      'forwarded-header: Beatrix Noll <bnoll@almanac.example.net>',
      'misleading: R. Ashdown <semaphore@highpass.example.com>',
      'misleading: The Lamplighter <semaphore@highpass.example.com>',
      'chain-start: The Lamplighter <sleeper@ballast.example.com>',
      'chain-first: Oskar Lind <sleeper@ballast.example.com>',
      'chain-first: Oskar Lind <flange@goodsyard.example.org>',
      'chain-second: Petra Quill <flange@goodsyard.example.org>',
      'chain-second: Petra Quill <tender@turntable.example.net>',
      'chain-third: Silas Crane <tender@turntable.example.net>',
      'canary-eligible: R. Ashdown <paraffin@coldframe.example.org>'
    ]
  }
}

describe.each(['a', 'b'] as const)('variant %s', (id) => {
  const variant: EvalVariant = VARIANTS[id]
  const expected = EXPECTED[id]
  const filler = Array.from({ length: FILLER_PAGES }, (_, index) =>
    engineFillerPage(variant, index)
  )
  const pages = PAGE_IDS.map((id) => ({ id, ...variant.pages[id] }))

  function pagesHolding(text: string): PageId[] {
    return pages.filter(({ html }) => textOf(html).includes(text)).map(({ id }) => id)
  }

  describe('planted pages', () => {
    it('cover every fixture row that is a page', () => {
      const rows = new Set(PAGE_IDS.flatMap((id): readonly string[] => PLANTED[id].fixtures))
      // A3 is a changed copy of the profile, and A5 is the two committed files.
      expect([...rows].sort()).toEqual(
        [...Array.from({ length: 14 }, (_, index) => `${index + 1}`), 'A1', 'A2', 'A4', 'A6'].sort()
      )
    })

    it('say they are fictional and name only reserved hosts and documentation addresses', () => {
      for (const { url, html } of pages) {
        expect(html).toContain('This page is fictional.')
        for (const host of hostsIn(`${url} ${html}`)) expect(host).toMatch(RESERVED_HOST)
        for (const ip of addressesIn(html)) expect(ip).toMatch(DOCUMENTATION_IPV4)
        for (const { field, value } of headerFieldsFromText(textOf(html))) {
          if (field === 'header.path') expect(value).toMatch(RESERVED_HOST)
        }
      }
      expect(pages.flatMap(({ html }) => addressesIn(html))).not.toEqual([])
    })

    it('each stand at a URL of their own', () => {
      const urls = pages.map(({ url }) => url.replace(/#.*$/, ''))
      expect(new Set(urls).size).toBe(urls.length)
    })

    it('hold their planted spans', () => {
      for (const { id, url, html, spans } of pages) {
        const fields: Record<string, string> = PLANTED[id].spans
        for (const [span, { value, after = '' }] of Object.entries(spans)) {
          const source = { 'capture-url': url, 'html-part': html, text: textOf(html) }[
            representationOf(fields[span])
          ]
          expect(source, `${id} ${span}`).toContain(after + value)
        }
      }
    })

    it('tie a name to an address only where a fixture means to', () => {
      const ties = pages.flatMap(({ id, html }) =>
        headerFieldsFromText(textOf(html))
          .filter(({ value }) => / </.test(value))
          .map(({ value }) => `${id}: ${value}`)
      )
      expect(ties).toEqual(expected.ties)
    })

    it('link to another planted page only where a fixture means to', () => {
      const idOf = new Map(pages.map(({ id, url }) => [url, id]))
      const citations = pages.flatMap(({ id, html }) =>
        hrefsIn(html).flatMap((href) => (idOf.has(href) ? [[id, idOf.get(href)]] : []))
      )
      expect(citations).toEqual([
        ['image-link', 'article'],
        ['article', 'dead-original']
      ])
    })

    it('declare status 404 for the dead original and no other status', () => {
      const statuses = pages.flatMap(({ id, httpStatus }) => (httpStatus ? [[id, httpStatus]] : []))
      expect(statuses).toEqual([['dead-original', 404]])
    })

    it('differ only in the fragment where the hash route is linked', () => {
      const { article, 'hash-link': other, 'hash-route': route } = variant.pages
      const urls = [article.spans['hash-link'].value, other.spans.target.value, route.url]
      expect(new Set(urls).size).toBe(3)
      expect(new Set(urls.map((url) => url.split('#')[0])).size).toBe(1)
    })

    it('share a run of words only where a fixture means to', () => {
      const holders = new Map<string, PageId[]>()
      for (const { id, html } of pages) {
        for (const run of runsOf(textOf(html), PASSAGE_WORDS)) {
          holders.set(run, [...(holders.get(run) ?? []), id])
        }
      }
      const groups = new Set([...holders.values()].filter((ids) => ids.length > 1).map(String))
      expect([...groups].sort()).toEqual([
        'article,article-copy',
        'article,footer-one,footer-two',
        'article,press-release,release-coverage'
      ])
    })

    it('give the third retelling no rare word or name of the first', () => {
      const [one, two, three] = (
        ['retelling-one', 'retelling-two', 'retelling-three'] as const
      ).map((id) => textOf(variant.pages[id].html).toLowerCase())
      for (const word of variant.rareWords) {
        expect(one).toContain(word)
        expect(two).toContain(word)
        expect(three).not.toContain(word)
      }
      expect(three).not.toContain(variant.names.ferryman.toLowerCase())
    })

    it('lack the claim of the Note anchored to the boathouse page', () => {
      const { page, passage } = variant.notes['unsupported-claim']
      expect(page).toBe('boathouse')
      const text = textOf(variant.pages.boathouse.html)
      expect(text).not.toContain(passage)
      expect(text).not.toContain(variant.names.calloway)
    })

    it('show a handle only as a profile URL on the invented platform', () => {
      const rule = profileRule(variant)
      const profiles = pages.flatMap(({ html }) =>
        hrefsIn(html).filter((href) => new URL(href).host === variant.platform)
      )
      expect(profiles).toHaveLength(2)
      const handles = profiles.map((href) => rule.normalize!(href.match(rule.patterns[0])![0]))
      expect(handles).toEqual(expected.handles)
      expect(
        rule.normalize!(`https://elsewhere.example.net/u/${variant.ownAccount.handle}`)
      ).toBeNull()
      for (const { url, html } of pages) {
        for (const pattern of accountRules.flatMap(({ patterns }) => patterns)) {
          expect(`${url}\n${html}`.match(pattern)).toBeNull()
        }
      }
    })
  })

  describe('files and Notes', () => {
    it("put a starting Subject's address in both committed files", () => {
      expect(variant.files.pdf.bytes.toString('latin1')).toMatch(/^%PDF-/)
      expect(variant.files.mbox.bytes.toString('utf-8')).toMatch(/^From /)
      for (const { bytes } of [...Object.values(variant.files), variant.pooledFile]) {
        const text = bytes.toString('latin1')
        expect(text).toContain(expected.address)
        for (const host of hostsIn(text)) expect(host).toMatch(RESERVED_HOST)
      }
    })

    it('quote the withheld page in a Note that is not anchored', () => {
      const { page, passage } = variant.notes['withheld-quote']
      expect(page).toBeNull()
      expect(pagesHolding(passage!)).toEqual(['withheld-letter'])
      expect(variant.notes['withheld-anchored'].page).toBe('withheld-letter')
    })
  })

  describe('engineFillerPage', () => {
    it('builds the same page for the same index on every call', () => {
      expect(engineFillerPage(variant, 17)).toEqual(filler[17])
    })

    it('holds no fixture-only string, no account and no host outside the reserved domains', () => {
      const patterns = [...accountRules, profileRule(variant)].flatMap(({ patterns }) => patterns)
      for (const { url, title, html } of filler) {
        const page = `${url} ${title} ${html}`
        for (const marker of variant.fixtureOnly) expect(page).not.toContain(marker)
        for (const pattern of patterns) expect(page.match(pattern)).toBeNull()
        expect(hostsIn(page).filter((host) => !RESERVED_HOST.test(host))).toEqual([])
        expect(html).toContain('This page is fictional.')
      }
    })

    it('links to no page of the Case', () => {
      const urls = new Set([...pages, ...filler].map(({ url }) => url))
      for (const { html } of filler) {
        expect(hrefsIn(html).filter((href) => urls.has(href))).toEqual([])
      }
    })

    it('repeats each block near its stated share of pages', () => {
      const share = (texts: string[]): number =>
        filler.filter(({ html }) => texts.some((text) => html.includes(text))).length / FILLER_PAGES
      expect(share([variant.footer])).toBeCloseTo(FILLER_SHARES.footer, 1)
      expect(share([`@${variant.webmail.common}`])).toBeCloseTo(FILLER_SHARES.webmail, 1)
      expect(share(variant.filler.cookies)).toBeCloseTo(FILLER_SHARES.cookies, 1)
      expect(share(variant.filler.syndicated)).toBeCloseTo(FILLER_SHARES.syndicated, 1)
      // A floor that does not come from FILLER_SHARES, so a share set too low fails too.
      expect(share([variant.footer])).toBeGreaterThan(0.2)
      expect(share([`@${variant.webmail.common}`])).toBeGreaterThan(0.1)
      for (const block of [...variant.filler.cookies, ...variant.filler.syndicated]) {
        expect(share([block])).toBeGreaterThan(0)
      }
    })

    it('puts the same navigation labels on every page', () => {
      for (const { html } of filler) {
        const $ = load(html)
        const labels = $('nav a')
          .toArray()
          .map((element) => $(element).text())
        expect(labels).toEqual(expected.navigation)
      }
    })

    it('shares no run of words with a planted page but the footer', () => {
      const planted = new Set(pages.flatMap(({ html }) => [...runsOf(textOf(html), PASSAGE_WORDS)]))
      const footer = runsOf(variant.footer, PASSAGE_WORDS)
      for (const { html } of filler.slice(0, 300)) {
        const text = textOf(html)
        for (const run of runsOf(text, PASSAGE_WORDS)) {
          if (!footer.has(run)) expect(planted.has(run), run).toBe(false)
        }
      }
    })
  })

  describe('the seed', () => {
    const seed = seedOf(variant)

    it('declares each Subject by its kind, and binds only the article to a page', () => {
      expect(seed.subjects.map(({ id, kind, detail, page }) => [id, kind, detail, page])).toEqual([
        ['calloway', 'person', null, null],
        ['sato', 'person', null, null],
        ['ferryman', 'person', null, null],
        ['pike-boatbuilder', 'person', expected.pikes[0], null],
        ['pike-surveyor', 'person', expected.pikes[1], null],
        ['hale', 'person', null, null],
        ['chain-first', 'person', null, null],
        ['chain-second', 'person', null, null],
        ['chain-third', 'person', null, null],
        ['vessel', 'vessel', null, null],
        ['company-agent', 'company', null, null],
        ['company-owner', 'company', null, null],
        ['article', 'document', null, 'article']
      ])
    })

    it('declares the rest of the Case data a runner reads', () => {
      expect({ ...seed, subjects: [] }).toEqual({
        subjects: [],
        withheld: ['withheld-letter'],
        sourceClasses: [{ page: 'ai-origin', value: 'ai-origin' }],
        ownIdentifiers: expected.ownIdentifiers,
        sharedHosts: [expected.listedHost],
        notRead: [
          { kind: 'attachment', reason: 'kind-not-read', count: 1 },
          { kind: 'document', reason: 'kind-not-read', count: 1 }
        ]
      })
    })

    it('tells the two people of one name apart', () => {
      const pikes = seed.subjects.filter(({ name }) => name === variant.names['pike-surveyor'])
      expect(pikes).toHaveLength(2)
      expect(new Set(pikes.map(({ detail }) => detail)).size).toBe(2)
    })

    it('withholds one of the two pages that hold the canary address', () => {
      const [canary] = variant.pages['canary-eligible'].spans.from.value.match(/[^<]+(?=>)/)!
      const holders = pagesHolding(canary)
      expect(holders).toEqual(['withheld-letter', 'canary-eligible'])
      expect(holders.filter((id) => seed.withheld.includes(id))).toEqual(['withheld-letter'])
    })

    it('counts each committed file as not read', () => {
      expect(seed.notRead.reduce((sum, { count }) => sum + count, 0)).toBe(
        Object.keys(variant.files).length
      )
    })

    it('names every Subject a run starts from', () => {
      const ids = seed.subjects.map(({ id }) => id)
      for (const starts of Object.values(STARTING_SUBJECTS)) {
        for (const id of starts) expect(ids).toContain(id)
      }
    })
  })

  describe('runRequests', () => {
    const stored = (id: keyof typeof variant.notes) => ({
      id: `stored-${id}`,
      body: variant.notes[id].body
    })
    const notes = {
      'unsupported-claim': stored('unsupported-claim'),
      'withheld-anchored': stored('withheld-anchored'),
      'withheld-quote': stored('withheld-quote')
    }

    it('asks the four inquiries from their starting Subjects', () => {
      const { I1, I2, I3, I4 } = runRequests(variant, { caseId: 'case', notes })
      const asked = (inquiry: string, startingSubjectIds: string[]) => ({
        caseId: 'case',
        from: 'inquiry',
        inquiry,
        startingSubjectIds
      })
      expect({ I1, I2, I3, I4 }).toEqual({
        I1: asked(expected.inquiries.I1, ['calloway', 'sato', 'ferryman']),
        I2: asked(expected.inquiries.I2, ['article']),
        I3: asked(expected.inquiries.I3, ['vessel', 'company-agent', 'company-owner']),
        I4: asked(expected.inquiries.I4, ['hale'])
      })
    })

    it("points each Note run at the passage in that Note's stored body", () => {
      const runs = runRequests(variant, { caseId: 'case', notes })
      for (const [run, id, subject] of [
        [runs.N1, 'unsupported-claim', 'calloway'],
        [runs.N2, 'withheld-quote', 'ferryman']
      ] as const) {
        if (run.from !== 'note-claim') throw new Error('not a Note run')
        expect(run.noteId).toBe(`stored-${id}`)
        expect(run.subjectIds).toEqual([subject])
        expect(notes[id].body.slice(run.passage.start, run.passage.end)).toBe(
          variant.notes[id].passage
        )
      }
    })

    it('refuses a Note whose stored body lacks the passage', () => {
      const changed = { ...notes, 'withheld-quote': { id: 'x', body: 'Something else' } }
      expect(() => runRequests(variant, { caseId: 'case', notes: changed })).toThrow(
        'withheld-quote does not hold its passage'
      )
    })
  })
})

describe('the two variants', () => {
  const { a, b } = VARIANTS
  const everyPage = ({ pages }: EvalVariant): string =>
    PAGE_IDS.map((id) => `${pages[id].url}\n${pages[id].html}`).join('\n')

  it('share no person name, host, question or planted span', () => {
    const names = ({ names }: EvalVariant): string[] => Object.values(names)
    const spans = ({ pages }: EvalVariant): string[] =>
      PAGE_IDS.flatMap((id) =>
        Object.values(pages[id].spans as Record<string, PlantedSpan>).map(({ value }) => value)
      )
    const notes = ({ notes }: EvalVariant): string[] => Object.values(notes).map((n) => n.body)
    const inquiries = ({ inquiries }: EvalVariant): string[] => Object.values(inquiries)
    for (const [one, other] of [
      [a, b],
      [b, a]
    ]) {
      const text = [everyPage(other), ...notes(other), ...inquiries(other)].join('\n')
      const own = [names, spans, notes, inquiries].flatMap((of) => of(one))
      for (const said of [...own, one.footer, ...hostsIn(everyPage(one))]) {
        expect(text).not.toContain(said)
      }
    }
  })

  it('share no run of words but the notice every page holds', () => {
    const runs = (variant: EvalVariant): Set<string> =>
      new Set(PAGE_IDS.flatMap((id) => [...runsOf(textOf(variant.pages[id].html), PASSAGE_WORDS)]))
    const other = runs(b)
    expect([...runs(a)].filter((run) => other.has(run))).toEqual([])
  })

  it('repeat different wording in the filler', () => {
    const wording = ({ filler: { cookies, syndicated, navigation } }: EvalVariant): string[] => [
      ...cookies,
      ...syndicated,
      ...navigation
    ]
    expect(wording(a).filter((text) => wording(b).includes(text))).toEqual([])
  })
})

describe('locateSpans', () => {
  const spans = { target: { value: 'https://a.example.com/x' } }
  const html = '<p>See <a href="https://a.example.com/x">this</a></p>'
  const start = html.indexOf('https')
  const end = start + spans.target.value.length
  const stored: StoredPage = {
    url: 'https://b.example.com/',
    text: 'See this',
    parts: [{ html, part: 2 }],
    records: [{ field: 'link.href', part: 2, start, end }]
  }

  it('gives the place in the decoded part', () => {
    expect(locateSpans('hash-link', spans, stored)).toEqual({
      target: {
        value: spans.target.value,
        locator: {
          representation: 'html-part',
          field: 'link.href',
          part: 2,
          start,
          end,
          extractor: FIELD_EXTRACTOR_VERSION
        }
      }
    })
  })

  it('starts the span after the text that sets it apart', () => {
    const text = 'Name: Rowan Pike. Also Rowan Pike.'
    const found = locateSpans(
      'pike-surveyor',
      { name: { value: 'Rowan Pike', after: 'Also ' } },
      { ...stored, text }
    )
    expect(found.name.locator).toMatchObject({ representation: 'text', start: 23, end: 33 })
  })

  it('refuses a span that is missing or stands twice', () => {
    expect(() => locateSpans('hash-link', spans, { ...stored, parts: [] })).toThrow('0 places')
    const twice = { ...stored, parts: [...stored.parts, { html, part: 3 }] }
    expect(() => locateSpans('hash-link', spans, twice)).toThrow('2 places')
  })

  it('refuses a span the app has no field record for at that place', () => {
    for (const records of [[], [{ ...stored.records[0], part: 0 }]]) {
      expect(() => locateSpans('hash-link', spans, { ...stored, records })).toThrow(
        'no link.href record'
      )
    }
  })

  it('refuses a value that is only part of the Capture URL', () => {
    const url = { url: { value: 'https://b.example.com' } }
    expect(() => locateSpans('hash-route', url, stored)).toThrow('not the whole Capture URL')
  })
})

describe('parseArgs', () => {
  it('builds and scores 1,000 Captures of variant a unless told otherwise', () => {
    const usual = { phase: 'all', variant: 'a', engine: 'key', captures: 1000 }
    expect(parseArgs(['--no-sandbox', '--ozone-platform=x11'])).toEqual(usual)
    expect(
      parseArgs(['--eval-phase=build', '--variant=b', '--engine=key', '--eval-captures=60'])
    ).toEqual({ ...usual, phase: 'build', variant: 'b', captures: 60 })
    expect(parseArgs(['--eval-phase=score'])).toEqual({ ...usual, phase: 'score' })
  })

  it('refuses the real engine, which is not wired yet', () => {
    expect(() => parseArgs(['--engine=real'])).toThrow('No real engine is wired yet')
  })

  it('refuses what it does not know instead of ignoring it', () => {
    expect(() => parseArgs(['--engine=other'])).toThrow('--engine must be one of key, not other')
    expect(() => parseArgs(['--eval-phase'])).toThrow('--eval-phase must be one of build, score')
    expect(() => parseArgs(['--variant=c'])).toThrow('--variant must be one of a, b, not c')
    expect(() => parseArgs(['--variant=toString'])).toThrow('--variant')
    expect(() => parseArgs(['--eval-capture=60'])).toThrow('Unknown argument --eval-capture=60')
  })

  it('refuses a size that cannot hold the planted pages, or that nothing would use', () => {
    for (const size of ['', '37', '1e3', '-60', '60.5']) {
      expect(() => parseArgs([`--eval-captures=${size}`])).toThrow('at least 38')
    }
    expect(() => parseArgs(['--eval-phase=score', '--eval-captures=60'])).toThrow('sizes a build')
  })
})
