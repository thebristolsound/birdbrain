import { randomUUID } from 'crypto'
// eslint-disable-next-line no-restricted-imports -- owns the annotations/annotation_pins aggregate's SQL; repo home resolved by 2026-07-11-capture-row-ownership plan
import { getDb, syncColumnValues, withTransaction, type ImportCtx } from '@main/services/db/core'
import { listCaseMembers } from '@main/services/db/caseMemberRepo'
import { writePinNote } from '@main/services/db/noteRepo'
import { rewriteReferencesForNote } from '@main/services/db/noteReferenceRepo'
import {
  insertPinNoteRow,
  ownPinNoteSlot,
  ownPinsDifferingFromNote,
  ownPinsWithoutNote,
  pinCaseId,
  readPinNote
} from '@main/services/db/pinNoteRepo'
import { assertLiveReference, isSharedCaseId, readRow } from '@main/services/db/workingRowRepo'
import { getInstallationIdIfSet } from '@main/services/installationId'
import { logger } from '@main/services/logger'
import { ident } from '@main/services/logSafe'
import { assertDrawable } from '@main/services/renderAnnotationsSvg'
import {
  allocateLocalVersion,
  deleteLocalRow,
  rewriteLocalRow,
  rowVerifiesAsOwn,
  signLocalRow
} from '@main/services/sharing/workingRows'
import type {
  AnnotationsBundle,
  AnnotationPin,
  AnnotationShape,
  CaptureAnnotations
} from '@shared/types'
import type { SaveAnnotationsParams, UpsertAnnotationPinParams } from '@shared/ipc'
import { hueFor, type RosterHue } from '@shared/memberHues'
import { noteDocToText, parseNoteDoc } from '@shared/noteDoc'

const SCHEMA_VERSION = 1

interface AnnotationRow {
  capture_id: string
  schema_version: number
  shapes_json: string
  image_width: number
  image_height: number
  updated_at: string
  updated_by: string | null
  author_installation_id: string | null
}

interface PinRow {
  id: string
  capture_id: string
  number: number
  body: string
  created_at: string
  updated_at: string
  author_installation_id: string | null
  version: number
  deleted_at: string | null
}

// The stored shapes as they are, unknown kinds included, so the editor still
// opens the Capture. Whoever draws or replaces them calls assertDrawable.
function parseShapes(shapesJson: string): AnnotationShape[] {
  let shapes: unknown
  try {
    shapes = JSON.parse(shapesJson)
  } catch {
    // Reported below with the other text that holds no list.
  }
  if (!Array.isArray(shapes)) {
    throw new Error('This version of Birdbrain cannot read the stored annotations.')
  }
  return shapes
}

// A NULL author is this installation, whose hue is always the accent. Any other
// author takes the hue the Members screen gives it. With no id loaded, as in the
// MCP server, that author is not this installation, so the read does not fail.
function authorHue(row: AnnotationRow): RosterHue {
  if (row.author_installation_id === null) return 'accent'
  const capture = getDb()
    .prepare('SELECT case_id FROM captures WHERE id = ?')
    .get(row.capture_id) as { case_id: string } | undefined
  const members = capture ? listCaseMembers(capture.case_id) : []
  return hueFor(members, getInstallationIdIfSet() ?? '', row.author_installation_id)
}

function rowToAnnotations(row: AnnotationRow): CaptureAnnotations {
  return {
    captureId: row.capture_id,
    schemaVersion: row.schema_version,
    shapes: parseShapes(row.shapes_json),
    imageWidth: row.image_width,
    imageHeight: row.image_height,
    updatedAt: row.updated_at,
    updatedBy: row.updated_by,
    authorHue: authorHue(row)
  }
}

// A pin as the screens and the report read it: its text by the storage design's read rule, from
// its Note when one of its author's in its Case holds the id (#2540).
function rowToPin(row: PinRow): AnnotationPin {
  const note = readPinNote(row, row.body)
  return {
    id: row.id,
    captureId: row.capture_id,
    number: row.number,
    body: note.body,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    ...(note.bodyDoc !== null ? { bodyDoc: note.bodyDoc } : {}),
    noteState: note.state,
    readOnly: row.author_installation_id !== null
  }
}

