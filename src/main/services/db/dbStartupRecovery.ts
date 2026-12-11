import { createHash } from 'node:crypto'
import {
  closeSync,
  constants,
  createReadStream,
  existsSync,
  fsyncSync,
  linkSync,
  mkdirSync,
  openSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeSync
} from 'node:fs'
import { copyFile, open } from 'node:fs/promises'
import { basename, join } from 'node:path'
import {
  isIntactDatabase,
  isRestorableSnapshot,
  restoreSnapshotFileAsync,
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

/**
 * The SHA-256 of the bytes on disk at `path`, as hex: the digest a copy is proved by. It is
 * read a chunk at a time, so the recovery window's other work runs between the reads.
 */
export function sha256OfFile(path: string): Promise<string> {
  const hash = createHash('sha256')
  return new Promise((resolve, reject) => {
    createReadStream(path, { highWaterMark: HASH_CHUNK_BYTES })
      .on('data', (chunk) => hash.update(chunk))
      .on('end', () => resolve(hash.digest('hex')))
      .on('error', reject)
  })
}

/**
 * Whether the copy at `copy` holds the file at `dbPath` and each sidecar as they are now:
 * the same bytes, and a sidecar on one side only is a difference. `unreadable` is a file
 * that is there and could not be read, which no caller may take for `same`.
 */
async function compareWithLive(
  copy: string,
  dbPath: string
): Promise<'same' | 'different' | 'unreadable'> {
  try {
    for (const suffix of ['', ...SIDECAR_SUFFIXES]) {
      const kept = existsSync(`${copy}${suffix}`)
      const live = existsSync(`${dbPath}${suffix}`)
      if (!kept || !live) {
        if (suffix === '' || kept !== live) return 'different'
        continue
      }
      if ((await sha256OfFile(`${copy}${suffix}`)) !== (await sha256OfFile(`${dbPath}${suffix}`))) {
        return 'different'
      }
    }
    return 'same'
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

// Each copy is written and proved under its name with this added, which `KEPT_COPY_NAME`
// cannot match, so an app that quits during the copy leaves no unproved kept copy (but see
// `publish`).
const STAGING_SUFFIX = '.partial'

// Copies `source` to `dest`, a name no file may already have, flushes the copy and compares
// both digests. `dest` is added to `written` as soon as the copy made it, for the caller to
// remove on a failure.
async function copyAndProve(
  source: string,
  dest: string,
  what: string,
  written: string[]
): Promise<void> {
  // EXCL: a name already taken is someone else's file, never overwritten.
  await copyFile(source, dest, constants.COPYFILE_EXCL)
  written.push(dest)
  const handle = await open(dest, 'r+')
  try {
    await handle.sync()
  } finally {
    await handle.close()
  }
  if ((await sha256OfFile(source)) !== (await sha256OfFile(dest))) {
    throw new Error(`the copy of ${what} does not match its source`)
  }
}

/**
 * Give the proved copy at `staged` the name `copy`, and fail if that name is taken. A rename
 * would replace a file put there after the copy was proved, or a link there that points
 * nowhere; a hard link fails on either. A link that fails for another reason, as on a file
 * system with no hard links, is replaced by an exclusive copy proved like the first, and an
 * app that quits during that copy leaves part of it under the kept-copy name.
 */
async function publish(staged: string, copy: string, written: string[]): Promise<void> {
  try {
    linkSync(staged, copy)
    written.push(copy)
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'EEXIST') throw err
    await copyAndProve(staged, copy, basename(copy), written)
  }
  rmSync(staged)
}

/**
 * Remove the full-size files an app that quit during a copy left in `dir` under a staging name,
 * so that they do not take the space a new copy needs: a kept-copy name, or its log or index,
 * with the staging suffix, and no other name. One that cannot be removed does not stop the copy.
 */
function clearAbandonedStaging(dir: string): void {
  for (const name of readdirSync(dir)) {
    if (!name.endsWith(STAGING_SUFFIX)) continue
    const kept = name.slice(0, -STAGING_SUFFIX.length).replace(/-(wal|shm)$/, '')
    if (!KEPT_COPY_NAME.test(kept)) continue
    try {
      rmSync(join(dir, name), { force: true })
    } catch {
      // Deliberately swallowed: see above.
    }
  }
}

/**
 * Copy the file at `dbPath`, and any sidecar beside it, into the snapshot
 * folder, and return the copy's path. Each copy is flushed to disk, read back
 * and compared with its source under a staging name; only once every one
 * matches do they take their names, the sidecars before the file. A copy that
 * fails is removed.
 *
 * `reuse` is the copy an earlier call made: when it still holds the bytes at
 * `dbPath` and of each sidecar, and has no sidecar the file lacks, it is returned
 * and nothing is written, so a second restore attempt does not store the file twice.
 */
export async function keepUnreadableDatabase(
  dbPath: string,
  reuse: string | null = null,
  now: Date = new Date()
): Promise<string> {
  if (reuse && (await compareWithLive(reuse, dbPath)) === 'same') return reuse

  const dir = snapshotDirFor(dbPath)
  const stamp = now.toISOString().replace(/[:.]/g, '-')
  const target = join(dir, `${UNREADABLE_COPY_PREFIX}${stamp}.db`)
  const proved: Array<{ staged: string; copy: string }> = []
  const written: string[] = []
  try {
    mkdirSync(dir, { recursive: true })
    clearAbandonedStaging(dir)
    for (const suffix of ['', ...SIDECAR_SUFFIXES]) {
      const source = `${dbPath}${suffix}`
      if (suffix && !existsSync(source)) continue
      const copy = `${target}${suffix}`
      const staged = `${copy}${STAGING_SUFFIX}`
      await copyAndProve(source, staged, suffix || 'the database file', written)
      proved.push({ staged, copy })
    }
    for (const { staged, copy } of proved.reverse()) await publish(staged, copy, written)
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

/** Thrown by a recovery call made while a `keep` or a `restore` of that recovery runs. */
export class RecoveryBusyError extends Error {
  constructor() {
    super('Another step of the database recovery is running')
    this.name = 'RecoveryBusyError'
  }
}

export interface UnreadableDatabaseRecovery {
  /**
   * Checks that the file is still unreadable, checks the chosen snapshot, then copies the
   * unreadable file. Replaces nothing.
   */
  keep(fileName: string): Promise<DbRecoveryKeepResult>
  /** Runs `keep`, then restores the snapshot over the unreadable file. */
  restore(fileName: string): Promise<DbRecoveryRestoreResult>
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
 *
 * `keep` and `restore` wait on the disk, so the window can call again before one
 * answers. Until it does, every call is refused with `RecoveryBusyError` and
 * touches no file: a call that queued instead could run after a restore that
 * let startup open the database.
 */
export function createUnreadableDatabaseRecovery(
  dbPath: string,
  onError: (step: RecoveryStep, err: unknown) => void = () => {},
  afterEndedRestore = false
): UnreadableDatabaseRecovery {
  let keptCopy: string | null = null
  let ended: RecoveryEnded | null = null
  let running = false

  const alone = async <T>(step: () => Promise<T>): Promise<T> => {
    if (running) throw new RecoveryBusyError()
    running = true
    try {
      return await step()
    } finally {
      running = false
    }
  }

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
  const copyStep = async (
    fileName: string
  ): Promise<string | Exclude<DbRecoveryKeepResult, { status: 'kept' }>> => {
    if (ended) return ended
    // The launch check can fail for a cause that passes, and an older copy must not replace
    // a database that reads.
    if (!afterEndedRestore && isIntactDatabase(dbPath)) return { status: 'readable' }
    if (!isRestorableSnapshot(dbPath, fileName)) return { status: 'snapshot_refused' }
    try {
      keptCopy = await keepUnreadableDatabase(dbPath, keptCopy)
    } catch (err) {
      onError('copy', err)
      const cause = err instanceof UnreadableCopyError ? err.failure : 'unknown'
      return { status: 'copy_failed', cause }
    }
    return keptCopy
  }

  const keep = async (fileName: string): Promise<DbRecoveryKeepResult> => {
    const copy = await copyStep(fileName)
    return typeof copy === 'string' ? { status: 'kept' } : copy
  }

  const restore = async (fileName: string): Promise<DbRecoveryRestoreResult> => {
    const copy = await copyStep(fileName)
    if (typeof copy !== 'string') return copy
    let readsAgain = false
    let replaceAllowed = false
    try {
      // Staging takes a while, so the file is looked at again before a live file goes.
      await restoreSnapshotFileAsync(dbPath, fileName, async () => {
        if (!afterEndedRestore && isIntactDatabase(dbPath)) {
          readsAgain = true
          throw new Error('the database reads again')
        }
        // After the check, so a sidecar written while it ran is not removed uncopied.
        if ((await compareWithLive(copy, dbPath)) !== 'same') {
          throw new Error('the database no longer matches the copy kept of it')
        }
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
    if (running) throw new RecoveryBusyError()
    if (ended) return ended
    if (!afterEndedRestore) return { status: 'not_offered' }
    if (!isIntactDatabase(dbPath)) return { status: 'unreadable' }
    removeMarker()
    return { status: 'started' }
  }

  return {
    keep: (fileName) => alone(() => keep(fileName)),
    restore: (fileName) => alone(() => restore(fileName)),
    startAsIs
  }
}
