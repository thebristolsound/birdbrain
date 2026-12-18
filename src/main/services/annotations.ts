import { randomUUID } from 'crypto'
// eslint-disable-next-line no-restricted-imports -- owns the annotations/annotation_pins aggregate's SQL; repo home resolved by 2026-07-11-capture-row-ownership plan
import { getDb, syncColumnValues, withTransaction, type ImportCtx } from '@main/services/db/core'
import { listCaseMembers } from '@main/services/db/caseMemberRepo'
import {
  assertLiveReference,
  isSharedCaseId,
  readRow,
  type RowKey
} from '@main/services/db/workingRowRepo'
import { getInstallationIdIfSet } from '@main/services/installationId'
import { logger } from '@main/services/logger'
import { ident } from '@main/services/logSafe'
import { assertDrawable } from '@main/services/renderAnnotationsSvg'
import { memberLeftAt } from '@main/services/sharing/memberLeft'
import {
  deleteLocalRow,
  rewriteLocalRow,
  signLocalRow,
  toWireRows,
  verifyWireRow
} from '@main/services/sharing/workingRows'
import type {
  AnnotationsBundle,
  AnnotationPin,
  AnnotationShape,
  CaptureAnnotations,
  MemberAnnotations
} from '@shared/types'
import type { SaveAnnotationsParams, UpsertAnnotationPinParams } from '@shared/ipc'
import { hueFor, type RosterHue } from '@shared/memberHues'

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

function rowToPin(row: PinRow): AnnotationPin {
  return {
    id: row.id,
    captureId: row.capture_id,
    number: row.number,
    body: row.body,
    createdAt: row.created_at,
    updatedAt: row.updated_at
  }
}

// A Capture holds one annotation layer per author since migration 39. This
// installation's layer is the one burned into exports and read by the MCP
// server; when it has none, the layer with the lowest author installation id
// is read, so the choice does not depend on row order. The editor reads every
// author's through getCaptureAnnotations (#2546); the report prints every
// author's from #2549. The pins returned are the layer's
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

// One author's live layer, live pins and deleted pin numbers on a Capture it holds. '' is this
// installation.
function authorRows(captureId: string, author: string) {
  const db = getDb()
  const params = { captureId, author }
  const layer = db
    .prepare(
      `SELECT * FROM annotations
        WHERE capture_id = @captureId AND COALESCE(author_installation_id, '') = @author
          AND deleted_at IS NULL AND ${CAPTURE_HELD}`
    )
    .get(params) as AnnotationRow | undefined
  const pins = db
    .prepare(
      `SELECT * FROM annotation_pins
        WHERE capture_id = @captureId AND COALESCE(author_installation_id, '') = @author
          AND deleted_at IS NULL AND ${CAPTURE_HELD}
        ORDER BY number ASC`
    )
    .all(params) as PinRow[]
  const deleted = db
    .prepare(
      `SELECT id, number FROM annotation_pins
        WHERE capture_id = @captureId AND COALESCE(author_installation_id, '') = @author
          AND deleted_at IS NOT NULL AND ${CAPTURE_HELD}
        ORDER BY number ASC`
    )
    .all(params) as Array<{ id: string; number: number }>
  return { layer, pins, deleted }
}

// This installation's rows, which have no author. An archive a colleague exported brings this
// Operator's own work back under this installation's id instead, and it is still theirs: its layer
// opens to edit, as it did before every author was read (#2546), and the first save stores it with
// no author. From then on that layer is the one read, with the notes of the pins it kept.
function ownRows(captureId: string, self: string) {
  const own = authorRows(captureId, '')
  if (self === '') return { ...own, restored: false }
  const restored = authorRows(captureId, self)
  const layer = own.layer ?? restored.layer
  const kept = own.layer
    ? new Set(rowToAnnotations(own.layer).shapes.map((s) => (s?.kind === 'pin' ? s.pinId : null)))
    : null
  const byNumber = (a: { number: number }, b: { number: number }) => a.number - b.number
  return {
    layer,
    pins: [...own.pins, ...restored.pins.filter((p) => kept?.has(p.id) ?? true)].sort(byNumber),
    deleted: kept ? own.deleted : [...own.deleted, ...restored.deleted].sort(byNumber),
    restored: restored.layer !== undefined || restored.pins.length > 0
  }
}

// Whether the row `author` holds under `key` verifies under the key the roster holds for them, as
// a received row is checked before it is applied. A row with no signature, or an author with no
// key here, does not.
function verifiesAsMember(
  table: 'annotations' | 'annotation_pins',
  key: RowKey,
  author: string,
  publicKeyPem: string | undefined
): boolean {
  if (publicKeyPem === undefined) return false
  const row = readRow(table, key, author)
  if (!row) return false
  const [wire] = toWireRows([row], author)
  return wire !== undefined && verifyWireRow(wire, publicKeyPem)
}

// Another author's shapes as stored, or null when this version cannot read them. One member's
// layer that cannot be read must not keep this Operator from their own annotations, as it does
// not while only their own is read.
function memberLayer(row: AnnotationRow): CaptureAnnotations | null {
  try {
    const layer = rowToAnnotations(row)
    const isShape = (shape: unknown) => typeof shape === 'object' && shape !== null
    return { ...layer, shapes: layer.shapes.filter(isShape) }
  } catch (err) {
    logger.warn('db', 'db.member_annotations_unreadable', { captureId: ident(row.capture_id) }, err)
    return null
  }
}

