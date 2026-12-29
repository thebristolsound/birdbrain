import type { Capture } from '@shared/types'
import {
  getProvenanceColor,
  type ProvenanceStatus
} from '@renderer/components/captures/getProvenanceColor'
import { formatUtcTimestamp } from '@renderer/components/captures/waybackPanelModel'

type StoredVerification = Pick<Capture, 'lastVerifiedStatus' | 'lastVerifiedAt'>

/**
 * When the stored check ran, so an old result does not read as a current one (#491). Null
 * without a status or a time. The words claim no outcome, because a failed check has a time too.
 */
export function lastVerificationLine(capture: StoredVerification): string | null {
  if (!capture.lastVerifiedStatus || !capture.lastVerifiedAt) return null
  return `Last verification: ${formatUtcTimestamp(capture.lastVerifiedAt)}`
}

/** The status label for a hover text, followed by the time of its check when there is one. */
export function withLastVerification(label: string, capture: StoredVerification): string {
  const line = lastVerificationLine(capture)
  return line ? `${label}. ${line}` : label
}

/** The label for a place that shows no time for the check, where a pass is worded as a past result. */
export function undatedStatusLabel(status: ProvenanceStatus): string {
  return status === 'verified'
    ? 'Matched the recorded hash when last checked'
    : getProvenanceColor(status).label
}
