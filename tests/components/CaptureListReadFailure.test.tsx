// @vitest-environment jsdom
// #683: a read the captures list draws from is never shown as empty when it failed.
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { render, screen, fireEvent, cleanup, waitFor, within, act } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import type { Capture, Selector, Tag } from '@shared/types'

vi.mock('@renderer/components/captures/CaptureMenu', () => ({ CaptureMenu: () => null }))

import { CaptureList } from '@renderer/components/captures/CaptureList'
import { queryKeys } from '@renderer/lib/api/keys'
import { useAppStore } from '@renderer/stores/appStore'
import { fakeBridge } from '../renderer/fakeBridge'
import { stubMatchMedia } from './matchMediaStub'

const capture = (id: string, title: string): Capture => ({
  id,
  caseId: 'case1',
  url: `https://example.com/${id}`,
  title,
  hash: `hash-${id}`,
  timestamp: '2026-08-01T12:00:00.000Z',
  createdAt: '2026-08-01T12:00:00.000Z',
  format: 'mhtml',
  method: 'extension'
})
const CAPTURES = [capture('cap-a', 'Acme quarterly'), capture('cap-b', 'Unrelated notice')]
const TAGS: Tag[] = [{ id: 't1', name: 'evidence', color: '#22c55e' }]
const ACME: Selector = {
  id: 's1',
  caseId: 'case1',
  pattern: 'acme',
  isRegex: false,
  enabled: true,
  createdAt: '2026-08-01T00:00:00.000Z'
}

const locked = async (): Promise<never> => {
  throw new Error('database is locked')
}

let list: ReturnType<typeof vi.fn>
let listFavorites: ReturnType<typeof vi.fn>
let matchingSelectorsForCase: ReturnType<typeof vi.fn>
let listTags: ReturnType<typeof vi.fn>
let toggleFavorite: ReturnType<typeof vi.fn>
let setFavoriteMany: ReturnType<typeof vi.fn>

function renderList() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  render(
    <QueryClientProvider client={client}>
      <CaptureList
        caseId="case1"
        view="detailed"
        onChangeView={vi.fn()}
        onCollapse={vi.fn()}
        onDeleteSelection={vi.fn()}
        onOpenExternal={vi.fn()}
        onQuoteIntoNote={vi.fn()}
      />
    </QueryClientProvider>
  )
  return client
}

beforeEach(() => {
  stubMatchMedia()
  list = vi.fn(async () => CAPTURES)
  listFavorites = vi.fn(async () => ['cap-a'])
  matchingSelectorsForCase = vi.fn(async () => ({ 'cap-a': [ACME] }))
  listTags = vi.fn(async () => TAGS)
  toggleFavorite = vi.fn(async () => true)
  setFavoriteMany = vi.fn(async () => ({ affected: 2 }))
  fakeBridge({
    captures: {
      list,
      listFavorites,
      matchingSelectorsForCase,
      toggleFavorite,
      setFavoriteMany,
      getThumbnail: vi.fn(async () => null)
    },
    tags: { list: listTags, usageCountsForCase: vi.fn(async () => ({ t1: 1 })) }
  })
  useAppStore.setState({
    selectedCaptureId: null,
    selectedCaptureIds: new Set(),
    selectionAnchorId: null,
    filteredCaptureIds: null,
    activeSelectorFilters: [],
    activeTagFilters: [],
    tagFilteredCaptureIds: null
  })
})

afterEach(cleanup)

describe('CaptureList when the captures read fails', () => {
  it('shows the failure with a Retry when no rows were read', async () => {
    list.mockImplementationOnce(locked)
    renderList()

    expect((await screen.findByTestId('read-failed')).textContent).toContain(
      'Failed to load captures: database is locked'
    )
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }))
    expect(await screen.findByText('Acme quarterly')).toBeTruthy()
  })

  it('keeps the rows it has when a later read fails', async () => {
    const client = renderList()
    await screen.findByText('Acme quarterly')

    list.mockImplementation(locked)
    await act(() => client.refetchQueries({ queryKey: queryKeys.captures('case1') }))
    await waitFor(() =>
      expect(client.getQueryState(queryKeys.captures('case1'))?.status).toBe('error')
    )
    // Wait for React to draw the error state, not only for the cache to hold it.
    await act(() => new Promise((resolve) => setTimeout(resolve, 20)))

    expect(screen.getByText('Acme quarterly')).toBeTruthy()
    expect(screen.queryByText(/Failed to load captures/)).toBeNull()
  })
})

