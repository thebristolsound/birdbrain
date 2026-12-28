// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from 'vitest'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import type { ReactNode } from 'react'
import type { SharingMembers, SharingSyncOutcome, SyncState } from '@shared/types'
import { SyncCard } from '@renderer/components/sharing/SyncCard'
import { syncPillModel } from '@renderer/components/sharing/memberModel'
import { fakeBridge } from '../renderer/fakeBridge'
import { AR, CASE_ID, MERGE_31, members, peer, refusal, snapshot, sync } from './sharingFixtures'

const NOW = new Date('2026-09-19T14:05:00.000Z').getTime()

let syncNow: ReturnType<typeof vi.fn>
let onError: Mock<(error: unknown) => void>
let onOutcome: Mock<(outcomes: SharingSyncOutcome[]) => void>

const SYNCED_AT = '2026-09-19T14:02:11.000Z'

function headline() {
  return screen.getByTestId('sync-headline').textContent
}

function renderCard(
  state: SyncState | undefined,
  withSnapshot: boolean | ReturnType<typeof snapshot> = false,
  attemptMessage?: string,
  roster: SharingMembers = members()
) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  function Wrapper({ children }: { children: ReactNode }) {
    return <QueryClientProvider client={client}>{children}</QueryClientProvider>
  }
  return render(
    <SyncCard
      caseId={CASE_ID}
      members={roster}
      syncState={state}
      snapshot={withSnapshot === true ? snapshot() : withSnapshot || undefined}
      nowMs={NOW}
      attemptMessage={attemptMessage}
      onError={onError}
      onOutcome={onOutcome}
    />,
    { wrapper: Wrapper }
  )
}

beforeEach(() => {
  syncNow = vi.fn(async () => [])
  onError = vi.fn()
  onOutcome = vi.fn()
  fakeBridge({ sharing: { syncNow } })
})

afterEach(cleanup)

