import { Fragment, useRef, useState, type KeyboardEvent, type ReactNode } from 'react'
import { Badge, Button } from '@renderer/components/ui'
import { cn } from '@renderer/lib/utils'
import { EntityContextMenu } from '@renderer/components/contextmenu/EntityContextMenu'
import type { EntityMenuTarget } from '@renderer/components/contextmenu/entityMenu'
import { checkLabel, checkSentence, checkTone } from '@renderer/components/data/checkState'
import { formatBytes, formatStamp } from '@renderer/components/data/dataFormat'
import { dateTitle, type ArtifactRow } from '@renderer/components/data/dataTableModel'

export const COMMIT_TITLE = 'Add this file to the Case as an Exhibit and record it in the Manifest'

// Inline Commit and Discard for pooled rows (X16, X38), the routes the staged
// menu items accelerate.
export interface StagingRowActions {
  commit: (id: string) => void
  discard: (id: string) => void
  pending: boolean
}

interface ArtifactTableProps {
  rows: ArtifactRow[]
  // The Uncommitted files list, which has columns of its own.
  staging?: boolean
  selectedId: string | null
  onSelect: (id: string) => void
  // Modifier-click toggles a row in or out of the multi-selection (#1552),
  // leaving the single selection that drives the strip where it was.
  multiSelectedIds?: ReadonlySet<string>
  onToggleMulti?: (id: string) => void
  // Enter on a focused row, or a double-click: the inline route for the
  // menu's Open in Captures (#1151).
  onOpen?: (row: ArtifactRow) => void
  stagingActions?: StagingRowActions
  emptyMessage: string
  menuTargetFor?: (row: ArtifactRow) => EntityMenuTarget | null
}

function MaybeMenu({ target, children }: { target: EntityMenuTarget | null; children: ReactNode }) {
  return target ? (
    <EntityContextMenu target={target}>{children}</EntityContextMenu>
  ) : (
    <Fragment>{children}</Fragment>
  )
}

const FILE_COLUMNS =
  'minmax(160px,1fr) minmax(48px,84px) minmax(64px,130px) minmax(100px,180px) minmax(70px,118px)'
const STAGING_COLUMNS =
  'minmax(140px,1fr) minmax(60px,84px) minmax(48px,72px) minmax(70px,118px) 164px'

function CheckCell({ row }: { row: ArtifactRow }) {
  if (!row.check) return null
  const tone = checkTone(row.check)
  const label = checkLabel(row.check)
  return tone ? (
    <Badge variant={tone} className="min-w-0 max-w-full font-sans">
      <span className="truncate">{label}</span>
    </Badge>
  ) : (
    <span className={row.check.state === 'matched' ? 'text-text-muted' : 'text-text-faint'}>
      {label}
    </span>
  )
}

