// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { act, render, screen, cleanup, fireEvent, waitFor, within } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import type { Note, NotePin } from '@shared/types'
import { HUE_ON_IMAGE } from '@shared/memberHues'
import { useAppStore } from '@renderer/stores/appStore'
import { usePinFocusStore } from '@renderer/components/captures/annotation/pinFocusStore'
import { fakeBridge } from '../renderer/fakeBridge'

const navigate = vi.hoisted(() => vi.fn())

vi.mock('@tanstack/react-router', () => ({
  useNavigate: () => navigate,
  useRouterState: () => '/cases/case1/overview'
}))

import { PinNoteSearch } from '@renderer/components/notes/PinNoteSearch'
import { SearchBar } from '@renderer/components/search/SearchBar'

const pinNote = (
  id: string,
  body: string,
  pin: Partial<NotePin> = {},
  sourceUrl?: string
): Note => ({
  id,
  caseId: 'case1',
  captureId: pin.captureId ?? 'cap1',
  title: '',
  body,
  sourceUrl: sourceUrl ?? 'https://ferrylog.example/notices/442',
  createdAt: '2026-12-01T00:00:00.000Z',
  updatedAt: '2026-12-01T00:00:00.000Z',
  pin: {
    number: 1,
    captureId: 'cap1',
    captureTitle: 'Schedule change notice',
    authorName: null,
    authorHue: 'accent',
    captureDeleted: false,
    readOnly: false,
    ...pin
  }
})

const HITS = [
  pinNote('p1', 'Canceled after the Inspection'),
  pinNote('p2', 'inspection notice removed', {
    authorName: 'J. Lind',
    authorHue: 2,
    readOnly: true
  }),
  pinNote(
    'p3',
    'failed inspection',
    { number: 3, captureId: 'cap2', captureTitle: 'Crew roster thread' },
    'https://ferrylog.example/forum/t/881'
  )
]

let client: QueryClient
let searchPins: ReturnType<typeof vi.fn>
let searchCase: ReturnType<typeof vi.fn>
// The keys pressed inside a stored page or a Wayback page, which the main process reports.
let guestFindPins: (() => void) | null

// The Case's own search is mounted beside it, as in the top bar, since both listen for the keys.
function renderSearch() {
  client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  return render(
    <QueryClientProvider client={client}>
      <button>Behind</button>
      <SearchBar caseId="case1" />
      <PinNoteSearch caseId="case1" />
    </QueryClientProvider>
  )
}

const press = (key: string, init: KeyboardEventInit = {}) =>
  fireEvent.keyDown(document.activeElement ?? window, { key, ...init })
const openSearch = () => press('F', { ctrlKey: true, shiftKey: true })
const field = () => screen.getByTestId('pin-note-search-input') as HTMLInputElement
const caseField = () => screen.getByTestId('global-search-input') as HTMLInputElement
const type = (value: string) => fireEvent.change(field(), { target: { value } })
const rows = () => screen.getAllByTestId('pin-note-search-row')
const selected = () =>
  rows()
    .filter((r) => r.getAttribute('aria-selected') === 'true')
    .map((r) => r.getAttribute('data-pin-id'))

beforeEach(() => {
  navigate.mockClear()
  useAppStore.setState({
    pinSearch: null,
    caseSearchRequest: null,
    imageRequest: null,
    openDialogCount: 0,
    commandPaletteOpen: false,
    selectedCaptureId: null,
    selectedNoteId: null,
    activeViewerTab: 'text'
  })
  usePinFocusStore.setState({ request: null })
  searchPins = vi.fn(async (_caseId: string, query: string) =>
    HITS.filter((n) => n.body.toLowerCase().includes(query.toLowerCase()))
  )
  searchCase = vi.fn(async () => [])
  guestFindPins = null
  fakeBridge({
    onGuestFindPins: (callback: () => void) => {
      guestFindPins = callback
      return () => {
        guestFindPins = null
      }
    },
    search: searchCase,
    notes: { search: vi.fn(async () => []), searchPins },
    cases: { searchFields: vi.fn(async () => ({ hits: [], unavailable: [], truncated: false })) },
    settings: { get: vi.fn(async () => ({ operatorName: 'R. Vance' })) }
  })
})

