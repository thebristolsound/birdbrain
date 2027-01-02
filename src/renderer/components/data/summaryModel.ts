import type { InventoryRow, Selector } from '@shared/types'
import type { CaseManifestSnapshot } from '@shared/manifestSnapshot'
import {
  checkTone,
  exhibitChecks,
  type CheckCounts,
  type CheckFinding,
  type CheckState,
  type RowContext
} from '@renderer/components/data/checkState'
import type { DataNodeKey } from '@renderer/components/data/dataTreeModel'

// The Summary, the Data screen's opening view: only what needs attention and what the Case
// holds of note. Every line names where the rest is, and a click on it goes there.

export type SummaryTarget = { node: DataNodeKey } | { row: string } | { settings: 'operator' }

export interface SummaryLine {
  id: string
  text: string
  detail?: string
  // On a problem: whether a file or the Manifest failed a check, or could not be checked.
  tone?: 'danger' | 'warning'
  // Right-aligned, as a count is.
  aside?: string
  target: SummaryTarget
}

const MAX_SELECTOR_LINES = 5

const count = (n: number, one: string, many: string): string =>
  `${n.toLocaleString()} ${n === 1 ? one : many}`

const sentence = (words: string): string => words.charAt(0).toUpperCase() + words.slice(1)

// Each state's words for one Exhibit, under its name, and for several.
const PROBLEM_WORDS: [
  state: CheckState,
  one: string | ((finding: CheckFinding) => string),
  many: (n: string) => string
][] = [
  ['missing-now', 'The stored file is not on disk', (n) => `${n} stored files are not on disk`],
  [
    'changed',
    'The stored file does not match its recorded hash',
    (n) => `${n} Exhibits do not match their recorded hashes`
  ],
  [
    'missing',
    'The stored file was missing or could not be read when last checked',
    (n) => `${n} stored files were missing or could not be read when last checked`
  ],
  [
    'manifest-failed',
    'The Manifest does not confirm this file',
    (n) => `The Manifest does not confirm ${n} Exhibits`
  ],
  [
    'repeated-number',
    'Its Exhibit number is used more than once',
    (n) => `${n} Exhibits share an Exhibit number with another`
  ],
  [
    'derived-problem',
    ({ derived = [] }) => `${derived.join(' and ')}: changed or missing`,
    (n) => `${n} Exhibits have a changed or missing file that Birdbrain made from them`
  ],
  ['unfinished', 'The last check did not finish', (n) => `${n} checks did not finish`],
  ['no-entry', 'No Manifest entry', (n) => `${n} Exhibits have no Manifest entry`],
  [
    'cannot-check',
    'This version of Birdbrain cannot check this file',
    (n) => `This version of Birdbrain cannot check ${n} Exhibits`
  ],
  [
    'derived-unconfirmed',
    ({ derived = [] }) => `${derived.join(' and ')}: not confirmed by the Manifest`,
    (n) => `${n} Exhibits have a file made by Birdbrain that the Manifest does not confirm`
  ]
]

// The Manifest's own check, when it did not pass.
export function manifestProblem(chain: CaseManifestSnapshot['chain']): SummaryLine | null {
  const line = { id: 'manifest', target: { node: 'manifest-ledger' } } as const
  if (chain.unsupported) {
    return {
      ...line,
      tone: 'warning',
      text: 'This version of Birdbrain cannot check the Manifest',
      detail: `Entry ${chain.unsupported.index} was written by a newer version`
    }
  }
  if (chain.valid) return null
  return {
    ...line,
    tone: 'danger',
    text:
      chain.brokenAt === undefined
        ? 'The Manifest check failed'
        : `The Manifest check failed at entry ${chain.brokenAt}`,
    ...(chain.reason ? { detail: sentence(chain.reason) } : {})
  }
}

// One line for each kind of problem, each Exhibit counted once, under the first it has. The
// details of the Exhibit list them all. The Manifest line speaks only of this installation's own
// Manifest, and a teammate's file is checked against the teammate's, so neither hides the other.
export function problemLines(
  rows: InventoryRow[],
  context: RowContext,
  chain: CaseManifestSnapshot['chain'] | undefined
): SummaryLine[] {
  const checks = exhibitChecks(rows, context)
  const manifest = chain ? manifestProblem(chain) : null
  const lines = manifest ? [manifest] : []
  for (const [state, one, many] of PROBLEM_WORDS) {
    const found = checks.filter(({ findings }) => findings[0].state === state)
    if (found.length === 0) continue
    const [{ row, findings }] = found
    const tone = checkTone(findings[0]) ?? undefined
    lines.push(
      found.length === 1
        ? {
            id: state,
            tone,
            text: row.name,
            detail: typeof one === 'string' ? one : one(findings[0]),
            target: { row: row.id }
          }
        : {
            id: state,
            tone,
            text: many(found.length.toLocaleString()),
            target: { node: 'integrity-exceptions' }
          }
    )
  }
  return lines
}

