import { useEffect, useState, type ReactNode } from 'react'
import { Check, LoaderCircle, TriangleAlert } from 'lucide-react'
import { birdbrain } from '@renderer/lib/birdbrain'
import { copyAge, copyDate, copySize, copyTooltip } from '@renderer/lib/databaseCopies'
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
// database file is present and cannot be read, or is gone while a copy of it is stored (#429).
// It knows nothing about Cases and offers the stored copies only. With the file gone it also
// offers to start with an empty database, and never while a file is there. It also opens on the
// launch after a restore that ended a recovery, where the file may read: only there does it
// offer to start on the file as it is.

const COPY_FAILURE: Record<DbRecoveryCopyFailure, string> = {
  'disk-full': ': the disk is full.',
  'no-permission': ': Birdbrain does not have permission.',
  unknown: '.'
}

type Phase =
  | 'choose'
  | 'confirm'
  | 'copying'
  | 'restoring'
  | 'restored'
  | 'readable'
  | 'ended'
  | 'confirmStart'
  | 'started'
  | 'confirmEmpty'
  | 'startedEmpty'

type Notice =
  | { kind: 'refused'; snapshot: DbSnapshot }
  | { kind: 'copy_failed'; cause: DbRecoveryCopyFailure }
  | { kind: 'restore_failed' }
  | { kind: 'restore_failed_file_present' }
  | { kind: 'file_present' }
  | { kind: 'folder' }
  | { kind: 'start_failed' }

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

// The path of a kept write-ahead log or its index, kept where no database file was left.
const KEPT_LOG = /-(wal|shm)$/

const isFileGone = ({ databaseMissing, earlierFailure }: DbRecoveryState): boolean =>
  databaseMissing === true || earlierFailure?.database === 'missing'

// Whether the window shows its missing-file texts and offers the empty start. After an earlier
// failed restore it needs a stored copy too (the ruling of 2026-12-27 on #429).
const isMissing = (state: DbRecoveryState): boolean =>
  isFileGone(state) && (state.databaseMissing === true || state.snapshots.length > 0)

