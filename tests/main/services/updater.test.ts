import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import type { EgressSetting, UpdateStatus, ReleaseChannel } from '@shared/types'

// --- Module mocks -----------------------------------------------------------
// Built inside vi.hoisted so the shared stubs exist when the hoisted vi.mock
// factories run (before the imports below). `autoUpdater` is a hand-rolled
// event emitter; `appMock` is mutable so each test can vary isPackaged/version.
type Listener = (...args: unknown[]) => void

const { autoUpdater, appMock, fsMock } = vi.hoisted(() => {
  const listeners = new Map<string, Listener[]>()
  const au = {
    autoDownload: undefined as boolean | undefined,
    autoInstallOnAppQuit: undefined as boolean | undefined,
    allowPrerelease: undefined as boolean | undefined,
    allowDowngrade: undefined as boolean | undefined,
    channel: undefined as string | null | undefined,
    checkForUpdates: vi.fn(async () => ({})),
    downloadUpdate: vi.fn(async () => []),
    quitAndInstall: vi.fn(),
    on(event: string, cb: Listener) {
      const arr = listeners.get(event) ?? []
      arr.push(cb)
      listeners.set(event, arr)
      return au
    },
    emit(event: string, ...args: unknown[]) {
      for (const cb of listeners.get(event) ?? []) cb(...args)
      return true
    },
    removeAllListeners(event?: string) {
      if (event) listeners.delete(event)
      else listeners.clear()
      return au
    }
  }
  return {
    autoUpdater: au,
    appMock: { isPackaged: true, getVersion: vi.fn(() => '1.2.3') },
    // Contents of the electron-builder `package-type` resource file, or null
    // for "file missing" (AppImage/archive installs).
    fsMock: { packageType: null as string | null }
  }
})

vi.mock('electron', () => ({ app: appMock }))
vi.mock('electron-updater', () => ({ autoUpdater }))
vi.mock('node:fs', () => ({
  readFileSync: () => {
    if (fsMock.packageType === null) throw new Error('ENOENT')
    return fsMock.packageType
  }
}))

import { createUpdaterService, type UpdaterServiceDeps } from '@main/services/updater'

const origPlatform = process.platform
function setPlatform(platform: NodeJS.Platform): void {
  Object.defineProperty(process, 'platform', { value: platform, configurable: true })
}

function makeDeps(overrides: Partial<UpdaterServiceDeps> = {}): {
  deps: UpdaterServiceDeps
  emitted: UpdateStatus[]
} {
  const emitted: UpdateStatus[] = []
  const deps: UpdaterServiceDeps = {
    emit: (s) => emitted.push(s),
    getChannel: () => 'stable',
    isAutoCheckEnabled: () => true,
    getEgress: () => ({ kind: 'direct' }),
    ...overrides
  }
  return { deps, emitted }
}

const flush = () => new Promise((resolve) => setImmediate(resolve))

function deferred() {
  let resolve: () => void = () => {}
  let reject: (err: Error) => void = () => {}
  const promise = new Promise<never[]>((res, rej) => {
    resolve = () => res([])
    reject = rej
  })
  return { promise, resolve, reject }
}

beforeEach(() => {
  autoUpdater.removeAllListeners()
  autoUpdater.checkForUpdates = vi.fn(async () => ({}))
  autoUpdater.downloadUpdate = vi.fn(async () => [])
  autoUpdater.quitAndInstall = vi.fn()
  autoUpdater.autoDownload = undefined
  autoUpdater.autoInstallOnAppQuit = undefined
  autoUpdater.allowPrerelease = undefined
  autoUpdater.allowDowngrade = undefined
  autoUpdater.channel = undefined
  appMock.isPackaged = true
  appMock.getVersion = vi.fn(() => '1.2.3')
  setPlatform('linux')
  delete process.env.APPIMAGE
  fsMock.packageType = null
  vi.useRealTimers()
})

afterEach(() => {
  setPlatform(origPlatform)
  delete process.env.APPIMAGE
  vi.useRealTimers()
})

describe('updater service — status snapshot', () => {
  it('starts idle with the current version', () => {
    appMock.isPackaged = false
    const { deps } = makeDeps()
    const svc = createUpdaterService(deps)
    const status = svc.getStatus()
    expect(status.state).toBe('idle')
    expect(status.currentVersion).toBe('1.2.3')
  })
})

