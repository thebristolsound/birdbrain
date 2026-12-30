import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { IpcFailure } from '@main/ipcWrap'
import type { IpcCaller } from '@main/ipc/handlers'
import { BatchCrossCaseError, UnconfirmedExhibitIdError } from '@main/services/captureLifecycle'
import { OperatorNameRequiredError } from '@main/services/operatorName'
import { MHTML_PARTS_LIMITS } from '@main/services/mhtmlParts'
import type { MhtmlPartsReader } from '@main/services/mhtmlPartsClient'
import type { Capture, MhtmlPartsListing } from '@shared/types'

const REDACTION = { kind: 'redact', id: 'r', x: 1, y: 1, w: 5, h: 5, mode: 'solid' }

const captureRepo = vi.hoisted(() => ({
  listCaptures: vi.fn(),
  getCapture: vi.fn(),
  getCapturesByIds: vi.fn(),
  setFavoriteMany: vi.fn(),
  getCaptureCountsByCase: vi.fn(),
  toggleFavorite: vi.fn(),
  isFavorite: vi.fn(),
  listFavorites: vi.fn()
}))
const exhibitRepo = vi.hoisted(() => ({ getExhibit: vi.fn() }))
const selectorRepo = vi.hoisted(() => ({ getMatchingSelectorsForCase: vi.fn() }))
const annotations = vi.hoisted(() => ({
  getAnnotationsOf: vi.fn(),
  getAnnotationsByAuthor: vi.fn(),
  saveAnnotationsOf: vi.fn(),
  deleteAnnotationsOf: vi.fn(),
  upsertPinOf: vi.fn(),
  deletePinOf: vi.fn(),
  restorePinOf: vi.fn()
}))
const defaultCaptureStore = vi.hoisted(() => ({
  readArtifact: vi.fn(),
  artifactPaths: vi.fn(),
  resolveAbsolute: vi.fn()
}))
const renderCapturePdf = vi.hoisted(() => vi.fn())
const getThumbnail = vi.hoisted(() => vi.fn())
const getCaptureServerPort = vi.hoisted(() => vi.fn())
const getServerToken = vi.hoisted(() => vi.fn(() => 'tok'))
const getStorageRoot = vi.hoisted(() => vi.fn(() => '/storage'))
const resolveTrustedTime = vi.hoisted(() => vi.fn())
const readCaptureLinks = vi.hoisted(() => vi.fn())
const readCaptureMethodFacts = vi.hoisted(() => vi.fn())
const readBackgroundPersonaLabel = vi.hoisted(() => vi.fn())
const readCaptureTimeLimit = vi.hoisted(() => vi.fn())
const logger = vi.hoisted(() => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn() }))
// No Capture of these tests was deleted, unless a test says otherwise.
const captureDeletion = vi.hoisted(() => vi.fn((): { deletedBy: string | null } | null => null))

vi.mock('@main/services/db/captureRepo', () => captureRepo)
vi.mock('@main/services/db/exhibitRepo', () => exhibitRepo)
vi.mock('@main/services/db/selectorRepo', () => selectorRepo)
vi.mock('@main/services/annotations', () => annotations)
vi.mock('@main/services/captureStore', () => ({ defaultCaptureStore }))
vi.mock('@main/services/pdfExport', () => ({ renderCapturePdf }))
vi.mock('@main/services/thumbnails', () => ({ getThumbnail }))
vi.mock('@main/services/captureServer', () => ({ getCaptureServerPort }))
vi.mock('@main/services/serverToken', () => ({ getServerToken }))
vi.mock('@main/services/storage', () => ({ getStorageRoot }))
vi.mock('@main/services/trustedTime', () => ({ resolveTrustedTime }))
vi.mock('@main/services/captureLinks', () => ({ readCaptureLinks }))
vi.mock('@main/services/captureMethodFacts', () => ({
  readCaptureMethodFacts,
  readBackgroundPersonaLabel,
  readCaptureTimeLimit
}))
vi.mock('@main/services/logger', () => ({ logger }))
vi.mock('@main/services/sharing/captureDeletedBy', () => ({ captureDeletion }))

