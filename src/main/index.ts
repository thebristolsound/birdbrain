// `session` is aliased because the whenReady block below binds a local `session` to
// the sessionLog record, which would shadow it there.
import {
  app,
  BrowserWindow,
  dialog,
  globalShortcut,
  ipcMain,
  nativeTheme,
  powerMonitor,
  safeStorage,
  shell,
  session as electronSession,
  webContents as electronWebContents,
  webFrameMain
} from 'electron'
import { spawn } from 'child_process'
import { availableParallelism } from 'os'
import { join, resolve } from 'path'
import { is } from '@electron-toolkit/utils'
import { initDatabase, closeDatabase } from '@main/services/db/core'
import { PreMigrationSnapshotError } from '@main/services/db/dbSnapshots'
import {
  createUnreadableDatabaseRecovery,
  keepLogBeforeBuild,
  startupDatabaseState,
  startupRecoveryFailure,
  type RecoveryLaunch
} from '@main/services/db/dbStartupRecovery'
import { dbRecoveryHandlers } from '@main/ipc/dbRecoveryHandlers'
import { registerHandlers } from '@main/ipc/handlers'
import { initStorage } from '@main/services/storage'
import { seedDemoCaseIfNeeded } from '@main/services/demoCase'
import { openPendingStorageFolder } from '@main/services/pendingStorageFolder'
import { sweepPipelineSelfTestResidue } from '@main/services/pipelineSelfTest'
import {
  extensionPathExists,
  getExtensionPath,
  syncPackagedExtension
} from '@main/services/extensionPath'
import {
  CaptureServerBindError,
  startCaptureServer,
  stopCaptureServer,
  setMainWindow,
  startExtensionConnectionCheck,
  stopExtensionConnectionCheck
} from '@main/services/captureServer'
import { registerIpcHandlers } from '@main/ipcHandlers'
import { resolveToolVersion } from '@main/services/toolVersion'
import { getCapture } from '@main/services/db/captureRepo'
import { resolveWindowSize, MIN_WINDOW_SIZE } from '@main/windowSize'
import { CAPTURE_SERVER_PORT_OVERRIDE, resolveCaptureServerPort } from '@main/captureServerPort'
import { revealWhenReady } from '@main/windowReveal'
import {
  createMainWindowFocus,
  restartArguments,
  runningAppImage,
  START_AFTER_EXIT
} from '@main/focusOrCreateWindow'
import { createSaveBeforeQuit, type UnsavedChoice } from '@main/saveBeforeQuit'
import {
  allowWebviewPermission,
  decideWebviewAttach,
  decideFrameNavigation,
  decideWebviewDownload,
  decideWebviewNavigation,
  decideWebviewRequest,
  resolveAttachPartition,
  sanitizeWebviewPreferences,
  webviewPolicyFor,
  MHTML_PARTITION,
  WAYBACK_PARTITION,
  WEBVIEW_PARTITIONS
} from '@main/webviewPolicy'
import { forwardGuestMouseDown } from '@main/guestMouseDown'
import { forwardGuestCopyUrl } from '@main/guestCopyUrl'
import { forwardGuestFindPins } from '@main/guestFindPins'
import {
  allowCallStacksOnAppPages,
  appPageLocations,
  type AppPageLocations,
  watchGuestsForHangs,
  watchMainWindowForHangs
} from '@main/windowHang'
import { createBlockedRequestCounter } from '@main/webviewBlockedRequests'
import { createAttachedUrlRegistry } from '@main/webviewAttachedUrls'
import { storageRootUrl } from '@main/storageRootUrl'
import { initSettings, getSettings, onEgressChange, onThemeChange } from '@main/services/settings'
import {
  clearSpellingLanguages,
  createRoutedSession,
  currentEgress,
  disableDnsPrefetch,
  webRtcPolicyFor,
  type RoutedSession
} from '@main/services/egress'
import { createVpnWarningService } from '@main/services/vpnWarning'
import {
  popOutBackgroundColor,
  popOutTitleBarOverlay,
  popOutWindowOptions,
  recoveryTitleBarOverlay,
  recoveryWindowOptions,
  titleBarOptions,
  titleBarOverlay,
  windowBackgroundColor
} from '@main/windowChrome'
import { initInstallationId, getInstallationId } from '@main/services/installationId'
import { createOsKeyStore } from '@main/services/osKeyStore'
import { initSigningKey, SigningKeyUnacknowledgedError } from '@main/services/signingKey'
import { initServerToken } from '@main/services/serverToken'
import {
  createPairingService,
  pairingFileStore,
  PAIRINGS_FILENAME
} from '@main/services/companionPairing'
import { createCaptureLifecycle } from '@main/services/captureLifecycle'
import { createExtractionProcess } from '@main/services/extraction/processClient'
import { createMhtmlPartsProcess } from '@main/services/mhtmlPartsClient'
import { createExifReader } from '@main/services/exifReader/processClient'
import { createPdfReader } from '@main/services/pdfReader/processClient'
import { SharingService } from '@main/services/sharing/sharingService'
import { startIrohTransport } from '@main/services/sharing/irohTransport'
import {
  E2E_SHARING_BRIDGE_SWITCH,
  sharingBridgeDirectory,
  startLoopbackTransport
} from '@main/services/sharing/loopbackTransport'
import {
  E2E_SHARING_OFF_SWITCH,
  createSyncService,
  sharingSwitchedOff,
  type SyncService
} from '@main/services/sharing/syncService'
import { createTimestampWorker } from '@main/services/timestampWorker'
import { runExhibitBackfill, runHeldSigningWork } from '@main/services/exhibitBackfill'
import { runImportedPathRepair } from '@main/services/importedPathRepair'
import { emptyUnsharedDeletedPinText, writeOwnPinNotes } from '@main/services/annotations'
import { createSelectorLifecycle } from '@main/services/selectorLifecycle'
import { createRecaptureService } from '@main/services/recapture'
import { resolveBackgroundWorkers } from '@main/services/backgroundJobPool'
import { createSessionService } from '@main/services/session'
import {
  createLaunchedBrowserService,
  type LaunchedBrowserService
} from '@main/services/launchedBrowser/service'
import { sweepLaunchedBrowsersAtStartup } from '@main/services/launchedBrowser/profiles'
import { createUpdaterService, type UpdaterService } from '@main/services/updater'
import { renderPageInHiddenWindow } from '@main/services/backgroundRenderer'
import { DEEP_LINK_SCHEME, parseDeepLink, findDeepLinkInArgv } from '@main/services/deepLink'
import {
  flushSync,
  initLogger,
  logger,
  disposeLogger,
  setMainWindow as setLoggerWindow
} from '@main/services/logger'
import { code, ident, tag } from '@main/services/logSafe'
import { detectInstallFormat } from '@main/services/diagnostics'
import {
  markCleanExit,
  markCrashed,
  recordRefusedLaunch,
  startSession
} from '@main/services/sessionLog'
import {
  IPC_CHANNELS,
  type DeepLinkTarget,
  type IpcEventChannel,
  type IpcEventContract,
  type SelectorRematchedEvent
} from '@shared/ipc'
import type { CaptureEvent, EgressSetting } from '@shared/types'
import { sendEvent } from '@main/ipcWrap'

let mainWindow: BrowserWindow | null = null
// Birdbrain's own windows, the ones that load its preload. The session, extension and launched
// browser events go to each of them; the hidden windows a recapture or a PDF export renders in
// get none.
const appWindows = new Set<BrowserWindow>()

