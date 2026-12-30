import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { QueryClient, QueryClientProvider, useQuery } from '@tanstack/react-query'
import { toast } from 'sonner'
import type { Note, NoteTag, NoteTagMember, Tag } from '@shared/types'
import type { RemoveTagFromNoteResult } from '@shared/ipc'
import { NoteTagRow } from '@renderer/components/notes/NoteTagRow'
import { AppToaster } from '@renderer/components/ui/toaster'
import { noteTagsForCaseQueryOptions } from '@renderer/lib/api/tags'
import type { MentionResolver } from '@renderer/components/notes/mention/useMentionSources'
import { fakeBridge } from '../renderer/fakeBridge'
import { stubResizeObserver } from './resizeObserverStub'

// The tags in the open note's header (#2284): adding one, taking one off, and Undo. The notices
// are read from the app's own toaster.

const NOTE: Note = {
  id: 'n1',
  caseId: 'case1',
  captureId: 'cap1',
  title: 'Crossing timeline',
  body: 'text',
  createdAt: '2026-12-01T00:00:00Z',
  updatedAt: '2026-12-01T00:00:00Z'
}
const DANA: NoteTagMember = { name: 'Dana Kerr', code: 'DK', hue: 1 }
const LIND: NoteTagMember = { name: 'J. Lind', code: 'JL', hue: 2 }
const STRANGER: NoteTagMember = { name: null, code: null, hue: 3 }

// What main holds: the installation's tag list and the note's tags.
let allTags: Tag[]
let onNote: NoteTag[]
let removal: Partial<RemoveTagFromNoteResult>
const applyToNote = vi.fn()
const removeFromNote = vi.fn()
const restoreToNote = vi.fn()
const onOpenTag = vi.fn()

const resolve: MentionResolver = (type, id) =>
  type === 'capture' && id === 'cap1'
    ? { status: 'resolved', label: 'NK-12 · Schedule change', color: '#336699' }
    : { status: 'missing', label: null, color: '#336699' }

const tag = (name: string, extra: Partial<NoteTag> = {}): NoteTag => ({
  id: `t-${name}`,
  name,
  own: true,
  others: [],
  ...extra
})
const refused = (code: string) => Object.assign(new Error('refused'), { code })

function Row({ note }: { note: Note }) {
  const read = useQuery(noteTagsForCaseQueryOptions(note.caseId))
  return (
    <NoteTagRow
      note={note}
      tags={read.data ? (read.data[note.id] ?? []) : undefined}
      resolve={resolve}
      onOpenTag={onOpenTag}
    />
  )
}

function renderRow(note = NOTE) {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } }
  })
  return render(
    <QueryClientProvider client={client}>
      <Row note={note} />
    </QueryClientProvider>
  )
}

const pills = () =>
  screen.queryByTestId('note-tags')
    ? within(screen.getByTestId('note-tags'))
        .getAllByRole('listitem')
        .map((item) => item.textContent)
    : []
const removeMarks = () => screen.queryAllByRole('button', { name: /^Remove / })
const options = () => screen.queryAllByTestId('note-tag-option').map((o) => o.textContent)
const notice = async (title: string) =>
  (await screen.findByText(title)).closest('[data-sonner-toast]') as HTMLElement
const subtitle = (item: HTMLElement) =>
  item.querySelector('[data-description]')?.textContent ?? null

async function openPicker() {
  await waitFor(() => expect(window.birdbrain.tags.noteTagsForCase).toHaveBeenCalled())
  fireEvent.click(screen.getByTestId('note-tag-add'))
  return screen.findByLabelText('Tag name')
}

async function typeAndEnter(name: string) {
  const input = await openPicker()
  await waitFor(() => expect(options()).not.toEqual([]))
  fireEvent.change(input, { target: { value: name } })
  await act(async () => {
    fireEvent.submit(input.closest('form')!)
  })
}

