// @vitest-environment jsdom
// #812: what a captures list costs must not grow with the Case.
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { render, screen, fireEvent, cleanup, waitFor } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import type { Capture, Selector } from '@shared/types'

vi.mock('@renderer/components/captures/CaptureMenu', () => ({ CaptureMenu: () => null }))

import { CaptureList } from '@renderer/components/captures/CaptureList'
import { useAppStore } from '@renderer/stores/appStore'
import { fakeBridge } from '../renderer/fakeBridge'
import { stubMatchMedia } from './matchMediaStub'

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

function renderList(captures: Capture[]) {
  matchingSelectorsForCase = vi.fn(async () => ({ 'cap-0': [ACME] }))
  fakeBridge({
    captures: {
      list: vi.fn(async () => captures),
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
