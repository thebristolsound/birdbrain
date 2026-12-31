// @vitest-environment jsdom
import { describe, it, expect, vi, afterEach, beforeEach } from 'vitest'
import { render, screen, fireEvent, waitFor, cleanup, act } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import type { ComponentProps, ReactNode } from 'react'
import type { Capture, SelectorOrigin, SelectorRescan } from '@shared/types'
import type { SelectorRematchedEvent } from '@shared/ipc'
import { SignalDetailRail } from '@renderer/components/signals/SignalDetailRail'
import type { Signal } from '@renderer/components/signals/signalsModel'
import { formatCaptureTimestampFull } from '@renderer/lib/formatRelativeTime'
import { useAppStore } from '@renderer/stores/appStore'
import { fakeBridge } from '../renderer/fakeBridge'
import { exportIconSelector } from './exportIcon'

const navigate = vi.fn()
vi.mock('@tanstack/react-router', () => ({
  useNavigate: () => navigate
}))

vi.mock('@renderer/lib/notify', () => ({
  notify: { success: vi.fn(), error: vi.fn(), warn: vi.fn(), info: vi.fn() }
}))

const captures: Capture[] = [
  {
    id: 'c1',
    caseId: 'case-1',
    url: 'https://example.com/a',
    title: 'Page A',
    hash: 'h1',
    timestamp: '2026-01-01T00:00:00.000Z',
    format: 'mhtml',
    method: 'extension',
    createdAt: '2026-01-01T00:00:00.000Z'
  },
  {
    id: 'c2',
    caseId: 'case-1',
    url: 'https://other.example/b',
    title: 'Page B',
    hash: 'h2',
    timestamp: '2026-01-02T00:00:00.000Z',
    format: 'mhtml',
    method: 'extension',
    createdAt: '2026-01-02T00:00:00.000Z'
  }
]

const selectorSignal: Signal = {
  id: 's1',
  kind: 'selector',
  name: 'acme',
  sub: 'acme',
  count: 1,
  enabled: true,
  isRegex: false,
  captureIds: ['c1']
}

const tagSignal: Signal = {
  id: 't1',
  kind: 'tag',
  name: 'evidence',
  sub: '',
  count: 1,
  enabled: true,
  isRegex: false,
  color: '#22c55e',
  captureIds: ['c2']
}

function renderRail(signal: Signal | null, overrides: Partial<Capture[]> = []) {
  const onToggleEnabled = vi.fn()
  const onMerge = vi.fn()
  const onExport = vi.fn()
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  function Wrapper({ children }: { children: ReactNode }) {
    return <QueryClientProvider client={client}>{children}</QueryClientProvider>
  }
  const rail = (next: Signal | null) => (
    <SignalDetailRail
      caseId="case-1"
      signal={next}
      captures={overrides.length ? (overrides as Capture[]) : captures}
      totalCaptures={4}
      onToggleEnabled={onToggleEnabled}
      onMerge={onMerge}
      onExport={onExport}
    />
  )
  const view = render(rail(signal), { wrapper: Wrapper })
  return {
    onToggleEnabled,
    onMerge,
    onExport,
    rerenderWith: (next: Signal | null) => view.rerender(rail(next))
  }
}

// The rescan pass reports completion on event:selector:rematched, so the tests
// need to push that event themselves rather than wait on the mutation.
let rematched: Array<(event: SelectorRematchedEvent) => void>
let rescan: ReturnType<typeof vi.fn>
let latestRescan: ReturnType<typeof vi.fn<(id: string) => Promise<SelectorRescan | null>>>

function emitRematched(event: SelectorRematchedEvent): void {
  for (const handler of rematched) handler(event)
}

beforeEach(() => {
  navigate.mockClear()
  useAppStore.getState().clearSelectorFilters()
  useAppStore.getState().clearTagFilters()
  rematched = []
  rescan = vi.fn(async () => 'pass-1')
  latestRescan = vi.fn(async () => null)
  fakeBridge({
    captures: { list: vi.fn(async () => captures), getContent: vi.fn(async () => null) },
    selectors: {
      matchingCaptures: vi.fn(async () => []),
      rescan,
      latestRescan
    },
    tags: { update: vi.fn(async () => tagSignal) },
    onSelectorRematched: (callback: (event: SelectorRematchedEvent) => void) => {
      rematched.push(callback)
      return () => {}
    }
  })
})

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
})

