import Database from 'better-sqlite3'
import { v4 as uuid } from 'uuid'
import type { Note, NoteAuthor, NotePin } from '@shared/types'
import type { CreateNoteParams, UpdateNoteParams } from '@shared/ipc'
import { hueFor } from '@shared/memberHues'
import { textMatcher } from '@shared/textMatch'
import { getDb, syncColumnValues, withTransaction, type ImportCtx } from '@main/services/db/core'
import { listCaseMembers } from '@main/services/db/caseMemberRepo'
import { toFtsMatchQuery } from '@main/services/db/ftsQuery'
import { getInstallationIdIfSet } from '@main/services/installationId'
import {
  extractNoteMentions,
  noteDocToText,
  parseNoteDoc,
  remapMentionTargetIds,
  type MentionTargetType,
  type NoteMention
} from '@shared/noteDoc'
import { assertMentionsInCase, rewriteReferencesForNote } from '@main/services/db/noteReferenceRepo'
import {
  assertLiveReference,
  isLiveLocalRow,
  isSharedCaseId,
  readRow
} from '@main/services/db/workingRowRepo'
import {
  casePins,
  insertPinNoteRow,
  ownPinOfNote,
  type CasePinNote
} from '@main/services/db/pinNoteRepo'
import {
  allocateLocalVersion,
  deleteLocalRow,
  signLocalRow
} from '@main/services/sharing/workingRows'
import {
  parseNoteAnchor,
  remapAnchorIds,
  type NoteAnchor,
  type NoteAnchorKind
} from '@shared/noteAnchor'

// Thrown when an anchor's embedded ids resolve to a row that exists, but in a
// different case (#234). A distinct class from parseNoteAnchor's structural
// errors so a caller at the IPC boundary can translate it into a specific
// IpcFailure rather than a generic rejected promise.
export class AnchorCaseMismatchError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'AnchorCaseMismatchError'
  }
}

/**
 * A note belongs to exactly one case (#234, design doc open question 1,
 * answered): every id an anchor embeds must name a row in the note's own
 * case. `collectCaseData` packages only the note's own case, so a cross-case
 * anchor has always exported dangling; enforcing here makes the data match
 * the assumption export has silently made all along.
 *
 * Only an EXISTING target in the wrong case is rejected. A target that does
 * not exist at all is not this function's concern: a note surviving its
 * anchored capture's deletion is `resolveTextAnchor`'s documented
 * `capture-missing` outcome, a state this feature deliberately preserves, not
 * a violation of the case rule. Rejecting on non-existence would also make
 * ordering load-bearing in the archive importer in exactly the way #234
 * warns against.
 */
export function assertAnchorInCase(anchor: NoteAnchor, caseId: string): void {
  const capture = getDb()
    .prepare('SELECT case_id FROM captures WHERE id = ?')
    .get(anchor.captureId) as { case_id: string } | undefined
  if (capture && capture.case_id !== caseId) {
    throw new AnchorCaseMismatchError(
      `Anchor references capture ${anchor.captureId}, which belongs to a different case`
    )
  }
  if (anchor.kind === 'finding' && anchor.finding === 'selectorMatch') {
    const selector = getDb()
      .prepare('SELECT case_id FROM selectors WHERE id = ?')
      .get(anchor.selectorId) as { case_id: string } | undefined
    if (selector && selector.case_id !== caseId) {
      throw new AnchorCaseMismatchError(
        `Anchor references selector ${anchor.selectorId}, which belongs to a different case`
      )
    }
  }
}

/**
 * Resolve the two anchor columns from a serialized payload.
 *
 * `anchor_kind` is derived from the validated anchor rather than accepted
 * separately, so the column and the payload cannot describe different things.
 * An archive that supplies a contradictory `anchor_kind` is overruled by what
 * its own anchor actually says.
 *
 * Only `undefined` and `null` mean "no anchor". An empty string is a malformed
 * payload, not an absent one, and is rejected rather than quietly unanchoring
 * the note — a falsy guard here would let a renderer clear an anchor by sending
 * a broken one, which is the coercion this module exists to prevent.
 *
 * Always validates case membership. `updateNote`'s untouched-anchor branch
 * does not call this at all — it passes the existing, already-parsed anchor
 * straight through — precisely so an unrelated edit (e.g. a title fix) cannot
 * turn into a rejection of a note whose anchor already violated the rule
 * before #234 existed. See its own comment for why.
 */
