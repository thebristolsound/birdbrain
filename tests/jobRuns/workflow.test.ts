import { readFileSync, readdirSync } from 'fs'
import { join } from 'path'
import { describe, expect, it } from 'vitest'
// @ts-expect-error - build script with no type declarations; the tsconfigs exclude scripts/
import { nthFireAfter } from '../../scripts/job-runs/lib/cron.mjs'
// @ts-expect-error - build script with no type declarations; the tsconfigs exclude scripts/
import { scheduledWorkflows } from '../../scripts/job-runs/lib/jobs.mjs'

// The workflow holds no stored credential, runs nothing from a pull request and can write
// only issues (ADR-0072). These pin the properties that make that true.
const ROOT = join(__dirname, '..', '..')
const FOLDER = join(ROOT, '.github', 'workflows')
const workflow = readFileSync(join(FOLDER, 'job-runs.yml'), 'utf8')
const code = workflow
  .split('\n')
  .filter((line) => line.trim() !== '' && !line.trim().startsWith('#'))
  .join('\n')

describe('job-runs.yml', () => {
  it('starts on a schedule or by hand, and a manual run defaults to a dry run', () => {
    const on = code.slice(code.indexOf('\non:\n'), code.indexOf('\npermissions:\n'))
    expect(on.match(/^ {2}\S.*$/gm)).toEqual(['  schedule:', '  workflow_dispatch:'])
    expect(on).toContain('default: true')
  })

  it('asks for exactly the permissions it uses', () => {
    expect(code).toContain(
      '\npermissions:\n  actions: read\n  contents: read\n  issues: write\nconcurrency:'
    )
    expect(code.match(/permissions:/g)).toHaveLength(1)
  })

  it('names no stored secret and no environment', () => {
    expect(workflow).not.toMatch(/\bsecrets\.|^\s*environment:/m)
  })

  it('pins its actions, keeps the token out of the tree and installs nothing', () => {
    const uses = code.match(/uses: .*/g) ?? []
    expect(uses).toHaveLength(2)
    for (const line of uses) expect(line).toMatch(/@[0-9a-f]{40} # v\d/)
    expect(code).toContain('persist-credentials: false')
    expect(code).not.toMatch(/pnpm|npm install|npx/)
  })

  it('runs one fixed command and writes only on a schedule, or by hand on main unticked', () => {
    expect(code.match(/run: .*/g)).toEqual(['run: node scripts/job-runs/cli.mjs'])
    expect(code).toContain(
      "DRY_RUN: ${{ (github.event_name == 'workflow_dispatch' && inputs.dry_run) || github.ref != 'refs/heads/main' }}"
    )
  })

  it('is on the list the Health workflow watches', () => {
    const check = readFileSync(join(ROOT, '.github', 'scripts', 'health', 'check.sh'), 'utf8')
    expect(/^WORKFLOWS=\(([^)]*)\)$/m.exec(check)?.[1].split(/\s+/)).toContain('job-runs.yml')
  })

  it('can read the schedule of every workflow in the repository', () => {
    const jobs: { file: string; crons: string[] }[] = scheduledWorkflows(FOLDER)
    const expected = readdirSync(FOLDER).filter((file) =>
      /^\s*- cron:/m.test(readFileSync(join(FOLDER, file), 'utf8'))
    )
    expect(jobs.map((job) => job.file)).toEqual(expected.sort())
    for (const job of jobs) expect(nthFireAfter(job.crons, Date.now(), 3)).toBeGreaterThan(0)
  })
})
