import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { spawnSync } from 'child_process'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  symlinkSync,
  writeFileSync
} from 'fs'
import { hostname, tmpdir } from 'os'
import { basename, dirname, join } from 'path'
import type { EgressSetting, LaunchedBrowserStatus } from '@shared/types'
import { EgressUnavailableError } from '@main/services/egress'
import { createSessionService } from '@main/services/session'
import type { CdpResult } from '@main/services/launchedBrowser/commands'
import {
  prepareEgressChecks,
  type EgressCheckDeps
} from '@main/services/launchedBrowser/egressChecks'
import { launchBrowser, type LauncherDeps } from '@main/services/launchedBrowser/launcher'
import {
  personaProfileDir,
  removeSessionProfile,
  sweepLaunchedBrowserProfiles
} from '@main/services/launchedBrowser/profiles'
import type { SeedingRequest } from '@main/services/launchedBrowser/seeding'
import {
  createLaunchedBrowserService,
  type LaunchedBrowserService,
  type LaunchedBrowserServiceDeps
} from '@main/services/launchedBrowser/service'
import type { ImportedCookie } from '@main/services/persona/cookieFiles'
import {
  FAKE_VERSION,
  fakeBrowser,
  settle,
  targetInfo,
  type FakeBrowserOptions,
  type FakeReply,
  type SentCommand
} from '../../../helpers/fakeLaunchedBrowser'

const CHROME = {
  family: 'chrome' as const,
  label: 'Google Chrome',
  executablePath: '/opt/google/chrome/chrome'
}
// Another executable of the same family.
const CHROME_BETA = { ...CHROME, executablePath: '/opt/google/chrome-beta/chrome' }
const DIRECT: EgressSetting = { kind: 'direct' }
const PROXY: EgressSetting = { kind: 'proxy', proxyUrl: 'socks5://10.0.0.2:1080', label: 'Office' }
const EXTENSION_ID = 'abcdefghijklmnopabcdefghijklmnop'

let sessionData: string

beforeEach(() => {
  sessionData = mkdtempSync(join(tmpdir(), 'birdbrain-launched-service-'))
})

afterEach(() => {
  rmSync(sessionData, { recursive: true, force: true })
})

function codeOf(error: unknown): unknown {
  return (error as { code?: unknown }).code
}

// Answers the WebRTC check on the first tab with `count` candidates, then defers to `next`.
function webRtc(count: number, next?: FakeBrowserOptions['respond']) {
  return (command: SentCommand): FakeReply | undefined => {
    if (command.method === 'Page.createIsolatedWorld') return { result: { executionContextId: 7 } }
    if (command.method === 'Runtime.evaluate') {
      return { result: { result: { type: 'number', value: count } } }
    }
    return next?.(command)
  }
}

function reportsVersion(product: string): FakeBrowserOptions['respond'] {
  return ({ method }) =>
    method === 'Browser.getVersion'
      ? { result: { ...FAKE_VERSION, product } satisfies CdpResult<'Browser.getVersion'> }
      : undefined
}

function responseFrom(remoteIPAddress: string, remotePort: number) {
  return {
    requestId: 'r1',
    loaderId: 'l1',
    timestamp: 1,
    type: 'Document',
    response: { url: 'https://site.example/', status: 200, remoteIPAddress, remotePort }
  }
}

interface HarnessOptions {
  egress?: EgressSetting
  operatorName?: string
  browser?: FakeBrowserOptions
  launcher?: Omit<LauncherDeps, 'spawn'>
  // Called when a launch fails, just before the service learns of it.
  onLaunchFailed?: () => void
  egressChecks?: EgressCheckDeps
  saveVersion?: (executablePath: string, version: string) => void
  now?: () => number
  readPersona?: LaunchedBrowserServiceDeps['readPersona']
  profileHeld?: LaunchedBrowserServiceDeps['profileHeld']
  removeProfile?: LaunchedBrowserServiceDeps['removeProfile']
  profileRemoval?: LaunchedBrowserServiceDeps['profileRemoval']
  seed?: LaunchedBrowserServiceDeps['seed']
  platform?: NodeJS.Platform
}

function harness(options: HarnessOptions = {}) {
  const { egress = DIRECT, operatorName = 'Matt', launcher, egressChecks } = options
  const settings = { operatorName, egress }
  const statuses: LaunchedBrowserStatus[] = []
  const log = { info: vi.fn(), warn: vi.fn(), error: vi.fn() }
  const saveVersion = vi.fn(options.saveVersion ?? (() => {}))
  const egressListeners = new Set<() => void>()
  const fakes: ReturnType<typeof fakeBrowser>[] = []
  const ref: { service?: LaunchedBrowserService } = {}
  // Wired as main wires them.
  const session = createSessionService({
    emitSessionChange: () => ref.service?.sessionChanged(),
    onSessionEnded: () => ref.service?.sessionEnded(),
    now: options.now
  })
  const browserOptions = options.browser ?? (egress.kind === 'direct' ? {} : { respond: webRtc(0) })
  const service = createLaunchedBrowserService({
    session,
    sessionDataPath: sessionData,
    readSettings: () => settings,
    saveVersion,
    launch: (request) => {
      const fake = fakeBrowser(browserOptions)
      fakes.push(fake)
      const launching = launchBrowser(request, {
        spawn: fake.spawn,
        readCommandLine: fake.readCommandLine,
        ...launcher
      })
      launching.catch(() => options.onLaunchFailed?.())
      return launching
    },
    prepareEgress: (setting, label) =>
      prepareEgressChecks(setting, label, { connect: async () => {}, ...egressChecks }),
    subscribeEgressChange: (listener) => {
      egressListeners.add(listener)
      return () => egressListeners.delete(listener)
    },
    emitStatus: (status) => statuses.push(status),
    readPersona: options.readPersona,
    profileHeld: options.profileHeld,
    removeProfile: options.removeProfile,
    profileRemoval: { pauseMs: 1, ...options.profileRemoval },
    seed: options.seed,
    platform: options.platform,
    log
  })
  ref.service = service
  const changeEgress = (next: EgressSetting): void => {
    settings.egress = next
    for (const listener of egressListeners) listener()
  }
  const browser = () => {
    const fake = fakes.at(-1)
    if (!fake) throw new Error('no browser was spawned')
    return fake.browser
  }
  return { service, session, settings, statuses, log, saveVersion, fakes, browser, changeEgress }
}

async function until(check: () => boolean, turns = 200): Promise<void> {
  for (let turn = 0; turn < turns; turn++) {
    if (check()) return
    await settle(1)
  }
  throw new Error('the condition was not met')
}

function sessionFolders(): string[] {
  const root = join(sessionData, 'launched-browsers')
  return existsSync(root) ? readdirSync(root) : []
}

type Harness = ReturnType<typeof harness>

// The profile the launch at `index` was spawned on.
function profileOf(h: Harness, index: number): string {
  const flag = '--user-data-dir='
  const arg = h.fakes[index]?.calls[0]?.args.find((value) => value.startsWith(flag))
  if (!arg) throw new Error(`launch ${index} spawned nothing on a profile`)
  return arg.slice(flag.length)
}

function folderOf(h: Harness, index: number): string {
  return basename(dirname(profileOf(h, index)))
}

// The Operator closes the open browser; its Capture Session runs on.
async function closeByHand(h: Harness): Promise<void> {
  h.browser().exit(0)
  await until(() => h.service.status().state === 'closed')
}

function removeFailures(h: Harness): unknown[][] {
  return h.log.warn.mock.calls.filter(
    ([, code]) => code === 'launchedBrowser.profile_remove_failed'
  )
}

describe('launching a browser', () => {
  it('starts a Capture Session on the Active Case once the browser has answered', async () => {
    const seen: boolean[] = []
    const h = harness({
      browser: {
        respond: ({ method }) => {
          if (method === 'Browser.getVersion') seen.push(h.session.snapshot().sessionActive)
          return undefined
        }
      }
    })
    h.session.activateCase('case-1')
    const status = await h.service.launch(CHROME)

    expect(seen).toEqual([false])
    expect(h.session.snapshot()).toMatchObject({ activeCaseId: 'case-1', sessionActive: true })
    const open: LaunchedBrowserStatus = {
      state: 'open',
      browser: {
        family: 'chrome',
        label: 'Google Chrome',
        caseId: 'case-1',
        connection: 'pipe',
        version: '149.0.7827.55',
        extensionWarnings: [],
        sessionStartedAt: h.session.snapshot().startedAt,
        tabs: []
      }
    }
    expect(open.browser.sessionStartedAt).toEqual(expect.any(Number))
    expect(status).toEqual(open)
    expect(h.service.status()).toEqual(open)
    expect(h.statuses.map(({ state }) => state)).toEqual(['starting', 'open'])
    const [{ args }] = h.fakes[0].calls
    expect(args).toContain('--remote-debugging-pipe')
    expect(args.find((arg) => arg.startsWith('--user-data-dir='))).toMatch(
      new RegExp(`^--user-data-dir=${sessionData}/launched-browsers/session-[0-9a-f-]{36}/chrome$`)
    )
    await h.service.endCaptureSession()
  })

  it('joins a running Capture Session without starting it again', async () => {
    const h = harness()
    h.session.activateCase('case-1')
    h.session.start()
    h.session.countCapture()
    await h.service.launch(CHROME)
    expect(h.session.snapshot()).toMatchObject({ sessionActive: true, captureCount: 1 })
    await h.service.endCaptureSession()
  })

  it('records the version the browser reported, by executable', async () => {
    const h = harness()
    h.session.activateCase('case-1')
    await h.service.launch(CHROME)
    expect(h.saveVersion).toHaveBeenCalledWith('/opt/google/chrome/chrome', '149.0.7827.55')
    await h.service.endCaptureSession()
  })

  it('still opens when the version cannot be saved, and logs it', async () => {
    const h = harness({
      saveVersion: () => {
        throw new Error('EACCES')
      }
    })
    h.session.activateCase('case-1')
    await expect(h.service.launch(CHROME)).resolves.toMatchObject({ state: 'open' })
    expect(h.log.warn).toHaveBeenCalledWith(
      'launchedBrowser',
      'launchedBrowser.version_save_failed',
      undefined,
      expect.any(Error)
    )
    await h.service.endCaptureSession()
  })

  it('pins the Active Case while the browser runs', async () => {
    const h = harness()
    h.session.activateCase('case-1')
    await h.service.launch(CHROME)
    h.session.activateCase('case-2')
    expect(h.session.snapshot().activeCaseId).toBe('case-1')
    await h.service.endCaptureSession()
    h.session.activateCase('case-2')
    expect(h.session.snapshot().activeCaseId).toBe('case-2')
  })
})

