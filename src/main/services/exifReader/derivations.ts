import type { StoredExifResult } from '@shared/ipc'
import type { DerivationOutcome, DerivationRefusal, StagingCommitOutcome } from '@shared/types'
import { defaultCaptureStore, type CaptureStore } from '@main/services/captureStore'
import { getExhibit } from '@main/services/db/exhibitRepo'
import {
  recordDerivations,
  signedExhibits,
  type DerivedFrom,
  type DerivedOutput,
  type SignedExhibit
} from '@main/services/derivationRecorder'
import type { ExifReader } from '@main/services/exifReader/processClient'
import { MAX_EXIF_IMAGE_BYTES } from '@main/services/exifReader/storedExif'
import { storedFile } from '@main/services/exhibits'
import { logger } from '@main/services/logger'
import { ident } from '@main/services/logSafe'
import {
  EXIF_FIELDS,
  EXIF_READER_VERSION,
  type ExifReading
} from '../../../packages/image-exif/types'

// The camera, date and location a committed image states, as a signed Derived File (#47). It holds
// what the file says and nothing worked out from it, so the entry claims neither that it is true
// nor that it is all the file says. A reading with a gap is not signed.

const DERIVATION = 'exif'
const FORMAT_VERSION = 1

const LEAVES_OUT =
  'every other EXIF field, the same fields in any other table (such as one for a thumbnail) or ' +
  'EXIF block or TIFF page, text after a null byte, XMP, IPTC'

/**
 * The output to sign, why there is none, or null for an image that was read in full, in one way
 * only, and states no camera, date taken or location.
 */
type Made = DerivedOutput | DerivationRefusal | null

function exifOutput(exhibitId: string, reading: ExifReading): Made {
  const { make, model, taken, location, partial, fields, tiffPage } = reading
  if (partial) return 'incomplete'
  if (fields === 'unreadable') return 'incomplete'
  if (fields === 'ambiguous') return 'ambiguous'
  if ([make, model, taken, location].every((field) => field === null)) return null
  const stored = { format: 'birdbrain-exif', formatVersion: FORMAT_VERSION, fields }
  return {
    derivation: DERIVATION,
    fileName: `${exhibitId}_exif.json`,
    bytes: Buffer.from(`${JSON.stringify(stored, null, 2)}\n`, 'utf-8'),
    parameters: {
      exifReaderVersion: EXIF_READER_VERSION,
      formatVersion: FORMAT_VERSION,
      accuracy: 'not-checked',
      completeness: 'not-established',
      fieldsRead: EXIF_FIELDS.join(', '),
      leavesOut: LEAVES_OUT,
      encoding: 'UTF-8',
      ...(tiffPage === null ? {} : { tiffPage })
    }
  }
}

async function readSigned(
  file: SignedExhibit,
  reader: ExifReader,
  store: CaptureStore
): Promise<StoredExifResult> {
  try {
    return await reader.read({
      absolutePath: await storedFile(file.path, store),
      contentHash: file.contentHash,
      maxFileBytes: MAX_EXIF_IMAGE_BYTES
    })
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err
    return { status: 'missing', path: file.path }
  }
}

async function madeFrom(
  exhibitId: string,
  exhibit: SignedExhibit,
  reader: ExifReader,
  store: CaptureStore
): Promise<Made> {
  // The reader hashes the bytes it parses and compares them with the signed entry's hash.
  const result = await readSigned(exhibit, reader, store)
  if (result.status === 'read') return exifOutput(exhibitId, result)
  if (result.status === 'none') return null
  return result.status === 'not-found' ? 'missing' : result.status
}

function failed(exhibitId: string, err: unknown): DerivationRefusal {
  logger.error('exhibits', 'exhibits.derivation_failed', { exhibitId: ident(exhibitId) }, err)
  return 'failed'
}

async function recordImages(
  caseId: string,
  imageIds: string[],
  reader: ExifReader | undefined,
  store: CaptureStore
): Promise<Map<string, DerivationOutcome>> {
  const answers = new Map<string, DerivationOutcome>()
  const refuse = (id: string, reason: DerivationRefusal): unknown =>
    answers.set(id, { derivation: DERIVATION, status: 'not-recorded', reason })
  let signed: Map<string, SignedExhibit>
  try {
    if (!reader) throw new Error('No EXIF reader')
    signed = signedExhibits(caseId, imageIds, store)
  } catch (err) {
    for (const id of imageIds) refuse(id, failed(id, err))
    return answers
  }
  const read = await Promise.all(
    imageIds.map(async (exhibitId): Promise<DerivedFrom[]> => {
      const exhibit = signed.get(exhibitId)
      const made = exhibit
        ? await madeFrom(exhibitId, exhibit, reader, store).catch((err) => failed(exhibitId, err))
        : 'exhibit-unconfirmed'
      if (typeof made === 'string') refuse(exhibitId, made)
      if (!exhibit || !made || typeof made === 'string') return []
      return [{ exhibitId, contentHash: exhibit.contentHash, outputs: [made] }]
    })
  )
  // All in one call, because the recorder checks the whole chain once for each.
  const parents = read.flat()
  if (parents.length === 0) return answers
  const recorded = await recordDerivations(caseId, parents, store)
  for (const [i, [outcome]] of recorded.entries()) answers.set(parents[i].exhibitId, outcome)
  return answers
}

/**
 * Records what each image these outcomes committed states of the camera, date and place, and adds
 * to its outcome whether that was recorded. An image that was read in full, in one way only, and
 * states none of it keeps its outcome as it is. Never rejects, and never undoes a commit.
 */
export async function recordExifDerivations(
  caseId: string,
  outcomes: StagingCommitOutcome[],
  reader: ExifReader | undefined,
  store: CaptureStore = defaultCaptureStore
): Promise<StagingCommitOutcome[]> {
  const imageIds = outcomes.flatMap((outcome) =>
    outcome.status === 'committed' && getExhibit(outcome.exhibitId)?.kind === 'image'
      ? [outcome.exhibitId]
      : []
  )
  if (imageIds.length === 0) return outcomes
  const answers = await recordImages(caseId, imageIds, reader, store)
  return outcomes.map((outcome) => {
    const answer = outcome.status === 'committed' && answers.get(outcome.exhibitId)
    return answer ? { ...outcome, derivations: [answer] } : outcome
  })
}
