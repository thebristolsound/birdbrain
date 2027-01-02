import { ShieldAlert, ShieldCheck, ShieldQuestion } from 'lucide-react'
import { useState, type KeyboardEvent, type ReactNode } from 'react'
import { useQuery } from '@tanstack/react-query'
import type { SharingMembers } from '@shared/types'
import { membersQueryOptions } from '@renderer/lib/api/sharing'
import { MemberCodeChip } from '@renderer/components/sharing/MemberCodeChip'
import { COPY, hueFor } from '@renderer/components/sharing/memberModel'
import type { CaseManifestSnapshot } from '@shared/manifestSnapshot'
import { cn } from '@renderer/lib/utils'
import {
  describeSigner,
  eventName,
  summarizeVerdict,
  toLedgerRows,
  rowsNaming,
  type LedgerRow,
  type NameOf,
  type VerdictTone
} from '@renderer/components/data/ledgerModel'
import { formatStamp, shortHash } from '@renderer/components/data/dataFormat'

const TONE_CLASSES: Record<VerdictTone, string> = {
  intact: 'border-success-line bg-success-surface text-success-fg',
  broken: 'border-danger-line bg-danger-surface text-danger-fg',
  unsupported: 'border-warning-line bg-warning-surface text-warning-fg',
  empty: 'border-border bg-elevated text-text-muted'
}

const TONE_ICONS: Record<VerdictTone, typeof ShieldCheck> = {
  intact: ShieldCheck,
  broken: ShieldAlert,
  unsupported: ShieldQuestion,
  empty: ShieldQuestion
}

// The verdict chip. `unsupported` is its own outcome with its own colour and
// wording (X25): a verifier too old to read the chain never reads as tamper.
export function ChainVerdict({ snapshot }: { snapshot: CaseManifestSnapshot }) {
  const verdict = summarizeVerdict(snapshot.chain, snapshot.head)
  const Icon = TONE_ICONS[verdict.tone]
  return (
    <span
      className={cn(
        'inline-flex items-center gap-1.5 rounded border px-2 py-0.5 text-[11px] font-medium',
        TONE_CLASSES[verdict.tone]
      )}
      title={verdict.detail}
      data-testid="chain-verdict"
      data-tone={verdict.tone}
    >
      <Icon size={11} strokeWidth={1.9} />
      {verdict.text}
    </span>
  )
}

const COLUMNS = '52px 128px 168px 112px minmax(180px,1fr)'
const HASH_COLUMNS = `${COLUMNS} 128px 128px`
const SHARING_TYPES = new Set(['member-add', 'member-revoke', 'merge', 'exclude'])

// The row-level routes (#1151): a click on a row whose entry names a file shows that file, and each
// hash cell copies on click. No context menu: it would hold only those.
export interface LedgerRowActions {
  // Whether a row's entry names a file the Case holds. A row that does not is plain text.
  hasTarget?: (row: LedgerRow) => boolean
  onShowTarget?: (row: LedgerRow) => void
  onCopyHash?: (value: string, label: string) => void
}

// An empty hash is only a statement about the chain when the caller says so
// (`placeholder`): a readable first entry has no previous hash because it is
// the first entry, but an unreadable line's empty hashes mean nothing was
// read, so they render as nothing and offer nothing to copy.
function HashCell({
  value,
  label,
  onCopy,
  placeholder
}: {
  value: string
  label: string
  onCopy?: (value: string, label: string) => void
  placeholder?: string
}) {
  if (!value) return <span className="text-text-faint">{placeholder}</span>
  return (
    <button
      type="button"
      className="truncate text-left text-text-faint hover:text-accent"
      title={`${value}. Click to copy.`}
      onClick={(event) => {
        event.stopPropagation()
        onCopy?.(value, label)
      }}
    >
      {shortHash(value)}
    </button>
  )
}

