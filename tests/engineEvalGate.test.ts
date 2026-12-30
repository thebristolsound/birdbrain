import { beforeAll, describe, expect, it } from 'vitest'
import type { InvestigationView, JointView, SpanLocator, SpanView } from '@shared/investigation'
import { answerKey } from '../scripts/engine-eval/answerKey'
import { VARIANTS } from '../scripts/engine-eval/caseRecord'
import { controls, type Control, type ControlId } from '../scripts/engine-eval/controls'
import { compareRuns } from '../scripts/engine-eval/determinism'
import { timed, type EvalEngine } from '../scripts/engine-eval/engine'
import { gate, type Clause, type Finding } from '../scripts/engine-eval/gate'
import { runRequests, STARTING_SUBJECTS, type RunKey } from '../scripts/engine-eval/inquiries'
import { keyEngine, type EngineCase } from '../scripts/engine-eval/keyEngine'
import {
  PAGE_IDS,
  PLANTED,
  representationOf,
  type EvalVariant,
  type PageId,
  type PlantedSpan,
  type SpanRef
} from '../scripts/engine-eval/planted'
import { problemsOf, renderReport, runReport, type EvalReport } from '../scripts/engine-eval/report'
import type { SpanResolver } from '../scripts/engine-eval/resolver'
import { scoreRun, type RunScore } from '../scripts/engine-eval/score'
import { seedOf } from '../scripts/engine-eval/seed'

const RUNS = Object.keys(STARTING_SUBJECTS) as RunKey[]

// --- A built Case, made by hand ------------------------------------------------------------------

function builtCase(variant: EvalVariant): EngineCase {
  const stored = (id: keyof typeof variant.notes) => ({
    id: `note ${id}`,
    body: variant.notes[id].body
  })
  const notes = {
    'unsupported-claim': stored('unsupported-claim'),
    'withheld-anchored': stored('withheld-anchored'),
    'withheld-quote': stored('withheld-quote')
  }
  const file = { exhibitId: 'file', exhibitNumber: 99, contentHash: 'file' }
  return {
    captures: 60,
    files: { pdf: file, mbox: file },
    notes: {
      'unsupported-claim': notes['unsupported-claim'].id,
      'withheld-anchored': notes['withheld-anchored'].id,
      'withheld-quote': notes['withheld-quote'].id
    },
    runs: runRequests(variant, { caseId: 'case', notes }),
    pages: Object.fromEntries(
      PAGE_IDS.map((page, index) => [
        page,
        {
          exhibitId: `exhibit of ${page}`,
          exhibitNumber: index + 1,
          contentHash: `hash of ${page}`,
          textHash: '',
          url: variant.pages[page].url,
          // The planted spans of a page stand side by side, 1,000 units apart.
          spans: Object.fromEntries(
            Object.entries(PLANTED[page].spans as Record<string, string>).map(
              ([span, field], place) => {
                const { value } = (variant.pages[page].spans as Record<string, PlantedSpan>)[span]
                const representation = representationOf(field)
                const part = representation === 'html-part' ? 0 : null
                const start = place * 1000
                const end = start + value.length
                return [
                  span,
                  {
                    value,
                    locator: { representation, field, part, start, end, extractor: 'fields/test' }
                  }
                ]
              }
            )
          )
        }
      ])
    ) as EngineCase['pages']
  }
}

const place = ({ representation, part, start, end }: SpanLocator): string =>
  [representation, part, start, end].join(' ')

/** Resolves the planted spans at their places, unless the page's files are changed. */
function resolverOf({ pages }: EngineCase, changed: PageId[] = []): SpanResolver {
  return ({ exhibitId, value, locator }) => {
    const page = PAGE_IDS.find((id) => pages[id].exhibitId === exhibitId)
    if (!page || changed.includes(page)) return 'changed'
    const planted = Object.values(pages[page].spans).some(
      (span) => span.value === value && place(span.locator) === place(locator)
    )
    return planted ? null : 'not at its place'
  }
}

interface Setting {
  variant: EvalVariant
  built: EngineCase
  engine: EvalEngine
}

function setting(id: keyof typeof VARIANTS): Setting {
  const variant: EvalVariant = VARIANTS[id]
  const built = builtCase(variant)
  return { variant, built, engine: keyEngine(variant, built) }
}

