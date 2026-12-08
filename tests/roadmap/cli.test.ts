import { describe, expect, it } from 'vitest'
// @ts-expect-error - build script with no type declarations; the tsconfigs exclude scripts/
import { main, parseArgs } from '../../scripts/roadmap/cli.mjs'
import { fakeGh, pullsPage, rawIssue } from './gh'
import { NOW } from './helpers'

const REPO = 'acme/widgets'
const OPEN = `repos/${REPO}/issues?state=open&per_page=100`
const SUBS = `repos/${REPO}/issues/1/sub_issues?per_page=100`
const LISTING = `repos/${REPO}/issues?state=open&creator=github-actions%5Bbot%5D&per_page=100`

const fixtures = (over: Record<string, unknown> = {}) => ({
  [OPEN]: [[rawIssue(1, { labels: [{ name: 'roadmap:root' }], subs: 1 })]],
  [SUBS]: [[rawIssue(10, { labels: [{ name: 'roadmap:lane' }], parent: 1 })]],
  graphql: [pullsPage([])],
  [LISTING]: [[]],
  ...over
})

const run = (argv: string[], env: Record<string, string>, gh = fakeGh(fixtures())) => {
  const out: string[] = []
  const err: string[] = []
  const summary: string[] = []
  const code = main(argv, {
    env,
    gh,
    now: () => NOW,
    appendFile: (_path: string, text: string) => summary.push(text),
    stdout: (line: string) => out.push(line),
    stderr: (line: string) => err.push(line)
  })
  return { code, out: out.join('\n'), err, summary, gh }
}

describe('parseArgs', () => {
  it('defaults to text and no publishing', () => {
    expect(parseArgs([])).toEqual({ format: 'text', publish: false })
  })

  it('refuses two output formats and an unknown argument', () => {
    expect(() => parseArgs(['--json', '--markdown'])).toThrow('choose one output format')
    expect(() => parseArgs(['--nope'])).toThrow('unknown argument "--nope"')
  })
})

describe('main', () => {
  it('prints the status as text and exits 0', () => {
    const { code, out, gh } = run([], { GITHUB_REPOSITORY: REPO })
    expect(code).toBe(0)
    expect(out).toContain('# Roadmap status')
    expect(out).toContain('standing lane, no sub-issues.')
    expect(out).not.toContain('https://')
    expect(gh.writes).toEqual([])
  })

  it('prints JSON an agent can parse', () => {
    const { out } = run(['--json'], { GITHUB_REPOSITORY: REPO })
    expect(JSON.parse(out)).toMatchObject({ repo: REPO, root: { number: 1 }, drift: [] })
  })

  it('asks gh which repository the folder belongs to when the environment does not say', () => {
    const gh = fakeGh(fixtures({ 'repos/{owner}/{repo}': { full_name: REPO } }))
    const { code, out } = run(['--json'], {}, gh)
    expect(code).toBe(0)
    expect(JSON.parse(out).repo).toBe(REPO)
  })

  it('exits 2 with the reason when the roadmap cannot be read', () => {
    const gh = fakeGh(fixtures({ [OPEN]: [[rawIssue(1)]] }))
    const { code, out, err } = run([], { GITHUB_REPOSITORY: REPO }, gh)
    expect(code).toBe(2)
    expect(out).toBe('')
    expect(err).toEqual(['roadmap: no open issue carries the roadmap:root label'])
  })

  it('exits 2 on a bad argument', () => {
    const { code, err } = run(['--nope'], { GITHUB_REPOSITORY: REPO })
    expect(code).toBe(2)
    expect(err[0]).toContain('unknown argument "--nope"')
  })

  it('writes nothing with --publish unless DRY_RUN is exactly false', () => {
    for (const DRY_RUN of ['true', '', 'FALSE']) {
      const { code, err, gh } = run(['--publish'], { GITHUB_REPOSITORY: REPO, DRY_RUN })
      expect(code).toBe(0)
      expect(gh.writes).toEqual([])
      expect(err).toContain('roadmap: would open the roadmap-status issue')
      expect(err).toContain('roadmap: dry run: nothing was written (DRY_RUN is not "false")')
    }
  })

  it('opens the status issue with --publish and DRY_RUN=false', () => {
    const { code, err, gh } = run(['--markdown', '--publish'], {
      GITHUB_REPOSITORY: REPO,
      DRY_RUN: 'false',
      RUN_URL: 'https://example.test/run/3'
    })
    expect(code).toBe(0)
    expect(err).toContain('roadmap: did open the roadmap-status issue')
    const opened = gh.writes.find((write) => write.endpoint === `repos/${REPO}/issues`)
    expect(opened?.payload.body).toContain('Run: https://example.test/run/3')
  })

  it('exits 2 when it cannot publish, and still prints the status it computed', () => {
    const gh = fakeGh(fixtures({ [LISTING]: {} }))
    const { code, out, err, summary } = run(
      ['--publish'],
      { GITHUB_REPOSITORY: REPO, DRY_RUN: 'false', GITHUB_STEP_SUMMARY: '/summary' },
      gh
    )
    expect(code).toBe(2)
    expect(out).toContain('# Roadmap status')
    expect(err).toEqual(['roadmap: could not publish: GitHub returned no issue list'])
    expect(summary.join('')).toContain('- could not publish: GitHub returned no issue list')
  })

  it('names a second status issue it ignored', () => {
    const second = (number: number) => ({
      number,
      user: { login: 'github-actions[bot]' },
      labels: [{ name: 'roadmap-status' }],
      body: '<!-- roadmap-status -->\n'
    })
    const gh = fakeGh(fixtures({ [LISTING]: [[second(500), second(700)]] }))
    const { err } = run(['--publish'], { GITHUB_REPOSITORY: REPO, DRY_RUN: 'false' }, gh)
    expect(err).toContain(
      'roadmap: more than one open roadmap-status issue; used #500, ignored #700'
    )
  })

  it('writes the status to the run summary under the workflow', () => {
    const { summary } = run([], { GITHUB_REPOSITORY: REPO, GITHUB_STEP_SUMMARY: '/summary' })
    expect(summary).toHaveLength(1)
    expect(summary[0]).toContain('# Roadmap status')
  })
})