// Writes the text of this installation's pin `pinId`: its Note and its own copy in one
// transaction, both signed at one version, so a member receives the two together (storage design,
// "Writing a pin's text"). When a row of another author or Case holds the id, no Note can be
// written, and the pin's copy alone takes the text, as plain text.
function writePinText(
  pinId: string,
  captureId: string,
  text: Pick<UpsertAnnotationPinParams, 'body' | 'bodyDoc'>,
  now: string
): void {
  const version = allocateLocalVersion()
  const slot = ownPinNoteSlot(pinId, captureId)
  const caseId = pinCaseId(captureId)
  const body =
    slot.slot === 'taken' || caseId === undefined
      ? text.bodyDoc !== undefined
        ? noteDocToText(parseNoteDoc(text.bodyDoc))
        : text.body
      : writePinNote({ id: pinId, caseId, captureId, ...text, at: now, version })
  getDb()
    .prepare('UPDATE annotation_pins SET body = ?, updated_at = ? WHERE id = ?')
    .run(body, now, pinId)
  signLocalRow('annotation_pins', { id: pinId }, { deletedAt: null, version })
}

// A Capture holds one annotation layer per author since migration 39. This
// installation's layer is the one read, edited and burned into exports; when
// it has none, the layer with the lowest author installation id is read, so
// the choice does not depend on row order. The pins returned are the layer's
// author's: a drawing's pins are numbered within it, and listing another
// member's pins beside it would cite numbers the drawing does not carry.
// Tombstoned layers and pins (#1512) are skipped like removed ones, and so is
// every row on a Capture this database no longer holds: another member's rows
// on a deleted Capture are kept as signed (#1877) and hidden with it.
const CAPTURE_HELD = 'EXISTS (SELECT 1 FROM captures WHERE id = @captureId)'

export function getAnnotations(captureId: string): AnnotationsBundle {
  const annRow = getDb()
    .prepare(
      `SELECT * FROM annotations
        WHERE capture_id = @captureId AND deleted_at IS NULL AND ${CAPTURE_HELD}
       ORDER BY COALESCE(author_installation_id, '')
       LIMIT 1`
    )
    .get({ captureId }) as AnnotationRow | undefined
  const author = annRow?.author_installation_id ?? ''
  const pinRows = getDb()
    .prepare(
      `SELECT * FROM annotation_pins
        WHERE capture_id = @captureId AND COALESCE(author_installation_id, '') = @author
          AND deleted_at IS NULL AND ${CAPTURE_HELD}
        ORDER BY number ASC`
    )
    .all({ captureId, author }) as PinRow[]
  // The numbers alone: a deleted pin's note is never sent for display (#2541).
  const deletedPins = getDb()
    .prepare(
      `SELECT number FROM annotation_pins
        WHERE capture_id = @captureId AND COALESCE(author_installation_id, '') = @author
          AND deleted_at IS NOT NULL AND ${CAPTURE_HELD}
        ORDER BY number ASC`
    )
    .pluck()
    .all({ captureId, author }) as number[]
  return {
    annotations: annRow ? rowToAnnotations(annRow) : null,
    pins: pinRows.map(rowToPin),
    deletedPins
  }
}

export function saveAnnotations(
  params: SaveAnnotationsParams,
  updatedBy: string | null = null
): CaptureAnnotations {
  assertDrawable(params.shapes)
  const now = new Date().toISOString()
  return withTransaction(() => {
    // The upsert replaces the whole layer, so a stored one this version cannot
    // draw in full is kept instead. A layer the Operator deleted holds nothing
    // to keep, and is replaced.
    const stored = getDb()
      .prepare(
        `SELECT shapes_json FROM annotations
          WHERE capture_id = ? AND COALESCE(author_installation_id, '') = ''
            AND deleted_at IS NULL`
      )
      .get(params.captureId) as Pick<AnnotationRow, 'shapes_json'> | undefined
    if (stored) assertDrawable(parseShapes(stored.shapes_json))
    // Upserts this installation's layer, restoring it when it was deleted.
    getDb()
      .prepare(
        `INSERT INTO annotations (capture_id, schema_version, shapes_json, image_width, image_height, updated_at, updated_by)
       VALUES (?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(capture_id, COALESCE(author_installation_id, '')) DO UPDATE SET
         schema_version = excluded.schema_version,
         shapes_json = excluded.shapes_json,
         image_width = excluded.image_width,
         image_height = excluded.image_height,
         updated_at = excluded.updated_at,
         updated_by = excluded.updated_by`
      )
      .run(
        params.captureId,
        SCHEMA_VERSION,
        JSON.stringify(params.shapes),
        params.imageWidth,
        params.imageHeight,
        now,
        updatedBy
      )
    signLocalRow('annotations', { capture_id: params.captureId }, { deletedAt: null })
    return rowToAnnotations(
      getDb()
        .prepare(
          "SELECT * FROM annotations WHERE capture_id = ? AND COALESCE(author_installation_id, '') = ''"
        )
        .get(params.captureId) as AnnotationRow
    )
  })
}

