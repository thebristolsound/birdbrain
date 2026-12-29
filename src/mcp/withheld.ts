import type { CallToolResult } from '@modelcontextprotocol/server'
import { withheldExhibitIds } from '@main/services/db/exhibitMarkRepo'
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

export function withheldIn(caseId: string): ReadonlySet<string> {
  return new Set(withheldExhibitIds(caseId))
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
