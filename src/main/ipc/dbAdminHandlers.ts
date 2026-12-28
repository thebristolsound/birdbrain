import { writeFileSync } from 'fs'
import { join } from 'path'
import { isDatabaseOpen } from '@main/services/db/core'
import * as dbAdmin from '@main/services/db/dbAdmin'
import * as dbSnapshots from '@main/services/db/dbSnapshots'
import {
  discardBeforeRestoreCopy,
  pruneAfterRestore,
  restoreDatabase,
  saveBeforeRestoreCopy,
  type BeforeRestoreCopy,
  type RestoreRejection
} from '@main/services/db/dbRestore'
import * as personaSessions from '@main/services/persona/personaSessions'
import { rebuildAllFields } from '@main/services/search/fieldIndex'
import type { RecaptureService } from '@main/services/recapture'
import { logger } from '@main/services/logger'
import { IpcFailure } from '@main/ipcWrap'
import type { IpcHandlers } from '@main/ipc/handlers'
import { rethrowNoteCaseMismatch } from '@main/ipc/noteHandlers'
import type { OpenDialog, SaveDialog } from '@main/ipc/ports'

// Both restores refuse before closing, so the app keeps its database open.
const DB_IN_USE_MESSAGE =
  'Another program is reading the database, such as an AI agent connected to Birdbrain. ' +
  'Wait for it to finish or close it, then try the restore again.'

// Fixed text with no path in it: the cause is in the log, and the renderer
// shows this message as it is.
const RESTORE_REJECTED_MESSAGES: Record<Exclude<RestoreRejection, 'in_use'>, string> = {
  in_progress: 'Another restore is already running. Wait for it to finish.',
  not_found: 'The chosen file could not be found.',
  same_file: 'The chosen file is the database Birdbrain is already using.',
  not_a_database: 'The chosen file is not a Birdbrain database.',
  newer_schema: 'The chosen file comes from a newer version of Birdbrain.',
  source_busy: 'Another program is using the chosen file. Close it, then try again.',
  copy_failed: 'The chosen file could not be copied. See Diagnostics → Log.',
  migration_failed:
    'The chosen file could not be upgraded to this version of Birdbrain. ' +
    'See Diagnostics → Log.'
}

const COPY_NOT_SAVED_DETAIL: Record<
  Extract<BeforeRestoreCopy, { status: 'not_saved' }>['failure'],
  string
> = {
  'disk-full': ': the disk is full.',
  'no-permission': ': Birdbrain does not have permission.',
  unknown: '.'
}

// Both restores empty the WAL before they close the database, so a failure that leaves the
// previous file in place has lost nothing from it.
const RESTORE_FAILED_INTACT_MESSAGE = 'The current database is unchanged and still open.'

// The replacement failed, and then the database it left in place would not open. After a
// replacement that worked, both restores return `openFailed` instead (#2431).
const REOPEN_FAILED_MESSAGE =
  'The current database was not replaced, but it could not be opened. Restart Birdbrain.'

// Both restores save a copy of the current database before they close it (#1740), and refuse
// when they cannot.
function copyNotSaved(
  failure: Extract<BeforeRestoreCopy, { status: 'not_saved' }>['failure']
): IpcFailure {
  return new IpcFailure(
    'Birdbrain could not save a copy of the current database first' +
      `${COPY_NOT_SAVED_DETAIL[failure]} Nothing was changed.`,
    'DB_RESTORE_COPY_FAILED'
  )
}

// The file is no longer a database and nothing re-opened it, so every later call in this
// session would fail. At the next start the recovery window (#1739) opens for a file in this
// state, and its list holds the copy the restore saved, when it saved one.
function restoreUnreadable(savedCopy: string | null): IpcFailure {
  return new IpcFailure(
    savedCopy
      ? 'Quit Birdbrain. At the next start, the recovery window offers the copy saved ' +
          'before this restore.'
      : 'Quit Birdbrain. At the next start, the recovery window opens.',
    'DB_RESTORE_UNREADABLE'
  )
}

