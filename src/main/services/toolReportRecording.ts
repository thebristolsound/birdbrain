import { createHash } from 'crypto'
import type { Exhibit, StagingCommitOutcome, ToolReportRecording } from '@shared/types'
import {
  encodeRecords,
  readToolReport,
  type AdapterDescription,
  type ToolReportSuccess
} from '../../packages/tool-report/index'
import { defaultCaptureStore } from '@main/services/captureStore'
import { getExhibit } from '@main/services/db/exhibitRepo'
import {
  recordDerivations,
  signedExhibits,
  type DerivedFrom,
  type SignedExhibit
} from '@main/services/derivationRecorder'
import { getInstallationId } from '@main/services/installationId'
import { logger } from '@main/services/logger'
import { code, ident } from '@main/services/logSafe'
import { readCaseChains } from '@main/services/manifest'
import {
  readCommittedReport,
  readingName,
  type CommittedReadDeps
} from '@main/services/toolReportReading'

// The records of a committed tool report as a signed Derived File (#2299, ADR-0061). "Committing
// the file anchors its records" in docs/specs/2026-11-28-osint-tool-adapter-design.md states what
// is stored and signed, and when nothing is.

// A name no other file of a Case has, and the same in every copy of the Case: it is made of the
// installation that signed the Exhibit, the signed id, and the adapter with its version.
function recordsFileName(parent: SignedExhibit, { id, version }: AdapterDescription): string {
  const identity = JSON.stringify([parent.signerId, parent.signedId, id, version])
  const digest = createHash('sha256').update(identity, 'utf-8').digest('hex')
  return `tool-report-${digest}.records.json`
}

function readingOf(
  exhibitId: string,
  parent: SignedExhibit,
  report: ToolReportSuccess
): DerivedFrom {
  return {
    exhibitId,
    contentHash: parent.contentHash,
    outputs: [
      {
        derivation: readingName(report.adapter),
        fileName: recordsFileName(parent, report.adapter),
        bytes: Buffer.from(encodeRecords(report)),
        // The adapter and its version, which the name gives, settle the bytes.
        parameters: {}
      }
    ]
  }
}

const isAnothersExhibit = (exhibit: Exhibit | undefined): boolean =>
  exhibit !== undefined &&
  exhibit.authorInstallationId !== null &&
  exhibit.authorInstallationId !== getInstallationId()

// Why the check of a file did not run, for the log. The notice names no cause.
function logUnchecked(exhibitId: string, reason: string, err?: unknown): void {
  logger.warn(
    'exhibits',
    'exhibits.report_unchecked',
    { exhibitId: ident(exhibitId), errorCode: code(reason.toUpperCase()) },
    err
  )
}

/**
 * Reads each of these committed files as a tool report, stores the records of those that are one,
 * and signs a `derivation` entry for each, in one pass over the Case's chain. Answers for each
 * file. Never rejects, and whatever it answers the file stays committed.
 */
export async function recordToolReports(
  caseId: string,
  exhibitIds: string[],
  deps: Omit<CommittedReadDeps, 'chains'> = {}
): Promise<Map<string, ToolReportRecording>> {
  const store = deps.store ?? defaultCaptureStore
  const answers = new Map<string, ToolReportRecording>()
  const unchecked = (exhibitId: string, err: unknown): void => {
    logUnchecked(exhibitId, 'failed', err)
    answers.set(exhibitId, { status: 'unchecked', reason: 'failed' })
  }
  const parents: DerivedFrom[] = []
  const reports = new Map<string, ToolReportSuccess>()
  try {
    const chains = readCaseChains(store.caseDir(caseId))
    const signed = signedExhibits(caseId, exhibitIds, store, { imported: true }, chains)
    for (const exhibitId of exhibitIds) {
      try {
        // The rule of who may record comes before the file: nothing of it is read (ADR-0061).
        if (isAnothersExhibit(getExhibit(exhibitId))) {
          answers.set(exhibitId, { status: 'unrecorded', reason: 'other-member' })
          continue
        }
        const read = await readCommittedReport(caseId, exhibitId, { ...deps, chains })
        if (read.status === 'refused') {
          logUnchecked(exhibitId, read.reason)
          answers.set(exhibitId, { status: 'unchecked', reason: read.reason })
          continue
        }
        const report = read.status === 'read' ? readToolReport(read.bytes) : read.report
        if (!report.ok) {
          if (report.refusal.kind === 'size-limit') logUnchecked(exhibitId, 'too_large')
          answers.set(exhibitId, { status: 'unread', refusal: report.refusal })
          continue
        }
        const parent = signed.get(exhibitId)
        if (!parent) {
          answers.set(exhibitId, { status: 'unrecorded', reason: 'exhibit-unconfirmed' })
          continue
        }
        parents.push(readingOf(exhibitId, parent, report))
        reports.set(exhibitId, report)
      } catch (err) {
        unchecked(exhibitId, err)
      }
    }
  } catch (err) {
    for (const exhibitId of exhibitIds) unchecked(exhibitId, err)
    return answers
  }
  if (parents.length === 0) return answers
  const outcomes = await recordDerivations(caseId, parents, store, { imported: true })
  for (const [i, [outcome]] of outcomes.entries()) {
    const { exhibitId } = parents[i]
    const { adapter, records } = reports.get(exhibitId)!
    answers.set(
      exhibitId,
      outcome.status === 'recorded'
        ? { status: 'recorded', adapter, recordCount: records.length }
        : { status: 'unrecorded', reason: outcome.reason }
    )
  }
  return answers
}

/**
 * Records the reading of each attachment these outcomes committed, and adds to its outcome what
 * came of it. No other kind of file is read. Never rejects, and never undoes a commit.
 */
export async function recordCommittedReports(
  caseId: string,
  outcomes: StagingCommitOutcome[],
  deps: Omit<CommittedReadDeps, 'chains'> = {}
): Promise<StagingCommitOutcome[]> {
  const attachmentIds = outcomes.flatMap((outcome) =>
    outcome.status === 'committed' && getExhibit(outcome.exhibitId)?.kind === 'attachment'
      ? [outcome.exhibitId]
      : []
  )
  if (attachmentIds.length === 0) return outcomes
  const answers = await recordToolReports(caseId, attachmentIds, deps)
  return outcomes.map((outcome) => {
    const toolReport = outcome.status === 'committed' && answers.get(outcome.exhibitId)
    return toolReport ? { ...outcome, toolReport } : outcome
  })
}
