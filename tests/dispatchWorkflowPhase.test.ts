import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { spawn, spawnSync } from 'child_process'
import {
  chmodSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  readlinkSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync
} from 'fs'
import { tmpdir } from 'os'
import { join, resolve } from 'path'
import { HAS_JQ } from './helpers/jq'
import { type GhStub, makeGhStub } from './helpers/ghStub'

// phase.sh is copied into a throwaway repository beside stand-ins for the step scripts it
// calls, so each test reads what one phase passed on and left behind, and nothing here
// depends on what the real pre-gate or cycle does. The stand-in for sandbox.sh runs its command
// in the run's clone with nothing taken away; dispatchWorkflowSandbox.test.ts has the real one.
const SOURCE = resolve(__dirname, '..')
const PHASE = 'scripts/dispatch-workflow/phase.sh'
const SANDBOX = 'scripts/dispatch-workflow/sandbox.sh'
const LIB = '.github/scripts/dispatch/lib.sh'
const PIPELINE = 'birdbrain-agent'
const MAINTAINER = readFileSync(join(SOURCE, LIB), 'utf8').match(/^MAINTAINER='(.+)'$/m)?.[1]
// Assembled at runtime, like the values in dispatchRedact.test.ts.
const TOKEN = `ghp_${'Ab3'.repeat(12)}`
const CLAUDE_TOKEN = `sk-ant-${'Cd4'.repeat(8)}`
const RUN = 'run-1'

// What each stand-in does besides recording its call, environment and process id. The cycle
// stand-in holds while plan/run.hold exists and plan/run.release does not, so a test decides
// when it ends. With plan/run.deaf it waits on a child that ignores SIGTERM, as run.sh waits
// on the CLI, and with plan/run.leave it ends and leaves a child behind in its session, or
// with plan/run.apart in a session of that child's own. With plan/run.bare the child it leaves
// stays in the session, in a process group of its own (`timeout` makes one), and is started
// without the cycle's environment, so only the session read can find it.
const STEP_BODIES: Record<string, string> = {
  '.github/scripts/dispatch/pregate.sh': `if [ -f "$plan/targets" ]; then echo "::notice title=Dispatch target::$(cat "$plan/targets")"; fi
if [ -f "$plan/gate.out" ]; then cat "$plan/gate.out" >> "$GITHUB_OUTPUT"; fi`,
  '.github/scripts/dispatch/run.sh': `mkdir -p .dispatch
echo report > .dispatch/report.md
if [ -f "$plan/run.summary" ]; then echo "the cycle's summary line" >> "$GITHUB_STEP_SUMMARY"; fi
if [ -f "$plan/run.deaf" ]; then bash -c 'trap "" TERM; echo $$ > "$1/pid-deaf"; while :; do sleep 0.2; done' _ "$plan"; fi
if [ -f "$plan/run.leave" ]; then (while :; do sleep 0.2; done) > /dev/null 2>&1 & echo $! > "$plan/pid-left"; fi
if [ -f "$plan/run.apart" ]; then setsid bash -c 'echo $$ > "$1/pid-apart"; while :; do sleep 0.2; done' _ "$plan" > /dev/null 2>&1 & fi
if [ -f "$plan/run.bare" ]; then env -u DISPATCH_RUN_DIR timeout 600 bash -c 'echo $$ > "$1/pid-bare"; while :; do sleep 0.2; done' _ "$plan" > /dev/null 2>&1 & fi
if [ -f "$plan/run.hold" ]; then while [ ! -f "$plan/run.release" ]; do sleep 0.1; done; fi`,
  '.github/scripts/dispatch/cleanup.sh':
    'echo "Cleanup: done (job status $JOB_STATUS)" >> "$GITHUB_STEP_SUMMARY"',
  '.github/scripts/dispatch/postcheck.sh': '',
  '.github/scripts/dispatch/friction.sh': '',
  '.github/scripts/dispatch/scrub.sh':
    'if [ -d .dispatch ]; then echo scrubbed > .dispatch/scrubbed; fi',
  '.github/scripts/health/claude-token.sh': 'echo "::notice::a notice line"\necho "probe ok"',
  'scripts/setup-worktree.sh': ''
}
// The identity phase refuses a checkout whose step scripts do not name these.
const MARKERS: Record<string, string> = {
  '.github/scripts/dispatch/pregate.sh': 'DISPATCH_LOCAL_LEDGER',
  '.github/scripts/dispatch/run.sh': 'DISPATCH_HOST'
}

let root: string
let repo: string
let home: string
let state: string
let plan: string
let claudeBin: string
let gh: GhStub | undefined

