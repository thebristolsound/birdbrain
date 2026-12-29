import Database from 'better-sqlite3'
import {
  closeSync,
  copyFileSync,
  existsSync,
  fsyncSync,
  linkSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readdirSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync
} from 'node:fs'
import { copyFile, open } from 'node:fs/promises'
import { basename, dirname, join } from 'node:path'
import { replaceGenerationsInFile } from '@main/services/db/caseGenerations'
import { logger } from '@main/services/logger'
import type { DbRecoveryCopyFailure, DbSnapshot } from '@shared/ipc'

// Pre-migration snapshots (#413, decided in #286): a failed migration has to be
// recoverable, not merely detectable. The copy is taken with better-sqlite3's
// native `db.backup()` — SQLite's own online backup API — rather than
// `wal_checkpoint + copyFileSync`, so it is a consistent point-in-time image of
// the live connection's committed state, WAL included.

// A sibling directory of the database file, not the userData root: a tester
// (and the #291 upgrade-path check) can point at one folder, and the root does
// not accumulate loose .db files that look like the live database.
export const SNAPSHOT_DIR_NAME = 'db-snapshots'

// Small fixed retention. Enough to survive a run of bad upgrades, bounded so a
// large case database cannot quietly multiply itself on a tester's disk.
export const SNAPSHOT_RETENTION = 3

// The copy a restore takes of the database it replaces (#1740) has a slot of
// its own: the most recent one is kept, it never counts against the update
// copies above, and they never push it out.
export const BEFORE_RESTORE_RETENTION = 1

// The staging name a snapshot is written to before it takes its final,
// listable name. Deliberately not `.db`-terminated, so SNAPSHOT_FILE_RE cannot
// match it and a file interrupted mid-write is never offered for restore.
const PARTIAL_SUFFIX = '.partial'

// The staging name a restore copies the snapshot to before it is renamed over
// the live database. Beside the database rather than in the snapshot
// directory, so the rename is a same-filesystem move.
const RESTORE_PARTIAL_SUFFIX = `.restore${PARTIAL_SUFFIX}`

// A SQLite database on disk is the file plus whatever WAL sidecars sit beside
// it. They belong to the file they were written for and to no other.
const DB_SIDECAR_SUFFIXES = ['-wal', '-shm'] as const

// What `databaseContents` copies into its replica: the WAL sidecars, and a rollback journal,
// since a read-only open refuses a file whose journal it would have to roll back.
const CHECKED_SIDECAR_SUFFIXES = [...DB_SIDECAR_SUFFIXES, '-journal'] as const

// `databaseContents` builds its replica in a folder beside the file it checks, and the
// folder's name starts with `<file name>.check-`.
const CHECK_FOLDER_INFIX = '.check-'

// `pre-migration-v<from>-to-v<to>-<stamp>.db`: `<from>` is the schema the
// snapshot holds and `<to>` the one the app was about to write, so the name
// alone says which upgrade it belongs to. `before-restore-v<schema>-<stamp>.db`
// is the database a restore replaced, at the schema it held. The stamp is an
// ISO instant with `:` and `.` swapped for `-` (both are illegal or hostile in
// filenames on Windows), which keeps it fixed-width and therefore sortable as a
// plain string.
const SNAPSHOT_FILE_RE =
  /^(?:pre-migration-v(\d+)-to-v(\d+)|before-restore-v(\d+))-(\d{4}-\d{2}-\d{2}T[\d-]+Z)\.db$/

/**
 * Thrown when the pre-migration snapshot could not be taken. Distinct from a
 * generic Error so startup can tell the operator the migration was *skipped*
 * and their data is untouched, rather than showing the generic crash dialog.
 */
export class PreMigrationSnapshotError extends Error {
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options)
    this.name = 'PreMigrationSnapshotError'
  }
}

export function snapshotDirFor(dbPath: string): string {
  return join(dirname(dbPath), SNAPSHOT_DIR_NAME)
}

function stampFor(date: Date): string {
  return date.toISOString().replace(/:/g, '-').replace(/\./g, '-')
}

function isoFromStamp(stamp: string): string {
  return stamp.replace(/T(\d{2})-(\d{2})-(\d{2})-(\d{3})Z$/, 'T$1:$2:$3.$4Z')
}

