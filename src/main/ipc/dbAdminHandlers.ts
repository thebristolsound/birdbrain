import { writeFileSync } from 'fs'
import { join } from 'path'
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
  copy_failed: 'The chosen file could not be copied. See the log for details.',
  migration_failed:
    'The chosen file could not be upgraded to this version of Birdbrain. ' +
    'See the log for details.'
}

const COPY_NOT_SAVED_DETAIL: Record<
  Extract<BeforeRestoreCopy, { status: 'not_saved' }>['failure'],
  string
> = {
  'disk-full': ': the disk is full.',
  'no-permission': ': Birdbrain does not have permission.',
  unknown: '.'
}

const RESTORE_FAILED_INTACT_MESSAGE = 'The current database is unchanged and still open.'

function copyNotSaved(
  failure: Extract<BeforeRestoreCopy, { status: 'not_saved' }>['failure']
): IpcFailure {
  return new IpcFailure(
    'Birdbrain could not save a copy of the current database first' +
      `${COPY_NOT_SAVED_DETAIL[failure]} Nothing was changed.`,
    'DB_RESTORE_COPY_FAILED'
  )
}

function restoreUnreadable(savedCopy: string | null): IpcFailure {
  return new IpcFailure(
    savedCopy
      ? 'Quit Birdbrain. At the next start, the recovery window offers the copy saved ' +
          'before this restore.'
      : 'Quit Birdbrain. At the next start, the recovery window opens.',
    'DB_RESTORE_UNREADABLE'
  )
}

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
  recaptureService: Pick<RecaptureService, 'beginRestore' | 'finishRestore' | 'restartQueue'>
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
  | 'db:backup'
  | 'db:restore'
  | 'db:snapshots'
  | 'db:restoreSnapshot'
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
    'db:backup': async () => {
      const { canceled, filePath } = await dialog.showSaveDialog({
        defaultPath: 'birdbrain-backup.db',
        filters: [{ name: 'SQLite Database', extensions: ['db'] }]
      })
      if (canceled || !filePath) return null
      dbAdmin.backupDatabase(resolveDbPath(), filePath)
      return { path: filePath }
    },
    'db:restore': async () => {
      const { canceled, filePaths } = await dialog.showOpenDialog({
        filters: [{ name: 'SQLite Database', extensions: ['db'] }],
        properties: ['openFile']
      })
      if (canceled || filePaths.length === 0) return { restored: false }

      const userDataPath = getUserDataPath()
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
          recaptureService.finishRestore(jobsBefore)
          await personaSessions.clearOrphanedPartitions(userDataPath)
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
          if (outcome.databaseIntact) recaptureService.restartQueue()
          throw outcome.databaseIntact
            ? new IpcFailure(RESTORE_FAILED_INTACT_MESSAGE, 'DB_RESTORE_FAILED')
            : restoreUnreadable(outcome.savedCopy)
        case 'reopen_failed':
          throw new IpcFailure(
            'The database could not be re-opened after the restore. Restart Birdbrain.',
            'DB_REOPEN_FAILED'
          )
      }
    },
    'db:snapshots': () => dbSnapshots.listSnapshots(resolveDbPath()),
    'db:restoreSnapshot': async (_, params) => {
      const userDataPath = getUserDataPath()
      const dbPath = join(userDataPath, 'birdbrain.db')
      const { closeDatabase, emptyWalBeforeReplace, initDatabase } =
        await import('@main/services/db/core')

      if (!dbSnapshots.resolveSnapshot(dbPath, params.fileName)) {
        throw new IpcFailure(`Snapshot "${params.fileName}" was not found`, 'NOT_FOUND')
      }
      if (!emptyWalBeforeReplace()) throw new IpcFailure(DB_IN_USE_MESSAGE, 'DB_IN_USE')
      const copy = saveBeforeRestoreCopy(dbPath)
      if (copy.status === 'not_saved') throw copyNotSaved(copy.failure)

      const jobsBefore = recaptureService.beginRestore()
      closeDatabase()
      let restoreErr: unknown = null
      try {
        dbSnapshots.restoreSnapshotFile(dbPath, params.fileName)
      } catch (err) {
        restoreErr = err
        logger.error('db', 'db.snapshot_restore_failed', undefined, err)
      }

      if (restoreErr && !dbSnapshots.isIntactDatabase(dbPath)) {
        logger.error('db', 'db.snapshot_restore_left_no_database', undefined, restoreErr)
        throw restoreUnreadable(copy.fileName)
      }
      if (restoreErr) discardBeforeRestoreCopy(dbPath, copy.fileName)
      else pruneAfterRestore(dbPath, copy.fileName)

      try {
        await initDatabase(dbPath)
      } catch (err) {
        logger.error('db', 'db.reopen_failed', undefined, err)
        throw new IpcFailure(
          'The database could not be re-opened after the restore. Restart Birdbrain.',
          'DB_REOPEN_FAILED'
        )
      }

      if (restoreErr) recaptureService.restartQueue()
      else recaptureService.finishRestore(jobsBefore)

      await personaSessions.clearOrphanedPartitions(userDataPath)

      if (restoreErr) throw new IpcFailure(RESTORE_FAILED_INTACT_MESSAGE, 'DB_RESTORE_FAILED')

      return { restored: true, savedCopy: copy.fileName }
    },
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
