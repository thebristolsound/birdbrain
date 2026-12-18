import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { mkdtempSync, rmSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { initDatabase, closeDatabase, getDb } from '@main/services/db/core'
import { createCase } from '@main/services/db/caseRepo'
import { insertCapture, deleteCapture } from '@main/services/db/captureRepo'
import {
  createNote,
  collectNotesForCase,
  deleteNote,
  getNote,
  listNotes,
  listNotesForScreen,
  updateNote
} from '@main/services/db/noteRepo'
import {
  deletePin,
  emptyDeletedPinText,
  emptyUnsharedDeletedPinText,
  getAnnotations,
  restorePin,
  upsertPin,
  writeOwnPinNotes
} from '@main/services/annotations'
import { readRow, rowsOfAuthorByTable } from '@main/services/db/workingRowRepo'
import { offerPage, toWireRows, verifyWireRow } from '@main/services/sharing/workingRows'
import { getPublicKeyPem } from '@main/services/signingKey'
import {
  getInstallationId,
  initInstallationId,
  resetInstallationId
} from '@main/services/installationId'
import { initStorage } from '@main/services/storage'
import type { SyncedTable } from '@main/services/db/workingRowRepo'

// The Note beside each pin (#2540, storage design 2026-12-17, "Notes for pins"). Each test names
// the rule it holds, and fails when that rule is taken out.

const OLDER = '2026-11-01T00:00:00.000Z'

const mentionDoc = (captureId: string, label: string) =>
  JSON.stringify({
    type: 'doc',
    content: [
      {
        type: 'paragraph',
        content: [
          { type: 'text', text: 'See ' },
          { type: 'mention', attrs: { targetType: 'capture', targetId: captureId, label } }
        ]
      }
    ]
  })

describe('pin notes (#2540)', () => {
  let dir: string
  beforeEach(async () => {
    await initDatabase(':memory:')
    dir = mkdtempSync(join(tmpdir(), 'birdbrain-pin-notes-'))
    initStorage(join(dir, 'captures'))
    resetInstallationId()
    initInstallationId(dir)
  })
  afterEach(() => {
    closeDatabase()
    resetInstallationId()
    rmSync(dir, { recursive: true, force: true })
  })

  function makeCapture(caseId = createCase({ name: 'C' }).id, url = 'https://example.com/page') {
    return insertCapture({
      caseId,
      url,
      title: 'Example',
      hash: 'abc',
      timestamp: new Date().toISOString()
    })
  }
  const share = (caseId: string) =>
    getDb()
      .prepare("UPDATE cases SET shared_at = '2026-10-01T00:00:00.000Z' WHERE id = ?")
      .run(caseId)
  const verifies = (table: SyncedTable, id: string): boolean => {
    const row = readRow(table, { id }, null)
    if (!row) return false
    const [wire] = toWireRows([row], getInstallationId())
    return wire !== undefined && verifyWireRow(wire, getPublicKeyPem())
  }
  const noteRow = (id: string) =>
    getDb()
      .prepare(
        `SELECT case_id, capture_id, title, body, body_doc, anchor_kind, anchor_json, deleted_at,
                version, row_signature IS NOT NULL AS signed
           FROM notes WHERE id = ?`
      )
      .get(id) as
      | {
          case_id: string
          capture_id: string | null
          title: string
          body: string
          body_doc: string | null
          anchor_kind: string | null
          anchor_json: string | null
          deleted_at: string | null
          version: number
          signed: number
        }
      | undefined
  const pinRow = (id: string) =>
    getDb()
      .prepare('SELECT body, deleted_at, version FROM annotation_pins WHERE id = ?')
      .get(id) as { body: string; deleted_at: string | null; version: number }
  const olderPin = (captureId: string, id: string, body: string) =>
    getDb()
      .prepare(
        `INSERT INTO annotation_pins (id, capture_id, number, body, created_at, updated_at)
         VALUES (?, ?, 1, ?, ?, ?)`
      )
      .run(id, captureId, body, OLDER, OLDER)

  describe('writing a pin', () => {
    it('writes its Note and its own copy in one version, the Note with the values the design gives', () => {
      const cap = makeCapture()
      const pin = upsertPin({ captureId: cap.id, body: 'First' })
      const note = noteRow(pin.id)!
      expect(note).toMatchObject({
        case_id: cap.caseId,
        capture_id: cap.id,
        title: '',
        body: 'First',
        anchor_kind: null,
        anchor_json: null,
        deleted_at: null,
        signed: 1
      })
      expect(note.version).toBe(pinRow(pin.id).version)
      expect([verifies('notes', pin.id), verifies('annotation_pins', pin.id)]).toEqual([true, true])

      upsertPin({ captureId: cap.id, id: pin.id, body: 'Second' })
      expect(noteRow(pin.id)!.body).toBe('Second')
      expect(noteRow(pin.id)!.version).toBe(pinRow(pin.id).version)
      expect(pinRow(pin.id).body).toBe('Second')
    })

    it('keeps a Mention in the Note and its label in the copy', () => {
      const cap = makeCapture()
      const other = makeCapture(cap.caseId, 'https://example.com/other')
      const pin = upsertPin({ captureId: cap.id, body: '', bodyDoc: mentionDoc(other.id, 'Other') })
      expect(pinRow(pin.id).body).toBe('See @Other')
      expect(JSON.parse(noteRow(pin.id)!.body_doc!).content[0].content[1].attrs.targetId).toBe(
        other.id
      )
      expect(getAnnotations(cap.id).pins[0]).toMatchObject({
        body: 'See @Other',
        noteState: 'note',
        bodyDoc: noteRow(pin.id)!.body_doc
      })
    })

    it('travels with its Note in one page, at one version, however small the page', () => {
      const cap = makeCapture()
      share(cap.caseId)
      const pin = upsertPin({ captureId: cap.id, body: 'Together' })
      const offer = new Map(
        [...rowsOfAuthorByTable(cap.caseId, null, 0)].map(([table, { rows, complete }]) => [
          table,
          { rows: toWireRows(rows, getInstallationId()), complete }
        ])
      )
      // A page of one byte still carries its first version group whole.
      const { rows } = offerPage(offer, 1)
      const ofPin = rows.filter((r) => r.fields.id === pin.id)
      expect(ofPin.map((r) => r.table).sort()).toEqual(['annotation_pins', 'notes'])
      expect(new Set(ofPin.map((r) => r.version)).size).toBe(1)
    })
  })

  describe('which text is shown', () => {
    it("shows the Note's text when the pin's copy differs", () => {
      const cap = makeCapture()
      const pin = upsertPin({ captureId: cap.id, body: 'In both' })
      getDb().prepare("UPDATE annotation_pins SET body = 'Edited by an older release'").run()
      expect(getAnnotations(cap.id).pins.map((p) => [p.body, p.noteState])).toEqual([
        ['In both', 'note']
      ])
      expect(pin.noteState).toBe('note')
    })

    it('shows no text once the Note is deleted', () => {
      const cap = makeCapture()
      const pin = upsertPin({ captureId: cap.id, body: 'Gone' })
      getDb()
        .prepare("UPDATE notes SET deleted_at = '2026-12-01T00:00:00.000Z' WHERE id = ?")
        .run(pin.id)
      getDb().prepare("UPDATE annotation_pins SET body = 'Still in the copy'").run()
      expect(getAnnotations(cap.id).pins.map((p) => [p.body, p.noteState])).toEqual([
        ['', 'deleted']
      ])
    })

    it("does not show a Note under another member's pin id, or one in another Case", () => {
      const cap = makeCapture()
      olderPin(cap.id, 'claimed-by-member', 'Signed copy')
      createNote({ caseId: cap.caseId, title: '', body: 'Not the author' })
      getDb()
        .prepare(
          `INSERT INTO notes (id, case_id, title, body, created_at, updated_at, author_installation_id)
           VALUES ('claimed-by-member', ?, '', 'Written by someone else', ?, ?, 'someone-else')`
        )
        .run(cap.caseId, OLDER, OLDER)
      const otherCase = makeCapture()
      olderPin(otherCase.id, 'elsewhere', 'Own copy')
      getDb()
        .prepare(
          `INSERT INTO notes (id, case_id, title, body, created_at, updated_at)
           VALUES ('elsewhere', ?, '', 'Text of the first Case', ?, ?)`
        )
        .run(cap.caseId, OLDER, OLDER)

      expect(getAnnotations(cap.id).pins.map((p) => [p.body, p.noteState])).toEqual([
        ['Signed copy', 'taken']
      ])
      expect(getAnnotations(otherCase.id).pins.map((p) => [p.body, p.noteState])).toEqual([
        ['Own copy', 'taken']
      ])
      // Saving then writes the copy alone, as plain text, and leaves the other row as it is.
      upsertPin({
        captureId: otherCase.id,
        id: 'elsewhere',
        body: '',
        bodyDoc: mentionDoc(cap.id, 'X')
      })
      expect(pinRow('elsewhere').body).toBe('See @X')
      expect(noteRow('elsewhere')!.body).toBe('Text of the first Case')
    })
  })

  describe('deleting and restoring', () => {
    it('deletes the Note with its pin at one version, and Undo restores both', () => {
      const cap = makeCapture()
      const pin = upsertPin({ captureId: cap.id, body: 'Kept for Undo' })
      deletePin(pin.id)
      expect(noteRow(pin.id)!.deleted_at).not.toBeNull()
      expect(noteRow(pin.id)!.version).toBe(pinRow(pin.id).version)
      expect(listNotes(cap.caseId)).toEqual([])

      expect(restorePin(pin.id).body).toBe('Kept for Undo')
      expect(noteRow(pin.id)!.deleted_at).toBeNull()
      expect(noteRow(pin.id)!.version).toBe(pinRow(pin.id).version)
      expect(listNotes(cap.caseId).map((n) => n.id)).toEqual([pin.id])
    })

    it('does not restore a Note the Operator deleted before deleting the pin', () => {
      const cap = makeCapture()
      const pin = upsertPin({ captureId: cap.id, body: 'Deleted on purpose' })
      expect(deleteNote(pin.id)).toBe(true)
      const noteVersion = noteRow(pin.id)!.version
      deletePin(pin.id)
      expect(noteRow(pin.id)!.version).toBe(noteVersion)
      restorePin(pin.id)
      expect(noteRow(pin.id)!.deleted_at).not.toBeNull()
      expect(getAnnotations(cap.id).pins.map((p) => [p.body, p.noteState])).toEqual([
        ['', 'deleted']
      ])
    })

    it('keeps the pin when its Note is deleted in Notes, emptied at the same version, and typing brings the Note back', () => {
      const cap = makeCapture()
      const pin = upsertPin({ captureId: cap.id, body: 'Before' })
      expect(deleteNote(pin.id)).toBe(true)
      // Kept as a tombstone in a Case nobody shared, as the pin is.
      expect(noteRow(pin.id)).toMatchObject({ deleted_at: expect.any(String) })
      expect(pinRow(pin.id)).toMatchObject({ body: '', deleted_at: null })
      expect(pinRow(pin.id).version).toBe(noteRow(pin.id)!.version)
      expect(getAnnotations(cap.id).pins.map((p) => p.number)).toEqual([1])
      expect(deleteNote(pin.id)).toBe(false)

      upsertPin({ captureId: cap.id, id: pin.id, body: 'After' })
      expect(noteRow(pin.id)).toMatchObject({ body: 'After', deleted_at: null })
      expect(getAnnotations(cap.id).pins[0].body).toBe('After')
    })

    it("an edit in Notes changes the pin's copy at the same version", () => {
      const cap = makeCapture()
      const other = makeCapture(cap.caseId, 'https://example.com/other')
      const pin = upsertPin({ captureId: cap.id, body: 'Written on the pin' })
      updateNote({ id: pin.id, bodyDoc: mentionDoc(other.id, 'Other') })
      expect(pinRow(pin.id).body).toBe('See @Other')
      expect(pinRow(pin.id).version).toBe(noteRow(pin.id)!.version)
      expect(verifies('annotation_pins', pin.id)).toBe(true)
      // A title edit leaves the copy alone.
      updateNote({ id: pin.id, title: 'Named in Notes' })
      expect(pinRow(pin.id).body).toBe('See @Other')
    })

    it("keeps the Note when the pin's Capture is deleted from a Case nobody shared, its link cleared and signed again", () => {
      const cap = makeCapture()
      const pin = upsertPin({ captureId: cap.id, body: 'Outlives the Capture' })
      deleteCapture(cap.id)
      expect(getDb().prepare('SELECT COUNT(*) FROM annotation_pins').pluck().get()).toBe(0)
      expect(noteRow(pin.id)).toMatchObject({ capture_id: null, body: 'Outlives the Capture' })
      expect(verifies('notes', pin.id)).toBe(true)
      expect(getNote(pin.id)?.body).toBe('Outlives the Capture')
    })

    it('after a Capture is deleted and the Case is shared, the Note that was on it verifies as a member checks it', () => {
      const cap = makeCapture()
      const note = createNote({ caseId: cap.caseId, captureId: cap.id, title: 'On it', body: 'x' })
      deleteCapture(cap.id)
      share(cap.caseId)
      const [wire] = toWireRows([readRow('notes', { id: note.id }, null)!], getInstallationId())
      expect(wire.fields.capture_id).toBeNull()
      expect(verifyWireRow(wire, getPublicKeyPem())).toBe(true)
    })

    it("keeps a Shared Case's Note with its link when its pin's Capture is deleted", () => {
      const cap = makeCapture()
      share(cap.caseId)
      const pin = upsertPin({ captureId: cap.id, body: 'Kept in a Shared Case' })
      // A Capture other members read: its rows are tombstoned rather than removed.
      deleteCapture(cap.id, true)
      expect(pinRow(pin.id).deleted_at).not.toBeNull()
      expect(noteRow(pin.id)).toMatchObject({ capture_id: cap.id, deleted_at: null })
      expect(
        listNotes(cap.caseId).map((n) => [n.id, n.pin?.captureDeleted, n.pin?.captureTitle])
      ).toEqual([[pin.id, true, null]])
    })
  })

  describe('deleted text does not travel', () => {
    const emptied = (id: string) => {
      const row = noteRow(id)!
      return { title: row.title, body: row.body, body_doc: row.body_doc }
    }
    const EMPTY = { title: '', body: '', body_doc: null }

    function deletedPinNote() {
      const cap = makeCapture()
      const other = makeCapture(cap.caseId, 'https://example.com/other')
      const pin = upsertPin({ captureId: cap.id, body: '', bodyDoc: mentionDoc(other.id, 'Gone') })
      deletePin(pin.id)
      return { cap, pin }
    }

    it("the startup step empties a deleted pin's Note in a Case nobody shared, signed again", () => {
      const { pin } = deletedPinNote()
      expect(emptied(pin.id)).not.toEqual(EMPTY)
      emptyUnsharedDeletedPinText()
      expect(emptied(pin.id)).toEqual(EMPTY)
      expect(verifies('notes', pin.id)).toBe(true)
    })

    it("the first share empties a deleted pin's Note, signed again", () => {
      const { cap, pin } = deletedPinNote()
      emptyDeletedPinText(cap.caseId)
      expect(emptied(pin.id)).toEqual(EMPTY)
      expect(verifies('notes', pin.id)).toBe(true)
    })

    it("a Case Archive writes a deleted pin's Note with no text, and a live one as it is", () => {
      const { cap, pin } = deletedPinNote()
      const live = upsertPin({ captureId: cap.id, body: 'Live' })
      const archived = collectNotesForCase(cap.caseId)
      expect(archived.find((n) => n.id === pin.id)).toMatchObject(EMPTY)
      expect(archived.find((n) => n.id === live.id)).toMatchObject({ body: 'Live' })
      // The database keeps the text for Undo within the sitting.
      expect(emptied(pin.id)).not.toEqual(EMPTY)
    })

    it("leaves a Shared Case's deleted Note as it is", () => {
      const cap = makeCapture()
      share(cap.caseId)
      const pin = upsertPin({ captureId: cap.id, body: 'Deleted after the share' })
      deletePin(pin.id)
      emptyUnsharedDeletedPinText()
      expect(noteRow(pin.id)!.body).toBe('Deleted after the share')
      expect(collectNotesForCase(cap.caseId)[0]).toMatchObject({ body: 'Deleted after the share' })
    })
  })

  describe('the startup step for pins that exist today', () => {
    it('gives each live pin a Note that holds its text, and writes nothing the second time', () => {
      const cap = makeCapture()
      olderPin(cap.id, 'older', 'Older text')
      expect(writeOwnPinNotes()).toBe(1)
      expect(noteRow('older')).toMatchObject({
        case_id: cap.caseId,
        capture_id: cap.id,
        title: '',
        body: 'Older text',
        deleted_at: null
      })
      expect(pinRow('older').body).toBe('Older text')
      const once = getDb().prepare('SELECT * FROM notes').all()
      expect(writeOwnPinNotes()).toBe(0)
      expect(getDb().prepare('SELECT * FROM notes').all()).toEqual(once)
    })

    it("signs the Note only when the pin's row verifies under this installation's key", () => {
      const cap = makeCapture()
      olderPin(cap.id, 'unsigned', 'From an archive')
      const signed = upsertPin({ captureId: cap.id, body: 'Signed' })
      getDb().prepare('DELETE FROM notes WHERE id = ?').run(signed.id)
      writeOwnPinNotes()
      expect(noteRow('unsigned')!.signed).toBe(0)
      expect(noteRow(signed.id)!.signed).toBe(1)
      expect(verifies('notes', signed.id)).toBe(true)
    })

    it('skips a pin whose id any row holds, a deleted one included, and a deleted pin', () => {
      const cap = makeCapture()
      olderPin(cap.id, 'held', 'Pin text')
      getDb()
        .prepare(
          `INSERT INTO notes (id, case_id, title, body, created_at, updated_at, deleted_at)
           VALUES ('held', ?, '', 'Deleted note', ?, ?, ?)`
        )
        .run(cap.caseId, OLDER, OLDER, OLDER)
      olderPin(cap.id, 'deleted-pin', 'Deleted pin')
      getDb()
        .prepare("UPDATE annotation_pins SET deleted_at = ?, number = 2 WHERE id = 'deleted-pin'")
        .run(OLDER)
      expect(writeOwnPinNotes()).toBe(0)
      expect(noteRow('deleted-pin')).toBeUndefined()
    })
  })

  describe("another member's pins", () => {
    it('are listed read only from their own row until their Note arrives', () => {
      const cap = makeCapture()
      olderPin(cap.id, 'theirs', 'Their text')
      getDb().prepare("UPDATE annotation_pins SET author_installation_id = 'member-b'").run()
      getDb()
        .prepare(
          `INSERT INTO case_members (case_id, installation_id, public_key_pem, member_code,
             operator_name, node_id, role, added_at_index)
           VALUES (?, 'member-b', 'pem', 'B', 'J. Lind', 'node-b', 'member', 1)`
        )
        .run(cap.caseId)
      expect(writeOwnPinNotes()).toBe(0)
      expect(listNotes(cap.caseId)).toEqual([])
      expect(listNotesForScreen(cap.caseId).map((n) => [n.id, n.body, n.pin])).toEqual([
        [
          'theirs',
          'Their text',
          {
            number: 1,
            captureId: cap.id,
            captureTitle: 'Example',
            authorName: 'J. Lind',
            captureDeleted: false,
            readOnly: true
          }
        ]
      ])

      getDb()
        .prepare(
          `INSERT INTO notes (id, case_id, capture_id, title, body, created_at, updated_at, author_installation_id)
           VALUES ('theirs', ?, ?, '', 'Their Note', ?, ?, 'member-b')`
        )
        .run(cap.caseId, cap.id, OLDER, OLDER)
      expect(listNotesForScreen(cap.caseId).map((n) => [n.id, n.body, n.pin?.readOnly])).toEqual([
        ['theirs', 'Their Note', true]
      ])
      expect(() => upsertPin({ captureId: cap.id, id: 'theirs', body: 'x' })).toThrow(
        'belongs to another member'
      )
    })
  })
})
