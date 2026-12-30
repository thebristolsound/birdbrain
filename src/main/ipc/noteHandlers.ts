import { MENTION_TARGET_TYPES } from '@shared/noteDoc'
import type { NoteBacklinksParams } from '@shared/ipc'
import * as captureRepo from '@main/services/db/captureRepo'
import * as extractedDataRepo from '@main/services/db/extractedDataRepo'
import * as noteRepo from '@main/services/db/noteRepo'
import * as noteReferenceRepo from '@main/services/db/noteReferenceRepo'
import type { CaptureLifecycle } from '@main/services/captureLifecycle'
import { captureDeletions } from '@main/services/captureDeletions'
import { IpcFailure } from '@main/ipcWrap'
import type { IpcHandlers } from '@main/ipc/handlers'

// A cross-case anchor (#234) or Mention (#389) is the note-write failure
// mode that needs a structured IpcFailure rather than a rejected promise,
// so the renderer can branch on it explicitly instead of treating it as an
// unexpected error.
export function rethrowNoteCaseMismatch(err: unknown): never {
  if (err instanceof noteRepo.AnchorCaseMismatchError) {
    throw new IpcFailure(err.message, 'ANCHOR_CASE_MISMATCH')
  }
  if (err instanceof noteReferenceRepo.MentionCaseMismatchError) {
    throw new IpcFailure(err.message, 'MENTION_CASE_MISMATCH')
  }
  throw err
}

export interface NotePorts {
  captureLifecycle: Pick<CaptureLifecycle, 'reprocessCase'>
}

type NoteChannel =
  | 'notes:list'
  | 'notes:get'
  | 'notes:create'
  | 'notes:update'
  | 'notes:delete'
  | 'notes:count'
  | 'notes:references'
  | 'notes:backlinks'
  | 'notes:backlinkCounts'
  | 'notes:referenceEdges'
  | 'notes:captureDeletions'
  | 'notes:searchPins'
  | 'notes:search'
  | 'search:query'
  | 'extractedData:categories'
  | 'extractedData:subcategories'
  | 'extractedData:items'
  | 'extractedData:count'
  | 'extractedData:search'
  | 'extractedData:reprocess'

export function noteHandlers({ captureLifecycle }: NotePorts): IpcHandlers<NoteChannel> {
  return {
    // Notes
    'notes:list': (_, caseId) => noteRepo.withAuthors(caseId, noteRepo.listShownNotes(caseId)),
    'notes:get': (_, id) => noteRepo.getNote(id),
    'notes:create': (_, params) => {
      try {
        return noteRepo.createNote(params)
      } catch (err) {
        rethrowNoteCaseMismatch(err)
      }
    },
    'notes:update': (_, params) => {
      try {
        return noteRepo.updateNote(params)
      } catch (err) {
        rethrowNoteCaseMismatch(err)
      }
    },
    'notes:delete': (_, id) => noteRepo.deleteNote(id),
    'notes:count': (_, caseId) => noteRepo.getNoteCount(caseId),
    'notes:references': (_, noteId) => noteReferenceRepo.referencesForNote(noteId),
    // The one new reference channel taking a payload object rather than a bare
    // id, so it gets the shape check the other payload channels get (#394's
    // validateBatchPayload, recapture, wayback): a targetType off the enum would
    // otherwise reach the query and come back as an honest-looking empty list.
    'notes:backlinks': (_, params) => {
      const p = params as Partial<NoteBacklinksParams> | null | undefined
      if (
        !p ||
        typeof p.caseId !== 'string' ||
        typeof p.targetId !== 'string' ||
        !(MENTION_TARGET_TYPES as readonly unknown[]).includes(p.targetType)
      ) {
        throw new IpcFailure('Invalid backlinks payload', 'INVALID_BACKLINKS_PAYLOAD')
      }
      return noteReferenceRepo.backlinksForTarget(p as NoteBacklinksParams)
    },
    'notes:backlinkCounts': (_, caseId) => noteReferenceRepo.backlinkCountsForCase(caseId),
    'notes:referenceEdges': (_, caseId) => {
      if (typeof caseId !== 'string') {
        throw new IpcFailure('Invalid caseId: expected string')
      }
      return noteReferenceRepo.referenceEdgesForCase(caseId)
    },
    'notes:captureDeletions': (_, caseId) => {
      if (typeof caseId !== 'string') {
        throw new IpcFailure('Invalid caseId: expected string')
      }
      return captureDeletions(caseId)
    },
    'notes:searchPins': (_, caseId, query) => {
      if (typeof caseId !== 'string' || typeof query !== 'string') {
        throw new IpcFailure('Invalid pin note search: expected a caseId and a query')
      }
      return noteRepo.searchPinNotes(caseId, query)
    },
    'notes:search': (_, caseId, query) => {
      try {
        return noteRepo.searchShownNotes(caseId, query)
      } catch {
        // FTS5 still throws on a query toFtsMatchQuery leaves invalid, such as a dangling
        // `foo AND`. An empty array here would read as "no matches", so report the failure.
        throw new IpcFailure('Search could not run', 'SEARCH_FAILED')
      }
    },

    // Search
    'search:query': (_, caseId, query) => {
      try {
        return captureRepo.searchCaptures(query, caseId)
      } catch {
        throw new IpcFailure('Search could not run', 'SEARCH_FAILED')
      }
    },

    // Extracted Data
    'extractedData:categories': (_, caseId) => extractedDataRepo.getExtractedCategories(caseId),
    'extractedData:subcategories': (_, caseId, category) =>
      extractedDataRepo.getExtractedSubcategories(caseId, category),
    'extractedData:items': (_, caseId, category, subcategory) =>
      extractedDataRepo.getExtractedItems(caseId, category, subcategory),
    'extractedData:count': (_, caseId) => extractedDataRepo.getExtractedDataCountForCase(caseId),
    'extractedData:search': (_, caseId, query) =>
      extractedDataRepo.searchExtractedData(caseId, query),
    'extractedData:reprocess': (_, caseId) => captureLifecycle.reprocessCase(caseId)
  }
}
