/**
 * The key-backed fake (engine plan, E18): an engine that already knows the answers. It builds
 * each run's result from the seed, the answer key and the record of the built Case, and reads no
 * stored file. Its scores test the runner and the key, and say nothing about a real engine.
 */

import { createHash, randomUUID } from 'crypto'
import { isDeepStrictEqual } from 'util'
import { FIELD_EXTRACTOR_VERSION } from '@main/services/search/fieldExtractor'
import type {
  CaseRevision,
  GapGroup,
  GapTarget,
  JointView,
  Producer,
  RuleId,
  RunRequest,
  SpanView,
  SubjectView
} from '@shared/investigation'
import { answerKey, type GapSubject, type KeyedJoint, type KeyedSubject } from './answerKey'
import type { CaseRecord } from './caseRecord'
import type { EvalEngine } from './engine'
import type { RunKey } from './inquiries'
import type { EvalVariant, SpanRef } from './planted'
import { seedOf } from './seed'

export type EngineCase = Pick<CaseRecord, 'captures' | 'files' | 'pages' | 'notes' | 'runs'>

const VERSION = 'key-backed'
const REVISION: CaseRevision = { generation: VERSION, counter: 0, manifestHead: null }
const RULES: RuleId[] = ['same-field', 'shared-identifier', 'shared-passage', 'reply-or-citation']

