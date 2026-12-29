import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { execFile, execFileSync, spawn as nodeSpawn, spawnSync } from 'child_process'
import type { SpawnOptions } from 'child_process'
import { EventEmitter } from 'events'
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync
} from 'fs'
import { tmpdir } from 'os'
import { dirname, join, resolve } from 'path'
import { promisify } from 'util'
import type { TestSpecification, Vitest } from 'vitest/node'
import e2eWeights from '../scripts/ci/e2e-shard-weights.json'
import unitWeights from '../scripts/ci/unit-shard-weights.json'
import shardSafeCoverage from '../scripts/shard-v8-coverage-provider'
import {
  UNRECORDED_UNIT_SECONDS,
  WeightedShardSequencer
} from '../scripts/weighted-shard-sequencer'
import {
  UNRECORDED_E2E_SECONDS,
  discoverSpecs,
  run as runE2eShard,
  toPlaywrightLocationPattern
  // @ts-expect-error - tooling script with no type declarations; the tsconfigs exclude scripts/
} from '../scripts/ci/e2e-shard.mjs'
import {
  parseShardFlag,
  planShards,
  selectShard,
  verifyShardArtifacts
  // @ts-expect-error - tooling script with no type declarations; the tsconfigs exclude scripts/
} from '../scripts/ci/shard-plan.mjs'
// @ts-expect-error - tooling script with no type declarations; the tsconfigs exclude scripts/
import { run as runVerifyShards } from '../scripts/ci/verify-shards.mjs'
// @ts-expect-error - build script with no type declarations; the tsconfigs exclude scripts/
import { planChecks } from '../scripts/check.mjs'
// @ts-expect-error - build script with no type declarations; the tsconfigs exclude scripts/
import { isSourceLike } from '../scripts/diff-coverage.mjs'

const ROOT = resolve(__dirname, '..')
const E2E_SHARD_SCRIPT = join(ROOT, 'scripts', 'ci', 'e2e-shard.mjs')
const VERIFY_SCRIPT = join(ROOT, 'scripts', 'ci', 'verify-shards.mjs')
const PLAYWRIGHT_CLI = join('node_modules', '@playwright', 'test', 'cli.js')

// The shard counts ci.yml runs, which the frozen commands in this file repeat.
const UNIT_SHARDS = 4
const E2E_SHARDS = 5

type Plan<T> = { shards: T[][]; loads: number[] }
type Verdict = { ok: boolean; errors: string[]; files: string[] }

let dir: string

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'ci-sharding-'))
})

afterEach(() => {
  rmSync(dir, { recursive: true, force: true })
})

const writeFiles = (root: string, files: Record<string, string>) => {
  for (const [path, content] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true })
    writeFileSync(join(root, path), content)
  }
}

// A small deterministic generator, so a failing case can be rerun from its seed.
const mulberry32 = (seed: number) => () => {
  let t = (seed += 0x6d2b79f5)
  t = Math.imul(t ^ (t >>> 15), t | 1)
  t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296
}

const shuffled = <T>(items: T[], random: () => number): T[] => {
  const copy = [...items]
  for (let i = copy.length - 1; i > 0; i -= 1) {
    const j = Math.floor(random() * (i + 1))
    ;[copy[i], copy[j]] = [copy[j], copy[i]]
  }
  return copy
}

describe('parseShardFlag', () => {
  it('reads an index and a count', () => {
    expect(parseShardFlag('2/5')).toEqual({ index: 2, count: 5 })
    expect(parseShardFlag(' 1/1 ')).toEqual({ index: 1, count: 1 })
    expect(parseShardFlag('4/4')).toEqual({ index: 4, count: 4 })
  })

  it.each([undefined, null, '', '2', '2/', '/5', 'a/b', '1.5/4', '-1/4', '2/5/1', 2])(
    'refuses %j, which is not <index>/<count>',
    (raw) => {
      expect(() => parseShardFlag(raw)).toThrow('--shard must be "<index>/<count>"')
    }
  )

  it.each(['0/4', '5/4', '1/0', '0/0'])('refuses %s, whose index is outside the count', (raw) => {
    expect(() => parseShardFlag(raw)).toThrow('--shard index must be between 1 and the count')
  })
})

describe('planShards', () => {
  const weights = { a: 5, b: 4, c: 3, d: 3, e: 1 }
  const options = { count: 2, defaultWeight: 1 }

  it('gives each file, heaviest first, to the shard with the least recorded time', () => {
    // a5 -> 1, b4 -> 2, c3 -> 2 (4 < 5), d3 -> 1 (5 < 7), e1 -> 2 (7 < 8).
    expect(planShards(['e', 'd', 'c', 'b', 'a'], weights, options)).toEqual({
      shards: [
        ['a', 'd'],
        ['b', 'c', 'e']
      ],
      loads: [8, 8]
    })
  })

  it('plans the same shards whatever order the files arrive in', () => {
    const files = ['a', 'b', 'c', 'd', 'e']
    const expected = planShards(files, weights, options)
    const random = mulberry32(7)
    for (let round = 0; round < 20; round += 1) {
      expect(planShards(shuffled(files, random), weights, options)).toEqual(expected)
    }
  })

  it('orders files of equal weight by their key', () => {
    const { shards } = planShards(['z', 'm', 'a', 'q'], {}, { count: 2, defaultWeight: 1 })
    expect(shards).toEqual([
      ['a', 'q'],
      ['m', 'z']
    ])
  })

  it('gives a file with no usable record the default weight', () => {
    const recorded = { heavy: 10, zero: 0, negative: -3, text: '4', missing: null, huge: Infinity }
    const files = ['heavy', 'zero', 'negative', 'text', 'missing', 'huge', 'unknown']
    const { shards, loads } = planShards(files, recorded, { count: 2, defaultWeight: 2 })
    // Six files at the default 2 against one of 10: the heavy file is alone until the other
    // shard reaches 10, and the last file goes to the first of the two level shards.
    expect(shards).toEqual([
      ['heavy', 'zero'],
      ['huge', 'missing', 'negative', 'text', 'unknown']
    ])
    expect(loads).toEqual([12, 10])
  })

  it('plans with no weights at all', () => {
    expect(planShards(['b', 'a'], undefined, { count: 2, defaultWeight: 1 }).shards).toEqual([
      ['a'],
      ['b']
    ])
  })

  it('reads the weight by keyOf and breaks ties by tieKeyOf', () => {
    const items = [
      { path: 'x.test.ts', project: 'node' },
      { path: 'x.test.ts', project: 'jsdom' },
      { path: 'y.test.ts', project: 'node' }
    ]
    const { shards, loads } = planShards(
      items,
      { 'x.test.ts': 3, 'y.test.ts': 5 },
      {
        count: 2,
        defaultWeight: 1,
        keyOf: (item: (typeof items)[number]) => item.path,
        tieKeyOf: (item: (typeof items)[number]) => `${item.path}\0${item.project}`
      }
    )
    expect(shards).toEqual([[items[2]], [items[1], items[0]]])
    expect(loads).toEqual([5, 6])
  })

  it.each([0, -1, 1.5, NaN, '2', undefined])('refuses a shard count of %j', (count) => {
    expect(() => planShards(['a'], {}, { count, defaultWeight: 1 })).toThrow(
      'shard count must be a positive integer'
    )
  })

  it.each([0, -1, NaN, Infinity, '1', undefined])('refuses a default weight of %j', (weight) => {
    expect(() => planShards(['a'], {}, { count: 1, defaultWeight: weight })).toThrow(
      'default weight must be a positive number'
    )
  })

  it.each([1, 2, 3, 4, 5, 6, 7, 8])(
    'puts every file in exactly one of %i shards, and keeps the shards level',
    (count) => {
      const random = mulberry32(count * 1009)
      for (let round = 0; round < 25; round += 1) {
        const files = Array.from({ length: Math.floor(random() * 60) }, (_, i) => `file-${i}`)
        // A third of the files have no record and take the default.
        const recorded = Object.fromEntries(
          files.filter(() => random() > 1 / 3).map((file) => [file, 0.01 + random() * 90])
        ) as Record<string, number>
        const defaultWeight = 0.5
        const weightOf = (file: string) => recorded[file] ?? defaultWeight
        const { shards, loads }: Plan<string> = planShards(shuffled(files, random), recorded, {
          count,
          defaultWeight
        })

        expect(shards).toHaveLength(count)
        expect(shards.flat().sort()).toEqual([...files].sort())
        shards.forEach((shard, i) => {
          expect(loads[i]).toBeCloseTo(
            shard.reduce((sum, file) => sum + weightOf(file), 0),
            6
          )
          expect(selectShard(files, recorded, { index: i + 1, count, defaultWeight })).toEqual(
            shard
          )
        })
        // The heaviest shard received its last file while it was the lightest, so it leads
        // the lightest by no more than one file.
        const heaviestFile = Math.max(0, ...files.map(weightOf))
        expect(Math.max(...loads) - Math.min(...loads)).toBeLessThanOrEqual(heaviestFile + 1e-9)
      }
    }
  )
})