const EARLIER_LEAD = 'A restore failed on an earlier start and may have changed the database file.'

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
  // What a restore that got as far as replacing files kept: null when nothing was there.
  const [keptCopyPath, setKeptCopyPath] = useState<string | null>(null)
  // The start on the file as it is answered that the file cannot be read now.
  const [startRefused, setStartRefused] = useState(false)
  // A call for an empty start is out, and its confirmation takes no second one.
  const [startingEmpty, setStartingEmpty] = useState(false)
  // A restore call failed or was rejected, whatever the window made of it since.
  const [restoreTried, setRestoreTried] = useState(false)
  // An empty start that throws can have removed one leftover log and not the other, so from
  // then on the lead sentence of each screen leaves out that nothing has been changed. A notice
  // speaks of the last call alone.
  const [emptyStartThrew, setEmptyStartThrew] = useState(false)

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
  const nothingChanged = emptyStartThrew ? '' : 'Nothing has been changed. '

  // The window never stays blank: without the list it still says what happened and quits.
  if (loadFailed) {
    return (
      <Frame>
        <h1 className={HEADING}>Birdbrain could not open its database</h1>
        <p>
          {!restoreTried && nothingChanged}Birdbrain could not list the saved copies, so it will
          quit.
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

  const { snapshots, databasePath, copiesFolderExists, earlierFailure } = state
  const missing = isMissing(state)
  const canStartAsIs = earlierFailure?.database === 'reads' && !startRefused
  const canRestore = snapshots.length > 0
  // After an earlier failed restore the file that gets copied first may be one that reads.
  const fileToCopy = earlierFailure ? 'the database file as it is now' : 'the unreadable file'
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

  const backToList = (
    next: Notice,
    nowRefused: readonly string[] = refused,
    copies: readonly DbSnapshot[] = snapshots
  ): void => {
    setRefused(nowRefused)
    setSelected(copies.find(({ fileName }) => !nowRefused.includes(fileName))?.fileName ?? null)
    setNotice(next)
    setStartingEmpty(false)
    setPhase('choose')
  }

  // Back to the list of a missing file, which may not be missing any more: the state is read
  // again, and the list follows what is there now.
  const backToFreshList = async (
    noticeFor: (fileThere: boolean, fresh: DbRecoveryState) => Notice
  ): Promise<void> => {
    const fresh = await birdbrain.dbRecovery.state().catch(() => null)
    if (!fresh) return setLoadFailed(true)
    const fileThere = !isFileGone(fresh)
    setState(fresh)
    // What failed until now found no file and replaced none, so it changed nothing of this one.
    if (fileThere) setRestoreFailed(false)
    backToList(noticeFor(fileThere, fresh), refused, fresh.snapshots)
  }

  const ended = (path: string | null): void => {
    setKeptCopyPath(path)
    setPhase('ended')
  }

  const failed = (
    result: Exclude<DbRecoveryRestoreResult, { status: 'restored' | 'readable' | 'ended' }>,
    snapshot: DbSnapshot
  ): void => {
    if (result.status === 'copy_failed') {
      const failure = { kind: 'copy_failed', cause: result.cause } as const
      return missing ? void backToFreshList(() => failure) : backToList(failure)
    }
    if (result.status === 'restore_failed') {
      setRestoreTried(true)
      setRestoreFailed(true)
      if (missing) {
        return void backToFreshList((fileThere, fresh) => {
          if (fileThere) return { kind: 'restore_failed_file_present' }
          // With the copies gone too, the screen after an earlier failure offers only to quit.
          return { kind: isMissing(fresh) ? 'restore_failed' : 'start_failed' }
        })
      }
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

  const startAsIs = async (): Promise<void> => {
    setNotice(null)
    const result = await birdbrain.dbRecovery
      .startAsIs()
      .catch(() => ({ status: 'not_offered' }) as const)
    if (result.status === 'started') return setPhase('started')
    if (result.status === 'ended') return ended(result.keptCopyPath)
    if (result.status === 'unreadable') setStartRefused(true)
    setNotice({ kind: 'start_failed' })
    setPhase('choose')
  }

  const startEmpty = async (): Promise<void> => {
    setNotice(null)
    setStartingEmpty(true)
    const result = await birdbrain.dbRecovery.startEmpty().catch(() => null)
    if (!result) setEmptyStartThrew(true)
    if (result?.status === 'started') return setPhase('startedEmpty')
    if (result?.status === 'readable') return setPhase('readable')
    if (result?.status === 'ended') return ended(result.keptCopyPath)
    if (result?.status === 'copy_failed') {
      const failure = { kind: 'copy_failed', cause: result.cause } as const
      return backToFreshList(() => failure)
    }
    return backToFreshList(() => ({
      kind: result?.status === 'file_present' ? 'file_present' : 'start_failed'
    }))
  }

  const noticeLine = notice && (
    <Alert>
      {notice.kind === 'refused' &&
        `The copy from ${copyDate(notice.snapshot.createdAt, 'day')} could not be read. ` +
          `Nothing was replaced.${selected ? ' Choose another copy.' : ''}`}
      {notice.kind === 'copy_failed' &&
        (isFileGone(state)
          ? 'Nothing was changed. Birdbrain could not copy what is left of the database to the ' +
            `copies folder${COPY_FAILURE[notice.cause]}`
          : `Nothing was replaced. Birdbrain could not copy ${fileToCopy} to the copies ` +
            `folder${COPY_FAILURE[notice.cause]}`)}
      {notice.kind === 'restore_failed' &&
        (missing
          ? 'The restore failed. Choose another copy, start with an empty database, or quit.'
          : `The restore failed. ${
              earlierFailure ? 'A copy of the file as it was before it' : 'The unreadable file'
            } is kept in the copies folder. Choose another copy, or quit.`)}
      {notice.kind === 'restore_failed_file_present' &&
        'The restore failed. A database file is there now, and Birdbrain did not change it. ' +
          'Choose a copy, or quit.'}
      {notice.kind === 'file_present' &&
        'A database file is there now, so Birdbrain did not start with an empty one. Nothing ' +
          'was changed.'}
      {notice.kind === 'folder' && 'Birdbrain could not open the folder.'}
      {notice.kind === 'start_failed' &&
        (startRefused
          ? 'Birdbrain cannot read the file now, so it did not start. Nothing was replaced.'
          : 'Birdbrain did not start. Nothing was replaced.')}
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

  const copyList = (
    <div
      role="radiogroup"
      aria-label="Copies"
      className={`overflow-y-auto rounded border border-border bg-card ${
        earlierFailure || missing ? 'max-h-[108px]' : 'max-h-[216px]'
      }`}
    >
      {snapshots.map((snapshot) => {
        const unreadable = refused.includes(snapshot.fileName)
        const isSelected = snapshot.fileName === selected
        return (
          <label
            key={snapshot.fileName}
            title={copyTooltip(snapshot)}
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
              {snapshot.kind === 'before-restore' ? 'Before a restore' : 'Before an update'}
              {unreadable ? (
                <span className="mt-0.5 block text-[11px] text-danger-fg">
                  This copy could not be read either
                </span>
              ) : (
                <span className="mt-0.5 block text-[11px] text-text-muted">
                  {copyDate(snapshot.createdAt, 'time')} · {copyAge(snapshot.createdAt, now())} ·{' '}
                  {copySize(snapshot.sizeBytes)}
                </span>
              )}
            </span>
          </label>
        )
      })}
    </div>
  )

  const restoreButton = (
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
  )

  const startEmptyButton = (
    <button
      type="button"
      className={canRestore ? QUIET : PRIMARY}
      onClick={() => {
        setNotice(null)
        setPhase('confirmEmpty')
      }}
    >
      Start with an empty database
    </button>
  )

  let body: ReactNode
  if (phase === 'ended' && (keptCopyPath === null || KEPT_LOG.test(keptCopyPath))) {
    body = (
      <>
        <h1 className={HEADING}>Birdbrain could not restore its database</h1>
        <p>
          A restore failed, and Birdbrain will not try another one now. Quit, and start Birdbrain
          again to choose a copy.
        </p>
        {keptCopyPath && (
          <p>
            Copy kept before the restore:{' '}
            <span className="font-mono text-[11px] break-all text-text-primary">
              {keptCopyPath}
            </span>
          </p>
        )}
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
  } else if (phase === 'ended') {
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
  } else if (phase === 'started') {
    body = (
      <div role="status" className="flex items-center gap-2.5 text-text-primary">
        <Done />
        <span>Nothing was replaced. Starting Birdbrain on the file as it is...</span>
      </div>
    )
  } else if (phase === 'startedEmpty') {
    body = (
      <div role="status" className="flex items-center gap-2.5 text-text-primary">
        <Done />
        <span>Starting Birdbrain with an empty database...</span>
      </div>
    )
  } else if (phase === 'confirmEmpty' && missing) {
    body = (
      <>
        <h1 className={HEADING}>Start with an empty database?</h1>
        <p>
          Birdbrain creates a new database that holds none of your earlier Cases. The saved copies
          and the capture files stay on disk.
        </p>
        <div className={FOOT}>
          <span />
          <span className="flex gap-2">
            <button
              type="button"
              className={QUIET}
              disabled={startingEmpty}
              onClick={() => setPhase('choose')}
            >
              Back
            </button>
            <button
              type="button"
              className={PRIMARY}
              disabled={startingEmpty}
              onClick={() => void startEmpty()}
            >
              Start
            </button>
          </span>
        </div>
      </>
    )
  } else if (phase === 'confirmStart' && canStartAsIs) {
    body = (
      <>
        <h1 className={HEADING}>Start on the file as it is?</h1>
        <p>
          Birdbrain opens the database file as it is now and replaces nothing. The earlier restore
          may have changed the file, so it may not hold what it held before.
        </p>
        <p className="text-text-muted">
          Birdbrain will not show this window for that restore again.{' '}
          {earlierFailure?.keptCopyFound
            ? 'The copy of the file as it was stays in the copies folder.'
            : 'Birdbrain did not find the copy it kept of the file as it was.'}
        </p>
        <div className={FOOT}>
          <span />
          <span className="flex gap-2">
            <button type="button" className={QUIET} onClick={() => setPhase('choose')}>
              Back
            </button>
            <button type="button" className={PRIMARY} onClick={() => void startAsIs()}>
              Start
            </button>
          </span>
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
          {missing ? (
            <span className="flex items-center gap-2 text-text-primary">
              <Busy />
              Restoring the copy
            </span>
          ) : phase === 'copying' ? (
            <span className="flex items-center gap-2 text-text-primary">
              <Busy />
              Copying {fileToCopy} to the copies folder
            </span>
          ) : (
            <>
              <span className="flex items-center gap-2 text-text-muted">
                <Done />
                Copied {fileToCopy} to the copies folder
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
          {missing
            ? 'The database file is not there. Birdbrain puts the copy from ' +
              `${copyDate(chosen.createdAt, 'time')} in its place.`
            : `Birdbrain first copies ${fileToCopy} to the copies folder and keeps it. Then it ` +
              `replaces the database with the copy from ${copyDate(chosen.createdAt, 'time')}.`}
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
  } else if (earlierFailure) {
    const { database, keptCopyPath: earlierCopy, keptCopyFound } = earlierFailure
    let next = 'Birdbrain cannot read the file. Restore a copy to start Birdbrain, or quit.'
    if (missing) {
      next = 'The file is not there now. Restore a copy, start with an empty database, or quit.'
    } else if (database === 'missing') {
      next =
        'The file is not there now, and Birdbrain will not create a new one in its place. ' +
        'Quit to leave everything as it is.'
    } else if (!canRestore) {
      next = canStartAsIs
        ? 'Birdbrain can read the file now. There is no saved copy to restore. Start on the ' +
          'file as it is, or quit.'
        : 'Birdbrain cannot read the file, and there is no saved copy to restore. Quit to ' +
          'leave the file as it is.'
    } else if (canStartAsIs) {
      next = 'Birdbrain can read the file now. Restore a copy, start on the file as it is, or quit.'
    }
    body = (
      <>
        <h1 className={HEADING}>An earlier restore failed</h1>
        <p>
          {EARLIER_LEAD} {next}
        </p>
        <div className="flex flex-col gap-1 rounded border border-border bg-card p-2.5">
          <span className="text-[11px] text-text-muted">Copy of the file as it was</span>
          {earlierCopy && (
            <span className="font-mono text-[11px] break-all text-text-primary">{earlierCopy}</span>
          )}
          {!keptCopyFound && (
            <span className="text-[11px] text-danger-fg">
              {earlierCopy
                ? 'Birdbrain did not find this copy.'
                : 'Birdbrain did not find the copy it kept.'}
            </span>
          )}
        </div>
        {canRestore && copyList}
        {noticeLine}
        <span className="flex gap-3">
          {dataFolderLink}
          {copiesFolderExists && copiesFolderLink}
        </span>
        <div className={FOOT}>
          <span />
          <span className="flex gap-2">
            <button
              type="button"
              className={canRestore || canStartAsIs ? QUIET : PRIMARY}
              onClick={quit}
            >
              Quit
            </button>
            {canStartAsIs && (
              <button
                type="button"
                className={canRestore ? QUIET : PRIMARY}
                onClick={() => {
                  setNotice(null)
                  setPhase('confirmStart')
                }}
              >
                Start on the file as it is
              </button>
            )}
            {missing && startEmptyButton}
            {canRestore && restoreButton}
          </span>
        </div>
      </>
    )
  } else if (missing) {
    let next =
      `The database file is not there. ${nothingChanged}Restore a copy, start with an empty ` +
      'database, or quit.'
    if (!canRestore) {
      next =
        'The database file is not there, and there is no saved copy now. Start with an empty ' +
        'database, or quit.'
    } else if (restoreFailed) {
      next =
        'The database file is not there, and a restore failed. Restore a copy, start with an ' +
        'empty database, or quit.'
    }
    body = (
      <>
        <h1 className={HEADING}>Birdbrain could not find its database</h1>
        <p>{next}</p>
        {canRestore && copyList}
        {noticeLine}
        <span className="flex gap-3">
          {dataFolderLink}
          {copiesFolderExists && copiesFolderLink}
        </span>
        <div className={FOOT}>
          <span />
          <span className="flex gap-2">
            <button type="button" className={QUIET} onClick={quit}>
              Quit
            </button>
            {startEmptyButton}
            {canRestore && restoreButton}
          </span>
        </div>
      </>
    )
  } else if (snapshots.length === 0) {
    body = (
      <>
        <h1 className={HEADING}>Birdbrain could not read its database</h1>
        <p>
          {nothingChanged}There is no saved copy to restore, so Birdbrain will quit and leave the
          file as it is.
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
            : `${nothingChanged}Restore a copy to start Birdbrain, or quit and leave the file as ` +
              'it is.'}
        </p>
        {copyList}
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
            {restoreButton}
          </span>
        </div>
      </>
    )
  }

  return <Frame>{body}</Frame>
}
