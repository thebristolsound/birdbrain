import { app, dialog, shell } from 'electron'
import { IPC_CHANNELS } from '@shared/ipc'
import { MAX_BATCH_CAPTURE_IDS } from '@shared/constants'
import { safeFilename } from '@shared/safeFilename'
import { MENTION_TARGET_TYPES } from '@shared/noteDoc'
import { regexPatternError } from '@shared/selectorPattern'
import { captureLinkBlockReason } from '@shared/localAddress'
import { confirmedBatchRefusal, WAYBACK_LINK_BATCH_CAP } from '@shared/waybackLinkBatch'
import type {
  CreateTagParams,
  UpdateTagParams,
  CaptureTagParams,
  NoteTagParams,
  ApplyTagToNoteParams,
  MergeTagsParams,
  CreatePersonaParams,
  UpdatePersonaParams,
  CreateSelectorParams,
  UpdateSelectorParams,
  CreateNoteParams,
  UpdateNoteParams,
  NoteBacklinksParams,
  LookupWaybackLinkParams,
  LookupWaybackLinksParams,
  PinWaybackSnapshotParams,
  BulkCreateSelectorsParams,
  DbTableRowsParams,
  DbCreateRowParams,
  DbUpdateRowParams,
  DbRowIdentifier,
  DbExportTableParams,
  DbRestoreSnapshotParams,
  OrphanReport,
  SaveAnnotationsParams,
  UpsertAnnotationPinParams,
  RecaptureCapturesPayload,
  RecaptureEnqueuePayload,
  RecaptureJobTarget,
  SelfTestResult,
  SessionStateEvent,
  CaptureBatchPayload,
  CaptureDeleteResult,
  VpnWarningAnswer,
  VpnWarningOccasion,
  VpnWarningTarget
} from '@shared/ipc'
import * as dbAdmin from '@main/services/db/dbAdmin'
import * as dbSnapshots from '@main/services/db/dbSnapshots'
import {
  discardBeforeRestoreCopy,
  pruneAfterRestore,
  restoreDatabase,
  saveBeforeRestoreCopy,
  type BeforeRestoreCopy,
  type RestoreRejection
} from '@main/services/db/dbRestore'
import { existsSync, statSync } from 'fs'
import { join } from 'path'
import { pathToFileURL } from 'url'
import * as caseRepo from '@main/services/db/caseRepo'
import * as captureRepo from '@main/services/db/captureRepo'
import * as exhibitRepo from '@main/services/db/exhibitRepo'
import * as tagRepo from '@main/services/db/tagRepo'
import * as personaRepo from '@main/services/db/personaRepo'
import * as personaSessions from '@main/services/persona/personaSessions'
import { UnsupportedCookieFileError } from '@main/services/persona/cookieFiles'
import * as selectorRepo from '@main/services/db/selectorRepo'
import * as noteRepo from '@main/services/db/noteRepo'
import * as noteReferenceRepo from '@main/services/db/noteReferenceRepo'
import * as waybackRefRepo from '@main/services/db/waybackRefRepo'
import * as extractedDataRepo from '@main/services/db/extractedDataRepo'
import * as annotations from '@main/services/annotations'
import { applyTagToNote, NoteNotFoundError } from '@main/services/noteTags'
import { defaultCaptureStore } from '@main/services/captureStore'
import { readCaptureLinks } from '@main/services/captureLinks'
import { readMhtmlParts } from '@main/services/mhtmlParts'
import { readCaptureMethodFacts } from '@main/services/captureMethodFacts'
import { rebuildAllFields } from '@main/services/search/fieldIndex'
import { renderCapturePdf } from '@main/services/pdfExport'
import { getThumbnail } from '@main/services/thumbnails'
import { getCaseInventory, getManifestSnapshot, verifyExhibit } from '@main/services/exhibits'
import { getSyncState } from '@main/services/sharing/syncState'
import { SharingError } from '@main/services/sharing/errors'
import { isSharingAvailable, setRelayUrl } from '@main/services/sharing/irohTransport'
import type { SharingService } from '@main/services/sharing/sharingService'
import { registerFakeInvestigationHandlers } from '@main/services/investigation/fakeEngine'
import {
  commitStagedFiles,
  discardStagedFiles,
  readPooledReport,
  uploadToStaging
} from '@main/services/staging'
import { readToolReport } from '../packages/tool-report/index'
import * as settings from '@main/services/settings'
import { getExtensionPath, extensionPathExists } from '@main/services/extensionPath'
import { lookupSnapshots, isPersistableSnapshot } from '@main/services/waybackMachine'
import {
  egressRouteMatches,
  lookupLinkSnapshots,
  runLinkBatch
} from '@main/services/waybackLinkCheck'
import { currentEgress, egressFetch } from '@main/services/egress'
import { createVpnWarningService, type VpnWarningService } from '@main/services/vpnWarning'
import { buildCsv } from '@main/services/csvEscape'
import { getInstallationId } from '@main/services/installationId'
import { getCaptureServerPort } from '@main/services/captureServer'
import { getServerToken } from '@main/services/serverToken'
import { getStorageRoot } from '@main/services/storage'
import { resolveTrustedTime } from '@main/services/trustedTime'
import { BatchCrossCaseError } from '@main/services/captureLifecycle'
import { OperatorNameRequiredError, trimmedOperatorName } from '@main/services/operatorName'
import type { CaptureLifecycle } from '@main/services/captureLifecycle'
import type { SelectorLifecycle } from '@main/services/selectorLifecycle'
import type { RecaptureService } from '@main/services/recapture'
import type { UpdaterService } from '@main/services/updater'
import type { SessionService } from '@main/services/session'
import { EgressUnavailableError } from '@main/services/egress'
import {
  checkChosenExecutable,
  listLaunchableBrowsers,
  savedChoiceRefusal,
  type ChosenExecutableCheck
} from '@main/services/launchedBrowser/discovery'
import {
  createLaunchedBrowserService,
  type LaunchedBrowserService
} from '@main/services/launchedBrowser/service'
import { refuseHeldPersonaProfiles } from '@main/services/launchedBrowser/profiles'
import { handle, IpcFailure, sendEvent } from '@main/ipcWrap'
import { registerHandlers } from '@main/ipc/handlers'
import { caseHandlers } from '@main/ipc/caseHandlers'
import { exportHandlers } from '@main/ipc/exportHandlers'
import { createRevealFiles } from '@main/ipc/revealFiles'
import { closedDbRecoveryHandlers } from '@main/ipc/dbRecoveryHandlers'
import { diagnosticsService } from '@main/services/diagnostics'
import { scanUnreconciledDeletions } from '@main/services/deletionReconciliation'
import { flushSync, getLogDir, getLogPath, logger, readRecentEntries } from '@main/services/logger'
import { buildLogExport } from '@main/services/logExport'
import { takeUncleanSession } from '@main/services/sessionLog'
import { buildBugReport, bugReportFilename } from '@main/services/bugReport'
import { ValidatedError, context, errorName, ident, isLogCode } from '@main/services/logSafe'
import type { LogContext, LogValue } from '@main/services/logSafe'
import {
  BROWSER_CONNECTIONS,
  type BirdbrainSettings,
  type BrowserConnection,
  type Capture,
  type LaunchedBrowserLeftover,
  type LaunchedBrowserOption
} from '@shared/types'
import { seedingBrowsers } from '@shared/types'

// Self-test fetches must fail fast when the capture server is down. Without an
// explicit timeout they inherit undici's 10s default, which on platforms whose
// loopback drops (rather than refuses) SYNs to unbound ports — e.g. WSL2 — hangs
// long enough to blow past test/UI deadlines.
const SELF_TEST_TIMEOUT_MS = 2000

// The self-tests report on *this process's* capture server, so they resolve the
// port from the live listener and refuse to probe at all when there is none.
// Probing the CAPTURE_SERVER_PORT constant instead meant any HTTP responder on
// 19845 was read as our server. Reaching that misread takes a process that
// registers these handlers with no server of its own — in the app there is
// none, because startup awaits startCaptureServer before any window exists and
// a startup failure exits; it is the unit-test process, which is where #462 was
// observed: a Birdbrain on the WSL2 Windows host, its listener invisible to
// `ss` inside the distro, answered the unauthenticated /api/status and took the
// pipeline test's POST. Resolving the port removes the dependency on that
// ordering rather than relying on it.
const SERVER_NOT_RUNNING_MSG = 'Capture server is not running'

// Shape and size check for every batch channel (#394). Rejects before any
// lookup so a malformed or oversized payload can never reach a repo or the
// lifecycle.
function validateBatchPayload(payload: unknown): CaptureBatchPayload {
  const p = payload as Partial<CaptureBatchPayload> | null | undefined
  if (
    !p ||
    typeof p.caseId !== 'string' ||
    !Array.isArray(p.captureIds) ||
    p.captureIds.length > MAX_BATCH_CAPTURE_IDS ||
    !p.captureIds.every((id) => typeof id === 'string')
  ) {
    throw new IpcFailure('Invalid batch payload', 'INVALID_BATCH_PAYLOAD')
  }
  return { caseId: p.caseId, captureIds: p.captureIds }
}

// An absent Persona id queues with no Persona. One that is not a non-empty string names
// nothing the queue could look up, so it fails here as a malformed payload does.
function recapturePersonaId(personaId: unknown): string | undefined {
  if (personaId === undefined) return undefined
  if (typeof personaId !== 'string' || personaId === '') {
    throw new IpcFailure('Invalid recapture payload', 'INVALID_RECAPTURE_PAYLOAD')
  }
  return personaId
}

// An absent recapture link is a first-time capture; a present one that names
// nothing would be signed as written, so it fails here, before anything is
// queued (#1000).
function refuseBlankRecaptureLink(link: unknown): void {
  if (link === undefined) return
  if (typeof link !== 'string' || link.trim() === '') {
    throw new IpcFailure('Invalid recapture link', 'INVALID_RECAPTURE_LINK')
  }
}

// Same-case snapshot for the metadata batches (#394): ids whose row lives in
// another case fail the whole call before any write, stale ids are dropped so
// `affected` tells the truth. These batches touch no manifest and no lifecycle
// — tags and favorites are not evidence — so there is nothing here to roll
// back beyond the repo's own transaction.
function snapshotSameCase(caseId: string, captureIds: string[]): Capture[] {
  const rows = captureRepo.getCapturesByIds([...new Set(captureIds)])
  const crossCase = rows.filter((c) => c.caseId !== caseId).map((c) => c.id)
  if (crossCase.length > 0) {
    throw new IpcFailure(
      'Capture ids belong to a different case: ' + crossCase.join(', '),
      'BATCH_CROSS_CASE'
    )
  }
  return rows
}

// The pooled-row batches take a plain id list; the same shape and size rule
// as the capture batches, so a malformed payload never reaches the pool.
function validateIds(ids: unknown): string[] {
  if (
    !Array.isArray(ids) ||
    ids.length > MAX_BATCH_CAPTURE_IDS ||
    !ids.every((id) => typeof id === 'string')
  ) {
    throw new IpcFailure('Invalid id list', 'INVALID_BATCH_PAYLOAD')
  }
  return ids
}

// A non-empty string field of a job channel's payload, or undefined for anything else.
function idField(payload: unknown, key: string): string | undefined {
  if (!payload || typeof payload !== 'object') return undefined
  const value = (payload as Record<string, unknown>)[key]
  return typeof value === 'string' && value !== '' ? value : undefined
}

