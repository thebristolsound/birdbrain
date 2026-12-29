import { DEFAULT_LIMIT } from './budget.mjs'

export const PEOPLE = { rowan: 'Rowan Pike', imani: 'Imani Cole' }

export const USAGE = `usage: pnpm session:shared-case <command>
  start [--limit <n>]        open both copies and the websites, and stay running
                             (--limit: desk commands per person, ${DEFAULT_LIMIT} by default)
  desk <person> <command>    one person's desk: ${Object.keys(PEOPLE).join(' or ')}
  check                      compare what the two copies hold, and print the answer
  stop                       close both copies; pictures, diaries and the chat are kept`

/** Reads the command line, or throws with what is wrong with it. */
export function parseArgs([command, ...rest]) {
  if (command === 'start') {
    if (rest.length === 0) return { command, limit: DEFAULT_LIMIT }
    if (rest.length !== 2 || rest[0] !== '--limit' || !/^[1-9]\d*$/.test(rest[1])) {
      throw new Error('start takes only --limit <n>, with n 1 or more')
    }
    return { command, limit: Number(rest[1]) }
  }
  if (command === 'desk') {
    const [person, tool, ...args] = rest
    if (!Object.hasOwn(PEOPLE, person ?? '')) throw new Error(`no desk for "${person ?? ''}"`)
    if (!tool) throw new Error('name a desk command, such as look')
    return { command, person, tool, args }
  }
  if (command === 'check' || command === 'stop') {
    if (rest.length > 0) throw new Error(`${command} takes no options`)
    return { command }
  }
  throw new Error(`unknown command "${command ?? ''}"`)
}
