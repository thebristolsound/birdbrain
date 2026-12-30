import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { render, screen, act, cleanup, waitFor, fireEvent, within } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import type { Editor } from '@tiptap/react'
import type { Capture, CaptureDeletion, Note, NotePin, NoteTag } from '@shared/types'
import { useAppStore } from '@renderer/stores/appStore'
const mocks = vi.hoisted(() => ({ navigate: vi.fn(), blocker: vi.fn() }))
vi.mock('@tanstack/react-router', () => ({
  useParams: () => ({ caseId: 'case-1' }),
  useNavigate: () => mocks.navigate,
  useBlocker: mocks.blocker
}))
vi.mock('@renderer/lib/notify', () => ({
  notify: { error: vi.fn(), warn: vi.fn(), success: vi.fn(), info: vi.fn() }
}))
import { NotesOverview } from '@renderer/components/notes/NotesOverview'
import { usePinFocusStore } from '@renderer/components/captures/annotation/pinFocusStore'
import { NOTE_COMPOSER_EVENT, openNoteComposer } from '@renderer/components/onboarding/tourEffects'
import { queryKeys } from '@renderer/lib/api/keys'
import { fakeBridge } from '../renderer/fakeBridge'
import { LEDGER_PDF } from '../renderer/dataFixtures'
import { stubResizeObserver } from './resizeObserverStub'

const makeNote = (id: string, title: string, extra: Partial<Note> = {}): Note => ({
  id,
  caseId: 'case-1',
  title,
  body: `${title} body`,
  createdAt: new Date().toISOString(),
  updatedAt: new Date().toISOString(),
  ...extra
})
let notes: Note[]
let captures: Capture[]
let heldElsewhere: Capture[]
let update: ReturnType<typeof vi.fn>
let create: ReturnType<typeof vi.fn>
let list: ReturnType<typeof vi.fn>
let search: ReturnType<typeof vi.fn>
let deletions: CaptureDeletion[]
let noteTags: Record<string, NoteTag[]>
let noteTagsForCase: ReturnType<typeof vi.fn>
function renderNotes(
  client = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } }
  })
) {
  return render(
    <QueryClientProvider client={client}>
      <NotesOverview />
    </QueryClientProvider>
  )
}
beforeEach(() => {
  vi.clearAllMocks()
  stubResizeObserver()
  localStorage.clear()
  window.matchMedia = vi
    .fn()
    .mockReturnValue({ matches: false, addEventListener: vi.fn(), removeEventListener: vi.fn() })
  notes = []
  captures = []
  heldElsewhere = []
  deletions = []
  noteTags = {}
  noteTagsForCase = vi.fn(async () => ({ ...noteTags }))
  useAppStore.getState().setSelectedNoteId(null)
  list = vi.fn(async () => [...notes])
  search = vi.fn(async (_caseId, query: string) =>
    notes.filter((n) => `${n.title} ${n.body}`.includes(query))
  )
  update = vi.fn(async ({ id, ...draft }) => {
    const note = { ...notes.find((n) => n.id === id)!, ...draft }
    notes = notes.map((n) => (n.id === id ? note : n))
    return note
  })
  create = vi.fn(async (params) => {
    const note = makeNote(`new-${notes.length}`, params.title, params)
    notes = [...notes, note]
    return note
  })
  fakeBridge({
    notes: {
      list,
      search,
      update,
      create,
      delete: vi.fn(async (id) => {
        notes = notes.filter((n) => n.id !== id)
        return true
      }),
      captureDeletions: vi.fn(async () => [...deletions])
    },
    captures: {
      list: vi.fn(async () => [...captures]),
      get: vi.fn(async (id: string) => heldElsewhere.find((c) => c.id === id)),
      getThumbnail: vi.fn(async () => 'thumb')
    },
    exhibits: {
      inventory: vi.fn(async () => ({ caseId: 'case-1', rows: [LEDGER_PDF] }))
    },
    selectors: { list: vi.fn(async () => []), matchCounts: vi.fn(async () => ({})) },
    tags: {
      list: vi.fn(async () => []),
      usageCountsForCase: vi.fn(async () => ({})),
      noteTagsForCase
    }
  })
})
afterEach(cleanup)

async function openMenu(name: string) {
  // jsdom lays everything out at 0x0, so a press at the origin lands on the list's
  // resize handle, and the panel group cancels it before the menu sees it.
  fireEvent.pointerDown(screen.getByRole('button', { name }), {
    button: 0,
    ctrlKey: false,
    pointerType: 'mouse',
    clientX: 500,
    clientY: 500
  })
  await screen.findByRole('menu')
}