function snapshotFileName(fromVersion: number, toVersion: number, date: Date): string {
  return `pre-migration-v${fromVersion}-to-v${toVersion}-${stampFor(date)}.db`
}

function beforeRestoreFileName(schemaVersion: number, date: Date): string {
  return `before-restore-v${schemaVersion}-${stampFor(date)}.db`
}

/**
 * A snapshot as the main process sees it: the renderer-facing shape plus where
 * the file actually is. `path` stops at this module's callers — `listSnapshots`
 * is what crosses IPC, and it does not carry it.
 */
export interface StoredSnapshot extends DbSnapshot {
  path: string
}

function describe(dir: string, fileName: string): StoredSnapshot | null {
  const match = SNAPSHOT_FILE_RE.exec(fileName)
  if (!match) return null
  const [, fromVersion, toVersion, restoredOver, stamp] = match
  const path = join(dir, fileName)
  let sizeBytes: number
  try {
    sizeBytes = statSync(path).size
  } catch {
    // Raced with a delete, or unreadable — either way it is not restorable.
    return null
  }
  const createdAt = isoFromStamp(stamp)
  if (restoredOver !== undefined) {
    return {
      fileName,
      path,
      kind: 'before-restore',
      fromVersion: Number(restoredOver),
      toVersion: null,
      createdAt,
      sizeBytes
    }
  }
  return {
    fileName,
    path,
    kind: 'pre-migration',
    fromVersion: Number(fromVersion),
    toVersion: Number(toVersion),
    createdAt,
    sizeBytes
  }
}

/**
 * Every snapshot in the database's snapshot directory, newest first, with its
 * location on disk. Main-process only — see `listSnapshots` for the IPC shape.
 *
 * Files that do not match the naming pattern are ignored rather than listed:
 * this is the only thing standing between an arbitrary filename and the
 * restore path, so the listing doubles as the allowlist `resolveSnapshot`
 * validates against.
 */
export function listStoredSnapshots(dbPath: string): StoredSnapshot[] {
  const dir = snapshotDirFor(dbPath)
  if (!existsSync(dir)) return []
  const snapshots: StoredSnapshot[] = []
  for (const fileName of readdirSync(dir)) {
    const snapshot = describe(dir, fileName)
    if (snapshot) snapshots.push(snapshot)
  }
  // Sort on the timestamp, not the whole filename: the version segment leads
  // the name and `v9` sorts after `v10` as text.
  return snapshots.sort((a, b) => b.createdAt.localeCompare(a.createdAt))
}

/**
 * Whether the snapshot folder holds a snapshot `listStoredSnapshots` lists: what tells a
 * database file that is gone from a first launch (#429). It throws when it cannot tell, for a
 * folder that is there and cannot be listed and for snapshots none of which can be examined,
 * so that startup never takes either for "no snapshot". The listing reads both as none.
 */
export function holdsSnapshot(dbPath: string): boolean {
  const dir = snapshotDirFor(dbPath)
  let names: string[]
  try {
    names = readdirSync(dir)
  } catch (err) {
    // A link whose folder is gone gives the same error as no folder, and is not one.
    const absent = (err as NodeJS.ErrnoException).code === 'ENOENT'
    if (absent && !lstatSync(dir, { throwIfNoEntry: false })) return false
    throw err
  }
  const failures: unknown[] = []
  for (const name of names) {
    if (!SNAPSHOT_FILE_RE.test(name)) continue
    try {
      statSync(join(dir, name))
      return true
    } catch (err) {
      failures.push(err)
    }
  }
  if (failures.length > 0) throw failures[0]
  return false
}

/**
 * The snapshot listing as the renderer sees it: metadata and the filename that
 * `db:restoreSnapshot` takes, and nothing else.
 *
 * The fields are copied out one by one rather than spread-minus-`path`, so a
 * later main-process-only field on `StoredSnapshot` cannot reach the renderer
 * by default. The renderer has no use for an absolute path, and handing one
 * over discloses the profile location to whatever is running in that window.
 */
export function listSnapshots(dbPath: string): DbSnapshot[] {
  return listStoredSnapshots(dbPath).map(
    ({ fileName, kind, fromVersion, toVersion, createdAt, sizeBytes }) => ({
      fileName,
      kind,
      fromVersion,
      toVersion,
      createdAt,
      sizeBytes
    })
  )
}

