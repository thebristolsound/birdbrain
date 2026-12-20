import { beforeEach, describe, expect, it, vi } from 'vitest'
import { IpcFailure } from '@main/ipcWrap'
import type { IpcCaller } from '@main/ipc/handlers'

const caseRepo = vi.hoisted(() => ({ getCase: vi.fn() }))
const exhibits = vi.hoisted(() => ({
  getCaseInventory: vi.fn(),
  getManifestSnapshot: vi.fn(),
  readStoredImage: vi.fn(),
  verifyExhibit: vi.fn()
}))
const staging = vi.hoisted(() => ({
  commitStagedFiles: vi.fn(),
  discardStagedFiles: vi.fn(),
  readPooledReport: vi.fn(),
  uploadToStaging: vi.fn()
}))
const readToolReport = vi.hoisted(() => vi.fn())

vi.mock('@main/services/db/caseRepo', () => caseRepo)
vi.mock('@main/services/exhibits', () => exhibits)
vi.mock('@main/services/staging', () => staging)
vi.mock('../../../src/packages/tool-report/index', () => ({ readToolReport }))

const { exhibitHandlers } = await import('@main/ipc/exhibitHandlers')

const caller: IpcCaller = { send: vi.fn() }

describe('exhibitHandlers', () => {
  function setup() {
    const showOpenDialog = vi.fn(async () => ({ canceled: true, filePaths: [] as string[] }))
    const enqueueExhibitTimestamp = vi.fn()
    const handlers = exhibitHandlers({
      dialog: { showOpenDialog },
      enqueueExhibitTimestamp
    })
    return { showOpenDialog, enqueueExhibitTimestamp, handlers }
  }

  beforeEach(() => {
    vi.clearAllMocks()
  })

  it('forwards exhibits:inventory, exhibits:verify, exhibits:readImage, and manifest:snapshot', () => {
    const { handlers } = setup()
    exhibits.getCaseInventory.mockReturnValueOnce({ anchored: [], pooled: [] })
    exhibits.verifyExhibit.mockReturnValueOnce({ ok: true })
    exhibits.readStoredImage.mockReturnValueOnce({ status: 'read' })
    exhibits.getManifestSnapshot.mockReturnValueOnce({ entries: [] })

    expect(handlers['exhibits:inventory'](caller, 'case-1')).toEqual({ anchored: [], pooled: [] })
    expect(handlers['exhibits:verify'](caller, 'case-1', 'ex-1')).toEqual({ ok: true })
    expect(handlers['exhibits:readImage'](caller, 'case-1', 'img-1')).toEqual({ status: 'read' })
    expect(exhibits.readStoredImage).toHaveBeenCalledWith('case-1', 'img-1')
    expect(handlers['manifest:snapshot'](caller, 'case-1')).toEqual({ entries: [] })
  })

  it('checks Case existence and dialog cancellation on staging:upload', async () => {
    const { showOpenDialog, handlers } = setup()
    caseRepo.getCase.mockReturnValueOnce(undefined)

    await expect(handlers['staging:upload'](caller, 'missing')).rejects.toMatchObject({
      code: 'NOT_FOUND'
    })

    caseRepo.getCase.mockReturnValue({ id: 'case-1' })
    await expect(handlers['staging:upload'](caller, 'case-1')).resolves.toEqual([])

    showOpenDialog.mockResolvedValueOnce({ canceled: false, filePaths: ['/tmp/a.pdf'] })
    staging.uploadToStaging.mockResolvedValueOnce([{ id: 's1' }])
    await expect(handlers['staging:upload'](caller, 'case-1')).resolves.toEqual([{ id: 's1' }])
    expect(staging.uploadToStaging).toHaveBeenCalledWith('case-1', ['/tmp/a.pdf'])
  })

  it('validates id lists on staging:commit and staging:discard and forwards enqueueTimestamp', () => {
    const { enqueueExhibitTimestamp, handlers } = setup()

    expect(() => handlers['staging:commit'](caller, 'case-1', 'not-an-array' as never)).toThrow(
      IpcFailure
    )
    expect(() => handlers['staging:discard'](caller, 'case-1', [123] as never)).toThrow(IpcFailure)

    staging.commitStagedFiles.mockReturnValueOnce({ committed: [] })
    handlers['staging:commit'](caller, 'case-1', ['s1'])
    expect(staging.commitStagedFiles).toHaveBeenCalledWith('case-1', ['s1'], {
      enqueueTimestamp: enqueueExhibitTimestamp
    })
  })

  it('parses pooled tool report bytes on staging:readToolReport', async () => {
    const { handlers } = setup()

    await expect(
      handlers['staging:readToolReport'](caller, 'case-1', 7 as never)
    ).rejects.toMatchObject({ code: 'INVALID_STAGING_ID' })

    staging.readPooledReport.mockResolvedValueOnce({ status: 'not_found' })
    await expect(handlers['staging:readToolReport'](caller, 'case-1', 's1')).resolves.toEqual({
      status: 'not_found'
    })

    const bytes = Buffer.from('{}')
    staging.readPooledReport.mockResolvedValueOnce({ status: 'read', bytes })
    readToolReport.mockReturnValueOnce({ kind: 'parsed' })
    await expect(handlers['staging:readToolReport'](caller, 'case-1', 's1')).resolves.toEqual({
      status: 'report',
      report: { kind: 'parsed' }
    })
  })
})
