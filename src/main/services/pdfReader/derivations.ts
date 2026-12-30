import type { StoredPdfResult } from '@shared/ipc'
import type { DerivationOutcome, DerivationRefusal, StagingCommitOutcome } from '@shared/types'
import type { DerivationParameters } from '@shared/schemas'
import { defaultCaptureStore, type CaptureStore } from '@main/services/captureStore'
import { getExhibit } from '@main/services/db/exhibitRepo'
import {
  recordDerivations,
  signedExhibits,
  type DerivedOutput,
  type SignedExhibit
} from '@main/services/derivationRecorder'
import { storedFile } from '@main/services/exhibits'
import { logger } from '@main/services/logger'
import { ident } from '@main/services/logSafe'
import type { PdfReader } from '@main/services/pdfReader/processClient'
import { MAX_VIEWED_PDF_BYTES } from '@main/services/pdfReader/storedPdf'
import { UNPDF_VERSION, type PdfReading } from '../../../packages/pdf-document/types'

// The text and metadata of a committed PDF as signed Derived Files (#1190). A reading that the
// reader reports a gap in is not signed. The reader can also lose text without a report of it, so
// each signed entry says that completeness is not established. What the text never holds, whatever
// the file, is no gap in a reading, and the entry for the text names it.

const PAGE_SEPARATOR = '\f'

// Text the stored file could not give back: the separator where it separates no pages, and half of
// a surrogate pair, which UTF-8 cannot hold.
const UNSTORABLE = /[\f\p{Surrogate}]/u

/** What one derivation made of a reading: the output to sign, or why there is none. */
type Made = DerivedOutput | DerivationRefusal

type Output = (exhibitId: string, reading: PdfReading) => Made

const readerParameters: DerivationParameters = {
  unpdfVersion: UNPDF_VERSION,
  completeness: 'not-established'
}

// What `readPdf` leaves out of every page's text, in the words the signed entry carries.
const TEXT_LEAVES_OUT =
  'form values, annotations, text in images, text outside the visible area of a page'

function textOutput(exhibitId: string, reading: PdfReading): Made {
  const { pageCount, lastPageCut, missingCharacterMaps, repaired, incompletePages } = reading
  const pages = reading.pages.filter((page) => page !== null)
  if (
    pages.length !== pageCount ||
    lastPageCut ||
    repaired ||
    missingCharacterMaps.length > 0 ||
    incompletePages.length > 0
  ) {
    return 'incomplete'
  }
  if (pages.every((page) => page.trim() === '')) return 'no-text'
  if (pages.some((page) => UNSTORABLE.test(page))) return 'unstorable'
  return {
    derivation: 'text',
    fileName: `${exhibitId}_text.txt`,
    bytes: Buffer.from(pages.join(PAGE_SEPARATOR), 'utf-8'),
    parameters: {
      ...readerParameters,
      leavesOut: TEXT_LEAVES_OUT,
      encoding: 'UTF-8',
      pageSeparator: 'U+000C',
      pageCount
    }
  }
}

function metadataOutput(exhibitId: string, { metadata, repaired }: PdfReading): Made {
  if (!metadata || repaired || metadata.cut || metadata.fieldsLeftOut || metadata.damaged) {
    return 'incomplete'
  }
  const { info, language, xmp } = metadata
  const stored = {
    format: 'birdbrain-pdf-metadata',
    formatVersion: 1,
    info: info.map(({ name, value, custom }) => ({ name, value, custom })),
    language,
    // Named for what it is: the reader's repaired copy of the packet, not the file's own bytes.
    repairedXmp: xmp
  }
  return {
    derivation: 'pdf-metadata',
    fileName: `${exhibitId}_metadata.json`,
    // `JSON.stringify` writes a character that UTF-8 cannot hold as an escape, so none is lost.
    bytes: Buffer.from(`${JSON.stringify(stored, null, 2)}\n`, 'utf-8'),
    parameters: { ...readerParameters, encoding: 'UTF-8' }
  }
}

const OUTPUTS: Record<string, Output> = { text: textOutput, 'pdf-metadata': metadataOutput }

const refuseAll = (reason: DerivationRefusal): DerivationOutcome[] =>
  Object.keys(OUTPUTS).map((derivation) => ({ derivation, status: 'not-recorded', reason }))

function failed(exhibitId: string, err: unknown): DerivationOutcome[] {
  logger.error('exhibits', 'exhibits.derivation_failed', { exhibitId: ident(exhibitId) }, err)
  return refuseAll('failed')
}

async function readSigned(
  file: SignedExhibit,
  reader: PdfReader,
  store: CaptureStore
): Promise<StoredPdfResult> {
  try {
    return await reader.read({
      absolutePath: await storedFile(file.path, store),
      contentHash: file.contentHash,
      maxFileBytes: MAX_VIEWED_PDF_BYTES
    })
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err
    return { status: 'missing', path: file.path }
  }
}

async function recordPdf(
  caseId: string,
  exhibitId: string,
  exhibit: SignedExhibit | undefined,
  reader: PdfReader | undefined,
  store: CaptureStore
): Promise<DerivationOutcome[]> {
  try {
    if (!reader) throw new Error('No PDF reader')
    if (!exhibit) return refuseAll('exhibit-unconfirmed')
    // The reader hashes the bytes it parses and compares them with the signed entry's hash. It
    // runs outside the Case's manifest slot, as it can take a minute.
    const reading = await readSigned(exhibit, reader, store)
    if (reading.status === 'not-found') return refuseAll('missing')
    if (reading.status !== 'read') return refuseAll(reading.status)
    const made = Object.entries(OUTPUTS).map(([derivation, output]) => ({
      derivation,
      output: output(exhibitId, reading)
    }))
    const outputs = made.flatMap(({ output }) => (typeof output === 'string' ? [] : [output]))
    const { contentHash } = exhibit
    const [recorded] = await recordDerivations(caseId, [{ exhibitId, contentHash, outputs }], store)
    return made.flatMap(({ derivation, output }) =>
      typeof output === 'string'
        ? [{ derivation, status: 'not-recorded' as const, reason: output }]
        : recorded.filter((outcome) => outcome.derivation === derivation)
    )
  } catch (err) {
    return failed(exhibitId, err)
  }
}

/**
 * Records the text and metadata of each PDF these outcomes committed, and adds to its outcome what
 * was recorded and what was not. Never rejects, and never undoes a commit.
 */
export async function recordPdfDerivations(
  caseId: string,
  outcomes: StagingCommitOutcome[],
  reader: PdfReader | undefined,
  store: CaptureStore = defaultCaptureStore
): Promise<StagingCommitOutcome[]> {
  // The Staging Pool gives this kind to a file that starts as a PDF does, and to no other.
  const pdfIds = outcomes.flatMap((outcome) =>
    outcome.status === 'committed' && getExhibit(outcome.exhibitId)?.kind === 'document'
      ? [outcome.exhibitId]
      : []
  )
  if (pdfIds.length === 0) return outcomes
  let recordings: Promise<DerivationOutcome[]>[]
  try {
    const signed = signedExhibits(caseId, pdfIds, store)
    recordings = pdfIds.map((id) => recordPdf(caseId, id, signed.get(id), reader, store))
  } catch (err) {
    recordings = pdfIds.map(async (id) => failed(id, err))
  }
  const recorded = new Map((await Promise.all(recordings)).map((made, i) => [pdfIds[i], made]))
  return outcomes.map((outcome) => {
    const derivations = outcome.status === 'committed' && recorded.get(outcome.exhibitId)
    return derivations ? { ...outcome, derivations } : outcome
  })
}
