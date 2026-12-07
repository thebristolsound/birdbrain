import { createHash } from 'node:crypto'
import {
  closeSync,
  constants,
  copyFileSync,
  existsSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readSync,
  rmSync
} from 'node:fs'
import { join } from 'node:path'
import {
  isIntactDatabase,
  isRestorableSnapshot,
  restoreSnapshotFile,
  snapshotDirFor
} from '@main/services/db/dbSnapshots'
import type {
  DbRecoveryCopyFailure,
  DbRecoveryKeepResult,
  DbRecoveryRestoreResult
} from '@shared/ipc'

// Startup recovery (#1739). A database file that is present and fails
// `isIntactDatabase` must never reach `initDatabase`: SQLite opens a
// zero-length file as a new database, and migrating that builds an empty
// schema where the operator's Cases were.

export type StartupDatabaseState = 'missing' | 'intact' | 'unreadable'

/**
 * What startup found at `dbPath`. `missing` is a first launch and creates a
 * database; `unreadable` is a file that is there and is not one.
 */
export function startupDatabaseState(dbPath: string): StartupDatabaseState {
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

/**
 * The bytes of the file at `dbPath` and of each sidecar beside it, as one string of hashes
 * in which an absent sidecar has its own mark. Null when the file is missing or one that is
 * there cannot be read, which equals no record.
 */
function fingerprintOf(dbPath: string): string | null {
  try {
    return ['', ...SIDECAR_SUFFIXES]
      .map((suffix) => {
        const path = `${dbPath}${suffix}`
        return suffix && !existsSync(path) ? 'absent' : sha256Of(path)
      })
      .join(' ')
  } catch {
    return null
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

/**
 * What the log entry for a failed step carries: a code naming the step, and the error
 * to record. A failed copy records the file-system error `UnreadableCopyError` wraps,
 * because the log keeps an error's own name and code and not its cause's.
 */
export function startupRecoveryFailure(
  step: 'copy' | 'restore',
  err: unknown
): { errorCode: 'COPY_FAILED' | 'RESTORE_FAILED'; error: unknown } {
  return {
    errorCode: step === 'copy' ? 'COPY_FAILED' : 'RESTORE_FAILED',
    error: err instanceof UnreadableCopyError ? err.cause : err
  }
}

export interface UnreadableDatabaseRecovery {
  /**
   * Checks that the file is still unreadable, checks the chosen snapshot, then copies the
   * unreadable file. Replaces nothing.
   */
  keep(fileName: string): DbRecoveryKeepResult
  /** Runs `keep`, then restores the snapshot over the unreadable file. */
  restore(fileName: string): DbRecoveryRestoreResult
}

/**
 * The recovery of one unreadable database, for one launch. `restore` cannot
 * reach the replace without the copy: it runs `keep` itself, which costs
 * nothing when the copy is already there.
 */
export function createUnreadableDatabaseRecovery(
  dbPath: string,
  onError: (step: 'copy' | 'restore', err: unknown) => void = () => {}
): UnreadableDatabaseRecovery {
  let keptCopy: string | null = null
  // What the most recent restore that removed or replaced a live file left at `dbPath`:
  // the fingerprint taken as that restore ended. Null until a restore has changed one.
  let leftover: string | null = null

  // The launch check can fail for a cause that passes, and an older copy must not replace a
  // database that reads. The one file that reads and is still replaced is that leftover,
  // and only while the file and both sidecars are exactly as the restore left them.
  const readsAndIsNoLeftover = (): boolean => {
    // Taken first: the readability check can rewrite the index beside the file.
    const isLeftover = leftover !== null && fingerprintOf(dbPath) === leftover
    return isIntactDatabase(dbPath) && !isLeftover
  }

  const keep = (fileName: string): DbRecoveryKeepResult => {
    if (readsAndIsNoLeftover()) return { status: 'readable' }
    if (!isRestorableSnapshot(dbPath, fileName)) return { status: 'snapshot_refused' }
    try {
      keptCopy = keepUnreadableDatabase(dbPath, keptCopy)
    } catch (err) {
      onError('copy', err)
      const cause = err instanceof UnreadableCopyError ? err.failure : 'unknown'
      return { status: 'copy_failed', cause }
    }
    return { status: 'kept' }
  }

  const restore = (fileName: string): DbRecoveryRestoreResult => {
    const kept = keep(fileName)
    if (kept.status !== 'kept') return kept
    let readsAgain = false
    let replaceAllowed = false
    try {
      // Staging takes a while, so the file is looked at again before a live file goes.
      restoreSnapshotFile(dbPath, fileName, () => {
        // Compared first: the readability check can rewrite the index beside the file.
        const unchanged = keptCopy !== null && compareWithLive(keptCopy, dbPath) === 'same'
        if (readsAndIsNoLeftover()) {
          readsAgain = true
          throw new Error('the database reads again')
        }
        if (!unchanged) throw new Error('the database no longer matches the copy kept of it')
        replaceAllowed = true
      })
    } catch (err) {
      if (readsAgain) return { status: 'readable' }
      // Past the check a sidecar may be gone. The kept copy says whether one is, and a
      // restore that changed nothing leaves no leftover to record.
      if (replaceAllowed && keptCopy && compareWithLive(keptCopy, dbPath) === 'different') {
        leftover = fingerprintOf(dbPath)
      }
      onError('restore', err)
      return { status: 'restore_failed' }
    }
    leftover = fingerprintOf(dbPath)
    if (!isIntactDatabase(dbPath)) {
      onError('restore', new Error('the restored file is not a readable database'))
      return { status: 'restore_failed' }
    }
    return { status: 'restored' }
  }

  return { keep, restore }
}
