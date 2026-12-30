import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { createSign, generateKeyPairSync } from 'crypto'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'fs'
import { join } from 'path'
import { tmpdir } from 'os'
import type { AnnotationShape } from '@shared/types'
import { closeDatabase, getDb, initDatabase } from '@main/services/db/core'
import { createCase } from '@main/services/db/caseRepo'
import { deleteCapture, insertCapture } from '@main/services/db/captureRepo'
import { upsertCaseMember } from '@main/services/db/caseMemberRepo'
import { readRow } from '@main/services/db/workingRowRepo'
import {
  getAnnotations,
  getCaptureAnnotations,
  saveAnnotations,
  saveEditedLayer,
  upsertPin
} from '@main/services/annotations'
import {
  getInstallationId,
  initInstallationId,
  resetInstallationId
} from '@main/services/installationId'
import { getPublicKeyPem, initSigningKey } from '@main/services/signingKey'
import { rowDigest } from '@main/services/sharing/workingRows'

// #2546: the editor reads this installation's annotations to edit, and every other author's to
// show read-only. An author's rows are marked verified only when each verifies under the key the
// Case roster holds for them.

const B = 'B-member'
const C = 'C-member'
const OFF_ROSTER = 'Z-stranger'

const rect = (id: string, x: number): AnnotationShape => ({
  kind: 'rect',
  id,
  x,
  y: 10,
  w: 20,
  h: 20,
  stroke: '#ef4444',
  strokeWidth: 3
})

type KeyPair = { publicKey: string; privateKey: string }

