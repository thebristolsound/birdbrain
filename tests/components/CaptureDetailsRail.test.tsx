// @vitest-environment jsdom
// #683: the collapsed rail counts only what was read.
import { afterEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import type { Capture } from '@shared/types'
import { CaptureDetailsRail } from '@renderer/components/captures/CaptureDetailsRail'
import { fakeBridge } from '../renderer/fakeBridge'

const capture: Capture = {
  id: 'cap1',
  caseId: 'case1',
  url: 'https://example.com/',
  title: 'Example',
  hash: 'h',
  timestamp: '2026-08-01T12:00:00.000Z',
  createdAt: '2026-08-01T12:00:01.000Z',
  format: 'mhtml',
  method: 'extension'
}

let toggleFavorite: ReturnType<typeof vi.fn>

function renderRail(
  getForCapture: () => Promise<unknown>,
  list: () => Promise<unknown>,
  listFavorites: () => Promise<unknown> = async () => []
) {
  toggleFavorite = vi.fn(async () => true)
  fakeBridge({
    tags: { getForCapture: vi.fn(getForCapture) },
    notes: { list: vi.fn(list) },
    captures: { listFavorites: vi.fn(listFavorites), toggleFavorite }
  })
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  render(
    <QueryClientProvider client={client}>
      <CaptureDetailsRail
        capture={capture}
        caseId="case1"
        forced={false}
        onExpand={vi.fn()}
        onOpenExternal={vi.fn()}
      />
    </QueryClientProvider>
  )
  return client
}

const locked = async () => {
  throw new Error('database is locked')
}

afterEach(cleanup)

describe('CaptureDetailsRail', () => {
  it('titles its buttons with the failure, not a count of 0, when the reads fail', async () => {
    const client = renderRail(locked, locked)

    // Neither before the reads answer nor after they fail.
    expect(screen.queryByTitle('0 tags')).toBeNull()
    expect(screen.queryByTitle('0 notes')).toBeNull()
    await waitFor(() => expect(client.isFetching()).toBe(0))
    expect(await screen.findByTitle('Failed to load tags')).toBeTruthy()
    expect(screen.getByTitle('Failed to load notes')).toBeTruthy()
    expect(screen.queryByTitle('0 tags')).toBeNull()
    expect(screen.queryByTitle('0 notes')).toBeNull()
  })

  it('offers no star to set while the favorites are unread', async () => {
    renderRail(
      async () => [],
      async () => [],
      locked
    )

    const star = await screen.findByTitle('Failed to load favorites')
    // Reachable with Tab, so the reason in the title is too.
    expect(star.getAttribute('aria-disabled')).toBe('true')
    expect(star).toHaveProperty('disabled', false)
    expect(star.tabIndex).toBe(0)
    expect(screen.queryByTitle('Favorite')).toBeNull()
    fireEvent.click(star)
    await act(async () => {})
    expect(toggleFavorite).not.toHaveBeenCalled()
  })

  it('sets the star once the favorites are read', async () => {
    renderRail(
      async () => [],
      async () => []
    )

    const star = await screen.findByTitle('Favorite')
    expect(star.getAttribute('aria-disabled')).toBe('false')
    fireEvent.click(star)
    await waitFor(() => expect(toggleFavorite).toHaveBeenCalledWith('cap1'))
  })

  // #683: the star would show what was stored before, and its click flips what is stored now.
  it('refuses the star after a later read of the favorites fails', async () => {
    const listFavorites = vi.fn(async (): Promise<string[]> => [])
    renderRail(
      async () => [],
      async () => [],
      listFavorites
    )
    listFavorites.mockImplementation(locked)
    fireEvent.click(await screen.findByTitle('Favorite'))

    const star = await screen.findByTitle('Failed to load favorites')
    expect(toggleFavorite).toHaveBeenCalledTimes(1)
    fireEvent.click(star)
    await act(async () => {})
    expect(toggleFavorite).toHaveBeenCalledTimes(1)
  })

  it('counts 0 after a read that returned none', async () => {
    renderRail(
      async () => [],
      async () => []
    )

    expect(await screen.findByTitle('0 tags')).toBeTruthy()
    expect(await screen.findByTitle('0 notes')).toBeTruthy()
  })
})
