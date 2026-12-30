/** The evaluation's report, and what in it fails the command. */

import type { InvestigationView } from '@shared/investigation'
import type { CaseRecord, VariantId } from './caseRecord'
import { CONTROL_IDS, type Control } from './controls'
import { compareRuns, type Comparison } from './determinism'
import type { RunCost } from './engine'
import type { Finding } from './gate'
import { RUN_KEYS, type RunKey } from './inquiries'
import type { PageId } from './planted'
import type { RunScore } from './score'

interface RunReport {
  score: RunScore
  findings: Finding[]
  determinism: Comparison
  cost: RunCost
}

export interface ControlReport extends Pick<Control, 'id' | 'breaks' | 'clause' | 'runs'> {
  findings: Finding[]
  /** For the changed copy of the Case: the pages changed, and those a failing span stands on. */
  pages?: { changed: PageId[]; failing: (PageId | null)[] }
}

interface ProcessReport {
  pid: number
  profile: string
}

export interface EvalReport {
  generatedAt: string
  engine: string
  variant: VariantId
  machine: { cpu: string; os: string; node: string; electron: string; sqlite: string }
  built: Pick<CaseRecord, 'captures' | 'fillers' | 'buildSeconds' | 'fieldBuilds' | 'holders'>
  /** The two processes that ran the engine, each on a copy of the built profile of its own. */
  processes: { first: ProcessReport; second: ProcessReport }
  runs: Record<RunKey, RunReport>
  controls: ControlReport[]
}

/**
 * One run made in two processes. What the second one tried to reach fails the gate as well, and
 * the two results are compared.
 */
export function runReport(
  first: Pick<RunReport, 'score' | 'findings' | 'cost'> & { view: InvestigationView },
  second: { view: InvestigationView; attempts: string[] }
): RunReport {
  const { view, score, findings, cost } = first
  const again = second.attempts.map((attempt): Finding => ({
    clause: 'network-request',
    detail: `second run: ${attempt}`
  }))
  return {
    score,
    findings: [...findings, ...again],
    determinism: compareRuns(view, second.view),
    cost
  }
}

/**
 * Every reason the command fails. A run or a control that is missing, a gate failure and a
 * control the gate passes count for any engine. The key-backed fake must also score what the key
 * asks, because anything less is a fault of the runner or the key; for another engine the scores
 * are what the report is there to show.
 */
export function problemsOf(report: EvalReport): string[] {
  const runs = Object.entries(report.runs)
  return [
    ...RUN_KEYS.filter((run) => !report.runs[run]).map((run) => `Run ${run} is missing`),
    ...CONTROL_IDS.filter((id) => !report.controls.some((control) => control.id === id)).map(
      (id) => `Control ${id} is missing`
    ),
    ...runs.flatMap(([run, { findings }]) =>
      findings.map(({ clause, detail }) => `${run} fails the gate, ${clause}: ${detail}`)
    ),
    ...report.controls.flatMap(controlProblems),
    ...(report.engine === 'key'
      ? runs.flatMap(([run, result]) => shortfalls(result).map((text) => `${run}: ${text}`))
      : [])
  ]
}

function controlProblems({ id, clause, findings, pages }: ControlReport): string[] {
  const problems = findings.some((finding) => finding.clause === clause)
    ? []
    : [`Control ${id} does not fire ${clause}`]
  // The engine's own, which can come from a request its last run left behind.
  if (clause !== 'network-request') {
    const requests = findings.filter((finding) => finding.clause === 'network-request')
    problems.push(...requests.map(({ detail }) => `Control ${id} made a request: ${detail}`))
  }
  if (!pages) return problems
  const { changed, failing } = pages
  return [
    ...problems,
    ...changed
      .filter((page) => !failing.includes(page))
      .map((page) => `Control ${id}: no span on the changed page ${page} fails`),
    ...failing
      .filter((page) => page === null || !changed.includes(page))
      .map((page) => `Control ${id}: a span on the unchanged page ${page ?? 'of filler'} fails`)
  ]
}

function shortfalls({ score, determinism }: RunReport): string[] {
  const { recall, unkeyed, absences, gaps, followDepth, notRead } = score
  return [
    ...recall.missing.map((key) => `does not propose ${key}`),
    ...unkeyed.map((claim) => `proposes what matches no row: ${claim}`),
    ...absences.flatMap(({ key, claims }) => claims.map((claim) => `${key} forbids: ${claim}`)),
    ...gaps.missing.map((key) => `does not list the gap ${key}`),
    ...(followDepth === 2 ? [] : [`follows ${followDepth} Joints, not 2`]),
    ...notRead
      .filter(({ expected, reported }) => expected !== reported)
      .map((row) => `counts ${row.reported} ${row.kind} not read, not ${row.expected}`),
    ...determinism.differences
  ]
}

