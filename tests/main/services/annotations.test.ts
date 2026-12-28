import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { mkdtempSync, rmSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { initDatabase, closeDatabase, getDb } from '@main/services/db/core'
import { createCase } from '@main/services/db/caseRepo'
import { insertCapture, deleteCapture } from '@main/services/db/captureRepo'
import {
  emptyDeletedPinText,
  emptyUnsharedDeletedPinText,
  getAnnotations,
  saveAnnotations,
  deleteAnnotations,
  upsertPin,
  deletePin,
  restorePin,
  collectAnnotationPinsForCase
} from '@main/services/annotations'
import { readRow } from '@main/services/db/workingRowRepo'
import { toWireRows, verifyWireRow } from '@main/services/sharing/workingRows'
import { getPublicKeyPem } from '@main/services/signingKey'
import { addTagToCapture, createTag } from '@main/services/db/tagRepo'
import { listCaseMembers, upsertCaseMember } from '@main/services/db/caseMemberRepo'
import {
  getInstallationId,
  initInstallationId,
  resetInstallationId
} from '@main/services/installationId'
import { hueFor } from '@shared/memberHues'
import type { AnnotationShape } from '@shared/types'
import { initStorage } from '@main/services/storage'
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

  it.each([
    ...Object.entries(STORED_SHAPES_JSON),
    [
      'label',
      '{"kind":"label","id":"l","x":2,"y":3,"text":"WW WW","color":"#ef4444","size":"S","wrapWidth":60}'
    ],
    ['draw', '{"kind":"draw","id":"d","points":[1,3,4,0,6,8],"stroke":"#a855f7","strokeWidth":4}'],
    ['all five', STORED_LAYER_JSON.slice(1, -1)]
  ])('loads and saves a stored layer of kind %s without changing its text', (_kind, shapeJson) => {
    const cap = makeCapture()
    storeLayer(cap.id, `[${shapeJson}]`)
    const { shapes } = getAnnotations(cap.id).annotations!
    expect(shapes).toEqual(JSON.parse(`[${shapeJson}]`))
    saveAnnotations({ captureId: cap.id, shapes, imageWidth: 48, imageHeight: 36 })
    expect(storedText()).toEqual([`[${shapeJson}]`])
  })

  const UNKNOWN_KIND_LAYER =
    '[{"kind":"redact","id":"r","x":1,"y":1,"w":9,"h":9,"mode":"solid"}, {"kind":"text","id":"t","text":"Aa"}]'
  const RECT = JSON.parse(STORED_SHAPES_JSON.rect) as AnnotationShape
  const save = (captureId: string, shapes: unknown[]) =>
    saveAnnotations({
      captureId,
      shapes: shapes as AnnotationShape[],
      imageWidth: 48,
      imageHeight: 36
    })

  it.each([
    ['a kind this version does not know', { kind: 'nonsense', id: 'n' }, /kind "nonsense"/],
    [
      'a known kind missing a field',
      { ...RECT, w: undefined },
      /"w" of an annotation of kind "rect"/
    ],
    [
      'a number JSON would store as null',
      { ...RECT, x: NaN },
      /"x" of an annotation of kind "rect"/
    ],
    ['an infinite number', { ...RECT, h: Infinity }, /"h" of an annotation of kind "rect"/]
  ])('refuses to save a layer holding %s, and stores nothing', (_case, shape, message) => {
    const cap = makeCapture()
    expect(() => save(cap.id, [RECT, shape])).toThrow(message)
    expect(storedText()).toEqual([])
  })

  it('saves a key it does not know on a known kind as it came', () => {
    const cap = makeCapture()
    save(cap.id, [{ ...RECT, later: true }])
    expect(storedText()).toEqual([JSON.stringify([{ ...RECT, later: true }])])
  })

  it('opens a stored layer holding an unknown kind, and changes nothing by it', () => {
    const cap = makeCapture()
    storeLayer(cap.id, UNKNOWN_KIND_LAYER)
    expect(getAnnotations(cap.id).annotations?.shapes).toEqual(JSON.parse(UNKNOWN_KIND_LAYER))
    expect(storedText()).toEqual([UNKNOWN_KIND_LAYER])
  })

  it.each([
    ['a kind this version does not know', UNKNOWN_KIND_LAYER, /kind "text"/],
    [
      'a known kind it cannot read',
      '[{"kind":"redact","id":"r"}]',
      /"x" of an annotation of kind "redact"/
    ],
    ['text that does not parse', '[{"kind":"redact"', /cannot read/],
    ['no list of annotations', 'null', /cannot read/],
    ['an empty string for a list', '""', /cannot read/]
  ])('never overwrites its own stored layer holding %s', (_case, stored, message) => {
    const cap = makeCapture()
    storeLayer(cap.id, stored)
    const before = getDb().prepare('SELECT * FROM annotations').all()
    expect(() => save(cap.id, [RECT])).toThrow(message)
    expect(() => save(cap.id, [])).toThrow(message)
    expect(getDb().prepare('SELECT * FROM annotations').all()).toEqual(before)
  })

  it('saves over a layer the Operator deleted, whatever kinds it held', () => {
    const cap = makeCapture()
    storeLayer(cap.id, UNKNOWN_KIND_LAYER)
    // As deleteAnnotations leaves the row in a Shared Case.
    getDb().prepare("UPDATE annotations SET deleted_at = '2026-05-02T00:00:00.000Z'").run()
    save(cap.id, [RECT])
    expect(getAnnotations(cap.id).annotations?.shapes).toEqual([RECT])
  })

  it("saves its own layer beside another member's that holds an unknown kind", () => {
    const cap = makeCapture()
    storeLayer(cap.id, UNKNOWN_KIND_LAYER)
    getDb().prepare("UPDATE annotations SET author_installation_id = 'remote'").run()
    save(cap.id, [RECT])
    expect(storedText().sort()).toEqual([UNKNOWN_KIND_LAYER, JSON.stringify([RECT])].sort())
  })

  // A known answer for the pin notes of #2540: a pin an earlier release wrote has its text in its
  // own row and no Note, and that text is what the pin shows.
  it('reads the text of a pin an earlier release wrote, which has no Note', () => {
    const cap = makeCapture()
    getDb()
      .prepare(
        `INSERT INTO annotation_pins (id, capture_id, number, body, created_at, updated_at)
         VALUES ('older-pin', ?, 1, 'Older text', '2026-11-01T00:00:00.000Z', '2026-11-01T00:00:00.000Z')`
      )
      .run(cap.id)
    expect(getAnnotations(cap.id).pins.map((p) => [p.id, p.number, p.body])).toEqual([
      ['older-pin', 1, 'Older text']
    ])
  })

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

  // #2542: a layer's pins take its author's member color, by the Members screen's rule.
  describe("the hue of a layer's author", () => {
    let dir: string
    beforeEach(() => {
      dir = mkdtempSync(join(tmpdir(), 'birdbrain-author-hue-'))
      resetInstallationId()
      initInstallationId(dir)
    })
    afterEach(() => {
      resetInstallationId()
      rmSync(dir, { recursive: true, force: true })
    })

    // A Case whose Owner is the first installation named; the others joined in that order.
    function captureSharedBy(...installationIds: string[]) {
      const cap = makeCapture()
      for (const [index, installationId] of installationIds.entries()) {
        upsertCaseMember({
          caseId: cap.caseId,
          installationId,
          publicKeyPem: `key-${installationId}`,
          memberCode: installationId === getInstallationId() ? 'OW' : installationId,
          operatorName: installationId,
          nodeId: `node-${installationId}`,
          role: index === 0 ? 'owner' : 'member',
          addedAtIndex: index,
          revokedAtIndex: null
        })
      }
      return cap
    }

    const sharedCapture = () => captureSharedBy(getInstallationId(), 'A', 'B')

    function storeAuthorLayer(captureId: string, author: string) {
      storeLayer(captureId, JSON.stringify([RECT]))
      getDb().prepare('UPDATE annotations SET author_installation_id = ?').run(author)
    }

    it("gives this installation's layer the accent", () => {
      const cap = sharedCapture()
      expect(save(cap.id, [RECT]).authorHue).toBe('accent')
      expect(getAnnotations(cap.id).annotations?.authorHue).toBe('accent')
    })

    it.each([
      ['A', 1],
      ['B', 2],
      ['an installation off the roster', 3]
    ] as const)("gives %s's layer hue %s, as the Members screen does", (author, hue) => {
      const cap = sharedCapture()
      storeAuthorLayer(cap.id, author)
      expect(getAnnotations(cap.id).annotations?.authorHue).toBe(hue)
      expect(hue).toBe(hueFor(listCaseMembers(cap.caseId), getInstallationId(), author))
    })

    // #2375: with four members besides the Owner, the Owner had the hue of the first.
    it.each([
      ['the Owner', 'O', 2],
      ['the first member', 'A', 1]
    ] as const)("on the second member's copy, gives %s's layer its own hue", (_, author, hue) => {
      const cap = captureSharedBy('O', 'A', getInstallationId(), 'B', 'C')
      storeAuthorLayer(cap.id, author)
      expect(getAnnotations(cap.id).annotations?.authorHue).toBe(hue)
    })

    it("gives another member's layer its roster hue with no installation id loaded", () => {
      const cap = sharedCapture()
      storeAuthorLayer(cap.id, 'B')
      resetInstallationId()
      expect(getAnnotations(cap.id).annotations).toMatchObject({ shapes: [RECT], authorHue: 2 })
    })
  })

  // Known answers for #2538: a Shared Case already keeps a deleted pin's record, so its number is
  // retired and the same id brings it back. A Case nobody shared is to behave the same.
  describe('a deleted pin in a Shared Case', () => {
    let dir: string
    beforeEach(() => {
      dir = mkdtempSync(join(tmpdir(), 'birdbrain-deleted-pin-'))
      initStorage(join(dir, 'captures'))
      resetInstallationId()
      initInstallationId(dir)
    })
    afterEach(() => {
      resetInstallationId()
      rmSync(dir, { recursive: true, force: true })
    })

    function sharedCapture() {
      const cap = makeCapture()
      getDb()
        .prepare("UPDATE cases SET shared_at = '2026-10-01T00:00:00.000Z' WHERE id = ?")
        .run(cap.caseId)
      return cap
    }

    it('retires its number: deleting pin 2 and adding a pin gives 3', () => {
      const cap = sharedCapture()
      upsertPin({ captureId: cap.id, body: 'one' })
      const second = upsertPin({ captureId: cap.id, body: 'two' })
      deletePin(second.id)
      expect(getAnnotations(cap.id).pins.map((p) => p.number)).toEqual([1])
      expect(upsertPin({ captureId: cap.id, body: 'three' }).number).toBe(3)
    })

    it('keeps the record, marked deleted, with its note', () => {
      const cap = sharedCapture()
      const pin = upsertPin({ captureId: cap.id, body: 'The note' })
      deletePin(pin.id)
      expect(
        getDb()
          .prepare('SELECT number, body, deleted_at IS NOT NULL AS gone FROM annotation_pins')
          .all()
      ).toEqual([{ number: 1, body: 'The note', gone: 1 }])
    })

    it('comes back with its number and note when its id is written again', () => {
      const cap = sharedCapture()
      upsertPin({ captureId: cap.id, body: 'one' })
      const second = upsertPin({ captureId: cap.id, body: 'two' })
      deletePin(second.id)
      const back = upsertPin({ captureId: cap.id, id: second.id, body: 'two' })
      expect(back).toMatchObject({ id: second.id, number: 2, body: 'two' })
      expect(getAnnotations(cap.id).pins.map((p) => [p.number, p.body])).toEqual([
        [1, 'one'],
        [2, 'two']
      ])
    })
  })

  // #2538: a Case nobody shared keeps the record of a deleted pin too, so its number is never
  // reused and Undo brings the same pin back.
  describe('a deleted pin in a Case nobody shared', () => {
    let dir: string
    beforeEach(() => {
      dir = mkdtempSync(join(tmpdir(), 'birdbrain-deleted-pin-'))
      initStorage(join(dir, 'captures'))
      resetInstallationId()
      initInstallationId(dir)
    })
    afterEach(() => {
      resetInstallationId()
      rmSync(dir, { recursive: true, force: true })
    })

    const record = () =>
      getDb()
        .prepare(
          'SELECT number, body, deleted_at IS NOT NULL AS gone FROM annotation_pins ORDER BY number'
        )
        .all()

    it('retires its number: deleting pin 2 and adding a pin gives 3', () => {
      const cap = makeCapture()
      upsertPin({ captureId: cap.id, body: 'one' })
      const second = upsertPin({ captureId: cap.id, body: 'two' })
      deletePin(second.id)
      expect(getAnnotations(cap.id).pins.map((p) => p.number)).toEqual([1])
      expect(upsertPin({ captureId: cap.id, body: 'three' }).number).toBe(3)
    })

    it('keeps the record, marked deleted, with its note', () => {
      const cap = makeCapture()
      const pin = upsertPin({ captureId: cap.id, body: 'The note' })
      deletePin(pin.id)
      expect(record()).toEqual([{ number: 1, body: 'The note', gone: 1 }])
    })

    it('restores the same pin with its number and note', () => {
      const cap = makeCapture()
      upsertPin({ captureId: cap.id, body: 'one' })
      const second = upsertPin({ captureId: cap.id, body: 'two' })
      deletePin(second.id)
      expect(restorePin(second.id)).toMatchObject({ id: second.id, number: 2, body: 'two' })
      expect(getAnnotations(cap.id).pins.map((p) => [p.number, p.body])).toEqual([
        [1, 'one'],
        [2, 'two']
      ])
      expect(record()).toEqual([
        { number: 1, body: 'one', gone: 0 },
        { number: 2, body: 'two', gone: 0 }
      ])
    })

    it('restores a pin that was never deleted as it is', () => {
      const cap = makeCapture()
      const pin = upsertPin({ captureId: cap.id, body: 'kept' })
      expect(restorePin(pin.id)).toEqual(pin)
    })

    it('refuses to restore a pin it does not hold, or one of another member', () => {
      const cap = makeCapture()
      expect(() => restorePin('no-such-pin')).toThrow('Pin no-such-pin is not held')
      const pin = upsertPin({ captureId: cap.id, body: 'theirs' })
      getDb().prepare("UPDATE annotation_pins SET author_installation_id = 'remote'").run()
      expect(() => restorePin(pin.id)).toThrow(`Pin ${pin.id} is not held`)
    })

    it("leaves a deleted pin, and another member's pin, as they are when asked to delete them", () => {
      const cap = makeCapture()
      const pin = upsertPin({ captureId: cap.id, body: 'one' })
      deletePin(pin.id)
      const once = getDb().prepare('SELECT * FROM annotation_pins').get()
      deletePin(pin.id)
      expect(getDb().prepare('SELECT * FROM annotation_pins').get()).toEqual(once)
      const theirs = upsertPin({ captureId: cap.id, body: 'theirs' })
      getDb()
        .prepare("UPDATE annotation_pins SET author_installation_id = 'remote' WHERE id = ?")
        .run(theirs.id)
      deletePin(theirs.id)
      expect(
        getDb().prepare('SELECT deleted_at FROM annotation_pins WHERE id = ?').get(theirs.id)
      ).toEqual({ deleted_at: null })
    })

    it("lists the numbers of this Capture's deleted pins, and no note", () => {
      const cap = makeCapture()
      const other = makeCapture()
      const pins = ['one', 'two', 'three', 'four'].map((body) =>
        upsertPin({ captureId: cap.id, body })
      )
      deletePin(pins[2].id)
      deletePin(pins[0].id)
      deletePin(upsertPin({ captureId: other.id, body: 'elsewhere' }).id)
      const theirs = upsertPin({ captureId: cap.id, body: 'theirs' })
      getDb()
        .prepare(
          "UPDATE annotation_pins SET author_installation_id = 'remote', deleted_at = 'then' WHERE id = ?"
        )
        .run(theirs.id)

      const bundle = getAnnotations(cap.id)
      expect(bundle.deletedPins).toEqual([1, 3])
      expect(bundle.pins.map((p) => p.number)).toEqual([2, 4])
      expect(getAnnotations(other.id).deletedPins).toEqual([1])

      restorePin(pins[2].id)
      expect(getAnnotations(cap.id).deletedPins).toEqual([1])
    })

    it('removes the record for good when its Capture is deleted', () => {
      const cap = makeCapture()
      const pin = upsertPin({ captureId: cap.id, body: 'gone' })
      deletePin(pin.id)
      deleteCapture(cap.id)
      expect(record()).toEqual([])
    })
  })

  // Known answers for the storage design's rule that deleted text must not travel (#2538): what
  // that rule leaves as it is. A live pin's note, and a Shared Case's deleted pin with its note.
  describe('pin text the deleted-text rule leaves alone', () => {
    let dir: string
    beforeEach(() => {
      dir = mkdtempSync(join(tmpdir(), 'birdbrain-pin-text-'))
      initStorage(join(dir, 'captures'))
      resetInstallationId()
      initInstallationId(dir)
    })
    afterEach(() => {
      resetInstallationId()
      rmSync(dir, { recursive: true, force: true })
    })

    const verifies = (id: string): boolean => {
      const [wire] = toWireRows([readRow('annotation_pins', { id }, null)!], getInstallationId())
      return wire !== undefined && verifyWireRow(wire, getPublicKeyPem())
    }
    const archived = (caseId: string) =>
      collectAnnotationPinsForCase(caseId).map((p) => [p.number, p.body, p.deleted_at !== null])

    it("a Case Archive carries a live pin's note, and a Shared Case's deleted pin with its note", () => {
      const cap = makeCapture()
      const live = upsertPin({ captureId: cap.id, body: 'live' })
      const shared = makeCapture()
      getDb()
        .prepare("UPDATE cases SET shared_at = '2026-10-01T00:00:00.000Z' WHERE id = ?")
        .run(shared.caseId)
      const gone = upsertPin({ captureId: shared.id, body: 'deleted after the share' })
      deletePin(gone.id)

      expect(archived(cap.caseId)).toEqual([[1, 'live', false]])
      expect(archived(shared.caseId)).toEqual([[1, 'deleted after the share', true]])
      expect([verifies(live.id), verifies(gone.id)]).toEqual([true, true])
    })
  })

  // The storage design's rule that deleted text must not travel (#2538): in a Case nobody shared,
  // this installation's deleted pin keeps its note for the sitting only.
  describe('the note of a deleted pin in a Case nobody shared', () => {
    let dir: string
    beforeEach(() => {
      dir = mkdtempSync(join(tmpdir(), 'birdbrain-deleted-text-'))
      initStorage(join(dir, 'captures'))
      resetInstallationId()
      initInstallationId(dir)
    })
    afterEach(() => {
      resetInstallationId()
      rmSync(dir, { recursive: true, force: true })
    })

    const verifies = (id: string): boolean => {
      const [wire] = toWireRows([readRow('annotation_pins', { id }, null)!], getInstallationId())
      return wire !== undefined && verifyWireRow(wire, getPublicKeyPem())
    }
    const held = (id: string) =>
      getDb()
        .prepare('SELECT body, deleted_at IS NOT NULL AS gone FROM annotation_pins WHERE id = ?')
        .get(id)
    const sharedCapture = () => {
      const cap = makeCapture()
      getDb()
        .prepare("UPDATE cases SET shared_at = '2026-10-01T00:00:00.000Z' WHERE id = ?")
        .run(cap.caseId)
      return cap
    }

    it('comes back with Undo within the sitting, and the startup step empties it, signed again', () => {
      const cap = makeCapture()
      const pin = upsertPin({ captureId: cap.id, body: 'Deleted note' })
      deletePin(pin.id)
      expect(restorePin(pin.id).body).toBe('Deleted note')
      deletePin(pin.id)

      expect(emptyUnsharedDeletedPinText()).toBe(1)
      expect(held(pin.id)).toEqual({ body: '', gone: 1 })
      expect(verifies(pin.id)).toBe(true)
      expect(getAnnotations(cap.id).deletedPins).toEqual([1])
      expect(upsertPin({ captureId: cap.id, body: 'next' }).number).toBe(2)
      // Run again, it finds nothing to empty.
      expect(emptyUnsharedDeletedPinText()).toBe(0)
    })

    it("leaves a live pin, another member's pin and a Shared Case's deleted pin as they are", () => {
      const cap = makeCapture()
      const live = upsertPin({ captureId: cap.id, body: 'live' })
      const theirs = upsertPin({ captureId: cap.id, body: 'theirs' })
      getDb()
        .prepare(
          "UPDATE annotation_pins SET author_installation_id = 'remote', deleted_at = '2026-10-02T00:00:00.000Z' WHERE id = ?"
        )
        .run(theirs.id)
      const shared = sharedCapture()
      const after = upsertPin({ captureId: shared.id, body: 'deleted after the share' })
      deletePin(after.id)

      expect(emptyUnsharedDeletedPinText()).toBe(0)
      expect([held(live.id), held(theirs.id), held(after.id)]).toEqual([
        { body: 'live', gone: 0 },
        { body: 'theirs', gone: 1 },
        { body: 'deleted after the share', gone: 1 }
      ])
    })

    it('keeps the signature a row had that did not verify', () => {
      const cap = makeCapture()
      const pin = upsertPin({ captureId: cap.id, body: 'imported' })
      deletePin(pin.id)
      getDb()
        .prepare("UPDATE annotation_pins SET row_signature = 'c3RhbGU=' WHERE id = ?")
        .run(pin.id)
      expect(emptyDeletedPinText(cap.caseId)).toBe(1)
      expect(
        getDb().prepare('SELECT body, row_signature FROM annotation_pins WHERE id = ?').get(pin.id)
      ).toEqual({ body: '', row_signature: 'c3RhbGU=' })
    })

    it('goes into a Case Archive empty, the record still there', () => {
      const cap = makeCapture()
      upsertPin({ captureId: cap.id, body: 'one' })
      const gone = upsertPin({ captureId: cap.id, body: 'Deleted note' })
      deletePin(gone.id)
      expect(
        collectAnnotationPinsForCase(cap.caseId).map((p) => [
          p.number,
          p.body,
          p.deleted_at !== null
        ])
      ).toEqual([
        [1, 'one', false],
        [2, '', true]
      ])
      // The archive leaves the held record as it is, for Undo within the sitting.
      expect(held(gone.id)).toEqual({ body: 'Deleted note', gone: 1 })
    })
  })
})
