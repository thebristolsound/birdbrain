// Runs one duration-weighted shard of the Playwright suite and writes its blob report.
//
// Playwright's own `--shard` splits by test count, so the few specs that take over a minute
// end up together. This picks the shard's spec files from the recorded durations in
// e2e-shard-weights.json (scripts/ci/shard-plan.mjs) and hands them to Playwright one by one.
//
// Usage: node scripts/ci/e2e-shard.mjs --shard <index>/<count>
//          [--e2e-dir <dir>] [--weights <path>] [--dry-run] [--json]
//   --dry-run  print the shard's plan and stop before running Playwright
//   --json     print the plan as one JSON object, not as text
//   The blob report is written to blob-report/report-<index>.zip.

import { spawn as nodeSpawn } from 'node:child_process'
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { parseShardFlag, planShards } from './shard-plan.mjs'

const DEFAULT_E2E_DIR = 'e2e'
const DEFAULT_WEIGHTS = 'scripts/ci/e2e-shard-weights.json'

// The median of the recorded specs, for a spec added since the recording.
export const UNRECORDED_E2E_SECONDS = 7.4

// Playwright's default testMatch.
const SPEC_FILE = /\.(?:spec|test)\.[cm]?[jt]sx?$/

const VALUE_FLAGS = { '--shard': 'shard', '--e2e-dir': 'e2eDir', '--weights': 'weights' }
const SWITCHES = { '--dry-run': 'dryRun', '--json': 'json' }

const parseArgs = (argv) => {
  const args = { e2eDir: DEFAULT_E2E_DIR, weights: DEFAULT_WEIGHTS, dryRun: false, json: false }
  for (let i = 0; i < argv.length; i += 1) {
    const [name, inline] = argv[i].split(/=(.*)/s)
    if (SWITCHES[name] && inline === undefined) {
      args[SWITCHES[name]] = true
      continue
    }
    const key = VALUE_FLAGS[name]
    if (!key) throw new Error(`unknown argument "${argv[i]}"`)
    const value = inline ?? argv[(i += 1)]
    if (value === undefined) throw new Error(`${name} needs a value`)
    args[key] = value
  }
  return args
}

// Spec files under `e2eDir`, as sorted paths from `cwd` with forward slashes. The walk
// follows Playwright's own: it skips node_modules, and a symlink is neither a file nor a
// directory to it.
export const discoverSpecs = (cwd, e2eDir) => {
  const specs = []
  const visit = (rel) => {
    for (const entry of readdirSync(join(cwd, rel), { withFileTypes: true })) {
      const path = `${rel}/${entry.name}`
      if (entry.isDirectory() && entry.name !== 'node_modules') visit(path)
      else if (entry.isFile() && SPEC_FILE.test(entry.name)) specs.push(path)
    }
  }
  const root = e2eDir.split('\\').join('/').replace(/^\.\//, '').replace(/\/+$/, '')
  if (existsSync(join(cwd, root))) visit(root)
  return specs.sort()
}

// Playwright reads a file argument as a case-insensitive regex tested anywhere in the path,
// so `e2e/recapture.spec.ts` would also run a spec named `my-recapture.spec.ts`. An argument
// of the form /.../ is taken as a regex literal instead, which lets this anchor both ends
// and keep the match case-sensitive. The `/` characters inside it are escaped so the literal
// has one opening and one closing slash.
export const toPlaywrightLocationPattern = (cwd, relPath) => {
  const absolute = resolve(cwd, relPath).split('\\').join('/')
  return `/^${absolute.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&')}$/`
}

const readWeights = (path) => {
  if (!existsSync(path)) throw new Error(`the weights file ${path} is missing`)
  const weights = JSON.parse(readFileSync(path, 'utf8'))
  if (weights === null || typeof weights !== 'object' || Array.isArray(weights)) {
    throw new Error(`the weights file ${path} must hold an object of path to seconds`)
  }
  return weights
}

const planFor = (args, cwd) => {
  const { index, count } = parseShardFlag(args.shard)
  const specs = discoverSpecs(cwd, args.e2eDir)
  // An empty selection would make Playwright run the whole suite, since no file argument
  // means every file. Both empty cases stop here.
  if (specs.length === 0) throw new Error(`no spec files under ${args.e2eDir}`)
  const { shards, loads } = planShards(specs, readWeights(resolve(cwd, args.weights)), {
    count,
    defaultWeight: UNRECORDED_E2E_SECONDS
  })
  const selected = shards[index - 1]
  if (selected.length === 0) {
    throw new Error(`shard ${index}/${count} holds no spec: ${specs.length} specs were found`)
  }
  return {
    index,
    count,
    seconds: Math.round(loads[index - 1] * 10) / 10,
    specs: selected,
    patterns: selected.map((spec) => toPlaywrightLocationPattern(cwd, spec))
  }
}

// The package's entry point under Node, which is what node_modules/.bin/playwright runs. The
// .bin shim is a .cmd file on Windows, which only starts through a shell, and a shell would
// parse the `^`, `|` and `$` in the patterns.
const PLAYWRIGHT_CLI = join('node_modules', '@playwright', 'test', 'cli.js')

const runPlaywright = (plan, { cwd, env, spawn, execPath }) =>
  new Promise((done) => {
    const child = spawn(
      execPath,
      [PLAYWRIGHT_CLI, 'test', '--reporter=list,blob', ...plan.patterns],
      {
        cwd,
        stdio: 'inherit',
        env: { ...env, PLAYWRIGHT_BLOB_OUTPUT_NAME: `report-${plan.index}.zip` }
      }
    )
    child.on('error', (error) =>
      done({ code: 1, error: `cannot start Playwright: ${error.message}` })
    )
    // A null code means a signal ended the run, which is a failure.
    child.on('close', (code) => done({ code: code ?? 1 }))
  })

export const run = async (
  argv,
  {
    cwd = process.cwd(),
    env = process.env,
    spawn = nodeSpawn,
    execPath = process.execPath,
    stdout = console.log,
    stderr = console.error
  } = {}
) => {
  let args
  let plan
  try {
    args = parseArgs(argv)
    plan = planFor(args, cwd)
  } catch (error) {
    stderr(`::error::e2e-shard: ${error.message}`)
    return 1
  }
  if (args.json) stdout(JSON.stringify(plan))
  else {
    stdout(
      `E2E shard ${plan.index}/${plan.count}: ${plan.specs.length} specs, ` +
        `${plan.seconds} s recorded`
    )
    for (const spec of plan.specs) stdout(`  ${spec}`)
  }
  if (args.dryRun) return 0

  const { code, error } = await runPlaywright(plan, { cwd, env, spawn, execPath })
  if (error) stderr(`::error::e2e-shard: ${error}`)
  return code
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exitCode = await run(process.argv.slice(2))
}
