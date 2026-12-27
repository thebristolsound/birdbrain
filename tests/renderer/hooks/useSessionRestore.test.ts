// @vitest-environment happy-dom
import { createElement, type ReactNode } from 'react'
import { describe, it, expect, beforeEach, vi } from 'vitest'
import { renderHook, waitFor } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import type { DeepLinkTarget } from '@shared/ipc'
import { fakeBridge } from '../fakeBridge'

const { navigate } = vi.hoisted(() => ({ navigate: vi.fn(async () => {}) }))
vi.mock('@tanstack/react-router', () => ({ useNavigate: () => navigate }))

import { resolveStartRoute, useSessionRestore } from '@renderer/hooks/useSessionRestore'
import { useAppStore } from '@renderer/stores/appStore'

describe('resolveStartRoute', () => {
  it('returns onboarding route when no cases exist', () => {
    const result = resolveStartRoute({
      lastActiveCaseId: null,
      lastActiveSection: 'captures',
      cases: []
    })
    expect(result).toEqual({ to: '/' })
  })

  it('returns last active case + section when case exists', () => {
    const result = resolveStartRoute({
      lastActiveCaseId: 'case-1',
      lastActiveSection: 'notes',
      cases: [{ id: 'case-1' }]
    })
    expect(result).toEqual({
      to: '/cases/$caseId/notes',
      params: { caseId: 'case-1' }
    })
  })

  it('returns captures as default section', () => {
    const result = resolveStartRoute({
      lastActiveCaseId: 'case-1',
      lastActiveSection: 'captures',
      cases: [{ id: 'case-1' }]
    })
    expect(result).toEqual({
      to: '/cases/$caseId/captures',
      params: { caseId: 'case-1' }
    })
  })

  it('falls back to first case when lastActiveCaseId no longer exists', () => {
    const result = resolveStartRoute({
      lastActiveCaseId: 'deleted-case',
      lastActiveSection: 'captures',
      cases: [{ id: 'case-2' }]
    })
    expect(result).toEqual({
      to: '/cases/$caseId/captures',
      params: { caseId: 'case-2' }
    })
  })

  it('falls back to first case when lastActiveCaseId is null', () => {
    const result = resolveStartRoute({
      lastActiveCaseId: null,
      lastActiveSection: 'captures',
      cases: [{ id: 'case-2' }]
    })
    expect(result).toEqual({
      to: '/cases/$caseId/captures',
      params: { caseId: 'case-2' }
    })
  })

  it('handles settings section by routing to /settings', () => {
    const result = resolveStartRoute({
      lastActiveCaseId: 'case-1',
      lastActiveSection: 'settings',
      cases: [{ id: 'case-1' }]
    })
    expect(result).toEqual({ to: '/settings' })
  })

  it('handles data section by routing to /cases/$caseId/data', () => {
    const result = resolveStartRoute({
      lastActiveCaseId: 'case-1',
      lastActiveSection: 'data',
      cases: [{ id: 'case-1' }]
    })
    expect(result).toEqual({
      to: '/cases/$caseId/data',
      params: { caseId: 'case-1' }
    })
  })

  it('routes the signals section to /cases/$caseId/signals', () => {
    const result = resolveStartRoute({
      lastActiveCaseId: 'case-1',
      lastActiveSection: 'signals',
      cases: [{ id: 'case-1' }]
    })
    expect(result).toEqual({
      to: '/cases/$caseId/signals',
      params: { caseId: 'case-1' }
    })
  })

  // #400/#700 removed both routes. A settings file written by an earlier
  // release still names them, and landing such an operator on Captures would
  // read as the app forgetting where they were rather than as a screen moving.
  it.each(['selectors', 'tags'] as const)(
    'sends a stored %s section to the screen that replaced it',
    (section) => {
      const result = resolveStartRoute({
        lastActiveCaseId: 'case-1',
        lastActiveSection: section,
        cases: [{ id: 'case-1' }]
      })
      expect(result).toEqual({
        to: '/cases/$caseId/signals',
        params: { caseId: 'case-1' }
      })
    }
  )
})

// A deep link that opened the window, or arrived while it loaded, waits in the main process. The
// restored start route used to be opened after it, over it (#650).
describe('useSessionRestore and a waiting deep link', () => {
  const list = vi.fn(async () => [{ id: 'case-1' }])
  const getSettings = vi.fn(async () => ({
    lastActiveCaseId: 'case-1',
    lastActiveSection: 'notes'
  }))
  const takeDeepLink = vi.fn<() => Promise<DeepLinkTarget | null>>()

  async function restore(): Promise<void> {
    fakeBridge({ cases: { list }, settings: { get: getSettings }, app: { takeDeepLink } })
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    const wrapper = ({ children }: { children: ReactNode }) =>
      createElement(QueryClientProvider, { client }, children)
    const { result } = renderHook(() => useSessionRestore(), { wrapper })
    await waitFor(() => expect(result.current.restoring).toBe(false))
  }

  beforeEach(() => {
    vi.clearAllMocks()
    takeDeepLink.mockResolvedValue(null)
    useAppStore.getState().setSelectedCaptureId(null)
  })

  it('opens the deep link in place of the restored start route', async () => {
    takeDeepLink.mockResolvedValue('settings')
    await restore()
    expect(navigate.mock.calls).toEqual([[{ to: '/settings' }]])
  })

  it('opens and selects the capture a deep link names', async () => {
    takeDeepLink.mockResolvedValue({ caseId: 'case-4', captureId: 'cap-9' })
    await restore()
    expect(navigate.mock.calls).toEqual([
      [
        {
          to: '/cases/$caseId/captures',
          params: { caseId: 'case-4' },
          search: { captureId: 'cap-9' }
        }
      ]
    ])
    expect(useAppStore.getState().selectedCaptureId).toBe('cap-9')
  })

  it('restores the start route when no deep link waits', async () => {
    await restore()
    expect(navigate.mock.calls).toEqual([
      [{ to: '/cases/$caseId/notes', params: { caseId: 'case-1' } }]
    ])
  })

  // Main sends links to the window from the answer on, so one that lands while the settings are
  // still being read would be opened first and the start route after it.
  it('asks for the deep link only once it is about to navigate', async () => {
    await restore()
    expect(takeDeepLink.mock.invocationCallOrder[0]).toBeGreaterThan(
      getSettings.mock.invocationCallOrder[0]
    )
    expect(takeDeepLink).toHaveBeenCalledTimes(1)
  })

  // Main holds every link until it is asked, so a failed read must not keep the question back.
  it.each([
    ['cases', list],
    ['settings', getSettings]
  ])('opens the deep link when the %s cannot be read', async (_name, read) => {
    read.mockRejectedValueOnce(new Error('unreadable'))
    takeDeepLink.mockResolvedValue('settings')
    await restore()
    expect(navigate.mock.calls).toEqual([[{ to: '/settings' }]])
  })
})
