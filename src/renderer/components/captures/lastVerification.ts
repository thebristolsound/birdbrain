import type { Capture } from '@shared/types'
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
