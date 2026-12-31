import { useMemo, useState } from 'react'
import { LoaderCircle, TriangleAlert } from 'lucide-react'
import type { Capture } from '@shared/types'
import { Badge, Button, Skeleton } from '@renderer/components/ui'
import { formatUtcTimestamp } from '@renderer/components/captures/waybackPanelModel'
import { cn } from '@renderer/lib/utils'
import {
  adapterName,
  adapterShortName,
  filterCounts,
  heldLabel,
  NOT_READ,
  recordRows,
  selectedAddresses,
  similarNotice,
  type RecordFilter,
  type RecordRow,
  type ReportReading,
  type ToolReportOutcome
} from '@renderer/components/data/toolReportModel'
import type { ToolReportRecorder } from '@renderer/components/data/useToolReportRecorder'
import type { ToolReportCapture } from '@renderer/components/data/useToolReportCapture'
import type { ToolReportSuccess } from '../../../packages/tool-report/index'

// The Tool report tab: the preview of a pooled file (#2443), frames 1 to 5 of the drawing accepted
// on #2299, the same preview of a committed one, and its recorded list, frame 6. Every field
// a report holds renders as React text: no address is a link, nothing is fetched, and the one
// outbound action is Capture, through the queue's `enqueue`.

interface ToolReportTabProps {
  // Absent while the file is read.
  outcome: Exclude<ToolReportOutcome, { place: 'properties' }> | undefined
  captures: readonly Capture[]
  capture: ToolReportCapture
  recorder: ToolReportRecorder
  onOpenCapture: (captureId: string) => void
}

export function ToolReportTab({
  outcome,
  captures,
  capture,
  recorder,
  onOpenCapture
}: ToolReportTabProps) {
  if (outcome === undefined) {
    return (
      <div className="flex flex-col gap-2.5 p-3.5" data-testid="tool-report-reading">
        <p className="flex items-start gap-2 text-xs text-text-muted">
          <LoaderCircle
            aria-hidden
            className="mt-px h-3.5 w-3.5 shrink-0 animate-spin text-accent"
          />
          Reading the file. A report is read whole or not at all.
        </p>
        <Skeleton className="h-2 w-[90%] rounded-sm bg-hover" />
        <Skeleton className="h-2 w-[70%] rounded-sm bg-hover" />
        <Skeleton className="h-2 w-[80%] rounded-sm bg-hover" />
      </div>
    )
  }
  if (outcome.place !== 'list') {
    return (
      <p
        className="flex items-start gap-2 p-3.5 text-xs text-danger-fg"
        data-testid="tool-report-refused"
      >
        <TriangleAlert aria-hidden className="mt-px h-3.5 w-3.5 shrink-0" />
        <span>
          {outcome.place === 'refused'
            ? `${NOT_READ} ${outcome.reason} No records are shown.`
            : `${outcome.reason} This is not an empty report.`}
        </span>
      </p>
    )
  }
  const { report, reading } = outcome
  if (report.records.length === 0) {
    return (
      <div
        className="@container/report flex flex-col gap-2.5 p-3.5"
        data-testid="tool-report-empty"
      >
        {reading.kind === 'recorded' && (
          <>
            <div className="flex flex-wrap items-center gap-3">
              <ReadingHeader reading={reading} adapter={report.adapter} />
            </div>
            <NewerAdapter reading={reading} adapter={report.adapter} recorder={recorder} />
          </>
        )}
        <p className="flex items-start gap-2 text-xs text-text-secondary">
          <span aria-hidden className="mt-[5px] h-1.5 w-1.5 shrink-0 rounded-full bg-control" />
          Read by the {adapterName(report.adapter)}: 0 records. Nothing to capture.
        </p>
        <div className="flex justify-end">
          <Button size="sm" disabled data-testid="tool-report-capture">
            Capture
          </Button>
        </div>
      </div>
    )
  }
  return (
    <RecordList
      report={report}
      reading={reading}
      captures={captures}
      capture={capture}
      recorder={recorder}
      onOpenCapture={onOpenCapture}
    />
  )
}

type Recorded = Extract<ReportReading, { kind: 'recorded' }>

