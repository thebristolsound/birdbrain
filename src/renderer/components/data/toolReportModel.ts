import type {
  Capture,
  ExhibitToolReportResult,
  InventoryExhibitRow,
  InventoryRow,
  InventoryStagedRow,
  StagingToolReportResult,
  ToolReportRecording
} from '@shared/types'
import { canonicalizeUrl, resolveCaptureForUrl } from '@shared/urlCanonicalize'
import type { WaitingJobs } from '@renderer/lib/api/recapture'
import {
  MAX_REPORT_BYTES,
  type AdapterDescription,
  type ToolReportRecord,
  type ToolReportRefusal,
  type ToolReportSuccess
} from '../../../packages/tool-report/index'

// The Tool report tab's model (#2443, #2299): which rows are read, where a refusal shows, and
// the record rows the tab lists. The wording follows the drawing accepted on #2299.

export type ToolReportRow = InventoryStagedRow | InventoryExhibitRow

// The design's commit-time inspection reads attachments alone (#2299), so a PDF (`document`) or
// an image is not read here either, pooled or committed. Decision 1 on #2443 leaves to the
// maintainer whether the preview should read every pooled file.
export function readsAsToolReport(row: InventoryRow): row is ToolReportRow {
  return row.entity !== 'derived-file' && row.kind === 'attachment'
}

// The reader's id and version in the form the design names its reading's Derivation by
// (`transform:<adapter id>.v<version>`, #2299 decision 9), after the tool it reads.
export function adapterName({ tool, id, version }: AdapterDescription): string {
  return `${tool} reader ${id}.v${version}`
}

// What the tab calls a report: its tool and how many records it lists.
export function reportName({ adapter, records }: ToolReportSuccess): string {
  const count = records.length
  return `${adapter.tool} report, ${count.toLocaleString('en-US')} ${count === 1 ? 'record' : 'records'}`
}

type AnyRefusal = Extract<ExhibitToolReportResult, { status: 'refused' }>['reason']
type ListRefusal = Extract<AnyRefusal, `list-${string}`>
type FileRefusal = Exclude<AnyRefusal, ListRefusal>

// A recorded list is never replaced by a preview, and one that cannot be shown is not an empty one
// (frame 9).
const LIST_REASONS: Record<ListRefusal, string> = {
  'list-changed': 'The stored list does not match its hash in the Manifest, so it is not shown.',
  'list-missing': 'The stored list is not on disk.',
  'list-unreadable': 'This version of Birdbrain cannot read the stored list.'
}

const isListRefusal = (reason: AnyRefusal): reason is ListRefusal =>
  Object.hasOwn(LIST_REASONS, reason)

const FILE_REASONS: Record<Exclude<FileRefusal, 'not_found'>, string> = {
  changed: 'The stored file does not match its recorded hash.',
  missing: 'The stored file is not on disk.',
  unverified: 'The Manifest does not confirm this file.',
  unsupported:
    'This file could not be checked. The Manifest has an entry from a newer version of Birdbrain.'
}

const NOT_FOUND: Record<ToolReportRow['entity'], string> = {
  'staged-file': 'This file is no longer uncommitted. It may have been committed or discarded.',
  exhibit: 'This Exhibit is no longer in the Case.'
}

// A refusal carries no adapter, so the bad line and the ambiguous claim cannot name one.
export function refusalReason(refusal: ToolReportRefusal): string {
  switch (refusal.kind) {
    case 'empty-file':
      return 'The file is empty.'
    case 'unknown-format':
      return 'Birdbrain reads Maigret NDJSON reports and Sherlock CSV reports.'
    case 'ambiguous-format':
      return 'The file matches more than one report format.'
    case 'invalid-record':
      return refusal.line === undefined
        ? 'A line in the file could not be read.'
        : `Line ${refusal.line} could not be read.`
    case 'size-limit':
      return 'The file is over the 32 MB limit for tool reports.'
    case 'record-limit':
      return 'The report has more than 25,000 records, the limit.'
  }
}

