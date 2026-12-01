import { afterEach, describe, expect, it } from 'vitest'
import { spawnSync } from 'child_process'
import { readFileSync, writeFileSync } from 'fs'
import { join, resolve } from 'path'
import { HAS_JQ } from './helpers/jq'
import { type GhRoutes, type GhStub, makeGhStub } from './helpers/ghStub'

const ROOT = resolve(__dirname, '..')
const SCRIPT = resolve(ROOT, '.github', 'scripts', 'dispatch', 'cleanup.sh')
const SKILL = resolve(ROOT, '.claude', 'skills', 'dispatch', 'SKILL.md')
const COMMENT_CHECK = resolve(ROOT, '.claude', 'skills', 'post-comment', 'scripts', 'check.sh')
const API = 'repos/o/r'
const PIPELINE = 'birdbrain-agent'
const MAINTAINER = 'thebristolsound'
const COLLABORATOR = 'a-collaborator'
const SHA = 'a1b2c3d4e5f60718293a4b5c6d7e8f9012345678'
// cleanup.sh reads the clock to age a claim out, so each time here is a time of a day on which
// it runs at 10:30.
const DAY = Date.now() - Date.parse('1970-01-01T10:30:00Z')
const clock = (time: string) =>
  new Date(DAY + Date.parse(`1970-01-01T${time}Z`)).toISOString().replace(/\.\d+/, '')
const STARTED = clock('10:00:00')
const BEFORE = clock('09:00:00')
// More than four hours before a claim taken during the run.
const STALE = clock('06:00:00')
const DURING = clock('10:10:00')
const LATER = clock('10:20:00')
// The run cleanup.sh speaks for, and one that overlaps it on the other host.
const RUN = '45906750654'
const OTHER = 'a278f8fd34212e0db3faea89fb4bc611'
const pendingText = (run: string) => `Reviewer pre-pass running. Run ${run}.`
const mark = (run: string) => `<!-- dispatch run: ${run} -->`
const cycleClaim = (run?: string) =>
  `Cycle claim: PR #7\n\nClaiming the review.${run === undefined ? '' : `\n${mark(run)}`}`
const dispatchClaim = (run?: string) =>
  `Dispatch slot claimed for this issue; a cycle is starting.${run === undefined ? '' : `\n${mark(run)}`}`

type Status = { state: string; by: string | null; at: string; description?: string }
type Comment = { by: string; at: string; body: string; id?: number }
type LabelEvent = { event: 'labeled' | 'unlabeled'; by: string; at: string }

// Agent PR #7, which closes issue #5, with its head's agent/pre-pass statuses newest first,
// the comments on #5, and issue #6 claimed under agent-wip with its label events and comments.
const toComments = (comments: Comment[]) =>
  comments.map(({ by, at, body, id }, i) => ({
    id: id ?? i + 1,
    user: { login: by },
    created_at: at,
    body
  }))
const routes = ({
  statuses = [],
  comments = [],
  wipEvents,
  wipComments = [{ by: PIPELINE, at: DURING, body: dispatchClaim(RUN) }]
}: {
  statuses?: Status[]
  comments?: Comment[]
  wipEvents?: LabelEvent[]
  wipComments?: Comment[]
}): GhRoutes => ({
  [`${API}/issues?state=open&labels=agent-pr&per_page=100`]: [{ number: 7, pull_request: {} }],
  [`${API}/pulls/7`]: { head: { sha: SHA }, body: 'Closes #5\n\nBody.' },
  [`${API}/commits/${SHA}/statuses?per_page=100`]: statuses.map(
    ({ by, at, description = '', ...rest }) => ({
      context: 'agent/pre-pass',
      ...rest,
      description,
      creator: by === null ? null : { login: by },
      created_at: at
    })
  ),
  [`${API}/statuses/${SHA}`]: {},
  [`${API}/issues/5/comments?per_page=100`]: toComments(comments),
  [`${API}/issues/5/comments`]: {},
  [`${API}/issues?state=open&labels=agent-wip&per_page=100`]:
    wipEvents === undefined ? [] : [{ number: 6 }],
  [`${API}/issues/6/events?per_page=100`]: (wipEvents ?? []).map(({ event, by, at }) => ({
    event,
    label: { name: 'agent-wip' },
    actor: { login: by },
    created_at: at
  })),
  [`${API}/issues/6/comments?per_page=100`]: toComments(wipComments),
  [`${API}/issues/6/comments`]: {},
  [`${API}/issues/6/labels/agent-wip`]: []
})

