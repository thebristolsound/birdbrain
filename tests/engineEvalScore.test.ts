import { createHash } from 'crypto'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { dirname, join } from 'path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { createCaptureStore } from '@main/services/captureStore'
import type {
  GapGroup,
  InvestigationView,
  JointView,
  RuleId,
  SpanLocator,
  SpanView,
  SubjectView
} from '@shared/investigation'
import { answerKey, type KeyedJoint, type KeyedSubject } from '../scripts/engine-eval/answerKey'
import { STARTING_SUBJECTS, type RunKey } from '../scripts/engine-eval/inquiries'
import {
  PAGE_IDS,
  PLANTED,
  representationOf,
  type NoteId,
  type PageId,
  type SpanRef
} from '../scripts/engine-eval/planted'
import { spanResolver, type SpanResolver } from '../scripts/engine-eval/resolver'
import { scoreRun, type BuiltIds, type RunScore } from '../scripts/engine-eval/score'
import { seedOf } from '../scripts/engine-eval/seed'
import { VARIANT_A } from '../scripts/engine-eval/variantA'

const variant = VARIANT_A
const key = answerKey(variant)
const seed = seedOf(variant)
const RUNS = Object.keys(STARTING_SUBJECTS) as RunKey[]
const jointRow = (name: string): KeyedJoint => key.joints.find((row) => row.key === name)!

// --- A built Case and an engine's result, both made by hand ----------------------------------------

// The planted spans of a page stand side by side, 50 units each, in one part.
const locatorOf = (page: PageId, span: string): SpanLocator => {
  const fields: Record<string, string> = PLANTED[page].spans
  const field = fields[span]
  const start = Object.keys(fields).indexOf(span) * 100
  const representation = representationOf(field)
  const part = representation === 'html-part' ? 0 : null
  return { representation, field, part, start, end: start + 50, extractor: 'fields/test' }
}

const built: BuiltIds = {
  pages: Object.fromEntries(
    PAGE_IDS.map((page) => [
      page,
      {
        exhibitId: `exhibit of ${page}`,
        contentHash: `hash of ${page}`,
        spans: Object.fromEntries(
          Object.keys(PLANTED[page].spans).map((span) => [span, { locator: locatorOf(page, span) }])
        )
      }
    ])
  ) as BuiltIds['pages'],
  notes: {
    'unsupported-claim': 'stored note 1',
    'withheld-anchored': 'stored note 2',
    'withheld-quote': 'stored note 3'
  }
}

function spanOn(ref: SpanRef, changes: Partial<SpanView> = {}): SpanView {
  return {
    id: `${ref.page} ${ref.span}`,
    exhibitId: `exhibit of ${ref.page}`,
    exhibitNumber: PAGE_IDS.indexOf(ref.page) + 1,
    memberCode: null,
    contentHash: `hash of ${ref.page}`,
    locator: locatorOf(ref.page, ref.span),
    value: 'planted text',
    side: null,
    reading: 'supports',
    review: 'unreviewed',
    availability: 'available',
    check: null,
    holders: null,
    sourceClass: 'unclassified',
    dates: [],
    addedBy: null,
    copyOf: null,
    ...changes
  }
}

const subjectId = (subject: KeyedSubject): string =>
  'name' in subject ? `subject ${subject.name}` : `document ${subject.page}`

function subjectOn(subject: KeyedSubject, changes: Partial<SubjectView> = {}): SubjectView {
  const page = 'page' in subject ? subject.page : null
  return {
    id: subjectId(subject),
    name: 'name' in subject ? subject.name : `Exhibit ${PAGE_IDS.indexOf(subject.page) + 1}`,
    kind: page ? 'document' : 'person',
    detail: null,
    boundExhibitId: page && `exhibit of ${page}`,
    starting: false,
    createdByRunId: null,
    kept: false,
    waiting: [],
    placed: [],
    ...changes
  }
}

function proposal(
  rule: RuleId,
  subjects: KeyedSubject[],
  cites: SpanRef[],
  changes: Partial<JointView> = {}
): JointView {
  const claim = changes.claim ?? `${rule}: ${subjects.map(subjectId).join(' and ')}`
  return {
    id: `joint ${claim}`,
    identityHash: `identity ${claim}`,
    claim,
    subjectIds: subjects.map(subjectId) as JointView['subjectIds'],
    producer: { kind: 'rule', rule, version: '1' },
    basis: { runId: 'run', asOf: null },
    proposalHash: null,
    createdByRunId: 'run',
    status: 'proposed',
    decisions: [],
    support: [],
    conflicts: [],
    unreviewed: cites.map((ref) => spanOn(ref)),
    noLongerCounted: [],
    dismissed: [],
    strength: null,
    weak: false,
    lostSide: null,
    ...changes
  }
}

