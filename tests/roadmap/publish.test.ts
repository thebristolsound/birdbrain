import { describe, expect, it } from 'vitest'
import {
  LABEL,
  STATUS_MARKER,
  publish
  // @ts-expect-error - build script with no type declarations; the tsconfigs exclude scripts/
} from '../../scripts/roadmap/lib/publish.mjs'
// @ts-expect-error - build script with no type declarations; the tsconfigs exclude scripts/
import { computeStatus } from '../../scripts/roadmap/lib/status.mjs'
import { fakeGh } from './gh'
import { NOW, ROOT, issue, lane, snapshotOf } from './helpers'

const REPO = 'acme/widgets'
const LISTING = `repos/${REPO}/issues?state=open&creator=github-actions%5Bbot%5D&per_page=100`
const LABEL_READ = `repos/${REPO}/labels/${LABEL}`
const STATUS = computeStatus(
  snapshotOf({ root: ROOT, children: { 1: [lane(10, { subTotal: 1 })], 10: [issue(11)] } }),
  { now: NOW }
)

const statusIssue = (number: number, over: Record<string, unknown> = {}) => ({
  number,
  user: { login: 'github-actions[bot]' },
  labels: [{ name: LABEL }],
  body: `${STATUS_MARKER}\nold`,
  ...over
})

describe('publish', () => {
  it('creates the label and opens the issue on the first run', () => {
    const gh = fakeGh({ [LISTING]: [[]] })
    const outcome = publish({ gh, repo: REPO, status: STATUS, dryRun: false })

    expect(outcome).toEqual({
      dryRun: false,
      issue: null,
      duplicates: [],
      writes: ['create the roadmap-status label', 'open the roadmap-status issue']
    })
    expect(gh.writes.map((write) => [write.method, write.endpoint])).toEqual([
      ['POST', `repos/${REPO}/labels`],
      ['POST', `repos/${REPO}/issues`]
    ])
    expect(gh.writes[1].payload).toMatchObject({
      title: 'Roadmap status',
      labels: ['roadmap-status', 'process']
    })
    expect(gh.writes[1].payload.body).toMatch(/^<!-- roadmap-status -->\n# Roadmap status\n/)
  })

  it('opens the issue without creating a label that exists', () => {
    const gh = fakeGh({ [LISTING]: [[]], [LABEL_READ]: { name: LABEL } })
    publish({ gh, repo: REPO, status: STATUS, dryRun: false })
    expect(gh.writes.map((write) => write.endpoint)).toEqual([`repos/${REPO}/issues`])
  })

  it('rewrites the open status issue and nothing else', () => {
    const gh = fakeGh({ [LISTING]: [[statusIssue(500)]] })
    const outcome = publish({
      gh,
      repo: REPO,
      status: STATUS,
      runUrl: 'https://example.test/run/2',
      dryRun: false
    })

    expect(outcome.writes).toEqual(['rewrite issue #500'])
    expect(gh.writes).toHaveLength(1)
    expect(gh.writes[0]).toMatchObject({ method: 'PATCH', endpoint: `repos/${REPO}/issues/500` })
    expect(gh.writes[0].payload.body).toContain('Run: https://example.test/run/2')
    expect(gh.writes[0].payload).not.toHaveProperty('labels')
  })

  it('plans the same writes on a dry run and makes none', () => {
    const gh = fakeGh({ [LISTING]: [[statusIssue(500)]] })
    const outcome = publish({ gh, repo: REPO, status: STATUS })
    expect(outcome).toMatchObject({ dryRun: true, writes: ['rewrite issue #500'] })
    expect(gh.writes).toEqual([])
  })

  it('rewrites the lower-numbered issue when two are open and names the other', () => {
    const gh = fakeGh({ [LISTING]: [[statusIssue(700)], [statusIssue(500)]] })
    const outcome = publish({ gh, repo: REPO, status: STATUS, dryRun: false })
    expect(outcome).toMatchObject({ issue: 500, duplicates: [700] })
    expect(gh.writes[0].endpoint).toBe(`repos/${REPO}/issues/500`)
  })

  it('does not take an issue for the status unless label, author and marker all match', () => {
    const gh = fakeGh({
      [LISTING]: [
        [
          statusIssue(501, { user: { login: 'someone' } }),
          statusIssue(502, { labels: [{ name: 'process' }] }),
          statusIssue(503, { body: 'Roadmap status, written by hand' }),
          { ...statusIssue(504), pull_request: {} }
        ]
      ],
      [LABEL_READ]: { name: LABEL }
    })
    const outcome = publish({ gh, repo: REPO, status: STATUS, dryRun: false })
    expect(outcome.issue).toBeNull()
    expect(gh.writes.map((write) => write.method)).toEqual(['POST'])
  })

  it('refuses a status too long for an issue body, before any write', () => {
    const gh = fakeGh({ [LISTING]: [[statusIssue(500)]] })
    const drift = Array.from({ length: 700 }, (_, index) => ({
      id: `check-${index}`,
      summary: 'y'.repeat(100),
      items: []
    }))
    expect(() => publish({ gh, repo: REPO, status: { ...STATUS, drift }, dryRun: false })).toThrow(
      /^the status is \d+ characters, over the 65000 an issue body may hold$/
    )
    expect(gh.writes).toEqual([])
  })

  it('fails when the issue list cannot be read, instead of opening a second issue', () => {
    const gh = fakeGh({ [LISTING]: { message: 'Server Error' } })
    expect(() => publish({ gh, repo: REPO, status: STATUS, dryRun: false })).toThrow(
      'GitHub returned no issue list'
    )
    expect(gh.writes).toEqual([])
  })
})
