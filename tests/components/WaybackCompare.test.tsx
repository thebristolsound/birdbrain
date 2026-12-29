// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { render, screen, fireEvent, cleanup, waitFor, act, within } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import type { ReactNode } from 'react'
import type { Capture } from '@shared/types'
import type { WebviewRequestsBlockedEvent } from '@shared/ipc'
import { LEGACY_HTML_PARTITION, WAYBACK_PARTITION } from '@shared/constants'
import { useAppStore } from '@renderer/stores/appStore'
import { fakeBridge, quietVpnWarning } from '../renderer/fakeBridge'

const notifyError = vi.hoisted(() => vi.fn())

vi.mock('@renderer/lib/notify', () => ({
  notify: { error: notifyError, warn: vi.fn(), success: vi.fn(), info: vi.fn() }
}))

// The MHTML viewer's own <webview> is covered by its own surface; here it stands
// in so the assertions are about the compare, not about the file: URL query.
vi.mock('@renderer/components/captures/MhtmlViewer', () => ({
  MhtmlViewer: ({ linkClicks, emptyLabel }: { linkClicks: boolean; emptyLabel?: string }) => (
    <div
      data-testid="mhtml-viewer-stub"
      data-link-clicks={String(linkClicks)}
      data-empty-label={emptyLabel}
    />
  )
}))

import { WaybackCompare } from '@renderer/components/captures/WaybackCompare'
import { WaybackPanel } from '@renderer/components/captures/WaybackPanel'

const SNAPSHOT_URL = 'https://web.archive.org/web/20260610000000/https://example.com/'

const capture: Capture = {
  id: 'cap1',
  caseId: 'case1',
  url: 'https://example.com/',
  title: 'Example',
  hash: 'h',
  timestamp: '2026-06-15T12:00:00.000Z',
  createdAt: '2026-06-15T12:00:01.000Z',
  format: 'mhtml',
  method: 'extension'
}

const LEGACY_FILE_URL = 'file:///store/case1/cap1.html'

const LOOKUP_RESULT = {
  snapshots: [
    {
      timestamp: '2026-06-10T00:00:00.000Z',
      snapshotUrl: SNAPSHOT_URL,
      originalUrl: 'https://example.com/',
      statusCode: 200,
      mimeType: 'text/html'
    }
  ],
  closestIndex: 0,
  checkedAt: '2026-06-16T12:00:00.000Z'
}

let openExternal: ReturnType<typeof vi.fn>
let wayback: { lookup: ReturnType<typeof vi.fn>; list: ReturnType<typeof vi.fn> }

function renderCompare(subject: Capture = capture) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  function Wrapper({ children }: { children: ReactNode }) {
    return <QueryClientProvider client={client}>{children}</QueryClientProvider>
  }
  return render(<WaybackCompare capture={subject} />, { wrapper: Wrapper })
}

function select(captureId = 'cap1') {
  useAppStore.getState().setWaybackSelection({
    captureId,
    snapshotUrl: SNAPSHOT_URL,
    timestamp: '2026-06-10T00:00:00.000Z'
  })
}

beforeEach(() => {
  openExternal = vi.fn().mockResolvedValue(undefined)
  wayback = {
    lookup: vi.fn().mockResolvedValue(LOOKUP_RESULT),
    list: vi.fn().mockResolvedValue([])
  }
  fakeBridge({
    wayback,
    captures: { openExternal, getHtmlUrl: vi.fn().mockResolvedValue(LEGACY_FILE_URL) },
    egress: quietVpnWarning()
  })
  useAppStore.getState().setWaybackSelection(null)
})

afterEach(() => {
  cleanup()
  notifyError.mockReset()
  useAppStore.getState().setWaybackSelection(null)
})