describe("the editor's read of every author's annotations", () => {
  let tempDir: string
  let caseId: string
  let captureId: string
  const keys = new Map<string, KeyPair>()

  const newPair = (): KeyPair =>
    generateKeyPairSync('rsa', {
      modulusLength: 2048,
      publicKeyEncoding: { type: 'spki', format: 'pem' },
      privateKeyEncoding: { type: 'pkcs8', format: 'pem' }
    })

  beforeEach(async () => {
    tempDir = mkdtempSync(join(tmpdir(), 'bb-member-read-'))
    await initDatabase(':memory:')
    resetInstallationId()
    initInstallationId(tempDir)
    await initSigningKey(tempDir, { confirmUnprotectedKey: () => true })
    caseId = createCase({ name: 'Shared' }).id
    captureId = insertCapture({
      caseId,
      url: 'https://example.com',
      title: 'Example',
      hash: 'h',
      timestamp: '2026-12-18T09:00:00.000Z'
    }).id
    keys.clear()
    const roster: Array<[string, string, string, number | null]> = [
      [getInstallationId(), 'OW', 'Owner Operator', null],
      [B, 'BM', 'B Member', null],
      [C, 'CM', 'C Member', 5]
    ]
    for (const [index, [installationId, code, name, revokedAtIndex]] of roster.entries()) {
      const pair = newPair()
      keys.set(installationId, pair)
      upsertCaseMember({
        caseId,
        installationId,
        publicKeyPem: index === 0 ? getPublicKeyPem() : pair.publicKey,
        memberCode: code,
        operatorName: name,
        nodeId: `node-${index}`,
        role: index === 0 ? 'owner' : 'member',
        addedAtIndex: index,
        revokedAtIndex
      })
    }
    keys.set(OFF_ROSTER, newPair())
  })

  afterEach(() => {
    closeDatabase()
    resetInstallationId()
    rmSync(tempDir, { recursive: true, force: true })
  })

  function signAs(
    table: 'annotations' | 'annotation_pins' | 'notes',
    key: Record<string, string>,
    author: string,
    version: number
  ) {
    const row = readRow(table, key, author)
    if (!row) throw new Error(`no ${table} row of ${author}`)
    const digest = rowDigest({
      table,
      author,
      version,
      caseId,
      deletedAt: row.deletedAt,
      fields: row.fields
    })
    const signature = createSign('sha256')
      .update(digest)
      .sign(keys.get(author)!.privateKey, 'base64')
    const where = table === 'annotations' ? 'capture_id = @capture_id' : 'id = @id'
    getDb()
      .prepare(
        `UPDATE ${table} SET version = @version, row_signature = @signature
          WHERE ${where} AND author_installation_id = @author`
      )
      .run({ ...key, version, signature, author })
  }

  // A member's layer and pins as sync applies them: signed by that member.
  function receive(
    author: string,
    shapes: AnnotationShape[],
    pins: Array<{ number: number; body: string; deleted?: boolean }> = []
  ) {
    getDb()
      .prepare(
        `INSERT INTO annotations (capture_id, schema_version, shapes_json, image_width, image_height,
           updated_at, updated_by, author_installation_id)
         VALUES (?, 1, ?, 100, 100, '2026-12-17T10:00:00.000Z', NULL, ?)`
      )
      .run(captureId, JSON.stringify(shapes), author)
    signAs('annotations', { capture_id: captureId }, author, 10)
    for (const pin of pins) {
      const id = `${author}-pin-${pin.number}`
      getDb()
        .prepare(
          `INSERT INTO annotation_pins (id, capture_id, number, body, created_at, updated_at,
             author_installation_id, deleted_at)
           VALUES (?, ?, ?, ?, '2026-12-17T10:00:00.000Z', '2026-12-17T10:00:00.000Z', ?, ?)`
        )
        .run(
          id,
          captureId,
          pin.number,
          pin.body,
          author,
          pin.deleted ? '2026-12-17T11:00:00.000Z' : null
        )
      signAs('annotation_pins', { id }, author, 10 + pin.number)
    }
  }

  // The Note beside a member's pin (#2540), as sync applies it.
  function receiveNote(author: string, number: number, body: string, deletedAt?: string) {
    const id = `${author}-pin-${number}`
    getDb()
      .prepare(
        `INSERT INTO notes (id, case_id, capture_id, title, body, created_at, updated_at,
           author_installation_id, deleted_at)
         VALUES (?, ?, ?, '', ?, '2026-12-17T10:00:00.000Z', '2026-12-17T10:00:00.000Z', ?, ?)`
      )
      .run(id, caseId, captureId, body, author, deletedAt ?? null)
    signAs('notes', { id }, author, 10 + number)
  }

  const ownPin = (body: string) => {
    const pin = upsertPin({ captureId, body })
    return {
      pin,
      shape: {
        kind: 'pin',
        id: `s-${pin.id}`,
        pinId: pin.id,
        x: 5,
        y: 5,
        number: pin.number
      } as AnnotationShape
    }
  }

  it("returns this installation's layer to edit, and another member's beside it, read-only", () => {
    receive(B, [rect('b', 60)], [{ number: 1, body: 'B note' }])
    const mine = ownPin('My note')
    saveAnnotations({
      captureId,
      shapes: [rect('o', 10), mine.shape],
      imageWidth: 100,
      imageHeight: 100
    })

    const bundle = getCaptureAnnotations(captureId, tempDir)
    expect(bundle.annotations?.shapes).toEqual([rect('o', 10), mine.shape])
    expect(bundle.annotations?.authorHue).toBe('accent')
    expect(bundle.pins.map((p) => [p.number, p.body])).toEqual([[1, 'My note']])
    expect(bundle.others).toEqual([
      expect.objectContaining({
        authorInstallationId: B,
        authorName: 'B Member',
        authorHue: 1,
        leftAt: null,
        hasLayer: true,
        verified: true,
        layer: expect.objectContaining({ shapes: [rect('b', 60)], authorHue: 1 }),
        pins: [expect.objectContaining({ id: `${B}-pin-1`, number: 1, body: 'B note' })],
        deletedPins: []
      })
    ])
  })

  it("never hands another member's layer to the editor as this installation's", () => {
    receive(B, [rect('b', 60)], [{ number: 1, body: 'B note' }])
    const bundle = getCaptureAnnotations(captureId, tempDir)
    expect(bundle.annotations).toBeNull()
    expect(bundle.pins).toEqual([])
    expect(bundle.deletedPins).toEqual([])
    expect(bundle.others?.[0].layer?.shapes).toEqual([rect('b', 60)])
  })

  it("keeps two members' pin 1 apart, each with its own deleted numbers", () => {
    receive(
      B,
      [],
      [
        { number: 1, body: 'B one' },
        { number: 2, body: 'B two', deleted: true }
      ]
    )
    ownPin('Mine one')
    const bundle = getCaptureAnnotations(captureId, tempDir)
    expect(bundle.pins.map((p) => [p.number, p.body])).toEqual([[1, 'Mine one']])
    expect(bundle.deletedPins).toEqual([])
    expect(bundle.others?.[0].pins.map((p) => [p.number, p.body])).toEqual([[1, 'B one']])
    expect(bundle.others?.[0].deletedPins).toEqual([2])
  })

  // #2540: a pin shows its Note's text, and no text once its author deleted the Note.
  it("shows each member's pin with the text of its Note, read-only", () => {
    receive(
      B,
      [rect('b', 60)],
      [
        { number: 1, body: 'Copy' },
        { number: 2, body: 'Deleted since' },
        { number: 3, body: 'No Note yet' }
      ]
    )
    receiveNote(B, 1, 'As written in Notes')
    receiveNote(B, 2, 'Deleted since', '2026-12-17T11:00:00.000Z')
    const [theirs] = getCaptureAnnotations(captureId, tempDir).others ?? []
    expect(theirs.pins.map((p) => [p.body, p.noteState, p.readOnly])).toEqual([
      ['As written in Notes', 'note', true],
      ['', 'deleted', true],
      ['No Note yet', 'pin', true]
    ])
    expect(theirs.verified).toBe(true)
  })

  it('leaves out what is no annotation in a member’s layer, and keeps the rest', () => {
    receive(B, [rect('b', 60)])
    getDb()
      .prepare('UPDATE annotations SET shapes_json = ? WHERE author_installation_id = ?')
      .run(JSON.stringify([null, 5, rect('b', 60)]), B)
    const [theirs] = getCaptureAnnotations(captureId, tempDir).others ?? []
    expect(theirs.layer?.shapes).toEqual([rect('b', 60)])
  })

  // An archive a colleague exported holds this Operator's rows under this installation's id, and
  // the restored Case has no roster.
  describe("this Operator's own work in an archive a colleague exported", () => {
    let self: string
    const pinShape = (): AnnotationShape => ({
      kind: 'pin',
      id: 's-1',
      pinId: `${self}-pin-1`,
      x: 5,
      y: 5,
      number: 1
    })

    beforeEach(() => {
      self = getInstallationId()
      getDb().prepare('DELETE FROM case_members').run()
      receive(
        self,
        [rect('mine', 10), pinShape()],
        [
          { number: 1, body: 'My note' },
          { number: 2, body: '', deleted: true }
        ]
      )
    })

    it('opens to edit at full strength, as before, and is no other member’s', () => {
      const before = getAnnotations(captureId)
      const bundle = getCaptureAnnotations(captureId, tempDir)
      expect(bundle.annotations).toEqual(before.annotations)
      expect(bundle.annotations?.authorHue).toBe('accent')
      expect(bundle.pins).toEqual(before.pins)
      expect(bundle.pins.map((p) => p.body)).toEqual(['My note'])
      expect(bundle.deletedPins).toEqual([2])
      expect(bundle.others).toEqual([])
    })

    it('stays one layer once saved, with the notes of the pins it kept', () => {
      const save = (shapes: AnnotationShape[]) =>
        saveAnnotations({ captureId, shapes, imageWidth: 100, imageHeight: 100 })
      save([rect('mine', 20), pinShape()])
      const kept = getCaptureAnnotations(captureId, tempDir)
      expect(kept.annotations?.shapes).toEqual([rect('mine', 20), pinShape()])
      expect(kept.pins.map((p) => p.body)).toEqual(['My note'])
      expect(kept.others).toEqual([])
      save([rect('mine', 20)])
      expect(getCaptureAnnotations(captureId, tempDir).pins).toEqual([])
    })

    it('stays deleted once every annotation is, with an empty layer stored over it', () => {
      const stored = saveEditedLayer({ captureId, shapes: [], imageWidth: 100, imageHeight: 100 })
      expect(stored?.shapes).toEqual([])
      const after = getCaptureAnnotations(captureId, tempDir)
      expect(after.annotations?.shapes).toEqual([])
      expect(after.pins).toEqual([])
    })
  })

  // The colleague who exported the archive annotated the Capture too. Theirs have no author here.
  describe("this Operator's own work beside the colleague's who exported the archive", () => {
    let self: string
    const save = (shapes: AnnotationShape[]) =>
      saveAnnotations({ captureId, shapes, imageWidth: 100, imageHeight: 100 })
    const liveRows = () =>
      getDb()
        .prepare(
          `SELECT author_installation_id FROM annotations
            WHERE capture_id = ? AND deleted_at IS NULL`
        )
        .pluck()
        .all(captureId)

    beforeEach(() => {
      self = getInstallationId()
      save([rect('colleague', 10)])
    })

    it('is shown as one more author, which the report prints', () => {
      receive(self, [rect('mine', 40)], [{ number: 1, body: 'My note' }])
      const bundle = getCaptureAnnotations(captureId, tempDir)
      expect(bundle.annotations?.shapes).toEqual([rect('colleague', 10)])
      expect(bundle.others).toHaveLength(1)
      const [mine] = bundle.others!
      expect(mine).toMatchObject({
        authorInstallationId: self,
        authorName: 'Not recorded (imported)',
        restored: true,
        verified: false
      })
      expect(mine.layer?.shapes).toEqual([rect('mine', 40)])
      expect(mine.pins.map((pin) => pin.body)).toEqual(['My note'])
      expect(mine.authorHue).not.toBe('accent')
    })

    it('stays when the colleague’s layer is edited, and no save writes to it', () => {
      receive(self, [rect('mine', 40)])
      save([rect('colleague', 20)])
      const bundle = getCaptureAnnotations(captureId, tempDir)
      expect(bundle.others?.map((author) => author.layer?.shapes)).toEqual([[rect('mine', 40)]])
    })

    it('is replaced by the first save where it was the only layer, so it is not held twice', () => {
      getDb().prepare('DELETE FROM annotations').run()
      receive(self, [rect('mine', 40)])
      save([rect('mine', 50)])
      expect(liveRows()).toEqual([null])
      expect(getCaptureAnnotations(captureId, tempDir).others).toEqual([])
    })

    it('is not replaced while it holds an annotation this version cannot draw', () => {
      getDb().prepare('DELETE FROM annotations').run()
      receive(self, [{ kind: 'stamp', id: 's' } as unknown as AnnotationShape])
      expect(() => save([rect('mine', 50)])).toThrow(/of kind "stamp"/)
      expect(liveRows()).toEqual([self])
    })
  })

  it('lists the authors in installation id order', () => {
    receive(C, [rect('c', 40)])
    receive(B, [rect('b', 60)])
    const others = getCaptureAnnotations(captureId, tempDir).others ?? []
    expect(others.map((o) => [o.authorInstallationId, o.hasLayer, o.verified])).toEqual([
      [B, true, true],
      [C, true, true]
    ])
  })

  it('says an author with pins alone has no layer', () => {
    receive(B, [], [{ number: 1, body: 'B note' }])
    getDb().prepare('DELETE FROM annotations WHERE author_installation_id = ?').run(B)
    const [theirs] = getCaptureAnnotations(captureId, tempDir).others ?? []
    expect([theirs.hasLayer, theirs.layer, theirs.verified]).toEqual([false, null, true])
    expect(theirs.pins).toHaveLength(1)
  })

  it("opens this installation's annotations beside a layer it cannot read", () => {
    receive(B, [rect('b', 60)], [{ number: 1, body: 'B note' }])
    getDb()
      .prepare("UPDATE annotations SET shapes_json = '{}' WHERE author_installation_id = ?")
      .run(B)
    const mine = ownPin('My note')
    saveAnnotations({ captureId, shapes: [mine.shape], imageWidth: 100, imageHeight: 100 })
    const bundle = getCaptureAnnotations(captureId, tempDir)
    expect(bundle.annotations?.shapes).toEqual([mine.shape])
    expect(bundle.others).toEqual([
      expect.objectContaining({ authorInstallationId: B, hasLayer: true, layer: null })
    ])
  })

  describe('marks an author not verified, and still returns their annotations, for', () => {
    const notVerified = (author: string, name: string | null, shapes: AnnotationShape[]) => {
      const others = getCaptureAnnotations(captureId, tempDir).others ?? []
      expect(others).toEqual([
        expect.objectContaining({
          authorInstallationId: author,
          authorName: name,
          verified: false,
          hasLayer: true
        })
      ])
      expect(others[0].layer?.shapes).toEqual(shapes)
    }

    it('a layer changed after it was signed', () => {
      receive(B, [rect('b', 60)], [{ number: 1, body: 'B note' }])
      getDb()
        .prepare('UPDATE annotations SET shapes_json = ? WHERE author_installation_id = ?')
        .run(JSON.stringify([rect('b', 61)]), B)
      notVerified(B, 'B Member', [rect('b', 61)])
    })

    it('a pin changed after it was signed', () => {
      receive(B, [rect('b', 60)], [{ number: 1, body: 'B note' }])
      getDb()
        .prepare("UPDATE annotation_pins SET body = 'Rewritten' WHERE author_installation_id = ?")
        .run(B)
      notVerified(B, 'B Member', [rect('b', 60)])
    })

    it.each([
      ['a Note', undefined],
      ['a deleted Note', '2026-12-17T11:00:00.000Z']
    ])('%s of a pin changed after it was signed', (_what, deletedAt) => {
      receive(B, [rect('b', 60)], [{ number: 1, body: 'B note' }])
      receiveNote(B, 1, 'B note', deletedAt)
      getDb().prepare("UPDATE notes SET body = 'Rewritten' WHERE id = ?").run(`${B}-pin-1`)
      notVerified(B, 'B Member', [rect('b', 60)])
    })

    it("a deleted pin's record changed after it was signed", () => {
      receive(B, [rect('b', 60)], [{ number: 1, body: 'B note', deleted: true }])
      getDb()
        .prepare('UPDATE annotation_pins SET number = 3 WHERE author_installation_id = ?')
        .run(B)
      notVerified(B, 'B Member', [rect('b', 60)])
    })

    it('a row with no signature', () => {
      receive(B, [rect('b', 60)])
      getDb()
        .prepare('UPDATE annotations SET row_signature = NULL WHERE author_installation_id = ?')
        .run(B)
      notVerified(B, 'B Member', [rect('b', 60)])
    })

    it("a row signed with another member's key", () => {
      receive(B, [rect('b', 60)])
      const row = readRow('annotations', { capture_id: captureId }, B)!
      const digest = rowDigest({
        table: 'annotations',
        author: B,
        version: 10,
        caseId,
        deletedAt: null,
        fields: row.fields
      })
      const forged = createSign('sha256').update(digest).sign(keys.get(C)!.privateKey, 'base64')
      getDb()
        .prepare('UPDATE annotations SET row_signature = ? WHERE author_installation_id = ?')
        .run(forged, B)
      notVerified(B, 'B Member', [rect('b', 60)])
    })

    // An archive of a Shared Case restores as a Case with no roster, and keeps its members' rows.
    it('an author the roster does not hold', () => {
      receive(OFF_ROSTER, [rect('z', 60)], [{ number: 1, body: 'Z note' }])
      notVerified(OFF_ROSTER, null, [rect('z', 60)])
      expect(getCaptureAnnotations(captureId, tempDir).others?.[0].pins[0].body).toBe('Z note')
    })
  })

  // Layers prints `left {date}`, on a member's copy as on the Owner's.
  describe('when a member left', () => {
    const revoke = {
      operatorId: 'owner',
      operatorName: 'Owner Operator',
      toolVersion: '1.0.1',
      prevHash: 'p',
      entryHash: 'e',
      schemaVersion: 4,
      type: 'member-revoke',
      timestamp: '2026-12-13T08:11:19.000Z'
    }
    const chain = (index = 5) =>
      [
        JSON.stringify({ ...revoke, caseId, memberInstallationId: B, index: 4 }),
        'a torn line about a member-revoke',
        JSON.stringify({ ...revoke, caseId, memberInstallationId: C, index })
      ].join('\n') + '\n'
    const write = (name: string, text: string) => {
      mkdirSync(join(tempDir, caseId), { recursive: true })
      writeFileSync(join(tempDir, caseId, name), text)
    }
    const leftAt = () => getCaptureAnnotations(captureId, tempDir).others?.[0].leftAt

    beforeEach(() => receive(C, [rect('c', 40)]))

    it("is read from this installation's own chain when it owns the Case", () => {
      write('manifest.jsonl', chain())
      expect(leftAt()).toBe('2026-12-13T08:11:19.000Z')
    })

    it("is read from the Owner's chain on a member's copy", () => {
      getDb().prepare("UPDATE case_members SET role = 'member'").run()
      getDb().prepare("UPDATE case_members SET role = 'owner' WHERE installation_id = ?").run(B)
      write(`manifest.${B}.jsonl`, chain())
      expect(leftAt()).toBe('2026-12-13T08:11:19.000Z')
    })

    it('is unknown when the chain does not hold the entry the roster names', () => {
      expect(leftAt()).toBeNull()
      write('manifest.jsonl', chain(6))
      expect(leftAt()).toBeNull()
    })
  })

  it('reads nothing on a Capture this database no longer holds', () => {
    receive(B, [rect('b', 60)], [{ number: 1, body: 'B note' }])
    getDb()
      .prepare("UPDATE cases SET shared_at = '2026-12-01T00:00:00.000Z' WHERE id = ?")
      .run(caseId)
    deleteCapture(captureId)
    expect(getCaptureAnnotations(captureId, tempDir)).toEqual({
      annotations: null,
      pins: [],
      deletedPins: [],
      deletedPinIds: [],
      others: []
    })
  })
})
