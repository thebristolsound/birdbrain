import { describe, expect, it } from 'vitest'
// @ts-expect-error - script with no declarations
import { collectPipeline, renderPipeline } from '../../scripts/repo-health/lib/pipeline.mjs'
import {
  buildReport,
  encodeState,
  decodeState,
  statusChanges,
  renderMarkdown
  // @ts-expect-error - script with no declarations
} from '../../scripts/repo-health/lib/report.mjs'

const now = Date.parse('2026-12-02T12:00:00Z')
const repo = 'owner/repo'
const pr = {
  number: 7,
  user: { login: 'birdbrain-agent' },
  labels: [{ name: 'agent-pr' }],
  body: 'Closes #5',
  created_at: '2026-11-20T00:00:00Z',
  updated_at: '2026-12-01T00:00:00Z',
  merged_at: '2026-12-01T00:00:00Z'
}
const context = (responses: Record<string, unknown>) => ({
  now,
  repo,
  gh: ([path]: string[]) => {
    if (!(path in responses)) throw new Error('missing fixture ' + path)
    return responses[path]
  }
})
const fixtures = () => ({
  [`repos/${repo}/pulls/7/commits?per_page=100&page=1`]: [
    { author: { login: 'owner' }, commit: { author: { date: '2026-11-30T00:00:00Z' } } }
  ],
  [`repos/${repo}/pulls?state=all&sort=updated&direction=desc&per_page=100&page=1`]: [pr],
  [`repos/${repo}/issues/7/comments?per_page=100&page=1`]: [],
  [`repos/${repo}/issues/7/events?per_page=100&page=1`]: [
    {
      event: 'labeled',
      label: { name: 'break-glass' },
      actor: { login: 'owner' },
      created_at: '2026-11-30T12:00:00Z'
    },
    {
      event: 'labeled',
      label: { name: 'approved' },
      actor: { login: 'outsider' },
      created_at: '2026-11-30T12:00:00Z'
    }
  ],
  [`repos/${repo}/issues/5/comments?per_page=100&page=1`]: [
    {
      user: { login: 'birdbrain-agent' },
      body: 'Dispatch slot claimed for this issue; a cycle is starting.',
      created_at: '2026-11-30T12:00:00Z'
    }
  ],
  [`repos/${repo}/issues/5/events?per_page=100&page=1`]: [
    {
      event: 'labeled',
      label: { name: 'queued' },
      actor: { login: 'owner' },
      created_at: '2026-11-30T00:00:00Z'
    }
  ]
})
const get = (result: { metrics: { id: string; value: number | null }[] }, id: string) =>
  result.metrics.find((row) => row.id === id)?.value

