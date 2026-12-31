// @vitest-environment jsdom
import { describe, it, expect, vi, afterEach, beforeEach } from 'vitest'
import { act, render, screen, fireEvent, waitFor, cleanup } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { useState, type ReactNode } from 'react'

// Hoisted: the factories run while IndicatorsView's import graph is still
// loading, which is before a plain top-level const would be initialised.
const notifyError = vi.hoisted(() => vi.fn())
const notifyWarn = vi.hoisted(() => vi.fn())

vi.mock('@renderer/lib/notify', () => ({
  notify: { error: notifyError, warn: notifyWarn, success: vi.fn(), info: vi.fn() }
}))

import { IndicatorsView } from '@renderer/components/data/IndicatorsView'
import { queryKeys } from '@renderer/lib/api/keys'
import { fakeBridge } from '../renderer/fakeBridge'

const SOURCE_URL = 'https://example.com/dump/1'
const FOUND = {
  results: [
    {
      category: 'emails',
      subcategory: 'personal',
      value: 'found@example.com',
      pageCount: 1,
      sourceUrls: []
    }
  ],
  truncated: false
}

let openExternal: ReturnType<typeof vi.fn>
// Held so the assertion can be on identity: the handler must pass the original
// rejection through as `cause`, not a rewrapped stand-in.
let cause: Error

function renderExplorer() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  function Wrapper({ children }: { children: ReactNode }) {
    return <QueryClientProvider client={client}>{children}</QueryClientProvider>
  }
  return { ...render(<Harness />, { wrapper: Wrapper }), client }
}

// The rail owns the selection on the Data screen; this stands in for it.
function Harness() {
  const [pick, setPick] = useState<{ category: string | null; subcategory: string | null }>({
    category: null,
    subcategory: null
  })
  const [railPicks, setRailPicks] = useState(0)
  return (
    <>
      <button
        type="button"
        onClick={() => {
          setPick({ category: 'emails', subcategory: null })
          setRailPicks((picks) => picks + 1)
        }}
      >
        Rail pick
      </button>
      <IndicatorsView
        caseId="case1"
        category={pick.category}
        subcategory={pick.subcategory}
        railPicks={railPicks}
        onSelectSubcategory={(category, subcategory) => setPick({ category, subcategory })}
      />
    </>
  )
}

async function openSourceUrl() {
  fireEvent.click(screen.getByRole('button', { name: 'Rail pick' }))
  fireEvent.click(await screen.findByText('personal'))
  fireEvent.click(await screen.findByText(SOURCE_URL))
}

beforeEach(() => {
  cause = new Error('EACCES')
  openExternal = vi.fn(async () => {
    throw cause
  })
  fakeBridge({
    extractedData: {
      categories: vi.fn(async () => [{ category: 'emails', count: 1 }]),
      subcategories: vi.fn(async () => [{ subcategory: 'personal', count: 1 }]),
      items: vi.fn(async () => [
        { value: 'someone@example.com', pageCount: 1, sourceUrls: [SOURCE_URL] }
      ]),
      count: vi.fn(async () => 1),
      search: vi.fn(async () => ({ results: [], truncated: false }))
    },
    captures: { openExternal }
  })
})

afterEach(() => {
  cleanup()
  notifyError.mockReset()
  notifyWarn.mockReset()
})

