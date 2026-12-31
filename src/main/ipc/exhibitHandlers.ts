import * as caseRepo from '@main/services/db/caseRepo'
import {
  getCaseInventory,
  getManifestSnapshot,
  readStoredImage,
  verifyExhibit
} from '@main/services/exhibits'
import { copyableExhibit, saveExhibitCopy, suggestedCopyName } from '@main/services/exhibitCopy'
import {
  commitStagedFiles,
  discardStagedFiles,
  readPooledReport,
  uploadToStaging
} from '@main/services/staging'
import { recordExifDerivations } from '@main/services/exifReader/derivations'
import type { ExifReader } from '@main/services/exifReader/processClient'
import { readStoredExif } from '@main/services/exifReader/storedExif'
import { recordPdfDerivations } from '@main/services/pdfReader/derivations'
import type { PdfHistoryReader, PdfReader } from '@main/services/pdfReader/processClient'
import {
  readStoredPdf,
  readStoredPdfFiles,
  readStoredPdfVersions
} from '@main/services/pdfReader/storedPdf'
import { readExhibitReport } from '@main/services/toolReportReading'
import { recordCommittedReports, recordToolReports } from '@main/services/toolReportRecording'
import { readToolReport } from '../../packages/tool-report/index'
import { IpcFailure } from '@main/ipcWrap'
import { validateIds } from '@main/ipc/batchPayload'
import type { IpcHandlers } from '@main/ipc/handlers'
import type { OpenDialog, SaveDialog } from '@main/ipc/ports'

export interface ExhibitPorts {
  dialog: OpenDialog & SaveDialog
  // Permits reveal, and never open, for a copy this process has just written (#1194).
  rememberRevealOnly(filePath: string): void
  enqueueExhibitTimestamp?: (exhibitId: string) => void
  // Reads a PDF outside the main process (#1190).
  pdfReader?: PdfReader
  // Reads its earlier versions and packed files (#1191), apart from the reader of the text, whose
  // queue a commit waits in.
  pdfHistoryReader?: PdfHistoryReader
  // Reads an image's EXIF data outside the main process (#47).
  exifReader?: ExifReader
}

type ExhibitChannel =
  | 'exhibits:inventory'
  | 'exhibits:verify'
  | 'exhibits:readImage'
  | 'exhibits:saveCopy'
  | 'exhibits:readPdf'
  | 'exhibits:readPdfVersions'
  | 'exhibits:readPdfFiles'
  | 'exhibits:readExif'
  | 'exhibits:readToolReport'
  | 'exhibits:recordToolReport'
  | 'manifest:snapshot'
  | 'staging:upload'
  | 'staging:commit'
  | 'staging:discard'
  | 'staging:readToolReport'

export function exhibitHandlers({
  dialog,
  rememberRevealOnly,
  enqueueExhibitTimestamp,
  pdfReader,
  pdfHistoryReader,
  exifReader
}: ExhibitPorts): IpcHandlers<ExhibitChannel> {
  return {
    // Exhibits (ADR-0023). The inventory returns anchored and pooled rows in one
    // list; the snapshot is the only place chain state is computed, so the
    // renderer never derives a verdict of its own.
    'exhibits:inventory': (_, caseId) => getCaseInventory(caseId),
    'exhibits:verify': (_, caseId, exhibitId) => verifyExhibit(caseId, exhibitId),
    'exhibits:readImage': (_, caseId, id) => readStoredImage(caseId, id),
    // The renderer names a row and gets back the path the Operator picked; it never names a
    // source. A copy is no custody event, as a Capture download is none, so nothing is recorded.
    'exhibits:saveCopy': async (_, caseId, exhibitId) => {
      const exhibit = copyableExhibit(caseId, exhibitId)
      const { canceled, filePath } = await dialog.showSaveDialog({
        title: 'Save a copy',
        defaultPath: suggestedCopyName(exhibit)
      })
      if (canceled || !filePath) return null
      await saveExhibitCopy(exhibit, filePath)
      rememberRevealOnly(filePath)
      return filePath
    },
    'exhibits:readPdf': async (_, caseId, id) => {
      if (!pdfReader) throw new Error('No PDF reader is registered')
      return readStoredPdf(caseId, id, pdfReader)
    },
    'exhibits:readPdfVersions': async (_, caseId, id) => {
      if (!pdfHistoryReader) throw new Error('No PDF history reader is registered')
      return readStoredPdfVersions(caseId, id, pdfHistoryReader)
    },
    'exhibits:readPdfFiles': async (_, caseId, id) => {
      if (!pdfHistoryReader) throw new Error('No PDF history reader is registered')
      return readStoredPdfFiles(caseId, id, pdfHistoryReader)
    },
    'exhibits:readExif': async (_, caseId, id) => {
      if (!exifReader) throw new Error('No EXIF reader is registered')
      return readStoredExif(caseId, id, exifReader)
    },
    // Parsed here, as `staging:readToolReport` is, and with one argument for the same reason.
    'exhibits:readToolReport': async (_, caseId, exhibitId) => {
      if (typeof exhibitId !== 'string') throw new IpcFailure('Invalid id', 'INVALID_EXHIBIT_ID')
      return readExhibitReport(caseId, exhibitId)
    },
    // The Operator's own request to store and sign the list of a committed report. The renderer
    // names the Exhibit and nothing else: the records come from the file, read again here.
    'exhibits:recordToolReport': async (_, caseId, exhibitId) => {
      if (typeof exhibitId !== 'string') throw new IpcFailure('Invalid id', 'INVALID_EXHIBIT_ID')
      const recorded = (await recordToolReports(caseId, [exhibitId])).get(exhibitId)
      if (!recorded) throw new Error('The reading gave no answer')
      return recorded
    },
    'manifest:snapshot': (_, caseId) => getManifestSnapshot(caseId),

    // Staging Pool (ADR-0024, #1148). The file dialog lives here, as the archive
    // import's does; a cancel is an empty list, not an error.
    'staging:upload': async (_, caseId) => {
      if (!caseRepo.getCase(caseId)) throw new IpcFailure('Case not found', 'NOT_FOUND')
      const { canceled, filePaths } = await dialog.showOpenDialog({
        title: 'Add files to the Staging Pool',
        properties: ['openFile', 'multiSelections']
      })
      if (canceled || filePaths.length === 0) return []
      return uploadToStaging(caseId, filePaths)
    },
    'staging:commit': async (_, caseId, stagingIds) => {
      const { outcomes } = await commitStagedFiles(caseId, validateIds(stagingIds), {
        enqueueTimestamp: enqueueExhibitTimestamp
      })
      const withPdfs = await recordPdfDerivations(caseId, outcomes, pdfReader)
      const withImages = await recordExifDerivations(caseId, withPdfs, exifReader)
      return { outcomes: await recordCommittedReports(caseId, withImages) }
    },
    'staging:discard': (_, caseId, stagingIds) =>
      discardStagedFiles(caseId, validateIds(stagingIds)),
    // Parsed here, so the renderer gets records and never the file's bytes. One argument: only
    // the built-in adapters read a pooled file.
    'staging:readToolReport': async (_, caseId, stagingId) => {
      if (typeof stagingId !== 'string') throw new IpcFailure('Invalid id', 'INVALID_STAGING_ID')
      const pooled = await readPooledReport(caseId, stagingId)
      if (pooled.status !== 'read') return pooled
      return { status: 'report', report: readToolReport(pooled.bytes) }
    }
  }
}
