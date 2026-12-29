// What the copies were told to do and accepted: the content every replica of the Shared Case must
// end up with. The runner records a write here only after the app says it took it, so anything a
// replica then lacks was lost.

/** One seeded stream of choices (mulberry32), so a seed repeats the walk's random choices. */
export function seededRandom(seed) {
  let state = seed >>> 0
  return () => {
    state = (state + 0x6d2b79f5) | 0
    let mixed = Math.imul(state ^ (state >>> 15), 1 | state)
    mixed = (mixed + Math.imul(mixed ^ (mixed >>> 7), 61 | mixed)) ^ mixed
    return ((mixed ^ (mixed >>> 14)) >>> 0) / 4294967296
  }
}

export function createModel() {
  return {
    // capture id -> { slug, by }
    captures: new Map(),
    // note id -> { title, body, by }
    notes: new Map(),
    // capture id -> Set of tag names
    tags: new Map(),
    // pin id -> { captureId, body, by }
    pins: new Map()
  }
}

/**
 * A second model that starts from the same content. A member the Owner revokes keeps its replica
 * and can still write to it, while its writes reach nobody and nobody's reach it, so from that
 * moment its replica is held to a model of its own.
 */
export function forkModel(model) {
  const copyRows = (rows) => new Map([...rows].map(([id, row]) => [id, { ...row }]))
  return {
    captures: copyRows(model.captures),
    notes: copyRows(model.notes),
    tags: new Map([...model.tags].map(([id, names]) => [id, new Set(names)])),
    pins: copyRows(model.pins)
  }
}
