import { MAX_SCREENSHOT_SIZE } from '@shared/constants'
import type {
  StoredPdfFilesResult,
  StoredPdfRefusal,
  StoredPdfResult,
  StoredPdfVersionsResult
} from '@shared/ipc'
import { defaultCaptureStore, type CaptureStore } from '@main/services/captureStore'
import { getExhibit } from '@main/services/db/exhibitRepo'
import { getStagingFile } from '@main/services/db/stagingRepo'
import { storedFile } from '@main/services/exhibits'
import type { PdfFileRequest } from '@main/services/pdfReader/handler'
import type { PdfHistoryReader, PdfReader } from '@main/services/pdfReader/processClient'

// The largest PDF the Data screen reads (#1190), in bytes: the Image tab's limit. An upload may
// be twice this.
export const MAX_VIEWED_PDF_BYTES = MAX_SCREENSHOT_SIZE

// Reads the stored file of a document Exhibit or a pooled PDF, each time anew and never storing the
// answer: no file, row or Manifest Entry comes of it. The hash compared is the row's, so this is no
// verification; that is `verifyExhibit`'s to do.
async function readStored<Result>(
  caseId: string,
  id: string,
  read: (request: PdfFileRequest) => Promise<Result>,
  store: CaptureStore
): Promise<Result | StoredPdfRefusal> {
  const row = getExhibit(id) ?? getStagingFile(id)
  if (!row || row.caseId !== caseId) return { status: 'not-found' }
  const { path, contentHash } = row
  if (!path) return { status: 'missing', path: null }
  try {
    const absolutePath = await storedFile(path, store)
    return await read({ absolutePath, contentHash, maxFileBytes: MAX_VIEWED_PDF_BYTES })
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return { status: 'missing', path }
    throw err
  }
}

/** The text and metadata of a stored PDF, for the Data screen (#1190). */
export function readStoredPdf(
  caseId: string,
  id: string,
  reader: PdfReader,
  store: CaptureStore = defaultCaptureStore
): Promise<StoredPdfResult> {
  return readStored(caseId, id, reader.read, store)
}

/** The earlier versions a stored PDF holds, for the Data screen (#1191). */
export function readStoredPdfVersions(
  caseId: string,
  id: string,
  reader: PdfHistoryReader,
  store: CaptureStore = defaultCaptureStore
): Promise<StoredPdfVersionsResult> {
  return readStored(caseId, id, reader.readVersions, store)
}

/** The files packed in a stored PDF, for the Data screen (#1191). */
export function readStoredPdfFiles(
  caseId: string,
  id: string,
  reader: PdfHistoryReader,
  store: CaptureStore = defaultCaptureStore
): Promise<StoredPdfFilesResult> {
  return readStored(caseId, id, reader.readFiles, store)
}
