import type {
  BackgroundBatch,
  BackgroundJobPhase,
  BackgroundJobState,
  BackgroundJobView
} from '@shared/ipc'

// The words of the status popover's Background Jobs list, and of the notice when a Batch ends, from
// frames 3 to 5 of the accepted drawing in #2124.

type Counts = Record<BackgroundJobState, number>

/** The mark beside a row. Each differs by shape, and the row's text says the same. */
export type JobMark = 'running' | 'waiting' | 'stored' | 'warning' | 'failed' | 'interrupted'

export interface JobLine {
  text: string
  mark: JobMark
  /** The reason main stored, where it says more than `text`. */
  detail?: string
}

// The reasons main stores as text alone. The first two say no more than the row does; the third
// starts `blockedSkipReason`, before the rule's pattern.
const CLOSED_WHILE_RUNNING = 'Birdbrain closed while this job was running'
const CANCELLED = 'Cancelled'
const IGNORED_BY_RULE = /^Ignored by /

const PHASE_WORD: Record<BackgroundJobPhase, 'Loading' | 'Scrolling' | 'Saving'> = {
  loading: 'Loading',
  settling: 'Loading',
  scrolling: 'Scrolling',
  artifacts: 'Saving',
  'transaction-record': 'Saving',
  pdf: 'Saving',
  ingesting: 'Saving'
}

const ordinalRule = new Intl.PluralRules('en-US', { type: 'ordinal' })
const ORDINAL_SUFFIX: Partial<Record<Intl.LDMLPluralRule, string>> = {
  one: 'st',
  two: 'nd',
  few: 'rd'
}
const ordinal = (n: number): string => `${n}${ORDINAL_SUFFIX[ordinalRule.select(n)] ?? 'th'}`

function waitingText({ place }: BackgroundJobView): string {
  if (!place) return 'Waiting'
  return 'site' in place
    ? `Waiting for ${place.site} · ${place.ahead} ahead on this site`
    : `Waiting · ${ordinal(place.inLine)} in line`
}

function skippedLine({ failureKind, error }: BackgroundJobView): JobLine {
  const mark = 'waiting'
  if (failureKind === 'refused-address') {
    return { text: 'Skipped: refused address', mark, detail: error }
  }
  if (failureKind === 'link-source') {
    return { text: 'Skipped: link source refused', mark, detail: error }
  }
  if (!error) return { text: 'Skipped', mark }
  return { text: `Skipped: ${error.replace(IGNORED_BY_RULE, 'ignored by ')}`, mark }
}

const FAILED_WHAT: Record<string, string> = {
  render: 'Failed: could not render',
  ingest: 'Failed: could not store',
  'link-source-error': 'Failed: its link source could not be checked'
}

function failedLine({ failureKind, phase, error }: BackgroundJobView): JobLine {
  if (failureKind === 'interrupted') {
    const closed = !error || error === CLOSED_WHILE_RUNNING
    const reason = closed ? 'Birdbrain closed before it finished' : error
    return { text: `Interrupted: ${reason}`, mark: 'interrupted' }
  }
  if (failureKind === 'timeout') {
    const during = phase ? ` while ${PHASE_WORD[phase].toLowerCase()}` : ''
    return { text: `Failed: timed out${during}`, mark: 'failed' }
  }
  return { text: FAILED_WHAT[failureKind ?? ''] ?? 'Failed', mark: 'failed', detail: error }
}

/** What a row says of its job. `heldSince` is its Batch's. */
export function jobLine(job: BackgroundJobView, heldSince?: 'close' | 'restore'): JobLine {
  switch (job.state) {
    case 'queued':
      return { text: waitingText(job), mark: 'waiting' }
    case 'held':
      return { text: `Held ${heldText(heldSince)}`, mark: 'interrupted' }
    case 'running': {
      // A job that has just started has no phase yet.
      const word = job.phase ? PHASE_WORD[job.phase] : 'Loading'
      const late = job.phase === 'ingesting' ? ' · cannot be cancelled now' : ''
      return { text: `${word}${late}`, mark: 'running' }
    }
    case 'stored':
      return job.warning
        ? {
            text: `Stored with a warning: ${job.warning.replace(/^This /, 'this ')}`,
            mark: 'warning'
          }
        : { text: 'Stored', mark: 'stored' }
    case 'skipped':
      return skippedLine(job)
    case 'failed':
      return failedLine(job)
    case 'cancelled':
      return {
        text: 'Cancelled',
        mark: 'waiting',
        ...(job.error && job.error !== CANCELLED && { detail: job.error })
      }
  }
}

