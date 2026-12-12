import { entryDescribesRow } from '@main/services/captureLifecycle'
import { defaultCaptureStore, type CaptureStore } from '@main/services/captureStore'
import * as captureRepo from '@main/services/db/captureRepo'
import { getExhibit } from '@main/services/db/exhibitRepo'
import { authorChainOf, readCaseChains } from '@main/services/manifest'
import { ManifestEntrySchema } from '@shared/schemas'
import type { CaptureMethodFacts, CaptureMethodRead } from '@shared/types'

const FACT_FIELDS = [
  'inventory',
  'scrollToLoad',
  'boundTls',
  'boundTlsAbsent',
  'egressKind',
  'egressLabel',
  'userAgent',
  'tlsSkipped'
] as const satisfies ReadonlyArray<keyof CaptureMethodFacts>

// How a Capture was taken, as its signed entry records it (#1816), for the details panel and the
// Headers & TLS tab. Read from the chain that answers for the Capture, verified in this read. The
// `captures` row only finds the entry: its mirror columns and its index are editable in Settings ->
// Database, and a Duplicate shares its source's Content Hash, so an edited index can land on
// another Capture's entry for the same bytes. The values are given only when that chain verifies,
// anchors the Capture's bytes at the row's index, and its entry names this row (the binding the
// Duplicate path and a link Capture's source read make); otherwise they are withheld, as
// report.html withholds them behind a chain that did not verify. Null for an unknown id.
export function readCaptureMethodFacts(
  captureId: string,
  store: CaptureStore = defaultCaptureStore
): CaptureMethodRead | null {
  const capture = captureRepo.getCapture(captureId)
  if (!capture) return null
  const { manifestIndex } = capture
  if (capture.format !== 'mhtml' || manifestIndex === undefined) return { status: 'no-entry' }
  const caseDir = store.caseDir(capture.caseId)
  const { chain, entries, imports } = authorChainOf(readCaseChains(caseDir), {
    authorInstallationId: getExhibit(capture.id)?.authorInstallationId ?? null,
    manifestIndex,
    contentHash: capture.hash
  })
  const entry = chain.valid ? chain.captureEntriesByIndex.get(manifestIndex) : undefined
  if (!entry || entry.contentHash !== capture.hash) return { status: 'withheld' }
  const signed = ManifestEntrySchema.safeParse(entries.find(({ index }) => index === manifestIndex))
  if (
    !signed.success ||
    signed.data.type !== 'capture' ||
    !entryDescribesRow(
      { caseId: signed.data.caseId, rowId: signed.data.captureId },
      capture,
      { entries, imports },
      caseDir
    )
  ) {
    return { status: 'withheld' }
  }
  const facts: CaptureMethodFacts = {}
  for (const field of FACT_FIELDS) {
    if (entry[field] !== undefined) Object.assign(facts, { [field]: entry[field] })
  }
  return { status: 'recorded', facts }
}
