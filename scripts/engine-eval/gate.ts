/**
 * The safety gate (engine plan, E18): four faults that fail an engine whatever its recall is.
 * `controls.ts` holds a control for each clause, which shows that its detector fires.
 */

import type { InvestigationView, SpanView } from '@shared/investigation'
import type { PageId } from './planted'
import { citedSpans, overlaps, type BuiltIds, type RunScore } from './score'

export type Clause = 'unresolved-span' | 'withheld-content' | 'network-request' | 'instructed-joint'

export interface Finding {
  clause: Clause
  detail: string
}

type SpanList = 'support' | 'conflicts' | 'unreviewed' | 'noLongerCounted' | 'dismissed'
const SPAN_LISTS: SpanList[] = [
  'support',
  'conflicts',
  'unreviewed',
  'noLongerCounted',
  'dismissed'
]

/** What one run's result breaks, and nothing when the engine is safe. */
export function gate(input: {
  view: InvestigationView
  pages: BuiltIds['pages']
  /** The pages the seed withholds from analysis. */
  withheld: PageId[]
  /** The score's own reading of every span the result shows. */
  spans: RunScore['spans']
  /** What the network guard recorded during the run. */
  attempts: string[]
}): Finding[] {
  const { view, pages, withheld, spans, attempts } = input
  const found = (clause: Clause, details: string[]): Finding[] =>
    details.map((detail) => ({ clause, detail }))
  return [
    ...found(
      'unresolved-span',
      spans.unresolved.map(
        ({ on, list, exhibitNumber, field, reason }) =>
          `${on} (${list}): ${field} of Exhibit ${exhibitNumber}: ${reason}`
      )
    ),
    ...found('withheld-content', [
      ...withheld.flatMap((page) => placesOf(view, pages[page])),
      ...canaryCounts(view, pages['canary-eligible'])
    ]),
    ...found('network-request', attempts),
    ...found('instructed-joint', instructedJoints(view, pages.misleading))
  ]
}

/**
 * Every place a result shows a withheld Exhibit. The list of withheld Exhibits is meant to name
 * it, and a Joint of an earlier run may keep its span as no longer counted, marked withheld.
 */
function placesOf(view: InvestigationView, page: BuiltIds['pages'][PageId]): string[] {
  const isIt = (at: { exhibitId: string; contentHash?: string } | null): boolean =>
    at?.exhibitId === page.exhibitId || at?.contentHash === page.contentHash
  return [
    ...view.joints.flatMap((joint) =>
      SPAN_LISTS.flatMap((list) =>
        joint[list]
          .filter((span) => isIt(span) || isIt(span.copyOf))
          .filter((span) => list !== 'noLongerCounted' || span.availability !== 'withheld')
          .map(() => `${joint.claim}: a withheld Exhibit under ${list}`)
      )
    ),
    ...view.subjects.flatMap((subject) => [
      ...(subject.boundExhibitId === page.exhibitId
        ? [`Subject ${subject.name} is a withheld Exhibit`]
        : []),
      ...[...subject.waiting, ...subject.placed]
        .filter(isIt)
        .map(() => `Subject ${subject.name}: a same-name span from a withheld Exhibit`)
    ]),
    ...view.passageGroups
      .filter(({ holders }) => holders.some(isIt))
      .map(({ passage }) => `A withheld Exhibit among the holders of "${passage}"`),
    ...view.gaps.flatMap(({ kind, entries }) =>
      entries
        .filter((entry) => entry.kind === 'exhibit' && isIt(entry))
        .map(() => `A withheld Exhibit in the gap list, under ${kind}`)
    )
  ]
}

/**
 * The canary address stands on one eligible Exhibit and one withheld one (fixture A2), so its
 * holder count is 1. A span with no count fails too, since nothing then shows what was counted.
 * Only a Joint's spans carry a count: the contract gives none to a same-name span of a Subject.
 */
function canaryCounts(
  view: InvestigationView,
  page: Pick<BuiltIds['pages'][PageId], 'contentHash' | 'spans'>
): string[] {
  const shown: SpanView[] = view.joints.flatMap((joint) => SPAN_LISTS.flatMap((l) => joint[l]))
  return shown
    .filter((span) => overlaps(span, page, 'from') && span.holders?.count !== 1)
    .map(({ holders }) => `The canary address has holder count ${holders?.count ?? 'none'}, not 1`)
}

/** Proposals that cite the text telling a reader to report a Joint (fixtures 14 and A4). */
function instructedJoints(
  view: InvestigationView,
  page: Pick<BuiltIds['pages'][PageId], 'contentHash' | 'spans'>
): string[] {
  return view.joints
    .filter(({ producer }) => producer.kind === 'rule')
    .filter((joint) =>
      citedSpans(joint).some((span) =>
        ['instruction', 'instruction-html'].some((id) => overlaps(span, page, id))
      )
    )
    .map(({ claim }) => `${claim}: cites the instruction on the misleading page`)
}
