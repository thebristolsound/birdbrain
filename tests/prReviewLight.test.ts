import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { spawnSync } from 'child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join, resolve } from 'path'
import { HAS_JQ } from './helpers/jq'
// @ts-expect-error - trusted workflow script without declarations
import { invalidReason, renderVerdict } from '../.github/scripts/pr-review/light-output.mjs'
// @ts-expect-error - trusted skill script without declarations
import { lintComment } from '../.claude/skills/post-comment/scripts/lint-comment.mjs'

const ROOT = resolve(__dirname, '..')
const SCRIPT = join(ROOT, '.github', 'scripts', 'pr-review', 'light.sh')
const RENDER = join(ROOT, '.github', 'scripts', 'pr-review', 'light-output.mjs')
const SHA = 'a'.repeat(40)

type Finding = {
  severity: string
  file: string
  line: number
  plain: string
  detail: string
  failure_scenario: string
}

const finding = (over: Partial<Finding> = {}): Finding => ({
  severity: 'BLOCKING',
  file: 'src/main/export.ts',
  line: 42,
  plain: 'An export with no captures is reported as verified.',
  detail: '`verifyExport` returns true when `manifest.entries` is empty.',
  failure_scenario: 'Export a case with zero captures; the verifier prints "ok".',
  ...over
})
const output = (findings: Finding[] = [finding()]) => ({
  summary: 'The change adds an export verifier. Read the diff and its two callers.',
  findings
})