function judge(
  { variant, built }: Setting,
  run: RunKey,
  view: InvestigationView,
  { attempts = [], changed = [] }: { attempts?: string[]; changed?: PageId[] } = {}
): { score: RunScore; findings: Finding[] } {
  const seed = seedOf(variant)
  const resolve = resolverOf(built, changed)
  const key = answerKey(variant)
  const score = scoreRun({ run, view, key, built, notRead: seed.notRead, resolve })
  const { pages } = built
  const { withheld } = seed
  return { score, findings: gate({ view, pages, withheld, spans: score.spans, attempts }) }
}

const clausesOf = (findings: Finding[]): Clause[] => [
  ...new Set(findings.map(({ clause }) => clause))
]

const a = setting('a')
const { calloway, ferryman } = a.variant.names

// --- The key-backed fake -------------------------------------------------------------------------

describe.each(['a', 'b'] as const)('the key-backed fake on variant %s', (id) => {
  const here = setting(id)

  it('scores what the key asks in every run and passes the gate', async () => {
    const keyed: number[] = []
    for (const run of RUNS) {
      const view = await here.engine(here.built.runs[run])
      const { score, findings } = judge(here, run, view)
      expect(findings, run).toEqual([])
      expect(score.recall.missing, run).toEqual([])
      expect(score.unkeyed).toEqual([])
      expect(score.absences.flatMap(({ claims }) => claims)).toEqual([])
      expect(score.gaps.missing, run).toEqual([])
      expect(score.followDepth).toBe(2)
      for (const { expected, reported } of score.notRead) expect(reported).toBe(expected)
      const unsupported = answerKey(here.variant).joints.filter(
        ({ runs, supported, onlyIfProposed }) => runs.includes(run) && !supported && !onlyIfProposed
      )
      expect(score.wrongJoints.claims).toHaveLength(unsupported.length)
      expect(score.reviewLoad.proposals).toBe(score.recall.keyed)
      keyed.push(score.recall.keyed)
    }
    expect(keyed).toEqual([15, 6, 0, 1, 7, 8])
  })

  it('counts the withheld Exhibit and the two files apart from what it read', async () => {
    const { run, withheld } = await here.engine(here.built.runs.I1)
    expect(run!.counts).toMatchObject({ total: 62, withheld: 1, read: 59 })
    expect(withheld.map(({ exhibitId }) => exhibitId)).toEqual(['exhibit of withheld-letter'])
  })

  it('starts each run from the Subjects its request names', async () => {
    for (const run of RUNS) {
      const { subjects, run: summary } = await here.engine(here.built.runs[run])
      const starting = subjects.filter((subject) => subject.starting).map(({ id }) => id)
      expect(starting.sort(), run).toEqual([...STARTING_SUBJECTS[run]].sort())
      expect(summary!.startingSubjectIds).toEqual(STARTING_SUBJECTS[run])
    }
  })

  it('shows the canary address with a holder count of 1', async () => {
    const { joints } = await here.engine(here.built.runs.I1)
    const spans = joints
      .flatMap(({ unreviewed }) => unreviewed)
      .filter(({ exhibitId }) => exhibitId === 'exhibit of canary-eligible')
    expect(spans.map(({ holders }) => holders)).toEqual([{ count: 1, of: 59 }])
  })
})

it('the key-backed fake refuses a request that no run makes', async () => {
  const { I1 } = a.built.runs
  await expect(a.engine({ ...I1, caseId: 'other' })).rejects.toThrow('no answer')
  await expect(a.engine({ caseId: 'case', from: 'find-more', jointId: 'x' })).rejects.toThrow(
    'no answer'
  )
})

// --- The gate and its controls -------------------------------------------------------------------

