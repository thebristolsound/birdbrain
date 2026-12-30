import { createHash } from 'crypto'
import type { ExhibitToolReportResult } from '@shared/types'
import { MAX_REPORT_BYTES } from '../../packages/tool-report/index'
import { defaultCaptureStore, type CaptureStore } from '@main/services/captureStore'
import { getExhibit } from '@main/services/db/exhibitRepo'
import { bindExhibitEntry, storedFile } from '@main/services/exhibits'
import {
  openReportFile,
  overSizeLimit,
  readExactFile,
  type ExactRead,
  type OpenReportFile
} from '@main/services/reportFile'

export interface CommittedReadDeps {
  store?: CaptureStore
  // The one source of file bytes, and the handle layer beneath the real one.
  readExact?: ExactRead
  openReportFile?: OpenReportFile
}

type Refusal = Extract<ExhibitToolReportResult, { status: 'refused' }>

// What the committed read hands back. A signed size over the limit is already the channel's
// answer, so it carries no bytes for anything to parse.
export type CommittedReportRead =
  | { status: 'read'; bytes: Buffer }
  | Refusal
  | { status: 'report'; report: ReturnType<typeof overSizeLimit> }

const refused = (reason: Refusal['reason']): Refusal => ({ status: 'refused', reason })

// Reads a committed file for the Tool report tab (#2299) and writes nothing. The bytes come back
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
  const binding = bindExhibitEntry(exhibit, store.caseDir(caseId))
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