function resolveAnchor(
  anchor: string | null | undefined,
  caseId: string,
  opts: { mapId?: (type: 'capture' | 'selector', id: string) => string } = {}
): {
  kind: NoteAnchorKind | null
  json: string | null
} {
  if (anchor === undefined || anchor === null) return { kind: null, json: null }
  const parsed = parseNoteAnchor(anchor)
  const remapped = opts.mapId ? remapAnchorIds(parsed, opts.mapId) : parsed
  // Case membership is checked against the REMAPPED ids: an archive import's
  // mapId already moved captureId/selectorId onto their local-DB identities
  // by this point, so validating the pre-remap ids would check the wrong row.
  assertAnchorInCase(remapped, caseId)
  return { kind: remapped.kind, json: JSON.stringify(remapped) }
}

/**
 * Resolve the two body columns from what the caller supplied.
 *
 * A `bodyDoc` wins and dictates `body`: the searchable text is derived here,
 * from the stored document, so no renderer can put text into the index that
 * the note does not contain. A `body` on its own is a plain-text write and
 * clears `body_doc` — the note becomes what was actually written, rather than
 * keeping a rich document the plain text no longer matches.
 *
 * `mentions` are extracted from the same validated document the body derives
 * from (#389, spike constraint 2), so the references index cannot describe a
 * document that was never stored. A plain-text write yields no mentions —
 * writing that empty list clears the note's references together with
 * `body_doc` (constraint 8).
 */
function resolveBody(params: { body?: string; bodyDoc?: string }): {
  body: string
  bodyDoc: string | null
  mentions: NoteMention[]
} {
  if (params.bodyDoc !== undefined) {
    const doc = parseNoteDoc(params.bodyDoc)
    return {
      body: noteDocToText(doc),
      bodyDoc: JSON.stringify(doc),
      mentions: extractNoteMentions(doc)
    }
  }
  return { body: params.body ?? '', bodyDoc: null, mentions: [] }
}

// The pins of a Case as Notes lists them, each with its author's color.
function notePins(caseId: string, pins: CasePinNote[]): Map<string, NotePin> {
  const members = listCaseMembers(caseId)
  const self = getInstallationIdIfSet() ?? ''
  return new Map(
    pins.map((pin) => [
      pin.id,
      {
        number: pin.number,
        captureId: pin.captureId,
        ...(pin.onImage ? { onImage: true } : {}),
        captureTitle: pin.captureTitle,
        authorName: pin.authorName,
        authorHue: pin.author === null ? 'accent' : hueFor(members, self, pin.author),
        captureDeleted: pin.captureDeleted,
        // Another member's pin, or a pin's own copy standing in for its Note.
        readOnly: pin.author !== null || !pin.hasNote,
        ...(pin.hasNote ? {} : { copy: true as const })
      }
    ])
  )
}

// Notes with the pin each belongs to (#2540): a pin with its id and author on a Capture or image
// Exhibit of the Case, or on a Capture deleted from it.
function withPins(caseId: string, notes: Note[], casePinNotes = casePins(caseId)): Note[] {
  const pins = notePins(
    caseId,
    casePinNotes.filter((pin) => pin.hasNote)
  )
  return notes.map((note) => {
    const pin = pins.get(note.id)
    return pin ? { ...note, pin } : note
  })
}

// The given pins' own copies as Notes lists them, read from the pin rows and stored nowhere.
function pinCopies(caseId: string, copies: CasePinNote[]): Note[] {
  const pins = notePins(caseId, copies)
  return copies.map((pin) => ({
    id: pin.id,
    caseId,
    captureId: pin.onImage ? undefined : pin.captureId,
    title: '',
    body: pin.body,
    sourceUrl: pin.captureUrl ?? undefined,
    createdAt: pin.createdAt,
    updatedAt: pin.updatedAt,
    pin: pins.get(pin.id)
  }))
}

// Every reader skips tombstoned rows: a note deleted in a Shared Case keeps
// its row so the deletion syncs (#1512), and is as gone to the app as one
// removed outright.
export function listNotes(caseId: string): Note[] {
  return withPins(caseId, liveNotes(caseId))
}

