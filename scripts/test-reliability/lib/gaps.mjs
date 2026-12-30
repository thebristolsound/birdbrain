// Which evidence-affecting files the mutation probe left untested. The probe samples 40 mutants
// under one time budget, so on a large change the one rule that matters can go unprobed while
// the counts line reads like a result.

import { matchEntry } from '../../jev-lens/backstop.mjs'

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

// One entry per changed blocking-tier file that has a site no mutant ran on, or no site at all.
export const evidenceGaps = ({ changes, mutation, entries }) => {
  const touched = changes.unitTests.filter(({ status }) => status !== 'D').map(({ path }) => path)
  return mutation.coverage
    .filter(({ sites, missedLines }) => sites === 0 || missedLines.length > 0)
    .filter(({ path }) => matchEntry(entries, path)?.tier === 'blocking')
    .map(({ path, sites, missedLines }) => {
      // The probe knows which tests import a file only once it has run that file's baseline.
      const related = mutation.files.find((file) => file.path === path)?.tests ?? touched
      return {
        path,
        sites,
        probed: sites - missedLines.length,
        ranges: lineRanges(missedLines),
        tests: touched.filter((test) => related.includes(test))
      }
    })
}
