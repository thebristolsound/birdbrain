import { listOutcomePulls, summarizeFleet, tallyFleet } from '../../review-outcomes.mjs'
import { closedIssues } from '../../../.github/scripts/merge/gate.mjs'

const WEEK = 7 * 24 * 60 * 60 * 1000
const DEFINITIONS = [
  ['agent-merges', 'Merged agent pull requests', 'count'],
  ['fix-rounds', 'Fix rounds', 'count'],
  ['break-glass-events', 'Maintainer review overrides', 'count'],
  ['approval-events', 'Maintainer approval-label applications', 'count'],
  ['override-records', 'Explicit override records', 'count'],
  ['maintainer-commits', 'Maintainer commits on machine pull requests', 'count'],
  ['queue-to-merge', 'Median queue-to-merge time', 'hours'],
  ['false-failed-reviews', 'Explicitly classified false failed reviews', 'count'],
  ['review-invalidations', 'Recorded merge-time review invalidations', 'count']
]
const median = (values) => {
  if (!values.length) return null
  const sorted = [...values].sort((a, b) => a - b)
  const mid = Math.floor(sorted.length / 2)
  return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2
}
const pages = (read, path) => {
  const rows = []
  for (let page = 1; page <= 20; page++) {
    const next = read(`${path}?per_page=100&page=${page}`)
    if (!Array.isArray(next)) throw new Error('incomplete pipeline history')
    rows.push(...next)
    if (next.length < 100) return rows
  }
  throw new Error('pipeline history exceeds 20 pages')
}
const metric = (id, values) => {
  const [, label, unit] = DEFINITIONS.find(([name]) => name === id)
  return { id, label, unit, value: null, reason: null, note: null, ...values }
}

