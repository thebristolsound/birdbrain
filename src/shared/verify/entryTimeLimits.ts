import { receiptStampFor, stampFor } from '@shared/verify/trustedTime'

// The "after" limit (verify-core, #798). An `entryHash` covers its `prevHash`,
// and so every entry before it. An entry that follows a genuine RFC 3161 token
// in its chain was therefore signed no earlier than the time in that token.
//
// It dates the signed entry. It does not say when a page loaded, or how long
// after that time the entry was signed. It is not trusted time: a Capture with
// a limit and no token of its own is still an unstamped one.
//
// STRUCTURAL, like the content rule in trustedTime.ts: this reads a token's
// imprint and time, and `openssl ts -verify` in the Verify Runbook proves the
// authority's signature over them.

export interface EntryTimeLimit {
  // ISO 8601 of the time the token states, never the `timestamp` of an entry,
  // which is the computer's clock.
  stampedAt: string
  tsaName?: string
  // Index of the entry that holds the token.
  stampIndex: number
}

// The limit one stamp gives the entries after it. A stamp over content and one
// over an entry both count, and so does the stamp of an Exhibit deleted since:
// what the token attests does not matter to a later entry, only that the token
// existed. A token that does not parse, or attests another hash than its entry
// names, gives none, and neither does an entry with no index to name it by.
function limitFrom(entry: Record<string, unknown>): EntryTimeLimit | undefined {
  const { captureContentHash: hash, index: stampIndex } = entry
  if (typeof hash !== 'string' || typeof stampIndex !== 'number') return undefined
  const stamp = stampFor(entry, hash) ?? receiptStampFor(entry, hash)
  if (!stamp) return undefined
  const { stampedAt, tsaName } = stamp
  return { stampedAt, ...(tsaName === undefined ? {} : { tsaName }), stampIndex }
}

/**
 * The latest time a token in an earlier entry states, for each entry of ONE
 * chain that verified. The caller answers for both: a token in another member's
 * chain says nothing about this one, and a chain that did not verify links
 * nothing. The times are `toISOString` text, which sorts as time does.
 *
 * @returns The limits by entry, so a Capture's is read by its own entry and not
 *   by a Content Hash two Captures can share. An entry with no token before it
 *   is absent.
 */
export function entryTimeLimitsFromEntries<Entry extends Record<string, unknown>>(
  entries: ReadonlyArray<Entry>
): Map<Entry, EntryTimeLimit> {
  const limits = new Map<Entry, EntryTimeLimit>()
  let latest: EntryTimeLimit | undefined
  for (const entry of entries) {
    if (latest) limits.set(entry, latest)
    const limit = limitFrom(entry)
    if (limit && (!latest || limit.stampedAt > latest.stampedAt)) latest = limit
  }
  return limits
}