// Database Admin is a genuine fourth write path for notes.anchor_json
// (#234) and notes.body_doc (#389), so a cross-case anchor or Mention
// rejected here needs the same structured IpcFailure translation as
// notes:create/notes:update rather than a raw rejected promise. A refused
// Shared Case row (#1512) gets one too, so the view shows its message.
function rethrowDbAdminWrite(err: unknown): never {
  if (err instanceof dbAdmin.SharedCaseRowError) {
    throw new IpcFailure(err.message, 'SHARED_CASE_ROW')
  }
  rethrowNoteCaseMismatch(err)
}

export interface DbAdminPorts {
  dialog: SaveDialog & OpenDialog
  getUserDataPath: () => string
  quit: () => void
  recaptureService: Pick<
    RecaptureService,
    'beginRestore' | 'finishRestore' | 'restartQueue' | 'withPersonaStopped'
  >
}

type DbAdminChannel =
  | 'db:stats'
  | 'db:tableRows'
  | 'db:createRow'
  | 'db:updateRow'
  | 'db:deleteRow'
  | 'db:vacuum'
  | 'db:rebuildFts'
  | 'db:integrityCheck'
  | 'db:purgeArchived'
  | 'db:findOrphans'
  | 'db:cleanOrphans'
  | 'db:findDriftedNotes'
  | 'db:repairDriftedNotes'
  | 'db:backup'
  | 'db:restore'
  | 'db:snapshots'
  | 'db:restoreSnapshot'
  | 'db:isOpen'
  | 'db:quit'
  | 'db:exportTable'