// One listener per live window; the previous window's is dropped on recreate (macOS).
let windowThemeWatcher: (() => void) | null = null
// The window recoverUnreadableDatabase opens, while it is open.
let databaseRecoveryWindow: BrowserWindow | null = null
// From the first to the second, a relaunch, a deep link or the macOS dock click may open a main
// window. The second is when the quit began, on performance.now()'s clock.
let startupFinished = false
let quitBeganAt: number | null = null
const LAUNCHER_ANSWER_MS = 200
// How long a window may take to close in a quit before it is destroyed.
const QUIT_CLOSE_MS = 2000
// Update-delivery service; disposed on quit.
let updaterService: UpdaterService | null = null
// Data extraction's utility process (#598). Forked on the first extraction,
// not here, since utilityProcess.fork needs the app to be ready; stopped on quit.
const extractionProcess = createExtractionProcess({ entryPath: join(__dirname, 'extraction.js') })
// The MHTML Parts tab's reads (#2183), each in a process of its own; those running stop on quit.
const mhtmlPartsProcess = createMhtmlPartsProcess({ entryPath: join(__dirname, 'mhtmlParts.js') })
// The PDF tab's reads (#1190), each in a process of its own; those running stop on quit.
const pdfReader = createPdfReader({ entryPath: join(__dirname, 'pdfReader.js') })
// The same for its earlier versions and packed files (#1191), in a queue of their own: a slow one
// holds up neither the text of the next PDF nor a commit, which waits for the reading above.
const pdfHistoryReader = createPdfReader({ entryPath: join(__dirname, 'pdfReader.js') })
// The EXIF reads of the Properties tab (#47), each in a process of its own; those running stop on
// quit.
const exifReader = createExifReader({ entryPath: join(__dirname, 'exifReader.js') })
// The sharing service, closed on quit so a listening transport does not
// outlive the window.
let sharingService: SharingService | null = null
// When Shared Case sessions run (#1881); owns the sharing transport's
// lifetime, so stopping it on quit closes the transport.
let syncService: SyncService | null = null
// The launched browser (#1831), killed on quit.
let launchedBrowserService: LaunchedBrowserService | null = null
// The Capture Session panel in a window of its own (`1g`), or null while it is docked.
let popOutWindow: BrowserWindow | null = null

function sendToAppWindows<C extends IpcEventChannel>(
  channel: C,
  payload: IpcEventContract[C]
): void {
  for (const win of appWindows) {
    if (!win.isDestroyed()) sendEvent(win.webContents, channel, payload)
  }
}

function sessionLogDir(): string {
  return join(process.env.BIRDBRAIN_USER_DATA || app.getPath('userData'), 'logs')
}

function appPages(): AppPageLocations {
  return appPageLocations({
    dev: is.dev,
    devServerUrl: process.env['ELECTRON_RENDERER_URL'],
    appPath: app.getAppPath(),
    rendererDir: join(__dirname, '../renderer')
  })
}
const hangLog = { warn: logger.warn, flushSync }

// Registered before whenReady so a failure during startup is still captured.
// logger.* is a no-op until initLogger runs, which is safe by construction.
process.on('uncaughtException', (err) => {
  logger.error('app', 'app.uncaught_exception', undefined, err)
  flushSync()
  // The leftover lock alone no longer raises the prompt (End task leaves one
  // too), so the crash has to say so itself.
  markCrashed(sessionLogDir())
  dialog.showErrorBox(
    'Birdbrain encountered a fatal error',
    'The app must close. If a diagnostic log could be saved, you can attach it to a bug report from Settings → Diagnostics after restarting.'
  )
  // app.exit, NOT app.quit — and this is load-bearing, not a style choice.
  // app.quit() emits 'before-quit', which calls markCleanExit() and deletes
  // session.lock. A fatal crash would then look identical to a normal quit on
  // the next launch and the recovery prompt would never appear. app.exit()
  // skips the lifecycle events, leaving the lock in place, which is exactly
  // the signal the next launch needs.
  app.exit(1)
})

process.on('unhandledRejection', (reason) => {
  logger.error('app', 'app.unhandled_rejection', undefined, reason)
  flushSync()
})

app.on('render-process-gone', (_event, contents, details) => {
  // 'clean-exit' and 'killed' are ordinary shutdown paths. Classify BEFORE
  // logging, not after: Task 12b toasts every main-process error, so logging
  // these at error level would tell a tester "The window stopped responding"
  // during a normal quit. They are still recorded, at info, because knowing
  // the renderer went away is useful context around a nearby failure.
  const ordinary = details.reason === 'clean-exit' || details.reason === 'killed'
  const level = ordinary ? 'info' : 'error'
  logger[level]('app', 'app.render_process_gone', {
    reason: tag(details.reason, 'renderGoneReason'),
    exitCode: details.exitCode
  })
  flushSync()

  // Logging alone leaves the tester staring at a dead window until they
  // restart the app by hand.
  if (ordinary) return

  const win = BrowserWindow.fromWebContents(contents)
  if (!win || win.isDestroyed()) return

  // Only the visible main window gets a recovery dialog. renderPageInHiddenWindow
  // creates a `show: false` offscreen window per background recapture, and a
  // hostile or memory-heavy captured page crashing that renderer is a recapture
  // failure, not an application crash: the dialog would be parented to a window
  // the tester cannot see, and 'Reload' would reload the capture rather than the
  // UI. The recapture lifecycle owns those failures. The entry is still logged
  // above either way.
  if (win !== mainWindow) return

  const { response } = dialog.showMessageBoxSync
    ? {
        response: dialog.showMessageBoxSync(win, {
          type: 'error',
          buttons: ['Reload', 'Ignore'],
          defaultId: 0,
          title: 'Birdbrain stopped responding',
          message: 'The window crashed. Try reloading it. Stored Captures are unaffected.'
        })
      }
    : { response: 1 }

  if (response === 0) win.reload()
})

app.on('child-process-gone', (_event, details) => {
  // Same ordinary-exit classification as render-process-gone above, and for
  // the same reason: both events draw from PROCESS_GONE_REASONS, and
  // mainLogBridge turns every main-process error into a toast carrying a
  // 'Report this' action. A GPU or utility helper shutting down cleanly during
  // a normal quit would otherwise be presented to the tester as a failure
  // worth reporting. Still recorded at info — knowing a helper went away is
  // useful context around a nearby real failure.
  const ordinary = details.reason === 'clean-exit' || details.reason === 'killed'
  const level = ordinary ? 'info' : 'error'
  // tag(), NOT ident(): Electron's child-process type labels contain spaces
  // ('Pepper Plugin', 'Sandbox helper'), which ident() rejects — and a
  // rejection throws outside production, escalating a child-process failure
  // into a fatal main-process exception from inside the crash handler itself.
  logger[level]('app', 'app.child_process_gone', {
    processType: tag(details.type, 'childProcessType'),
    reason: tag(details.reason, 'childGoneReason'),
    exitCode: details.exitCode
  })
  flushSync()
})

// Once per process, not once per window. `fromPartition` returns the same
// long-lived Session for a given name, and `will-download` is an emitter
// subscription rather than a setter — so a second createWindow() (the macOS
// `activate` path) would stack a duplicate listener on a Session that is
// already hardened.
let webviewSessionsHardened = false
// What the request filter below refused, per partition and per guest (#898).
const blockedRequests = createBlockedRequestCounter()
// The src each guest was admitted on, which its request filter admits (#896).
const attachedUrls = createAttachedUrlRegistry()

// Gates the Wayback partition on the Egress; set at startup, before any window.
let waybackRoute: RoutedSession | null = null

