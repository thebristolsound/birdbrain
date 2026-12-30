import { afterEach, describe, expect, it } from 'vitest'
import { spawn, type ChildProcess } from 'child_process'
import { copyFileSync, mkdtempSync, readFileSync, readlinkSync, realpathSync, rmSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import {
  commandLineReader,
  killRefused,
  readProcCommandLine,
  switchesRefusal,
  type CommandLine
} from '@main/services/launchedBrowser/commandLine'

const PID = 4242
const SET = [
  '--user-data-dir=/home/op/Birdbrain Data/session/chromium',
  '--remote-debugging-pipe',
  '--no-first-run',
  '--proxy-server=socks5://127.0.0.1:9050',
  'about:blank'
]
const ADVICE =
  'Birdbrain closed it. Choose the browser program itself in Settings → Capture, not a launcher ' +
  'that adds switches.'

// The refusal for a browser process whose command line is `line`, or that throws it.
async function refusalOf(line: CommandLine | Error, processInfo?: unknown) {
  const asked: number[] = []
  const refusal = await switchesRefusal({
    label: 'Chromium',
    args: SET,
    askProcesses: async () => processInfo ?? [{ type: 'browser', id: PID, cpuTime: 0 }],
    readCommandLine: (pid) => {
      asked.push(pid)
      if (line instanceof Error) throw line
      return line
    }
  })
  const code = (refusal as { code?: unknown } | null)?.code
  return { code, message: refusal?.message, passed: refusal === null, asked }
}

// The two forms a running browser shows: its arguments apart, and joined by spaces once it has
// named its process after them.
const FORMS: Array<[string, (args: string[]) => CommandLine]> = [
  ['apart', (args) => ({ args })],
  ['joined', (args) => ({ joined: args.join(' ') })]
]

const added = (said: string) => ({
  code: 'BROWSER_SWITCHES_ADDED',
  message: `Chromium started with more than the switches Birdbrain set: ${said}. ${ADVICE}`
})

describe.each(FORMS)('switchesRefusal, arguments %s', (_, line) => {
  it("passes a command line that holds Birdbrain's arguments and nothing else", async () => {
    expect(await refusalOf(line(SET))).toMatchObject({ passed: true, asked: [PID] })
  })

  it.each([
    ['in front', ['--load-extension=/home/op/secret-ext', ...SET]],
    ['behind', [...SET, '--load-extension=/home/op/secret-ext']],
    ['between', [...SET.slice(0, 2), '--load-extension=/home/op/secret-ext', ...SET.slice(2)]]
  ])('refuses a switch added %s, naming it without its value', async (_where, args) => {
    expect(await refusalOf(line(args))).toMatchObject(added('--load-extension'))
  })

  it('names each added switch once, in the order found', async () => {
    const extra = ['--password-store=basic', '--incognito', '--password-store=gnome-libsecret']
    expect(await refusalOf(line([...extra, ...SET]))).toMatchObject(
      added('--password-store, --incognito')
    )
  })

  it("passes Birdbrain's arguments in another order", async () => {
    expect(await refusalOf(line([...SET].reverse()))).toMatchObject({ passed: true })
  })

  it.each([
    ['a switch', '--no-sandbox', '--no-sandbox'],
    ['an empty argument', '', 'other text'],
    ['a space', ' ', 'other text']
  ])("refuses %s added to Birdbrain's arguments in another order", async (_what, extra, said) => {
    const reversed = [...SET].reverse()
    const args = [...reversed.slice(0, 2), extra, ...reversed.slice(2)]
    expect(await refusalOf(line(args))).toMatchObject(added(said))
  })

  it.each([
    ['with the same value', '--proxy-server=socks5://127.0.0.1:9050'],
    ['with another value', '--proxy-server=http://op:hunter2@10.0.0.9:3128'],
    ['with a longer value', '--proxy-server=socks5://127.0.0.1:90501']
  ])("counts a repeat of Birdbrain's own switch %s as added", async (_value, repeat) => {
    expect(await refusalOf(line([repeat, ...SET]))).toMatchObject(added('--proxy-server'))
  })

  it.each([
    [['https://a.test/?token=hunter2'], 'other text'],
    [['about:blank'], 'other text'],
    [['--'], 'other text'],
    [[''], 'other text'],
    [['--no-sandbox', 'https://a.test/?token=hunter2'], '--no-sandbox, other text']
  ])('describes added text that is no switch, and does not quote it: %j', async (extra, said) => {
    expect(await refusalOf(line([...SET, ...extra]))).toMatchObject(added(said))
  })

  it.each([
    ["one of Birdbrain's own arguments missing", SET.slice(1)],
    ['one missing and one added', ['--no-sandbox', ...SET.slice(1)]],
    ['one cut short', [...SET.slice(0, -1), 'about:blan']],
    ['no argument', []]
  ])('does not pass a command line with %s', async (_what, args) => {
    expect(await refusalOf(line(args))).toMatchObject({
      code: 'BROWSER_SWITCHES_UNCHECKED',
      message:
        'Birdbrain could not check the switches Chromium started with: its command line lacks ' +
        `a switch Birdbrain set. ${ADVICE}`
    })
  })
})

describe('switchesRefusal', () => {
  it.each([
    ['a word', '--load-extension=/home/op/case notes/ext', '--load-extension'],
    ['a word with a dash', '--proxy-auth=op:my -hunter2', '--proxy-auth']
  ])('does not show the end of an added value that holds a space, %s', async (_, extra, name) => {
    expect(await refusalOf({ args: [extra, ...SET] })).toMatchObject(added(name))
    expect(await refusalOf({ joined: [extra, ...SET].join(' ') })).toMatchObject(
      added(`${name}, other text`)
    )
  })

  // The joined form cannot tell the end of a value from a switch when it starts with two dashes.
  it('names such an end that starts with two dashes in the joined form alone', async () => {
    const extra = '--proxy-auth=op:my --word=rest'
    expect(await refusalOf({ args: [extra, ...SET] })).toMatchObject(added('--proxy-auth'))
    expect(await refusalOf({ joined: [extra, ...SET].join(' ') })).toMatchObject(
      added('--proxy-auth, --word')
    )
  })

  it('names an added switch with one dash only where the arguments are apart', async () => {
    expect(await refusalOf({ args: ['-incognito', ...SET] })).toMatchObject(added('-incognito'))
    expect(await refusalOf({ joined: ['-incognito', ...SET].join(' ') })).toMatchObject(
      added('other text')
    )
  })

  it('does not pass a command line it cannot read', async () => {
    expect(await refusalOf(new Error('EACCES: permission denied'))).toMatchObject({
      code: 'BROWSER_SWITCHES_UNCHECKED',
      message:
        'Birdbrain could not check the switches Chromium started with: its command line could ' +
        'not be read (EACCES: permission denied). Birdbrain closed it.'
    })
  })

  it.each([
    ['no browser entry', [{ type: 'renderer', id: PID }]],
    ['a list that is not one', {}],
    ['an empty list', []],
    ['an id that is no process id', [{ type: 'browser', id: 0 }]],
    ['an id that is text', [{ type: 'browser', id: '../1' }]]
  ])('does not pass a reply with %s, and reads nothing', async (_, processInfo) => {
    expect(await refusalOf({ args: SET }, processInfo)).toMatchObject({
      code: 'BROWSER_SWITCHES_UNCHECKED',
      message:
        'Birdbrain could not check the switches Chromium started with: it named no browser ' +
        'process. Birdbrain closed it.',
      asked: []
    })
  })

  it('does not pass a browser that does not answer the question', async () => {
    const refusal = await switchesRefusal({
      label: 'Chromium',
      args: SET,
      askProcesses: async () => {
        throw new Error('SystemInfo.getProcessInfo was not answered within 20 ms')
      },
      readCommandLine: () => ({ args: SET })
    })
    expect(refusal).toMatchObject({
      code: 'BROWSER_SWITCHES_UNCHECKED',
      message:
        'Birdbrain could not check the switches Chromium started with: ' +
        'SystemInfo.getProcessInfo was not answered within 20 ms. Birdbrain closed it.'
    })
  })
})

describe('killRefused', () => {
  // The refusal for a browser process with an added switch, or with one of its own missing.
  async function refusalFor(args: string[]): Promise<Error> {
    const refusal = await switchesRefusal({
      label: 'Chromium',
      args: SET,
      askProcesses: async () => [{ type: 'browser', id: PID, cpuTime: 0 }],
      readCommandLine: () => ({ args })
    })
    if (!refusal) throw new Error('the browser was not refused')
    return refusal
  }

  // What is killed when the process holds `now` as the kill comes.
  function killedWith(refusal: Error, now: CommandLine | Error): Array<[number, string]> {
    const killed: Array<[number, string]> = []
    killRefused(
      refusal,
      SET,
      () => {
        if (now instanceof Error) throw now
        return now
      },
      (pid, signal) => killed.push([pid, signal])
    )
    return killed
  }

  it.each(FORMS)(
    "kills the process that still holds the spawn's arguments, %s",
    async (_, line) => {
      const args = ['--no-sandbox', ...SET]
      expect(killedWith(await refusalFor(args), line(args))).toEqual([[PID, 'SIGKILL']])
    }
  )

  it.each<[string, CommandLine | Error]>([
    ['another program', { args: ['-c', 'sleep 60'] }],
    [
      "a browser on another launch's profile",
      { args: ['--user-data-dir=/home/op/other', ...SET.slice(1)] }
    ],
    ['a process with no argument', { args: [] }],
    ['a process it cannot read', new Error('ENOENT')]
  ])('leaves alone %s that has the id by then', async (_, now) => {
    expect(killedWith(await refusalFor(['--no-sandbox', ...SET]), now)).toEqual([])
  })

  it('kills nothing after a refusal that could not tell whose process it read', async () => {
    const refusal = await refusalFor(SET.slice(1))
    expect(refusal).toMatchObject({ code: 'BROWSER_SWITCHES_UNCHECKED' })
    expect(killedWith(refusal, { args: SET })).toEqual([])
  })

  it('does not throw when the process goes before the signal reaches it', async () => {
    const args = ['--no-sandbox', ...SET]
    const refusal = await refusalFor(args)
    const gone = (): never => {
      throw new Error('kill ESRCH')
    }
    expect(() => killRefused(refusal, SET, () => ({ args }), gone)).not.toThrow()
  })
})

describe('commandLineReader', () => {
  it('reads the command line on Linux alone', () => {
    expect(commandLineReader('linux')).toBe(readProcCommandLine)
    expect(commandLineReader('win32')).toBeNull()
    expect(commandLineReader('darwin')).toBeNull()
  })
})

describe.skipIf(process.platform !== 'linux')('readProcCommandLine', () => {
  let child: ChildProcess | undefined

  afterEach(() => {
    child?.kill('SIGKILL')
    child = undefined
  })

  // A shell that waits for its input, under the arguments given. `argv0` is the program name its
  // command line starts with.
  async function running(args: string[], argv0?: string, program = '/bin/sh'): Promise<number> {
    child = spawn(program, args, { argv0, stdio: ['pipe', 'pipe', 'ignore'] })
    // Its first output comes from the program itself, so the command line is the final one.
    child.stdin?.write('echo up\n')
    await new Promise((resolve) => child?.stdout?.once('data', resolve))
    return child.pid as number
  }

  it("reads a running process's arguments as they were passed", async () => {
    const args = ['-s', '--', '--name=two words', '', 'ünïcode', '']
    expect(readProcCommandLine(await running(args))).toEqual({ args })
  })

  // Chromium 149 and 159 overwrite their arguments with one text, the path of the program file and
  // the arguments joined by spaces, wherever the environment names a session bus.
  it('reads the arguments of a process that named itself after them as one text', async () => {
    const program = realpathSync('/bin/sh')
    expect(readProcCommandLine(await running([], `${program} --name=two words --last`))).toEqual({
      joined: '--name=two words --last'
    })
  })

  it('reads that text when an update has replaced the program file since the start', async () => {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), 'birdbrain-command-line-')))
    try {
      const program = join(dir, 'browser')
      copyFileSync('/bin/sh', program)
      const pid = await running([], `${program} --name --last`, program)
      rmSync(program)
      expect(readlinkSync(`/proc/${pid}/exe`)).toBe(`${program} (deleted)`)
      expect(readProcCommandLine(pid)).toEqual({ joined: '--name --last' })
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('reads no argument from a process with none, or with a name it cannot place', async () => {
    expect(readProcCommandLine(await running([]))).toEqual({ args: [] })
    child?.kill('SIGKILL')
    expect(readProcCommandLine(await running([], 'other --name'))).toEqual({ args: [] })
  })

  it('throws for an empty command line, as a process that has exited shows', async () => {
    const pid = await running([])
    // Stopped by a signal while this process has not yet collected it, it is a zombie.
    process.kill(pid, 'SIGKILL')
    const deadline = Date.now() + 5_000
    while (readFileSync(`/proc/${pid}/cmdline`, 'utf8') !== '' && Date.now() < deadline);
    expect(() => readProcCommandLine(pid)).toThrow('it is empty')
  })

  it('lets killRefused end the running process it read, and no other', async () => {
    const args = ['-s', '--', '--name=two words']
    const pid = await running([...args, '--added'])
    const exited = new Promise((resolve) => child?.once('exit', (_, signal) => resolve(signal)))
    const refusal = await switchesRefusal({
      label: 'Chromium',
      args,
      askProcesses: async () => [{ type: 'browser', id: pid, cpuTime: 0 }],
      readCommandLine: readProcCommandLine
    })
    expect(refusal).toMatchObject({ code: 'BROWSER_SWITCHES_ADDED' })
    // Checked against another launch's arguments, no signal is sent. The process could still be
    // read just after a wrong one, so the calls are what is checked.
    const signalled: number[] = []
    killRefused(refusal as Error, [...args, '--other'], readProcCommandLine, (id) =>
      signalled.push(id)
    )
    expect(signalled).toEqual([])
    killRefused(refusal as Error, args, readProcCommandLine)
    expect(await exited).toBe('SIGKILL')
  })

  it('throws for a process that does not exist', () => {
    expect(() => readProcCommandLine(2 ** 30)).toThrow('ENOENT')
  })
})
