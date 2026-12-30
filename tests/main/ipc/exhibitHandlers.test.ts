import { beforeEach, describe, expect, it, vi } from 'vitest'
import { IpcFailure } from '@main/ipcWrap'
import type { IpcCaller } from '@main/ipc/handlers'
import type { ExifReader } from '@main/services/exifReader/processClient'
import type { PdfHistoryReader, PdfReader } from '@main/services/pdfReader/processClient'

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
const exhibitCopy = vi.hoisted(() => ({
  copyableExhibit: vi.fn(),
  saveExhibitCopy: vi.fn(),
  suggestedCopyName: vi.fn()
}))
const readToolReport = vi.hoisted(() => vi.fn())
const readStoredPdf = vi.hoisted(() => vi.fn())
const readStoredPdfVersions = vi.hoisted(() => vi.fn())
const readStoredPdfFiles = vi.hoisted(() => vi.fn())
const recordPdfDerivations = vi.hoisted(() => vi.fn())
const readStoredExif = vi.hoisted(() => vi.fn())
const recordExifDerivations = vi.hoisted(() => vi.fn())
const readExhibitReport = vi.hoisted(() => vi.fn())
const reportRecording = vi.hoisted(() => ({
  recordCommittedReports: vi.fn(),
  recordToolReports: vi.fn()
}))

vi.mock('@main/services/db/caseRepo', () => caseRepo)
vi.mock('@main/services/exhibits', () => exhibits)
vi.mock('@main/services/exhibitCopy', () => exhibitCopy)
vi.mock('@main/services/staging', () => staging)
vi.mock('@main/services/pdfReader/storedPdf', () => ({
  readStoredPdf,
  readStoredPdfVersions,
  readStoredPdfFiles
}))
vi.mock('@main/services/pdfReader/derivations', () => ({ recordPdfDerivations }))
vi.mock('@main/services/exifReader/storedExif', () => ({ readStoredExif }))
vi.mock('@main/services/exifReader/derivations', () => ({ recordExifDerivations }))
vi.mock('@main/services/toolReportReading', () => ({ readExhibitReport }))
vi.mock('@main/services/toolReportRecording', () => reportRecording)
vi.mock('../../../src/packages/tool-report/index', () => ({ readToolReport }))

const { exhibitHandlers } = await import('@main/ipc/exhibitHandlers')

const caller: IpcCaller = { send: vi.fn() }

