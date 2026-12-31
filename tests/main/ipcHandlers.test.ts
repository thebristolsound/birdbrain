import { describe, it, expect, beforeEach, afterEach, vi, beforeAll } from 'vitest'
import type { MockedObject } from 'vitest'
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  symlinkSync,
  truncateSync,
  unlinkSync,
  writeFileSync
} from 'fs'
import { join } from 'path'
import { readStoredZip } from '@main/services/zipRead'
import { hostname, tmpdir } from 'os'
import { pathToFileURL } from 'url'
import { createHash, generateKeyPairSync } from 'crypto'
import sharp from 'sharp'
import type { IpcMainInvokeEvent, Session } from 'electron'

// --- Module mocks -----------------------------------------------------------
// Electron is mocked so registerIpcHandlers can register against a fake
// ipcMain whose handlers we capture and invoke directly. dialog/shell are
// configurable per-test stubs.
const registered = new Map<string, (event: IpcMainInvokeEvent, ...args: unknown[]) => unknown>()
// Every registration since the last beforeEach, in order. Electron's ipcMain.handle throws on a
// second handler for a channel, which the Map above would hide.
const registrations: string[] = []
const showSaveDialog = vi.fn()
const showOpenDialog = vi.fn()
const openExternal = vi.fn()
const openPath = vi.fn()
const showItemInFolder = vi.fn()
const quitApp = vi.fn()
const writeText = vi.fn()

let userDataPath = ''

vi.mock('electron', () => ({
  app: {
    isPackaged: false,
    getVersion: () => '1.2.3',
    getPath: () => userDataPath,
    // diagnostics.ts's collectEnv() calls this for the process list in a
    // DiagnosticsSnapshot; the create-report handler builds one for real.
    getAppMetrics: () => [],
    quit: () => quitApp()
  },
  ipcMain: {
    handle: (channel: string, fn: (event: IpcMainInvokeEvent, ...args: unknown[]) => unknown) => {
      registered.set(channel, fn)
      registrations.push(channel)
    }
  },
  dialog: {
    showSaveDialog: (...args: unknown[]) => showSaveDialog(...args),
    showOpenDialog: (...args: unknown[]) => showOpenDialog(...args)
  },
  shell: {
    openExternal: (...args: unknown[]) => openExternal(...args),
    openPath: (...args: unknown[]) => openPath(...args),
    showItemInFolder: (...args: unknown[]) => showItemInFolder(...args)
  },
  clipboard: { writeText: (...args: unknown[]) => writeText(...args) },
  nativeImage: {
    createFromBuffer: () => ({
      isEmpty: () => true,
      resize: () => ({ toJPEG: () => Buffer.from('') })
    })
  }
}))

// Network / heavy-IO leaves are stubbed; the handler wiring is what we test.
const generateReport = vi.fn()
const getExportPreflight = vi.fn()
vi.mock('@main/services/export', () => ({
  UndrawnAnnotations: class extends Error {},
  findUndrawnAnnotations: () => [],
  generateReport: (...a: unknown[]) => generateReport(...a),
  getExportPreflight: (...a: unknown[]) => getExportPreflight(...a)
}))

const exportCaseArchive = vi.fn()
const inspectCaseArchive = vi.fn()
const importCaseArchive = vi.fn()
vi.mock('@main/services/caseArchive', () => ({
  exportCaseArchive: (...a: unknown[]) => exportCaseArchive(...a),
  inspectCaseArchive: (...a: unknown[]) => inspectCaseArchive(...a),
  importCaseArchive: (...a: unknown[]) => importCaseArchive(...a)
}))

// The PDF renderer needs a real BrowserWindow, so only the render call is
// replaced — the module itself loads for real, keeping buildPdfMetadataRows
// available to assert what the cover would say (#509).
const renderCapturePdf = vi.fn()
vi.mock('@main/services/pdfExport', async (importActual) => {
  const actual = await importActual<typeof import('@main/services/pdfExport')>()
  return {
    ...actual,
    renderCapturePdf: (...a: unknown[]) => renderCapturePdf(...a)
  }
})

// The persona session service needs Electron's `session` and `safeStorage`,
// neither of which the mock above provides; the handlers' routing and the
// dialog handshake are what this file checks, so the service is a stub.
const importCookies = vi.fn()
const clearPersona = vi.fn()
const getPersonaStorageState = vi.fn()
const describePersona = vi.fn()
const stopJobsOfMissingPersonas = vi.fn()
vi.mock('@main/services/persona/personaSessions', async (importActual) => {
  const actual = await importActual<typeof import('@main/services/persona/personaSessions')>()
  return {
    ...actual,
    importCookies: (...a: unknown[]) => importCookies(...a),
    clearPersona: (...a: unknown[]) => clearPersona(...a),
    getPersonaStorageState: (...a: unknown[]) => getPersonaStorageState(...a),
    describePersona: (...a: unknown[]) => describePersona(...a),
    stopJobsOfMissingPersonas: (...a: unknown[]) => stopJobsOfMissingPersonas(...a)
  }
})

// The file restore runs for real; a test that needs an outcome no real file
// produces (a failed rename, a failed re-open) queues it here instead.
const restoreOutcomes = vi.hoisted(() => ({ next: [] as unknown[] }))
vi.mock('@main/services/db/dbRestore', async (importActual) => {
  const actual = await importActual<typeof import('@main/services/db/dbRestore')>()
  return {
    ...actual,
    restoreDatabase: (...a: Parameters<typeof actual.restoreDatabase>) =>
      restoreOutcomes.next.length > 0
        ? Promise.resolve(restoreOutcomes.next.shift())
        : actual.restoreDatabase(...a)
  }
})

// The pooled read and the tool report reader run for real. The spies show which buffer the
// staging:readToolReport handler parses, and that it calls neither stored-records function.
const readPooledReport = vi.hoisted(() =>
  vi.fn<(typeof import('@main/services/staging'))['readPooledReport']>()
)
vi.mock('@main/services/staging', async (importActual) => {
  const actual = await importActual<typeof import('@main/services/staging')>()
  readPooledReport.mockImplementation(actual.readPooledReport)
  return { ...actual, readPooledReport }
})
const toolReport = vi.hoisted(() => ({
  read: vi.fn<(typeof import('../../src/packages/tool-report/index'))['readToolReport']>(),
  encode: vi.fn(),
  decode: vi.fn()
}))
vi.mock('../../src/packages/tool-report/index', async (importActual) => {
  const actual = await importActual<typeof import('../../src/packages/tool-report/index')>()
  toolReport.read.mockImplementation(actual.readToolReport)
  toolReport.encode.mockImplementation(actual.encodeRecords)
  toolReport.decode.mockImplementation(actual.decodeRecords)
  return {
    ...actual,
    readToolReport: toolReport.read,
    encodeRecords: toolReport.encode,
    decodeRecords: toolReport.decode
  }
})

// The snapshot restore runs for real too; a test that needs it to leave the file unreadable
// sets this, which then runs in its place.
const snapshotRestoreHook = vi.hoisted(() => ({
  replace: null as ((dbPath: string, fileName: string) => void) | null
}))
vi.mock('@main/services/db/dbSnapshots', async (importActual) => {
  const actual = await importActual<typeof import('@main/services/db/dbSnapshots')>()
  return {
    ...actual,
    restoreSnapshotFile: (...a: Parameters<typeof actual.restoreSnapshotFile>) =>
      snapshotRestoreHook.replace
        ? snapshotRestoreHook.replace(a[0], a[1])
        : actual.restoreSnapshotFile(...a)
  }
})

// Opening the database runs for real too; a test that needs the open after a restore to fail sets
// this, which fails the next one only.
const databaseOpenHook = vi.hoisted(() => ({ failNext: false }))
vi.mock('@main/services/db/core', async (importActual) => {
  const actual = await importActual<typeof import('@main/services/db/core')>()
  return {
    ...actual,
    initDatabase: async (path: string) => {
      if (databaseOpenHook.failNext) {
        databaseOpenHook.failNext = false
        throw new Error('injected initDatabase failure')
      }
      return actual.initDatabase(path)
    }
  }
})

// --- Real services ----------------------------------------------------------
import { IPC_CHANNELS } from '@shared/ipc'
import { MANIFEST_FILENAME, MAX_BATCH_CAPTURE_IDS } from '@shared/constants'
import type {
  BatchCountResult,
  BatchDeleteResult,
  DbRestoreNotOpenedResult,
  DbRestoreResult,
  DbSnapshot,
  SelfTestResult
} from '@shared/ipc'
import { registerIpcHandlers } from '@main/ipcHandlers'
import type {
  BirdbrainSettings,
  BugReportResult,
  Capture,
  Case,
  ExtractedDataSearch,
  FieldHitCheck,
  UnreviewedCaptures,
  FieldSearchResult,
  LogEntry,
  MhtmlPartsListing,
  RecentActivityEvent,
  SessionRecord,
  TrustedTime
} from '@shared/types'
import {
  disposeLogger,
  flushSync as flushLogger,
  getLogDir,
  getLogPath,
  initLogger,
  logger,
  readRecentEntries
} from '@main/services/logger'
import Database from 'better-sqlite3'
import { closeDatabase, getDb, initDatabase, LATEST_SCHEMA_VERSION } from '@main/services/db/core'
import { createPreMigrationSnapshot, listSnapshots } from '@main/services/db/dbSnapshots'
import { getJob, listActiveJobs } from '@main/services/db/backgroundJobRepo'
import { scratchPathFor } from '@main/services/db/dbRestore'
import type { RestoreOutcome, RestoreRejection } from '@main/services/db/dbRestore'
import * as caseRepo from '@main/services/db/caseRepo'
import * as captureRepo from '@main/services/db/captureRepo'
import * as extractedDataRepo from '@main/services/db/extractedDataRepo'
import * as searchFieldRepo from '@main/services/db/searchFieldRepo'
import * as tagRepo from '@main/services/db/tagRepo'
import * as unreviewedRepo from '@main/services/db/unreviewedRepo'
import { createCase } from '@main/services/db/caseRepo'
import { insertCapture } from '@main/services/db/captureRepo'
import { createSelector, matchSelectorAgainstCaptures } from '@main/services/db/selectorRepo'
import * as storage from '@main/services/storage'
import { defaultCaptureStore } from '@main/services/captureStore'
import * as settings from '@main/services/settings'
import type { MhtmlPartsProcess } from '@main/services/mhtmlPartsClient'
import { inProcessMhtmlParts } from '../helpers/inProcessMhtmlParts'
import { initInstallationId } from '@main/services/installationId'
import { initServerToken } from '@main/services/serverToken'
import { createSelectorLifecycle } from '@main/services/selectorLifecycle'
import { createCaptureLifecycle } from '@main/services/captureLifecycle'
import type { CaptureLifecycle } from '@main/services/captureLifecycle'
import { OperatorNameRequiredError } from '@main/services/operatorName'
import { runExhibitBackfill, runHeldSigningWork } from '@main/services/exhibitBackfill'
import { createSessionService, type SessionService } from '@main/services/session'
import {
  createLaunchedBrowserService,
  type LaunchedBrowserService
} from '@main/services/launchedBrowser/service'
import { launchBrowser } from '@main/services/launchedBrowser/launcher'
import { prepareEgressChecks } from '@main/services/launchedBrowser/egressChecks'
import { openPersonaProfile, personaProfileDir } from '@main/services/launchedBrowser/profiles'
import { fakeBrowser } from '../helpers/fakeLaunchedBrowser'
import { MIN_FREE_MEMORY_BYTES } from '@main/services/backgroundJobPool'
import { SharingService } from '@main/services/sharing/sharingService'
import { irohBinding } from '@main/services/sharing/irohTransport'
import { MemoryHub } from '@main/services/sharing/transport'
import { addMember } from '@main/services/sharing/membership'
import { listCaseMembers } from '@main/services/db/caseMemberRepo'
import {
  createVpnWarningService,
  networkHash,
  type VpnWarningService
} from '@main/services/vpnWarning'
import {
  createRecaptureService,
  RecaptureCancelled,
  type RecaptureService
} from '@main/services/recapture'
import type { UpdaterService } from '@main/services/updater'
import {
  CAPTURE_SERVER_PORT,
  getCaptureServerPort,
  startCaptureServer,
  stopCaptureServer
} from '@main/services/captureServer'
import { appendManifestEntry, initManifest } from '@main/services/manifest'
import { buildPdfMetadataRows } from '@main/services/pdfExport'
import type { EntryTimeLimit } from '@shared/verify/entryTimeLimits'
import type { TrustedTimeResult } from '@shared/verify/trustedTime'
import { buildSyntheticToken } from '../helpers/timestampFixtures'
import * as personaRepo from '@main/services/db/personaRepo'
import { UnsupportedCookieFileError } from '@main/services/persona/cookieFiles'
import type { Persona, PersonaImportResult } from '@shared/types'
import type {
  ExhibitToolReportResult,
  StagingCommitResult,
  StagingFile,
  StagingToolReportResult
} from '@shared/types'
import {
  commitStagedFiles,
  uploadToStaging,
  type BoundedRead,
  type ReportFileHandle
} from '@main/services/staging'
import { getExhibit } from '@main/services/db/exhibitRepo'
import { getStagingFile } from '@main/services/db/stagingRepo'

const fakeEvent = {} as IpcMainInvokeEvent

// A member key no installation here holds, for a roster entry a test adds.
const PEER_PUBLIC_KEY = generateKeyPairSync('rsa', {
  modulusLength: 2048,
  publicKeyEncoding: { type: 'spki', format: 'pem' },
  privateKeyEncoding: { type: 'pkcs8', format: 'pem' }
}).publicKey

// Invoke a registered handler by channel. Returns the raw handler result;
// `handle()`-wrapped channels return `{ ok, data }`, raw ones return the value.
// `args` is `unknown[]` because typing it per channel would touch every test
// here, so payloads are not checked against the channel's types: a wrong field
// name compiles and the handler ignores it. Assert on what a test sends (#885).
async function invoke<T = unknown>(channel: string, ...args: unknown[]): Promise<T> {
  const fn = registered.get(channel)
  if (!fn) throw new Error(`No handler registered for ${channel}`)
  return (await fn(fakeEvent, ...args)) as T
}

// Unwrap a `handle()` IpcResult, asserting success. `data?: T` rather than
// `data?: unknown` keeps the annotation tied to the result it is read from: a
// caller whose `T` disagrees with the value's shape is a compile error here,
// not a silent cast at the return.
function expectOk<T = unknown>(res: { ok: boolean; data?: T; error?: string }): T {
  expect(res.ok).toBe(true)
  return res.data as T
}

let sessionService: SessionService
let sharingService: SharingService
let mhtmlParts: MhtmlPartsProcess
let dbPath = ''
let caseId = ''
let captureId = ''
let recaptureService: MockedObject<RecaptureService>
let updaterService: MockedObject<UpdaterService>

function seedCapture(overrides: Partial<captureRepo.InsertCaptureParams> = {}): Capture {
  const cap = captureRepo.insertCapture({
    caseId,
    url: 'https://example.com',
    title: 'Example',
    hash: 'seedhash',
    timestamp: '2026-04-05T12:00:00.000Z',
    textContent: 'hello world content',
    ...overrides
  })
  defaultCaptureStore.writeScreenshot(caseId, cap.id, Buffer.from('png-bytes'))
  defaultCaptureStore.writeText(caseId, cap.id, 'hello world content')
  // Legacy .html artifact: the store never writes html, so seed it directly.
  writeFileSync(defaultCaptureStore.artifactPaths(caseId, cap.id, 'html').abs, '<html>hi</html>')
  // Pre-write a thumbnail so getThumbnail returns without invoking nativeImage.
  defaultCaptureStore.writeThumbnail(caseId, cap.id, Buffer.from('jpg'))
  return cap
}

beforeAll(() => {
  // Default dialog behaviour: cancelled.
  showSaveDialog.mockResolvedValue({ canceled: true, filePath: undefined })
  showOpenDialog.mockResolvedValue({ canceled: true, filePaths: [] })
})

beforeEach(async () => {
  registered.clear()
  registrations.length = 0
  vi.clearAllMocks()
  showSaveDialog.mockResolvedValue({ canceled: true, filePath: undefined })
  showOpenDialog.mockResolvedValue({ canceled: true, filePaths: [] })

  userDataPath = mkdtempSync(join(tmpdir(), 'birdbrain-ipc-'))
  process.env.BIRDBRAIN_USER_DATA = userDataPath
  dbPath = join(userDataPath, 'birdbrain.db')

  storage.initStorage(join(userDataPath, 'captures'))
  await initDatabase(dbPath)
  settings.initSettings(userDataPath)
  initInstallationId(userDataPath)
  initServerToken(userDataPath)

  const selectorLifecycle = createSelectorLifecycle({ emitRematched: vi.fn() })
  const captureLifecycle = createCaptureLifecycle({ selectorLifecycle })
  recaptureService = {
    enqueue: vi.fn(() => ({ batchId: 'batch', accepted: 1, jobIds: ['job'], rejected: [] })),
    enqueueLink: vi.fn(() => ({ batchId: 'batch', accepted: 1, jobIds: ['job'], rejected: [] })),
    status: vi.fn(() => ({
      pending: 0,
      queued: 0,
      running: 0,
      held: 0,
      heldBatches: [],
      concurrency: 1,
      activeUrl: null
    })),
    recoverStoredJobs: vi.fn(),
    beginRestore: vi.fn(() => []),
    finishRestore: vi.fn(),
    restartQueue: vi.fn(),
    listJobs: vi.fn(() => []),
    listBatches: vi.fn(() => []),
    resume: vi.fn(() => ({ resumed: 2 })),
    dismiss: vi.fn(() => ({ dismissed: 1 })),
    cancel: vi.fn(() => ({ cancelled: 3, refused: 1 })),
    retry: vi.fn(() => ({ retried: 2 })),
    withPersonaStopped: vi.fn((_id: string, clear: () => Promise<unknown>) => clear()) as never,
    idle: vi.fn()
  }
  updaterService = {
    start: vi.fn(),
    getStatus: vi.fn(() => ({
      state: 'idle',
      currentVersion: '1.2.3',
      supportsAutoInstall: false,
      installOnQuit: false
    })),
    check: vi.fn(async () => ({
      state: 'up-to-date',
      currentVersion: '1.2.3',
      supportsAutoInstall: false,
      installOnQuit: false
    })),
    download: vi.fn(async () => undefined),
    install: vi.fn(),
    skipInstallOnQuit: vi.fn(),
    applySettingsChange: vi.fn(),
    dispose: vi.fn()
  }
  sessionService = createSessionService()
  sharingService = new SharingService({ receivedCaptures: captureLifecycle })
  mhtmlParts = inProcessMhtmlParts()
  registerIpcHandlers({
    mhtmlParts,
    selectorLifecycle,
    captureLifecycle,
    recaptureService,
    updaterService,
    sessionService,
    sharingService
  })

  const created = caseRepo.createCase({ name: 'Test Case' })
  caseId = created.id
  storage.ensureCaseDir(caseId)
  initManifest(join(storage.getStorageRoot(), caseId))
  captureId = seedCapture().id
})

afterEach(() => {
  snapshotRestoreHook.replace = null
  databaseOpenHook.failNext = false
  closeDatabase()
  rmSync(userDataPath, { recursive: true, force: true })
  delete process.env.BIRDBRAIN_USER_DATA
})

describe('ipcHandlers — registration', () => {
  // Every declared channel is an invoke channel or an `event:` push — the
  // compile-time ChannelsAreExhaustive check in @shared/ipc enforces that split.
  // Here we close the other half of the loop at runtime: every invoke channel
  // has a handler, and no handler exists for a channel nobody declared.
  const invokeChannels = Object.values(IPC_CHANNELS).filter((ch) => !ch.startsWith('event:'))

  it('registers a handler for every declared invoke channel', () => {
    const missing = invokeChannels.filter((ch) => !registered.has(ch))
    expect(missing).toEqual([])
  })

  it('registers no handler for an undeclared channel', () => {
    const declared = new Set<string>(invokeChannels)
    const unexpected = [...registered.keys()].filter((ch) => !declared.has(ch))
    expect(unexpected).toEqual([])
  })

  // A domain moved into a handler table must leave no inline handle() behind.
  it('registers each channel once', () => {
    const twice = registrations.filter((ch, i) => registrations.indexOf(ch) !== i)
    expect(twice).toEqual([])
    expect(registrations).toHaveLength(invokeChannels.length)
  })
})

describe('ipcHandlers — cases', () => {
  it('lists, gets, creates, updates and deletes cases', async () => {
    const list = expectOk<Case[]>(await invoke(IPC_CHANNELS.CASES_LIST))
    expect(list.some((c) => c.id === caseId)).toBe(true)

    const one = expectOk<Case>(await invoke(IPC_CHANNELS.CASES_GET, caseId))
    expect(one.name).toBe('Test Case')

    const created = expectOk<Case>(await invoke(IPC_CHANNELS.CASES_CREATE, { name: 'Another' }))
    expect(created.name).toBe('Another')

    const updated = expectOk<Case>(
      await invoke(IPC_CHANNELS.CASES_UPDATE, { id: created.id, name: 'Renamed' })
    )
    expect(updated.name).toBe('Renamed')

    expectOk(await invoke(IPC_CHANNELS.CASES_DELETE, created.id))
    const after = expectOk<Case[]>(await invoke(IPC_CHANNELS.CASES_LIST))
    expect(after.some((c) => c.id === created.id)).toBe(false)
  })

  it('clears the session when the deleted demo case was the active one', async () => {
    const demo = expectOk<Case>(await invoke(IPC_CHANNELS.CASES_CREATE, { name: 'Demo' }))
    caseRepo.setCaseDemo(demo.id, true)
    expectOk(await invoke(IPC_CHANNELS.SESSION_ACTIVATE_CASE, demo.id))
    expectOk(await invoke(IPC_CHANNELS.SESSION_START))

    expect(expectOk<boolean>(await invoke(IPC_CHANNELS.CASES_DELETE_DEMO, demo.id))).toBe(true)

    // Recording left on against a deleted row is the harm: the capture server
    // reads the same service instance, and every automatic capture into it
    // would fail on the captures.case_id foreign key.
    expect(sessionService.snapshot()).toMatchObject({ activeCaseId: null, sessionActive: false })
  })

  it('clears the session when the deleted case was the active one', async () => {
    const created = expectOk<Case>(await invoke(IPC_CHANNELS.CASES_CREATE, { name: 'Doomed' }))
    expectOk(await invoke(IPC_CHANNELS.SESSION_ACTIVATE_CASE, created.id))
    expectOk(await invoke(IPC_CHANNELS.SESSION_START))

    expect(expectOk<boolean>(await invoke(IPC_CHANNELS.CASES_DELETE, created.id))).toBe(true)

    expect(sessionService.snapshot()).toMatchObject({ activeCaseId: null, sessionActive: false })
  })

  it('leaves the session alone when a case other than the active one is deleted', async () => {
    const other = expectOk<Case>(await invoke(IPC_CHANNELS.CASES_CREATE, { name: 'Other' }))
    expectOk(await invoke(IPC_CHANNELS.SESSION_ACTIVATE_CASE, caseId))
    expectOk(await invoke(IPC_CHANNELS.SESSION_START))

    expectOk(await invoke(IPC_CHANNELS.CASES_DELETE, other.id))

    expect(sessionService.snapshot()).toMatchObject({ activeCaseId: caseId, sessionActive: true })
  })

  it('leaves a session on another case alone when the demo case is deleted', async () => {
    const demo = expectOk<Case>(await invoke(IPC_CHANNELS.CASES_CREATE, { name: 'Demo' }))
    caseRepo.setCaseDemo(demo.id, true)
    expectOk(await invoke(IPC_CHANNELS.SESSION_ACTIVATE_CASE, caseId))

    expectOk(await invoke(IPC_CHANNELS.CASES_DELETE_DEMO, demo.id))

    expect(sessionService.snapshot().activeCaseId).toBe(caseId)
  })

  it('refuses a case that is not the demo case, session included', async () => {
    expectOk(await invoke(IPC_CHANNELS.SESSION_ACTIVATE_CASE, caseId))

    expect(expectOk<boolean>(await invoke(IPC_CHANNELS.CASES_DELETE_DEMO, caseId))).toBe(false)

    expect(sessionService.snapshot().activeCaseId).toBe(caseId)
    expect(expectOk<Case>(await invoke(IPC_CHANNELS.CASES_GET, caseId))).toBeDefined()
  })

  it('serves the cross-case activity feed and honours the limit argument', async () => {
    const note = expectOk<{ id: string }>(
      await invoke(IPC_CHANNELS.NOTES_CREATE, { caseId, title: 'Feed note' })
    )

    const feed = async (limit?: number) =>
      expectOk<RecentActivityEvent[]>(await invoke(IPC_CHANNELS.CASES_RECENT_ACTIVITY, limit))

    const events = await feed()
    expect(events.some((e) => e.kind === 'note' && e.noteId === note.id)).toBe(true)
    expect(await feed(1)).toHaveLength(1)
  })

  it('translates a unique-constraint violation into a structured failure', async () => {
    // The Database Admin writer is a bare INSERT, so a duplicate tag name
    // reaches the UNIQUE index; tags:create refuses one first (#811).
    expectOk(
      await invoke(IPC_CHANNELS.DB_CREATE_ROW, {
        table: 'tags',
        data: { id: 'dup-1', name: 'dup', color: '#fff' }
      })
    )
    const res = await invoke<{ ok: boolean; code?: string }>(IPC_CHANNELS.DB_CREATE_ROW, {
      table: 'tags',
      data: { id: 'dup-2', name: 'dup', color: '#000' }
    })
    expect(res.ok).toBe(false)
    expect(res.code).toBe('SQLITE_CONSTRAINT_UNIQUE')
  })
})