describe('Notes workspace', () => {
  it('creates from the compact plus control and keeps one live editor with a saved title', async () => {
    renderNotes()
    expect(await screen.findByText('No notes yet')).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: 'New note' }))
    const title = await screen.findByLabelText('Note title')
    fireEvent.change(title, { target: { value: 'Field observations' } })
    fireEvent.blur(title)
    await waitFor(() =>
      expect(update).toHaveBeenCalledWith(expect.objectContaining({ title: 'Field observations' }))
    )
    expect(screen.getAllByTestId('note-body-input')).toHaveLength(1)
    expect(await screen.findByText('1 note in this case')).toBeTruthy()
    expect(await screen.findByText('Saved just now')).toBeTruthy()
    expect(screen.getByRole('button', { name: 'New note' })).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: 'Toggle note context' }))
    expect(screen.queryByLabelText('Note context')).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: 'Toggle note context' }))
    expect(screen.getByLabelText('Note context')).toBeTruthy()
  })

  it('opens the composer for the tour and unregisters the same listener', async () => {
    const added = vi.spyOn(window, 'addEventListener')
    const removed = vi.spyOn(window, 'removeEventListener')
    const { unmount } = renderNotes()
    await screen.findByTestId('notes-new-button')
    act(() => openNoteComposer())
    await waitFor(() => expect(document.querySelector('[data-tour="noteeditor"]')).toBeTruthy())
    const registration = added.mock.calls.find(([type]) => type === NOTE_COMPOSER_EVENT)!
    unmount()
    expect(
      removed.mock.calls.some(([type, fn]) => type === registration[0] && fn === registration[1])
    ).toBe(true)
  })

  it('sorts, filters actual body tags and dates, switches row layouts, and clears narrowed empty states', async () => {
    const bodyDoc = JSON.stringify({
      type: 'doc',
      content: [
        {
          type: 'paragraph',
          content: [
            { type: 'mention', attrs: { targetType: 'tag', targetId: 'tag-1', label: 'research' } }
          ]
        }
      ]
    })
    notes = [
      makeNote('a', 'Zulu'),
      makeNote('b', 'Alpha', { bodyDoc, createdAt: '2020-01-01T00:00:00Z' })
    ]
    renderNotes()
    await screen.findByTestId('note-row-a')
    expect(screen.getAllByText('No linked capture')).toHaveLength(2)
    await openMenu('Sort notes')
    fireEvent.click(screen.getByRole('menuitemcheckbox', { name: 'Title A–Z' }))
    expect(
      within(screen.getByTestId('notes-list')).getAllByRole('button')[0].getAttribute('data-testid')
    ).toBe('note-row-b')
    await openMenu('Sort notes')
    fireEvent.click(screen.getByRole('menuitemcheckbox', { name: 'Oldest first' }))
    fireEvent.click(screen.getByRole('button', { name: 'List view' }))
    expect(screen.queryByText('No linked capture')).toBeNull()
    expect(screen.getByRole('button', { name: 'List view' }).getAttribute('aria-pressed')).toBe(
      'true'
    )
    fireEvent.click(screen.getByRole('button', { name: 'Detailed view' }))
    await openMenu('Filter notes')
    fireEvent.click(screen.getByRole('menuitemcheckbox', { name: '#research' }))
    expect(screen.getByText('1 of 2 notes shown')).toBeTruthy()
    await openMenu('Filter notes')
    fireEvent.click(screen.getByRole('menuitemcheckbox', { name: 'Last 24 hours' }))
    expect(screen.getByText('No notes match')).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: 'Clear filters' }))
    expect(screen.getByText('2 notes in this case')).toBeTruthy()
    fireEvent.change(screen.getByLabelText('Search notes'), { target: { value: 'absent' } })
    await screen.findByText('No notes match')
    fireEvent.click(screen.getByRole('button', { name: 'Clear filters' }))
    expect(screen.getByText('2 notes in this case')).toBeTruthy()
  })

  it('drops a note from a relative date filter once it ages past the cutoff', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval', 'Date'] })
    try {
      vi.setSystemTime(new Date('2026-01-02T00:00:00Z'))
      notes = [makeNote('a', 'Aging', { createdAt: '2026-01-01T00:01:00Z' })]
      renderNotes()
      await screen.findByTestId('note-row-a')
      await openMenu('Filter notes')
      fireEvent.click(screen.getByRole('menuitemcheckbox', { name: 'Last 24 hours' }))
      expect(screen.getByTestId('note-row-a')).toBeTruthy()
      act(() => {
        vi.advanceTimersByTime(120_000)
      })
      expect(screen.queryByTestId('note-row-a')).toBeNull()
      expect(screen.getByText('No notes match')).toBeTruthy()
    } finally {
      vi.useRealTimers()
    }
  })

  it('flushes before switching and keeps failed drafts visible for retry', async () => {
    notes = [makeNote('a', 'First'), makeNote('b', 'Second')]
    renderNotes()
    const title = await screen.findByLabelText('Note title')
    fireEvent.change(title, { target: { value: 'Unsaved first' } })
    update.mockRejectedValueOnce(new Error('disk full'))
    fireEvent.click(screen.getByTestId('note-row-b'))
    await screen.findByText('Could not save')
    expect((screen.getByLabelText('Note title') as HTMLInputElement).value).toBe('Unsaved first')
    fireEvent.click(screen.getByRole('button', { name: 'Retry save' }))
    await screen.findByText('Saved just now')
    fireEvent.click(screen.getByTestId('note-row-b'))
    await waitFor(() =>
      expect((screen.getByLabelText('Note title') as HTMLInputElement).value).toBe('Second')
    )
    expect(screen.getAllByTestId('note-body-input')).toHaveLength(1)
    act(() => useAppStore.getState().setSelectedNoteId('a'))
    await waitFor(() =>
      expect((screen.getByLabelText('Note title') as HTMLInputElement).value).toBe('Unsaved first')
    )
  })

  it('opens the archived linked capture, then deletes a note only after confirmation', async () => {
    notes = [
      makeNote('a', 'Linked', { captureId: 'capture-1', sourceUrl: 'https://example.com/page' })
    ]
    // The Case lists the Capture the note links to. A link to a Capture the
    // list lacks now reads as a deleted Capture (#1877), and this fixture
    // used to list none.
    captures = [
      {
        id: 'capture-1',
        caseId: 'case-1',
        url: 'https://example.com/page',
        title: 'Page'
      } as Capture
    ]
    renderNotes()
    fireEvent.click(await screen.findByTitle('Open linked capture'))
    await waitFor(() =>
      expect(mocks.navigate).toHaveBeenCalledWith({
        to: '/cases/$caseId/captures',
        params: { caseId: 'case-1' }
      })
    )
    expect(useAppStore.getState().selectedCaptureId).toBe('capture-1')
    fireEvent.click(screen.getByTestId('note-delete'))
    fireEvent.click(screen.getByText('Cancel'))
    expect(screen.queryByTestId('note-confirm-delete')).toBeNull()
    fireEvent.click(screen.getByTestId('note-delete'))
    fireEvent.click(screen.getByTestId('note-confirm-delete'))
    await screen.findByText('No notes yet')
  })

  it('shows a deleted capture instead of the link button when the linked capture is gone', async () => {
    notes = [makeNote('a', 'Kept', { captureId: 'gone', sourceUrl: 'https://example.com/page' })]
    renderNotes()
    const chip = await screen.findByTestId('note-deleted-capture')
    expect(chip.getAttribute('title')).toBe('The linked capture was deleted')
    expect(chip.textContent).toBe('Deleted capture')
    expect(screen.queryByTitle('Open linked capture')).toBeNull()
    expect(useAppStore.getState().selectedCaptureId).not.toBe('gone')
    const row = screen.getByTestId('note-row-a')
    expect(within(row).getByText('Deleted capture')).toBeTruthy()
    expect(within(row).queryByText('example.com')).toBeNull()
  })

  // Settings > Database can leave a note linking a live Capture of another Case.
  // No Case lost that Capture, so the screens do not call it deleted.
  it('keeps the link button for a live capture of another case', async () => {
    notes = [
      makeNote('a', 'Moved', { captureId: 'elsewhere', sourceUrl: 'https://example.com/page' })
    ]
    heldElsewhere = [
      {
        id: 'elsewhere',
        caseId: 'case-2',
        url: 'https://example.com/page',
        title: 'Page'
      } as Capture
    ]
    renderNotes()
    await screen.findByTitle('Open linked capture')
    expect(screen.queryByTestId('note-deleted-capture')).toBeNull()
    const row = screen.getByTestId('note-row-a')
    expect(within(row).getByText('example.com')).toBeTruthy()
    expect(within(row).queryByText('Deleted capture')).toBeNull()
  })

  it('keeps note-row menus, keyboard selection and context links connected to the real targets', async () => {
    const bodyDoc = JSON.stringify({
      type: 'doc',
      content: [
        {
          type: 'paragraph',
          content: [
            { type: 'mention', attrs: { targetType: 'note', targetId: 'b', label: 'Second' } },
            { type: 'mention', attrs: { targetType: 'tag', targetId: 'missing', label: 'Old tag' } }
          ]
        }
      ]
    })
    notes = [
      makeNote('a', 'First', { bodyDoc, sourceUrl: 'https://example.com' }),
      makeNote('b', 'Second')
    ]
    renderNotes()
    await screen.findByTestId('note-row-a')
    const rail = screen.getByLabelText('Note context')
    expect(
      within(rail)
        .getByText(/Old tag/)
        .closest('button')?.disabled
    ).toBe(true)
    fireEvent.click(within(rail).getByRole('button', { name: /Second/ }))
    await waitFor(() =>
      expect((screen.getByLabelText('Note title') as HTMLInputElement).value).toBe('Second')
    )
    fireEvent.click(
      within(screen.getByLabelText('Note context')).getByRole('button', { name: /First/ })
    )
    await waitFor(() =>
      expect((screen.getByLabelText('Note title') as HTMLInputElement).value).toBe('First')
    )
    fireEvent.keyDown(screen.getByTestId('note-row-b'), { key: 'Enter' })
    await waitFor(() =>
      expect((screen.getByLabelText('Note title') as HTMLInputElement).value).toBe('Second')
    )
    fireEvent.contextMenu(screen.getByTestId('note-row-a'))
    fireEvent.click(await screen.findByTestId('context-menu-item-note-edit'))
    await waitFor(() =>
      expect((screen.getByLabelText('Note title') as HTMLInputElement).value).toBe('First')
    )
    fireEvent.contextMenu(screen.getByTestId('note-row-a'))
    fireEvent.click(await screen.findByTestId('context-menu-item-note-delete'))
    await screen.findByTestId('note-confirm-delete')
    fireEvent.click(screen.getByText('Cancel'))
    const blocker = mocks.blocker.mock.calls.at(-1)![0]
    expect(await blocker.shouldBlockFn()).toBe(false)
  })

  it('opens a mentioned file on the Data screen from the context links', async () => {
    const mention = (targetId: string, label: string) => ({
      type: 'mention',
      attrs: { targetType: 'exhibit', targetId, label }
    })
    const bodyDoc = JSON.stringify({
      type: 'doc',
      content: [
        { type: 'paragraph', content: [mention('file-a', 'old.pdf'), mention('gone', 'cut.pdf')] }
      ]
    })
    notes = [makeNote('a', 'First', { bodyDoc })]
    renderNotes()
    const rail = within(await screen.findByLabelText('Note context'))
    const link = await rail.findByRole('button', { name: '3 · ledger.pdf · file' })
    const gone = rail.getByRole('button', { name: 'cut.pdf · Deleted' }) as HTMLButtonElement
    expect(gone.disabled).toBe(true)

    fireEvent.click(link)
    await waitFor(() =>
      expect(mocks.navigate).toHaveBeenCalledWith({
        to: '/cases/$caseId/data',
        params: { caseId: 'case-1' }
      })
    )
    expect(useAppStore.getState().fileRequest).toBe('file-a')
    useAppStore.getState().takeFileRequest()
  })

  it('shows retry controls for list and search failures', async () => {
    list.mockRejectedValueOnce(new Error('Read error'))
    renderNotes()
    await screen.findByText('Failed to load notes: Read error')
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }))
    await screen.findByText('No notes yet')
    search.mockRejectedValueOnce(new Error('Search unavailable'))
    fireEvent.change(screen.getByLabelText('Search notes'), { target: { value: 'x' } })
    await screen.findByText('Failed to search notes.')
    fireEvent.click(screen.getByText('Retry search'))
    await screen.findByText('No notes match')
  })
})

