import { spawnSync } from 'node:child_process'
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createHash } from 'node:crypto'
// @ts-expect-error - trusted workflow script has no type declarations
import { ledgerBody } from '../.github/scripts/review-fleet/ledger.mjs'
import { describe, expect, it } from 'vitest'
import {
  decide,
  mergeFinders,
  startVerify,
  renderState,
  readState
  // @ts-expect-error - trusted workflow script has no type declarations
} from '../.github/scripts/review-fleet/fleet.mjs'

const sha = 'a'.repeat(40)
const at = '2026-12-02T10:00:00Z'
const complete = {
  contract_version: 2,
  source_review_complete: true,
  runtime_limitations: [],
  not_checked: [],
  findings: []
}
const legs = ['correctness', 'claims', 'contract', 'tests']
const reviewed = () =>
  mergeFinders(
    { v: 1, sha, startedAt: at },
    Object.fromEntries(legs.map((leg) => [leg, complete])),
    Object.fromEntries(legs.map((leg) => [leg, { base: 'main', from: 'b'.repeat(40) }]))
  )
const stopped = () => ({
  ...reviewed(),
  verify: { for: '11', startedAt: at, attempts: 1, runId: '123', runAttempt: 1 },
  verifyFailedFor: '11'
})
const recovery = (over: Record<string, unknown> = {}) => ({
  requested: true,
  actor: 'owner',
  maintainer: 'owner',
  run: {
    id: 123,
    run_attempt: 1,
    path: '.github/workflows/review-fleet.yml',
    status: 'completed',
    conclusion: 'cancelled' as string | null
  },
  ...over
})
const judge = (state: unknown, request?: unknown) =>
  decide({
    state,
    now: '2026-12-02T11:00:00Z',
    relay: { id: 1, at },
    codexDone: true,
    rulings: {},
    codexFindings: [{ id: 11, priority: 1 }],
    codexTimeout: 45,
    recovery: request
  })

describe('maintainer recovery of an interrupted verification', () => {
  it('owes a new bounded check only after an explicit request for a terminated run', () => {
    expect(judge(stopped()).status).toBe('failure')
    expect(judge(stopped(), recovery())).toMatchObject({ status: 'pending', owed: 'verify' })
  })

  it.each(['outsider', 'birdbrain-agent', '', undefined])('refuses actor %s', (actor) => {
    expect(judge(stopped(), recovery({ actor }))).toMatchObject({ status: 'failure', owed: null })
  })

  it.each([
    { status: 'in_progress', conclusion: null },
    { status: 'queued', conclusion: null },
    { status: 'completed', conclusion: 'success' },
    { status: 'completed', conclusion: 'failure' },
    { id: 124 },
    { run_attempt: 2 },
    { path: '.github/workflows/ci.yml' }
  ])('refuses an unproven interruption: %j', (different) => {
    const request = recovery()
    request.run = { ...request.run, ...different }
    expect(judge(stopped(), request)).toMatchObject({ status: 'failure', owed: null })
  })

  it('refuses unknown attempt history and exhausted heads', () => {
    for (const attempts of [undefined, 0, -1, 1.5, 3, 4]) {
      const state = stopped()
      expect(judge({ ...state, verify: { ...state.verify, attempts } }, recovery())).toMatchObject({
        status: 'failure',
        owed: null
      })
    }
    expect(judge({ ...stopped(), verify: undefined }, recovery()).owed).toBeNull()
  })

  it('cannot recover a different finding set or a legacy record with no run identity', () => {
    const state = stopped()
    expect(judge({ ...state, verify: { ...state.verify, for: '12' } }, recovery()).owed).toBeNull()
    expect(
      judge({ ...state, verify: { ...state.verify, runId: undefined } }, recovery()).owed
    ).toBeNull()
  })

  it('records the new run without refreshing its attempt budget or retaining the failed stamp', () => {
    const next = startVerify(stopped(), [11], at, { runId: '456', runAttempt: 1 })
    expect(next.verify).toMatchObject({ attempts: 2, runId: '456', runAttempt: 1 })
    expect(next.verifyFailedFor).toBeUndefined()
    expect(judge(next)).toMatchObject({ status: 'pending', owed: null })
    expect(judge(next, recovery())).toMatchObject({ status: 'failure', owed: null })
  })
})