describe('ipcHandlers — captures', () => {
  it('lists and gets captures', async () => {
    const list = expectOk<Capture[]>(await invoke(IPC_CHANNELS.CAPTURES_LIST, caseId))
    expect(list).toHaveLength(1)
    const one = expectOk<Capture>(await invoke(IPC_CHANNELS.CAPTURES_GET, captureId))
    expect(one.id).toBe(captureId)
  })

  it('returns capture content for html, png and txt', async () => {
    const html = expectOk<string>(
      await invoke(IPC_CHANNELS.CAPTURES_GET_CONTENT, captureId, 'html')
    )
    expect(html).toContain('<html>')
    const png = expectOk<string>(await invoke(IPC_CHANNELS.CAPTURES_GET_CONTENT, captureId, 'png'))
    expect(png).toBe(Buffer.from('png-bytes').toString('base64'))
    const txt = expectOk<string>(await invoke(IPC_CHANNELS.CAPTURES_GET_CONTENT, captureId, 'txt'))
    expect(txt).toContain('hello world')
    const missing = expectOk(await invoke(IPC_CHANNELS.CAPTURES_GET_CONTENT, 'nope', 'html'))
    expect(missing).toBeNull()
  })

  it('returns a thumbnail and matching selectors', async () => {
    const thumb = expectOk<string>(await invoke(IPC_CHANNELS.CAPTURES_GET_THUMBNAIL, captureId))
    expect(typeof thumb).toBe('string')
    expect(expectOk(await invoke(IPC_CHANNELS.CAPTURES_GET_THUMBNAIL, 'missing'))).toBeNull()
    const selector = createSelector({ caseId, pattern: 'hello' })
    matchSelectorAgainstCaptures(selector.id, [{ captureId, text: 'hello world' }], 'create')
    const matches = expectOk(
      await invoke(IPC_CHANNELS.CAPTURES_MATCHING_SELECTORS_FOR_CASE, caseId)
    )
    expect(matches).toEqual({ [captureId]: [selector] })
  })

  it("renders another member's thumbnail without writing it, and caches a local one", async () => {
    const png = await sharp({
      create: { width: 40, height: 30, channels: 3, background: { r: 1, g: 2, b: 3 } }
    })
      .png()
      .toBuffer()
    const received = captureRepo.insertCapture({
      caseId,
      url: 'https://example.com/received',
      title: 'Received',
      hash: 'receivedhash',
      timestamp: '2026-04-05T12:00:00.000Z',
      exhibitNumber: 1,
      author: { installationId: 'inst-alice', memberCode: 'AL' }
    })
    const local = captureRepo.insertCapture({
      caseId,
      url: 'https://example.com/local',
      title: 'Local',
      hash: 'localhash',
      timestamp: '2026-04-05T12:00:00.000Z'
    })
    for (const { id } of [received, local]) defaultCaptureStore.writeScreenshot(caseId, id, png)

    for (const { id } of [received, local]) {
      const thumb = expectOk<string>(await invoke(IPC_CHANNELS.CAPTURES_GET_THUMBNAIL, id))
      expect(thumb.length).toBeGreaterThan(0)
    }
    const thumbAt = (id: string) => defaultCaptureStore.thumbnailPaths(caseId, id).abs
    expect(existsSync(thumbAt(received.id))).toBe(false)
    expect(existsSync(thumbAt(local.id))).toBe(true)
  })

  it('counts captures by case', async () => {
    const counts = expectOk<Record<string, number>>(
      await invoke(IPC_CHANNELS.CAPTURES_COUNTS_BY_CASE)
    )
    expect(counts[caseId]).toBe(1)
  })

  it('toggles, reads and lists favorites', async () => {
    expectOk(await invoke(IPC_CHANNELS.CAPTURES_TOGGLE_FAVORITE, captureId))
    expect(expectOk(await invoke(IPC_CHANNELS.CAPTURES_IS_FAVORITE, captureId))).toBe(true)
    const favs = expectOk<string[]>(await invoke(IPC_CHANNELS.CAPTURES_LIST_FAVORITES, caseId))
    expect(favs).toHaveLength(1)
  })

  it('returns null mhtml url when capture has no mhtml path', async () => {
    expect(expectOk(await invoke(IPC_CHANNELS.CAPTURES_GET_MHTML_URL, captureId))).toBeNull()
  })

  // #1128. The Page tab reads null as a missing archive, so only a file that is not
  // there answers null; a lookup that fails for any other reason rejects.
  it('answers the mhtml url, null for a missing file, and rejects a failed lookup', async () => {
    const rel = `${caseId}/archive-1128.mhtml`
    const abs = defaultCaptureStore.resolveAbsolute(rel)
    const { id } = seedCapture({ format: 'mhtml', mhtmlPath: rel })
    writeFileSync(abs, 'mhtml-bytes')
    expect(expectOk(await invoke(IPC_CHANNELS.CAPTURES_GET_MHTML_URL, id))).toBe(
      pathToFileURL(abs).toString()
    )

    unlinkSync(abs)
    expect(expectOk(await invoke(IPC_CHANNELS.CAPTURES_GET_MHTML_URL, id))).toBeNull()

    // A path through a regular file fails with ENOTDIR, not ENOENT.
    writeFileSync(abs, 'mhtml-bytes')
    const through = seedCapture({ format: 'mhtml', mhtmlPath: `${rel}/inner.mhtml` })
    await expect(invoke(IPC_CHANNELS.CAPTURES_GET_MHTML_URL, through.id)).rejects.toThrow(/ENOTDIR/)
  })

  // #1708. The parser has its own known answers; this pins the channel's wiring.
  it('answers null links for a capture with no MHTML and for an unknown one', async () => {
    expect(expectOk(await invoke(IPC_CHANNELS.CAPTURES_GET_LINKS, captureId))).toBeNull()
    expect(expectOk(await invoke(IPC_CHANNELS.CAPTURES_GET_LINKS, 'missing'))).toBeNull()
  })

  // #991. The reader has its own known answers; this pins the channel's wiring.
  it('answers null MHTML parts for an unknown capture and for one with no MHTML', async () => {
    expect(expectOk(await invoke(IPC_CHANNELS.CAPTURES_LIST_MHTML_PARTS, 'missing'))).toBeNull()
    expect(expectOk(await invoke(IPC_CHANNELS.CAPTURES_LIST_MHTML_PARTS, captureId))).toBeNull()
  })

  it('lists the parts of the stored MHTML a capture names', async () => {
    const mhtmlPath = join(caseId, 'parts-fixture.mhtml')
    const cap = seedCapture({ format: 'mhtml', mhtmlPath })
    writeFileSync(
      defaultCaptureStore.resolveAbsolute(mhtmlPath),
      readFileSync(join(__dirname, 'services/fixtures/mhtml-parts.mhtml'))
    )
    const read = vi.spyOn(mhtmlParts, 'read')

    const listing = expectOk<MhtmlPartsListing | null>(
      await invoke(IPC_CHANNELS.CAPTURES_LIST_MHTML_PARTS, cap.id)
    )
    if (listing?.status !== 'listed') throw new Error(`expected a listing, got ${listing?.status}`)
    expect(listing.totalParts).toBe(6)
    expect(listing.snapshotLocation).toBe('https://example.com/report')
    // The archive is read through the process handed in at registration, not here (#2183).
    expect(read.mock.calls.map(([{ storedPath }]) => storedPath)).toEqual([mhtmlPath])
  })

  it('passes on a refusal to list the parts, and a failure of the process', async () => {
    const mhtmlPath = join(caseId, 'not-there.mhtml')
    const { id } = seedCapture({ format: 'mhtml', mhtmlPath })
    expect(expectOk(await invoke(IPC_CHANNELS.CAPTURES_LIST_MHTML_PARTS, id))).toMatchObject({
      status: 'refused',
      refusal: { reason: 'file-missing', path: mhtmlPath }
    })

    const exited = Object.assign(new Error('process exited'), { code: 'MHTML_PARTS_EXITED' })
    vi.spyOn(mhtmlParts, 'read').mockRejectedValueOnce(exited)
    await expect(invoke(IPC_CHANNELS.CAPTURES_LIST_MHTML_PARTS, id)).rejects.toBe(exited)
  })

  // #906. The legacy viewer is a <webview> that loads the artefact by file URL, so
  // this channel answers for the same file captures:getContent reads — resolved
  // through artifactPaths, not through the capture row's htmlPath column, which
  // this seed capture does not set.
  it('returns the pre-v11 html artefact as a file url', async () => {
    const url = expectOk<string | null>(await invoke(IPC_CHANNELS.CAPTURES_GET_HTML_URL, captureId))
    const expected = pathToFileURL(
      defaultCaptureStore.artifactPaths(caseId, captureId, 'html').abs
    ).toString()
    expect(url).toBe(expected)
  })

  it('returns null html url for an unknown capture and for one with no file on disk', async () => {
    expect(expectOk(await invoke(IPC_CHANNELS.CAPTURES_GET_HTML_URL, 'missing'))).toBeNull()
    const abs = defaultCaptureStore.artifactPaths(caseId, captureId, 'html').abs
    const bytes = readFileSync(abs)
    unlinkSync(abs)
    try {
      expect(expectOk(await invoke(IPC_CHANNELS.CAPTURES_GET_HTML_URL, captureId))).toBeNull()
    } finally {
      writeFileSync(abs, bytes)
    }
  })

  it('opens external http(s) urls and rejects other protocols', async () => {
    openExternal.mockResolvedValue(undefined)
    expectOk(await invoke(IPC_CHANNELS.CAPTURES_OPEN_EXTERNAL, 'https://example.com'))
    expect(openExternal).toHaveBeenCalledWith('https://example.com')

    const bad = await invoke<{ ok: boolean; code?: string }>(
      IPC_CHANNELS.CAPTURES_OPEN_EXTERNAL,
      'file:///etc/passwd'
    )
    expect(bad.ok).toBe(false)
    expect(bad.code).toBe('INVALID_URL_PROTOCOL')

    const malformed = await invoke<{ ok: boolean; code?: string }>(
      IPC_CHANNELS.CAPTURES_OPEN_EXTERNAL,
      'not a url'
    )
    expect(malformed.ok).toBe(false)
    expect(malformed.code).toBe('INVALID_URL')
  })

  it('returns null when downloading a missing capture and writes the file otherwise', async () => {
    expect(expectOk(await invoke(IPC_CHANNELS.CAPTURES_DOWNLOAD, 'missing'))).toBeNull()

    const target = join(userDataPath, 'out.html')
    showSaveDialog.mockResolvedValueOnce({ canceled: false, filePath: target })
    const saved = expectOk<string>(await invoke(IPC_CHANNELS.CAPTURES_DOWNLOAD, captureId))
    expect(saved).toBe(target)
    expect(readFileSync(target, 'utf-8')).toBe('<html>hi</html>')
  })

  it('downloads the raw .mhtml artifact for mhtml-format captures', async () => {
    const mhtmlBody = 'MIME-Version: 1.0\r\nContent-Type: multipart/related\r\n\r\nmhtml-bytes'
    const cap = seedCapture({ format: 'mhtml' })
    const mhtmlPaths = defaultCaptureStore.artifactPaths(caseId, cap.id, 'mhtml')
    writeFileSync(mhtmlPaths.abs, mhtmlBody)

    const target = join(userDataPath, 'out.mhtml')
    showSaveDialog.mockResolvedValueOnce({ canceled: false, filePath: target })
    const saved = expectOk<string>(await invoke(IPC_CHANNELS.CAPTURES_DOWNLOAD, cap.id))
    expect(saved).toBe(target)
    expect(readFileSync(target, 'utf-8')).toBe(mhtmlBody)

    const dialogArgs = showSaveDialog.mock.calls.at(-1)![0] as {
      defaultPath: string
      filters: Array<{ extensions: string[] }>
    }
    expect(dialogArgs.defaultPath.endsWith('.mhtml')).toBe(true)
    expect(dialogArgs.filters[0].extensions).toContain('mhtml')
  })

  // #509: the PDF cover's trusted-time row must come from the case manifest, not
  // from the rebuildable captures.trustedTimeStatus mirror. Both directions of
  // disagreement are pinned, and the assertion runs the real row builder so the
  // wiring and the printed wording are checked together.
  describe('PDF cover trusted time', () => {
    const CONTENT_HASH = 'b'.repeat(64)

    // Seeds an mhtml capture with its artifact on disk, sets the DB mirror to
    // `mirror`, exports the PDF, and returns the exported capture's id together
    // with what the cover would print.
    async function exportPdfCover(
      mirror: TrustedTime
    ): Promise<{ id: string; rows: [string, string][] }> {
      const cap = seedCapture({ format: 'mhtml', hash: CONTENT_HASH })
      writeFileSync(defaultCaptureStore.artifactPaths(caseId, cap.id, 'mhtml').abs, 'mhtml-bytes')
      captureRepo.setCaptureTrustedTime(cap.id, mirror)
      renderCapturePdf.mockResolvedValueOnce(Buffer.from('%PDF-1.4'))
      showSaveDialog.mockResolvedValueOnce({
        canceled: false,
        filePath: join(userDataPath, `${mirror}.pdf`)
      })

      expectOk(await invoke(IPC_CHANNELS.CAPTURES_DOWNLOAD_PDF, cap.id))

      const [capture, , trustedTime, personaLabel, timeLimit] = renderCapturePdf.mock.calls.at(
        -1
      ) as [Capture, string, TrustedTimeResult, string | null, EntryTimeLimit | null]
      expect(capture.trustedTimeStatus).toBe(mirror)
      return {
        id: cap.id,
        rows: buildPdfMetadataRows(capture, trustedTime, personaLabel, timeLimit)
      }
    }

    // Appends a timestamp entry for CONTENT_HASH, so the manifest answers
    // 'rfc3161' for it.
    function stampContentHashInManifest(): void {
      appendManifestEntry(join(storage.getStorageRoot(), caseId), {
        type: 'timestamp',
        caseId,
        captureContentHash: CONTENT_HASH,
        timestamp: '2026-04-05T12:00:05.000Z',
        tsaToken: buildSyntheticToken({
          contentHash: CONTENT_HASH,
          genTime: new Date('2026-04-05T12:00:04.000Z'),
          tsaDnsName: 'tsa.example.net'
        }).toString('base64'),
        operatorId: 'op-1',
        operatorName: 'Operator One',
        toolVersion: '1.2.3'
      })
    }

    function trustedTimeRow(rows: [string, string][]): string | undefined {
      return rows.find(([label]) => label === 'Trusted time')?.[1]
    }

    it('prints the manifest floor when the mirror claims a token the manifest lacks', async () => {
      // Mirror says rfc3161; the manifest holds no entry for this hash at all.
      const { rows } = await exportPdfCover('rfc3161')

      expect(trustedTimeRow(rows)).toBe(
        'Local clock only: no RFC 3161 token is retained for this capture'
      )
    })

    it('prints the retained token when the mirror understates the manifest', async () => {
      stampContentHashInManifest()

      const { rows } = await exportPdfCover('none')

      expect(trustedTimeRow(rows)).toContain('RFC 3161 token retained')
      expect(trustedTimeRow(rows)).toContain('tsa.example.net')
      expect(trustedTimeRow(rows)).toContain('2026-04-05T12:00:04.000Z')
    })

    // #543: a missing chain holds no token and no Persona. One that is there and cannot be read,
    // here a directory at its path, stops the export with a plain message.
    it('writes the PDF for a case with no chain file', async () => {
      rmSync(join(storage.getStorageRoot(), caseId, 'manifest.jsonl'))

      const { rows } = await exportPdfCover('none')

      expect(trustedTimeRow(rows)).toBe(
        'Local clock only: no RFC 3161 token is retained for this capture'
      )
      expect(rows.map(([label]) => label)).not.toContain('Persona')
    })

    it("writes no PDF and says why when this installation's own chain cannot be read", async () => {
      const chain = join(storage.getStorageRoot(), caseId, 'manifest.jsonl')
      rmSync(chain)
      mkdirSync(chain)
      const cap = seedCapture({ format: 'mhtml', hash: CONTENT_HASH })
      writeFileSync(defaultCaptureStore.artifactPaths(caseId, cap.id, 'mhtml').abs, 'mhtml-bytes')
      const filePath = join(userDataPath, 'unreadable.pdf')
      showSaveDialog.mockResolvedValueOnce({ canceled: false, filePath })
      renderCapturePdf.mockClear()

      expect(await invoke(IPC_CHANNELS.CAPTURES_DOWNLOAD_PDF, cap.id)).toEqual({
        ok: false,
        code: 'PDF_PERSONA_UNREADABLE',
        error:
          "No PDF was written. Birdbrain could not read the Case's signed records, so it cannot " +
          'tell whether this Capture was taken under a Persona.'
      })
      expect(renderCapturePdf).not.toHaveBeenCalled()
      expect(existsSync(filePath)).toBe(false)
    })

    // #520: the other half of the constraint. Reading the axis from the manifest
    // is not enough — an export is a read path, so it must also leave the mirror
    // alone. reconcileCaptureTrustedTime resolves the same value but writes it
    // through (trustedTime.ts), and the cover assertions above cannot see that:
    // they read the Capture row the handler loaded before any write. These
    // re-read the row from the database afterwards, so swapping the handler to
    // reconcileCaptureTrustedTime fails here in both directions.
    it('leaves the mirror unchanged when it overstates the manifest', async () => {
      const { id } = await exportPdfCover('rfc3161')

      // The manifest holds no entry for CONTENT_HASH, so the export resolved
      // 'none'; a write-through would have demoted the row to it.
      expect(captureRepo.getCapture(id)?.trustedTimeStatus).toBe('rfc3161')
    })

    it('leaves the mirror unchanged when it understates the manifest', async () => {
      stampContentHashInManifest()

      const { id } = await exportPdfCover('none')

      // The export resolved 'rfc3161' from the manifest; a write-through would
      // have promoted the row to it.
      expect(captureRepo.getCapture(id)?.trustedTimeStatus).toBe('none')
    })
  })

  // The Exhibit read paths (#1147). Registration is already asserted above;
  // this is the round trip through the handlers, so a channel wired to the
  // wrong service or argument order fails here rather than in the renderer.
  it('answers the exhibit inventory, manifest snapshot and exhibit verify', async () => {
    const inventory = expectOk<{ caseId: string; rows: Array<{ rowType: string; id: string }> }>(
      await invoke(IPC_CHANNELS.EXHIBITS_INVENTORY, caseId)
    )
    expect(inventory.caseId).toBe(caseId)
    expect(inventory.rows.map((row) => row.id)).toContain(captureId)

    const snapshot = expectOk<{ caseId: string; signers: unknown[] }>(
      await invoke(IPC_CHANNELS.MANIFEST_SNAPSHOT, caseId)
    )
    expect(snapshot.caseId).toBe(caseId)
    expect(Array.isArray(snapshot.signers)).toBe(true)

    const verified = expectOk<{ kind: string; status: string }>(
      await invoke(IPC_CHANNELS.EXHIBITS_VERIFY, caseId, captureId)
    )
    expect(verified.kind).toBe('capture')
    expect(verified.status).toBeDefined()
  })

  // The sync pill's read (#1512): a Case nobody shared has no peers and
  // nothing to report.
  it('answers whether sharing is available, and stores or refuses a relay URL (#1809)', async () => {
    expect(expectOk<boolean>(await invoke(IPC_CHANNELS.SHARING_IS_AVAILABLE))).toBe(
      irohBinding() !== null
    )
    expectOk(await invoke(IPC_CHANNELS.SHARING_SET_RELAY_URL, 'https://relay.example.org/'))
    expect(settings.getSettings().sharingRelayUrl).toBe('https://relay.example.org/')
    const refused = (await invoke(IPC_CHANNELS.SHARING_SET_RELAY_URL, 'nope')) as {
      ok: boolean
      code?: string
    }
    expect(refused).toMatchObject({ ok: false, code: 'relay-url-invalid' })
    expectOk(await invoke(IPC_CHANNELS.SHARING_SET_RELAY_URL, ''))
    expect(settings.getSettings().sharingRelayUrl).toBe('')
  })

  it('answers the sync state of a Case', async () => {
    const state = expectOk<{ phase: string; peersTotal: number; lastError: unknown }>(
      await invoke(IPC_CHANNELS.SHARING_GET_SYNC_STATE, caseId)
    )
    expect(state).toEqual({
      phase: 'idle',
      peersReachable: 0,
      peersTotal: 0,
      peers: [],
      transfer: null,
      lastSuccessAt: null,
      lastError: null,
      egress: 'direct'
    })
  })

  // The sharing channels (#1810): each refusal arrives as `{ ok: false }`
  // under its SharingError code, a Case that does not exist is NOT_FOUND,
  // and with no transport wired in the network calls refuse
  // `sharing-unavailable` and share nothing.
  it('refuses the sharing commands on a Case nobody shared, under the named code', async () => {
    settings.updateSettings({ operatorName: 'Operator One' })
    const failure = async (channel: string, ...args: unknown[]): Promise<string | undefined> => {
      const result = (await invoke(channel, ...args)) as { ok: boolean; code?: string }
      expect(result.ok).toBe(false)
      return result.code
    }
    expect(await failure(IPC_CHANNELS.SHARING_CREATE_INVITE, caseId)).toBe('sharing-unavailable')
    expect(await failure(IPC_CHANNELS.SHARING_SYNC_NOW, caseId)).toBe('not-shared')
    expect(await failure(IPC_CHANNELS.SHARING_JOIN, 'bbinvite1nope')).toBe('invite-malformed')
    expect(await failure(IPC_CHANNELS.SHARING_READ_INVITE, 'nope')).toBe('invite-malformed')
    expect(await failure(IPC_CHANNELS.SHARING_REVOKE, caseId, 'someone')).toBe('not-shared')
    expect(await failure(IPC_CHANNELS.SHARING_EXCLUDE_EXHIBIT, caseId, captureId)).toBe(
      'not-shared'
    )
    expect(await failure(IPC_CHANNELS.SHARING_CANCEL_INVITE, caseId, 'nope')).toBe(
      'invite-not-found'
    )
    expect(await failure(IPC_CHANNELS.SHARING_APPROVE_JOIN, caseId, 'r', 'AB')).toBe(
      'sharing-unavailable'
    )
    expect(await failure(IPC_CHANNELS.SHARING_DECLINE_JOIN, caseId, 'r')).toBe(
      'sharing-unavailable'
    )
    for (const channel of [
      IPC_CHANNELS.SHARING_GET_MEMBERS,
      IPC_CHANNELS.SHARING_SYNC_NOW,
      IPC_CHANNELS.SHARING_CREATE_INVITE,
      IPC_CHANNELS.SHARING_REVOKE
    ]) {
      expect(await failure(channel, 'no-such-case', 'x', 'y')).toBe('NOT_FOUND')
    }
    expect(caseRepo.getCase(caseId)?.sharedAt).toBeUndefined()
    const members = expectOk<{ isOwner: boolean; members: unknown[]; invites: unknown[] }>(
      await invoke(IPC_CHANNELS.SHARING_GET_MEMBERS, caseId)
    )
    expect(members).toMatchObject({ isOwner: false, members: [], invites: [], pendingJoins: [] })
  })

  it('creates, reads and cancels an invite, and revokes and excludes, once a transport is wired', async () => {
    settings.updateSettings({ operatorName: 'Operator One' })
    const hub = new MemoryHub()
    sharingService.setTransportProvider(async () => hub.createTransport('owner-node'))
    const invite = expectOk<{ inviteId: string; invite: string; expiresAt: string }>(
      await invoke(IPC_CHANNELS.SHARING_CREATE_INVITE, caseId, 'TC')
    )
    expect(invite.invite.startsWith('bbinvite1')).toBe(true)
    expect(caseRepo.getCase(caseId)?.sharedAt).toBeDefined()
    expect(expectOk(await invoke(IPC_CHANNELS.SHARING_READ_INVITE, invite.invite))).toEqual({
      caseId,
      ownerName: settings.getSettings().operatorName,
      expiresAt: invite.expiresAt
    })
    const members = expectOk<{ isOwner: boolean; invites: Array<{ inviteId: string }> }>(
      await invoke(IPC_CHANNELS.SHARING_GET_MEMBERS, caseId)
    )
    expect(members.isOwner).toBe(true)
    expect(members.invites.map((i) => i.inviteId)).toEqual([invite.inviteId])
    expectOk(await invoke(IPC_CHANNELS.SHARING_CANCEL_INVITE, caseId, invite.inviteId))
    expect(
      expectOk<{ invites: unknown[] }>(await invoke(IPC_CHANNELS.SHARING_GET_MEMBERS, caseId))
        .invites
    ).toEqual([])
    // The Owner's own invite pasted back: the Case exists here.
    const own = (await invoke(IPC_CHANNELS.SHARING_JOIN, invite.invite)) as { code?: string }
    expect(own.code).toBe('case-exists')

    // The seeded Capture has a row and no chain entry, so it is not an
    // Exhibit the walk holds; one with an entry is.
    const missing = (await invoke(IPC_CHANNELS.SHARING_EXCLUDE_EXHIBIT, caseId, captureId)) as {
      code?: string
    }
    expect(missing.code).toBe('exhibit-not-found')
    appendManifestEntry(join(storage.getStorageRoot(), caseId), {
      type: 'capture',
      captureId,
      caseId,
      url: 'https://example.com',
      timestamp: '2026-04-05T12:00:00.000Z',
      contentHash: 'c'.repeat(64),
      sizeBytes: 10,
      operatorId: 'op-1',
      operatorName: 'Operator One',
      toolVersion: '1.2.3'
    })
    const excluded = expectOk<{ exhibitId: string; authorInstallationId: string }>(
      await invoke(IPC_CHANNELS.SHARING_EXCLUDE_EXHIBIT, caseId, captureId, 'withdrawn')
    )
    expect(excluded.exhibitId).toBe(captureId)
    const peer = await addMember(caseId, {
      installationId: 'installation-peer',
      publicKeyPem: PEER_PUBLIC_KEY,
      operatorName: 'Peer',
      nodeId: 'peer-node',
      memberCode: 'PR'
    })
    const revoked = expectOk<{ revokedAtIndex: number | null }>(
      await invoke(IPC_CHANNELS.SHARING_REVOKE, caseId, peer.installationId)
    )
    expect(revoked.revokedAtIndex).not.toBeNull()
    expect(listCaseMembers(caseId)).toHaveLength(2)
    const outcomes = expectOk<Array<{ outcome: string }>>(
      await invoke(IPC_CHANNELS.SHARING_SYNC_NOW, caseId)
    )
    expect(outcomes).toEqual([])
    await sharingService.close()
  })

  // The Staging Pool channels (#1148). The dialog lives in the upload
  // handler, so a cancel is an empty list; commit and discard take an id list
  // that is shape-checked before anything reaches the pool.
  it('uploads, commits and discards pooled files, and treats a cancelled dialog as empty', async () => {
    // The commit signs an `exhibit` entry, which needs a name (X47).
    settings.updateSettings({ operatorName: 'Operator One' })
    expect(expectOk(await invoke(IPC_CHANNELS.STAGING_UPLOAD, caseId))).toEqual([])

    const source = join(userDataPath, 'bundle.zip')
    writeFileSync(source, Buffer.concat([Buffer.from([0x50, 0x4b, 0x03, 0x04]), Buffer.from('z')]))
    showOpenDialog.mockResolvedValueOnce({ canceled: false, filePaths: [source] })
    const staged = expectOk<Array<{ id: string; kind: string; name: string }>>(
      await invoke(IPC_CHANNELS.STAGING_UPLOAD, caseId)
    )
    expect(staged).toHaveLength(1)
    expect(staged[0]).toMatchObject({ kind: 'attachment', name: 'bundle.zip' })

    const bad = (await invoke(IPC_CHANNELS.STAGING_COMMIT, caseId, 'not-a-list')) as {
      ok: boolean
      code?: string
    }
    expect(bad.ok).toBe(false)
    expect(bad.code).toBe('INVALID_BATCH_PAYLOAD')

    const committed = expectOk<{ outcomes: Array<{ status: string }> }>(
      await invoke(IPC_CHANNELS.STAGING_COMMIT, caseId, [staged[0].id])
    )
    expect(committed.outcomes[0].status).toBe('committed')

    showOpenDialog.mockResolvedValueOnce({ canceled: false, filePaths: [source] })
    const [again] = expectOk<Array<{ id: string }>>(
      await invoke(IPC_CHANNELS.STAGING_UPLOAD, caseId)
    )
    const discarded = expectOk<{ discarded: string[] }>(
      await invoke(IPC_CHANNELS.STAGING_DISCARD, caseId, [again.id])
    )
    expect(discarded).toEqual({ discarded: [again.id] })
  })

  it('verifies a capture and deletes it', async () => {
    const verification = expectOk<{ status: string }>(
      await invoke(IPC_CHANNELS.CAPTURES_VERIFY, captureId)
    )
    expect(verification.status).toBeDefined()

    expect(expectOk(await invoke(IPC_CHANNELS.CAPTURES_DELETE, captureId))).toEqual({
      deleted: true
    })
    expect(expectOk<Capture[]>(await invoke(IPC_CHANNELS.CAPTURES_LIST, caseId))).toHaveLength(0)
    expect(expectOk(await invoke(IPC_CHANNELS.CAPTURES_DELETE, captureId))).toEqual({
      deleted: false
    })
  })

  // The lifecycle's refusal itself is pinned in captureLifecycle.test.ts; this is the mapping.
  it('answers a delete the lifecycle refuses for want of a name as a refusal (X47)', async () => {
    const fault = new Error('disk gone')
    const remove = vi
      .fn<CaptureLifecycle['delete']>()
      .mockRejectedValueOnce(new OperatorNameRequiredError())
      .mockRejectedValueOnce(fault)
    const selectorLifecycle = createSelectorLifecycle({ emitRematched: vi.fn() })
    registerIpcHandlers({
      mhtmlParts,
      selectorLifecycle,
      captureLifecycle: { ...createCaptureLifecycle({ selectorLifecycle }), delete: remove },
      recaptureService,
      updaterService,
      sessionService,
      sharingService
    })

    expect(expectOk(await invoke(IPC_CHANNELS.CAPTURES_DELETE, captureId))).toEqual({
      deleted: false,
      reason: 'operator_name_required'
    })
    await expect(invoke(IPC_CHANNELS.CAPTURES_DELETE, captureId)).rejects.toBe(fault)
  })

  // #462. This test used to assert that nothing answers CAPTURE_SERVER_PORT,
  // which is not a property the suite controls: no test file binds 19845 (the
  // three that start the server allocate from 19846, 19960 and 19990), so the
  // binder was always a process outside the suite — on WSL2, a Birdbrain
  // running on the Windows host, forwarded onto the distro's 127.0.0.1 and
  // invisible to `ss` inside it. It also cost two 2s AbortSignal waits, ~4041ms
  // against the 5s default, because that loopback drops SYNs to unbound ports
  // rather than refusing them. Both modes are gone: the handlers resolve the
  // port from the live listener and never probe when there is none.
  it('reports failure for the http/pipeline self-tests when the server is down', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch')
    try {
      const http = expectOk<SelfTestResult>(await invoke(IPC_CHANNELS.CAPTURES_TEST_HTTP))
      expect(http.success).toBe(false)
      expect(http.error).toBe('Capture server is not running')

      const pipeline = expectOk<SelfTestResult>(await invoke(IPC_CHANNELS.CAPTURES_TEST_PIPELINE))
      expect(pipeline.success).toBe(false)
      expect(pipeline.error).toBe('Capture server is not running')

      // The load-bearing assertion: no request left the process, so no listener
      // anywhere on the machine can turn this into a pass or a timeout.
      expect(fetchSpy).not.toHaveBeenCalled()
    } finally {
      fetchSpy.mockRestore()
    }
  })

  it('runs the self-tests against the port the server actually bound', async () => {
    const selectorLifecycle = createSelectorLifecycle({ emitRematched: vi.fn() })
    const captureLifecycle = createCaptureLifecycle({ selectorLifecycle })
    // Port 0 lets the OS pick, so this test owns its port and contends for
    // nothing — least of all the production constant.
    await startCaptureServer({ selectorLifecycle, captureLifecycle, sessionService }, 0)
    const fetchSpy = vi.spyOn(globalThis, 'fetch')
    // Matched by URL, not by call index: the ingest the pipeline test performs
    // may grow its own outbound requests, and a positional [0]/[1] would then
    // fail on the shift rather than on the port.
    const requestedUrls = (): string[] => fetchSpy.mock.calls.map(([input]) => String(input))
    try {
      const port = getCaptureServerPort()
      expect(port).not.toBeNull()
      expect(port).not.toBe(CAPTURE_SERVER_PORT)

      const http = expectOk<SelfTestResult>(await invoke(IPC_CHANNELS.CAPTURES_TEST_HTTP))
      expect(http.success).toBe(true)
      expect(requestedUrls()).toContain(`http://127.0.0.1:${port}/api/status`)

      settings.updateSettings({ operatorName: 'Test Operator' })
      const pipeline = expectOk<SelfTestResult>(await invoke(IPC_CHANNELS.CAPTURES_TEST_PIPELINE))
      expect(pipeline.success).toBe(true)
      expect(requestedUrls()).toContain(`http://127.0.0.1:${port}/api/captures/test`)
      // The regression this file exists to catch: nothing was aimed at the
      // constant, whoever else answers there.
      expect(requestedUrls().filter((u) => u.includes(`:${CAPTURE_SERVER_PORT}/`))).toEqual([])
    } finally {
      fetchSpy.mockRestore()
      await stopCaptureServer()
    }
    expect(getCaptureServerPort()).toBeNull()
    // Stopping again is a no-op rather than a throw, and leaves the port unset.
    await stopCaptureServer()
    expect(getCaptureServerPort()).toBeNull()
  })
})