export function toDoLines(
  rows: InventoryRow[],
  { unchecked }: CheckCounts,
  unreviewed: number | null
): SummaryLine[] {
  const staged = rows.filter((row) => row.rowType === 'staged').length
  const unnumbered = rows.filter((row) => row.entity === 'exhibit' && row.unnumberedReason).length
  const lines: (SummaryLine | false)[] = [
    staged > 0 && {
      id: 'staged',
      text: count(staged, 'file is not committed', 'files are not committed'),
      target: { node: 'staging' }
    },
    unnumbered > 0 && {
      id: 'unnumbered',
      text: `${count(unnumbered, 'Exhibit has no number', 'Exhibits have no number')}. Set an operator name.`,
      target: { settings: 'operator' }
    },
    !!unreviewed && {
      id: 'unreviewed',
      text: count(unreviewed, 'Capture is unreviewed', 'Captures are unreviewed'),
      target: { node: 'unreviewed' }
    },
    unchecked > 0 && {
      id: 'unchecked',
      text: count(unchecked, 'Exhibit has no check result', 'Exhibits have no check result'),
      detail: 'Verify all compares each stored file with its recorded hash',
      target: { node: 'data-sources' }
    }
  ]
  return lines.filter((line) => line !== false)
}

export function selectorLines(
  selectors: Selector[],
  matchCounts: Record<string, number> | undefined
): SummaryLine[] {
  if (!matchCounts) return []
  const matched = selectors
    .map((selector) => ({ selector, captures: matchCounts[selector.id] ?? 0 }))
    .filter(({ captures }) => captures > 0)
    .sort((a, b) => b.captures - a.captures)
  const lines: SummaryLine[] = matched
    .slice(0, MAX_SELECTOR_LINES)
    .map(({ selector, captures }) => ({
      id: selector.id,
      text: selector.label || selector.pattern,
      aside: count(captures, 'Capture', 'Captures'),
      target: { node: `keyword:${selector.id}` }
    }))
  const more = matched.length - lines.length
  if (more > 0) {
    lines.push({
      id: 'more',
      text: count(more, 'more Selector with matches', 'more Selectors with matches'),
      target: { node: 'keyword-hits' }
    })
  }
  return lines
}

const has = (n: number): string => (n === 1 ? 'has' : 'have')

const noResult = (n: number, one: string, many: string): string =>
  `${count(n, one, many)} ${has(n)} no check result.`

/** The files with no result that a sentence about matches would otherwise seem to include. */
export function uncheckedText({ matched, unchecked, madeUnchecked }: CheckCounts): string {
  return [
    unchecked > 0 && noResult(unchecked, 'Exhibit', 'Exhibits'),
    matched > 0 &&
      madeUnchecked > 0 &&
      noResult(madeUnchecked, 'file made by Birdbrain', 'files made by Birdbrain')
  ]
    .filter(Boolean)
    .join(' ')
}

// What stands where the problems would, when there are none. It counts only the files that were
// checked; `uncheckedText` speaks for the others.
export function noProblemsText({ total, matched }: CheckCounts, hasStaged: boolean): string | null {
  if (total === 0) return hasStaged ? null : 'No files in this Case. Capture a page or add a file.'
  if (matched === 0) {
    return 'No Exhibit has a check result yet. Verify all compares each stored file with its recorded hash.'
  }
  if (matched === total) {
    return total === 1
      ? 'The Exhibit in this Case matched its recorded hash when last checked.'
      : `All ${total.toLocaleString()} Exhibits matched their recorded hashes when last checked.`
  }
  return `${matched.toLocaleString()} of ${total.toLocaleString()} Exhibits matched ${
    matched === 1 ? 'its recorded hash' : 'their recorded hashes'
  } when last checked.`
}

// The sentence above the Problems list.
export function checkCountsText(counts: CheckCounts): string {
  const { total, problems, matched } = counts
  return [
    `${problems.toLocaleString()} of ${count(total, 'Exhibit', 'Exhibits')} ${has(problems)} a problem.`,
    matched > 0 && `${matched.toLocaleString()} matched when last checked.`,
    uncheckedText(counts)
  ]
    .filter(Boolean)
    .join(' ')
}
