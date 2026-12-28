import Database from 'better-sqlite3'
import {
  closeSync,
  existsSync,
  fsyncSync,
  mkdirSync,
  openSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync
} from 'node:fs'
import { dirname, isAbsolute, join, relative, sep } from 'node:path'
import { replaceGenerationsInFile } from '@main/services/db/caseGenerations'
import {
  closeDatabase,
  emptyWalBeforeReplace,
  getDb,
  initDatabase,
  isDatabaseOpen,
  LATEST_SCHEMA_VERSION,
  migrateFile
} from '@main/services/db/core'
import {
  BeforeRestoreCopyError,
  createBeforeRestoreCopy,
  isIntactDatabase,
  listStoredSnapshots,
  pruneSnapshots,
  resolveSnapshot,
  SNAPSHOT_RETENTION,
  snapshotDirFor
} from '@main/services/db/dbSnapshots'
import { isFileThere } from '@main/services/db/dbStartupRecovery'
import {
  RENAME_ATTEMPTS,
  RENAME_RETRY_MS,
  RETRYABLE_RENAME_CODES
} from '@main/services/db/renameRetry'
import { logger } from '@main/services/logger'
import type { DbRecoveryCopyFailure } from '@shared/ipc'

// Restoring the database from a file the operator picked (#1700). Everything
// slow or fallible happens on a scratch copy beside the live database while
// that database stays open; the live file changes only through one rename of a
// copy that has already been checked and migrated. So a refusal at any point
// before the rename leaves nothing to undo.

export type RestoreSource = { kind: 'file'; path: string }

export type RestoreRejection =
  | 'in_progress' // another restore is running
  | 'in_use' // another connection is mid-read on the live database
  | 'not_found' // the picked file is not there
  | 'same_file' // the picked file is the live database, or inside the staging folder
  | 'not_a_database' // not SQLite, user_version below 1, or no `cases` table
  | 'newer_schema' // user_version above LATEST_SCHEMA_VERSION
  | 'source_busy' // another program holds a lock on the picked file
  | 'copy_failed' // the scratch copy could not be written
  | 'migration_failed' // the scratch copy could not be brought to the current schema

// `savedCopy` is the before-restore copy's file name (#1740), or null when no
// database was open to copy. A failure that left the database intact discards
// the copy, so it reports null there too. `reopen_failed` says whether the file was
// replaced (#2431): the database that will not open is then the restored one, and
// otherwise the one that was there before.
export type RestoreOutcome =
  | { status: 'restored'; savedCopy: string | null }
  | { status: 'rejected'; reason: RestoreRejection }
  | { status: 'copy_not_saved'; failure: DbRecoveryCopyFailure }
  | { status: 'replace_failed'; databaseIntact: boolean; savedCopy: string | null }
  | { status: 'reopen_failed'; replaced: true; savedCopy: string | null }
  | { status: 'reopen_failed'; replaced: false }

export type BeforeRestoreCopy =
  | { status: 'saved'; fileName: string | null }
  | { status: 'not_saved'; failure: DbRecoveryCopyFailure }

// Beside the database so the rename is a same-filesystem move, and distinct
// from the snapshot restore's staging name, which that restore clears on entry.
// A folder, not a file: migrating the copy writes its pre-migration snapshot to
// a `db-snapshots` folder beside it, and that must not be the live one, where a
// refused copy would be listed for restore and cost a retention slot.
export const STAGING_SUFFIX = '.file-restore.partial'

export function scratchPathFor(dbPath: string): string {
  return join(`${dbPath}${STAGING_SUFFIX}`, 'restore.db')
}

const DB_SIDECAR_SUFFIXES = ['-wal', '-shm'] as const

// How long a read of the picked file waits on another program's lock.
const SOURCE_BUSY_TIMEOUT_MS = 1000

// `backup()` reports a step that hit SQLITE_BUSY as progress and steps again,
// so a lock taken on the source part-way through would otherwise hold the
// restore, and the in-progress flag with it, for as long as the lock lasts.
const MAX_STALLED_STEPS = 20
// better-sqlite3's own default; a progress callback has to return the rate.
const PAGES_PER_STEP = 100

let inProgress = false

/**
 * Replace the live database at `dbPath` with a copy of `source`, after
 * checking the copy is a Birdbrain database this build can open.
 *
 * Expected outcomes are returned, never thrown, and carry no filesystem path;
 * the cause of each is logged here. The caller owns everything that follows a
 * successful restore, such as clearing state the restored database no longer
 * knows about. `beforeClose` runs once the copy is prepared, with nothing
 * awaited between it and the close: the caller's last read of the live
 * database, which stays open and writable while the copy is prepared.
 */
