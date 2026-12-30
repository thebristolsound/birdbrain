import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { IpcFailure } from '@main/ipcWrap'
import type { IpcCaller } from '@main/ipc/handlers'

const InvalidSettingsError = vi.hoisted(
  () =>
    class extends Error {
      constructor(msg: string) {
        super(msg)
      }
    }
)
const captureRepo = vi.hoisted(() => ({ getCapture: vi.fn() }))
const settings = vi.hoisted(() => ({
  InvalidSettingsError,
  getSettings: vi.fn(),
  updateSettings: vi.fn(),
  resetSettings: vi.fn(),
  setStorageFolders: vi.fn(),
  getDefaultSettings: vi.fn(() => ({ storagePath: '/default/captures' }))
}))
const { checkStorageFolder, StorageFolderRefusal } = vi.hoisted(() => ({
  checkStorageFolder: vi.fn<(next: string, configured?: string) => Promise<boolean>>(
    async () => false
  ),
  StorageFolderRefusal: class extends Error {
    constructor(
      message: string,
      readonly code: string
    ) {
      super(message)
    }
  }
}))
const extensionPath = vi.hoisted(() => ({
  getExtensionPath: vi.fn(() => '/ext'),
  extensionPathExists: vi.fn(() => true)
}))
const getInstallationId = vi.hoisted(() => vi.fn(() => 'inst-1'))
const getStorageRoot = vi.hoisted(() => vi.fn(() => '/storage'))
const trimmedOperatorName = vi.hoisted(() => vi.fn(() => ''))
const diagnosticsService = vi.hoisted(() => ({ start: vi.fn(), snapshot: vi.fn(() => ({})) }))
const scanUnreconciledDeletions = vi.hoisted(() => vi.fn(() => []))
const loggerMod = vi.hoisted(() => ({
  flushSync: vi.fn(),
  getLogDir: vi.fn(() => '/logs'),
  getLogPath: vi.fn(() => '/logs/birdbrain.log'),
  logger: { info: vi.fn(() => 'id-1'), warn: vi.fn(() => 'id-2'), error: vi.fn(() => 'id-3') },
  readRecentEntries: vi.fn(() => [])
}))
const buildLogExport = vi.hoisted(() => vi.fn(() => Buffer.from('zip-logs')))
const takeUncleanSession = vi.hoisted(() => vi.fn(() => null))
const buildBugReport = vi.hoisted(() => vi.fn(() => Buffer.from('zip-report')))

vi.mock('@main/services/db/captureRepo', () => captureRepo)
vi.mock('@main/services/settings', () => settings)
vi.mock('@main/services/extensionPath', () => extensionPath)
vi.mock('@main/services/installationId', () => ({ getInstallationId }))
vi.mock('@main/services/storage', () => ({ getStorageRoot }))
vi.mock('@main/services/storageFolderCheck', () => ({ checkStorageFolder, StorageFolderRefusal }))
vi.mock('@main/services/operatorName', () => ({ trimmedOperatorName }))
vi.mock('@main/services/diagnostics', () => ({ diagnosticsService }))
vi.mock('@main/services/deletionReconciliation', () => ({ scanUnreconciledDeletions }))
vi.mock('@main/services/logger', () => loggerMod)
vi.mock('@main/services/logExport', () => ({ buildLogExport }))
vi.mock('@main/services/sessionLog', () => ({ takeUncleanSession }))
vi.mock('@main/services/bugReport', () => ({
  buildBugReport,
  bugReportFilename: () => 'birdbrain-report.zip'
}))

const { systemHandlers } = await import('@main/ipc/systemHandlers')

const caller: IpcCaller = { send: vi.fn() }