describe('selectShard', () => {
  const weights = { a: 5, b: 4, c: 3, d: 3, e: 1 }
  const files = ['a', 'b', 'c', 'd', 'e']

  it('returns the files of one shard, counted from 1', () => {
    expect(selectShard(files, weights, { index: 1, count: 2, defaultWeight: 1 })).toEqual([
      'a',
      'd'
    ])
    expect(selectShard(files, weights, { index: 2, count: 2, defaultWeight: 1 })).toEqual([
      'b',
      'c',
      'e'
    ])
  })

  it('returns an empty shard when there are more shards than files', () => {
    expect(selectShard(['a'], {}, { index: 2, count: 2, defaultWeight: 1 })).toEqual([])
  })

  it.each([0, 3, 1.5, NaN, '1', undefined])('refuses shard index %j of 2', (index) => {
    expect(() => selectShard(files, weights, { index, count: 2, defaultWeight: 1 })).toThrow(
      'shard index must be between 1 and 2'
    )
  })

  it('refuses a shard count that is not a positive integer', () => {
    expect(() => selectShard(files, weights, { index: 1, count: 0, defaultWeight: 1 })).toThrow(
      'shard count must be a positive integer'
    )
  })
})

describe('recorded durations', () => {
  it.each([
    ['unit', unitWeights as Record<string, number>, /\.test\.(ts|tsx|mts|cts)$/],
    ['E2E', e2eWeights as Record<string, number>, /^e2e\/.+\.spec\.ts$/]
  ])('holds a positive number of seconds for every %s file', (_name, weights, shape) => {
    const entries = Object.entries(weights)
    expect(entries.length).toBeGreaterThan(50)
    for (const [path, seconds] of entries) {
      expect(path).toMatch(shape)
      expect(path).not.toContain('\\')
      expect(Number.isFinite(seconds) && seconds > 0, `${path}: ${seconds}`).toBe(true)
    }
  })
})

// A Playwright JSON report with one spec file, its tests given by status.
const playwrightReport = (...statuses: string[]) => ({
  config: { rootDir: '/repo/e2e' },
  suites: [
    {
      title: 'cases.spec.ts',
      file: 'cases.spec.ts',
      specs: [],
      suites: [
        {
          title: 'cases',
          specs: statuses.map((status, i) => ({
            title: `test ${i}`,
            file: 'cases.spec.ts',
            line: i + 1,
            tests: [{ status, results: [{ status: 'passed' }] }]
          }))
        }
      ]
    }
  ]
})

describe('verifyShardArtifacts', () => {
  const PATTERN = 'blob-{i}-3.json'
  const reports = (...names: string[]) =>
    writeFiles(dir, Object.fromEntries(names.map((name) => [name, '{"report":true}'])))
  const complete = () => reports('blob-1-3.json', 'blob-2-3.json', 'blob-3-3.json')
  const verify = (options: Record<string, unknown> = {}): Verdict =>
    verifyShardArtifacts({ dir, pattern: PATTERN, count: 3, upstreamResult: 'success', ...options })

  it('passes when every shard report is present and the shard jobs succeeded', () => {
    complete()
    expect(verify()).toEqual({
      ok: true,
      errors: [],
      files: ['blob-1-3.json', 'blob-2-3.json', 'blob-3-3.json']
    })
  })

  it('fails when the report directory does not exist', () => {
    const missing = join(dir, 'never-downloaded')
    expect(verify({ dir: missing })).toEqual({
      ok: false,
      errors: [`the report directory ${missing} does not exist`],
      files: []
    })
  })

  it('fails when the report directory is a file', () => {
    reports('not-a-directory')
    const path = join(dir, 'not-a-directory')
    expect(verify({ dir: path }).errors).toEqual([`the report directory ${path} does not exist`])
  })

  it('fails on a missing directory, pattern or count, naming each', () => {
    expect(verifyShardArtifacts({ dir: '', pattern: 'blob.json', count: 0 })).toEqual({
      ok: false,
      errors: [
        'no report directory was given',
        'the report name pattern must contain {i}, got "blob.json"',
        'the shard count must be a positive integer, got "0"'
      ],
      files: []
    })
    expect(verifyShardArtifacts({ count: 2.5 }).errors).toEqual([
      'no report directory was given',
      'the report name pattern must contain {i}, got ""',
      'the shard count must be a positive integer, got "2.5"'
    ])
  })

  it('fails when one shard report is missing', () => {
    reports('blob-1-3.json', 'blob-3-3.json')
    expect(verify()).toMatchObject({
      ok: false,
      errors: [`blob-2-3.json is missing from ${dir}`]
    })
  })

  it('fails when the directory is empty, naming every shard', () => {
    expect(verify().errors).toEqual([
      `blob-1-3.json is missing from ${dir}`,
      `blob-2-3.json is missing from ${dir}`,
      `blob-3-3.json is missing from ${dir}`
    ])
  })

  it('fails when a shard report is empty', () => {
    complete()
    writeFileSync(join(dir, 'blob-2-3.json'), '')
    expect(verify()).toMatchObject({ ok: false, errors: [`blob-2-3.json in ${dir} is empty`] })
  })

  it('fails when a directory stands where a shard report should be', () => {
    reports('blob-1-3.json', 'blob-3-3.json')
    mkdirSync(join(dir, 'blob-2-3.json'))
    expect(verify().errors).toEqual([`blob-2-3.json in ${dir} is not a regular file`])
  })

  it('fails on a file no shard writes, which a merge would read as a report', () => {
    complete()
    reports('blob-4-3.json', 'blob-1-4.json')
    expect(verify()).toMatchObject({
      ok: false,
      errors: [
        `blob-1-4.json in ${dir} is not a report any shard writes`,
        `blob-4-3.json in ${dir} is not a report any shard writes`
      ]
    })
  })

  it.each([
    ['failure', 'failure'],
    ['cancelled', 'cancelled'],
    ['skipped', 'skipped'],
    ['', 'empty'],
    [undefined, 'empty']
  ])('fails when the shard jobs finished as %j', (upstreamResult, named) => {
    complete()
    expect(verify({ upstreamResult })).toMatchObject({
      ok: false,
      errors: [`the shard jobs finished as "${named}", not "success"`]
    })
  })

  it('checks the files alone when asked, before the merge has anything else to check', () => {
    complete()
    const playwrightJsonPath = join(dir, 'never-written.json')
    expect(
      verify({ checkFilesOnly: true, upstreamResult: undefined, playwrightJsonPath })
    ).toMatchObject({ ok: true, errors: [] })
    rmSync(join(dir, 'blob-3-3.json'))
    expect(verify({ checkFilesOnly: true, upstreamResult: undefined }).errors).toEqual([
      `blob-3-3.json is missing from ${dir}`
    ])
  })

  describe('with a merged Playwright report', () => {
    let playwrightJsonPath: string

    beforeEach(() => {
      complete()
      // Outside the report directory, where it would be an entry no shard writes.
      playwrightJsonPath = join(mkdtempSync(join(tmpdir(), 'ci-sharding-json-')), 'e2e.json')
    })

    afterEach(() => {
      rmSync(dirname(playwrightJsonPath), { recursive: true, force: true })
    })

    const withReport = (report: unknown) => {
      writeFileSync(playwrightJsonPath, JSON.stringify(report))
      return verify({ playwrightJsonPath })
    }

    it('passes when the report holds tests and none failed', () => {
      expect(withReport(playwrightReport('expected', 'skipped', 'flaky'))).toMatchObject({
        ok: true,
        errors: []
      })
    })

    it('fails when the report is missing', () => {
      expect(verify({ playwrightJsonPath }).errors).toEqual([
        `the Playwright JSON report ${playwrightJsonPath} is missing`
      ])
    })

    it('fails when the report is not JSON', () => {
      writeFileSync(playwrightJsonPath, '{"suites": [')
      const { ok, errors } = verify({ playwrightJsonPath })
      expect(ok).toBe(false)
      expect(errors).toHaveLength(1)
      expect(errors[0]).toContain(`the Playwright JSON report ${playwrightJsonPath} cannot be read`)
    })

    it('fails when the report holds no tests', () => {
      expect(withReport(playwrightReport()).errors).toEqual([
        `the Playwright JSON report ${playwrightJsonPath} holds no tests`
      ])
      expect(withReport({}).errors).toEqual([
        `the Playwright JSON report ${playwrightJsonPath} holds no tests`
      ])
    })

    it('fails when a test in the report failed, which merge-reports does not', () => {
      expect(withReport(playwrightReport('expected', 'unexpected', 'unexpected')).errors).toEqual([
        `the Playwright JSON report ${playwrightJsonPath} holds 2 failed tests`
      ])
    })

    it('reports a failed shard job and a failed report together', () => {
      writeFileSync(playwrightJsonPath, JSON.stringify(playwrightReport('unexpected')))
      expect(verify({ playwrightJsonPath, upstreamResult: 'failure' }).errors).toEqual([
        'the shard jobs finished as "failure", not "success"',
        `the Playwright JSON report ${playwrightJsonPath} holds 1 failed tests`
      ])
    })

    it('accepts what playwright merge-reports unpacks into the directory, and nothing else', () => {
      writeFiles(dir, {
        'report.jsonl': '{}',
        'report-1.jsonl': '{}',
        'resources/b39340aa.md': 'attachment'
      })
      expect(withReport(playwrightReport('expected'))).toMatchObject({ ok: true, errors: [] })

      // Before the merge nothing has been unpacked, so the same entries are strays.
      const strays = ['report-1.jsonl', 'report.jsonl', 'resources'].map(
        (name) => `${name} in ${dir} is not a report any shard writes`
      )
      expect(verify().errors).toEqual(strays)
      expect(verify({ playwrightJsonPath, checkFilesOnly: true }).errors).toEqual(strays)

      // A fourth zip is a report the merge read.
      reports('blob-4-3.json', 'report-9.zip')
      expect(verify({ playwrightJsonPath }).errors).toEqual([
        `blob-4-3.json in ${dir} is not a report any shard writes`,
        `report-9.zip in ${dir} is not a report any shard writes`
      ])
    })

    it('summarizes the report with the function it is given', () => {
      const seen: unknown[] = []
      const summarizePlaywright = (report: unknown) => {
        seen.push(report)
        return { total: 4, failed: 0 }
      }
      writeFileSync(playwrightJsonPath, '{"marker":1}')
      expect(verify({ playwrightJsonPath, summarizePlaywright }).ok).toBe(true)
      expect(seen).toEqual([{ marker: 1 }])
    })
  })
})