beforeEach(() => {
  vi.clearAllMocks()
  stubResizeObserver()
  // On its own, as in the app, where a notice outlasts the screen that raised it.
  render(<AppToaster />)
  allTags = [tag('evidence'), tag('harbor-ops')].map(({ id, name }) => ({ id, name }))
  onNote = []
  removal = {}
  applyToNote.mockImplementation(async ({ name, tagId }: { name?: string; tagId?: string }) => {
    const applied = allTags.find((t) => t.id === tagId) ?? { id: `t-${name}`, name: name! }
    onNote = [...onNote, { ...applied, own: true, others: [] }]
    return { tag: applied }
  })
  removeFromNote.mockImplementation(async ({ tagId }: { tagId: string }) => {
    const others = onNote.find((t) => t.id === tagId)?.others ?? []
    onNote = onNote.flatMap((t) =>
      t.id !== tagId ? [t] : others.length > 0 ? [{ ...t, own: false }] : []
    )
    return { removed: true, others, captureDeleted: false, ...removal }
  })
  restoreToNote.mockImplementation(async ({ tagId }: { tagId: string }) => {
    const held = onNote.find((t) => t.id === tagId)
    onNote = held
      ? onNote.map((t) => (t === held ? { ...t, own: true } : t))
      : [...onNote, { ...allTags.find((t) => t.id === tagId)!, own: true, others: [] }]
  })
  fakeBridge({
    diagnostics: { log: vi.fn(async () => 'cid-1') },
    tags: {
      list: vi.fn(async () => [...allTags]),
      noteTagsForCase: vi.fn(async () => (onNote.length > 0 ? { n1: [...onNote] } : {})),
      applyToNote,
      removeFromNote,
      restoreToNote
    }
  })
})

// sonner removes a dismissed toast on a timer it never clears; see AppToaster.test.tsx.
afterEach(async () => {
  act(() => {
    toast.dismiss()
  })
  await waitFor(() => expect(document.querySelector('[data-sonner-toast]')).toBeNull())
  cleanup()
})

