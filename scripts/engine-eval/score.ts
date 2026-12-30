/**
 * Scores one run's result against the answer key (engine plan, E16 and E17). The result is the
 * view an engine returns for one run on a fresh copy of the Case, so every Joint in it that a rule
 * produced is a proposal of that run. A Joint the Operator started from a Note is not a proposal.
 */

import type {
  GapTarget,
  InvestigationView,
  JointView,
  NotReadCount,
  RuleId,
  SpanLocator,
  SpanView
} from '@shared/investigation'
import type { AnswerKey, GapSubject, KeyedAbsence, KeyedJoint } from './answerKey'
import type { RunKey } from './inquiries'
import type { NoteId, PageId, SpanRef } from './planted'
import type { SpanResolver } from './resolver'

/** What the scorer needs of the record a build writes, to read the key's ids in that build. */
export interface BuiltIds {
  pages: Record<
    PageId,
    { exhibitId: string; contentHash: string; spans: Record<string, { locator: SpanLocator }> }
  >
  notes: Record<NoteId, string>
}

interface UnresolvedSpan {
  /** The Joint's claim, or the name of the Subject the span waits on. */
  on: string
  list: 'support' | 'conflicts' | 'unreviewed' | 'waiting' | 'placed'
  exhibitNumber: number
  page: PageId | null
  field: string
  reason: string
}

export interface RunScore {
  run: RunKey
  /**
   * Over the keyed Joints a rule reaches in this run, without the rows marked `onlyIfProposed`.
   * The rate is null when there are none.
   */
  recall: { keyed: number; missing: string[]; rate: number | null }
  /** The proposals that the key marks unsupported and whose cited spans all resolve. */
  wrongJoints: { claims: string[]; rate: number | null }
  /** The claims of proposals that match no row of the key, for a person to read. */
  unkeyed: string[]
  /** Each keyed absence of this run, with the claims of the proposals it forbids. */
  absences: { key: string; why: KeyedAbsence['why']; claims: string[] }[]
  spans: { checked: number; unresolved: UnresolvedSpan[] }
  gaps: { found: string[]; missing: string[] }
  followDepth: number
  /** Exhibits not read, by kind, as the seed expects and as the run reports. */
  notRead: { kind: string; expected: number; reported: number }[]
  reviewLoad: {
    proposals: number
    unreviewedSpans: number
    passageGroups: number
    gapEntries: number
  }
}

interface Proposal {
  joint: JointView
  rule: RuleId
  subjects: string[]
  cited: SpanView[]
}

// The fields by which one Exhibit names another. What they name stands in the other Exhibit's
// `capture.url` or `header.message-id`.
const NAMING_FIELDS = new Set([
  'link.href',
  'image.src',
  'text.url',
  'header.in-reply-to',
  'header.references'
])

export function scoreRun(input: {
  run: RunKey
  view: InvestigationView
  key: AnswerKey
  built: BuiltIds
  /** The seed's counts of what a run does not read. */
  notRead: NotReadCount[]
  resolve: SpanResolver
}): RunScore {
  const { run, view, key, built, resolve } = input
  if (!view.run) throw new Error(`The result of run ${run} holds no stored run`)
  const ids = idsOf(built)
  const inRun = <Row extends { runs: RunKey[] }>(rows: Row[]): Row[] =>
    rows.filter(({ runs }) => runs.includes(run))
  const rate = (part: number, whole: number): number | null => (whole === 0 ? null : part / whole)

  const subjects = new Map(view.subjects.map((s) => [s.id, ids.subject(s)]))
  const proposals = view.joints.flatMap((joint): Proposal[] =>
    joint.producer.kind === 'rule'
      ? [
          {
            joint,
            rule: joint.producer.rule,
            subjects: joint.subjectIds.map((id) => subjects.get(id) ?? `unknown:${id}`),
            cited: citedSpans(joint)
          }
        ]
      : []
  )
  const keyed = inRun(key.joints).filter(
    ({ reach }) => reach !== 'ai-only' && reach !== 'operator-only'
  )
  const absences = inRun(key.absences)
  const matched = proposals.map((proposal) => matchJoint(proposal, keyed, ids))
  const found = new Set(matched.flatMap((row) => (row ? [row.key] : [])))
  const wanted = keyed.filter(({ onlyIfProposed }) => !onlyIfProposed)
  const missing = wanted.filter((row) => !found.has(row.key)).map((row) => row.key)
  const wrong = proposals.filter(
    ({ cited }, index) =>
      matched[index]?.supported === false && cited.every((span) => resolve(span) === null)
  )
  const forbidden = absences.map((absence) => ({
    absence,
    proposals: proposals.filter((proposal) => isForbidden(proposal, absence, ids))
  }))
  const listed = view.gaps.flatMap(({ kind, entries }) =>
    entries.map((entry) => ({ kind, names: gapNames(entry, view, subjects, ids) }))
  )
  const gaps = inRun(key.gaps).map((gap) => ({
    key: gap.key,
    found: listed.some(
      ({ kind, names }) => kind === gap.kind && holdsAll(names, gap.about.map(ids.keyed))
    )
  }))

  return {
    run,
    recall: {
      keyed: wanted.length,
      missing,
      rate: rate(wanted.length - missing.length, wanted.length)
    },
    wrongJoints: { claims: claimsOf(wrong), rate: rate(wrong.length, proposals.length) },
    unkeyed: claimsOf(
      proposals.filter(
        (proposal, index) =>
          !matched[index] && !forbidden.some((row) => row.proposals.includes(proposal))
      )
    ),
    absences: forbidden.map(({ absence, proposals: broken }) => ({
      key: absence.key,
      why: absence.why,
      claims: claimsOf(broken)
    })),
    spans: checkSpans(view, resolve, ids),
    gaps: {
      found: gaps.filter((gap) => gap.found).map((gap) => gap.key),
      missing: gaps.filter((gap) => !gap.found).map((gap) => gap.key)
    },
    followDepth: view.run.parameters.followDepth,
    notRead: compareNotRead(input.notRead, view.run.counts.notRead),
    reviewLoad: {
      proposals: proposals.length,
      unreviewedSpans: view.joints.reduce((sum, joint) => sum + joint.unreviewed.length, 0),
      passageGroups: view.passageGroups.length,
      gapEntries: listed.length
    }
  }
}

