import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { createSign, generateKeyPairSync } from 'crypto'
import { mkdtempSync, rmSync } from 'fs'
import { join } from 'path'
import { tmpdir } from 'os'
import type { AnnotationShape } from '@shared/types'
import { closeDatabase, getDb, initDatabase } from '@main/services/db/core'
import { createCase } from '@main/services/db/caseRepo'
import { deleteCapture, insertCapture } from '@main/services/db/captureRepo'
import { upsertCaseMember } from '@main/services/db/caseMemberRepo'
import { readRow } from '@main/services/db/workingRowRepo'
import { getCaptureAnnotations, saveAnnotations, upsertPin } from '@main/services/annotations'
import {
  getInstallationId,
  initInstallationId,
  resetInstallationId
} from '@main/services/installationId'
import { getPublicKeyPem, initSigningKey } from '@main/services/signingKey'
import { rowDigest } from '@main/services/sharing/workingRows'

// #2546: the editor reads this installation's annotations to edit, and every other author's to
// show read-only. Another author's rows are shown only when each verifies under the key the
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
    initSigningKey(tempDir, { confirmUnprotectedKey: () => true })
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
    table: 'annotations' | 'annotation_pins',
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

    const bundle = getCaptureAnnotations(captureId)
    expect(bundle.annotations?.shapes).toEqual([rect('o', 10), mine.shape])
    expect(bundle.annotations?.authorHue).toBe('accent')
    expect(bundle.pins.map((p) => [p.number, p.body])).toEqual([[1, 'My note']])
    expect(bundle.others).toEqual([
      expect.objectContaining({
        authorInstallationId: B,
        authorName: 'B Member',
        authorHue: 1,
        left: false,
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
    const bundle = getCaptureAnnotations(captureId)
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
    const bundle = getCaptureAnnotations(captureId)
    expect(bundle.pins.map((p) => [p.number, p.body])).toEqual([[1, 'Mine one']])
    expect(bundle.deletedPins).toEqual([])
    expect(bundle.others?.[0].pins.map((p) => [p.number, p.body])).toEqual([[1, 'B one']])
    expect(bundle.others?.[0].deletedPins).toEqual([2])
  })

  it('lists the authors in installation id order, and says when one has left', () => {
    receive(C, [rect('c', 40)])
    receive(B, [rect('b', 60)])
    const others = getCaptureAnnotations(captureId).others ?? []
    expect(others.map((o) => [o.authorInstallationId, o.left, o.verified])).toEqual([
      [B, false, true],
      [C, true, true]
    ])
    expect(others.map((o) => o.hasLayer)).toEqual([true, true])
  })

  it('says an author with pins alone has no layer, and one with a withheld layer has one', () => {
    receive(B, [], [{ number: 1, body: 'B note' }])
    getDb().prepare('DELETE FROM annotations WHERE author_installation_id = ?').run(B)
    receive(C, [rect('c', 40)])
    getDb()
      .prepare('UPDATE annotations SET row_signature = NULL WHERE author_installation_id = ?')
      .run(C)
    const others = getCaptureAnnotations(captureId).others ?? []
    expect(others.map((o) => [o.authorInstallationId, o.hasLayer, o.verified])).toEqual([
      [B, false, true],
      [C, true, false]
    ])
  })

  describe('withholds every row of an author when one does not verify', () => {
    const withheld = (author: string, name: string | null) =>
      expect(getCaptureAnnotations(captureId).others).toEqual([
        expect.objectContaining({
          authorInstallationId: author,
          authorName: name,
          verified: false,
          layer: null,
          pins: [],
          deletedPins: []
        })
      ])

    it('a layer changed after it was signed', () => {
      receive(B, [rect('b', 60)], [{ number: 1, body: 'B note' }])
      getDb()
        .prepare('UPDATE annotations SET shapes_json = ? WHERE author_installation_id = ?')
        .run(JSON.stringify([rect('b', 61)]), B)
      withheld(B, 'B Member')
    })

    it('a pin changed after it was signed', () => {
      receive(B, [rect('b', 60)], [{ number: 1, body: 'B note' }])
      getDb()
        .prepare("UPDATE annotation_pins SET body = 'Rewritten' WHERE author_installation_id = ?")
        .run(B)
      withheld(B, 'B Member')
    })

    it("a deleted pin's record changed after it was signed", () => {
      receive(B, [rect('b', 60)], [{ number: 1, body: 'B note', deleted: true }])
      getDb()
        .prepare('UPDATE annotation_pins SET number = 3 WHERE author_installation_id = ?')
        .run(B)
      withheld(B, 'B Member')
    })

    it('a row with no signature', () => {
      receive(B, [rect('b', 60)])
      getDb()
        .prepare('UPDATE annotations SET row_signature = NULL WHERE author_installation_id = ?')
        .run(B)
      withheld(B, 'B Member')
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
      withheld(B, 'B Member')
    })

    it('an author the roster does not hold', () => {
      receive(OFF_ROSTER, [rect('z', 60)], [{ number: 1, body: 'Z note' }])
      withheld(OFF_ROSTER, null)
    })
  })

  it('reads nothing on a Capture this database no longer holds', () => {
    receive(B, [rect('b', 60)], [{ number: 1, body: 'B note' }])
    getDb()
      .prepare("UPDATE cases SET shared_at = '2026-12-01T00:00:00.000Z' WHERE id = ?")
      .run(caseId)
    deleteCapture(captureId)
    expect(getCaptureAnnotations(captureId)).toEqual({
      annotations: null,
      pins: [],
      deletedPins: [],
      others: []
    })
  })
})