describe('SignalDetailRail empty state', () => {
  it('explains what a selector and a tag are when nothing is selected', () => {
    renderRail(null)

    expect(screen.getByTestId('signal-rail-empty')).toBeTruthy()
    expect(screen.getByText('No signals in this case')).toBeTruthy()
  })
})

describe('SignalDetailRail provenance (#395)', () => {
  it.each([
    ['extension', 'Added from the extension'],
    ['capture', 'Added from a capture'],
    ['note', 'Added from a note'],
    ['manual', 'Added by hand']
  ] as Array<[SelectorOrigin, string]>)('names %s provenance exactly', async (origin, label) => {
    renderRail({ ...selectorSignal, origin })

    const pill = await screen.findByTestId('signal-origin')
    expect(pill.textContent).toBe(label)
  })

  // NULL means the row predates provenance recording; guessing would be a false
  // claim, so nothing renders.
  it('renders nothing when the selector has no origin', () => {
    renderRail(selectorSignal)

    expect(screen.queryByTestId('signal-origin')).toBeNull()
    for (const label of [
      'Added from the extension',
      'Added from a capture',
      'Added from a note',
      'Added by hand'
    ]) {
      expect(screen.queryByText(label)).toBeNull()
    }
  })
})

describe('SignalDetailRail branches', () => {
  it('shows the pattern block and no colour swatches for a selector', () => {
    renderRail(selectorSignal)

    expect(screen.getByTestId('signal-pattern').textContent).toBe('acme')
    expect(screen.queryByLabelText(/^Set color/)).toBeNull()
    expect(screen.getByText('Matches 1 of 4 captures')).toBeTruthy()
  })

  it('shows colour swatches and no pattern block for a tag', () => {
    renderRail(tagSignal)

    expect(screen.queryByTestId('signal-pattern')).toBeNull()
    expect(screen.getAllByLabelText(/^Set color/)).toHaveLength(8)
    expect(screen.getByText('Applied to 1 of 4 captures')).toBeTruthy()
  })

  // #1549: the mock draws Filter in Captures and an export for every signal.
  // A tag's is drawn disabled, and its title points at the tag menu's export,
  // which #1542 added.
  it('draws the same two footer buttons for both kinds, export live for a selector only', () => {
    renderRail(selectorSignal)
    expect(screen.getByTestId('signal-filter-in-captures')).toBeTruthy()
    expect(screen.getByTestId('signal-export')).toHaveProperty('disabled', false)
    expect(screen.getByTestId('signal-export').textContent).toBe('Export…')
    expect(screen.getByTestId('signal-export').querySelector(exportIconSelector())).not.toBeNull()

    cleanup()
    renderRail(tagSignal)
    expect(screen.getByTestId('signal-filter-in-captures')).toBeTruthy()
    const exportButton = screen.getByTestId('signal-export')
    expect(exportButton).toHaveProperty('disabled', true)
    expect(exportButton.getAttribute('title')).toBe('Right-click the tag to export its captures.')
  })

  it('lists the captures the signal appears in, newest label and host', () => {
    renderRail(selectorSignal)

    expect(screen.getByText('Page A')).toBeTruthy()
    expect(screen.getByText('example.com')).toBeTruthy()
    // Page B is not covered by this selector.
    expect(screen.queryByText('Page B')).toBeNull()
  })

  it('says so plainly when the signal has matched nothing', () => {
    renderRail({ ...selectorSignal, count: 0, captureIds: [] })

    expect(screen.getByTestId('signal-appears-empty').textContent).toBe('No matches yet')
  })

  // The window is bounded, so a selector matching more than it shows must say
  // the list is partial rather than imply those captures do not exist.
  it('names the captures outside the recent window', () => {
    renderRail({ ...selectorSignal, count: 9, captureIds: ['c1'] })

    expect(screen.getByText(/\+8 older captures outside the recent window/)).toBeTruthy()
  })
})