// A job or a Batch, never both or neither.
function jobTarget(payload: unknown, refusal: string): RecaptureJobTarget {
  const jobId = idField(payload, 'jobId')
  const batchId = idField(payload, 'batchId')
  if (jobId !== undefined && batchId === undefined) return { jobId }
  if (batchId !== undefined && jobId === undefined) return { batchId }
  throw new IpcFailure(refusal, 'INVALID_RECAPTURE_PAYLOAD')
}

function isVpnWarningOccasion(value: unknown): value is VpnWarningOccasion {
  return value === 'site' || value === 'session'
}

// The refusal codes for an executable the Operator picks that a launch would not start.
const CHOSEN_EXECUTABLE_REFUSALS: Readonly<
  Record<Extract<ChosenExecutableCheck, { ok: false }>['code'], string>
> = {
  'not-executable': 'EXECUTABLE_NOT_RUNNABLE',
  script: 'EXECUTABLE_IS_SCRIPT',
  unrecognized: 'EXECUTABLE_UNRECOGNIZED',
  unsupported: 'EXECUTABLE_UNSUPPORTED'
}

// The Capture Session panel's own window (`1g`), which index.ts creates and closes.
export interface PopOutWindowControls {
  // Opens the window, or shows it when it is already open; true once it is out.
  open(): boolean
  // show() alone: whether the window comes in front of the browser is the desktop's decision.
  show(): void
  dock(): void
  isOpen(): boolean
}

const NO_POP_OUT: PopOutWindowControls = {
  open: () => false,
  show: () => {},
  dock: () => {},
  isOpen: () => false
}

// A launch failure that carries a code reaches the renderer as a refusal with its message. A
// throw with no code is a defect, and stays one.
function launchRefusal(err: unknown): unknown {
  if (err instanceof EgressUnavailableError) {
    return new IpcFailure(err.message, 'EGRESS_UNAVAILABLE')
  }
  const { code, message } = (err ?? {}) as { code?: unknown; message?: unknown }
  return typeof code === 'string' && typeof message === 'string'
    ? new IpcFailure(message, code)
    : err
}