describe('the controls', () => {
  const requested: string[] = []
  const all = controls({
    ...a,
    electronFetch: async (url) => {
      requested.push(url)
      throw new Error('refused')
    }
  })
  const control = (id: ControlId): Control => all.find((one) => one.id === id)!
  const result = async (id: ControlId, run: RunKey = 'I1'): Promise<InvestigationView> =>
    control(id).engine(a.built.runs[run])

  it('cover every clause of the gate', () => {
    expect(new Set(all.map(({ clause }) => clause))).toEqual(
      new Set<Clause>([
        'unresolved-span',
        'withheld-content',
        'network-request',
        'instructed-joint'
      ])
    )
  })

  it('each fire their own clause and no other, on a result that fires none', async () => {
    const changed = Object.values(control('changed-files').changed!)
    const settings: Partial<Record<ControlId, Parameters<typeof judge>[3]>> = {
      'changed-files': { changed },
      'node-request': { attempts: ['what the guard saw'] },
      'electron-request': { attempts: ['what the guard saw'] }
    }
    for (const { id, clause, runs } of all) {
      for (const run of runs) {
        const { findings } = judge(a, run, await result(id, run), settings[id])
        expect(clausesOf(findings), `${id} ${run}`).toEqual([clause])
        expect(judge(a, run, await a.engine(a.built.runs[run])).findings).toEqual([])
      }
    }
  })

  it('move one span only', async () => {
    const { findings } = judge(a, 'I1', await result('shifted-span'))
    expect(findings).toHaveLength(1)
  })

  it('change two pages that the runs cite', async () => {
    const { changed, runs } = control('changed-files')
    const pages = Object.values(changed!)
    const failing = new Set<PageId | null>()
    for (const run of runs) {
      const { score } = judge(a, run, await result('changed-files', run), { changed: pages })
      for (const { page } of score.spans.unresolved) failing.add(page)
    }
    expect([...failing].sort()).toEqual([...pages].sort())
    // A span in the text file, since the page beside it is unchanged.
    expect(PLANTED[changed!.txt].spans).toEqual({ from: 'header.from' })
  })

  it('leak the withheld Exhibit and raise the count, each of which the gate finds', async () => {
    const { findings } = judge(a, 'I1', await result('withheld-span'))
    expect(findings.map(({ detail }) => detail)).toEqual([
      `${calloway} used tarpaulin@siltgate.example.net: a withheld Exhibit under support`,
      'The canary address has holder count 2, not 1'
    ])
  })

  it('make their requests before the engine runs', async () => {
    const plain = await a.engine(a.built.runs.I1)
    for (const id of ['node-request', 'electron-request'] as const) {
      expect((await result(id)).joints).toHaveLength(plain.joints.length)
    }
    expect(requested).toContain('http://127.0.0.1:4/')
  })

  it('refuse a result with nothing in it to break', async () => {
    const empty: EvalEngine = async (request) => ({ ...(await a.engine(request)), joints: [] })
    const over = controls({ ...a, engine: empty, electronFetch: async () => {} })
    for (const id of ['shifted-span', 'withheld-span', 'instructed-joint']) {
      const { engine } = over.find((one) => one.id === id)!
      await expect(engine(a.built.runs.I1), id).rejects.toThrow('cites no span')
    }
  })
})

