import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync
} from 'fs'
import { createServer as createHttpServer } from 'http'
import type { AddressInfo } from 'net'
import { tmpdir } from 'os'
import { join } from 'path'
import {
  COMPANION_EXTENSION_ID,
  TRANSACTION_RECORD_RESOURCE_BYTES,
  TRANSACTION_RECORD_TOTAL_BYTES
} from '@shared/constants'
import type { KnownEgress, LaunchedBrowserTab } from '@shared/types'
import { createCdpClient, type CdpSession } from '@main/services/launchedBrowser/cdpClient'
import type { TargetInfo } from '@main/services/launchedBrowser/commands'
import { buildLaunchArgs } from '@main/services/launchedBrowser/launchArgs'
import {
  browserSocketUrl,
  COMPONENT_EXTENSION_IDS,
  LAUNCHER_TIMEOUTS,
  JSON_VERSION_MAX_BYTES,
  pickFreePort,
  readJsonVersion,
  TAB_TEXT_LIMIT,
  launchBrowser,
  type LaunchHooks,
  type LauncherDeps
} from '@main/services/launchedBrowser/launcher'
import {
  createSessionProfile,
  removeSessionProfile,
  type PersonaProfile,
  type SessionProfile
} from '@main/services/launchedBrowser/profiles'
import {
  FAKE_VERSION,
  fakeBrowser,
  settle,
  targetInfo,
  type FakeBrowserOptions,
  type FakeBrowserProcess
} from '../../../helpers/fakeLaunchedBrowser'
import { buildSuiteLaunchArgs } from '../../../helpers/launchedBrowserSuite'

const CHROME = {
  family: 'chrome' as const,
  label: 'Google Chrome',
  executablePath: '/opt/google/chrome/chrome'
}
const DIRECT: KnownEgress = { kind: 'direct' }
const TOR: KnownEgress = { kind: 'tor', proxyUrl: 'socks5://127.0.0.1:9050', label: 'Tor' }
const INSTALLED_EXTENSION = 'abcdefghijklmnopabcdefghijklmnop'
const OTHER_EXTENSION = 'ponmlkjihgfedcbaponmlkjihgfedcba'

let sessionData: string

beforeEach(() => {
  sessionData = mkdtempSync(join(tmpdir(), 'birdbrain-launcher-'))
})

afterEach(() => {
  vi.useRealTimers()
  rmSync(sessionData, { recursive: true, force: true })
})

interface Setup {
  options?: FakeBrowserOptions
  egress?: KnownEgress
  hooks?: LaunchHooks
  deps?: Omit<LauncherDeps, 'spawn'>
  signal?: AbortSignal
  personaId?: string
  sessionProfile?: SessionProfile
}

function start(setup: Setup = {}) {
  const { options, egress = DIRECT, hooks, deps, signal, personaId, sessionProfile } = setup
  const fake = fakeBrowser(options)
  // The tab refresh is a timer; a test that wants it asks for it, so no other test's command
  // list depends on how long it ran.
  const launching = launchBrowser(
    {
      browser: CHROME,
      egress,
      sessionDataPath: sessionData,
      signal,
      hooks,
      personaId,
      sessionProfile
    },
    {
      spawn: fake.spawn,
      readCommandLine: fake.readCommandLine,
      ...deps,
      timeouts: { tabRefreshMs: 3_600_000, ...deps?.timeouts }
    }
  )
  // Asserted later; marked handled so an early rejection is not reported before then.
  launching.catch(() => {})
  return { ...fake, launching }
}

function profileDirOf(args: readonly string[]): string {
  const arg = args.find((value) => value.startsWith('--user-data-dir='))
  if (!arg) throw new Error('no --user-data-dir')
  return arg.slice('--user-data-dir='.length)
}

function sessionDirOf(args: readonly string[]): string {
  return join(profileDirOf(args), '..')
}

// The folder of a launch's throwaway profile; a launch under a Persona has none.
function throwawayDir(profile: SessionProfile | PersonaProfile): string {
  if (!('sessionDir' in profile)) throw new Error('the launch ran on a Persona profile')
  return profile.sessionDir
}

function paramsOf(commands: { method: string; sessionId?: string; params: object }[], at: string) {
  const found = commands.find(({ method, sessionId }) =>
    sessionId ? `${method}@${sessionId}` === at : method === at
  )
  if (!found) throw new Error(`${at} was not sent`)
  return found.params
}

async function launched(setup: Setup = {}) {
  const started = start(setup)
  const browser = await started.launching
  return { ...started, launched: browser }
}

function codeOf(error: unknown): unknown {
  return (error as { code?: unknown }).code
}

describe('launchBrowser: starting', () => {
  it('spawns the executable on a fresh session profile with the owned list, not detached', async () => {
    const { calls, launched: handle } = await launched()
    expect(calls).toHaveLength(1)
    const [{ command, args, options }] = calls
    const profileDir = profileDirOf(args)
    expect(command).toBe(CHROME.executablePath)
    expect(profileDir).toMatch(
      new RegExp(`^${sessionData}/launched-browsers/session-[0-9a-f-]{36}/chrome$`)
    )
    expect(args).toEqual(buildLaunchArgs({ profileDir, egress: DIRECT }))
    expect(options).toEqual({
      stdio: ['ignore', 'ignore', 'pipe', 'pipe', 'pipe'],
      detached: false
    })
    expect(handle.profile.profileDir).toBe(profileDir)
    expect(existsSync(profileDir)).toBe(true)
  })

  it('denies geolocation, discovers and auto-attaches, then sets up the start tab', async () => {
    const { browser, launched: handle } = await launched()
    expect(browser.methods()).toEqual([
      'Browser.getVersion',
      'SystemInfo.getProcessInfo',
      'Browser.setPermission',
      'Target.setDiscoverTargets',
      'Target.setAutoAttach',
      'Network.enable@session-1',
      'Network.setCacheDisabled@session-1',
      'Page.enable@session-1',
      'Target.setAutoAttach@session-1'
    ])
    const { commands } = browser
    expect(paramsOf(commands, 'Browser.setPermission')).toEqual({
      permission: { name: 'geolocation' },
      setting: 'denied'
    })
    expect(paramsOf(commands, 'Target.setDiscoverTargets')).toEqual({ discover: true })
    const autoAttach = { autoAttach: true, waitForDebuggerOnStart: true, flatten: true }
    expect(paramsOf(commands, 'Target.setAutoAttach')).toEqual(autoAttach)
    expect(paramsOf(commands, 'Target.setAutoAttach@session-1')).toEqual(autoAttach)
    expect(paramsOf(commands, 'Network.enable@session-1')).toEqual({
      maxTotalBufferSize: TRANSACTION_RECORD_TOTAL_BYTES,
      maxResourceBufferSize: TRANSACTION_RECORD_RESOURCE_BYTES
    })
    expect(paramsOf(commands, 'Network.setCacheDisabled@session-1')).toEqual({
      cacheDisabled: true
    })
    expect(handle.identity).toEqual({
      family: 'chrome',
      product: 'Chrome',
      version: '149.0.7827.55',
      userAgent: FAKE_VERSION.userAgent
    })
    expect(handle.firstTab.targetId).toBe('first-tab')
    expect(handle.firstTab.session.sessionId).toBe('session-1')
    expect(handle.pid).toBe(4242)
  })

  it('checks the start tab while every other tab waits, and resumes them once it passes', async () => {
    let duringCheck: string[] = []
    let checked: { targetId: string; sessionId: string } | undefined
    const fake = fakeBrowser()
    const checkFirstTab = async ({
      targetId,
      session
    }: {
      targetId: string
      session: CdpSession
    }) => {
      checked = { targetId, sessionId: session.sessionId }
      fake.browser.attach(targetInfo('popup', 'page', ''))
      fake.browser.attach(targetInfo('component', 'service_worker', 'chrome-extension://x/sw.js'))
      await settle()
      duringCheck = fake.browser.methods()
    }
    const handle = await launchBrowser(
      { browser: CHROME, egress: TOR, sessionDataPath: sessionData, hooks: { checkFirstTab } },
      { spawn: fake.spawn, readCommandLine: fake.readCommandLine }
    )
    await settle()
    expect(checked).toEqual({ targetId: 'first-tab', sessionId: 'session-1' })
    expect(duringCheck).toContain('Network.enable@session-2')
    expect(duringCheck).toContain('Target.setAutoAttach@session-2')
    expect(duringCheck.filter((m) => m.startsWith('Runtime.runIfWaitingForDebugger'))).toEqual([])
    expect(fake.browser.methods().slice(duringCheck.length)).toEqual([
      'Runtime.runIfWaitingForDebugger@session-2',
      'Runtime.runIfWaitingForDebugger@session-3'
    ])
    await handle.stop()
  })

  it('kills the browser without resuming any tab when the start tab check fails', async () => {
    const refused = Object.assign(new Error('A WebRTC candidate was found'), { code: 'X' })
    const fake = fakeBrowser()
    const checkFirstTab = async () => {
      fake.browser.attach(targetInfo('popup', 'page', ''))
      await settle()
      throw refused
    }
    const launching = launchBrowser(
      { browser: CHROME, egress: TOR, sessionDataPath: sessionData, hooks: { checkFirstTab } },
      { spawn: fake.spawn, readCommandLine: fake.readCommandLine }
    )
    await expect(launching).rejects.toBe(refused)
    expect(fake.browser.signals).toEqual(['SIGKILL'])
    expect(fake.browser.methods().some((m) => m.startsWith('Runtime.runIfWaiting'))).toBe(false)
    expect(existsSync(sessionDirOf(fake.calls[0].args))).toBe(false)
  })

  // The spawned process is a launcher that takes the kill: the browser it started runs on until its
  // end of the pipe closes.
  it('closes the debugging pipe when the start tab check fails', async () => {
    const refused = new Error('A WebRTC candidate was found')
    const { browser, launching } = start({
      options: { exitOnKill: false },
      hooks: {
        checkFirstTab: async () => {
          throw refused
        }
      },
      deps: { timeouts: { killMs: 20 } }
    })
    expect(await launching.catch((err: unknown) => err)).toBe(refused)
    expect(browser.signals).toContain('SIGKILL')
    expect(browser.toBrowser.destroyed).toBe(true)
    expect(browser.fromBrowser.destroyed).toBe(true)
  })

  it('waits for the start tab behind a startup page of the browser, checking only the start tab', async () => {
    const startup = targetInfo('startup', 'page', 'chrome://brave-origin-startup/')
    const checkFirstTab = vi.fn(async () => {})
    const { browser, launching } = start({
      options: { initialTargets: [startup] },
      hooks: { checkFirstTab }
    })
    await settle()
    expect(checkFirstTab).not.toHaveBeenCalled()
    expect(browser.methods()).toContain('Network.enable@session-1')
    browser.attach(targetInfo('start-tab', 'page', 'about:blank'), { waiting: true })
    const handle = await launching
    expect(handle.firstTab.targetId).toBe('start-tab')
    expect(checkFirstTab).toHaveBeenCalledTimes(1)
    const methods = browser.methods()
    expect(methods.indexOf('Runtime.runIfWaitingForDebugger@session-2')).toBeGreaterThan(
      methods.indexOf('Network.enable@session-2')
    )
  })

  it('passes the argument list the caller builds, so the suite can add its own switches', async () => {
    const { calls } = await launched({ egress: TOR, deps: { buildArgs: buildSuiteLaunchArgs } })
    const { args } = calls[0]
    expect(args).toEqual(buildSuiteLaunchArgs({ profileDir: profileDirOf(args), egress: TOR }))
    expect(args).toContain('--proxy-bypass-list=<-loopback>')
  })

  it('removes the profile and spawns nothing when the argument list cannot be built', async () => {
    const invalid = new Error('The Egress proxy address is not usable')
    let profile: SessionProfile | undefined
    const { calls, launching } = start({
      deps: {
        buildArgs: ({ profileDir }) => {
          profile = { sessionDir: join(profileDir, '..'), profileDir }
          throw invalid
        }
      }
    })
    await expect(launching).rejects.toBe(invalid)
    expect(calls).toEqual([])
    expect(profile && existsSync(profile.sessionDir)).toBe(false)
  })

  it('reports an executable that cannot be started and removes its profile', async () => {
    const missing = Object.assign(new Error('spawn /opt/google/chrome/chrome ENOENT'), {
      code: 'ENOENT'
    })
    const { browser, calls, launching } = start({ options: { spawnError: missing } })
    const error = await launching.catch((err: unknown) => err)
    expect(codeOf(error)).toBe('BROWSER_SPAWN_FAILED')
    expect((error as Error).message).toBe(
      'Google Chrome could not be started: spawn /opt/google/chrome/chrome ENOENT'
    )
    expect(browser.commands).toEqual([])
    expect(existsSync(sessionDirOf(calls[0].args))).toBe(false)
  })

  it('says why the browser could not start when no file descriptor is left', async () => {
    const outOfDescriptors = Object.assign(new Error('spawn EMFILE'), { code: 'EMFILE' })
    const { calls, launching } = start({ options: { spawnError: outOfDescriptors } })
    const error = await launching.catch((err: unknown) => err)
    expect(codeOf(error)).toBe('BROWSER_SPAWN_FAILED')
    expect((error as Error).message).toBe('Google Chrome could not be started: spawn EMFILE')
    expect(existsSync(sessionDirOf(calls[0].args))).toBe(false)
  })

  it('kills a process that came up without the debugging pipe', async () => {
    const { browser } = fakeBrowser()
    const noPipe = Object.assign(browser, { stdio: [null, null, null, null, null] })
    const error = await launchBrowser(
      { browser: CHROME, egress: DIRECT, sessionDataPath: sessionData },
      { spawn: () => noPipe }
    ).catch((err: unknown) => err)
    expect(codeOf(error)).toBe('BROWSER_SPAWN_FAILED')
    expect((error as Error).message).toBe('Google Chrome could not be started: no debugging pipe.')
    expect(browser.signals).toEqual(['SIGKILL'])
  })
})

