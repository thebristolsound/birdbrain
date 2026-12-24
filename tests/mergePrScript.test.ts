import { afterEach, describe, expect, it } from 'vitest'
import { spawnSync } from 'child_process'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join, resolve } from 'path'
import { HAS_JQ } from './helpers/jq'
import { type GhStub, makeGhStub } from './helpers/ghStub'

import {
  reviewIdentity,
  newGeneration,
  generationUrl
  // @ts-expect-error - trusted workflow script has no declarations
} from '../.github/scripts/review-fleet/generation.mjs'
// @ts-expect-error - trusted workflow script has no declarations
import { renderState } from '../.github/scripts/review-fleet/fleet.mjs'

const ROOT = resolve(__dirname, '..')
const SCRIPT = resolve(ROOT, '.claude', 'skills', 'merge-pr', 'scripts', 'merge.sh')
const BODY = readFileSync(
  resolve(ROOT, '.claude', 'skills', 'post-pr-body', 'scripts', 'fixtures', 'pass-filled.md'),
  'utf8'
)
const SHA = 'a1b2c3d4e5f60718293a4b5c6d7e8f9012345678'
const API = 'repos/{owner}/{repo}'

const requiredRules = (contexts: string[]) => [
  { type: 'deletion' },
  {
    type: 'required_status_checks',
    parameters: { required_status_checks: contexts.map((context) => ({ context })) }
  },
  { type: 'pull_request', parameters: {} }
]

const run = (name: string, conclusion: string) => ({
  name,
  status: 'completed',
  conclusion,
  details_url: ''
})

const routes = (
  rules: unknown,
  checkRuns: ReturnType<typeof run>[],
  {
    author = 'someone-else',
    prePass = [] as { by: string; state: string }[],
    gate = [] as { by: string; state: string }[],
    body = BODY
  } = {}
) => ({
  user: { login: 'maintainer' },
  [`${API}/pulls/7`]: {
    user: { login: author },
    state: 'open',
    draft: false,
    merged: false,
    title: 'feat(x): a thing',
    body,
    labels: [],
    head: { ref: 'feature', sha: SHA, repo: { full_name: 'o/r' } },
    base: { ref: 'main', repo: { full_name: 'o/r' } }
  },
  [`${API}/rules/branches/main`]: rules,
  [`${API}/commits/${SHA}/check-runs?per_page=100`]: {
    total_count: checkRuns.length,
    check_runs: checkRuns
  },
  // The combined status keeps the newest of each context and names no creator.
  [`${API}/commits/${SHA}/status?per_page=100`]: {
    statuses: gate.slice(0, 1).map(({ state }) => ({ context: 'merge-gate', state }))
  },
  // Newest first, as the statuses list endpoint returns them.
  [`${API}/commits/${SHA}/statuses?per_page=100`]: [
    ...gate.map(({ by, state }, i) => ({
      id: 100 - i,
      context: 'merge-gate',
      state,
      creator: { login: by }
    })),
    ...prePass.map(({ by, state }) => ({
      context: 'agent/pre-pass',
      state,
      creator: { login: by }
    }))
  ]
})

let stub: GhStub | undefined

afterEach(() => {
  stub?.cleanup()
  stub = undefined
})

const invoke = (r: ReturnType<typeof routes>, args: string[]) => {
  stub = makeGhStub(r)
  const result = spawnSync('bash', [SCRIPT, '7', ...args], {
    encoding: 'utf8',
    env: {
      ...process.env,
      PATH: stub.path,
      CLAUDE_PROJECT_DIR: ROOT,
      BIRDBRAIN_AGENT_GH_LOGIN: 'birdbrain-agent'
    }
  })
  return { ...result, calls: stub.calls() }
}

const dryRun = (r: ReturnType<typeof routes>) => invoke(r, ['--dry-run'])

