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

const at = (line: number, from = line, to = line) => ({ line, from, to })
const covered = (path = RULE, sites = 1, missed = [at(1)]) => ({ path, sites, missed })
const unitTest = (path: string, status = 'M') => ({ path, status, addedLines: new Set([1]) })

const gaps = ({
  coverage = [covered()],
  unitTests = [unitTest('tests/export.test.ts')],
  files = [] as object[],
  other = [] as object[]
} = {}) => evidenceGaps({ changes: { unitTests, other }, mutation: { coverage, files }, entries })

describe('lineRanges', () => {
  it('joins sites up to ten lines apart, in order and once each', () => {
    expect(lineRanges([at(30), at(5), at(15), at(5), at(26)])).toEqual([
      [5, 15],
      [26, 30]
    ])
    expect(lineRanges([])).toEqual([])
  })

  it('covers the whole expression of a site, also when a later site ends sooner', () => {
    expect(lineRanges([at(7, 5, 12), at(6)])).toEqual([[5, 12]])
  })

  it('keeps only the line of a site whose expression is longer than ten lines', () => {
    expect(lineRanges([at(7, 5, 14), at(45, 40, 50)])).toEqual([
      [5, 14],
      [45, 45]
    ])
  })
})

describe('evidenceGaps', () => {
  it('gives the probed count, the missed ranges and the touched tests', () => {
    expect(
      gaps({
        coverage: [covered(RULE, 7, [at(400), at(404, 404, 406), at(500)])]
      })
    ).toEqual([
      {
        path: RULE,
        sites: 7,
        probed: 4,
        ranges: [
          [400, 406],
          [500, 500]
        ],
        tests: ['tests/export.test.ts']
      }
    ])
  })

  it('leaves out a fully probed file, an advisory one and an unlisted one', () => {
    expect(
      gaps({
        coverage: [covered(RULE, 3, []), covered('src/renderer/a.ts'), covered('src/shared/a.ts')]
      })
    ).toEqual([])
  })

  it('keeps a file whose changed lines hold no mutation site', () => {
    expect(gaps({ coverage: [covered(RULE, 0, [])] })).toMatchObject([{ path: RULE, sites: 0 }])
  })

  it('lists a blocking file the probe never edits', () => {
    const other = [
      { path: RULE, status: 'M' },
      { path: 'src/main/services/gone.ts', status: 'D' },
      { path: 'src/main/services/tests/helpers.ts', status: 'M' },
      { path: 'src/renderer/main.tsx', status: 'M' },
      { path: 'README.md', status: 'M' }
    ]
    expect(gaps({ coverage: [], other })).toMatchObject([{ path: RULE, sites: 0 }])
  })

  it('names every touched test when the baseline failed before it reported any', () => {
    const file = { path: RULE, tests: [] as string[] }
    expect(gaps({ files: [{ ...file, outcome: 'red-baseline' }] })[0].tests).toEqual([
      'tests/export.test.ts'
    ])
    expect(gaps({ files: [{ ...file, outcome: 'no-tests' }] })[0].tests).toEqual([])
  })

  it('names the touched tests that import the file, once the probe knows which do', () => {
    const unitTests = [
      unitTest('tests/export.test.ts'),
      unitTest('tests/other.test.ts'),
      unitTest('tests/gone.test.ts', 'D')
    ]
    expect(gaps({ unitTests })[0].tests).toEqual(['tests/export.test.ts', 'tests/other.test.ts'])
    const files = [{ path: RULE, tests: ['tests/export.test.ts', 'tests/untouched.test.ts'] }]
    expect(gaps({ unitTests, files })[0].tests).toEqual(['tests/export.test.ts'])
  })
})
