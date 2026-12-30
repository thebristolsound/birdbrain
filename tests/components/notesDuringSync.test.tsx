// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { QueryClientProvider } from '@tanstack/react-query'
import type { ReactNode } from 'react'
import type { Editor } from '@tiptap/react'
import type { Capture, CaptureDeletion, Note } from '@shared/types'

vi.mock('@tanstack/react-router', () => ({
  useParams: () => ({ caseId: 'case1' }),
  useNavigate: () => vi.fn(),
  useBlocker: vi.fn()
}))
vi.mock('@renderer/router', () => ({
  router: { navigate: vi.fn(), state: { location: { pathname: '/' } } }
}))
vi.mock('@renderer/components/captures/ForensicsTab', () => ({ ForensicsTab: () => null }))
vi.mock('@renderer/components/captures/CaptureMethodSection', () => ({
  CaptureMethodSection: () => null
}))
vi.mock('@renderer/components/captures/TagEditorPopover', () => ({
  TagEditorPopover: () => null
}))

import { CaptureDetailsPanel } from '@renderer/components/captures/CaptureDetailsPanel'
import { NotesOverview } from '@renderer/components/notes/NotesOverview'
import { useServerStatus } from '@renderer/hooks/useServerStatus'
import { queryKeys } from '@renderer/lib/api/keys'
import { queryClient } from '@renderer/lib/queryClient'
import { useAppStore } from '@renderer/stores/appStore'
import { noteDocToText, parseNoteDoc } from '@shared/noteDoc'
import { fakeBridge } from '../renderer/fakeBridge'
import { stubMatchMedia } from './matchMediaStub'
import { stubResizeObserver } from './resizeObserverStub'

// The open quick note, and the open note in Notes until a row is chosen, are the newest one. A
// member's newer note that a sync round brought used to take the place of the note being typed, and
// what was typed in it was never stored (review of #2540). Each test uses the app's own listener,
// query client and editors.

const capture: Capture = {
  id: 'cap1',
  caseId: 'case1',
  url: 'https://example.com',
  title: 'Example',
  hash: 'h',
  timestamp: '2026-08-01T12:00:00.000Z',
  createdAt: '2026-08-01T12:00:01.000Z',
  format: 'mhtml',
  method: 'extension'
}

const note = (id: string, body: string, at: string): Note => ({
  id,
  caseId: 'case1',
  captureId: 'cap1',
  title: id,
  body,
  createdAt: at,
  updatedAt: at
})
const MINE = note('mine', 'Mine', '2026-12-18T09:00:00.000Z')
const THEIRS: Note = {
  ...note('theirs', 'Colleague text', '2026-12-18T10:00:00.000Z'),
  author: { name: 'M. Ashby', hue: 2 }
}

let stored: Note[]
let deletions: CaptureDeletion[]
let finishRound: (payload: { caseId: string }) => void
const update = vi.fn()
const create = vi.fn()
const listNotes = vi.fn()
const noteTagsForCase = vi.fn()

beforeEach(() => {
  stubMatchMedia(true)
  stubResizeObserver()
  queryClient.clear()
  useAppStore.getState().setSelectedNoteId(null)
  stored = []
  deletions = []
  listNotes.mockReset()
  listNotes.mockImplementation(async () => [...stored])
  noteTagsForCase.mockReset()
  noteTagsForCase.mockResolvedValue({})
  update.mockReset()
  update.mockImplementation(async ({ id, ...change }: { id: string }) => ({
    ...stored.find((n) => n.id === id),
    ...change
  }))
  create.mockReset()
  create.mockImplementation(async (made: Partial<Note>) => ({ ...MINE, ...made }))
  const on = () => () => {}
  fakeBridge({
    session: {
      snapshot: vi.fn(async () => ({ sessionActive: false, activeCaseId: null, captureCount: 0 }))
    },
    diagnostics: { log: vi.fn(async () => {}) },
    onExtensionConnection: on,
    onSessionStateChanged: on,
    onCaptureActivity: on,
    onNewCapture: on,
    onExtensionAttach: on,
    onSelectorRematched: on,
    onDeepLinkNavigate: on,
    onLaunchedBrowserStatus: on,
    onLaunchedBrowserPopOut: on,
    onSharingChanged: (listener: typeof finishRound) => {
      finishRound = listener
      return () => {}
    },
    notes: {
      list: listNotes,
      update,
      create,
      search: vi.fn(async () => [...stored]),
      captureDeletions: vi.fn(async () => [...deletions])
    },
    tags: {
      list: vi.fn(async () => []),
      getForCapture: vi.fn(async () => []),
      usageCountsForCase: vi.fn(async () => ({})),
      noteTagsForCase
    },
    selectors: { list: vi.fn(async () => []), matchCounts: vi.fn(async () => ({})) },
    captures: { listFavorites: vi.fn(async () => []), list: vi.fn(async () => []) },
    settings: { get: vi.fn(async () => ({})), update: vi.fn() }
  } as never)
})
afterEach(cleanup)