describe('adding a tag', () => {
  it('offers the control on a note with no tag, and applies a listed tag by its id', async () => {
    onNote = [tag('evidence')]
    allTags.push({ id: 't-theirs', name: 'night-watch' })
    renderRow()
    await waitFor(() => expect(pills()).toEqual(['evidence']))
    await openPicker()
    // The tag this Operator has on the note already is not offered.
    await waitFor(() => expect(options()).toEqual(['harbor-ops', 'night-watch']))

    fireEvent.click(screen.getByRole('button', { name: 'night-watch' }))
    await waitFor(() => expect(pills()).toEqual(['evidence', 'night-watch']))
    expect(applyToNote).toHaveBeenCalledExactlyOnceWith({ noteId: 'n1', tagId: 't-theirs' })
    expect(options()).toEqual(['harbor-ops'])
    expect(document.activeElement).toBe(screen.getByLabelText('Tag name'))
  })

  it('creates a tag from a new name, trimmed, and shows its pill', async () => {
    renderRow()
    expect(await screen.findByTestId('note-tag-add')).toBeTruthy()
    expect(pills()).toEqual([])
    await typeAndEnter('  pier-4 ')
    await waitFor(() => expect(pills()).toEqual(['pier-4']))
    expect(applyToNote).toHaveBeenCalledExactlyOnceWith({ noteId: 'n1', name: 'pier-4' })
    expect((screen.getByLabelText('Tag name') as HTMLInputElement).value).toBe('')
  })

  it.each([
    ['one listed tag, in another case', 'EVIDENCE', { tagId: 't-evidence' }],
    ['the exact one of two that differ in case', 'Pier', { tagId: 't-upper' }],
    ['several listed tags', 'twin', { name: 'twin' }]
  ])('sends a typed name that matches %s as main needs it', async (_, typed, params) => {
    allTags.push(
      { id: 't-upper', name: 'Pier' },
      { id: 't-lower', name: 'pier' },
      { id: 't-twin-1', name: 'twin' },
      { id: 't-twin-2', name: 'twin' }
    )
    renderRow()
    await typeAndEnter(typed)
    await waitFor(() =>
      expect(applyToNote).toHaveBeenCalledExactlyOnceWith({ noteId: 'n1', ...params })
    )
  })

  it("lets this Operator apply a tag that only another member applied, as that member's tag", async () => {
    onNote = [tag('evidence', { own: false, others: [DANA] })]
    renderRow()
    await waitFor(() => expect(pills()).toEqual(['evidenceDK']))
    await typeAndEnter('evidence')
    await waitFor(() =>
      expect(applyToNote).toHaveBeenCalledExactlyOnceWith({ noteId: 'n1', tagId: 't-evidence' })
    )
  })

  it('adds nothing for a name that is on the note already, and says so', async () => {
    onNote = [tag('evidence')]
    renderRow()
    await waitFor(() => expect(pills()).toEqual(['evidence']))
    await typeAndEnter('evidence')
    expect(screen.getByText('evidence is already on this Note.')).toBeTruthy()
    expect(applyToNote).not.toHaveBeenCalled()
  })

  it.each([1, 2])(
    'adds nothing for a name this Operator has on the note, with %i more tags of that name listed',
    async (count) => {
      onNote = [tag('evidence')]
      const twins = ['t-dana', 't-lind'].slice(0, count)
      allTags.push(...twins.map((id) => ({ id, name: 'evidence' })))
      renderRow()
      await waitFor(() => expect(pills()).toEqual(['evidence']))
      await typeAndEnter('evidence')
      expect(screen.getByText('evidence is already on this Note.')).toBeTruthy()
      expect(applyToNote).not.toHaveBeenCalled()

      // A listed one can still be picked.
      expect(options()).toEqual(twins.map(() => 'evidence'))
      fireEvent.click(screen.getAllByTestId('note-tag-option')[0])
      await waitFor(() =>
        expect(applyToNote).toHaveBeenCalledExactlyOnceWith({ noteId: 'n1', tagId: 't-dana' })
      )
    }
  )

  it('applies a listed tag spelled as typed over one on the note in another case', async () => {
    onNote = [tag('evidence')]
    allTags.push({ id: 't-upper', name: 'Evidence' })
    renderRow()
    await waitFor(() => expect(pills()).toEqual(['evidence']))
    await typeAndEnter('Evidence')
    await waitFor(() =>
      expect(applyToNote).toHaveBeenCalledExactlyOnceWith({ noteId: 'n1', tagId: 't-upper' })
    )
  })

  it('says that the Capture gets the tag too, only when the note has one', async () => {
    const { unmount } = renderRow()
    await openPicker()
    expect(screen.getByText('NK-12 · Schedule change gets the tag too.')).toBeTruthy()
    unmount()
    renderRow({ ...NOTE, captureId: undefined })
    await openPicker()
    expect(screen.queryByText(/gets the tag too/)).toBeNull()
  })

  it('offers nothing while the tag list cannot be read, and says why', async () => {
    window.birdbrain.tags.list = vi.fn(async () => {
      throw new Error('database is locked')
    })
    renderRow()
    const input = await openPicker()
    expect((await screen.findByTestId('read-failed')).textContent).toContain('database is locked')
    fireEvent.change(input, { target: { value: 'evidence' } })
    fireEvent.submit(input.closest('form')!)
    expect(screen.queryByTestId('note-tag-create')).toBeNull()
    expect(applyToNote).not.toHaveBeenCalled()
  })

  it.each([
    [new Error('disk full'), 'Birdbrain could not save the change. Try again.'],
    [refused('TAG_NOT_FOUND'), 'The tag was deleted.']
  ])('says when it was not added (%s) and keeps the typed name', async (error, why) => {
    applyToNote.mockRejectedValue(error)
    renderRow()
    await typeAndEnter('harbor-ops')
    expect(subtitle(await notice('harbor-ops was not added'))).toBe(why)
    expect((screen.getByLabelText('Tag name') as HTMLInputElement).value).toBe('harbor-ops')
    expect(pills()).toEqual([])
  })
})

