import type { ReactNode } from 'react'
import { ChevronRight } from 'lucide-react'
import type { Capture, InventoryRow } from '@shared/types'
import {
  checkFindings,
  checkLabel,
  checkTone,
  derivedFinding,
  type RowContext
} from '@renderer/components/data/checkState'
import { formatBytes, formatExactUtc } from '@renderer/components/data/dataFormat'
import { canSaveCopy, parentOf } from '@renderer/components/data/dataTableModel'
import { derivedFilesOf, derivedName, kindSingular } from '@renderer/components/data/dataTreeModel'
import { Fact, FactList, MoreDetails } from '@renderer/components/data/MoreDetails'
import type { ToolReportRecorder } from '@renderer/components/data/useToolReportRecorder'
import { cn } from '@renderer/lib/utils'

interface PropertiesTabProps {
  row: InventoryRow
  rows: InventoryRow[]
  context: RowContext
  capture?: Capture
  // Why a file with no Tool report tab was not read as one (#2443, #2299), or that its reading
  // is not recorded.
  toolReport?: string
  // Present on the Operator's own attachment without a recorded reading (frame 7 on #2299).
  recorder?: ToolReportRecorder
  // The inline route for the menu's Copy SHA-256 and Copy stored path
  // (#1151): a copy button beside each. The SHA-256 goes through
  // onCopyDigest, so an empty or malformed digest is not announced as copied.
  onCopy?: (value: string, label: string) => void
  onCopyDigest?: (value: string, label: string) => void
  // The inline route for the menu's Save a copy (#1194).
  onSaveCopy?: (exhibitId: string) => void
  onShowRow?: (id: string) => void
}

interface Prop {
  label: string
  value: string
  mono?: boolean
  // The value as stored, in the tooltip, when `value` shortens it.
  stored?: string
  // What a copy of this value is announced as; absent means not copyable.
  copyAs?: string
  digest?: boolean
}

// Where an Exhibit came from, in words. A value this build does not know shows as stored.
const SOURCES: Record<string, string> = {
  extension: 'Browser extension',
  background: 'Background Capture',
  duplicate: 'Duplicate of another Capture',
  launched: 'Launched browser',
  'launched-passive': 'Launched browser, without a click',
  companion: 'Companion',
  'manual-upload': 'Added from a file'
}

const sourceName = (origin: string): string => SOURCES[origin] ?? origin

interface FileFacts {
  // What a reader looks for first.
  key: Prop[]
  // The rest, closed at first.
  more: Prop[]
}

const digest = (row: InventoryRow): Prop => ({
  label: 'SHA-256',
  value: row.contentHash,
  mono: true,
  copyAs: row.entity === 'staged-file' ? 'SHA-256 of an uncommitted file' : 'SHA-256',
  digest: true
})

const time = (label: string, iso: string): Prop => ({
  label,
  value: formatExactUtc(iso),
  stored: iso
})

// The recorded size, never a fresh read of the file.
const size = ({ sizeBytes }: InventoryRow): Prop => ({
  label: 'Size when added',
  value: sizeBytes === null ? 'Not recorded' : formatBytes(sizeBytes)
})

const storedPath = ({ path }: InventoryRow): Prop => ({
  label: 'Stored path',
  value: path ?? 'No file recorded',
  mono: true,
  ...(path ? { copyAs: 'stored path' } : {})
})

const manifestEntry = (manifestSeq: number | null): Prop => ({
  label: 'Manifest entry',
  value: manifestSeq === null ? 'None' : String(manifestSeq)
})

function capturedWith(capture: Capture): Prop[] {
  const programs = [
    capture.toolVersion && `Birdbrain ${capture.toolVersion}`,
    capture.extensionVersion && `extension ${capture.extensionVersion}`,
    capture.browserVersion && `browser ${capture.browserVersion}`
  ].filter(Boolean)
  return [
    ...(programs.length > 0 ? [{ label: 'Captured with', value: programs.join(' · ') }] : []),
    ...(capture.userAgent ? [{ label: 'User agent', value: capture.userAgent }] : [])
  ]
}

function factsFor(row: InventoryRow, rows: InventoryRow[], capture?: Capture): FileFacts {
  if (row.entity === 'exhibit') {
    const committed = time('Committed', row.committedAt)
    return {
      key: [
        ...(capture
          ? [{ label: 'Address', value: capture.url }, time('Captured', capture.timestamp)]
          : [committed]),
        size(row),
        digest(row)
      ],
      more: [
        { label: 'Source', value: sourceName(row.origin) },
        ...(capture ? [committed] : []),
        manifestEntry(row.manifestSeq),
        storedPath(row),
        ...(capture ? capturedWith(capture) : [])
      ]
    }
  }
  if (row.entity === 'derived-file') {
    return {
      key: [
        { label: 'Made from', value: parentOf(row, rows)?.name ?? row.parentExhibitId },
        time('Created', row.createdAt),
        digest(row)
      ],
      more: [
        { label: 'Type', value: row.derivation },
        { label: 'Made with', value: row.toolVersion },
        size(row),
        manifestEntry(row.manifestSeq),
        storedPath(row)
      ]
    }
  }
  return {
    key: [
      { label: 'Kind', value: kindSingular(row.kind) },
      time('Added', row.arrivedAt),
      ...(row.sourceUrl ? [{ label: 'Downloaded from, as stated', value: row.sourceUrl }] : []),
      size(row),
      digest(row)
    ],
    more: [{ label: 'Source', value: sourceName(row.origin) }, storedPath(row)]
  }
}

