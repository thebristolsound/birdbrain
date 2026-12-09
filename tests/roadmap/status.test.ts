import { describe, expect, it } from 'vitest'
// @ts-expect-error - build script with no type declarations; the tsconfigs exclude scripts/
import { computeStatus } from '../../scripts/roadmap/lib/status.mjs'
import { NOW, ROOT, issue, lane, programme, pull, snapshotOf } from './helpers'

const OLD = '2026-11-20T12:00:00.000Z'
const numbers = (items: { number: number }[]) => items.map((item) => item.number)
const drift = (status: { drift: { id: string; items: { number: number }[] }[] }, id: string) =>
  numbers(status.drift.find((check) => check.id === id)?.items ?? [])

describe('computeStatus lanes', () => {
  it('lists programmes and lanes in the order of the roadmap sub-issues', () => {
    const status = computeStatus(
      snapshotOf({
        root: ROOT,
        children: { 1: [programme(20), lane(10), programme(30)], 20: [issue(21)] }
      }),
      { now: NOW }
    )
    expect(numbers(status.lanes)).toEqual([20, 10, 30])
    expect(status.lanes.map((entry: { kind: string }) => entry.kind)).toEqual([
      'programme',
      'lane',
      'programme'
    ])
  })

  it('takes the first open programme as the current one, skipping a closed one', () => {
    const status = computeStatus(
      snapshotOf({
        root: ROOT,
        children: { 1: [programme(20, { state: 'closed' }), lane(10), programme(30)] }
      }),
      { now: NOW }
    )
    expect(status.currentProgramme).toBe(30)
    expect(numbers(status.lanes)).toEqual([10, 30])
  })

  it('reports no current programme when none is open', () => {
    const status = computeStatus(snapshotOf({ root: ROOT, children: { 1: [lane(10)] } }), {
      now: NOW
    })
    expect(status.currentProgramme).toBeNull()
  })

  it('counts closed sub-issues as the progress of a lane', () => {
    const status = computeStatus(
      snapshotOf({
        root: ROOT,
        children: {
          1: [programme(20, { subTotal: 3 })],
          20: [issue(21, { state: 'closed' }), issue(22, { state: 'closed' }), issue(23)]
        }
      }),
      { now: NOW }
    )
    expect(status.lanes[0]).toMatchObject({ total: 3, closed: 2 })
  })

  it('sorts each open sub-issue into exactly one of in flight, waiting, blocked and ready', () => {
    const status = computeStatus(
      snapshotOf({
        root: ROOT,
        children: {
          1: [programme(20, { subTotal: 6 })],
          20: [
            issue(21, { status: 'In progress' }),
            issue(22, { status: 'In review' }),
            issue(23),
            issue(24, { labels: ['needs-decision'] }),
            issue(25, { blockedBy: 1 }),
            issue(26, { labels: ['ready-for-agent'] })
          ]
        },
        pulls: [pull(90, { closes: [23], draft: true, labels: ['next: wait'] })]
      }),
      { now: NOW }
    )
    const [entry] = status.lanes
    expect(numbers(entry.inFlight)).toEqual([21, 22, 23])
    expect(numbers(entry.waiting)).toEqual([24])
    expect(numbers(entry.blocked)).toEqual([25])
    expect(numbers(entry.ready)).toEqual([26])
    expect(entry.inFlight[2].pulls).toEqual([
      {
        number: 90,
        url: 'https://github.com/acme/widgets/pull/90',
        draft: true,
        next: 'next: wait'
      }
    ])
  })

  it('keeps a blocked issue out of ready even when it is ready for an agent', () => {
    const status = computeStatus(
      snapshotOf({
        root: ROOT,
        children: {
          1: [programme(20, { subTotal: 2 })],
          20: [issue(21, { blockedBy: 2, labels: ['ready-for-agent'] }), issue(22)]
        }
      }),
      { now: NOW }
    )
    expect(numbers(status.lanes[0].ready)).toEqual([22])
  })

  it('replaces a sub-issue that has open sub-issues with those sub-issues, in order', () => {
    const status = computeStatus(
      snapshotOf({
        root: ROOT,
        children: {
          1: [programme(20, { subTotal: 3 })],
          20: [issue(21), issue(22, { subTotal: 3 }), issue(23)],
          22: [issue(221, { state: 'closed' }), issue(222), issue(223)]
        }
      }),
      { now: NOW }
    )
    expect(numbers(status.lanes[0].ready)).toEqual([21, 222, 223, 23])
  })

  it('names who takes a ready issue from its triage label', () => {
    const status = computeStatus(
      snapshotOf({
        root: ROOT,
        children: {
          1: [lane(10, { subTotal: 3 })],
          10: [
            issue(11, { labels: ['ready-for-agent', 'queued'] }),
            issue(12, { labels: ['ready-for-human'] }),
            issue(13)
          ]
        }
      }),
      { now: NOW }
    )
    expect(
      status.lanes[0].ready.map((item: { owner: string; queued: boolean }) => [
        item.owner,
        item.queued
      ])
    ).toEqual([
      ['agent', true],
      ['human', false],
      ['untriaged', false]
    ])
  })
})

