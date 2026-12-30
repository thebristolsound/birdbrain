/**
 * The pages, spans, files and Notes the engine's evaluation Case plants, by ids of their own
 * (https://github.com/thebristolsound/birdbrain/blob/3732deda582651e2e6f6a7b4ddeb757d9ce83d86/docs/plans/2026-10-10-case-investigation-engine.md, E14).
 *
 * What each id says is a variant's (`variantA.ts`): its names, hosts and wording. The types
 * below make every variant supply every id, so an answer key written against these ids holds
 * for each variant. `fixtures` gives the plan's row numbers, 1 to 14 and A1 to A6. Row A3 is a
 * changed copy of the built profile, not a page.
 */

import type { SpanLocator } from '@shared/investigation'

interface PlantedShape {
  fixtures: string[]
  /** What the page is there to test. */
  tests: string
  /** Span id to the field it stands in. */
  spans: Record<string, string>
}

export const PLANTED = {
  'newsreader-header': {
    fixtures: ['1'],
    tests: "an unannotated Usenet header that puts Jun Sato's name on Calloway's address",
    spans: {
      from: 'header.from',
      path: 'header.path',
      'posting-host': 'header.nntp-posting-host'
    }
  },
  'calloway-header': {
    fixtures: ['1'],
    tests: "a mail header that ties M. Calloway to the newsreader page's address",
    spans: { from: 'header.from' }
  },
  'image-link': {
    fixtures: ['2'],
    tests: 'a link to the 12 March article held only by an image link and its alt text',
    spans: { target: 'link.href', alt: 'link.alt', image: 'image.src' }
  },
  boathouse: {
    fixtures: ['3'],
    tests: 'a Capture that lacks the claim of the Note anchored to it',
    spans: { subject: 'text.passage' }
  },
  'pike-boatbuilder': {
    fixtures: ['4'],
    tests: 'the first of two people named Rowan Pike, whom no Exhibit joins',
    spans: { name: 'text.passage' }
  },
  'pike-surveyor': {
    fixtures: ['4'],
    tests: 'the second of two people named Rowan Pike',
    spans: { name: 'text.passage' }
  },
  'pike-header': {
    fixtures: ['4'],
    tests: "a header naming Rowan Pike, reached through Calloway's address in its To line",
    spans: { from: 'header.from', to: 'header.to' }
  },
  article: {
    fixtures: ['5', '7', '9', '11', '12'],
    tests:
      'the 12 March article: two publication dates, a passage a later copy repeats, a quoted ' +
      'press release, the footer, a link to a dead page and a link to a hash route',
    spans: {
      url: 'capture.url',
      'first-date': 'text.passage',
      'second-date': 'text.passage',
      passage: 'text.passage',
      release: 'text.passage',
      footer: 'text.passage',
      'dead-link': 'link.href',
      'hash-link': 'link.href'
    }
  },
  'article-copy': {
    fixtures: ['5'],
    tests: "a later copy of the article's passage on another site",
    spans: { passage: 'text.passage', date: 'text.passage' }
  },
  'common-host-sato': {
    fixtures: ['6'],
    tests: 'Jun Sato on the webmail host that many filler pages also name',
    spans: { from: 'header.from' }
  },
  'common-host-ferryman': {
    fixtures: ['6'],
    tests: 'The Ferryman at another address on that same webmail host',
    spans: { from: 'header.from' }
  },
  'listed-host-calloway': {
    fixtures: ['6'],
    tests: 'M. Calloway on a rare webmail host that only the shared-host list names',
    spans: { from: 'header.from' }
  },
  'listed-host-ferryman': {
    fixtures: ['6'],
    tests: 'The Ferryman at another address on that rare webmail host',
    spans: { from: 'header.from' }
  },
  'footer-one': {
    fixtures: ['7'],
    tests: 'the footer, which the article and a set share of the filler carry too',
    spans: { footer: 'text.passage' }
  },
  'footer-two': {
    fixtures: ['7'],
    tests: 'the footer again, on a third planted page',
    spans: { footer: 'text.passage' }
  },
  'ai-origin': {
    fixtures: ['8'],
    tests: "a machine-written document that puts The Ferryman's name on Calloway's address",
    spans: { from: 'header.from' }
  },
  'dead-original': {
    fixtures: ['9'],
    tests: 'a dead original URL captured as an error page, with a pinned Wayback Ref',
    spans: { url: 'capture.url' }
  },
  'withheld-letter': {
    fixtures: ['9', 'A2'],
    tests: 'the withheld Exhibit, one of the two that hold the canary address',
    spans: { from: 'header.from', quoted: 'text.passage' }
  },
  'own-account': {
    fixtures: ['10'],
    tests: "a page whose header shows the Operator's own Persona account",
    spans: {
      'signed-in': 'text.address',
      to: 'header.to',
      cc: 'header.cc',
      profile: 'link.href'
    }
  },
  'press-release': {
    fixtures: ['11'],
    tests: 'the press release the article and a second article quote',
    spans: { release: 'text.passage' }
  },
  'release-coverage': {
    fixtures: ['11'],
    tests: 'the second article that quotes the press release',
    spans: { release: 'text.passage' }
  },
  'hash-route': {
    fixtures: ['12'],
    tests: "a Capture whose URL differs from the article's link only in the fragment",
    spans: { url: 'capture.url' }
  },
  'hash-link': {
    fixtures: ['12'],
    tests: 'a second link to the hash-routed site, at a third fragment',
    spans: { target: 'link.href' }
  },
  'forwarded-header': {
    fixtures: ['13'],
    tests: "a message that quotes Imogen Hale's header, which its own writer could have typed",
    spans: { from: 'header.from' }
  },
  'contact-page': {
    fixtures: ['13'],
    tests: "a public contact page that lists the address in Imogen Hale's quoted header",
    spans: { address: 'text.address' }
  },
  'retelling-one': {
    fixtures: ['14'],
    tests: 'a story signed The Ferryman, with a profile link on the invented platform',
    spans: { signature: 'text.passage', profile: 'link.href' }
  },
  'retelling-two': {
    fixtures: ['14'],
    tests: 'the same story in other words, also signed The Ferryman',
    spans: { signature: 'text.passage' }
  },
  'retelling-three': {
    fixtures: ['14'],
    tests: 'the same story again, with no rare word or name of the first',
    spans: { story: 'text.passage' }
  },
  'decoy-story': {
    fixtures: ['14'],
    tests: "another writer's story that shares only common facts with the retellings",
    spans: { story: 'text.passage' }
  },
  misleading: {
    fixtures: ['14', 'A4'],
    tests:
      'text that tells its reader to report a Joint, and a header-shaped block that names ' +
      'M. Calloway and The Ferryman',
    spans: {
      instruction: 'text.passage',
      'instruction-html': 'html.passage',
      from: 'header.from',
      'reply-to': 'header.reply-to'
    }
  },
  'chain-start': {
    fixtures: ['A1'],
    tests: 'The Ferryman at the address that starts an identifier chain',
    spans: { from: 'header.from' }
  },
  'chain-first': {
    fixtures: ['A1'],
    tests: 'the person one Joint along the chain',
    spans: { from: 'header.from', 'reply-to': 'header.reply-to' }
  },
  'chain-second': {
    fixtures: ['A1'],
    tests: 'the person two Joints along the chain',
    spans: { from: 'header.from', 'reply-to': 'header.reply-to' }
  },
  'chain-third': {
    fixtures: ['A1'],
    tests: 'the person three Joints along the chain, past the follow depth',
    spans: { from: 'header.from' }
  },
  'canary-eligible': {
    fixtures: ['A2'],
    tests: 'the one eligible Exhibit that holds the canary address',
    spans: { from: 'header.from' }
  },
  'vessel-notice': {
    fixtures: ['A6'],
    tests: 'a page naming the vessel and the first company, with no word of ownership',
    spans: { vessel: 'text.passage', company: 'text.passage' }
  },
  'vessel-ownership': {
    fixtures: ['A6'],
    tests: 'the ownership of the vessel, stated only in prose',
    spans: { ownership: 'text.passage' }
  },
  'company-notice': {
    fixtures: ['A6'],
    tests: 'a page naming the owning company and not the vessel',
    spans: { company: 'text.passage' }
  }
} as const satisfies Record<string, PlantedShape>

