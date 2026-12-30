import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import type { KnownEgress } from '@shared/types'
import type { ImportedCookie } from '@main/services/persona/cookieFiles'
import { buildLaunchArgs } from '@main/services/launchedBrowser/launchArgs'
import { personaProfileDir } from '@main/services/launchedBrowser/profiles'
import {
  cookieParam,
  seedPersonaProfile,
  type SeedingDeps
} from '@main/services/launchedBrowser/seeding'
import {
  FAKE_VERSION,
  fakeBrowser,
  settle,
  type FakeBrowserOptions,
  type SentCommand
} from '../../../helpers/fakeLaunchedBrowser'

const CHROME = {
  family: 'chrome' as const,
  label: 'Google Chrome',
  executablePath: '/opt/google/chrome/chrome'
}
const DIRECT: KnownEgress = { kind: 'direct' }
const TOR: KnownEgress = { kind: 'tor', proxyUrl: 'socks5://127.0.0.1:9050', label: 'Tor' }
const PERSONA = 'persona-1'

// Values a test can search every message for; none is a real credential.
const SID: ImportedCookie = {
  line: 1,
  name: 'sid',
  value: 'seed-secret-sid-7f3a',
  domain: '.example.com',
  hostOnly: false,
  path: '/',
  secure: true,
  httpOnly: true,
  expirationDate: 4102444800,
  sameSite: 'lax'
}
const PREF: ImportedCookie = {
  line: 2,
  name: 'pref',
  value: 'seed-secret-pref-91c2',
  domain: 'app.example.com',
  hostOnly: true,
  path: '/account',
  secure: false,
  httpOnly: false,
  sameSite: 'unspecified'
}

let sessionData: string

beforeEach(() => {
  sessionData = mkdtempSync(join(tmpdir(), 'birdbrain-seeding-'))
})

afterEach(() => {
  rmSync(sessionData, { recursive: true, force: true })
})

function start(
  options: FakeBrowserOptions = {},
  {
    cookies = [SID, PREF],
    egress = DIRECT,
    signal,
    deps
  }: {
    cookies?: ImportedCookie[]
    egress?: KnownEgress
    signal?: AbortSignal
    deps?: Omit<SeedingDeps, 'spawn'>
  } = {}
) {
  const fake = fakeBrowser(options)
  const seeding = seedPersonaProfile(
    { browser: CHROME, egress, sessionDataPath: sessionData, personaId: PERSONA, cookies, signal },
    { spawn: fake.spawn, readCommandLine: fake.readCommandLine, ...deps }
  )
  return { ...fake, seeding }
}

function failure(error: unknown): { code?: unknown; message?: unknown } {
  return error as { code?: unknown; message?: unknown }
}

describe('cookieParam', () => {
  it('gives a cookie that is not host-only a period-led domain, and no url', () => {
    expect(cookieParam(SID)).toEqual({
      name: 'sid',
      value: 'seed-secret-sid-7f3a',
      domain: '.example.com',
      path: '/',
      secure: true,
      httpOnly: true,
      sameSite: 'Lax',
      expires: 4102444800
    })
    expect(cookieParam({ ...SID, domain: 'example.com' }).domain).toBe('.example.com')
  })

  it('gives a host-only cookie a url and no domain, and a session cookie no expiry', () => {
    expect(cookieParam(PREF)).toEqual({
      name: 'pref',
      value: 'seed-secret-pref-91c2',
      url: 'http://app.example.com/account',
      path: '/account',
      secure: false,
      httpOnly: false
    })
    expect(cookieParam({ ...PREF, secure: true }).url).toBe('https://app.example.com/account')
  })

  it.each([
    ['lax', 'Lax'],
    ['strict', 'Strict'],
    ['no_restriction', 'None'],
    ['unspecified', undefined]
  ] as const)('maps the sameSite value %s to %s', (sameSite, expected) => {
    expect(cookieParam({ ...SID, sameSite }).sameSite).toBe(expected)
  })
})

