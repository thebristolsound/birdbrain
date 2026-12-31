import type { Capture, InventoryRow } from '@shared/types'
import {
  canSaveCopy,
  exhibitLabel,
  formatBytes,
  UNNUMBERED_NO_OPERATOR
} from '@renderer/components/data/dataTableModel'
import { kindSingular } from '@renderer/components/data/dataTreeModel'
import type { ToolReportRecorder } from '@renderer/components/data/useToolReportRecorder'

interface PropertiesTabProps {
  row: InventoryRow
  rows: InventoryRow[]
  // The Capture row for a Capture Exhibit, for the Collector fields.
  capture?: Capture
  // Why a file with no Tool report tab was not read as one (#2443, #2299), or that its reading
  // is not recorded.
  toolReport?: string
  // Present on the Operator's own attachment without a recorded reading (frame 7 on #2299).
  recorder?: ToolReportRecorder
  // The inline route for the menu's Copy SHA-256 and Copy relative path
  // (#1151): a copy button beside each. The SHA-256 goes through
  // onCopyDigest, so an empty or malformed digest is not announced as copied.
  onCopy?: (value: string, label: string) => void
  onCopyDigest?: (value: string, label: string) => void
  // The inline route for the menu's Save a copy (#1194), beside the path of the file it copies.
  onSaveCopy?: (exhibitId: string) => void
}

interface Prop {
  label: string
  value: string
  mono?: boolean
  // What a copy of this value is announced as; absent means not copyable.
  copyAs?: string
  digest?: boolean
}

// Q10: kind, origin, Exhibit Number, recorded size (labelled as recorded at
// ingest, never a fresh stat), the real relative path, and Collector from the
// four version fields. No Remote address — the app records none. A Derived
// File adds its parent and derivation.
export function propertiesFor(
  row: InventoryRow,
  rows: InventoryRow[],
  capture?: Capture,
  toolReport?: string
): Prop[] {
  const props: Prop[] = []
  if (row.entity === 'exhibit') {
    props.push({ label: 'Kind', value: kindSingular(row.kind) })
    if (toolReport) props.push({ label: 'Tool report', value: toolReport })
    props.push({ label: 'Origin', value: row.origin })
    props.push({
      label: 'Exhibit Number',
      value: row.unnumberedReason ? UNNUMBERED_NO_OPERATOR : exhibitLabel(row)
    })
    props.push({
      label: 'Anchoring',
      value:
        row.manifestSeq === null
          ? 'No Manifest Entry (unanchored)'
          : `Manifest Entry ${row.manifestSeq}`
    })
    props.push({ label: 'Committed', value: row.committedAt })
  } else if (row.entity === 'derived-file') {
    const parent = rows.find((r) => r.entity === 'exhibit' && r.id === row.parentExhibitId)
    props.push({ label: 'Kind', value: 'Derived File' })
    props.push({ label: 'Parent', value: parent?.name ?? row.parentExhibitId })
    props.push({ label: 'Derivation', value: row.derivation })
    props.push({ label: 'Derivation tool', value: row.toolVersion })
    props.push({
      label: 'Anchoring',
      value:
        row.manifestSeq === null
          ? 'No Manifest Entry (unanchored)'
          : `Manifest Entry ${row.manifestSeq}`
    })
    props.push({ label: 'Created', value: row.createdAt })
  } else {
    props.push({ label: 'Kind', value: `${kindSingular(row.kind)} (not anchored)` })
    if (toolReport) props.push({ label: 'Tool report', value: toolReport })
    props.push({ label: 'Origin', value: row.origin })
    if (row.sourceUrl) props.push({ label: 'Stated source', value: row.sourceUrl })
    props.push({ label: 'Arrived', value: row.arrivedAt })
  }
  props.push({
    label: 'SHA-256',
    value: row.contentHash,
    mono: true,
    copyAs: row.entity === 'staged-file' ? 'SHA-256 (not anchored)' : 'SHA-256',
    digest: true
  })
  props.push({ label: 'Size (recorded at ingest)', value: formatBytes(row.sizeBytes) })
  props.push({
    label: 'Relative path',
    value: row.path ?? 'No file recorded',
    mono: true,
    ...(row.path ? { copyAs: 'relative path' } : {})
  })
  if (capture) {
    const collector = [
      capture.toolVersion && `Birdbrain ${capture.toolVersion}`,
      capture.extensionVersion && `extension ${capture.extensionVersion}`,
      capture.browserVersion && `browser ${capture.browserVersion}`
    ]
      .filter(Boolean)
      .join(' · ')
    if (collector) props.push({ label: 'Collector', value: collector })
    if (capture.userAgent) props.push({ label: 'User agent', value: capture.userAgent })
  }
  return props
}

export function PropertiesTab({
  row,
  rows,
  capture,
  toolReport,
  recorder,
  onCopy,
  onCopyDigest,
  onSaveCopy
}: PropertiesTabProps) {
  return (
    <dl
      className="grid grid-cols-[max-content_1fr] gap-x-6 gap-y-2 p-4 text-xs"
      data-testid="properties-tab"
    >
      {propertiesFor(row, rows, capture, toolReport).map((prop) => {
        const copy = prop.digest ? onCopyDigest : onCopy
        return (
          <div key={prop.label} className="contents">
            <dt className="text-text-faint">{prop.label}</dt>
            <dd
              className={
                prop.mono
                  ? 'break-all font-mono text-text-secondary'
                  : 'break-words text-text-secondary'
              }
            >
              {prop.value}
              {prop.copyAs && copy && (
                <button
                  type="button"
                  className="ml-2 rounded px-1.5 py-0.5 text-[10px] text-accent hover:bg-accent-subtle"
                  onClick={() => copy(prop.value, prop.copyAs!)}
                  data-testid={`copy-${prop.label.toLowerCase().replace(/[^a-z0-9]+/g, '-')}`}
                >
                  Copy
                </button>
              )}
              {prop.label === 'Tool report' && recorder && (
                <>
                  <button
                    type="button"
                    className="ml-2 rounded px-1.5 py-0.5 text-[10px] text-accent hover:bg-accent-subtle disabled:pointer-events-none disabled:opacity-40"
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
              {prop.label === 'Relative path' && onSaveCopy && row.entity !== 'staged-file' && (
                <button
                  type="button"
                  className="ml-2 rounded px-1.5 py-0.5 text-[10px] text-accent hover:bg-accent-subtle disabled:pointer-events-none disabled:opacity-40"
                  disabled={!canSaveCopy(row)}
                  onClick={() => onSaveCopy(row.id)}
                  data-testid="save-copy"
                >
                  Save a copy…
                </button>
              )}
            </dd>
          </div>
        )
      })}
    </dl>
  )
}