function LedgerRows({
  rows,
  actions = {},
  members,
  timeline = false,
  technical
}: {
  rows: LedgerRow[]
  actions?: LedgerRowActions
  members?: SharingMembers
  timeline?: boolean
  // With the two hash columns, which are hidden at first.
  technical: boolean
}) {
  const columns = technical ? HASH_COLUMNS : COLUMNS
  return (
    <div className="min-h-0 flex-1 overflow-auto" data-testid="ledger-rows">
      <div
        className="sticky top-0 z-[2] grid h-[var(--d-head)] items-center border-b border-border bg-canvas px-[var(--d-rowpad)] font-display text-[10px] font-semibold uppercase tracking-label text-text-faint"
        style={{ gridTemplateColumns: columns }}
      >
        <span title="Counted from 0">Entry</span>
        <span>Time (UTC)</span>
        <span>Event</span>
        <span>By</span>
        <span>About</span>
        {technical && (
          <>
            <span>Entry hash</span>
            <span>Previous hash</span>
          </>
        )}
      </div>
      {rows.length === 0 ? (
        <div className="p-9 text-center text-xs text-text-faint">No entries.</div>
      ) : (
        rows.map((row) => {
          const actor = members?.members.find((member) => member.installationId === row.actorId)
          const show =
            actions.onShowTarget && (actions.hasTarget?.(row) ?? true)
              ? () => actions.onShowTarget?.(row)
              : undefined
          return (
            <div
              key={row.index}
              className={cn(
                'grid min-h-[var(--d-row)] items-center border-b border-border px-[var(--d-rowpad)] text-xs',
                row.parsed ? 'text-text-muted' : 'text-warning-fg',
                SHARING_TYPES.has(row.type) && 'bg-accent/5',
                show && 'cursor-pointer hover:bg-elevated'
              )}
              style={{ gridTemplateColumns: columns }}
              data-testid={`ledger-row-${row.index}`}
              data-entry-type={row.type}
              tabIndex={show ? 0 : undefined}
              onClick={show}
              onKeyDown={(event: KeyboardEvent<HTMLDivElement>) => {
                // Only the row's own Enter: a keydown bubbling from a hash
                // cell is that button's copy, not a Show target.
                if (event.key === 'Enter' && event.target === event.currentTarget) {
                  show?.()
                }
              }}
            >
              <span className="tabular-nums text-text-faint">
                {timeline ? `${actor?.memberCode ?? '?'}·${row.index}` : row.index}
              </span>
              <span className="tabular-nums" title={row.time || undefined}>
                {row.time ? formatStamp(row.time) : 'No time'}
              </span>
              <span
                className={cn(
                  'truncate pr-2 text-text-secondary',
                  SHARING_TYPES.has(row.type) && 'font-semibold text-text-primary'
                )}
              >
                {eventName(row.type)}
              </span>
              <span className="truncate pr-2" title={row.actorName}>
                {actor && members ? (
                  <MemberCodeChip
                    code={actor.memberCode}
                    hue={hueFor(members.members, members.installationId, actor.installationId)}
                    size={16}
                  />
                ) : (
                  (row.actorName ?? 'Unknown')
                )}
              </span>
              <span className="truncate" title={row.target}>
                {row.target}
              </span>
              {technical && (
                <>
                  <HashCell value={row.entryHash} label="entry hash" onCopy={actions.onCopyHash} />
                  <HashCell
                    value={row.prevHash}
                    label="previous hash"
                    onCopy={actions.onCopyHash}
                    placeholder={row.parsed ? 'First entry' : undefined}
                  />
                </>
              )}
            </div>
          )
        })
      )}
    </div>
  )
}

const TOGGLE = 'text-accent underline underline-offset-2'

