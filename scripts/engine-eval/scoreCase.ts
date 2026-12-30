/** Scores an engine on the built Case and writes the report (engine plan, E17, E18 and E21). */

import { app, net } from 'electron'
import { spawnSync } from 'child_process'
import { cpSync, readFileSync, rmSync, writeFileSync } from 'fs'
import { cpus, release, type } from 'os'
import { join, relative } from 'path'
import { defaultCaptureStore } from '@main/services/captureStore'
import { closeDatabase, getDb } from '@main/services/db/core'
import type { InvestigationView } from '@shared/investigation'
import { openProfile } from '../retrieval-eval/caseBuild'
import { answerKey } from './answerKey'
import { LAUNCHER_ARGS, type EvalArgs } from './args'
import {
  CASE_FILE,
  OPERATOR_NAME,
  OUT_DIR,
  PROFILE_DIR,
  VARIANTS,
  type CaseRecord
} from './caseRecord'
import { controls, type Control } from './controls'
import { compareRuns } from './determinism'
import { timed, type EvalEngine, type RunCost } from './engine'
import { gate, type Finding } from './gate'
import type { RunKey } from './inquiries'
import { keyEngine } from './keyEngine'
import { guarded } from './networkGuard'
import type { PageId } from './planted'
import { problemsOf, renderReport, type ControlReport, type EvalReport } from './report'
import { spanResolver, type SpanResolver } from './resolver'
import { scoreRun, type RunScore } from './score'
import { seedOf } from './seed'

const SECOND_FILE = join(OUT_DIR, 'second-run.json')
const REPORT_FILE = join(OUT_DIR, 'report.md')
const REPORT_DATA_FILE = join(OUT_DIR, 'report.json')

interface EngineRun {
  view: InvestigationView
  /** What the guard recorded while the engine ran. */
  attempts: string[]
  cost: RunCost
}

interface SecondRun {
  pid: number
  profile: string
  runs: Record<RunKey, EngineRun>
}

type Judge = (
  run: RunKey,
  result: EngineRun,
  resolve: SpanResolver
) => { score: RunScore; findings: Finding[] }

const copyDir = (name: string): string => join(OUT_DIR, 'copies', name)

function log(message: string): void {
  process.stdout.write(`[engine-eval] ${message}\n`)
}

function readCase({ variant }: EvalArgs): CaseRecord {
  const record = JSON.parse(readFileSync(CASE_FILE, 'utf-8')) as CaseRecord
  if (record.variant !== variant) {
    throw new Error(`The built Case is variant ${record.variant}, not ${variant}`)
  }
  return record
}

/** Opens a fresh copy of the built profile, so the built one stays as the build left it. */
async function openCopy(name: string): Promise<void> {
  const dir = copyDir(name)
  closeDatabase()
  rmSync(dir, { recursive: true, force: true })
  cpSync(PROFILE_DIR, dir, { recursive: true })
  await openProfile({ dir, operatorName: OPERATOR_NAME, fresh: false })
}

async function runOne(engine: EvalEngine, record: CaseRecord, run: RunKey): Promise<EngineRun> {
  const { value, attempts } = await guarded(join(OUT_DIR, `network-${process.pid}.json`), () =>
    timed(() => engine(record.runs[run]))
  )
  return { view: value.value, cost: value.cost, attempts }
}

async function runAll(engine: EvalEngine, record: CaseRecord): Promise<Record<RunKey, EngineRun>> {
  const results: Partial<Record<RunKey, EngineRun>> = {}
  for (const run of Object.keys(record.runs) as RunKey[]) {
    results[run] = await runOne(engine, record, run)
  }
  return results as Record<RunKey, EngineRun>
}

/** What a `second-run` process does: every run once more, on a copy of its own. */
export async function secondRun(args: EvalArgs): Promise<void> {
  const record = readCase(args)
  await openCopy('second')
  const runs = await runAll(keyEngine(VARIANTS[args.variant], record), record)
  closeDatabase()
  const second: SecondRun = { pid: process.pid, profile: copyDir('second'), runs }
  writeFileSync(SECOND_FILE, JSON.stringify(second))
}

function startSecondRun({ variant, engine }: EvalArgs): SecondRun {
  // A second run that fails must not leave the last one's results to compare with.
  rmSync(SECOND_FILE, { force: true })
  const passed = [`--variant=${variant}`, `--engine=${engine}`, '--eval-phase=second-run']
  const args = [
    app.getAppPath(),
    ...process.argv.filter((a) => LAUNCHER_ARGS.includes(a)),
    ...passed
  ]
  const { status, error } = spawnSync(process.execPath, args, { stdio: 'inherit' })
  if (error ?? status !== 0) throw error ?? new Error(`The second run exited with status ${status}`)
  const second = JSON.parse(readFileSync(SECOND_FILE, 'utf-8')) as SecondRun
  rmSync(SECOND_FILE)
  return second
}

