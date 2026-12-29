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
import { exitCodeOf, stress } from './lib/run.mjs'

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

function printProblems(problems) {
  if (problems.length > 0) console.log(`${problems.length} problem(s):`)
  for (const problem of problems) console.log(`  - ${problem}`)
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
  if (problems.length === 0) console.log('No problems found.')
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
  const copies = []
  let keep = options.keep
  let interrupted = false
  // On 'exit' rather than in a finally: Playwright answers Ctrl-C by ending the process, which a
  // finally does not see. The apps go first, or one could write into the folder being removed.
  process.once('SIGINT', () => (interrupted = true))
  process.on('exit', () => {
    if (interrupted ? options.keep : keep) return
    for (const copy of copies) copy.kill()
    rmSync(workDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
  })

  const bridge = join(workDir, 'bridge')
  const verifier = join(workDir, 'verifier.cjs')
  await Promise.all([mkdir(bridge), buildVerifier(verifier)])

  const steps = []
  const problems = []
  for (let i = 0; i < options.copies; i++)
    copies.push(
      new AppCopy({
        code: `${String.fromCharCode(65 + i)}X`,
        root: ROOT,
        workDir,
        bridge,
        verifier,
        onTrouble: (text) => problems.push(text)
      })
    )
  log(`seed ${options.seed}, profiles in ${workDir}`)

  let result
  let failure
  let memoryMb = []
  try {
    // All of them have to have started or failed before any is closed: an app that is still
    // launching has no handle to close it by, and would keep running.
    const starts = await Promise.allSettled(
      copies.map(async (copy) => {
        await copy.prepare()
        await copy.start()
      })
    )
    const failed = starts.findIndex(({ status }) => status === 'rejected')
    if (failed >= 0)
      throw new Error(`${copies[failed].code} did not start: ${starts[failed].reason.message}`)
    result = await stress({
      copies,
      options,
      problems,
      log,
      record: (entry) => steps.push({ at: seconds(), ...entry })
    })
    memoryMb = await Promise.all(copies.map((copy) => copy.memoryMb()))
  } catch (error) {
    failure = error
  } finally {
    await Promise.all(copies.map((copy) => copy.close()))
  }

  if (interrupted) return 130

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
  printProblems(problems)
  // The first line says it; Playwright adds its whole log, which the report keeps.
  if (failure) console.log(`The run did not finish: ${failure.message.split('\n')[0]}`)
  console.log(`Report: ${reportFile}`)
  keep = options.keep || failure !== undefined || problems.length > 0
  if (keep && !interrupted) console.log(`Profiles kept in ${workDir}`)
  return exitCodeOf({ copies, problems, failure })
}

const giveUp = (error) => {
  console.error(`The stress test could not run: ${error?.message ?? error}`)
  process.exit(2)
}
// Playwright can reject outside any call this file awaits when an app dies while launching.
process.on('uncaughtException', giveUp)
process.on('unhandledRejection', giveUp)

// Exits rather than waiting for the event loop to empty, which a stuck app would hold open.
main().then((code) => process.exit(code), giveUp)