let stub: GhStub | undefined

afterEach(() => {
  stub?.cleanup()
  stub = undefined
})

const cleanup = (r: GhRoutes, jobStatus = 'cancelled', env: NodeJS.ProcessEnv = {}) => {
  stub?.cleanup()
  stub = makeGhStub(r)
  const result = spawnSync('bash', [SCRIPT], {
    cwd: stub.dir,
    encoding: 'utf8',
    env: {
      ...process.env,
      PATH: stub.path,
      GITHUB_REPOSITORY: 'o/r',
      GITHUB_STEP_SUMMARY: '/dev/null',
      STARTED,
      LOGIN: PIPELINE,
      JOB_STATUS: jobStatus,
      RUN_URL: 'https://example.test/run/1',
      // What the hosted runner sets. A cycle that runs this suite has an id of its own set.
      GITHUB_RUN_ID: RUN,
      DISPATCH_RUN_ID: '',
      ...env
    }
  })
  // Every call that writes: a -X method, or -f/-F fields, which make gh api POST.
  const writes = stub
    .calls()
    .filter((c) => / -X | -f | -F /.test(` ${c} `))
    .map((c) => c.replace(/^api /, ''))
  return { ...result, writes }
}

const POSTED_FAILURE = `${API}/statuses/${SHA} -f state=failure -f context=agent/pre-pass`
const RELEASED = `${API}/issues/5/comments -X POST -f body=Cycle release: PR #7`
const CLEARED = `${API}/issues/6/labels/agent-wip -X DELETE`

const pendingBy = (by: string | null, at = DURING, description = pendingText(RUN)): Status => ({
  state: 'pending',
  by,
  at,
  description
})
const verdict: Status = {
  state: 'failure',
  by: PIPELINE,
  at: BEFORE,
  description: '1 blocking: a false claim'
}

describe.skipIf(!HAS_JQ)('cleanup.sh counts only what the maintainer or the pipeline wrote', () => {
  it("turns this run's own pending into a failure", () => {
    const result = cleanup(routes({ statuses: [pendingBy(PIPELINE), verdict] }))
    expect(result.status, result.stderr).toBe(0)
    expect(result.writes.filter((w) => w.startsWith(POSTED_FAILURE))).toHaveLength(1)
  })

  it('links the failure it posts to the run page', () => {
    const { writes } = cleanup(routes({ statuses: [pendingBy(PIPELINE)] }))
    expect(writes.join('\n')).toContain('-f target_url=https://example.test/run/1')
  })

  // The local host's RUN_URL is words, and a status GitHub refused would stop cleanup before it
  // released the claims.
  it.each(['local dispatch run 1 on box', ''])(
    'posts the failure without a link, then releases the claim, when the run page is "%s"',
    (RUN_URL) => {
      const comments = [{ by: PIPELINE, at: DURING, body: cycleClaim(RUN) }]
      const result = cleanup(routes({ statuses: [pendingBy(PIPELINE)], comments }), 'cancelled', {
        RUN_URL
      })
      expect(result.status, result.stderr).toBe(0)
      expect(result.writes).toHaveLength(2)
      expect(result.writes[0]).toContain(POSTED_FAILURE)
      expect(result.writes[0]).not.toContain('target_url')
      expect(result.writes[1]).toBe(RELEASED)
    }
  )

  it.each([
    [COLLABORATOR, COLLABORATOR],
    ['github-actions[bot]', 'github-actions[bot]'],
    ['no recorded account', null]
  ])('leaves a pending posted by %s during the run alone', (_label, by) => {
    const result = cleanup(routes({ statuses: [pendingBy(by), verdict] }))
    expect(result.status, result.stderr).toBe(0)
    expect(result.writes).toEqual([])
  })

  it("still fails this run's pending when another account posted a newer status over it", () => {
    const newer: Status = { state: 'success', by: COLLABORATOR, at: LATER }
    const result = cleanup(routes({ statuses: [newer, pendingBy(PIPELINE)] }))
    expect(result.status, result.stderr).toBe(0)
    expect(result.writes.filter((w) => w.startsWith(POSTED_FAILURE))).toHaveLength(1)
  })

  it('releases a claim this run took when only another account posted a release', () => {
    const comments = [
      { by: PIPELINE, at: DURING, body: cycleClaim(RUN) },
      { by: COLLABORATOR, at: LATER, body: 'Cycle release: PR #7\nNot really.' }
    ]
    const result = cleanup(routes({ comments }))
    expect(result.status, result.stderr).toBe(0)
    expect(result.writes).toEqual([RELEASED])
  })

  it.each([PIPELINE, MAINTAINER])('does not release a claim %s already released', (by) => {
    const comments = [
      { by: PIPELINE, at: DURING, body: cycleClaim(RUN) },
      { by, at: LATER, body: 'Cycle release: PR #7\nDone.' }
    ]
    const result = cleanup(routes({ comments }))
    expect(result.status, result.stderr).toBe(0)
    expect(result.writes).toEqual([])
  })

  it('clears an agent-wip claim the pipeline took during a run that failed', () => {
    const result = cleanup(
      routes({ wipEvents: [{ event: 'labeled', by: PIPELINE, at: DURING }] }),
      'failure'
    )
    expect(result.status, result.stderr).toBe(0)
    expect(result.writes).toContain(CLEARED)
  })

  it('keeps an older claim another account took off and put back during the run', () => {
    const wipEvents: LabelEvent[] = [
      { event: 'labeled', by: PIPELINE, at: BEFORE },
      { event: 'unlabeled', by: COLLABORATOR, at: DURING },
      { event: 'labeled', by: COLLABORATOR, at: LATER }
    ]
    const result = cleanup(routes({ wipEvents }), 'failure')
    expect(result.status, result.stderr).toBe(0)
    expect(result.writes).toEqual([])
  })
})

