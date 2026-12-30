import { beforeEach, describe, expect, it, vi } from 'vitest'
import { IpcFailure } from '@main/ipcWrap'
import { logger } from '@main/services/logger'
import { ArchiveDecryptError } from '@main/services/archiveEncryption'
import type { IpcCaller } from '@main/ipc/handlers'

// Case handlers called from their table with fakes: the ones that use a port (a
// dialog, the session, the reveal list or the calling window), and the recent
// activity and automatic capture policy ones. The services they call are
// replaced: what is under test is what a handler does around them.
const caseRepo = vi.hoisted(() => ({
  getCase: vi.fn(),
  deleteCase: vi.fn(),
  getAutoCapturePolicy: vi.fn(),
  setAutoCapturePolicy: vi.fn()
}))
const listRecentActivity = vi.hoisted(() => vi.fn())
const archive = vi.hoisted(() => ({
  exportCaseArchive: vi.fn(),
  inspectCaseArchive: vi.fn(),
  inspectEncryptedCaseArchive: vi.fn(),
  importCaseArchive: vi.fn()
}))
const deleteDemoCase = vi.hoisted(() => vi.fn())
const ensureCaseFields = vi.hoisted(() => vi.fn())
const storage = vi.hoisted(() => ({ deletableCaseDir: vi.fn(), removeCaseDir: vi.fn() }))
vi.mock('@main/services/db/caseRepo', () => caseRepo)
vi.mock('@main/services/db/activityRepo', () => ({ listRecentActivity }))
vi.mock('@main/services/caseArchive', () => archive)
vi.mock('@main/services/demoCase', () => ({ deleteDemoCase }))
vi.mock('@main/services/search/fieldIndex', () => ({ ensureCaseFields }))
vi.mock('@main/services/storage', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@main/services/storage')>()),
  ...storage
}))

const { caseHandlers } = await import('@main/ipc/caseHandlers')

type Progress = (step: string, percent: number) => void

function setup(activeCaseId: string | null = null) {
  const showSaveDialog = vi.fn(async () => ({ canceled: false, filePath: '/out/harbor.birdbrain' }))
  const showOpenDialog = vi.fn(async () => ({
    canceled: false,
    filePaths: ['/in/harbor.birdbrain']
  }))
  const sessionService = {
    snapshot: vi.fn(() => ({ activeCaseId })),
    deactivateCase: vi.fn()
  }
  const remember = vi.fn()
  const send = vi.fn()
  const caller: IpcCaller = { send }
  const handlers = caseHandlers({
    dialog: { showSaveDialog, showOpenDialog },
    sessionService: sessionService as never,
    remember
  })
  return { showSaveDialog, showOpenDialog, sessionService, remember, send, caller, handlers }
}

