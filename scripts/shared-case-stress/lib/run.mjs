// One stress run over copies that are already running: share a Case, walk, settle, compare.
//
// A copy is an object with `code` (its Member Code), `api(method, ...args)`, `capture(caseId,
// slug)`, `killAndRestart(delayMs)`, `verifyExport(caseId)` and `damageCapture(caseId, captureId)`.
// app.mjs makes them from the built app; the unit tests make them in memory.

import { checkRun } from './check.mjs'
import { createModel, forkModel, seededRandom } from './model.mjs'
import { isRefused, settle } from './settle.mjs'
import { readView } from './view.mjs'
import { createWalk } from './walk.mjs'

const wait = (ms) => new Promise((done) => setTimeout(done, ms))

async function pendingJoin(owner, caseId, { attempts = 100, everyMs = 100 } = {}) {
  for (let attempt = 0; attempt < attempts; attempt++) {
    const [request] = (await owner.api('sharing.getMembers', caseId)).pendingJoins
    if (request) return request
    await wait(everyMs)
  }
  throw new Error('the Owner never saw the join request')
}

async function shareCase([owner, ...members]) {
  const { id: caseId } = await owner.api('cases.create', { name: 'Stress test' })
  for (const member of members) {
    const { invite } = await owner.api('sharing.createInvite', caseId, owner.code)
    const joining = member.api('sharing.join', invite)
    // Awaited below. Handled here too, so a refusal while the Owner is polled is reported by that
    // await and not as an unhandled rejection.
    joining.catch(() => {})
    const { requestId } = await Promise.race([
      pendingJoin(owner, caseId),
      joining.then(() => pendingJoin(owner, caseId, { attempts: 1 }))
    ])
    await owner.api('sharing.approveJoin', caseId, requestId, member.code)
    await joining
  }
  return caseId
}

const describeOutcomes = (last) =>
  last.map(({ code, outcomes }) => `${code} ${JSON.stringify(outcomes)}`).join('; ')

async function entryCounts(copies, caseId) {
  const counts = await Promise.all(
    copies.map(async (copy) => (await copy.api('manifest.snapshot', caseId)).entries.length)
  )
  return counts.reduce((sum, count) => sum + count, 0)
}

// Proves on this very run that the checker is not blind: changes a stored Capture's bytes and
// deletes a note on one copy behind the model's back, then asks whether both are reported there,
// and nothing on the other copies.
async function selfTest({ target, replicas, caseId, expectedCopies }) {
  const { model } = replicas.find(({ copy }) => copy === target)
  const [captureId] = model.captures.keys()
  const own = [...model.notes].find(([, note]) => note.by === target.code)
  if (!captureId || !own) return ['the self-test found no capture or note of its own to damage']
  const [noteId, note] = own
  await target.damageCapture(caseId, captureId)
  await target.api('notes.delete', noteId)
  const damaged = { model, view: await readView(target, caseId) }
  const seen = checkRun({
    expectedCopies,
    replicas: replicas.map((replica) => (replica.copy === target ? damaged : replica))
  })
  const { slug } = model.captures.get(captureId)
  const expected = {
    'the changed capture': `${target.code} reads capture ${JSON.stringify(slug)}`,
    'the deleted note': `${target.code} is missing note ${JSON.stringify(note.title)}`,
    'the package made from the changed capture': `${target.code} exports an Evidence Package`
  }
  return [
    ...Object.entries(expected)
      .filter(([, start]) => !seen.some((problem) => problem.startsWith(start)))
      .map(([what]) => `the checker did not report ${what}`),
    ...seen
      .filter((problem) => !Object.values(expected).some((start) => problem.startsWith(start)))
      .map((problem) => `the checker also reported: ${problem}`)
  ]
}

export async function stress({ copies, options, record = () => {}, log = () => {} }) {
  const problems = []
  const counts = {}
  const tally = (entry) => {
    if (entry.outcome === 'done') counts[entry.action] = (counts[entry.action] ?? 0) + 1
    if (entry.outcome === 'refused')
      problems.push(`${entry.copy} was refused a ${entry.action}: ${entry.detail}`)
    record(entry)
  }

  const caseId = await shareCase(copies)
  log(`${copies.length} copies share one Case`)

  const shared = createModel()
  const models = new Map(copies.map((copy) => [copy, shared]))
  const modelOf = (copy) => models.get(copy)
  const random = seededRandom(options.seed)
  const walk = createWalk({ caseId, random, record: tally })
  const sync = (copy) => copy.api('sharing.syncNow', caseId)
  let syncing = copies

  const settleOrReport = async (when) => {
    const result = await settle(syncing, sync)
    if (!result.quiet)
      problems.push(
        `the copies were still fetching after ${result.rounds} sync rounds ${when}: ` +
          describeOutcomes(result.last)
      )
    return result
  }

  // Every copy starts with something of its own, so the smallest walk still compares both kinds.
  for (const copy of copies)
    for (const action of ['capture', 'note']) await walk.act(copy, shared, action)

  const revokeAt = options.revoke ? Math.floor(options.steps / 2) : -1
  const revoked = options.revoke ? copies.at(-1) : undefined
  for (let step = 0; step < options.steps; step++) {
    if (step === revokeAt) {
      // Settled first: which of a member's unsent writes got out before its revocation depends on
      // timing, so no model could say what the others should hold.
      await settleOrReport('before the revocation')
      const { installationId } = await revoked.api('sharing.getMembers', caseId)
      await copies[0].api('sharing.revoke', caseId, installationId)
      models.set(revoked, forkModel(shared))
      syncing = copies.filter((copy) => copy !== revoked)
      // Told now, for the same reason: a member that has not heard yet still takes its writes.
      for (const copy of syncing) await sync(copy)
      log(`${revoked.code} is revoked`)
    }
    await walk.step(copies, modelOf, options.kill)
  }
  log(`walk done: ${JSON.stringify(counts)}`)

  const settled = await settleOrReport('at the end')
  if (revoked) {
    const outcomes = await sync(revoked)
    if (!outcomes.every(isRefused))
      problems.push(`${revoked.code} still syncs after its revocation: ${JSON.stringify(outcomes)}`)
  }

  const before = await entryCounts(syncing, caseId)
  const idleRounds = 2
  for (let round = 0; round < idleRounds; round++) for (const copy of syncing) await sync(copy)
  const idleEntries = (await entryCounts(syncing, caseId)) - before

  const replicas = await Promise.all(
    copies.map(async (copy) => ({
      copy,
      model: modelOf(copy),
      view: await readView(copy, caseId)
    }))
  )
  problems.push(...checkRun({ expectedCopies: copies.length, replicas }))
  log('replicas compared')

  let selfTestProblems
  if (options.selfTest && problems.length === 0) {
    selfTestProblems = await selfTest({
      target: syncing.at(-1),
      replicas,
      caseId,
      expectedCopies: copies.length
    })
    problems.push(...selfTestProblems.map((problem) => `self-test: ${problem}`))
  }

  return {
    problems,
    counts,
    settledAfterRounds: settled.quiet ? settled.rounds : null,
    idleEntries,
    idleRounds,
    selfTest: selfTestProblems === undefined ? 'not run' : problems.length ? 'failed' : 'passed',
    copies: replicas.map(({ view }) => ({
      code: view.code,
      captures: view.captures.length,
      notes: view.notes.length,
      pins: view.pins.length,
      entries: view.entries
    }))
  }
}
