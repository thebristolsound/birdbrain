import { createHash } from 'node:crypto'
import {
  closeSync,
  constants,
  createReadStream,
  existsSync,
  fsyncSync,
  linkSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  statSync,
  writeSync
} from 'node:fs'
import { copyFile, open } from 'node:fs/promises'
import { basename, dirname, join } from 'node:path'
import {
  databaseContents,
  holdsSnapshot,
  isIntactDatabase,
  isRestorableSnapshot,
  listSnapshots,
  restoreSnapshotFileAsync,
  snapshotDirFor
} from '@main/services/db/dbSnapshots'
import type {
  DbRecoveryCopyFailure,
  DbRecoveryEmptyStartResult,
  DbRecoveryKeepResult,
  DbRecoveryRestoreResult,
  DbRecoveryStartResult
} from '@shared/ipc'

// Startup recovery (#1739). A database file that is present and fails
// `isIntactDatabase` must never reach `initDatabase`: SQLite opens a
// zero-length file as a new database, and migrating that builds an empty
// schema where the operator's Cases were. Nor must a file that is gone while a
// snapshot of it is stored (#429): a new database there looks like a new install.
// The one exception is a first launch that stopped before its first table (#2391).

/** The launches that open the recovery window in place of the database. */
export type RecoveryLaunch = 'unreadable' | 'missing' | 'restore_ended'

export type StartupDatabaseState =
  'first_launch' | 'unfinished_first_launch' | 'intact' | RecoveryLaunch

/**
 * Whether a file is at `path`. It throws when it cannot tell, and no caller may take that
 * for "no file": `existsSync` answers false for every failure.
 */
export function isFileThere(path: string): boolean {
  return statSync(path, { throwIfNoEntry: false }) !== undefined
}

// The storage location the settings beside the database name, or '' for the default one. Read
// directly, because `initSettings` writes the file. It throws for settings it cannot read:
// they may name a folder that holds Cases.
function configuredStorage(dataDir: string): string {
  const path = join(dataDir, 'settings.json')
  if (!lstatSync(path, { throwIfNoEntry: false })) return ''
  const saved: unknown = JSON.parse(readFileSync(path, 'utf8'))
  if (typeof saved !== 'object' || saved === null || Array.isArray(saved)) {
    throw new Error('the settings file does not hold settings')
  }
  const { storagePath = '' } = saved as { storagePath?: unknown }
  if (typeof storagePath !== 'string') throw new Error('the storage location is not a path')
  return storagePath
}

// Anything but a plain file counts, so that a link to a Case folder does too.
const holdsFolder = (root: string): boolean =>
  readdirSync(root, { withFileTypes: true }).some((entry) => !entry.isFile())

/**
 * Whether a Case folder is on disk, in the configured storage location or in the default one,
 * which startup falls back to. It throws when it cannot tell, and a configured location that
 * is absent, such as an unplugged drive, is one of those. Only an absent default folder is
 * "none".
 */
function holdsCaseFolder(dbPath: string): boolean {
  const dataDir = dirname(dbPath)
  const configured = configuredStorage(dataDir)
  if (configured && holdsFolder(configured)) return true
  const standard = join(dataDir, 'captures')
  // `lstatSync`, so that a link whose folder is gone does not read as absent.
  return Boolean(lstatSync(standard, { throwIfNoEntry: false })) && holdsFolder(standard)
}

function hasNothingBesideIt(dbPath: string): boolean {
  try {
    return !holdsSnapshot(dbPath) && !holdsCaseFolder(dbPath)
  } catch {
    // It cannot tell, so the file stays refused and the recovery window opens. The launch logs
    // `db.startup_unreadable`, which does not say why the build was refused.
    return false
  }
}

/**
 * What startup found at `dbPath`. `first_launch` is no file and no stored snapshot, and
 * creates a database; `missing` is no file where a snapshot shows there was one (#429).
 * `unfinished_first_launch` is a database with nothing in it, no stored snapshot and no Case
 * folder (#2391), which startup builds once `keepLogBeforeBuild` agrees. `unreadable` is any
 * other file that is there and holds no schema, that one included when it cannot tell what is
 * beside it. `restore_ended` is the marker of a restore that ended a recovery on an earlier
 * launch: it comes first, because that restore can leave a file that passes the check, or no
 * file. Throws when it cannot tell whether there is a marker or a file, or, with no file, a
 * snapshot, and startup then creates nothing.
 */
