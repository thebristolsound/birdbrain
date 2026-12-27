// @vitest-environment jsdom
import { describe, it, expect, vi } from 'vitest'
import { act, renderHook, waitFor } from '@testing-library/react'
import { QueryClient, QueryClientProvider, useQuery } from '@tanstack/react-query'
import type { ReactNode } from 'react'
import { captureTrustedTimeQueryOptions, useVerifyCapture } from '@renderer/lib/api/captures'
import { fakeBridge } from '../renderer/fakeBridge'

function withClient(client: QueryClient) {
  return function Wrapper({ children }: { children: ReactNode }) {
    return <QueryClientProvider client={client}>{children}</QueryClientProvider>
  }
}

function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((res) => {
    resolve = res
  })
  return { promise, resolve }
}

describe('useVerifyCapture', () => {
  it('shares pending state across observers for the same capture', async () => {
    const verifyResult = deferred<{
      status: 'verified'
      computedHash: string
      verifiedAt: string
    }>()

    fakeBridge({
      captures: {
        verify: vi.fn().mockImplementation(() => verifyResult.promise)
      }
    })

    const client = new QueryClient({
      defaultOptions: {
        queries: { retry: false },
        mutations: { retry: false }
      }
    })

    const { result } = renderHook(
      () => ({
        first: useVerifyCapture('capture-1', 'case-1'),
        second: useVerifyCapture('capture-1', 'case-1')
      }),
      {
        wrapper: withClient(client)
      }
    )

    act(() => {
      result.current.first.verify()
    })

    await waitFor(() => {
      expect(result.current.first.isPending).toBe(true)
      expect(result.current.second.isPending).toBe(true)
    })

    await act(async () => {
      verifyResult.resolve({
        status: 'verified',
        computedHash: 'abc123',
        verifiedAt: '2026-05-02T00:00:00.000Z'
      })
      await verifyResult.promise
    })

    await waitFor(() => {
      expect(result.current.first.isPending).toBe(false)
      expect(result.current.second.isPending).toBe(false)
    })
  })

  // The section that shows trusted time and the button that verifies are separate observers (#457).
  function mountTrustedTime(trustedTime: () => Promise<unknown>) {
    const read = vi.fn(trustedTime)
    const verify = vi.fn(async () => ({ status: 'verified' }))
    fakeBridge({ captures: { trustedTime: read, verify } })
    const client = new QueryClient({
      defaultOptions: { queries: { retry: false, staleTime: 30_000 } }
    })
    const wrapper = withClient(client)
    const seen: unknown[] = []
    const shown = renderHook(
      () => {
        const query = useQuery(captureTrustedTimeQueryOptions('capture-1'))
        if (query.data) seen.push(query.data)
        return query
      },
      { wrapper }
    )
    const button = renderHook(() => useVerifyCapture('capture-1', 'case-1'), { wrapper })
    return { read, seen, shown, reverify: () => act(() => button.result.current.verify()) }
  }

  it('reads trusted time again for another observer once the verify completes', async () => {
    let answer = { trustedTime: 'pending' }
    const { read, shown, reverify } = mountTrustedTime(async () => answer)
    await waitFor(() => expect(shown.result.current.data).toEqual({ trustedTime: 'pending' }))

    answer = { trustedTime: 'rfc3161' }
    reverify()

    await waitFor(() => expect(shown.result.current.data).toEqual({ trustedTime: 'rfc3161' }))
    expect(read).toHaveBeenCalledTimes(2)
  })

  it('never shows a trusted-time read that started before the verify', async () => {
    const first = deferred<unknown>()
    let reads = 0
    const { read, seen, shown, reverify } = mountTrustedTime(() =>
      reads++ === 0 ? first.promise : Promise.resolve({ trustedTime: 'rfc3161' })
    )
    await waitFor(() => expect(read).toHaveBeenCalledTimes(1))

    reverify()
    await waitFor(() => expect(shown.result.current.data).toEqual({ trustedTime: 'rfc3161' }))

    await act(async () => {
      first.resolve({ trustedTime: 'pending' })
      await new Promise((done) => setTimeout(done, 20))
    })
    expect(shown.result.current.data).toEqual({ trustedTime: 'rfc3161' })
    expect(seen).not.toContainEqual({ trustedTime: 'pending' })
  })
})