describe('verify-shards', () => {
  const blobNames = Array.from(
    { length: UNIT_SHARDS },
    (_, i) => `blob-${i + 1}-${UNIT_SHARDS}.json`
  )
  const zipNames = Array.from({ length: E2E_SHARDS }, (_, i) => `report-${i + 1}.zip`)
  const fill = (names: string[]) =>
    writeFiles(dir, Object.fromEntries(names.map((name) => [name, 'report'])))
  const verify = (argv: string[]) => {
    const lines: string[] = []
    const code: number = runVerifyShards(argv, { stdout: (line: string) => lines.push(line) })
    return { code, lines }
  }

  it('passes the unit check before the merge, as ci.yml runs it', () => {
    fill(blobNames)
    const argv = ['--dir', dir, '--pattern', 'blob-{i}-4.json', '--count', '4']
    expect(verify([...argv, '--check-files-only', '--label', 'unit test shards'])).toEqual({
      code: 0,
      lines: ['unit test shards: 4 of 4 report files present']
    })
  })

  it('passes the unit check after the merge, as ci.yml runs it', () => {
    fill(blobNames)
    const argv = ['--dir', dir, '--pattern', 'blob-{i}-4.json', '--count', '4']
    expect(verify([...argv, '--upstream', 'success', '--label', 'unit test shards'])).toEqual({
      code: 0,
      lines: ['unit test shards: 4 of 4 reports present and jobs passed']
    })
  })

  it('passes the E2E check, as ci.yml runs it', () => {
    fill(zipNames)
    const json = join(mkdtempSync(join(tmpdir(), 'ci-sharding-json-')), 'e2e-results.json')
    writeFileSync(json, JSON.stringify(playwrightReport('expected', 'flaky')))
    try {
      const argv = ['--dir', dir, '--pattern', 'report-{i}.zip', '--count', '5']
      const rest = ['--upstream', 'success', '--playwright-json', json, '--label', 'E2E shards']
      expect(verify([...argv, ...rest])).toEqual({
        code: 0,
        lines: ['E2E shards: 5 of 5 reports present and jobs passed']
      })
      writeFileSync(json, JSON.stringify(playwrightReport('expected', 'unexpected')))
      expect(verify([...argv, ...rest])).toEqual({
        code: 1,
        lines: [`::error::E2E shards: the Playwright JSON report ${json} holds 1 failed tests`]
      })
    } finally {
      rmSync(dirname(json), { recursive: true, force: true })
    }
  })

  it('takes a value after = as well as after a space', () => {
    fill(blobNames)
    const argv = [`--dir=${dir}`, '--pattern=blob-{i}-4.json', '--count=4', '--upstream=success']
    expect(verify([...argv, '--label=unit=shards'])).toEqual({
      code: 0,
      lines: ['unit=shards: 4 of 4 reports present and jobs passed']
    })
  })

  it('fails with one error line per problem, under the label', () => {
    fill([blobNames[0], blobNames[1], 'stray.json'])
    writeFileSync(join(dir, blobNames[1]), '')
    const argv = ['--dir', dir, '--pattern', 'blob-{i}-4.json', '--count', '4']
    expect(verify([...argv, '--upstream', 'failure', '--label', 'unit test shards'])).toEqual({
      code: 1,
      lines: [
        `::error::unit test shards: blob-2-4.json in ${dir} is empty`,
        `::error::unit test shards: blob-3-4.json is missing from ${dir}`,
        `::error::unit test shards: blob-4-4.json is missing from ${dir}`,
        `::error::unit test shards: stray.json in ${dir} is not a report any shard writes`,
        '::error::unit test shards: the shard jobs finished as "failure", not "success"'
      ]
    })
  })

  it('fails when the upstream result is empty or was never passed', () => {
    fill(blobNames)
    const argv = ['--dir', dir, '--pattern', 'blob-{i}-4.json', '--count', '4']
    const empty = ['::error::shards: the shard jobs finished as "empty", not "success"']
    expect(verify([...argv, '--upstream', ''])).toEqual({ code: 1, lines: empty })
    expect(verify([...argv, '--upstream='])).toEqual({ code: 1, lines: empty })
    expect(verify(argv)).toEqual({ code: 1, lines: empty })
  })

  it.each([
    [['--count', 'four'], 'the shard count must be a positive integer, got "NaN"'],
    [['--count', ''], 'the shard count must be a positive integer, got "0"'],
    [[], 'the shard count must be a positive integer, got "NaN"']
  ])('fails on the count arguments %j', (count, message) => {
    fill(blobNames)
    expect(verify(['--dir', dir, '--pattern', 'blob-{i}-4.json', ...count])).toEqual({
      code: 1,
      lines: [`::error::shards: ${message}`]
    })
  })

  it.each([
    [['--dir'], '--dir needs a value'],
    [['--directory', 'x'], 'unknown argument "--directory"'],
    [['--check-files-only=1'], 'unknown argument "--check-files-only=1"'],
    [['blob'], 'unknown argument "blob"']
  ])('fails on the arguments %j', (argv, message) => {
    expect(verify(argv)).toEqual({ code: 1, lines: [`::error::verify-shards: ${message}`] })
  })

  it('keeps a message on one line, so the workflow command is not cut short', () => {
    const { lines } = verify(['--dir', join(dir, 'a\nb'), '--pattern', '{i}', '--count', '1'])
    expect(lines).toEqual([
      `::error::shards: the report directory ${join(dir, 'a%0Ab')} does not exist`
    ])
  })

  it('exits 1 with the errors on stdout when run as a script, and 0 on a pass', () => {
    const argv = ['--dir', dir, '--pattern', 'report-{i}.zip', '--count', '5']
    const failed = spawnSync('node', [VERIFY_SCRIPT, ...argv, '--upstream', 'success'], {
      encoding: 'utf8'
    })
    expect(failed.status).toBe(1)
    expect(failed.stdout.trim().split('\n')).toEqual(
      zipNames.map((name) => `::error::shards: ${name} is missing from ${dir}`)
    )

    fill(zipNames)
    const passed = spawnSync('node', [VERIFY_SCRIPT, ...argv, '--upstream', 'success'], {
      encoding: 'utf8'
    })
    expect(passed.status).toBe(0)
    expect(passed.stdout.trim()).toBe('shards: 5 of 5 reports present and jobs passed')
  })
})

