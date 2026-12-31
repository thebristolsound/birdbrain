import { listedServiceOf } from '@shared/verify/timestampToken'
import { receiptStampFor, stampFor } from '@shared/verify/trustedTime'
import type { TsaService } from '@shared/verify/tsaServices'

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

/** A time one token states, and where the token is. */
export interface StatedTime {
  // ISO 8601 of the time the token states, never the `timestamp` of an entry,
  // which is the computer's clock.
  stampedAt: string
  tsaName?: string
  // Index of the entry that holds the token.
  stampIndex: number
}

export interface EntryTimeLimit extends StatedTime {
  // Present where two or more services stamped one entry (#587): that entry, and
  // the time each states, in chain order. The fields above are the earliest.
  group?: { targetIndex: number; times: StatedTime[] }
}

export interface ReadStamp {
  time: StatedTime
  /** The listed service the token names, which is the token's own statement. */
  service?: TsaService
}

// What one stamp gives the entries after it. A stamp over content and one over an
// entry both count, and so does the stamp of an Exhibit deleted since: what the token
// attests does not matter to a later entry, only that the token existed. A token that
// does not parse, or attests another hash than its entry names, gives none, and
// neither does an entry with no index to name it by.
export function readStamp(entry: Record<string, unknown>): ReadStamp | undefined {
  const { captureContentHash: hash, index: stampIndex, tsaToken } = entry
  if (typeof hash !== 'string' || typeof stampIndex !== 'number') return undefined
  const stamp = stampFor(entry, hash) ?? receiptStampFor(entry, hash)
  if (!stamp || typeof tsaToken !== 'string') return undefined
  const { stampedAt, tsaName } = stamp
  const service = listedServiceOf(Buffer.from(tsaToken, 'base64'))
  return {
    time: { stampedAt, ...(tsaName === undefined ? {} : { tsaName }), stampIndex },
    ...(service ? { service } : {})
  }
}

// The stamps of several listed services over one entry, at most one of each: its
// first. They say when the same bytes existed, so the earliest is the one an entry
// after them can rely on, and one fast clock does not set the limit.
interface Group {
  targetIndex: number
  byService: Map<string, StatedTime>
}

const laterOf = (
  one: EntryTimeLimit | undefined,
  other: EntryTimeLimit | undefined
): EntryTimeLimit | undefined => {
  if (!one || !other) return one ?? other
  if (one.stampedAt !== other.stampedAt) return one.stampedAt > other.stampedAt ? one : other
  return one.stampIndex <= other.stampIndex ? one : other
}

function limitOf({ targetIndex, byService }: Group): EntryTimeLimit {
  const times = [...byService.values()]
  const earliest = times.reduce((a, b) => (b.stampedAt < a.stampedAt ? b : a))
  return times.length > 1 ? { ...earliest, group: { targetIndex, times } } : earliest
}

/**
 * The latest time a token in an earlier entry states, for each entry of ONE
 * chain that verified. The caller answers for both: a token in another member's
 * chain says nothing about this one, and a chain that did not verify links
 * nothing. The times are `toISOString` text, which sorts as time does.
 *
 * Stamps of several listed services over one entry count as one, by the earliest
 * (#587). A token of an unlisted service stands alone and joins no such group, so a
 * forged one never lowers the limit, and so does a second token of one service.
 *
 * @returns The limits by entry, so a Capture's is read by its own entry and not
 *   by a Content Hash two Captures can share. An entry with no token before it
 *   is absent.
 */
export function entryTimeLimitsFromEntries<Entry extends Record<string, unknown>>(
  entries: ReadonlyArray<Entry>
): Map<Entry, EntryTimeLimit> {
  const limits = new Map<Entry, EntryTimeLimit>()
  const indexByHash = new Map<unknown, number>()
  const groups = new Map<number, Group>()
  let single: EntryTimeLimit | undefined
  let grouped: EntryTimeLimit | undefined
  for (const entry of entries) {
    const limit = laterOf(single, grouped)
    if (limit) limits.set(entry, limit)
    const read = readStamp(entry)
    if (read) {
      const { time, service } = read
      const targetIndex =
        entry.subject === 'entry' ? indexByHash.get(entry.captureContentHash) : undefined
      const group = targetIndex === undefined ? undefined : groups.get(targetIndex)
      if (!service || targetIndex === undefined || group?.byService.has(service.name)) {
        single = laterOf(single, time)
      } else {
        if (group) group.byService.set(service.name, time)
        else groups.set(targetIndex, { targetIndex, byService: new Map([[service.name, time]]) })
        // A token that joins a group can make it earlier, so every group is read again.
        grouped = [...groups.values()]
          .map(limitOf)
          .reduce<EntryTimeLimit | undefined>(laterOf, undefined)
      }
    }
    if (typeof entry.index === 'number') indexByHash.set(entry.entryHash, entry.index)
  }
  return limits
}