describe('SignalDetailRail actions', () => {
  it('filters the captures screen by the selected selector', () => {
    renderRail(selectorSignal)

    fireEvent.click(screen.getByText('Filter in Captures'))

    expect(useAppStore.getState().activeSelectorFilters).toEqual(['s1'])
    expect(navigate).toHaveBeenCalledWith({
      to: '/cases/$caseId/captures',
      params: { caseId: 'case-1' }
    })
  })

  // Until #918 this button navigated for a tag and applied nothing, which read
  // as a filter that had run and matched every capture.
  it('filters the captures screen by the selected tag, not by a selector', () => {
    renderRail(tagSignal)

    fireEvent.click(screen.getByText('Filter in Captures'))

    expect(useAppStore.getState().activeTagFilters).toEqual(['t1'])
    expect(useAppStore.getState().activeSelectorFilters).toEqual([])
    expect(navigate).toHaveBeenCalledWith({
      to: '/cases/$caseId/captures',
      params: { caseId: 'case-1' }
    })
  })

  it('leaves the tag filter alone for a selector', () => {
    renderRail(selectorSignal)

    fireEvent.click(screen.getByText('Filter in Captures'))

    expect(useAppStore.getState().activeTagFilters).toEqual([])
  })

  it('opens a listed capture on the captures screen', () => {
    renderRail(selectorSignal)

    fireEvent.click(screen.getByText('Page A'))

    expect(useAppStore.getState().selectedCaptureId).toBe('c1')
    expect(navigate).toHaveBeenCalledOnce()
  })

  // The screen owns the dialog, so this and the row menu open the same one.
  it('hands the selected selector to the screen to export', () => {
    const { onExport } = renderRail(selectorSignal)

    fireEvent.click(screen.getByTestId('signal-export'))

    expect(onExport).toHaveBeenCalledExactlyOnceWith(selectorSignal)
  })

  it('disables Export… when the selector has matched nothing', () => {
    renderRail({ ...selectorSignal, count: 0, captureIds: [] })

    expect(screen.getByTestId('signal-export')).toHaveProperty('disabled', true)
  })

  it('toggles the selected selector from the rail switch', () => {
    const { onToggleEnabled } = renderRail(selectorSignal)

    fireEvent.click(screen.getByRole('switch'))

    expect(onToggleEnabled).toHaveBeenCalledWith(selectorSignal)
  })
})