function Listening({ children }: { children: ReactNode }) {
  useServerStatus()
  return <>{children}</>
}

const settle = () => act(async () => void (await new Promise((done) => setTimeout(done, 200))))

const listening = (screenUnderTest: ReactNode) => (
  <QueryClientProvider client={queryClient}>
    <Listening>{screenUnderTest}</Listening>
  </QueryClientProvider>
)

async function show(screenUnderTest: ReactNode) {
  const { rerender } = render(listening(screenUnderTest))
  await settle()
  return async (next: ReactNode) => {
    rerender(listening(next))
    await settle()
  }
}

type EditorField = HTMLElement & { editor?: Editor }
const quickField = () => screen.getByTestId('inline-note-editor') as EditorField

const quickNoteOn = (shown: Capture, onOpenAddNote: () => void = vi.fn()) => (
  <CaptureDetailsPanel
    capture={shown}
    caseId="case1"
    onCollapse={vi.fn()}
    onOpenExternal={vi.fn()}
    onCopyUrl={vi.fn()}
    onCopyHash={vi.fn()}
    onDuplicate={vi.fn()}
    isDuplicating={false}
    onDelete={vi.fn()}
    onOpenAddNote={onOpenAddNote}
  />
)
const quickNote = quickNoteOn(capture)

// Types in the open note, and lets a round bring the member's newer note before it is stored.
async function typeThenSync(testId: string, text: string) {
  const field = (await screen.findByTestId(testId)) as HTMLElement & { editor?: Editor }
  await waitFor(() => expect(field.editor).toBeTruthy())
  act(() => {
    field.editor!.commands.focus('end')
    field.editor!.commands.insertContent(text)
  })
  stored = [THEIRS, ...stored]
  act(() => finishRound({ caseId: 'case1' }))
  await settle()
  expect(update).not.toHaveBeenCalled()
  expect(create).not.toHaveBeenCalled()
}

const textOf = (bodyDoc: string) => noteDocToText(parseNoteDoc(bodyDoc))
const AUTOSAVE = { timeout: 4000 }

describe('a sync round that brings a newer note while the Operator types', () => {
  it('stores what was typed in the first quick note on a Capture', async () => {
    await show(quickNote)
    await typeThenSync('inline-note-editor', 'Half typed finding')
    expect(screen.getByTestId('inline-note-editor').textContent).toBe('Half typed finding')
    await waitFor(() => expect(create).toHaveBeenCalledTimes(1), AUTOSAVE)
    expect(textOf(create.mock.calls[0][0].bodyDoc)).toBe('Half typed finding')
  })

  it('stores what was typed in a quick note stored before', async () => {
    stored = [MINE]
    await show(quickNote)
    await typeThenSync('inline-note-editor', ' and more')
    expect(screen.getByTestId('inline-note-editor').textContent).toBe('Mine and more')
    await waitFor(() => expect(update).toHaveBeenCalled(), AUTOSAVE)
    expect(update.mock.calls[0][0].id).toBe('mine')
    expect(textOf(update.mock.calls[0][0].bodyDoc)).toBe('Mine and more')
  })

  it('stores what was typed in Notes before a row is chosen', async () => {
    stored = [MINE]
    await show(<NotesOverview />)
    await typeThenSync('note-body-input', ' and more')
    expect(screen.getByTestId('note-body-input').textContent).toBe('Mine and more')
    await waitFor(() => expect(update).toHaveBeenCalled(), AUTOSAVE)
    expect(update.mock.calls[0][0].id).toBe('mine')
    expect(textOf(update.mock.calls[0][0].bodyDoc)).toBe('Mine and more')
  })

  it('keeps a note chosen in Notes open, and stores what was typed in it', async () => {
    stored = [MINE]
    useAppStore.getState().setSelectedNoteId('mine')
    await show(<NotesOverview />)
    await typeThenSync('note-body-input', ' and more')
    await waitFor(() => expect(update).toHaveBeenCalled(), AUTOSAVE)
    expect(textOf(update.mock.calls[0][0].bodyDoc)).toBe('Mine and more')
    await settle()
    expect(screen.getByTestId('note-body-input').textContent).toBe('Mine and more')
  })
})