// Denies permissions, downloads and off-allow-list requests on every partition a
// webview may run on. Runs before the window exists, so no guest can attach ahead
// of its own session's handlers. Both permission handlers are set: a request
// handler alone leaves the synchronous check path (which Chromium consults for
// already-granted permissions) at its default.
function hardenWebviewSessions(): void {
  if (webviewSessionsHardened) return
  webviewSessionsHardened = true
  for (const partition of WEBVIEW_PARTITIONS) {
    const guestSession = electronSession.fromPartition(partition)
    guestSession.setPermissionRequestHandler((_contents, permission, callback) => {
      callback(allowWebviewPermission(partition, permission))
    })
    guestSession.setPermissionCheckHandler((_contents, permission) =>
      allowWebviewPermission(partition, permission)
    )
    // Through the policy rather than an inline preventDefault: the decision is
    // the module's to make, and a hardcoded call here would leave the download
    // known-answer test answering about a function the app never runs.
    guestSession.on('will-download', (event) => {
      if (decideWebviewDownload() === 'block') event.preventDefault()
    })
    // Every request the guest issues, not only the navigations `will-navigate`
    // sees (#886, #810, ADR-0068). No filter argument, so subresources are in scope: that
    // is the whole gap, since an <img>, a font or a fetch from script raises no
    // navigation event. Denials are deliberately not logged one by one — one replay
    // page can issue hundreds and the fact worth keeping is the allow-list, which is
    // written down in webviewPolicy.ts rather than inferred from a log. What the
    // allow-list refuses is counted instead, after the answer is given (#898):
    // webviewBlockedRequests.ts says which counts leave it and how often. A cancel
    // while the Wayback route is not ready is not the allow-list's, and is not counted.
    guestSession.webRequest.onBeforeRequest((details, callback) => {
      const unrouted = partition === WAYBACK_PARTITION && waybackRoute?.allowsRequests() === false
      const attachedUrl = attachedUrls.urlOf(details.webContentsId)
      const refused =
        !unrouted && decideWebviewRequest({ partition, url: details.url, attachedUrl }) === 'block'
      callback({ cancel: unrouted || refused })
      if (refused) blockedRequests.record(partition, details)
    })
  }
}

// Which of our partitions this guest is running on, identified by its Session —
// `fromPartition` returns the same instance for the same name, so this is an
// identity test rather than a string the guest could have influenced after attach.
function webviewPartitionOf(contents: Electron.WebContents): string | null {
  for (const partition of WEBVIEW_PARTITIONS) {
    if (contents.session === electronSession.fromPartition(partition)) return partition
  }
  return null
}

function createWindow(): BrowserWindow {
  hardenWebviewSessions()
  const { width, height } = resolveWindowSize(process.env.BIRDBRAIN_WINDOW_SIZE, !app.isPackaged)
  const win = new BrowserWindow({
    width,
    height,
    minWidth: MIN_WINDOW_SIZE.width,
    minHeight: MIN_WINDOW_SIZE.height,
    show: false,
    title: 'Birdbrain',
    backgroundColor: windowBackgroundColor(getSettings().theme),
    ...titleBarOptions(getSettings().theme),
    ...(process.platform === 'linux' || process.platform === 'win32'
      ? { icon: join(__dirname, '../../resources/icon.png') }
      : {}),
    webPreferences: {
      preload: join(__dirname, '../preload/index.js'),
      sandbox: true,
      contextIsolation: true,
      nodeIntegration: false,
      webviewTag: true
    }
  })

  mainWindow = win
  appWindows.add(win)

  const pages = appPages()
  watchMainWindowForHangs(win, hangLog, pages.stackRoots)

  // Not a bare ready-to-show handler: that event can never fire under Wayland on
  // Electron 38+, which strands the window hidden forever (#643).
  revealWhenReady(win)

  win.on('close', (event) => {
    if (!saveBeforeQuit.closeRequested(win)) event.preventDefault()
  })
  // Windows only, where a session that ends sends no before-quit. The first event asks whether the
  // session may end, and another program can still refuse.
  win.on('query-session-end', () => saveBeforeQuit.saveNow())
  win.on('session-end', () => saveBeforeQuit.quitUnattended())

  win.on('closed', () => {
    appWindows.delete(win)
    if (mainWindow === win) {
      mainWindow = null
      // Left open, the pop-out would keep 'window-all-closed' from firing.
      dockPopOut()
    }
  })

  // Recolour the native window controls when the renderer switches theme, so the
  // overlay never shows the old theme's bar colour beside the new one.
  windowThemeWatcher?.()
  windowThemeWatcher = onThemeChange((theme) => {
    if (win.isDestroyed()) return
    win.setBackgroundColor(windowBackgroundColor(theme))
    const overlay = titleBarOverlay(theme)
    if (overlay) win.setTitleBarOverlay(overlay)
  })

  // A reload starts a renderer that has to ask for its deep link again.
  win.webContents.on('did-navigate', () => {
    mainWindowFocus.rendererReplaced(win)
    saveBeforeQuit.rendererReplaced(win)
  })
  win.webContents.on('render-process-gone', () => saveBeforeQuit.rendererReplaced(win))

  // Nothing attaches as a guest without a partition this app recognises and a `src`
  // inside that partition's allow-list (or, for an evidence viewer, inside the storage
  // root), and every guest gets its webPreferences rewritten on the way in — the
  // renderer's attributes are a request, not the setting. Electron reads the object it
  // handed us, so the sanitizer mutates. The admitted src is recorded for the guest
  // Electron creates next: its request filter admits that URL and no other `file:` URL
  // (#896).
  win.webContents.on('will-attach-webview', (event, webPreferences, params) => {
    const partition = resolveAttachPartition(
      params as unknown as Record<string, unknown>,
      webPreferences as unknown as Record<string, unknown>
    )
    const decision = decideWebviewAttach({
      partition,
      src: params.src,
      storageRootUrl: storageRootUrl()
    })
    attachedUrls.attaching(decision.allowed ? params.src : null)
    if (!decision.allowed) {
      // Code only, no context: the refusal reason is one of two closed values and
      // neither is worth a new entry in the log context-key allowlist.
      logger.warn('app', 'app.webview_attach_refused')
      event.preventDefault()
      return
    }
    sanitizeWebviewPreferences(
      webPreferences as unknown as Record<string, unknown>,
      decision.policy
    )
  })

  win.webContents.setWindowOpenHandler((details) => {
    try {
      const parsed = new URL(details.url)
      if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
        shell.openExternal(details.url)
      }
    } catch {
      // ignore invalid URLs
    }
    return { action: 'deny' }
  })

  const { mainPage } = pages
  if ('url' in mainPage) {
    win.loadURL(mainPage.url)
  } else {
    win.loadFile(mainPage.file)
  }

  return win
}

function popOutIsOpen(): boolean {
  return popOutWindow !== null && !popOutWindow.isDestroyed()
}

function announcePopOut(): void {
  sendToAppWindows(IPC_CHANNELS.LAUNCHED_BROWSER_POP_OUT_CHANGED, { poppedOut: popOutIsOpen() })
}

// The panel's window loads the main window's preload and the app's own page, so it holds the
// same trust and the IPC handlers do not ask which window called them. It loads nothing else: it
// opens no window, navigates nowhere, and has no webview tag.
function openPopOut(): boolean {
  if (popOutWindow && !popOutWindow.isDestroyed()) {
    popOutWindow.show()
    return true
  }
  const win = new BrowserWindow({
    ...popOutWindowOptions(getSettings().theme),
    ...(process.platform === 'linux' || process.platform === 'win32'
      ? { icon: join(__dirname, '../../resources/icon.png') }
      : {}),
    webPreferences: {
      preload: join(__dirname, '../preload/index.js'),
      sandbox: true,
      contextIsolation: true,
      nodeIntegration: false,
      webviewTag: false
    }
  })
  popOutWindow = win
  appWindows.add(win)
  revealWhenReady(win)

  // Its own listener, beside the main window's single slot.
  const stopThemeWatch = onThemeChange((theme) => {
    if (win.isDestroyed()) return
    win.setBackgroundColor(popOutBackgroundColor(theme))
    const overlay = popOutTitleBarOverlay(theme)
    if (overlay) win.setTitleBarOverlay(overlay)
  })
  win.on('closed', () => {
    stopThemeWatch()
    appWindows.delete(win)
    if (popOutWindow === win) popOutWindow = null
    announcePopOut()
  })

  win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }))
  win.webContents.on('will-navigate', (event) => event.preventDefault())

  if (is.dev && process.env['ELECTRON_RENDERER_URL']) {
    win.loadURL(`${process.env['ELECTRON_RENDERER_URL']}/pop-out.html`)
  } else {
    win.loadFile(join(__dirname, '../renderer/pop-out.html'))
  }
  announcePopOut()
  return true
}

