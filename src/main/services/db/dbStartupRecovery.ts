import { createHash } from 'node:crypto'
import {
  closeSync,
  constants,
  copyFileSync,
  existsSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readFileSync,
  readSync,
  rmSync,
  writeSync
} from 'node:fs'
import { basename, join } from 'node:path'
import {
  isIntactDatabase,
  isRestorableSnapshot,
  restoreSnapshotFile,
  snapshotDirFor
} from '@main/services/db/dbSnapshots'
import type {
  DbRecoveryCopyFailure,
  DbRecoveryKeepResult,
  DbRecoveryRestoreResult,
  DbRecoveryStartResult
} from '@shared/ipc'

// Startup recovery (#1739). A database file that is present and fails
// `isIntactDatabase` must never reach `initDatabase`: SQLite opens a
// zero-length file as a new database, and migrating that builds an empty
// schema where the operator's Cases were.

export type StartupDatabaseState = 'missing' | 'intact' | 'unreadable' | 'restore_ended'

/**
 * What startup found at `dbPath`. `missing` is a first launch and creates a
 * database; `unreadable` is a file that is there and is not one. `restore_ended`
 * is the marker of a restore that ended a recovery on an earlier launch: it comes
 * first, because that restore can leave a file that passes the check, or no file.
 */
export function startupDatabaseState(dbPath: string): StartupDatabaseState {
  if (existsSync(restoreEndedMarkerPath(dbPath))) return 'restore_ended'
  if (!existsSync(dbPath)) return 'missing'
  return isIntactDatabase(dbPath) ? 'intact' : 'unreadable'
}

// Not `pre-migration-`, so the snapshot listing cannot match it: the copy is
// never offered for restore and never counted or removed by the prune
// (tests/main/services/dbSnapshotsKeptCopy.test.ts).
export const UNREADABLE_COPY_PREFIX = 'unreadable-database-'

// A restore deletes the write-ahead log beside the file it replaces, so the
// copy takes the sidecars too.
const SIDECAR_SUFFIXES = ['-wal', '-shm'] as const

const HASH_CHUNK_BYTES = 1024 * 1024

function sha256Of(path: string): string {
  const hash = createHash('sha256')
  const buffer = Buffer.allocUnsafe(HASH_CHUNK_BYTES)
  const fd = openSync(path, 'r')
  try {
    for (;;) {
      const read = readSync(fd, buffer, 0, buffer.length, null)
      if (read === 0) break
      hash.update(buffer.subarray(0, read))
    }
  } finally {
    closeSync(fd)
  }
  return hash.digest('hex')
}

/**
 * Whether the copy at `copy` holds the file at `dbPath` and each sidecar as they are now:
 * the same bytes, and a sidecar on one side only is a difference. `unreadable` is a file
 * that is there and could not be read, which no caller may take for `same`.
 */
function compareWithLive(copy: string, dbPath: string): 'same' | 'different' | 'unreadable' {
  try {
    const same = ['', ...SIDECAR_SUFFIXES].every((suffix) => {
      const kept = existsSync(`${copy}${suffix}`)
      const live = existsSync(`${dbPath}${suffix}`)
      if (!kept || !live) return suffix !== '' && kept === live
      return sha256Of(`${copy}${suffix}`) === sha256Of(`${dbPath}${suffix}`)
    })
    return same ? 'same' : 'different'
  } catch {
    return 'unreadable'
  }
}

/** The marker a recovery that ended leaves beside the database, in the data folder. */
export function restoreEndedMarkerPath(dbPath: string): string {
  return `${dbPath}.restore-ended`
}

const KEPT_COPY_NAME = /^unreadable-database-[0-9TZ-]+\.db$/

/**
 * The marker at `dbPath`: null when there is none. `keptCopy` is the path of the copy it
 * names, or null when the marker cannot be read or names anything but a kept copy.
 */
export function readRestoreEndedMarker(dbPath: string): { keptCopy: string | null } | null {
  const path = restoreEndedMarkerPath(dbPath)
  if (!existsSync(path)) return null
  try {
    const { keptCopy } = JSON.parse(readFileSync(path, 'utf8')) as { keptCopy?: unknown }
    if (typeof keptCopy === 'string' && KEPT_COPY_NAME.test(keptCopy)) {
      return { keptCopy: join(snapshotDirFor(dbPath), keptCopy) }
    }
  } catch {
    // A marker that cannot be read still asks for the window.
  }
  return { keptCopy: null }
}

