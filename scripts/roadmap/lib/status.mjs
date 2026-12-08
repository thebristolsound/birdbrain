// Turns one snapshot (lib/read.mjs) into the roadmap status: what waits on the
// maintainer, what is in flight, what comes next in each lane, and where the tracker
// disagrees with itself. No clock, no network and no model: the same snapshot and the
// same `now` always give the same status.
//
// The shape it reads (ADR-0066): one open issue labelled `roadmap:root`. Its
// sub-issues, in order, are the programmes (`roadmap:programme`, worked one at a time
// in that order) and the standing lanes (`roadmap:lane`). Their sub-issues, in order,
// are the work. A sub-issue with open sub-issues of its own is a group, and its
// sub-issues are the work instead.

export const PROGRAMME_LABEL = 'roadmap:programme'
export const LANE_LABEL = 'roadmap:lane'

// What the maintainer owes on a pull request, most finished first (pr-next labels,
// docs/specs/2026-10-30-pr-next-action-labels-design.md).
const MAINTAINER_PULL_LABELS = [
  'next: merge',
  'next: approve',
  'next: review',
  'next: unstick',
  'pr:needs-verification'
]
const MAINTAINER_ISSUE_LABELS = ['needs-decision', 'awaiting-maintainer']
// Issue statuses are a public preview with no stable identifier in the REST issue, so
// the two that mean "someone is on it" are matched by name.
const IN_FLIGHT_STATUSES = ['in progress', 'in review']
const DAY_MS = 86_400_000
export const STALE_DAYS = 7
export const NEXT_PER_LANE = 3
export const LIST_LIMIT = 10

const daysSince = (iso, now) => Math.max(0, Math.floor((now - Date.parse(iso)) / DAY_MS))
const has = (issue, label) => issue.labels.includes(label)
const inFlightStatus = (issue) => IN_FLIGHT_STATUSES.includes((issue.status ?? '').toLowerCase())

const ownerOf = (issue) => {
  if (has(issue, 'ready-for-agent')) return 'agent'
  if (has(issue, 'ready-for-human')) return 'human'
  return 'untriaged'
}

const brief = (issue) => ({ number: issue.number, title: issue.title, url: issue.url })

// Every open issue under `node` that has no open sub-issue of its own, in roadmap
// order. `seen` keeps an issue GitHub lists under two parents from counting twice.
const leavesUnder = (node, children, seen) => {
  const open = (children[node.number] ?? []).filter((child) => child.state === 'open')
  const leaves = []
  for (const child of open) {
    if (seen.has(child.number)) continue
    seen.add(child.number)
    const below = leavesUnder(child, children, seen)
    leaves.push(...(below.length > 0 ? below : [child]))
  }
  return leaves
}

const laneOf = ({ entry, children, pullsByIssue, now }) => {
  const listed = children[entry.number] ?? []
  const work = leavesUnder(entry, children, new Set())
  const inFlight = []
  const waiting = []
  const blocked = []
  const ready = []
  for (const issue of work) {
    const pulls = pullsByIssue.get(issue.number) ?? []
    const item = {
      ...brief(issue),
      status: issue.status,
      owner: ownerOf(issue),
      queued: has(issue, 'queued'),
      days: daysSince(issue.updatedAt, now),
      pulls: pulls.map((pull) => ({
        number: pull.number,
        url: pull.url,
        draft: pull.draft,
        next: pull.labels.find((label) => label.startsWith('next: ')) ?? null
      }))
    }
    if (pulls.length > 0 || inFlightStatus(issue)) inFlight.push(item)
    else if (MAINTAINER_ISSUE_LABELS.some((label) => has(issue, label))) waiting.push(item)
    else if (issue.blockedBy > 0) blocked.push(item)
    else ready.push(item)
  }
  return {
    ...brief(entry),
    kind: has(entry, PROGRAMME_LABEL) ? 'programme' : 'lane',
    total: listed.length,
    closed: listed.filter((child) => child.state === 'closed').length,
    inFlight,
    waiting,
    blocked,
    ready
  }
}

const pickUp = ({ issues, pulls, now }) => {
  const rank = (pull) => MAINTAINER_PULL_LABELS.findIndex((label) => pull.labels.includes(label))
  const owedPulls = pulls
    .filter((pull) => rank(pull) !== -1)
    .sort((a, b) => rank(a) - rank(b) || a.number - b.number)
    .map((pull) => ({
      kind: 'pull',
      number: pull.number,
      title: pull.title,
      url: pull.url,
      reason: MAINTAINER_PULL_LABELS[rank(pull)],
      days: daysSince(pull.updatedAt, now)
    }))
  const owedIssues = issues
    .filter((issue) => MAINTAINER_ISSUE_LABELS.some((label) => has(issue, label)))
    .sort((a, b) => Date.parse(a.updatedAt) - Date.parse(b.updatedAt) || a.number - b.number)
    .map((issue) => ({
      kind: 'issue',
      ...brief(issue),
      reason: MAINTAINER_ISSUE_LABELS.find((label) => has(issue, label)),
      days: daysSince(issue.updatedAt, now)
    }))
  const untriaged = issues
    .filter((issue) => has(issue, 'needs-triage'))
    .sort((a, b) => Date.parse(a.createdAt) - Date.parse(b.createdAt) || a.number - b.number)
  return {
    items: [...owedPulls, ...owedIssues],
    triage: {
      count: untriaged.length,
      oldest: untriaged[0]
        ? { ...brief(untriaged[0]), days: daysSince(untriaged[0].createdAt, now) }
        : null
    }
  }
}