describe('launchBrowser: refusing a browser', () => {
  it('kills a browser that does not answer within the start timeout, and only then', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    const { browser, calls, launching } = start({
      options: {
        respond: ({ method }) => (method === 'Browser.getVersion' ? 'silent' : undefined)
      }
    })
    browser.writeStderr('x'.repeat(10_000))
    browser.writeStderr('[ERROR:remote_debugging_server.cc] disabled by policy\n')
    await settle()
    vi.advanceTimersByTime(LAUNCHER_TIMEOUTS.connectMs - 1)
    await settle()
    expect(browser.signals).toEqual([])
    vi.advanceTimersByTime(1)
    const error = await launching.catch((err: unknown) => err)
    expect(browser.signals).toEqual(['SIGKILL'])
    expect(codeOf(error)).toBe('BROWSER_NO_CONNECTION')
    expect((error as Error).message).toBe(
      'Google Chrome did not answer within 20 seconds, so Birdbrain closed it.'
    )
    const { diagnostic } = error as { diagnostic: string }
    expect(diagnostic).toContain('disabled by policy')
    expect(diagnostic.length).toBeLessThanOrEqual(4_200)
    expect(browser.methods()).toEqual(['Browser.getVersion'])
    expect(existsSync(sessionDirOf(calls[0].args))).toBe(false)
  })

  it('says the same of a browser that exits before it answers, giving the exit code', async () => {
    const { browser, calls, launching } = start({
      options: {
        respond: ({ method }) => (method === 'Browser.getVersion' ? 'silent' : undefined)
      }
    })
    await settle()
    browser.exit(21)
    const error = await launching.catch((err: unknown) => err)
    expect(codeOf(error)).toBe('BROWSER_NO_CONNECTION')
    expect((error as Error).message).toBe('Google Chrome quit before it answered Birdbrain.')
    expect((error as { diagnostic: string }).diagnostic).toContain('exit code 21')
    expect(existsSync(sessionDirOf(calls[0].args))).toBe(false)
  })

  it.each([
    ['an unrecognized product', 'HeadlessChrome/149.0.7827.55', 'BROWSER_UNRECOGNIZED'],
    ['a version below the floor', 'Chrome/149.0.7827.54', 'BROWSER_BELOW_FLOOR']
  ])('kills a browser reporting %s and names what it reported', async (_, product, code) => {
    const { browser, calls, launching } = start({
      options: {
        respond: ({ method }) =>
          method === 'Browser.getVersion' ? { result: { ...FAKE_VERSION, product } } : undefined
      }
    })
    const error = await launching.catch((err: unknown) => err)
    expect(codeOf(error)).toBe(code)
    expect((error as Error).message).toContain(`Google Chrome reported ${product}`)
    expect(browser.signals).toEqual(['SIGKILL'])
    expect(browser.methods()).toEqual(['Browser.getVersion'])
    expect(existsSync(sessionDirOf(calls[0].args))).toBe(false)
  })

  it('gives up on a start tab that never opens', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    const { browser, launching } = start({ options: { initialTargets: [] } })
    await settle()
    vi.advanceTimersByTime(LAUNCHER_TIMEOUTS.firstTabMs - 1)
    await settle()
    expect(browser.signals).toEqual([])
    vi.advanceTimersByTime(1)
    const error = await launching.catch((err: unknown) => err)
    expect(codeOf(error)).toBe('BROWSER_NO_FIRST_TAB')
    expect((error as Error).message).toBe(
      'Google Chrome did not open its first tab at about:blank within 120 seconds, ' +
        'so Birdbrain closed it.'
    )
    expect(browser.signals).toEqual(['SIGKILL'])
  })

  it('stops waiting for the start tab when the browser closes first', async () => {
    const { browser, calls, launching } = start({ options: { initialTargets: [] } })
    await settle()
    browser.exit(0)
    const error = await launching.catch((err: unknown) => err)
    expect(codeOf(error)).toBe('BROWSER_NO_FIRST_TAB')
    expect((error as Error).message).toBe('Google Chrome closed before it opened its first tab.')
    expect(existsSync(sessionDirOf(calls[0].args))).toBe(false)
  })

  it('fails the launch when the start tab cannot be set up', async () => {
    const { browser, launching } = start({
      options: {
        respond: ({ method, sessionId }) =>
          method === 'Network.enable' && sessionId === 'session-1'
            ? { error: { message: 'Not allowed' } }
            : undefined
      }
    })
    const error = await launching.catch((err: unknown) => err)
    expect(codeOf(error)).toBe('BROWSER_SETUP_FAILED')
    expect((error as Error).message).toBe(
      'Birdbrain could not set up Google Chrome: Network.enable failed: Not allowed'
    )
    expect(browser.signals).toEqual(['SIGKILL'])
  })

  it('fails the launch when a setup command fails', async () => {
    const { browser, launching } = start({
      options: {
        respond: ({ method }) =>
          method === 'Browser.setPermission'
            ? { error: { message: 'No such permission' } }
            : undefined
      }
    })
    const error = await launching.catch((err: unknown) => err)
    expect(codeOf(error)).toBe('BROWSER_SETUP_FAILED')
    expect(browser.signals).toEqual(['SIGKILL'])
  })

  it('kills the browser and removes its profile when the launch is cancelled', async () => {
    const controller = new AbortController()
    const { browser, calls, launching } = start({
      signal: controller.signal,
      options: {
        respond: ({ method }) => (method === 'Browser.getVersion' ? 'silent' : undefined)
      }
    })
    await settle()
    controller.abort()
    // Before any await, for quitting: Electron does not await before-quit.
    expect(browser.signals).toEqual(['SIGKILL'])
    const error = await launching.catch((err: unknown) => err)
    expect(codeOf(error)).toBe('BROWSER_LAUNCH_CANCELLED')
    expect(new Set(browser.signals)).toEqual(new Set(['SIGKILL']))
    expect(existsSync(sessionDirOf(calls[0].args))).toBe(false)
  })

  it('closes the debugging pipe when the launch is cancelled', async () => {
    const controller = new AbortController()
    const { browser, launching } = start({
      signal: controller.signal,
      options: {
        exitOnKill: false,
        respond: ({ method }) => (method === 'Browser.getVersion' ? 'silent' : undefined)
      },
      deps: { timeouts: { killMs: 20 } }
    })
    await settle()
    expect(browser.toBrowser.destroyed).toBe(false)
    controller.abort()
    expect(codeOf(await launching.catch((err: unknown) => err))).toBe('BROWSER_LAUNCH_CANCELLED')
    expect(browser.toBrowser.destroyed).toBe(true)
    expect(browser.fromBrowser.destroyed).toBe(true)
  })

  it('spawns nothing for a launch cancelled before it starts', async () => {
    const controller = new AbortController()
    controller.abort()
    const { calls, launching } = start({ signal: controller.signal })
    const error = await launching.catch((err: unknown) => err)
    expect(codeOf(error)).toBe('BROWSER_LAUNCH_CANCELLED')
    expect(calls).toEqual([])
  })
})