// The Persona at launch (#1833, design D21): read once, held for the browser's life.
describe('launching under a Persona', () => {
  const HARBOR = { id: 'p-harbor', label: 'Harbor Desk' }
  const readPersona = (id: string) => (id === HARBOR.id ? { ...HARBOR } : undefined)

  it('runs on the Persona profile, shows the Persona, and keeps the profile once closed', async () => {
    const h = harness({ readPersona, profileHeld: () => false })
    h.session.activateCase('case-1')
    const launching = h.service.launch(CHROME, { connection: 'pipe', personaId: HARBOR.id })
    // The slot holds the Persona from the launch's start.
    expect(h.service.launchedPersona()).toEqual(HARBOR)
    expect(h.statuses[0]).toMatchObject({ state: 'starting', browser: { persona: HARBOR } })
    const status = await launching
    expect(status).toMatchObject({ state: 'open', browser: { persona: HARBOR } })
    const profileDir = personaProfileDir(sessionData, HARBOR.id, 'chrome')
    expect(h.fakes[0].calls[0].args).toContain(`--user-data-dir=${profileDir}`)
    await h.service.endCaptureSession()
    expect(h.service.launchedPersona()).toBeUndefined()
    expect(existsSync(profileDir)).toBe(true)
    expect(sessionFolders()).toEqual([`persona-${HARBOR.id}`])
  })

  it('keeps the label the launch read, whatever the Persona is renamed to', async () => {
    let label = HARBOR.label
    const h = harness({ readPersona: (id) => ({ id, label }), profileHeld: () => false })
    h.session.activateCase('case-1')
    await h.service.launch(CHROME, { connection: 'pipe', personaId: HARBOR.id })
    label = 'Renamed'
    expect(h.service.launchedPersona()).toEqual(HARBOR)
    const status = h.service.status()
    expect(status.state === 'open' && status.browser.persona).toEqual(HARBOR)
    await h.service.endCaptureSession()
  })

  it('releases the Persona when the browser closes and its Capture Session runs on', async () => {
    const h = harness({ readPersona, profileHeld: () => false })
    h.session.activateCase('case-1')
    await h.service.launch(CHROME, { connection: 'pipe', personaId: HARBOR.id })
    h.browser().exit(0)
    await until(() => h.service.status().state === 'closed')
    expect(h.service.launchedPersona()).toBeUndefined()
    expect(h.session.snapshot().sessionActive).toBe(true)
  })

  it('carries no Persona on a launch without one', async () => {
    const h = harness({ readPersona })
    h.session.activateCase('case-1')
    const status = await h.service.launch(CHROME)
    expect(status.state === 'open' && status.browser).not.toHaveProperty('persona')
    expect(h.service.launchedPersona()).toBeUndefined()
    await h.service.endCaptureSession()
  })

  it('refuses a Persona deleted before the launch, and starts nothing', async () => {
    const h = harness({ readPersona, profileHeld: () => false })
    h.session.activateCase('case-1')
    const error = await h.service
      .launch(CHROME, { connection: 'pipe', personaId: 'p-deleted' })
      .catch((err: unknown) => err)
    expect(codeOf(error)).toBe('PERSONA_NOT_FOUND')
    expect((error as Error).message).toBe(
      'That Persona was deleted. Choose another Persona, or none.'
    )
    expect(h.fakes).toEqual([])
    expect(h.statuses).toEqual([])
    expect(h.service.launchedPersona()).toBeUndefined()
    expect(h.session.snapshot().sessionActive).toBe(false)
  })

  it('refuses a Persona its deletion holds until the last hold is released, and starts nothing', async () => {
    const h = harness({ readPersona, profileHeld: () => false })
    h.session.activateCase('case-1')
    const releaseFirst = h.service.holdForDeletion(HARBOR.id)
    const releaseSecond = h.service.holdForDeletion(HARBOR.id)
    const refused = async () => {
      const error = await h.service
        .launch(CHROME, { connection: 'pipe', personaId: HARBOR.id })
        .catch((err: unknown) => err)
      expect(codeOf(error)).toBe('PERSONA_NOT_FOUND')
      expect((error as Error).message).toBe(
        'That Persona is being deleted. Choose another Persona, or none.'
      )
      expect(h.fakes).toEqual([])
      expect(h.statuses).toEqual([])
      expect(h.service.launchedPersona()).toBeUndefined()
    }
    await refused()
    releaseFirst()
    await refused()
    releaseSecond()
    await expect(
      h.service.launch(CHROME, { connection: 'pipe', personaId: HARBOR.id })
    ).resolves.toMatchObject({
      state: 'open',
      browser: { persona: HARBOR }
    })
    await h.service.endCaptureSession()
  })

  it("holds only the Persona being deleted: another Persona's launch goes ahead", async () => {
    const h = harness({ readPersona: (id) => ({ id, label: 'Other' }), profileHeld: () => false })
    h.session.activateCase('case-1')
    h.service.holdForDeletion('p-deleting')
    await expect(
      h.service.launch(CHROME, { connection: 'pipe', personaId: 'p-other' })
    ).resolves.toMatchObject({
      state: 'open',
      browser: { persona: { id: 'p-other', label: 'Other' } }
    })
    await h.service.endCaptureSession()
  })

  it('refuses a Persona profile a browser left from an earlier run holds, and starts nothing', async () => {
    const asked: string[] = []
    const h = harness({
      readPersona,
      profileHeld: (dir) => {
        asked.push(dir)
        return true
      }
    })
    h.session.activateCase('case-1')
    const error = await h.service
      .launch(CHROME, { connection: 'pipe', personaId: HARBOR.id })
      .catch((err: unknown) => err)
    expect(codeOf(error)).toBe('PERSONA_PROFILE_IN_USE')
    expect((error as Error).message).toBe(
      "Harbor Desk's browser profile looks to be in use by a Google Chrome from an earlier " +
        'launch. Close it if it is open, then launch again.'
    )
    expect(asked).toEqual([personaProfileDir(sessionData, HARBOR.id, 'chrome')])
    expect(h.fakes).toEqual([])
    expect(h.statuses).toEqual([])
  })

  // The default lock read (`profileInUse`), on the `SingletonLock` link Chromium leaves in the
  // profile: `<host>-<pid>`, still there after the browser is killed.
  function lockedBy(pid: number): string {
    const profileDir = personaProfileDir(sessionData, HARBOR.id, 'chrome')
    mkdirSync(profileDir, { recursive: true })
    symlinkSync(`${hostname()}-${pid}`, join(profileDir, 'SingletonLock'))
    return profileDir
  }

  it('reads the real lock: a profile with no browser in it is free', async () => {
    const { pid: exited } = spawnSync(process.execPath, ['-e', ''])
    const profileDir = lockedBy(exited)
    const h = harness({ readPersona })
    h.session.activateCase('case-1')
    await expect(
      h.service.launch(CHROME, { connection: 'pipe', personaId: HARBOR.id })
    ).resolves.toMatchObject({
      state: 'open',
      browser: { persona: HARBOR }
    })
    expect(h.fakes[0].calls[0].args).toContain(`--user-data-dir=${profileDir}`)
    await h.service.endCaptureSession()
  })

  it('reads the real lock: a profile a running process holds refuses the launch', async () => {
    lockedBy(process.pid)
    const h = harness({ readPersona })
    h.session.activateCase('case-1')
    const error = await h.service
      .launch(CHROME, { connection: 'pipe', personaId: HARBOR.id })
      .catch((err: unknown) => err)
    expect(codeOf(error)).toBe('PERSONA_PROFILE_IN_USE')
    expect(h.fakes).toEqual([])
    expect(h.statuses).toEqual([])
  })
})

