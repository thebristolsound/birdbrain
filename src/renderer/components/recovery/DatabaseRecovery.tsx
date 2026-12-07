import { useEffect, useState, type ReactNode } from 'react'
import { Check, LoaderCircle, TriangleAlert } from 'lucide-react'
import { birdbrain } from '@renderer/lib/birdbrain'
import {
  WINDOW_CONTROLS_LEFT_PROPERTY,
  WINDOW_CONTROLS_RIGHT_PROPERTY
} from '@renderer/lib/windowControls'
import type {
  DbRecoveryCopyFailure,
  DbRecoveryRestoreResult,
  DbRecoveryState,
  DbSnapshot
} from '@shared/ipc'

// The startup recovery window (#1739): what opens in place of the main window when the
// database file is present and cannot be read. It knows nothing about Cases, offers the
// stored copies only, and has no way to start with an empty database.

const MINUTE_MS = 60_000
const HOUR_MS = 60 * MINUTE_MS
const DAY_MS = 24 * HOUR_MS

const age = new Intl.RelativeTimeFormat('en', { numeric: 'always' })

// The operator's own clock, unlike the UTC times on evidence rows: these name a copy
// by when it was made on this machine. `timeZone` is for tests.
export function copyDate(iso: string, form: 'day' | 'date' | 'time', timeZone?: string): string {
  return new Intl.DateTimeFormat('en-GB', {
    day: 'numeric',
    month: 'short',
    ...(form === 'day' ? {} : { year: 'numeric' }),
    ...(form === 'time' ? { hour: '2-digit', minute: '2-digit', hour12: false } : {}),
    timeZone
  }).format(new Date(iso))
}

export function copyAge(iso: string, nowMs: number): string {
  const elapsed = nowMs - new Date(iso).getTime()
  if (elapsed < MINUTE_MS) return 'just now'
  if (elapsed < HOUR_MS) return age.format(-Math.floor(elapsed / MINUTE_MS), 'minute')
  if (elapsed < DAY_MS) return age.format(-Math.floor(elapsed / HOUR_MS), 'hour')
  return age.format(-Math.floor(elapsed / DAY_MS), 'day')
}

export function copySize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 ** 2) return `${Math.round(bytes / 1024)} KB`
  if (bytes < 1024 ** 3) return `${Math.round(bytes / 1024 ** 2)} MB`
  return `${(bytes / 1024 ** 3).toFixed(1)} GB`
}

const COPY_FAILURE: Record<DbRecoveryCopyFailure, string> = {
  'disk-full': ': the disk is full.',
  'no-permission': ': Birdbrain does not have permission.',
  unknown: '.'
}

type Phase = 'choose' | 'confirm' | 'copying' | 'restoring' | 'restored' | 'readable' | 'ended'

type Notice =
  | { kind: 'refused'; snapshot: DbSnapshot }
  | { kind: 'copy_failed'; cause: DbRecoveryCopyFailure }
  | { kind: 'restore_failed' }
  | { kind: 'folder' }

function Alert({ children }: { children: ReactNode }) {
  return (
    <span role="alert" className="flex gap-2 text-danger-fg">
      <TriangleAlert aria-hidden="true" className="mt-px size-3.5 shrink-0" />
      <span>{children}</span>
    </span>
  )
}

function Done() {
  return (
    <span className="flex size-[17px] shrink-0 items-center justify-center rounded-full bg-success-surface text-success-fg">
      <Check aria-hidden="true" strokeWidth={3} className="size-2.5" />
    </span>
  )
}

function Busy() {
  return <LoaderCircle aria-hidden="true" className="size-3.5 shrink-0 animate-spin text-accent" />
}

const BUTTON =
  'inline-flex h-7 items-center justify-center rounded px-[11px] text-xs font-medium whitespace-nowrap disabled:opacity-45'
const PRIMARY = `${BUTTON} bg-accent-fill text-white hover:bg-accent-fill-hover`
const QUIET = `${BUTTON} text-text-secondary hover:bg-hover`
const LINK = 'text-accent underline underline-offset-2 hover:text-accent-hover'
const HEADING = 'text-sm leading-5 font-semibold text-text-primary'
const FOOT = 'flex items-center justify-between gap-2'

