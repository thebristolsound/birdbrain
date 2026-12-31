// @vitest-environment jsdom
import { describe, it, expect, vi, afterEach } from 'vitest'
import { renderHook, waitFor, cleanup } from '@testing-library/react'
import {
  focusManager,
  onlineManager,
  QueryClient,
  QueryClientProvider,
  QueryObserver
} from '@tanstack/react-query'
import { createElement, type ReactNode } from 'react'
import { fakeBridge } from '../fakeBridge'
import {
  exhibitInventoryQueryOptions,
  exhibitToolReportQueryOptions,
  manifestSnapshotQueryOptions,
  useExhibitsMutations
} from '@renderer/lib/api/exhibits'
import { queryKeys } from '@renderer/lib/api/keys'

afterEach(() => cleanup())

describe('exhibit query options', () => {
  it('read the inventory and the snapshot through the bridge, keyed per case', async () => {
    const inventory = vi.fn(async () => ({ caseId: 'case1', rows: [] }))
    const snapshot = vi.fn(async () => ({
      caseId: 'case1',
      entries: [],
      chain: { valid: true },
      signers: [],
      head: null
    }))
    fakeBridge({ exhibits: { inventory }, manifest: { snapshot } })

    const inv = exhibitInventoryQueryOptions('case1')
    expect(inv.queryKey).toEqual(queryKeys.exhibitInventory('case1'))
    await expect((inv.queryFn as () => Promise<unknown>)()).resolves.toEqual({
      caseId: 'case1',
      rows: []
    })
    expect(inventory).toHaveBeenCalledWith('case1')

    const snap = manifestSnapshotQueryOptions('case1')
    expect(snap.queryKey).toEqual(queryKeys.manifestSnapshot('case1'))
    await (snap.queryFn as () => Promise<unknown>)()
    expect(snapshot).toHaveBeenCalledWith('case1')
  })

  it('are disabled without a case id', () => {
    expect(exhibitInventoryQueryOptions('').enabled).toBe(false)
    expect(manifestSnapshotQueryOptions('').enabled).toBe(false)
  })
})

describe('useExhibitsMutations', () => {
  it('verify writes the result into the per-Exhibit slot and invalidates captures and inventory', async () => {
    const result = { exhibitId: 'ex1', caseId: 'case1', kind: 'capture', status: 'verified' }
    const verify = vi.fn(async () => result)
    fakeBridge({ exhibits: { verify } })
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    const invalidate = vi.spyOn(client, 'invalidateQueries')
    const wrapper = ({ children }: { children: ReactNode }) =>
      createElement(QueryClientProvider, { client }, children)

    const { result: hook } = renderHook(() => useExhibitsMutations('case1'), { wrapper })
    hook.current.verify.mutate('ex1')

    await waitFor(() => expect(verify).toHaveBeenCalledWith('case1', 'ex1'))
    await waitFor(() =>
      expect(client.getQueryData(queryKeys.exhibitVerification('case1', 'ex1'))).toEqual(result)
    )
    expect(invalidate).toHaveBeenCalledWith({ queryKey: queryKeys.captures('case1') })
    expect(invalidate).toHaveBeenCalledWith({ queryKey: queryKeys.exhibitInventory('case1') })
  })

  it('recording a report reads its tab, the inventory and the Manifest again, also after a failure', async () => {
    const recordToolReport = vi
      .fn()
      .mockResolvedValueOnce({ status: 'unrecorded', reason: 'already-recorded' })
      .mockRejectedValueOnce(new Error('lost'))
    fakeBridge({ exhibits: { recordToolReport } })
    const client = new QueryClient()
    const keys = [
      queryKeys.exhibitToolReport('case1', 'ex1'),
      queryKeys.exhibitInventory('case1'),
      queryKeys.manifestSnapshot('case1')
    ]
    const { result: hook } = renderHook(() => useExhibitsMutations('case1'), {
      wrapper: ({ children }: { children: ReactNode }) =>
        createElement(QueryClientProvider, { client }, children)
    })
    const stale = () => keys.map((key) => client.getQueryState(key)?.isInvalidated)
    for (const call of [1, 2]) {
      for (const key of keys) client.setQueryData(key, {})
      expect(stale()).toEqual([false, false, false])
      await hook.current.recordToolReport.mutateAsync('ex1').catch(() => {})
      expect(recordToolReport).toHaveBeenNthCalledWith(call, 'case1', 'ex1')
      expect(stale()).toEqual([true, true, true])
    }
  })
})

// The committed file's reading (#2299) goes stale as the pooled one does: one read per open,
// none on a window focus or a reconnect, and one more when a verify has looked at the file.
describe('exhibitToolReportQueryOptions', () => {
  it('reads an attachment once for each open, and again after its own verify', async () => {
    const answer = { status: 'refused', reason: 'missing' }
    const readToolReport = vi.fn(async () => answer)
    const verify = vi.fn(async (caseId: string, exhibitId: string) => ({
      exhibitId,
      caseId,
      kind: 'attachment',
      status: 'missing'
    }))
    fakeBridge({ exhibits: { readToolReport, verify } })
    const options = exhibitToolReportQueryOptions('case1', 'ex1')
    expect(options.queryKey).toEqual(['exhibits', 'toolReport', 'case1', 'ex1'])
    const client = new QueryClient()
    // Mounted, as the provider mounts it, so focus and reconnect reach its queries.
    client.mount()
    const open = new QueryObserver(client, options)
    const close = open.subscribe(() => {})
    try {
      await waitFor(() => expect(open.getCurrentResult().data).toEqual(answer))
      focusManager.setFocused(false)
      focusManager.setFocused(true)
      onlineManager.setOnline(false)
      onlineManager.setOnline(true)
      await new Promise((resolve) => setTimeout(resolve, 0))
      expect(readToolReport.mock.calls).toEqual([['case1', 'ex1']])

      const { result: hook } = renderHook(() => useExhibitsMutations('case1'), {
        wrapper: ({ children }: { children: ReactNode }) =>
          createElement(QueryClientProvider, { client }, children)
      })
      await hook.current.verify.mutateAsync('ex2')
      expect(readToolReport).toHaveBeenCalledTimes(1)
      await hook.current.verify.mutateAsync('ex1')
      await waitFor(() => expect(readToolReport).toHaveBeenCalledTimes(2))
    } finally {
      close()
      focusManager.setFocused(undefined)
      onlineManager.setOnline(true)
    }

    const again = new QueryObserver(client, options).subscribe(() => {})
    await waitFor(() => expect(readToolReport).toHaveBeenCalledTimes(3))
    again()
    client.unmount()
  })
})
