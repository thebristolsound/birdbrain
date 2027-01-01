import { beforeEach, describe, expect, it, vi } from 'vitest'
import { IpcFailure } from '@main/ipcWrap'
import type { IpcCaller } from '@main/ipc/handlers'
import { UnsupportedCookieFileError } from '@main/services/persona/cookieFiles'
import type { ImportedCookie } from '@main/services/persona/cookieFiles'
import { BrowserImportError } from '@main/services/persona/browserImport/cookieStore'
import type { Capture, LaunchedBrowserOption, PersonaProfilesResult } from '@shared/types'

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
const TagNotFoundError = vi.hoisted(
  () =>
    class extends Error {
      constructor(id: string) {
        super(`Tag ${id} not found`)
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
  getTagsForNote: vi.fn(),
  getNoteTagsForCase: vi.fn(),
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
  clearRemovedPersona: vi.fn(),
  importCookies: vi.fn(),
  importBrowserCookies: vi.fn(),
  getPersonaStorageState: vi.fn(),
  describePersona: vi.fn()
}))
const listKeptSignIns = vi.hoisted(() => vi.fn())
const browserImport = vi.hoisted(() => ({
  listBrowserProfiles: vi.fn(),
  listBrowserSites: vi.fn(),
  readBrowserCookies: vi.fn()
}))
const noteTags = vi.hoisted(() => ({
  applyTagToNote: vi.fn(),
  removeTagFromNote: vi.fn(),
  restoreTagToNote: vi.fn()
}))
const refuseHeldPersonaProfiles = vi.hoisted(() => vi.fn())
const listLaunchableBrowsers = vi.hoisted(() => vi.fn())
const getSettings = vi.hoisted(() => vi.fn())

vi.mock('@main/services/db/tagRepo', () => tagRepo)
vi.mock('@main/services/db/captureRepo', () => captureRepo)
vi.mock('@main/services/db/personaRepo', () => personaRepo)
vi.mock('@main/services/persona/personaSessions', () => personaSessions)
vi.mock('@main/services/persona/keptSignIns', () => ({ listKeptSignIns }))
vi.mock('@main/services/persona/browserImport', async () => ({
  ...browserImport,
  BrowserImportError: (
    await vi.importActual<typeof import('@main/services/persona/browserImport/cookieStore')>(
      '@main/services/persona/browserImport/cookieStore'
    )
  ).BrowserImportError
}))
vi.mock('@main/services/noteTags', () => ({
  ...noteTags,
  NoteNotFoundError,
  TagNotFoundError
}))
vi.mock('@main/services/launchedBrowser/profiles', () => ({
  PERSONA_PROFILE_IN_USE: 'PERSONA_PROFILE_IN_USE',
  refuseHeldPersonaProfiles
}))
vi.mock('@main/services/launchedBrowser/discovery', () => ({ listLaunchableBrowsers }))
vi.mock('@main/services/settings', () => ({ getSettings }))

const { tagHandlers } = await import('@main/ipc/tagHandlers')

const caller: IpcCaller = { send: vi.fn() }

