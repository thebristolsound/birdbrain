import { readFileSync } from 'fs'
import { join } from 'path'
import { describe, expect, it } from 'vitest'

// The workflow holds no stored credential, runs nothing from a pull request and can
// write only issues (ADR-0066). These pin the properties that make that true.
const ROOT = join(__dirname, '..', '..')
const workflow = readFileSync(join(ROOT, '.github', 'workflows', 'roadmap-status.yml'), 'utf8')
const lines = workflow.split('\n')

// The lines of one top-level block, without its header and without comments.
const block = (name: string) => {
  const start = lines.indexOf(`${name}:`)
  if (start === -1) throw new Error(`no top-level ${name}: block`)
  const end = lines.findIndex((line, index) => index > start && /^[^\s#]/.test(line))
  return lines
    .slice(start + 1, end === -1 ? undefined : end)
    .filter((line) => line.trim() !== '' && !line.trim().startsWith('#'))
}

const code = lines.filter((line) => !line.trim().startsWith('#'))

describe('roadmap-status.yml', () => {
  it('starts on a schedule, on issue events or by hand, never from a pull request', () => {
    const triggers = block('on')
      .filter((line) => /^ {2}\S/.test(line))
      .map((line) => line.trim())
    expect(triggers).toEqual(['schedule:', 'issues:', 'workflow_dispatch:'])
    expect(code.join('\n')).not.toMatch(/pull_request|issue_comment|workflow_run/)
  })

  it('names its issue event types, so a new type GitHub adds does not start a run', () => {
    expect(block('on')).toContain(
      '    types: [opened, closed, reopened, labeled, unlabeled, status_changed]'
    )
  })

  it('leaves out the edited type, which every rewrite of the status issue would send', () => {
    const types = block('on').find((line) => line.trim().startsWith('types:')) ?? ''
    expect(types).not.toMatch(/\bedited\b/)
  })

  it('defaults a manual run to a dry run', () => {
    const inputs = block('on').join('\n')
    expect(inputs).toContain('dry_run:')
    expect(inputs).toContain('type: boolean')
    expect(inputs).toContain('default: true')
  })

  it('asks for exactly the three permissions it uses, and can write only issues', () => {
    expect(block('permissions').map((line) => line.trim())).toEqual([
      'contents: read',
      'issues: write',
      'pull-requests: read'
    ])
  })

  it('names no stored secret anywhere, comments included, and no environment', () => {
    expect(workflow).not.toMatch(/\bsecrets\./)
    expect(workflow).not.toMatch(/^\s*environment:/m)
  })

  it('never cancels a run in progress, and keeps scheduled runs in a group of their own', () => {
    // An issue event must not cancel a waiting scheduled run: the Health workflow counts a
    // cancelled scheduled run towards its failure streak.
    expect(block('concurrency').map((line) => line.trim())).toEqual([
      'group: roadmap-status-${{ github.event_name }}',
      'cancel-in-progress: false'
    ])
  })

  it('is on the list the Health workflow watches for a failure streak', () => {
    const check = readFileSync(join(ROOT, '.github', 'scripts', 'health', 'check.sh'), 'utf8')
    const watched = /^WORKFLOWS=\(([^)]*)\)$/m.exec(check)?.[1].split(/\s+/) ?? []
    expect(watched).toContain('roadmap-status.yml')
  })

  it('pins every action to a full commit', () => {
    const uses = code.filter((line) => /^\s*-?\s*uses:/.test(line))
    expect(uses.length).toBe(2)
    for (const line of uses) expect(line).toMatch(/uses: [\w./-]+@[0-9a-f]{40} # v\d/)
  })

  it('checks out without leaving the token in the working tree', () => {
    expect(workflow).toContain('persist-credentials: false')
  })

  it('installs no package', () => {
    expect(code.join('\n')).not.toMatch(/pnpm|npm install|npx/)
  })

  it('pins the DRY_RUN expression: false on a schedule or event, or by hand on main unticked', () => {
    expect(workflow).toContain(
      "DRY_RUN: ${{ (github.event_name == 'workflow_dispatch' && inputs.dry_run) || github.ref != 'refs/heads/main' }}"
    )
  })

  it('passes every expression through env, never into a run: script', () => {
    const scripts = code.filter((line) => /^\s*-?\s*run:/.test(line))
    expect(scripts).toEqual(['        run: node scripts/roadmap/cli.mjs --markdown --publish'])
  })

  it('gives the tool the workflow token', () => {
    expect(workflow).toContain('GH_TOKEN: ${{ github.token }}')
  })
})