export function resolveSnapshot(dbPath: string, fileName: string): StoredSnapshot | null {
  return listStoredSnapshots(dbPath).find((snapshot) => snapshot.fileName === fileName) ?? null
}

/**
 * Delete snapshots beyond the retention limit, and any staging file left by an
 * interrupted snapshot. Returns how many files were removed.
 *
 * Not a plain newest-`keep` cut. Each migration block commits its own
 * `user_version` bump, so an upgrade that dies part-way leaves the database at
 * an intermediate version, and the next launch snapshots *that*. Under a
 * chronological cut, three such launches evict the only copy of the
 * pre-upgrade state and leave three copies of the half-migrated one — the
 * crash-looping upgrade erodes its own recovery. So the slots are dealt round
 * robin across the distinct `fromVersion` groups (newest group first, newest
 * member first within a group): every schema version present keeps a copy
 * before any version keeps a second, and the total is still `keep`. Note the
 * order: with more distinct versions than `keep`, the oldest groups get
 * nothing, so this bounds the directory rather than guaranteeing a copy of
 * every version ever snapshotted.
 *
 * `keep` counts update copies only. Before-restore copies are cut to the
 * newest BEFORE_RESTORE_RETENTION separately, so neither kind evicts the other.
 * `savedCopy`, the copy the calling restore just saved, counts as the newest
 * whatever its stamp says: a clock set back between two restores stamps it
 * earlier than the copy before it.
 */
export function pruneSnapshots(
  dbPath: string,
  keep: number = SNAPSHOT_RETENTION,
  savedCopy: string | null = null
): number {
  const snapshots = listStoredSnapshots(dbPath)
  const kept = selectRetained(
    snapshots.filter(({ kind }) => kind === 'pre-migration'),
    Math.max(0, keep)
  )
  for (const { path } of snapshots
    .filter(({ kind }) => kind === 'before-restore')
    .sort((a, b) => Number(b.fileName === savedCopy) - Number(a.fileName === savedCopy))
    .slice(0, BEFORE_RESTORE_RETENTION)) {
    kept.add(path)
  }
  let removed = 0
  for (const snapshot of snapshots) {
    if (kept.has(snapshot.path)) continue
    rmSync(snapshot.path, { force: true })
    removed++
  }
  return removed + sweepPartials(dbPath)
}

/**
 * Delete staging files left behind by an interrupted snapshot.
 *
 * Retention only bounds what `listStoredSnapshots` can see, and a `.partial`
 * is deliberately unmatchable by SNAPSHOT_FILE_RE. So the crash, power loss or
 * ENOSPC mid-`db.backup()` that PARTIAL_SUFFIX exists for leaves a full-size
 * copy of the database under a unique name that nothing ever counts or
 * removes. Only the caller's own writes reach this directory, and pruning runs
 * after the current snapshot has been renamed into place, so nothing swept
 * here is still being written.
 */
function sweepPartials(dbPath: string): number {
  const dir = snapshotDirFor(dbPath)
  if (!existsSync(dir)) return 0
  let removed = 0
  for (const fileName of readdirSync(dir)) {
    // -wal/-shm are what an interrupted read-back probe leaves beside the
    // staging file; they belong to it, not to anything listable.
    const base = fileName.replace(/(-wal|-shm)$/, '')
    if (!base.endsWith(PARTIAL_SUFFIX)) continue
    if (!SNAPSHOT_FILE_RE.test(base.slice(0, -PARTIAL_SUFFIX.length))) continue
    rmSync(join(dir, fileName), { force: true })
    removed++
  }
  return removed
}

function selectRetained(snapshots: StoredSnapshot[], keep: number): Set<string> {
  const groups: StoredSnapshot[][] = []
  const byVersion = new Map<number, StoredSnapshot[]>()
  for (const snapshot of snapshots) {
    let group = byVersion.get(snapshot.fromVersion)
    if (!group) {
      group = []
      byVersion.set(snapshot.fromVersion, group)
      groups.push(group)
    }
    group.push(snapshot)
  }

  const kept = new Set<string>()
  for (let round = 0; kept.size < keep; round++) {
    let dealt = false
    for (const group of groups) {
      if (round >= group.length) continue
      kept.add(group[round].path)
      dealt = true
      if (kept.size >= keep) break
    }
    if (!dealt) break
  }
  return kept
}

