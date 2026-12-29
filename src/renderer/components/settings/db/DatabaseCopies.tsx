import type { ReactNode } from 'react'
import { Check, TriangleAlert } from 'lucide-react'
import {
  Button,
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogTitle,
  ReadFailed,
  SectionLabel,
  type ReadFailure
} from '@renderer/components/ui'
import { copyAge, copyDate, copySize, copyTooltip } from '@renderer/lib/databaseCopies'
import type { DbRestoreResult, DbSnapshot } from '@shared/ipc'

// The Settings half of #1740: the card that lists both kinds of database copy,
// the result a restore leaves behind, and the dialog for the one result that
// cannot be dismissed. The wording is the design's (frames 9 and 10).

export type RestoreNotice =
  | { status: 'restored'; title: string; savedCopy: string | null }
  | { status: 'not_opened'; title: string; savedCopy: string | null }
  | { status: 'failed'; title: string; detail: string }

// The codes for a restore that replaced nothing.
const REFUSED = new Set(['DB_IN_USE', 'DB_RESTORE_COPY_FAILED', 'DB_RESTORE_REJECTED', 'NOT_FOUND'])

export const UNREADABLE_CODE = 'DB_RESTORE_UNREADABLE'

export function errorCode(err: unknown): unknown {
  return (err as { code?: unknown } | null)?.code
}

export function restoreFailure(err: unknown): RestoreNotice {
  const code = errorCode(err)
  return {
    status: 'failed',
    title: typeof code === 'string' && REFUSED.has(code) ? 'Not restored' : 'The restore failed',
    detail: err instanceof Error ? err.message : ''
  }
}

// `title` is for a restore whose database opened.
export function restoreDone(result: DbRestoreResult, title: string): RestoreNotice {
  const { savedCopy } = result
  return 'openFailed' in result
    ? {
        status: 'not_opened',
        title: 'The database was restored but could not be opened',
        savedCopy
      }
    : { status: 'restored', title, savedCopy }
}

function noticeDetail(notice: RestoreNotice): string {
  if (notice.status === 'failed') return notice.detail
  const saved =
    notice.savedCopy !== null && 'The database you replaced is saved under Database copies.'
  return notice.status === 'not_opened'
    ? `Birdbrain has no database open. ${saved || 'No copy was saved.'}`
    : saved || 'No copy was saved, because Birdbrain had no database open.'
}

export function RestoreResult({
  notice,
  undoing,
  disabled,
  onUndo
}: {
  notice: RestoreNotice
  undoing: boolean
  disabled: boolean
  onUndo: (fileName: string) => void
}) {
  const restored = notice.status === 'restored'
  const savedCopy = notice.status === 'failed' ? null : notice.savedCopy
  const detail = noticeDetail(notice)
  return (
    <div
      role={restored ? 'status' : 'alert'}
      className="flex items-start gap-2.5 rounded-md border border-border-strong bg-elevated px-3 py-2.5 text-xs"
    >
      <span
        className={`flex size-[17px] shrink-0 items-center justify-center rounded-full ${
          restored ? 'bg-success-surface text-success-fg' : 'bg-danger-surface text-danger-fg'
        }`}
      >
        {restored ? (
          <Check aria-hidden="true" strokeWidth={3} className="size-2.5" />
        ) : (
          <TriangleAlert aria-hidden="true" strokeWidth={3} className="size-2.5" />
        )}
      </span>
      <div className="flex min-w-0 flex-1 flex-col gap-0.5">
        <span className="font-medium text-text-primary">{notice.title}</span>
        {detail && <span className="text-[11px] text-text-muted">{detail}</span>}
      </div>
      {savedCopy !== null && (
        <Button variant="outline" size="sm" disabled={disabled} onClick={() => onUndo(savedCopy)}>
          {undoing ? 'Restoring...' : 'Undo restore'}
        </Button>
      )}
    </div>
  )
}

