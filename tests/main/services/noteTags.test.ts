import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { mkdtempSync, rmSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { initDatabase, closeDatabase, getDb, LATEST_SCHEMA_VERSION } from '@main/services/db/core'
import { createCase } from '@main/services/db/caseRepo'
import { upsertCaseMember } from '@main/services/db/caseMemberRepo'
import * as captureRepo from '@main/services/db/captureRepo'
import { deleteCapture, insertCapture } from '@main/services/db/captureRepo'
import { createNote, deleteNote } from '@main/services/db/noteRepo'
import {
  addTagToCapture,
  createTag,
  deleteTag,
  getNoteTagsForCase,
  getTagsForNote,
  getTagsForCapture,
  listTags,
  addTagToNote,
  removeTagFromNote,
  findOrCreateTagByName
} from '@main/services/db/tagRepo'
import {
  applyTagToNote,
  captureForNote,
  NoteNotFoundError,
  removeTagFromNote as removeNoteTag,
  restoreTagToNote,
  TagNotFoundError
} from '@main/services/noteTags'
import { rowVerifiesAsOwn } from '@main/services/sharing/workingRows'
import { selectionToTagName } from '@shared/selectionKind'
import { initStorage } from '@main/services/storage'
import type { Note } from '@shared/types'

let caseId: string
let captureId: string
let storage: string | undefined

beforeEach(async () => {
  await initDatabase(':memory:')
  caseId = createCase({ name: 'Note tags', description: '', type: 'custom' }).id
  captureId = insertCapture({
    caseId,
    url: 'https://meridian-trust.example',
    title: 'Sign-in',
    hash: 'h1',
    timestamp: '2026-01-01T00:00:00Z',
    textContent: 'body',
    format: 'mhtml'
  }).id
})

afterEach(() => {
  vi.restoreAllMocks()
  closeDatabase()
  if (storage) rmSync(storage, { recursive: true, force: true })
  storage = undefined
})

// Another member's row, as a sync round stores it.
function applyAsMember(noteId: string, tagId: string, author = 'member-1'): void {
  getDb()
    .prepare('INSERT INTO note_tags (note_id, tag_id, author_installation_id) VALUES (?, ?, ?)')
    .run(noteId, tagId, author)
}

function addToRoster(installationId: string, operatorName: string, memberCode: string): void {
  upsertCaseMember({
    caseId,
    installationId,
    publicKeyPem: `${installationId}-key`,
    memberCode,
    operatorName,
    nodeId: `${installationId}-node`,
    role: 'member',
    addedAtIndex: installationId === 'member-1' ? 1 : 2,
    revokedAtIndex: null
  })
}

// A Shared Case keeps the highest version it gave in its own files, so it needs a storage folder.
function share(): void {
  storage = mkdtempSync(join(tmpdir(), 'birdbrain-note-tags-'))
  initStorage(storage)
  getDb().prepare("UPDATE cases SET shared_at = '2026-01-01T00:00:00Z' WHERE id = ?").run(caseId)
}

const rows = (table: 'note_tags' | 'exhibit_tags') =>
  getDb().prepare(`SELECT rowid AS at, * FROM ${table} ORDER BY rowid`).all() as Array<
    Record<string, unknown>
  >

describe('note_tags schema (v32)', () => {
  it('creates the table at the latest schema version with both cascades', () => {
    // v32 is where note_tags was introduced, not where the schema stops: a
    // later migration (v33, #827) makes an equality here fail for a reason that
    // has nothing to do with this table.
    expect(LATEST_SCHEMA_VERSION).toBeGreaterThanOrEqual(32)
    expect(getDb().pragma('user_version', { simple: true })).toBe(LATEST_SCHEMA_VERSION)
    const columns = getDb().pragma('table_info(note_tags)') as Array<{ name: string; pk: number }>
    // The four sync columns after the keys are v36 (#1510), not this table's.
    expect(columns.map((c) => c.name)).toEqual([
      'note_id',
      'tag_id',
      'author_installation_id',
      'version',
      'deleted_at',
      'row_signature'
    ])
    // No surrogate id, which is why the table stays out of ID_PROBE_TABLES.
    // The v32 composite primary key became a unique index with the author in
    // it at v39 (#1512).
    expect(columns.filter((c) => c.pk > 0)).toEqual([])
    const unique = getDb()
      .prepare(
        "SELECT sql FROM sqlite_master WHERE type = 'index' AND name = 'idx_note_tags_author'"
      )
      .get() as { sql: string }
    expect(unique.sql.replace(/\s+/g, ' ')).toBe(
      "CREATE UNIQUE INDEX idx_note_tags_author ON note_tags(note_id, tag_id, COALESCE(author_installation_id, ''))"
    )
    const fks = getDb().pragma('foreign_key_list(note_tags)') as Array<{
      table: string
      on_delete: string
    }>
    expect(fks.map((f) => [f.table, f.on_delete]).sort()).toEqual([
      ['notes', 'CASCADE'],
      ['tags', 'CASCADE']
    ])
  })

  it('cascades: deleting the note drops its tag links but not the tags', () => {
    const note = createNote({ caseId, title: 'N', body: 'text' })
    const tag = createTag({ name: 'evidence' })
    addTagToNote({ noteId: note.id, tagId: tag.id })
    expect(getTagsForNote(note.id)).toHaveLength(1)

    deleteNote(note.id)
    expect(listTags()).toHaveLength(1)
    expect(getTagsForNote(note.id)).toEqual([])
  })

  it('re-applying a tag the note already carries is a no-op, not an error', () => {
    const note = createNote({ caseId, title: 'N', body: 'text' })
    const tag = createTag({ name: 'evidence' })
    addTagToNote({ noteId: note.id, tagId: tag.id })
    addTagToNote({ noteId: note.id, tagId: tag.id })
    expect(getTagsForNote(note.id)).toHaveLength(1)

    removeTagFromNote({ noteId: note.id, tagId: tag.id })
    expect(getTagsForNote(note.id)).toEqual([])
  })
})

describe('getNoteTagsForCase (#859)', () => {
  it('maps each tagged note of the case to its tags, by name', () => {
    const first = createNote({ caseId, title: 'A', body: 'text' })
    const second = createNote({ caseId, title: 'B', body: 'text' })
    createNote({ caseId, title: 'Untagged', body: 'text' })
    // Ids and insertion both run against the names, so only the sort puts evidence first.
    const wire = { id: 'tag-1', name: 'wire-transfer', color: '#336699' }
    const evidence = { id: 'tag-2', name: 'evidence', color: '#996633' }
    const insert = getDb().prepare(
      "INSERT INTO tags (id, name, color, created_at) VALUES (?, ?, ?, '2026-01-01T00:00:00Z')"
    )
    for (const tag of [wire, evidence]) insert.run(tag.id, tag.name, tag.color)
    addTagToNote({ noteId: first.id, tagId: wire.id })
    addTagToNote({ noteId: first.id, tagId: evidence.id })
    addTagToNote({ noteId: second.id, tagId: wire.id })

    const own = { own: true, others: [] }
    expect(getNoteTagsForCase(caseId)).toEqual({
      [first.id]: [
        { ...evidence, ...own },
        { ...wire, ...own }
      ],
      [second.id]: [{ ...wire, ...own }]
    })
  })

  it('is empty for a case whose notes carry no tag', () => {
    createNote({ caseId, title: 'N', body: 'text' })
    createTag({ name: 'evidence' })
    expect(getNoteTagsForCase(caseId)).toEqual({})
  })

  it('leaves out the notes of another case', () => {
    const otherCaseId = createCase({ name: 'Other', description: '', type: 'custom' }).id
    const other = createNote({ caseId: otherCaseId, title: 'N', body: 'text' })
    addTagToNote({ noteId: other.id, tagId: createTag({ name: 'evidence' }).id })

    expect(getNoteTagsForCase(caseId)).toEqual({})
    expect(Object.keys(getNoteTagsForCase(otherCaseId))).toEqual([other.id])
  })

  it('shows a tag two members applied to one note once', () => {
    const note = createNote({ caseId, title: 'N', body: 'text' })
    const tag = createTag({ name: 'evidence' })
    addTagToNote({ noteId: note.id, tagId: tag.id })
    applyAsMember(note.id, tag.id)

    expect(getNoteTagsForCase(caseId)[note.id].map((t) => t.name)).toEqual(['evidence'])
  })

  it('says who applied each tag, with two members on one note (#2284)', () => {
    addToRoster('member-1', 'Dana Kerr', 'DK')
    addToRoster('member-2', 'J. Lind', 'JL')
    const note = createNote({ caseId, title: 'N', body: 'text' })
    const [both, mine, theirs] = ['both', 'mine', 'theirs'].map((name) => createTag({ name }))
    for (const tag of [both, mine]) addTagToNote({ noteId: note.id, tagId: tag.id })
    applyAsMember(note.id, both.id, 'member-2')
    applyAsMember(note.id, both.id)
    applyAsMember(note.id, theirs.id)
    applyAsMember(note.id, theirs.id, 'left-the-roster')

    const dana = { name: 'Dana Kerr', code: 'DK', hue: 1 }
    expect(
      getNoteTagsForCase(caseId)[note.id].map(({ name, own, others }) => ({ name, own, others }))
    ).toEqual([
      { name: 'both', own: true, others: [dana, { name: 'J. Lind', code: 'JL', hue: 2 }] },
      { name: 'mine', own: true, others: [] },
      { name: 'theirs', own: false, others: [dana, { name: null, code: null, hue: 3 }] }
    ])
  })

  it.each(['notes', 'note_tags', 'tags'])('leaves out a row deleted in %s', (table) => {
    const note = createNote({ caseId, title: 'N', body: 'text' })
    addTagToNote({ noteId: note.id, tagId: createTag({ name: 'evidence' }).id })
    expect(Object.keys(getNoteTagsForCase(caseId))).toEqual([note.id])

    // A Shared Case keeps a deleted row as a tombstone, so the deletion syncs.
    getDb().prepare(`UPDATE ${table} SET deleted_at = '2026-01-02T00:00:00Z'`).run()
    expect(getNoteTagsForCase(caseId)).toEqual({})
  })

  it('writes nothing', () => {
    const note = createNote({ caseId, title: 'N', body: 'text' })
    addTagToNote({ noteId: note.id, tagId: createTag({ name: 'evidence' }).id })
    const before = getDb().serialize()

    getNoteTagsForCase(caseId)
    expect(getDb().serialize().equals(before)).toBe(true)
  })
})

describe('findOrCreateTagByName', () => {
  it('reuses an exact name in preference to a case-insensitive one', () => {
    // Both spellings can exist: tags.name is case-sensitive UNIQUE, and the
    // IPC path permits it. Returning the wrong one attaches a tag with a
    // different identity and colour than the operator named.
    const lower = createTag({ name: 'evidence', color: '#111111' })
    const upper = createTag({ name: 'Evidence', color: '#222222' })
    expect(findOrCreateTagByName('Evidence').id).toBe(upper.id)
    expect(findOrCreateTagByName('evidence').id).toBe(lower.id)
  })

  it('falls back to a case-insensitive match rather than violating the UNIQUE index', () => {
    const existing = createTag({ name: 'Evidence' })
    expect(findOrCreateTagByName('EVIDENCE').id).toBe(existing.id)
    expect(listTags()).toHaveLength(1)
  })

  it('creates the tag when nothing matches', () => {
    const created = findOrCreateTagByName('meridian-trust')
    expect(created.name).toBe('meridian-trust')
    expect(listTags().map((t) => t.id)).toEqual([created.id])
  })
})

describe('applyTagToNote', () => {
  it('attaches to the note AND to the capture the note was written against', () => {
    const note = createNote({ caseId, captureId, title: 'N', body: 'text' })
    const result = applyTagToNote({ noteId: note.id, name: 'wire-transfer' })

    expect(result.captureId).toBe(captureId)
    expect(getTagsForNote(note.id).map((t) => t.name)).toEqual(['wire-transfer'])
    // The capture half is what keeps capture-level filtering and the Signals
    // coverage strip able to see tags raised from a note (ruling R15).
    expect(getTagsForCapture(captureId).map((t) => t.name)).toEqual(['wire-transfer'])
  })

  it('attaches to the capture an anchor names when the note has no capture_id', () => {
    const note = createNote({
      caseId,
      title: 'N',
      body: 'text',
      anchor: JSON.stringify({ kind: 'capture', captureId })
    })
    expect(note.captureId).toBeUndefined()

    const result = applyTagToNote({ noteId: note.id, name: 'anchored' })
    expect(result.captureId).toBe(captureId)
    expect(getTagsForCapture(captureId).map((t) => t.name)).toEqual(['anchored'])
  })

  it('attaches to the note only when it is anchored to nothing', () => {
    const note = createNote({ caseId, title: 'N', body: 'text' })
    const result = applyTagToNote({ noteId: note.id, name: 'note-only' })

    expect(result.captureId).toBeUndefined()
    expect(getTagsForNote(note.id).map((t) => t.name)).toEqual(['note-only'])
    expect(getTagsForCapture(captureId)).toEqual([])
  })

  it('reuses an existing tag rather than failing as a taken name', () => {
    const existing = createTag({ name: 'evidence', color: '#f00' })
    const note = createNote({ caseId, title: 'N', body: 'text' })

    const result = applyTagToNote({ noteId: note.id, name: 'evidence' })
    expect(result.tag.id).toBe(existing.id)
    expect(result.tag.color).toBe('#f00')
    expect(listTags()).toHaveLength(1)
  })

  it('reuses the tag a selection’s derived name already names (#811)', () => {
    const existing = createTag({ name: 'Meridian-Trust', color: '#f00' })
    const note = createNote({ caseId, title: 'N', body: 'text' })

    const result = applyTagToNote({ noteId: note.id, name: selectionToTagName('Meridian Trust') })
    expect(result.tag.id).toBe(existing.id)
    expect(result.tag.color).toBe('#f00')
    expect(listTags()).toHaveLength(1)
  })

  it('gives two people named outside a-z a tag each', () => {
    const note = createNote({ caseId, title: 'N', body: 'text' })
    for (const text of ['Иванов', '王小明']) {
      applyTagToNote({ noteId: note.id, name: selectionToTagName(text) })
    }

    expect(new Set(getTagsForNote(note.id).map((t) => t.name))).toEqual(
      new Set(['иванов', '王小明'])
    )
  })

  it('is idempotent: applying the same name twice leaves one link and one tag', () => {
    const note = createNote({ caseId, captureId, title: 'N', body: 'text' })
    applyTagToNote({ noteId: note.id, name: 'repeat' })
    applyTagToNote({ noteId: note.id, name: 'repeat' })

    expect(getTagsForNote(note.id)).toHaveLength(1)
    expect(getTagsForCapture(captureId)).toHaveLength(1)
    expect(listTags()).toHaveLength(1)
  })

  it('trims the name it is given', () => {
    const note = createNote({ caseId, title: 'N', body: 'text' })
    expect(applyTagToNote({ noteId: note.id, name: '  spaced  ' }).tag.name).toBe('spaced')
  })

  it('refuses a blank name rather than creating a nameless tag', () => {
    const note = createNote({ caseId, title: 'N', body: 'text' })
    expect(() => applyTagToNote({ noteId: note.id, name: '   ' })).toThrow(/required/i)
    expect(listTags()).toEqual([])
  })

  it("applies a listed tag by its id, so a member's tag gets no second one (#2284)", () => {
    const theirs = createTag({ name: 'evidence' })
    getDb().prepare("UPDATE tags SET author_installation_id = 'member-1'").run()
    const note = createNote({ caseId, captureId, title: 'N', body: 'text' })

    const result = applyTagToNote({ noteId: note.id, tagId: theirs.id })
    expect(result).toEqual({ tag: { ...theirs, color: null }, captureId })
    expect(getTagsForNote(note.id).map((t) => t.id)).toEqual([theirs.id])
    expect(getTagsForCapture(captureId).map((t) => t.id)).toEqual([theirs.id])
    expect(listTags()).toHaveLength(1)
  })

  it('refuses the id of a tag that is gone, and writes nothing', () => {
    const note = createNote({ caseId, captureId, title: 'N', body: 'text' })
    const tag = createTag({ name: 'evidence' })
    deleteTag(tag.id)

    expect(() => applyTagToNote({ noteId: note.id, tagId: tag.id })).toThrow(TagNotFoundError)
    expect(rows('note_tags')).toEqual([])
    expect(rows('exhibit_tags')).toEqual([])
  })

  it('names the missing note rather than failing on a foreign key', () => {
    expect(() => applyTagToNote({ noteId: 'no-such-note', name: 'x' })).toThrow(NoteNotFoundError)
    // This one throws before the first write, so it says nothing about the
    // transaction; the rollback proper is the next test.
    expect(listTags()).toEqual([])
  })

  it('tags the note only when the capture its anchor names has been deleted', () => {
    // An anchor is stored as JSON on the note, so deleting the capture it cites
    // leaves that id behind on purpose — the note survives as a visible
    // `capture-missing` gap. Handing the dead id to capture_tags fails its
    // foreign key, and since the whole apply is one transaction the note's own
    // tag rolls back with it, leaving a valid note that cannot be tagged at all.
    const note = createNote({
      caseId,
      title: 'N',
      body: 'text',
      anchor: JSON.stringify({ kind: 'capture', captureId })
    })
    deleteCapture(captureId)

    const result = applyTagToNote({ noteId: note.id, name: 'orphaned' })
    expect(result.captureId).toBeUndefined()
    expect(getTagsForNote(note.id).map((t) => t.name)).toEqual(['orphaned'])
    expect(listTags()).toHaveLength(1)
  })

  it('rolls the note half back when the capture half fails', () => {
    // The existence check above closes the ordinary deleted-capture path, so
    // what is left is the window it cannot close: the capture goes away between
    // the check and the insert. Forced here, but it is the reason the apply
    // stays one transaction — a half-applied tag would claim on getTagsForNote
    // what getTagsForCapture denies, and the tag row and its note link are both
    // already written by the time exhibit_tags' foreign key notices.
    //
    // The forced deletion removes the `exhibits` row as well as the `captures`
    // one, because that is what deleting a Capture does since ADR-0023: tags
    // hang off `exhibits` now, and dropping only the capture row would simulate
    // a state no deletion path can produce.
    const note = createNote({ caseId, captureId, title: 'N', body: 'text' })
    const realGetCapture = captureRepo.getCapture
    vi.spyOn(captureRepo, 'getCapture').mockImplementation((id: string) => {
      const capture = realGetCapture(id)
      getDb().prepare('DELETE FROM exhibits WHERE id = ?').run(id)
      getDb().prepare('DELETE FROM captures WHERE id = ?').run(id)
      return capture
    })

    expect(() => applyTagToNote({ noteId: note.id, name: 'half-applied' })).toThrow(/FOREIGN KEY/i)
    expect(listTags()).toEqual([])
    expect(getTagsForNote(note.id)).toEqual([])
  })
})

describe('removeTagFromNote (#2284)', () => {
  it("leaves the Capture's tag and names the Capture that keeps it", () => {
    const note = createNote({ caseId, captureId, title: 'N', body: 'text' })
    const { tag } = applyTagToNote({ noteId: note.id, name: 'evidence' })
    const onCapture = rows('exhibit_tags')

    expect(removeNoteTag({ noteId: note.id, tagId: tag.id })).toEqual({
      removed: true,
      others: [],
      captureId,
      captureDeleted: false
    })
    expect(getTagsForNote(note.id)).toEqual([])
    expect(rows('exhibit_tags')).toEqual(onCapture)
  })

  it('names no Capture when the Capture does not carry the tag, or there is none', () => {
    const tag = createTag({ name: 'evidence' })
    for (const linked of [captureId, undefined]) {
      const note = createNote({ caseId, captureId: linked, title: 'N', body: 'text' })
      addTagToNote({ noteId: note.id, tagId: tag.id })
      expect(removeNoteTag({ noteId: note.id, tagId: tag.id })).toEqual({
        removed: true,
        others: [],
        captureId: undefined,
        captureDeleted: false
      })
    }
  })

  it('says when the Capture the note names was deleted', () => {
    share()
    const note = createNote({ caseId, captureId, title: 'N', body: 'text' })
    const { tag } = applyTagToNote({ noteId: note.id, name: 'evidence' })
    deleteCapture(captureId)

    expect(removeNoteTag({ noteId: note.id, tagId: tag.id })).toMatchObject({
      removed: true,
      captureId: undefined,
      captureDeleted: true
    })
  })

  it("takes away only this Operator's application, and names who still applies the tag", () => {
    addToRoster('member-1', 'Dana Kerr', 'DK')
    const note = createNote({ caseId, title: 'N', body: 'text' })
    const tag = createTag({ name: 'evidence' })
    addTagToNote({ noteId: note.id, tagId: tag.id })
    applyAsMember(note.id, tag.id)
    const theirs = rows('note_tags')[1]

    const others = [{ name: 'Dana Kerr', code: 'DK', hue: 1 }]
    expect(removeNoteTag({ noteId: note.id, tagId: tag.id })).toMatchObject({
      removed: true,
      others
    })
    expect(rows('note_tags')).toEqual([theirs])
    // Nothing of this Operator's is left, so a second call removes nothing and says so.
    expect(removeNoteTag({ noteId: note.id, tagId: tag.id })).toMatchObject({
      removed: false,
      others
    })
    expect(rows('note_tags')).toEqual([theirs])
  })

  it('does not name a member who took their own application off', () => {
    addToRoster('member-1', 'Dana Kerr', 'DK')
    const note = createNote({ caseId, title: 'N', body: 'text' })
    const tag = createTag({ name: 'evidence' })
    addTagToNote({ noteId: note.id, tagId: tag.id })
    applyAsMember(note.id, tag.id)
    // Their removal reaches this installation as a tombstone.
    getDb()
      .prepare(
        "UPDATE note_tags SET deleted_at = '2026-01-02T00:00:00Z' WHERE author_installation_id = 'member-1'"
      )
      .run()

    expect(removeNoteTag({ noteId: note.id, tagId: tag.id })).toMatchObject({
      removed: true,
      others: []
    })
  })

  it('refuses a note that is gone', () => {
    const tag = createTag({ name: 'evidence' })
    expect(() => removeNoteTag({ noteId: 'no-such-note', tagId: tag.id })).toThrow(
      NoteNotFoundError
    )
  })
})

describe('restoreTagToNote (#2284)', () => {
  it('restores the same row in a Shared Case, signed again, and leaves the Capture alone', () => {
    share()
    const note = createNote({ caseId, captureId, title: 'N', body: 'text' })
    const tag = createTag({ name: 'evidence' })
    addTagToNote({ noteId: note.id, tagId: tag.id })
    const [applied] = rows('note_tags')
    removeNoteTag({ noteId: note.id, tagId: tag.id })
    const [removed] = rows('note_tags')
    expect(removed.deleted_at).not.toBeNull()

    restoreTagToNote({ noteId: note.id, tagId: tag.id })
    const after = rows('note_tags')
    expect(after).toHaveLength(1)
    expect(after[0]).toMatchObject({
      at: applied.at,
      author_installation_id: null,
      deleted_at: null
    })
    expect(after[0].version).toBeGreaterThan(removed.version as number)
    expect(after[0].row_signature).not.toBe(removed.row_signature)
    expect(rowVerifiesAsOwn('note_tags', { note_id: note.id, tag_id: tag.id })).toBe(true)
    expect(rows('exhibit_tags')).toEqual([])
  })

  it('inserts the row again in a Case nobody shared', () => {
    const note = createNote({ caseId, captureId, title: 'N', body: 'text' })
    const tag = createTag({ name: 'evidence' })
    addTagToNote({ noteId: note.id, tagId: tag.id })
    removeNoteTag({ noteId: note.id, tagId: tag.id })
    expect(rows('note_tags')).toEqual([])

    restoreTagToNote({ noteId: note.id, tagId: tag.id })
    expect(rows('note_tags')).toMatchObject([
      { note_id: note.id, tag_id: tag.id, author_installation_id: null, deleted_at: null }
    ])
    expect(rowVerifiesAsOwn('note_tags', { note_id: note.id, tag_id: tag.id })).toBe(true)
    expect(rows('exhibit_tags')).toEqual([])
  })

  it('leaves a tag that is on the Capture as it is', () => {
    const note = createNote({ caseId, captureId, title: 'N', body: 'text' })
    const tag = createTag({ name: 'evidence' })
    addTagToNote({ noteId: note.id, tagId: tag.id })
    addTagToCapture({ captureId, tagId: tag.id })
    const onCapture = rows('exhibit_tags')
    removeNoteTag({ noteId: note.id, tagId: tag.id })
    restoreTagToNote({ noteId: note.id, tagId: tag.id })
    expect(rows('exhibit_tags')).toEqual(onCapture)
  })

  it.each([false, true])('creates nothing when the note or the tag is gone (shared: %s)', (s) => {
    if (s) share()
    const [first, second] = ['A', 'B'].map((title) => createNote({ caseId, title, body: 'text' }))
    const [kept, gone] = ['kept', 'gone'].map((name) => createTag({ name }))
    addTagToNote({ noteId: first.id, tagId: kept.id })
    addTagToNote({ noteId: second.id, tagId: gone.id })
    removeNoteTag({ noteId: first.id, tagId: kept.id })
    removeNoteTag({ noteId: second.id, tagId: gone.id })
    deleteNote(first.id)
    deleteTag(gone.id)
    const before = rows('note_tags')

    expect(() => restoreTagToNote({ noteId: first.id, tagId: kept.id })).toThrow(NoteNotFoundError)
    expect(() => restoreTagToNote({ noteId: second.id, tagId: gone.id })).toThrow(TagNotFoundError)
    expect(rows('note_tags')).toEqual(before)
    expect(listTags().map((t) => t.name)).toEqual(['kept'])
  })
})

describe('captureForNote', () => {
  it('prefers the note’s own capture_id over an anchor citing another', () => {
    const note = {
      id: 'n',
      caseId,
      captureId: 'own-capture',
      title: '',
      body: '',
      anchor: { kind: 'capture', captureId: 'cited-capture' },
      createdAt: '',
      updatedAt: ''
    } as Note
    expect(captureForNote(note)).toBe('own-capture')
  })

  it('returns undefined for a note bound to nothing', () => {
    const note = { id: 'n', caseId, title: '', body: '', createdAt: '', updatedAt: '' } as Note
    expect(captureForNote(note)).toBeUndefined()
  })
})
