import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { createSign, createVerify, generateKeyPairSync } from 'crypto'
import { mkdtempSync, rmSync } from 'fs'
import { join } from 'path'
import { tmpdir } from 'os'
import { closeDatabase, getDb, initDatabase } from '@main/services/db/core'
import { createCase } from '@main/services/db/caseRepo'
import { deleteCapture, insertCapture } from '@main/services/db/captureRepo'
import { upsertCaseMember } from '@main/services/db/caseMemberRepo'
import {
  createNote,
  deleteNote,
  getNote,
  getNoteCount,
  listNotes,
  searchNotes,
  updateNote
} from '@main/services/db/noteRepo'
import {
  addTagToCapture,
  addTagToCaptures,
  addTagToNote,
  createTag,
  deleteTag,
  getTag,
  getTagsForCapture,
  getTagsForNote,
  getTagUsageCountsForCase,
  listTags,
  mergeTags,
  removeTagFromCapture,
  updateTag
} from '@main/services/db/tagRepo'
import {
  deleteAnnotations,
  deletePin,
  deletePinOf,
  getAnnotations,
  getExhibitAnnotations,
  saveAnnotations,
  saveExhibitAnnotations,
  upsertExhibitPin,
  upsertPin
} from '@main/services/annotations'
import { insertExhibit } from '@main/services/db/exhibitRepo'
import { referencesForNote } from '@main/services/db/noteReferenceRepo'
import {
  isInSharedCase,
  isTableSyncedTable,
  maxAuthorVersionInCase,
  maxAuthorVersionInTable,
  maxLocalVersion,
  ROWS_PAGE_LIMIT,
  completeOffer,
  rowsOfAuthorByTable,
  type TableOffer,
  readRow,
  rowsOfAuthorSince,
  type RowFields,
  type SyncedTable
} from '@main/services/db/workingRowRepo'
import {
  allocateLocalVersion,
  applyRemoteRows,
  applyVerifiedTableRows,
  cursorAfter,
  offerPage,
  rowDigest,
  toWireRows,
  verifyTableRows,
  verifyWireRow,
  type RowEnvelope
} from '@main/services/sharing/workingRows'
import type { WireRow } from '@main/services/sharing/messages'
import { canonicalStringify } from '@shared/verify'
import { initStorage } from '@main/services/storage'
import {
  getInstallationId,
  initInstallationId,
  resetInstallationId
} from '@main/services/installationId'
import { getPublicKeyPem, signEntryHash } from '@main/services/signingKey'
import type { CaseMember } from '@shared/types'

// Working-layer rows as evidence of who wrote what (#1512). Frozen here: every
// local write is signed by this installation over the row's canonical
// envelope with a version above every earlier one; a delete in a Shared Case
// tombstones the row and re-signs it while a delete elsewhere removes it;
// readers skip tombstones; only the author edits a row; and a remote row is
// applied only under its author's roster key and above the stored version.

const REMOTE_ID = 'installation-remote-0001'
const REMOTE_KEY = generateKeyPairSync('rsa', {
  modulusLength: 2048,
  publicKeyEncoding: { type: 'spki', format: 'pem' },
  privateKeyEncoding: { type: 'pkcs8', format: 'pem' }
})
const signRemote = (hex: string): string =>
  createSign('sha256').update(hex).sign(REMOTE_KEY.privateKey, 'base64')

interface RawRow {
  author_installation_id: string | null
  version: number
  deleted_at: string | null
  row_signature: string | null
}