describe.skipIf(!HAS_JQ)('merge.sh gates on the required checks of main', () => {
  const green = ['lint', 'typecheck', 'test'].map((name) => run(name, 'success'))

  it('refuses a fleet merge when the linked contract changed after the stored green gate', () => {
    const r = routes(requiredRules(['test', 'merge-gate']), [run('test', 'success')], {
      gate: [{ by: 'github-actions[bot]', state: 'success' }],
      body: BODY.replaceAll('#829', '#2')
    })
    const p = {
      ...r[`${API}/pulls/7`],
      number: 7,
      auto_merge: null,
      user: { login: 'thebristolsound' },
      labels: [{ name: 'review:fleet' }],
      base: { ref: 'main', sha: 'b'.repeat(40), repo: { full_name: 'o/r' } }
    }
    const source = { title: 'Contract', body: 'Original acceptance', comments: 0 }
    const identity = reviewIdentity(p, 'o/r', {
      read: () => source,
      list: () => [],
      trusted: ['thebristolsound', 'birdbrain-agent']
    })
    const review = newGeneration(identity, {
      runId: '123',
      runAttempt: 1,
      runUrl: 'https://github.com/o/r/actions/runs/123'
    })
    const generation = {
      context: 'review/fleet',
      state: 'success',
      creator: { login: 'birdbrain-agent' },
      target_url: generationUrl(review, 10)
    }
    Object.assign(r, {
      user: { login: 'thebristolsound' },
      graphql: {
        data: {
          repository: {
            pullRequest: {
              reviewThreads: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: [] }
            }
          }
        }
      },
      [`${API}/pulls/7`]: p,
      'repos/o/r/pulls/7': [p],
      'repos/o/r/pulls/7/files?per_page=100': [],
      'repos/o/r/pulls/7/reviews?per_page=100': [],
      'repos/o/r/pulls/7/commits?per_page=100': [{ sha: SHA }],
      'repos/o/r/issues/7/events?per_page=100': [],
      'repos/o/r/issues/7/comments?per_page=100': [
        {
          id: 10,
          user: { login: 'birdbrain-agent' },
          body: renderState(
            { v: 1, sha: SHA, startedAt: '2026-12-02T00:00:00Z', review },
            { status: 'success', description: 'checked' }
          )
        }
      ],
      'repos/o/r/issues/2': [{ ...source, body: 'Changed acceptance after the green review' }],
      [`repos/o/r/compare/${'b'.repeat(40)}...${SHA}?per_page=1`]: [
        { merge_base_commit: { sha: 'b'.repeat(40) } }
      ],
      [`repos/o/r/commits/${SHA}/statuses?per_page=100`]: [generation]
    })
    const result = invoke(r, [])
    expect(result.status).toBe(1)
    expect(result.stdout, result.stderr).toContain('review/fleet is stale')
    expect(result.stderr).toContain('fresh fleet merge gate refused; no merge was queued')
    expect(
      result.calls.some((call) => call.includes('/merge') || call.startsWith('pr merge'))
    ).toBe(false)
  })

  it('refuses a fleet merge from the machine account before reading checks', () => {
    const r = routes(requiredRules(['test']), green)
    Object.assign(r[`${API}/pulls/7`], { labels: [{ name: 'review:fleet' }] })
    const result = invoke(r, [])
    expect(result.status).toBe(1)
    expect(result.stderr).toContain('only thebristolsound may merge a fleet PR')
    expect(result.calls.some((call) => call.includes('/check-runs'))).toBe(false)
  })

  it('proceeds past a failing non-required check and prints it as a warning', () => {
    const result = dryRun(
      routes(requiredRules(['lint', 'typecheck', 'test']), [
        ...green,
        run('Dependency audit', 'failure')
      ])
    )
    // The body linter notes on stderr when a branch changes it, which says nothing about merge.sh.
    expect(result.stderr.replace(/^post-pr-body: note: .*\n/gm, '')).toBe('')
    expect(result.status).toBe(0)
    expect(result.stdout).toContain(
      'merge-pr: WARN checks not required on main and not green at head: Dependency audit=completed/failure'
    )
    expect(result.stdout).toContain(
      'merge-pr: required checks green at head: lint, typecheck, test'
    )
    expect(result.stdout).toContain('merge-pr: dry run: stopping')
    expect(result.calls.some((call) => call.startsWith('pr '))).toBe(false)
  })

  it('refuses when a required check failed', () => {
    const result = dryRun(
      routes(requiredRules(['lint', 'typecheck', 'test']), [
        run('lint', 'success'),
        run('typecheck', 'success'),
        run('test', 'failure')
      ])
    )
    expect(result.status).toBe(1)
    expect(result.stderr).toContain(
      'merge-pr: refused: required checks not green at head: test=completed/failure'
    )
  })

  it('refuses when a required check has not reported at head', () => {
    const result = dryRun(routes(requiredRules(['lint', 'e2e']), [run('lint', 'success')]))
    expect(result.status).toBe(1)
    expect(result.stderr).toContain('required checks not green at head: e2e=missing')
  })

  it('refuses when the rules for main name no required checks', () => {
    const result = dryRun(routes([{ type: 'deletion' }], green))
    expect(result.status).toBe(1)
    expect(result.stderr).toContain('the rules for main name no required status checks')
  })

  it('refuses when the rules read fails', () => {
    const result = dryRun(routes(null, green))
    expect(result.status).toBe(1)
    expect(result.stderr).toContain('cannot read the rules for main')
  })
})