const writeStep = (rel: string, { marker = true }: { marker?: boolean } = {}) => {
  const file = join(repo, rel)
  mkdirSync(join(file, '..'), { recursive: true })
  writeFileSync(
    file,
    `#!/usr/bin/env bash
${marker && MARKERS[rel] ? `# Reads ${MARKERS[rel]}.` : '# A stand-in.'}
name="$(basename "$0" .sh)"
plan='${plan}'
env > "$plan/env-$name"
echo $$ > "$plan/pid-$name"
echo "$name $*" >> "$plan/calls"
${STEP_BODIES[rel]}
if [ -f "$plan/$name.exit" ]; then exit "$(cat "$plan/$name.exit")"; fi
`
  )
}

const identityFile = (lines: Record<string, string>) =>
  writeFileSync(
    join(home, '.config', 'birdbrain-agent', 'env'),
    Object.entries(lines)
      .map(([key, value]) => `${key}=${value}\n`)
      .join('')
  )

const stubGh = (login: string | null = PIPELINE) => {
  gh?.cleanup()
  gh = makeGhStub({ user: login === null ? null : { login, id: 42 } })
  // mise would put its own gh ahead of the stub and resolve tools against the fake HOME.
  writeFileSync(join(gh.dir, 'mise'), '#!/usr/bin/env bash\nexit 0\n')
  chmodSync(join(gh.dir, 'mise'), 0o755)
}

const env = (extra: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv => {
  const inherited = { ...process.env }
  // A runner's own step files and a developer's own settings must not leak into the phase.
  for (const key of [
    'GITHUB_OUTPUT',
    'GITHUB_STEP_SUMMARY',
    'CLAUDE_CODE_OAUTH_TOKEN',
    'CLAUDE_TOKEN_SOURCE',
    'GIT_CONFIG_GLOBAL',
    'GIT_CONFIG_SYSTEM',
    'GIT_CONFIG_NOSYSTEM',
    'GIT_CONFIG_COUNT',
    'GIT_CONFIG_PARAMETERS',
    'DISPATCH_CLAUDE_TOKEN_FILE',
    'DISPATCH_CLONE_URL',
    'GH_TOKEN',
    'XDG_STATE_HOME',
    'BIRDBRAIN_AGENT_ENV_FILE',
    'RUN_ID',
    'MODE',
    'TARGET_ISSUE',
    'JOB_STATUS',
    'DISPATCH_TIMEOUT_MINUTES',
    'DISPATCH_KEEP_DAYS',
    'DISPATCH_STOP_SECONDS',
    'DISPATCH_MODEL',
    'DISPATCH_EFFORT'
  ]) {
    delete inherited[key]
  }
  return {
    ...inherited,
    PATH: gh!.path,
    HOME: home,
    DISPATCH_STATE_DIR: state,
    CLAUDE_BIN: claudeBin,
    CLAUDE_CONFIG_DIR: join(home, '.claude'),
    DISPATCH_CLONE_URL: repo,
    ...extra
  }
}

// From outside the repository, to show the script finds its own checkout.
const phase = (name: string, run = RUN, extra: NodeJS.ProcessEnv = {}) =>
  spawnSync('bash', [join(repo, PHASE), name], {
    cwd: root,
    encoding: 'utf8',
    env: env({ RUN_ID: run, ...extra })
  })
const pass = (names: string[], run = RUN, extra: NodeJS.ProcessEnv = {}) => {
  for (const name of names) {
    const result = phase(name, run, extra)
    expect(result.status, `${name}: ${result.stderr}`).toBe(0)
  }
}

const runDir = (run = RUN) => join(state, 'runs', run)
const workDir = (run = RUN) => join(runDir(run), 'box', 'work')
const left = (name: string, run = RUN) => readFileSync(join(runDir(run), name), 'utf8')
const calls = () =>
  existsSync(join(plan, 'calls'))
    ? readFileSync(join(plan, 'calls'), 'utf8').split('\n').filter(Boolean)
    : []
const stepEnv = (name: string): Record<string, string> =>
  Object.fromEntries(
    readFileSync(join(plan, `env-${name}`), 'utf8')
      .split('\n')
      .filter((line) => line.includes('='))
      .map((line) => [line.slice(0, line.indexOf('=')), line.slice(line.indexOf('=') + 1)])
  )
const gate = (decision: string) => writeFileSync(join(plan, 'gate.out'), decision)
const hold = () => writeFileSync(join(plan, 'run.hold'), '')
const cyclePid = (run = RUN) => Number(left('cycle.pid', run).split(' ')[0])
const standInPid = () => Number(readFileSync(join(plan, 'pid-run'), 'utf8'))
const planPid = (name: string) => Number(readFileSync(join(plan, name), 'utf8'))
const running = (pid: number) => {
  try {
    return readFileSync(`/proc/${pid}/stat`, 'utf8').split(') ').at(-1)![0] !== 'Z'
  } catch {
    return false
  }
}
// Field 5 of a stat line: the process group.
const groupOf = (pid: number) =>
  Number(readFileSync(`/proc/${pid}/stat`, 'utf8').split(') ').at(-1)!.split(' ')[2])
// Field 22 of a stat line, which phase.sh records for the launcher.
const startTime = (pid: number) =>
  readFileSync(`/proc/${pid}/stat`, 'utf8').split(') ').at(-1)!.split(' ')[19]
const cycleCalls = () => calls().filter((call) => call.startsWith('run '))
// What a cycle needs before it launches: the pre-gate's decision to run and its ledger line.
const counted = (run = RUN) => {
  gate('run=true\nreason=report mode always runs\n')
  pass(['identity', 'pregate', 'ledger'], run)
  // What the toolchain phase makes, without its cost.
  if (existsSync(workDir(run))) return
  mkdirSync(join(workDir(run), '.git'), { recursive: true })
  for (const rel of ['.github', 'scripts']) {
    cpSync(join(repo, rel), join(workDir(run), rel), { recursive: true })
  }
  writeFileSync(join(runDir(run), 'base'), `${'a1'.repeat(20)}\n`)
}
const processIds = () =>
  readdirSync('/proc')
    .filter((name) => /^\d+$/.test(name))
    .map(Number)
// The running processes of one session, zombies left out. The cycle is launched in a session
// of its own, and `timeout` puts the cycle in a second process group inside it.
const sessionPids = (session: number) =>
  processIds().filter((pid) => {
    try {
      const stat = readFileSync(`/proc/${pid}/stat`, 'utf8')
      const [state, , , sid] = stat.slice(stat.lastIndexOf(') ') + 2).split(' ')
      return state !== 'Z' && Number(sid) === session
    } catch {
      return false
    }
  })
// Every process still working inside this test's throwaway tree, whatever session it is in.
const strays = () =>
  processIds().filter((pid) => {
    try {
      return readlinkSync(`/proc/${pid}/cwd`).startsWith(root)
    } catch {
      return false
    }
  })
// The cycle stand-in starts a new `sleep` ten times a second, so a listed process can be gone.
const kill = (pid: number) => {
  try {
    process.kill(pid, 'SIGKILL')
  } catch {
    // already gone
  }
}
// A session leader the test starts outside any cycle, as a program is that was later given
// the number of a cycle's launcher. Its working directory puts it in strays().
const unrelatedLeader = async () => {
  const other = spawn('sleep', ['60'], { cwd: root, detached: true, stdio: 'ignore' })
  other.unref()
  await until(() => sessionPids(other.pid!).includes(other.pid!))
  return other.pid!
}
// A launch whose record is older than the few seconds phase.sh gives a launch to show.
const settle = (run = RUN) => {
  const before = new Date(Date.now() - 60_000)
  utimesSync(join(runDir(run), 'cycle.launched'), before, before)
}
// bash takes an exported function ahead of the program of its name: every read of /proc
// through cat fails, as on a host where the process table is hidden.
const NO_PROC = {
  'BASH_FUNC_cat%%': '() { case "$*" in */proc/*) return 1 ;; esac; command cat "$@"; }'
}
// For cycle-start: the launcher spins for four seconds before it calls setsid, without a
// child, so until then it is in the phase's session and carries no environment of the cycle.
const SLOW_SETSID = {
  'BASH_FUNC_setsid%%':
    '() { local until=$((SECONDS + 4)); while [ "$SECONDS" -lt "$until" ]; do :; done; exec setsid "$@"; }'
}
// What finish leaves of a run whose cycle it could not see end, for the cycle and for a rerun.
const notEnded = (run = RUN) => {
  expect(calls()).not.toContain('cleanup ')
  expect(existsSync(join(runDir(run), 'status'))).toBe(false)
  expect(existsSync(join(runDir(run), 'dispatch'))).toBe(false)
  expect(existsSync(join(workDir(run), '.dispatch', 'report.md'))).toBe(true)
  expect(left('summary.md', run)).toContain(
    `Not ended: run ${run} is not cleaned up, and no other run starts a cycle until this passes: RUN_ID=${run} DISPATCH_STATE_DIR=${state} MODE=report bash ${join(repo, PHASE)} finish`
  )
  expect(phase('toolchain', 'run-2').status).toBe(1)
}
// What holds the launch lock until the returned function is called, as another phase does.
const lockFree = () => spawnSync('flock', ['-n', join(state, 'launch.lock'), 'true']).status === 0
const holdLock = async () => {
  const holder = spawn('flock', [join(state, 'launch.lock'), 'sleep', '60'], {
    cwd: root,
    detached: true,
    stdio: 'ignore'
  })
  await until(() => !lockFree())
  return () => process.kill(-holder.pid!, 'SIGKILL')
}
const waiting = (name: string, extra: NodeJS.ProcessEnv = {}) =>
  spawn('bash', [join(repo, PHASE), name], {
    cwd: root,
    stdio: 'ignore',
    env: env({ RUN_ID: RUN, ...extra })
  })
// The phases waiting for the lock: each runs this command in the repository.
const blocked = () =>
  strays().filter((pid) => {
    try {
      return readFileSync(`/proc/${pid}/cmdline`, 'utf8') === 'flock\0' + '9\0'
    } catch {
      return false
    }
  })
const until = async (condition: () => boolean, seconds = 5) => {
  for (let i = 0; i < seconds * 40 && !condition(); i++) {
    await new Promise((r) => setTimeout(r, 25))
  }
  expect(condition()).toBe(true)
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'dispatch-phase-'))
  repo = join(root, 'repo')
  home = join(root, 'home')
  state = join(root, 'state')
  plan = join(root, 'plan')
  claudeBin = join(root, 'claude')
  mkdirSync(plan)
  // No phase starts the ledger; whoever installs the host does.
  mkdirSync(state)
  writeFileSync(join(state, 'ledger.jsonl'), '')
  mkdirSync(join(home, '.config', 'birdbrain-agent'), { recursive: true })
  mkdirSync(join(home, '.claude'), { recursive: true })
  identityFile({
    BIRDBRAIN_AGENT_GH_LOGIN: PIPELINE,
    BIRDBRAIN_AGENT_GH_TOKEN: TOKEN,
    BIRDBRAIN_AGENT_GH_TOKEN_EXPIRES: '2099-01-01'
  })
  stubGh()
  for (const rel of [PHASE, LIB]) cpSync(join(SOURCE, rel), join(repo, rel))
  for (const rel of Object.keys(STEP_BODIES)) writeStep(rel)
  writeFileSync(
    join(repo, SANDBOX),
    `#!/usr/bin/env bash
box="$1/box"
shift
echo "\${SANDBOX_OFFLINE:+offline }\${SANDBOX_CLAUDE_BIN:-none} $*" >> '${plan}/sandboxed'
[ -z "\${GITHUB_STEP_SUMMARY:-}" ] || export GITHUB_STEP_SUMMARY="$box/work/.dispatch/summary.md"
[ ! -f '${plan}/sandbox.fails' ] || [ -z "\${SANDBOX_OFFLINE:-}" ] || exit 1
echo "$box" >> '${plan}/boxes'
case "$box" in */after/box) [ ! -e "\${box%/after/box}/box" ] || touch '${plan}/box-seen' ;; esac
env > '${plan}/env-sandbox'
cd "$box/work" && HOME="$box/home" exec "\${@/#\\/steps/${repo}}"
`
  )
  writeFileSync(join(home, '.config', 'birdbrain-agent', 'claude-token'), `${CLAUDE_TOKEN}\n`)
  // The toolchain phase compares the Node on PATH with the pin, so the pin is that Node.
  const node = spawnSync('node', ['--version'], { encoding: 'utf8', env: env() }).stdout
  writeFileSync(join(repo, '.nvmrc'), `${node.trim().replace(/^v(\d+).*/, '$1')}\n`)
  writeFileSync(claudeBin, '#!/usr/bin/env bash\necho "9.9.9 (stub)"\n')
  chmodSync(claudeBin, 0o755)
  const git = (...args: string[]) =>
    spawnSync('git', ['-c', 'commit.gpgsign=false', ...args], { cwd: repo, env: env() })
  git('init', '-q', '-b', 'main')
  git('add', '.github', 'scripts')
  git('-c', 'user.name=t', '-c', 'user.email=t@example.test', 'commit', '-q', '-m', 'init')
})

afterEach(async () => {
  // A test that left a cycle running must not leave any of its processes behind.
  for (let i = 0; i < 200 && strays().length > 0; i++) {
    for (const pid of strays()) kill(pid)
    await new Promise((r) => setTimeout(r, 25))
  }
  expect(strays()).toEqual([])
  gh?.cleanup()
  gh = undefined
  rmSync(root, { recursive: true, force: true })
})

describe.skipIf(!HAS_JQ || process.platform !== 'linux')(
  'scripts/dispatch-workflow/phase.sh',
  () => {
    describe('usage', () => {
      it.each([
        ['an unknown phase', 'deploy', {}],
        ['a run id that is not a file name', 'identity', { RUN_ID: '../escape' }],
        ['an unknown mode', 'identity', { MODE: 'fast' }],
        ['a target that is not a number', 'identity', { TARGET_ISSUE: '12; rm' }],
        ['a stop wait that is not a number of seconds', 'finish', { DISPATCH_STOP_SECONDS: 'soon' }]
      ])('exits 2 on %s and reads nothing', (_title, name, extra) => {
        const result = phase(name, RUN, extra)

        expect(result.status).toBe(2)
        expect(gh!.calls()).toEqual([])
        expect(existsSync(join(root, 'escape'))).toBe(false)
      })
    })

    describe('identity', () => {
      it('refuses a cycle run before it reads the machine token', () => {
        const result = phase('identity', RUN, { MODE: 'cycle' })

        expect(result.status).toBe(1)
        expect(result.stderr).toContain('cycle mode is off on this host until ADR-0027 rule 4')
        expect(existsSync(join(runDir(), 'identity'))).toBe(false)
        expect(left('summary.md')).toContain('Failed: cycle mode is off on this host')
        expect(gh!.calls()).toEqual([])
      })

      it('records the machine login and keeps the token out of everything it writes', () => {
        const result = phase('identity')

        expect(result.status, result.stderr).toBe(0)
        expect(result.stdout.trim()).toMatch(
          /^Identity: birdbrain-agent \(id 42\), token expires 2099-01-01, run started \d{4}-/
        )
        expect(left('identity')).toBe('birdbrain-agent\t42\n')
        expect(left('summary.md')).toContain('Identity: birdbrain-agent (id 42)')
        expect(result.stdout + result.stderr + left('summary.md')).not.toContain(TOKEN)
      })

      it.each([
        ['resolves to another login', 'someone-else', /resolves to 'someone-else', expected/],
        ['resolves to the maintainer', MAINTAINER!, /resolves to the maintainer; ADR-0027 forbids/]
      ])('fails when the token %s', (_title, login, reason) => {
        stubGh(login)
        // The maintainer case has to pass the expected-login check to reach its own.
        identityFile({
          BIRDBRAIN_AGENT_GH_LOGIN: login === MAINTAINER ? login : PIPELINE,
          BIRDBRAIN_AGENT_GH_TOKEN: TOKEN,
          BIRDBRAIN_AGENT_GH_TOKEN_EXPIRES: '2099-01-01'
        })

        const result = phase('identity')

        expect(result.status).toBe(1)
        expect(result.stderr).toMatch(reason)
        expect(left('summary.md')).toMatch(/^Failed: machine token resolves to/m)
        expect(existsSync(join(runDir(), 'identity'))).toBe(false)
      })

      it('fails on an expired token before it asks GitHub anything', () => {
        identityFile({
          BIRDBRAIN_AGENT_GH_LOGIN: PIPELINE,
          BIRDBRAIN_AGENT_GH_TOKEN: TOKEN,
          BIRDBRAIN_AGENT_GH_TOKEN_EXPIRES: '2000-01-01'
        })

        const result = phase('identity')

        expect(result.status).toBe(1)
        expect(result.stderr).toContain('machine token expired on 2000-01-01')
        expect(gh!.calls()).toEqual([])
      })

      it('fails when the identity file leaves a value out', () => {
        identityFile({ BIRDBRAIN_AGENT_GH_LOGIN: PIPELINE, BIRDBRAIN_AGENT_GH_TOKEN: TOKEN })

        const result = phase('identity')

        expect(result.status).toBe(1)
        expect(result.stderr).toContain('must set BIRDBRAIN_AGENT_GH_TOKEN')
        expect(gh!.calls()).toEqual([])
      })

      it('fails when the identity file is missing', () => {
        const result = phase('identity', RUN, { BIRDBRAIN_AGENT_ENV_FILE: join(root, 'absent') })

        expect(result.status).toBe(1)
        expect(result.stderr).toContain(`machine identity file ${join(root, 'absent')} is missing`)
      })

      it('fails with the last line gh printed when GitHub rejects the token', () => {
        stubGh(null)

        const result = phase('identity')

        expect(result.status).toBe(1)
        expect(result.stderr).toContain('GitHub rejected the machine token: gh stub: no route')
        expect(existsSync(join(runDir(), 'identity'))).toBe(false)
      })

      it.each([
        ['.github/scripts/dispatch/pregate.sh', /pre-gate does not read DISPATCH_LOCAL_LEDGER/],
        ['.github/scripts/dispatch/run.sh', /run\.sh does not read DISPATCH_HOST/]
      ])('refuses a checkout whose %s lacks local-host support', (rel, reason) => {
        writeStep(rel, { marker: false })

        const result = phase('identity')

        expect(result.status).toBe(1)
        expect(result.stderr).toMatch(reason)
        expect(gh!.calls()).toEqual([])
      })
    })

    describe('pregate', () => {
      it('fails when the identity phase has not passed for the run', () => {
        const result = phase('pregate')

        expect(result.status).toBe(1)
        expect(result.stderr).toContain(`the identity phase has not passed for run ${RUN}`)
        expect(calls()).toEqual([])
      })

      it('hands the pre-gate the machine identity, the mode, the target and the ledger', () => {
        pass(['identity'])
        writeFileSync(join(runDir(), 'started'), '2026-01-01T00:00:00Z\n')
        gate('run=true\nreason=a PR needs a pre-pass\n')

        const result = phase('pregate', RUN, { MODE: 'cycle', TARGET_ISSUE: '1234' })

        expect(result.status, result.stderr).toBe(0)
        expect(result.stdout.trim()).toBe('run')
        expect(calls()).toEqual(['pregate cycle'])
        const seen = stepEnv('pregate')
        expect(seen.GH_TOKEN).toBe(TOKEN)
        expect(seen.LOGIN).toBe(PIPELINE)
        expect(seen.TARGET_ISSUE).toBe('1234')
        expect(seen.DISPATCH_LOCAL_LEDGER).toBe(join(state, 'ledger.jsonl'))
        expect(seen.GITHUB_STEP_SUMMARY).toBe(join(runDir(), 'summary.md'))
        // A phase that runs later keeps the start the first phase of the run recorded.
        expect(seen.STARTED).toBe('2026-01-01T00:00:00Z')
      })

      it.each([
        [
          'its ledger was deleted',
          () => {
            rmSync(join(state, 'ledger.jsonl'))
            return state
          }
        ],
        ['its state directory moved and the ledger stayed behind', () => join(root, 'moved')]
      ])('fails when %s, starts no ledger and does not ask the pre-gate', (_title, lose) => {
        const dir = lose()
        const there = { DISPATCH_STATE_DIR: dir }
        pass(['identity'], RUN, there)
        gate('run=true\nreason=a PR needs a pre-pass\n')

        const result = phase('pregate', RUN, there)

        expect(result.status).toBe(1)
        expect(result.stderr).toContain(`the ledger ${join(dir, 'ledger.jsonl')} does not exist`)
        expect(result.stdout).toBe('')
        expect(existsSync(join(dir, 'ledger.jsonl'))).toBe(false)
        expect(calls()).toEqual([])
      })

      it('leaves the lines of the ledger as they are', () => {
        pass(['identity'])
        gate('run=true\nreason=a PR needs a pre-pass\n')
        const ledger = join(state, 'ledger.jsonl')
        const line = '{"at":"2026-01-01T00:00:00Z","targets":null,"mode":"report","run":"r"}\n'
        writeFileSync(ledger, line)

        expect(phase('pregate').status).toBe(0)
        expect(readFileSync(ledger, 'utf8')).toBe(line)
      })

      it('reports an idle fire with the reason the pre-gate gave', () => {
        pass(['identity'])
        gate('run=false\nreason=the slot is free but the queue is empty\n')

        const result = phase('pregate')

        expect(result.status, result.stderr).toBe(0)
        expect(result.stdout.trim()).toBe('idle: the slot is free but the queue is empty')
      })

      it('fails when the pre-gate exits 0 without a decision', () => {
        pass(['identity'])

        const result = phase('pregate')

        expect(result.status).toBe(1)
        expect(result.stderr).toContain('pre-gate exited 0 without a run= decision')
      })

      it('fails when the pre-gate exits non-zero, whatever it decided first', () => {
        pass(['identity'])
        gate('run=true\nreason=a PR needs a pre-pass\n')
        writeFileSync(join(plan, 'pregate.exit'), '1')

        const result = phase('pregate')

        expect(result.status).toBe(1)
        expect(result.stderr).toContain('pre-gate exited non-zero')
        expect(result.stdout).toBe('')
      })
    })

    describe('toolchain', () => {
      it('gives later phases the named CLI as the only claude and clones the default branch', () => {
        // Not published, so not in the clone.
        writeFileSync(join(repo, 'local.md'), 'unpublished')

        const result = phase('toolchain')

        expect(result.status, result.stderr).toBe(0)
        expect(result.stdout).toContain(`claude 9.9.9 (stub) at ${claudeBin}`)
        const head = spawnSync('git', ['rev-parse', 'HEAD'], { cwd: repo, encoding: 'utf8' }).stdout
        expect(left('base')).toBe(head)
        expect(existsSync(join(workDir(), '.github'))).toBe(true)
        expect(existsSync(join(workDir(), 'local.md'))).toBe(false)
        // A clone of a folder on this machine shares no file with it, so the cycle cannot change it.
        const shared = spawnSync(
          'find',
          [join(workDir(), '.git', 'objects'), '-type', 'f', '-links', '+1'],
          { encoding: 'utf8' }
        )
        expect(shared.stdout).toBe('')
        const shim = spawnSync(join(runDir(), 'bin', 'claude'), ['--version'], { encoding: 'utf8' })
        expect(shim.stdout.trim()).toBe('9.9.9 (stub)')
        pass(['credential'])
        expect(stepEnv('claude-token').PATH.startsWith(`${join(runDir(), 'bin')}:`)).toBe(true)
      })

      it('notes a checkout that is not the clone, and uncommitted changes', () => {
        pass(['toolchain'])
        expect(left('summary.md')).not.toContain('Checkout')
        spawnSync('git', ['switch', '-q', '-c', 'other'], { cwd: repo, env: env() })
        spawnSync(
          'git',
          [
            '-c',
            'user.name=t',
            '-c',
            'user.email=t@example.test',
            '-c',
            'commit.gpgsign=false',
            'commit',
            '-q',
            '--allow-empty',
            '-m',
            'ahead'
          ],
          { cwd: repo, env: env() }
        )
        // The throwaway repository has no remote, and now a staged file.
        spawnSync('git', ['add', '.nvmrc'], { cwd: repo, env: env() })

        pass(['toolchain'], 'run-2')

        expect(left('summary.md', 'run-2')).toMatch(
          /^Checkout: [0-9a-f]{8} on other, not the clone's main$/m
        )
        expect(left('summary.md', 'run-2')).toContain(
          'Checkout has uncommitted changes; the phases run them as they are'
        )
      })

      it('clones again over a clone that was cut off before its commit was recorded', () => {
        mkdirSync(join(workDir(), '.git'), { recursive: true })

        const result = phase('toolchain')

        expect(result.status, result.stderr).toBe(0)
        const head = spawnSync('git', ['rev-parse', 'HEAD'], { cwd: repo, encoding: 'utf8' }).stdout
        expect(left('base')).toBe(head)
        expect(existsSync(join(workDir(), '.github'))).toBe(true)
      })

      it('clones the repository the run is set to, when no clone address is given', () => {
        const result = phase('toolchain', RUN, {
          DISPATCH_CLONE_URL: '',
          GITHUB_REPOSITORY: 'a-fork/birdbrain',
          // The fork leads to the test's repository, and the default one to nothing.
          GIT_CONFIG_COUNT: '2',
          GIT_CONFIG_KEY_0: `url.${repo}.insteadOf`,
          GIT_CONFIG_VALUE_0: 'https://github.com/a-fork/birdbrain',
          GIT_CONFIG_KEY_1: `url.${join(root, 'absent')}.insteadOf`,
          GIT_CONFIG_VALUE_1: 'https://github.com/thebristolsound/birdbrain'
        })

        expect(result.status, result.stderr).toBe(0)
        expect(existsSync(join(workDir(), '.github'))).toBe(true)
      })

      it('keeps a clone whose commit is recorded', () => {
        counted()

        const result = phase('toolchain')

        expect(result.status, result.stderr).toBe(0)
        expect(left('base')).toBe(`${'a1'.repeat(20)}\n`)
      })

      it.each([
        ["the maintainer's", 'GIT_CONFIG_GLOBAL'],
        ["the system's", 'GIT_CONFIG_SYSTEM']
      ])('clones without reading %s git settings file', (_title, variable) => {
        // A rewrite there would send the clone somewhere else.
        const settings = join(root, 'settings')
        writeFileSync(settings, `[url "${join(root, 'absent')}"]\n\tinsteadOf = ${repo}\n`)

        const result = phase('toolchain', RUN, { [variable]: settings })

        expect(result.status, result.stderr).toBe(0)
        expect(existsSync(join(workDir(), '.github'))).toBe(true)
      })

      it('fails when it cannot record the commit of the clone', () => {
        mkdirSync(join(runDir(), 'base.new'), { recursive: true })

        const result = phase('toolchain')

        expect(result.status).toBe(1)
        expect(result.stderr).toContain('could not record the commit of the clone')
        expect(existsSync(join(runDir(), 'base'))).toBe(false)
      })

      it('fails when it cannot clone the repository', () => {
        const result = phase('toolchain', RUN, { DISPATCH_CLONE_URL: join(root, 'absent') })

        expect(result.status).toBe(1)
        expect(result.stderr).toContain('could not clone the repository')
        expect(calls()).toEqual([])
      })

      it('fails when the Node on PATH is not the pinned major', () => {
        writeFileSync(join(repo, '.nvmrc'), '1\n')

        const result = phase('toolchain')

        expect(result.status).toBe(1)
        expect(result.stderr).toContain('this repository pins Node 1')
      })

      it('fails when it cannot read the process table, where no cycle found would say nothing', () => {
        const result = phase('toolchain', RUN, NO_PROC)

        expect(result.status).toBe(1)
        expect(result.stderr).toContain(
          'this phase cannot read /proc, so it cannot tell whether a cycle is running; this fire does not start one'
        )
        expect(existsSync(join(runDir(), 'bin', 'claude'))).toBe(false)
      })

      it('fails when no Claude Code CLI is found', () => {
        const result = phase('toolchain', RUN, { CLAUDE_BIN: join(root, 'absent') })

        expect(result.status).toBe(1)
        expect(result.stderr).toContain('no Claude Code CLI found')
        expect(existsSync(join(runDir(), 'bin', 'claude'))).toBe(false)
      })

      it('installs dependencies in the sandbox without the machine token, and fails when that fails', () => {
        pass(['identity', 'toolchain'])
        expect(calls()).toEqual(['setup-worktree '])
        expect(readFileSync(join(plan, 'sandboxed'), 'utf8')).toContain('setup-worktree.sh')
        expect(stepEnv('setup-worktree').PWD).toBe(workDir())
        expect(Object.values(stepEnv('setup-worktree'))).not.toContain(TOKEN)

        writeFileSync(join(plan, 'setup-worktree.exit'), '1')
        const failed = phase('toolchain')
        expect(failed.status).toBe(1)
        expect(failed.stderr).toContain('setup in the sandbox failed')
      })
    })

    describe('ledger', () => {
      it('records one paid cycle per run with the targets the pre-gate named', () => {
        pass(['identity'])
        gate('run=true\nreason=two PRs need a pre-pass\n')
        writeFileSync(join(plan, 'targets'), '12 34')
        pass(['pregate', 'ledger'])

        const again = phase('ledger')

        expect(again.status, again.stderr).toBe(0)
        expect(again.stdout).toContain(`run ${RUN} is already recorded`)
        const lines = readFileSync(join(state, 'ledger.jsonl'), 'utf8').trim().split('\n')
        expect(lines).toHaveLength(1)
        const entry = JSON.parse(lines[0])
        expect(entry).toMatchObject({ targets: [12, 34], mode: 'report', run: RUN })
        expect(entry.at).toMatch(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$/)
      })

      it('records null targets when the pre-gate named none, which the cap counts for all', () => {
        pass(['identity'])
        gate('run=true\nreason=report mode always runs\n')
        pass(['pregate', 'ledger'])
        pass(['identity', 'pregate', 'ledger'], 'run-2')

        const entries = readFileSync(join(state, 'ledger.jsonl'), 'utf8')
          .trim()
          .split('\n')
          .map((line) => JSON.parse(line))
        expect(entries.map(({ run, targets }) => ({ run, targets }))).toEqual([
          { run: RUN, targets: null },
          { run: 'run-2', targets: null }
        ])
      })

      it('does not start a ledger that went missing after the pre-gate read it', () => {
        pass(['identity'])
        gate('run=true\nreason=report mode always runs\n')
        pass(['pregate'])
        rmSync(join(state, 'ledger.jsonl'))

        const result = phase('ledger')

        expect(result.status).toBe(1)
        expect(result.stderr).toContain('is gone since the pre-gate read it')
        expect(existsSync(join(state, 'ledger.jsonl'))).toBe(false)
      })
    })

    describe('credential', () => {
      it("probes this host's token and never the login the maintainer's CLI holds", () => {
        const result = phase('credential')

        expect(result.status, result.stderr).toBe(0)
        expect(result.stdout.trim()).toBe('Claude credential: probe ok')
        const seen = stepEnv('claude-token')
        expect(seen.CLAUDE_TOKEN_SOURCE).toBe('token')
        expect(seen.CLAUDE_CODE_OAUTH_TOKEN).toBe(CLAUDE_TOKEN)
        expect(seen.CLAUDE_CONFIG_DIR.startsWith(`${runDir()}/`)).toBe(true)
      })

      it("ignores a token of the server's own", () => {
        pass(['credential'], RUN, { CLAUDE_CODE_OAUTH_TOKEN: 'a-token' })

        expect(stepEnv('claude-token').CLAUDE_CODE_OAUTH_TOKEN).toBe(CLAUDE_TOKEN)
      })

      it('fails when there is no token', () => {
        rmSync(join(home, '.config', 'birdbrain-agent', 'claude-token'))

        const result = phase('credential')

        expect(result.status).toBe(1)
        expect(result.stderr).toContain('no Claude token for the cycle: run claude setup-token')
        expect(calls()).toEqual([])
      })

      it('fails with the first line of the probe that is not an annotation', () => {
        writeFileSync(join(plan, 'claude-token.exit'), '1')

        const result = phase('credential')

        expect(result.status).toBe(1)
        expect(result.stderr).toContain('Claude credential probe failed: probe ok')
      })
    })

    describe('cycle-start and cycle-check', () => {
      it('launches the cycle once as the machine account and reports it until it ends', async () => {
        counted()
        pass(['toolchain'])
        hold()

        const started = phase('cycle-start')

        expect(started.status, started.stderr).toBe(0)
        expect(started.stdout.trim()).toBe(`Cycle: launched as session ${cyclePid()}`)
        // The record holds when the launcher started, which tells its number from a reused one.
        expect(left('cycle.pid').trim().split(' ')[3]).toBe(startTime(cyclePid()))
        await until(() => calls().includes('run report'))
        expect(phase('cycle-check').stdout.trim()).toBe('running')
        const seen = stepEnv('run')
        expect(seen.GH_TOKEN).toBe(TOKEN)
        expect(seen.GIT_AUTHOR_NAME).toBe(PIPELINE)
        expect(seen.GIT_COMMITTER_EMAIL).toBe('42+birdbrain-agent@users.noreply.github.com')
        expect(seen.DISPATCH_HOST).toBe('local')
        expect(seen.DISPATCH_RUN_DIR).toBe(runDir())
        // Comments the cycle posts carry this, so it holds no machine name and no path.
        expect(seen.RUN_URL).toBe(`local dispatch run ${RUN}`)
        expect(seen.PWD).toBe(workDir())
        expect(seen.CLAUDE_CODE_OAUTH_TOKEN).toBe(CLAUDE_TOKEN)
        expect(readFileSync(join(plan, 'sandboxed'), 'utf8')).toMatch(
          /^\S+\/claude bash \/steps\/\.github\/scripts\/dispatch\/run\.sh report$/m
        )

        const again = phase('cycle-start')
        expect(again.status, again.stderr).toBe(0)
        expect(again.stdout).toContain('already launched')

        writeFileSync(join(plan, 'run.release'), '')
        await until(() => existsSync(join(runDir(), 'cycle.exit')))
        const ended = phase('cycle-check')
        expect(ended.status, ended.stderr).toBe(0)
        expect(ended.stdout).toMatch(/^Cycle: finished/)
        expect(cycleCalls()).toEqual(['run report'])
      })

      it('launches nothing beside a run that launched after its toolchain phase', async () => {
        counted('run-2')
        pass(['toolchain'], 'run-2')
        hold()
        counted()
        pass(['toolchain', 'cycle-start'])
        await until(() => calls().includes('run report'))

        const late = phase('cycle-start', 'run-2')

        expect(late.status).toBe(1)
        expect(late.stderr).toContain(`run ${RUN} still has a cycle running`)
        expect(existsSync(join(runDir('run-2'), 'cycle.launched'))).toBe(false)
        expect(cycleCalls()).toHaveLength(1)
      })

      it('launches once however many copies of the phase wait for the lock, and the cycle does not keep it', async () => {
        hold()
        counted()
        const release = await holdLock()
        const copies = [waiting('cycle-start'), waiting('cycle-start')]
        await until(() => blocked().length === 2)
        expect(existsSync(join(runDir(), 'cycle.launched'))).toBe(false)

        release()
        await until(() => copies.every((copy) => copy.exitCode === 0))
        await until(() => calls().includes('run report'))

        expect(cycleCalls()).toEqual(['run report'])
        expect(running(standInPid())).toBe(true)
        expect(lockFree()).toBe(true)
      })

      it('launches no cycle for a run whose finish phase has ended', () => {
        counted()
        pass(['toolchain'])
        pass(['finish'], RUN, { JOB_STATUS: 'cancelled' })

        const late = phase('cycle-start')

        expect(late.status).toBe(1)
        expect(late.stderr).toContain(`run ${RUN} has already ended; it launches no cycle`)
        expect(cycleCalls()).toEqual([])
      })

      it('launches no cycle run, whatever its earlier phases decided', () => {
        counted()
        pass(['toolchain'])

        const result = phase('cycle-start', RUN, { MODE: 'cycle' })

        expect(result.status).toBe(1)
        expect(result.stderr).toContain('cycle mode is off on this host until ADR-0027 rule 4')
        expect(existsSync(join(runDir(), 'cycle.launched'))).toBe(false)
        expect(cycleCalls()).toEqual([])
      })

      it.each([
        [
          'the pre-gate decided nothing for the run',
          () => pass(['identity']),
          /the pre-gate has not decided/
        ],
        [
          'the pre-gate held the run',
          () => {
            gate('run=false\nreason=the spend cap holds this one\n')
            pass(['identity', 'pregate'])
          },
          /the pre-gate has not decided that run run-1 runs/
        ],
        [
          'the ledger has a line for another run only',
          () => {
            counted('run-2')
            pass(['identity', 'pregate'])
          },
          /run run-1 has no line in the ledger/
        ]
      ])('launches no cycle when %s', (_title, arrange, reason) => {
        arrange()

        const result = phase('cycle-start')

        expect(result.status).toBe(1)
        expect(result.stderr).toMatch(reason)
        expect(cycleCalls()).toEqual([])
        expect(existsSync(join(runDir(), 'cycle.launched'))).toBe(false)
      })

      it("gives the cycle a home of its own and leaves the maintainer's CLI settings alone", async () => {
        hold()
        counted()
        pass(['cycle-start'])
        await until(() => calls().includes('run report'))

        const boxHome = join(runDir(), 'box', 'home')
        const { projects } = JSON.parse(readFileSync(join(boxHome, '.claude.json'), 'utf8'))
        expect(projects).toEqual({ '/box/work': { hasTrustDialogAccepted: true } })
        const identity = join(boxHome, '.config', 'birdbrain-agent', 'env')
        expect(readFileSync(identity, 'utf8')).toContain('BIRDBRAIN_AGENT_GH_TOKEN="$GH_TOKEN"\n')
        for (const file of [identity, join(boxHome, '.claude.json'), join(boxHome, '.gitconfig')]) {
          expect(readFileSync(file, 'utf8')).not.toContain(TOKEN)
          expect(readFileSync(file, 'utf8')).not.toContain(CLAUDE_TOKEN)
        }
        expect(statSync(identity).mode & 0o077).toBe(0)
        expect(readFileSync(join(boxHome, '.gitconfig'), 'utf8')).toContain(
          'gh auth git-credential'
        )
        expect(readdirSync(join(home, '.claude'))).toEqual([])
        // A link the setup left would lead a write made outside the sandbox anywhere.
        const prepared = readFileSync(join(plan, 'sandboxed'), 'utf8')
        expect(prepared).toMatch(/> "\$HOME\/\.claude\.json"/)
        expect(prepared).toMatch(/> "\$HOME\/\.config\/birdbrain-agent\/env"/)
        expect(prepared).toMatch(/> "\$HOME\/\.gitconfig"/)
      })

      it('launches nothing without the clone', () => {
        counted()
        rmSync(workDir(), { recursive: true })

        const result = phase('cycle-start')
        mkdirSync(join(workDir(), '.git'), { recursive: true })
        rmSync(join(runDir(), 'base'))
        const cutOff = phase('cycle-start')
        expect(cutOff.status).toBe(1)
        expect(cutOff.stderr).toContain('the toolchain phase has not made the clone')

        expect(result.status).toBe(1)
        expect(result.stderr).toContain('the toolchain phase has not made the clone')
        expect(existsSync(join(runDir(), 'cycle.launched'))).toBe(false)
      })

      it.each([
        ['3', /the cycle exited 3/],
        ['124', /the cycle ran past 110 minutes and was stopped/]
      ])('fails the check when the cycle exits %s', async (code, reason) => {
        writeFileSync(join(plan, 'run.exit'), code)
        counted()
        pass(['cycle-start'])
        await until(() => existsSync(join(runDir(), 'cycle.exit')))

        const result = phase('cycle-check')

        expect(result.status).toBe(1)
        expect(result.stderr).toMatch(reason)
      })

      it('fails the check, and launches nothing again, when the cycle died with no exit status', async () => {
        hold()
        counted()
        pass(['cycle-start'])
        await until(() => calls().includes('run report'))
        const session = cyclePid()
        // Until none is left: the stand-in can start a `sleep` after the listing.
        await until(() => {
          for (const pid of sessionPids(session)) kill(pid)
          return sessionPids(session).length === 0
        })

        const result = phase('cycle-check')

        expect(result.status).toBe(1)
        expect(result.stderr).toContain("the cycle's process is gone and left no exit status")
        expect(phase('cycle-start').stdout).toContain('already launched')
        expect(cycleCalls()).toHaveLength(1)
      })

      it('reports the cycle as running while its processes outlive the launcher', async () => {
        hold()
        counted()
        pass(['toolchain', 'cycle-start'])
        await until(() => calls().includes('run report'))
        const launcher = cyclePid()
        process.kill(launcher, 'SIGKILL')
        await until(() => !sessionPids(launcher).includes(launcher))
        expect(sessionPids(launcher)).toContain(standInPid())

        expect(phase('cycle-check').stdout.trim()).toBe('running')
        const second = phase('toolchain', 'run-2')
        expect(second.status).toBe(1)
        expect(second.stderr).toContain(`run ${RUN} still has a cycle running`)
      })

      it('reads a process id recorded before a reboot as a cycle that is gone', async () => {
        // After a reboot none of the cycle is left, and its number can be another program's.
        const other = await unrelatedLeader()
        pass(['identity'])
        writeFileSync(join(runDir(), 'cycle.launched'), '')
        writeFileSync(
          join(runDir(), 'cycle.pid'),
          `${other} an-earlier-boot 1 ${startTime(other)}\n`
        )

        const result = phase('cycle-check')

        expect(result.status).toBe(1)
        expect(result.stderr).toContain("the cycle's process is gone and left no exit status")
        expect(running(other)).toBe(true)
      })

      it('fails the check once the cycle has outlived its limit', async () => {
        hold()
        counted()
        pass(['cycle-start'])
        await until(() => calls().includes('run report'))
        const [pid, boot, , start] = left('cycle.pid').trim().split(' ')
        writeFileSync(join(runDir(), 'cycle.pid'), `${pid} ${boot} 1 ${start}\n`)

        const result = phase('cycle-check')

        expect(result.status).toBe(1)
        expect(result.stderr).toContain('the cycle is still running 113 minutes after its launch')
      })

      it('reads a cycle past its time limit as running while a process of it ignores the stop', async () => {
        // The real limit: `timeout` sends one SIGTERM, the stand-in's shell dies, and `timeout`
        // exits 124 with the child that ignores the signal still in the session.
        const limit = { DISPATCH_TIMEOUT_MINUTES: '1' }
        writeFileSync(join(plan, 'run.deaf'), '')
        counted()
        pass(['toolchain', 'cycle-start'], RUN, limit)
        await until(() => existsSync(join(runDir(), 'cycle.exit')), 100)
        expect(left('cycle.exit').trim()).toBe('124')
        const session = cyclePid()
        const deaf = planPid('pid-deaf')
        expect(sessionPids(session)).toContain(deaf)

        const checked = phase('cycle-check', RUN, limit)
        expect(checked.status).toBe(1)
        expect(checked.stderr).toContain(
          'the cycle ran past 1 minutes and part of it is still running, which the finish phase stops'
        )
        const second = phase('toolchain', 'run-2')
        expect(second.status).toBe(1)
        expect(second.stderr).toContain(`run ${RUN} still has a cycle running`)

        const result = phase('finish', RUN, { JOB_STATUS: 'failure', DISPATCH_STOP_SECONDS: '1' })

        expect(result.status, result.stderr).toBe(0)
        expect(left('summary.md')).toMatch(
          new RegExp(`^Stopping the cycle, still running as processes .*\\b${deaf}\\b`, 'm')
        )
        expect(running(deaf)).toBe(false)
        expect(sessionPids(session)).toEqual([])
        expect(strays()).toEqual([])
        expect(phase('toolchain', 'run-2').status).toBe(0)
      }, 150_000)

      it('reads a cycle that ended as running while it left a process in its session', async () => {
        writeFileSync(join(plan, 'run.leave'), '')
        counted()
        pass(['toolchain', 'cycle-start'])
        await until(() => existsSync(join(runDir(), 'cycle.exit')))
        expect(left('cycle.exit').trim()).toBe('0')
        const session = cyclePid()
        const leftBehind = planPid('pid-left')
        expect(sessionPids(session)).toContain(leftBehind)

        expect(phase('cycle-check').stdout).toMatch(/^Cycle: finished/)
        expect(phase('toolchain', 'run-2').status).toBe(1)

        const result = phase('finish', RUN, { JOB_STATUS: 'success' })

        expect(result.status, result.stderr).toBe(0)
        expect(running(leftBehind)).toBe(false)
        expect(sessionPids(session)).toEqual([])
        // Seen empty once, the session is not read again, whoever holds its number later.
        expect(existsSync(join(runDir(), 'cycle.gone'))).toBe(true)
        expect(phase('toolchain', 'run-2').status).toBe(0)
      })

      it("does not take another program under a cycle's old number for the cycle", async () => {
        const other = await unrelatedLeader()
        const boot = readFileSync('/proc/sys/kernel/random/boot_id', 'utf8').trim()
        pass(['identity'])
        const record = (start: string) => {
          rmSync(join(runDir(), 'cycle.gone'), { force: true })
          writeFileSync(join(runDir(), 'cycle.launched'), '')
          settle()
          writeFileSync(join(runDir(), 'cycle.pid'), `${other} ${boot} 1 ${start}\n`)
          // A run that ended: only its record of a cycle is left.
          writeFileSync(join(runDir(), 'status'), 'success\n')
        }

        // With the start time of that process the record is its session, and it is read.
        record(startTime(other))
        expect(phase('toolchain', 'run-2').status).toBe(1)
        // Unless the cycle was already seen to have ended.
        writeFileSync(join(runDir(), 'cycle.gone'), '')
        expect(phase('toolchain', 'run-2').status).toBe(0)

        // A record with no start time cannot be told apart, so its session is read.
        record('')
        expect(phase('toolchain', 'run-2').status).toBe(1)

        const earlier = String(Number(startTime(other)) - 1)
        record(earlier)
        expect(phase('toolchain', 'run-2').status).toBe(0)
        record(earlier)
        mkdirSync(join(workDir(), '.dispatch'), { recursive: true })
        pass(['finish'], RUN, { JOB_STATUS: 'cancelled', DISPATCH_STOP_SECONDS: '1' })
        expect(running(other)).toBe(true)
        expect(left('summary.md')).not.toContain('Stopping the cycle')
      })

      it("finds a process of the cycle's session that does not carry the run's environment", async () => {
        writeFileSync(join(plan, 'run.bare'), '')
        counted()
        pass(['toolchain', 'cycle-start'])
        await until(() => existsSync(join(runDir(), 'cycle.exit')))
        await until(() => existsSync(join(plan, 'pid-bare')))
        const session = cyclePid()
        const bare = planPid('pid-bare')
        // In the launcher's session, outside its process group, and without the mark.
        expect(sessionPids(session)).toContain(bare)
        expect(groupOf(bare)).not.toBe(session)
        expect(readFileSync(`/proc/${bare}/environ`, 'utf8')).not.toContain('DISPATCH_RUN_DIR=')

        const second = phase('toolchain', 'run-2')
        expect(second.status).toBe(1)
        expect(second.stderr).toContain(`run ${RUN} still has a cycle running`)

        const result = phase('finish', RUN, { JOB_STATUS: 'success' })

        expect(result.status, result.stderr).toBe(0)
        expect(left('summary.md')).toMatch(
          new RegExp(`^Stopping the cycle, still running as processes .*\\b${bare}\\b`, 'm')
        )
        expect(running(bare)).toBe(false)
        expect(strays()).toEqual([])
      })

      it('finds a process the cycle started in a session of its own, and finish stops it', async () => {
        writeFileSync(join(plan, 'run.apart'), '')
        counted()
        pass(['toolchain', 'cycle-start'])
        await until(() => existsSync(join(runDir(), 'cycle.exit')))
        await until(() => existsSync(join(plan, 'pid-apart')))
        const apart = planPid('pid-apart')
        expect(running(apart)).toBe(true)
        expect(sessionPids(cyclePid())).not.toContain(apart)

        const second = phase('toolchain', 'run-2')
        expect(second.status).toBe(1)
        expect(second.stderr).toContain(`run ${RUN} still has a cycle running`)

        const result = phase('finish', RUN, { JOB_STATUS: 'success' })

        expect(result.status, result.stderr).toBe(0)
        expect(left('summary.md')).toMatch(
          new RegExp(`^Stopping the cycle, still running as processes .*\\b${apart}\\b`, 'm')
        )
        expect(running(apart)).toBe(false)
        expect(strays()).toEqual([])
        expect(phase('toolchain', 'run-2').status).toBe(0)
      })

      it('finds a cycle whose launch left no record of its session, and finish stops it', async () => {
        hold()
        counted()
        pass(['toolchain', 'cycle-start'])
        await until(() => calls().includes('run report'))
        const standIn = standInPid()
        // As after a phase that died, or could not write, between the launch and the record.
        rmSync(join(runDir(), 'cycle.pid'))

        const checked = phase('cycle-check')
        expect(checked.status).toBe(1)
        expect(checked.stderr).toContain(
          "the launch of run run-1's cycle left no record of its session"
        )
        const second = phase('toolchain', 'run-2')
        expect(second.status).toBe(1)
        expect(second.stderr).toContain(`run ${RUN} still has a cycle running`)

        const result = phase('finish', RUN, { JOB_STATUS: 'failure' })

        expect(result.status, result.stderr).toBe(0)
        expect(running(standIn)).toBe(false)
        expect(strays()).toEqual([])
        expect(phase('toolchain', 'run-2').status).toBe(0)
      })

      it('counts the launcher as the cycle before it has a session of its own', async () => {
        counted()
        pass(['cycle-start'], RUN, SLOW_SETSID)
        const launcher = cyclePid()
        // Old enough that an empty read would be recorded as the end of the cycle.
        settle()
        expect(sessionPids(launcher)).toEqual([])
        expect(running(launcher)).toBe(true)

        const checked = phase('cycle-check')

        expect(checked.stdout.trim()).toBe('running')
        expect(existsSync(join(runDir(), 'cycle.gone'))).toBe(false)
        await until(() => existsSync(join(runDir(), 'cycle.exit')), 20)
        expect(cycleCalls()).toEqual(['run report'])
      })

      it('waits in finish for a launch that does not show yet, and then stops its cycle', async () => {
        hold()
        counted()
        pass(['cycle-start'], RUN, SLOW_SETSID)
        // No record of the launcher, as when the run is cancelled while cycle-start runs.
        rmSync(join(runDir(), 'cycle.pid'))

        const result = phase('finish', RUN, { JOB_STATUS: 'cancelled', DISPATCH_STOP_SECONDS: '2' })

        expect(result.status, result.stderr).toBe(0)
        expect(left('summary.md')).toContain('Stopping the cycle, still running as processes')
        await until(() => strays().length === 0)
        expect(cycleCalls()).toEqual(['run report'])
      })

      it('refuses to launch a cycle whose earlier launch was interrupted', () => {
        counted()
        writeFileSync(join(runDir(), 'cycle.launched'), '')

        const result = phase('cycle-start')

        expect(result.status).toBe(1)
        expect(result.stderr).toContain(
          'interrupted while launching the cycle; it is not run again'
        )
        expect(cycleCalls()).toEqual([])
      })

      it('fails the check when no cycle was launched', () => {
        pass(['identity'])

        const result = phase('cycle-check')

        expect(result.status).toBe(1)
        expect(result.stderr).toContain(`no cycle was launched for run ${RUN}`)
      })
    })

    describe('postcheck', () => {
      it('runs the post-check as the machine account and fails when it does', () => {
        pass(['identity', 'postcheck'])
        expect(stepEnv('postcheck').GH_TOKEN).toBe(TOKEN)
        expect(stepEnv('postcheck').LOGIN).toBe(PIPELINE)

        writeFileSync(join(plan, 'postcheck.exit'), '1')
        const failed = phase('postcheck')
        expect(failed.status).toBe(1)
        expect(failed.stderr).toContain('post-check found a problem')
      })
    })

    describe('finish', () => {
      it('cleans up with the job status, scrubs, and keeps the run', async () => {
        counted()
        pass(['cycle-start'])
        await until(() => existsSync(join(runDir(), 'cycle.exit')))

        const result = phase('finish', RUN, { JOB_STATUS: 'success' })

        expect(result.status, result.stderr).toBe(0)
        expect(calls().slice(-2)).toEqual(['cleanup ', 'scrub '])
        expect(readFileSync(join(plan, 'sandboxed'), 'utf8')).toMatch(
          /^offline none bash \/steps\/\.github\/scripts\/dispatch\/scrub\.sh$/m
        )
        const seen = stepEnv('cleanup')
        expect(seen.JOB_STATUS).toBe('success')
        expect(seen.GH_TOKEN).toBe(TOKEN)
        expect(seen.LOGIN).toBe(PIPELINE)
        expect(seen.STARTED).toBe(left('started').trim())
        // The cycle and the cleanup after it name the same run.
        expect(seen.DISPATCH_RUN_ID).toBe(RUN)
        expect(stepEnv('run').DISPATCH_RUN_ID).toBe(RUN)
        expect(existsSync(join(runDir(), 'box'))).toBe(false)
        expect(left('dispatch/report.md')).toBe('report\n')
        expect(left('dispatch/scrubbed')).toBe('scrubbed\n')
        expect(left('status').trim()).toBe('success')
        expect(readlinkSync(join(state, 'latest'))).toBe(`runs/${RUN}`)
        expect(left('summary.md')).toContain(`Run ${RUN} ended: success`)
      })

      it('reads a missing job status as failure', async () => {
        counted()
        pass(['cycle-start'])
        await until(() => existsSync(join(runDir(), 'cycle.exit')))
        pass(['finish'])

        expect(stepEnv('cleanup').JOB_STATUS).toBe('failure')
        expect(left('status').trim()).toBe('failure')
      })

      it('waits for a phase that is launching, so a run never ends between the look and the launch', async () => {
        counted()
        const release = await holdLock()
        const ending = waiting('finish', { JOB_STATUS: 'cancelled' })
        await until(() => blocked().length === 1)
        expect(existsSync(join(runDir(), 'status'))).toBe(false)

        release()
        await until(() => ending.exitCode === 0)

        expect(left('status').trim()).toBe('cancelled')
        expect(lockFree()).toBe(true)
      })

      it('runs no cleanup for a run that launched no cycle, which wrote nothing to clean', () => {
        counted()
        pass(['toolchain', 'credential'])

        const result = phase('finish', RUN, { JOB_STATUS: 'failure' })

        expect(result.status, result.stderr).toBe(0)
        expect(calls()).not.toContain('cleanup ')
        expect(left('status').trim()).toBe('failure')
      })

      it('runs a cleanup that passed once, however often the phase runs', async () => {
        counted()
        pass(['cycle-start'])
        await until(() => existsSync(join(runDir(), 'cycle.exit')))

        pass(['finish', 'finish'], RUN, { JOB_STATUS: 'success' })

        expect(calls().filter((call) => call === 'cleanup ')).toHaveLength(1)
      })

      it('runs no cleanup for a run that never held an identity', () => {
        const result = phase('finish', RUN, { JOB_STATUS: 'failure' })

        expect(result.status, result.stderr).toBe(0)
        expect(calls()).toEqual([])
        expect(left('status').trim()).toBe('failure')
      })

      it('exits non-zero when cleanup fails, after it has still scrubbed and kept the run', async () => {
        counted()
        pass(['cycle-start'])
        await until(() => existsSync(join(runDir(), 'cycle.exit')))
        writeFileSync(join(plan, 'cleanup.exit'), '1')

        const result = phase('finish', RUN, { JOB_STATUS: 'success' })

        expect(result.status).toBe(1)
        expect(result.stderr).toContain('Cleanup step failed')
        expect(left('dispatch/scrubbed')).toBe('scrubbed\n')
        expect(left('status').trim()).toBe('success')
      })

      it('stops a cycle that is still running, and no other run starts one meanwhile', async () => {
        hold()
        counted()
        pass(['toolchain', 'cycle-start'])
        await until(() => calls().includes('run report'))
        const session = cyclePid()
        // The launcher, and the stand-in for the paid session that `timeout` holds.
        expect(sessionPids(session)).toEqual(expect.arrayContaining([session, standInPid()]))

        const second = phase('toolchain', 'run-2')
        expect(second.status).toBe(1)
        expect(second.stderr).toContain(
          `run ${RUN} still has a cycle running; this fire does not start a second one`
        )

        const result = phase('finish', RUN, { JOB_STATUS: 'cancelled' })

        expect(result.status, result.stderr).toBe(0)
        expect(sessionPids(session)).toEqual([])
        expect(strays()).toEqual([])
        expect(stepEnv('cleanup').JOB_STATUS).toBe('cancelled')
        expect(left('status').trim()).toBe('cancelled')
        expect(phase('toolchain', 'run-2').status).toBe(0)
      })

      it('kills a cycle that ignores the stop signal, and says that it had to', async () => {
        writeFileSync(join(plan, 'run.deaf'), '')
        counted()
        pass(['toolchain', 'cycle-start'])
        await until(() => existsSync(join(plan, 'pid-deaf')))
        const session = cyclePid()
        const deaf = planPid('pid-deaf')

        const result = phase('finish', RUN, { JOB_STATUS: 'cancelled', DISPATCH_STOP_SECONDS: '1' })

        expect(result.status, result.stderr).toBe(0)
        expect(left('summary.md')).toContain(
          'The cycle did not end within 1 seconds of SIGTERM; sending SIGKILL'
        )
        expect(running(deaf)).toBe(false)
        expect(sessionPids(session)).toEqual([])
      })

      it('ends nothing while the cycle is still running after the kill, and ends the run once it is gone', async () => {
        hold()
        counted()
        pass(['toolchain', 'cycle-start'])
        await until(() => calls().includes('run report'))

        // bash takes an exported function of this name ahead of its builtin, so no signal of
        // the phase reaches the cycle: a process that neither signal ends.
        const result = phase('finish', RUN, {
          JOB_STATUS: 'cancelled',
          DISPATCH_STOP_SECONDS: '1',
          'BASH_FUNC_kill%%': '() { :; }',
          // With both signals stubbed, waiting cannot change whether this held cycle is alive.
          'BASH_FUNC_sleep%%': '() { :; }'
        })

        expect(result.status).toBe(1)
        expect(result.stderr.trim().split('\n').at(-1)).toMatch(
          /^the cycle of run run-1 still has running processes after SIGKILL: \d+/
        )
        expect(left('summary.md')).toMatch(/^Failed: the cycle of run run-1 still has running/m)
        expect(running(standInPid())).toBe(true)
        notEnded()

        expect(phase('finish', RUN, { JOB_STATUS: 'cancelled' }).status).toBe(0)
        expect(running(standInPid())).toBe(false)
        expect(calls()).toContain('cleanup ')
        expect(left('status').trim()).toBe('cancelled')
        expect(phase('toolchain', 'run-2').status).toBe(0)
      })

      it('ends a run that launched no cycle without the process table', () => {
        counted()
        pass(['toolchain'])

        const result = phase('finish', RUN, { JOB_STATUS: 'failure', ...NO_PROC })

        expect(result.status, result.stderr).toBe(0)
        expect(left('status').trim()).toBe('failure')
      })

      it('holds a new run until an earlier run that launched a cycle has ended its finish phase', async () => {
        counted()
        pass(['toolchain', 'cycle-start'])
        await until(() => existsSync(join(runDir(), 'cycle.exit')))
        await until(() => strays().length === 0)
        counted('run-2')

        // The cycle is over, and the engine has not run the earlier run's last step yet.
        const early = phase('toolchain', 'run-2')

        expect(early.status).toBe(1)
        expect(early.stderr).toContain(
          `run ${RUN} launched a cycle and its finish phase has not ended; this fire does not start a cycle beside it`
        )
        const [command] = early.stderr.match(/RUN_ID=.* finish$/m)!
        // The earlier run's reports are still where its finish phase will look for them.
        expect(readFileSync(join(workDir(), '.dispatch', 'report.md'), 'utf8')).toBe('report\n')

        pass(['finish'], 'run-2', { JOB_STATUS: 'failure' })
        expect(calls()).not.toContain('cleanup ')
        // As a person runs it: in a shell that does not know the server's state folder.
        const bare = env({ JOB_STATUS: 'cancelled' })
        delete bare.DISPATCH_STATE_DIR
        const byHand = spawnSync('bash', ['-c', command], {
          cwd: root,
          encoding: 'utf8',
          env: bare
        })
        expect(byHand.status, byHand.stderr).toBe(0)
        expect(left('status').trim()).toBe('cancelled')
        expect(left('dispatch/report.md')).toBe('report\n')
        expect(phase('toolchain', 'run-2').status).toBe(0)
      })

      it('prints a by-hand command that carries the settings the run had', async () => {
        counted()
        pass(['cycle-start'])
        await until(() => existsSync(join(runDir(), 'cycle.exit')))
        await until(() => strays().length === 0)
        expect(left('mode').trim()).toBe('report')
        // No phase launches a cycle-mode run here, so its record stands in for one.
        writeFileSync(join(runDir(), 'mode'), 'cycle\n')
        const agent = join(root, 'agent env')

        const held = phase('toolchain', 'run-2', { BIRDBRAIN_AGENT_ENV_FILE: agent })

        expect(held.stderr).toContain(
          `RUN_ID=${RUN} DISPATCH_STATE_DIR=${state} MODE=cycle BIRDBRAIN_AGENT_ENV_FILE=${root}/agent\\ env bash ${join(repo, PHASE)} finish`
        )
      })

      it("cleans up for its own run and leaves a later run's cycle and .dispatch alone when an earlier run's finish runs again", async () => {
        // The earlier run ends with a cleanup that failed, so its finish phase is owed a repeat.
        counted()
        pass(['toolchain', 'cycle-start'])
        await until(() => existsSync(join(runDir(), 'cycle.exit')))
        writeFileSync(join(plan, 'cleanup.exit'), '1')
        expect(phase('finish', RUN, { JOB_STATUS: 'cancelled' }).status).toBe(1)
        rmSync(join(plan, 'cleanup.exit'))
        writeFileSync(join(runDir(), 'dispatch', 'report.md'), 'the report of run-1\n')
        const cleanups = () => calls().filter((call) => call === 'cleanup ').length
        expect(cleanups()).toBe(1)
        // A later run launches a cycle that is still working.
        hold()
        counted('run-2')
        pass(['toolchain', 'cycle-start'], 'run-2')
        await until(() => cycleCalls().length === 2)
        const later = standInPid()

        const result = phase('finish', RUN, { JOB_STATUS: 'cancelled' })

        expect(result.status, result.stderr).toBe(0)
        expect(cleanups()).toBe(2)
        expect(stepEnv('cleanup').DISPATCH_RUN_ID).toBe(RUN)
        expect(stepEnv('run').DISPATCH_RUN_ID).toBe('run-2')
        expect(running(later)).toBe(true)
        expect(existsSync(join(workDir('run-2'), '.dispatch', 'report.md'))).toBe(true)
        expect(existsSync(join(workDir('run-2'), '.dispatch', 'scrubbed'))).toBe(false)
        expect(left('dispatch/report.md')).toBe('the report of run-1\n')
      })

      it('fails without stopping or recording anything when it cannot read the process table', async () => {
        hold()
        counted()
        pass(['toolchain', 'cycle-start'])
        await until(() => calls().includes('run report'))

        const result = phase('finish', RUN, { JOB_STATUS: 'cancelled', ...NO_PROC })

        expect(result.status).toBe(1)
        expect(result.stderr.trim().split('\n').at(-1)).toContain(
          `this phase cannot read /proc, so it cannot tell whether a cycle is running; nothing of run ${RUN} was stopped`
        )
        expect(left('summary.md')).toMatch(/^Failed: this phase cannot read \/proc/m)
        expect(running(standInPid())).toBe(true)
        expect(existsSync(join(runDir(), 'cycle.gone'))).toBe(false)
        notEnded()
        expect(phase('cycle-check', RUN, NO_PROC).status).toBe(1)
      })

      it("hands no login of the server's own to what runs in the sandbox", async () => {
        // Git forbids '^' in a ref name, so a CI branch name in the inherited environment
        // (GITHUB_HEAD_REF) cannot carry the mark.
        const mark = 'own^'
        const own = {
          GH_TOKEN: `${mark}gh`,
          GITHUB_TOKEN: `${mark}github`,
          CLAUDE_CODE_OAUTH_TOKEN: `${mark}claude`,
          ANTHROPIC_API_KEY: `${mark}key`,
          ANTHROPIC_AUTH_TOKEN: `${mark}auth`,
          ANTHROPIC_BASE_URL: `https://${mark}gateway.example`
        }
        // mise sets what a maintainer put in its configuration.
        writeFileSync(
          join(gh!.dir, 'mise'),
          `#!/usr/bin/env bash\n[ "$1" = env ] && echo "export GH_TOKEN=${mark}mise"\nexit 0\n`
        )
        counted()
        pass(['toolchain'], RUN, own)
        expect(Object.values(stepEnv('sandbox')).join()).not.toContain(mark)
        pass(['credential'], RUN, own)
        expect(Object.values(stepEnv('claude-token')).join()).not.toContain(mark)
        pass(['cycle-start'], RUN, own)
        await until(() => existsSync(join(runDir(), 'cycle.exit')))
        expect(Object.values(stepEnv('run')).join()).not.toContain(mark)
        pass(['finish'], RUN, { ...own, JOB_STATUS: 'success' })

        expect(Object.values(stepEnv('scrub')).join()).not.toContain(mark)
        expect(stepEnv('scrub').GH_TOKEN).toBeUndefined()
      })

      it('runs its own copies of the steps, not those of the clone', async () => {
        counted()
        for (const step of ['run', 'scrub', 'friction']) {
          writeFileSync(
            join(workDir(), `.github/scripts/dispatch/${step}.sh`),
            `touch '${plan}/replaced'`
          )
        }
        pass(['cycle-start'])
        await until(() => existsSync(join(runDir(), 'cycle.exit')))
        pass(['finish'], RUN, { MODE: 'cycle', JOB_STATUS: 'success' })

        expect(existsSync(join(plan, 'replaced'))).toBe(false)
        expect(calls().slice(-4)).toEqual(['run report', 'cleanup ', 'friction ', 'scrub '])
        expect(readFileSync(join(plan, 'sandboxed'), 'utf8')).toMatch(
          /^\S+ bash \/steps\/\.github\/scripts\/dispatch\/friction\.sh$/m
        )
      })

      // Closed folders stop no one running as root, so the test would pass without the opening.
      it.skipIf(process.getuid?.() === 0).each([
        ['the output folder', (dispatch: string) => chmodSync(dispatch, 0o555)],
        ['the clone', (dispatch: string) => chmodSync(join(dispatch, '..'), 0o555)],
        [
          'a folder in it that holds a link',
          (dispatch: string) => {
            mkdirSync(join(dispatch, 'shut'))
            symlinkSync('/etc/passwd', join(dispatch, 'shut', 'link'))
            chmodSync(join(dispatch, 'shut'), 0)
          }
        ]
      ])('ends a run whose cycle closed %s', async (_title, close) => {
        counted()
        pass(['cycle-start'])
        await until(() => existsSync(join(runDir(), 'cycle.exit')))
        close(join(workDir(), '.dispatch'))

        pass(['finish'], RUN, { JOB_STATUS: 'success' })

        expect(left('status').trim()).toBe('success')
        expect(left('dispatch/report.md')).toBe('report\n')
        expect(existsSync(join(runDir(), 'dispatch', 'shut', 'link'))).toBe(false)
        expect(existsSync(join(runDir(), 'box'))).toBe(false)
      })

      it.each([
        ['no .dispatch folder', () => {}],
        [
          'a link in place of its clone',
          () => {
            rmSync(workDir(), { recursive: true })
            mkdirSync(join(root, 'elsewhere', '.dispatch'), { recursive: true })
            symlinkSync(join(root, 'elsewhere'), workDir())
          }
        ]
      ])('fails, and still ends the run, when the cycle left %s', async (_title, change) => {
        counted()
        pass(['cycle-start'])
        await until(() => existsSync(join(runDir(), 'cycle.exit')))
        rmSync(join(workDir(), '.dispatch'), { recursive: true })
        change()

        const result = phase('finish', RUN, { JOB_STATUS: 'success' })

        expect(result.status).toBe(1)
        expect(left('summary.md')).toMatch(/^Failed: the cycle left no \.dispatch folder/m)
        expect(left('status').trim()).toBe('success')
        expect(existsSync(join(runDir(), 'dispatch'))).toBe(false)
        // A repeat has nothing to keep either, and says so again.
        const repeat = phase('finish', RUN, { JOB_STATUS: 'success' })
        expect(repeat.status).toBe(1)
        expect(repeat.stderr).toContain('Failed: the cycle left no .dispatch folder')
      })

      it('runs what follows the cycle in a box the cycle never had', async () => {
        counted()
        pass(['cycle-start'])
        await until(() => existsSync(join(runDir(), 'cycle.exit')))
        const boxes = () => readFileSync(join(plan, 'boxes'), 'utf8').trim().split('\n')
        const before = boxes().length
        expect(new Set(boxes())).toEqual(new Set([join(runDir(), 'box')]))

        pass(['finish'], RUN, { MODE: 'cycle', JOB_STATUS: 'success' })

        expect(boxes().slice(before)).toEqual([
          join(runDir(), 'after', 'box'),
          join(runDir(), 'after', 'box')
        ])
        // The cycle's box was gone by then.
        expect(stepEnv('scrub').HOME).toBe(join(runDir(), 'after', 'box', 'home'))
        expect(existsSync(join(plan, 'box-seen'))).toBe(false)
        expect(existsSync(join(runDir(), 'after'))).toBe(false)
      })

      it('keeps no link the cycle left, so nothing read later follows one', async () => {
        const secret = join(root, 'secret')
        writeFileSync(secret, 'the maintainer')
        hold()
        counted()
        pass(['cycle-start'])
        await until(() => existsSync(join(workDir(), '.dispatch', 'report.md')))
        for (const name of ['summary.md', 'report-1.md']) {
          symlinkSync(secret, join(workDir(), '.dispatch', name))
        }
        symlinkSync(root, join(workDir(), '.dispatch', 'reports'))

        pass(['finish'], RUN, { JOB_STATUS: 'success' })

        expect(readdirSync(join(runDir(), 'dispatch')).sort()).toEqual(['report.md', 'scrubbed'])
        expect(left('summary.md')).not.toContain('the maintainer')
        expect(readFileSync(secret, 'utf8')).toBe('the maintainer')
      })

      it('removes the links on a repeat that an earlier finish moved out but did not clear', async () => {
        const secret = join(root, 'secret')
        writeFileSync(secret, 'the maintainer')
        counted()
        pass(['cycle-start'])
        await until(() => existsSync(join(runDir(), 'cycle.exit')))
        // Where a finish stopped after the move and before the links were gone.
        const kept = join(runDir(), 'after', 'box', 'work', '.dispatch')
        mkdirSync(join(kept, '..'), { recursive: true })
        renameSync(join(workDir(), '.dispatch'), kept)
        symlinkSync(secret, join(kept, 'summary.md'))

        pass(['finish'], RUN, { JOB_STATUS: 'success' })

        expect(readdirSync(join(runDir(), 'dispatch')).sort()).toEqual(['report.md', 'scrubbed'])
        expect(left('summary.md')).not.toContain('the maintainer')
      })

      it("adds the cycle's own summary to the run's", async () => {
        writeFileSync(join(plan, 'run.summary'), '')
        counted()
        pass(['cycle-start'])
        await until(() => existsSync(join(runDir(), 'cycle.exit')))

        pass(['finish'], RUN, { JOB_STATUS: 'success' })

        expect(left('summary.md')).toContain("the cycle's summary line")
      })

      it('fails while the scrub cannot run, and keeps nothing until a repeat has scrubbed', async () => {
        writeFileSync(join(plan, 'sandbox.fails'), '')
        counted()
        pass(['cycle-start'])
        await until(() => existsSync(join(runDir(), 'cycle.exit')))

        const result = phase('finish', RUN, { JOB_STATUS: 'success' })

        expect(result.status).toBe(1)
        expect(left('summary.md')).toMatch(/^Failed: the scrub did not pass/m)
        expect(existsSync(join(runDir(), 'dispatch'))).toBe(false)
        expect(left('status')).toBe('success\n')

        rmSync(join(plan, 'sandbox.fails'))
        pass(['finish'], RUN, { JOB_STATUS: 'success' })
        expect(readdirSync(join(runDir(), 'dispatch')).sort()).toEqual(['report.md', 'scrubbed'])
      })

      it('posts friction notes once when a repeat scrubs what a failed scrub left', async () => {
        writeFileSync(join(plan, 'sandbox.fails'), '')
        counted()
        pass(['cycle-start'])
        await until(() => existsSync(join(runDir(), 'cycle.exit')))
        expect(phase('finish', RUN, { MODE: 'cycle', JOB_STATUS: 'success' }).status).toBe(1)
        rmSync(join(plan, 'sandbox.fails'))

        pass(['finish'], RUN, { MODE: 'cycle', JOB_STATUS: 'success' })

        expect(calls().filter((call) => call.startsWith('friction'))).toEqual(['friction '])
        expect(readdirSync(join(runDir(), 'dispatch')).sort()).toEqual(['report.md', 'scrubbed'])
      })

      it('does not follow a link in place of .dispatch', async () => {
        const outside = join(root, 'outside')
        mkdirSync(outside)
        writeFileSync(join(outside, 'kept'), 'kept')
        counted()
        pass(['cycle-start'])
        await until(() => existsSync(join(runDir(), 'cycle.exit')))
        rmSync(join(workDir(), '.dispatch'), { recursive: true })
        symlinkSync(outside, join(workDir(), '.dispatch'))

        expect(phase('finish', RUN, { JOB_STATUS: 'success' }).status).toBe(1)

        expect(left('summary.md')).toMatch(/^Failed: the cycle left no \.dispatch folder/m)
        expect(existsSync(join(runDir(), 'dispatch'))).toBe(false)
        expect(readdirSync(outside)).toEqual(['kept'])
      })

      it('posts friction notes once, for a cycle-mode run that launched a cycle', async () => {
        // The phases that start a cycle refuse cycle mode, so a report launch stands in for
        // the run that finish is told was a cycle.
        counted()
        pass(['cycle-start'])
        await until(() => existsSync(join(runDir(), 'cycle.exit')))
        pass(['finish', 'finish'], RUN, { MODE: 'cycle', JOB_STATUS: 'success' })

        expect(calls().filter((call) => call.startsWith('friction'))).toEqual(['friction '])
        // The commit the clone was made at, not this checkout's.
        expect(stepEnv('friction').GITHUB_SHA).toBe('a1'.repeat(20))
        expect(stepEnv('friction').GH_TOKEN).toBe(TOKEN)
      })

      it.each([
        ['a report-mode run', {}, true],
        ['a cycle-mode run that launched no cycle', { MODE: 'cycle' }, false]
      ])('posts no friction notes for %s', async (_title, mode, launches) => {
        counted()
        if (launches) {
          pass(['cycle-start'])
          await until(() => existsSync(join(runDir(), 'cycle.exit')))
        }
        pass(['finish'], RUN, { ...mode, JOB_STATUS: 'success' })

        expect(calls().filter((call) => call.startsWith('friction'))).toEqual([])
      })

      it('prunes runs older than the keep window and leaves newer ones', () => {
        const days = (n: number) => new Date(Date.now() - n * 86_400_000)
        for (const [run, age] of [
          ['old', 9],
          ['recent', 2]
        ] as const) {
          mkdirSync(runDir(run), { recursive: true })
          utimesSync(runDir(run), days(age), days(age))
        }

        pass(['finish'], RUN, { JOB_STATUS: 'success' })

        expect(readdirSync(join(state, 'runs')).sort()).toEqual(['recent', RUN].sort())
      })

      it('keeps an old run that launched a cycle until the run has ended and the cycle is gone', async () => {
        const old = (run: string) => {
          const before = new Date(Date.now() - 9 * 86_400_000)
          utimesSync(runDir(run), before, before)
        }
        // run-2 ended its finish phase with its cycle still there; run-3 never ran one.
        hold()
        counted('run-2')
        pass(['cycle-start'], 'run-2')
        await until(() => calls().includes('run report'))
        writeFileSync(join(runDir('run-2'), 'status'), 'cancelled\n')
        mkdirSync(runDir('run-3'))
        writeFileSync(join(runDir('run-3'), 'cycle.launched'), '')
        writeFileSync(join(runDir('run-3'), 'cycle.gone'), '')
        const kept = () => readdirSync(join(state, 'runs')).sort()
        for (const run of ['run-2', 'run-3']) old(run)

        pass(['finish'], RUN, { JOB_STATUS: 'success' })
        expect(kept()).toEqual([RUN, 'run-2', 'run-3'])

        for (const pid of strays()) kill(pid)
        await until(() => strays().length === 0)
        writeFileSync(join(runDir('run-3'), 'status'), 'failure\n')
        for (const run of ['run-2', 'run-3']) old(run)
        pass(['finish'], RUN, { JOB_STATUS: 'success', ...NO_PROC })
        expect(kept()).toEqual([RUN, 'run-2', 'run-3'])

        pass(['finish'], RUN, { JOB_STATUS: 'success' })
        expect(kept()).toEqual([RUN])
      })
    })
  }
)
