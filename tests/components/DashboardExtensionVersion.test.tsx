// @vitest-environment jsdom
// #631: the dashboard hands the versions from the extension's connection event to its card, so
// the advice reaches the dashboard and not only the card rendered alone.
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { cleanup, render, screen } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { Dashboard } from '@renderer/components/dashboard/Dashboard'
import { useAppStore } from '@renderer/stores/appStore'
import { fakeBridge } from '../renderer/fakeBridge'
import { stubMatchMedia } from './matchMediaStub'

vi.mock('@tanstack/react-router', () => ({ useNavigate: () => vi.fn() }))
vi.mock('@renderer/lib/api/cases', () => ({
  casesQueryOptions: { queryKey: ['cases'], queryFn: async () => [] },
  useCasesMutations: () => ({ update: { mutateAsync: vi.fn() }, remove: { mutateAsync: vi.fn() } })
}))
vi.mock('@renderer/lib/api/captures', () => ({
  captureCountsQueryOptions: { queryKey: ['captureCounts'], queryFn: async () => ({}) }
}))
// The other sections read their own data; this test is about the card only.
vi.mock('@renderer/components/dashboard/cases/useCaseArchiveImport', () => ({
  useCaseArchiveImport: () => ({ report: null, error: null, start: vi.fn(), close: vi.fn() })
}))
vi.mock('@renderer/components/dashboard/HeroSection', () => ({ HeroSection: () => null }))
vi.mock('@renderer/components/dashboard/RecentCases', () => ({ RecentCases: () => null }))
vi.mock('@renderer/components/dashboard/RecentActivityFeed', () => ({
  RecentActivityFeed: () => null
}))
vi.mock('@renderer/components/dashboard/DashboardFooter', () => ({ DashboardFooter: () => null }))

beforeEach(() => {
  stubMatchMedia()
  fakeBridge()
})
afterEach(() => {
  cleanup()
  useAppStore.setState({ connectedToExtension: false, extensionVersions: null })
})

function renderDashboard() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  render(
    <QueryClientProvider client={client}>
      <Dashboard />
    </QueryClientProvider>
  )
}

it('shows the advice on the dashboard when the connected extension reports another version', () => {
  useAppStore
    .getState()
    .setExtensionConnection({ connected: true, version: '0.9.2', appVersion: '0.9.4' })
  renderDashboard()
  expect(screen.getByTestId('extension-version-advice').textContent).toContain(
    'Extension 0.9.2 · this app 0.9.4'
  )
})

it('shows no advice on the dashboard when the versions match', () => {
  useAppStore
    .getState()
    .setExtensionConnection({ connected: true, version: '0.9.4', appVersion: '0.9.4' })
  renderDashboard()
  expect(screen.getByText('Browser Extension Connected')).toBeTruthy()
  expect(screen.queryByTestId('extension-version-advice')).toBeNull()
})
