// @vitest-environment jsdom
// #683: the index route once swapped the Dashboard for "Loading..." whenever the Cases were being
// read. Mounting the Dashboard reads a failed list again, so a failure unmounted it, mounted it
// and read again without end, and the failed state never stayed on screen.
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { createMemoryHistory, createRouter, RouterProvider } from '@tanstack/react-router'
import { fakeBridge } from '../renderer/fakeBridge'
import { stubMatchMedia } from './matchMediaStub'

// The page is under test, not the chrome the root route draws around it.
vi.mock('@renderer/hooks/useSessionRestore', () => ({
  useSessionRestore: () => ({ restoring: false })
}))
vi.mock('@renderer/components/layout/TopBar', () => ({ TopBar: () => null }))
vi.mock('@renderer/components/layout/CommandPalette', () => ({ CommandPalette: () => null }))
vi.mock('@renderer/components/onboarding/OnboardingTour', () => ({ OnboardingTour: () => null }))
vi.mock('@renderer/components/onboarding/ShareCoachMark', () => ({ ShareCoachMark: () => null }))
vi.mock('@renderer/components/launchedBrowser/StartDialog', () => ({ StartDialog: () => null }))
vi.mock('@renderer/components/launchedBrowser/StopSessionDialog', () => ({
  StopSessionDialog: () => null
}))
vi.mock('@renderer/components/launchedBrowser/TabPicker', () => ({ TabPicker: () => null }))
vi.mock('@renderer/components/diagnostics/CrashRecoveryPrompt', () => ({
  CrashRecoveryPrompt: () => null
}))
vi.mock('@renderer/components/status/VpnWarningDialog', () => ({ VpnWarningDialog: () => null }))
vi.mock('@tanstack/router-devtools', () => ({ TanStackRouterDevtools: () => null }))
vi.mock('@tanstack/react-query-devtools', () => ({ ReactQueryDevtools: () => null }))

import { routeTree } from '@renderer/routes/__root'

beforeEach(() => stubMatchMedia())
afterEach(cleanup)

it('keeps the failed Cases read on the dashboard, and after a Retry that fails too', async () => {
  const list = vi.fn(async () => {
    throw new Error('database is locked')
  })
  fakeBridge({ cases: { list }, captures: { countsByCase: vi.fn(async () => ({})) } })
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  const router = createRouter({
    routeTree,
    history: createMemoryHistory({ initialEntries: ['/'] })
  })
  render(
    <QueryClientProvider client={client}>
      <RouterProvider router={router} />
    </QueryClientProvider>
  )
  const settle = () => act(() => new Promise<void>((resolve) => setTimeout(resolve, 100)))

  await screen.findByTestId('dashboard')
  await settle()
  expect(screen.getByTestId('read-failed').textContent).toContain('Failed to load cases')
  const reads = list.mock.calls.length
  await settle()
  expect(list).toHaveBeenCalledTimes(reads)

  fireEvent.click(screen.getByRole('button', { name: 'Retry' }))
  await settle()
  expect(list).toHaveBeenCalledTimes(reads + 1)
  expect(screen.getByTestId('read-failed')).toBeTruthy()
})

// The start dialog's "Open Settings" navigates here while Settings is open on another tab.
it('moves an open Settings to the Capture tab for `section=capture`, and drops the section', async () => {
  const settings = { captureScreenshots: true, ignoredUrlPatterns: [] }
  const identity = { operatorName: 'Operator One', operatorRole: '', operatorOrganization: '' }
  fakeBridge({
    settings: {
      get: vi.fn(async () => settings),
      update: vi.fn(async () => settings),
      getIdentity: vi.fn(async () => identity)
    },
    launchedBrowser: { list: vi.fn(async () => []), chosenRefusal: vi.fn(async () => null) }
  })
  const router = createRouter({
    routeTree,
    history: createMemoryHistory({ initialEntries: ['/settings?section=operator'] })
  })
  render(
    <QueryClientProvider
      client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}
    >
      <RouterProvider router={router} />
    </QueryClientProvider>
  )
  await screen.findByRole('tab', { name: 'Operator', selected: true })
  await waitFor(() => expect(router.state.location.search).toEqual({}))
  await act(() => router.navigate({ to: '/settings', search: { section: 'capture' } }))
  await screen.findByRole('tab', { name: 'Capture', selected: true })
  await waitFor(() => expect(router.state.location.search).toEqual({}))
})