// Clears this installation's layer only: another member's drawing is theirs
// to clear.
export function deleteAnnotations(captureId: string): void {
  deleteLocalRow('annotations', { capture_id: captureId })
}

export function upsertPin(params: UpsertAnnotationPinParams): AnnotationPin {
  const db = getDb()
  const now = new Date().toISOString()

  return withTransaction(() => {
    if (params.id) {
      const held = db
        .prepare('SELECT author_installation_id FROM annotation_pins WHERE id = ?')
        .get(params.id) as { author_installation_id: string | null } | undefined
      // Another member's pin is theirs to edit; this installation's own pin
      // is updated, and restored when it had been deleted.
      if (held && held.author_installation_id !== null) {
        throw new Error(`Pin ${params.id} belongs to another member`)
      }
      if (held) {
        const pin = ownPin(params.id)!
        writePinText(params.id, pin.capture_id, params, now)
        return rowToPin(
          db.prepare('SELECT * FROM annotation_pins WHERE id = ?').get(params.id) as PinRow
        )
      }
    }

    const id = params.id ?? randomUUID()
    // Numbered within this installation's pins on the Capture, tombstoned
    // ones included so a number is never reused: a member's numbers are
    // its own layer's, and two members numbering one Capture do not collide.
    const row = db
      .prepare(
        `SELECT COALESCE(MAX(number), 0) + 1 AS next FROM annotation_pins
          WHERE capture_id = ? AND author_installation_id IS NULL`
      )
      .get(params.captureId) as { next: number }
    const number = row.next

    db.prepare(
      "INSERT INTO annotation_pins (id, capture_id, number, body, created_at, updated_at) VALUES (?, ?, ?, '', ?, ?)"
    ).run(id, params.captureId, number, now, now)
    writePinText(id, params.captureId, params, now)

    return rowToPin(db.prepare('SELECT * FROM annotation_pins WHERE id = ?').get(id) as PinRow)
  })
}

// A deleted pin's record stays in every Case, marked deleted, as a Shared Case already kept it
// (#2538): its number is retired, and restorePin brings the same pin back with its number and
// note. In a Case nobody shared the note is kept only for that, within the sitting: the startup
// step and the first share empty it, and a Case Archive carries the record without it
// (emptyDeletedPinText). In a Case nobody shared, deleting the Capture or the Case removes the
// record for good. In a Shared Case the Capture's rows stay as tombstones, unless no other member
// reads that Capture, when this installation's own rows are removed.
//
// The pin's Note is deleted with it, at the same version, unless it was already deleted (storage
// design, "Deleting and restoring"). Its record stays in every Case too, for Undo.
export function deletePin(pinId: string): void {
  withTransaction(() => {
    const row = ownPin(pinId)
    if (!row || row.deleted_at !== null) return
    const version = allocateLocalVersion()
    const deletedAt = new Date().toISOString()
    signLocalRow('annotation_pins', { id: pinId }, { deletedAt, version })
    const slot = ownPinNoteSlot(pinId, row.capture_id)
    if (slot.slot === 'own' && !slot.deleted) {
      signLocalRow('notes', { id: pinId }, { deletedAt, version })
    }
  })
}

// Undo and redo of a pin's removal. A pin this installation does not hold, or another member's,
// is refused: there is nothing of its own to bring back. Its Note comes back with it only when the
// same act deleted it, which the shared version shows: a Note the Operator deleted on purpose
// before deleting the pin stays deleted.
export function restorePin(pinId: string): AnnotationPin {
  return withTransaction(() => {
    const row = ownPin(pinId)
    if (!row) throw new Error(`Pin ${pinId} is not held, so it cannot be restored`)
    if (row.deleted_at !== null) {
      const version = allocateLocalVersion()
      const note = readRow('notes', { id: pinId }, null)
      const slot = ownPinNoteSlot(pinId, row.capture_id)
      if (slot.slot === 'own' && slot.deleted && note?.version === row.version) {
        signLocalRow('notes', { id: pinId }, { deletedAt: null, version })
      }
      signLocalRow('annotation_pins', { id: pinId }, { deletedAt: null, version })
    }
    return rowToPin(
      getDb().prepare('SELECT * FROM annotation_pins WHERE id = ?').get(pinId) as PinRow
    )
  })
}

// This installation's deleted pins whose note is not yet emptied. Deleted text must not travel
// because the record is kept (storage design, 2026-12-17): a Case nobody shared would offer it to
// members at its first share, and a Case Archive would carry it.
const OWN_DELETED_PIN_TEXT = `p.author_installation_id IS NULL AND p.deleted_at IS NOT NULL
  AND p.body <> ''`

