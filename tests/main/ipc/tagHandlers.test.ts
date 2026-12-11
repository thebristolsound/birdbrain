import { beforeEach, describe, expect, it, vi } from 'vitest'
import { IpcFailure } from '@main/ipcWrap'
import type { IpcCaller } from '@main/ipc/handlers'
import { UnsupportedCookieFileError } from '@main/services/persona/cookieFiles'
import type { Capture } from '@shared/types'

const TagNameTakenError = vi.hoisted(
  () =>
    class extends Error {
      constructor(name: string) {
        super(`Tag "${name}" already exists`)
      }
    }
)
const NoteNotFoundError = vi.hoisted(
  () =>
    class extends Error {
      constructor(id: string) {
        super(`Note ${id} not found`)
      }
    }
)
const PersonaNotFoundError = vi.hoisted(
  () =>
    class extends Error {
      constructor(id: string) {
        super(`Persona ${id} not found`)
      }
    }
)

const tagRepo = vi.hoisted(() => ({
  TagNameTakenError,
  listTags: vi.fn(),
  createTag: vi.fn(),
  updateTag: vi.fn(),
  deleteTag: vi.fn(),
  addTagToCapture: vi.fn(),
  removeTagFromCapture: vi.fn(),
  getTagsForCapture: vi.fn(),
  getTagCountForCase: vi.fn(),
  getTagUsageCountsForCase: vi.fn(),
  getTagCaptureMatrix: vi.fn(),
  getCapturesWithAnyTag: vi.fn(),
  removeTagFromNote: vi.fn(),
  getTagsForNote: vi.fn(),
  addTagToCaptures: vi.fn(),
  removeTagFromCaptures: vi.fn(),
  getTagCountsForCaptures: vi.fn(),
  findOrCreateTagByName: vi.fn(),
  mergeTags: vi.fn()
}))
const captureRepo = vi.hoisted(() => ({ getCapturesByIds: vi.fn() }))
const personaRepo = vi.hoisted(() => ({
  listPersonas: vi.fn(),
  createPersona: vi.fn(),
  updatePersona: vi.fn()
}))
const personaSessions = vi.hoisted(() => ({
  PersonaNotFoundError,
  clearPersona: vi.fn(),
  importCookies: vi.fn(),
  getPersonaStorageState: vi.fn(),
  describePersona: vi.fn()
}))
const applyTagToNote = vi.hoisted(() => vi.fn())
const refuseHeldPersonaProfiles = vi.hoisted(() => vi.fn())

vi.mock('@main/services/db/tagRepo', () => tagRepo)
vi.mock('@main/services/db/captureRepo', () => captureRepo)
vi.mock('@main/services/db/personaRepo', () => personaRepo)
vi.mock('@main/services/persona/personaSessions', () => personaSessions)
vi.mock('@main/services/noteTags', () => ({ applyTagToNote, NoteNotFoundError }))
vi.mock('@main/services/launchedBrowser/profiles', () => ({ refuseHeldPersonaProfiles }))

const { tagHandlers } = await import('@main/ipc/tagHandlers')

const caller: IpcCaller = { send: vi.fn() }