describe('updater service — check transitions', () => {
  it('emits checking then available with a derived release-page URL', async () => {
    const { deps, emitted } = makeDeps()
    setPlatform('win32')
    const svc = createUpdaterService(deps)
    svc.start()
    autoUpdater.checkForUpdates = vi.fn(async () => {
      autoUpdater.emit('checking-for-update')
      autoUpdater.emit('update-available', { version: '2.0.0' })
      return {}
    })

    const result = await svc.check()
    expect(result.state).toBe('available')
    expect(result.availableVersion).toBe('2.0.0')
    expect(result.releaseNotesUrl).toBe(
      'https://github.com/thebristolsound/birdbrain/releases/tag/v2.0.0'
    )
    expect(emitted.map((s) => s.state)).toContain('checking')
    expect(emitted.map((s) => s.state)).toContain('available')
  })

  it('resolves up-to-date when no update is available', async () => {
    const { deps } = makeDeps()
    const svc = createUpdaterService(deps)
    svc.start()
    autoUpdater.checkForUpdates = vi.fn(async () => {
      autoUpdater.emit('checking-for-update')
      autoUpdater.emit('update-not-available', { version: '1.2.3' })
      return {}
    })
    const result = await svc.check()
    expect(result.state).toBe('up-to-date')
    expect(result.availableVersion).toBeUndefined()
  })

  it('records an error and swallows the rejection', async () => {
    const { deps } = makeDeps()
    const svc = createUpdaterService(deps)
    svc.start()
    autoUpdater.checkForUpdates = vi.fn(async () => {
      autoUpdater.emit('error', new Error('network down'))
      throw new Error('network down')
    })
    const result = await svc.check()
    expect(result.state).toBe('error')
    expect(result.error).toBe('network down')
  })

  it('synthesizes an error if a check rejects without an error event', async () => {
    const { deps } = makeDeps()
    const svc = createUpdaterService(deps)
    svc.start()
    autoUpdater.checkForUpdates = vi.fn(async () => {
      // Enter the checking state but reject before any terminal event.
      autoUpdater.emit('checking-for-update')
      throw new Error('boom')
    })
    const result = await svc.check()
    expect(result.state).toBe('error')
    expect(result.error).toBe('boom')
  })

  it('is a no-op in dev (unpackaged) — never calls checkForUpdates', async () => {
    appMock.isPackaged = false
    const { deps, emitted } = makeDeps()
    const svc = createUpdaterService(deps)
    svc.start()
    const result = await svc.check()
    expect(autoUpdater.checkForUpdates).not.toHaveBeenCalled()
    expect(result.state).toBe('idle')
    expect(emitted).toHaveLength(0)
  })
})

describe('updater service — channel configuration', () => {
  it('maps stable → allowPrerelease false and pins allowDowngrade false', () => {
    setPlatform('win32')
    const { deps } = makeDeps({ getChannel: () => 'stable' })
    const svc = createUpdaterService(deps)
    svc.start()
    expect(autoUpdater.allowPrerelease).toBe(false)
    expect(autoUpdater.allowDowngrade).toBe(false)
    expect(autoUpdater.autoDownload).toBe(false)
    expect(autoUpdater.autoInstallOnAppQuit).toBe(true)
    // The GitHub provider uses the prerelease flag, not named channel files.
    expect(autoUpdater.channel).toBeUndefined()
  })

  it('maps beta → allowPrerelease true while keeping allowDowngrade false', () => {
    const { deps } = makeDeps({ getChannel: () => 'beta' })
    const svc = createUpdaterService(deps)
    svc.start()
    expect(autoUpdater.allowPrerelease).toBe(true)
    expect(autoUpdater.allowDowngrade).toBe(false)
  })

  it('reconfigures and re-checks when the channel setting changes', async () => {
    let channel: ReleaseChannel = 'stable'
    const { deps } = makeDeps({ getChannel: () => channel })
    const svc = createUpdaterService(deps)
    svc.start()
    expect(autoUpdater.allowPrerelease).toBe(false)

    channel = 'beta'
    svc.applySettingsChange({ releaseChannel: 'beta' })
    expect(autoUpdater.allowPrerelease).toBe(true)
    expect(autoUpdater.checkForUpdates).toHaveBeenCalled()
  })

  it('ignores unrelated settings changes', () => {
    const { deps } = makeDeps()
    const svc = createUpdaterService(deps)
    svc.start()
    autoUpdater.checkForUpdates = vi.fn(async () => ({}))
    svc.applySettingsChange({ operatorName: 'X' })
    expect(autoUpdater.checkForUpdates).not.toHaveBeenCalled()
  })
})

describe('updater service — auto-install detection', () => {
  const cases: Array<{
    platform: NodeJS.Platform
    appImage?: boolean
    packageType?: string
    expected: boolean
    label: string
  }> = [
    { platform: 'win32', expected: true, label: 'win32' },
    { platform: 'linux', appImage: true, expected: true, label: 'linux (AppImage)' },
    { platform: 'linux', packageType: 'deb\n', expected: true, label: 'linux (deb)' },
    { platform: 'linux', packageType: 'rpm', expected: false, label: 'linux (rpm — not shipped)' },
    { platform: 'linux', expected: false, label: 'linux (archive)' },
    { platform: 'darwin', expected: false, label: 'darwin' }
  ]
  for (const { platform, appImage, packageType, expected, label } of cases) {
    it(`${label} → supportsAutoInstall=${expected}`, () => {
      setPlatform(platform)
      if (appImage) process.env.APPIMAGE = '/tmp/app.AppImage'
      if (packageType !== undefined) fsMock.packageType = packageType
      const { deps } = makeDeps()
      const svc = createUpdaterService(deps)
      expect(svc.getStatus().supportsAutoInstall).toBe(expected)
    })
  }

  it('is always false in dev regardless of platform', () => {
    appMock.isPackaged = false
    setPlatform('win32')
    const { deps } = makeDeps()
    const svc = createUpdaterService(deps)
    expect(svc.getStatus().supportsAutoInstall).toBe(false)
  })

  it('deb installs never auto-install on quit — install stays an explicit action', () => {
    fsMock.packageType = 'deb'
    const { deps } = makeDeps()
    const svc = createUpdaterService(deps)
    svc.start()
    expect(svc.getStatus().supportsAutoInstall).toBe(true)
    expect(svc.getStatus().installOnQuit).toBe(false)
    expect(autoUpdater.autoInstallOnAppQuit).toBe(false)
  })

  it('AppImage installs report installOnQuit and configure it on the updater', () => {
    process.env.APPIMAGE = '/tmp/app.AppImage'
    const { deps } = makeDeps()
    const svc = createUpdaterService(deps)
    svc.start()
    expect(svc.getStatus().installOnQuit).toBe(true)
    expect(autoUpdater.autoInstallOnAppQuit).toBe(true)
  })
})