// show() alone. Electron documents that on Wayland focus() may show a notification or flash the
// app icon and that moveTop() is not supported, so whether the window comes to the front is the
// desktop's decision.
function showPopOut(): void {
  if (popOutWindow && !popOutWindow.isDestroyed()) popOutWindow.show()
}

function dockPopOut(): void {
  if (popOutWindow && !popOutWindow.isDestroyed()) popOutWindow.close()
}

// The window startup opens in place of the main window when the database file is present and
// unreadable (#1739), or gone while a copy of it is stored (#429). Resolves, with the window
// still open, once the operator has restored a copy or, with the file gone, has chosen to start
// with an empty database, which the caller then creates; quitting or closing it ends the app, so
// this never rejects. The file is then as it was unless a restore failed, which can leave it
// changed with the original in the kept copy (tests/main/services/dbStartupRecovery.test.ts).
// It follows the operating system's theme: this runs before startup reads the saved theme.
// `launch` is why the window opened. For `restore_ended`, the marker of a restore that ended a
// recovery on an earlier launch, it also resolves when the operator chooses the file as it is.
function recoverUnreadableDatabase(dbPath: string, launch: RecoveryLaunch): Promise<BrowserWindow> {
  return new Promise((resolve) => {
    const osTheme = (): 'dark' | 'light' => (nativeTheme.shouldUseDarkColors ? 'dark' : 'light')
    const win = new BrowserWindow({
      ...recoveryWindowOptions(osTheme()),
      ...(process.platform === 'linux' || process.platform === 'win32'
        ? { icon: join(__dirname, '../../resources/icon.png') }
        : {}),
      webPreferences: {
        preload: join(__dirname, '../preload/index.js'),
        sandbox: true,
        contextIsolation: true,
        nodeIntegration: false,
        webviewTag: false
      }
    })
    databaseRecoveryWindow = win
    revealWhenReady(win)

    let restored = false
    const start = (
      logCode:
        | 'db.startup_restored'
        | 'db.startup_readable'
        | 'db.startup_started_as_is'
        | 'db.startup_started_empty'
    ): void => {
      restored = true
      logger.info('db', logCode)
      // registerIpcHandlers registers these channels again, as refusals.
      for (const channel of Object.keys(handlers)) ipcMain.removeHandler(channel)
      resolve(win)
    }
    const handlers = dbRecoveryHandlers(dbPath, {
      recovery: createUnreadableDatabaseRecovery(
        dbPath,
        (step, err) => {
          const { errorCode, error } = startupRecoveryFailure(step, err)
          logger.warn('db', 'db.startup_recovery_failed', { errorCode: code(errorCode) }, error)
        },
        launch
      ),
      launch,
      openPath: (path) => shell.openPath(path),
      homeDir: app.getPath('home'),
      onRestored: () => start('db.startup_restored'),
      onReadable: () => start('db.startup_readable'),
      onStartedAsIs: () => start('db.startup_started_as_is'),
      onStartedEmpty: () => start('db.startup_started_empty'),
      quit: () => app.quit()
    })
    registerHandlers(handlers)

    const followOsTheme = (): void => {
      win.setBackgroundColor(recoveryWindowOptions(osTheme()).backgroundColor as string)
      const overlay = recoveryTitleBarOverlay(osTheme())
      if (overlay) win.setTitleBarOverlay(overlay)
    }
    nativeTheme.on('updated', followOsTheme)
    // Closed with nothing restored, the window is the operator quitting. After a restore it
    // stays until the main window opens, so its close cannot leave the app with no window.
    // A quit still closes it: refusing that close would cancel the quit.
    let quitting = false
    const noteQuit = (): void => {
      quitting = true
    }
    app.on('before-quit', noteQuit)
    win.on('close', (event) => {
      if (restored && !quitting) event.preventDefault()
    })
    win.on('closed', () => {
      databaseRecoveryWindow = null
      app.off('before-quit', noteQuit)
      nativeTheme.off('updated', followOsTheme)
      if (!restored) app.quit()
    })

    win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }))
    win.webContents.on('will-navigate', (event) => event.preventDefault())

    if (is.dev && process.env['ELECTRON_RENDERER_URL']) {
      win.loadURL(`${process.env['ELECTRON_RENDERER_URL']}/recovery.html`)
    } else {
      win.loadFile(join(__dirname, '../renderer/recovery.html'))
    }
  })
}

// Opens the main window and gives it to the capture server and the logger, which send it events.
function openMainWindow(): BrowserWindow {
  const win = createWindow()
  setMainWindow(win)
  setLoggerWindow(win)
  return win
}

// Replaces a copy stuck in its quit with a fresh one (#650). app.exit, not app.quit: a quit is what
// got stuck. before-quit has already run, so markCleanExit is done and the record stays a clean
// exit. The fresh copy starts once this one is gone, so that it can get the lock.
// The exit waits a moment because Electron answers the launching process only after its
// second-instance event returns: left without an answer, that process takes the lock itself and
// the fresh copy is refused.
// An exit with code 0 is also when electron-updater installs a downloaded update. That would remove
// the file the fresh copy starts from, or run the installer against it, so the update waits.
function restartStuckCopy(deepLink: string | null): void {
  updaterService?.skipInstallOnQuit()
  const args = restartArguments(process.argv, deepLink)
  const appImage = runningAppImage(process.env, process.execPath)
  if (appImage) {
    spawn('/bin/sh', ['-c', START_AFTER_EXIT, appImage, ...args], {
      detached: true,
      stdio: ['pipe', 'ignore', 'ignore']
    }).unref()
  } else app.relaunch({ args })
  setTimeout(() => app.exit(0), LAUNCHER_ANSWER_MS)
}

const mainWindowFocus = createMainWindowFocus<BrowserWindow, DeepLinkTarget>({
  mainWindow: () => mainWindow,
  recoveryWindow: () => databaseRecoveryWindow,
  startupFinished: () => startupFinished,
  quitBeganAt: () => quitBeganAt,
  now: () => performance.now(),
  create: openMainWindow,
  navigate: (win, target) => sendEvent(win.webContents, IPC_CHANNELS.DEEP_LINK_NAVIGATE, target),
  restart: restartStuckCopy
})

// Asks what to do about a note change that could not be saved, when the app or its window is about
// to close.
async function askAboutUnsavedNote(
  win: BrowserWindow,
  { quits, pageGone, signal }: { quits: boolean; pageGone: boolean; signal: AbortSignal }
): Promise<UnsavedChoice> {
  const lost = quits
    ? 'If you quit now, the last change to the note is lost.'
    : 'If you close the window now, the last change to the note is lost.'
  // Untrue once the page that held the text is gone.
  const stay = quits
    ? 'If you stay, Birdbrain keeps running and the note keeps your text, so you can try again or ' +
      'copy it.'
    : 'If you stay, the note keeps your text, so you can try again or copy it.'
  if (win.isMinimized()) win.restore()
  win.show()
  const { response } = await dialog.showMessageBox(win, {
    type: 'warning',
    title: 'Birdbrain',
    message: 'This note has changes that could not be saved',
    detail: pageGone ? lost : `${lost} ${stay}`,
    buttons: [quits ? 'Quit and lose the change' : 'Close and lose the change', 'Stay'],
    defaultId: 1,
    cancelId: 1,
    noLink: true,
    signal
  })
  return response === 0 ? 'lose' : 'stay'
}