it('checks the actual Actions conclusion and saves the recovered start before handoff', () => {
  const dir = mkdtempSync(join(tmpdir(), 'fleet-recover-'))
  const repo = 'owner/repo'
  const prefix = `repos/${repo}`
  const comment = {
    id: 7,
    user: { login: 'machine' },
    body: renderState(
      { ...stopped(), attemptLedgerId: 9 },
      { status: 'failure', description: 'interrupted' }
    )
  }
  const responses: Record<string, unknown> = {
    [`${prefix}/pulls/7`]: {
      state: 'open',
      draft: false,
      labels: [{ name: 'review:fleet' }],
      user: { login: 'owner' },
      head: { sha, repo: { full_name: repo } }
    },
    [`${prefix}/issues/7/comments?per_page=100`]: [
      comment,
      {
        id: 9,
        user: { login: 'machine' },
        body: ledgerBody({
          schemaVersion: 1,
          repo,
          pr: 7,
          head: sha,
          starts: [
            {
              runId: '123',
              runAttempt: 1,
              generation: '7',
              startedAt: at,
              findingsDigest: createHash('sha256')
                .update(JSON.stringify([11]))
                .digest('hex')
            }
          ]
        })
      },
      {
        id: 8,
        user: { login: 'owner' },
        created_at: at,
        body: `<!-- review-fleet:relay ${sha} -->`
      }
    ],
    [`${prefix}/pulls/7/reviews?per_page=100`]: [
      {
        user: { login: 'chatgpt-codex-connector[bot]' },
        commit_id: sha,
        submitted_at: '2026-12-02T10:01:00Z'
      }
    ],
    [`${prefix}/pulls/7/comments?per_page=100`]: [
      {
        id: 11,
        user: { login: 'chatgpt-codex-connector[bot]' },
        commit_id: sha,
        body: '![P1 Badge](badge) Missing guard',
        created_at: '2026-12-02T10:01:00Z'
      }
    ],
    [`${prefix}/issues/7/events?per_page=100`]: [],
    [`${prefix}/commits/${sha}/statuses?per_page=100`]: [],
    [`${prefix}/actions/runs/123`]: recovery().run
  }
  try {
    writeFileSync(join(dir, 'data.json'), JSON.stringify(responses))
    writeFileSync(
      join(dir, 'gh'),
      `#!/usr/bin/env node
const fs = require('node:fs')
const a = process.argv.slice(2)
if (a.includes('-X')) {
  if (a.includes('PATCH')) {
    if (fs.existsSync(process.env.GITHUB_OUTPUT)) throw new Error('handoff before persistence')
    const body = fs.readFileSync(0, 'utf8')
    if (a.some(arg => arg.endsWith('/issues/comments/9'))) {
      const data = JSON.parse(fs.readFileSync(process.env.DATA,'utf8'))
      data['${prefix}/issues/7/comments?per_page=100'].find(c => c.id === 9).body = body
      fs.writeFileSync(process.env.DATA, JSON.stringify(data))
    } else fs.writeFileSync(process.env.SAVED, body)
  }
  console.log('{}')
} else {
  const path = a.at(-1)
  const data = JSON.parse(fs.readFileSync(process.env.DATA, 'utf8'))
  if (!(path in data)) throw new Error('unexpected read ' + path)
  fs.appendFileSync(process.env.READS, path + '\\n')
  console.log(JSON.stringify(a.includes('--paginate') ? [data[path]] : data[path]))
}
`
    )
    chmodSync(join(dir, 'gh'), 0o755)
    const result = spawnSync(
      process.execPath,
      [join(__dirname, '../.github/scripts/review-fleet/fleet.mjs'), 'plan', repo, '7'],
      {
        encoding: 'utf8',
        env: {
          ...process.env,
          PATH: `${dir}:${process.env.PATH}`,
          DATA: join(dir, 'data.json'),
          SAVED: join(dir, 'saved'),
          READS: join(dir, 'reads'),
          GITHUB_OUTPUT: join(dir, 'output'),
          GITHUB_EVENT_NAME: 'workflow_dispatch',
          GITHUB_TRIGGERING_ACTOR: 'owner',
          GITHUB_RUN_ID: '456',
          GITHUB_RUN_ATTEMPT: '1',
          MAINTAINER: 'owner',
          MACHINE: 'machine',
          REVIEW_FLEET_ENABLED: 'true',
          RECOVER_VERIFICATION: 'true'
        }
      }
    )
    expect(result.status, result.stderr).toBe(0)
    expect(readFileSync(join(dir, 'reads'), 'utf8')).toContain(`${prefix}/actions/runs/123`)
    const saved = readState(
      [{ ...comment, body: readFileSync(join(dir, 'saved'), 'utf8') }],
      'machine',
      sha
    ).state
    expect(saved.verify, result.stdout).toMatchObject({ attempts: 2, runId: '456', runAttempt: 1 })
    expect(saved.verifyFailedFor).toBeUndefined()
    expect(readFileSync(join(dir, 'output'), 'utf8')).toContain('action=verify')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
