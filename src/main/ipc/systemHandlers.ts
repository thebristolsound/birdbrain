import { existsSync, writeFileSync } from 'fs'
import type { VpnWarningOccasion } from '@shared/ipc'
import type { BirdbrainSettings } from '@shared/types'
import * as captureRepo from '@main/services/db/captureRepo'
import * as settings from '@main/services/settings'
import { getExtensionPath, extensionPathExists } from '@main/services/extensionPath'
import { getInstallationId } from '@main/services/installationId'
import { getStorageRoot } from '@main/services/storage'
import { trimmedOperatorName } from '@main/services/operatorName'
import type { UpdaterService } from '@main/services/updater'
import type { VpnWarningService } from '@main/services/vpnWarning'
import { diagnosticsService } from '@main/services/diagnostics'
import { scanUnreconciledDeletions } from '@main/services/deletionReconciliation'
import { flushSync, getLogDir, getLogPath, logger, readRecentEntries } from '@main/services/logger'
import { buildLogExport } from '@main/services/logExport'
import { takeUncleanSession } from '@main/services/sessionLog'
import { buildBugReport, bugReportFilename } from '@main/services/bugReport'
import { ValidatedError, context, errorName, isLogCode } from '@main/services/logSafe'
import type { LogContext, LogValue } from '@main/services/logSafe'
import { IpcFailure } from '@main/ipcWrap'
import type { IpcHandlers } from '@main/ipc/handlers'
import type { OpenDialog, OpenPath, SaveDialog, ShowItemInFolder } from '@main/ipc/ports'

function isVpnWarningOccasion(value: unknown): value is VpnWarningOccasion {
  return value === 'site' || value === 'session'
}

export interface SystemPorts {
  dialog: SaveDialog & OpenDialog
  shell: OpenPath & ShowItemInFolder
  getVersion: () => string
  updaterService: Pick<
    UpdaterService,
    'applySettingsChange' | 'getStatus' | 'check' | 'download' | 'install'
  >
  vpnWarning: Pick<VpnWarningService, 'status' | 'check' | 'answer'>
  onOperatorNameSet?: () => Promise<void> | void
}

type SystemChannel =
  | 'settings:get'
  | 'settings:update'
  | 'settings:reset'
  | 'settings:getIdentity'
  | 'settings:chooseStoragePath'
  | 'extension:path'
  | 'extension:openFolder'
  | 'app:getVersion'
  | 'diagnostics:get'
  | 'diagnostics:unreconciledDeletions'
  | 'diagnostics:log'
  | 'diagnostics:recent'
  | 'diagnostics:revealLog'
  | 'diagnostics:exportLogs'
  | 'diagnostics:openStorageRoot'
  | 'diagnostics:lastSession'
  | 'diagnostics:createReport'
  | 'updates:getStatus'
  | 'updates:check'
  | 'updates:download'
  | 'updates:install'
  | 'egress:vpnStatus'
  | 'egress:checkVpnWarning'
  | 'egress:answerVpnWarning'