describe('refusing a launch before the browser starts', () => {
  it.each([[''], ['   ']])('refuses with no operator name (%j)', async (operatorName) => {
    const h = harness({ operatorName })
    h.session.activateCase('case-1')
    const error = await h.service.launch(CHROME).catch((err: unknown) => err)
    expect(codeOf(error)).toBe('NO_OPERATOR_NAME')
    expect((error as Error).message).toBe('No Operator name. Set one in Settings → Operator.')
    expect(h.fakes).toEqual([])
    expect(h.session.snapshot().sessionActive).toBe(false)
    expect(h.statuses).toEqual([])
  })

  it('refuses with no Active Case', async () => {
    const h = harness()
    const error = await h.service.launch(CHROME).catch((err: unknown) => err)
    expect(codeOf(error)).toBe('NO_ACTIVE_CASE')
    expect((error as Error).message).toBe(
      'No active case selected. Open a Case before launching a browser.'
    )
    expect(h.fakes).toEqual([])
    expect(h.session.snapshot().sessionActive).toBe(false)
  })

  it('refuses a second browser while one runs, and the first keeps running', async () => {
    const h = harness()
    h.session.activateCase('case-1')
    await h.service.launch(CHROME)
    const error = await h.service.launch(CHROME).catch((err: unknown) => err)
    expect(codeOf(error)).toBe('BROWSER_ALREADY_RUNNING')
    expect((error as Error).message).toBe(
      'Birdbrain runs one launched browser at a time, and Google Chrome is already open.'
    )
    expect(h.fakes).toHaveLength(1)
    expect(h.browser().exited).toBe(false)
    expect(h.service.status().state).toBe('open')
    await h.service.endCaptureSession()
  })

  it('refuses a second browser while the first is starting', async () => {
    const h = harness()
    h.session.activateCase('case-1')
    const first = h.service.launch(CHROME)
    const error = await h.service.launch(CHROME).catch((err: unknown) => err)
    expect((error as Error).message).toBe(
      'Birdbrain runs one launched browser at a time, and Google Chrome is still starting.'
    )
    await first
    expect(h.fakes).toHaveLength(1)
    await h.service.endCaptureSession()
  })

  it('refuses when the proxy accepts no connection, naming it, and spawns nothing', async () => {
    const h = harness({
      egress: PROXY,
      egressChecks: { connect: async () => Promise.reject(new Error('connect ECONNREFUSED')) }
    })
    h.session.activateCase('case-1')
    const error = await h.service.launch(CHROME).catch((err: unknown) => err)
    expect(codeOf(error)).toBe('EGRESS_PROXY_UNREACHABLE')
    expect((error as Error).message).toContain('socks5://10.0.0.2:1080')
    expect(h.fakes).toEqual([])
    expect(h.session.snapshot().sessionActive).toBe(false)
    expect(h.service.status()).toEqual({ state: 'none' })
    expect(h.log.warn).toHaveBeenCalledWith(
      'launchedBrowser',
      'launchedBrowser.launch_failed',
      undefined,
      error
    )
    h.session.activateCase('case-2')
    expect(h.session.snapshot().activeCaseId).toBe('case-2')
  })

  it('refuses when the Egress could not be read, and spawns nothing', async () => {
    const h = harness({ egress: { kind: 'unavailable' } })
    h.session.activateCase('case-1')
    await expect(h.service.launch(CHROME)).rejects.toBeInstanceOf(EgressUnavailableError)
    expect(h.fakes).toEqual([])
  })
})

describe('a launch that fails', () => {
  it.each([
    ['an unrecognized product', 'Firefox/150.0.1.2', 'BROWSER_UNRECOGNIZED'],
    ['a version below the floor', 'Chrome/148.0.7778.97', 'BROWSER_BELOW_FLOOR']
  ])('kills a browser reporting %s and starts no Capture Session', async (_, product, code) => {
    const h = harness({ browser: { respond: reportsVersion(product) } })
    h.session.activateCase('case-1')
    const error = await h.service.launch(CHROME).catch((err: unknown) => err)
    expect(codeOf(error)).toBe(code)
    expect((error as Error).message).toContain(`Google Chrome reported ${product}`)
    expect(h.browser().signals).toContain('SIGKILL')
    expect(h.session.snapshot().sessionActive).toBe(false)
    expect(h.statuses.map(({ state }) => state)).toEqual(['starting', 'none'])
    expect(sessionFolders()).toEqual([])
    expect(h.saveVersion).not.toHaveBeenCalled()
  })

  it('kills a browser whose first tab gathers a WebRTC candidate', async () => {
    const h = harness({ egress: PROXY, browser: { respond: webRtc(1) } })
    h.session.activateCase('case-1')
    const error = await h.service.launch(CHROME).catch((err: unknown) => err)
    expect(codeOf(error)).toBe('EGRESS_WEBRTC_CANDIDATE')
    expect(h.browser().signals).toContain('SIGKILL')
    expect(h.session.snapshot().sessionActive).toBe(false)
  })

  it('closes the browser it started when the Active Case is deleted during the launch', async () => {
    const h = harness({
      browser: {
        respond: ({ method }) => {
          if (method === 'Browser.getVersion') h.session.deactivateCase()
          return undefined
        }
      }
    })
    h.session.activateCase('case-1')
    const error = await h.service.launch(CHROME).catch((err: unknown) => err)
    expect(codeOf(error)).toBe('ACTIVE_CASE_DELETED')
    expect((error as Error).message).toBe(
      'The Active Case was deleted while Google Chrome was starting, so Birdbrain closed the ' +
        'browser.'
    )
    expect(h.browser().exited).toBe(true)
    expect(h.session.snapshot()).toMatchObject({ activeCaseId: null, sessionActive: false })
    expect(h.service.status()).toEqual({ state: 'none' })
    expect(sessionFolders()).toEqual([])
  })

  it('stops a launch whose Capture Session ends while it starts', async () => {
    const h = harness({
      browser: {
        respond: ({ method }) => {
          if (method === 'Browser.getVersion') h.session.stop()
          return undefined
        }
      }
    })
    h.session.activateCase('case-1')
    h.session.start()
    const error = await h.service.launch(CHROME).catch((err: unknown) => err)
    expect(codeOf(error)).toBe('BROWSER_LAUNCH_CANCELLED')
    expect((error as Error).message).toBe(
      'The Capture Session ended while Google Chrome was starting, so Birdbrain stopped the launch.'
    )
    expect(h.browser().signals).toContain('SIGKILL')
    expect(h.session.snapshot().sessionActive).toBe(false)
    expect(h.log.warn).not.toHaveBeenCalled()
  })

  // The launcher stops watching its signal before it resumes the held tabs.
  it('closes a browser whose Capture Session ended as its held tabs resumed', async () => {
    const popup = targetInfo('popup', 'page', '')
    const h = harness({
      browser: {
        respond: ({ method, sessionId }) => {
          if (method === 'Target.setAutoAttach' && !sessionId) h.browser().attach(popup)
          if (method === 'Runtime.runIfWaitingForDebugger') h.session.stop()
          return undefined
        }
      }
    })
    h.session.activateCase('case-1')
    h.session.start()
    const error = await h.service.launch(CHROME).catch((err: unknown) => err)
    expect((error as Error).message).toBe(
      'The Capture Session ended while Google Chrome was starting, so Birdbrain stopped the launch.'
    )
    expect(h.browser().methods()).toContain('Browser.close')
    expect(h.browser().exited).toBe(true)
    expect(h.session.snapshot().sessionActive).toBe(false)
    expect(h.service.status()).toEqual({ state: 'none' })
    expect(sessionFolders()).toEqual([])
  })
})

// The start dialog's checklist (`1e`) reads these steps.
describe('the steps of a launch', () => {
  function steps(statuses: LaunchedBrowserStatus[]): string[] {
    return statuses.map((status) =>
      status.state === 'starting' ? `starting:${status.step}` : status.state
    )
  }

  it('reaches the proxy, starts the browser, then checks its first tab', async () => {
    const h = harness({ egress: PROXY })
    h.session.activateCase('case-1')
    await h.service.launch(CHROME)
    expect(steps(h.statuses)).toEqual([
      'starting:proxy',
      'starting:browser',
      'starting:first-tab',
      'open'
    ])
    await h.service.endCaptureSession()
  })

  it('has only the browser to start while the Egress is Direct', async () => {
    const h = harness()
    h.session.activateCase('case-1')
    await h.service.launch(CHROME)
    expect(steps(h.statuses)).toEqual(['starting:browser', 'open'])
    await h.service.endCaptureSession()
  })

  it('keeps the step when an extension warning changes the status', async () => {
    const h = harness({
      egress: PROXY,
      browser: {
        respond: webRtc(0, ({ method, sessionId }) => {
          if (method === 'Target.setAutoAttach' && !sessionId) {
            h.browser().event('Target.targetCreated', {
              targetInfo: targetInfo(
                'extension',
                'service_worker',
                `chrome-extension://${EXTENSION_ID}/background.js`
              )
            })
          }
          return undefined
        })
      }
    })
    h.session.activateCase('case-1')
    await h.service.launch(CHROME)
    const warned = h.statuses.find(
      (status) => status.state === 'starting' && status.browser.extensionWarnings.length > 0
    )
    expect(warned).toMatchObject({ state: 'starting', step: 'browser' })
    await h.service.endCaptureSession()
  })
})

