// @vitest-environment jsdom
// #683: a read that failed is not an empty dashboard.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import type { Case } from '@shared/types'
import { Dashboard } from '@renderer/components/dashboard/Dashboard'
import { fakeBridge } from '../renderer/fakeBridge'
import { stubMatchMedia } from './matchMediaStub'

const navigate = vi.hoisted(() => vi.fn())
vi.mock('@tanstack/react-router', () => ({ useNavigate: () => navigate }))
vi.mock('@renderer/components/dashboard/HeroSection', () => ({ HeroSection: () => null }))
vi.mock('@renderer/components/dashboard/ExtensionBanner', () => ({ ExtensionBanner: () => null }))
vi.mock('@renderer/components/dashboard/DashboardFooter', () => ({ DashboardFooter: () => null }))

// Three cards and one Older Cases row.
const CASES: Case[] = Array.from({ length: 4 }, (_, index) => ({
  id: `case-${index}`,
  name: `Investigation ${index}`,
  description: '',
  isDemo: false,
  archived: false,
  createdAt: '2026-09-01T00:00:00Z',
  updatedAt: '2026-09-01T00:00:00Z'
}))
const COUNTS = { 'case-0': 7, 'case-1': 7, 'case-2': 7, 'case-3': 7 }

const list = vi.fn<() => Promise<Case[]>>()
const countsByCase = vi.fn<() => Promise<Record<string, number>>>()

function renderDashboard() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  render(
    <QueryClientProvider client={client}>
      <Dashboard />
    </QueryClientProvider>
  )
  return client
}

beforeEach(() => {
  stubMatchMedia()
  navigate.mockClear()
  list.mockReset().mockResolvedValue(CASES)
  countsByCase.mockReset().mockResolvedValue(COUNTS)
  fakeBridge({
    cases: { list, recentActivity: vi.fn(async () => []) },
    captures: { countsByCase }
  })
})
afterEach(cleanup)

describe('Dashboard when the cases read fails', () => {
  it('shows the failure and a Retry, not a count of 0 cases', async () => {
    list.mockRejectedValueOnce(new Error('database is locked'))
    renderDashboard()

    const failed = await screen.findByTestId('read-failed')
    expect(failed.textContent).toContain('Failed to load cases: database is locked')
    expect(screen.queryByText('0 cases')).toBeNull()

    fireEvent.click(within(failed).getByRole('button', { name: 'Retry' }))

    expect(await screen.findAllByTestId('case-card')).toHaveLength(3)
    expect(screen.getByText('4 cases')).toBeTruthy()
    expect(screen.queryByTestId('read-failed')).toBeNull()
  })

  it('keeps the New Case card usable', async () => {
    list.mockRejectedValue(new Error('database is locked'))
    renderDashboard()
    await screen.findByTestId('read-failed')

    fireEvent.click(screen.getByText('New Case'))

    expect(navigate).toHaveBeenCalledWith({ to: '/cases/new' })
  })

  it('claims no count while the read has not answered', () => {
    list.mockReturnValue(new Promise(() => {}))
    renderDashboard()

    expect(screen.queryByText('0 cases')).toBeNull()
    expect(screen.queryByTestId('read-failed')).toBeNull()
  })

  it('still says 0 cases after a read that returned none', async () => {
    list.mockResolvedValue([])
    renderDashboard()

    expect(await screen.findByText('0 cases')).toBeTruthy()
    expect(screen.queryByTestId('read-failed')).toBeNull()
  })

  it('keeps the cards when a refetch fails', async () => {
    const client = renderDashboard()
    await screen.findAllByTestId('case-card')

    list.mockRejectedValue(new Error('database is locked'))
    countsByCase.mockRejectedValue(new Error('database is locked'))
    await act(() => client.refetchQueries())

    expect(screen.getAllByTestId('case-card')).toHaveLength(3)
    expect(screen.getAllByText('7')).toHaveLength(4)
    expect(screen.queryByTestId('read-failed')).toBeNull()
  })
})

describe('Dashboard when only the capture counts read fails', () => {
  it('keeps every Case, prints no 0, and offers a Retry', async () => {
    countsByCase.mockRejectedValueOnce(new Error('disk I/O error'))
    renderDashboard()

    const failed = await screen.findByTestId('read-failed')
    expect(failed.textContent).toContain('Failed to load capture counts: disk I/O error')
    const cards = await screen.findAllByTestId('case-card')
    const row = screen.getByTestId('older-case-row')
    expect(cards).toHaveLength(3)
    for (const element of [...cards, row]) {
      expect(within(element).queryByText('0')).toBeNull()
      expect(within(element).getByLabelText('Not read')).toBeTruthy()
    }

    fireEvent.click(within(failed).getByRole('button', { name: 'Retry' }))

    expect(await screen.findAllByText('7')).toHaveLength(4)
    expect(screen.queryByTestId('read-failed')).toBeNull()
  })
})