export async function restoreDatabase(
  source: RestoreSource,
  { dbPath, beforeClose }: { dbPath: string; beforeClose?: () => void }
): Promise<RestoreOutcome> {
  if (inProgress) return rejected('in_progress')
  inProgress = true
  try {
    return await restore(source.path, dbPath, beforeClose)
  } finally {
    inProgress = false
  }
}

async function restore(
  sourcePath: string,
  dbPath: string,
  beforeClose?: () => void
): Promise<RestoreOutcome> {
  // Checked first and again before the close: see the second call below.
  if (!emptyWalBeforeReplace()) return rejected('in_use')

  const staging = `${dbPath}${STAGING_SUFFIX}`
  const scratch = scratchPathFor(dbPath)
  let sourceStat: FileIdentity
  try {
    sourceStat = statIdentity(sourcePath)
  } catch (err) {
    const code = (err as { code?: unknown } | null)?.code
    // Only a missing file is reported as one; a permission error is not.
    return rejected(code === 'ENOENT' || code === 'ENOTDIR' ? 'not_found' : 'copy_failed', err)
  }
  if (!sourceStat.isFile) return rejected('not_a_database')
  // The live database by device and inode, not path string, so another path to
  // the same file, such as a symlink, is caught. The staging folder is checked
  // before anything clears it, since clearing it would delete the source.
  if (isSameFile(sourceStat, dbPath) || isInside(sourcePath, staging)) {
    return rejected('same_file')
  }

  clearStaging(staging)
  const refusal = await prepareScratch(sourcePath, scratch)
  if (refusal) {
    clearStaging(staging)
    return refusal
  }

  // Ahead of the check below, so nothing the caller does here can leave the WAL
  // non-empty at the close. A hook that throws ends the restore with nothing
  // replaced, and takes the prepared copy with it.
  try {
    beforeClose?.()
  } catch (err) {
    clearStaging(staging)
    throw err
  }

  // Again here, with no await between this and the close: the database stayed
  // open while the copy was prepared, and its WAL may have grown since. An
  // empty WAL is what makes deleting the live sidecars below lose nothing.
  if (!emptyWalBeforeReplace()) {
    clearStaging(staging)
    return rejected('in_use')
  }
  // After the check, with nothing awaited before the close, so the copy holds
  // what the rename below replaces.
  const copy = saveBeforeRestoreCopy(dbPath)
  if (copy.status === 'not_saved') {
    clearStaging(staging)
    return { status: 'copy_not_saved', failure: copy.failure }
  }
  closeDatabase()

  try {
    // A -wal left beside the restored file would be replayed over it.
    for (const suffix of DB_SIDECAR_SUFFIXES) rmSync(`${dbPath}${suffix}`, { force: true })
    await renameWithRetry(scratch, dbPath)
  } catch (err) {
    logger.error('db', 'db.restore_replace_failed', undefined, err)
    clearStaging(staging)
    // Not migrated or re-opened when it is no longer a database: opening a
    // zero-length file builds a fresh, empty schema over the operator's data.
    // The copy stays for the startup window to offer.
    if (!isIntactDatabase(dbPath)) {
      return { status: 'replace_failed', databaseIntact: false, savedCopy: copy.fileName }
    }
    discardBeforeRestoreCopy(dbPath, copy.fileName)
    return (await reopen(dbPath))
      ? { status: 'replace_failed', databaseIntact: true, savedCopy: null }
      : { status: 'reopen_failed', replaced: false }
  }

  adoptSnapshots(scratch, dbPath, copy.fileName)
  clearStaging(staging)
  return (await reopen(dbPath))
    ? { status: 'restored', savedCopy: copy.fileName }
    : { status: 'reopen_failed', replaced: true, savedCopy: copy.fileName }
}

/**
 * Save a copy of the open database at `dbPath` before a restore replaces it
 * (#1740). Synchronous: the caller runs it after `emptyWalBeforeReplace()` and
 * closes the database with nothing awaited in between.
 *
 * With no database open there is nothing current to copy: the file there is
 * what an earlier restore left and could not open, and the before-restore copy
 * that restore saved is the one worth keeping.
 */
export function saveBeforeRestoreCopy(dbPath: string): BeforeRestoreCopy {
  if (!isDatabaseOpen()) return { status: 'saved', fileName: null }
  try {
    const schemaVersion = getDb().pragma('user_version', { simple: true }) as number
    return { status: 'saved', fileName: createBeforeRestoreCopy(dbPath, schemaVersion).fileName }
  } catch (err) {
    const copyErr = err instanceof BeforeRestoreCopyError ? err : null
    logger.warn('db', 'db.restore_rejected', undefined, copyErr ? copyErr.cause : err)
    return { status: 'not_saved', failure: copyErr?.failure ?? 'unknown' }
  }
}

