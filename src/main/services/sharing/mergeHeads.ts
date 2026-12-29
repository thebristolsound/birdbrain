import type { ManifestEntry } from '@shared/schemas'
import type { CaseMember } from '@shared/types'
import { acceptedHeadBefore, verifyManifestChainText } from '@shared/verify'
import { readMemberChainText } from '@main/services/manifest'
import { storedEntries } from '@main/services/sharing/entryAcceptance'
import { currentSegment } from '@main/services/sharing/rosterCache'

// Which heads a `merge` names, and when a sync session owes one (#2769). A session used to sign
// one whenever a chain advanced, and the other members received that `merge` as an advance and
// signed their own, so a Case with two copies open never settled.

export type MergeHead = Extract<ManifestEntry, { type: 'merge' }>['heads'][number]

export interface HeldChain {
  installationId: string
  // The member's chain as this replica stores it, in chain order.
  entries: ManifestEntry[]
  // Whether the stored chain verifies under the member's key. Asked only before a head is signed
  // for, since it costs one signature check per entry.
  verifies: () => boolean
  // The last index that may be named, for a revoked member: the head the Owner merged before
  // the revocation. The walk accepts nothing past it, so naming more is a merge-head-mismatch.
  bound?: number
}

// An entry that only records a receipt: a `merge`, or the receipt stamp over one. Answering it
// with a `merge` would give the other members one more to answer.
const recordsReceipt = (entry: ManifestEntry): boolean =>
  entry.type === 'merge' || (entry.type === 'timestamp' && entry.subject === 'entry')

/**
 * A member's chain read from this replica's disk.
 *
 * The session that stored it verified it, but the file can have been damaged or edited since. A
 * `merge` naming what the member never sent would stay wrong after the file is repaired, so the
 * chain is verified again before it is signed for.
 */
export function heldChain(
  caseDir: string,
  { installationId, publicKeyPem }: CaseMember,
  bound?: number
): HeldChain {
  const jsonl = readMemberChainText(caseDir, installationId)
  return {
    installationId,
    entries: storedEntries(Buffer.from(jsonl)),
    verifies: () => verifyManifestChainText(jsonl, { publicKeyPem }).valid,
    bound
  }
}

/**
 * The head of a held chain, when it is past the last one a `merge` of the own chain names and the
 * chain verifies.
 *
 * Only `merge` entries of the own chain's current segment count: the ones before its last
 * `import` name chains of the source Case, which may belong to the same members.
 */
export function unmergedHead(ownEntries: ManifestEntry[], chain: HeldChain): MergeHead | undefined {
  const pending = unmerged(currentSegment(ownEntries), chain)
  return pending && chain.verifies() ? pending.head : undefined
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
 * first, because the Sync card names the first head as the sender. A chain that does not verify is
 * left out.
 */
export function owedMergeHeads(ownEntries: ManifestEntry[], chains: HeldChain[]): MergeHead[] {
  const ownSegment = currentSegment(ownEntries)
  const moved = chains.flatMap((chain) => {
    const pending = unmerged(ownSegment, chain)
    return pending ? [{ ...pending, chain }] : []
  })
  const due = moved.filter(({ owesMerge, chain }) => owesMerge && chain.verifies())
  if (due.length === 0) return []
  const receipts = moved.filter(({ owesMerge, chain }) => !owesMerge && chain.verifies())
  return [...due, ...receipts].map(({ head }) => head)
}