/** Removes the last report, which would otherwise outlive a command that fails. */
export function clearReport(): void {
  for (const file of [REPORT_FILE, REPORT_DATA_FILE]) rmSync(file, { force: true })
}

export async function scoreCase(args: EvalArgs): Promise<void> {
  const record = readCase(args)
  const variant = VARIANTS[args.variant]
  const key = answerKey(variant)
  const seed = seedOf(variant)
  const engine = keyEngine(variant, record)

  const judge: Judge = (run, { view, attempts }, resolve) => {
    const score = scoreRun({ run, view, key, built: record, notRead: seed.notRead, resolve })
    const { pages } = record
    const { withheld } = seed
    return { score, findings: gate({ view, pages, withheld, spans: score.spans, attempts }) }
  }

  const second = startSecondRun(args)
  await openCopy('first')
  const resolve = spanResolver(defaultCaptureStore, record.caseId)
  const first = await runAll(engine, record)
  const runs = Object.fromEntries(
    (Object.keys(first) as RunKey[]).map((run) => {
      const { score, findings } = judge(run, first[run], resolve)
      const again = second.runs[run]
      const report: EvalReport['runs'][RunKey] = {
        score,
        findings: [
          ...findings,
          ...again.attempts.map((detail): Finding => ({
            clause: 'network-request',
            detail: `second run: ${detail}`
          }))
        ],
        determinism: compareRuns(first[run].view, again.view),
        cost: first[run].cost
      }
      return [run, report]
    })
  ) as EvalReport['runs']

  const electronFetch = (url: string): Promise<unknown> => net.fetch(url)
  const checked: ControlReport[] = []
  for (const control of controls({ engine, variant, built: record, electronFetch })) {
    checked.push(await check(control, record, judge))
  }
  const sqlite = getDb().prepare('SELECT sqlite_version() AS v').get() as { v: string }
  closeDatabase()
  rmSync(copyDir('control'), { recursive: true, force: true })

  const { captures, fillers, buildSeconds, fieldBuilds, holders } = record
  const report: EvalReport = {
    generatedAt: new Date().toISOString(),
    engine: args.engine,
    variant: args.variant,
    machine: {
      cpu: cpus()[0]?.model ?? 'unknown',
      os: `${type()} ${release()}`,
      node: process.versions.node,
      electron: process.versions.electron,
      sqlite: sqlite.v
    },
    built: { captures, fillers, buildSeconds, fieldBuilds, holders },
    processes: {
      first: { pid: process.pid, profile: relative(process.cwd(), copyDir('first')) },
      second: { pid: second.pid, profile: relative(process.cwd(), second.profile) }
    },
    runs,
    controls: checked
  }
  writeFileSync(REPORT_DATA_FILE, `${JSON.stringify(report, null, 2)}\n`)
  writeFileSync(REPORT_FILE, renderReport(report))
  log(`wrote ${REPORT_FILE}`)
  const problems = problemsOf(report)
  for (const problem of problems) log(problem)
  if (problems.length > 0) throw new Error(`the evaluation found ${problems.length} problems`)
  log(`passed: the gate holds, and each of the ${checked.length} controls fails it`)
}

/** Runs one control on a copy of the Case of its own, with the control's changes made to it. */
async function check(control: Control, record: CaseRecord, judge: Judge): Promise<ControlReport> {
  const { id, breaks, clause, runs, engine, changed } = control
  await openCopy('control')
  for (const extension of changed ? (['mhtml', 'txt'] as const) : []) {
    const { exhibitId } = record.pages[changed![extension]]
    flipOneBit(defaultCaptureStore.artifactPaths(record.caseId, exhibitId, extension).abs)
  }
  const resolve = spanResolver(defaultCaptureStore, record.caseId)
  const findings: Finding[] = []
  const failing = new Set<PageId | null>()
  for (const run of runs) {
    const judged = judge(run, await runOne(engine, record, run), resolve)
    findings.push(...judged.findings)
    for (const { page } of judged.score.spans.unresolved) failing.add(page)
  }
  const pages = changed && { changed: Object.values(changed), failing: [...failing] }
  return { id, breaks, clause, runs, findings, ...(pages && { pages }) }
}

function flipOneBit(path: string): void {
  const bytes = readFileSync(path)
  bytes[bytes.length >> 1] ^= 1
  writeFileSync(path, bytes)
}