// The snapshot is only worth taking if it can be opened and reports the schema
// it was copied from. Deliberately not `integrity_check`: that is a full scan
// of every page, and paying it on the startup path would scale with case size.
//
// What it does prove: SQLite reads the header and the schema on open, so a
// file truncated by a crash, a full disk or a bad write fails here rather than
// being treated as a database (verified against 0.5x, 0.9x and 0.99x
// truncations of a real database, all of which throw SQLITE_CORRUPT on open).
// What it does not prove: page-level integrity deeper in the file.
export function assertReadable(path: string, fromVersion: number): void {
  // Opening a WAL-mode file read-only creates -wal/-shm beside it and leaves
  // them behind on close. Only the ones this probe brings into existence are
  // removed again, so verifying a snapshot never deletes state it did not
  // create. Not the same as leaving the directory clean: a crash between the
  // open and the close leaves the probe's own -wal/-shm behind, and beside a
  // final-named snapshot those match neither SNAPSHOT_FILE_RE nor
  // `sweepPartials`, so nothing removes them.
  const ours = DB_SIDECAR_SUFFIXES.filter((suffix) => !existsSync(`${path}${suffix}`))
  const probe = new Database(path, { readonly: true, fileMustExist: true })
  try {
    const version = probe.pragma('user_version', { simple: true }) as number
    if (version !== fromVersion) {
      throw new Error(`snapshot reports schema v${version}, expected v${fromVersion}`)
    }
  } finally {
    probe.close()
    for (const suffix of ours) rmSync(`${path}${suffix}`, { force: true })
  }
}

/**
 * Whether `fileName` is a listed snapshot that passes the check a restore runs
 * before it writes anything. The startup recovery (#1739) asks first, so it
 * can refuse an unreadable snapshot before it copies or replaces a file.
 */
export function isRestorableSnapshot(dbPath: string, fileName: string): boolean {
  const snapshot = resolveSnapshot(dbPath, fileName)
  if (!snapshot) return false
  try {
    assertReadable(snapshot.path, snapshot.fromVersion)
    return true
  } catch {
    return false
  }
}

/** What `databaseContents` found: a schema, a database with nothing in it, or neither. */
export type DatabaseContents = 'schema' | 'blank' | 'unreadable'

/**
 * Whether `dbPath` still holds something SQLite will open as an existing
 * database with a schema in it. `databaseContents` says how it is checked.
 */
export function isIntactDatabase(dbPath: string): boolean {
  return databaseContents(dbPath) === 'schema'
}

/**
 * What SQLite finds in the file at `dbPath`. `schema` is a database with
 * something in it. `blank` opens as a database, holds nothing, has
 * `user_version` 0 and is exactly one page long: what a first launch leaves
 * when it stops before its first table (#2391). Only startup may act on
 * `blank`, and only once it has looked for saved copies and Case folders; for
 * every other caller such a file is not intact. `unreadable` is everything
 * else, a missing or zero-length file included.
 *
 * The question a failed restore raises: is the file that is there now still a
 * database, or a truncated remnant? It matters because a zero-length file is
 * not an error to SQLite — it opens as a brand new, empty database, and
 * migrating that forward produces a healthy-looking empty schema over the
 * operator's data (#428). So the emptiness has to be caught before anything
 * migrates the file.
 *
 * Deliberately not `integrity_check`: it reads the header and `sqlite_master`,
 * which is what a truncated or non-database file fails, and says nothing about
 * page-level integrity deeper in the file.
 *
 * Opened in place, SQLite rewrites the index (`-shm`) and creates the sidecars
 * it does not find, and the startup recovery keeps its copy of an unreadable
 * file after this has run (#2403). So the probe opens a replica in a folder of
 * its own: the file hard-linked, or copied in full where it cannot be linked,
 * and each sidecar there copied. While no connection in this process has the
 * file open, that leaves the file and its sidecars as they were. Where the
 * replica cannot be built, or the files change while it is, the file is opened
 * in place as it was before #2403.
 */