export const collectPipeline = (ctx) => {
  const since = new Date(ctx.now - WEEK).toISOString()
  const result = { since, until: new Date(ctx.now).toISOString(), metrics: [], fleet: null }
  const unavailable = (reason) => ({
    ...result,
    metrics: DEFINITIONS.map(([id]) => metric(id, { reason }))
  })
  if (!ctx.gh || !ctx.repo)
    return unavailable('GitHub access or repository identity is unavailable')
  const cache = new Map()
  const read = (path) => {
    if (!cache.has(path)) cache.set(path, ctx.gh([path]))
    return cache.get(path)
  }
  let pulls
  try {
    pulls = listOutcomePulls(read, ctx.repo, since, 'updated_at').filter((pr) =>
      pr.labels.some(({ name }) => ['agent-pr', 'agent-authored'].includes(name))
    )
    if (
      pulls.some(
        (pr) =>
          !Object.hasOwn(pr, 'merged_at') ||
          (pr.merged_at !== null && !Number.isFinite(Date.parse(pr.merged_at)))
      )
    ) {
      throw new Error('pull request merge history is incomplete')
    }
  } catch (error) {
    ctx.log?.(error.message)
    return unavailable('pull request history could not be read completely')
  }
  const merged = pulls.filter(
    (pr) =>
      pr.merged_at &&
      Date.parse(pr.merged_at) >= ctx.now - WEEK &&
      Date.parse(pr.merged_at) <= ctx.now
  )
  const owner = ctx.repo.split('/')[0]
  const machine = ctx.machine || 'birdbrain-agent'
  let breakGlass = 0
  let approvals = 0
  let records = 0
  let maintainerCommits = 0
  let commitErrors = 0
  let eventErrors = 0
  let commentErrors = 0
  let missingQueue = 0
  const durations = []
  const tallies = []
  for (const pr of pulls) {
    if (pr.user?.login === machine) {
      try {
        const commits = pages(read, `repos/${ctx.repo}/pulls/${pr.number}/commits`)
        for (const commit of commits) {
          const at = Date.parse(commit.commit?.author?.date)
          if (!Number.isFinite(at) || !commit.author?.login)
            throw new Error('commit identity or date is unavailable')
          if (commit.author.login === owner && at >= ctx.now - WEEK && at <= ctx.now)
            maintainerCommits++
        }
      } catch (error) {
        ctx.log?.(error.message)
        commitErrors++
      }
    } else if (!pr.user?.login) commitErrors++
    try {
      const events = pages(read, `repos/${ctx.repo}/issues/${pr.number}/events`)
      for (const event of events) {
        if (event.event !== 'labeled' || !['break-glass', 'approved'].includes(event.label?.name))
          continue
        if (!Number.isFinite(Date.parse(event.created_at)) || !event.actor?.login)
          throw new Error('label event has no date or actor')
        if (
          event.actor.login !== owner ||
          Date.parse(event.created_at) < ctx.now - WEEK ||
          Date.parse(event.created_at) > ctx.now
        )
          continue
        if (event.label.name === 'break-glass') breakGlass++
        else approvals++
      }
    } catch (error) {
      ctx.log?.(error.message)
      eventErrors++
    }
    try {
      const comments = pages(read, `repos/${ctx.repo}/issues/${pr.number}/comments`)
      tallies.push(
        tallyFleet({ repo: ctx.repo, number: pr.number, machine, body: pr.body, comments })
      )
      for (const comment of comments) {
        if (!comment?.user?.login || !Number.isFinite(Date.parse(comment.created_at)))
          throw new Error('comment history is incomplete')
        const text = String(comment.body ?? '').replace(/^(?:>[^\n]*\n)+\s*/, '')
        if (
          comment.user.login === owner &&
          /^Override record\b/.test(text) &&
          Date.parse(comment.created_at) >= ctx.now - WEEK &&
          Date.parse(comment.created_at) <= ctx.now
        )
          records++
      }
    } catch (error) {
      ctx.log?.(error.message)
      commentErrors++
    }
  }
  for (const pr of merged) {
    try {
      const issues = closedIssues(pr.body)
      if (issues.length !== 1) throw new Error('no unique linked issue')
      const path = `repos/${ctx.repo}/issues/${issues[0]}`
      const comments = pages(read, `${path}/comments`)
      const claims = comments
        .filter(
          (c) =>
            [machine, owner].includes(c.user?.login) &&
            (/^Dispatch slot claimed for this issue; a cycle is starting\./.test(c.body ?? '') ||
              (c.body ?? '').startsWith(`Cycle claim: PR #${pr.number}\n`))
        )
        .map((c) => Date.parse(c.created_at))
        .filter((at) => Number.isFinite(at) && at <= Date.parse(pr.merged_at))
      if (!claims.length) throw new Error('no recorded implementation cycle')
      const start = Math.min(...claims)
      const events = pages(read, `${path}/events`).filter(
        (e) => ['labeled', 'unlabeled'].includes(e.event) && e.label?.name === 'queued'
      )
      if (events.some((e) => !Number.isFinite(Date.parse(e.created_at))))
        throw new Error('queue history has no date')
      const last = events
        .filter((e) => Date.parse(e.created_at) <= start)
        .sort((a, b) => Date.parse(b.created_at) - Date.parse(a.created_at))[0]
      if (last?.event !== 'labeled' || last.actor?.login !== owner)
        throw new Error('no trusted queue entry before the cycle')
      durations.push((Date.parse(pr.merged_at) - Date.parse(last.created_at)) / 3_600_000)
    } catch (error) {
      ctx.log?.(error.message)
      missingQueue++
    }
  }
  result.fleet = summarizeFleet(tallies)
  result.fleet.incompletePulls = commentErrors
  result.metrics = [
    metric('agent-merges', {
      value: merged.length,
      note: `${pulls.length} agent pull requests updated in the window`
    }),
    metric('fix-rounds', {
      reason: 'review rounds and pushes do not establish explicit fix rounds'
    }),
    metric('break-glass-events', {
      value: eventErrors ? null : breakGlass,
      reason: eventErrors ? 'label history is incomplete' : null
    }),
    metric('approval-events', {
      value: eventErrors ? null : approvals,
      reason: eventErrors ? 'label history is incomplete' : null
    }),
    metric('override-records', {
      value: commentErrors ? null : records,
      reason: commentErrors ? 'comment history is incomplete' : null
    }),
    metric('maintainer-commits', {
      value: commitErrors ? null : maintainerCommits,
      reason: commitErrors ? 'commit identity or history is incomplete' : null
    }),
    metric('queue-to-merge', {
      value: median(durations),
      note: `${durations.length} measured; ${missingQueue} missing queue or cycle history`,
      reason: durations.length ? null : 'no complete queue-to-merge sample'
    }),
    metric('false-failed-reviews', { reason: result.fleet.falseFailureReason }),
    metric('review-invalidations', {
      reason: 'current merge gate emits no structured invalidation records'
    })
  ]
  return result
}

export const renderPipeline = (pipeline, previous = null) => {
  if (!pipeline) return []
  const value = (row, number) =>
    typeof number !== 'number' || !Number.isFinite(number)
      ? 'unknown'
      : row.unit === 'hours'
        ? `${number.toFixed(2)} h`
        : String(number)
  return [
    '## Pipeline observations',
    '',
    `${pipeline.since} through ${pipeline.until}. Descriptive values have no budgets, grades, or notifications.`,
    '',
    '| Observation | Value | Previous | Detail |',
    '| --- | ---: | ---: | --- |',
    ...pipeline.metrics.map(
      (row) =>
        `| ${row.label} | ${value(row, row.value)} | ${value(row, previous?.values?.[row.id])} | ${row.reason || row.note || '-'} |`
    ),
    '',
    ...(pipeline.fleet
      ? [
          `Fleet snapshots: ${pipeline.fleet.retained} retained findings, ${pipeline.fleet.dropped} dropped, ${pipeline.fleet.unreadable} unreadable states; ${pipeline.fleet.incompletePulls} pull request comment histories unavailable. Cross-model rulings are not human acceptance.`,
          ''
        ]
      : [])
  ]
}
