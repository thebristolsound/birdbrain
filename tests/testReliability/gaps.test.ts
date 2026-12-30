import { describe, expect, it } from 'vitest'
import {
  evidenceGaps,
  lineRanges
  // @ts-expect-error - build script with no type declarations; the tsconfigs exclude scripts/
} from '../../scripts/test-reliability/lib/gaps.mjs'

const RULE = 'src/main/services/export.ts'
const entries = [
  { path: 'src/main/services/**', tier: 'blocking', why: 'signed output' },
  { path: 'src/renderer/**', tier: 'advisory', why: 'display' }
]

const site = (start: number, path = RULE, operator = 'operator') => ({
  path,
  line: start,
  start,
  operator
})
const source = (path = RULE, status = 'M', lines = [1]) => ({
  path,
  status,
  addedLines: new Set(lines)
})
const unitTest = (path: string, status = 'M') => ({ path, status, addedLines: new Set([1]) })

const gaps = ({
  sources = [source()],
  unitTests = [unitTest('tests/export.test.ts')],
  sites = [site(1)],
  results = [] as object[],
  files = [] as object[]
} = {}) =>
  evidenceGaps({ changes: { sources, unitTests }, mutation: { sites, results, files }, entries })

describe('lineRanges', () => {
  it('joins lines up to ten apart, in order and once each', () => {
    expect(lineRanges([30, 5, 15, 5, 26])).toEqual([
      [5, 15],
      [26, 30]
    ])
    expect(lineRanges([])).toEqual([])
  })
})

describe('evidenceGaps', () => {
  it('counts a mutant as probed only when tests ran against it', () => {
    const outcomes = ['survived', 'killed', 'timeout', 'not-run', 'skipped', 'no-tests']
    const sites = [...outcomes, 'never selected'].map((_, i) => site((i + 1) * 100))
    const results = outcomes.map((outcome, i) => ({ ...sites[i], outcome }))
    expect(gaps({ sites, results })).toEqual([
      {
        path: RULE,
        sites: 7,
        ran: 3,
        ranges: [
          [400, 400],
          [500, 500],
          [600, 600],
          [700, 700]
        ],
        tests: ['tests/export.test.ts']
      }
    ])
  })

  it('tells two edits at one place apart', () => {
    const sites = [site(1, RULE, 'condition'), site(1, RULE, 'negation')]
    const [gap] = gaps({ sites, results: [{ ...sites[0], outcome: 'killed' }] })
    expect(gap).toMatchObject({ sites: 2, ran: 1 })
  })

  it('leaves out a fully probed file, an advisory one, an unlisted one and a deleted one', () => {
    const others = ['src/renderer/a.ts', 'src/shared/a.ts', 'src/main/services/gone.ts']
    expect(
      gaps({
        sources: [source(), source(others[0]), source(others[1]), source(others[2], 'D')],
        sites: [site(1), ...others.map((path) => site(1, path))],
        results: [{ ...site(1), outcome: 'killed' }]
      })
    ).toEqual([])
  })

  it('reports a changed file with no mutation site, and not one that only lost lines', () => {
    expect(gaps({ sites: [] })).toMatchObject([{ path: RULE, sites: 0, ran: 0 }])
    expect(gaps({ sources: [source(RULE, 'M', [])], sites: [] })).toEqual([])
  })

  it('names the touched tests that import the file, once the probe knows which do', () => {
    const unitTests = [
      unitTest('tests/export.test.ts'),
      unitTest('tests/other.test.ts'),
      unitTest('tests/gone.test.ts', 'D')
    ]
    expect(gaps({ unitTests })[0].tests).toEqual(['tests/export.test.ts', 'tests/other.test.ts'])
    const known = [
      { path: RULE, outcome: 'probed', tests: ['tests/export.test.ts', 'tests/z.test.ts'] }
    ]
    expect(gaps({ unitTests, files: known })[0].tests).toEqual(['tests/export.test.ts'])
  })
})
