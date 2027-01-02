import type {
  ApplyTagToNoteParams,
  CreateTagParams,
  MergeTagsParams,
  NoteTagParams
} from '@shared/ipc'
import { seedingBrowsers, type KeptSignIn } from '@shared/types'
import * as settings from '@main/services/settings'
import * as tagRepo from '@main/services/db/tagRepo'
import * as personaRepo from '@main/services/db/personaRepo'
import { listKeptSignIns } from '@main/services/persona/keptSignIns'
import type { PickedSites } from '@main/services/persona/browserImport'
import {
  BrowserImportError,
  listBrowserProfiles,
  listBrowserSites,
  readBrowserCookies
} from '@main/services/persona/browserImport'
import * as personaSessions from '@main/services/persona/personaSessions'
import { UnsupportedCookieFileError } from '@main/services/persona/cookieFiles'
import {
  applyTagToNote,
  NoteNotFoundError,
  removeTagFromNote,
  restoreTagToNote,
  TagNotFoundError
} from '@main/services/noteTags'
import type { LaunchedBrowserService } from '@main/services/launchedBrowser/service'
import {
  PERSONA_PROFILE_IN_USE,
  refuseHeldPersonaProfiles
} from '@main/services/launchedBrowser/profiles'
import { listLaunchableBrowsers } from '@main/services/launchedBrowser/discovery'
import type { RecaptureService } from '@main/services/recapture'
import { IpcFailure } from '@main/ipcWrap'
import { snapshotSameCase, validateBatchPayload } from '@main/ipc/batchPayload'
import type { IpcHandlers } from '@main/ipc/handlers'
import type { OpenDialog } from '@main/ipc/ports'

export interface TagPorts {
  dialog: OpenDialog
  launchedBrowser: Pick<
    LaunchedBrowserService,
    'launchedPersona' | 'holdForDeletion' | 'holdForImport' | 'seedPersonaProfiles'
  >
  recaptureService: Pick<RecaptureService, 'withPersonaStopped'>
  sessionDataPath: string
  getUserDataPath: () => string
}

type TagChannel =
  | 'tags:list'
  | 'tags:create'
  | 'tags:update'
  | 'tags:delete'
  | 'tags:addToCapture'
  | 'tags:removeFromCapture'
  | 'tags:getForCapture'
  | 'tags:countForCase'
  | 'tags:usageCountsForCase'
  | 'tags:captureMatrix'
  | 'tags:capturesWithAnyTag'
  | 'tags:applyToNote'
  | 'tags:removeFromNote'
  | 'tags:restoreToNote'
  | 'tags:getForNote'
  | 'tags:noteTagsForCase'
  | 'tags:addToCaptures'
  | 'tags:removeFromCaptures'
  | 'tags:countsForCaptures'
  | 'tags:findOrCreate'
  | 'tags:merge'
  | 'persona:list'
  | 'persona:create'
  | 'persona:update'
  | 'persona:delete'
  | 'persona:import'
  | 'persona:browserProfiles'
  | 'persona:browserSites'
  | 'persona:importFromBrowser'
  | 'persona:storageState'
  | 'persona:describe'
  | 'persona:keptSignIns'
  | 'persona:clearKeptSignIn'

const invalidNoteTag = (): IpcFailure =>
  new IpcFailure('Invalid note tag payload', 'INVALID_NOTE_TAG_PAYLOAD')

function noteTagPair(params: unknown): NoteTagParams {
  const p = params as Partial<NoteTagParams> | null | undefined
  if (!p || typeof p.noteId !== 'string' || typeof p.tagId !== 'string') throw invalidNoteTag()
  return { noteId: p.noteId, tagId: p.tagId }
}

// By name or by id, never both: a payload with both does not say which tag it means.
function noteTagApplication(params: unknown): ApplyTagToNoteParams {
  const p = params as { noteId?: unknown; name?: unknown; tagId?: unknown } | null | undefined
  if (!p || typeof p.noteId !== 'string') throw invalidNoteTag()
  if (p.name === undefined) return noteTagPair(p)
  if (p.tagId !== undefined || typeof p.name !== 'string' || !p.name.trim()) throw invalidNoteTag()
  return { noteId: p.noteId, name: p.name }
}

