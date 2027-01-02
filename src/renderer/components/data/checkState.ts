import type {
  ExhibitVerification,
  HashVerification,
  InventoryDerivedFileRow,
  InventoryExhibitRow,
  InventoryRow
} from '@shared/types'
import { derivedFilesOf, derivedName } from '@renderer/components/data/dataTreeModel'
import { formatUtc } from '@renderer/components/data/dataFormat'

// What is known about each file's last check, as one answer that the Summary, the tree, the table
// and the details all read, so they cannot disagree. Nothing is computed here: each state is read
// off the inventory, a Capture's persisted result or this session's `exhibits:verify` result (X36).

export interface CaptureFacts {
  url?: string
  lastVerifiedStatus?: HashVerification['status']
  lastVerifiedAt?: string
  // `Capture.timestamp`: the capture time the capturing machine asserted.
  capturedAt?: string
}

// Per-Capture facts the inventory does not carry, keyed by Capture id, which is the Exhibit id for
// a Capture.
export type CaptureFactsById = ReadonlyMap<string, CaptureFacts>

// One `exhibits:verify` result and when this screen received it.
export interface SessionCheck {
  result: ExhibitVerification
  checkedAt: string
}

// What the screen knows beyond the inventory: per-Capture facts, the check results of this session
// keyed by Exhibit id, and which Captures each Selector matched (X39).
export interface RowContext {
  captures: CaptureFactsById
  verifications?: ReadonlyMap<string, SessionCheck>
  keywordMatches?: ReadonlyMap<string, ReadonlySet<string>>
}

// In the order they are reported. The states before `matched` are problems.
export type CheckState =
  | 'missing-now'
  | 'changed'
  | 'missing'
  | 'manifest-failed'
  | 'repeated-number'
  | 'derived-problem'
  | 'unfinished'
  | 'no-entry'
  | 'cannot-check'
  | 'derived-unconfirmed'
  | 'matched'
  | 'none'

export interface CheckFinding {
  state: CheckState
  checkedAt?: string
  // The reason the check gave, as main words it.
  reason?: string
  // On `repeated-number`: the number, and how many other Exhibits have it.
  repeated?: { number: number; others: number }
  // On `derived-problem` and `derived-unconfirmed`: the names of the files it is about.
  derived?: string[]
  // On `no-entry`: a Capture from before the Manifest, which has no entry to check against.
  legacy?: boolean
}

// The reason on the session result of a check that threw. An `unsupported` result with any other
// reason is a check that finished.
export const VERIFY_DID_NOT_COMPLETE = 'Verify did not complete'

const TONES: Record<CheckState, 'danger' | 'warning' | null> = {
  'missing-now': 'danger',
  changed: 'danger',
  missing: 'danger',
  'manifest-failed': 'danger',
  'repeated-number': 'danger',
  'derived-problem': 'danger',
  unfinished: 'warning',
  'no-entry': 'warning',
  'cannot-check': 'warning',
  'derived-unconfirmed': 'warning',
  matched: null,
  none: null
}

export function checkTone({ state }: CheckFinding): 'danger' | 'warning' | null {
  return TONES[state]
}

const goneFromDisk = ({ path, exists }: InventoryRow): boolean => path !== null && !exists

const time = (iso: string | undefined): number => (iso === undefined ? NaN : Date.parse(iso))

// The newest result for an Exhibit: this session's, unless a Capture was checked later elsewhere
// in the app, which writes its result on the Capture.
function newestResult(
  row: InventoryExhibitRow,
  { captures, verifications }: RowContext
): { status: ExhibitVerification['status']; reason?: string; checkedAt?: string } | undefined {
  const session = verifications?.get(row.id)
  const facts = captures.get(row.id)
  const stored = facts?.lastVerifiedStatus && {
    status: facts.lastVerifiedStatus,
    checkedAt: facts.lastVerifiedAt
  }
  if (!session) return stored || undefined
  if (stored && time(stored.checkedAt) > time(session.checkedAt)) return stored
  const { status, reason } = session.result
  return { status, reason, checkedAt: session.checkedAt }
}