export function databaseContents(dbPath: string): DatabaseContents {
  let sizeBytes: number
  try {
    sizeBytes = statSync(dbPath).size
  } catch {
    // Missing or unreadable — either way there is nothing to migrate.
    return 'unreadable'
  }
  if (sizeBytes === 0) return 'unreadable'

  let folder: string | null = null
  try {
    let replica: string
    try {
      // SQLite reads the sidecars beside the file a symbolic link points at.
      const source = realpathSync(dbPath)
      removeCheckFolders(source)
      const found = stateOf(source)
      folder = mkdtempSync(`${source}${CHECK_FOLDER_INFIX}`)
      replica = join(folder, basename(source))
      try {
        linkSync(source, replica)
      } catch {
        copyFileSync(source, replica)
      }
      for (const suffix of CHECKED_SIDECAR_SUFFIXES) {
        copyIfPresent(`${source}${suffix}`, `${replica}${suffix}`)
      }
      // Files copied at different moments can make a database that reads look unreadable.
      if (stateOf(source) !== found) throw new Error('the database changed while it was copied')
    } catch (err) {
      // No answer about the file, such as a full disk or a folder that cannot be written.
      logger.info('db', 'db.intact_check_in_place', undefined, err)
      return opensInPlace(dbPath)
    }
    return contentsAt(replica)
  } finally {
    try {
      if (folder) rmSync(folder, { recursive: true, force: true })
    } catch {
      // A probe that cannot be tidied up says nothing about the file itself,
      // and this function answers a question, so it must not throw.
    }
  }
}

// Read-only, so nothing reaches a linked file.
function contentsAt(path: string): DatabaseContents {
  let probe: Database.Database | null = null
  try {
    probe = new Database(path, { readonly: true, fileMustExist: true })
    const { tables } = probe.prepare(`SELECT count(*) AS tables FROM sqlite_master`).get() as {
      tables: number
    }
    if (tables > 0) return 'schema'
    // The first tables and version 1 are one transaction, so no first launch leaves a later one.
    if (probe.pragma('user_version', { simple: true }) !== 0) return 'unreadable'
    // Pages after an empty first one can hold records that SQLite no longer lists.
    const onePage = statSync(path).size === probe.pragma('page_size', { simple: true })
    return onePage ? 'blank' : 'unreadable'
  } catch {
    return 'unreadable'
  } finally {
    try {
      probe?.close()
    } catch {
      // See `databaseContents`.
    }
  }
}

// Same bookkeeping as `assertReadable`: only the sidecars this open brings into
// existence are removed again.
function opensInPlace(dbPath: string): DatabaseContents {
  const ours = DB_SIDECAR_SUFFIXES.filter((suffix) => !existsSync(`${dbPath}${suffix}`))
  try {
    return contentsAt(dbPath)
  } finally {
    try {
      for (const suffix of ours) rmSync(`${dbPath}${suffix}`, { force: true })
    } catch {
      // See `databaseContents`.
    }
  }
}

// The size and modification time of the file and of each sidecar copied with it.
function stateOf(source: string): string {
  return ['', ...CHECKED_SIDECAR_SUFFIXES]
    .map((suffix) => {
      const stat = statSync(`${source}${suffix}`, { throwIfNoEntry: false })
      return stat ? `${stat.size}:${stat.mtimeMs}` : 'none'
    })
    .join(' ')
}

function copyIfPresent(from: string, to: string): void {
  try {
    copyFileSync(from, to)
  } catch (err) {
    if ((err as { code?: unknown } | null)?.code !== 'ENOENT') throw err
  }
}

// A check that stopped before it removed its folder leaves it behind, and no
// other path removes it. Housekeeping: a folder that cannot be removed does not
// change the answer.
function removeCheckFolders(source: string): void {
  const dir = dirname(source)
  const prefix = `${basename(source)}${CHECK_FOLDER_INFIX}`
  try {
    for (const name of readdirSync(dir)) {
      // Only a name `mkdtempSync` could have given: six letters or digits after the prefix.
      if (!name.startsWith(prefix) || !/^[A-Za-z0-9]{6}$/.test(name.slice(prefix.length))) {
        continue
      }
      rmSync(join(dir, name), { recursive: true, force: true })
    }
  } catch {
    // See above.
  }
}

/**
 * Snapshot `db` to the snapshot directory before migrations run.
 *
 * Throws `PreMigrationSnapshotError` if the snapshot cannot be taken or cannot
 * be read back — the caller must treat that as fatal and leave the database
 * unmigrated (#413 fail-closed).
 */