describe('cancelling a launch', () => {
  it('kills a browser that is starting and starts no Capture Session', async () => {
    const h = harness({
      browser: {
        respond: ({ method }) => {
          if (method === 'Browser.getVersion') h.service.cancelLaunch()
          return undefined
        }
      }
    })
    h.session.activateCase('case-1')
    const error = await h.service.launch(CHROME).catch((err: unknown) => err)
    expect(codeOf(error)).toBe('BROWSER_LAUNCH_CANCELLED')
    expect((error as Error).message).toBe('The launch was cancelled.')
    expect(h.browser().signals).toContain('SIGKILL')
    expect(h.session.snapshot().sessionActive).toBe(false)
    expect(h.service.status()).toEqual({ state: 'none' })
    expect(sessionFolders()).toEqual([])
    expect(h.log.warn).not.toHaveBeenCalled()
  })

  it('spawns nothing when the cancel comes during the proxy check', async () => {
    const h = harness({
      egress: PROXY,
      egressChecks: {
        connect: async () => {
          h.service.cancelLaunch()
        }
      }
    })
    h.session.activateCase('case-1')
    const error = await h.service.launch(CHROME).catch((err: unknown) => err)
    expect(codeOf(error)).toBe('BROWSER_LAUNCH_CANCELLED')
    expect(h.fakes.flatMap(({ calls }) => calls)).toEqual([])
    expect(h.service.status()).toEqual({ state: 'none' })
  })

  // Unlike endCaptureSession, which a join would end with it.
  it('leaves a running Capture Session running', async () => {
    const h = harness({
      browser: {
        respond: ({ method }) => {
          if (method === 'Browser.getVersion') h.service.cancelLaunch()
          return undefined
        }
      }
    })
    h.session.activateCase('case-1')
    h.session.start()
    const error = await h.service.launch(CHROME).catch((err: unknown) => err)
    expect(codeOf(error)).toBe('BROWSER_LAUNCH_CANCELLED')
    expect(h.session.snapshot()).toMatchObject({ activeCaseId: 'case-1', sessionActive: true })
    h.session.activateCase('case-2')
    expect(h.session.snapshot().activeCaseId).toBe('case-2')
  })

  it('closes a browser whose cancel came as its held tabs resumed', async () => {
    const popup = targetInfo('popup', 'page', '')
    const h = harness({
      browser: {
        respond: ({ method, sessionId }) => {
          if (method === 'Target.setAutoAttach' && !sessionId) h.browser().attach(popup)
          if (method === 'Runtime.runIfWaitingForDebugger') h.service.cancelLaunch()
          return undefined
        }
      }
    })
    h.session.activateCase('case-1')
    const error = await h.service.launch(CHROME).catch((err: unknown) => err)
    expect((error as Error).message).toBe('The launch was cancelled.')
    expect(h.browser().methods()).toContain('Browser.close')
    expect(h.browser().exited).toBe(true)
    expect(h.session.snapshot().sessionActive).toBe(false)
    expect(sessionFolders()).toEqual([])
  })

  it('leaves an open browser open', async () => {
    const h = harness()
    h.session.activateCase('case-1')
    await h.service.launch(CHROME)
    h.service.cancelLaunch()
    expect(h.service.status().state).toBe('open')
    expect(h.browser().exited).toBe(false)
    await h.service.endCaptureSession()
  })
})

describe('the Capture Session and the browser', () => {
  it.each([
    ['stopping the Capture Session', 'stop'],
    ['deleting its Active Case', 'deactivateCase']
  ] as const)('%s closes the browser and removes its profile', async (_, how) => {
    const h = harness()
    h.session.activateCase('case-1')
    await h.service.launch(CHROME)
    expect(sessionFolders()).toHaveLength(1)
    h.session[how]()
    await until(() => h.service.status().state === 'none')
    expect(h.browser().methods()).toContain('Browser.close')
    expect(h.browser().exited).toBe(true)
    expect(sessionFolders()).toEqual([])
    expect(h.service.status()).toEqual({ state: 'none' })
    expect(h.statuses.map(({ state }) => state)).toEqual(['starting', 'open', 'closing', 'none'])
  })

  it('resolves endCaptureSession once the browser has exited and its profile is gone', async () => {
    const h = harness()
    h.session.activateCase('case-1')
    await h.service.launch(CHROME)
    await h.service.endCaptureSession()
    expect(h.browser().exited).toBe(true)
    expect(sessionFolders()).toEqual([])
    expect(h.session.snapshot().sessionActive).toBe(false)
    expect(h.service.status()).toEqual({ state: 'none' })
  })

  it('keeps the Capture Session running when the browser closes on its own', async () => {
    const h = harness()
    h.session.activateCase('case-1')
    await h.service.launch(CHROME)
    h.browser().exit(0)
    await until(() => h.service.status().state === 'closed')
    expect(h.session.snapshot().sessionActive).toBe(true)
    expect(h.service.status()).toMatchObject({
      state: 'closed',
      browser: { label: 'Google Chrome', caseId: 'case-1' }
    })
    expect(sessionFolders()).toEqual([folderOf(h, 0)])
    h.session.activateCase('case-2')
    expect(h.session.snapshot().activeCaseId).toBe('case-2')
    h.session.stop()
    expect(sessionFolders()).toEqual([])
    expect(h.service.status()).toEqual({ state: 'none' })
  })

  it('launches again into the Capture Session a closed browser left running', async () => {
    const h = harness()
    h.session.activateCase('case-1')
    await h.service.launch(CHROME)
    h.session.countCapture()
    await closeByHand(h)
    // Stands for what the browser wrote, such as a sign-in.
    const marker = join(profileOf(h, 0), 'Cookies')
    writeFileSync(marker, 'signed in')
    await expect(h.service.launch(CHROME)).resolves.toMatchObject({ state: 'open' })
    expect(h.fakes).toHaveLength(2)
    expect(h.session.snapshot()).toMatchObject({ sessionActive: true, captureCount: 1 })
    expect(profileOf(h, 1)).toBe(profileOf(h, 0))
    expect(existsSync(marker)).toBe(true)
    await h.service.endCaptureSession()
    expect(sessionFolders()).toEqual([])
  })
})

