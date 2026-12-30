import { timesFarApart } from '@shared/trustedTimeDisclosure'
import { readStamp, type ReadStamp } from '@shared/verify/entryTimeLimits'

// What the package verifier says of each token over a Manifest Entry beside the
// others (verify-core, #587). Several services can stamp one entry, and a later token
// can contradict an earlier one. Notes alone: no time fails a package, because a late
// request and a wrong clock look the same as a forged time from here.
//
// STRUCTURAL, like the rules it reads with: no signature is checked, so a time never
// "counts" here. `verify.sh` says which tokens verify, and it compares no times.

/** A token that holds, and the entry it stamps. */
export interface EntryStamp {
  index: number
  anchoredIndex: number
  tsaName?: string
  stampedAt: string
}

export interface StampWords {
  /** The time and who states it, for the head of the row. */
  stated: string
  /** What the other tokens of the chain add, for its end. Empty for most rows. */
  notes: string
}

// A name is the token's own statement, and a line feed in it could start a line of the
// report with words of the forger's.
const printed = (name: string): string => name.replace(/\p{Cc}/gu, '?')

function nameOf({ time, service }: ReadStamp): string {
  if (service) return printed(time.tsaName ?? service.name)
  return time.tsaName
    ? `a service this verifier does not confirm (${printed(time.tsaName)})`
    : 'a service its token does not name'
}

function statedBy(stamp: ReadStamp): string {
  const { time, service } = stamp
  if (service) return `rfc3161 per ${nameOf(stamp)} at ${time.stampedAt}`
  const named = time.tsaName
    ? `the token names ${printed(time.tsaName)}, which this verifier does not confirm`
    : 'the token names no service'
  return `rfc3161 at ${time.stampedAt}; ${named}`
}

// Where this token stands among those over one entry, in chain order.
function standing(stamp: ReadStamp, over: readonly ReadStamp[]): string {
  if (over.length < 2) return ''
  if (!stamp.service) return '; not fully checked, so its time does not count'
  const listed = over.filter(({ service }) => service)
  const earliest = listed.reduce((a, b) => (b.time.stampedAt < a.time.stampedAt ? b : a))
  if (stamp !== earliest) {
    const claim = earliest.time.stampedAt < stamp.time.stampedAt ? 'an earlier' : 'the same'
    return `; the token at index ${earliest.time.stampIndex} states ${claim} time`
  }
  const which =
    listed.length > 1
      ? `the earliest of the ${listed.length} times stated over this entry`
      : 'the one time over this entry by a service this verifier knows'
  return `; ${which}; it counts only once \`verify.sh\` verifies this token`
}

/**
 * Words the tokens over the entries of ONE chain that verified. `stamps` are those
 * whose tokens hold, from `chainAnchorsFromEntries`.
 *
 * @returns The words by the index of the entry that holds the token.
 */
export function entryStampWords(
  entries: ReadonlyArray<Record<string, unknown>>,
  stamps: ReadonlyArray<EntryStamp>
): Map<number, StampWords> {
  const readAt = new Map<number, ReadStamp>()
  // For each entry, the latest time a token held before it states.
  const latestBefore = new Map<number, ReadStamp>()
  let latest: ReadStamp | undefined
  for (const entry of entries) {
    if (latest && typeof entry.index === 'number') latestBefore.set(entry.index, latest)
    const read = readStamp(entry)
    if (!read) continue
    readAt.set(read.time.stampIndex, read)
    if (!latest || read.time.stampedAt > latest.time.stampedAt) latest = read
  }

  const overEntry = new Map<number, ReadStamp[]>()
  for (const { index, anchoredIndex } of stamps) {
    const read = readAt.get(index)
    if (read) overEntry.set(anchoredIndex, [...(overEntry.get(anchoredIndex) ?? []), read])
  }

  const words = new Map<number, StampWords>()
  for (const [anchoredIndex, over] of overEntry) {
    const spread = timesFarApart(over.map(({ time }) => time.stampedAt))
    const earlier = latestBefore.get(anchoredIndex)
    over.forEach((stamp, position) => {
      const { stampedAt, stampIndex } = stamp.time
      const sentences: string[] = []
      if (spread && position === 0) {
        sentences.push(
          'The times over this entry differ by more than five minutes. A late request also gives this.'
        )
      }
      if (
        earlier &&
        stampedAt < earlier.time.stampedAt &&
        timesFarApart([stampedAt, earlier.time.stampedAt])
      ) {
        sentences.push(
          `Note: ${nameOf(stamp)} states ${stampedAt}, but the token at index ` +
            `${earlier.time.stampIndex}, which was already in the chain, states ` +
            `${earlier.time.stampedAt} per ${nameOf(earlier)}. One of the two is wrong. ` +
            'This does not fail the package.'
        )
      }
      words.set(stampIndex, {
        stated: statedBy(stamp),
        notes: standing(stamp, over) + sentences.map((sentence) => `. ${sentence}`).join('')
      })
    })
  }
  return words
}