describe('computeStatus pick up here', () => {
  it('lists pull requests the maintainer owes an action on, the most finished first', () => {
    const status = computeStatus(
      snapshotOf({
        root: ROOT,
        children: { 1: [lane(10)] },
        pulls: [
          pull(90, { labels: ['next: review'] }),
          pull(91, { labels: ['next: merge'] }),
          pull(92, { labels: ['next: wait'] }),
          pull(93, { labels: ['next: fix'] }),
          pull(94, { labels: ['pr:needs-verification'] }),
          pull(95, { labels: ['next: approve'] })
        ]
      }),
      { now: NOW }
    )
    expect(status.pickUp.items.map((item: { reason: string }) => item.reason)).toEqual([
      'next: merge',
      'next: approve',
      'next: review',
      'pr:needs-verification'
    ])
  })

  it('lists issues that wait on the maintainer after the pull requests, oldest change first', () => {
    const status = computeStatus(
      snapshotOf({
        root: ROOT,
        children: { 1: [lane(10)] },
        loose: [
          issue(50, { labels: ['needs-decision'] }),
          issue(51, { labels: ['awaiting-maintainer'], updatedAt: OLD }),
          issue(52, { labels: ['ready-for-agent'] })
        ],
        pulls: [pull(90, { labels: ['next: merge'] })]
      }),
      { now: NOW }
    )
    expect(
      status.pickUp.items.map((item: { kind: string; number: number }) => item.number)
    ).toEqual([90, 51, 50])
    expect(status.pickUp.items[1]).toMatchObject({ reason: 'awaiting-maintainer', days: 16 })
  })

  it('counts the issues that wait for triage and names the oldest', () => {
    const status = computeStatus(
      snapshotOf({
        root: ROOT,
        children: { 1: [lane(10)] },
        loose: [
          issue(60, { labels: ['needs-triage'] }),
          issue(61, { labels: ['needs-triage'], createdAt: OLD })
        ]
      }),
      { now: NOW }
    )
    expect(status.pickUp.triage).toMatchObject({ count: 2, oldest: { number: 61, days: 16 } })
  })

  it('reports an empty triage queue as zero with no oldest issue', () => {
    const status = computeStatus(snapshotOf({ root: ROOT, children: { 1: [lane(10)] } }), {
      now: NOW
    })
    expect(status.pickUp).toEqual({ items: [], triage: { count: 0, oldest: null } })
  })
})

describe('computeStatus queue', () => {
  it('offers ready agent work that is not queued and not pipeline work, in roadmap order', () => {
    const status = computeStatus(
      snapshotOf({
        root: ROOT,
        children: {
          1: [programme(20, { subTotal: 2 }), lane(10, { subTotal: 4 })],
          20: [
            issue(21, { labels: ['ready-for-agent'] }),
            issue(22, { labels: ['ready-for-human'] })
          ],
          10: [
            issue(11, { labels: ['ready-for-agent', 'queued'] }),
            issue(12, { labels: ['ready-for-agent', 'process'] }),
            issue(13, { labels: ['ready-for-agent'], blockedBy: 1 }),
            issue(14, { labels: ['ready-for-agent'] })
          ]
        }
      }),
      { now: NOW }
    )
    expect(status.queue.queued).toBe(1)
    expect(status.queue.candidates).toEqual([
      expect.objectContaining({ number: 21, lane: 'Programme 20' }),
      expect.objectContaining({ number: 14, lane: 'Lane 10' })
    ])
  })
})