// Other things than a round read the list again while the Operator types: a Mention once the list is
// 30 seconds old, and the note's own autosave.
describe("a member's pin note that arrived while the Operator types in Notes", () => {
  const PIN_NOTE: Note = {
    ...THEIRS,
    pin: {
      number: 1,
      captureId: 'cap1',
      captureTitle: 'Example',
      captureDeleted: false,
      authorName: 'M. Ashby',
      authorHue: 2,
      readOnly: true
    }
  }
  const field = () => screen.getByTestId('note-body-input') as HTMLElement & { editor?: Editor }

  it('leaves the note open and stores it when a Mention reads the list again', async () => {
    stored = [MINE]
    await show(<NotesOverview />)
    queryClient.setQueryData(queryKeys.notes('case1'), [MINE], {
      updatedAt: Date.now() - 31_000
    })
    stored = [PIN_NOTE, MINE]
    act(() => {
      field().editor!.commands.focus('end')
      field().editor!.commands.insertContent([
        { type: 'text', text: ' and more, see ' },
        { type: 'mention', attrs: { targetType: 'capture', targetId: 'cap1', label: 'Example' } }
      ])
    })
    await waitFor(() => expect(update).toHaveBeenCalled(), AUTOSAVE)
    expect(update.mock.calls[0][0].id).toBe('mine')
    expect(textOf(update.mock.calls[0][0].bodyDoc)).toContain('Mine and more, see ')
    await waitFor(() => expect(screen.getByTestId('note-row-theirs')).toBeDefined())
    expect(field().textContent).toContain('Mine and more')
  })

  it('leaves the note open when its own autosave reads the list again', async () => {
    stored = [MINE]
    await show(<NotesOverview />)
    stored = [PIN_NOTE, MINE]
    const typedIn = field().editor
    act(() => {
      typedIn!.commands.focus('end')
      typedIn!.commands.insertContent(' and more')
    })
    await waitFor(() => expect(update).toHaveBeenCalled(), AUTOSAVE)
    await waitFor(() => expect(screen.getByTestId('note-row-theirs')).toBeDefined())
    expect(field().editor).toBe(typedIn)
    expect(field().textContent).toBe('Mine and more')
  })
})

// With no refresh during a round, opening Notes is what shows the notes a round brought.
describe('Notes opened after a sync round', () => {
  it("reads its list again, so a member's note just asked for is the one that opens", async () => {
    queryClient.setQueryData(queryKeys.notes('case1'), [MINE])
    stored = [MINE, THEIRS]
    useAppStore.getState().setSelectedNoteId('theirs')
    await show(<NotesOverview />)
    await waitFor(() =>
      expect(screen.getByTestId('note-body-input').textContent).toBe('Colleague text')
    )
  })

  it('reads the note tags again, so a tag a member applied shows', async () => {
    stored = [MINE]
    queryClient.setQueryData(queryKeys.noteTagsForCase('case1'), {})
    noteTagsForCase.mockResolvedValue({
      mine: [{ id: 't1', name: 'evidence', own: true, others: [] }]
    })
    await show(<NotesOverview />)
    await waitFor(() => expect(screen.getByTestId('note-tags').textContent).toBe('evidence'))
    expect(noteTagsForCase).toHaveBeenCalledExactlyOnceWith('case1')
  })

  it('opens a note asked for while Notes is open, when a round brought it since', async () => {
    stored = [MINE]
    await show(<NotesOverview />)
    stored = [THEIRS, MINE]
    act(() => useAppStore.getState().setSelectedNoteId('theirs'))
    await settle()
    expect(screen.getByTestId('note-body-input').textContent).toBe('Colleague text')
  })

  it('stores what is typed before the list read on opening brings a newer note', async () => {
    queryClient.setQueryData(queryKeys.notes('case1'), [MINE])
    let answer = () => {}
    listNotes.mockImplementationOnce(
      () => new Promise((resolve) => (answer = () => resolve([THEIRS, MINE])))
    )
    await show(<NotesOverview />)
    const field = screen.getByTestId('note-body-input') as HTMLElement & { editor?: Editor }
    act(() => void field.editor!.commands.insertContentAt(5, ' and more'))
    await act(async () => answer())
    await waitFor(() => expect(update).toHaveBeenCalled(), AUTOSAVE)
    expect(textOf(update.mock.calls[0][0].bodyDoc)).toBe('Mine and more')
  })
})

