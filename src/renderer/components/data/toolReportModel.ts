import type {
  Capture,
  InventoryRow,
  InventoryStagedRow,
  StagingToolReportResult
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

// The Tool report tab's model (#2443): which pooled rows are read, where a refusal shows, and
// the record rows the tab lists. The wording follows the drawing accepted on #2299.

// The design's commit-time inspection reads attachments alone (#2299), so a pooled PDF
// (`document`) or image is not read here either. Decision 1 on #2443 leaves to the maintainer
// whether the preview should read every pooled file.
export function readsAsToolReport(row: InventoryRow): row is InventoryStagedRow {
  return row.rowType === 'staged' && row.kind === 'attachment'
}

// The adapter's id and version in the form the design names its reading's Derivation by
// (`transform:<adapter id>.v<version>`, #2299 decision 9), after the tool it reads.
export function adapterName({ tool, id, version }: AdapterDescription): string {
  return `${tool} adapter ${id}.v${version}`
}

export function adapterShortName({ tool, id, version }: AdapterDescription): string {
  return `${tool} ${id}.v${version}`
}

type PoolRefusal = Extract<StagingToolReportResult, { status: 'refused' }>['reason']

const POOL_REASONS: Record<PoolRefusal, string> = {
  changed: 'The stored file does not match its recorded hash.',
  missing: 'The stored file is gone, so it cannot be checked against its recorded hash.',
  not_found: 'The file is no longer in the Staging Pool.'
}

// A refusal carries no adapter, so the bad line and the ambiguous claim cannot name one.
export function refusalReason(refusal: ToolReportRefusal): string {
  switch (refusal.kind) {
    case 'empty-file':
      return 'The file is empty, so no tool can be told from it.'
    case 'unknown-format':
      return 'No adapter reads this format. Birdbrain reads Maigret JSON and Sherlock CSV.'
    case 'ambiguous-format':
      return 'More than one adapter claims this file.'
    case 'invalid-record':
      return refusal.line === undefined
        ? 'The adapter that claims this file could not read one of its lines.'
        : `The adapter that claims this file could not read line ${refusal.line}.`
    case 'size-limit':
      return 'The file is over 32 MB, the limit for a tool report.'
    case 'record-limit':
      return 'The report holds more than 25,000 records, the limit for one reading.'
  }
}

// No adapter recognized these, so they say so in one line in Properties (accepted answer 4 on
// #2299) and no Tool report tab shows on every ordinary attachment.
const UNRECOGNIZED: ReadonlySet<ToolReportRefusal['kind']> = new Set([
  'empty-file',
  'unknown-format',
  'size-limit'
])

export type ToolReportOutcome =
  | { place: 'list'; report: ToolReportSuccess }
  | { place: 'refused'; reason: string }
  | { place: 'properties'; reason: string }

// `recordedSize` is the pooled row's size at arrival. Main answers the size limit before it
// compares hashes (#2421), so a file that arrived within the limit and is over it now is not
// the file that arrived, and says so as a changed file does.
export function toolReportOutcome(
  result: StagingToolReportResult,
  recordedSize: number | null
): ToolReportOutcome {
  if (result.status === 'refused') return { place: 'refused', reason: POOL_REASONS[result.reason] }
  const { report } = result
  if (report.ok) return { place: 'list', report }
  if (
    report.refusal.kind === 'size-limit' &&
    recordedSize !== null &&
    recordedSize <= MAX_REPORT_BYTES
  ) {
    return { place: 'refused', reason: POOL_REASONS.changed }
  }
  const reason = refusalReason(report.refusal)
  return UNRECOGNIZED.has(report.refusal.kind)
    ? { place: 'properties', reason }
    : { place: 'refused', reason }
}

export const NOT_READ = 'Not read as a tool report.'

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
