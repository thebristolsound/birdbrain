import { describe, expect, it } from 'vitest'
import { getSchema } from '@tiptap/core'
import { noteExtensions } from '@shared/noteDoc'
import {
  captureDeletionText,
  deletedCaptureNotices,
  editorMentions,
  filterNotes,
  noteAge,
  noteCaptureLink,
  noteMentions,
  noteSource,
  noteSnippet,
  usedNoteTags
} from '@renderer/components/notes/notesWorkspaceModel'
import type { Note } from '@shared/types'
const now = Date.parse('2026-09-23T12:00:00Z')
const notes: Note[] = [
  {
    id: 'a',
    caseId: 'c',
    title: 'Zulu',
    body: '',
    createdAt: '2026-09-23T10:00:00Z',
    updatedAt: ''
  },
  {
    id: 'b',
    caseId: 'c',
    title: 'Alpha',
    body: '',
    createdAt: '2026-09-20T10:00:00Z',
    updatedAt: '',
    bodyDoc: JSON.stringify({
      type: 'doc',
      content: [
        {
          type: 'paragraph',
          content: [
            { type: 'mention', attrs: { targetType: 'tag', targetId: 't', label: 'Research' } }
          ]
        }
      ]
    })
  },
  {
    id: 'c',
    caseId: 'c',
    title: 'Older',
    body: '',
    createdAt: '2026-08-20T10:00:00Z',
    updatedAt: ''
  }
]
describe('note list projection', () => {
  it('sorts independently of filtering without mutating the server list', () => {
    expect(filterNotes(notes, 'newest', '', 'all', now).map((n) => n.id)).toEqual(['a', 'b', 'c'])
    expect(filterNotes(notes, 'oldest', '', 'all', now).map((n) => n.id)).toEqual(['c', 'b', 'a'])
    expect(filterNotes(notes, 'title', '', 'all', now).map((n) => n.id)).toEqual(['b', 'c', 'a'])
    expect(filterNotes(notes, 'newest', '', 'today', now).map((n) => n.id)).toEqual(['a'])
    expect(filterNotes(notes, 'newest', '', '7days', now).map((n) => n.id)).toEqual(['a', 'b'])
    expect(filterNotes(notes, 'newest', 't', 'all', now).map((n) => n.id)).toEqual(['b'])
    expect(notes.map((n) => n.id)).toEqual(['a', 'b', 'c'])
  })
  it('gets tag identities only from real body mentions, tolerating legacy and corrupt documents', () => {
    expect(usedNoteTags([...notes, notes[1]])).toEqual([
      { targetType: 'tag', targetId: 't', label: 'Research' }
    ])
    expect(noteMentions('{')).toEqual([])
    expect(noteMentions()).toEqual([])
  })
  it('keeps snippets plain and resolves mention labels while preserving legacy fallback text', () => {
    const resolve = () => ({ label: 'Renamed tag' })
    expect(noteSnippet(notes[1], resolve)).toBe('#Renamed tag')
    expect(noteSnippet(notes[1], () => ({ label: null }))).toBe('#Research')
    expect(noteSnippet({ ...notes[0], body: 'Legacy' }, resolve)).toBe('Legacy')
    expect(noteSnippet({ ...notes[0], bodyDoc: '{', body: 'Fallback' }, resolve)).toBe('Fallback')
  })

  it('provides compact source and age labels', () => {
    expect(noteSource(notes[0])).toBe('No linked capture')
    expect(
      noteSource({ ...notes[0], captureId: 'cap', sourceUrl: 'https://example.com/path' })
    ).toBe('example.com')
    expect(noteSource({ ...notes[0], captureId: 'cap', sourceUrl: 'broken' })).toBe('broken')
    expect(noteAge('2026-09-23T12:00:00Z', now)).toBe('just now')
    expect(noteAge('2026-09-23T11:30:00Z', now)).toBe('30m ago')
    expect(noteAge(notes[0].createdAt, now)).toBe('2h ago')
    expect(noteAge(notes[1].createdAt, now)).toBe('3d ago')
  })

  // A note keeps its link to a Capture deleted from a Shared Case (#1877). The
  // link is read against the Case's Capture list, as a Mention chip is, and a
  // Capture the list lacks is deleted only when no Case holds it.
  it('noteCaptureLink reads none, loading, live and deleted', () => {
    const asked: Array<[string, string]> = []
    const resolver = (status: 'loading' | 'resolved' | 'missing') => (type: string, id: string) => {
      asked.push([type, id])
      return { status }
    }
    expect(noteCaptureLink({ captureId: undefined }, resolver('resolved'))).toBe('none')
    expect(asked).toEqual([])
    expect(noteCaptureLink({ captureId: 'cap' }, resolver('loading'))).toBe('loading')
    expect(noteCaptureLink({ captureId: 'cap' }, resolver('resolved'))).toBe('live')
    expect(noteCaptureLink({ captureId: 'cap' }, resolver('missing'), 'loading')).toBe('loading')
    expect(noteCaptureLink({ captureId: 'cap' }, resolver('missing'), 'held')).toBe('live')
    expect(noteCaptureLink({ captureId: 'cap' }, resolver('missing'), 'gone')).toBe('deleted')
    expect(asked).toEqual([
      ['capture', 'cap'],
      ['capture', 'cap'],
      ['capture', 'cap'],
      ['capture', 'cap'],
      ['capture', 'cap']
    ])
  })

  it('noteSource says Deleted capture', () => {
    const linked = { ...notes[0], captureId: 'cap', sourceUrl: 'https://example.com/path' }
    expect(noteSource(linked, 'deleted')).toBe('Deleted capture')
    expect(noteSource(linked, 'loading')).toBe('example.com')
    expect(noteSource(linked, 'live')).toBe('example.com')
    expect(noteSource(notes[0], 'none')).toBe('No linked capture')
  })
})

