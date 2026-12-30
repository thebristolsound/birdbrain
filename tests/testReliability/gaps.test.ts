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

const covered = (path = RULE, sites = 1, missedLines = [1]) => ({ path, sites, missedLines })
const unitTest = (path: string, status = 'M') => ({ path, status, addedLines: new Set([1]) })

const gaps = ({
  coverage = [covered()],
  unitTests = [unitTest('tests/export.test.ts')],
  files = [] as object[]
} = {}) => evidenceGaps({ changes: { unitTests }, mutation: { coverage, files }, entries })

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
  it('gives the probed count, the missed ranges and the touched tests', () => {
    expect(gaps({ coverage: [covered(RULE, 7, [400, 404, 500])] })).toEqual([
      {
        path: RULE,
        sites: 7,
        probed: 4,
        ranges: [
          [400, 404],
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
