import { useState, type ReactNode } from 'react'
import { useQuery } from '@tanstack/react-query'
import { useTimeTick } from '@renderer/hooks/useTimeTick'
import { ConfirmDialog } from '@renderer/components/settings/db/ConfirmDialog'
import {
  DatabaseCopiesCard,
  errorCode,
  restoreDone,
  RestoreResult,
  restoreFailure,
  RestoreUnreadableDialog,
  UNREADABLE_CODE,
  type RestoreNotice
} from '@renderer/components/settings/db/DatabaseCopies'
import type { NoteDriftReport, OrphanReport } from '@shared/ipc'
import { Button, failedRead } from '@renderer/components/ui'
import {
  dbIsOpenQueryOptions,
  dbSnapshotsQueryOptions,
  useDbAdminMutations
} from '@renderer/lib/api/db'
import { birdbrain } from '@renderer/lib/birdbrain'
import { copyDate } from '@renderer/lib/databaseCopies'

const EXPORT_TABLES = [
  'cases',
  'captures',
  'tags',
  'exhibit_tags',
  'selectors',
  'selector_matches',
  'capture_favorites',
  'notes'
] as const

function formatBytes(bytes: number): string {
  if (bytes === 0) return '0 B'
  const units = ['B', 'KB', 'MB', 'GB']
  const i = Math.floor(Math.log(bytes) / Math.log(1024))
  return `${(bytes / Math.pow(1024, i)).toFixed(1)} ${units[i]}`
}

interface UtilityResult {
  message: string
  type: 'success' | 'error'
}

// The card that started a restore shows its result.
type RestoreCard = 'restore' | 'snapshots'

// Restore from File confirms before the file picker opens.
const CONFIRM_LABELS: Record<string, string> = {
  restore: 'Choose file...',
  'restore-snapshot': 'Restore',
  purge: 'Purge',
  'orphans-clean': 'Clean',
  'notes-repair': 'Repair'
}

// How a restore's confirmation starts: a restore copies the open database first, and with none
// open there is nothing it can copy (#2430).
function copyNote(databaseOpen: boolean | undefined): string {
  if (databaseOpen === undefined) {
    return (
      'Birdbrain cannot tell whether a database is open, so it may save no copy of the current ' +
      'file and you may not be able to undo this.'
    )
  }
  return databaseOpen
    ? 'Birdbrain saves a copy of the current database first, so you can undo this.'
    : 'Birdbrain has no database open, so it saves no copy of the current file and you cannot ' +
        'undo this.'
}

function plural(n: number, noun: string): string {
  return `${n} ${noun}${n === 1 ? '' : 's'}`
}

// Null when nothing differs, which is the only state "No Notes need repair." may describe.
function driftFound({ drifted, unrepairable, inSharedCases }: NoteDriftReport): string | null {
  const parts: string[] = []
  if (drifted.length > 0) parts.push(`Found ${plural(drifted.length, 'Note')} to repair.`)
  if (unrepairable.length > 0) {
    const ids = unrepairable.map(({ id }) => id || 'a row with no id').join(', ')
    parts.push(`${plural(unrepairable.length, 'Note')} cannot be repaired: ${ids}.`)
  }
  if (inSharedCases === 1) parts.push('1 Note in a Shared Case differs and is left as it is.')
  if (inSharedCases > 1) {
    parts.push(`${inSharedCases} Notes in Shared Cases differ and are left as they are.`)
  }
  return parts.length > 0 ? parts.join(' ') : null
}

function skippedCases(n: number): string {
  if (n === 0) return ''
  return n === 1
    ? ' 1 Case was left unchanged, because it holds a Note that cannot be repaired.'
    : ` ${n} Cases were left unchanged, because each holds a Note that cannot be repaired.`
}

function UtilCard({
  title,
  description,
  result,
  notice,
  showResult,
  children
}: {
  title: string
  description?: string
  result?: UtilityResult
  // Shown in place of the plain result line, unless `showResult` keeps that line below it.
  notice?: ReactNode
  showResult?: boolean
  children: ReactNode
}) {
  return (
    <div className="rounded-lg border border-border p-4">
      <div className={`${description ? 'mb-1' : 'mb-3'} text-sm font-semibold text-text-primary`}>
        {title}
      </div>
      {description && <p className="mb-3 text-xs text-text-muted">{description}</p>}
      <div className="flex items-center gap-3">{children}</div>
      {notice && <div className="mt-3">{notice}</div>}
      {(!notice || showResult) && result && (
        <div
          className={`mt-2 text-xs ${
            result.type === 'success' ? 'text-success-fg' : 'text-danger-fg'
          }`}
        >
          {result.message}
        </div>
      )}
    </div>
  )
}