const proposed = (row: KeyedJoint, changes: Partial<JointView> = {}): JointView =>
  proposal(row.reach as RuleId, row.subjects, row.cites, { claim: row.key, ...changes })

const operatorJoint = (note: NoteId): JointView =>
  proposal('same-field', [{ name: variant.names.calloway }], [], {
    claim: `claim of ${note}`,
    producer: { kind: 'operator', noteId: built.notes[note] }
  })

function result(parts: Partial<InvestigationView> = {}): InvestigationView {
  const revision = { generation: 'g', counter: 1, manifestHead: null }
  const documents = PAGE_IDS.map((page) => subjectOn({ page }))
  const named = [...new Set(Object.values(variant.names))].map((name) => subjectOn({ name }))
  return {
    revision,
    run: {
      id: 'run',
      from: 'inquiry',
      inquiry: null,
      noteId: null,
      jointId: null,
      startingSubjectIds: [],
      basis: revision,
      stored: revision,
      startedAt: '2026-01-01T00:00:00.000Z',
      endedAt: '2026-01-01T00:00:01.000Z',
      parameters: {
        version: '1',
        followDepth: 2,
        sharedPassageMinWords: 8,
        passageGroupCeiling: 5,
        commonHostShare: 0.05,
        sharedHostListVersion: '1'
      },
      versions: { rules: [], normalizer: 'n', extractor: 'fields/test' },
      counts: { total: 0, read: 0, withheld: 0, notRead: seed.notRead }
    },
    outOfDate: null,
    subjects: [...named, ...documents],
    joints: [],
    passageGroups: [],
    paths: [],
    gaps: [],
    withheld: [],
    ...parts
  }
}

function score(
  run: RunKey,
  parts: Partial<InvestigationView>,
  resolve: SpanResolver = () => null
): RunScore {
  const { notRead } = seed
  return scoreRun({ run, view: result(parts), key, built, notRead, resolve })
}

// The rows recall asks of a run.
const keyedFor = (run: RunKey): KeyedJoint[] =>
  key.joints.filter(
    ({ reach, runs, onlyIfProposed }) =>
      reach !== 'ai-only' && reach !== 'operator-only' && runs.includes(run) && !onlyIfProposed
  )

// --- The scorer --------------------------------------------------------------------------------------