// What an import from a browser asks for. Every site at once needs the Operator's statement, so
// that their own accounts do not end up in a Persona unasked (ADR-0052).
function browserImport(params: unknown): {
  personaId: string
  profileId: string
  sites: PickedSites
} {
  const p = params as Partial<Record<string, unknown>> | null | undefined
  const invalid = new IpcFailure('Invalid browser import payload', 'INVALID_BROWSER_IMPORT_PAYLOAD')
  if (!p || typeof p.personaId !== 'string' || typeof p.profileId !== 'string') throw invalid
  const { personaId, profileId, sites } = p
  if (p.everySite === true && sites === undefined) {
    if (p.profileServesPersonaAlone !== true) {
      throw new IpcFailure(
        'To import every site, first confirm that this browser profile is used only for this ' +
          'Persona. Nothing changed.',
        'PROFILE_NOT_STATED_SOLE'
      )
    }
    return { personaId, profileId, sites: 'every' }
  }
  const named = Array.isArray(sites) && sites.every((site) => typeof site === 'string')
  if (!named || p.everySite !== undefined) throw invalid
  return { personaId, profileId, sites }
}

function namingImportRefusal(err: unknown): unknown {
  if (err instanceof BrowserImportError) return new IpcFailure(err.message, err.code)
  if (err instanceof personaSessions.PersonaNotFoundError) {
    return new IpcFailure(err.message, 'PERSONA_NOT_FOUND')
  }
  return err
}

function namingWhatIsGone<T>(write: () => T): T {
  try {
    return write()
  } catch (err) {
    if (err instanceof NoteNotFoundError) throw new IpcFailure(err.message, 'NOTE_NOT_FOUND')
    if (err instanceof TagNotFoundError) throw new IpcFailure(err.message, 'TAG_NOT_FOUND')
    throw err
  }
}