// #683: React Query keeps the rows of an earlier read when a later one fails.
describe('NotesOverview when a later read fails', () => {
  it('keeps the rows and the open editor', async () => {
    notes = [makeNote('a', 'Zulu')]
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    render(
      <QueryClientProvider client={client}>
        <NotesOverview />
      </QueryClientProvider>
    )
    const title = await screen.findByLabelText('Note title')
    fireEvent.change(title, { target: { value: 'Zulu, unsaved' } })

    list.mockRejectedValue(new Error('Read error'))
    await act(() => client.refetchQueries({ queryKey: queryKeys.notes('case-1') }))
    expect(client.getQueryState(queryKeys.notes('case-1'))?.status).toBe('error')
    // Wait for React to draw the error state, not only for the cache to hold it.
    await act(() => new Promise((resolve) => setTimeout(resolve, 20)))

    expect(screen.getByTestId('note-row-a')).toBeTruthy()
    expect((screen.getByLabelText('Note title') as HTMLInputElement).value).toBe('Zulu, unsaved')
    expect(screen.queryByText(/Failed to load notes/)).toBeNull()
  })
})

describe('NotesOverview list column', () => {
  it('collapses to the rail the Captures list uses, and remembers it for both screens', async () => {
    notes = [makeNote('a', 'Zulu'), makeNote('b', 'Alpha')]
    renderNotes()
    await screen.findByTestId('note-row-a')

    fireEvent.click(screen.getByTestId('notes-list-collapse'))

    expect(screen.queryByLabelText('Notes list')).toBeNull()
    expect(screen.getByTestId('notes-list-rail')).toBeTruthy()
    expect(screen.getByTitle('2 notes')).toBeTruthy()
    expect(localStorage.getItem('captureListCollapsed')).toBe('true')

    fireEvent.click(screen.getByTestId('notes-list-rail-expand'))
    expect(await screen.findByLabelText('Notes list')).toBeTruthy()
    expect(localStorage.getItem('captureListCollapsed')).toBe('false')
  })

  it('keeps the open editor and its unsaved draft across collapse and expand', async () => {
    notes = [makeNote('a', 'Zulu')]
    renderNotes()
    const title = (await screen.findByLabelText('Note title')) as HTMLInputElement
    await waitFor(() => expect(title.value).toBe('Zulu'))
    fireEvent.change(title, { target: { value: 'Zulu draft' } })

    fireEvent.click(screen.getByTestId('notes-list-collapse'))
    expect(screen.getByLabelText('Note title')).toBe(title)
    fireEvent.click(screen.getByTestId('notes-list-rail-expand'))
    await screen.findByLabelText('Notes list')
    expect(screen.getByLabelText('Note title')).toBe(title)
    expect(title.value).toBe('Zulu draft')
  })

  it('steps through the notes from the rail', async () => {
    localStorage.setItem('captureListCollapsed', 'true')
    notes = [
      makeNote('a', 'Newest', { createdAt: '2026-08-03T00:00:00Z' }),
      makeNote('b', 'Middle', { createdAt: '2026-08-02T00:00:00Z' })
    ]
    renderNotes()
    const title = () => screen.getByLabelText('Note title') as HTMLInputElement
    await waitFor(() => expect(title().value).toBe('Newest'))
    expect(screen.getByTitle('Previous note')).toHaveProperty('disabled', true)

    fireEvent.click(screen.getByTitle('Next note'))
    await waitFor(() => expect(title().value).toBe('Middle'))
    expect(screen.getByTitle('Next note')).toHaveProperty('disabled', true)

    fireEvent.click(screen.getByTitle('Previous note'))
    await waitFor(() => expect(title().value).toBe('Newest'))
  })

  it('opens collapsed when the Captures list was left collapsed', async () => {
    localStorage.setItem('captureListCollapsed', 'true')
    notes = [makeNote('a', 'Zulu')]
    renderNotes()
    expect(await screen.findByTestId('notes-list-rail')).toBeTruthy()
  })
})