describe.skipIf(!HAS_JQ)('cleanup.sh undoes only what its own run wrote', () => {
  const labelled = (at = DURING): LabelEvent[] => [{ event: 'labeled', by: PIPELINE, at }]

  it.each([
    ['names the run of another host', pendingText(OTHER)],
    ['names a run whose id starts with this one', pendingText(`${RUN}1`)],
    ['names no run, as a sweep posts it', 'Reviewer pre-pass running.']
  ])('leaves a pending that %s', (_label, description) => {
    const result = cleanup(routes({ statuses: [pendingBy(PIPELINE, DURING, description)] }))
    expect(result.status, result.stderr).toBe(0)
    expect(result.writes).toEqual([])
  })

  it.each([
    ['names the run of another host', cycleClaim(OTHER)],
    ['names a run whose id starts with this one', cycleClaim(`${RUN}1`)],
    ['names no run, as an interactive session posts it', cycleClaim()],
    ['another account posted with its run in it', cycleClaim(RUN), MAINTAINER]
  ])('leaves a cycle claim that %s', (_label, body, by = PIPELINE) => {
    const result = cleanup(routes({ comments: [{ by, at: DURING, body }] }))
    expect(result.status, result.stderr).toBe(0)
    expect(result.writes).toEqual([])
  })

  it.each([
    ['names the run of another host', dispatchClaim(OTHER)],
    ['names a run whose id starts with this one', dispatchClaim(`${RUN}1`)],
    ['names no run', dispatchClaim()]
  ])('leaves an agent-wip whose claim comment %s', (_label, body) => {
    const result = cleanup(
      routes({ wipEvents: labelled(), wipComments: [{ by: PIPELINE, at: DURING, body }] }),
      'failure'
    )
    expect(result.status, result.stderr).toBe(0)
    expect(result.writes).toEqual([])
  })

  it('undoes its own writes on the host that names its run in DISPATCH_RUN_ID', () => {
    const result = cleanup(
      routes({
        statuses: [pendingBy(PIPELINE, DURING, pendingText(OTHER))],
        comments: [{ by: PIPELINE, at: DURING, body: cycleClaim(OTHER) }],
        wipEvents: labelled(),
        wipComments: [{ by: PIPELINE, at: DURING, body: dispatchClaim(OTHER) }]
      }),
      'failure',
      { DISPATCH_RUN_ID: OTHER }
    )
    expect(result.status, result.stderr).toBe(0)
    expect(result.writes.filter((w) => w.startsWith(POSTED_FAILURE))).toHaveLength(1)
    expect(result.writes).toContain(RELEASED)
    expect(result.writes).toContain(CLEARED)
  })

  // A re-run of an Actions run keeps its id, and the first attempt's own cleanup has run.
  it('leaves what an earlier attempt of the same run wrote', () => {
    const result = cleanup(
      routes({
        statuses: [pendingBy(PIPELINE, BEFORE)],
        comments: [{ by: PIPELINE, at: BEFORE, body: cycleClaim(RUN) }],
        wipEvents: labelled(),
        wipComments: [{ by: PIPELINE, at: BEFORE, body: dispatchClaim(RUN) }]
      }),
      'failure'
    )
    expect(result.status, result.stderr).toBe(0)
    expect(result.writes).toEqual([])
  })

  it('fails, and writes nothing, when it is told no run id', () => {
    const result = cleanup(
      routes({ statuses: [pendingBy(PIPELINE, DURING, pendingText(''))] }),
      'failure',
      { GITHUB_RUN_ID: '' }
    )
    expect(result.status).not.toBe(0)
    expect(result.stderr).toContain('no run id')
    expect(result.writes).toEqual([])
  })

  // A release ends every claim on the PR before it, so one posted for a claim that lost would
  // end the winner's.
  it.each([
    ['an earlier claim of another run', BEFORE, cycleClaim(OTHER)],
    ['an earlier claim of a session that names no run', BEFORE, cycleClaim()],
    ['an earlier claim of the maintainer', BEFORE, cycleClaim(), MAINTAINER],
    ['a claim of the same second with a lower id', DURING, cycleClaim(OTHER)]
  ])('does not release a cycle claim that lost to %s', (_label, at, body, by = PIPELINE) => {
    const comments = [
      { id: 2, by: PIPELINE, at: DURING, body: cycleClaim(RUN) },
      { id: 1, by, at, body }
    ]
    const result = cleanup(routes({ comments }))
    expect(result.status, result.stderr).toBe(0)
    expect(result.writes).toEqual([])
  })

  it.each([
    ['lost to it', LATER, cycleClaim(OTHER), PIPELINE],
    ['was stale when it was taken', STALE, cycleClaim(OTHER), PIPELINE],
    ['came from another account', BEFORE, cycleClaim(OTHER), COLLABORATOR],
    ['is on another PR', BEFORE, cycleClaim(OTHER).replace('#7', '#70'), PIPELINE]
  ])('releases the cycle claim it holds beside one that %s', (_label, at, body, by) => {
    const comments = [
      { by, at, body },
      { by: PIPELINE, at: DURING, body: cycleClaim(RUN) }
    ]
    const result = cleanup(routes({ comments }))
    expect(result.status, result.stderr).toBe(0)
    expect(result.writes).toEqual([RELEASED])
  })

  // A finish phase run again hours later: the claim of its run is stale, and a newer run can
  // have taken the PR since, or take it before a release is posted.
  it.each([
    ['another run took the PR since', [{ by: PIPELINE, at: BEFORE, body: cycleClaim(OTHER) }]],
    ['nobody took the PR since', []]
  ])('does not release a cycle claim of its own that went stale, when %s', (_label, since) => {
    const comments = [{ by: PIPELINE, at: clock('06:29:00'), body: cycleClaim(RUN) }, ...since]
    const result = cleanup(routes({ comments }), 'cancelled', { STARTED: STALE })
    expect(result.status, result.stderr).toBe(0)
    expect(result.writes).toEqual([])
  })

  it('releases a cycle claim of its own that is almost four hours old', () => {
    const comments = [{ by: PIPELINE, at: clock('06:45:00'), body: cycleClaim(RUN) }]
    const result = cleanup(routes({ comments }), 'cancelled', { STARTED: STALE })
    expect(result.status, result.stderr).toBe(0)
    expect(result.writes).toEqual([RELEASED])
  })

  it('releases its cycle claim when the release after it is for another PR', () => {
    const comments = [
      { by: PIPELINE, at: DURING, body: cycleClaim(RUN) },
      { by: PIPELINE, at: LATER, body: 'Cycle release: PR #70' }
    ]
    const result = cleanup(routes({ comments }))
    expect(result.status, result.stderr).toBe(0)
    expect(result.writes).toEqual([RELEASED])
  })

  it('releases the cycle claim it took after another run released its own', () => {
    const comments = [
      { by: PIPELINE, at: BEFORE, body: cycleClaim(OTHER) },
      { by: PIPELINE, at: clock('09:30:00'), body: 'Cycle release: PR #7' },
      { by: PIPELINE, at: DURING, body: cycleClaim(RUN) }
    ]
    const result = cleanup(routes({ comments }))
    expect(result.status, result.stderr).toBe(0)
    expect(result.writes).toEqual([RELEASED])
  })

  it.each([
    ['an earlier claim of another run', BEFORE, dispatchClaim(OTHER)],
    ['an earlier claim that names no run', BEFORE, dispatchClaim()],
    ['an earlier claim of the maintainer', BEFORE, dispatchClaim(), MAINTAINER],
    ['a claim of the same second with a lower id', DURING, dispatchClaim(OTHER)]
  ])(
    "keeps the winner's agent-wip when its own claim lost to %s",
    (_label, at, body, by = PIPELINE) => {
      const wipComments = [
        { id: 2, by: PIPELINE, at: DURING, body: dispatchClaim(RUN) },
        { id: 1, by, at, body }
      ]
      const result = cleanup(routes({ wipEvents: labelled(LATER), wipComments }), 'failure')
      expect(result.status, result.stderr).toBe(0)
      expect(result.writes).toEqual([])
    }
  )

  it.each([
    ['lost to it', LATER, dispatchClaim(OTHER), PIPELINE],
    ['was stale when it was taken', STALE, dispatchClaim(OTHER), PIPELINE],
    ['came from another account', BEFORE, dispatchClaim(OTHER), COLLABORATOR],
    ['is the other kind of claim', BEFORE, cycleClaim(OTHER), PIPELINE]
  ])('clears the agent-wip it holds beside a claim that %s', (_label, at, body, by) => {
    const wipComments = [
      { by, at, body },
      { by: PIPELINE, at: DURING, body: dispatchClaim(RUN) }
    ]
    const result = cleanup(routes({ wipEvents: labelled(), wipComments }), 'failure')
    expect(result.status, result.stderr).toBe(0)
    expect(result.writes).toContain(CLEARED)
  })

  it('keeps the agent-wip of a run that claimed the issue after its own claim went stale', () => {
    const wipComments = [
      { by: PIPELINE, at: clock('06:29:00'), body: dispatchClaim(RUN) },
      { by: PIPELINE, at: BEFORE, body: dispatchClaim(OTHER) }
    ]
    const result = cleanup(
      routes({ wipEvents: labelled(clock('06:29:05')), wipComments }),
      'failure',
      { STARTED: STALE }
    )
    expect(result.status, result.stderr).toBe(0)
    expect(result.writes).toEqual([])
  })

  it('keeps an agent-wip another run put on after its own claim had ended', () => {
    const wipEvents: LabelEvent[] = [
      { event: 'labeled', by: PIPELINE, at: clock('10:10:05') },
      { event: 'unlabeled', by: PIPELINE, at: clock('10:12:00') },
      { event: 'labeled', by: PIPELINE, at: clock('10:20:05') }
    ]
    const wipComments = [
      { by: PIPELINE, at: DURING, body: dispatchClaim(RUN) },
      { by: PIPELINE, at: LATER, body: dispatchClaim(OTHER) }
    ]
    const result = cleanup(routes({ wipEvents, wipComments }), 'failure')
    expect(result.status, result.stderr).toBe(0)
    expect(result.writes).toEqual([])
  })

  it('clears the agent-wip it put on after the claim of another run had ended', () => {
    const wipEvents: LabelEvent[] = [
      { event: 'labeled', by: PIPELINE, at: clock('09:00:05') },
      { event: 'unlabeled', by: PIPELINE, at: clock('09:30:00') },
      { event: 'labeled', by: PIPELINE, at: clock('10:10:05') }
    ]
    const wipComments = [
      { by: PIPELINE, at: BEFORE, body: dispatchClaim(OTHER) },
      { by: PIPELINE, at: DURING, body: dispatchClaim(RUN) }
    ]
    const result = cleanup(routes({ wipEvents, wipComments }), 'failure')
    expect(result.status, result.stderr).toBe(0)
    expect(result.writes).toContain(CLEARED)
  })

  // The pre-gate puts a label an untrusted account took off back on as the machine account.
  it.each([
    ['took no claim', []],
    ['lost the claim', [{ by: PIPELINE, at: DURING, body: dispatchClaim(RUN) }]]
  ])(
    'keeps the agent-wip of another run that its own pre-gate restored, when it %s',
    (_label, own) => {
      const wipEvents: LabelEvent[] = [
        { event: 'labeled', by: PIPELINE, at: BEFORE },
        { event: 'unlabeled', by: COLLABORATOR, at: clock('09:30:00') },
        { event: 'labeled', by: PIPELINE, at: DURING }
      ]
      const wipComments = [{ by: PIPELINE, at: BEFORE, body: dispatchClaim(OTHER) }, ...own]
      const result = cleanup(routes({ wipEvents, wipComments }), 'failure')
      expect(result.status, result.stderr).toBe(0)
      expect(result.writes).toEqual([])
    }
  )
})