describe('SignalDetailRail rescan (#829)', () => {
  const label = () => screen.getByTestId('signal-rescan').textContent

  // React Query hands over the pass id on a timer after the invoke resolves. The
  // first turn lets it queue that timer and the second runs after it.
  const passIdDelivered = () =>
    act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0))
      await new Promise((resolve) => setTimeout(resolve, 0))
    })

  const emit = (passId: string, status: SelectorRematchedEvent['status'], selectorId = 's1') =>
    act(() => emitRematched({ passId, selectorIds: [selectorId], caseId: 'case-1', status }))

  function deferRescan(): (passId: string | null) => void {
    let settle: (passId: string | null) => void = () => {}
    rescan.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          settle = resolve
        })
    )
    return (passId) => settle(passId)
  }

  it('offers the rescan for a selector and not for a tag', () => {
    renderRail(selectorSignal)
    expect(label()).toBe('Rescan all captures')

    cleanup()
    renderRail(tagSignal)
    expect(screen.queryByTestId('signal-rescan')).toBeNull()
  })

  // Ruling W2 is invisible unless the screen says so: an operator would
  // otherwise read "rescan" as a refresh that retires stale matches.
  it('states that the pass only adds matches', () => {
    renderRail(selectorSignal)

    expect(screen.getByText(/Existing matches are never removed/)).toBeTruthy()
  })

  // Ruling W11. Matching does not consult `enabled`, so the pass runs either
  // way; greying the button would tell the operator otherwise.
  it('stays available on a selector that is turned off', () => {
    renderRail({ ...selectorSignal, enabled: false })

    expect(screen.getByTestId('signal-rescan')).toHaveProperty('disabled', false)
  })

  it('asks main to rescan the selected selector and waits for the pass', async () => {
    renderRail(selectorSignal)

    fireEvent.click(screen.getByTestId('signal-rescan'))

    // The busy state is set in the click handler; the mutation itself runs a
    // microtask later, so only the invoke needs waiting on.
    expect(label()).toBe('Rescanning…')
    expect(screen.getByTestId('signal-rescan')).toHaveProperty('disabled', true)
    await waitFor(() => expect(rescan).toHaveBeenCalledWith('s1'))
    // Scheduling is not completion: the button stays busy until the event lands.
    expect(label()).toBe('Rescanning…')
  })

  it('reports completion when the rematched event names this selector', async () => {
    renderRail(selectorSignal)
    fireEvent.click(screen.getByTestId('signal-rescan'))

    emit('pass-1', 'done')

    await waitFor(() => expect(label()).toBe('Rescan complete'))
  })

  it('keeps waiting when the event is for a different selector', async () => {
    renderRail(selectorSignal)
    fireEvent.click(screen.getByTestId('signal-rescan'))

    emit('pass-2', 'done', 's2')
    await passIdDelivered()

    expect(label()).toBe('Rescanning…')
  })

  // #1099. A create, an update or an earlier rescan can be walking the same
  // selector, and its event says nothing about the pass this button started.
  it('keeps waiting when another pass over the same selector finishes first', async () => {
    rescan.mockResolvedValueOnce('pass-2')
    renderRail(selectorSignal)
    fireEvent.click(screen.getByTestId('signal-rescan'))
    await passIdDelivered()

    emit('pass-1', 'done')
    expect(label()).toBe('Rescanning…')

    emit('pass-2', 'done')
    expect(label()).toBe('Rescan complete')
  })

  it('settles on an event that arrived before the pass id did', async () => {
    const settleRescan = deferRescan()
    renderRail(selectorSignal)
    fireEvent.click(screen.getByTestId('signal-rescan'))
    await waitFor(() => expect(rescan).toHaveBeenCalledWith('s1'))

    // The two disagree, so the label shows which one the button took.
    emit('pass-2', 'error')
    emit('pass-1', 'done')
    expect(label()).toBe('Rescanning…')
    settleRescan('pass-2')

    await waitFor(() => expect(label()).toBe('Rescan failed'))
  })

  it('does not settle on another pass that reported before the pass id arrived', async () => {
    const settleRescan = deferRescan()
    renderRail(selectorSignal)
    fireEvent.click(screen.getByTestId('signal-rescan'))
    await waitFor(() => expect(rescan).toHaveBeenCalledWith('s1'))

    emit('pass-1', 'done')
    settleRescan('pass-2')
    await passIdDelivered()
    expect(label()).toBe('Rescanning…')

    emit('pass-2', 'done')
    expect(label()).toBe('Rescan complete')
  })

  it('waits for the second pass when the operator leaves, returns and rescans', async () => {
    rescan.mockResolvedValueOnce('pass-1').mockResolvedValueOnce('pass-2')
    const { rerenderWith } = renderRail(selectorSignal)
    fireEvent.click(screen.getByTestId('signal-rescan'))
    await passIdDelivered()

    act(() => rerenderWith({ ...selectorSignal, id: 's2', name: 'other', sub: 'other' }))
    act(() => rerenderWith(selectorSignal))
    expect(label()).toBe('Rescan all captures')
    fireEvent.click(screen.getByTestId('signal-rescan'))
    await passIdDelivered()

    emit('pass-1', 'done')
    expect(label()).toBe('Rescanning…')

    emit('pass-2', 'done')
    expect(label()).toBe('Rescan complete')
  })

  it('ignores the pass of a selector the operator has left', async () => {
    const { rerenderWith } = renderRail(selectorSignal)
    fireEvent.click(screen.getByTestId('signal-rescan'))
    await passIdDelivered()

    act(() => rerenderWith({ ...selectorSignal, id: 's2', name: 'other', sub: 'other' }))
    emit('pass-1', 'done')

    expect(label()).toBe('Rescan all captures')
  })

  // A pass that failed part-way may still have written rows, so it is not
  // reported as a clean completion.
  it('reports a failed pass rather than calling it done', async () => {
    renderRail(selectorSignal)
    fireEvent.click(screen.getByTestId('signal-rescan'))

    emit('pass-1', 'error')

    await waitFor(() => expect(label()).toBe('Rescan failed'))
  })

  // null means main found no such selector, so no event will ever arrive to
  // clear the busy state.
  it('does not sit busy forever when no pass was scheduled', async () => {
    rescan.mockResolvedValueOnce(null)
    renderRail(selectorSignal)

    fireEvent.click(screen.getByTestId('signal-rescan'))

    await waitFor(() => expect(label()).toBe('Rescan failed'))
  })

  it('reports a rejected invoke as a failure', async () => {
    rescan.mockRejectedValueOnce(new Error('ipc down'))
    renderRail(selectorSignal)

    fireEvent.click(screen.getByTestId('signal-rescan'))

    await waitFor(() => expect(label()).toBe('Rescan failed'))
  })

  // The outcome belongs to the selector it ran for; carrying it across would
  // claim a pass that never touched the newly selected one.
  it('clears the outcome when the selection moves to another selector', async () => {
    const { rerenderWith } = renderRail(selectorSignal)
    fireEvent.click(screen.getByTestId('signal-rescan'))
    emit('pass-1', 'done')
    await waitFor(() => expect(label()).toBe('Rescan complete'))

    act(() => {
      rerenderWith({ ...selectorSignal, id: 's2', name: 'other', sub: 'other' })
    })

    expect(label()).toBe('Rescan all captures')
  })

  // A run the operator moved on from must not report itself against whatever
  // selector is on screen now — that would be a false claim about an
  // evidence-completeness action nobody asked for.
  it('does not paint a superseded run onto the selector now shown', async () => {
    const settleFirst = deferRescan()
    const { rerenderWith } = renderRail(selectorSignal)
    fireEvent.click(screen.getByTestId('signal-rescan'))
    // The deferred resolver exists only once React Query has called mutationFn;
    // settling before that would settle nothing and prove nothing.
    await waitFor(() => expect(rescan).toHaveBeenCalledWith('s1'))
    expect(label()).toBe('Rescanning…')

    act(() => {
      rerenderWith({ ...selectorSignal, id: 's2', name: 'other', sub: 'other' })
    })
    expect(label()).toBe('Rescan all captures')

    // s1 comes back "no such selector" after the operator has moved on.
    await act(async () => {
      settleFirst(null)
      await new Promise((resolve) => setTimeout(resolve, 0))
    })

    expect(label()).toBe('Rescan all captures')
  })

  // The event fires for create and update passes too; nothing is pending then.
  it('ignores a rematched event when no rescan is outstanding', () => {
    renderRail(selectorSignal)

    emit('pass-1', 'done')

    expect(label()).toBe('Rescan all captures')
  })
})

