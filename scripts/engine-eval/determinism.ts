/**
 * Whether two runs on one state proposed the same Joints (engine plan, E17 and open question 22):
 * the same identity hashes, each citing the same spans.
 */

import { sortInvestigationView, type InvestigationView } from '@shared/investigation'
import { citedSpans } from './score'

export interface Comparison {
  equal: boolean
  /** One line for each proposal that only one of the two runs made as it stands. */
  differences: string[]
  /** Whether the whole results match byte for byte without ids and times. A diagnostic only. */
  sameBytes: boolean
}

export function compareRuns(first: InvestigationView, second: InvestigationView): Comparison {
  const a = proposals(first)
  const b = proposals(second)
  const differences = [
    ...without(a, b).map((line) => `only the first run: ${line}`),
    ...without(b, a).map((line) => `only the second run: ${line}`)
  ]
  return {
    equal: differences.length === 0,
    differences,
    sameBytes: withoutIdsAndTimes(first) === withoutIdsAndTimes(second)
  }
}

function proposals(view: InvestigationView): string[] {
  return view.joints
    .filter(({ producer }) => producer.kind === 'rule')
    .map((joint) => {
      const cited = citedSpans(joint).map(({ contentHash, locator }) => {
        const { representation, field, part, start, end } = locator
        return [contentHash, representation, field, part, start, end].join(' ')
      })
      return `${joint.identityHash} citing ${cited.sort().join(', ')}`
    })
}

/** What `lines` holds beyond `others`, counting repeats. */
function without(lines: string[], others: string[]): string[] {
  const left = [...others]
  return lines.filter((line) => {
    const at = left.indexOf(line)
    if (at !== -1) left.splice(at, 1)
    return at === -1
  })
}

/** Each id gives way to the order it first appears in, so what refers to what still counts. */
function withoutIdsAndTimes(view: InvestigationView): string {
  const order = new Map<string, string>()
  const rank = (id: string): string => {
    if (!order.has(id)) order.set(id, `id ${order.size}`)
    return order.get(id)!
  }
  return JSON.stringify(sortInvestigationView(view), (key, value: unknown) => {
    if (/(^at|At|^asOf)$/.test(key)) return null
    if (/(^id|Id)$/.test(key) && typeof value === 'string') return rank(value)
    if (/Ids$/.test(key)) return (value as string[]).map(rank)
    return value
  })
}
