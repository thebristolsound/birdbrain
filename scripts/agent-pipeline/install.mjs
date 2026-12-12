import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { exportSnapshot } from './snapshot.mjs'
import { DEFAULT_STATE } from './jobs.mjs'
import { CODEX_VERSION } from './model.mjs'

const HERE = dirname(fileURLToPath(import.meta.url))
const SOURCE = resolve(HERE, '../..')
const command = (file, args, cwd = SOURCE) =>
  execFileSync(file, args, { cwd, encoding: 'utf8' }).trim()

// mise's `codex` follows `latest`, which moves on every upgrade and stops the controller.
export const pinnedCodex = (run = command) =>
  join(run('mise', ['where', `codex@${CODEX_VERSION}`]), 'bin', 'codex')

export function timerUnits({ repository, release, node, codexHome, path }) {
  for (const value of [repository, release, node, codexHome, path])
    if (typeof value !== 'string' || !/^\/[\w/.:+-]+$/.test(value))
      throw new Error('scheduler paths require absolute paths without whitespace or specifiers')
  return Object.fromEntries(
    [
      ['plan', 'Mon'],
      ['replay', 'Tue']
    ].flatMap(([action, day]) => {
      const name = `birdbrain-pipeline-${action}`
      return [
        [
          `${name}.service`,
          `[Unit]\nDescription=Birdbrain bounded ${action} controller\n\n[Service]\nType=oneshot\nWorkingDirectory=${repository}\nEnvironment=PATH=${path}\nEnvironment=CODEX_HOME=${codexHome}\nExecStart=${node} ${release}/scripts/agent-pipeline/jobs.mjs ${action}\nUMask=0077\nRestart=no\nKillMode=control-group\nTimeoutStartSec=2h\n`
        ],
        [
          `${name}.timer`,
          `[Unit]\nDescription=Birdbrain weekly ${action}\n\n[Timer]\nOnCalendar=${day} *-*-* 09:00:00 America/Los_Angeles\nPersistent=true\nUnit=${name}.service\n\n[Install]\nWantedBy=timers.target\n`
        ]
      ]
    })
  )
}

export async function install(repository) {
  if (process.versions.node.split('.')[0] !== '24') throw new Error('installer requires Node 24')
  repository = resolve(repository)
  if (command('git', ['-C', repository, 'branch', '--show-current']) !== 'main')
    throw new Error('scheduler data repository must be the stable main checkout')
  if (command('git', ['status', '--porcelain'])) throw new Error('commit controller changes first')
  const revision = command('git', ['rev-parse', 'HEAD'])
  const verification = readFileSync(join(SOURCE, '.preflight/verification.md'), 'utf8')
  if (!verification.startsWith(`<!-- preflight v1 sha=${revision} status=pass -->`))
    throw new Error('a green full preflight at this exact controller revision is required')
  const baselines = [1, 2].map((n) =>
    JSON.parse(readFileSync(join(SOURCE, `.preflight/pipeline-baseline-${n}.json`), 'utf8'))
  )
  if (
    baselines[0].until === baselines[1].until ||
    baselines.some(
      (record) =>
        !Number.isFinite(Date.parse(record.since)) ||
        !Number.isFinite(Date.parse(record.until)) ||
        Date.parse(record.since) >= Date.parse(record.until) ||
        !Array.isArray(record.metrics) ||
        !record.metrics.some(
          (metric) => metric.id === 'agent-merges' && Number.isFinite(metric.value)
        )
    )
  )
    throw new Error('two measured, dated pipeline baselines are required')
  const release = join(homedir(), '.local/share/birdbrain-agent-pipeline/releases', revision)
  if (existsSync(release)) throw new Error('release already exists; inspect it before reinstalling')
  mkdirSync(dirname(release), { recursive: true, mode: 0o700 })
  exportSnapshot(SOURCE, revision, release)
  const node = process.execPath
  const codex = pinnedCodex()
  const mise = command('which', ['mise'])
  const codexHome = process.env.CODEX_HOME ?? join(homedir(), '.codex')
  const path = [
    ...new Set([dirname(node), dirname(codex), dirname(mise), '/usr/local/bin', '/usr/bin', '/bin'])
  ].join(':')
  // Probe the exported controller, not the mutable worktree that supplied it.
  command(
    node,
    [join(release, 'scripts/agent-pipeline/jobs.mjs'), 'probe', DEFAULT_STATE],
    repository
  )
  const units = timerUnits({ repository, release, node, codexHome, path })
  const target = join(homedir(), '.config/systemd/user')
  mkdirSync(target, { recursive: true })
  const existing = Object.keys(units).filter((name) => existsSync(join(target, name)))
  if (existing.length)
    throw new Error('pipeline units already exist; inspect before replacing them')
  for (const [name, body] of Object.entries(units))
    writeFileSync(join(target, name), body, { flag: 'wx', mode: 0o600 })
  command('systemd-analyze', [
    '--user',
    'verify',
    ...Object.keys(units).map((name) => join(target, name))
  ])
  command('systemctl', ['--user', 'daemon-reload'])
  command('systemctl', [
    '--user',
    'enable',
    '--now',
    'birdbrain-pipeline-plan.timer',
    'birdbrain-pipeline-replay.timer'
  ])
  const manifest = {
    schemaVersion: 1,
    revision,
    repository,
    release,
    units: Object.keys(units),
    enabledAt: new Date().toISOString()
  }
  writeFileSync(
    join(DEFAULT_STATE, 'installation.json'),
    JSON.stringify(manifest, null, 2) + '\n',
    { mode: 0o600 }
  )
  return manifest
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [repository] = process.argv.slice(2)
  if (!repository) throw new Error('usage: install.mjs <stable-main-checkout>')
  console.log(JSON.stringify(await install(repository)))
}