afterEach(() => cleanup())

describe('opening the pin note search', () => {
  it('opens on Ctrl+Shift+F with the caret in the field, and not the Case search', () => {
    renderSearch()
    expect(screen.queryByTestId('pin-note-search')).toBeNull()
    openSearch()
    expect(screen.getByRole('dialog', { name: 'Search pin notes' })).toBeTruthy()
    expect(document.activeElement).toBe(field())
  })

  it('opens it alone with Caps Lock on, when the keys send a lowercase f', () => {
    renderSearch()
    press('f', { ctrlKey: true, shiftKey: true })
    expect(document.activeElement).toBe(field())
  })

  it('opens while a note or label is being typed, whatever that field does with its keys', () => {
    renderSearch()
    const typing = document.createElement('textarea')
    typing.addEventListener('keydown', (e) => e.stopPropagation())
    document.body.append(typing)
    typing.focus()
    openSearch()
    expect(screen.getByTestId('pin-note-search')).toBeTruthy()
    typing.remove()
  })

  it('opens from the keys pressed inside a stored page, and not over another dialog', () => {
    const { unmount } = renderSearch()
    useAppStore.setState({ openDialogCount: 1 })
    act(() => guestFindPins?.())
    expect(useAppStore.getState().pinSearch).toBeNull()

    useAppStore.setState({ openDialogCount: 0 })
    act(() => guestFindPins?.())
    expect(screen.getByTestId('pin-note-search')).toBeTruthy()
    expect(document.activeElement).toBe(field())
    unmount()
    expect(guestFindPins).toBeNull()
  })

  it('stays closed over another dialog and over the command palette', () => {
    renderSearch()
    useAppStore.setState({ openDialogCount: 1 })
    openSearch()
    useAppStore.setState({ openDialogCount: 0, commandPaletteOpen: true })
    openSearch()
    expect(useAppStore.getState().pinSearch).toBeNull()
    expect(document.activeElement).not.toBe(caseField())
  })

  it('leaves Ctrl+F to the Case search, with Caps Lock on too', () => {
    renderSearch()
    for (const key of ['f', 'F']) {
      caseField().blur()
      press(key, { ctrlKey: true })
      expect(document.activeElement).toBe(caseField())
    }
    expect(useAppStore.getState().pinSearch).toBeNull()
  })

  it('closes on Escape and gives the focus back', () => {
    renderSearch()
    const behind = screen.getByText('Behind')
    behind.focus()
    openSearch()
    press('Escape')
    expect(useAppStore.getState().pinSearch).toBeNull()
    expect(document.activeElement).toBe(behind)
  })

  it('opens with the text it is handed and searches it', async () => {
    renderSearch()
    useAppStore.getState().openPinSearch('roster')
    await waitFor(() => expect(field().value).toBe('roster'))
    expect(searchPins).toHaveBeenCalledWith('case1', 'roster')
  })

  it('opens with a new text while the last opening is still fading out', async () => {
    renderSearch()
    act(() => useAppStore.getState().openPinSearch('roster'))
    press('Escape')
    expect(field().value).toBe('roster')
    act(() => useAppStore.getState().openPinSearch('gate'))
    expect(field().value).toBe('gate')
  })

  it('closes when the Operator leaves the Case', () => {
    const { unmount } = renderSearch()
    openSearch()
    unmount()
    expect(useAppStore.getState().pinSearch).toBeNull()
  })
})

