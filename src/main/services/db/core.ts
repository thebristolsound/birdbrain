import Database from 'better-sqlite3'
import { runMigrations } from '@main/services/db/migrations'
import { createPreMigrationSnapshot } from '@main/services/db/dbSnapshots'

let db: Database.Database | null = null
export const LATEST_SCHEMA_VERSION = 49

/**
 * Snapshot the database if — and only if — migrations are about to change it.
 *
 * Async because better-sqlite3's `db.backup()` is; that is what makes
 * `initDatabase` async in turn. Any throw here reaches the caller and stops
 * `runMigrations` from being reached at all, which is the fail-closed half of
 * #413: an unrecoverable upgrade must not start.
 */
async function snapshotBeforeMigrations(conn: Database.Database, dbPath: string): Promise<void> {
  const version = conn.pragma('user_version', { simple: true }) as number
  // Already current (or ahead, on a downgrade): no migration will run, so
  // there is nothing to snapshot.
  if (version >= LATEST_SCHEMA_VERSION) return
  // An in-memory database has no file to copy and nothing that outlives the
  // process to restore.
  if (dbPath === ':memory:') return
  // A first launch creates the file and runs every migration block against an
  // empty schema. Snapshotting that costs a retention slot to preserve nothing.
  if (version === 0 && isEmptySchema(conn)) return

  await createPreMigrationSnapshot(conn, dbPath, version, LATEST_SCHEMA_VERSION)
}

function isEmptySchema(conn: Database.Database): boolean {
  const row = conn
    .prepare(
      "SELECT COUNT(*) AS count FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'"
    )
    .get() as { count: number }
  return row.count === 0
}

// Nothing here keeps planner statistics current, so any a database carries describe it
// at the size it was when ANALYZE last ran, and the planner trusts them: a search
// planned for a three-row table did not return in 25 seconds over twelve thousand rows,
// holding the main process. Returns whether it removed any. A database whose statistics
// tables are empty or absent is only read.
function discardPlannerStatistics(conn: Database.Database): boolean {
  const tables = conn
    .prepare("SELECT name FROM sqlite_master WHERE name IN ('sqlite_stat1', 'sqlite_stat4')")
    .pluck()
    .all() as string[]
  const holding = tables.filter(
    (table) => conn.prepare(`SELECT 1 FROM ${table} LIMIT 1`).get() !== undefined
  )
  for (const table of holding) conn.exec(`DELETE FROM ${table}`)
  return holding.length > 0
}

function connect(dbPath: string, options?: Database.Options): Database.Database {
  const conn = new Database(dbPath, options)
  conn.pragma('journal_mode = WAL')
  conn.pragma('foreign_keys = ON')
  conn.pragma('busy_timeout = 5000')
  return conn
}

async function openMigrated(
  dbPath: string,
  options?: Database.Options
): Promise<Database.Database> {
  let conn = connect(dbPath, options)
  try {
    await snapshotBeforeMigrations(conn, dbPath)
    runMigrations(conn)
    // The connection that removed the statistics had loaded them, and keeps the row
    // estimates even after `ANALYZE sqlite_schema`. One opened afterwards never reads
    // them. An in-memory database is new, so it holds none to remove.
    if (discardPlannerStatistics(conn)) {
      conn.close()
      conn = connect(dbPath, options)
    }
  } catch (err) {
    conn.close()
    throw err
  }
  return conn
}

export async function initDatabase(dbPath: string): Promise<Database.Database> {
  // Assigned only once the migrations have run, so on failure `getDb()` throws
  // "Database not initialized" rather than handing out a connection to a
  // database this process refused to migrate.
  db = await openMigrated(dbPath)
  return db
}

// Brings a database file that is not the open one to the current schema, with
// the same snapshot-first migration `initDatabase` runs, and closes it again.
// It never sets the module-level handle, so the open database is untouched
// whether this succeeds or throws. A restore migrates its copy here before the
// copy can replace anything.
export async function migrateFile(path: string): Promise<void> {
  const conn = await openMigrated(path, { fileMustExist: true })
  conn.close()
}

// The MCP server's connection (ADR-0038). SQLite itself refuses every write on
// it, and it is never migrated: a schema version this build does not know is
// refused, because reading it through this build's repos would misread it.
export function openDatabaseReadOnly(dbPath: string): Database.Database {
  const conn = new Database(dbPath, { readonly: true, fileMustExist: true })
  conn.pragma('busy_timeout = 5000')
  const version = conn.pragma('user_version', { simple: true }) as number
  if (version !== LATEST_SCHEMA_VERSION) {
    conn.close()
    throw new Error(
      `Database schema version is ${version}; this build reads only version ` +
        `${LATEST_SCHEMA_VERSION}. Open the database in a matching Birdbrain first.`
    )
  }
  db = conn
  return db
}