// The pill and the line beside it, which tell a stored list from a preview.
function ReadingHeader({
  reading,
  adapter
}: {
  reading: ReportReading
  adapter: ToolReportSuccess['adapter']
}) {
  const recorded = reading.kind === 'recorded'
  return (
    <>
      {recorded ? (
        <Badge
          variant="success"
          size="default"
          className="text-[11px]"
          data-testid="tool-report-anchored"
        >
          anchored
        </Badge>
      ) : (
        <Badge
          variant="outline"
          size="default"
          className="border-dashed border-border-strong text-[11px] text-text-muted"
          data-testid="tool-report-not-anchored"
        >
          not anchored
        </Badge>
      )}
      <span
        className="hidden text-xs font-medium text-text-primary @2xl/report:inline"
        data-testid="tool-report-adapter"
      >
        {recorded
          ? `Recorded ${formatUtcTimestamp(reading.recordedAt)} · ${adapterName(adapter)}`
          : `Preview · read by the ${adapterName(adapter)}`}
      </span>
      <span className="text-[11px] text-text-muted @2xl/report:hidden">
        {adapterShortName(adapter)}
      </span>
      {recorded && reading.earlierVersion !== null && (
        <span className="text-[11px] text-text-muted" data-testid="tool-report-earlier">
          An earlier reading, v{reading.earlierVersion}, is in the Manifest.
        </span>
      )}
    </>
  )
}

// A corrected adapter reads a file again only when the Operator asks.
function NewerAdapter({
  reading: { newerVersion },
  adapter,
  recorder
}: {
  reading: Recorded
  adapter: ToolReportSuccess['adapter']
  recorder: ToolReportRecorder
}) {
  if (newerVersion === null) return null
  return (
    <div
      className="flex shrink-0 flex-wrap items-center gap-2 border-b border-border bg-canvas px-3.5 py-2 text-xs text-text-secondary"
      data-testid="tool-report-newer"
    >
      <span className="min-w-0 flex-1">
        This version of Birdbrain has the {adapterName({ ...adapter, version: newerVersion })}. Its
        reading is added beside this one; neither is replaced.
      </span>
      <Button
        variant="outline"
        size="sm"
        disabled={recorder.pending}
        onClick={recorder.record}
        data-testid="tool-report-read-newer"
      >
        Read with v{newerVersion}
      </Button>
      {recorder.failure && (
        <p
          role="alert"
          className="w-full text-danger-fg"
          data-testid="tool-report-recording-failure"
        >
          {recorder.failure}
        </p>
      )}
    </div>
  )
}

const NO_RECORD_OF_REPORT = 'A Capture made from it carries no record of this report.'

function readingNotice(reading: ReportReading): string {
  switch (reading.kind) {
    case 'pooled':
      return 'A Capture made from a preview carries no record of this report. Commit the file to keep one.'
    case 'recorded':
      return `This list is stored, and the Manifest holds its hash. ${NO_RECORD_OF_REPORT}`
    case 'preview':
      if (reading.recording === 'other-member') {
        return 'Only the installation that added this Exhibit can record a reading. This preview is not stored.'
      }
      return reading.recording === 'possible'
        ? `This preview is not stored. ${NO_RECORD_OF_REPORT} Choose Read as tool report in Properties to store the list.`
        : `This preview is not stored. ${NO_RECORD_OF_REPORT}`
  }
}

const FILTERS: { id: RecordFilter; label: string }[] = [
  { id: 'all', label: 'All' },
  { id: 'new', label: 'Not in this Case' },
  { id: 'queued', label: 'Queued' },
  { id: 'held', label: 'In this Case' },
  { id: 'no-address', label: 'No address' }
]

// Below the container width the five columns need, the tab takes frame 5's form: the short
// adapter label and no filters, and each record stacked, site and identifier above the address
// or the held or queued mark. With no filters on screen, every record is listed whichever was
// chosen.
const ROW_GRID =
  'grid grid-cols-[34px_minmax(0,1fr)] items-center gap-x-2.5 px-3.5 @2xl/report:grid-cols-[34px_170px_160px_minmax(0,1fr)_170px]'