describe('updater service — scheduling', () => {
  it('checks ~30s after start and again on the interval', async () => {
    vi.useFakeTimers()
    const { deps } = makeDeps()
    const svc = createUpdaterService(deps)
    svc.start()
    expect(autoUpdater.checkForUpdates).not.toHaveBeenCalled()

    vi.advanceTimersByTime(30_000)
    // Flush microtasks so the first check's async cleanup (checkInProgress reset)
    // completes before the interval fires.
    await Promise.resolve()
    expect(autoUpdater.checkForUpdates).toHaveBeenCalledTimes(1)

    vi.advanceTimersByTime(4 * 60 * 60 * 1000)
    expect(autoUpdater.checkForUpdates).toHaveBeenCalledTimes(2)
  })

  it('does not schedule when auto-check is disabled', () => {
    vi.useFakeTimers()
    const { deps } = makeDeps({ isAutoCheckEnabled: () => false })
    const svc = createUpdaterService(deps)
    svc.start()
    vi.advanceTimersByTime(30_000)
    expect(autoUpdater.checkForUpdates).not.toHaveBeenCalled()
  })

  it('re-arms the schedule when auto-check is toggled on', () => {
    vi.useFakeTimers()
    let enabled = false
    const { deps } = makeDeps({ isAutoCheckEnabled: () => enabled })
    const svc = createUpdaterService(deps)
    svc.start()
    vi.advanceTimersByTime(30_000)
    expect(autoUpdater.checkForUpdates).not.toHaveBeenCalled()

    enabled = true
    svc.applySettingsChange({ autoCheckForUpdates: true })
    vi.advanceTimersByTime(30_000)
    expect(autoUpdater.checkForUpdates).toHaveBeenCalledTimes(1)
  })

  it('does not schedule in dev even with auto-check enabled', () => {
    vi.useFakeTimers()
    appMock.isPackaged = false
    const { deps } = makeDeps()
    const svc = createUpdaterService(deps)
    svc.start()
    vi.advanceTimersByTime(4 * 60 * 60 * 1000)
    expect(autoUpdater.checkForUpdates).not.toHaveBeenCalled()
  })
})

describe('updater service — download & install', () => {
  // Drives a fresh service to the 'available' state on an auto-install
  // platform. Auto-check defaults OFF so downloads stay manual unless the
  // test opts in.
  function makeAvailable(opts: { autoCheck?: boolean } = {}) {
    setPlatform('win32')
    const { deps, emitted } = makeDeps({ isAutoCheckEnabled: () => opts.autoCheck ?? false })
    const svc = createUpdaterService(deps)
    svc.start()
    autoUpdater.emit('update-available', { version: '2.0.0' })
    return { svc, emitted }
  }

  it('auto-downloads an available update when auto-check is on', () => {
    makeAvailable({ autoCheck: true })
    expect(autoUpdater.downloadUpdate).toHaveBeenCalledTimes(1)
  })

  it('leaves downloading to a manual click when auto-check is off', async () => {
    const { svc } = makeAvailable()
    expect(autoUpdater.downloadUpdate).not.toHaveBeenCalled()
    await svc.download()
    expect(autoUpdater.downloadUpdate).toHaveBeenCalledTimes(1)
  })

  it('never downloads on a notify-only platform', async () => {
    setPlatform('darwin')
    const { deps } = makeDeps({ isAutoCheckEnabled: () => true })
    const svc = createUpdaterService(deps)
    svc.start()
    autoUpdater.emit('update-available', { version: '2.0.0' })
    await svc.download()
    expect(autoUpdater.downloadUpdate).not.toHaveBeenCalled()
  })

  it('ignores download() unless an update is available', async () => {
    setPlatform('win32')
    const { deps } = makeDeps()
    const svc = createUpdaterService(deps)
    svc.start()
    await svc.download() // still idle
    expect(autoUpdater.downloadUpdate).not.toHaveBeenCalled()
  })

  it('tracks progress and lands in downloaded with a release URL', () => {
    const { svc, emitted } = makeAvailable()
    autoUpdater.emit('download-progress', { percent: 41.5 })
    expect(svc.getStatus().state).toBe('downloading')
    expect(svc.getStatus().percent).toBe(41.5)
    expect(svc.getStatus().availableVersion).toBe('2.0.0')

    autoUpdater.emit('update-downloaded', { version: '2.0.0' })
    const status = svc.getStatus()
    expect(status.state).toBe('downloaded')
    expect(status.availableVersion).toBe('2.0.0')
    expect(status.releaseNotesUrl).toBe(
      'https://github.com/thebristolsound/birdbrain/releases/tag/v2.0.0'
    )
    expect(emitted.map((s) => s.state)).toEqual(
      expect.arrayContaining(['available', 'downloading', 'downloaded'])
    )
  })

  it('synthesizes an error if the download rejects without an error event', async () => {
    const { svc } = makeAvailable()
    autoUpdater.downloadUpdate = vi.fn(async () => {
      throw new Error('disk full')
    })
    await svc.download()
    expect(svc.getStatus().state).toBe('error')
    expect(svc.getStatus().error).toBe('disk full')
  })

  it('install() is a no-op until downloaded, then quits and installs', () => {
    const { svc } = makeAvailable()
    svc.install() // available but not yet downloaded
    expect(autoUpdater.quitAndInstall).not.toHaveBeenCalled()

    autoUpdater.emit('update-downloaded', { version: '2.0.0' })
    svc.install()
    expect(autoUpdater.quitAndInstall).toHaveBeenCalledTimes(1)
    expect(autoUpdater.quitAndInstall).toHaveBeenCalledWith()
  })

  it('deb install() relaunches after the privileged install (isForceRunAfter)', () => {
    setPlatform('linux')
    fsMock.packageType = 'deb'
    const { deps } = makeDeps()
    const svc = createUpdaterService(deps)
    svc.start()
    autoUpdater.emit('update-available', { version: '2.0.0' })
    autoUpdater.emit('update-downloaded', { version: '2.0.0' })
    svc.install()
    expect(autoUpdater.quitAndInstall).toHaveBeenCalledWith(false, true)
  })
})

