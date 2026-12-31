import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { IpcFailure } from '@main/ipcWrap'
import type { IpcCaller } from '@main/ipc/handlers'
import {
  launchedBrowserHandlers,
  type PopOutWindowControls
} from '@main/ipc/launchedBrowserHandlers'
import { EgressUnavailableError } from '@main/services/egress'
import {
  createLaunchedBrowserService,
  type LaunchedBrowserService
} from '@main/services/launchedBrowser/service'
import { createSessionService } from '@main/services/session'
import * as settings from '@main/services/settings'
import type { LaunchedBrowserLeftover, LaunchedBrowserStatus } from '@shared/types'

const PIPE = { connection: 'pipe' as const }
const caller: IpcCaller = { send: vi.fn() }
const ELF = Buffer.from([0x7f, 0x45, 0x4c, 0x46, 0x02, 0x01])
const OPEN: LaunchedBrowserStatus = {
  state: 'open',
  browser: {
    family: 'chromium',
    label: 'Chromium',
    caseId: 'case-1',
    connection: 'pipe',
    version: '154.0.8037.97',
    extensionWarnings: [],
    sessionStartedAt: 1_000,
    tabs: []
  }
}

function fakeService(overrides: Partial<LaunchedBrowserService> = {}): LaunchedBrowserService {
  return {
    status: vi.fn((): LaunchedBrowserStatus => ({ state: 'none' })),
    launch: vi.fn(async () => OPEN),
    launchedPersona: vi.fn(() => undefined),
    holdForDeletion: vi.fn(() => () => {}),
    holdForImport: vi.fn(() => () => {}),
    seedPersonaProfiles: vi.fn(async () => ({
      state: 'not-seeded' as const,
      reason: 'no-browser' as const
    })),
    endCaptureSession: vi.fn(async () => {}),
    cancelLaunch: vi.fn(),
    sessionEnded: vi.fn(),
    sessionChanged: vi.fn(),
    killForQuit: vi.fn(),
    capture: vi.fn(async () => OPEN),
    captureForCompanion: vi.fn(async (targetId) => ({ state: 'abandoned' as const, targetId })),
    shortcutPressed: vi.fn(async () => {}),
    dispose: vi.fn(),
    ...overrides
  }
}

function fakePopOut(): PopOutWindowControls & { out: boolean } {
  const controls = {
    out: false,
    open: vi.fn(() => {
      controls.out = true
      return true
    }),
    show: vi.fn(),
    dock: vi.fn(() => {
      controls.out = false
    }),
    isOpen: vi.fn(() => controls.out)
  }
  return controls
}

