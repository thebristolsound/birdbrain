import { createHash } from 'crypto'
import { join } from 'path'
import type { CommittedReadRefusal, Exhibit, ExhibitToolReportResult } from '@shared/types'
import { inCasePath } from '../../packages/evidence-package-layout/index'
import {
  decodeRecords,
  listAdapters,
  MAX_REPORT_BYTES,
  MAX_STORED_RECORDS_BYTES,
  readToolReport,
  type AdapterDescription
} from '../../packages/tool-report/index'
import { defaultCaptureStore, type CaptureStore } from '@main/services/captureStore'
import { getExhibit } from '@main/services/db/exhibitRepo'
import { derivationsOf, type DerivationEntry } from '@main/services/derivedFileRecovery'
import { authorChain, bindExhibitEntry, storedFile } from '@main/services/exhibits'
import { getInstallationId } from '@main/services/installationId'
import { readCaseChains, type CaseChains } from '@main/services/manifest'
import {
  openReportFile,
  overSizeLimit,
  readBoundedFile,
  readExactFile,
  type ExactRead,
  type OpenReportFile
} from '@main/services/reportFile'

export interface CommittedReadDeps {
  store?: CaptureStore
  // One read of the Case's chains, for a caller that reads several files of it.
  chains?: CaseChains
  // The one source of file bytes, and the handle layer beneath the real one.
  readExact?: ExactRead
  openReportFile?: OpenReportFile
}

type Refusal = { status: 'refused'; reason: CommittedReadRefusal }

// What the committed read hands back. A signed size over the limit is already the channel's
// answer, so it carries no bytes for anything to parse.
export type CommittedReportRead =
  | { status: 'read'; bytes: Buffer }
  | Refusal
  | { status: 'report'; report: ReturnType<typeof overSizeLimit> }

const refused = (reason: Refusal['reason']): Refusal => ({ status: 'refused', reason })

// Reads a committed file as a tool report's bytes (#2299) and writes nothing. The bytes come back
// only when they match the size and Content Hash its author signed, and they are the buffer that
// was hashed. The row only finds the entry and the file: the Database screen can edit a row.
export async function readCommittedReport(
  caseId: string,
  exhibitId: string,
  deps: CommittedReadDeps = {}
): Promise<CommittedReportRead> {
  const store = deps.store ?? defaultCaptureStore
  const readExact: ExactRead =
    deps.readExact ??
    ((path, size) => readExactFile(path, size, deps.openReportFile ?? openReportFile))
  const exhibit = getExhibit(exhibitId)
  if (!exhibit || exhibit.caseId !== caseId) return refused('not_found')
  const caseDir = store.caseDir(caseId)
  const chains = deps.chains ?? readCaseChains(caseDir)
  const binding = bindExhibitEntry(exhibit, caseDir, authorChain(chains, exhibit))
  if (binding.status !== 'bound') {
    return refused(binding.status === 'unsupported' ? 'unsupported' : 'unverified')
  }
  const { sizeBytes, contentHash } = binding.entry
  if (sizeBytes > MAX_REPORT_BYTES) return { status: 'report', report: overSizeLimit() }

  if (!exhibit.path) return refused('missing')
  let file: string
  try {
    file = await storedFile(exhibit.path, store)
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return refused('missing')
    throw err
  }
  const read = await readExact(file, sizeBytes)
  if (read.status === 'missing') return refused('missing')
  if (read.status !== 'read') return refused('changed')
  const hash = createHash('sha256').update(read.bytes).digest('hex')
  return hash === contentHash ? read : refused('changed')
}

const DERIVATION = /^transform:(.+)\.v(\d+)$/

/** The name of the Derivation that holds an adapter's reading. */
export function readingName({ id, version }: Pick<AdapterDescription, 'id' | 'version'>): string {
  return `transform:${id}.v${version}`
}

interface SignedReading {
  adapterId: string
  version: number
  entry: DerivationEntry
}

// The readings of an Exhibit that its author signed, oldest first. Those another member signed of
// it are no reading of it here (ADR-0061).
function signedReadings(exhibit: Exhibit, chains: CaseChains, caseDir: string): SignedReading[] {
  const author = authorChain(chains, exhibit)
  const binding = bindExhibitEntry(exhibit, caseDir, author)
  if (binding.status !== 'bound') return []
  const { exhibitId, contentHash } = binding.entry
  return derivationsOf(author.entries, exhibitId).flatMap((entry) => {
    const [, adapterId, version] = DERIVATION.exec(entry.derivation) ?? []
    if (adapterId === undefined || entry.parentContentHash !== contentHash) return []
    return [{ adapterId, version: Number(version), entry }]
  })
}

// The stored list of a reading, when it still has the hash the entry signs.
async function readStoredList(
  caseId: string,
  { adapterId, version, entry }: SignedReading,
  store: CaptureStore,
  openFile: OpenReportFile
) {
  const refused = (reason: 'list-changed' | 'list-missing' | 'list-unreadable') =>
    ({ status: 'refused', reason }) as const
  const path = join(caseId, ...inCasePath(entry.outputPath).split('/'))
  let file: string
  try {
    file = await storedFile(path, store)
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return refused('list-missing')
    throw err
  }
  const read = await readBoundedFile(file, MAX_STORED_RECORDS_BYTES, openFile)
  if (read.status === 'missing') return refused('list-missing')
  // This build writes no list over the limit, so one that is over it was not written by this one.
  if (read.status !== 'read') return refused('list-unreadable')
  const hash = createHash('sha256').update(read.bytes).digest('hex')
  if (hash !== entry.outputHash) return refused('list-changed')
  const report = decodeRecords(read.bytes)
  if (!report.ok || report.adapter.id !== adapterId || report.adapter.version !== version) {
    return refused('list-unreadable')
  }
  return { status: 'stored', report } as const
}

/**
 * A committed file as the Tool report tab shows it. When its author's chain holds a signed reading
 * of it, that is the stored list of the newest one, and the report itself is not read. Otherwise
 * the report is read now, as a preview. Writes nothing.
 */
export async function readExhibitReport(
  caseId: string,
  exhibitId: string,
  deps: CommittedReadDeps = {}
): Promise<ExhibitToolReportResult> {
  const store = deps.store ?? defaultCaptureStore
  const caseDir = store.caseDir(caseId)
  const chains = deps.chains ?? readCaseChains(caseDir)
  const exhibit = getExhibit(exhibitId)
  const readings =
    exhibit?.caseId === caseId ? signedReadings(exhibit, chains, caseDir).reverse() : []
  // An Exhibit without an author is one this Case's own chain acquired.
  const author = exhibit?.authorInstallationId ?? null
  const recording =
    author === null ? 'possible' : author === getInstallationId() ? 'unconfirmed' : 'other-member'
  const [newest, earlier] = readings
  if (newest === undefined) {
    const committed = await readCommittedReport(caseId, exhibitId, { ...deps, chains })
    if (committed.status === 'refused') return committed
    if (committed.status === 'report') return { ...committed, recording }
    return { status: 'report', report: readToolReport(committed.bytes), recording }
  }
  const list = await readStoredList(caseId, newest, store, deps.openReportFile ?? openReportFile)
  if (list.status === 'refused') return list
  const current = listAdapters().find(({ id }) => id === newest.adapterId)
  return {
    status: 'recorded',
    report: list.report,
    recordedAt: newest.entry.timestamp,
    earlierVersion: earlier?.version ?? null,
    newerVersion:
      recording === 'possible' && current && current.version > newest.version
        ? current.version
        : null
  }
}
