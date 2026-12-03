import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { spawnSync } from 'node:child_process'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { expect, it } from 'vitest'

it('persists each manual generation, retains its journal and refuses duplicate or stale handoffs', () => {
  const directory = mkdtempSync(join(tmpdir(), 'fleet-generations-'))
  const sha = 'a'.repeat(40),
    base = 'b'.repeat(40),
    prefix = 'repos/owner/repo'
  const data = join(directory, 'data.json'),
    output = join(directory, 'output')
  const initial = {
    comments: [],
    statuses: [],
    routes: {
      [`${prefix}/pulls/7`]: {
        number: 7,
        state: 'open',
        draft: false,
        title: 'A fix',
        body: 'Closes #1',
        labels: [{ name: 'review:fleet' }],
        user: { login: 'owner' },
        head: { sha, repo: { full_name: 'owner/repo' } },
        base: { ref: 'main', sha: base }
      },
      [`${prefix}/issues/1`]: { title: 'A contract', body: 'Required behavior', comments: 0 },
      [`${prefix}/pulls/7/reviews?per_page=100`]: [],
      [`${prefix}/pulls/7/comments?per_page=100`]: [],
      [`${prefix}/pulls/7/commits?per_page=100`]: [{ sha }],
      [`${prefix}/issues/7/events?per_page=100`]: [],
      [`${prefix}/compare/${base}...${sha}?per_page=1`]: { merge_base_commit: { sha: base } }
    }
  }
  try {
    writeFileSync(data, JSON.stringify(initial))
    writeFileSync(
      join(directory, 'gh'),
      `#!/usr/bin/env node
const fs = require('node:fs')
const a = process.argv.slice(2), path = a[1] === '-X' ? a[3] : a.at(-1)
const file = process.env.DATA, data = JSON.parse(fs.readFileSync(file,'utf8'))
let result
if (a.includes('-X')) {
  if (fs.existsSync(process.env.GITHUB_OUTPUT)) throw Error('handoff before write')
  if (path.includes('/statuses/')) {
    const field = (name) => a.find(v => v.startsWith(name+'='))?.slice(name.length+1)
    data.statuses.unshift({context:field('context'),state:field('state'),description:field('description'),target_url:field('target_url'),creator:{login:'machine'}})
    result = {}
  } else if (path.endsWith('/comments') && a.includes('POST')) {
    result = {id:100+data.comments.length,user:{login:'machine'},body:fs.readFileSync(0,'utf8'),created_at:new Date().toISOString()}
    data.comments.push(result)
  } else if (a.includes('PATCH')) {
    result = data.comments.find(c => String(c.id) === path.split('/').at(-1))
    result.body = fs.readFileSync(0,'utf8')
  } else throw Error('unexpected write '+path)
  fs.writeFileSync(file,JSON.stringify(data))
} else if (path.includes('/commits/') && path.includes('/statuses')) result=data.statuses
else if (path.includes('/issues/7/comments') || path.includes('/issues/comments?since=')) result=data.comments
else if (path.includes('/issues/comments/')) result=data.comments.find(c=>String(c.id)===path.split('/').at(-1))
else if (Object.hasOwn(data.routes,path)) result=data.routes[path]
else throw Error('unexpected read '+path)
if (result === undefined) throw Error('missing fixture input')
console.log(JSON.stringify(a.includes('--slurp') ? [result] : result))
`
    )
    chmodSync(join(directory, 'gh'), 0o755)
    const load = () => JSON.parse(readFileSync(data, 'utf8'))
    const run = (args: string[], over: Record<string, string> = {}) => {
      rmSync(output, { force: true })
      return spawnSync(
        process.execPath,
        [resolve('.github/scripts/review-fleet/fleet.mjs'), ...args],
        {
          encoding: 'utf8',
          env: {
            ...process.env,
            PATH: `${directory}:${process.env.PATH}`,
            DATA: data,
            GITHUB_OUTPUT: output,
            MAINTAINER: 'owner',
            MACHINE: 'machine',
            REVIEW_FLEET_ENABLED: 'true',
            REVIEW_FLEET_GENERATIONS: 'true',
            REVIEW_FLEET_SAME_HEAD_READY: 'true',
            GITHUB_EVENT_NAME: 'workflow_dispatch',
            GITHUB_TRIGGERING_ACTOR: 'owner',
            GITHUB_RUN_ID: '123',
            GITHUB_RUN_ATTEMPT: '1',
            RUN_URL: 'https://github.com/owner/repo/actions/runs/123',
            ...over
          }
        }
      )
    }
    const state = (body: string) =>
      JSON.parse(body.split('\n').at(-1)!.slice('<!-- review-fleet:state '.length, -4))
    const first = run(['plan', 'owner/repo', '7'])
    expect(first.status, first.stderr).toBe(0)
    expect(readFileSync(output, 'utf8')).toContain('action=review')
    const saved = load(),
      firstState = state(saved.comments[1].body)
    expect(saved.comments).toHaveLength(2)
    expect(saved.statuses[0].target_url).toBe(
      'https://github.com/owner/repo/pull/7#issuecomment-101'
    )
    expect(firstState.attemptLedgerId).toBe(100)
    saved.routes[`${prefix}/pulls/7`].body += '\nCorrected description.'
    writeFileSync(data, JSON.stringify(saved))
    const invalidated = run(['gate', 'owner/repo', '7'])
    expect(invalidated.status, invalidated.stderr).toBe(0)
    expect(load().statuses[0].state).toBe('failure')
    const request = {
      REREVIEW_FINDER: 'true',
      GITHUB_RUN_ID: '456',
      RUN_URL: 'https://github.com/owner/repo/actions/runs/456'
    }
    expect(
      run(['plan', 'owner/repo', '7'], { ...request, GITHUB_TRIGGERING_ACTOR: 'outsider' }).status
    ).not.toBe(0)
    const second = run(['plan', 'owner/repo', '7'], request)
    expect(second.status, second.stderr).toBe(0)
    const next = load(),
      secondState = state(next.comments[2].body)
    expect(next.comments).toHaveLength(3)
    expect(secondState.attemptLedgerId).toBe(100)
    expect(secondState.review.generation).not.toBe(firstState.review.generation)
    expect(run(['plan', 'owner/repo', '7'], request).stderr).toContain('already claimed')
    expect(load().comments).toHaveLength(3)
    expect(
      run(['record', 'owner/repo', '7', sha, directory, 'review'], {
        REVIEW_GENERATION: firstState.review.generation
      }).stderr
    ).toContain('obsolete review generation')
    const lost = load()
    lost.comments.shift()
    writeFileSync(data, JSON.stringify(lost))
    expect(
      run(['plan', 'owner/repo', '7'], {
        ...request,
        GITHUB_RUN_ID: '789',
        RUN_URL: 'https://github.com/owner/repo/actions/runs/789'
      }).stderr
    ).toContain('allocation is unknown')
  } finally {
    rmSync(directory, { recursive: true, force: true })
  }
})