export function RestoreUnreadableDialog({
  message,
  onQuit
}: {
  message: string | null
  onQuit: () => void
}) {
  // No way to close it but Quit: the app has no database open until it starts again.
  const stay = (): void => {}
  return (
    <Dialog open={message !== null} onOpenChange={stay}>
      <DialogContent onClose={stay}>
        <DialogTitle>The restore failed and the database cannot be read</DialogTitle>
        <DialogDescription>{message}</DialogDescription>
        <DialogFooter>
          <Button variant="outline" onClick={onQuit}>
            Quit
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}

function CopyRow({
  snapshot,
  now,
  restoring,
  disabled,
  onRestore
}: {
  snapshot: DbSnapshot
  now: number
  restoring: boolean
  disabled: boolean
  onRestore: (snapshot: DbSnapshot) => void
}) {
  const { kind, createdAt, sizeBytes } = snapshot
  const latestRestore = kind === 'before-restore'
  return (
    <div
      title={copyTooltip(snapshot)}
      className={`flex items-center gap-3 border-t border-border px-4 py-2.5 ${
        latestRestore ? 'bg-accent-subtle' : ''
      }`}
    >
      <div className="min-w-0 flex-1">
        <span className="block truncate text-xs text-text-primary">
          {latestRestore
            ? `The database you replaced on ${copyDate(createdAt, 'date')}`
            : 'Before an update'}
        </span>
        <span className="text-[11px] text-text-muted">
          {copyDate(createdAt, 'time')} · {copyAge(createdAt, now)} · {copySize(sizeBytes)}
        </span>
      </div>
      <Button variant="outline" size="sm" disabled={disabled} onClick={() => onRestore(snapshot)}>
        {restoring ? 'Restoring...' : 'Restore'}
      </Button>
    </div>
  )
}

export function DatabaseCopiesCard({
  snapshots,
  failure,
  now,
  restoring,
  disabled,
  onRestore,
  children
}: {
  // Undefined until the list has been read.
  snapshots: DbSnapshot[] | undefined
  // The failed read behind a list that holds nothing (#683).
  failure: ReadFailure | null
  now: number
  // The file name of the copy being restored, if any.
  restoring: string | null
  disabled: boolean
  onRestore: (snapshot: DbSnapshot) => void
  // The result of the latest restore started here.
  children?: ReactNode
}) {
  const listed = snapshots ?? []
  const groups = [
    {
      label: 'Before your latest restore',
      copies: listed.filter(({ kind }) => kind === 'before-restore')
    },
    { label: 'Before updates', copies: listed.filter(({ kind }) => kind === 'pre-migration') }
  ].filter(({ copies }) => copies.length > 0)

  return (
    <div className="overflow-hidden rounded-lg border border-border">
      <div className="px-4 pt-4 pb-2.5">
        <div className="mb-1 text-sm font-semibold text-text-primary">Database copies</div>
        <p className="text-xs text-text-muted">
          {snapshots?.length === 0
            ? 'No copies yet. Birdbrain makes one before an update that changes the database, and ' +
              'before a restore if a database is open.'
            : 'Birdbrain keeps a copy before each update that changes the database, up to three, ' +
              'and one before your latest restore if a database was open.'}
        </p>
      </div>
      {failure && <ReadFailed {...failure} compact className="px-4 pb-4" />}
      {groups.map(({ label, copies }, index) => (
        <div key={label}>
          <div className={`px-4 pb-1.5 ${index > 0 ? 'border-t border-border pt-2.5' : ''}`}>
            <SectionLabel>{label}</SectionLabel>
          </div>
          {copies.map((snapshot) => (
            <CopyRow
              key={snapshot.fileName}
              snapshot={snapshot}
              now={now}
              restoring={restoring === snapshot.fileName}
              disabled={disabled}
              onRestore={onRestore}
            />
          ))}
        </div>
      ))}
      {listed.length > 0 && (
        <div className="border-t border-border px-4 pt-2 pb-3 text-[11px] text-text-faint">
          File names and schema versions show on hover.
        </div>
      )}
      {children && <div className="border-t border-border px-4 py-3">{children}</div>}
    </div>
  )
}