export async function createPreMigrationSnapshot(
  db: Database.Database,
  dbPath: string,
  fromVersion: number,
  toVersion: number
): Promise<DbSnapshot> {
  const dir = snapshotDirFor(dbPath)
  const fileName = snapshotFileName(fromVersion, toVersion, new Date())
  const target = join(dir, fileName)
  // Written under a name the listing cannot match, then renamed once it has
  // been read back. Deleting a bad file in the `catch` only covers throws we
  // are alive to see; a crash, power loss or ENOSPC mid-backup would otherwise
  // leave a truncated file already carrying a restorable name. Same directory,
  // so the rename is a same-filesystem move and therefore atomic.
  const partial = `${target}${PARTIAL_SUFFIX}`

  try {
    mkdirSync(dir, { recursive: true })
    await db.backup(partial)
    assertReadable(partial, fromVersion)
    renameSync(partial, target)
  } catch (err) {
    // Its own failure must not replace the error that actually stopped the
    // snapshot — `force` only swallows ENOENT, and the interesting failures
    // here (unwritable or non-directory snapshot path) are neither.
    try {
      rmSync(partial, { force: true })
      rmSync(target, { force: true })
    } catch {
      // Nothing to add: the throw below carries the real cause.
    }
    throw new PreMigrationSnapshotError(
      `Could not snapshot the database before migrating from schema v${fromVersion} to v${toVersion}`,
      { cause: err }
    )
  }

  const snapshot = describe(dir, fileName)
  if (!snapshot) {
    throw new PreMigrationSnapshotError(`Snapshot ${fileName} disappeared after it was written`)
  }

  // Pruning is housekeeping, not part of the recoverability promise — the
  // snapshot this migration depends on already exists, so a failure here must
  // not block the upgrade. It is logged because the alternative is a snapshot
  // directory that silently grows.
  try {
    pruneSnapshots(dbPath)
  } catch (err) {
    logger.warn('db', 'db.snapshot_prune_failed', undefined, err)
  }

  logger.info('db', 'db.snapshot_created', { bytes: snapshot.sizeBytes })
  return snapshot
}

/**
 * Thrown when the copy of the database a restore is about to replace could not
 * be saved. `failure` is what the result tells the operator; the cause is for
 * the log.
 */
export class BeforeRestoreCopyError extends Error {
  readonly failure: DbRecoveryCopyFailure

  constructor(failure: DbRecoveryCopyFailure, options?: { cause?: unknown }) {
    super('Could not save a copy of the database before the restore', options)
    this.name = 'BeforeRestoreCopyError'
    this.failure = failure
  }
}

// The mapping `UnreadableCopyError` uses for the startup window's copy.
function copyFailure(err: unknown): DbRecoveryCopyFailure {
  const code = (err as { code?: unknown } | null)?.code
  if (code === 'ENOSPC') return 'disk-full'
  if (code === 'EACCES' || code === 'EPERM' || code === 'EROFS') return 'no-permission'
  return 'unknown'
}

/**
 * Copy the database at `dbPath` into the snapshot directory as a before-restore
 * copy (#1740), read it back, and only then give it its listable name. Prunes
 * nothing: the caller prunes once the replacement is in place, so a restore
 * that stops first leaves the previous before-restore copy where it was.
 *
 * A plain file copy, not `db.backup()`: it is synchronous, so the caller runs
 * it after `emptyWalBeforeReplace()` has folded the WAL into the file and
 * before it closes the connection, with nothing awaited in between. What is
 * copied is then what the restore replaces.
 */
export function createBeforeRestoreCopy(
  dbPath: string,
  schemaVersion: number,
  now: Date = new Date()
): StoredSnapshot {
  const dir = snapshotDirFor(dbPath)
  const fileName = beforeRestoreFileName(schemaVersion, now)
  const target = join(dir, fileName)
  // Staged under a name the listing cannot match, as `createPreMigrationSnapshot` stages.
  const partial = `${target}${PARTIAL_SUFFIX}`

  try {
    mkdirSync(dir, { recursive: true })
    copyFileSync(dbPath, partial)
    const fd = openSync(partial, 'r+')
    try {
      fsyncSync(fd)
    } finally {
      closeSync(fd)
    }
    assertReadable(partial, schemaVersion)
    renameSync(partial, target)
  } catch (err) {
    try {
      rmSync(partial, { force: true })
      rmSync(target, { force: true })
    } catch {
      // Nothing to add: the throw below carries the real cause.
    }
    throw new BeforeRestoreCopyError(copyFailure(err), { cause: err })
  }

  const copy = describe(dir, fileName)
  if (!copy) {
    throw new BeforeRestoreCopyError('unknown', {
      cause: new Error(`${fileName} disappeared after it was written`)
    })
  }
  return copy
}