export function dbAdminHandlers({
  dialog,
  getUserDataPath,
  quit,
  recaptureService
}: DbAdminPorts): IpcHandlers<DbAdminChannel> {
  const resolveDbPath = (): string => join(getUserDataPath(), 'birdbrain.db')

  return {
    'db:stats': () => dbAdmin.getDbStats(resolveDbPath()),
    'db:tableRows': (_, params) => dbAdmin.getTableRows(params),
    'db:createRow': (_, params) => {
      try {
        return dbAdmin.createRow(params.table, params.data)
      } catch (err) {
        rethrowDbAdminWrite(err)
      }
    },
    'db:updateRow': (_, params) => {
      try {
        return dbAdmin.updateRow(params.table, params.pk, params.data)
      } catch (err) {
        rethrowDbAdminWrite(err)
      }
    },
    'db:deleteRow': (_, params) => {
      try {
        return dbAdmin.deleteRow(params.table, params.pk)
      } catch (err) {
        rethrowDbAdminWrite(err)
      }
    },
    'db:vacuum': () => dbAdmin.vacuumDb(resolveDbPath()),
    // rebuildFts is synchronous; the field rebuild yields between Captures, so it
    // runs after it, and the result carries both counts.
    'db:rebuildFts': async () => {
      const { rowsIndexed, textsHealed } = dbAdmin.rebuildFts()
      const { indexed, noSource, failed } = await rebuildAllFields()
      return {
        rowsIndexed,
        textsHealed,
        fieldExhibitsIndexed: indexed,
        fieldExhibitsNoSource: noSource,
        fieldExhibitsFailed: failed
      }
    },
    'db:integrityCheck': () => dbAdmin.checkIntegrity(),
    'db:purgeArchived': () => dbAdmin.purgeArchived(),
    'db:findOrphans': () => dbAdmin.findOrphans(),
    'db:cleanOrphans': (_, report) => dbAdmin.cleanOrphans(report),
    'db:findDriftedNotes': () => dbAdmin.findDriftedNotes(),
    'db:repairDriftedNotes': () => dbAdmin.repairDriftedNotes(),
    'db:backup': async () => {
      const { canceled, filePath } = await dialog.showSaveDialog({
        defaultPath: 'birdbrain-backup.db',
        filters: [{ name: 'SQLite Database', extensions: ['db'] }]
      })
      if (canceled || !filePath) return null
      try {
        await dbAdmin.backupDatabase(resolveDbPath(), filePath)
      } catch (err) {
        if (err instanceof dbAdmin.BackupOverDatabaseError) {
          throw new IpcFailure(
            RESTORE_REJECTED_MESSAGES.same_file + ' Nothing was changed.',
            'DB_BACKUP_SAME_FILE'
          )
        }
        throw err
      }
      return { path: filePath }
    },
    'db:restore': async () => {
      const { canceled, filePaths } = await dialog.showOpenDialog({
        filters: [{ name: 'SQLite Database', extensions: ['db'] }],
        properties: ['openFile']
      })
      if (canceled || filePaths.length === 0) return { restored: false }

      const userDataPath = getUserDataPath()
      // Read as the restore closes the database, not before it copies the file: the queue takes
      // jobs while the copy is prepared, and each one the restored copy lacks is owed its end.
      let jobsBefore: ReturnType<typeof recaptureService.beginRestore> = []
      const outcome = await restoreDatabase(
        { kind: 'file', path: filePaths[0] },
        {
          dbPath: join(userDataPath, 'birdbrain.db'),
          beforeClose: () => {
            jobsBefore = recaptureService.beginRestore()
          }
        }
      )

      switch (outcome.status) {
        case 'restored':
          // As for a snapshot restore below: the restored jobs go through the startup pass, and
          // a job under a Persona the file lacks is stopped. The Persona's sign-in stays.
          recaptureService.finishRestore(jobsBefore)
          await personaSessions.stopJobsOfMissingPersonas(
            userDataPath,
            recaptureService.withPersonaStopped
          )
          return { restored: true, savedCopy: outcome.savedCopy }
        case 'rejected':
          if (outcome.reason === 'in_use') throw new IpcFailure(DB_IN_USE_MESSAGE, 'DB_IN_USE')
          throw new IpcFailure(
            `${RESTORE_REJECTED_MESSAGES[outcome.reason]} Nothing was changed.`,
            'DB_RESTORE_REJECTED'
          )
        case 'copy_not_saved':
          throw copyNotSaved(outcome.failure)
        case 'replace_failed':
          // The session's own database is open again with its queued jobs, and the close may have
          // stopped the queue.
          if (outcome.databaseIntact) recaptureService.restartQueue()
          throw outcome.databaseIntact
            ? new IpcFailure(RESTORE_FAILED_INTACT_MESSAGE, 'DB_RESTORE_FAILED')
            : restoreUnreadable(outcome.savedCopy)
        case 'reopen_failed':
          if (!outcome.replaced) throw new IpcFailure(REOPEN_FAILED_MESSAGE, 'DB_REOPEN_FAILED')
          return { restored: true, openFailed: true, savedCopy: outcome.savedCopy }
      }
    },
    'db:snapshots': () => dbSnapshots.listSnapshots(resolveDbPath()),
    'db:restoreSnapshot': async (_, params) => {
      const userDataPath = getUserDataPath()
      const dbPath = join(userDataPath, 'birdbrain.db')
      const { closeDatabase, emptyWalBeforeReplace, initDatabase } =
        await import('@main/services/db/core')

      // Resolve before closing: an unknown filename is the likely failure, and
      // it costs nothing to hit it while the database is still open.
      if (!dbSnapshots.resolveSnapshot(dbPath, params.fileName)) {
        throw new IpcFailure(`Snapshot "${params.fileName}" was not found`, 'NOT_FOUND')
      }
      if (!emptyWalBeforeReplace()) throw new IpcFailure(DB_IN_USE_MESSAGE, 'DB_IN_USE')
      // Nothing is awaited between the check above and the close below, so the copy holds what
      // the restore replaces.
      const copy = saveBeforeRestoreCopy(dbPath)
      if (copy.status === 'not_saved') throw copyNotSaved(copy.failure)

      const jobsBefore = recaptureService.beginRestore()
      closeDatabase()
      let restoreErr: unknown = null
      try {
        dbSnapshots.restoreSnapshotFile(dbPath, params.fileName)
      } catch (err) {
        // Held, not thrown: the re-open below has to happen either way, and if
        // that fails too its error would replace this one — leaving the operator
        // with the consequence and none of the cause.
        restoreErr = err
        logger.error('db', 'db.snapshot_restore_failed', undefined, err)
      }

      // A failed restore normally leaves the previous database in place — the
      // replacement is staged and renamed — but "normally" is not a guarantee to
      // migrate on. `initDatabase` on a truncated or zero-length file does not
      // fail: SQLite opens a zero-length file as a brand new database, and the
      // migrations then build a fresh schema in it. The operator would be told
      // only that the snapshot could not be restored, over an empty database —
      // the #428 outcome arriving by another route. So a restore that failed
      // must prove the file is still a database before anything migrates it.
      if (restoreErr && !dbSnapshots.isIntactDatabase(dbPath)) {
        logger.error('db', 'db.snapshot_restore_left_no_database', undefined, restoreErr)
        throw restoreUnreadable(copy.fileName)
      }
      // A failure with the database in place keeps the slot's earlier copy; a replacement makes
      // the new copy the one the slot keeps.
      if (restoreErr) discardBeforeRestoreCopy(dbPath, copy.fileName)
      else pruneAfterRestore(dbPath, copy.fileName)

      try {
        // Re-open either way — a half-done restore must not leave the running app
        // without a database. A snapshot older than the current schema migrates
        // forward here, taking a fresh pre-migration snapshot of itself first.
        await initDatabase(dbPath)
      } catch (err) {
        // A failed re-open leaves `db` unset in core.ts, so every later IPC call
        // in this session fails with "Database not initialized". Say that, rather
        // than reporting it as a problem with the restore. Returned, not thrown, once the file
        // was replaced: a refusal cannot carry the name of the copy that undoes it.
        logger.error('db', 'db.reopen_failed', undefined, err)
        if (restoreErr) throw new IpcFailure(REOPEN_FAILED_MESSAGE, 'DB_REOPEN_FAILED')
        return { restored: true, openFailed: true, savedCopy: copy.fileName }
      }

      // The restored copy is open in this session, so its jobs from an earlier one go through the
      // startup pass now, before anything awaits: a `queued` row would otherwise run without the
      // Operator resuming it. Not after a failed restore, whose database holds this session's jobs:
      // its queue starts again instead, since the close may have stopped it.
      if (restoreErr) recaptureService.restartQueue()
      else recaptureService.finishRestore(jobsBefore)

      // A snapshot older than a Persona brings back a database without its row.
      // A job still rendering under it is stopped, and its end goes on the row
      // that `finishRestore` wrote back. The Persona's sign-in stays where it
      // is, because a later restore can bring the row back (#1628).
      await personaSessions.stopJobsOfMissingPersonas(
        userDataPath,
        recaptureService.withPersonaStopped
      )

      // Reported as a fixed message rather than the underlying one: the failures
      // here come from copyFileSync/rmSync and carry absolute paths, and
      // `handle()` passes anything that is not an IpcFailure straight through to
      // the renderer. The cause is in the log line above, where it is useful and
      // stays in the main process.
      if (restoreErr) throw new IpcFailure(RESTORE_FAILED_INTACT_MESSAGE, 'DB_RESTORE_FAILED')

      return { restored: true, savedCopy: copy.fileName }
    },
    // A restore saves a copy of the open database, so its confirmation promises one only when
    // this is true (#2430).
    'db:isOpen': () => isDatabaseOpen(),
    // The Quit in the dialog a restore that left the database unreadable shows.
    'db:quit': () => quit(),
    'db:exportTable': async (_, params) => {
      const content = dbAdmin.exportTableData(params.table, params.format)
      const ext = params.format === 'csv' ? 'csv' : 'json'
      const { canceled, filePath } = await dialog.showSaveDialog({
        defaultPath: `${params.table}.${ext}`,
        filters: [{ name: ext.toUpperCase(), extensions: [ext] }]
      })
      if (canceled || !filePath) return null
      writeFileSync(filePath, content, 'utf-8')
      return { path: filePath }
    }
  }
}
