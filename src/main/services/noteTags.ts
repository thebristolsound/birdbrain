import * as captureRepo from '@main/services/db/captureRepo'
import { withTransaction } from '@main/services/db/core'
import * as noteRepo from '@main/services/db/noteRepo'
import * as tagRepo from '@main/services/db/tagRepo'
import type {
  ApplyTagToNoteParams,
  ApplyTagToNoteResult,
  NoteTagParams,
  RemoveTagFromNoteResult
} from '@shared/ipc'
import type { Note, Tag } from '@shared/types'

/** Thrown when the note a tag was aimed at is not in the database. */
export class NoteNotFoundError extends Error {
  constructor(noteId: string) {
    super(`Note ${noteId} not found`)
    this.name = 'NoteNotFoundError'
  }
}

/** Thrown when a tag named by its id is not in the database, or was deleted. */
export class TagNotFoundError extends Error {
  constructor(tagId: string) {
    super(`Tag ${tagId} not found`)
    this.name = 'TagNotFoundError'
  }
}

function requireNote(noteId: string): Note {
  const note = noteRepo.getNote(noteId)
  if (!note) throw new NoteNotFoundError(noteId)
  return note
}

function requireTag(tagId: string): Tag {
  const tag = tagRepo.getTag(tagId)
  if (!tag) throw new TagNotFoundError(tagId)
  return tag
}

/**
 * The capture a note's tag ALSO lands on, or undefined when the note names
 * none.
 *
 * Two ways a note reaches a capture and they are not the same thing: the
 * `capture_id` column (the note was written against that capture) and an
 * anchor (the note cites a passage or finding in one). The column wins when
 * both are present because it is the note's own binding rather than a citation
 * inside its body, and every anchor kind already carries a `captureId`.
 */
export function captureForNote(note: Note): string | undefined {
  return note.captureId ?? note.anchor?.captureId
}

/**
 * Apply a tag to a note, by name (#391, ruling R15) or by the id of a tag that
 * exists (#2284).
 *
 * The tag attaches to the note ALWAYS, and additionally to the note's capture
 * when it has one — so a tag raised from a passage of a note still reaches
 * capture-level filtering and the Signals coverage strip, which read
 * `exhibit_tags` and know nothing about notes.
 *
 * One transaction covers the lookup, the create and both attachments: a
 * half-applied tag would claim on one surface what it denies on the other.
 */
export function applyTagToNote(params: ApplyTagToNoteParams): ApplyTagToNoteResult {
  const { tagId } = params
  const name = params.name?.trim()
  if (tagId === undefined && !name) throw new Error('Tag name is required')

  return withTransaction(() => {
    const note = requireNote(params.noteId)
    const tag = tagId === undefined ? tagRepo.findOrCreateTagByName(name!) : requireTag(tagId)
    tagRepo.addTagToNote({ noteId: note.id, tagId: tag.id })

    // An anchor keeps naming its capture after that capture is deleted — the
    // `capture-missing` gap is deliberate — so the id can be dead. Inserting a
    // dead id fails exhibit_tags' foreign key and rolls the note's own tag back
    // with it, which would leave a surviving note unable to be tagged at all.
    // The note half is valid on its own, so fall back to it.
    const captureId = captureForNote(note)
    const capture = captureId ? captureRepo.getCapture(captureId) : undefined
    if (capture) tagRepo.addTagToCapture({ captureId: capture.id, tagId: tag.id })

    return { tag, captureId: capture?.id }
  })
}

/**
 * Remove this installation's application of a tag from a note (#2284). The
 * note's Capture keeps its tag: nothing records whether the note gave it the tag
 * or the Operator put it there by hand. The result says what is left, so the
 * notice does not have to guess.
 */
export function removeTagFromNote(params: NoteTagParams): RemoveTagFromNoteResult {
  return withTransaction(() => {
    const note = requireNote(params.noteId)
    const removed = tagRepo.removeTagFromNote(params)
    const captureId = captureForNote(note)
    const held = captureId !== undefined && captureRepo.getCapture(captureId) !== undefined
    const keeps = held && tagRepo.getTagsForCapture(captureId).some((t) => t.id === params.tagId)
    return {
      removed,
      others: tagRepo.otherMembersOnNoteTag(note.caseId, params),
      captureId: keeps ? captureId : undefined,
      captureDeleted: captureId !== undefined && !held
    }
  })
}

/**
 * Undo of a removal (#2284): this installation's application of the same tag on
 * the note again. Unlike `applyTagToNote` it leaves the Capture alone, which the
 * removal did not change, and it creates no tag.
 */
export function restoreTagToNote(params: NoteTagParams): void {
  withTransaction(() => {
    const note = requireNote(params.noteId)
    const tag = requireTag(params.tagId)
    tagRepo.addTagToNote({ noteId: note.id, tagId: tag.id })
  })
}
