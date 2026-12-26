// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { Dashboard } from '@renderer/components/dashboard/Dashboard'
import { fakeBridge } from '../renderer/fakeBridge'
import { stubMatchMedia } from './matchMediaStub'

const MESSAGE = 'Not a valid Birdbrain archive: missing package.json'

vi.mock('@tanstack/react-router', () => ({ useNavigate: () => vi.fn() }))
vi.mock('@renderer/lib/api/cases', () => ({
  casesQueryOptions: { queryKey: ['cases'], queryFn: async () => [] },
  useCasesMutations: () => ({ update: { mutateAsync: vi.fn() }, remove: { mutateAsync: vi.fn() } }),
  inspectCaseArchive: async () => {
    throw new Error(MESSAGE)
  }
}))
vi.mock('@renderer/lib/api/captures', () => ({
  captureCountsQueryOptions: { queryKey: ['captureCounts'], queryFn: async () => ({}) }
}))
// The other sections read their own data; this test is about the import error strip only.
vi.mock('@renderer/components/dashboard/RecentCases', () => ({ RecentCases: () => null }))
vi.mock('@renderer/components/dashboard/RecentActivityFeed', () => ({
  RecentActivityFeed: () => null
}))
vi.mock('@renderer/components/dashboard/DashboardFooter', () => ({ DashboardFooter: () => null }))

beforeEach(() => {
  stubMatchMedia()
  fakeBridge()
})
afterEach(cleanup)

it('announces a failed archive pick as an alert', async () => {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  render(
    <QueryClientProvider client={client}>
      <Dashboard />
    </QueryClientProvider>
  )
  expect(screen.queryByRole('alert')).toBeNull()

  fireEvent.click(screen.getByTestId('import-case-btn'))

  expect((await screen.findByText(MESSAGE)).textContent).toBe(MESSAGE)
  expect(screen.getByRole('alert').textContent).toBe(MESSAGE)
})
