import { afterEach, describe, expect, it } from 'vitest'
import { execFileSync, spawnSync } from 'child_process'
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync
} from 'fs'
import { tmpdir } from 'os'
import { delimiter, join } from 'path'

// ci.yml splits the unit and E2E suites into shards and merges their reports in the `test` and
// `e2e` jobs the ruleset requires. These tests read the workflow files and run the shell they
// carry, because the failures they guard against are silent: a required job that skips reads as
// a pass, and a step that meets a missing tool or status file can exit 0.

const ROOT = join(__dirname, '..')
const read = (path: string): string => readFileSync(join(ROOT, path), 'utf8')

const CI_FILE = '.github/workflows/ci.yml'
const RELIABILITY_FILE = '.github/workflows/test-reliability.yml'
const ACTIONS = '.github/actions'
const SETUP_DEPS = './.github/actions/setup-ci-deps'
const ACTION_NAMES = readdirSync(join(ROOT, ACTIONS)).sort()
const actionFile = (name: string): string => `${ACTIONS}/${name}/action.yml`
const FILES = [CI_FILE, RELIABILITY_FILE, ...ACTION_NAMES.map(actionFile)]

// The workflow files use a small part of YAML: block mappings, block sequences, and literal
// (`|`) or folded (`>-`) scalars. The readers below cover that part, so the tests need no YAML
// dependency. Full-line comments are dropped first: no assertion should match a comment.
type Entry = { value: string; body: string[] }

const linesOf = (text: string): string[] =>
  text.split('\n').filter((line) => !line.trimStart().startsWith('#'))

const indentOf = (line: string): number => line.length - line.trimStart().length

// The keys of the block mapping at `indent`, each with its inline value and the lines under it.
const mapping = (lines: string[], indent: number): Map<string, Entry> => {
  const entries = new Map<string, Entry>()
  let current: Entry | undefined
  for (const line of lines) {
    const key = line.match(/^( *)([A-Za-z0-9_-]+):(?: (.*))?$/)
    if (key && key[1].length === indent) {
      current = { value: key[3] ?? '', body: [] }
      entries.set(key[2], current)
    } else {
      current?.body.push(line)
    }
  }
  return entries
}

// The items of the block sequence whose dashes sit at `indent`, each as a mapping's lines.
const sequence = (lines: string[], indent: number): string[][] => {
  const dash = `${' '.repeat(indent)}- `
  const items: string[][] = []
  for (const line of lines) {
    if (line.startsWith(dash)) items.push([`${' '.repeat(indent + 2)}${line.slice(dash.length)}`])
    else items.at(-1)?.push(line)
  }
  return items
}

const unquote = (value: string): string =>
  /^'[^']*'$/.test(value) || /^"[^"]*"$/.test(value) ? value.slice(1, -1) : value

// An entry's scalar. A folded scalar joins its lines with one space, which is what YAML does
// for the commands here and differs only in whitespace for the indented job conditions.
const scalar = (entry: Entry | undefined): string | undefined => {
  if (!entry) return undefined
  if (!/^[|>]-?$/.test(entry.value)) return unquote(entry.value)
  const body = [...entry.body]
  while (body.at(-1)?.trim() === '') body.pop()
  const margin = Math.min(...body.filter((line) => line.trim() !== '').map(indentOf))
  return entry.value.startsWith('>')
    ? body
        .map((line) => line.trim())
        .filter(Boolean)
        .join(' ')
    : body.map((line) => line.slice(margin)).join('\n')
}

const record = (entry: Entry | undefined, indent: number): Record<string, string> =>
  Object.fromEntries(
    [...mapping(entry?.body ?? [], indent)].map(([key, value]) => [key, scalar(value) ?? ''])
  )

type Step = {
  name?: string
  id?: string
  if?: string
  uses?: string
  run?: string
  timeout?: string
  with: Record<string, string>
  env: Record<string, string>
}

const stepsOf = (lines: string[], indent: number): Step[] =>
  sequence(lines, indent).map((item) => {
    const keys = mapping(item, indent + 2)
    return {
      name: scalar(keys.get('name')),
      id: scalar(keys.get('id')),
      if: scalar(keys.get('if')),
      uses: scalar(keys.get('uses')),
      run: scalar(keys.get('run')),
      timeout: scalar(keys.get('timeout-minutes')),
      with: record(keys.get('with'), indent + 4),
      env: record(keys.get('env'), indent + 4)
    }
  })

type Job = { keys: Map<string, Entry>; condition: string; needs: string[]; steps: Step[] }

const jobsOf = (file: string): Map<string, Job> => {
  const jobs = mapping(mapping(linesOf(read(file)), 0).get('jobs')?.body ?? [], 2)
  return new Map(
    [...jobs].map(([id, { body }]) => {
      const keys = mapping(body, 4)
      const needs = (scalar(keys.get('needs')) ?? '').replace(/[[\]]/g, '')
      return [
        id,
        {
          keys,
          condition: scalar(keys.get('if')) ?? '',
          needs: needs.split(',').flatMap((need) => need.trim() || []),
          steps: stepsOf(keys.get('steps')?.body ?? [], 6)
        }
      ]
    })
  )
}

const actionSteps = (name: string): Step[] => {
  const runs = mapping(linesOf(read(actionFile(name))), 0).get('runs')
  return stepsOf(mapping(runs?.body ?? [], 2).get('steps')?.body ?? [], 4)
}

const ci = jobsOf(CI_FILE)
const reliability = jobsOf(RELIABILITY_FILE)
const depsSteps = actionSteps('setup-ci-deps')

const job = (id: string, jobs = ci): Job => {
  const found = jobs.get(id)
  if (!found) throw new Error(`no job ${id}`)
  return found
}

const step = (steps: Step[], name: string): Step => {
  const found = steps.find((candidate) => candidate.name === name)
  if (!found) throw new Error(`no step named ${name}`)
  return found
}

const scriptOf = (steps: Step[], name: string): string => {
  const { run } = step(steps, name)
  if (run === undefined) throw new Error(`step ${name} has no run script`)
  return run
}

const usesAction = (candidate: Step, action: string): boolean =>
  candidate.uses?.startsWith(`${action}@`) ?? false

const conjuncts = (condition: string | undefined): string[] =>
  (condition ?? '')
    .split('&&')
    .map((part) => part.trim())
    .sort()

// Running a step's script. The runner starts a composite action's `shell: bash` with the first
// set of flags and a workflow step that names no shell with the second.
const COMPOSITE_SHELL = ['--noprofile', '--norc', '-e', '-o', 'pipefail']
const WORKFLOW_SHELL = ['-e']
const BASH = execFileSync('bash', ['-c', 'command -v bash'], { encoding: 'utf8' }).trim()