type SpawnCall = {
  command: string
  args: string[]
  options: { cwd: string; stdio: string; env: Record<string, string>; shell?: boolean }
}

// A stand-in for child_process.spawn: records the call and lets the test end the child.
const fakeSpawn = (finish: (child: EventEmitter) => void) => {
  const calls: SpawnCall[] = []
  const spawn = (command: string, args: string[], options: SpawnCall['options']) => {
    calls.push({ command, args, options })
    const child = new EventEmitter()
    queueMicrotask(() => finish(child))
    return child
  }
  return { calls, spawn }
}

// Playwright's own reading of a file argument (lib/util.js, forceRegExp).
const asPlaywrightReads = (pattern: string): RegExp => {
  const match = pattern.match(/^\/(.*)\/([gi]*)$/)
  return match ? new RegExp(match[1], match[2]) : new RegExp(pattern, 'gi')
}

describe('e2e-shard', () => {
  const SPECS = {
    'e2e/a.spec.ts': '',
    'e2e/b.spec.ts': '',
    'e2e/nested/c.test.mjs': '',
    'e2e/nested/deep/d.spec.tsx': ''
  }
  const WEIGHTS = { 'e2e/a.spec.ts': 30, 'e2e/b.spec.ts': 20, 'e2e/nested/c.test.mjs': 10 }

  beforeEach(() => {
    writeFiles(dir, {
      ...SPECS,
      // None of these is a spec file to Playwright.
      'e2e/helpers.ts': '',
      'e2e/fixtures/data.json': '{}',
      'e2e/notes.spec.md': '',
      'e2e/old.spec.ts.bak': '',
      'e2e/node_modules/pkg/vendored.spec.ts': '',
      'scripts/ci/e2e-shard-weights.json': JSON.stringify(WEIGHTS)
    })
  })

  const shard = async (argv: string[], spawn = fakeSpawn((child) => child.emit('close', 0))) => {
    const out: string[] = []
    const err: string[] = []
    const code: number = await runE2eShard(argv, {
      cwd: dir,
      env: { PATH: '/usr/bin', KEPT: 'yes' },
      spawn: spawn.spawn,
      execPath: '/opt/node',
      stdout: (line: string) => out.push(line),
      stderr: (line: string) => err.push(line)
    })
    return { code, out, err, calls: spawn.calls }
  }

  it('finds spec files in nested directories, in sorted order', () => {
    expect(discoverSpecs(dir, 'e2e')).toEqual(Object.keys(SPECS))
    expect(discoverSpecs(dir, 'e2e/nested/')).toEqual([
      'e2e/nested/c.test.mjs',
      'e2e/nested/deep/d.spec.tsx'
    ])
    expect(discoverSpecs(dir, 'no-such-directory')).toEqual([])
  })

  it('prints the plan and runs nothing on a dry run', async () => {
    // a30 -> 1, b20 -> 2, c10 -> 2, then d at the unrecorded 7.4 -> 1, the first of two at 30.
    expect(UNRECORDED_E2E_SECONDS).toBe(7.4)
    const first = await shard(['--shard', '1/2', '--dry-run'])
    expect(first).toEqual({
      code: 0,
      out: [
        'E2E shard 1/2: 2 specs, 37.4 s recorded',
        '  e2e/a.spec.ts',
        '  e2e/nested/deep/d.spec.tsx'
      ],
      err: [],
      calls: []
    })
    const second = await shard(['--shard=2/2', '--dry-run'])
    expect(second.out).toEqual([
      'E2E shard 2/2: 2 specs, 30 s recorded',
      '  e2e/b.spec.ts',
      '  e2e/nested/c.test.mjs'
    ])
  })

  it('prints the plan as JSON when asked', async () => {
    const { code, out, calls } = await shard(['--shard=1/2', '--dry-run', '--json'])
    expect(code).toBe(0)
    expect(calls).toEqual([])
    expect(out).toHaveLength(1)
    expect(JSON.parse(out[0])).toEqual({
      index: 1,
      count: 2,
      seconds: 37.4,
      specs: ['e2e/a.spec.ts', 'e2e/nested/deep/d.spec.tsx'],
      patterns: [
        toPlaywrightLocationPattern(dir, 'e2e/a.spec.ts'),
        toPlaywrightLocationPattern(dir, 'e2e/nested/deep/d.spec.tsx')
      ]
    })
  })

  it('runs Playwright on the shard files alone, naming the blob after the shard', async () => {
    const { code, out, calls } = await shard(['--shard', '2/2'])
    expect(code).toBe(0)
    expect(out[0]).toBe('E2E shard 2/2: 2 specs, 30 s recorded')
    expect(calls).toEqual([
      {
        command: '/opt/node',
        args: [
          PLAYWRIGHT_CLI,
          'test',
          '--reporter=list,blob',
          toPlaywrightLocationPattern(dir, 'e2e/b.spec.ts'),
          toPlaywrightLocationPattern(dir, 'e2e/nested/c.test.mjs')
        ],
        options: {
          cwd: dir,
          stdio: 'inherit',
          env: { PATH: '/usr/bin', KEPT: 'yes', PLAYWRIGHT_BLOB_OUTPUT_NAME: 'report-2.zip' }
        }
      }
    ])
  })

  it.each([
    [0, 0],
    [1, 1],
    [7, 7],
    // A signal ended Playwright.
    [null, 1]
  ])('exits with what Playwright exited with: %j becomes %i', async (exit, expected) => {
    const { code, err } = await shard(
      ['--shard', '1/2'],
      fakeSpawn((child) => child.emit('close', exit))
    )
    expect(code).toBe(expected)
    expect(err).toEqual([])
  })

  it('fails when Playwright cannot be started', async () => {
    const { code, err } = await shard(
      ['--shard', '1/2'],
      fakeSpawn((child) => child.emit('error', new Error('spawn /opt/node ENOENT')))
    )
    expect(code).toBe(1)
    expect(err).toEqual(['::error::e2e-shard: cannot start Playwright: spawn /opt/node ENOENT'])
  })

  it('reads another spec directory and weights file when given', async () => {
    writeFiles(dir, {
      'specs/one.spec.ts': '',
      'specs/two.spec.ts': '',
      'weights.json': JSON.stringify({ 'specs/two.spec.ts': 50 })
    })
    const { code, out } = await shard([
      '--shard=1/2',
      '--e2e-dir',
      'specs',
      '--weights=weights.json',
      '--dry-run'
    ])
    expect(code).toBe(0)
    expect(out).toEqual(['E2E shard 1/2: 1 specs, 50 s recorded', '  specs/two.spec.ts'])
  })

  it.each([
    [[], '--shard must be "<index>/<count>", got ""'],
    [['--shard'], '--shard needs a value'],
    [['--shard', '3/2'], '--shard index must be between 1 and the count, got "3/2"'],
    [['--shard=1/2', '--verbose'], 'unknown argument "--verbose"'],
    [['--shard=1/2', '--dry-run=yes'], 'unknown argument "--dry-run=yes"'],
    [['--shard=1/2', '--e2e-dir', 'empty'], 'no spec files under empty'],
    [['--shard=1/2', '--e2e-dir', 'absent'], 'no spec files under absent'],
    [['--shard=5/5'], 'shard 5/5 holds no spec: 4 specs were found'],
    [['--shard=1/2', '--weights', 'absent.json'], /^the weights file .*absent\.json is missing$/],
    [
      ['--shard=1/2', '--weights', 'list.json'],
      /^the weights file .*list\.json must hold an object/
    ]
  ])('fails on %j without running Playwright', async (argv, message) => {
    writeFiles(dir, { 'empty/helpers.ts': '', 'list.json': '[1, 2]' })
    const { code, out, err, calls } = await shard(argv)
    expect(code).toBe(1)
    expect(calls).toEqual([])
    expect(out).toEqual([])
    expect(err).toHaveLength(1)
    const text = err[0].replace('::error::e2e-shard: ', '')
    if (typeof message === 'string') expect(text).toBe(message)
    else expect(text).toMatch(message)
  })

  it('writes a pattern Playwright reads as an exact, case-sensitive match of one path', () => {
    const odd = 'e2e/a+b (1) [x].spec.ts'
    const pattern: string = toPlaywrightLocationPattern('/repo/work tree', odd)
    expect(pattern).toBe('/^\\/repo\\/work tree\\/e2e\\/a\\+b \\(1\\) \\[x\\]\\.spec\\.ts$/')

    const read = asPlaywrightReads(pattern)
    expect(read.flags).toBe('')
    expect(read.test('/repo/work tree/e2e/a+b (1) [x].spec.ts')).toBe(true)
    // Unanchored and case-insensitive, as Playwright reads a bare path, each of these matches.
    expect(read.test('/repo/work tree/e2e/A+B (1) [x].spec.ts')).toBe(false)
    expect(read.test('/repo/work tree/e2e/my-a+b (1) [x].spec.ts')).toBe(false)
    expect(read.test('/repo/work tree/e2e/a+b (1) [x].spec.tsx')).toBe(false)
    expect(read.test('/repo/work tree/e2e/aab (1) [x].spec.ts')).toBe(false)
    expect(read.test('/repo/work tree/e2e/a+b (1) [x]xspec.ts')).toBe(false)
  })

  it('plans the repository suite so that every spec is in exactly one shard', async () => {
    const specs: string[] = discoverSpecs(ROOT, 'e2e')
    expect(specs.length).toBeGreaterThan(50)
    const planned: string[] = []
    for (let index = 1; index <= E2E_SHARDS; index += 1) {
      const out: string[] = []
      const code: number = await runE2eShard(
        [`--shard=${index}/${E2E_SHARDS}`, '--dry-run', '--json'],
        { cwd: ROOT, stdout: (line: string) => out.push(line) }
      )
      expect(code).toBe(0)
      const plan = JSON.parse(out[0]) as { specs: string[] }
      expect(plan.specs.length).toBeGreaterThan(0)
      planned.push(...plan.specs)
    }
    expect(planned.sort()).toEqual(specs)
  })

  it('prints the plan when run as a script', () => {
    const result = spawnSync('node', [E2E_SHARD_SCRIPT, '--shard=1/2', '--dry-run'], {
      cwd: dir,
      encoding: 'utf8'
    })
    expect(result.status).toBe(0)
    expect(result.stdout.trim().split('\n')).toEqual([
      'E2E shard 1/2: 2 specs, 37.4 s recorded',
      '  e2e/a.spec.ts',
      '  e2e/nested/deep/d.spec.tsx'
    ])
    const refused = spawnSync('node', [E2E_SHARD_SCRIPT, '--shard=9/2'], {
      cwd: dir,
      encoding: 'utf8'
    })
    expect(refused.status).toBe(1)
    expect(refused.stderr).toContain('--shard index must be between 1 and the count')
  })
})