describe('SignalDetailRail record of the last rescan (#1136)', () => {
  const minutesAgo = (minutes: number) => new Date(Date.now() - minutes * 60_000).toISOString()
  const line = () => screen.queryByTestId('signal-last-rescan')?.textContent
  const shows = (text: string) => waitFor(() => expect(line()).toBe(text))
  const lineTitle = () => screen.getByTestId('signal-last-rescan').title

  const finished = (
    counts: [checked: number, skipped: number, found: number],
    endedAt = minutesAgo(5)
  ): SelectorRescan => ({
    startedAt: minutesAgo(9),
    finished: {
      endedAt,
      capturesChecked: counts[0],
      capturesSkipped: counts[1],
      newMatches: counts[2]
    }
  })
  const unfinished: SelectorRescan = { startedAt: minutesAgo(9), finished: null }

  it.each<[counts: [number, number, number], text: string]>([
    [[12, 0, 0], 'Last rescan 5 minutes ago: 12 captures checked, none new.'],
    [[12, 3, 2], 'Last rescan 5 minutes ago: 12 captures checked, 3 skipped, 2 new matches.'],
    [[1, 0, 1], 'Last rescan 5 minutes ago: 1 capture checked, 1 new match.'],
    [[0, 0, 0], 'Last rescan 5 minutes ago: 0 captures checked, none new.']
  ])('says what a finished rescan checked and found: %j', async (counts, text) => {
    const endedAt = minutesAgo(5)
    latestRescan.mockResolvedValue(finished(counts, endedAt))
    renderRail(selectorSignal)
    await shows(text)
    expect(lineTitle()).toBe(formatCaptureTimestampFull(endedAt))
    expect(latestRescan).toHaveBeenCalledWith('s1')
  })

  it('says when an unfinished rescan started, and that it did not finish', async () => {
    latestRescan.mockResolvedValue(unfinished)
    renderRail(selectorSignal)
    await shows('Last rescan started 9 minutes ago, not finished.')
    expect(lineTitle()).toBe(formatCaptureTimestampFull(unfinished.startedAt))
  })

  it('shows no line for a selector never rescanned', async () => {
    renderRail(selectorSignal)
    await waitFor(() => expect(latestRescan).toHaveBeenCalledOnce())
    await act(async () => {})
    expect(line()).toBeUndefined()
    expect(screen.queryByTestId('read-failed')).toBeNull()
  })

  it('shows no line for a tag, and asks for none', async () => {
    renderRail(tagSignal)
    await act(async () => {})
    expect(line()).toBeUndefined()
    expect(latestRescan).not.toHaveBeenCalled()
  })

  it('says that the read failed, and reads again on Retry', async () => {
    latestRescan.mockRejectedValueOnce(new Error('database is locked'))
    renderRail(selectorSignal)
    await waitFor(() =>
      expect(screen.getByTestId('read-failed').textContent).toContain(
        'Failed to load the last rescan: database is locked'
      )
    )

    latestRescan.mockResolvedValue(finished([12, 0, 0]))
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }))
    await shows('Last rescan 5 minutes ago: 12 captures checked, none new.')
    expect(screen.queryByTestId('read-failed')).toBeNull()
  })

  // The record read before the rescan is not the last one any more.
  it('does not keep the earlier record when the read after a rescan fails', async () => {
    latestRescan.mockResolvedValueOnce(finished([12, 0, 0]))
    renderRail(selectorSignal)
    await shows('Last rescan 5 minutes ago: 12 captures checked, none new.')

    latestRescan.mockRejectedValue(new Error('database is locked'))
    fireEvent.click(screen.getByTestId('signal-rescan'))

    await waitFor(() => expect(screen.getByTestId('read-failed')).toBeTruthy())
    expect(line()).toBeUndefined()
  })

  it('reads the record again once the rescan has started', async () => {
    latestRescan.mockResolvedValueOnce(finished([12, 0, 0]))
    const { rerenderWith } = renderRail(selectorSignal)
    await shows('Last rescan 5 minutes ago: 12 captures checked, none new.')

    latestRescan.mockResolvedValue(unfinished)
    fireEvent.click(screen.getByTestId('signal-rescan'))
    await shows('Last rescan started 9 minutes ago, not finished.')

    // The Operator leaves during the pass, and comes back to the same record.
    rerenderWith(tagSignal)
    expect(line()).toBeUndefined()
    rerenderWith(selectorSignal)
    await shows('Last rescan started 9 minutes ago, not finished.')
  })

  it('does not carry one selector’s record to another, or to an edited pattern or mode', async () => {
    latestRescan.mockImplementation(async (id) => (id === 's1' ? finished([12, 0, 0]) : null))
    const { rerenderWith } = renderRail(selectorSignal)
    await shows('Last rescan 5 minutes ago: 12 captures checked, none new.')

    rerenderWith({ ...selectorSignal, id: 's2' })
    expect(line()).toBeUndefined()

    latestRescan.mockResolvedValue(null)
    rerenderWith({ ...selectorSignal, sub: 'acme ltd' })
    expect(line()).toBeUndefined()
    await waitFor(() => expect(latestRescan).toHaveBeenCalledTimes(3))
    expect(line()).toBeUndefined()

    rerenderWith({ ...selectorSignal, isRegex: true })
    expect(line()).toBeUndefined()
    await waitFor(() => expect(latestRescan).toHaveBeenCalledTimes(4))
    expect(line()).toBeUndefined()
  })
})

