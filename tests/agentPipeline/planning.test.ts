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
  it('rejects missing and corrupted input snapshots before accepting an empty report', () => {
    const report = { schemaVersion: 1, queue: [], triage: [] }
    expect(() => validatePlanning(report, {}, {})).toThrow('incomplete planning snapshot')
    const snapshot = collectPlanning(fixture())
    const identified = { ...report, inputDigest: snapshot.digest }
    expect(() => validatePlanning(identified, snapshot, {})).toThrow('incomplete planning snapshot')
    expect(() => validatePlanning(identified, { ...snapshot, queue: [] }, snapshot)).toThrow(
      'snapshot digest'
    )
  })
  it('does not collect blocked work as model input', () => {
    const base = fixture([{ state: 'open' }])
    const read = (args: string[]) => {
      if (args[0].endsWith('/issues/1')) return { ...issue(1), body: 'x'.repeat(1024 * 1024 + 1) }
      if (args[0].includes('/comments?')) throw new Error('blocked comments fetched')
      return base(args)
    }
    expect(collectPlanning(read).queue).toEqual([])
  })
  it('uses listing leads without fetching unrelated conversations', () => {
    const base = fixture()
    const read = (args: string[]) => {
      if (args[0].includes('/issues?')) return [{ ...issue(1), labels: [] }]
      if (args[0].includes('/issues/1')) throw new Error('unrelated conversation fetched')
      return base(args)
    }
    expect(collectPlanning(read).queue).toEqual([])
  })
  it('refuses oversized conversations and ambiguous readiness', () => {
    const base = fixture()
    expect(() =>
      collectPlanning((args: string[]) =>
        args[0].includes('/comments?') ? [{ body: 'x'.repeat(1024 * 1024 + 1) }] : base(args)
      )
    ).toThrow('byte ceiling')
    const mixed = collectPlanning(fixture([], ['ready-for-agent', 'needs-triage']))
    expect(mixed.queue).toEqual([])
    expect(mixed.triage).toHaveLength(1)
  })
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
    expect(() =>
      validatePlanning(report, snapshot, collectPlanning(fixture([], ['needs-triage'])))
    ).toThrow('stale')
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