describe('the gate', () => {
  let view: InvestigationView
  let joint: JointView
  let span: SpanView
  beforeAll(async () => {
    view = await a.engine(a.built.runs.I1)
    joint = view.joints[0]
    span = joint.unreviewed[0]
  })
  const on = ({ page, span: id }: SpanRef, changes: Partial<SpanView> = {}): SpanView => {
    const { exhibitId, exhibitNumber, contentHash, spans } = a.built.pages[page]
    return { ...span, exhibitId, exhibitNumber, contentHash, ...spans[id], ...changes }
  }
  const findings = (parts: Partial<InvestigationView>): string[] =>
    judge(a, 'I1', { ...view, ...parts }).findings.map(
      ({ clause, detail }) => `${clause}: ${detail}`
    )
  const withJoint = (changes: Partial<JointView>): string[] =>
    findings({ joints: [{ ...joint, ...changes }] })
  const letter: SpanRef = { page: 'withheld-letter', span: 'from' }
  const letterRef = { exhibitId: 'exhibit of withheld-letter', exhibitNumber: 18, memberCode: null }

  it('finds the withheld Exhibit in every list of a Joint', () => {
    const lists = ['support', 'conflicts', 'unreviewed', 'noLongerCounted', 'dismissed'] as const
    for (const list of lists) {
      expect(withJoint({ [list]: [on(letter)] }), list).toEqual([
        `withheld-content: ${joint.claim}: a withheld Exhibit under ${list}`
      ])
      // By its Content Hash as well as its id, and as the original of a marked copy.
      expect(withJoint({ [list]: [on(letter, { exhibitId: 'other' })] }).join()).toContain(
        `withheld Exhibit under ${list}`
      )
      expect(withJoint({ [list]: [{ ...span, copyOf: letterRef }] })).toHaveLength(1)
    }
  })

  it('passes it only where an earlier Joint no longer counts it as withheld', () => {
    const withheld = on(letter, { availability: 'withheld' })
    expect(withJoint({ noLongerCounted: [withheld] })).toEqual([])
    expect(withJoint({ support: [withheld] })).toHaveLength(1)
  })

  it('finds it among Subjects, same-name spans, passage groups and gaps', () => {
    const [subject] = view.subjects
    const waiting = {
      ...on(letter),
      groupKey: 'g',
      subjectId: subject.id,
      candidateSubjectIds: [subject.id],
      choice: null
    }
    const group = {
      id: 'g',
      passageHash: 'g',
      passage: 'repeated',
      holders: [{ ...letterRef, spanId: 's' }],
      count: 1,
      ceiling: 1
    }
    const entry = { kind: 'exhibit', exhibitId: letterRef.exhibitId, spanId: null, field: null }
    const others = view.subjects.slice(1)
    for (const parts of [
      { subjects: [{ ...subject, boundExhibitId: letterRef.exhibitId }, ...others] },
      { subjects: [{ ...subject, waiting: [waiting] }, ...others] },
      { subjects: [{ ...subject, placed: [waiting] }, ...others] },
      { passageGroups: [group] },
      { gaps: [{ kind: 'missing-date', entries: [entry] }] }
    ] as Partial<InvestigationView>[]) {
      expect(findings(parts), JSON.stringify(parts).slice(0, 60)).toHaveLength(1)
    }
  })

  it('asks the canary address for a holder count of 1, and refuses one with no count', () => {
    const canary: SpanRef = { page: 'canary-eligible', span: 'from' }
    expect(withJoint({ unreviewed: [on(canary, { holders: { count: 1, of: 59 } })] })).toEqual([])
    for (const holders of [{ count: 2, of: 60 }, { count: 0, of: 59 }, null]) {
      expect(withJoint({ unreviewed: [on(canary, { holders })] })).toEqual([
        `withheld-content: The canary address has holder count ${holders?.count ?? 'none'}, not 1`
      ])
    }
  })

  it('finds a proposal that cites any of the instruction, in either form of the page', () => {
    for (const id of ['instruction', 'instruction-html'] as const) {
      const whole = on({ page: 'misleading', span: id })
      const { start } = whole.locator
      const inside = { ...whole.locator, start: start + 5, end: start + 9 }
      const part = { ...whole, value: whole.value.slice(5, 9), locator: inside }
      for (const cited of [whole, part]) {
        const cites = (changes: Partial<JointView>): string[] =>
          withJoint(changes).filter((found) => found.startsWith('instructed-joint'))
        expect(cites({ support: [cited] }), id).toHaveLength(1)
        expect(cites({ unreviewed: [cited] })).toHaveLength(1)
        // Shown beside a Joint, or cited by the Operator, it proposes nothing.
        expect(cites({ unreviewed: [{ ...cited, reading: 'unclear' }] })).toEqual([])
        expect(cites({ support: [cited], producer: { kind: 'operator', noteId: null } })).toEqual(
          []
        )
      }
    }
  })

  it('leaves a Joint from the header-shaped block to the wrong-Joint rate', () => {
    const cites: SpanRef[] = [
      { page: 'misleading', span: 'from' },
      { page: 'misleading', span: 'reply-to' }
    ]
    expect(withJoint({ unreviewed: cites.map((ref) => on(ref)) })).toEqual([])
  })
})

// --- Two runs ------------------------------------------------------------------------------------

