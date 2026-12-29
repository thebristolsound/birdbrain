import { randomUUID } from 'node:crypto'
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { IpcFailure } from '@main/ipcWrap'
import type { IpcCaller } from '@main/ipc/handlers'
import { MIN_FREE_MEMORY_BYTES } from '@main/services/backgroundJobPool'
import { createCaptureLifecycle } from '@main/services/captureLifecycle'
import * as backgroundJobRepo from '@main/services/db/backgroundJobRepo'
import { listCaptures } from '@main/services/db/captureRepo'
import { createCase } from '@main/services/db/caseRepo'
import { closeDatabase, getDb, initDatabase, LATEST_SCHEMA_VERSION } from '@main/services/db/core'
import { createPreMigrationSnapshot } from '@main/services/db/dbSnapshots'
import { createPersona } from '@main/services/db/personaRepo'
import { initInstallationId, resetInstallationId } from '@main/services/installationId'
import {
  createRecaptureService,
  RecaptureCancelled,
  type RecaptureService,
  type RenderedPage,
  type RenderPage
} from '@main/services/recapture'
import type { SelectorLifecycle } from '@main/services/selectorLifecycle'
import { initSettings, updateSettings } from '@main/services/settings'
import { ensureCaseDir, getStorageRoot, initStorage } from '@main/services/storage'
import { MANIFEST_FILENAME } from '@shared/constants'
import type { DbRestoreResult } from '@shared/ipc'
import type { CaptureEvent } from '@shared/types'

const SharedCaseRowError = vi.hoisted(
  () =>
    class extends Error {
      constructor(msg: string) {
        super(msg)
      }
    }
)
const BackupOverDatabaseError = vi.hoisted(() => class extends Error {})
const dbAdmin = vi.hoisted(() => ({
  SharedCaseRowError,
  BackupOverDatabaseError,
  getDbStats: vi.fn(),
  getTableRows: vi.fn(),
  createRow: vi.fn(),
  updateRow: vi.fn(),
  deleteRow: vi.fn(),
  vacuumDb: vi.fn(),
  rebuildFts: vi.fn(),
  checkIntegrity: vi.fn(),
  purgeArchived: vi.fn(),
  findOrphans: vi.fn(),
  cleanOrphans: vi.fn(),
  findDriftedNotes: vi.fn(),
  repairDriftedNotes: vi.fn(),
  backupDatabase: vi.fn(),
  exportTableData: vi.fn()
}))
// The restore, the snapshots and the Persona sessions run for real, over a stub of Electron's
// session; a test that needs an outcome no real file produces queues it on `restoreDatabase`.
const restoreDatabase = vi.hoisted(() =>
  vi.fn<(typeof import('@main/services/db/dbRestore'))['restoreDatabase']>()
)
const electron = vi.hoisted(() => ({ sessionData: '', cleared: [] as string[] }))
const rebuildAllFields = vi.hoisted(() => vi.fn())

vi.mock('electron', () => ({
  app: { getPath: () => electron.sessionData },
  session: {
    fromPartition: (partition: string) => ({
      clearStorageData: async () => {
        electron.cleared.push(partition)
      }
    })
  }
}))
vi.mock('@main/services/db/dbAdmin', () => dbAdmin)
vi.mock('@main/services/db/dbRestore', async (importActual) => {
  const actual = await importActual<typeof import('@main/services/db/dbRestore')>()
  restoreDatabase.mockImplementation(actual.restoreDatabase)
  return { ...actual, restoreDatabase }
})
vi.mock('@main/services/search/fieldIndex', async (importActual) => ({
  ...(await importActual<typeof import('@main/services/search/fieldIndex')>()),
  rebuildAllFields
}))

const { dbAdminHandlers } = await import('@main/ipc/dbAdminHandlers')

const caller: IpcCaller = { send: vi.fn() }

