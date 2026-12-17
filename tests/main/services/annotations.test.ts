import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { initDatabase, closeDatabase, getDb } from '@main/services/db/core'
import { createCase } from '@main/services/db/caseRepo'
import { insertCapture, deleteCapture } from '@main/services/db/captureRepo'
import {
  getAnnotations,
  saveAnnotations,
  deleteAnnotations,
  upsertPin,
  deletePin
} from '@main/services/annotations'
import { addTagToCapture, createTag } from '@main/services/db/tagRepo'
import type { AnnotationShape } from '@shared/types'
import { STORED_LAYER_JSON, STORED_SHAPES_JSON } from '../../helpers/storedAnnotationShapes'

describe('annotations service', () => {
  beforeEach(async () => {
    await initDatabase(':memory:')
  })
  afterEach(() => {
    closeDatabase()
  })

  function makeCapture() {
    const c = createCase({ name: 'C' })
    return insertCapture({
      caseId: c.id,
      url: 'https://example.com',
      title: 'Example',
      hash: 'abc',
      timestamp: new Date().toISOString()
    })
  }

  // Writes this installation's row as text, as an earlier or a later version would have left it.
  function storeLayer(captureId: string, shapesJson: string) {
    getDb()
      .prepare(
        `INSERT INTO annotations (capture_id, schema_version, shapes_json, image_width, image_height, updated_at)
         VALUES (?, 1, ?, 48, 36, '2026-05-01T00:00:00.000Z')`
      )
      .run(captureId, shapesJson)
  }

  const storedText = () =>
    getDb().prepare('SELECT shapes_json FROM annotations').pluck().all() as string[]

  it.each([...Object.entries(STORED_SHAPES_JSON), ['all five', STORED_LAYER_JSON.slice(1, -1)]])(
    'loads and saves a stored layer of kind %s without changing its text',
    (_kind, shapeJson) => {
      const cap = makeCapture()
      storeLayer(cap.id, `[${shapeJson}]`)
      const { shapes } = getAnnotations(cap.id).annotations!
      expect(shapes).toEqual(JSON.parse(`[${shapeJson}]`))
      saveAnnotations({ captureId: cap.id, shapes, imageWidth: 48, imageHeight: 36 })
      expect(storedText()).toEqual([`[${shapeJson}]`])
    }
  )

  it('returns empty bundle for capture with no annotations', () => {
    const cap = makeCapture()
    const bundle = getAnnotations(cap.id)
    expect(bundle.annotations).toBeNull()
    expect(bundle.pins).toEqual([])
  })

  it('saves and retrieves annotations', () => {
    const cap = makeCapture()
    const shapes: AnnotationShape[] = [
      { kind: 'rect', id: 's1', x: 10, y: 20, w: 30, h: 40, stroke: '#f00', strokeWidth: 2 }
    ]
    const saved = saveAnnotations({ captureId: cap.id, shapes, imageWidth: 800, imageHeight: 600 })
    expect(saved.captureId).toBe(cap.id)
    expect(saved.shapes).toEqual(shapes)
    expect(saved.schemaVersion).toBe(1)
    const bundle = getAnnotations(cap.id)
    expect(bundle.annotations?.shapes).toEqual(shapes)
  })

  it('overwrites existing annotations on save', () => {
    const cap = makeCapture()
    saveAnnotations({ captureId: cap.id, shapes: [], imageWidth: 100, imageHeight: 100 })
    const second = saveAnnotations({
      captureId: cap.id,
      shapes: [{ kind: 'rect', id: 's1', x: 0, y: 0, w: 1, h: 1, stroke: '#000', strokeWidth: 1 }],
      imageWidth: 100,
      imageHeight: 100
    })
    expect(second.shapes).toHaveLength(1)
  })

  it('deletes annotations', () => {
    const cap = makeCapture()
    saveAnnotations({ captureId: cap.id, shapes: [], imageWidth: 100, imageHeight: 100 })
    deleteAnnotations(cap.id)
    expect(getAnnotations(cap.id).annotations).toBeNull()
  })

  it('allocates pin numbers ascending starting at 1', () => {
    const cap = makeCapture()
    const p1 = upsertPin({ captureId: cap.id, body: 'first' })
    const p2 = upsertPin({ captureId: cap.id, body: 'second' })
    const p3 = upsertPin({ captureId: cap.id, body: 'third' })
    expect(p1.number).toBe(1)
    expect(p2.number).toBe(2)
    expect(p3.number).toBe(3)
  })

  it('keeps pin numbers stable after delete (gaps allowed)', () => {
    const cap = makeCapture()
    upsertPin({ captureId: cap.id, body: 'a' })
    const p2 = upsertPin({ captureId: cap.id, body: 'b' })
    upsertPin({ captureId: cap.id, body: 'c' })
    deletePin(p2.id)
    const p4 = upsertPin({ captureId: cap.id, body: 'd' })
    expect(p4.number).toBe(4)
    const numbers = getAnnotations(cap.id)
      .pins.map((p) => p.number)
      .sort((a, b) => a - b)
    expect(numbers).toEqual([1, 3, 4])
  })

  it('updates an existing pin body when id is provided', () => {
    const cap = makeCapture()
    const p = upsertPin({ captureId: cap.id, body: 'original' })
    const updated = upsertPin({ captureId: cap.id, id: p.id, body: 'updated' })
    expect(updated.id).toBe(p.id)
    expect(updated.number).toBe(p.number)
    expect(updated.body).toBe('updated')
  })

  it('inserts a new pin when id is provided but does not exist', () => {
    const cap = makeCapture()
    const created = upsertPin({ captureId: cap.id, id: 'caller-supplied-id', body: 'fresh' })
    expect(created.id).toBe('caller-supplied-id')
    expect(created.number).toBe(1)
    expect(created.body).toBe('fresh')
  })

  it('scopes pin numbering per capture', () => {
    const cap1 = makeCapture()
    const cap2 = makeCapture()
    const a = upsertPin({ captureId: cap1.id, body: 'cap1-a' })
    const b = upsertPin({ captureId: cap2.id, body: 'cap2-a' })
    expect(a.number).toBe(1)
    expect(b.number).toBe(1)
  })

  it('cascades pin deletion when capture is deleted', () => {
    const cap = makeCapture()
    upsertPin({ captureId: cap.id, body: 'x' })
    deleteCapture(cap.id)
    expect(getAnnotations(cap.id).pins).toEqual([])
  })

  // No key checks these columns since v41 (#1877); the writers do, with the
  // error the key raised, so the IPC layer still answers "Referenced record
  // does not exist".
  it('refuses a live annotation, pin or tag application on a Capture this database does not hold, as the foreign key did', () => {
    const cap = makeCapture()
    deleteCapture(cap.id)
    // As a Shared Case's deletion records it (rowsOnDeletedCapture.test.ts).
    getDb()
      .prepare('INSERT INTO deleted_captures (id, case_id) VALUES (?, ?)')
      .run(cap.id, cap.caseId)
    const tag = createTag({ name: 'Evidence' })
    for (const captureId of ['no-such-capture', cap.id]) {
      const writes = [
        () => saveAnnotations({ captureId, shapes: [], imageWidth: 1, imageHeight: 1 }),
        () => upsertPin({ captureId, body: 'x' }),
        () => addTagToCapture({ captureId, tagId: tag.id })
      ]
      for (const write of writes) {
        expect(write).toThrow(/FOREIGN KEY constraint failed/)
        try {
          write()
        } catch (err) {
          expect((err as { code?: string }).code).toBe('SQLITE_CONSTRAINT_FOREIGNKEY')
        }
      }
    }
    for (const table of ['annotations', 'annotation_pins', 'exhibit_tags']) {
      expect(getDb().prepare(`SELECT * FROM ${table}`).all(), table).toEqual([])
    }
  })
})
