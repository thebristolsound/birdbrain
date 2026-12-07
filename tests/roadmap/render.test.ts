import { describe, expect, it } from 'vitest'
import {
  renderJson,
  renderMarkdown,
  renderText
  // @ts-expect-error - build script with no type declarations; the tsconfigs exclude scripts/
} from '../../scripts/roadmap/lib/render.mjs'
// @ts-expect-error - build script with no type declarations; the tsconfigs exclude scripts/
import { computeStatus } from '../../scripts/roadmap/lib/status.mjs'
import { NOW, ROOT, issue, lane, programme, pull, snapshotOf } from './helpers'

const OLD = '2026-11-20T12:00:00.000Z'

const FULL = computeStatus(
  snapshotOf({
    root: ROOT,
    children: {
      1: [programme(20, { subTotal: 4 }), lane(10, { subTotal: 2 }), programme(30)],
      20: [
        issue(21, { state: 'closed' }),
        issue(22, { status: 'In review' }),
        issue(23, { labels: ['ready-for-agent', 'queued'] }),
        issue(24, { labels: ['needs-decision'] })
      ],
      10: [issue(11, { blockedBy: 1 }), issue(12, { labels: ['ready-for-agent'] })]
    },
    loose: [issue(60, { labels: ['needs-triage'], createdAt: OLD })],
    pulls: [pull(90, { closes: [22], labels: ['next: merge'] })]
  }),
  { now: NOW }
)

const EMPTY = computeStatus(
  snapshotOf({ root: ROOT, children: { 1: [lane(10, { subTotal: 1 })], 10: [issue(11)] } }),
  { now: NOW }
)

