import { describe, expect, it } from 'vitest'
// @ts-expect-error - build script with no type declarations; the tsconfigs exclude scripts/
import { readSnapshot } from '../../scripts/roadmap/lib/read.mjs'
import { fakeGh, pullsPage, rawIssue } from './gh'

const REPO = 'acme/widgets'
const OPEN = `repos/${REPO}/issues?state=open&per_page=100`
const subs = (number: number) => `repos/${REPO}/issues/${number}/sub_issues?per_page=100`

const ROOT = rawIssue(1, { labels: [{ name: 'roadmap:root' }], subs: 2 })

describe('readSnapshot', () => {
  it('reads open issues, the tree in GitHub order and the open pull requests', () => {
    const gh = fakeGh({
      [OPEN]: [
        [ROOT, rawIssue(10, { subs: 2, parent: 1 }), rawIssue(12, { parent: 10, blockedBy: 1 })],
        [rawIssue(70, { status: null }), { ...rawIssue(99), pull_request: {} }]
      ],
      [subs(1)]: [[rawIssue(10, { subs: 2, parent: 1 }), rawIssue(20, { parent: 1 })]],
      [subs(10)]: [
        [rawIssue(12, { parent: 10, blockedBy: 1 }), rawIssue(11, { parent: 10, state: 'closed' })]
      ],
      graphql: [pullsPage([{ number: 90, closes: [12], labels: ['next: merge'], draft: true }])]
    })
    const snapshot = readSnapshot({ gh, repo: REPO })

    expect(snapshot.root.number).toBe(1)
    expect(snapshot.issues.map((entry: { number: number }) => entry.number)).toEqual([
      1, 10, 12, 70
    ])
    expect(Object.keys(snapshot.children)).toEqual(['1', '10'])
    expect(snapshot.children[10].map((entry: { number: number }) => entry.number)).toEqual([12, 11])
    expect(snapshot.children[10][0]).toMatchObject({
      number: 12,
      state: 'open',
      status: 'Backlog',
      parent: 10,
      blockedBy: 1,
      subTotal: 0,
      url: 'https://github.com/acme/widgets/issues/12'
    })
    expect(snapshot.children[10][1]).toMatchObject({ state: 'closed', stateReason: 'completed' })
    expect(snapshot.issues[3].status).toBeNull()
    expect(snapshot.pulls).toEqual([
      {
        number: 90,
        title: 'Pull 90',
        url: 'https://github.com/acme/widgets/pull/90',
        draft: true,
        updatedAt: '2026-12-05T12:00:00Z',
        labels: ['next: merge'],
        closes: [12]
      }
    ])
  })

  it('asks for the sub-issues of a parent only when it has some', () => {
    const gh = fakeGh({
      [OPEN]: [[ROOT]],
      [subs(1)]: [[rawIssue(10, { parent: 1 }), rawIssue(20, { parent: 1, subs: 1 })]],
      [subs(20)]: [[rawIssue(21, { parent: 20 })]],
      graphql: [pullsPage([])]
    })
    readSnapshot({ gh, repo: REPO })
    expect(gh.calls.filter((endpoint) => endpoint.includes('sub_issues'))).toEqual([
      subs(1),
      subs(20)
    ])
  })

  it('follows every page of open pull requests', () => {
    const gh = fakeGh({
      [OPEN]: [[ROOT]],
      [subs(1)]: [[rawIssue(10, { parent: 1 })]],
      graphql: [pullsPage([{ number: 90 }], 'CURSOR'), pullsPage([{ number: 91 }])]
    })
    const snapshot = readSnapshot({ gh, repo: REPO })
    expect(snapshot.pulls.map((entry: { number: number }) => entry.number)).toEqual([90, 91])
    expect(gh.graphqlArgs[1]).toContain('after=CURSOR')
  })

  it('fails when no open issue carries the root label', () => {
    const gh = fakeGh({ [OPEN]: [[rawIssue(10)]] })
    expect(() => readSnapshot({ gh, repo: REPO })).toThrow(
      'no open issue carries the roadmap:root label'
    )
  })

  it('fails when two open issues carry the root label', () => {
    const gh = fakeGh({
      [OPEN]: [[ROOT, rawIssue(2, { labels: [{ name: 'roadmap:root' }], subs: 1 })]]
    })
    expect(() => readSnapshot({ gh, repo: REPO })).toThrow(
      'more than one open issue carries the roadmap:root label: #1, #2'
    )
  })

  it('fails when the roadmap issue has no sub-issues', () => {
    const gh = fakeGh({ [OPEN]: [[rawIssue(1, { labels: [{ name: 'roadmap:root' }] })]] })
    expect(() => readSnapshot({ gh, repo: REPO })).toThrow('the roadmap issue #1 has no sub-issues')
  })

  it('fails when the issue list is not a list of pages', () => {
    expect(() => readSnapshot({ gh: fakeGh({ [OPEN]: [] }), repo: REPO })).toThrow(
      'GitHub returned no issue list'
    )
    expect(() => readSnapshot({ gh: fakeGh({ [OPEN]: { message: 'x' } }), repo: REPO })).toThrow(
      'GitHub returned no issue list'
    )
  })

  it('fails when a sub-issue list cannot be read, instead of showing the lane as empty', () => {
    const gh = fakeGh({ [OPEN]: [[ROOT]], [subs(1)]: {} })
    expect(() => readSnapshot({ gh, repo: REPO })).toThrow(
      'GitHub returned no sub-issue list for #1'
    )
  })

  it('fails when a parent that has sub-issues lists none', () => {
    const gh = fakeGh({ [OPEN]: [[ROOT]], [subs(1)]: [[]] })
    expect(() => readSnapshot({ gh, repo: REPO })).toThrow(
      'GitHub listed no sub-issues for #1, which has some'
    )
  })

  it('fails on a sub-issue from another repository, instead of reading the local number', () => {
    const gh = fakeGh({
      [OPEN]: [[ROOT]],
      [subs(1)]: [[rawIssue(10, { parent: 1 }), rawIssue(20, { repo: 'other/place', subs: 1 })]],
      [subs(20)]: [[rawIssue(21, { parent: 20 })]]
    })
    expect(() => readSnapshot({ gh, repo: REPO })).toThrow(
      'a sub-issue of #1 is not in acme/widgets: https://github.com/other/place/issues/20'
    )
    expect(gh.calls).not.toContain(subs(20))
  })

  it('fails on a sub-issue that does not name its repository', () => {
    const gh = fakeGh({ [OPEN]: [[ROOT]], [subs(1)]: [[rawIssue(10, { parent: 1, repo: null })]] })
    expect(() => readSnapshot({ gh, repo: REPO })).toThrow(
      'a sub-issue of #1 is not in acme/widgets'
    )
  })

  it('accepts a sub-issue whose repository differs only in case', () => {
    const gh = fakeGh({
      [OPEN]: [[ROOT]],
      [subs(1)]: [[rawIssue(10, { parent: 1, repo: 'Acme/Widgets' })]],
      graphql: [pullsPage([])]
    })
    expect(readSnapshot({ gh, repo: REPO }).children[1]).toHaveLength(1)
  })

  it('ignores a pull request closing an issue of another repository', () => {
    const gh = fakeGh({
      [OPEN]: [[ROOT]],
      [subs(1)]: [[rawIssue(10, { parent: 1 })]],
      graphql: [pullsPage([{ number: 90, closes: [10], closesElsewhere: [10, 11] }])]
    })
    expect(readSnapshot({ gh, repo: REPO }).pulls[0].closes).toEqual([10])
  })

  it.each(['sub_issues_summary', 'issue_dependencies_summary'] as const)(
    'fails when a sub-issue arrives without %s, instead of reading the count as zero',
    (summary) => {
      const child = { ...rawIssue(10, { parent: 1 }), [summary]: undefined }
      const gh = fakeGh({ [OPEN]: [[ROOT]], [subs(1)]: [[child]], graphql: [pullsPage([])] })
      expect(() => readSnapshot({ gh, repo: REPO })).toThrow(
        `GitHub returned issue #10 without ${summary}`
      )
    }
  )

  it('fails when an open issue arrives without its sub-issue count', () => {
    const loose = { ...rawIssue(30), sub_issues_summary: null }
    const gh = fakeGh({ [OPEN]: [[ROOT, loose]] })
    expect(() => readSnapshot({ gh, repo: REPO })).toThrow(
      'GitHub returned issue #30 without sub_issues_summary.total'
    )
  })

  it('fails when a pull request closes more issues than GitHub listed', () => {
    const gh = fakeGh({
      [OPEN]: [[ROOT]],
      [subs(1)]: [[rawIssue(10, { parent: 1 })]],
      graphql: [pullsPage([{ number: 90, closes: [10], closesTotal: 51 }])]
    })
    expect(() => readSnapshot({ gh, repo: REPO })).toThrow(
      'GitHub returned an incomplete list of issues closed by pull #90'
    )
  })

  it('fails when a pull request carries no count of the issues it closes', () => {
    const gh = fakeGh({
      [OPEN]: [[ROOT]],
      [subs(1)]: [[rawIssue(10, { parent: 1 })]],
      graphql: [pullsPage([{ number: 90, closes: [10], closesTotal: null }])]
    })
    expect(() => readSnapshot({ gh, repo: REPO })).toThrow(
      'GitHub returned an incomplete list of issues closed by pull #90'
    )
  })

  it('matches the repository of a closing reference without regard to case', () => {
    const shouted = 'ACME/Widgets'
    const gh = fakeGh({
      [OPEN.replace(REPO, shouted)]: [[ROOT]],
      [subs(1).replace(REPO, shouted)]: [[rawIssue(10, { parent: 1 })]],
      graphql: [pullsPage([{ number: 90, closes: [10] }])]
    })
    expect(readSnapshot({ gh, repo: shouted }).pulls[0].closes).toEqual([10])
  })

  it('stops at a roadmap with more parent issues than it will walk', () => {
    const wide = Array.from({ length: 100 }, (_, index) =>
      rawIssue(100 + index, { parent: 1, subs: 1 })
    )
    const fixtures: Record<string, unknown> = { [OPEN]: [[ROOT]], [subs(1)]: [wide] }
    for (const parent of wide) {
      const below = Array.from({ length: 2 }, (_, index) =>
        rawIssue(parent.number * 10 + index, { parent: parent.number, subs: 1 })
      )
      fixtures[subs(parent.number)] = [below]
      for (const child of below) fixtures[subs(child.number)] = [[rawIssue(child.number * 10)]]
    }
    expect(() => readSnapshot({ gh: fakeGh(fixtures), repo: REPO })).toThrow(
      'the roadmap has more than 200 parent issues'
    )
  })

  it('fails when the pull request list is missing', () => {
    const gh = fakeGh({
      [OPEN]: [[ROOT]],
      [subs(1)]: [[rawIssue(10, { parent: 1 })]],
      graphql: [{ data: { repository: null } }]
    })
    expect(() => readSnapshot({ gh, repo: REPO })).toThrow('GitHub returned no pull request list')
  })

  it('stops at a tree deeper than GitHub allows', () => {
    const fixtures: Record<string, unknown> = { [OPEN]: [[ROOT]], graphql: [pullsPage([])] }
    for (let number = 1; number <= 9; number++) {
      fixtures[subs(number)] = [[rawIssue(number + 1, { parent: number, subs: 1 })]]
    }
    expect(() => readSnapshot({ gh: fakeGh(fixtures), repo: REPO })).toThrow(
      'the roadmap is deeper than 8 levels'
    )
  })
})