// #2771: only its author can change a note, so another member's is shown and never offered for typing.
describe("another member's note", () => {
  it('is read under its author in the details panel, beside a field for a note of your own', async () => {
    stored = [THEIRS]
    await show(quickNote)
    const theirs = screen.getByTestId('member-note-theirs')
    expect(theirs.textContent).toContain('M. Ashby')
    expect(theirs.textContent).toContain('Read-only')
    expect(theirs.querySelector('.tiptap')!.textContent).toBe('Colleague text')
    expect(theirs.querySelector('.tiptap')!.getAttribute('contenteditable')).toBe('false')
    expect(quickField().textContent).toBe('')

    act(() => void quickField().editor!.commands.insertContent('My own finding'))
    await waitFor(() => expect(create).toHaveBeenCalledTimes(1), AUTOSAVE)
    expect(textOf(create.mock.calls[0][0].bodyDoc)).toBe('My own finding')
    expect(update).not.toHaveBeenCalled()
  })

  it.each([
    ['the details panel', quickNote, () => screen.getByTestId('member-note-theirs')],
    ['Notes', <NotesOverview key="notes" />, () => screen.getByTestId('note-body-input')]
  ])("follows its author's edits while it is open in %s", async (_where, shown, field) => {
    stored = [THEIRS]
    await show(shown)
    expect(field().textContent).toContain('Colleague text')

    stored = [{ ...THEIRS, body: 'Corrected text', updatedAt: '2026-12-18T11:00:00.000Z' }]
    act(() => finishRound({ caseId: 'case1' }))
    await waitFor(() => expect(field().textContent).toContain('Corrected text'))
    expect(field().textContent).not.toContain('Colleague text')
    expect(update).not.toHaveBeenCalled()
  })

  it('has no title field, names its author, and lets you leave it', async () => {
    stored = [THEIRS, MINE]
    useAppStore.getState().setSelectedNoteId('theirs')
    await show(<NotesOverview />)
    expect(screen.queryByTestId('note-title-input')).toBeNull()
    expect(screen.getByTestId('note-title').textContent).toBe('theirs')
    expect(screen.getByRole('main').textContent).toContain('M. Ashby')
    expect(screen.queryByTestId('note-delete')).toBeNull()

    act(() => screen.getByTestId('note-row-mine').click())
    await waitFor(() => expect(screen.getByTestId('note-body-input').textContent).toBe('Mine'))
    expect(screen.getByTestId('note-title-input')).toBeTruthy()
  })
})

