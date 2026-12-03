import { describe, expect, it } from 'vitest'
import {
  tallyFleet,
  summarizeFleet,
  formatFleetReport,
  parseArgs,
  listOutcomePulls,
  main
  // @ts-expect-error - script with no type declarations
} from '../scripts/review-outcomes.mjs'

const machine = 'birdbrain-agent'
const finding = {
  id: 'F1',
  leg: 'claims',
  severity: 'BLOCKING',
  plain: 'A guard is absent',
  file: 'x.ts'
}
const comment = (id: number, ruling = 'REFUTED', over: Record<string, unknown> = {}) => ({
  id,
  user: { login: machine },
  body:
    `**Review fleet: failure**\n\n| F1 | claims | BLOCKING | A guard is absent | ${ruling} |\n\n` +
    `<!-- review-fleet:state ${JSON.stringify({
      v: 1,
      sha: 'a'.repeat(40),
      claude: { contractVersion: 2, findings: [finding], ...over }
    })} -->`
})
const tally = (comments: unknown[], body = '') =>
  tallyFleet({ repo: 'o/r', number: 7, machine, comments, body })

describe('fleet outcome snapshots', () => {
  it('preserves generation identity and reports cross-model rulings without human acceptance', () => {
    const result = tally([comment(1), comment(2, 'CONFIRMED')])
    expect(
      new Set(
        result.generations.flatMap((g: { findings: { key: string }[] }) =>
          g.findings.map((f) => f.key)
        )
      ).size
    ).toBe(2)
    const summary = summarizeFleet([result])
    expect(summary.lenses.find((lens: { lens: string }) => lens.lens === 'claims')).toMatchObject({
      retained: 2,
      confirmed: 1,
      refuted: 1,
      unknown: 0,
      refutedShare: 0.5
    })
    expect(summary.falseFailedReviews).toBeNull()
    expect(formatFleetReport(summary)).toContain('not human acceptance')
  })

  it('excludes forged state from an untrusted author and deduplicates a repeated page entry', () => {
    const real = comment(1)
    expect(
      summarizeFleet([tally([real, real, { ...comment(2), user: { login: 'outsider' } }])]).retained
    ).toBe(1)
  })

  it('shows truncation and unknown lens denominators rather than assigning dropped findings', () => {
    const summary = summarizeFleet([tally([comment(1, 'owed', { dropped: 9 })])])
    expect(summary.dropped).toBe(9)
    expect(summary.lenses[1]).toMatchObject({
      retained: 1,
      unknown: 1,
      dropped: null,
      refutedShare: null
    })
  })

  it('keeps unreadable states and unjoined human history separate', () => {
    const summary = summarizeFleet([
      tally(
        [
          {
            id: 1,
            user: { login: machine },
            body: '**Review fleet: failure**\n<!-- review-fleet:state {oops} -->'
          },
          comment(2, 'REFUTED', { contractVersion: 1 }),
          comment(3, 'REFUTED', { findings: [finding, finding] })
        ],
        '- Taken: reviewer, BLOCKING: a finding. Fixed in `abc`.'
      )
    ])
    expect(summary).toMatchObject({ unreadable: 3, retained: 0, unjoinedHumanRecords: 1 })
    expect(
      summary.lenses.every((lens: { refutedShare: unknown }) => lens.refutedShare === null)
    ).toBe(true)
  })

  it('never treats missing input as a complete empty listing', () => {
    expect(() => tallyFleet({ comments: null })).toThrow('complete comment listing')
    expect(summarizeFleet([tally([])]).retained).toBe(0)
    expect(parseArgs(['--fleet']).fleet).toBe(true)
  })

  it('rejects malformed JSON values and ignores a marker quoted in an operational comment', () => {
    const malformed = {
      ...comment(1),
      body: '**Review fleet: failure**\n<!-- review-fleet:state null -->'
    }
    const operational = {
      ...comment(2),
      body: comment(2).body.replace('**Review fleet: failure**', 'A dispatch note')
    }
    expect(summarizeFleet([tally([malformed, operational])])).toMatchObject({
      unreadable: 1,
      retained: 0
    })
  })
})

it('reads every relevant pull page and refuses a missing page', () => {
  let pages = 0
  const row = {
    number: 1,
    labels: [],
    created_at: '2026-12-01T00:00:00Z',
    updated_at: '2026-12-02T00:00:00Z'
  }
  const result = listOutcomePulls(
    () =>
      ++pages === 1
        ? Array.from({ length: 100 }, (_, i) => ({ ...row, number: i + 1 }))
        : [{ ...row, number: 101 }],
    'o/r',
    '2026-11-30'
  )
  expect(result).toHaveLength(101)
  expect(pages).toBe(2)
  expect(() => listOutcomePulls(() => null, 'o/r')).toThrow('incomplete')
  expect(listOutcomePulls(() => [], 'o/r')).toEqual([])
})

it('runs the fleet command through its injected GitHub reader and preserves the legacy command', () => {
  const outputs: string[] = []
  const pr = {
    number: 7,
    labels: [{ name: 'agent-pr' }],
    body: '',
    created_at: '2026-12-01T00:00:00Z',
    updated_at: '2026-12-02T00:00:00Z'
  }
  main(['--fleet', '--json'], {
    request: (...args: string[]) => (args.at(-1)?.includes('/pulls?') ? [pr] : [[comment(1)]]),
    stdout: (text: string) => outputs.push(text)
  })
  expect(JSON.parse(outputs[0])).toMatchObject({ prs: 1, generations: 1, retained: 1 })
  expect(() =>
    main(['--fleet'], {
      request: (...args: string[]) => (args.at(-1)?.includes('/pulls?') ? [pr] : []),
      stdout: () => {}
    })
  ).toThrow('incomplete comments')
  main(['--json'], { request: () => [], stdout: (text: string) => outputs.push(text) })
  expect(JSON.parse(outputs[1]).prs).toBe(0)
})