describe('SyncCard', () => {
  it('shows the spinner line and disables Sync now while a round runs', () => {
    renderCard(
      sync({
        phase: 'syncing',
        peersReachable: 2,
        peers: [peer('inst-nk', { reachable: true }), peer('inst-mb', { reachable: true })]
      })
    )
    expect(screen.getByTestId('sync-spinner')).toBeTruthy()
    expect(screen.getByText('Syncing with N. Kowalski, M. Brandt')).toBeTruthy()
    expect(screen.getByText('2 of 3 other members connected')).toBeTruthy()
    expect(screen.getByRole('progressbar')).toBeTruthy()
    const button = screen.getByRole('button', { name: 'Sync now' })
    expect(button.hasAttribute('disabled')).toBe(true)
  })

  it('reads Synced when idle and runs a round from Sync now', async () => {
    renderCard(sync({ lastSuccessAt: SYNCED_AT }))
    expect(screen.getByText('Synced · 1 of 3 other members connected')).toBeTruthy()
    expect(screen.queryByTestId('sync-spinner')).toBeNull()
    const button = screen.getByRole('button', { name: 'Sync now' })
    expect(button.hasAttribute('disabled')).toBe(false)
    fireEvent.click(button)
    await waitFor(() => expect(syncNow).toHaveBeenCalledWith(CASE_ID))
    await waitFor(() => expect(onOutcome).toHaveBeenCalled())
  })

  it('counts a single other member in the singular', () => {
    renderCard(sync({ lastSuccessAt: SYNCED_AT, peersReachable: 1, peersTotal: 1 }))
    expect(headline()).toBe('Synced · 1 of 1 other member connected')
  })

  it.each([
    ['Not synced yet', sync()],
    ['Not synced yet', sync({ peersReachable: 0 })],
    ['No other member reached', sync({ lastSuccessAt: SYNCED_AT, peersReachable: 0 })]
  ])('reads %s, as the Case menu does', (label, state) => {
    renderCard(state)
    expect(headline()).toBe(label)
    expect(syncPillModel(state)?.title).toBe(label)
  })

  it('begins with Synced where the Case menu does', () => {
    const state = sync({ lastSuccessAt: SYNCED_AT })
    renderCard(state)
    expect(headline()).toMatch(/^Synced · /)
    expect(syncPillModel(state)?.title).toMatch(/^Synced · /)
  })

  it('never reads Synced with no other member on the roster', () => {
    const alone = { peersReachable: 0, peersTotal: 0, peers: [] }
    const roster = members({ members: [AR] })
    renderCard(sync(alone), false, undefined, roster)
    expect(headline()).toBe('Not synced yet')
    cleanup()
    renderCard(sync({ ...alone, lastSuccessAt: SYNCED_AT }), false, undefined, roster)
    expect(headline()).toBe('No other member reached')
  })

  it('reads the pill label in danger when the last round failed', () => {
    renderCard(sync({ phase: 'error', lastError: { kind: 'relay', at: '2026-09-19T14:00:00Z' } }))
    const line = screen.getByText('Sync failed · relay')
    expect(line.className).toContain('text-danger-fg')
  })

  it('names a newer-version pause as paused, not failed', () => {
    renderCard(
      sync({
        phase: 'error',
        lastError: { kind: 'newer-version', at: '2026-09-19T14:00:00Z', installationId: 'inst-si' }
      })
    )
    expect(screen.getByText('Sync paused · newer version')).toBeTruthy()
  })

  it.each([undefined, 'Sync incomplete · 0 of 2 members synced without errors'])(
    'keeps an idle peer pause visible with attempt summary %s',
    (attemptMessage) => {
      renderCard(
        sync({
          phase: 'idle',
          lastSuccessAt: '2026-09-19T14:04:00Z',
          peers: [
            peer('inst-nk', { reachable: true }),
            peer('inst-mb'),
            peer('inst-si', { pausedAtIndex: 0 })
          ]
        }),
        false,
        attemptMessage
      )
      const headline = screen.getByTestId('sync-headline')
      expect(headline.textContent).toBe('Sync paused · newer version')
      expect(headline.firstElementChild?.className).toContain('text-danger-fg')
    }
  )

  it.each(['relay', 'newer-version'] as const)(
    'keeps a current %s status above a retained attempt summary',
    (kind) => {
      const message = 'Sync incomplete · 0 of 2 members synced without errors'
      renderCard(
        sync({
          phase: 'error',
          lastError: { kind, at: '2026-09-19T14:03:00Z', installationId: 'inst-si' }
        }),
        false,
        message
      )
      expect(screen.getByTestId('sync-headline').textContent).toBe(
        kind === 'relay' ? 'Sync failed · relay' : 'Sync paused · newer version'
      )
    }
  )

  it('shows an attempt result when the sync-state query is unavailable', () => {
    const message = 'Sync incomplete · 0 of 2 members synced without errors'
    renderCard(undefined, false, message)
    expect(screen.getByTestId('sync-headline').textContent).toBe(message)
  })

  it('footers the last completed sync and the latest merge from the chain', () => {
    renderCard(sync({ lastSuccessAt: '2026-09-19T14:02:11.000Z' }), true)
    expect(screen.getByTestId('sync-footer').textContent).toBe(
      'Last completed sync today 14:02. Last received 4 entries from NK at 14:02 · Manifest entry merge #0031'
    )
  })

  it.each([
    ['2026-09-18T13:52:00.000Z', 1, 'Last received 1 entry from NK yesterday at 13:52'],
    ['2026-09-02T08:11:19.000Z', 4, 'Last received 4 entries from NK at 2026-09-02 08:11']
  ])('dates a merge of %s with %i received', (timestamp, entriesReceived, text) => {
    const heads = [{ ...MERGE_31.heads[0], entriesReceived }]
    renderCard(sync(), snapshot([{ ...MERGE_31, timestamp, heads }]))
    expect(screen.getByTestId('sync-footer').textContent).toBe(
      `${text} · Manifest entry merge #0031`
    )
  })

  it('drops the footer clauses it has no source for', () => {
    renderCard(sync(), true)
    expect(screen.getByTestId('sync-footer').textContent).toBe(
      'Last received 4 entries from NK at 14:02 · Manifest entry merge #0031'
    )
    cleanup()
    renderCard(sync({ lastSuccessAt: SYNCED_AT }))
    expect(screen.getByTestId('sync-footer').textContent).toBe('Last completed sync today 14:02')
    cleanup()
    renderCard(sync())
    expect(screen.queryByTestId('sync-footer')).toBeNull()
  })

  it('reports a relay-unreachable refusal to the tab', async () => {
    syncNow.mockRejectedValue(refusal('relay-unreachable'))
    renderCard(sync())
    fireEvent.click(screen.getByRole('button', { name: 'Sync now' }))
    await waitFor(() =>
      expect(onError).toHaveBeenCalledWith(
        expect.objectContaining({ message: expect.stringContaining('relay-unreachable') })
      )
    )
    expect(onOutcome).not.toHaveBeenCalled()
  })
})