describe('caseHandlers', () => {
  beforeEach(() => {
    vi.resetAllMocks()
    ensureCaseFields.mockResolvedValue(undefined)
    storage.deletableCaseDir.mockImplementation((id: string) => `/storage/${id}`)
  })

  describe('cases:exportArchive', () => {
    it('refuses a Case that does not exist before any dialog opens', async () => {
      const { showSaveDialog, caller, handlers } = setup()
      caseRepo.getCase.mockReturnValue(undefined)

      const call = handlers['cases:exportArchive'](caller, 'gone')
      await expect(call).rejects.toBeInstanceOf(IpcFailure)
      await expect(call).rejects.toMatchObject({ message: 'Case not found', code: 'NOT_FOUND' })
      expect(showSaveDialog).not.toHaveBeenCalled()
    })

    it('offers a file named after the Case, and writes nothing when the dialog is cancelled', async () => {
      const { showSaveDialog, remember, caller, handlers } = setup()
      caseRepo.getCase.mockReturnValue({ id: 'case-1', name: 'Harbor / North' })
      showSaveDialog.mockResolvedValueOnce({ canceled: true, filePath: '' })

      await expect(handlers['cases:exportArchive'](caller, 'case-1')).resolves.toEqual({
        canceled: true
      })
      expect(showSaveDialog).toHaveBeenCalledWith({
        defaultPath: expect.stringMatching(/^Harbor.*North\.birdbrain$/),
        filters: [{ name: 'Birdbrain Case Archive', extensions: ['birdbrain'] }]
      })
      expect(archive.exportCaseArchive).not.toHaveBeenCalled()
      expect(remember).not.toHaveBeenCalled()
    })

    it('writes the archive, sends its progress to the caller and permits revealing it', async () => {
      const { remember, send, caller, handlers } = setup()
      caseRepo.getCase.mockReturnValue({ id: 'case-1', name: 'Harbor' })
      archive.exportCaseArchive.mockImplementationOnce(
        async (_caseId: string, _path: string, onProgress: Progress) => onProgress('Packing', 50)
      )

      await expect(handlers['cases:exportArchive'](caller, 'case-1')).resolves.toEqual({
        canceled: false,
        filePath: '/out/harbor.birdbrain'
      })
      expect(archive.exportCaseArchive).toHaveBeenCalledWith(
        'case-1',
        '/out/harbor.birdbrain',
        expect.any(Function)
      )
      expect(send).toHaveBeenCalledWith('event:archiveProgress', {
        caseId: 'case-1',
        step: 'Packing',
        percent: 50
      })
      expect(remember).toHaveBeenCalledWith('/out/harbor.birdbrain')
    })

    describe('with a passphrase (#418)', () => {
      const PASSPHRASE = '  brass anchor  tidal maple '

      it('offers an age file and hands the passphrase to the export as it was typed', async () => {
        const { showSaveDialog, caller, handlers } = setup()
        caseRepo.getCase.mockReturnValue({ id: 'case-1', name: 'Harbor' })

        await handlers['cases:exportArchive'](caller, 'case-1', PASSPHRASE)
        expect(showSaveDialog).toHaveBeenCalledWith({
          defaultPath: 'Harbor.birdbrain.age',
          filters: [{ name: 'Encrypted Birdbrain Case Archive', extensions: ['age'] }]
        })
        expect(archive.exportCaseArchive).toHaveBeenCalledWith(
          'case-1',
          '/out/harbor.birdbrain',
          expect.any(Function),
          PASSPHRASE
        )
      })

      // `null` stands for a window the compiler did not check. It must not mean "unencrypted".
      it.each(['', null])('refuses %j before any dialog opens', async (value) => {
        const { showSaveDialog, caller, handlers } = setup()
        caseRepo.getCase.mockReturnValue({ id: 'case-1', name: 'Harbor' })

        const call = handlers['cases:exportArchive'](caller, 'case-1', value as string)
        await expect(call).rejects.toBeInstanceOf(IpcFailure)
        await expect(call).rejects.toMatchObject({ code: 'EMPTY_PASSPHRASE' })
        expect(showSaveDialog).not.toHaveBeenCalled()
        expect(archive.exportCaseArchive).not.toHaveBeenCalled()
      })

      it.each([
        ['succeeds', async () => undefined],
        ['fails', async () => Promise.reject(new Error('disk full'))]
      ])('puts it in no log line, event or answer when the export %s', async (_, run) => {
        const levels = (['info', 'warn', 'error'] as const).map((level) =>
          vi.spyOn(logger, level).mockReturnValue('')
        )
        const { send, remember, caller, handlers } = setup()
        caseRepo.getCase.mockReturnValue({ id: 'case-1', name: 'Harbor' })
        archive.exportCaseArchive.mockImplementationOnce(
          async (_caseId: string, _path: string, onProgress: Progress) => {
            onProgress('Packing', 50)
            await run()
          }
        )

        let answer: string
        try {
          answer = JSON.stringify(
            await handlers['cases:exportArchive'](caller, 'case-1', PASSPHRASE)
          )
        } catch (err) {
          answer = String((err as Error).stack)
        }
        const said = [...levels, send, remember].flatMap((spy) => spy.mock.calls)
        expect(JSON.stringify(said)).not.toContain(PASSPHRASE.trim())
        expect(answer).not.toContain(PASSPHRASE.trim())
      })
    })

    it('does not permit revealing an archive whose export failed', async () => {
      const { remember, caller, handlers } = setup()
      caseRepo.getCase.mockReturnValue({ id: 'case-1', name: 'Harbor' })
      archive.exportCaseArchive.mockRejectedValueOnce(new Error('disk full'))

      await expect(handlers['cases:exportArchive'](caller, 'case-1')).rejects.toThrow('disk full')
      expect(remember).not.toHaveBeenCalled()
    })
  })

  describe('cases:inspectArchive', () => {
    it('inspects the file the dialog gave', async () => {
      const { caller, handlers } = setup()
      archive.inspectCaseArchive.mockResolvedValue({ caseName: 'Harbor' })

      await expect(handlers['cases:inspectArchive'](caller)).resolves.toEqual({
        caseName: 'Harbor'
      })
      expect(archive.inspectCaseArchive).toHaveBeenCalledWith('/in/harbor.birdbrain')
    })

    it('answers null and reads nothing when the dialog is cancelled', async () => {
      const { showOpenDialog, caller, handlers } = setup()
      showOpenDialog.mockResolvedValueOnce({ canceled: true, filePaths: [] })

      await expect(handlers['cases:inspectArchive'](caller)).resolves.toBeNull()
      expect(archive.inspectCaseArchive).not.toHaveBeenCalled()
    })

    it('offers encrypted archives too, and says only that one is encrypted (#418)', async () => {
      const { showOpenDialog, caller, handlers } = setup()
      archive.inspectCaseArchive.mockImplementation(() => {
        throw new ArchiveDecryptError('not-opened')
      })

      await expect(handlers['cases:inspectArchive'](caller)).resolves.toEqual({
        archivePath: '/in/harbor.birdbrain',
        encrypted: true
      })
      expect(showOpenDialog).toHaveBeenCalledWith(
        expect.objectContaining({
          filters: [{ name: 'Birdbrain Case Archive', extensions: ['birdbrain', 'age'] }]
        })
      )
    })

    it('does not answer that a file is encrypted when it could not be read', async () => {
      const { caller, handlers } = setup()
      archive.inspectCaseArchive.mockImplementation(() => {
        throw new Error('Not a valid Birdbrain archive')
      })
      await expect(handlers['cases:inspectArchive'](caller)).rejects.toThrow(
        'Not a valid Birdbrain archive'
      )
    })
  })

  describe('an encrypted Case Archive (#418)', () => {
    const PASSPHRASE = '  brass anchor  tidal maple '
    const PATH = '/in/harbor.birdbrain.age'

    it('opens it with the passphrase as it was typed', async () => {
      const { caller, handlers } = setup()
      archive.inspectEncryptedCaseArchive.mockResolvedValue({ caseName: 'Harbor' })

      await expect(
        handlers['cases:openEncryptedArchive'](caller, PATH, PASSPHRASE)
      ).resolves.toEqual({ caseName: 'Harbor' })
      expect(archive.inspectEncryptedCaseArchive).toHaveBeenCalledWith(PATH, PASSPHRASE)
    })

    it('imports it with the passphrase as it was typed', async () => {
      const { caller, handlers } = setup()
      archive.importCaseArchive.mockResolvedValue({ newCaseId: 'case-2' })

      await handlers['cases:importArchive'](caller, PATH, false, PASSPHRASE)
      expect(archive.importCaseArchive).toHaveBeenCalledWith(
        PATH,
        { overrideTamper: false, passphrase: PASSPHRASE },
        expect.any(Function)
      )
    })

    it.each(['passphrase-or-header', 'unsupported-lock', 'contents', 'encrypted-again'] as const)(
      'refuses a file with the problem %s, and puts the passphrase in no log line or answer',
      async (problem) => {
        const levels = (['info', 'warn', 'error'] as const).map((level) =>
          vi.spyOn(logger, level).mockReturnValue('')
        )
        const { send, caller, handlers } = setup()
        const failure = new ArchiveDecryptError(problem)
        archive.inspectEncryptedCaseArchive.mockRejectedValue(failure)
        archive.importCaseArchive.mockRejectedValue(failure)

        for (const call of [
          () => handlers['cases:openEncryptedArchive'](caller, PATH, PASSPHRASE),
          () => handlers['cases:importArchive'](caller, PATH, false, PASSPHRASE)
        ]) {
          const refusal = await Promise.resolve(call()).catch((err: unknown) => err)
          expect(refusal).toBeInstanceOf(IpcFailure)
          expect(refusal).toMatchObject({ code: problem, message: failure.message })
          expect(String((refusal as Error).stack)).not.toContain(PASSPHRASE.trim())
        }
        const said = [...levels, send].flatMap((spy) => spy.mock.calls)
        expect(JSON.stringify(said)).not.toContain(PASSPHRASE.trim())
      }
    )
  })

  describe('cases:importArchive', () => {
    it('imports, sends progress to the caller, and starts the field build without waiting', async () => {
      const { send, caller, handlers } = setup()
      archive.importCaseArchive.mockImplementationOnce(
        async (_path: string, _options: unknown, onProgress: Progress) => {
          onProgress('Verifying', 20)
          return { newCaseId: 'case-2' }
        }
      )
      // A field build that never settles must not hold the import open.
      ensureCaseFields.mockReturnValue(new Promise(() => {}))

      await expect(
        handlers['cases:importArchive'](caller, '/in/harbor.birdbrain', true)
      ).resolves.toEqual({ newCaseId: 'case-2' })
      expect(archive.importCaseArchive).toHaveBeenCalledWith(
        '/in/harbor.birdbrain',
        { overrideTamper: true },
        expect.any(Function)
      )
      expect(send).toHaveBeenCalledWith('event:archiveProgress', { step: 'Verifying', percent: 20 })
      expect(ensureCaseFields).toHaveBeenCalledWith('case-2')
    })
  })

  describe('cases:recentActivity', () => {
    it('reads as many rows as the caller asked for', () => {
      const { caller, handlers } = setup()
      listRecentActivity.mockReturnValue([{ id: 'event-1' }])

      expect(handlers['cases:recentActivity'](caller, 5)).toEqual([{ id: 'event-1' }])
      expect(listRecentActivity).toHaveBeenCalledWith(5)
    })
  })

  describe('the automatic capture policy', () => {
    const BAD_PATTERN = '/[unclosed/'
    const policy = { exclusions: ['example.com/private/*'], mode: 'stack' as const }

    it('reads the policy of the Case it is given', () => {
      const { caller, handlers } = setup()
      caseRepo.getAutoCapturePolicy.mockReturnValue(policy)

      expect(handlers['cases:getAutoCapturePolicy'](caller, 'case-1')).toBe(policy)
      expect(caseRepo.getAutoCapturePolicy).toHaveBeenCalledWith('case-1')
    })

    it('saves a policy whose exclusions all compile', () => {
      const { caller, handlers } = setup()
      caseRepo.setAutoCapturePolicy.mockReturnValue(policy)

      expect(handlers['cases:setAutoCapturePolicy'](caller, { caseId: 'case-1', ...policy })).toBe(
        policy
      )
      expect(caseRepo.setAutoCapturePolicy).toHaveBeenCalledWith('case-1', policy)
    })

    it('refuses an exclusion that does not compile, naming it, and saves nothing', () => {
      const { caller, handlers } = setup()

      const save = () =>
        handlers['cases:setAutoCapturePolicy'](caller, {
          caseId: 'case-1',
          ...policy,
          exclusions: ['example.com', BAD_PATTERN]
        })
      expect(save).toThrow(IpcFailure)
      expect(save).toThrow(`Invalid exclusion pattern "${BAD_PATTERN}"`)
      expect(caseRepo.setAutoCapturePolicy).not.toHaveBeenCalled()
    })

    it('refuses a Case that does not exist', () => {
      const { caller, handlers } = setup()
      caseRepo.setAutoCapturePolicy.mockReturnValue(undefined)

      const save = () =>
        handlers['cases:setAutoCapturePolicy'](caller, { caseId: 'gone', ...policy })
      expect(save).toThrow(IpcFailure)
      expect(save).toThrow('Case not found')
    })
  })

  describe('deleting a Case', () => {
    it('ends the session when the deleted Case was the active one', async () => {
      const { sessionService, caller, handlers } = setup('case-1')
      caseRepo.deleteCase.mockReturnValue(true)
      deleteDemoCase.mockReturnValue(true)

      await expect(handlers['cases:delete'](caller, 'case-1')).resolves.toBe(true)
      expect(handlers['cases:deleteDemo'](caller, 'case-1')).toBe(true)
      expect(sessionService.deactivateCase).toHaveBeenCalledTimes(2)
    })

    it('leaves the session alone for another Case, or when nothing was deleted', async () => {
      const { sessionService, caller, handlers } = setup('case-1')
      caseRepo.deleteCase.mockReturnValueOnce(true).mockReturnValueOnce(false)
      deleteDemoCase.mockReturnValue(false)

      await expect(handlers['cases:delete'](caller, 'case-9')).resolves.toBe(true)
      await expect(handlers['cases:delete'](caller, 'case-1')).resolves.toBe(false)
      expect(handlers['cases:deleteDemo'](caller, 'case-1')).toBe(false)
      expect(sessionService.deactivateCase).not.toHaveBeenCalled()
    })
  })
})