// No adapter recognized these files, or none was asked because the Manifest did not confirm the
// file. Each says so in one line in Details (accepted answer 4 on #2299), so that no Tool
// report tab shows on every ordinary attachment.
const NO_TAB: ReadonlySet<ToolReportRefusal['kind'] | FileRefusal> = new Set([
  'empty-file',
  'unknown-format',
  'size-limit',
  'unverified',
  'unsupported'
] as const)

// Where a list the tab shows comes from. A preview is read now and stored nowhere; a recorded one
// is the stored list its entry signs.
export type ReportReading =
  | { kind: 'pooled' }
  | {
      kind: 'preview'
      recording: Extract<ExhibitToolReportResult, { status: 'report' }>['recording']
    }
  | ({ kind: 'recorded' } & Pick<
      Extract<ExhibitToolReportResult, { status: 'recorded' }>,
      'recordedAt' | 'earlierVersion' | 'newerVersion'
    >)

export type ToolReportOutcome =
  | { place: 'list'; report: ToolReportSuccess; reading: ReportReading }
  | { place: 'refused'; reason: string }
  | { place: 'properties'; reason: string }
  // A recorded list that cannot be shown, which is no word on the report.
  | { place: 'unshown'; reason: string }

export const NOT_READ = 'Could not read this as a tool report.'

// A pooled row's size is the one recorded at arrival. Main answers the size limit before it
// compares hashes (#2421), so a file that arrived within the limit and is over it now is not
// the file that arrived, and says so as a changed file does. For an Exhibit, main has already
// compared the signed size.
export function toolReportOutcome(
  result: ExhibitToolReportResult | StagingToolReportResult,
  { entity, sizeBytes }: Pick<ToolReportRow, 'entity' | 'sizeBytes'>
): ToolReportOutcome {
  const placed = (kind: ToolReportRefusal['kind'] | FileRefusal, reason: string) =>
    ({ place: NO_TAB.has(kind) ? 'properties' : 'refused', reason }) as const
  if (result.status === 'refused') {
    const { reason } = result
    if (isListRefusal(reason)) {
      return { place: 'unshown', reason: LIST_REASONS[reason] }
    }
    return placed(reason, reason === 'not_found' ? NOT_FOUND[entity] : FILE_REASONS[reason])
  }
  if (result.status === 'recorded') {
    const { report, recordedAt, earlierVersion, newerVersion } = result
    const reading = { kind: 'recorded', recordedAt, earlierVersion, newerVersion } as const
    return { place: 'list', report, reading }
  }
  const { report } = result
  if (report.ok) {
    const reading: ReportReading =
      'recording' in result ? { kind: 'preview', recording: result.recording } : { kind: 'pooled' }
    return { place: 'list', report, reading }
  }
  if (
    report.refusal.kind === 'size-limit' &&
    entity === 'staged-file' &&
    sizeBytes !== null &&
    sizeBytes <= MAX_REPORT_BYTES
  ) {
    return placed('changed', FILE_REASONS.changed)
  }
  return placed(report.refusal.kind, refusalReason(report.refusal))
}

/** Whether **Read as tool report** is offered: the Exhibit is the Operator's own, and unrecorded. */
export function offersRecording(
  result: ExhibitToolReportResult | StagingToolReportResult
): boolean {
  return 'recording' in result && result.recording === 'possible'
}

/**
 * What Details says of the reading: why a file has no Tool report tab, or, beside the button,
 * that the Case holds no reading of it.
 */
export function propertiesLine(outcome: ToolReportOutcome, offered: boolean): string | undefined {
  if (outcome.place === 'properties' || (offered && outcome.place === 'refused')) {
    return `Not read as a tool report. ${outcome.reason}`
  }
  return offered ? "This report's list is not stored." : undefined
}

// Why the reading of a report was not stored and signed. The other reasons a recorder can give
// belong to a PDF or an image.
const UNRECORDED: Partial<
  Record<Extract<ToolReportRecording, { status: 'unrecorded' }>['reason'], string>