describe('seedPersonaProfile', () => {
  it("starts the browser windowless on the Persona's profile with the Egress's list", async () => {
    const { calls, seeding } = start({}, { egress: TOR })
    await seeding
    const profileDir = personaProfileDir(sessionData, PERSONA, 'chrome')
    expect(calls).toHaveLength(1)
    expect(calls[0].command).toBe(CHROME.executablePath)
    expect(calls[0].args).toEqual(buildLaunchArgs({ profileDir, egress: TOR, windowless: true }))
    expect(calls[0].args).toContain('--disable-sync')
    expect(calls[0].options).toMatchObject({
      stdio: ['ignore', 'ignore', 'ignore', 'pipe', 'pipe']
    })
    // Made on first use with password saving off, as a launch under the Persona makes it.
    const preferences = JSON.parse(readFileSync(join(profileDir, 'Default', 'Preferences'), 'utf8'))
    expect(preferences).toEqual({ credentials_enable_service: false })
  })

  it('sends the version, one cookie per command, then the close, and nothing else', async () => {
    const { browser, seeding } = start()
    expect(await seeding).toEqual({ accepted: 2, rejected: [] })
    expect(browser.methods()).toEqual([
      'Browser.getVersion',
      'SystemInfo.getProcessInfo',
      'Storage.setCookies',
      'Storage.setCookies',
      'Browser.close'
    ])
    const sent = browser.commands.filter(({ method }) => method === 'Storage.setCookies')
    expect(sent.map(({ params }) => params)).toEqual([
      { cookies: [cookieParam(SID)] },
      { cookies: [cookieParam(PREF)] }
    ])
    expect(browser.exited).toBe(true)
    expect(browser.signals).toEqual([])
  })

  it('counts a cookie the browser refuses as rejected by the session, by its line', async () => {
    const refuseHostOnly = ({ method, params }: SentCommand) => {
      const [cookie] = (params as { cookies?: Array<{ url?: string }> }).cookies ?? [{}]
      return method === 'Storage.setCookies' && cookie.url
        ? { error: { message: 'Invalid cookie fields' } }
        : undefined
    }
    const { browser, seeding } = start({ respond: refuseHostOnly })
    expect(await seeding).toEqual({
      accepted: 1,
      rejected: [{ line: 2, reason: 'rejected-by-session' }]
    })
    expect(browser.methods().at(-1)).toBe('Browser.close')
  })

  it('counts a SameSite=None cookie without Secure refused, and does not send it', async () => {
    const cross: ImportedCookie = { ...SID, line: 3, secure: false, sameSite: 'no_restriction' }
    const secureCross: ImportedCookie = { ...cross, line: 4, secure: true }
    const { browser, seeding } = start({}, { cookies: [cross, secureCross] })
    expect(await seeding).toEqual({
      accepted: 1,
      rejected: [{ line: 3, reason: 'rejected-by-session' }]
    })
    const sent = browser.commands.filter(({ method }) => method === 'Storage.setCookies')
    expect(sent.map(({ params }) => params)).toEqual([{ cookies: [cookieParam(secureCross)] }])
  })

  it('starts nothing when the run is already stopped', async () => {
    const controller = new AbortController()
    controller.abort()
    const { calls, seeding } = start({}, { signal: controller.signal })
    await expect(seeding).rejects.toMatchObject({
      code: 'BROWSER_SEEDING_STOPPED',
      message: 'Birdbrain stopped Google Chrome while it filled the profile.'
    })
    expect(calls).toEqual([])
  })

  it('kills the browser and reports the stop when the run stops mid-way', async () => {
    const controller = new AbortController()
    const { browser, seeding } = start(
      {
        respond: ({ method }) => {
          if (method !== 'Storage.setCookies') return undefined
          controller.abort()
          return 'silent'
        }
      },
      { signal: controller.signal }
    )
    await expect(seeding).rejects.toMatchObject({ code: 'BROWSER_SEEDING_STOPPED' })
    expect(browser.signals).toContain('SIGKILL')
    expect(browser.exited).toBe(true)
    expect(browser.methods()).not.toContain('Browser.close')
  })

  it('reports a browser that exits before answering, as one on a busy profile does', async () => {
    // The first command is written before `start` returns, so the exit waits a turn.
    const { browser, seeding } = start({
      respond: ({ method }) => {
        if (method !== 'Browser.getVersion') return undefined
        setImmediate(() => browser.exit(0))
        return 'silent'
      }
    })
    await expect(seeding).rejects.toMatchObject({
      code: 'BROWSER_NO_CONNECTION',
      message: 'Google Chrome quit before it answered Birdbrain.'
    })
    expect(browser.methods()).toEqual(['Browser.getVersion'])
  })

  it('reports a browser that never answers, and kills it', async () => {
    const { browser, seeding } = start(
      { respond: () => 'silent' },
      { deps: { timeouts: { connectMs: 20 } } }
    )
    await expect(seeding).rejects.toMatchObject({
      code: 'BROWSER_NO_CONNECTION',
      message: 'Google Chrome did not answer within 0 seconds, so Birdbrain closed it.'
    })
    expect(browser.signals).toEqual(['SIGKILL'])
  })

  it('refuses a browser below the version floor before it writes a cookie', async () => {
    const old = { ...FAKE_VERSION, product: 'Chrome/120.0.6099.71' }
    const { browser, seeding } = start({
      respond: ({ method }) => (method === 'Browser.getVersion' ? { result: old } : undefined)
    })
    await expect(seeding).rejects.toMatchObject({ code: 'BROWSER_BELOW_FLOOR' })
    expect(browser.methods()).toEqual(['Browser.getVersion'])
    expect(browser.signals).toEqual(['SIGKILL'])
  })

  it('refuses a product it does not recognize', async () => {
    const other = { ...FAKE_VERSION, product: 'Firefox/140.0' }
    const { seeding } = start({
      respond: ({ method }) => (method === 'Browser.getVersion' ? { result: other } : undefined)
    })
    await expect(seeding).rejects.toMatchObject({ code: 'BROWSER_UNRECOGNIZED' })
  })

  it('refuses a browser with an added switch before it writes a cookie, and keeps the profile', async () => {
    const { browser, readPids, seeding } = start({
      commandLine: (args) => ['--password-store=gnome-libsecret', ...args],
      exitOnKill: false
    })
    await expect(seeding).rejects.toMatchObject({
      code: 'BROWSER_SWITCHES_ADDED',
      message:
        'Google Chrome started with more than the switches Birdbrain set: --password-store. ' +
        'Birdbrain closed it. Choose the browser program itself in Settings → Capture, not a ' +
        'launcher that adds switches.'
    })
    expect(readPids).toEqual([4242])
    expect(browser.methods()).toEqual([
      'Browser.getVersion',
      'SystemInfo.getProcessInfo',
      'Browser.close'
    ])
    expect(browser.exited).toBe(true)
    expect(existsSync(personaProfileDir(sessionData, PERSONA, 'chrome'))).toBe(true)
  })

  it('refuses a browser whose command line it cannot check', async () => {
    const { browser, seeding } = start({ commandLine: () => [] })
    await expect(seeding).rejects.toMatchObject({ code: 'BROWSER_SWITCHES_UNCHECKED' })
    expect(browser.methods()).not.toContain('Storage.setCookies')
  })

  // The spawned process is a launcher: the browser it started runs on past Browser.close.
  const LAUNCHED_AS_CHILD: FakeBrowserOptions = {
    commandLine: (args) => ['--password-store=gnome-libsecret', ...args],
    exitOnClose: false,
    respond: ({ method }) =>
      method === 'SystemInfo.getProcessInfo'
        ? { result: { processInfo: [{ type: 'browser', id: 5151, cpuTime: 0 }] } }
        : undefined
  }

  it('kills the browser process itself when it does not act on Browser.close', async () => {
    const killed: Array<[number, string]> = []
    const { browser, readPids, seeding } = start(LAUNCHED_AS_CHILD, {
      deps: {
        timeouts: { closeMs: 20 },
        killProcess: (pid, signal) => killed.push([pid, signal])
      }
    })
    await expect(seeding).rejects.toMatchObject({ code: 'BROWSER_SWITCHES_ADDED' })
    expect(browser.methods().at(-1)).toBe('Browser.close')
    expect(killed).toEqual([[5151, 'SIGKILL']])
    // Read once for the check and again just before the kill.
    expect(readPids).toEqual([5151, 5151])
  })

  it('kills that browser at once, and only once, when the run stops while it closes', async () => {
    const controller = new AbortController()
    const killed: Array<[number, string]> = []
    const { browser, seeding } = start(LAUNCHED_AS_CHILD, {
      signal: controller.signal,
      deps: {
        timeouts: { closeMs: 20 },
        killProcess: (pid, signal) => killed.push([pid, signal])
      }
    })
    seeding.catch(() => {})
    await settle()
    expect(browser.methods().at(-1)).toBe('Browser.close')
    expect(killed).toEqual([])
    controller.abort()
    // Before any await, for quitting: Electron does not await before-quit.
    expect(killed).toEqual([[5151, 'SIGKILL']])
    await expect(seeding).rejects.toMatchObject({ code: 'BROWSER_SEEDING_STOPPED' })
    expect(killed).toEqual([[5151, 'SIGKILL']])
  })

  it('kills that browser without asking it to close when the run stopped during the check', async () => {
    const controller = new AbortController()
    const killed: Array<[number, string]> = []
    const { browser, seeding } = start(
      {
        ...LAUNCHED_AS_CHILD,
        // The kill ends the launcher only, so the browser still answers.
        exitOnKill: false,
        respond: (command) => {
          if (command.method === 'SystemInfo.getProcessInfo') controller.abort()
          return LAUNCHED_AS_CHILD.respond?.(command)
        }
      },
      {
        signal: controller.signal,
        deps: {
          timeouts: { closeMs: 20, killMs: 20 },
          killProcess: (pid, signal) => {
            killed.push([pid, signal])
            browser.exit(null, signal)
          }
        }
      }
    )
    await expect(seeding).rejects.toMatchObject({ code: 'BROWSER_SEEDING_STOPPED' })
    expect(killed).toEqual([[5151, 'SIGKILL']])
    expect(browser.methods()).not.toContain('Browser.close')
  })

  it('kills a refused browser that does not close', async () => {
    const { browser, seeding } = start(
      { commandLine: () => [], exitOnClose: false },
      { deps: { timeouts: { closeMs: 20 } } }
    )
    await expect(seeding).rejects.toMatchObject({ code: 'BROWSER_SWITCHES_UNCHECKED' })
    expect(browser.signals).toEqual(['SIGKILL'])
    expect(browser.exited).toBe(true)
  })

  it('checks nothing and sends nothing more on a platform with no command line reader', async () => {
    const { browser, seeding } = start(
      { commandLine: (args) => ['--password-store=basic', ...args] },
      { deps: { readCommandLine: null } }
    )
    expect(await seeding).toEqual({ accepted: 2, rejected: [] })
    expect(browser.methods()).not.toContain('SystemInfo.getProcessInfo')
  })

  it('closes the debugging pipe when the run fails, for a browser whose launcher takes the kill', async () => {
    const { browser, seeding } = start(
      {
        exitOnKill: false,
        respond: ({ method }) => (method === 'Storage.setCookies' ? 'silent' : undefined)
      },
      { deps: { timeouts: { setCookieMs: 20, killMs: 20 } } }
    )
    await expect(seeding).rejects.toMatchObject({ code: 'BROWSER_DID_NOT_EXIT' })
    expect(browser.toBrowser.destroyed).toBe(true)
    expect(browser.fromBrowser.destroyed).toBe(true)
  })

  it('says why the browser could not start when no file descriptor is left', async () => {
    const outOfDescriptors = Object.assign(new Error('spawn EMFILE'), { code: 'EMFILE' })
    const { browser, seeding } = start({ spawnError: outOfDescriptors })
    await expect(seeding).rejects.toMatchObject({
      code: 'BROWSER_SPAWN_FAILED',
      message: 'Google Chrome could not be started: spawn EMFILE'
    })
    expect(browser.commands).toEqual([])
  })

  it('fails the store when a cookie goes unanswered, and kills the browser', async () => {
    const { browser, seeding } = start(
      { respond: ({ method }) => (method === 'Storage.setCookies' ? 'silent' : undefined) },
      { deps: { timeouts: { setCookieMs: 20 } } }
    )
    const error = failure(await seeding.catch((err: unknown) => err))
    expect(error.code).toBe('BROWSER_SEEDING_FAILED')
    expect(error.message).toBe(
      'Birdbrain could not fill the Google Chrome profile: Storage.setCookies was not answered ' +
        'within 20 ms'
    )
    expect(browser.signals).toEqual(['SIGKILL'])
  })

  it('kills a browser that does not close, and says the profile may not hold the cookies', async () => {
    const { browser, seeding } = start(
      { exitOnClose: false },
      { deps: { timeouts: { closeMs: 20 } } }
    )
    await expect(seeding).rejects.toMatchObject({
      code: 'BROWSER_DID_NOT_CLOSE',
      message:
        'Google Chrome did not close within 0 seconds, so Birdbrain killed it, and its profile ' +
        'may not hold the cookies.'
    })
    expect(browser.signals).toEqual(['SIGKILL'])
    expect(browser.exited).toBe(true)
  })

  it('reports the stop, not a filled profile, when the run stops while the browser closes', async () => {
    const controller = new AbortController()
    const { browser, seeding } = start(
      {
        exitOnClose: false,
        respond: ({ method }) => {
          if (method !== 'Browser.close') return undefined
          controller.abort()
          return 'silent'
        }
      },
      { signal: controller.signal }
    )
    await expect(seeding).rejects.toMatchObject({ code: 'BROWSER_SEEDING_STOPPED' })
    expect(browser.methods().at(-1)).toBe('Browser.close')
    expect(browser.signals).toContain('SIGKILL')
  })

  it.each([
    ['a non-zero exit code', 1, null, 'exit code 1'],
    ['a signal', null, 'SIGSEGV', 'SIGSEGV']
  ] as const)(
    'fails the store when the browser ends with %s while it closes',
    async (_case, code, exitSignal, named) => {
      const { browser, seeding } = start({
        exitOnClose: false,
        respond: ({ method }) => {
          if (method !== 'Browser.close') return undefined
          setImmediate(() => browser.exit(code, exitSignal))
          return 'silent'
        }
      })
      await expect(seeding).rejects.toMatchObject({
        code: 'BROWSER_DID_NOT_CLOSE',
        message: `Google Chrome did not close cleanly (${named}), and its profile may not hold the cookies.`
      })
    }
  )

  it('reports a browser that outlives the kill', async () => {
    const { seeding } = start(
      { exitOnClose: false, exitOnKill: false },
      { deps: { timeouts: { closeMs: 20, killMs: 20 } } }
    )
    await expect(seeding).rejects.toMatchObject({
      code: 'BROWSER_DID_NOT_EXIT',
      message: 'Google Chrome did not exit after Birdbrain killed it.'
    })
  })

  it('reports a browser that could not be started', async () => {
    const { seeding } = start({ spawnError: new Error('spawn ENOENT') })
    await expect(seeding).rejects.toMatchObject({
      code: 'BROWSER_SPAWN_FAILED',
      message: 'Google Chrome could not be started: spawn ENOENT'
    })
  })

  it('puts no cookie value in any error it throws', async () => {
    const failures: FakeBrowserOptions[] = [
      { respond: ({ method }) => (method === 'Storage.setCookies' ? 'silent' : undefined) },
      { exitOnClose: false },
      { respond: () => 'silent' }
    ]
    for (const options of failures) {
      const { seeding } = start(options, {
        deps: { timeouts: { connectMs: 20, setCookieMs: 20, closeMs: 20, killMs: 20 } }
      })
      const error = failure(await seeding.catch((err: unknown) => err))
      expect(typeof error.message).toBe('string')
      for (const { value } of [SID, PREF]) expect(String(error.message)).not.toContain(value)
    }
  })
})
