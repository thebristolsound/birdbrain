import type { TrustedTime } from '@shared/types'

// Structural subset of TrustedTimeResult (src/shared/verify/trustedTime.ts).
// Not imported from there: the renderer tsconfig excludes src/shared/verify,
// and this module has to compile in every project that can reach @shared/*.
export interface TrustedTimeDisclosureInput {
  trustedTime: TrustedTime
  tsaName?: string
}

interface StatedTimeInput {
  stampedAt: string
  tsaName?: string
  stampIndex: number
}

// An EntryTimeLimit (src/shared/verify/entryTimeLimits.ts), restated here for the
// same reason.
export interface TimeLimitDisclosureInput extends StatedTimeInput {
  group?: { targetIndex: number; times: StatedTimeInput[] }
}

// The one home for the trusted-time axis vocabulary that reaches operator-facing
// artifacts (report.html, certification.html and the per-capture PDF cover).
// All three render the axis from these strings so the same capture is never
// labelled 'Local clock only' in one artifact and something else in another.
// Each artifact still phrases its own trailing explanation; only the leading
// label and the two token-fallback phrases are shared.
//
// The 'pending' label says what the manifest holds, never that a token is on its
// way (#1169). These strings are resolved from the manifest alone, which records
// tokens and not requests and carries no record of whether the installation had
// timestamping switched on; an installation that declined it never asked for a
// token, so 'token pending' was false for every capture it holds.
export const TRUSTED_TIME_LABELS: Readonly<Record<TrustedTime, string>> = {
  rfc3161: 'RFC 3161 token retained',
  pending: 'Local clock — no RFC 3161 token',
  none: 'Local clock only'
}

// A retained token need not name its issuer, and when it does not the issuer is
// not knowable from the token: an imported archive was stamped by whatever
// authority the originating operator used, and re-pointing the TSA setting must
// not retroactively rename the party that signed earlier tokens. So the fallback
// says the identity is unrecorded rather than naming this install's configured
// authority.
export const TRUSTED_TIME_UNNAMED_TSA =
  'an RFC 3161 authority whose identity is not recorded in the retained token'

export const TRUSTED_TIME_UNRECORDED_STAMPED_AT = 'the time recorded in the retained token'

// What report.html and certification.html print beneath the endpoint in the
// "Time-stamping authority (configured)" field when the installation has declined
// trusted timestamping (#1169). The endpoint is still printed: suppressing it left
// the cover stating that no authority was configured while the verification
// section of the same document stated that a different authority was, and left a
// package enclosing the default authority's root certificate and a runbook naming
// it beside a cover that named nobody.
//
// Worded as a statement about this installation at generation time, and nothing
// more. A package can hold tokens obtained before the operator switched
// timestamping off, so any claim here about what was or was not submitted would be
// false for that package; the per-exhibit rows carry that.
export const TRUSTED_TIME_AUTHORITY_NOT_CONTACTED =
  'Trusted timestamping was switched off for this installation when this was generated'

export function trustedTimeLabel(resolved: TrustedTimeDisclosureInput): string {
  return TRUSTED_TIME_LABELS[resolved.trustedTime] ?? TRUSTED_TIME_LABELS.none
}

// The party a stamped capture's disclosure attributes the assertion to.
export function trustedTimeAttestingParty(resolved: TrustedTimeDisclosureInput): string {
  return resolved.tsaName ?? TRUSTED_TIME_UNNAMED_TSA
}

const FAR_APART_MS = 5 * 60 * 1000

/** Whether two of these ISO 8601 times lie more than five minutes apart (#587). */
export function timesFarApart(times: readonly string[]): boolean {
  const at = times.map((time) => Date.parse(time))
  return Math.max(...at) - Math.min(...at) > FAR_APART_MS
}

/** Whether the services that stamped one entry differ too far for one time to be stated. */
export function timesDisagree({ group }: TimeLimitDisclosureInput): boolean {
  return group !== undefined && timesFarApart(group.times.map(({ stampedAt }) => stampedAt))
}

// What the timestamps ahead of an unstamped Capture say of its Manifest Entry
// (#798). `formatTime` prints a token's time in the caller's own format. The same
// words in report.html, certification.html, the PDF cover and the package check.
// It speaks of the entry: a limit never dates the page, and the Capture is still
// one with no trusted time. Each caller adds, in its own words, that it has not
// checked the authority's signature.
//
// Where several services stamped one entry (#587) it says so, and it states no
// single time when they differ by more than five minutes.
export function timeLimitStatement(
  limit: TimeLimitDisclosureInput,
  formatTime: (stampedAt: string) => string = (stampedAt) => stampedAt
): string {
  const { stampedAt, stampIndex, group } = limit
  const nameOf = ({ tsaName }: StatedTimeInput): string => tsaName || TRUSTED_TIME_UNNAMED_TSA
  const dates = 'This dates the entry, not the moment the page loaded.'
  if (group && timesDisagree(limit)) {
    const each = group.times.map(
      (time) =>
        `${nameOf(time)} states ${formatTime(time.stampedAt)} in the token of Manifest Entry ` +
        `#${time.stampIndex}`
    )
    return (
      `${group.times.length} services state different times for Manifest Entry ` +
      `#${group.targetIndex}, which this Capture's Manifest Entry follows: ${each.join(', ')}. ` +
      dates
    )
  }
  const signed = `This Capture's Manifest Entry was signed no earlier than ${formatTime(stampedAt)}, the`
  if (group) {
    return (
      `${signed} earliest time that ${group.times.length} services state for Manifest Entry ` +
      `#${group.targetIndex}. ${nameOf(limit)} states it in the token of Manifest Entry ` +
      `#${stampIndex}. ${dates}`
    )
  }
  return `${signed} time ${nameOf(limit)} states in the token of Manifest Entry #${stampIndex}. ${dates}`
}