// This installation's deleted Notes whose text is not yet emptied (#2540). A pin's Note is kept as
// a tombstone in every Case, for Undo, and outlives its pin when the pin's Capture is deleted from
// a Case nobody shared; any other Note of such a Case is removed when deleted, so a tombstone of
// this installation's there holds deleted text whichever it is.
const OWN_DELETED_NOTE_TEXT = `n.author_installation_id IS NULL AND n.deleted_at IS NOT NULL
  AND (n.title <> '' OR n.body <> '' OR n.body_doc IS NOT NULL)`

// Empties the note of this installation's deleted pins on the Case's Captures, and the text of its
// deleted Notes in the Case, signing each row again when it verified before. The first share calls
// it in the transaction that marks the Case shared, before any row is offered. Returns the number
// of pins emptied.
export function emptyDeletedPinText(caseId: string): number {
  return withTransaction(() => {
    const db = getDb()
    const ids = db
      .prepare(
        `SELECT p.id FROM annotation_pins p JOIN captures c ON c.id = p.capture_id
          WHERE c.case_id = ? AND ${OWN_DELETED_PIN_TEXT}`
      )
      .pluck()
      .all(caseId) as string[]
    const empty = db.prepare("UPDATE annotation_pins SET body = '' WHERE id = ?")
    for (const id of ids) rewriteLocalRow('annotation_pins', { id }, () => empty.run(id))
    const noteIds = db
      .prepare(`SELECT n.id FROM notes n WHERE n.case_id = ? AND ${OWN_DELETED_NOTE_TEXT}`)
      .pluck()
      .all(caseId) as string[]
    const emptyNote = db.prepare(
      `UPDATE notes SET title = '', body = '', body_doc = NULL
        WHERE id = ? AND author_installation_id IS NULL`
    )
    for (const id of noteIds) {
      rewriteLocalRow('notes', { id }, () => emptyNote.run(id))
      rewriteReferencesForNote(id, [])
    }
    return ids.length
  })
}

// The startup step: Undo does not outlast the sitting, so nothing needs a deleted pin's note by
// the next launch. One Case at a time, in every Case nobody shared; a failure in one Case is
// logged and the rest go on.
export function emptyUnsharedDeletedPinText(): number {
  const caseIds = getDb()
    .prepare(
      `SELECT c.case_id FROM annotation_pins p
         JOIN captures c ON c.id = p.capture_id
         JOIN cases k ON k.id = c.case_id
        WHERE k.shared_at IS NULL AND ${OWN_DELETED_PIN_TEXT}
       UNION
       SELECT n.case_id FROM notes n JOIN cases k ON k.id = n.case_id
        WHERE k.shared_at IS NULL AND ${OWN_DELETED_NOTE_TEXT}`
    )
    .pluck()
    .all() as string[]
  let emptied = 0
  for (const caseId of caseIds) {
    try {
      emptied += emptyDeletedPinText(caseId)
    } catch (err) {
      logger.error('db', 'db.deleted_pin_text_failed', { caseId: ident(caseId) }, err)
    }
  }
  return emptied
}

function ownPin(pinId: string): PinRow | undefined {
  return getDb()
    .prepare('SELECT * FROM annotation_pins WHERE id = ? AND author_installation_id IS NULL')
    .get(pinId) as PinRow | undefined
}

// The startup step of the storage design ("Pins that exist today", #2540): each of this
// installation's live pins with no row under its id gets a Note that holds its text. Its `body` is
// not changed. The Note is signed only when the pin's own row verifies under this installation's
// key; a pin from an imported archive, or from before rows were signed, can be someone else's
// work, and its Note is left unsigned for the first share to rule on (signOwnUnsignedRows). One
// Case at a time; a failure in one Case is logged and the rest go on. After the signing key loads
// and before the sync service starts. Returns the number of Notes written.
export function writeOwnPinNotes(): number {
  const byCase = new Map<string, ReturnType<typeof ownPinsWithoutNote>>()
  for (const pin of ownPinsWithoutNote()) {
    byCase.set(pin.caseId, [...(byCase.get(pin.caseId) ?? []), pin])
  }
  let written = 0
  for (const [caseId, pins] of byCase) {
    try {
      withTransaction(() => {
        for (const pin of pins) {
          const row = ownPin(pin.id)!
          const signed = rowVerifiesAsOwn('annotation_pins', { id: pin.id })
          insertPinNoteRow({
            id: pin.id,
            caseId,
            captureId: pin.captureId,
            body: pin.body,
            bodyDoc: null,
            createdAt: row.created_at,
            updatedAt: row.updated_at
          })
          if (signed) signLocalRow('notes', { id: pin.id })
        }
      })
      written += pins.length
    } catch (err) {
      logger.error('db', 'db.pin_notes_failed', { caseId: ident(caseId) }, err)
    }
  }
  // How many pins differ from their Note: the count an older release leaves by editing `body`
  // alone, which the step reports and does not settle, since copying `body` over a Note would drop
  // its Mentions.
  const differing = ownPinsDifferingFromNote()
  if (written > 0)
    logger.info('db', 'db.pin_notes_written', { count: written, reason: ident('written') })
  if (differing > 0) {
    logger.info('db', 'db.pin_notes_written', { count: differing, reason: ident('differing') })
  }
  return written
}