// The ruling of 2026-12-27 on #2349: a throwaway profile lasts until its Capture Session ends.
describe('the throwaway profiles of a Capture Session', () => {
  const HARBOR = { id: 'p-harbor', label: 'Harbor Desk' }

  it('gives each browser its own profile, even two of one family, and removes them all', async () => {
    const h = harness()
    h.session.activateCase('case-1')
    await h.service.launch(CHROME)
    await closeByHand(h)
    await h.service.launch(CHROME_BETA)
    await closeByHand(h)
    await h.service.launch(CHROME)
    expect(profileOf(h, 1)).not.toBe(profileOf(h, 0))
    expect(profileOf(h, 2)).toBe(profileOf(h, 0))
    expect(sessionFolders().sort()).toEqual([folderOf(h, 0), folderOf(h, 1)].sort())
    await h.service.endCaptureSession()
    expect(sessionFolders()).toEqual([])
  })

  it.each([
    ['stopping the Capture Session', 'stop'],
    ['deleting its Active Case', 'deactivateCase']
  ] as const)('%s removes the profile of a browser already closed', async (_, how) => {
    const h = harness()
    h.session.activateCase('case-1')
    await h.service.launch(CHROME)
    await closeByHand(h)
    expect(sessionFolders()).toEqual([folderOf(h, 0)])
    h.session[how]()
    expect(sessionFolders()).toEqual([])
  })

  it("never gives a Capture Session an earlier one's profile", async () => {
    const h = harness()
    h.session.activateCase('case-1')
    await h.service.launch(CHROME)
    await closeByHand(h)
    h.session.stop()
    await h.service.launch(CHROME)
    expect(profileOf(h, 1)).not.toBe(profileOf(h, 0))
    expect(sessionFolders()).toEqual([folderOf(h, 1)])
    await h.service.endCaptureSession()
    expect(sessionFolders()).toEqual([])
  })

  it('keeps the profile when a relaunch on it fails, until the Capture Session ends', async () => {
    const belowFloor = reportsVersion('Chrome/148.0.7778.97')
    const h = harness({
      browser: {
        respond: (command) => (h.fakes.length === 2 ? belowFloor?.(command) : undefined)
      }
    })
    h.session.activateCase('case-1')
    await h.service.launch(CHROME)
    await closeByHand(h)
    const error = await h.service.launch(CHROME).catch((err: unknown) => err)
    expect(codeOf(error)).toBe('BROWSER_BELOW_FLOOR')
    expect(h.session.snapshot().sessionActive).toBe(true)
    expect(profileOf(h, 1)).toBe(profileOf(h, 0))
    expect(sessionFolders()).toEqual([folderOf(h, 0)])
    h.session.stop()
    expect(sessionFolders()).toEqual([])
  })

  it('removes the profile when the Capture Session ends while a relaunch on it fails', async () => {
    const belowFloor = reportsVersion('Chrome/148.0.7778.97')
    const h = harness({
      browser: {
        respond: (command) => (h.fakes.length === 2 ? belowFloor?.(command) : undefined)
      },
      // The first turn after the service has learned of the failure.
      onLaunchFailed: () => queueMicrotask(() => h.session.stop())
    })
    h.session.activateCase('case-1')
    await h.service.launch(CHROME)
    await closeByHand(h)
    const error = await h.service.launch(CHROME).catch((err: unknown) => err)
    expect(codeOf(error)).toBe('BROWSER_BELOW_FLOOR')
    expect(profileOf(h, 1)).toBe(profileOf(h, 0))
    expect(sessionFolders()).toEqual([])
  })

  it('removes at once the profile a failed first launch made in a running Capture Session', async () => {
    const h = harness({ browser: { respond: reportsVersion('Chrome/148.0.7778.97') } })
    h.session.activateCase('case-1')
    h.session.start()
    const error = await h.service.launch(CHROME).catch((err: unknown) => err)
    expect(codeOf(error)).toBe('BROWSER_BELOW_FLOOR')
    expect(h.session.snapshot().sessionActive).toBe(true)
    expect(sessionFolders()).toEqual([])
  })

  it('removes the profile when the Capture Session ends during a relaunch on it', async () => {
    const h = harness({
      browser: {
        respond: ({ method }) => {
          if (h.fakes.length === 2 && method === 'Browser.getVersion') h.session.stop()
          return undefined
        }
      }
    })
    h.session.activateCase('case-1')
    await h.service.launch(CHROME)
    await closeByHand(h)
    const error = await h.service.launch(CHROME).catch((err: unknown) => err)
    expect(codeOf(error)).toBe('BROWSER_LAUNCH_CANCELLED')
    expect(profileOf(h, 1)).toBe(profileOf(h, 0))
    expect(sessionFolders()).toEqual([])
  })

  // The `SingletonLock` link Chromium holds a profile with, read by the default `profileInUse`.
  it('passes over a profile a running browser holds, and leaves it for the sweep', async () => {
    const h = harness({ profileRemoval: { tries: 3 } })
    h.session.activateCase('case-1')
    await h.service.launch(CHROME)
    await closeByHand(h)
    symlinkSync(`${hostname()}-${process.pid}`, join(profileOf(h, 0), 'SingletonLock'))
    await expect(h.service.launch(CHROME)).resolves.toMatchObject({ state: 'open' })
    expect(profileOf(h, 1)).not.toBe(profileOf(h, 0))
    await h.service.endCaptureSession()
    await vi.waitFor(() => expect(removeFailures(h)).toHaveLength(1))
    expect(sessionFolders()).toEqual([folderOf(h, 0)])
    expect(removeFailures(h)).toEqual([
      [
        'launchedBrowser',
        'launchedBrowser.profile_remove_failed',
        undefined,
        expect.objectContaining({ message: 'A browser still holds the throwaway profile.' })
      ]
    ])
  })

  it('keeps the profile past a launch under a Persona, whose own profile stays', async () => {
    const h = harness({ readPersona: () => ({ ...HARBOR }) })
    h.session.activateCase('case-1')
    await h.service.launch(CHROME)
    await closeByHand(h)
    await h.service.launch(CHROME, { connection: 'pipe', personaId: HARBOR.id })
    expect(profileOf(h, 1)).toBe(personaProfileDir(sessionData, HARBOR.id, 'chrome'))
    await closeByHand(h)
    await h.service.launch(CHROME)
    expect(profileOf(h, 2)).toBe(profileOf(h, 0))
    await h.service.endCaptureSession()
    expect(sessionFolders()).toEqual([`persona-${HARBOR.id}`])
    expect(removeFailures(h)).toEqual([])
  })

  it('makes no throwaway profile under a Persona, and one for a later launch without', async () => {
    const h = harness({ readPersona: () => ({ ...HARBOR }) })
    h.session.activateCase('case-1')
    await h.service.launch(CHROME, { connection: 'pipe', personaId: HARBOR.id })
    expect(sessionFolders()).toEqual([`persona-${HARBOR.id}`])
    await closeByHand(h)
    await expect(h.service.launch(CHROME)).resolves.toMatchObject({ state: 'open' })
    expect(folderOf(h, 1)).toMatch(/^session-/)
    await h.service.endCaptureSession()
    expect(sessionFolders()).toEqual([`persona-${HARBOR.id}`])
  })

  it.each(['Browser.getVersion', 'Runtime.runIfWaitingForDebugger'])(
    'keeps the profile when the Operator cancels a relaunch on it at %s',
    async (cancelAt) => {
      const h = harness({
        browser: {
          respond: ({ method, sessionId }) => {
            if (h.fakes.length !== 2) return undefined
            if (method === 'Target.setAutoAttach' && !sessionId) {
              h.browser().attach(targetInfo('popup', 'page', ''))
            }
            if (method === cancelAt) h.service.cancelLaunch()
            return undefined
          }
        }
      })
      h.session.activateCase('case-1')
      await h.service.launch(CHROME)
      await closeByHand(h)
      const error = await h.service.launch(CHROME).catch((err: unknown) => err)
      expect(codeOf(error)).toBe('BROWSER_LAUNCH_CANCELLED')
      expect(h.browser().exited).toBe(true)
      expect(profileOf(h, 1)).toBe(profileOf(h, 0))
      expect(sessionFolders()).toEqual([folderOf(h, 0)])
      h.session.stop()
      expect(sessionFolders()).toEqual([])
    }
  )

  // On Windows Chromium makes no `SingletonLock` link, so every profile reads as free there.
  describe('while a browser that survived a cancelled relaunch runs on one', () => {
    async function survivingRelaunch(): Promise<Harness> {
      const h = harness({
        profileHeld: () => false,
        browser: {
          exitOnClose: false,
          exitOnKill: false,
          respond: ({ method, sessionId }) => {
            if (h.fakes.length !== 2) return undefined
            if (method === 'Target.setAutoAttach' && !sessionId) {
              h.browser().attach(targetInfo('popup', 'page', ''))
            }
            if (method === 'Runtime.runIfWaitingForDebugger') h.service.cancelLaunch()
            return undefined
          }
        },
        launcher: { timeouts: { closeMs: 5, killMs: 5 } }
      })
      h.session.activateCase('case-1')
      await h.service.launch(CHROME)
      await closeByHand(h)
      const error = await h.service.launch(CHROME).catch((err: unknown) => err)
      expect(codeOf(error)).toBe('BROWSER_LAUNCH_CANCELLED')
      expect(h.browser().exited).toBe(false)
      expect(profileOf(h, 1)).toBe(profileOf(h, 0))
      return h
    }

    it('gives the next launch another profile', async () => {
      const h = await survivingRelaunch()
      await expect(h.service.launch(CHROME)).resolves.toMatchObject({ state: 'open' })
      expect(h.fakes[1].browser.exited).toBe(false)
      expect(profileOf(h, 2)).not.toBe(profileOf(h, 1))
      await closeByHand(h)
      h.session.stop()
      expect(sessionFolders()).toEqual([folderOf(h, 1)])
      h.fakes[1].browser.exit(0)
      await until(() => sessionFolders().length === 0)
      expect(removeFailures(h)).toEqual([])
    })

    it('gives that profile out again once the browser has exited', async () => {
      const h = await survivingRelaunch()
      await h.service.launch(CHROME)
      expect(profileOf(h, 2)).not.toBe(profileOf(h, 1))
      h.fakes[1].browser.exit(0)
      await settle()
      await closeByHand(h)
      await expect(h.service.launch(CHROME)).resolves.toMatchObject({ state: 'open' })
      expect(profileOf(h, 3)).toBe(profileOf(h, 0))
      await closeByHand(h)
      h.session.stop()
      expect(sessionFolders()).toEqual([])
      expect(removeFailures(h)).toEqual([])
    })
  })
})

// The ruling of 2026-12-28 on #2349: sign-ins survive a relaunch only under the same Case and the
// same Egress.
describe('the throwaway profiles once the Case or the Egress changes', () => {
  it('removes them when the Capture Session moves to another Case', async () => {
    const h = harness()
    h.session.activateCase('case-1')
    await h.service.launch(CHROME)
    await closeByHand(h)
    await h.service.launch(CHROME_BETA)
    await closeByHand(h)
    h.session.activateCase('case-1')
    expect(sessionFolders()).toHaveLength(2)
    h.session.activateCase('case-2')
    expect(h.session.snapshot()).toMatchObject({ activeCaseId: 'case-2', sessionActive: true })
    expect(sessionFolders()).toEqual([])
    await expect(h.service.launch(CHROME)).resolves.toMatchObject({ state: 'open' })
    expect(profileOf(h, 2)).not.toBe(profileOf(h, 0))
    await h.service.endCaptureSession()
    expect(sessionFolders()).toEqual([])
    expect(removeFailures(h)).toEqual([])
  })

  it('removes them when the Egress changes with no browser open', async () => {
    const h = harness({ browser: { respond: webRtc(0) } })
    h.session.activateCase('case-1')
    await h.service.launch(CHROME)
    await closeByHand(h)
    expect(sessionFolders()).toEqual([folderOf(h, 0)])
    h.changeEgress(PROXY)
    expect(sessionFolders()).toEqual([])
    expect(h.session.snapshot().sessionActive).toBe(true)
    await expect(h.service.launch(CHROME)).resolves.toMatchObject({ state: 'open' })
    expect(profileOf(h, 1)).not.toBe(profileOf(h, 0))
    await h.service.endCaptureSession()
    expect(sessionFolders()).toEqual([])
    expect(removeFailures(h)).toEqual([])
  })

  it('removes them when the Egress changes while a relaunch on one is starting', async () => {
    const duringRelaunch: string[][] = []
    const h = harness({
      browser: {
        respond: ({ method }) => {
          if (h.fakes.length === 2 && method === 'Browser.getVersion') {
            h.changeEgress(PROXY)
            duringRelaunch.push(sessionFolders())
          }
          return undefined
        }
      }
    })
    h.session.activateCase('case-1')
    await h.service.launch(CHROME)
    await closeByHand(h)
    const error = await h.service.launch(CHROME).catch((err: unknown) => err)
    expect(codeOf(error)).toBe('BROWSER_LAUNCH_CANCELLED')
    expect((error as Error).message).toBe(
      'The Egress changed while Google Chrome was starting, so Birdbrain stopped the launch.'
    )
    expect(profileOf(h, 1)).toBe(profileOf(h, 0))
    // Not removed under the browser that was starting on it.
    expect(duringRelaunch).toEqual([[folderOf(h, 0)]])
    expect(h.session.snapshot().sessionActive).toBe(true)
    expect(sessionFolders()).toEqual([])
    expect(removeFailures(h)).toEqual([])
  })

  it.each([
    ['the Case', (h: Harness) => h.session.activateCase('case-2')],
    ['the Egress', (h: Harness) => h.changeEgress(PROXY)]
  ])(
    'leaves one a browser that survived its kill runs on until it exits, when %s changes',
    async (_, change) => {
      const h = harness({
        browser: {
          exitOnClose: false,
          exitOnKill: false,
          respond: ({ method, sessionId }) => {
            if (h.fakes.length !== 2) return undefined
            if (method === 'Target.setAutoAttach' && !sessionId) {
              h.browser().attach(targetInfo('popup', 'page', ''))
            }
            if (method === 'Runtime.runIfWaitingForDebugger') h.service.cancelLaunch()
            return undefined
          }
        },
        launcher: { timeouts: { closeMs: 5, killMs: 5 } }
      })
      h.session.activateCase('case-1')
      await h.service.launch(CHROME)
      await closeByHand(h)
      const error = await h.service.launch(CHROME).catch((err: unknown) => err)
      expect(codeOf(error)).toBe('BROWSER_LAUNCH_CANCELLED')
      expect(h.browser().exited).toBe(false)
      change(h)
      expect(sessionFolders()).toEqual([folderOf(h, 0)])
      h.browser().exit(0)
      await until(() => sessionFolders().length === 0)
      expect(h.session.snapshot().sessionActive).toBe(true)
      expect(removeFailures(h)).toEqual([])
    }
  )
})