type ListedSpec = { id: string; file: string }
type ListedSuite = { specs?: ListedSpec[]; suites?: ListedSuite[] }

const execFileAsync = promisify(execFile)

// The tests Playwright itself would run for the given file arguments, by its own id.
const listTests = async (output: string, patterns: string[]): Promise<ListedSpec[]> => {
  const args = [PLAYWRIGHT_CLI, 'test', '--list', '--reporter=json', `--output=${output}`]
  const { stdout } = await execFileAsync('node', [...args, ...patterns], {
    cwd: ROOT,
    encoding: 'utf8',
    maxBuffer: 256 << 20
  })
  const listed: ListedSpec[] = []
  const visit = (suite: ListedSuite) => {
    for (const spec of suite.specs ?? []) listed.push({ id: spec.id, file: spec.file })
    for (const child of suite.suites ?? []) visit(child)
  }
  for (const suite of (JSON.parse(stdout) as { suites: ListedSuite[] }).suites) visit(suite)
  return listed
}

describe('the E2E shards, read by Playwright', () => {
  it('list every test of the unsharded suite once between them', { timeout: 120_000 }, async () => {
    const patterns: string[][] = []
    for (let index = 1; index <= E2E_SHARDS; index += 1) {
      const out: string[] = []
      await runE2eShard([`--shard=${index}/${E2E_SHARDS}`, '--dry-run', '--json'], {
        cwd: ROOT,
        stdout: (line: string) => out.push(line)
      })
      patterns.push((JSON.parse(out[0]) as { patterns: string[] }).patterns)
    }

    const [whole, ...shards] = await Promise.all(
      [[], ...patterns].map((args) => listTests(join(dir, 'playwright-output'), args))
    )
    const wholeIds = whole.map((spec) => spec.id).sort()
    expect(wholeIds.length).toBeGreaterThan(100)
    expect(new Set(wholeIds).size).toBe(wholeIds.length)

    // Equal as sorted lists, so a test listed by two shards fails as well as one by none.
    expect(
      shards
        .flat()
        .map((spec) => spec.id)
        .sort()
    ).toEqual(wholeIds)
    for (const shard of shards) expect(shard.length).toBeGreaterThan(0)

    // And no spec file is split across two shards.
    const shardOfFile = new Map<string, number>()
    shards.forEach((shard, i) => {
      for (const { file } of shard) {
        expect(shardOfFile.get(file) ?? i, file).toBe(i)
        shardOfFile.set(file, i)
      }
    })
    expect(shardOfFile.size).toBe(new Set(whole.map((spec) => spec.file)).size)
  })
})

describe('the E2E shard flow, run by Playwright', () => {
  const SPEC = (body: string) => `import { test, expect } from '@playwright/test'\n${body}\n`

  // A Playwright project of three spec files that need no browser, with the repository's
  // packages linked in.
  beforeEach(() => {
    writeFiles(dir, {
      'playwright.config.ts': [
        "import { defineConfig } from '@playwright/test'",
        "export default defineConfig({ testDir: './e2e', workers: 1 })",
        ''
      ].join('\n'),
      'e2e/one.spec.ts': SPEC("test('one', () => { expect(1).toBe(1) })"),
      'e2e/my-one.spec.ts': SPEC("test('my-one', () => { expect(1).toBe(1) })"),
      'e2e/nested/two.spec.ts': SPEC(
        "test('two', () => { expect(process.env.FAIL_TWO).toBeUndefined() })"
      ),
      'scripts/ci/e2e-shard-weights.json': JSON.stringify({
        'e2e/nested/two.spec.ts': 9,
        'e2e/one.spec.ts': 5,
        'e2e/my-one.spec.ts': 5
      })
    })
    symlinkSync(join(ROOT, 'node_modules'), join(dir, 'node_modules'), 'dir')
  })

  // Playwright's own output stays out of this run's.
  const quietSpawn = (command: string, args: string[], options: SpawnOptions) =>
    nodeSpawn(command, args, { ...options, stdio: 'ignore' })

  // One shard job: run the shard, then hand its blob to the directory the merge job reads.
  const shardJob = async (index: number, env: Record<string, string> = {}) => {
    const code: number = await runE2eShard([`--shard=${index}/2`], {
      cwd: dir,
      env: { ...process.env, ...env },
      execPath: 'node',
      spawn: quietSpawn,
      stdout: () => {}
    })
    expect(readdirSync(join(dir, 'blob-report'))).toEqual([`report-${index}.zip`])
    mkdirSync(join(dir, 'blob-reports'), { recursive: true })
    copyFileSync(
      join(dir, 'blob-report', `report-${index}.zip`),
      join(dir, 'blob-reports', `report-${index}.zip`)
    )
    return code
  }

  // The merge job: Playwright writes the JSON report, then the verifier reads it.
  const mergeJob = async () => {
    await execFileAsync(
      'node',
      [PLAYWRIGHT_CLI, 'merge-reports', '--reporter=json', 'blob-reports'],
      {
        cwd: dir,
        env: { ...process.env, PLAYWRIGHT_JSON_OUTPUT_FILE: 'test-results/e2e-results.json' }
      }
    )
    const lines: string[] = []
    const code: number = runVerifyShards(
      [
        '--dir',
        join(dir, 'blob-reports'),
        '--pattern',
        'report-{i}.zip',
        '--count',
        '2',
        '--upstream',
        'success',
        '--playwright-json',
        join(dir, 'test-results', 'e2e-results.json'),
        '--label',
        'E2E shards'
      ],
      { stdout: (line: string) => lines.push(line) }
    )
    return { code, lines }
  }

  it(
    'writes one blob per shard, merges them, and fails the merge job on a failed test',
    { timeout: 120_000 },
    async () => {
      // two.spec.ts is alone in shard 1, and the two specs whose names overlap share shard 2.
      expect(await shardJob(1)).toBe(0)
      expect(await shardJob(2)).toBe(0)
      expect(await mergeJob()).toEqual({
        code: 0,
        lines: ['E2E shards: 2 of 2 reports present and jobs passed']
      })
      const merged = JSON.parse(
        readFileSync(join(dir, 'test-results', 'e2e-results.json'), 'utf8')
      ) as { suites: { file: string }[] }
      expect(merged.suites.map((suite) => suite.file).sort()).toEqual([
        'my-one.spec.ts',
        'nested/two.spec.ts',
        'one.spec.ts'
      ])

      // The shard job fails with the test. The merge itself still exits 0, so the verifier
      // is what turns the failed test into a failed merge job.
      rmSync(join(dir, 'blob-reports'), { recursive: true })
      expect(await shardJob(1, { FAIL_TWO: '1' })).toBe(1)
      expect(await shardJob(2)).toBe(0)
      const json = join(dir, 'test-results', 'e2e-results.json')
      expect(await mergeJob()).toEqual({
        code: 1,
        lines: [`::error::E2E shards: the Playwright JSON report ${json} holds 1 failed tests`]
      })
    }
  )
})

