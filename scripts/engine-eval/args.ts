/** The command line of `pnpm eval:engine`. */

import { VARIANTS, type VariantId } from './caseRecord'
import { PAGE_IDS } from './planted'

/** `second-run` is not for a person: the score phase starts it in a process of its own. */
const PHASES = ['build', 'score', 'all', 'second-run'] as const

export interface EvalArgs {
  phase: (typeof PHASES)[number]
  variant: VariantId
  engine: 'key'
  captures: number
}

// Ruling 2 of the engine plan runs the evaluation at this size.
const DEFAULT_CAPTURES = 1000
// What the launcher adds before the arguments it passes on.
export const LAUNCHER_ARGS = ['--no-sandbox', '--ozone-platform=x11']

/**
 * Reads the arguments after the app's path. It refuses by name what it does not act on: a run
 * that ignored `--engine=real` would read as a score of the real engine.
 */
export function parseArgs(argv: readonly string[]): EvalArgs {
  const args: EvalArgs = {
    phase: 'all',
    variant: 'a',
    engine: 'key',
    captures: DEFAULT_CAPTURES
  }
  let sized = false
  for (const arg of argv) {
    if (LAUNCHER_ARGS.includes(arg)) continue
    const [name, value] = arg.split(/=(.*)/s)
    if (name === '--engine') {
      if (value === 'real') throw new Error('No real engine is wired yet')
      args.engine = oneOf(name, value, ['key'])
    } else if (name === '--eval-phase') {
      args.phase = oneOf(name, value, PHASES)
    } else if (name === '--variant') {
      args.variant = oneOf(name, value, Object.keys(VARIANTS) as VariantId[])
    } else if (name === '--eval-captures') {
      sized = true
      args.captures = /^\d+$/.test(value ?? '') ? Number(value) : NaN
      if (!(args.captures >= PAGE_IDS.length)) {
        throw new Error(
          `--eval-captures must be a whole number of at least ${PAGE_IDS.length}, the planted pages`
        )
      }
    } else {
      throw new Error(`Unknown argument ${arg}`)
    }
  }
  if (sized && (args.phase === 'score' || args.phase === 'second-run')) {
    throw new Error(`--eval-captures sizes a build, and --eval-phase=${args.phase} makes none`)
  }
  return args
}

function oneOf<T extends string>(name: string, value: string, allowed: readonly T[]): T {
  const found = allowed.find((one) => one === value)
  if (!found) throw new Error(`${name} must be one of ${allowed.join(', ')}, not ${value}`)
  return found
}
