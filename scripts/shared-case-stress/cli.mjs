#!/usr/bin/env node
// Stress test for Shared Cases: several copies of the built app share one Case, act at the same
// moment, get killed mid-sync, and must all end up holding the same thing.
//
// Started by hand only. It calls no model, files nothing, and reads no real profile
// (docs/adr/0029-measure-before-expanding-agent-automation.md). How to run it and read the result:
// "Shared Case stress test" in docs/agents/testing.md.

import { build } from 'esbuild'
import { existsSync, rmSync } from 'node:fs'
import { mkdir, mkdtemp, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { AppCopy } from './app.mjs'
import { parseArgs, USAGE } from './lib/args.mjs'
import { stress } from './lib/run.mjs'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..')

async function buildVerifier(outfile) {
  await build({
    entryPoints: [join(ROOT, 'src', 'verifier', 'cli.ts')],
    outfile,
    bundle: true,
    platform: 'node',
    format: 'cjs',
    target: 'node20',
    logLevel: 'warning',
    alias: { '@shared': join(ROOT, 'src', 'shared') }
  })
}

function printReport({ problems, counts, idleEntries, idleRounds, copies, memoryMb, selfTest }) {
  for (const { code, captures, notes, pins, entries } of copies)
    console.log(`  ${code}: ${captures} captures, ${notes} notes, ${pins} pins, ${entries} entries`)
  console.log(`  actions: ${JSON.stringify(counts)}`)
  console.log(`  memory per copy, MB: ${memoryMb.join(', ')}`)
  if (selfTest !== 'not run') console.log(`  self-test: ${selfTest}`)
  if (idleEntries > 0)
    console.log(
      `  note: ${idleRounds} sync rounds with nothing to fetch still signed ${idleEntries} ` +
        'entries. Known, #2769; not counted as a problem.'
    )
  console.log(problems.length === 0 ? 'No problems found.' : `${problems.length} problem(s):`)
  for (const problem of problems) console.log(`  - ${problem}`)
}

async function main() {
  const options = parseArgs(process.argv.slice(2))
  if (options.help) {
    console.log(USAGE)
    return 0
  }
  if (!existsSync(join(ROOT, 'out', 'main', 'index.js')))
    throw new Error('there is no built app: run `pnpm build` first')

  const started = Date.now()
  const seconds = () => Number(((Date.now() - started) / 1000).toFixed(1))
  const log = (text) => console.log(`[${seconds()}s] ${text}`)
  const workDir = await mkdtemp(join(tmpdir(), 'birdbrain-stress-'))
  // On 'exit' rather than in a finally: Playwright answers Ctrl-C by ending the apps and the
  // process, and the profiles must not outlive that either.
  let keep = true
  process.once('SIGINT', () => (keep = options.keep))
  process.on('exit', () => {
    if (!keep) rmSync(workDir, { recursive: true, force: true })
  })

  const bridge = join(workDir, 'bridge')
  const verifier = join(workDir, 'verifier.cjs')
  await Promise.all([mkdir(bridge), buildVerifier(verifier)])

  const steps = []
  const trouble = []
  const copies = Array.from(
    { length: options.copies },
    (_, i) =>
      new AppCopy({
        code: `${String.fromCharCode(65 + i)}X`,
        root: ROOT,
        workDir,
        bridge,
        verifier,
        onTrouble: (text) => trouble.push(text)
      })
  )
  log(`seed ${options.seed}, profiles in ${workDir}`)

  let result
  let failure
  let memoryMb = []
  try {
    await Promise.all(copies.map(async (copy) => (await copy.prepare(), copy.start())))
    result = await stress({
      copies,
      options,
      log,
      record: (entry) => steps.push({ at: seconds(), ...entry })
    })
    memoryMb = await Promise.all(copies.map((copy) => copy.memoryMb()))
  } catch (error) {
    failure = error
  } finally {
    await Promise.all(copies.map((copy) => copy.close()))
  }

  const problems = [...(result?.problems ?? []), ...trouble]
  const report = {
    ...result,
    options,
    problems,
    failure: failure && String(failure.stack ?? failure),
    seconds: seconds(),
    memoryMb,
    steps
  }
  const outDir = options.out
    ? resolve(options.out)
    : await mkdtemp(join(tmpdir(), 'stress-report-'))
  await mkdir(outDir, { recursive: true })
  const reportFile = join(outDir, 'report.json')
  await writeFile(reportFile, JSON.stringify(report, null, 2))

  if (result) printReport(report)
  console.log(`Report: ${reportFile}`)
  keep = options.keep || failure !== undefined || problems.length > 0
  if (keep) console.log(`Profiles kept in ${workDir}`)
  if (failure) throw failure
  return problems.length === 0 ? 0 : 1
}

try {
  process.exitCode = await main()
} catch (error) {
  console.error(`The stress test did not finish: ${error.message}`)
  process.exitCode = 2
}