// A marker that already names a copy stays: that copy is of the file before the first
// restore that ended, and a later one is of what that restore left.
function writeRestoreEndedMarker(dbPath: string, copy: string, now: Date = new Date()): void {
  if (readRestoreEndedMarker(dbPath)?.keptCopy) return
  const body = { version: 1, keptCopy: basename(copy), endedAt: now.toISOString() }
  const fd = openSync(restoreEndedMarkerPath(dbPath), 'w')
  try {
    writeSync(fd, `${JSON.stringify(body)}\n`)
    fsyncSync(fd)
  } finally {
    closeSync(fd)
  }
}

/** Thrown when the unreadable file could not be copied to the snapshot folder. */
export class UnreadableCopyError extends Error {
  readonly failure: DbRecoveryCopyFailure

  constructor(cause: unknown) {
    super('Could not copy the unreadable database to the snapshot folder', { cause })
    this.name = 'UnreadableCopyError'
    const { code } = (cause ?? {}) as { code?: unknown }
    if (code === 'ENOSPC') this.failure = 'disk-full'
    else if (code === 'EACCES' || code === 'EPERM' || code === 'EROFS') {
      this.failure = 'no-permission'
    } else this.failure = 'unknown'
  }
}

/**
 * Copy the file at `dbPath`, and any sidecar beside it, into the snapshot
 * folder, and return the copy's path. The copy is read back and compared with
 * its source before this returns, and a copy that fails is removed.
 *
 * `reuse` is the copy an earlier call made: when it still holds the bytes at
 * `dbPath` and of each sidecar, and has no sidecar the file lacks, it is returned
 * and nothing is written, so a second restore attempt does not store the file twice.
 */
export function keepUnreadableDatabase(
  dbPath: string,
  reuse: string | null = null,
  now: Date = new Date()
): string {
  if (reuse && compareWithLive(reuse, dbPath) === 'same') return reuse

  const dir = snapshotDirFor(dbPath)
  const stamp = now.toISOString().replace(/[:.]/g, '-')
  const target = join(dir, `${UNREADABLE_COPY_PREFIX}${stamp}.db`)
  const written: string[] = []
  try {
    mkdirSync(dir, { recursive: true })
    for (const suffix of ['', ...SIDECAR_SUFFIXES]) {
      const source = `${dbPath}${suffix}`
      if (suffix && !existsSync(source)) continue
      const copy = `${target}${suffix}`
      // EXCL: a name already taken is someone else's file, never overwritten.
      copyFileSync(source, copy, constants.COPYFILE_EXCL)
      written.push(copy)
      const fd = openSync(copy, 'r+')
      try {
        fsyncSync(fd)
      } finally {
        closeSync(fd)
      }
      if (sha256Of(source) !== sha256Of(copy)) {
        throw new Error(`the copy of ${suffix || 'the database file'} does not match its source`)
      }
    }
  } catch (err) {
    for (const copy of written) {
      try {
        rmSync(copy, { force: true })
      } catch {
        // The throw below carries the failure that matters.
      }
    }
    throw new UnreadableCopyError(err)
  }
  return target
}

// `marker`: the marker of a recovery that ended could not be written or removed.
export type RecoveryStep = 'copy' | 'restore' | 'marker'

/**
 * What the log entry for a failed step carries: a code naming the step, and the error
 * to record. A failed copy records the file-system error `UnreadableCopyError` wraps,
 * because the log keeps an error's own name and code and not its cause's.
 */
export function startupRecoveryFailure(
  step: RecoveryStep,
  err: unknown
): { errorCode: 'COPY_FAILED' | 'RESTORE_FAILED' | 'MARKER_FAILED'; error: unknown } {
  const errorCodes = {
    copy: 'COPY_FAILED',
    restore: 'RESTORE_FAILED',
    marker: 'MARKER_FAILED'
  } as const
  return {
    errorCode: errorCodes[step],
    error: err instanceof UnreadableCopyError ? err.cause : err
  }
}

type RecoveryEnded = Extract<DbRecoveryKeepResult, { status: 'ended' }>