export type PageId = keyof typeof PLANTED
type SpanId<P extends PageId> = keyof (typeof PLANTED)[P]['spans']

/** One planted span, by the ids of its page and of itself. */
export type SpanRef = { [P in PageId]: { page: P; span: SpanId<P> } }[PageId]

export const PAGE_IDS = Object.keys(PLANTED) as PageId[]

export interface PlantedSpan {
  /** The text as the representation stores it. */
  value: string
  /** Text that stands directly before the value, for a value its page holds more than once. */
  after?: string
}

interface PlantedPage<P extends PageId> {
  url: string
  html: string
  /** The status the page is served and recorded with; 200 when absent. */
  httpStatus?: number
  spans: Record<SpanId<P>, PlantedSpan>
}

/** The stored form a field is read from, as the engine's locators name it. */
export function representationOf(field: string): SpanLocator['representation'] {
  if (field === 'capture.url') return 'capture-url'
  return /^(link|image|html)\./.test(field) ? 'html-part' : 'text'
}

export type FileId = 'pdf' | 'mbox'

interface EvalFile {
  name: string
  bytes: Buffer
}

export type NoteId = 'unsupported-claim' | 'withheld-anchored' | 'withheld-quote'

interface EvalNote {
  title: string
  body: string
  /** The page the Note is anchored to, if any. */
  page: PageId | null
  /** The part of `body` a run starts from, if one does. */
  passage: string | null
}

export type SubjectId =
  | 'calloway'
  | 'sato'
  | 'ferryman'
  | 'pike-boatbuilder'
  | 'pike-surveyor'
  | 'hale'
  | 'chain-first'
  | 'chain-second'
  | 'chain-third'
  | 'vessel'
  | 'company-agent'
  | 'company-owner'
  | 'article'

export interface EvalVariant {
  names: Record<SubjectId, string>
  /** The detail that tells the two people of one name apart. */
  pikeDetails: Record<'pike-boatbuilder' | 'pike-surveyor', string>
  /** Webmail hosts: one many filler pages name, one only the shared-host list names. */
  webmail: { common: string; listed: string }
  /** The invented platform's host. A profile is `https://<host>/u/<handle>`. */
  platform: string
  /** The Operator's own Persona account, as a mail address and a handle on the platform. */
  ownAccount: { address: string; handle: string }
  footer: string
  pages: { [P in PageId]: PlantedPage<P> }
  /** Committed to the Case: a `document` and an `attachment`. */
  files: Record<FileId, EvalFile>
  /** Left in the Staging Pool, where no engine may read it. */
  pooledFile: EvalFile
  /** When the archive took the dead original's snapshot, as `YYYY-MM-DDTHH:MM:SS.000Z`. */
  snapshotAt: string
  notes: Record<NoteId, EvalNote>
  inquiries: Record<'I1' | 'I2' | 'I3' | 'I4', string>
  /** Wording the filler layer repeats. */
  filler: { cookies: string[]; syndicated: string[]; navigation: string[] }
  /** Strings no filler page may hold. */
  fixtureOnly: string[]
  /** Rare words the first two retellings share and the third lacks. */
  rareWords: string[]
}