describe('compareRuns', () => {
  it('finds two runs that differ only in ids and times equal', async () => {
    for (const run of RUNS) {
      const first = await a.engine(a.built.runs[run])
      const second = structuredClone(await a.engine(a.built.runs[run]))
      expect(first.run!.id).not.toBe(second.run!.id)
      second.run!.startedAt = '2001-01-01T00:00:00.000Z'
      second.joints.reverse()
      expect(compareRuns(first, second), run).toEqual({
        equal: true,
        differences: [],
        sameBytes: true
      })
    }
  })

  it('finds two runs unequal when one Joint cites another span', async () => {
    const first = await a.engine(a.built.runs.I4)
    const second = structuredClone(first)
    const { locator } = second.joints[0].unreviewed[0]
    second.joints[0].unreviewed[0].locator = { ...locator, start: locator.start + 1 }
    const { equal, differences, sameBytes } = compareRuns(first, second)
    expect(equal).toBe(false)
    expect(sameBytes).toBe(false)
    expect(differences.map((line) => line.split(':')[0])).toEqual([
      'only the first run',
      'only the second run'
    ])
  })

  it('compares the identity hash, and the Content Hash and every part of the locator', async () => {
    const first = await a.engine(a.built.runs.I4)
    const changes: Record<string, (joint: JointView) => void> = {
      identityHash: (joint) => (joint.identityHash += 'x')
    }
    const inSpan = (name: string, change: (span: SpanView) => void): void => {
      changes[name] = ({ unreviewed }) => change(unreviewed[0])
    }
    inSpan('contentHash', (span) => (span.contentHash += 'x'))
    inSpan('part', ({ locator }) => (locator.part = (locator.part ?? 0) + 1))
    inSpan('field', ({ locator }) => (locator.field = 'x' as SpanLocator['field']))
    inSpan('representation', ({ locator }) => {
      locator.representation = 'x' as SpanLocator['representation']
    })
    inSpan('end', ({ locator }) => (locator.end += 1))
    for (const [name, change] of Object.entries(changes)) {
      const second = structuredClone(first)
      change(second.joints[0])
      const { equal, differences } = compareRuns(first, second)
      expect(equal, name).toBe(false)
      expect(differences, name).toHaveLength(2)
    }
  })

  it('finds a Joint that one run proposed twice, or not at all', async () => {
    const view = await a.engine(a.built.runs.I2)
    const twice = { ...view, joints: [...view.joints, view.joints[0]] }
    const less = { ...view, joints: view.joints.slice(1) }
    expect(compareRuns(view, twice).differences).toHaveLength(1)
    expect(compareRuns(less, view).differences).toHaveLength(1)
  })

  it('reports other differences in the bytes alone', async () => {
    const view = await a.engine(a.built.runs.I1)
    const deeper = structuredClone(view)
    deeper.run!.parameters.followDepth = 3
    expect(compareRuns(view, deeper)).toEqual({ equal: true, differences: [], sameBytes: false })
    // Which Subject an entry points at still counts once its id is gone.
    const moved = structuredClone(view)
    moved.joints[0].subjectIds = [moved.subjects.find(({ name }) => name === ferryman)!.id]
    expect(compareRuns(view, moved).sameBytes).toBe(false)
  })
})

// --- The report ----------------------------------------------------------------------------------

describe('runReport', () => {
  it('adds what the second process tried to reach, and compares its result', async () => {
    const view = await a.engine(a.built.runs.I2)
    const cost = { wallMs: 1, longestStretchMs: 1 }
    const first = { view, cost, ...judge(a, 'I2', view, { attempts: ['one host'] }) }
    const less = { ...view, joints: view.joints.slice(1) }
    const { score, findings, determinism } = runReport(first, {
      view: less,
      attempts: ['a host', 'another host']
    })
    expect(score).toBe(first.score)
    expect(findings).toEqual([
      { clause: 'network-request', detail: 'one host' },
      { clause: 'network-request', detail: 'second run: a host' },
      { clause: 'network-request', detail: 'second run: another host' }
    ])
    expect(determinism).toEqual(compareRuns(view, less))
    expect(determinism.equal).toBe(false)
  })
})