export function DbUtilities() {
  // A ticking clock keeps the copies' ages current while the panel stays open.
  const now = useTimeTick(60_000)
  const {
    vacuum,
    rebuildFts,
    purgeArchived,
    findOrphans,
    cleanOrphans,
    findDriftedNotes,
    repairDriftedNotes,
    backup,
    restore,
    restoreSnapshot,
    exportTable: exportTableMutation
  } = useDbAdminMutations()
  const snapshotsRead = useQuery(dbSnapshotsQueryOptions)
  const snapshots = snapshotsRead.data
  const openRead = useQuery(dbIsOpenQueryOptions)
  // Undefined until main answers. React Query keeps the last answer through a refetch, and after
  // one that fails, and a restore may have made that answer wrong.
  const databaseOpen = openRead.isSuccess && !openRead.isFetching ? openRead.data : undefined
  const [loading, setLoading] = useState<string | null>(null)
  const [results, setResults] = useState<Record<string, UtilityResult>>({})
  // One at a time: a later restore can prune the copy an earlier result would undo to.
  const [restoreNotice, setRestoreNotice] = useState<{
    card: RestoreCard
    notice: RestoreNotice
    // Restore from File's picker was cancelled after this result.
    cancelled?: boolean
  } | null>(null)
  const [unreadable, setUnreadable] = useState<string | null>(null)
  const [confirm, setConfirm] = useState<{
    open: boolean
    key: string
    title: string
    message: string
    // Starts the message with `copyNote`, read as the dialog renders so a late answer reaches it.
    restores?: boolean
    action: () => Promise<void>
  }>({ open: false, key: '', title: '', message: '', action: async () => {} })

  // Orphan state
  const [orphanReport, setOrphanReport] = useState<OrphanReport | null>(null)

  // What the last check of the Notes found
  const [noteReport, setNoteReport] = useState<NoteDriftReport | null>(null)

  // Export state
  const [exportTable, setExportTable] = useState('cases')
  const [exportFormat, setExportFormat] = useState<'csv' | 'json'>('csv')

  function setResult(key: string, result: UtilityResult) {
    setResults((prev) => ({ ...prev, [key]: result }))
  }

  async function handleVacuum() {
    setLoading('vacuum')
    try {
      const result = await vacuum.mutateAsync()
      setResult('vacuum', {
        message: `Vacuum complete. Freed ${formatBytes(result.freedBytes)}.`,
        type: 'success'
      })
    } catch (err) {
      setResult('vacuum', {
        message: err instanceof Error ? err.message : 'Vacuum failed',
        type: 'error'
      })
    } finally {
      setLoading(null)
    }
  }

  async function handleRebuildFts() {
    setLoading('fts')
    try {
      const result = await rebuildFts.mutateAsync()
      setResult('fts', {
        message:
          `Rebuilt FTS indexes. ${result.rowsIndexed} rows indexed, ` +
          `${result.textsHealed} text(s) healed from disk. ` +
          `Link and header search: ${result.fieldExhibitsIndexed} capture(s) indexed, ` +
          `${result.fieldExhibitsNoSource} whose stored page was not found, ` +
          `${result.fieldExhibitsFailed} failed.`,
        type: 'success'
      })
    } catch (err) {
      setResult('fts', {
        message: err instanceof Error ? err.message : 'FTS rebuild failed',
        type: 'error'
      })
    } finally {
      setLoading(null)
    }
  }

  async function handlePurge() {
    setLoading('purge')
    try {
      const result = await purgeArchived.mutateAsync()
      setResult('purge', {
        message: `Purged ${result.casesDeleted} case(s) and ${result.capturesDeleted} capture(s).`,
        type: 'success'
      })
    } catch (err) {
      setResult('purge', {
        message: err instanceof Error ? err.message : 'Purge failed',
        type: 'error'
      })
    } finally {
      setLoading(null)
    }
  }

  async function handleScanOrphans() {
    setLoading('orphans')
    try {
      const report = await findOrphans.mutateAsync()
      setOrphanReport(report)
      const total = report.dbOrphans.length + report.fileOrphans.length
      const unsettled = report.unsettledCases.length
      const found =
        total === 0
          ? 'No orphans found.'
          : `Found ${report.dbOrphans.length} DB orphan(s) and ${report.fileOrphans.length} file orphan(s).`
      setResult('orphans', {
        message:
          unsettled === 0
            ? found
            : `${found} ${plural(unsettled, 'Case')} ${unsettled === 1 ? 'holds' : 'hold'} files that no record names, and the Manifest does not settle whether a signed entry named them. Those files are not listed.`,
        type: total === 0 && unsettled === 0 ? 'success' : 'error'
      })
    } catch (err) {
      setResult('orphans', {
        message: err instanceof Error ? err.message : 'Scan failed',
        type: 'error'
      })
    } finally {
      setLoading(null)
    }
  }

  async function handleCleanOrphans() {
    if (!orphanReport) return
    setLoading('orphans-clean')
    try {
      const result = await cleanOrphans.mutateAsync(orphanReport)
      setOrphanReport(null)
      setResult('orphans', {
        message: `Cleaned ${result.dbRecordsRemoved} DB record(s) and ${result.filesRemoved} file(s).`,
        type: 'success'
      })
    } catch (err) {
      setResult('orphans', {
        message: err instanceof Error ? err.message : 'Clean failed',
        type: 'error'
      })
    } finally {
      setLoading(null)
    }
  }

  async function handleCheckNotes() {
    setLoading('notes')
    try {
      const report = await findDriftedNotes.mutateAsync()
      setNoteReport(report)
      const found = driftFound(report)
      setResult('notes', {
        message: found ?? 'No Notes need repair.',
        type: found ? 'error' : 'success'
      })
    } catch (err) {
      setNoteReport(null)
      setResult('notes', {
        message: err instanceof Error ? err.message : 'Check failed',
        type: 'error'
      })
    } finally {
      setLoading(null)
    }
  }

  async function handleRepairNotes() {
    setLoading('notes-repair')
    try {
      const result = await repairDriftedNotes.mutateAsync()
      setNoteReport(null)
      setResult('notes', {
        message:
          `Repaired ${plural(result.notesRepaired, 'Note')}.` + skippedCases(result.casesSkipped),
        type: result.casesSkipped === 0 ? 'success' : 'error'
      })
    } catch (err) {
      setResult('notes', {
        message: err instanceof Error ? err.message : 'Repair failed',
        type: 'error'
      })
    } finally {
      setLoading(null)
    }
  }

  async function handleBackup() {
    setLoading('backup')
    try {
      const result = await backup.mutateAsync()
      if (result) {
        setResult('backup', {
          message: `Backup saved to ${result.path}`,
          type: 'success'
        })
      } else {
        setResult('backup', { message: 'Backup cancelled.', type: 'success' })
      }
    } catch (err) {
      setResult('backup', {
        message: err instanceof Error ? err.message : 'Backup failed',
        type: 'error'
      })
    } finally {
      setLoading(null)
    }
  }

  function restoreFailed(card: RestoreCard, err: unknown) {
    // The app has no database open after this one, so it is a dialog only Quit closes.
    if (errorCode(err) === UNREADABLE_CODE) {
      setUnreadable(err instanceof Error ? err.message : '')
      return
    }
    setRestoreNotice({ card, notice: restoreFailure(err) })
  }

  // The earlier result stays until main answers: the file picker opens inside the call, and
  // cancelling it restores nothing, so that result keeps its Undo restore.
  async function handleRestore() {
    setLoading('restore')
    try {
      const result = await restore.mutateAsync()
      if (result.restored) {
        setRestoreNotice({
          card: 'restore',
          notice: restoreDone(result, 'Restored the database from the file')
        })
      } else {
        setResult('restore', { message: 'Restore cancelled.', type: 'success' })
        setRestoreNotice((prev) => prev && { ...prev, cancelled: true })
      }
    } catch (err) {
      setRestoreNotice(null)
      restoreFailed('restore', err)
    } finally {
      setLoading(null)
    }
  }

  // A row's Restore and a result's Undo restore both come here. `loadingKey` names the control
  // that started it, so only that one says it is restoring.
  async function handleRestoreCopy(fileName: string, card: RestoreCard, loadingKey: string) {
    setLoading(loadingKey)
    setRestoreNotice(null)
    const createdAt = snapshots?.find((snapshot) => snapshot.fileName === fileName)?.createdAt
    try {
      const result = await restoreSnapshot.mutateAsync(fileName)
      setRestoreNotice({
        card,
        notice: restoreDone(
          result,
          createdAt ? `Restored the copy from ${copyDate(createdAt, 'date')}` : 'Restored the copy'
        )
      })
    } catch (err) {
      restoreFailed(card, err)
    } finally {
      setLoading(null)
    }
  }

  function restoreResultFor(card: RestoreCard): ReactNode {
    if (restoreNotice?.card !== card) return null
    return (
      <RestoreResult
        notice={restoreNotice.notice}
        undoing={loading === `undo:${card}`}
        disabled={loading !== null}
        onUndo={(fileName) => void handleRestoreCopy(fileName, card, `undo:${card}`)}
      />
    )
  }

  async function handleExport() {
    setLoading('export')
    try {
      const result = await exportTableMutation.mutateAsync({
        table: exportTable,
        format: exportFormat
      })
      if (result) {
        setResult('export', {
          message: `Exported to ${result.path}`,
          type: 'success'
        })
      } else {
        setResult('export', { message: 'Export cancelled.', type: 'success' })
      }
    } catch (err) {
      setResult('export', {
        message: err instanceof Error ? err.message : 'Export failed',
        type: 'error'
      })
    } finally {
      setLoading(null)
    }
  }

  return (
    <div className="space-y-3">
      <UtilCard title="Vacuum" description="Reclaim unused space." result={results.vacuum}>
        <Button variant="outline" size="sm" onClick={handleVacuum} disabled={loading !== null}>
          {loading === 'vacuum' ? 'Running...' : 'Run Vacuum'}
        </Button>
      </UtilCard>

      <UtilCard
        title="Rebuild FTS Indexes"
        description="Rebuilds search for Captures and Notes."
        result={results.fts}
      >
        <Button variant="outline" size="sm" onClick={handleRebuildFts} disabled={loading !== null}>
          {loading === 'fts' ? 'Rebuilding...' : 'Rebuild'}
        </Button>
      </UtilCard>

      <UtilCard title="Purge Archived Cases" result={results.purge}>
        <button
          onClick={() =>
            setConfirm({
              open: true,
              key: 'purge',
              title: 'Purge Archived Cases',
              message:
                'Deletes every archived Case from the database with all its records: Captures, Exhibits, Selectors, Notes, pooled files and the rest. Tags and the files on disk stay. This cannot be undone.',
              action: handlePurge
            })
          }
          disabled={loading !== null}
          className="rounded-lg border border-danger-line px-3 py-1.5 text-xs text-danger-fg hover:bg-danger-surface disabled:opacity-50"
        >
          Purge
        </button>
      </UtilCard>

      <UtilCard title="Find & Clean Orphans" result={results.orphans}>
        <Button
          variant="outline"
          size="sm"
          title="Finds Captures whose files are missing, and files no record names."
          onClick={handleScanOrphans}
          disabled={loading !== null}
        >
          {loading === 'orphans' ? 'Scanning...' : 'Scan'}
        </Button>
        {orphanReport &&
          (orphanReport.dbOrphans.length > 0 || orphanReport.fileOrphans.length > 0) && (
            <button
              onClick={() =>
                setConfirm({
                  open: true,
                  key: 'orphans-clean',
                  title: 'Clean Orphans',
                  message: `Removes ${plural(orphanReport.dbOrphans.length, 'Capture record')} and ${plural(orphanReport.fileOrphans.length, 'file')}, and writes no deletion entry to the Manifest. This cannot be undone.`,
                  action: handleCleanOrphans
                })
              }
              disabled={loading !== null}
              className="rounded-lg border border-danger-line px-3 py-1.5 text-xs text-danger-fg hover:bg-danger-surface disabled:opacity-50"
            >
              {loading === 'orphans-clean' ? 'Cleaning...' : 'Clean'}
            </button>
          )}
      </UtilCard>

      <UtilCard
        title="Repair Notes"
        description="Finds Notes whose stored plain text or Mentions no longer match the Note."
        result={results.notes}
      >
        <Button variant="outline" size="sm" onClick={handleCheckNotes} disabled={loading !== null}>
          {loading === 'notes' ? 'Checking...' : 'Check Notes'}
        </Button>
        {noteReport && noteReport.drifted.length > 0 && (
          <button
            onClick={() =>
              setConfirm({
                open: true,
                key: 'notes-repair',
                title: 'Repair Notes',
                message:
                  `Rewrites the stored plain text and Mentions of ${plural(noteReport.drifted.length, 'Note')} ` +
                  `from the ${noteReport.drifted.length === 1 ? 'Note itself' : 'Notes themselves'}. ` +
                  'Words that are only in the stored plain text are lost. This cannot be undone.',
                action: handleRepairNotes
              })
            }
            disabled={loading !== null}
            className="rounded-lg border border-danger-line px-3 py-1.5 text-xs text-danger-fg hover:bg-danger-surface disabled:opacity-50"
          >
            {loading === 'notes-repair' ? 'Repairing...' : 'Repair'}
          </button>
        )}
      </UtilCard>

      <UtilCard
        title="Backup Database"
        description="Copies the database file alone, without capture files or Manifests."
        result={results.backup}
      >
        <Button variant="outline" size="sm" onClick={handleBackup} disabled={loading !== null}>
          {loading === 'backup' ? 'Saving...' : 'Create Backup'}
        </Button>
      </UtilCard>

      <UtilCard
        title="Restore Database"
        description="Replace the current database with a backup file. Restart Birdbrain after restoring a copy from an older version."
        result={results.restore}
        notice={restoreResultFor('restore')}
        showResult={restoreNotice?.cancelled}
      >
        <button
          onClick={() =>
            setConfirm({
              open: true,
              key: 'restore',
              title: 'Restore the database from a file?',
              message:
                'Anything not in the file will not be in the app. Capture files on disk are not ' +
                'changed.',
              restores: true,
              action: handleRestore
            })
          }
          disabled={loading !== null}
          className="rounded-lg border border-danger-line px-3 py-1.5 text-xs text-danger-fg hover:bg-danger-surface disabled:opacity-50"
        >
          Restore from File
        </button>
      </UtilCard>

      <DatabaseCopiesCard
        snapshots={snapshots}
        failure={failedRead(['database copies', snapshotsRead])}
        now={now}
        restoring={loading?.startsWith('copy:') ? loading.slice('copy:'.length) : null}
        disabled={loading !== null}
        onRestore={({ fileName, createdAt }) =>
          setConfirm({
            open: true,
            key: 'restore-snapshot',
            title: `Restore the copy from ${copyDate(createdAt, 'date')}?`,
            message:
              `Anything added after ${copyDate(createdAt, 'time')} will not be in the app. ` +
              'Capture files on disk are not changed.',
            restores: true,
            action: () => handleRestoreCopy(fileName, 'snapshots', `copy:${fileName}`)
          })
        }
      >
        {restoreResultFor('snapshots')}
      </DatabaseCopiesCard>

      <UtilCard title="Export Table" result={results.export}>
        <select
          aria-label="Table to export"
          value={exportTable}
          onChange={(e) => setExportTable(e.target.value)}
          className="rounded-lg border border-input bg-surface px-2 py-1.5 text-xs text-text-primary outline-none"
        >
          {EXPORT_TABLES.map((t) => (
            <option key={t} value={t}>
              {t}
            </option>
          ))}
        </select>
        <select
          aria-label="Export format"
          value={exportFormat}
          onChange={(e) => setExportFormat(e.target.value as 'csv' | 'json')}
          className="rounded-lg border border-input bg-surface px-2 py-1.5 text-xs text-text-primary outline-none"
        >
          <option value="csv">CSV</option>
          <option value="json">JSON</option>
        </select>
        <Button variant="outline" size="sm" onClick={handleExport} disabled={loading !== null}>
          {loading === 'export' ? 'Exporting...' : 'Export'}
        </Button>
      </UtilCard>

      <ConfirmDialog
        open={confirm.open}
        title={confirm.title}
        message={
          confirm.restores ? `${copyNote(databaseOpen)} ${confirm.message}` : confirm.message
        }
        confirmLabel={CONFIRM_LABELS[confirm.key] ?? 'Delete'}
        confirmVariant={confirm.key.startsWith('restore') ? 'default' : 'destructive'}
        onConfirm={async () => {
          setConfirm((c) => ({ ...c, open: false }))
          await confirm.action()
        }}
        onCancel={() => setConfirm((c) => ({ ...c, open: false }))}
      />

      <RestoreUnreadableDialog message={unreadable} onQuit={() => void birdbrain.db.quit()} />
    </div>
  )
}
