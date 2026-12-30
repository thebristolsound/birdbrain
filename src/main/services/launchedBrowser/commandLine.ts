import { readFileSync, readlinkSync } from 'fs'

// The check that the browser runs with Birdbrain's argument list and nothing else (#2073; spec,
// "Birdbrain owns the whole argument list"). A program the Operator chose can be a launcher that
// adds switches from a file of its own before it starts the browser, so the launch reads the
// command line of the process the browser names as its own, not of the process spawned: a
// launcher that stays as the browser's parent has a clean one. Linux only; a Windows check waits
// for a measured run there, and until then a launch on Windows is not checked.

// A process's arguments after the program: apart, or `joined` by spaces into one text, where the
// ends of an argument that holds a space cannot be told.
export type CommandLine = { args: readonly string[] } | { joined: string }

// Throws when the command line of the process cannot be read.
export type ReadCommandLine = (pid: number) => CommandLine

/**
 * `/proc/<pid>/cmdline` ends each argument with a NUL. Chrome for Testing 149 and 159 overwrite
 * theirs as they start, before they answer a command, when the environment holds
 * `DBUS_SESSION_BUS_ADDRESS`, as a desktop session's does: one text holds the path of the program
 * file, then the switches, then the other arguments, joined by spaces.
 */
export function readProcCommandLine(pid: number): CommandLine {
  const text = readFileSync(`/proc/${pid}/cmdline`, 'utf8')
  const title = text.replace(/\0+$/, '')
  if (title === '') throw new Error('it is empty')
  if (title.includes('\0')) return { args: text.replace(/\0$/, '').split('\0').slice(1) }
  // As Chromium writes the path: the kernel adds the suffix once an update has replaced the file.
  const program = readlinkSync(`/proc/${pid}/exe`).replace(/ \(deleted\)$/, '')
  return title.startsWith(`${program} `)
    ? { joined: title.slice(program.length + 1) }
    : { args: [] }
}

// Null where the command line is not checked.
export function commandLineReader(
  platform: NodeJS.Platform = process.platform
): ReadCommandLine | null {
  return platform === 'linux' ? readProcCommandLine : null
}

// The `browser` entry of a `SystemInfo.getProcessInfo` reply, read without trusting its shape: in
// port mode the listener may be another program, and a throw here would skip closing the browser.
export function browserProcessIn(processInfo: unknown): { id: unknown } | undefined {
  if (!Array.isArray(processInfo)) return undefined
  const found: unknown = processInfo.find(
    (entry: unknown) => (entry as { type?: unknown } | null)?.type === 'browser'
  )
  return found as { id: unknown } | undefined
}

// What the process was given beyond `args`, counting repeats: a second `--proxy-server` is one too
// many. Null when it lacks one of `args`.
function addedTo(args: readonly string[], line: CommandLine): string[] | null {
  if ('args' in line) {
    const left = [...line.args]
    for (const arg of args) {
      const at = left.indexOf(arg)
      if (at === -1) return null
      left.splice(at, 1)
    }
    return left
  }
  if (line.joined === args.join(' ')) return []
  let left = ` ${line.joined} `
  for (const arg of args) {
    const at = left.indexOf(` ${arg} `)
    if (at === -1) return null
    left = `${left.slice(0, at)} ${left.slice(at + arg.length + 2)}`
  }
  // Each argument leaves with one of the spaces beside it, so one space is left when nothing was
  // added, whatever the order, and more when an empty argument was.
  if (left === ' ') return []
  // A word may be the end of an added value that holds a space, so one that does not start with
  // `--` is replaced by an empty one, which is never named. An end that does start with `--` looks
  // like a switch and is named as one.
  const words = left.split(' ').filter((word) => word !== '')
  return words.length > 0 ? words.map((word) => (word.startsWith('--') ? word : '')) : ['']
}

const SWITCH_NAME = /^--?[A-Za-z0-9][\w.-]*(?==|$)/

// Each added switch by name, once. A value can hold a path or a password, so what follows the `=`
// is left out, and text that is no switch, such as a page address, is mentioned rather than quoted.
function describeAdded(added: readonly string[]): string {
  const names = added.map((arg) => SWITCH_NAME.exec(arg)?.[0] ?? null)
  return [
    ...new Set(names.filter((name) => name !== null)),
    ...(names.includes(null) ? ['other text'] : [])
  ].join(', ')
}

const ADVICE =
  ' Choose the browser program itself in Settings → Capture, not a launcher that adds switches.'

interface SwitchesCheck {
  label: string
  // The list given to the spawn.
  args: readonly string[]
  // The `processInfo` of the browser's `SystemInfo.getProcessInfo` reply.
  askProcesses: () => Promise<unknown>
  readCommandLine: ReadCommandLine
}

/**
 * Why the launch must be refused, or null when the browser process holds the spawn's arguments and
 * no other. A command line that cannot be read, or that lacks one of those arguments and so may
 * not be this browser's, refuses too: an unchecked launch never passes.
 */
export async function switchesRefusal({
  label,
  args,
  askProcesses,
  readCommandLine
}: SwitchesCheck): Promise<Error | null> {
  const unchecked = (why: string, advice = ''): Error =>
    Object.assign(
      new Error(
        `Birdbrain could not check the switches ${label} started with: ${why}. ` +
          `Birdbrain closed it.${advice}`
      ),
      { code: 'BROWSER_SWITCHES_UNCHECKED' }
    )

  let processInfo: unknown
  try {
    processInfo = await askProcesses()
  } catch (error) {
    return unchecked(messageOf(error))
  }
  const pid = browserProcessIn(processInfo)?.id
  if (typeof pid !== 'number' || !Number.isSafeInteger(pid) || pid < 1) {
    return unchecked('it named no browser process')
  }
  let commandLine: CommandLine
  try {
    commandLine = readCommandLine(pid)
  } catch (error) {
    return unchecked(`its command line could not be read (${messageOf(error)})`)
  }
  const added = addedTo(args, commandLine)
  if (added === null) return unchecked('its command line lacks a switch Birdbrain set', ADVICE)
  if (added.length === 0) return null
  return Object.assign(
    new Error(
      `${label} started with more than the switches Birdbrain set: ${describeAdded(added)}. ` +
        `Birdbrain closed it.${ADVICE}`
    ),
    { code: 'BROWSER_SWITCHES_ADDED', browserPid: pid }
  )
}

export type KillProcess = (pid: number, signal: NodeJS.Signals) => unknown

/**
 * Kills the browser process a refusal names in `browserPid`: `BROWSER_SWITCHES_ADDED`, and port
 * mode's `BROWSER_PORT_NOT_OURS` for a process that holds the spawn's arguments and no other. Its
 * command line is read again just before the kill and must still hold every argument of the spawn,
 * the profile folder among them, so a process that took the id since is left alone. Any other
 * refusal carries no id and kills nothing: the process named may not be this browser's. Where
 * `commandLineReader` gives no reader no refusal carries one, so nothing is killed there either.
 */
export function killRefused(
  refusal: Error,
  args: readonly string[],
  readCommandLine: ReadCommandLine,
  kill: KillProcess = (pid, signal) => process.kill(pid, signal)
): void {
  const { browserPid } = refusal as { browserPid?: number }
  if (browserPid === undefined) return
  try {
    if (addedTo(args, readCommandLine(browserPid)) !== null) kill(browserPid, 'SIGKILL')
  } catch {
    // It has gone, or it cannot be read or signalled, so there is nothing safe left to do.
  }
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}