export function tagHandlers({
  dialog,
  launchedBrowser,
  recaptureService,
  sessionDataPath,
  getUserDataPath
}: TagPorts): IpcHandlers<TagChannel> {
  // A Persona whose launched browser holds the slot keeps its browser profile.
  const refuseWhileLaunched = (personaId: string, before: string): void => {
    const persona = launchedBrowser.launchedPersona()
    if (persona?.id !== personaId) return
    throw new IpcFailure(
      `${persona.label}'s browser is open. End the Capture Session before ${before}.`,
      'PERSONA_BROWSER_OPEN'
    )
  }

  // For the check before anything changes, of the delete, of the clear of a kept sign-in and of an
  // import from a browser, and only there: `clearPersona` can refuse with the same code after the
  // Persona's jobs were stopped, and that failure must not read as this refusal.
  const refuseWhileHeld = (personaId: string): void => {
    try {
      refuseHeldPersonaProfiles(sessionDataPath, personaId)
    } catch (err) {
      if (err instanceof Error && (err as { code?: unknown }).code === PERSONA_PROFILE_IN_USE) {
        throw new IpcFailure(err.message, PERSONA_PROFILE_IN_USE)
      }
      throw err
    }
  }

  // A cookie import is refused while the Persona's launched browser holds the slot.
  const refuseImportWhileLaunched = (personaId: string): void => {
    const launched = launchedBrowser.launchedPersona()
    if (launched?.id !== personaId) return
    throw new IpcFailure(
      `Not imported. ${launched.label}'s launched browser is open. Close it and import again. ` +
        'Nothing changed.',
      'PERSONA_BROWSER_OPEN'
    )
  }

  const seedProfilesOf =
    (personaId: string): personaSessions.ImportCookiesDeps['seedProfiles'] =>
    (cookies) => {
      const { launchedBrowserExecutable, launchedBrowserVersions } = settings.getSettings()
      return launchedBrowser.seedPersonaProfiles(
        personaId,
        seedingBrowsers(listLaunchableBrowsers(launchedBrowserExecutable, launchedBrowserVersions)),
        cookies
      )
    }

  const keptSignIns = (): KeptSignIn[] =>
    listKeptSignIns({ sessionDataPath, userDataPath: getUserDataPath() })

  const notKept = (): IpcFailure =>
    new IpcFailure(
      'This is not a sign-in kept from a removed Persona. Nothing changed.',
      'PERSONA_SIGN_IN_NOT_KEPT'
    )

  return {
    // Tags
    'tags:list': () => tagRepo.listTags(),
    'tags:create': (_, params) => {
      try {
        return tagRepo.createTag(params)
      } catch (err) {
        if (err instanceof tagRepo.TagNameTakenError) {
          throw new IpcFailure(err.message, 'TAG_NAME_TAKEN')
        }
        throw err
      }
    },
    'tags:update': (_, params) => tagRepo.updateTag(params),
    'tags:delete': (_, id) => tagRepo.deleteTag(id),
    'tags:addToCapture': (_, params) => {
      tagRepo.addTagToCapture(params)
    },
    'tags:removeFromCapture': (_, params) => {
      tagRepo.removeTagFromCapture(params)
    },
    'tags:getForCapture': (_, captureId) => tagRepo.getTagsForCapture(captureId),
    'tags:countForCase': (_, caseId) => tagRepo.getTagCountForCase(caseId),
    'tags:usageCountsForCase': (_, caseId) => tagRepo.getTagUsageCountsForCase(caseId),
    'tags:captureMatrix': (_, caseId, limit) => tagRepo.getTagCaptureMatrix(caseId, limit),
    'tags:capturesWithAnyTag': (_, caseId, tagIds) => tagRepo.getCapturesWithAnyTag(caseId, tagIds),

    // Note-level tags (#391, #2284). Payload channels, so they get the same shape
    // check the other payload channels get: a missing noteId would otherwise reach
    // the repo and come back as a foreign-key error the renderer cannot interpret.
    'tags:applyToNote': (_, params) => {
      const applied = noteTagApplication(params)
      return namingWhatIsGone(() => applyTagToNote(applied))
    },
    'tags:removeFromNote': (_, params) => {
      const p = noteTagPair(params)
      return namingWhatIsGone(() => removeTagFromNote(p))
    },
    'tags:restoreToNote': (_, params) => {
      const p = noteTagPair(params)
      namingWhatIsGone(() => restoreTagToNote(p))
    },
    'tags:getForNote': (_, noteId) => tagRepo.getTagsForNote(noteId),
    'tags:noteTagsForCase': (_, caseId) => tagRepo.getNoteTagsForCase(caseId),
    'tags:addToCaptures': (_, payload) => {
      const { caseId, captureIds } = validateBatchPayload(payload)
      if (typeof payload.tagId !== 'string') {
        throw new IpcFailure('Invalid batch payload', 'INVALID_BATCH_PAYLOAD')
      }
      const ids = snapshotSameCase(caseId, captureIds).map((c) => c.id)
      return { affected: tagRepo.addTagToCaptures(ids, payload.tagId) }
    },
    // Batch untag (#665). Same guards as its add counterpart, for the same
    // reason: the same-case snapshot is what stops a selection reaching another
    // case's captures.
    'tags:removeFromCaptures': (_, payload) => {
      const { caseId, captureIds } = validateBatchPayload(payload)
      if (typeof payload.tagId !== 'string') {
        throw new IpcFailure('Invalid batch payload', 'INVALID_BATCH_PAYLOAD')
      }
      const ids = snapshotSameCase(caseId, captureIds).map((c) => c.id)
      return { affected: tagRepo.removeTagFromCaptures(ids, payload.tagId) }
    },
    'tags:countsForCaptures': (_, payload) => {
      const { caseId, captureIds } = validateBatchPayload(payload)
      const ids = snapshotSameCase(caseId, captureIds).map((c) => c.id)
      return tagRepo.getTagCountsForCaptures(ids)
    },
    // Create-or-reuse by name (#665). The name is trimmed here rather than in
    // the renderer so every caller of the channel gets the same identity, and a
    // whitespace-only name is refused rather than stored.
    'tags:findOrCreate': (_, params) => {
      const p = params as Partial<CreateTagParams> | null | undefined
      if (!p || typeof p.name !== 'string' || !p.name.trim()) {
        throw new IpcFailure('Invalid tag payload', 'INVALID_TAG_PAYLOAD')
      }
      return tagRepo.findOrCreateTagByName(p.name.trim(), p.color)
    },
    // Merge tags (#828). A payload channel, so it gets the shape check; the
    // self-merge refusal is here as well as in the repo because the two failures
    // deserve different messages — the repo's undefined cannot say which
    // precondition broke.
    'tags:merge': (_, params) => {
      const p = params as Partial<MergeTagsParams> | null | undefined
      if (!p || typeof p.sourceId !== 'string' || typeof p.targetId !== 'string') {
        throw new IpcFailure('Invalid merge payload', 'INVALID_MERGE_PAYLOAD')
      }
      if (p.sourceId === p.targetId) {
        throw new IpcFailure('Cannot merge a tag into itself', 'TAG_MERGE_SELF')
      }
      const result = tagRepo.mergeTags({ sourceId: p.sourceId, targetId: p.targetId })
      if (!result) {
        throw new IpcFailure('Source or target tag not found', 'TAG_NOT_FOUND')
      }
      return result
    },

    // Personas (#1497). The file dialog opens here so the renderer never names
    // a path and the file's bytes never cross IPC; the service reads, loads
    // into the partition and drops them. Delete removes the browser profiles
    // first, then clears the partition.
    'persona:list': () => personaRepo.listPersonas(),
    'persona:create': (_, params) => {
      const label = params.label.trim()
      if (!label) throw new IpcFailure('A persona needs a label', 'PERSONA_LABEL_REQUIRED')
      return personaRepo.createPersona({ label, notes: params.notes })
    },
    'persona:update': (_, params) => {
      const label = params.label?.trim()
      if (label === '') throw new IpcFailure('A persona needs a label', 'PERSONA_LABEL_REQUIRED')
      return personaRepo.updatePersona({ ...params, ...(label !== undefined ? { label } : {}) })
    },
    // The slot check and the profile lock check run before anything changes, and from that turn
    // until the delete settles no launch takes the Persona, so its browser cannot refuse the delete
    // after a render stopped (#1833). The queue then ends every render on the Persona's session and
    // starts none until the browser profiles are removed, the session is cleared and the row is
    // deleted, in that order (#2451).
    'persona:delete': async (_, id) => {
      refuseWhileLaunched(id, 'deleting this Persona')
      refuseWhileHeld(id)
      const release = launchedBrowser.holdForDeletion(id)
      try {
        return await recaptureService.withPersonaStopped(id, () => personaSessions.clearPersona(id))
      } finally {
        release()
      }
    },
    // The import seeds the partition and then each browser family's profile (#1833). It is
    // refused before anything changes while the Persona's browser holds the slot or a browser
    // left from an earlier run holds its profile, and from that turn no launch takes the Persona
    // until it settles.
    'persona:import': async (_, personaId) => {
      const { canceled, filePaths } = await dialog.showOpenDialog({
        title: 'Import cookies',
        filters: [
          { name: 'Cookie exports', extensions: ['txt', 'json'] },
          { name: 'All files', extensions: ['*'] }
        ],
        properties: ['openFile']
      })
      if (canceled || filePaths.length === 0) return null
      refuseImportWhileLaunched(personaId)
      refuseHeldPersonaProfiles(sessionDataPath, personaId)
      const release = launchedBrowser.holdForImport(personaId)
      try {
        return await personaSessions.importCookies(personaId, filePaths[0], {
          seedProfiles: seedProfilesOf(personaId)
        })
      } catch (err) {
        if (err instanceof UnsupportedCookieFileError) {
          throw new IpcFailure(err.message, 'PERSONA_COOKIE_FILE_UNSUPPORTED')
        }
        if (err instanceof personaSessions.PersonaNotFoundError) {
          throw new IpcFailure(err.message, 'PERSONA_NOT_FOUND')
        }
        throw err
      } finally {
        release()
      }
    },
    'persona:browserProfiles': () => listBrowserProfiles(),
    'persona:browserSites': (_, profileId) => {
      try {
        return listBrowserSites(String(profileId))
      } catch (err) {
        throw namingImportRefusal(err)
      }
    },
    // Runs under the refusals and the hold of the file import above.
    'persona:importFromBrowser': async (_, params) => {
      const { personaId, profileId, sites } = browserImport(params)
      refuseImportWhileLaunched(personaId)
      refuseWhileHeld(personaId)
      const release = launchedBrowser.holdForImport(personaId)
      try {
        return await personaSessions.importBrowserCookies(
          personaId,
          (nowSeconds) => readBrowserCookies(profileId, sites, nowSeconds),
          { seedProfiles: seedProfilesOf(personaId) }
        )
      } catch (err) {
        throw namingImportRefusal(err)
      } finally {
        release()
      }
    },
    'persona:storageState': () => personaSessions.getPersonaStorageState(),
    'persona:describe': async (_, personaId) => {
      try {
        return await personaSessions.describePersona(personaId)
      } catch (err) {
        if (err instanceof personaSessions.PersonaNotFoundError) {
          throw new IpcFailure(err.message, 'PERSONA_NOT_FOUND')
        }
        throw err
      }
    },
    'persona:keptSignIns': () => keptSignIns(),
    // Refused, held and stopped as a delete is. The id must be on the list, so no Persona that has
    // a row is cleared here, and no path from the renderer reaches the folders.
    'persona:clearKeptSignIn': async (_, id) => {
      if (!keptSignIns().some(({ personaId }) => personaId === id)) throw notKept()
      refuseWhileLaunched(id, 'clearing this sign-in')
      refuseWhileHeld(id)
      const release = launchedBrowser.holdForDeletion(id)
      try {
        await recaptureService.withPersonaStopped(id, async () => {
          if (!(await personaSessions.clearRemovedPersona(id, { sessionDataPath }))) throw notKept()
        })
      } finally {
        release()
      }
    }
  }
}
