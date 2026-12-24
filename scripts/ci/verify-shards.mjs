// Fails a merge job unless every shard delivered its report and the shard jobs passed.
//
// A merge job runs with `always()`, so a shard that failed, was cancelled or never uploaded
// does not stop it by itself. Without this check a merge over three of four blobs would
// report three quarters of the suite as the whole of it.
//
// Usage: node scripts/ci/verify-shards.mjs --dir <dir> --pattern <name with {i}> --count <n>
//          [--upstream <result>] [--check-files-only] [--playwright-json <path>] [--label <name>]
//   --upstream          the shard job's `needs.<job>.result`; anything but "success" fails
//   --check-files-only  check the report files alone, before the merge has run
//   --playwright-json   the merged Playwright JSON report, which must hold tests and no failure

import { pathToFileURL } from 'node:url'
import { verifyShardArtifacts } from './shard-plan.mjs'

const VALUE_FLAGS = {
  '--dir': 'dir',
  '--pattern': 'pattern',
  '--count': 'count',
  '--upstream': 'upstreamResult',
  '--playwright-json': 'playwrightJsonPath',
  '--label': 'label'
}

// A value flag takes `--name value` or `--name=value`. An empty value is kept as given: an
// unset `needs.<job>.result` arrives as `--upstream ""` and has to reach the verifier as empty.
const parseArgs = (argv) => {
  const args = { label: 'shards', checkFilesOnly: false }
  for (let i = 0; i < argv.length; i += 1) {
    const [name, inline] = argv[i].split(/=(.*)/s)
    if (name === '--check-files-only' && inline === undefined) {
      args.checkFilesOnly = true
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

// A workflow command ends at a newline, and `%` starts an escape in its message.
const escapeData = (text) => text.replace(/%/g, '%25').replace(/\r/g, '%0D').replace(/\n/g, '%0A')

export const run = (argv, { stdout = console.log } = {}) => {
  let args
  try {
    args = parseArgs(argv)
  } catch (error) {
    stdout(`::error::${escapeData(`verify-shards: ${error.message}`)}`)
    return 1
  }
  const { label, count, ...options } = args
  // Number('') is 0 and Number(undefined) is NaN; neither is a shard count, so both fail.
  const result = verifyShardArtifacts({ ...options, count: Number(count) })
  if (!result.ok) {
    for (const error of result.errors) stdout(`::error::${escapeData(`${label}: ${error}`)}`)
    return 1
  }
  const checked = args.checkFilesOnly ? 'report files present' : 'reports present and jobs passed'
  stdout(`${label}: ${result.files.length} of ${result.files.length} ${checked}`)
  return 0
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exitCode = run(process.argv.slice(2))
}
