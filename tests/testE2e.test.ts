import { describe, expect, it, vi } from 'vitest'
import { join } from 'path'
import {
  run
  // @ts-expect-error - build script with no type declarations; the tsconfigs exclude scripts/
} from '../scripts/test-e2e.mjs'

type Env = Record<string, string>
type Result = { status?: number | null; signal?: string; error?: Error & { code?: string } }

const PLAYWRIGHT = ['/bin/node', join('node_modules', '@playwright', 'test', 'cli.js'), 'test']

const drive = ({
  argv = [],
  env = {},
  platform = 'linux',
  result = { status: 0 }
}: {
  argv?: string[]
  env?: Env
  platform?: string
  result?: Result
} = {}) => {
  const calls: { command: string[]; env: Env; stdio: string }[] = []
  const errors: string[] = []
  const code = run(argv, {
    env,
    platform,
    execPath: '/bin/node',
    spawn: (command: string, args: string[], options: { env: Env; stdio: string }) => {
      calls.push({ command: [command, ...args], env: options.env, stdio: options.stdio })
      return result
    },
    stderr: (text: string) => errors.push(text)
  })
  expect(calls).toHaveLength(1)
  return { code, call: calls[0], errors: errors.join('\n') }
}

const missing = (command: string) =>
  Object.assign(new Error(`spawnSync ${command} ENOENT`), { code: 'ENOENT' })

const SCREEN = '--server-args=-screen 0 1280x1024x24'

describe('test-e2e on Linux with no display', () => {
  it('runs Playwright under xvfb-run', () => {
    const { code, call, errors } = drive()
    expect(code).toBe(0)
    expect(call.command).toEqual(['xvfb-run', '--auto-servernum', SCREEN, ...PLAYWRIGHT])
    expect(call.stdio).toBe('inherit')
    expect(errors).toBe('')
  })

  it('reads an empty display variable as no display', () => {
    const { call } = drive({ env: { DISPLAY: '', WAYLAND_DISPLAY: '' } })
    expect(call.command[0]).toBe('xvfb-run')
  })

  it('points Electron at X11 and drops ELECTRON_RUN_AS_NODE, leaving the caller environment', () => {
    const env = { HOME: '/home/a', XDG_SESSION_TYPE: 'wayland', ELECTRON_RUN_AS_NODE: '1' }
    const { call } = drive({ env })
    expect(call.env).toEqual({ HOME: '/home/a', XDG_SESSION_TYPE: 'x11' })
    expect(env).toEqual({
      HOME: '/home/a',
      XDG_SESSION_TYPE: 'wayland',
      ELECTRON_RUN_AS_NODE: '1'
    })
  })

  it('names the display, the package and DISPLAY when xvfb-run is missing', () => {
    const { code, errors } = drive({ result: { status: null, error: missing('xvfb-run') } })
    expect(code).toBe(1)
    expect(errors).toContain('need a display')
    expect(errors).toMatch(/\bxvfb on Debian and Ubuntu/)
    expect(errors).toMatch(/\bxorg-server-xvfb on Arch/)
    expect(errors).toContain('set DISPLAY')
  })

  it('reports another start failure of xvfb-run as itself', () => {
    const error = Object.assign(new Error('spawnSync xvfb-run EACCES'), { code: 'EACCES' })
    const { code, errors } = drive({ result: { status: null, error } })
    expect(code).toBe(1)
    expect(errors).toBe('test:e2e: cannot start xvfb-run: spawnSync xvfb-run EACCES')
  })
})

describe('test-e2e with a display, or off Linux', () => {
  it.each([
    ['DISPLAY set', 'linux', { DISPLAY: ':0' }],
    ['only WAYLAND_DISPLAY set', 'linux', { WAYLAND_DISPLAY: 'wayland-0' }],
    ['macOS', 'darwin', {}],
    ['Windows', 'win32', {}]
  ])(
    'starts Playwright directly with the environment unchanged: %s',
    (_name, platform, display) => {
      const env = { ...display, XDG_SESSION_TYPE: 'wayland', ELECTRON_RUN_AS_NODE: '1' }
      const { code, call } = drive({ platform, env })
      expect(code).toBe(0)
      expect(call.command).toEqual(PLAYWRIGHT)
      expect(call.env).toEqual(env)
    }
  )

  it('does not blame the display when Playwright itself cannot start', () => {
    const { code, errors } = drive({
      env: { DISPLAY: ':0' },
      result: { status: null, error: missing('/bin/node') }
    })
    expect(code).toBe(1)
    expect(errors).toBe('test:e2e: cannot start /bin/node: spawnSync /bin/node ENOENT')
  })
})

describe('test-e2e --virtual', () => {
  const desktop = { DISPLAY: ':0', WAYLAND_DISPLAY: 'wayland-1', XDG_SESSION_TYPE: 'wayland' }

  it('runs under xvfb-run on a desktop, and keeps the flag from Playwright', () => {
    const { code, call } = drive({ argv: ['--virtual', 'e2e/cases.spec.ts'], env: desktop })
    expect(code).toBe(0)
    expect(call.command).toEqual([
      'xvfb-run',
      '--auto-servernum',
      SCREEN,
      ...PLAYWRIGHT,
      'e2e/cases.spec.ts'
    ])
  })

  it('drops the desktop from the environment, so no window opens on it', () => {
    const { call } = drive({ argv: ['--virtual'], env: desktop })
    expect(call.env).toEqual({ XDG_SESSION_TYPE: 'x11' })
    expect(desktop).toMatchObject({ DISPLAY: ':0', WAYLAND_DISPLAY: 'wayland-1' })
  })

  it('says how to go without it when xvfb-run is missing', () => {
    const { code, errors } = drive({
      argv: ['--virtual'],
      env: desktop,
      result: { status: null, error: missing('xvfb-run') }
    })
    expect(code).toBe(1)
    expect(errors).toContain('xvfb-run is not installed')
    expect(errors).toContain('leave out --virtual')
  })

  it.each(['darwin', 'win32'])('fails on %s and starts nothing', (platform) => {
    const spawn = vi.fn()
    const errors: string[] = []
    const code = run(['--virtual'], {
      env: {},
      platform,
      execPath: '/bin/node',
      spawn,
      stderr: (text: string) => errors.push(text)
    })
    expect(code).toBe(1)
    expect(spawn).not.toHaveBeenCalled()
    expect(errors).toEqual(['test:e2e: --virtual works on Linux only, where xvfb-run exists.'])
  })
})

describe('test-e2e arguments and exit code', () => {
  const argv = ['e2e/cases.spec.ts', '--grep', 'a name with spaces']

  it('passes its arguments to Playwright, wrapped or not', () => {
    expect(drive({ argv }).call.command.slice(-3)).toEqual(argv)
    expect(drive({ argv, env: { DISPLAY: ':0' } }).call.command).toEqual([...PLAYWRIGHT, ...argv])
  })

  it('returns the exit code of a failing suite', () => {
    expect(drive({ result: { status: 3 } }).code).toBe(3)
  })

  it('counts a run ended by a signal as a failure', () => {
    expect(drive({ result: { status: null, signal: 'SIGTERM' } }).code).toBe(1)
  })
})