const saveBeforeQuit = createSaveBeforeQuit<BrowserWindow>({
  mainWindow: () => mainWindow,
  requestSave: (win, requestId) =>
    sendEvent(win.webContents, IPC_CHANNELS.SAVE_NOTES, { requestId }),
  ask: askAboutUnsavedNote,
  closingQuits: process.platform !== 'darwin',
  quit: () => app.quit(),
  changeLost: () => logger.warn('app', 'app.quit_note_lost')
})

// Closes what a quit left open. The database closes during the quit, so no window may outlive it
// for long: a page that hangs never answers its close.
function destroyWindowsLeftOpen(): void {
  for (const contents of electronWebContents.getAllWebContents()) {
    BrowserWindow.fromWebContents(contents)?.destroy()
  }
}

// Focus the app and route the renderer in response to a birdbrain:// URL.
function dispatchDeepLink(url: string | null): void {
  if (!url) return
  const target = parseDeepLink(url)
  mainWindowFocus.focusOrCreate(url)
  if (target) mainWindowFocus.navigateWhenReady(target)
}

function registerProtocolClient(): void {
  if (process.defaultApp) {
    // electron-vite dev: register the electron binary plus the entry script so
    // the OS relaunches the right target.
    if (process.argv.length >= 2) {
      app.setAsDefaultProtocolClient(DEEP_LINK_SCHEME, process.execPath, [resolve(process.argv[1])])
    }
  } else {
    app.setAsDefaultProtocolClient(DEEP_LINK_SCHEME)
  }
}

// Navigation policy for every webview guest. Partition-aware since #401: the two
// evidence viewers get exactly one file:// load and nothing after it, while the
// Wayback replay pane may follow archive.org's own redirects but never leaves the
// replay prefix. A guest on any other partition navigates nowhere.
app.on('web-contents-created', (_event, contents) => {
  contents.on('will-prevent-unload', (event) => {
    // Unloads the page all the same.
    if (saveBeforeQuit.mayUnload(BrowserWindow.fromWebContents(contents))) event.preventDefault()
  })
  if (contents.getType() !== 'webview') return
  const partition = webviewPartitionOf(contents)
  attachedUrls.bind(contents)
  contents.setWindowOpenHandler(() => ({ action: 'deny' }))
  blockedRequests.watchGuest(contents)
  if (partition === WAYBACK_PARTITION) {
    contents.setWebRTCIPHandlingPolicy(webRtcPolicyFor(getSettings().egress))
  }
  forwardGuestFindPins(contents)
  forwardGuestCopyUrl(contents)
  // The stored-page viewer closes its link menu on a press in the guest (#1708).
  if (partition === MHTML_PARTITION) forwardGuestMouseDown(contents)
  if (webviewPolicyFor(partition)?.allowSubsequentNavigation === false) {
    guardEveryFrame(contents, partition)
    return
  }
  let initialLoadDone = false
  const guard = (event: Electron.Event, url: string): void => {
    if (decideWebviewNavigation({ partition, url, initialLoadDone }) === 'allow') {
      initialLoadDone = true
      return
    }
    event.preventDefault()
  }
  contents.on('will-navigate', guard)
  // Server-side redirects do not raise will-navigate, and archive.org replay URLs
  // redirect to the nearest snapshot as a matter of course.
  contents.on('will-redirect', guard)
})
// After the listener above: Node calls listeners in the order they were added, so the hang
// watcher runs once the guest's guards are set, and a throw in it cannot leave them unset.
watchGuestsForHangs(app, webviewPartitionOf, hangLog)

// The evidence viewers' guard (#1708). `will-frame-navigate` rather than
// `will-navigate`, which sees the main frame only, and the commit recorded from
// `did-navigate` rather than from an allow: decideFrameNavigation says why.
function guardEveryFrame(contents: Electron.WebContents, partition: string | null): void {
  let mainDocumentCommitted = false
  // Frames that have committed a document, by frame tree node id, which a frame keeps
  // across its navigations.
  const committedFrames = new Set<number>()
  contents.on('did-navigate', () => {
    mainDocumentCommitted = true
  })
  contents.on(
    'did-frame-navigate',
    (_event, _url, _code, _status, isMain, processId, routingId) => {
      const frame = webFrameMain.fromId(processId, routingId)
      if (!frame) return
      // Chromium serves an MHTML iframe's navigations from the archive without raising
      // will-frame-navigate, so a stored frame can be swapped behind the guard. The
      // embedding viewer is told, so it can say so and offer a reload.
      if (!isMain && committedFrames.has(frame.frameTreeNodeId) && contents.hostWebContents) {
        sendEvent(contents.hostWebContents, IPC_CHANNELS.GUEST_FRAME_REPLACED, {
          guestWebContentsId: contents.id
        })
      }
      committedFrames.add(frame.frameTreeNodeId)
    }
  )
  const guard = (
    event: Electron.Event<{
      url: string
      isMainFrame: boolean
      isSameDocument: boolean
      frame: Electron.WebFrameMain | null
    }>
  ): void => {
    const { url, isMainFrame, isSameDocument, frame } = event
    // A frame that can no longer be identified is treated as one that has committed.
    const frameCommitted = frame ? committedFrames.has(frame.frameTreeNodeId) : true
    const input = {
      partition,
      url,
      isMainFrame,
      isSameDocument,
      mainDocumentCommitted,
      frameCommitted
    }
    if (decideFrameNavigation(input) === 'block') event.preventDefault()
  }
  contents.on('will-frame-navigate', guard)
  contents.on('will-redirect', guard)
}

// Before the app is ready, so that the first session and the first renderer are covered too.
clearSpellingLanguages(app)
disableDnsPrefetch(app.commandLine)

