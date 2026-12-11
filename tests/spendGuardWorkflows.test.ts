import { describe, expect, it } from 'vitest'
import { readdirSync, readFileSync } from 'fs'
import { join } from 'path'

// The spend ruling on #1310: a job that reads a stored secret runs only when the maintainer
// started the attempt, or on a schedule's first attempt where the workflow has one.
// github.triggering_actor names whoever started the attempt; github.actor keeps the first
// attempt's user on a re-run, which anyone with write access can start.
const WORKFLOWS = join(__dirname, '..', '.github', 'workflows')
const GUARD = "github.triggering_actor == 'thebristolsound'"
const SCHEDULED = "(github.event_name == 'schedule' && github.run_attempt == '1')"
// hunks also admits the machine account, which pushes agent PRs.
const GUARD_OR_MACHINE = `(${GUARD} || github.triggering_actor == 'birdbrain-agent')`
// The maintainer's follow-up spend ruling of 2026-09-28: the paid credentials belong in this
// environment, which admits only main and `v*` tags. hunks runs on pull request refs, which it
// refuses, so it goes without.
const ENVIRONMENT = 'paid-runs'
const PAID_SECRETS = [
  'BIRDBRAIN_AGENT_GH_TOKEN',
  'BIRDBRAIN_AGENT_GH_TOKEN_B',
  'CLAUDE_CODE_OAUTH_TOKEN',
  'RELEASE_TAG_TOKEN',
  'TYPESAFE_API_KEY'
]
const NO_ENVIRONMENT = ['jev-lens.yml hunks']
// The maintainer's ruling of 2026-11-10 (ADR-0057): the review fleet starts on events other
// accounts cause, so each of its secret-reading jobs must instead carry, as a top-level
// conjunct, either the named actors' guard or the scheduled-first-attempt test. Its relay job
// alone holds the maintainer's relay token, in an environment of its own. The machine account is
// named by the variable the fleet's identity step already reads, so the two cannot disagree; an
// unset variable matches no actor.
const FLEET = 'review-fleet.yml'
const FLEET_GUARD =
  "(github.triggering_actor == 'thebristolsound'" +
  ' || github.triggering_actor == vars.BIRDBRAIN_AGENT_GH_LOGIN' +
  " || github.triggering_actor == 'chatgpt-codex-connector[bot]'" +
  " || github.triggering_actor == 'github-actions[bot]')"
const FLEET_SCHEDULED = ["github.event_name == 'schedule'", "github.run_attempt == '1'"]
const RELAY = { job: `${FLEET} relay`, environment: 'codex-relay', secret: 'CODEX_RELAY_TOKEN' }
// Events whose GITHUB_REF is a pull request's merge ref, which the environment refuses.
const PR_REF_EVENTS = ['pull_request', 'pull_request_review', 'pull_request_review_comment']