describe('a sync round while Notes is open', () => {
  // Rounds end every minute, so a list that emptied at each one would drop the Operator's place.
  it('keeps the rows of a search up while it searches again', async () => {
    stored = [THEIRS, MINE]
    await show(<NotesOverview />)
    fireEvent.change(screen.getByPlaceholderText('Search notes…'), { target: { value: 'text' } })
    const search = vi.mocked(window.birdbrain.notes.search)
    await waitFor(() => expect(search).toHaveBeenCalledTimes(1))
    await settle()
    const row = screen.getByTestId('note-row-theirs')

    let answer: (hits: Note[]) => void = () => {}
    search.mockImplementationOnce(() => new Promise((done) => (answer = done)))
    act(() => finishRound({ caseId: 'case1' }))
    await waitFor(() => expect(search).toHaveBeenCalledTimes(2))
    await settle()
    expect(screen.getByTestId('note-row-theirs')).toBe(row)
    expect(screen.queryByText('Searching notes…')).toBeNull()
    await act(async () => answer([MINE]))
    await waitFor(() => expect(screen.queryByTestId('note-row-theirs')).toBeNull())
  })

  it('says who deleted the Capture of the open pin note that the round deleted', async () => {
    const pinNote = (captureDeleted: boolean): Note => ({
      ...note('pin1', 'On the pin', '2026-12-18T10:00:00.000Z'),
      pin: {
        number: 1,
        captureId: 'cap1',
        captureTitle: captureDeleted ? null : 'Example',
        authorName: null,
        authorHue: 'accent',
        captureDeleted,
        readOnly: false
      }
    })
    stored = [pinNote(false)]
    await show(<NotesOverview />)
    expect(screen.queryByText(/deleted this Capture/)).toBeNull()

    stored = [pinNote(true)]
    deletions = [
      { captureId: 'cap1', operatorName: 'M. Ashby', timestamp: '2026-12-18T11:00:00.000Z' }
    ]
    act(() => finishRound({ caseId: 'case1' }))
    expect(await screen.findByText(/M\. Ashby deleted this Capture/)).toBeTruthy()
  })
})

describe('moving to another Capture from its quick note', () => {
  const next: Capture = { ...capture, id: 'cap2', title: 'Another' }
  const type = (text: string) =>
    act(() => {
      quickField().editor!.commands.focus('end')
      quickField().editor!.commands.insertContent(text)
    })

  // #2772: one editor for every Capture kept one undo history for them all.
  it("leaves nothing of the first Capture's note for Undo to bring back", async () => {
    const moveTo = await show(quickNote)
    type('Text of the first')
    await waitFor(() => expect(create).toHaveBeenCalledTimes(1), AUTOSAVE)

    await moveTo(quickNoteOn(next))
    expect(quickField().textContent).toBe('')
    act(() => void quickField().editor!.commands.undo())
    expect(quickField().textContent).toBe('')
  })

  it('still undoes an edit of the note that is open', async () => {
    await show(quickNote)
    type('Typed here')
    act(() => void quickField().editor!.commands.undo())
    expect(quickField().textContent).toBe('')
  })

  it('stores text typed just before the move on the Capture it was typed on', async () => {
    const moveTo = await show(quickNote)
    type('Typed in haste')
    expect(create).not.toHaveBeenCalled()
    await moveTo(quickNoteOn(next))
    expect(create).toHaveBeenCalledTimes(1)
    expect(create.mock.calls[0][0].captureId).toBe('cap1')
    expect(textOf(create.mock.calls[0][0].bodyDoc)).toBe('Typed in haste')
    expect(quickField().textContent).toBe('')
  })
})

// The section moved out of the panel with the Escape key, the blur and the button of its field (#2772).
describe('the quick note field', () => {
  const typed = async (text: string) => {
    stored = [MINE]
    await show(quickNote)
    act(() => {
      quickField().editor!.commands.focus('end')
      quickField().editor!.commands.insertContent(text)
    })
    expect(update).not.toHaveBeenCalled()
  }

  it('goes back to the stored text on Escape, and stores nothing', async () => {
    await typed(' and more')
    fireEvent.keyDown(quickField(), { key: 'Escape' })
    await settle()
    expect(quickField().textContent).toBe('Mine')
    fireEvent.blur(quickField())
    await settle()
    expect(update).not.toHaveBeenCalled()
  })

  it('stores what was typed when the field loses focus', async () => {
    await typed(' and more')
    fireEvent.blur(quickField())
    await settle()
    expect(update).toHaveBeenCalledTimes(1)
    expect(update.mock.calls[0][0].id).toBe('mine')
    expect(textOf(update.mock.calls[0][0].bodyDoc)).toBe('Mine and more')
  })

  it('stores what was typed before it opens the form for another note', async () => {
    stored = [MINE]
    const order: string[] = []
    update.mockImplementation(async (change: { id: string }) => {
      order.push('stored')
      return { ...MINE, ...change }
    })
    await show(quickNoteOn(capture, () => order.push('opened')))
    act(() => void quickField().editor!.commands.insertContent('First, '))
    await act(async () => screen.getByTitle('New note').click())
    await waitFor(() => expect(order).toEqual(['stored', 'opened']))
  })
})