const { captureHandlers } = await import('@main/ipc/captureHandlers')

const caller: IpcCaller = { send: vi.fn() }
const SAMPLE_CAPTURE = {
  id: 'cap-1',
  caseId: 'case-1',
  url: 'https://example.com/',
  title: 'Example / Page',
  hash: 'abc123',
  timestamp: '2026-04-05T12:00:00.000Z',
  format: 'mhtml'
} as Capture

describe('captureHandlers', () => {
  let outDir = ''

  function setup() {
    const showSaveDialog = vi.fn(async () => ({
      canceled: false,
      filePath: join(outDir, 'saved.out')
    }))
    const openExternal = vi.fn(async () => {})
    const captureLifecycle = {
      delete: vi.fn(async () => true),
      deleteMany: vi.fn(async () => ({
        outcomes: [],
        deletedIds: [],
        failedIds: [],
        manifest: { baseIndex: 0, committedEntries: 0 }
      })),
      duplicate: vi.fn(),
      verify: vi.fn()
    }
    const mhtmlParts = { read: vi.fn<MhtmlPartsReader['read']>() }
    const handlers = captureHandlers({
      dialog: { showSaveDialog },
      shell: { openExternal },
      captureLifecycle,
      mhtmlParts
    })
    return { showSaveDialog, openExternal, captureLifecycle, mhtmlParts, handlers }
  }

  beforeEach(() => {
    vi.resetAllMocks()
    outDir = mkdtempSync(join(tmpdir(), 'birdbrain-capture-ipc-'))
    getServerToken.mockReturnValue('tok')
    getStorageRoot.mockReturnValue('/storage')
  })

  afterEach(() => {
    rmSync(outDir, { recursive: true, force: true })
  })

  it('reads signed method facts through the capture handler', () => {
    const { handlers } = setup()
    readCaptureMethodFacts.mockReturnValue({ status: 'withheld' })
    expect(handlers['captures:getMethodFacts'](caller, 'cap-1')).toEqual({ status: 'withheld' })
    expect(readCaptureMethodFacts).toHaveBeenCalledWith('cap-1')
  })

  // #2183: the archive is read and walked in the port's process, never here.
  it('asks the parts process for a stored MHTML and passes its answer or failure on', async () => {
    const { mhtmlParts, handlers } = setup()
    const list = () => handlers['captures:listMhtmlParts'](caller, 'cap-1')
    captureRepo.getCapture.mockReturnValue({ ...SAMPLE_CAPTURE, mhtmlPath: 'case-1/cap-1.mhtml' })
    defaultCaptureStore.resolveAbsolute.mockImplementation((path: string) => `/storage/${path}`)

    const refused: MhtmlPartsListing = {
      status: 'refused',
      readAt: '2026-12-29T00:00:00.000Z',
      refusal: { reason: 'no-mime-header' }
    }
    mhtmlParts.read.mockResolvedValueOnce(refused)
    expect(await list()).toBe(refused)
    expect(mhtmlParts.read).toHaveBeenCalledExactlyOnceWith({
      absolutePath: '/storage/case-1/cap-1.mhtml',
      storedPath: 'case-1/cap-1.mhtml',
      limits: MHTML_PARTS_LIMITS
    })

    const denied = Object.assign(new Error('denied'), { code: 'EACCES' })
    mhtmlParts.read.mockRejectedValueOnce(denied)
    await expect(list()).rejects.toBe(denied)
  })

  it('answers null parts without a process for a Capture with no stored MHTML', async () => {
    const { mhtmlParts, handlers } = setup()
    for (const row of [
      null,
      SAMPLE_CAPTURE,
      { ...SAMPLE_CAPTURE, format: 'html', mhtmlPath: 'x' }
    ]) {
      captureRepo.getCapture.mockReturnValue(row)
      expect(await handlers['captures:listMhtmlParts'](caller, 'cap-1')).toBeNull()
    }
    expect(mhtmlParts.read).not.toHaveBeenCalled()
  })

  it('maps OperatorNameRequiredError on captures:delete without rejecting', async () => {
    const { captureLifecycle, handlers } = setup()
    captureLifecycle.delete.mockRejectedValueOnce(new OperatorNameRequiredError())

    await expect(handlers['captures:delete'](caller, 'cap-1')).resolves.toEqual({
      deleted: false,
      reason: 'operator_name_required'
    })
  })

  it('maps UnconfirmedExhibitIdError on captures:delete without rejecting', async () => {
    const { captureLifecycle, handlers } = setup()
    captureLifecycle.delete.mockRejectedValueOnce(new UnconfirmedExhibitIdError('cap-1'))

    await expect(handlers['captures:delete'](caller, 'cap-1')).resolves.toEqual({
      deleted: false,
      reason: 'unconfirmed_id'
    })
  })

  it('maps BatchCrossCaseError on captures:deleteMany to BATCH_CROSS_CASE', async () => {
    const { captureLifecycle, handlers } = setup()
    captureLifecycle.deleteMany.mockRejectedValueOnce(new BatchCrossCaseError(['cap-2']))

    await expect(
      handlers['captures:deleteMany'](caller, { caseId: 'case-1', captureIds: ['cap-2'] })
    ).rejects.toMatchObject({ code: 'BATCH_CROSS_CASE' })
  })

  it('validates favorite flag and same-case ownership on captures:setFavoriteMany', () => {
    const { handlers } = setup()

    expect(() =>
      handlers['captures:setFavoriteMany'](caller, {
        caseId: 'case-1',
        captureIds: ['cap-1'],
        favorite: 'yes' as unknown as boolean
      })
    ).toThrow(IpcFailure)

    captureRepo.getCapturesByIds.mockReturnValueOnce([SAMPLE_CAPTURE])
    captureRepo.setFavoriteMany.mockReturnValueOnce(1)
    expect(
      handlers['captures:setFavoriteMany'](caller, {
        caseId: 'case-1',
        captureIds: ['cap-1'],
        favorite: true
      })
    ).toEqual({ affected: 1 })
  })

  it('writes the capture archive on captures:download and returns null when cancelled', async () => {
    const { showSaveDialog, handlers } = setup()
    captureRepo.getCapture.mockReturnValue(SAMPLE_CAPTURE)
    defaultCaptureStore.readArtifact.mockReturnValue(Buffer.from('mhtml-data'))

    const saved = await handlers['captures:download'](caller, 'cap-1')
    expect(saved).toBe(join(outDir, 'saved.out'))
    expect(readFileSync(saved!, 'utf-8')).toBe('mhtml-data')

    showSaveDialog.mockResolvedValueOnce({ canceled: true, filePath: '' })
    await expect(handlers['captures:download'](caller, 'cap-1')).resolves.toBeNull()
  })

  it('renders and writes a PDF with the trusted time and Persona the manifest holds on captures:downloadPdf', async () => {
    const { handlers } = setup()
    const mhtmlPath = join(outDir, 'cap-1.mhtml')
    writeFileSync(mhtmlPath, 'mhtml-bytes')
    captureRepo.getCapture.mockReturnValue(SAMPLE_CAPTURE)
    defaultCaptureStore.artifactPaths.mockReturnValue({ abs: mhtmlPath })
    exhibitRepo.getExhibit.mockReturnValue({ authorInstallationId: 'inst-alice' })
    const trustedTime = { trustedTime: 'pending' }
    const timeLimit = { stampedAt: '2026-04-05T12:01:00.000Z', stampIndex: 1 }
    resolveTrustedTime.mockReturnValue(trustedTime)
    readBackgroundPersonaLabel.mockReturnValue('Harbor Desk')
    readCaptureTimeLimit.mockReturnValue(timeLimit)
    renderCapturePdf.mockResolvedValue(Buffer.from('%PDF-1.7'))

    const saved = await handlers['captures:downloadPdf'](caller, 'cap-1')
    expect(saved).toBe(join(outDir, 'saved.out'))
    expect(resolveTrustedTime).toHaveBeenCalledWith('/storage/case-1', 'abc123', 'inst-alice')
    expect(readBackgroundPersonaLabel).toHaveBeenCalledWith(SAMPLE_CAPTURE)
    expect(readCaptureTimeLimit).toHaveBeenCalledWith(SAMPLE_CAPTURE)
    expect(renderCapturePdf).toHaveBeenCalledWith(
      SAMPLE_CAPTURE,
      mhtmlPath,
      trustedTime,
      'Harbor Desk',
      timeLimit
    )
    expect(readFileSync(saved!, 'utf-8')).toBe('%PDF-1.7')
  })

  it('asks for no time limit on captures:downloadPdf when the Capture has its own token', async () => {
    const { handlers } = setup()
    const mhtmlPath = join(outDir, 'cap-1.mhtml')
    writeFileSync(mhtmlPath, 'mhtml-bytes')
    captureRepo.getCapture.mockReturnValue(SAMPLE_CAPTURE)
    defaultCaptureStore.artifactPaths.mockReturnValue({ abs: mhtmlPath })
    const trustedTime = { trustedTime: 'rfc3161', stampedAt: '2026-04-05T12:01:00.000Z' }
    resolveTrustedTime.mockReturnValue(trustedTime)
    readBackgroundPersonaLabel.mockReturnValue(null)
    renderCapturePdf.mockResolvedValue(Buffer.from('%PDF-1.7'))

    await handlers['captures:downloadPdf'](caller, 'cap-1')
    expect(readCaptureTimeLimit).not.toHaveBeenCalled()
    expect(renderCapturePdf).toHaveBeenCalledWith(
      SAMPLE_CAPTURE,
      mhtmlPath,
      trustedTime,
      null,
      null
    )
  })

  it.each([
    ['the trusted time', resolveTrustedTime],
    ['the Persona', readBackgroundPersonaLabel],
    ['the time limit', readCaptureTimeLimit]
  ])(
    'writes no PDF, says why and logs the cause on captures:downloadPdf when the signed records cannot be read for %s',
    async (_, read) => {
      const { handlers } = setup()
      const mhtmlPath = join(outDir, 'cap-1.mhtml')
      writeFileSync(mhtmlPath, 'mhtml-bytes')
      captureRepo.getCapture.mockReturnValue(SAMPLE_CAPTURE)
      defaultCaptureStore.artifactPaths.mockReturnValue({ abs: mhtmlPath })
      const cause = Object.assign(new Error('EISDIR: illegal operation on a directory, read'), {
        code: 'EISDIR'
      })
      resolveTrustedTime.mockReturnValue({ trustedTime: 'none' })
      read.mockImplementation(() => {
        throw cause
      })

      const failure = await Promise.resolve(
        handlers['captures:downloadPdf'](caller, 'cap-1')
      ).catch((err: unknown) => err)
      expect(failure).toBeInstanceOf(IpcFailure)
      expect(failure).toMatchObject({
        code: 'PDF_PERSONA_UNREADABLE',
        message:
          "No PDF was written. Birdbrain could not read the Case's signed records, so it cannot " +
          'tell whether this Capture was taken under a Persona.'
      })
      expect(logger.warn).toHaveBeenCalledExactlyOnceWith(
        'ipc',
        'ipc.request_refused',
        { channel: 'captures:downloadPdf', captureId: 'cap-1' },
        cause
      )
      expect(renderCapturePdf).not.toHaveBeenCalled()
      expect(existsSync(join(outDir, 'saved.out'))).toBe(false)
    }
  )

  it('resolves trusted time from the manifest with the recorded author on captures:trustedTime', () => {
    const { handlers } = setup()
    const stamped = {
      trustedTime: 'rfc3161',
      tsaName: 'tsa.example.net',
      stampedAt: '2026-04-05T12:00:04.000Z'
    }
    captureRepo.getCapture.mockReturnValue(SAMPLE_CAPTURE)
    exhibitRepo.getExhibit.mockReturnValue({ authorInstallationId: 'inst-alice' })
    resolveTrustedTime.mockReturnValue(stamped)

    expect(handlers['captures:trustedTime'](caller, 'cap-1')).toEqual(stamped)
    expect(exhibitRepo.getExhibit).toHaveBeenCalledWith('cap-1')
    expect(resolveTrustedTime).toHaveBeenCalledExactlyOnceWith(
      '/storage/case-1',
      'abc123',
      'inst-alice'
    )
  })

  it('answers null for an unknown id on captures:trustedTime without reading a manifest', () => {
    const { handlers } = setup()
    captureRepo.getCapture.mockReturnValue(undefined)

    expect(handlers['captures:trustedTime'](caller, 'missing')).toBeNull()
    expect(getStorageRoot).not.toHaveBeenCalled()
    expect(resolveTrustedTime).not.toHaveBeenCalled()
  })

  it('allows only http and https URLs on captures:openExternal', async () => {
    const { openExternal, handlers } = setup()

    await handlers['captures:openExternal'](caller, 'https://example.com/path')
    expect(openExternal).toHaveBeenCalledWith('https://example.com/path')

    await expect(handlers['captures:openExternal'](caller, 'not a url')).rejects.toMatchObject({
      code: 'INVALID_URL'
    })
    await expect(
      handlers['captures:openExternal'](caller, 'file:///etc/passwd')
    ).rejects.toMatchObject({ code: 'INVALID_URL_PROTOCOL' })
    expect(openExternal).toHaveBeenCalledTimes(1)
  })

  it('reports capture server not running on self-tests when port is null', async () => {
    const { handlers } = setup()
    getCaptureServerPort.mockReturnValue(null)

    await expect(handlers['captures:testPipeline'](caller)).resolves.toEqual({
      success: false,
      durationMs: 0,
      error: 'Capture server is not running'
    })
    await expect(handlers['captures:testHttp'](caller)).resolves.toMatchObject({
      success: false,
      error: 'Capture server is not running'
    })
  })

  it('reads the matching Selectors of the Case it is given', () => {
    const { handlers } = setup()
    const matches = { 'cap-1': [{ id: 's1' }] }
    selectorRepo.getMatchingSelectorsForCase.mockReturnValue(matches)
    expect(handlers['captures:matchingSelectorsForCase'](caller, 'case-1')).toBe(matches)
    expect(selectorRepo.getMatchingSelectorsForCase).toHaveBeenCalledExactlyOnceWith('case-1')
  })

  it('passes persist: false to getThumbnail for received captures', async () => {
    const { handlers } = setup()
    captureRepo.getCapture.mockReturnValue(SAMPLE_CAPTURE)
    exhibitRepo.getExhibit.mockReturnValue({ authorInstallationId: 'inst-peer' })
    getThumbnail.mockResolvedValue(Buffer.from('thumb'))

    const result = await handlers['captures:getThumbnail'](caller, 'cap-1')
    expect(result).toBe(Buffer.from('thumb').toString('base64'))
    expect(getThumbnail).toHaveBeenCalledWith('case-1', 'cap-1', defaultCaptureStore, {
      persist: false
    })
  })

  // The report draws no image Exhibit.
  it('answers for an image Exhibit with its annotations alone', () => {
    const { handlers } = setup()
    const bundle = { annotations: null, pins: [], deletedPins: [] }
    annotations.getAnnotationsOf.mockReturnValue(bundle)
    expect(handlers['annotations:get'](caller, 'image-1')).toEqual(bundle)
  })

  it('forwards all six annotations:* channels to the annotations module, which routes by id', () => {
    const { handlers } = setup()
    // #2546: the editor's read carries every other author's layer beside this installation's.
    annotations.getAnnotationsOf.mockReturnValue({ annotations: null, pins: [], others: [] })
    // #2549: and why the report could not draw them, as the export finds it.
    annotations.getAnnotationsByAuthor.mockReturnValue([
      {
        own: false,
        name: 'B',
        hue: 1,
        verified: false,
        received: false,
        shapes: [REDACTION],
        pins: [],
        deletedPinIds: []
      }
    ])
    annotations.saveAnnotationsOf.mockReturnValue({ id: 'ann-1' })
    annotations.upsertPinOf.mockReturnValue({ id: 'pin-1' })

    expect(handlers['annotations:get'](caller, 'cap-1')).toEqual({
      annotations: null,
      pins: [],
      others: [],
      undrawn: { reason: 'The signature of a Redaction by B does not verify.', redaction: true }
    })
    expect(annotations.getAnnotationsOf).toHaveBeenCalledWith('cap-1', '/storage')
    expect(
      handlers['annotations:save'](caller, {
        captureId: 'cap-1',
        shapes: [],
        imageWidth: 100,
        imageHeight: 100
      })
    ).toEqual({ id: 'ann-1' })
    expect(handlers['annotations:upsertPin'](caller, { captureId: 'cap-1', body: 'note' })).toEqual(
      { id: 'pin-1' }
    )
    handlers['annotations:deletePin'](caller, 'pin-1', 'cap-1')
    annotations.restorePinOf.mockReturnValue({ id: 'pin-1', number: 1 })
    expect(handlers['annotations:restorePin'](caller, 'pin-1', 'cap-1')).toEqual({
      id: 'pin-1',
      number: 1
    })
    handlers['annotations:delete'](caller, 'cap-1')

    expect(annotations.deletePinOf).toHaveBeenCalledWith('pin-1', 'cap-1')
    expect(annotations.restorePinOf).toHaveBeenCalledWith('pin-1', 'cap-1')
    expect(annotations.deleteAnnotationsOf).toHaveBeenCalledWith('cap-1')
  })

  it('passes on a refused save of a Capture this database holds unchanged', () => {
    const { handlers } = setup()
    const refused = Object.assign(new Error('attempt to write a readonly database'), {
      code: 'SQLITE_READONLY'
    })
    annotations.saveAnnotationsOf.mockImplementation(() => {
      throw refused
    })
    expect(() =>
      handlers['annotations:save'](caller, {
        captureId: 'cap-1',
        shapes: [],
        imageWidth: 100,
        imageHeight: 100
      })
    ).toThrow(refused)
    expect(captureDeletion).toHaveBeenCalledWith('cap-1', '/storage')
  })

  // #2535: the editor's banner names the member who deleted the Capture.
  it.each([
    ['names the member who deleted it', 'R. Vance'],
    ['names nobody when no other member did', null]
  ])('refuses a save of a Capture deleted from a Shared Case, and %s', (_title, deletedBy) => {
    const { handlers } = setup()
    annotations.saveAnnotationsOf.mockImplementation(() => {
      throw Object.assign(new Error('FOREIGN KEY constraint failed'), {
        code: 'SQLITE_CONSTRAINT_FOREIGNKEY'
      })
    })
    captureDeletion.mockReturnValueOnce({ deletedBy })
    let thrown: unknown
    try {
      handlers['annotations:save'](caller, {
        captureId: 'cap-1',
        shapes: [],
        imageWidth: 100,
        imageHeight: 100
      })
    } catch (err) {
      thrown = err
    }
    expect(thrown).toBeInstanceOf(IpcFailure)
    expect(thrown).toMatchObject({ code: 'CAPTURE_DELETED', message: deletedBy ?? '' })
  })

  it('passes the save refusal on when finding who deleted the Capture fails too', () => {
    const { handlers } = setup()
    const refused = Object.assign(new Error('database or disk is full'), { code: 'SQLITE_FULL' })
    annotations.saveAnnotationsOf.mockImplementation(() => {
      throw refused
    })
    captureDeletion.mockImplementationOnce(() => {
      throw new Error('EACCES: permission denied')
    })
    expect(() =>
      handlers['annotations:save'](caller, {
        captureId: 'cap-1',
        shapes: [],
        imageWidth: 100,
        imageHeight: 100
      })
    ).toThrow(refused)
  })
})