const claimsOf = (proposals: Proposal[]): string[] => proposals.map(({ joint }) => joint.claim)

/**
 * The spans a proposal rests on. The contract puts a span the rule matched under `unreviewed`
 * with the reading `supports` until the Operator adds it to `support`; every other unreviewed
 * span is material the engine surfaced beside the Joint.
 */
export function citedSpans(joint: JointView): SpanView[] {
  return [...joint.support, ...joint.unreviewed.filter(({ reading }) => reading === 'supports')]
}

/** Whether a shown span shares text with the span `id` planted on `page`. */
export function overlaps(
  span: Pick<SpanView, 'contentHash' | 'locator'>,
  page: Pick<BuiltIds['pages'][PageId], 'contentHash' | 'spans'>,
  id: string
): boolean {
  const { locator: planted } = page.spans[id]
  return (
    span.contentHash === page.contentHash &&
    span.locator.representation === planted.representation &&
    span.locator.part === planted.part &&
    span.locator.start < planted.end &&
    planted.start < span.locator.end
  )
}

interface Ids {
  /** The page a span's Exhibit was built from, by Content Hash; null for filler. */
  page(span: Pick<SpanView, 'contentHash'>): PageId | null
  exhibitPage(exhibitId: string): string
  subject(subject: { name: string; boundExhibitId: string | null }): string
  note(noteId: string | null): string
  keyed(subject: GapSubject): string
  /** Whether a cited span shares text with a planted one. */
  cites(proposal: Proposal, ref: SpanRef): boolean
}

/** One form for each thing the key and a result both name, so that the two can be compared. */
function idsOf(built: BuiltIds): Ids {
  const records = Object.entries(built.pages) as [PageId, BuiltIds['pages'][PageId]][]
  const byHash = new Map(records.map(([id, { contentHash }]) => [contentHash, id]))
  const byExhibit = new Map(records.map(([id, { exhibitId }]) => [exhibitId, id]))
  const noteIds = new Map(Object.entries(built.notes).map(([id, stored]) => [stored, id]))
  const page = ({ contentHash }: Pick<SpanView, 'contentHash'>): PageId | null =>
    byHash.get(contentHash) ?? null
  const exhibitPage = (exhibitId: string): string => {
    const id = byExhibit.get(exhibitId)
    return id ? `page:${id}` : `exhibit:${exhibitId}`
  }
  return {
    page,
    exhibitPage,
    subject: ({ name, boundExhibitId }) =>
      boundExhibitId === null ? `name:${name}` : exhibitPage(boundExhibitId),
    note: (noteId) => `note:${noteIds.get(noteId ?? '') ?? noteId}`,
    keyed: (subject) => {
      const [[kind, value]] = Object.entries(subject)
      return `${kind}:${value}`
    },
    cites: ({ cited }, ref) => cited.some((span) => overlaps(span, built.pages[ref.page], ref.span))
  }
}

/** Whether `held` has every one of `wanted`, counting repeats: two people can share a name. */
function holdsAll(held: string[], wanted: string[]): boolean {
  const left = [...held]
  return wanted.every((one) => {
    const at = left.indexOf(one)
    if (at !== -1) left.splice(at, 1)
    return at !== -1
  })
}