describe('CaptureList when the favorites read fails', () => {
  it('shows the failure and no star, and draws the stars after a Retry', async () => {
    listFavorites.mockImplementationOnce(locked)
    renderList()

    const notice = await screen.findByTestId('read-failed')
    expect(notice.textContent).toContain('Failed to load favorites: database is locked')
    // An empty star is a claim, and its click could remove a stored favorite.
    expect(screen.queryByRole('button', { name: 'Favorite capture' })).toBeNull()

    fireEvent.click(within(notice).getByRole('button', { name: 'Retry' }))
    expect(await screen.findByRole('button', { name: 'Unfavorite capture' })).toBeTruthy()
    expect(screen.queryByTestId('read-failed')).toBeNull()
  })

  it('does not say that nothing matches the favorites filter', async () => {
    listFavorites.mockImplementationOnce(locked)
    renderList()
    const notice = await screen.findByTestId('read-failed')
    fireEvent.click(screen.getByRole('button', { name: /^Filter/ }))
    fireEvent.click(screen.getByRole('button', { name: 'Favorites only' }))

    await waitFor(() => expect(screen.queryByText('Unrelated notice')).toBeNull())
    expect(screen.queryByTestId('capture-list-narrowed-empty')).toBeNull()

    fireEvent.click(within(notice).getByRole('button', { name: 'Retry' }))
    expect(await screen.findByText('Acme quarterly')).toBeTruthy()
    expect(screen.queryByText('Unrelated notice')).toBeNull()
  })

  it('keeps the first-run guidance under the favorites filter in a Case with no captures', async () => {
    list.mockResolvedValue([])
    listFavorites.mockImplementation(locked)
    renderList()
    await screen.findByTestId('read-failed')
    expect(screen.getByTestId('capture-list-empty-state')).toBeTruthy()

    fireEvent.click(screen.getByRole('button', { name: /^Filter/ }))
    fireEvent.click(screen.getByRole('button', { name: 'Favorites only' }))

    expect(await screen.findByTestId('capture-list-narrowing')).toBeTruthy()
    expect(screen.getByTestId('capture-list-empty-state')).toBeTruthy()
  })

  it('offers no favorite toggle in the row menu', async () => {
    listFavorites.mockImplementation(locked)
    renderList()
    await screen.findByTestId('read-failed')
    fireEvent.contextMenu(screen.getAllByTestId('capture-item')[0])
    await screen.findByRole('menu')

    const item = screen.getByTestId('context-menu-item-capture-favorite')
    expect(item.textContent).toBe('Favorites not read')
    fireEvent.click(item)
    await act(async () => {})
    expect(toggleFavorite).not.toHaveBeenCalled()
  })

  it('sets no favorite from the row menu over a selection of several', async () => {
    useAppStore.setState({ selectedCaptureIds: new Set(['cap-a', 'cap-b']) })
    listFavorites.mockImplementation(locked)
    renderList()
    await screen.findByTestId('read-failed')
    fireEvent.contextMenu(screen.getAllByTestId('capture-item')[0])
    await screen.findByRole('menu')
    expect(screen.getByText('Delete 2 captures…')).toBeTruthy()

    const item = screen.getByTestId('context-menu-item-capture-favorite')
    expect(item.textContent).toBe('Favorites not read')
    fireEvent.click(item)
    await act(async () => {})
    expect(setFavoriteMany).not.toHaveBeenCalled()
    expect(toggleFavorite).not.toHaveBeenCalled()
  })

  it('draws no star in a row while the favorites are being read', async () => {
    let answer = () => {}
    listFavorites.mockImplementation(
      () => new Promise((resolve) => (answer = () => resolve(['cap-a'])))
    )
    renderList()
    await screen.findByText('Acme quarterly')
    await act(() => new Promise((resolve) => setTimeout(resolve, 20)))
    expect(screen.queryByRole('button', { name: /avorite capture$/ })).toBeNull()

    await act(async () => answer())
    expect(await screen.findByRole('button', { name: 'Unfavorite capture' })).toBeTruthy()
    expect(screen.getByRole('button', { name: 'Favorite capture' })).toBeTruthy()
  })

  // A read in progress is not a failure, and a loud label would flash on every open.
  it('names no state and no failure in the row menu while the favorites are being read', async () => {
    listFavorites.mockImplementation(() => new Promise(() => {}))
    renderList()
    fireEvent.contextMenu((await screen.findAllByTestId('capture-item'))[0])
    await screen.findByRole('menu')

    const item = screen.getByTestId('context-menu-item-capture-favorite')
    expect(item.textContent).toBe('Favorites')
    fireEvent.click(item)
    await act(async () => {})
    expect(toggleFavorite).not.toHaveBeenCalled()
  })
})