describe('the Egress while the browser runs', () => {
  it('ends the Capture Session and closes the browser on a response from outside the proxy', async () => {
    const h = harness({ egress: PROXY })
    h.session.activateCase('case-1')
    await h.service.launch(CHROME)
    h.browser().event('Network.responseReceived', responseFrom('198.51.100.1', 443), 'session-1')
    await until(() => h.service.status().state === 'none')
    expect(h.session.snapshot().sessionActive).toBe(false)
    expect(h.browser().exited).toBe(true)
    expect(h.service.status()).toEqual({
      state: 'none',
      notice: {
        code: 'EGRESS_BYPASS',
        message:
          'A response in Google Chrome did not come from an address and port Birdbrain found for ' +
          'the Egress proxy, so Birdbrain ended the Capture Session and closed the browser.'
      }
    })
    expect(h.log.warn).toHaveBeenCalledWith(
      'launchedBrowser',
      'launchedBrowser.egress_bypass',
      undefined,
      expect.objectContaining({ code: 'EGRESS_BYPASS' })
    )
    expect(sessionFolders()).toEqual([])
  })

  it('keeps the browser open for responses through the proxy', async () => {
    const h = harness({ egress: PROXY })
    h.session.activateCase('case-1')
    await h.service.launch(CHROME)
    h.browser().event('Network.responseReceived', responseFrom('10.0.0.2', 1080), 'session-1')
    await settle()
    expect(h.service.status().state).toBe('open')
    await h.service.endCaptureSession()
  })

  it('ends the Capture Session and closes the browser when the Egress changes', async () => {
    const h = harness({ egress: PROXY })
    h.session.activateCase('case-1')
    await h.service.launch(CHROME)
    h.changeEgress(DIRECT)
    expect(h.session.snapshot().sessionActive).toBe(false)
    await until(() => h.service.status().state === 'none')
    expect(h.browser().exited).toBe(true)
    expect(h.service.status()).toEqual({
      state: 'none',
      notice: {
        code: 'EGRESS_CHANGED',
        message:
          'The Egress changed, so Birdbrain ended the Capture Session and closed Google Chrome.'
      }
    })
    expect(h.log.info).toHaveBeenCalledWith('launchedBrowser', 'launchedBrowser.egress_changed')
    expect(sessionFolders()).toEqual([])
  })

  it('stops a launch when the Egress changes while it starts', async () => {
    const h = harness({
      browser: {
        respond: ({ method }) => {
          if (method === 'Browser.getVersion') h.changeEgress(PROXY)
          return undefined
        }
      }
    })
    h.session.activateCase('case-1')
    const error = await h.service.launch(CHROME).catch((err: unknown) => err)
    expect(codeOf(error)).toBe('BROWSER_LAUNCH_CANCELLED')
    expect((error as Error).message).toBe(
      'The Egress changed while Google Chrome was starting, so Birdbrain stopped the launch.'
    )
    expect(h.browser().signals).toContain('SIGKILL')
    expect(h.session.snapshot().sessionActive).toBe(false)
  })

  it('leaves the Capture Session alone when the Egress changes with no browser open', async () => {
    const h = harness()
    h.session.activateCase('case-1')
    await h.service.launch(CHROME)
    h.browser().exit(0)
    await until(() => h.service.status().state === 'closed')
    h.changeEgress(PROXY)
    expect(h.session.snapshot().sessionActive).toBe(true)
    expect(h.service.status().state).toBe('closed')
  })

  it('stops following the Egress once disposed', async () => {
    const h = harness()
    h.session.activateCase('case-1')
    await h.service.launch(CHROME)
    h.service.dispose()
    h.changeEgress(PROXY)
    expect(h.session.snapshot().sessionActive).toBe(true)
    await h.service.endCaptureSession()
  })
})

describe('extensions while the Egress is not Direct (D14)', () => {
  const extensionTarget = {
    targetInfo: targetInfo(
      'extension',
      'service_worker',
      `chrome-extension://${EXTENSION_ID}/background.js`
    )
  }

  it('warns in the status and keeps the Capture Session running', async () => {
    const h = harness({ egress: PROXY })
    h.session.activateCase('case-1')
    await h.service.launch(CHROME)
    h.browser().event('Target.targetCreated', extensionTarget)
    await until(() => {
      const status = h.service.status()
      return status.state === 'open' && status.browser.extensionWarnings.length > 0
    })
    expect(h.service.status()).toMatchObject({
      state: 'open',
      browser: { extensionWarnings: [EXTENSION_ID] }
    })
    expect(h.session.snapshot().sessionActive).toBe(true)
    await h.service.endCaptureSession()
  })

  it('warns of nothing while the Egress is Direct', async () => {
    const h = harness()
    h.session.activateCase('case-1')
    await h.service.launch(CHROME)
    h.browser().event('Target.targetCreated', extensionTarget)
    await settle()
    expect(h.service.status()).toMatchObject({ browser: { extensionWarnings: [] } })
    await h.service.endCaptureSession()
  })
})

describe('what the panel shows of the browser', () => {
  function page(targetId: string, title: string, url: string) {
    return { targetInfo: { ...targetInfo(targetId, 'page', url), title } }
  }

  it('carries the tab list in the status, and each change goes out', async () => {
    const h = harness()
    h.session.activateCase('case-1')
    await h.service.launch(CHROME)
    const before = h.statuses.length
    h.browser().event('Target.targetCreated', page('first-tab', '', 'about:blank'))
    h.browser().event('Target.targetCreated', page('t2', 'Harbor notices', 'https://ferry.test/'))
    await until(() => h.statuses.length === before + 2)
    expect(h.service.status()).toMatchObject({
      state: 'open',
      browser: {
        tabs: [
          { targetId: 'first-tab', title: '', url: 'about:blank' },
          { targetId: 't2', title: 'Harbor notices', url: 'https://ferry.test/' }
        ]
      }
    })
    expect(h.statuses.at(-1)).toEqual(h.service.status())
    await h.service.endCaptureSession()
  })

  it('empties the tab list once the browser has closed on its own', async () => {
    const h = harness()
    h.session.activateCase('case-1')
    await h.service.launch(CHROME)
    h.browser().event('Target.targetCreated', page('first-tab', '', 'about:blank'))
    await until(() => {
      const status = h.service.status()
      return status.state === 'open' && status.browser.tabs.length === 1
    })
    h.browser().exit(0)
    await until(() => h.service.status().state === 'closed')
    expect(h.service.status()).toMatchObject({ state: 'closed', browser: { tabs: [] } })
    h.session.stop()
  })

  it('gives the start of the Capture Session the browser joined, not of the launch', async () => {
    let clock = 1_000
    const h = harness({ now: () => clock })
    h.session.activateCase('case-1')
    h.session.start()
    clock = 61_000
    await h.service.launch(CHROME)
    expect(h.service.status()).toMatchObject({ browser: { sessionStartedAt: 1_000 } })
    await h.service.endCaptureSession()
  })

  it('gives the start of the Capture Session a launch started', async () => {
    let clock = 5_000
    const h = harness({ now: () => clock })
    h.session.activateCase('case-1')
    const starting = h.service.launch(CHROME)
    expect(h.service.status()).toMatchObject({ browser: { sessionStartedAt: null } })
    clock = 7_000
    await starting
    expect(h.service.status()).toMatchObject({ browser: { sessionStartedAt: 7_000 } })
    await h.service.endCaptureSession()
  })
})

describe('a tab whose setup fails', () => {
  it('is logged, and the browser stays open', async () => {
    const h = harness({
      browser: {
        respond: ({ method, sessionId }) =>
          method === 'Network.enable' && sessionId === 'session-2'
            ? { error: { message: 'Target closed' } }
            : undefined
      }
    })
    h.session.activateCase('case-1')
    await h.service.launch(CHROME)
    h.browser().attach(targetInfo('popup', 'page', ''))
    await until(() => h.log.warn.mock.calls.length > 0)
    expect(h.log.warn).toHaveBeenCalledWith(
      'launchedBrowser',
      'launchedBrowser.target_setup_failed',
      undefined,
      expect.objectContaining({ code: 'CDP_COMMAND_FAILED' })
    )
    expect(h.service.status().state).toBe('open')
    await h.service.endCaptureSession()
  })

  // Under a proxy the popup's Network.enable fails; the browser lists `open` afterwards.
  function unwatchedPopup(open: string[]) {
    return harness({
      egress: PROXY,
      browser: {
        respond: webRtc(0, ({ method, sessionId }) => {
          if (method === 'Network.enable' && sessionId === 'session-2') {
            return { error: { message: 'Not allowed' } }
          }
          if (method === 'Target.getTargets') {
            return { result: { targetInfos: open.map((id) => targetInfo(id)) } }
          }
          return undefined
        })
      }
    })
  }

  it('ends the Capture Session and closes the browser when the tab stays open under a proxy', async () => {
    const h = unwatchedPopup(['first-tab', 'popup'])
    h.session.activateCase('case-1')
    await h.service.launch(CHROME)
    h.browser().attach(targetInfo('popup', 'page', ''))
    await until(() => h.service.status().state === 'none')
    expect(h.session.snapshot().sessionActive).toBe(false)
    expect(h.browser().exited).toBe(true)
    expect(h.service.status()).toEqual({
      state: 'none',
      notice: {
        code: 'EGRESS_UNWATCHED',
        message:
          'Birdbrain could not watch the responses of a tab in Google Chrome, so it ended the ' +
          'Capture Session and closed the browser.'
      }
    })
    expect(h.log.warn).toHaveBeenCalledWith(
      'launchedBrowser',
      'launchedBrowser.target_unwatched',
      undefined,
      expect.objectContaining({ code: 'EGRESS_UNWATCHED' })
    )
    expect(sessionFolders()).toEqual([])
  })

  it('keeps the browser open under a proxy when the tab had already closed', async () => {
    const h = unwatchedPopup(['first-tab'])
    h.session.activateCase('case-1')
    await h.service.launch(CHROME)
    h.browser().attach(targetInfo('popup', 'page', ''))
    await until(() => h.log.warn.mock.calls.length > 0)
    await settle()
    expect(h.service.status().state).toBe('open')
    expect(h.session.snapshot().sessionActive).toBe(true)
    await h.service.endCaptureSession()
  })
})

