// Runs sync rounds until no copy has anything left to fetch.

// `entries` is left out: with two or more copies open, each round signs a `merge` entry that the
// others then fetch, so an otherwise idle Case never reaches zero new entries (#2769).
const nothingReceived = (outcome) => outcome.rowsApplied === 0 && outcome.blobs === 0

const nothingFetched = (outcome) =>
  outcome.outcome === 'synced' && nothingReceived(outcome) && outcome.errors === 0

/**
 * Whether every other member answered one copy's sync and turned it away. The app calls a session
 * the other side ended `synced` too, with that ending counted under `errors` and nothing received.
 * A member that was not reached, or not asked, turned nobody away.
 */
export function isTurnedAway(outcomes, expectedPeers) {
  return (
    outcomes.length === expectedPeers &&
    outcomes.every(
      (outcome) =>
        outcome.outcome === 'synced' &&
        outcome.errors > 0 &&
        outcome.entries === 0 &&
        nothingReceived(outcome)
    )
  )
}

/** Whether one copy reached every other member and fetched nothing. */
export function isQuiet(outcomes, expectedPeers) {
  return outcomes.length === expectedPeers && outcomes.every(nothingFetched)
}

/**
 * Syncs each copy in turn until a whole round is quiet. Every copy pulls from every other one, so
 * two rounds are enough when nothing is wrong; the limit is there to end a run that never settles.
 */
export async function settle(copies, sync, { maxRounds = 6 } = {}) {
  let last = []
  for (let round = 1; round <= maxRounds; round++) {
    last = []
    for (const copy of copies) last.push({ code: copy.code, outcomes: await sync(copy) })
    if (last.every(({ outcomes }) => isQuiet(outcomes, copies.length - 1)))
      return { quiet: true, rounds: round, last }
  }
  return { quiet: false, rounds: maxRounds, last }
}