describe('systemHandlers', () => {
  let outDir = ''

  function setup(onOperatorNameSet?: () => Promise<void>) {
    const showSaveDialog = vi.fn(async () => ({
      canceled: false,
      filePath: join(outDir, 'export.zip')
    }))
    const showOpenDialog = vi.fn(async () => ({ canceled: false, filePaths: ['/picked'] }))
    const openPath = vi.fn(async () => '')
    const showItemInFolder = vi.fn()
    const updaterService = {
      applySettingsChange: vi.fn(),
      getStatus: vi.fn(() => ({ state: 'idle' as const })),
      check: vi.fn(async () => ({ state: 'idle' as const })),
      download: vi.fn(async () => ({ state: 'idle' as const })),
      install: vi.fn()
    }
    const vpnWarning = {
      status: vi.fn(() => ({ state: 'unknown' as const, network: null })),
      check: vi.fn(() => ({ show: false as const })),
      answer: vi.fn()
    }
    const takeDeepLink = vi.fn(() => 'settings' as const)
    const noteSaves = { reportUnsaved: vi.fn(), answerSave: vi.fn() }
    const handlers = systemHandlers({
      dialog: { showSaveDialog, showOpenDialog },
      shell: { openPath, showItemInFolder },
      getVersion: () => '1.2.3',
      takeDeepLink,
      noteSaves,
      updaterService: updaterService as never,
      vpnWarning: vpnWarning as never,
      onOperatorNameSet
    })
    return {
      showSaveDialog,
      showOpenDialog,
      openPath,
      showItemInFolder,
      updaterService,
      vpnWarning,
      noteSaves,
      handlers
    }
  }

  beforeEach(() => {
    vi.clearAllMocks()
    outDir = mkdtempSync(join(tmpdir(), 'birdbrain-system-ipc-'))
    extensionPath.extensionPathExists.mockReturnValue(true)
    extensionPath.getExtensionPath.mockReturnValue('/ext')
    getStorageRoot.mockReturnValue(outDir)
  })

  afterEach(() => {
    rmSync(outDir, { recursive: true, force: true })
  })

  it('starts diagnosticsService on registration and serves app:getVersion', () => {
    const { handlers } = setup()
    expect(diagnosticsService.start).toHaveBeenCalledTimes(1)
    expect(handlers['app:getVersion'](caller)).toBe('1.2.3')
  })

  it('passes on what the page says about its notes', () => {
    const { handlers, noteSaves } = setup()
    handlers['app:noteUnsaved'](caller, true)
    handlers['app:notesSaved'](caller, 3, false)
    expect(noteSaves.reportUnsaved.mock.calls).toEqual([[true]])
    expect(noteSaves.answerSave.mock.calls).toEqual([[3, false]])
  })

  it('gives the waiting deep link to the window that asks for it', () => {
    const { handlers } = setup()
    expect(handlers['app:takeDeepLink'](caller)).toBe('settings')
  })

  it('updates settings, reconfigures updater, and runs onOperatorNameSet when name becomes set', async () => {
    const onOperatorNameSet = vi.fn(async () => {})
    const { updaterService, handlers } = setup(onOperatorNameSet)
    trimmedOperatorName.mockReturnValueOnce('').mockReturnValueOnce('Alice')
    settings.updateSettings.mockReturnValueOnce({ operatorName: 'Alice' })
    settings.getSettings.mockReturnValueOnce({ operatorName: 'Alice', theme: 'dark' })

    const result = await handlers['settings:update'](caller, { operatorName: 'Alice' })
    expect(updaterService.applySettingsChange).toHaveBeenCalledWith({ operatorName: 'Alice' })
    expect(onOperatorNameSet).toHaveBeenCalledTimes(1)
    expect(result).toEqual({ operatorName: 'Alice', theme: 'dark' })
  })

  it('maps InvalidSettingsError on settings:update to INVALID_SETTINGS', async () => {
    const { handlers } = setup()
    settings.updateSettings.mockImplementationOnce(() => {
      throw new InvalidSettingsError('bad setting')
    })

    await expect(handlers['settings:update'](caller, {})).rejects.toMatchObject({
      code: 'INVALID_SETTINGS'
    })
  })

  describe('the storage folder check (#2338)', () => {
    const refuseOnce = (): void => {
      settings.getSettings.mockReturnValueOnce({ storagePath: outDir })
      checkStorageFolder.mockRejectedValueOnce(
        new StorageFolderRefusal('Harbour: not in the new folder', 'STORAGE_FOLDER_INCOMPLETE')
      )
    }
    const refused = {
      name: 'IpcFailure',
      message: 'Harbour: not in the new folder',
      code: 'STORAGE_FOLDER_INCOMPLETE'
    }

    it('writes nothing when settings:update names a folder that is refused', async () => {
      const { handlers, updaterService } = setup()
      refuseOnce()
      await expect(
        handlers['settings:update'](caller, { storagePath: '/new', theme: 'light' })
      ).rejects.toMatchObject(refused)
      expect(checkStorageFolder).toHaveBeenCalledWith('/new', outDir)
      expect(settings.updateSettings).not.toHaveBeenCalled()
      expect(updaterService.applySettingsChange).not.toHaveBeenCalled()
    })

    it('writes nothing when settings:reset would name a folder that is refused', async () => {
      const { handlers, updaterService } = setup()
      refuseOnce()
      await expect((async () => handlers['settings:reset'](caller))()).rejects.toMatchObject(
        refused
      )
      expect(checkStorageFolder).toHaveBeenCalledWith('/default/captures', outDir)
      expect(settings.resetSettings).not.toHaveBeenCalled()
      expect(updaterService.applySettingsChange).not.toHaveBeenCalled()
    })

    it('holds a folder that passes for the next start, and saves the rest', async () => {
      const { handlers } = setup()
      const folders = { storagePath: outDir, pendingStoragePath: '/new' }
      settings.getSettings.mockReturnValueOnce({ storagePath: outDir })
      settings.setStorageFolders.mockReturnValueOnce({ ...folders, theme: 'light' })
      const update = { storagePath: '/new', theme: 'light' as const }
      expect(await handlers['settings:update'](caller, update)).toEqual({
        ...folders,
        theme: 'light'
      })
      expect(settings.updateSettings).toHaveBeenCalledWith({ theme: 'light' })
      expect(settings.setStorageFolders).toHaveBeenCalledWith(folders)
    })

    it('stores no folder when another part of the update is invalid', async () => {
      const { handlers } = setup()
      settings.getSettings.mockReturnValueOnce({ storagePath: outDir })
      settings.updateSettings.mockImplementationOnce(() => {
        throw new InvalidSettingsError('bad setting')
      })
      await expect(
        handlers['settings:update'](caller, { storagePath: '/new', tsaUrl: 'nope' })
      ).rejects.toMatchObject({ code: 'INVALID_SETTINGS' })
      expect(settings.setStorageFolders).not.toHaveBeenCalled()
    })

    it('resets the other settings and holds the default folder for the next start', async () => {
      const { handlers } = setup()
      settings.getSettings.mockReturnValueOnce({ storagePath: outDir })
      settings.resetSettings.mockReturnValueOnce({})
      await handlers['settings:reset'](caller)
      expect(settings.resetSettings).toHaveBeenCalledWith({
        storagePath: outDir,
        pendingStoragePath: '/default/captures'
      })
    })

    it('checks an empty path as the default folder', async () => {
      const { handlers } = setup()
      settings.getSettings.mockReturnValueOnce({ storagePath: outDir })
      await handlers['settings:update'](caller, { storagePath: '' })
      expect(checkStorageFolder).toHaveBeenCalledWith('/default/captures', outDir)
    })

    it('does not run for an update that names no folder', async () => {
      const { handlers } = setup()
      await handlers['settings:update'](caller, { theme: 'light', storagePath: undefined })
      expect(checkStorageFolder).not.toHaveBeenCalled()
      // Strict: an undefined path would put the default folder back unchecked.
      expect(settings.updateSettings.mock.calls).toStrictEqual([[{ theme: 'light' }]])
      expect(settings.setStorageFolders).not.toHaveBeenCalled()
    })

    it('leaves a path that is not text to the settings check', async () => {
      const { handlers } = setup()
      settings.updateSettings.mockImplementationOnce(() => {
        throw new InvalidSettingsError('bad setting')
      })
      await expect(
        handlers['settings:update'](caller, { storagePath: 7 } as never)
      ).rejects.toMatchObject({ code: 'INVALID_SETTINGS' })
      expect(checkStorageFolder).not.toHaveBeenCalled()
    })

    it('does not report another error as a refusal', async () => {
      const { handlers } = setup()
      settings.getSettings.mockReturnValueOnce({ storagePath: outDir })
      checkStorageFolder.mockRejectedValueOnce(new Error('database is closed'))
      await expect(
        handlers['settings:update'](caller, { storagePath: '/new' })
      ).rejects.not.toBeInstanceOf(IpcFailure)
      expect(settings.updateSettings).not.toHaveBeenCalled()
    })
  })

  it('writes and reveals diagnostic logs and bug reports through the dialog and shell ports', async () => {
    const { showItemInFolder, handlers } = setup()

    const logs = await handlers['diagnostics:exportLogs'](caller)
    expect(logs).toEqual({ path: join(outDir, 'export.zip') })
    expect(loggerMod.flushSync).toHaveBeenCalledTimes(1)
    expect(readFileSync(join(outDir, 'export.zip'), 'utf-8')).toBe('zip-logs')
    expect(showItemInFolder).toHaveBeenCalledWith(join(outDir, 'export.zip'))

    const report = await handlers['diagnostics:createReport'](caller, {
      description: 'bug',
      includeLogs: true
    } as never)
    expect(report).toEqual({ path: join(outDir, 'export.zip') })
    expect(readFileSync(join(outDir, 'export.zip'), 'utf-8')).toBe('zip-report')
  })

  describe('diagnostics:probeStorageRoot', () => {
    it('probes the live root, not the configured one, and leaves nothing behind', async () => {
      const { handlers } = setup()
      settings.getSettings.mockReturnValueOnce({ storagePath: `${outDir}/` })

      expect(await handlers['diagnostics:probeStorageRoot'](caller)).toEqual({
        storageRoot: outDir,
        unusedConfiguredRoot: null,
        writable: true
      })
      expect(readdirSync(outDir)).toEqual([])
    })

    it('reports a configured folder that is not the live one', async () => {
      const { handlers } = setup()
      const configured = join(outDir, 'chosen-later')
      settings.getSettings.mockReturnValueOnce({ storagePath: configured })

      expect(await handlers['diagnostics:probeStorageRoot'](caller)).toEqual({
        storageRoot: outDir,
        unusedConfiguredRoot: configured,
        writable: true
      })
      expect(readdirSync(outDir)).toEqual([])
    })

    // Reset in the Storage tab saves an empty path, which stands for the default folder.
    it('reports no mismatch for an empty configured path', async () => {
      const { handlers } = setup()
      settings.getSettings.mockReturnValueOnce({ storagePath: '' })

      expect(await handlers['diagnostics:probeStorageRoot'](caller)).toMatchObject({
        unusedConfiguredRoot: null
      })
    })

    it('reports storage that is not initialized without throwing', async () => {
      const { handlers } = setup()
      settings.getSettings.mockReturnValueOnce({ storagePath: '/configured' })
      getStorageRoot.mockImplementationOnce(() => {
        throw new Error('Storage not initialized')
      })

      expect(await handlers['diagnostics:probeStorageRoot'](caller)).toEqual({
        storageRoot: '',
        unusedConfiguredRoot: null,
        writable: false,
        error: { name: 'StorageNotInitialized', message: 'Storage is not initialized.' }
      })
    })

    // The bug-report bundle holds the log files, and the error can hold the storage path.
    it('returns a failure to the caller and logs nothing', async () => {
      const { handlers } = setup()
      settings.getSettings.mockReturnValueOnce({ storagePath: '' })
      getStorageRoot.mockReturnValueOnce(join(outDir, 'missing'))

      expect(await handlers['diagnostics:probeStorageRoot'](caller)).toMatchObject({
        writable: false,
        error: { message: expect.stringContaining(join(outDir, 'missing')) }
      })
      expect(loggerMod.logger.info).not.toHaveBeenCalled()
      expect(loggerMod.logger.warn).not.toHaveBeenCalled()
      expect(loggerMod.logger.error).not.toHaveBeenCalled()
    })
  })

  it('validates egress:checkVpnWarning and egress:answerVpnWarning payloads', () => {
    const { vpnWarning, handlers } = setup()

    expect(() =>
      handlers['egress:checkVpnWarning'](caller, { caseId: 'c1' }, 'bad' as never)
    ).toThrow(IpcFailure)

    captureRepo.getCapture.mockReturnValueOnce(undefined)
    try {
      handlers['egress:checkVpnWarning'](caller, { captureId: 'missing' }, 'site')
      expect.unreachable()
    } catch (err) {
      expect(err).toMatchObject({ code: 'NOT_FOUND' })
    }

    handlers['egress:checkVpnWarning'](caller, { caseId: 'c1' }, 'session')
    expect(vpnWarning.check).toHaveBeenCalledWith('c1', 'session')

    handlers['egress:answerVpnWarning'](caller, {
      caseId: 'c1',
      occasion: 'session',
      choice: 'continue'
    })
    expect(vpnWarning.answer).toHaveBeenCalledWith('c1', 'session', 'continue', undefined)
  })
})
