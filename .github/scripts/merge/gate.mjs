#!/usr/bin/env node
// The merge-gate rule (ADR-0041).
//
// gate.mjs <owner/repo> <pr-number>
//   Reads the PR with the GH_TOKEN in the environment (read-only is enough), prints the verdict,
//   and exits 0 when the PR may merge, 1 when it may not, 2 when the facts cannot be read.
//
// gate.mjs --status <owner/repo> <head-sha> [pr-number]
//   Posts the verdict as the `merge-gate` commit status: `success` when every open PR with that
//   head may merge, `pending` otherwise, so a PR that is only waiting fails no workflow run. Exits
//   0 on either, and 2 when the facts cannot be read, with the status left pending, or when the
//   status cannot be posted. A fork PR may not count; see candidates.
import { execFileSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { liveIdentity, generationVerdict } from '../review-fleet/generation.mjs'
import { lastBaseChange, readThreads, secondFamily, secondFamilyReasons } from './second-family.mjs'

const AGENT_LABELS = ['agent-pr', 'agent-authored']

// Paths whose change reaches a release credential (ADR-0048): every workflow, since any job
// that names the paid-runs environment can read its secrets, and the scripts release.yml runs
// with the maintainer's tag token.
const CREDENTIAL_PATHS = [/^\.github\/workflows\//, /^\.github\/scripts\/release\//]

export function credentialFiles(files) {
  return files.filter((file) => CREDENTIAL_PATHS.some((path) => path.test(file)))
}

export { closedIssues } from './references.mjs'

// The code owner of every path, from the `*` line of CODEOWNERS.
export function maintainerOf(codeowners) {
  const line = codeowners.split('\n').find((l) => /^\*\s+@/.test(l.trim()))
  return line ? line.trim().split(/\s+/)[1].slice(1) : null
}

// The newest agent/pre-pass state posted by a trusted account; statuses arrive newest first.
export function trustedPrepass(statuses, trusted) {
  const mine = statuses.find(
    (s) => s.context === 'agent/pre-pass' && trusted.includes(s.creator?.login)
  )
  return mine ? mine.state : 'absent'
}

// The sign-off stamp merge-on-label.yml posts on the commit the maintainer labelled: the
// newest `merge/approved` status at head from the workflow token. A label carries no commit, so
// the stamp is what binds it to one.
export function approvalStamp(statuses) {
  const stamp = statuses.find(
    (s) => s.context === 'merge/approved' && s.creator?.login === 'github-actions[bot]'
  )
  return stamp ? stamp.state : 'absent'
}

// All readers require a dedicated workflow-token stamp for this exact head as well as the
// live label and its maintainer actor. Status payloads omit the SHA, so the trusted stamp
// description also names it. A sign-off never authorizes a review override.
export function breakGlassAuthorized(labels, statuses, labeler, maintainer, sha) {
  const stamp = statuses.find(
    (s) => s.context === 'merge/break-glass' && s.creator?.login === 'github-actions[bot]'
  )
  return (
    labels.includes('break-glass') &&
    labeler === maintainer &&
    stamp?.state === 'success' &&
    stamp.description === `Review override by ${maintainer} on ${sha}`
  )
}

// How the fleet's success begins when the review read only a stacked pull request's own change,
// the diff against its base branch (ADR-0057, decision 5). That review does not cover a merge
// into main; the fleet posts a success without this once main holds everything below the change.
export const STACKED_REVIEW = 'stacked change only: '

// The newest review/fleet state the machine account posted (ADR-0057). A success the fleet posted
// for a break-glass override is no review: this gate checks the label itself, so the override
// ends when the label is removed, even before the fleet replaces that status. A success for a
// stacked change only is not a review of what a merge into main lands.
export function fleetVerdict(statuses, machine) {
  const mine = statuses.find((s) => s.context === 'review/fleet' && s.creator?.login === machine)
  if (!mine) return 'absent'
  if (mine.state === 'success' && (mine.description ?? '').startsWith('break-glass ')) {
    return 'override'
  }
  if (mine.state === 'success' && (mine.description ?? '').startsWith(STACKED_REVIEW)) {
    return 'stacked'
  }
  return mine.state
}

// The label that asks the review fleet to read a PR (ADR-0057, amended 2026-12-02).
export const FLEET_LABEL = 'review:fleet'

// The PRs the review fleet reads: same-repository heads the maintainer or the machine opened,
// while they carry the request label. Forks and Dependabot get no fleet run, so requiring one
// would block them for good.
export function fleetCovers({ enabled, author, maintainer, machine, sameRepo, labels }) {
  return (
    enabled &&
    sameRepo &&
    labels.includes(FLEET_LABEL) &&
    (author === maintainer || author === machine)
  )
}

// The maintainer's effective review: the newest that approves, requests changes or was
// dismissed. A comment-only review changes nothing.
export function effectiveReview(reviews, maintainer) {
  const states = ['APPROVED', 'CHANGES_REQUESTED', 'DISMISSED']
  const mine = reviews.filter((r) => r.user === maintainer && states.includes(r.state))
  return mine[mine.length - 1] ?? null
}

export function decide(f) {
  const reasons = []
  if (f.labels.includes(FLEET_LABEL) && f.autoMerge !== false) {
    reasons.push('fleet review requires auto-merge off and a fresh maintainer merge action')
  }
  // The reviewer pre-pass stands in for the maintainer's attention on PRs the machine account
  // opened. A PR opened under the maintainer's account comes from a session the maintainer
  // watched, so its agent label alone does not demand one.
  const agent = hasAgentLabel(f.labels)
  if (agent && f.author === f.machine && f.prepass !== 'success') {
    reasons.push(`agent PR without a success agent/pre-pass at head (it is ${f.prepass})`)
  }
  const review = effectiveReview(f.reviews, f.maintainer)
  const approvedReview = review?.state === 'APPROVED' && review.commit === f.headSha
  // The label counts only with the stamp on this commit; the withdraw job removing the label
  // on push is a second line, not the one this rests on.
  const approvedLabel = f.labels.includes('approved') && f.approvalStamp === 'success'
  const signedOff = approvedReview || approvedLabel
  const needs = `needs an approving review from ${f.maintainer} on this commit, or the approved label applied by ${f.maintainer} while this commit was the head`
  // A PR the maintainer opened comes from a session the maintainer watched, as for the pre-pass.
  const credential = f.author === f.maintainer ? [] : credentialFiles(f.files)
  if (credential.length > 0 && !signedOff) {
    reasons.push(
      `changes ${credential.join(', ')}, which reach the release credentials, with no sign-off at head: ${needs}`
    )
  }
  if (f.fleetRequired && f.fleet !== 'success' && !f.breakGlass) {
    reasons.push(
      f.fleet === 'stacked'
        ? `review/fleet read only this change above its base branch: it counts once the base is main and the fleet has confirmed main holds everything below, or reviewed the head again, or ${f.maintainer} applies break-glass`
        : `review/fleet is ${f.fleet} at head: it must succeed, or ${f.maintainer} applies break-glass`
    )
  }
  // Every PR, whoever opened it (ADR-0067). break-glass stands in for this review too.
  if (!f.breakGlass) reasons.push(...secondFamilyReasons(f.secondFamily))
  return {
    pass: reasons.length === 0,
    agent,
    credential: credential.length > 0,
    signedOff,
    reasons
  }
}

export function lastLabeler(repo, n, name, events = readEvents(repo, n)) {
  const labeled = events.filter((e) => e.event === 'labeled' && e.label?.name === name)
  return labeled[labeled.length - 1]?.actor?.login ?? ''
}

export function readEvents(repo, n) {
  return api(`repos/${repo}/issues/${n}/events?per_page=100`)
}

export const hasAgentLabel = (labels) => labels.some((label) => AGENT_LABELS.includes(label))

// Every reader asks for a PR's whole event history, which outgrows Node's 1 MiB default.
function gh(args) {
  return execFileSync('gh', args, { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 })
}

function api(path) {
  return JSON.parse(gh(['api', '--paginate', '--slurp', path])).flat()
}

export const GATE_CONTEXT = 'merge-gate'
const JUDGING = 'Judging this commit'

// A status belongs to a commit, not a PR, so it may say success only when every open PR with
// that head passes: otherwise a second PR on the same commit would unlock the first. The event's
// own PR is added because the open list can lag a PR that was just opened. Anyone can open a fork
// PR on a commit, so forks do not count beside a PR into main from this repository: that PR
// is judged on the change a fork PR into main would merge, and only main requires the gate.
export function candidates(open, sha, extra, repo) {
  const byNumber = new Map(open.map((pr) => [pr.number, pr]))
  if (extra) byNumber.set(extra.number, extra)
  const here = [...byNumber.values()].filter((pr) => pr.state === 'open' && pr.head?.sha === sha)
  const own = here.filter((pr) => pr.head.repo?.full_name === repo)
  return own.some((pr) => pr.base?.ref === 'main') ? own : here
}

// The status the verdicts add up to. No verdict is not a pass: nothing was judged.
export function gateStatus(judged) {
  if (judged.length === 0) return { state: 'pending', description: 'No open PR has this head' }
  const blocked = judged.filter((j) => !j.verdict.pass)
  if (blocked.length === 0) return { state: 'success', description: 'May merge' }
  const reasons = blocked.flatMap((j) =>
    j.verdict.reasons.map((r) => (judged.length > 1 ? `#${j.number}: ${r}` : r))
  )
  // The statuses API refuses a description over 140 characters; the run log has the full text.
  return { state: 'pending', description: `Blocked: ${reasons.join('; ')}`.slice(0, 140) }
}

function readMaintainer() {
  const maintainer = maintainerOf(readFileSync('.github/CODEOWNERS', 'utf8'))
  if (!maintainer) throw new Error('CODEOWNERS names no owner for *')
  return maintainer
}

function readFacts(repo, pr) {
  const n = pr.number
  const headSha = pr.head.sha
  const labels = pr.labels.map((l) => l.name)
  const maintainer = readMaintainer()
  const machine = process.env.BIRDBRAIN_AGENT_GH_LOGIN || 'birdbrain-agent'
  const statuses = api(`repos/${repo}/commits/${headSha}/statuses?per_page=100`)
  const fleetRequired = fleetCovers({
    enabled: (process.env.REVIEW_FLEET_ENABLED ?? '').trim().toLowerCase() !== 'false',
    author: pr.user?.login,
    maintainer,
    machine,
    sameRepo: pr.head.repo?.full_name === repo,
    labels
  })
  const comments = api(`repos/${repo}/issues/${n}/comments?per_page=100`)
  const events = readEvents(repo, n)
  let fleet = fleetVerdict(statuses, machine)
  const status = statuses.find(
    (row) => row.context === 'review/fleet' && row.creator?.login === machine
  )
  if (
    fleetRequired &&
    fleet === 'success' &&
    (process.env.REVIEW_FLEET_GENERATIONS === 'true' ||
      /#issuecomment-/.test(status?.target_url ?? ''))
  ) {
    const identity = liveIdentity(pr, repo, {
      read: (path) => api(path)[0] ?? null,
      list: api,
      trusted: [maintainer, machine],
      comments
    })
    fleet = generationVerdict(status, comments, machine, identity)
  }
  // A rename names its old path too, so moving a file out of a credential path still counts.
  const files = api(`repos/${repo}/pulls/${n}/files?per_page=100`).flatMap((file) =>
    file.previous_filename ? [file.filename, file.previous_filename] : [file.filename]
  )
  return {
    headSha,
    author: pr.user?.login,
    machine,
    files,
    labels,
    maintainer,
    prepass: trustedPrepass(statuses, [maintainer, machine]),
    fleet,
    fleetRequired,
    secondFamily: secondFamily({
      headSha,
      body: pr.body,
      agent: hasAgentLabel(labels),
      baseChangedAt: lastBaseChange(events),
      comments,
      threads: readThreads(repo, n, gh),
      statuses,
      trusted: [maintainer, machine]
    }),
    autoMerge: pr.auto_merge === null ? false : pr.auto_merge ? true : null,
    breakGlass: breakGlassAuthorized(
      labels,
      statuses,
      lastLabeler(repo, n, 'break-glass', events),
      maintainer,
      headSha
    ),
    approvalStamp: approvalStamp(statuses),
    reviews: api(`repos/${repo}/pulls/${n}/reviews?per_page=100`).map((r) => ({
      state: r.state,
      user: r.user?.login,
      commit: r.commit_id
    }))
  }
}

function judge(repo, n) {
  const [pr] = api(`repos/${repo}/pulls/${n}`)
  const facts = readFacts(repo, pr)
  const verdict = decide(facts)
  console.log(
    `PR #${n} at ${facts.headSha.slice(0, 12)}: agent=${verdict.agent} credential=${verdict.credential}`
  )
  if (verdict.pass) console.log('merge-gate: pass')
  for (const r of verdict.reasons) console.log(`merge-gate: blocked: ${r}`)
  return { number: pr.number, headSha: facts.headSha, verdict }
}

function postGate(repo, sha, { state, description }) {
  const args = ['api', '-X', 'POST', `repos/${repo}/statuses/${sha}`]
  args.push('-f', `state=${state}`, '-f', `context=${GATE_CONTEXT}`)
  args.push('-f', `description=${description}`)
  if (process.env.RUN_URL) args.push('-f', `target_url=${process.env.RUN_URL}`)
  execFileSync('gh', args, { encoding: 'utf8' })
  console.log(`merge-gate: ${state} on ${sha.slice(0, 12)}: ${description}`)
}

function postVerdict(repo, sha, n) {
  // Before any read, so a crash leaves the commit pending instead of under an older success.
  postGate(repo, sha, { state: 'pending', description: JUDGING })
  const open = api(`repos/${repo}/pulls?state=open&per_page=100`)
  const extra = n ? api(`repos/${repo}/pulls/${n}`)[0] : null
  const judged = candidates(open, sha, extra, repo).map((pr) => judge(repo, pr.number))
  // A PR that moved between the list and its own read was judged on another commit, and its own
  // event judges it there. The PRs still on this one need the verdict.
  postGate(repo, sha, gateStatus(judged.filter((j) => j.headSha === sha)))
}

function main(argv) {
  const status = argv[0] === '--status'
  const [repo, target, n] = status ? argv.slice(1) : argv
  if (
    !repo ||
    !target ||
    (status && !/^[0-9a-f]{40}$/.test(target)) ||
    (n && !/^\d+$/.test(n)) ||
    (!status && n)
  ) {
    console.error(
      'usage: gate.mjs <owner/repo> <pr-number> | gate.mjs --status <owner/repo> <head-sha> [pr-number]'
    )
    process.exit(2)
  }
  try {
    if (status) return postVerdict(repo, target, n)
    process.exitCode = judge(repo, target).verdict.pass ? 0 : 1
  } catch (err) {
    const what = status ? 'cannot read the facts or post the status' : 'cannot read the facts'
    console.error(`merge-gate: ${what}: ${err.message}`)
    process.exitCode = 2
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) main(process.argv.slice(2))
