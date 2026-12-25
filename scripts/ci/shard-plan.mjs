// Splits test files across CI shards by recorded duration, and checks that every shard
// delivered its report before a merge job trusts the set.
//
// Vitest and Playwright both shard by file count, which leaves one shard holding the slow
// files. The planner here sorts by the seconds each file took on a recorded CI run and gives
// each file to the shard with the least work so far. Every shard job runs the same plan over
// the same file list, so the plan has to be a pure function of its input: the order is total
// (weight, then a tie key), and nothing reads the clock or the environment.
//
// The unit runner calls this through scripts/weighted-shard-sequencer.ts, the E2E runner
// through scripts/ci/e2e-shard.mjs, and the merge jobs through scripts/ci/verify-shards.mjs.

import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { summarize } from '../e2e-flaky-summary.mjs'

const isPositiveInteger = (value) => Number.isInteger(value) && value >= 1

// "2/5" is shard 2 of 5, the form Vitest and Playwright take.
export const parseShardFlag = (raw) => {
  const match = /^(\d+)\/(\d+)$/.exec(typeof raw === 'string' ? raw.trim() : '')
  if (!match) throw new Error(`--shard must be "<index>/<count>", got "${raw ?? ''}"`)
  const index = Number(match[1])
  const count = Number(match[2])
  if (count < 1 || index < 1 || index > count) {
    throw new Error(`--shard index must be between 1 and the count, got "${raw}"`)
  }
  return { index, count }
}

const compareKeys = (a, b) => (a < b ? -1 : a > b ? 1 : 0)

// `weights` maps a file's key to its recorded seconds. A file with no usable record (new
// since the recording, or a value that is not a positive number) takes `defaultWeight`, so
// a new file still lands in exactly one shard. `tieKeyOf` orders files of equal weight and
// must be unique per item, or the order would fall back to the input order, which differs
// between machines.
export const planShards = (
  items,
  weights,
  { count, defaultWeight, keyOf = (item) => item, tieKeyOf = keyOf }
) => {
  if (!isPositiveInteger(count)) {
    throw new Error(`shard count must be a positive integer, got "${count}"`)
  }
  if (!Number.isFinite(defaultWeight) || defaultWeight <= 0) {
    throw new Error(`default weight must be a positive number, got "${defaultWeight}"`)
  }
  const weighted = items
    .map((item) => {
      const recorded = weights?.[keyOf(item)]
      const usable = typeof recorded === 'number' && Number.isFinite(recorded) && recorded > 0
      return { item, weight: usable ? recorded : defaultWeight, tieKey: tieKeyOf(item) }
    })
    .sort((a, b) => b.weight - a.weight || compareKeys(a.tieKey, b.tieKey))

  const shards = Array.from({ length: count }, () => [])
  const loads = Array.from({ length: count }, () => 0)
  for (const { item, weight } of weighted) {
    const lightest = loads.indexOf(Math.min(...loads))
    shards[lightest].push(item)
    loads[lightest] += weight
  }
  return { shards, loads }
}

export const selectShard = (items, weights, { index, count, defaultWeight, keyOf, tieKeyOf }) => {
  if (!isPositiveInteger(count)) {
    throw new Error(`shard count must be a positive integer, got "${count}"`)
  }
  if (!Number.isInteger(index) || index < 1 || index > count) {
    throw new Error(`shard index must be between 1 and ${count}, got "${index}"`)
  }
  return planShards(items, weights, { count, defaultWeight, keyOf, tieKeyOf }).shards[index - 1]
}

const fileProblem = (dir, name) => {
  const path = join(dir, name)
  if (!existsSync(path)) return `${name} is missing from ${dir}`
  const stats = statSync(path)
  if (!stats.isFile()) return `${name} in ${dir} is not a regular file`
  if (stats.size === 0) return `${name} in ${dir} is empty`
  return null
}

const playwrightProblems = (path, summarizePlaywright) => {
  if (!existsSync(path)) return [`the Playwright JSON report ${path} is missing`]
  let stats
  try {
    stats = summarizePlaywright(JSON.parse(readFileSync(path, 'utf8')))
  } catch (error) {
    return [`the Playwright JSON report ${path} cannot be read: ${error.message}`]
  }
  // `playwright merge-reports` exits 0 whatever the merged tests did, so the verdict is read
  // from the report. A report with no tests in it is a run that proved nothing.
  if (!(stats.total > 0)) return [`the Playwright JSON report ${path} holds no tests`]
  if (stats.failed !== 0) {
    return [`the Playwright JSON report ${path} holds ${stats.failed} failed tests`]
  }
  return []
}

// `playwright merge-reports` unpacks each zip into the directory it reads: one .jsonl per
// report, and a resources directory. It reads only the .zip files there, so what it leaves
// behind is not a report that a merge would pick up.
const isPlaywrightMergeResidue = (name) => name === 'resources' || name.endsWith('.jsonl')

// The directory must hold exactly one non-empty report per shard, named by `pattern` with
// `{i}` replaced by the shard index. An entry nobody expected fails too: `vitest
// --merge-reports` reads every file in the directory, so a stray blob would be merged as if
// a shard had produced it. `checkFilesOnly` is the check before a merge, when the upstream
// result and the merged Playwright report do not exist yet. `playwrightJsonPath` is that
// merged report, so a check that names it runs on a directory Playwright has unpacked into.
export const verifyShardArtifacts = ({
  dir,
  pattern,
  count,
  upstreamResult,
  checkFilesOnly = false,
  playwrightJsonPath,
  summarizePlaywright = summarize
}) => {
  const errors = []
  if (typeof dir !== 'string' || dir === '') errors.push('no report directory was given')
  if (typeof pattern !== 'string' || !pattern.includes('{i}')) {
    errors.push(`the report name pattern must contain {i}, got "${pattern ?? ''}"`)
  }
  if (!isPositiveInteger(count)) {
    errors.push(`the shard count must be a positive integer, got "${count}"`)
  }
  if (errors.length > 0) return { ok: false, errors, files: [] }
  if (!existsSync(dir) || !statSync(dir).isDirectory()) {
    return { ok: false, errors: [`the report directory ${dir} does not exist`], files: [] }
  }

  const files = Array.from({ length: count }, (_, i) => pattern.replaceAll('{i}', String(i + 1)))
  for (const name of files) {
    const problem = fileProblem(dir, name)
    if (problem) errors.push(problem)
  }
  const expected = new Set(files)
  const merged = !checkFilesOnly && Boolean(playwrightJsonPath)
  for (const name of readdirSync(dir).sort()) {
    if (expected.has(name) || (merged && isPlaywrightMergeResidue(name))) continue
    errors.push(`${name} in ${dir} is not a report any shard writes`)
  }

  if (!checkFilesOnly) {
    if (upstreamResult !== 'success') {
      errors.push(`the shard jobs finished as "${upstreamResult || 'empty'}", not "success"`)
    }
    if (playwrightJsonPath) {
      errors.push(...playwrightProblems(playwrightJsonPath, summarizePlaywright))
    }
  }
  return { ok: errors.length === 0, errors, files }
}