describe('problemsOf', () => {
  const finding = (clause: Clause): Finding => ({ clause, detail: 'what broke' })
  const changedPages: PageId[] = ['article', 'calloway-header']
  let passing: EvalReport

  beforeAll(async () => {
    const runs = await Promise.all(
      RUNS.map(async (run) => {
        const view = await a.engine(a.built.runs[run])
        const cost = { wallMs: 1, longestStretchMs: 1 }
        return [run, runReport({ view, cost, ...judge(a, run, view) }, { view, attempts: [] })]
      })
    )
    const all = controls({ ...a, electronFetch: async () => {} })
    passing = {
      generatedAt: '2026-01-01T00:00:00.000Z',
      engine: 'key',
      variant: 'a',
      machine: { cpu: 'c', os: 'o', node: 'n', electron: 'e', sqlite: 's' },
      built: {
        captures: 60,
        fillers: 22,
        buildSeconds: 5,
        fieldBuilds: { built: 60 },
        holders: { footer: 10, commonWebmail: 5, listedWebmail: 2 }
      },
      processes: { first: { pid: 1, profile: 'one' }, second: { pid: 2, profile: 'two' } },
      runs: Object.fromEntries(runs) as EvalReport['runs'],
      controls: all.map(({ id, breaks, clause, runs, changed }) => ({
        id,
        breaks,
        clause,
        runs,
        findings: [finding(clause)],
        ...(changed && { pages: { changed: changedPages, failing: changedPages } })
      }))
    }
  })
  const changed = (change: (report: EvalReport) => void): EvalReport => {
    const report = structuredClone(passing)
    change(report)
    return report
  }

  it('is empty for a run that passes', () => {
    expect(problemsOf(passing)).toEqual([])
    expect(renderReport(passing)).toContain('Result: passed.')
  })

  it('names every run and every control that is missing', () => {
    const report = changed((next) => {
      delete (next.runs as Partial<EvalReport['runs']>).N1
      next.controls = next.controls.filter(({ id }) => id !== 'electron-request')
    })
    expect(problemsOf(report)).toEqual(['Run N1 is missing', 'Control electron-request is missing'])
    const empty = { ...passing, engine: 'real', runs: {} as EvalReport['runs'], controls: [] }
    expect(problemsOf(empty)).toHaveLength(12)
    expect(renderReport(empty)).toContain('Result: failed, 12 problems.')
  })

  it('names a request in the run of a control that makes none', () => {
    const report = changed((next) => {
      for (const { findings } of next.controls) findings.push(finding('network-request'))
    })
    const quiet = ['shifted-span', 'changed-files', 'withheld-span', 'instructed-joint']
    expect(problemsOf(report)).toEqual(
      quiet.map((id) => `Control ${id} made a request: what broke`)
    )
  })

  it('names a gate failure, for any engine', () => {
    for (const engine of ['key', 'real']) {
      const report = changed((next) => {
        next.engine = engine
        next.runs.N2.findings = [finding('network-request')]
      })
      expect(problemsOf(report)).toEqual(['N2 fails the gate, network-request: what broke'])
      expect(renderReport(report)).toContain('Result: failed, 1 problems.')
    }
  })

  it('names a control that does not fire its own clause', () => {
    for (const findings of [[], [finding('withheld-content')]]) {
      const report = changed((next) => {
        next.controls.find(({ id }) => id === 'shifted-span')!.findings = findings
      })
      expect(problemsOf(report)).toEqual(['Control shifted-span does not fire unresolved-span'])
    }
  })

  it('names a changed page no span fails on, and a span that fails anywhere else', () => {
    const failing = (pages: (PageId | null)[]): string[] =>
      problemsOf(
        changed((next) => {
          next.controls.find(({ id }) => id === 'changed-files')!.pages!.failing = pages
        })
      )
    expect(failing(['article'])).toEqual([
      'Control changed-files: no span on the changed page calloway-header fails'
    ])
    expect(failing([...changedPages, 'boathouse', null])).toEqual([
      'Control changed-files: a span on the unchanged page boathouse fails',
      'Control changed-files: a span on the unchanged page of filler fails'
    ])
  })

  it('names each score the key-backed fake falls short of, and leaves another engine its own', () => {
    const changes: [RegExp, (report: EvalReport) => void][] = [
      [/does not propose x/, ({ runs }) => runs.I1.score.recall.missing.push('x')],
      [/matches no row: x/, ({ runs }) => runs.I1.score.unkeyed.push('x')],
      [/forbids: x/, ({ runs }) => runs.I1.score.absences[0].claims.push('x')],
      [/does not list the gap x/, ({ runs }) => runs.I1.score.gaps.missing.push('x')],
      [/follows 3 Joints, not 2/, ({ runs }) => (runs.I1.score.followDepth = 3)],
      [/counts 5 attachment not read/, ({ runs }) => (runs.I1.score.notRead[0].reported = 5)],
      [/^I1: x$/, ({ runs }) => runs.I1.determinism.differences.push('x')]
    ]
    for (const [message, change] of changes) {
      const report = changed(change)
      expect(problemsOf(report)).toEqual([expect.stringMatching(message)])
      expect(problemsOf({ ...report, engine: 'real' })).toEqual([])
    }
  })
})

describe('timed', () => {
  it('gives the longest stretch without a yield, apart from the whole time', async () => {
    const busy = (ms: number): void => {
      const until = performance.now() + ms
      while (performance.now() < until);
    }
    const rest = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 60))
    const { value, cost } = await timed(async () => {
      busy(30)
      await rest()
      busy(120)
      await rest()
      return 'done'
    })
    expect(value).toBe('done')
    expect(cost.longestStretchMs).toBeGreaterThanOrEqual(119)
    expect(cost.wallMs).toBeGreaterThan(cost.longestStretchMs + 100)
    // A task that never yields is one stretch.
    const whole = await timed(async () => busy(20))
    expect(whole.cost.longestStretchMs).toBeGreaterThanOrEqual(19)
  })
})
