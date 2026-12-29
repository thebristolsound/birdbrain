import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { mkdtempSync, rmSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { initDatabase, closeDatabase, getDb } from '@main/services/db/core'
import { createCase, deleteCase, updateCase } from '@main/services/db/caseRepo'
import { deleteRow, purgeArchived } from '@main/services/db/dbAdmin'
import { insertCapture, deleteCapture } from '@main/services/db/captureRepo'
import {
  createNote,
  collectNotesForCase,
  deleteNote,
  getNote,
  listNotes,
  listShownNotes,
  withAuthors,
  searchNotes,
  searchPinNotes,
  searchShownNotes,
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

    it('signs a Note again whichever way its Capture or Case goes', () => {
      // Settings > Database can move a note to another Case while it keeps its link.
      const keeper = createCase({ name: 'Keeper' }).id
      const linkedFrom = (title: string) => {
        const cap = makeCapture()
        const note = createNote({ caseId: cap.caseId, captureId: cap.id, title, body: 'x' })
        getDb().prepare('UPDATE notes SET case_id = ? WHERE id = ?').run(keeper, note.id)
        // Signed for the Case it is in now, as an edit there signs it.
        updateNote({ id: note.id, body: 'y' })
        expect(verifies('notes', note.id)).toBe(true)
        return { cap, noteId: note.id }
      }
      const row = linkedFrom('row')
      const caseRow = linkedFrom('case row')
      const whole = linkedFrom('case')
      const archived = linkedFrom('archived')
      deleteRow('captures', { id: row.cap.id })
      deleteRow('cases', { id: caseRow.cap.caseId })
      deleteCase(whole.cap.caseId)
      updateCase({ id: archived.cap.caseId, archived: true })
      purgeArchived()
      for (const { noteId } of [row, caseRow, whole, archived]) {
        expect(noteRow(noteId)?.capture_id).toBeNull()
        expect(verifies('notes', noteId)).toBe(true)
      }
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

    // Settings > Database removes the row outright in a Case nobody shared.
    it('does not bring back the text of a Note removed in Settings > Database', () => {
      const cap = makeCapture()
      const pin = upsertPin({ captureId: cap.id, body: 'Removed for good' })
      expect(deleteRow('notes', { id: pin.id })).toBe(true)
      expect(getAnnotations(cap.id).pins[0].body).toBe('')
      expect(verifies('annotation_pins', pin.id)).toBe(true)
      writeOwnPinNotes()
      expect(noteRow(pin.id)?.body).toBe('')
      const texts = getDb().prepare('SELECT body FROM notes UNION SELECT body FROM annotation_pins')
      expect(texts.pluck().all()).toEqual([''])
    })

    it('Undo does not bring back the text of a Note removed there after its pin was deleted', () => {
      const cap = makeCapture()
      const pin = upsertPin({ captureId: cap.id, body: 'Removed for good' })
      deletePin(pin.id)
      expect(deleteRow('notes', { id: pin.id })).toBe(true)
      expect(getAnnotations(cap.id).pins).toEqual([])
      expect(verifies('annotation_pins', pin.id)).toBe(true)
      expect(restorePin(pin.id).body).toBe('')
      expect(listShownNotes(cap.caseId).map((note) => note.body)).toEqual([''])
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
      expect(listShownNotes(cap.caseId).map((n) => [n.id, n.body, n.pin])).toEqual([
        [
          'theirs',
          'Their text',
          {
            number: 1,
            captureId: cap.id,
            captureTitle: 'Example',
            authorName: 'J. Lind',
            authorHue: 1,
            captureDeleted: false,
            readOnly: true,
            copy: true
          }
        ]
      ])

      getDb()
        .prepare(
          `INSERT INTO notes (id, case_id, capture_id, title, body, created_at, updated_at, author_installation_id)
           VALUES ('theirs', ?, ?, '', 'Their Note', ?, ?, 'member-b')`
        )
        .run(cap.caseId, cap.id, OLDER, OLDER)
      expect(listShownNotes(cap.caseId).map((n) => [n.id, n.body, n.pin?.readOnly])).toEqual([
        ['theirs', 'Their Note', true]
      ])
      expect(() => upsertPin({ captureId: cap.id, id: 'theirs', body: 'x' })).toThrow(
        'belongs to another member'
      )
    })
  })

  // #2771: the notes list says which notes another member wrote, since updateNote refuses those.
  it("names the author of another member's note, and of no other", () => {
    const cap = makeCapture()
    const mine = createNote({ caseId: cap.caseId, captureId: cap.id, title: 'Mine', body: 'x' })
    expect(withAuthors(cap.caseId, listShownNotes(cap.caseId)).map((n) => n.author)).toEqual([
      undefined
    ])
    const theirs = getDb().prepare(
      `INSERT INTO notes (id, case_id, capture_id, title, body, created_at, updated_at, author_installation_id)
       VALUES (?, ?, ?, '', 'Their Note', ?, ?, ?)`
    )
    theirs.run('known', cap.caseId, cap.id, OLDER, OLDER, 'member-b')
    theirs.run('unknown', cap.caseId, cap.id, OLDER, OLDER, 'member-c')
    getDb()
      .prepare(
        `INSERT INTO case_members (case_id, installation_id, public_key_pem, member_code,
           operator_name, node_id, role, added_at_index)
         VALUES (?, 'member-b', 'pem', 'B', 'J. Lind', 'node-b', 'member', 1)`
      )
      .run(cap.caseId)
    const authors = new Map(
      withAuthors(cap.caseId, listShownNotes(cap.caseId)).map((n) => [n.id, n.author])
    )
    expect(authors.get(mine.id)).toBeUndefined()
    expect(authors.get('known')).toEqual({ name: 'J. Lind', hue: 1 })
    expect(authors.get('unknown')).toMatchObject({ name: null })
    expect(listShownNotes(cap.caseId).every((n) => n.author === undefined)).toBe(true)
  })

  // #2548: what the search may return is what each pin shows, and nothing a deleted row still holds.
  describe('searching pin notes', () => {
    const found = (caseId: string, query: string) =>
      searchPinNotes(caseId, query).map((n) => [n.pin?.number, n.body])
    const member = (caseId: string, id: string, name: string, at: number) =>
      getDb()
        .prepare(
          `INSERT INTO case_members (case_id, installation_id, public_key_pem, member_code,
             operator_name, node_id, role, added_at_index)
           VALUES (?, ?, 'pem', ?, ?, ?, 'member', ?)`
        )
        .run(caseId, id, name[0], name, `node-${id}`, at)

    it('finds the text whatever its case, in this Case and on pins only', () => {
      const cap = makeCapture()
      const elsewhere = makeCapture()
      upsertPin({ captureId: cap.id, body: 'Failed Inspection' })
      upsertPin({ captureId: cap.id, body: 'On time' })
      upsertPin({ captureId: elsewhere.id, body: 'inspection of another Case' })
      createNote({ caseId: cap.caseId, captureId: cap.id, title: '', body: 'inspection note' })

      const [hit, ...rest] = searchPinNotes(cap.caseId, ' inspection ')
      expect(rest).toEqual([])
      expect(hit).toMatchObject({
        body: 'Failed Inspection',
        sourceUrl: 'https://example.com/page',
        pin: { number: 1, captureId: cap.id, captureTitle: 'Example', authorHue: 'accent' }
      })
      expect(searchPinNotes(cap.caseId, '  ')).toEqual([])
      expect(found(cap.caseId, '(inspection')).toEqual([])
    })

    it("keeps each Capture together, the newest first, with the own pins before a member's", () => {
      const older = makeCapture()
      const newer = makeCapture(older.caseId, 'https://example.com/newer')
      const at = (id: string, when: string) =>
        getDb().prepare('UPDATE captures SET created_at = ? WHERE id = ?').run(when, id)
      at(older.id, '2026-12-01T00:00:00.000Z')
      at(newer.id, '2026-12-02T00:00:00.000Z')
      member(older.caseId, 'member-b', 'J. Lind', 1)
      olderPin(newer.id, 'theirs', 'gate, theirs')
      getDb().prepare("UPDATE annotation_pins SET author_installation_id = 'member-b'").run()
      upsertPin({ captureId: older.id, body: 'gate, older' })
      upsertPin({ captureId: newer.id, body: 'gate, first' })
      upsertPin({ captureId: newer.id, body: 'gate, second' })

      const hits = searchPinNotes(older.caseId, 'gate')
      expect(hits.map((n) => [n.body, n.pin?.authorName, n.pin?.authorHue])).toEqual([
        ['gate, first', null, 'accent'],
        ['gate, second', null, 'accent'],
        ['gate, theirs', 'J. Lind', 1],
        ['gate, older', null, 'accent']
      ])
    })

    it('never finds the text a deleted pin or a deleted Note still holds', () => {
      const cap = makeCapture()
      share(cap.caseId)
      const pin = upsertPin({ captureId: cap.id, body: 'secret one' })
      const noted = upsertPin({ captureId: cap.id, body: 'secret two' })
      expect(found(cap.caseId, 'secret')).toHaveLength(2)

      deletePin(pin.id)
      deleteNote(noted.id)
      // A row an older release or another member deleted can still hold its text.
      getDb().prepare("UPDATE notes SET body = 'secret'").run()
      getDb().prepare("UPDATE annotation_pins SET body = 'secret'").run()
      expect(found(cap.caseId, 'secret')).toEqual([])
    })

    it('never finds a deleted pin whose Note was left live', () => {
      const cap = makeCapture()
      share(cap.caseId)
      const pin = upsertPin({ captureId: cap.id, body: 'left behind' })
      // An older release deletes the pin alone, as it knows of no Note.
      getDb()
        .prepare('UPDATE annotation_pins SET deleted_at = ? WHERE id = ?')
        .run('2026-12-18T00:00:00.000Z', pin.id)
      expect(listNotes(cap.caseId).map((n) => n.body)).toEqual(['left behind'])
      expect(found(cap.caseId, 'left')).toEqual([])
    })

    it('finds a pin by the text it shows, not by a copy that differs', () => {
      const cap = makeCapture()
      upsertPin({ captureId: cap.id, body: 'shown' })
      getDb().prepare("UPDATE annotation_pins SET body = 'copy'").run()
      expect(found(cap.caseId, 'copy')).toEqual([])
      expect(found(cap.caseId, 'shown')).toEqual([[1, 'shown']])
    })

    it("finds an own pin whose id another author's Note holds by its own copy", () => {
      const cap = makeCapture()
      olderPin(cap.id, 'mine', 'my text')
      getDb()
        .prepare(
          `INSERT INTO notes (id, case_id, title, body, created_at, updated_at, author_installation_id)
           VALUES ('mine', ?, '', 'forged text', ?, ?, 'member-b')`
        )
        .run(cap.caseId, OLDER, OLDER)
      expect(found(cap.caseId, 'text')).toEqual([[1, 'my text']])
      expect(
        listShownNotes(cap.caseId)
          .filter((n) => n.pin)
          .map((n) => [n.body, n.pin?.readOnly])
      ).toEqual([['my text', true]])
    })

    it('finds a note whose Capture was deleted from a Shared Case, after the live ones', () => {
      const gone = makeCapture()
      share(gone.caseId)
      upsertPin({ captureId: gone.id, body: 'kept note' })
      deleteCapture(gone.id, true)
      const live = makeCapture(gone.caseId, 'https://example.com/live')
      upsertPin({ captureId: live.id, body: 'live note' })
      expect(
        searchPinNotes(gone.caseId, 'note').map((n) => [n.body, n.pin?.captureDeleted, n.sourceUrl])
      ).toEqual([
        ['live note', false, 'https://example.com/live'],
        ['kept note', true, 'https://example.com/page']
      ])
    })
  })

  it("names the pin in the Case's own search", () => {
    const cap = makeCapture()
    upsertPin({ captureId: cap.id, body: 'lighthouse' })
    expect(searchNotes(cap.caseId, 'lighthouse').map((n) => n.pin?.number)).toEqual([1])
  })

  // Review of #2581: the Notes screen lists a pin's own copy, and its search has to find it.
  describe('searching the notes as Notes lists them', () => {
    const member = (captureId: string, id: string, body: string) => {
      olderPin(captureId, id, body)
      getDb()
        .prepare("UPDATE annotation_pins SET author_installation_id = 'member-b' WHERE id = ?")
        .run(id)
    }

    it("finds a member's pin with no Note yet by the words of its own text, beside the notes", () => {
      const cap = makeCapture()
      member(cap.id, 'theirs', 'The 06:10 sailing to Gull Island was canceled')
      createNote({ caseId: cap.caseId, title: 'Canceled crossings', body: '' })
      const found = (query: string) =>
        searchShownNotes(cap.caseId, query).map((n) => n.pin?.number ?? n.title)
      expect(found('canceled')).toEqual(['Canceled crossings', 1])
      // Read as the index reads it: words in any order, a phrase, a prefix, a hyphen, a column.
      expect(found('GULL sailing')).toEqual([1])
      expect(found('"Gull Island"')).toEqual([1])
      expect(found('"Island Gull"')).toEqual([])
      expect(found('cancel*')).toEqual(['Canceled crossings', 1])
      expect(found('gull-island')).toEqual([1])
      expect(found('title:sailing')).toEqual([])
      expect(found('sailing NOT gull')).toEqual([])
      expect(() => found('sailing AND')).toThrow()
      const [hit] = searchShownNotes(cap.caseId, 'sailing')
      expect(listShownNotes(cap.caseId)).toContainEqual(hit)
    })

    it('returns each matching copy, the best match first, by whole words as for a Note', () => {
      const cap = makeCapture()
      member(cap.id, 'one', 'Ferry timetable')
      member(cap.id, 'two', 'A long note on the harbor, the pier, the crew and one sailing')
      member(cap.id, 'three', 'Sailing canceled')
      const found = (query: string) => searchShownNotes(cap.caseId, query).map((n) => n.id)
      expect(found('sailing')).toEqual(['three', 'two'])
      expect(found('canceled')).toEqual(['three'])
      expect(found('cancel')).toEqual([])
    })

    // FTS5 answers a query that starts with `*` about itself, with a row 0 that is no note.
    it('finds nothing for a query FTS5 reads as a question about the index', () => {
      const cap = makeCapture()
      member(cap.id, 'theirs', 'id reads')
      for (const query of ['*id', '*READS', '* reads']) {
        expect(searchShownNotes(cap.caseId, query), query).toEqual([])
      }
    })

    it("finds a pin by its own copy when another Case's Note holds its id, and never that Note", () => {
      const cap = makeCapture()
      const other = makeCapture()
      upsertPin({ captureId: other.id, id: 'held', body: 'Elsewhere harbor' })
      getDb().prepare('DELETE FROM annotation_pins').run()
      olderPin(cap.id, 'held', 'Ours harbor')
      expect(searchShownNotes(cap.caseId, 'harbor').map((n) => n.body)).toEqual(['Ours harbor'])
    })

    it('never finds the copy of a deleted pin, or one whose Note was deleted', () => {
      const cap = makeCapture()
      member(cap.id, 'gone', 'Secret one')
      getDb().prepare("UPDATE annotation_pins SET deleted_at = ? WHERE id = 'gone'").run(OLDER)
      const cleared = upsertPin({ captureId: cap.id, body: 'Secret two' })
      deleteNote(cleared.id)
      getDb().prepare("UPDATE annotation_pins SET body = 'Secret two' WHERE id = ?").run(cleared.id)
      expect(searchShownNotes(cap.caseId, 'secret')).toEqual([])
    })
  })
})