function RecordList({
  report,
  reading,
  captures,
  capture: { sent, sending, send, waiting, retryWaiting },
  recorder,
  onOpenCapture
}: {
  report: ToolReportSuccess
  reading: ReportReading
  captures: readonly Capture[]
  capture: ToolReportCapture
  recorder: ToolReportRecorder
  onOpenCapture: (captureId: string) => void
}) {
  const { adapter, records } = report
  const rows = useMemo(() => recordRows(records, captures, waiting), [records, captures, waiting])
  const counts = filterCounts(rows)
  const [filter, setFilter] = useState<RecordFilter>('all')
  // A filter the Case's Captures leave with no record returns to All, rather than listing
  // nothing under a disabled button.
  if (filter !== 'all' && counts[filter] === 0) setFilter('all')
  const [selected, setSelected] = useState<ReadonlySet<number>>(() => new Set())

  // A record selected before its address was queued, or held by the Case, no longer counts.
  const selectedCount = rows.filter((row) => row.filter === 'new' && selected.has(row.key)).length
  const allSelected = counts.new > 0 && selectedCount === counts.new
  const addresses = selectedAddresses(rows, selected)

  function toggle(key: number) {
    setSelected((current) => {
      const next = new Set(current)
      if (next.has(key)) next.delete(key)
      else next.add(key)
      return next
    })
  }
  function selectAll() {
    setSelected(new Set(rows.filter((row) => row.filter === 'new').map(({ key }) => key)))
  }
  function capture() {
    send(addresses, () => setSelected(new Set()))
  }

  return (
    <div className="@container/report flex h-full min-h-0 flex-col" data-testid="tool-report">
      <div className="flex shrink-0 flex-wrap items-center gap-3 border-b border-border px-3.5 py-2.5">
        <ReadingHeader reading={reading} adapter={adapter} />
        <div
          role="group"
          aria-label="Show records"
          className="ml-auto hidden overflow-hidden rounded border border-border-strong @2xl/report:inline-flex"
        >
          {FILTERS.map(({ id, label }) => (
            <button
              key={id}
              type="button"
              aria-pressed={filter === id}
              disabled={counts[id] === 0}
              onClick={() => setFilter(id)}
              className={cn(
                'border-l border-border-strong px-2.5 py-1 text-[11px] font-medium first:border-l-0 disabled:opacity-50',
                filter === id ? 'bg-hover text-text-primary' : 'text-text-muted'
              )}
              data-testid={`tool-report-filter-${id}`}
            >
              {label} {counts[id]}
            </button>
          ))}
        </div>
      </div>
      <p
        className="flex shrink-0 items-start gap-2 border-b border-border bg-canvas px-3.5 py-2 text-xs text-text-secondary"
        data-testid="tool-report-notice"
      >
        <span
          aria-hidden
          className={cn(
            'mt-1 h-2 w-2 shrink-0 rounded-full border-[1.5px]',
            reading.kind === 'recorded' ? 'border-success-fg' : 'border-warning-mark'
          )}
        />
        {[readingNotice(reading), similarNotice(report)].filter(Boolean).join(' ')}
      </p>
      {reading.kind === 'recorded' && (
        <NewerAdapter reading={reading} adapter={adapter} recorder={recorder} />
      )}
      {retryWaiting && (
        <div
          role="status"
          className="flex shrink-0 flex-wrap items-center gap-2 border-b border-border px-3.5 py-2 text-xs text-danger-fg"
          data-testid="tool-report-queue-unread"
        >
          <span className="min-w-0">
            Birdbrain cannot tell which records are queued, because the list of waiting Captures
            could not be read.
          </span>
          <Button variant="outline" size="sm" onClick={retryWaiting}>
            Retry
          </Button>
        </div>
      )}
      <div
        role="table"
        aria-label="Records"
        className="min-h-6 flex-1 overflow-auto"
        data-testid="tool-report-list"
      >
        <div
          role="row"
          className={cn(
            ROW_GRID,
            'hidden border-b border-border py-1.5 text-[11px] font-medium text-text-muted @2xl/report:grid'
          )}
        >
          <span role="columnheader">
            <input
              type="checkbox"
              aria-label="Select all not in this Case"
              checked={allSelected}
              disabled={counts.new === 0}
              ref={(input) => {
                if (input) input.indeterminate = selectedCount > 0 && !allSelected
              }}
              onChange={() => (allSelected ? setSelected(new Set()) : selectAll())}
              className="accent-accent-fill"
            />
          </span>
          <span role="columnheader">Site</span>
          <span role="columnheader">Identifier</span>
          <span role="columnheader">Address</span>
          <span role="columnheader">In this Case</span>
        </div>
        {rows.map((row) => (
          <RecordLine
            key={row.key}
            row={row}
            outside={filter !== 'all' && row.filter !== filter}
            checked={row.filter === 'new' && selected.has(row.key)}
            onToggle={() => toggle(row.key)}
            onOpenCapture={onOpenCapture}
          />
        ))}
      </div>
      {/* Main's reasons scroll in a panel of bounded height. At the smallest window the panel
          keeps its heading and one reason, and the records one line, so Capture stays on screen. */}
      {sent && (
        <div
          className={cn(
            'flex max-h-32 flex-col border-t border-border px-3.5 py-2 text-xs text-text-secondary',
            sent.rejected.length > 0 ? 'min-h-14' : 'min-h-8'
          )}
          data-testid="tool-report-sent"
        >
          <span className="shrink-0 font-medium text-text-primary">
            {sent.accepted} queued
            {sent.rejected.length > 0 && `, ${sent.rejected.length} rejected`}
          </span>
          {sent.rejected.length > 0 && (
            <ul
              className="mt-1 flex min-h-0 flex-col gap-0.5 overflow-y-auto"
              data-testid="tool-report-rejections"
            >
              {sent.rejected.map(({ url, reason }) => (
                <li key={url} className="min-w-0 break-all text-text-muted">
                  <span className="font-mono text-text-secondary">{url}</span>: {reason}
                </li>
              ))}
            </ul>
          )}
        </div>
      )}
      <div className="flex shrink-0 flex-wrap items-center gap-3 border-t border-border bg-canvas px-3.5 py-2.5 text-xs">
        <span className="font-medium text-text-primary" data-testid="tool-report-selected">
          {allSelected
            ? `All ${counts.new} not in this Case selected`
            : `${selectedCount} selected`}
        </span>
        {counts.new > 0 && (
          <button
            type="button"
            onClick={allSelected ? () => setSelected(new Set()) : selectAll}
            className="text-accent underline underline-offset-2"
            data-testid="tool-report-select-all"
          >
            {allSelected ? 'Clear selection' : `Select all ${counts.new} not in this Case`}
          </button>
        )}
        <div className="flex-1" />
        <span className="hidden text-[11px] text-text-muted @2xl/report:inline">
          Sorted by site · plain text, no address is a link
        </span>
        <Button
          size="sm"
          disabled={addresses.length === 0 || sending}
          onClick={capture}
          data-testid="tool-report-capture"
        >
          {addresses.length > 0 ? `Capture ${addresses.length}` : 'Capture'}
        </Button>
      </div>
    </div>
  )
}