describe('SignalDetailRail colour picker (#472)', () => {
  const swatches = () => screen.getAllByRole('button', { name: /^Set color/ })

  // A hex reaches a screen reader as its characters, so "#22c55e" named the
  // swatch no better than the empty label the harness found.
  it('names every swatch by its colour word rather than its hex', () => {
    renderRail(tagSignal)

    expect(swatches().map((button) => button.getAttribute('aria-label'))).toEqual([
      'Set color Amber',
      'Set color Red',
      'Set color Green',
      'Set color Blue',
      'Set color Purple',
      'Set color Pink',
      'Set color Teal',
      'Set color Orange'
    ])
  })

  it('groups the swatches under the visible Color heading', () => {
    renderRail(tagSignal)

    expect(screen.getByRole('group', { name: 'Color' })).toBeTruthy()
  })

  it('exposes the tag colour as the one pressed swatch', () => {
    renderRail(tagSignal)

    const pressed = screen.getAllByRole('button', { name: /^Set color/, pressed: true })
    expect(pressed.map((button) => button.getAttribute('aria-label'))).toEqual(['Set color Green'])
    expect(screen.getAllByRole('button', { name: /^Set color/, pressed: false })).toHaveLength(7)
  })

  // aria-pressed alone leaves a sighted operator guessing, so the ring is the
  // other half of the same claim.
  it('rings the selected swatch and no other', () => {
    renderRail(tagSignal)

    const ringed = swatches().filter((button) => button.style.boxShadow !== 'none')
    expect(ringed).toHaveLength(1)
    expect(ringed[0].getAttribute('aria-label')).toBe('Set color Green')
  })

  it('moves the pressed state when the tag takes another colour', () => {
    const { rerenderWith } = renderRail(tagSignal)

    act(() => rerenderWith({ ...tagSignal, color: '#f97316' }))

    const pressed = screen.getAllByRole('button', { name: /^Set color/, pressed: true })
    expect(pressed.map((button) => button.getAttribute('aria-label'))).toEqual(['Set color Orange'])
  })

  it('writes the colour its name promises', async () => {
    const update = vi.fn(async () => ({ ...tagSignal, color: '#3b82f6' }))
    fakeBridge({
      captures: { list: vi.fn(async () => captures), getContent: vi.fn(async () => null) },
      selectors: { matchingCaptures: vi.fn(async () => []) },
      tags: { update }
    })
    renderRail(tagSignal)

    fireEvent.click(screen.getByRole('button', { name: 'Set color Blue' }))

    await waitFor(() => expect(update).toHaveBeenCalledWith({ id: 't1', color: '#3b82f6' }))
  })
})