> = {
  'other-member': 'Only the member who added this file can store its list.',
  operator_name_required: 'Set an Operator name in Settings.',
  'exhibit-unconfirmed': 'The Manifest does not confirm this file.',
  'already-recorded': 'A list from this reader version is already stored.'
}
const STOPPED = 'An error occurred. See the log.'

/** Why a recording came to nothing, or null when the reading was recorded. */
export function unrecordedReason(result: ToolReportRecording): string | null {
  switch (result.status) {
    case 'recorded':
      return null
    case 'unread':
      return refusalReason(result.refusal)
    case 'unrecorded':
      return UNRECORDED[result.reason] ?? STOPPED
    case 'unchecked': {
      const { reason } = result
      if (reason === 'failed') return STOPPED
      return reason === 'not_found' ? NOT_FOUND.exhibit : FILE_REASONS[reason]
    }
  }
}

/** What the notice adds when the tool marked records as pages of similar names, or null. */
export function similarNotice({ adapter, records }: ToolReportSuccess): string | null {
  const count = records.filter(({ similar }) => similar).length
  if (count === 0) return null
  return `${adapter.tool} marks ${count.toLocaleString('en-US')} of these as ${
    count === 1 ? 'a similar name' : 'similar names'
  }, not as the account searched for.`
}

export type RecordFilter = 'all' | 'new' | 'queued' | 'held' | 'no-address'

export interface RecordRow {
  // The record's place in the reading, which stays the same however the list sorts.
  key: number
  record: ToolReportRecord
  held: Capture | null
  filter: Exclude<RecordFilter, 'all'>
}

// The app's shared comparison drops the fragment. Here a fragment that starts with `#/` or `#!`
// is kept as written, because a site that routes by it shows another page (#2449).
function addressKey(url: string): string {
  const canonical = canonicalizeUrl(url)
  if (!URL.canParse(url)) return canonical
  const { hash } = new URL(url)
  return /^#[/!]/.test(hash) ? canonical + hash : canonical
}

// Sorted by site, then by source line. Captures are grouped by address key first, so a
// reading of 25,000 records does not compare each one with every Capture. A record the Case
// holds stays held while a recapture of it waits. The held mark compares stored addresses, so a
// Capture that a redirect stored under another address leaves its record neither held nor queued.
export function recordRows(
  records: readonly ToolReportRecord[],
  captures: readonly Capture[],
  waiting: WaitingJobs = new Map()
): RecordRow[] {
  const byAddress = new Map<string, Capture[]>()
  for (const capture of captures) {
    const key = addressKey(capture.url)
    const group = byAddress.get(key)
    if (group) group.push(capture)
    else byAddress.set(key, [capture])
  }
  const queued = new Set([...waiting.values()].map(addressKey))
  return records
    .map((record, key): RecordRow => {
      const { address } = record
      if (address === null) return { key, record, held: null, filter: 'no-address' }
      const same = addressKey(address)
      const held = resolveCaptureForUrl(address, byAddress.get(same) ?? [])
      return { key, record, held, filter: held ? 'held' : queued.has(same) ? 'queued' : 'new' }
    })
    .sort((a, b) => a.record.site.localeCompare(b.record.site) || a.record.line - b.record.line)
}

export function filterCounts(rows: readonly RecordRow[]): Record<RecordFilter, number> {
  const counts = { all: rows.length, new: 0, queued: 0, held: 0, 'no-address': 0 }
  for (const { filter } of rows) counts[filter] += 1
  return counts
}

// The held mark names the Capture by its citation, as the Data screen cites an Exhibit.
export function heldLabel({ exhibitCitation }: Capture): string {
  return exhibitCitation ? `Capture ${exhibitCitation}` : 'Unnumbered Capture'
}

// One address once, however many selected records give it.
export function selectedAddresses(
  rows: readonly RecordRow[],
  selected: ReadonlySet<number>
): string[] {
  const addresses = rows.flatMap(({ key, filter, record: { address } }) =>
    filter === 'new' && address !== null && selected.has(key) ? [address] : []
  )
  return [...new Set(addresses)]
}
