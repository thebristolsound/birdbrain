import { create } from 'zustand'
import type { ArchiveExportResult } from '@shared/ipc'
import { useCasesMutations } from '@renderer/lib/api/cases'
import { notifyExportWritten } from '@renderer/components/export/exportNotice'

function messageOf(err: unknown): string {
  return err instanceof Error ? err.message : String(err)
}

type Progress = { step: string; percent: number }

/** Why an export failed, and whether it was to be encrypted. Never the passphrase itself. */
type Failure = { message: string; encrypted: boolean }

/** How a Case Archive export ended. A cancelled save dialog writes nothing and is no failure. */
export type ArchiveExportOutcome = 'written' | 'canceled' | 'failed'

interface CaseExports {
  pending: Record<string, Progress>
  failed: Record<string, Failure>
}

// A Case Archive export belongs to its Case, not to the dialog that started it or the menu that
// shows it. The dialog closes while an export runs, and the menu leaves the screen on the
// dashboard and in Settings and changes Case in place from the palette. So the running steps
// and the failures are kept here, outside any component and keyed by Case: coming back to the
// Case by any route finds its export still running, or its failure still to dismiss.
export const useCaseExports = create<CaseExports>(() => ({ pending: {}, failed: {} }))

function without<T>(map: Record<string, T>, key: string): Record<string, T> {
  const next = { ...map }
  delete next[key]
  return next
}

// One Case's Case Archive export: the start, its progress while it runs, and its failure until
// the Operator dismisses it or starts again.
export function useCaseExport(caseId: string) {
  const { exportArchive } = useCasesMutations()
  const progress = useCaseExports((s) => s.pending[caseId])
  const lastFailure = useCaseExports((s) => s.failed[caseId])

  // The passphrase encrypts the archive. It is not kept here with the Case, so only the dialog that
  // asked for it can try again with it. A failure keeps that there was one, so that a dialog opened
  // later asks for it again.
  async function startArchive(passphrase?: string): Promise<ArchiveExportOutcome> {
    const id = caseId
    useCaseExports.setState((s) => ({
      pending: { ...s.pending, [id]: { step: 'Preparing archive…', percent: 0 } },
      failed: without(s.failed, id)
    }))
    // The export listens for its Case's steps for as long as it runs, whether or not anything
    // that shows them is on screen, so coming back shows how far it has got. Steps of another
    // Case's export are not its to keep. An export of this same Case started elsewhere, as the
    // Members tab can, reports under the same Case, so its steps land here too.
    const stopListening = window.birdbrain.onArchiveProgress(({ caseId: from, step, percent }) => {
      if (from !== id) return
      useCaseExports.setState((s) =>
        id in s.pending ? { pending: { ...s.pending, [id]: { step, percent } } } : s
      )
    })
    let written: ArchiveExportResult | null = null
    let failure: Failure | null = null
    try {
      written = await exportArchive.mutateAsync({ caseId: id, passphrase })
    } catch (err) {
      failure = { message: messageOf(err), encrypted: passphrase !== undefined }
    }
    // The notice is app-wide and names its path, so it is raised even when the
    // operator has since switched cases: that is when it is most needed.
    if (written && !written.canceled && written.filePath) {
      notifyExportWritten('Case Archive saved', written.filePath, written.filePath)
    }
    stopListening()
    const failed = failure
    useCaseExports.setState((s) => ({
      pending: without(s.pending, id),
      failed: failed === null ? s.failed : { ...s.failed, [id]: failed }
    }))
    if (failed !== null) return 'failed'
    return written && !written.canceled && written.filePath ? 'written' : 'canceled'
  }

  return {
    startArchive,
    isExporting: progress !== undefined,
    progress,
    progressLabel: progress ? `${progress.step} — ${Math.round(progress.percent)}%` : null,
    archiveError: lastFailure?.message ?? '',
    failedEncrypted: lastFailure?.encrypted ?? false,
    dismissArchiveError: () =>
      useCaseExports.setState((s) => ({ failed: without(s.failed, caseId) }))
  }
}