describe('descriptive pipeline observations', () => {
  it('counts trusted intervention records in the window and uses the latest queue entry', () => {
    const data = fixtures() as Record<string, unknown>
    const at = '2026-11-30T12:00:00Z'
    data[`repos/${repo}/issues/7/events?per_page=100&page=1`] = [
      { event: 'unlabeled', label: { name: 'approved' } },
      { event: 'labeled', label: { name: 'approved' }, actor: { login: 'owner' }, created_at: at },
      {
        event: 'labeled',
        label: { name: 'break-glass' },
        actor: { login: 'owner' },
        created_at: '2026-11-01T00:00:00Z'
      }
    ]
    data[`repos/${repo}/issues/7/comments?per_page=100&page=1`] = [
      {
        user: { login: 'owner' },
        created_at: at,
        body: '> [!NOTE]\n> Written on behalf of the maintainer.\n\nOverride record\nReason'
      },
      { user: { login: 'outsider' }, created_at: at, body: 'Override record' },
      { user: { login: 'owner' }, created_at: '2026-11-01T00:00:00Z', body: 'Override record' }
    ]
    data[`repos/${repo}/issues/5/events?per_page=100&page=1`] = [
      {
        event: 'labeled',
        label: { name: 'queued' },
        actor: { login: 'owner' },
        created_at: '2026-11-28T00:00:00Z'
      },
      {
        event: 'unlabeled',
        label: { name: 'queued' },
        actor: { login: 'owner' },
        created_at: '2026-11-29T00:00:00Z'
      },
      {
        event: 'labeled',
        label: { name: 'queued' },
        actor: { login: 'owner' },
        created_at: '2026-11-30T00:00:00Z'
      }
    ]
    const result = collectPipeline(context(data))
    expect(get(result, 'approval-events')).toBe(1)
    expect(get(result, 'break-glass-events')).toBe(0)
    expect(get(result, 'override-records')).toBe(1)
    expect(get(result, 'queue-to-merge')).toBe(24)
  })

  it.each([
    [
      'commit identity',
      'pulls/7/commits',
      [{ commit: { author: { date: '2026-11-30T00:00:00Z' } } }],
      'maintainer-commits'
    ],
    [
      'label actor',
      'issues/7/events',
      [{ event: 'labeled', label: { name: 'approved' }, created_at: '2026-11-30T00:00:00Z' }],
      'approval-events'
    ],
    [
      'comment identity',
      'issues/7/comments',
      [{ created_at: '2026-11-30T00:00:00Z', body: 'Override record' }],
      'override-records'
    ],
    [
      'queue date',
      'issues/5/events',
      [{ event: 'labeled', label: { name: 'queued' }, actor: { login: 'owner' } }],
      'queue-to-merge'
    ],
    ['cycle record', 'issues/5/comments', [], 'queue-to-merge']
  ])('keeps a missing %s unknown', (_name, endpoint, rows, metric) => {
    const data = fixtures() as Record<string, unknown>
    data[`repos/${repo}/${endpoint}?per_page=100&page=1`] = rows
    const result = collectPipeline(context(data))
    expect(get(result, metric)).toBeNull()
    expect(get(result, 'agent-merges')).toBe(1)
  })

  it('keeps an unterminated paginated history unknown instead of reporting a partial count', () => {
    const base = context(fixtures())
    let reads = 0
    const result = collectPipeline({
      ...base,
      gh: ([endpoint]: string[]) => {
        if (!endpoint.includes('/pulls/7/commits?')) return base.gh([endpoint])
        reads++
        return Array.from({ length: 100 }, () => ({
          author: { login: 'owner' },
          commit: { author: { date: '2026-11-30T00:00:00Z' } }
        }))
      }
    })
    expect(reads).toBe(20)
    expect(get(result, 'maintainer-commits')).toBeNull()
    expect(get(result, 'agent-merges')).toBe(1)
  })

  it('counts merges in the window even when created earlier, authenticates overrides and measures queue hours', () => {
    const result = collectPipeline(context(fixtures()))
    expect(get(result, 'agent-merges')).toBe(1)
    expect(get(result, 'break-glass-events')).toBe(1)
    expect(get(result, 'approval-events')).toBe(0)
    expect(get(result, 'maintainer-commits')).toBe(1)
    expect(get(result, 'queue-to-merge')).toBe(24)
    expect(get(result, 'fix-rounds')).toBeNull()
    expect(get(result, 'false-failed-reviews')).toBeNull()
    expect(renderPipeline(result).join('\n')).toContain('24.00 h')
  })

  it('keeps missing histories unknown, while a complete empty event cohort is zero', () => {
    const responses = fixtures() as Record<string, unknown>
    delete responses[`repos/${repo}/issues/7/events?per_page=100&page=1`]
    const partial = collectPipeline(context(responses))
    expect(get(partial, 'break-glass-events')).toBeNull()
    expect(get(partial, 'agent-merges')).toBe(1)
    const empty = collectPipeline(
      context({
        [`repos/${repo}/pulls?state=all&sort=updated&direction=desc&per_page=100&page=1`]: []
      })
    )
    expect(get(empty, 'agent-merges')).toBe(0)
    expect(get(empty, 'queue-to-merge')).toBeNull()
    expect(
      collectPipeline({ now, gh: null }).metrics.every(
        (row: { value: unknown }) => row.value === null
      )
    ).toBe(true)
  })

  it('does not turn a pipeline value into a health grade or notification', () => {
    const pipeline = collectPipeline(context(fixtures()))
    const base = buildReport({
      commit: 'a'.repeat(40),
      measuredAt: new Date(now).toISOString(),
      dirty: false,
      results: []
    })
    const report = { ...base, pipeline }
    const decoded = decodeState(encodeState(report)).state
    expect(decoded.pipeline.values['agent-merges']).toBe(1)
    expect(
      statusChanges(report, { ...decoded, pipeline: { values: { 'agent-merges': 900 } } })
    ).toEqual([])
    expect(report.counts).toEqual({ within: 0, outside: 0, notMeasured: 0 })
    expect(renderMarkdown(report, { state: decoded })).toContain('Pipeline observations')
  })
})

it('surfaces partial comments and commits, removed queue entries, and incomplete pull metadata', () => {
  const data = fixtures() as Record<string, unknown>
  delete data[`repos/${repo}/issues/7/comments?per_page=100&page=1`]
  delete data[`repos/${repo}/pulls/7/commits?per_page=100&page=1`]
  data[`repos/${repo}/issues/5/events?per_page=100&page=1`] = [
    { event: 'unlabeled', label: { name: 'queued' }, created_at: '2026-11-30T00:00:00Z' }
  ]
  const result = collectPipeline(context(data))
  expect(get(result, 'override-records')).toBeNull()
  expect(get(result, 'maintainer-commits')).toBeNull()
  expect(get(result, 'queue-to-merge')).toBeNull()
  expect(result.fleet.incompletePulls).toBe(1)
  const malformed = fixtures() as Record<string, unknown>
  malformed[`repos/${repo}/pulls?state=all&sort=updated&direction=desc&per_page=100&page=1`] = [
    { ...pr, merged_at: undefined }
  ]
  expect(
    collectPipeline(context(malformed)).metrics.every(
      (row: { value: unknown }) => row.value === null
    )
  ).toBe(true)
})