describe('working-layer rows (#1512)', () => {
  let tempDir: string
  let caseId: string
  let localId: string

  beforeEach(async () => {
    tempDir = mkdtempSync(join(tmpdir(), 'bb-working-rows-'))
    initStorage(join(tempDir, 'captures'))
    await initDatabase(':memory:')
    resetInstallationId()
    initInstallationId(tempDir)
    localId = getInstallationId()
    caseId = createCase({ name: 'Case' }).id
  })

  afterEach(() => {
    closeDatabase()
    resetInstallationId()
    rmSync(tempDir, { recursive: true, force: true })
  })

  function share(): void {
    getDb()
      .prepare("UPDATE cases SET shared_at = '2026-10-01T00:00:00.000Z' WHERE id = ?")
      .run(caseId)
    const base = { caseId, nodeId: 'node', revokedAtIndex: null }
    upsertCaseMember({
      ...base,
      installationId: localId,
      publicKeyPem: getPublicKeyPem(),
      memberCode: 'LO',
      operatorName: 'Local',
      role: 'owner',
      addedAtIndex: 0
    })
    upsertCaseMember({
      ...base,
      installationId: REMOTE_ID,
      publicKeyPem: REMOTE_KEY.publicKey,
      memberCode: 'RE',
      operatorName: 'Remote',
      role: 'member',
      addedAtIndex: 1
    })
  }

  const roster = (): CaseMember[] =>
    (
      getDb().prepare('SELECT * FROM case_members WHERE case_id = ?').all(caseId) as Array<
        Record<string, unknown>
      >
    ).map((r) => ({
      caseId,
      installationId: r.installation_id as string,
      publicKeyPem: r.public_key_pem as string,
      memberCode: r.member_code as string,
      operatorName: r.operator_name as string,
      nodeId: r.node_id as string,
      role: r.role as 'owner' | 'member',
      addedAtIndex: r.added_at_index as number,
      revokedAtIndex: r.revoked_at_index as number | null
    }))

  function capture(url = 'https://example.com'): string {
    return insertCapture({
      caseId,
      url,
      title: 'Page',
      hash: 'h'.repeat(64),
      timestamp: '2026-10-01T00:00:00.000Z'
    }).id
  }

  function raw(table: SyncedTable, where: string, ...params: unknown[]): RawRow | undefined {
    return getDb()
      .prepare(`SELECT * FROM ${table} WHERE ${where}`)
      .get(...params) as RawRow | undefined
  }

  // A row of the remote member, signed with its key, as the session would
  // hand it to applyRemoteRows; its envelope names this Case unless told
  // otherwise, and no Case for a tag.
  function remoteRow(
    table: SyncedTable,
    fields: RowFields,
    version: number,
    deletedAt: string | null = null,
    rowCase: string | null = table === 'tags' ? null : caseId
  ): WireRow {
    const envelope = { table, author: REMOTE_ID, version, caseId: rowCase, deletedAt, fields }
    return { ...envelope, signature: signRemote(rowDigest(envelope)) }
  }

  const noteFields = (
    id: string,
    title: string,
    overrides: Partial<RowFields> = {}
  ): RowFields => ({
    id,
    case_id: caseId,
    capture_id: null,
    title,
    body: `${title} body`,
    body_doc: null,
    anchor_kind: null,
    anchor_json: null,
    source_url: null,
    screenshot_path: null,
    created_at: '2026-10-01T00:00:00.000Z',
    updated_at: '2026-10-01T00:00:00.000Z',
    ...overrides
  })

  // Scheduled review finding 4: the row signature is a recipe peers on
  // different builds must agree on byte for byte, and a round trip through
  // one build's own digest cannot show that. The envelope below is fixed,
  // its canonical text and SHA-256 were computed outside this module, and the
  // signature is checked with the platform's verifier, not the module's: a
  // change to the envelope's keys, their order or the digest fails here.
  it('signs the fixed envelope to the fixed canonical text and digest, RSA-SHA256 over its hex', () => {
    const envelope: RowEnvelope = {
      table: 'notes',
      author: 'installation-fixed-0001',
      version: 3,
      caseId: 'case-fixed-0001',
      deletedAt: null,
      fields: {
        id: 'note-1',
        case_id: 'case-fixed-0001',
        capture_id: null,
        title: 'Fixed',
        body: 'Fixed body',
        body_doc: null,
        anchor_kind: null,
        anchor_json: null,
        source_url: null,
        screenshot_path: null,
        created_at: '2026-10-01T00:00:00.000Z',
        updated_at: '2026-10-01T00:00:00.000Z'
      }
    }
    const canonical =
      '{"author":"installation-fixed-0001","caseId":"case-fixed-0001","deletedAt":null,' +
      '"fields":{"anchor_json":null,"anchor_kind":null,"body":"Fixed body","body_doc":null,' +
      '"capture_id":null,"case_id":"case-fixed-0001","created_at":"2026-10-01T00:00:00.000Z",' +
      '"id":"note-1","screenshot_path":null,"source_url":null,"title":"Fixed",' +
      '"updated_at":"2026-10-01T00:00:00.000Z"},"table":"notes","version":3}'
    const digest = '567176c22b97359cdbf4b246585c02ecaa9bcc9a8611bf9a2065a38ddc3d6877'
    expect(canonicalStringify(envelope)).toBe(canonical)
    expect(rowDigest(envelope)).toBe(digest)
    const signature = signEntryHash(rowDigest(envelope))
    expect(
      createVerify('sha256').update(digest).verify(getPublicKeyPem(), signature, 'base64')
    ).toBe(true)
    expect(verifyWireRow({ ...envelope, signature }, getPublicKeyPem())).toBe(true)
    // The key order of the envelope as written does not enter the digest.
    expect(rowDigest({ ...envelope, fields: { ...envelope.fields }, version: 3 })).toBe(digest)
    expect(rowDigest({ ...envelope, caseId: null })).not.toBe(digest)
  })

  // #2552 adds tables beside these two and must leave their envelopes as they are, so a layer or
  // pin an older release signed still verifies. Computed outside this module, as above.
  it.each<{ envelope: RowEnvelope; canonical: string; digest: string }>([
    {
      envelope: {
        table: 'annotations',
        author: 'installation-fixed-0001',
        version: 4,
        caseId: 'case-fixed-0001',
        deletedAt: null,
        fields: {
          capture_id: 'capture-fixed-0001',
          schema_version: 1,
          shapes_json:
            '[{"kind":"rect","id":"s1","x":10,"y":20,"w":30,"h":40,"color":"#ef4444","strokeWidth":2}]',
          image_width: 800,
          image_height: 600,
          updated_at: '2026-10-01T00:00:00.000Z',
          updated_by: null
        }
      },
      canonical:
        '{"author":"installation-fixed-0001","caseId":"case-fixed-0001","deletedAt":null,' +
        '"fields":{"capture_id":"capture-fixed-0001","image_height":600,"image_width":800,' +
        '"schema_version":1,"shapes_json":"[{\\"kind\\":\\"rect\\",\\"id\\":\\"s1\\",\\"x\\":10,' +
        '\\"y\\":20,\\"w\\":30,\\"h\\":40,\\"color\\":\\"#ef4444\\",\\"strokeWidth\\":2}]",' +
        '"updated_at":"2026-10-01T00:00:00.000Z","updated_by":null},"table":"annotations",' +
        '"version":4}',
      digest: 'c4281a9642b542b928133c6828d11e85400d19012bc03625135a7f73229d17d6'
    },
    {
      envelope: {
        table: 'annotation_pins',
        author: 'installation-fixed-0001',
        version: 5,
        caseId: 'case-fixed-0001',
        deletedAt: '2026-10-02T00:00:00.000Z',
        fields: {
          id: 'pin-fixed-0001',
          capture_id: 'capture-fixed-0001',
          number: 1,
          body: 'Fixed pin',
          created_at: '2026-10-01T00:00:00.000Z',
          updated_at: '2026-10-01T00:00:00.000Z'
        }
      },
      canonical:
        '{"author":"installation-fixed-0001","caseId":"case-fixed-0001",' +
        '"deletedAt":"2026-10-02T00:00:00.000Z","fields":{"body":"Fixed pin",' +
        '"capture_id":"capture-fixed-0001","created_at":"2026-10-01T00:00:00.000Z",' +
        '"id":"pin-fixed-0001","number":1,"updated_at":"2026-10-01T00:00:00.000Z"},' +
        '"table":"annotation_pins","version":5}',
      digest: '81b16f6f73788c4e266e5dd05d7bc832ca096dd6b73294668b165b4a9ff0c1d6'
    }
  ])(
    'keeps the signed envelope of a Capture $envelope.table row, so an older signature verifies',
    ({ envelope, canonical, digest }) => {
      expect(canonicalStringify(envelope)).toBe(canonical)
      expect(rowDigest(envelope)).toBe(digest)
      const signature = signEntryHash(digest)
      expect(verifyWireRow({ ...envelope, signature }, getPublicKeyPem())).toBe(true)
    }
  )

  // An older release refuses a row of a table it does not know. A `rows` answer that holds a row
  // of a table outside the synced list is refused here as well, however it is signed.
  it('refuses a row of a table outside the synced list, signed or not', () => {
    const envelope = {
      table: 'exhibit_annotation_pins',
      author: getInstallationId(),
      version: 7,
      caseId,
      deletedAt: null,
      fields: {
        id: 'pin-fixed-0002',
        exhibit_id: 'exhibit-fixed-0001',
        number: 1,
        body: 'MV Tern at North Pier',
        created_at: '2026-12-18T00:00:00.000Z',
        updated_at: '2026-12-18T00:00:00.000Z'
      }
    }
    const signature = signEntryHash(rowDigest(envelope as unknown as RowEnvelope))
    expect(verifyWireRow({ ...envelope, signature }, getPublicKeyPem())).toBe(false)
  })

  // The envelopes of the tables #2552 adds, fixed the same way: an image layer or pin signed by
  // this release must verify on every later one. Computed outside this module.
  it.each<{ envelope: RowEnvelope; digest: string }>([
    {
      envelope: {
        table: 'exhibit_annotations',
        author: 'installation-fixed-0001',
        version: 6,
        caseId: 'case-fixed-0001',
        deletedAt: null,
        fields: {
          exhibit_id: 'exhibit-fixed-0001',
          schema_version: 1,
          shapes_json:
            '[{"kind":"arrow","id":"s2","x1":1,"y1":2,"x2":3,"y2":4,"color":"#facc15","strokeWidth":2}]',
          image_width: 4032,
          image_height: 3024,
          updated_at: '2026-12-18T00:00:00.000Z',
          updated_by: null
        }
      },
      digest: 'e4b7a1655cdbe210875b5e3fa0626dfaf3f30c5a11c4826fa7ee50c9f49d2e9a'
    },
    {
      envelope: {
        table: 'exhibit_annotation_pins',
        author: 'installation-fixed-0001',
        version: 7,
        caseId: 'case-fixed-0001',
        deletedAt: null,
        fields: {
          id: 'pin-fixed-0002',
          exhibit_id: 'exhibit-fixed-0001',
          number: 1,
          body: 'MV Tern at North Pier',
          created_at: '2026-12-18T00:00:00.000Z',
          updated_at: '2026-12-18T00:00:00.000Z'
        }
      },
      digest: 'c010de25af7c261ca52be42da93fba6a3403dde379a3c0f0e5cc695837d77e94'
    }
  ])(
    'signs a $envelope.table row over its fixed envelope, verified as a row asked for by name',
    ({ envelope, digest }) => {
      expect(rowDigest(envelope)).toBe(digest)
      const row = { ...envelope, signature: signEntryHash(digest) }
      expect(verifyWireRow(row, getPublicKeyPem(), isTableSyncedTable)).toBe(true)
      expect(verifyWireRow(row, getPublicKeyPem())).toBe(false)
    }
  )

  describe('rows of a table asked for by name (#2552)', () => {
    const IMAGE_ID = '0196f7a2-aaaa-bbbb-cccc-0000000000e1'

    function image(id = IMAGE_ID): string {
      insertExhibit({
        id,
        caseId,
        kind: 'image',
        origin: 'manual-upload',
        name: 'pier.jpg',
        contentHash: 'c'.repeat(64),
        committedAt: '2026-12-18T00:00:00.000Z'
      })
      return id
    }

    const pinFields = (id: string, exhibitId: string, number = 1): RowFields => ({
      id,
      exhibit_id: exhibitId,
      number,
      body: `Pin ${number}`,
      created_at: '2026-12-18T00:00:00.000Z',
      updated_at: '2026-12-18T00:00:00.000Z'
    })

    const remoteTableRow = (
      table: string,
      fields: RowFields,
      version: number,
      rowCase: string = caseId
    ): WireRow => {
      const envelope = {
        table,
        author: REMOTE_ID,
        version,
        caseId: rowCase,
        deletedAt: null,
        fields
      }
      return { ...envelope, signature: signRemote(rowDigest(envelope as unknown as RowEnvelope)) }
    }

    it('signs a local layer and pin on an image Exhibit of a Shared Case', () => {
      share()
      const exhibitId = image()
      saveExhibitAnnotations({ captureId: exhibitId, shapes: [], imageWidth: 10, imageHeight: 10 })
      const pin = upsertExhibitPin({ captureId: exhibitId, body: 'Local' })
      const stored = readRow('exhibit_annotation_pins', { id: pin.id }, null)!
      const [wire] = toWireRows([stored], localId)
      expect(verifyWireRow(wire, getPublicKeyPem(), isTableSyncedTable)).toBe(true)
      expect(wire.caseId).toBe(caseId)
      expect(readRow('exhibit_annotations', { exhibit_id: exhibitId }, null)?.version).toBe(
        stored.version - 1
      )
    })

    it('applies a member pin, and the cursor read is the highest version held', () => {
      share()
      const exhibitId = image()
      const rows = [remoteTableRow('exhibit_annotation_pins', pinFields('p1', exhibitId), 9)]
      const { accepted, refused, refusedByRule } = verifyTableRows(
        rows,
        'exhibit_annotation_pins',
        roster(),
        REMOTE_ID,
        caseId
      )
      expect(refused).toEqual([])
      applyVerifiedTableRows('exhibit_annotation_pins', accepted, caseId, refusedByRule)
      expect(maxAuthorVersionInTable(caseId, REMOTE_ID, 'exhibit_annotation_pins')).toBe(9)
      expect(maxAuthorVersionInTable(caseId, REMOTE_ID, 'exhibit_annotations')).toBe(0)
      expect(maxAuthorVersionInCase(caseId, REMOTE_ID)).toBe(0)
      expect(getDb().prepare('SELECT version FROM table_row_cursors').all()).toEqual([])
    })

    it('refuses a pin naming a Capture, and the stored cursor moves past it', () => {
      share()
      const captureId = capture()
      const exhibitId = image()
      const rows = [
        remoteTableRow('exhibit_annotation_pins', pinFields('p1', captureId), 11),
        remoteTableRow('exhibit_annotation_pins', pinFields('p2', exhibitId, 2), 12)
      ]
      const { accepted, refused, refusedByRule } = verifyTableRows(
        rows,
        'exhibit_annotation_pins',
        roster(),
        REMOTE_ID,
        caseId
      )
      expect(refused.map(({ detail }) => detail)).toEqual([
        expect.stringContaining(`names Capture ${captureId}`)
      ])
      expect(refusedByRule.map(({ version }) => version)).toEqual([11])
      applyVerifiedTableRows('exhibit_annotation_pins', accepted, caseId, refusedByRule)
      expect(
        getDb()
          .prepare(
            'SELECT author_installation_id AS a, table_name AS t, version FROM table_row_cursors'
          )
          .all()
      ).toEqual([{ a: REMOTE_ID, t: 'exhibit_annotation_pins', version: 11 }])
      expect(maxAuthorVersionInTable(caseId, REMOTE_ID, 'exhibit_annotation_pins')).toBe(12)
      expect(getDb().prepare('SELECT id FROM exhibit_annotation_pins').all()).toEqual([
        { id: 'p2' }
      ])
    })

    it('refuses a pin naming a Capture deleted from the Case, as a copy that holds it does', () => {
      share()
      getDb()
        .prepare('INSERT INTO deleted_captures (id, case_id) VALUES (?, ?)')
        .run('capture-gone', caseId)
      const { accepted, refusedByRule } = verifyTableRows(
        [remoteTableRow('exhibit_annotation_pins', pinFields('p9', 'capture-gone'), 23)],
        'exhibit_annotation_pins',
        roster(),
        REMOTE_ID,
        caseId
      )
      expect(accepted).toEqual([])
      expect(refusedByRule.map(({ version }) => version)).toEqual([23])
    })

    it('refuses a layer and a pin naming a document Exhibit, and the stored cursor moves past them', () => {
      share()
      const documentId = '0196f7a2-aaaa-bbbb-cccc-0000000000d1'
      insertExhibit({
        id: documentId,
        caseId,
        kind: 'document',
        origin: 'manual-upload',
        name: 'statement.pdf',
        contentHash: 'd'.repeat(64),
        committedAt: '2026-12-18T00:00:00.000Z'
      })
      const layer = {
        exhibit_id: documentId,
        schema_version: 1,
        shapes_json: '[]',
        image_width: 10,
        image_height: 10,
        updated_at: '2026-12-18T00:00:00.000Z',
        updated_by: null
      }
      for (const [table, fields, version] of [
        ['exhibit_annotations', layer, 21],
        ['exhibit_annotation_pins', pinFields('p6', documentId), 22]
      ] as const) {
        const { accepted, refused, refusedByRule } = verifyTableRows(
          [remoteTableRow(table, fields, version)],
          table,
          roster(),
          REMOTE_ID,
          caseId
        )
        expect(accepted).toEqual([])
        expect(refused.map(({ detail }) => detail)).toEqual([
          expect.stringContaining(`names Exhibit ${documentId}, which is not an image`)
        ])
        applyVerifiedTableRows(table, accepted, caseId, refusedByRule)
      }
      expect(
        getDb().prepare('SELECT table_name AS t, version FROM table_row_cursors ORDER BY t').all()
      ).toEqual([
        { t: 'exhibit_annotation_pins', version: 22 },
        { t: 'exhibit_annotations', version: 21 }
      ])
      expect(getDb().prepare('SELECT COUNT(*) FROM exhibit_annotations').pluck().get()).toBe(0)
      expect(getDb().prepare('SELECT COUNT(*) FROM exhibit_annotation_pins').pluck().get()).toBe(0)
    })

    it('refuses without moving any cursor a row of another table, author, signature or Case', () => {
      share()
      const exhibitId = image()
      const forged = remoteTableRow('exhibit_annotation_pins', pinFields('p3', exhibitId), 13)
      const rows = [
        remoteTableRow('exhibit_annotations', { exhibit_id: exhibitId }, 14),
        {
          ...remoteTableRow('exhibit_annotation_pins', pinFields('p4', exhibitId), 15),
          author: localId
        },
        { ...forged, fields: { ...forged.fields, body: 'Edited' } },
        remoteTableRow('exhibit_annotation_pins', pinFields('p5', exhibitId), 16, 'case-other')
      ]
      const { accepted, refused, refusedByRule } = verifyTableRows(
        rows,
        'exhibit_annotation_pins',
        roster(),
        REMOTE_ID,
        caseId
      )
      expect(accepted).toEqual([])
      expect(refusedByRule).toEqual([])
      expect(refused.map(({ detail }) => detail.replace(/^.*: /, ''))).toEqual([
        'not a row of exhibit_annotation_pins',
        'author not requested',
        'invalid signature',
        `names Case case-other, this session syncs ${caseId}`
      ])
      applyVerifiedTableRows('exhibit_annotation_pins', accepted, caseId, refusedByRule)
      expect(getDb().prepare('SELECT * FROM table_row_cursors').all()).toEqual([])
    })

    // #2577: an id in both pin tables would make Delete on one pin act on the other.
    it('refuses an image pin under the id of a pin on a Capture, and the cursor moves past it', () => {
      share()
      const captureId = capture()
      const mine = upsertPin({ captureId, body: 'Mine' })
      const exhibitId = image()
      const { accepted } = verifyTableRows(
        [
          remoteTableRow('exhibit_annotation_pins', pinFields(mine.id, exhibitId), 18),
          remoteTableRow('exhibit_annotation_pins', pinFields('p7', exhibitId, 2), 17)
        ],
        'exhibit_annotation_pins',
        roster(),
        REMOTE_ID,
        caseId
      )
      const outcome = applyVerifiedTableRows('exhibit_annotation_pins', accepted, caseId)
      expect(outcome.applied).toBe(1)
      expect(outcome.refused.map(({ detail }) => detail)).toEqual([
        expect.stringContaining('collides with a pin of this installation in annotation_pins')
      ])
      expect(getDb().prepare('SELECT id FROM exhibit_annotation_pins').all()).toEqual([
        { id: 'p7' }
      ])
      expect(maxAuthorVersionInTable(caseId, REMOTE_ID, 'exhibit_annotation_pins')).toBe(18)
      deletePinOf(mine.id, captureId)
      expect(getAnnotations(captureId).pins).toEqual([])
    })

    it('refuses a Capture pin under the id of a pin on an image, and takes the rest', () => {
      share()
      const captureId = capture()
      const exhibitId = image()
      const mine = upsertExhibitPin({ captureId: exhibitId, body: 'Mine' })
      const onCapture = (id: string, number: number): RowFields => ({
        id,
        capture_id: captureId,
        number,
        body: `Pin ${number}`,
        created_at: '2026-12-18T00:00:00.000Z',
        updated_at: '2026-12-18T00:00:00.000Z'
      })
      const outcome = applyRemoteRows(
        [
          remoteRow('annotation_pins', onCapture(mine.id, 1), 19),
          remoteRow('annotation_pins', onCapture('p8', 2), 20)
        ],
        roster(),
        new Set([REMOTE_ID]),
        caseId
      )
      expect(outcome.applied).toBe(1)
      expect(outcome.refused.map(({ detail }) => detail)).toEqual([
        expect.stringContaining(
          'collides with a pin of this installation in exhibit_annotation_pins'
        )
      ])
      expect(getDb().prepare('SELECT id FROM annotation_pins').all()).toEqual([{ id: 'p8' }])
      expect(maxAuthorVersionInCase(caseId, REMOTE_ID)).toBe(20)
      deletePinOf(mine.id, exhibitId)
      expect(getExhibitAnnotations(exhibitId).deletedPins).toEqual([1])
    })

    it('rolls back the rows of the table alone when their Exhibit is missing', () => {
      share()
      const layer = {
        exhibit_id: image(),
        schema_version: 1,
        shapes_json: '[]',
        image_width: 10,
        image_height: 10,
        updated_at: '2026-12-18T00:00:00.000Z',
        updated_by: null
      }
      applyVerifiedTableRows(
        'exhibit_annotations',
        verifyTableRows(
          [remoteTableRow('exhibit_annotations', layer, 16)],
          'exhibit_annotations',
          roster(),
          REMOTE_ID,
          caseId
        ).accepted,
        caseId
      )
      const rows = [
        remoteTableRow('exhibit_annotation_pins', pinFields('p5', layer.exhibit_id), 17),
        remoteTableRow('exhibit_annotation_pins', pinFields('p6', 'exhibit-not-held'), 18)
      ]
      const { accepted } = verifyTableRows(
        rows,
        'exhibit_annotation_pins',
        roster(),
        REMOTE_ID,
        caseId
      )
      expect(() => applyVerifiedTableRows('exhibit_annotation_pins', accepted, caseId)).toThrow(
        /neither holds nor records as deleted/
      )
      expect(getDb().prepare('SELECT COUNT(*) FROM exhibit_annotation_pins').pluck().get()).toBe(0)
      expect(maxAuthorVersionInTable(caseId, REMOTE_ID, 'exhibit_annotation_pins')).toBe(0)
      // The layer received before them, in the other table, stays.
      expect(maxAuthorVersionInTable(caseId, REMOTE_ID, 'exhibit_annotations')).toBe(16)
    })
  })

  it('signs every local write over its canonical envelope, with climbing versions', () => {
    const note = createNote({ caseId, title: 'First', body: 'text' })
    const stored = readRow('notes', { id: note.id }, null)!
    expect(stored.author).toBeNull()
    expect(stored.version).toBe(1)
    expect(stored.deletedAt).toBeNull()
    const [wire] = toWireRows([stored], localId)
    expect(wire.author).toBe(localId)
    expect(verifyWireRow(wire, getPublicKeyPem())).toBe(true)
    expect(verifyWireRow(wire, REMOTE_KEY.publicKey)).toBe(false)
    // The signature covers the content: an edit behind the repo's back fails it.
    getDb().prepare("UPDATE notes SET title = 'Edited' WHERE id = ?").run(note.id)
    const edited = toWireRows([readRow('notes', { id: note.id }, null)!], localId)[0]
    expect(verifyWireRow(edited, getPublicKeyPem())).toBe(false)

    const tag = createTag({ name: 'evidence', color: '#22c55e' })
    const cap = capture()
    addTagToCapture({ captureId: cap, tagId: tag.id })
    updateNote({ id: note.id, title: 'Second' })
    expect(readRow('tags', { id: tag.id }, null)!.version).toBe(2)
    expect(readRow('exhibit_tags', { exhibit_id: cap, tag_id: tag.id }, null)!.version).toBe(3)
    expect(readRow('notes', { id: note.id }, null)!.version).toBe(4)
    expect(maxLocalVersion()).toBe(4)
    expect(allocateLocalVersion()).toBe(5)
    // A batch shares one version.
    const other = capture('https://example.com/2')
    addTagToCaptures([cap, other], createTag({ name: 'batch' }).id)
    const versions = (
      getDb()
        .prepare(
          "SELECT version FROM exhibit_tags WHERE tag_id = (SELECT id FROM tags WHERE name = 'batch')"
        )
        .all() as Array<{ version: number }>
    ).map((r) => r.version)
    expect(versions).toEqual([6, 6])
  })

  it('removes a deleted row in a Case nobody shared', () => {
    const note = createNote({ caseId, title: 'Gone', body: '' })
    const tag = createTag({ name: 'gone' })
    const cap = capture()
    addTagToCapture({ captureId: cap, tagId: tag.id })
    expect(deleteNote(note.id)).toBe(true)
    expect(deleteTag(tag.id)).toBe(true)
    expect(raw('notes', 'id = ?', note.id)).toBeUndefined()
    expect(raw('tags', 'id = ?', tag.id)).toBeUndefined()
    expect(raw('exhibit_tags', 'tag_id = ?', tag.id)).toBeUndefined()
    expect(deleteNote(note.id)).toBe(false)
  })

  it('tombstones a deleted row in a Shared Case, re-signed, and every reader skips it', () => {
    share()
    const cap = capture()
    const note = createNote({ caseId, title: 'Deleted later', body: 'searchable words' })
    const tag = createTag({ name: 'tombstone' })
    addTagToCapture({ captureId: cap, tagId: tag.id })
    addTagToNote({ noteId: note.id, tagId: tag.id })
    saveAnnotations({ captureId: cap, shapes: [], imageWidth: 10, imageHeight: 10 })
    const pin = upsertPin({ captureId: cap, body: 'pin' })

    expect(deleteNote(note.id)).toBe(true)
    const noteRow = raw('notes', 'id = ?', note.id)!
    expect(noteRow.deleted_at).not.toBeNull()
    expect(noteRow.version).toBeGreaterThan(1)
    expect(
      verifyWireRow(
        toWireRows([readRow('notes', { id: note.id }, null)!], localId)[0],
        getPublicKeyPem()
      )
    ).toBe(true)
    // The pin's own Note (#2540) is the one note left.
    expect(listNotes(caseId).map((n) => n.id)).toEqual([pin.id])
    expect(getNote(note.id)).toBeUndefined()
    expect(getNoteCount(caseId)).toBe(1)
    expect(searchNotes(caseId, 'searchable')).toEqual([])
    expect(updateNote({ id: note.id, title: 'x' })).toBeUndefined()
    expect(deleteNote(note.id)).toBe(false)

    expect(deleteTag(tag.id)).toBe(true)
    expect(raw('tags', 'id = ?', tag.id)!.deleted_at).not.toBeNull()
    expect(raw('exhibit_tags', 'tag_id = ?', tag.id)!.deleted_at).not.toBeNull()
    expect(raw('note_tags', 'tag_id = ?', tag.id)!.deleted_at).not.toBeNull()
    expect(listTags()).toEqual([])
    expect(getTag(tag.id)).toBeUndefined()
    expect(getTagsForCapture(cap)).toEqual([])
    expect(getTagsForNote(note.id)).toEqual([])
    expect(getTagUsageCountsForCase(caseId)).toEqual({})
    expect(updateTag({ id: tag.id, name: 'renamed' })).toBeUndefined()

    deleteAnnotations(cap)
    expect(raw('annotations', 'capture_id = ?', cap)!.deleted_at).not.toBeNull()
    deletePin(pin.id)
    expect(raw('annotation_pins', 'id = ?', pin.id)!.deleted_at).not.toBeNull()
    // Only its number stays in sight, for the Pins tab's row of a retired number (#2541).
    expect(getAnnotations(cap)).toEqual({ annotations: null, pins: [], deletedPins: [pin.number] })
    // Its Note is deleted with it.
    expect(listNotes(caseId)).toEqual([])
  })

  it('restores a tombstoned application or tag when it is applied or named again', () => {
    share()
    const cap = capture()
    const tag = createTag({ name: 'evidence', color: '#111111' })
    addTagToCapture({ captureId: cap, tagId: tag.id })
    removeTagFromCapture({ captureId: cap, tagId: tag.id })
    const gone = raw('exhibit_tags', 'tag_id = ?', tag.id)!
    expect(gone.deleted_at).not.toBeNull()
    addTagToCapture({ captureId: cap, tagId: tag.id })
    const back = raw('exhibit_tags', 'tag_id = ?', tag.id)!
    expect(back.deleted_at).toBeNull()
    expect(back.version).toBeGreaterThan(gone.version)
    expect(getTagsForCapture(cap).map((t) => t.id)).toEqual([tag.id])
    // Applying it a third time changes nothing.
    addTagToCapture({ captureId: cap, tagId: tag.id })
    expect(raw('exhibit_tags', 'tag_id = ?', tag.id)!.version).toBe(back.version)

    deleteTag(tag.id)
    const again = createTag({ name: 'evidence', color: '#222222' })
    expect(again.id).toBe(tag.id)
    expect(getTag(tag.id)).toEqual({ id: tag.id, name: 'evidence', color: '#222222' })
    expect(raw('tags', 'id = ?', tag.id)!.deleted_at).toBeNull()

    saveAnnotations({ captureId: cap, shapes: [], imageWidth: 1, imageHeight: 1 })
    deleteAnnotations(cap)
    saveAnnotations({ captureId: cap, shapes: [], imageWidth: 2, imageHeight: 2 })
    expect(getAnnotations(cap).annotations?.imageWidth).toBe(2)

    // A pin this installation deleted comes back under its id when it is
    // written again, keeping its number.
    const pin = upsertPin({ captureId: cap, body: 'first' })
    deletePin(pin.id)
    expect(getAnnotations(cap).pins).toEqual([])
    const restored = upsertPin({ id: pin.id, captureId: cap, body: 'again' })
    expect(restored).toMatchObject({ id: pin.id, number: pin.number, body: 'again' })
    expect(getAnnotations(cap).pins.map((p) => p.body)).toEqual(['again'])
    expect(raw('annotation_pins', 'id = ?', pin.id)!.deleted_at).toBeNull()
  })

  it('leaves another member rows to their author: readable, never edited or deleted here', () => {
    share()
    const cap = capture()
    const outcome = applyRemoteRows(
      [
        remoteRow('notes', noteFields('remote-note', 'Theirs'), 1),
        remoteRow(
          'tags',
          { id: 'remote-tag', name: 'theirs', color: null, created_at: '2026-10-01T00:00:00.000Z' },
          2
        ),
        remoteRow('exhibit_tags', { exhibit_id: cap, tag_id: 'remote-tag' }, 3),
        remoteRow(
          'annotations',
          {
            capture_id: cap,
            schema_version: 1,
            shapes_json: '[]',
            image_width: 5,
            image_height: 5,
            updated_at: '2026-10-01T00:00:00.000Z',
            updated_by: null
          },
          4
        ),
        remoteRow(
          'annotation_pins',
          {
            id: 'remote-pin',
            capture_id: cap,
            number: 1,
            body: 'their pin',
            created_at: '2026-10-01T00:00:00.000Z',
            updated_at: '2026-10-01T00:00:00.000Z'
          },
          5
        )
      ],
      roster(),
      new Set([REMOTE_ID]),
      caseId
    )
    expect(outcome).toEqual({ applied: 5, skipped: 0, refused: [] })
    expect(listNotes(caseId).map((n) => n.title)).toEqual(['Theirs'])
    expect(listTags().map((t) => t.name)).toEqual(['theirs'])
    expect(getTagsForCapture(cap).map((t) => t.id)).toEqual(['remote-tag'])

    expect(updateNote({ id: 'remote-note', title: 'Mine now' })).toBeUndefined()
    expect(deleteNote('remote-note')).toBe(false)
    expect(updateTag({ id: 'remote-tag', name: 'mine' })).toBeUndefined()
    expect(deleteTag('remote-tag')).toBe(false)
    expect(
      mergeTags({ sourceId: 'remote-tag', targetId: createTag({ name: 'mine' }).id })
    ).toBeUndefined()
    removeTagFromCapture({ captureId: cap, tagId: 'remote-tag' })
    expect(raw('exhibit_tags', "tag_id = 'remote-tag'")!.deleted_at).toBeNull()
    deleteAnnotations(cap)
    expect(raw('annotations', 'capture_id = ?', cap)!.deleted_at).toBeNull()
    deletePin('remote-pin')
    expect(raw('annotation_pins', "id = 'remote-pin'")!.deleted_at).toBeNull()
    expect(() => upsertPin({ id: 'remote-pin', captureId: cap, body: 'mine' })).toThrow(
      'belongs to another member'
    )
    expect(getNote('remote-note')?.title).toBe('Theirs')

    // Their layer is shown while this installation has none, with their pins
    // and nobody else's; this installation's layer takes over once saved,
    // numbered within itself.
    expect(getAnnotations(cap).annotations?.imageWidth).toBe(5)
    expect(getAnnotations(cap).pins.map((p) => p.body)).toEqual(['their pin'])
    const mine = upsertPin({ captureId: cap, body: 'my pin' })
    expect(mine.number).toBe(1)
    saveAnnotations({ captureId: cap, shapes: [], imageWidth: 9, imageHeight: 9 })
    expect(getAnnotations(cap).annotations?.imageWidth).toBe(9)
    expect(getAnnotations(cap).pins.map((p) => p.body)).toEqual(['my pin'])
  })

  it('stores a received annotation layer holding a kind it does not know as signed (#2529)', () => {
    share()
    const cap = capture()
    const shapes = '[{"kind":"text","id":"t", "text":"Aa"}]'
    const layer = remoteRow(
      'annotations',
      {
        capture_id: cap,
        schema_version: 1,
        shapes_json: shapes,
        image_width: 5,
        image_height: 5,
        updated_at: '2026-10-01T00:00:00.000Z',
        updated_by: null
      },
      1
    )
    expect(applyRemoteRows([layer], roster(), new Set([REMOTE_ID]), caseId)).toEqual({
      applied: 1,
      skipped: 0,
      refused: []
    })
    expect(raw('annotations', 'capture_id = ?', cap)).toMatchObject({
      shapes_json: shapes,
      row_signature: layer.signature
    })
  })

  it('merges this installation applications only, leaving another member application alone', () => {
    share()
    const cap = capture()
    const other = capture('https://example.com/2')
    const source = createTag({ name: 'src' })
    const target = createTag({ name: 'dst', color: '#abcdef' })
    addTagToCapture({ captureId: cap, tagId: source.id })
    addTagToCapture({ captureId: other, tagId: target.id })
    const note = createNote({ caseId, title: 'n', body: '' })
    addTagToNote({ noteId: note.id, tagId: source.id })
    applyRemoteRows(
      [remoteRow('exhibit_tags', { exhibit_id: other, tag_id: source.id }, 1)],
      roster(),
      new Set([REMOTE_ID]),
      caseId
    )

    expect(mergeTags({ sourceId: source.id, targetId: target.id })).toEqual({
      target,
      captureLinks: 2,
      noteLinks: 1
    })
    expect(getTagsForCapture(cap).map((t) => t.id)).toEqual([target.id])
    expect(getTagsForNote(note.id).map((t) => t.id)).toEqual([target.id])
    expect(
      raw(
        'exhibit_tags',
        'exhibit_id = ? AND tag_id = ? AND author_installation_id IS NULL',
        cap,
        source.id
      )!.deleted_at
    ).not.toBeNull()
    expect(raw('tags', 'id = ?', source.id)!.deleted_at).not.toBeNull()
    const theirs = raw(
      'exhibit_tags',
      'exhibit_id = ? AND tag_id = ? AND author_installation_id = ?',
      other,
      source.id,
      REMOTE_ID
    )!
    expect(theirs.deleted_at).toBeNull()
    expect(theirs.version).toBe(1)
  })

  it('applies a remote row only above the stored version, and only under its author key', () => {
    share()
    const first = remoteRow('notes', noteFields('rn', 'v1'), 1)
    const second = remoteRow('notes', noteFields('rn', 'v2'), 2)
    expect(applyRemoteRows([second, first], roster(), new Set([REMOTE_ID]), caseId)).toEqual({
      applied: 2,
      skipped: 0,
      refused: []
    })
    expect(getNote('rn')?.title).toBe('v2')
    expect(maxAuthorVersionInCase(caseId, REMOTE_ID)).toBe(2)
    expect(applyRemoteRows([first, second], roster(), new Set([REMOTE_ID]), caseId)).toEqual({
      applied: 0,
      skipped: 2,
      refused: []
    })
    expect(maxAuthorVersionInCase(caseId, REMOTE_ID)).toBe(2)
    expect(maxAuthorVersionInCase(caseId, 'nobody')).toBe(0)
    const served = rowsOfAuthorSince(caseId, REMOTE_ID, 0)
    expect(served.map((r) => [r.table, r.version])).toEqual([['notes', 2]])
    expect(rowsOfAuthorSince(caseId, REMOTE_ID, 2)).toEqual([])

    const forged = {
      ...remoteRow('notes', noteFields('rn', 'v3'), 3),
      fields: noteFields('rn', 'v3 edited')
    }
    const unsigned = { ...remoteRow('notes', noteFields('rn', 'v4'), 4), signature: 'bm90' }
    const stranger = remoteRow('notes', noteFields('rn2', 'x'), 5)
    const refused = applyRemoteRows(
      [
        forged,
        unsigned,
        { ...stranger, author: 'installation-nobody' },
        remoteRow('selectors' as SyncedTable, { id: 'x' }, 6)
      ],
      roster(),
      new Set([REMOTE_ID, 'installation-nobody']),
      caseId
    )
    expect(refused.applied).toBe(0)
    expect(refused.refused.map((r) => [r.kind, r.detail])).toEqual([
      ['rejected-entry', `notes row of ${REMOTE_ID} at version 3: invalid signature`],
      ['rejected-entry', `notes row of ${REMOTE_ID} at version 4: invalid signature`],
      ['rejected-entry', 'notes row of installation-nobody at version 5: author not on the roster'],
      ['rejected-entry', `selectors row of ${REMOTE_ID} at version 6: table does not sync`]
    ])
    expect(getNote('rn')?.title).toBe('v2')
    const unasked = applyRemoteRows([first], roster(), new Set(), caseId)
    expect(maxAuthorVersionInCase(caseId, REMOTE_ID)).toBe(2)
    expect(unasked.refused[0]?.detail).toBe(
      `notes row of ${REMOTE_ID} at version 1: author not requested`
    )
  })

  it('refuses a collision individually and a batch whose reference is not satisfied', () => {
    share()
    const mine = createNote({ caseId, title: 'Mine', body: '' })
    const collision = applyRemoteRows(
      [
        remoteRow('notes', noteFields(mine.id, 'Taken over'), 1),
        remoteRow('notes', noteFields('unrelated', 'Still arrives'), 2)
      ],
      roster(),
      new Set([REMOTE_ID]),
      caseId
    )
    expect(collision.applied).toBe(1)
    expect(collision.refused[0]?.kind).toBe('rejected-entry')
    expect(collision.refused[0]?.detail).toContain('collides with a row of this installation')
    expect(getNote(mine.id)?.title).toBe('Mine')
    expect(getNote('unrelated')?.title).toBe('Still arrives')

    const cursorBefore = maxAuthorVersionInCase(caseId, REMOTE_ID)
    const dangling = applyRemoteRows(
      [
        remoteRow('notes', noteFields('rn', 'Fine'), 2),
        remoteRow('note_tags', { note_id: 'rn', tag_id: 'no-such-tag' }, 3)
      ],
      roster(),
      new Set([REMOTE_ID]),
      caseId
    )
    expect(dangling.applied).toBe(0)
    expect(dangling.refused[0]?.kind).toBe('peer')
    expect(dangling.refused[0]?.detail).toContain('FOREIGN KEY')
    expect(getNote('rn')).toBeUndefined()
    expect(maxAuthorVersionInCase(caseId, REMOTE_ID)).toBe(cursorBefore)

    // A reference satisfied within the batch lands whatever the order.
    const ordered = applyRemoteRows(
      [
        remoteRow('note_tags', { note_id: 'rn', tag_id: 'rt' }, 6),
        remoteRow(
          'tags',
          { id: 'rt', name: 'remote', color: null, created_at: '2026-10-01T00:00:00.000Z' },
          5
        ),
        remoteRow('notes', noteFields('rn', 'Fine'), 4)
      ],
      roster(),
      new Set([REMOTE_ID]),
      caseId
    )
    expect(ordered).toEqual({ applied: 3, skipped: 0, refused: [] })
    expect(getTagsForNote('rn').map((t) => t.name)).toEqual(['remote'])
  })

  it('refuses applications of a colliding tag without relabelling held notes or Captures', () => {
    share()
    const captureId = capture()
    const tag = createTag({ name: 'Held meaning' })
    const mine = createNote({ caseId, title: 'Held note' })
    const outcome = applyRemoteRows(
      [
        remoteRow('note_tags', { note_id: 'linked', tag_id: tag.id }, 6),
        remoteRow('notes', noteFields(mine.id, 'Different author'), 1),
        remoteRow(
          'tags',
          {
            id: tag.id,
            name: 'Remote meaning',
            color: null,
            created_at: '2026-10-01T00:00:00.000Z'
          },
          2
        ),
        remoteRow('notes', noteFields('linked', 'New note'), 3),
        remoteRow('exhibit_tags', { exhibit_id: captureId, tag_id: tag.id }, 4),
        remoteRow('note_tags', { note_id: mine.id, tag_id: tag.id }, 5),
        remoteRow('notes', noteFields('unrelated', 'Still arrives'), 7)
      ],
      roster(),
      new Set([REMOTE_ID]),
      caseId
    )
    expect(outcome.applied).toBe(2)
    expect(outcome.refused).toHaveLength(5)
    expect(outcome.refused.every(({ kind }) => kind === 'rejected-entry')).toBe(true)
    expect(outcome.refused.find(({ detail }) => detail.startsWith('tags row'))?.detail).toContain(
      'collides with a row of this installation'
    )
    expect(getTag(tag.id)?.name).toBe('Held meaning')
    expect(getNote(mine.id)?.title).toBe('Held note')
    expect(getNote('unrelated')?.title).toBe('Still arrives')
    expect(getTagsForCapture(captureId)).toEqual([])
    expect(getTagsForNote(mine.id)).toEqual([])
    expect(getTagsForNote('linked')).toEqual([])
  })

  // Scheduled review finding 2: a received row was never checked against
  // the Case being synced, so a roster member could write into any Case the
  // receiver holds. The author signs the row's Case in its envelope, and the
  // Case this replica reads for the row must be the same.
  it('refuses a row of another Case, whichever Case its author signed', () => {
    share()
    const elsewhere = createCase({ name: 'Elsewhere' }).id
    const otherCapture = insertCapture({
      caseId: elsewhere,
      url: 'https://example.com/elsewhere',
      title: 'Elsewhere',
      hash: 'e'.repeat(64),
      timestamp: '2026-10-01T00:00:00.000Z'
    }).id
    const planted = [
      // Signed as a row of the other Case.
      remoteRow('notes', noteFields('p1', 'Planted', { case_id: elsewhere }), 1, null, elsewhere),
      // Signed as this Case's, naming the other Case in its own column.
      remoteRow('notes', noteFields('p2', 'Planted', { case_id: elsewhere }), 2),
      // Signed as this Case's, applied to the other Case's Capture.
      remoteRow('exhibit_tags', { exhibit_id: otherCapture, tag_id: 'rt' }, 3),
      remoteRow(
        'annotations',
        {
          capture_id: otherCapture,
          schema_version: 1,
          shapes_json: '[]',
          image_width: 1,
          image_height: 1,
          updated_at: '2026-10-01T00:00:00.000Z',
          updated_by: 'x'
        },
        4
      ),
      remoteRow('tags', { id: 'rt', name: 'r', color: null, created_at: 'x' }, 5, null, caseId)
    ]
    const outcome = applyRemoteRows(planted, roster(), new Set([REMOTE_ID]), caseId)
    expect(outcome.applied).toBe(0)
    expect(outcome.refused.map((r) => r.detail)).toEqual([
      `notes row of ${REMOTE_ID} at version 1: names Case ${elsewhere}, this session syncs ${caseId}`,
      `notes row of ${REMOTE_ID} at version 2: references a row of Case ${elsewhere}`,
      `exhibit_tags row of ${REMOTE_ID} at version 3: references a row of Case ${elsewhere}`,
      `annotations row of ${REMOTE_ID} at version 4: references a row of Case ${elsewhere}`,
      `tags row of ${REMOTE_ID} at version 5: a tag names no Case`
    ])
    expect(listNotes(elsewhere)).toEqual([])
    expect(getTagsForCapture(otherCapture)).toEqual([])
    // The same rows signed for this Case, on this Case's Capture, land.
    const cap = capture()
    const fine = applyRemoteRows(
      [
        remoteRow('tags', { id: 'rt', name: 'r', color: null, created_at: 'x' }, 6),
        remoteRow('notes', noteFields('p3', 'Mine'), 7),
        remoteRow('exhibit_tags', { exhibit_id: cap, tag_id: 'rt' }, 8)
      ],
      roster(),
      new Set([REMOTE_ID]),
      caseId
    )
    expect(fine).toEqual({ applied: 3, skipped: 0, refused: [] })
  })

  it('advances only verified Case-bound foreign-note refusals and rolls back failed batches', () => {
    share()
    const elsewhere = createCase({ name: 'Imported copy' }).id
    const held = createNote({ caseId: elsewhere, title: 'Held elsewhere' })
    const tag = createTag({ name: 'Held tag' })
    const fields = { note_id: held.id, tag_id: tag.id }
    const wrongCase = remoteRow('note_tags', fields, 10, null, elsewhere)
    const invalid = { ...remoteRow('note_tags', fields, 11), signature: 'bm90' }
    const refused = applyRemoteRows([wrongCase, invalid], roster(), new Set([REMOTE_ID]), caseId)
    expect(refused.applied).toBe(0)
    expect(refused.refused).toHaveLength(2)
    expect(maxAuthorVersionInCase(caseId, REMOTE_ID)).toBe(0)

    const bound = applyRemoteRows(
      [remoteRow('note_tags', fields, 12)],
      roster(),
      new Set([REMOTE_ID]),
      caseId
    )
    expect(bound.applied).toBe(0)
    expect(bound.refused[0]?.detail).toContain(`references a row of Case ${elsewhere}`)
    expect(maxAuthorVersionInCase(caseId, REMOTE_ID)).toBe(12)
    const failed = applyRemoteRows(
      [
        remoteRow('notes', noteFields('pending', 'Rolls back'), 13),
        remoteRow('note_tags', { note_id: 'pending', tag_id: 'missing' }, 14),
        remoteRow('note_tags', fields, 15)
      ],
      roster(),
      new Set([REMOTE_ID]),
      caseId
    )
    expect(failed.refused.some(({ kind }) => kind === 'peer')).toBe(true)
    expect(getNote('pending')).toBeUndefined()
    expect(maxAuthorVersionInCase(caseId, REMOTE_ID)).toBe(12)
    expect(getNote(held.id)?.title).toBe('Held elsewhere')
    expect(getTagsForNote(held.id)).toEqual([])
  })

  // Fourth pre-pass, finding 2: a received note was checked on its own
  // case column only, so its Capture column or anchor could name a Capture
  // the receiver holds in another Case, which a local write refuses.
  it('refuses a received note whose Capture or anchor is of another Case', () => {
    share()
    const elsewhere = createCase({ name: 'Elsewhere' }).id
    const otherCapture = insertCapture({
      caseId: elsewhere,
      url: 'https://example.com/elsewhere',
      title: 'Elsewhere',
      hash: 'e'.repeat(64),
      timestamp: '2026-10-01T00:00:00.000Z'
    }).id
    const anchor = (captureId: string): string => JSON.stringify({ kind: 'capture', captureId })
    const outcome = applyRemoteRows(
      [
        remoteRow('notes', noteFields('a1', 'Column', { capture_id: otherCapture }), 1),
        remoteRow(
          'notes',
          noteFields('a2', 'Anchor', { anchor_kind: 'capture', anchor_json: anchor(otherCapture) }),
          2
        ),
        remoteRow('notes', noteFields('a3', 'Broken', { anchor_json: '{' }), 3)
      ],
      roster(),
      new Set([REMOTE_ID]),
      caseId
    )
    expect(outcome.applied).toBe(0)
    expect(outcome.refused.map((r) => r.detail)).toEqual([
      `notes row of ${REMOTE_ID} at version 1: references a row of Case ${elsewhere}`,
      `notes row of ${REMOTE_ID} at version 2: references a row of Case ${elsewhere}`,
      `notes row of ${REMOTE_ID} at version 3: anchor refused: Note anchor is not valid JSON`
    ])
    // This Case's Capture, in the column and the anchor, lands.
    const cap = capture()
    expect(
      applyRemoteRows(
        [
          remoteRow(
            'notes',
            noteFields('a4', 'Here', {
              capture_id: cap,
              anchor_kind: 'capture',
              anchor_json: anchor(cap)
            }),
            4
          )
        ],
        roster(),
        new Set([REMOTE_ID]),
        caseId
      )
    ).toEqual({ applied: 1, skipped: 0, refused: [] })
  })

  it('indexes the Mentions of a received note and clears them on its tombstone', () => {
    share()
    const target = createNote({ caseId, title: 'Target', body: '' })
    const doc = JSON.stringify({
      type: 'doc',
      content: [
        {
          type: 'paragraph',
          content: [
            { type: 'text', text: 'see ' },
            { type: 'mention', attrs: { targetType: 'note', targetId: target.id, label: 'Target' } }
          ]
        }
      ]
    })
    applyRemoteRows(
      [remoteRow('notes', noteFields('rn', 'Citing', { body_doc: doc }), 1)],
      roster(),
      new Set([REMOTE_ID]),
      caseId
    )
    expect(referencesForNote('rn').map((r) => r.targetId)).toEqual([target.id])
    applyRemoteRows(
      [
        remoteRow(
          'notes',
          noteFields('rn', 'Citing', { body_doc: doc }),
          2,
          '2026-10-02T00:00:00.000Z'
        )
      ],
      roster(),
      new Set([REMOTE_ID]),
      caseId
    )
    expect(referencesForNote('rn')).toEqual([])
    applyRemoteRows(
      [remoteRow('notes', noteFields('rn', 'Citing', { body_doc: '{"type":"not-a-doc"}' }), 3)],
      roster(),
      new Set([REMOTE_ID]),
      caseId
    )
    expect(referencesForNote('rn')).toEqual([])
  })

  it('offers every reachable tag whatever the cursor, and the other tables above it only', () => {
    share()
    const cap = capture()
    applyRemoteRows(
      [
        remoteRow(
          'tags',
          { id: 'rt', name: 'remote', color: null, created_at: '2026-10-01T00:00:00.000Z' },
          1
        ),
        remoteRow('notes', noteFields('rn', 'Remote'), 2),
        remoteRow('exhibit_tags', { exhibit_id: cap, tag_id: 'rt' }, 3)
      ],
      roster(),
      new Set([REMOTE_ID]),
      caseId
    )
    expect(rowsOfAuthorSince(caseId, REMOTE_ID, 0).map((r) => [r.table, r.version])).toEqual([
      ['tags', 1],
      ['notes', 2],
      ['exhibit_tags', 3]
    ])
    expect(rowsOfAuthorSince(caseId, REMOTE_ID, 2).map((r) => [r.table, r.version])).toEqual([
      ['tags', 1],
      ['exhibit_tags', 3]
    ])
    expect(rowsOfAuthorSince(caseId, REMOTE_ID, 3).map((r) => [r.table, r.version])).toEqual([
      ['tags', 1]
    ])
    // A tag applied in another Case only is not this Case's to offer.
    const elsewhere = createCase({ name: 'Elsewhere' }).id
    const otherCapture = insertCapture({
      caseId: elsewhere,
      url: 'https://example.com/elsewhere',
      title: 'Elsewhere',
      hash: 'e'.repeat(64),
      timestamp: '2026-10-01T00:00:00.000Z'
    }).id
    applyRemoteRows(
      [
        remoteRow(
          'tags',
          { id: 'rt2', name: 'elsewhere', color: null, created_at: '2026-10-01T00:00:00.000Z' },
          4
        ),
        remoteRow('exhibit_tags', { exhibit_id: otherCapture, tag_id: 'rt2' }, 5)
      ],
      roster(),
      new Set([REMOTE_ID]),
      caseId
    )
    expect(rowsOfAuthorSince(caseId, REMOTE_ID, 3).map((r) => r.table)).toEqual(['tags'])
  })

  // Review finding 5 on this PR, round one: a page is cut from what the
  // tables offer, complete up to the version every incomplete table reached,
  // under a byte budget at a version boundary, and never empty of progress.
  // Round two, findings 1 and 2: a group of rows sharing one version is never
  // split, and no cursor ever moves on a tag.
  describe('offerPage', () => {
    const row = (table: string, version: number, id = `${table}-${version}`): WireRow => ({
      table,
      author: REMOTE_ID,
      version,
      caseId: 'c',
      deletedAt: null,
      fields: { id },
      signature: 's'
    })
    const versions = (page: WireRow[]): Array<[string, number]> =>
      page.map((r) => [r.table, r.version])
    const offer = (rows: WireRow[], complete = true): TableOffer<WireRow> => ({ rows, complete })

    it('stops at the version every incomplete table is complete to', () => {
      const byTable = new Map<string, TableOffer<WireRow>>([
        ['notes', offer([row('notes', 1), row('notes', 4), row('notes', 9)], false)],
        ['annotation_pins', offer([row('annotation_pins', 2), row('annotation_pins', 7)])],
        ['tags', offer([row('tags', 3)])]
      ])
      // notes holds more above 9; pins is complete.
      const page = offerPage(byTable, Number.POSITIVE_INFINITY)
      expect(versions(page.rows)).toEqual([
        ['tags', 3],
        ['notes', 1],
        ['annotation_pins', 2],
        ['notes', 4],
        ['annotation_pins', 7],
        ['notes', 9]
      ])
      expect(page.more).toBe(true)
      // With pins incomplete at 7 and notes at 9, nothing above 7 is complete.
      const both = offerPage(
        new Map([
          ['notes', offer([row('notes', 1), row('notes', 4), row('notes', 9)], false)],
          ['annotation_pins', offer([row('annotation_pins', 2), row('annotation_pins', 7)], false)]
        ]),
        Number.POSITIVE_INFINITY
      )
      expect(versions(both.rows)).toEqual([
        ['notes', 1],
        ['annotation_pins', 2],
        ['notes', 4],
        ['annotation_pins', 7]
      ])
      expect(both.more).toBe(true)
      const complete = offerPage(
        new Map([...byTable].map(([table, o]) => [table, offer(o.rows)])),
        Number.POSITIVE_INFINITY
      )
      expect(complete.rows).toHaveLength(6)
      expect(complete.more).toBe(false)
    })

    it('cuts at a version boundary under the byte budget, always carrying the first group', () => {
      const byTable = new Map<string, TableOffer<WireRow>>([
        [
          'notes',
          offer([row('notes', 1, 'a'), row('notes', 1, 'b'), row('notes', 2), row('notes', 3)])
        ],
        ['tags', offer([row('tags', 1)])]
      ])
      const size = JSON.stringify(row('notes', 1, 'a')).length
      const tight = offerPage(byTable, 1)
      expect(versions(tight.rows)).toEqual([
        ['tags', 1],
        ['notes', 1],
        ['notes', 1]
      ])
      expect(tight.more).toBe(true)
      const three = offerPage(byTable, size * 4 + 10)
      expect(versions(three.rows)).toEqual([
        ['tags', 1],
        ['notes', 1],
        ['notes', 1],
        ['notes', 2]
      ])
      expect(three.more).toBe(true)
      const all = offerPage(byTable, size * 10)
      expect(all.rows).toHaveLength(5)
      expect(all.more).toBe(false)
      expect(offerPage(new Map(), 1)).toEqual({ rows: [], more: false })
    })

    it('moves the cursor on cursor-bound rows only', () => {
      expect(cursorAfter([row('tags', 9), row('notes', 2), row('notes', 1)], 0)).toBe(2)
      expect(cursorAfter([row('tags', 9)], 3)).toBe(3)
      expect(cursorAfter([], 5)).toBe(5)
    })
  })

  describe('completeOffer', () => {
    const v = (...versions: number[]): Array<{ version: number }> =>
      versions.map((version) => ({ version }))

    it('keeps a fetch within the limit whole', () => {
      expect(completeOffer(v(1, 2, 3), 3, () => [])).toEqual({ rows: v(1, 2, 3), complete: true })
      expect(completeOffer([], 3, () => [])).toEqual({ rows: [], complete: true })
    })

    it('drops a trailing group the fetch may have split', () => {
      expect(completeOffer(v(1, 2, 3, 3), 3, () => [])).toEqual({ rows: v(1, 2), complete: false })
      expect(completeOffer(v(1, 2, 3, 4), 3, () => [])).toEqual({
        rows: v(1, 2, 3),
        complete: false
      })
    })

    it('reads a group longer than the limit whole', () => {
      // Three applications written in one action share one version.
      expect(
        completeOffer(v(5, 5, 5), 2, (version) => v(version, version, version, version))
      ).toEqual({ rows: v(5, 5, 5, 5), complete: false })
    })
  })

  it('reads whole version groups of each cursor-bound table, and every tag', () => {
    share()
    const caps = [1, 2, 3].map((n) => capture(`https://example.com/${n}`))
    applyRemoteRows(
      [
        remoteRow(
          'tags',
          { id: 'rt', name: 'remote', color: null, created_at: '2026-10-01T00:00:00.000Z' },
          1
        ),
        remoteRow('notes', noteFields('rn1', 'one'), 2),
        remoteRow('notes', noteFields('rn2', 'two'), 3),
        remoteRow('notes', noteFields('rn3', 'three'), 4),
        // One batch of applications sharing one version, longer than the limit below.
        ...caps.map((cap) => remoteRow('exhibit_tags', { exhibit_id: cap, tag_id: 'rt' }, 5))
      ],
      roster(),
      new Set([REMOTE_ID]),
      caseId
    )
    const versions = (offer: TableOffer | undefined): number[] =>
      offer === undefined ? [] : offer.rows.map((r) => r.version)
    const first = rowsOfAuthorByTable(caseId, REMOTE_ID, 0, 2)
    expect(versions(first.get('notes'))).toEqual([2, 3])
    expect(first.get('notes')?.complete).toBe(false)
    expect(first.get('tags')).toMatchObject({ complete: true })
    expect(versions(first.get('tags'))).toEqual([1])
    expect(versions(first.get('exhibit_tags'))).toEqual([5, 5, 5])
    expect(first.get('exhibit_tags')?.complete).toBe(false)
    const second = rowsOfAuthorByTable(caseId, REMOTE_ID, 3, 2)
    expect(second.get('notes')).toMatchObject({ complete: true })
    expect(versions(second.get('notes'))).toEqual([4])
    expect(rowsOfAuthorByTable(caseId, REMOTE_ID, 5, 2).get('exhibit_tags')).toEqual({
      rows: [],
      complete: true
    })
    expect(ROWS_PAGE_LIMIT).toBeGreaterThan(0)

    // Paged as the session pages: every application lands, none twice.
    const wire = (since: number): Map<string, TableOffer<WireRow>> =>
      new Map(
        [...rowsOfAuthorByTable(caseId, REMOTE_ID, since, 2)].map(([table, offer]) => [
          table,
          { rows: toWireRows(offer.rows, REMOTE_ID), complete: offer.complete }
        ])
      )
    const seen: Array<[string, number]> = []
    let since = 0
    for (let pages = 0; pages < 10; pages++) {
      const page = offerPage(wire(since), Number.POSITIVE_INFINITY)
      for (const r of page.rows) if (r.table !== 'tags') seen.push([r.table, r.version])
      const top = cursorAfter(page.rows, since)
      if (!page.more || top <= since) break
      since = top
    }
    expect(seen).toEqual([
      ['notes', 2],
      ['notes', 3],
      ['notes', 4],
      ['exhibit_tags', 5],
      ['exhibit_tags', 5],
      ['exhibit_tags', 5]
    ])

    // The persistent cursor reads the cursor-bound tables only: a tag at a
    // higher version than any other row must not move it.
    expect(maxAuthorVersionInCase(caseId, REMOTE_ID)).toBe(5)
    applyRemoteRows(
      [
        remoteRow(
          'tags',
          { id: 'rt9', name: 'later', color: null, created_at: '2026-10-01T00:00:00.000Z' },
          9
        ),
        remoteRow('exhibit_tags', { exhibit_id: caps[0], tag_id: 'rt9' }, 6)
      ],
      roster(),
      new Set([REMOTE_ID]),
      caseId
    )
    expect(maxAuthorVersionInCase(caseId, REMOTE_ID)).toBe(6)
  })

  it('filters unreachable references before page bounds and keeps whole eligible groups', () => {
    share()
    const caps = [1, 2, 3].map((n) => capture(`https://example.com/${n}`))
    const result = applyRemoteRows(
      [
        remoteRow(
          'tags',
          { id: 'rt', name: 'remote', color: null, created_at: '2026-10-01T00:00:00.000Z' },
          1
        ),
        remoteRow('notes', noteFields('hidden1', 'local', { capture_id: caps[0] }), 1),
        remoteRow('notes', noteFields('hidden2', 'local', { capture_id: caps[0] }), 2),
        remoteRow('notes', noteFields('loose', 'loose'), 3),
        remoteRow('notes', noteFields('shared', 'shared', { capture_id: caps[1] }), 4),
        remoteRow('note_tags', { note_id: 'hidden1', tag_id: 'rt' }, 5),
        ...caps.map((cap) => remoteRow('exhibit_tags', { exhibit_id: cap, tag_id: 'rt' }, 6))
      ],
      roster(),
      new Set([REMOTE_ID]),
      caseId
    )
    expect(result.refused).toEqual([])
    const membersHold = new Set(caps.slice(1))
    const first = rowsOfAuthorByTable(caseId, REMOTE_ID, 0, 1, membersHold)
    expect(first.get('notes')).toMatchObject({
      rows: [{ fields: { id: 'loose' } }],
      complete: false
    })
    expect(first.get('note_tags')).toEqual({ rows: [], complete: true })
    expect(first.get('exhibit_tags')?.rows.map(({ fields }) => fields.exhibit_id)).toEqual(
      caps.slice(1)
    )
    expect(first.get('exhibit_tags')?.complete).toBe(false)
    expect(first.get('tags')?.rows).toHaveLength(1)
    const next = rowsOfAuthorByTable(caseId, REMOTE_ID, 3, 1, membersHold)
    expect(next.get('notes')).toMatchObject({
      rows: [{ fields: { id: 'shared' } }],
      complete: true
    })
    expect(rowsOfAuthorByTable(caseId, REMOTE_ID, 0, 1, new Set()).get('notes')).toMatchObject({
      rows: [{ fields: { id: 'loose' } }],
      complete: true
    })
  })

  // Rows on a deleted Capture (#1877): another member's stay as signed, under
  // the Case they name, and this installation's own are tombstoned.
  describe('a deleted Capture of a Shared Case', () => {
    // A Capture its chain anchors, as every Capture another member can hold is.
    const chainedCapture = (): string =>
      insertCapture({
        caseId,
        url: 'https://example.com',
        title: 'Page',
        hash: 'h'.repeat(64),
        timestamp: '2026-10-01T00:00:00.000Z',
        format: 'mhtml',
        manifestIndex: 1
      }).id
    const layer = (cap: string): RowFields => ({
      capture_id: cap,
      schema_version: 1,
      shapes_json: '[]',
      image_width: 5,
      image_height: 5,
      updated_at: '2026-10-01T00:00:00.000Z',
      updated_by: null
    })
    const pin = (id: string, cap: string): RowFields => ({
      id,
      capture_id: cap,
      number: 1,
      body: 'their pin',
      created_at: '2026-10-01T00:00:00.000Z',
      updated_at: '2026-10-01T00:00:00.000Z'
    })
    const tagRow: RowFields = {
      id: 'remote-tag',
      name: 'theirs',
      color: null,
      created_at: '2026-10-01T00:00:00.000Z'
    }

    // The remote member's layer, pin, tag and application on a Capture, and
    // this installation's own, with the remote rows as stored.
    function rowsOnCapture(cap: string): Record<string, unknown[]> {
      const outcome = applyRemoteRows(
        [
          remoteRow('annotations', layer(cap), 1),
          remoteRow('annotation_pins', pin('remote-pin', cap), 2),
          remoteRow('tags', tagRow, 3),
          remoteRow('exhibit_tags', { exhibit_id: cap, tag_id: 'remote-tag' }, 4)
        ],
        roster(),
        new Set([REMOTE_ID]),
        caseId
      )
      expect(outcome.refused).toEqual([])
      return remoteRaw()
    }

    const remoteRaw = (): Record<string, unknown[]> =>
      Object.fromEntries(
        (['annotations', 'annotation_pins', 'tags', 'exhibit_tags'] as const).map((table) => [
          table,
          getDb()
            .prepare(`SELECT * FROM ${table} WHERE author_installation_id = ? ORDER BY rowid`)
            .all(REMOTE_ID)
        ])
      )

    it("deleteCapture in a Shared Case tombstones this installation's rows on it at one version and leaves another member's as signed", () => {
      share()
      const cap = chainedCapture()
      const before = rowsOnCapture(cap)
      saveAnnotations({ captureId: cap, shapes: [], imageWidth: 9, imageHeight: 9 })
      const mine = upsertPin({ captureId: cap, body: 'my pin' })
      const tag = createTag({ name: 'mine' })
      addTagToCapture({ captureId: cap, tagId: tag.id })
      const note = createNote({ caseId, captureId: cap, title: 'Mine', body: '' })

      expect(deleteCapture(cap)).toBe(true)

      expect(remoteRaw()).toEqual(before)
      const own = [
        readRow('annotations', { capture_id: cap }, null)!,
        readRow('annotation_pins', { id: mine.id }, null)!,
        readRow('exhibit_tags', { exhibit_id: cap, tag_id: tag.id }, null)!
      ]
      expect(own.map((row) => row.deletedAt === null)).toEqual([false, false, false])
      expect(new Set(own.map((row) => row.version)).size).toBe(1)
      for (const row of own) {
        const [wire] = toWireRows([row], localId)
        expect(wire.caseId).toBe(caseId)
        expect(verifyWireRow(wire, getPublicKeyPem())).toBe(true)
      }
      expect(getNote(note.id)?.captureId).toBe(cap)
      expect(getDb().prepare('SELECT id, case_id FROM deleted_captures').all()).toEqual([
        { id: cap, case_id: caseId }
      ])
      // The tag still reaches the Case, through the kept application.
      expect(getTagUsageCountsForCase(caseId)).toEqual({})
      expect(getAnnotations(cap)).toEqual({ annotations: null, pins: [], deletedPins: [] })
    })

    it("offers and counts another member's rows on a deleted Capture under the Case it signed", () => {
      share()
      const cap = chainedCapture()
      rowsOnCapture(cap)
      const cursor = maxAuthorVersionInCase(caseId, REMOTE_ID)

      deleteCapture(cap)

      const offered = rowsOfAuthorSince(caseId, REMOTE_ID, 0)
      expect(offered.map((row) => row.table).sort()).toEqual(
        ['annotation_pins', 'annotations', 'exhibit_tags', 'tags'].sort()
      )
      for (const wire of toWireRows(offered, localId)) {
        expect(wire.caseId).toBe(wire.table === 'tags' ? null : caseId)
        expect(verifyWireRow(wire, REMOTE_KEY.publicKey)).toBe(true)
      }
      expect(maxAuthorVersionInCase(caseId, REMOTE_ID)).toBe(cursor)
      expect(isInSharedCase('annotations', { capture_id: cap })).toBe(true)
      expect(isInSharedCase('annotation_pins', { id: 'remote-pin' })).toBe(true)
      expect(isInSharedCase('exhibit_tags', { exhibit_id: cap, tag_id: 'remote-tag' })).toBe(true)
      expect(isInSharedCase('tags', { id: 'remote-tag' })).toBe(true)

      // The remote member's later tombstone on it lands.
      const later = applyRemoteRows(
        [remoteRow('annotation_pins', pin('remote-pin', cap), 5, '2026-10-02T00:00:00.000Z')],
        roster(),
        new Set([REMOTE_ID]),
        caseId
      )
      expect(later).toEqual({ applied: 1, skipped: 0, refused: [] })
      expect(readRow('annotation_pins', { id: 'remote-pin' }, REMOTE_ID)?.deletedAt).not.toBeNull()
    })

    it("does not count another member's application kept on a deleted Capture as a merged link", () => {
      share()
      const gone = chainedCapture()
      const live = chainedCapture()
      rowsOnCapture(gone)
      const source = createTag({ name: 'mine' })
      addTagToCapture({ captureId: live, tagId: source.id })
      deleteCapture(gone)

      expect(mergeTags({ sourceId: source.id, targetId: 'remote-tag' })?.captureLinks).toBe(1)
    })

    // Review finding on #1877: a legacy html Capture has no chain entry, so no peer holds it,
    // and a tombstone of it could never be placed by any other copy. The local record keeps the
    // id dead for the note that keeps its link.
    it("removes this installation's rows on a Capture with no chain entry and records it locally", () => {
      share()
      const legacy = capture()
      saveAnnotations({ captureId: legacy, shapes: [], imageWidth: 9, imageHeight: 9 })
      upsertPin({ captureId: legacy, body: 'my pin' })
      const tag = createTag({ name: 'mine' })
      addTagToCapture({ captureId: legacy, tagId: tag.id })
      getDb().prepare('UPDATE exhibit_tags SET row_signature = NULL').run()
      const note = createNote({ caseId, captureId: legacy, title: 'Mine', body: '' })

      expect(deleteCapture(legacy)).toBe(true)

      for (const table of ['annotations', 'annotation_pins'] as const) {
        expect(raw(table, 'capture_id = ?', legacy)).toBeUndefined()
      }
      expect(raw('exhibit_tags', 'exhibit_id = ?', legacy)).toBeUndefined()
      expect(getDb().prepare('SELECT * FROM deleted_captures').all()).toEqual([
        { id: legacy, case_id: caseId, chain_author: null }
      ])
      expect(rowsOfAuthorSince(caseId, null, 0).filter((row) => row.table !== 'notes')).toEqual([])
      expect(getNote(note.id)?.captureId).toBe(legacy)
    })

    it('refuses a row naming a Capture recorded deleted in another Case', () => {
      share()
      const other = createCase({ name: 'Other' }).id
      getDb()
        .prepare("UPDATE cases SET shared_at = '2026-10-01T00:00:00.000Z' WHERE id = ?")
        .run(other)
      const elsewhere = insertCapture({
        caseId: other,
        url: 'https://example.com/other',
        title: 'Other',
        hash: 'o'.repeat(64),
        timestamp: '2026-10-01T00:00:00.000Z',
        format: 'mhtml',
        manifestIndex: 1
      }).id
      deleteCapture(elsewhere)

      const outcome = applyRemoteRows(
        [
          remoteRow('annotations', layer(elsewhere), 1),
          remoteRow('notes', noteFields('rn', 'Cross', { capture_id: elsewhere }), 2)
        ],
        roster(),
        new Set([REMOTE_ID]),
        caseId
      )
      expect(outcome.applied).toBe(0)
      expect(outcome.refused.map((r) => r.detail)).toEqual([
        `annotations row of ${REMOTE_ID} at version 1: references a row of Case ${other}`,
        `notes row of ${REMOTE_ID} at version 2: references a row of Case ${other}`
      ])
    })

    it('holds back a received annotation on a Capture this database neither holds nor records', () => {
      share()
      const outcome = applyRemoteRows(
        [
          remoteRow('notes', noteFields('rn', 'Fine'), 1),
          remoteRow('annotations', layer('no-such-capture'), 2)
        ],
        roster(),
        new Set([REMOTE_ID]),
        caseId
      )
      expect(outcome.applied).toBe(0)
      expect(outcome.refused[0]?.kind).toBe('peer')
      expect(outcome.refused[0]?.detail).toContain('FOREIGN KEY')
      expect(outcome.refused[0]?.detail).toContain('names Capture no-such-capture')
      expect(getNote('rn')).toBeUndefined()
    })
  })
})
