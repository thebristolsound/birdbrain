import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { CaptureLifecycle } from '@main/services/captureLifecycle'
import type { IpcCaller } from '@main/ipc/handlers'
import type { ExportOptions, UndrawnCapture } from '@shared/types'

// The export handlers, called from their table with a fake save dialog. The
// export service is replaced, as tests/main/ipcHandlers.test.ts replaces it:
// what is under test is what the handlers pass to it and do around it.
const generateReport = vi.hoisted(() => vi.fn())
const getExportPreflight = vi.hoisted(() => vi.fn())
const findUndrawnAnnotations = vi.hoisted(() => vi.fn())
const UndrawnAnnotations = vi.hoisted(
  () =>
    class extends Error {
      constructor(public readonly captures: UndrawnCapture[]) {
        super('undrawn')
      }
    }
)
vi.mock('@main/services/export', () => ({
  findUndrawnAnnotations,
  generateReport,
  getExportPreflight,
  UndrawnAnnotations
}))

const { exportHandlers } = await import('@main/ipc/exportHandlers')

const captureLifecycle = {} as CaptureLifecycle
const options: ExportOptions = {
  format: 'zip',
  exportClass: 'evidence',
  include: {
    captures: true,
    screenshots: true,
    auditTrail: true,
    notes: false,
    annotations: 'none'
  },
  outputPath: ''
}

function setup() {
  const showSaveDialog = vi.fn(async () => ({ canceled: false, filePath: '/out/evidence.zip' }))
  const remember = vi.fn()
  const send = vi.fn()
  const caller: IpcCaller = { send }
  const handlers = exportHandlers({ dialog: { showSaveDialog }, captureLifecycle, remember })
  return { showSaveDialog, remember, send, caller, handlers }
}

describe('exportHandlers', () => {
  beforeEach(() => {
    generateReport.mockReset()
    getExportPreflight.mockReset()
    generateReport.mockResolvedValue(undefined)
    findUndrawnAnnotations.mockReset()
    findUndrawnAnnotations.mockReturnValue([])
  })

  it('asks the export service for the preflight of a Case or a selection', () => {
    const { caller, handlers } = setup()
    getExportPreflight.mockReturnValue({ captureCount: 2 })

    expect(handlers['export:preflight'](caller, 'case-1', ['a', 'b'])).toEqual({ captureCount: 2 })
    expect(getExportPreflight).toHaveBeenCalledWith('case-1', ['a', 'b'])
  })

  it('writes to the file the dialog gave, then permits revealing it', async () => {
    const { remember, caller, handlers } = setup()

    await expect(handlers['export:generate'](caller, 'case-1', options)).resolves.toEqual({
      canceled: false,
      filePath: '/out/evidence.zip'
    })
    expect(generateReport).toHaveBeenCalledWith(
      'case-1',
      { ...options, outputPath: '/out/evidence.zip' },
      captureLifecycle,
      expect.any(Function)
    )
    expect(remember).toHaveBeenCalledWith('/out/evidence.zip')
  })

  it('writes nothing and permits nothing when the dialog is cancelled', async () => {
    const { showSaveDialog, remember, caller, handlers } = setup()
    showSaveDialog.mockResolvedValueOnce({ canceled: true, filePath: '' })

    await expect(handlers['export:generate'](caller, 'case-1', options)).resolves.toEqual({
      canceled: true
    })
    expect(generateReport).not.toHaveBeenCalled()
    expect(remember).not.toHaveBeenCalled()
  })

  const UNDRAWN: UndrawnCapture[] = [
    { captureId: 'a', citation: '1', title: 'Page', reason: 'No.', redaction: false }
  ]

  it('answers with what it cannot draw before it asks for a file', async () => {
    const { showSaveDialog, caller, handlers } = setup()
    findUndrawnAnnotations.mockReturnValue(UNDRAWN)

    await expect(handlers['export:generate'](caller, 'case-1', options)).resolves.toEqual({
      canceled: false,
      undrawn: UNDRAWN
    })
    expect(findUndrawnAnnotations).toHaveBeenCalledWith('case-1', options)
    expect(showSaveDialog).not.toHaveBeenCalled()
    expect(generateReport).not.toHaveBeenCalled()
  })

  it('answers with what failed as it was drawn, and permits revealing nothing', async () => {
    const { remember, caller, handlers } = setup()
    generateReport.mockRejectedValueOnce(new UndrawnAnnotations(UNDRAWN))

    await expect(handlers['export:generate'](caller, 'case-1', options)).resolves.toEqual({
      canceled: false,
      undrawn: UNDRAWN
    })
    expect(remember).not.toHaveBeenCalled()
  })

  it('does not permit revealing a file whose export failed', async () => {
    const { remember, caller, handlers } = setup()
    generateReport.mockRejectedValueOnce(new Error('disk full'))

    await expect(handlers['export:generate'](caller, 'case-1', options)).rejects.toThrow(
      'disk full'
    )
    expect(remember).not.toHaveBeenCalled()
  })

  it("sends the export's progress to the window that asked", async () => {
    const { send, caller, handlers } = setup()
    generateReport.mockImplementationOnce(
      async (
        _caseId: string,
        _options: ExportOptions,
        _lifecycle: CaptureLifecycle,
        onProgress: (step: string, percent: number) => void
      ) => {
        onProgress('Verifying capture 1 of 2...', 30)
      }
    )

    await handlers['export:generate'](caller, 'case-1', options)
    expect(send).toHaveBeenCalledWith('event:exportProgress', {
      caseId: 'case-1',
      step: 'Verifying capture 1 of 2...',
      percent: 30
    })
  })

  it('offers a zip and nothing else, named for the class asked for', async () => {
    const { showSaveDialog, caller, handlers } = setup()

    await handlers['export:generate'](caller, 'case-1', options)
    expect(showSaveDialog).toHaveBeenLastCalledWith({
      defaultPath: 'evidence.zip',
      filters: [{ name: 'Evidence Package', extensions: ['zip'] }]
    })
    await handlers['export:generate'](caller, 'case-1', {
      ...options,
      exportClass: 'working-copy'
    })
    expect(showSaveDialog).toHaveBeenLastCalledWith({
      defaultPath: 'working-copy.zip',
      filters: [{ name: 'Working Copy (non-evidentiary)', extensions: ['zip'] }]
    })
    await handlers['export:generate'](caller, 'case-1', {
      ...options,
      exportClass: 'working-copy',
      outputPath: '/chosen/before.zip'
    })
    expect(showSaveDialog).toHaveBeenLastCalledWith({
      defaultPath: '/chosen/before.zip',
      filters: [{ name: 'Working Copy (non-evidentiary)', extensions: ['zip'] }]
    })
  })
})
