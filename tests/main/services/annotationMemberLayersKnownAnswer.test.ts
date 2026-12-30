import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { createHash, createSign, generateKeyPairSync } from 'crypto'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs'
import { join } from 'path'
import { tmpdir } from 'os'
import sharp from 'sharp'
import type { AnnotationShape } from '@shared/types'
import { closeDatabase, getDb, initDatabase } from '@main/services/db/core'
import { createCase } from '@main/services/db/caseRepo'
import { insertCapture } from '@main/services/db/captureRepo'
import { upsertCaseMember } from '@main/services/db/caseMemberRepo'
import { readRow } from '@main/services/db/workingRowRepo'
import { ensureCaseDir, getStorageRoot, initStorage } from '@main/services/storage'
import { defaultCaptureStore } from '@main/services/captureStore'
import { appendManifestEntry, initManifest } from '@main/services/manifest'
import { createCaptureLifecycle } from '@main/services/captureLifecycle'
import { createSelectorLifecycle } from '@main/services/selectorLifecycle'
import {
  deletePin,
  getAnnotations,
  getCaptureAnnotations,
  saveAnnotations,
  saveEditedLayer,
  upsertPin
} from '@main/services/annotations'
import { generateReport } from '@main/services/export'
import { readStoredZip } from '@main/services/zipRead'
import { initSettings, updateSettings } from '@main/services/settings'
import {
  getInstallationId,
  initInstallationId,
  resetInstallationId
} from '@main/services/installationId'
import { getPublicKeyPem, initSigningKey } from '@main/services/signingKey'
import { rowDigest, toWireRows, verifyWireRow } from '@main/services/sharing/workingRows'
import { legendRows } from '../../helpers/annotatedCase'

// Known answers committed before #2546 and #2547 show every member's annotations on screen
// (ADR-0064). Saving writes this installation's layer alone, and another member's signed rows stay
// exactly as they were received. The report printed one layer for a Capture until #2549; these
// answers changed with it, and it prints every member's.

const SIZE = 100
const WHITE = [255, 255, 255]
const BLACK = [0, 0, 0]
const MEMBER = 'B-member'
const OTHER_MEMBER = 'C-member'

// A Redaction prints solid black, so a probe inside one reads black and one beside it white.
const redaction = (id: string, x: number): AnnotationShape => ({
  kind: 'redact',
  id,
  x,
  y: 40,
  w: 20,
  h: 20,
  mode: 'solid'
})
const OWN_REDACTION = redaction('own', 10)
const MEMBER_REDACTION = redaction('member', 70)
const OTHER_MEMBER_REDACTION = redaction('other', 40)