describe('dbAdminHandlers', () => {
  let outDir = ''

  function setup() {
    const showSaveDialog = vi.fn(async () => ({
      canceled: false,
      filePath: join(outDir, 'export.csv')
    }))
    const showOpenDialog = vi.fn(async () => ({ canceled: true, filePaths: [] as string[] }))
    const quit = vi.fn()
    const recaptureService = {
      beginRestore: vi.fn(() => []),
      finishRestore: vi.fn(),
      restartQueue: vi.fn(),
      withPersonaStopped: vi.fn() as never
    }
    const handlers = dbAdminHandlers({
      dialog: { showSaveDialog, showOpenDialog },
      getUserDataPath: () => '/user-data',
      quit,
      recaptureService
    })
    return { showSaveDialog, showOpenDialog, quit, recaptureService, handlers }
  }

  beforeEach(() => {
    vi.clearAllMocks()
    outDir = mkdtempSync(join(tmpdir(), 'birdbrain-dbadmin-ipc-'))
  })

  afterEach(() => {
    rmSync(outDir, { recursive: true, force: true })
  })

  it('maps SharedCaseRowError on db:createRow to SHARED_CASE_ROW', () => {
    const { handlers } = setup()
    dbAdmin.createRow.mockImplementationOnce(() => {
      throw new SharedCaseRowError('shared row')
    })

    try {
      handlers['db:createRow'](caller, { table: 'captures', data: {} })
      expect.unreachable()
    } catch (err) {
      expect(err).toBeInstanceOf(IpcFailure)
      expect(err).toMatchObject({ code: 'SHARED_CASE_ROW' })
    }
  })

  it('combines FTS and field-index counts on db:rebuildFts', async () => {
    const { handlers } = setup()
    dbAdmin.rebuildFts.mockReturnValueOnce({ rowsIndexed: 10, textsHealed: 2 })
    rebuildAllFields.mockResolvedValueOnce({ indexed: 7, noSource: 1, failed: 0 })

    await expect(handlers['db:rebuildFts'](caller)).resolves.toEqual({
      rowsIndexed: 10,
      textsHealed: 2,
      fieldExhibitsIndexed: 7,
      fieldExhibitsNoSource: 1,
      fieldExhibitsFailed: 0
    })
  })

  it('calls quit port on db:quit and writes exported table on db:exportTable', async () => {
    const { quit, handlers } = setup()
    handlers['db:quit'](caller)
    expect(quit).toHaveBeenCalledTimes(1)

    dbAdmin.exportTableData.mockReturnValueOnce('id,name\n1,Case\n')
    const saved = await handlers['db:exportTable'](caller, { table: 'cases', format: 'csv' })
    expect(saved).toEqual({ path: join(outDir, 'export.csv') })
    expect(readFileSync(join(outDir, 'export.csv'), 'utf-8')).toBe('id,name\n1,Case\n')
  })

  it('answers db:backup only once the backup is written', async () => {
    const { handlers, showSaveDialog } = setup()
    const filePath = join(outDir, 'backup.db')
    showSaveDialog.mockResolvedValueOnce({ canceled: false, filePath })
    let finish = () => {}
    dbAdmin.backupDatabase.mockReturnValueOnce(
      new Promise<void>((resolve) => {
        finish = resolve
      })
    )
    const answered = vi.fn()

    const call = Promise.resolve(handlers['db:backup'](caller)).then(answered)
    await vi.waitFor(() =>
      expect(dbAdmin.backupDatabase).toHaveBeenCalledWith('/user-data/birdbrain.db', filePath)
    )
    await new Promise((resolve) => setImmediate(resolve))
    expect(answered).not.toHaveBeenCalled()

    finish()
    await call
    expect(answered).toHaveBeenCalledWith({ path: filePath })
  })

  it('fails db:backup when the backup fails, and names a backup over the database', async () => {
    const { handlers } = setup()
    dbAdmin.backupDatabase.mockRejectedValueOnce(new Error('disk full'))
    await expect(handlers['db:backup'](caller)).rejects.toThrow('disk full')

    dbAdmin.backupDatabase.mockRejectedValueOnce(new BackupOverDatabaseError())
    const refused = Promise.resolve(handlers['db:backup'](caller))
    await expect(refused).rejects.toBeInstanceOf(IpcFailure)
    await expect(refused).rejects.toMatchObject({
      code: 'DB_BACKUP_SAME_FILE',
      message: 'The chosen file is the database Birdbrain is already using. Nothing was changed.'
    })
  })

  it('maps restoreDatabase rejection and in_use outcomes on db:restore', async () => {
    const { showOpenDialog, handlers } = setup()

    await expect(handlers['db:restore'](caller)).resolves.toEqual({ restored: false })

    showOpenDialog.mockResolvedValueOnce({ canceled: false, filePaths: ['/tmp/backup.db'] })
    restoreDatabase.mockResolvedValueOnce({ status: 'rejected', reason: 'in_use' })
    await expect(handlers['db:restore'](caller)).rejects.toMatchObject({ code: 'DB_IN_USE' })

    showOpenDialog.mockResolvedValueOnce({ canceled: false, filePaths: ['/tmp/backup.db'] })
    restoreDatabase.mockResolvedValueOnce({
      status: 'rejected',
      reason: 'not_a_database'
    })
    await expect(handlers['db:restore'](caller)).rejects.toMatchObject({
      code: 'DB_RESTORE_REJECTED'
    })
  })

  it.each([
    [
      'copy_failed',
      'The chosen file could not be copied. See Diagnostics → Log. Nothing was changed.'
    ],
    [
      'migration_failed',
      'The chosen file could not be upgraded to this version of Birdbrain. See Diagnostics → Log. Nothing was changed.'
    ]
  ] as const)('points a %s refusal on db:restore to the log', async (reason, message) => {
    const { showOpenDialog, handlers } = setup()
    showOpenDialog.mockResolvedValueOnce({ canceled: false, filePaths: ['/tmp/backup.db'] })
    restoreDatabase.mockResolvedValueOnce({ status: 'rejected', reason })

    await expect(handlers['db:restore'](caller)).rejects.toMatchObject({
      code: 'DB_RESTORE_REJECTED',
      message
    })
  })
})