function liveNotes(caseId: string): Note[] {
  const rows = getDb()
    .prepare(
      'SELECT * FROM notes WHERE case_id = ? AND deleted_at IS NULL ORDER BY created_at DESC'
    )
    .all(caseId) as Array<Record<string, unknown>>
  return rows.map(rowToNote)
}

// A live pin on a live Capture whose author's Note is not there, so its own copy is its text.
const showsOwnCopy = (pin: CasePinNote) => !pin.hasNote && !pin.pinDeleted && !pin.captureDeleted

// Every note as it is shown, on the Notes screen and in an export: each Note, and for a live pin
// whose author's Note is not there, the pin's own text (storage design, "Another member's pins").
export function listShownNotes(caseId: string): Note[] {
  const pins = casePins(caseId)
  const notes = withPins(caseId, liveNotes(caseId), pins)
  return [...notes, ...pinCopies(caseId, pins.filter(showsOwnCopy))].sort((a, b) =>
    b.createdAt.localeCompare(a.createdAt)
  )
}

// The given notes of a Case, each of another member's with its author (#2771). `updateNote` refuses
// those, so the app shows them read only. A pin's own copy names its author through its pin.
export function withAuthors(caseId: string, notes: Note[]): Note[] {
  const rows = getDb()
    .prepare(
      `SELECT id, author_installation_id AS author FROM notes
        WHERE case_id = ? AND author_installation_id IS NOT NULL AND deleted_at IS NULL`
    )
    .all(caseId) as Array<{ id: string; author: string }>
  if (rows.length === 0) return notes
  const members = listCaseMembers(caseId)
  const self = getInstallationIdIfSet() ?? ''
  const authors = new Map<string, NoteAuthor>(
    rows.map(({ id, author }) => [
      id,
      {
        name: members.find((m) => m.installationId === author)?.operatorName ?? null,
        hue: hueFor(members, self, author)
      }
    ])
  )
  return notes.map((note) => {
    const author = note.pin?.copy ? undefined : authors.get(note.id)
    return author ? { ...note, author } : note
  })
}

// The pins of a Case whose note holds the text, whatever its case (#2548). It searches what each
// pin shows by the storage design's read rule: its live Note, or its own copy when its author's
// Note is not there. A deleted Note or pin is not found, not even a pin an older release deleted
// without its Note. Only a deleted Capture's pins, which went with it, are found by the Notes they
// keep. The newest Capture comes first and a deleted one last; on a Capture this installation's
// pins come first, each author's by number.
export function searchPinNotes(caseId: string, query: string): Note[] {
  if (!query.trim()) return []
  const matches = textMatcher(query)
  const pins = casePins(caseId).filter((pin) => !pin.pinDeleted || pin.captureDeleted)
  const own = (pin: CasePinNote) => (pin.author === null ? 0 : 1)
  const order = new Map(
    [...pins]
      .sort(
        (a, b) =>
          (b.captureCreatedAt ?? '').localeCompare(a.captureCreatedAt ?? '') ||
          a.captureId.localeCompare(b.captureId) ||
          own(a) - own(b) ||
          (a.author ?? '').localeCompare(b.author ?? '') ||
          a.number - b.number
      )
      .map((pin, at) => [pin.id, at])
  )
  return [
    ...withPins(caseId, liveNotes(caseId), pins).filter((note) => note.pin),
    ...pinCopies(caseId, pins.filter(showsOwnCopy))
  ]
    .filter((note) => matches(note.body))
    .sort((a, b) => order.get(a.id)! - order.get(b.id)!)
}

export function getNote(id: string): Note | undefined {
  const row = getDb().prepare('SELECT * FROM notes WHERE id = ? AND deleted_at IS NULL').get(id) as
    Record<string, unknown> | undefined
  return row ? rowToNote(row) : undefined
}

