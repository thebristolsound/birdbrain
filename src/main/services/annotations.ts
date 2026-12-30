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
  readPinNote,
  type PinTable
} from '@main/services/db/pinNoteRepo'
import {
  assertLiveReference,
  importedRowCheck,
  isCaptureExhibit,
  isSharedCaseId,
  isSyncedTable,
  isTableSyncedTable,
  readRow,
  type RowKey,
  type RowTable
} from '@main/services/db/workingRowRepo'
import { getInstallationIdIfSet } from '@main/services/installationId'
import { logger } from '@main/services/logger'
import { ident } from '@main/services/logSafe'
import { assertDrawable } from '@main/services/renderAnnotationsSvg'
import { memberLeftAt } from '@main/services/sharing/memberLeft'
import {
  allocateLocalVersion,
  deleteLocalRow,
  rewriteLocalRow,
  rowVerifiesAsOwn,
  signLocalRow,
  toWireRows,
  verifyWireRow
} from '@main/services/sharing/workingRows'
import type {
  AnnotationsBundle,
  AnnotationPin,
  AnnotationShape,
  CaptureAnnotations,
  CaseMember,
  MemberAnnotations
} from '@shared/types'
import type { SaveAnnotationsParams, UpsertAnnotationPinParams } from '@shared/ipc'
import { RECEIVED_AUTHOR } from '@shared/annotationCopies'
import { hueFor, type RosterHue } from '@shared/memberHues'
import { noteDocToText, parseNoteDoc } from '@shared/noteDoc'

const SCHEMA_VERSION = 1