// The IOC browser that was the whole Data screen before #1149; these tests
// moved with it and cover the same behaviour under its new name.
describe('IndicatorsView', () => {
  it('uses the rail for category selection and lists the selected subcategories', async () => {
    renderExplorer()

    await screen.findByPlaceholderText('Search Extracted Data…')
    expect(screen.queryByText('Categories')).toBeNull()
    expect(screen.getByText('Select a category under Extracted Data')).toBeTruthy()

    fireEvent.click(screen.getByRole('button', { name: 'Rail pick' }))

    expect(await screen.findByRole('button', { name: /personal/ })).toBeTruthy()
    expect(screen.queryByRole('button', { name: /emails/ })).toBeNull()
  })

  it('reports a failed shell launch when an extracted source URL cannot be opened', async () => {
    renderExplorer()

    await openSourceUrl()

    await waitFor(() => expect(notifyError).toHaveBeenCalledOnce())
    expect(openExternal).toHaveBeenCalledWith(SOURCE_URL)
    const [message, opts] = notifyError.mock.calls[0]
    // Exact match, not a substring: notify keys its toast id off the message so
    // repeats collapse onto one, and a message that grew the URL would stack a
    // separate toast per source URL. It would fail here.
    expect(message).toBe("Couldn't open the link in your browser")
    expect(opts.cause).toBe(cause)
  })

  it('says nothing when the source URL opens successfully', async () => {
    openExternal.mockResolvedValue(undefined)
    renderExplorer()

    await openSourceUrl()

    await waitFor(() => expect(openExternal).toHaveBeenCalledOnce())
    expect(notifyError).not.toHaveBeenCalled()
  })

  it('counts the Captures that hold each value, in a subcategory and in the search results', async () => {
    const values = [
      { value: 'one@example.com', pageCount: 1, sourceUrls: [] },
      { value: 'two@example.com', pageCount: 2, sourceUrls: [] }
    ]
    vi.mocked(window.birdbrain.extractedData.items).mockResolvedValue(values)
    vi.mocked(window.birdbrain.extractedData.search).mockResolvedValue({
      results: values.map((row) => ({ category: 'emails', subcategory: 'personal', ...row })),
      truncated: false
    })
    renderExplorer()
    fireEvent.click(await screen.findByRole('button', { name: 'Rail pick' }))
    fireEvent.click(await screen.findByText('personal'))

    await screen.findByText('two@example.com')
    expect(screen.getAllByText(/^\d+ Captures?$/).map((count) => count.textContent)).toEqual([
      '1 Capture',
      '2 Captures'
    ])

    fireEvent.change(screen.getByPlaceholderText('Search Extracted Data…'), {
      target: { value: 'example.com' }
    })
    await screen.findAllByTitle('Create a Selector from this value')
    expect(screen.getAllByText(/^\d+ Captures?$/).map((count) => count.textContent)).toEqual([
      '1 Capture',
      '2 Captures'
    ])
  })

  it('says that search results are cut short, and nothing when they are complete', async () => {
    vi.mocked(window.birdbrain.extractedData.search).mockImplementation(async (_, query) => ({
      results: FOUND.results,
      truncated: query === 'cut'
    }))
    renderExplorer()
    const input = await screen.findByPlaceholderText('Search Extracted Data…')

    fireEvent.change(input, { target: { value: 'found' } })
    await screen.findByText('found@example.com')
    expect(screen.queryByText(/^Only the first/)).toBeNull()

    fireEvent.change(input, { target: { value: 'cut' } })
    expect(await screen.findByText('Only the first 1 values are listed.')).toBeTruthy()
    expect(screen.getByText('found@example.com')).toBeTruthy()
  })

  // 'capture', not 'manual': the search results are the only place
  // CreateSelectorPopover is mounted, and the value it seeds was extracted out
  // of a capture rather than typed by the operator (#395).
  it('stamps a selector made from an extracted indicator as coming from a capture', async () => {
    const create = vi.fn(async () => ({ id: 's1' }))
    fakeBridge({
      extractedData: {
        categories: vi.fn(async () => [{ category: 'emails', count: 1 }]),
        subcategories: vi.fn(async () => [{ subcategory: 'personal', count: 1 }]),
        items: vi.fn(async () => []),
        count: vi.fn(async () => 1),
        search: vi.fn(async () => ({
          results: [
            {
              category: 'emails',
              subcategory: 'personal',
              value: 'someone@example.com',
              pageCount: 1,
              sourceUrls: [SOURCE_URL]
            }
          ],
          truncated: false
        }))
      },
      selectors: { create }
    })
    renderExplorer()

    // The query input is debounced by 250ms, so the result row arrives a beat
    // after the change event.
    fireEvent.change(await screen.findByPlaceholderText('Search Extracted Data…'), {
      target: { value: 'someone' }
    })
    fireEvent.click(await screen.findByTitle('Create a Selector from this value'))
    fireEvent.click(await screen.findByText('Create'))

    await waitFor(() => expect(create).toHaveBeenCalledOnce())
    expect(create).toHaveBeenCalledWith({
      caseId: 'case1',
      pattern: 'someone@example.com',
      isRegex: false,
      label: 'personal',
      origin: 'capture'
    })
  })

  it('leaves search mode when the rail picks a category, so the pick shows', async () => {
    renderExplorer()
    const input = (await screen.findByPlaceholderText('Search Extracted Data…')) as HTMLInputElement
    fireEvent.change(input, { target: { value: 'someone' } })
    expect(await screen.findByText(/No values match/)).toBeTruthy()

    fireEvent.click(screen.getByText('Rail pick'))

    expect(await screen.findByText('personal')).toBeTruthy()
    expect(input.value).toBe('')
    expect(screen.queryByText(/No values match/)).toBeNull()
  })

  it('leaves search mode when the rail re-picks the category already showing', async () => {
    renderExplorer()
    fireEvent.click(await screen.findByText('Rail pick'))
    expect(await screen.findByText('personal')).toBeTruthy()
    const input = (await screen.findByPlaceholderText('Search Extracted Data…')) as HTMLInputElement
    fireEvent.change(input, { target: { value: 'someone' } })
    expect(await screen.findByText(/No values match/)).toBeTruthy()

    fireEvent.click(screen.getByText('Rail pick'))

    expect(await screen.findByText('personal')).toBeTruthy()
    expect(input.value).toBe('')
    expect(screen.queryByText(/No values match/)).toBeNull()
  })

  it('runs the whole-case reprocess from its header and refreshes', async () => {
    const reprocess = vi.fn(async () => ({ processed: 2, failed: [] }))
    fakeBridge({
      extractedData: {
        categories: vi.fn(async () => [{ category: 'emails', count: 1 }]),
        subcategories: vi.fn(async () => []),
        items: vi.fn(async () => []),
        count: vi.fn(async () => 1),
        search: vi.fn(async () => ({ results: [], truncated: false })),
        reprocess
      }
    })
    renderExplorer()
    fireEvent.click(await screen.findByRole('button', { name: /Reprocess/ }))
    await waitFor(() => expect(reprocess).toHaveBeenCalledWith('case1'))
  })

  it('warns when a reprocess could not process some Captures', async () => {
    const reprocess = vi.fn(async () => ({ processed: 5, failed: ['cap-1'] }))
    fakeBridge({
      extractedData: {
        categories: vi.fn(async () => [{ category: 'emails', count: 1 }]),
        subcategories: vi.fn(async () => []),
        items: vi.fn(async () => []),
        count: vi.fn(async () => 1),
        search: vi.fn(async () => ({ results: [], truncated: false })),
        reprocess
      }
    })
    renderExplorer()
    fireEvent.click(await screen.findByRole('button', { name: 'Reprocess' }))
    await waitFor(() => expect(notifyWarn).toHaveBeenCalledOnce())
    // Exact match: the message holds counts only, never which Capture failed.
    expect(notifyWarn).toHaveBeenCalledWith(
      "Couldn't reprocess 1 of 5 captures: the stored page was not found or couldn't be processed",
      { code: 'captureLifecycle.reprocess_failed' }
    )

    notifyWarn.mockClear()
    reprocess.mockResolvedValue({ processed: 1, failed: ['cap-1'] })
    fireEvent.click(await screen.findByRole('button', { name: 'Reprocess' }))
    await waitFor(() => expect(notifyWarn).toHaveBeenCalledOnce())
    expect(notifyWarn).toHaveBeenCalledWith(
      "Couldn't reprocess 1 of 1 capture: the stored page was not found or couldn't be processed",
      { code: 'captureLifecycle.reprocess_failed' }
    )
  })

  it('says nothing when a reprocess processed every Capture', async () => {
    const reprocess = vi.fn(async () => ({ processed: 2, failed: [] }))
    fakeBridge({
      extractedData: {
        categories: vi.fn(async () => [{ category: 'emails', count: 1 }]),
        subcategories: vi.fn(async () => []),
        items: vi.fn(async () => []),
        count: vi.fn(async () => 1),
        search: vi.fn(async () => ({ results: [], truncated: false })),
        reprocess
      }
    })
    renderExplorer()
    fireEvent.click(await screen.findByRole('button', { name: 'Reprocess' }))
    await waitFor(() => expect(reprocess).toHaveBeenCalledOnce())
    expect(await screen.findByRole('button', { name: 'Reprocess' })).toBeTruthy()
    expect(notifyWarn).not.toHaveBeenCalled()
  })

  it('explains the empty state when nothing has been extracted', async () => {
    fakeBridge({
      extractedData: {
        categories: vi.fn(async () => []),
        subcategories: vi.fn(async () => []),
        items: vi.fn(async () => []),
        count: vi.fn(async () => 0),
        search: vi.fn(async () => ({ results: [], truncated: false }))
      }
    })
    const { client } = renderExplorer()
    expect(await screen.findAllByText('No data extracted yet')).toHaveLength(1)
    await waitFor(() =>
      expect(client.getQueryState(queryKeys.extractedDataCount('case1'))?.status).toBe('success')
    )
    // The header says nothing at a count of 0: the one icon is the empty state's.
    expect(screen.queryByText('No extracted data yet')).toBeNull()
    expect(screen.queryByText('0 values extracted')).toBeNull()
    expect(document.querySelectorAll('svg.lucide-database')).toHaveLength(1)
  })

  it('shows its icon beside a count above 0', async () => {
    renderExplorer()

    const count = await screen.findByText('1 value extracted')
    expect(count.parentElement?.querySelectorAll('svg.lucide-database')).toHaveLength(1)
  })

  it('gives a count above 1 in the plural', async () => {
    vi.mocked(window.birdbrain.extractedData.count).mockResolvedValue(3)
    renderExplorer()

    expect(await screen.findByText('3 values extracted')).toBeTruthy()
  })
})

