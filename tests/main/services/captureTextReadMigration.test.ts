import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { mkdtempSync, rmSync } from 'fs'
import { join } from 'path'
import { tmpdir } from 'os'
import { closeDatabase, getDb, initDatabase, LATEST_SCHEMA_VERSION } from '@main/services/db/core'
import { createCase } from '@main/services/db/caseRepo'
import { getCapture, insertCapture } from '@main/services/db/captureRepo'

// Migration 52: whether a Capture's page had text to read (#2164).
type ColumnInfo = { name: string; type: string; notnull: number; dflt_value: unknown; pk: number }

describe('migration v52 (text_read on captures)', () => {
  let root: string
  let dbPath: string
  let caseId: string

  beforeEach(async () => {
    root = mkdtempSync(join(tmpdir(), 'bb-migration-52-'))
    dbPath = join(root, 'birdbrain.db')
    await initDatabase(dbPath)
    caseId = createCase({ name: 'Text read' }).id
  })

  afterEach(() => {
    closeDatabase()
    rmSync(root, { recursive: true, force: true })
  })

  function textReadColumns(): ColumnInfo[] {
    const info = getDb().pragma('table_info(captures)') as ColumnInfo[]
    return info.filter(({ name }) => name === 'text_read')
  }

  function capture(id: string, text: { textRead?: boolean; textContent?: string } = {}): void {
    insertCapture({
      id,
      caseId,
      url: `https://example.com/${id}`,
      title: id,
      hash: 'a'.repeat(64),
      timestamp: '2026-12-29T00:00:00.000Z',
      format: 'mhtml',
      ...text
    })
  }

  const stored = (id: string): unknown =>
    getDb().prepare('SELECT text_read FROM captures WHERE id = ?').pluck().get(id)

  it('adds one nullable INTEGER column with no default', () => {
    expect(textReadColumns()).toEqual([
      {
        cid: expect.any(Number),
        name: 'text_read',
        type: 'INTEGER',
        notnull: 0,
        dflt_value: null,
        pk: 0
      }
    ])
  })

  it('stores 1 for text read, 0 for no text and null for a row that says neither', () => {
    capture('read', { textRead: true, textContent: '' })
    capture('none', { textRead: false })
    capture('unknown')
    expect(['read', 'none', 'unknown'].map(stored)).toEqual([1, 0, null])
    expect(['read', 'none', 'unknown'].map((id) => getCapture(id)?.textRead)).toEqual([
      true,
      false,
      undefined
    ])
  })

  // An existing row cannot say which it is, even one that holds text: it stays unknown.
  it('upgrades v51 with every existing row unknown', async () => {
    capture('with-text', { textContent: 'some words' })
    capture('without')
    getDb().exec('ALTER TABLE captures DROP COLUMN text_read')
    getDb().pragma('user_version = 51')
    const rows = (): unknown[] => getDb().prepare('SELECT * FROM captures ORDER BY id').all()
    const before = rows() as Array<Record<string, unknown>>
    expect(before).toHaveLength(2)
    closeDatabase()
    await initDatabase(dbPath)
    expect(getDb().pragma('user_version', { simple: true })).toBe(LATEST_SCHEMA_VERSION)
    expect(textReadColumns()).toHaveLength(1)
    expect(rows()).toEqual(before.map((row) => ({ ...row, text_read: null })))
  })

  it('reruns over a database that already has the column and keeps its values', async () => {
    capture('read', { textRead: true })
    capture('none', { textRead: false })
    getDb().pragma('user_version = 51')
    closeDatabase()
    await initDatabase(dbPath)
    expect(getDb().pragma('user_version', { simple: true })).toBe(LATEST_SCHEMA_VERSION)
    expect(textReadColumns()).toHaveLength(1)
    expect(['read', 'none'].map(stored)).toEqual([1, 0])
  })
})