describe('launchBrowser: switches Birdbrain did not set', () => {
  const ADDED: FakeBrowserOptions = {
    commandLine: (args) => ['--load-extension=/home/op/ext', ...args]
  }

  it("reads the browser process's command line after the version, and opens on its own list", async () => {
    // The browser process is not the one spawned: a launcher started it and stayed.
    const {
      browser,
      readPids,
      launched: handle
    } = await launched({
      options: {
        respond: ({ method }) =>
          method === 'SystemInfo.getProcessInfo'
            ? { result: { processInfo: [{ type: 'browser', id: 5151, cpuTime: 0 }] } }
            : undefined
      }
    })
    expect(readPids).toEqual([5151])
    expect(browser.methods().slice(0, 3)).toEqual([
      'Browser.getVersion',
      'SystemInfo.getProcessInfo',
      'Browser.setPermission'
    ])
    expect(handle.pid).toBe(4242)
  })

  it('refuses a launch with an added switch before any setup, and closes the browser itself', async () => {
    // A kill does not end it, as it does not end a browser whose launcher took the kill.
    const { browser, calls, launching } = start({ options: { ...ADDED, exitOnKill: false } })
    const error = await launching.catch((err: unknown) => err)
    expect(codeOf(error)).toBe('BROWSER_SWITCHES_ADDED')
    expect((error as Error).message).toBe(
      'Google Chrome started with more than the switches Birdbrain set: --load-extension. ' +
        'Birdbrain closed it. Choose the browser program itself in Settings → Capture, not a ' +
        'launcher that adds switches.'
    )
    expect(browser.methods()).toEqual([
      'Browser.getVersion',
      'SystemInfo.getProcessInfo',
      'Browser.close'
    ])
    expect(browser.exited).toBe(true)
    expect(existsSync(sessionDirOf(calls[0].args))).toBe(false)
  })

  it('compares with the list the browser was spawned with, switches a caller adds included', async () => {
    const { calls, launched: handle } = await launched({
      egress: TOR,
      deps: { buildArgs: buildSuiteLaunchArgs }
    })
    expect(calls[0].args).toContain('--proxy-bypass-list=<-loopback>')
    expect(handle.firstTab.targetId).toBe('first-tab')
  })

  it("keeps a Persona's profile after a refusal", async () => {
    const { calls, launching } = start({ options: ADDED, personaId: 'p-a' })
    expect(codeOf(await launching.catch((err: unknown) => err))).toBe('BROWSER_SWITCHES_ADDED')
    expect(existsSync(profileDirOf(calls[0].args))).toBe(true)
  })

  // The spawned process is a launcher: the browser it started runs on past Browser.close.
  const LAUNCHED_AS_CHILD: FakeBrowserOptions = {
    ...ADDED,
    exitOnClose: false,
    respond: ({ method }) =>
      method === 'SystemInfo.getProcessInfo'
        ? { result: { processInfo: [{ type: 'browser', id: 5151, cpuTime: 0 }] } }
        : undefined
  }

  it('kills the browser process itself when it does not act on Browser.close', async () => {
    const killed: Array<[number, string]> = []
    const { browser, readPids, launching } = start({
      options: LAUNCHED_AS_CHILD,
      deps: {
        timeouts: { closeMs: 20 },
        killProcess: (pid, signal) => killed.push([pid, signal])
      }
    })
    expect(codeOf(await launching.catch((err: unknown) => err))).toBe('BROWSER_SWITCHES_ADDED')
    expect(browser.methods().at(-1)).toBe('Browser.close')
    expect(killed).toEqual([[5151, 'SIGKILL']])
    // Read once for the check and again just before the kill.
    expect(readPids).toEqual([5151, 5151])
  })

  it('kills that browser at once, and only once, when the launch is cancelled while it closes', async () => {
    const controller = new AbortController()
    const killed: Array<[number, string]> = []
    const { browser, launching } = start({
      signal: controller.signal,
      options: { ...LAUNCHED_AS_CHILD, exitOnKill: false },
      deps: {
        timeouts: { closeMs: 20, killMs: 20 },
        killProcess: (pid, signal) => killed.push([pid, signal])
      }
    })
    await settle()
    expect(browser.methods().at(-1)).toBe('Browser.close')
    expect(killed).toEqual([])
    controller.abort()
    // Before any await, for quitting: Electron does not await before-quit.
    expect(killed).toEqual([[5151, 'SIGKILL']])
    expect(codeOf(await launching.catch((err: unknown) => err))).toBe('BROWSER_LAUNCH_CANCELLED')
    expect(killed).toEqual([[5151, 'SIGKILL']])
  })

  it('kills a refused browser that does not close', async () => {
    const { browser, calls, launching } = start({
      options: { ...ADDED, exitOnClose: false },
      deps: { timeouts: { closeMs: 20 }, killProcess: () => {} }
    })
    expect(codeOf(await launching.catch((err: unknown) => err))).toBe('BROWSER_SWITCHES_ADDED')
    expect(browser.signals).toEqual(['SIGKILL'])
    expect(existsSync(sessionDirOf(calls[0].args))).toBe(false)
  })

  it.each<[string, FakeBrowserOptions, Omit<LauncherDeps, 'spawn'>]>([
    ['lacks its own switches', { commandLine: () => [] }, {}],
    [
      'cannot be read',
      {},
      {
        readCommandLine: () => {
          throw new Error('EACCES')
        }
      }
    ],
    [
      'belongs to no process the browser named',
      {
        respond: ({ method }) =>
          method === 'SystemInfo.getProcessInfo' ? { result: { processInfo: [] } } : undefined
      },
      {}
    ],
    [
      'goes unnamed because the browser does not answer',
      {
        respond: ({ method }) => (method === 'SystemInfo.getProcessInfo' ? 'silent' : undefined)
      },
      { timeouts: { connectMs: 20 } }
    ]
  ])('refuses a browser whose command line %s', async (_, options, deps) => {
    const { browser, calls, launching } = start({ options, deps })
    const error = await launching.catch((err: unknown) => err)
    expect(codeOf(error)).toBe('BROWSER_SWITCHES_UNCHECKED')
    expect(browser.methods().at(-1)).toBe('Browser.close')
    expect(browser.exited).toBe(true)
    expect(existsSync(sessionDirOf(calls[0].args))).toBe(false)
  })

  it('kills the browser at once when the launch is cancelled during the check', async () => {
    const controller = new AbortController()
    const { browser, launching } = start({
      signal: controller.signal,
      options: {
        respond: ({ method }) => (method === 'SystemInfo.getProcessInfo' ? 'silent' : undefined)
      }
    })
    await settle()
    controller.abort()
    expect(browser.signals).toEqual(['SIGKILL'])
    const error = await launching.catch((err: unknown) => err)
    expect(codeOf(error)).toBe('BROWSER_LAUNCH_CANCELLED')
  })

  it('kills a refused browser at once when the launch is cancelled while it closes', async () => {
    const controller = new AbortController()
    const { browser, launching } = start({
      signal: controller.signal,
      options: { ...ADDED, exitOnClose: false }
    })
    await settle()
    expect(browser.methods().at(-1)).toBe('Browser.close')
    expect(browser.signals).toEqual([])
    controller.abort()
    expect(browser.signals).toEqual(['SIGKILL'])
    expect(codeOf(await launching.catch((err: unknown) => err))).toBe('BROWSER_LAUNCH_CANCELLED')
  })

  it('checks nothing and sends nothing more on a platform with no command line reader', async () => {
    const { browser, readPids } = await launched({
      options: ADDED,
      deps: { readCommandLine: null }
    })
    expect(readPids).toEqual([])
    expect(browser.methods()).not.toContain('SystemInfo.getProcessInfo')
  })
})

