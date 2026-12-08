// Reads everything the roadmap status is computed from, in one snapshot: the open
// issues, the roadmap's tree of sub-issues in their order, and the open pull requests
// with the issues each one closes.
//
// The order of a parent's sub-issues is the roadmap's order, and only the sub-issues
// endpoint returns it, so the tree is walked parent by parent. Labels are read from
// each issue, never through a label filter: that filter reads GitHub's search index,
// which lags a direct read (CLAUDE.md, "Issue tracker").
//
// Every read that comes back empty or malformed throws. A status computed from half
// a snapshot would show missing work as finished work.

export const ROOT_LABEL = 'roadmap:root'
// GitHub allows eight levels of sub-issues. A walk that goes deeper is following a
// shape GitHub should not have returned.
const MAX_DEPTH = 8
const MAX_PARENTS = 200
const PULLS_PAGE = 100
const CLOSES_PAGE = 50

const PULLS_QUERY = `
query($owner: String!, $name: String!, $after: String) {
  repository(owner: $owner, name: $name) {
    pullRequests(states: OPEN, first: ${PULLS_PAGE}, after: $after) {
      pageInfo { hasNextPage endCursor }
      nodes {
        number
        title
        url
        isDraft
        updatedAt
        labels(first: 50) { nodes { name } }
        closingIssuesReferences(first: ${CLOSES_PAGE}) {
          totalCount
          nodes { number repository { nameWithOwner } }
        }
      }
    }
  }
}`

const labelNames = (labels) =>
  (Array.isArray(labels) ? labels : [])
    .map((label) => (typeof label === 'string' ? label : label?.name))
    .filter((name) => typeof name === 'string')

const parentOf = (url) => {
  const match = typeof url === 'string' ? url.match(/\/issues\/(\d+)$/) : null
  return match ? Number(match[1]) : null
}

// A count GitHub left out is not a count of zero: an issue read as having no sub-issues
// is never walked, and one read as having no blockers is offered as ready.
const count = (raw, summary, field) => {
  const value = raw[summary]?.[field]
  if (!Number.isInteger(value)) {
    throw new Error(`GitHub returned issue #${raw.number} without ${summary}.${field}`)
  }
  return value
}

const issueOf = (raw) => ({
  number: raw.number,
  title: raw.title,
  url: raw.html_url,
  state: raw.state,
  stateReason: raw.state_reason ?? null,
  labels: labelNames(raw.labels),
  status: raw.status?.name ?? null,
  createdAt: raw.created_at,
  updatedAt: raw.updated_at,
  parent: parentOf(raw.parent_issue_url),
  blockedBy: count(raw, 'issue_dependencies_summary', 'blocked_by'),
  subTotal: count(raw, 'sub_issues_summary', 'total')
})

// GitHub lets a parent hold a sub-issue from another repository. Everything here keys an
// issue by its number alone, so a foreign one would be read as the unrelated local
// issue of that number. A sub-issue that does not name this repository stops the read.
const inRepo = (raw, repo) =>
  typeof raw?.repository_url === 'string' &&
  raw.repository_url.toLowerCase().endsWith(`/repos/${repo.toLowerCase()}`)

const pages = (gh, endpoint, what) => {
  const result = gh(['--paginate', '--slurp', endpoint])
  if (!Array.isArray(result) || result.length === 0 || !result.every(Array.isArray)) {
    throw new Error(`GitHub returned no ${what}`)
  }
  return result.flat()
}

const readOpenIssues = (gh, repo) =>
  pages(gh, `repos/${repo}/issues?state=open&per_page=100`, 'issue list')
    .filter((raw) => !raw?.pull_request && Number.isInteger(raw?.number))
    .map(issueOf)

// The children of every parent reachable from the root, keyed by the parent's number
// and kept in GitHub's order. Closed children are included: a parent's progress and
// the drift checks both need them.
const readTree = (gh, repo, root) => {
  const children = {}
  let level = [root]
  for (let depth = 0; level.length > 0; depth++) {
    if (depth >= MAX_DEPTH) throw new Error(`the roadmap is deeper than ${MAX_DEPTH} levels`)
    const next = []
    for (const parent of level) {
      if (Object.keys(children).length >= MAX_PARENTS) {
        throw new Error(`the roadmap has more than ${MAX_PARENTS} parent issues`)
      }
      const raws = pages(
        gh,
        `repos/${repo}/issues/${parent.number}/sub_issues?per_page=100`,
        `sub-issue list for #${parent.number}`
      )
      const foreign = raws.find((raw) => !inRepo(raw, repo))
      if (foreign) {
        const where = foreign.html_url ?? `number ${foreign.number}`
        throw new Error(`a sub-issue of #${parent.number} is not in ${repo}: ${where}`)
      }
      const listed = raws.map(issueOf)
      // GitHub counted sub-issues here when it listed the parent. An empty answer now
      // is a failed read, and printing it would show the lane as having no work.
      if (parent.subTotal > 0 && listed.length === 0) {
        throw new Error(`GitHub listed no sub-issues for #${parent.number}, which has some`)
      }
      children[parent.number] = listed
      next.push(...listed.filter((child) => child.subTotal > 0 && !(child.number in children)))
    }
    level = next
  }
  return children
}

const readPulls = (gh, repo) => {
  const [owner, name] = repo.split('/')
  const pulls = []
  let after = null
  do {
    const args = [
      'graphql',
      '-f',
      `query=${PULLS_QUERY}`,
      '-f',
      `owner=${owner}`,
      '-f',
      `name=${name}`
    ]
    if (after) args.push('-f', `after=${after}`)
    const connection = gh(args)?.data?.repository?.pullRequests
    if (!Array.isArray(connection?.nodes) || !connection.pageInfo) {
      throw new Error('GitHub returned no pull request list')
    }
    for (const node of connection.nodes) {
      // An issue past the page would read as having no pull request, and be offered
      // as the next thing to start.
      const closing = node.closingIssuesReferences
      if (!Array.isArray(closing?.nodes) || closing.totalCount !== closing.nodes.length) {
        throw new Error(
          `GitHub returned an incomplete list of issues closed by pull #${node.number}`
        )
      }
      pulls.push({
        number: node.number,
        title: node.title,
        url: node.url,
        draft: node.isDraft === true,
        updatedAt: node.updatedAt,
        labels: labelNames(node.labels?.nodes),
        // A pull request can close an issue in another repository, and its number
        // would match an unrelated issue here.
        closes: closing.nodes
          .filter((issue) => issue.repository?.nameWithOwner?.toLowerCase() === repo.toLowerCase())
          .map((issue) => issue.number)
      })
    }
    after = connection.pageInfo.hasNextPage ? connection.pageInfo.endCursor : null
  } while (after)
  return pulls
}

export const readSnapshot = ({ gh, repo }) => {
  const issues = readOpenIssues(gh, repo)
  const roots = issues.filter((issue) => issue.labels.includes(ROOT_LABEL))
  if (roots.length === 0) throw new Error(`no open issue carries the ${ROOT_LABEL} label`)
  if (roots.length > 1) {
    const numbers = roots.map((issue) => `#${issue.number}`).join(', ')
    throw new Error(`more than one open issue carries the ${ROOT_LABEL} label: ${numbers}`)
  }
  const [root] = roots
  if (root.subTotal === 0) throw new Error(`the roadmap issue #${root.number} has no sub-issues`)
  return { repo, root, issues, children: readTree(gh, repo, root), pulls: readPulls(gh, repo) }
}