export function createNote(params: CreateNoteParams): Note {
  const id = uuid()
  const now = new Date().toISOString()
  const { body, bodyDoc, mentions } = resolveBody(params)
  const anchor = resolveAnchor(params.anchor, params.caseId)
  // One transaction for the row and its references: the index is derived
  // from body_doc and must never commit without it (#389).
  return withTransaction(() => {
    assertMentionsInCase(mentions, params.caseId)
    // No key checks notes.capture_id since v41 (#1877): a new link must name a
    // Capture this database holds. updateNote never changes it, so a note
    // keeping its link to a deleted Capture can still be edited.
    assertLiveReference('notes', { capture_id: params.captureId ?? null }, 'A new note')
    getDb()
      .prepare(
        `INSERT INTO notes (id, case_id, capture_id, title, body, body_doc, anchor_kind, anchor_json, source_url, screenshot_path, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        id,
        params.caseId,
        params.captureId ?? null,
        params.title ?? '',
        body,
        bodyDoc,
        anchor.kind,
        anchor.json,
        params.sourceUrl ?? null,
        params.screenshotPath ?? null,
        now,
        now
      )
    rewriteReferencesForNote(id, mentions)
    signLocalRow('notes', { id })
    return getNote(id)!
  })
}

export function updateNote(params: UpdateNoteParams): Note | undefined {
  // Only the author edits a row (design decision 9): another member's note
  // is readable here and editable on their installation.
  if (!isLiveLocalRow('notes', { id: params.id })) return undefined
  const existing = getNote(params.id)
  if (!existing) return undefined
  const now = new Date().toISOString()
  // A body-less update (title only) must leave both columns as they are,
  // rather than resolving an absent body to the empty string.
  const touchesBody = params.body !== undefined || params.bodyDoc !== undefined
  const resolved = touchesBody
    ? resolveBody(params)
    : { body: existing.body, bodyDoc: existing.bodyDoc ?? null, mentions: [] }
  // An absent `anchor` leaves the stored one in place; an explicit null clears
  // it. The untouched branch passes the already-parsed anchor straight
  // through rather than re-serializing and re-validating it with
  // resolveAnchor/parseNoteAnchor: a row written before #232's structural
  // validation (or #234's case rule) existed must survive an unrelated title
  // edit, not fail it because the caller happened to touch the same note.
  const anchor =
    params.anchor !== undefined
      ? resolveAnchor(params.anchor, existing.caseId)
      : existing.anchor
        ? { kind: existing.anchor.kind, json: JSON.stringify(existing.anchor) }
        : { kind: null, json: null }
  return withTransaction(() => {
    if (touchesBody) assertMentionsInCase(resolved.mentions, existing.caseId)
    getDb()
      .prepare(
        `UPDATE notes SET title = ?, body = ?, body_doc = ?, anchor_kind = ?, anchor_json = ?, updated_at = ?
       WHERE id = ?`
      )
      .run(
        params.title !== undefined ? params.title : existing.title,
        resolved.body,
        resolved.bodyDoc,
        anchor.kind,
        anchor.json,
        now,
        params.id
      )
    // References follow the body: any body write rewrites them from the
    // document just stored (a plain-text write clears them with body_doc). A
    // body-less update leaves the index alone, mirroring the untouched-anchor
    // branch above — an unrelated title edit must not re-validate mentions a
    // rule change or case move has since made questionable.
    if (touchesBody) rewriteReferencesForNote(params.id, resolved.mentions)
    // A pin's Note edited in Notes changes the pin's copy too, at one version (storage design,
    // "Writing a pin's text": the rule lives here, so either screen keeps the two together).
    const pin = touchesBody ? ownPinOfNote(params.id) : undefined
    if (pin && !pin.deleted) {
      const version = allocateLocalVersion()
      getDb()
        .prepare(`UPDATE ${pin.table} SET body = ?, updated_at = ? WHERE id = ?`)
        .run(resolved.body, now, params.id)
      signLocalRow(pin.table, { id: params.id }, { version })
      signLocalRow('notes', { id: params.id }, { version })
    } else {
      signLocalRow('notes', { id: params.id })
    }
    return getNote(params.id)
  })
}

// A tombstone in a Shared Case, a removed row elsewhere (workingRows.ts). A pin's Note is kept as
// a tombstone in every Case, as its pin is, and its pin stays: its copy is emptied at the same
// version, so the pin reads `No note` (storage design, "Deleting and restoring": a pin is a mark
// on evidence, and removing it from a screen that does not show the image would be hard to see).
export function deleteNote(id: string): boolean {
  const pin = ownPinOfNote(id)
  if (!pin) return deleteLocalRow('notes', { id })
  return withTransaction(() => {
    if (!isLiveLocalRow('notes', { id })) return false
    const version = allocateLocalVersion()
    signLocalRow('notes', { id }, { deletedAt: new Date().toISOString(), version })
    if (!pin.deleted) {
      getDb()
        .prepare(`UPDATE ${pin.table} SET body = '', updated_at = ? WHERE id = ?`)
        .run(new Date().toISOString(), id)
      signLocalRow(pin.table, { id }, { version })
    }
    return true
  })
}

// For a Note removed outright, as Settings > Database does in a Case nobody shared: empties the copy
// its pin keeps, which would otherwise show again, and come back as a Note at the next start. A
// deleted pin's copy too, which Undo would bring back; that pin stays deleted.
export function emptyPinOfRemovedNote(id: string): void {
  const pin = ownPinOfNote(id)
  if (!pin) return
  getDb()
    .prepare(`UPDATE ${pin.table} SET body = '', updated_at = ? WHERE id = ?`)
    .run(new Date().toISOString(), id)
  signLocalRow(pin.table, { id })
}

// Writes this installation's Note for its pin `id` with the text given: inserted, updated, or
// restored when it was deleted, and signed at `version`, the version the caller signs the pin's
// own row at. Returns the plain text, which the pin keeps as its copy: a Mention appears there as
// its label (storage design, "Writing a pin's text"). The caller has ruled out a row of another
// author or Case under the id.
export function writePinNote(params: {
  id: string
  caseId: string
  onId: string
  body: string
  bodyDoc?: string
  at: string
  version: number
}): string {
  const { body, bodyDoc, mentions } = resolveBody(params)
  return withTransaction(() => {
    assertMentionsInCase(mentions, params.caseId)
    if (readRow('notes', { id: params.id }, null) === undefined) {
      insertPinNoteRow({
        id: params.id,
        caseId: params.caseId,
        onId: params.onId,
        body,
        bodyDoc,
        createdAt: params.at,
        updatedAt: params.at
      })
    } else {
      getDb()
        .prepare(
          `UPDATE notes SET body = ?, body_doc = ?, updated_at = ?
            WHERE id = ? AND author_installation_id IS NULL`
        )
        .run(body, bodyDoc, params.at, params.id)
    }
    rewriteReferencesForNote(params.id, mentions)
    signLocalRow('notes', { id: params.id }, { deletedAt: null, version: params.version })
    return body
  })
}

export function getNoteCount(caseId: string): number {
  const row = getDb()
    .prepare('SELECT COUNT(*) as count FROM notes WHERE case_id = ? AND deleted_at IS NULL')
    .get(caseId) as { count: number }
  return row.count
}

// The notes_fts columns, so a column filter such as `title:` survives query preparation.
const NOTES_FTS_COLUMNS = ['title', 'body']

export function searchNotes(caseId: string, query: string): Note[] {
  if (!query.trim()) return []
  const rows = getDb()
    .prepare(
      `SELECT n.* FROM notes n
       JOIN notes_fts ON notes_fts.rowid = n.rowid
       WHERE notes_fts MATCH ? AND n.case_id = ? AND n.deleted_at IS NULL
       ORDER BY rank`
    )
    .all(toFtsMatchQuery(query, NOTES_FTS_COLUMNS), caseId) as Array<Record<string, unknown>>
  return withPins(caseId, rows.map(rowToNote))
}

// The notes `listShownNotes` lists that match the query: the stored Notes by rank, then the pins
// shown by their own copy, which notes_fts does not hold.
export function searchShownNotes(caseId: string, query: string): Note[] {
  if (!query.trim()) return []
  const copies = pinCopies(caseId, casePins(caseId).filter(showsOwnCopy))
  return [...searchNotes(caseId, query), ...matchingCopies(copies, query)]
}

// Matches through an index in memory with the columns and tokenizer of notes_fts, so that a query
// means the same for a pin's copy as for a Note.
function matchingCopies(copies: Note[], query: string): Note[] {
  if (copies.length === 0) return []
  const index = new Database(':memory:')
  try {
    index.exec('CREATE VIRTUAL TABLE copies USING fts5(title, body)')
    const insert = index.prepare('INSERT INTO copies (rowid, title, body) VALUES (?, ?, ?)')
    copies.forEach((note, at) => insert.run(at + 1, note.title, note.body))
    // FTS5 answers a query such as `*id` about the index itself, with a row 0 that is no copy.
    const rows = index
      .prepare('SELECT rowid FROM copies WHERE copies MATCH ? AND rowid > 0 ORDER BY rank')
      .all(toFtsMatchQuery(query, NOTES_FTS_COLUMNS)) as Array<{ rowid: number }>
    return rows.map(({ rowid }) => copies[rowid - 1])
  } finally {
    index.close()
  }
}

function rowToNote(row: Record<string, unknown>): Note {
  return {
    id: row.id as string,
    caseId: row.case_id as string,
    captureId: (row.capture_id as string) || undefined,
    title: row.title as string,
    body: row.body as string,
    bodyDoc: (row.body_doc as string) || undefined,
    // Parsed without re-validating because every write path -- the two here,
    // archive import, and Database Admin -- runs the value through
    // parseNoteAnchor first. That is an invariant maintained by those callers,
    // not one this function can check, so a new write path must uphold it.
    anchor: row.anchor_json ? JSON.parse(row.anchor_json as string) : undefined,
    sourceUrl: (row.source_url as string) || undefined,
    screenshotPath: (row.screenshot_path as string) || undefined,
    createdAt: row.created_at as string,
    updatedAt: row.updated_at as string
  }
}

// --- Archive bulk ops ---

// A note's link to a Capture the archive does not carry, one deleted from a Shared Case (#1877)
// or one of another Case, is written empty. Before schema v41 the key cleared a link to a
// deleted Capture, so no archive carried one, and a release at schema v40 inserts the column
// under that key and would refuse the whole import. The note's row in this database
// keeps its link as signed.
//
// In a Case nobody shared, this installation's deleted Notes are written with no text (#2540): a
// pin's Note is kept as a tombstone there for Undo within the sitting, and deleted text must not
// travel because of that (storage design, "Deleting and restoring").
export function collectNotesForCase(caseId: string): Record<string, unknown>[] {
  const db = getDb()
  const carried = db.prepare('SELECT 1 FROM captures WHERE id = ? AND case_id = ?')
  const rows = db.prepare('SELECT * FROM notes WHERE case_id = ?').all(caseId) as Record<
    string,
    unknown
  >[]
  const shared = isSharedCaseId(caseId)
  return rows
    .map((n) =>
      typeof n.capture_id === 'string' && carried.get(n.capture_id, caseId) === undefined
        ? { ...n, capture_id: null }
        : n
    )
    .map((n) =>
      !shared && n.author_installation_id === null && n.deleted_at !== null
        ? { ...n, title: '', body: '', body_doc: null }
        : n
    )
}

// What a Mention can name, except a tag: an import merges tags by name (`mapTag`).
type ArchivedTargetType = Exclude<MentionTargetType, 'tag'>

// Required, so that a caller cannot leave a missing target under its archived id (#690).
export type NoteImportCtx = ImportCtx & {
  // Whether the archive carries what a Mention or anchor names, by its archived id. A pin's Note
  // has the pin's id (#2540), so a pin counts as a note, and a Capture's Exhibit as the Capture.
  carries: (type: ArchivedTargetType, archivedId: string) => boolean
}

// Returns the id the notes' Mentions and anchors have here for an archived one, so that other rows
// that name the same missing item can name it alike.
export function importNoteRows(
  rows: Record<string, unknown>[],
  ctx: NoteImportCtx
): (type: ArchivedTargetType, archivedId: string) => string {
  const insert = getDb().prepare(
    `INSERT INTO notes (id, case_id, capture_id, title, body, body_doc, anchor_kind, anchor_json, source_url, screenshot_path, created_at, updated_at,
       author_installation_id, version, deleted_at, row_signature)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
  )
  // A link to a Capture the archive does not carry is not covered by the collision remap, so
  // it would cite whatever this installation holds under that id, now or after a later
  // import. The export writes none (collectNotesForCase); one in an archive from elsewhere is
  // cleared, so no note's link names a Capture no copy holds or records (#1877). The anchor
  // and Mentions keep such a target, under a new id (`mapTarget`).
  const inCase = getDb().prepare('SELECT 1 FROM captures WHERE id = ? AND case_id = ?')
  const carried = (archived: string): string | null => {
    const id = ctx.mapId(archived)
    return inCase.get(id, ctx.newCaseId) !== undefined ? id : null
  }
  // A Mention or anchor target the archive does not carry gets a new id, which no row has: under
  // its archived id it would name whatever this installation holds there, now or after a later
  // import (#690). One id per target for the whole import, so notes that name one missing item
  // still name one. The ids stay out of the import's id map, which lists what the archive carries.
  const missing = new Map<string, string>()
  const mapTarget = (type: ArchivedTargetType, archivedId: string): string => {
    // An empty id names nothing: it stays empty, so that validation refuses it.
    if (archivedId === '' || ctx.carries(type, archivedId)) return ctx.mapId(archivedId)
    // A Capture and a file are both Exhibits, and a withheld flag names its Exhibit without the
    // kind, so the two types share the id of a missing one (#1827).
    const key = `${type === 'exhibit' ? 'capture' : type}:${archivedId}`
    const id = missing.get(key) ?? uuid()
    missing.set(key, id)
    return id
  }
  for (const n of rows) {
    // Mention target ids are remapped BEFORE the document is parsed and
    // stored, the same way the anchor and the capture_id column are below:
    // capture/exhibit/selector/note targets follow mapTarget (the collision
    // remap, or a new id for a target the archive does not carry),
    // tag targets follow ctx.mapTag — tags merge by case-insensitive name on
    // import, so mapId never covers them, and a miss would leave references
    // pointing at pre-merge tag ids that silently resolve broken. The
    // references index itself never travels (it is derived); it is re-written
    // here from the remapped document.
    const rawBodyDoc = (n.body_doc as string) ?? undefined
    const remappedBodyDoc =
      rawBodyDoc !== undefined
        ? remapMentionTargetIds(rawBodyDoc, (targetType, targetId) =>
            targetType === 'tag' ? ctx.mapTag(targetId) : mapTarget(targetType, targetId)
          )
        : undefined
    // An archive is a file from outside this installation, so its `body` is no
    // more trustworthy than a renderer's: resolve both columns the same way
    // createNote does rather than copying them across independently. A note
    // whose rich body and indexed text disagree is exactly what the derivation
    // exists to prevent, and an import is the one path that could make it
    // permanent. Rows written by an older Birdbrain have no body_doc key at
    // all and stay plain text. The whole import runs in one transaction, so a
    // body that fails validation fails the import rather than half-landing it.
    let resolvedBody: ReturnType<typeof resolveBody>
    try {
      resolvedBody = resolveBody({
        body: (n.body as string) ?? '',
        bodyDoc: remappedBodyDoc
      })
    } catch (err) {
      // The failure takes the whole import with it, so name the note — a
      // refused archive is untriageable from a bare schema message.
      throw new Error(
        `Note ${String(n.id)} ("${String(n.title ?? '')}"): ${(err as Error).message}`,
        { cause: err }
      )
    }
    const { body, bodyDoc, mentions } = resolvedBody
    // Membership is checked against the REMAPPED ids, mirroring resolveAnchor:
    // the ids above are the rows this installation will actually hold. A
    // mention of a note later in this same batch does not exist yet, which is
    // the dangling case and is accepted; it resolves once that row lands.
    assertMentionsInCase(mentions, ctx.newCaseId)
    // The archive's anchor_kind column is ignored in favour of the kind the
    // anchor itself declares, so the two cannot land in the database
    // disagreeing. A pre-v27 archive has no anchor at all and imports loose.
    // Ids embedded in the anchor go through the same remap as the capture_id
    // column below — an anchor left pointing at a pre-import id would cite
    // whatever already holds that id in this installation.
    const anchor = resolveAnchor((n.anchor_json as string) ?? null, ctx.newCaseId, {
      mapId: mapTarget
    })
    const newId = ctx.mapId(n.id as string)
    insert.run(
      newId,
      ctx.newCaseId,
      n.capture_id ? carried(n.capture_id as string) : null,
      n.title ?? '',
      body,
      bodyDoc,
      anchor.kind,
      anchor.json,
      n.source_url ?? null,
      n.screenshot_path ?? null,
      n.created_at ?? null,
      n.updated_at ?? null,
      ...syncColumnValues(n)
    )
    rewriteReferencesForNote(newId, mentions)
  }
  return mapTarget
}