describe('SignalDetailRail merge (#828)', () => {
  // Out of the footer slot the mock gives the export, but still on the rail:
  // the row menu is an accelerator and may not be the only route to merge.
  it('offers Merge into… for a tag and not for a selector, outside the footer', () => {
    renderRail(tagSignal)
    const merge = screen.getByTestId('signal-merge-tag')
    expect(merge.parentElement).not.toBe(screen.getByTestId('signal-export').parentElement)

    cleanup()
    renderRail(selectorSignal)
    expect(screen.queryByTestId('signal-merge-tag')).toBeNull()
  })

  // The dialog moved up to SignalsOverview when a tag row's context menu
  // gained its own Merge into… item (#701): two routes, one dialog. What the
  // rail owes is the source tag, and the whole tag rather than its id — the
  // dialog names it in its prompt.
  it('hands the selected tag up rather than opening the dialog itself', () => {
    const { onMerge } = renderRail(tagSignal)

    fireEvent.click(screen.getByTestId('signal-merge-tag'))

    expect(onMerge).toHaveBeenCalledWith(tagSignal)
    expect(screen.queryByTestId('merge-tag-dialog')).toBeNull()
  })
})

describe('SignalDetailRail when a read failed (#683)', () => {
  const failure = (what: string) => ({
    what,
    error: new Error('database is locked'),
    onRetry: vi.fn()
  })

  function renderWith(props: Partial<ComponentProps<typeof SignalDetailRail>>) {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    render(
      <QueryClientProvider client={client}>
        <SignalDetailRail
          caseId="case-1"
          signal={selectorSignal}
          captures={captures}
          totalCaptures={4}
          onToggleEnabled={vi.fn()}
          onMerge={vi.fn()}
          onExport={vi.fn()}
          {...props}
        />
      </QueryClientProvider>
    )
  }

  it('shows the failure, not the no-signals copy', () => {
    const selectorsFailure = failure('selectors')
    renderWith({ signal: null, failure: selectorsFailure })

    expect(screen.queryByText('No signals in this case')).toBeNull()
    expect(screen.getByTestId('read-failed').textContent).toContain(
      'Failed to load selectors: database is locked'
    )
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }))
    expect(selectorsFailure.onRetry).toHaveBeenCalledOnce()
  })

  it('says nothing about the Case before its signals are read', () => {
    renderWith({ signal: null, signalsRead: false })
    expect(screen.queryByText('No signals in this case')).toBeNull()
  })

  it.each([
    ['the match count', { signal: { ...selectorSignal, count: undefined, captureIds: [] } }],
    ['the recent matches', { signal: { ...selectorSignal, captureIds: undefined } }],
    ['the captures', { captures: undefined, totalCaptures: undefined }]
  ])('does not say there are no matches when %s failed', (_read, props) => {
    renderWith({ ...props, matchFailure: failure('matches') })

    expect(screen.queryByTestId('signal-appears-empty')).toBeNull()
    expect(screen.getByTestId('read-failed').textContent).toContain('Failed to load matches')
    expect(screen.getByTestId('signal-export')).toHaveProperty('disabled', false)
  })

  it('lists the captures that were read when only the count failed', () => {
    renderWith({
      signal: { ...selectorSignal, count: undefined },
      matchFailure: failure('selector match counts')
    })

    expect(screen.getByText('Page A')).toBeTruthy()
    expect(screen.getByText('Matches an unknown number of captures')).toBeTruthy()
  })
})