// jsdom has no layout, so these cases show which row is scrolled and when. Where the row lands
// on screen is e2e/dashboard-activity.spec.ts's to check (#688).
describe("scrolls the requested note's row into view", () => {
  // The row scrolls in an effect, which can run after its aria-current has changed.
  const scrolled: Element[] = []
  const scrollIntoView = vi.fn(function (this: Element) {
    scrolled.push(this)
  })

  beforeEach(() => {
    scrolled.length = 0
    // jsdom has no scrollIntoView to spy on.
    Element.prototype.scrollIntoView = scrollIntoView
    notes = [
      makeNote('a', 'Newest', { createdAt: '2026-08-03T00:00:00Z' }),
      makeNote('b', 'Middle', { createdAt: '2026-08-02T00:00:00Z' }),
      makeNote('c', 'Oldest', { createdAt: '2026-08-01T00:00:00Z' })
    ]
  })

  afterEach(() => {
    delete (Element.prototype as Partial<Element>).scrollIntoView
  })

  it('on arrival with the note already requested, once the notes have loaded', async () => {
    useAppStore.getState().setSelectedNoteId('c')
    renderNotes()
    expect(screen.getByText('Loading notes…')).toBeTruthy()
    expect(scrolled).toEqual([])

    const row = await screen.findByTestId('note-row-c')

    expect(row.getAttribute('aria-current')).toBe('true')
    await waitFor(() => expect(scrolled).toEqual([row]))
    expect(scrollIntoView).toHaveBeenCalledWith({ block: 'nearest' })
  })

  it('when another note is requested while Notes is open', async () => {
    useAppStore.getState().setSelectedNoteId('a')
    renderNotes()
    const row = await screen.findByTestId('note-row-c')
    scrolled.length = 0
    scrollIntoView.mockClear()

    act(() => useAppStore.getState().setSelectedNoteId('c'))

    await waitFor(() => expect(row.getAttribute('aria-current')).toBe('true'))
    await waitFor(() => expect(scrolled).toEqual([row]))
    expect(scrollIntoView).toHaveBeenCalledWith({ block: 'nearest' })
  })

  it('but not again when a save refetches the list and the selection stays', async () => {
    useAppStore.getState().setSelectedNoteId('c')
    renderNotes()
    const row = await screen.findByTestId('note-row-c')
    await waitFor(() => expect(scrolled).toEqual([row]))
    scrolled.length = 0
    const reads = list.mock.calls.length

    const title = screen.getByLabelText('Note title')
    fireEvent.change(title, { target: { value: 'Renamed' } })
    fireEvent.blur(title)

    expect(await within(row).findByText('Renamed')).toBeTruthy()
    await waitFor(() => expect(list.mock.calls.length).toBeGreaterThan(reads))
    expect(screen.getByTestId('note-row-c')).toBe(row)
    expect(scrolled).toEqual([])
  })
})

