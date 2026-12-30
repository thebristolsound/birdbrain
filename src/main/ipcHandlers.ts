import { app, clipboard, dialog, shell } from 'electron'
import type { DeepLinkTarget } from '@shared/ipc'
import type { LaunchedBrowserLeftover } from '@shared/types'
import { registerFakeInvestigationHandlers } from '@main/services/investigation/fakeEngine'
import type { CaptureLifecycle } from '@main/services/captureLifecycle'
import type { MhtmlPartsReader } from '@main/services/mhtmlPartsClient'
import type { ExifReader } from '@main/services/exifReader/processClient'
import type { PdfHistoryReader, PdfReader } from '@main/services/pdfReader/processClient'
import type { SelectorLifecycle } from '@main/services/selectorLifecycle'
import type { RecaptureService } from '@main/services/recapture'
import type { UpdaterService } from '@main/services/updater'
import type { SessionService } from '@main/services/session'
import { createPairingService, type PairingService } from '@main/services/companionPairing'
import type { SharingService } from '@main/services/sharing/sharingService'
import {
  createLaunchedBrowserService,
  type LaunchedBrowserService
} from '@main/services/launchedBrowser/service'
import { createVpnWarningService, type VpnWarningService } from '@main/services/vpnWarning'
import { registerHandlers } from '@main/ipc/handlers'
import { captureHandlers } from '@main/ipc/captureHandlers'
import { caseHandlers } from '@main/ipc/caseHandlers'
import { clipboardHandlers } from '@main/ipc/clipboardHandlers'
import { dbAdminHandlers } from '@main/ipc/dbAdminHandlers'
import { closedDbRecoveryHandlers } from '@main/ipc/dbRecoveryHandlers'
import { exhibitHandlers } from '@main/ipc/exhibitHandlers'
import { exportHandlers } from '@main/ipc/exportHandlers'
import {
  launchedBrowserHandlers,
  type PopOutWindowControls
} from '@main/ipc/launchedBrowserHandlers'
import { noteHandlers } from '@main/ipc/noteHandlers'
import { pairingHandlers } from '@main/ipc/pairingHandlers'
import { recaptureHandlers } from '@main/ipc/recaptureHandlers'
import { createRevealFiles } from '@main/ipc/revealFiles'
import { selectorHandlers } from '@main/ipc/selectorHandlers'
import { sessionHandlers } from '@main/ipc/sessionHandlers'
import { sharingHandlers } from '@main/ipc/sharingHandlers'
import { systemHandlers, type SystemPorts } from '@main/ipc/systemHandlers'
import { tagHandlers } from '@main/ipc/tagHandlers'
import { todoHandlers } from '@main/ipc/todoHandlers'
import { waybackHandlers } from '@main/ipc/waybackHandlers'

export type { PopOutWindowControls }

