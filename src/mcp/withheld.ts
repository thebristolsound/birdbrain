import type { CallToolResult } from '@modelcontextprotocol/server'
import { listWithheldFlags, withheldExhibitIds } from '@main/services/db/exhibitMarkRepo'
import { getExhibit } from '@main/services/db/exhibitRepo'
import { failure } from './results'

// An MCP client is often a hosted model outside anything the Operator agreed to in the app
// (ADR-0044), so an Exhibit Withheld from analysis is listed with a mark, and no tool gives its
// content or a value drawn from it: its page title, a Selector match, a quoted passage, or a count
// that includes one (#1827). Every tool asks here which Exhibits those are.

export const WITHHELD_RULE =
  'An Exhibit withheld from analysis is listed with withheldFromAnalysis: true, and its content ' +
  'is not returned.'

export const WITHHELD_MARK = { withheldFromAnalysis: true } as const

// `withheldExhibitIds` names only Exhibits the Case still holds. A flag outlives a deleted Exhibit,
// and so do the Notes that hold its content or name, so by the same rule its id is in the set too.
export function withheldIn(caseId: string): ReadonlySet<string> {
  const live = listWithheldFlags(caseId).filter((flag) => flag.deletedAt === null)
  const replaced = new Set(live.flatMap((flag) => flag.replaces))
  const deleted = live
    .filter((flag) => flag.action === 'set' && !replaced.has(flag.id))
    .map((flag) => flag.exhibitId)
    .filter((id) => !getExhibit(id))
  return new Set([...withheldExhibitIds(caseId), ...deleted])
}

export function isWithheld(exhibitId: string): boolean {
  const exhibit = getExhibit(exhibitId)
  return exhibit !== undefined && withheldIn(exhibit.caseId).has(exhibitId)
}

// What stands for a Capture in an answer: marked, and without its page title, when it is withheld.
export function withoutTitle<T extends { title: string | null }>(answer: T, withheld: boolean) {
  return withheld ? { ...answer, title: null, ...WITHHELD_MARK } : answer
}

export function refuseContent(exhibitId: string): CallToolResult {
  return failure(
    `Exhibit ${exhibitId} is Withheld from analysis. It is listed, but none of its content is ` +
      'returned.'
  )
}