// staging:readToolReport (#2419): a pooled file read as a tool report, writing nothing.
describe('ipcHandlers — tool report of a pooled file', () => {
  const FIXTURES = join(__dirname, '../../src/packages/tool-report/tests/fixtures')
  const fixture = (name: string): Buffer => readFileSync(join(FIXTURES, name))
  const FORUM = 'https://forum.example/members/fixture_handle_01'
  const CODE = 'https://code.example/fixture_handle_01'
  const PHOTOS = 'https://photos.example/u/fixture_handle_01'
  const identifier = 'fixture_handle_01'

  async function pool(name: string, bytes: Buffer, intoCase = caseId): Promise<StagingFile> {
    const source = join(userDataPath, name)
    writeFileSync(source, bytes)
    const [row] = await uploadToStaging(intoCase, [source])
    return row
  }

  async function readReport(stagingId: unknown): Promise<StagingToolReportResult> {
    return expectOk<StagingToolReportResult>(
      await invoke(IPC_CHANNELS.STAGING_READ_TOOL_REPORT, caseId, stagingId)
    )
  }

  // The buffer the pooled read returned on its only call so far.
  async function pooledBytes(): Promise<Buffer> {
    expect(readPooledReport).toHaveBeenCalledTimes(1)
    const read = await readPooledReport.mock.results[0].value
    if (read.status !== 'read') throw new Error(`expected bytes, got ${JSON.stringify(read)}`)
    return read.bytes
  }

  // Known-answer test through the channel, with the records written out by hand.
  it('reads a pooled Maigret report into its three records, parsing the pooled buffer once', async () => {
    const row = await pool('report.json', fixture('maigret-0.6.7-ndjson.json'))

    expect(await readReport(row.id)).toEqual({
      status: 'report',
      report: {
        ok: true,
        adapter: { id: 'maigret-ndjson', version: 1, tool: 'Maigret', identifierKind: 'handle' },
        records: [
          { site: 'ExampleForum', address: FORUM, identifier, similar: false, line: 1 },
          { site: 'ExampleCode', address: CODE, identifier, similar: false, line: 2 },
          { site: 'ExamplePhotos', address: PHOTOS, identifier, similar: false, line: 3 }
        ]
      }
    })
    const bytes = await pooledBytes()
    expect(toolReport.read).toHaveBeenCalledTimes(1)
    expect(toolReport.read.mock.calls[0]).toHaveLength(1)
    expect(toolReport.read.mock.calls[0][0]).toBe(bytes)
    expect(toolReport.encode).not.toHaveBeenCalled()
    expect(toolReport.decode).not.toHaveBeenCalled()
  })

  it('reads a pooled Sherlock report into its three claimed rows', async () => {
    const row = await pool('fixture_handle_01.csv', fixture('sherlock-0.16.2.csv'))

    expect(await readReport(row.id)).toEqual({
      status: 'report',
      report: {
        ok: true,
        adapter: { id: 'sherlock-csv', version: 1, tool: 'Sherlock', identifierKind: 'handle' },
        records: [
          { site: 'ExampleForum', address: FORUM, identifier, similar: null, line: 2 },
          { site: 'ExamplePhotos', address: PHOTOS, identifier, similar: null, line: 3 },
          { site: 'ExampleCode', address: CODE, identifier, similar: null, line: 4 }
        ]
      }
    })
  })

  it('returns the reason for a file no adapter reads, an empty file and a header-only report', async () => {
    const pdf = await pool('report.pdf', Buffer.from('%PDF-1.7\n%%EOF\n'))
    const empty = await pool('empty.json', Buffer.alloc(0))
    const headerOnly = await pool(
      'header.csv',
      Buffer.from('username,name,url_main,url_user,exists,http_status,response_time_s\r\n')
    )

    expect(await readReport(pdf.id)).toMatchObject({
      status: 'report',
      report: { ok: false, refusal: { kind: 'unknown-format' } }
    })
    expect(await readReport(empty.id)).toMatchObject({
      status: 'report',
      report: { ok: false, refusal: { kind: 'empty-file' } }
    })
    expect(await readReport(headerOnly.id)).toEqual({
      status: 'report',
      report: {
        ok: true,
        adapter: { id: 'sherlock-csv', version: 1, tool: 'Sherlock', identifierKind: 'handle' },
        records: []
      }
    })
  })

  it('refuses changed bytes, a deleted file, and an unknown or foreign row, with no records', async () => {
    const changed = await pool('changed.json', fixture('maigret-0.6.7-ndjson.json'))
    const edited = readFileSync(join(storage.getStorageRoot(), changed.path))
    edited[10] ^= 0x01
    writeFileSync(join(storage.getStorageRoot(), changed.path), edited)
    const gone = await pool('gone.csv', fixture('sherlock-0.16.2.csv'))
    unlinkSync(join(storage.getStorageRoot(), gone.path))
    const other = caseRepo.createCase({ name: 'Other' }).id
    storage.ensureCaseDir(other)
    const foreign = await pool('foreign.csv', fixture('sherlock-0.16.2.csv'), other)

    expect(await readReport(changed.id)).toEqual({ status: 'refused', reason: 'changed' })
    expect(await readReport(gone.id)).toEqual({ status: 'refused', reason: 'missing' })
    expect(await readReport('nope')).toEqual({ status: 'refused', reason: 'not_found' })
    expect(await readReport(foreign.id)).toEqual({ status: 'refused', reason: 'not_found' })
    expect(toolReport.read).not.toHaveBeenCalled()
  })

  it('refuses a file that grows past the limit while it is read, and parses nothing', async () => {
    const row = await pool('report.csv', fixture('sherlock-0.16.2.csv'))
    // The real pooled read and bounded read, over a handle whose file outgrows its size check.
    const growing: ReportFileHandle = {
      stat: async () => ({ size: row.sizeBytes }),
      read: async (buffer, offset, length) => {
        buffer.fill(0x61, offset, offset + length)
        return { bytesRead: length }
      },
      close: async () => {}
    }
    const actual =
      await vi.importActual<typeof import('@main/services/staging')>('@main/services/staging')
    readPooledReport.mockImplementationOnce((id, stagingId) =>
      actual.readPooledReport(id, stagingId, { openReportFile: async () => growing })
    )

    expect(await readReport(row.id)).toEqual({
      status: 'report',
      report: {
        ok: false,
        refusal: {
          kind: 'size-limit',
          message: 'The file is over the 33554432 bytes a tool report may be.'
        }
      }
    })
    expect(toolReport.read).not.toHaveBeenCalled()
  })

  it('parses the very buffer the bounded operation returned, once', async () => {
    const row = await pool('report.json', fixture('maigret-0.6.7-ndjson.json'))
    const bytes = fixture('maigret-0.6.7-ndjson.json')
    const readBounded = vi.fn<BoundedRead>(async () => ({ status: 'read', bytes }))
    const actual =
      await vi.importActual<typeof import('@main/services/staging')>('@main/services/staging')
    readPooledReport.mockImplementationOnce((id, stagingId) =>
      actual.readPooledReport(id, stagingId, { readBounded })
    )

    expect(await readReport(row.id)).toMatchObject({ status: 'report', report: { ok: true } })
    expect(readBounded).toHaveBeenCalledTimes(1)
    expect(toolReport.read).toHaveBeenCalledTimes(1)
    expect(toolReport.read.mock.calls[0]).toHaveLength(1)
    expect(toolReport.read.mock.calls[0][0]).toBe(bytes)
  })

  it('refuses a row id that is not a string before the pool is touched', async () => {
    const refused = (await invoke(IPC_CHANNELS.STAGING_READ_TOOL_REPORT, caseId, 42)) as {
      ok: boolean
      code?: string
    }

    expect(refused).toMatchObject({ ok: false, code: 'INVALID_STAGING_ID' })
    expect(readPooledReport).not.toHaveBeenCalled()
  })

  it('writes nothing, and reads with no operator name set', async () => {
    settings.updateSettings({ operatorName: '' })
    const caseDir = join(storage.getStorageRoot(), caseId)
    appendManifestEntry(caseDir, {
      type: 'capture',
      captureId,
      caseId,
      url: 'https://example.com',
      timestamp: '2026-04-05T12:00:00.000Z',
      contentHash: 'c'.repeat(64),
      sizeBytes: 10,
      operatorId: 'op-1',
      operatorName: 'Operator One',
      toolVersion: '1.2.3'
    })
    const row = await pool('report.json', fixture('maigret-0.6.7-ndjson.json'))
    const state = () => {
      const db = getDb()
      const tables = db
        .prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name")
        .all() as { name: string }[]
      return {
        manifest: readFileSync(join(caseDir, MANIFEST_FILENAME)),
        tables: Object.fromEntries(
          tables.map(({ name }) => [name, db.prepare(`SELECT * FROM "${name}"`).all()])
        ),
        files: readdirSync(caseDir, { recursive: true }).sort()
      }
    }
    const before = state()
    expect(before.manifest.length).toBeGreaterThan(0)

    expect(await readReport(row.id)).toMatchObject({ status: 'report', report: { ok: true } })

    expect(state()).toEqual(before)
    expect(getStagingFile(row.id)).toEqual(row)
    expect(readFileSync(join(storage.getStorageRoot(), row.path))).toEqual(
      fixture('maigret-0.6.7-ndjson.json')
    )
  })
})

// exhibits:readToolReport (#2299): the same file once it is committed, checked against its entry.
describe('ipcHandlers — tool report of a committed file', () => {
  const FIXTURES = join(__dirname, '../../src/packages/tool-report/tests/fixtures')
  const FORUM = 'https://forum.example/members/fixture_handle_01'
  const CODE = 'https://code.example/fixture_handle_01'
  const PHOTOS = 'https://photos.example/u/fixture_handle_01'
  const identifier = 'fixture_handle_01'

  beforeEach(() => settings.updateSettings({ operatorName: 'Test Operator' }))

  async function commit(name: string, fixture: string): Promise<string> {
    const source = join(userDataPath, name)
    copyFileSync(join(FIXTURES, fixture), source)
    const [row] = await uploadToStaging(caseId, [source])
    const { outcomes } = await commitStagedFiles(caseId, [row.id])
    if (outcomes[0].status !== 'committed') throw new Error('commit failed')
    return outcomes[0].exhibitId
  }

  const readReport = async (exhibitId: unknown): Promise<ExhibitToolReportResult> =>
    expectOk(await invoke(IPC_CHANNELS.EXHIBITS_READ_TOOL_REPORT, caseId, exhibitId))

  // Known-answer test through the channel, with the records written out by hand.
  it('reads a committed Maigret and a committed Sherlock report into their three records', async () => {
    const maigret = await commit('report.json', 'maigret-0.6.7-ndjson.json')
    const sherlock = await commit('fixture_handle_01.csv', 'sherlock-0.16.2.csv')

    expect(await readReport(maigret)).toEqual({
      status: 'report',
      report: {
        ok: true,
        adapter: { id: 'maigret-ndjson', version: 1, tool: 'Maigret', identifierKind: 'handle' },
        records: [
          { site: 'ExampleForum', address: FORUM, identifier, similar: false, line: 1 },
          { site: 'ExampleCode', address: CODE, identifier, similar: false, line: 2 },
          { site: 'ExamplePhotos', address: PHOTOS, identifier, similar: false, line: 3 }
        ]
      },
      recording: 'possible'
    })
    expect(await readReport(sherlock)).toEqual({
      status: 'report',
      report: {
        ok: true,
        adapter: { id: 'sherlock-csv', version: 1, tool: 'Sherlock', identifierKind: 'handle' },
        records: [
          { site: 'ExampleForum', address: FORUM, identifier, similar: null, line: 2 },
          { site: 'ExamplePhotos', address: PHOTOS, identifier, similar: null, line: 3 },
          { site: 'ExampleCode', address: CODE, identifier, similar: null, line: 4 }
        ]
      },
      recording: 'possible'
    })
  })

  it('writes no Manifest Entry and no Derived File', async () => {
    const exhibitId = await commit('report.json', 'maigret-0.6.7-ndjson.json')
    const caseDir = join(storage.getStorageRoot(), caseId)
    const state = () => ({
      manifest: readFileSync(join(caseDir, MANIFEST_FILENAME), 'utf-8'),
      derived: getDb().prepare('SELECT * FROM derived_files').all(),
      files: readdirSync(caseDir, { recursive: true }).sort()
    })
    const before = state()

    expect(await readReport(exhibitId)).toMatchObject({ status: 'report', report: { ok: true } })

    expect(state()).toEqual(before)
    expect(toolReport.encode).not.toHaveBeenCalled()
  })

  it('records the list of a pooled report in its commit, and of a committed one when asked', async () => {
    const source = join(userDataPath, 'report.json')
    copyFileSync(join(FIXTURES, 'maigret-0.6.7-ndjson.json'), source)
    const [row] = await uploadToStaging(caseId, [source])
    const { outcomes } = expectOk<StagingCommitResult>(
      await invoke(IPC_CHANNELS.STAGING_COMMIT, caseId, [row.id])
    )
    const recorded = { status: 'recorded', adapter: { id: 'maigret-ndjson' }, recordCount: 3 }
    expect(outcomes).toMatchObject([{ status: 'committed', toolReport: recorded }])

    const earlier = await commit('earlier.json', 'maigret-0.6.7-ndjson.json')
    expect(
      expectOk(await invoke(IPC_CHANNELS.EXHIBITS_RECORD_TOOL_REPORT, caseId, earlier))
    ).toEqual(expect.objectContaining({ status: 'recorded', recordCount: 3 }))
    expect(await readReport(earlier)).toMatchObject({ status: 'recorded' })
  })

  it('refuses changed bytes before anything is parsed', async () => {
    const exhibitId = await commit('report.json', 'maigret-0.6.7-ndjson.json')
    const { path } = getExhibit(exhibitId)!
    copyFileSync(join(FIXTURES, 'sherlock-0.16.2.csv'), join(storage.getStorageRoot(), path!))

    expect(await readReport(exhibitId)).toEqual({ status: 'refused', reason: 'changed' })
    expect(toolReport.read).not.toHaveBeenCalled()
  })
})

describe('ipcHandlers — batch operations (#394)', () => {
  let otherCaseId = ''
  let foreignId = ''

  beforeEach(() => {
    otherCaseId = caseRepo.createCase({ name: 'Other' }).id
    storage.ensureCaseDir(otherCaseId)
    foreignId = captureRepo.insertCapture({
      caseId: otherCaseId,
      url: 'https://other.example.com',
      title: 'Foreign',
      hash: 'foreign',
      timestamp: '2026-04-05T12:00:00.000Z'
    }).id
  })

  it('captures:deleteMany delegates to the lifecycle and returns the batch result', async () => {
    const second = seedCapture({ url: 'https://example.com/2' }).id
    const result = expectOk<BatchDeleteResult>(
      await invoke(IPC_CHANNELS.CAPTURES_DELETE_MANY, {
        caseId,
        captureIds: [captureId, 'ghost', second]
      })
    )
    // Seeded captures are legacy html rows: deleted without a manifest entry.
    expect(result.outcomes.map((o) => o.status)).toEqual([
      'deleted_unmanifested',
      'rejected',
      'deleted_unmanifested'
    ])
    expect(result.deletedIds).toEqual([captureId, second])
    expect(result.manifest.committedEntries).toBe(0)
    expect(expectOk<Capture[]>(await invoke(IPC_CHANNELS.CAPTURES_LIST, caseId))).toHaveLength(0)
  })

  it('captures:deleteMany fails the whole call with BATCH_CROSS_CASE, writing nothing', async () => {
    const res = (await invoke(IPC_CHANNELS.CAPTURES_DELETE_MANY, {
      caseId,
      captureIds: [captureId, foreignId]
    })) as { ok: boolean; code?: string; error?: string }
    expect(res.ok).toBe(false)
    expect(res.code).toBe('BATCH_CROSS_CASE')
    expect(res.error).toContain(foreignId)
    expect(captureRepo.getCapture(captureId)).toBeDefined()
    expect(captureRepo.getCapture(foreignId)).toBeDefined()
  })

  it('captures:setFavoriteMany applies to the same-case snapshot and reports affected', async () => {
    const second = seedCapture({ url: 'https://example.com/2' }).id
    const set = expectOk<BatchCountResult>(
      await invoke(IPC_CHANNELS.CAPTURES_SET_FAVORITE_MANY, {
        caseId,
        captureIds: [captureId, second, 'ghost'],
        favorite: true
      })
    )
    expect(set.affected).toBe(2)
    expect(expectOk<string[]>(await invoke(IPC_CHANNELS.CAPTURES_LIST_FAVORITES, caseId))).toEqual(
      expect.arrayContaining([captureId, second])
    )
    const unset = expectOk<BatchCountResult>(
      await invoke(IPC_CHANNELS.CAPTURES_SET_FAVORITE_MANY, {
        caseId,
        captureIds: [captureId],
        favorite: false
      })
    )
    expect(unset.affected).toBe(1)
    expect(expectOk<string[]>(await invoke(IPC_CHANNELS.CAPTURES_LIST_FAVORITES, caseId))).toEqual([
      second
    ])
  })

  it('captures:setFavoriteMany rejects cross-case ids before writing', async () => {
    const res = (await invoke(IPC_CHANNELS.CAPTURES_SET_FAVORITE_MANY, {
      caseId,
      captureIds: [captureId, foreignId],
      favorite: true
    })) as { ok: boolean; code?: string }
    expect(res.ok).toBe(false)
    expect(res.code).toBe('BATCH_CROSS_CASE')
    expect(expectOk<string[]>(await invoke(IPC_CHANNELS.CAPTURES_LIST_FAVORITES, caseId))).toEqual(
      []
    )
  })

  it('tags:addToCaptures tags the same-case snapshot in one call', async () => {
    const second = seedCapture({ url: 'https://example.com/2' }).id
    const tag = expectOk<{ id: string }>(await invoke(IPC_CHANNELS.TAGS_CREATE, { name: 'batch' }))
    const res = expectOk<BatchCountResult>(
      await invoke(IPC_CHANNELS.TAGS_ADD_TO_CAPTURES, {
        caseId,
        captureIds: [captureId, second, second, 'ghost'],
        tagId: tag.id
      })
    )
    expect(res.affected).toBe(2)
    for (const id of [captureId, second]) {
      const tags = expectOk<{ id: string }[]>(await invoke(IPC_CHANNELS.TAGS_GET_FOR_CAPTURE, id))
      expect(tags.map((t) => t.id)).toEqual([tag.id])
    }
    const cross = (await invoke(IPC_CHANNELS.TAGS_ADD_TO_CAPTURES, {
      caseId,
      captureIds: [foreignId],
      tagId: tag.id
    })) as { ok: boolean; code?: string }
    expect(cross.code).toBe('BATCH_CROSS_CASE')
  })

  it('tags:removeFromCaptures clears the tag from the same-case snapshot only', async () => {
    const second = seedCapture({ url: 'https://example.com/2' }).id
    const tag = expectOk<{ id: string }>(await invoke(IPC_CHANNELS.TAGS_CREATE, { name: 'batch' }))
    expectOk(
      await invoke(IPC_CHANNELS.TAGS_ADD_TO_CAPTURES, {
        caseId,
        captureIds: [captureId, second],
        tagId: tag.id
      })
    )
    expectOk(
      await invoke(IPC_CHANNELS.TAGS_ADD_TO_CAPTURE, { captureId: foreignId, tagId: tag.id })
    )

    const res = expectOk<BatchCountResult>(
      await invoke(IPC_CHANNELS.TAGS_REMOVE_FROM_CAPTURES, {
        caseId,
        captureIds: [captureId, second, 'ghost'],
        tagId: tag.id
      })
    )
    expect(res.affected).toBe(2)
    for (const id of [captureId, second]) {
      expect(
        expectOk<{ id: string }[]>(await invoke(IPC_CHANNELS.TAGS_GET_FOR_CAPTURE, id))
      ).toEqual([])
    }
    // The other case's capture kept the tag: the guard refuses the call rather
    // than silently narrowing it.
    const cross = (await invoke(IPC_CHANNELS.TAGS_REMOVE_FROM_CAPTURES, {
      caseId,
      captureIds: [foreignId],
      tagId: tag.id
    })) as { ok: boolean; code?: string }
    expect(cross.code).toBe('BATCH_CROSS_CASE')
    expect(
      expectOk<{ id: string }[]>(await invoke(IPC_CHANNELS.TAGS_GET_FOR_CAPTURE, foreignId)).map(
        (t) => t.id
      )
    ).toEqual([tag.id])
  })

  it('tags:countsForCaptures answers for the selection, not the case', async () => {
    const second = seedCapture({ url: 'https://example.com/2' }).id
    const third = seedCapture({ url: 'https://example.com/3' }).id
    const tag = expectOk<{ id: string }>(
      await invoke(IPC_CHANNELS.TAGS_CREATE, { name: 'partial' })
    )
    expectOk(await invoke(IPC_CHANNELS.TAGS_ADD_TO_CAPTURE, { captureId, tagId: tag.id }))

    expect(
      expectOk<Record<string, number>>(
        await invoke(IPC_CHANNELS.TAGS_COUNTS_FOR_CAPTURES, {
          caseId,
          captureIds: [captureId, second, third]
        })
      )
    ).toEqual({ [tag.id]: 1 })
    // A selection carrying nothing gets an empty object, not a zero row.
    expect(
      expectOk<Record<string, number>>(
        await invoke(IPC_CHANNELS.TAGS_COUNTS_FOR_CAPTURES, { caseId, captureIds: [second] })
      )
    ).toEqual({})
    const cross = (await invoke(IPC_CHANNELS.TAGS_COUNTS_FOR_CAPTURES, {
      caseId,
      captureIds: [foreignId]
    })) as { ok: boolean; code?: string }
    expect(cross.code).toBe('BATCH_CROSS_CASE')
  })

  it('recapture:enqueueCaptures fans the same-case snapshot out as self-superseding jobs', async () => {
    const second = seedCapture({ url: 'https://example.com/2' }).id
    expectOk(
      await invoke(IPC_CHANNELS.RECAPTURE_ENQUEUE_CAPTURES, {
        caseId,
        captureIds: [captureId, second, 'ghost']
      })
    )
    expect(recaptureService.enqueue).toHaveBeenCalledTimes(1)
    const jobs = recaptureService.enqueue.mock.calls[0][0] as Array<{
      url: string
      caseId: string
      supersedesCaptureId: string
    }>
    expect(jobs).toHaveLength(2)
    expect(jobs).toEqual(
      expect.arrayContaining([
        { url: 'https://example.com', caseId, supersedesCaptureId: captureId },
        { url: 'https://example.com/2', caseId, supersedesCaptureId: second }
      ])
    )
    const cross = (await invoke(IPC_CHANNELS.RECAPTURE_ENQUEUE_CAPTURES, {
      caseId,
      captureIds: [foreignId]
    })) as { ok: boolean; code?: string }
    expect(cross.code).toBe('BATCH_CROSS_CASE')
    expect(recaptureService.enqueue).toHaveBeenCalledTimes(1)
  })

  it('every batch channel rejects malformed or oversized payloads before any lookup', async () => {
    const bad = [
      undefined,
      null,
      {},
      { caseId },
      { caseId, captureIds: 'x' },
      { caseId, captureIds: [1] },
      // One over the bound: the snapshot query binds a parameter per id.
      { caseId, captureIds: Array.from({ length: MAX_BATCH_CAPTURE_IDS + 1 }, (_, i) => `id${i}`) }
    ]
    for (const channel of [
      IPC_CHANNELS.CAPTURES_DELETE_MANY,
      IPC_CHANNELS.CAPTURES_SET_FAVORITE_MANY,
      IPC_CHANNELS.TAGS_ADD_TO_CAPTURES,
      IPC_CHANNELS.TAGS_REMOVE_FROM_CAPTURES,
      IPC_CHANNELS.TAGS_COUNTS_FOR_CAPTURES,
      IPC_CHANNELS.RECAPTURE_ENQUEUE_CAPTURES
    ]) {
      for (const payload of bad) {
        const res = (await invoke(channel, payload)) as { ok: boolean; code?: string }
        expect(res.ok).toBe(false)
        expect(res.code).toBe('INVALID_BATCH_PAYLOAD')
      }
    }
    // The extra field each metadata channel needs is checked too.
    const fav = (await invoke(IPC_CHANNELS.CAPTURES_SET_FAVORITE_MANY, {
      caseId,
      captureIds: [captureId],
      favorite: 'yes'
    })) as { ok: boolean; code?: string }
    expect(fav.code).toBe('INVALID_BATCH_PAYLOAD')
    for (const channel of [
      IPC_CHANNELS.TAGS_ADD_TO_CAPTURES,
      IPC_CHANNELS.TAGS_REMOVE_FROM_CAPTURES
    ]) {
      const tag = (await invoke(channel, { caseId, captureIds: [captureId] })) as {
        ok: boolean
        code?: string
      }
      expect(tag.code).toBe('INVALID_BATCH_PAYLOAD')
    }
    expect(recaptureService.enqueue).not.toHaveBeenCalled()
  })
})

describe('ipcHandlers — tags', () => {
  it('creates, updates, lists, assigns and removes tags', async () => {
    const tag = expectOk<{ id: string }>(
      await invoke(IPC_CHANNELS.TAGS_CREATE, { name: 'urgent', color: '#f00' })
    )
    expectOk(await invoke(IPC_CHANNELS.TAGS_UPDATE, { id: tag.id, name: 'urgent2', color: '#0f0' }))

    const list = expectOk<{ id: string }[]>(await invoke(IPC_CHANNELS.TAGS_LIST))
    expect(list.some((t) => t.id === tag.id)).toBe(true)

    expectOk(await invoke(IPC_CHANNELS.TAGS_ADD_TO_CAPTURE, { captureId, tagId: tag.id }))
    const forCapture = expectOk<{ id: string }[]>(
      await invoke(IPC_CHANNELS.TAGS_GET_FOR_CAPTURE, captureId)
    )
    expect(forCapture.some((t) => t.id === tag.id)).toBe(true)

    expect(
      expectOk<number>(await invoke(IPC_CHANNELS.TAGS_COUNT_FOR_CASE, caseId))
    ).toBeGreaterThan(0)
    expect(expectOk(await invoke(IPC_CHANNELS.TAGS_USAGE_COUNTS_FOR_CASE, caseId))).toBeDefined()

    expectOk(await invoke(IPC_CHANNELS.TAGS_REMOVE_FROM_CAPTURE, { captureId, tagId: tag.id }))
    expectOk(await invoke(IPC_CHANNELS.TAGS_DELETE, tag.id))
  })

  it('refuses a taken name on tags:create with TAG_NAME_TAKEN (#811)', async () => {
    expectOk(await invoke(IPC_CHANNELS.TAGS_CREATE, { name: 'dup', color: '#fff' }))
    expect(await invoke(IPC_CHANNELS.TAGS_CREATE, { name: 'dup', color: '#000' })).toEqual({
      ok: false,
      error: 'A tag named ‘dup’ already exists',
      code: 'TAG_NAME_TAKEN'
    })
    const dups = expectOk<{ name: string; color?: string }[]>(
      await invoke(IPC_CHANNELS.TAGS_LIST)
    ).filter((t) => t.name === 'dup')
    expect(dups).toHaveLength(1)
    expect(dups[0].color).toBe('#fff')
  })

  it('still rejects a tags:create failure that is not a taken name', async () => {
    const boom = new Error('disk gone')
    const spy = vi.spyOn(tagRepo, 'createTag').mockImplementationOnce(() => {
      throw boom
    })
    await expect(invoke(IPC_CHANNELS.TAGS_CREATE, { name: 'fresh', color: '#fff' })).rejects.toBe(
      boom
    )
    spy.mockRestore()
  })

  // The batch picker's create path (#665). Driven at the boundary because the
  // point of the channel is that `tags:create` refuses here with TAG_NAME_TAKEN
  // (#811), and a picker whose input doubles as its filter will be handed an
  // existing name routinely.
  it('resolves a tag by name, creating one only when there is no match', async () => {
    const made = expectOk<{ id: string; name: string; color?: string }>(
      await invoke(IPC_CHANNELS.TAGS_FIND_OR_CREATE, { name: 'reused', color: '#10b981' })
    )
    expect(made.color).toBe('#10b981')

    const dupe = (await invoke(IPC_CHANNELS.TAGS_CREATE, { name: 'reused' })) as { ok: boolean }
    expect(dupe.ok).toBe(false)

    // Same name, different case, different colour: the existing tag comes
    // back unrepainted rather than a second row being minted.
    const again = expectOk<{ id: string; color?: string }>(
      await invoke(IPC_CHANNELS.TAGS_FIND_OR_CREATE, { name: '  REUSED  ', color: '#ef4444' })
    )
    expect(again.id).toBe(made.id)
    expect(again.color).toBe('#10b981')
    expect(
      expectOk<{ name: string }[]>(await invoke(IPC_CHANNELS.TAGS_LIST)).filter(
        (t) => t.name.toLowerCase() === 'reused'
      )
    ).toHaveLength(1)

    for (const bad of [undefined, null, {}, { name: '' }, { name: '   ' }, { name: 7 }]) {
      const res = (await invoke(IPC_CHANNELS.TAGS_FIND_OR_CREATE, bad)) as {
        ok: boolean
        code?: string
      }
      expect(res.code).toBe('INVALID_TAG_PAYLOAD')
    }

    expectOk(await invoke(IPC_CHANNELS.TAGS_DELETE, made.id))
  })

  // The capture list's tag filter reads through this channel (#918). Driven at
  // the boundary because the renderer writes the result straight into the app
  // store: an argument order swapped here would narrow the list to nothing.
  it('answers which captures carry any of the given tags', async () => {
    const tag = expectOk<{ id: string }>(await invoke(IPC_CHANNELS.TAGS_CREATE, { name: 'filter' }))
    expectOk(await invoke(IPC_CHANNELS.TAGS_ADD_TO_CAPTURE, { captureId, tagId: tag.id }))

    expect(
      expectOk<string[]>(await invoke(IPC_CHANNELS.TAGS_CAPTURES_WITH_ANY_TAG, caseId, [tag.id]))
    ).toEqual([captureId])
    expect(
      expectOk<string[]>(await invoke(IPC_CHANNELS.TAGS_CAPTURES_WITH_ANY_TAG, caseId, []))
    ).toEqual([])

    expectOk(await invoke(IPC_CHANNELS.TAGS_DELETE, tag.id))
  })

  // #391 note-level tags. Driven at the IPC boundary rather than through
  // noteTags directly because both translations live in ipcHandlers.ts: the
  // payload rejection and NoteNotFoundError -> IpcFailure. A renderer that
  // branches on either code is reading this handler, not the service.
  it('applies, reads and removes a note tag, and reports both failure paths', async () => {
    const note = expectOk<{ id: string }>(
      await invoke(IPC_CHANNELS.NOTES_CREATE, { caseId, body: 'wire transfer to Meridian' })
    )

    const applied = expectOk<{ tag: { id: string; name: string }; captureId?: string }>(
      await invoke(IPC_CHANNELS.TAGS_APPLY_TO_NOTE, { noteId: note.id, name: 'wire-transfer' })
    )
    expect(applied.tag.name).toBe('wire-transfer')
    // Unanchored note, so R15's capture half must not have run.
    expect(applied.captureId).toBeUndefined()

    const forNote = expectOk<{ id: string }[]>(
      await invoke(IPC_CHANNELS.TAGS_GET_FOR_NOTE, note.id)
    )
    expect(forNote.map((t) => t.id)).toEqual([applied.tag.id])

    expectOk(
      await invoke(IPC_CHANNELS.TAGS_REMOVE_FROM_NOTE, { noteId: note.id, tagId: applied.tag.id })
    )
    expect(expectOk(await invoke(IPC_CHANNELS.TAGS_GET_FOR_NOTE, note.id))).toEqual([])

    const blank = (await invoke(IPC_CHANNELS.TAGS_APPLY_TO_NOTE, {
      noteId: note.id,
      name: '   '
    })) as { ok: boolean; code?: string }
    expect(blank.ok).toBe(false)
    expect(blank.code).toBe('INVALID_NOTE_TAG_PAYLOAD')

    const missing = (await invoke(IPC_CHANNELS.TAGS_APPLY_TO_NOTE, {
      noteId: 'no-such-note',
      name: 'x'
    })) as { ok: boolean; code?: string }
    expect(missing.ok).toBe(false)
    expect(missing.code).toBe('NOTE_NOT_FOUND')
  })

  // The other half of R15, and the reason the result carries captureId at all:
  // the renderer's confirmation says which capture was tagged, so the handler
  // has to report it rather than let the caller assume.
  it('also tags the anchored capture and names it in the result', async () => {
    const note = expectOk<{ id: string }>(
      await invoke(IPC_CHANNELS.NOTES_CREATE, {
        caseId,
        body: 'on this page',
        anchor: JSON.stringify({ kind: 'capture', captureId })
      })
    )

    const applied = expectOk<{ tag: { id: string }; captureId?: string }>(
      await invoke(IPC_CHANNELS.TAGS_APPLY_TO_NOTE, { noteId: note.id, name: 'anchored' })
    )
    expect(applied.captureId).toBe(captureId)

    const forCapture = expectOk<{ id: string }[]>(
      await invoke(IPC_CHANNELS.TAGS_GET_FOR_CAPTURE, captureId)
    )
    expect(forCapture.some((t) => t.id === applied.tag.id)).toBe(true)
  })

  // #828 merge. Driven at the IPC boundary because the three refusals live in
  // the handler — shape, self-merge, missing tag — and a renderer branching on
  // their codes is reading this handler, not the repo.
  it('merges one tag into another and reports the survivor with its totals', async () => {
    const source = expectOk<{ id: string }>(
      await invoke(IPC_CHANNELS.TAGS_CREATE, { name: 'src-828' })
    )
    const target = expectOk<{ id: string }>(
      await invoke(IPC_CHANNELS.TAGS_CREATE, { name: 'dst-828', color: '#22c55e' })
    )
    expectOk(await invoke(IPC_CHANNELS.TAGS_ADD_TO_CAPTURE, { captureId, tagId: source.id }))

    const merged = expectOk<{ target: { id: string }; captureLinks: number; noteLinks: number }>(
      await invoke(IPC_CHANNELS.TAGS_MERGE, { sourceId: source.id, targetId: target.id })
    )
    expect(merged.target.id).toBe(target.id)
    expect(merged.captureLinks).toBe(1)
    expect(merged.noteLinks).toBe(0)

    const forCapture = expectOk<{ id: string }[]>(
      await invoke(IPC_CHANNELS.TAGS_GET_FOR_CAPTURE, captureId)
    )
    expect(forCapture.map((t) => t.id)).toEqual([target.id])
    const list = expectOk<{ id: string }[]>(await invoke(IPC_CHANNELS.TAGS_LIST))
    expect(list.some((t) => t.id === source.id)).toBe(false)
  })

  it('refuses a malformed, self-targeted or missing-tag merge with distinct codes', async () => {
    const tag = expectOk<{ id: string }>(
      await invoke(IPC_CHANNELS.TAGS_CREATE, { name: 'keep-828' })
    )

    const malformed = (await invoke(IPC_CHANNELS.TAGS_MERGE, { sourceId: tag.id })) as {
      ok: boolean
      code?: string
    }
    expect(malformed.ok).toBe(false)
    expect(malformed.code).toBe('INVALID_MERGE_PAYLOAD')

    const self = (await invoke(IPC_CHANNELS.TAGS_MERGE, {
      sourceId: tag.id,
      targetId: tag.id
    })) as { ok: boolean; code?: string }
    expect(self.ok).toBe(false)
    expect(self.code).toBe('TAG_MERGE_SELF')

    const missing = (await invoke(IPC_CHANNELS.TAGS_MERGE, {
      sourceId: tag.id,
      targetId: 'no-such-tag'
    })) as { ok: boolean; code?: string }
    expect(missing.ok).toBe(false)
    expect(missing.code).toBe('TAG_NOT_FOUND')

    // Every refusal left the tag standing.
    const list = expectOk<{ id: string }[]>(await invoke(IPC_CHANNELS.TAGS_LIST))
    expect(list.some((t) => t.id === tag.id)).toBe(true)
  })
})

