// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import type { ReactNode } from 'react'
import { RelayCard } from '@renderer/components/sharing/RelayCard'
import { fakeBridge } from '../renderer/fakeBridge'
import { refusal } from './sharingFixtures'

const RELAY = 'https://use1-1.relay.n0.iroh-canary.iroh.link'

let setRelayUrl: ReturnType<typeof vi.fn>

function Wrapper({ children }: { children: ReactNode }) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  return <QueryClientProvider client={client}>{children}</QueryClientProvider>
}

beforeEach(() => {
  setRelayUrl = vi.fn(async () => undefined)
  fakeBridge({ sharing: { setRelayUrl } })
})

afterEach(cleanup)

describe('RelayCard', () => {
  it('shows the saved relay URL and saves a changed one on blur', async () => {
    render(<RelayCard relayUrl={RELAY} />, { wrapper: Wrapper })
    const input = screen.getByLabelText('Relay URL') as HTMLInputElement
    expect(input.value).toBe(RELAY)
    // The field keeps Input's control-colour edge; a caller's border colour would replace it.
    expect(input.className.split(/\s+/)).toContain('border-input')
    expect(input.className.split(/\s+/)).not.toContain('border-border-strong')
    expect(
      screen.getByText('Applies to every Shared Case on this computer, after a restart.')
    ).toBeTruthy()
    fireEvent.change(input, { target: { value: 'https://relay.example.test' } })
    fireEvent.blur(input)
    await waitFor(() => expect(setRelayUrl).toHaveBeenCalledWith('https://relay.example.test'))
  })

  it('saves on Enter and not when nothing changed', async () => {
    render(<RelayCard relayUrl="" />, { wrapper: Wrapper })
    const input = screen.getByLabelText('Relay URL') as HTMLInputElement
    expect(input.placeholder).toBe('n0’s public relays')
    fireEvent.blur(input)
    expect(setRelayUrl).not.toHaveBeenCalled()
    fireEvent.change(input, { target: { value: 'https://relay.example.test' } })
    fireEvent.keyDown(input, { key: 'Enter' })
    await waitFor(() => expect(setRelayUrl).toHaveBeenCalledTimes(1))
  })

  it('shows an invalid URL refusal under the field', async () => {
    setRelayUrl.mockRejectedValue(refusal('relay-url-invalid'))
    render(<RelayCard relayUrl="" />, { wrapper: Wrapper })
    const input = screen.getByLabelText('Relay URL')
    fireEvent.change(input, { target: { value: 'not a url' } })
    fireEvent.blur(input)
    expect((await screen.findByTestId('relay-error')).textContent).toBe(
      'The relay URL is not one this build can use.'
    )
  })

  it('carries the disclosure line verbatim and no Test button', () => {
    render(<RelayCard relayUrl={RELAY} />, { wrapper: Wrapper })
    expect(
      screen.getByText(
        'Carries the connection when members cannot connect directly. It sees which ' +
          'installations connect, when, and how much data passes, but not Case content, which ' +
          'is encrypted between members. Case files on this disk are not encrypted by Birdbrain.'
      )
    ).toBeTruthy()
    expect(screen.queryByRole('button', { name: 'Test' })).toBeNull()
  })
})
