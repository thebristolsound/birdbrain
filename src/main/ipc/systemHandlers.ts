import { existsSync, writeFileSync } from 'fs'
import type { DeepLinkTarget, VpnWarningOccasion } from '@shared/ipc'
import type { BirdbrainSettings } from '@shared/types'
import * as captureRepo from '@main/services/db/captureRepo'
import * as settings from '@main/services/settings'
import { getExtensionPath, extensionPathExists } from '@main/services/extensionPath'
import { getInstallationId } from '@main/services/installationId'
import { getStorageRoot } from '@main/services/storage'
import { trimmedOperatorName } from '@main/services/operatorName'
import type { ClosingWindow, SaveBeforeQuit } from '@main/saveBeforeQuit'
import type { UpdaterService } from '@main/services/updater'
import type { VpnWarningService } from '@main/services/vpnWarning'
import { diagnosticsService } from '@main/services/diagnostics'
import { scanUnreconciledDeletions } from '@main/services/deletionReconciliation'
import { chooseStorageFolder } from '@main/services/pendingStorageFolder'
import { StorageFolderRefusal } from '@main/services/storageFolderCheck'
import { probeLiveStorageRoot } from '@main/services/storageProbe'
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

// Runs before a settings write that names a storage folder (#2338), and gives what to write for
// it. An empty path stands for the default folder.
async function checkedFolders(storagePath: string): Promise<settings.StorageFolders> {
  try {
    return await chooseStorageFolder(storagePath)
  } catch (err) {
    if (err instanceof StorageFolderRefusal) throw new IpcFailure(err.message, err.code)
    throw err
  }
}