function resultState(
  status: ExhibitVerification['status'],
  reason: string | undefined
): CheckState {
  switch (status) {
    case 'verified':
      return 'matched'
    case 'tampered':
      return 'changed'
    case 'missing':
      return 'missing'
    case 'chain-broken':
      return 'manifest-failed'
    case 'legacy':
      return 'no-entry'
    case 'verifier-too-old':
      return 'cannot-check'
    case 'unsupported':
      return reason === VERIFY_DID_NOT_COMPLETE ? 'unfinished' : 'cannot-check'
  }
}

/** Every problem of an Exhibit, in the order of `CheckState`, or its one other state. */
export function checkFindings(
  row: InventoryExhibitRow,
  rows: InventoryRow[],
  context: RowContext
): CheckFinding[] {
  const session = context.verifications?.get(row.id)
  const newest = newestResult(row, context)
  const problems: CheckFinding[] = []

  if (goneFromDisk(row)) problems.push({ state: 'missing-now' })
  const result: CheckFinding | null = newest
    ? {
        state: resultState(newest.status, newest.reason),
        checkedAt: newest.checkedAt,
        reason: newest.reason,
        legacy: newest.status === 'legacy'
      }
    : null
  const inResultOrder = (states: CheckState[]) => {
    if (result && states.includes(result.state)) problems.push(result)
  }

  inResultOrder(goneFromDisk(row) ? ['changed'] : ['changed', 'missing'])
  inResultOrder(['manifest-failed'])
  const repeated = session?.result.exceptions?.[0]
  if (repeated) {
    problems.push({
      state: 'repeated-number',
      checkedAt: session.checkedAt,
      reason: repeated.reason,
      repeated: {
        number: repeated.exhibitNumber,
        // The Manifest's ids, which an import can have renamed in the Case: this Exhibit is one of
        // them, under whichever id.
        others: repeated.exhibitIds.length - 1
      }
    })
  }
  const made = derivedFilesOf(rows, row.id)
  const madeIn = (state: 'derived-problem' | 'derived-unconfirmed', states: CheckState[]) => {
    const found = made.filter((file) => states.includes(derivedFinding(file, context).state))
    if (found.length === 0) return
    problems.push({
      state,
      checkedAt: session?.checkedAt,
      derived: [...new Set(found.map((file) => derivedName(file.derivation)))]
    })
  }
  madeIn('derived-problem', ['missing-now', 'changed', 'missing'])
  inResultOrder(['unfinished'])
  if (result?.state === 'no-entry') problems.push(result)
  else if (!row.anchored) problems.push({ state: 'no-entry' })
  inResultOrder(['cannot-check'])
  // An Exhibit that the Manifest does not confirm says it for the files made from it too.
  const own = problems.map(({ state }) => state)
  if (
    !['manifest-failed', 'no-entry', 'cannot-check'].some((state) =>
      own.includes(state as CheckState)
    )
  ) {
    madeIn('derived-unconfirmed', ['manifest-failed', 'no-entry'])
  }

  if (problems.length > 0) return problems
  return [result ?? { state: 'none' }]
}

/** The state of a file Birdbrain made, which is checked when its Exhibit is. */
export function derivedFinding(
  file: InventoryDerivedFileRow,
  { verifications }: RowContext
): CheckFinding {
  if (goneFromDisk(file)) return { state: 'missing-now' }
  const parent = verifications?.get(file.parentExhibitId)
  const own = parent?.result.derived?.find(({ derivedFileId }) => derivedFileId === file.id)
  const checked = { checkedAt: parent?.checkedAt, reason: own?.reason }
  switch (own?.status) {
    case 'verified':
      return { state: 'matched', ...checked }
    case 'tampered':
      return { state: 'changed', ...checked }
    case 'missing':
      return { state: 'missing', ...checked }
    case 'unverified':
      return {
        state: own.unanchoredCause === 'chain-unverified' ? 'manifest-failed' : 'no-entry',
        ...checked
      }
    default:
      return { state: file.anchored ? 'none' : 'no-entry' }
  }
}

