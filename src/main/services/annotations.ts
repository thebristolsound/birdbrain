import { randomUUID } from 'crypto'
// eslint-disable-next-line no-restricted-imports -- owns the annotations/annotation_pins aggregate's SQL; repo home resolved by 2026-07-11-capture-row-ownership plan
import { getDb, syncColumnValues, withTransaction, type ImportCtx } from '@main/services/db/core'
import { listCaseMembers } from '@main/services/db/caseMemberRepo'
import { assertLiveReference, isCaptureExhibit } from '@main/services/db/workingRowRepo'
import { getInstallationIdIfSet } from '@main/services/installationId'
import { assertDrawable } from '@main/services/renderAnnotationsSvg'
import { deleteLocalRow, signLocalRow } from '@main/services/sharing/workingRows'
import type {
  AnnotationsBundle,
  AnnotationPin,
  AnnotationShape,
  CaptureAnnotations
} from '@shared/types'
import type { SaveAnnotationsParams, UpsertAnnotationPinParams } from '@shared/ipc'
import { hueFor, type RosterHue } from '@shared/memberHues'

const SCHEMA_VERSION = 1

// What an annotation layer is drawn on, and where its rows are kept: a Capture's screenshot in
// `annotations` and `annotation_pins`, an image Exhibit in `exhibit_annotations` and
// `exhibit_annotation_pins` (#2552, docs/specs/2026-12-17-annotation-storage-design.md). The two
// pairs have the same columns, keyed by `capture_id` and `exhibit_id`.
interface Surface {
  layers: 'annotations' | 'exhibit_annotations'
  pins: 'annotation_pins' | 'exhibit_annotation_pins'
  column: 'capture_id' | 'exhibit_id'
  // The table that holds the Capture or Exhibit itself, with its Case.
  holder: 'captures' | 'exhibits'
}

const CAPTURE: Surface = {
  layers: 'annotations',
  pins: 'annotation_pins',
  column: 'capture_id',
  holder: 'captures'
}

const EXHIBIT: Surface = {
  layers: 'exhibit_annotations',
  pins: 'exhibit_annotation_pins',
  column: 'exhibit_id',
  holder: 'exhibits'
}