export const heldText = (heldSince?: 'close' | 'restore'): string =>
  heldSince === 'restore' ? 'after a restore' : 'since Birdbrain last closed'

export const batchTotal = ({ counts }: BackgroundBatch): number =>
  Object.values(counts).reduce((sum, n) => sum + n, 0)

const batchName = (batch: BackgroundBatch): string =>
  ({
    pasted: `Batch of ${batchTotal(batch)}`,
    recapture: 'Recapture',
    link: 'Capture link'
  })[batch.kind]

export const batchTitle = (batch: BackgroundBatch): string =>
  `${batchName(batch)} · ${batch.caseName}`

/** The notice of a Batch that ended with failures, from frame 4. */
export function batchEndText(batch: BackgroundBatch): { title: string; description: string } {
  const { failed, stored } = batch.counts
  const [failures, stay] =
    failed === 1
      ? ['1 failure', 'failure stays in Background Jobs until you retry or dismiss it']
      : [`${failed} failures`, 'failures stay in Background Jobs until you retry or dismiss them']
  return {
    title: `${batchName(batch)} ended with ${failures}`,
    description: `${stored || 'None'} stored in ${batch.caseName}. The ${stay}.`
  }
}

const COUNT_WORDS: ReadonlyArray<[BackgroundJobState, string]> = [
  ['stored', 'stored'],
  ['failed', 'failed'],
  ['skipped', 'skipped'],
  ['cancelled', 'cancelled'],
  ['running', 'running'],
  ['queued', 'waiting'],
  ['held', 'held']
]

/** `8 stored · 2 running · 15 waiting`: each state that has jobs. */
export const countsText = (counts: Counts): string =>
  COUNT_WORDS.filter(([state]) => counts[state] > 0)
    .map(([state, word]) => `${counts[state]} ${word}`)
    .join(' · ')

export function sumCounts(batches: BackgroundBatch[]): Counts {
  const sum = { queued: 0, held: 0, running: 0, stored: 0, skipped: 0, failed: 0, cancelled: 0 }
  for (const { counts } of batches) for (const [state] of COUNT_WORDS) sum[state] += counts[state]
  return sum
}

const TIME = { hour: '2-digit', minute: '2-digit', hourCycle: 'h23' } as const
const DAY = { month: 'short', day: 'numeric' } as const

/** The time a Batch ended, on this machine's clock, as the capture log below the list gives it. */
export function endedText(endedAt: string, now: number): string {
  const ended = new Date(endedAt)
  const today = new Date(now)
  const format: Intl.DateTimeFormatOptions =
    ended.toDateString() === today.toDateString()
      ? TIME
      : ended.getFullYear() === today.getFullYear()
        ? { ...DAY, ...TIME }
        : { year: 'numeric', ...DAY, ...TIME }
  return `ended ${ended.toLocaleString('en-US', format)}`
}

/** Held Batches first, because they wait for the Operator, then those at work, then the ended. */
export function orderBatches(batches: BackgroundBatch[]): BackgroundBatch[] {
  const rank = ({ counts, endedAt }: BackgroundBatch) => (counts.held > 0 ? 0 : endedAt ? 2 : 1)
  return [...batches].sort(
    (a, b) => rank(a) - rank(b) || (b.endedAt ?? '').localeCompare(a.endedAt ?? '')
  )
}

// What a folded Batch shows first. A held job is left out: its header says what it waits for.
const PREVIEW_RANK: Partial<Record<BackgroundJobState, number>> = {
  running: 0,
  failed: 1,
  queued: 2,
  skipped: 3,
  cancelled: 4,
  stored: 5
}

/** The `n` jobs a folded Batch shows, in the order they were queued. */
export function previewJobs(jobs: BackgroundJobView[], n: number): BackgroundJobView[] {
  const ranked = jobs.flatMap((job, index) => {
    const rank = PREVIEW_RANK[job.state]
    return rank === undefined ? [] : [{ job, index, rank }]
  })
  return ranked
    .sort((a, b) => a.rank - b.rank || a.index - b.index)
    .slice(0, n)
    .sort((a, b) => a.index - b.index)
    .map(({ job }) => job)
}

/** The address without its scheme, which the row's title holds whole. */
export const addressText = (url: string): string =>
  url.replace(/^https?:\/\//i, '').replace(/^([^/?#]+)\/$/, '$1')
