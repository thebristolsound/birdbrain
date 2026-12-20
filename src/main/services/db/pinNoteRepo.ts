import { getDb, type PIN_TABLES } from '@main/services/db/core'
import type { PinNoteState } from '@shared/types'

// The Note beside each pin (storage design 2026-12-17, "Notes for pins"; #2540): an ordinary
// `notes` row with the pin's id, the pin's author and the pin's Case. The pin's own `body` stays
// as a plain text copy for releases that do not read the Note. This module holds the SQL that
// ties the two rows together; what is written and signed is decided by its callers.

export type PinTable = (typeof PIN_TABLES)[number]

// A pin is on a Capture or on an image Exhibit (#2552). Its Note is the same in both, but for the
// link: an image Exhibit's id must never go in `notes.capture_id` (storage design, "Annotations on
// image Exhibits"). `onId` is the Capture's or the Exhibit's id, whichever the pin is on.
export interface PinRowRef {
  id: string
  onId: string
  // NULL is this installation.
  author: string | null
}

// Both tables of pins, read as one. A pin's id is in one of them at most (#2577).
const pinsIn = (table: PinTable, column: string): string =>
  `SELECT id, '${table}' AS pin_table, ${column} AS on_id, number, body, created_at, updated_at,
          author_installation_id, version, deleted_at, rowid AS written
     FROM ${table}`
export const PINS = `(${pinsIn('annotation_pins', 'capture_id')}
   UNION ALL ${pinsIn('exhibit_annotation_pins', 'exhibit_id')})`

// The Case of a Capture or an Exhibit by id, or of one deleted from a Shared Case, through the
// record of that deletion.
export const caseOfPinned = (id: string): string =>
  `SELECT case_id FROM captures WHERE id = ${id}
   UNION ALL SELECT case_id FROM exhibits WHERE id = ${id}
   UNION ALL SELECT case_id FROM deleted_captures WHERE id = ${id}`

export interface PinNoteRead {
  state: PinNoteState
  // The text shown: the Note's when it is live, empty when it was deleted, and the pin's own
  // copy otherwise.
  body: string
  bodyDoc: string | null
}

// The Case a pin on the Capture or Exhibit `onId` belongs to.
export function pinCaseId(onId: string): string | undefined {
  const row = getDb()
    .prepare(`${caseOfPinned('@id')} LIMIT 1`)
    .get({ id: onId }) as { case_id: string } | undefined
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
  const sameAuthor = (note.author_installation_id ?? '') === (pin.author ?? '')
  if (!sameAuthor || note.case_id !== pinCaseId(pin.onId)) {
    return { state: 'taken', body: pinBody, bodyDoc: null }
  }
  if (note.deleted_at !== null) return { state: 'deleted', body: '', bodyDoc: null }
  return { state: 'note', body: note.body, bodyDoc: note.body_doc }
}

// Where this installation's pin keeps its Note: 'free' when no row holds the id, 'own' when its
// own Note does (live or deleted), and 'taken' when a row of another author or Case does.
export function ownPinNoteSlot(
  pinId: string,
  onId: string
): { slot: 'free' } | { slot: 'own'; deleted: boolean } | { slot: 'taken' } {
  const note = noteHolding(pinId)
  if (!note) return { slot: 'free' }
  if (note.author_installation_id !== null || note.case_id !== pinCaseId(onId)) {
    return { slot: 'taken' }
  }
  return { slot: 'own', deleted: note.deleted_at !== null }
}

// This installation's pin whose Note `noteId` is: the pin row with that id, no author, on a
// Capture or image Exhibit of the note's Case. Undefined for an ordinary note.
export function ownPinOfNote(noteId: string): { table: PinTable; deleted: boolean } | undefined {
  const row = getDb()
    .prepare(
      `SELECT p.pin_table, p.deleted_at
         FROM ${PINS} p JOIN notes n ON n.id = p.id
        WHERE p.id = ? AND p.author_installation_id IS NULL AND n.author_installation_id IS NULL
          AND n.case_id IN (${caseOfPinned('p.on_id')})`
    )
    .get(noteId) as { pin_table: PinTable; deleted_at: string | null } | undefined
  return row && { table: row.pin_table, deleted: row.deleted_at !== null }
}