describe('editorMentions', () => {
  it('reads the same mentions from a live document as noteMentions reads from its JSON', () => {
    const json = {
      type: 'doc',
      content: [
        {
          type: 'paragraph',
          content: [
            { type: 'text', text: 'See ' },
            { type: 'mention', attrs: { targetType: 'capture', targetId: 'c1', label: 'Home' } },
            { type: 'text', text: ' and ' },
            { type: 'mention', attrs: { targetType: 'tag', targetId: 't1', label: 'Lead' } }
          ]
        },
        { type: 'paragraph', content: [{ type: 'text', text: 'No mentions here' }] }
      ]
    }
    const doc = getSchema(noteExtensions()).nodeFromJSON(json)
    expect(editorMentions(doc)).toEqual([
      { targetType: 'capture', targetId: 'c1', label: 'Home' },
      { targetType: 'tag', targetId: 't1', label: 'Lead' }
    ])
    expect(editorMentions(doc)).toEqual(noteMentions(JSON.stringify(json)))
  })
})

// #2540: pin notes are filtered and labelled with the rest.
describe('pin notes in the Notes model', () => {
  const pinNote: Note = {
    id: 'p',
    caseId: 'c',
    title: '',
    body: 'Pin text',
    createdAt: '2026-09-23T11:00:00Z',
    updatedAt: '',
    pin: {
      number: 1,
      captureId: 'cap',
      captureTitle: 'Booking page',
      authorName: null,
      authorHue: 'accent',
      captureDeleted: false,
      readOnly: false
    }
  }

  it('keeps only pin notes under the pin filter, and every note without it', () => {
    const all = [...notes, pinNote]
    expect(filterNotes(all, 'newest', '', 'all', now, 'pins').map((n) => n.id)).toEqual(['p'])
    expect(filterNotes(all, 'newest', '', 'all', now).map((n) => n.id)).toEqual([
      'p',
      'a',
      'b',
      'c'
    ])
  })

  it('sorts a pin note by the name it is shown with', () => {
    const all = [...notes, pinNote]
    expect(filterNotes(all, 'title', '', 'all', now).map((n) => n.id)).toEqual(['b', 'c', 'p', 'a'])
  })

  it('says who deleted a Capture and when, or only that it was deleted', () => {
    expect(
      captureDeletionText({
        captureId: 'cap',
        operatorName: 'J. Lind',
        timestamp: '2026-12-13T23:30:00.000Z'
      })
    ).toBe('J. Lind deleted this Capture on Dec 13, 2026. The note is kept.')
    expect(captureDeletionText(undefined)).toBe('Capture deleted. The note is kept.')
    expect(
      captureDeletionText({ captureId: 'cap', operatorName: '', timestamp: '2026-12-13' })
    ).toBe('Capture deleted. The note is kept.')
  })

  it("reads the Note a Mention points at, not a pin's own copy that shares its id", () => {
    const copy = { ...pinNote, pin: { ...pinNote.pin!, readOnly: true, copy: true as const } }
    const gone = { ...pinNote, pin: { ...pinNote.pin!, number: 4, captureDeleted: true } }
    const mentions = [{ targetType: 'note' as const, targetId: 'p', label: '' }]
    expect(
      deletedCaptureNotices(notes[0], mentions, [copy, gone], []).map((n) => n.mention)
    ).toEqual(['@Pin 4 · Booking page'])
  })

  it('lists its own deleted Capture once, and each mentioned pin note whose Capture is gone', () => {
    const gone = { ...pinNote, pin: { ...pinNote.pin!, captureDeleted: true } }
    const other = { ...gone, id: 'q', pin: { ...gone.pin, number: 3, captureId: 'cap2' } }
    const live = { ...pinNote, id: 'r' }
    const mentions = ['q', 'q', 'r', 'p'].map((id) => ({
      targetType: 'note' as const,
      targetId: id,
      label: ''
    }))
    const deletions = [{ captureId: 'cap2', operatorName: 'R. Vance', timestamp: '2026-12-01' }]
    expect(deletedCaptureNotices(gone, mentions, [gone, other, live], deletions)).toEqual([
      { key: 'p', mention: null, text: 'Capture deleted. The note is kept.' },
      {
        key: 'q',
        mention: '@Pin 3 · Booking page',
        text: 'R. Vance deleted this Capture on Dec 1, 2026. The note is kept.'
      }
    ])
  })
})