describe('WeightedShardSequencer', () => {
  const spec = (path: string, project: 'node' | 'jsdom'): TestSpecification =>
    ({ moduleId: join(ROOT, path), project: { name: project } }) as unknown as TestSpecification
  const sequencer = (shard?: { index: number; count: number }) =>
    new WeightedShardSequencer({ config: { root: ROOT, shard } } as unknown as Vitest)
  const names = (specs: TestSpecification[]) =>
    specs.map((s) => `${s.project.name}:${s.moduleId.slice(ROOT.length + 1)}`)

  const recorded = Object.entries(unitWeights as Record<string, number>).sort(
    ([, a], [, b]) => b - a
  )
  const [slowest, slowestSeconds] = recorded[0]

  it('splits by the recorded seconds, not by the number of files', async () => {
    // Ten unrecorded files weigh 2.3 s together, far less than the slowest recorded file.
    expect(UNRECORDED_UNIT_SECONDS).toBe(0.23)
    expect(slowestSeconds).toBeGreaterThan(10 * UNRECORDED_UNIT_SECONDS)
    const fresh = Array.from({ length: 10 }, (_, i) => spec(`tests/new/added-${i}.test.ts`, 'node'))
    const files = [...fresh.slice(0, 5), spec(slowest, 'node'), ...fresh.slice(5)]

    expect(names(await sequencer({ index: 1, count: 2 }).shard(files))).toEqual([`node:${slowest}`])
    expect(names(await sequencer({ index: 2, count: 2 }).shard(files))).toEqual(names(fresh))
  })

  it('keeps a file that runs in both projects as two entries, each in one shard', async () => {
    const files = [
      spec('tests/shared/both.test.ts', 'node'),
      spec('tests/shared/both.test.ts', 'jsdom'),
      spec('tests/components/Only.test.tsx', 'jsdom'),
      spec('tests/main/only.test.ts', 'node')
    ]
    // Equal weights, so the order is the key and then the project name.
    const first = ['jsdom:tests/components/Only.test.tsx', 'jsdom:tests/shared/both.test.ts']
    const second = ['node:tests/main/only.test.ts', 'node:tests/shared/both.test.ts']
    for (const order of [files, [...files].reverse()]) {
      expect(names(await sequencer({ index: 1, count: 2 }).shard(order))).toEqual(first)
      expect(names(await sequencer({ index: 2, count: 2 }).shard(order))).toEqual(second)
    }
  })

  it('gives every recorded file to exactly one of the four CI shards, within a file of level', async () => {
    const files = recorded.map(([path], i) => spec(path, i % 3 === 0 ? 'jsdom' : 'node'))
    const shards = await Promise.all(
      Array.from({ length: UNIT_SHARDS }, (_, i) =>
        sequencer({ index: i + 1, count: UNIT_SHARDS }).shard(files)
      )
    )
    expect(shards.flatMap(names).sort()).toEqual(names(files).sort())

    const weights = unitWeights as Record<string, number>
    const loads = shards.map((shard) =>
      shard.reduce((sum, s) => sum + weights[s.moduleId.slice(ROOT.length + 1)], 0)
    )
    expect(Math.max(...loads) - Math.min(...loads)).toBeLessThanOrEqual(slowestSeconds)
  })

  it('returns the files as given when the run is not sharded', async () => {
    const files = [spec('tests/b.test.ts', 'node'), spec('tests/a.test.ts', 'node')]
    expect(await sequencer().shard(files)).toBe(files)
  })
})