describe('ipcHandlers — selectors', () => {
  it('creates, bulk-creates, updates, lists and deletes selectors', async () => {
    const sel = expectOk<{ id: string }>(
      await invoke(IPC_CHANNELS.SELECTORS_CREATE, {
        caseId,
        pattern: 'hello',
        isRegex: false,
        label: 'greeting'
      })
    )
    expectOk(
      await invoke(IPC_CHANNELS.SELECTORS_BULK_CREATE, {
        caseId,
        selectors: [{ pattern: 'world', isRegex: false }]
      })
    )
    expectOk(
      await invoke(IPC_CHANNELS.SELECTORS_UPDATE, { id: sel.id, pattern: 'hello2', isRegex: false })
    )

    const list = expectOk<{ id: string }[]>(await invoke(IPC_CHANNELS.SELECTORS_LIST, caseId))
    expect(list.length).toBeGreaterThanOrEqual(2)
    expect(expectOk(await invoke(IPC_CHANNELS.SELECTORS_GET, sel.id))).toBeDefined()
    expect(expectOk(await invoke(IPC_CHANNELS.SELECTORS_LIST_ACTIVE))).toBeDefined()
    expect(expectOk(await invoke(IPC_CHANNELS.SELECTORS_MATCH_COUNTS, caseId))).toBeDefined()
    expect(expectOk(await invoke(IPC_CHANNELS.SELECTORS_COVERAGE, caseId))).toBeDefined()
    expect(
      expectOk(await invoke(IPC_CHANNELS.SELECTORS_MATCHING_CAPTURES, caseId, [sel.id]))
    ).toBeDefined()

    expectOk(await invoke(IPC_CHANNELS.SELECTORS_DELETE, sel.id))
  })

  // An empty pattern matches every capture and stalls the extension's page scan.
  it('refuses to create a selector with an empty or blank pattern, and writes no row', async () => {
    for (const pattern of ['', '   ', undefined]) {
      const res = await invoke<{ ok: boolean; code?: string }>(IPC_CHANNELS.SELECTORS_CREATE, {
        caseId,
        pattern,
        isRegex: false,
        origin: 'note'
      })
      expect(res.ok).toBe(false)
      expect(res.code).toBe('SELECTOR_PATTERN_EMPTY')
    }
    expect(expectOk<unknown[]>(await invoke(IPC_CHANNELS.SELECTORS_LIST, caseId))).toHaveLength(0)
  })

  // #1754: a regex that does not compile is saved but matches nothing, so the
  // count would read as "the term is absent". Every write path refuses one.
  it('refuses an invalid regex on create, bulk create and update, and writes nothing', async () => {
    const created = await invoke<{ ok: boolean; code?: string; error?: string }>(
      IPC_CHANNELS.SELECTORS_CREATE,
      { caseId, pattern: '(unclosed', isRegex: true, origin: 'manual' }
    )
    expect(created.ok).toBe(false)
    expect(created.code).toBe('SELECTOR_PATTERN_INVALID')

    const bulk = await invoke<{ ok: boolean; code?: string }>(IPC_CHANNELS.SELECTORS_BULK_CREATE, {
      caseId,
      selectors: [
        { pattern: 'fine', isRegex: false },
        { pattern: '[a-', isRegex: true }
      ]
    })
    expect(bulk.ok).toBe(false)
    expect(bulk.code).toBe('SELECTOR_PATTERN_INVALID')
    expect(expectOk<unknown[]>(await invoke(IPC_CHANNELS.SELECTORS_LIST, caseId))).toHaveLength(0)

    // The same characters are fine as exact text, and stay fine until regex is
    // switched on; then the update is refused and the row is unchanged.
    const exact = expectOk<{ id: string }>(
      await invoke(IPC_CHANNELS.SELECTORS_CREATE, { caseId, pattern: 'a(b', isRegex: false })
    )
    const toggled = await invoke<{ ok: boolean; code?: string }>(IPC_CHANNELS.SELECTORS_UPDATE, {
      id: exact.id,
      isRegex: true
    })
    expect(toggled.ok).toBe(false)
    expect(toggled.code).toBe('SELECTOR_PATTERN_INVALID')

    const regex = expectOk<{ id: string }>(
      await invoke(IPC_CHANNELS.SELECTORS_CREATE, { caseId, pattern: 'ab+', isRegex: true })
    )
    const renamed = await invoke<{ ok: boolean; code?: string }>(IPC_CHANNELS.SELECTORS_UPDATE, {
      id: regex.id,
      pattern: 'ab(+'
    })
    expect(renamed.ok).toBe(false)
    expect(renamed.code).toBe('SELECTOR_PATTERN_INVALID')

    const stored = expectOk<Array<{ id: string; pattern: string; isRegex: boolean }>>(
      await invoke(IPC_CHANNELS.SELECTORS_LIST, caseId)
    )
    expect(stored.find((s) => s.id === exact.id)).toMatchObject({ pattern: 'a(b', isRegex: false })
    expect(stored.find((s) => s.id === regex.id)).toMatchObject({ pattern: 'ab+', isRegex: true })

    // A valid change still goes through.
    expectOk(await invoke(IPC_CHANNELS.SELECTORS_UPDATE, { id: regex.id, pattern: 'ab{2}' }))
  })

  // The channel answers once the pass is scheduled (#829), with the id its
  // completion event will carry (#1099), or null when the selector does not exist.
  it('schedules a rescan for a known selector and refuses an unknown id', async () => {
    const sel = expectOk<{ id: string }>(
      await invoke(IPC_CHANNELS.SELECTORS_CREATE, { caseId, pattern: 'rescan-me', isRegex: false })
    )

    const passId = expectOk<string | null>(await invoke(IPC_CHANNELS.SELECTORS_RESCAN, sel.id))
    expect(passId).toEqual(expect.any(String))
    expect(
      expectOk<string | null>(await invoke(IPC_CHANNELS.SELECTORS_RESCAN, 'no-such-selector'))
    ).toBeNull()
  })

  it('exports selector matches to csv, honouring the save dialog', async () => {
    const cancelled = expectOk<{ exported: boolean }>(
      await invoke(IPC_CHANNELS.SELECTORS_EXPORT_MATCHES, caseId)
    )
    expect(cancelled.exported).toBe(false)

    const target = join(userDataPath, 'matches.csv')
    showSaveDialog.mockResolvedValueOnce({ canceled: false, filePath: target })
    const exported = expectOk<{ exported: boolean; path?: string }>(
      await invoke(IPC_CHANNELS.SELECTORS_EXPORT_MATCHES, caseId)
    )
    expect(exported.exported).toBe(true)
    expect(exported.path).toBe(target)

    const missing = expectOk<{ exported: boolean }>(
      await invoke(IPC_CHANNELS.SELECTORS_EXPORT_MATCHES, 'no-such-case')
    )
    expect(missing.exported).toBe(false)
  })
})

describe('ipcHandlers — notes', () => {
  it('creates, updates, lists, counts, searches and deletes notes', async () => {
    const note = expectOk<{ id: string; body: string }>(
      await invoke(IPC_CHANNELS.NOTES_CREATE, { caseId, body: 'a finding about foxes' })
    )
    expect(note.body).toBe('a finding about foxes')
    expectOk(await invoke(IPC_CHANNELS.NOTES_UPDATE, { id: note.id, body: 'updated finding' }))

    expect(expectOk<{ id: string }[]>(await invoke(IPC_CHANNELS.NOTES_LIST, caseId))).toHaveLength(
      1
    )
    expect(expectOk<{ body: string }>(await invoke(IPC_CHANNELS.NOTES_GET, note.id)).body).toBe(
      'updated finding'
    )
    expect(expectOk<number>(await invoke(IPC_CHANNELS.NOTES_COUNT, caseId))).toBe(1)
    expect(
      expectOk<{ id: string }[]>(await invoke(IPC_CHANNELS.NOTES_SEARCH, caseId, 'finding')).map(
        (n) => n.id
      )
    ).toEqual([note.id])
    // #1590: a domain is searched as a phrase rather than rejected as syntax.
    const domain = expectOk<{ id: string }>(
      await invoke(IPC_CHANNELS.NOTES_CREATE, { caseId, body: 'registrant of example.com' })
    )
    expect(
      expectOk<{ id: string }[]>(
        await invoke(IPC_CHANNELS.NOTES_SEARCH, caseId, 'example.com')
      ).map((n) => n.id)
    ).toEqual([domain.id])
    expectOk(await invoke(IPC_CHANNELS.NOTES_DELETE, domain.id))
    // A query FTS5 cannot parse is reported as a failure, not as zero matches.
    const bad = (await invoke(IPC_CHANNELS.NOTES_SEARCH, caseId, 'finding AND')) as {
      ok: boolean
      code?: string
    }
    expect(bad.ok).toBe(false)
    expect(bad.code).toBe('SEARCH_FAILED')

    expectOk(await invoke(IPC_CHANNELS.NOTES_DELETE, note.id))
    expect(expectOk<number>(await invoke(IPC_CHANNELS.NOTES_COUNT, caseId))).toBe(0)
  })

  // #234: a cross-case anchor is rejected as a structured IpcFailure (not a
  // rejected promise), so the renderer can branch on it. Exercised at the IPC
  // boundary specifically because that translation (AnchorCaseMismatchError ->
  // IpcFailure) lives in ipcHandlers.ts, not in noteRepo itself.
  it('reports a cross-case anchor as a structured failure, on both create and update', async () => {
    const otherCase = createCase({ name: 'Elsewhere', description: '' })
    const otherCapture = insertCapture({
      caseId: otherCase.id,
      url: 'https://example.com',
      title: 'Elsewhere',
      hash: 'abc123',
      timestamp: new Date().toISOString()
    })
    const anchor = JSON.stringify({ kind: 'capture', captureId: otherCapture.id })

    const createRes = await invoke<{ ok: boolean; error?: string; code?: string }>(
      IPC_CHANNELS.NOTES_CREATE,
      { caseId, anchor }
    )
    expect(createRes.ok).toBe(false)
    expect(createRes.code).toBe('ANCHOR_CASE_MISMATCH')
    // assertAnchorInCase runs before the INSERT in createNote, so a rejected
    // create must not have written a row -- the code alone doesn't prove that.
    expect(expectOk<unknown[]>(await invoke(IPC_CHANNELS.NOTES_LIST, caseId))).toHaveLength(0)

    const note = expectOk<{ id: string }>(await invoke(IPC_CHANNELS.NOTES_CREATE, { caseId }))
    const updateRes = await invoke<{ ok: boolean; error?: string; code?: string }>(
      IPC_CHANNELS.NOTES_UPDATE,
      { id: note.id, anchor }
    )
    expect(updateRes.ok).toBe(false)
    expect(updateRes.code).toBe('ANCHOR_CASE_MISMATCH')
    // Same for update: the rejected anchor must not have been written either.
    const reread = expectOk<{ anchor?: unknown }>(await invoke(IPC_CHANNELS.NOTES_GET, note.id))
    expect(reread.anchor).toBeUndefined()
  })

  // #389: the reference reads are the whole renderer-facing surface of the
  // index (the write side has no channel of its own — it rides the note
  // write), so the wiring is what this covers.
  it('serves references, backlinks and whole-case backlink counts', async () => {
    const capture = insertCapture({
      caseId,
      url: 'https://mentioned.example',
      title: 'Mentioned capture',
      hash: 'abc123',
      timestamp: new Date().toISOString()
    })
    const bodyDoc = JSON.stringify({
      type: 'doc',
      content: [
        {
          type: 'paragraph',
          content: [
            {
              type: 'mention',
              attrs: { targetType: 'capture', targetId: capture.id, label: 'stale' }
            }
          ]
        }
      ]
    })
    const note = expectOk<{ id: string }>(
      await invoke(IPC_CHANNELS.NOTES_CREATE, { caseId, title: 'Mentions', bodyDoc })
    )

    expect(
      expectOk<Array<Record<string, unknown>>>(await invoke(IPC_CHANNELS.NOTES_REFERENCES, note.id))
    ).toMatchObject([
      { targetType: 'capture', targetId: capture.id, label: 'Mentioned capture', resolved: true }
    ])

    expect(
      expectOk<Array<Record<string, unknown>>>(
        await invoke(IPC_CHANNELS.NOTES_BACKLINKS, {
          caseId,
          targetType: 'capture',
          targetId: capture.id
        })
      )
    ).toMatchObject([{ noteId: note.id, noteTitle: 'Mentions', mentionCount: 1 }])

    expect(
      expectOk<Array<Record<string, unknown>>>(
        await invoke(IPC_CHANNELS.NOTES_BACKLINK_COUNTS, caseId)
      )
    ).toMatchObject([
      { targetType: 'capture', targetId: capture.id, noteCount: 1, mentionCount: 1 }
    ])
  })

  // Backlinks is the one reference channel taking a payload object, and the
  // contract's types are compile-time only. An off-enum targetType reaching
  // the query would come back as an empty list — an answer, not a refusal.
  it('refuses a malformed backlinks payload instead of answering it', async () => {
    for (const payload of [
      undefined,
      { caseId, targetType: 'bogus', targetId: 'x' },
      { caseId, targetType: 'capture' },
      { targetType: 'capture', targetId: 'x' },
      { caseId, targetType: 'capture', targetId: 42 }
    ]) {
      const res = await invoke<{ ok: boolean; code?: string }>(
        IPC_CHANNELS.NOTES_BACKLINKS,
        payload
      )
      expect(res.ok).toBe(false)
      expect(res.code).toBe('INVALID_BACKLINKS_PAYLOAD')
    }
  })

  // Mirrors the anchor translation above: a cross-case Mention is a distinct
  // structured failure, not a generic rejected promise.
  it('reports a cross-case Mention as a structured failure on create', async () => {
    const otherCase = createCase({ name: 'Elsewhere', description: '' })
    const otherCapture = insertCapture({
      caseId: otherCase.id,
      url: 'https://example.com',
      title: 'Elsewhere',
      hash: 'abc123',
      timestamp: new Date().toISOString()
    })
    const bodyDoc = JSON.stringify({
      type: 'doc',
      content: [
        {
          type: 'paragraph',
          content: [
            {
              type: 'mention',
              attrs: { targetType: 'capture', targetId: otherCapture.id, label: '' }
            }
          ]
        }
      ]
    })

    const res = await invoke<{ ok: boolean; code?: string }>(IPC_CHANNELS.NOTES_CREATE, {
      caseId,
      bodyDoc
    })

    expect(res.ok).toBe(false)
    expect(res.code).toBe('MENTION_CASE_MISMATCH')
    expect(expectOk<unknown[]>(await invoke(IPC_CHANNELS.NOTES_LIST, caseId))).toHaveLength(0)
  })
})

describe('ipcHandlers — search', () => {
  it('searches captures and reports a query FTS5 cannot parse as a failure', async () => {
    expect(expectOk(await invoke(IPC_CHANNELS.SEARCH, 'case-1', 'hello'))).toBeDefined()
    for (const query of ['hello AND', 'OR hello', 'hello -world']) {
      const res = (await invoke(IPC_CHANNELS.SEARCH, caseId, query)) as {
        ok: boolean
        code?: string
      }
      expect(res.ok).toBe(false)
      expect(res.code).toBe('SEARCH_FAILED')
    }
  })

  // #1590: these were syntax errors before the query was prepared for MATCH.
  it('finds a Capture by a domain, an email address and a web address', async () => {
    const { id } = seedCapture({
      textContent: 'mail alice@example.org at example.com or https://example.com/path'
    })
    for (const query of ['example.com', 'alice@example.org', 'https://example.com/path']) {
      // toContain: the default seed's URL, https://example.com, also matches example.com.
      const found = expectOk<{ id: string }[]>(await invoke(IPC_CHANNELS.SEARCH, caseId, query))
      expect(found.map((c) => c.id)).toContain(id)
    }
  })
  it('names each Capture it finds by its Exhibit citation', async () => {
    const { id } = seedCapture({ textContent: 'kestrel moved overnight' })
    const [found] = expectOk<Capture[]>(await invoke(IPC_CHANNELS.SEARCH, caseId, 'kestrel'))

    expect(found.id).toBe(id)
    expect(found.exhibitNumber).toEqual(expect.any(Number))
    expect(found.exhibitCitation).toBe(String(found.exhibitNumber))
  })
})

describe('ipcHandlers — settings', () => {
  it('gets, updates, resets and reports identity', async () => {
    const s = expectOk<{ operatorName?: string }>(await invoke(IPC_CHANNELS.SETTINGS_GET))
    expect(s).toBeDefined()

    const updated = expectOk<{ operatorName?: string }>(
      await invoke(IPC_CHANNELS.SETTINGS_UPDATE, { operatorName: 'Agent Smith' })
    )
    expect(updated.operatorName).toBe('Agent Smith')

    const identity = expectOk<{ installationId: string; operatorName: string }>(
      await invoke(IPC_CHANNELS.SETTINGS_GET_IDENTITY)
    )
    expect(identity.installationId).toBeTruthy()
    expect(identity.operatorName).toBe('Agent Smith')

    // A reset checks the default folder against the one in use (#2338). The default is set once
    // for the process, so here it is an earlier test's folder; make it the one in use, as it is
    // in an app that never changed it.
    storage.initStorage(settings.getDefaultSettings().storagePath)
    const reset = expectOk<{ operatorName?: string }>(await invoke(IPC_CHANNELS.SETTINGS_RESET))
    expect(reset).toBeDefined()
  })

  it('refuses a storage folder without the Case folders, and saves nothing (#2338)', async () => {
    const empty = join(userDataPath, 'empty')
    mkdirSync(empty)
    const before = expectOk<{ storagePath: string }>(await invoke(IPC_CHANNELS.SETTINGS_GET))
    const refused = await invoke(IPC_CHANNELS.SETTINGS_UPDATE, {
      storagePath: empty,
      operatorName: 'Someone else'
    })
    expect(refused).toMatchObject({
      ok: false,
      code: 'STORAGE_FOLDER_INCOMPLETE',
      error: expect.stringContaining(`(${caseId}): not in the new folder`)
    })
    expect(expectOk(await invoke(IPC_CHANNELS.SETTINGS_GET))).toEqual(before)
  })

  it('reports a refused settings edit as a structured failure (#1522)', async () => {
    expectOk(await invoke(IPC_CHANNELS.SETTINGS_UPDATE, { tsaUrl: 'https://custom.example/tsr' }))
    const refused = await invoke(IPC_CHANNELS.SETTINGS_UPDATE, { tsaUrl: 'not a url' })
    expect(refused).toMatchObject({ ok: false, code: 'INVALID_SETTINGS' })
    const stored = expectOk<{ tsaUrl: string }>(await invoke(IPC_CHANNELS.SETTINGS_GET))
    expect(stored.tsaUrl).toBe('https://custom.example/tsr')
  })

  // #724, the global list's counterpart of the per-case refusal (#750): a pattern
  // written past the Settings panel is refused at the seam, and nothing is stored.
  it.each([
    ['does not compile', '/[/'],
    ['has a space at one end', ' example.com']
  ])('refuses a global ignored URL pattern that %s', async (_name, pattern) => {
    expectOk(await invoke(IPC_CHANNELS.SETTINGS_UPDATE, { ignoredUrlPatterns: ['a.com'] }))
    const refused = await invoke(IPC_CHANNELS.SETTINGS_UPDATE, {
      ignoredUrlPatterns: ['a.com', pattern]
    })
    expect(refused).toMatchObject({ ok: false, code: 'INVALID_SETTINGS' })
    const stored = expectOk<{ ignoredUrlPatterns: string[] }>(
      await invoke(IPC_CHANNELS.SETTINGS_GET)
    )
    expect(stored.ignoredUrlPatterns).toEqual(['a.com'])
  })

  it('still rejects a settings failure that is not a validation refusal', async () => {
    const boom = new Error('disk gone')
    const spy = vi.spyOn(settings, 'updateSettings').mockImplementationOnce(() => {
      throw boom
    })
    await expect(invoke(IPC_CHANNELS.SETTINGS_UPDATE, { theme: 'light' })).rejects.toBe(boom)
    spy.mockRestore()
  })

  // X47 (#1332): the work a blank name held runs when a save first sets one, and the save
  // answers only once it has.
  it('runs the held signing work when a save takes the operator name from blank to set', async () => {
    const order: string[] = []
    let release = (): void => {}
    const held = new Promise<void>((resolve) => {
      release = resolve
    })
    const onOperatorNameSet = vi.fn(async () => {
      await held
      order.push('held work')
    })
    const selectorLifecycle = createSelectorLifecycle({ emitRematched: vi.fn() })
    registerIpcHandlers({
      mhtmlParts,
      selectorLifecycle,
      captureLifecycle: createCaptureLifecycle({ selectorLifecycle }),
      recaptureService,
      updaterService,
      sessionService,
      sharingService,
      onOperatorNameSet
    })
    settings.updateSettings({ operatorName: '' })

    expectOk(await invoke(IPC_CHANNELS.SETTINGS_UPDATE, { operatorName: '   ' }))
    expectOk(await invoke(IPC_CHANNELS.SETTINGS_UPDATE, { theme: 'light' }))
    expect(onOperatorNameSet).not.toHaveBeenCalled()

    const saved = invoke(IPC_CHANNELS.SETTINGS_UPDATE, { operatorName: 'Agent Smith' }).then(() =>
      order.push('answered')
    )
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(onOperatorNameSet).toHaveBeenCalledTimes(1)
    expect(order).toEqual([])
    release()
    await saved
    expect(order).toEqual(['held work', 'answered'])

    expectOk(await invoke(IPC_CHANNELS.SETTINGS_UPDATE, { operatorName: 'Agent Jones' }))
    expect(onOperatorNameSet).toHaveBeenCalledTimes(1)
  })

  // #2264: the renderer writes each answer over its whole settings cache, so the first name
  // save, answering after the held work, must not carry values from before a later save.
  it('answers the first operator name save with settings saved during the held work', async () => {
    let release = (): void => {}
    const held = new Promise<void>((resolve) => {
      release = resolve
    })
    const selectorLifecycle = createSelectorLifecycle({ emitRematched: vi.fn() })
    registerIpcHandlers({
      mhtmlParts,
      selectorLifecycle,
      captureLifecycle: createCaptureLifecycle({ selectorLifecycle }),
      recaptureService,
      updaterService,
      sessionService,
      sharingService,
      onOperatorNameSet: () => held
    })
    settings.updateSettings({ operatorName: '', tsaEnabled: false })

    const first = invoke<{ ok: boolean; data?: BirdbrainSettings }>(IPC_CHANNELS.SETTINGS_UPDATE, {
      operatorName: 'Agent Smith'
    })
    const second = expectOk<BirdbrainSettings>(
      await invoke(IPC_CHANNELS.SETTINGS_UPDATE, { tsaEnabled: true })
    )
    expect(second.tsaEnabled).toBe(true)
    release()
    const answer = expectOk(await first)

    expect(settings.getSettings().tsaEnabled).toBe(true)
    expect(answer.tsaEnabled).toBe(true)
    expect(answer.operatorName).toBe('Agent Smith')
  })

  // The same save through the hook the app wires, with the real backfill behind it: the seeded
  // Capture has no entry, so its Case owes a `renumber` entry the blank name held back.
  describe('with the held signing work the app runs', () => {
    const renumberNames = (): unknown[] =>
      readFileSync(join(storage.getStorageRoot(), caseId, MANIFEST_FILENAME), 'utf-8')
        .split('\n')
        .filter(Boolean)
        .map((line) => JSON.parse(line) as { type: string; operatorName: string })
        .filter((entry) => entry.type === 'renumber')
        .map((entry) => entry.operatorName)

    function registerWithHeldWork(processPendingTimestamps: () => Promise<unknown>): void {
      const selectorLifecycle = createSelectorLifecycle({ emitRematched: vi.fn() })
      registerIpcHandlers({
        mhtmlParts,
        selectorLifecycle,
        captureLifecycle: createCaptureLifecycle({ selectorLifecycle }),
        recaptureService,
        updaterService,
        sessionService,
        sharingService,
        onOperatorNameSet: () =>
          runHeldSigningWork({ toolVersion: '1.2.3', processPendingTimestamps })
      })
    }

    it('numbers the held Case under the saved name before the save answers', async () => {
      const processPendingTimestamps = vi.fn(async () => undefined)
      registerWithHeldWork(processPendingTimestamps)
      settings.updateSettings({ operatorName: '' })
      const [skipped] = await runExhibitBackfill({ toolVersion: '1.2.3' })
      expect(skipped.skipped).toBe('operator_name_required')
      expect(renumberNames()).toEqual([])

      expectOk(await invoke(IPC_CHANNELS.SETTINGS_UPDATE, { operatorName: 'Agent Smith' }))

      expect(renumberNames()).toEqual(['Agent Smith'])
      expect(processPendingTimestamps).toHaveBeenCalledTimes(1)
    })

    it('answers without waiting for timestamps and logs a later retry rejection', async () => {
      let reject!: (error: Error) => void
      const pending = new Promise<never>((_resolve, fail) => {
        reject = fail
      })
      registerWithHeldWork(() => pending)
      settings.updateSettings({ operatorName: '' })
      const logged = vi.spyOn(logger, 'error').mockImplementation(() => 'log-id')
      const saved = expectOk<{ operatorName: string }>(
        await invoke(IPC_CHANNELS.SETTINGS_UPDATE, { operatorName: 'Agent Smith' })
      )
      expect(saved.operatorName).toBe('Agent Smith')
      expect(renumberNames()).toEqual(['Agent Smith'])
      const error = new Error('timestamp queue enumeration failed')
      reject(error)
      await vi.waitFor(() =>
        expect(logged).toHaveBeenCalledWith(
          'timestampWorker',
          'timestampWorker.queue_failed',
          undefined,
          error
        )
      )
      expect(logged.mock.calls.map((call) => call[1])).not.toContain('timestampWorker.stamp_failed')
      logged.mockRestore()
    })

    it('saves the name and logs, rather than failing the save, when the backfill throws', async () => {
      const processPendingTimestamps = vi.fn(async () => undefined)
      registerWithHeldWork(processPendingTimestamps)
      settings.updateSettings({ operatorName: '' })
      const logged = vi.spyOn(logger, 'error').mockImplementation(() => 'log-id')
      // The case list is read outside the backfill's per-Case catch; afterEach closes again.
      closeDatabase()

      const saved = expectOk<{ operatorName: string }>(
        await invoke(IPC_CHANNELS.SETTINGS_UPDATE, { operatorName: 'Agent Smith' })
      )

      expect(saved.operatorName).toBe('Agent Smith')
      expect(settings.getSettings().operatorName).toBe('Agent Smith')
      expect(logged).toHaveBeenCalledWith(
        'exhibits',
        'exhibits.backfill_failed',
        undefined,
        expect.anything()
      )
      expect(processPendingTimestamps).toHaveBeenCalledTimes(1)
      logged.mockRestore()
    })
  })

  it('returns null when the storage-path picker is cancelled and a path otherwise', async () => {
    expect(expectOk(await invoke(IPC_CHANNELS.SETTINGS_CHOOSE_STORAGE_PATH))).toBeNull()
    showOpenDialog.mockResolvedValueOnce({ canceled: false, filePaths: ['/data/x'] })
    expect(expectOk(await invoke(IPC_CHANNELS.SETTINGS_CHOOSE_STORAGE_PATH))).toBe('/data/x')
  })
})

describe('ipcHandlers — deep links', () => {
  it('answers the renderer from the source it was registered with, and null without one', async () => {
    expect(expectOk(await invoke(IPC_CHANNELS.APP_TAKE_DEEP_LINK))).toBeNull()

    const selectorLifecycle = createSelectorLifecycle({ emitRematched: vi.fn() })
    registerIpcHandlers({
      mhtmlParts,
      selectorLifecycle,
      captureLifecycle: createCaptureLifecycle({ selectorLifecycle }),
      recaptureService,
      updaterService,
      sessionService,
      sharingService,
      takeDeepLink: () => ({ caseId: 'case-4', captureId: 'cap-9' })
    })
    expect(expectOk(await invoke(IPC_CHANNELS.APP_TAKE_DEEP_LINK))).toEqual({
      caseId: 'case-4',
      captureId: 'cap-9'
    })
  })
})

describe('ipcHandlers — unsaved notes', () => {
  it('passes on what the page says to the source it was registered with, and drops it without one', async () => {
    expectOk(await invoke(IPC_CHANNELS.APP_NOTE_UNSAVED, true))
    expectOk(await invoke(IPC_CHANNELS.APP_NOTES_SAVED, 1, true))

    const noteSaves = { reportUnsaved: vi.fn(), answerSave: vi.fn() }
    const selectorLifecycle = createSelectorLifecycle({ emitRematched: vi.fn() })
    registerIpcHandlers({
      mhtmlParts,
      selectorLifecycle,
      captureLifecycle: createCaptureLifecycle({ selectorLifecycle }),
      recaptureService,
      updaterService,
      sessionService,
      sharingService,
      noteSaves
    })
    expectOk(await invoke(IPC_CHANNELS.APP_NOTE_UNSAVED, true))
    expect(noteSaves.reportUnsaved.mock.calls).toEqual([[true]])
    expectOk(await invoke(IPC_CHANNELS.APP_NOTES_SAVED, 7, false))
    expect(noteSaves.answerSave.mock.calls).toEqual([[7, false]])
  })
})

