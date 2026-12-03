import { createHash } from 'node:crypto'
import { Buffer } from 'node:buffer'
import { writeFileSync } from 'node:fs'
import { pathToFileURL } from 'node:url'
import { createGh } from '../repo-health/lib/gh.mjs'

const REPO = 'thebristolsound/birdbrain'
const named = (labels) => labels.map((label) => label.name)

export function collectPlanning(read, repo = REPO) {
  if (!/^[\w.-]+\/[\w.-]+$/.test(repo)) throw new Error('invalid repository')
  const pages = (endpoint, ceiling = 32 * 1024 * 1024) => {
    const all = []
    let bytes = 0
    for (let page = 1; page <= 20; page++) {
      const rows = read([
        `${endpoint}${endpoint.includes('?') ? '&' : '?'}per_page=100&page=${page}`
      ])
      if (!Array.isArray(rows)) throw new Error(`incomplete list: ${endpoint}`)
      bytes += Buffer.byteLength(JSON.stringify(rows))
      if (bytes > ceiling) throw new Error(`list exceeds its byte ceiling: ${endpoint}`)
      all.push(...rows)
      if (rows.length < 100) return all
    }
    throw new Error(`pagination ceiling: ${endpoint}`)
  }
  const pulls = pages(`repos/${repo}/pulls?state=open`)
  const claimed = new Set(pulls.map((pr) => Number(/^agent\/(\d+)-/.exec(pr.head?.ref)?.[1])))
  const issues = pages(`repos/${repo}/issues?state=open`).filter((row) => !row.pull_request)
  const snapshot = {
    schemaVersion: 1,
    repo,
    collectedAt: new Date().toISOString(),
    queue: [],
    triage: []
  }
  const seen = new Set()
  let sourceBytes = 0
  for (const listed of issues) {
    if (!Number.isSafeInteger(listed.number) || listed.number < 1 || seen.has(listed.number)) {
      throw new Error('invalid or duplicate issue listing')
    }
    seen.add(listed.number)
    // The unfiltered REST listing supplies leads. Final eligibility still uses direct reads.
    if (
      Array.isArray(listed.labels) &&
      listed.labels.every((label) => label && typeof label.name === 'string')
    ) {
      const lead = named(listed.labels)
      if (
        lead.includes('process') ||
        !lead.some((name) => ['ready-for-agent', 'needs-triage'].includes(name))
      )
        continue
      if (
        !lead.includes('needs-triage') &&
        (lead.some((name) =>
          ['queued', 'agent-wip', 'needs-info', 'ready-for-human', 'wontfix'].includes(name)
        ) ||
          listed.assignees?.length ||
          claimed.has(listed.number))
      )
        continue
    }
    const endpoint = `repos/${repo}/issues/${listed.number}`
    // Direct reads avoid the label-search index lag. Re-run before accepting a model report.
    const issue = read([endpoint])
    const labels = pages(`${endpoint}/labels`)
    if (
      issue.number !== listed.number ||
      typeof issue.title !== 'string' ||
      (issue.body !== null && typeof issue.body !== 'string') ||
      !Array.isArray(issue.assignees) ||
      !labels.every((label) => typeof label.name === 'string')
    ) {
      throw new Error(`incomplete issue: ${listed.number}`)
    }
    const names = named(labels)
    if (
      issue.state !== 'open' ||
      names.includes('process') ||
      !names.some((name) => ['ready-for-agent', 'needs-triage'].includes(name))
    )
      continue
    let queueEligible =
      names.includes('ready-for-agent') &&
      !names.some((name) =>
        [
          'needs-triage',
          'needs-info',
          'ready-for-human',
          'wontfix',
          'queued',
          'agent-wip'
        ].includes(name)
      ) &&
      issue.assignees.length === 0 &&
      !claimed.has(issue.number)
    if (queueEligible) {
      const dependencies = pages(`${endpoint}/dependencies/blocked_by`)
      if (!dependencies.every((dep) => ['open', 'closed'].includes(dep.state))) {
        throw new Error(`unknown dependency state: ${issue.number}`)
      }
      queueEligible = dependencies.every((dep) => dep.state === 'closed')
    }
    if (!queueEligible && !names.includes('needs-triage')) continue
    const source = {
      number: issue.number,
      title: issue.title,
      body: issue.body ?? '',
      url: `https://github.com/${repo}/issues/${issue.number}`,
      updatedAt: issue.updated_at,
      comments: pages(`${endpoint}/comments`, 1024 * 1024).map(
        ({ id, body, user, updated_at }) => ({
          id,
          body,
          author: user?.login,
          updatedAt: updated_at
        })
      )
    }
    sourceBytes += Buffer.byteLength(JSON.stringify(source))
    if (sourceBytes > 1024 * 1024) throw new Error('snapshot exceeds 1 MiB')
    if (names.includes('needs-triage')) snapshot.triage.push(source)
    if (queueEligible) snapshot.queue.push(source)
  }
  if (Buffer.byteLength(JSON.stringify(snapshot)) > 1024 * 1024)
    throw new Error('snapshot exceeds 1 MiB')
  snapshot.digest = createHash('sha256')
    .update(
      JSON.stringify({
        repo,
        queue: snapshot.queue,
        triage: snapshot.triage
      })
    )
    .digest('hex')
  return snapshot
}

