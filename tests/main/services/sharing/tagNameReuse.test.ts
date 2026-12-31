import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { mkdirSync, mkdtempSync, rmSync } from 'fs'
import { join } from 'path'
import { tmpdir } from 'os'
import { closeDatabase, getDb } from '@main/services/db/core'
import { createCase } from '@main/services/db/caseRepo'
import { createNote, listNotes } from '@main/services/db/noteRepo'
import {
  addTagToCapture,
  addTagToNote,
  createTag,
  deleteTag,
  findOrCreateTagByName,
  getNoteTagsForCase,
  getTag,
  getTagsForCapture,
  getTagsForNote,
  listTags,
  mergeTags,
  removeTagFromCapture,
  removeTagFromNote,
  updateTag
} from '@main/services/db/tagRepo'
import { listCaptures } from '@main/services/db/captureRepo'
import { exportCaseArchive, importCaseArchive } from '@main/services/caseArchive'
import { shareCase } from '@main/services/sharing/membership'
import { resetSyncStateMemory } from '@main/services/sharing/syncState'
import { resetInstallationId } from '@main/services/installationId'
import { resetSigningKey } from '@main/services/signingKey'
import type { Tag } from '@shared/types'
import {
  activate,
  addCapture,
  appendOwnChainLine,
  caseDirOf,
  createPeer,
  memberAddBody,
  pull,
  recordSource,
  seedSharedCase,
  type Peer
} from '../../../helpers/syncPeers'

// A tag name a person uses again: on a second tag after a rename, and after a deletion, which in a
// Shared Case leaves the deleted tag's row behind. The name is unique among one installation's own
// live tags only (migration 55), so neither a sync nor a Case Archive import can meet a clash.

const CASE_ID = '0196f7a2-aaaa-bbbb-cccc-0000000000d1'
const OTHER_CASE_ID = '0196f7a2-aaaa-bbbb-cccc-0000000000d2'

const names = (tags: Tag[]): string[] => tags.map(({ name }) => name)

