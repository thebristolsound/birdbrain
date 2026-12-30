import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { mkdtempSync, rmSync } from 'fs'
import { join } from 'path'
import { tmpdir } from 'os'
import { closeDatabase, getDb, initDatabase, LATEST_SCHEMA_VERSION } from '@main/services/db/core'
import { createCase, deleteCase } from '@main/services/db/caseRepo'
import { insertCapture } from '@main/services/db/captureRepo'
import {
  createSelector,
  deleteSelector,
  matchSelectorAgainstCaptures
} from '@main/services/db/selectorRepo'

// Migration 53: the record of each rescan the Operator starts (#1136). It adds one table and one
// index, and alters nothing that exists.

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

const isAdded = ({ tbl_name }: SchemaObject): boolean => tbl_name === 'selector_rescans'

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

describe('migration v53 (selector rescans)', () => {
  let root: string
  let dbPath: string
  let caseId: string
  let selectorId: string

  beforeEach(async () => {
    root = mkdtempSync(join(tmpdir(), 'bb-migration-53-'))
    dbPath = join(root, 'birdbrain.db')
    await initDatabase(dbPath)
    caseId = createCase({ name: 'Harbor' }).id
    const captureId = insertCapture({
      caseId,
      url: 'https://example.com',
      title: 'Page',
      hash: 'a'.repeat(64),
      timestamp: '2026-12-30T00:00:00.000Z'
    }).id
    selectorId = createSelector({ caseId, pattern: 'heron' }).id
    matchSelectorAgainstCaptures(selectorId, [{ captureId, text: 'a heron' }], 'create')
  })

  afterEach(() => {
    closeDatabase()
    rmSync(root, { recursive: true, force: true })
  })

  const insertRescan = (id: string, finished: unknown[]): void => {
    getDb()
      .prepare(
        `INSERT INTO selector_rescans (id, selector_id, pattern, is_regex, started_at,
           ended_at, captures_checked, captures_skipped, new_matches)
         VALUES (?, ?, 'heron', 0, '2026-12-30T01:00:00.000Z', ?, ?, ?, ?)`
      )
      .run(id, selectorId, ...finished)
  }
  const rescans = (): unknown[] =>
    getDb().prepare('SELECT id FROM selector_rescans ORDER BY rowid').pluck().all()

  it('upgrades a v52 database with rows in it, changing no table and no row it held', async () => {
    getDb().exec('DROP TABLE selector_rescans')
    getDb().pragma('user_version = 52')
    const schemaBefore = schemaObjects()
    const rowsBefore = allRows()
    expect(rowsBefore.selector_matches).toHaveLength(1)
    closeDatabase()

    await initDatabase(dbPath)

    expect(version()).toBe(LATEST_SCHEMA_VERSION)
    const after = schemaObjects()
    expect(after.filter((object) => !isAdded(object))).toEqual(schemaBefore)
    expect(
      after.filter((object) => isAdded(object) && object.sql !== null).map(({ name }) => name)
    ).toEqual(['idx_selector_rescans_selector', 'selector_rescans'])
    expect(allRows()).toEqual({ ...rowsBefore, selector_rescans: [] })
    expect(getDb().pragma('foreign_key_check')).toEqual([])
  })

  it('reruns over a copy that already has the table, and keeps its rows', async () => {
    insertRescan('r1', [null, null, null, null])
    const schemaBefore = schemaObjects()
    const rowsBefore = allRows()
    getDb().pragma('user_version = 52')
    closeDatabase()

    await initDatabase(dbPath)

    expect(version()).toBe(LATEST_SCHEMA_VERSION)
    expect(schemaObjects()).toEqual(schemaBefore)
    expect(allRows()).toEqual(rowsBefore)
  })

  it('takes an end time and the three counts together, or none of them', () => {
    insertRescan('unfinished', [null, null, null, null])
    insertRescan('finished', ['2026-12-30T01:00:01.000Z', 0, 0, 0])
    expect(() => insertRescan('no counts', ['2026-12-30T01:00:01.000Z', 1, null, 0])).toThrow(
      /CHECK/
    )
    expect(() => insertRescan('no end time', [null, 1, 0, 0])).toThrow(/CHECK/)
    expect(rescans()).toEqual(['unfinished', 'finished'])
  })

  it('deletes the rows of a Selector with it, and with its Case', () => {
    insertRescan('r1', [null, null, null, null])
    deleteSelector(selectorId)
    expect(rescans()).toEqual([])

    selectorId = createSelector({ caseId, pattern: 'heron' }).id
    insertRescan('r2', [null, null, null, null])
    deleteCase(caseId)
    expect(rescans()).toEqual([])
  })
})