export function startupDatabaseState(dbPath: string): StartupDatabaseState {
  if (isFileThere(restoreEndedMarkerPath(dbPath))) return 'restore_ended'
  if (!isFileThere(dbPath)) return holdsSnapshot(dbPath) ? 'missing' : 'first_launch'
  const contents = databaseContents(dbPath)
  if (contents === 'schema') return 'intact'
  return contents === 'blank' && hasNothingBesideIt(dbPath)
    ? 'unfinished_first_launch'
    : 'unreadable'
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
 *
 * `mainKept` false is a copy of leftover sidecars alone, and `copy` null is no copy, because
 * there was nothing to keep: a file there now that was not kept is then a difference.
 */
async function compareWithLive(
  copy: string | null,
  dbPath: string,
  mainKept = copy !== null
): Promise<'same' | 'different' | 'unreadable'> {
  try {
    for (const suffix of ['', ...SIDECAR_SUFFIXES]) {
      const kept = copy !== null && (suffix !== '' || mainKept) && existsSync(`${copy}${suffix}`)
      const live = mainKept ? existsSync(`${dbPath}${suffix}`) : isFileThere(`${dbPath}${suffix}`)
      if (!kept || !live) {
        if ((suffix === '' && mainKept) || kept !== live) return 'different'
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

/**
 * Which file is at `dbPath` and at each sidecar's path (its device and file number), with its
 * size, modification time and change time, or that none is there. The change time is there
 * because a file system can give a new file the number of one just removed, and a program can
 * set the modification time back. A file that cannot be examined throws, and no caller may
 * take that for unchanged.
 *
 * Comparing two of these looks narrows the gap to another program and cannot close it: a file
 * can still change or be replaced between the second look and what the caller does next (#2484).
 */
function liveStamps(dbPath: string): string {
  return ['', ...SIDECAR_SUFFIXES]
    .map((suffix) => {
      const found = statSync(`${dbPath}${suffix}`, { bigint: true, throwIfNoEntry: false })
      if (!found) return 'none'
      return [found.dev, found.ino, found.size, found.mtimeNs, found.ctimeNs].join(':')
    })
    .join()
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

/** Thrown when the unreadable file, or a leftover log, could not be copied to the folder. */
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
 * Copy the files at `dbPath` with each suffix of `suffixes` into the snapshot folder, and
 * return the path the copies share, without a suffix. Each copy is flushed to disk, read back
 * and compared with its source under a staging name; only once every one matches do they take
 * their names, the last suffix first. A copy that fails is removed. A sidecar in
 * `ifThere` is left out when it is not there; any other file that is not there is a failure.
 */
async function keepFiles(
  dbPath: string,
  suffixes: readonly string[],
  ifThere: readonly string[],
  now: Date
): Promise<string> {
  const dir = snapshotDirFor(dbPath)
  const stamp = now.toISOString().replace(/[:.]/g, '-')
  const target = join(dir, `${UNREADABLE_COPY_PREFIX}${stamp}.db`)
  const proved: Array<{ staged: string; copy: string }> = []
  const written: string[] = []
  try {
    mkdirSync(dir, { recursive: true })
    clearAbandonedStaging(dir)
    for (const suffix of suffixes) {
      const source = `${dbPath}${suffix}`
      if (ifThere.includes(suffix) && !existsSync(source)) continue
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

/**
 * Copy the file at `dbPath`, and any sidecar beside it, into the snapshot
 * folder, and return the copy's path. `keepFiles` says how each copy is proved.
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
  return keepFiles(dbPath, ['', ...SIDECAR_SUFFIXES], SIDECAR_SUFFIXES, now)
}

/**
 * Keep the log beside an unfinished first launch before startup builds the database, and
 * return the state to go on with. SQLite ignores a log it cannot read and then writes over it,
 * and until the first checkpoint the whole of a new database is in its log. A Case with no
 * Capture has no folder, so such a log can be all that is left of one.
 *
 * With no log, or an empty one, nothing is written. `onKept` is called once a copy is stored. A
 * log that cannot be kept, or that changes once it is copied, goes to `onError` and leaves the
 * file `unreadable`. So does a file, log or index that cannot be examined, with its own error,
 * whether the look before the copy or the one after it finds that, and nothing is copied when the
 * look before does. The state is then read from the disk again, and what
 * `startupDatabaseState` throws is not caught here.
 */
export async function keepLogBeforeBuild(
  dbPath: string,
  onError: (err: unknown) => void,
  onKept: () => void = () => {}
): Promise<StartupDatabaseState> {
  try {
    // SQLite reads the log beside the file a symbolic link points at.
    const log = statSync(`${realpathSync(dbPath)}-wal`, { throwIfNoEntry: false })
    if (!log || log.size === 0) return 'unfinished_first_launch'
    if (lstatSync(dbPath).isSymbolicLink()) {
      throw new Error('the log is beside the file a link points at, and is not copied')
    }
    const before = liveStamps(dbPath)
    await keepUnreadableDatabase(dbPath)
    onKept()
    // This narrows the gap and cannot close it: another program can still write to the log
    // before SQLite opens the file.
    if (liveStamps(dbPath) !== before) throw new Error('the log changed once it was copied')
  } catch (err) {
    onError(err)
    return 'unreadable'
  }
  return startupDatabaseState(dbPath)
}

/**
 * Copy the sidecars a database that is gone left beside `dbPath`, and return the path the
 * copies share, without a suffix: no file is at that path itself. Null, with nothing written,
 * when there is neither. `reuse` is as in `keepUnreadableDatabase`.
 */
export async function keepLeftoverLogs(
  dbPath: string,
  reuse: string | null = null,
  now: Date = new Date()
): Promise<string | null> {
  let logs: string[]
  try {
    logs = SIDECAR_SUFFIXES.filter((suffix) => isFileThere(`${dbPath}${suffix}`))
  } catch (err) {
    throw new UnreadableCopyError(err)
  }
  if (logs.length === 0) return null
  if (reuse && (await compareWithLive(reuse, dbPath, false)) === 'same') return reuse
  return keepFiles(dbPath, logs, [], now)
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

// What a call kept before it may replace anything. `path` is null when nothing was there to
// keep, and `main` is false when no database file was, so `path` then names sidecars alone.
interface Kept {
  path: string | null
  main: boolean
}

/** Thrown by a recovery call made while a `keep` or a `restore` of that recovery runs. */
export class RecoveryBusyError extends Error {
  constructor() {
    super('Another step of the database recovery is running')
    this.name = 'RecoveryBusyError'
  }
}

export interface UnreadableDatabaseRecovery {
  /**
   * Checks that the file does not read, checks the chosen snapshot, then copies the
   * unreadable file, or the sidecars left where a file is gone. Replaces nothing.
   */
  keep(fileName: string): Promise<DbRecoveryKeepResult>
  /** Runs `keep`, then restores the snapshot over the unreadable file, or where none is. */
  restore(fileName: string): Promise<DbRecoveryRestoreResult>
  /**
   * After a restore that ended a recovery on an earlier launch: removes the marker so that
   * startup opens the file as it is. Replaces nothing.
   */
  startAsIs(): DbRecoveryStartResult
  /**
   * With no database file, on a `missing` launch or, while a snapshot is stored, on a
   * `restore_ended` one: keeps leftover sidecars, removes them, and lets startup create an
   * empty database (#429). It never creates or replaces the file.
   */
  startEmpty(): Promise<DbRecoveryEmptyStartResult>
}

/**
 * The recovery of one unreadable or missing database, for one launch. `restore` cannot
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
 * `launch` is why the window opened. `restore_ended` is that next launch. The
 * operator chooses there between a restore and the file as it is, so a file that
 * reads is copied and restored over like any other, and `startAsIs` is offered.
 *
 * `missing` is a launch that found no file (#429). While there is none, there and on
 * a `restore_ended` launch, a restore has only leftover sidecars to keep, and stops
 * when a file or a sidecar that was not kept is there before the replace. One that
 * fails after its last check ends the recovery and writes no marker, because the
 * marker names a copy of a database. `startEmpty` is offered there too.
 *
 * `keep`, `restore` and `startEmpty` wait on the disk, so the window can call again before one
 * answers. Until it does, every call is refused with `RecoveryBusyError` and
 * touches no file: a call that queued instead could run after a restore that
 * let startup open the database.
 */
export function createUnreadableDatabaseRecovery(
  dbPath: string,
  onError: (step: RecoveryStep, err: unknown) => void = () => {},
  launch: RecoveryLaunch = 'unreadable'
): UnreadableDatabaseRecovery {
  let lastKept: Kept | null = null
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
  const end = ({ path, main }: Kept, err: unknown): RecoveryEnded => {
    const log = path && SIDECAR_SUFFIXES.map((s) => `${path}${s}`).find((copy) => existsSync(copy))
    const result: RecoveryEnded = (ended = {
      status: 'ended',
      keptCopyPath: main ? path : (log ?? null)
    })
    if (path && main) {
      try {
        writeRestoreEndedMarker(dbPath, path)
      } catch (markerErr) {
        onError('marker', markerErr)
      }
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

  const copyFailed = (err: unknown): Extract<DbRecoveryKeepResult, { status: 'copy_failed' }> => {
    onError('copy', err)
    const cause = err instanceof UnreadableCopyError ? err.failure : 'unknown'
    return { status: 'copy_failed', cause }
  }

  const keepLogs = async (): Promise<Kept> => {
    const reuse = lastKept?.main ? null : (lastKept?.path ?? null)
    return (lastKept = { path: await keepLeftoverLogs(dbPath, reuse), main: false })
  }

  const keepDatabase = async (): Promise<Kept> => {
    const reuse = lastKept?.main ? lastKept.path : null
    return (lastKept = { path: await keepUnreadableDatabase(dbPath, reuse), main: true })
  }

  // Compares what was kept with the live files. The answer is a last look, for the caller to
  // take with nothing awaited after it: whether they matched, and neither the file nor a
  // sidecar was replaced or changed since before the comparison. The comparison waits on the
  // disk for each file in turn, so one can be rewritten once it has been read. When the
  // first look cannot examine a file, nothing is compared and the answer throws that error. The
  // last look is taken only when the comparison matched, and throws when it cannot examine one.
  const compareForReplace = async ({ path, main }: Kept): Promise<() => boolean> => {
    let before: string
    try {
      before = liveStamps(dbPath)
    } catch (err) {
      return () => {
        throw err
      }
    }
    const matched = (await compareWithLive(path, dbPath, main)) === 'same'
    return () => matched && liveStamps(dbPath) === before
  }

  // Whether a file is there that a replace would remove or cover and that has no copy. Only
  // that a log's copy exists is checked: `compareForReplace` answers for what the copy holds.
  const isUnkeptFileThere = ({ path }: Kept): boolean =>
    isFileThere(dbPath) ||
    SIDECAR_SUFFIXES.some(
      (suffix) => isFileThere(`${dbPath}${suffix}`) && !(path && existsSync(`${path}${suffix}`))
    )

  // What was kept, or the result that stops the call before anything is replaced.
  const copyStep = async (
    fileName: string
  ): Promise<
    { status: 'copied'; kept: Kept } | Exclude<DbRecoveryKeepResult, { status: 'kept' }>
  > => {
    if (ended) return ended
    // The launch check can fail for a cause that passes, and an older copy must not replace
    // a database that reads.
    if (launch !== 'restore_ended' && isIntactDatabase(dbPath)) return { status: 'readable' }
    if (!isRestorableSnapshot(dbPath, fileName)) return { status: 'snapshot_refused' }
    try {
      const logsAlone = launch !== 'unreadable' && !isFileThere(dbPath)
      return { status: 'copied', kept: await (logsAlone ? keepLogs() : keepDatabase()) }
    } catch (err) {
      return copyFailed(err)
    }
  }

  const keep = async (fileName: string): Promise<DbRecoveryKeepResult> => {
    const copy = await copyStep(fileName)
    return copy.status === 'copied' ? { status: 'kept' } : copy
  }

  const restore = async (fileName: string): Promise<DbRecoveryRestoreResult> => {
    const copy = await copyStep(fileName)
    if (copy.status !== 'copied') return copy
    const { kept } = copy
    let readsAgain = false
    let replaceAllowed = false
    try {
      // Staging takes a while, so the file is looked at again before a live file goes.
      await restoreSnapshotFileAsync(dbPath, fileName, async () => {
        if (launch !== 'restore_ended' && isIntactDatabase(dbPath)) {
          readsAgain = true
          throw new Error('the database reads again')
        }
        // After the check, so a sidecar written while it ran is not removed uncopied.
        const stillMatches = await compareForReplace(kept)
        // Nothing is awaited from here to the replace. The comparison waits on the disk, so a
        // log can have changed, or a file appeared, since it looked. Another program can still
        // act between this look and the removal and rename in `restoreSnapshotFileAsync`: the
        // look narrows that gap and cannot close it.
        if (!stillMatches()) {
          throw new Error('the database no longer matches the copy kept of it')
        }
        if (!kept.main && isUnkeptFileThere(kept)) {
          throw new Error('a file with no kept copy appeared where the database was')
        }
        replaceAllowed = true
      })
    } catch (err) {
      if (readsAgain) return { status: 'readable' }
      if (replaceAllowed) return end(kept, err)
      onError('restore', err)
      return { status: 'restore_failed' }
    }
    if (!isIntactDatabase(dbPath)) {
      return end(kept, new Error('the restored file is not a readable database'))
    }
    if (launch === 'restore_ended') removeMarker()
    return { status: 'restored' }
  }

  const startAsIs = (): DbRecoveryStartResult => {
    if (running) throw new RecoveryBusyError()
    if (ended) return ended
    if (launch !== 'restore_ended') return { status: 'not_offered' }
    if (!isIntactDatabase(dbPath)) return { status: 'unreadable' }
    removeMarker()
    return { status: 'started' }
  }

  // The answer to an empty start when a file is there, or null when none is.
  const answerForFile = (): Extract<
    DbRecoveryEmptyStartResult,
    { status: 'readable' | 'file_present' }
  > | null => {
    if (!isFileThere(dbPath)) return null
    const reads = launch === 'missing' && isIntactDatabase(dbPath)
    return { status: reads ? 'readable' : 'file_present' }
  }

  const startEmpty = async (): Promise<DbRecoveryEmptyStartResult> => {
    if (ended) return ended
    if (launch === 'unreadable') return { status: 'not_offered' }
    const found = answerForFile()
    if (found) return found
    if (launch === 'restore_ended' && listSnapshots(dbPath).length === 0) {
      return { status: 'not_offered' }
    }
    let kept: Kept
    try {
      kept = await keepLogs()
    } catch (err) {
      return copyFailed(err)
    }
    const stillMatches = await compareForReplace(kept)
    // Nothing is awaited from here on. A file that came back is answered first, because a log
    // that no longer matches is then most likely its own. The look at the logs narrows the gap
    // before their removal and cannot close it: another program can still act in between.
    const appeared = answerForFile()
    if (appeared) return appeared
    let changed: boolean
    try {
      changed = !stillMatches() || isUnkeptFileThere(kept)
    } catch (err) {
      return copyFailed(err)
    }
    if (changed) {
      return copyFailed(new Error('a leftover log no longer matches the copy kept of it'))
    }
    try {
      for (const suffix of SIDECAR_SUFFIXES) rmSync(`${dbPath}${suffix}`, { force: true })
    } catch (err) {
      onError('copy', err)
      throw err
    }
    if (launch === 'restore_ended') removeMarker()
    return { status: 'started' }
  }

  return {
    keep: (fileName) => alone(() => keep(fileName)),
    restore: (fileName) => alone(() => restore(fileName)),
    startAsIs,
    startEmpty: () => alone(startEmpty)
  }
}