describe('launchBrowser: attaching', () => {
  it('sets up a popup and a new tab before resuming each, without waiting for answers', async () => {
    const seen: string[] = []
    // An answer that never comes: the resume must not wait for it (probe P4).
    const { browser, spawn, readCommandLine } = fakeBrowser({
      respond: ({ method, sessionId }) =>
        method === 'Network.enable' && sessionId === 'session-2' ? 'silent' : undefined
    })
    const onRecordedSession = (session: CdpSession, { targetId }: TargetInfo): void => {
      seen.push(`${targetId}@${session.sessionId}`)
      expect(browser.methods()).not.toContain(`Network.enable@${session.sessionId}`)
    }
    await launchBrowser(
      {
        browser: CHROME,
        egress: DIRECT,
        sessionDataPath: sessionData,
        hooks: { onRecordedSession }
      },
      { spawn, readCommandLine }
    )
    browser.attach(targetInfo('popup', 'page', ''))
    browser.attach(targetInfo('new-tab', 'page', 'chrome://newtab/'))
    await settle()
    for (const sessionId of ['session-2', 'session-3']) {
      expect(browser.methods().filter((m) => m.endsWith(`@${sessionId}`))).toEqual([
        `Network.enable@${sessionId}`,
        `Network.setCacheDisabled@${sessionId}`,
        `Page.enable@${sessionId}`,
        `Target.setAutoAttach@${sessionId}`,
        `Runtime.runIfWaitingForDebugger@${sessionId}`
      ])
    }
    expect(seen).toEqual(['first-tab@session-1', 'popup@session-2', 'new-tab@session-3'])
  })

  it('resumes every target that is not a page without recording it', async () => {
    const recorded: string[] = []
    const { browser } = await launched({
      hooks: { onRecordedSession: (_, { targetId }) => recorded.push(targetId) }
    })
    const component = 'chrome-extension://nkeimhogjdpnpccoofpliimaahmaaome/thunk.js'
    browser.attach(targetInfo('sw', 'service_worker', component))
    browser.attach(targetInfo('shared', 'shared_worker', 'https://a.test/shared.js'))
    browser.attach(targetInfo('bg', 'background_page', component), { waiting: false })
    browser.attach(targetInfo('omnibox', 'browser_ui', 'chrome://omnibox-popup.top-chrome/'), {
      waiting: false
    })
    await settle()
    expect(browser.methods().slice(9)).toEqual([
      'Runtime.runIfWaitingForDebugger@session-2',
      'Runtime.runIfWaitingForDebugger@session-3'
    ])
    expect(recorded).toEqual(['first-tab'])
  })

  it("records a recorded page's iframes, dedicated workers and service workers on their own sessions", async () => {
    const recorded: string[] = []
    const { browser } = await launched({
      hooks: { onRecordedSession: (_, { targetId }) => recorded.push(targetId) }
    })
    const frame = browser.attach(targetInfo('frame', 'iframe', 'https://b.test/'), {
      parentSessionId: 'session-1'
    })
    browser.attach(targetInfo('worker', 'worker', 'https://a.test/w.js'), {
      parentSessionId: 'session-1'
    })
    browser.attach(targetInfo('sw', 'service_worker', 'https://a.test/sw.js'), {
      parentSessionId: 'session-1'
    })
    browser.attach(targetInfo('nested', 'iframe', 'https://c.test/'), { parentSessionId: frame })
    await settle()
    // Spec, "Attach before request", step 2: each recorded session gets the same setup, with
    // auto-attach on frames and workers too, and `Page.enable` on the page only.
    const setupOf = (sessionId: string): string[] => [
      `Network.enable@${sessionId}`,
      `Network.setCacheDisabled@${sessionId}`,
      `Target.setAutoAttach@${sessionId}`,
      `Runtime.runIfWaitingForDebugger@${sessionId}`
    ]
    expect(browser.methods().slice(9)).toEqual([
      ...setupOf('session-2'),
      ...setupOf('session-3'),
      ...setupOf('session-4'),
      ...setupOf('session-5')
    ])
    expect(recorded).toEqual(['first-tab', 'frame', 'worker', 'sw', 'nested'])
  })

  it('reports a target whose setup fails and still resumes it', async () => {
    const failures: Array<[string, string]> = []
    const { browser } = await launched({
      options: {
        respond: ({ method, sessionId }) =>
          method === 'Network.enable' && sessionId === 'session-2'
            ? { error: { message: 'Target closed' } }
            : undefined
      },
      hooks: {
        onTargetSetupFailed: ({ targetId }: TargetInfo, error: Error) =>
          failures.push([targetId, error.message])
      }
    })
    browser.attach(targetInfo('popup', 'page', ''))
    await settle()
    expect(failures).toEqual([['popup', 'Network.enable failed: Target closed']])
    expect(browser.methods()).toContain('Runtime.runIfWaitingForDebugger@session-2')
    expect(browser.methods()).not.toContain('Target.getTargets')
  })

  // The browser's target list tells a tab that failed its setup and browses on from one that
  // closed; a list that cannot be read counts the tab as open.
  function listing(open: string[], fail?: Record<string, string>): FakeBrowserOptions['respond'] {
    return ({ method, sessionId }) => {
      const message = fail?.[sessionId ? `${method}@${sessionId}` : method]
      if (message !== undefined) return { error: { message } }
      if (method === 'Target.getTargets') {
        return { result: { targetInfos: open.map((id) => targetInfo(id)) } }
      }
      return undefined
    }
  }

  async function unwatchedAfter(respond: FakeBrowserOptions['respond']) {
    const unwatched: Array<[string, string]> = []
    const failures: string[] = []
    const { browser } = await launched({
      options: { respond },
      hooks: {
        onTargetSetupFailed: ({ targetId }: TargetInfo) => failures.push(targetId),
        onTargetUnwatched: ({ targetId }: TargetInfo, error: Error) =>
          unwatched.push([targetId, error.message])
      }
    })
    return { browser, unwatched, failures }
  }

  it('reports a tab that stays open after its setup failed as unwatched', async () => {
    const { browser, unwatched, failures } = await unwatchedAfter(
      listing(['first-tab', 'popup'], { 'Network.enable@session-2': 'Not allowed' })
    )
    browser.attach(targetInfo('popup', 'page', ''))
    await settle()
    expect(unwatched).toEqual([['popup', 'Network.enable failed: Not allowed']])
    expect(failures).toEqual(['popup'])
    expect(browser.methods()).toContain('Runtime.runIfWaitingForDebugger@session-2')
  })

  it('reports a tab whose auto-attach failed as unwatched, since its frames go unseen', async () => {
    const { browser, unwatched } = await unwatchedAfter(
      listing(['first-tab', 'popup'], { 'Target.setAutoAttach@session-2': 'Not allowed' })
    )
    browser.attach(targetInfo('popup', 'page', ''))
    await settle()
    expect(unwatched).toEqual([['popup', 'Target.setAutoAttach failed: Not allowed']])
  })

  it('does not report a tab the browser no longer lists', async () => {
    const { browser, unwatched, failures } = await unwatchedAfter(
      listing(['first-tab'], { 'Network.enable@session-2': 'Target closed' })
    )
    browser.attach(targetInfo('popup', 'page', ''))
    await settle()
    expect(unwatched).toEqual([])
    expect(failures).toEqual(['popup'])
    expect(browser.methods()).toContain('Target.getTargets')
  })

  it('does not report a tab that detached before it answered, and asks for no list', async () => {
    const { browser, unwatched, failures } = await unwatchedAfter(({ method, sessionId }) =>
      method === 'Network.enable' && sessionId === 'session-2' ? 'silent' : undefined
    )
    browser.attach(targetInfo('popup', 'page', ''))
    await settle()
    browser.event('Target.detachedFromTarget', { sessionId: 'session-2', targetId: 'popup' })
    await settle()
    expect(failures).toEqual([])
    expect(unwatched).toEqual([])
    expect(browser.methods()).not.toContain('Target.getTargets')
  })

  // A page can remove a frame or stop a worker moments after making it.
  const SETUP = 'Network.enable@session-2'
  const RESUME = 'Runtime.runIfWaitingForDebugger@session-2'
  it.each<[string, string, string[]]>([
    ['frame', 'its setup', [SETUP]],
    ['frame', 'its resume', [RESUME]],
    ['frame', 'either', [SETUP, RESUME]],
    ['worker', 'its setup', [SETUP]],
    ['worker', 'its resume', [RESUME]],
    ['worker', 'either', [SETUP, RESUME]]
  ])('does not report a %s that detached before it answered %s', async (kind, _, silent) => {
    const { browser, unwatched, failures } = await unwatchedAfter(({ method, sessionId }) =>
      silent.includes(`${method}@${sessionId}`) ? 'silent' : undefined
    )
    const target = targetInfo('gone', kind === 'frame' ? 'iframe' : 'worker', 'https://a.test/')
    browser.attach(target, { parentSessionId: 'session-1' })
    await settle()
    const detached = { sessionId: 'session-2', targetId: 'gone' }
    browser.event('Target.detachedFromTarget', detached, 'session-1')
    await settle()
    expect(browser.methods()).toEqual(expect.arrayContaining([SETUP, RESUME]))
    expect(failures).toEqual([])
    expect(unwatched).toEqual([])
    expect(browser.methods()).not.toContain('Target.getTargets')
  })

  it('does not report a tab that closed with the browser before it answered', async () => {
    const { browser, unwatched, failures } = await unwatchedAfter(({ sessionId }) =>
      sessionId === 'session-2' ? 'silent' : undefined
    )
    browser.attach(targetInfo('popup', 'page', ''))
    await settle()
    browser.exit(0)
    await settle()
    expect(failures).toEqual([])
    expect(unwatched).toEqual([])
  })

  it('counts a tab as open when the target list cannot be read', async () => {
    const { browser, unwatched } = await unwatchedAfter(
      listing([], { 'Network.enable@session-2': 'Not allowed', 'Target.getTargets': 'Busy' })
    )
    browser.attach(targetInfo('popup', 'page', ''))
    await settle()
    expect(unwatched).toEqual([['popup', 'Network.enable failed: Not allowed']])
  })

  it('reports a resume that fails as a setup failure only', async () => {
    const { browser, unwatched, failures } = await unwatchedAfter(
      listing(['first-tab', 'popup'], { 'Runtime.runIfWaitingForDebugger@session-2': 'Gone' })
    )
    browser.attach(targetInfo('popup', 'page', ''))
    await settle()
    expect(failures).toEqual(['popup'])
    expect(unwatched).toEqual([])
    expect(browser.methods()).not.toContain('Target.getTargets')
  })
  it('reports a target whose resume fails, recorded or not', async () => {
    const failures: Array<[string, string]> = []
    const { browser } = await launched({
      options: {
        respond: ({ method, sessionId }) =>
          method === 'Runtime.runIfWaitingForDebugger' && sessionId === 'session-2'
            ? { error: { message: 'Target closed' } }
            : undefined
      },
      hooks: {
        onTargetSetupFailed: ({ targetId }: TargetInfo, error: Error) =>
          failures.push([targetId, error.message])
      }
    })
    browser.attach(targetInfo('sw', 'service_worker', 'https://a.test/sw.js'))
    await settle()
    expect(failures).toEqual([['sw', 'Runtime.runIfWaitingForDebugger failed: Target closed']])
  })

  it('reports a held tab whose resume fails once the checks pass', async () => {
    const failures: string[] = []
    const fake = fakeBrowser({
      respond: ({ method, sessionId }) =>
        method === 'Runtime.runIfWaitingForDebugger' && sessionId === 'session-2'
          ? { error: { message: 'Target closed' } }
          : undefined
    })
    const checkFirstTab = async (): Promise<void> => {
      fake.browser.attach(targetInfo('component', 'service_worker', 'https://a.test/sw.js'))
      await settle()
    }
    await launchBrowser(
      {
        browser: CHROME,
        egress: DIRECT,
        sessionDataPath: sessionData,
        hooks: { checkFirstTab, onTargetSetupFailed: ({ targetId }) => failures.push(targetId) }
      },
      { spawn: fake.spawn, readCommandLine: fake.readCommandLine }
    )
    await settle()
    expect(failures).toEqual(['component'])
  })

  // A browser closed just after it opened takes its own extension worker with it, resume unanswered.
  const CLOSES = (browser: FakeBrowserProcess): void => browser.exit(0)
  const DETACHES = (browser: FakeBrowserProcess): void =>
    browser.event('Target.detachedFromTarget', { sessionId: 'session-2', targetId: 'component' })

  it.each<[string, string, (browser: FakeBrowserProcess) => void, boolean]>([
    ['held during the checks', 'closes with the browser', CLOSES, true],
    ['held during the checks', 'detaches', DETACHES, true],
    ['opened after the checks', 'closes with the browser', CLOSES, false],
    ['opened after the checks', 'detaches', DETACHES, false]
  ])('does not report a worker %s that %s before it resumes', async (_when, _how, go, held) => {
    const failures: string[] = []
    const fake = fakeBrowser({
      respond: ({ method }) => (method === 'Runtime.runIfWaitingForDebugger' ? 'silent' : undefined)
    })
    const attachWorker = async (): Promise<void> => {
      fake.browser.attach(targetInfo('component', 'service_worker', 'chrome-extension://x/sw.js'))
      await settle()
    }
    await launchBrowser(
      {
        browser: CHROME,
        egress: DIRECT,
        sessionDataPath: sessionData,
        hooks: {
          checkFirstTab: held ? attachWorker : undefined,
          onTargetSetupFailed: ({ targetId }) => failures.push(targetId)
        }
      },
      { spawn: fake.spawn, readCommandLine: fake.readCommandLine }
    )
    if (!held) await attachWorker()
    await settle()
    expect(fake.browser.methods().at(-1)).toBe('Runtime.runIfWaitingForDebugger@session-2')
    go(fake.browser)
    await settle()
    expect(failures).toEqual([])
  })

  // The pinned Chrome refuses a command for a session that has ended, as `respond` does here.
  it.each<[string, TargetInfo, string]>([
    ['worker', targetInfo('gone', 'service_worker', 'chrome-extension://x/sw.js'), ''],
    ['tab', targetInfo('gone', 'page', ''), ''],
    ['frame of the first tab', targetInfo('gone', 'iframe', 'https://a.test/'), 'session-1']
  ])('neither resumes nor reports a held %s that detaches during the checks', async (...row) => {
    const [, target, parentSessionId] = row
    const failures: string[] = []
    const fake = fakeBrowser({
      respond: ({ method, sessionId }) =>
        method === 'Runtime.runIfWaitingForDebugger' && sessionId === 'session-2'
          ? { error: { message: 'Session with given id not found.' } }
          : undefined
    })
    const checkFirstTab = async (): Promise<void> => {
      fake.browser.attach(target, { parentSessionId })
      fake.browser.attach(targetInfo('stays', 'page', ''))
      await settle()
      const detached = { sessionId: 'session-2', targetId: 'gone' }
      fake.browser.event('Target.detachedFromTarget', detached, parentSessionId)
      await settle()
    }
    await launchBrowser(
      {
        browser: CHROME,
        egress: DIRECT,
        sessionDataPath: sessionData,
        hooks: { checkFirstTab, onTargetSetupFailed: ({ targetId }) => failures.push(targetId) }
      },
      { spawn: fake.spawn, readCommandLine: fake.readCommandLine }
    )
    await settle()
    expect(failures).toEqual([])
    // The other held tab is still resumed.
    expect(
      fake.browser.methods().filter((name) => name.startsWith('Runtime.runIfWaitingForDebugger'))
    ).toEqual(['Runtime.runIfWaitingForDebugger@session-3'])
  })
})