// An earlier archive still restores (storage design, "Case Archive"): after its notes land, in the
// same transaction, each live pin it brought with no author and no Note gets an unsigned Note with
// its text, as the startup step writes for an imported pin. Another member's pin keeps its own
// text until that member writes its Note.
export function writeImportedPinNotes(caseId: string): void {
  const pins = getDb()
    .prepare(
      `SELECT p.* FROM annotation_pins p JOIN captures c ON c.id = p.capture_id
        WHERE c.case_id = ? AND p.author_installation_id IS NULL AND p.deleted_at IS NULL
          AND NOT EXISTS (SELECT 1 FROM notes n WHERE n.id = p.id)
        ORDER BY p.rowid`
    )
    .all(caseId) as PinRow[]
  for (const pin of pins) {
    insertPinNoteRow({
      id: pin.id,
      caseId,
      captureId: pin.capture_id,
      body: pin.body,
      bodyDoc: null,
      createdAt: pin.created_at,
      updatedAt: pin.updated_at
    })
  }
}

// --- Archive bulk ops (this service owns the annotations/annotation_pins SQL) ---

export function collectAnnotationsForCase(caseId: string): Record<string, unknown>[] {
  return getDb()
    .prepare(
      `SELECT a.* FROM annotations a
       JOIN captures c ON c.id = a.capture_id
       WHERE c.case_id = ?`
    )
    .all(caseId) as Record<string, unknown>[]
}

// A Case nobody shared writes this installation's deleted pins with no note: the record keeps
// the number retired, and its text is the Operator's only until the sitting ends.
export function collectAnnotationPinsForCase(caseId: string): Record<string, unknown>[] {
  const rows = getDb()
    .prepare(
      `SELECT p.* FROM annotation_pins p
       JOIN captures c ON c.id = p.capture_id
       WHERE c.case_id = ?`
    )
    .all(caseId) as Record<string, unknown>[]
  if (isSharedCaseId(caseId)) return rows
  return rows.map((p) =>
    p.author_installation_id === null && p.deleted_at !== null ? { ...p, body: '' } : p
  )
}

export function importAnnotationRows(rows: Record<string, unknown>[], ctx: ImportCtx): void {
  const insert = getDb().prepare(
    `INSERT INTO annotations (capture_id, schema_version, shapes_json, image_width, image_height, updated_at, updated_by,
       author_installation_id, version, deleted_at, row_signature)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
  )
  for (const a of rows) {
    const captureId = ctx.mapId(a.capture_id as string)
    // The archive's Capture must have been imported: no key checks it since v41 (#1877).
    assertLiveReference('annotations', { capture_id: captureId }, 'An archived annotation layer')
    insert.run(
      captureId,
      a.schema_version ?? null,
      a.shapes_json ?? null,
      a.image_width ?? null,
      a.image_height ?? null,
      a.updated_at ?? null,
      a.updated_by ?? null,
      ...syncColumnValues(a)
    )
  }
}

export function importAnnotationPinRows(rows: Record<string, unknown>[], ctx: ImportCtx): void {
  const insert = getDb().prepare(
    `INSERT INTO annotation_pins (id, capture_id, number, body, created_at, updated_at,
       author_installation_id, version, deleted_at, row_signature)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
  )
  for (const p of rows) {
    const captureId = ctx.mapId(p.capture_id as string)
    assertLiveReference('annotation_pins', { capture_id: captureId }, 'An archived pin')
    insert.run(
      ctx.mapId(p.id as string),
      captureId,
      p.number ?? null,
      p.body ?? null,
      p.created_at ?? null,
      p.updated_at ?? null,
      ...syncColumnValues(p)
    )
  }
}
