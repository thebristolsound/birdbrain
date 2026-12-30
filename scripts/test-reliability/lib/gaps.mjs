// Which evidence-affecting files the mutation probe left untested. The probe samples 40 mutants
// under one time budget, so on a large change the one rule that matters can go unprobed while
// the counts line reads like a result.

import { matchEntry } from '../../jev-lens/backstop.mjs'

// Sites this close share one range, so a changed function reads as one range and not as ten.
const MAX_GAP = 10

// Fixtures and test helpers sit under the blocking-tier globs, and hold no behaviour to pin.
const TEST_SUPPORT = /(^|\/)tests\//

// Stryker mutates only code that lies wholly inside a range, so a range covers the whole
// expression a site changes. One of more than ten lines, such as a component's `return`, counts as
// the site's own line, because the rest would bring in lines the branch did not change.
export const lineRanges = (sites) => {
  const spans = sites.map(({ line, from, to }) => (to - from < MAX_GAP ? [from, to] : [line, line]))
  const ranges = []
  for (const [from, to] of spans.sort(([a], [b]) => a - b)) {
    const last = ranges.at(-1)
    if (last && from - last[1] <= MAX_GAP) last[1] = Math.max(last[1], to)
    else ranges.push([from, to])
  }
  return ranges
}

// One entry per changed blocking-tier file that has a site no mutant ran on, or no site at all.
// The files the probe never edits, such as `src/main/index.ts`, are among the second kind.
export const evidenceGaps = ({ changes, mutation, entries }) => {
  const touched = changes.unitTests.filter(({ status }) => status !== 'D').map(({ path }) => path)
  const other = changes.other
    .filter(({ status, path }) => status !== 'D' && !TEST_SUPPORT.test(path))
    .map(({ path }) => ({ path, sites: 0, missed: [] }))
  return [...mutation.coverage, ...other]
    .filter(({ sites, missed }) => sites === 0 || missed.length > 0)
    .filter(({ path }) => matchEntry(entries, path)?.tier === 'blocking')
    .map(({ path, sites, missed }) => {
      // The probe knows which tests import a file only once that file's baseline has reported.
      const file = mutation.files.find((entry) => entry.path === path)
      const known = file?.outcome === 'no-tests' || file?.tests?.length > 0
      return {
        path,
        sites,
        probed: sites - missed.length,
        ranges: lineRanges(missed),
        tests: known ? touched.filter((test) => file.tests.includes(test)) : touched
      }
    })
}
