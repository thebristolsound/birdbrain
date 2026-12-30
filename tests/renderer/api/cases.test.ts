import { createElement, type ReactNode } from 'react'
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { act, renderHook } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { fakeBridge } from '../fakeBridge'
import {
  inspectCaseArchive,
  openEncryptedCaseArchive,
  recentActivityQueryOptions,
  useCasesMutations
} from '@renderer/lib/api/cases'
import { notify } from '@renderer/lib/notify'
import { useStatusStore } from '@renderer/stores/statusStore'
import { RECENT_ACTIVITY_LIMIT } from '@shared/constants'
import type { ArchiveExportResult } from '@shared/ipc'

describe('inspectCaseArchive', () => {
  it('returns null when the operator cancels the file dialog', async () => {
    const inspectArchive = vi.fn(async () => null)
    fakeBridge({ cases: { inspectArchive } })

    await expect(inspectCaseArchive()).resolves.toBeNull()
    expect(inspectArchive).toHaveBeenCalledOnce()
  })

  it('returns the verification report for a chosen archive', async () => {
    const report = { archivePath: '/a.bbcase', tampered: false }
    fakeBridge({ cases: { inspectArchive: vi.fn(async () => report) } })

    await expect(inspectCaseArchive()).resolves.toEqual(report)
  })
})

describe('an encrypted Case Archive (#418)', () => {
  const PASSPHRASE = '  brass anchor  tidal maple '

  it('opens with the passphrase as it was typed', async () => {
    const report = { archivePath: '/a.birdbrain.age' }
    const openEncryptedArchive = vi.fn(async () => report)
    fakeBridge({ cases: { openEncryptedArchive } })

    await expect(openEncryptedCaseArchive('/a.birdbrain.age', PASSPHRASE)).resolves.toBe(report)
    expect(openEncryptedArchive).toHaveBeenCalledExactlyOnceWith('/a.birdbrain.age', PASSPHRASE)
  })

  it('imports with the passphrase, which is not kept once the screen has gone', async () => {
    const importArchive = vi.fn(async () => ({ newCaseId: 'case-2' }))
    fakeBridge({ cases: { importArchive } })
    const client = new QueryClient()
    const { result, unmount } = renderHook(() => useCasesMutations().importArchive, {
      wrapper: ({ children }: { children: ReactNode }) =>
        createElement(QueryClientProvider, { client }, children)
    })

    await act(() =>
      result.current.mutateAsync({
        archivePath: '/a.birdbrain.age',
        overrideTamper: false,
        passphrase: PASSPHRASE
      })
    )
    expect(importArchive).toHaveBeenCalledExactlyOnceWith('/a.birdbrain.age', false, PASSPHRASE)

    unmount()
    await vi.waitFor(() => expect(client.getMutationCache().getAll()).toEqual([]))
  })
})

describe('an export with a passphrase (#418)', () => {
  const PASSPHRASE = '  brass anchor  tidal maple '

  function renderExport(client: QueryClient) {
    return renderHook(() => useCasesMutations().exportArchive, {
      wrapper: ({ children }: { children: ReactNode }) =>
        createElement(QueryClientProvider, { client }, children)
    })
  }

  // A closed dialog's export goes on, so its arguments can go only when it has ended.
  it('drops the passphrase soon after the export, for a screen that closed meanwhile', async () => {
    let finish!: (result: ArchiveExportResult) => void
    const exportArchive = vi.fn(
      () => new Promise<ArchiveExportResult>((resolve) => (finish = resolve))
    )
    fakeBridge({ cases: { exportArchive } })
    const client = new QueryClient()
    const { result, unmount } = renderExport(client)

    let ended!: Promise<unknown>
    act(() => {
      ended = result.current.mutateAsync({ caseId: 'case-1', passphrase: PASSPHRASE })
    })
    await vi.waitFor(() =>
      expect(exportArchive).toHaveBeenCalledExactlyOnceWith('case-1', PASSPHRASE)
    )
    unmount()
    finish({ canceled: false, filePath: '/a.birdbrain.age' })
    await ended

    await vi.waitFor(() => expect(client.getMutationCache().getAll()).toEqual([]), {
      timeout: 5000
    })
  })

  // The dialog stays open after a closed save box, and holds the passphrase itself until then.
  it('drops the passphrase once a screen that outlived the export closes', async () => {
    fakeBridge({ cases: { exportArchive: vi.fn(async () => ({ canceled: true })) } })
    const client = new QueryClient()
    const { result, unmount } = renderExport(client)
    await act(() => result.current.mutateAsync({ caseId: 'case-1', passphrase: PASSPHRASE }))

    unmount()

    await vi.waitFor(() => expect(client.getMutationCache().getAll()).toEqual([]), {
      timeout: 5000
    })
  })
})

