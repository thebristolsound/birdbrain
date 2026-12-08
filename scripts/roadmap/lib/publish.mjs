// Keeps one open issue holding the latest roadmap status. The pattern is the health
// report's (scripts/repo-health/lib/publish.mjs), without its comments: the status
// changes many times a day, and a comment on each change would be a notification on
// each change.
//
// A label is something anyone with triage access can put on any issue. So an issue is
// the status only when it carries the label, was written by a workflow's own token,
// and starts with the marker this file writes. When two are open it rewrites the
// lower-numbered one and names the other in the run log.
//
// `process` keeps the issue out of the dispatch frontier (ADR-0028). A failed read of
// the issue list throws: opening a second status issue because the first could not be
// found would leave a stale one that looks current.

import { TITLE, renderMarkdown } from './render.mjs'

export const LABEL = 'roadmap-status'
const LABEL_COLOR = '1D76DB'
const LABEL_DESCRIPTION = 'The computed roadmap status; one open issue, rewritten by a workflow'
const PROCESS_LABEL = 'process'
// The login GitHub gives anything written with a workflow's own token.
const AUTHOR = 'github-actions[bot]'
const LISTING = `issues?state=open&creator=${encodeURIComponent(AUTHOR)}&per_page=100`
export const STATUS_MARKER = '<!-- roadmap-status -->'
// GitHub refuses an issue body over 65536 characters. The renderer cuts every list, and
// a roadmap wide enough to fill every list to its cut could still pass that.
export const BODY_LIMIT = 65_000

const hasLabel = (issue) =>
  Array.isArray(issue.labels) &&
  issue.labels.some((label) => (typeof label === 'string' ? label : label?.name) === LABEL)

const isStatus = (issue) =>
  !issue?.pull_request &&
  Number.isInteger(issue?.number) &&
  issue.user?.login === AUTHOR &&
  hasLabel(issue) &&
  typeof issue.body === 'string' &&
  issue.body.startsWith(STATUS_MARKER)

// An empty list is a real answer here: before the first run the workflow token has
// written no issue. What is not an answer is a response that is not a list of pages.
const statusIssues = (gh, repo) => {
  const pages = gh(['--paginate', '--slurp', `repos/${repo}/${LISTING}`])
  if (!Array.isArray(pages) || pages.length === 0 || !pages.every(Array.isArray)) {
    throw new Error('GitHub returned no issue list')
  }
  return pages
    .flat()
    .filter(isStatus)
    .sort((a, b) => a.number - b.number)
}

const labelExists = (gh, repo) => {
  try {
    return gh([`repos/${repo}/labels/${LABEL}`])?.name === LABEL
  } catch {
    // A 404 and a failed read look the same from here. Creating the label next
    // settles it: that call succeeds, or fails loudly.
    return false
  }
}

// Works out what one run writes, then writes it unless dryRun. Returns the plan
// either way so the caller can print it.
export const publish = ({ gh, repo, status, runUrl = null, dryRun = true }) => {
  const issues = statusIssues(gh, repo)
  const issue = issues[0] ?? null
  const body = `${STATUS_MARKER}\n${renderMarkdown(status, { runUrl })}`
  if (body.length > BODY_LIMIT) {
    throw new Error(
      `the status is ${body.length} characters, over the ${BODY_LIMIT} an issue body may hold`
    )
  }

  const writes = []
  if (issue === null) {
    if (!labelExists(gh, repo)) {
      writes.push({
        summary: `create the ${LABEL} label`,
        args: ['-X', 'POST', `repos/${repo}/labels`],
        payload: { name: LABEL, color: LABEL_COLOR, description: LABEL_DESCRIPTION }
      })
    }
    writes.push({
      summary: `open the ${LABEL} issue`,
      args: ['-X', 'POST', `repos/${repo}/issues`],
      payload: { title: TITLE, body, labels: [LABEL, PROCESS_LABEL] }
    })
  } else {
    writes.push({
      summary: `rewrite issue #${issue.number}`,
      args: ['-X', 'PATCH', `repos/${repo}/issues/${issue.number}`],
      payload: { title: TITLE, body }
    })
  }

  if (!dryRun) {
    for (const write of writes) gh([...write.args, '--input', '-'], JSON.stringify(write.payload))
  }

  return {
    dryRun,
    issue: issue?.number ?? null,
    duplicates: issues.slice(1).map((other) => other.number),
    writes: writes.map((write) => write.summary)
  }
}