/**
 * Remove the restore staging file beside `dbPath`, and its sidecars, if any are
 * there.
 *
 * Non-throwing by design, and called from both ends of the restore: on the way
 * in, where the copy that follows would truncate whatever is there anyway, and
 * on the failure path, where its own error would replace the one that actually
 * stopped the restore. A staging file that cannot be removed is a disk-space
 * problem and not a correctness one — nothing reads it and nothing trusts it.
 * A sidecar that cannot be removed stops the next restore before it opens the
 * staged copy.
 */
function clearRestorePartial(dbPath: string): void {
  const partial = `${dbPath}${RESTORE_PARTIAL_SUFFIX}`
  for (const path of [partial, ...DB_SIDECAR_SUFFIXES.map((suffix) => `${partial}${suffix}`)]) {
    try {
      rmSync(path, { force: true })
    } catch {
      // Deliberately swallowed — see above.
    }
  }
}

function assertNoSidecar(path: string): void {
  if (DB_SIDECAR_SUFFIXES.some((suffix) => existsSync(`${path}${suffix}`))) {
    throw new Error('the staged snapshot has a WAL sidecar beside it')
  }
}

/**
 * Replace the live database file with a snapshot. The database at `dbPath` is
 * overwritten, and this function keeps no copy of it. The Settings restore
 * saves one first with `createBeforeRestoreCopy` (#1740), a listed snapshot the
 * operator restores by hand like any other; nothing here rolls back to it.
 *
 * Earlier rounds of #413 kept the replaced database under a `.pre-restore`
 * name with a rollback that tried to undo a part-done swap. Five review rounds
 * found five distinct silent-data-loss paths in that machinery, each in a
 * state the previous round's fix created; it was never in the ticket, and a
 * reversibility promise that is wrong about *which* generation it kept is
 * worse than no promise. Hence one staged copy, one rename, and no state to
 * get wrong.
 *
 * A failed restore is not an unrecoverable one, though: the replacement is
 * staged and renamed into place, so a restore that fails leaves `dbPath`
 * holding the previous database file rather than a piece of the snapshot.
 * That is narrower than "unchanged". The sidecars are removed before the
 * rename, and `-wal` goes first, so a failure after that point leaves the
 * previous database file in place without whatever committed transactions had
 * not yet been checkpointed into it. On the normal path there are none — the
 * caller closes the connection first, and a clean close checkpoints and
 * deletes both sidecars, which makes their removal a no-op — but a hot `-wal`
 * left by an earlier abnormal exit is the case where it costs something.
 *
 * None of this is a promise the caller can lean on — anything about to migrate
 * `dbPath` after a failure should check `isIntactDatabase` first.
 *
 * The caller owns the connection lifecycle: the database MUST already be
 * closed, and must be re-opened afterwards.
 *
 * `beforeReplace` runs once, after the snapshot is staged and before the first
 * live file is removed or replaced. A caller that has to look at the database
 * again does it there and stops the restore by throwing: the staged copy is
 * cleared and the error is rethrown. Without it nothing is asked.
 */