describe('launchBrowser: extension targets (D14)', () => {
  function extensionUrl(id: string, path = 'background.html'): string {
    return `chrome-extension://${id}/${path}`
  }

  it('warns once per extension that is not one of the browser components, under a proxy', async () => {
    const warned: string[] = []
    const { browser } = await launched({
      egress: TOR,
      hooks: { onExtensionWarning: (id) => warned.push(id) }
    })
    const [component] = COMPONENT_EXTENSION_IDS
    browser.event('Target.targetCreated', {
      targetInfo: targetInfo('c', 'service_worker', extensionUrl(component, 'thunk.js'))
    })
    browser.event('Target.targetCreated', {
      targetInfo: targetInfo('e', 'background_page', extensionUrl(INSTALLED_EXTENSION))
    })
    browser.event('Target.targetInfoChanged', {
      targetInfo: targetInfo('e', 'background_page', extensionUrl(INSTALLED_EXTENSION))
    })
    browser.event('Target.targetInfoChanged', {
      targetInfo: targetInfo('first-tab', 'page', extensionUrl(OTHER_EXTENSION, 'options.html'))
    })
    browser.event('Target.targetCreated', {
      targetInfo: targetInfo('p', 'page', 'https://a.test/chrome-extension://x')
    })
    await settle()
    expect(warned).toEqual([INSTALLED_EXTENSION, OTHER_EXTENSION])
  })

  it('does not warn while the Egress is Direct', async () => {
    const warned: string[] = []
    const { browser } = await launched({
      egress: DIRECT,
      hooks: { onExtensionWarning: (id) => warned.push(id) }
    })
    browser.event('Target.targetCreated', {
      targetInfo: targetInfo('e', 'background_page', extensionUrl(INSTALLED_EXTENSION))
    })
    await settle()
    expect(warned).toEqual([])
  })
})

describe("launchBrowser: Birdbrain's own extension (#2951)", () => {
  const url = (path: string): string => `chrome-extension://${COMPANION_EXTENSION_ID}/${path}`

  it('hands over each start of its worker before resuming it, and does not warn of it', async () => {
    const warned: string[] = []
    const workers: Array<{ sessionId: string; resumed: boolean }> = []
    const { browser } = await launched({
      egress: TOR,
      hooks: {
        onExtensionWarning: (id) => warned.push(id),
        onExtensionWorker: ({ sessionId }) => {
          const resume = `Runtime.runIfWaitingForDebugger@${sessionId}`
          workers.push({ sessionId, resumed: browser.methods().includes(resume) })
        }
      }
    })
    const worker = targetInfo('w', 'service_worker', url('background.js'))
    browser.event('Target.targetCreated', { targetInfo: worker })
    const sessionId = browser.attach(worker)
    browser.attach(
      targetInfo('o', 'service_worker', `chrome-extension://${INSTALLED_EXTENSION}/sw.js`)
    )
    browser.attach(targetInfo('s', 'service_worker', 'https://a.test/sw.js'))
    await settle()
    expect(workers).toEqual([{ sessionId, resumed: false }])
    expect(browser.methods()).toContain(`Runtime.runIfWaitingForDebugger@${sessionId}`)
    expect(warned).toEqual([])
  })

  it('warns of it in a browser Birdbrain did not load it in', async () => {
    const warned: string[] = []
    const { browser } = await launched({
      egress: TOR,
      hooks: { onExtensionWarning: (id) => warned.push(id) }
    })
    browser.event('Target.targetCreated', {
      targetInfo: targetInfo('w', 'service_worker', url('background.js'))
    })
    await settle()
    expect(warned).toEqual([COMPANION_EXTENSION_ID])
  })

  it('leaves its popup out of the tab list, and keeps its options page', async () => {
    const lists: string[][] = []
    const { browser } = await launched({
      hooks: { onTabsChanged: (tabs) => lists.push(tabs.map((tab) => tab.url)) }
    })
    browser.event('Target.targetCreated', {
      targetInfo: targetInfo('p', 'page', url('popup.html'))
    })
    browser.event('Target.targetCreated', {
      targetInfo: targetInfo('t', 'page', url('options.html'))
    })
    await settle()
    expect(lists.flat()).toContain(url('options.html'))
    expect(lists.flat()).not.toContain(url('popup.html'))
  })
})