// Run before a restore closes the database and replaces its file. The close
// deletes the WAL only when no other connection is open; while another process
// holds one (the MCP server, ADR-0038), the WAL survives and SQLite replays it
// over the restored file. Emptying it first leaves nothing to replay. False
// when another connection is mid-read and the WAL could not be emptied. True
// with no connection open, since a restore then has nothing to checkpoint.
export function emptyWalBeforeReplace(): boolean {
  if (!db) return true
  const [{ busy }] = db.pragma('wal_checkpoint(TRUNCATE)') as Array<{ busy: number }>
  return busy === 0
}

export function getDb(): Database.Database {
  if (!db) throw new Error('Database not initialized')
  return db
}

// False between a restore's close and its re-open, and after a restore that left the file
// unreadable, when the app runs on with no database until another restore.
export function isDatabaseOpen(): boolean {
  return db !== null
}

export function closeDatabase(): void {
  if (db) {
    db.close()
    // Cleared, not just closed. A handle left behind after a close is handed
    // out by getDb() as a live connection and fails deep inside a statement;
    // it also makes "no database is open" indistinguishable from "one is",
    // which is what the fail-closed path in initDatabase depends on.
    db = null
  }
}

export function withTransaction<T>(fn: () => T): T {
  return getDb().transaction(fn)()
}

// Context threaded through the per-repo archive-import bulk ops. Repos never
// touch the filesystem: the staged-sidecar read arrives as `getText`.
export interface ImportCtx {
  newCaseId: string
  // Returns an id the archive does not carry unchanged: the collision remap covers only the
  // archive's own rows, so a reference through it can name a row of another Case (#883).
  mapId: (id: string) => string
  mapTag: (id: string) => string
  getText: (oldId: string, newId: string) => string
}

// The four columns v36 added to the working-layer tables (v39 for
// annotation_pins), read off an archive row in this order: author, version,
// tombstone, signature. A row from an archive written before Case Archive
// schema 9 may lack them, and is then this installation's at version 0, as
// every row was before v36.
export function syncColumnValues(
  row: Record<string, unknown>
): [string | null, number, string | null, string | null] {
  return [
    (row.author_installation_id as string | null | undefined) ?? null,
    (row.version as number | null | undefined) ?? 0,
    (row.deleted_at as string | null | undefined) ?? null,
    (row.row_signature as string | null | undefined) ?? null
  ]
}

// The tables whose rows carry a stable `id` that the archive import may need to
// remap on collision. Single source of truth: `hasRowWithId` validates against
// it (the `table` name is interpolated into SQL, so membership is checked first
// — no arbitrary identifier reaches the statement), and caseArchive derives its
// remap loop and row map from the same list, so the two cannot drift.
export const ID_PROBE_TABLES = [
  'captures',
  // A Capture's Exhibit id IS its capture id, so the two probes share one
  // remap; a non-Capture Exhibit and a pooled file have ids of their own.
  'exhibits',
  'staging_files',
  'notes',
  'selectors',
  'extracted_data',
  'capture_archive_refs',
  'annotation_pins',
  'exhibit_annotation_pins',
  // The investigation records (migration 40). The run child tables are keyed
  // by their run and follow its remap; `case_revisions` and `case_change_log`
  // never travel in an archive.
  'subjects',
  'joints',
  'joint_spans',
  'subject_spans',
  'joint_decisions',
  'span_decisions',
  'source_class_marks',
  'copy_marks',
  'withheld_flags',
  'own_identifiers',
  'investigation_runs'
] as const

// The two tables of pins, on Captures and on image Exhibits (#2552). The editor names a pin by id
// alone, so an id is held in one of them at most: the import remap and the receive step each look
// for it in both (#2577).
export const PIN_TABLES = ['annotation_pins', 'exhibit_annotation_pins'] as const

export function isPinTable(table: string): table is (typeof PIN_TABLES)[number] {
  return (PIN_TABLES as readonly string[]).includes(table)
}

// Id-existence probe for the archive import's collision remap. The id of a
// Capture deleted from a Shared Case counts as held (#1877): another member's
// rows kept on it still name it, so an imported Capture must not take it.
export function hasRowWithId(table: string, id: string): boolean {
  if (!(ID_PROBE_TABLES as readonly string[]).includes(table)) {
    throw new Error(`hasRowWithId: table "${table}" is not permitted`)
  }
  const probed = isPinTable(table) ? PIN_TABLES : [table]
  if (probed.some((t) => getDb().prepare(`SELECT 1 FROM ${t} WHERE id = ?`).get(id) !== undefined))
    return true
  return (
    (table === 'captures' || table === 'exhibits') &&
    getDb().prepare('SELECT 1 FROM deleted_captures WHERE id = ?').get(id) !== undefined
  )
}