// Name, Exhibit, Kind, Last check and Date; the uncommitted list has Size, and Commit and Discard,
// in place of the check, which never reads a pooled file. A problem is a badge with words in Last
// check, so color is never its only sign. Size and SHA-256 are in the details.
export function ArtifactTable({
  rows,
  staging = false,
  selectedId,
  onSelect,
  multiSelectedIds,
  onToggleMulti,
  onOpen,
  stagingActions,
  emptyMessage,
  menuTargetFor
}: ArtifactTableProps) {
  const tableRef = useRef<HTMLDivElement>(null)
  // Roving tab stop: one row is reachable by Tab and the arrow keys walk the
  // rest, so a long table costs one press. The stop follows focus, so Tab
  // leaves from the row the operator is on and re-entry lands there again;
  // until a row has been focused it is the selected row, else the first.
  const [focusedId, setFocusedId] = useState<string | null>(null)
  const has = (id: string | null) => id !== null && rows.some((r) => r.id === id)
  const tabStopId = has(focusedId)
    ? focusedId
    : has(selectedId)
      ? selectedId
      : (rows[0]?.id ?? null)

  // Grid cell navigation. Left and Right walk a row's inline controls (the
  // staged row's Commit and Discard) with the row itself as the first stop;
  // Up, Down, Home and End move between rows from anywhere in a row.
  function moveRowFocus(event: KeyboardEvent<HTMLDivElement>): boolean {
    const row = event.currentTarget
    const onRow = event.target === row
    const controls = Array.from(row.querySelectorAll<HTMLElement>('[data-cell-control]'))
    const at = onRow ? -1 : controls.indexOf(event.target as HTMLElement)
    // Tab from a control: focus the row first so sequential navigation runs
    // from there and leaves the grid in one press, in either direction.
    if (event.key === 'Tab') {
      if (!onRow) row.focus()
      return true
    }
    if (event.key === 'ArrowRight') {
      const next = controls[at + 1]
      if (!next) return true
      event.preventDefault()
      next.focus()
      return true
    }
    if (event.key === 'ArrowLeft') {
      if (onRow) return true
      event.preventDefault()
      ;(controls[at - 1] ?? row).focus()
      return true
    }
    const keys = ['ArrowDown', 'ArrowUp', 'Home', 'End']
    if (!keys.includes(event.key)) return false
    const items = Array.from(
      tableRef.current?.querySelectorAll<HTMLElement>('[data-artifact-row]') ?? []
    )
    const index = items.indexOf(row)
    const next =
      event.key === 'Home'
        ? 0
        : event.key === 'End'
          ? items.length - 1
          : Math.min(items.length - 1, Math.max(0, index + (event.key === 'ArrowDown' ? 1 : -1)))
    event.preventDefault()
    items[next]?.focus()
    return true
  }

  function onRowKey(event: KeyboardEvent<HTMLDivElement>, row: ArtifactRow) {
    if (moveRowFocus(event)) return
    if (event.target !== event.currentTarget) return
    // Only the row's own Enter: a keydown bubbling from the inline Commit or
    // Discard button is that button's activation, not an open.
    if (event.key === 'Enter' && onOpen) {
      event.preventDefault()
      onOpen(row)
    }
    if (event.key === ' ') {
      event.preventDefault()
      onSelect(row.id)
    }
  }
  const columns = staging ? STAGING_COLUMNS : FILE_COLUMNS
  return (
    <div className="min-h-0 flex-1 overflow-y-auto overflow-x-hidden" data-testid="artifact-table">
      <div
        ref={tableRef}
        role="grid"
        aria-label={staging ? 'Uncommitted files' : 'Files'}
        aria-rowcount={rows.length + 1}
      >
        <div
          role="row"
          className="sticky top-0 z-[2] grid h-[var(--d-head)] items-center border-b border-l-2 border-border border-l-transparent bg-canvas px-[var(--d-rowpad)] font-display text-[10px] font-semibold uppercase tracking-label text-text-faint"
          style={{ gridTemplateColumns: columns }}
        >
          <span role="columnheader">Name</span>
          {!staging && <span role="columnheader">Exhibit</span>}
          <span role="columnheader">Kind</span>
          {staging ? (
            <span role="columnheader" className="pr-3.5 text-right">
              Size
            </span>
          ) : (
            <span role="columnheader">Last check</span>
          )}
          <span role="columnheader">{staging ? 'Added (UTC)' : 'Date (UTC)'}</span>
          {staging && <span role="columnheader" aria-label="Commit or discard" />}
        </div>
        {rows.map((row) => {
          const selected = row.id === selectedId
          const multi = multiSelectedIds?.has(row.id) ?? false
          return (
            <MaybeMenu key={row.id} target={menuTargetFor?.(row) ?? null}>
              <div
                role="row"
                tabIndex={row.id === tabStopId ? 0 : -1}
                data-artifact-row
                aria-selected={selected || multi}
                data-multi-selected={multi || undefined}
                data-testid={`artifact-row-${row.id}`}
                onClick={(event) => {
                  if ((event.metaKey || event.ctrlKey) && onToggleMulti) onToggleMulti(row.id)
                  else onSelect(row.id)
                }}
                onDoubleClick={() => onOpen?.(row)}
                onFocus={() => setFocusedId(row.id)}
                onKeyDown={(event) => onRowKey(event, row)}
                className={cn(
                  'grid min-h-[var(--d-row)] w-full cursor-pointer items-center border-b border-l-2 border-border px-[var(--d-rowpad)] text-left',
                  selected
                    ? 'border-l-accent bg-accent-subtle'
                    : multi
                      ? 'border-l-accent bg-accent/[0.09]'
                      : 'border-l-transparent hover:bg-elevated'
                )}
                style={{ gridTemplateColumns: columns }}
              >
                <span role="gridcell" className="flex min-w-0 items-center gap-1.5 py-1 pr-2.5">
                  <span
                    className={cn(
                      'min-w-0 truncate text-xs',
                      selected ? 'text-text-primary' : 'text-text-secondary'
                    )}
                    title={row.name}
                  >
                    {row.name}
                  </span>
                  {row.staged && row.path !== null && !row.exists && (
                    <Badge variant="danger" className="font-sans">
                      Missing
                    </Badge>
                  )}
                </span>
                {!staging && (
                  <span
                    role="gridcell"
                    className="truncate pr-2 text-xs text-text-muted"
                    title={row.exhibitDetail}
                  >
                    {row.exhibit}
                  </span>
                )}
                <span
                  role="gridcell"
                  className="truncate pr-2 text-xs text-text-muted"
                  title={row.kind}
                >
                  {row.kind}
                </span>
                {staging ? (
                  <span
                    role="gridcell"
                    className="pr-3.5 text-right text-[11px] tabular-nums text-text-muted"
                  >
                    {formatBytes(row.sizeBytes)}
                  </span>
                ) : (
                  <span
                    role="gridcell"
                    className="flex min-w-0 items-center pr-2 text-xs"
                    title={row.check ? checkSentence(row.check, row.raw) : undefined}
                    data-testid={`last-check-${row.id}`}
                  >
                    <CheckCell row={row} />
                  </span>
                )}
                <span
                  role="gridcell"
                  className="truncate text-[11px] tabular-nums text-text-faint"
                  title={dateTitle(row)}
                >
                  {formatStamp(row.date)}
                </span>
                {staging && (
                  <span
                    role="gridcell"
                    className="flex items-center justify-end gap-1"
                    onClick={(e) => e.stopPropagation()}
                    onDoubleClick={(e) => e.stopPropagation()}
                  >
                    <Button
                      variant="outline"
                      size="sm"
                      className="h-6"
                      tabIndex={-1}
                      data-cell-control
                      disabled={!stagingActions || stagingActions.pending}
                      title={COMMIT_TITLE}
                      onClick={() => stagingActions?.commit(row.id)}
                      data-testid={`staging-commit-${row.id}`}
                    >
                      Commit
                    </Button>
                    <Button
                      variant="outline"
                      size="sm"
                      className="h-6"
                      tabIndex={-1}
                      data-cell-control
                      disabled={!stagingActions || stagingActions.pending}
                      onClick={() => stagingActions?.discard(row.id)}
                      data-testid={`staging-discard-${row.id}`}
                    >
                      Discard…
                    </Button>
                  </span>
                )}
              </div>
            </MaybeMenu>
          )
        })}
      </div>
      {rows.length === 0 && (
        <div className="p-9 text-center text-xs text-text-faint">{emptyMessage}</div>
      )}
    </div>
  )
}