describe('vitest.config.ts', () => {
  const argv = process.argv

  afterEach(() => {
    process.argv = argv
    vi.unstubAllEnvs()
  })

  // The config reads the variable and the command line as it loads, so each case loads it afresh.
  const coverage = async (shardVariable: string | undefined, ...flags: string[]) => {
    vi.resetModules()
    vi.stubEnv('BIRDBRAIN_VITEST_SHARD', shardVariable)
    process.argv = ['electron', './node_modules/vitest/vitest.mjs', 'run', ...flags, '--coverage']
    const { default: config } = await import('../vitest.config')
    return config.test?.coverage as {
      provider: string
      customProviderModule: string
      include: string[]
      exclude: string[]
      reporter: string[]
      thresholds?: Record<string, unknown>
    }
  }
  const REPORTERS = ['text', 'html', 'json-summary', 'json']

  it.each([[['--shard=2/4']], [['--shard', '2/4']]])(
    'writes no report and checks no threshold on a shard run: %j',
    async (flags) => {
      const { reporter, thresholds } = await coverage('1', ...flags, '--reporter=blob')
      expect(reporter).toEqual([])
      expect(thresholds).toBeUndefined()
    }
  )

  it.each([
    ['the variable alone, on an unsharded run', '1', []],
    ['the variable on a merge', '1', ['--merge-reports=.vitest/blob']],
    ['the variable on a merge that also names a shard', '1', ['--shard=2/4', '--merge-reports']],
    ['--shard without the variable', undefined, ['--shard=2/4']],
    ['--shard with the variable set to something else', 'true', ['--shard=2/4']],
    ['a flag that only starts with --shard', '1', ['--shards=2/4']]
  ])('keeps every report and threshold for %s', async (_case, variable, flags) => {
    const { reporter, thresholds } = await coverage(variable, ...flags)
    expect(reporter).toEqual(REPORTERS)
    expect(thresholds).toMatchObject({
      lines: 38,
      statements: 38,
      functions: 75,
      branches: 75,
      'src/main/services/*.ts': { lines: 90, statements: 90, functions: 90, branches: 78 }
    })
  })

  it('loads the shard-safe provider and the weighted sequencer, and instruments scripts/ci', async () => {
    const { provider, customProviderModule, include } = await coverage(undefined)
    expect(provider).toBe('custom')
    expect(existsSync(resolve(ROOT, `${customProviderModule}.ts`))).toBe(true)
    expect(include).toContain('scripts/ci/**/*.mjs')
    const { default: config } = await import('../vitest.config')
    expect(config.test?.sequence?.sequencer?.name).toBe('WeightedShardSequencer')
  })

  // An exclude entry wins over an include entry, so either list alone can leave a tree unscored.
  it('instruments the extension and the preload bridge', async () => {
    const { include, exclude } = await coverage(undefined)
    expect(include).toContain('extension/src/**/*.{ts,tsx}')
    expect(include).toContain('src/preload/**/*.ts')
    expect(exclude.filter((glob) => /^(extension|src\/preload)\//.test(glob))).toEqual([])
  })
})

describe('the checks around the shard files', () => {
  it.each([
    'scripts/shard-v8-coverage-provider.ts',
    'scripts/weighted-shard-sequencer.ts',
    'scripts/ci/shard-plan.mjs'
  ])('pnpm check runs the whole suite when %s changes', (path) => {
    const checks: { name: string; scope?: string; args: string[] }[] = planChecks(
      [{ path, deleted: false }],
      { mergeBase: '0123456789abcdef0123456789abcdef01234567', projects: ['tsconfig.node.json'] }
    )
    const test = checks.find((check) => check.name === 'test')
    expect(test?.scope).toBe(`whole suite, ${path} changed`)
    expect(test?.args.slice(-1)).toEqual(['run'])
  })

  it('diff coverage scores scripts/ci, which vitest instruments', () => {
    expect(isSourceLike('scripts/ci/shard-plan.mjs')).toBe(true)
    expect(isSourceLike('scripts/ci/e2e-shard.mjs')).toBe(true)
    expect(isSourceLike('scripts/ci/verify-shards.mjs')).toBe(true)
    expect(isSourceLike('scripts/ci-other/tool.mjs')).toBe(false)
  })

  it.each(['.vitest/blob/blob-1-4.json', 'blob-report/report-1.zip', 'blob-reports/report-1.zip'])(
    'git ignores the shard report %s, so a local run leaves the tree clean',
    (path) => {
      const ignored = execFileSync('git', ['check-ignore', path], { cwd: ROOT, encoding: 'utf8' })
      expect(ignored.trim()).toBe(path)
    }
  )
})

type Range = { start: { line: number; column: number } }
type FileCoverageData = {
  path: string
  statementMap: Record<string, Range>
  branchMap: Record<string, { locations: Range[] }>
  s: Record<string, number>
  f: Record<string, number>
  b: Record<string, number[]>
  all?: boolean
}
type ReportedMap = {
  files(): string[]
  fileCoverageFor(file: string): { toJSON(): FileCoverageData }
}
// The provider with the members a test sets or reads, which its own type keeps internal.
type OpenProvider = {
  name: string
  ctx: { config: { shard?: { index: number; count: number } } }
  options: { include?: string[]; excludeAfterRemap?: boolean }
  generateReports(coverageMap: ReportedMap, allTestsRun?: boolean): Promise<void>
  getCoverageMapForUncoveredFiles(testedFiles: string[]): Promise<ReportedMap>
  mergeReports(coverageMaps: unknown[]): Promise<void>
}

describe('the shard-safe coverage provider', () => {
  afterEach(() => {
    vi.restoreAllMocks()
    vi.unstubAllEnvs()
  })

  const openProvider = async () =>
    (await shardSafeCoverage.getProvider()) as unknown as OpenProvider

  const range = (line: number) => ({ start: { line, column: 0 }, end: { line, column: 9 } })

  // One file's coverage, with a statement on each of the given lines.
  const fileCoverage = (path: string, hits: number, lines: number[], all?: true) => ({
    path,
    statementMap: Object.fromEntries(lines.map((line, i) => [i, range(line)])),
    fnMap: {},
    branchMap: {},
    s: Object.fromEntries(lines.map((_, i) => [i, hits])),
    f: {},
    b: {},
    ...(all ? { all } : {})
  })

  // The provider, set to hand back the map it would report from a merge.
  const mergingProvider = async () => {
    const provider = await openProvider()
    provider.options = { include: undefined, excludeAfterRemap: false }
    const reported: { coverageMap: ReportedMap; allTestsRun?: boolean }[] = []
    provider.generateReports = async (coverageMap, allTestsRun) => {
      reported.push({ coverageMap, allTestsRun })
    }
    return { provider, reported }
  }

  it('is the v8 provider behind the stock worker hooks', async () => {
    expect(Object.keys(shardSafeCoverage).sort()).toEqual([
      'getProvider',
      'startCoverage',
      'stopCoverage',
      'takeCoverage'
    ])
    for (const hook of [shardSafeCoverage.startCoverage, shardSafeCoverage.stopCoverage]) {
      expect(hook).toBeTypeOf('function')
    }
    expect((await openProvider()).name).toBe('v8')
  })

  it('reports no unloaded files from a shard', async () => {
    vi.stubEnv('BIRDBRAIN_VITEST_SHARD', '1')
    const provider = await openProvider()
    provider.ctx = { config: { shard: { index: 1, count: 4 } } }
    const coverageMap = await provider.getCoverageMapForUncoveredFiles(['/repo/src/loaded.ts'])
    expect(coverageMap.files()).toEqual([])
  })

  // vitest.config.ts keeps the thresholds on for such a run, and they would otherwise score
  // the loaded files alone.
  it('keeps the unloaded files of a --shard run that lacks the shard variable', async () => {
    vi.stubEnv('BIRDBRAIN_VITEST_SHARD', undefined)
    const provider = await openProvider()
    provider.ctx = { config: { shard: { index: 1, count: 4 } } }
    const unloaded = (
      provider as unknown as {
        createCoverageMap(): ReportedMap & { addFileCoverage(data: unknown): void }
      }
    ).createCoverageMap()
    unloaded.addFileCoverage(fileCoverage('/repo/src/unloaded.ts', 0, [1]))
    const stock = Object.getPrototypeOf(Object.getPrototypeOf(provider)) as OpenProvider
    const fromStock = vi.spyOn(stock, 'getCoverageMapForUncoveredFiles').mockResolvedValue(unloaded)

    const coverageMap = await provider.getCoverageMapForUncoveredFiles(['/repo/src/loaded.ts'])

    expect(fromStock).toHaveBeenCalledWith(['/repo/src/loaded.ts'])
    expect(coverageMap.files()).toEqual(['/repo/src/unloaded.ts'])
    expect(coverageMap.fileCoverageFor('/repo/src/unloaded.ts').toJSON().all).toBe(true)
  })

  it('merges shards so that real coverage replaces a placeholder, not adds to it', async () => {
    const { provider, reported } = await mergingProvider()
    const loaded = __filename
    const deleted = join(dir, 'deleted-since-the-shard-ran.ts')

    // The placeholder comes from another transform of the file, so its statements sit on
    // other lines. Added up, the file would hold five statements.
    await provider.mergeReports([
      { [loaded]: fileCoverage(loaded, 0, [1, 2, 3], true) },
      { [loaded]: fileCoverage(loaded, 4, [10, 20]), [deleted]: fileCoverage(deleted, 1, [1]) },
      { [loaded]: fileCoverage(loaded, 0, [1, 2, 3], true) }
    ])

    expect(reported).toHaveLength(1)
    expect(reported[0].allTestsRun).toBe(true)
    // A file that no longer exists is dropped, as it is from one run's coverage.
    expect(reported[0].coverageMap.files()).toEqual([loaded])
    const merged = reported[0].coverageMap.fileCoverageFor(loaded).toJSON()
    expect(Object.values(merged.statementMap).map((range) => range.start.line)).toEqual([10, 20])
    expect(merged.s).toEqual({ 0: 4, 1: 4 })
    expect(merged.all).toBeUndefined()
  })

  it('adds up the hits of shards that report a file the same way, entry by entry', async () => {
    const { provider, reported } = await mergingProvider()
    const loaded = __filename
    // Two branches that start at one position, as the React Compiler emits for one source
    // expression. Istanbul matches branches by that position, and would keep one of the two.
    const compiled = (s: number[], f: number, b: number[][]) => ({
      path: loaded,
      statementMap: { 0: range(1), 1: range(2) },
      fnMap: { 0: { name: 'Banner', decl: range(1), loc: range(1), line: 1 } },
      branchMap: {
        0: { type: 'cond-expr', line: 2, loc: range(2), locations: [range(2), range(3)] },
        1: { type: 'cond-expr', line: 2, loc: range(2), locations: [range(2), range(4)] }
      },
      s: { 0: s[0], 1: s[1] },
      f: { 0: f },
      b: { 0: b[0], 1: b[1] }
    })

    await provider.mergeReports([
      {
        [loaded]: compiled([1, 0], 1, [
          [1, 0],
          [0, 1]
        ])
      },
      {
        [loaded]: compiled([2, 3], 2, [
          [0, 2],
          [3, 0]
        ])
      },
      {
        [loaded]: compiled([0, 4], 0, [
          [5, 0],
          [0, 0]
        ])
      }
    ])

    const merged = reported[0].coverageMap.fileCoverageFor(loaded).toJSON()
    expect(Object.keys(merged.branchMap)).toEqual(['0', '1'])
    expect(merged.s).toEqual({ 0: 3, 1: 7 })
    expect(merged.f).toEqual({ 0: 3 })
    expect(merged.b).toEqual({ 0: [6, 2], 1: [3, 1] })
  })

  it('leaves a file that two shards transformed differently to the merge one run uses', async () => {
    const { provider, reported } = await mergingProvider()
    const loaded = __filename

    // Both reports number their statements 0 and 1, but they are not the same statements,
    // so the hits of one must not be added to the other by number.
    await provider.mergeReports([
      { [loaded]: fileCoverage(loaded, 1, [1, 2]) },
      { [loaded]: fileCoverage(loaded, 4, [10, 20]) }
    ])

    const merged = reported[0].coverageMap.fileCoverageFor(loaded).toJSON()
    const hitsByLine = Object.entries(merged.statementMap).map(([id, statement]) => [
      statement.start.line,
      merged.s[id]
    ])
    expect(hitsByLine.sort(([a], [b]) => a - b)).toEqual([
      [1, 1],
      [2, 1],
      [10, 4],
      [20, 4]
    ])
  })
})

type Totals = { total: number; covered: number }
type Summary = Record<string, Record<'lines' | 'statements' | 'functions' | 'branches', Totals>>

describe('coverage merged from shards', () => {
  // Two tests that between them meet both ways a merge of shards can miscount a file. Each
  // loads a compiled component the other does not, and both load the extension banner.
  const TESTS = [
    'tests/components/DashboardExtensionVersion.test.tsx',
    'tests/components/TourEntryPoints.test.tsx'
  ]
  const source = (path: string) => join(ROOT, 'src/renderer/components', path)
  const LOADED_BY_ONE = [source('dashboard/Dashboard.tsx'), source('settings/About.tsx')]
  const LOADED_BY_BOTH = source('dashboard/ExtensionBanner.tsx')
  const METRICS = ['lines', 'statements', 'functions', 'branches'] as const

  // The repository config with the thresholds off: two test files cannot meet them, and a
  // failed threshold would hide whether the run itself passed.
  const writeConfig = () => {
    const path = join(dir, 'vitest.config.ts')
    writeFileSync(
      path,
      [
        `import base from ${JSON.stringify(join(ROOT, 'vitest.config.ts'))}`,
        'export default {',
        '  ...base,',
        `  root: ${JSON.stringify(ROOT)},`,
        '  test: { ...base.test, coverage: { ...base.test.coverage, thresholds: undefined } }',
        '}',
        ''
      ].join('\n')
    )
    return path
  }

  // The runner's own variables stay out, so the inner run starts as a fresh one would.
  const innerEnv = (shardVariable: string | undefined) => {
    // CI turns colour on, and the summary lines read below would then carry escape codes.
    const env: Record<string, string | undefined> = {
      ...process.env,
      ELECTRON_RUN_AS_NODE: '1',
      NO_COLOR: '1'
    }
    for (const name of Object.keys(env)) if (name.startsWith('VITEST')) delete env[name]
    if (shardVariable === undefined) delete env.BIRDBRAIN_VITEST_SHARD
    else env.BIRDBRAIN_VITEST_SHARD = shardVariable
    return env
  }

  const vitest = async (config: string, shardVariable: string | undefined, ...args: string[]) => {
    const vitestArgs = ['./node_modules/vitest/vitest.mjs', 'run', '--config', config, ...args]
    try {
      const { stdout } = await execFileAsync(process.execPath, vitestArgs, {
        cwd: ROOT,
        encoding: 'utf8',
        env: innerEnv(shardVariable),
        maxBuffer: 64 << 20
      })
      return stdout
    } catch (error) {
      const { stdout, stderr } = error as { stdout?: string; stderr?: string }
      throw new Error(`vitest ${args.join(' ')} failed:\n${stdout ?? ''}\n${stderr ?? ''}`, {
        cause: error
      })
    }
  }

  const readSummary = (reports: string): Summary =>
    JSON.parse(readFileSync(join(reports, 'coverage-summary.json'), 'utf8')) as Summary

  it(
    'counts every file as one unsharded run does, whether one shard loaded it, both or neither',
    { timeout: 120_000 },
    async () => {
      const config = writeConfig()
      const blobs = join(dir, 'blob')
      const reports = (name: string) => join(dir, name)
      const coverageTo = (name: string) => [
        '--coverage',
        `--coverage.reportsDirectory=${reports(name)}`,
        '--coverage.reporter=json-summary',
        '--coverage.reporter=json'
      ]

      // The variable is set on every run, as a job that inherited it would have it. Only the
      // two that carry --shard may act on it.
      const shardRun = (index: number) =>
        vitest(
          config,
          '1',
          ...TESTS,
          `--shard=${index}/2`,
          '--reporter=default',
          '--reporter=blob',
          `--outputFile.blob=${join(blobs, `blob-${index}-2.json`)}`,
          '--coverage',
          `--coverage.reportsDirectory=${reports(`shard-${index}`)}`
        )
      const [, first, second] = await Promise.all([
        vitest(config, '1', ...TESTS, ...coverageTo('unsharded')),
        shardRun(1),
        shardRun(2)
      ])
      // Each shard ran one of the two files, and wrote a blob and no coverage report.
      expect(first).toMatch(/Test Files {2}1 passed \(1\)/)
      expect(second).toMatch(/Test Files {2}1 passed \(1\)/)
      expect(existsSync(reports('shard-1'))).toBe(false)
      expect(existsSync(reports('shard-2'))).toBe(false)
      expect(
        verifyShardArtifacts({
          dir: blobs,
          pattern: 'blob-{i}-2.json',
          count: 2,
          checkFilesOnly: true
        })
      ).toMatchObject({ ok: true })
      // A shard reports only the files its tests loaded, and neither test loads main-process
      // code. The merge is what adds the files no shard loaded.
      const shardBlobs = [1, 2].map((index) =>
        readFileSync(join(blobs, `blob-${index}-2.json`), 'utf8')
      )
      for (const blob of shardBlobs) {
        expect(blob).toContain('/src/renderer/components/')
        expect(blob).not.toContain('/src/main/')
      }
      // Which shards report a file. The comparison below covers a file loaded by one shard
      // and a file loaded by both only while the two tests still load these that way.
      const shardsReporting = (file: string) =>
        shardBlobs.flatMap((blob, i) => (blob.includes(JSON.stringify(file)) ? [i + 1] : []))
      expect(LOADED_BY_ONE.map(shardsReporting).sort()).toEqual([[1], [2]])
      expect(shardsReporting(LOADED_BY_BOTH)).toEqual([1, 2])

      const merge = await vitest(config, '1', `--merge-reports=${blobs}`, ...coverageTo('merged'))
      expect(merge).toMatch(/Test Files {2}2 passed \(2\)/)

      const unsharded = readSummary(reports('unsharded'))
      const merged = readSummary(reports('merged'))
      const files = Object.keys(unsharded)
      // The three components were loaded by a jsdom test, most of the tree by none.
      for (const component of [...LOADED_BY_ONE, LOADED_BY_BOTH]) {
        expect(unsharded[component].statements.covered, component).toBeGreaterThan(0)
      }
      expect(files.length).toBeGreaterThan(500)
      expect(
        files.filter((file) => unsharded[file].statements.covered === 0).length
      ).toBeGreaterThan(400)

      expect(Object.keys(merged).sort()).toEqual([...files].sort())
      const differences = files.flatMap((file) =>
        METRICS.filter(
          (metric) =>
            merged[file][metric].total !== unsharded[file][metric].total ||
            merged[file][metric].covered !== unsharded[file][metric].covered
        ).map((metric) => ({
          file: file.replace(`${ROOT}/`, ''),
          metric,
          unsharded: unsharded[file][metric],
          merged: merged[file][metric]
        }))
      )
      expect(differences).toEqual([])

      // A file no test loaded is marked as a placeholder in both reports, and a loaded one
      // is not. The mark is what lets real coverage of a file replace its placeholder.
      const unloaded = join(ROOT, 'src/main/ipcHandlers.ts')
      const readFinal = (name: string) =>
        JSON.parse(readFileSync(join(reports(name), 'coverage-final.json'), 'utf8')) as Record<
          string,
          { all?: boolean; branchMap: Record<string, { locations: unknown[] }> }
        >
      for (const name of ['unsharded', 'merged']) {
        const final = readFinal(name)
        expect(final[unloaded].all, name).toBe(true)
        for (const component of [...LOADED_BY_ONE, LOADED_BY_BOTH]) {
          expect(final[component].all, name).toBeUndefined()
        }
      }

      // The banner still holds branches that start at one position, which is the case a
      // merge by position miscounts. Without one, the comparison above no longer covers it.
      const starts = Object.values(readFinal('unsharded')[LOADED_BY_BOTH].branchMap).map((branch) =>
        JSON.stringify(branch.locations[0])
      )
      expect(new Set(starts).size).toBeLessThan(starts.length)
    }
  )
})