describe('exhibitHandlers', () => {
  function setup(
    pdfReader?: PdfReader,
    exifReader?: ExifReader,
    pdfHistoryReader?: PdfHistoryReader
  ) {
    const showOpenDialog = vi.fn(async () => ({ canceled: true, filePaths: [] as string[] }))
    const showSaveDialog = vi.fn(async () => ({ canceled: true, filePath: '' }))
    const enqueueExhibitTimestamp = vi.fn()
    const rememberRevealOnly = vi.fn()
    const handlers = exhibitHandlers({
      dialog: { showOpenDialog, showSaveDialog },
      rememberRevealOnly,
      enqueueExhibitTimestamp,
      pdfReader,
      exifReader,
      pdfHistoryReader
    })
    return {
      showOpenDialog,
      showSaveDialog,
      rememberRevealOnly,
      enqueueExhibitTimestamp,
      handlers
    }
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

  it('validates id lists on staging:commit and staging:discard and forwards enqueueTimestamp', async () => {
    const { enqueueExhibitTimestamp, handlers } = setup()

    await expect(
      handlers['staging:commit'](caller, 'case-1', 'not-an-array' as never)
    ).rejects.toThrow(IpcFailure)
    expect(() => handlers['staging:discard'](caller, 'case-1', [123] as never)).toThrow(IpcFailure)

    staging.commitStagedFiles.mockResolvedValueOnce({ outcomes: [] })
    recordPdfDerivations.mockResolvedValueOnce([])
    recordExifDerivations.mockResolvedValueOnce([])
    reportRecording.recordCommittedReports.mockResolvedValueOnce([])
    await handlers['staging:commit'](caller, 'case-1', ['s1'])
    expect(staging.commitStagedFiles).toHaveBeenCalledWith('case-1', ['s1'], {
      enqueueTimestamp: enqueueExhibitTimestamp
    })
  })

  it('records what is read from PDFs, images and tool reports once the commit is done, and answers with that', async () => {
    const pdfReader = { read: vi.fn() }
    const exifReader = { read: vi.fn() }
    const outcomes = [{ stagingId: 's1', status: 'refused', reason: 'missing' }]
    const withPdfs = [{ stagingId: 's1', status: 'committed', derivations: [] }]
    const withImages = [{ stagingId: 's1', status: 'committed', derivations: [{}] }]
    staging.commitStagedFiles.mockImplementationOnce(async () => {
      expect(recordPdfDerivations).not.toHaveBeenCalled()
      return { outcomes }
    })
    recordPdfDerivations.mockResolvedValueOnce(withPdfs)
    recordExifDerivations.mockResolvedValueOnce(withImages)
    const withReports = [{ stagingId: 's1', status: 'committed', toolReport: {} }]
    reportRecording.recordCommittedReports.mockResolvedValueOnce(withReports)

    const commit = setup(pdfReader, exifReader).handlers['staging:commit']
    await expect(commit(caller, 'case-1', ['s1'])).resolves.toEqual({ outcomes: withReports })
    expect(recordPdfDerivations).toHaveBeenCalledExactlyOnceWith('case-1', outcomes, pdfReader)
    expect(recordExifDerivations).toHaveBeenCalledExactlyOnceWith('case-1', withPdfs, exifReader)
    expect(reportRecording.recordCommittedReports).toHaveBeenCalledExactlyOnceWith(
      'case-1',
      withImages
    )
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

  it('answers exhibits:readToolReport and exhibits:recordToolReport for one id (#2299)', async () => {
    const { handlers } = setup()
    const read = handlers['exhibits:readToolReport']
    const record = handlers['exhibits:recordToolReport']
    for (const channel of [read, record]) {
      await expect(channel(caller, 'case-1', 7 as never)).rejects.toMatchObject({
        code: 'INVALID_EXHIBIT_ID'
      })
    }
    expect(readExhibitReport).not.toHaveBeenCalled()
    expect(reportRecording.recordToolReports).not.toHaveBeenCalled()

    const refusal = { status: 'refused', reason: 'unverified' }
    readExhibitReport.mockResolvedValueOnce(refusal)
    await expect(read(caller, 'case-1', 'ex-1')).resolves.toBe(refusal)
    expect(readExhibitReport).toHaveBeenCalledExactlyOnceWith('case-1', 'ex-1')

    const recorded = { status: 'recorded', recordCount: 3 }
    reportRecording.recordToolReports.mockResolvedValueOnce(new Map([['ex-1', recorded]]))
    await expect(record(caller, 'case-1', 'ex-1')).resolves.toBe(recorded)
    expect(reportRecording.recordToolReports).toHaveBeenCalledExactlyOnceWith('case-1', ['ex-1'])

    reportRecording.recordToolReports.mockResolvedValueOnce(new Map())
    await expect(record(caller, 'case-1', 'ex-1')).rejects.toThrow('no answer')
  })

  // #1194. The file work itself is tests/main/services/exhibitCopy.test.ts.
  describe('exhibits:saveCopy', () => {
    const exhibit = { id: 'ex-1', name: 'report.pdf' }

    it('writes and permits nothing when the dialog is canceled', async () => {
      const { showSaveDialog, rememberRevealOnly, handlers } = setup()
      exhibitCopy.copyableExhibit.mockReturnValueOnce(exhibit)
      exhibitCopy.suggestedCopyName.mockReturnValueOnce('report.pdf')

      await expect(handlers['exhibits:saveCopy'](caller, 'case-1', 'ex-1')).resolves.toBeNull()
      expect(exhibitCopy.copyableExhibit).toHaveBeenCalledWith('case-1', 'ex-1')
      expect(showSaveDialog).toHaveBeenCalledWith({
        title: 'Save a copy',
        defaultPath: 'report.pdf'
      })
      expect(exhibitCopy.saveExhibitCopy).not.toHaveBeenCalled()
      expect(rememberRevealOnly).not.toHaveBeenCalled()
    })

    it('permits reveal for the chosen path, once the copy is whole', async () => {
      const { showSaveDialog, rememberRevealOnly, handlers } = setup()
      exhibitCopy.copyableExhibit.mockReturnValueOnce(exhibit)
      showSaveDialog.mockResolvedValueOnce({ canceled: false, filePath: '/out/report.pdf' })
      exhibitCopy.saveExhibitCopy.mockImplementationOnce(async () => {
        expect(rememberRevealOnly).not.toHaveBeenCalled()
      })

      await expect(handlers['exhibits:saveCopy'](caller, 'case-1', 'ex-1')).resolves.toBe(
        '/out/report.pdf'
      )
      expect(exhibitCopy.saveExhibitCopy).toHaveBeenCalledWith(exhibit, '/out/report.pdf')
      expect(rememberRevealOnly).toHaveBeenCalledExactlyOnceWith('/out/report.pdf')
    })

    it('permits nothing when the copy fails, and asks for no path when it is refused', async () => {
      const { showSaveDialog, rememberRevealOnly, handlers } = setup()
      exhibitCopy.copyableExhibit.mockReturnValueOnce(exhibit)
      showSaveDialog.mockResolvedValueOnce({ canceled: false, filePath: '/out/report.pdf' })
      exhibitCopy.saveExhibitCopy.mockRejectedValueOnce(new Error('disk full'))
      await expect(handlers['exhibits:saveCopy'](caller, 'case-1', 'ex-1')).rejects.toThrow(
        'disk full'
      )

      showSaveDialog.mockClear()
      exhibitCopy.copyableExhibit.mockImplementationOnce(() => {
        throw new IpcFailure('no such Exhibit')
      })
      await expect(handlers['exhibits:saveCopy'](caller, 'case-1', 'other')).rejects.toThrow(
        'no such Exhibit'
      )
      expect(showSaveDialog).not.toHaveBeenCalled()
      expect(rememberRevealOnly).not.toHaveBeenCalled()
    })
  })

  it('reads a PDF through the reader it was given, and fails with none (#1190)', async () => {
    const pdfReader = { read: vi.fn() }
    readStoredPdf.mockResolvedValueOnce({ status: 'damaged' })
    const read = setup(pdfReader).handlers['exhibits:readPdf']
    await expect(read(caller, 'case-1', 'doc-1')).resolves.toEqual({ status: 'damaged' })
    expect(readStoredPdf).toHaveBeenCalledExactlyOnceWith('case-1', 'doc-1', pdfReader)

    const without = setup().handlers['exhibits:readPdf']
    await expect(without(caller, 'case-1', 'doc-1')).rejects.toThrow('No PDF reader')
  })

  it('reads the history of a PDF through its own reader, and fails with none (#1191)', async () => {
    const history = { readVersions: vi.fn(), readFiles: vi.fn() }
    const reads = [
      ['exhibits:readPdfVersions', readStoredPdfVersions],
      ['exhibits:readPdfFiles', readStoredPdfFiles]
    ] as const
    for (const [channel, readStored] of reads) {
      readStored.mockResolvedValueOnce({ status: 'crashed' })
      const read = setup(undefined, undefined, history).handlers[channel]
      await expect(read(caller, 'case-1', 'doc-1')).resolves.toEqual({ status: 'crashed' })
      expect(readStored).toHaveBeenCalledExactlyOnceWith('case-1', 'doc-1', history)

      const without = setup({ read: vi.fn() }).handlers[channel]
      await expect(without(caller, 'case-1', 'doc-1')).rejects.toThrow('No PDF history reader')
    }
  })

  it('reads EXIF data through the reader it was given, and fails with none (#47)', async () => {
    const exifReader = { read: vi.fn() }
    for (const status of ['read', 'none', 'unreadable', 'missing']) {
      readStoredExif.mockResolvedValueOnce({ status })
      const read = setup(undefined, exifReader).handlers['exhibits:readExif']
      await expect(read(caller, 'case-1', 'img-1')).resolves.toEqual({ status })
      expect(readStoredExif).toHaveBeenLastCalledWith('case-1', 'img-1', exifReader)
    }

    const without = setup().handlers['exhibits:readExif']
    await expect(without(caller, 'case-1', 'img-1')).rejects.toThrow('No EXIF reader')
  })
})