export function keyEngine(variant: EvalVariant, built: EngineCase): EvalEngine {
  const key = answerKey(variant)
  const seed = seedOf(variant)
  const notRead = seed.notRead.reduce((sum, { count }) => sum + count, 0)
  const total = built.captures + Object.keys(built.files).length
  const withheld = seed.withheld.length
  const read = total - withheld - notRead

  return async (request) => {
    const run = runOf(request, built.runs)
    const runId = randomUUID()
    const startedAt = new Date().toISOString()
    const starting = startingSubjects(request)
    const subjects = new Map<string, SubjectView>()

    /** The Subjects a key row names: two of them when two people share the name. */
    const subjectsOf = (keyed: KeyedSubject): SubjectView[] => {
      const seeded = seed.subjects.filter(({ name, page }) =>
        'name' in keyed ? name === keyed.name : page === keyed.page
      )
      const rows =
        'page' in keyed && seeded.length === 0
          ? [
              {
                id: `document of ${keyed.page}`,
                name: `Exhibit ${built.pages[keyed.page].exhibitNumber}`,
                kind: 'document',
                detail: null,
                page: keyed.page
              }
            ]
          : seeded
      if (rows.length === 0) throw new Error(`No Subject for ${JSON.stringify(keyed)}`)
      return rows.map(({ page, ...row }) => {
        const subject: SubjectView = subjects.get(row.id) ?? {
          ...row,
          boundExhibitId: page && built.pages[page].exhibitId,
          starting: starting.includes(row.id),
          createdByRunId: seeded.length === 0 ? runId : null,
          kept: false,
          waiting: [],
          placed: []
        }
        subjects.set(row.id, subject)
        return subject
      })
    }

    const spanOf = ({ page, span }: SpanRef, side: SpanView['side']): SpanView => {
      const { exhibitId, exhibitNumber, contentHash, spans } = built.pages[page]
      return {
        id: randomUUID(),
        exhibitId,
        exhibitNumber,
        memberCode: null,
        contentHash,
        ...spans[span],
        side,
        reading: 'supports',
        review: 'unreviewed',
        availability: 'available',
        check: null,
        // The one count the key fixes: the withheld Exhibit holds the canary address too.
        holders: page === 'canary-eligible' ? { count: 1, of: read } : null,
        sourceClass: seed.sourceClasses.find((row) => row.page === page)?.value ?? 'unclassified',
        dates: [],
        addedBy: null,
        copyOf: null
      }
    }

    const jointOf = (
      claim: string,
      about: SubjectView[],
      producer: Producer,
      unreviewed: SpanView[]
    ): JointView => ({
      id: randomUUID(),
      // Names and claims, and no id a run makes, so two runs give one Joint one hash.
      identityHash: createHash('sha256')
        .update(JSON.stringify([producer, about.map(({ name }) => name), claim]))
        .digest('hex'),
      claim,
      subjectIds: about.map(({ id }) => id) as JointView['subjectIds'],
      producer,
      basis: { runId, asOf: startedAt },
      proposalHash: null,
      createdByRunId: runId,
      status: 'proposed',
      decisions: [],
      support: [],
      conflicts: [],
      unreviewed,
      noLongerCounted: [],
      dismissed: [],
      strength: null,
      weak: false,
      lostSide: null
    })

    const proposed = (row: KeyedJoint & { reach: RuleId }): JointView => {
      const about = row.subjects.flatMap(subjectsOf)
      const sides = about.length === 2 ? (['a', 'b'] as const) : ([null] as const)
      const spans = row.cites.map((ref, index) => spanOf(ref, sides[index]))
      const producer: Producer = { kind: 'rule', rule: row.reach, version: VERSION }
      const claim = claimOf(
        row.reach,
        about.map(({ name }) => name),
        spans[0].value
      )
      return jointOf(claim, about, producer, spans)
    }

    for (const id of starting) subjectsOf({ name: seed.subjects.find((s) => s.id === id)!.name })
    const joints = key.joints
      .filter(isReached)
      .filter(({ runs }) => runs.includes(run))
      .map(proposed)

    const entryOf = (about: GapSubject[]): GapTarget => {
      const [first] = about
      if ('unread' in first) {
        const row = seed.notRead.find(({ kind }) => kind === first.unread)
        if (!row) throw new Error(`The seed leaves no ${first.unread} unread`)
        return { kind: 'unread', exhibitKind: row.kind, reason: row.reason, count: row.count }
      }
      if ('page' in first) {
        const { exhibitId } = built.pages[first.page]
        return { kind: 'exhibit', exhibitId, spanId: null, field: null }
      }
      if ('note' in first) {
        const { passage } = variant.notes[first.note]
        const about = starting.map((id) => subjects.get(id)!)
        const joint = jointOf(
          passage!,
          about,
          { kind: 'operator', noteId: built.notes[first.note] },
          []
        )
        joints.push(joint)
        return { kind: 'joint', jointId: joint.id }
      }
      const named = about.flatMap((one) => ('name' in one ? subjectsOf(one) : []))
      return { kind: 'subjects', subjectIds: [...new Set(named.map(({ id }) => id))] }
    }
    const gaps = new Map<GapGroup['kind'], GapGroup>()
    for (const { kind, about } of key.gaps.filter(({ runs }) => runs.includes(run))) {
      const group = gaps.get(kind) ?? { kind, entries: [] }
      group.entries.push(entryOf(about))
      gaps.set(kind, group)
    }

    return {
      revision: REVISION,
      run: {
        id: runId,
        from: request.from,
        inquiry: request.from === 'inquiry' ? request.inquiry : null,
        noteId: request.from === 'note-claim' ? request.noteId : null,
        jointId: null,
        startingSubjectIds: starting,
        basis: REVISION,
        stored: REVISION,
        startedAt,
        endedAt: new Date().toISOString(),
        parameters: {
          version: VERSION,
          followDepth: 2,
          // The fake applies no threshold.
          sharedPassageMinWords: 0,
          passageGroupCeiling: 0,
          commonHostShare: 0,
          sharedHostListVersion: VERSION
        },
        versions: {
          rules: RULES.map((rule) => ({ rule, version: VERSION })),
          normalizer: VERSION,
          extractor: FIELD_EXTRACTOR_VERSION
        },
        counts: { total, read, withheld, notRead: seed.notRead }
      },
      outOfDate: null,
      subjects: [...subjects.values()],
      joints,
      passageGroups: [],
      paths: [],
      gaps: [...gaps.values()],
      withheld: seed.withheld.map((page) => {
        const { exhibitId, exhibitNumber, url } = built.pages[page]
        const holders = [{ memberCode: null, operatorName: VERSION, self: true }]
        return { exhibitId, exhibitNumber, memberCode: null, name: url, holders }
      })
    }
  }
}

function runOf(request: RunRequest, runs: Record<RunKey, RunRequest>): RunKey {
  const run = (Object.keys(runs) as RunKey[]).find((id) => isDeepStrictEqual(runs[id], request))
  if (!run) throw new Error('The key has no answer to this request')
  return run
}

function startingSubjects(request: RunRequest): string[] {
  if (request.from === 'find-more') throw new Error('The key has no answer to this request')
  return request.from === 'inquiry' ? request.startingSubjectIds : request.subjectIds
}

/** A keyed Joint that a rule proposes, by the key. */
function isReached(row: KeyedJoint): row is KeyedJoint & { reach: RuleId } {
  return row.reach !== 'ai-only' && row.reach !== 'operator-only' && !row.onlyIfProposed
}

function claimOf(rule: RuleId, [a, b]: string[], cited: string): string {
  // A header value is `Name <address>`.
  const address = cited.match(/<(.+)>$/)?.[1] ?? cited
  switch (rule) {
    case 'same-field':
      return `${a} used ${address}`
    case 'shared-identifier':
      return `${a} and ${b} used ${address}`
    case 'shared-passage':
      return `${a} and ${b} contain the passage beginning "${cited.slice(0, 40)}"`
    case 'reply-or-citation':
      return `${a} links to ${b}`
  }
}