export function systemHandlers({
  dialog,
  shell,
  getVersion,
  updaterService,
  vpnWarning,
  onOperatorNameSet
}: SystemPorts): IpcHandlers<SystemChannel> {
  // Start the always-on event-loop sampler with handler registration (idempotent)
  // so stall history predates opening the panel.
  diagnosticsService.start()

  return {
    'settings:get': () => settings.getSettings(),
    'settings:update': async (_, partial) => {
      const hadOperatorName = trimmedOperatorName() !== ''
      let updated: BirdbrainSettings
      try {
        updated = settings.updateSettings(partial)
      } catch (err) {
        if (err instanceof settings.InvalidSettingsError) {
          throw new IpcFailure(err.message, 'INVALID_SETTINGS')
        }
        throw err
      }
      // A channel switch or auto-check toggle must reconfigure the live updater.
      updaterService.applySettingsChange(partial)
      // Await the backfill attempt before answering so refetches see its completed writes.
      if (!hadOperatorName && trimmedOperatorName() !== '') {
        await onOperatorNameSet?.()
        // A save that landed during the wait must not be undone by values read before it (#2264).
        return settings.getSettings()
      }
      return updated
    },
    'settings:reset': () => {
      const reset = settings.resetSettings()
      updaterService.applySettingsChange(reset)
      return reset
    },
    'settings:getIdentity': () => {
      const s = settings.getSettings()
      return {
        installationId: getInstallationId(),
        operatorName: s.operatorName ?? '',
        operatorRole: s.operatorRole ?? '',
        operatorOrganization: s.operatorOrganization ?? ''
      }
    },
    'settings:chooseStoragePath': async () => {
      const result = await dialog.showOpenDialog({
        properties: ['openDirectory'],
        title: 'Choose Storage Location'
      })
      if (result.canceled || result.filePaths.length === 0) return null
      return result.filePaths[0]
    },

    'extension:path': () => {
      if (!extensionPathExists()) {
        throw new IpcFailure('Extension directory not found', 'EXT_NOT_FOUND')
      }
      return getExtensionPath()
    },
    'extension:openFolder': async () => {
      const extPath = getExtensionPath()
      if (!extensionPathExists()) {
        throw new IpcFailure('Extension directory not found', 'EXT_NOT_FOUND')
      }
      const openError = await shell.openPath(extPath)
      if (openError) {
        throw new IpcFailure(openError, 'OPEN_PATH_FAILED')
      }
    },

    'app:getVersion': () => getVersion(),

    'diagnostics:get': () => diagnosticsService.snapshot(),
    'diagnostics:unreconciledDeletions': () => scanUnreconciledDeletions(),
    // Renderer-side failures join the same durable log as main-process ones.
    // Re-validate every field against the allowlists here.
    'diagnostics:log': (_, payload) => {
      const level = payload?.level === 'error' || payload?.level === 'warn' ? payload.level : 'info'
      if (!isLogCode(payload?.code)) return ''

      let ctx: LogContext = {}
      try {
        ctx = context((payload.context ?? {}) as Record<string, LogValue>)
      } catch {
        // Development-mode rejection: drop the context, keep the entry.
      }

      const name = errorName(payload.error)
      return logger[level](
        'renderer',
        payload.code,
        ctx,
        name === undefined ? undefined : new ValidatedError({ name, code: null, stack: null })
      )
    },
    'diagnostics:recent': (_, limit) => {
      const max = typeof limit === 'number' && limit > 0 && limit <= 500 ? Math.floor(limit) : 200
      return readRecentEntries(max)
    },
    'diagnostics:revealLog': () => {
      const path = getLogPath()
      if (path) shell.showItemInFolder(path)
    },
    'diagnostics:exportLogs': async () => {
      const { canceled, filePath } = await dialog.showSaveDialog({
        title: 'Export logs',
        defaultPath: 'birdbrain-logs.zip',
        filters: [{ name: 'Zip archive', extensions: ['zip'] }]
      })
      if (canceled || !filePath) return null
      flushSync()
      writeFileSync(filePath, buildLogExport(getLogDir()))
      shell.showItemInFolder(filePath)
      return { path: filePath }
    },
    'diagnostics:openStorageRoot': async () => {
      let root: string
      try {
        root = getStorageRoot()
      } catch {
        throw new IpcFailure('Storage not initialised', 'STORAGE_NOT_INITIALISED')
      }
      if (!existsSync(root)) throw new IpcFailure('Storage folder not found', 'NOT_FOUND')
      const openError = await shell.openPath(root)
      if (openError) throw new IpcFailure(openError, 'OPEN_PATH_FAILED')
    },
    'diagnostics:lastSession': () => takeUncleanSession(getLogDir()),
    'diagnostics:createReport': async (_, input) => {
      const { canceled, filePath } = await dialog.showSaveDialog({
        title: 'Save diagnostic report',
        defaultPath: bugReportFilename(new Date()),
        filters: [{ name: 'Zip archive', extensions: ['zip'] }]
      })
      if (canceled || !filePath) return null
      flushSync()
      writeFileSync(filePath, buildBugReport(input))
      shell.showItemInFolder(filePath)
      return { path: filePath }
    },

    'updates:getStatus': () => updaterService.getStatus(),
    'updates:check': () => updaterService.check(),
    'updates:download': () => updaterService.download(),
    'updates:install': () => updaterService.install(),

    // The VPN check (ADR-0032). Nothing it finds is written to a Manifest Entry or a row.
    'egress:vpnStatus': () => vpnWarning.status(),
    'egress:checkVpnWarning': (_, target, occasion) => {
      if (!isVpnWarningOccasion(occasion)) {
        throw new IpcFailure('Invalid VPN warning occasion', 'INVALID_VPN_WARNING')
      }
      if (typeof target !== 'object' || target === null) {
        throw new IpcFailure('Invalid VPN warning target', 'INVALID_VPN_WARNING')
      }
      if ('captureId' in target && typeof target.captureId === 'string') {
        const capture = captureRepo.getCapture(target.captureId)
        if (!capture) throw new IpcFailure('Capture not found', 'NOT_FOUND')
        return vpnWarning.check(capture.caseId, occasion)
      }
      if ('caseId' in target && typeof target.caseId === 'string') {
        return vpnWarning.check(target.caseId, occasion)
      }
      throw new IpcFailure('Invalid VPN warning target', 'INVALID_VPN_WARNING')
    },
    'egress:answerVpnWarning': (_, answer) => {
      const choice = answer?.choice
      if (
        typeof answer?.caseId !== 'string' ||
        !isVpnWarningOccasion(answer.occasion) ||
        (choice !== 'continue' && choice !== 'mute-network') ||
        (answer.network !== undefined && typeof answer.network !== 'string')
      ) {
        throw new IpcFailure('Invalid VPN warning answer', 'INVALID_VPN_WARNING')
      }
      vpnWarning.answer(answer.caseId, answer.occasion, choice, answer.network)
    }
  }
}
