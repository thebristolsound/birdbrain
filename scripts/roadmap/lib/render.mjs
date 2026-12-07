// Prints a roadmap status (lib/status.mjs) as Markdown for the status issue, as
// plain text for a terminal, or as JSON for an agent.
//
// Every list, table and title is cut at a limit, with a count of what was left out. An
// issue body that holds the whole backlog is refused or truncated by GitHub, and a
// truncated status reads as a short one.

import { LIST_LIMIT, NEXT_PER_LANE } from './status.mjs'

export const TITLE = 'Roadmap status'
export const TITLE_LIMIT = 120
export const IN_FLIGHT_LIMIT = 25
export const LANE_LIMIT = 20
const PULLS_PER_ISSUE = 3

const age = (days) => (days === 0 ? 'today' : days === 1 ? '1 day ago' : `${days} days ago`)
const plural = (count, one, many = `${one}s`) => `${count} ${count === 1 ? one : many}`

// A title, a status name and a label are someone else's text, and anyone can open an
// issue. Printed as Markdown, a title could mention an account, add a link or an
// image, reference another issue, or open an HTML comment that hides the rest of the
// status. GitHub renders none of that inside a code span, and escaping does not stop
// a mention, so each one is printed as a code span. A backtick would end the span.
const code = (text) => {
  const line = String(text).replace(/\s+/g, ' ').replace(/`/g, "'").trim()
  const cut = line.length > TITLE_LIMIT ? `${line.slice(0, TITLE_LIMIT - 3)}...` : line
  return `\`${cut || ' '}\``
}
// A table reads a pipe as the end of a cell even inside a code span. Escaping it would
// need the backslashes before it escaped too, and a code span prints those doubled, so
// a cell prints a slash in its place.
const cell = (text) => code(text).replace(/\|/g, '/')
const link = (item, prefix = '#') => `[${prefix}${item.number}](${item.url})`
const named = (item) => `${link(item)} ${code(item.title)}`

const capped = (items, limit, render) => {
  const lines = items.slice(0, limit).map(render)
  if (items.length > limit) lines.push(`- and ${items.length - limit} more`)
  return lines
}

// The same cut for a list printed on one line.
const inline = (items) => {
  const links = items.slice(0, LIST_LIMIT).map((item) => link(item))
  if (items.length > LIST_LIMIT) links.push(`and ${items.length - LIST_LIMIT} more`)
  return links.join(', ')
}

const pullsOf = (item) => {
  if (item.pulls.length === 0) return 'none'
  const links = item.pulls
    .slice(0, PULLS_PER_ISSUE)
    .map((pull) => `${link(pull, 'PR #')}${pull.draft ? ' (draft)' : ''}`)
  if (item.pulls.length > PULLS_PER_ISSUE) {
    links.push(`and ${item.pulls.length - PULLS_PER_ISSUE} more`)
  }
  return links.join(', ')
}

const nextActionOf = (item) => {
  const labels = item.pulls
    .slice(0, PULLS_PER_ISSUE)
    .map((pull) => pull.next)
    .filter(Boolean)
  return labels.length > 0 ? labels.map(cell).join(', ') : 'none recorded'
}

const pickUpSection = ({ pickUp }) => {
  const lines = ['## Pick up here', '']
  if (pickUp.items.length === 0) lines.push('Nothing waits on the maintainer.')
  else {
    lines.push(`${plural(pickUp.items.length, 'item waits', 'items wait')} on the maintainer.`, '')
    lines.push(
      ...capped(pickUp.items, LIST_LIMIT, (item) => {
        const ref = item.kind === 'pull' ? link(item, 'PR #') : link(item)
        return `- ${code(item.reason)} ${ref} ${code(item.title)} (changed ${age(item.days)})`
      })
    )
  }
  const { count, oldest } = pickUp.triage
  if (count > 0) {
    lines.push(
      '',
      `${plural(count, 'issue waits', 'issues wait')} for triage. ` +
        `The oldest is ${link(oldest)}, opened ${age(oldest.days)}.`
    )
  }
  return lines
}

const inFlightSection = ({ lanes }) => {
  const rows = lanes.flatMap((lane) =>
    lane.inFlight.map(
      (item) =>
        `| ${cell(lane.title)} | ${link(item)} ${cell(item.title)} | ${item.status ? cell(item.status) : 'none'} | ${pullsOf(item)} | ${nextActionOf(item)} |`
    )
  )
  const shown = rows.slice(0, IN_FLIGHT_LIMIT)
  if (rows.length > IN_FLIGHT_LIMIT) {
    shown.push(`| and ${rows.length - IN_FLIGHT_LIMIT} more | | | | |`)
  }
  const lines = ['## In flight', '']
  if (rows.length === 0) return [...lines, 'No roadmap issue is in flight.']
  return [
    ...lines,
    '| Lane | Issue | Status | Pull request | Next action |',
    '| --- | --- | --- | --- | --- |',
    ...shown
  ]
}

const laneLines = (lane, status) => {
  const role =
    lane.kind === 'lane'
      ? 'standing lane'
      : lane.number === status.currentProgramme
        ? 'current programme'
        : 'later programme'
  const progress =
    lane.total === 0 ? 'no sub-issues' : `${lane.closed} of ${lane.total} sub-issues closed`
  const lines = [`### ${link(lane)} ${code(lane.title)}`, '', `${role}, ${progress}.`, '']
  if (lane.ready.length === 0) lines.push('- Next: nothing is ready.')
  else {
    lines.push(
      ...capped(lane.ready, NEXT_PER_LANE, (item) => {
        const tags = [item.owner, ...(item.queued ? ['queued'] : [])].join(', ')
        return `- Next: ${named(item)} (${tags})`
      })
    )
  }
  if (lane.waiting.length > 0) {
    lines.push(`- Waiting on the maintainer: ${inline(lane.waiting)}`)
  }
  if (lane.blocked.length > 0) {
    lines.push(`- Blocked by an open issue: ${inline(lane.blocked)}`)
  }
  return [...lines, '']
}

const nextSection = (status) => {
  const lines = ['## Next', '']
  if (status.lanes.length === 0) lines.push('The roadmap has no open programme or lane.', '')
  for (const lane of status.lanes.slice(0, LANE_LIMIT)) lines.push(...laneLines(lane, status))
  if (status.lanes.length > LANE_LIMIT) {
    lines.push(`${status.lanes.length - LANE_LIMIT} more programmes and lanes are not shown.`, '')
  }
  const { queued, candidates } = status.queue
  lines.push(`The dispatch list holds ${plural(queued, 'issue')}.`)
  if (candidates.length > 0) {
    lines.push(
      '',
      'Ready for an agent, in roadmap order, and not on the dispatch list:',
      '',
      ...capped(candidates, LIST_LIMIT, (item) => `- ${named(item)} (${code(item.lane)})`)
    )
  }
  return lines
}

const driftSection = ({ drift }) => {
  const lines = ['## Drift', '']
  if (drift.length === 0) return [...lines, 'No check found a disagreement.']
  for (const check of drift) {
    lines.push(`**${check.id}** (${check.items.length}). ${check.summary}`, '')
    lines.push(...capped(check.items, LIST_LIMIT, (item) => `- ${named(item)}`), '')
  }
  return lines
}

export const renderMarkdown = (status, { runUrl = null } = {}) =>
  [
    `# ${TITLE}`,
    '',
    `Computed ${status.generatedAt} from ${link(status.root)} ${code(status.root.title)} by ` +
      '`pnpm roadmap`. A workflow rewrites this issue, so an edit made here is lost. ' +
      'Change the order by reordering sub-issues, and the state by changing labels and statuses.',
    '',
    `${plural(status.counts.openIssues, 'open issue')}, ${status.counts.onRoadmap} on the roadmap, ` +
      `${plural(status.counts.openPulls, 'open pull request')}.`,
    ...(runUrl ? ['', `Run: ${runUrl}`] : []),
    '',
    ...pickUpSection(status),
    '',
    ...inFlightSection(status),
    '',
    ...nextSection(status),
    '',
    ...driftSection(status)
  ]
    .join('\n')
    .trimEnd() + '\n'

// Markdown without the link targets, for a terminal.
export const renderText = (status) => renderMarkdown(status).replace(/\[([^\]]+)\]\([^)]+\)/g, '$1')

export const renderJson = (status) => JSON.stringify(status, null, 2)