describe('the pills', () => {
  it('has a remove mark of its own beside the button that opens the tag', async () => {
    onNote = [tag('evidence')]
    renderRow()
    const mark = await screen.findByRole('button', { name: 'Remove tag evidence' })
    // Kept in the layout at rest, so showing it on hover or focus moves nothing.
    expect(mark.className).toMatch(/\bopacity-0\b/)
    expect(mark.className).toContain('focus-visible:opacity-100')
    expect(mark.className).toContain('group-hover:opacity-100')
    expect(mark.tabIndex).toBe(0)

    fireEvent.click(screen.getByRole('button', { name: 'evidence' }))
    expect(onOpenTag).toHaveBeenCalledExactlyOnceWith('t-evidence')
    expect(removeFromNote).not.toHaveBeenCalled()
  })

  it('gives no mark to a tag only other members applied, and names who applied it', async () => {
    onNote = [tag('evidence', { own: false, others: [DANA, STRANGER] })]
    renderRow()
    const open = await screen.findByRole('button', { name: 'evidence' })
    expect(removeMarks()).toEqual([])
    expect(open.getAttribute('aria-description')).toBe('Applied by Dana Kerr and another member')
    expect(pills()).toEqual(['evidenceDK?'])
  })
})

describe('removing a tag', () => {
  async function removeEvidence(name = 'Remove tag evidence') {
    fireEvent.click(await screen.findByRole('button', { name }))
    await waitFor(() => expect(removeFromNote).toHaveBeenCalled())
  }

  it.each<[string, Partial<RemoveTagFromNoteResult>, string | null]>([
    ['the Capture keeps it', { captureId: 'cap1' }, 'NK-12 · Schedule change keeps the tag.'],
    [
      'the Capture was deleted',
      { captureDeleted: true },
      'Its Capture was deleted, so nothing else changed.'
    ],
    ['the Capture does not carry it', {}, null]
  ])('takes the pill off and says so when %s', async (_, result, line) => {
    onNote = [tag('evidence'), tag('harbor-ops')]
    removal = result
    renderRow()
    await removeEvidence()
    await waitFor(() => expect(pills()).toEqual(['harbor-ops']))
    expect(removeFromNote).toHaveBeenCalledExactlyOnceWith({ noteId: 'n1', tagId: 't-evidence' })
    const item = await notice('Removed evidence from this Note')
    expect(subtitle(item)).toBe(line)
    // A sentence is shown whole, where the toaster cuts other subtitles to one line.
    if (line) {
      expect(item.querySelector('[data-description]')?.className).toContain('whitespace-normal!')
    }
    expect(onOpenTag).not.toHaveBeenCalled()
  })

  it('puts the tag back with Undo, on the note alone', async () => {
    onNote = [tag('evidence')]
    renderRow()
    await removeEvidence()
    await waitFor(() => expect(pills()).toEqual([]))
    const item = await notice('Removed evidence from this Note')
    fireEvent.click(within(item).getByRole('button', { name: 'Undo' }))
    await waitFor(() => expect(pills()).toEqual(['evidence']))
    expect(restoreToNote).toHaveBeenCalledExactlyOnceWith({ noteId: 'n1', tagId: 't-evidence' })
    expect(applyToNote).not.toHaveBeenCalled()
  })

  it('keeps a notice for each of two notes, and each Undo puts the tag back on its own', async () => {
    const second = { ...NOTE, id: 'n2' }
    const read = { n1: [tag('evidence')], n2: [tag('evidence')] }
    window.birdbrain.tags.noteTagsForCase = vi.fn(async () => read)
    for (const note of [NOTE, second]) {
      const { unmount } = renderRow(note)
      await removeEvidence()
      await waitFor(() =>
        expect(removeFromNote).toHaveBeenLastCalledWith({ noteId: note.id, tagId: 't-evidence' })
      )
      await screen.findAllByText('Removed evidence from this Note')
      unmount()
    }
    // The newest notice is first.
    await waitFor(() =>
      expect(screen.getAllByText('Removed evidence from this Note')).toHaveLength(2)
    )
    const undos = screen.getAllByRole('button', { name: 'Undo', hidden: true })
    expect(undos).toHaveLength(2)
    for (const undo of undos) fireEvent.click(undo)
    await waitFor(() =>
      expect(restoreToNote.mock.calls).toEqual([
        [{ noteId: 'n2', tagId: 't-evidence' }],
        [{ noteId: 'n1', tagId: 't-evidence' }]
      ])
    )
  })

  it.each([
    [refused('NOTE_NOT_FOUND'), 'The Note was deleted.'],
    [refused('TAG_NOT_FOUND'), 'The tag was deleted.'],
    [new Error('disk full'), 'Birdbrain could not save the change. Try again.']
  ])('says when Undo could not put it back (%s), after the row is gone', async (error, why) => {
    onNote = [tag('evidence')]
    restoreToNote.mockRejectedValue(error)
    const { unmount } = renderRow()
    await removeEvidence()
    const item = await notice('Removed evidence from this Note')
    unmount()
    fireEvent.click(within(item).getByRole('button', { name: 'Undo' }))
    const answer = await notice('evidence was not put back on the Note')
    expect(subtitle(answer)).toBe(why)
    // Only a failure is one to report.
    const failed = !('code' in error)
    await waitFor(() =>
      expect(within(answer).queryAllByRole('button', { name: 'Report this' })).toHaveLength(
        failed ? 1 : 0
      )
    )
    expect(window.birdbrain.diagnostics.log).toHaveBeenCalledTimes(failed ? 1 : 0)
  })

  it.each([
    ['one member', [DANA], 'Dana Kerr applied it too. Only Dana Kerr can remove theirs.'],
    [
      'two members',
      [DANA, LIND],
      'Dana Kerr and J. Lind applied it too. Only they can remove theirs.'
    ],
    ['an unknown member', [STRANGER], 'another member applied it too. Only they can remove theirs.']
  ])('keeps the pill without the mark when %s applied it too', async (_, others, why) => {
    onNote = [tag('evidence', { others })]
    removal = { captureId: 'cap1' }
    renderRow()
    await removeEvidence('Remove your application of evidence')
    const item = await notice('Removed your evidence tag from this Note')
    expect(subtitle(item)).toBe(`The tag stays, because ${why}`)
    await waitFor(() => expect(removeMarks()).toEqual([]))
    expect(screen.getByRole('button', { name: 'evidence' })).toBeTruthy()

    fireEvent.click(within(item).getByRole('button', { name: 'Undo' }))
    await waitFor(() => expect(removeMarks()).toHaveLength(1))
  })

  it('offers no Undo when there was nothing of this Operator to remove', async () => {
    onNote = [tag('evidence')]
    removal = { removed: false }
    renderRow()
    await removeEvidence()
    const item = await notice('Your evidence tag was already off this Note')
    expect(within(item).queryByRole('button', { name: 'Undo' })).toBeNull()
  })

  it('keeps the pill and says so when the write fails', async () => {
    onNote = [tag('evidence')]
    removeFromNote.mockRejectedValue(new Error('disk full'))
    renderRow()
    await removeEvidence()
    const item = await notice('evidence was not removed')
    expect(subtitle(item)).toBe('Birdbrain could not save the change. Try again.')
    expect(pills()).toEqual(['evidence'])
    expect(screen.queryByText(/^Removed/)).toBeNull()

    // The mark works again.
    fireEvent.click(screen.getByRole('button', { name: 'Remove tag evidence' }))
    await waitFor(() => expect(removeFromNote).toHaveBeenCalledTimes(2))
  })

  it('removes once on a double press', async () => {
    onNote = [tag('evidence')]
    renderRow()
    const mark = await screen.findByRole('button', { name: 'Remove tag evidence' })
    fireEvent.click(mark)
    fireEvent.click(mark)
    await waitFor(() => expect(pills()).toEqual([]))
    expect(removeFromNote).toHaveBeenCalledOnce()
    await notice('Removed evidence from this Note')
  })

  it('moves the keyboard focus from the mark to the add control', async () => {
    onNote = [tag('evidence')]
    renderRow()
    ;(await screen.findByRole('button', { name: 'Remove tag evidence' })).focus()
    await removeEvidence()
    await waitFor(() => expect(pills()).toEqual([]))
    expect(document.activeElement).toBe(screen.getByTestId('note-tag-add'))
  })
})
