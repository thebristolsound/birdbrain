import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { mkdtempSync, rmSync } from 'fs'
import { join } from 'path'
import { tmpdir } from 'os'
import { closeDatabase, getDb, initDatabase, LATEST_SCHEMA_VERSION } from '@main/services/db/core'
import { createCase } from '@main/services/db/caseRepo'
import { insertCapture } from '@main/services/db/captureRepo'
import { createNote } from '@main/services/db/noteRepo'

// Migration 51: the two indexes the recent activity feed reads its newest rows through (#676).

const CAPTURES_INDEX = 'idx_captures_created_at'
const NOTES_INDEX = 'idx_notes_updated_at'

const allTables = (): Record<string, unknown[]> =>
  Object.fromEntries(
    (
      getDb()
        .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND sql NOT LIKE '%VIRTUAL%'")
        .pluck()
        .all() as string[]
    ).map((name) => [name, getDb().prepare(`SELECT * FROM "${name}"`).all()])
  )

const version = (): unknown => getDb().pragma('user_version', { simple: true })

const indexes = (): unknown[] =>
  getDb()
    .prepare("SELECT name, tbl_name, sql FROM sqlite_master WHERE type = 'index' ORDER BY name")
    .all()

const indexColumns = (table: string, index: string): unknown[] =>
  getDb()
    .prepare(
      `SELECT i.name FROM pragma_index_list(?) AS l, pragma_index_info(l.name) AS i
        WHERE l.name = ? ORDER BY i.seqno`
    )
    .pluck()
    .all(table, index)

const expectBothIndexes = (): void => {
  expect({
    captures: indexColumns('captures', CAPTURES_INDEX),
    notes: indexColumns('notes', NOTES_INDEX)
  }).toEqual({ captures: ['created_at', 'id'], notes: ['updated_at', 'id'] })
}

describe('migration v51 (indexes for the recent activity feed)', () => {
  let root: string
  let dbPath: string

  beforeEach(async () => {
    root = mkdtempSync(join(tmpdir(), 'bb-migration-51-'))
    dbPath = join(root, 'birdbrain.db')
    await initDatabase(dbPath)
    const caseId = createCase({ name: 'Harbor' }).id
    for (const title of ['Quay', 'Pier']) {
      insertCapture({
        caseId,
        url: `https://example.com/${title}`,
        title,
        hash: 'a'.repeat(64),
        timestamp: '2026-01-01T00:00:00.000Z'
      })
    }
    createNote({ caseId, title: 'Kept', body: 'kept body' })
    // Set on the row: deleteNote removes the row of a Case that is not shared.
    const deleted = createNote({ caseId, title: 'Deleted', body: 'deleted body' })
    getDb()
      .prepare('UPDATE notes SET deleted_at = ? WHERE id = ?')
      .run('2026-01-02T00:00:00.000Z', deleted.id)
    expect(getDb().prepare('SELECT count(*) FROM captures').pluck().get()).toBe(2)
    expect(getDb().prepare('SELECT count(*), count(deleted_at) FROM notes').raw().get()).toEqual([
      2, 1
    ])
  })

  afterEach(() => {
    closeDatabase()
    rmSync(root, { recursive: true, force: true })
  })

  it('adds both indexes to a v50 database and changes no row', async () => {
    getDb().exec(`DROP INDEX IF EXISTS ${CAPTURES_INDEX}; DROP INDEX IF EXISTS ${NOTES_INDEX}`)
    getDb().pragma('user_version = 50')
    const before = allTables()
    closeDatabase()

    await initDatabase(dbPath)

    expect(version()).toBe(LATEST_SCHEMA_VERSION)
    expectBothIndexes()
    expect(allTables()).toEqual(before)
  })

  it('reruns over a database that already has the indexes, and changes nothing', async () => {
    expectBothIndexes()
    const before = allTables()
    const indexesBefore = indexes()
    getDb().pragma('user_version = 50')
    closeDatabase()

    await initDatabase(dbPath)

    expect(version()).toBe(LATEST_SCHEMA_VERSION)
    expect(allTables()).toEqual(before)
    expect(indexes()).toEqual(indexesBefore)
  })
})
