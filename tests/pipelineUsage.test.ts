import { describe, expect, it } from 'vitest'
// @ts-expect-error - local script has no declarations
import { main, summarizeUsage } from '../scripts/pipeline-usage.mjs'

const task = (id: string, cost: unknown) => ({
  id,
  source: `run:${id}`,
  mergedAt: '2026-12-01T00:00:00Z',
  cost
})
const ledger = (tasks: unknown[]) => ({ schemaVersion: 1, currency: 'USD', tasks })

describe('local task usage accounting', () => {
  it('averages only a complete cohort of reported task costs', () => {
    expect(
      summarizeUsage(
        ledger([task('a', { kind: 'reported', usd: 2 }), task('b', { kind: 'reported', usd: 4 })])
      )
    ).toMatchObject({ reportedCostUsd: 6, reportedCostPerMergedTaskUsd: 3 })
  })
  it('keeps estimates and unknowns separate rather than filling them with zero', () => {
    expect(
      summarizeUsage(ledger([task('a', { kind: 'estimated', usd: 5 }), task('b', null)]))
    ).toMatchObject({
      reportedCostUsd: null,
      reportedCostPerMergedTaskUsd: null,
      estimatedCostUsd: 5,
      unknownCostTasks: 1
    })
    expect(
      summarizeUsage(ledger([{ ...task('a', null), mergedAt: null }])).reportedCostPerMergedTaskUsd
    ).toBeNull()
  })
  it('rejects missing, duplicated, negative and untraceable input', () => {
    for (const input of [
      null,
      ledger([]),
      ledger([task('a', null), task('a', null)]),
      ledger([task('a', { kind: 'reported', usd: -1 })]),
      ledger([{ ...task('a', null), source: '' }])
    ])
      expect(() => summarizeUsage(input)).toThrow()
  })
  it('reads only the requested local file and prints structured results', () => {
    const out: string[] = []
    main(['usage.json'], {
      read: (path: string) => {
        expect(path).toBe('usage.json')
        return JSON.stringify(ledger([task('a', null)]))
      },
      stdout: (text: string) => out.push(text)
    })
    expect(JSON.parse(out[0]).unknownCostTasks).toBe(1)
    expect(() => main([], {})).toThrow('usage:')
    expect(() => main(['x'], { read: () => 'x'.repeat(10 * 1024 * 1024 + 1) })).toThrow('10 MiB')
  })
})