// The editor's read (#2546): this installation's layer and pins alone, which it edits and saves,
// and beside them every other author's, which it shows and never writes. `verified` says whether
// each of an author's rows verifies under the roster's key for them; rows that do not are marked
// so wherever they are shown. They are not left out, since an archive restored as a new Case has
// no roster to check its members' rows against. The report keeps reading getAnnotations, which
// prints one layer, until #2549.
export function getCaptureAnnotations(captureId: string, storageRoot: string): AnnotationsBundle {
  const self = getInstallationIdIfSet() ?? ''
  const own = ownRows(captureId, self)
  const authors = getDb()
    .prepare(
      `SELECT author_installation_id FROM annotations
        WHERE capture_id = @captureId AND author_installation_id IS NOT NULL
          AND deleted_at IS NULL AND ${CAPTURE_HELD}
       UNION
       SELECT author_installation_id FROM annotation_pins
        WHERE capture_id = @captureId AND author_installation_id IS NOT NULL AND ${CAPTURE_HELD}
       ORDER BY 1`
    )
    .pluck()
    .all({ captureId }) as string[]
  const capture = getDb().prepare('SELECT case_id FROM captures WHERE id = ?').get(captureId) as
    { case_id: string } | undefined
  const members = capture ? listCaseMembers(capture.case_id) : []
  const others = authors
    .filter((author) => author !== self)
    .map((author): MemberAnnotations => {
      const member = members.find((m) => m.installationId === author)
      const { layer, pins, deleted } = authorRows(captureId, author)
      const key = member?.publicKeyPem
      return {
        authorInstallationId: author,
        authorName: member?.operatorName ?? null,
        authorHue: hueFor(members, self, author),
        leftAt: member ? memberLeftAt(member, members, storageRoot) : null,
        verified:
          (!layer || verifiesAsMember('annotations', { capture_id: captureId }, author, key)) &&
          [...pins, ...deleted].every((pin) =>
            verifiesAsMember('annotation_pins', { id: pin.id }, author, key)
          ),
        hasLayer: layer !== undefined,
        layer: layer ? memberLayer(layer) : null,
        pins: pins.map(rowToPin),
        deletedPins: deleted.map((pin) => pin.number)
      }
    })
  return {
    annotations: own.layer ? rowToAnnotations(own.layer) : null,
    ...(own.layer?.author_installation_id != null && { annotationsAuthor: self }),
    ...(own.restored && { keepsEmptyLayer: true as const }),
    pins: own.pins.map(rowToPin),
    deletedPins: own.deleted.map((pin) => pin.number),
    others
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

// The editor's save. An empty layer is not stored: it would print in the report in place of
// another member's, so a first annotation drawn and then undone would take that member's
// Redactions out of it, and so would deleting every annotation. Null answers that this
// installation has no layer. The layer is emptied before it is deleted, since the record a Shared
// Case keeps is offered to members with its content. The empty layer does stay over work an
// archive brought back under this installation's id (see ownRows), which would show again
// without it.
export function saveEditedLayer(params: SaveAnnotationsParams): CaptureAnnotations | null {
  if (params.shapes.length > 0) return saveAnnotations(params)
  return withTransaction(() => {
    const { captureId } = params
    // With nothing stored there is nothing to write, and so nothing else that refuses a Capture
    // deleted meanwhile.
    assertLiveReference('annotations', { capture_id: captureId }, 'An annotation layer')
    if (ownRows(captureId, getInstallationIdIfSet() ?? '').restored) return saveAnnotations(params)
    if (authorRows(captureId, '').layer) {
      saveAnnotations(params)
      deleteAnnotations(captureId)
    }
    return null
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
        db.prepare('UPDATE annotation_pins SET body = ?, updated_at = ? WHERE id = ?').run(
          params.body,
          now,
          params.id
        )
        signLocalRow('annotation_pins', { id: params.id }, { deletedAt: null })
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
      'INSERT INTO annotation_pins (id, capture_id, number, body, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)'
    ).run(id, params.captureId, number, params.body, now, now)
    signLocalRow('annotation_pins', { id })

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
export function deletePin(pinId: string): void {
  withTransaction(() => {
    const row = ownPin(pinId)
    if (!row || row.deleted_at !== null) return
    signLocalRow('annotation_pins', { id: pinId }, { deletedAt: new Date().toISOString() })
  })
}

// Undo and redo of a pin's removal. A pin this installation does not hold, or another member's,
// is refused: there is nothing of its own to bring back.
export function restorePin(pinId: string): AnnotationPin {
  return withTransaction(() => {
    const row = ownPin(pinId)
    if (!row) throw new Error(`Pin ${pinId} is not held, so it cannot be restored`)
    if (row.deleted_at !== null) signLocalRow('annotation_pins', { id: pinId }, { deletedAt: null })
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

// Empties the note of this installation's deleted pins on the Case's Captures, signing each row
// again when it verified before. The first share calls it in the transaction that marks the Case
// shared, before any row is offered. Returns the number of pins emptied.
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
    return ids.length
  })
}

// The startup step: Undo does not outlast the sitting, so nothing needs a deleted pin's note by
// the next launch. One Case at a time, in every Case nobody shared; a failure in one Case is
// logged and the rest go on.
export function emptyUnsharedDeletedPinText(): number {
  const caseIds = getDb()
    .prepare(
      `SELECT DISTINCT c.case_id FROM annotation_pins p
         JOIN captures c ON c.id = p.capture_id
         JOIN cases k ON k.id = c.case_id
        WHERE k.shared_at IS NULL AND ${OWN_DELETED_PIN_TEXT}`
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

function ownPin(pinId: string): (PinRow & { deleted_at: string | null }) | undefined {
  return getDb()
    .prepare('SELECT * FROM annotation_pins WHERE id = ? AND author_installation_id IS NULL')
    .get(pinId) as (PinRow & { deleted_at: string | null }) | undefined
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