describe('launchedBrowserHandlers', () => {
  let rootDir = ''
  let chosenPath = ''

  function executable(name: string, bytes: Buffer = ELF): string {
    const dir = join(rootDir, 'apps')
    mkdirSync(dir, { recursive: true })
    const path = join(dir, name)
    writeFileSync(path, bytes, { mode: 0o755 })
    return path
  }

  function setup(
    launchedBrowser: LaunchedBrowserService = fakeService(),
    checkLeftoverBrowsers?: () => LaunchedBrowserLeftover[],
    popOut?: PopOutWindowControls
  ) {
    const showOpenDialog = vi.fn(async () => ({ canceled: true, filePaths: [] as string[] }))
    const handlers = launchedBrowserHandlers({
      dialog: { showOpenDialog },
      launchedBrowser,
      checkLeftoverBrowsers,
      popOut
    })
    return { showOpenDialog, launchedBrowser, handlers }
  }

  beforeEach(() => {
    rootDir = mkdtempSync(join(tmpdir(), 'birdbrain-launched-ipc-'))
    settings.initSettings(rootDir)
    chosenPath = executable('chromium')
  })

  afterEach(() => {
    rmSync(rootDir, { recursive: true, force: true })
  })

  it('lists the chosen executable with the version its last launch reported', () => {
    settings.setLaunchedBrowserExecutable(chosenPath)
    settings.recordLaunchedBrowserVersion(chosenPath, '154.0.8037.97')
    const { handlers } = setup()

    expect(handlers['launchedBrowser:list'](caller)).toContainEqual({
      family: 'chromium',
      label: 'Chromium',
      executablePath: chosenPath,
      chosen: true,
      lastVersion: '154.0.8037.97'
    })
  })

  it('stores the executable the Operator picks in the file dialog', async () => {
    const { showOpenDialog, handlers } = setup()

    showOpenDialog.mockResolvedValueOnce({ canceled: true, filePaths: [] })
    await expect(handlers['launchedBrowser:chooseExecutable'](caller)).resolves.toBeNull()
    expect(settings.getSettings().launchedBrowserExecutable).toBe('')

    showOpenDialog.mockResolvedValueOnce({ canceled: false, filePaths: [chosenPath] })
    await expect(handlers['launchedBrowser:chooseExecutable'](caller)).resolves.toEqual({
      family: 'chromium',
      label: 'Chromium',
      executablePath: chosenPath,
      chosen: true,
      lastVersion: null
    })
    expect(settings.getSettings().launchedBrowserExecutable).toBe(chosenPath)
  })

  it('refuses a pick that is a script, not a program, or not a known browser', async () => {
    settings.setLaunchedBrowserExecutable(chosenPath)
    const { showOpenDialog, handlers } = setup()
    const picks: Array<[string, string]> = [
      [executable('chromium-wrapper', Buffer.from('#!/bin/sh\nexec chromium "$@"\n')), 'script'],
      [join(rootDir, 'apps', 'missing', 'chromium'), 'not runnable'],
      [executable('firefox'), 'unrecognized'],
      [executable('msedge'), 'unsupported']
    ]
    const codes: Record<string, string> = {
      script: 'EXECUTABLE_IS_SCRIPT',
      'not runnable': 'EXECUTABLE_NOT_RUNNABLE',
      unrecognized: 'EXECUTABLE_UNRECOGNIZED',
      unsupported: 'EXECUTABLE_UNSUPPORTED'
    }
    for (const [path, kind] of picks) {
      showOpenDialog.mockResolvedValueOnce({ canceled: false, filePaths: [path] })
      const err = await Promise.resolve(handlers['launchedBrowser:chooseExecutable'](caller)).catch(
        (e: unknown) => e
      )
      expect(err).toBeInstanceOf(IpcFailure)
      expect(err).toMatchObject({ code: codes[kind] })
      expect((err as Error).message).toContain(path)
    }
    expect(settings.getSettings().launchedBrowserExecutable).toBe(chosenPath)
  })

  it('shows why a saved Microsoft Edge choice is not listed, and nothing for another', async () => {
    const { handlers } = setup()
    expect(handlers['launchedBrowser:chosenRefusal'](caller)).toBeNull()
    settings.setLaunchedBrowserExecutable(chosenPath)
    expect(handlers['launchedBrowser:chosenRefusal'](caller)).toBeNull()

    const edgePath = executable('msedge')
    settings.setLaunchedBrowserExecutable(edgePath)
    expect(handlers['launchedBrowser:chosenRefusal'](caller)).toBe(
      `${edgePath} is Microsoft Edge, which Birdbrain does not run. ` +
        'It runs Google Chrome, Brave and Chromium.'
    )
    const listed = await handlers['launchedBrowser:list'](caller)
    expect(listed.map(({ executablePath }) => executablePath)).not.toContain(edgePath)
  })

  it('launches a listed browser and returns the status the service reports', async () => {
    settings.setLaunchedBrowserExecutable(chosenPath)
    const service = fakeService()
    const { handlers } = setup(service)

    await expect(handlers['launchedBrowser:launch'](caller, chosenPath, PIPE)).resolves.toEqual(
      OPEN
    )
    expect(service.launch).toHaveBeenCalledWith(
      expect.objectContaining({
        family: 'chromium',
        label: 'Chromium',
        executablePath: chosenPath
      }),
      { connection: 'pipe' }
    )
  })

  it('hands the service the Persona the start dialog picked', async () => {
    settings.setLaunchedBrowserExecutable(chosenPath)
    const service = fakeService()
    const { handlers } = setup(service)

    await handlers['launchedBrowser:launch'](caller, chosenPath, {
      ...PIPE,
      personaId: 'persona-a'
    })
    expect(service.launch).toHaveBeenCalledWith(
      expect.objectContaining({ executablePath: chosenPath }),
      { connection: 'pipe', personaId: 'persona-a' }
    )
  })

  it.each([undefined, 'persona-a'])(
    'passes port mode with Persona %s to the service',
    async (personaId) => {
      settings.setLaunchedBrowserExecutable(chosenPath)
      const service = fakeService()
      const { handlers } = setup(service)
      const options = {
        connection: 'port' as const,
        ...(personaId === undefined ? {} : { personaId })
      }

      await handlers['launchedBrowser:launch'](caller, chosenPath, options)
      expect(service.launch).toHaveBeenCalledWith(expect.anything(), options)
    }
  )

  it('refuses a launch that names no known connection, starting nothing', async () => {
    settings.setLaunchedBrowserExecutable(chosenPath)
    const service = fakeService()
    const { handlers } = setup(service)
    for (const options of [
      undefined,
      null,
      {},
      { connection: 'Port' },
      { connection: 0 },
      'port'
    ]) {
      await expect(
        handlers['launchedBrowser:launch'](
          caller,
          chosenPath,
          options as Parameters<(typeof handlers)['launchedBrowser:launch']>[2]
        )
      ).rejects.toMatchObject({ code: 'BAD_REQUEST' })
    }
    expect(service.launch).not.toHaveBeenCalled()
  })

  // #600: the start dialog's passive rule reaches the service, which signs it onto each passive
  // Capture's entry. The launch above, which names none, reaches it with none.
  it.each(['every-page', 'selector-match'] as const)(
    'passes the passive rule %s to the service',
    async (passive) => {
      settings.setLaunchedBrowserExecutable(chosenPath)
      const service = fakeService()
      const { handlers } = setup(service)

      await handlers['launchedBrowser:launch'](caller, chosenPath, {
        ...PIPE,
        personaId: 'persona-a',
        passive
      })
      expect(service.launch).toHaveBeenCalledExactlyOnceWith(expect.anything(), {
        connection: 'pipe',
        personaId: 'persona-a',
        passive
      })
    }
  )

  it('refuses a launch that names no known passive rule, starting nothing', async () => {
    settings.setLaunchedBrowserExecutable(chosenPath)
    const service = fakeService()
    const { handlers } = setup(service)
    for (const passive of ['Every-page', 'every page', '', null, 0, true, {}, ['every-page']]) {
      await expect(
        handlers['launchedBrowser:launch'](caller, chosenPath, {
          ...PIPE,
          passive
        } as unknown as Parameters<(typeof handlers)['launchedBrowser:launch']>[2])
      ).rejects.toMatchObject({
        code: 'BAD_REQUEST',
        message: 'The launch named no known passive capture rule.'
      })
    }
    expect(service.launch).not.toHaveBeenCalled()
  })

  it('starts nothing for a path that no listed browser has', async () => {
    const service = fakeService()
    const { handlers } = setup(service)

    for (const path of [chosenPath, '/bin/sh', 7, null]) {
      const err = await Promise.resolve(
        handlers['launchedBrowser:launch'](caller, path as string, PIPE)
      ).catch((e: unknown) => e)
      expect(err).toBeInstanceOf(IpcFailure)
      expect(err).toMatchObject({
        code: 'BROWSER_NOT_FOUND',
        message: 'Birdbrain no longer finds that browser. Choose it again in Settings → Capture.'
      })
    }
    expect(service.launch).not.toHaveBeenCalled()
  })

  it("passes on the service's refusal with its message and code", async () => {
    settings.setLaunchedBrowserExecutable(chosenPath)
    const coded = Object.assign(new Error('Chromium is still starting.'), {
      code: 'BROWSER_ALREADY_RUNNING'
    })
    const launch = vi
      .fn()
      .mockRejectedValueOnce(coded)
      .mockRejectedValueOnce(new EgressUnavailableError())
    const { handlers } = setup(fakeService({ launch }))

    await expect(
      handlers['launchedBrowser:launch'](caller, chosenPath, PIPE)
    ).rejects.toMatchObject({
      message: 'Chromium is still starting.',
      code: 'BROWSER_ALREADY_RUNNING'
    })
    await expect(
      handlers['launchedBrowser:launch'](caller, chosenPath, PIPE)
    ).rejects.toMatchObject({
      message: new EgressUnavailableError().message,
      code: 'EGRESS_UNAVAILABLE'
    })
  })

  it('lets a failure with no code reach the renderer as an error', async () => {
    settings.setLaunchedBrowserExecutable(chosenPath)
    const defect = new TypeError('defect')
    const { handlers } = setup(fakeService({ launch: vi.fn(async () => Promise.reject(defect)) }))

    await expect(handlers['launchedBrowser:launch'](caller, chosenPath, PIPE)).rejects.toBe(defect)
  })

  it('refuses a launch with no operator name before any browser starts', async () => {
    settings.setLaunchedBrowserExecutable(chosenPath)
    settings.updateSettings({ operatorName: '' })
    const sessionService = createSessionService()
    sessionService.activateCase('case-1')
    const launch = vi.fn()
    const { handlers } = setup(
      createLaunchedBrowserService({
        session: sessionService,
        sessionDataPath: rootDir,
        launch,
        subscribeEgressChange: () => () => {}
      })
    )

    const err = await Promise.resolve(
      handlers['launchedBrowser:launch'](caller, chosenPath, PIPE)
    ).catch((e: unknown) => e)
    expect(err).toBeInstanceOf(IpcFailure)
    expect(err).toMatchObject({ code: 'NO_OPERATOR_NAME' })
    expect((err as Error).message).toBe('No Operator name. Set one in Settings → Operator.')
    expect(launch).not.toHaveBeenCalled()
    expect(sessionService.snapshot().sessionActive).toBe(false)
  })

  it('reports the status, and ends the Capture Session once the browser has exited', async () => {
    let exited = false
    const service = fakeService({
      status: vi.fn((): LaunchedBrowserStatus => (exited ? { state: 'none' } : OPEN)),
      endCaptureSession: vi.fn(async () => {
        exited = true
      })
    })
    const { handlers } = setup(service)

    expect(handlers['launchedBrowser:status'](caller)).toEqual(OPEN)
    await expect(handlers['launchedBrowser:endSession'](caller)).resolves.toEqual({
      state: 'none'
    })
    expect(service.endCaptureSession).toHaveBeenCalledTimes(1)
  })

  it('takes a clicked Capture of the named tab with only a true Scroll-to-load choice (#1832)', async () => {
    const service = fakeService()
    const { handlers } = setup(service)

    await expect(
      handlers['launchedBrowser:capture'](caller, 't1', { scrollToLoad: true })
    ).resolves.toEqual(OPEN)
    await handlers['launchedBrowser:capture'](caller, 't1', {
      scrollToLoad: 'yes' as unknown as boolean
    })
    expect(service.capture).toHaveBeenNthCalledWith(1, 't1', { scrollToLoad: true })
    expect(service.capture).toHaveBeenNthCalledWith(2, 't1', { scrollToLoad: false })
  })

  it('refuses a Capture that names no tab, and passes on the service refusal and its code', async () => {
    const unavailable = Object.assign(new Error('Not on macOS yet.'), {
      code: 'LAUNCHED_CAPTURE_UNAVAILABLE'
    })
    const service = fakeService({ capture: vi.fn(async () => Promise.reject(unavailable)) })
    const { handlers } = setup(service)

    await expect(
      handlers['launchedBrowser:capture'](caller, '', { scrollToLoad: false })
    ).rejects.toMatchObject({
      code: 'BAD_REQUEST'
    })
    await expect(
      handlers['launchedBrowser:capture'](caller, 't1', { scrollToLoad: false })
    ).rejects.toMatchObject({
      message: 'Not on macOS yet.',
      code: 'LAUNCHED_CAPTURE_UNAVAILABLE'
    })
  })

  it('cancels a launch that is starting and returns the status', () => {
    const starting: LaunchedBrowserStatus = {
      state: 'starting',
      browser: (OPEN as Extract<LaunchedBrowserStatus, { state: 'open' | 'closing' | 'closed' }>)
        .browser,
      step: 'browser'
    }
    const service = fakeService({ status: vi.fn((): LaunchedBrowserStatus => starting) })
    const { handlers } = setup(service)

    expect(handlers['launchedBrowser:cancelLaunch'](caller)).toEqual(starting)
    expect(service.cancelLaunch).toHaveBeenCalledTimes(1)
    expect(service.endCaptureSession).not.toHaveBeenCalled()
  })

  it('pops the panel out only beside an open browser', () => {
    let status: LaunchedBrowserStatus = { state: 'none' }
    const popOut = fakePopOut()
    const { handlers } = setup(fakeService({ status: vi.fn(() => status) }), undefined, popOut)

    for (const state of ['none', 'starting', 'closing', 'closed'] as const) {
      status = state === 'none' ? { state } : ({ ...OPEN, state } as LaunchedBrowserStatus)
      expect(handlers['launchedBrowser:popOut'](caller)).toBe(false)
    }
    expect(popOut.open).not.toHaveBeenCalled()

    status = OPEN
    expect(handlers['launchedBrowser:popOut'](caller)).toBe(true)
    expect(popOut.open).toHaveBeenCalledTimes(1)
  })

  it('shows and docks the popped-out window, and says whether it is out', () => {
    const popOut = fakePopOut()
    const { handlers } = setup(fakeService({ status: vi.fn(() => OPEN) }), undefined, popOut)

    expect(handlers['launchedBrowser:popOutState'](caller)).toBe(false)
    handlers['launchedBrowser:popOut'](caller)
    expect(handlers['launchedBrowser:popOutState'](caller)).toBe(true)
    handlers['launchedBrowser:showPopOut'](caller)
    expect(popOut.show).toHaveBeenCalledTimes(1)
    handlers['launchedBrowser:dock'](caller)
    expect(popOut.dock).toHaveBeenCalledTimes(1)
    expect(handlers['launchedBrowser:popOutState'](caller)).toBe(false)
  })

  it('has no window to pop out into when registered without one', () => {
    const { handlers } = setup(fakeService({ status: vi.fn(() => OPEN) }))

    expect(handlers['launchedBrowser:popOut'](caller)).toBe(false)
    expect(handlers['launchedBrowser:popOutState'](caller)).toBe(false)
    expect(() => handlers['launchedBrowser:showPopOut'](caller)).not.toThrow()
    expect(() => handlers['launchedBrowser:dock'](caller)).not.toThrow()
  })

  it('rechecks the browsers left from an earlier run, and has none by default', () => {
    const { handlers: defaultHandlers } = setup()
    expect(defaultHandlers['launchedBrowser:checkLeftovers'](caller)).toEqual([])

    const leftovers: LaunchedBrowserLeftover[] = [{ label: 'Chromium', profile: 'session' }]
    const check = vi.fn(() => leftovers)
    const { handlers } = setup(fakeService(), check)
    expect(handlers['launchedBrowser:checkLeftovers'](caller)).toEqual(leftovers)
    expect(check).toHaveBeenCalledTimes(1)
  })
})
