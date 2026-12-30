import type { TrustedTime } from '@shared/types'
import { parseTimestampToken } from '@shared/verify/timestampToken'

// Trusted-time resolution rule (verify-core, #161). The SINGLE home for the
// pure "resolve-from-manifest" logic: given the parsed manifest entries, decide
// each capture's trusted-time axis. No fs, no DB — callers (the app's
// fs-reading `resolveTrustedTime` wrapper and the standalone package verifier)
// supply the already-parsed entries so the app and verifier can never drift.
//
// A capture is identified by its contentHash:
//   - a 'timestamp' entry referencing it, carrying a token whose imprint matches
//     → 'rfc3161' (+ TSA identity and stamped-at from the token)
//   - else a v2+ capture entry with no such timestamp yet → 'pending'
//   - else (v1/grandfathered, or no capture entry) → 'none'
// Pending vs none is the eligibility distinction: v2 captures are expected to be
// stamped (so 'pending' until they are); legacy v1 captures never were.

export interface TrustedTimeResult {
  trustedTime: TrustedTime
  // Present only when trustedTime is 'rfc3161'.
  tsaName?: string
  // ISO 8601 of the TSA's asserted time; present only when 'rfc3161'.
  stampedAt?: string
}

// The result a token gives when it attests the hash asked about.
export interface Rfc3161Result extends TrustedTimeResult {
  trustedTime: 'rfc3161'
  stampedAt: string
}

// A manifest entry as a loosely-typed record — the shape both callers already
// hold (the app's lenient JSON.parse, and verify-core's schema-validated
// entries). Resolution only sniffs a handful of fields, so a record keeps the
// rule decoupled from the full discriminated union.
type EntryRecord = Record<string, unknown>

// Whether a `timestamp` record binds an Exhibit's Content Hash. Absent means
// `content` (schema 2 and 3 wrote no field); `entry` binds a Manifest Entry's
// hash for a `merge` and vouches for no Exhibit's bytes. Anything else is a
// value no schema defines, and these helpers read LENIENT records — a raw
// manifest line before the strict parse — so it must not fall through to
// "content" and stamp evidence the chain walk will reject (#1518 review).
function bindsContent(entry: EntryRecord): boolean {
  return entry.subject === undefined || entry.subject === 'content'
}

// True iff the entry is an rfc3161 timestamp whose token attests `contentHash`.
/**
 * Validates a timestamp entry and extracts RFC3161 details if it contains a valid token for the given content hash.
 *
 * Exported because it is also the export packager's admission rule (#1108):
 * whether a token is written into a package is decided by the same function
 * that decides whether the exhibit is called stamped, so a package cannot
 * enclose a token file for an exhibit its own documents call unstamped. Both
 * grounds for rejection matter to that caller — a token that does not parse and
 * a token whose imprint attests other content are equally not a stamp.
 *
 * @param entry - The manifest entry to validate.
 * @param contentHash - The content hash the timestamp should cover.
 * @returns An RFC3161 result if the entry is valid and the token matches the hash, `undefined` otherwise.
 */
export function stampFor(entry: EntryRecord, contentHash: string): Rfc3161Result | undefined {
  if (
    entry.type !== 'timestamp' ||
    !bindsContent(entry) ||
    entry.captureContentHash !== contentHash ||
    typeof entry.tsaToken !== 'string'
  ) {
    return undefined
  }
  return tokenAttesting(entry.tsaToken, contentHash)
}

// The rfc3161 result a base64 token gives for `hash`, or undefined when the
// token does not parse or its imprint attests another digest.
function tokenAttesting(tsaToken: string, hash: string): Rfc3161Result | undefined {
  try {
    const parsed = parseTimestampToken(Buffer.from(tsaToken, 'base64'))
    if (parsed.messageImprintHex === hash) {
      return {
        trustedTime: 'rfc3161',
        tsaName: parsed.tsaName,
        stampedAt: parsed.stampedAt.toISOString()
      }
    }
  } catch {
    // Malformed token — ignore; the worker will re-stamp.
  }
  return undefined
}

// The receipt rule (#1515, design decision 15), the counterpart of `stampFor`
// for a Manifest Entry's hash: a `timestamp` with `subject: 'entry'` whose
// `captureContentHash` names `entryHash` and whose token's imprint equals it.
// Over a `merge` such a stamp bounds the time by which the receiver held it,
// and through it every entry the `merge` links. Over any entry it is a chain
// anchor (chainAnchors.ts, #586). It vouches for no Exhibit's bytes: `stampFor`
// never accepts one.
export function receiptStampFor(entry: EntryRecord, entryHash: string): Rfc3161Result | undefined {
  if (
    entry.type !== 'timestamp' ||
    entry.subject !== 'entry' ||
    entry.captureContentHash !== entryHash ||
    typeof entry.tsaToken !== 'string'
  ) {
    return undefined
  }
  return tokenAttesting(entry.tsaToken, entryHash)
}

// One `merge` entry of a chain and the receipt stamp that binds it, if any.
export interface MergeReceipt {
  mergeIndex: number
  entryHash: string
  // The first receipt stamp whose token attests the `merge` entry's hash, with
  // that stamp's own index.
  stamp?: TrustedTimeResult & { index: number }
  // Every such stamp, in chain order: several services can stamp one `merge` (#587).
  stamps: Array<TrustedTimeResult & { index: number }>
}