describe('recentActivityQueryOptions', () => {
  it('keys on the limit and passes it to the bridge', async () => {
    const recentActivity = vi.fn(async () => [])
    fakeBridge({ cases: { recentActivity } })

    const options = recentActivityQueryOptions(3)
    expect(options.queryKey).toEqual(['cases', 'recentActivity', 3])

    await options.queryFn?.({} as never)
    expect(recentActivity).toHaveBeenCalledWith(3)
  })

  it('defaults to the dashboard page size and always refetches on mount', async () => {
    const recentActivity = vi.fn(async () => [])
    fakeBridge({ cases: { recentActivity } })

    const options = recentActivityQueryOptions()
    expect(options.queryKey).toEqual(['cases', 'recentActivity', RECENT_ACTIVITY_LIMIT])
    // A cached-but-stale feed would hide the capture the operator just took.
    expect(options.refetchOnMount).toBe('always')

    await options.queryFn?.({} as never)
    expect(recentActivity).toHaveBeenCalledWith(RECENT_ACTIVITY_LIMIT)
  })
})

// #2124: the status control counts the failures of ended Batches until its popover is opened.
describe('the failures of a deleted Case', () => {
  const kept = { b: { caseId: 'case-b', count: 1 } }
  const both = { a: { caseId: 'case-a', count: 3 }, ...kept }
  const failures = () => useStatusStore.getState().newFailures

  function mutations(cases: Record<string, unknown>) {
    fakeBridge({ cases })
    const client = new QueryClient()
    return renderHook(() => useCasesMutations(), {
      wrapper: ({ children }: { children: ReactNode }) =>
        createElement(QueryClientProvider, { client }, children)
    }).result.current
  }

  beforeEach(() => useStatusStore.setState({ newFailures: both }))

  it('leave the count with the Case, also when its files could not be removed', async () => {
    vi.spyOn(notify, 'error').mockImplementation(() => {})
    const deleting = mutations({ delete: vi.fn(async () => {}) })
    await act(() => deleting.remove.mutateAsync('case-a'))
    expect(failures()).toEqual(kept)

    useStatusStore.setState({ newFailures: both })
    const left = Object.assign(new Error('files left'), { code: 'CASE_FILES_LEFT' })
    const failing = mutations({ delete: vi.fn(async () => Promise.reject(left)) })
    await act(() => failing.remove.mutateAsync('case-a').catch(() => {}))
    expect(failures()).toEqual(kept)

    useStatusStore.setState({ newFailures: both })
    const demo = mutations({ deleteDemo: vi.fn(async () => true) })
    await act(() => demo.removeDemo.mutateAsync('case-a'))
    expect(failures()).toEqual(kept)
  })

  it('stay when the delete was refused', async () => {
    vi.spyOn(notify, 'error').mockImplementation(() => {})
    const refused = mutations({ delete: vi.fn(async () => Promise.reject(new Error('busy'))) })
    await act(() => refused.remove.mutateAsync('case-a').catch(() => {}))
    expect(failures()).toEqual(both)
  })
})