describe('ipcHandlers — updates', () => {
  it('reports status and runs a check via the updater service', async () => {
    const status = expectOk(await invoke(IPC_CHANNELS.UPDATES_GET_STATUS))
    expect(status).toEqual({
      state: 'idle',
      currentVersion: '1.2.3',
      supportsAutoInstall: false,
      installOnQuit: false
    })
    expect(updaterService.getStatus).toHaveBeenCalled()

    const checked = expectOk(await invoke(IPC_CHANNELS.UPDATES_CHECK))
    expect(checked).toEqual({
      state: 'up-to-date',
      currentVersion: '1.2.3',
      supportsAutoInstall: false,
      installOnQuit: false
    })
    expect(updaterService.check).toHaveBeenCalled()
  })

  it('delegates download and install to the updater service', async () => {
    await invoke(IPC_CHANNELS.UPDATES_DOWNLOAD)
    expect(updaterService.download).toHaveBeenCalled()

    await invoke(IPC_CHANNELS.UPDATES_INSTALL)
    expect(updaterService.install).toHaveBeenCalled()
  })

  it('reconfigures the updater when settings change', async () => {
    await invoke(IPC_CHANNELS.SETTINGS_UPDATE, { releaseChannel: 'beta' })
    expect(updaterService.applySettingsChange).toHaveBeenCalledWith({ releaseChannel: 'beta' })
  })
})

describe('ipcHandlers — export', () => {
  it('returns preflight info and runs report generation through the save dialog', async () => {
    getExportPreflight.mockReturnValue({ captureCount: 1 })
    const pre = expectOk<{ captureCount: number }>(
      await invoke(IPC_CHANNELS.EXPORT_PREFLIGHT, caseId)
    )
    expect(pre.captureCount).toBe(1)

    // Cancelled dialog → no report generated, and the result reports canceled.
    const canceled = expectOk<{ canceled: boolean; filePath?: string }>(
      await invoke(IPC_CHANNELS.EXPORT_GENERATE, caseId, { format: 'zip' })
    )
    expect(canceled).toEqual({ canceled: true })
    expect(generateReport).not.toHaveBeenCalled()

    const target = join(userDataPath, 'evidence.zip')
    showSaveDialog.mockResolvedValueOnce({ canceled: false, filePath: target })
    generateReport.mockResolvedValue(undefined)
    const done = expectOk<{ canceled: boolean; filePath?: string }>(
      await invoke(IPC_CHANNELS.EXPORT_GENERATE, caseId, { format: 'zip' })
    )
    expect(generateReport).toHaveBeenCalledTimes(1)
    expect(done).toEqual({ canceled: false, filePath: target })
  })

  it('names the class in the save dialog for both export classes (#399)', async () => {
    generateReport.mockResolvedValue(undefined)

    await invoke(IPC_CHANNELS.EXPORT_GENERATE, caseId, { format: 'zip', exportClass: 'evidence' })
    expect(showSaveDialog).toHaveBeenLastCalledWith({
      defaultPath: 'evidence.zip',
      filters: [{ name: 'Evidence Package', extensions: ['zip'] }]
    })

    await invoke(IPC_CHANNELS.EXPORT_GENERATE, caseId, {
      format: 'zip',
      exportClass: 'working-copy'
    })
    expect(showSaveDialog).toHaveBeenLastCalledWith({
      defaultPath: 'working-copy.zip',
      filters: [{ name: 'Working Copy (non-evidentiary)', extensions: ['zip'] }]
    })
  })

  it('forwards onProgress to the renderer via event.sender.send', async () => {
    const target = join(userDataPath, 'evidence.zip')
    showSaveDialog.mockResolvedValueOnce({ canceled: false, filePath: target })
    generateReport.mockImplementationOnce(
      async (
        _caseId,
        _options,
        _lifecycle,
        onProgress: (step: string, percent: number) => void
      ) => {
        onProgress('Verifying capture 1 of 2...', 30)
      }
    )

    const send = vi.fn()
    const fn = registered.get(IPC_CHANNELS.EXPORT_GENERATE)!
    await fn({ sender: { send } } as unknown as IpcMainInvokeEvent, caseId, { format: 'zip' })

    expect(send).toHaveBeenCalledWith(IPC_CHANNELS.EXPORT_PROGRESS, {
      caseId,
      step: 'Verifying capture 1 of 2...',
      percent: 30
    })
  })

  it('reveals and opens exported files via the shell', async () => {
    const evidencePath = join(userDataPath, 'evidence.zip')
    // Reveal/open is only permitted for a path this process authored, so run a
    // real export first to register it (#C12).
    showSaveDialog.mockResolvedValueOnce({ canceled: false, filePath: evidencePath })
    const done = expectOk(await invoke(IPC_CHANNELS.EXPORT_GENERATE, caseId, { format: 'zip' }))
    expect(done).toEqual({ canceled: false, filePath: evidencePath })

    writeFileSync(evidencePath, '')
    openPath.mockResolvedValueOnce('')
    expectOk(await invoke(IPC_CHANNELS.SHELL_SHOW_ITEM_IN_FOLDER, evidencePath))
    expect(showItemInFolder).toHaveBeenCalledWith(evidencePath)

    expectOk(await invoke(IPC_CHANNELS.SHELL_OPEN_PATH, evidencePath))
    expect(openPath).toHaveBeenCalledWith(evidencePath)
  })

  it('refuses to reveal or open a path it did not author (#C12)', async () => {
    const evil = join(userDataPath, 'evil.exe')
    writeFileSync(evil, '')

    const openRes = await invoke<{ ok: boolean; error?: string }>(
      IPC_CHANNELS.SHELL_OPEN_PATH,
      evil
    )
    expect(openRes.ok).toBe(false)
    expect(openRes.error).toMatch(/not permitted/i)

    const revealRes = await invoke<{ ok: boolean; error?: string }>(
      IPC_CHANNELS.SHELL_SHOW_ITEM_IN_FOLDER,
      evil
    )
    expect(revealRes.ok).toBe(false)
    expect(revealRes.error).toMatch(/not permitted/i)

    expect(openPath).not.toHaveBeenCalled()
    expect(showItemInFolder).not.toHaveBeenCalled()
  })

  it('bounds the reveal/open allowlist with FIFO eviction (#C12)', async () => {
    // Export well past the cap; the earliest paths must be evicted while the
    // most recent stays openable, so the allowlist can't grow unbounded.
    const paths = Array.from({ length: 70 }, (_, i) => join(userDataPath, `evd-${i}.zip`))
    for (const p of paths) {
      showSaveDialog.mockResolvedValueOnce({ canceled: false, filePath: p })
      expectOk(await invoke(IPC_CHANNELS.EXPORT_GENERATE, caseId, { format: 'zip' }))
    }

    writeFileSync(paths[0], '')
    const evicted = await invoke<{ ok: boolean; error?: string }>(
      IPC_CHANNELS.SHELL_OPEN_PATH,
      paths[0]
    )
    expect(evicted.ok).toBe(false)
    expect(evicted.error).toMatch(/not permitted/i)

    writeFileSync(paths[69], '')
    openPath.mockResolvedValueOnce('')
    expectOk(await invoke(IPC_CHANNELS.SHELL_OPEN_PATH, paths[69]))
    expect(openPath).toHaveBeenCalledWith(paths[69])
  })

  it('re-exporting a path refreshes its FIFO recency so it is not stale-evicted (#C12)', async () => {
    const target = join(userDataPath, 'repeat.zip')
    const exportPath = async (p: string) => {
      showSaveDialog.mockResolvedValueOnce({ canceled: false, filePath: p })
      expectOk(await invoke(IPC_CHANNELS.EXPORT_GENERATE, caseId, { format: 'zip' }))
    }

    // Fill the allowlist to capacity with `target` as the oldest of 64 entries.
    await exportPath(target)
    for (let i = 0; i < 63; i++) await exportPath(join(userDataPath, `filler-${i}.zip`))

    // Re-export the same target: it must move to the newest slot, not stay pinned
    // at its stale position. One more unrelated export then evicts the true
    // oldest (a filler) rather than the just-rewritten target.
    await exportPath(target)
    await exportPath(join(userDataPath, 'newcomer.zip'))

    writeFileSync(target, '')
    openPath.mockResolvedValueOnce('')
    expectOk(await invoke(IPC_CHANNELS.SHELL_OPEN_PATH, target))
    expect(openPath).toHaveBeenCalledWith(target)
  })

  it('reveals a case archive it just exported (#362, #C12)', async () => {
    const archivePath = join(userDataPath, 'case.birdbrain')
    showSaveDialog.mockResolvedValueOnce({ canceled: false, filePath: archivePath })
    exportCaseArchive.mockImplementationOnce(async (_caseId, outputPath: string) => {
      writeFileSync(outputPath, '')
    })
    const done = expectOk(await invoke(IPC_CHANNELS.CASES_EXPORT_ARCHIVE, caseId))
    expect(done).toEqual({ canceled: false, filePath: archivePath })

    expectOk(await invoke(IPC_CHANNELS.SHELL_SHOW_ITEM_IN_FOLDER, archivePath))
    expect(showItemInFolder).toHaveBeenCalledWith(archivePath)
  })

  it('registers nothing when the archive save dialog is canceled (#362, #C12)', async () => {
    const archivePath = join(userDataPath, 'canceled.birdbrain')
    showSaveDialog.mockResolvedValueOnce({ canceled: true, filePath: archivePath })
    expect(expectOk(await invoke(IPC_CHANNELS.CASES_EXPORT_ARCHIVE, caseId))).toEqual({
      canceled: true
    })

    writeFileSync(archivePath, '')
    const res = await invoke<{ ok: boolean; error?: string; code?: string }>(
      IPC_CHANNELS.SHELL_SHOW_ITEM_IN_FOLDER,
      archivePath
    )
    expect(res.ok).toBe(false)
    expect(res.code).toBe('FORBIDDEN_PATH')
    expect(showItemInFolder).not.toHaveBeenCalled()
  })
})

describe('ipcHandlers — a saved copy of an Exhibit (#1194)', () => {
  it('can be revealed and never opened, and the stored original can be neither', async () => {
    const stored = 'stored-bytes'
    const cap = seedCapture({
      format: 'mhtml',
      hash: createHash('sha256').update(stored).digest('hex'),
      mhtmlPath: 'pending'
    })
    const original = defaultCaptureStore.artifactPaths(caseId, cap.id, 'mhtml')
    writeFileSync(original.abs, stored)
    getDb().prepare('UPDATE exhibits SET path = ? WHERE id = ?').run(original.rel, cap.id)

    const target = join(userDataPath, 'copy.mhtml')
    showSaveDialog.mockResolvedValueOnce({ canceled: false, filePath: target })
    expect(expectOk(await invoke(IPC_CHANNELS.EXHIBITS_SAVE_COPY, caseId, cap.id))).toBe(target)
    expect(readFileSync(target, 'utf-8')).toBe(stored)

    expectOk(await invoke(IPC_CHANNELS.SHELL_SHOW_ITEM_IN_FOLDER, target))
    expect(showItemInFolder).toHaveBeenCalledExactlyOnceWith(target)
    const forbidden = { ok: false, error: 'Path not permitted', code: 'FORBIDDEN_PATH' }
    expect(await invoke(IPC_CHANNELS.SHELL_OPEN_PATH, target)).toEqual(forbidden)
    expect(await invoke(IPC_CHANNELS.SHELL_OPEN_PATH, original.abs)).toEqual(forbidden)
    expect(await invoke(IPC_CHANNELS.SHELL_SHOW_ITEM_IN_FOLDER, original.abs)).toEqual(forbidden)
    expect(openPath).not.toHaveBeenCalled()
    expect(showItemInFolder).toHaveBeenCalledOnce()
  })
})

describe('ipcHandlers — a saved CSV of Selector matches', () => {
  it('can be revealed and never opened', async () => {
    const target = join(userDataPath, 'matches.csv')
    showSaveDialog.mockResolvedValueOnce({ canceled: false, filePath: target })
    expect(expectOk(await invoke(IPC_CHANNELS.SELECTORS_EXPORT_MATCHES, caseId))).toEqual({
      exported: true,
      path: target
    })

    expectOk(await invoke(IPC_CHANNELS.SHELL_SHOW_ITEM_IN_FOLDER, target))
    expect(showItemInFolder).toHaveBeenCalledExactlyOnceWith(target)
    expect(await invoke(IPC_CHANNELS.SHELL_OPEN_PATH, target)).toEqual({
      ok: false,
      error: 'Path not permitted',
      code: 'FORBIDDEN_PATH'
    })
    expect(openPath).not.toHaveBeenCalled()
  })
})

describe('ipcHandlers — case archive', () => {
  it('writes a file on the export happy path and reports canceled on dialog dismissal', async () => {
    const canceled = expectOk<{ canceled: boolean; filePath?: string }>(
      await invoke(IPC_CHANNELS.CASES_EXPORT_ARCHIVE, caseId)
    )
    expect(canceled).toEqual({ canceled: true })
    expect(exportCaseArchive).not.toHaveBeenCalled()

    const target = join(userDataPath, 'archive.birdbrain')
    showSaveDialog.mockResolvedValueOnce({ canceled: false, filePath: target })
    exportCaseArchive.mockResolvedValue(undefined)
    const done = expectOk<{ canceled: boolean; filePath?: string }>(
      await invoke(IPC_CHANNELS.CASES_EXPORT_ARCHIVE, caseId)
    )
    expect(exportCaseArchive).toHaveBeenCalledWith(caseId, target, expect.any(Function))
    expect(done).toEqual({ canceled: false, filePath: target })
  })

  it('fails with NOT_FOUND when exporting an unknown case', async () => {
    const res = await invoke<{ ok: boolean; error?: string; code?: string }>(
      IPC_CHANNELS.CASES_EXPORT_ARCHIVE,
      'missing-case'
    )
    expect(res.ok).toBe(false)
    expect(res.code).toBe('NOT_FOUND')
    expect(showSaveDialog).not.toHaveBeenCalled()
  })

  it('forwards export progress to the renderer via event.sender.send', async () => {
    const target = join(userDataPath, 'archive.birdbrain')
    showSaveDialog.mockResolvedValueOnce({ canceled: false, filePath: target })
    exportCaseArchive.mockImplementationOnce(
      async (_caseId, _outputPath, onProgress: (step: string, percent: number) => void) => {
        onProgress('Collecting case data...', 10)
      }
    )

    const send = vi.fn()
    const fn = registered.get(IPC_CHANNELS.CASES_EXPORT_ARCHIVE)!
    await fn({ sender: { send } } as unknown as IpcMainInvokeEvent, caseId)

    expect(send).toHaveBeenCalledWith(IPC_CHANNELS.ARCHIVE_PROGRESS, {
      caseId,
      step: 'Collecting case data...',
      percent: 10
    })
  })

  it('returns null when the archive-inspect dialog is cancelled', async () => {
    expect(expectOk(await invoke(IPC_CHANNELS.CASES_INSPECT_ARCHIVE))).toBeNull()
    expect(inspectCaseArchive).not.toHaveBeenCalled()
  })

  it('inspects the chosen archive and returns its report', async () => {
    const archivePath = join(userDataPath, 'archive.birdbrain')
    showOpenDialog.mockResolvedValueOnce({ canceled: false, filePaths: [archivePath] })
    const report = { archivePath, caseName: 'Test Case' }
    inspectCaseArchive.mockReturnValue(report)

    const result = expectOk(await invoke(IPC_CHANNELS.CASES_INSPECT_ARCHIVE))
    expect(inspectCaseArchive).toHaveBeenCalledWith(archivePath)
    expect(result).toBe(report)
  })

  it('imports an archive and returns the new case id', async () => {
    const archivePath = join(userDataPath, 'archive.birdbrain')
    importCaseArchive.mockResolvedValue({ newCaseId: 'new-case-id', report: {} })

    const result = expectOk<{ newCaseId: string }>(
      await invoke(IPC_CHANNELS.CASES_IMPORT_ARCHIVE, archivePath, false)
    )
    expect(result).toEqual({ newCaseId: 'new-case-id' })
    expect(importCaseArchive).toHaveBeenCalledWith(
      archivePath,
      { overrideTamper: false },
      expect.any(Function)
    )
  })

  it('forwards import progress to the renderer via event.sender.send', async () => {
    const archivePath = join(userDataPath, 'archive.birdbrain')
    importCaseArchive.mockImplementationOnce(
      async (_archivePath, _opts, onProgress: (step: string, percent: number) => void) => {
        onProgress('Verifying archive...', 5)
        return { newCaseId: 'new-case-id', report: {} }
      }
    )

    const send = vi.fn()
    const fn = registered.get(IPC_CHANNELS.CASES_IMPORT_ARCHIVE)!
    await fn({ sender: { send } } as unknown as IpcMainInvokeEvent, archivePath, true)

    expect(send).toHaveBeenCalledWith(IPC_CHANNELS.ARCHIVE_PROGRESS, {
      step: 'Verifying archive...',
      percent: 5
    })
  })

  // Search field records never travel in a Case Archive (ADR-0044); the import
  // builds them once it has returned.
  it('builds the imported Case search field records after the import returns', async () => {
    importCaseArchive.mockResolvedValue({ newCaseId: caseId, report: {} })

    expectOk(await invoke(IPC_CHANNELS.CASES_IMPORT_ARCHIVE, 'archive.birdbrain', false))

    await vi.waitFor(() =>
      expect(searchFieldRepo.getExhibitSearchBuild(captureId)?.outcome).toBe('built')
    )
  })

  it('logs a field pass that could not start, and the import still succeeds', async () => {
    initLogger(userDataPath, 'import-fields-test-session')
    try {
      importCaseArchive.mockResolvedValue({ newCaseId: caseId, report: {} })
      vi.spyOn(searchFieldRepo, 'listExhibitsNeedingFields').mockImplementationOnce(() => {
        throw new Error('database is locked')
      })

      const result = expectOk<{ newCaseId: string }>(
        await invoke(IPC_CHANNELS.CASES_IMPORT_ARCHIVE, 'archive.birdbrain', false)
      )

      expect(result).toEqual({ newCaseId: caseId })
      await vi.waitFor(() => {
        flushLogger()
        expect(
          readRecentEntries(20).some(
            (e) => e.source === 'ipc' && e.code === 'searchFields.ensure_failed'
          )
        ).toBe(true)
      })
    } finally {
      disposeLogger()
    }
  })
})

describe('ipcHandlers — Case search fields', () => {
  it('builds the Case search field records the Case lacks, once', async () => {
    expect(expectOk(await invoke(IPC_CHANNELS.CASES_ENSURE_SEARCH_FIELDS, caseId))).toEqual({
      indexed: 1,
      noSource: 0,
      failed: 0
    })
    expect(searchFieldRepo.getExhibitSearchBuild(captureId)?.outcome).toBe('built')
    expect(expectOk(await invoke(IPC_CHANNELS.CASES_ENSURE_SEARCH_FIELDS, caseId))).toEqual({
      indexed: 0,
      noSource: 0,
      failed: 0
    })
  })

  it('searches the records, and reports a search that cannot run as a failure', async () => {
    writeFileSync(
      defaultCaptureStore.artifactPaths(caseId, captureId, 'html').abs,
      '<a href="https://ledger-tollgate.example.org/x">x</a>'
    )
    expectOk(await invoke(IPC_CHANNELS.CASES_ENSURE_SEARCH_FIELDS, caseId))

    const found = expectOk<FieldSearchResult>(
      await invoke(IPC_CHANNELS.CASES_SEARCH_FIELDS, caseId, 'Ledger-Tollgate')
    )
    expect(found.hits.map(({ exhibitId, field }) => ({ exhibitId, field }))).toEqual([
      { exhibitId: captureId, field: 'link.href' }
    ])

    initLogger(userDataPath, 'search-fields-test-session')
    try {
      vi.spyOn(searchFieldRepo, 'searchCaseFields').mockImplementationOnce(() => {
        throw new Error('database is locked')
      })
      const res = (await invoke(IPC_CHANNELS.CASES_SEARCH_FIELDS, caseId, 'ledger')) as {
        ok: boolean
        code?: string
      }
      expect(res).toMatchObject({ ok: false, code: 'SEARCH_FAILED' })
      flushLogger()
      expect(
        readRecentEntries(20).some(
          (e) => e.source === 'ipc' && e.code === 'searchFields.search_failed'
        )
      ).toBe(true)
    } finally {
      disposeLogger()
    }
  })

  it('checks a hit, and reports a check that cannot run as a failure, not an outcome', async () => {
    writeFileSync(
      defaultCaptureStore.artifactPaths(caseId, captureId, 'html').abs,
      '<a href="https://ledger-tollgate.example.org/x">x</a>'
    )
    expectOk(await invoke(IPC_CHANNELS.CASES_ENSURE_SEARCH_FIELDS, caseId))
    const [hit] = expectOk<FieldSearchResult>(
      await invoke(IPC_CHANNELS.CASES_SEARCH_FIELDS, caseId, 'ledger-tollgate')
    ).hits

    // The fixture is a legacy `.html` Capture, which its verification does not hash.
    const checked = expectOk<FieldHitCheck>(
      await invoke(IPC_CHANNELS.CASES_CHECK_FIELD_HIT, hit.fieldId)
    )
    expect(checked.check).toMatchObject({ text: 'cannot-check', basis: null })
    expect(checked.check.reason).toMatch(/^This capture was stored before page archives/)
    expect(checked.record).toEqual({
      exhibitId: hit.exhibitId,
      field: hit.field,
      value: hit.preview,
      locator: hit.locator
    })

    initLogger(userDataPath, 'check-field-hit-test-session')
    try {
      vi.spyOn(searchFieldRepo, 'getFieldRecord').mockImplementationOnce(() => {
        throw new Error('database is locked')
      })
      const res = (await invoke(IPC_CHANNELS.CASES_CHECK_FIELD_HIT, hit.fieldId)) as {
        ok: boolean
        code?: string
      }
      expect(res).toMatchObject({ ok: false, code: 'CHECK_FAILED' })
      flushLogger()
      expect(
        readRecentEntries(20).some(
          (e) => e.source === 'ipc' && e.code === 'searchFields.check_failed'
        )
      ).toBe(true)
    } finally {
      disposeLogger()
    }
  })

  it('lists the unreviewed Captures, refuses a bad limit, and reports a read that cannot run', async () => {
    writeFileSync(
      defaultCaptureStore.artifactPaths(caseId, captureId, 'html').abs,
      '<a href="https://ledger-tollgate.example.org/x">x</a>'
    )
    expectOk(await invoke(IPC_CHANNELS.CASES_ENSURE_SEARCH_FIELDS, caseId))

    const listed = expectOk<UnreviewedCaptures>(
      await invoke(IPC_CHANNELS.CASES_LIST_UNREVIEWED, caseId, 2)
    )
    expect(listed).toEqual(unreviewedRepo.listUnreviewedCaptures(caseId, 2))
    expect(listed.groups['link-host'].map(({ key }) => key)).toEqual([
      'ledger-tollgate.example.org'
    ])

    const refused = (await invoke(IPC_CHANNELS.CASES_LIST_UNREVIEWED, caseId, 0)) as {
      ok: boolean
      code?: string
    }
    expect(refused).toMatchObject({ ok: false, code: 'INVALID_LIMIT' })

    initLogger(userDataPath, 'unreviewed-test-session')
    try {
      vi.spyOn(unreviewedRepo, 'listUnreviewedCaptures').mockImplementationOnce(() => {
        throw new Error('database is locked')
      })
      const res = (await invoke(IPC_CHANNELS.CASES_LIST_UNREVIEWED, caseId, 2)) as {
        ok: boolean
        code?: string
        error?: string
      }
      expect(res).toMatchObject({
        ok: false,
        code: 'UNREVIEWED_FAILED',
        error: 'The database read failed.'
      })
      flushLogger()
      expect(
        readRecentEntries(20).some(
          (e) => e.source === 'ipc' && e.code === 'searchFields.unreviewed_failed'
        )
      ).toBe(true)
    } finally {
      disposeLogger()
    }
  })
})

describe('ipcHandlers — extracted data', () => {
  it('lists categories, subcategories, items and counts, and reprocesses', async () => {
    extractedDataRepo.insertExtractedData(captureId, caseId, 'https://example.com', [
      { category: 'ioc', subcategory: 'email', value: 'a@b.com' }
    ])
    const categories = expectOk<unknown[]>(
      await invoke(IPC_CHANNELS.EXTRACTED_DATA_CATEGORIES, caseId)
    )
    expect(categories.length).toBeGreaterThan(0)
    expect(
      expectOk(await invoke(IPC_CHANNELS.EXTRACTED_DATA_SUBCATEGORIES, caseId, 'ioc'))
    ).toBeDefined()
    expect(
      expectOk(await invoke(IPC_CHANNELS.EXTRACTED_DATA_ITEMS, caseId, 'ioc', 'email'))
    ).toBeDefined()
    expect(
      expectOk<number>(await invoke(IPC_CHANNELS.EXTRACTED_DATA_COUNT, caseId))
    ).toBeGreaterThan(0)

    const reprocessed = expectOk<{ processed: number }>(
      await invoke(IPC_CHANNELS.EXTRACTED_DATA_REPROCESS, caseId)
    )
    expect(reprocessed.processed).toBeGreaterThanOrEqual(0)
  })

  it('searches extracted data by substring', async () => {
    extractedDataRepo.insertExtractedData(captureId, caseId, 'https://example.com', [
      { category: 'ioc', subcategory: 'email', value: 'foo@gmail.com' }
    ])
    const { results, truncated } = expectOk<ExtractedDataSearch>(
      await invoke(IPC_CHANNELS.EXTRACTED_DATA_SEARCH, caseId, 'gmail')
    )
    expect(results.map((r) => r.value)).toEqual(['foo@gmail.com'])
    expect(truncated).toBe(false)
  })
})

describe('ipcHandlers — extension', () => {
  it('reports a structured failure when the extension dir is absent', async () => {
    const res = await invoke<{ ok: boolean; code?: string; data?: string }>(
      IPC_CHANNELS.EXTENSION_PATH
    )
    // In CI the built extension dir is usually absent → EXT_NOT_FOUND.
    if (!res.ok) {
      expect(res.code).toBe('EXT_NOT_FOUND')
    } else {
      expect(typeof res.data).toBe('string')
    }
  })
})