function RecordLine({
  row: { key, record, held, filter },
  outside,
  checked,
  onToggle,
  onOpenCapture
}: {
  row: RecordRow
  // Outside the chosen filter: hidden only at the width that shows the filters.
  outside: boolean
  checked: boolean
  onToggle: () => void
  onOpenCapture: (captureId: string) => void
}) {
  const { site, identifier, similar, address } = record
  const marked = filter === 'held' || filter === 'queued'
  return (
    <div
      role="row"
      className={cn(
        ROW_GRID,
        'border-b border-border py-2 text-xs @2xl/report:h-[30px] @2xl/report:py-0',
        checked && 'bg-accent-subtle',
        outside && '@2xl/report:hidden'
      )}
      data-testid={`tool-report-record-${key}`}
    >
      <span
        role="cell"
        className="row-span-2 self-start @2xl/report:row-span-1 @2xl/report:self-center"
      >
        <input
          type="checkbox"
          aria-label={
            filter === 'held'
              ? 'Already in this Case'
              : filter === 'queued'
                ? 'Already queued'
                : filter === 'no-address'
                  ? 'No address'
                  : `Select ${site}`
          }
          checked={checked}
          disabled={filter !== 'new'}
          onChange={onToggle}
          className="accent-accent-fill"
        />
      </span>
      <span className="flex min-w-0 items-baseline gap-1 @2xl/report:contents">
        <span role="cell" className="min-w-0 truncate text-text-primary">
          {site}
        </span>
        <span aria-hidden className="text-text-muted @2xl/report:hidden">
          ·
        </span>
        <span
          role="cell"
          className={cn(
            'min-w-0 truncate',
            identifier === null ? 'text-[11px] text-text-muted' : 'font-mono text-text-primary'
          )}
        >
          {similar && <span className="font-sans text-[11px] text-text-muted">similar to </span>}
          {identifier ?? 'No identifier'}
        </span>
      </span>
      <span
        role="cell"
        className={cn(
          'min-w-0 truncate',
          address === null ? 'text-[11px] text-text-muted' : 'font-mono text-text-secondary',
          marked && 'hidden @2xl/report:block'
        )}
      >
        {address ?? 'No address'}
      </span>
      <span role="cell" className={cn('min-w-0', !marked && 'hidden @2xl/report:block')}>
        {held && (
          <span className="inline-flex max-w-full items-center gap-1.5 text-[11px] text-hue-teal-fg">
            <span aria-hidden className="h-1.5 w-1.5 shrink-0 rounded-full bg-current" />
            <button
              type="button"
              onClick={() => onOpenCapture(held.id)}
              className="truncate text-text-secondary underline underline-offset-2 hover:text-text-primary"
              data-testid={`tool-report-held-${key}`}
            >
              {heldLabel(held)}
            </button>
          </span>
        )}
        {filter === 'queued' && (
          <span
            className="inline-flex max-w-full items-center gap-1.5 text-[11px] text-text-secondary"
            data-testid={`tool-report-queued-${key}`}
          >
            <span aria-hidden className="h-1.5 w-1.5 shrink-0 rounded-full bg-control" />
            Queued
          </span>
        )}
      </span>
    </div>
  )
}
