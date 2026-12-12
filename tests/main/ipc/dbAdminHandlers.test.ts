import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { IpcFailure } from '@main/ipcWrap'
import type { IpcCaller } from '@main/ipc/handlers'

const SharedCaseRowError = vi.hoisted(
  () =>
    class extends Error {
      constructor(msg: string) {
        super(msg)
      }
    }
)
const dbAdmin = vi.hoisted(() => ({
  SharedCaseRowError,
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
  backupDatabase: vi.fn(),
  exportTableData: vi.fn()
}))
const dbSnapshots = vi.hoisted(() => ({
  listSnapshots: vi.fn(),
  resolveSnapshot: vi.fn(),
  restoreSnapshotFile: vi.fn(),
  isIntactDatabase: vi.fn()
}))
const dbRestore = vi.hoisted(() => ({
  discardBeforeRestoreCopy: vi.fn(),
  pruneAfterRestore: vi.fn(),
  restoreDatabase: vi.fn(),
  saveBeforeRestoreCopy: vi.fn()
}))
const personaSessions = vi.hoisted(() => ({ clearOrphanedPartitions: vi.fn() }))
const rebuildAllFields = vi.hoisted(() => vi.fn())

vi.mock('@main/services/db/dbAdmin', () => dbAdmin)
vi.mock('@main/services/db/dbSnapshots', () => dbSnapshots)
vi.mock('@main/services/db/dbRestore', () => dbRestore)
vi.mock('@main/services/persona/personaSessions', () => personaSessions)
vi.mock('@main/services/search/fieldIndex', () => ({ rebuildAllFields }))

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
      restartQueue: vi.fn()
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

  it('maps restoreDatabase rejection and in_use outcomes on db:restore', async () => {
    const { showOpenDialog, handlers } = setup()

    await expect(handlers['db:restore'](caller)).resolves.toEqual({ restored: false })

    showOpenDialog.mockResolvedValueOnce({ canceled: false, filePaths: ['/tmp/backup.db'] })
    dbRestore.restoreDatabase.mockResolvedValueOnce({ status: 'rejected', reason: 'in_use' })
    await expect(handlers['db:restore'](caller)).rejects.toMatchObject({ code: 'DB_IN_USE' })

    showOpenDialog.mockResolvedValueOnce({ canceled: false, filePaths: ['/tmp/backup.db'] })
    dbRestore.restoreDatabase.mockResolvedValueOnce({
      status: 'rejected',
      reason: 'not_a_database'
    })
    await expect(handlers['db:restore'](caller)).rejects.toMatchObject({
      code: 'DB_RESTORE_REJECTED'
    })
  })
})
