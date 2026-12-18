import { getDb } from '@main/services/db/core'
import type { PinNoteState } from '@shared/types'

// The Note beside each pin (storage design 2026-12-17, "Notes for pins"; #2540): an ordinary
// `notes` row with the pin's id, the pin's author and the pin's Case. The pin's own `body` stays
// as a plain text copy for releases that do not read the Note. This module holds the SQL that
// ties the two rows together; what is written and signed is decided by its callers.

export interface PinRowRef {
  id: string
  capture_id: string
  author_installation_id: string | null
}

export interface PinNoteRead {
  state: PinNoteState
  // The text shown: the Note's when it is live, empty when it was deleted, and the pin's own
  // copy otherwise.
  body: string
  bodyDoc: string | null
}

// The Case a pin belongs to, through its Capture or, for a Capture deleted from a Shared Case,
// through the record of that deletion.
export function pinCaseId(captureId: string): string | undefined {
  const row = getDb()
    .prepare(
      `SELECT case_id FROM captures WHERE id = ?
        UNION ALL SELECT case_id FROM deleted_captures WHERE id = ? LIMIT 1`
    )
    .get(captureId, captureId) as { case_id: string } | undefined
  return row?.case_id
}

interface NoteHolder {
  author_installation_id: string | null
  case_id: string
  body: string
  body_doc: string | null
  deleted_at: string | null
}

function noteHolding(id: string): NoteHolder | undefined {
  return getDb()
    .prepare(
      'SELECT author_installation_id, case_id, body, body_doc, deleted_at FROM notes WHERE id = ?'
    )
    .get(id) as NoteHolder | undefined
}

// The storage design's read rule. The id alone is not enough: a member could sign a Note under
// the id of someone else's pin, and a restored archive can bring a pin into a second Case while
// the first still holds a Note with that id. A row that does not match in author and Case is
// 'taken': the pin shows its own signed copy, never text its author did not write.
export function readPinNote(pin: PinRowRef, pinBody: string): PinNoteRead {
  const note = noteHolding(pin.id)
  if (!note) return { state: 'pin', body: pinBody, bodyDoc: null }
  const sameAuthor = (note.author_installation_id ?? '') === (pin.author_installation_id ?? '')
  if (!sameAuthor || note.case_id !== pinCaseId(pin.capture_id)) {
    return { state: 'taken', body: pinBody, bodyDoc: null }
  }
  if (note.deleted_at !== null) return { state: 'deleted', body: '', bodyDoc: null }
  return { state: 'note', body: note.body, bodyDoc: note.body_doc }
}

// Where this installation's pin keeps its Note: 'free' when no row holds the id, 'own' when its
// own Note does (live or deleted), and 'taken' when a row of another author or Case does.
export function ownPinNoteSlot(
  pinId: string,
  captureId: string
): { slot: 'free' } | { slot: 'own'; deleted: boolean } | { slot: 'taken' } {
  const note = noteHolding(pinId)
  if (!note) return { slot: 'free' }
  if (note.author_installation_id !== null || note.case_id !== pinCaseId(captureId)) {
    return { slot: 'taken' }
  }
  return { slot: 'own', deleted: note.deleted_at !== null }
}

// This installation's pin whose Note `noteId` is: the pin row with that id, no author, on a
// Capture of the note's Case. Undefined for an ordinary note.
export function ownPinOfNote(
  noteId: string
): { id: string; capture_id: string; deleted_at: string | null; version: number } | undefined {
  return getDb()
    .prepare(
      `SELECT p.id, p.capture_id, p.deleted_at, p.version
         FROM annotation_pins p JOIN notes n ON n.id = p.id
        WHERE p.id = ? AND p.author_installation_id IS NULL AND n.author_installation_id IS NULL
          AND n.case_id IN (SELECT case_id FROM captures WHERE id = p.capture_id
                            UNION ALL SELECT case_id FROM deleted_captures WHERE id = p.capture_id)`
    )
    .get(noteId) as
    { id: string; capture_id: string; deleted_at: string | null; version: number } | undefined
}

export interface CasePinNote {
  // The pin's id, which is its Note's.
  id: string
  number: number
  captureId: string
  author: string | null
  // The member's name as the Case's roster holds it; null for this installation's own pins and for
  // an author the roster does not name.
  authorName: string | null
  // The Capture's title, or null once the Capture is deleted.
  captureTitle: string | null
  // The Capture's address and when it was taken, or null once the Capture is deleted.
  captureUrl: string | null
  captureCreatedAt: string | null
  captureDeleted: boolean
  pinDeleted: boolean
  // The pin's own copy, and whether its author's Note exists for it.
  body: string
  hasNote: boolean
  createdAt: string
  updatedAt: string
}