describe('tagHandlers', () => {
  function setup() {
    const showOpenDialog = vi.fn(async () => ({ canceled: true, filePaths: [] as string[] }))
    const release = vi.fn()
    const launchedBrowser = {
      launchedPersona: vi.fn((): { id: string; label: string } | undefined => undefined),
      holdForDeletion: vi.fn(() => release),
      holdForImport: vi.fn((): (() => void) => release),
      seedPersonaProfiles: vi.fn(async (): Promise<PersonaProfilesResult> => ({
        state: 'not-seeded',
        reason: 'no-browser'
      }))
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
      sessionDataPath: '/session-data',
      getUserDataPath: () => '/user-data'
    })
    return { showOpenDialog, release, launchedBrowser, recaptureService, handlers }
  }

  beforeEach(() => {
    vi.resetAllMocks()
    getSettings.mockReturnValue({
      launchedBrowserExecutable: '/chosen',
      launchedBrowserVersions: {}
    })
    listLaunchableBrowsers.mockReturnValue([])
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

  // The three writes of a note's tags (#391, #2284) share one shape check and the same refusals.
  const INVALID_NOTE_TAGS: unknown[] = [
    null,
    undefined,
    {},
    { tagId: 't1' },
    { noteId: 'n1' },
    { noteId: 1, tagId: 't1' },
    { noteId: 'n1', tagId: 1 }
  ]
  it.each([
    ...INVALID_NOTE_TAGS.flatMap((payload) => [
      ['tags:applyToNote', payload] as const,
      ['tags:removeFromNote', payload] as const,
      ['tags:restoreToNote', payload] as const
    ]),
    ['tags:applyToNote', { noteId: 'n1', name: '   ' }] as const,
    ['tags:applyToNote', { noteId: 'n1', name: 1 }] as const,
    ['tags:applyToNote', { name: 'alpha' }] as const,
    ['tags:applyToNote', { noteId: 'n1', name: 'alpha', tagId: 't1' }] as const,
    ['tags:applyToNote', { noteId: 'n1', name: 'alpha', tagId: 1 }] as const
  ])('%s rejects malformed payload %j without reaching the service', (channel, payload) => {
    const { handlers } = setup()

    expect(() => handlers[channel](caller, payload as never)).toThrow(
      expect.objectContaining({ code: 'INVALID_NOTE_TAG_PAYLOAD' })
    )
    for (const write of Object.values(noteTags)) expect(write).not.toHaveBeenCalled()
  })

  it.each([
    ['tags:applyToNote', 'applyTagToNote', { noteId: 'n1', name: 'alpha' }],
    ['tags:applyToNote', 'applyTagToNote', { noteId: 'n1', tagId: 't1' }],
    ['tags:removeFromNote', 'removeTagFromNote', { noteId: 'n1', tagId: 't1' }],
    ['tags:restoreToNote', 'restoreTagToNote', { noteId: 'n1', tagId: 't1' }]
  ] as const)(
    '%s passes a valid payload to %s and maps what it refuses',
    (channel, name, params) => {
      const { handlers } = setup()
      const answer = { answered: channel }
      noteTags[name].mockReturnValueOnce(answer)

      const extra = { ...params, caseId: 'ignored' }
      const result = handlers[channel](caller, extra as never)
      expect(noteTags[name]).toHaveBeenCalledExactlyOnceWith(params)
      if (channel !== 'tags:restoreToNote') expect(result).toBe(answer)

      for (const [error, code] of [
        [new NoteNotFoundError('n1'), 'NOTE_NOT_FOUND'],
        [new TagNotFoundError('t1'), 'TAG_NOT_FOUND']
      ] as const) {
        noteTags[name].mockImplementationOnce(() => {
          throw error
        })
        expect(() => handlers[channel](caller, params as never)).toThrow(
          expect.objectContaining({ code })
        )
      }
    }
  )

  it('tags:noteTagsForCase answers with the note tags of the case asked for', () => {
    const { handlers } = setup()
    const byNote = { n1: [{ id: 't1', name: 'evidence', own: true, others: [] }] }
    tagRepo.getNoteTagsForCase.mockReturnValueOnce(byNote)

    expect(handlers['tags:noteTagsForCase'](caller, 'case-1')).toBe(byNote)
    expect(tagRepo.getNoteTagsForCase).toHaveBeenCalledExactlyOnceWith('case-1')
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

  it('refuses persona:delete with a code while a browser holds the profile, and takes no hold', async () => {
    const { launchedBrowser, recaptureService, handlers } = setup()
    const message = "A browser still holds the Persona's browser profile (chrome)"
    refuseHeldPersonaProfiles.mockImplementationOnce(() => {
      throw Object.assign(new Error(message), { code: 'PERSONA_PROFILE_IN_USE' })
    })

    const refusal = await Promise.resolve(handlers['persona:delete'](caller, 'p1')).catch(
      (err: unknown) => err
    )
    expect(refusal).toBeInstanceOf(IpcFailure)
    expect(refusal).toMatchObject({ code: 'PERSONA_PROFILE_IN_USE', message })
    expect(launchedBrowser.holdForDeletion).not.toHaveBeenCalled()
    expect(recaptureService.withPersonaStopped).not.toHaveBeenCalled()
    expect(personaSessions.clearPersona).not.toHaveBeenCalled()
  })

  // Neither is the refusal that says nothing changed, so neither may carry its code.
  it('leaves any other failure of persona:delete as it was thrown', async () => {
    const { release, handlers } = setup()
    const unreadable = Object.assign(new Error('permission denied'), { code: 'EACCES' })
    refuseHeldPersonaProfiles.mockImplementationOnce(() => {
      throw unreadable
    })
    await expect(handlers['persona:delete'](caller, 'p1')).rejects.toBe(unreadable)

    // A browser that took the lock after the check, found by the removal once the jobs were stopped.
    const late = Object.assign(new Error('held'), { code: 'PERSONA_PROFILE_IN_USE' })
    personaSessions.clearPersona.mockRejectedValueOnce(late)
    const failure = await Promise.resolve(handlers['persona:delete'](caller, 'p1')).catch(
      (err: unknown) => err
    )
    expect(failure).toBe(late)
    expect(failure).not.toBeInstanceOf(IpcFailure)
    expect(release).toHaveBeenCalledTimes(1)
  })

  describe('persona:clearKeptSignIn', () => {
    const KEPT = [{ personaId: 'gone', lastUsedAt: null }]

    function keptSetup() {
      listKeptSignIns.mockReturnValue(KEPT)
      return setup()
    }

    async function expectRefusedUntouched(
      { handlers, launchedBrowser, recaptureService }: ReturnType<typeof setup>,
      id: string,
      code: string
    ): Promise<void> {
      const refusal = await Promise.resolve(handlers['persona:clearKeptSignIn'](caller, id)).catch(
        (err: unknown) => err
      )
      expect(refusal).toBeInstanceOf(IpcFailure)
      expect(refusal).toMatchObject({ code })
      expect(launchedBrowser.holdForDeletion).not.toHaveBeenCalled()
      expect(recaptureService.withPersonaStopped).not.toHaveBeenCalled()
      expect(personaSessions.clearRemovedPersona).not.toHaveBeenCalled()
    }

    it('lists from the session folders and the folder of the database', () => {
      const { handlers } = keptSetup()
      expect(handlers['persona:keptSignIns'](caller)).toBe(KEPT)
      expect(listKeptSignIns).toHaveBeenCalledWith({
        sessionDataPath: '/session-data',
        userDataPath: '/user-data'
      })
    })

    it('refuses an id that is not on the list, before it looks at the browser', async () => {
      const parts = keptSetup()
      await expectRefusedUntouched(parts, 'has-a-row', 'PERSONA_SIGN_IN_NOT_KEPT')
      expect(refuseHeldPersonaProfiles).not.toHaveBeenCalled()
    })

    it('refuses while the browser launched under the id is open', async () => {
      const parts = keptSetup()
      parts.launchedBrowser.launchedPersona.mockReturnValueOnce({ id: 'gone', label: 'Analyst' })
      await expectRefusedUntouched(parts, 'gone', 'PERSONA_BROWSER_OPEN')
    })

    it('refuses while a browser holds a profile of the id', async () => {
      const parts = keptSetup()
      refuseHeldPersonaProfiles.mockImplementationOnce(() => {
        throw Object.assign(new Error('held'), { code: 'PERSONA_PROFILE_IN_USE' })
      })
      await expectRefusedUntouched(parts, 'gone', 'PERSONA_PROFILE_IN_USE')
    })

    it('holds launches off and stops the jobs before it clears, and releases once it is done', async () => {
      const { handlers, launchedBrowser, recaptureService, release } = keptSetup()
      personaSessions.clearRemovedPersona.mockImplementationOnce(async () => {
        expect(launchedBrowser.holdForDeletion).toHaveBeenCalledWith('gone')
        expect(recaptureService.withPersonaStopped).toHaveBeenCalledWith(
          'gone',
          expect.any(Function)
        )
        expect(release).not.toHaveBeenCalled()
        return true
      })
      await expect(handlers['persona:clearKeptSignIn'](caller, 'gone')).resolves.toBeUndefined()
      expect(personaSessions.clearRemovedPersona).toHaveBeenCalledWith('gone', {
        sessionDataPath: '/session-data'
      })
      expect(release).toHaveBeenCalledTimes(1)
    })

    it('refuses when the row came back in the meantime, and releases the hold', async () => {
      const { handlers, release } = keptSetup()
      personaSessions.clearRemovedPersona.mockResolvedValueOnce(false)
      await expect(handlers['persona:clearKeptSignIn'](caller, 'gone')).rejects.toMatchObject({
        code: 'PERSONA_SIGN_IN_NOT_KEPT'
      })
      expect(release).toHaveBeenCalledTimes(1)
    })
  })

  it('opens the cookie file dialog on persona:import and maps cookie/not-found errors', async () => {
    const { showOpenDialog, release, handlers } = setup()

    await expect(handlers['persona:import'](caller, 'p1')).resolves.toBeNull()
    expect(release).not.toHaveBeenCalled()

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
    expect(release).toHaveBeenCalledTimes(2)
  })

  it("seeds each browser family's profile inside the Persona import hold", async () => {
    const { showOpenDialog, launchedBrowser, handlers } = setup()
    const browser = (executablePath: string, chosen: boolean): LaunchedBrowserOption => ({
      family: 'chromium',
      label: 'Chromium',
      executablePath,
      chosen,
      lastVersion: null
    })
    const chosen = browser('/chosen', true)
    const chrome: LaunchedBrowserOption = {
      ...browser('/chrome', false),
      family: 'chrome',
      label: 'Chrome'
    }
    listLaunchableBrowsers.mockReturnValue([browser('/found', false), chosen, chrome])
    const order: string[] = []
    launchedBrowser.holdForImport.mockImplementationOnce(() => {
      order.push('hold')
      return () => order.push('release')
    })
    const cookies: ImportedCookie[] = [
      {
        line: 1,
        name: 'sid',
        value: 'test',
        domain: 'example.com',
        hostOnly: true,
        path: '/',
        secure: true,
        httpOnly: true,
        sameSite: 'lax'
      }
    ]
    const profiles: PersonaProfilesResult = { state: 'not-seeded', reason: 'browser-running' }
    launchedBrowser.seedPersonaProfiles.mockImplementationOnce(async () => {
      order.push('seed')
      return profiles
    })
    personaSessions.importCookies.mockImplementationOnce(
      async (
        _id: string,
        _path: string,
        deps: Parameters<typeof import('@main/services/persona/personaSessions').importCookies>[2]
      ) => {
        order.push('import')
        return {
          accepted: 1,
          rejected: [],
          importedAt: 'now',
          profiles: await deps.seedProfiles(cookies)
        }
      }
    )
    showOpenDialog.mockResolvedValueOnce({ canceled: false, filePaths: ['/tmp/cookies.txt'] })

    await expect(handlers['persona:import'](caller, 'p1')).resolves.toMatchObject({ profiles })
    expect(refuseHeldPersonaProfiles).toHaveBeenCalledWith('/session-data', 'p1')
    expect(order).toEqual(['hold', 'import', 'seed', 'release'])
    expect(listLaunchableBrowsers).toHaveBeenCalledWith('/chosen', {})
    expect(launchedBrowser.seedPersonaProfiles).toHaveBeenCalledWith(
      'p1',
      [chosen, chrome],
      cookies
    )
  })

  it("refuses an import while the Persona's launched browser is open before changing anything", async () => {
    const { showOpenDialog, launchedBrowser, handlers } = setup()
    launchedBrowser.launchedPersona.mockReturnValueOnce({ id: 'p1', label: 'Analyst' })
    showOpenDialog.mockResolvedValueOnce({ canceled: false, filePaths: ['/tmp/cookies.txt'] })

    await expect(handlers['persona:import'](caller, 'p1')).rejects.toMatchObject({
      code: 'PERSONA_BROWSER_OPEN',
      message:
        "Not imported. Analyst's launched browser is open. Close it and import again. Nothing changed."
    })
    expect(personaSessions.importCookies).not.toHaveBeenCalled()
    expect(refuseHeldPersonaProfiles).not.toHaveBeenCalled()
    expect(launchedBrowser.holdForImport).not.toHaveBeenCalled()
  })
  describe('an import from a browser', () => {
    const PICKED = { personaId: 'p1', profileId: 'f1', sites: ['example.com'] }
    const EVERY = { personaId: 'p1', profileId: 'f1', everySite: true as const }

    it('lists profiles and sites, and maps a refusal to its code', () => {
      const { handlers } = setup()
      const profiles = [{ id: 'f1', browser: 'firefox', name: 'Ada' }]
      browserImport.listBrowserProfiles.mockReturnValueOnce(profiles)
      expect(handlers['persona:browserProfiles'](caller)).toBe(profiles)

      const sites = [{ site: 'example.com', cookies: 2 }]
      browserImport.listBrowserSites.mockReturnValueOnce(sites)
      expect(handlers['persona:browserSites'](caller, 'f1')).toBe(sites)
      expect(browserImport.listBrowserSites).toHaveBeenCalledWith('f1')

      browserImport.listBrowserSites.mockImplementationOnce(() => {
        throw new BrowserImportError('SOURCE_BROWSER_RUNNING')
      })
      expect(() => handlers['persona:browserSites'](caller, 'f1')).toThrow(
        expect.objectContaining({ code: 'SOURCE_BROWSER_RUNNING', constructor: IpcFailure })
      )
    })

    it.each([
      [PICKED, ['example.com']],
      [{ ...PICKED, sites: [] }, []],
      [{ ...EVERY, profileServesPersonaAlone: true }, 'every']
    ])('reads %j inside the Persona import hold', async (params, sites) => {
      const { handlers, launchedBrowser, release } = setup()
      const answer = { accepted: 1, isolated: 2 }
      personaSessions.importBrowserCookies.mockImplementationOnce(
        async (
          _id: string,
          read: (now: number) => unknown,
          deps: Parameters<
            typeof import('@main/services/persona/personaSessions').importBrowserCookies
          >[2]
        ) => {
          expect(launchedBrowser.holdForImport).toHaveBeenCalledExactlyOnceWith('p1')
          expect(release).not.toHaveBeenCalled()
          read(1234)
          await deps.seedProfiles([])
          return answer
        }
      )
      await expect(handlers['persona:importFromBrowser'](caller, params)).resolves.toBe(answer)
      expect(browserImport.readBrowserCookies).toHaveBeenCalledExactlyOnceWith('f1', sites, 1234)
      expect(launchedBrowser.seedPersonaProfiles).toHaveBeenCalledWith('p1', [], [])
      expect(refuseHeldPersonaProfiles).toHaveBeenCalledWith('/session-data', 'p1')
      expect(release).toHaveBeenCalledTimes(1)
    })

    it.each([EVERY, { ...EVERY, profileServesPersonaAlone: false }])(
      'refuses every site without the statement, as in %j',
      async (params) => {
        const { handlers, launchedBrowser } = setup()
        await expect(
          handlers['persona:importFromBrowser'](caller, params as never)
        ).rejects.toMatchObject({ code: 'PROFILE_NOT_STATED_SOLE' })
        expect(launchedBrowser.holdForImport).not.toHaveBeenCalled()
        expect(personaSessions.importBrowserCookies).not.toHaveBeenCalled()
      }
    )

    it.each([
      null,
      {},
      { personaId: 'p1', profileId: 'f1' },
      { personaId: 'p1', profileId: 'f1', sites: 'every' },
      { personaId: 'p1', profileId: 'f1', sites: [1] },
      { personaId: 'p1', sites: ['example.com'] },
      { profileId: 'f1', sites: ['example.com'] },
      // Both at once does not say which is meant.
      { ...EVERY, sites: ['example.com'], profileServesPersonaAlone: true },
      { ...PICKED, everySite: false }
    ])('refuses the malformed payload %j', async (params) => {
      const { handlers } = setup()
      await expect(
        handlers['persona:importFromBrowser'](caller, params as never)
      ).rejects.toMatchObject({ code: 'INVALID_BROWSER_IMPORT_PAYLOAD' })
      expect(personaSessions.importBrowserCookies).not.toHaveBeenCalled()
    })

    it("refuses while the Persona's browser is open, or its profile is held", async () => {
      const { handlers, launchedBrowser } = setup()
      launchedBrowser.launchedPersona.mockReturnValueOnce({ id: 'p1', label: 'Analyst' })
      await expect(handlers['persona:importFromBrowser'](caller, PICKED)).rejects.toMatchObject({
        code: 'PERSONA_BROWSER_OPEN'
      })
      refuseHeldPersonaProfiles.mockImplementationOnce(() => {
        throw Object.assign(new Error('held'), { code: 'PERSONA_PROFILE_IN_USE' })
      })
      await expect(handlers['persona:importFromBrowser'](caller, PICKED)).rejects.toMatchObject({
        code: 'PERSONA_PROFILE_IN_USE'
      })
      expect(launchedBrowser.holdForImport).not.toHaveBeenCalled()
      expect(personaSessions.importBrowserCookies).not.toHaveBeenCalled()
    })

    it('maps what the import refuses, and releases the hold each time', async () => {
      const { handlers, release } = setup()
      for (const [error, code] of [
        [new BrowserImportError('SITE_UNKNOWN'), 'SITE_UNKNOWN'],
        [new PersonaNotFoundError('p1'), 'PERSONA_NOT_FOUND']
      ] as const) {
        personaSessions.importBrowserCookies.mockRejectedValueOnce(error)
        const importing = handlers['persona:importFromBrowser'](caller, PICKED)
        await expect(importing).rejects.toMatchObject({ code, constructor: IpcFailure })
      }
      const defect = new Error('disk full')
      personaSessions.importBrowserCookies.mockRejectedValueOnce(defect)
      await expect(handlers['persona:importFromBrowser'](caller, PICKED)).rejects.toBe(defect)
      expect(release).toHaveBeenCalledTimes(3)
    })
  })
})