function Frame({ children }: { children: ReactNode }) {
  return (
    <div
      data-testid="db-recovery"
      className="flex min-h-screen flex-col bg-elevated text-xs leading-[17px] text-text-secondary"
    >
      <header
        className="app-drag flex h-[30px] shrink-0 items-center justify-between border-b border-border bg-surface text-[11px] text-text-muted"
        style={{
          paddingLeft: `calc(10px + var(${WINDOW_CONTROLS_LEFT_PROPERTY}, 0px))`,
          paddingRight: `calc(10px + var(${WINDOW_CONTROLS_RIGHT_PROPERTY}, 0px))`
        }}
      >
        <span>Birdbrain</span>
        <span>Database recovery</span>
      </header>
      <main className="flex flex-col gap-3 px-5 pt-[18px] pb-5">{children}</main>
    </div>
  )
}

export function DatabaseRecovery({ now = Date.now }: { now?: () => number }) {
  const [state, setState] = useState<DbRecoveryState | null>(null)
  const [loadFailed, setLoadFailed] = useState(false)
  const [phase, setPhase] = useState<Phase>('choose')
  const [selected, setSelected] = useState<string | null>(null)
  const [refused, setRefused] = useState<readonly string[]>([])
  const [notice, setNotice] = useState<Notice | null>(null)
  // A `restore_failed` result replaced nothing, but a restore call that rejects is shown the
  // same way and says nothing about the file, so from then on the window stops saying that
  // nothing has changed.
  const [restoreFailed, setRestoreFailed] = useState(false)
  // Set when a restore got as far as replacing files and failed: no other restore is offered.
  const [keptCopyPath, setKeptCopyPath] = useState<string | null>(null)

  useEffect(() => {
    let live = true
    void birdbrain.dbRecovery.state().then(
      (loaded) => {
        if (!live) return
        setState(loaded)
        setSelected(loaded.snapshots[0]?.fileName ?? null)
      },
      () => {
        if (live) setLoadFailed(true)
      }
    )
    return () => {
      live = false
    }
  }, [])

  const quit = (): void => void birdbrain.dbRecovery.quit()

  // The window never stays blank: without the list it still says what happened and quits.
  if (loadFailed) {
    return (
      <Frame>
        <h1 className={HEADING}>Birdbrain could not read its database</h1>
        <p>
          Nothing has been changed. Birdbrain could not list the saved copies, so it will quit and
          leave the file as it is.
        </p>
        <div className={FOOT}>
          <span />
          <button type="button" className={PRIMARY} onClick={quit}>
            Quit
          </button>
        </div>
      </Frame>
    )
  }
  if (!state) return null

  const { snapshots, databasePath, copiesFolderExists } = state
  const chosen = snapshots.find(({ fileName }) => fileName === selected) ?? null
  const openFolder = (open: () => Promise<void>) => (): void => {
    open().catch(() => setNotice({ kind: 'folder' }))
  }
  const copiesFolderLink = (
    <button
      type="button"
      className={LINK}
      onClick={openFolder(birdbrain.dbRecovery.openCopiesFolder)}
    >
      Open the copies folder
    </button>
  )

  const backToList = (next: Notice, nowRefused: readonly string[] = refused): void => {
    setRefused(nowRefused)
    setSelected(snapshots.find(({ fileName }) => !nowRefused.includes(fileName))?.fileName ?? null)
    setNotice(next)
    setPhase('choose')
  }

  const ended = (path: string): void => {
    setKeptCopyPath(path)
    setPhase('ended')
  }

  const failed = (
    result: Exclude<DbRecoveryRestoreResult, { status: 'restored' | 'readable' | 'ended' }>,
    snapshot: DbSnapshot
  ): void => {
    if (result.status === 'copy_failed') {
      return backToList({ kind: 'copy_failed', cause: result.cause })
    }
    if (result.status === 'restore_failed') {
      setRestoreFailed(true)
      return backToList({ kind: 'restore_failed' })
    }
    backToList({ kind: 'refused', snapshot }, [...refused, snapshot.fileName])
  }

  const restore = async (snapshot: DbSnapshot): Promise<void> => {
    setNotice(null)
    setPhase('copying')
    // A call that rejects is reported as the step it was: nothing is replaced before the
    // copy exists, and the restore starts only once it does.
    const kept = await birdbrain.dbRecovery
      .keepUnreadable(snapshot.fileName)
      .catch(() => ({ status: 'copy_failed', cause: 'unknown' }) as const)
    if (kept.status === 'readable') return setPhase('readable')
    if (kept.status === 'ended') return ended(kept.keptCopyPath)
    if (kept.status !== 'kept') return failed(kept, snapshot)
    setPhase('restoring')
    const result = await birdbrain.dbRecovery
      .restore(snapshot.fileName)
      .catch(() => ({ status: 'restore_failed' }) as const)
    if (result.status === 'readable') return setPhase('readable')
    if (result.status === 'ended') return ended(result.keptCopyPath)
    if (result.status !== 'restored') return failed(result, snapshot)
    setPhase('restored')
  }

  const noticeLine = notice && (
    <Alert>
      {notice.kind === 'refused' &&
        `The copy from ${copyDate(notice.snapshot.createdAt, 'day')} could not be read. ` +
          `Nothing was replaced.${selected ? ' Choose another copy.' : ''}`}
      {notice.kind === 'copy_failed' &&
        'Nothing was replaced. Birdbrain could not copy the unreadable file to the copies ' +
          `folder${COPY_FAILURE[notice.cause]}`}
      {notice.kind === 'restore_failed' &&
        'The restore failed. The unreadable file is kept in the copies folder. ' +
          'Choose another copy, or quit.'}
      {notice.kind === 'folder' && 'Birdbrain could not open the folder.'}
    </Alert>
  )

  const dataFolderLink = (
    <button
      type="button"
      className={LINK}
      onClick={openFolder(birdbrain.dbRecovery.openDataFolder)}
    >
      Open the data folder
    </button>
  )

  let body: ReactNode
  if (phase === 'ended' && keptCopyPath) {
    body = (
      <>
        <h1 className={HEADING}>Birdbrain could not restore its database</h1>
        <p>
          A restore failed and may have changed the database file. The file as it was is in the
          copies folder. Birdbrain will not try another restore. Quit, and keep the copy below.
        </p>
        <div className="flex flex-col gap-1 rounded border border-border bg-card p-2.5">
          <span className="text-[11px] text-text-muted">Copy of the file as it was</span>
          <span className="font-mono text-[11px] break-all text-text-primary">{keptCopyPath}</span>
        </div>
        {noticeLine}
        <div className={FOOT}>
          <span className="flex gap-3">
            {dataFolderLink}
            {copiesFolderLink}
          </span>
          <button type="button" className={PRIMARY} onClick={quit}>
            Quit
          </button>
        </div>
      </>
    )
  } else if (phase === 'readable') {
    body = (
      <div role="status" className="flex items-center gap-2.5 text-text-primary">
        <Done />
        <span>
          Birdbrain can read the database now. Nothing was replaced. Starting Birdbrain...
        </span>
      </div>
    )
  } else if (phase === 'restored' && chosen) {
    body = (
      <div role="status" className="flex items-center gap-2.5 text-text-primary">
        <Done />
        <span>
          Restored the copy from {copyDate(chosen.createdAt, 'date')}. Starting Birdbrain...
        </span>
      </div>
    )
  } else if ((phase === 'copying' || phase === 'restoring') && chosen) {
    body = (
      <>
        <h1 className={HEADING}>Restoring the copy from {copyDate(chosen.createdAt, 'date')}</h1>
        <div role="status" className="flex flex-col gap-1.5">
          {phase === 'copying' ? (
            <span className="flex items-center gap-2 text-text-primary">
              <Busy />
              Copying the unreadable file to the copies folder
            </span>
          ) : (
            <>
              <span className="flex items-center gap-2 text-text-muted">
                <Done />
                Copied the unreadable file to the copies folder
              </span>
              <span className="flex items-center gap-2 text-text-primary">
                <Busy />
                Restoring the copy
              </span>
            </>
          )}
        </div>
        <div className="h-1 overflow-hidden rounded-sm bg-hover">
          <span
            className="block h-full bg-accent-fill"
            style={{ width: phase === 'copying' ? '10%' : '60%' }}
          />
        </div>
      </>
    )
  } else if (phase === 'confirm' && chosen) {
    body = (
      <>
        <h1 className={HEADING}>Restore the copy from {copyDate(chosen.createdAt, 'date')}?</h1>
        <p>
          Birdbrain first copies the unreadable file to the copies folder and keeps it. Then it
          replaces the database with the copy from {copyDate(chosen.createdAt, 'time')}.
        </p>
        <p className="text-text-muted">
          Anything recorded after that time is not in the copy. Capture files on disk are not
          changed.
        </p>
        <div className={FOOT}>
          <span />
          <span className="flex gap-2">
            <button type="button" className={QUIET} onClick={() => setPhase('choose')}>
              Back
            </button>
            <button type="button" className={PRIMARY} onClick={() => void restore(chosen)}>
              Restore
            </button>
          </span>
        </div>
      </>
    )
  } else if (snapshots.length === 0) {
    body = (
      <>
        <h1 className={HEADING}>Birdbrain could not read its database</h1>
        <p>
          Nothing has been changed. There is no saved copy to restore, so Birdbrain will quit and
          leave the file as it is.
        </p>
        <div className="flex flex-col gap-1 rounded border border-border bg-card p-2.5">
          <span className="text-[11px] text-text-muted">Database file</span>
          <span className="font-mono text-[11px] break-all text-text-primary">{databasePath}</span>
        </div>
        <p className="text-text-muted">Keep this file.</p>
        {noticeLine}
        <div className={FOOT}>
          <span className="flex gap-3">
            {dataFolderLink}
            {copiesFolderExists && copiesFolderLink}
          </span>
          <button type="button" className={PRIMARY} onClick={quit}>
            Quit
          </button>
        </div>
      </>
    )
  } else {
    body = (
      <>
        <h1 className={HEADING}>Birdbrain could not read its database</h1>
        <p>
          {restoreFailed
            ? 'A restore failed and may have changed the database file. The file as it was is in ' +
              'the copies folder. Restore a copy to start Birdbrain, or quit.'
            : 'Nothing has been changed. Restore a copy to start Birdbrain, or quit and leave the ' +
              'file as it is.'}
        </p>
        <div
          role="radiogroup"
          aria-label="Copies"
          className="max-h-[216px] overflow-y-auto rounded border border-border bg-card"
        >
          {snapshots.map((snapshot) => {
            const unreadable = refused.includes(snapshot.fileName)
            const isSelected = snapshot.fileName === selected
            return (
              <label
                key={snapshot.fileName}
                title={`Schema version ${snapshot.fromVersion}, saved before the update to ${snapshot.toVersion} · ${snapshot.fileName}`}
                className={`flex items-start gap-2.5 border-t border-border px-2.5 py-2 first:border-t-0 ${
                  isSelected ? 'bg-accent-subtle' : ''
                } ${unreadable ? 'text-text-muted' : 'text-text-primary'}`}
              >
                <input
                  type="radio"
                  name="copy"
                  className="mt-0.5 accent-accent-fill"
                  checked={isSelected}
                  disabled={unreadable}
                  onChange={() => setSelected(snapshot.fileName)}
                />
                <span>
                  Before an update
                  {unreadable ? (
                    <span className="mt-0.5 block text-[11px] text-danger-fg">
                      This copy could not be read either
                    </span>
                  ) : (
                    <span className="mt-0.5 block text-[11px] text-text-muted">
                      {copyDate(snapshot.createdAt, 'time')} · {copyAge(snapshot.createdAt, now())}{' '}
                      · {copySize(snapshot.sizeBytes)}
                    </span>
                  )}
                </span>
              </label>
            )
          })}
        </div>
        {noticeLine}
        <span className="text-[11px] text-text-muted">
          Capture files on disk are not changed. Captures newer than the copy stay on disk and do
          not show in the app.
        </span>
        <div className={FOOT}>
          {snapshots.length === 1 ? copiesFolderLink : <span />}
          <span className="flex gap-2">
            <button type="button" className={QUIET} onClick={quit}>
              Quit
            </button>
            <button
              type="button"
              className={PRIMARY}
              disabled={!chosen}
              onClick={() => {
                setNotice(null)
                setPhase('confirm')
              }}
            >
              Restore
            </button>
          </span>
        </div>
      </>
    )
  }

  return <Frame>{body}</Frame>
}