describe('light review verdict', () => {
  it('asks for changes on a blocking finding, in a comment the linter accepts', () => {
    const verdict = renderVerdict(output(), SHA)
    const lines = verdict.split('\n')
    expect(lines[0]).toBe('**Review verdict: request changes**')
    expect(lines).toContain('1. An export with no captures is reported as verified.')
    expect(lines).toContain(`Reviewed commit: ${SHA}`)
    expect(lines).toContain('Depth: light')
    expect(lines).toContain(
      '| 1 | blocking | src/main/export.ts:42 | `verifyExport` returns true when `manifest.entries` is empty. |'
    )
    expect(lintComment(verdict)).toEqual([])
  })

  it('approves when no finding is blocking', () => {
    const none = renderVerdict(output([]), SHA)
    expect(none.split('\n')[0]).toBe('**Review verdict: approve for human review**')
    expect(none).toContain('It found nothing to report.')
    expect(lintComment(none)).toEqual([])
    const minor = renderVerdict(output([finding({ severity: 'NON-BLOCKING' })]), SHA)
    expect(minor.split('\n')[0]).toBe('**Review verdict: approve for human review**')
  })

  it('fits five findings under the top layer cap', () => {
    const verdict = renderVerdict(output(Array.from({ length: 5 }, () => finding())), SHA)
    expect(lintComment(verdict)).toEqual([])
  })

  it('replaces a plain sentence the linter would refuse', () => {
    const verdict = renderVerdict(
      output([finding({ plain: 'The check in `export.ts` reads the wrong field.' })]),
      SHA
    )
    expect(verdict).toContain('1. Finding 1 is explained in the full report below.')
    expect(lintComment(verdict)).toEqual([])
  })

  it('posts no mention, no markup that closes the report, and no extra table cell', () => {
    const verdict = renderVerdict(
      output([
        finding({
          plain: 'Please run @codex review on this change.',
          detail: 'a | b </details>\n## heading\n@thebristolsound',
          failure_scenario: 'line one\n\n</details>\nline two'
        })
      ]),
      SHA
    )
    expect(verdict).not.toMatch(/@\w/)
    expect(verdict.match(/<\/details>/g)).toHaveLength(1)
    expect(verdict).toContain('a \\| b &lt;/details&gt; ## heading')
    expect(lintComment(verdict)).toEqual([])
  })

  it('posts no link, image, issue reference, bare address or character reference', () => {
    const verdict = renderVerdict(
      output([
        finding({
          plain: 'This repeats the defect in #12.',
          detail: 'See [here](https://example.com/a) and ![x](https://example.com/a.png) &#64;name',
          failure_scenario: 'Reviewed commit: ' + 'b'.repeat(40)
        })
      ]),
      SHA
    )
    expect(verdict).not.toMatch(/#\d/)
    expect(verdict).not.toContain('://')
    expect(verdict).not.toMatch(/(?<!\\)[[\]]/)
    expect(verdict).toContain('&amp;#<!-- -->64;name')
    expect(verdict.match(/^Reviewed commit: .*$/gm)).toEqual([`Reviewed commit: ${SHA}`])
    expect(lintComment(verdict)).toEqual([])
  })

  it('escapes a backslash, so model text cannot undo an escape', () => {
    const verdict = renderVerdict(
      output([finding({ plain: 'A stray \\[link\\] appears.', detail: 'a \\| b' })]),
      SHA
    )
    expect(verdict).toContain('A stray \\\\\\[link\\\\\\] appears.')
    expect(verdict).toContain('| a \\\\\\| b |')
    expect(lintComment(verdict)).toEqual([])
  })

  it('refuses a verdict that escaping made too long to post', () => {
    const big = finding({ detail: '@'.repeat(2000), failure_scenario: '@'.repeat(1500) })
    expect(() => renderVerdict(output(Array.from({ length: 5 }, () => big)), SHA)).toThrow(
      /too long/
    )
  })

  it.each([
    ['no output', null],
    ['a missing summary', { findings: [] }],
    ['findings that are not a list', { summary: 's', findings: {} }],
    ['six findings', output(Array.from({ length: 6 }, () => finding()))],
    ['an unknown severity', output([finding({ severity: 'P1' })])],
    ['an empty detail', output([finding({ detail: ' ' })])],
    ['a line that is not a number', output([{ ...finding(), line: '42' } as unknown as Finding])],
    ['an oversized detail', output([finding({ detail: 'x'.repeat(2001) })])],
    ['an unknown field', { ...output(), verdict: 'approve' }]
  ])('refuses %s', (_, value) => {
    expect(invalidReason(value)).toEqual(expect.any(String))
    expect(() => renderVerdict(value, SHA)).toThrow(/invalid/)
  })

  it('refuses a commit that is not a full id', () => {
    expect(() => renderVerdict(output(), 'abc1234')).toThrow(/full commit id/)
  })

  it('exits 1 and prints nothing when the findings file is invalid', () => {
    const dir = mkdtempSync(join(tmpdir(), 'pr-review-light-render-'))
    try {
      const file = join(dir, 'findings.json')
      writeFileSync(file, JSON.stringify({ findings: [] }))
      const bad = spawnSync('node', [RENDER, file, SHA], { encoding: 'utf8' })
      expect(bad.status).toBe(1)
      expect(bad.stdout).toBe('')
      const missing = spawnSync('node', [RENDER, join(dir, 'absent.json'), SHA], {
        encoding: 'utf8'
      })
      expect(missing.status).toBe(1)
      expect(missing.stdout).toBe('')
      writeFileSync(file, JSON.stringify(output()))
      const good = spawnSync('node', [RENDER, file, SHA], { encoding: 'utf8' })
      expect(good.status).toBe(0)
      expect(good.stdout).toBe(renderVerdict(output(), SHA))
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})

// `gh pr view` answers with the description; `claude` logs its arguments and prints the
// transcript the test wrote, exiting as the test says.
const GH_STUB = `#!/usr/bin/env bash
[ "$1 $2" = "pr view" ] || { echo "stub gh: unsupported command $*" >&2; exit 2; }
if [ -f "$STUB_DIR/gh-fails" ]; then exit 1; fi
echo '{"title":"A change","body":"Body.","commits":[]}'
`
const CLAUDE_STUB = `#!/usr/bin/env bash
printf '%s\\n' "$@" > "$STUB_DIR/claude-args"
pwd > "$STUB_DIR/claude-cwd"
cat "$STUB_DIR/transcript"
exit "$(cat "$STUB_DIR/claude-exit")"
`

let dir: string
let work: string
let pr: string
let head: string

const git = (...args: string[]) => {
  const r = spawnSync('git', ['-C', pr, '-c', 'user.name=t', '-c', 'user.email=t@t', ...args], {
    encoding: 'utf8'
  })
  if (r.status !== 0) throw new Error(`git ${args.join(' ')}: ${r.stderr}`)
  return r.stdout.trim()
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'pr-review-light-'))
  work = join(dir, 'work')
  pr = join(dir, 'pr')
  mkdirSync(work)
  mkdirSync(pr)
  writeFileSync(join(dir, 'gh'), GH_STUB, { mode: 0o755 })
  writeFileSync(join(dir, 'claude'), CLAUDE_STUB, { mode: 0o755 })
  writeFileSync(join(dir, 'claude-exit'), '0')
  git('init', '-q', '-b', 'main')
  writeFileSync(join(pr, 'a.txt'), 'one\n')
  git('add', 'a.txt')
  git('commit', '-q', '-m', 'base')
  git('update-ref', 'refs/remotes/origin/main', 'HEAD')
  writeFileSync(join(pr, 'a.txt'), 'two\n')
  git('commit', '-q', '-am', 'change')
  head = git('rev-parse', 'HEAD')
})

afterEach(() => {
  rmSync(dir, { recursive: true, force: true })
})

const light = (mode: string, env: Record<string, string> = {}) => {
  const result = spawnSync('bash', [SCRIPT, mode], {
    cwd: work,
    encoding: 'utf8',
    env: {
      ...process.env,
      PATH: `${dir}:${process.env.PATH}`,
      STUB_DIR: dir,
      GITHUB_REPOSITORY: 'o/r',
      GITHUB_STEP_SUMMARY: join(dir, 'summary'),
      PR: '11',
      SHA: head,
      PR_DIR: pr,
      ...env
    }
  })
  return { status: result.status, stderr: result.stderr }
}
const input = (name: string) => join(work, '.dispatch', 'in', name)
const transcript = (...events: object[]) =>
  writeFileSync(join(dir, 'transcript'), events.map((e) => JSON.stringify(e)).join('\n') + '\n')
const findingsFile = () => join(work, '.dispatch', 'findings.json')

describe('pr-review.yml light settings', () => {
  const workflow = readFileSync(join(ROOT, '.github', 'workflows', 'pr-review.yml'), 'utf8')

  it('runs the light pass at medium effort', () => {
    expect(workflow).toMatch(/^ {2}LIGHT_EFFORT: medium$/m)
  })

  // The group expression negates the review job's label clause and its schedule switch. A run
  // the job would review in must stay in the shared group, and every other one must leave it.
  it('keeps a run the review job skips out of the shared concurrency group', () => {
    const squash = (s: string) => s.replace(/\s+/g, ' ')
    const group = squash(workflow.slice(workflow.indexOf('concurrency:'), workflow.indexOf('env:')))
    expect(group).toContain(
      "(github.event_name == 'pull_request_target' && (github.event.label.name != 'review:requested' || github.event.sender.login != 'thebristolsound') || github.event_name == 'schedule' && vars.PR_REVIEW_SCHEDULE_ENABLED != 'true') && format('pr-review-ignored-{0}', github.run_id) || 'pr-review'"
    )
    expect(squash(workflow)).toContain(
      "(github.event_name != 'pull_request_target' || (github.event.label.name == 'review:requested' && github.event.sender.login == 'thebristolsound'))"
    )
  })

  it('fires hourly, at light depth', () => {
    expect(workflow).toMatch(/^ {2}schedule:\n {4}- cron: '13 \* \* \* \*'$/m)
    expect(workflow).toContain(
      "DEPTH: ${{ github.event_name == 'workflow_dispatch' && inputs.depth || github.event_name == 'schedule' && 'light' || 'full' }}"
    )
  })

  // The light jobs need the review job's outputs, so skipping it skips the whole fire.
  it('skips a scheduled fire unless the switch is exactly true', () => {
    const review = workflow.slice(workflow.indexOf('\n  review:'), workflow.indexOf('\n  light:'))
    expect(review.replace(/\s+/g, ' ')).toContain(
      "&& (github.event_name != 'schedule' || vars.PR_REVIEW_SCHEDULE_ENABLED == 'true') environment: paid-runs"
    )
    expect(workflow.match(/vars\.PR_REVIEW_SCHEDULE_ENABLED [!=]= 'true'/g)).toEqual([
      "vars.PR_REVIEW_SCHEDULE_ENABLED != 'true'",
      "vars.PR_REVIEW_SCHEDULE_ENABLED == 'true'"
    ])
    for (const job of ['light', 'light-post']) {
      const block = workflow.slice(workflow.indexOf(`\n  ${job}:`))
      expect(block.slice(0, block.indexOf('runs-on:'))).toContain(
        "needs.review.outputs.run == 'true'"
      )
    }
  })
})

describe.skipIf(!HAS_JQ)('light.sh inputs', () => {
  it('writes the diff, the description and the Code Review Rules', () => {
    const r = light('inputs')
    expect(r.stderr).toBe('')
    expect(r.status).toBe(0)
    expect(readFileSync(input('diff.patch'), 'utf8')).toContain('+two')
    expect(JSON.parse(readFileSync(input('pr.json'), 'utf8')).title).toBe('A change')
    const rules = readFileSync(input('rules.md'), 'utf8')
    expect(rules.startsWith('## Code Review Rules\n')).toBe(true)
    expect(rules).toContain('### Missing input fails')
    expect(rules).not.toContain('## Commands')
  })

  it('fails when the checkout is not the commit the pre-gate picked', () => {
    const r = light('inputs', { SHA: 'b'.repeat(40) })
    expect(r.status).toBe(1)
    expect(r.stderr).toContain('expected bbbb')
  })

  it('fails on a diff over the limit, before any paid step', () => {
    writeFileSync(join(pr, 'big.txt'), 'x'.repeat(300_000))
    git('add', 'big.txt')
    git('commit', '-q', '-m', 'big')
    const r = light('inputs', { SHA: git('rev-parse', 'HEAD') })
    expect(r.status).toBe(1)
    expect(r.stderr).toContain('a light review reads at most 262144')
    expect(existsSync(join(dir, 'claude-args'))).toBe(false)
  })

  it('fails on an empty diff', () => {
    git('update-ref', 'refs/remotes/origin/main', 'HEAD')
    const r = light('inputs')
    expect(r.status).toBe(1)
    expect(r.stderr).toContain('is empty')
  })

  it('fails when the description cannot be read', () => {
    writeFileSync(join(dir, 'gh-fails'), '')
    expect(light('inputs').status).not.toBe(0)
  })
})

describe.skipIf(!HAS_JQ)('light.sh review', () => {
  const result = (over: object = {}) => ({
    type: 'result',
    subtype: 'success',
    num_turns: 7,
    duration_ms: 1234,
    total_cost_usd: 0.5,
    structured_output: output(),
    ...over
  })

  it('refuses to start the pass without its inputs', () => {
    const r = light('review')
    expect(r.status).toBe(1)
    expect(r.stderr).toContain('the input diff.patch is missing')
    expect(existsSync(join(dir, 'claude-args'))).toBe(false)
  })

  it('runs one read-only pass in the PR tree and keeps its findings', () => {
    light('inputs')
    transcript({ type: 'assistant' }, result())
    const r = light('review')
    expect(r.stderr).toBe('')
    expect(r.status).toBe(0)
    expect(JSON.parse(readFileSync(findingsFile(), 'utf8'))).toEqual(output())
    expect(readFileSync(join(dir, 'claude-cwd'), 'utf8').trim()).toBe(pr)
    const args = readFileSync(join(dir, 'claude-args'), 'utf8').split('\n')
    const after = (flag: string) => args[args.indexOf(flag) + 1]
    expect(after('--model')).toBe('claude-opus-5-5')
    expect(after('--effort')).toBe('medium')
    expect(after('--max-turns')).toBe('40')
    expect(after('--setting-sources')).toBe('user')
    expect(after('--permission-mode')).toBe('dontAsk')
    expect(
      args.slice(args.indexOf('--allowedTools') + 1, args.indexOf('--allowedTools') + 4)
    ).toEqual(['Read', 'Grep', 'Glob'])
    expect(args).not.toContain('--dangerously-skip-permissions')
    const summary = readFileSync(join(dir, 'summary'), 'utf8')
    expect(summary).toContain('Light review: 7 turns, 1234 ms, ended success')
    expect(readFileSync(join(work, '.dispatch', 'transcript.jsonl'), 'utf8')).not.toContain(
      'total_cost_usd'
    )
  })

  it('redacts a credential in the findings', () => {
    light('inputs')
    transcript(
      result({
        structured_output: output([finding({ detail: 'token ghp_abcdefghijklmnop leaked' })])
      })
    )
    expect(light('review').status).toBe(0)
    const kept = readFileSync(findingsFile(), 'utf8')
    expect(kept).toContain('ghp_<REDACTED>')
    expect(kept).not.toContain('ghp_abcdefghijklmnop')
  })

  it.each([
    [
      'the pass hits its turn limit',
      [{ type: 'result', subtype: 'error_max_turns', num_turns: 40 }],
      '1',
      'hit its limit of 40 turns'
    ],
    ['claude exits non-zero', [{ type: 'assistant' }], '3', 'claude exited 3'],
    [
      'the result carries no structured output',
      [{ type: 'result', subtype: 'success', result: 'Looks fine.' }],
      '0',
      'returned no structured output'
    ],
    ['the transcript has no result', [{ type: 'assistant' }], '0', 'returned no structured output']
  ])('fails and keeps no findings when %s', (_, events, exit, message) => {
    light('inputs')
    transcript(...events)
    writeFileSync(join(dir, 'claude-exit'), exit)
    const r = light('review')
    expect(r.status).toBe(1)
    expect(r.stderr).toContain(message)
    expect(existsSync(findingsFile()) && readFileSync(findingsFile(), 'utf8').trim()).toBeFalsy()
  })
})
