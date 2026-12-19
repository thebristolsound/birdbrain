import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { createHash } from 'crypto'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs'
import { join } from 'path'
import { tmpdir } from 'os'
import { ensureCaseDir, initStorage } from '@main/services/storage'
import { closeDatabase, getDb, initDatabase } from '@main/services/db/core'
import { createCase, deleteCase } from '@main/services/db/caseRepo'
import { insertCapture } from '@main/services/db/captureRepo'
import { getExhibit } from '@main/services/db/exhibitRepo'
import { commitStagedFiles, uploadToStaging } from '@main/services/staging'
import { verifyExhibit } from '@main/services/exhibits'
import { initManifest } from '@main/services/manifest'
import {
  getInstallationId,
  initInstallationId,
  resetInstallationId
} from '@main/services/installationId'
import { initSettings, updateSettings } from '@main/services/settings'
import {
  collectExhibitAnnotationPinsForCase,
  deleteAnnotationsOf,
  deletePinOf,
  emptyDeletedPinText,
  emptyUnsharedDeletedPinText,
  getAnnotations,
  getAnnotationsOf,
  restorePinOf,
  saveAnnotationsOf,
  upsertPinOf,
  writeOwnPinNotes
} from '@main/services/annotations'
import { listRecentActivity } from '@main/services/db/activityRepo'
import {
  deleteNote,
  listNotes,
  searchNotes,
  searchPinNotes,
  updateNote
} from '@main/services/db/noteRepo'
import { isSyncedTable, isTableSyncedTable, readRow } from '@main/services/db/workingRowRepo'
import { toWireRows, verifyWireRow } from '@main/services/sharing/workingRows'
import { getPublicKeyPem } from '@main/services/signingKey'
import type { AnnotationShape, Exhibit } from '@shared/types'

// Annotations on an image Exhibit (#2552) are kept in tables of their own, beside the file and
// never in it. The `annotations:*` channels name a Capture or an image Exhibit by id; these
// tests drive the same dispatchers the handlers call.

const PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==',
  'base64'
)
const PNG_SHA256 = '6b7fa434f92a8b80aab02d9bf1a12e49ffcae424e4013a1c4f68b67e3d2bbcd0'
const PDF = Buffer.concat([Buffer.from('%PDF-1.4\n'), Buffer.alloc(40)])

const ARROW: AnnotationShape = {
  kind: 'arrow',
  id: 's1',
  x1: 1,
  y1: 2,
  x2: 30,
  y2: 40,
  stroke: '#facc15',
  strokeWidth: 2
} as AnnotationShape