/**
 * Remove the before-restore copy a restore saved, once that restore has failed
 * with the database it copied still in place. The slot then keeps the copy an
 * earlier restore saved, since pruning runs only after a replacement.
 */
export function discardBeforeRestoreCopy(dbPath: string, fileName: string | null): void {
  if (fileName === null) return
  const copy = resolveSnapshot(dbPath, fileName)
  if (copy?.kind !== 'before-restore') return
  try {
    rmSync(copy.path, { force: true })
  } catch (err) {
    logger.warn('db', 'db.snapshot_prune_failed', undefined, err)
  }
}

/**
 * Cut the snapshot folder to its retention once a restore has replaced the
 * database. Not before: the copy being restored may be the before-restore copy
 * the new one pushes out. When this restore saved a copy, `savedCopy` names it
 * and the slot keeps it. A failure does not undo the restore, so it is logged.
 */
export function pruneAfterRestore(dbPath: string, savedCopy: string | null): void {
  try {
    pruneSnapshots(dbPath, SNAPSHOT_RETENTION, savedCopy)
  } catch (err) {
    logger.warn('db', 'db.snapshot_prune_failed', undefined, err)
  }
}

// Once the copy is installed, the snapshot taken before migrating it is a
// snapshot of the live database: moved into the live folder. Pruning follows
// whether or not there was one to move. Neither failure undoes the restore,
// which has already happened, so each is logged.
function adoptSnapshots(scratch: string, dbPath: string, savedCopy: string | null): void {
  const staged = listStoredSnapshots(scratch)
  if (staged.length > 0) {
    const dir = snapshotDirFor(dbPath)
    try {
      mkdirSync(dir, { recursive: true })
      for (const { fileName, path } of staged) renameSync(path, join(dir, fileName))
    } catch (err) {
      logger.warn('db', 'db.restore_snapshot_move_failed', undefined, err)
    }
  }
  pruneAfterRestore(dbPath, savedCopy)
}

// Copies the picked file to the scratch path and makes it installable: checked,
// migrated, given new generations, and flushed. Returns the refusal, or null when
// the copy is ready.
async function prepareScratch(sourcePath: string, scratch: string): Promise<RestoreOutcome | null> {
  try {
    mkdirSync(dirname(scratch), { recursive: true })
    await copyToScratch(sourcePath, scratch)
  } catch (err) {
    return rejected(classify(err, 'copy_failed'), err)
  }

  // Checked on the copy, not the source, so what is checked is what is installed.
  let version: number
  try {
    version = readCheckedVersion(scratch)
  } catch (err) {
    return rejected(classify(err, 'copy_failed'), err)
  }
  if (version > LATEST_SCHEMA_VERSION) return rejected('newer_schema')
  if (version < 1) return rejected('not_a_database')

  try {
    await migrateFile(scratch)
  } catch (err) {
    return rejected('migration_failed', err)
  }

  try {
    // migrateFile's connection was the last one, so its close folded the WAL
    // back into the file. A sidecar still here holds pages the rename would
    // leave behind. The restored Cases then get new generations on the copy
    // (ADR-0042), on a connection that is the only one too, so the same check
    // follows its close.
    assertNoSidecar(scratch)
    replaceGenerationsInFile(scratch)
    assertNoSidecar(scratch)
    const fd = openSync(scratch, 'r+')
    try {
      fsyncSync(fd)
    } finally {
      closeSync(fd)
    }
  } catch (err) {
    return rejected('copy_failed', err)
  }
  return null
}

function assertNoSidecar(scratch: string): void {
  if (DB_SIDECAR_SUFFIXES.some((suffix) => existsSync(`${scratch}${suffix}`))) {
    throw new Error('the scratch copy still has a WAL sidecar after its last close')
  }
}

// Through SQLite's backup API rather than a file copy, so committed rows still
// in the source's -wal come across with the main file.
async function copyToScratch(sourcePath: string, scratch: string): Promise<void> {
  // Opening a WAL-mode file read-only creates sidecars beside it; only the ones
  // this read brings into existence are removed again.
  const ours = DB_SIDECAR_SUFFIXES.filter((suffix) => !existsSync(`${sourcePath}${suffix}`))
  let src: Database.Database | null = null
  try {
    src = new Database(sourcePath, { readonly: true, fileMustExist: true })
    src.pragma(`busy_timeout = ${SOURCE_BUSY_TIMEOUT_MS}`)
    // Reads the header now. A locked source otherwise makes `backup()` resolve
    // having copied nothing, and a non-database fails here with SQLITE_NOTADB.
    src.pragma('user_version', { simple: true })
    let remaining = -1
    let stalled = 0
    await src.backup(scratch, {
      progress: ({ remainingPages }) => {
        stalled = remainingPages === remaining ? stalled + 1 : 0
        remaining = remainingPages
        if (stalled >= MAX_STALLED_STEPS) {
          throw Object.assign(new Error('the source stayed locked during the copy'), {
            code: 'SQLITE_BUSY'
          })
        }
        return PAGES_PER_STEP
      }
    })
  } finally {
    try {
      src?.close()
      for (const suffix of ours) rmSync(`${sourcePath}${suffix}`, { force: true })
    } catch {
      // Tidying the source says nothing about the copy.
    }
  }
}

