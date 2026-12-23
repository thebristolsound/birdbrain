import { afterEach, describe, expect, it } from 'vitest'
import { spawnSync } from 'child_process'
import { readFileSync } from 'fs'
import { join, resolve } from 'path'
import { type GhRoutes, type GhStub, makeGhStub } from './helpers/ghStub'
import {
  candidates,
  gateStatus
  // @ts-expect-error - workflow script with no type declarations; the tsconfigs exclude .github/
} from '../.github/scripts/merge/gate.mjs'
// @ts-expect-error - workflow script with no type declarations; the tsconfigs exclude .github/
import { CODEX } from '../.github/scripts/merge/second-family.mjs'
import {
  reviewIdentity,
  newGeneration,
  generationUrl
  // @ts-expect-error - workflow script has no declarations
} from '../.github/scripts/review-fleet/generation.mjs'
// @ts-expect-error - workflow script has no declarations
import { renderState } from '../.github/scripts/review-fleet/fleet.mjs'

const HAS_JQ = spawnSync('jq', ['--version']).status === 0
const ROOT = resolve(__dirname, '..')
const REPO = 'o/r'
const SHA = 'a'.repeat(40)
const OTHER = 'b'.repeat(40)
const POST = `repos/${REPO}/statuses/${SHA}`

type Pr = {
  number: number
  state: string
  head: { sha: string; repo?: { full_name: string } }
  base?: { ref: string }
  labels?: { name: string }[]
}
const pr = (number: number, over: Partial<Pr> = {}) => ({
  number,
  state: 'open',
  auto_merge: null,
  head: { sha: SHA, repo: { full_name: 'fork/r' } },
  labels: [],
  user: { login: 'someone' },
  body: '',
  ...over
})

// Codex's finished review of one commit, and the review threads GraphQL returns (ADR-0067).
const codexSummary = (sha: string, over: Record<string, unknown> = {}) => ({
  user: { login: CODEX },
  body: `<!-- codex-review-state:v1 ${JSON.stringify({
    code_review: { commit_sha: sha, status: 'completed', has_unresolved_findings: false, ...over }
  })} -->`
})
const threads = (...nodes: unknown[]) => ({
  data: {
    repository: {
      pullRequest: { reviewThreads: { pageInfo: { hasNextPage: false, endCursor: null }, nodes } }
    }
  }
})

// What the gate reads for one PR; a single object is wrapped as `gh api --slurp` wraps a page. A fork PR by an outside author needs no fleet and no pre-pass.
const prRoutes = (p: ReturnType<typeof pr>): GhRoutes => ({
  [`repos/${REPO}/pulls/${p.number}`]: [p],
  [`repos/${REPO}/pulls/${p.number}/files?per_page=100`]: [],
  [`repos/${REPO}/pulls/${p.number}/reviews?per_page=100`]: [],
  [`repos/${REPO}/issues/${p.number}/events?per_page=100`]: [],
  [`repos/${REPO}/issues/${p.number}/comments?per_page=100`]: [codexSummary(p.head.sha)],
  graphql: threads()
})

const routes = (...prs: ReturnType<typeof pr>[]): GhRoutes =>
  Object.assign(
    {
      [POST]: {},
      [`repos/${REPO}/pulls?state=open&per_page=100`]: prs,
      [`repos/${REPO}/commits/${SHA}/statuses?per_page=100`]: []
    },
    ...prs.map(prRoutes)
  )

let stub: GhStub | undefined
afterEach(() => {
  stub?.cleanup()
  stub = undefined
})

function run(r: GhRoutes, ...args: string[]) {
  stub = makeGhStub(r)
  const result = spawnSync(
    'node',
    [join(ROOT, '.github/scripts/merge/gate.mjs'), '--status', REPO, ...args],
    { cwd: ROOT, encoding: 'utf8', env: { ...process.env, PATH: stub.path } }
  )
  const posts = stub
    .calls()
    .filter((call) => call.includes(POST))
    .map((call) => ({
      state: /state=(\w+)/.exec(call)?.[1],
      context: /context=(\S+)/.exec(call)?.[1],
      description: /description=(.*)/.exec(call)?.[1]
    }))
  return { ...result, posts }
}

const states = (posts: ReturnType<typeof run>['posts']) => posts.map((p) => p.state)