describe('updater service — leaving Beta (#2608)', () => {
  const BETA = '2.0.0-beta.1'

  // A started service on Beta, on an install that applies updates at quit unless
  // `platform` says otherwise. `switchTo` changes the setting as an Operator does.
  function onBeta(
    opts: { platform?: NodeJS.Platform; autoCheck?: boolean } & Partial<UpdaterServiceDeps> = {}
  ) {
    const { platform = 'win32', autoCheck = true, ...overrides } = opts
    setPlatform(platform)
    let channel: ReleaseChannel = 'beta'
    const { deps, emitted } = makeDeps({
      getChannel: () => channel,
      isAutoCheckEnabled: () => autoCheck,
      ...overrides
    })
    const svc = createUpdaterService(deps)
    svc.start()
    const switchTo = (next: ReleaseChannel): void => {
      channel = next
      emitted.length = 0
      svc.applySettingsChange({ releaseChannel: next })
    }
    return { svc, emitted, switchTo }
  }

  // A check that finds `version`, as electron-updater reports one.
  const finds = (version: string) =>
    vi.fn(async () => {
      autoUpdater.emit('checking-for-update')
      autoUpdater.emit('update-available', { version })
      return {}
    })

  async function downloadBeta(): Promise<void> {
    autoUpdater.emit('update-available', { version: BETA })
    autoUpdater.emit('update-downloaded', { version: BETA })
    await flush()
  }

  function expectNoPrerelease(emitted: UpdateStatus[]): void {
    expect(emitted.filter((s) => s.availableVersion?.includes('-'))).toEqual([])
  }

  it('does not install a downloaded prerelease at quit, until the Operator is back on Beta', async () => {
    const { svc, switchTo } = onBeta()
    await downloadBeta()
    expect(autoUpdater.autoInstallOnAppQuit).toBe(true)

    switchTo('stable')
    expect(autoUpdater.autoInstallOnAppQuit).toBe(false)
    await flush()
    expect(autoUpdater.autoInstallOnAppQuit).toBe(false)

    autoUpdater.checkForUpdates = finds(BETA)
    autoUpdater.downloadUpdate = vi.fn(async () => {
      autoUpdater.emit('update-downloaded', { version: BETA })
      return []
    })
    switchTo('beta')
    await flush()
    expect(autoUpdater.downloadUpdate).toHaveBeenCalledTimes(1)
    expect(autoUpdater.autoInstallOnAppQuit).toBe(true)
    expect(svc.getStatus()).toMatchObject({ state: 'downloaded', availableVersion: BETA })
  })

  it('withdraws a downloaded prerelease even when the Stable check reports nothing', async () => {
    const { svc, emitted, switchTo } = onBeta()
    await downloadBeta()
    switchTo('stable')
    await flush()
    expect(svc.getStatus().state).toBe('idle')
    expectNoPrerelease(emitted)
    svc.install()
    expect(autoUpdater.quitAndInstall).not.toHaveBeenCalled()
  })

  it('withdraws a found prerelease, with automatic checks off', async () => {
    const { svc, emitted, switchTo } = onBeta({ autoCheck: false })
    autoUpdater.emit('update-available', { version: BETA })
    switchTo('stable')
    await flush()
    expect(svc.getStatus().state).toBe('idle')
    expectNoPrerelease(emitted)
    await svc.download()
    expect(autoUpdater.downloadUpdate).not.toHaveBeenCalled()
  })

  it('ignores the progress and the end of a prerelease download running at the switch', () => {
    const download = deferred()
    autoUpdater.downloadUpdate = vi.fn(() => download.promise)
    const { svc, emitted, switchTo } = onBeta()
    autoUpdater.emit('update-available', { version: BETA })
    autoUpdater.emit('download-progress', { percent: 10 })
    expect(svc.getStatus()).toMatchObject({ state: 'downloading', availableVersion: BETA })

    switchTo('stable')
    autoUpdater.emit('download-progress', { percent: 50 })
    autoUpdater.emit('update-downloaded', { version: BETA })
    // No await before this: electron-updater reads the flag as soon as the event returns.
    expect(autoUpdater.autoInstallOnAppQuit).toBe(false)
    expect(svc.getStatus().state).toBe('idle')
    expectNoPrerelease(emitted)
  })

  it('never starts a prerelease download that was waiting on the Egress at the switch', async () => {
    let finish: () => void = () => {}
    const setProxy = vi.fn(() => new Promise<void>((resolve) => (finish = resolve)))
    const { switchTo } = onBeta({
      getEgress: () => ({ kind: 'proxy', proxyUrl: 'http://10.0.0.2:3128', label: '' }),
      netSession: () => ({ setProxy }) as unknown as Electron.Session
    })
    autoUpdater.emit('update-available', { version: BETA })
    switchTo('stable')
    finish()
    await flush()
    expect(autoUpdater.checkForUpdates).toHaveBeenCalledTimes(1)
    expect(autoUpdater.downloadUpdate).not.toHaveBeenCalled()
  })

  it('ignores a prerelease found by a check running at the switch, then checks once more', async () => {
    const check = deferred()
    autoUpdater.checkForUpdates = vi.fn(async () => ({}))
    autoUpdater.checkForUpdates.mockImplementationOnce(() => {
      autoUpdater.emit('checking-for-update')
      return check.promise
    })
    const { svc, emitted, switchTo } = onBeta()
    const checking = svc.check()
    switchTo('stable')
    autoUpdater.emit('update-available', { version: BETA })
    expect(autoUpdater.downloadUpdate).not.toHaveBeenCalled()
    // Not left at "Checking for updates", which would keep the Check button off.
    expect(svc.getStatus().state).toBe('idle')
    expect(autoUpdater.checkForUpdates).toHaveBeenCalledTimes(1)

    check.resolve()
    await checking
    await flush()
    expect(autoUpdater.checkForUpdates).toHaveBeenCalledTimes(2)
    expect(autoUpdater.downloadUpdate).not.toHaveBeenCalled()
    expectNoPrerelease(emitted)
  })

  it.each([
    { ends: 'finishes', autoCheck: true },
    { ends: 'fails', autoCheck: true },
    { ends: 'finishes', autoCheck: false },
    { ends: 'fails', autoCheck: false }
  ])(
    'downloads the stable release once the prerelease download $ends (automatic checks: $autoCheck)',
    async ({ ends, autoCheck }) => {
      const download = deferred()
      autoUpdater.downloadUpdate = vi.fn(async () => [])
      autoUpdater.downloadUpdate.mockImplementationOnce(() => download.promise)
      const { svc, switchTo } = onBeta({ autoCheck })
      autoUpdater.emit('update-available', { version: BETA })
      if (!autoCheck) void svc.download()
      switchTo('stable')
      autoUpdater.emit('update-available', { version: '2.0.0' })
      autoUpdater.emit('download-progress', { percent: 50 })
      expect(svc.getStatus()).toMatchObject({ state: 'available', availableVersion: '2.0.0' })
      if (!autoCheck) await svc.download()
      expect(autoUpdater.downloadUpdate).toHaveBeenCalledTimes(1)

      if (ends === 'finishes') {
        autoUpdater.emit('update-downloaded', { version: BETA })
        download.resolve()
      } else {
        // electron-updater emits the error before the promise rejects.
        autoUpdater.emit('error', new Error('connection reset'))
        download.reject(new Error('connection reset'))
      }
      await flush()
      expect(autoUpdater.downloadUpdate).toHaveBeenCalledTimes(2)
      expect(svc.getStatus()).toMatchObject({ state: 'available', availableVersion: '2.0.0' })
    }
  )

  it('keeps a click on the stable release through a check that runs when the prerelease ends', async () => {
    const download = deferred()
    autoUpdater.downloadUpdate = vi.fn(async () => [])
    autoUpdater.downloadUpdate.mockImplementationOnce(() => download.promise)
    const { svc, switchTo } = onBeta({ autoCheck: false })
    autoUpdater.emit('update-available', { version: BETA })
    void svc.download()
    switchTo('stable')
    autoUpdater.emit('update-available', { version: '2.0.0' })
    await svc.download()
    autoUpdater.emit('checking-for-update')
    download.resolve()
    await flush()
    expect(autoUpdater.downloadUpdate).toHaveBeenCalledTimes(1)
    autoUpdater.emit('update-available', { version: '2.0.0' })
    expect(autoUpdater.downloadUpdate).toHaveBeenCalledTimes(2)
  })

  it('downloads again from the cache when Beta is back before the ignored download settles', async () => {
    const download = deferred()
    autoUpdater.downloadUpdate = vi.fn(async () => [])
    autoUpdater.downloadUpdate.mockImplementationOnce(() => download.promise)
    const { switchTo } = onBeta()
    autoUpdater.emit('update-available', { version: BETA })
    switchTo('stable')
    autoUpdater.emit('update-downloaded', { version: BETA })
    switchTo('beta')
    autoUpdater.emit('update-available', { version: BETA })
    expect(autoUpdater.downloadUpdate).toHaveBeenCalledTimes(1)
    download.resolve()
    await flush()
    expect(autoUpdater.downloadUpdate).toHaveBeenCalledTimes(2)
  })

  it('leaves the stable release on offer when nobody asked for its download', async () => {
    const download = deferred()
    autoUpdater.downloadUpdate = vi.fn(() => download.promise)
    const { svc, switchTo } = onBeta({ autoCheck: false })
    autoUpdater.emit('update-available', { version: BETA })
    void svc.download()
    switchTo('stable')
    autoUpdater.emit('update-available', { version: '2.0.0' })
    download.resolve()
    await flush()
    expect(autoUpdater.downloadUpdate).toHaveBeenCalledTimes(1)
    expect(svc.getStatus()).toMatchObject({ state: 'available', availableVersion: '2.0.0' })
  })

  it('reports a Stable check that fails while the prerelease is still downloading', async () => {
    autoUpdater.downloadUpdate = vi.fn(() => deferred().promise)
    const { svc, switchTo } = onBeta()
    autoUpdater.emit('update-available', { version: BETA })
    autoUpdater.checkForUpdates = vi.fn(async () => {
      autoUpdater.emit('checking-for-update')
      autoUpdater.emit('error', new Error('No published versions on GitHub'))
      throw new Error('No published versions on GitHub')
    })
    switchTo('stable')
    await flush()
    expect(svc.getStatus()).toMatchObject({
      state: 'error',
      error: 'No published versions on GitHub'
    })
  })

  it('installs at quit again only once the stable release has downloaded', async () => {
    const { switchTo } = onBeta()
    await downloadBeta()
    switchTo('stable')
    autoUpdater.emit('update-available', { version: '2.0.0' })
    expect(autoUpdater.autoInstallOnAppQuit).toBe(false)
    autoUpdater.emit('update-downloaded', { version: '2.0.0' })
    expect(autoUpdater.autoInstallOnAppQuit).toBe(true)
  })

  it('offers no prerelease that a check on Stable reports, and says the version is current', async () => {
    const { svc, emitted, switchTo } = onBeta()
    autoUpdater.checkForUpdates = finds(BETA)
    switchTo('stable')
    await flush()
    expect(svc.getStatus().state).toBe('up-to-date')
    expect(autoUpdater.downloadUpdate).not.toHaveBeenCalled()
    expectNoPrerelease(emitted)
  })

  it('does not check twice when a settings reset passes an unchanged channel mid-check', async () => {
    const check = deferred()
    autoUpdater.checkForUpdates = vi.fn(() => check.promise)
    const { svc, switchTo } = onBeta()
    const checking = svc.check()
    switchTo('beta')
    check.resolve()
    await checking
    await flush()
    expect(autoUpdater.checkForUpdates).toHaveBeenCalledTimes(1)
  })

  it('still installs a stable release that had downloaded before the switch', async () => {
    const { switchTo } = onBeta()
    autoUpdater.emit('update-available', { version: '2.0.0' })
    autoUpdater.emit('update-downloaded', { version: '2.0.0' })
    switchTo('stable')
    expect(autoUpdater.autoInstallOnAppQuit).toBe(true)
    await flush()
    expect(autoUpdater.autoInstallOnAppQuit).toBe(true)
  })

  it.each([
    { label: 'a deb install', platform: 'linux' as const, packageType: 'deb' },
    { label: 'a notify-only build', platform: 'darwin' as const, packageType: null }
  ])('never installs at quit on $label', async ({ platform, packageType }) => {
    fsMock.packageType = packageType
    const { switchTo } = onBeta({ platform })
    const seen = [autoUpdater.autoInstallOnAppQuit]
    await downloadBeta()
    seen.push(autoUpdater.autoInstallOnAppQuit)
    switchTo('stable')
    seen.push(autoUpdater.autoInstallOnAppQuit)
    autoUpdater.emit('update-downloaded', { version: '2.0.0' })
    seen.push(autoUpdater.autoInstallOnAppQuit)
    await flush()
    switchTo('beta')
    seen.push(autoUpdater.autoInstallOnAppQuit)
    expect(seen).toEqual([false, false, false, false, false])
  })

  it('shows only the error when the Stable check rejects after the switch', async () => {
    const { svc, switchTo } = onBeta()
    await downloadBeta()
    autoUpdater.checkForUpdates = vi.fn(async () => {
      throw new Error('No published versions on GitHub')
    })
    switchTo('stable')
    await flush()
    expect(svc.getStatus().state).toBe('error')
    expect(svc.getStatus().availableVersion).toBeUndefined()
  })
})

