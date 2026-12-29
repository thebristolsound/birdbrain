// Compares what the two copies hold. It finds work that one copy has and the other lacks; work that
// never got saved, or that both copies lost, looks equal here. A part that could not be read is a
// problem of its own and never counts as a match. An empty Manifest (no entries) is one of those,
// because the app calls an empty chain valid.

const PARTS = ['caseId', 'captures', 'notes', 'comments', 'entries', 'chain']

/** What a clean comparison covers, for the message that reports one. */
export const COMPARED = 'captures, notes, tags and comments'

const captureLine = (c) => `${c.title} (${c.url}) tags [${[...c.tags].sort().join(', ')}]`
const noteLine = (n) => JSON.stringify([n.title, n.body, n.captureId ?? null])
const commentLine = (c) => JSON.stringify([c.body, c.captureId])

function compareRows(kind, line, [a, b], problems) {
  const inB = new Map(b[kind].map((row) => [row.id, row]))
  for (const row of a[kind]) {
    const other = inB.get(row.id)
    inB.delete(row.id)
    if (!other) problems.push(`only ${a.name} has ${kind} ${row.id}: ${line(row)}`)
    else if (line(row) !== line(other)) {
      problems.push(`${kind} ${row.id} differs. ${a.name}: ${line(row)}. ${b.name}: ${line(other)}`)
    }
  }
  for (const row of inB.values()) {
    problems.push(`only ${b.name} has ${kind} ${row.id}: ${line(row)}`)
  }
}

/** The problems between two copies of one Shared Case, as sentences. Empty means they agree. */
export function compareCopies(a, b) {
  const problems = []
  for (const copy of [a, b]) {
    if (copy.error) problems.push(`${copy.name} could not be read: ${copy.error}`)
    const missing = PARTS.filter((part) => !copy[part])
    if (missing.length > 0) problems.push(`${copy.name} returned no ${missing.join(' or ')}`)
  }
  if (problems.length > 0) return problems
  if (a.caseId !== b.caseId) problems.push('the copies hold two different Cases')
  for (const copy of [a, b]) {
    if (copy.captures.length === 0) problems.push(`${copy.name} holds no captures`)
    for (const c of copy.captures) {
      if (c.status !== 'verified') problems.push(`${copy.name}: ${c.title} reads ${c.status}`)
    }
    if (copy.chain.valid !== true) problems.push(`${copy.name}'s own Manifest chain is not valid`)
  }
  compareRows('captures', captureLine, [a, b], problems)
  compareRows('notes', noteLine, [a, b], problems)
  compareRows('comments', commentLine, [a, b], problems)
  return problems
}