describe('ipcHandlers — database admin', () => {
  // The cases a stored copy holds, read from the file itself.
  function caseNamesIn(path: string): string[] {
    const conn = new Database(path, { readonly: true, fileMustExist: true })
    try {
      return (conn.prepare('SELECT name FROM cases').all() as Array<{ name: string }>).map(
        ({ name }) => name
      )
    } finally {
      conn.close()
    }
  }

  // The cases the live database's main file holds on its own, without its write-ahead log.
  function caseNamesInMainFile(): string[] {
    const mainOnly = join(userDataPath, 'main-file-only.db')
    copyFileSync(dbPath, mainOnly)
    try {
      return caseNamesIn(mainOnly)
    } finally {
      for (const suffix of ['', '-wal', '-shm']) rmSync(`${mainOnly}${suffix}`, { force: true })
    }
  }

  // A committed case the main file does not hold yet. The log is emptied into the main file
  // first, so that file holds the schema, and nothing checkpoints the case into it afterwards.
  async function createCaseOnlyInTheLog(name: string): Promise<{ id: string }> {
    getDb().pragma('wal_checkpoint(TRUNCATE)')
    getDb().pragma('wal_autocheckpoint = 0')
    const created = expectOk<{ id: string }>(await invoke(IPC_CHANNELS.CASES_CREATE, { name }))
    expect(statSync(`${dbPath}-wal`).size).toBeGreaterThan(0)
    expect(caseNamesInMainFile()).not.toContain(name)
    return created
  }

  it('reports stats and table rows', async () => {
    const stats = expectOk<{ schemaVersion: number; tables: unknown[] }>(
      await invoke(IPC_CHANNELS.DB_STATS)
    )
    expect(stats.schemaVersion).toBeGreaterThan(0)
    expect(Array.isArray(stats.tables)).toBe(true)

    const rows = expectOk<{ rows: unknown[]; total: number }>(
      await invoke(IPC_CHANNELS.DB_TABLE_ROWS, { table: 'cases', offset: 0, limit: 10 })
    )
    expect(rows.total).toBeGreaterThan(0)
  })

  it('creates, updates and deletes rows through the admin API', async () => {
    const created = expectOk<Record<string, unknown>>(
      await invoke(IPC_CHANNELS.DB_CREATE_ROW, {
        table: 'tags',
        data: { id: 'tag-x', name: 'admin-tag', color: '#abc' }
      })
    )
    expect(created).toBeDefined()

    expectOk(
      await invoke(IPC_CHANNELS.DB_UPDATE_ROW, {
        table: 'tags',
        pk: { id: 'tag-x' },
        data: { name: 'admin-tag-2' }
      })
    )
    expect(
      expectOk<boolean>(
        await invoke(IPC_CHANNELS.DB_DELETE_ROW, { table: 'tags', pk: { id: 'tag-x' } })
      )
    ).toBe(true)
  })

  // #1512, ruling 2 of 13 October 2026: a Shared Case's rows are refused on
  // all three write channels, with a code and the message the view shows.
  it('reports a refused Shared Case row as a structured failure on every write', async () => {
    getDb()
      .prepare("UPDATE cases SET shared_at = '2026-10-01T00:00:00.000Z' WHERE id = ?")
      .run(caseId)
    const note = {
      id: 'shared-note',
      case_id: caseId,
      title: 'T',
      body: '',
      created_at: '2026-10-13T00:00:00Z',
      updated_at: '2026-10-13T00:00:00Z'
    }
    getDb()
      .prepare(
        'INSERT INTO notes (id, case_id, title, body, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)'
      )
      .run(note.id, note.case_id, note.title, note.body, note.created_at, note.updated_at)

    const results = [
      await invoke<{ ok: boolean; error?: string; code?: string }>(IPC_CHANNELS.DB_CREATE_ROW, {
        table: 'notes',
        data: { ...note, id: 'shared-note-2' }
      }),
      await invoke<{ ok: boolean; error?: string; code?: string }>(IPC_CHANNELS.DB_UPDATE_ROW, {
        table: 'notes',
        pk: { id: note.id },
        data: { title: 'Edited' }
      }),
      await invoke<{ ok: boolean; error?: string; code?: string }>(IPC_CHANNELS.DB_DELETE_ROW, {
        table: 'notes',
        pk: { id: note.id }
      })
    ]
    for (const res of results) {
      expect(res).toEqual({
        ok: false,
        code: 'SHARED_CASE_ROW',
        error: 'Rows of a Shared Case cannot be created, changed or deleted here.'
      })
    }
  })

  // Database Admin lets an operator write any row into any table, so the
  // constraint errors it can provoke have to come back as `{ ok: false }` with
  // a code the renderer can branch on, not as a rejected invoke.
  it('reports a foreign-key violation as a structured failure, not a rejection', async () => {
    const res = await invoke<{ ok: boolean; error?: string; code?: string }>(
      IPC_CHANNELS.DB_CREATE_ROW,
      { table: 'exhibit_tags', data: { exhibit_id: 'no-such-exhibit', tag_id: 'no-such-tag' } }
    )

    expect(res.ok).toBe(false)
    expect(res.code).toBe('SQLITE_CONSTRAINT_FOREIGNKEY')
    expect(res.error).toBe('Referenced record does not exist')
  })

  it('passes a constraint failure it has no wording for through with its code', async () => {
    const res = await invoke<{ ok: boolean; error?: string; code?: string }>(
      IPC_CHANNELS.DB_CREATE_ROW,
      { table: 'captures', data: { id: 'orphan-capture', url: 'https://example.com' } }
    )

    // No case_id at all: not one of the three cases with a written message, so
    // SQLite's own wording is what reaches the renderer rather than nothing.
    expect(res.ok).toBe(false)
    expect(res.code).toBe('SQLITE_CONSTRAINT_NOTNULL')
    expect(res.error).toContain('NOT NULL')
  })

  // #234: Database Admin is a genuine fourth note-write path, so a cross-case
  // anchor rejected there needs the same structured IpcFailure translation as
  // notes:create/notes:update rather than surfacing as a raw rejected promise.
  it('reports a cross-case anchor as a structured failure on db:createRow and db:updateRow', async () => {
    const otherCase = createCase({ name: 'Elsewhere', description: '' })
    const otherCapture = insertCapture({
      caseId: otherCase.id,
      url: 'https://example.com',
      title: 'Elsewhere',
      hash: 'abc123',
      timestamp: new Date().toISOString()
    })
    const anchor = JSON.stringify({ kind: 'capture', captureId: otherCapture.id })

    const createRes = await invoke<{ ok: boolean; code?: string }>(IPC_CHANNELS.DB_CREATE_ROW, {
      table: 'notes',
      data: {
        id: 'admin-anchor-note',
        case_id: caseId,
        title: 'T',
        body: '',
        created_at: '2026-07-25T00:00:00Z',
        updated_at: '2026-07-25T00:00:00Z',
        anchor_json: anchor
      }
    })
    expect(createRes.ok).toBe(false)
    expect(createRes.code).toBe('ANCHOR_CASE_MISMATCH')

    const note = expectOk<Record<string, unknown>>(
      await invoke(IPC_CHANNELS.DB_CREATE_ROW, {
        table: 'notes',
        data: {
          id: 'admin-anchor-note-2',
          case_id: caseId,
          title: 'T',
          body: '',
          created_at: '2026-07-25T00:00:00Z',
          updated_at: '2026-07-25T00:00:00Z'
        }
      })
    )

    const updateRes = await invoke<{ ok: boolean; code?: string }>(IPC_CHANNELS.DB_UPDATE_ROW, {
      table: 'notes',
      pk: { id: note.id as string },
      data: { anchor_json: anchor }
    })
    expect(updateRes.ok).toBe(false)
    expect(updateRes.code).toBe('ANCHOR_CASE_MISMATCH')
  })

  // #389: body_doc joined anchor_json as a guarded column on the admin hatch,
  // so its rejection needs the same structured code rather than a raw
  // rejected promise.
  it('reports a cross-case Mention as a structured failure on db:updateRow', async () => {
    const otherCase = createCase({ name: 'Elsewhere', description: '' })
    const otherCapture = insertCapture({
      caseId: otherCase.id,
      url: 'https://example.com',
      title: 'Elsewhere',
      hash: 'abc123',
      timestamp: new Date().toISOString()
    })
    const note = expectOk<Record<string, unknown>>(
      await invoke(IPC_CHANNELS.DB_CREATE_ROW, {
        table: 'notes',
        data: {
          id: 'admin-mention-note',
          case_id: caseId,
          title: 'T',
          body: '',
          created_at: '2026-08-20T00:00:00Z',
          updated_at: '2026-08-20T00:00:00Z'
        }
      })
    )

    const res = await invoke<{ ok: boolean; code?: string }>(IPC_CHANNELS.DB_UPDATE_ROW, {
      table: 'notes',
      pk: { id: note.id as string },
      data: {
        body_doc: JSON.stringify({
          type: 'doc',
          content: [
            {
              type: 'paragraph',
              content: [
                {
                  type: 'mention',
                  attrs: { targetType: 'capture', targetId: otherCapture.id, label: '' }
                }
              ]
            }
          ]
        })
      }
    })

    expect(res.ok).toBe(false)
    expect(res.code).toBe('MENTION_CASE_MISMATCH')
  })

  it('runs maintenance: vacuum, rebuild-fts, purge, orphans and export', async () => {
    expectOk(await invoke(IPC_CHANNELS.DB_VACUUM))
    expect(expectOk(await invoke(IPC_CHANNELS.DB_REBUILD_FTS))).toMatchObject({
      fieldExhibitsIndexed: 1,
      fieldExhibitsNoSource: 0,
      fieldExhibitsFailed: 0
    })
    expectOk(await invoke(IPC_CHANNELS.DB_PURGE_ARCHIVED))

    const orphans = expectOk<{ dbOrphans: unknown[]; fileOrphans: unknown[] }>(
      await invoke(IPC_CHANNELS.DB_FIND_ORPHANS)
    )
    expect(orphans.dbOrphans).toBeDefined()
    expectOk(await invoke(IPC_CHANNELS.DB_CLEAN_ORPHANS, orphans))

    // Export cancelled then completed.
    expect(
      expectOk(await invoke(IPC_CHANNELS.DB_EXPORT_TABLE, { table: 'cases', format: 'json' }))
    ).toBeNull()
    const target = join(userDataPath, 'cases.json')
    showSaveDialog.mockResolvedValueOnce({ canceled: false, filePath: target })
    const exported = expectOk<{ path: string }>(
      await invoke(IPC_CHANNELS.DB_EXPORT_TABLE, { table: 'cases', format: 'csv' })
    )
    expect(exported.path).toBe(target)
  })

  it('backs up the database via the save dialog and no-ops when cancelled', async () => {
    expect(expectOk(await invoke(IPC_CHANNELS.DB_BACKUP))).toBeNull()
    const target = join(userDataPath, 'backup.db')
    showSaveDialog.mockResolvedValueOnce({ canceled: false, filePath: target })
    const backup = expectOk<{ path: string }>(await invoke(IPC_CHANNELS.DB_BACKUP))
    expect(backup.path).toBe(target)
    expect(caseNamesIn(target)).toEqual(
      getDb().prepare('SELECT name FROM cases').pluck().all() as string[]
    )
    expect(caseNamesIn(target)).not.toEqual([])
  })

  // #90: the reader comes first, since one that starts after the commit does not hold it back.
  it('backs up a commit that another reader keeps in the log', async () => {
    getDb().pragma('wal_checkpoint(TRUNCATE)')
    getDb().pragma('wal_autocheckpoint = 0')
    const reader = new Database(dbPath, { readonly: true, fileMustExist: true })
    try {
      reader.exec('BEGIN')
      reader.prepare('SELECT COUNT(*) FROM cases').get()
      expectOk(await invoke(IPC_CHANNELS.CASES_CREATE, { name: 'Held in the log' }))
      // A checkpoint would wait this long for the reader.
      getDb().pragma('busy_timeout = 100')
      const target = join(userDataPath, 'backup-while-read.db')
      showSaveDialog.mockResolvedValueOnce({ canceled: false, filePath: target })

      expect(expectOk(await invoke(IPC_CHANNELS.DB_BACKUP))).toEqual({ path: target })
      expect(caseNamesIn(target)).toContain('Held in the log')
    } finally {
      reader.close()
    }
  })

  it('finds a Note whose stored text drifted, and repairs it', async () => {
    const { id: caseId } = expectOk<{ id: string }>(
      await invoke(IPC_CHANNELS.CASES_CREATE, { name: 'Drifted' })
    )
    const bodyDoc = JSON.stringify({
      type: 'doc',
      content: [{ type: 'paragraph', content: [{ type: 'text', text: 'What it says' }] }]
    })
    const { id } = expectOk<{ id: string }>(
      await invoke(IPC_CHANNELS.NOTES_CREATE, { caseId, title: 'Note', bodyDoc })
    )
    getDb().prepare("UPDATE notes SET body = 'Old text' WHERE id = ?").run(id)

    expect(expectOk(await invoke(IPC_CHANNELS.DB_FIND_DRIFTED_NOTES))).toEqual({
      drifted: [{ id, caseId }],
      unrepairable: [],
      inSharedCases: 0
    })
    expect(expectOk(await invoke(IPC_CHANNELS.DB_REPAIR_DRIFTED_NOTES))).toEqual({
      notesRepaired: 1,
      casesSkipped: 0
    })
    expect(getDb().prepare('SELECT body FROM notes WHERE id = ?').pluck().get(id)).toBe(
      'What it says'
    )
  })

  // #2430: what a restore's confirmation asks before it promises a copy.
  it('answers whether a database is open, and does not fail when none is', async () => {
    expect(expectOk(await invoke(IPC_CHANNELS.DB_IS_OPEN))).toBe(true)
    closeDatabase()
    expect(expectOk(await invoke(IPC_CHANNELS.DB_IS_OPEN))).toBe(false)
  })

  it('reports not-restored when the restore dialog is cancelled', async () => {
    const res = expectOk<{ restored: boolean }>(await invoke(IPC_CHANNELS.DB_RESTORE))
    expect(res.restored).toBe(false)
  })

  it('lists pre-migration snapshots and restores one over the live database', async () => {
    expect(expectOk<unknown[]>(await invoke(IPC_CHANNELS.DB_SNAPSHOTS))).toEqual([])

    const conn = new Database(dbPath)
    try {
      await createPreMigrationSnapshot(conn, dbPath, LATEST_SCHEMA_VERSION, LATEST_SCHEMA_VERSION)
    } finally {
      conn.close()
    }

    const listed = expectOk<Array<{ fileName: string; fromVersion: number }>>(
      await invoke(IPC_CHANNELS.DB_SNAPSHOTS)
    )
    expect(listed).toHaveLength(1)
    expect(listed[0].fromVersion).toBe(LATEST_SCHEMA_VERSION)
    // The listing carries no filesystem path across the boundary.
    expect(listed[0]).not.toHaveProperty('path')

    // Written after the snapshot was taken, so a restore that actually puts the
    // file back must lose it. Without this every assertion here would hold for
    // a restore that copied nothing. Still only in the write-ahead log, so the
    // copy saved first has to hold what the log held.
    const afterSnapshot = await createCaseOnlyInTheLog('Recorded after the snapshot')

    const restored = expectOk<DbRestoreResult>(
      await invoke(IPC_CHANNELS.DB_RESTORE_SNAPSHOT, { fileName: listed[0].fileName })
    )
    expect(restored.restored).toBe(true)
    expect(stopJobsOfMissingPersonas).toHaveBeenCalledWith(
      userDataPath,
      recaptureService.withPersonaStopped
    )
    // The restored copy's jobs go through the startup pass in this session, with the jobs read
    // before the restore closed the database.
    expect(recaptureService.finishRestore.mock.calls).toEqual([
      [recaptureService.beginRestore.mock.results[0].value]
    ])
    expect(expectOk(await invoke(IPC_CHANNELS.CASES_GET, afterSnapshot.id))).toBeUndefined()
    // The database is open again on the other side of the restore.
    expectOk(await invoke(IPC_CHANNELS.DB_STATS))
    // The database it replaced is kept as a listed before-restore copy (#1740), holding the case
    // the restore took out of the app, and nowhere else: anything at `birdbrain.db.<something>`
    // would be a second copy beside the database. `-wal`/`-shm` belong to the re-opened
    // connection.
    expect(readdirSync(userDataPath).filter((f) => f.startsWith('birdbrain.db.'))).toEqual([])
    expect(restored.savedCopy).toMatch(
      new RegExp(`^before-restore-v${LATEST_SCHEMA_VERSION}-[\\dT-]+Z\\.db$`)
    )
    const copies = expectOk<DbSnapshot[]>(await invoke(IPC_CHANNELS.DB_SNAPSHOTS))
    expect(copies.find(({ fileName }) => fileName === restored.savedCopy)).toMatchObject({
      kind: 'before-restore',
      fromVersion: LATEST_SCHEMA_VERSION,
      toVersion: null
    })
    expect(caseNamesIn(join(userDataPath, 'db-snapshots', restored.savedCopy!))).toContain(
      'Recorded after the snapshot'
    )
  })

  // Undo restore is a snapshot restore of the copy the last restore saved.
  it('undoes a restore by restoring the copy it saved, keeping one before-restore copy', async () => {
    const conn = new Database(dbPath)
    try {
      await createPreMigrationSnapshot(conn, dbPath, LATEST_SCHEMA_VERSION, LATEST_SCHEMA_VERSION)
    } finally {
      conn.close()
    }
    const [{ fileName: update }] = expectOk<DbSnapshot[]>(await invoke(IPC_CHANNELS.DB_SNAPSHOTS))
    const replaced = expectOk<{ id: string }>(
      await invoke(IPC_CHANNELS.CASES_CREATE, { name: 'Replaced by the restore' })
    )

    const first = expectOk<DbRestoreResult>(
      await invoke(IPC_CHANNELS.DB_RESTORE_SNAPSHOT, { fileName: update })
    )
    expect(expectOk(await invoke(IPC_CHANNELS.CASES_GET, replaced.id))).toBeUndefined()
    const undone = expectOk<DbRestoreResult>(
      await invoke(IPC_CHANNELS.DB_RESTORE_SNAPSHOT, { fileName: first.savedCopy })
    )

    expect(expectOk(await invoke(IPC_CHANNELS.CASES_GET, replaced.id))).toMatchObject({
      name: 'Replaced by the restore'
    })
    // The undo saved a copy of its own, of the database the first restore installed, and that
    // copy now has the slot: the one it restored from is gone.
    const restoreCopies = expectOk<DbSnapshot[]>(await invoke(IPC_CHANNELS.DB_SNAPSHOTS)).filter(
      ({ kind }) => kind === 'before-restore'
    )
    expect(restoreCopies.map(({ fileName }) => fileName)).toEqual([undone.savedCopy])
    expect(undone.savedCopy).not.toBe(first.savedCopy)
    expect(caseNamesIn(join(userDataPath, 'db-snapshots', undone.savedCopy!))).not.toContain(
      'Replaced by the restore'
    )
  })

  // Review of #2424, S3: a clock set back between two restores stamps the later copy earlier.
  it('undoes the latest restore when the clock went back since the one before', async () => {
    const conn = new Database(dbPath)
    try {
      await createPreMigrationSnapshot(conn, dbPath, LATEST_SCHEMA_VERSION, LATEST_SCHEMA_VERSION)
    } finally {
      conn.close()
    }
    const [{ fileName: update }] = expectOk<DbSnapshot[]>(await invoke(IPC_CHANNELS.DB_SNAPSHOTS))
    vi.useFakeTimers({ toFake: ['Date'] })
    try {
      vi.setSystemTime(new Date('2026-12-02T00:00:00.000Z'))
      expectOk(await invoke(IPC_CHANNELS.DB_RESTORE_SNAPSHOT, { fileName: update }))
      const replaced = expectOk<{ id: string }>(
        await invoke(IPC_CHANNELS.CASES_CREATE, { name: 'Replaced by the second restore' })
      )
      vi.setSystemTime(new Date('2026-12-01T00:00:00.000Z'))
      const second = expectOk<DbRestoreResult>(
        await invoke(IPC_CHANNELS.DB_RESTORE_SNAPSHOT, { fileName: update })
      )
      expect(second.savedCopy).toBe(
        `before-restore-v${LATEST_SCHEMA_VERSION}-2026-12-01T00-00-00-000Z.db`
      )

      // A minute on, so the undo's own copy does not take the name of the copy it restores.
      vi.setSystemTime(new Date('2026-12-01T00:01:00.000Z'))
      expectOk(await invoke(IPC_CHANNELS.DB_RESTORE_SNAPSHOT, { fileName: second.savedCopy }))

      expect(expectOk(await invoke(IPC_CHANNELS.CASES_GET, replaced.id))).toMatchObject({
        name: 'Replaced by the second restore'
      })
    } finally {
      vi.useRealTimers()
    }
  })

  it('restores a database file chosen from the open dialog', async () => {
    const backupPath = join(userDataPath, 'chosen-backup.db')
    showSaveDialog.mockResolvedValueOnce({ canceled: false, filePath: backupPath })
    expectOk(await invoke(IPC_CHANNELS.DB_BACKUP))
    const afterBackup = expectOk<{ id: string }>(
      await invoke(IPC_CHANNELS.CASES_CREATE, { name: 'Recorded after the backup' })
    )

    // The session's jobs are read once the copy is prepared, as the database closes: a job queued
    // while the file was copied is among them (review of #2141, finding 3).
    const copyPrepared: boolean[] = []
    const jobsBefore = [
      {
        jobId: 'queued-during-the-copy',
        batchId: 'batch',
        caseId: afterBackup.id,
        url: 'https://example.com/',
        state: 'queued' as const,
        attempts: 0,
        queuedAt: '2026-11-11T00:00:00.000Z'
      }
    ]
    recaptureService.beginRestore.mockImplementationOnce(() => {
      copyPrepared.push(existsSync(scratchPathFor(dbPath)))
      return jobsBefore
    })
    showOpenDialog.mockResolvedValueOnce({ canceled: false, filePaths: [backupPath] })
    const res = expectOk<DbRestoreResult>(await invoke(IPC_CHANNELS.DB_RESTORE))

    expect(res.restored).toBe(true)
    expect(stopJobsOfMissingPersonas).toHaveBeenCalledWith(
      userDataPath,
      recaptureService.withPersonaStopped
    )
    expect(copyPrepared).toEqual([true])
    expect(recaptureService.finishRestore.mock.calls).toEqual([[jobsBefore]])
    // Re-opened on the other side, and holding the backup rather than the
    // database that was running when it was chosen.
    expectOk(await invoke(IPC_CHANNELS.DB_STATS))
    expect(expectOk(await invoke(IPC_CHANNELS.CASES_GET, afterBackup.id))).toBeUndefined()
    // That database is in the copy the restore saved first (#1740).
    expect(caseNamesIn(join(userDataPath, 'db-snapshots', res.savedCopy!))).toContain(
      'Recorded after the backup'
    )
  })

  // The MCP server's connection (ADR-0038), idle between reads. Without the
  // checkpoint before the close, SQLite replays the replaced database's WAL
  // over the backup and the case created after it survives the restore.
  it('restores a backup while another connection holds the database open', async () => {
    const reader = new Database(dbPath, { readonly: true })
    try {
      reader.prepare('SELECT COUNT(*) FROM cases').get()
      const backupPath = join(userDataPath, 'chosen-backup.db')
      showSaveDialog.mockResolvedValueOnce({ canceled: false, filePath: backupPath })
      expectOk(await invoke(IPC_CHANNELS.DB_BACKUP))
      const afterBackup = expectOk<{ id: string }>(
        await invoke(IPC_CHANNELS.CASES_CREATE, { name: 'Recorded after the backup' })
      )

      showOpenDialog.mockResolvedValueOnce({ canceled: false, filePaths: [backupPath] })
      expect(expectOk<DbRestoreResult>(await invoke(IPC_CHANNELS.DB_RESTORE))).toMatchObject({
        restored: true
      })

      expect(expectOk(await invoke(IPC_CHANNELS.CASES_GET, afterBackup.id))).toBeUndefined()
    } finally {
      reader.close()
    }
  })

  // #1700: the picked file is checked before it can replace anything, and a
  // refusal leaves the database open and as it was.
  it('refuses a zero-length file and keeps the live database', async () => {
    const kept = expectOk<{ id: string }>(await invoke(IPC_CHANNELS.CASES_CREATE, { name: 'Kept' }))
    const empty = join(userDataPath, 'empty.db')
    writeFileSync(empty, '')
    showOpenDialog.mockResolvedValueOnce({ canceled: false, filePaths: [empty] })

    const res = await invoke<{ ok: boolean; code?: string; error?: string }>(
      IPC_CHANNELS.DB_RESTORE
    )

    expect(res.ok).toBe(false)
    expect(res.code).toBe('DB_RESTORE_REJECTED')
    expect(res.error).toBe('The chosen file is not a Birdbrain database. Nothing was changed.')
    expect(expectOk(await invoke(IPC_CHANNELS.CASES_GET, kept.id))).toMatchObject({ name: 'Kept' })
    expect(stopJobsOfMissingPersonas).not.toHaveBeenCalled()
  })

  it('refuses a file that is not a database and leaves the live file a database', async () => {
    const notDb = join(userDataPath, 'notes.db')
    writeFileSync(notDb, 'These are meeting notes, not a database.\n'.repeat(200))
    showOpenDialog.mockResolvedValueOnce({ canceled: false, filePaths: [notDb] })

    const res = await invoke<{ ok: boolean; code?: string; error?: string }>(
      IPC_CHANNELS.DB_RESTORE
    )

    expect(res.ok).toBe(false)
    expect(res.code).toBe('DB_RESTORE_REJECTED')
    expect(readFileSync(dbPath).subarray(0, 16).toString('latin1')).toBe('SQLite format 3\0')
    expectOk(await invoke(IPC_CHANNELS.DB_STATS))
  })

  // Each refusal a real file can provoke through the handler. The live
  // database is checked by a case created before the attempt, which a restore
  // that replaced anything would lose.
  function writeDatabase(path: string, userVersion: number, withCases: boolean): void {
    const conn = new Database(path)
    try {
      conn.exec(withCases ? 'CREATE TABLE cases (id TEXT PRIMARY KEY)' : 'CREATE TABLE t (x)')
      conn.pragma(`user_version = ${userVersion}`)
    } finally {
      conn.close()
    }
  }

  it.each([
    {
      picked: 'a database with no cases table',
      prepare: (path: string) => writeDatabase(path, LATEST_SCHEMA_VERSION, false),
      message: 'The chosen file is not a Birdbrain database.'
    },
    {
      picked: 'a database at schema version 0',
      prepare: (path: string) => writeDatabase(path, 0, true),
      message: 'The chosen file is not a Birdbrain database.'
    },
    {
      picked: 'a database from a newer version',
      prepare: (path: string) => writeDatabase(path, LATEST_SCHEMA_VERSION + 1, true),
      message: 'The chosen file comes from a newer version of Birdbrain.'
    },
    {
      picked: 'a file that is not there',
      prepare: () => undefined,
      message: 'The chosen file could not be found.'
    }
  ])('refuses $picked and keeps the live database', async ({ prepare, message }) => {
    const kept = expectOk<{ id: string }>(await invoke(IPC_CHANNELS.CASES_CREATE, { name: 'Kept' }))
    const picked = join(userDataPath, 'picked.db')
    prepare(picked)
    showOpenDialog.mockResolvedValueOnce({ canceled: false, filePaths: [picked] })

    const res = await invoke<{ ok: boolean; code?: string; error?: string }>(
      IPC_CHANNELS.DB_RESTORE
    )

    expect(res).toMatchObject({ ok: false, code: 'DB_RESTORE_REJECTED' })
    expect(res.error).toBe(`${message} Nothing was changed.`)
    expect(expectOk(await invoke(IPC_CHANNELS.CASES_GET, kept.id))).toMatchObject({ name: 'Kept' })
    expect(getDb().pragma('user_version', { simple: true })).toBe(LATEST_SCHEMA_VERSION)
  })

  it('refuses the live database itself and keeps it open', async () => {
    const kept = expectOk<{ id: string }>(await invoke(IPC_CHANNELS.CASES_CREATE, { name: 'Kept' }))
    showOpenDialog.mockResolvedValueOnce({ canceled: false, filePaths: [dbPath] })

    const res = await invoke<{ ok: boolean; code?: string; error?: string }>(
      IPC_CHANNELS.DB_RESTORE
    )

    expect(res).toMatchObject({ ok: false, code: 'DB_RESTORE_REJECTED' })
    expect(res.error).toBe(
      'The chosen file is the database Birdbrain is already using. Nothing was changed.'
    )
    expect(expectOk(await invoke(IPC_CHANNELS.CASES_GET, kept.id))).toMatchObject({ name: 'Kept' })
  })

  // Every reason, including those no file in this suite provokes: the record
  // makes adding a reason without a message here a compile error.
  const REJECTIONS: Record<Exclude<RestoreRejection, 'in_use'>, true> = {
    in_progress: true,
    not_found: true,
    same_file: true,
    not_a_database: true,
    newer_schema: true,
    source_busy: true,
    copy_failed: true,
    migration_failed: true
  }

  it.each(Object.keys(REJECTIONS) as Array<keyof typeof REJECTIONS>)(
    'reports a %s refusal with no path, ending "Nothing was changed."',
    async (reason) => {
      restoreOutcomes.next.push({ status: 'rejected', reason } satisfies RestoreOutcome)
      showOpenDialog.mockResolvedValueOnce({ canceled: false, filePaths: [dbPath] })

      const res = await invoke<{ ok: boolean; code?: string; error?: string }>(
        IPC_CHANNELS.DB_RESTORE
      )

      expect(res).toMatchObject({ ok: false, code: 'DB_RESTORE_REJECTED' })
      expect(res.error).toMatch(/ Nothing was changed\.$/)
      expect(res.error).not.toMatch(/[/\\]/)
      expect(stopJobsOfMissingPersonas).not.toHaveBeenCalled()
    }
  )

  it('maps an in-use refusal to the existing DB_IN_USE failure', async () => {
    restoreOutcomes.next.push({ status: 'rejected', reason: 'in_use' } satisfies RestoreOutcome)
    showOpenDialog.mockResolvedValueOnce({ canceled: false, filePaths: [dbPath] })

    const res = await invoke<{ ok: boolean; code?: string; error?: string }>(
      IPC_CHANNELS.DB_RESTORE
    )

    expect(res).toMatchObject({ ok: false, code: 'DB_IN_USE' })
    expect(res.error).toContain('Another program is reading the database')
  })

  // The wording of frame 10 of the design for #1740, and the code the renderer picks its title by.
  it.each([
    {
      outcome: { status: 'replace_failed', databaseIntact: true, savedCopy: null },
      code: 'DB_RESTORE_FAILED',
      says: 'The current database is unchanged and still open.',
      // The session's database is open again with its queued jobs, so the queue starts again.
      restarts: 1
    },
    {
      outcome: {
        status: 'replace_failed',
        databaseIntact: false,
        savedCopy: 'before-restore-v48-2026-12-01T10-21-00-000Z.db'
      },
      code: 'DB_RESTORE_UNREADABLE',
      says:
        'Quit Birdbrain. At the next start, the recovery window offers the copy saved before ' +
        'this restore.',
      restarts: 0
    },
    {
      outcome: { status: 'replace_failed', databaseIntact: false, savedCopy: null },
      code: 'DB_RESTORE_UNREADABLE',
      says: 'Quit Birdbrain. At the next start, the recovery window opens.',
      restarts: 0
    },
    {
      outcome: { status: 'copy_not_saved', failure: 'disk-full' },
      code: 'DB_RESTORE_COPY_FAILED',
      says:
        'Birdbrain could not save a copy of the current database first: the disk is full. ' +
        'Nothing was changed.',
      restarts: 0
    },
    {
      outcome: { status: 'copy_not_saved', failure: 'no-permission' },
      code: 'DB_RESTORE_COPY_FAILED',
      says:
        'Birdbrain could not save a copy of the current database first: Birdbrain does not ' +
        'have permission. Nothing was changed.',
      restarts: 0
    },
    {
      outcome: { status: 'copy_not_saved', failure: 'unknown' },
      code: 'DB_RESTORE_COPY_FAILED',
      says: 'Birdbrain could not save a copy of the current database first. Nothing was changed.',
      restarts: 0
    },
    {
      // #2431: only for a restore that replaced nothing, so the text claims no restore.
      outcome: { status: 'reopen_failed', replaced: false },
      code: 'DB_REOPEN_FAILED',
      says: 'The current database was not replaced, but it could not be opened. Restart Birdbrain.',
      restarts: 0
    }
  ] satisfies Array<{ outcome: RestoreOutcome; code: string; says: string; restarts: number }>)(
    'maps a $outcome.status outcome to $code',
    async ({ outcome, code, says, restarts }) => {
      restoreOutcomes.next.push(outcome)
      showOpenDialog.mockResolvedValueOnce({ canceled: false, filePaths: [dbPath] })

      const res = await invoke<{ ok: boolean; code?: string; error?: string }>(
        IPC_CHANNELS.DB_RESTORE
      )

      expect(res).toMatchObject({ ok: false, code })
      expect(res.error).toBe(says)
      expect(res.error).not.toContain(userDataPath)
      expect(stopJobsOfMissingPersonas).not.toHaveBeenCalled()
      expect(recaptureService.finishRestore).not.toHaveBeenCalled()
      expect(recaptureService.restartQueue).toHaveBeenCalledTimes(restarts)
    }
  )

  // After a restore that left the file unreadable the app runs on with no database open (review
  // of #2141, second verdict, finding 1). Both handlers read the session's jobs through the
  // repository's real read here, which the service's `beginRestore` is. With nothing open there
  // is nothing to copy first, so neither saves a before-restore copy.
  it('restores a chosen file with no database open', async () => {
    const backupPath = join(userDataPath, 'chosen-backup.db')
    showSaveDialog.mockResolvedValueOnce({ canceled: false, filePath: backupPath })
    expectOk(await invoke(IPC_CHANNELS.DB_BACKUP))
    recaptureService.beginRestore.mockImplementationOnce(() => listActiveJobs())
    closeDatabase()

    showOpenDialog.mockResolvedValueOnce({ canceled: false, filePaths: [backupPath] })
    const res = expectOk<DbRestoreResult>(await invoke(IPC_CHANNELS.DB_RESTORE))

    expect(res).toEqual({ restored: true, savedCopy: null })
    expect(recaptureService.finishRestore.mock.calls).toEqual([[[]]])
    expect(recaptureService.restartQueue).not.toHaveBeenCalled()
    expectOk(await invoke(IPC_CHANNELS.DB_STATS))
    expect(readdirSync(userDataPath).filter((f) => f.startsWith('birdbrain.db.'))).toEqual([])
    expect(expectOk<DbSnapshot[]>(await invoke(IPC_CHANNELS.DB_SNAPSHOTS))).toEqual([])
  })

  it('restores a snapshot with no database open', async () => {
    const conn = new Database(dbPath)
    try {
      await createPreMigrationSnapshot(conn, dbPath, LATEST_SCHEMA_VERSION, LATEST_SCHEMA_VERSION)
    } finally {
      conn.close()
    }
    const [{ fileName }] = expectOk<Array<{ fileName: string }>>(
      await invoke(IPC_CHANNELS.DB_SNAPSHOTS)
    )
    recaptureService.beginRestore.mockImplementationOnce(() => listActiveJobs())
    closeDatabase()

    const res = expectOk<DbRestoreResult>(
      await invoke(IPC_CHANNELS.DB_RESTORE_SNAPSHOT, { fileName })
    )

    expect(res).toEqual({ restored: true, savedCopy: null })
    expect(recaptureService.finishRestore.mock.calls).toEqual([[[]]])
    expectOk(await invoke(IPC_CHANNELS.DB_STATS))
    expect(
      expectOk<DbSnapshot[]>(await invoke(IPC_CHANNELS.DB_SNAPSHOTS)).map(({ kind }) => kind)
    ).toEqual(['pre-migration'])
  })

  // #1740: no copy, no restore. The database stays open, holding what it held. A read-only folder
  // stops the copy for any user but root, and does nothing on Windows.
  it.skipIf(process.platform === 'win32' || process.getuid?.() === 0)(
    'refuses a snapshot restore when the copy cannot be saved, before anything is closed',
    async () => {
      const conn = new Database(dbPath)
      try {
        await createPreMigrationSnapshot(conn, dbPath, LATEST_SCHEMA_VERSION, LATEST_SCHEMA_VERSION)
      } finally {
        conn.close()
      }
      const [{ fileName }] = expectOk<DbSnapshot[]>(await invoke(IPC_CHANNELS.DB_SNAPSHOTS))
      const kept = expectOk<{ id: string }>(
        await invoke(IPC_CHANNELS.CASES_CREATE, { name: 'Kept' })
      )
      const snapshotDir = join(userDataPath, 'db-snapshots')
      chmodSync(snapshotDir, 0o555)
      let res: { ok: boolean; code?: string; error?: string }
      try {
        res = await invoke(IPC_CHANNELS.DB_RESTORE_SNAPSHOT, { fileName })
      } finally {
        chmodSync(snapshotDir, 0o755)
      }

      expect(res).toMatchObject({ ok: false, code: 'DB_RESTORE_COPY_FAILED' })
      expect(res.error).toBe(
        'Birdbrain could not save a copy of the current database first: Birdbrain does not have ' +
          'permission. Nothing was changed.'
      )
      expect(expectOk(await invoke(IPC_CHANNELS.CASES_GET, kept.id))).toMatchObject({
        name: 'Kept'
      })
      expect(readdirSync(snapshotDir)).toEqual([fileName])
      expect(recaptureService.beginRestore).not.toHaveBeenCalled()
    }
  )

  // Review of #2424, S1. The in-use check folds the write-ahead log into the main file before the
  // copy is tried, as it did before #1740, so the main file's bytes change and no write is lost.
  it.skipIf(process.platform === 'win32' || process.getuid?.() === 0)(
    'refuses a snapshot restore when the copy cannot be saved with writes still in the write-ahead log, losing none',
    async () => {
      const conn = new Database(dbPath)
      try {
        await createPreMigrationSnapshot(conn, dbPath, LATEST_SCHEMA_VERSION, LATEST_SCHEMA_VERSION)
      } finally {
        conn.close()
      }
      const [{ fileName }] = expectOk<DbSnapshot[]>(await invoke(IPC_CHANNELS.DB_SNAPSHOTS))
      const kept = expectOk<{ id: string }>(
        await invoke(IPC_CHANNELS.CASES_CREATE, { name: 'Kept' })
      )
      const logged = await createCaseOnlyInTheLog('Only in the write-ahead log')
      const snapshotDir = join(userDataPath, 'db-snapshots')
      chmodSync(snapshotDir, 0o555)
      let res: { ok: boolean; code?: string }
      try {
        res = await invoke(IPC_CHANNELS.DB_RESTORE_SNAPSHOT, { fileName })
      } finally {
        chmodSync(snapshotDir, 0o755)
      }

      expect(res).toMatchObject({ ok: false, code: 'DB_RESTORE_COPY_FAILED' })
      expectOk(await invoke(IPC_CHANNELS.DB_STATS))
      expect(expectOk(await invoke(IPC_CHANNELS.CASES_GET, kept.id))).toMatchObject({
        name: 'Kept'
      })
      // Not in the snapshot, so still being here means nothing replaced the database.
      expect(expectOk(await invoke(IPC_CHANNELS.CASES_GET, logged.id))).toMatchObject({
        name: 'Only in the write-ahead log'
      })
      expect(statSync(`${dbPath}-wal`).size).toBe(0)
      expect(caseNamesInMainFile()).toContain('Only in the write-ahead log')
      expect(readdirSync(snapshotDir)).toEqual([fileName])
      expect(recaptureService.beginRestore).not.toHaveBeenCalled()
    }
  )

  it('keeps the copy it saved when a snapshot restore leaves the file unreadable', async () => {
    const conn = new Database(dbPath)
    try {
      await createPreMigrationSnapshot(conn, dbPath, LATEST_SCHEMA_VERSION, LATEST_SCHEMA_VERSION)
    } finally {
      conn.close()
    }
    const [{ fileName }] = expectOk<DbSnapshot[]>(await invoke(IPC_CHANNELS.DB_SNAPSHOTS))
    expectOk(await invoke(IPC_CHANNELS.CASES_CREATE, { name: 'Only in the saved copy' }))
    snapshotRestoreHook.replace = (path) => {
      truncateSync(path, 0)
      throw new Error('the rename failed part-way')
    }

    const res = await invoke<{ ok: boolean; code?: string; error?: string }>(
      IPC_CHANNELS.DB_RESTORE_SNAPSHOT,
      { fileName }
    )

    expect(res).toMatchObject({ ok: false, code: 'DB_RESTORE_UNREADABLE' })
    expect(res.error).toBe(
      'Quit Birdbrain. At the next start, the recovery window offers the copy saved before ' +
        'this restore.'
    )
    const saved = listSnapshots(dbPath).find(({ kind }) => kind === 'before-restore')
    expect(caseNamesIn(join(userDataPath, 'db-snapshots', saved!.fileName))).toContain(
      'Only in the saved copy'
    )
    // Nothing migrated the empty file forward.
    expect(statSync(dbPath).size).toBe(0)
  })

  it('quits the app for the dialog a restore that left the file unreadable shows', async () => {
    expectOk(await invoke(IPC_CHANNELS.DB_QUIT))
    expect(quitApp).toHaveBeenCalledOnce()
  })

  it('refuses both restores while another connection is mid-read, keeping the database', async () => {
    const conn = new Database(dbPath)
    try {
      await createPreMigrationSnapshot(conn, dbPath, LATEST_SCHEMA_VERSION, LATEST_SCHEMA_VERSION)
    } finally {
      conn.close()
    }
    const [{ fileName }] = expectOk<Array<{ fileName: string }>>(
      await invoke(IPC_CHANNELS.DB_SNAPSHOTS)
    )
    const kept = expectOk<{ id: string }>(
      await invoke(IPC_CHANNELS.CASES_CREATE, { name: 'Still here' })
    )
    // Not waited on: the app's five-second busy timeout would only delay the refusal.
    getDb().pragma('busy_timeout = 0')
    const reader = new Database(dbPath, { readonly: true })
    try {
      reader.exec('BEGIN')
      reader.prepare('SELECT COUNT(*) FROM cases').get()

      showOpenDialog.mockResolvedValueOnce({ canceled: false, filePaths: [dbPath] })
      const fromFile = await invoke<{ ok: boolean; code?: string; error?: string }>(
        IPC_CHANNELS.DB_RESTORE
      )
      const fromSnapshot = await invoke<{ ok: boolean; code?: string }>(
        IPC_CHANNELS.DB_RESTORE_SNAPSHOT,
        { fileName }
      )

      expect(fromFile).toMatchObject({ ok: false, code: 'DB_IN_USE' })
      expect(fromFile.error).toContain('Another program is reading the database')
      expect(fromSnapshot).toMatchObject({ ok: false, code: 'DB_IN_USE' })
      expect(expectOk(await invoke(IPC_CHANNELS.CASES_GET, kept.id))).toMatchObject({
        name: 'Still here'
      })
    } finally {
      reader.exec('COMMIT')
      reader.close()
    }
  })

  it('reports a failed snapshot restore without the filesystem error behind it', async () => {
    const conn = new Database(dbPath)
    try {
      await createPreMigrationSnapshot(conn, dbPath, LATEST_SCHEMA_VERSION, LATEST_SCHEMA_VERSION)
    } finally {
      conn.close()
    }
    const listed = expectOk<Array<{ fileName: string }>>(await invoke(IPC_CHANNELS.DB_SNAPSHOTS))
    // Truncated after the handler's own resolve would have passed: the restore
    // itself rejects it, which is the failure path this exercises.
    truncateSync(join(userDataPath, 'db-snapshots', listed[0].fileName), 24576)

    const res = await invoke<{ ok: boolean; error?: string; code?: string }>(
      IPC_CHANNELS.DB_RESTORE_SNAPSHOT,
      { fileName: listed[0].fileName }
    )

    expect(res.ok).toBe(false)
    expect(res.code).toBe('DB_RESTORE_FAILED')
    // A fixed message: the underlying copyFileSync/rmSync errors name absolute
    // paths, and `handle()` passes anything that is not an IpcFailure straight
    // through to the renderer.
    expect(res.error).toBe('The current database is unchanged and still open.')
    // The database is back — the restore stopped before it moved anything.
    expectOk(await invoke(IPC_CHANNELS.DB_STATS))
    // The copy saved for this attempt is gone again: it holds what is still open.
    expect(listSnapshots(dbPath).map(({ kind }) => kind)).toEqual(['pre-migration'])
    // It holds this session's jobs, which the startup pass would hold or mark interrupted.
    expect(recaptureService.finishRestore).not.toHaveBeenCalled()
    // Its queue starts again instead: the close may have stopped it with jobs still queued.
    expect(recaptureService.restartQueue).toHaveBeenCalledTimes(1)
  })

  it('does not migrate a truncated database forward when the restore failed', async () => {
    const conn = new Database(dbPath)
    try {
      await createPreMigrationSnapshot(conn, dbPath, LATEST_SCHEMA_VERSION, LATEST_SCHEMA_VERSION)
    } finally {
      conn.close()
    }
    const listed = expectOk<Array<{ fileName: string }>>(await invoke(IPC_CHANNELS.DB_SNAPSHOTS))
    // A snapshot the restore will reject, so the handler reaches its failure
    // path with `restoreErr` set.
    truncateSync(join(userDataPath, 'db-snapshots', listed[0].fileName), 24576)

    // And the state the guard exists for: the file the restore was writing
    // over is no longer a database. Produced directly here, because the staged
    // copy means the restore itself can no longer leave one behind — the guard
    // is what stops that from being the only thing standing between a failed
    // restore and a migrated empty database.
    closeDatabase()
    truncateSync(dbPath, 0)

    const res = await invoke<{ ok: boolean; error?: string; code?: string }>(
      IPC_CHANNELS.DB_RESTORE_SNAPSHOT,
      { fileName: listed[0].fileName }
    )

    expect(res.ok).toBe(false)
    expect(res.code).toBe('DB_RESTORE_UNREADABLE')
    // No database was open, so this restore saved no copy for the message to name.
    expect(res.error).toBe('Quit Birdbrain. At the next start, the recovery window opens.')
    // The whole point: nothing migrated the empty file forward. A fresh schema
    // written here would leave the operator with a healthy-looking, empty
    // database and only a "could not be restored" message to explain it (#428).
    expect(statSync(dbPath).size).toBe(0)
    await expect(invoke(IPC_CHANNELS.DB_STATS)).rejects.toThrow('Database not initialized')
  })

  // #2403. A zero-length file is refused before the check opens anything. One cut to its first
  // page reaches the replica the check opens, and is refused there.
  it('does not migrate a database cut to its first page forward when the restore failed', async () => {
    const conn = new Database(dbPath)
    try {
      await createPreMigrationSnapshot(conn, dbPath, LATEST_SCHEMA_VERSION, LATEST_SCHEMA_VERSION)
    } finally {
      conn.close()
    }
    const listed = expectOk<Array<{ fileName: string }>>(await invoke(IPC_CHANNELS.DB_SNAPSHOTS))
    truncateSync(join(userDataPath, 'db-snapshots', listed[0].fileName), 24576)
    closeDatabase()
    truncateSync(dbPath, 4096)

    const res = await invoke<{ ok: boolean; error?: string; code?: string }>(
      IPC_CHANNELS.DB_RESTORE_SNAPSHOT,
      { fileName: listed[0].fileName }
    )

    expect(res.ok).toBe(false)
    expect(res.code).toBe('DB_RESTORE_UNREADABLE')
    expect(statSync(dbPath).size).toBe(4096)
    await expect(invoke(IPC_CHANNELS.DB_STATS)).rejects.toThrow('Database not initialized')
  })

  it('reports a re-open failure as such when the restored snapshot cannot be migrated', async () => {
    // A snapshot that restores cleanly and then cannot be brought forward: it
    // reports schema v26, so the v27 block runs against it, and it has no
    // notes table for that block to alter.
    const fileName = 'pre-migration-v26-to-v27-2026-01-01T00-00-00-000Z.db'
    const snapshotDir = join(userDataPath, 'db-snapshots')
    mkdirSync(snapshotDir, { recursive: true })
    const broken = new Database(join(snapshotDir, fileName))
    try {
      broken.exec(`CREATE TABLE cases (id TEXT PRIMARY KEY)`)
      broken.pragma('user_version = 26')
    } finally {
      broken.close()
    }

    const replaced = expectOk<{ id: string }>(
      await invoke(IPC_CHANNELS.CASES_CREATE, { name: 'Replaced by the restore' })
    )

    const res = expectOk<DbRestoreNotOpenedResult>(
      await invoke(IPC_CHANNELS.DB_RESTORE_SNAPSHOT, { fileName })
    )

    // Named as a failed open, not a failed restore: the restore worked, and every later read in
    // this session fails until another restore opens a database.
    expect(res).toMatchObject({ restored: true, openFailed: true })
    await expect(invoke(IPC_CHANNELS.DB_STATS)).rejects.toThrow('Database not initialized')

    // Undo restore, from the copy the result names (#2431).
    expect(
      expectOk(await invoke(IPC_CHANNELS.DB_RESTORE_SNAPSHOT, { fileName: res.savedCopy }))
    ).toEqual({ restored: true, savedCopy: null })
    expect(expectOk(await invoke(IPC_CHANNELS.CASES_GET, replaced.id))).toMatchObject({
      name: 'Replaced by the restore'
    })
  })

  // #2431: the file was replaced and the open that follows fails, for a chosen file and a listed
  // copy. Each `prepare` saves a copy of the database as it is and returns the restore of it.
  describe.each([
    {
      source: 'a chosen file',
      prepare: async () => {
        const backupPath = join(userDataPath, 'chosen-backup.db')
        showSaveDialog.mockResolvedValueOnce({ canceled: false, filePath: backupPath })
        expectOk(await invoke(IPC_CHANNELS.DB_BACKUP))
        return () => {
          showOpenDialog.mockResolvedValueOnce({ canceled: false, filePaths: [backupPath] })
          return invoke<{ ok: boolean; data?: unknown; error?: string }>(IPC_CHANNELS.DB_RESTORE)
        }
      }
    },
    {
      source: 'a listed copy',
      prepare: async () => {
        const conn = new Database(dbPath)
        try {
          await createPreMigrationSnapshot(
            conn,
            dbPath,
            LATEST_SCHEMA_VERSION,
            LATEST_SCHEMA_VERSION
          )
        } finally {
          conn.close()
        }
        const [{ fileName }] = expectOk<DbSnapshot[]>(await invoke(IPC_CHANNELS.DB_SNAPSHOTS))
        return () =>
          invoke<{ ok: boolean; data?: unknown; error?: string }>(
            IPC_CHANNELS.DB_RESTORE_SNAPSHOT,
            { fileName }
          )
      }
    }
  ])('a restore of $source whose database cannot be opened', ({ prepare }) => {
    it('names the copy it saved, and restoring that copy opens the database again', async () => {
      const restore = await prepare()
      const replaced = expectOk<{ id: string }>(
        await invoke(IPC_CHANNELS.CASES_CREATE, { name: 'Replaced by the restore' })
      )
      databaseOpenHook.failNext = true

      const res = expectOk(await restore()) as DbRestoreNotOpenedResult

      const saved = listSnapshots(dbPath).find(({ kind }) => kind === 'before-restore')
      expect(saved).toBeDefined()
      expect(res).toEqual({ restored: true, openFailed: true, savedCopy: saved!.fileName })
      expect(expectOk(await invoke(IPC_CHANNELS.DB_IS_OPEN))).toBe(false)
      // There is no database to read jobs or Personas from.
      expect(recaptureService.finishRestore).not.toHaveBeenCalled()
      expect(recaptureService.restartQueue).not.toHaveBeenCalled()
      expect(stopJobsOfMissingPersonas).not.toHaveBeenCalled()

      expect(
        expectOk(await invoke(IPC_CHANNELS.DB_RESTORE_SNAPSHOT, { fileName: res.savedCopy }))
      ).toEqual({ restored: true, savedCopy: null })
      expect(expectOk(await invoke(IPC_CHANNELS.DB_IS_OPEN))).toBe(true)
      expect(expectOk(await invoke(IPC_CHANNELS.CASES_GET, replaced.id))).toMatchObject({
        name: 'Replaced by the restore'
      })
    })

    it('names no copy when it saved none, though an earlier restore left one', async () => {
      const restore = await prepare()
      expectOk(await restore())
      const before = listSnapshots(dbPath).filter(({ kind }) => kind === 'before-restore')
      expect(before).toHaveLength(1)
      closeDatabase()
      databaseOpenHook.failNext = true

      expect(expectOk(await restore())).toEqual({
        restored: true,
        openFailed: true,
        savedCopy: null
      })
      expect(listSnapshots(dbPath).filter(({ kind }) => kind === 'before-restore')).toEqual(before)
    })
  })

  it('reports no restore when a listed copy replaced nothing and the database will not open', async () => {
    const conn = new Database(dbPath)
    try {
      await createPreMigrationSnapshot(conn, dbPath, LATEST_SCHEMA_VERSION, LATEST_SCHEMA_VERSION)
    } finally {
      conn.close()
    }
    const [{ fileName }] = expectOk<DbSnapshot[]>(await invoke(IPC_CHANNELS.DB_SNAPSHOTS))
    snapshotRestoreHook.replace = () => {
      throw new Error('the copy could not be staged')
    }
    databaseOpenHook.failNext = true

    const res = await invoke<{ ok: boolean; error?: string; code?: string }>(
      IPC_CHANNELS.DB_RESTORE_SNAPSHOT,
      { fileName }
    )

    expect(res).toMatchObject({ ok: false, code: 'DB_REOPEN_FAILED' })
    expect(res.error).toBe(
      'The current database was not replaced, but it could not be opened. Restart Birdbrain.'
    )
  })

  it('rejects a snapshot restore for a filename that is not a snapshot', async () => {
    const res = await invoke<{ ok: boolean; code?: string }>(IPC_CHANNELS.DB_RESTORE_SNAPSHOT, {
      fileName: '../birdbrain.db'
    })
    expect(res.ok).toBe(false)
    expect(res.code).toBe('NOT_FOUND')
    // The rejection happens before the connection is closed.
    expectOk(await invoke(IPC_CHANNELS.DB_STATS))
  })
})