describe('updater service — a download over a downloaded update (#2680)', () => {
  // An AppImage with `first` downloaded, whose next download stays open.
  async function downloadedOnce(first = '2.0.0', overrides: Partial<UpdaterServiceDeps> = {}) {
    process.env.APPIMAGE = '/tmp/app.AppImage'
    const { deps } = makeDeps(overrides)
    const svc = createUpdaterService(deps)
    svc.start()
    autoUpdater.downloadUpdate = vi.fn(async () => {
      autoUpdater.emit('update-downloaded', { version: first })
      return []
    })
    autoUpdater.emit('update-available', { version: first })
    await flush()

    const second = deferred()
    const flagAtStart: Array<boolean | undefined> = []
    autoUpdater.downloadUpdate = vi.fn(() => {
      flagAtStart.push(autoUpdater.autoInstallOnAppQuit)
      return second.promise
    })
    return { svc, second, flagAtStart }
  }

  it('installs a downloaded update at quit when no other download follows', async () => {
    const { svc } = await downloadedOnce()
    expect(svc.getStatus().state).toBe('downloaded')
    expect(autoUpdater.autoInstallOnAppQuit).toBe(true)
  })

  it('installs nothing at quit while a newer version downloads', async () => {
    const { svc, flagAtStart } = await downloadedOnce()
    autoUpdater.emit('update-available', { version: '2.1.0' })
    // Off before electron-updater is called, since the call empties its cache.
    expect(flagAtStart).toEqual([false])
    autoUpdater.emit('download-progress', { percent: 50 })
    expect(autoUpdater.autoInstallOnAppQuit).toBe(false)
    svc.applySettingsChange({ releaseChannel: 'stable' })
    await flush()
    expect(autoUpdater.autoInstallOnAppQuit).toBe(false)
    svc.install()
    expect(autoUpdater.quitAndInstall).not.toHaveBeenCalled()
  })

  it('installs nothing at quit after that download failed, until a later one finishes', async () => {
    const { svc, second } = await downloadedOnce()
    autoUpdater.emit('update-available', { version: '2.1.0' })
    autoUpdater.emit('error', new Error('connection reset'))
    second.reject(new Error('connection reset'))
    await flush()
    expect(svc.getStatus().state).toBe('error')
    expect(autoUpdater.autoInstallOnAppQuit).toBe(false)
    svc.applySettingsChange({ releaseChannel: 'stable' })
    expect(autoUpdater.autoInstallOnAppQuit).toBe(false)

    autoUpdater.downloadUpdate = vi.fn(async () => {
      autoUpdater.emit('update-downloaded', { version: '2.1.0' })
      return []
    })
    autoUpdater.emit('update-available', { version: '2.1.0' })
    await flush()
    expect(autoUpdater.autoInstallOnAppQuit).toBe(true)
  })

  it('installs the newer version at quit once it has downloaded', async () => {
    const { second } = await downloadedOnce()
    autoUpdater.emit('update-available', { version: '2.1.0' })
    autoUpdater.emit('update-downloaded', { version: '2.1.0' })
    // No await before this: electron-updater reads the flag as soon as the event returns.
    expect(autoUpdater.autoInstallOnAppQuit).toBe(true)
    second.resolve()
    await flush()
    expect(autoUpdater.autoInstallOnAppQuit).toBe(true)
  })

  it('installs nothing at quit when a beta arrives after a switch to Stable', async () => {
    let channel: ReleaseChannel = 'beta'
    const { svc, second, flagAtStart } = await downloadedOnce('2.0.0', {
      getChannel: () => channel
    })
    autoUpdater.emit('update-available', { version: '2.1.0-beta.1' })
    expect(flagAtStart).toHaveLength(1)
    channel = 'stable'
    svc.applySettingsChange({ releaseChannel: 'stable' })
    expect(autoUpdater.autoInstallOnAppQuit).toBe(false)
    autoUpdater.emit('update-downloaded', { version: '2.1.0-beta.1' })
    expect(autoUpdater.autoInstallOnAppQuit).toBe(false)
    second.resolve()
    await flush()
    expect(autoUpdater.autoInstallOnAppQuit).toBe(false)
  })

  it('keeps the downloaded update for quit while the next download waits on the Egress', async () => {
    let egress: EgressSetting = { kind: 'direct' }
    let refuse: (err: Error) => void = () => {}
    const setProxy = vi.fn(() => new Promise<void>((_, reject) => (refuse = reject)))
    const { svc } = await downloadedOnce('2.0.0', {
      getEgress: () => egress,
      netSession: () => ({ setProxy }) as unknown as Electron.Session
    })
    egress = { kind: 'proxy', proxyUrl: 'http://10.0.0.2:3128', label: '' }
    svc.applySettingsChange({ egress })
    autoUpdater.emit('update-available', { version: '2.1.0' })
    expect(autoUpdater.autoInstallOnAppQuit).toBe(true)
    refuse(new Error('bad proxy rules'))
    await flush()
    expect(autoUpdater.downloadUpdate).not.toHaveBeenCalled()
    expect(autoUpdater.autoInstallOnAppQuit).toBe(true)
  })
})

