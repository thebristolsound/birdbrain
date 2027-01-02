// Keeps one open issue holding the last runs of every scheduled workflow: a table for a
// reader, then the same facts as JSON for the operations dashboard, which can read issues
// but not Actions runs. The issue rules are the roadmap status's
// (scripts/roadmap/lib/publish.mjs): the label, the workflow's own login and the marker
// must all match, a failed listing throws, and `process` keeps the issue off the
// dispatch list (ADR-0028).

export const LABEL = 'job-runs'
export const TITLE = 'Scheduled job runs'
export const MARKER = '<!-- job-runs -->'
export const BODY_LIMIT = 65_000
const AUTHOR = 'github-actions[bot]'
const LISTING = `issues?state=open&creator=${encodeURIComponent(AUTHOR)}&per_page=100`

const cell = (text) => String(text).replaceAll('|', '\\|')
const minute = (iso) => `${iso.slice(0, 16).replace('T', ' ')} UTC`

export const renderBody = ({ jobs, repo, generatedAt, runUrl = null }) => {
  const rows = jobs.map((job) => {
    const last = job.runs[0]
    const url = `https://github.com/${repo}/actions/runs/`
    return `| ${[
      cell(job.workflow),
      cell(job.schedule),
      last ? `[${last.conclusion}](${url}${last.id})` : 'no run yet',
      last ? minute(last.at) : '-',
      `${job.failed} of ${job.runs.length}`,
      job.state === 'active' ? job.overdue : job.state
    ].join(' | ')} |`
  })
  return [
    MARKER,
    `# ${TITLE}`,
    '',
    `Computed ${generatedAt} from the last scheduled runs of each workflow. A workflow rewrites`,
    'this issue every half hour, so edits here are lost.',
    '',
    '| Job | Schedule | Last result | Last run | Failed | Overdue |',
    '| --- | --- | --- | --- | --- | --- |',
    ...rows,
    ...(runUrl ? ['', `Run: ${runUrl}`] : []),
    '',
    '<details>',
    '<summary>The same data for the dashboard</summary>',
    '',
    '```json',
    JSON.stringify({ version: 1, generatedAt, jobs }),
    '```',
    '',
    '</details>',
    ''
  ].join('\n')
}

const isOurs = (issue) =>
  !issue?.pull_request &&
  Number.isInteger(issue?.number) &&
  issue.user?.login === AUTHOR &&
  Array.isArray(issue.labels) &&
  issue.labels.some((label) => label?.name === LABEL) &&
  typeof issue.body === 'string' &&
  issue.body.startsWith(MARKER)

const labelExists = (gh, repo) => {
  try {
    return gh([`repos/${repo}/labels/${LABEL}`])?.name === LABEL
  } catch {
    // A missing label and a failed read look the same. Creating it next settles which.
    return false
  }
}

// Works out the writes, and makes them unless dryRun. Returns a line for each.
export const publish = ({ gh, repo, body, dryRun = true }) => {
  if (body.length > BODY_LIMIT) {
    throw new Error(`the issue body is ${body.length} characters, over the ${BODY_LIMIT} limit`)
  }
  const pages = gh(['--paginate', '--slurp', `repos/${repo}/${LISTING}`])
  if (!Array.isArray(pages) || pages.length === 0 || !pages.every(Array.isArray)) {
    throw new Error('GitHub returned no issue list')
  }
  const [issue, ...others] = pages
    .flat()
    .filter(isOurs)
    .sort((a, b) => a.number - b.number)

  const writes = []
  const plan = (summary, method, path, payload) =>
    writes.push({ summary, args: ['-X', method, `repos/${repo}/${path}`], payload })
  if (issue) {
    plan(`rewrite issue #${issue.number}`, 'PATCH', `issues/${issue.number}`, {
      title: TITLE,
      body
    })
  } else {
    if (!labelExists(gh, repo)) {
      plan(`create the ${LABEL} label`, 'POST', 'labels', {
        name: LABEL,
        color: '1D76DB',
        description: 'Last runs of each scheduled workflow; one open issue, rewritten by a workflow'
      })
    }
    plan(`open the ${LABEL} issue`, 'POST', 'issues', {
      title: TITLE,
      body,
      labels: [LABEL, 'process']
    })
  }
  if (!dryRun) {
    for (const write of writes) gh([...write.args, '--input', '-'], JSON.stringify(write.payload))
  }
  return [
    ...writes.map((write) => `${dryRun ? 'would' : 'did'} ${write.summary}`),
    ...others.map((other) => `ignored a second open ${LABEL} issue, #${other.number}`)
  ]
}