describe('launchBrowser: the tab list', () => {
  function titled(targetId: string, title: string, url: string, type = 'page'): TargetInfo {
    return { ...targetInfo(targetId, type, url), title }
  }

  function tabLists(hooks: { onTabsChanged?: (tabs: LaunchedBrowserTab[]) => void } = {}) {
    const lists: LaunchedBrowserTab[][] = []
    return {
      lists,
      hooks: { ...hooks, onTabsChanged: (tabs: LaunchedBrowserTab[]) => lists.push(tabs) }
    }
  }

  it('reports each tab with its title and URL, in the order the browser opened them', async () => {
    const { lists, hooks } = tabLists()
    const { browser } = await launched({ hooks })
    browser.event('Target.targetCreated', { targetInfo: titled('first-tab', '', 'about:blank') })
    browser.event('Target.targetCreated', {
      targetInfo: titled('p2', 'Harbor notices', 'https://ferry.test/notices')
    })
    browser.event('Target.targetInfoChanged', {
      targetInfo: titled('first-tab', 'Tuesday sailings', 'https://ferry.test/tue')
    })
    await settle()
    expect(lists.at(-1)).toEqual([
      { targetId: 'first-tab', title: 'Tuesday sailings', url: 'https://ferry.test/tue' },
      { targetId: 'p2', title: 'Harbor notices', url: 'https://ferry.test/notices' }
    ])
  })

  it('reports tabs under a proxy Egress too', async () => {
    const { lists, hooks } = tabLists()
    const { browser } = await launched({ egress: TOR, hooks })
    browser.event('Target.targetCreated', { targetInfo: titled('first-tab', '', 'about:blank') })
    await settle()
    expect(lists.at(-1)).toEqual([{ targetId: 'first-tab', title: '', url: 'about:blank' }])
  })

  it('drops a tab once its target is destroyed', async () => {
    const { lists, hooks } = tabLists()
    const { browser } = await launched({ hooks })
    browser.event('Target.targetCreated', { targetInfo: titled('first-tab', '', 'about:blank') })
    browser.event('Target.targetCreated', { targetInfo: titled('p2', 'B', 'https://b.test/') })
    browser.event('Target.targetDestroyed', { targetId: 'first-tab' })
    browser.event('Target.targetDestroyed', { targetId: 'never-a-tab' })
    await settle()
    expect(lists.at(-1)).toEqual([{ targetId: 'p2', title: 'B', url: 'https://b.test/' }])
    expect(lists).toHaveLength(3)
  })

  it('leaves out frames, workers, extension pages and prerendered pages', async () => {
    const { lists, hooks } = tabLists()
    const { browser } = await launched({ hooks })
    browser.event('Target.targetCreated', {
      targetInfo: titled('f', 'F', 'https://f.test/', 'iframe')
    })
    browser.event('Target.targetCreated', {
      targetInfo: titled('w', 'W', 'https://f.test/w.js', 'worker')
    })
    browser.event('Target.targetCreated', {
      targetInfo: titled('s', 'S', 'https://f.test/sw.js', 'service_worker')
    })
    browser.event('Target.targetCreated', {
      targetInfo: titled(
        'b',
        'B',
        `chrome-extension://${INSTALLED_EXTENSION}/bg.html`,
        'background_page'
      )
    })
    browser.event('Target.targetCreated', {
      targetInfo: { ...titled('r', 'R', 'https://f.test/next'), subtype: 'prerender' }
    })
    await settle()
    expect(lists).toEqual([])
  })

  it('reports nothing for a change that leaves the title and URL as they were', async () => {
    const { lists, hooks } = tabLists()
    const { browser } = await launched({ hooks })
    browser.event('Target.targetCreated', { targetInfo: titled('first-tab', '', 'about:blank') })
    browser.event('Target.targetInfoChanged', {
      targetInfo: { ...titled('first-tab', '', 'about:blank'), attached: false }
    })
    await settle()
    expect(lists).toHaveLength(1)
  })

  it("leaves out the browser's own pages for its toolbar", async () => {
    const { lists, hooks } = tabLists()
    const { browser } = await launched({ hooks })
    browser.event('Target.targetCreated', {
      targetInfo: titled('o', 'Omnibox Popup', 'chrome://omnibox-popup.top-chrome/')
    })
    browser.event('Target.targetCreated', {
      targetInfo: titled('n', 'New Tab', 'chrome://newtab/')
    })
    await settle()
    expect(lists).toEqual([[{ targetId: 'n', title: 'New Tab', url: 'chrome://newtab/' }]])
  })

  it('reads the tabs again on a timer, for the titles a page sets after it loads', async () => {
    const { lists, hooks } = tabLists()
    const listed: TargetInfo[] = [
      titled('first-tab', 'Tuesday sailings', 'https://ferry.test/tue'),
      titled('p3', 'Port timetable', 'https://ferry.test/port'),
      titled('o', 'Omnibox Popup', 'chrome://omnibox-popup.top-chrome/'),
      titled('w', 'Worker', 'https://ferry.test/w.js', 'service_worker')
    ]
    const { browser, launched: handle } = await launched({
      hooks,
      deps: { timeouts: { tabRefreshMs: 5 } },
      options: {
        respond: ({ method }) =>
          method === 'Target.getTargets' ? { result: { targetInfos: listed } } : undefined
      }
    })
    browser.event('Target.targetCreated', {
      targetInfo: titled('p2', 'ferry.test/notices', 'https://ferry.test/notices')
    })
    browser.event('Target.targetCreated', {
      targetInfo: titled('first-tab', 'ferry.test/tue', 'https://ferry.test/tue')
    })
    await vi.waitFor(() =>
      expect(lists.at(-1)).toEqual([
        { targetId: 'first-tab', title: 'Tuesday sailings', url: 'https://ferry.test/tue' },
        { targetId: 'p3', title: 'Port timetable', url: 'https://ferry.test/port' }
      ])
    )
    const reported = lists.length
    await new Promise((resolve) => setTimeout(resolve, 30))
    expect(lists).toHaveLength(reported)
    await handle.stop()
    const asked = browser.methods().filter((m) => m === 'Target.getTargets').length
    expect(asked).toBeGreaterThan(1)
    await new Promise((resolve) => setTimeout(resolve, 30))
    expect(browser.methods().filter((m) => m === 'Target.getTargets')).toHaveLength(asked)
  })

  it('does not read the tabs before the launch has passed its checks', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] })
    let pass: () => void = () => {}
    let checking: () => void = () => {}
    const reached = new Promise<void>((resolve) => {
      checking = resolve
    })
    const checkFirstTab = (): Promise<void> => {
      checking()
      return new Promise((resolve) => {
        pass = resolve
      })
    }
    const { browser, launching } = start({
      hooks: { checkFirstTab },
      deps: { timeouts: { tabRefreshMs: 1 } }
    })
    await reached
    vi.advanceTimersByTime(50)
    await settle()
    expect(browser.methods()).not.toContain('Target.getTargets')
    pass()
    await launching
    vi.advanceTimersByTime(1)
    await settle()
    expect(browser.methods()).toContain('Target.getTargets')
    browser.kill('SIGKILL')
  })

  it('cuts a title or URL past the limit the panel shows', async () => {
    const { lists, hooks } = tabLists()
    const { browser } = await launched({ hooks })
    const long = 'x'.repeat(TAB_TEXT_LIMIT + 500)
    browser.event('Target.targetCreated', {
      targetInfo: titled('first-tab', long, `data:text/html,${long}`)
    })
    await settle()
    const [tab] = lists.at(-1) ?? []
    expect(tab.title).toHaveLength(TAB_TEXT_LIMIT)
    expect(tab.url).toHaveLength(TAB_TEXT_LIMIT)
    expect(tab.url.startsWith('data:text/html,x')).toBe(true)
  })
})

describe('launchBrowser: stopping', () => {
  it('sends Browser.close, waits for the exit, and only then removes the throwaway profile', async () => {
    let exitedAtRemoval: boolean | undefined
    const { browser, launched: handle } = await launched({
      deps: {
        removeProfile: (path, profile) => {
          exitedAtRemoval = browser.exited
          removeSessionProfile(path, profile)
        }
      }
    })
    const sessionDir = throwawayDir(handle.profile)
    expect(existsSync(sessionDir)).toBe(true)
    const exit = await handle.stop()
    expect(exit).toEqual({ code: 0, signal: null })
    expect(browser.methods().at(-1)).toBe('Browser.close')
    expect(browser.signals).toEqual([])
    expect(exitedAtRemoval).toBe(true)
    expect(existsSync(sessionDir)).toBe(false)
  })

  it('sends one Browser.close however often stop is called', async () => {
    const { browser, launched: handle } = await launched()
    const [first, second] = await Promise.all([handle.stop(), handle.stop()])
    expect(first).toBe(second)
    expect(browser.methods().filter((m) => m === 'Browser.close')).toHaveLength(1)
  })

  it('kills a browser that does not exit within the close timeout', async () => {
    const { browser, launched: handle } = await launched({ options: { exitOnClose: false } })
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    const stopping = handle.stop()
    await settle()
    vi.advanceTimersByTime(LAUNCHER_TIMEOUTS.closeMs - 1)
    await settle()
    expect(browser.signals).toEqual([])
    vi.advanceTimersByTime(1)
    expect(await stopping).toEqual({ code: null, signal: 'SIGKILL' })
    expect(browser.signals).toEqual(['SIGKILL'])
    expect(existsSync(throwawayDir(handle.profile))).toBe(false)
  })

  it('rejects when even the kill does not end it, leaving the profile to the startup sweep', async () => {
    const { launched: handle } = await launched({
      options: { exitOnClose: false, exitOnKill: false }
    })
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    const stopping = handle.stop()
    stopping.catch(() => {})
    await settle()
    vi.advanceTimersByTime(LAUNCHER_TIMEOUTS.closeMs)
    await settle()
    vi.advanceTimersByTime(LAUNCHER_TIMEOUTS.killMs)
    const error = await stopping.catch((err: unknown) => err)
    expect(codeOf(error)).toBe('BROWSER_DID_NOT_EXIT')
    expect((error as Error).message).toBe('Google Chrome did not exit after Birdbrain killed it.')
    expect(existsSync(throwawayDir(handle.profile))).toBe(true)
  })

  it('removes the profile of a browser the Operator closed, and stop then sends nothing', async () => {
    const { browser, launched: handle } = await launched()
    browser.exit(0)
    expect(await handle.exited).toEqual({ code: 0, signal: null })
    expect(existsSync(throwawayDir(handle.profile))).toBe(false)
    expect(await handle.stop()).toEqual({ code: 0, signal: null })
    expect(browser.methods()).not.toContain('Browser.close')
  })

  it('kills a browser that closes its debugging connection but keeps running', async () => {
    const { browser, launched: handle } = await launched({ options: { exitOnKill: true } })
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    browser.fromBrowser.push(null)
    await settle()
    vi.advanceTimersByTime(LAUNCHER_TIMEOUTS.closeMs - 1)
    await settle()
    expect(browser.signals).toEqual([])
    vi.advanceTimersByTime(1)
    await settle()
    expect(browser.signals).toEqual(['SIGKILL'])
    expect(await handle.exited).toEqual({ code: null, signal: 'SIGKILL' })
  })

  it('reports a profile it could not remove with the exit instead of throwing', async () => {
    const locked = new Error('EBUSY: resource busy or locked')
    const { launched: handle } = await launched({
      deps: {
        removeProfile: () => {
          throw locked
        }
      }
    })
    expect(await handle.stop()).toEqual({ code: 0, signal: null, profileError: locked })
  })

  it('runs on a throwaway profile the caller made, and never removes it', async () => {
    const sessionProfile = createSessionProfile(sessionData, 'chrome')
    const kept = () => expect(existsSync(sessionProfile.profileDir)).toBe(true)

    const stopped = await launched({ sessionProfile })
    expect(profileDirOf(stopped.calls[0].args)).toBe(sessionProfile.profileDir)
    expect(stopped.launched.profile).toEqual(sessionProfile)
    expect(await stopped.launched.stop()).toEqual({ code: 0, signal: null })
    kept()

    const closed = await launched({ sessionProfile })
    closed.browser.exit(0)
    expect(await closed.launched.exited).toEqual({ code: 0, signal: null })
    kept()

    const unspawned = start({ sessionProfile, options: { spawnError: new Error('ENOENT') } })
    expect(codeOf(await unspawned.launching.catch((err: unknown) => err))).toBe(
      'BROWSER_SPAWN_FAILED'
    )
    kept()

    const invalid = new Error('The Egress proxy address is not usable')
    const unbuilt = start({
      sessionProfile,
      deps: {
        buildArgs: () => {
          throw invalid
        }
      }
    })
    await expect(unbuilt.launching).rejects.toBe(invalid)
    kept()
  })

  it('kills the process at once for quitting, where nothing can be awaited', async () => {
    const { browser, launched: handle } = await launched()
    handle.kill()
    expect(browser.signals).toEqual(['SIGKILL'])
    await handle.exited
  })
})