describe('NotesOverview density', () => {
  // The list gap was a literal, so the list measured the same on every step
  // (#1540).
  it('spaces the note list with the density list gap', async () => {
    fakeBridge({
      notes: {
        list: vi.fn(async () => [
          {
            id: 'n1',
            caseId: 'case-1',
            title: 'A note',
            body: 'body text',
            createdAt: '2026-08-01T00:00:00.000Z',
            updatedAt: '2026-08-01T00:00:00.000Z'
          }
        ]),
        search: vi.fn(async () => [])
      },
      captures: { list: vi.fn(async () => []) },
      selectors: { list: vi.fn(async () => []), matchCounts: vi.fn(async () => ({})) },
      tags: {
        list: vi.fn(async () => []),
        usageCountsForCase: vi.fn(async () => ({})),
        noteTagsForCase
      }
    })
    renderNotes()

    const list = await screen.findByTestId('notes-list')
    expect(list.className).toContain('gap-[var(--d-listgap)]')
    expect(list.className).toContain('py-[var(--d-listgap)]')

    const { className } = await screen.findByTestId('note-row-n1')
    expect(className).toContain('px-[var(--d-itemx)]')
  })
})

// #2540: a pin's note is a Note in the Case, listed with the others.
describe('pin notes in Notes', () => {
  const pinOf = (extra: Partial<NotePin> = {}): NotePin => ({
    number: 2,
    captureId: 'cap-1',
    captureTitle: 'Schedule change notice',
    authorName: null,
    authorHue: 'accent',
    captureDeleted: false,
    readOnly: false,
    ...extra
  })
  const pinNote = (id: string, extra: Partial<NotePin> = {}, body = 'Notice dated 12 Dec') =>
    makeNote(id, '', { body, captureId: 'cap-1', pin: pinOf(extra) })

  afterEach(() => {
    usePinFocusStore.setState({ selected: null, request: null })
    useAppStore.getState().setSelectedCaptureId(null)
  })

  it('names a pin note by its pin and Capture', async () => {
    notes = [pinNote('pin-a')]
    renderNotes()
    const row = await screen.findByTestId('note-row-pin-a')
    expect(row.textContent).toContain('Pin 2 · Schedule change notice')
    expect((await screen.findByTestId('note-title')).textContent).toBe(
      'Pin 2 · Schedule change notice'
    )
    expect(screen.queryByLabelText('Note title')).toBeNull()
  })

  it('filters the list to pin notes', async () => {
    notes = [makeNote('n1', 'Timeline draft'), pinNote('pin-a')]
    renderNotes()
    await screen.findByTestId('note-row-n1')
    await openMenu('Filter notes')
    fireEvent.click(screen.getByRole('menuitemcheckbox', { name: 'Pin notes' }))
    await waitFor(() => expect(screen.queryByTestId('note-row-n1')).toBeNull())
    expect(screen.getByTestId('note-row-pin-a')).toBeTruthy()
  })

  it('says how to add one when the Case has no pin notes', async () => {
    notes = [makeNote('n1', 'Timeline draft')]
    renderNotes()
    await screen.findByTestId('note-row-n1')
    await openMenu('Filter notes')
    fireEvent.click(screen.getByRole('menuitemcheckbox', { name: 'Pin notes' }))
    expect(await screen.findByText('No pin notes yet')).toBeTruthy()
    expect(screen.getByText('Drop a pin on a Capture to add one.')).toBeTruthy()
  })

  it('goes to the Capture with the pin selected from Show on screenshot', async () => {
    notes = [pinNote('pin-a')]
    renderNotes()
    fireEvent.click(await screen.findByTestId('note-show-on-screenshot'))
    await waitFor(() =>
      expect(mocks.navigate).toHaveBeenCalledWith({
        to: '/cases/$caseId/captures',
        params: { caseId: 'case-1' }
      })
    )
    expect(usePinFocusStore.getState().request).toMatchObject({
      captureId: 'cap-1',
      pinId: 'pin-a'
    })
    expect(useAppStore.getState().selectedCaptureId).toBe('cap-1')
    expect(useAppStore.getState().activeViewerTab).toBe('screenshot')
  })

  it('goes to the image Exhibit with the pin selected from Show on image', async () => {
    notes = [pinNote('pin-a', { captureId: 'img-1', captureTitle: 'pier.png', onImage: true })]
    renderNotes()
    const show = await screen.findByTestId('note-show-on-screenshot')
    expect(show.textContent).toBe('Show on image')
    expect(screen.getByTestId('note-pin-card').textContent).toContain('on pier.png')
    fireEvent.click(show)
    await waitFor(() =>
      expect(mocks.navigate).toHaveBeenCalledWith({
        to: '/cases/$caseId/data',
        params: { caseId: 'case-1' }
      })
    )
    expect(useAppStore.getState().imageRequest).toBe('img-1')
    expect(usePinFocusStore.getState().request).toMatchObject({
      captureId: 'img-1',
      pinId: 'pin-a'
    })
  })

  it("shows another member's pin note read-only", async () => {
    notes = [pinNote('pin-a', { readOnly: true, authorName: 'J. Lind' })]
    renderNotes()
    expect(await screen.findByTestId('note-read-only')).toBeTruthy()
    expect(screen.queryByTestId('note-delete')).toBeNull()
    await waitFor(() =>
      expect(screen.getByTestId('note-body-input').getAttribute('contenteditable')).toBe('false')
    )
  })

  // A pin whose id a Note of another author holds is listed by its own copy, beside that Note.
  it('opens each of two rows that share an id', async () => {
    const copy = pinNote('same', { readOnly: true, copy: true }, 'The pin’s own text')
    notes = [makeNote('same', 'Their note', { body: 'Another author wrote this' }), copy]
    renderNotes()
    const rows = await screen.findAllByTestId('note-row-same')
    const body = () => screen.getByTestId('note-body-input').textContent
    await waitFor(() => expect(body()).toBe('Another author wrote this'))
    fireEvent.click(rows[1])
    await waitFor(() => expect(body()).toBe('The pin’s own text'))
    fireEvent.click(rows[0])
    await waitFor(() => expect(body()).toBe('Another author wrote this'))
  })

  it("lists a pin's own copy found by the search, and not the Note that shares its id", async () => {
    const copy = pinNote('same', { readOnly: true, copy: true }, 'The sailing was canceled')
    notes = [makeNote('same', 'Their note', { body: 'Another author wrote this' }), copy]
    renderNotes()
    expect(await screen.findAllByTestId('note-row-same')).toHaveLength(2)
    fireEvent.change(screen.getByTestId('notes-search'), { target: { value: 'sailing' } })
    await waitFor(() => expect(screen.getAllByTestId('note-row-same')).toHaveLength(1))
    expect(screen.getByTestId('note-row-same').textContent).toContain('The sailing was canceled')
  })

  it('shows the Note of a pin that arrived after the search found its copy', async () => {
    const copy = pinNote('pin-b', { readOnly: true, copy: true }, 'The old sailing')
    search.mockResolvedValue([copy])
    notes = [pinNote('pin-b', { readOnly: true }, 'The new sailing')]
    renderNotes()
    await screen.findByTestId('note-row-pin-b')
    fireEvent.change(screen.getByTestId('notes-search'), { target: { value: 'sailing' } })
    await waitFor(() => expect(search).toHaveBeenCalled())
    await waitFor(() => expect(screen.getByText('1 of 1 notes shown')).toBeTruthy())
    expect(screen.getByTestId('note-row-pin-b').textContent).toContain('The new sailing')
  })

  it('does not show another note that holds the id of a copy the search found', async () => {
    search.mockResolvedValue([pinNote('same', { readOnly: true, copy: true }, 'The old sailing')])
    notes = [makeNote('same', 'Their note', { body: 'Another author wrote this' })]
    renderNotes()
    await screen.findByTestId('note-row-same')
    fireEvent.change(screen.getByTestId('notes-search'), { target: { value: 'sailing' } })
    await waitFor(() => expect(screen.getByText('1 of 1 notes shown')).toBeTruthy())
    expect(screen.getByTestId('note-row-same').textContent).toContain('The old sailing')
  })

  it('keeps a row open when the Note of a pin arrives in place of its copy', async () => {
    notes = [
      makeNote('first', 'First', { body: 'Another note' }),
      pinNote('pin-b', { readOnly: true }, 'As its author wrote it')
    ]
    useAppStore.getState().setSelectedNoteId('copy:pin-b')
    renderNotes()
    expect((await screen.findByTestId('note-body-input')).textContent).toBe(
      'As its author wrote it'
    )
  })

  it('says who deleted the Capture under a pin note, and keeps the note', async () => {
    deletions = [
      { captureId: 'cap-1', operatorName: 'J. Lind', timestamp: '2026-12-13T09:00:00.000Z' }
    ]
    notes = [pinNote('pin-a', { captureDeleted: true, captureTitle: null })]
    renderNotes()
    const notice = await screen.findByTestId('note-deleted-capture-notice')
    await waitFor(() =>
      expect(notice.textContent).toBe(
        'J. Lind deleted this Capture on Dec 13, 2026. The note is kept.'
      )
    )
    expect(screen.queryByTestId('note-show-on-screenshot')).toBeNull()
  })

  // #683: without who and when, the notice reads as if nobody had recorded them.
  it('says when who deleted the Capture could not be read, and names them after a Retry', async () => {
    deletions = [
      { captureId: 'cap-1', operatorName: 'J. Lind', timestamp: '2026-12-13T09:00:00.000Z' }
    ]
    vi.mocked(window.birdbrain.notes.captureDeletions).mockRejectedValueOnce(
      new Error('database is locked')
    )
    notes = [pinNote('pin-a', { captureDeleted: true, captureTitle: null })]
    renderNotes()
    const failure = await screen.findByTestId('read-failed')
    expect(failure.textContent).toContain(
      'Failed to load who deleted the Capture and when: database is locked'
    )

    fireEvent.click(within(failure).getByRole('button', { name: 'Retry' }))
    await waitFor(() =>
      expect(screen.getByTestId('note-deleted-capture-notice').textContent).toContain('J. Lind')
    )
    expect(screen.queryByTestId('read-failed')).toBeNull()
  })

  it('does not mention an unread deletion list over a note with no deleted Capture', async () => {
    const read = vi.mocked(window.birdbrain.notes.captureDeletions)
    read.mockRejectedValue(new Error('database is locked'))
    notes = [makeNote('n1', 'Crew roster lead')]
    renderNotes()
    await screen.findByLabelText('Note title')
    await waitFor(() => expect(read).toHaveBeenCalled())
    await act(() => new Promise((resolve) => setTimeout(resolve, 20)))
    expect(screen.queryByTestId('read-failed')).toBeNull()
  })

  it('says so over a note that mentions a pin note whose Capture was deleted', async () => {
    deletions = [
      { captureId: 'cap-1', operatorName: 'J. Lind', timestamp: '2026-12-13T09:00:00.000Z' }
    ]
    const mention = {
      type: 'doc',
      content: [
        {
          type: 'paragraph',
          content: [
            { type: 'text', text: 'Context in ' },
            {
              type: 'mention',
              attrs: { targetType: 'note', targetId: 'pin-a', label: 'Pin 2 · Booking page' }
            }
          ]
        }
      ]
    }
    notes = [
      makeNote('n1', 'Crew roster lead', { bodyDoc: JSON.stringify(mention) }),
      pinNote('pin-a', { captureDeleted: true, captureTitle: 'Gull Ferry booking page' })
    ]
    useAppStore.getState().setSelectedNoteId('n1')
    renderNotes()
    const notice = await screen.findByTestId('note-deleted-capture-notice')
    await waitFor(() =>
      expect(notice.textContent).toBe(
        '@Pin 2 · Gull Ferry booking page J. Lind deleted this Capture on Dec 13, 2026. The note is kept.'
      )
    )
  })
})

