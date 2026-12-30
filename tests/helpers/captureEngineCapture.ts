import { writeFileSync } from 'fs'
import { insertCapture } from '@main/services/db/captureRepo'
import { withCaptureEntry, type CaptureEntryContext } from '@main/services/manifest'
import type { CaptureStore } from '@main/services/captureStore'
import { BoundTlsSchema, CaptureInventorySchema, ScrollToLoadRecordSchema } from '@shared/schemas'
import type { Capture } from '@shared/types'
import {
  ENGINE_BOUND_TLS,
  ENGINE_FILES,
  ENGINE_HASHES,
  ENGINE_INVENTORY,
  ENGINE_SCROLL_TO_LOAD
} from './captureEnginePackage'

// A Capture in a Case whose signed entry carries the capture engine's fields
// (docs/plans/2026-10-10-capture-engine-first-slice.md, D1), with every file
// the entry anchors in the Case directory. Built by hand, because nothing in
// the app writes the fields or the Transaction Record and PDF yet. The caller
// owns the database, the storage root, the signing key and the Case's
// manifest.

export type EngineEntryFields = Pick<
  CaptureEntryContext,
  'inventory' | 'scrollToLoad' | 'transactionRecordHash' | 'boundTls' | 'boundTlsAbsent' | 'pdfHash'
>

export const ENGINE_ENTRY_FIELDS: EngineEntryFields = {
  inventory: CaptureInventorySchema.parse(ENGINE_INVENTORY),
  scrollToLoad: ScrollToLoadRecordSchema.parse(ENGINE_SCROLL_TO_LOAD),
  transactionRecordHash: ENGINE_HASHES.transactionRecord,
  boundTls: BoundTlsSchema.parse(ENGINE_BOUND_TLS),
  pdfHash: ENGINE_HASHES.pdf
}

// The same Capture with neither file: its inventory records both as not
// taken, so its entry carries neither hash.
export const ENGINE_ENTRY_FIELDS_WITHOUT_FILES: EngineEntryFields = {
  ...ENGINE_ENTRY_FIELDS,
  inventory: CaptureInventorySchema.parse({
    ...ENGINE_INVENTORY,
    transactionRecord: { present: false, reason: 'not-taken' },
    pdf: { present: false, reason: 'not-taken' }
  }),
  transactionRecordHash: undefined,
  pdfHash: undefined
}

// The same Capture with one of the two files: its inventory records the other
// as not taken, so its entry carries only the kept file's hash.
export function engineEntryFieldsWithOnly(kept: 'transactionRecord' | 'pdf'): EngineEntryFields {
  const dropped = kept === 'pdf' ? 'transactionRecord' : 'pdf'
  return {
    ...ENGINE_ENTRY_FIELDS,
    inventory: CaptureInventorySchema.parse({
      ...ENGINE_INVENTORY,
      [dropped]: { present: false, reason: 'not-taken' }
    }),
    ...(kept === 'pdf' ? { transactionRecordHash: undefined } : { pdfHash: undefined })
  }
}

export const ENGINE_URL = 'https://example.com/engine'
export const ENGINE_TIMESTAMP = '2026-10-18T12:00:00.000Z'

// The Egress fields (schema 5) an entry may carry beside the capture engine's.
export type EgressEntryFields = Pick<
  CaptureEntryContext,
  'egressKind' | 'egressLabel' | 'userAgent' | 'tlsSkipped'
>

// The Persona a background render ran under (ADR-0030), as the entry and the row record it.
export type PersonaEntryFields = Pick<CaptureEntryContext, 'personaId' | 'personaLabel'>

export async function seedEngineCapture(params: {
  caseDir: string
  caseId: string
  captureId: string
  store: CaptureStore
  fields?: EngineEntryFields
  egress?: EgressEntryFields
  persona?: PersonaEntryFields
}): Promise<Capture> {
  const { caseDir, caseId, captureId, store, fields = ENGINE_ENTRY_FIELDS } = params
  const { egress = {}, persona = {} } = params
  const mhtml = store.artifactPaths(caseId, captureId, 'mhtml')
  writeFileSync(mhtml.abs, ENGINE_FILES.page)
  const screenshot = store.writeScreenshot(caseId, captureId, ENGINE_FILES.screenshot)
  if (fields.transactionRecordHash) {
    store.writeTransactionRecord(caseId, captureId, ENGINE_FILES.transactionRecord)
  }
  if (fields.pdfHash) store.writePdf(caseId, captureId, ENGINE_FILES.pdf)
  const sizeBytes = ENGINE_FILES.page.length
  return withCaptureEntry(
    caseDir,
    {
      captureId,
      caseId,
      url: ENGINE_URL,
      timestamp: ENGINE_TIMESTAMP,
      contentHash: ENGINE_HASHES.page,
      screenshotHash: ENGINE_HASHES.screenshot,
      method: 'background',
      ...fields,
      ...egress,
      ...persona,
      sizeBytes,
      operatorId: 'op-engine',
      operatorName: 'Engine Operator',
      toolVersion: '0.1.0'
    },
    ({ index, prevHash, entryHash }) =>
      insertCapture({
        id: captureId,
        caseId,
        url: ENGINE_URL,
        title: 'Engine',
        hash: ENGINE_HASHES.page,
        timestamp: ENGINE_TIMESTAMP,
        format: 'mhtml',
        mhtmlPath: mhtml.rel,
        screenshotPath: screenshot.rel,
        screenshotHash: ENGINE_HASHES.screenshot,
        method: 'background',
        ...persona,
        sizeBytes,
        manifestIndex: index,
        prevHash,
        entryHash
      })
  )
}