const SMALL_BUTTON =
  'rounded px-1.5 py-0.5 text-[11px] text-accent hover:bg-accent-subtle disabled:pointer-events-none disabled:opacity-40'

export function PropertiesTab({
  row,
  rows,
  context,
  capture,
  toolReport,
  recorder,
  onCopy,
  onCopyDigest,
  onSaveCopy,
  onShowRow
}: PropertiesTabProps) {
  const { key, more } = factsFor(row, rows, capture)
  const made = row.entity === 'exhibit' ? derivedFilesOf(rows, row.id) : []
  const findings =
    row.entity === 'exhibit'
      ? checkFindings(row, rows, context)
      : row.entity === 'derived-file'
        ? [derivedFinding(row, context)]
        : []
  const messages = findings.flatMap(({ reason }) => (reason ? [reason] : []))

  const facts = (props: Prop[]): ReactNode =>
    props.map((prop) => {
      const copy = prop.digest ? onCopyDigest : onCopy
      const { copyAs } = prop
      return (
        <Fact key={prop.label} label={prop.label} mono={prop.mono}>
          <span title={prop.stored}>{prop.value}</span>
          {copyAs && copy && (
            <button
              type="button"
              aria-label={`Copy ${copyAs}`}
              className={cn(SMALL_BUTTON, 'ml-2 font-sans')}
              onClick={() => copy(prop.value, copyAs)}
              data-testid={`copy-${prop.label.toLowerCase().replace(/[^a-z0-9]+/g, '-')}`}
            >
              Copy
            </button>
          )}
        </Fact>
      )
    })
  const reportFact = toolReport && (
    <Fact label="Tool report">
      {toolReport}
      {recorder && (
        <>
          <button
            type="button"
            className={cn(SMALL_BUTTON, 'ml-2')}
            disabled={recorder.pending}
            onClick={recorder.record}
            data-testid="read-as-tool-report"
          >
            Read as tool report
          </button>
          {recorder.failure && (
            <p
              role="alert"
              className="mt-1 text-danger-fg"
              data-testid="tool-report-recording-failure"
            >
              {recorder.failure}
            </p>
          )}
        </>
      )}
    </Fact>
  )

  return (
    <div className="space-y-4 p-4" data-testid="properties-tab">
      <FactList testId="key-facts">
        {facts(key)}
        {recorder && reportFact}
      </FactList>
      {onSaveCopy && canSaveCopy(row) && (
        <button
          type="button"
          className={cn(SMALL_BUTTON, '-ml-1.5 text-xs')}
          onClick={() => onSaveCopy(row.id)}
          data-testid="save-copy"
        >
          Save a copy…
        </button>
      )}
      {made.length > 0 && (
        <section data-testid="made-files">
          <h3 className="mb-1.5 text-xs font-semibold text-text-primary">
            Made by Birdbrain from this file
          </h3>
          <ul className="border-y border-border">
            {made.map((file) => {
              const finding = derivedFinding(file, context)
              const tone = checkTone(finding)
              return (
                <li key={file.id} className="border-b border-border last:border-b-0">
                  <button
                    type="button"
                    onClick={() => onShowRow?.(file.id)}
                    className="flex w-full items-center gap-2 px-1.5 py-1.5 text-left text-xs text-text-secondary hover:bg-elevated"
                    data-testid={`made-file-${file.id}`}
                  >
                    <span className="min-w-0 flex-1 truncate">{derivedName(file.derivation)}</span>
                    <span
                      className={
                        tone === 'danger'
                          ? 'text-danger-fg'
                          : tone === 'warning'
                            ? 'text-warning-fg'
                            : 'text-text-muted'
                      }
                    >
                      {checkLabel(finding)}
                    </span>
                    <ChevronRight aria-hidden size={12} className="shrink-0 text-text-faint" />
                  </button>
                </li>
              )
            })}
          </ul>
        </section>
      )}
      <MoreDetails testId="more-details">
        <FactList>
          {facts(more)}
          {!recorder && reportFact}
          {messages.length > 0 && (
            <Fact label="Check message">
              {messages.map((message) => (
                <span key={message} className="block">
                  {message}
                </span>
              ))}
            </Fact>
          )}
        </FactList>
      </MoreDetails>
    </div>
  )
}