const driftOf = ({ snapshot, entries, lanes, inTree, now }) => {
  const { issues, children, root } = snapshot
  const checks = []
  const add = (id, summary, found) => {
    if (found.length > 0) checks.push({ id, summary, items: found.map(brief) })
  }
  const outside = (issue) => !inTree.has(issue.number) && issue.number !== root.number

  add(
    'stray-root-child',
    `A sub-issue of the roadmap carries neither ${PROGRAMME_LABEL} nor ${LANE_LABEL}, so no lane shows its work.`,
    (children[root.number] ?? []).filter(
      (child) => child.state === 'open' && !has(child, PROGRAMME_LABEL) && !has(child, LANE_LABEL)
    )
  )
  add(
    'queued-off-roadmap',
    'The issue is on the dispatch list and under no lane of the roadmap.',
    issues.filter((issue) => has(issue, 'queued') && outside(issue))
  )
  add(
    'blocking-off-roadmap',
    'The issue is labelled severity:blocking and under no lane of the roadmap.',
    issues.filter((issue) => has(issue, 'severity:blocking') && outside(issue))
  )
  add(
    'queued-not-ready',
    'The issue is on the dispatch list while it has an open blocker or waits on the maintainer.',
    issues.filter(
      (issue) =>
        has(issue, 'queued') &&
        (issue.blockedBy > 0 || MAINTAINER_ISSUE_LABELS.some((label) => has(issue, label)))
    )
  )

  // A parent whose sub-issues are all closed is finished or needs its next slice
  // filed. A standing lane is exempt: it stays open between pieces of work.
  const finished = []
  const orphans = []
  for (const [parentNumber, listed] of Object.entries(children)) {
    const parent = inTree.get(Number(parentNumber))
    if (!parent || listed.length === 0) continue
    const open = listed.filter((child) => child.state === 'open')
    if (parent.state === 'closed') orphans.push(...open)
    else if (open.length === 0 && !has(parent, LANE_LABEL)) finished.push(parent)
  }
  add('finished-parent', 'Every sub-issue is closed and the issue is still open.', finished)
  add('open-under-closed', 'The issue is open under a closed parent.', orphans)

  add(
    'no-slices',
    'The programme has no sub-issues, so the status cannot say what comes next in it.',
    entries.filter(
      (entry) => has(entry, PROGRAMME_LABEL) && (children[entry.number] ?? []).length === 0
    )
  )
  add(
    'stalled',
    `The status says work is under way, no open pull request closes the issue, and nothing changed for ${STALE_DAYS} days.`,
    lanes.flatMap((lane) =>
      lane.inFlight.filter((item) => item.pulls.length === 0 && item.days >= STALE_DAYS)
    )
  )
  add(
    'stale-triage',
    `The issue has waited for triage for ${STALE_DAYS} days or more.`,
    issues.filter(
      (issue) => has(issue, 'needs-triage') && daysSince(issue.createdAt, now) >= STALE_DAYS
    )
  )
  return checks
}

export const computeStatus = (snapshot, { now }) => {
  const { issues, children, pulls, root, repo } = snapshot

  const pullsByIssue = new Map()
  for (const pull of pulls) {
    for (const number of pull.closes) {
      pullsByIssue.set(number, [...(pullsByIssue.get(number) ?? []), pull])
    }
  }

  // Every issue the walk listed, by number. The root is in so that a child of the
  // root finds its parent.
  const inTree = new Map([[root.number, root]])
  for (const listed of Object.values(children)) {
    for (const child of listed) inTree.set(child.number, child)
  }

  const entries = (children[root.number] ?? []).filter(
    (child) => child.state === 'open' && (has(child, PROGRAMME_LABEL) || has(child, LANE_LABEL))
  )
  const lanes = entries.map((entry) => laneOf({ entry, children, pullsByIssue, now }))
  const programmes = lanes.filter((lane) => lane.kind === 'programme')

  // Work the maintainer could add to the dispatch list, in roadmap order: ready, an
  // agent's to take, not already listed, and not pipeline work (ADR-0028).
  const processWork = new Set(issues.filter((issue) => has(issue, 'process')).map((i) => i.number))
  const candidates = lanes.flatMap((lane) =>
    lane.ready
      .filter((item) => item.owner === 'agent' && !item.queued && !processWork.has(item.number))
      .map((item) => ({ ...brief(item), lane: lane.title }))
  )

  return {
    repo,
    generatedAt: new Date(now).toISOString(),
    root: brief(root),
    pickUp: pickUp({ issues, pulls, now }),
    currentProgramme: programmes[0]?.number ?? null,
    lanes,
    queue: {
      queued: issues.filter((issue) => has(issue, 'queued')).length,
      candidates
    },
    drift: driftOf({ snapshot, entries, lanes, inTree, now }),
    counts: {
      openIssues: issues.length,
      openPulls: pulls.length,
      onRoadmap: lanes.reduce(
        (sum, lane) =>
          sum +
          lane.inFlight.length +
          lane.waiting.length +
          lane.blocked.length +
          lane.ready.length,
        0
      )
    }
  }
}
