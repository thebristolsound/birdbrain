import type { ManifestEntry } from '@shared/schemas'
import { acceptedHeadBefore } from '@shared/verify'
import { currentSegment } from '@main/services/sharing/rosterCache'

// Which heads a `merge` names, and when a sync session owes one (#2769). A session used to sign
// one whenever a chain advanced, and the other members received that `merge` as an advance and
// signed their own, so a Case with two copies open never settled.

export type MergeHead = Extract<ManifestEntry, { type: 'merge' }>['heads'][number]

export interface HeldChain {
  installationId: string
  // The member's chain as this replica stores it, in chain order.
  entries: ManifestEntry[]
  // The last index that may be named, for a revoked member: the head the Owner merged before
  // the revocation. The walk accepts nothing past it, so naming more is a merge-head-mismatch.
  bound?: number
}

// An entry that only records a receipt: a `merge`, or the receipt stamp over one. Answering it
// with a `merge` would give the other members one more to answer.
const recordsReceipt = (entry: ManifestEntry): boolean =>
  entry.type === 'merge' || (entry.type === 'timestamp' && entry.subject === 'entry')

/**
 * The head of a held chain, when it is past the last one a `merge` of the own chain names.
 *
 * Only `merge` entries of the own chain's current segment count: the ones before its last
 * `import` name chains of the source Case, which may belong to the same members.
 */
export function unmergedHead(ownEntries: ManifestEntry[], chain: HeldChain): MergeHead | undefined {
  return unmerged(currentSegment(ownEntries), chain)?.head
}

function unmerged(
  ownSegment: ManifestEntry[],
  { installationId, entries, bound = Number.POSITIVE_INFINITY }: HeldChain
): { head: MergeHead; owesMerge: boolean } | undefined {
  const named = acceptedHeadBefore(ownSegment, Number.POSITIVE_INFINITY, installationId) ?? -1
  const pending = entries.filter(({ index }) => index > named && index <= bound)
  const last = pending.at(-1)
  if (last === undefined) return undefined
  const { index, entryHash } = last
  return {
    head: { installationId, index, entryHash, entriesReceived: pending.length },
    owesMerge: !pending.every(recordsReceipt)
  }
}

/**
 * The heads of the `merge` a session owes, or none when nothing but receipts is unmerged.
 *
 * It is read from the chains as stored, not from what this session received, so entries that a
 * killed session stored without a `merge` get theirs in the next one. The `merge` names every
 * chain that moved, those that hold only new receipts included. The chains that made it due come
 * first, because the Sync card names the first head as the sender.
 */
export function owedMergeHeads(ownEntries: ManifestEntry[], chains: HeldChain[]): MergeHead[] {
  const ownSegment = currentSegment(ownEntries)
  const moved = chains.flatMap((chain) => unmerged(ownSegment, chain) ?? [])
  const due = moved.filter(({ owesMerge }) => owesMerge)
  if (due.length === 0) return []
  return [...due, ...moved.filter(({ owesMerge }) => !owesMerge)].map(({ head }) => head)
}