describe('quitting and a browser that will not close', () => {
  it('kills the browser at once on quit, and leaves its profile to the startup sweep', async () => {
    const h = harness()
    h.session.activateCase('case-1')
    await h.service.launch(CHROME)
    h.service.killForQuit()
    expect(h.browser().signals).toEqual(['SIGKILL'])
    await until(() => h.service.status().state === 'closed')
    const folder = folderOf(h, 0)
    expect(sessionFolders()).toEqual([folder])
    expect(sweepLaunchedBrowserProfiles(sessionData).removed).toEqual([folder])
    expect(sessionFolders()).toEqual([])
  })

  it('kills a browser that is still starting on quit', async () => {
    const h = harness({
      browser: {
        respond: ({ method }) => (method === 'Browser.getVersion' ? 'silent' : undefined)
      }
    })
    h.session.activateCase('case-1')
    const launching = h.service.launch(CHROME)
    launching.catch(() => {})
    await until(() => h.fakes.length === 1)
    h.service.killForQuit()
    expect(h.browser().signals).toEqual(['SIGKILL'])
    expect(codeOf(await launching.catch((err: unknown) => err))).toBe('BROWSER_LAUNCH_CANCELLED')
  })

  it('reports a browser that does not exit after the kill, and frees the slot', async () => {
    const h = harness({
      browser: { exitOnClose: false, exitOnKill: false },
      launcher: { timeouts: { closeMs: 5, killMs: 5 } }
    })
    h.session.activateCase('case-1')
    await h.service.launch(CHROME)
    await h.service.endCaptureSession()
    expect(h.service.status()).toEqual({
      state: 'none',
      notice: {
        code: 'BROWSER_DID_NOT_EXIT',
        message: 'Google Chrome did not exit after Birdbrain killed it.'
      }
    })
    expect(h.log.error).toHaveBeenCalledWith(
      'launchedBrowser',
      'launchedBrowser.stop_failed',
      undefined,
      expect.objectContaining({ code: 'BROWSER_DID_NOT_EXIT' })
    )
    // Removed once the browser exits after all, not while it runs.
    expect(sessionFolders()).toEqual([folderOf(h, 0)])
    h.browser().exit(0)
    await until(() => sessionFolders().length === 0)
  })

  // A killed browser goes a moment after the launcher that started it, and its helpers after that.
  describe.each([
    ['the browser still holds it', 'held'],
    ['a helper still writes to it', 'written']
  ] as const)('a profile that cannot be removed at first, because %s', (_, why) => {
    const lingers = (): HarnessOptions => {
      let left = 3
      const still = (): boolean => left > 0 && left-- > 0
      return why === 'held'
        ? { profileHeld: still }
        : {
            removeProfile: (path, profile) => {
              if (still()) throw Object.assign(new Error('not empty'), { code: 'ENOTEMPTY' })
              removeSessionProfile(path, profile)
            }
          }
    }

    it('is gone once a refused launch has failed', async () => {
      const h = harness({
        ...lingers(),
        browser: { respond: reportsVersion('Chrome/148.0.7778.97') }
      })
      h.session.activateCase('case-1')
      const error = await h.service.launch(CHROME).catch((err: unknown) => err)
      expect(codeOf(error)).toBe('BROWSER_BELOW_FLOOR')
      expect(sessionFolders()).toEqual([])
      expect(removeFailures(h)).toEqual([])
      expect(h.service.status()).toEqual({ state: 'none' })
    })

    it('does not hold the Active Case while the profile of a refused launch waits', async () => {
      const h = harness({
        ...lingers(),
        browser: { respond: reportsVersion('Chrome/148.0.7778.97') },
        profileRemoval: { pauseMs: 20 }
      })
      h.session.activateCase('case-1')
      const launch = h.service.launch(CHROME).catch((err: unknown) => err)
      await until(() => h.service.status().state === 'none')
      expect(sessionFolders()).toHaveLength(1)
      expect(h.session.activateCase('case-2')).toBe(true)
      expect(codeOf(await launch)).toBe('BROWSER_BELOW_FLOOR')
      expect(sessionFolders()).toEqual([])
      expect(h.session.snapshot().activeCaseId).toBe('case-2')
    })

    it('goes after the Capture Session has ended', async () => {
      const h = harness(lingers())
      h.session.activateCase('case-1')
      await h.service.launch(CHROME)
      await h.service.endCaptureSession()
      await vi.waitFor(() => expect(sessionFolders()).toEqual([]))
      expect(removeFailures(h)).toEqual([])
    })
  })

  // The launch fails in the launcher, so the service never sees that browser exit.
  it('leaves the profile of a failed launch whose browser outlives the kill, and logs it once', async () => {
    const h = harness({
      browser: {
        exitOnKill: false,
        respond: ({ method }) => {
          if (method !== 'Browser.getVersion') return undefined
          symlinkSync(`${hostname()}-${process.pid}`, join(profileOf(h, 0), 'SingletonLock'))
          return { result: { ...FAKE_VERSION, product: 'Chrome/148.0.7778.97' } }
        }
      },
      launcher: { timeouts: { killMs: 5 } },
      profileRemoval: { tries: 3 }
    })
    h.session.activateCase('case-1')
    const error = await h.service.launch(CHROME).catch((err: unknown) => err)
    expect(codeOf(error)).toBe('BROWSER_BELOW_FLOOR')
    expect(h.browser().exited).toBe(false)
    expect(sessionFolders()).toEqual([folderOf(h, 0)])
    expect(removeFailures(h)).toEqual([
      [
        'launchedBrowser',
        'launchedBrowser.profile_remove_failed',
        undefined,
        expect.objectContaining({ message: 'A browser still holds the throwaway profile.' })
      ]
    ])
  })

  it.each([
    ['open', false],
    ['already closed', true]
  ])('logs once a profile it could not remove, the browser %s', async (_, closedFirst) => {
    const locked = new Error('EBUSY')
    const h = harness({
      removeProfile: () => {
        throw locked
      },
      profileRemoval: { tries: 3 }
    })
    h.session.activateCase('case-1')
    await h.service.launch(CHROME)
    await closeByHand(h)
    await h.service.launch(CHROME)
    expect(profileOf(h, 1)).toBe(profileOf(h, 0))
    if (closedFirst) await closeByHand(h)
    h.session.stop()
    await vi.waitFor(() => expect(removeFailures(h)).not.toEqual([]))
    await until(() => h.service.status().state === 'none')
    expect(removeFailures(h)).toEqual([
      ['launchedBrowser', 'launchedBrowser.profile_remove_failed', undefined, locked]
    ])
    expect(h.service.status()).toEqual({ state: 'none' })
    expect(h.session.snapshot().sessionActive).toBe(false)
  })
})