export interface SystemPorts {
  dialog: SaveDialog & OpenDialog
  shell: OpenPath & ShowItemInFolder
  getVersion: () => string
  takeDeepLink: () => DeepLinkTarget | null
  noteSaves: Pick<SaveBeforeQuit<ClosingWindow>, 'reportUnsaved' | 'answerSave'>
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
  | 'app:takeDeepLink'
  | 'app:noteUnsaved'
  | 'app:notesSaved'
  | 'diagnostics:get'
  | 'diagnostics:unreconciledDeletions'
  | 'diagnostics:probeStorageRoot'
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
  takeDeepLink,
  noteSaves,
  updaterService,
  vpnWarning,
  onOperatorNameSet
}: SystemPorts): IpcHandlers<SystemChannel> {
  // Diagnostics: start the always-on event-loop sampler with handler
  // registration (idempotent) so stall history predates opening the panel.
  diagnosticsService.start()

  return {
    // Settings
    'settings:get': () => settings.getSettings(),
    'settings:update': async (_, partial) => {
      const { storagePath, ...others } = partial
      const folders = typeof storagePath === 'string' ? await checkedFolders(storagePath) : null
      // A path that is not text stays in, for the settings schema to refuse. An undefined one
      // does not: it would put the default folder back unchecked.
      const edit = folders || storagePath === undefined ? others : partial
      const hadOperatorName = trimmedOperatorName() !== ''
      let updated: BirdbrainSettings
      try {
        updated = settings.updateSettings(edit)
      } catch (err) {
        if (err instanceof settings.InvalidSettingsError) {
          throw new IpcFailure(err.message, 'INVALID_SETTINGS')
        }
        throw err
      }
      if (folders) updated = settings.setStorageFolders(folders)
      // A channel switch or auto-check toggle must reconfigure the live updater.
      updaterService.applySettingsChange(partial)
      // Await the backfill attempt before answering so refetches see its completed writes.
      // Trusted-time retries start in the background and may finish after the answer.
      if (!hadOperatorName && trimmedOperatorName() !== '') {
        await onOperatorNameSet?.()
        // The renderer writes each answer over its whole settings cache, so a save that landed
        // during the wait must not be undone by values read before it (#2264).
        return settings.getSettings()
      }
      return updated
    },
    'settings:reset': async () => {
      const folders = await checkedFolders(settings.getDefaultSettings().storagePath)
      const reset = settings.resetSettings(folders)
      // Reset reverts the channel + auto-check policy, so reconfigure the updater.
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

    // Extension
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

    // App
    'app:getVersion': () => getVersion(),
    'app:takeDeepLink': () => takeDeepLink(),
    'app:noteUnsaved': (_, unsaved) => noteSaves.reportUnsaved(unsaved),
    'app:notesSaved': (_, requestId, saved) => noteSaves.answerSave(requestId, saved),

    'diagnostics:get': () => diagnosticsService.snapshot(),
    // On demand only — see the channel's comment in shared/ipc.ts for why this is
    // not part of the polled snapshot (#622).
    'diagnostics:unreconciledDeletions': () => scanUnreconciledDeletions(),
    // On demand only, like the scan above. The renderer supplies no path (#1184).
    'diagnostics:probeStorageRoot': () => probeLiveStorageRoot(settings.getSettings().storagePath),
    // Renderer-side failures join the same durable log as main-process ones.
    // Everything crossing this boundary is untrusted: the renderer holds page
    // titles, case names and URLs, and a compile-time union does not survive an
    // IPC hop. Re-validate every field against the same allowlists here, and
    // drop anything unrecognised rather than coercing it into the log.
    //
    // `payload` is typed by the contract, but that type describes what a WELL-
    // BEHAVED renderer sends — a compromised or buggy one can send anything, so
    // every field below is still re-checked at runtime.
    'diagnostics:log': (_, payload) => {
      const level = payload?.level === 'error' || payload?.level === 'warn' ? payload.level : 'info'
      if (!isLogCode(payload?.code)) return ''

      // context(), NOT a hand-rolled ident() loop. ident() is the generic
      // identifier rule; the per-key CONTEXT_FORMATS table inside logSafe is the
      // real gate. A renderer payload of { caseId: 'OperationBlackbird' } passes
      // ident() but fails caseId's uuid format — and the renderer is precisely
      // where case names live, so this is the boundary that most needs the
      // stricter check. In a packaged build the offending value records as
      // [invalid] and the rest of the entry survives.
      let ctx: LogContext = {}
      try {
        ctx = context((payload.context ?? {}) as Record<string, LogValue>)
      } catch {
        // Development-mode rejection: drop the context, keep the entry. A bad
        // renderer payload must not take down the IPC handler.
      }

      // Source is not taken from the payload at all. Every entry that arrives
      // through this channel came from the renderer by definition, and the code
      // already says which subsystem failed.
      //
      // The error is passed pre-structured, NOT as a bare string. logger routes
      // its `err` argument through sanitizeError, which maps every non-Error
      // value to UnknownError — so handing it the validated name would erase the
      // very classification we just validated, and every renderer query,
      // mutation and render failure would land on disk as UnknownError.
      const name = errorName(payload.error)
      return logger[level](
        'renderer',
        payload.code,
        ctx,
        name === undefined ? undefined : new ValidatedError({ name, code: null, stack: null })
      )
    },
    // The Log tab needs what already happened, not just what happens next —
    // see Task 12. Reads the tail of the current log file only; the rotated
    // backup is for the bug-report bundle, not the live viewer.
    //
    // `limit` is typed `number` by the contract and still range-checked: the
    // contract constrains the renderer's compile, not the value on the wire.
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
    // Storage root is opened on its own channel, like the log above, rather than
    // through shell:openPath. The reveal allowlist models per-export files this
    // process just wrote; the root is a long-lived, operator-configurable
    // directory, and admitting it there would either widen that control or
    // silently rot under FIFO eviction (#363). The renderer supplies no path —
    // the live root is read here, so it follows initStorage() and never goes stale.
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
    // Zero network egress: the bundle is written only to a path the operator
    // picks via a native save dialog, then revealed in their file manager.
    // Nothing here ever leaves the machine.
    'diagnostics:createReport': async (_, input) => {
      const { canceled, filePath } = await dialog.showSaveDialog({
        title: 'Save diagnostic report',
        defaultPath: bugReportFilename(new Date()),
        filters: [{ name: 'Zip archive', extensions: ['zip'] }]
      })
      if (canceled || !filePath) return null
      // Load-bearing: without this, entries describing the very failure being
      // reported may still be sitting in the logger's write buffer.
      flushSync()
      writeFileSync(filePath, buildBugReport(input))
      shell.showItemInFolder(filePath)
      return { path: filePath }
    },

    // Updates (update delivery)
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
      // `in` throws a TypeError on a primitive, so one gets the typed refusal here instead.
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