export function registerIpcHandlers(deps: {
  selectorLifecycle: SelectorLifecycle
  captureLifecycle: CaptureLifecycle
  recaptureService: RecaptureService
  updaterService: UpdaterService
  sessionService: SessionService
  // The launched browser (#1831). Optional so tests can register the handlers without one. The
  // app passes the one wired to the session service's end hook; one made here is not wired to it.
  launchedBrowser?: LaunchedBrowserService
  // The startup sweep's check for browsers left running from an earlier run.
  checkLeftoverBrowsers?: () => LaunchedBrowserLeftover[]
  // Optional for the same reason; with none, the panel does not pop out.
  popOut?: PopOutWindowControls
  sharingService: SharingService
  // Hand-off for a freshly committed Exhibit to the trusted-timestamp worker
  // (X26). Optional so tests without a worker can register the handlers.
  enqueueExhibitTimestamp?: (exhibitId: string) => void
  // Run after a save takes the operator name from blank to set: the signing paths that held
  // work for want of a name (X47) do it now rather than at the next launch. Optional so tests
  // can register the handlers without one.
  onOperatorNameSet?: () => Promise<void>
  // The VPN check behind the indicator and the warning (ADR-0032). Optional so tests can
  // pass a stub; the default reads this computer's routing table.
  vpnWarning?: VpnWarningService
}): void {
  const {
    selectorLifecycle,
    captureLifecycle,
    recaptureService,
    updaterService,
    sessionService,
    sharingService
  } = deps
  const vpnWarning = deps.vpnWarning ?? createVpnWarningService()
  const revealFiles = createRevealFiles(shell)
  // Cases
  registerHandlers(caseHandlers({ dialog, sessionService, remember: revealFiles.remember }))

  // Session. The extension drives sessions over HTTP; these are the renderer's
  // equivalent, backed by the same service instance.
  const sessionSnapshot = (): SessionStateEvent => {
    const { sessionActive, activeCaseId, captureCount } = sessionService.snapshot()
    return { sessionActive, activeCaseId, captureCount }
  }

  handle(IPC_CHANNELS.SESSION_SNAPSHOT, () => sessionSnapshot())

  handle(IPC_CHANNELS.SESSION_ACTIVATE_CASE, (_, caseId: string) => {
    if (!caseRepo.getCase(caseId)) throw new IpcFailure('Case not found', 'NOT_FOUND')
    sessionService.activateCase(caseId)
    return sessionSnapshot()
  })

  handle(IPC_CHANNELS.SESSION_START, () => {
    if (!sessionService.snapshot().activeCaseId) {
      throw new IpcFailure('No active case selected', 'NO_ACTIVE_CASE')
    }
    sessionService.start()
    return sessionSnapshot()
  })

  handle(IPC_CHANNELS.SESSION_STOP, () => {
    sessionService.stop()
    return sessionSnapshot()
  })

  // The launched browser (#1831)
  const launchedBrowser =
    deps.launchedBrowser ??
    createLaunchedBrowserService({
      session: sessionService,
      sessionDataPath: app.getPath('sessionData')
    })
  const { checkLeftoverBrowsers = () => [], popOut = NO_POP_OUT } = deps
  const launchableBrowsers = (): LaunchedBrowserOption[] => {
    const { launchedBrowserExecutable, launchedBrowserVersions } = settings.getSettings()
    return listLaunchableBrowsers(launchedBrowserExecutable, launchedBrowserVersions)
  }

  handle(IPC_CHANNELS.LAUNCHED_BROWSER_LIST, () => launchableBrowsers())

  handle(IPC_CHANNELS.LAUNCHED_BROWSER_CHOSEN_REFUSAL, () =>
    savedChoiceRefusal(settings.getSettings().launchedBrowserExecutable)
  )

  handle(IPC_CHANNELS.LAUNCHED_BROWSER_CHOOSE_EXECUTABLE, async () => {
    const { canceled, filePaths } = await dialog.showOpenDialog({
      title: 'Choose a browser',
      properties: ['openFile']
    })
    if (canceled || filePaths.length === 0) return null
    const check = checkChosenExecutable(filePaths[0])
    if (!check.ok) throw new IpcFailure(check.message, CHOSEN_EXECUTABLE_REFUSALS[check.code])
    const { executablePath } = check.browser
    settings.setLaunchedBrowserExecutable(executablePath)
    return launchableBrowsers().find((browser) => browser.executablePath === executablePath) ?? null
  })

  handle(IPC_CHANNELS.LAUNCHED_BROWSER_STATUS, () => launchedBrowser.status())

  handle(IPC_CHANNELS.LAUNCHED_BROWSER_LAUNCH, async (_, executablePath: string, options) => {
    const connection = (options as { connection?: unknown } | null | undefined)?.connection
    if (!BROWSER_CONNECTIONS.some((known) => known === connection)) {
      throw new IpcFailure('The launch named no known browser connection.', 'BAD_REQUEST')
    }
    const { personaId } = options
    const browser = launchableBrowsers().find((found) => found.executablePath === executablePath)
    if (!browser) {
      throw new IpcFailure(
        'Birdbrain no longer finds that browser. Choose it again in Settings.',
        'BROWSER_NOT_FOUND'
      )
    }
    try {
      return await launchedBrowser.launch(browser, {
        connection: connection as BrowserConnection,
        ...(personaId === undefined ? {} : { personaId })
      })
    } catch (err) {
      throw launchRefusal(err)
    }
  })

  handle(IPC_CHANNELS.LAUNCHED_BROWSER_CANCEL_LAUNCH, () => {
    launchedBrowser.cancelLaunch()
    return launchedBrowser.status()
  })

  handle(IPC_CHANNELS.LAUNCHED_BROWSER_END_SESSION, async () => {
    await launchedBrowser.endCaptureSession()
    return launchedBrowser.status()
  })

  handle(IPC_CHANNELS.LAUNCHED_BROWSER_CHECK_LEFTOVERS, () => checkLeftoverBrowsers())

  // The panel pops out beside an open browser only: a closing one is about to take it back.
  handle(IPC_CHANNELS.LAUNCHED_BROWSER_POP_OUT, () =>
    launchedBrowser.status().state === 'open' ? popOut.open() : false
  )
  handle(IPC_CHANNELS.LAUNCHED_BROWSER_SHOW_POP_OUT, () => popOut.show())
  handle(IPC_CHANNELS.LAUNCHED_BROWSER_DOCK, () => popOut.dock())
  handle(IPC_CHANNELS.LAUNCHED_BROWSER_POP_OUT_STATE, () => popOut.isOpen())

  // A clicked Capture (#1832). The panel names the tab before the click; main checks the tab's
  // refusals again and captures the page the tab holds when the Capture starts.
  handle(
    IPC_CHANNELS.LAUNCHED_BROWSER_CAPTURE,
    async (_, targetId: string, request: { scrollToLoad?: unknown }) => {
      if (typeof targetId !== 'string' || targetId === '') {
        throw new IpcFailure('No tab was named.', 'BAD_REQUEST')
      }
      try {
        return await launchedBrowser.capture(targetId, {
          scrollToLoad: request?.scrollToLoad === true
        })
      } catch (err) {
        throw launchRefusal(err)
      }
    }
  )

  // Captures
  handle(IPC_CHANNELS.CAPTURES_LIST, (_, caseId: string) => captureRepo.listCaptures(caseId))
  handle(IPC_CHANNELS.CAPTURES_GET, (_, id: string) => captureRepo.getCapture(id))
  handle(IPC_CHANNELS.CAPTURES_DELETE, async (_, id: string): Promise<CaptureDeleteResult> => {
    try {
      return (await captureLifecycle.delete(id)) ? { deleted: true } : { deleted: false }
    } catch (err) {
      if (err instanceof OperatorNameRequiredError) {
        return { deleted: false, reason: 'operator_name_required' }
      }
      throw err
    }
  })
  handle(IPC_CHANNELS.CAPTURES_DELETE_MANY, async (_, payload) => {
    const { caseId, captureIds } = validateBatchPayload(payload)
    try {
      return await captureLifecycle.deleteMany(caseId, captureIds)
    } catch (err) {
      if (err instanceof BatchCrossCaseError) throw new IpcFailure(err.message, 'BATCH_CROSS_CASE')
      throw err
    }
  })
  handle(IPC_CHANNELS.CAPTURES_DUPLICATE, (_, id: string) => captureLifecycle.duplicate(id))
  handle(IPC_CHANNELS.CAPTURES_SET_FAVORITE_MANY, (_, payload) => {
    const { caseId, captureIds } = validateBatchPayload(payload)
    if (typeof payload.favorite !== 'boolean') {
      throw new IpcFailure('Invalid batch payload', 'INVALID_BATCH_PAYLOAD')
    }
    const ids = snapshotSameCase(caseId, captureIds).map((c) => c.id)
    return { affected: captureRepo.setFavoriteMany(ids, payload.favorite) }
  })

  handle(IPC_CHANNELS.CAPTURES_COUNTS_BY_CASE, () => captureRepo.getCaptureCountsByCase())

  handle(IPC_CHANNELS.CAPTURES_DOWNLOAD, async (_, captureId: string): Promise<string | null> => {
    const capture = captureRepo.getCapture(captureId)
    if (!capture) return null
    // Modern captures store a raw .mhtml artifact; only legacy pre-v11 rows have .html.
    const ext = capture.format === 'mhtml' ? 'mhtml' : 'html'
    const { canceled, filePath } = await dialog.showSaveDialog({
      defaultPath: `${safeFilename(capture.title, 'capture')}.${ext}`,
      filters:
        ext === 'mhtml'
          ? [{ name: 'MHTML Archive', extensions: ['mhtml'] }]
          : [{ name: 'HTML', extensions: ['html'] }]
    })
    if (canceled || !filePath) return null
    const buffer = defaultCaptureStore.readArtifact(capture.caseId, captureId, ext)
    if (!buffer) throw new IpcFailure(`Capture file (.${ext}) not found`)
    const { writeFileSync } = await import('fs')
    writeFileSync(filePath, buffer)
    return filePath
  })

  handle(
    IPC_CHANNELS.CAPTURES_DOWNLOAD_PDF,
    async (_, captureId: string): Promise<string | null> => {
      const capture = captureRepo.getCapture(captureId)
      if (!capture) return null
      const ext = capture.format === 'mhtml' ? 'mhtml' : 'html'
      const artifact = defaultCaptureStore.artifactPaths(capture.caseId, captureId, ext)
      if (!existsSync(artifact.abs)) throw new IpcFailure(`Capture file (.${ext}) not found`)
      const { canceled, filePath } = await dialog.showSaveDialog({
        defaultPath: `${safeFilename(capture.title, 'capture')}.pdf`,
        filters: [{ name: 'PDF Document', extensions: ['pdf'] }]
      })
      if (canceled || !filePath) return null
      // The trusted-time axis on the cover comes from the case manifest, never
      // from the captures.trustedTimeStatus mirror — the mirror is rebuildable
      // and can disagree with the tokens actually retained (#509). resolveTrustedTime
      // rather than reconcileCaptureTrustedTime: an export is a read path and
      // must not write the mirror as a side effect.
      const trustedTime = resolveTrustedTime(
        join(getStorageRoot(), capture.caseId),
        capture.hash,
        exhibitRepo.getExhibit(capture.id)?.authorInstallationId
      )
      const pdf = await renderCapturePdf(capture, artifact.abs, trustedTime)
      const { writeFileSync } = await import('fs')
      writeFileSync(filePath, pdf)
      return filePath
    }
  )

  handle(
    IPC_CHANNELS.CAPTURES_DOWNLOAD_SCREENSHOT,
    async (_, captureId: string): Promise<string | null> => {
      const capture = captureRepo.getCapture(captureId)
      if (!capture) return null
      const { canceled, filePath } = await dialog.showSaveDialog({
        defaultPath: `${safeFilename(capture.title, 'capture')}.png`,
        filters: [{ name: 'PNG Image', extensions: ['png'] }]
      })
      if (canceled || !filePath) return null
      const buffer = defaultCaptureStore.readArtifact(capture.caseId, captureId, 'png')
      if (!buffer) throw new IpcFailure('Screenshot (.png) not found')
      const { writeFileSync } = await import('fs')
      writeFileSync(filePath, buffer)
      return filePath
    }
  )

  handle(IPC_CHANNELS.CAPTURES_OPEN_EXTERNAL, async (_, url: string) => {
    let parsed: URL
    try {
      parsed = new URL(url)
    } catch {
      throw new IpcFailure('Invalid URL', 'INVALID_URL')
    }

    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      throw new IpcFailure('URL protocol not allowed', 'INVALID_URL_PROTOCOL')
    }

    await shell.openExternal(url)
  })

  // Capture pipeline test
  handle(IPC_CHANNELS.CAPTURES_TEST_PIPELINE, async () => {
    const port = getCaptureServerPort()
    if (port === null) {
      return { success: false, durationMs: 0, error: SERVER_NOT_RUNNING_MSG }
    }
    try {
      const res = await fetch(`http://127.0.0.1:${port}/api/captures/test`, {
        method: 'POST',
        headers: { 'X-Birdbrain-Token': getServerToken() },
        signal: AbortSignal.timeout(SELF_TEST_TIMEOUT_MS)
      })
      // The capture server owns this response shape; res.json() is untyped, so
      // the contract entry is what pins it.
      return (await res.json()) as SelfTestResult
    } catch (err) {
      return { success: false, durationMs: 0, error: String(err) }
    }
  })

  // HTTP test (verifies Hono server is reachable)
  handle(IPC_CHANNELS.CAPTURES_TEST_HTTP, async () => {
    const start = Date.now()
    const port = getCaptureServerPort()
    if (port === null) {
      return { success: false, durationMs: Date.now() - start, error: SERVER_NOT_RUNNING_MSG }
    }
    try {
      const res = await fetch(`http://127.0.0.1:${port}/api/status`, {
        signal: AbortSignal.timeout(SELF_TEST_TIMEOUT_MS)
      })
      const ok = res.ok
      return {
        success: ok,
        durationMs: Date.now() - start,
        error: ok ? undefined : `HTTP ${res.status}`
      }
    } catch (err) {
      return { success: false, durationMs: Date.now() - start, error: String(err) }
    }
  })

  // Tags
  handle(IPC_CHANNELS.TAGS_LIST, () => tagRepo.listTags())
  handle(IPC_CHANNELS.TAGS_CREATE, (_, params: CreateTagParams) => {
    try {
      return tagRepo.createTag(params)
    } catch (err) {
      if (err instanceof tagRepo.TagNameTakenError) {
        throw new IpcFailure(err.message, 'TAG_NAME_TAKEN')
      }
      throw err
    }
  })
  handle(IPC_CHANNELS.TAGS_UPDATE, (_, params: UpdateTagParams) => tagRepo.updateTag(params))
  handle(IPC_CHANNELS.TAGS_DELETE, (_, id: string) => tagRepo.deleteTag(id))
  handle(IPC_CHANNELS.TAGS_ADD_TO_CAPTURE, (_, params: CaptureTagParams) => {
    tagRepo.addTagToCapture(params)
  })
  handle(IPC_CHANNELS.TAGS_REMOVE_FROM_CAPTURE, (_, params: CaptureTagParams) => {
    tagRepo.removeTagFromCapture(params)
  })
  handle(IPC_CHANNELS.TAGS_GET_FOR_CAPTURE, (_, captureId: string) =>
    tagRepo.getTagsForCapture(captureId)
  )
  handle(IPC_CHANNELS.TAGS_COUNT_FOR_CASE, (_, caseId: string) =>
    tagRepo.getTagCountForCase(caseId)
  )
  handle(IPC_CHANNELS.TAGS_USAGE_COUNTS_FOR_CASE, (_, caseId: string) =>
    tagRepo.getTagUsageCountsForCase(caseId)
  )
  handle(IPC_CHANNELS.TAGS_CAPTURE_MATRIX, (_, caseId: string, limit: number) =>
    tagRepo.getTagCaptureMatrix(caseId, limit)
  )
  handle(IPC_CHANNELS.TAGS_CAPTURES_WITH_ANY_TAG, (_, caseId: string, tagIds: string[]) =>
    tagRepo.getCapturesWithAnyTag(caseId, tagIds)
  )

  // Personas (#1497). The file dialog opens here so the renderer never names
  // a path and the file's bytes never cross IPC; the service reads, loads
  // into the partition and drops them. Delete clears the partition first.
  handle(IPC_CHANNELS.PERSONAS_LIST, () => personaRepo.listPersonas())
  handle(IPC_CHANNELS.PERSONAS_CREATE, (_, params: CreatePersonaParams) => {
    const label = params.label.trim()
    if (!label) throw new IpcFailure('A persona needs a label', 'PERSONA_LABEL_REQUIRED')
    return personaRepo.createPersona({ label, notes: params.notes })
  })
  handle(IPC_CHANNELS.PERSONAS_UPDATE, (_, params: UpdatePersonaParams) => {
    const label = params.label?.trim()
    if (label === '') throw new IpcFailure('A persona needs a label', 'PERSONA_LABEL_REQUIRED')
    return personaRepo.updatePersona({ ...params, ...(label !== undefined ? { label } : {}) })
  })
  // A Persona whose launched browser holds the slot keeps its browser profile.
  const refuseWhileLaunched = (personaId: string): void => {
    const persona = launchedBrowser.launchedPersona()
    if (persona?.id !== personaId) return
    throw new IpcFailure(
      `${persona.label}'s browser is open. End the Capture Session before deleting this Persona.`,
      'PERSONA_BROWSER_OPEN'
    )
  }
  // The slot check and the profile lock check run before anything changes, and from that turn
  // until the delete settles no launch takes the Persona, so its browser cannot refuse the delete
  // after a render stopped or the partition cleared (#1833). The queue then ends every render on
  // the Persona's session and starts none until the session is cleared and the row is deleted.
  handle(IPC_CHANNELS.PERSONAS_DELETE, async (_, id: string) => {
    refuseWhileLaunched(id)
    refuseHeldPersonaProfiles(app.getPath('sessionData'), id)
    const release = launchedBrowser.holdForDeletion(id)
    try {
      return await recaptureService.withPersonaStopped(id, () => personaSessions.clearPersona(id))
    } finally {
      release()
    }
  })
  // The import seeds the partition and then each browser family's profile (#1833). It is refused
  // before anything changes while the Persona's browser holds the slot or a browser left from an
  // earlier run holds its profile, and from that turn no launch takes the Persona until it settles.
  handle(IPC_CHANNELS.PERSONAS_IMPORT, async (_, personaId: string) => {
    const { canceled, filePaths } = await dialog.showOpenDialog({
      title: 'Import cookies',
      filters: [
        { name: 'Cookie exports', extensions: ['txt', 'json'] },
        { name: 'All files', extensions: ['*'] }
      ],
      properties: ['openFile']
    })
    if (canceled || filePaths.length === 0) return null
    const launched = launchedBrowser.launchedPersona()
    if (launched?.id === personaId) {
      throw new IpcFailure(
        `Not imported. ${launched.label}'s launched browser is open. Close it and import again. ` +
          'Nothing changed.',
        'PERSONA_BROWSER_OPEN'
      )
    }
    refuseHeldPersonaProfiles(app.getPath('sessionData'), personaId)
    const release = launchedBrowser.holdForImport(personaId)
    try {
      return await personaSessions.importCookies(personaId, filePaths[0], {
        seedProfiles: (cookies) =>
          launchedBrowser.seedPersonaProfiles(
            personaId,
            seedingBrowsers(launchableBrowsers()),
            cookies
          )
      })
    } catch (err) {
      if (err instanceof UnsupportedCookieFileError) {
        throw new IpcFailure(err.message, 'PERSONA_COOKIE_FILE_UNSUPPORTED')
      }
      if (err instanceof personaSessions.PersonaNotFoundError) {
        throw new IpcFailure(err.message, 'PERSONA_NOT_FOUND')
      }
      throw err
    } finally {
      release()
    }
  })
  handle(IPC_CHANNELS.PERSONAS_STORAGE_STATE, () => personaSessions.getPersonaStorageState())
  handle(IPC_CHANNELS.PERSONAS_DESCRIBE, async (_, personaId: string) => {
    try {
      return await personaSessions.describePersona(personaId)
    } catch (err) {
      if (err instanceof personaSessions.PersonaNotFoundError) {
        throw new IpcFailure(err.message, 'PERSONA_NOT_FOUND')
      }
      throw err
    }
  })
  // Note-level tags (#391). A payload channel, so it gets the same shape check
  // the other payload channels get: a missing noteId would otherwise reach the
  // repo and come back as a foreign-key error the renderer cannot interpret.
  handle(IPC_CHANNELS.TAGS_APPLY_TO_NOTE, (_, params: ApplyTagToNoteParams) => {
    const p = params as Partial<ApplyTagToNoteParams> | null | undefined
    if (!p || typeof p.noteId !== 'string' || typeof p.name !== 'string' || !p.name.trim()) {
      throw new IpcFailure('Invalid note tag payload', 'INVALID_NOTE_TAG_PAYLOAD')
    }
    try {
      return applyTagToNote({ noteId: p.noteId, name: p.name })
    } catch (err) {
      if (err instanceof NoteNotFoundError) {
        throw new IpcFailure(err.message, 'NOTE_NOT_FOUND')
      }
      throw err
    }
  })
  handle(IPC_CHANNELS.TAGS_REMOVE_FROM_NOTE, (_, params: NoteTagParams) => {
    tagRepo.removeTagFromNote(params)
  })
  handle(IPC_CHANNELS.TAGS_GET_FOR_NOTE, (_, noteId: string) => tagRepo.getTagsForNote(noteId))
  handle(IPC_CHANNELS.TAGS_ADD_TO_CAPTURES, (_, payload) => {
    const { caseId, captureIds } = validateBatchPayload(payload)
    if (typeof payload.tagId !== 'string') {
      throw new IpcFailure('Invalid batch payload', 'INVALID_BATCH_PAYLOAD')
    }
    const ids = snapshotSameCase(caseId, captureIds).map((c) => c.id)
    return { affected: tagRepo.addTagToCaptures(ids, payload.tagId) }
  })
  // Batch untag (#665). Same guards as its add counterpart, for the same
  // reason: the same-case snapshot is what stops a selection reaching another
  // case's captures.
  handle(IPC_CHANNELS.TAGS_REMOVE_FROM_CAPTURES, (_, payload) => {
    const { caseId, captureIds } = validateBatchPayload(payload)
    if (typeof payload.tagId !== 'string') {
      throw new IpcFailure('Invalid batch payload', 'INVALID_BATCH_PAYLOAD')
    }
    const ids = snapshotSameCase(caseId, captureIds).map((c) => c.id)
    return { affected: tagRepo.removeTagFromCaptures(ids, payload.tagId) }
  })
  handle(IPC_CHANNELS.TAGS_COUNTS_FOR_CAPTURES, (_, payload) => {
    const { caseId, captureIds } = validateBatchPayload(payload)
    const ids = snapshotSameCase(caseId, captureIds).map((c) => c.id)
    return tagRepo.getTagCountsForCaptures(ids)
  })
  // Create-or-reuse by name (#665). The name is trimmed here rather than in
  // the renderer so every caller of the channel gets the same identity, and a
  // whitespace-only name is refused rather than stored.
  handle(IPC_CHANNELS.TAGS_FIND_OR_CREATE, (_, params: CreateTagParams) => {
    const p = params as Partial<CreateTagParams> | null | undefined
    if (!p || typeof p.name !== 'string' || !p.name.trim()) {
      throw new IpcFailure('Invalid tag payload', 'INVALID_TAG_PAYLOAD')
    }
    return tagRepo.findOrCreateTagByName(p.name.trim(), p.color)
  })
  // Merge tags (#828). A payload channel, so it gets the shape check; the
  // self-merge refusal is here as well as in the repo because the two failures
  // deserve different messages — the repo's undefined cannot say which
  // precondition broke.
  handle(IPC_CHANNELS.TAGS_MERGE, (_, params: MergeTagsParams) => {
    const p = params as Partial<MergeTagsParams> | null | undefined
    if (!p || typeof p.sourceId !== 'string' || typeof p.targetId !== 'string') {
      throw new IpcFailure('Invalid merge payload', 'INVALID_MERGE_PAYLOAD')
    }
    if (p.sourceId === p.targetId) {
      throw new IpcFailure('Cannot merge a tag into itself', 'TAG_MERGE_SELF')
    }
    const result = tagRepo.mergeTags({ sourceId: p.sourceId, targetId: p.targetId })
    if (!result) {
      throw new IpcFailure('Source or target tag not found', 'TAG_NOT_FOUND')
    }
    return result
  })

  // Selectors
  // A regex that does not compile matches nothing (safeRegexTest swallows the
  // SyntaxError), so saving one would report the term as absent (#1754).
  function refuseInvalidRegex(pattern: string, isRegex: boolean | undefined): void {
    if (!isRegex) return
    const reason = regexPatternError(pattern)
    if (reason) {
      throw new IpcFailure(
        `‘${pattern}’ is not a valid regular expression: ${reason}`,
        'SELECTOR_PATTERN_INVALID'
      )
    }
  }
  handle(IPC_CHANNELS.SELECTORS_LIST, (_, caseId: string) => selectorRepo.listSelectors(caseId))
  handle(IPC_CHANNELS.SELECTORS_GET, (_, id: string) => selectorRepo.getSelector(id))
  handle(IPC_CHANNELS.SELECTORS_CREATE, (_, params: CreateSelectorParams) => {
    // An empty pattern is a substring of every text: it would match every
    // capture, and the extension's page scan never advances past it. The
    // extension's HTTP route already refuses one through its schema.
    if (typeof params?.pattern !== 'string' || params.pattern.trim() === '') {
      throw new IpcFailure('A selector needs a pattern', 'SELECTOR_PATTERN_EMPTY')
    }
    refuseInvalidRegex(params.pattern, params.isRegex)
    return selectorLifecycle.createSelector(params)
  })
  handle(IPC_CHANNELS.SELECTORS_BULK_CREATE, (_, params: BulkCreateSelectorsParams) => {
    for (const selector of params?.selectors ?? []) {
      refuseInvalidRegex(selector.pattern, selector.isRegex)
    }
    return selectorLifecycle.bulkCreateSelectors(params)
  })
  handle(IPC_CHANNELS.SELECTORS_UPDATE, (_, params: UpdateSelectorParams) => {
    // Checked against the result of the update, not the payload alone: turning
    // regex on for an exact-text pattern such as 'a(b' sends no pattern at all.
    const existing = params?.id ? selectorRepo.getSelector(params.id) : undefined
    if (existing && (params.pattern !== undefined || params.isRegex !== undefined)) {
      refuseInvalidRegex(params.pattern ?? existing.pattern, params.isRegex ?? existing.isRegex)
    }
    return selectorLifecycle.updateSelector(params)
  })
  handle(IPC_CHANNELS.SELECTORS_RESCAN, (_, id: string) => selectorLifecycle.rescanSelector(id))
  handle(IPC_CHANNELS.SELECTORS_DELETE, (_, id: string) => selectorRepo.deleteSelector(id))
  handle(IPC_CHANNELS.SELECTORS_LIST_ACTIVE, () => {
    const { activeCaseId } = sessionService.snapshot()
    return selectorRepo.listActiveSelectors(activeCaseId ?? undefined)
  })
  handle(IPC_CHANNELS.SELECTORS_MATCH_COUNTS, (_, caseId: string) =>
    selectorRepo.getSelectorMatchCounts(caseId)
  )
  handle(IPC_CHANNELS.SELECTORS_MATCHING_CAPTURES, (_, caseId: string, selectorIds: string[]) =>
    selectorRepo.getCapturesMatchingSelectors(caseId, selectorIds)
  )
  handle(IPC_CHANNELS.SELECTORS_COVERAGE, (_, caseId: string) =>
    selectorRepo.getSelectorCoverage(caseId)
  )
  handle(IPC_CHANNELS.SELECTORS_CAPTURE_MATRIX, (_, caseId: string, limit: number) =>
    selectorRepo.getSelectorCaptureMatrix(caseId, limit)
  )
  handle(IPC_CHANNELS.SELECTORS_EXPORT_MATCHES, async (_, caseId: string, selectorId?: string) => {
    const caseRow = caseRepo.getCase(caseId)
    if (!caseRow) return { exported: false }
    const rows = selectorRepo.getSelectorMatchesForExport(caseId, selectorId)
    const csv = buildCsv(
      [
        'Selector Pattern',
        'Selector Label',
        'Type',
        'Capture URL',
        'Capture Title',
        'Capture Timestamp'
      ],
      rows.map((r) => [
        r.selectorPattern,
        r.selectorLabel ?? '',
        r.isRegex ? 'regex' : 'text',
        r.captureUrl,
        r.captureTitle ?? '',
        r.captureTimestamp
      ])
    )
    const safeName = safeFilename(caseRow.name, 'case')
    // Named after the selector when the export is scoped to one (#400), so the
    // file on disk says what it holds rather than implying the whole case.
    const scoped = selectorId ? selectorRepo.getSelector(selectorId) : undefined
    const suffix = scoped
      ? `_${safeFilename(scoped.label || scoped.pattern, 'selector')}_matches`
      : '_selector_matches'
    const { canceled, filePath } = await dialog.showSaveDialog({
      defaultPath: `${safeName}${suffix}.csv`,
      filters: [{ name: 'CSV', extensions: ['csv'] }]
    })
    if (canceled || !filePath) return { exported: false }
    const { writeFileSync } = await import('fs')
    writeFileSync(filePath, csv, 'utf-8')
    return { exported: true, path: filePath }
  })

  // Notes
  handle(IPC_CHANNELS.NOTES_LIST, (_, caseId: string) => noteRepo.listNotes(caseId))
  handle(IPC_CHANNELS.NOTES_GET, (_, id: string) => noteRepo.getNote(id))
  // A cross-case anchor (#234) or Mention (#389) is the note-write failure
  // mode that needs a structured IpcFailure rather than a rejected promise,
  // so the renderer can branch on it explicitly instead of treating it as an
  // unexpected error.
  function rethrowNoteCaseMismatch(err: unknown): never {
    if (err instanceof noteRepo.AnchorCaseMismatchError) {
      throw new IpcFailure(err.message, 'ANCHOR_CASE_MISMATCH')
    }
    if (err instanceof noteReferenceRepo.MentionCaseMismatchError) {
      throw new IpcFailure(err.message, 'MENTION_CASE_MISMATCH')
    }
    throw err
  }
  handle(IPC_CHANNELS.NOTES_CREATE, (_, params: CreateNoteParams) => {
    try {
      return noteRepo.createNote(params)
    } catch (err) {
      rethrowNoteCaseMismatch(err)
    }
  })
  handle(IPC_CHANNELS.NOTES_UPDATE, (_, params: UpdateNoteParams) => {
    try {
      return noteRepo.updateNote(params)
    } catch (err) {
      rethrowNoteCaseMismatch(err)
    }
  })
  handle(IPC_CHANNELS.NOTES_DELETE, (_, id: string) => noteRepo.deleteNote(id))
  handle(IPC_CHANNELS.NOTES_COUNT, (_, caseId: string) => noteRepo.getNoteCount(caseId))
  handle(IPC_CHANNELS.NOTES_REFERENCES, (_, noteId: string) =>
    noteReferenceRepo.referencesForNote(noteId)
  )
  // The one new reference channel taking a payload object rather than a bare
  // id, so it gets the shape check the other payload channels get (#394's
  // validateBatchPayload, recapture, wayback): a targetType off the enum would
  // otherwise reach the query and come back as an honest-looking empty list.
  handle(IPC_CHANNELS.NOTES_BACKLINKS, (_, params: NoteBacklinksParams) => {
    const p = params as Partial<NoteBacklinksParams> | null | undefined
    if (
      !p ||
      typeof p.caseId !== 'string' ||
      typeof p.targetId !== 'string' ||
      !(MENTION_TARGET_TYPES as readonly unknown[]).includes(p.targetType)
    ) {
      throw new IpcFailure('Invalid backlinks payload', 'INVALID_BACKLINKS_PAYLOAD')
    }
    return noteReferenceRepo.backlinksForTarget(p as NoteBacklinksParams)
  })
  handle(IPC_CHANNELS.NOTES_BACKLINK_COUNTS, (_, caseId: string) =>
    noteReferenceRepo.backlinkCountsForCase(caseId)
  )
  handle(IPC_CHANNELS.NOTES_REFERENCE_EDGES, (_, caseId: string) => {
    if (typeof caseId !== 'string') {
      throw new IpcFailure('Invalid caseId: expected string')
    }
    return noteReferenceRepo.referenceEdgesForCase(caseId)
  })
  handle(IPC_CHANNELS.NOTES_SEARCH, (_, caseId: string, query: string) => {
    try {
      return noteRepo.searchNotes(caseId, query)
    } catch {
      // FTS5 still throws on a query toFtsMatchQuery leaves invalid, such as a dangling
      // `foo AND`. An empty array here would read as "no matches", so report the failure.
      throw new IpcFailure('Search could not run', 'SEARCH_FAILED')
    }
  })

  // Wayback Machine corroboration
  handle(IPC_CHANNELS.WAYBACK_LOOKUP, async (_, captureId: string) => {
    const capture = captureRepo.getCapture(captureId)
    if (!capture) throw new IpcFailure('Capture not found', 'NOT_FOUND')
    try {
      // The lookup follows the Egress (ADR-0032); through a stopped proxy it fails here.
      return await lookupSnapshots(capture.url, capture.timestamp, { fetchImpl: egressFetch })
    } catch (err) {
      throw new IpcFailure(
        err instanceof Error ? err.message : 'Wayback lookup failed',
        'WAYBACK_LOOKUP_FAILED'
      )
    }
  })

  // A link in a stored page (#1737). Each lookup discloses the address to archive.org, so
  // main refuses here what the link menu refuses, by the same rule, before any request.
  // The stored page's capture time is the moment the snapshots are ranked against.
  handle(IPC_CHANNELS.WAYBACK_LOOKUP_LINK, async (_, params: LookupWaybackLinkParams) => {
    const p = params as Partial<LookupWaybackLinkParams> | null | undefined
    if (!p || typeof p.captureId !== 'string' || typeof p.url !== 'string') {
      throw new IpcFailure('Invalid Wayback link payload', 'INVALID_WAYBACK_LINK_PAYLOAD')
    }
    const capture = captureRepo.getCapture(p.captureId)
    if (!capture) throw new IpcFailure('Capture not found', 'NOT_FOUND')
    const refused = captureLinkBlockReason(p.url)
    if (refused) throw new IpcFailure(refused, 'WAYBACK_LINK_REFUSED')
    try {
      return await lookupLinkSnapshots(p.url, capture.timestamp, egressFetch)
    } catch (err) {
      throw new IpcFailure(
        err instanceof Error ? err.message : 'Wayback lookup failed',
        'WAYBACK_LOOKUP_FAILED'
      )
    }
  })

  // Every listed link of a stored page (#1738), one batch at a time, so archive.org never
  // sees two batches' requests interleaved. Main takes the list the confirmation showed
  // and sends it whole or not at all (`confirmedBatchRefusal`); the Egress must still be
  // the route the Operator confirmed, and the window that asked must still be there.
  let linkBatch: { captureId: string; controller: AbortController } | null = null
  handle(IPC_CHANNELS.WAYBACK_LOOKUP_LINKS, async (event, params: LookupWaybackLinksParams) => {
    const p = params as Partial<LookupWaybackLinksParams> | null | undefined
    if (
      !p ||
      typeof p.captureId !== 'string' ||
      !Array.isArray(p.urls) ||
      typeof p.egress !== 'object' ||
      p.egress === null
    ) {
      throw new IpcFailure('Invalid Wayback batch payload', 'INVALID_WAYBACK_LINK_PAYLOAD')
    }
    // Bounded before any entry is read.
    if (p.urls.length > WAYBACK_LINK_BATCH_CAP) {
      throw new IpcFailure(
        `A Wayback batch sends at most ${WAYBACK_LINK_BATCH_CAP} addresses`,
        'WAYBACK_BATCH_TOO_LARGE'
      )
    }
    if (!p.urls.every((url) => typeof url === 'string')) {
      throw new IpcFailure('Invalid Wayback batch payload', 'INVALID_WAYBACK_LINK_PAYLOAD')
    }
    const { captureId, urls, egress } = p as LookupWaybackLinksParams
    const refused = confirmedBatchRefusal(urls)
    if (refused) throw new IpcFailure(refused, 'WAYBACK_LINK_REFUSED')
    const capture = captureRepo.getCapture(captureId)
    if (!capture) throw new IpcFailure('Capture not found', 'NOT_FOUND')
    if (linkBatch) {
      throw new IpcFailure('A Wayback batch is already running', 'WAYBACK_BATCH_RUNNING')
    }
    const routeHolds = () => egressRouteMatches(currentEgress(), egress)
    if (!routeHolds()) {
      throw new IpcFailure(
        'The Egress setting is not the route you confirmed, so nothing was sent',
        'WAYBACK_EGRESS_CHANGED'
      )
    }
    const controller = new AbortController()
    linkBatch = { captureId, controller }
    // The Cancel control lives in the window that asked. When that window closes, crashes
    // or loads a new document, nothing is left on screen to stop the batch, so it stops.
    const { sender } = event
    const stop = () => controller.abort()
    const stopOnNewDocument = ({
      isMainFrame,
      isSameDocument
    }: {
      isMainFrame: boolean
      isSameDocument: boolean
    }) => {
      if (isMainFrame && !isSameDocument) controller.abort()
    }
    sender.on('destroyed', stop)
    sender.on('render-process-gone', stop)
    sender.on('did-start-navigation', stopOnNewDocument)
    try {
      return await runLinkBatch({
        urls,
        pageCapturedAt: capture.timestamp,
        fetchImpl: egressFetch,
        signal: controller.signal,
        routeHolds,
        onUpdate: (update) => {
          if (sender.isDestroyed()) return
          sendEvent(sender, IPC_CHANNELS.WAYBACK_LINK_PROGRESS, { captureId, ...update })
        }
      })
    } finally {
      sender.removeListener('destroyed', stop)
      sender.removeListener('render-process-gone', stop)
      sender.removeListener('did-start-navigation', stopOnNewDocument)
      linkBatch = null
    }
  })

  handle(IPC_CHANNELS.WAYBACK_CANCEL_LOOKUP_LINKS, (_, captureId: string) => {
    if (linkBatch?.captureId !== captureId) return false
    linkBatch.controller.abort()
    return true
  })

  handle(IPC_CHANNELS.WAYBACK_LIST, (_, captureId: string) =>
    waybackRefRepo.listWaybackRefs(captureId)
  )

  handle(IPC_CHANNELS.WAYBACK_LIST_FOR_CASE, (_, caseId: string) =>
    waybackRefRepo.listWaybackRefsForCase(caseId)
  )

  handle(IPC_CHANNELS.WAYBACK_PIN, async (_, params: PinWaybackSnapshotParams) => {
    const capture = captureRepo.getCapture(params.captureId)
    if (!capture) throw new IpcFailure('Capture not found', 'NOT_FOUND')
    // The snapshot/checkedAt provenance arrives over IPC from the renderer.
    // Reject malformed or internally-inconsistent input before persisting so a
    // buggy renderer can't pin a forged reference. (No re-lookup: a pin must not
    // disclose the URL to archive.org.)
    if (!isPersistableSnapshot(params.snapshot, params.checkedAt)) {
      throw new IpcFailure('Invalid Wayback snapshot', 'WAYBACK_INVALID_SNAPSHOT')
    }
    return waybackRefRepo.createWaybackRef({
      captureId: params.captureId,
      snapshot: params.snapshot,
      checkedAt: params.checkedAt
    })
  })

  handle(IPC_CHANNELS.WAYBACK_UNPIN, async (_, refId: string) =>
    waybackRefRepo.deleteWaybackRef(refId)
  )

  // Annotations
  handle(IPC_CHANNELS.ANNOTATIONS_GET, (_, captureId: string) =>
    annotations.getAnnotations(captureId)
  )
  handle(IPC_CHANNELS.ANNOTATIONS_SAVE, (_, params: SaveAnnotationsParams) =>
    annotations.saveAnnotations(params)
  )
  handle(IPC_CHANNELS.ANNOTATIONS_DELETE, (_, captureId: string) => {
    annotations.deleteAnnotations(captureId)
  })
  handle(IPC_CHANNELS.ANNOTATIONS_UPSERT_PIN, (_, params: UpsertAnnotationPinParams) =>
    annotations.upsertPin(params)
  )
  handle(IPC_CHANNELS.ANNOTATIONS_DELETE_PIN, (_, pinId: string) => {
    annotations.deletePin(pinId)
  })

  // Extension
  handle(IPC_CHANNELS.EXTENSION_PATH, () => {
    if (!extensionPathExists()) {
      throw new IpcFailure('Extension directory not found', 'EXT_NOT_FOUND')
    }
    return getExtensionPath()
  })

  handle(IPC_CHANNELS.EXTENSION_OPEN_FOLDER, async () => {
    const extPath = getExtensionPath()
    if (!extensionPathExists()) {
      throw new IpcFailure('Extension directory not found', 'EXT_NOT_FOUND')
    }
    const openError = await shell.openPath(extPath)
    if (openError) {
      throw new IpcFailure(openError, 'OPEN_PATH_FAILED')
    }
  })

  // Captures - get content
  handle(
    IPC_CHANNELS.CAPTURES_GET_CONTENT,
    (_, captureId: string, type: 'html' | 'png' | 'txt') => {
      const capture = captureRepo.getCapture(captureId)
      if (!capture) return null
      const buffer = defaultCaptureStore.readArtifact(capture.caseId, captureId, type)
      if (!buffer) return null
      if (type === 'png') return buffer.toString('base64')
      return buffer.toString('utf-8')
    }
  )

  // Captures - get thumbnail
  handle(IPC_CHANNELS.CAPTURES_GET_THUMBNAIL, async (_, captureId: string) => {
    try {
      const capture = captureRepo.getCapture(captureId)
      if (!capture) return null
      const received = typeof exhibitRepo.getExhibit(captureId)?.authorInstallationId === 'string'
      const buffer = await getThumbnail(capture.caseId, captureId, defaultCaptureStore, {
        persist: !received
      })
      if (!buffer) return null
      return buffer.toString('base64')
    } catch (err) {
      logger.error('ipc', 'ipc.handler_threw', { captureId: ident(captureId) }, err)
      return null
    }
  })

  // Captures - get matching selectors
  handle(IPC_CHANNELS.CAPTURES_GET_MATCHING_SELECTORS, (_, captureId: string) => {
    return selectorRepo.getCaptureMatchingSelectors(captureId)
  })

  // Captures - favorites
  handle(IPC_CHANNELS.CAPTURES_TOGGLE_FAVORITE, (_, captureId: string) =>
    captureRepo.toggleFavorite(captureId)
  )

  handle(IPC_CHANNELS.CAPTURES_IS_FAVORITE, (_, captureId: string) =>
    captureRepo.isFavorite(captureId)
  )

  handle(IPC_CHANNELS.CAPTURES_LIST_FAVORITES, (_, caseId: string) =>
    captureRepo.listFavorites(caseId)
  )

  handle(IPC_CHANNELS.CAPTURES_GET_MHTML_URL, (_, captureId: string): string | null => {
    const capture = captureRepo.getCapture(captureId)
    if (!capture || !capture.mhtmlPath) return null
    const abs = defaultCaptureStore.resolveAbsolute(capture.mhtmlPath)
    // The Page tab reports null as a missing archive (#1128), so a file that is not
    // there is the only null; existsSync would read any failed stat as absent.
    try {
      statSync(abs)
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null
      throw err
    }
    return pathToFileURL(abs).toString()
  })

  // The pre-v11 `format: 'html'` artefact, as a file URL for the legacy viewer's
  // guest (#906). Resolved through artifactPaths rather than capture.htmlPath so it
  // answers for exactly the file captures:getContent reads: a row whose htmlPath is
  // unset or stale still has its bytes at the store's deterministic location, and
  // gating on the column would blank a capture that renders today.
  handle(IPC_CHANNELS.CAPTURES_GET_HTML_URL, (_, captureId: string): string | null => {
    const capture = captureRepo.getCapture(captureId)
    if (!capture) return null
    const { abs } = defaultCaptureStore.artifactPaths(capture.caseId, captureId, 'html')
    if (!existsSync(abs)) return null
    return pathToFileURL(abs).toString()
  })

  // The stored page's links for the Links tab (#1708): derived on demand, never stored.
  handle(IPC_CHANNELS.CAPTURES_GET_LINKS, (_, captureId: string) =>
    readCaptureLinks(captureRepo.getCapture(captureId))
  )

  // The stored MHTML's parts for the MHTML Parts tab (#991): read on demand, writes nothing.
  handle(IPC_CHANNELS.CAPTURES_LIST_MHTML_PARTS, (_, captureId: string) =>
    readMhtmlParts(captureRepo.getCapture(captureId))
  )

  // How the Capture was taken, from its signed entry (#1816): read on demand, writes nothing.
  handle(IPC_CHANNELS.CAPTURES_GET_METHOD_FACTS, (_, captureId: string) =>
    readCaptureMethodFacts(captureId)
  )

  handle(IPC_CHANNELS.CAPTURES_VERIFY, (_, captureId: string) => captureLifecycle.verify(captureId))

  // Recapture
  handle(IPC_CHANNELS.RECAPTURE_ENQUEUE, (_, payload: RecaptureEnqueuePayload) => {
    if (!payload || !Array.isArray(payload.urls) || typeof payload.caseId !== 'string') {
      throw new IpcFailure('Invalid recapture payload', 'INVALID_RECAPTURE_PAYLOAD')
    }
    refuseBlankRecaptureLink(payload.supersedesCaptureId)
    const personaId = recapturePersonaId(payload.personaId)
    if (payload.linkedFrom !== undefined) return recaptureService.enqueueLink(payload)
    const jobs = payload.urls.map((url) => ({
      url,
      caseId: payload.caseId,
      supersedesCaptureId: payload.supersedesCaptureId
    }))
    return personaId === undefined
      ? recaptureService.enqueue(jobs)
      : recaptureService.enqueue(jobs, { personaId })
  })

  // Batch recapture (#394): fan the snapshot out to the existing queue, one job
  // per capture superseding itself. Stale ids are dropped; the queue's own
  // EnqueueResult reports what it accepted.
  handle(IPC_CHANNELS.RECAPTURE_ENQUEUE_CAPTURES, (_, payload) => {
    const { caseId, captureIds } = validateBatchPayload(payload)
    const jobs = snapshotSameCase(caseId, captureIds).map((capture) => ({
      url: capture.url,
      caseId,
      supersedesCaptureId: capture.id
    }))
    for (const { supersedesCaptureId } of jobs) refuseBlankRecaptureLink(supersedesCaptureId)
    // Read here and not in `validateBatchPayload`, which the delete, favorite and tag channels
    // share: a Persona id on one of those names nothing.
    const personaId = recapturePersonaId((payload as RecaptureCapturesPayload).personaId)
    return personaId === undefined
      ? recaptureService.enqueue(jobs)
      : recaptureService.enqueue(jobs, { personaId })
  })

  handle(IPC_CHANNELS.RECAPTURE_QUEUE_STATUS, () => recaptureService.status())

  // A Case or a Batch, never both: the renderer reloads a job list it lost to a reload or a restart.
  handle(IPC_CHANNELS.RECAPTURE_LIST_JOBS, (_, query: unknown) => {
    const caseId = idField(query, 'caseId')
    const batchId = idField(query, 'batchId')
    if (caseId !== undefined && batchId === undefined) return recaptureService.listJobs({ caseId })
    if (batchId !== undefined && caseId === undefined) return recaptureService.listJobs({ batchId })
    throw new IpcFailure('Invalid job query', 'INVALID_RECAPTURE_PAYLOAD')
  })

  handle(IPC_CHANNELS.RECAPTURE_RESUME, (_, payload: unknown) => {
    const batchId = idField(payload, 'batchId')
    if (batchId === undefined) throw new IpcFailure('Invalid batch', 'INVALID_RECAPTURE_PAYLOAD')
    return recaptureService.resume(batchId)
  })

  handle(IPC_CHANNELS.RECAPTURE_DISMISS, (_, target: unknown) =>
    recaptureService.dismiss(jobTarget(target, 'Invalid dismiss target'))
  )

  handle(IPC_CHANNELS.RECAPTURE_CANCEL, (_, target: unknown) =>
    recaptureService.cancel(jobTarget(target, 'Invalid cancel target'))
  )

  // The renderer passes the VPN warning before it asks, as for an enqueue: a retry sends requests.
  handle(IPC_CHANNELS.RECAPTURE_RETRY, (_, target: unknown) =>
    recaptureService.retry(jobTarget(target, 'Invalid retry target'))
  )

  // Search
  handle(IPC_CHANNELS.SEARCH, (_, caseId: string, query: string) => {
    try {
      return captureRepo.searchCaptures(query, caseId)
    } catch {
      // See NOTES_SEARCH: a failed search must not look like an empty one.
      throw new IpcFailure('Search could not run', 'SEARCH_FAILED')
    }
  })

  // Settings
  handle(IPC_CHANNELS.SETTINGS_GET, () => settings.getSettings())
  handle(IPC_CHANNELS.SETTINGS_UPDATE, async (_, partial: Partial<BirdbrainSettings>) => {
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
    // Trusted-time retries start in the background and may finish after the answer.
    if (!hadOperatorName && trimmedOperatorName() !== '') {
      await deps.onOperatorNameSet?.()
      // The renderer writes each answer over its whole settings cache, so a save that landed
      // during the wait must not be undone by values read before it (#2264).
      return settings.getSettings()
    }
    return updated
  })
  handle(IPC_CHANNELS.SETTINGS_RESET, () => {
    const reset = settings.resetSettings()
    // Reset reverts the channel + auto-check policy, so reconfigure the updater.
    updaterService.applySettingsChange(reset)
    return reset
  })
  handle(IPC_CHANNELS.SETTINGS_GET_IDENTITY, () => {
    const s = settings.getSettings()
    return {
      installationId: getInstallationId(),
      operatorName: s.operatorName ?? '',
      operatorRole: s.operatorRole ?? '',
      operatorOrganization: s.operatorOrganization ?? ''
    }
  })
  handle(IPC_CHANNELS.SETTINGS_CHOOSE_STORAGE_PATH, async () => {
    const result = await dialog.showOpenDialog({
      properties: ['openDirectory'],
      title: 'Choose Storage Location'
    })
    if (result.canceled || result.filePaths.length === 0) return null
    return result.filePaths[0]
  })

  // Export
  registerHandlers(exportHandlers({ dialog, captureLifecycle, remember: revealFiles.remember }))

  // Shell — reveal/open a file the main process just wrote (export completion).
  registerHandlers(revealFiles.handlers)

  // The startup recovery window's channels (#1739) refuse once the app has started.
  registerHandlers(closedDbRecoveryHandlers())

  // Exhibits (ADR-0023). The inventory returns anchored and pooled rows in one
  // list; the snapshot is the only place chain state is computed, so the
  // renderer never derives a verdict of its own.
  handle(IPC_CHANNELS.EXHIBITS_INVENTORY, (_, caseId: string) => getCaseInventory(caseId))
  handle(IPC_CHANNELS.EXHIBITS_VERIFY, (_, caseId: string, exhibitId: string) =>
    verifyExhibit(caseId, exhibitId)
  )
  handle(IPC_CHANNELS.MANIFEST_SNAPSHOT, (_, caseId: string) => getManifestSnapshot(caseId))

  // Shared Cases (#1512, #1810, #1809). A SharingError becomes the structured
  // refusal under its code, as the batch handlers do for BatchCrossCaseError;
  // anything else is this installation's failure and surfaces as such.
  const sharing = async <T>(run: () => T | Promise<T>): Promise<T> => {
    try {
      return await run()
    } catch (err) {
      if (err instanceof SharingError) throw new IpcFailure(err.message, err.code)
      throw err
    }
  }
  const existingCaseOrThrow = (caseId: string): void => {
    if (!caseRepo.getCase(caseId)) throw new IpcFailure('Case not found', 'NOT_FOUND')
  }
  handle(IPC_CHANNELS.SHARING_GET_SYNC_STATE, (_, caseId: string) => getSyncState(caseId))
  handle(IPC_CHANNELS.SHARING_CREATE_INVITE, (_, caseId: string, ownerMemberCode?: string) => {
    existingCaseOrThrow(caseId)
    return sharing(() => sharingService.createInvite(caseId, ownerMemberCode))
  })
  handle(IPC_CHANNELS.SHARING_CANCEL_INVITE, (_, caseId: string, inviteId: string) => {
    existingCaseOrThrow(caseId)
    return sharing(() => sharingService.cancelInvite(caseId, inviteId))
  })
  handle(IPC_CHANNELS.SHARING_READ_INVITE, (_, invite: string) =>
    sharing(() => sharingService.readInvite(invite))
  )
  handle(IPC_CHANNELS.SHARING_JOIN, (_, invite: string) =>
    sharing(() => sharingService.joinCase(invite))
  )
  handle(
    IPC_CHANNELS.SHARING_APPROVE_JOIN,
    (_, caseId: string, requestId: string, memberCode: string) => {
      existingCaseOrThrow(caseId)
      return sharing(() => sharingService.approveJoin(caseId, requestId, memberCode))
    }
  )
  handle(IPC_CHANNELS.SHARING_DECLINE_JOIN, (_, caseId: string, requestId: string) => {
    existingCaseOrThrow(caseId)
    return sharing(() => sharingService.declineJoin(caseId, requestId))
  })
  handle(IPC_CHANNELS.SHARING_REVOKE, (_, caseId: string, installationId: string) => {
    existingCaseOrThrow(caseId)
    return sharing(() => sharingService.revoke(caseId, installationId))
  })
  handle(
    IPC_CHANNELS.SHARING_EXCLUDE_EXHIBIT,
    (_, caseId: string, exhibitId: string, reason?: string) => {
      existingCaseOrThrow(caseId)
      return sharing(() => sharingService.excludeExhibit(caseId, exhibitId, reason))
    }
  )
  handle(IPC_CHANNELS.SHARING_SYNC_NOW, (_, caseId: string) => {
    existingCaseOrThrow(caseId)
    return sharing(() => sharingService.syncNow(caseId))
  })
  handle(IPC_CHANNELS.SHARING_GET_MEMBERS, (_, caseId: string) => {
    existingCaseOrThrow(caseId)
    return sharing(() => sharingService.getMembers(caseId))
  })
  handle(IPC_CHANNELS.SHARING_IS_AVAILABLE, () => isSharingAvailable())
  handle(IPC_CHANNELS.SHARING_SET_RELAY_URL, (_, relayUrl: string) =>
    sharing(() => setRelayUrl(relayUrl))
  )

  // Case investigation: the fake engine serves these channels in unpackaged builds only, and a
  // packaged build registers none of them (engine plan, open question 9).
  if (!app.isPackaged) registerFakeInvestigationHandlers()

  // Staging Pool (ADR-0024, #1148). The file dialog lives here, as the archive
  // import's does; a cancel is an empty list, not an error.
  handle(IPC_CHANNELS.STAGING_UPLOAD, async (_, caseId: string) => {
    if (!caseRepo.getCase(caseId)) throw new IpcFailure('Case not found', 'NOT_FOUND')
    const { canceled, filePaths } = await dialog.showOpenDialog({
      title: 'Add files to the Staging Pool',
      properties: ['openFile', 'multiSelections']
    })
    if (canceled || filePaths.length === 0) return []
    return uploadToStaging(caseId, filePaths)
  })
  handle(IPC_CHANNELS.STAGING_COMMIT, (_, caseId: string, stagingIds: string[]) =>
    commitStagedFiles(caseId, validateIds(stagingIds), {
      enqueueTimestamp: deps.enqueueExhibitTimestamp
    })
  )
  handle(IPC_CHANNELS.STAGING_DISCARD, (_, caseId: string, stagingIds: string[]) =>
    discardStagedFiles(caseId, validateIds(stagingIds))
  )
  // Parsed here, so the renderer gets records and never the file's bytes. One argument: only
  // the built-in adapters read a pooled file.
  handle(IPC_CHANNELS.STAGING_READ_TOOL_REPORT, async (_, caseId: string, stagingId: string) => {
    if (typeof stagingId !== 'string') throw new IpcFailure('Invalid id', 'INVALID_STAGING_ID')
    const pooled = await readPooledReport(caseId, stagingId)
    if (pooled.status !== 'read') return pooled
    return { status: 'report', report: readToolReport(pooled.bytes) }
  })

  // App
  handle(IPC_CHANNELS.APP_GET_VERSION, () => app.getVersion())

  // Diagnostics: start the always-on event-loop sampler with handler
  // registration (idempotent) so stall history predates opening the panel.
  diagnosticsService.start()
  handle(IPC_CHANNELS.DIAGNOSTICS_GET, () => diagnosticsService.snapshot())

  // On demand only — see the channel's comment in shared/ipc.ts for why this is
  // not part of the polled snapshot (#622).
  handle(IPC_CHANNELS.DIAGNOSTICS_UNRECONCILED_DELETIONS, () => scanUnreconciledDeletions())

  // Renderer-side failures join the same durable log as main-process ones.
  // Everything crossing this boundary is untrusted: the renderer holds page
  // titles, case names and URLs, and a compile-time union does not survive an
  // IPC hop. Re-validate every field against the same allowlists here, and
  // drop anything unrecognised rather than coercing it into the log.
  //
  // `payload` is typed by the contract, but that type describes what a WELL-
  // BEHAVED renderer sends — a compromised or buggy one can send anything, so
  // every field below is still re-checked at runtime.
  handle(IPC_CHANNELS.DIAGNOSTICS_LOG, (_e, payload) => {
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
  })

  // The Log tab needs what already happened, not just what happens next —
  // see Task 12. Reads the tail of the current log file only; the rotated
  // backup is for the bug-report bundle, not the live viewer.
  //
  // `limit` is typed `number` by the contract and still range-checked: the
  // contract constrains the renderer's compile, not the value on the wire.
  handle(IPC_CHANNELS.DIAGNOSTICS_RECENT, (_e, limit) => {
    const max = typeof limit === 'number' && limit > 0 && limit <= 500 ? Math.floor(limit) : 200
    return readRecentEntries(max)
  })

  handle(IPC_CHANNELS.DIAGNOSTICS_REVEAL_LOG, () => {
    const path = getLogPath()
    if (path) shell.showItemInFolder(path)
  })

  handle(IPC_CHANNELS.DIAGNOSTICS_EXPORT_LOGS, async () => {
    const { canceled, filePath } = await dialog.showSaveDialog({
      title: 'Export logs',
      defaultPath: 'birdbrain-logs.zip',
      filters: [{ name: 'Zip archive', extensions: ['zip'] }]
    })
    if (canceled || !filePath) return null
    flushSync()
    const { writeFileSync } = await import('fs')
    writeFileSync(filePath, buildLogExport(getLogDir()))
    shell.showItemInFolder(filePath)
    return { path: filePath }
  })

  // Storage root is opened on its own channel, like the log above, rather than
  // through shell:openPath. The reveal allowlist models per-export files this
  // process just wrote; the root is a long-lived, operator-configurable
  // directory, and admitting it there would either widen that control or
  // silently rot under FIFO eviction (#363). The renderer supplies no path —
  // the live root is read here, so it follows initStorage() and never goes stale.
  handle(IPC_CHANNELS.DIAGNOSTICS_OPEN_STORAGE_ROOT, async () => {
    let root: string
    try {
      root = getStorageRoot()
    } catch {
      throw new IpcFailure('Storage not initialised', 'STORAGE_NOT_INITIALISED')
    }
    if (!existsSync(root)) throw new IpcFailure('Storage folder not found', 'NOT_FOUND')
    const openError = await shell.openPath(root)
    if (openError) throw new IpcFailure(openError, 'OPEN_PATH_FAILED')
  })

  handle(IPC_CHANNELS.DIAGNOSTICS_LAST_SESSION, () => takeUncleanSession(getLogDir()))

  // Zero network egress: the bundle is written only to a path the operator
  // picks via a native save dialog, then revealed in their file manager.
  // Nothing here ever leaves the machine.
  handle(IPC_CHANNELS.DIAGNOSTICS_CREATE_REPORT, async (_e, input) => {
    const { canceled, filePath } = await dialog.showSaveDialog({
      title: 'Save diagnostic report',
      defaultPath: bugReportFilename(new Date()),
      filters: [{ name: 'Zip archive', extensions: ['zip'] }]
    })
    if (canceled || !filePath) return null

    // Load-bearing: without this, entries describing the very failure being
    // reported may still be sitting in the logger's write buffer.
    flushSync()
    const { writeFileSync } = await import('fs')
    writeFileSync(filePath, buildBugReport(input))
    shell.showItemInFolder(filePath)
    return { path: filePath }
  })

  // Updates (update delivery)
  handle(IPC_CHANNELS.UPDATES_GET_STATUS, () => updaterService.getStatus())
  handle(IPC_CHANNELS.UPDATES_CHECK, () => updaterService.check())
  handle(IPC_CHANNELS.UPDATES_DOWNLOAD, () => updaterService.download())
  handle(IPC_CHANNELS.UPDATES_INSTALL, () => updaterService.install())

  // The VPN check (ADR-0032). Nothing it finds is written to a Manifest Entry or a row.
  handle(IPC_CHANNELS.EGRESS_VPN_STATUS, () => vpnWarning.status())
  handle(
    IPC_CHANNELS.EGRESS_CHECK_VPN_WARNING,
    (_, target: VpnWarningTarget, occasion: VpnWarningOccasion) => {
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
    }
  )
  handle(IPC_CHANNELS.EGRESS_ANSWER_VPN_WARNING, (_, answer: VpnWarningAnswer) => {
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
  })

  // Database Admin
  handle(IPC_CHANNELS.DB_STATS, () => {
    const userDataPath = process.env.BIRDBRAIN_USER_DATA || app.getPath('userData')
    const dbPath = join(userDataPath, 'birdbrain.db')
    return dbAdmin.getDbStats(dbPath)
  })

  handle(IPC_CHANNELS.DB_TABLE_ROWS, (_, params: DbTableRowsParams) => dbAdmin.getTableRows(params))

  // Database Admin is a genuine fourth write path for notes.anchor_json
  // (#234) and notes.body_doc (#389), so a cross-case anchor or Mention
  // rejected here needs the same structured IpcFailure translation as
  // notes:create/notes:update rather than a raw rejected promise. A refused
  // Shared Case row (#1512) gets one too, so the view shows its message.
  function rethrowDbAdminWrite(err: unknown): never {
    if (err instanceof dbAdmin.SharedCaseRowError) {
      throw new IpcFailure(err.message, 'SHARED_CASE_ROW')
    }
    rethrowNoteCaseMismatch(err)
  }
  handle(IPC_CHANNELS.DB_CREATE_ROW, (_, params: DbCreateRowParams) => {
    try {
      return dbAdmin.createRow(params.table, params.data)
    } catch (err) {
      rethrowDbAdminWrite(err)
    }
  })

  handle(IPC_CHANNELS.DB_UPDATE_ROW, (_, params: DbUpdateRowParams) => {
    try {
      return dbAdmin.updateRow(params.table, params.pk, params.data)
    } catch (err) {
      rethrowDbAdminWrite(err)
    }
  })

  handle(IPC_CHANNELS.DB_DELETE_ROW, (_, params: DbRowIdentifier) => {
    try {
      return dbAdmin.deleteRow(params.table, params.pk)
    } catch (err) {
      rethrowDbAdminWrite(err)
    }
  })

  handle(IPC_CHANNELS.DB_VACUUM, () => {
    const userDataPath = process.env.BIRDBRAIN_USER_DATA || app.getPath('userData')
    const dbPath = join(userDataPath, 'birdbrain.db')
    return dbAdmin.vacuumDb(dbPath)
  })

  // rebuildFts is synchronous; the field rebuild yields between Captures, so it
  // runs after it, and the result carries both counts.
  handle(IPC_CHANNELS.DB_REBUILD_FTS, async () => {
    const { rowsIndexed, textsHealed } = dbAdmin.rebuildFts()
    const { indexed, noSource, failed } = await rebuildAllFields()
    return {
      rowsIndexed,
      textsHealed,
      fieldExhibitsIndexed: indexed,
      fieldExhibitsNoSource: noSource,
      fieldExhibitsFailed: failed
    }
  })

  handle(IPC_CHANNELS.DB_INTEGRITY_CHECK, () => dbAdmin.checkIntegrity())

  handle(IPC_CHANNELS.DB_PURGE_ARCHIVED, () => dbAdmin.purgeArchived())

  handle(IPC_CHANNELS.DB_FIND_ORPHANS, () => dbAdmin.findOrphans())

  handle(IPC_CHANNELS.DB_CLEAN_ORPHANS, (_, report: OrphanReport) => dbAdmin.cleanOrphans(report))

  handle(IPC_CHANNELS.DB_BACKUP, async () => {
    const userDataPath = process.env.BIRDBRAIN_USER_DATA || app.getPath('userData')
    const dbPath = join(userDataPath, 'birdbrain.db')
    const { canceled, filePath } = await dialog.showSaveDialog({
      defaultPath: 'birdbrain-backup.db',
      filters: [{ name: 'SQLite Database', extensions: ['db'] }]
    })
    if (canceled || !filePath) return null
    dbAdmin.backupDatabase(dbPath, filePath)
    return { path: filePath }
  })

  // Both restores refuse before closing, so the app keeps its database open.
  const DB_IN_USE_MESSAGE =
    'Another program is reading the database, such as an AI agent connected to Birdbrain. ' +
    'Wait for it to finish or close it, then try the restore again.'

  // Fixed text with no path in it: the cause is in the log, and the renderer
  // shows this message as it is.
  const RESTORE_REJECTED_MESSAGES: Record<Exclude<RestoreRejection, 'in_use'>, string> = {
    in_progress: 'Another restore is already running. Wait for it to finish.',
    not_found: 'The chosen file could not be found.',
    same_file: 'The chosen file is the database Birdbrain is already using.',
    not_a_database: 'The chosen file is not a Birdbrain database.',
    newer_schema: 'The chosen file comes from a newer version of Birdbrain.',
    source_busy: 'Another program is using the chosen file. Close it, then try again.',
    copy_failed: 'The chosen file could not be copied. See the log for details.',
    migration_failed:
      'The chosen file could not be upgraded to this version of Birdbrain. ' +
      'See the log for details.'
  }

  const COPY_NOT_SAVED_DETAIL: Record<
    Extract<BeforeRestoreCopy, { status: 'not_saved' }>['failure'],
    string
  > = {
    'disk-full': ': the disk is full.',
    'no-permission': ': Birdbrain does not have permission.',
    unknown: '.'
  }

  // Both restores save a copy of the current database before they close it (#1740), and refuse
  // when they cannot.
  const copyNotSaved = (
    failure: Extract<BeforeRestoreCopy, { status: 'not_saved' }>['failure']
  ): IpcFailure =>
    new IpcFailure(
      'Birdbrain could not save a copy of the current database first' +
        `${COPY_NOT_SAVED_DETAIL[failure]} Nothing was changed.`,
      'DB_RESTORE_COPY_FAILED'
    )

  // Both restores empty the WAL before they close the database, so a failure that leaves the
  // previous file in place has lost nothing from it.
  const RESTORE_FAILED_INTACT_MESSAGE = 'The current database is unchanged and still open.'

  // The file is no longer a database and nothing re-opened it, so every later call in this
  // session would fail. At the next start the recovery window (#1739) opens for a file in this
  // state, and its list holds the copy the restore saved, when it saved one.
  const restoreUnreadable = (savedCopy: string | null): IpcFailure =>
    new IpcFailure(
      savedCopy
        ? 'Quit Birdbrain. At the next start, the recovery window offers the copy saved ' +
            'before this restore.'
        : 'Quit Birdbrain. At the next start, the recovery window opens.',
      'DB_RESTORE_UNREADABLE'
    )

  handle(IPC_CHANNELS.DB_RESTORE, async () => {
    const { canceled, filePaths } = await dialog.showOpenDialog({
      filters: [{ name: 'SQLite Database', extensions: ['db'] }],
      properties: ['openFile']
    })
    if (canceled || filePaths.length === 0) return { restored: false }

    const userDataPath = process.env.BIRDBRAIN_USER_DATA || app.getPath('userData')
    // Read as the restore closes the database, not before it copies the file: the queue takes
    // jobs while the copy is prepared, and each one the restored copy lacks is owed its end.
    let jobsBefore: ReturnType<typeof recaptureService.beginRestore> = []
    const outcome = await restoreDatabase(
      { kind: 'file', path: filePaths[0] },
      {
        dbPath: join(userDataPath, 'birdbrain.db'),
        beforeClose: () => {
          jobsBefore = recaptureService.beginRestore()
        }
      }
    )

    switch (outcome.status) {
      case 'restored':
        // As for a snapshot restore below: the restored jobs go through the startup pass, and
        // an older file drops newer personas.
        recaptureService.finishRestore(jobsBefore)
        await personaSessions.clearOrphanedPartitions(userDataPath)
        return { restored: true, savedCopy: outcome.savedCopy }
      case 'rejected':
        if (outcome.reason === 'in_use') throw new IpcFailure(DB_IN_USE_MESSAGE, 'DB_IN_USE')
        throw new IpcFailure(
          `${RESTORE_REJECTED_MESSAGES[outcome.reason]} Nothing was changed.`,
          'DB_RESTORE_REJECTED'
        )
      case 'copy_not_saved':
        throw copyNotSaved(outcome.failure)
      case 'replace_failed':
        // The session's own database is open again with its queued jobs, and the close may have
        // stopped the queue.
        if (outcome.databaseIntact) recaptureService.restartQueue()
        throw outcome.databaseIntact
          ? new IpcFailure(RESTORE_FAILED_INTACT_MESSAGE, 'DB_RESTORE_FAILED')
          : restoreUnreadable(outcome.savedCopy)
      case 'reopen_failed':
        throw new IpcFailure(
          'The database could not be re-opened after the restore. Restart Birdbrain.',
          'DB_REOPEN_FAILED'
        )
    }
  })

  handle(IPC_CHANNELS.DB_SNAPSHOTS, () => {
    const userDataPath = process.env.BIRDBRAIN_USER_DATA || app.getPath('userData')
    return dbSnapshots.listSnapshots(join(userDataPath, 'birdbrain.db'))
  })

  handle(IPC_CHANNELS.DB_RESTORE_SNAPSHOT, async (_, params: DbRestoreSnapshotParams) => {
    const userDataPath = process.env.BIRDBRAIN_USER_DATA || app.getPath('userData')
    const dbPath = join(userDataPath, 'birdbrain.db')
    const { closeDatabase, emptyWalBeforeReplace, initDatabase } =
      await import('@main/services/db/core')

    // Resolve before closing: an unknown filename is the likely failure, and
    // it costs nothing to hit it while the database is still open.
    if (!dbSnapshots.resolveSnapshot(dbPath, params.fileName)) {
      throw new IpcFailure(`Snapshot "${params.fileName}" was not found`, 'NOT_FOUND')
    }
    if (!emptyWalBeforeReplace()) throw new IpcFailure(DB_IN_USE_MESSAGE, 'DB_IN_USE')
    // Nothing is awaited between the check above and the close below, so the copy holds what
    // the restore replaces.
    const copy = saveBeforeRestoreCopy(dbPath)
    if (copy.status === 'not_saved') throw copyNotSaved(copy.failure)

    const jobsBefore = recaptureService.beginRestore()
    closeDatabase()
    let restoreErr: unknown = null
    try {
      dbSnapshots.restoreSnapshotFile(dbPath, params.fileName)
    } catch (err) {
      // Held, not thrown: the re-open below has to happen either way, and if
      // that fails too its error would replace this one — leaving the operator
      // with the consequence and none of the cause.
      restoreErr = err
      logger.error('db', 'db.snapshot_restore_failed', undefined, err)
    }

    // A failed restore normally leaves the previous database in place — the
    // replacement is staged and renamed — but "normally" is not a guarantee to
    // migrate on. `initDatabase` on a truncated or zero-length file does not
    // fail: SQLite opens a zero-length file as a brand new database, and the
    // migrations then build a fresh schema in it. The operator would be told
    // only that the snapshot could not be restored, over an empty database —
    // the #428 outcome arriving by another route. So a restore that failed
    // must prove the file is still a database before anything migrates it.
    if (restoreErr && !dbSnapshots.isIntactDatabase(dbPath)) {
      logger.error('db', 'db.snapshot_restore_left_no_database', undefined, restoreErr)
      throw restoreUnreadable(copy.fileName)
    }
    // A failure with the database in place keeps the slot's earlier copy; a replacement makes
    // the new copy the one the slot keeps.
    if (restoreErr) discardBeforeRestoreCopy(dbPath, copy.fileName)
    else pruneAfterRestore(dbPath, copy.fileName)

    try {
      // Re-open either way — a half-done restore must not leave the running app
      // without a database. A snapshot older than the current schema migrates
      // forward here, taking a fresh pre-migration snapshot of itself first.
      await initDatabase(dbPath)
    } catch (err) {
      // A failed re-open leaves `db` unset in core.ts, so every later IPC call
      // in this session fails with "Database not initialized". Say that, rather
      // than reporting it as a problem with the restore.
      logger.error('db', 'db.reopen_failed', undefined, err)
      throw new IpcFailure(
        'The database could not be re-opened after the restore. Restart Birdbrain.',
        'DB_REOPEN_FAILED'
      )
    }

    // The restored copy is open in this session, so its jobs from an earlier one go through the
    // startup pass now, before anything awaits: a `queued` row would otherwise run without the
    // Operator resuming it. Not after a failed restore, whose database holds this session's jobs:
    // its queue starts again instead, since the close may have stopped it.
    if (restoreErr) recaptureService.restartQueue()
    else recaptureService.finishRestore(jobsBefore)

    // A snapshot older than a persona brings back a database without its row,
    // leaving that persona's cookies where nothing else can clear them.
    await personaSessions.clearOrphanedPartitions(userDataPath)

    // Reported as a fixed message rather than the underlying one: the failures
    // here come from copyFileSync/rmSync and carry absolute paths, and
    // `handle()` passes anything that is not an IpcFailure straight through to
    // the renderer. The cause is in the log line above, where it is useful and
    // stays in the main process.
    if (restoreErr) throw new IpcFailure(RESTORE_FAILED_INTACT_MESSAGE, 'DB_RESTORE_FAILED')

    return { restored: true, savedCopy: copy.fileName }
  })

  // The Quit in the dialog a restore that left the database unreadable shows.
  handle(IPC_CHANNELS.DB_QUIT, () => app.quit())

  handle(IPC_CHANNELS.DB_EXPORT_TABLE, async (_, params: DbExportTableParams) => {
    const content = dbAdmin.exportTableData(params.table, params.format)
    const ext = params.format === 'csv' ? 'csv' : 'json'
    const { canceled, filePath } = await dialog.showSaveDialog({
      defaultPath: `${params.table}.${ext}`,
      filters: [{ name: ext.toUpperCase(), extensions: [ext] }]
    })
    if (canceled || !filePath) return null
    const { writeFileSync } = await import('fs')
    writeFileSync(filePath, content, 'utf-8')
    return { path: filePath }
  })

  // Extracted Data
  handle(IPC_CHANNELS.EXTRACTED_DATA_CATEGORIES, (_, caseId: string) =>
    extractedDataRepo.getExtractedCategories(caseId)
  )
  handle(IPC_CHANNELS.EXTRACTED_DATA_SUBCATEGORIES, (_, caseId: string, category: string) =>
    extractedDataRepo.getExtractedSubcategories(caseId, category)
  )
  handle(
    IPC_CHANNELS.EXTRACTED_DATA_ITEMS,
    (_, caseId: string, category: string, subcategory: string) =>
      extractedDataRepo.getExtractedItems(caseId, category, subcategory)
  )
  handle(IPC_CHANNELS.EXTRACTED_DATA_COUNT, (_, caseId: string) =>
    extractedDataRepo.getExtractedDataCountForCase(caseId)
  )
  handle(IPC_CHANNELS.EXTRACTED_DATA_SEARCH, (_, caseId: string, query: string) =>
    extractedDataRepo.searchExtractedData(caseId, query)
  )
  handle(IPC_CHANNELS.EXTRACTED_DATA_REPROCESS, (_, caseId: string) =>
    captureLifecycle.reprocessCase(caseId)
  )
}
