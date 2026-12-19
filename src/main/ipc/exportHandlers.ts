import {
  findUndrawnAnnotations,
  generateReport,
  getExportPreflight,
  UndrawnAnnotations
} from '@main/services/export'
import type { CaptureLifecycle } from '@main/services/captureLifecycle'
import type { IpcHandlers } from '@main/ipc/handlers'
import type { SaveDialog } from '@main/ipc/ports'

export interface ExportPorts {
  dialog: SaveDialog
  captureLifecycle: CaptureLifecycle
  // Permits reveal and open for a file the export has just written.
  remember(filePath: string): void
}

export function exportHandlers({
  dialog,
  captureLifecycle,
  remember
}: ExportPorts): IpcHandlers<'export:preflight' | 'export:generate'> {
  return {
    'export:preflight': (_, caseId, captureIds) => getExportPreflight(caseId, captureIds),

    'export:generate': async (caller, caseId, options) => {
      // Asked before the save dialog, so the Operator does not choose a file for an export that
      // stops (#2550).
      const undrawn = findUndrawnAnnotations(caseId, options)
      if (undrawn.length > 0) return { canceled: false, undrawn }
      const isZip = options.format === 'zip'
      // The save dialog is the last text the operator reads before the file
      // lands on disk, so it names the class (#399).
      const isWorkingCopy = options.exportClass === 'working-copy'
      const { canceled, filePath } = await dialog.showSaveDialog({
        defaultPath:
          options.outputPath ||
          (isZip ? (isWorkingCopy ? 'working-copy.zip' : 'evidence.zip') : 'report.html'),
        filters: isZip
          ? [
              {
                name: isWorkingCopy ? 'Working Copy (non-evidentiary)' : 'Evidence Package',
                extensions: ['zip']
              }
            ]
          : [{ name: 'HTML', extensions: ['html'] }]
      })
      if (canceled || !filePath) return { canceled: true }
      try {
        await generateReport(
          caseId,
          { ...options, outputPath: filePath },
          captureLifecycle,
          (step, percent) => caller.send('event:exportProgress', { caseId, step, percent })
        )
      } catch (err) {
        if (err instanceof UndrawnAnnotations) return { canceled: false, undrawn: err.captures }
        throw err
      }
      // Permit reveal/open for this freshly-written export only.
      remember(filePath)
      return { canceled: false, filePath }
    }
  }
}