export interface UnreadableDatabaseRecovery {
  /**
   * Checks that the file is still unreadable, checks the chosen snapshot, then copies the
   * unreadable file. Replaces nothing.
   */
  keep(fileName: string): DbRecoveryKeepResult
  /** Runs `keep`, then restores the snapshot over the unreadable file. */
  restore(fileName: string): DbRecoveryRestoreResult
  /**
   * After a restore that ended a recovery on an earlier launch: removes the marker so that
   * startup opens the file as it is. Replaces nothing.
   */
  startAsIs(): DbRecoveryStartResult
}

/**
 * The recovery of one unreadable database, for one launch. `restore` cannot
 * reach the replace without the copy: it runs the copy step itself, which costs
 * nothing when the copy is already there.
 *
 * One restore may reach the replace. Once a restore has passed its last check, a
 * failure after it, or a restored file that fails the startup check, ends the
 * recovery: a live file may be changed, so every later call answers `ended` and
 * touches no file. A restore that stops before that point changed nothing and may
 * be tried again. The recovery that ends leaves a marker, so that the next launch
 * opens the window whatever the file is by then.
 *
 * `afterEndedRestore` is that next launch. The operator chooses there between a
 * restore and the file as it is, so a file that reads is copied and restored over
 * like any other, and `startAsIs` is offered.
 */
export function createUnreadableDatabaseRecovery(
  dbPath: string,
  onError: (step: RecoveryStep, err: unknown) => void = () => {},
  afterEndedRestore = false
): UnreadableDatabaseRecovery {
  let keptCopy: string | null = null
  let ended: RecoveryEnded | null = null

  // Stored before anything that can throw runs, and the marker before the result is returned.
  const end = (copy: string, err: unknown): RecoveryEnded => {
    const result: RecoveryEnded = (ended = { status: 'ended', keptCopyPath: copy })
    try {
      writeRestoreEndedMarker(dbPath, copy)
    } catch (markerErr) {
      onError('marker', markerErr)
    }
    onError('restore', err)
    return result
  }

  const removeMarker = (): void => {
    try {
      rmSync(restoreEndedMarkerPath(dbPath), { force: true })
    } catch (err) {
      onError('marker', err)
    }
  }

  // The copy's path, or the result that stops the call before anything is replaced.
  const copyStep = (
    fileName: string
  ): string | Exclude<DbRecoveryKeepResult, { status: 'kept' }> => {
    if (ended) return ended
    // The launch check can fail for a cause that passes, and an older copy must not replace
    // a database that reads.
    if (!afterEndedRestore && isIntactDatabase(dbPath)) return { status: 'readable' }
    if (!isRestorableSnapshot(dbPath, fileName)) return { status: 'snapshot_refused' }
    try {
      keptCopy = keepUnreadableDatabase(dbPath, keptCopy)
    } catch (err) {
      onError('copy', err)
      const cause = err instanceof UnreadableCopyError ? err.failure : 'unknown'
      return { status: 'copy_failed', cause }
    }
    return keptCopy
  }

  const keep = (fileName: string): DbRecoveryKeepResult => {
    const copy = copyStep(fileName)
    return typeof copy === 'string' ? { status: 'kept' } : copy
  }

  const restore = (fileName: string): DbRecoveryRestoreResult => {
    const copy = copyStep(fileName)
    if (typeof copy !== 'string') return copy
    let readsAgain = false
    let replaceAllowed = false
    try {
      // Staging takes a while, so the file is looked at again before a live file goes.
      restoreSnapshotFile(dbPath, fileName, () => {
        // Compared first: the readability check can rewrite the index beside the file.
        const unchanged = compareWithLive(copy, dbPath) === 'same'
        if (!afterEndedRestore && isIntactDatabase(dbPath)) {
          readsAgain = true
          throw new Error('the database reads again')
        }
        if (!unchanged) throw new Error('the database no longer matches the copy kept of it')
        replaceAllowed = true
      })
    } catch (err) {
      if (readsAgain) return { status: 'readable' }
      if (replaceAllowed) return end(copy, err)
      onError('restore', err)
      return { status: 'restore_failed' }
    }
    if (!isIntactDatabase(dbPath)) {
      return end(copy, new Error('the restored file is not a readable database'))
    }
    if (afterEndedRestore) removeMarker()
    return { status: 'restored' }
  }

  const startAsIs = (): DbRecoveryStartResult => {
    if (ended) return ended
    if (!afterEndedRestore) return { status: 'not_offered' }
    if (!isIntactDatabase(dbPath)) return { status: 'unreadable' }
    removeMarker()
    return { status: 'started' }
  }

  return { keep, restore, startAsIs }
}
