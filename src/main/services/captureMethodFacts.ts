import { defaultCaptureStore, type CaptureStore } from '@main/services/captureStore'
import * as captureRepo from '@main/services/db/captureRepo'
import { getExhibit } from '@main/services/db/exhibitRepo'
import { authorChainOf, readCaseChains } from '@main/services/manifest'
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
// Headers & TLS tab. Read from the chain that answers for the Capture, verified in this read,
// never from the `captures` row, whose mirror columns Settings -> Database can edit. The values
// are given only when that chain verifies and anchors the Capture's bytes at the row's index,
// the check verifyCapture makes before it trusts the entry; otherwise they are withheld, as
// report.html withholds them behind a chain that did not verify. Null for an unknown id.
export function readCaptureMethodFacts(
  captureId: string,
  store: CaptureStore = defaultCaptureStore
): CaptureMethodRead | null {
  const capture = captureRepo.getCapture(captureId)
  if (!capture) return null
  const { manifestIndex } = capture
  if (capture.format !== 'mhtml' || manifestIndex === undefined) return { status: 'no-entry' }
  const { chain } = authorChainOf(readCaseChains(store.caseDir(capture.caseId)), {
    authorInstallationId: getExhibit(capture.id)?.authorInstallationId ?? null,
    manifestIndex,
    contentHash: capture.hash
  })
  const entry = chain.valid ? chain.captureEntriesByIndex.get(manifestIndex) : undefined
  if (!entry || entry.contentHash !== capture.hash) return { status: 'withheld' }
  const facts: CaptureMethodFacts = {}
  for (const field of FACT_FIELDS) {
    if (entry[field] !== undefined) Object.assign(facts, { [field]: entry[field] })
  }
  return { status: 'recorded', facts }
}
