import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { spawnSync } from 'child_process'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join, resolve } from 'path'

const ROOT = resolve(__dirname, '..')
const SCRIPT = join(ROOT, '.github', 'scripts', 'handover-branches', 'run.sh')
const WORKFLOW = join(ROOT, '.github', 'workflows', 'handover-branches.yml')
const DAY = 86_400_000

let dir: string
let origin: string
let clone: string

const ago = (days: number) => new Date(Date.now() - days * DAY).toISOString()

function git(cwd: string, args: string[], date = ago(0)) {
  const result = spawnSync('git', args, {
    cwd,
    encoding: 'utf8',
    env: {
      ...process.env,
      GIT_CONFIG_GLOBAL: '/dev/null',
      GIT_CONFIG_NOSYSTEM: '1',
      GIT_AUTHOR_NAME: 't',
      GIT_AUTHOR_EMAIL: 't@example.com',
      GIT_COMMITTER_NAME: 't',
      GIT_COMMITTER_EMAIL: 't@example.com',
      GIT_AUTHOR_DATE: date,
      GIT_COMMITTER_DATE: date
    }
  })
  if (result.status !== 0) throw new Error(`git ${args.join(' ')}: ${result.stderr}`)
  return result.stdout.trim()
}

/** Writes a commit straight to a branch of the remote, with `parent` or with no history. */
function pushBranch(name: string, days: number, parent?: string) {
  const tree = git(origin, ['write-tree'])
  const parents = parent ? ['-p', parent] : []
  const sha = git(origin, ['commit-tree', tree, ...parents, '-m', name], ago(days))
  git(origin, ['update-ref', `refs/heads/${name}`, sha])
  return sha
}

const branches = () =>
  git(origin, ['for-each-ref', '--format=%(refname:lstrip=2)', 'refs/heads']).split('\n')

/** Puts a `git` first on PATH that runs `before` and then the real git. */
function wrapGit(before: string) {
  const real = spawnSync('bash', ['-c', 'command -v git'], { encoding: 'utf8' }).stdout.trim()
  const bin = join(dir, 'bin')
  mkdirSync(bin)
  writeFileSync(join(bin, 'git'), `#!/usr/bin/env bash\n${before}\nexec '${real}' "$@"\n`, {
    mode: 0o755
  })
  return { bin }
}

function run({
  dryRun = 'false',
  cwd = clone,
  bin
}: { dryRun?: string | null; cwd?: string; bin?: string } = {}) {
  const env: NodeJS.ProcessEnv = { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null' }
  if (bin) env.PATH = `${bin}:${process.env.PATH}`
  delete env.DRY_RUN
  if (dryRun !== null) env.DRY_RUN = dryRun
  return spawnSync('bash', [SCRIPT], { cwd, encoding: 'utf8', env })
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'handover-branches-'))
  origin = join(dir, 'origin.git')
  clone = join(dir, 'clone')
  git(dir, ['init', '--quiet', '--bare', '--initial-branch=main', origin])
  pushBranch('main', 30)
  git(dir, ['clone', '--quiet', origin, clone])
})

afterEach(() => {
  rmSync(dir, { recursive: true, force: true })
})