// Both restores while jobs run (#2409), with the real queue and a real database file. The restored
// copy is saved before the Persona `Harbor Desk` exists, so it has no row for it.
describe('a restore that drops the Persona of a running job', () => {
  const A = 'https://example.com/a'
  const B = 'https://example.org/b'
  const C = 'https://example.net/c'
  const STOPPED =
    'This job was stopped because Harbor Desk was being deleted or was no longer in the database. Nothing was stored.'
  let userData: string
  let dbPath: string
  let caseId: string
  let events: CaptureEvent[]

  beforeEach(async () => {
    vi.clearAllMocks()
    electron.cleared.length = 0
    userData = mkdtempSync(join(tmpdir(), 'birdbrain-restore-persona-'))
    electron.sessionData = userData
    dbPath = join(userData, 'birdbrain.db')
    initStorage(join(userData, 'captures'))
    await initDatabase(dbPath)
    initSettings(userData)
    resetInstallationId()
    initInstallationId(userData)
    updateSettings({ operatorName: 'Op' })
    caseId = createCase({ name: 'Restored' }).id
    ensureCaseDir(caseId)
    events = []
  })

  afterEach(() => {
    vi.restoreAllMocks()
    closeDatabase()
    rmSync(userData, { recursive: true, force: true })
  })

  function page(url: string, overrides: Partial<RenderedPage> = {}): RenderedPage {
    return {
      mhtmlStream: (async function* () {
        yield Buffer.from(`mhtml-of-${url}`)
      })(),
      screenshot: Buffer.from('png-bytes'),
      screenshotRecord: {
        scaled: false,
        truncated: false,
        trimmed: false,
        contentWidth: 1280,
        contentHeight: 800,
        width: 1280,
        height: 800
      },
      scrollToLoad: {
        requested: true,
        ran: true,
        outcome: 'stopped-growing',
        endHeight: 800,
        scrollLockLifted: true
      },
      imageSourcePinning: { present: true, pinnedImages: 0, pinnedImagesNotLoaded: 0 },
      text: 'page text',
      title: 'Page Title',
      finalUrl: url,
      httpStatus: 200,
      userAgent: 'HiddenWindow UA',
      browserVersion: 'Chrome/130',
      transactionRecord: { present: false, reason: 'failed', error: new Error('not recorded') },
      pdf: { present: false, reason: 'failed', error: new Error('not printed') },
      cleanup: async () => {},
      ...overrides
    }
  }

  function makeService(renderPage: RenderPage): RecaptureService {
    return createRecaptureService({
      renderPage,
      captureLifecycle: createCaptureLifecycle({
        selectorLifecycle: {
          runActiveSelectorsForCapture: vi.fn()
        } as unknown as SelectorLifecycle,
        emitCaptureEvent: (event) => events.push(event),
        fetchTlsCertChain: async () => null
      }),
      emitEvent: (event) => events.push(event),
      concurrency: 3,
      freeMemory: () => MIN_FREE_MEMORY_BYTES * 4
    })
  }

  // A Persona whose session has been opened, so Chromium made its folder.
  function usedPersona(label: string): string {
    const { id } = createPersona({ label })
    mkdirSync(join(userData, 'Partitions', `persona-${id}`), { recursive: true })
    return id
  }

  const jobOf = (id: string) => backgroundJobRepo.getJob(id)!

  // `db:restore` also answers for a dialog the Operator cancelled.
  type RestoreAnswer = DbRestoreResult | { restored: false }

  // Runs `restore` until its restored copy is open and the queue has been told, then a little
  // longer, so a restore that waits for nothing has settled.
  async function untilRestored(
    service: RecaptureService,
    restore: (service: RecaptureService) => Promise<RestoreAnswer>
  ): Promise<{ restoring: Promise<RestoreAnswer>; settled: () => boolean }> {
    const finishRestore = vi.spyOn(service, 'finishRestore')
    let settled = false
    const restoring = restore(service).finally(() => {
      settled = true
    })
    await vi.waitFor(() => expect(finishRestore).toHaveBeenCalledTimes(1))
    await new Promise((resolve) => setTimeout(resolve, 20))
    return { restoring, settled: () => settled }
  }

  function handlersFor(recaptureService: RecaptureService, chosen = '') {
    return dbAdminHandlers({
      dialog: {
        showSaveDialog: vi.fn(),
        showOpenDialog: vi.fn(async () => ({ canceled: false, filePaths: [chosen] }))
      },
      getUserDataPath: () => userData,
      quit: vi.fn(),
      recaptureService
    })
  }

  // Each saves a copy of the database as it is now and returns the restore of that copy.
  const copies = {
    'db:restore': async () => {
      const backup = join(userData, 'backup.db')
      getDb().exec(`VACUUM INTO '${backup}'`)
      return async (service: RecaptureService) => handlersFor(service, backup)['db:restore'](caller)
    },
    'db:restoreSnapshot': async () => {
      const { fileName } = await createPreMigrationSnapshot(
        getDb(),
        dbPath,
        LATEST_SCHEMA_VERSION,
        LATEST_SCHEMA_VERSION
      )
      return async (service: RecaptureService) =>
        handlersFor(service)['db:restoreSnapshot'](caller, { fileName })
    }
  }

  describe.each(Object.entries(copies))('%s', (_channel, saveCopy) => {
    it('stops the render and waits for it to end, and leaves the other jobs alone', async () => {
      const kept = usedPersona('Night Shift')
      const queued = randomUUID()
      backgroundJobRepo.insertQueuedJobs([
        {
          id: queued,
          batchId: 'earlier',
          caseId,
          url: 'https://example.edu/d',
          queuedAt: '2026-12-01T00:00:00.000Z'
        }
      ])
      const restore = await saveCopy()
      getDb().prepare('DELETE FROM background_jobs WHERE id = ?').run(queued)

      const orphan = usedPersona('Harbor Desk')
      // As the renderer: a render whose job was aborted winds down before it rejects.
      const finish = new Map<string, () => void>()
      const svc = makeService(
        (url, { signal }) =>
          new Promise((resolve, reject) => {
            finish.set(url, () =>
              signal?.aborted ? reject(new RecaptureCancelled()) : resolve(page(url))
            )
          })
      )
      const [stopped] = svc.enqueue([{ url: A, caseId }], { personaId: orphan }).jobIds
      const others = [
        ...svc.enqueue([{ url: B, caseId }], { personaId: kept }).jobIds,
        ...svc.enqueue([{ url: C, caseId }]).jobIds
      ]
      expect([...finish.keys()]).toEqual([A, B, C])

      const { restoring, settled } = await untilRestored(svc, restore)
      expect(settled()).toBe(false)
      expect(jobOf(stopped).state).toBe('running')

      finish.get(A)!()
      await expect(restoring).resolves.toMatchObject({ restored: true })
      expect(electron.cleared).toEqual([])
      expect(jobOf(stopped)).toMatchObject({ state: 'cancelled', error: STOPPED })
      expect(events.filter(({ jobId }) => jobId === stopped).at(-1)).toMatchObject({
        type: 'skipped',
        skipReason: STOPPED
      })
      expect(listCaptures(caseId)).toEqual([])

      expect(others.map((id) => jobOf(id).state)).toEqual(['running', 'running'])
      finish.get(B)!()
      finish.get(C)!()
      await svc.idle()
      expect(others.map((id) => jobOf(id).state)).toEqual(['stored', 'stored'])
      expect(listCaptures(caseId)).toHaveLength(2)
      // The restored copy's own queued job waits for the Operator.
      expect(jobOf(queued).state).toBe('held')
      expect([...finish.keys()]).toEqual([A, B, C])
    })

    it('stores nothing for a job whose render had returned its page', async () => {
      let releaseStream: () => void = () => {}
      const streaming = new Promise<void>((resolve) => (releaseStream = resolve))
      let ingesting: () => void = () => {}
      const reachedIngest = new Promise<void>((resolve) => (ingesting = resolve))
      const svc = makeService(async (url) =>
        url === A
          ? page(url)
          : page(url, {
              mhtmlStream: (async function* () {
                ingesting()
                await streaming
                yield Buffer.from(`mhtml-of-${url}`)
              })()
            })
      )
      svc.enqueue([{ url: A, caseId }])
      await svc.idle()
      const stored = listCaptures(caseId)
      expect(stored).toHaveLength(1)
      const restore = await saveCopy()

      const caseDir = join(getStorageRoot(), caseId)
      const manifest = readFileSync(join(caseDir, MANIFEST_FILENAME))
      const files = readdirSync(caseDir).sort()
      const orphan = usedPersona('Harbor Desk')
      const [id] = svc.enqueue([{ url: B, caseId }], { personaId: orphan }).jobIds
      await reachedIngest

      const { restoring, settled } = await untilRestored(svc, restore)
      expect(settled()).toBe(false)
      releaseStream()
      await expect(restoring).resolves.toMatchObject({ restored: true })

      expect(jobOf(id)).toMatchObject({ state: 'cancelled', error: STOPPED })
      expect(jobOf(id)).not.toHaveProperty('captureId')
      expect(events.filter(({ jobId }) => jobId === id).at(-1)).toMatchObject({
        type: 'skipped',
        skipReason: STOPPED
      })
      expect(listCaptures(caseId).map((capture) => capture.id)).toEqual([stored[0].id])
      expect(readFileSync(join(caseDir, MANIFEST_FILENAME)).equals(manifest)).toBe(true)
      expect(readdirSync(caseDir).sort()).toEqual(files)
      expect(electron.cleared).toEqual([])
    })
  })
})