export function restoreSnapshotFile(
  dbPath: string,
  fileName: string,
  beforeReplace?: () => void
): void {
  // The enumerated listing is the allowlist — `resolveSnapshot` only matches
  // files it found in the snapshot directory, so an arbitrary path from the
  // renderer never reaches `copyFileSync`.
  const snapshot = resolveSnapshot(dbPath, fileName)
  if (!snapshot) throw new Error(`Snapshot "${fileName}" was not found`)

  // Anything already at the staging name is a leak from a restore that died
  // between the copy and the rename, and nothing else clears it: `sweepPartials`
  // only scans the snapshot directory, and this file lives beside `dbPath`
  // under a name no listing matches. Left alone it is a full-size second copy
  // of the database, permanently. Cleared before the readability check, so a
  // restore that stops there reclaims the space too.
  clearRestorePartial(dbPath)

  // Before anything is written. A snapshot that is not a database would
  // otherwise overwrite a working one and leave the app with neither.
  assertReadable(snapshot.path, snapshot.fromVersion)

  // Staged beside the database rather than copied straight onto it.
  // `copyFileSync` truncates its destination before the first page lands, so
  // writing directly to `dbPath` means a copy that dies part-way leaves a
  // truncated `birdbrain.db` and no other generation of it — at worst a
  // zero-length file, which SQLite opens as a brand new empty database rather
  // than refusing. The staging file is in the same directory as `dbPath`, so
  // the rename below is a same-filesystem move and therefore atomic: `dbPath`
  // ends up holding either the database it held before or the whole snapshot,
  // never a piece of one.
  const partial = `${dbPath}${RESTORE_PARTIAL_SUFFIX}`

  try {
    copyFileSync(snapshot.path, partial)
    // The restored Cases get new generations on the staged copy (ADR-0042).
    // Opening it would replay a -wal already beside it, and its connection is
    // the only one, so its close folds the WAL back into the file: a sidecar
    // there before the open or after the close stops the restore.
    assertNoSidecar(partial)
    replaceGenerationsInFile(partial)
    assertNoSidecar(partial)
    // Flushed before the rename rather than left to the page cache, so the
    // staged pages are on disk before anything points at them. That buys
    // atomicity against this process dying, which is what is claimed here — not
    // full power-loss durability: the parent directory is never fsynced, so the
    // rename's own directory entry may not survive. It fails in the safe
    // direction (the restore simply did not happen, and the staging file it
    // leaves is cleared by the next one), which is why no directory fsync is
    // paid for on this path.
    const fd = openSync(partial, 'r+')
    try {
      fsyncSync(fd)
    } finally {
      closeSync(fd)
    }
    // The sidecars go before the rename, and not because they are tidy: a -wal
    // left beside the restored file belongs to the database that was just
    // replaced, and SQLite would replay it over the snapshot on the next open.
    // Removing them after the staging copy also keeps every step that can fail
    // on the far side of the live database — a sidecar that cannot be removed
    // stops the restore with the previous database file still in place. Not
    // with everything it held: `-wal` is unlinked first, so a failure at `-shm`
    // or at the rename leaves that file without whatever committed transactions
    // its WAL still held. Normally there are none, since the caller closes the
    // connection first and a clean close checkpoints and deletes both.
    beforeReplace?.()
    for (const suffix of DB_SIDECAR_SUFFIXES) rmSync(`${dbPath}${suffix}`, { force: true })
    renameSync(partial, dbPath)
  } catch (err) {
    // The staging file is the whole snapshot again on disk, so leaving it
    // behind doubles the database's footprint for no benefit. Non-throwing, so
    // its own failure cannot replace the error that stopped the restore.
    clearRestorePartial(dbPath)
    throw err
  }
}

/**
 * `restoreSnapshotFile`, for the startup recovery window (#2392): the same
 * steps in the same order, each explained there, with the copy, the flush and
 * `beforeReplace` awaited so that the window keeps answering while they run.
 * Nothing is awaited between `beforeReplace` and the replace.
 */
export async function restoreSnapshotFileAsync(
  dbPath: string,
  fileName: string,
  beforeReplace?: () => Promise<void>
): Promise<void> {
  const snapshot = resolveSnapshot(dbPath, fileName)
  if (!snapshot) throw new Error(`Snapshot "${fileName}" was not found`)
  clearRestorePartial(dbPath)
  assertReadable(snapshot.path, snapshot.fromVersion)
  const partial = `${dbPath}${RESTORE_PARTIAL_SUFFIX}`

  try {
    await copyFile(snapshot.path, partial)
    assertNoSidecar(partial)
    replaceGenerationsInFile(partial)
    assertNoSidecar(partial)
    const handle = await open(partial, 'r+')
    try {
      await handle.sync()
    } finally {
      await handle.close()
    }
    await beforeReplace?.()
    for (const suffix of DB_SIDECAR_SUFFIXES) rmSync(`${dbPath}${suffix}`, { force: true })
    renameSync(partial, dbPath)
  } catch (err) {
    clearRestorePartial(dbPath)
    throw err
  }
}