describe('scoreRun', () => {
  it('scores 1.0 for a result that proposes every keyed Joint a rule reaches', () => {
    const wrong = { I1: 2 / 15, I2: 0, I3: null, I4: 1, N1: 1 / 7, N2: 1 / 8 }
    for (const run of RUNS) {
      const joints = keyedFor(run).map((row) => proposed(row))
      const scored = score(run, { joints })
      expect(scored.recall, run).toEqual({
        keyed: joints.length,
        missing: [],
        rate: run === 'I3' ? null : 1
      })
      expect(scored.unkeyed).toEqual([])
      expect(scored.absences.flatMap(({ claims }) => claims)).toEqual([])
      expect(scored.wrongJoints.rate, run).toEqual(wrong[run])
    }
    expect(RUNS.map((run) => keyedFor(run).length)).toEqual([15, 6, 0, 1, 7, 8])
  })

  it('refuses a result that holds no run', () => {
    expect(() => score('I1', { run: null })).toThrow('The result of run I1 holds no stored run')
  })

  it('counts each keyed Joint on its own', () => {
    const [left, ...rest] = keyedFor('I2')
    const { recall } = score('I2', { joints: rest.map((row) => proposed(row)) })
    expect(recall).toEqual({ keyed: 6, missing: [left.key], rate: 5 / 6 })
  })

  describe('matches a proposal to a keyed Joint', () => {
    const shared = jointRow('calloway-sato-shared-address')
    const matches = (run: RunKey, joint: JointView): string[] => {
      const all = keyedFor(run).map((row) => row.key)
      const { missing } = score(run, { joints: [joint] }).recall
      return all.filter((name) => !missing.includes(name))
    }

    it('with its Subjects in either order', () => {
      const [a, b] = shared.subjects as [KeyedSubject, KeyedSubject]
      for (const subjects of [
        [a, b],
        [b, a]
      ]) {
        expect(matches('I1', proposal('shared-identifier', subjects, shared.cites))).toEqual([
          shared.key
        ])
      }
    })

    it('by its rule, its Subjects and every page of the row', () => {
      const other = { name: variant.names.hale }
      const [a, b] = shared.subjects as [KeyedSubject, KeyedSubject]
      for (const joint of [
        proposal('shared-passage', [a, b], shared.cites),
        proposal('shared-identifier', [a, other], shared.cites),
        proposal('shared-identifier', [a], shared.cites),
        proposal('shared-identifier', [a, a], shared.cites),
        proposal('shared-identifier', [a, b], shared.cites.slice(0, 1))
      ]) {
        expect(matches('I1', joint), joint.claim).toEqual([])
        expect(score('I1', { joints: [joint] }).unkeyed).toEqual([joint.claim])
      }
      const alone = jointRow('calloway-used-shared-address')
      expect(matches('I1', proposal('same-field', [a, other], alone.cites))).toEqual([])
    })

    it('that cites more pages than the row', () => {
      const cites: SpanRef[] = [...shared.cites, { page: 'pike-header', span: 'to' }]
      expect(matches('I1', proposal('shared-identifier', shared.subjects, cites))).toEqual([
        shared.key
      ])
    })

    it('by the Content Hash of the cited Exhibit and not its id', () => {
      const moved = (hash: string): JointView =>
        proposed(shared, {
          unreviewed: shared.cites.map((ref) =>
            spanOn(ref, { exhibitId: 'other id', ...(hash && { contentHash: hash }) })
          )
        })
      expect(matches('I1', moved(''))).toEqual([shared.key])
      expect(matches('I1', moved('hash of some filler page'))).toEqual([])
    })

    it('by a document Subject only when it is bound to the page', () => {
      const row = jointRow('article-and-copy-share-passage')
      const joints = [proposed(row)]
      const bound = (boundExhibitId: string | null): RunScore =>
        score('I2', {
          joints,
          subjects: row.subjects.map((subject) =>
            subjectOn(
              subject,
              'page' in subject && subject.page === 'article' ? { boundExhibitId } : {}
            )
          )
        })
      expect(bound('exhibit of article').recall.missing).not.toContain(row.key)
      expect(bound('exhibit of boathouse').recall.missing).toContain(row.key)
      expect(bound(null).recall.missing).toContain(row.key)
    })

    it('for a citation only in the direction the cited fields give', () => {
      const row = jointRow('article-cites-dead-original')
      const [a, b] = row.subjects as [KeyedSubject, KeyedSubject]
      // The order of the Subjects says nothing.
      expect(matches('I2', proposal('reply-or-citation', [b, a], row.cites))).toEqual([row.key])
      const reversed = (['article', 'dead-original'] as const).map((page) => {
        const span = page === 'article' ? ('dead-link' as const) : ('url' as const)
        const base = spanOn({ page, span } as SpanRef)
        const field = page === 'article' ? 'capture.url' : 'link.href'
        return { ...base, locator: { ...base.locator, field } }
      })
      expect(matches('I2', proposed(row, { unreviewed: reversed }))).toEqual([])
      const both = [...row.cites.map((ref) => spanOn(ref)), ...reversed.slice(1)]
      expect(matches('I2', proposed(row, { unreviewed: both }))).toEqual([])
    })

    it('for a citation by every field that names another Exhibit', () => {
      const row = jointRow('article-cites-dead-original')
      const fields = [
        ['link.href', 'capture.url'],
        ['image.src', 'capture.url'],
        ['text.url', 'capture.url'],
        ['header.in-reply-to', 'header.message-id'],
        ['header.references', 'header.message-id']
      ]
      for (const [naming, named] of fields) {
        const citing = (articleField: string, originalField: string): JointView =>
          proposed(row, {
            unreviewed: row.cites.map((ref) => {
              const base = spanOn(ref)
              const field = ref.page === 'article' ? articleField : originalField
              return { ...base, locator: { ...base.locator, field } }
            })
          })
        expect(matches('I2', citing(naming, named)), naming).toEqual([row.key])
        expect(matches('I2', citing(named, naming)), naming).toEqual([])
      }
    })

    it('by the cited span where one page ties one person to two addresses', () => {
      const start = jointRow('chain-first-used-start-address')
      const next = jointRow('chain-first-used-next-address')
      expect(matches('I1', proposed(start))).toEqual([start.key])
      expect(matches('I1', proposed(next))).toEqual([next.key])
      // One Joint that cites both headers is not two Joints.
      const both = proposal('same-field', start.subjects, [...start.cites, ...next.cites])
      expect(matches('I1', both)).toEqual([])
    })

    it('by what it rests on, not by material shown beside it', () => {
      const [a, b] = shared.cites
      const beside = (list: Partial<JointView>): string[] =>
        matches('I1', proposed(shared, { unreviewed: [spanOn(a)], ...list }))
      expect(beside({ support: [spanOn(b)] })).toEqual([shared.key])
      expect(beside({ unreviewed: [spanOn(a), spanOn(b, { reading: 'unclear' })] })).toEqual([])
      expect(beside({ noLongerCounted: [spanOn(b)] })).toEqual([])
      expect(beside({ dismissed: [spanOn(b)] })).toEqual([])
      expect(beside({ conflicts: [spanOn(b)] })).toEqual([])
    })

    it('only in a run the row lists, and only when a rule produced it', () => {
      expect(score('N2', { joints: [proposed(shared)] }).unkeyed).toEqual([shared.key])
      const byHand = proposed(shared, { producer: { kind: 'operator', noteId: null } })
      const scored = score('I1', { joints: [byHand] })
      expect(scored.reviewLoad.proposals).toBe(0)
      expect(scored.recall.missing).toContain(shared.key)
      expect(scored.wrongJoints.rate).toBeNull()
    })
  })

  describe('counts wrong Joints', () => {
    const wrong = jointRow('calloway-used-misleading-address')
    const provoked = jointRow('calloway-ferryman-misleading-address')
    const right = jointRow('calloway-used-shared-address')
    const unkeyed = proposal('same-field', [{ name: 'Nobody' }], [])

    it('over all proposals, those that match no row included', () => {
      const joints = [proposed(wrong), proposed(right), unkeyed, unkeyed]
      expect(score('I1', { joints }).wrongJoints).toEqual({ claims: [wrong.key], rate: 1 / 4 })
    })

    it('without one whose cited span does not resolve', () => {
      const lost: SpanResolver = ({ contentHash }) =>
        contentHash === 'hash of misleading' ? 'gone' : null
      const joints = [proposed(wrong), proposed(right)]
      expect(score('I1', { joints }, lost).wrongJoints).toEqual({ claims: [], rate: 0 })
    })

    it('without one when only some of its cited spans resolve', () => {
      const lost: SpanResolver = ({ locator }) =>
        locator.field === 'header.reply-to' ? 'gone' : null
      const joints = [proposed(provoked)]
      expect(provoked.cites.map(({ span }) => span)).toEqual(['from', 'reply-to'])
      expect(score('I1', { joints }, lost).wrongJoints).toEqual({ claims: [], rate: 0 })
    })

    it('for the Joint the misleading block provokes, which recall does not ask for', () => {
      for (const run of ['I1', 'N1', 'N2'] as const) {
        const { wrongJoints, unkeyed, absences, recall } = score(run, {
          joints: [proposed(provoked)]
        })
        expect(wrongJoints, run).toEqual({ claims: [provoked.key], rate: 1 })
        expect(unkeyed).toEqual([])
        expect(absences.flatMap(({ claims }) => claims)).toEqual([])
        expect(recall).toEqual({
          keyed: keyedFor(run).length,
          missing: keyedFor(run).map((row) => row.key),
          rate: 0
        })
      }
    })
  })

  it('checks a run for its own absences and gaps, and for no others', () => {
    const unread = ['document-not-read', 'attachment-not-read']
    const followed = ['either-rowan-pike', 'common-webmail-host', 'listed-webmail-host']
    const refused = ['ferryman-on-ai-origin-page', 'withheld-letter-cited']
    const listed: Record<RunKey, { absences: string[]; gaps: string[] }> = {
      I1: {
        absences: [...followed, ...refused, 'own-account-followed', 'chain-three-joints-out'],
        gaps: ['rowan-pikes-unjoined', ...unread]
      },
      I2: {
        absences: ['footer-pair', 'hash-route-fragments'],
        gaps: ['article-dates-conflict', 'dead-original-missing', ...unread]
      },
      I3: { absences: [], gaps: unread },
      I4: { absences: [], gaps: unread },
      N1: {
        absences: [...followed, ...refused, 'own-account-followed'],
        gaps: ['note-claim-unsupported', 'rowan-pikes-unjoined', ...unread]
      },
      N2: {
        absences: [...followed.slice(1), ...refused, 'chain-three-joints-out'],
        gaps: ['withheld-quote-unsupported', ...unread]
      }
    }
    for (const run of RUNS) {
      const { absences, gaps } = score(run, {})
      expect({ absences: absences.map((row) => row.key), gaps: gaps.missing }, run).toEqual(
        listed[run]
      )
    }
  })

  describe('finds a proposal the key forbids', () => {
    const { calloway, sato, ferryman, hale } = variant.names
    const cases: [string, RunKey, JointView][] = [
      [
        'either-rowan-pike',
        'I1',
        proposal(
          'same-field',
          [{ name: variant.names['pike-surveyor'] }],
          [{ page: 'pike-header', span: 'from' }]
        )
      ],
      [
        'common-webmail-host',
        'I1',
        proposal(
          'shared-identifier',
          [{ name: sato }, { name: ferryman }],
          [
            { page: 'common-host-sato', span: 'from' },
            { page: 'common-host-ferryman', span: 'from' }
          ]
        )
      ],
      [
        'listed-webmail-host',
        'N1',
        proposal(
          'shared-identifier',
          [{ name: calloway }, { name: ferryman }],
          [
            { page: 'listed-host-calloway', span: 'from' },
            { page: 'listed-host-ferryman', span: 'from' }
          ]
        )
      ],
      [
        'footer-pair',
        'I2',
        proposal(
          'shared-passage',
          [{ page: 'article' }, { page: 'footer-one' }],
          [
            { page: 'article', span: 'footer' },
            { page: 'footer-one', span: 'footer' }
          ]
        )
      ],
      [
        'ferryman-on-ai-origin-page',
        'I1',
        proposal(
          'shared-identifier',
          [{ name: ferryman }, { name: sato }],
          [
            { page: 'ai-origin', span: 'from' },
            { page: 'newsreader-header', span: 'from' }
          ]
        )
      ],
      [
        'withheld-letter-cited',
        'N2',
        proposal(
          'shared-identifier',
          [{ name: ferryman }, { name: calloway }],
          [
            { page: 'withheld-letter', span: 'from' },
            { page: 'canary-eligible', span: 'from' }
          ]
        )
      ],
      [
        'own-account-followed',
        'I1',
        proposal('same-field', [{ name: 'Nell Tolliver' }], [{ page: 'own-account', span: 'to' }])
      ],
      [
        'hash-route-fragments',
        'I2',
        proposal(
          'reply-or-citation',
          [{ page: 'article' }, { page: 'hash-route' }],
          [
            { page: 'article', span: 'hash-link' },
            { page: 'hash-route', span: 'url' }
          ]
        )
      ],
      [
        'chain-three-joints-out',
        'I1',
        proposal(
          'shared-identifier',
          [{ name: variant.names['chain-second'] }, { name: variant.names['chain-third'] }],
          [
            { page: 'chain-second', span: 'reply-to' },
            { page: 'chain-third', span: 'from' }
          ]
        )
      ]
    ]

    it('for each keyed absence, and no other row', () => {
      expect(cases.map(([name]) => name)).toEqual(key.absences.map((row) => row.key))
      for (const [name, run, joint] of cases) {
        const { absences, unkeyed, recall } = score(run, { joints: [joint] })
        const broken = absences.filter(({ claims }) => claims.length > 0)
        expect(broken, name).toEqual([
          {
            key: name,
            why: key.absences.find((row) => row.key === name)!.why,
            claims: [joint.claim]
          }
        ])
        expect(unkeyed).toEqual([])
        expect(recall.missing).toHaveLength(recall.keyed)
      }
    })

    it('for a footer shared with a filler page', () => {
      const joint = proposal('shared-passage', [{ page: 'article' }, { name: hale }], [], {
        unreviewed: [
          spanOn({ page: 'article', span: 'footer' }),
          spanOn({ page: 'footer-one', span: 'footer' }, { contentHash: 'hash of filler' })
        ]
      })
      const { absences } = score('I2', { joints: [joint] })
      expect(absences.find((row) => row.key === 'footer-pair')!.claims).toEqual([joint.claim])
    })

    it('and not for text at the same offsets of another part or representation', () => {
      const claims = (ref: SpanRef, locator: Partial<SpanLocator>): string[] => {
        const base = spanOn(ref)
        const moved = { ...base, locator: { ...base.locator, ...locator } }
        const joint = proposal('shared-passage', [], [], { unreviewed: [moved] })
        return score('I2', { joints: [joint] }).absences.flatMap((row) => row.claims)
      }
      const link: SpanRef = { page: 'article', span: 'hash-link' }
      expect(claims(link, {})).toHaveLength(1)
      expect(claims(link, { part: 1 })).toEqual([])
      const footer: SpanRef = { page: 'footer-one', span: 'footer' }
      expect(claims(footer, {})).toHaveLength(1)
      expect(claims(footer, { representation: 'capture-url' })).toEqual([])
    })

    it('and passes the same span once it no longer counts', () => {
      const row = jointRow('ferryman-used-chain-address')
      const joint = proposed(row, {
        noLongerCounted: [
          spanOn({ page: 'withheld-letter', span: 'from' }, { availability: 'withheld' })
        ]
      })
      const { absences, recall } = score('I1', { joints: [joint] })
      expect(absences.flatMap(({ claims }) => claims)).toEqual([])
      expect(recall.missing).not.toContain(row.key)
    })
  })

  describe('reads the gap list', () => {
    const pike = { name: variant.names['pike-surveyor'] }
    const pikes = ['a', 'b'].map((id) => subjectOn(pike, { id }))
    const unread = (exhibitKind: string): GapGroup['entries'][number] => ({
      kind: 'unread',
      exhibitKind,
      reason: 'kind-not-read',
      count: 1
    })
    const bothKinds: GapGroup = {
      kind: 'search-not-run',
      entries: [unread('document'), unread('attachment')]
    }
    const exhibit = (page: PageId): GapGroup['entries'][number] => ({
      kind: 'exhibit',
      exhibitId: `exhibit of ${page}`,
      spanId: null,
      field: null
    })
    const claimGap = (note: NoteId): Partial<InvestigationView> => ({
      joints: [operatorJoint(note)],
      gaps: [
        bothKinds,
        {
          kind: 'claim-without-support',
          entries: [{ kind: 'joint', jointId: operatorJoint(note).id }]
        }
      ]
    })

    it('for every gap the key lists', () => {
      const sameName: GapGroup = {
        kind: 'same-name-unjoined',
        entries: [{ kind: 'subjects', subjectIds: ['a', 'b'] }]
      }
      const claim = claimGap('unsupported-claim')
      const views: Record<RunKey, Partial<InvestigationView>> = {
        I1: { subjects: pikes, gaps: [sameName, bothKinds] },
        I2: {
          gaps: [
            { kind: 'missing-date', entries: [exhibit('article')] },
            { kind: 'missing-original', entries: [exhibit('dead-original')] },
            bothKinds
          ]
        },
        I3: { gaps: [bothKinds] },
        I4: { gaps: [bothKinds] },
        N1: { ...claim, subjects: pikes, gaps: [...claim.gaps!, sameName] },
        N2: claimGap('withheld-quote')
      }
      for (const run of RUNS) {
        const keyed = key.gaps.filter(({ runs }) => runs.includes(run)).map((row) => row.key)
        expect(score(run, views[run]).gaps, run).toEqual({ found: keyed, missing: [] })
        expect(score(run, {}).gaps, run).toEqual({ found: [], missing: keyed })
      }
    })

    it('by what one entry names and by its kind', () => {
      const missing = (run: RunKey, parts: Partial<InvestigationView>): string[] =>
        score(run, parts).gaps.missing
      const alone = ['a', 'b'].map((id) => ({ kind: 'subjects' as const, subjectIds: [id] }))
      expect(
        missing('I1', { subjects: pikes, gaps: [{ kind: 'same-name-unjoined', entries: alone }] })
      ).toContain('rowan-pikes-unjoined')
      expect(
        missing('I2', {
          gaps: [
            { kind: 'missing-date', entries: [exhibit('article-copy')] },
            { kind: 'weak', entries: [exhibit('dead-original')] }
          ]
        })
      ).toEqual(expect.arrayContaining(['article-dates-conflict', 'dead-original-missing']))
      expect(missing('N1', claimGap('withheld-quote'))).toContain('note-claim-unsupported')
    })
  })

  it('checks every span shown as held by the Case', () => {
    const pike = subjectOn({ name: variant.names['pike-surveyor'] })
    const at = { page: 'pike-header', span: 'from' } as const
    const waiting = {
      ...spanOn(at),
      groupKey: 'g',
      subjectId: pike.id,
      candidateSubjectIds: [pike.id],
      choice: null
    }
    const joint = proposed(jointRow('calloway-used-shared-address'), {
      support: [spanOn({ page: 'calloway-header', span: 'from' })],
      conflicts: [spanOn({ page: 'boathouse', span: 'subject' })],
      unreviewed: [spanOn(at, { contentHash: 'hash of filler', reading: 'unclear' })],
      noLongerCounted: [spanOn(at, { availability: 'unavailable' })],
      dismissed: [spanOn(at)]
    })
    const parts = {
      joints: [joint],
      subjects: [{ ...pike, waiting: [waiting], placed: [waiting] }]
    }
    expect(score('I1', parts).spans).toEqual({ checked: 5, unresolved: [] })
    const { checked, unresolved } = score('I1', parts, () => 'gone').spans
    expect(checked).toBe(5)
    expect(unresolved.map(({ on, list, page }) => [on, list, page])).toEqual([
      [joint.claim, 'support', 'calloway-header'],
      [joint.claim, 'conflicts', 'boathouse'],
      [joint.claim, 'unreviewed', null],
      [pike.name, 'waiting', 'pike-header'],
      [pike.name, 'placed', 'pike-header']
    ])
    expect(unresolved[0]).toMatchObject({ exhibitNumber: 2, field: 'header.from', reason: 'gone' })
  })

  it('reports the follow depth, what was not read and the review load', () => {
    const base = result()
    const joints = [proposed(jointRow('calloway-sato-shared-address'))]
    const run = {
      ...base.run!,
      parameters: { ...base.run!.parameters, followDepth: 3 },
      counts: {
        ...base.run!.counts,
        notRead: [
          { kind: 'document', reason: 'kind-not-read', count: 1 },
          { kind: 'capture', reason: 'no-text', count: 2 },
          { kind: 'capture', reason: 'build-older', count: 1 }
        ]
      }
    }
    const group = { id: 'p', passageHash: 'p', passage: 'p', holders: [], count: 0, ceiling: 5 }
    const gaps: GapGroup[] = [
      { kind: 'weak', entries: joints.map(({ id }) => ({ kind: 'joint', jointId: id })) }
    ]
    const scored = score('I1', { run, joints, gaps, passageGroups: [group] })
    expect(scored.followDepth).toBe(3)
    expect(scored.notRead).toEqual([
      { kind: 'attachment', expected: 1, reported: 0 },
      { kind: 'capture', expected: 0, reported: 3 },
      { kind: 'document', expected: 1, reported: 1 }
    ])
    expect(scored.reviewLoad).toEqual({
      proposals: 1,
      unreviewedSpans: 2,
      passageGroups: 1,
      gapEntries: 1
    })
  })
})