// Variables a developer's shell or the CI job may carry, which would otherwise decide the
// outcome in place of the script under test.
const INHERITED = [
  'ELECTRON_SKIP_BINARY_DOWNLOAD',
  'BIRDBRAIN_SKIP_NATIVE_REBUILD',
  'BIRDBRAIN_TEST_SYSTEM_SHARP',
  'PYTHON_PATH',
  'npm_config_python'
]

const environment = (extra: Record<string, string>): NodeJS.ProcessEnv => {
  const env: NodeJS.ProcessEnv = { ...process.env }
  for (const name of INHERITED) delete env[name]
  return { ...env, ...extra }
}

const scratchDirs: string[] = []
const scratch = (): string => {
  const dir = mkdtempSync(join(tmpdir(), 'ci-sharding-'))
  scratchDirs.push(dir)
  return dir
}

afterEach(() => {
  for (const dir of scratchDirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

// A stand-in command. A directory of them goes first on PATH, or is the whole PATH when the
// test is about a command that is missing.
const tool = (dir: string, name: string, body: string): void => {
  const path = join(dir, name)
  writeFileSync(path, `#!/bin/sh\n${body}\n`)
  chmodSync(path, 0o755)
}

const binDir = (tools: Record<string, string>): string => {
  const dir = join(scratch(), 'bin')
  mkdirSync(dir)
  for (const [name, body] of Object.entries(tools)) tool(dir, name, body)
  return dir
}

type ShellOptions = { cwd?: string; env?: Record<string, string>; bin?: string; only?: boolean }

const runShell = (script: string, flags: string[], options: ShellOptions = {}) => {
  const { cwd, env = {}, bin, only = false } = options
  const file = join(scratch(), 'step.sh')
  writeFileSync(file, script)
  const inherited = process.env.PATH ?? ''
  const PATH = bin === undefined ? inherited : only ? bin : `${bin}${delimiter}${inherited}`
  const { status, stdout, stderr } = spawnSync(BASH, [...flags, file], {
    cwd: cwd ?? scratch(),
    encoding: 'utf8',
    env: environment({ ...env, PATH })
  })
  return { status, stdout, stderr }
}

describe('scripts/rebuild-native.mjs', () => {
  // A copy of the script beside stand-in packages, so the node-gyp it resolves is one that only
  // records that it ran. The stand-in node-gyp is always there: no test can start a real build.
  const rebuild = (
    variables: Record<string, string>,
    packages = ['better-sqlite3', 'electron']
  ) => {
    const dir = scratch()
    const marker = join(dir, 'node-gyp-ran')
    mkdirSync(join(dir, 'scripts'))
    copyFileSync(join(ROOT, 'scripts/rebuild-native.mjs'), join(dir, 'scripts/rebuild-native.mjs'))
    for (const name of [...packages, 'node-gyp']) {
      mkdirSync(join(dir, 'node_modules', name, 'bin'), { recursive: true })
      writeFileSync(
        join(dir, 'node_modules', name, 'package.json'),
        JSON.stringify({ name, version: '45.0.0' })
      )
    }
    writeFileSync(
      join(dir, 'node_modules/node-gyp/bin/node-gyp.js'),
      "require('fs').writeFileSync(process.env.MARKER, process.argv.slice(2).join(' '))\n"
    )
    const { status, stdout } = spawnSync(
      process.execPath,
      [join(dir, 'scripts/rebuild-native.mjs')],
      { encoding: 'utf8', env: environment({ ...variables, MARKER: marker }) }
    )
    return { status, stdout, ran: existsSync(marker) ? readFileSync(marker, 'utf8') : null }
  }

  it('runs node-gyp for Electron when the variable is unset', () => {
    const { status, ran } = rebuild({})
    expect(status).toBe(0)
    expect(ran).toBe(
      'rebuild --runtime=electron --target=45.0.0 --dist-url=https://electronjs.org/headers'
    )
  })

  it('exits 0 without running node-gyp when BIRDBRAIN_SKIP_NATIVE_REBUILD is 1', () => {
    const { status, stdout, ran } = rebuild({ BIRDBRAIN_SKIP_NATIVE_REBUILD: '1' })
    expect(status).toBe(0)
    expect(stdout).toBe('Skipping native rebuild (BIRDBRAIN_SKIP_NATIVE_REBUILD=1)\n')
    expect(ran).toBeNull()
  })

  // A tree with no better-sqlite3 to resolve: the check has to come before the resolve.
  it('skips before it resolves better-sqlite3', () => {
    expect(rebuild({}, ['electron']).status).not.toBe(0)
    expect(rebuild({ BIRDBRAIN_SKIP_NATIVE_REBUILD: '1' }, ['electron']).status).toBe(0)
  })

  it.each(['0', 'true', ''])('still rebuilds when the variable is %j', (value) => {
    expect(rebuild({ BIRDBRAIN_SKIP_NATIVE_REBUILD: value }).ran).toContain('rebuild')
  })
})

describe('action pins', () => {
  const PINNED = /^[\w.-]+\/[\w.-]+(?:\/[\w.-]+)*@[0-9a-f]{40} # v\d+\.\d+\.\d+$/
  const usesIn = (file: string): string[] =>
    linesOf(read(file)).flatMap((line) => line.match(/^\s*(?:- )?uses:\s*(.+?)\s*$/)?.[1] ?? [])

  it.each(FILES)('%s pins every action to a commit, or names a local action', (file) => {
    for (const reference of usesIn(file)) {
      if (reference.startsWith('./')) {
        expect(ACTION_NAMES.map((name) => `./${ACTIONS}/${name}`)).toContain(reference)
      } else {
        expect(reference).toMatch(PINNED)
      }
    }
  })

  // setup-apt-mirrors uses no action. Another file would read as empty only if the pattern
  // above stopped matching.
  it('finds the actions each file uses', () => {
    const empty = FILES.filter((file) => usesIn(file).length === 0)
    expect(empty).toEqual([actionFile('setup-apt-mirrors')])
  })

  it.each(FILES)('%s reads no stored secret', (file) => {
    expect(linesOf(read(file)).join('\n')).not.toMatch(/\bsecrets\./)
  })
})

describe('setup-ci-deps: the Electron version in the cache keys', () => {
  const NAME = 'Resolve pnpm store and Electron version'
  const lockfile = (...keys: string[]): string =>
    ["lockfileVersion: '9.0'", '', 'packages:', '', ...keys.flatMap((key) => [key, ''])].join('\n')

  // Runs the step in `cwd`, where it reads pnpm-lock.yaml, with a stand-in pnpm.
  const resolve = (cwd: string, need = 'true') => {
    const output = join(scratch(), 'github-output')
    writeFileSync(output, '')
    const { status, stderr } = runShell(scriptOf(depsSteps, NAME), COMPOSITE_SHELL, {
      cwd,
      bin: binDir({ pnpm: 'echo /stub/store' }),
      env: { GITHUB_OUTPUT: output, NEED_ELECTRON_VERSION: need }
    })
    return { status, stderr, output: readFileSync(output, 'utf8') }
  }

  const resolveFrom = (lock: string, need?: string) => {
    const cwd = scratch()
    writeFileSync(join(cwd, 'pnpm-lock.yaml'), lock)
    return resolve(cwd, need)
  }

  it('is asked for whenever a job wants the binary or the native rebuild', () => {
    expect(step(depsSteps, NAME).env).toEqual({
      NEED_ELECTRON_VERSION: "${{ inputs.electron == 'true' || inputs.native == 'true' }}"
    })
  })

  it('reads the one version the real lockfile installs', () => {
    const [, installed] =
      read('pnpm-lock.yaml').match(/^ {6}electron:\n {8}specifier: \S+\n {8}version: (\S+)$/m) ?? []
    expect(installed).toMatch(/^\d+\.\d+\.\d+$/)
    expect(resolve(ROOT)).toMatchObject({
      status: 0,
      output: `store=/stub/store\nelectron_version=${installed}\n`
    })
  })

  // The package and its snapshot name the same version, with or without quotes, and a snapshot
  // key that carries a peer suffix is not a second version.
  it('accepts one version named more than once', () => {
    const lock = lockfile(
      '  electron@45.7.0:',
      "  'electron@45.7.0':",
      '  electron@45.7.0(supports-color@8.1.1):'
    )
    expect(resolveFrom(lock).output).toBe('store=/stub/store\nelectron_version=45.7.0\n')
  })

  it('fails when the lockfile names no electron package', () => {
    const lock = lockfile(
      '  electron-builder@26.18.0:',
      "  '@ghostery/adblocker-electron@2.20.3':",
      "  '@electron-toolkit/utils@4.0.0(electron@45.7.0)':",
      '      electron: 45.7.0',
      '    electron@45.7.0:'
    )
    const { status, stderr, output } = resolveFrom(lock)
    expect(status).toBe(1)
    expect(stderr).toContain(
      '::error::Expected one electron version in pnpm-lock.yaml, found: none'
    )
    expect(output).not.toContain('electron_version')
  })

  it('fails when the lockfile names two electron versions', () => {
    const { status, stderr, output } = resolveFrom(
      lockfile('  electron@45.7.0:', '  electron@46.0.0:')
    )
    expect(status).toBe(1)
    expect(stderr).toContain('found: 45.7.0, 46.0.0')
    expect(output).not.toContain('electron_version')
  })

  it('fails when pnpm cannot name its store', () => {
    const { status } = runShell(scriptOf(depsSteps, NAME), COMPOSITE_SHELL, {
      bin: binDir({ pnpm: 'exit 1' }),
      env: { GITHUB_OUTPUT: join(scratch(), 'github-output'), NEED_ELECTRON_VERSION: 'false' }
    })
    expect(status).toBe(1)
  })

  it('leaves the lockfile unread for a job that wants neither', () => {
    expect(resolveFrom(lockfile(), 'false')).toMatchObject({
      status: 0,
      output: 'store=/stub/store\n'
    })
  })
})

describe('setup-ci-deps: the install', () => {
  const NAME = 'Install dependencies'
  const REPORT = [
    'printf "args=%s\\n" "$*"',
    'printf "electron=%s\\n" "${ELECTRON_SKIP_BINARY_DOWNLOAD-unset}"',
    'printf "native=%s\\n" "${BIRDBRAIN_SKIP_NATIVE_REBUILD-unset}"'
  ].join('\n')

  // What pnpm sees: its arguments and the two skip variables, `unset` when it has none.
  const install = (electron: string, native: string, carried: Record<string, string> = {}) => {
    const { status, stdout } = runShell(scriptOf(depsSteps, NAME), COMPOSITE_SHELL, {
      bin: binDir({ pnpm: REPORT }),
      env: { ...carried, WANT_ELECTRON: electron, WANT_NATIVE: native }
    })
    expect(status).toBe(0)
    return stdout
  }

  it('takes the two inputs as they were given', () => {
    expect(step(depsSteps, NAME).env).toEqual({
      WANT_ELECTRON: '${{ inputs.electron }}',
      WANT_NATIVE: '${{ inputs.native }}'
    })
  })

  // scripts/ensure-electron.mjs skips the download on any non-empty value, so "wanted" has to
  // mean the variable is absent, whatever the job carried in.
  it.each(['1', '0', 'false'])(
    'gives pnpm neither skip variable when both are wanted and the job carried %j',
    (carried) => {
      const env = { ELECTRON_SKIP_BINARY_DOWNLOAD: carried, BIRDBRAIN_SKIP_NATIVE_REBUILD: carried }
      expect(install('true', 'true', env)).toBe(
        'args=install --frozen-lockfile\nelectron=unset\nnative=unset\n'
      )
    }
  )

  it.each([
    ['true', 'true', 'electron=unset\nnative=unset\n'],
    ['true', 'false', 'electron=unset\nnative=1\n'],
    ['false', 'true', 'electron=1\nnative=unset\n'],
    ['false', 'false', 'electron=1\nnative=1\n'],
    ['', '', 'electron=1\nnative=1\n']
  ])('with electron %j and native %j, skips what was not asked for', (electron, native, seen) => {
    expect(install(electron, native)).toBe(`args=install --frozen-lockfile\n${seen}`)
  })

  it('names the Electron skip variable nowhere but in that script', () => {
    const mentions = (file: string): string[] =>
      linesOf(read(file)).flatMap((line) =>
        line.includes('ELECTRON_SKIP_BINARY_DOWNLOAD') ? line.trim() : []
      )
    expect(FILES.flatMap(mentions)).toEqual([
      'unset ELECTRON_SKIP_BINARY_DOWNLOAD',
      'export ELECTRON_SKIP_BINARY_DOWNLOAD=1'
    ])
  })
})

describe('setup-ci-deps: the caches', () => {
  const position = (name: string): number =>
    depsSteps.findIndex((candidate) => candidate.name === name)
  const CACHES = [
    { restore: 'Restore pnpm store', save: 'Save pnpm store', id: 'pnpm_cache' },
    {
      restore: 'Restore Electron binary cache',
      save: 'Save Electron binary cache',
      id: 'electron_cache'
    },
    {
      restore: 'Restore node-gyp headers cache',
      save: 'Save node-gyp headers cache',
      id: 'node_gyp_cache'
    }
  ]

  it.each(CACHES)('$restore comes before the install and $save after it', ({ restore, save }) => {
    expect(position(restore)).toBeGreaterThan(position('Resolve pnpm store and Electron version'))
    expect(position(restore)).toBeLessThan(position('Install dependencies'))
    expect(position(save)).toBeGreaterThan(position('Install dependencies'))
  })

  it.each(CACHES)('$save writes the path and key $restore looked up', ({ restore, save, id }) => {
    const restored = step(depsSteps, restore)
    expect(restored.id).toBe(id)
    expect(usesAction(restored, 'actions/cache/restore')).toBe(true)
    expect(usesAction(step(depsSteps, save), 'actions/cache/save')).toBe(true)
    expect(step(depsSteps, save).with).toEqual({
      path: restored.with.path,
      key: `\${{ steps.${id}.outputs.cache-primary-key }}`
    })
  })

  it('keys the pnpm store on the three files that decide an install', () => {
    const runner = 'pnpm-store-v1-${{ runner.os }}-${{ runner.arch }}-'
    expect(step(depsSteps, 'Restore pnpm store').with).toEqual({
      path: '${{ steps.meta.outputs.store }}',
      key: `${runner}\${{ hashFiles('pnpm-lock.yaml', 'pnpm-workspace.yaml', 'package.json') }}`,
      'restore-keys': runner
    })
  })

  it('saves the pnpm store only off pull requests, when asked and when the restore missed', () => {
    expect(conjuncts(step(depsSteps, 'Save pnpm store').if)).toEqual([
      "github.event_name != 'pull_request'",
      "inputs.save-pnpm-store == 'true'",
      "steps.pnpm_cache.outputs.cache-hit != 'true'"
    ])
  })

  it('keys the Electron binary and the node-gyp headers on the Electron version', () => {
    const suffix = '${{ runner.os }}-${{ runner.arch }}-${{ steps.meta.outputs.electron_version }}'
    expect(step(depsSteps, 'Restore Electron binary cache')).toMatchObject({
      if: "inputs.electron == 'true'",
      with: { path: '~/.cache/electron', key: `electron-v1-${suffix}` }
    })
    expect(step(depsSteps, 'Restore node-gyp headers cache')).toMatchObject({
      if: "inputs.native == 'true'",
      with: { path: '~/.cache/node-gyp', key: `node-gyp-v1-${suffix}` }
    })
  })

  it('saves the Electron binary and the node-gyp headers only off pull requests', () => {
    expect(conjuncts(step(depsSteps, 'Save Electron binary cache').if)).toEqual([
      "github.event_name != 'pull_request'",
      "inputs.electron == 'true'",
      "inputs.save-electron-cache == 'true'",
      "steps.electron_cache.outputs.cache-hit != 'true'"
    ])
    expect(conjuncts(step(depsSteps, 'Save node-gyp headers cache').if)).toEqual([
      "github.event_name != 'pull_request'",
      "inputs.native == 'true'",
      "inputs.save-electron-cache == 'true'",
      "steps.node_gyp_cache.outputs.cache-hit != 'true'"
    ])
  })

  // setup-node's own pnpm cache would save the store from every job that missed.
  it('leaves the store to those steps, not to setup-node', () => {
    const [node] = depsSteps.filter((candidate) => usesAction(candidate, 'actions/setup-node'))
    expect(node.with).toEqual({ 'node-version-file': '.nvmrc' })
  })

  it.each([
    ['lint', ci, { electron: 'false', native: 'false', 'save-pnpm-store': 'true' }],
    ['typecheck', ci, { electron: 'false', native: 'false' }],
    [
      'test-shard',
      ci,
      {
        electron: 'true',
        native: 'true',
        'save-electron-cache': "${{ matrix.shard == 1 && 'true' || 'false' }}"
      }
    ],
    ['launched-browser', ci, { electron: 'true', native: 'true' }],
    ['test', ci, { electron: 'false', native: 'false' }],
    ['build', ci, { electron: 'false', native: 'false' }],
    ['e2e', ci, { electron: 'false', native: 'false' }],
    ['e2e-shard', ci, { electron: 'true', native: 'true' }],
    ['probe', reliability, { electron: 'true', native: 'true' }]
  ])('job %s installs through the action', (id, jobs, inputs) => {
    const setups = job(id, jobs).steps.filter((candidate) => candidate.uses === SETUP_DEPS)
    expect(setups.map((setup) => setup.with)).toEqual([inputs])
  })
})

describe('setup-apt-mirrors', () => {
  const [prefer] = actionSteps('setup-apt-mirrors')
  const ARCHIVE = 'https://archive.ubuntu.com/ubuntu'
  const KERNEL = 'https://mirrors.edge.kernel.org/ubuntu'
  const PRINCETON = 'https://mirror.math.princeton.edu/pub/ubuntu'
  const AZURE = 'http://azure.archive.ubuntu.com/ubuntu'
  const STOCK = `${AZURE}/\tpriority:1\nhttps://security.ubuntu.com/ubuntu/\tpriority:2\n`
  const CONF = [
    'Acquire::Retries "3";',
    'Acquire::http::Timeout "5";',
    'Acquire::https::Timeout "5";',
    'Acquire::Languages "none";',
    'Acquire::IndexTargets::deb::DEP-11::DefaultEnabled "false";',
    'Acquire::IndexTargets::deb::CNF::DefaultEnabled "false";',
    ''
  ].join('\n')
  // Answers a probe when its URL, the last argument, is under a mirror named in LIVE.
  const CURL = [
    'printf "%s\\n" "$*" >> "$PROBES"',
    'for url; do :; done',
    'for mirror in $LIVE; do case "$url" in "$mirror"/*) exit 0 ;; esac; done',
    'exit 22'
  ].join('\n')

  // The step, pointed at a stand-in /etc and run with a curl that answers for `live`.
  const run = (live: string[], mirrorList = true) => {
    const root = scratch()
    const apt = join(root, 'etc/apt')
    const at = (name: string): string => join(apt, name)
    const text = (name: string): string | null =>
      existsSync(at(name)) ? readFileSync(at(name), 'utf8') : null
    mkdirSync(at('sources.list.d'), { recursive: true })
    mkdirSync(at('apt.conf.d'))
    writeFileSync(join(root, 'etc/os-release'), 'VERSION_CODENAME=noble\n')
    writeFileSync(at('sources.list'), `deb ${AZURE}/ noble main\n`)
    writeFileSync(at('sources.list.d/extra.list'), `deb ${AZURE}/ noble universe\n`)
    if (mirrorList) writeFileSync(at('apt-mirrors.txt'), STOCK)
    const probes = join(root, 'probes')
    const { status, stdout } = runShell(
      (prefer.run ?? '').replaceAll('/etc/', `${root}/etc/`),
      COMPOSITE_SHELL,
      {
        bin: binDir({ curl: CURL, sudo: 'exec "$@"' }),
        env: { RUNNER_TEMP: scratch(), PROBES: probes, LIVE: live.join(' ') }
      }
    )
    return {
      status,
      stdout,
      probes: readFileSync(probes, 'utf8'),
      mirrors: text('apt-mirrors.txt'),
      sources: [text('sources.list'), text('sources.list.d/extra.list')],
      conf: text('apt.conf.d/80-birdbrain-ci')
    }
  }

  it('probes each mirror over HTTPS for the release the runner is on', () => {
    expect(run([ARCHIVE, KERNEL, PRINCETON]).probes).toBe(
      [ARCHIVE, KERNEL, PRINCETON]
        .map((mirror) => `-fsI --max-time 4 ${mirror}/dists/noble/InRelease\n`)
        .join('')
    )
  })

  it('replaces the mirror list with the mirrors that answered, in order', () => {
    const { status, mirrors, sources, conf } = run([KERNEL, PRINCETON])
    expect(status).toBe(0)
    expect(mirrors).toBe(`${KERNEL}\tpriority:1\n${PRINCETON}\tpriority:2\n`)
    expect(sources).toEqual([`deb ${KERNEL}/ noble main\n`, `deb ${KERNEL}/ noble universe\n`])
    expect(conf).toBe(CONF)
  })

  it('keeps the stock list and warns when no mirror answers', () => {
    const { status, stdout, mirrors, sources, conf } = run([])
    expect(status).toBe(0)
    expect(stdout).toContain('::warning::No Ubuntu mirror answered over HTTPS')
    expect(mirrors).toBe(STOCK)
    expect(sources).toEqual([`deb ${AZURE}/ noble main\n`, `deb ${AZURE}/ noble universe\n`])
    expect(conf).toBe(CONF)
  })

  it('creates no mirror list on an image that has none', () => {
    const { status, mirrors, sources, conf } = run([ARCHIVE], false)
    expect(status).toBe(0)
    expect(mirrors).toBeNull()
    expect(sources).toEqual([`deb ${ARCHIVE}/ noble main\n`, `deb ${ARCHIVE}/ noble universe\n`])
    expect(conf).toBe(CONF)
  })
})

// The part of GitHub's expression language the job conditions use. Anything else throws, so a
// condition this cannot read fails its test and is never guessed at.
const evaluate = (expression: string, context: Record<string, string>): boolean => {
  const tokens = expression.match(/[()]|&&|\|\||[!=]=|!|'[^']*'|[A-Za-z_][\w.-]*/g) ?? []
  if (tokens.join('') !== expression.replace(/\s+/g, '')) {
    throw new Error(`cannot read the condition: ${expression}`)
  }
  let at = 0
  const take = (expected?: string): string => {
    const token = tokens[at++]
    if (token === undefined || (expected !== undefined && token !== expected)) {
      throw new Error(`unexpected ${token ?? 'end'} in: ${expression}`)
    }
    return token
  }
  const truthy = (value: string | boolean): boolean => value !== '' && value !== false
  const primary = (): string | boolean => {
    const token = take()
    if (token === '(') {
      const value = either()
      take(')')
      return value
    }
    if (token === '!') return !truthy(primary())
    if (token.startsWith("'")) return token.slice(1, -1)
    if (tokens[at] !== '(') return context[token] ?? ''
    take('(')
    take(')')
    if (token !== 'always') throw new Error(`no stand-in for ${token}()`)
    return true
  }
  const comparison = (): string | boolean => {
    const left = primary()
    if (tokens[at] !== '==' && tokens[at] !== '!=') return left
    const equal = take() === '=='
    return (left === primary()) === equal
  }
  const both = (): string | boolean => {
    let value = comparison()
    while (tokens[at] === '&&') {
      take()
      const right = comparison()
      value = truthy(value) && truthy(right)
    }
    return value
  }
  const either = (): string | boolean => {
    let value = both()
    while (tokens[at] === '||') {
      take()
      const right = both()
      value = truthy(value) || truthy(right)
    }
    return value
  }
  const result = either()
  if (at !== tokens.length) throw new Error(`unexpected ${tokens[at]} in: ${expression}`)
  return truthy(result)
}

// Whether GitHub starts a job. A condition that calls no status function gets an implicit
// success(), which is false once a job it needs did not succeed.
const starts = ({ condition, needs }: Job, context: Record<string, string>): boolean => {
  const callsStatus = /\b(always|cancelled|failure|success)\(\)/.test(condition)
  const needsMet = needs.every((id) => context[`needs.${id}.result`] === 'success')
  return (callsStatus || needsMet) && evaluate(condition, context)
}

const facts = (event: string, changes: string, run = '', code = ''): Record<string, string> => ({
  'github.event_name': event,
  'needs.changes.result': changes,
  'needs.changes.outputs.run': run,
  'needs.changes.outputs.code': code
})

const PAIRS = [
  { shard: 'test-shard', merge: 'test', waits: ['changes', 'test-shard', 'relay-browser'] },
  { shard: 'e2e-shard', merge: 'e2e', waits: ['changes', 'e2e-shard'] }
]

describe.each(PAIRS)('when $merge runs', ({ shard, merge, waits }) => {
  it.each([
    ['a push to main', facts('push', 'success', 'true'), true],
    ['a dispatched run on a tag', facts('workflow_dispatch', 'success', 'true'), true],
    ['a pull request that changes code', facts('pull_request', 'success', 'true', 'true'), true],
    ['a docs-only pull request', facts('pull_request', 'success', 'true', 'false'), false],
    ['a draft with no agent label', facts('pull_request', 'success', 'false'), false]
  ])(`on %s, ${shard} and ${merge} start or skip together`, (_name, context, expected) => {
    expect(starts(job(shard), context)).toBe(expected)
    const result = expected ? 'success' : 'skipped'
    expect(starts(job(merge), { ...context, [`needs.${shard}.result`]: result })).toBe(expected)
  })

  // The ruleset reads a skipped required job as a pass, so each of these has to start the job.
  it.each(['failure', 'cancelled', 'skipped'])(
    `starts ${merge} when changes ended as %s and ${shard} was skipped`,
    (changes) => {
      for (const event of ['pull_request', 'push']) {
        const context = facts(event, changes)
        expect(starts(job(shard), context)).toBe(false)
        expect(starts(job(merge), { ...context, [`needs.${shard}.result`]: 'skipped' })).toBe(true)
      }
    }
  )

  it.each(['failure', 'cancelled', 'skipped'])(
    `starts ${merge} when ${shard} ended as %s`,
    (result) => {
      const context = facts('pull_request', 'success', 'true', 'true')
      expect(starts(job(merge), { ...context, [`needs.${shard}.result`]: result })).toBe(true)
    }
  )

  it(`waits for changes and ${shard}`, () => {
    expect(job(merge).needs).toEqual(waits)
    expect(job(shard).needs).toEqual(['changes'])
  })

  it.each(['failure', 'cancelled', 'skipped'])(
    'fails in its first step when changes ended as %s',
    (changes) => {
      const [first] = job(merge).steps
      expect(first.if).toBe("needs.changes.result != 'success'")
      const script = (first.run ?? '').replaceAll('${{ needs.changes.result }}', changes)
      expect(runShell(script, WORKFLOW_SHELL)).toMatchObject({
        status: 1,
        stdout: `::error::changes job finished with result '${changes}'\n`
      })
    }
  )
})

describe('the jobs the ruleset requires', () => {
  it('keeps the job order the third-party notices test slices on', () => {
    expect([...ci.keys()]).toEqual([
      'changes',
      'adr-numbers',
      'lint',
      'typecheck',
      'test-shard',
      'relay-browser',
      'launched-browser',
      'test',
      'coverage-badge',
      'build',
      'e2e',
      'e2e-shard',
      'docs-build'
    ])
  })

  // The ruleset matches a check by its name, and a job's `name:` would replace the key.
  it.each(['lint', 'typecheck', 'test', 'build', 'e2e'])('reports %s under its key', (id) => {
    expect(job(id).keys.has('name')).toBe(false)
  })
})

// The ruleset requires `test` and not this job, so `test` is what stops a merge on it.
describe('the relay suite in a real browser', () => {
  const relay = job('relay-browser')

  it('starts whenever the unit test shards do', () => {
    const { condition, needs } = job('test-shard')
    expect(relay).toMatchObject({ condition, needs })
  })

  it('fetches the pinned browser, builds the Companion and then runs the suite', () => {
    const runs = relay.steps.map(({ run }) => run?.trim()).filter(Boolean)
    expect(runs.slice(-3)).toEqual([
      'node scripts/fetch-chrome-for-testing.mjs',
      'pnpm build:extension',
      'node scripts/test-real-browser.mjs tests/main/services/companionRelay/relayBrowser.test.ts'
    ])
  })

  it.each([
    ['success', 0],
    ['failure', 1],
    ['cancelled', 1],
    ['skipped', 1],
    ['', 1]
  ])('makes `test` end right when it ended as "%s"', (result, status) => {
    const verify = job('test').steps.find(({ name }) => name === 'Verify the relay suite passed')!
    expect(verify.if).toBe("always() && needs.changes.result == 'success'")
    const script = (verify.run ?? '').replaceAll('${{ needs.relay-browser.result }}', result)
    expect(runShell(script, WORKFLOW_SHELL).status).toBe(status)
  })
})

describe('every real-browser suite', () => {
  const launched = job('launched-browser')

  it('starts whenever the unit test shards do', () => {
    const { condition, needs } = job('test-shard')
    expect(launched).toMatchObject({ condition, needs })
  })

  // No file is named, so a suite added later runs without a change here. The verifier comes
  // first because captureKnownAnswer.test.ts leaves its check out, silently, when the program
  // is absent; the self-check fails when it is not at the path that suite reads.
  it('prepares what the suites need and then runs them all', () => {
    const runs = launched.steps.map(({ run }) => run?.trim()).filter(Boolean)
    expect(runs.slice(-6)).toEqual([
      'node scripts/fetch-chrome-for-testing.mjs',
      'pnpm build:extension',
      'pnpm build:verifier',
      'dist/verifier/birdbrain-verify --self-check',
      'sudo sysctl -w kernel.apparmor_restrict_unprivileged_userns=0',
      'pnpm test:real-browser'
    ])
    expect(launched.steps.flatMap((candidate) => candidate.if ?? [])).toEqual([])
  })

  it('keeps the sandbox on, lets no failure pass and names no environment', () => {
    const lines = [...launched.keys.values()].flatMap(({ value, body }) => [value, ...body])
    const text = lines.join('\n')
    expect(text).not.toContain('--no-sandbox')
    expect(text).not.toContain('continue-on-error')
    expect(launched.keys.has('continue-on-error')).toBe(false)
    expect(launched.keys.has('environment')).toBe(false)
    expect(launched.keys.has('timeout-minutes')).toBe(true)
    const [checkout] = launched.steps
    expect(usesAction(checkout, 'actions/checkout')).toBe(true)
    expect(checkout.with).toEqual({ 'persist-credentials': 'false' })
  })

  // The ruleset requires `test`, so waiting there would make this job required too. That is the
  // maintainer's choice. Dispatch's pre-pass waits for the job either way (dispatch/checks.sh).
  it('is waited for by no other job', () => {
    const waiting = [...ci].filter(([, { needs }]) => needs.includes('launched-browser'))
    expect(waiting.map(([id]) => id)).toEqual([])
  })
})

describe('the unit test shards', () => {
  const shard = job('test-shard')
  const merge = job('test')
  const VERIFY =
    "node scripts/ci/verify-shards.mjs --dir .vitest/blob --pattern 'blob-{i}-4.json' --count 4"

  it('runs four shards and lets each finish', () => {
    const strategy = (shard.keys.get('strategy')?.body ?? []).map((line) => line.trim())
    expect(strategy).toEqual(['fail-fast: false', 'matrix:', 'shard: [1, 2, 3, 4]'])
  })

  // The package script, not `pnpm exec`: a script run is what sets npm_package_version, which
  // resolveToolVersion() falls back on under the test harness.
  it('runs one shard through the coverage script, with a blob report', () => {
    const run = step(shard.steps, 'Run unit test shard')
    expect(run.run).toBe(
      'pnpm test:coverage --shard=${{ matrix.shard }}/4 --reporter=default --reporter=blob'
    )
    // The whole mapping: a lost BIRDBRAIN_REQUIRE_* flag turns a failure into a silent skip.
    expect(run.env).toEqual({
      BIRDBRAIN_REQUIRE_OPENSSL: '1',
      BIRDBRAIN_REQUIRE_VERIFIER_BINARY: '1',
      BIRDBRAIN_VITEST_SHARD: '1'
    })
    const { scripts } = JSON.parse(read('package.json')) as { scripts: Record<string, string> }
    expect(scripts['test:coverage']).toMatch(
      /cross-env ELECTRON_RUN_AS_NODE=1 electron \.\/node_modules\/vitest\/vitest\.mjs run --coverage$/
    )
  })

  // tests/verifier/binary.test.ts runs the built program, and any shard may hold that file.
  it('builds the verifier and runs its self-check before the tests, in every shard', () => {
    const last = shard.steps.filter(({ run }) => run !== undefined).slice(-3)
    expect(last.map(({ run }) => run)).toEqual([
      'pnpm build:verifier',
      'dist/verifier/birdbrain-verify --self-check',
      step(shard.steps, 'Run unit test shard').run
    ])
    expect(last.map((candidate) => candidate.if)).toEqual([undefined, undefined, undefined])
  })

  it('uploads the report, hidden directory included, unless the run was cancelled', () => {
    const upload = step(shard.steps, 'Upload shard report')
    expect(usesAction(upload, 'actions/upload-artifact')).toBe(true)
    expect(upload.if).toBe('${{ !cancelled() }}')
    expect(upload.with).toEqual({
      name: 'vitest-blob-${{ matrix.shard }}',
      path: '.vitest/blob/blob-${{ matrix.shard }}-4.json',
      'include-hidden-files': 'true',
      'if-no-files-found': 'error',
      'retention-days': '1'
    })
  })

  it('merges without the shard variable, which belongs to the shards alone', () => {
    const text = linesOf(read(CI_FILE)).join('\n')
    expect(text.split('BIRDBRAIN_VITEST_SHARD')).toHaveLength(2)
    expect(merge.steps.flatMap((candidate) => Object.keys(candidate.env))).toEqual(['BASE_REF'])
  })

  it('downloads every shard report into one directory, whatever failed before', () => {
    const download = step(merge.steps, 'Download shard reports')
    expect(usesAction(download, 'actions/download-artifact')).toBe(true)
    expect(download.if).toBe("always() && needs.changes.result == 'success'")
    expect(download.with).toEqual({
      pattern: 'vitest-blob-*',
      path: '.vitest/blob',
      'merge-multiple': 'true'
    })
  })

  it('checks that four reports arrived, merges them, then scores coverage', () => {
    const scripts = merge.steps.flatMap((candidate) => candidate.run ?? [])
    expect(scripts.slice(1)).toEqual([
      `${VERIFY} --check-files-only --label "unit test shards"`,
      'node ./node_modules/vitest/vitest.mjs run --merge-reports=.vitest/blob --coverage',
      'node scripts/coverage-badge.mjs measure >> "$GITHUB_OUTPUT"',
      'git fetch --no-tags origin "${BASE_REF}"\n' +
        'node scripts/diff-coverage.mjs --base "origin/${BASE_REF}"',
      expect.stringContaining('relay-browser finished'),
      `${VERIFY} --upstream "\${{ needs.test-shard.result }}" --label "unit test shards"`
    ])
  })

  it('ends on the shard result check, which runs whatever failed before it', () => {
    expect(merge.steps.at(-1)).toMatchObject({
      name: 'Verify shard results',
      if: "always() && needs.changes.result == 'success'"
    })
  })
})

describe('the E2E shards', () => {
  const shard = job('e2e-shard')
  const merge = job('e2e')

  it('runs five shards and lets each finish', () => {
    const strategy = (shard.keys.get('strategy')?.body ?? []).map((line) => line.trim())
    expect(strategy).toEqual(['fail-fast: false', 'matrix:', 'shard: [1, 2, 3, 4, 5]'])
  })

  it('runs one shard and uploads its report unless the run was cancelled', () => {
    expect(scriptOf(shard.steps, 'Run E2E shard')).toBe(
      'xvfb-run --auto-servernum node scripts/ci/e2e-shard.mjs --shard=${{ matrix.shard }}/5'
    )
    const upload = step(shard.steps, 'Upload shard report')
    expect(usesAction(upload, 'actions/upload-artifact')).toBe(true)
    expect(upload.if).toBe('${{ !cancelled() }}')
    expect(upload.with).toEqual({
      name: 'e2e-blob-${{ matrix.shard }}',
      path: 'blob-report/report-${{ matrix.shard }}.zip',
      'if-no-files-found': 'error',
      'retention-days': '1'
    })
  })

  it('downloads every shard report into one directory, whatever failed before', () => {
    const download = step(merge.steps, 'Download shard reports')
    expect(usesAction(download, 'actions/download-artifact')).toBe(true)
    expect(download.if).toBe("always() && needs.changes.result == 'success'")
    expect(download.with).toEqual({
      pattern: 'e2e-blob-*',
      path: 'blob-reports',
      'merge-multiple': 'true'
    })
  })

  it('merges what arrived, reports retries, then checks the shards and the merged report', () => {
    const after = merge.steps.slice(merge.steps.findIndex((s) => s.name === 'Merge shard reports'))
    expect(after.map((candidate) => [candidate.if, candidate.run])).toEqual([
      [
        "always() && needs.changes.result == 'success'",
        'if [ -d blob-reports ] && [ -n "$(ls -A blob-reports 2>/dev/null)" ]; then\n' +
          '  npx playwright merge-reports --config playwright.config.ts ./blob-reports\n' +
          'fi'
      ],
      [
        "always() && needs.changes.result == 'success'",
        'node scripts/e2e-flaky-summary.mjs test-results/e2e-results.json'
      ],
      [
        "always() && needs.changes.result == 'success'",
        "node scripts/ci/verify-shards.mjs --dir blob-reports --pattern 'report-{i}.zip'" +
          ' --count 5 --upstream "${{ needs.e2e-shard.result }}"' +
          ' --playwright-json test-results/e2e-results.json --label "E2E shards"'
      ]
    ])
  })

  // `null` is a run where the download made no directory at all.
  it('skips the merge, without failing, when no report arrived', () => {
    const playwright = join(scratch(), 'npx-ran')
    const merged = (reports: string[] | null) => {
      const cwd = scratch()
      if (reports) mkdirSync(join(cwd, 'blob-reports'))
      for (const name of reports ?? []) writeFileSync(join(cwd, 'blob-reports', name), '')
      const { status } = runShell(scriptOf(merge.steps, 'Merge shard reports'), WORKFLOW_SHELL, {
        cwd,
        bin: binDir({ npx: `printf "%s\\n" "$*" >> "${playwright}"` })
      })
      return status
    }
    expect(merged(null)).toBe(0)
    expect(merged([])).toBe(0)
    expect(existsSync(playwright)).toBe(false)
    expect(merged(['report-1.zip'])).toBe(0)
    expect(readFileSync(playwright, 'utf8')).toBe(
      'playwright merge-reports --config playwright.config.ts ./blob-reports\n'
    )
  })
})

describe('the runtime libraries the E2E shards install in the background', () => {
  const { steps } = job('e2e-shard')
  const START = 'Start installing runtime libraries'
  const FINISH = 'Finish installing runtime libraries'
  const PACKAGES =
    'libgtk-3-0 libnotify4 libnss3 libxss1 libasound2t64 libxtst6 xauth libgbm1 libsecret-1-0'
  // apt, standing in for sudo: logs its arguments and fails the command named in FAIL.
  const SUDO = [
    'printf "%s\\n" "$*" >> "$CALLS"',
    'echo "apt output for $2"',
    'if [ "$2" = "$FAIL" ]; then exit 100; fi'
  ].join('\n')
  // A wait of 200 short sleeps for the tests that start apt, and of none for the one that
  // never does.
  const WAIT = { seq: 'i=0; while [ $i -lt 200 ]; do echo $i; i=$((i + 1)); done' }
  const SLEEP = 'PATH=/usr/bin:/bin exec sleep 0.05'

  const install = (fail: string) => {
    const temp = scratch()
    const calls = join(temp, 'calls')
    const bin = binDir({ ...WAIT, sudo: SUDO, sleep: SLEEP })
    const env = { RUNNER_TEMP: temp, CALLS: calls, FAIL: fail }
    const started = runShell(scriptOf(steps, START), WORKFLOW_SHELL, { bin, env })
    const finished = runShell(scriptOf(steps, FINISH), WORKFLOW_SHELL, { bin, env })
    return { started, finished, calls: readFileSync(calls, 'utf8') }
  }

  it('updates, installs the libraries, and ends on the status apt gave', () => {
    const { started, finished, calls } = install('')
    expect(started).toMatchObject({ status: 0, stdout: '' })
    expect(calls).toBe(`apt-get update\napt-get install -y --no-install-recommends ${PACKAGES}\n`)
    expect(finished).toMatchObject({
      status: 0,
      stdout: 'apt output for update\napt output for install\n'
    })
  })

  it.each(['update', 'install'])('fails the finishing step when apt-get %s failed', (command) => {
    const { started, finished } = install(command)
    expect(started.status).toBe(0)
    expect(finished.status).toBe(100)
    expect(finished.stdout).toContain(`apt output for ${command}\n`)
  })

  it('fails the finishing step when apt left no status', () => {
    const temp = scratch()
    writeFileSync(join(temp, 'apt.log'), 'still downloading\n')
    const finished = runShell(scriptOf(steps, FINISH), WORKFLOW_SHELL, {
      bin: binDir({ seq: 'echo 1; echo 2', sleep: 'exit 0' }),
      env: { RUNNER_TEMP: temp }
    })
    expect(finished).toMatchObject({
      status: 1,
      stdout: 'still downloading\n::error::apt did not finish within 280s\n'
    })
  })

  // 280 one-second waits end inside the step's five minutes, so the step reports for itself.
  it('waits no longer than the step is allowed to run', () => {
    expect(scriptOf(steps, FINISH)).toContain('for _ in $(seq 280); do')
    expect(step(steps, FINISH).timeout).toBe('5')
  })

  it('starts apt after the mirrors are set and finishes it before the specs run', () => {
    const order = steps.map((candidate) => candidate.name ?? candidate.uses)
    expect(order.slice(1, 8)).toEqual([
      './.github/actions/setup-apt-mirrors',
      START,
      SETUP_DEPS,
      'Build app',
      FINISH,
      'Run E2E shard',
      'Upload shard report'
    ])
  })
})

describe('the native toolchain check', () => {
  const TOOLS = ['gcc', 'g++', 'make', 'python3', 'openssl']
  const CHECKS = [
    { name: 'Verify native toolchain and openssl', steps: job('test-shard').steps, tools: TOOLS },
    {
      name: 'Verify native toolchain',
      steps: job('probe', reliability).steps,
      tools: TOOLS.slice(0, 4)
    }
  ]
  const cases = CHECKS.flatMap(({ name, steps, tools }) =>
    tools.map((missing) => ({ name, steps, tools, missing }))
  )

  // The stand-ins are the whole PATH, so a tool that is left out is missing.
  const check = (name: string, steps: Step[], present: string[]) =>
    runShell(scriptOf(steps, name), WORKFLOW_SHELL, {
      bin: binDir(Object.fromEntries(present.map((command) => [command, 'echo "$0 $*"']))),
      only: true
    })

  it.each(CHECKS)('$name passes on an image that has every tool', ({ name, steps, tools }) => {
    expect(check(name, steps, tools).status).toBe(0)
  })

  it.each(cases)('$name fails when $missing is missing', ({ name, steps, tools, missing }) => {
    const { status, stdout, stderr } = check(
      name,
      steps,
      tools.filter((present) => present !== missing)
    )
    expect(status).not.toBe(0)
    expect(stdout + stderr).toContain(missing)
  })

  it('installs nothing from apt before the unit tests or the probe', () => {
    for (const { steps } of CHECKS) {
      expect(steps.flatMap((candidate) => candidate.run ?? []).join('\n')).not.toContain('apt-get')
    }
  })
})

describe('checkout credentials', () => {
  const checkouts = [...ci, ...reliability].flatMap(([id, { steps }]) =>
    steps
      .filter((candidate) => usesAction(candidate, 'actions/checkout'))
      .map((checkout) => ({ id, persist: checkout.with['persist-credentials'], checkout }))
  )

  it('finds a checkout in every job that has steps to run on the tree', () => {
    expect(checkouts.map(({ id }) => id)).toEqual([...ci.keys(), 'probe'])
  })

  // `changes` and `test` run `git fetch` against a private repository, which needs the token.
  it('leaves the token in place only where a later step fetches', () => {
    expect(checkouts.filter(({ persist }) => persist !== 'false').map(({ id }) => id)).toEqual([
      'changes',
      'test'
    ])
    expect(job('test').steps.find((s) => usesAction(s, 'actions/checkout'))?.with).toEqual({
      'fetch-depth': '0'
    })
  })
})

describe('.github/dependabot.yml', () => {
  const updates = mapping(linesOf(read('.github/dependabot.yml')), 0).get('updates')
  const [actions] = sequence(updates?.body ?? [], 2)
    .map((item) => mapping(item, 4))
    .filter((entry) => scalar(entry.get('package-ecosystem')) === 'github-actions')

  // Dependabot reads a composite action's pins only when its directory is listed.
  it('lists the workflows and every composite action for the github-actions updates', () => {
    const listed = (actions.get('directories')?.body ?? []).flatMap((line) =>
      line.trim() ? unquote(line.trim().replace(/^- /, '')) : []
    )
    expect(listed.sort()).toEqual(['/', ...ACTION_NAMES.map((name) => `/${ACTIONS}/${name}`)])
    expect(actions.has('directory')).toBe(false)
  })
})