// What an annotation layer is drawn on, and where its rows are kept: a Capture's screenshot in
// `annotations` and `annotation_pins`, an image Exhibit in `exhibit_annotations` and
// `exhibit_annotation_pins` (#2552, docs/specs/2026-12-17-annotation-storage-design.md). The two
// pairs have the same columns, keyed by `capture_id` and `exhibit_id`.
interface Surface {
  layers: 'annotations' | 'exhibit_annotations'
  pins: PinTable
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
  author_installation_id: string | null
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

// The stored shapes as parseShapes reads them, or null when this version cannot.
function storedShapes(row: AnnotationRow): AnnotationShape[] | null {
  try {
    return parseShapes(row.shapes_json)
  } catch {
    return null
  }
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

// A pin as the screens and the report read it: its text by the storage design's read rule, from
// its Note when one of its author's in its Case holds the id (#2540).
function rowToPin(id: string, row: PinRow): AnnotationPin {
  const note = readPinNote({ id: row.id, onId: id, author: row.author_installation_id }, row.body)
  return {
    id: row.id,
    captureId: id,
    number: row.number,
    body: note.body,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    ...(note.bodyDoc !== null ? { bodyDoc: note.bodyDoc } : {}),
    noteState: note.state,
    readOnly: row.author_installation_id !== null
  }
}

// Writes the text of this installation's pin `pinId` on the Capture or image Exhibit `onId`: its
// Note and its own copy in one transaction, both signed at one version, so a member receives the
// two of a pin on a Capture together (storage design, "Writing a pin's text"). When a row of
// another author or Case holds the id, no Note can be written, and the pin's copy alone takes the
// text, as plain text.
function writePinText(
  surface: Surface,
  pinId: string,
  onId: string,
  text: Pick<UpsertAnnotationPinParams, 'body' | 'bodyDoc'>,
  now: string
): void {
  const version = allocateLocalVersion()
  const slot = ownPinNoteSlot(pinId, onId)
  const caseId = pinCaseId(onId)
  const body =
    slot.slot === 'taken' || caseId === undefined
      ? text.bodyDoc !== undefined
        ? noteDocToText(parseNoteDoc(text.bodyDoc))
        : text.body
      : writePinNote({ id: pinId, caseId, onId, ...text, at: now, version })
  getDb()
    .prepare(`UPDATE ${surface.pins} SET body = ?, updated_at = ? WHERE id = ?`)
    .run(body, now, pinId)
  signLocalRow(surface.pins, { id: pinId }, { deletedAt: null, version })
}

// A Capture holds one annotation layer per author since migration 39. This
// read returns one of them, for the MCP server: this installation's, or, when it
// has none, the layer with the lowest author installation id, so the choice does
// not depend on row order. The editor reads every author's on a Capture through
// getCaptureAnnotations (#2546), and the report every author's through
// getAnnotationsByAuthor (#2549). The pins returned are the layer's
// author's: a drawing's pins are numbered within it, and listing another
// member's pins beside it would cite numbers the drawing does not carry.
// Tombstoned layers and pins (#1512) are skipped like removed ones, and so is
// every row on a Capture this database no longer holds: another member's rows
// on a deleted Capture are kept as signed (#1877) and hidden with it. An image
// Exhibit's layers are read by the same rules, by the editor too: #2546 and
// #2547 show every member's annotations on a Capture only.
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
  // The numbers alone: a deleted pin's note is never sent for display (#2541).
  const deletedPins = getDb()
    .prepare(
      `SELECT number FROM ${pins}
        WHERE ${column} = @id AND COALESCE(author_installation_id, '') = @author
          AND deleted_at IS NOT NULL AND ${held}
        ORDER BY number ASC`
    )
    .pluck()
    .all({ id, author }) as number[]
  return {
    annotations: annRow ? rowToAnnotations(surface, id, annRow) : null,
    pins: pinRows.map((row) => rowToPin(id, row)),
    deletedPins
  }
}

interface AuthorRows {
  layer: AnnotationRow | undefined
  pins: PinRow[]
  deleted: Array<{ id: string; number: number }>
}

const heldOn = ({ holder }: Surface): string => `EXISTS (SELECT 1 FROM ${holder} WHERE id = @id)`

// One author's live layer, live pins and deleted pin numbers on a Capture or image Exhibit this
// database holds. '' is this installation.
function authorRows(surface: Surface, id: string, author: string): AuthorRows {
  const db = getDb()
  const { layers, pins: pinTable, column } = surface
  const params = { id, author }
  const layer = db
    .prepare(
      `SELECT * FROM ${layers}
        WHERE ${column} = @id AND COALESCE(author_installation_id, '') = @author
          AND deleted_at IS NULL AND ${heldOn(surface)}`
    )
    .get(params) as AnnotationRow | undefined
  const pins = db
    .prepare(
      `SELECT * FROM ${pinTable}
        WHERE ${column} = @id AND COALESCE(author_installation_id, '') = @author
          AND deleted_at IS NULL AND ${heldOn(surface)}
        ORDER BY number ASC`
    )
    .all(params) as PinRow[]
  const deleted = db
    .prepare(
      `SELECT id, number FROM ${pinTable}
        WHERE ${column} = @id AND COALESCE(author_installation_id, '') = @author
          AND deleted_at IS NOT NULL AND ${heldOn(surface)}
        ORDER BY number ASC`
    )
    .all(params) as Array<{ id: string; number: number }>
  return { layer, pins, deleted }
}

// This installation's rows, which have no author. An archive a colleague exported brings this
// Operator's own work back under this installation's id instead, and it is still theirs: its layer
// opens to edit, as it did before every author was read (#2546), and the first save stores it with
// no author. From then on that layer is the one read, with the notes of the pins it kept.
function ownRows(surface: Surface, id: string, self: string) {
  const own = authorRows(surface, id, '')
  if (self === '') return { ...own, restored: false, apart: null }
  const restored = authorRows(surface, id, self)
  const layer = own.layer ?? restored.layer
  // Both are held when the colleague who exported the Case annotated the Capture too: theirs have
  // no author here, and read as this installation's. The Operator's own are then apart, whole.
  const apart = own.layer && restored.layer
  // A layer this version cannot read names no pin. Whoever draws or opens it finds that out.
  const kept = own.layer
    ? new Set(storedShapes(own.layer)?.map((s) => (s?.kind === 'pin' ? s.pinId : null)))
    : null
  const byNumber = (a: { number: number }, b: { number: number }) => a.number - b.number
  const isKept = (pin: PinRow) => kept?.has(pin.id) ?? true
  return {
    layer,
    pins: [...own.pins, ...restored.pins.filter(isKept)].sort(byNumber),
    deleted: kept ? own.deleted : [...own.deleted, ...restored.deleted].sort(byNumber),
    restored: restored.layer !== undefined || restored.pins.length > 0,
    apart: apart ? { ...restored, pins: restored.pins.filter((pin) => !isKept(pin)) } : null
  }
}

// Whether the row `author` holds under `key` verifies under the key the roster holds for them, as
// a received row is checked before it is applied. A row with no signature, or an author with no
// key here, does not.
function verifiesAsMember(
  table: Surface['layers'] | PinTable | 'notes',
  key: RowKey,
  author: string,
  publicKeyPem: string | undefined
): boolean {
  if (publicKeyPem === undefined) return false
  const row = readRow(table, key, author)
  if (!row) return false
  const [wire] = toWireRows([row], author)
  // The tables of image Exhibits sync by name (#2552), so the check has to be told to accept them.
  const accepts = (name: string): name is RowTable =>
    isSyncedTable(name) || isTableSyncedTable(name)
  return wire !== undefined && verifyWireRow(wire, publicKeyPem, accepts)
}

// Another author's shapes as stored, or null when this version cannot read them. One member's
// layer that cannot be read must not keep this Operator from their own annotations, as it does
// not while only their own is read.
function memberLayer(captureId: string, row: AnnotationRow): CaptureAnnotations | null {
  try {
    const layer = rowToAnnotations(CAPTURE, captureId, row)
    const isShape = (shape: unknown) => typeof shape === 'object' && shape !== null
    return { ...layer, shapes: layer.shapes.filter(isShape) }
  } catch (err) {
    logger.warn('db', 'db.member_annotations_unreadable', { captureId: ident(captureId) }, err)
    return null
  }
}

// Every other author with a live layer or a pin on the Capture or image Exhibit, by installation
// id, with their rows and whether each of them verifies under the key the roster holds for their
// author.
function otherAuthors(surface: Surface, id: string, self: string) {
  const { layers, pins: pinTable, column, holder } = surface
  const authors = getDb()
    .prepare(
      `SELECT author_installation_id FROM ${layers}
        WHERE ${column} = @id AND author_installation_id IS NOT NULL
          AND deleted_at IS NULL AND ${heldOn(surface)}
       UNION
       SELECT author_installation_id FROM ${pinTable}
        WHERE ${column} = @id AND author_installation_id IS NOT NULL AND ${heldOn(surface)}
       ORDER BY 1`
    )
    .pluck()
    .all({ id }) as string[]
  const held = getDb().prepare(`SELECT case_id FROM ${holder} WHERE id = ?`).get(id) as
    { case_id: string } | undefined
  const members = held ? listCaseMembers(held.case_id) : []
  const others = authors
    .filter((author) => author !== self)
    .map((author) => {
      const member = members.find((m) => m.installationId === author)
      const { layer, pins, deleted } = authorRows(surface, id, author)
      const key = member?.publicKeyPem
      const shown = pins.map((pin) => rowToPin(id, pin))
      // A pin's text is its Note's, live or deleted, when it has one (#2540).
      const noted = shown.filter((pin) => pin.noteState === 'note' || pin.noteState === 'deleted')
      const verified =
        (!layer || verifiesAsMember(layers, { [column]: id }, author, key)) &&
        [...pins, ...deleted].every((pin) =>
          verifiesAsMember(pinTable, { id: pin.id }, author, key)
        ) &&
        noted.every((pin) => verifiesAsMember('notes', { id: pin.id }, author, key))
      const hue = hueFor(members, self, author)
      return { author, member, hue, layer, pins: shown, deleted, verified }
    })
  return { members, others }
}

// The hue others see this member in, so a pin of theirs is told from one with no author.
const apartHue = (members: CaseMember[], self: string): RosterHue => hueFor(members, '', self)

// This installation's own rows from an archive, beside rows with no author (see ownRows), as one
// more author. Their signatures cover the Case they were made in, so here none verifies.
function apartAuthor(
  captureId: string,
  { pins, ...rows }: AuthorRows,
  members: CaseMember[],
  self: string
) {
  return {
    author: self,
    member: undefined,
    hue: apartHue(members, self),
    ...rows,
    pins: pins.map((pin) => rowToPin(captureId, pin)),
    verified: false
  }
}

// The editor's read (#2546): this installation's layer and pins alone, which it edits and saves,
// and beside them every other author's, which it shows and never writes. `verified` says whether
// each of an author's rows verifies under the roster's key for them; rows that do not are marked
// so wherever they are shown. They are not left out, since an archive restored as a new Case has
// no roster to check its members' rows against.
export function getCaptureAnnotations(captureId: string, storageRoot: string): AnnotationsBundle {
  const self = getInstallationIdIfSet() ?? ''
  const own = ownRows(CAPTURE, captureId, self)
  const { members, others } = otherAuthors(CAPTURE, captureId, self)
  if (own.apart) others.unshift(apartAuthor(captureId, own.apart, members, self))
  return {
    annotations: own.layer ? rowToAnnotations(CAPTURE, captureId, own.layer) : null,
    pins: own.pins.map((pin) => rowToPin(captureId, pin)),
    deletedPins: own.deleted.map((pin) => pin.number),
    deletedPinIds: own.deleted.map((pin) => pin.id),
    others: others.map(
      ({ author, member, hue, layer, pins, deleted, verified }): MemberAnnotations => ({
        authorInstallationId: author,
        authorName: author === self ? RECEIVED_AUTHOR : (member?.operatorName ?? null),
        authorHue: hue,
        ...(author === self ? { restored: true } : {}),
        leftAt: member ? memberLeftAt(member, members, storageRoot) : null,
        verified,
        hasLayer: layer !== undefined,
        layer: layer ? memberLayer(captureId, layer) : null,
        pins,
        deletedPins: deleted.map((pin) => pin.number),
        deletedPinIds: deleted.map((pin) => pin.id)
      })
    )
  }
}

/** The Captures of a Case that any author holds a layer or a pin on, live. */
export function listAnnotatedCaptureIds(caseId: string): string[] {
  return getDb()
    .prepare(
      `SELECT id FROM captures
        WHERE case_id = @caseId
          AND (EXISTS (SELECT 1 FROM annotations
                        WHERE capture_id = captures.id AND deleted_at IS NULL)
            OR EXISTS (SELECT 1 FROM annotation_pins
                        WHERE capture_id = captures.id AND deleted_at IS NULL))`
    )
    .pluck()
    .all({ caseId }) as string[]
}

/** The image Exhibits of a Case that any author holds a live layer on. */
export function listAnnotatedImageIds(caseId: string): string[] {
  return getDb()
    .prepare(
      `SELECT id FROM exhibits
        WHERE case_id = @caseId
          AND EXISTS (SELECT 1 FROM exhibit_annotations
                       WHERE exhibit_id = exhibits.id AND deleted_at IS NULL)`
    )
    .pluck()
    .all({ caseId }) as string[]
}

// One author's annotations on a Capture as the report reads them (#2549), or on an image Exhibit
// as a Working Copy does (#1195).
export interface AuthorAnnotations {
  // This installation's, which no signature is checked for: its own rows carry none, and those an
  // archive brought back under its id print as they arrived.
  own: boolean
  // The name the Case roster holds for the author, or null when it holds none.
  name: string | null
  hue: RosterHue
  // As in MemberAnnotations; always true of this installation's.
  verified: boolean
  // The shapes exactly as stored, so a malformed one is still there to be refused: it could be a
  // Redaction. Null when this version cannot read the layer, and empty when there is none.
  shapes: readonly unknown[] | null
  // The size of the image the layer says it was drawn on, or null when there is no layer.
  drawnOn: { width: number; height: number } | null
  // Their live pins, in number order.
  pins: Array<AnnotationPin & { received: boolean }>
  deletedPinIds: string[]
  // Nothing shows that this Operator made the layer: it can have come with the Case, from another
  // installation. A pin has the same mark.
  received: boolean
}

// The report's read (#2549): every author's annotations on a Capture, this installation's first and
// then the others' by installation id, as its legend lists them.
//
// `arrived` says that nothing signed shows the Capture was made here: it can have come in an archive
// (arrivedCaptures). A row with no author was the exporter's own there and reads as this
// installation's here, and nothing stored tells its shapes or its pins from the ones added since, so
// none of them shows who made it. A row under this installation's own id came back in an archive,
// and its signature covers the Case it was made in, so it does not either.
export function getAnnotationsByAuthor(captureId: string, arrived = false): AuthorAnnotations[] {
  return annotationsByAuthor(CAPTURE, captureId, arrived)
}

// Every author's annotations on an image Exhibit, for the Redactions a Working Copy draws (#1195).
// It names no author but in the reason a Redaction cannot be drawn, so it does not ask who made
// this installation's.
export function getImageAnnotationsByAuthor(exhibitId: string): AuthorAnnotations[] {
  return annotationsByAuthor(EXHIBIT, exhibitId, false)
}

function annotationsByAuthor(surface: Surface, id: string, arrived: boolean): AuthorAnnotations[] {
  const self = getInstallationIdIfSet() ?? ''
  const own = ownRows(surface, id, self)
  const { members, others } = otherAuthors(surface, id, self)
  const isReceived = (row: PinRow | AnnotationRow) => arrived || row.author_installation_id !== null
  const read = ({ layer, deleted }: Pick<AuthorRows, 'layer' | 'deleted'>) => ({
    shapes: layer ? storedShapes(layer) : [],
    drawnOn: layer ? { width: layer.image_width, height: layer.image_height } : null,
    deletedPinIds: deleted.map(({ id }) => id)
  })
  const mine = (rows: AuthorRows, hue: RosterHue): AuthorAnnotations => ({
    own: true,
    name: members.find((member) => member.installationId === self)?.operatorName ?? null,
    hue,
    verified: true,
    received: arrived || (rows.layer !== undefined && isReceived(rows.layer)),
    ...read(rows),
    pins: rows.pins.map((pin) => ({ ...rowToPin(id, pin), received: isReceived(pin) }))
  })
  // Beside a layer of its own, a restored pin stays with the layer it came in, also where the
  // first draws a copy of it.
  const isRestored = (pin: PinRow) => own.apart !== null && pin.author_installation_id !== null
  const apart = own.apart && {
    ...own.apart,
    pins: [...own.pins.filter(isRestored), ...own.apart.pins].sort((a, b) => a.number - b.number)
  }
  return [
    mine({ ...own, pins: own.pins.filter((pin) => !isRestored(pin)) }, 'accent'),
    ...(apart ? [mine(apart, apartHue(members, self))] : []),
    ...others.map(({ member, hue, verified, pins, ...rows }) => ({
      own: false,
      name: member?.operatorName ?? null,
      hue,
      verified,
      received: false,
      ...read(rows),
      pins: pins.map((pin) => ({ ...pin, received: false }))
    }))
  ]
}

// The first save of a layer an archive brought back under this installation's own id, which the
// editor opened as the Operator's, stores it with no author. The row it came in is then marked
// deleted, or it would read as a second layer beside the one that replaces it. One this version
// cannot draw in full is kept, as writeLayer keeps any other.
function replaceRestoredLayer(captureId: string, now: string): void {
  const self = getInstallationIdIfSet() ?? ''
  if (self === '') return
  const { layer } = authorRows(CAPTURE, captureId, self)
  if (!layer) return
  assertDrawable(parseShapes(layer.shapes_json))
  getDb()
    .prepare(
      'UPDATE annotations SET deleted_at = ? WHERE capture_id = ? AND author_installation_id = ?'
    )
    .run(now, captureId, self)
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
    else if (surface === CAPTURE) replaceRestoredLayer(id, now)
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
        .prepare(`SELECT author_installation_id, ${column} AS owner_id FROM ${pins} WHERE id = ?`)
        .get(params.id) as { author_installation_id: string | null; owner_id: string } | undefined
      // Another member's pin is theirs to edit; this installation's own pin
      // is updated, and restored when it had been deleted.
      if (held && held.author_installation_id !== null) {
        throw new Error(`Pin ${params.id} belongs to another member`)
      }
      if (held && held.owner_id !== params.captureId) {
        throw new Error(`Pin ${params.id} is not on ${params.captureId}`)
      }
      if (held) {
        writePinText(surface, params.id, params.captureId, params, now)
        return rowToPin(params.captureId, ownPin(surface, params.id)!)
      }
    }