describe("another member's annotation rows beside this installation's", () => {
  let tempDir: string
  let caseId: string
  let captureId: string
  const lifecycle = createCaptureLifecycle({
    selectorLifecycle: createSelectorLifecycle({ emitRematched: () => {} })
  })
  const keys = new Map<string, { publicKey: string; privateKey: string }>()

  beforeEach(async () => {
    tempDir = mkdtempSync(join(tmpdir(), 'bb-member-layers-'))
    initStorage(join(tempDir, 'captures'))
    await initDatabase(':memory:')
    resetInstallationId()
    initInstallationId(tempDir)
    await initSigningKey(tempDir, { confirmUnprotectedKey: () => true })
    initSettings(tempDir)
    updateSettings({ operatorName: 'Test Operator', operatorRole: '', operatorOrganization: '' })
    caseId = createCase({ name: 'Member layers' }).id
    ensureCaseDir(caseId)
    initManifest(join(getStorageRoot(), caseId))
    captureId = insertCapture({
      caseId,
      url: 'https://example.com/layers',
      title: 'Layers',
      hash: 'h',
      timestamp: '2026-12-18T09:00:00.000Z'
    }).id
    // The package encloses the page its signed entry records.
    const page = '<html>Layers</html>'
    writeFileSync(defaultCaptureStore.artifactPaths(caseId, captureId, 'mhtml').abs, page)
    // The report names this Operator on a Capture whose signed entry is here (#2549).
    appendManifestEntry(join(getStorageRoot(), caseId), {
      type: 'capture',
      captureId,
      caseId,
      url: 'https://example.com/layers',
      timestamp: '2026-12-18T09:00:00.000Z',
      contentHash: createHash('sha256').update(page).digest('hex'),
      sizeBytes: page.length,
      operatorId: getInstallationId(),
      operatorName: 'Test Operator',
      toolVersion: '0.1.0'
    })
    const white = await sharp({
      create: { width: SIZE, height: SIZE, channels: 3, background: '#ffffff' }
    })
      .png()
      .toBuffer()
    writeFileSync(defaultCaptureStore.artifactPaths(caseId, captureId, 'png').abs, white)
    keys.clear()
    for (const [index, installationId] of [getInstallationId(), MEMBER, OTHER_MEMBER].entries()) {
      const pair = generateKeyPairSync('rsa', {
        modulusLength: 2048,
        publicKeyEncoding: { type: 'spki', format: 'pem' },
        privateKeyEncoding: { type: 'pkcs8', format: 'pem' }
      })
      keys.set(installationId, pair)
      upsertCaseMember({
        caseId,
        installationId,
        publicKeyPem: index === 0 ? getPublicKeyPem() : pair.publicKey,
        memberCode: ['OW', 'BM', 'CM'][index],
        operatorName: ['Test Operator', 'B Member', 'C Member'][index],
        nodeId: `node-${index}`,
        role: index === 0 ? 'owner' : 'member',
        addedAtIndex: index,
        revokedAtIndex: null
      })
    }
  })

  afterEach(() => {
    closeDatabase()
    resetInstallationId()
    rmSync(tempDir, { recursive: true, force: true })
  })

  // Signs a row as `author` signs it on its own copy: the same envelope as signLocalRow.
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
      deletedAt: null,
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

  // A member's layer with one Redaction and one pin, as sync applies it: their author id, a
  // version of theirs, and their signature.
  function receiveLayer(author: string, shape: AnnotationShape, pinBody: string) {
    getDb()
      .prepare(
        `INSERT INTO annotations (capture_id, schema_version, shapes_json, image_width, image_height,
           updated_at, updated_by, author_installation_id)
         VALUES (?, 1, ?, ?, ?, '2026-12-17T10:00:00.000Z', NULL, ?)`
      )
      .run(captureId, JSON.stringify([shape]), SIZE, SIZE, author)
    signAs('annotations', { capture_id: captureId }, author, 7)
    const pinId = `${author}-pin`
    getDb()
      .prepare(
        `INSERT INTO annotation_pins (id, capture_id, number, body, created_at, updated_at,
           author_installation_id)
         VALUES (?, ?, 1, ?, '2026-12-17T10:00:00.000Z', '2026-12-17T10:00:00.000Z', ?)`
      )
      .run(pinId, captureId, pinBody, author)
    signAs('annotation_pins', { id: pinId }, author, 8)
  }

  const storedRows = () =>
    getDb()
      .prepare(
        `SELECT 'layer' AS kind, author_installation_id AS author, shapes_json AS content, version,
                deleted_at, row_signature FROM annotations
         UNION ALL
         SELECT 'pin', author_installation_id, id || ':' || number || ':' || body, version,
                deleted_at, row_signature FROM annotation_pins
         ORDER BY 1, 2`
      )
      .all()
      .filter((row) => (row as { author: string | null }).author !== null)

  async function report() {
    const outputPath = join(tempDir, 'package.zip')
    await generateReport(
      caseId,
      {
        format: 'zip',
        exportClass: 'evidence',
        include: {
          captures: true,
          screenshots: true,
          auditTrail: false,
          notes: false,
          annotations: 'burned'
        },
        outputPath
      },
      lifecycle
    )
    const html = readStoredZip(readFileSync(outputPath)).get('report.html')!.toString('utf-8')
    const image = html.match(/data:image\/png;base64,([A-Za-z0-9+/=]+)" alt="Exhibit/)
    if (!image) throw new Error('no exhibit image in the report')
    const { data, info } = await sharp(Buffer.from(image[1], 'base64'))
      .removeAlpha()
      .raw()
      .toBuffer({ resolveWithObject: true })
    return {
      legend: legendRows(html).map(([number, , author, note]) => [number, author, note]),
      // The middle of each Redaction this test draws.
      probes: Object.fromEntries(
        Object.entries({ own: 20, member: 80, other: 50 }).map(([name, x]) => {
          const at = (50 * info.width + x) * info.channels
          return [name, [...data.subarray(at, at + 3)]]
        })
      )
    }
  }

  const ownPinShape = (pinId: string, number: number): AnnotationShape => ({
    kind: 'pin',
    id: `shape-${pinId}`,
    pinId,
    number,
    x: 50,
    y: 90
  })

  it("signs the member's rows so that they verify under the member's key", () => {
    receiveLayer(MEMBER, MEMBER_REDACTION, 'Their note')
    const rows = [
      readRow('annotations', { capture_id: captureId }, MEMBER)!,
      readRow('annotation_pins', { id: `${MEMBER}-pin` }, MEMBER)!
    ]
    for (const wire of toWireRows(rows, getInstallationId())) {
      expect(verifyWireRow(wire, keys.get(MEMBER)!.publicKey)).toBe(true)
    }
  })

  it("prints this installation's layer and the member's", async () => {
    receiveLayer(MEMBER, MEMBER_REDACTION, 'Their note')
    const mine = upsertPin({ captureId, body: 'My note' })
    saveAnnotations({
      captureId,
      shapes: [OWN_REDACTION, ownPinShape(mine.id, mine.number)],
      imageWidth: SIZE,
      imageHeight: SIZE
    })

    const { legend, probes } = await report()
    expect(legend).toEqual([
      ['1', 'Test Operator', 'My note'],
      ['1', 'B Member', 'Their note']
    ])
    expect(probes).toEqual({ own: BLACK, member: BLACK, other: WHITE })
    expect(getAnnotations(captureId)).toMatchObject({
      annotations: { shapes: [OWN_REDACTION, ownPinShape(mine.id, mine.number)] },
      pins: [{ id: mine.id, body: 'My note' }]
    })
  })

  it("prints every member's layer when this installation has none, and reads the first alone", async () => {
    receiveLayer(OTHER_MEMBER, OTHER_MEMBER_REDACTION, 'Note of C')
    receiveLayer(MEMBER, MEMBER_REDACTION, 'Note of B')

    const { legend, probes } = await report()
    expect(legend).toEqual([
      ['1', 'B Member', 'Note of B'],
      ['1', 'C Member', 'Note of C']
    ])
    expect(probes).toEqual({ own: WHITE, member: BLACK, other: BLACK })
    expect(getAnnotations(captureId)).toMatchObject({
      annotations: { shapes: [MEMBER_REDACTION], authorHue: 1 },
      pins: [{ id: `${MEMBER}-pin`, body: 'Note of B' }]
    })
  })

  it("writes this installation's layer and pins and leaves the member's rows exactly as received", () => {
    receiveLayer(MEMBER, MEMBER_REDACTION, 'Their note')
    const before = storedRows()
    expect(before).toHaveLength(2)

    const mine = upsertPin({ captureId, body: 'My note' })
    saveAnnotations({
      captureId,
      shapes: [OWN_REDACTION, ownPinShape(mine.id, mine.number)],
      imageWidth: SIZE,
      imageHeight: SIZE
    })
    upsertPin({ captureId, id: mine.id, body: 'My note, edited' })
    saveAnnotations({ captureId, shapes: [], imageWidth: SIZE, imageHeight: SIZE })

    expect(storedRows()).toEqual(before)
    expect(
      getDb()
        .prepare('SELECT shapes_json FROM annotations WHERE author_installation_id IS NULL')
        .pluck()
        .all()
    ).toEqual(['[]'])
  })

  // The editor's save (#2546): a layer left with no annotation is not stored, so it is never read in
  // place of the member's.
  describe('as the editor saves', () => {
    const edit = (...shapes: AnnotationShape[]) =>
      saveEditedLayer({ captureId, shapes, imageWidth: SIZE, imageHeight: SIZE })
    const ownLayers = () =>
      getDb()
        .prepare(
          `SELECT shapes_json, deleted_at IS NOT NULL AS deleted FROM annotations
            WHERE author_installation_id IS NULL`
        )
        .all()
    const share = () =>
      getDb()
        .prepare("UPDATE cases SET shared_at = '2026-12-10T00:00:00.000Z' WHERE id = ?")
        .run(caseId)
    const THEIR_REPORT = {
      legend: [['1', 'B Member', 'Their note']],
      probes: { own: WHITE, member: BLACK, other: WHITE }
    }
    const theirBundle = () =>
      expect(getAnnotations(captureId)).toMatchObject({
        annotations: { shapes: [MEMBER_REDACTION], authorHue: 1 },
        pins: [{ id: `${MEMBER}-pin`, body: 'Their note' }]
      })

    beforeEach(() => receiveLayer(MEMBER, MEMBER_REDACTION, 'Their note'))

    it("prints the member's layer while this installation has drawn nothing", async () => {
      expect(await report()).toEqual(THEIR_REPORT)
      theirBundle()
    })

    it("prints its own layer and the member's with one annotation in it", async () => {
      expect(edit(OWN_REDACTION)?.shapes).toEqual([OWN_REDACTION])
      expect(await report()).toEqual({
        ...THEIR_REPORT,
        probes: { own: BLACK, member: BLACK, other: WHITE }
      })
      expect(getAnnotations(captureId)).toMatchObject({
        annotations: { shapes: [OWN_REDACTION], authorHue: 'accent' },
        pins: []
      })
    })

    it.each([
      ['a Case nobody shared', false],
      ['a Shared Case', true]
    ])(
      "stores no layer for a first annotation undone before its save, and prints the member's, in %s",
      async (_title, shared) => {
        if (shared) share()
        expect(edit()).toBeNull()
        expect(ownLayers()).toEqual([])
        expect(await report()).toEqual(THEIR_REPORT)
        theirBundle()
      }
    )

    // The record a Shared Case keeps is offered to members, so it holds none of what was deleted.
    it.each([
      ['a Case nobody shared', false, []],
      ['a Shared Case', true, [{ shapes_json: '[]', deleted: 1 }]]
    ])(
      "removes its layer when every annotation in it is deleted, and prints the member's, in %s",
      async (_title, shared, left) => {
        if (shared) share()
        const before = storedRows()
        const mine = upsertPin({ captureId, body: 'My note' })
        edit(OWN_REDACTION, ownPinShape(mine.id, mine.number))
        deletePin(mine.id)
        expect(edit()).toBeNull()
        expect(ownLayers()).toEqual(left)
        expect(getCaptureAnnotations(captureId, tempDir).annotations).toBeNull()
        expect(await report()).toEqual(THEIR_REPORT)
        theirBundle()
        expect(storedRows()).toEqual(before)

        // Undo brings the annotation back, and the report prints this installation's beside theirs.
        expect(edit(OWN_REDACTION)?.shapes).toEqual([OWN_REDACTION])
        expect(ownLayers()).toEqual([{ shapes_json: JSON.stringify([OWN_REDACTION]), deleted: 0 }])
        expect((await report()).probes).toEqual({ own: BLACK, member: BLACK, other: WHITE })
      }
    )

    it('refuses an empty save on a Capture this copy does not hold', () => {
      expect(() =>
        saveEditedLayer({ captureId: 'gone', shapes: [], imageWidth: SIZE, imageHeight: SIZE })
      ).toThrow(/which this copy does not hold/)
    })

    it('keeps a stored layer this version cannot draw', () => {
      edit(OWN_REDACTION)
      const newer = JSON.stringify([{ kind: 'from-a-later-release', id: 'x' }])
      getDb()
        .prepare('UPDATE annotations SET shapes_json = ? WHERE author_installation_id IS NULL')
        .run(newer)
      expect(() => edit()).toThrow()
      expect(ownLayers()).toEqual([{ shapes_json: newer, deleted: 0 }])
    })
  })

  it("refuses to write a note on the member's pin, and changes nothing", () => {
    receiveLayer(MEMBER, MEMBER_REDACTION, 'Their note')
    const before = storedRows()
    expect(() => upsertPin({ captureId, id: `${MEMBER}-pin`, body: 'Mine now' })).toThrow(
      /belongs to another member/
    )
    expect(storedRows()).toEqual(before)
  })
})
