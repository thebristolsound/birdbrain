import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { initDatabase, closeDatabase, getDb, LATEST_SCHEMA_VERSION } from '@main/services/db/core'
import { createCase } from '@main/services/db/caseRepo'
import * as captureRepo from '@main/services/db/captureRepo'
import { deleteCapture, insertCapture } from '@main/services/db/captureRepo'
import { createNote, deleteNote } from '@main/services/db/noteRepo'
import {
  createTag,
  getNoteTagsForCase,
  getTagsForNote,
  getTagsForCapture,
  listTags,
  addTagToNote,
  removeTagFromNote,
  findOrCreateTagByName
} from '@main/services/db/tagRepo'
import { applyTagToNote, captureForNote, NoteNotFoundError } from '@main/services/noteTags'
import { selectionToTagName } from '@shared/selectionKind'
import type { Note } from '@shared/types'

let caseId: string
let captureId: string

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
})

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

    expect(getNoteTagsForCase(caseId)).toEqual({
      [first.id]: [evidence, wire],
      [second.id]: [wire]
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
    getDb()
      .prepare('INSERT INTO note_tags (note_id, tag_id, author_installation_id) VALUES (?, ?, ?)')
      .run(note.id, tag.id, 'member-1')

    expect(getNoteTagsForCase(caseId)[note.id].map((t) => t.name)).toEqual(['evidence'])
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