describe('WaybackCompare', () => {
  it('keeps the non-evidence fact on the snapshot label, with no banner over the pane', () => {
    renderCompare()
    expect(screen.getByTestId('wayback-snapshot-label').getAttribute('title')).toBe(
      'Loaded live from archive.org; not captured, hashed or stored in this case. ' +
        'Pinning records the reference only.'
    )
    const label = screen.getByTestId('wayback-snapshot-label')
    expect(label.className).not.toContain('amber')
    expect(label.parentElement?.className).not.toContain('amber')
    expect(screen.queryByText(/Live remote content/)).toBeNull()
    expect(screen.queryByText(/choose a snapshot to compare/)).toBeNull()
  })

  // The accepted drawing for #898: "Snapshot" below 420 pixels, "archive.org snapshot" from 420
  // up, and a label that never truncates. jsdom applies no container query, so the test reads
  // which words carry which rule.
  it('shortens the snapshot label below 420 pixels and never truncates it', () => {
    renderCompare()
    const label = screen.getByTestId('wayback-snapshot-label')
    const classes = (element: HTMLElement): string[] => element.className.split(' ')

    expect(classes(label)).toEqual(expect.arrayContaining(['shrink-0', 'whitespace-nowrap']))
    expect(classes(label)).not.toContain('truncate')
    expect(classes(within(label).getByText('Snapshot'))).toContain('@min-[420px]/snapshot:hidden')
    expect(classes(within(label).getByText('archive.org snapshot'))).toEqual(
      expect.arrayContaining(['hidden', '@min-[420px]/snapshot:inline'])
    )
  })

  it('renders the live capture beside the snapshot rather than a stored image', () => {
    select()
    renderCompare()

    // A link click there would swap out the page being compared (#1735, plan A6).
    expect(screen.getByTestId('mhtml-viewer-stub').dataset.linkClicks).toBe('false')
    const guest = screen.getByTestId('wayback-replay-webview')
    expect(guest.getAttribute('src')).toBe(SNAPSHOT_URL)
    expect(guest.getAttribute('partition')).toBe(WAYBACK_PARTITION)
    // Presence is truth for these attributes, so absence is the posture.
    expect(guest.getAttribute('nodeintegration')).toBeNull()
    expect(guest.getAttribute('allowpopups')).toBeNull()
    expect(guest.getAttribute('webpreferences')).toContain('sandbox=yes')
  })

  it('shows the interval between the snapshot and the capture', () => {
    select()
    renderCompare()
    expect(screen.getByText(/5d 12h before capture/)).toBeDefined()
  })

  it('holds the pane empty until a snapshot is chosen', () => {
    renderCompare()
    expect(screen.getByTestId('wayback-compare-empty')).toBeDefined()
    expect(screen.queryByTestId('wayback-replay-webview')).toBeNull()
    expect(screen.getByTestId('wayback-open-external').getAttribute('disabled')).not.toBeNull()
  })

  it('offers the archive.org lookup in the empty pane and runs it on click', async () => {
    renderCompare()
    const button = screen.getByTestId('wayback-compare-lookup')
    expect(button.textContent).toBe('Look up on archive.org')
    expect(button.getAttribute('title')).toBe('Looking up this URL discloses it to archive.org.')
    expect(wayback.lookup).not.toHaveBeenCalled()

    fireEvent.click(button)

    await waitFor(() => expect(wayback.lookup).toHaveBeenCalledWith('cap1'))
    expect(wayback.lookup).toHaveBeenCalledOnce()
  })

  it('fills the panel from the same lookup, which then loads the closest snapshot', async () => {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    render(
      <QueryClientProvider client={client}>
        <WaybackCompare capture={capture} />
        <WaybackPanel capture={capture} onClose={() => {}} />
      </QueryClientProvider>
    )

    fireEvent.click(screen.getByTestId('wayback-compare-lookup'))

    expect(await screen.findAllByTestId('wayback-snapshot-row')).toHaveLength(1)
    expect(await screen.findByTestId('wayback-replay-webview')).toBeDefined()
    expect(wayback.lookup).toHaveBeenCalledOnce()
  })

  it('leaves the empty state once a lookup started from the panel returns', async () => {
    wayback.lookup.mockResolvedValue({ ...LOOKUP_RESULT, snapshots: [], closestIndex: null })
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    render(
      <QueryClientProvider client={client}>
        <WaybackCompare capture={capture} />
        <WaybackPanel capture={capture} onClose={() => {}} />
      </QueryClientProvider>
    )

    fireEvent.click(screen.getByTestId('wayback-lookup-btn'))

    await waitFor(() => expect(screen.queryByTestId('wayback-compare-lookup')).toBeNull())
    expect(
      screen.getAllByText('archive.org listed no successful snapshot of this URL.')
    ).toHaveLength(2)
  })

  it('keeps the button after a failed lookup so it can be run again', async () => {
    wayback.lookup.mockRejectedValueOnce(new Error('offline'))
    renderCompare()

    fireEvent.click(screen.getByTestId('wayback-compare-lookup'))
    await waitFor(() => expect(wayback.lookup).toHaveBeenCalledOnce())
    await waitFor(() =>
      expect(screen.getByTestId('wayback-compare-lookup').getAttribute('disabled')).toBeNull()
    )

    fireEvent.click(screen.getByTestId('wayback-compare-lookup'))
    await waitFor(() => expect(wayback.lookup).toHaveBeenCalledTimes(2))
  })

  it('disables the button while the lookup is in flight', async () => {
    wayback.lookup.mockReturnValue(new Promise(() => {}))
    renderCompare()

    fireEvent.click(screen.getByTestId('wayback-compare-lookup'))

    await waitFor(() =>
      expect(screen.getByTestId('wayback-compare-lookup').textContent).toBe(
        'Querying the Wayback Machine…'
      )
    )
    expect(screen.getByTestId('wayback-compare-lookup').getAttribute('disabled')).not.toBeNull()
  })

  it('says so when the lookup found no snapshots', async () => {
    wayback.lookup.mockResolvedValue({ ...LOOKUP_RESULT, snapshots: [], closestIndex: null })
    renderCompare()

    fireEvent.click(screen.getByTestId('wayback-compare-lookup'))

    expect(
      await screen.findByText('archive.org listed no successful snapshot of this URL.')
    ).toBeDefined()
    expect(screen.queryByTestId('wayback-compare-lookup')).toBeNull()
  })

  it('asks for a choice once a lookup has returned snapshots and none is selected', async () => {
    renderCompare()

    fireEvent.click(screen.getByTestId('wayback-compare-lookup'))

    expect(await screen.findByText('Choose a snapshot from the list to compare.')).toBeDefined()
  })

  it('ignores a selection belonging to a different capture', () => {
    select('other-capture')
    renderCompare()
    expect(screen.getByTestId('wayback-compare-empty')).toBeDefined()
  })

  it('opens the snapshot at archive.org in the operator’s browser', async () => {
    select()
    renderCompare()

    fireEvent.click(screen.getByTestId('wayback-open-external'))

    await waitFor(() => expect(openExternal).toHaveBeenCalledWith(SNAPSHOT_URL))
  })

  it('reports a failed browser launch without naming the URL', async () => {
    const cause = new Error('EACCES')
    openExternal.mockRejectedValueOnce(cause)
    select()
    renderCompare()

    fireEvent.click(screen.getByTestId('wayback-open-external'))

    await waitFor(() => expect(notifyError).toHaveBeenCalledOnce())
    const [message, opts] = notifyError.mock.calls[0]
    expect(message).toBe("Couldn't open the link in your browser")
    expect(opts.cause).toBe(cause)
  })

  // #906. This mount is the earlier of the two the fix covers: it renders when the
  // operator opens the Wayback tab, before any archive.org lookup is requested, so
  // an `<iframe sandbox="" srcDoc>` here disclosed to third parties ahead of the
  // one disclosure the panel asks consent for.
  it('renders a pre-v11 HTML capture in a no-network guest, not a sandboxed frame', async () => {
    select()
    const { container } = renderCompare({ ...capture, format: 'html' })

    const guest = await screen.findByTestId('legacy-html-viewer')
    expect(guest.getAttribute('src')).toBe(LEGACY_FILE_URL)
    expect(guest.getAttribute('partition')).toBe(LEGACY_HTML_PARTITION)
    expect(guest.getAttribute('webpreferences')).toContain('javascript=no')
    expect(container.querySelector('iframe')).toBeNull()
    expect(screen.queryByTestId('mhtml-viewer-stub')).toBeNull()
  })

  it('says so when a legacy capture has no stored page to show', async () => {
    fakeBridge({ captures: { openExternal, getHtmlUrl: vi.fn().mockResolvedValue(null) } })
    renderCompare({ ...capture, format: 'html' })

    expect(await screen.findByText('No stored page archive available')).toBeDefined()
  })

  // #951. The missing-archive copy waits for the lookup to answer null.
  it('shows a loading state in the stored pane while a legacy page is looked up', async () => {
    const getHtmlUrl = vi.fn(() => new Promise<string | null>(() => {}))
    fakeBridge({ captures: { openExternal, getHtmlUrl } })
    renderCompare({ ...capture, format: 'html' })

    expect(await screen.findByText('Loading HTML...')).toBeDefined()
    expect(getHtmlUrl).toHaveBeenCalledWith('cap1')
    expect(screen.queryByText('No stored page archive available')).toBeNull()
  })

  describe('the count of refused requests (#898)', () => {
    let push: (event: WebviewRequestsBlockedEvent) => void

    beforeEach(() => {
      push = () => {}
      fakeBridge({
        wayback,
        captures: { openExternal, getHtmlUrl: vi.fn().mockResolvedValue(LEGACY_FILE_URL) },
        egress: quietVpnWarning(),
        onWebviewRequestsBlocked: (callback: typeof push) => {
          push = callback
          return () => {}
        }
      })
    })

    // Readies the replay guest as guest 7, as Electron does at did-attach.
    function readyGuest() {
      const guest = screen.getByTestId('wayback-replay-webview')
      Object.assign(guest, { getWebContentsId: () => 7 })
      fireEvent(guest, new Event('did-attach'))
      return guest
    }

    it('says nothing new on the line while nothing is refused', () => {
      select()
      renderCompare()
      readyGuest()
      act(() => push({ guestWebContentsId: 7, count: 0 }))

      expect(screen.queryByTestId('wayback-blocked-count')).toBeNull()
      expect(screen.queryByText(/Birdbrain/)).toBeNull()
    })

    it('shows the count, attributed to Birdbrain, once a request is refused', () => {
      select()
      renderCompare()
      const guest = readyGuest()

      act(() => push({ guestWebContentsId: 7, count: 1 }))
      const count = screen.getByTestId('wayback-blocked-count')
      expect(count.textContent).toContain('Birdbrain has blocked at least 1 request so far')
      expect(count.getAttribute('title')).toBe(
        'Birdbrain blocks requests from this snapshot to any host but web.archive.org. ' +
          "Some are the archive's own banner and analytics. " +
          'A few blocked requests from the start of a page can be missing from the count. ' +
          'A count does not show that the archived page is missing anything.'
      )
      expect(count.className).not.toContain('amber')

      act(() => push({ guestWebContentsId: 7, count: 412 }))
      fireEvent(guest, new Event('did-stop-loading'))
      expect(screen.getByTestId('wayback-blocked-count').textContent).toContain(
        'Birdbrain blocked at least 412 requests'
      )
      expect(screen.getByTestId('wayback-blocked-count').textContent).not.toContain('so far')
    })

    // #2453: the longer words need more room than the accepted drawing's 420 pixels, which the
    // label keeps. jsdom applies no container query, so the test reads the classes.
    it('gives the count a line of its own below 500 pixels, while the label keeps 420', () => {
      select()
      renderCompare()
      readyGuest()
      act(() => push({ guestWebContentsId: 7, count: 412 }))
      const classes = (element: Element | null | undefined): string[] =>
        element?.className.split(' ') ?? []
      const breakpoints = (element: Element | null | undefined): string[] =>
        classes(element).filter((name) => name.startsWith('@'))

      const count = screen.getByTestId('wayback-blocked-count')
      expect(classes(count)).toEqual(expect.arrayContaining(['order-last', 'basis-full']))
      expect(breakpoints(count)).toEqual([
        '@min-[500px]/snapshot:order-none',
        '@min-[500px]/snapshot:basis-auto',
        '@min-[500px]/snapshot:shrink-0'
      ])
      const separator = count.querySelector('[aria-hidden]')
      expect(classes(separator)).toContain('hidden')
      expect(breakpoints(separator)).toEqual(['@min-[500px]/snapshot:inline'])
      expect(classes(count.parentElement)).toContain('flex-wrap')
      expect(breakpoints(count.parentElement)).toEqual(['@min-[500px]/snapshot:flex-nowrap'])

      const label = within(screen.getByTestId('wayback-snapshot-label'))
      expect(breakpoints(label.getByText('Snapshot'))).toEqual(['@min-[420px]/snapshot:hidden'])
      expect(breakpoints(label.getByText('archive.org snapshot'))).toEqual([
        '@min-[420px]/snapshot:inline'
      ])
    })

    it('ignores the count of another guest, such as the stored page beside it', () => {
      select()
      renderCompare()
      readyGuest()

      act(() => push({ guestWebContentsId: 3, count: 12 }))

      expect(screen.queryByTestId('wayback-blocked-count')).toBeNull()
    })

    it('drops the count when another snapshot is chosen', () => {
      select()
      renderCompare()
      readyGuest()
      act(() => push({ guestWebContentsId: 7, count: 9 }))
      expect(screen.getByTestId('wayback-blocked-count')).toBeDefined()

      act(() =>
        useAppStore.getState().setWaybackSelection({
          captureId: 'cap1',
          snapshotUrl: 'https://web.archive.org/web/20250101000000/https://example.com/',
          timestamp: '2025-01-01T00:00:00.000Z'
        })
      )

      expect(screen.queryByTestId('wayback-blocked-count')).toBeNull()
    })
  })

  // #912. The guest can follow a link or the replay toolbar to another archived page.
  describe('a guest that moves to another archived page', () => {
    const SERVED = 'https://web.archive.org/web/20260610010203/https://example.com/'
    const OTHER = 'https://web.archive.org/web/20250101040506if_/https://example.com/other'
    const DIFFERENT = 'Viewing a different archived page than the selected snapshot'

    function navigate(url: string) {
      const guest = screen.getByTestId('wayback-replay-webview')
      fireEvent(guest, Object.assign(new Event('did-navigate'), { url }))
    }

    function expectSelectedLabel() {
      expect(screen.getByText('Jun 10, 2026 00:00:00 UTC · 5d 12h before capture')).toBeDefined()
      expect(screen.queryByTestId('wayback-moved')).toBeNull()
    }

    it('keeps the label through the redirect, then names the page on screen', async () => {
      select()
      const selected = useAppStore.getState().waybackSelection
      renderCompare()
      navigate(SERVED)
      expectSelectedLabel()

      navigate(OTHER)
      const moved = screen.getByTestId('wayback-moved')
      expect(moved.textContent).toContain(DIFFERENT)
      expect(within(moved).getByText(OTHER)).toBeDefined()
      expect(screen.getByText('Jan 1, 2025 04:05:06 UTC')).toBeDefined()
      expect(screen.queryByText(/Jun 10, 2026/)).toBeNull()
      expect(screen.queryByText(/before capture/)).toBeNull()
      expect(useAppStore.getState().waybackSelection).toBe(selected)

      fireEvent.click(screen.getByTestId('wayback-open-external'))
      await waitFor(() => expect(openExternal).toHaveBeenCalledExactlyOnceWith(OTHER))
    })

    it('goes back to the ordinary label and link on the first page', async () => {
      select()
      renderCompare()
      navigate(SERVED)
      navigate(OTHER)
      navigate(SERVED)

      expectSelectedLabel()
      fireEvent.click(screen.getByTestId('wayback-open-external'))
      await waitFor(() => expect(openExternal).toHaveBeenCalledExactlyOnceWith(SNAPSHOT_URL))
    })

    it('labels another chosen snapshot as itself, then follows its guest', async () => {
      select()
      renderCompare()
      navigate(SERVED)
      navigate(OTHER)
      act(() =>
        useAppStore.getState().setWaybackSelection({
          captureId: 'cap1',
          snapshotUrl: 'https://web.archive.org/web/20260611000000/https://example.com/',
          timestamp: '2026-06-11T00:00:00.000Z'
        })
      )

      expect(screen.getByText(/^Jun 11, 2026 00:00:00 UTC/)).toBeDefined()
      expect(screen.queryByTestId('wayback-moved')).toBeNull()

      // The second snapshot has a guest of its own, which can move in its turn.
      navigate('https://web.archive.org/web/20260611010203/https://example.com/')
      expect(screen.queryByTestId('wayback-moved')).toBeNull()
      navigate(OTHER)
      expect(within(screen.getByTestId('wayback-moved')).getByText(OTHER)).toBeDefined()
      fireEvent.click(screen.getByTestId('wayback-open-external'))
      await waitFor(() => expect(openExternal).toHaveBeenCalledExactlyOnceWith(OTHER))
    })

    it('shows the address and no date when the address states no full time', () => {
      const partial = 'https://web.archive.org/web/2025/https://example.com/'
      select()
      renderCompare()
      navigate(SERVED)
      navigate(partial)

      expect(within(screen.getByTestId('wayback-moved')).getByText(partial)).toBeDefined()
      expect(screen.queryByText(/UTC/)?.textContent).toBe('Jun 15, 2026 12:00:00 UTC')
    })

    it('leaves the highlighted row and a pin with the snapshot the operator chose', async () => {
      const pin = vi.fn().mockResolvedValue({ id: 'ref1' })
      fakeBridge({ wayback: { ...wayback, pin }, egress: quietVpnWarning() })
      const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
      render(
        <QueryClientProvider client={client}>
          <WaybackCompare capture={capture} />
          <WaybackPanel capture={capture} onClose={() => {}} />
        </QueryClientProvider>
      )
      fireEvent.click(screen.getByTestId('wayback-lookup-btn'))
      await screen.findByTestId('wayback-replay-webview')
      navigate(SERVED)
      navigate(OTHER)

      const row = screen.getByTestId('wayback-snapshot-row')
      const date = within(row).getByRole('button', { name: / UTC$/ })
      expect(date.getAttribute('aria-current')).toBe('true')
      fireEvent.click(within(row).getByLabelText('Pin snapshot'))
      await waitFor(() =>
        expect(pin).toHaveBeenCalledExactlyOnceWith({
          captureId: 'cap1',
          snapshot: LOOKUP_RESULT.snapshots[0],
          checkedAt: LOOKUP_RESULT.checkedAt
        })
      )
    })
  })

  // #1128. Both stored-page viewers word a missing archive the same way in this pane.
  it('gives the MHTML viewer the same missing-archive wording as the legacy one', () => {
    select()
    renderCompare()

    expect(screen.getByTestId('mhtml-viewer-stub').dataset.emptyLabel).toBe(
      'No stored page archive available'
    )
  })
})