// #859: a tag on a note that has no Capture shows nowhere else in the app.
describe('the tags of the open note', () => {
  const mine = { own: true, others: [] }
  const EVIDENCE: NoteTag = { id: 't1', name: 'evidence', color: '#336699', ...mine }
  const WIRE: NoteTag = { id: 't2', name: 'wire-transfer', color: '#996633', ...mine }
  const shownTags = () =>
    within(screen.getByTestId('note-tags'))
      .getAllByRole('listitem')
      .map((item) => item.textContent)

  it('shows them in its header, and not in the list rows', async () => {
    notes = [makeNote('a', 'First'), makeNote('b', 'Second')]
    noteTags = { a: [EVIDENCE, WIRE], b: [WIRE] }
    useAppStore.getState().setSelectedNoteId('a')
    renderNotes()
    await screen.findByTestId('note-tags')
    expect(shownTags()).toEqual(['evidence', 'wire-transfer'])
    expect(screen.getByTestId('note-tags').closest('header')).toBeTruthy()
    expect(screen.getByTestId('notes-list').textContent).not.toContain('evidence')

    fireEvent.click(screen.getByTestId('note-row-b'))
    await waitFor(() => expect(shownTags()).toEqual(['wire-transfer']))
  })

  it('opens a tag from its pill, on the Signals screen (#2284)', async () => {
    notes = [makeNote('a', 'First')]
    noteTags = { a: [WIRE] }
    renderNotes()
    fireEvent.click(await screen.findByRole('button', { name: 'wire-transfer' }))
    await waitFor(() =>
      expect(mocks.navigate).toHaveBeenCalledExactlyOnceWith({
        to: '/cases/$caseId/signals',
        params: { caseId: 'case-1' }
      })
    )
    expect(useAppStore.getState().selectedSignalId).toBe('t2')
  })

  it('shows only the add control over a note that carries no tag', async () => {
    notes = [makeNote('a', 'First'), makeNote('b', 'Second')]
    noteTags = { b: [WIRE] }
    useAppStore.getState().setSelectedNoteId('a')
    renderNotes()
    await screen.findByLabelText('Note title')
    await waitFor(() => expect(noteTagsForCase).toHaveBeenCalled())
    await act(() => new Promise((resolve) => setTimeout(resolve, 20)))
    expect(screen.queryByTestId('note-tags')).toBeNull()
    expect(screen.getByTestId('note-tag-add').closest('header')).toBeTruthy()
    expect(screen.queryByTestId('read-failed')).toBeNull()
  })

  it('reads them once for the case, however many notes it holds and are opened', async () => {
    notes = Array.from({ length: 25 }, (_, i) => makeNote(`n${i}`, `Note ${i}`))
    noteTags = Object.fromEntries(notes.map((n) => [n.id, [{ ...EVIDENCE, name: `tag-${n.id}` }]]))
    const getForNote = vi.fn(async () => [])
    window.birdbrain.tags.getForNote = getForNote
    useAppStore.getState().setSelectedNoteId('n0')
    renderNotes()
    await waitFor(() => expect(shownTags()).toEqual(['tag-n0']))
    for (const id of ['n7', 'n24']) {
      fireEvent.click(screen.getByTestId(`note-row-${id}`))
      await waitFor(() => expect(shownTags()).toEqual([`tag-${id}`]))
    }
    expect(noteTagsForCase).toHaveBeenCalledExactlyOnceWith('case-1')
    expect(getForNote).not.toHaveBeenCalled()
  })

  it('shows a tag applied from the selection bar while the same editor stays open', async () => {
    notes = [makeNote('a', 'First', { body: 'wire transfer' })]
    window.birdbrain.tags.applyToNote = vi.fn(async ({ noteId }) => {
      noteTags = { [noteId]: [WIRE] }
      return { tag: WIRE }
    })
    // The cached list holds the tag, so the apply stales the note tags and not every tag read.
    window.birdbrain.tags.list = vi.fn(async () => [WIRE])
    renderNotes()
    const body = (await screen.findByTestId('note-body-input')) as HTMLElement & { editor?: Editor }
    await waitFor(() => expect(body.editor).toBeTruthy())
    await waitFor(() => expect(noteTagsForCase).toHaveBeenCalledTimes(1))
    expect(screen.queryByTestId('note-tags')).toBeNull()
    const { editor } = body

    const range = document.createRange()
    range.selectNodeContents(editor!.view.dom.querySelector('p')!)
    window.getSelection()!.removeAllRanges()
    window.getSelection()!.addRange(range)
    fireEvent.mouseUp(editor!.view.dom)
    fireEvent.click(await screen.findByTestId('note-selection-tag'))
    fireEvent.click(await screen.findByTestId('note-selection-confirm-submit'))

    await screen.findByTestId('note-tags')
    expect(shownTags()).toEqual(['wire-transfer'])
    expect(window.birdbrain.tags.applyToNote).toHaveBeenCalledWith({
      noteId: 'a',
      name: 'wire-transfer'
    })
    expect((screen.getByTestId('note-body-input') as typeof body).editor).toBe(editor)
  })

  it('says when they could not be read, and shows them after a Retry', async () => {
    notes = [makeNote('a', 'First')]
    noteTags = { a: [EVIDENCE] }
    noteTagsForCase.mockRejectedValueOnce(new Error('database is locked'))
    renderNotes()
    const failure = await screen.findByTestId('read-failed')
    expect(failure.textContent).toContain("Failed to load the note's tags: database is locked")

    fireEvent.click(within(failure).getByRole('button', { name: 'Retry' }))
    await waitFor(() => expect(shownTags()).toEqual(['evidence']))
    expect(screen.queryByTestId('read-failed')).toBeNull()
  })

  // The copy is listed under the pin's id, which a Note of another author can hold.
  it("does not show another author's note tags over a pin's own copy", async () => {
    const pin: NotePin = {
      number: 2,
      captureId: 'cap-1',
      captureTitle: 'Schedule change notice',
      authorName: null,
      authorHue: 'accent',
      captureDeleted: false,
      readOnly: true,
      copy: true
    }
    // The list shows the newest first, so the Note opens and the copy is the second row.
    notes = [
      makeNote('same', 'Their note', { createdAt: '2026-12-18T10:00:00.000Z' }),
      makeNote('same', '', { body: 'Pin text', pin, createdAt: '2026-12-18T09:00:00.000Z' })
    ]
    noteTags = { same: [EVIDENCE] }
    renderNotes()
    const rows = await screen.findAllByTestId('note-row-same')
    await waitFor(() => expect(shownTags()).toEqual(['evidence']))
    fireEvent.click(rows[1])
    await waitFor(() => expect(screen.getByTestId('note-body-input').textContent).toBe('Pin text'))
    expect(screen.queryByTestId('note-tags')).toBeNull()
    expect(screen.queryByTestId('note-tag-add')).toBeNull()
  })
})
