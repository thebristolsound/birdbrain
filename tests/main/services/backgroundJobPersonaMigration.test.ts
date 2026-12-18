import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { mkdtempSync, rmSync } from 'fs'
import { join } from 'path'
import { tmpdir } from 'os'
import { closeDatabase, getDb, initDatabase, LATEST_SCHEMA_VERSION } from '@main/services/db/core'
import { createCase } from '@main/services/db/caseRepo'
import { getJob, insertQueuedJobs } from '@main/services/db/backgroundJobRepo'

// Migration 48: the Persona a background job was queued with (#2404). It adds one column to
// `background_jobs` and alters nothing else.

type ColumnInfo = { name: string; type: string; notnull: number; dflt_value: unknown; pk: number }

// Every schema object, as SQLite stores its definition. `ALTER TABLE ... ADD COLUMN` rewrites
// the table's own definition, so that one row is compared apart.
function schemaObjects(): Array<{ type: string; name: string; sql: string | null }> {
  return getDb()
    .prepare(
      `SELECT type, name, sql FROM sqlite_master
        WHERE NOT (type = 'table' AND name = 'background_jobs') ORDER BY type, name`
    )
    .all() as Array<{ type: string; name: string; sql: string | null }>
}

const columns = (): ColumnInfo[] => getDb().pragma('table_info(background_jobs)') as ColumnInfo[]

describe('migration v48 (the Persona on a background job)', () => {
  let root: string
  let dbPath: string
  let caseId: string

  beforeEach(async () => {
    root = mkdtempSync(join(tmpdir(), 'bb-migration-48-'))
    dbPath = join(root, 'birdbrain.db')
    await initDatabase(dbPath)
    caseId = createCase({ name: 'Persona jobs' }).id
  })

  afterEach(() => {
    closeDatabase()
    rmSync(root, { recursive: true, force: true })
  })

  const queue = (id: string, personaId?: string) =>
    insertQueuedJobs([
      {
        id,
        batchId: 'batch',
        caseId,
        url: `https://example.com/${id}`,
        personaId,
        queuedAt: '2026-12-06T00:00:00.000Z'
      }
    ])

  it('adds one nullable TEXT column with no default and no foreign key', () => {
    // 48 added the column; a later migration moves the latest past it.
    expect(LATEST_SCHEMA_VERSION).toBeGreaterThanOrEqual(48)
    expect(columns().filter(({ name }) => name === 'persona_id')).toEqual([
      {
        cid: expect.any(Number),
        name: 'persona_id',
        type: 'TEXT',
        notnull: 0,
        dflt_value: null,
        pk: 0
      }
    ])
    const keys = getDb().pragma('foreign_key_list(background_jobs)') as Array<{ from: string }>
    expect(keys.map(({ from }) => from)).toEqual(['case_id'])
  })

  // A database the base build opened: version 47, and a job table with no such column.
  it('upgrades v47 with every existing job row reading null and every other object unchanged', async () => {
    queue('first')
    queue('second')
    getDb().exec('ALTER TABLE background_jobs DROP COLUMN persona_id')
    getDb().pragma('user_version = 47')
    const before = schemaObjects()
    const columnsBefore = columns().map(({ name }) => name)
    const rowsBefore = getDb().prepare('SELECT * FROM background_jobs ORDER BY id').all()
    closeDatabase()

    await initDatabase(dbPath)
    expect(getDb().pragma('user_version', { simple: true })).toBe(LATEST_SCHEMA_VERSION)
    expect(schemaObjects()).toEqual(before)
    expect(columns().map(({ name }) => name)).toEqual([...columnsBefore, 'persona_id'])
    expect(getDb().prepare('SELECT * FROM background_jobs ORDER BY id').all()).toEqual(
      (rowsBefore as Array<Record<string, unknown>>).map((row) => ({ ...row, persona_id: null }))
    )
    expect(getJob('first')).not.toHaveProperty('personaId')
    expect(getDb().pragma('foreign_key_check')).toEqual([])
  })

  it('reruns over a copy that already has the column, twice, and keeps its values', async () => {
    queue('with', 'persona-1')
    queue('without')
    const before = schemaObjects()
    const columnsBefore = columns()
    for (let run = 0; run < 2; run++) {
      getDb().pragma('user_version = 47')
      closeDatabase()
      await initDatabase(dbPath)
      expect(getDb().pragma('user_version', { simple: true })).toBe(LATEST_SCHEMA_VERSION)
    }
    expect(columns()).toEqual(columnsBefore)
    expect(schemaObjects()).toEqual(before)
    expect(getDb().prepare('SELECT id, persona_id FROM background_jobs ORDER BY id').all()).toEqual(
      [
        { id: 'with', persona_id: 'persona-1' },
        { id: 'without', persona_id: null }
      ]
    )
  })
})
