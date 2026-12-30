import { MAX_SCREENSHOT_SIZE } from '@shared/constants'
import type { StoredPdfResult } from '@shared/ipc'
import { defaultCaptureStore, type CaptureStore } from '@main/services/captureStore'
import { getExhibit } from '@main/services/db/exhibitRepo'
import { getStagingFile } from '@main/services/db/stagingRepo'
import { storedFile } from '@main/services/exhibits'
import type { PdfReader } from '@main/services/pdfReader/processClient'

// The largest PDF the Data screen reads (#1190), in bytes: the Image tab's limit. An upload may
// be twice this.
export const MAX_VIEWED_PDF_BYTES = MAX_SCREENSHOT_SIZE

// The text and metadata of a document Exhibit or a pooled PDF, for the Data screen (#1190). Read
// from the stored file each time and never stored: no file, row or Manifest Entry comes of it.
// The hash compared is the row's, so this is no verification; that is `verifyExhibit`'s to do.
export async function readStoredPdf(
  caseId: string,
  id: string,
  reader: PdfReader,
  store: CaptureStore = defaultCaptureStore
): Promise<StoredPdfResult> {
  const row = getExhibit(id) ?? getStagingFile(id)
  if (!row || row.caseId !== caseId) return { status: 'not-found' }
  const { path, contentHash } = row
  if (!path) return { status: 'missing', path: null }
  try {
    const absolutePath = await storedFile(path, store)
    return await reader.read({ absolutePath, contentHash, maxFileBytes: MAX_VIEWED_PDF_BYTES })
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return { status: 'missing', path }
    throw err
  }
}