    // A layer from an archive can draw a pin the archive did not carry, under any id.
    const other = surface === CAPTURE ? EXHIBIT.pins : CAPTURE.pins
    if (params.id && db.prepare(`SELECT 1 FROM ${other} WHERE id = ?`).get(params.id)) {
      throw new Error(`Pin ${params.id} is held in ${other}, so it cannot be written to ${pins}`)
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
      `INSERT INTO ${pins} (id, ${column}, number, body, created_at, updated_at) VALUES (?, ?, ?, '', ?, ?)`
    ).run(id, params.captureId, number, now, now)
    writePinText(surface, id, params.captureId, params, now)

    return rowToPin(params.captureId, ownPin(surface, id)!)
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

// The editor's save. An empty layer is not stored: getAnnotations would return it in place of
// another member's, so a first annotation drawn and then undone, or every one deleted, would
// hide that member's from the MCP server. Null answers that this installation has no layer. The layer is emptied before it is deleted, since the record a Shared
// Case keeps is offered to members with its content. The empty layer does stay over work an
// archive brought back under this installation's id (see ownRows), whose pins would show again
// without it.
export function saveEditedLayer(params: SaveAnnotationsParams): CaptureAnnotations | null {
  if (params.shapes.length > 0) return saveAnnotations(params)
  return withTransaction(() => {
    const { captureId } = params
    // With nothing stored there is nothing to write, and so nothing else that refuses a Capture
    // deleted meanwhile.
    assertLiveReference('annotations', { capture_id: captureId }, 'An annotation layer')
    if (ownRows(CAPTURE, captureId, getInstallationIdIfSet() ?? '').restored)
      return saveAnnotations(params)
    if (authorRows(CAPTURE, captureId, '').layer) {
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
  return writePin(CAPTURE, params)
}

// A deleted pin's record stays in every Case, marked deleted, as a Shared Case already kept it
// (#2538): its number is retired, and restorePin brings the same pin back with its number and
// note. In a Case nobody shared the note is kept only for that, within the sitting: the startup
// step and the first share empty it, and a Case Archive carries the record without it
// (emptyDeletedPinText). In a Case nobody shared, deleting the Capture or the Case removes the
// record for good. In a Shared Case the Capture's rows stay as tombstones, unless no other member
// reads that Capture, when this installation's own rows are removed.
// An image Exhibit's pins keep the same record, by the same rules (#2552): the storage design's
// deleting and restoring rules name pins, not the table that holds them.
//
// The pin's Note is deleted with it, at the same version, unless it was already deleted (storage
// design, "Deleting and restoring"). Its record stays in every Case too, for Undo.
export function deletePin(pinId: string): void {
  deleteOwnPin(CAPTURE, pinId)
}

// Undo and redo of a pin's removal. A pin this installation does not hold, or another member's,
// is refused: there is nothing of its own to bring back. Its Note comes back with it only when the
// same act deleted it, which the shared version shows: a Note the Operator deleted on purpose
// before deleting the pin stays deleted.
export function restorePin(pinId: string): AnnotationPin {
  return restoreOwnPin(CAPTURE, pinId)
}

function deleteOwnPin(surface: Surface, pinId: string): void {
  withTransaction(() => {
    const row = ownPin(surface, pinId)
    if (!row || row.deleted_at !== null) return
    const version = allocateLocalVersion()
    const deletedAt = new Date().toISOString()
    signLocalRow(surface.pins, { id: pinId }, { deletedAt, version })
    const slot = ownPinNoteSlot(pinId, row.owner_id)
    if (slot.slot === 'own' && !slot.deleted) {
      signLocalRow('notes', { id: pinId }, { deletedAt, version })
    }
  })
}

function restoreOwnPin(surface: Surface, pinId: string): AnnotationPin {
  return withTransaction(() => {
    const row = ownPin(surface, pinId)
    if (!row) throw new Error(`Pin ${pinId} is not held, so it cannot be restored`)
    if (row.deleted_at !== null) {
      const version = allocateLocalVersion()
      const note = readRow('notes', { id: pinId }, null)
      const slot = ownPinNoteSlot(pinId, row.owner_id)
      if (slot.slot === 'own' && slot.deleted && note?.version === row.version) {
        signLocalRow('notes', { id: pinId }, { deletedAt: null, version })
      }
      signLocalRow(surface.pins, { id: pinId }, { deletedAt: null, version })
    }
    return rowToPin(row.owner_id, ownPin(surface, pinId)!)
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

// This installation's deleted pins with a note on the Case's Captures or image Exhibits.
function ownDeletedPinTextIn(surface: Surface, caseId: string): string[] {
  const { pins, column, holder } = surface
  return getDb()
    .prepare(
      `SELECT p.id FROM ${pins} p JOIN ${holder} h ON h.id = p.${column}
        WHERE h.case_id = ? AND ${OWN_DELETED_PIN_TEXT}`
    )
    .pluck()
    .all(caseId) as string[]
}

// Empties the note of this installation's deleted pins on the Case's Captures and image Exhibits,
// and the text of its deleted Notes in the Case, signing each row again when it verified before.
// The first share calls it in the transaction that marks the Case shared, before any row is
// offered. Returns the number of pins emptied.
export function emptyDeletedPinText(caseId: string): number {
  return withTransaction(() => {
    let emptied = 0
    for (const surface of [CAPTURE, EXHIBIT]) {
      const empty = getDb().prepare(`UPDATE ${surface.pins} SET body = '' WHERE id = ?`)
      for (const id of ownDeletedPinTextIn(surface, caseId)) {
        rewriteLocalRow(surface.pins, { id }, () => empty.run(id))
        emptied++
      }
    }
    const noteIds = getDb()
      .prepare(`SELECT n.id FROM notes n WHERE n.case_id = ? AND ${OWN_DELETED_NOTE_TEXT}`)
      .pluck()
      .all(caseId) as string[]
    const emptyNote = getDb().prepare(
      `UPDATE notes SET title = '', body = '', body_doc = NULL
        WHERE id = ? AND author_installation_id IS NULL`
    )
    for (const id of noteIds) {
      rewriteLocalRow('notes', { id }, () => emptyNote.run(id))
      rewriteReferencesForNote(id, [])
    }
    return emptied
  })
}

// The startup step: Undo does not outlast the sitting, so nothing needs a deleted pin's note by
// the next launch. One Case at a time, in every Case nobody shared; a failure in one Case is
// logged and the rest go on.
export function emptyUnsharedDeletedPinText(): number {
  const unshared = ({ pins, column, holder }: Surface): string =>
    `SELECT h.case_id FROM ${pins} p
       JOIN ${holder} h ON h.id = p.${column}
       JOIN cases k ON k.id = h.case_id
      WHERE k.shared_at IS NULL AND ${OWN_DELETED_PIN_TEXT}`
  const caseIds = getDb()
    .prepare(
      `${unshared(CAPTURE)} UNION ${unshared(EXHIBIT)}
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

interface OwnPinRow extends PinRow {
  version: number
  deleted_at: string | null
  // The Capture or image Exhibit the pin is on.
  owner_id: string
}

// This installation's own pin, deleted or not, with the id of what it is on.
function ownPin(surface: Surface, pinId: string): OwnPinRow | undefined {
  return getDb()
    .prepare(
      `SELECT *, ${surface.column} AS owner_id FROM ${surface.pins}
        WHERE id = ? AND author_installation_id IS NULL`
    )
    .get(pinId) as OwnPinRow | undefined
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
          const signed = rowVerifiesAsOwn(pin.table, { id: pin.id })
          insertPinNoteRow({ ...pin, bodyDoc: null })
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
  if (written > 0) logger.info('db', 'db.pin_notes_written', { count: written })
  if (differing > 0) logger.info('db', 'db.pin_notes_differ', { count: differing })
  return written
}

// An earlier archive still restores (storage design, "Case Archive"): after its notes land, in the
// same transaction, each live pin it brought with no author and no Note gets an unsigned Note with
// its text, as the startup step writes for an imported pin. Another member's pin keeps its own
// text until that member writes its Note.
export function writeImportedPinNotes(caseId: string): void {
  for (const pin of ownPinsWithoutNote(caseId)) insertPinNoteRow({ ...pin, bodyDoc: null })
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
  // The report does not print an image Exhibit yet, so the app draws no Redaction there (#2526,
  // answered question 6). The editor offers none, and a layer that holds one is refused. One that
  // arrives from a member or an archive is kept, and a Working Copy applies it (#1195).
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
  deleteOwnPin(EXHIBIT, pinId)
}

export function restoreExhibitPin(pinId: string): AnnotationPin {
  return restoreOwnPin(EXHIBIT, pinId)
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

export function getAnnotationsOf(id: string, storageRoot: string): AnnotationsBundle {
  return isImageExhibit(id) ? getExhibitAnnotations(id) : getCaptureAnnotations(id, storageRoot)
}

// A write naming an Exhibit of another kind is refused by name, before the Capture tables'
// foreign key would refuse it.
function writesToExhibit(id: string): boolean {
  if (isImageExhibit(id)) return true
  if (!isCaptureExhibit(id)) assertImageExhibit(id)
  return false
}

// Null answers that an empty layer left none, on a Capture only (saveEditedLayer): the report does
// not print an image Exhibit, so an empty layer there takes nothing out of it.
export function saveAnnotationsOf(params: SaveAnnotationsParams): CaptureAnnotations | null {
  return writesToExhibit(params.captureId)
    ? saveExhibitAnnotations(params)
    : saveEditedLayer(params)
}

export function deleteAnnotationsOf(id: string): void {
  if (isImageExhibit(id)) deleteExhibitAnnotations(id)
  else deleteAnnotations(id)
}

export function upsertPinOf(params: UpsertAnnotationPinParams): AnnotationPin {
  return writesToExhibit(params.captureId) ? upsertExhibitPin(params) : upsertPin(params)
}

// A pin's id is in one of the two pin tables at most: writePin and the receive step refuse an id
// the other table holds, and an archive import renames it (#2577).
function onExhibit(pinId: string): boolean {
  return (
    getDb().prepare('SELECT 1 FROM exhibit_annotation_pins WHERE id = ?').get(pinId) !== undefined
  )
}

// A layer received from a member, or restored from an archive, can draw a pin of another Capture or
// image. A pin write therefore names what the editor has open, `id`, and leaves a pin that is not
// on it as it is (writePin refuses such a pin too).
function isOwnPinOn(id: string, pinId: string): boolean {
  return ownPin(onExhibit(pinId) ? EXHIBIT : CAPTURE, pinId)?.owner_id === id
}

export function deletePinOf(pinId: string, id: string): void {
  if (!isOwnPinOn(id, pinId)) return
  if (onExhibit(pinId)) deleteExhibitPin(pinId)
  else deletePin(pinId)
}

export function restorePinOf(pinId: string, id: string): AnnotationPin {
  if (!isOwnPinOn(id, pinId)) {
    throw new Error(`Pin ${pinId} is not held on ${id}, so it cannot be restored`)
  }
  return onExhibit(pinId) ? restoreExhibitPin(pinId) : restorePin(pinId)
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

// A layer's shapes with each pin under the id the import gave its row: left naming the old id, the
// note's editor and Delete on this copy would act on the pin it was copied from. A pin whose row the
// archive does not carry on this Capture or image gets an id of its own, since another Case here may
// hold the one it names. A layer can draw one, such as a pin whose row a sync refused. Text that
// holds no list of shapes is kept as it is, for the reader to report.
function remapShapePins(
  shapesJson: unknown,
  carried: ReadonlySet<unknown>,
  ctx: ImportCtx
): unknown {
  if (typeof shapesJson !== 'string') return shapesJson
  let shapes: unknown
  try {
    shapes = JSON.parse(shapesJson)
  } catch {
    return shapesJson
  }
  if (!Array.isArray(shapes)) return shapesJson
  let renamed = false
  const next = shapes.map((shape: { kind?: unknown; pinId?: unknown } | null) => {
    if (shape?.kind !== 'pin' || typeof shape.pinId !== 'string') return shape
    const pinId = carried.has(shape.pinId) ? ctx.mapId(shape.pinId) : randomUUID()
    if (pinId === shape.pinId) return shape
    renamed = true
    return { ...shape, pinId }
  })
  return renamed ? JSON.stringify(next) : shapesJson
}

// `pins` are the archive's rows for importAnnotationPinRows, which the layers draw.
export function importAnnotationRows(
  rows: Record<string, unknown>[],
  pins: Record<string, unknown>[],
  ctx: ImportCtx
): void {
  const insert = getDb().prepare(
    `INSERT INTO annotations (capture_id, schema_version, shapes_json, image_width, image_height, updated_at, updated_by,
       author_installation_id, version, deleted_at, row_signature)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
  )
  const inCase = importedRowCheck('captures', ctx, 'An archived annotation layer')
  for (const a of rows) {
    const captureId = ctx.mapId(a.capture_id as string)
    // The archive's Capture must have been imported: no key checks it since v41 (#1877).
    assertLiveReference('annotations', { capture_id: captureId }, 'An archived annotation layer')
    inCase(captureId, 'Capture')
    const carried = new Set(pins.filter((p) => p.capture_id === a.capture_id).map((p) => p.id))
    insert.run(
      captureId,
      a.schema_version ?? null,
      remapShapePins(a.shapes_json, carried, ctx) ?? null,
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
  const inCase = importedRowCheck('captures', ctx, 'An archived pin')
  for (const p of rows) {
    const captureId = ctx.mapId(p.capture_id as string)
    assertLiveReference('annotation_pins', { capture_id: captureId }, 'An archived pin')
    inCase(captureId, 'Capture')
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

// As collectAnnotationPinsForCase: a Case nobody shared writes this installation's deleted pins
// with no note.
export function collectExhibitAnnotationPinsForCase(caseId: string): Record<string, unknown>[] {
  const rows = getDb()
    .prepare(
      `SELECT p.* FROM exhibit_annotation_pins p
       JOIN exhibits e ON e.id = p.exhibit_id
       WHERE e.case_id = ? ORDER BY p.rowid`
    )
    .all(caseId) as Record<string, unknown>[]
  if (isSharedCaseId(caseId)) return rows
  return rows.map((p) =>
    p.author_installation_id === null && p.deleted_at !== null ? { ...p, body: '' } : p
  )
}

// `pins` are the archive's rows for importExhibitAnnotationPinRows, which the layers draw.
export function importExhibitAnnotationRows(
  rows: Record<string, unknown>[],
  pins: Record<string, unknown>[],
  ctx: ImportCtx
): void {
  const insert = getDb().prepare(
    `INSERT INTO exhibit_annotations (exhibit_id, schema_version, shapes_json, image_width, image_height, updated_at, updated_by,
       author_installation_id, version, deleted_at, row_signature)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
  )
  const inCase = importedRowCheck('exhibits', ctx, 'An archived layer')
  for (const a of rows) {
    const exhibitId = ctx.mapId(a.exhibit_id as string)
    // The archive's Exhibit must have been imported, as an image: no key checks it.
    assertLiveReference('exhibit_annotations', { exhibit_id: exhibitId }, 'An archived layer')
    inCase(exhibitId, 'Exhibit')
    assertImageExhibit(exhibitId)
    const carried = new Set(pins.filter((p) => p.exhibit_id === a.exhibit_id).map((p) => p.id))
    insert.run(
      exhibitId,
      a.schema_version ?? null,
      remapShapePins(a.shapes_json, carried, ctx) ?? null,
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
  const inCase = importedRowCheck('exhibits', ctx, 'An archived pin')
  for (const p of rows) {
    const exhibitId = ctx.mapId(p.exhibit_id as string)
    assertLiveReference('exhibit_annotation_pins', { exhibit_id: exhibitId }, 'An archived pin')
    inCase(exhibitId, 'Exhibit')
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
