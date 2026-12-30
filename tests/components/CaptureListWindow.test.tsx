// @vitest-environment jsdom
// #812: what a captures list costs must not grow with the Case.
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { act, render, screen, fireEvent, cleanup, waitFor, within } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import type { Capture, Selector } from '@shared/types'

vi.mock('@renderer/components/captures/CaptureMenu', () => ({ CaptureMenu: () => null }))

import { CaptureList } from '@renderer/components/captures/CaptureList'
import { queryKeys } from '@renderer/lib/api/keys'
import { useAppStore } from '@renderer/stores/appStore'
import { fakeBridge } from '../renderer/fakeBridge'
import { stubMatchMedia } from './matchMediaStub'
import { stubResizeObserver } from './resizeObserverStub'

const NEWEST = Date.UTC(2026, 7, 1, 12, 0, 0)

// Newest first, the default order: capture 0 is at the top.
function makeCaptures(count: number): Capture[] {
  return Array.from({ length: count }, (_, i) => {
    const time = new Date(NEWEST - i * 60_000).toISOString()
    return {
      id: `cap-${i}`,
      caseId: 'case1',
      url: `https://example.com/${i}`,
      title: `Capture ${i}`,
      hash: `hash-${i}`,
      timestamp: time,
      createdAt: time,
      format: 'mhtml',
      method: 'extension'
    }
  })
}

const ACME: Selector = {
  id: 's1',
  caseId: 'case1',
  pattern: 'acme',
  isRegex: false,
  enabled: true,
  createdAt: '2026-08-01T00:00:00.000Z'
}

let matchingSelectorsForCase: ReturnType<typeof vi.fn>
let list: ReturnType<typeof vi.fn>