describe('handover-branches run.sh', () => {
  it('deletes report and screenshot branches with no commit for over 7 days', () => {
    pushBranch('reports/n4', 8)
    pushBranch('shots/n4', 8)
    const { status, stdout } = run()
    expect(status).toBe(0)
    expect(stdout).toContain('deleted 2, left 0, failed 0')
    expect(branches()).toEqual(['main'])
  })

  it('leaves a branch with a commit in the last 7 days', () => {
    pushBranch('reports/n4', 6)
    expect(run().status).toBe(0)
    expect(branches()).toEqual(['main', 'reports/n4'])
  })

  it('reads the age from the last commit, not the first', () => {
    pushBranch('shots/n4', 1, pushBranch('shots/n4', 20))
    expect(run().status).toBe(0)
    expect(branches()).toEqual(['main', 'shots/n4'])
  })

  it('leaves an old branch that was cut from main', () => {
    pushBranch('reports/with-code', 20, git(origin, ['rev-parse', 'main']))
    const { status, stdout } = run()
    expect(status).toBe(0)
    expect(stdout).toContain('left, shares history with main: reports/with-code')
    expect(branches()).toEqual(['main', 'reports/with-code'])
  })

  it('leaves an old branch without history under any other name', () => {
    pushBranch('coverage-badge', 20)
    pushBranch('reports-old/n4', 20)
    pushBranch('fix/reports/n4', 20)
    expect(run().status).toBe(0)
    expect(branches()).toEqual(['coverage-badge', 'fix/reports/n4', 'main', 'reports-old/n4'])
  })

  it('leaves an old branch named exactly like a prefix', () => {
    pushBranch('reports', 20)
    pushBranch('shots', 20)
    expect(run().status).toBe(0)
    expect(branches()).toEqual(['main', 'reports', 'shots'])
  })

  it.each(['reports/650-654', 'reports/2702-3', 'reports/2702-4'])(
    'keeps %s, which a pull request links to',
    (name) => {
      pushBranch(name, 60)
      expect(run().status).toBe(0)
      expect(branches()).toEqual(['main', name])
    }
  )

  it.each(['true', '', null])('deletes nothing when DRY_RUN is %j', (dryRun) => {
    pushBranch('reports/n4', 8)
    const { status, stdout } = run({ dryRun })
    expect(status).toBe(0)
    expect(stdout).toContain('delete reports/n4')
    expect(stdout).toContain('(dry run: nothing deleted)')
    expect(branches()).toEqual(['main', 'reports/n4'])
  })

  it('fails when the remote refuses a deletion, after trying the others', () => {
    pushBranch('reports/a', 8)
    pushBranch('reports/b', 8)
    const hook = '#!/bin/sh\nread old new ref\n[ "$ref" != refs/heads/reports/a ]\n'
    writeFileSync(join(origin, 'hooks', 'pre-receive'), hook, { mode: 0o755 })
    const { status, stdout } = run()
    expect(status).toBe(1)
    expect(stdout).toContain('deleted 1, left 0, failed 1')
    expect(branches()).toEqual(['main', 'reports/a'])
  })

  it('leaves a branch and fails when its history cannot be compared', () => {
    pushBranch('reports/n4', 8)
    const { bin } = wrapGit('if [ "$1" = merge-base ]; then exit 128; fi')
    const { status, stdout, stderr } = run({ bin })
    expect(status).toBe(1)
    expect(stderr).toContain('could not compare reports/n4 with main')
    expect(stdout).toContain('deleted 0, left 0, failed 1')
    expect(branches()).toEqual(['main', 'reports/n4'])
  })

  it('leaves a branch and fails when someone pushed to it after the fetch', () => {
    const old = pushBranch('reports/n4', 8)
    const newer = pushBranch('newer', 0, old)
    const { bin } = wrapGit(
      `if [ "$1" = push ]; then (PATH="\${PATH#*:}"; ` +
        `git --git-dir='${origin}' update-ref refs/heads/reports/n4 ${newer}); fi`
    )
    const { status, stdout } = run({ bin })
    expect(status).toBe(1)
    expect(stdout).toContain('deleted 0, left 0, failed 1')
    expect(git(origin, ['rev-parse', 'reports/n4'])).toBe(newer)
  })

  it('refuses a shallow clone, where every branch looks unrelated to main', () => {
    const main = pushBranch('main', 25, git(origin, ['rev-parse', 'main']))
    pushBranch('reports/with-code', 20, main)
    const shallow = join(dir, 'shallow')
    git(dir, ['clone', '--quiet', '--depth=1', '--no-single-branch', `file://${origin}`, shallow])
    const { status, stderr } = run({ cwd: shallow })
    expect(status).toBe(1)
    expect(stderr).toContain('shallow clone')
    expect(branches()).toEqual(['main', 'reports/with-code'])
  })

  it('fails when origin has no main branch', () => {
    pushBranch('reports/n4', 8)
    git(origin, ['update-ref', '-d', 'refs/heads/main'])
    const { status, stderr } = run()
    expect(status).toBe(1)
    expect(stderr).toContain('origin has no main branch')
    expect(branches()).toEqual(['reports/n4'])
  })
})

describe('handover-branches.yml', () => {
  const workflow = readFileSync(WORKFLOW, 'utf8')

  it('fetches full history, which the script needs', () => {
    expect(workflow).toContain('fetch-depth: 0')
  })

  it('deletes on the schedule, and by hand only from main with dry_run unticked', () => {
    const expression = workflow.match(/DRY_RUN: \$\{\{ (.+) \}\}/)?.[1]
    expect(expression).toBe(
      "(github.event_name == 'workflow_dispatch' && inputs.dry_run) || github.ref != 'refs/heads/main'"
    )
    expect(workflow).toMatch(/dry_run:\n(?: {8}.*\n)*? {8}default: true\n/)
  })

  it('starts only on the schedule or by hand, and reads no stored credential', () => {
    const triggers = workflow.slice(workflow.indexOf('\non:'), workflow.indexOf('\npermissions:'))
    expect(triggers.match(/^ {2}\w+:/gm)).toEqual(['  schedule:', '  workflow_dispatch:'])
    expect(workflow).not.toContain('secrets.')
  })
})