describe('its results', () => {
  async function search(text = 'inspection') {
    renderSearch()
    openSearch()
    type(text)
    await screen.findAllByTestId('pin-note-search-row')
  }

  it('stand in one group per Capture, each with its number, author and matched text', async () => {
    await search()
    const groups = screen.getAllByTestId('pin-note-search-group')
    expect(groups.map((g) => within(g).getAllByTestId('pin-note-search-row').length)).toEqual([
      2, 1
    ])
    expect(groups[0].textContent).toContain('Schedule change notice')
    expect(groups[0].textContent).toContain('ferrylog.example/notices/442')
    expect(groups[1].textContent).toContain('Crew roster thread')

    expect(rows().map((r) => r.querySelector('mark')?.textContent)).toEqual([
      'Inspection',
      'inspection',
      'inspection'
    ])
    const badges = screen.getAllByTestId('pin-number')
    expect(badges.map((b) => b.textContent)).toEqual(['1', '1', '3'])
    expect(badges[1].style.backgroundColor).not.toBe(badges[0].style.backgroundColor)
    const probe = document.createElement('i')
    probe.style.backgroundColor = HUE_ON_IMAGE[2]
    expect(badges[1].style.backgroundColor).toBe(probe.style.backgroundColor)

    await waitFor(() => expect(rows()[0].textContent).toContain('R. Vance'))
    expect(rows()[1].textContent).toContain('J. Lind')
    expect(screen.getByTestId('pin-note-search-summary').textContent).toBe('3 pins in 2 Captures')
  })

  it('are walked with the arrow keys across the groups, and stop at each end', async () => {
    await search()
    expect(selected()).toEqual(['p1'])
    press('ArrowUp')
    expect(selected()).toEqual(['p1'])
    press('ArrowDown')
    press('ArrowDown')
    expect(selected()).toEqual(['p3'])
    expect(field().getAttribute('aria-activedescendant')).toBe(rows()[2].id)
    press('ArrowDown')
    expect(selected()).toEqual(['p3'])
  })

  it('open the Capture on the Screenshot view with the pin selected on Enter', async () => {
    await search()
    press('ArrowDown')
    press('ArrowDown')
    press('Enter')
    expect(useAppStore.getState()).toMatchObject({
      selectedCaptureId: 'cap2',
      activeViewerTab: 'screenshot',
      pinSearch: null
    })
    expect(usePinFocusStore.getState().request).toMatchObject({ captureId: 'cap2', pinId: 'p3' })
    expect(navigate).toHaveBeenCalledWith({
      to: '/cases/$caseId/captures',
      params: { caseId: 'case1' }
    })
  })

  it('name an image Exhibit as one, and open it in its editor with the pin selected', async () => {
    const image = { captureId: 'img1', captureTitle: 'pier.png', onImage: true }
    searchPins.mockResolvedValue([HITS[0], pinNote('p4', 'inspection stamp', image)])
    await search()
    const group = screen.getAllByTestId('pin-note-search-group')[1]
    expect(group.textContent).toContain('pier.png')
    expect(group.textContent).toContain('Image Exhibit')
    expect(screen.getByTestId('pin-note-search-summary').textContent).toBe(
      '2 pins in 1 Capture and 1 image'
    )
    press('ArrowDown')
    press('Enter')
    expect(useAppStore.getState()).toMatchObject({ imageRequest: 'img1', selectedCaptureId: null })
    expect(usePinFocusStore.getState().request).toMatchObject({ captureId: 'img1', pinId: 'p4' })
    expect(navigate).toHaveBeenCalledWith({
      to: '/cases/$caseId/data',
      params: { caseId: 'case1' }
    })
  })

  it('open on a click too', async () => {
    await search()
    fireEvent.click(rows()[1])
    expect(usePinFocusStore.getState().request).toMatchObject({ captureId: 'cap1', pinId: 'p2' })
  })

  it('do not open the last text’s row while the new text is being searched', async () => {
    await search()
    searchPins.mockReturnValueOnce(new Promise(() => {}))
    type('inspection n')
    press('Enter')
    fireEvent.click(rows()[1])
    expect(navigate).not.toHaveBeenCalled()
    expect(useAppStore.getState().pinSearch).not.toBeNull()
  })

  it('do not show or open a row of an earlier opening before this one is answered', async () => {
    await search()
    press('Escape')
    // Still fading out, so its rows are still in the cache.
    expect(rows()).toHaveLength(3)
    searchPins.mockReturnValueOnce(new Promise(() => {}))
    act(() => useAppStore.getState().openPinSearch('inspection'))
    expect(field().value).toBe('inspection')
    expect(screen.queryByTestId('pin-note-search-row')).toBeNull()
    press('Enter')
    expect(navigate).not.toHaveBeenCalled()
  })

  it('come from a search of their own when an earlier opening was never answered', async () => {
    renderSearch()
    searchPins.mockReturnValueOnce(new Promise(() => {}))
    act(() => useAppStore.getState().openPinSearch('inspection'))
    press('Escape')
    act(() => useAppStore.getState().openPinSearch('inspection'))
    expect(await screen.findAllByTestId('pin-note-search-row')).toHaveLength(3)
    expect(searchPins).toHaveBeenCalledTimes(2)
  })

  it('show a note whose Capture was deleted, and open the note', async () => {
    searchPins.mockResolvedValue([
      pinNote('p9', 'inspection', { captureId: 'gone', captureTitle: null, captureDeleted: true })
    ])
    await search()
    expect(rows()[0].textContent).toContain('Capture deleted. The note is kept.')
    expect(screen.getByTestId('pin-note-search-group').textContent).toContain('ferrylog.example')
    fireEvent.click(screen.getByText('Open note'))
    expect(useAppStore.getState().selectedNoteId).toBe('p9')
    expect(useAppStore.getState().selectedCaptureId).toBeNull()
    expect(usePinFocusStore.getState().request).toBeNull()
    expect(navigate).toHaveBeenCalledWith({
      to: '/cases/$caseId/notes',
      params: { caseId: 'case1' }
    })
  })

  it('bring a match deep in a long note into its one line', async () => {
    searchPins.mockResolvedValue([pinNote('p1', `${'word '.repeat(40)}then the inspection`)])
    await search()
    const text = rows()[0].textContent ?? ''
    expect(text).toContain('…word')
    expect(text.indexOf('inspection')).toBeLessThan(60)
  })
})

