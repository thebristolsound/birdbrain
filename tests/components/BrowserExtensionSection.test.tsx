// @vitest-environment jsdom
// Settings, Browser extension (#2379): frame 11 of the accepted drawing on #1500, and the list of
// paired browsers.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import type { PairingState } from '@shared/ipc'
import { BrowserExtensionSection } from '@renderer/components/settings/BrowserExtensionSection'
import { followPairing } from '@renderer/lib/api/pairing'
import { fakeBridge } from '../renderer/fakeBridge'

const NOW = new Date(2026, 11, 1, 10, 2)
const minutesAgo = (minutes: number): string =>
  new Date(NOW.getTime() - minutes * 60_000).toISOString()

const EMPTY: PairingState = { code: null, lastCode: null, pairings: [] }
const SHOWN: PairingState = {
  ...EMPTY,
  code: { digits: '48217730', expiresAt: minutesAgo(-10) }
}
const CHROME = {
  id: 'pairing-1',
  browser: 'Chrome',
  pairedAt: minutesAgo(0),
  lastUsedAt: minutesAgo(5)
}

let answer: PairingState
let push: (state: PairingState) => void
const showCode = vi.fn(async () => SHOWN)
const remove = vi.fn(async () => EMPTY)
const state = vi.fn(async () => answer)

async function renderSection(first: PairingState = EMPTY): Promise<void> {
  answer = first
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  followPairing(client)
  render(
    <QueryClientProvider client={client}>
      <BrowserExtensionSection />
    </QueryClientProvider>
  )
  await screen.findByTestId('browser-extension-section')
}

beforeEach(() => {
  vi.useFakeTimers({ now: NOW, shouldAdvanceTime: true })
  fakeBridge({
    pairing: { state, showCode, remove },
    onPairingChanged: (listener: (next: PairingState) => void) => {
      push = listener
      return () => {}
    }
  })
})

afterEach(() => {
  cleanup()
  vi.useRealTimers()
  vi.clearAllMocks()
})

describe('BrowserExtensionSection', () => {
  it('shows no code until the Operator asks for one', async () => {
    await renderSection()
    expect(screen.queryByTestId('pairing-code')).toBeNull()
    expect(showCode).not.toHaveBeenCalled()
    expect(screen.getByText('No browser is paired yet.')).toBeTruthy()

    fireEvent.click(screen.getByRole('button', { name: 'Show a code' }))
    const code = await screen.findByTestId('pairing-code')
    expect(within(code).getByText('4821')).toBeTruthy()
    expect(within(code).getByText('7730')).toBeTruthy()
    expect(screen.getByRole('status').textContent).toBe(
      "Enter this in the extension's options. It works once, for 10 minutes."
    )
    expect(screen.getByRole('button', { name: 'Show a new code' })).toBeTruthy()
  })

  it('says which browser used the code when main pushes it', async () => {
    await renderSection(SHOWN)
    act(() =>
      push({
        code: null,
        lastCode: { outcome: 'used', browser: 'Chrome', at: NOW.toISOString() },
        pairings: [CHROME]
      })
    )
    await waitFor(() => expect(screen.queryByTestId('pairing-code')).toBeNull())
    expect(screen.getByRole('status').textContent).toBe('Used 1 Dec 2026 10:02 by Chrome')
    expect(screen.getByRole('listitem').textContent).toContain(
      'Paired 1 Dec 2026 10:02 · Last used 5 minutes ago'
    )
  })

  it('says why a code was withdrawn', async () => {
    await renderSection({ ...EMPTY, lastCode: { outcome: 'refused' } })
    expect(screen.getByRole('status').textContent).toBe(
      'Withdrawn after 5 wrong codes were entered in a browser.'
    )
  })

  it('takes the code down when its time is up', async () => {
    await renderSection(SHOWN)
    answer = EMPTY
    await act(() => vi.advanceTimersByTimeAsync(10 * 60_000 - 1_000))
    expect(screen.getByTestId('pairing-code')).toBeTruthy()
    await act(() => vi.advanceTimersByTimeAsync(2_000))
    await waitFor(() => expect(screen.queryByTestId('pairing-code')).toBeNull())
  })

  it('removes the browser whose button was pressed', async () => {
    const brave = { ...CHROME, id: 'pairing-2', browser: 'Brave' }
    remove.mockResolvedValueOnce({ ...EMPTY, pairings: [CHROME] })
    await renderSection({ ...EMPTY, pairings: [CHROME, brave] })
    fireEvent.click(screen.getByRole('button', { name: 'Remove Brave, paired 1 Dec 2026 10:02' }))

    await waitFor(() => expect(screen.getAllByRole('listitem')).toHaveLength(1))
    expect(remove).toHaveBeenCalledExactlyOnceWith('pairing-2')
    expect(screen.getByRole('listitem').textContent).toContain('Chrome')
  })
})