// The cycle writes these texts and cleanup.sh reads them back, so one side changing alone would
// leave every write of every run in place.
describe.skipIf(!HAS_JQ)('what a cycle is told to write is what cleanup.sh reads back', () => {
  const inCycle = (run: string) => ({
    ...process.env,
    BIRDBRAIN_DISPATCH: '1',
    DISPATCH_RUN_ID: run
  })
  const check = (body: string, run: string, env: NodeJS.ProcessEnv = {}) => {
    stub?.cleanup()
    stub = makeGhStub({})
    const file = join(stub.dir, 'comment.md')
    writeFileSync(file, body)
    return spawnSync('bash', [COMMENT_CHECK, file], {
      encoding: 'utf8',
      env: { ...inCycle(run), ...env }
    })
  }
  const skill = readFileSync(SKILL, 'utf8')

  it('the pending the skill posts, with a run id and without one', () => {
    const line = skill.match(/^ *-f description=("Reviewer pre-pass running\..*")$/m)?.[1]
    const expanded = (env: NodeJS.ProcessEnv) =>
      spawnSync('bash', ['-c', `printf '%s' ${line}`], { encoding: 'utf8', env }).stdout
    expect(expanded(inCycle(RUN))).toBe(pendingText(RUN))
    expect(expanded({ ...inCycle(''), DISPATCH_RUN_ID: undefined })).toBe(
      'Reviewer pre-pass running.'
    )
    const result = cleanup(
      routes({ statuses: [pendingBy(PIPELINE, DURING, expanded(inCycle(OTHER)))] }),
      'failure',
      { DISPATCH_RUN_ID: OTHER }
    )
    expect(result.writes.filter((w) => w.startsWith(POSTED_FAILURE))).toHaveLength(1)
  })

  it.each([
    ['cycle claim', cycleClaim],
    ['dispatch claim', dispatchClaim]
  ])('the %s the comment check lets through', (_label, claim) => {
    for (const run of [RUN, OTHER]) {
      expect(check(claim(run), run).status).toBe(0)
      for (const refused of [claim(), claim(`${run}1`)]) {
        const result = check(refused, run)
        expect(result.status).toBe(1)
        expect(result.stderr).toContain(mark(run))
      }
    }
  })

  it.each([
    ['cycle claim', cycleClaim],
    ['dispatch claim', dispatchClaim]
  ])('a %s outside a scheduled cycle names no run', (_label, claim) => {
    const result = check(claim(), RUN, { BIRDBRAIN_DISPATCH: undefined })
    expect(result.status, result.stderr).toBe(0)
  })

  it('a claim that names its run only in a collapsed block is refused', () => {
    const block = `<details>\n<summary>The run</summary>\n\n${mark(RUN)}\n\n</details>`
    const result = check(`${cycleClaim()}\n\n${block}`, RUN)
    expect(result.status).toBe(1)
    expect(result.stderr).toContain('outside any <details> block')
  })

  it('a claim is refused in a cycle that has no run id to name', () => {
    const result = check(cycleClaim(RUN), '')
    expect(result.status).toBe(1)
    expect(result.stderr).toContain('DISPATCH_RUN_ID')
  })

  it('the first lines the skill gives for its two claims', () => {
    const text = skill.replace(/\s+/g, ' ')
    expect(text).toContain('first line exactly `Cycle claim: PR #<pr>`')
    expect(text).toContain(`first line exactly \`${dispatchClaim()}\``)
  })
})