// The schema version of the scratch copy, once it is known to hold a `cases`
// table. A database with no `cases` table is not a Birdbrain database, whatever
// its version says.
function readCheckedVersion(scratch: string): number {
  const conn = new Database(scratch, { fileMustExist: true })
  try {
    const version = conn.pragma('user_version', { simple: true }) as number
    const cases = conn
      .prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'cases'")
      .get()
    return cases ? version : 0
  } finally {
    conn.close()
  }
}

function classify(err: unknown, fallback: RestoreRejection): RestoreRejection {
  const code = (err as { code?: unknown } | null)?.code
  if (typeof code !== 'string') return fallback
  if (code.startsWith('SQLITE_BUSY')) return 'source_busy'
  if (code === 'SQLITE_NOTADB' || code.startsWith('SQLITE_CORRUPT')) return 'not_a_database'
  return fallback
}

export async function renameWithRetry(from: string, to: string): Promise<void> {
  for (let attempt = 1; ; attempt++) {
    try {
      renameSync(from, to)
      return
    } catch (err) {
      const code = (err as { code?: unknown } | null)?.code
      if (attempt >= RENAME_ATTEMPTS || !RETRYABLE_RENAME_CODES.has(String(code))) throw err
      await new Promise((resolve) => setTimeout(resolve, RENAME_RETRY_MS))
    }
  }
}

// Whether the database is open again.
async function reopen(dbPath: string): Promise<boolean> {
  try {
    await initDatabase(dbPath)
    return true
  } catch (err) {
    logger.error('db', 'db.reopen_failed', undefined, err)
    return false
  }
}

interface FileIdentity {
  dev: bigint
  ino: bigint
  isFile: boolean
}

function statIdentity(path: string): FileIdentity {
  const stat = statSync(path, { bigint: true })
  return { dev: stat.dev, ino: stat.ino, isFile: stat.isFile() }
}

/**
 * Whether `path` is the database at `dbPath` or one of its log files, under any name. A file that
 * is not there is none of them. Every other error is thrown, and so is a missing `dbPath`: a file
 * that cannot be examined must not pass for a different one.
 */
export function isLiveDatabaseFile(path: string, dbPath: string): boolean {
  const live = [statIdentity(dbPath)]
  for (const log of [`${dbPath}-wal`, `${dbPath}-shm`]) {
    if (isFileThere(log)) live.push(statIdentity(log))
  }
  if (!isFileThere(path)) return false
  const chosen = statIdentity(path)
  return live.some(({ dev, ino }) => dev === chosen.dev && ino === chosen.ino)
}

function isSameFile(source: FileIdentity, path: string): boolean {
  try {
    const other = statIdentity(path)
    return other.dev === source.dev && other.ino === source.ino
  } catch {
    return false
  }
}

// Resolved first, so a symlink into the folder is caught too. False when the
// folder is not there, since there is then nothing to clear.
function isInside(path: string, dir: string): boolean {
  try {
    const rel = relative(realpathSync.native(dir), realpathSync.native(path))
    return rel !== '' && rel.split(sep)[0] !== '..' && !isAbsolute(rel)
  } catch {
    return false
  }
}

// Non-throwing: on the way in the copy truncates whatever is there anyway, and
// on the way out its own error must not replace the one being reported.
function clearStaging(staging: string): void {
  try {
    rmSync(staging, { recursive: true, force: true })
  } catch {
    // A leftover staging folder costs disk space; nothing reads or trusts it.
  }
}

function rejected(reason: RestoreRejection, cause?: unknown): RestoreOutcome {
  // The log keeps an error's code and never its message, so a refusal with no
  // underlying error is recorded under a code that names the reason.
  const logged =
    cause ?? Object.assign(new Error(reason), { code: `RESTORE_${reason.toUpperCase()}` })
  logger.warn('db', 'db.restore_rejected', undefined, logged)
  return { status: 'rejected', reason }
}