// #1833: an import fills each listed browser's Persona profile, one seeding launch at a time.
describe('seeding Persona profiles from an import', () => {
  const HARBOR = { id: 'p-harbor', label: 'Harbor Desk' }
  const readPersona = (id: string) => (id === HARBOR.id ? { ...HARBOR } : undefined)
  const BRAVE = {
    family: 'brave' as const,
    label: 'Brave',
    executablePath: '/opt/brave.com/brave/brave'
  }
  const COOKIES: ImportedCookie[] = [
    {
      line: 1,
      name: 'sid',
      value: 'v',
      domain: '.example.com',
      hostOnly: false,
      path: '/',
      secure: true,
      httpOnly: true,
      sameSite: 'lax'
    }
  ]
  const STOPPED_BY_EGRESS =
    'The Egress changed while Birdbrain filled browser profiles, so it stopped.'

  // A seeding launch that answers at once, or for a family in `held` waits until its run stops.
  function seeder(held: string[] = []) {
    const requests: SeedingRequest[] = []
    const seed = vi.fn(async (request: SeedingRequest) => {
      requests.push(request)
      if (held.includes(request.browser.family)) {
        await new Promise((_resolve, reject) =>
          request.signal?.addEventListener('abort', () => reject(new Error('killed')))
        )
      }
      return { accepted: request.cookies.length, rejected: [] }
    })
    return { seed, requests }
  }

  it("fills each browser's profile in turn through the Egress, and frees the slot after", async () => {
    const { seed, requests } = seeder()
    const h = harness({ egress: PROXY, readPersona, profileHeld: () => false, seed })
    expect(await h.service.seedPersonaProfiles(HARBOR.id, [CHROME, BRAVE], COOKIES)).toEqual({
      state: 'seeded',
      stores: [
        { family: 'chrome', label: 'Google Chrome', state: 'seeded', accepted: 1, rejected: [] },
        { family: 'brave', label: 'Brave', state: 'seeded', accepted: 1, rejected: [] }
      ]
    })
    expect(requests.map(({ browser }) => browser)).toEqual([CHROME, BRAVE])
    for (const request of requests) {
      expect(request).toMatchObject({
        egress: { kind: 'proxy', proxyUrl: 'socks5://10.0.0.2:1080' },
        sessionDataPath: sessionData,
        personaId: HARBOR.id,
        cookies: COOKIES
      })
    }
    expect(h.statuses).toEqual([])
    expect(h.session.snapshot().sessionActive).toBe(false)
    h.session.activateCase('case-1')
    await expect(h.service.launch(CHROME)).resolves.toMatchObject({ state: 'open' })
    await h.service.endCaptureSession()
  })

  it('starts none on macOS, and says why', async () => {
    const { seed } = seeder()
    const h = harness({ platform: 'darwin', seed })
    expect(await h.service.seedPersonaProfiles(HARBOR.id, [CHROME], COOKIES)).toEqual({
      state: 'not-seeded',
      reason: 'not-started',
      message: 'Birdbrain has not validated the launched browser on macOS.'
    })
    expect(seed).not.toHaveBeenCalled()
  })

  it('starts none with no browser listed, and a later import with one fills it', async () => {
    const { seed } = seeder()
    const h = harness({ readPersona, profileHeld: () => false, seed })
    expect(await h.service.seedPersonaProfiles(HARBOR.id, [], COOKIES)).toEqual({
      state: 'not-seeded',
      reason: 'no-browser'
    })
    expect(seed).not.toHaveBeenCalled()
    expect(await h.service.seedPersonaProfiles(HARBOR.id, [CHROME], COOKIES)).toEqual({
      state: 'seeded',
      stores: [
        { family: 'chrome', label: 'Google Chrome', state: 'seeded', accepted: 1, rejected: [] }
      ]
    })
  })

  it('starts none while a launched browser holds the slot, with no Persona or another', async () => {
    const QUAY = { id: 'p-quay', label: 'Quay Office' }
    const { seed } = seeder()
    const h = harness({
      readPersona: (id) => [HARBOR, QUAY].find((persona) => persona.id === id),
      profileHeld: () => false,
      seed
    })
    h.session.activateCase('case-1')
    for (const personaId of [undefined, QUAY.id]) {
      await h.service.launch(CHROME, { connection: 'pipe', personaId })
      expect(await h.service.seedPersonaProfiles(HARBOR.id, [CHROME], COOKIES)).toEqual({
        state: 'not-seeded',
        reason: 'browser-running'
      })
      await h.service.endCaptureSession()
    }
    expect(seed).not.toHaveBeenCalled()
  })

  it('starts none while another import fills profiles, refuses a launch then, and stops on quit', async () => {
    const { seed } = seeder(['chrome'])
    const h = harness({ readPersona, profileHeld: () => false, seed })
    h.session.activateCase('case-1')
    const first = h.service.seedPersonaProfiles(HARBOR.id, [CHROME], COOKIES)
    await until(() => seed.mock.calls.length === 1)
    expect(await h.service.seedPersonaProfiles('p-other', [CHROME], COOKIES)).toEqual({
      state: 'not-seeded',
      reason: 'not-started',
      message:
        "Birdbrain was filling another Persona's browser profiles. Import again once that " +
        'import ends.'
    })
    const error = await h.service.launch(CHROME).catch((err: unknown) => err)
    expect(codeOf(error)).toBe('BROWSER_SEEDING')
    expect((error as Error).message).toBe(
      "Birdbrain is filling a Persona's browser profiles from a cookie import. Launch again " +
        'once the import ends.'
    )
    expect(h.fakes).toEqual([])
    h.service.killForQuit()
    expect(await first).toEqual({
      state: 'seeded',
      stores: [
        {
          family: 'chrome',
          label: 'Google Chrome',
          state: 'failed',
          message: 'Birdbrain stopped filling browser profiles.'
        }
      ]
    })
    expect(seed).toHaveBeenCalledTimes(1)
  })

  it('starts none when the proxy accepts no connection, and says why', async () => {
    const { seed } = seeder()
    const h = harness({
      egress: PROXY,
      readPersona,
      seed,
      egressChecks: { connect: async () => Promise.reject(new Error('connect ECONNREFUSED')) }
    })
    const result = await h.service.seedPersonaProfiles(HARBOR.id, [CHROME], COOKIES)
    expect(result).toEqual({
      state: 'not-seeded',
      reason: 'not-started',
      message: expect.stringContaining('socks5://10.0.0.2:1080')
    })
    expect(seed).not.toHaveBeenCalled()
    expect(h.log.warn).toHaveBeenCalledWith(
      'launchedBrowser',
      'launchedBrowser.launch_failed',
      undefined,
      expect.objectContaining({ code: 'EGRESS_PROXY_UNREACHABLE' })
    )
  })

  it('checks the Egress before each browser, and fails the rest once the proxy stops', async () => {
    const { seed } = seeder()
    let proxyUp = true
    const h = harness({
      egress: PROXY,
      readPersona,
      profileHeld: () => false,
      seed: async (request) => {
        const result = await seed(request)
        proxyUp = false
        return result
      },
      egressChecks: {
        connect: async () => (proxyUp ? undefined : Promise.reject(new Error('ECONNREFUSED')))
      }
    })
    const EDGE = { family: 'edge' as const, label: 'Microsoft Edge', executablePath: '/opt/edge' }
    const refused =
      'The Egress proxy socks5://10.0.0.2:1080 did not accept a connection (ECONNREFUSED).'
    expect(await h.service.seedPersonaProfiles(HARBOR.id, [CHROME, BRAVE, EDGE], COOKIES)).toEqual({
      state: 'seeded',
      stores: [
        { family: 'chrome', label: 'Google Chrome', state: 'seeded', accepted: 1, rejected: [] },
        { family: 'brave', label: 'Brave', state: 'failed', message: refused },
        { family: 'edge', label: 'Microsoft Edge', state: 'failed', message: refused }
      ]
    })
    expect(seed).toHaveBeenCalledTimes(1)
  })

  it('fails the store whose profile a leftover browser holds, and fills the rest', async () => {
    const { seed, requests } = seeder()
    const chromeProfile = personaProfileDir(sessionData, HARBOR.id, 'chrome')
    const h = harness({ readPersona, profileHeld: (dir) => dir === chromeProfile, seed })
    expect(await h.service.seedPersonaProfiles(HARBOR.id, [CHROME, BRAVE], COOKIES)).toEqual({
      state: 'seeded',
      stores: [
        {
          family: 'chrome',
          label: 'Google Chrome',
          state: 'failed',
          message:
            "Harbor Desk's browser profile looks to be in use by a Google Chrome from an " +
            'earlier launch. Close it if it is open, then import again.'
        },
        { family: 'brave', label: 'Brave', state: 'seeded', accepted: 1, rejected: [] }
      ]
    })
    expect(requests.map(({ browser }) => browser.family)).toEqual(['brave'])
  })

  it('fails the store whose seeding launch fails, logs it, and fills the next', async () => {
    const failure = Object.assign(new Error('Google Chrome could not be started: spawn EACCES'), {
      code: 'BROWSER_SPAWN_FAILED'
    })
    const seed = vi.fn(async (request: SeedingRequest) => {
      if (request.browser.family === 'chrome') throw failure
      return { accepted: 1, rejected: [{ line: 2, reason: 'rejected-by-session' as const }] }
    })
    const h = harness({ readPersona, profileHeld: () => false, seed })
    expect(await h.service.seedPersonaProfiles(HARBOR.id, [CHROME, BRAVE], COOKIES)).toEqual({
      state: 'seeded',
      stores: [
        {
          family: 'chrome',
          label: 'Google Chrome',
          state: 'failed',
          message: 'Google Chrome could not be started: spawn EACCES'
        },
        {
          family: 'brave',
          label: 'Brave',
          state: 'seeded',
          accepted: 1,
          rejected: [{ line: 2, reason: 'rejected-by-session' }]
        }
      ]
    })
    expect(h.log.warn).toHaveBeenCalledWith(
      'launchedBrowser',
      'launchedBrowser.launch_failed',
      undefined,
      failure
    )
  })

  it('stops when the Egress changes: the running store and the rest fail with the reason', async () => {
    const { seed } = seeder(['chrome'])
    const h = harness({ readPersona, profileHeld: () => false, seed })
    const seeding = h.service.seedPersonaProfiles(HARBOR.id, [CHROME, BRAVE], COOKIES)
    await until(() => seed.mock.calls.length === 1)
    h.changeEgress(PROXY)
    expect(await seeding).toEqual({
      state: 'seeded',
      stores: [
        { family: 'chrome', label: 'Google Chrome', state: 'failed', message: STOPPED_BY_EGRESS },
        { family: 'brave', label: 'Brave', state: 'failed', message: STOPPED_BY_EGRESS }
      ]
    })
    expect(seed).toHaveBeenCalledTimes(1)
  })

  it('refuses a launch under a Persona its import holds until the last hold is released', async () => {
    const h = harness({ readPersona, profileHeld: () => false })
    h.session.activateCase('case-1')
    const releaseFirst = h.service.holdForImport(HARBOR.id)
    const releaseSecond = h.service.holdForImport(HARBOR.id)
    const refused = async () => {
      const error = await h.service
        .launch(CHROME, { connection: 'pipe', personaId: HARBOR.id })
        .catch((err: unknown) => err)
      expect(codeOf(error)).toBe('PERSONA_IMPORTING')
      expect((error as Error).message).toBe(
        'Birdbrain is importing cookies for that Persona. Launch again once the import ends.'
      )
      expect(h.fakes).toEqual([])
    }
    await refused()
    releaseFirst()
    await refused()
    releaseSecond()
    await expect(
      h.service.launch(CHROME, { connection: 'pipe', personaId: HARBOR.id })
    ).resolves.toMatchObject({
      state: 'open',
      browser: { persona: HARBOR }
    })
    await h.service.endCaptureSession()
  })
})
