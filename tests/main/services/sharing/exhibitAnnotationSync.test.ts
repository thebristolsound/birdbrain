import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { mkdtempSync, rmSync } from 'fs'
import { join } from 'path'
import { tmpdir } from 'os'
import { closeDatabase, getDb } from '@main/services/db/core'
import { insertExhibit } from '@main/services/db/exhibitRepo'
import { createNote, getNote, listNotes, searchPinNotes } from '@main/services/db/noteRepo'
import { addTagToCapture, addTagToNote, createTag, listTags } from '@main/services/db/tagRepo'
import {
  getExhibitAnnotations,
  saveExhibitAnnotations,
  upsertExhibitPin
} from '@main/services/annotations'
import {
  maxAuthorVersionInCase,
  maxAuthorVersionInTable,
  ownUnsignedRowsInCase
} from '@main/services/db/workingRowRepo'
import { createCase } from '@main/services/db/caseRepo'
import { allocateLocalVersion, signLocalRow } from '@main/services/sharing/workingRows'
import { getSyncState, resetSyncStateMemory } from '@main/services/sharing/syncState'
import { resetInstallationId } from '@main/services/installationId'
import { resetSigningKey } from '@main/services/signingKey'
import type { WireRow } from '@main/services/sharing/messages'
import {
  activate,
  addDocument,
  addImage,
  appendOwnChainLine,
  asOlderListener,
  createPeer,
  memberAddBody,
  pull,
  recordSource,
  seedSharedCase,
  TIME,
  type Peer,
  type RecordedSource
} from '../../../helpers/syncPeers'
import type { AnnotationShape } from '@shared/types'

// Annotations on image Exhibits travel by a request of their own (#2552, docs/specs/
// 2026-12-17-annotation-storage-design.md, "How these rows travel instead"). The five cases of
// the design's table run twice: first with the author's image pins offered in a `rows` answer,
// as they would travel without the new request, to a listener that does not know it; then
// against the author updated, which offers them by name. The receiver refuses a row of a table
// outside the `rows` list, as an older release refuses a table it does not know.

const CASE_ID = '0196f7a2-aaaa-bbbb-cccc-000000002552'

// The live pins stored on the image, whoever wrote them. The editor lists only the shown
// layer's author's pins, and a member with no layer of their own is shown no other member's.
const pinsOn = (exhibitId: string): string[] =>
  (
    getDb()
      .prepare(
        `SELECT body FROM exhibit_annotation_pins
          WHERE exhibit_id = ? AND deleted_at IS NULL ORDER BY number, body`
      )
      .all(exhibitId) as { body: string }[]
  ).map(({ body }) => body)

const noteTitles = (): string[] =>
  listNotes(CASE_ID)
    .map(({ title }) => title)
    .sort()

// A pin on an image as #2552 wrote it, with no Note beside it: the table's cases are about the
// pin's row alone, and a Note at its version would be one more row in each.
function pinAlone(params: { captureId: string; body: string }) {
  const pin = upsertExhibitPin(params)
  getDb().prepare('DELETE FROM notes WHERE id = ?').run(pin.id)
  return pin
}

// The author's rows as a source on a release from before #2552 would offer them if the image
// tables were synced tables: in its `rows` answers, beside the others.
function withoutTheRequest(source: RecordedSource): RecordedSource {
  for (const byAuthor of source.tableRows.values()) {
    for (const [author, rows] of byAuthor) {
      source.rows.set(author, [...(source.rows.get(author) ?? []), ...rows])
    }
  }
  source.tableRows.clear()
  return source
}

const older = (source: RecordedSource, pageBytes?: number) =>
  pull(CASE_ID, source, {}, pageBytes === undefined ? {} : { pageBytes }, undefined, (stream) =>
    asOlderListener(stream)
  )

