import { closeSync, existsSync, openSync } from 'node:fs'
import { dirname, sep } from 'node:path'
import { IpcFailure } from '@main/ipcWrap'
import type { IpcHandlers } from '@main/ipc/handlers'
import { isIntactDatabase, listSnapshots, snapshotDirFor } from '@main/services/db/dbSnapshots'
import {
  RecoveryBusyError,
  isFileThere,
  readRestoreEndedMarker,
  type RecoveryLaunch,
  type UnreadableDatabaseRecovery
} from '@main/services/db/dbStartupRecovery'
import type {
  DbRecoveryEmptyStartResult,
  DbRecoveryKeepResult,
  DbRecoveryRestoreResult,
  DbRecoveryStartResult,
  DbRecoveryState
} from '@shared/ipc'

// The startup recovery window's handlers (#1739). They are registered before
// the database opens and removed once startup may go on; from then on
// `closedDbRecoveryHandlers` answers in their place.

type DbRecoveryChannel =
  | 'dbRecovery:state'
  | 'dbRecovery:keepUnreadable'
  | 'dbRecovery:restore'
  | 'dbRecovery:startAsIs'
  | 'dbRecovery:startEmpty'
  | 'dbRecovery:openCopiesFolder'
  | 'dbRecovery:openDataFolder'
  | 'dbRecovery:quit'

export interface DbRecoveryPorts {
  recovery: UnreadableDatabaseRecovery
  // Why the window opened.
  launch?: RecoveryLaunch
  // Resolves with an error message, or an empty string when the folder opened.
  openPath(path: string): Promise<string>
  homeDir: string
  // The chosen copy is in place and startup may open the database.
  onRestored(): void
  // The file reads again with nothing replaced, and startup may open it.
  onReadable(): void
  // The operator chose the file as it is, and startup may open it.
  onStartedAsIs?(): void
  // The operator chose an empty database, and startup may create it. Required: with no port
  // the window would say that the app starts, and nothing would happen.
  onStartedEmpty(): void
  quit(): void
}

function displayPath(path: string, homeDir: string): string {
  return homeDir && path.startsWith(`${homeDir}${sep}`) ? `~${path.slice(homeDir.length)}` : path
}

function canOpen(path: string): boolean {
  try {
    closeSync(openSync(path, 'r'))
    return true
  } catch {
    return false
  }
}

function earlierFailureAt(dbPath: string, homeDir: string): DbRecoveryState['earlierFailure'] {
  const keptCopy = readRestoreEndedMarker(dbPath)?.keptCopy ?? null
  let database: 'reads' | 'unreadable' | 'missing' = 'missing'
  if (isFileThere(dbPath)) database = isIntactDatabase(dbPath) ? 'reads' : 'unreadable'
  return {
    keptCopyPath: keptCopy && displayPath(keptCopy, homeDir),
    keptCopyFound: keptCopy !== null && canOpen(keptCopy),
    database
  }
}

export function dbRecoveryHandlers(
  dbPath: string,
  {
    recovery,
    launch = 'unreadable',
    openPath,
    homeDir,
    onRestored,
    onReadable,
    onStartedAsIs = () => {},
    onStartedEmpty,
    quit
  }: DbRecoveryPorts
): IpcHandlers<DbRecoveryChannel> {
  const started = <
    T extends
      | DbRecoveryKeepResult
      | DbRecoveryRestoreResult
      | DbRecoveryStartResult
      | DbRecoveryEmptyStartResult
  >(
    result: T,
    onStarted: () => void = onStartedAsIs
  ): T => {
    if (result.status === 'restored') onRestored()
    if (result.status === 'readable') onReadable()
    if (result.status === 'started') onStarted()
    // The window shows this path, so it is shortened as the database path is.
    if (result.status === 'ended' && result.keptCopyPath !== null) {
      return { ...result, keptCopyPath: displayPath(result.keptCopyPath, homeDir) }
    }
    return result
  }

  const open = async (folder: string): Promise<void> => {
    const error = await openPath(folder)
    if (error) throw new IpcFailure('Could not open the folder', 'OPEN_FAILED')
  }

  // A call made while a keep or a restore runs is a refusal, not a defect.
  const refuseBusy = (err: unknown): never => {
    if (err instanceof RecoveryBusyError) throw new IpcFailure(err.message, 'RECOVERY_BUSY')
    throw err
  }

  return {
    'dbRecovery:state': () => ({
      databasePath: displayPath(dbPath, homeDir),
      snapshots: listSnapshots(dbPath),
      copiesFolderExists: existsSync(snapshotDirFor(dbPath)),
      ...(launch === 'missing' && !isFileThere(dbPath) ? { databaseMissing: true } : {}),
      ...(launch === 'restore_ended' ? { earlierFailure: earlierFailureAt(dbPath, homeDir) } : {})
    }),
    'dbRecovery:keepUnreadable': async (_caller, fileName) =>
      started(await recovery.keep(fileName).catch(refuseBusy)),
    'dbRecovery:restore': async (_caller, fileName) =>
      started(await recovery.restore(fileName).catch(refuseBusy)),
    'dbRecovery:startAsIs': () => {
      try {
        return started(recovery.startAsIs())
      } catch (err) {
        return refuseBusy(err)
      }
    },
    'dbRecovery:startEmpty': async () =>
      started(await recovery.startEmpty().catch(refuseBusy), onStartedEmpty),
    'dbRecovery:openCopiesFolder': () => open(snapshotDirFor(dbPath)),
    'dbRecovery:openDataFolder': () => open(dirname(dbPath)),
    'dbRecovery:quit': () => quit()
  }
}

// What the recovery channels answer once the app has started: nothing here can
// replace the open database.
export function closedDbRecoveryHandlers(): IpcHandlers<DbRecoveryChannel> {
  const refuse = (): never => {
    throw new IpcFailure('Database recovery runs only at startup', 'RECOVERY_CLOSED')
  }
  return {
    'dbRecovery:state': refuse,
    'dbRecovery:keepUnreadable': refuse,
    'dbRecovery:restore': refuse,
    'dbRecovery:startAsIs': refuse,
    'dbRecovery:startEmpty': refuse,
    'dbRecovery:openCopiesFolder': refuse,
    'dbRecovery:openDataFolder': refuse,
    'dbRecovery:quit': refuse
  }
}
