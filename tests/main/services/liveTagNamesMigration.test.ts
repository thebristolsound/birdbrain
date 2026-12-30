import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { mkdtempSync, rmSync } from 'fs'
import { join } from 'path'
import { tmpdir } from 'os'
import { closeDatabase, getDb, initDatabase, LATEST_SCHEMA_VERSION } from '@main/services/db/core'

// Migration 55: a tag name is unique among this installation's own live tags only. It replaces one
// index and changes no row.

const REMOTE = 'installation-remote-0001'

interface TagRow {
  id: string
  name: string
  author: string | null
  deletedAt: string | null
}

function insertTag({ id, name, author, deletedAt }: TagRow): void {
  getDb()
    .prepare('INSERT INTO tags (id, name, author_installation_id, deleted_at) VALUES (?, ?, ?, ?)')
    .run(id, name, author, deletedAt)
}

const tag = (id: string, over: Partial<TagRow> = {}): TagRow => ({
  id,
  name: 'Evidence',
  author: null,
  deletedAt: null,
  ...over
})

const DELETED = { deletedAt: '2026-10-02T00:00:00.000Z' }

const schema = (): unknown[] =>
  getDb().prepare('SELECT type, name, sql FROM sqlite_master ORDER BY type, name').all()

const tagRows = (): unknown[] => getDb().prepare('SELECT * FROM tags ORDER BY rowid').all()

const version = (): unknown => getDb().pragma('user_version', { simple: true })

describe('migration v55 (names of live tags)', () => {
  let root: string
  let dbPath: string

  beforeEach(async () => {
    root = mkdtempSync(join(tmpdir(), 'bb-migration-55-'))
    dbPath = join(root, 'birdbrain.db')
    await initDatabase(dbPath)
  })

  afterEach(() => {
    closeDatabase()
    rmSync(root, { recursive: true, force: true })
  })

  it('upgrades a v54 database, replacing the index and keeping every tag', async () => {
    const schemaAtLatest = schema()
    getDb().exec(`
      DROP INDEX idx_tags_author_name;
      CREATE UNIQUE INDEX idx_tags_author_name
        ON tags(COALESCE(author_installation_id, ''), name);
    `)
    getDb().pragma('user_version = 54')
    insertTag(tag('own'))
    insertTag(tag('own-deleted', { name: 'Rumour', ...DELETED }))
    insertTag(tag('remote', { author: REMOTE }))
    expect(() => insertTag(tag('remote-again', { author: REMOTE }))).toThrow(/UNIQUE/)
    const before = tagRows()
    closeDatabase()

    await initDatabase(dbPath)

    expect(version()).toBe(LATEST_SCHEMA_VERSION)
    expect(tagRows()).toEqual(before)
    expect(schema()).toEqual(schemaAtLatest)
    insertTag(tag('remote-again', { author: REMOTE }))
    insertTag(tag('own-again', { name: 'Rumour' }))
    expect(() => insertTag(tag('own-third', { name: 'Rumour' }))).toThrow(/UNIQUE/)
  })

  it('refuses a second live tag of this installation with one name, and no other pair', () => {
    insertTag(tag('own'))
    expect(() => insertTag(tag('own-again'))).toThrow(/UNIQUE/)
    insertTag(tag('own-other-case', { name: 'evidence' }))
    insertTag(tag('own-deleted', DELETED))
    insertTag(tag('own-deleted-again', DELETED))
    insertTag(tag('remote', { author: REMOTE }))
    insertTag(tag('remote-again', { author: REMOTE }))
    insertTag(tag('remote-deleted', { author: REMOTE, ...DELETED }))
    expect(tagRows()).toHaveLength(7)
    // A deleted tag cannot come back beside the live one.
    expect(() =>
      getDb().prepare("UPDATE tags SET deleted_at = NULL WHERE id = 'own-deleted'").run()
    ).toThrow(/UNIQUE/)
  })

  it('runs again over a copy marked one version back, changing nothing', async () => {
    insertTag(tag('own'))
    insertTag(tag('own-deleted', DELETED))
    insertTag(tag('remote', { author: REMOTE }))
    insertTag(tag('remote-again', { author: REMOTE }))
    const before = { schema: schema(), tags: tagRows() }
    getDb().pragma('user_version = 54')
    closeDatabase()

    await initDatabase(dbPath)

    expect(version()).toBe(LATEST_SCHEMA_VERSION)
    expect({ schema: schema(), tags: tagRows() }).toEqual(before)
  })
})