describe('ipcHandlers — recapture cross-channel isolation', () => {
  // The delete, favorite and tag channels share the batch payload and never read the field.
  it('a Persona id on captures:deleteMany or a tag channel changes nothing', async () => {
    const tag = expectOk<{ id: string }>(
      await invoke(IPC_CHANNELS.TAGS_CREATE, { name: 'persona-field', color: '#112233' })
    )
    const withPersona = { caseId, captureIds: [captureId], personaId: 'persona-1' }
    const tagged = expectOk(
      await invoke(IPC_CHANNELS.TAGS_ADD_TO_CAPTURES, { ...withPersona, tagId: tag.id })
    )
    expect(tagged).toEqual(
      expectOk(
        await invoke(IPC_CHANNELS.TAGS_ADD_TO_CAPTURES, {
          caseId,
          captureIds: [captureId],
          tagId: tag.id
        })
      )
    )
    const deleted = expectOk<{ outcomes: unknown[] }>(
      await invoke(IPC_CHANNELS.CAPTURES_DELETE_MANY, withPersona)
    )
    expect(deleted.outcomes).toHaveLength(1)
    expect(captureRepo.getCapture(captureId)).toBeUndefined()
    expect(recaptureService.enqueue).not.toHaveBeenCalled()
    expect(recaptureService.withPersonaStopped).not.toHaveBeenCalled()
  })
})

describe('ipcHandlers — diagnostics logging', () => {
  // The module-level logger singleton is inert (returns '' and does nothing)
  // until initLogger runs, so this block owns its own init/dispose around the
  // real logger rather than mocking it — the point of these tests is that the
  // handler's re-validation actually reaches disk correctly.
  beforeEach(() => {
    initLogger(userDataPath, 'renderer-test-session')
  })

  afterEach(() => {
    disposeLogger()
  })

  it('records a valid renderer entry under source "renderer" and returns its correlation id', async () => {
    const id = expectOk<string>(
      await invoke(IPC_CHANNELS.DIAGNOSTICS_LOG, {
        level: 'error',
        code: 'query.failed',
        context: { domain: 'cases' }
      })
    )
    expect(id).toMatch(/^[0-9a-f]{16}$/)

    flushLogger()
    const [entry] = readRecentEntries(1)
    expect(entry.source).toBe('renderer')
    expect(entry.level).toBe('error')
    expect(entry.code).toBe('query.failed')
    expect(entry.context).toEqual({ domain: 'cases' })
    expect(entry.id).toBe(id)
  })

  it('clamps an unrecognised level to info', async () => {
    await invoke(IPC_CHANNELS.DIAGNOSTICS_LOG, { level: 'debug', code: 'query.failed' })
    flushLogger()
    expect(readRecentEntries(1)[0].level).toBe('info')
  })

  it('drops the entry when the code is not a recognised LogCode', async () => {
    const id = expectOk<string>(
      await invoke(IPC_CHANNELS.DIAGNOSTICS_LOG, { level: 'error', code: 'not.a.real.code' })
    )
    expect(id).toBe('')
    flushLogger()
    expect(readRecentEntries(1)).toEqual([])
  })

  it('drops the entry when the payload is missing entirely', async () => {
    const id = expectOk<string>(await invoke(IPC_CHANNELS.DIAGNOSTICS_LOG, undefined))
    expect(id).toBe('')
  })

  it('re-validates context per-key, dropping a case name sent under caseId', async () => {
    // 'OperationBlackbird' passes the generic ident() rule but fails caseId's
    // uuid format — the exact leak this handler exists to close (see
    // logSafe.test.ts for context()'s own dev/packaged behaviour). In this
    // dev-mode test environment (electron.app.isPackaged is mocked false
    // above), logSafe's context() throws on that rejection, and the handler
    // must catch it and drop the WHOLE context rather than propagate the
    // throw or silently coerce the value.
    await invoke(IPC_CHANNELS.DIAGNOSTICS_LOG, {
      level: 'info',
      code: 'query.failed',
      context: { caseId: 'OperationBlackbird' }
    })
    flushLogger()
    // The offending key is dropped, not coerced or passed through — the
    // resulting context is empty rather than containing a case name.
    expect(readRecentEntries(1)[0].context).toEqual({})
  })

  it('records a validated error name, never a raw string, for a recognised ERROR_NAMES member', async () => {
    await invoke(IPC_CHANNELS.DIAGNOSTICS_LOG, {
      level: 'error',
      code: 'query.failed',
      error: 'TypeError'
    })
    flushLogger()
    expect(readRecentEntries(1)[0].error).toEqual({ name: 'TypeError', code: null, stack: null })
  })

  it('maps an unrecognised error name to UnknownError rather than passing it through', async () => {
    await invoke(IPC_CHANNELS.DIAGNOSTICS_LOG, {
      level: 'error',
      code: 'query.failed',
      error: 'CaseNameLookingError'
    })
    flushLogger()
    expect(readRecentEntries(1)[0].error?.name).toBe('UnknownError')
  })

  it('omits the error field when no error is given', async () => {
    await invoke(IPC_CHANNELS.DIAGNOSTICS_LOG, { level: 'info', code: 'query.failed' })
    flushLogger()
    expect(readRecentEntries(1)[0].error).toBeUndefined()
  })

  it('diagnostics:recent reads back the tail of the durable log', async () => {
    await invoke(IPC_CHANNELS.DIAGNOSTICS_LOG, { level: 'info', code: 'query.failed' })
    await invoke(IPC_CHANNELS.DIAGNOSTICS_LOG, { level: 'info', code: 'mutation.failed' })
    const entries = expectOk<LogEntry[]>(await invoke(IPC_CHANNELS.DIAGNOSTICS_RECENT, 50))
    expect(entries).toHaveLength(2)
  })

  it('diagnostics:recent clamps an out-of-range or non-numeric limit to the default', async () => {
    for (let i = 0; i < 3; i++) {
      await invoke(IPC_CHANNELS.DIAGNOSTICS_LOG, { level: 'info', code: 'query.failed' })
    }
    const viaNegativeLimit = expectOk<LogEntry[]>(await invoke(IPC_CHANNELS.DIAGNOSTICS_RECENT, -5))
    expect(viaNegativeLimit).toHaveLength(3)
    const viaStringLimit = expectOk<LogEntry[]>(
      await invoke(IPC_CHANNELS.DIAGNOSTICS_RECENT, 'not-a-number')
    )
    expect(viaStringLimit).toHaveLength(3)
  })

  it('exports only current and rotated logs, including buffered entries', async () => {
    const target = join(userDataPath, 'logs.zip')
    const logDir = join(userDataPath, 'logs')
    mkdirSync(logDir, { recursive: true })
    writeFileSync(join(logDir, 'birdbrain.log.1'), 'rotated-log-fixture')
    writeFileSync(join(logDir, 'settings.json'), 'private-settings-fixture')
    await invoke(IPC_CHANNELS.DIAGNOSTICS_LOG, { level: 'info', code: 'query.failed' })
    showSaveDialog.mockResolvedValueOnce({ canceled: false, filePath: target })

    expect(expectOk(await invoke(IPC_CHANNELS.DIAGNOSTICS_EXPORT_LOGS))).toEqual({ path: target })
    const exported = readStoredZip(readFileSync(target))
    expect([...exported.keys()].sort()).toEqual(['birdbrain.log', 'birdbrain.log.1'])
    expect(exported.get('birdbrain.log')?.toString()).toContain('query.failed')
    expect(exported.get('birdbrain.log.1')?.toString()).toBe('rotated-log-fixture')
    expect(showItemInFolder).toHaveBeenCalledWith(target)
  })

  it('cancels log export without writing or revealing a file', async () => {
    const target = join(userDataPath, 'cancelled-logs.zip')
    showSaveDialog.mockResolvedValueOnce({ canceled: true, filePath: target })
    expect(expectOk(await invoke(IPC_CHANNELS.DIAGNOSTICS_EXPORT_LOGS))).toBeNull()
    expect(existsSync(target)).toBe(false)
    expect(showItemInFolder).not.toHaveBeenCalled()
  })

  it('returns the database integrity check over its dedicated channel', async () => {
    expect(expectOk(await invoke(IPC_CHANNELS.DB_INTEGRITY_CHECK))).toEqual({
      ok: true,
      issues: []
    })
  })

  it('diagnostics:revealLog reveals the current log file via the shell', async () => {
    await invoke(IPC_CHANNELS.DIAGNOSTICS_LOG, { level: 'info', code: 'query.failed' })
    expectOk(await invoke(IPC_CHANNELS.DIAGNOSTICS_REVEAL_LOG))
    expect(showItemInFolder).toHaveBeenCalledWith(getLogPath())
  })

  // #363: the storage root is opened on its own channel and never registered
  // on the reveal allowlist. The renderer supplies no path; main reads the live
  // root, so the outcome cannot depend on export history or on a boot-time
  // registration going stale.
  it('diagnostics:openStorageRoot opens the live storage root without a caller-supplied path', async () => {
    const root = storage.getStorageRoot()
    openPath.mockResolvedValueOnce('')
    expectOk(await invoke(IPC_CHANNELS.DIAGNOSTICS_OPEN_STORAGE_ROOT))
    expect(openPath).toHaveBeenCalledWith(root)
    // The same root is still refused on the generic channel: no allowlist entry
    // was created as a side effect, so the #C12 guard is untouched.
    const generic = await invoke<{ ok: boolean; code?: string }>(IPC_CHANNELS.SHELL_OPEN_PATH, root)
    expect(generic.ok).toBe(false)
    expect(generic.code).toBe('FORBIDDEN_PATH')
  })

  it('diagnostics:openStorageRoot still works after the reveal allowlist has fully cycled', async () => {
    // Exceed MAX_REVEALABLE_PATHS so every allowlist entry that existed at boot
    // would have been evicted. A boot-time registration would fail here.
    for (let i = 0; i < 70; i++) {
      showSaveDialog.mockResolvedValueOnce({
        canceled: false,
        filePath: join(userDataPath, `cycle-${i}.zip`)
      })
      expectOk(await invoke(IPC_CHANNELS.EXPORT_GENERATE, caseId, { format: 'zip' }))
    }
    openPath.mockClear()
    openPath.mockResolvedValueOnce('')
    expectOk(await invoke(IPC_CHANNELS.DIAGNOSTICS_OPEN_STORAGE_ROOT))
    expect(openPath).toHaveBeenCalledWith(storage.getStorageRoot())
  })

  it('diagnostics:openStorageRoot follows a storage root changed after boot', async () => {
    const moved = join(userDataPath, 'captures-moved')
    storage.initStorage(moved)
    openPath.mockResolvedValueOnce('')
    expectOk(await invoke(IPC_CHANNELS.DIAGNOSTICS_OPEN_STORAGE_ROOT))
    expect(openPath).toHaveBeenCalledWith(moved)
    expect(openPath).not.toHaveBeenCalledWith(join(userDataPath, 'captures'))
  })

  it('diagnostics:openStorageRoot keeps its failure modes distinguishable', async () => {
    const missing = join(userDataPath, 'captures-gone')
    storage.initStorage(missing)
    rmSync(missing, { recursive: true, force: true })
    const gone = await invoke<{ ok: boolean; error?: string; code?: string }>(
      IPC_CHANNELS.DIAGNOSTICS_OPEN_STORAGE_ROOT
    )
    expect(gone.ok).toBe(false)
    expect(gone.code).toBe('NOT_FOUND')
    expect(gone.error).not.toMatch(/not permitted/i)
    expect(openPath).not.toHaveBeenCalled()

    storage.initStorage(join(userDataPath, 'captures'))
    openPath.mockResolvedValueOnce('No application is registered for this file type')
    const refused = await invoke<{ ok: boolean; error?: string; code?: string }>(
      IPC_CHANNELS.DIAGNOSTICS_OPEN_STORAGE_ROOT
    )
    expect(refused.ok).toBe(false)
    expect(refused.code).toBe('OPEN_PATH_FAILED')
    expect(refused.error).toBe('No application is registered for this file type')

    const rootSpy = vi.spyOn(storage, 'getStorageRoot').mockImplementation(() => {
      throw new Error('Storage not initialized')
    })
    try {
      const uninit = await invoke<{ ok: boolean; error?: string; code?: string }>(
        IPC_CHANNELS.DIAGNOSTICS_OPEN_STORAGE_ROOT
      )
      expect(uninit.ok).toBe(false)
      expect(uninit.code).toBe('STORAGE_NOT_INITIALISED')
    } finally {
      rootSpy.mockRestore()
    }
  })

  it('diagnostics:lastSession reports null when no unclean session is on record', async () => {
    const result = expectOk<SessionRecord | null>(
      await invoke(IPC_CHANNELS.DIAGNOSTICS_LAST_SESSION)
    )
    expect(result).toBeNull()
  })

  it('diagnostics:lastSession surfaces a crashed prior session recorded in the log dir', async () => {
    // The log dir is created lazily on first flush, not by initLogger itself —
    // write and flush an entry first so it exists to hold sessions.json.
    await invoke(IPC_CHANNELS.DIAGNOSTICS_LOG, { level: 'info', code: 'query.failed' })
    flushLogger()

    const record = {
      sessionId: 'aaaa1111-bbbb-2222-cccc-333344445555',
      startedAt: '2026-01-01T00:00:00.000Z',
      endedAt: null,
      version: '1.0.0',
      platform: 'win32',
      installFormat: 'nsis',
      cleanExit: false,
      crashed: true
    }
    writeFileSync(join(getLogDir(), 'sessions.json'), JSON.stringify([record]))

    const result = expectOk<{ sessionId: string } | null>(
      await invoke(IPC_CHANNELS.DIAGNOSTICS_LAST_SESSION)
    )
    expect(result?.sessionId).toBe(record.sessionId)
  })
})