// An agent PR the machine account opened, with no pre-pass: one the gate blocks.
const MACHINE = process.env.BIRDBRAIN_AGENT_GH_LOGIN || 'birdbrain-agent'
const BLOCKING = { labels: [{ name: 'agent-pr' }], user: { login: MACHINE } }

describe('gate.mjs --status', () => {
  it('rejects a linked source edit at the real merge entry point while the old fleet status stays green', () => {
    const p = {
      ...pr(1),
      title: 'A change',
      body: 'Closes #2',
      labels: [{ name: 'review:fleet' }],
      user: { login: 'thebristolsound' },
      head: { sha: SHA, repo: { full_name: REPO } },
      base: { ref: 'main', sha: OTHER }
    }
    const source = { title: 'Contract', body: 'Keep the original behavior.', comments: 0 }
    const identity = reviewIdentity(p, REPO, {
      read: () => source,
      list: () => [],
      trusted: ['thebristolsound', MACHINE]
    })
    const review = newGeneration(identity, {
      runId: '123',
      runAttempt: 1,
      runUrl: `https://github.com/${REPO}/actions/runs/123`
    })
    const record = {
      id: 10,
      user: { login: MACHINE },
      body: renderState(
        { v: 1, sha: SHA, startedAt: '2026-12-02T00:00:00Z', review },
        { status: 'success', description: 'checked' }
      )
    }
    const r = {
      ...routes(p),
      [`repos/${REPO}/commits/${SHA}/statuses?per_page=100`]: [
        {
          context: 'review/fleet',
          creator: { login: MACHINE },
          state: 'success',
          target_url: generationUrl(review, 10)
        }
      ],
      [`repos/${REPO}/issues/1/comments?per_page=100`]: [record, codexSummary(SHA)],
      [`repos/${REPO}/compare/${OTHER}...${SHA}?per_page=1`]: [
        { merge_base_commit: { sha: OTHER } }
      ],
      [`repos/${REPO}/pulls/1/commits?per_page=100`]: [{ sha: SHA }],
      [`repos/${REPO}/issues/2`]: [source]
    }
    const before = run(r, SHA, '1')
    expect(before.status, before.stderr).toBe(0)
    expect(states(before.posts)).toEqual(['pending', 'success'])
    stub?.cleanup()
    r[`repos/${REPO}/issues/2`] = [{ ...source, body: 'An outside reporter changed the contract.' }]
    const after = run(r, SHA, '1')
    expect(after.status, after.stderr).toBe(0)
    expect(states(after.posts)).toEqual(['pending', 'pending'])
    expect(after.posts[1].description).toContain('review/fleet is stale')
    expect(stub?.calls().some((call) => call.includes('workflow run'))).toBe(false)
  })
  it('posts pending, then success, and exits 0 on a PR that may merge', () => {
    const { status, stderr, posts } = run(routes(pr(1)), SHA, '1')
    expect(status, stderr).toBe(0)
    expect(posts).toEqual([
      { state: 'pending', context: 'merge-gate', description: 'Judging this commit' },
      { state: 'success', context: 'merge-gate', description: 'May merge' }
    ])
  })

  it('posts pending with the reason and still exits 0 on a blocked PR', () => {
    const blocked = pr(1, BLOCKING)
    const { status, posts } = run(routes(blocked), SHA, '1')
    expect(status).toBe(0)
    expect(states(posts)).toEqual(['pending', 'pending'])
    expect(posts[1].description).toMatch(/^Blocked: agent PR without a success agent\/pre-pass/)
    expect(posts[1].description?.length).toBeLessThanOrEqual(140)
  })

  it('holds a commit Codex has not finished reading, and passes it once Codex has', () => {
    const comments = `repos/${REPO}/issues/1/comments?per_page=100`
    const unread = run({ ...routes(pr(1)), [comments]: [codexSummary(OTHER)] }, SHA, '1')
    expect(states(unread.posts)).toEqual(['pending', 'pending'])
    expect(unread.posts[1].description).toBe(
      `Blocked: no second-family review of this commit: Codex last read ${OTHER.slice(0, 9)}`
    )
    stub?.cleanup()
    expect(states(run(routes(pr(1)), SHA, '1').posts)).toEqual(['pending', 'success'])
  })

  it('holds a commit while a Codex P1 thread is open', () => {
    const thread = {
      isResolved: false,
      comments: {
        nodes: [
          {
            author: { login: 'chatgpt-codex-connector', __typename: 'Bot' },
            body: '![P1 Badge](x)  A bug'
          }
        ]
      }
    }
    const { posts } = run({ ...routes(pr(1)), graphql: threads(thread) }, SHA, '1')
    expect(states(posts)).toEqual(['pending', 'pending'])
    expect(posts[1].description).toContain('1 Codex P0 or P1 thread(s) open')
  })

  it.each([
    ['the comments cannot be read', `repos/${REPO}/issues/1/comments?per_page=100`],
    ['the review threads cannot be read', 'graphql']
  ])('leaves the status pending and exits 2 when %s', (_, route) => {
    const r = routes(pr(1))
    delete r[route]
    const { status, posts } = run(r, SHA, '1')
    expect(status).toBe(2)
    expect(states(posts)).toEqual(['pending'])
  })

  it('exits 2 when the thread answer holds no thread list', () => {
    const answer = { data: { repository: { pullRequest: null } } }
    const { status, stderr, posts } = run({ ...routes(pr(1)), graphql: answer }, SHA, '1')
    expect(status).toBe(2)
    expect(stderr).toContain('cannot read the review threads of #1')
    expect(states(posts)).toEqual(['pending'])
  })

  it('leaves the status pending and exits 2 when the PR cannot be read', () => {
    const r = routes(pr(1))
    delete r[`repos/${REPO}/pulls/1/files?per_page=100`]
    const { status, stderr, posts } = run(r, SHA, '1')
    expect(status).toBe(2)
    expect(stderr).toContain('cannot read the facts')
    expect(states(posts)).toEqual(['pending'])
  })

  it('exits 2 when the status itself cannot be posted', () => {
    const r = routes(pr(1))
    delete r[POST]
    const { status, stderr } = run(r, SHA, '1')
    expect(status).toBe(2)
    expect(stderr).toContain('or post the status')
  })

  it('holds a passing PR while another open PR on the same commit is blocked', () => {
    const blocked = pr(2, BLOCKING)
    const { posts } = run(routes(pr(1), blocked), SHA, '1')
    expect(states(posts)).toEqual(['pending', 'pending'])
    expect(posts[1].description).toMatch(/^Blocked: #2: /)
  })

  it('releases the remaining PR when the blocked one on its commit closes', () => {
    const r = routes(pr(1), pr(2, BLOCKING))
    r[`repos/${REPO}/pulls/2`] = [pr(2, { ...BLOCKING, state: 'closed' })]
    const { status, stderr, posts } = run(r, SHA, '2')
    expect(status, stderr).toBe(0)
    expect(states(posts)).toEqual(['pending', 'success'])
  })

  it('does not let a fork PR hold a PR into main from this repository', () => {
    const own = pr(1, { head: { sha: SHA, repo: { full_name: REPO } }, base: { ref: 'main' } })
    const fork = pr(2, BLOCKING)
    const { status, stderr, posts } = run(routes(own, fork), SHA, '2')
    expect(status, stderr).toBe(0)
    expect(states(posts)).toEqual(['pending', 'success'])
  })

  it('finds the PR from the commit when the event names none', () => {
    expect(states(run(routes(pr(1)), SHA).posts)).toEqual(['pending', 'success'])
  })

  it("judges the event's PR when the open list does not show it yet", () => {
    const r = { ...routes(pr(1)), [`repos/${REPO}/pulls?state=open&per_page=100`]: [] }
    expect(states(run(r, SHA, '1').posts)).toEqual(['pending', 'success'])
  })

  it('posts no success on a commit no open PR has', () => {
    const { status, posts } = run(routes(pr(1, { head: { sha: OTHER } })), SHA)
    expect(status).toBe(0)
    expect(states(posts)).toEqual(['pending', 'pending'])
  })

  it('posts no success when the head moves between the list and the read', () => {
    const r: GhRoutes = {
      ...routes(pr(1)),
      [`repos/${REPO}/pulls/1`]: [pr(1, { head: { sha: OTHER } })]
    }
    r[`repos/${REPO}/commits/${OTHER}/statuses?per_page=100`] = []
    expect(states(run(r, SHA).posts)).toEqual(['pending', 'pending'])
  })

  it('judges the PRs left on a commit when another moves off it mid-run', () => {
    const r: GhRoutes = {
      ...routes(pr(1), pr(2, BLOCKING)),
      [`repos/${REPO}/pulls/2`]: [pr(2, { ...BLOCKING, head: { sha: OTHER } })]
    }
    r[`repos/${REPO}/commits/${OTHER}/statuses?per_page=100`] = []
    const { status, stderr, posts } = run(r, SHA)
    expect(status, stderr).toBe(0)
    expect(states(posts)).toEqual(['pending', 'success'])
  })

  it.each([
    ['a commit that is not a full sha', ['main']],
    ['a PR number that is not digits', [SHA, '1/../2']]
  ])('refuses %s before it posts anything', (_, args) => {
    const { status, posts } = run(routes(pr(1)), ...args)
    expect(status).toBe(2)
    expect(posts).toEqual([])
  })
})

describe('gate.mjs without --status', () => {
  it('refuses a second PR number', () => {
    stub = makeGhStub({})
    const { status, stderr } = spawnSync(
      'node',
      [join(ROOT, '.github/scripts/merge/gate.mjs'), REPO, '1', '2'],
      { cwd: ROOT, encoding: 'utf8', env: { ...process.env, PATH: stub.path } }
    )
    expect(status).toBe(2)
    expect(stderr).toContain('usage:')
    expect(stub.calls()).toEqual([])
  })
})

describe('gate.mjs status helpers', () => {
  it('keeps open PRs at the commit and counts the event PR once', () => {
    const open = [pr(1), pr(2, { head: { sha: OTHER } })]
    const numbers = (extra: ReturnType<typeof pr> | null) =>
      candidates(open, SHA, extra, REPO).map((p: Pr) => p.number)
    expect(numbers(pr(1))).toEqual([1])
    expect(numbers(pr(3))).toEqual([1, 3])
    expect(numbers(pr(3, { state: 'closed' }))).toEqual([1])
    expect(numbers(null)).toEqual([1])
  })

  it('counts forks unless a PR into main from this repository has the commit', () => {
    const own = (number: number, ref: string) =>
      pr(number, { head: { sha: SHA, repo: { full_name: REPO } }, base: { ref } })
    const fork = pr(9, { base: { ref: 'main' } })
    const numbers = (...open: ReturnType<typeof pr>[]) =>
      candidates(open, SHA, null, REPO).map((p: Pr) => p.number)
    expect(numbers(own(1, 'main'), own(2, 'topic'), fork)).toEqual([1, 2])
    expect(numbers(own(2, 'topic'), fork)).toEqual([2, 9])
    expect(numbers(fork, pr(8))).toEqual([9, 8])
  })

  it('never reads an empty set of verdicts as a pass', () => {
    expect(gateStatus([]).state).toBe('pending')
  })
})

describe('the workflows that post the merge-gate status', () => {
  const workflow = (name: string) => readFileSync(join(ROOT, '.github', 'workflows', name), 'utf8')

  it('judges only from the default branch, with no stored secret', () => {
    const text = workflow('merge-gate-status.yml')
    expect(text).toMatch(/^ {2}pull_request_target:/m)
    expect(text).not.toMatch(/^ {2}pull_request(_review)?:/m)
    expect(text.match(/uses: actions\/checkout/g)).toHaveLength(1)
    expect(text).toContain('ref: ${{ github.event.repository.default_branch }}')
    expect(text).not.toContain('secrets.')
  })

  it('judges the commit again when a PR on it closes', () => {
    const trigger = /pull_request_target:\n {4}types: \[(.*)\]/.exec(
      workflow('merge-gate-status.yml')
    )
    expect(trigger?.[1].split(', ')).toContain('closed')
  })

  it.skipIf(!HAS_JQ)(
    'has the commit a push leaves judged again only when another open PR has it',
    () => {
      const left = workflow('merge-gate-status.yml').split(/^ {2}left:$/m)[1]
      const script = left.split(/^ {8}run: \|$/m)[1].replace(/^ {10}/gm, '')
      const push = (open: unknown[]) => {
        stub?.cleanup()
        stub = makeGhStub({ [`repos/${REPO}/pulls?state=open&per_page=100`]: open })
        const result = spawnSync('bash', ['-c', script], {
          encoding: 'utf8',
          env: { ...process.env, PATH: stub.path, GITHUB_REPOSITORY: REPO, BEFORE: SHA, PR: '1' }
        })
        const asked = stub.calls().filter((call) => call.startsWith('workflow run'))
        return { status: result.status, asked }
      }
      expect(push([pr(1), pr(2, { head: { sha: OTHER } })])).toEqual({ status: 0, asked: [] })
      // The stub answers only `gh api`, so the dispatch itself fails here.
      expect(push([pr(1), pr(3)]).asked).toEqual([
        `workflow run merge-gate-status.yml --repo ${REPO} -f sha=${SHA}`
      ])
      expect(left).toContain("github.event.action == 'synchronize'")
    }
  )

  it.skipIf(!HAS_JQ)("has a PR's head judged when Codex reports on it, and only then", () => {
    const text = workflow('merge-gate-status.yml')
    const codex = text.split(/^ {2}codex:$/m)[1]
    const script = codex.split(/^ {8}run: \|$/m)[1].replace(/^ {10}/gm, '')
    const report = (head: unknown) => {
      stub?.cleanup()
      stub = makeGhStub({ [`repos/${REPO}/pulls/1`]: { head } })
      const result = spawnSync('bash', ['-c', script], {
        encoding: 'utf8',
        env: { ...process.env, PATH: stub.path, GITHUB_REPOSITORY: REPO, PR: '1' }
      })
      const asked = stub.calls().filter((call) => call.startsWith('workflow run'))
      return { status: result.status, asked }
    }
    // The stub answers only `gh api`, so the dispatch itself fails here.
    expect(report({ sha: SHA }).asked).toEqual([
      `workflow run merge-gate-status.yml --repo ${REPO} -f sha=${SHA}`
    ])
    expect(report({})).toEqual({ status: 1, asked: [] })
    expect(codex).toContain(`github.event.comment.user.login == '${CODEX}'`)
    expect(codex).toContain('github.event.issue.pull_request')
    expect(text).toMatch(/^ {2}issue_comment:\n {4}types: \[created, edited\]$/m)
  })

  it('starts on a local second-family review, in the group of its commit', () => {
    const text = workflow('merge-gate-status.yml')
    const judge = text.split(/^ {2}judge:$/m)[1].split(/^ {4}runs-on:/m)[0]
    expect(judge).toContain("github.event.context == 'review/second-family'")
    const group = /^ {2}group: (.*)$/m.exec(text)?.[1]
    expect(group).toContain("github.event.context != 'review/second-family'")
    // A comment names no commit, so its run must not queue in, or be dropped from, a shared group.
    expect(group).toContain("(github.event_name == 'issue_comment' ||")
  })

  it('names no job merge-gate, which would be a second required result', () => {
    expect(workflow('merge-gate-status.yml')).not.toMatch(/^ {2}merge-gate:/m)
  })

  it('wakes on the review workflow by its name, which holds no permission', () => {
    const signal = workflow('review-signal.yml')
    const name = /^name: (.*)$/m.exec(signal)?.[1]
    expect(workflow('merge-gate-status.yml')).toContain(`workflows: [${name}]`)
    expect(signal).toMatch(/^permissions: \{\}$/m)
  })

  it('is started by the merge request, on the commit that was labelled', () => {
    const text = workflow('merge-on-label.yml')
    const block = text.split(/^ {2}request:$/m)[1].split(/^ {2}[a-z-]+:$/m)[0]
    expect(block).toMatch(/gh workflow run merge-gate-status\.yml .*-f sha="\$SHA"/)
  })

  it('is started by both sign-off stamps, with the permission that needs', () => {
    const text = workflow('merge-on-label.yml')
    for (const job of ['stamp', 'stamp-override']) {
      const block = text.split(new RegExp(`^ {2}${job}:$`, 'm'))[1].split(/^ {2}[a-z-]+:$/m)[0]
      expect(block).toContain('actions: write')
      const stamped = block.indexOf('context=merge/')
      const started = block.indexOf('gh workflow run merge-gate-status.yml')
      expect(stamped).toBeGreaterThan(-1)
      expect(started).toBeGreaterThan(stamped)
    }
  })
})