describe('a tag name used again in a Shared Case', () => {
  let root: string
  let owner: Peer
  let member: Peer

  beforeEach(async () => {
    root = mkdtempSync(join(tmpdir(), 'bb-tag-name-reuse-'))
    owner = await createPeer(root, 'alice', 'Alice Owner', 'AO')
    member = await createPeer(root, 'bob', 'Bob Member', 'BM')
    await activate(owner)
  })

  afterEach(() => {
    closeDatabase()
    resetInstallationId()
    resetSigningKey()
    resetSyncStateMemory()
    rmSync(root, { recursive: true, force: true })
  })

  // The active installation writes a note that carries the tag.
  function taggedNote(caseId: string, title: string, tagId: string): string {
    const { id } = createNote({ caseId, title })
    addTagToNote({ noteId: id, tagId })
    return id
  }

  // Two Shared Cases the Owner and the member both hold, with the Owner left active.
  async function shareBothCases(): Promise<void> {
    for (const peer of [member, owner]) {
      await activate(peer)
      for (const caseId of [CASE_ID, OTHER_CASE_ID]) seedSharedCase(caseId, owner, [member])
    }
    for (const caseId of [CASE_ID, OTHER_CASE_ID]) {
      appendOwnChainLine(caseId, memberAddBody(caseId, owner, 'owner', owner))
      appendOwnChainLine(caseId, memberAddBody(caseId, member, 'member', owner))
    }
  }

  // One sync, of the member from the Owner unless told otherwise, which leaves the receiver active.
  async function sync(caseId: string, from = owner, to = member) {
    await activate(from)
    const source = recordSource(caseId, from)
    await activate(to)
    return pull(caseId, source)
  }

  // A Shared Case of the active installation, where a deleted tag keeps its row.
  async function sharedCase(peer: Peer): Promise<string> {
    const { id } = createCase({ name: 'Harbor' })
    mkdirSync(caseDirOf(id), { recursive: true })
    await shareCase(id, { nodeId: `node-${peer.name}` })
    return id
  }

  // The Owner's Shared Case with one tagged note and one tagged Capture.
  async function taggedCase(tagId: string): Promise<string> {
    const caseId = await sharedCase(owner)
    taggedNote(caseId, 'Tagged', tagId)
    const { captureId } = await addCapture(caseId, owner, 1)
    addTagToCapture({ captureId, tagId })
    return caseId
  }

  async function exported(caseId: string): Promise<string> {
    const path = join(root, 'case.birdbrain')
    await exportCaseArchive(caseId, path)
    return path
  }

  // A new tag of the active installation whose id sorts on one side of another tag's. An archive
  // lists a note's or a Capture's tags in the order of their ids.
  function tagSorted(side: 'before' | 'after', other: Tag, name: string): Tag {
    for (;;) {
      const tag = createTag({ name })
      if (tag.id < other.id === (side === 'before')) return tag
      getDb().prepare('DELETE FROM tags WHERE id = ?').run(tag.id)
    }
  }

  // Puts the tag on the note and the Capture and takes it off both, which leaves two deleted
  // applications in a Shared Case.
  function putOnAndTakeOff(tagId: string, noteId: string, captureId: string): void {
    addTagToNote({ noteId, tagId })
    addTagToCapture({ captureId, tagId })
    removeTagFromNote({ noteId, tagId })
    removeTagFromCapture({ captureId, tagId })
  }

  // The live tags on the imported note and on the imported Capture.
  async function importedTags(path: string): Promise<{ note: string[]; capture: string[] }> {
    const { newCaseId } = await importCaseArchive(path)
    const [note] = listNotes(newCaseId)
    const [capture] = listCaptures(newCaseId)
    return {
      note: names(getTagsForNote(note.id)),
      capture: names(getTagsForCapture(capture.id))
    }
  }

  describe('between two members', () => {
    beforeEach(shareBothCases)

    it('carries a rename, a new tag with the old name and a later edit of the renamed tag', async () => {
      const first = createTag({ name: 'Suspect', color: '#ff0000' })
      const firstNote = taggedNote(CASE_ID, 'First', first.id)
      expect((await sync(CASE_ID)).errors).toEqual([])
      expect(names(getTagsForNote(firstNote))).toEqual(['Suspect'])

      await activate(owner)
      updateTag({ id: first.id, name: 'Cleared' })
      const second = createTag({ name: 'Suspect', color: '#0000ff' })
      const secondNote = taggedNote(CASE_ID, 'Second', second.id)
      updateTag({ id: first.id, color: '#00ff00' })
      createNote({ caseId: CASE_ID, title: 'Later' })

      const result = await sync(CASE_ID)
      expect(result.errors).toEqual([])
      // The two tags, the application and the two notes.
      expect(result.rowsApplied).toBe(5)
      expect(getTag(first.id)).toEqual({ id: first.id, name: 'Cleared', color: '#00ff00' })
      expect(getTag(second.id)).toEqual({ id: second.id, name: 'Suspect', color: '#0000ff' })
      expect(names(getTagsForNote(firstNote))).toEqual(['Cleared'])
      expect(names(getTagsForNote(secondNote))).toEqual(['Suspect'])
      expect(
        listNotes(CASE_ID)
          .map(({ title }) => title)
          .sort()
      ).toEqual(['First', 'Later', 'Second'])
    })

    // The rows a member refused are asked for again, since no cursor passed them.
    it('brings a member stopped by the earlier index up to date once it is replaced', async () => {
      const first = createTag({ name: 'Suspect' })
      taggedNote(CASE_ID, 'First', first.id)
      expect((await sync(CASE_ID)).errors).toEqual([])
      await activate(owner)
      updateTag({ id: first.id, name: 'Cleared' })
      const second = createTag({ name: 'Suspect' })
      const secondNote = taggedNote(CASE_ID, 'Second', second.id)
      updateTag({ id: first.id, color: '#00ff00' })
      const source = recordSource(CASE_ID, owner)

      await activate(member)
      getDb().exec(`
        DROP INDEX idx_tags_author_name;
        CREATE UNIQUE INDEX idx_tags_author_name
          ON tags(COALESCE(author_installation_id, ''), name);
      `)
      expect((await pull(CASE_ID, source)).errors).toEqual([
        { kind: 'peer', detail: expect.stringContaining('idx_tags_author_name') }
      ])
      getDb().pragma('user_version = 54')
      await activate(member)
      expect((await pull(CASE_ID, source)).errors).toEqual([])
      expect(names(getTagsForNote(secondNote))).toEqual(['Suspect'])
      expect(getTag(first.id)?.name).toBe('Cleared')
    })

    it('carries the reused name into one Case before the rename arrives through another', async () => {
      const first = createTag({ name: 'Suspect' })
      const firstNote = taggedNote(OTHER_CASE_ID, 'First', first.id)
      expect((await sync(OTHER_CASE_ID)).errors).toEqual([])

      await activate(owner)
      updateTag({ id: first.id, name: 'Cleared' })
      const second = createTag({ name: 'Suspect' })
      const secondNote = taggedNote(CASE_ID, 'Second', second.id)

      const result = await sync(CASE_ID)
      expect(result.errors).toEqual([])
      expect(result.rowsApplied).toBe(3)
      expect(getTagsForNote(secondNote).map(({ id }) => id)).toEqual([second.id])
      // The rename belongs to the other Case, and arrives with it.
      expect(names(getTagsForNote(firstNote))).toEqual(['Suspect'])
      expect((await sync(OTHER_CASE_ID)).errors).toEqual([])
      expect(names(getTagsForNote(firstNote))).toEqual(['Cleared'])
    })

    it('carries a rename to the name of a tag deleted before', async () => {
      const deleted = createTag({ name: 'Suspect' })
      taggedNote(CASE_ID, 'First', deleted.id)
      deleteTag(deleted.id)
      const kept = createTag({ name: 'Cleared' })
      const note = taggedNote(CASE_ID, 'Second', kept.id)
      expect((await sync(CASE_ID)).errors).toEqual([])

      await activate(owner)
      expect(updateTag({ id: kept.id, name: 'Suspect' })?.name).toBe('Suspect')
      expect((await sync(CASE_ID)).errors).toEqual([])
      expect(getTagsForNote(note).map(({ id, name }) => [id, name])).toEqual([[kept.id, 'Suspect']])
    })
  })

  describe('through a Case Archive', () => {
    const deletedTagIds = (): string[] =>
      (
        getDb()
          .prepare('SELECT id FROM tags WHERE deleted_at IS NOT NULL ORDER BY rowid')
          .all() as Array<{ id: string }>
      ).map(({ id }) => id)

    it('imports a Case that holds a tag deleted on the same installation', async () => {
      const tag = createTag({ name: 'Evidence' })
      const caseId = await taggedCase(tag.id)
      deleteTag(tag.id)

      expect(await importedTags(await exported(caseId))).toEqual({ note: [], capture: [] })
      expect(listTags()).toEqual([])
      expect(deletedTagIds()).toHaveLength(2)
      // Using the name again restores the tag the installation deleted, which its members hold,
      // and not the copy the import added.
      expect(createTag({ name: 'Evidence' }).id).toBe(tag.id)
    })

    it('imports a backup made before the tag was deleted', async () => {
      const tag = createTag({ name: 'Evidence' })
      const backup = await exported(await taggedCase(tag.id))
      deleteTag(tag.id)

      expect(await importedTags(backup)).toEqual({ note: ['Evidence'], capture: ['Evidence'] })
      expect(deletedTagIds()).toEqual([tag.id])
    })

    it('imports another Case whose tag has a name deleted here', async () => {
      const archive = await exported(await taggedCase(createTag({ name: 'Evidence' }).id))

      await activate(member)
      const own = createTag({ name: 'Evidence' })
      taggedNote(await sharedCase(member), 'Own', own.id)
      deleteTag(own.id)
      expect(deletedTagIds()).toEqual([own.id])

      expect(await importedTags(archive)).toEqual({ note: ['Evidence'], capture: ['Evidence'] })
      expect(deletedTagIds()).toEqual([own.id])
    })

    // Merging two spellings leaves the deleted one beside the live one, and the archive lists tags
    // in the order of their ids. The deleted tag has the lower id, so the import meets it first.
    async function mergedSpellings(): Promise<{ kept: Tag; archive: string }> {
      const [deleted, kept] = [
        createTag({ name: 'evidence' }),
        createTag({ name: 'Evidence' })
      ].sort((a, b) => (a.id < b.id ? -1 : 1))
      const caseId = await taggedCase(deleted.id)
      mergeTags({ sourceId: deleted.id, targetId: kept.id })
      return { kept, archive: await exported(caseId) }
    }

    it('keeps the live tag of a merged pair that differs in letter case', async () => {
      const { kept, archive } = await mergedSpellings()

      await activate(member)
      expect(await importedTags(archive)).toEqual({ note: [kept.name], capture: [kept.name] })
    })

    it('keeps it where the importing installation holds a live tag of that name', async () => {
      const { archive } = await mergedSpellings()

      await activate(member)
      const held = createTag({ name: 'EVIDENCE' })
      expect(await importedTags(archive)).toEqual({ note: ['EVIDENCE'], capture: ['EVIDENCE'] })
      expect(listTags().map(({ id }) => id)).toEqual([held.id])
    })

    // The two spellings become one tag, so the two applications of each record become one too.
    it.each(['before', 'after'] as const)(
      'keeps the live one of two spellings when the one taken off sorts %s it',
      async (side) => {
        const kept = createTag({ name: 'Evidence' })
        const caseId = await taggedCase(kept.id)
        const takenOff = tagSorted(side, kept, 'evidence')
        putOnAndTakeOff(takenOff.id, listNotes(caseId)[0].id, listCaptures(caseId)[0].id)
        const archive = await exported(caseId)

        await activate(member)
        const held = createTag({ name: 'EVIDENCE' })
        expect(await importedTags(archive)).toEqual({ note: ['EVIDENCE'], capture: ['EVIDENCE'] })
        expect(listTags().map(({ id }) => id)).toEqual([held.id])
      }
    )
  })

  describe('through a Case Archive and then a sync', () => {
    beforeEach(shareBothCases)

    // An imported copy under the author's own id would refuse the author's row at every sync.
    it('carries a deleted tag from its author after an archive brought a copy of it', async () => {
      const deleted = createTag({ name: 'evidence' })
      const kept = createTag({ name: 'Evidence' })
      taggedNote(CASE_ID, 'First', deleted.id)
      const caseId = await taggedCase(deleted.id)
      mergeTags({ sourceId: deleted.id, targetId: kept.id })
      const archive = await exported(caseId)

      await activate(member)
      createTag({ name: 'Evidence' })
      await importCaseArchive(archive)
      expect((await sync(CASE_ID)).errors).toEqual([])

      await activate(owner)
      expect(createTag({ name: 'evidence' }).id).toBe(deleted.id)
      const note = taggedNote(CASE_ID, 'Second', deleted.id)
      expect((await sync(CASE_ID)).errors).toEqual([])
      expect(getTagsForNote(note).map(({ id, name }) => [id, name])).toEqual([
        [deleted.id, 'evidence']
      ])
    })

    // Another member's tag keeps the id its author signed, so it verifies where it is passed on.
    it('keeps the id and signature of a tag another member deleted', async () => {
      const tag = createTag({ name: 'Evidence' })
      taggedNote(CASE_ID, 'First', tag.id)
      deleteTag(tag.id)
      const rowOf = (): unknown =>
        getDb()
          .prepare('SELECT id, author_installation_id, row_signature FROM tags WHERE name = ?')
          .all('Evidence')
      expect((await sync(CASE_ID)).errors).toEqual([])
      const received = rowOf()
      const archive = await exported(CASE_ID)

      await activate(await createPeer(root, 'carol', 'Carol Reader', 'CR'))
      await importCaseArchive(archive)
      expect(received).toEqual([
        {
          id: tag.id,
          author_installation_id: owner.installationId,
          row_signature: expect.any(String)
        }
      ])
      expect(rowOf()).toEqual(received)
    })

    // The backup's tag cannot take its id back, so it gets a new one, and its signature covers it.
    it.each([
      ['deleted', (id: string) => deleteTag(id)],
      ['renamed', (id: string) => updateTag({ id, name: 'Cleared' })]
    ])('carries a tag from a backup made before it was %s', async (_change, change) => {
      const tag = createTag({ name: 'Evidence', color: '#ff0000' })
      taggedNote(CASE_ID, 'First', tag.id)
      expect((await sync(CASE_ID)).errors).toEqual([])

      await activate(owner)
      const backup = await exported(await taggedCase(tag.id))
      change(tag.id)
      await importCaseArchive(backup)
      const restored = findOrCreateTagByName('Evidence')
      expect(restored).toMatchObject({ name: 'Evidence', color: '#ff0000' })
      expect(restored.id).not.toBe(tag.id)
      const note = taggedNote(CASE_ID, 'Second', restored.id)

      expect((await sync(CASE_ID)).errors).toEqual([])
      expect(getTagsForNote(note).map(({ id, name }) => [id, name])).toEqual([
        [restored.id, 'Evidence']
      ])
    })

    // The Owner's tag on a note the member received, and the member's backup of the Case.
    async function memberBackup(): Promise<{ tag: Tag; backup: string }> {
      const tag = createTag({ name: 'Evidence', color: '#ff0000' })
      taggedNote(CASE_ID, 'First', tag.id)
      expect((await sync(CASE_ID)).errors).toEqual([])
      return { tag, backup: await exported(CASE_ID) }
    }

    // The Owner's change of the tag, received by the member.
    async function ownerChanges(change: () => unknown): Promise<void> {
      await activate(owner)
      change()
      expect((await sync(CASE_ID)).errors).toEqual([])
    }

    const authorOf = (id: string): unknown =>
      getDb().prepare('SELECT author_installation_id FROM tags WHERE id = ?').pluck().get(id)

    // The Owner's tag holds its id here, and only the Owner could sign a copy under a new one as the
    // Owner's, so the copy is the member's.
    it.each([
      ['deleted', (id: string) => deleteTag(id)],
      ['renamed', (id: string) => updateTag({ id, name: 'Cleared' })]
    ])("carries another member's tag from a backup made before it was %s", async (_c, change) => {
      const { tag, backup } = await memberBackup()
      await ownerChanges(() => change(tag.id))

      const { newCaseId } = await importCaseArchive(backup)
      const [imported] = listTags().filter(({ name }) => name === 'Evidence')
      expect(imported).toMatchObject({ name: 'Evidence', color: '#ff0000' })
      expect(imported.id).not.toBe(tag.id)
      // The Owner still reads as the one who put it on the imported note.
      expect(Object.values(getNoteTagsForCase(newCaseId))).toEqual([
        [expect.objectContaining({ id: imported.id, own: false, others: [expect.anything()] })]
      ])

      const note = taggedNote(CASE_ID, 'Second', imported.id)
      const { captureId } = await addCapture(CASE_ID, member, 1)
      addTagToCapture({ captureId, tagId: imported.id })
      expect((await sync(CASE_ID, member, owner)).errors).toEqual([])
      expect(getTagsForNote(note)).toEqual([imported])
      expect(getTagsForCapture(captureId)).toEqual([imported])
      expect(authorOf(imported.id)).toBe(member.installationId)

      await activate(member)
      createNote({ caseId: CASE_ID, title: 'Later' })
      expect((await sync(CASE_ID, member, owner)).errors).toEqual([])
      expect(listNotes(CASE_ID).map(({ title }) => title)).toContain('Later')
    })

    it("joins another member's tag to this installation's live tag of that name", async () => {
      const { tag, backup } = await memberBackup()
      const own = createTag({ name: 'evidence', color: '#0000ff' })
      await ownerChanges(() => deleteTag(tag.id))

      const { newCaseId } = await importCaseArchive(backup)
      const [note] = listNotes(newCaseId)
      expect(getTagsForNote(note.id)).toEqual([own])
      expect(listTags()).toEqual([own])
    })

    // Both tags need a new id, and this installation can hold one live tag of the name.
    it("joins another member's tag to this installation's own from the same backup", async () => {
      const { tag } = await memberBackup()
      const own = createTag({ name: 'Evidence' })
      const [{ id: noteId }] = listNotes(CASE_ID)
      addTagToNote({ noteId, tagId: own.id })
      const backup = await exported(CASE_ID)
      deleteTag(own.id)
      await ownerChanges(() => deleteTag(tag.id))

      const { newCaseId } = await importCaseArchive(backup)
      expect(names(listTags())).toEqual(['Evidence'])
      const [{ id }] = listTags()
      expect(Object.values(getNoteTagsForCase(newCaseId))).toEqual([
        [expect.objectContaining({ id, own: true, others: [expect.anything()] })]
      ])
    })

    // Here the joined tag also brings the member's deleted applications, on the records that carry
    // the member's own tag.
    it.each(['before', 'after'] as const)(
      "keeps the member's own tag where another member's, taken off and joined to it, sorts %s it",
      async (side) => {
        const { tag } = await memberBackup()
        const [{ id: noteId }] = listNotes(CASE_ID)
        const { captureId } = await addCapture(CASE_ID, member, 1)
        putOnAndTakeOff(tag.id, noteId, captureId)
        const own = tagSorted(side === 'before' ? 'after' : 'before', tag, 'Evidence')
        addTagToNote({ noteId, tagId: own.id })
        addTagToCapture({ captureId, tagId: own.id })
        const backup = await exported(CASE_ID)
        await ownerChanges(() => deleteTag(tag.id))

        const { newCaseId } = await importCaseArchive(backup)
        const [capture] = listCaptures(newCaseId)
        expect(getTagsForCapture(capture.id).map(({ id }) => id)).toEqual([own.id])
        expect(Object.values(getNoteTagsForCase(newCaseId))).toEqual([
          [expect.objectContaining({ id: own.id, own: true, others: [expect.anything()] })]
        ])
      }
    )

    // A member's backup names the Owner as the author of a tag the Owner holds as its own.
    it("finds the author's own tag in a backup another member made", async () => {
      const { tag, backup } = await memberBackup()
      await activate(owner)
      const { newCaseId } = await importCaseArchive(backup)
      const [note] = listNotes(newCaseId)
      expect(getTagsForNote(note.id)).toEqual([tag])
      expect(listTags()).toEqual([tag])
    })
  })
})