describe('tagHandlers', () => {
  function setup() {
    const showOpenDialog = vi.fn(async () => ({ canceled: true, filePaths: [] as string[] }))
    const release = vi.fn()
    const launchedBrowser = {
      launchedPersona: vi.fn((): { id: string; label: string } | undefined => undefined),
      holdForDeletion: vi.fn(() => release)
    }
    const withPersonaStopped = vi.fn(async (_id: string, fn: () => Promise<unknown>) => fn())
    const recaptureService = {
      withPersonaStopped: withPersonaStopped as <T>(
        personaId: string,
        clear: () => Promise<T>
      ) => Promise<T>
    }
    const handlers = tagHandlers({
      dialog: { showOpenDialog },
      launchedBrowser,
      recaptureService,
      sessionDataPath: '/session-data'
    })
    return { showOpenDialog, release, launchedBrowser, recaptureService, handlers }
  }

  beforeEach(() => {
    vi.clearAllMocks()
  })

  it('maps TagNameTakenError on tags:create to TAG_NAME_TAKEN', () => {
    const { handlers } = setup()
    tagRepo.createTag.mockImplementationOnce(() => {
      throw new TagNameTakenError('Urgent')
    })

    expect(() => handlers['tags:create'](caller, { name: 'Urgent', color: '#ff0000' })).toThrow(
      IpcFailure
    )
    try {
      tagRepo.createTag.mockImplementationOnce(() => {
        throw new TagNameTakenError('Urgent')
      })
      handlers['tags:create'](caller, { name: 'Urgent', color: '#ff0000' })
    } catch (err) {
      expect(err).toMatchObject({ code: 'TAG_NAME_TAKEN' })
    }
  })

  it('validates note-tag payloads and maps NoteNotFoundError', () => {
    const { handlers } = setup()
    expect(() => handlers['tags:applyToNote'](caller, { noteId: 'n1', name: '   ' })).toThrow(
      IpcFailure
    )

    applyTagToNote.mockImplementationOnce(() => {
      throw new NoteNotFoundError('n1')
    })
    try {
      handlers['tags:applyToNote'](caller, { noteId: 'n1', name: 'alpha' })
    } catch (err) {
      expect(err).toMatchObject({ code: 'NOTE_NOT_FOUND' })
    }
  })

  it('enforces same-case ownership on batch tag channels and validates merge preconditions', () => {
    const { handlers } = setup()
    captureRepo.getCapturesByIds.mockReturnValueOnce([{ id: 'c1', caseId: 'case-1' } as Capture])
    tagRepo.addTagToCaptures.mockReturnValueOnce(1)

    expect(
      handlers['tags:addToCaptures'](caller, {
        caseId: 'case-1',
        captureIds: ['c1'],
        tagId: 'tag-1'
      })
    ).toEqual({ affected: 1 })

    try {
      handlers['tags:merge'](caller, { sourceId: 't1', targetId: 't1' })
      expect.unreachable()
    } catch (err) {
      expect(err).toMatchObject({ code: 'TAG_MERGE_SELF' })
    }

    tagRepo.mergeTags.mockReturnValueOnce(undefined)
    try {
      handlers['tags:merge'](caller, { sourceId: 't1', targetId: 't2' })
      expect.unreachable()
    } catch (err) {
      expect(err).toMatchObject({ code: 'TAG_NOT_FOUND' })
    }
  })

  it('trims and requires non-empty Persona labels on create and update', () => {
    const { handlers } = setup()
    try {
      handlers['persona:create'](caller, { label: '   ' })
      expect.unreachable()
    } catch (err) {
      expect(err).toMatchObject({ code: 'PERSONA_LABEL_REQUIRED' })
    }

    personaRepo.createPersona.mockReturnValueOnce({ id: 'p1', label: 'Analyst' })
    expect(handlers['persona:create'](caller, { label: '  Analyst  ' })).toEqual({
      id: 'p1',
      label: 'Analyst'
    })
    expect(personaRepo.createPersona).toHaveBeenCalledWith({ label: 'Analyst', notes: undefined })
  })

  it('refuses persona:delete while its browser is open and releases hold after clearing', async () => {
    const { launchedBrowser, release, recaptureService, handlers } = setup()
    launchedBrowser.launchedPersona.mockReturnValueOnce({ id: 'p1', label: 'Analyst' })

    await expect(handlers['persona:delete'](caller, 'p1')).rejects.toMatchObject({
      code: 'PERSONA_BROWSER_OPEN'
    })
    expect(refuseHeldPersonaProfiles).not.toHaveBeenCalled()

    personaSessions.clearPersona.mockResolvedValueOnce(true)
    await expect(handlers['persona:delete'](caller, 'p1')).resolves.toBe(true)
    expect(refuseHeldPersonaProfiles).toHaveBeenCalledWith('/session-data', 'p1')
    expect(launchedBrowser.holdForDeletion).toHaveBeenCalledWith('p1')
    expect(recaptureService.withPersonaStopped).toHaveBeenCalledWith('p1', expect.any(Function))
    expect(release).toHaveBeenCalledTimes(1)
  })

  it('opens the cookie file dialog on persona:import and maps cookie/not-found errors', async () => {
    const { showOpenDialog, handlers } = setup()

    await expect(handlers['persona:import'](caller, 'p1')).resolves.toBeNull()

    showOpenDialog.mockResolvedValueOnce({ canceled: false, filePaths: ['/tmp/cookies.txt'] })
    personaSessions.importCookies.mockRejectedValueOnce(new UnsupportedCookieFileError('bad file'))
    await expect(handlers['persona:import'](caller, 'p1')).rejects.toMatchObject({
      code: 'PERSONA_COOKIE_FILE_UNSUPPORTED'
    })

    showOpenDialog.mockResolvedValueOnce({ canceled: false, filePaths: ['/tmp/cookies.json'] })
    personaSessions.importCookies.mockRejectedValueOnce(new PersonaNotFoundError('p1'))
    await expect(handlers['persona:import'](caller, 'p1')).rejects.toMatchObject({
      code: 'PERSONA_NOT_FOUND'
    })
  })
})
