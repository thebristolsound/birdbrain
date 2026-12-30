import type { StagingCommitOutcome } from '@shared/types'
import { derivationNotice, nameList } from '@renderer/lib/derivationNotice'
import { adapterName, unrecordedReason } from '@renderer/components/data/toolReportModel'

// The one notice a commit gives of what was read from its files: tool reports (#2299, frame 11 of
// the accepted drawing), joined to what PDFs and images say (`derivationNotice.ts`).

export interface CommitNotice {
  level: 'success' | 'info' | 'warn'
  title: string
  description: string
}

type NameOf = Parameters<typeof derivationNotice>[1]
type Committed = Extract<StagingCommitOutcome, { status: 'committed' }>
type Refused = Extract<StagingCommitOutcome, { status: 'refused' }>

const recordsOf = (count: number): string =>
  `${count.toLocaleString('en-US')} ${count === 1 ? 'record' : 'records'}`

/** What a commit made of one attachment, or null for a file that is no tool report. */
type Reading =
  | { kind: 'recorded'; adapter: string; count: number }
  | { kind: 'too-large' | 'unchecked' }
  | { kind: 'not-recorded'; why: string }

function readingOf({ toolReport }: Committed): Reading | null {
  if (!toolReport) return null
  if (toolReport.status === 'recorded') {
    const { adapter, recordCount } = toolReport
    return { kind: 'recorded', adapter: adapterName(adapter), count: recordCount }
  }
  if (toolReport.status === 'unchecked') return { kind: 'unchecked' }
  if (toolReport.status === 'unread') {
    const { kind } = toolReport.refusal
    if (kind === 'unknown-format' || kind === 'empty-file') return null
    if (kind === 'size-limit') return { kind: 'too-large' }
  }
  const why = unrecordedReason(toolReport) ?? ''
  // It follows a colon.
  return { kind: 'not-recorded', why: why.charAt(0).toLowerCase() + why.slice(1) }
}

const NOT_RECORDED = 'as a tool report, not recorded:'

function ofOneFile(name: string, reading: Reading): CommitNotice {
  switch (reading.kind) {
    case 'recorded':
      return {
        level: 'success',
        title: `Committed ${name}`,
        description: `The ${reading.adapter} read ${recordsOf(reading.count)} from it.`
      }
    case 'too-large':
      return {
        level: 'info',
        title: 'File committed; too large for automatic report reading',
        description: name
      }
    case 'unchecked':
      return {
        level: 'info',
        title: 'File committed; automatic report reading could not be checked',
        description: name
      }
    case 'not-recorded':
      return {
        level: 'warn',
        title: `Committed ${name}`,
        description: `Recognized ${NOT_RECORDED} ${reading.why}`
      }
  }
}

const NAMED_COUNTS = 3

function ofManyFiles(readings: { name: string; reading: Reading }[], committed: number): string {
  const sentences: string[] = []
  const recorded = readings.flatMap(({ reading }) =>
    reading.kind === 'recorded' ? [reading.count] : []
  )
  if (recorded.length === 1) {
    sentences.push(`1 read as a tool report, with ${recordsOf(recorded[0])}.`)
  } else if (recorded.length > 1) {
    const total = recorded.reduce((sum, count) => sum + count, 0)
    const counts =
      recorded.length > NAMED_COUNTS
        ? `${recordsOf(total)} in all`
        : `${new Intl.ListFormat('en-GB').format(
            recorded.map((count) => count.toLocaleString('en-US'))
          )} records`
    sentences.push(`${recorded.length} read as tool reports, with ${counts}.`)
  }
  const countOf = (kind: Reading['kind']): number =>
    readings.filter(({ reading }) => reading.kind === kind).length
  const tooLarge = countOf('too-large')
  if (tooLarge > 0) sentences.push(`${tooLarge} too large for automatic report reading.`)
  const unchecked = countOf('unchecked')
  if (unchecked > 0) {
    sentences.push(`${unchecked} could not be checked for automatic report reading.`)
  }
  const byReason = new Map<string, string[]>()
  for (const { name, reading } of readings) {
    if (reading.kind !== 'not-recorded') continue
    byReason.set(reading.why, [...(byReason.get(reading.why) ?? []), name])
  }
  for (const [why, names] of byReason) {
    sentences.push(`${nameList(names)}: recognized ${NOT_RECORDED} ${why}`)
  }
  const others = committed - readings.length
  if (others > 0) {
    sentences.push(`${others} not read as ${others === 1 ? 'a tool report' : 'tool reports'}.`)
  }
  return sentences.join(' ')
}

/**
 * One notice for the whole commit, or null when there is nothing to say: a file that is no tool
 * report gives none on its own.
 */
export function commitNotice(
  outcomes: StagingCommitOutcome[],
  nameOf: NameOf
): CommitNotice | null {
  const committed = outcomes.filter((outcome) => outcome.status === 'committed')
  const readings = committed.flatMap((outcome) => {
    const reading = readingOf(outcome)
    return reading ? [{ name: nameOf(outcome) ?? 'the file', reading }] : []
  })
  const unrecorded = derivationNotice(outcomes, nameOf)
  if (readings.length === 0) {
    if (!unrecorded) return null
    const { title, description, failed } = unrecorded
    return { level: failed ? 'warn' : 'info', title, description }
  }
  if (committed.length === 1) return ofOneFile(readings[0].name, readings[0].reading)
  const reports = ofManyFiles(readings, committed.length)
  // ADR-0061, ruling 9: a report that was recognized and not recorded is a warning.
  const lacksReport = readings.some(({ reading }) => reading.kind === 'not-recorded')
  // What a PDF or an image lacks comes first and as it stands, with the reports after it.
  if (unrecorded) {
    return {
      level: unrecorded.failed || lacksReport ? 'warn' : 'info',
      title: unrecorded.title,
      description: `${unrecorded.description} ${reports}`
    }
  }
  const allRecorded = readings.every(({ reading }) => reading.kind === 'recorded')
  return {
    level: lacksReport ? 'warn' : allRecorded ? 'success' : 'info',
    title: `Committed ${committed.length} files`,
    description: reports
  }
}

// A commit refused for want of an Operator name has a notice of its own.
const REFUSED: Record<Exclude<Refused['reason'], 'operator_name_required'>, string> = {
  changed: 'The stored file changed after it was uploaded, so its SHA-256 no longer matches.',
  missing: 'The stored file is missing from the Case folder.',
  // A second Commit of a row that the first one took out of the pool ends here too.
  not_found:
    'The file is no longer in the Staging Pool; it may have been committed or discarded already.'
}

/**
 * One notice for the files a commit refused and why, or null when it refused none. A commit that
 * failed is left out: main logs it, and `mainLogBridge.ts` shows that.
 */
export function refusalNotice(
  outcomes: StagingCommitOutcome[],
  nameOf: (ids: { stagingId: string }) => string | undefined
): Pick<CommitNotice, 'title' | 'description'> | null {
  const byReason = new Map<string, string[]>()
  for (const outcome of outcomes) {
    if (outcome.status !== 'refused' || outcome.reason === 'operator_name_required') continue
    const why = REFUSED[outcome.reason]
    byReason.set(why, [...(byReason.get(why) ?? []), nameOf(outcome) ?? 'a pooled file'])
  }
  const names = [...byReason.values()].flat()
  if (names.length === 0) return null
  if (names.length === 1) {
    return { title: `Not committed: ${names[0]}`, description: [...byReason.keys()][0] }
  }
  return {
    title: `Not committed: ${names.length} files`,
    description: [...byReason].map(([why, files]) => `${nameList(files)}: ${why}`).join(' ')
  }
}