function ChainRows({
  snapshot,
  rows,
  actions,
  nameOf,
  children,
  signers = false
}: {
  snapshot: CaseManifestSnapshot
  // The entries to list; all of them unless a file's own are asked for.
  rows?: LedgerRow[]
  actions?: LedgerRowActions
  nameOf?: NameOf
  // Beside the result of the check.
  children?: ReactNode
  // With the signing keys, when the hashes show.
  signers?: boolean
}) {
  const [timeline, setTimeline] = useState(false)
  const [technical, setTechnical] = useState(false)
  const { data: members } = useQuery(membersQueryOptions(snapshot.caseId))
  const listed = rows ?? toLedgerRows(snapshot.entries, snapshot.citationRule, nameOf)
  const ordered = timeline
    ? [...listed].sort((a, b) => a.time.localeCompare(b.time) || a.index - b.index)
    : listed
  return (
    <>
      <div className="flex shrink-0 flex-wrap items-center gap-x-3 gap-y-1.5 border-b border-border bg-surface px-3.5 py-2 text-xs text-text-muted">
        <ChainVerdict snapshot={snapshot} />
        <button
          type="button"
          aria-expanded={technical}
          onClick={() => setTechnical((shown) => !shown)}
          className={TOGGLE}
          data-testid="ledger-technical"
        >
          {technical ? 'Hide hashes and keys' : 'Show hashes and keys'}
        </button>
        {children}
        {signers && technical && snapshot.entries.length > 0 && (
          <div className="w-full space-y-0.5">
            {snapshot.signers.length === 0 ? (
              <p data-testid="ledger-signers">
                Signing keys are listed only when the Manifest check passes.
              </p>
            ) : (
              snapshot.signers.map((segment) => (
                <p
                  key={`${segment.fromIndex}-${segment.toIndex}`}
                  title={
                    segment.source === 'unsigned'
                      ? undefined
                      : (segment.fingerprint ?? 'unreadable key')
                  }
                  data-testid="ledger-signer"
                >
                  {describeSigner(segment)}
                </p>
              ))
            )}
          </div>
        )}
      </div>
      {snapshot.citationRule.prefixed && (
        <div
          className="flex shrink-0 flex-wrap items-center gap-2 border-b border-border px-3.5 py-2 text-xs text-text-muted"
          data-testid="ledger-chain-selector"
        >
          <span>{COPY.chainLabel}</span>
          {[false, true].map((byTime) => (
            <button
              key={String(byTime)}
              type="button"
              aria-pressed={timeline === byTime}
              onClick={() => setTimeline(byTime)}
              className={cn(
                'h-6 rounded border px-2',
                timeline === byTime ? 'border-accent bg-accent-subtle' : 'border-border'
              )}
            >
              {byTime ? COPY.timeline : COPY.byEntry}
            </button>
          ))}
          {timeline && <span>{COPY.chainNoteTimeline}</span>}
        </div>
      )}
      <LedgerRows
        rows={ordered}
        actions={actions}
        members={members}
        timeline={timeline}
        technical={technical}
      />
      {snapshot.citationRule.prefixed && (
        <p className="shrink-0 border-t border-border px-3.5 py-2 text-[11px] leading-relaxed text-text-muted">
          {COPY.ledgerFooter}
        </p>
      )}
    </>
  )
}

// The whole Manifest: every entry in sequence, with the result of its check and the signers from
// the snapshot (X36).
export function ManifestLedgerView({
  snapshot,
  actions,
  nameOf
}: {
  snapshot: CaseManifestSnapshot
  actions?: LedgerRowActions
  nameOf?: NameOf
}) {
  return (
    <div className="flex min-h-0 flex-1 flex-col" data-testid="manifest-ledger-view">
      <ChainRows
        key={snapshot.caseId}
        snapshot={snapshot}
        actions={actions}
        nameOf={nameOf}
        signers
      />
    </div>
  )
}

// The selected file's tab: only the entries that name it, and a route to the rest.
export function ManifestLedgerTab({
  snapshot,
  exhibit,
  actions,
  nameOf,
  onShowAll
}: {
  snapshot: CaseManifestSnapshot
  exhibit: { id: string; contentHash: string }
  actions?: LedgerRowActions
  nameOf?: NameOf
  onShowAll?: () => void
}) {
  return (
    <div className="flex h-full min-h-0 flex-col" data-testid="manifest-ledger-tab">
      <ChainRows
        key={snapshot.caseId}
        snapshot={snapshot}
        rows={rowsNaming(snapshot.entries, exhibit, snapshot.citationRule, nameOf)}
        actions={actions}
      >
        {onShowAll && (
          <button
            type="button"
            onClick={onShowAll}
            className={TOGGLE}
            data-testid="ledger-show-all"
          >
            Show all entries
          </button>
        )}
      </ChainRows>
    </div>
  )
}
