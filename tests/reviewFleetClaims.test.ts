import { describe, expect, it } from 'vitest'
import { spawnSync } from 'node:child_process'
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
// @ts-expect-error - trusted workflow script has no declarations
import { canClaimReview, BREAK_GLASS_DESCRIPTION } from '../.github/scripts/review-fleet/fleet.mjs'

const status = (description: string, state = 'pending', creator = 'machine') => ({
  context: 'review/fleet',
  state,
  description,
  creator: { login: creator }
})
describe('finder allocation history', () => {
  it('admits only a first claim and excludes authenticated no-model statuses', () => {
    for (const statuses of [
      [],
      [status('owed a review')],
      [status('held by the daily cap (40 of 40 heads in 24 hours)')],
      [status(BREAK_GLASS_DESCRIPTION, 'success')],
      [status('untrusted', 'success', 'outsider')]
    ]) {
      expect(canClaimReview(null, statuses, 'machine')).toBe(true)
    }
    expect(canClaimReview({ v: 1 }, [], 'machine')).toBe(false)
  })
  it('cannot reset paid work by deleting every state comment', () => {
    for (const previous of [
      status('Claude passes running'),
      status('review passed', 'success'),
      status('unknown failure', 'failure')
    ]) {
      expect(canClaimReview(null, [status('owed a review'), previous], 'machine')).toBe(false)
    }
    expect(() => canClaimReview(null, null, 'machine')).toThrow('unreadable')
    expect(() => canClaimReview(null, [{}], 'machine')).toThrow('unreadable')
  })
})

it('the actual planner refuses a deleted state before reading the daily cap or starting work', () => {
  const dir = mkdtempSync(join(tmpdir(), 'fleet-claim-'))
  const sha = 'a'.repeat(40)
  const prefix = 'repos/owner/repo'
  const data = {
    [`${prefix}/pulls/7`]: {
      state: 'open',
      draft: false,
      labels: [{ name: 'review:fleet' }],
      user: { login: 'owner' },
      head: { sha, repo: { full_name: 'owner/repo' } }
    },
    [`${prefix}/issues/7/comments?per_page=100`]: [],
    [`${prefix}/pulls/7/reviews?per_page=100`]: [],
    [`${prefix}/pulls/7/comments?per_page=100`]: [],
    [`${prefix}/issues/7/events?per_page=100`]: [],
    [`${prefix}/commits/${sha}/statuses?per_page=100`]: [status('Claude passes running')]
  }
  try {
    writeFileSync(join(dir, 'data.json'), JSON.stringify(data))
    writeFileSync(
      join(dir, 'gh'),
      `#!/usr/bin/env node
const fs = require('node:fs')
const args = process.argv.slice(2)
if (args.includes('-X')) {
  if (!args.includes('POST') || !args.includes(${JSON.stringify(`${prefix}/statuses/${sha}`)})) {
    throw Error('unexpected paid claim or comment write')
  }
  fs.appendFileSync(process.env.WRITES, JSON.stringify(args)+'\\n')
  console.log('{}')
} else {
  const data = JSON.parse(fs.readFileSync(process.env.DATA))
  const path = args.at(-1)
  if (!(path in data)) throw Error('unexpected read '+path)
  console.log(JSON.stringify(args.includes('--paginate') ? [data[path]] : data[path]))
}
`
    )
    chmodSync(join(dir, 'gh'), 0o755)
    const result = spawnSync(
      process.execPath,
      [join(__dirname, '../.github/scripts/review-fleet/fleet.mjs'), 'plan', 'owner/repo', '7'],
      {
        encoding: 'utf8',
        env: {
          ...process.env,
          PATH: `${dir}:${process.env.PATH}`,
          DATA: join(dir, 'data.json'),
          WRITES: join(dir, 'writes'),
          GITHUB_OUTPUT: join(dir, 'output'),
          MACHINE: 'machine',
          MAINTAINER: 'owner',
          REVIEW_FLEET_ENABLED: 'true',
          RECOVER_VERIFICATION: 'false'
        }
      }
    )
    expect(result.status, result.stderr).toBe(0)
    expect(readFileSync(join(dir, 'output'), 'utf8')).toContain('action=none')
    expect(readFileSync(join(dir, 'writes'), 'utf8')).toContain('state=failure')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
