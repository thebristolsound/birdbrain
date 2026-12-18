import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import Database from 'better-sqlite3'
import { mkdtempSync, rmSync } from 'fs'
import { join } from 'path'
import { tmpdir } from 'os'
import { closeDatabase, getDb, initDatabase, LATEST_SCHEMA_VERSION } from '@main/services/db/core'
import { createCase } from '@main/services/db/caseRepo'
import { insertCapture } from '@main/services/db/captureRepo'
import { getAnnotations, saveAnnotations, upsertPin } from '@main/services/annotations'
import { resetInstallationId, initInstallationId } from '@main/services/installationId'

// Migration 49: the tables of annotations on image Exhibits (#2552). It adds three tables and two
// indexes, and alters nothing that exists.

const ADDED = [
  'exhibit_annotations',
  'exhibit_annotation_pins',
  'table_row_cursors',
  'idx_exhibit_annotations_exhibit_author',
  'idx_exhibit_annotation_pins_exhibit'
]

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

const isAdded = ({ tbl_name }: SchemaObject): boolean => ADDED.includes(tbl_name)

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

describe('migration v49 (annotations on image Exhibits)', () => {
  let root: string
  let dbPath: string
  let captureId: string

  beforeEach(async () => {
    root = mkdtempSync(join(tmpdir(), 'bb-migration-49-'))
    dbPath = join(root, 'birdbrain.db')
    await initDatabase(dbPath)
    resetInstallationId()
    initInstallationId(root)
    const caseId = createCase({ name: 'Harbor' }).id
    captureId = insertCapture({
      caseId,
      url: 'https://example.com',
      title: 'Page',
      hash: 'a'.repeat(64),
      timestamp: '2026-12-18T00:00:00.000Z'
    }).id
    saveAnnotations({ captureId, shapes: [], imageWidth: 800, imageHeight: 600 })
    upsertPin({ captureId, body: 'Moored' })
  })

  afterEach(() => {
    closeDatabase()
    resetInstallationId()
    rmSync(root, { recursive: true, force: true })
  })

  // The database as the release before this one left it: version 48, without the three tables.
  function backTo48(): void {
    getDb().exec(
      'DROP TABLE exhibit_annotations; DROP TABLE exhibit_annotation_pins; DROP TABLE table_row_cursors'
    )
    getDb().pragma('user_version = 48')
  }

  it('upgrades a v48 database with rows in it, changing no table and no row it held', async () => {
    backTo48()
    const schemaBefore = schemaObjects()
    const rowsBefore = allRows()
    expect(rowsBefore.annotation_pins).toHaveLength(1)
    closeDatabase()

    await initDatabase(dbPath)

    expect(version()).toBe(LATEST_SCHEMA_VERSION)
    const after = schemaObjects()
    expect(after.filter((object) => !isAdded(object))).toEqual(schemaBefore)
    expect(
      after
        .filter((object) => isAdded(object) && object.sql !== null)
        .map(({ name }) => name)
        .sort()
    ).toEqual([...ADDED].sort())
    const rowsAfter = allRows()
    for (const [table, rows] of Object.entries(rowsBefore)) expect(rowsAfter[table]).toEqual(rows)
    expect(rowsAfter.exhibit_annotation_pins).toEqual([])
    expect(getAnnotations(captureId).pins.map(({ body }) => body)).toEqual(['Moored'])
    expect(getDb().pragma('foreign_key_check')).toEqual([])
  })

  it('reruns over a copy that already has the tables, and keeps their rows', async () => {
    getDb()
      .prepare(
        `INSERT INTO exhibit_annotation_pins (id, exhibit_id, number, body, created_at, updated_at)
         VALUES ('p1', 'img', 1, 'Kept', 'then', 'then')`
      )
      .run()
    const schemaBefore = schemaObjects()
    const rowsBefore = allRows()
    getDb().pragma('user_version = 48')
    closeDatabase()

    await initDatabase(dbPath)

    expect(version()).toBe(LATEST_SCHEMA_VERSION)
    expect(schemaObjects()).toEqual(schemaBefore)
    expect(allRows()).toEqual(rowsBefore)
  })

  // A name already taken stops the block after it made two tables: the database stays at 48 with
  // none of them, rather than at 49 with some.
  it('leaves the database at v48, and adds nothing, when a step fails', async () => {
    backTo48()
    getDb().exec('CREATE TABLE idx_exhibit_annotation_pins_exhibit (taken INTEGER)')
    const before = schemaObjects()
    closeDatabase()

    await expect(initDatabase(dbPath)).rejects.toThrow(/idx_exhibit_annotation_pins_exhibit/)

    closeDatabase()
    const raw = new Database(dbPath, { readonly: true })
    try {
      expect(raw.pragma('user_version', { simple: true })).toBe(48)
      expect(
        raw.prepare('SELECT type, name, tbl_name, sql FROM sqlite_master ORDER BY type, name').all()
      ).toEqual(before)
    } finally {
      raw.close()
    }
  })
})
