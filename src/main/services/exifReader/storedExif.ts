import { MAX_SCREENSHOT_SIZE } from '@shared/constants'
import type { StoredExifResult } from '@shared/ipc'
import { defaultCaptureStore, type CaptureStore } from '@main/services/captureStore'
import { getExhibit } from '@main/services/db/exhibitRepo'
import { getStagingFile } from '@main/services/db/stagingRepo'
import { storedFile } from '@main/services/exhibits'
import type { ExifReader } from '@main/services/exifReader/processClient'

// The largest image whose EXIF data the Data screen reads (#47), in bytes: the Image tab's limit.
// An upload may be twice this.
export const MAX_EXIF_IMAGE_BYTES = MAX_SCREENSHOT_SIZE

// The camera, date and location in an image Exhibit or a pooled image, for the Data screen (#47).
// Read from the stored file each time, and no file, row or Manifest Entry comes of it: a commit
// stores and signs a reading of its own (derivations.ts). The hash compared is the row's, so this
// is no verification; that is `verifyExhibit`'s to do.
export async function readStoredExif(
  caseId: string,
  id: string,
  reader: ExifReader,
  store: CaptureStore = defaultCaptureStore
): Promise<StoredExifResult> {
  const row = getExhibit(id) ?? getStagingFile(id)
  if (!row || row.caseId !== caseId) return { status: 'not-found' }
  const { path, contentHash } = row
  if (!path) return { status: 'missing', path: null }
  try {
    const absolutePath = await storedFile(path, store)
    return await reader.read({ absolutePath, contentHash, maxFileBytes: MAX_EXIF_IMAGE_BYTES })
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return { status: 'missing', path }
    throw err
  }
}