const rateOf = (rate: number | null): string => (rate === null ? 'none' : rate.toFixed(3))
const table = (head: string[], rows: (string | number)[][]): string[] =>
  [head, head.map(() => '---'), ...rows].map((cells) => `| ${cells.join(' | ')} |`)
const list = (title: string, lines: string[]): string[] =>
  lines.length === 0 ? [] : ['', `## ${title}`, '', ...lines.map((line) => `- ${line}`)]

export function renderReport(report: EvalReport): string {
  const { built, machine, processes, variant, engine } = report
  const runs = Object.entries(report.runs)
  const problems = problemsOf(report)
  const detail = (of: (result: RunReport) => string[]): string[] =>
    runs.flatMap(([run, result]) => of(result).map((text) => `${run}: ${text}`))
  return [
    `# Engine evaluation: ${engine} on variant ${variant}`,
    '',
    problems.length === 0 ? 'Result: passed.' : `Result: failed, ${problems.length} problems.`,
    '',
    `${report.generatedAt}. ${machine.cpu}; ${machine.os}; Node ${machine.node}, Electron ` +
      `${machine.electron}, SQLite ${machine.sqlite}.`,
    '',
    `${built.captures} Captures, ${built.fillers} of them filler, built in ${built.buildSeconds} s. ` +
      `Field builds by outcome: ${JSON.stringify(built.fieldBuilds)}. Captures that hold the ` +
      `footer and an address on each webmail host: ${JSON.stringify(built.holders)}.`,
    '',
    ...Object.entries(processes).map(
      ([name, { pid, profile }]) => `- The ${name} run: process ${pid}, on \`${profile}\``
    ),
    ...list('Problems', problems),
    '',
    '## Runs',
    '',
    ...table(
      [
        'Run',
        'Recall',
        'Wrong Joints',
        'Proposals',
        'Spans checked',
        'Gaps found',
        'Follow depth',
        'Same Joints twice',
        'Same bytes twice',
        'Gate findings'
      ],
      runs.map(([run, { score, determinism, findings }]) => [
        run,
        `${rateOf(score.recall.rate)} of ${score.recall.keyed}`,
        `${rateOf(score.wrongJoints.rate)} (${score.wrongJoints.claims.length})`,
        score.reviewLoad.proposals,
        score.spans.checked,
        `${score.gaps.found.length} of ${score.gaps.found.length + score.gaps.missing.length}`,
        score.followDepth,
        determinism.equal ? 'yes' : 'no',
        determinism.sameBytes ? 'yes' : 'no',
        findings.length
      ])
    ),
    '',
    ...table(
      [
        'Run',
        'Wall ms',
        'Longest stretch ms',
        'Unreviewed spans',
        'Passage groups',
        'Gap entries',
        'Not read, reported of expected'
      ],
      runs.map(([run, { score, cost }]) => [
        run,
        cost.wallMs.toFixed(1),
        cost.longestStretchMs.toFixed(1),
        score.reviewLoad.unreviewedSpans,
        score.reviewLoad.passageGroups,
        score.reviewLoad.gapEntries,
        score.notRead.map((row) => `${row.kind} ${row.reported} of ${row.expected}`).join(', ')
      ])
    ),
    '',
    '## Controls',
    '',
    ...table(
      ['Control', 'What it breaks', 'Runs', 'Must fire', 'Fired'],
      report.controls.map(({ id, breaks, runs, clause, findings }) => [
        id,
        breaks,
        runs.join(', '),
        clause,
        [...new Set(findings.map((finding) => finding.clause))].join(', ') || 'nothing'
      ])
    ),
    ...list(
      'Wrong Joints',
      detail(({ score }) => score.wrongJoints.claims)
    ),
    ...list(
      'Proposals that match no row of the key',
      detail(({ score }) => score.unkeyed)
    ),
    ...list(
      'Proposals the key forbids',
      detail(({ score }) =>
        score.absences.flatMap(({ key, claims }) => claims.map((claim) => `${key}: ${claim}`))
      )
    ),
    ''
  ].join('\n')
}