export interface CasePinNote {
  // The pin's id, which is its Note's.
  id: string
  number: number
  // The Capture or the image Exhibit the pin is on.
  captureId: string
  onImage: boolean
  author: string | null
  // The member's name as the Case's roster holds it; null for this installation's own pins and for
  // an author the roster does not name.
  authorName: string | null
  // The Capture's title or the image Exhibit's name, or null once it is deleted.
  captureTitle: string | null
  // The Capture's address, and when it or the image Exhibit was added; null once it is deleted. An
  // image Exhibit has no address.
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
// A pin on a Capture deleted from a Shared Case is included, marked. An image Exhibit goes only with
// its Case, or from Settings > Database with its pins.
export function casePins(caseId: string): CasePinNote[] {
  const rows = getDb()
    .prepare(
      `SELECT p.id, p.number, p.on_id, p.pin_table, p.author_installation_id, p.body, p.created_at,
              p.updated_at,
              p.deleted_at IS NOT NULL AS pin_deleted,
              COALESCE(c.title, e.name) AS capture_title,
              c.url AS capture_url,
              COALESCE(c.created_at, e.committed_at) AS capture_created_at,
              (SELECT m.operator_name FROM case_members m
                WHERE m.case_id = @case_id AND m.installation_id = p.author_installation_id)
                AS author_name,
              c.id IS NULL AND e.id IS NULL AS capture_deleted,
              EXISTS (SELECT 1 FROM notes n
                       WHERE n.id = p.id AND n.case_id = @case_id
                         AND COALESCE(n.author_installation_id, '') =
                             COALESCE(p.author_installation_id, '')) AS has_note
         FROM ${PINS} p
         LEFT JOIN captures c ON p.pin_table = 'annotation_pins' AND c.id = p.on_id
         LEFT JOIN exhibits e ON p.pin_table = 'exhibit_annotation_pins' AND e.id = p.on_id
        WHERE @case_id IN (${caseOfPinned('p.on_id')})
        ORDER BY p.on_id, COALESCE(p.author_installation_id, ''), p.number`
    )
    .all({ case_id: caseId }) as Array<{
    id: string
    number: number
    on_id: string
    pin_table: PinTable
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
    captureId: r.on_id,
    onImage: r.pin_table === 'exhibit_annotation_pins',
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
// included: the pins the startup step writes a Note for, or with `caseId` those of one Case. By
// Case, so the step commits one Case at a time.
export function ownPinsWithoutNote(caseId?: string): Array<{
  table: PinTable
  id: string
  caseId: string
  onId: string
  body: string
  createdAt: string
  updatedAt: string
}> {
  return getDb()
    .prepare(
      `SELECT p.pin_table AS "table", p.id, h.case_id AS caseId, p.on_id AS onId, p.body,
              p.created_at AS createdAt, p.updated_at AS updatedAt
         FROM ${PINS} p
         JOIN (SELECT id, case_id FROM captures
                UNION SELECT id, case_id FROM exhibits WHERE kind = 'image') h ON h.id = p.on_id
        WHERE p.author_installation_id IS NULL AND p.deleted_at IS NULL
          AND (@case_id IS NULL OR h.case_id = @case_id)
          AND NOT EXISTS (SELECT 1 FROM notes n WHERE n.id = p.id)
        ORDER BY h.case_id, p.pin_table, p.written`
    )
    .all({ case_id: caseId ?? null }) as ReturnType<typeof ownPinsWithoutNote>
}

// How many of this installation's live pins hold a copy that differs from their Note's text: an
// older release opened on this database edits `body` alone (storage design, "Limit: opening an
// upgraded database in an older release").
export function ownPinsDifferingFromNote(): number {
  return getDb()
    .prepare(
      `SELECT COUNT(*) FROM ${PINS} p JOIN notes n ON n.id = p.id
        WHERE p.author_installation_id IS NULL AND p.deleted_at IS NULL
          AND n.author_installation_id IS NULL AND n.deleted_at IS NULL AND p.body <> n.body`
    )
    .pluck()
    .get() as number
}

// Writes a pin's Note row as it is first stored: the pin's id and Case, no title and no anchor
// (storage design, "Writing a pin's text"). For a pin on a Capture it holds the Capture and the
// Capture's address, so Notes names the page as it does for a note written on the Capture; for one
// on an image Exhibit it holds neither. Signing is the caller's.
export function insertPinNoteRow(row: {
  id: string
  caseId: string
  onId: string
  body: string
  bodyDoc: string | null
  createdAt: string
  updatedAt: string
}): void {
  const onImage =
    getDb().prepare('SELECT 1 FROM exhibit_annotation_pins WHERE id = ?').get(row.id) !== undefined
  const sourceUrl = getDb()
    .prepare('SELECT url FROM captures WHERE id = ?')
    .pluck()
    .get(row.onId) as string | undefined
  getDb()
    .prepare(
      `INSERT INTO notes (id, case_id, capture_id, title, body, body_doc, anchor_kind, anchor_json,
         source_url, screenshot_path, created_at, updated_at)
       VALUES (?, ?, ?, '', ?, ?, NULL, NULL, ?, NULL, ?, ?)`
    )
    .run(
      row.id,
      row.caseId,
      onImage ? null : row.onId,
      row.body,
      row.bodyDoc,
      sourceUrl ?? null,
      row.createdAt,
      row.updatedAt
    )
}