describe('IndicatorsView when a read fails (#683)', () => {
  const EMPTY_COPY = [
    '0 values extracted',
    'No data extracted yet',
    'No subcategories',
    'No items found.',
    /No values match/
  ]

  function expectNoEmptyCopy() {
    for (const copy of EMPTY_COPY) expect(screen.queryByText(copy)).toBeNull()
  }

  /** Fails one read of the seeded bridge once; the next call works. */
  function failOnce(method: 'categories' | 'subcategories' | 'items' | 'count' | 'search') {
    vi.mocked(window.birdbrain.extractedData[method]).mockRejectedValueOnce(
      new Error('database is locked')
    )
  }

  async function failureThenRetry(what: string) {
    expect((await screen.findByTestId('read-failed')).textContent).toContain(
      `Failed to load ${what}: database is locked`
    )
    expectNoEmptyCopy()
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }))
    await waitFor(() => expect(screen.queryByTestId('read-failed')).toBeNull())
  }

  it('shows a failed categories read, and the view after a Retry', async () => {
    failOnce('categories')
    renderExplorer()

    await failureThenRetry('Extracted Data categories')
    expect(await screen.findByText('Select a category under Extracted Data')).toBeTruthy()
  })

  it('shows a failed count read in the header, and the count after a Retry', async () => {
    failOnce('count')
    renderExplorer()

    await failureThenRetry('the Extracted Data count')
    expect(await screen.findByText('1 value extracted')).toBeTruthy()
  })

  it('shows the header icon beside a count that failed to read', async () => {
    failOnce('count')
    renderExplorer()

    const failure = await screen.findByTestId('read-failed')
    expect(failure.textContent).toContain('Failed to load the Extracted Data count')
    expect(failure.parentElement?.querySelectorAll('svg.lucide-database')).toHaveLength(1)
  })

  it('shows a failed subcategories read, and its rows after a Retry', async () => {
    failOnce('subcategories')
    renderExplorer()
    await screen.findByPlaceholderText('Search Extracted Data…')
    fireEvent.click(screen.getByRole('button', { name: 'Rail pick' }))

    await failureThenRetry('subcategories')
    expect(await screen.findByText('personal')).toBeTruthy()
  })

  it('shows a failed items read, and its rows after a Retry', async () => {
    failOnce('items')
    renderExplorer()
    await screen.findByPlaceholderText('Search Extracted Data…')
    fireEvent.click(screen.getByRole('button', { name: 'Rail pick' }))
    fireEvent.click(await screen.findByText('personal'))

    await failureThenRetry('items')
    expect(await screen.findByText('someone@example.com')).toBeTruthy()
  })

  it('shows a failed search read, and its results after a Retry', async () => {
    vi.mocked(window.birdbrain.extractedData.search).mockResolvedValue(FOUND)
    failOnce('search')
    renderExplorer()
    fireEvent.change(await screen.findByPlaceholderText('Search Extracted Data…'), {
      target: { value: 'found' }
    })

    await failureThenRetry('the search results')
    expect(await screen.findByText('found@example.com')).toBeTruthy()
  })

  it('keeps the results of an earlier search when a repeat of it fails', async () => {
    vi.mocked(window.birdbrain.extractedData.search).mockResolvedValueOnce(FOUND)
    const { client } = renderExplorer()
    const input = await screen.findByPlaceholderText('Search Extracted Data…')
    fireEvent.change(input, { target: { value: 'found' } })
    await screen.findByText('found@example.com')
    fireEvent.change(input, { target: { value: '' } })
    await waitFor(() => expect(screen.queryByText('found@example.com')).toBeNull())

    failOnce('search')
    fireEvent.change(input, { target: { value: 'found' } })

    await waitFor(() =>
      expect(client.getQueryState(queryKeys.extractedDataSearch('case1', 'found'))?.status).toBe(
        'error'
      )
    )
    // Query results reach the screen on a later tick, so wait for one before looking.
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 20))
    })
    expect(window.birdbrain.extractedData.search).toHaveBeenCalledTimes(2)
    expect(screen.getByText('found@example.com')).toBeTruthy()
    expect(screen.queryByTestId('read-failed')).toBeNull()
    expectNoEmptyCopy()
  })

  it('keeps the results of an earlier search on screen while a repeat of it is in flight', async () => {
    vi.mocked(window.birdbrain.extractedData.search).mockResolvedValueOnce(FOUND)
    const { client } = renderExplorer()
    const input = await screen.findByPlaceholderText('Search Extracted Data…')
    fireEvent.change(input, { target: { value: 'found' } })
    await screen.findByText('found@example.com')
    fireEvent.change(input, { target: { value: '' } })
    await waitFor(() => expect(screen.queryByText('found@example.com')).toBeNull())

    vi.mocked(window.birdbrain.extractedData.search).mockReturnValue(new Promise(() => {}))
    fireEvent.change(input, { target: { value: 'found' } })

    await waitFor(() => expect(window.birdbrain.extractedData.search).toHaveBeenCalledTimes(2))
    // Query results reach the screen on a later tick, so wait for one before looking.
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 20))
    })
    expect(client.getQueryState(queryKeys.extractedDataSearch('case1', 'found'))?.fetchStatus).toBe(
      'fetching'
    )
    expect(screen.getByText('found@example.com')).toBeTruthy()
    expect(screen.queryByText('Searching…')).toBeNull()
  })

  it('says a category has no subcategories only once they are read as none', async () => {
    let answer!: (rows: { subcategory: string; count: number }[]) => void
    vi.mocked(window.birdbrain.extractedData.subcategories).mockReturnValue(
      new Promise((resolve) => {
        answer = resolve
      })
    )
    renderExplorer()
    fireEvent.click(await screen.findByText('Rail pick'))

    expect(await screen.findByText('Loading…')).toBeTruthy()
    expect(screen.queryByText('No subcategories')).toBeNull()

    await act(async () => answer([]))
    expect(await screen.findByText('No subcategories')).toBeTruthy()
    expect(screen.queryByText('Loading…')).toBeNull()
    expect(screen.queryByTestId('read-failed')).toBeNull()
  })

  it('says a subcategory has no items, and counts none as unique, only once they are read as none', async () => {
    let answer!: (rows: { value: string; pageCount: number; sourceUrls: string[] }[]) => void
    vi.mocked(window.birdbrain.extractedData.items).mockReturnValue(
      new Promise((resolve) => {
        answer = resolve
      })
    )
    renderExplorer()
    fireEvent.click(await screen.findByText('Rail pick'))
    fireEvent.click(await screen.findByText('personal'))

    expect(await screen.findByText('Loading…')).toBeTruthy()
    expect(screen.queryByText('No items found.')).toBeNull()
    expect(screen.queryByText(/unique/)).toBeNull()

    await act(async () => answer([]))
    expect(await screen.findByText('No items found.')).toBeTruthy()
    expect(screen.queryByText('Loading…')).toBeNull()
    expect(screen.queryByText(/unique/)).toBeNull()
    expect(screen.queryByTestId('read-failed')).toBeNull()
  })

  it('does not say nothing was extracted while the count is still being read', async () => {
    vi.mocked(window.birdbrain.extractedData.count).mockReturnValue(new Promise(() => {}))
    renderExplorer()

    expect(await screen.findByText('Select a category under Extracted Data')).toBeTruthy()
    expectNoEmptyCopy()
    expect(document.querySelectorAll('svg.lucide-database')).toHaveLength(0)
    expect(screen.queryByTestId('read-failed')).toBeNull()
  })

  it('keeps the count and the rows when every refetch fails', async () => {
    const { client } = renderExplorer()
    await screen.findByPlaceholderText('Search Extracted Data…')
    fireEvent.click(screen.getByRole('button', { name: 'Rail pick' }))
    fireEvent.click(await screen.findByText('personal'))
    await screen.findByText('someone@example.com')

    for (const method of ['categories', 'subcategories', 'items', 'count'] as const) {
      failOnce(method)
    }
    // Query results reach the screen on a later tick, so wait for one before looking.
    await act(async () => {
      await client.refetchQueries({ queryKey: ['extractedData'], type: 'active' })
      await new Promise((resolve) => setTimeout(resolve, 20))
    })

    for (const key of [
      queryKeys.extractedDataCategories('case1'),
      queryKeys.extractedDataSubcategories('case1', 'emails'),
      queryKeys.extractedDataItems('case1', 'emails', 'personal'),
      queryKeys.extractedDataCount('case1')
    ]) {
      expect(client.getQueryState(key)?.status).toBe('error')
    }
    expect(screen.getByText('someone@example.com')).toBeTruthy()
    expect(screen.getByRole('button', { name: /personal/ })).toBeTruthy()
    expect(screen.getByText('1 value extracted')).toBeTruthy()
    expect(screen.queryByTestId('read-failed')).toBeNull()
  })
})