describe('annotations on an image Exhibit (#2552)', () => {
  let tempDir: string
  let storageRoot: string
  let uploads: string
  let caseId: string

  async function commit(name: string, bytes: Buffer): Promise<Exhibit> {
    const source = join(uploads, name)
    writeFileSync(source, bytes)
    const [row] = await uploadToStaging(caseId, [source])
    const { outcomes } = await commitStagedFiles(caseId, [row.id])
    const [outcome] = outcomes
    if (outcome.status !== 'committed') throw new Error(`not committed: ${outcome.status}`)
    return getExhibit(outcome.exhibitId)!
  }

  const digestOf = (exhibit: Exhibit): string =>
    createHash('sha256')
      .update(readFileSync(join(storageRoot, exhibit.path!)))
      .digest('hex')

  beforeEach(async () => {
    tempDir = mkdtempSync(join(tmpdir(), 'birdbrain-exhibit-annotations-'))
    storageRoot = join(tempDir, 'captures')
    uploads = join(tempDir, 'uploads')
    mkdirSync(uploads)
    initStorage(storageRoot)
    await initDatabase(':memory:')
    initSettings(tempDir)
    updateSettings({ operatorName: 'Test Operator' })
    resetInstallationId()
    initInstallationId(tempDir)
    caseId = createCase({ name: 'Images' }).id
    ensureCaseDir(caseId)
    initManifest(join(storageRoot, caseId))
  })

  afterEach(() => {
    closeDatabase()
    resetInstallationId()
    rmSync(tempDir, { recursive: true, force: true })
  })

  it('saves and loads a layer in image pixels, and leaves the file, digest and verification as they were', async () => {
    const exhibit = await commit('pier.png', PNG)
    expect(await verifyExhibit(caseId, exhibit.id)).toMatchObject({ status: 'verified' })

    saveAnnotationsOf({ captureId: exhibit.id, shapes: [ARROW], imageWidth: 1, imageHeight: 1 })
    upsertPinOf({ captureId: exhibit.id, body: 'Moored' })

    const { annotations, pins } = getAnnotationsOf(exhibit.id, storageRoot)
    expect(annotations).toMatchObject({
      captureId: exhibit.id,
      shapes: [ARROW],
      imageWidth: 1,
      imageHeight: 1
    })
    expect(pins.map(({ number, body }) => [number, body])).toEqual([[1, 'Moored']])
    expect(getDb().prepare('SELECT COUNT(*) FROM annotations').pluck().get()).toBe(0)
    expect(digestOf(exhibit)).toBe(PNG_SHA256)
    expect(getExhibit(exhibit.id)?.contentHash).toBe(PNG_SHA256)
    expect(await verifyExhibit(caseId, exhibit.id)).toMatchObject({ status: 'verified' })
  })

  it('saves and loads a text label and a freehand stroke, and refuses malformed ones', async () => {
    const { id } = await commit('pier.png', PNG)
    const shapes: AnnotationShape[] = [
      { kind: 'label', id: 'l', x: 2, y: 3, text: 'Gate 4', color: '#ef4444', size: 'S' },
      { kind: 'draw', id: 'd', points: [1, 3, 4, 0, 6, 8], stroke: '#a855f7', strokeWidth: 4 }
    ]
    const save = (next: AnnotationShape[]) =>
      saveAnnotationsOf({ captureId: id, shapes: next, imageWidth: 9, imageHeight: 9 })
    save(shapes)
    expect(getAnnotationsOf(id, storageRoot).annotations?.shapes).toEqual(shapes)
    expect(() => save([{ ...shapes[0], text: ' ' } as AnnotationShape])).toThrow(/"label"/)
    expect(() => save([{ ...shapes[1], points: [1, 3] } as AnnotationShape])).toThrow(/"draw"/)
    expect(getAnnotationsOf(id, storageRoot).annotations?.shapes).toEqual(shapes)
  })

  it('numbers pins from 1 on each image, keeps gaps after a delete, and edits a pin in place', async () => {
    const first = await commit('a.png', PNG)
    const second = await commit('b.png', Buffer.concat([PNG, Buffer.from([0])]))
    const one = upsertPinOf({ captureId: first.id, body: 'One' })
    const two = upsertPinOf({ captureId: first.id, body: 'Two' })
    upsertPinOf({ captureId: second.id, body: 'Other image' })
    deletePinOf(one.id, first.id)
    upsertPinOf({ captureId: first.id, id: two.id, body: 'Two, edited' })
    const three = upsertPinOf({ captureId: first.id, body: 'Three' })

    expect(
      getAnnotationsOf(first.id, storageRoot).pins.map(({ number, body }) => [number, body])
    ).toEqual([
      [2, 'Two, edited'],
      [3, 'Three']
    ])
    expect(three.number).toBe(3)
    expect(getAnnotationsOf(second.id, storageRoot).pins.map(({ number }) => number)).toEqual([1])
  })

  // A layer a member sent can draw a pin of another Capture or image, which the editor then offers
  // to edit and delete.
  it.each(['a Capture', 'an image'])(
    'edits, deletes and restores no pin of %s through another that draws it',
    async (surface) => {
      const capture = (title: string): string =>
        insertCapture({
          caseId,
          url: `https://example.com/${title}`,
          title,
          hash: 'a'.repeat(64),
          timestamp: '2026-12-18T00:00:00.000Z'
        }).id
      const holder = surface === 'a Capture' ? capture('held') : (await commit('held.png', PNG)).id
      const others = [
        capture('other'),
        (await commit('other.png', Buffer.concat([PNG, Buffer.from([0])]))).id
      ]
      const pin = upsertPinOf({ captureId: holder, body: 'Held' })
      for (const other of others) {
        expect(() => upsertPinOf({ captureId: other, id: pin.id, body: 'Edited' })).toThrow(
          `Pin ${pin.id} is `
        )
        deletePinOf(pin.id, other)
        expect(getAnnotationsOf(holder, storageRoot).pins).toEqual([pin])
        deletePinOf(pin.id, holder)
        expect(() => restorePinOf(pin.id, other)).toThrow(`Pin ${pin.id} is not held on ${other}`)
        expect(getAnnotationsOf(holder, storageRoot).pins).toEqual([])
        restorePinOf(pin.id, holder)
        expect(getAnnotationsOf(holder, storageRoot).pins).toMatchObject([
          { id: pin.id, body: 'Held' }
        ])
        expect(getAnnotationsOf(other, storageRoot).pins).toEqual([])
      }
    }
  )

  // As on a Capture, deleting the layer leaves the pins, which are deleted one by one.
  it('deletes the layer and leaves its pins', async () => {
    const exhibit = await commit('pier.png', PNG)
    saveAnnotationsOf({ captureId: exhibit.id, shapes: [ARROW], imageWidth: 1, imageHeight: 1 })
    upsertPinOf({ captureId: exhibit.id, body: 'Moored' })
    deleteAnnotationsOf(exhibit.id)
    const { annotations, pins } = getAnnotationsOf(exhibit.id, storageRoot)
    expect(annotations).toBeNull()
    expect(pins.map(({ body }) => body)).toEqual(['Moored'])
  })

  it('refuses a layer or pin on a document Exhibit', async () => {
    const document = await commit('statement.pdf', PDF)
    expect(document.kind).not.toBe('image')
    const save = () =>
      saveAnnotationsOf({ captureId: document.id, shapes: [], imageWidth: 1, imageHeight: 1 })
    expect(save).toThrow(/is not an image/)
    expect(() => upsertPinOf({ captureId: document.id, body: 'x' })).toThrow(/is not an image/)
    expect(getDb().prepare('SELECT COUNT(*) FROM exhibit_annotations').pluck().get()).toBe(0)
    expect(getDb().prepare('SELECT COUNT(*) FROM exhibit_annotation_pins').pluck().get()).toBe(0)
  })

  // A Redaction there would hide nothing until the report prints image Exhibits (#2526, answered
  // question 6), and a Capture still takes one.
  it('refuses a Redaction on an image, and keeps the layer stored before it', async () => {
    const exhibit = await commit('pier.png', PNG)
    saveAnnotationsOf({ captureId: exhibit.id, shapes: [ARROW], imageWidth: 1, imageHeight: 1 })
    const redaction = { kind: 'redact', id: 'r1', x: 0, y: 0, w: 1, h: 1, mode: 'solid' } as const
    expect(() =>
      saveAnnotationsOf({
        captureId: exhibit.id,
        shapes: [ARROW, redaction],
        imageWidth: 1,
        imageHeight: 1
      })
    ).toThrow(/takes no Redaction/)
    expect(getAnnotationsOf(exhibit.id, storageRoot).annotations?.shapes).toEqual([ARROW])

    const capture = insertCapture({
      caseId,
      url: 'https://example.com',
      title: 'Page',
      hash: 'b'.repeat(64),
      timestamp: '2026-12-18T00:00:00.000Z'
    })
    saveAnnotationsOf({ captureId: capture.id, shapes: [redaction], imageWidth: 8, imageHeight: 6 })
    expect(getAnnotations(capture.id).annotations?.shapes).toEqual([redaction])
  })

  it('keeps a Capture layer in the Capture tables, as before', () => {
    const capture = insertCapture({
      caseId,
      url: 'https://example.com',
      title: 'Page',
      hash: 'a'.repeat(64),
      timestamp: '2026-12-18T00:00:00.000Z'
    })
    saveAnnotationsOf({ captureId: capture.id, shapes: [ARROW], imageWidth: 8, imageHeight: 6 })
    upsertPinOf({ captureId: capture.id, body: 'On the page' })
    expect(getAnnotations(capture.id).annotations?.shapes).toEqual([ARROW])
    expect(getAnnotations(capture.id).pins.map(({ body }) => body)).toEqual(['On the page'])
    expect(getDb().prepare('SELECT COUNT(*) FROM exhibit_annotations').pluck().get()).toBe(0)
    expect(getDb().prepare('SELECT COUNT(*) FROM exhibit_annotation_pins').pluck().get()).toBe(0)
  })

  // #2546 and #2547 name a Capture in every criterion, so an image Exhibit reads and stores what it
  // did before them: one layer, this installation's once it has one, an empty one included.
  it('reads one layer on an image and stores an empty one, where a Capture reads every author', async () => {
    const exhibit = await commit('pier.png', PNG)
    const captureId = insertCapture({
      caseId,
      url: 'https://example.com',
      title: 'Page',
      hash: 'a'.repeat(64),
      timestamp: '2026-12-18T00:00:00.000Z'
    }).id
    const theirs = { ...ARROW, id: 'theirs' }
    for (const [table, column, id] of [
      ['annotations', 'capture_id', captureId],
      ['exhibit_annotations', 'exhibit_id', exhibit.id]
    ]) {
      getDb()
        .prepare(
          `INSERT INTO ${table} (${column}, schema_version, shapes_json, image_width, image_height,
             updated_at, author_installation_id, version)
           VALUES (?, 1, ?, 1, 1, '2026-12-18T00:00:00.000Z', 'member-1', 1)`
        )
        .run(id, JSON.stringify([theirs]))
    }
    const read = (id: string) => getAnnotationsOf(id, storageRoot)
    const layer = (captureId: string, shapes: AnnotationShape[]) =>
      saveAnnotationsOf({ captureId, shapes, imageWidth: 1, imageHeight: 1 })

    expect(read(exhibit.id).annotations?.shapes).toEqual([theirs])
    expect(read(exhibit.id)).not.toHaveProperty('others')
    expect(read(captureId).annotations).toBeNull()
    expect(read(captureId).others?.map((o) => o.layer?.shapes)).toEqual([[theirs]])

    expect(layer(exhibit.id, [ARROW])?.shapes).toEqual([ARROW])
    expect(layer(exhibit.id, [])?.shapes).toEqual([])
    expect(read(exhibit.id).annotations?.shapes).toEqual([])
    expect(layer(captureId, [ARROW])?.shapes).toEqual([ARROW])
    expect(layer(captureId, [])).toBeNull()
    const stored = getDb()
      .prepare(
        "SELECT shapes_json FROM exhibit_annotations WHERE author_installation_id = 'member-1'"
      )
      .pluck()
      .get()
    expect(stored).toBe(JSON.stringify([theirs]))
  })

  it('refuses to write a pin under an id the other surface holds, both ways', async () => {
    const exhibit = await commit('pier.png', PNG)
    const captureId = insertCapture({
      caseId,
      url: 'https://example.com',
      title: 'Page',
      hash: 'a'.repeat(64),
      timestamp: '2026-12-18T00:00:00.000Z'
    }).id
    const onImage = upsertPinOf({ captureId: exhibit.id, body: 'Image' })
    const onCapture = upsertPinOf({ captureId, body: 'Capture' })

    expect(() => upsertPinOf({ captureId, id: onImage.id, body: 'x' })).toThrow(
      /held in exhibit_annotation_pins/
    )
    expect(() => upsertPinOf({ captureId: exhibit.id, id: onCapture.id, body: 'x' })).toThrow(
      /held in annotation_pins/
    )
    expect(getAnnotationsOf(captureId, storageRoot).pins.map(({ body }) => body)).toEqual([
      'Capture'
    ])
    expect(getAnnotationsOf(exhibit.id, storageRoot).pins.map(({ body }) => body)).toEqual([
      'Image'
    ])
  })

  it('removes the layer and pins of an image with its Case', async () => {
    const exhibit = await commit('pier.png', PNG)
    saveAnnotationsOf({ captureId: exhibit.id, shapes: [ARROW], imageWidth: 1, imageHeight: 1 })
    upsertPinOf({ captureId: exhibit.id, body: 'Moored' })
    deleteCase(caseId)
    expect(getDb().prepare('SELECT COUNT(*) FROM exhibit_annotations').pluck().get()).toBe(0)
    expect(getDb().prepare('SELECT COUNT(*) FROM exhibit_annotation_pins').pluck().get()).toBe(0)
  })

  // The storage design's deleting rules name pins, not the table that holds them, so a deleted pin
  // on an image keeps its record as one on a Capture does (#2538): its number is retired, Undo
  // brings it back, and in a Case nobody shared its note does not outlast the sitting.
  // The pin's Note is the Note of a pin on a Capture, but for its link: an image Exhibit's id must
  // never go in `notes.capture_id` (storage design, "Annotations on image Exhibits").
  describe('the Note of a pin on an image (#2540)', () => {
    const noteRow = (id: string) =>
      getDb()
        .prepare(
          `SELECT case_id, capture_id, title, body, anchor_kind, anchor_json, source_url,
                  deleted_at IS NOT NULL AS gone, version
             FROM notes WHERE id = ?`
        )
        .get(id) as { body: string; gone: number; version: number }
    const pinRow = (id: string) =>
      getDb()
        .prepare(
          'SELECT body, deleted_at IS NOT NULL AS gone, version FROM exhibit_annotation_pins WHERE id = ?'
        )
        .get(id) as { body: string; gone: number; version: number }
    const signed = (table: 'notes' | 'exhibit_annotation_pins', id: string): boolean => {
      const [wire] = toWireRows([readRow(table, { id }, null)!], getInstallationId())
      const known = table === 'notes' ? isSyncedTable : isTableSyncedTable
      return wire !== undefined && verifyWireRow(wire, getPublicKeyPem(), known)
    }

    it('is written with no Capture and no anchor, in one version with the pin', async () => {
      const exhibit = await commit('pier.png', PNG)
      const pin = upsertPinOf({ captureId: exhibit.id, body: 'Moored' })
      expect(pin).toMatchObject({ body: 'Moored', noteState: 'note', captureId: exhibit.id })
      expect(noteRow(pin.id)).toEqual({
        case_id: caseId,
        capture_id: null,
        title: '',
        body: 'Moored',
        anchor_kind: null,
        anchor_json: null,
        source_url: null,
        gone: 0,
        version: pinRow(pin.id).version
      })
      expect(signed('notes', pin.id)).toBe(true)
      expect(signed('exhibit_annotation_pins', pin.id)).toBe(true)
    })

    it('is named by its pin and image in Notes, the search and recent activity', async () => {
      const exhibit = await commit('pier.png', PNG)
      const pin = upsertPinOf({ captureId: exhibit.id, body: 'Moored' })
      const on = {
        number: 1,
        captureId: exhibit.id,
        onImage: true,
        captureTitle: 'pier.png',
        captureDeleted: false,
        readOnly: false
      }
      expect(listNotes(caseId)).toMatchObject([{ id: pin.id, pin: on }])
      expect(searchPinNotes(caseId, 'MOOR')).toMatchObject([{ id: pin.id, pin: on }])
      expect(searchNotes(caseId, 'moored')).toMatchObject([{ id: pin.id, pin: on }])
      expect(listRecentActivity().map((e) => e.title)).toContain('Pin 1 · pier.png')
    })

    it('keeps the pin and the Note at one text and version, edited or deleted in Notes', async () => {
      const exhibit = await commit('pier.png', PNG)
      const pin = upsertPinOf({ captureId: exhibit.id, body: 'Moored' })
      updateNote({ id: pin.id, body: 'Left at noon' })
      expect(pinRow(pin.id)).toMatchObject({ body: 'Left at noon', gone: 0 })
      expect(noteRow(pin.id).version).toBe(pinRow(pin.id).version)
      expect(signed('exhibit_annotation_pins', pin.id)).toBe(true)

      deleteNote(pin.id)
      expect(pinRow(pin.id)).toMatchObject({ body: '', gone: 0 })
      expect(noteRow(pin.id)).toMatchObject({ gone: 1, version: pinRow(pin.id).version })
      expect(getAnnotationsOf(exhibit.id, storageRoot).pins).toMatchObject([
        { body: '', noteState: 'deleted' }
      ])
    })

    it('goes and comes back with its pin, and its deleted text is emptied with it', async () => {
      const exhibit = await commit('pier.png', PNG)
      const pin = upsertPinOf({ captureId: exhibit.id, body: 'Moored' })
      deletePinOf(pin.id, exhibit.id)
      expect(noteRow(pin.id)).toMatchObject({ gone: 1, version: pinRow(pin.id).version })
      expect(restorePinOf(pin.id, exhibit.id)).toMatchObject({ body: 'Moored', noteState: 'note' })
      expect(noteRow(pin.id)).toMatchObject({ gone: 0, version: pinRow(pin.id).version })
      deletePinOf(pin.id, exhibit.id)
      expect(emptyDeletedPinText(caseId)).toBe(1)
      expect(noteRow(pin.id)).toMatchObject({ body: '', gone: 1 })
      expect(signed('notes', pin.id)).toBe(true)
    })

    it('is written at startup for a pin that has none, signed as the pin is', async () => {
      const exhibit = await commit('pier.png', PNG)
      const mine = upsertPinOf({ captureId: exhibit.id, body: 'Mine' })
      const imported = upsertPinOf({ captureId: exhibit.id, body: 'Imported' })
      getDb().prepare('DELETE FROM notes').run()
      getDb()
        .prepare('UPDATE exhibit_annotation_pins SET row_signature = NULL WHERE id = ?')
        .run(imported.id)
      expect(writeOwnPinNotes()).toBe(2)
      expect(noteRow(mine.id)).toMatchObject({ case_id: caseId, capture_id: null, body: 'Mine' })
      expect(signed('notes', mine.id)).toBe(true)
      expect(noteRow(imported.id)).toMatchObject({ body: 'Imported' })
      expect(signed('notes', imported.id)).toBe(false)
      expect(writeOwnPinNotes()).toBe(0)
    })
  })

  describe('a deleted pin on an image, as on a Capture', () => {
    const held = (id: string) =>
      getDb()
        .prepare(
          'SELECT number, body, deleted_at IS NOT NULL AS gone FROM exhibit_annotation_pins WHERE id = ?'
        )
        .get(id)
    const verifies = (id: string): boolean => {
      const [wire] = toWireRows(
        [readRow('exhibit_annotation_pins', { id }, null)!],
        getInstallationId()
      )
      return wire !== undefined && verifyWireRow(wire, getPublicKeyPem(), isTableSyncedTable)
    }

    it('retires its number, keeps the record with its note, and comes back with Undo', async () => {
      const exhibit = await commit('pier.png', PNG)
      upsertPinOf({ captureId: exhibit.id, body: 'one' })
      const second = upsertPinOf({ captureId: exhibit.id, body: 'two' })
      deletePinOf(second.id, exhibit.id)
      expect(held(second.id)).toEqual({ number: 2, body: 'two', gone: 1 })
      expect(getAnnotationsOf(exhibit.id, storageRoot).deletedPins).toEqual([2])
      expect(restorePinOf(second.id, exhibit.id)).toMatchObject({
        id: second.id,
        number: 2,
        body: 'two'
      })
      deletePinOf(second.id, exhibit.id)
      expect(upsertPinOf({ captureId: exhibit.id, body: 'three' }).number).toBe(3)
    })

    it('loses its note at startup, signed again, and keeps it in a Shared Case', async () => {
      const exhibit = await commit('pier.png', PNG)
      const pin = upsertPinOf({ captureId: exhibit.id, body: 'Deleted note' })
      deletePinOf(pin.id, exhibit.id)
      const otherCase = createCase({ name: 'Shared' }).id
      ensureCaseDir(otherCase)
      initManifest(join(storageRoot, otherCase))
      const mainCase = caseId
      caseId = otherCase
      const sharedExhibit = await commit('dock.png', PNG)
      caseId = mainCase
      getDb()
        .prepare("UPDATE cases SET shared_at = '2026-12-18T00:00:00.000Z' WHERE id = ?")
        .run(otherCase)
      const kept = upsertPinOf({ captureId: sharedExhibit.id, body: 'Deleted after the share' })
      deletePinOf(kept.id, sharedExhibit.id)

      expect(emptyUnsharedDeletedPinText()).toBe(1)
      expect(held(pin.id)).toEqual({ number: 1, body: '', gone: 1 })
      expect(verifies(pin.id)).toBe(true)
      expect(held(kept.id)).toEqual({ number: 1, body: 'Deleted after the share', gone: 1 })
    })

    it('loses its note through the step the first share runs, signed again', async () => {
      const exhibit = await commit('pier.png', PNG)
      const pin = upsertPinOf({ captureId: exhibit.id, body: 'Deleted note' })
      deletePinOf(pin.id, exhibit.id)
      expect(emptyDeletedPinText(caseId)).toBe(1)
      expect(held(pin.id)).toEqual({ number: 1, body: '', gone: 1 })
      expect(verifies(pin.id)).toBe(true)
      expect(emptyDeletedPinText(caseId)).toBe(0)
    })

    it('goes into a Case Archive empty, the record still there', async () => {
      const exhibit = await commit('pier.png', PNG)
      upsertPinOf({ captureId: exhibit.id, body: 'one' })
      const gone = upsertPinOf({ captureId: exhibit.id, body: 'Deleted note' })
      deletePinOf(gone.id, exhibit.id)
      expect(
        collectExhibitAnnotationPinsForCase(caseId).map((p) => [
          p.number,
          p.body,
          p.deleted_at !== null
        ])
      ).toEqual([
        [1, 'one', false],
        [2, '', true]
      ])
      expect(held(gone.id)).toEqual({ number: 2, body: 'Deleted note', gone: 1 })
    })
  })
})