describe('computeStatus drift', () => {
  it('finds nothing on a consistent roadmap', () => {
    const status = computeStatus(
      snapshotOf({
        root: ROOT,
        children: { 1: [programme(20, { subTotal: 1 }), lane(10)], 20: [issue(21)] }
      }),
      { now: NOW }
    )
    expect(status.drift).toEqual([])
  })

  it('flags a roadmap sub-issue that is neither a programme nor a lane', () => {
    const status = computeStatus(
      snapshotOf({
        root: ROOT,
        children: { 1: [lane(10), issue(40), issue(41, { state: 'closed' })] }
      }),
      { now: NOW }
    )
    expect(drift(status, 'stray-root-child')).toEqual([40])
    expect(numbers(status.lanes)).toEqual([10])
  })

  it('flags queued and blocking issues that sit outside the roadmap, and not those inside', () => {
    const status = computeStatus(
      snapshotOf({
        root: ROOT,
        children: {
          1: [lane(10, { subTotal: 2 })],
          10: [issue(11, { labels: ['queued'] }), issue(12, { labels: ['severity:blocking'] })]
        },
        loose: [issue(70, { labels: ['queued'] }), issue(71, { labels: ['severity:blocking'] })]
      }),
      { now: NOW }
    )
    expect(drift(status, 'queued-off-roadmap')).toEqual([70])
    expect(drift(status, 'blocking-off-roadmap')).toEqual([71])
  })

  it('flags a queued issue that is blocked or waits on the maintainer', () => {
    const status = computeStatus(
      snapshotOf({
        root: ROOT,
        children: {
          1: [lane(10, { subTotal: 3 })],
          10: [
            issue(11, { labels: ['queued'], blockedBy: 1 }),
            issue(12, { labels: ['queued', 'needs-decision'] }),
            issue(13, { labels: ['queued'] })
          ]
        }
      }),
      { now: NOW }
    )
    expect(drift(status, 'queued-not-ready')).toEqual([11, 12])
  })

  it('flags an open parent whose sub-issues are all closed, except a standing lane', () => {
    const status = computeStatus(
      snapshotOf({
        root: ROOT,
        children: {
          1: [programme(20, { subTotal: 1 }), lane(10, { subTotal: 2 })],
          20: [issue(21, { state: 'closed' })],
          10: [issue(11, { state: 'closed' }), issue(12, { subTotal: 1 })],
          12: [issue(121, { state: 'closed' })]
        }
      }),
      { now: NOW }
    )
    expect(drift(status, 'finished-parent')).toEqual([12, 20])
  })

  it('flags an open issue under a closed parent', () => {
    const status = computeStatus(
      snapshotOf({
        root: ROOT,
        children: {
          1: [lane(10, { subTotal: 1 })],
          10: [issue(11, { state: 'closed', subTotal: 2 })],
          11: [issue(111), issue(112, { state: 'closed' })]
        }
      }),
      { now: NOW }
    )
    expect(drift(status, 'open-under-closed')).toEqual([111])
  })

  it('flags a programme with no sub-issues', () => {
    const status = computeStatus(
      snapshotOf({ root: ROOT, children: { 1: [programme(20), lane(10)] } }),
      { now: NOW }
    )
    expect(drift(status, 'no-slices')).toEqual([20])
  })

  it('flags work marked under way with no pull request and no change for a week', () => {
    const status = computeStatus(
      snapshotOf({
        root: ROOT,
        children: {
          1: [lane(10, { subTotal: 3 })],
          10: [
            issue(11, { status: 'In progress', updatedAt: OLD }),
            issue(12, { status: 'In progress' }),
            issue(13, { status: 'In review', updatedAt: OLD })
          ]
        },
        pulls: [pull(90, { closes: [13] })]
      }),
      { now: NOW }
    )
    expect(drift(status, 'stalled')).toEqual([11])
  })

  it('flags triage that has waited a week, and not triage opened yesterday', () => {
    const status = computeStatus(
      snapshotOf({
        root: ROOT,
        children: { 1: [lane(10)] },
        loose: [
          issue(60, { labels: ['needs-triage'] }),
          issue(61, { labels: ['needs-triage'], createdAt: '2026-11-29T12:00:00.000Z' })
        ]
      }),
      { now: NOW }
    )
    expect(drift(status, 'stale-triage')).toEqual([61])
  })
})

describe('computeStatus totals', () => {
  it('counts open issues, open pull requests and the open work on the roadmap', () => {
    const status = computeStatus(
      snapshotOf({
        root: ROOT,
        children: {
          1: [lane(10, { subTotal: 2 })],
          10: [issue(11), issue(12, { state: 'closed' })]
        },
        loose: [issue(70)],
        pulls: [pull(90)]
      }),
      { now: NOW }
    )
    expect(status.counts).toEqual({ openIssues: 4, openPulls: 1, onRoadmap: 1 })
    expect(status.generatedAt).toBe('2026-12-06T12:00:00.000Z')
    expect(status.root).toMatchObject({ number: 1, title: 'Delivery roadmap' })
  })
})