interface AnnotationRow {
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
function authorHue(surface: Surface, id: string, row: AnnotationRow): RosterHue {
  if (row.author_installation_id === null) return 'accent'
  const held = getDb().prepare(`SELECT case_id FROM ${surface.holder} WHERE id = ?`).get(id) as
    { case_id: string } | undefined
  const members = held ? listCaseMembers(held.case_id) : []
  return hueFor(members, getInstallationIdIfSet() ?? '', row.author_installation_id)
}

// `captureId` is the Capture's or the image Exhibit's id, whichever the layer is drawn on.
function rowToAnnotations(surface: Surface, id: string, row: AnnotationRow): CaptureAnnotations {
  return {
    captureId: id,
    schemaVersion: row.schema_version,
    shapes: parseShapes(row.shapes_json),
    imageWidth: row.image_width,
    imageHeight: row.image_height,
    updatedAt: row.updated_at,
    updatedBy: row.updated_by,
    authorHue: authorHue(surface, id, row)
  }
}

function rowToPin(id: string, row: PinRow): AnnotationPin {
  return {
    id: row.id,
    captureId: id,
    number: row.number,
    body: row.body,
    createdAt: row.created_at,
    updatedAt: row.updated_at
  }
}

// A Capture holds one annotation layer per author since migration 39. This
// installation's layer is the one read, edited and burned into exports; when
// it has none, the layer with the lowest author installation id is read, so
// the choice does not depend on row order. The pins returned are the layer's
// author's: a drawing's pins are numbered within it, and listing another
// member's pins beside it would cite numbers the drawing does not carry.
// Tombstoned layers and pins (#1512) are skipped like removed ones, and so is
// every row on a Capture this database no longer holds: another member's rows
// on a deleted Capture are kept as signed (#1877) and hidden with it. An image
// Exhibit's layers are read by the same rules.
function readBundle(surface: Surface, id: string): AnnotationsBundle {
  const { layers, pins, column, holder } = surface
  const held = `EXISTS (SELECT 1 FROM ${holder} WHERE id = @id)`
  const annRow = getDb()
    .prepare(
      `SELECT * FROM ${layers}
        WHERE ${column} = @id AND deleted_at IS NULL AND ${held}
       ORDER BY COALESCE(author_installation_id, '')
       LIMIT 1`
    )
    .get({ id }) as AnnotationRow | undefined
  const author = annRow?.author_installation_id ?? ''
  const pinRows = getDb()
    .prepare(
      `SELECT * FROM ${pins}
        WHERE ${column} = @id AND COALESCE(author_installation_id, '') = @author
          AND deleted_at IS NULL AND ${held}
        ORDER BY number ASC`
    )
    .all({ id, author }) as PinRow[]
  return {
    annotations: annRow ? rowToAnnotations(surface, id, annRow) : null,
    pins: pinRows.map((row) => rowToPin(id, row))
  }
}

function writeLayer(
  surface: Surface,
  params: SaveAnnotationsParams,
  updatedBy: string | null
): CaptureAnnotations {
  assertDrawable(params.shapes)
  const { layers, column } = surface
  const id = params.captureId
  const now = new Date().toISOString()
  return withTransaction(() => {
    // The upsert replaces the whole layer, so a stored one this version cannot
    // draw in full is kept instead. A layer the Operator deleted holds nothing
    // to keep, and is replaced.
    const stored = getDb()
      .prepare(
        `SELECT shapes_json FROM ${layers}
          WHERE ${column} = ? AND COALESCE(author_installation_id, '') = ''
            AND deleted_at IS NULL`
      )
      .get(id) as Pick<AnnotationRow, 'shapes_json'> | undefined
    if (stored) assertDrawable(parseShapes(stored.shapes_json))
    // Upserts this installation's layer, restoring it when it was deleted.
    getDb()
      .prepare(
        `INSERT INTO ${layers} (${column}, schema_version, shapes_json, image_width, image_height, updated_at, updated_by)
       VALUES (?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(${column}, COALESCE(author_installation_id, '')) DO UPDATE SET
         schema_version = excluded.schema_version,
         shapes_json = excluded.shapes_json,
         image_width = excluded.image_width,
         image_height = excluded.image_height,
         updated_at = excluded.updated_at,
         updated_by = excluded.updated_by`
      )
      .run(
        id,
        SCHEMA_VERSION,
        JSON.stringify(params.shapes),
        params.imageWidth,
        params.imageHeight,
        now,
        updatedBy
      )
    signLocalRow(layers, { [column]: id }, { deletedAt: null })
    return rowToAnnotations(
      surface,
      id,
      getDb()
        .prepare(
          `SELECT * FROM ${layers} WHERE ${column} = ? AND COALESCE(author_installation_id, '') = ''`
        )
        .get(id) as AnnotationRow
    )
  })
}

function writePin(surface: Surface, params: UpsertAnnotationPinParams): AnnotationPin {
  const db = getDb()
  const { pins, column } = surface
  const now = new Date().toISOString()

  return withTransaction(() => {
    if (params.id) {
      const held = db
        .prepare(`SELECT author_installation_id FROM ${pins} WHERE id = ?`)
        .get(params.id) as { author_installation_id: string | null } | undefined
      // Another member's pin is theirs to edit; this installation's own pin
      // is updated, and restored when it had been deleted.
      if (held && held.author_installation_id !== null) {
        throw new Error(`Pin ${params.id} belongs to another member`)
      }
      if (held) {
        db.prepare(`UPDATE ${pins} SET body = ?, updated_at = ? WHERE id = ?`).run(
          params.body,
          now,
          params.id
        )
        signLocalRow(pins, { id: params.id }, { deletedAt: null })
        return rowToPin(
          params.captureId,
          db.prepare(`SELECT * FROM ${pins} WHERE id = ?`).get(params.id) as PinRow
        )
      }
    }

    const id = params.id ?? randomUUID()
    // Numbered within this installation's pins on the Capture, tombstoned
    // ones included so a number is never reused: a member's numbers are
    // its own layer's, and two members numbering one Capture do not collide.
    const row = db
      .prepare(
        `SELECT COALESCE(MAX(number), 0) + 1 AS next FROM ${pins}
          WHERE ${column} = ? AND author_installation_id IS NULL`
      )
      .get(params.captureId) as { next: number }
    const number = row.next

    db.prepare(
      `INSERT INTO ${pins} (id, ${column}, number, body, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)`
    ).run(id, params.captureId, number, params.body, now, now)
    signLocalRow(pins, { id })

    return rowToPin(
      params.captureId,
      db.prepare(`SELECT * FROM ${pins} WHERE id = ?`).get(id) as PinRow
    )
  })
}

export function getAnnotations(captureId: string): AnnotationsBundle {
  return readBundle(CAPTURE, captureId)
}

export function saveAnnotations(
  params: SaveAnnotationsParams,
  updatedBy: string | null = null
): CaptureAnnotations {
  return writeLayer(CAPTURE, params, updatedBy)
}

// Clears this installation's layer only: another member's drawing is theirs
// to clear.
export function deleteAnnotations(captureId: string): void {
  deleteLocalRow('annotations', { capture_id: captureId })
}

export function upsertPin(params: UpsertAnnotationPinParams): AnnotationPin {
  return writePin(CAPTURE, params)
}

export function deletePin(pinId: string): void {
  deleteLocalRow('annotation_pins', { id: pinId })
}

// --- Image Exhibits (#2552) ---

// Only an image Exhibit takes annotations of its own. A Capture is an Exhibit of the kind
// `capture` under its own id, and its screenshot keeps its annotations in `annotations`: a layer
// here as well would give one screenshot annotations in two places.
function assertImageExhibit(exhibitId: string): void {
  const exhibit = getDb().prepare('SELECT kind FROM exhibits WHERE id = ?').get(exhibitId) as
    { kind: string } | undefined
  if (exhibit !== undefined && exhibit.kind !== 'image') {
    throw new Error(`Exhibit ${exhibitId} is not an image, so it takes no annotations of its own`)
  }
  if (isCaptureExhibit(exhibitId)) {
    throw new Error(`${exhibitId} is a Capture, whose annotations are kept on its screenshot`)
  }
}

export function getExhibitAnnotations(exhibitId: string): AnnotationsBundle {
  return readBundle(EXHIBIT, exhibitId)
}

export function saveExhibitAnnotations(
  params: SaveAnnotationsParams,
  updatedBy: string | null = null
): CaptureAnnotations {
  assertImageExhibit(params.captureId)
  // The report does not print an image Exhibit yet, so a Redaction there would hide nothing
  // (#2526, answered question 6). The editor offers none; a layer that holds one is refused.
  if (params.shapes.some((shape) => shape.kind === 'redact')) {
    throw new Error(
      `Exhibit ${params.captureId} is an image, which takes no Redaction until the report prints it`
    )
  }
  return writeLayer(EXHIBIT, params, updatedBy)
}

export function deleteExhibitAnnotations(exhibitId: string): void {
  deleteLocalRow('exhibit_annotations', { exhibit_id: exhibitId })
}

export function upsertExhibitPin(params: UpsertAnnotationPinParams): AnnotationPin {
  assertImageExhibit(params.captureId)
  return writePin(EXHIBIT, params)
}

export function deleteExhibitPin(pinId: string): void {
  deleteLocalRow('exhibit_annotation_pins', { id: pinId })
}

// --- One editor for both (#2552) ---
//
// The editor names what it annotates by id alone, and the id says which it is: a Capture's id
// is never an image Exhibit's (the import remaps one that collides, hasRowWithId). An id this
// database holds as an image Exhibit is one; any other is read as a Capture's, as before.

function isImageExhibit(id: string): boolean {
  return (
    getDb().prepare("SELECT 1 FROM exhibits WHERE id = ? AND kind = 'image'").get(id) !== undefined
  )
}

export function getAnnotationsOf(id: string): AnnotationsBundle {
  return isImageExhibit(id) ? getExhibitAnnotations(id) : getAnnotations(id)
}

// A write naming an Exhibit of another kind is refused by name, before the Capture tables'
// foreign key would refuse it.
function writesToExhibit(id: string): boolean {
  if (isImageExhibit(id)) return true
  if (!isCaptureExhibit(id)) assertImageExhibit(id)
  return false
}

export function saveAnnotationsOf(params: SaveAnnotationsParams): CaptureAnnotations {
  return writesToExhibit(params.captureId)
    ? saveExhibitAnnotations(params)
    : saveAnnotations(params)
}

export function deleteAnnotationsOf(id: string): void {
  if (isImageExhibit(id)) deleteExhibitAnnotations(id)
  else deleteAnnotations(id)
}

export function upsertPinOf(params: UpsertAnnotationPinParams): AnnotationPin {
  return writesToExhibit(params.captureId) ? upsertExhibitPin(params) : upsertPin(params)
}

// A pin id is held in one of the two pin tables, never both: both are keyed by id, and the
// editor mints each one new.
export function deletePinOf(pinId: string): void {
  const onExhibit =
    getDb().prepare('SELECT 1 FROM exhibit_annotation_pins WHERE id = ?').get(pinId) !== undefined
  if (onExhibit) deleteExhibitPin(pinId)
  else deletePin(pinId)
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

export function collectAnnotationPinsForCase(caseId: string): Record<string, unknown>[] {
  return getDb()
    .prepare(
      `SELECT p.* FROM annotation_pins p
       JOIN captures c ON c.id = p.capture_id
       WHERE c.case_id = ?`
    )
    .all(caseId) as Record<string, unknown>[]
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

// An image Exhibit's layers and pins (#2552), every author's, live and tombstoned, as the
// Capture tables above travel.
export function collectExhibitAnnotationsForCase(caseId: string): Record<string, unknown>[] {
  return getDb()
    .prepare(
      `SELECT a.* FROM exhibit_annotations a
       JOIN exhibits e ON e.id = a.exhibit_id
       WHERE e.case_id = ? ORDER BY a.rowid`
    )
    .all(caseId) as Record<string, unknown>[]
}

export function collectExhibitAnnotationPinsForCase(caseId: string): Record<string, unknown>[] {
  return getDb()
    .prepare(
      `SELECT p.* FROM exhibit_annotation_pins p
       JOIN exhibits e ON e.id = p.exhibit_id
       WHERE e.case_id = ? ORDER BY p.rowid`
    )
    .all(caseId) as Record<string, unknown>[]
}

export function importExhibitAnnotationRows(rows: Record<string, unknown>[], ctx: ImportCtx): void {
  const insert = getDb().prepare(
    `INSERT INTO exhibit_annotations (exhibit_id, schema_version, shapes_json, image_width, image_height, updated_at, updated_by,
       author_installation_id, version, deleted_at, row_signature)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
  )
  for (const a of rows) {
    const exhibitId = ctx.mapId(a.exhibit_id as string)
    // The archive's Exhibit must have been imported, as an image: no key checks it.
    assertLiveReference('exhibit_annotations', { exhibit_id: exhibitId }, 'An archived layer')
    assertImageExhibit(exhibitId)
    insert.run(
      exhibitId,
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

export function importExhibitAnnotationPinRows(
  rows: Record<string, unknown>[],
  ctx: ImportCtx
): void {
  const insert = getDb().prepare(
    `INSERT INTO exhibit_annotation_pins (id, exhibit_id, number, body, created_at, updated_at,
       author_installation_id, version, deleted_at, row_signature)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
  )
  for (const p of rows) {
    const exhibitId = ctx.mapId(p.exhibit_id as string)
    assertLiveReference('exhibit_annotation_pins', { exhibit_id: exhibitId }, 'An archived pin')
    assertImageExhibit(exhibitId)
    insert.run(
      ctx.mapId(p.id as string),
      exhibitId,
      p.number ?? null,
      p.body ?? null,
      p.created_at ?? null,
      p.updated_at ?? null,
      ...syncColumnValues(p)
    )
  }
}