describe('with nothing to show', () => {
  it('searches nothing before there is text', () => {
    renderSearch()
    openSearch()
    expect(screen.queryByTestId('pin-note-search-empty')).toBeNull()
    expect(searchPins).not.toHaveBeenCalled()
  })

  it('does not say a new text matches nothing before it was searched', async () => {
    renderSearch()
    openSearch()
    type('tern')
    await screen.findByTestId('pin-note-search-empty')
    searchPins.mockReturnValueOnce(new Promise(() => {}))
    type('inspection')
    expect(screen.queryByTestId('pin-note-search-empty')).toBeNull()
  })

  it('says no pin notes match, and Clear empties the field', async () => {
    renderSearch()
    openSearch()
    type(' tern refit ')
    const empty = await screen.findByTestId('pin-note-search-empty')
    expect(empty.textContent).toContain('No pin notes match “tern refit”')
    expect(empty.textContent).toContain('Only pin notes are searched.')
    fireEvent.click(within(empty).getByRole('button', { name: 'Clear' }))
    expect(field().value).toBe('')
    expect(document.activeElement).toBe(field())
    expect(screen.queryByTestId('pin-note-search-empty')).toBeNull()
  })

  it('hands the same text to the Case search, from the action and from Ctrl+F', async () => {
    renderSearch()
    for (const hand of [
      () => fireEvent.click(screen.getByRole('button', { name: /^Search the whole case/ })),
      () => press('f', { ctrlKey: true })
    ]) {
      searchCase.mockClear()
      openSearch()
      type('tern refit')
      await screen.findByTestId('pin-note-search-empty')
      hand()
      expect(useAppStore.getState().pinSearch).toBeNull()
      expect(caseField().value).toBe('tern refit')
      expect(document.activeElement).toBe(caseField())
      expect(
        await screen.findByText("No matches in this case's capture text, links or notes")
      ).toBeTruthy()
      fireEvent.click(screen.getByLabelText('Clear search'))
    }
    expect(useAppStore.getState().caseSearchRequest).toBeNull()
  })

  it('says the search could not run, not that nothing matched, when it fails', async () => {
    searchPins.mockRejectedValue(new Error('no'))
    renderSearch()
    openSearch()
    type('tern')
    expect(await screen.findByText('Search could not run')).toBeTruthy()
    expect(screen.queryByTestId('pin-note-search-empty')).toBeNull()
  })
})