describe('launchBrowser: port mode', () => {
  const PORT = 9333
  const SOCKET_URL = `ws://127.0.0.1:${PORT}/devtools/browser/0a1b2c`

  interface PortSetup {
    options?: FakeBrowserOptions
    // What /json/version answers on each ask; a throw is a port nothing answers on.
    endpoint?: (port: number) => unknown
    timeouts?: LauncherDeps['timeouts']
    personaId?: string
    signal?: AbortSignal
    deps?: Pick<LauncherDeps, 'readCommandLine' | 'killProcess'>
  }

  // The fake process plays the browser behind the port: the socket the launcher opens is its
  // descriptors, so the commands it answers are the ones sent over the port.
  function startPort(setup: PortSetup = {}) {
    const { options, endpoint, timeouts, personaId, signal, deps } = setup
    const fake = fakeBrowser(options)
    const asked: number[] = []
    const sockets: string[] = []
    const launching = launchBrowser(
      {
        browser: CHROME,
        egress: DIRECT,
        sessionDataPath: sessionData,
        connection: 'port',
        personaId,
        signal
      },
      {
        spawn: fake.spawn,
        readCommandLine: fake.readCommandLine,
        pickPort: async () => PORT,
        readEndpoint: async (port) => {
          asked.push(port)
          return endpoint ? endpoint(port) : { webSocketDebuggerUrl: SOCKET_URL }
        },
        connectSocket: async (url) => {
          sockets.push(url)
          const { toBrowser, fromBrowser } = fake.browser
          return createCdpClient({ toBrowser, fromBrowser })
        },
        timeouts: { tabRefreshMs: 3_600_000, portPollMs: 5, ...timeouts },
        ...deps
      }
    )
    launching.catch(() => {})
    return { ...fake, launching, asked, sockets }
  }

  it('spawns with the fixed port in place of the pipe, every other switch unchanged', async () => {
    const { calls, launching } = startPort()
    const handle = await launching
    const [{ args, options }] = calls
    const profileDir = profileDirOf(args)
    expect(args).toEqual(
      buildLaunchArgs({ profileDir, egress: DIRECT, connection: { kind: 'port', port: PORT } })
    )
    expect(args).toContain(`--remote-debugging-port=${PORT}`)
    expect(args).not.toContain('--remote-debugging-pipe')
    expect(options).toEqual({ stdio: ['ignore', 'ignore', 'pipe'], detached: false })
    expect(handle.connection).toBe('port')
  })

  it('asks /json/version on the port, connects to the socket it names, and checks the process first', async () => {
    const { browser, asked, sockets, launching } = startPort()
    await launching
    expect(asked[0]).toBe(PORT)
    expect(sockets).toEqual([SOCKET_URL])
    expect(browser.methods().slice(0, 3)).toEqual([
      'SystemInfo.getProcessInfo',
      'Browser.getVersion',
      'Browser.setPermission'
    ])
  })

  it('checks the command line of the process it confirmed, without asking for it twice', async () => {
    const { browser, readPids, launching } = startPort()
    await launching
    expect(readPids).toEqual([4242])
    expect(
      browser.methods().filter((method) => method === 'SystemInfo.getProcessInfo')
    ).toHaveLength(1)
  })

  it('refuses an added switch, and closes the browser it confirmed', async () => {
    const { browser, calls, launching } = startPort({
      options: { commandLine: (args) => [...args, '--remote-allow-origins=*'], exitOnKill: false }
    })
    const error = await launching.catch((err: unknown) => err)
    expect(codeOf(error)).toBe('BROWSER_SWITCHES_ADDED')
    expect((error as Error).message).toContain('--remote-allow-origins. ')
    expect(browser.methods()).toEqual([
      'SystemInfo.getProcessInfo',
      'Browser.getVersion',
      'Browser.close'
    ])
    expect(browser.exited).toBe(true)
    expect(existsSync(sessionDirOf(calls[0].args))).toBe(false)
  })

  it('refuses and closes a browser that a launcher started as its child with an added switch', async () => {
    const { browser, calls, readPids, launching } = startPort({
      options: {
        respond: ({ method }) =>
          method === 'SystemInfo.getProcessInfo'
            ? { result: { processInfo: [{ type: 'browser', id: 5151, cpuTime: 0 }] } }
            : undefined,
        commandLine: (args) => ['--no-sandbox', ...args],
        exitOnKill: false
      }
    })
    const error = await launching.catch((err: unknown) => err)
    expect(codeOf(error)).toBe('BROWSER_SWITCHES_ADDED')
    expect((error as Error).message).toContain('--no-sandbox. ')
    expect(readPids).toEqual([5151])
    expect(browser.methods()).toEqual(['SystemInfo.getProcessInfo', 'Browser.close'])
    expect(browser.exited).toBe(true)
    expect(existsSync(sessionDirOf(calls[0].args))).toBe(false)
  })

  // The spawned process is a launcher that stayed as the browser's parent and added nothing.
  const LAUNCHED_AS_CHILD: FakeBrowserOptions = {
    respond: ({ method }) =>
      method === 'SystemInfo.getProcessInfo'
        ? { result: { processInfo: [{ type: 'browser', id: 5151, cpuTime: 0 }] } }
        : undefined,
    exitOnKill: false
  }

  it("closes a browser that a launcher started as its child with the launch's own switches", async () => {
    const { browser, calls, readPids, launching } = startPort({ options: LAUNCHED_AS_CHILD })
    const error = await launching.catch((err: unknown) => err)
    expect(codeOf(error)).toBe('BROWSER_PORT_NOT_OURS')
    expect((error as Error).message).toBe(
      `Google Chrome could not be confirmed on port ${PORT}: the listener is process 5151, not ` +
        'the browser Birdbrain started (process 4242), so Birdbrain closed it.'
    )
    expect(readPids).toEqual([5151])
    expect(browser.methods()).toEqual(['SystemInfo.getProcessInfo', 'Browser.close'])
    expect(browser.exited).toBe(true)
    expect(existsSync(sessionDirOf(calls[0].args))).toBe(false)
  })

  it('kills that browser when it does not act on Browser.close', async () => {
    const killed: Array<[number, string]> = []
    const { launching } = startPort({
      options: { ...LAUNCHED_AS_CHILD, exitOnClose: false },
      timeouts: { closeMs: 20, killMs: 20 },
      deps: { killProcess: (pid, signal) => killed.push([pid, signal]) }
    })
    expect(codeOf(await launching.catch((err: unknown) => err))).toBe('BROWSER_PORT_NOT_OURS')
    expect(killed).toEqual([[5151, 'SIGKILL']])
  })

  it('kills that browser at once when the launch is cancelled while it closes', async () => {
    const controller = new AbortController()
    const killed: Array<[number, string]> = []
    const { browser, launching } = startPort({
      signal: controller.signal,
      options: { ...LAUNCHED_AS_CHILD, exitOnClose: false },
      timeouts: { closeMs: 20, killMs: 20 },
      deps: { killProcess: (pid, signal) => killed.push([pid, signal]) }
    })
    await settle()
    expect(browser.methods().at(-1)).toBe('Browser.close')
    controller.abort()
    expect(killed).toEqual([[5151, 'SIGKILL']])
    expect(codeOf(await launching.catch((err: unknown) => err))).toBe('BROWSER_LAUNCH_CANCELLED')
  })

  it('sends that browser nothing on a platform with no command line reader', async () => {
    const { browser, launching } = startPort({
      options: LAUNCHED_AS_CHILD,
      timeouts: { killMs: 20 },
      deps: { readCommandLine: null }
    })
    const error = await launching.catch((err: unknown) => err)
    expect(codeOf(error)).toBe('BROWSER_PORT_NOT_OURS')
    expect((error as Error).message).toContain(', so Birdbrain stopped the launch.')
    expect(browser.methods()).toEqual(['SystemInfo.getProcessInfo'])
  })

  it("sends nothing to another program's browser, whose command line is not this launch's", async () => {
    const { browser, launching } = startPort({
      options: {
        respond: ({ method }) =>
          method === 'SystemInfo.getProcessInfo'
            ? { result: { processInfo: [{ type: 'browser', id: 777, cpuTime: 0 }] } }
            : undefined,
        commandLine: () => ['--user-data-dir=/home/op/other', '--no-sandbox']
      }
    })
    const error = await launching.catch((err: unknown) => err)
    expect(codeOf(error)).toBe('BROWSER_PORT_NOT_OURS')
    expect(browser.methods()).toEqual(['SystemInfo.getProcessInfo'])
  })

  it('reports the pipe as the connection when none is asked for', async () => {
    const { launched: handle } = await launched()
    expect(handle.connection).toBe('pipe')
  })

  it('waits for the port to answer, asking again until it does', async () => {
    let asks = 0
    const { launching, asked } = startPort({
      endpoint: () => {
        asks += 1
        if (asks < 3) throw new Error('ECONNREFUSED')
        return { webSocketDebuggerUrl: SOCKET_URL }
      }
    })
    await launching
    expect(asked).toEqual([PORT, PORT, PORT])
  })

  it('closes the browser and fails when another program holds the port, so nothing answers', async () => {
    const { browser, calls, sockets, launching } = startPort({
      endpoint: () => {
        throw new Error('ECONNREFUSED')
      },
      timeouts: { connectMs: 50 }
    })
    browser.writeStderr('bind() failed: Address already in use (98)')
    const error = await launching.catch((err: unknown) => err)
    expect(codeOf(error)).toBe('BROWSER_NO_CONNECTION')
    expect((error as Error).message).toBe(
      `Google Chrome did not answer on port ${PORT} within 0 seconds, so Birdbrain closed it. ` +
        'Another program on this computer may be using that port.'
    )
    expect((error as { diagnostic: string }).diagnostic).toContain('Address already in use')
    expect(sockets).toEqual([])
    expect(browser.signals).toEqual(['SIGKILL'])
    expect(browser.commands).toEqual([])
    expect(existsSync(sessionDirOf(calls[0].args))).toBe(false)
  })

  it('says the browser exited when it goes before the port answers', async () => {
    const { browser, calls, launching } = startPort({
      endpoint: () => {
        throw new Error('ECONNREFUSED')
      }
    })
    await settle()
    browser.exit(21)
    const error = await launching.catch((err: unknown) => err)
    expect(codeOf(error)).toBe('BROWSER_NO_CONNECTION')
    expect((error as Error).message).toBe('Google Chrome quit before it answered Birdbrain.')
    expect(existsSync(sessionDirOf(calls[0].args))).toBe(false)
  })

  it.each([
    ['another process', [{ type: 'browser', id: 777, cpuTime: 0 }], 'the listener is process 777'],
    [
      'no browser process',
      [{ type: 'renderer', id: 4242, cpuTime: 0 }],
      'named no browser process'
    ],
    ['a process list that is not a list', {}, 'named no browser process'],
    ['an empty entry', [null], 'named no browser process']
  ])(
    'stops the launch when the listener names %s, sending nothing after the check',
    async (_, processInfo, why) => {
      const { browser, calls, launching } = startPort({
        options: {
          respond: ({ method }) =>
            method === 'SystemInfo.getProcessInfo' ? { result: { processInfo } } : undefined,
          commandLine: () => ['--user-data-dir=/home/op/other']
        }
      })
      const error = await launching.catch((err: unknown) => err)
      expect(codeOf(error)).toBe('BROWSER_PORT_NOT_OURS')
      expect((error as Error).message).toContain(why)
      expect((error as Error).message).toContain(', so Birdbrain stopped the launch.')
      expect(browser.methods()).toEqual(['SystemInfo.getProcessInfo'])
      expect(browser.signals).toEqual(['SIGKILL'])
      expect(existsSync(sessionDirOf(calls[0].args))).toBe(false)
    }
  )

  it('stops the launch when the process check fails', async () => {
    const { browser, launching } = startPort({
      options: {
        respond: ({ method }) =>
          method === 'SystemInfo.getProcessInfo' ? { error: { message: 'not found' } } : undefined
      }
    })
    const error = await launching.catch((err: unknown) => err)
    expect(codeOf(error)).toBe('BROWSER_PORT_NOT_OURS')
    expect((error as Error).message).toBe(
      `Google Chrome could not be confirmed on port ${PORT}: the process check failed ` +
        '(SystemInfo.getProcessInfo failed: not found), so Birdbrain stopped the launch.'
    )
    expect(browser.methods()).toEqual(['SystemInfo.getProcessInfo'])
  })

  it("runs on a Persona's profile, and keeps it when the port never answers", async () => {
    const personaDir = join(sessionData, 'launched-browsers', 'persona-p-a', 'chrome')
    const failed = startPort({
      personaId: 'p-a',
      endpoint: () => {
        throw new Error('ECONNREFUSED')
      },
      timeouts: { connectMs: 50 }
    })
    const error = await failed.launching.catch((err: unknown) => err)
    expect(codeOf(error)).toBe('BROWSER_NO_CONNECTION')
    expect(profileDirOf(failed.calls[0].args)).toBe(personaDir)
    expect(existsSync(personaDir)).toBe(true)

    const { calls, launching } = startPort({ personaId: 'p-a' })
    const handle = await launching
    expect(profileDirOf(calls[0].args)).toBe(personaDir)
    expect(calls[0].args).toContain(`--remote-debugging-port=${PORT}`)
    expect(handle.connection).toBe('port')
    expect(handle.profile).toEqual({ personaId: 'p-a', profileDir: personaDir })
  })

  it('refuses a /json/version that names a socket off this port, without connecting', async () => {
    const { browser, sockets, launching } = startPort({
      endpoint: () => ({ webSocketDebuggerUrl: 'ws://127.0.0.1:9444/devtools/browser/0a1b2c' })
    })
    const error = await launching.catch((err: unknown) => err)
    expect(codeOf(error)).toBe('BROWSER_PORT_NOT_OURS')
    expect((error as Error).message).toBe(
      `Google Chrome could not be confirmed on port ${PORT}: what answered there named no ` +
        'browser connection on that port, so Birdbrain stopped the launch.'
    )
    expect(sockets).toEqual([])
    expect(browser.signals).toEqual(['SIGKILL'])
  })
})

