import { RefreshCw } from 'lucide-react'
import type { CaseManifestSnapshot } from '@shared/manifestSnapshot'
import type { SharingMembers, SharingSyncOutcome, SyncState } from '@shared/types'
import { Button, Card, SectionLabel } from '@renderer/components/ui'
import { formatSeq } from '@renderer/components/data/ledgerModel'
import { useSharingMutations } from '@renderer/lib/api/sharing'
import {
  COPY,
  atClock,
  formatClock,
  idleSyncLabel,
  lastMergeOf,
  membersReached,
  syncPillModel
} from '@renderer/components/sharing/memberModel'

interface SyncCardProps {
  caseId: string
  members: SharingMembers
  syncState: SyncState | undefined
  snapshot: CaseManifestSnapshot | undefined
  nowMs: number
  attemptMessage?: string | null
  onOutcome: (outcomes: SharingSyncOutcome[]) => void
  onError: (error: unknown) => void
}

function membersConnected(state: SyncState): string {
  return `${membersReached(state)} connected`
}

// The pill is null when nobody else is on the roster, and this card still
// shows then, so the label is read from the state and not from the pill.
function idleHeadline(state: SyncState): string {
  const label = idleSyncLabel(state)
  return label === 'Synced' ? `${label} · ${membersConnected(state)}` : label
}

// The Sync card (#1514, mock 1a). The headline is the phase; the footer holds
// two facts that can come from different rounds: the last round that completed,
// from the sync state, and the last merge in the local chain.
// No "41 of 63": the IPC reports no total, so the bar is indeterminate.
export function SyncCard({
  caseId,
  members,
  syncState,
  snapshot,
  nowMs,
  attemptMessage,
  onOutcome,
  onError
}: SyncCardProps) {
  const { syncNow } = useSharingMutations()
  const roster = members.members
  const reachableNames = (syncState?.peers ?? [])
    .filter((peer) => peer.reachable)
    .map((peer) => roster.find((m) => m.installationId === peer.installationId)?.operatorName)
    .filter((name): name is string => name !== undefined)
  const syncing = syncState?.phase === 'syncing'
  const pill = syncPillModel(syncState)
  const merge = lastMergeOf(snapshot, roster)

  function run() {
    syncNow.mutate(caseId, {
      onSuccess: (outcomes) => onOutcome(outcomes),
      onError: (error) => onError(error)
    })
  }

  const lastSuccessAt = syncState?.lastSuccessAt ?? null

  return (
    <Card className="flex flex-col p-4" data-testid="sync-card">
      <SectionLabel className="mb-3">Sync</SectionLabel>
      <div className="flex items-center gap-2.5">
        {syncing ? (
          <RefreshCw
            size={14}
            strokeWidth={2.2}
            className="shrink-0 animate-spin text-accent"
            data-testid="sync-spinner"
          />
        ) : null}
        <div className="min-w-0 flex-1" data-testid="sync-headline">
          {syncState?.phase === 'syncing' ? (
            <>
              <div className="text-xs font-medium text-text-primary">
                Syncing with {reachableNames.length > 0 ? reachableNames.join(', ') : 'members'}
              </div>
              <div className="text-[11px] tabular-nums text-text-muted">
                {membersConnected(syncState)}
              </div>
            </>
          ) : syncState?.phase === 'error' || pill?.chrome === 'error' ? (
            <div className="text-xs font-medium text-danger-fg">
              {pill ? pill.title : 'Sync failed'}
            </div>
          ) : attemptMessage ? (
            <div className="text-xs font-medium text-warning-fg" role="status">
              {attemptMessage}
            </div>
          ) : syncState === undefined ? (
            <div className="text-xs text-text-muted">—</div>
          ) : (
            <div className="text-xs font-medium tabular-nums text-text-primary">
              {idleHeadline(syncState)}
            </div>
          )}
        </div>
        <Button
          variant="outline"
          className="border-border text-text-secondary"
          disabled={syncing || syncNow.isPending}
          onClick={run}
        >
          {COPY.syncNow}
        </Button>
      </div>
      {syncing ? (
        <div
          className="mt-2.5 h-0.5 overflow-hidden rounded-sm bg-elevated"
          role="progressbar"
          aria-label="Sync in progress"
        >
          <div className="h-full w-1/3 animate-pulse bg-accent" />
        </div>
      ) : null}
      {lastSuccessAt !== null || merge ? (
        <div className="mt-auto pt-3 text-[11px] text-text-muted" data-testid="sync-footer">
          {lastSuccessAt !== null ? (
            <>
              Last completed sync{' '}
              <span className="text-text-secondary">{formatClock(lastSuccessAt, nowMs)}</span>
              {merge ? '. ' : null}
            </>
          ) : null}
          {merge ? (
            <>
              Last received {merge.entriesReceived}{' '}
              {merge.entriesReceived === 1 ? 'entry' : 'entries'} from{' '}
              {merge.fromCode ?? merge.fromInstallationId} {atClock(merge.timestamp, nowMs)} ·
              Manifest entry <span className="font-medium">merge #{formatSeq(merge.index)}</span>
            </>
          ) : null}
        </div>
      ) : null}
    </Card>
  )
}