// Each job's lines under `jobs:`, keyed by job id.
function jobBlocks(content: string): Map<string, string[]> {
  const blocks = new Map<string, string[]>()
  const lines = content.split('\n')
  let current: string[] | undefined
  for (const line of lines.slice(lines.indexOf('jobs:') + 1)) {
    const header = line.match(/^ {2}([A-Za-z0-9_-]+):\s*$/)
    if (header) {
      current = []
      blocks.set(header[1], current)
    } else if (/^[^\s#]/.test(line)) {
      break
    } else {
      current?.push(line)
    }
  }
  return blocks
}

// A job's own `if:`, including the continuation lines of a block scalar.
function jobIf(block: string[]): string {
  const start = block.findIndex((line) => /^ {4}if:/.test(line))
  if (start === -1) return ''
  const rest = block.slice(start + 1)
  const end = rest.findIndex((line) => line.trim() !== '' && !/^ {5}/.test(line))
  return [block[start], ...rest.slice(0, end === -1 ? rest.length : end)].join('\n')
}

// The top-level trigger names under `on:`.
function triggers(content: string): string[] {
  const lines = content.split('\n')
  const names: string[] = []
  for (const line of lines.slice(lines.indexOf('on:') + 1)) {
    if (/^[^\s#]/.test(line)) break
    const name = line.match(/^ {2}([a-z_]+):/)
    if (name) names.push(name[1])
  }
  return names
}

// Split an expression on a top-level operator, ignoring any inside parentheses.
function splitTop(expr: string, op: '&&' | '||'): string[] {
  const parts: string[] = []
  let depth = 0
  let start = 0
  for (let i = 0; i < expr.length; i++) {
    if (expr[i] === '(') depth++
    else if (expr[i] === ')') depth--
    else if (depth === 0 && expr.startsWith(op, i)) {
      parts.push(expr.slice(start, i).trim())
      start = i + op.length
    }
  }
  return [...parts, expr.slice(start).trim()]
}

// The scheduled alternative's partner: the guard, or the guard narrowed by further conjuncts
// (pr-review.yml admits only one label event).
function guardsPartner(alt: string): boolean {
  if (alt === GUARD) return true
  if (!wrapped(alt)) return false
  const inner = alt.slice(1, -1)
  return splitTop(inner, '||').length === 1 && splitTop(inner, '&&')[0] === GUARD
}

// True when the expression is the scheduled first attempt or its guarded partner, and
// nothing else.
function scheduledOrGuarded(expr: string): boolean {
  const alternatives = splitTop(expr, '||')
  return (
    alternatives.length === 2 && alternatives[0] === SCHEDULED && guardsPartner(alternatives[1])
  )
}

// True when one parenthesis pair wraps the whole expression.
function wrapped(expr: string): boolean {
  if (!expr.startsWith('(') || !expr.endsWith(')')) return false
  let depth = 0
  for (let i = 0; i < expr.length - 1; i++) {
    if (expr[i] === '(') depth++
    else if (expr[i] === ')') depth--
    if (depth === 0) return false
  }
  return true
}

// The schedule's form: that pair as the whole condition, or as one parenthesized top-level
// conjunct, where the other conjuncts can only narrow it (pr-review.yml adds the schedule's
// switch, and its light jobs the pre-gate's outputs).
function admitsScheduleOrGuard(expr: string): boolean {
  if (scheduledOrGuarded(expr)) return true
  if (splitTop(expr, '||').length > 1) return false
  return splitTop(expr, '&&').some((c) => wrapped(c) && scheduledOrGuarded(c.slice(1, -1)))
}

// The expression of a job's `if:`, on one line.
const expression = (condition: string): string =>
  condition
    .replace(/^\s*if:\s*(?:[>|]-?)?/, '')
    .replace(/\s+/g, ' ')
    .trim()

type Job = { file: string; job: string; condition: string; scheduled: boolean; block: string[] }

const allJobs: Job[] = readdirSync(WORKFLOWS)
  .filter((file) => file.endsWith('.yml'))
  .flatMap((file) => {
    const content = readFileSync(join(WORKFLOWS, file), 'utf8')
    return [...jobBlocks(content)].map(([job, block]) => ({
      file,
      job,
      condition: jobIf(block),
      scheduled: /^ {2}schedule:/m.test(content),
      block
    }))
  })

const readsSecret = ({ block }: Job): boolean =>
  block.some((line) => /\bsecrets\.[A-Z_]+/.test(line))

const secretJobs = allJobs
  .filter(readsSecret)
  .filter(({ file }) => file !== FLEET)
  .map(({ file, job, condition, scheduled }): [string, string, string, boolean] => [
    file,
    job,
    condition,
    scheduled
  ])

const paidJobs = allJobs.filter(readsSecret)
const fleetJobs = paidJobs.filter(({ file }) => file === FLEET)
const environmentOf = ({ file, job }: Job): string =>
  `${file} ${job}` === RELAY.job ? RELAY.environment : ENVIRONMENT
const declaresEnvironment = (entry: Job): boolean =>
  entry.block.some((line) => line === `    environment: ${environmentOf(entry)}`)

describe('spend guard on jobs that read a stored secret', () => {
  it('finds every such job', () => {
    expect(secretJobs.map(([file, job]) => `${file} ${job}`).sort()).toEqual([
      'claude.yml claude',
      'dispatch.yml cycle',
      'health.yml check',
      'jev-lens.yml hunks',
      'jev-lens.yml triage',
      'merge-on-label.yml request',
      'pr-review.yml light',
      'pr-review.yml light-post',
      'pr-review.yml review',
      'release.yml publish'
    ])
  })

  // A disjunction at the top of the condition would let the guard be bypassed, so the
  // guard must be the whole condition, a top-level conjunct, or the scheduled-first-attempt
  // alternative's partner.
  it.each(secretJobs)('%s job %s checks who started the attempt', (_file, _job, condition) => {
    const expr = expression(condition)
    const guarded =
      splitTop(expr, '||').length === 1 &&
      splitTop(expr, '&&').some((c) => c === GUARD || c === GUARD_OR_MACHINE)
    expect(guarded || admitsScheduleOrGuard(expr)).toBe(true)
  })

  it.each(secretJobs.filter(([, , , scheduled]) => scheduled))(
    '%s job %s admits a scheduled run only on its first attempt',
    (_file, _job, condition) => {
      expect(admitsScheduleOrGuard(expression(condition))).toBe(true)
    }
  )

  it.each([
    [`${SCHEDULED} || ${GUARD}`, true],
    [`(${SCHEDULED} || ${GUARD}) && needs.a.outputs.run == 'true'`, true],
    [`always() && (${SCHEDULED} || (${GUARD} && github.run_attempt == '1'))`, true],
    [`(${SCHEDULED} || ${GUARD}) || needs.a.outputs.run == 'true'`, false],
    [`${SCHEDULED} || ${GUARD} || needs.a.outputs.run == 'true'`, false],
    [`(${SCHEDULED} || needs.a.outputs.run == 'true') && ${GUARD.replace('==', '!=')}`, false],
    [`(github.event_name == 'schedule' || ${GUARD}) && github.run_attempt == '1'`, false],
    [`(${SCHEDULED}) || (${GUARD})`, false],
    [`${SCHEDULED} || (${GUARD} && github.run_attempt == '1') == false`, false]
  ])('reads %s as admitting only a scheduled first attempt or the guard: %s', (expr, admitted) => {
    expect(admitsScheduleOrGuard(expr)).toBe(admitted)
  })
})

describe('spend guard on the review fleet (ADR-0057)', () => {
  it('finds every secret-reading fleet job', () => {
    expect(fleetJobs.map(({ job }) => job).sort()).toEqual([
      'gate',
      'legs',
      'plan',
      'record',
      'relay',
      'sweep'
    ])
  })

  it.each(fleetJobs.map((job): [string, Job] => [job.job, job]))(
    'job %s checks who started the attempt, or admits only a first scheduled attempt',
    (_job, { condition }) => {
      const conjuncts = splitTop(expression(condition), '&&')
      const scheduled = FLEET_SCHEDULED.every((c) => conjuncts.includes(c))
      expect(conjuncts.includes(FLEET_GUARD) || scheduled).toBe(true)
    }
  )
})

describe(`the ${ENVIRONMENT} environment`, () => {
  it('holds every stored secret a workflow reads', () => {
    const read = new Set(
      paidJobs
        .filter((entry) => `${entry.file} ${entry.job}` !== RELAY.job)
        .flatMap(({ block }) =>
          block.flatMap((line) => [...line.matchAll(/\bsecrets\.([A-Z_]+)/g)].map((m) => m[1]))
        )
    )
    expect([...read].sort()).toEqual(PAID_SECRETS)
  })

  it('keeps the relay token to the relay job, in its own environment', () => {
    const holders = paidJobs.filter(({ block }) =>
      block.some((line) => line.includes(`secrets.${RELAY.secret}`))
    )
    expect(holders.map(({ file, job }) => `${file} ${job}`)).toEqual([RELAY.job])
    const relay = holders[0]
    const others = [...relay.block.join('\n').matchAll(/\bsecrets\.([A-Z_]+)/g)].map((m) => m[1])
    expect(new Set(others)).toEqual(new Set([RELAY.secret]))
  })

  it.each(paidJobs.map((job): [string, string, Job] => [job.file, job.job, job]))(
    '%s job %s names the environment unless it runs on pull request refs',
    (file, job, entry) => {
      expect(declaresEnvironment(entry)).toBe(!NO_ENVIRONMENT.includes(`${file} ${job}`))
    }
  )

  // A job that names the environment and starts on a pull request's merge ref would fail at
  // the deployment check, so it must require some other event.
  it.each(
    paidJobs
      .filter(declaresEnvironment)
      .map((job): [string, string, Job] => [job.file, job.job, job])
  )('%s job %s never starts on a pull request ref', (file, _job, { condition }) => {
    const content = readFileSync(join(WORKFLOWS, file), 'utf8')
    const prEvents = triggers(content).filter((name) => PR_REF_EVENTS.includes(name))
    if (prEvents.length === 0) return
    const [first] = splitTop(expression(condition), '&&')
    const required = first.match(/^github\.event_name == '([a-z_]+)'$/)?.[1]
    expect(required).toBeDefined()
    expect(PR_REF_EVENTS).not.toContain(required)
  })
})