describe('annotations on image Exhibits between members (#2552)', () => {
  let root: string
  let A: Peer
  let B: Peer
  let C: Peer

  beforeEach(async () => {
    root = mkdtempSync(join(tmpdir(), 'bb-exhibit-annotation-sync-'))
    A = await createPeer(root, 'alice', 'Alice Owner', 'AL')
    B = await createPeer(root, 'bob', 'Bob Member', 'BO')
    C = await createPeer(root, 'carol', 'Carol Member', 'CA')
    for (const peer of [A, B, C]) {
      await activate(peer)
      seedSharedCase(CASE_ID, A, [B, C])
    }
    await activate(A)
    appendOwnChainLine(CASE_ID, memberAddBody(CASE_ID, A, 'owner', A))
    appendOwnChainLine(CASE_ID, memberAddBody(CASE_ID, B, 'member', A))
    appendOwnChainLine(CASE_ID, memberAddBody(CASE_ID, C, 'member', A))
  })

  afterEach(() => {
    closeDatabase()
    resetInstallationId()
    resetSigningKey()
    resetSyncStateMemory()
    rmSync(root, { recursive: true, force: true })
  })

  const refusedAsUnknown = (version: number) => ({
    kind: 'rejected-entry',
    detail: `exhibit_annotation_pins row of ${A.installationId} at version ${version}: table does not sync`,
    installationId: A.installationId
  })

  it('case 1: a pin at the version of a Note is lost without the request, and arrives with it', async () => {
    await activate(A)
    const { exhibitId } = addImage(CASE_ID, A, 1)
    const note = createNote({ caseId: CASE_ID, title: 'Beside the pin', body: '' })
    const pin = pinAlone({ captureId: exhibitId, body: 'Moored at North Pier' })
    const version = allocateLocalVersion()
    signLocalRow('notes', { id: note.id }, { version })
    signLocalRow('exhibit_annotation_pins', { id: pin.id }, { version })
    const before = withoutTheRequest(recordSource(CASE_ID, A))

    await activate(B)
    expect((await older(before)).errors).toEqual([refusedAsUnknown(version)])
    expect(noteTitles()).toEqual(['Beside the pin'])
    expect(maxAuthorVersionInCase(CASE_ID, A.installationId)).toBe(version)
    expect((await older(before)).errors).toEqual([])
    expect(pinsOn(exhibitId)).toEqual([])

    await activate(A)
    const updated = recordSource(CASE_ID, A)
    await activate(B)
    expect((await pull(CASE_ID, updated)).errors).toEqual([])
    expect(pinsOn(exhibitId)).toEqual(['Moored at North Pier'])
    expect(maxAuthorVersionInTable(CASE_ID, A.installationId, 'exhibit_annotation_pins')).toBe(
      version
    )
  })

  it('case 2: a Note above the pin moves the cursor past it without the request, and not with it', async () => {
    await activate(A)
    const { exhibitId } = addImage(CASE_ID, A, 1)
    createNote({ caseId: CASE_ID, title: 'First', body: '' })
    const pin = pinAlone({ captureId: exhibitId, body: 'Pin between the notes' })
    const last = createNote({ caseId: CASE_ID, title: 'Second', body: '' })
    const pinVersion = Number(
      (
        getDb().prepare('SELECT version FROM exhibit_annotation_pins WHERE id = ?').get(pin.id) as {
          version: number
        }
      ).version
    )
    const before = withoutTheRequest(recordSource(CASE_ID, A))

    await activate(B)
    expect((await older(before)).errors).toEqual([refusedAsUnknown(pinVersion)])
    const passed = maxAuthorVersionInCase(CASE_ID, A.installationId)
    expect(passed).toBeGreaterThan(pinVersion)
    expect(getNote(last.id)?.title).toBe('Second')
    expect(pinsOn(exhibitId)).toEqual([])

    await activate(A)
    const updated = recordSource(CASE_ID, A)
    await activate(B)
    expect((await pull(CASE_ID, updated)).errors).toEqual([])
    expect(pinsOn(exhibitId)).toEqual(['Pin between the notes'])
    expect(maxAuthorVersionInCase(CASE_ID, A.installationId)).toBe(passed)
  })

  it('case 3: the newest row is refused in every session without the request, and lands once with it', async () => {
    await activate(A)
    const { exhibitId } = addImage(CASE_ID, A, 1)
    createNote({ caseId: CASE_ID, title: 'Older note', body: '' })
    const pin = pinAlone({ captureId: exhibitId, body: 'Newest' })
    const before = withoutTheRequest(recordSource(CASE_ID, A))
    const [pinRow] = before.rows.get(A.installationId)!.filter((row) => row.fields.id === pin.id)

    await activate(B)
    for (let session = 0; session < 3; session++) {
      expect((await older(before)).errors).toEqual([refusedAsUnknown(pinRow.version)])
    }
    expect(getSyncState(CASE_ID).lastError?.kind).toBe('rejected-entry')

    await activate(A)
    const updated = recordSource(CASE_ID, A)
    await activate(B)
    for (let session = 0; session < 2; session++) {
      expect((await pull(CASE_ID, updated)).errors).toEqual([])
    }
    expect(pinsOn(exhibitId)).toEqual(['Newest'])
  })

  it('case 4: an updated member receives every row after an older relay', async () => {
    await activate(A)
    const { exhibitId } = addImage(CASE_ID, A, 1)
    pinAlone({ captureId: exhibitId, body: 'Relayed past' })
    createNote({ caseId: CASE_ID, title: 'Above the pin', body: '' })
    const author = recordSource(CASE_ID, A)
    const authorBefore = withoutTheRequest(recordSource(CASE_ID, A))

    // Bob is the older member: he refuses the pin and keeps the note.
    await activate(B)
    await older(authorBefore)
    expect(pinsOn(exhibitId)).toEqual([])
    const relay = recordSource(CASE_ID, B)

    // Carol is updated. The older relay ends at the request, and the session is a success.
    await activate(C)
    const relayed = await older(relay)
    expect(relayed.errors).toEqual([])
    expect(getSyncState(CASE_ID).lastError).toBeNull()
    expect(noteTitles()).toEqual(['Above the pin'])
    expect(maxAuthorVersionInTable(CASE_ID, A.installationId, 'exhibit_annotation_pins')).toBe(0)

    // Without the request she would ask the author above the note and never get the pin.
    expect((await older(authorBefore)).errors).toEqual([])
    expect(pinsOn(exhibitId)).toEqual([])
    // With it she asks for the pin's table from 0.
    expect((await pull(CASE_ID, author)).errors).toEqual([])
    expect(pinsOn(exhibitId)).toEqual(['Relayed past'])
  })

  it('case 5: refused rows that fill a page stop the cursor without the request, and not with it', async () => {
    await activate(A)
    const { exhibitId } = addImage(CASE_ID, A, 1)
    createNote({ caseId: CASE_ID, title: 'Note 1', body: '' })
    pinAlone({ captureId: exhibitId, body: 'x'.repeat(900) })
    createNote({ caseId: CASE_ID, title: 'Note 2', body: '' })
    createNote({ caseId: CASE_ID, title: 'Note 3', body: '' })
    const before = withoutTheRequest(recordSource(CASE_ID, A))

    await activate(B)
    for (let session = 0; session < 3; session++) await older(before, 900)
    expect(noteTitles()).toEqual(['Note 1'])

    await activate(A)
    const updated = recordSource(CASE_ID, A)
    // The pages of the updated author no longer carry the pin.
    expect(updated.rows.get(A.installationId)!.map(({ table }) => table)).toEqual([
      'notes',
      'notes',
      'notes'
    ])
    await activate(B)
    expect((await pull(CASE_ID, updated, {}, { pageBytes: 900 })).errors).toEqual([])
    expect(noteTitles()).toEqual(['Note 1', 'Note 2', 'Note 3'])
    expect(pinsOn(exhibitId)).toEqual(['x'.repeat(900)])
  })

  it('brings a layer and its pins across under the author signature, and a tombstone after them', async () => {
    await activate(A)
    const { exhibitId, contentHash } = addImage(CASE_ID, A, 1)
    const shapes: AnnotationShape[] = [
      {
        kind: 'rect',
        id: 's1',
        x: 10,
        y: 20,
        w: 30,
        h: 40,
        stroke: '#ef4444',
        strokeWidth: 2
      },
      { kind: 'label', id: 's3', x: 1, y: 2, text: 'Gate <4>', color: '#ef4444', size: 'S' },
      { kind: 'draw', id: 's4', points: [1, 3, 4, 0, 6, 8], stroke: '#a855f7', strokeWidth: 4 },
      { kind: 'redact', id: 's5', x: 50, y: 60, w: 70, h: 80, mode: 'solid' }
    ]
    saveExhibitAnnotations({ captureId: exhibitId, shapes, imageWidth: 4032, imageHeight: 3024 })
    const first = upsertExhibitPin({ captureId: exhibitId, body: 'First' })
    upsertExhibitPin({ captureId: exhibitId, body: 'Second' })
    const source = recordSource(CASE_ID, A)

    await activate(B)
    const result = await pull(CASE_ID, source)
    expect(result.errors).toEqual([])
    const bundle = getExhibitAnnotations(exhibitId)
    expect(bundle.annotations?.shapes).toEqual(shapes)
    expect([bundle.annotations?.imageWidth, bundle.annotations?.imageHeight]).toEqual([4032, 3024])
    expect(bundle.pins.map(({ number, body }) => [number, body])).toEqual([
      [1, 'First'],
      [2, 'Second']
    ])
    const authors = getDb()
      .prepare('SELECT DISTINCT author_installation_id AS a FROM exhibit_annotation_pins')
      .all()
    expect(authors).toEqual([{ a: A.installationId }])
    // The image itself is received unchanged.
    const held = getDb()
      .prepare('SELECT content_hash FROM exhibits WHERE id = ?')
      .get(exhibitId) as { content_hash: string }
    expect(held.content_hash).toBe(contentHash)

    await activate(A)
    getDb()
    const { deletePinOf } = await import('@main/services/annotations')
    deletePinOf(first.id, exhibitId)
    const after = recordSource(CASE_ID, A)
    await activate(B)
    expect((await pull(CASE_ID, after)).errors).toEqual([])
    expect(pinsOn(exhibitId)).toEqual(['Second'])
  })

  // The pin and its Note travel in different answers (#2540), so either can arrive first. The Note
  // alone is an ordinary note, and the pin alone shows its own copy.
  it('brings a pin and its Note together, whichever lands first', async () => {
    await activate(A)
    const { exhibitId } = addImage(CASE_ID, A, 1)
    // The member's own layer is what decides whose pins show, so the author draws one.
    saveExhibitAnnotations({ captureId: exhibitId, shapes: [], imageWidth: 8, imageHeight: 8 })
    const pin = upsertExhibitPin({ captureId: exhibitId, body: 'Moored' })
    const source = recordSource(CASE_ID, A)
    const pinOnly = recordSource(CASE_ID, A)
    pinOnly.rows.clear()

    await activate(B)
    // A listener that does not know the request sends the Note alone.
    expect((await older(source)).errors).toEqual([])
    expect(listNotes(CASE_ID).map(({ id, pin: on }) => [id, on])).toEqual([[pin.id, undefined]])
    expect((await pull(CASE_ID, source)).errors).toEqual([])
    expect(listNotes(CASE_ID)).toMatchObject([
      { id: pin.id, body: 'Moored', pin: { number: 1, onImage: true, readOnly: true } }
    ])

    await activate(C)
    expect((await pull(CASE_ID, pinOnly)).errors).toEqual([])
    expect(getExhibitAnnotations(exhibitId).pins).toMatchObject([
      { body: 'Moored', noteState: 'pin' }
    ])
    expect(searchPinNotes(CASE_ID, 'moored')).toMatchObject([{ id: pin.id }])
    expect((await pull(CASE_ID, source)).errors).toEqual([])
    expect(getExhibitAnnotations(exhibitId).pins).toMatchObject([
      { body: 'Moored', noteState: 'note' }
    ])
  })

  it('applies an image pin while the rows of the session roll back, and the rows cursor stays', async () => {
    await activate(A)
    const document = addDocument(CASE_ID, A, 1)
    const { exhibitId } = addImage(CASE_ID, A, 2)
    insertExhibit({
      id: document.exhibitId,
      caseId: CASE_ID,
      kind: 'document',
      origin: 'manual-upload',
      name: 'statement.pdf',
      contentHash: document.contentHash,
      path: document.path,
      committedAt: TIME,
      manifestSeq: document.index,
      exhibitNumber: 1
    })
    const tag = createTag({ name: 'Statement' })
    addTagToCapture({ captureId: document.exhibitId, tagId: tag.id })
    upsertExhibitPin({ captureId: exhibitId, body: 'Lands alone' })
    const source = recordSource(CASE_ID, A)
    const file = source.files.get(document.path)!
    source.files.delete(document.path)

    await activate(B)
    const result = await pull(CASE_ID, source)
    expect(result.errors.map(({ detail }) => detail)).toEqual([
      expect.stringContaining('rows received this session could not be applied')
    ])
    expect(pinsOn(exhibitId)).toEqual(['Lands alone'])
    expect(maxAuthorVersionInCase(CASE_ID, A.installationId)).toBe(0)
    expect(listTags()).toEqual([])

    source.files.set(document.path, file)
    expect((await pull(CASE_ID, source)).errors).toEqual([])
    expect(listTags().map(({ name }) => name)).toEqual(['Statement'])
  })

  // The ticket's own test: the Note of a pin on an image Exhibit no member can hold has no
  // Capture to test, and neither does its tag application. Held back alone, the Note would
  // leave the application naming a Note the member lacks, and every session would roll back.
  it('holds back the Note of a pin on an image no member can hold, and its tag application', async () => {
    await activate(A)
    const reachable = addImage(CASE_ID, A, 1)
    // Written to this copy alone, with no chain entry: no member's copy can hold it.
    const unreachableId = '0196f7a2-aaaa-bbbb-cccc-0000000000ff'
    insertExhibit({
      id: unreachableId,
      caseId: CASE_ID,
      kind: 'image',
      origin: 'manual-upload',
      name: 'local.png',
      contentHash: 'b'.repeat(64),
      committedAt: TIME,
      exhibitNumber: 9
    })
    const pinNote = createNote({ caseId: CASE_ID, title: 'Note of the local pin', body: '' })
    upsertExhibitPin({ captureId: unreachableId, id: pinNote.id, body: 'Local pin' })
    const sharedNote = createNote({ caseId: CASE_ID, title: 'Shared note', body: '' })
    const onBoth = createTag({ name: 'On both' })
    addTagToNote({ noteId: pinNote.id, tagId: onBoth.id })
    addTagToNote({ noteId: sharedNote.id, tagId: onBoth.id })
    const sharedPin = upsertExhibitPin({ captureId: reachable.exhibitId, body: 'Shared pin' })
    const source = recordSource(CASE_ID, A)

    await activate(B)
    for (let session = 0; session < 2; session++) {
      expect((await pull(CASE_ID, source)).errors).toEqual([])
    }
    expect(
      listNotes(CASE_ID)
        .map(({ id }) => id)
        .sort()
    ).toEqual([sharedNote.id, sharedPin.id].sort())
    expect(getDb().prepare('SELECT note_id, tag_id FROM note_tags').all()).toEqual([
      { note_id: sharedNote.id, tag_id: onBoth.id }
    ])
    expect(pinsOn(reachable.exhibitId)).toEqual(['Shared pin'])
    expect(getNote(pinNote.id)).toBeUndefined()
    const offered: WireRow[] = [
      ...source.rows.get(A.installationId)!,
      ...[...source.tableRows.values()].flatMap((byAuthor) => byAuthor.get(A.installationId)!)
    ]
    expect(offered.some(({ fields }) => fields.id === pinNote.id)).toBe(false)
    expect(offered.some(({ fields }) => fields.note_id === pinNote.id)).toBe(false)
    expect(offered.some(({ fields }) => fields.exhibit_id === unreachableId)).toBe(false)
  })

  // A pin on an image of another Case, or of another author, under a Note's id does not make the
  // Note that pin's: every member sees the id, so anyone can sign a pin under it.
  function pinUnderId(id: string, caseId: string, author: string | null): string {
    const exhibitId = `image-of-${id}`
    insertExhibit({
      id: exhibitId,
      caseId,
      kind: 'image',
      origin: 'manual-upload',
      name: 'other.png',
      contentHash: 'b'.repeat(64),
      committedAt: TIME,
      exhibitNumber: 9
    })
    getDb()
      .prepare(
        `INSERT INTO exhibit_annotation_pins
           (id, exhibit_id, number, body, created_at, updated_at, author_installation_id)
         VALUES (?, ?, 1, '', ?, ?, ?)`
      )
      .run(id, exhibitId, TIME, TIME, author)
    return exhibitId
  }

  it.each([
    ['this installation holds in another Case', 'elsewhere', false],
    ['another member signed in another Case', 'elsewhere', true],
    ['another member signed in this Case', 'here', true]
  ] as const)(
    'offers a Note and its tag whose id an unrelated image pin has: one %s',
    async (_title, where, foreign) => {
      await activate(A)
      const note = createNote({ caseId: CASE_ID, title: 'Unrelated', body: '' })
      addTagToNote({ noteId: note.id, tagId: createTag({ name: 'Kept' }).id })
      const caseId = where === 'here' ? CASE_ID : createCase({ name: 'Other' }).id
      pinUnderId(note.id, caseId, foreign ? B.installationId : null)
      const source = recordSource(CASE_ID, A)

      await activate(C)
      expect((await pull(CASE_ID, source)).errors).toEqual([])
      expect(listNotes(CASE_ID).map(({ id }) => id)).toEqual([note.id])
      expect(getDb().prepare('SELECT note_id FROM note_tags').all()).toEqual([{ note_id: note.id }])
    }
  )

  // The first share reads the same rule: it signs a row only when members can hold what it needs.
  it("reads the image of a pin as what its older Note needs, and not another Case's", async () => {
    await activate(A)
    const own = createNote({ caseId: CASE_ID, title: 'Of the pin', body: '' })
    const other = createNote({ caseId: CASE_ID, title: 'Unrelated', body: '' })
    const exhibitId = pinUnderId(own.id, CASE_ID, null)
    pinUnderId(other.id, createCase({ name: 'Other' }).id, null)
    getDb().prepare('UPDATE notes SET row_signature = NULL').run()

    const needs = ownUnsignedRowsInCase(CASE_ID)
      .filter(({ table }) => table === 'notes')
      .map((row) => [row.key.id, row.needs])
    expect(Object.fromEntries(needs)).toEqual({ [own.id]: exhibitId, [other.id]: null })
  })
})