// The exit that replaces a copy stuck in its quit has code 0, on which electron-updater installs.
describe('updater service — skipInstallOnQuit (#650)', () => {
  async function stuckWithADownload() {
    process.env.APPIMAGE = '/tmp/app.AppImage'
    const { deps } = makeDeps()
    const svc = createUpdaterService(deps)
    svc.start()
    autoUpdater.downloadUpdate = vi.fn(async () => {
      autoUpdater.emit('update-downloaded', { version: '2.0.0' })
      return []
    })
    autoUpdater.emit('update-available', { version: '2.0.0' })
    await flush()
    // before-quit disposes the service before the quit gets stuck.
    svc.dispose()
    expect(autoUpdater.autoInstallOnAppQuit).toBe(true)
    return svc
  }

  it('leaves a downloaded update uninstalled at the exit that follows', async () => {
    const svc = await stuckWithADownload()
    svc.skipInstallOnQuit()
    expect(autoUpdater.autoInstallOnAppQuit).toBe(false)
  })

  // The window of a stuck copy can still be open, and its controls answer until the exit.
  it('stays off through a settings change and a click on Restart to update', async () => {
    const svc = await stuckWithADownload()
    svc.skipInstallOnQuit()
    svc.applySettingsChange({ releaseChannel: 'stable' })
    expect(autoUpdater.autoInstallOnAppQuit).toBe(false)
    expect(svc.getStatus().state).toBe('downloaded')
    svc.install()
    expect(autoUpdater.quitAndInstall).not.toHaveBeenCalled()
  })
})