function renderList(captures: Capture[]) {
  matchingSelectorsForCase = vi.fn(async () => ({ 'cap-0': [ACME] }))
  list = vi.fn(async () => captures)
  fakeBridge({
    captures: {
      list,
      listFavorites: vi.fn(async () => []),
      matchingSelectorsForCase,
      getThumbnail: vi.fn(async () => null)
    }
  })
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

function type(value: string) {
  fireEvent.change(screen.getByTestId('capture-list-search'), { target: { value } })
}

beforeEach(() => {
  stubMatchMedia()
  stubResizeObserver()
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

describe('the selector matches of a captures list', () => {
  it.each([3, 200])('are one call for %i Captures, and none for a search', async (count) => {
    renderList(makeCaptures(count))
    expect((await screen.findByTestId('capture-item-selector-name')).textContent).toBe('acme')
    expect(matchingSelectorsForCase.mock.calls).toEqual([['case1']])

    for (const text of ['Capture 1', 'Capture 2', '']) {
      type(text)
      const shown = makeCaptures(count).filter((c) => c.title?.includes(text)).length
      await waitFor(() =>
        expect(screen.getByText(`Showing ${shown} of ${count} captures`)).toBeTruthy()
      )
    }
    expect(matchingSelectorsForCase).toHaveBeenCalledTimes(1)
  })
})

const rows = () => screen.getAllByTestId('capture-item')
const drawnIds = () => rows().map((row) => row.getAttribute('data-capture-id') ?? '')
const row = (index: number) =>
  document.querySelector<HTMLElement>(`[data-capture-id="cap-${index}"]`)

// jsdom has no layout: a row counts as 80 pixels, and the view is as tall as the window.
const PITCH = 80
const fits = () => Math.ceil(window.innerHeight / PITCH) + 1

function scrollToRow(index: number) {
  const container = screen.getByTestId('capture-list-rows')
  container.scrollTop = index * PITCH
  fireEvent.scroll(container)
}

async function renderLong(count: number) {
  const client = renderList(makeCaptures(count))
  await screen.findByText('Capture 0')
  return client
}

describe('the rows of a long captures list', () => {
  it('are as many for 4,000 Captures as for 2,000', async () => {
    const counts: number[] = []
    for (const count of [2000, 4000]) {
      await renderLong(count)
      await screen.findByTestId('capture-item-selector-name')
      counts.push(rows().length)
      expect(matchingSelectorsForCase).toHaveBeenCalledTimes(1)
      expect(screen.getByText(`Showing ${count} of ${count} captures`)).toBeTruthy()
      cleanup()
    }
    expect(counts[0]).toBe(counts[1])
    expect(counts[0]).toBeLessThanOrEqual(fits() + 20)
  })

  // Only some rows are drawn, so a screen reader would count those and not the Captures (#685).
  it('say their place among all the Captures, wherever the list is scrolled', async () => {
    await renderLong(2000)
    for (const index of [0, 1000]) {
      scrollToRow(index)
      const item = row(index)?.closest('[role="listitem"]')
      expect(item?.parentElement).toBe(screen.getByRole('list'))
      expect(item?.getAttribute('aria-setsize')).toBe('2000')
      expect(item?.getAttribute('aria-posinset')).toBe(String(index + 1))
    }
  })

  it('are all drawn up to 100', async () => {
    await renderLong(100)
    expect(rows()).toHaveLength(100)
  })

  it('follow the scroll position in list order, and leave the page behind it', async () => {
    await renderLong(2000)
    for (const index of [400, 900, 1400]) {
      scrollToRow(index)
      expect(row(index)).toBeTruthy()
      await waitFor(() => expect(row(0)).toBeNull())
      await waitFor(() => expect(rows().length).toBeLessThanOrEqual(fits() + 20))
      const indexes = drawnIds().map((id) => Number(id.slice(4)))
      expect(indexes).toEqual(indexes.map((_, i) => indexes[0] + i))
    }
    scrollToRow(1999)
    expect(row(1999)).toBeTruthy()
  })

  it('do not limit Ctrl+A, a shift-click, or the list the viewer pages through', async () => {
    await renderLong(2000)
    expect(useAppStore.getState().displayedCaptureIds).toHaveLength(2000)

    fireEvent.keyDown(window, { key: 'a', ctrlKey: true })
    expect(useAppStore.getState().selectedCaptureIds.size).toBe(2000)
    expect(screen.getByText('2000 selected')).toBeTruthy()
    act(() => useAppStore.getState().clearCaptureSelection())

    fireEvent.click(row(2)!)
    scrollToRow(1500)
    fireEvent.click(row(1500)!, { shiftKey: true })
    expect(useAppStore.getState().selectedCaptureIds.size).toBe(1499)
    expect(useAppStore.getState().selectedCaptureIds.has('cap-700')).toBe(true)
  })

  it('keep the focused row, with the focus and both neighbours, while the list scrolls', async () => {
    await renderLong(2000)
    act(() => row(5)!.focus())
    for (const index of [1000, 1900]) {
      scrollToRow(index)
      await waitFor(() => expect(row(3)).toBeNull())
      expect(document.activeElement).toBe(row(5))
      expect(row(4)).toBeTruthy()
      expect(row(6)).toBeTruthy()
    }

    // From below the focused row to above it.
    scrollToRow(500)
    act(() => row(500)!.focus())
    scrollToRow(1000)
    await waitFor(() => expect(row(490)).toBeNull())
    scrollToRow(100)
    await waitFor(() => expect(row(1000)).toBeNull())
    expect(document.activeElement).toBe(row(500))
    // The pin follows the focus, so the first row is not kept.
    expect(row(5)).toBeNull()
  })

  it('keep the row of an open menu, and its menu, when the list is read again', async () => {
    const client = await renderLong(2000)
    fireEvent.contextMenu(row(5)!)
    const menu = await screen.findByRole('menu')
    scrollToRow(1000)
    await waitFor(() => expect(row(3)).toBeNull())
    expect(row(5)).toBeTruthy()

    const newer = { ...makeCaptures(1)[0], id: 'cap-new', title: 'Capture new' }
    newer.timestamp = new Date(NEWEST + 60_000).toISOString()
    list.mockResolvedValue([newer, ...makeCaptures(2000)])
    await act(() => client.refetchQueries({ queryKey: queryKeys.captures('case1') }))
    await screen.findByText('Showing 2001 of 2001 captures')
    expect(row(5)).toBeTruthy()
    expect(screen.getByRole('menu')).toBe(menu)

    fireEvent.keyDown(menu, { key: 'Escape' })
    await waitFor(() => expect(row(5)).toBeNull())
  })

  // jsdom keeps the scroll position when the list gets shorter, as a browser does for a moment.
  it('are the last ones when a search leaves fewer rows than were scrolled past', async () => {
    renderList(makeCaptures(2000).map((c, i) => (i < 150 ? { ...c, title: `Invoice ${i}` } : c)))
    await screen.findByText('Invoice 0')
    scrollToRow(1800)

    type('Invoice')
    await screen.findByText('Showing 150 of 2000 captures')
    expect(row(149)).toBeTruthy()
    await waitFor(() => expect(rows().length).toBeLessThanOrEqual(fits() + 20))
    // The place counts the Captures the search leaves, not all 2,000 (#685).
    const last = row(149)?.closest('[role="listitem"]')
    expect(last?.getAttribute('aria-setsize')).toBe('150')
    expect(last?.getAttribute('aria-posinset')).toBe('150')

    // A list this short is drawn whole, and clearing the search windows the list again.
    type('Invoice 14')
    await screen.findByText('Showing 11 of 2000 captures')
    await waitFor(() => expect(rows()).toHaveLength(11))
    type('')
    await screen.findByText('Showing 2000 of 2000 captures')
    expect(row(1800)).toBeTruthy()
    await waitFor(() => expect(rows().length).toBeLessThanOrEqual(fits() + 20))
  })

  it('play the entrance for a new Capture, and none for a row that scrolls in', async () => {
    const client = await renderLong(2000)
    // Read as each row enters the page, before its entrance can move on.
    const entered = new Map<string | null, string>()
    const observer = new MutationObserver((records) => {
      for (const node of records.flatMap((record) => [...record.addedNodes])) {
        if (!(node instanceof HTMLElement)) continue
        entered.set(node.getAttribute('data-row-id'), node.style.opacity)
      }
    })
    observer.observe(screen.getByTestId('capture-list-rows'), { childList: true })
    scrollToRow(1000)
    await waitFor(() => expect(entered.get('cap-1000')).toBe('1'))
    scrollToRow(0)

    const newer = { ...makeCaptures(1)[0], id: 'cap-new', title: 'Capture new' }
    newer.timestamp = new Date(NEWEST + 60_000).toISOString()
    act(() => {
      client.setQueryData(queryKeys.captures('case1'), [newer, ...makeCaptures(2000)])
    })
    await screen.findByText('Capture new')
    expect(Number(entered.get('cap-new'))).toBeLessThan(0.1)
    observer.disconnect()
  })

  it('leave one empty box, hidden from a screen reader, for each run left out', async () => {
    await renderLong(2000)
    scrollToRow(1000)
    const container = screen.getByTestId('capture-list-rows')
    await waitFor(() => expect(within(container).queryByText('Capture 0')).toBeNull())
    const gaps = [...container.children].filter((el) => el.getAttribute('aria-hidden') === 'true')
    const first = Number(drawnIds()[0].slice(4))
    const heights = gaps.map((el) => (el as HTMLElement).style.height)
    expect(heights).toEqual([`${first * PITCH}px`, `${(2000 - first - rows().length) * PITCH}px`])
  })
})
