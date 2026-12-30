/** The command line of `pnpm eval:engine`. */

import { PAGE_IDS } from './planted'

export interface EvalArgs {
  captures: number
}

// Ruling 2 of the engine plan runs the evaluation at this size.
const DEFAULT_CAPTURES = 1000
// What the launcher adds before the arguments it passes on.
const LAUNCHER_ARGS = new Set(['--no-sandbox', '--ozone-platform=x11'])

/**
 * Reads the arguments after the app's path. Only the build of variant A exists, so anything else
 * is refused by name: a run that ignored `--engine=real` would read as a score.
 */
export function parseArgs(argv: readonly string[]): EvalArgs {
  let captures = DEFAULT_CAPTURES
  for (const arg of argv) {
    if (LAUNCHER_ARGS.has(arg)) continue
    const [name, value] = arg.split(/=(.*)/s)
    if (name === '--engine') {
      throw new Error(
        value === 'real' ? 'No real engine is wired yet' : `No engine named ${value} is wired yet`
      )
    } else if (name === '--eval-phase') {
      if (value !== 'build') throw new Error(`--eval-phase must be build, not ${value}`)
    } else if (name === '--variant') {
      if (value !== 'a') throw new Error(`--variant must be a, not ${value}`)
    } else if (name === '--eval-captures') {
      captures = /^\d+$/.test(value ?? '') ? Number(value) : NaN
      if (!(captures >= PAGE_IDS.length)) {
        throw new Error(
          `--eval-captures must be a whole number of at least ${PAGE_IDS.length}, the planted pages`
        )
      }
    } else {
      throw new Error(`Unknown argument ${arg}`)
    }
  }
  return { captures }
}