describe('updater service — dispose', () => {
  it('detaches listeners and clears timers', () => {
    vi.useFakeTimers()
    const { deps, emitted } = makeDeps()
    const svc = createUpdaterService(deps)
    svc.start()
    svc.dispose()

    // Timers cleared: no scheduled check fires after dispose.
    vi.advanceTimersByTime(4 * 60 * 60 * 1000)
    expect(autoUpdater.checkForUpdates).not.toHaveBeenCalled()

    // Listeners detached: stray events no longer transition status.
    emitted.length = 0
    autoUpdater.emit('update-available', { version: '9.9.9' })
    autoUpdater.emit('download-progress', { percent: 50 })
    autoUpdater.emit('update-downloaded', { version: '9.9.9' })
    expect(emitted).toHaveLength(0)
    expect(svc.getStatus().state).toBe('idle')
  })
})

describe('updater service — Egress (ADR-0032)', () => {
  const tor: EgressSetting = {
    kind: 'tor',
    proxyUrl: 'socks5://127.0.0.1:9150',
    label: 'Tor Browser'
  }
  const torConfig = {
    mode: 'fixed_servers',
    proxyRules: 'socks5://127.0.0.1:9150',
    proxyBypassRules: '<-loopback>'
  }

  function sessionDeps(egress: () => EgressSetting) {
    const setProxy = vi.fn<(config: unknown) => Promise<void>>(async () => {})
    const netSession = () => ({ setProxy }) as unknown as Electron.Session
    return { setProxy, ...makeDeps({ getEgress: egress, netSession }) }
  }

  it.each([true, false])(
    'puts the proxy on the update session at start, with no direct fallback (packaged: %s)',
    async (packaged) => {
      appMock.isPackaged = packaged
      const { deps, setProxy } = sessionDeps(() => tor)
      createUpdaterService(deps).start()
      expect(setProxy).toHaveBeenCalledWith(torConfig)
      expect(JSON.stringify(setProxy.mock.calls)).not.toContain('direct')
    }
  )

  it('re-applies on every change of the setting, and resets to direct on Direct', () => {
    let egress: EgressSetting = tor
    const { deps, setProxy } = sessionDeps(() => egress)
    const svc = createUpdaterService(deps)
    svc.start()
    egress = { kind: 'proxy', proxyUrl: 'http://10.0.0.2:3128', label: '' }
    svc.applySettingsChange({ egress })
    expect(setProxy).toHaveBeenLastCalledWith({
      mode: 'fixed_servers',
      proxyRules: 'http://10.0.0.2:3128',
      proxyBypassRules: '<-loopback>'
    })
    egress = { kind: 'direct' }
    svc.applySettingsChange({ egress })
    expect(setProxy).toHaveBeenLastCalledWith({ mode: 'direct' })
    expect(setProxy).toHaveBeenCalledTimes(3)
  })

  it('leaves the session untouched while the Egress has been Direct since launch', () => {
    const { deps, setProxy } = sessionDeps(() => ({ kind: 'direct' }))
    const svc = createUpdaterService(deps)
    svc.start()
    svc.applySettingsChange({ egress: { kind: 'direct' } })
    svc.applySettingsChange({ releaseChannel: 'beta' })
    expect(setProxy).not.toHaveBeenCalled()
  })

  it('runs no check or download and reports an error when the proxy cannot be applied', async () => {
    setPlatform('win32')
    const { deps, setProxy, emitted } = sessionDeps(() => tor)
    setProxy.mockRejectedValueOnce(new Error('bad proxy rules'))
    const svc = createUpdaterService(deps)
    svc.start()

    const status = await svc.check()
    expect(status.state).toBe('error')
    expect(status.error).toContain('bad proxy rules')
    expect(autoUpdater.checkForUpdates).not.toHaveBeenCalled()
    expect(emitted.at(-1)?.state).toBe('error')

    await svc.download()
    expect(autoUpdater.downloadUpdate).not.toHaveBeenCalled()
  })

  it('runs no check and reports an error while the saved Egress cannot be read', async () => {
    const { deps, setProxy, emitted } = sessionDeps(() => ({ kind: 'unavailable' }))
    const svc = createUpdaterService(deps)
    svc.start()
    expect(emitted.at(-1)).toMatchObject({
      state: 'error',
      error: 'The Egress setting could not be read. Choose an Egress in Settings → Network.'
    })
    expect((await svc.check()).state).toBe('error')
    expect(autoUpdater.checkForUpdates).not.toHaveBeenCalled()
    expect(setProxy).not.toHaveBeenCalled()
  })

  it('re-reads the setting before a check, so a file that reads again routes the check', async () => {
    let egress: EgressSetting = { kind: 'unavailable' }
    const { deps, setProxy } = sessionDeps(() => egress)
    const svc = createUpdaterService(deps)
    svc.start()
    egress = tor
    await svc.check()
    expect(setProxy).toHaveBeenCalledWith(torConfig)
    expect(autoUpdater.checkForUpdates).toHaveBeenCalledTimes(1)
  })

  it('puts a changed proxy on the session before the check a channel change starts', async () => {
    let egress: EgressSetting = { kind: 'direct' }
    const { deps, setProxy } = sessionDeps(() => egress)
    const svc = createUpdaterService(deps)
    svc.start()
    egress = tor
    svc.applySettingsChange({ releaseChannel: 'beta', egress })
    await new Promise((resolve) => setImmediate(resolve))
    const check = autoUpdater.checkForUpdates as ReturnType<typeof vi.fn>
    expect(check).toHaveBeenCalledTimes(1)
    expect(setProxy.mock.invocationCallOrder[0]).toBeLessThan(check.mock.invocationCallOrder[0])
  })

  it('waits for an apply in flight before the first check goes out', async () => {
    let finish: () => void = () => {}
    const { deps, setProxy } = sessionDeps(() => tor)
    setProxy.mockImplementationOnce(() => new Promise<void>((resolve) => (finish = resolve)))
    const svc = createUpdaterService(deps)
    svc.start()

    const checking = svc.check()
    await Promise.resolve()
    expect(autoUpdater.checkForUpdates).not.toHaveBeenCalled()
    finish()
    await checking
    expect(autoUpdater.checkForUpdates).toHaveBeenCalledTimes(1)
  })

  it('waits for a later change that lands while a check is waiting on an earlier one', async () => {
    let egress: EgressSetting = tor
    const finishers: Array<() => void> = []
    const { deps, setProxy } = sessionDeps(() => egress)
    const svc = createUpdaterService(deps)
    svc.start()
    await Promise.resolve()
    setProxy.mockImplementation(() => new Promise<void>((resolve) => finishers.push(resolve)))

    egress = { kind: 'direct' }
    svc.applySettingsChange({ egress })
    const checking = svc.check()
    egress = tor
    svc.applySettingsChange({ egress })
    finishers[0]()
    await new Promise((resolve) => setImmediate(resolve))
    expect(autoUpdater.checkForUpdates).not.toHaveBeenCalled()
    finishers[1]()
    await checking
    expect(autoUpdater.checkForUpdates).toHaveBeenCalledTimes(1)
  })
})
