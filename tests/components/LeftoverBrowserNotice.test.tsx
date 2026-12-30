// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import type { LaunchedBrowserLeftover } from '@shared/types'
import { LeftoverBrowserNotice } from '@renderer/components/launchedBrowser/LeftoverBrowserNotice'
import { fakeBridge } from '../renderer/fakeBridge'

const THROWAWAY: LaunchedBrowserLeftover = { label: 'Google Chrome', profile: 'session' }

function mount(checkLeftovers: () => Promise<LaunchedBrowserLeftover[]>) {
  fakeBridge({ launchedBrowser: { checkLeftovers } })
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  render(
    <QueryClientProvider client={client}>
      <LeftoverBrowserNotice opening={0} />
    </QueryClientProvider>
  )
}

afterEach(cleanup)

// State 13, a card of the start dialog (the maintainer's ruling of 2026-11-27).
describe('LeftoverBrowserNotice', () => {
  it('shows nothing when no browser is left from an earlier run', async () => {
    const checkLeftovers = vi.fn(async () => [])
    mount(checkLeftovers)
    await waitFor(() => expect(checkLeftovers).toHaveBeenCalledOnce())
    expect(screen.queryByRole('status')).toBeNull()
  })

  it('names a throwaway profile and says what to do, without refusing a launch', async () => {
    mount(async () => [THROWAWAY])
    const card = await screen.findByRole('status')
    expect(card.textContent).toContain('An old launched browser may still be open')
    expect(card.textContent).toContain(
      'Google Chrome on a throwaway browser profile. Close that browser if it is open.'
    )
    expect(card.textContent).not.toContain('Check again.')
    expect(
      screen.getByRole('img', {
        name:
          'Google Chrome on a throwaway browser profile, from an earlier run of Birdbrain. ' +
          'Birdbrain cannot reconnect to it and is not recording it.'
      })
    ).toBeDefined()
    expect(card.textContent).not.toMatch(/launch a new one|refus/i)
  })

  it("names a Persona's profile", async () => {
    mount(async () => [{ label: 'Brave', profile: 'persona' }])
    const card = await screen.findByRole('status')
    expect(card.textContent).toContain(
      "Brave on a Persona's browser profile. Close that browser if it is open."
    )
  })

  it('counts more than one', async () => {
    mount(async () => [THROWAWAY, { label: 'Chromium', profile: 'session' }])
    const card = await screen.findByRole('status')
    expect(card.textContent).toContain('2 old launched browsers may still be open')
    expect(card.textContent).toContain('Chromium on a throwaway browser profile.')
    expect(card.textContent).toContain('Close those browsers if they are open.')
  })

  it('checks again and goes once the browser has closed', async () => {
    const checkLeftovers = vi.fn().mockResolvedValueOnce([THROWAWAY]).mockResolvedValue([])
    mount(checkLeftovers)
    await screen.findByRole('status')
    fireEvent.click(screen.getByRole('button', { name: 'Check again' }))
    await waitFor(() => expect(screen.queryByRole('status')).toBeNull())
    expect(checkLeftovers).toHaveBeenCalledTimes(2)
  })

  it('stays while the browser is still open', async () => {
    const checkLeftovers = vi.fn(async () => [THROWAWAY])
    mount(checkLeftovers)
    await screen.findByRole('status')
    fireEvent.click(screen.getByRole('button', { name: 'Check again' }))
    await waitFor(() => expect(checkLeftovers).toHaveBeenCalledTimes(2))
    expect(screen.getByRole('status')).toBeDefined()
  })

  // The card is one of the start dialog's: the next opening checks again.
  it('has no Dismiss', async () => {
    mount(async () => [THROWAWAY])
    const card = await screen.findByRole('status')
    expect(
      within(card)
        .getAllByRole('button')
        .map((b) => b.textContent)
    ).toEqual(['Check again'])
  })
})