describe('CaptureList when a later read of the favorites fails', () => {
  async function renderThenFail() {
    const client = renderList()
    await screen.findByRole('button', { name: 'Unfavorite capture' })
    listFavorites.mockImplementation(locked)
    await act(() => client.refetchQueries({ queryKey: queryKeys.captureFavorites('case1') }))
    return screen.findByTestId('read-failed')
  }

  it('says so and toggles nothing, from the row or its menu, until a Retry', async () => {
    const notice = await renderThenFail()
    expect(notice.textContent).toContain('Failed to load favorites: database is locked')
    expect(screen.queryByRole('button', { name: /avorite capture$/ })).toBeNull()

    fireEvent.contextMenu(screen.getAllByTestId('capture-item')[0])
    await screen.findByRole('menu')
    const item = screen.getByTestId('context-menu-item-capture-favorite')
    expect(item.textContent).toBe('Favorites not read')
    fireEvent.click(item)
    await act(async () => {})
    expect(toggleFavorite).not.toHaveBeenCalled()

    listFavorites.mockResolvedValue(['cap-a'])
    fireEvent.click(within(notice).getByText('Retry'))
    expect(await screen.findByText('Remove from favorites')).toBeTruthy()
    expect(screen.queryByTestId('read-failed')).toBeNull()
  })

  // It sends the state it names, so an older list cannot flip a favorite.
  it('still sets the favorites of a selection from the row menu', async () => {
    useAppStore.setState({ selectedCaptureIds: new Set(['cap-a', 'cap-b']) })
    await renderThenFail()

    fireEvent.contextMenu(screen.getAllByTestId('capture-item')[0])
    await screen.findByRole('menu')
    fireEvent.click(screen.getByTestId('context-menu-item-capture-favorite'))
    await waitFor(() =>
      expect(setFavoriteMany).toHaveBeenCalledWith({
        caseId: 'case1',
        captureIds: ['cap-a', 'cap-b'],
        favorite: true
      })
    )
  })
})

describe('CaptureList when a selector-match read fails', () => {
  it('says so above the rows, and draws the badge after a Retry', async () => {
    matchingSelectorsForCase.mockImplementationOnce(locked)
    renderList()

    const notice = await screen.findByTestId('read-failed')
    expect(notice.textContent).toContain('Failed to load matching selectors: database is locked')
    expect(screen.getByText('Acme quarterly')).toBeTruthy()
    expect(matchingSelectorsForCase).toHaveBeenCalledTimes(1)

    fireEvent.click(within(notice).getByRole('button', { name: 'Retry' }))
    expect((await screen.findByTestId('capture-item-selector-name')).textContent).toBe('acme')
    expect(matchingSelectorsForCase).toHaveBeenCalledTimes(2)
    expect(screen.queryByTestId('read-failed')).toBeNull()
  })
})

describe('CaptureList when the favorites and the selector matches both fail', () => {
  it('names each failure, and each Retry reads only its own', async () => {
    listFavorites.mockImplementationOnce(locked)
    matchingSelectorsForCase.mockImplementationOnce(locked)
    renderList()

    await waitFor(() => expect(screen.getAllByTestId('read-failed')).toHaveLength(2))
    const [favorites, matches] = screen.getAllByTestId('read-failed')
    expect(favorites.textContent).toContain('Failed to load favorites: database is locked')
    expect(matches.textContent).toContain('Failed to load matching selectors: database is locked')

    fireEvent.click(within(matches).getByRole('button', { name: 'Retry' }))
    expect((await screen.findByTestId('capture-item-selector-name')).textContent).toBe('acme')
    expect(screen.getByTestId('read-failed').textContent).toContain('Failed to load favorites')
    expect(listFavorites).toHaveBeenCalledTimes(1)

    fireEvent.click(screen.getByRole('button', { name: 'Retry' }))
    expect(await screen.findByRole('button', { name: 'Unfavorite capture' })).toBeTruthy()
    expect(screen.queryByTestId('read-failed')).toBeNull()
  })
})

describe('CaptureList while the selector matches are being read', () => {
  it('holds a blank chip in every row until the one read answers', async () => {
    let answer = () => {}
    matchingSelectorsForCase.mockImplementation(
      () => new Promise((resolve) => (answer = () => resolve({})))
    )
    renderList()
    await screen.findByText('Acme quarterly')
    const titles = ['Acme quarterly', 'Unrelated notice']
    const line = (title: string) =>
      within(
        screen.getByText(title).closest<HTMLElement>('[data-testid="capture-item"]')!
      ).getByTestId('capture-item-chip-line')
    const strut = (title: string) => within(line(title)).getByTestId('capture-item-chip-strut')

    for (const title of titles) {
      expect(line(title).getAttribute('aria-busy')).toBe('true')
      expect(strut(title).className).not.toContain('invisible')
    }

    await act(async () => answer())
    // Neither row has a match, and neither says anything of one.
    for (const title of titles) {
      await waitFor(() => expect(line(title).getAttribute('aria-busy')).toBe('false'))
      expect(strut(title).className).toContain('invisible')
    }
  })
})

describe('the row menu’s tags', () => {
  async function openTagSubmenu() {
    fireEvent.contextMenu((await screen.findAllByTestId('capture-item'))[0])
    await screen.findByRole('menu')
    fireEvent.keyDown(screen.getByTestId('context-menu-item-capture-add-tag'), { key: 'Enter' })
    return screen.findByRole('menu', { name: 'Add tag' })
  }

  it.each([
    ['could not be read', locked, 'Failed to load tags — retry on Signals'],
    ['are still being read', () => new Promise<never>(() => {}), 'Reading tags…'],
    ['are none', async () => [], 'No tags yet — add one on Signals']
  ])('when the tags %s', async (_state, read, copy) => {
    listTags.mockImplementation(read)
    renderList()
    await screen.findByText('Acme quarterly')
    await act(() => new Promise((resolve) => setTimeout(resolve, 20)))

    expect((await openTagSubmenu()).textContent).toBe(copy)
  })
})