// A receipt stamp that binds no `merge`, and why: it names a hash no `merge` in
// the chain has, which an anchor over another entry does (chainAnchors.ts); or
// it names a `merge` (`mergeIndex`) and carries no token, or a token that does
// not parse or attests another hash.
export type UnboundReceiptStamp =
  | { index: number; entryHash: string; reason: 'no-merge' }
  | { index: number; entryHash: string; mergeIndex: number; reason: 'no-token' | 'token-mismatch' }

export interface ReceiptStampReport {
  merges: MergeReceipt[]
  unbound: UnboundReceiptStamp[]
}

// What a `timestamp` record with `subject: 'entry'` names, when it has the
// fields the rule reads; everything else is left to the chain walk.
function receiptRecord(entry: EntryRecord): { entryHash: string } | undefined {
  return entry.type === 'timestamp' &&
    entry.subject === 'entry' &&
    typeof entry.captureContentHash === 'string'
    ? { entryHash: entry.captureContentHash }
    : undefined
}

// Index of a record: the one it carries, or its position for a lenient line
// that carries none.
function indexOf(entry: EntryRecord, position: number): number {
  return typeof entry.index === 'number' ? entry.index : position
}

/**
 * Applies the receipt rule over one chain's entries. A receipt stamp binds a
 * `merge` of its own chain only, the one chain the worker writes it to.
 *
 * @returns Every `merge` in order with the receipt stamps that bind it, and every
 *   receipt stamp that binds none.
 */
export function receiptStampsFromEntries(entries: ReadonlyArray<EntryRecord>): ReceiptStampReport {
  const merges: MergeReceipt[] = []
  const byHash = new Map<string, MergeReceipt>()
  entries.forEach((entry, position) => {
    if (entry.type !== 'merge' || typeof entry.entryHash !== 'string') return
    const { entryHash } = entry
    const merge: MergeReceipt = { mergeIndex: indexOf(entry, position), entryHash, stamps: [] }
    merges.push(merge)
    byHash.set(merge.entryHash, merge)
  })

  const unbound: UnboundReceiptStamp[] = []
  entries.forEach((entry, position) => {
    const receipt = receiptRecord(entry)
    if (!receipt) return
    const index = indexOf(entry, position)
    const merge = byHash.get(receipt.entryHash)
    if (!merge) {
      unbound.push({ index, entryHash: receipt.entryHash, reason: 'no-merge' })
      return
    }
    const { mergeIndex } = merge
    if (typeof entry.tsaToken !== 'string') {
      unbound.push({ index, entryHash: receipt.entryHash, mergeIndex, reason: 'no-token' })
      return
    }
    const stamp = receiptStampFor(entry, merge.entryHash)
    if (!stamp) {
      unbound.push({ index, entryHash: receipt.entryHash, mergeIndex, reason: 'token-mismatch' })
      return
    }
    merge.stamps.push({ ...stamp, index })
    merge.stamp ??= merge.stamps[0]
  })
  return { merges, unbound }
}

/**
 * Determines whether an entry is a v2+ capture eligible to be considered for pending trusted-time status.
 *
 * @returns `true` if the entry is a capture with schema version 2 or higher and a matching content hash, `false` otherwise
 */
function isEligibleCapture(entry: EntryRecord, contentHash: string): boolean {
  return (
    entry.type === 'capture' &&
    entry.contentHash === contentHash &&
    typeof entry.schemaVersion === 'number' &&
    entry.schemaVersion >= 2
  )
}

/**
 * Determines the trusted-time status for a capture by its content hash.
 *
 * Searches entries for a valid RFC3161 timestamp matching the hash. If found, the capture
 * has trusted time. If no valid timestamp is found but an eligible v2+ capture exists,
 * the status is pending. Otherwise, there is no trusted time.
 *
 * @param entries - Manifest entries to scan
 * @param contentHash - The content hash identifying the capture
 * @returns The trusted-time status for the capture
 */
export function resolveTrustedTimeFromEntries(
  entries: ReadonlyArray<EntryRecord>,
  contentHash: string
): TrustedTimeResult {
  let eligible = false
  for (const entry of entries) {
    const stamp = stampFor(entry, contentHash)
    if (stamp) return stamp
    if (isEligibleCapture(entry, contentHash)) eligible = true
  }
  return { trustedTime: eligible ? 'pending' : 'none' }
}

// Resolves the trusted-time axis for EVERY capture in one pass, keyed by
// contentHash. Captures absent from the returned map are 'none'
/**
 * Builds an index of trusted-time results for captures in the manifest entries.
 *
 * @returns A map from content hash to trusted-time status. Results include RFC3161-stamped captures and v2+ captures marked as pending verification.
 */
export function buildTrustedTimeIndexFromEntries(
  entries: ReadonlyArray<EntryRecord>
): Map<string, TrustedTimeResult> {
  const index = new Map<string, TrustedTimeResult>()
  const eligible = new Set<string>()

  for (const entry of entries) {
    if (
      entry.type === 'timestamp' &&
      bindsContent(entry) &&
      typeof entry.captureContentHash === 'string' &&
      typeof entry.tsaToken === 'string'
    ) {
      const contentHash = entry.captureContentHash
      if (index.get(contentHash)?.trustedTime === 'rfc3161') continue
      const stamp = stampFor(entry, contentHash)
      if (stamp) index.set(contentHash, stamp)
    } else if (
      entry.type === 'capture' &&
      typeof entry.contentHash === 'string' &&
      typeof entry.schemaVersion === 'number' &&
      entry.schemaVersion >= 2
    ) {
      eligible.add(entry.contentHash)
    }
  }

  // Eligible v2 captures with no valid timestamp are pending.
  for (const hash of eligible) {
    if (!index.has(hash)) index.set(hash, { trustedTime: 'pending' })
  }
  return index
}
