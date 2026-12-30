// Which evidence-affecting files the mutation probe left untested, and the command that tests
// them. The probe samples 40 mutants under one time budget, so on a large change the one rule
// that matters can go unprobed while the counts line reads like a result.

import { matchEntry } from '../../jev-lens/backstop.mjs'

// A mutant the tests ran against. The other outcomes say that nothing was tried.
const RAN = new Set(['survived', 'killed', 'timeout'])

// Lines this close share one range, so a changed function reads as one range and not as ten.
const MAX_GAP = 10

export const lineRanges = (lines) => {
  const ranges = []
  for (const line of [...new Set(lines)].sort((a, b) => a - b)) {
    const last = ranges.at(-1)
    if (last && line - last[1] <= MAX_GAP) last[1] = line
    else ranges.push([line, line])
  }
  return ranges
}

// The touched tests that import the file, where the probe got far enough to know which do.
const testsFor = (touched, related) =>
  related === undefined ? touched : touched.filter((path) => related.includes(path))

// One entry per changed blocking-tier file that has a site no mutant ran on, or no site at all.
export const evidenceGaps = ({ changes, mutation, entries }) => {
  const touched = changes.unitTests.filter(({ status }) => status !== 'D').map(({ path }) => path)
  const ran = new Set(
    mutation.results
      .filter(({ outcome }) => RAN.has(outcome))
      .map(({ path, start, operator }) => `${path}\0${start}\0${operator}`)
  )
  return changes.sources
    .filter(({ status, addedLines }) => status !== 'D' && addedLines.size > 0)
    .filter(({ path }) => matchEntry(entries, path)?.tier === 'blocking')
    .map(({ path }) => {
      const sites = mutation.sites.filter((site) => site.path === path)
      const missed = sites.filter(
        ({ start, operator }) => !ran.has(`${path}\0${start}\0${operator}`)
      )
      const related = mutation.files.find((file) => file.path === path)?.tests
      return {
        path,
        sites: sites.length,
        ran: sites.length - missed.length,
        ranges: lineRanges(missed.map(({ line }) => line)),
        tests: testsFor(touched, related)
      }
    })
    .filter(({ sites, ran: tested }) => sites === 0 || tested < sites)
}

export const PLACEHOLDER = 'TEST_FILES'

export const mutationCommand = ({ path, ranges, tests }) =>
  `pnpm test:mutation --mutate '${ranges.map(([from, to]) => `${path}:${from}-${to}`).join(',')}'` +
  ` --tests ${tests.length > 0 ? tests.join(',') : PLACEHOLDER}`
