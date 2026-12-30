import { describe, it, expect } from 'vitest'
import {
  EMPTY_MENTION_SOURCES,
  MAX_MENTION_ROWS,
  committedFiles,
  mentionDisplayText,
  noteLabel,
  rankMentionCandidates,
  resolveMention,
  type MentionSources
} from '@renderer/components/notes/mention/mentionModel'
import { noteDocToText } from '@shared/noteDoc'
import { CAPTURE_A, INVENTORY, LEDGER_PDF } from '../dataFixtures'

// A Mention of a Capture is a citation in a note, so it leads with the Exhibit
// citation the main process resolved (#1510) and falls back to the title, then
// the URL, exactly as before when no citation is on the row.

const loaded = { capture: true, exhibit: true, note: true, selector: true, tag: true }

describe('resolveMention — capture label', () => {
  it('leads with the Exhibit citation when the row carries one', () => {
    const sources = {
      ...EMPTY_MENTION_SOURCES,
      captures: [
        {
          id: 'cap1',
          title: 'Nightjar thread',
          url: 'https://x.example/t',
          exhibitCitation: 'NK-12'
        }
      ]
    }
    expect(resolveMention('capture', 'cap1', sources, loaded).label).toBe('NK-12 · Nightjar thread')
  })

  it('keeps the title, then the URL, when there is no citation', () => {
    const sources = {
      ...EMPTY_MENTION_SOURCES,
      captures: [
        { id: 'cap1', title: 'Nightjar thread', url: 'https://x.example/t' },
        { id: 'cap2', title: '', url: 'https://x.example/untitled' }
      ]
    }
    expect(resolveMention('capture', 'cap1', sources, loaded).label).toBe('Nightjar thread')
    expect(resolveMention('capture', 'cap2', sources, loaded).label).toBe(
      'https://x.example/untitled'
    )
  })
})

describe('rankMentionCandidates — capture citation', () => {
  const sources = {
    ...EMPTY_MENTION_SOURCES,
    captures: [
      { id: 'cap1', title: 'Nightjar thread', url: 'https://x.example/t', exhibitCitation: '12' }
    ]
  }

  it('finds a capture by its citation and shows it, but keeps it out of the stored label', () => {
    const [row] = rankMentionCandidates({ sigil: '@', query: '12', sources })
    expect(row).toMatchObject({ targetId: 'cap1', label: 'Nightjar thread', citation: '12' })
    expect(mentionDisplayText(row)).toBe('12 · Nightjar thread')
  })

  // Known answer: the label a picked row stores is what the note's text, its
  // search index and the exported notes file carry. It is the name alone, as
  // before #1510, because the citation prefix is decided when it is shown.
  it('stores the same note text as a mention of an uncited capture', () => {
    const [{ targetType, targetId, label }] = rankMentionCandidates({
      sigil: '@',
      query: 'nightjar',
      sources
    })
    const doc = {
      type: 'doc',
      content: [
        {
          type: 'paragraph',
          content: [
            { type: 'text', text: 'See ' },
            { type: 'mention', attrs: { targetType, targetId, label } }
          ]
        }
      ]
    }
    expect(noteDocToText(doc)).toBe('See @Nightjar thread')
  })

  it('leaves an uncited row without a citation', () => {
    const [row] = rankMentionCandidates({
      sigil: '@',
      query: 'nightjar',
      sources: {
        ...EMPTY_MENTION_SOURCES,
        captures: [{ id: 'cap2', title: 'Nightjar thread', url: 'https://x.example/t' }]
      }
    })
    expect(row).not.toHaveProperty('citation')
    expect(mentionDisplayText(row)).toBe('Nightjar thread')
  })
})

