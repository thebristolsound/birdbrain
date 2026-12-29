export const USAGE = `usage: pnpm stress:shared-case [options]

  --copies <2-8>    how many copies of the app share the Case (default 3)
  --steps <n>       how many steps to walk; every copy acts at each step (default 60)
  --seed <n>        repeats most of an earlier run's choices (default: picked and printed)
  --kill <0-1>      chance per step of ending one copy during a sync and starting it again
                    (default 0.1)
  --revoke          the Owner revokes the last copy halfway through; needs 3 copies
  --self-test       damage one copy at the end; the run then passes only if the checker sees it
  --keep            keep the throwaway profiles; a run that finds problems always keeps them
  --out <dir>       where report.json goes (default: a new folder in the temporary directory)

Exit codes: 0 no problems; 1 problems found, a copy that died or did not open again included;
2 the run could not start or finish.`

const number = (name, text, { min, max, whole = true }) => {
  const value = text === undefined || text.trim() === '' ? NaN : Number(text)
  if (!(value >= min && value <= max) || (whole && !Number.isInteger(value)))
    throw new Error(`${name} needs ${whole ? 'a whole number' : 'a number'} from ${min} to ${max}`)
  return value
}

const VALUES = {
  '--copies': (options, text) => {
    options.copies = number('--copies', text, { min: 2, max: 8 })
  },
  '--steps': (options, text) => {
    options.steps = number('--steps', text, { min: 1, max: 100_000 })
  },
  '--seed': (options, text) => {
    options.seed = number('--seed', text, { min: 0, max: 0xffffffff })
  },
  '--kill': (options, text) => {
    options.kill = number('--kill', text, { min: 0, max: 1, whole: false })
  },
  '--out': (options, text) => {
    if (!text) throw new Error('--out needs a folder')
    options.out = text
  }
}
const SWITCHES = {
  '--revoke': 'revoke',
  '--self-test': 'selfTest',
  '--keep': 'keep',
  '--help': 'help'
}

/** @param {string[]} argv @param {() => number} [randomSeed] */
export function parseArgs(argv, randomSeed = () => Math.floor(Math.random() * 1_000_000)) {
  const options = { copies: 3, steps: 60, kill: 0.1, revoke: false, selfTest: false, keep: false }
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]
    if (SWITCHES[arg]) options[SWITCHES[arg]] = true
    else if (VALUES[arg]) VALUES[arg](options, argv[++i])
    else throw new Error(`unknown option ${arg}`)
  }
  if (options.revoke && options.copies < 3)
    throw new Error('--revoke needs at least 3 copies, so that two are left to sync')
  options.seed ??= randomSeed()
  return options
}