describe('ipcHandlers — diagnostics create report', () => {
  // Reuses the real logger/db/installation-id services already initialised in
  // the outer beforeEach, the same way the diagnostics-logging block above
  // does — the point of this test is that the handler actually reaches disk.
  beforeEach(() => {
    initLogger(userDataPath, 'report-test-session')
  })

  afterEach(() => {
    disposeLogger()
  })

  it('writes the bundle to the chosen path, reveals it, and returns that path', async () => {
    const target = join(userDataPath, 'report.zip')
    showSaveDialog.mockResolvedValueOnce({ canceled: false, filePath: target })

    const result = expectOk<BugReportResult | null>(
      await invoke(IPC_CHANNELS.DIAGNOSTICS_CREATE_REPORT, {
        whatYouDid: 'Captured a page',
        whatYouExpected: 'It saves',
        whatHappened: 'Nothing happened'
      })
    )

    expect(result?.path).toBe(target)
    expect(existsSync(target)).toBe(true)
    expect(showItemInFolder).toHaveBeenCalledWith(target)
  })

  it('returns null and writes nothing when the save dialog is cancelled', async () => {
    showSaveDialog.mockResolvedValueOnce({ canceled: true, filePath: undefined })

    const result = expectOk<BugReportResult | null>(
      await invoke(IPC_CHANNELS.DIAGNOSTICS_CREATE_REPORT, {
        whatYouDid: 'x',
        whatYouExpected: 'y',
        whatHappened: 'z'
      })
    )

    expect(result).toBeNull()
    expect(showItemInFolder).not.toHaveBeenCalled()
  })
})

describe('ipcHandlers — personas (#1497)', () => {
  beforeEach(() => {
    importCookies.mockReset()
    clearPersona.mockReset()
    getPersonaStorageState.mockReset()
    describePersona.mockReset()
  })

  it('creates with a trimmed label, lists, and refuses an empty label', async () => {
    const created = expectOk<Persona>(
      await invoke(IPC_CHANNELS.PERSONAS_CREATE, { label: '  Research account  ' })
    )
    expect(created.label).toBe('Research account')
    expect(expectOk<Persona[]>(await invoke(IPC_CHANNELS.PERSONAS_LIST))).toEqual([created])

    const res = (await invoke(IPC_CHANNELS.PERSONAS_CREATE, { label: '   ' })) as {
      ok: boolean
      code?: string
    }
    expect(res.ok).toBe(false)
    expect(res.code).toBe('PERSONA_LABEL_REQUIRED')
  })

  it('renames with a trimmed label and refuses a blank one', async () => {
    const created = personaRepo.createPersona({ label: 'before' })
    const renamed = expectOk<Persona | undefined>(
      await invoke(IPC_CHANNELS.PERSONAS_UPDATE, { id: created.id, label: ' after ' })
    )
    expect(renamed?.label).toBe('after')
    const res = (await invoke(IPC_CHANNELS.PERSONAS_UPDATE, { id: created.id, label: ' ' })) as {
      ok: boolean
      code?: string
    }
    expect(res.ok).toBe(false)
    expect(res.code).toBe('PERSONA_LABEL_REQUIRED')
    expect(personaRepo.getPersona(created.id)?.label).toBe('after')
  })

  it('delete goes through the session service', async () => {
    clearPersona.mockResolvedValueOnce(true)
    expect(expectOk<boolean>(await invoke(IPC_CHANNELS.PERSONAS_DELETE, 'p-1'))).toBe(true)
    expect(clearPersona).toHaveBeenCalledWith('p-1')
  })

  // #1833: while the Persona's launched browser holds the slot, its profile and its row stay.
  it("refuses the delete of the launched browser's Persona before any render stops", async () => {
    const selectorLifecycle = createSelectorLifecycle({ emitRematched: vi.fn() })
    const launchedPersona = vi.fn(() => ({ id: 'p-1', label: 'Harbor Desk' }))
    const order: string[] = []
    const holdForDeletion = vi.fn((id: string) => {
      order.push(`hold ${id}`)
      return () => order.push(`release ${id}`)
    })
    registerIpcHandlers({
      mhtmlParts,
      selectorLifecycle,
      captureLifecycle: createCaptureLifecycle({ selectorLifecycle }),
      recaptureService,
      updaterService,
      sessionService,
      sharingService,
      launchedBrowser: { launchedPersona, holdForDeletion } as unknown as LaunchedBrowserService
    })
    const refused = {
      ok: false,
      error: "Harbor Desk's browser is open. End the Capture Session before deleting this Persona.",
      code: 'PERSONA_BROWSER_OPEN'
    }
    expect(await invoke(IPC_CHANNELS.PERSONAS_DELETE, 'p-1')).toEqual(refused)
    expect(recaptureService.withPersonaStopped).not.toHaveBeenCalled()
    expect(clearPersona).not.toHaveBeenCalled()
    expect(holdForDeletion).not.toHaveBeenCalled()

    // Another Persona's delete goes ahead, holding that Persona's launches off until it settles.
    clearPersona.mockImplementationOnce(async (id: string) => {
      order.push(`clear ${id}`)
      return true
    })
    expect(expectOk<boolean>(await invoke(IPC_CHANNELS.PERSONAS_DELETE, 'p-2'))).toBe(true)
    expect(order).toEqual(['hold p-2', 'clear p-2', 'release p-2'])
  })

  // #2404: the queue ends the renders on the Persona's session before the session is cleared.
  it("delete clears only inside the queue's stop of the Persona, and resolves when that does", async () => {
    let release: (cleared: boolean) => void = () => {}
    const stopped = new Promise<boolean>((resolve) => (release = resolve))
    const stop = vi.mocked(recaptureService.withPersonaStopped)
    stop.mockImplementationOnce((async (_id: string, clear: () => Promise<boolean>) => {
      await stopped
      return clear()
    }) as never)
    clearPersona.mockResolvedValueOnce(true)

    const deleting = invoke<{ ok: boolean; data?: boolean; error?: string }>(
      IPC_CHANNELS.PERSONAS_DELETE,
      'p-1'
    )
    await new Promise((resolve) => setTimeout(resolve, 10))
    expect(stop).toHaveBeenCalledWith('p-1', expect.any(Function))
    expect(clearPersona).not.toHaveBeenCalled()

    release(true)
    expect(expectOk<boolean>(await deleting)).toBe(true)
    expect(clearPersona).toHaveBeenCalledWith('p-1')
  })

  it('import opens the file dialog and returns null when it is cancelled', async () => {
    showOpenDialog.mockResolvedValueOnce({ canceled: true, filePaths: [] })
    expect(expectOk(await invoke(IPC_CHANNELS.PERSONAS_IMPORT, 'p-1'))).toBeNull()
    expect(importCookies).not.toHaveBeenCalled()
    const options = showOpenDialog.mock.calls.at(-1)?.[0] as { properties: string[] }
    expect(options.properties).toEqual(['openFile'])
  })

  it('import hands the chosen path, never its contents, to the service', async () => {
    const result: PersonaImportResult = {
      accepted: 2,
      rejected: [{ line: 3, reason: 'expired' }],
      importedAt: '2026-09-23T12:00:00.000Z',
      profiles: { state: 'not-seeded', reason: 'no-browser' }
    }
    showOpenDialog.mockResolvedValueOnce({ canceled: false, filePaths: ['/tmp/cookies.txt'] })
    importCookies.mockResolvedValueOnce(result)
    expect(expectOk(await invoke(IPC_CHANNELS.PERSONAS_IMPORT, 'p-1'))).toEqual(result)
    expect(importCookies).toHaveBeenCalledWith('p-1', '/tmp/cookies.txt', {
      seedProfiles: expect.any(Function)
    })
  })

  it('import maps an unsupported file and a missing persona to coded failures', async () => {
    showOpenDialog.mockResolvedValue({ canceled: false, filePaths: ['/tmp/Cookies'] })
    importCookies.mockRejectedValueOnce(new UnsupportedCookieFileError())
    const unsupported = (await invoke(IPC_CHANNELS.PERSONAS_IMPORT, 'p-1')) as {
      ok: boolean
      code?: string
      error?: string
    }
    expect(unsupported.ok).toBe(false)
    expect(unsupported.code).toBe('PERSONA_COOKIE_FILE_UNSUPPORTED')
    expect(unsupported.error).toMatch(/Netscape cookies.txt/)

    const { PersonaNotFoundError } = await import('@main/services/persona/personaSessions')
    importCookies.mockRejectedValueOnce(new PersonaNotFoundError('p-1'))
    const missing = (await invoke(IPC_CHANNELS.PERSONAS_IMPORT, 'p-1')) as {
      ok: boolean
      code?: string
    }
    expect(missing.ok).toBe(false)
    expect(missing.code).toBe('PERSONA_NOT_FOUND')

    importCookies.mockRejectedValueOnce(new Error('disk on fire'))
    await expect(invoke(IPC_CHANNELS.PERSONAS_IMPORT, 'p-1')).rejects.toThrow('disk on fire')
  })

  it('storage state comes from the session service', async () => {
    getPersonaStorageState.mockReturnValueOnce({ encryptionAvailable: false })
    expect(expectOk(await invoke(IPC_CHANNELS.PERSONAS_STORAGE_STATE))).toEqual({
      encryptionAvailable: false
    })
  })

  it('describe returns the count and the earliest expiry as the service gave them', async () => {
    describePersona.mockResolvedValueOnce({ count: 3, earliestExpiry: 4102444800 })
    expect(expectOk(await invoke(IPC_CHANNELS.PERSONAS_DESCRIBE, 'p-1'))).toEqual({
      count: 3,
      earliestExpiry: 4102444800
    })
    expect(describePersona).toHaveBeenCalledWith('p-1')
  })

  it('describe maps a missing persona to a coded failure and rethrows anything else', async () => {
    const { PersonaNotFoundError } = await import('@main/services/persona/personaSessions')
    describePersona.mockRejectedValueOnce(new PersonaNotFoundError('p-1'))
    const missing = (await invoke(IPC_CHANNELS.PERSONAS_DESCRIBE, 'p-1')) as {
      ok: boolean
      code?: string
    }
    expect(missing.ok).toBe(false)
    expect(missing.code).toBe('PERSONA_NOT_FOUND')

    describePersona.mockRejectedValueOnce(new Error('store locked'))
    await expect(invoke(IPC_CHANNELS.PERSONAS_DESCRIBE, 'p-1')).rejects.toThrow('store locked')
  })

  // #2637: the database's folder is the one BIRDBRAIN_USER_DATA names, not the session folders'.
  it('lists a kept sign-in only while the database is beside the session folders', async () => {
    const personaId = '11111111-1111-4111-8111-111111111111'
    const partition = join(userDataPath, 'Partitions', `persona-${personaId}`)
    mkdirSync(partition, { recursive: true })
    writeFileSync(join(partition, 'Cookies'), 'not a database')
    try {
      expect(expectOk(await invoke(IPC_CHANNELS.PERSONAS_KEPT_SIGN_INS))).toEqual([
        { personaId, lastUsedAt: null }
      ])
      vi.stubEnv('BIRDBRAIN_USER_DATA', join(userDataPath, 'elsewhere'))
      expect(expectOk(await invoke(IPC_CHANNELS.PERSONAS_KEPT_SIGN_INS))).toEqual([])
    } finally {
      vi.unstubAllEnvs()
      rmSync(partition, { recursive: true, force: true })
    }
  })
})

// #1833: a Persona delete is refused only before anything changes, and from that turn until it
// settles no launch takes the Persona. The launched browser service, the clear and the profile
// removal are the real ones; the partition is a stand-in whose clear the test settles.
describe('ipcHandlers — a Persona delete and a launch under that Persona', () => {
  const CHROME = {
    family: 'chrome' as const,
    label: 'Google Chrome',
    executablePath: '/opt/google/chrome/chrome'
  }
  let personaId = ''
  let personaFolder = ''
  let partition: {
    clearing: boolean
    cleared: boolean
    settle: (error?: Error) => void
  }

  beforeEach(async () => {
    personaId = personaRepo.createPersona({ label: 'Harbor Desk' }).id
    openPersonaProfile(userDataPath, personaId, 'chrome')
    personaFolder = join(userDataPath, 'launched-browsers', `persona-${personaId}`)
    // Settled before or after the clear starts; a test that expects no clear settles it first, so
    // a clear that does start ends at once and the test fails on what it changed.
    let settleClear: (error?: Error) => void = () => {}
    const outcome = new Promise<void>((resolve, reject) => {
      settleClear = (error) => (error ? reject(error) : resolve())
    })
    outcome.catch(() => {})
    partition = { clearing: false, cleared: false, settle: (error) => settleClear(error) }
    const session = {
      clearStorageData: async () => {
        partition.clearing = true
        await outcome
        partition.cleared = true
      }
    } as unknown as Session
    const actual = await vi.importActual<typeof import('@main/services/persona/personaSessions')>(
      '@main/services/persona/personaSessions'
    )
    clearPersona.mockReset()
    clearPersona.mockImplementation((id: string) =>
      actual.clearPersona(id, { fromPartition: () => session, sessionDataPath: userDataPath })
    )
    sessionService.activateCase(caseId)
  })

  afterEach(() => {
    clearPersona.mockReset()
  })

  // The real launched browser service on a fake browser, reading the Persona and its profile
  // lock as the app does.
  function register(recapture: RecaptureService = recaptureService): LaunchedBrowserService {
    const launchedBrowser = createLaunchedBrowserService({
      session: sessionService,
      sessionDataPath: userDataPath,
      readSettings: () => ({ operatorName: 'Matt', egress: { kind: 'direct' } }),
      saveVersion: () => {},
      launch: (request) => {
        const { spawn, readCommandLine } = fakeBrowser()
        return launchBrowser(request, { spawn, readCommandLine })
      },
      prepareEgress: (setting, label) =>
        prepareEgressChecks(setting, label, { connect: async () => {} }),
      subscribeEgressChange: () => () => {}
    })
    const selectorLifecycle = createSelectorLifecycle({ emitRematched: vi.fn() })
    registerIpcHandlers({
      mhtmlParts,
      selectorLifecycle,
      captureLifecycle: createCaptureLifecycle({ selectorLifecycle }),
      recaptureService: recapture,
      updaterService,
      sessionService,
      sharingService,
      launchedBrowser
    })
    return launchedBrowser
  }

  // The real queue with one job under the Persona, its render held until the job is aborted.
  async function renderingUnderPersona() {
    settings.updateSettings({ operatorName: 'Matt' })
    let signal: AbortSignal | undefined
    const selectorLifecycle = createSelectorLifecycle({ emitRematched: vi.fn() })
    const queue = createRecaptureService({
      renderPage: (_url, opts) => {
        signal = opts.signal
        return new Promise<never>((_resolve, reject) =>
          opts.signal?.addEventListener('abort', () => reject(new RecaptureCancelled()))
        )
      },
      captureLifecycle: createCaptureLifecycle({ selectorLifecycle }),
      emitEvent: () => {},
      freeMemory: () => MIN_FREE_MEMORY_BYTES * 4
    })
    const {
      jobIds: [jobId]
    } = queue.enqueue([{ url: 'https://example.com/a', caseId }], { personaId })
    await vi.waitFor(() => expect(signal).toBeDefined())
    return { queue, jobId, aborted: () => signal?.aborted }
  }

  // Neither store, the row nor the job under the Persona has changed: a cancel now ends the job
  // with the plain wording, not the one a deleted Persona's job gets.
  async function nothingChanged(job: Awaited<ReturnType<typeof renderingUnderPersona>>) {
    expect(partition.clearing).toBe(false)
    expect(existsSync(personaProfileDir(userDataPath, personaId, 'chrome'))).toBe(true)
    expect(personaRepo.getPersona(personaId)?.label).toBe('Harbor Desk')
    expect(job.aborted()).toBe(false)
    expect(getJob(job.jobId)?.state).toBe('running')
    job.queue.cancel({ jobId: job.jobId })
    await job.queue.idle()
    expect(getJob(job.jobId)).toMatchObject({ state: 'cancelled', error: 'Cancelled' })
  }

  it('refuses a launch under the Persona while the delete clears its partition, then deletes it', async () => {
    const launchedBrowser = register()
    const deleting = invoke<{ ok: boolean; data?: boolean }>(
      IPC_CHANNELS.PERSONAS_DELETE,
      personaId
    )
    await vi.waitFor(() => expect(partition.clearing).toBe(true))

    const refusal = await launchedBrowser
      .launch(CHROME, { connection: 'pipe', personaId: personaId })
      .catch((err: unknown) => err)
    expect(refusal).toMatchObject({
      code: 'PERSONA_NOT_FOUND',
      message: 'That Persona is being deleted. Choose another Persona, or none.'
    })
    expect(launchedBrowser.status()).toEqual({ state: 'none' })

    partition.settle()
    expect(expectOk<boolean>(await deleting)).toBe(true)
    expect(partition.cleared).toBe(true)
    expect(existsSync(personaFolder)).toBe(false)
    expect(personaRepo.getPersona(personaId)).toBeUndefined()
  })

  it("refuses the delete while the Persona's browser is open, before any store or job changes", async () => {
    const job = await renderingUnderPersona()
    const launchedBrowser = register(job.queue)
    await launchedBrowser.launch(CHROME, { connection: 'pipe', personaId: personaId })
    partition.settle()

    expect(await invoke(IPC_CHANNELS.PERSONAS_DELETE, personaId)).toEqual({
      ok: false,
      error: "Harbor Desk's browser is open. End the Capture Session before deleting this Persona.",
      code: 'PERSONA_BROWSER_OPEN'
    })
    await nothingChanged(job)
    await launchedBrowser.endCaptureSession()
  })

  it("refuses the delete while a browser left from an earlier run holds the Persona's profile, before any store or job changes", async () => {
    const job = await renderingUnderPersona()
    register(job.queue)
    const profileDir = personaProfileDir(userDataPath, personaId, 'chrome')
    symlinkSync(`${hostname()}-${process.pid}`, join(profileDir, 'SingletonLock'))
    partition.settle()

    expect(await invoke(IPC_CHANNELS.PERSONAS_DELETE, personaId)).toEqual({
      ok: false,
      error: "A browser still holds the Persona's browser profile (chrome)",
      code: 'PERSONA_PROFILE_IN_USE'
    })
    await nothingChanged(job)
  })

  it("refuses an import while a browser left from an earlier run holds the Persona's profile", async () => {
    register()
    const profileDir = personaProfileDir(userDataPath, personaId, 'chrome')
    symlinkSync(`${hostname()}-${process.pid}`, join(profileDir, 'SingletonLock'))
    partition.settle()
    showOpenDialog.mockResolvedValueOnce({ canceled: false, filePaths: ['/tmp/cookies.txt'] })

    await expect(invoke(IPC_CHANNELS.PERSONAS_IMPORT, personaId)).rejects.toThrow(
      "A browser still holds the Persona's browser profile (chrome)"
    )
    expect(importCookies).not.toHaveBeenCalled()
  })

  it('refuses a launch under the Persona while its import runs, and allows one after', async () => {
    const launchedBrowser = register()
    partition.settle()
    let refusal: unknown
    importCookies.mockImplementationOnce(async () => {
      refusal = await launchedBrowser
        .launch(CHROME, { connection: 'pipe', personaId: personaId })
        .catch((err: unknown) => err)
      return null
    })
    showOpenDialog.mockResolvedValueOnce({ canceled: false, filePaths: ['/tmp/cookies.txt'] })

    expectOk(await invoke(IPC_CHANNELS.PERSONAS_IMPORT, personaId))
    expect(refusal).toMatchObject({
      code: 'PERSONA_IMPORTING',
      message: 'Birdbrain is importing cookies for that Persona. Launch again once the import ends.'
    })
    await expect(
      launchedBrowser.launch(CHROME, { connection: 'pipe', personaId: personaId })
    ).resolves.toMatchObject({
      state: 'open'
    })
    await launchedBrowser.endCaptureSession()
  })

  it('holds the Persona until a delete that fails settles, when the partition clear fails', async () => {
    const launchedBrowser = register()
    const deleting = invoke(IPC_CHANNELS.PERSONAS_DELETE, personaId)
    await vi.waitFor(() => expect(partition.clearing).toBe(true))
    await refusedWhileDeleting(launchedBrowser)

    partition.settle(new Error('clear broke'))
    await expect(deleting).rejects.toThrow('clear broke')
    // Before the launch below, which makes the folder again.
    expect(existsSync(personaFolder)).toBe(false)
    expect(partition.cleared).toBe(false)
    await stillListedAndLaunchable(launchedBrowser)
  })

  it('holds the Persona until a delete that fails settles, and clears no cookie, when a browser takes the profile before its removal', async () => {
    const launchedBrowser = register()
    let release: () => void = () => {}
    const stopped = new Promise<void>((resolve) => (release = resolve))
    const stop = vi.mocked(recaptureService.withPersonaStopped)
    stop.mockClear()
    stop.mockImplementationOnce((async (_id: string, clear: () => Promise<boolean>) => {
      await stopped
      return clear()
    }) as never)
    partition.settle()

    const deleting = invoke(IPC_CHANNELS.PERSONAS_DELETE, personaId)
    // The check before the deletion has passed, and the removal has not begun.
    await vi.waitFor(() => expect(stop).toHaveBeenCalled())
    const lock = join(personaProfileDir(userDataPath, personaId, 'chrome'), 'SingletonLock')
    symlinkSync(`${hostname()}-${process.pid}`, lock)
    await refusedWhileDeleting(launchedBrowser)

    release()
    await expect(deleting).rejects.toThrow('still holds')
    expect(partition.clearing).toBe(false)
    rmSync(lock)
    await stillListedAndLaunchable(launchedBrowser)
  })

  async function refusedWhileDeleting(launchedBrowser: LaunchedBrowserService): Promise<void> {
    await expect(
      launchedBrowser.launch(CHROME, { connection: 'pipe', personaId })
    ).rejects.toMatchObject({ code: 'PERSONA_NOT_FOUND' })
  }

  async function stillListedAndLaunchable(launchedBrowser: LaunchedBrowserService): Promise<void> {
    expect(personaRepo.listPersonas().map(({ id }) => id)).toContain(personaId)
    await expect(
      launchedBrowser.launch(CHROME, { connection: 'pipe', personaId })
    ).resolves.toMatchObject({
      state: 'open',
      browser: { persona: { id: personaId, label: 'Harbor Desk' } }
    })
    await launchedBrowser.endCaptureSession()
  }
})

describe('ipcHandlers — the VPN warning (ADR-0032)', () => {
  // The real service on stubbed detection: Egress Direct and a VPN not seen, on one network.
  function registerWithWarning(): VpnWarningService {
    const vpnWarning = createVpnWarningService({
      detect: async () => ({
        vpnSeen: false,
        network: { name: 'Example Network', routerMac: '00:00:5e:00:53:02' }
      }),
      egressKind: () => 'direct',
      mutedNetworks: () => settings.getSettings().vpnWarningMutedNetworks,
      muteNetwork: (hash) => {
        settings.updateSettings({ vpnWarningMutedNetworks: [hash] })
      },
      unmuteNetwork: () => {}
    })
    registerIpcHandlers({
      mhtmlParts,
      selectorLifecycle: createSelectorLifecycle({ emitRematched: vi.fn() }),
      captureLifecycle: createCaptureLifecycle({
        selectorLifecycle: createSelectorLifecycle({ emitRematched: vi.fn() })
      }),
      recaptureService,
      updaterService,
      sessionService,
      sharingService,
      vpnWarning
    })
    return vpnWarning
  }

  it('reports whether a VPN is seen', async () => {
    registerWithWarning()
    expect(expectOk(await invoke(IPC_CHANNELS.EGRESS_VPN_STATUS))).toEqual({ vpnSeen: false })
  })

  it("checks a Case by its id, or by one of its Captures' ids", async () => {
    registerWithWarning()
    expect(
      expectOk(await invoke(IPC_CHANNELS.EGRESS_CHECK_VPN_WARNING, { caseId }, 'site'))
    ).toEqual({
      caseId,
      warn: true,
      canMute: true,
      network: networkHash({ name: 'Example Network', routerMac: '00:00:5e:00:53:02' })
    })
    expect(
      expectOk(await invoke(IPC_CHANNELS.EGRESS_CHECK_VPN_WARNING, { captureId }, 'site'))
    ).toMatchObject({ caseId, warn: true })
  })

  it('refuses an unknown Capture and a malformed target or answer', async () => {
    registerWithWarning()
    const missing = (await invoke(
      IPC_CHANNELS.EGRESS_CHECK_VPN_WARNING,
      { captureId: 'no-such-capture' },
      'site'
    )) as { ok: boolean; code?: string }
    expect(missing).toMatchObject({ ok: false, code: 'NOT_FOUND' })
    const checks: [unknown, unknown][] = [
      [null, 'site'],
      [caseId, 'site'],
      [7, 'site'],
      [{}, 'site'],
      [{ caseId: 7 }, 'site'],
      [{ caseId }, undefined],
      [{ caseId }, 'browser']
    ]
    for (const [target, occasion] of checks) {
      const res = (await invoke(IPC_CHANNELS.EGRESS_CHECK_VPN_WARNING, target, occasion)) as {
        ok: boolean
        code?: string
      }
      expect(res).toMatchObject({ ok: false, code: 'INVALID_VPN_WARNING' })
    }
    for (const answer of [
      null,
      { caseId, occasion: 'site', choice: 'set-up-proxy' },
      { caseId, occasion: 'site', choice: 'mute-network', network: 5 },
      { occasion: 'site', choice: 'continue' },
      { caseId, choice: 'continue' }
    ]) {
      const res = (await invoke(IPC_CHANNELS.EGRESS_ANSWER_VPN_WARNING, answer)) as {
        ok: boolean
        code?: string
      }
      expect(res).toMatchObject({ ok: false, code: 'INVALID_VPN_WARNING' })
    }
  })

  it('answers a warning once per Case and occasion, and mutes the network in settings', async () => {
    registerWithWarning()
    expectOk(await invoke(IPC_CHANNELS.EGRESS_CHECK_VPN_WARNING, { caseId }, 'site'))
    expectOk(
      await invoke(IPC_CHANNELS.EGRESS_ANSWER_VPN_WARNING, {
        caseId,
        occasion: 'site',
        choice: 'continue'
      })
    )
    expect(
      expectOk(await invoke(IPC_CHANNELS.EGRESS_CHECK_VPN_WARNING, { caseId }, 'site'))
    ).toMatchObject({ warn: false })
    // A Capture Session start in the same Case still warns (ADR-0032 rule 3).
    expect(
      expectOk(await invoke(IPC_CHANNELS.EGRESS_CHECK_VPN_WARNING, { caseId }, 'session'))
    ).toMatchObject({ caseId, warn: true })

    const other = caseRepo.createCase({ name: 'Other Case' }).id
    expectOk(await invoke(IPC_CHANNELS.EGRESS_CHECK_VPN_WARNING, { caseId: other }, 'site'))
    expectOk(
      await invoke(IPC_CHANNELS.EGRESS_ANSWER_VPN_WARNING, {
        caseId: other,
        occasion: 'site',
        choice: 'mute-network'
      })
    )
    expect(settings.getSettings().vpnWarningMutedNetworks).toEqual([
      networkHash({ name: 'Example Network', routerMac: '00:00:5e:00:53:02' })
    ])
  })

  it('mutes only where the answer names the network the warning was raised on', async () => {
    registerWithWarning()
    const shown = expectOk(
      await invoke(IPC_CHANNELS.EGRESS_CHECK_VPN_WARNING, { caseId }, 'session')
    ) as { network: string }
    expectOk(
      await invoke(IPC_CHANNELS.EGRESS_ANSWER_VPN_WARNING, {
        caseId,
        occasion: 'session',
        choice: 'mute-network',
        network: 'another-network'
      })
    )
    expect(settings.getSettings().vpnWarningMutedNetworks).toEqual([])

    const other = caseRepo.createCase({ name: 'Other Case' }).id
    expectOk(await invoke(IPC_CHANNELS.EGRESS_CHECK_VPN_WARNING, { caseId: other }, 'session'))
    expectOk(
      await invoke(IPC_CHANNELS.EGRESS_ANSWER_VPN_WARNING, {
        caseId: other,
        occasion: 'session',
        choice: 'mute-network',
        network: shown.network
      })
    )
    expect(settings.getSettings().vpnWarningMutedNetworks).toEqual([shown.network])
  })

  // Rule 4: whether a VPN was seen is not evidence. The warning's channels leave every
  // Manifest Entry and every capture row exactly as they were.
  it('changes no Manifest Entry and no capture row', async () => {
    registerWithWarning()
    const caseDir = join(storage.getStorageRoot(), caseId)
    appendManifestEntry(caseDir, {
      type: 'capture',
      captureId,
      caseId,
      url: 'https://example.com',
      timestamp: '2026-04-05T12:00:00.000Z',
      contentHash: 'a'.repeat(64),
      sizeBytes: 2,
      operatorId: 'op-1',
      operatorName: 'Operator One',
      toolVersion: '1.2.3'
    })
    const manifestBefore = readFileSync(join(caseDir, 'manifest.jsonl'), 'utf-8')
    const rowsBefore = getDb().prepare('SELECT * FROM captures ORDER BY id').all()

    await invoke(IPC_CHANNELS.EGRESS_VPN_STATUS)
    expectOk(await invoke(IPC_CHANNELS.EGRESS_CHECK_VPN_WARNING, { captureId }, 'site'))
    expectOk(
      await invoke(IPC_CHANNELS.EGRESS_ANSWER_VPN_WARNING, {
        caseId,
        occasion: 'site',
        choice: 'mute-network'
      })
    )
    expectOk(await invoke(IPC_CHANNELS.EGRESS_CHECK_VPN_WARNING, { caseId }, 'site'))

    expect(readFileSync(join(caseDir, 'manifest.jsonl'), 'utf-8')).toBe(manifestBefore)
    expect(getDb().prepare('SELECT * FROM captures ORDER BY id').all()).toEqual(rowsBefore)
    expect(settings.getSettings().vpnWarningMutedNetworks).toHaveLength(1)
  })
})

describe('ipcHandlers — app version wiring', () => {
  it('wires app:getVersion through Electron app.getVersion', async () => {
    expect(expectOk(await invoke(IPC_CHANNELS.APP_GET_VERSION))).toBe('1.2.3')
  })
})

describe('ipcHandlers — clipboard wiring', () => {
  it('writes the text it is given through Electron', async () => {
    expectOk(await invoke(IPC_CHANNELS.CLIPBOARD_WRITE_TEXT, 'https://example.com/page'))
    expect(writeText).toHaveBeenCalledExactlyOnceWith('https://example.com/page')
  })
})