export function validatePlanning(report, snapshot, current) {
  for (const input of [snapshot, current]) {
    if (
      input?.schemaVersion !== 1 ||
      typeof input.repo !== 'string' ||
      !/^[\w.-]+\/[\w.-]+$/.test(input.repo) ||
      !Array.isArray(input.queue) ||
      !Array.isArray(input.triage) ||
      !/^[a-f0-9]{64}$/.test(input.digest ?? '')
    ) {
      throw new Error('incomplete planning snapshot')
    }
    const digest = createHash('sha256')
      .update(JSON.stringify({ repo: input.repo, queue: input.queue, triage: input.triage }))
      .digest('hex')
    if (input.digest !== digest)
      throw new Error('planning snapshot digest does not match its inputs')
  }
  if (snapshot.digest !== current.digest)
    throw new Error('planning inputs changed; report is stale')
  if (report?.schemaVersion !== 1 || report.inputDigest !== snapshot.digest) {
    throw new Error('report does not identify the input snapshot')
  }
  for (const [kind, limit] of [
    ['queue', 5],
    ['triage', 3]
  ]) {
    if (!Array.isArray(report[kind]) || report[kind].length > limit)
      throw new Error(`${kind} ceiling`)
    const seen = new Set()
    for (const row of report[kind]) {
      const source = snapshot[kind].find((issue) => issue.number === row.number)
      if (!source || seen.has(row.number)) throw new Error(`ineligible or duplicate ${kind} issue`)
      seen.add(row.number)
      const fields =
        kind === 'queue'
          ? ['reason', 'size', 'evidenceRisk', 'unknowns']
          : ['acceptance', 'exclusions', 'affectedAreas', 'evidenceRisk', 'questions']
      if (
        fields.some((field) => typeof row[field] !== 'string' || !row[field].trim()) ||
        !Array.isArray(row.sources) ||
        !row.sources.includes(source.url)
      ) {
        throw new Error(`missing cited ${kind} rationale`)
      }
    }
  }
  return report
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [output] = process.argv.slice(2)
  if (!output) throw new Error('usage: node scripts/agent-pipeline/planning.mjs <snapshot.json>')
  writeFileSync(output, `${JSON.stringify(collectPlanning(createGh()), null, 2)}\n`, {
    flag: 'wx',
    mode: 0o600
  })
}

// Refresh only selected issues within the original, dated collection cohort.
export function recheckPlanning(report, snapshot, read) {
  validatePlanning(report, snapshot, snapshot)
  const selected = new Set([...report.queue, ...report.triage].map((row) => row.number))
  const fresh = collectPlanning((args) => {
    if (args[0].startsWith(`repos/${snapshot.repo}/issues?state=open&`)) {
      return args[0].endsWith('page=1') ? [...selected].map((number) => ({ number })) : []
    }
    return read(args)
  }, snapshot.repo)
  const current = { ...snapshot }
  for (const kind of ['queue', 'triage'])
    current[kind] = snapshot[kind].flatMap((source) =>
      !selected.has(source.number)
        ? [source]
        : fresh[kind].filter((row) => row.number === source.number)
    )
  current.digest = createHash('sha256')
    .update(JSON.stringify({ repo: current.repo, queue: current.queue, triage: current.triage }))
    .digest('hex')
  return validatePlanning(report, snapshot, current)
}