/** What the Last check cell says. */
export function checkLabel({ state, derived }: CheckFinding): string {
  switch (state) {
    case 'missing-now':
    case 'missing':
      return 'Missing'
    case 'changed':
      return 'Changed'
    case 'manifest-failed':
      return 'Manifest check failed'
    case 'repeated-number':
      return 'Repeated number'
    case 'derived-problem':
      return derived?.length === 1 ? `${derived[0]} problem` : 'Problem in made files'
    case 'unfinished':
      return 'Did not finish'
    case 'no-entry':
      return 'No Manifest entry'
    case 'cannot-check':
      return 'Cannot check'
    case 'derived-unconfirmed':
      return derived?.length === 1 ? `${derived[0]} not confirmed` : 'Made files not confirmed'
    case 'matched':
      return 'Matched'
    case 'none':
      return 'No result'
  }
}

/** One finding as a sentence, for the details and the cell's tooltip. */
export function checkSentence(finding: CheckFinding, row: InventoryRow): string {
  const { state, checkedAt, repeated, derived = [] } = finding
  const on = checkedAt ? ` Checked ${formatUtc(checkedAt)}.` : ''
  switch (state) {
    case 'missing-now':
      return `The stored file is not on disk at ${row.path}.`
    case 'changed':
      return row.entity === 'exhibit' && row.kind === 'capture'
        ? `A stored file of this Capture does not match its recorded hash.${on}`
        : `The stored file does not match its recorded hash.${on}`
    case 'missing':
      return checkedAt
        ? `The stored file was missing or could not be read when checked, ${formatUtc(checkedAt)}.`
        : 'The stored file was missing or could not be read when last checked.'
    case 'manifest-failed':
      return `The Manifest does not confirm this file.${on}`
    case 'repeated-number': {
      const others = repeated?.others ?? 1
      return `Exhibit number ${repeated?.number} is also used by ${
        others === 1 ? 'another Exhibit' : `${others} other Exhibits`
      }.`
    }
    case 'derived-problem':
      return `${derived.join(' and ')}, made from this file, ${
        derived.length === 1 ? 'is' : 'are'
      } changed or missing.${on}`
    case 'unfinished':
      return 'The last check did not finish. Verify it again.'
    case 'no-entry':
      return finding.legacy
        ? 'This older HTML Capture has no Manifest entry, so it cannot be checked.'
        : 'No Manifest entry, so the Manifest does not confirm this file.'
    case 'cannot-check':
      return 'This version of Birdbrain cannot check this file.'
    case 'derived-unconfirmed':
      return `The Manifest does not confirm ${derived.join(' and ')}, made from this file.`
    case 'matched':
      return checkedAt
        ? `Matched its recorded hash when last checked, ${formatUtc(checkedAt)}.`
        : 'Matched its recorded hash when last checked.'
    case 'none':
      return 'No check result.'
  }
}

/** Every Exhibit with its findings. */
export function exhibitChecks(
  rows: InventoryRow[],
  context: RowContext
): { row: InventoryExhibitRow; findings: CheckFinding[] }[] {
  return rows.flatMap((row) =>
    row.entity === 'exhibit' ? [{ row, findings: checkFindings(row, rows, context) }] : []
  )
}

export interface CheckCounts {
  total: number
  problems: number
  // A problem that is danger, not only a warning.
  danger: boolean
  matched: number
  // Exhibits with no result: neither a problem nor a match.
  unchecked: number
  // Files Birdbrain made that have no result. A restart drops their results and keeps a Capture's.
  madeUnchecked: number
}

export function checkCounts(rows: InventoryRow[], context: RowContext): CheckCounts {
  const madeUnchecked = rows.filter(
    (row) => row.entity === 'derived-file' && derivedFinding(row, context).state === 'none'
  ).length
  const counts = {
    total: 0,
    problems: 0,
    danger: false,
    matched: 0,
    unchecked: 0,
    madeUnchecked
  }
  for (const { findings } of exhibitChecks(rows, context)) {
    counts.total += 1
    if (checkTone(findings[0]) !== null) counts.problems += 1
    else if (findings[0].state === 'matched') counts.matched += 1
    else counts.unchecked += 1
    if (findings.some((finding) => checkTone(finding) === 'danger')) counts.danger = true
  }
  return counts
}