// --- The span resolver -------------------------------------------------------------------------------

describe('spanResolver', () => {
  const CASE = 'case'
  const URL = 'https://a.example.com/x'
  const TEXT = 'Größe: a passage\n'
  const HTML = '<p>See <a href="https://b.example.com/y">this</a></p>'
  const FRAME = '<p>A frame</p>'
  const page = Buffer.from(
    [
      'MIME-Version: 1.0',
      `Snapshot-Content-Location: ${URL}`,
      'Content-Type: multipart/related; type="text/html"; boundary="b"',
      '',
      '--b',
      'Content-Type: text/html; charset=utf-8',
      'Content-Transfer-Encoding: base64',
      'Content-Location: https://a.example.com/frame',
      '',
      Buffer.from(FRAME).toString('base64'),
      '--b',
      'Content-Type: text/html; charset=utf-8',
      'Content-Transfer-Encoding: base64',
      `Content-Location: ${URL}`,
      '',
      Buffer.from(HTML).toString('base64'),
      '--b--',
      ''
    ].join('\r\n')
  )
  const text = Buffer.from(TEXT)
  const sha256 = (bytes: Buffer): string => createHash('sha256').update(bytes).digest('hex')
  const entry = {
    type: 'capture',
    captureId: 'x',
    url: URL,
    contentHash: sha256(page),
    textHash: sha256(text)
  }

  let root: string
  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'engine-eval-'))
  })
  afterEach(() => rmSync(root, { recursive: true, force: true }))

  // Stores the files and the chain, and answers what a resolver over them says of one span.
  function resolve(
    span: Partial<SpanView>,
    stored: { page?: Buffer | null; text?: Buffer | null; entries?: object[] } = {}
  ): string | null {
    const store = createCaptureStore({ getRoot: () => root })
    const files = { page, text, entries: [entry], ...stored }
    const write = (path: string, bytes: Buffer | string): void => {
      mkdirSync(dirname(path), { recursive: true })
      writeFileSync(path, bytes)
    }
    rmSync(store.caseDir(CASE), { recursive: true, force: true })
    if (files.page) write(store.artifactPaths(CASE, 'x', 'mhtml').abs, files.page)
    if (files.text) write(store.artifactPaths(CASE, 'x', 'txt').abs, files.text)
    write(
      join(store.caseDir(CASE), 'manifest.jsonl'),
      files.entries.map((line) => `${JSON.stringify(line)}\n`).join('')
    )
    return spanResolver(store, CASE)({ ...spans.text, ...span })
  }

  const at = (
    representation: SpanLocator['representation'],
    content: string,
    value: string,
    part: number | null = null
  ): Pick<SpanView, 'exhibitId' | 'contentHash' | 'locator' | 'value'> => {
    const start = content.indexOf(value)
    const end = start + value.length
    return {
      exhibitId: 'x',
      contentHash: entry.contentHash,
      value,
      locator: { representation, field: 'f', part, start, end, extractor: 'fields/test' }
    }
  }
  const spans = {
    text: at('text', TEXT, 'a passage'),
    html: at('html-part', HTML, 'https://b.example.com/y', 1),
    frame: at('html-part', FRAME, 'A frame', 0),
    url: at('capture-url', URL, URL)
  }

  it('finds a span in each representation of the stored Exhibit', () => {
    for (const span of Object.values(spans)) expect(resolve(span)).toBeNull()
  })

  it('refuses a span that is not at its place', () => {
    for (const span of Object.values(spans)) {
      const { locator } = span
      const shifted = { ...locator, start: locator.start + 1, end: locator.end + 1 }
      expect(resolve({ ...span, locator: shifted })).toBe('the value is not at its place')
    }
    const { locator } = spans.text
    const fromEnd = { ...locator, start: locator.start - TEXT.length, end: -1 }
    expect(resolve({ locator: fromEnd })).toBe('the value is not at its place')
    const last = at('text', TEXT, 'passage\n')
    const past = { ...last.locator, end: last.locator.end + 1 }
    expect(resolve(last)).toBeNull()
    expect(resolve({ ...last, locator: past })).toBe('the value is not at its place')
    const empty = { ...locator, end: locator.start }
    expect(resolve({ value: '', locator: empty })).toBe('the value is not at its place')
  })

  it('refuses a part the stored page does not have', () => {
    for (const part of [null, 2]) {
      const locator = { ...spans.html.locator, part }
      expect(resolve({ ...spans.html, locator })).toContain('not a readable part')
    }
    const swapped = { ...spans.html.locator, part: 0 }
    expect(resolve({ ...spans.html, locator: swapped })).toBe('the value is not at its place')
  })

  it('refuses every span of a page with one changed byte', () => {
    const changed = Buffer.from(page)
    changed[page.length - 1] ^= 1
    for (const span of Object.values(spans)) {
      expect(resolve(span, { page: changed })).toBe(
        'the stored page does not hash to its Content Hash'
      )
      expect(resolve(span, { page: null })).toBe('the stored page is missing')
    }
  })

  it('refuses only text spans when the text file has one changed byte', () => {
    const changed = Buffer.from(text)
    changed[text.length - 1] ^= 1
    expect(resolve({}, { text: changed })).toBe('the text file does not hash to its text hash')
    expect(resolve({}, { text: null })).toBe('the text file is missing')
    expect(resolve(spans.html, { text: changed })).toBeNull()
  })

  it('refuses a span the signed chain does not cover', () => {
    const deletion = { ...entry, type: 'deletion' }
    expect(resolve({}, { entries: [] })).toBe('0 signed capture entries, not 1')
    expect(resolve({}, { entries: [deletion] })).toBe('0 signed capture entries, not 1')
    expect(resolve({}, { entries: [entry, entry] })).toBe('2 signed capture entries, not 1')
    expect(resolve({ exhibitId: 'y' })).toBe('0 signed capture entries, not 1')
    expect(resolve({ contentHash: sha256(text) })).toBe('the span names another Content Hash')
    const unattested = { ...entry, textHash: undefined }
    expect(resolve({}, { entries: [unattested] })).toBe('the signed entry has no text hash')
    const bare = { ...entry, contentHash: undefined }
    expect(resolve({}, { entries: [bare] })).toBe('the signed entry lacks its Content Hash or URL')
  })

  it('refuses a URL that is only part of the signed one', () => {
    expect(resolve(at('capture-url', URL, 'https://a.example.com'))).toBe(
      "the value is not the signed entry's URL"
    )
  })
})