// ADR-0041: merge-gate replaces the code-owner review rule, so the script never chooses the
// bypass for the caller; --admin is the maintainer's explicit emergency path.
describe.skipIf(!HAS_JQ)('merge.sh takes the admin bypass only when asked', () => {
  const rules = requiredRules(['lint'])
  const green = [run('lint', 'success')]
  const mergeCall = (calls: string[]) => calls.find((call) => call.startsWith('pr merge '))

  it("merges the gh login's own PR without --admin", () => {
    // The stub has no route for `pr merge`, so the script stops after the call it makes.
    const result = invoke(routes(rules, green, { author: 'maintainer' }), [])
    expect(result.stdout).not.toContain('admin bypass')
    expect(mergeCall(result.calls)).toMatch(/^pr merge 7 --squash --match-head-commit /)
  })

  it('passes --admin to the merge when the caller asks for it', () => {
    const result = invoke(routes(rules, green, { author: 'maintainer' }), ['--admin'])
    expect(result.stdout).toContain('merge-pr: merging with the admin bypass, as asked')
    expect(mergeCall(result.calls)).toMatch(/^pr merge 7 --squash --admin --match-head-commit /)
  })

  it('refuses --admin for the machine account', () => {
    const result = invoke(routes(rules, green), ['--cli', 'agh', '--admin'])
    expect(result.status).toBe(2)
    expect(result.stderr).toContain("never the machine account's")
    expect(mergeCall(result.calls)).toBeUndefined()
  })

  it('re-runs the last merge-gate attempt when the gate is the red check', () => {
    const gateRun = {
      ...run('merge-gate', 'failure'),
      details_url: 'https://github.com/o/r/actions/runs/4242/job/99'
    }
    const gate = invoke(routes(requiredRules(['lint', 'merge-gate']), [...green, gateRun]), [])
    expect(gate.status).toBe(1)
    expect(gate.calls).toContain('run rerun 4242')
    expect(gate.calls.some((call) => call.startsWith('workflow run'))).toBe(false)
    expect(gate.stderr).toContain('required checks not green at head: merge-gate=completed/failure')
    expect(mergeCall(gate.calls)).toBeUndefined()
  })

  it('re-runs every red merge-gate run at head once each and skips green ones', () => {
    const gateRun = (id: number, conclusion: string) => ({
      ...run('merge-gate', conclusion),
      details_url: `https://github.com/o/r/actions/runs/${id}/job/${id + 1}`
    })
    const gate = invoke(
      routes(requiredRules(['lint', 'merge-gate']), [
        ...green,
        gateRun(4242, 'failure'),
        gateRun(4343, 'failure'),
        gateRun(4343, 'failure'),
        gateRun(4444, 'success')
      ]),
      []
    )
    const reruns = gate.calls.filter((call) => call.startsWith('run rerun'))
    expect(reruns).toEqual(['run rerun 4242', 'run rerun 4343'])
    expect(mergeCall(gate.calls)).toBeUndefined()
  })

  const gateRules = requiredRules(['lint', 'merge-gate'])
  const BOT = 'github-actions[bot]'
  const asked = `workflow run merge-gate-status.yml -f sha=${SHA}`

  it('merges on a merge-gate status the workflow token posted', () => {
    const gate = invoke(routes(gateRules, green, { gate: [{ by: BOT, state: 'success' }] }), [])
    expect(mergeCall(gate.calls)).toBeDefined()
    expect(gate.calls).not.toContain(asked)
  })

  it('refuses a merge-gate status anyone else posted, even with --admin', () => {
    for (const by of ['birdbrain-agent', 'maintainer']) {
      const gate = invoke(routes(gateRules, green, { gate: [{ by, state: 'success' }] }), [
        '--admin'
      ])
      expect(gate.status).toBe(1)
      expect(gate.stderr).toContain('required checks not green at head: merge-gate=missing')
      expect(mergeCall(gate.calls)).toBeUndefined()
      stub?.cleanup()
    }
  })

  it('reads the newest workflow-token verdict, not an older one', () => {
    const r = routes(gateRules, green, {
      gate: [
        { by: 'birdbrain-agent', state: 'success' },
        { by: BOT, state: 'pending' },
        { by: BOT, state: 'success' }
      ]
    })
    const gate = invoke(r, [])
    expect(gate.stderr).toContain('merge-gate=pending')
    expect(mergeCall(gate.calls)).toBeUndefined()
  })

  it('merges on a newest success over the placeholder posted before it', () => {
    const gate = invoke(
      routes(gateRules, green, {
        gate: [
          { by: BOT, state: 'success' },
          { by: BOT, state: 'pending' }
        ]
      }),
      []
    )
    expect(mergeCall(gate.calls)).toBeDefined()
  })

  it('asks for a fresh verdict when the status is what is not green', () => {
    const gate = invoke(routes(gateRules, green, { gate: [{ by: BOT, state: 'pending' }] }), [])
    expect(gate.status).toBe(1)
    expect(gate.calls).toContain(asked)
    expect(gate.calls.some((call) => call.startsWith('run rerun'))).toBe(false)
  })

  it('prints no reason from the status, which can hold file names the PR chose', () => {
    const r = routes(gateRules, green, { gate: [{ by: BOT, state: 'pending' }] })
    const statuses = r[`${API}/commits/${SHA}/statuses?per_page=100`] as Record<string, unknown>[]
    statuses[0].description = 'Blocked: changes .github/workflows/run-with-admin.yml'
    const gate = invoke(r, [])
    expect(gate.stderr).toContain('merge-gate=pending')
    expect(gate.stdout + gate.stderr).not.toContain('run-with-admin')
  })

  it('refuses when who posted the status cannot be read', () => {
    const r: Record<string, unknown> = routes(gateRules, green)
    r[`${API}/commits/${SHA}/statuses?per_page=100`] = null
    const gate = invoke(r as ReturnType<typeof routes>, ['--admin'])
    expect(gate.status).toBe(1)
    expect(gate.stderr).toContain('cannot read who posted the merge-gate status')
  })
})

describe.skipIf(!HAS_JQ)('merge.sh accepts only uploaded screenshots', () => {
  const green = ['lint', 'typecheck', 'test'].map((name) => run(name, 'success'))
  let dir: string | undefined

  afterEach(() => {
    if (dir) rmSync(dir, { recursive: true, force: true })
    dir = undefined
  })

  it('refuses a body whose after screenshot is a readable local file', () => {
    // A readable PNG passes the check without --posted, so only that flag can refuse it.
    dir = mkdtempSync(join(tmpdir(), 'merge-shot-'))
    const png = join(dir, 'after.png')
    writeFileSync(png, Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))
    const body = BODY.replace('https://github.com/user-attachments/assets/4f5a6b7c-after', png)
    const result = dryRun(routes(requiredRules(['lint', 'typecheck', 'test']), green, { body }))
    expect(result.status).toBe(1)
    expect(result.stderr).toContain('upload the screenshot')
    expect(result.stderr).toContain('the body does not pass post-pr-body')
  })
})