// #1192: a committed file is mentioned as an Exhibit that is not a Capture.
describe('a committed file in Mentions', () => {
  // A Capture, its Derived File, a staged file and a committed file.
  const rows = [...INVENTORY, LEDGER_PDF]
  const sources: MentionSources = {
    ...EMPTY_MENTION_SOURCES,
    captures: [{ id: CAPTURE_A.id, title: 'Example page', url: 'https://x.example/' }],
    notes: [{ id: 'n1', title: 'Timeline' }],
    files: committedFiles(rows)
  }

  it('takes the committed files alone out of the inventory', () => {
    expect(committedFiles(rows).map((f) => f.id)).toEqual(['file-a'])
  })

  it('offers files after captures and notes, and a Capture once, as a Capture', () => {
    const offered = rankMentionCandidates({ sigil: '@', query: '', sources })
    expect(offered.map((r) => [r.targetType, r.targetId])).toEqual([
      ['capture', 'cap-a'],
      ['note', 'n1'],
      ['exhibit', 'file-a']
    ])
  })

  it.each(['ledger', '3'])('finds a file by %s, and stores its name alone', (query) => {
    const [row, ...rest] = rankMentionCandidates({ sigil: '@', query, sources })
    expect(rest).toEqual([])
    expect(row).toMatchObject({ targetId: 'file-a', label: 'ledger.pdf', meta: 'file' })
    expect(mentionDisplayText(row)).toBe('3 · ledger.pdf')
  })

  // 44 Captures and one file, whose number and name are part of many Captures' own.
  const crowded = (cite: (n: number) => string): MentionSources => ({
    ...EMPTY_MENTION_SOURCES,
    captures: Array.from({ length: 45 }, (_, i) => i + 1)
      .filter((n) => n !== 3)
      .map((n) => ({
        id: `cap-${n}`,
        title: `Bank statement page ${n}`,
        url: `https://x.example/${n}`,
        exhibitCitation: cite(n)
      })),
    files: [{ id: 'file-3', name: 'statement march.pdf', citation: cite(3), kind: 'document' }]
  })
  const offeredFor = (query: string, from: MentionSources) =>
    rankMentionCandidates({ sigil: '@', query, sources: from }).map((r) => r.targetId)

  it.each([
    ['its number', '3', (n: number) => `${n}`],
    ['its whole citation', 'nk-3', (n: number) => `NK-${n}`],
    ['its number without the prefix', '3', (n: number) => `NK-${n}`]
  ])('puts a file first when %s is typed, in a Case with many Captures', (_, query, cite) => {
    const offered = offeredFor(query, crowded(cite))
    expect(offered).toHaveLength(MAX_MENTION_ROWS)
    expect(offered[0]).toBe('file-3')
  })

  it('keeps the last row for a file when Captures would fill the list', () => {
    const sources = crowded((n) => `${n}`)
    const captures = ['cap-1', 'cap-2', 'cap-4', 'cap-5', 'cap-6']
    expect(offeredFor('statement', sources)).toEqual([...captures, 'file-3'])
    // With nothing typed, the list is as it was before files joined it.
    expect(offeredFor('', sources)).toEqual([...captures, 'cap-7'])
  })

  it('resolves to the current name, and is missing only once the inventory was read', () => {
    expect(resolveMention('exhibit', 'file-a', sources, loaded).label).toBe('3 · ledger.pdf')
    expect(resolveMention('exhibit', 'gone', sources, { ...loaded, exhibit: false }).status).toBe(
      'loading'
    )
    for (const id of ['gone', 'cap-a', 'thumb-a', 'staged-1']) {
      expect(resolveMention('exhibit', id, sources, loaded).status).toBe('missing')
    }
  })
})

// #2540: a pin's Note has no title; it is named by its pin and the Capture the pin is on.
describe('a pin note in Mentions', () => {
  const pin = {
    number: 2,
    captureId: 'cap1',
    captureTitle: 'Schedule change notice',
    authorName: null,
    authorHue: 'accent' as const,
    captureDeleted: false,
    readOnly: false
  }
  const pinNote = { id: 'p1', title: '', pin, sourceUrl: 'https://ferry.example/notices' }

  it('offers a pin note by its pin and Capture, marked as a pin note', () => {
    const sources = { ...EMPTY_MENTION_SOURCES, notes: [pinNote] }
    const [row] = rankMentionCandidates({ sigil: '@', query: 'pin', sources })
    expect(row).toMatchObject({
      targetType: 'note',
      targetId: 'p1',
      label: 'Pin 2 · Schedule change notice',
      meta: 'pin note'
    })
  })

  it('names the host of the kept address once the Capture is deleted', () => {
    const deleted = { ...pinNote, pin: { ...pin, captureTitle: null, captureDeleted: true } }
    const sources = { ...EMPTY_MENTION_SOURCES, notes: [deleted] }
    expect(resolveMention('note', 'p1', sources, loaded).label).toBe('Pin 2 · ferry.example')
    const [row] = rankMentionCandidates({ sigil: '@', query: 'pin', sources })
    expect(row.meta).toBe('pin note · Capture deleted')
  })

  // Review of #2581: no Note of the pin's author holds the id of a pin shown by its own copy, so a
  // Mention of it would point at nothing, or at another author's or another Case's Note.
  it("does not offer a pin's own copy, and offers and names the Note that holds its id", () => {
    const copy = { ...pinNote, pin: { ...pin, readOnly: true, copy: true as const } }
    const offered = (notes: MentionSources['notes']) =>
      rankMentionCandidates({
        sigil: '@',
        query: '',
        sources: { ...EMPTY_MENTION_SOURCES, notes }
      }).map((row) => [row.targetId, row.label])
    expect(offered([copy])).toEqual([])
    const unrelated = { id: 'p1', title: 'Crew roster' }
    expect(offered([copy, unrelated])).toEqual([['p1', 'Crew roster']])

    const label = (notes: MentionSources['notes']) =>
      resolveMention('note', 'p1', { ...EMPTY_MENTION_SOURCES, notes }, loaded).label
    expect(label([copy, unrelated])).toBe('Crew roster')
    // A member's note can mention a pin whose Note has not arrived: that pin is its copy.
    expect(label([copy])).toBe('Pin 2 · Schedule change notice')
  })

  it('still names an ordinary note by its title', () => {
    const sources = { ...EMPTY_MENTION_SOURCES, notes: [{ id: 'n1', title: 'Crew roster' }] }
    expect(resolveMention('note', 'n1', sources, loaded).label).toBe('Crew roster')
    expect(noteLabel({ title: '' })).toBe('(Untitled note)')
  })
})
