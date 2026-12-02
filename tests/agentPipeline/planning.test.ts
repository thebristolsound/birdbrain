import { describe, expect, it } from 'vitest'
// @ts-expect-error - local script has no declarations
import { collectPlanning, validatePlanning } from '../../scripts/agent-pipeline/planning.mjs'

const issue = (number: number) => ({
  number,
  state: 'open',
  title: 'Fix capture',
  body: 'Keep intent',
  assignees: [],
  updated_at: '2026-12-01T00:00:00Z'
})
const fixture =
  (dependencies: unknown = [], labels = ['ready-for-agent']) =>
  (args: string[]) => {
    const path = args[0]
    if (path.includes('/pulls?')) return []
    if (path.includes('/issues?')) return [issue(1)]
    if (path.endsWith('/issues/1')) return issue(1)
    if (path.includes('/labels?')) return labels.map((name) => ({ name }))
    if (path.includes('/comments?')) return []
    if (path.includes('/blocked_by?')) return dependencies
    throw new Error(`unexpected read: ${path}`)
  }
describe('read-only queue planning', () => {
  it('collects live eligibility and validates bounded, cited reports', () => {
    const snapshot = collectPlanning(fixture())
    expect(snapshot.queue.map((row: { number: number }) => row.number)).toEqual([1])
    const report = {
      schemaVersion: 1,
      inputDigest: snapshot.digest,
      queue: [
        {
          number: 1,
          reason: 'Ready',
          size: 'One module',
          evidenceRisk: 'Unknown',
          unknowns: 'None seen',
          sources: ['https://github.com/thebristolsound/birdbrain/issues/1']
        }
      ],
      triage: []
    }
    expect(validatePlanning(report, snapshot, collectPlanning(fixture()))).toBe(report)
    expect(() => validatePlanning(report, snapshot, { digest: 'changed' })).toThrow('stale')
    expect(() =>
      validatePlanning({ ...report, queue: [...report.queue, ...report.queue] }, snapshot, snapshot)
    ).toThrow('duplicate')
    expect(() =>
      validatePlanning(
        { ...report, queue: [{ ...report.queue[0], sources: [] }] },
        snapshot,
        snapshot
      )
    ).toThrow('cited')
  })
  it('excludes queued, claimed, assigned, process and blocked work', () => {
    for (const label of ['queued', 'agent-wip', 'process']) {
      expect(collectPlanning(fixture([], ['ready-for-agent', label])).queue).toEqual([])
    }
    expect(collectPlanning(fixture([{ state: 'open' }])).queue).toEqual([])
    const base = fixture()
    for (const mutation of ['assigned', 'pull']) {
      const read = (args: string[]) => {
        if (mutation === 'assigned' && args[0].endsWith('/issues/1'))
          return { ...issue(1), assignees: [{}] }
        if (mutation === 'pull' && args[0].includes('/pulls?'))
          return [{ head: { ref: 'agent/1-fix' } }]
        return base(args)
      }
      expect(collectPlanning(read).queue).toEqual([])
    }
  })
  it('keeps triage separate and fails on unknown dependencies or truncated lists', () => {
    expect(collectPlanning(fixture([], ['needs-triage'])).triage).toHaveLength(1)
    expect(() => collectPlanning(fixture(null))).toThrow('incomplete')
    expect(() => collectPlanning(fixture([{ state: 'unknown' }]))).toThrow('unknown dependency')
    expect(() => collectPlanning(() => Array(100).fill(issue(1)))).toThrow('pagination ceiling')
  })
})