// Every pin of a Case, with whether its Note exists: the pins Notes lists and the export reads.
// A pin on a Capture deleted from a Shared Case is included, marked.
export function casePins(caseId: string): CasePinNote[] {
  const rows = getDb()
    .prepare(
      `SELECT p.id, p.number, p.capture_id, p.author_installation_id, p.body, p.created_at,
              p.updated_at,
              p.deleted_at IS NOT NULL AS pin_deleted,
              (SELECT c.title FROM captures c WHERE c.id = p.capture_id) AS capture_title,
              (SELECT c.url FROM captures c WHERE c.id = p.capture_id) AS capture_url,
              (SELECT c.created_at FROM captures c WHERE c.id = p.capture_id) AS capture_created_at,
              (SELECT m.operator_name FROM case_members m
                WHERE m.case_id = @case_id AND m.installation_id = p.author_installation_id)
                AS author_name,
              NOT EXISTS (SELECT 1 FROM captures c WHERE c.id = p.capture_id) AS capture_deleted,
              EXISTS (SELECT 1 FROM notes n
                       WHERE n.id = p.id AND n.case_id = @case_id
                         AND COALESCE(n.author_installation_id, '') =
                             COALESCE(p.author_installation_id, '')) AS has_note
         FROM annotation_pins p
        WHERE p.capture_id IN (SELECT id FROM captures WHERE case_id = @case_id
                               UNION SELECT id FROM deleted_captures WHERE case_id = @case_id)
        ORDER BY p.capture_id, COALESCE(p.author_installation_id, ''), p.number`
    )
    .all({ case_id: caseId }) as Array<{
    id: string
    number: number
    capture_id: string
    author_installation_id: string | null
    body: string
    created_at: string
    updated_at: string
    pin_deleted: number
    capture_title: string | null
    capture_url: string | null
    capture_created_at: string | null
    author_name: string | null
    capture_deleted: number
    has_note: number
  }>
  return rows.map((r) => ({
    id: r.id,
    number: r.number,
    captureId: r.capture_id,
    author: r.author_installation_id,
    authorName: r.author_name,
    captureTitle: r.capture_title,
    captureUrl: r.capture_url,
    captureCreatedAt: r.capture_created_at,
    captureDeleted: r.capture_deleted === 1,
    pinDeleted: r.pin_deleted === 1,
    body: r.body,
    hasNote: r.has_note === 1,
    createdAt: r.created_at,
    updatedAt: r.updated_at
  }))
}

// This installation's live pins with no Note under their id, of any author or Case, a deleted one
// included: the pins the startup step writes a Note for. By Case, so the step commits one Case at
// a time.
export function ownPinsWithoutNote(): Array<{
  caseId: string
  id: string
  captureId: string
  body: string
}> {
  return getDb()
    .prepare(
      `SELECT c.case_id AS caseId, p.id, p.capture_id AS captureId, p.body
         FROM annotation_pins p JOIN captures c ON c.id = p.capture_id
        WHERE p.author_installation_id IS NULL AND p.deleted_at IS NULL
          AND NOT EXISTS (SELECT 1 FROM notes n WHERE n.id = p.id)
        ORDER BY c.case_id, p.rowid`
    )
    .all() as Array<{ caseId: string; id: string; captureId: string; body: string }>
}

// How many of this installation's live pins hold a copy that differs from their Note's text: an
// older release opened on this database edits `body` alone (storage design, "Limit: opening an
// upgraded database in an older release").
export function ownPinsDifferingFromNote(): number {
  return getDb()
    .prepare(
      `SELECT COUNT(*) FROM annotation_pins p JOIN notes n ON n.id = p.id
        WHERE p.author_installation_id IS NULL AND p.deleted_at IS NULL
          AND n.author_installation_id IS NULL AND n.deleted_at IS NULL AND p.body <> n.body`
    )
    .pluck()
    .get() as number
}

// Writes a pin's Note row as it is first stored: the pin's id, Case and Capture, no title and no
// anchor (storage design, "Writing a pin's text"). The source address is the Capture's, so Notes
// names the page as it does for a note written on the Capture. Signing is the caller's.
export function insertPinNoteRow(row: {
  id: string
  caseId: string
  captureId: string
  body: string
  bodyDoc: string | null
  createdAt: string
  updatedAt: string
}): void {
  const sourceUrl = getDb()
    .prepare('SELECT url FROM captures WHERE id = ?')
    .pluck()
    .get(row.captureId) as string | undefined
  getDb()
    .prepare(
      `INSERT INTO notes (id, case_id, capture_id, title, body, body_doc, anchor_kind, anchor_json,
         source_url, screenshot_path, created_at, updated_at)
       VALUES (?, ?, ?, '', ?, ?, NULL, NULL, ?, NULL, ?, ?)`
    )
    .run(
      row.id,
      row.caseId,
      row.captureId,
      row.body,
      row.bodyDoc,
      sourceUrl ?? null,
      row.createdAt,
      row.updatedAt
    )
}