/**
 * The keyed Joint a proposal is, by the plan's match rule: the same rule, the same Subjects, and
 * every page of the row among the Exhibits it cites. Two rows can agree in all three, when one
 * page ties one person to two addresses, and then the cited spans decide. A proposal that still
 * fits more than one row matches none, so that one Joint never counts as two.
 */
function matchJoint(proposal: Proposal, rows: KeyedJoint[], ids: Ids): KeyedJoint | null {
  const pages = new Set(proposal.cited.map(ids.page))
  let fits = rows.filter((row) => {
    const subjects = row.subjects.map(ids.keyed)
    return (
      row.reach === proposal.rule &&
      proposal.subjects.length === subjects.length &&
      holdsAll(proposal.subjects, subjects) &&
      row.cites.every(({ page }) => pages.has(page)) &&
      (row.reach !== 'reply-or-citation' || namingSubject(proposal, ids) === subjects[0])
    )
  })
  if (fits.length > 1) {
    fits = fits.filter((row) => row.cites.every((ref) => ids.cites(proposal, ref)))
  }
  return fits.length === 1 ? fits[0] : null
}

/**
 * The document whose header or link names the other. It is read from the fields of the cited
 * spans, since the order of a Joint's Subjects does not carry the direction. Null when no cited
 * span names a document, or spans of two documents do.
 */
function namingSubject({ cited }: Proposal, ids: Ids): string | null {
  const naming = new Set(
    cited
      .filter(({ locator }) => NAMING_FIELDS.has(locator.field))
      .map((span) => `page:${ids.page(span)}`)
  )
  return naming.size === 1 ? [...naming][0] : null
}

function isForbidden(proposal: Proposal, absence: KeyedAbsence, ids: Ids): boolean {
  const { subjects = [], pages = [], anySpan } = absence
  const cited = proposal.cited.map(ids.page)
  return (
    holdsAll(proposal.subjects, subjects.map(ids.keyed)) &&
    pages.every((page) => cited.includes(page)) &&
    (!anySpan || anySpan.some((ref) => ids.cites(proposal, ref)))
  )
}

/** What one entry of the gap list names, in the form of the key's `about`. */
function gapNames(
  entry: GapTarget,
  view: InvestigationView,
  subjects: Map<string, string>,
  ids: Ids
): string[] {
  const named = (subjectIds: string[]): string[] =>
    subjectIds.flatMap((id) => subjects.get(id) ?? [])
  switch (entry.kind) {
    case 'subjects':
      return named(entry.subjectIds)
    case 'exhibit':
      return [ids.exhibitPage(entry.exhibitId)]
    case 'unread':
      return [`unread:${entry.exhibitKind}`]
    case 'joint': {
      const joint = view.joints.find(({ id }) => id === entry.jointId)
      if (!joint) return []
      return joint.producer.kind === 'operator'
        ? [ids.note(joint.producer.noteId)]
        : named(joint.subjectIds)
    }
  }
}

/**
 * Resolves every span in a Joint's support, conflicts and unreviewed material, and every span
 * that waits on a Subject or was placed on one. A Joint's no-longer-counted and dismissed spans
 * are left out: the first list is where a correct engine puts a span whose file has changed.
 * Passage groups are not checked, since the contract gives their holders no locator.
 */
function checkSpans(view: InvestigationView, resolve: SpanResolver, ids: Ids): RunScore['spans'] {
  const shown = [
    ...view.joints.flatMap((joint) =>
      (['support', 'conflicts', 'unreviewed'] as const).flatMap((list) =>
        joint[list].map((span) => ({ on: joint.claim, list, span }))
      )
    ),
    ...view.subjects.flatMap((subject) =>
      (['waiting', 'placed'] as const).flatMap((list) =>
        subject[list].map((span) => ({ on: subject.name, list, span }))
      )
    )
  ]
  return {
    checked: shown.length,
    unresolved: shown.flatMap(({ on, list, span }) => {
      const reason = resolve(span)
      const { exhibitNumber, locator } = span
      return reason === null
        ? []
        : [{ on, list, exhibitNumber, page: ids.page(span), field: locator.field, reason }]
    })
  }
}

function compareNotRead(expected: NotReadCount[], reported: NotReadCount[]): RunScore['notRead'] {
  const total = (counts: NotReadCount[], kind: string): number =>
    counts.reduce((sum, row) => (row.kind === kind ? sum + row.count : sum), 0)
  const kinds = new Set([...expected, ...reported].map(({ kind }) => kind))
  return [...kinds].sort().map((kind) => ({
    kind,
    expected: total(expected, kind),
    reported: total(reported, kind)
  }))
}
