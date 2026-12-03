import { createHash, randomUUID } from 'node:crypto'
import { prepareInputs, trustedComments } from './inputs.mjs'
import { lintBody } from '../../../.claude/skills/post-pr-body/scripts/lint-body.mjs'
import { STATE_MARK } from './markers.mjs'
import { uploadRecord } from './records.mjs'
export { operationalRecord, uploadRecord } from './records.mjs'

const SHA = /^[a-f0-9]{40}$/
const HASH = /^[a-f0-9]{64}$/
const UUID = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/
const hash = (value) => createHash('sha256').update(JSON.stringify(value)).digest('hex')
const attachment = /https:\/\/github\.com\/user-attachments\/assets\/[a-f0-9-]+/g

export function canonicalDescription(pr, { commits = [], uploads = [] } = {}) {
  if (typeof pr.body !== 'string' || !pr.body.trim()) throw new Error('missing review contract')
  const body = pr.body.replace(/\r\n?/g, '\n')
  // Malformed or novel sections remain identity-changing text, rather than parser failures.
  const errors = lintBody(body, { anyAuthor: true, posted: true })
  const complete = errors.length === 0
  const proven = uploads.map((comment) => uploadRecord(comment.body)).filter(Boolean)
  return body.replace(
    /^## (Review findings|Screenshots)\n([\s\S]*?)(?=^## |$(?![\s\S]))/gm,
    (section, name) => {
      if (!complete) return section
      if (name === 'Review findings') {
        if (!validHistory(section)) return section
        if (/https?:\/\/|\bcomment\s+\d{8,}|#[1-9]\d*/.test(section)) return section
        const fixed = [...section.matchAll(/Fixed in `([a-f0-9]{7,40})`/g)]
        if (
          fixed.some(
            ([, prefix]) => !commits.some((sha) => SHA.test(sha) && sha.startsWith(prefix))
          )
        )
          return section
      } else {
        const urls = section.match(attachment) ?? []
        if (
          !urls.length ||
          urls.some(
            (url) =>
              !proven.some((record) => record.head === pr.head.sha && record.urls.includes(url))
          )
        )
          return section
        return section.replace(attachment, '[validated attachment]')
      }
      return `## ${name}\n[validated operational section]\n\n`
    }
  )
}

function validHistory(section) {
  const content = section
    .slice('## Review findings\n'.length)
    .trim()
    .replace(
      /\n?<!-- review findings answered through \d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z -->$/,
      ''
    )
    .trim()
  if (content === 'No review findings yet.') return true
  const match =
    /^(\d+) taken, (\d+) not taken\.\n\n<details>\n<summary>Each review finding and what happened to it<\/summary>\n\n([\s\S]+)\n\n<\/details>$/.exec(
      content
    )
  if (!match) return false
  const rows = match[3].split('\n')
  let taken = 0,
    rejected = 0
  for (const row of rows) {
    if (/^- Taken: [^,:]+, [^:]+: \S.*\. Fixed in (`[a-f0-9]{7,40}`|the description)\.$/.test(row))
      taken++
    else if (
      /^- Not taken, (out of scope|disputed|test or style only|needs its own push): [^,:]+, [^:]+: \S.+$/.test(
        row
      )
    ) {
      if (row.startsWith('- Not taken, disputed:') && !/[\w./-]+:\d+/.test(row)) return false
      rejected++
    } else return false
  }
  return taken + rejected > 0 && taken === Number(match[1]) && rejected === Number(match[2])
}

export function reviewIdentity(pr, repo, { read, list, trusted, comments = [], commits = [] }) {
  const sources = trustedComments(prepareInputs(pr, repo, read), repo, list, trusted)
  return identityFromInputs(pr, repo, sources, { comments, commits, trusted })
}

export function identityFromInputs(pr, repo, sources, { comments = [], commits = [], trusted }) {
  if (
    !/^[\w.-]+\/[\w.-]+$/.test(repo) ||
    !Number.isSafeInteger(pr.number) ||
    !SHA.test(pr.head?.sha ?? '') ||
    !SHA.test(pr.base?.sha ?? '') ||
    !pr.base?.ref
  )
    throw new Error('missing review identity')
  const uploads = comments.filter((c) => trusted.includes(c.user?.login))
  const canonical = sources
    .map((source) => ({
      path: source.path,
      title: source.title,
      body: source.body,
      ...(source.comments
        ? { comments: source.comments.map(({ id, body }) => ({ id, body })) }
        : {})
    }))
    .sort((a, b) => a.path.localeCompare(b.path))
  return {
    schemaVersion: 1,
    repo,
    pr: pr.number,
    head: pr.head.sha,
    base: { ref: pr.base.ref, sha: pr.base.sha },
    claimsDigest: hash({ title: pr.title, body: canonicalDescription(pr, { commits, uploads }) }),
    sourcesDigest: hash(canonical)
  }
}

export function liveIdentity(pr, repo, { read, list, trusted, comments = [] }) {
  const comparison = read(`repos/${repo}/compare/${pr.base?.sha}...${pr.head?.sha}?per_page=1`)
  const effective = { ...pr, base: { ...pr.base, sha: comparison?.merge_base_commit?.sha } }
  const commits = list(`repos/${repo}/pulls/${pr.number}/commits?per_page=100`).map(
    (row) => row.sha
  )
  return reviewIdentity(effective, repo, { read, list, trusted, comments, commits })
}

export function newGeneration(identity, { runId, runAttempt, runUrl }) {
  const value = { ...identity, generation: randomUUID(), runId, runAttempt, runUrl }
  if (!validGeneration(value)) throw new Error('missing generation run identity')
  return value
}

export function validGeneration(value) {
  return (
    value?.schemaVersion === 1 &&
    /^[\w.-]+\/[\w.-]+$/.test(value.repo ?? '') &&
    Number.isSafeInteger(value.pr) &&
    value.pr > 0 &&
    SHA.test(value.head ?? '') &&
    SHA.test(value.base?.sha ?? '') &&
    typeof value.base?.ref === 'string' &&
    value.base.ref.length > 0 &&
    HASH.test(value.claimsDigest ?? '') &&
    HASH.test(value.sourcesDigest ?? '') &&
    UUID.test(value.generation ?? '') &&
    /^[1-9]\d*$/.test(value.runId ?? '') &&
    Number.isSafeInteger(value.runAttempt) &&
    value.runAttempt > 0 &&
    value.runUrl === `https://github.com/${value.repo}/actions/runs/${value.runId}`
  )
}

export function sameIdentity(review, identity) {
  return (
    validGeneration(review) &&
    ['repo', 'pr', 'head', 'claimsDigest', 'sourcesDigest'].every(
      (key) => review[key] === identity?.[key]
    ) &&
    review.base.ref === identity?.base?.ref &&
    review.base.sha === identity?.base?.sha
  )
}

export const generationUrl = (review, id) => {
  if (!validGeneration(review) || !Number.isSafeInteger(id) || id < 1)
    throw new Error('missing generation carrier')
  return `https://github.com/${review.repo}/pull/${review.pr}#issuecomment-${id}`
}

export function authenticatedGeneration(status, comment, machine, identity) {
  if (status?.creator?.login !== machine || comment?.user?.login !== machine) return false
  if (!String(comment.body).startsWith(`**Review fleet: ${status.state}**`)) return false
  const line = String(comment.body).trimEnd().split(/\r?\n/).pop()
  const prefix = `<!-- ${STATE_MARK} `
  if (!line.startsWith(prefix) || !line.endsWith(' -->')) return false
  try {
    const state = JSON.parse(line.slice(prefix.length, -4))
    return (
      state.sha === identity.head &&
      sameIdentity(state.review, identity) &&
      status.target_url === generationUrl(state.review, comment.id)
    )
  } catch {
    return false
  }
}

export function generationVerdict(status, comments, machine, identity) {
  if (status?.state !== 'success') return status?.state ?? 'absent'
  const records = comments
    .filter((comment) => {
      if (comment.user?.login !== machine) return false
      const line = String(comment.body).trimEnd().split(/\r?\n/).pop()
      const prefix = `<!-- ${STATE_MARK} `
      if (!line.startsWith(prefix) || !line.endsWith(' -->'))
        return (
          String(comment.body).startsWith('**Review fleet:') &&
          String(comment.body)
            .split('\n')[0]
            .includes(`at \`${identity.head.slice(0, 12)}\``)
        )
      try {
        return JSON.parse(line.slice(prefix.length, -4)).sha === identity.head
      } catch {
        return String(comment.body).split('\n')[0].includes(identity.head.slice(0, 12))
      }
    })
    .sort((a, b) => a.id - b.id)
  return authenticatedGeneration(status, records.at(-1), machine, identity) ? 'success' : 'stale'
}

export function generationRulings(texts, generation) {
  if (!UUID.test(generation ?? '')) return []
  return texts.filter((text) => {
    // Codex also puts this tag in a ruling sentence. Multiple tags stay ambiguous.
    const parts = String(text).split('Review generation:')
    if (parts.length !== 2) return false
    const marker = /^ ([a-f0-9-]+)(?=$|[\s.,;:!?])/.exec(parts[1])
    return marker?.[1] === generation
  })
}
