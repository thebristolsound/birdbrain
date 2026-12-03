// One authenticated head-level journal survives replacement of generation reports.
import { createHash } from 'node:crypto'

export const LEDGER_MARK = 'review-fleet:attempts:v1'
const SHA = /^[a-f0-9]{40}$/
const RUN = /^[1-9]\d*$/
const digest = (value) => createHash('sha256').update(JSON.stringify(value)).digest('hex')

export function validateLedger(value, identity) {
  if (
    !/^[\w.-]+\/[\w.-]+$/.test(identity?.repo ?? '') ||
    !Number.isSafeInteger(identity?.pr) ||
    identity.pr < 1 ||
    value?.schemaVersion !== 1 ||
    value.repo !== identity.repo ||
    value.pr !== identity.pr ||
    value.head !== identity.head ||
    !SHA.test(value.head) ||
    !Array.isArray(value.starts) ||
    value.starts.length > 3
  )
    throw new Error('verification allocation is unknown')
  const seen = new Set()
  for (const start of value.starts) {
    const key = `${start?.runId}/${start?.runAttempt}`
    if (
      !RUN.test(start?.runId ?? '') ||
      !Number.isSafeInteger(start.runAttempt) ||
      start.runAttempt < 1 ||
      typeof start.startedAt !== 'string' ||
      !Number.isFinite(Date.parse(start.startedAt)) ||
      typeof start.generation !== 'string' ||
      !start.generation.trim() ||
      !/^[a-f0-9]{64}$/.test(start.findingsDigest ?? '') ||
      seen.has(key)
    ) {
      throw new Error('verification allocation is unknown')
    }
    seen.add(key)
  }
  return value
}

export function ledgerBody(ledger) {
  return `Verification starts for ${ledger.repo}#${ledger.pr} at ${ledger.head}.\n\n<!-- ${LEDGER_MARK} ${JSON.stringify(ledger)} -->`
}

export function isLedgerRecord(body) {
  const marker = `<!-- ${LEDGER_MARK} `
  const last = String(body).trimEnd().split(/\r?\n/).pop()
  if (!last.startsWith(marker) || !last.endsWith(' -->')) return false
  try {
    const ledger = JSON.parse(last.slice(marker.length, -4))
    validateLedger(ledger, ledger)
    return body === ledgerBody(ledger)
  } catch {
    return false
  }
}

export function readLedger(comments, machine, identity) {
  const found = []
  for (const comment of comments) {
    if (comment?.user?.login !== machine || !(comment.body ?? '').includes(LEDGER_MARK)) continue
    const last = comment.body.trimEnd().split(/\r?\n/).pop()
    const marker = `<!-- ${LEDGER_MARK} `
    if (!last.startsWith(marker) || !last.endsWith(' -->')) {
      if (
        !comment.body.startsWith(
          `Verification starts for ${identity.repo}#${identity.pr} at ${identity.head}.\n`
        )
      )
        continue
      throw new Error('verification ledger is malformed')
    }
    let ledger
    try {
      ledger = JSON.parse(last.slice(marker.length, -4))
    } catch {
      throw new Error('verification ledger is malformed')
    }
    if (ledger.head !== identity.head) continue
    if (!Number.isSafeInteger(comment.id) || comment.id < 1)
      throw new Error('missing ledger identity')
    found.push({ id: comment.id, ledger: validateLedger(ledger, identity) })
  }
  if (found.length > 1) throw new Error('duplicate verification ledgers')
  return found[0] ?? null
}

export function newLedger(identity) {
  const ledger = { schemaVersion: 1, ...identity, starts: [] }
  return validateLedger(ledger, identity)
}

// A successful write alone is insufficient: no paid action precedes exact authenticated read-back.
export function reserveVerification({
  found,
  identity,
  generation,
  findings,
  runId,
  runAttempt,
  now,
  write,
  read
}) {
  if (!found)
    throw new Error('verification allocation is unknown; use a new commit or maintainer override')
  const ledger = validateLedger(found.ledger, identity)
  if (ledger.starts.length >= 3) throw new Error('verification starts exhausted at this head')
  if (!Array.isArray(findings) || !findings.length) throw new Error('missing verification findings')
  const started = {
    runId,
    runAttempt,
    generation,
    startedAt: now,
    findingsDigest: digest(findings)
  }
  const next = validateLedger({ ...ledger, starts: [...ledger.starts, started] }, identity)
  write(found.id, ledgerBody(next))
  const saved = read()
  if (saved?.id !== found.id || JSON.stringify(saved.ledger) !== JSON.stringify(next)) {
    throw new Error('verification ledger start could not be read back')
  }
  return { ledger: next, start: started }
}
