// @vitest-environment jsdom
import { describe, it, expect, vi, afterEach } from 'vitest'
import { renderHook, cleanup, waitFor } from '@testing-library/react'
import { QueryClient, QueryClientProvider, useQuery } from '@tanstack/react-query'
import { createElement, type ReactNode } from 'react'
import { fakeBridge } from '../fakeBridge'
import {
  personaCookiesQueryOptions,
  personasQueryOptions,
  usePersonasMutations
} from '@renderer/lib/api/personas'

afterEach(() => cleanup())

function renderMutations(
  client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
) {
  const wrapper = ({ children }: { children: ReactNode }) =>
    createElement(QueryClientProvider, { client }, children)
  return renderHook(() => usePersonasMutations(), { wrapper })
}

// A client with the list and one Persona's cookie summary both fetched and
// watched, as the Settings rows hold them.
async function watchedClient(describe: ReturnType<typeof vi.fn>, list: ReturnType<typeof vi.fn>) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  const wrapper = ({ children }: { children: ReactNode }) =>
    createElement(QueryClientProvider, { client }, children)
  renderHook(
    () => {
      useQuery(personasQueryOptions)
      useQuery(personaCookiesQueryOptions('p-1'))
    },
    { wrapper }
  )
  await waitFor(() => expect(describe).toHaveBeenCalledTimes(1))
  await waitFor(() => expect(list).toHaveBeenCalledTimes(1))
  return client
}

describe('personaCookiesQueryOptions', () => {
  it('asks the bridge to describe the one persona', async () => {
    const describe = vi.fn(async () => ({ count: 3, earliestExpiry: 4102444800 }))
    fakeBridge({ persona: { describe } })
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    expect(await client.fetchQuery(personaCookiesQueryOptions('p-1'))).toEqual({
      count: 3,
      earliestExpiry: 4102444800
    })
    expect(describe).toHaveBeenCalledWith('p-1')
  })

  it('is read again after an import', async () => {
    const describe = vi.fn(async () => ({ count: 0, earliestExpiry: null }))
    const list = vi.fn(async () => [])
    const importCookies = vi.fn(async () => null)
    fakeBridge({ persona: { describe, list, import: importCookies } })
    const client = await watchedClient(describe, list)
    const { result } = renderMutations(client)

    await result.current.importCookies.mutateAsync('p-1')

    await waitFor(() => expect(describe).toHaveBeenCalledTimes(2))
    expect(list).toHaveBeenCalledTimes(2)
  })

  // Main refuses to describe a deleted Persona, and its row is still mounted
  // until the list returns.
  it('is not read again after a delete, which refetches the list alone', async () => {
    const describe = vi.fn(async () => ({ count: 0, earliestExpiry: null }))
    const list = vi.fn(async () => [])
    const remove = vi.fn(async () => true)
    fakeBridge({ persona: { describe, list, delete: remove } })
    const client = await watchedClient(describe, list)
    const { result } = renderMutations(client)

    await result.current.remove.mutateAsync('p-1')

    await waitFor(() => expect(list).toHaveBeenCalledTimes(2))
    expect(describe).toHaveBeenCalledTimes(1)
  })
})

describe('usePersonasMutations', () => {
  // The preload rejects a refused import with a plain object, because the
  // context bridge strips `.code` from an Error; the Personas row reads the
  // code off an Error.
  it('turns a refused cookie import into an Error that keeps the code', async () => {
    const importCookies = vi.fn().mockRejectedValue({
      message: 'Only a Netscape cookies.txt export can be imported.',
      code: 'PERSONA_COOKIE_FILE_UNSUPPORTED'
    })
    fakeBridge({ persona: { import: importCookies } })
    const { result } = renderMutations()

    const call = result.current.importCookies.mutateAsync('p-1')

    await expect(call).rejects.toBeInstanceOf(Error)
    expect(importCookies).toHaveBeenCalledWith('p-1')
    await expect(call).rejects.toMatchObject({
      message: 'Only a Netscape cookies.txt export can be imported.',
      code: 'PERSONA_COOKIE_FILE_UNSUPPORTED'
    })
  })
})
