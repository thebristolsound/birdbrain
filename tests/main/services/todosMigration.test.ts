import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { mkdtempSync, rmSync } from 'fs'
import { join } from 'path'
import { tmpdir } from 'os'
import { closeDatabase, getDb, initDatabase, LATEST_SCHEMA_VERSION } from '@main/services/db/core'
import { createCase } from '@main/services/db/caseRepo'
import { createNote } from '@main/services/db/noteRepo'

// Migration 54: the to-do list of a Case (#41). It adds one table and one index, and alters
// nothing that exists.

interface SchemaObject {
  type: string
  name: string
  tbl_name: string
  sql: string | null
}

const schemaObjects = (): SchemaObject[] =>
  getDb()
    .prepare('SELECT type, name, tbl_name, sql FROM sqlite_master ORDER BY type, name')
    .all() as SchemaObject[]

const isAdded = ({ tbl_name }: SchemaObject): boolean => tbl_name === 'todos'

const version = (): unknown => getDb().pragma('user_version', { simple: true })

// Every row of every table, by table, as stored.
function allRows(): Record<string, unknown[]> {
  const tables = schemaObjects().filter(
    ({ type, sql }) => type === 'table' && !/VIRTUAL/.test(sql!)
  )
  return Object.fromEntries(
    tables.map(({ name }) => [name, getDb().prepare(`SELECT * FROM "${name}"`).all()])
  )
}

describe('migration v54 (to-do items)', () => {
  let root: string
  let dbPath: string
  let caseId: string

  beforeEach(async () => {
    root = mkdtempSync(join(tmpdir(), 'bb-migration-54-'))
    dbPath = join(root, 'birdbrain.db')
    await initDatabase(dbPath)
    caseId = createCase({ name: 'Harbor' }).id
    createNote({ caseId, title: 'Quay', body: 'A note' })
  })

  afterEach(() => {
    closeDatabase()
    rmSync(root, { recursive: true, force: true })
  })

  it('upgrades a v53 database with rows in it, changing no table and no row it held', async () => {
    getDb().exec('DROP TABLE todos')
    getDb().pragma('user_version = 53')
    const schemaBefore = schemaObjects()
    const rowsBefore = allRows()
    expect(rowsBefore.notes).toHaveLength(1)
    closeDatabase()

    await initDatabase(dbPath)

    expect(version()).toBe(LATEST_SCHEMA_VERSION)
    const after = schemaObjects()
    expect(after.filter((object) => !isAdded(object))).toEqual(schemaBefore)
    expect(
      after.filter((object) => isAdded(object) && object.sql !== null).map(({ name }) => name)
    ).toEqual(['idx_todos_case', 'todos'])
    expect(allRows()).toEqual({ ...rowsBefore, todos: [] })
    expect(getDb().pragma('foreign_key_check')).toEqual([])
  })

  it('reruns over a copy that already has the table, and keeps its rows', async () => {
    getDb()
      .prepare("INSERT INTO todos (id, case_id, text, created_at) VALUES ('t1', ?, 'Call', 'now')")
      .run(caseId)
    const schemaBefore = schemaObjects()
    const rowsBefore = allRows()
    expect(rowsBefore.todos).toHaveLength(1)
    getDb().pragma('user_version = 53')
    closeDatabase()

    await initDatabase(dbPath)

    expect(version()).toBe(LATEST_SCHEMA_VERSION)
    expect(schemaObjects()).toEqual(schemaBefore)
    expect(allRows()).toEqual(rowsBefore)
  })
})