// A single-instance lock is required so a deep link launched while the app is
// already running routes into this process (via second-instance) instead of
// spawning a second window.
const gotSingleInstanceLock = app.requestSingleInstanceLock()
if (!gotSingleInstanceLock) {
  // Otherwise nothing says that a second installed copy, perhaps of another version, was opened
  // and handed over to the running one (#654).
  recordRefusedLaunch(sessionLogDir(), {
    version: app.getVersion(),
    platform: process.platform,
    installFormat: detectInstallFormat(app.isPackaged)
  })
  app.quit()
} else {
  registerProtocolClient()

  // Windows/Linux: the second launch hands its argv to the primary instance.
  app.on('second-instance', (_event, argv) => {
    // Unconditionally, before the dispatch: an ordinary relaunch carries no deep link,
    // and dispatchDeepLink() returns early on one — so routing focus through it alone
    // meant a relaunch raised nothing and the second process exited 0 in silence (#642).
    const deepLink = findDeepLinkInArgv(argv)
    mainWindowFocus.focusOrCreate(deepLink)
    dispatchDeepLink(deepLink)
  })

  // macOS delivers deep links through open-url, whether or not the app is running.
  app.on('open-url', (event, url) => {
    event.preventDefault()
    dispatchDeepLink(url)
  })

  app
    .whenReady()
    .then(async () => {
      // Electron's own handlers for these quit too, but before-quit cannot tell such a quit from
      // the menu's, whose dialog somebody is there to answer. Set here because Electron sets its
      // own later than this file loads. Once each, as Electron's are: a second signal ends the
      // process.
      for (const name of ['SIGTERM', 'SIGINT', 'SIGHUP'] as const) {
        process.once(name, () => saveBeforeQuit.quitUnattended())
      }
      // Linux and macOS. Prevented, the system gives the app a few seconds to exit by itself.
      // Electron's types leave the event out.
      const onShutdown = (event: Electron.Event): void => {
        event.preventDefault()
        saveBeforeQuit.quitUnattended()
      }
      powerMonitor.on('shutdown', onShutdown as () => void)

      // Initialize database
      const userDataPath = process.env.BIRDBRAIN_USER_DATA || app.getPath('userData')

      // Logger init must run before anything else in this block that can
      // throw during startup — otherwise the startup crash the feature exists
      // to capture is the one case it cannot capture. initInstallationId does
      // uncaught synchronous fs reads/writes under userData; if that throws
      // before the logger exists, logger is still the no-op singleton and
      // nothing is written.
      //
      // detectInstallFormat, not process.platform: SessionRecord promises the
      // package format, and on Linux the AppImage/deb/archive distinction is
      // exactly what a crash report needs. Export the existing helper from
      // diagnostics.ts rather than reimplementing it — it already reads the
      // APPIMAGE env var and the electron-builder package-type marker.
      const session = startSession(join(userDataPath, 'logs'), {
        version: app.getVersion(),
        platform: process.platform,
        installFormat: detectInstallFormat(app.isPackaged)
      })
      initLogger(userDataPath, session.sessionId)
      // A Phase 1 tester sends only birdbrain.log via Reveal, so this entry is
      // the ONLY place installation, platform and package format are recorded.
      // Without them a standalone log cannot correlate repeat reports to one
      // installation or distinguish appimage/deb/nsis failures.
      logger.info('app', 'app.session_start', {
        version: ident(app.getVersion().replace(/\./g, '-')),
        platform: tag(process.platform, 'platform'),
        installFormat: tag(session.installFormat, 'installFormat'),
        packaged: app.isPackaged
      })
      // Before any window loads a page, so the first main window can give its call stack.
      allowCallStacksOnAppPages(electronSession, appPages().pageRoots)

      // A file that is present and is not a database never reaches initDatabase, which
      // would migrate an empty schema into it (#1739). Nor does a missing file of which a copy
      // is stored (#429): only a first launch may create a database without being asked, and
      // one that stopped before its first table is finished here (#2391).
      const dbPath = join(userDataPath, 'birdbrain.db')
      let recoveryWindow: BrowserWindow | null = null
      let startupState = startupDatabaseState(dbPath)
      if (startupState === 'unfinished_first_launch') {
        startupState = await keepLogBeforeBuild(
          dbPath,
          (err) => {
            const { errorCode, error } = startupRecoveryFailure('copy', err)
            logger.warn('db', 'db.startup_recovery_failed', { errorCode: code(errorCode) }, error)
          },
          () => logger.info('db', 'db.startup_log_kept')
        )
      }
      if (
        startupState !== 'intact' &&
        startupState !== 'first_launch' &&
        startupState !== 'unfinished_first_launch'
      ) {
        const stopCodes = {
          unreadable: 'db.startup_unreadable',
          missing: 'db.startup_missing',
          // A restore that ended a recovery can leave a file that passes the check.
          restore_ended: 'db.startup_restore_ended_earlier'
        } as const
        logger.warn('db', stopCodes[startupState])
        recoveryWindow = await recoverUnreadableDatabase(dbPath, startupState)
      }

      // Awaited: initDatabase takes the pre-migration snapshot (#413) before it
      // migrates, and the snapshot is an async online backup.
      await initDatabase(dbPath)
      if (startupState === 'unfinished_first_launch') {
        logger.info('db', 'db.startup_first_launch_finished')
      }
      // Before any launch, so every throwaway browser profile found is an earlier run's. One a
      // browser still holds stays, and the check it returns backs state 13.
      const checkLeftoverBrowsers = sweepLaunchedBrowsersAtStartup(app.getPath('sessionData'))
      initSettings(userDataPath)
      initInstallationId(userDataPath)
      // Splitting this into a second entry is the cost of initialising the
      // logger first — the alternative is initialising the installation id
      // first and losing crash capture for the window in which it runs. A bug
      // report reads both lines from the same sessionId, so nothing is lost
      // analytically.
      logger.info('app', 'app.installation_id', { installationId: ident(getInstallationId()) })
      // logEvent wires the durable logger in explicitly — signingKey.ts must
      // not statically import it (see the note at the top of that file: it is
      // loaded by tests/setup/signing-key.ts for every unit test, before a
      // test file's own electron mock is established).
      //
      // Awaited: everything below that writes a Manifest Entry signs it.
      const osKeyStore = createOsKeyStore(safeStorage, process.platform)
      await initSigningKey(userDataPath, {
        keyStore: osKeyStore,
        logEvent: (code) => {
          // Information only: the store can ask at every start, a warning shows a message in the
          // window, and the operator has no action to take.
          if (code === 'signingKey.re_encrypt_suggested') logger.info('signingKey', code)
          else logger.warn('signingKey', code)
        }
      })
      initServerToken(userDataPath)

      // Use storagePath from settings, fall back to default if empty or unwritable
      const settings = getSettings()
      const defaultCapturesDir = join(userDataPath, 'captures')
      const capturesDir = settings.storagePath || defaultCapturesDir
      try {
        initStorage(capturesDir)
      } catch (err) {
        // Logged after the call: the notice says that the default folder is in use (#2610).
        initStorage(defaultCapturesDir)
        logger.warn('app', 'app.storage_init_failed', undefined, err)
      }

      // A new storage folder chosen in the last run (#2338), checked once more against the one
      // just opened. Before anything writes to the storage folder.
      await openPendingStorageFolder()

      // The temp roots earlier self-tests left (#1183). Before the capture
      // server, so no self-test can be running. It removes no case.
      sweepPipelineSelfTestResidue()

      // Seed the bundled demonstration case (#405). Strictly after the storage
      // root and the signing key, because it imports a real Case Archive and
      // signs an import custody entry for it; awaited so the case exists before
      // the window opens and the case tour looks for one. Never throws — a
      // missing or unimportable fixture costs the demo case and nothing else.
      await seedDemoCaseIfNeeded()

      // Copy the bundled extension under user data (#653), before any window
      // can ask for its path. Synchronous and never throwing: the AppImage's
      // mount is gone the moment the app quits, so the folder Chrome was
      // pointed at has to be one that outlives the launch.
      syncPackagedExtension()

      // The data half of the Exhibit-model migration (#1147). It runs HERE, not
      // in `runMigrations`, because it appends to each Case's chain and
      // regenerates thumbnails: signing key, settings and storage root all have
      // to exist first, and all three are initialised above. Idempotent, so a
      // reopen appends nothing; awaited so no read path sees a half-numbered
      // Case.
      //
      // After the demo seed rather than before it: the import assigns the demo
      // Case's Exhibit rows itself (captureRepo's `backfillExhibitsForCaptures`
      // call), but the `renumber` entry and the anchored thumbnails come only
      // from a backfill pass, so running first would leave the Case the tour is
      // about waiting for the second launch to get them.
      await runExhibitBackfill({ toolVersion: app.getVersion() })
      // Imported rows left naming the Case folder (#1610). After storage init for
      // the reason the backfill above gives; it changes only row paths.
      runImportedPathRepair()
      // A deleted pin's note in a Case nobody shared, kept only so Undo can bring it back within
      // the sitting (#2538). After the signing key, which re-signs the emptied rows, and before
      // the sync service, which offers rows to members.
      emptyUnsharedDeletedPinText()
      // Each of this installation's pins from before #2540 gets its Note, which holds its text.
      // After the signing key, which signs the Notes, and before the sync service, which offers
      // them; a migration cannot do it, because migrations run before the key loads.
      writeOwnPinNotes()

      // Build the Selector Lifecycle. Its emitter broadcasts rematched events
      // to every renderer; injecting via factory keeps Electron out of the
      // lifecycle module and lets tests pass a recording fake.
      const selectorLifecycle = createSelectorLifecycle({
        emitRematched: (event: SelectorRematchedEvent) => {
          for (const win of BrowserWindow.getAllWindows()) {
            sendEvent(win.webContents, IPC_CHANNELS.SELECTOR_REMATCHED, event)
          }
        }
      })

      // Trusted-timestamp worker (#120). Stamps captures out-of-band so the capture
      // path never blocks on the TSA; rebuilds the mirror + retries pending on start.
      const timestampWorker = createTimestampWorker()
      timestampWorker.start()

      // Session state machine (#228). Owns the active case, recording flag,
      // capture count and extension heartbeat; window access is inverted into
      // these callbacks so the service itself stays Electron-free.
      const sessionService = createSessionService({
        emitSessionChange: (payload) => {
          sendToAppWindows(IPC_CHANNELS.SESSION_STATE_CHANGED, payload)
          launchedBrowserService?.sessionChanged()
        },
        emitExtensionConnection: (connected, version) => {
          sendToAppWindows(IPC_CHANNELS.EXTENSION_CONNECTION, {
            connected,
            version,
            appVersion: app.getVersion()
          })
        },
        // A Capture Session that stops closes its launched browser (D20).
        onSessionEnded: () => launchedBrowserService?.sessionEnded()
      })

      // The browsers paired with this app (#2379), for the Capture Server and Settings.
      const pairing = createPairingService({
        store: pairingFileStore(join(userDataPath, PAIRINGS_FILENAME)),
        onChange: (state) => sendToAppWindows(IPC_CHANNELS.PAIRING_CHANGED, state)
      })

      // The Capture Lifecycle admits every extension route into a case, so it
      // holds the session (Active Case, capture count) and broadcasts capture
      // activity to the (lazily created) main window the way the recapture
      // service below does.
      // One feed for capture activity, whoever reports it: the lifecycle's admission events and
      // the recapture queue's job events.
      const emitCaptureActivity = (event: CaptureEvent): void => {
        if (mainWindow && !mainWindow.isDestroyed()) {
          sendEvent(mainWindow.webContents, IPC_CHANNELS.CAPTURE_ACTIVITY, event)
        }
      }
      const captureLifecycle = createCaptureLifecycle({
        selectorLifecycle,
        enqueueTimestamp: (captureId) => timestampWorker.enqueue(captureId),
        sessionService,
        emitCaptureEvent: emitCaptureActivity,
        emitNewCapture: (capture) => {
          if (mainWindow && !mainWindow.isDestroyed()) {
            sendEvent(mainWindow.webContents, IPC_CHANNELS.NEW_CAPTURE, capture)
          }
        },
        extraction: extractionProcess
      })

      // Put back or purge the files of any capture delete a crash interrupted
      // (#1786). Not awaited: a delete that runs first recovers its own Case.
      void captureLifecycle.recoverPendingDeletes()

      // One launched browser at a time, inside a Capture Session (#1831). Its clicked Captures
      // go through the Capture Lifecycle's launched route (#1832).
      launchedBrowserService = createLaunchedBrowserService({
        session: sessionService,
        sessionDataPath: app.getPath('sessionData'),
        emitStatus: (status) => {
          sendToAppWindows(IPC_CHANNELS.LAUNCHED_BROWSER_STATUS_CHANGED, status)
          // The panel pops out to sit beside the browser, so it docks once the browser has gone.
          if (status.state !== 'open' && status.state !== 'closing') dockPopOut()
        },
        captures: {
          sink: captureLifecycle,
          birdbrainVersion: resolveToolVersion(),
          citationOf: (captureId, exhibitNumber) =>
            getCapture(captureId)?.exhibitCitation ??
            (exhibitNumber !== undefined ? String(exhibitNumber) : ''),
          // The live Selector check (#2423) evaluates its patterns in the extraction process.
          selectorCheck: { client: extractionProcess },
          // Passive Captures (#600) go through the lifecycle's passive route, for a launch whose
          // start dialog chose a passive rule.
          passiveSink: captureLifecycle
        },
        shortcut: {
          register: (accelerator, onPress) => globalShortcut.register(accelerator, onPress),
          unregister: (accelerator) => globalShortcut.unregister(accelerator)
        },
        emitPickTab: () => sendToAppWindows(IPC_CHANNELS.LAUNCHED_BROWSER_PICK_TAB, null),
        // Right-click, Quote, Tag and highlights, by the extension this app ships (#2951).
        companion: {
          extensionPath: () => (extensionPathExists() ? getExtensionPath() : null),
          pair: pairing.openLaunched
        }
      })

      // Background recapture queue (#recapture). Renders pages in a hidden window
      // and reuses the capture pipeline's observability events.
      const recaptureService = createRecaptureService({
        renderPage: renderPageInHiddenWindow,
        captureLifecycle,
        emitEvent: emitCaptureActivity,
        emitJob: (job) => {
          if (mainWindow && !mainWindow.isDestroyed()) {
            sendEvent(mainWindow.webContents, IPC_CHANNELS.RECAPTURE_JOB, job)
          }
        },
        concurrency: resolveBackgroundWorkers(
          process.env.BIRDBRAIN_BACKGROUND_WORKERS,
          availableParallelism()
        )
      })
      // Before any IPC handler or the capture server can queue a job: a job an earlier session
      // left running is marked stored when its Capture landed and interrupted when it did not,
      // its queued jobs are held, and old stored rows go.
      recaptureService.recoverStoredJobs()

      // Update-delivery service (notify/check-only). Broadcasts status transitions
      // to the renderer; reads the release channel + auto-check policy from settings.
      const updater = createUpdaterService({
        emit: (updateStatus) => {
          if (mainWindow && !mainWindow.isDestroyed()) {
            sendEvent(mainWindow.webContents, IPC_CHANNELS.UPDATE_STATUS, updateStatus)
          }
        },
        getChannel: () => getSettings().releaseChannel,
        isAutoCheckEnabled: () => getSettings().autoCheckForUpdates,
        getEgress: () => getSettings().egress
      })
      updaterService = updater

      // Shared Cases (#1810, #1809, #1881). The sync service opens the Iroh
      // transport at launch when a Shared Case exists, otherwise on the first
      // invite or join, and closes it on quit; an installation with no Shared
      // Case opens no connection. Where the binding does not load, every
      // sharing command refuses `sharing-unavailable` and boot goes on.
      sharingService = new SharingService({
        receivedCaptures: captureLifecycle,
        emitChanged: (payload) => {
          if (mainWindow && !mainWindow.isDestroyed()) {
            sendEvent(mainWindow.webContents, IPC_CHANNELS.SHARING_CHANGED, payload)
          }
        },
        emitJoinProgress: (payload) => {
          if (mainWindow && !mainWindow.isDestroyed()) {
            sendEvent(mainWindow.webContents, IPC_CHANNELS.SHARING_JOIN_PROGRESS, payload)
          }
        }
      })

      // The two-instance e2e spec (#1882) bridges two unpackaged launches on
      // this machine over 127.0.0.1 instead of Iroh; a packaged build never
      // reads the switch.
      const bridgeDirectory = sharingBridgeDirectory(
        process.env[E2E_SHARING_BRIDGE_SWITCH],
        !app.isPackaged
      )
      syncService = createSyncService({
        sharing: sharingService,
        transportFactory:
          bridgeDirectory === null
            ? () =>
                startIrohTransport({
                  userDataDir: userDataPath,
                  keyStore: osKeyStore,
                  relayUrl: getSettings().sharingRelayUrl
                })
            : () =>
                startLoopbackTransport({
                  directory: bridgeDirectory,
                  nodeId: getInstallationId()
                }),
        switchedOff: sharingSwitchedOff(process.env[E2E_SHARING_OFF_SWITCH], !app.isPackaged)
      })

      // One VPN warning for the app and the extension popup, so a Case answered in either is not
      // warned again in the other this run (#2060).
      const vpnWarning = createVpnWarningService()

      // Register IPC handlers
      registerIpcHandlers({
        vpnWarning,
        takeDeepLink: mainWindowFocus.takeTarget,
        noteSaves: saveBeforeQuit,
        selectorLifecycle,
        captureLifecycle,
        recaptureService,
        // The installer starts before the quit it asks for, so the notes are saved before both.
        updaterService: {
          ...updater,
          install: () => saveBeforeQuit.beforeInstall(updater.install)
        },
        sessionService,
        pairing,
        launchedBrowser: launchedBrowserService,
        checkLeftoverBrowsers,
        popOut: { open: openPopOut, show: showPopOut, dock: dockPopOut, isOpen: popOutIsOpen },
        sharingService,
        mhtmlParts: mhtmlPartsProcess,
        pdfReader,
        pdfHistoryReader,
        exifReader,
        enqueueExhibitTimestamp: (exhibitId) => timestampWorker.enqueueExhibit(exhibitId),
        onOperatorNameSet: () =>
          runHeldSigningWork({
            toolVersion: app.getVersion(),
            processPendingTimestamps: () => timestampWorker.processPending()
          })
      })

      // Start capture server and extension connection monitor. A failed bind
      // rejects (#513) and is fatal below: the capture server is the only route
      // the extension has into a case, so a window opened without it would
      // present as ready to capture while silently receiving nothing.
      await startCaptureServer(
        {
          selectorLifecycle,
          captureLifecycle,
          sessionService,
          vpnWarning,
          pairing,
          captureLaunched: launchedBrowserService.captureForCompanion
        },
        resolveCaptureServerPort(process.env[CAPTURE_SERVER_PORT_OVERRIDE], !app.isPackaged)
      )
      startExtensionConnectionCheck()

      // The Wayback replay pane follows the Egress (ADR-0032). Its partition refuses
      // every request until it carries the current Egress (createRoutedSession), set
      // up before the window exists, so no replay loads ahead of its proxy. Its
      // guests keep WebRTC's UDP inside the proxy, re-set on every change.
      const setWaybackWebRtc = (egress: EgressSetting): void => {
        for (const contents of electronWebContents.getAllWebContents()) {
          if (
            contents.getType() === 'webview' &&
            webviewPartitionOf(contents) === WAYBACK_PARTITION
          ) {
            contents.setWebRTCIPHandlingPolicy(webRtcPolicyFor(egress))
          }
        }
      }
      waybackRoute = createRoutedSession(
        electronSession.fromPartition(WAYBACK_PARTITION),
        (err) => {
          logger.error('app', 'app.egress_apply_failed', undefined, err)
        },
        currentEgress,
        setWaybackWebRtc
      )
      onEgressChange((egress) => {
        waybackRoute?.sync(egress)
        setWaybackWebRtc(egress)
      })

      // Create window and connect to capture server
      openMainWindow()
      startupFinished = true
      // destroy, not close: the recovery window refuses a close once it has restored.
      recoveryWindow?.destroy()

      // Arm the updater once the window exists so status events have a target.
      updaterService.start()

      // After the exhibit backfill, so no session appends to a chain while it
      // does, and after the fatal capture-server bind, so a launch that is
      // about to fail opens no connection. Not awaited: boot never waits on
      // the network.
      syncService.start()

      // With a window on screen macOS brings the app forward itself, and focusing the main window
      // here would put it over a popped-out panel.
      app.on('activate', (_event, hasVisibleWindows) => {
        if (!hasVisibleWindows) mainWindowFocus.focusOrCreate()
      })

      // The deep link of a cold start is in this process's argv on Windows and Linux. On macOS only
      // a copy that replaced a stuck one has it there (restartStuckCopy).
      dispatchDeepLink(findDeepLinkInArgv(process.argv))
    })
    .catch((err) => {
      // Startup failures are fatal by definition — there is no window to recover
      // into. Log, tell the tester where the log is, and exit rather than linger
      // holding the single-instance lock with nothing on screen.
      logger.error('app', 'app.startup_failed', undefined, err)
      flushSync()
      // The operator already made an explicit, informed choice — decline the
      // acknowledgement dialog in initSigningKey — so exit quietly rather than
      // stacking a second, contradictory "could not start" dialog that implies
      // something broke. app.exit(0): this is not a crash.
      if (err instanceof SigningKeyUnacknowledgedError) {
        app.exit(0)
        return
      }
      // Conditional, because flushSync swallows a failed write.
      const logLine = `If a log could be saved, it is in ${sessionLogDir()}.`
      // A refused migration is the one startup failure where the state of the
      // user's data is knowable and reassuring: nothing was written. Saying so
      // is the difference between "wait for a fix" and "restore from a backup".
      if (err instanceof PreMigrationSnapshotError) {
        dialog.showErrorBox(
          'Birdbrain could not snapshot your database',
          'The database upgrade did not start, so it changed nothing. ' +
            'Birdbrain could not save a copy of the database first. ' +
            'Check that the disk has free space and that the data folder is writable, ' +
            `then start Birdbrain again. ${logLine}`
        )
      } else if (err instanceof CaptureServerBindError) {
        // The generic dialog would send an operator to the log for a cause the
        // app already knows and can act on. Two messages, because only
        // EADDRINUSE identifies something to go and close: startCaptureServer
        // rejects on any listen error, so EACCES, EPERM and EADDRNOTAVAIL land
        // here too and no other program is holding the port in those cases.
        // Nor can the holder be a second copy of this build — the
        // single-instance lock quits that process before this boot chain is
        // ever registered — so what there is to close is an unrelated program,
        // or a Birdbrain running against its own data directory.
        const detail =
          err.code === 'EADDRINUSE'
            ? `Another program is using port ${err.port}, which the Chrome extension sends ` +
              'Captures to. It may be another Birdbrain with its own data folder. Close it, then ' +
              'start Birdbrain again.'
            : `Birdbrain could not listen on port ${err.port} (${err.code ?? 'unknown error'}), ` +
              'which the Chrome extension sends Captures to. Check that no security tool or ' +
              'system setting blocks the port, then start Birdbrain again.'
        dialog.showErrorBox('Birdbrain could not start its capture server', `${detail} ${logLine}`)
      } else {
        dialog.showErrorBox(
          'Birdbrain could not start',
          `${logLine} You can attach it to a bug report.`
        )
      }
      // Same reasoning as the uncaughtException handler above: mark the crash,
      // then exit, not quit, so before-quit does not clear the lock.
      markCrashed(sessionLogDir())
      app.exit(1)
    })

  app.on('window-all-closed', () => {
    if (process.platform !== 'darwin') {
      app.quit()
    }
  })

  app.on('before-quit', async (event) => {
    // Nothing below runs until the notes are saved or given up. After "Stay" the app goes on as it
    // was, and that quit never began.
    if (!saveBeforeQuit.quitRequested()) {
      event.preventDefault()
      return
    }
    // markCleanExit MUST run first and synchronously. Electron does not await
    // an async before-quit listener, so anything sequenced after `await
    // stopCaptureServer()` may never run — which would leave session.lock in
    // place and record every ordinary quit as unclean on next launch.
    markCleanExit(sessionLogDir())
    // Before the first await too: a relaunch during the quit must open no window. The first quit
    // counts, so asking again does not put off the restart of a stuck copy.
    quitBeganAt ??= performance.now()
    setTimeout(destroyWindowsLeftOpen, QUIT_CLOSE_MS)
    // Also before the first await, for the same reason: the launched browser is killed outright
    // rather than asked to close.
    launchedBrowserService?.killForQuit()
    launchedBrowserService?.dispose()
    // Refusals not yet in a line of their own (#898), written while the logger is still open.
    blockedRequests.writePendingLines()
    disposeLogger()

    stopExtensionConnectionCheck()
    updaterService?.dispose()
    extractionProcess.dispose()
    mhtmlPartsProcess.dispose()
    pdfReader.dispose()
    pdfHistoryReader.dispose()
    exifReader.dispose()
    // Started, not awaited: the transport's close is native work Electron
    // would not wait for, and the steps below must still run.
    const closingSharing = syncService?.stop() ?? sharingService?.close()
    await stopCaptureServer()
    // The closed transport ends a round's session, which still reads the
    // roster and writes members.json on its way out.
    await syncService?.idle()
    closeDatabase()
    await closingSharing
  })
}