export function registerIpcHandlers(deps: {
  selectorLifecycle: SelectorLifecycle
  captureLifecycle: CaptureLifecycle
  recaptureService: RecaptureService
  updaterService: UpdaterService
  sessionService: SessionService
  // Pairing with the browser extension (#2379). The app passes the one the Capture Server uses.
  // Optional so tests can register the handlers without one.
  pairing?: PairingService
  // The launched browser (#1831). Optional so tests can register the handlers without one. The
  // app passes the one wired to the session service's end hook; one made here is not wired to it.
  launchedBrowser?: LaunchedBrowserService
  // The startup sweep's check for browsers left running from an earlier run.
  checkLeftoverBrowsers?: () => LaunchedBrowserLeftover[]
  // Optional for the same reason; with none, the panel does not pop out.
  popOut?: PopOutWindowControls
  sharingService: SharingService
  // Lists a stored archive's parts outside the main process (#2183).
  mhtmlParts: MhtmlPartsReader
  // Hand-off for a freshly committed Exhibit to the trusted-timestamp worker
  // (X26). Optional so tests without a worker can register the handlers.
  enqueueExhibitTimestamp?: (exhibitId: string) => void
  // Reads a stored PDF in a process of its own (#1190). Optional so tests can register the
  // handlers without one; with none, that one channel fails.
  pdfReader?: PdfReader
  // Reads its earlier versions and packed files (#1191). Optional for the same reason.
  pdfHistoryReader?: PdfHistoryReader
  // Reads a stored image's EXIF data in a process of its own (#47). Optional for the same reason.
  exifReader?: ExifReader
  // Run after a save takes the operator name from blank to set: the signing paths that held
  // work for want of a name (X47) do it now rather than at the next launch. Optional so tests
  // can register the handlers without one.
  onOperatorNameSet?: () => Promise<void>
  // The VPN check behind the indicator and the warning (ADR-0032). Optional so tests can
  // pass a stub; the default reads this computer's routing table.
  vpnWarning?: VpnWarningService
  // The deep link the main window opens on (#650). Optional so tests can register the handlers
  // without one.
  takeDeepLink?: () => DeepLinkTarget | null
  // What the main window's page says about its unsaved notes (#650). Optional for the same reason.
  noteSaves?: SystemPorts['noteSaves']
}): void {
  const {
    selectorLifecycle,
    captureLifecycle,
    recaptureService,
    updaterService,
    sessionService,
    sharingService,
    mhtmlParts
  } = deps
  const vpnWarning = deps.vpnWarning ?? createVpnWarningService()
  const revealFiles = createRevealFiles(shell)
  const sessionDataPath = app.getPath('sessionData')
  // The launched browser (#1831)
  const launchedBrowser =
    deps.launchedBrowser ??
    createLaunchedBrowserService({
      session: sessionService,
      sessionDataPath
    })
  const getUserDataPath = (): string => process.env.BIRDBRAIN_USER_DATA || app.getPath('userData')

  registerHandlers(caseHandlers({ dialog, sessionService, remember: revealFiles.remember }))
  registerHandlers(sessionHandlers({ sessionService }))
  registerHandlers(pairingHandlers({ pairing: deps.pairing ?? createPairingService() }))
  registerHandlers(
    launchedBrowserHandlers({
      dialog,
      launchedBrowser,
      checkLeftoverBrowsers: deps.checkLeftoverBrowsers,
      popOut: deps.popOut
    })
  )
  registerHandlers(captureHandlers({ dialog, shell, captureLifecycle, mhtmlParts }))
  registerHandlers(
    tagHandlers({ dialog, launchedBrowser, recaptureService, sessionDataPath, getUserDataPath })
  )
  registerHandlers(
    selectorHandlers({
      dialog,
      rememberRevealOnly: revealFiles.rememberRevealOnly,
      selectorLifecycle,
      sessionService
    })
  )
  registerHandlers(noteHandlers({ captureLifecycle }))
  registerHandlers(todoHandlers())
  registerHandlers(waybackHandlers())
  registerHandlers(recaptureHandlers({ recaptureService }))
  registerHandlers(exportHandlers({ dialog, captureLifecycle, remember: revealFiles.remember }))
  // Shell — reveal/open a file the main process just wrote (export completion).
  registerHandlers(revealFiles.handlers)
  registerHandlers(clipboardHandlers({ writeText: (text) => clipboard.writeText(text) }))
  // The startup recovery window's channels (#1739) refuse once the app has started.
  registerHandlers(closedDbRecoveryHandlers())
  registerHandlers(
    exhibitHandlers({
      dialog,
      rememberRevealOnly: revealFiles.rememberRevealOnly,
      enqueueExhibitTimestamp: deps.enqueueExhibitTimestamp,
      pdfReader: deps.pdfReader,
      pdfHistoryReader: deps.pdfHistoryReader,
      exifReader: deps.exifReader
    })
  )
  registerHandlers(sharingHandlers({ sharingService }))
  registerHandlers(
    systemHandlers({
      dialog,
      shell,
      getVersion: () => app.getVersion(),
      takeDeepLink: deps.takeDeepLink ?? (() => null),
      noteSaves: deps.noteSaves ?? { reportUnsaved: () => {}, answerSave: () => {} },
      updaterService,
      vpnWarning,
      onOperatorNameSet: deps.onOperatorNameSet
    })
  )
  registerHandlers(
    dbAdminHandlers({
      dialog,
      getUserDataPath,
      quit: () => app.quit(),
      recaptureService
    })
  )

  // Case investigation: the fake engine serves these channels in unpackaged builds only, and a
  // packaged build registers none of them (engine plan, open question 9).
  if (!app.isPackaged) registerFakeInvestigationHandlers()
}