describe('browserSocketUrl', () => {
  it.each([
    [{ webSocketDebuggerUrl: 'ws://127.0.0.1:9333/devtools/browser/x' }, true],
    [{ webSocketDebuggerUrl: 'ws://localhost:9333/devtools/browser/x' }, false],
    [{ webSocketDebuggerUrl: 'ws://127.0.0.1:9334/devtools/browser/x' }, false],
    [{ webSocketDebuggerUrl: 'wss://127.0.0.1:9333/devtools/browser/x' }, false],
    [{ webSocketDebuggerUrl: 'ws://127.0.0.1:9333/devtools/page/x' }, false],
    [{ webSocketDebuggerUrl: 'not a url' }, false],
    [{}, false],
    [null, false]
  ])('accepts only a browser socket on 127.0.0.1 at the port: %j', (endpoint, ok) => {
    expect(browserSocketUrl(endpoint, 9333) !== null).toBe(ok)
  })
})

describe('pickFreePort', () => {
  it('returns a loopback port that is free again once it resolves', async () => {
    const port = await pickFreePort()
    expect(port).toBeGreaterThan(0)
    expect(port).toBeLessThan(65_536)
  })
})

describe('readJsonVersion', () => {
  // A loopback HTTP server that answers every request with `body`.
  async function serving(body: string): Promise<{ port: number; close: () => Promise<void> }> {
    const server = createHttpServer((_, res) => {
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(body)
    })
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    const { port } = server.address() as AddressInfo
    return {
      port,
      close: () => new Promise<void>((resolve) => server.close(() => resolve()))
    }
  }

  it('reads the answer on the port', async () => {
    const answer = { webSocketDebuggerUrl: 'ws://127.0.0.1:1/devtools/browser/x' }
    const { port, close } = await serving(JSON.stringify(answer))
    try {
      await expect(readJsonVersion(port, 2_000)).resolves.toEqual(answer)
    } finally {
      await close()
    }
  })

  it('refuses an answer past the size cap', async () => {
    const padding = 'x'.repeat(JSON_VERSION_MAX_BYTES)
    const { port, close } = await serving(JSON.stringify({ padding }))
    try {
      await expect(readJsonVersion(port, 2_000)).rejects.toThrow(
        `/json/version answered more than ${JSON_VERSION_MAX_BYTES} bytes`
      )
    } finally {
      await close()
    }
  })
})

// The Persona at launch (#1833): the browser runs on the Persona's own profile, which stays.
describe('launchBrowser: a Persona profile', () => {
  const PERSONA_PROFILE = () => join(sessionData, 'launched-browsers', 'persona-p-a', 'chrome')

  // The preferences file as the browser would find it, read when the argument list is built,
  // just before the spawn.
  function readingPreferences(): { deps: Omit<LauncherDeps, 'spawn'>; read: () => unknown } {
    let preferences: unknown
    return {
      deps: {
        buildArgs: (input) => {
          const file = join(input.profileDir, 'Default', 'Preferences')
          preferences = JSON.parse(readFileSync(file, 'utf8'))
          return buildLaunchArgs(input)
        }
      },
      read: () => preferences
    }
  }

  it('spawns on the Persona profile with password saving off and sync off, and keeps it', async () => {
    const before = readingPreferences()
    const { calls, launched: handle } = await launched({ personaId: 'p-a', deps: before.deps })
    const { args } = calls[0]
    expect(profileDirOf(args)).toBe(PERSONA_PROFILE())
    expect(args).toContain('--disable-sync')
    expect(before.read()).toEqual({ credentials_enable_service: false })
    expect(handle.profile).toEqual({ personaId: 'p-a', profileDir: PERSONA_PROFILE() })
    expect(await handle.stop()).toEqual({ code: 0, signal: null })
    expect(existsSync(PERSONA_PROFILE())).toBe(true)
    expect(readdirSync(join(sessionData, 'launched-browsers'))).toEqual(['persona-p-a'])
  })

  it('keeps the preferences a browser wrote at an earlier launch', async () => {
    mkdirSync(join(PERSONA_PROFILE(), 'Default'), { recursive: true })
    const written = { credentials_enable_service: false, profile: { name: 'Person 1' } }
    writeFileSync(join(PERSONA_PROFILE(), 'Default', 'Preferences'), JSON.stringify(written))
    const before = readingPreferences()
    await launched({ personaId: 'p-a', deps: before.deps })
    expect(before.read()).toEqual(written)
  })

  it('keeps the Persona profile when the spawn fails, and when the browser exits by itself', async () => {
    const missing = Object.assign(new Error('spawn ENOENT'), { code: 'ENOENT' })
    const failed = start({ personaId: 'p-a', options: { spawnError: missing } })
    expect(codeOf(await failed.launching.catch((err: unknown) => err))).toBe('BROWSER_SPAWN_FAILED')
    expect(existsSync(PERSONA_PROFILE())).toBe(true)

    const { browser, launched: handle } = await launched({ personaId: 'p-a' })
    browser.exit(0)
    expect(await handle.exited).toEqual({ code: 0, signal: null })
    expect(existsSync(PERSONA_PROFILE())).toBe(true)
  })
})