describe('renderMarkdown', () => {
  const markdown = renderMarkdown(FULL, { runUrl: 'https://example.test/run/1' })

  it('opens with when and what it was computed from, and the totals', () => {
    expect(markdown).toMatch(/^# Roadmap status\n\nComputed 2026-12-06T12:00:00.000Z from /)
    expect(markdown).toContain('[#1](https://github.com/acme/widgets/issues/1) `Delivery roadmap`')
    expect(markdown).toContain('10 open issues, 5 on the roadmap, 1 open pull request.')
    expect(markdown).toContain('Run: https://example.test/run/1')
  })

  it('lists what waits on the maintainer with the reason and the age', () => {
    expect(markdown).toContain('2 items wait on the maintainer.')
    expect(markdown).toContain(
      '- `next: merge` [PR #90](https://github.com/acme/widgets/pull/90) `Pull 90` (changed 1 day ago)'
    )
    expect(markdown).toContain(
      '- `needs-decision` [#24](https://github.com/acme/widgets/issues/24) `Issue 24` (changed 1 day ago)'
    )
    expect(markdown).toContain(
      '1 issue waits for triage. The oldest is [#60](https://github.com/acme/widgets/issues/60), opened 16 days ago.'
    )
  })

  it('gives each issue in flight a row with its lane, status, pull request and next action', () => {
    expect(markdown).toContain(
      '| `Programme 20` | [#22](https://github.com/acme/widgets/issues/22) `Issue 22` | `In review` | [PR #90](https://github.com/acme/widgets/pull/90) | `next: merge` |'
    )
  })

  it('says for each lane what it is, how far along it is and what comes next', () => {
    expect(markdown).toContain('current programme, 1 of 4 sub-issues closed.')
    expect(markdown).toContain(
      '- Next: [#23](https://github.com/acme/widgets/issues/23) `Issue 23` (agent, queued)'
    )
    expect(markdown).toContain(
      '- Waiting on the maintainer: [#24](https://github.com/acme/widgets/issues/24)'
    )
    expect(markdown).toContain('standing lane, 0 of 2 sub-issues closed.')
    expect(markdown).toContain(
      '- Blocked by an open issue: [#11](https://github.com/acme/widgets/issues/11)'
    )
    expect(markdown).toContain('later programme, no sub-issues.')
    expect(markdown).toContain('- Next: nothing is ready.')
  })

  it('reports the dispatch list and the candidates for it', () => {
    expect(markdown).toContain('The dispatch list holds 1 issue.')
    expect(markdown).toContain(
      '- [#12](https://github.com/acme/widgets/issues/12) `Issue 12` (`Lane 10`)'
    )
  })

  it('names each drift check with its count and its issues', () => {
    expect(markdown).toContain('**no-slices** (1). The programme has no sub-issues')
    expect(markdown).not.toContain('**queued-not-ready**')
    expect(markdown).toContain('**stale-triage** (1).')
  })

  it('says so when a section has nothing in it', () => {
    const markdown = renderMarkdown(EMPTY)
    expect(markdown).toContain('Nothing waits on the maintainer.')
    expect(markdown).toContain('No roadmap issue is in flight.')
    expect(markdown).toContain('No check found a disagreement.')
    expect(markdown).toContain('The dispatch list holds 0 issues.')
    expect(markdown).not.toContain('Run:')
    expect(markdown).not.toContain('for triage')
  })

  it('cuts a long list and counts the rest, so the issue body stays bounded', () => {
    const many = Array.from({ length: 40 }, (_, index) =>
      issue(100 + index, { labels: ['needs-decision', 'queued', 'ready-for-agent'] })
    )
    const status = computeStatus(
      snapshotOf({
        root: ROOT,
        children: { 1: [lane(10, { subTotal: 40 })], 10: many },
        loose: Array.from({ length: 40 }, (_, index) =>
          issue(200 + index, { labels: ['queued', 'severity:blocking'] })
        )
      }),
      { now: NOW }
    )
    const markdown = renderMarkdown(status)
    expect(markdown).toContain('40 items wait on the maintainer.')
    expect(markdown.match(/- and 30 more/g)?.length).toBe(4)
    expect(markdown).toContain('[#109](https://github.com/acme/widgets/issues/109), and 30 more')
    expect(markdown.length).toBeLessThan(12_000)
  })

  it('cuts the ready work of a lane at three', () => {
    const status = computeStatus(
      snapshotOf({
        root: ROOT,
        children: {
          1: [lane(10, { subTotal: 5 })],
          10: [issue(11), issue(12), issue(13), issue(14), issue(15)]
        }
      }),
      { now: NOW }
    )
    const markdown = renderMarkdown(status)
    expect(markdown.match(/- Next: /g)?.length).toBe(3)
    expect(markdown).toContain('- and 2 more')
  })

  it('prints every title as one code span, where GitHub renders no mention, link or comment', () => {
    const hostile = 'ping @octocat <!-- hide ![x](https://evil.test) \\[y\\](z) #1 `tick`\nsecond'
    const status = computeStatus(
      snapshotOf({
        root: ROOT,
        children: {
          1: [lane(10, { title: hostile, subTotal: 2 })],
          10: [issue(11, { title: hostile, status: 'In progress' }), issue(12, { title: hostile })]
        },
        loose: [issue(60, { title: hostile, labels: ['needs-decision', 'severity:blocking'] })],
        pulls: [pull(90, { title: hostile, labels: ['next: merge'] })]
      }),
      { now: NOW }
    )
    const markdown = renderMarkdown(status)
    const span = "`ping @octocat <!-- hide ![x](https://evil.test) \\[y\\](z) #1 'tick' second`"
    // Take every span away: what is left is the text GitHub parses as Markdown.
    const outside = markdown.split(span).join('')
    expect(markdown.split(span).length - 1).toBe(7)
    expect(outside).not.toContain('octocat')
    expect(outside).not.toContain('evil.test')
    expect(outside).not.toContain('<!--')
    expect(outside).not.toContain('tick')
  })

  it('prints a slash for a pipe in a table cell and nowhere else', () => {
    const status = computeStatus(
      snapshotOf({
        root: ROOT,
        children: {
          1: [lane(10, { subTotal: 2 })],
          10: [issue(11, { title: 'a | b', status: 'In progress' }), issue(12, { title: 'c | d' })]
        }
      }),
      { now: NOW }
    )
    const markdown = renderMarkdown(status)
    expect(markdown).toContain('`a / b` | `In progress` |')
    expect(markdown).toContain('- Next: [#12](https://github.com/acme/widgets/issues/12) `c | d`')
  })

  it('cuts a long title', () => {
    const status = computeStatus(
      snapshotOf({
        root: ROOT,
        children: { 1: [lane(10, { subTotal: 1 })], 10: [issue(11, { title: 'x'.repeat(500) })] }
      }),
      { now: NOW }
    )
    expect(renderMarkdown(status)).toContain(`\`${'x'.repeat(117)}...\` (untriaged)`)
  })

  it('cuts the in-flight table, the lanes and the pull requests of one issue', () => {
    const lanes = Array.from({ length: 25 }, (_, index) => lane(1000 + index, { subTotal: 2 }))
    const children: Record<number, ReturnType<typeof issue>[]> = { 1: lanes }
    for (const entry of lanes) {
      children[entry.number] = [
        issue(entry.number * 10, { status: 'In progress' }),
        issue(entry.number * 10 + 1, { status: 'In progress' })
      ]
    }
    const status = computeStatus(
      snapshotOf({
        root: ROOT,
        children,
        pulls: Array.from({ length: 6 }, (_, index) =>
          pull(90 + index, { closes: [10000], labels: [`next: step ${index}`] })
        )
      }),
      { now: NOW }
    )
    const markdown = renderMarkdown(status)
    expect(markdown.match(/^\| `Lane /gm)?.length).toBe(25)
    expect(markdown).toContain('| and 25 more | | | | |')
    expect(markdown.match(/^### /gm)?.length).toBe(20)
    expect(markdown).toContain('5 more programmes and lanes are not shown.')
    expect(markdown).toContain(
      '[PR #92](https://github.com/acme/widgets/pull/92), and 3 more | `next: step 0`, `next: step 1`, `next: step 2` |'
    )
  })
})

describe('renderText and renderJson', () => {
  it('prints the same status without link targets', () => {
    const text = renderText(FULL)
    expect(text).toContain('- `next: merge` PR #90 `Pull 90` (changed 1 day ago)')
    expect(text).not.toContain('https://github.com')
  })

  it('prints the status as JSON an agent can read back', () => {
    expect(JSON.parse(renderJson(FULL))).toEqual(FULL)
  })
})
