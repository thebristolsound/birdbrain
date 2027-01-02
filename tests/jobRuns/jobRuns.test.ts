import { mkdtempSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
// @ts-expect-error - build script with no type declarations; the tsconfigs exclude scripts/
import { main } from '../../scripts/job-runs/cli.mjs'
// @ts-expect-error - build script with no type declarations; the tsconfigs exclude scripts/
import { describeSchedule, nthFireAfter, parseCron } from '../../scripts/job-runs/lib/cron.mjs'
// @ts-expect-error - build script with no type declarations; the tsconfigs exclude scripts/
import { schedulesOf } from '../../scripts/job-runs/lib/jobs.mjs'
// @ts-expect-error - build script with no type declarations; the tsconfigs exclude scripts/
import { BODY_LIMIT, LABEL, MARKER, publish } from '../../scripts/job-runs/lib/publish.mjs'
import { fakeGh } from '../roadmap/gh'

const REPO = 'acme/widgets'
const LISTING = `repos/${REPO}/issues?state=open&creator=github-actions%5Bbot%5D&per_page=100`
const LABEL_READ = `repos/${REPO}/labels/${LABEL}`
const NOW = Date.parse('2027-01-02T12:00:00Z')
const at = (iso: string) => Date.parse(iso)

const stateOf = (file: string) => `repos/${REPO}/actions/workflows/${file}`
const runsOf = (file: string) => `${stateOf(file)}/runs?event=schedule&status=completed&per_page=10`
const run = (id: number, conclusion: string, created_at: string) => ({ id, conclusion, created_at })
const ours = (number: number, over: Record<string, unknown> = {}) => ({
  number,
  user: { login: 'github-actions[bot]' },
  labels: [{ name: LABEL }],
  body: `${MARKER}\nold`,
  ...over
})

describe('cron', () => {
  it('finds the third start after a late run', () => {
    expect(nthFireAfter(['7,37 * * * *'], at('2027-01-02T04:15:43Z'), 3)).toBe(
      at('2027-01-02T05:37:00Z')
    )
    expect(nthFireAfter(['13 9 * * 1'], at('2026-12-28T09:21:00Z'), 3)).toBe(
      at('2027-01-18T09:13:00Z')
    )
  })

  it('does not count the minute the run started in', () => {
    expect(nthFireAfter(['0 6 * * *'], at('2027-01-02T06:00:30Z'), 1)).toBe(
      at('2027-01-03T06:00:00Z')
    )
  })

  it('merges every schedule a workflow has', () => {
    expect(nthFireAfter(['20 6 * * *', '20 18 * * *'], at('2027-01-01T18:25:00Z'), 3)).toBe(
      at('2027-01-03T06:20:00Z')
    )
  })

  it('reads ranges and steps', () => {
    expect([...parseCron('*/20 9-11 * * 1-5').minute]).toEqual([0, 20, 40])
    expect([...parseCron('5/25 9-11 * * *').minute]).toEqual([5, 30, 55])
    expect([...parseCron('0 9-11 * * *').hour]).toEqual([9, 10, 11])
  })

  it.each(['* * * *', '60 * * * *', '0 0 * * MON', '*/0 * * * *', '5-2 * * * *', '0 0 1 * 1'])(
    'refuses %s instead of guessing',
    (text) => expect(() => parseCron(text)).toThrow()
  )

  it('gives up on a date that never comes', () => {
    expect(() => nthFireAfter(['0 0 31 2 *'], NOW, 1)).toThrow('does not come round')
  })

  it('describes the shapes in use and falls back to the cron text', () => {
    expect(describeSchedule(['7,37 * * * *'])).toBe('hourly at :07, :37')
    expect(describeSchedule(['20 6 * * *', '20 18 * * *'])).toBe(
      'daily at 06:20 UTC; daily at 18:20 UTC'
    )
    expect(describeSchedule(['0 7 * * 1'])).toBe('Mondays at 07:00 UTC')
    expect(describeSchedule(['*/5 * * * *'])).toBe('*/5 * * * *')
    expect(describeSchedule(['0 9 * * 1-5'])).toBe('0 9 * * 1-5')
    expect(describeSchedule(['0 9 1 * *'])).toBe('0 9 1 * *')
  })
})

describe('schedulesOf', () => {
  it('reads every cron line past comments, and stops at the next trigger', () => {
    const text = [
      'on:',
      '  schedule: # twice',
      '    # morning',
      "    - cron: '20 6 * * *' # UTC",
      '',
      '    - cron: "20 18 * * *"',
      '  workflow_dispatch:',
      '    inputs:'
    ].join('\n')
    expect(schedulesOf(text, 'a.yml')).toEqual(['20 6 * * *', '20 18 * * *'])
  })

  it('returns nothing for a workflow with no schedule', () => {
    expect(schedulesOf('on:\n  push:\n# a schedule: in a comment\n', 'a.yml')).toEqual([])
  })

  it.each([
    "on:\n  schedule:\n    - cron: '0 6 * * *'\n      timezone: x\n",
    'on:\n  schedule:\n  push:\n',
    "on: { schedule: [{ cron: '0 6 * * *' }] }\n",
    "on:\n    schedule:\n      - cron: '0 6 * * *'\n"
  ])('throws on a schedule it cannot read', (text) => {
    expect(() => schedulesOf(text, 'a.yml')).toThrow(/^a\.yml has a schedule/)
  })
})

describe('publish', () => {
  const body = `${MARKER}\nnew`

  it('creates the label and opens the issue on the first run', () => {
    const gh = fakeGh({ [LISTING]: [[]] })
    expect(publish({ gh, repo: REPO, body, dryRun: false })).toEqual([
      'did create the job-runs label',
      'did open the job-runs issue'
    ])
    expect(gh.writes.map((write) => write.endpoint)).toEqual([
      `repos/${REPO}/labels`,
      `repos/${REPO}/issues`
    ])
    expect(gh.writes[1].payload).toMatchObject({ body, labels: ['job-runs', 'process'] })
  })

  it('does not create a label that exists', () => {
    const gh = fakeGh({ [LISTING]: [[]], [LABEL_READ]: { name: LABEL } })
    publish({ gh, repo: REPO, body, dryRun: false })
    expect(gh.writes.map((write) => write.endpoint)).toEqual([`repos/${REPO}/issues`])
  })

  it('rewrites the lower-numbered issue and names the other', () => {
    const gh = fakeGh({ [LISTING]: [[ours(70)], [ours(50)]] })
    expect(publish({ gh, repo: REPO, body, dryRun: false })).toEqual([
      'did rewrite issue #50',
      'ignored a second open job-runs issue, #70'
    ])
    expect(gh.writes).toHaveLength(1)
    expect(gh.writes[0]).toMatchObject({ method: 'PATCH', endpoint: `repos/${REPO}/issues/50` })
  })

  it('plans the same write and makes none unless told to', () => {
    const gh = fakeGh({ [LISTING]: [[ours(50)]] })
    expect(publish({ gh, repo: REPO, body })).toEqual(['would rewrite issue #50'])
    expect(gh.writes).toEqual([])
  })

  it('never rewrites an issue unless label, author and marker all match', () => {
    const others = [
      ours(1, { user: { login: 'someone' } }),
      ours(2, { labels: [{ name: 'process' }] }),
      ours(3, { body: 'by hand' }),
      ours(4, { pull_request: {} })
    ]
    const gh = fakeGh({ [LISTING]: [others], [LABEL_READ]: { name: LABEL } })
    publish({ gh, repo: REPO, body, dryRun: false })
    expect(gh.writes.map((write) => write.method)).toEqual(['POST'])
  })

  it('writes nothing when the listing failed or the body is too long', () => {
    const gh = fakeGh({ [LISTING]: { message: 'Server Error' } })
    expect(() => publish({ gh, repo: REPO, body, dryRun: false })).toThrow('no issue list')
    const long = 'x'.repeat(BODY_LIMIT + 1)
    expect(() => publish({ gh, repo: REPO, body: long, dryRun: false })).toThrow('over the 65000')
    expect(gh.writes).toEqual([])
  })
})

describe('main', () => {
  let folder: string
  let out: string[]
  let err: string[]

  beforeEach(() => {
    folder = mkdtempSync(join(tmpdir(), 'job-runs-'))
    out = []
    err = []
    const write = (file: string, name: string, cron: string) =>
      writeFileSync(join(folder, file), `name: ${name}\non:\n  schedule:\n    - cron: '${cron}'\n`)
    write('hourly.yml', 'Hourly', '43 * * * *')
    write('paused.yml', 'Paused', '0 6 * * *')
    write('weekly.yml', 'Weekly | odd', '0 7 * * 1')
    writeFileSync(join(folder, 'push.yml'), 'name: Push\non:\n  push:\n')
  })
  afterEach(() => rmSync(folder, { recursive: true, force: true }))

  const fixtures = () => ({
    [LISTING]: [[ours(50)]],
    [stateOf('hourly.yml')]: { state: 'active' },
    [runsOf('hourly.yml')]: {
      workflow_runs: [
        run(3, 'failure', '2027-01-02T08:46:00Z'),
        run(2, 'timed_out', '2027-01-02T07:46:00Z'),
        run(1, 'success', '2027-01-02T06:46:00Z')
      ]
    },
    [stateOf('paused.yml')]: { state: 'disabled_manually' },
    [runsOf('paused.yml')]: { workflow_runs: [run(4, 'cancelled', '2026-11-01T06:01:00Z')] },
    [stateOf('weekly.yml')]: { state: 'active' },
    [runsOf('weekly.yml')]: { workflow_runs: [] }
  })

  const go = (answers: Record<string, unknown>, env: Record<string, string> = {}) => {
    const gh = fakeGh(answers)
    const code = main({
      env: { GITHUB_REPOSITORY: REPO, DRY_RUN: 'false', ...env },
      gh,
      folder,
      now: NOW,
      appendFile: (_path: string, text: string) => out.push(`summary:${text}`),
      stdout: (line: string) => out.push(line),
      stderr: (line: string) => err.push(line)
    })
    return { code, gh }
  }

  it('publishes each scheduled workflow with its failures, streak and due time', () => {
    const { code, gh } = go(fixtures(), { RUN_URL: 'https://example.test/run/1' })
    expect(err).toEqual(['job-runs: did rewrite issue #50'])
    expect(code).toBe(0)
    const body = gh.writes[0].payload.body as string
    expect(body.startsWith(`${MARKER}\n# Scheduled job runs\n`)).toBe(true)
    expect(body).toContain('Run: https://example.test/run/1')
    expect(body).toContain(
      '| Hourly | hourly at :43 | [failure](https://github.com/acme/widgets/actions/runs/3) | 2027-01-02 08:46 UTC | 2 of 3 | yes |'
    )
    expect(body).toContain('| Weekly \\| odd | Mondays at 07:00 UTC | no run yet | - | 0 of 0 |')
    expect(body).toContain('| 0 of 1 | disabled_manually |')

    const data = JSON.parse(/```json\n(.*)\n```/.exec(body)?.[1] ?? 'null')
    expect(data).toMatchObject({ version: 1, generatedAt: '2027-01-02T12:00:00.000Z' })
    expect(data.jobs.map((job: { file: string }) => job.file)).toEqual([
      'hourly.yml',
      'paused.yml',
      'weekly.yml'
    ])
    expect(data.jobs[0]).toMatchObject({
      failed: 2,
      failureStreak: 2,
      overdue: 'yes',
      overdueAfter: '2027-01-02T11:43:00.000Z'
    })
    expect(data.jobs[0].runs[0]).toEqual({
      id: 3,
      conclusion: 'failure',
      at: '2027-01-02T08:46:00Z'
    })
    expect(data.jobs[1]).toMatchObject({ failureStreak: 0, overdue: 'unknown', overdueAfter: null })
    expect(data.jobs[2]).toMatchObject({ overdue: 'unknown', overdueAfter: null, runs: [] })
  })

  it('writes nothing unless DRY_RUN is exactly false, and fills the run summary', () => {
    const { code, gh } = go(fixtures(), { DRY_RUN: '', GITHUB_STEP_SUMMARY: '/summary' })
    expect(code).toBe(0)
    expect(gh.writes).toEqual([])
    expect(err).toEqual(['job-runs: would rewrite issue #50'])
    expect(out.some((line) => line.startsWith(`summary:${MARKER}`))).toBe(true)
  })

  it.each([
    ['a workflow GitHub does not know', stateOf('weekly.yml'), undefined],
    ['a workflow with no state', stateOf('weekly.yml'), {}],
    ['a missing run list', runsOf('hourly.yml'), { message: 'Server Error' }],
    ['a run with no result', runsOf('hourly.yml'), { workflow_runs: [{ id: 1 }] }]
  ])('exits 2 and leaves the issue alone on %s', (_name, key, answer) => {
    const answers: Record<string, unknown> = { ...fixtures(), [key]: answer }
    if (answer === undefined) delete answers[key]
    const { code, gh } = go(answers)
    expect(code).toBe(2)
    expect(gh.writes).toEqual([])
    expect(err).toHaveLength(1)
  })

  it('exits 2 with no repository or no scheduled workflow', () => {
    expect(go(fixtures(), { GITHUB_REPOSITORY: '' }).code).toBe(2)
    for (const file of ['hourly.yml', 'paused.yml', 'weekly.yml']) rmSync(join(folder, file))
    expect(go(fixtures()).code).toBe(2)
    expect(err).toEqual([
      'job-runs: GITHUB_REPOSITORY is not set',
      `job-runs: no scheduled workflow found in ${folder}`
    ])
  })
})
