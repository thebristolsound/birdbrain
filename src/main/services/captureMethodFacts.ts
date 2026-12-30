import { entryDescribesRow } from '@main/services/captureLifecycle'
import { defaultCaptureStore, type CaptureStore } from '@main/services/captureStore'
import * as captureRepo from '@main/services/db/captureRepo'
import { getExhibit } from '@main/services/db/exhibitRepo'
import { authorChainOf, readCaseChains } from '@main/services/manifest'
import { ManifestEntrySchema } from '@shared/schemas'
import type { Capture, CaptureMethod, CaptureMethodFacts, CaptureMethodRead } from '@shared/types'
import { entryTimeLimitsFromEntries, type EntryTimeLimit } from '@shared/verify/entryTimeLimits'
import type { CaptureChainEntry } from '@shared/verify/manifestChain'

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

type SignedEntryRead =
  | {
      status: 'signed'
      method: CaptureMethod | undefined
      entry: CaptureChainEntry
      // The same entry as its line in that chain, and the chain's entries.
      line: Record<string, unknown>
      chainEntries: Record<string, unknown>[]
    }
  | { status: 'no-entry' }
  | { status: 'withheld' }

// The signed entry of a Capture, read from the chain that answers for it and verified in this
// read. The `captures` row only finds the entry: its mirror columns and its index are editable in
// Settings -> Database, and a Duplicate shares its source's Content Hash, so an edited index can
// land on another Capture's entry for the same bytes. The entry is given only when that chain
// verifies, anchors the Capture's bytes at the row's index, and its entry names this row (the
// binding the Duplicate path and a link Capture's source read make).
function readSignedEntry(capture: Capture, store: CaptureStore): SignedEntryRead {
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
  const line = entries.find(({ index }) => index === manifestIndex)
  const signed = ManifestEntrySchema.safeParse(line)
  if (
    !line ||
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
  return { status: 'signed', method: signed.data.method, entry, line, chainEntries: entries }
}

// How a Capture was taken, as its signed entry records it (#1816), for the details panel and the
// Headers & TLS tab. The values are given only when `readSignedEntry` finds the entry; otherwise
// they are withheld, as report.html withholds them behind a chain that did not verify. Null for an
// unknown id.
export function readCaptureMethodFacts(
  captureId: string,
  store: CaptureStore = defaultCaptureStore
): CaptureMethodRead | null {
  const capture = captureRepo.getCapture(captureId)
  if (!capture) return null
  const read = readSignedEntry(capture, store)
  if (read.status !== 'signed') return { status: read.status }
  const facts: CaptureMethodFacts = {}
  for (const field of FACT_FIELDS) {
    if (read.entry[field] !== undefined) Object.assign(facts, { [field]: read.entry[field] })
  }
  return { status: 'recorded', facts }
}

// The label of the Persona whose session Birdbrain rendered a `background` Capture through (#543),
// for the single-Capture PDF. Null for every other method, a Duplicate's copy of the label
// included, and wherever `readSignedEntry` finds no entry to quote. A chain file that cannot be
// read throws, so the caller never takes an unread record for a Capture with no Persona.
export function readBackgroundPersonaLabel(
  capture: Capture,
  store: CaptureStore = defaultCaptureStore
): string | null {
  const read = readSignedEntry(capture, store)
  if (read.status !== 'signed' || read.method !== 'background') return null
  return read.entry.personaLabel ?? null
}

// The time a Capture's Manifest Entry was signed no earlier than (#798), for the single-Capture
// PDF: the latest time a token ahead of that entry states, in the chain of the installation that
// recorded the Capture. Null when no token comes before it, wherever `readSignedEntry` finds no
// entry to date, and for a Duplicate, which the ruling leaves out. The caller asks only for a
// Capture with no token of its own. A chain file that cannot be read throws.
export function readCaptureTimeLimit(
  capture: Capture,
  store: CaptureStore = defaultCaptureStore
): EntryTimeLimit | null {
  const read = readSignedEntry(capture, store)
  if (read.status !== 'signed' || read.method === 'duplicate') return null
  return entryTimeLimitsFromEntries(read.chainEntries).get(read.line) ?? null
}
