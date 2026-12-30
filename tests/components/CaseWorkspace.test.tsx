// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { render, cleanup, act, waitFor, screen, fireEvent } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import type { ReactNode } from 'react'
import { fakeBridge } from '../renderer/fakeBridge'
import { CaseWorkspace } from '@renderer/components/dashboard/cases/CaseWorkspace'
import { takeOpenedHere } from '@renderer/lib/api/session'
import { useAppStore } from '@renderer/stores/appStore'

let currentCaseId = 'case-1'

vi.mock('@tanstack/react-router', () => ({
  useParams: () => ({ caseId: currentCaseId }),
  useSearch: () => ({}),
  useMatchRoute: () => () => false,
  Outlet: () => null
}))

// The dock measures its width with ResizeObserver, which jsdom lacks, and has its own tests.
vi.mock('@renderer/components/launchedBrowser/CaptureSessionDock', () => ({
  CaptureSessionDock: ({ children }: { children: ReactNode }) => <>{children}</>
}))

const store = () => useAppStore.getState()

function renderWorkspace() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  const tree = () => (
    <QueryClientProvider client={client}>
      <CaseWorkspace />
    </QueryClientProvider>
  )
  const { rerender } = render(tree())
  return { rerender: () => rerender(tree()) }
}

beforeEach(() => {
  currentCaseId = 'case-1'
  store().clearTagFilters()
  store().clearSelectorFilters()
  fakeBridge({
    cases: {
      list: vi.fn(async () => []),
      ensureSearchFields: vi.fn(async () => ({ indexed: 0, noSource: 0, failed: 0 }))
    },
    session: { activateCase: vi.fn(async () => ({ sessionActive: false, activeCaseId: null })) },
    settings: { update: vi.fn(async () => ({})) },
    selectors: { matchingCaptures: vi.fn(async () => []) },
    tags: { capturesWithAnyTag: vi.fn(async () => []), list: vi.fn(async () => []) }
  })
})

afterEach(() => {
  cleanup()
  vi.clearAllMocks()
})

// Tags are app-global, but a tag filter is per-case UI state: carrying one
// across would narrow the new case by a tag picked while looking at another.
describe('CaseWorkspace per-case reset (#918)', () => {
  it('clears the tag filter alongside the selector filter on a case switch', async () => {
    const { rerender } = renderWorkspace()

    act(() => {
      store().addTagFilter('t1')
      store().setTagFilteredCaptureIds(['c1'])
      store().addSelectorFilter('s1')
    })
    expect(store().activeTagFilters).toEqual(['t1'])

    currentCaseId = 'case-2'
    rerender()

    await waitFor(() => expect(store().activeTagFilters).toEqual([]))
    expect(store().tagFilteredCaptureIds).toBeNull()
    expect(store().activeSelectorFilters).toEqual([])
  })

  // #1735. Back retraces link clicks within one Case only.
  it('clears the link trail on a case switch', async () => {
    const { rerender } = renderWorkspace()

    act(() => {
      store().selectCapture('a')
      store().followCaptureLink('b')
    })
    expect(store().captureTrail).toEqual(['a'])

    currentCaseId = 'case-2'
    rerender()

    await waitFor(() => expect(store().captureTrail).toEqual([]))
  })
})

// Case search field records (docs/plans/2026-10-09-case-retrieval-first-slice.md, D5):
// the workspace asks for them on open, so session activation stays as it was.
describe('CaseWorkspace field records', () => {
  it('builds the Case search field records when a Case opens, and again on a switch', async () => {
    const ensureSearchFields = vi.mocked(window.birdbrain.cases.ensureSearchFields)
    const { rerender } = renderWorkspace()
    await waitFor(() => expect(ensureSearchFields).toHaveBeenCalledWith('case-1'))

    currentCaseId = 'case-2'
    rerender()

    await waitFor(() => expect(ensureSearchFields).toHaveBeenCalledWith('case-2'))
    expect(ensureSearchFields).toHaveBeenCalledTimes(2)
  })
})

// useServerStatus reads this, so that main's push for the activation does not reopen the Case.
describe('CaseWorkspace activation', () => {
  it('counts its Case as opened here', async () => {
    const activate = vi.mocked(window.birdbrain.session.activateCase)
    activate.mockResolvedValue({ sessionActive: false, activeCaseId: 'case-5', captureCount: 0 })
    currentCaseId = 'case-5'
    renderWorkspace()

    await waitFor(() => expect(activate).toHaveBeenCalledExactlyOnceWith('case-5'))
    expect(takeOpenedHere('case-5')).toBe(true)
    expect(takeOpenedHere('case-5')).toBe(false)
  })
})

describe('CaseWorkspace when the cases read fails (#683)', () => {
  const CASE = {
    id: 'case-1',
    name: 'Nightjar',
    isDemo: false,
    archived: false,
    createdAt: '2026-08-01T00:00:00.000Z',
    updatedAt: '2026-08-01T00:00:00.000Z'
  }

  it('shows the failure and a Retry instead of a blank screen', async () => {
    vi.mocked(window.birdbrain.cases.list)
      .mockResolvedValue([CASE])
      .mockRejectedValueOnce(new Error('database is locked'))
    renderWorkspace()

    expect((await screen.findByTestId('read-failed')).textContent).toContain(
      'Failed to load the case: database is locked'
    )

    fireEvent.click(screen.getByRole('button', { name: 'Retry' }))

    expect(await screen.findByTestId('case-workspace')).toBeTruthy()
    expect(screen.queryByTestId('read-failed')).toBeNull()
  })
})
