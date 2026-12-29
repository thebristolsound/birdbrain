// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import type { Mock } from 'vitest'
import { act, render, screen, waitFor, fireEvent, cleanup, within } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { StrictMode, type ReactNode } from 'react'
import { WaybackPanel } from '@renderer/components/captures/WaybackPanel'
import { WaybackCompare } from '@renderer/components/captures/WaybackCompare'
import { useAppStore } from '@renderer/stores/appStore'
import { settleVpnWarning, useVpnWarningStore } from '@renderer/lib/vpnWarning'
import type { Capture, WaybackRef, WaybackSnapshot } from '@shared/types'
import { fakeBridge, quietVpnWarning } from '../renderer/fakeBridge'

// Hoisted: the mock factory runs while the panel's import graph is still
// loading, which is before a plain top-level const would be initialised.
const notifyError = vi.hoisted(() => vi.fn())

vi.mock('@renderer/lib/notify', () => ({
  notify: { error: notifyError, warn: vi.fn(), success: vi.fn(), info: vi.fn() }
}))

// The stored page's own <webview> is not this file's subject.
vi.mock('@renderer/components/captures/MhtmlViewer', () => ({ MhtmlViewer: () => null }))

const CAPTURE_AT = '2026-06-15T12:00:00.000Z'

const capture: Capture = {
  id: 'cap1',
  caseId: 'case1',
  url: 'https://example.com/',
  title: 'Example',
  hash: 'h',
  timestamp: CAPTURE_AT,
  createdAt: '2026-06-15T12:00:01.000Z',
  format: 'mhtml',
  method: 'extension'
}

function snap(iso: string, extra: Partial<WaybackSnapshot> = {}): WaybackSnapshot {
  const cdx = iso.replace(/[-:TZ.]/g, '').slice(0, 14)
  return {
    timestamp: iso,
    snapshotUrl: `https://web.archive.org/web/${cdx}/https://example.com/`,
    originalUrl: 'https://example.com/',
    statusCode: 200,
    mimeType: 'text/html',
    ...extra
  }
}

// Eight snapshots one day apart, so the six-per-page footer and the pager both
// have something to do. Index 5 sits exactly on the capture time.
const SNAPSHOTS = Array.from({ length: 8 }, (_, i) =>
  snap(new Date(Date.parse(CAPTURE_AT) + (i - 5) * 86_400_000).toISOString())
)
const CLOSEST = SNAPSHOTS[5]

const LOOKUP_RESULT = {
  snapshots: SNAPSHOTS,
  closestIndex: 5,
  checkedAt: '2026-06-16T12:00:00.000Z'
}

// Older than every snapshot the lookup returns, so no result ever covers it.
const OLD_SNAPSHOT = snap('2025-01-02T03:04:05.000Z', { statusCode: 301 })

function pinned(id: string, snapshot: WaybackSnapshot): WaybackRef {
  const { timestamp, ...stored } = snapshot
  return {
    id,
    captureId: 'cap1',
    snapshotTimestamp: timestamp,
    ...stored,
    checkedAt: LOOKUP_RESULT.checkedAt,
    pinnedAt: '2026-06-16T12:01:00.000Z'
  }
}

// What main's lookup handler rejects with once the bridge has rebuilt the Error.
const archiveFailure = () =>
  Object.assign(new Error('getaddrinfo ENOTFOUND web.archive.org'), {
    code: 'WAYBACK_LOOKUP_FAILED'
  })

// A row's own button is its date and time (#685).
const dateButton = (row: HTMLElement) => within(row).getByRole('button', { name: / UTC$/ })

let wayback: Record<string, ReturnType<typeof vi.fn>>
let onClose: Mock<() => void>

function withClient(client: QueryClient) {
  return function Wrapper({ children }: { children: ReactNode }) {
    return <QueryClientProvider client={client}>{children}</QueryClientProvider>
  }
}

function renderPanel() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  const view = render(<WaybackPanel capture={capture} onClose={onClose} />, {
    wrapper: withClient(client)
  })
  return { ...view, client }
}

async function renderWithResult() {
  renderPanel()
  fireEvent.click(screen.getByTestId('wayback-lookup-btn'))
  // Not the first row to appear: a stored pin has one before the lookup answers.
  await screen.findByText(/snapshots? listed/)
}

beforeEach(() => {
  onClose = vi.fn()
  wayback = {
    lookup: vi.fn().mockResolvedValue(LOOKUP_RESULT),
    list: vi.fn().mockResolvedValue([]),
    listForCase: vi.fn().mockResolvedValue([]),
    pin: vi.fn().mockResolvedValue({ id: 'ref1' }),
    unpin: vi.fn().mockResolvedValue(true)
  }
  fakeBridge({
    wayback,
    captures: { openExternal: vi.fn().mockResolvedValue(undefined) },
    egress: quietVpnWarning()
  })
  useAppStore.getState().setWaybackSelection(null)
})

afterEach(() => {
  cleanup()
  notifyError.mockReset()
  useAppStore.getState().setWaybackSelection(null)
})

describe('WaybackPanel', () => {
  it('waits for the operator before disclosing the URL to archive.org', async () => {
    const { client } = renderPanel()
    expect(wayback.list).toHaveBeenCalled()
    await waitFor(() => expect(client.isFetching()).toBe(0))
    expect(screen.queryByTestId('wayback-pinned')).toBeNull()
    expect(screen.queryByTestId('wayback-pins-error')).toBeNull()
    expect(screen.getByTestId('wayback-lookup-btn')).toBeDefined()
    expect(screen.getByTestId('wayback-idle')).toBeDefined()
    expect(screen.getByTestId('wayback-summary').textContent).toBe('Not looked up yet')
    expect(wayback.lookup).not.toHaveBeenCalled()
  })

  it('claims no snapshot count in the footer before a lookup (#889)', () => {
    renderPanel()
    expect(screen.getByTestId('wayback-footer').textContent).toBe('Not looked up yet')
  })

  it('reports zero snapshots in the footer once a lookup found none', async () => {
    wayback.lookup.mockResolvedValue({ snapshots: [], closestIndex: null, checkedAt: CAPTURE_AT })
    renderPanel()
    fireEvent.click(screen.getByTestId('wayback-lookup-btn'))
    await screen.findByTestId('wayback-empty')
    expect(screen.getByTestId('wayback-summary').textContent).toBe('No successful snapshot')
    expect(screen.getByTestId('wayback-footer').textContent).toMatch(
      /^0 snapshots listed · 0 in range · checked /
    )
  })

  it('carries the archive.org disclosure on the look-up control, not as a standing line', () => {
    renderPanel()
    expect(screen.getByTestId('wayback-lookup-btn').getAttribute('title')).toBe(
      'Look up. Looking up this URL discloses it to archive.org.'
    )
    expect(screen.queryByText(/Corroboration only/)).toBeNull()
  })

  it('runs the lookup on click and pages the results six at a time', async () => {
    await renderWithResult()

    await waitFor(() => expect(wayback.lookup).toHaveBeenCalledWith('cap1'))
    expect(screen.getAllByTestId('wayback-snapshot-row')).toHaveLength(6)
    expect(screen.getByTestId('wayback-footer').textContent).toContain('8 snapshots listed')
    expect(screen.getByTestId('wayback-summary').textContent).toBe(
      '8 snapshots · closest 0m after capture'
    )

    fireEvent.click(screen.getByTestId('wayback-next-page'))
    expect(screen.getAllByTestId('wayback-snapshot-row')).toHaveLength(2)

    fireEvent.click(screen.getByTestId('wayback-prev-page'))
    expect(screen.getAllByTestId('wayback-snapshot-row')).toHaveLength(6)
  })

  it('loads the closest snapshot into the compare selection on arrival', async () => {
    await renderWithResult()

    await waitFor(() =>
      expect(useAppStore.getState().waybackSelection).toEqual({
        captureId: 'cap1',
        snapshotUrl: CLOSEST.snapshotUrl,
        timestamp: CLOSEST.timestamp
      })
    )
  })

  it('moves the compare selection to a row the operator clicks', async () => {
    await renderWithResult()
    const rows = screen.getAllByTestId('wayback-snapshot-row')

    fireEvent.click(rows[0])

    expect(useAppStore.getState().waybackSelection?.snapshotUrl).toBe(SNAPSHOTS[0].snapshotUrl)
    expect(dateButton(rows[0]).getAttribute('aria-current')).toBe('true')
    expect(dateButton(rows[1]).getAttribute('aria-current')).toBe('false')

    fireEvent.click(dateButton(rows[1]))
    expect(useAppStore.getState().waybackSelection?.snapshotUrl).toBe(SNAPSHOTS[1].snapshotUrl)
  })

  it('selects a row from the keyboard as well as the pointer', async () => {
    await renderWithResult()
    const rows = screen.getAllByTestId('wayback-snapshot-row')

    expect(fireEvent.keyDown(dateButton(rows[1]), { key: 'Enter' })).toBe(false)
    expect(useAppStore.getState().waybackSelection?.snapshotUrl).toBe(SNAPSHOTS[1].snapshotUrl)

    expect(fireEvent.keyDown(dateButton(rows[2]), { key: ' ' })).toBe(false)
    expect(useAppStore.getState().waybackSelection?.snapshotUrl).toBe(SNAPSHOTS[2].snapshotUrl)

    fireEvent.keyDown(dateButton(rows[3]), { key: 'Escape' })
    expect(useAppStore.getState().waybackSelection?.snapshotUrl).toBe(SNAPSHOTS[2].snapshotUrl)

    // A click leaves the focus on the row itself, so its keys work there too.
    expect(fireEvent.keyDown(rows[3], { key: 'Enter' })).toBe(false)
    expect(useAppStore.getState().waybackSelection?.snapshotUrl).toBe(SNAPSHOTS[3].snapshotUrl)
  })

  it('puts no control under a button, in the pinned list and in the results (#685)', async () => {
    wayback.list.mockResolvedValue([pinned('ref-old', OLD_SNAPSHOT)])
    await renderWithResult()
    await screen.findByTestId('wayback-pinned')

    // The pinned row is drawn above the results.
    const rows = screen.getAllByTestId('wayback-snapshot-row')
    for (const [row, pin] of [
      [rows[0], 'Unpin snapshot'],
      [rows[1], 'Pin snapshot']
    ] as const) {
      for (const control of [
        within(row).getByRole('button', { name: pin }),
        within(row).getByRole('button', { name: 'Open snapshot' }),
        dateButton(row)
      ]) {
        expect(control.parentElement?.closest('button, [role="button"]')).toBeNull()
      }
      // Tab goes to the date and skips the row, which a click still focuses.
      expect(row.getAttribute('tabindex')).toBe('-1')
    }
  })

  it('lists the pinned snapshots and the results, each described by its row (#685)', async () => {
    wayback.list.mockResolvedValue([pinned('ref-old', OLD_SNAPSHOT)])
    await renderWithResult()
    await screen.findByTestId('wayback-pinned')

    const pinnedList = screen.getByRole('list', { name: 'Pinned, not in the lookup results' })
    const results = screen.getByRole('list', { name: 'Snapshots' })
    for (const [list, count] of [
      [pinnedList, 1],
      [results, 6]
    ] as const) {
      const items = within(list).getAllByRole('listitem')
      expect(items).toEqual([...list.children])
      expect(items).toHaveLength(count)
      expect(within(items[0]).getAllByTestId('wayback-snapshot-row')).toHaveLength(1)
    }
    within(pinnedList).getByRole('button', {
      name: 'Jan 2, 2025 03:04:05 UTC',
      description: /^text\/html 301 .+/
    })
    within(results).getByRole('button', { description: /^closest text\/html 200 .+/ })
  })

  it('has no list while it has no snapshot to show (#685)', async () => {
    wayback.lookup.mockResolvedValue({ snapshots: [], closestIndex: null, checkedAt: CAPTURE_AT })
    renderPanel()
    fireEvent.click(screen.getByTestId('wayback-lookup-btn'))
    await screen.findByTestId('wayback-empty')
    expect(screen.queryByRole('list')).toBeNull()
  })

  it('leaves the selection alone when Enter or Space is pressed on a control inside the row', async () => {
    await renderWithResult()
    const before = useAppStore.getState().waybackSelection
    expect(before?.snapshotUrl).toBe(CLOSEST.snapshotUrl)
    const row = within(screen.getAllByTestId('wayback-snapshot-row')[0])

    for (const control of [
      row.getByLabelText('Pin snapshot'),
      row.getByLabelText('Open snapshot')
    ]) {
      for (const key of ['Enter', ' ']) {
        // False means the row called preventDefault, which stops the button's own activation.
        expect(fireEvent.keyDown(control, { key })).toBe(true)
        expect(useAppStore.getState().waybackSelection).toEqual(before)
      }
    }
  })

  it('filters the list without querying archive.org again', async () => {
    wayback.lookup.mockResolvedValue({
      snapshots: [
        snap('2026-06-14T00:00:00.000Z', { mimeType: 'application/pdf', statusCode: 404 }),
        ...SNAPSHOTS
      ],
      closestIndex: 6,
      checkedAt: LOOKUP_RESULT.checkedAt
    })
    await renderWithResult()

    fireEvent.change(screen.getByLabelText('Filter snapshots'), { target: { value: 'pdf' } })

    expect(screen.getAllByTestId('wayback-snapshot-row')).toHaveLength(1)
    expect(wayback.lookup).toHaveBeenCalledTimes(1)
  })

  it('narrows to a preset range and reports an empty range distinctly', async () => {
    await renderWithResult()

    // Every snapshot is within a few days of the capture, so ±30 days keeps them
    // all; a year that contains none of them empties the list.
    fireEvent.click(screen.getByRole('button', { name: '±30 days of capture' }))
    expect(screen.getAllByTestId('wayback-snapshot-row')).toHaveLength(6)

    fireEvent.click(screen.getByTestId('wayback-calendar-toggle'))
    const calendar = screen.getByTestId('wayback-calendar')
    expect(calendar.textContent).toContain('Range: capture date ± 30d')
    fireEvent.click(screen.getByLabelText('Previous month'))
    fireEvent.click(screen.getByLabelText('May 2026 3'))
    expect(calendar.textContent).toContain('Pick the end of the range')
    fireEvent.click(screen.getByLabelText('May 2026 5'))
    fireEvent.click(screen.getByTestId('wayback-calendar-apply'))

    expect(screen.queryAllByTestId('wayback-snapshot-row')).toHaveLength(0)
    expect(screen.getByTestId('wayback-empty').textContent).toContain('No snapshots in this range')
    expect(screen.getByTestId('wayback-footer').textContent).toContain('0 in range')
  })

  it('does not bring back an abandoned custom range when Apply follows a preset with no pick', async () => {
    await renderWithResult()
    const toggle = screen.getByTestId('wayback-calendar-toggle')

    fireEvent.click(toggle)
    fireEvent.click(screen.getByLabelText('June 2026 11'))
    fireEvent.click(screen.getByLabelText('June 2026 12'))
    fireEvent.click(screen.getByTestId('wayback-calendar-apply'))
    expect(toggle.textContent).toBe('Jun 11, 2026 – Jun 12, 2026')
    expect(screen.getByTestId('wayback-footer').textContent).toContain('2 in range')

    fireEvent.click(screen.getByRole('button', { name: 'All time', pressed: false }))
    fireEvent.click(toggle)
    fireEvent.click(screen.getByTestId('wayback-calendar-apply'))

    expect(toggle.textContent).toBe('All time')
    expect(screen.getByTestId('wayback-footer').textContent).toContain('8 in range')
    expect(screen.getByRole('button', { name: 'All time', pressed: true })).toBeDefined()
    expect(screen.getAllByTestId('wayback-snapshot-row')).toHaveLength(6)
  })

  it('reopens the calendar with no leftover pick after a preset', async () => {
    await renderWithResult()
    const toggle = screen.getByTestId('wayback-calendar-toggle')
    const highlighted = (label: string): boolean =>
      /bg-accent/.test(screen.getByLabelText(label).className)

    fireEvent.click(toggle)
    fireEvent.click(screen.getByLabelText('June 2026 11'))
    expect(highlighted('June 2026 11')).toBe(true)
    fireEvent.click(screen.getByRole('button', { name: 'All time', pressed: true }))
    fireEvent.click(toggle)

    const calendar = screen.getByTestId('wayback-calendar')
    expect(calendar.textContent).not.toContain('Pick the end of the range')
    expect(calendar.textContent).toContain('Range: all snapshots')
    expect(highlighted('June 2026 11')).toBe(false)

    fireEvent.click(screen.getByLabelText('June 2026 14'))
    expect(calendar.textContent).toContain('Pick the end of the range')
    fireEvent.click(screen.getByLabelText('June 2026 15'))
    fireEvent.click(screen.getByTestId('wayback-calendar-apply'))
    expect(toggle.textContent).toBe('Jun 14, 2026 – Jun 15, 2026')
  })

  it('jumps to the page holding the closest snapshot', async () => {
    await renderWithResult()

    fireEvent.click(screen.getByTestId('wayback-next-page'))
    expect(screen.getAllByTestId('wayback-snapshot-row')).toHaveLength(2)

    fireEvent.click(screen.getByTestId('wayback-jump-closest'))
    const rows = screen.getAllByTestId('wayback-snapshot-row')
    expect(rows).toHaveLength(6)
    expect(rows.some((row) => within(row).queryByText('closest'))).toBe(true)
  })

  it('pins a snapshot with the lookup time that produced it', async () => {
    await renderWithResult()

    fireEvent.click(screen.getAllByLabelText('Pin snapshot')[0])

    await waitFor(() =>
      expect(wayback.pin).toHaveBeenCalledWith({
        captureId: 'cap1',
        snapshot: SNAPSHOTS[0],
        checkedAt: LOOKUP_RESULT.checkedAt
      })
    )
  })

  it('unpins through the same control when the snapshot is already pinned', async () => {
    wayback.list.mockResolvedValue([
      {
        id: 'ref1',
        captureId: 'cap1',
        snapshotTimestamp: SNAPSHOTS[0].timestamp,
        snapshotUrl: SNAPSHOTS[0].snapshotUrl,
        originalUrl: 'https://example.com/',
        checkedAt: LOOKUP_RESULT.checkedAt,
        pinnedAt: '2026-06-16T12:01:00.000Z',
        statusCode: 200
      }
    ])
    await renderWithResult()

    const unpin = await screen.findByLabelText('Unpin snapshot')
    fireEvent.click(unpin)

    await waitFor(() => expect(wayback.unpin).toHaveBeenCalledWith('ref1'))
    expect(wayback.pin).not.toHaveBeenCalled()
  })

  it('opens a snapshot in the browser and reports a failed launch', async () => {
    // Held so the assertion can be on identity: the handler must pass the
    // original rejection through as `cause`, not a rewrapped stand-in.
    const cause = new Error('EACCES')
    const openExternal = vi.fn(async () => {
      throw cause
    })
    fakeBridge({ wayback, captures: { openExternal }, egress: quietVpnWarning() })
    await renderWithResult()

    fireEvent.click(screen.getAllByLabelText('Open snapshot')[0])

    await waitFor(() => expect(notifyError).toHaveBeenCalledOnce())
    const [message, opts] = notifyError.mock.calls[0]
    // Exact match, not a substring: notify keys its toast id off the message, so
    // a message that grew the URL would stack a separate toast per snapshot.
    expect(message).toBe("Couldn't open the link in your browser")
    expect(opts.cause).toBe(cause)
    expect(openExternal).toHaveBeenCalledWith(SNAPSHOTS[0].snapshotUrl)
  })

  it('shows the loading, error and no-results states', async () => {
    let resolveLookup: (value: unknown) => void = () => {}
    const pending = new Promise((resolve) => {
      resolveLookup = resolve
    })
    wayback.lookup.mockReturnValueOnce(pending)
    renderPanel()
    fireEvent.click(screen.getByTestId('wayback-lookup-btn'))
    expect(await screen.findByTestId('wayback-loading')).toBeDefined()

    resolveLookup({ snapshots: [], closestIndex: null, checkedAt: LOOKUP_RESULT.checkedAt })
    expect(await screen.findByTestId('wayback-empty')).toBeDefined()
    expect(screen.getByTestId('wayback-empty').textContent).toBe(
      'archive.org listed no successful snapshot of this URL.'
    )
    expect(screen.getByTestId('wayback-summary').textContent).toBe('No successful snapshot')

    wayback.lookup.mockRejectedValueOnce(new Error('boom'))
    fireEvent.click(screen.getByTestId('wayback-lookup-btn'))
    expect(await screen.findByTestId('wayback-error')).toBeDefined()
  })

  it('says the lookup failed, with no raw error, when the first lookup fails', async () => {
    wayback.lookup.mockRejectedValueOnce(archiveFailure())
    renderPanel()
    fireEvent.click(screen.getByTestId('wayback-lookup-btn'))

    const error = await screen.findByTestId('wayback-error')
    expect(screen.getByTestId('wayback-summary').textContent).toBe('Lookup failed')
    expect(screen.getByTestId('wayback-footer').textContent).toBe('Lookup failed')
    expect(error.textContent).not.toContain('ENOTFOUND')
    expect(error.textContent).toBe(
      'The lookup failed. The Wayback Machine could not be reached or answered with an error. ' +
        'Check the connection, then look up again.'
    )
  })

  it('still says the lookup failed while a retry runs and after the retry is stopped', async () => {
    const checkVpnWarning = vi.fn().mockResolvedValue({ caseId: 'case1', warn: false })
    fakeBridge({ wayback, egress: { checkVpnWarning } })
    wayback.lookup.mockRejectedValueOnce(archiveFailure())
    renderPanel()
    fireEvent.click(screen.getByTestId('wayback-lookup-btn'))
    await screen.findByTestId('wayback-error')

    checkVpnWarning.mockResolvedValue({ caseId: 'case1', warn: true, canMute: true })
    fireEvent.click(screen.getByTestId('wayback-lookup-btn'))
    await waitFor(() => expect(useVpnWarningStore.getState().open).toBe(true))
    expect(screen.getByTestId('wayback-loading')).toBeDefined()
    expect(screen.getByTestId('wayback-summary').textContent).toBe('Lookup failed')
    expect(screen.getByTestId('wayback-footer').textContent).toBe('Lookup failed')

    await act(async () => settleVpnWarning('dismiss'))
    const error = await screen.findByTestId('wayback-error')
    expect(error.textContent).toBe(
      'The lookup failed, and the retry was stopped at the VPN warning. Look up again.'
    )
    expect(screen.getByTestId('wayback-summary').textContent).toBe('Lookup failed')
    expect(screen.getByTestId('wayback-footer').textContent).toBe('Lookup failed')
    expect(screen.queryByTestId('wayback-idle')).toBeNull()
    expect(wayback.lookup).toHaveBeenCalledTimes(1)
  })

  it('does not blame the Wayback Machine when the VPN check itself fails', async () => {
    const checkVpnWarning = vi.fn().mockRejectedValue(new Error('no answer'))
    fakeBridge({ wayback, egress: { checkVpnWarning } })
    renderPanel()
    fireEvent.click(screen.getByTestId('wayback-lookup-btn'))

    const error = await screen.findByTestId('wayback-error')
    expect(error.textContent).toBe(
      'The lookup failed. Birdbrain could not make the request. Look up again.'
    )
    expect(wayback.lookup).not.toHaveBeenCalled()
  })

  it('keeps the earlier count and age when a repeat lookup fails', async () => {
    await renderWithResult()
    const summary = screen.getByTestId('wayback-summary').textContent
    const footer = screen.getByTestId('wayback-footer').textContent
    expect(footer).toMatch(/^8 snapshots listed · 8 in range · checked /)

    wayback.lookup.mockRejectedValueOnce(archiveFailure())
    fireEvent.click(screen.getByTestId('wayback-lookup-btn'))

    const error = await screen.findByTestId('wayback-error')
    expect(error.textContent).toMatch(/^The latest lookup failed\. /)
    expect(error.textContent).not.toContain('ENOTFOUND')
    expect(screen.getByTestId('wayback-summary').textContent).toBe(summary)
    expect(screen.getByTestId('wayback-footer').textContent).toBe(footer)
  })

  it('closes through the panel header', () => {
    renderPanel()
    fireEvent.click(screen.getByTestId('wayback-panel-close'))
    expect(onClose).toHaveBeenCalledOnce()
  })
})

it('runs the snapshot menu against the clicked row without changing comparison on right-click', async () => {
  await renderWithResult()
  const initial = useAppStore.getState().waybackSelection?.snapshotUrl
  const row = screen.getAllByTestId('wayback-snapshot-row')[0]
  fireEvent.contextMenu(row)
  expect(await screen.findByRole('menu')).toBeDefined()
  expect(useAppStore.getState().waybackSelection?.snapshotUrl).toBe(initial)
  fireEvent.click(screen.getByRole('menuitem', { name: 'Pin to case' }))
  await waitFor(() => expect(wayback.pin).toHaveBeenCalled())
  expect(wayback.pin.mock.calls[0][0]).toMatchObject({
    captureId: capture.id,
    snapshot: SNAPSHOTS[0]
  })

  fireEvent.contextMenu(row)
  fireEvent.click(await screen.findByRole('menuitem', { name: 'Compare with your capture' }))
  expect(useAppStore.getState().waybackSelection?.snapshotUrl).toBe(SNAPSHOTS[0].snapshotUrl)
})

it('copies and opens the snapshot archive URL from its context menu', async () => {
  const writeText = vi.fn().mockResolvedValue(undefined)
  const openExternal = vi.fn().mockResolvedValue(undefined)
  Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText } })
  fakeBridge({ wayback, captures: { openExternal }, egress: quietVpnWarning() })
  await renderWithResult()
  const row = screen.getAllByTestId('wayback-snapshot-row')[0]
  fireEvent.contextMenu(row)
  fireEvent.click(await screen.findByRole('menuitem', { name: 'Copy snapshot URL' }))
  await waitFor(() => expect(writeText).toHaveBeenCalledWith(SNAPSHOTS[0].snapshotUrl))
  fireEvent.contextMenu(row)
  fireEvent.click(await screen.findByRole('menuitem', { name: 'Open at archive.org' }))
  await waitFor(() => expect(openExternal).toHaveBeenCalledWith(SNAPSHOTS[0].snapshotUrl))
})

describe('pinned references (#914)', () => {
  const pinnedSection = () => within(screen.getByTestId('wayback-pinned'))
  const pinnedRows = () => pinnedSection().getAllByTestId('wayback-snapshot-row')

  it('lists pinned references before any lookup, without contacting archive.org', async () => {
    const egress = quietVpnWarning()
    fakeBridge({ wayback, egress })
    wayback.list.mockResolvedValue([pinned('ref-old', OLD_SNAPSHOT)])
    renderPanel()

    await screen.findByTestId('wayback-pinned')
    expect(screen.queryByTestId('wayback-pins-error')).toBeNull()
    const [row] = pinnedRows()
    expect(screen.getAllByRole('heading').map((h) => h.textContent)).toEqual(['Pinned to case'])
    expect(row.textContent).toContain('Jan 2, 2025')
    expect(row.textContent).toContain('03:04:05 UTC')
    expect(row.textContent).toContain('301')
    expect(row.textContent).toContain('text/html')
    expect(screen.getByTestId('wayback-summary').textContent).toBe('Not looked up yet')
    expect(screen.getByTestId('wayback-footer').textContent).toBe('Not looked up yet')

    fireEvent.click(within(row).getByLabelText('Unpin snapshot'))
    await waitFor(() => expect(wayback.unpin).toHaveBeenCalledExactlyOnceWith('ref-old'))
    expect(wayback.pin).not.toHaveBeenCalled()
    expect(wayback.lookup).not.toHaveBeenCalled()
    expect(egress.checkVpnWarning).not.toHaveBeenCalled()
    expect(useAppStore.getState().waybackSelection).toBeNull()
  })

  it('opens a pinned snapshot, and selects it from the keyboard, before any lookup', async () => {
    const openExternal = vi.fn().mockResolvedValue(undefined)
    fakeBridge({ wayback, captures: { openExternal }, egress: quietVpnWarning() })
    wayback.list.mockResolvedValue([pinned('ref-old', OLD_SNAPSHOT)])
    renderPanel()
    await screen.findByTestId('wayback-pinned')
    const [row] = pinnedRows()

    fireEvent.click(within(row).getByLabelText('Open snapshot'))
    await waitFor(() => expect(openExternal).toHaveBeenCalledWith(OLD_SNAPSHOT.snapshotUrl))
    expect(fireEvent.keyDown(within(row).getByLabelText('Unpin snapshot'), { key: ' ' })).toBe(true)
    expect(useAppStore.getState().waybackSelection).toBeNull()

    fireEvent.keyDown(dateButton(row), { key: 'Enter' })
    await waitFor(() =>
      expect(useAppStore.getState().waybackSelection).toEqual({
        captureId: 'cap1',
        snapshotUrl: OLD_SNAPSHOT.snapshotUrl,
        timestamp: OLD_SNAPSHOT.timestamp
      })
    )
    expect(wayback.lookup).not.toHaveBeenCalled()
  })

  it('does not mark a pinned row chosen on another Capture that pins the same snapshot', async () => {
    wayback.list.mockResolvedValue([pinned('ref-old', OLD_SNAPSHOT)])
    useAppStore.getState().setWaybackSelection({
      captureId: 'cap2',
      snapshotUrl: OLD_SNAPSHOT.snapshotUrl,
      timestamp: OLD_SNAPSHOT.timestamp
    })
    renderPanel()
    await screen.findByTestId('wayback-pinned')

    expect(dateButton(pinnedRows()[0]).getAttribute('aria-current')).toBe('false')
  })

  it('passes the VPN warning before a pinned row is selected for replay', async () => {
    const checkVpnWarning = vi.fn(async () => ({ caseId: 'case1', warn: true, canMute: true }))
    const answerVpnWarning = vi.fn(async () => undefined)
    fakeBridge({ wayback, egress: { checkVpnWarning, answerVpnWarning } })
    wayback.list.mockResolvedValue([pinned('ref-old', OLD_SNAPSHOT)])
    renderPanel()
    await screen.findByTestId('wayback-pinned')

    fireEvent.click(dateButton(pinnedRows()[0]))
    await waitFor(() => expect(useVpnWarningStore.getState().open).toBe(true))
    expect(checkVpnWarning).toHaveBeenCalledExactlyOnceWith({ captureId: 'cap1' }, 'site')
    expect(useAppStore.getState().waybackSelection).toBeNull()
    await act(async () => settleVpnWarning('dismiss'))
    expect(useAppStore.getState().waybackSelection).toBeNull()

    fireEvent.click(pinnedRows()[0])
    await waitFor(() => expect(useVpnWarningStore.getState().open).toBe(true))
    await act(async () => settleVpnWarning('continue'))
    await waitFor(() =>
      expect(useAppStore.getState().waybackSelection?.snapshotUrl).toBe(OLD_SNAPSHOT.snapshotUrl)
    )
    expect(dateButton(pinnedRows()[0]).getAttribute('aria-current')).toBe('true')
    expect(wayback.lookup).not.toHaveBeenCalled()
  })

  it('selects nothing and says so when the VPN check itself fails', async () => {
    const cause = new Error('no answer')
    fakeBridge({ wayback, egress: { checkVpnWarning: vi.fn().mockRejectedValue(cause) } })
    wayback.list.mockResolvedValue([pinned('ref-old', OLD_SNAPSHOT)])
    renderPanel()
    await screen.findByTestId('wayback-pinned')

    fireEvent.click(pinnedRows()[0])

    await waitFor(() =>
      expect(notifyError).toHaveBeenCalledExactlyOnceWith(
        "Couldn't complete the VPN check, so the snapshot was not loaded",
        { cause }
      )
    )
    expect(useAppStore.getState().waybackSelection).toBeNull()
  })

  it('keeps a later choice when the check for an earlier pinned row answers after it', async () => {
    wayback.list.mockResolvedValue([pinned('ref-old', OLD_SNAPSHOT)])
    await renderWithResult()
    await screen.findByTestId('wayback-pinned')
    let answer: (value: unknown) => void = () => {}
    const checkVpnWarning = vi.fn(() => new Promise((resolve) => (answer = resolve)))
    fakeBridge({ wayback, egress: { checkVpnWarning } })

    fireEvent.click(pinnedRows()[0])
    await waitFor(() => expect(checkVpnWarning).toHaveBeenCalled())
    fireEvent.click(screen.getAllByTestId('wayback-snapshot-row')[1])
    await act(async () => answer({ caseId: 'case1', warn: false, canMute: false }))

    expect(useAppStore.getState().waybackSelection?.snapshotUrl).toBe(SNAPSHOTS[0].snapshotUrl)
  })

  it.each([
    ['the panel closed', 'close'],
    ['the Capture changed', 'change']
  ])('drops a pinned choice whose check answers after %s', async (_, leave) => {
    let answer: (value: unknown) => void = () => {}
    const checkVpnWarning = vi.fn(() => new Promise((resolve) => (answer = resolve)))
    fakeBridge({ wayback, egress: { checkVpnWarning } })
    wayback.list.mockResolvedValue([pinned('ref-old', OLD_SNAPSHOT)])
    const { rerender, unmount } = renderPanel()
    await screen.findByTestId('wayback-pinned')

    fireEvent.click(pinnedRows()[0])
    await waitFor(() => expect(checkVpnWarning).toHaveBeenCalled())
    if (leave === 'close') unmount()
    else rerender(<WaybackPanel capture={{ ...capture, id: 'cap2' }} onClose={onClose} />)
    await act(async () => answer({ caseId: 'case1', warn: false, canMute: false }))

    expect(useAppStore.getState().waybackSelection).toBeNull()
  })

  it('says nothing about a failed check for a pinned row the operator has moved on from', async () => {
    wayback.list.mockResolvedValue([pinned('ref-old', OLD_SNAPSHOT)])
    await renderWithResult()
    await screen.findByTestId('wayback-pinned')
    let fail: (cause: Error) => void = () => {}
    const checkVpnWarning = vi.fn(() => new Promise((_, reject) => (fail = reject)))
    fakeBridge({ wayback, egress: { checkVpnWarning } })

    fireEvent.click(pinnedRows()[0])
    await waitFor(() => expect(checkVpnWarning).toHaveBeenCalled())
    fireEvent.click(screen.getAllByTestId('wayback-snapshot-row')[1])
    await act(async () => fail(new Error('no answer')))

    expect(notifyError).not.toHaveBeenCalled()
  })

  it('asks once for two quick clicks on a pinned row, and again after a stop or a failure', async () => {
    const warn = { caseId: 'case1', warn: true, canMute: true }
    const checkVpnWarning = vi.fn().mockResolvedValue(warn)
    const answerVpnWarning = vi.fn(async () => undefined)
    fakeBridge({ wayback, egress: { checkVpnWarning, answerVpnWarning } })
    wayback.list.mockResolvedValue([pinned('ref-old', OLD_SNAPSHOT)])
    renderPanel()
    await screen.findByTestId('wayback-pinned')

    fireEvent.click(pinnedRows()[0])
    fireEvent.click(pinnedRows()[0])
    await waitFor(() => expect(useVpnWarningStore.getState().open).toBe(true))
    await act(async () => settleVpnWarning('dismiss'))
    expect(useVpnWarningStore.getState().open).toBe(false)
    expect(checkVpnWarning).toHaveBeenCalledTimes(1)

    checkVpnWarning.mockRejectedValueOnce(new Error('no answer'))
    fireEvent.click(pinnedRows()[0])
    await waitFor(() => expect(notifyError).toHaveBeenCalledOnce())

    fireEvent.click(pinnedRows()[0])
    await waitFor(() => expect(useVpnWarningStore.getState().open).toBe(true))
    await act(async () => settleVpnWarning('continue'))
    await waitFor(() =>
      expect(useAppStore.getState().waybackSelection?.snapshotUrl).toBe(OLD_SNAPSHOT.snapshotUrl)
    )
  })

  it('keeps a pin the lookup did not return visible and unpinnable', async () => {
    wayback.list.mockResolvedValue([pinned('ref-old', OLD_SNAPSHOT)])
    await renderWithResult()
    await screen.findByText('closest')
    expect(screen.getByTestId('wayback-summary').textContent).toBe(
      '8 snapshots · closest 0m after capture'
    )
    expect(screen.getByTestId('wayback-footer').textContent).toContain(
      '8 snapshots listed · 8 in range'
    )

    expect(screen.getAllByRole('heading').map((h) => h.textContent)).toEqual([
      'Pinned, not in the lookup results',
      'Lookup results'
    ])

    fireEvent.click(screen.getByTestId('wayback-next-page'))
    expect(pinnedRows()).toHaveLength(1)
    fireEvent.click(screen.getByRole('button', { name: '±30 days of capture' }))
    expect(pinnedRows()).toHaveLength(1)
    fireEvent.change(screen.getByLabelText('Filter snapshots'), { target: { value: 'no match' } })
    expect(screen.getByTestId('wayback-empty')).toBeDefined()
    expect(pinnedRows()).toHaveLength(1)

    fireEvent.click(pinnedSection().getByLabelText('Unpin snapshot'))
    await waitFor(() => expect(wayback.unpin).toHaveBeenCalledExactlyOnceWith('ref-old'))
    expect(wayback.pin).not.toHaveBeenCalled()
  })

  it('puts no results heading over an empty list after a failed repeat lookup', async () => {
    wayback.list.mockResolvedValue([pinned('ref-old', OLD_SNAPSHOT)])
    wayback.lookup.mockResolvedValueOnce({
      snapshots: [],
      closestIndex: null,
      checkedAt: LOOKUP_RESULT.checkedAt
    })
    renderPanel()
    await screen.findByTestId('wayback-pinned')
    fireEvent.click(screen.getByTestId('wayback-lookup-btn'))
    await screen.findByTestId('wayback-empty')
    expect(screen.getByRole('heading', { name: 'Lookup results' })).toBeDefined()

    wayback.lookup.mockRejectedValueOnce(new Error('offline'))
    fireEvent.click(screen.getByTestId('wayback-lookup-btn'))
    await screen.findByTestId('wayback-error')
    expect(screen.queryByTestId('wayback-empty')).toBeNull()
    expect(screen.queryByRole('heading', { name: 'Lookup results' })).toBeNull()
  })

  it('shows a snapshot that is pinned and returned once', async () => {
    wayback.list.mockResolvedValue([pinned('ref1', SNAPSHOTS[0])])
    await renderWithResult()
    await screen.findByText('closest')

    expect(screen.getAllByTestId('wayback-snapshot-row')).toHaveLength(6)
    expect(screen.getAllByLabelText('Unpin snapshot')).toHaveLength(1)
    expect(screen.queryByRole('heading')).toBeNull()
    expect(screen.queryByTestId('wayback-pinned')).toBeNull()

    fireEvent.click(screen.getByTestId('wayback-next-page'))
    expect(screen.queryByLabelText('Unpin snapshot')).toBeNull()
    fireEvent.change(screen.getByLabelText('Filter snapshots'), { target: { value: 'no match' } })
    expect(screen.queryByLabelText('Unpin snapshot')).toBeNull()
    expect(screen.queryByTestId('wayback-pinned')).toBeNull()
  })

  it('shows every pin while a lookup runs and after one fails', async () => {
    wayback.list.mockResolvedValue([pinned('ref1', SNAPSHOTS[0]), pinned('ref-old', OLD_SNAPSHOT)])
    let failLookup: (cause: Error) => void = () => {}
    const runningLookup = () =>
      wayback.lookup.mockReturnValueOnce(new Promise((_, reject) => (failLookup = reject)))
    renderPanel()
    await screen.findByTestId('wayback-pinned')

    runningLookup()
    fireEvent.click(screen.getByTestId('wayback-lookup-btn'))
    await screen.findByTestId('wayback-loading')
    expect(pinnedRows()).toHaveLength(2)
    failLookup(new Error('offline'))
    await screen.findByTestId('wayback-error')
    expect(pinnedRows()).toHaveLength(2)

    fireEvent.click(screen.getByTestId('wayback-lookup-btn'))
    await screen.findByText('closest')
    expect(pinnedRows()).toHaveLength(1)

    runningLookup()
    fireEvent.click(screen.getByTestId('wayback-lookup-btn'))
    await screen.findByTestId('wayback-loading')
    expect(pinnedRows()).toHaveLength(2)
    failLookup(new Error('offline'))
    await screen.findByTestId('wayback-error')
    expect(pinnedRows()).toHaveLength(1)
    expect(screen.getAllByLabelText('Unpin snapshot')).toHaveLength(2)
  })

  it('gives two references to one snapshot an Unpin each', async () => {
    wayback.list.mockResolvedValue([pinned('ref-a', OLD_SNAPSHOT), pinned('ref-b', OLD_SNAPSHOT)])
    renderPanel()
    await screen.findByTestId('wayback-pinned')

    const controls = pinnedSection().getAllByLabelText('Unpin snapshot')
    expect(controls).toHaveLength(2)
    fireEvent.click(controls[0])
    await waitFor(() => expect(wayback.unpin).toHaveBeenCalledExactlyOnceWith('ref-a'))
    fireEvent.click(controls[1])
    await waitFor(() => expect(wayback.unpin).toHaveBeenCalledTimes(2))
    expect(wayback.unpin).toHaveBeenLastCalledWith('ref-b')
  })

  it('says so when the stored pins cannot be read', async () => {
    wayback.list.mockRejectedValue(new Error('database is locked'))
    renderPanel()
    const line = await screen.findByTestId('wayback-pins-error')
    expect(line.textContent).toBe('Pinned snapshots could not be read.')
  })
})

describe('one request per activation until the pins list is current (#913)', () => {
  function deferred<T>() {
    let resolve: (value: T) => void = () => {}
    let reject: (cause: Error) => void = () => {}
    const promise = new Promise<T>((onResolve, onReject) => {
      resolve = onResolve
      reject = onReject
    })
    return { promise, resolve, reject }
  }

  const row = (index: number) => screen.getAllByTestId('wayback-snapshot-row')[index]
  const pinControl = (index: number) => within(row(index)).getByLabelText('Pin snapshot')
  const settle = () => act(() => new Promise((resolve) => setTimeout(resolve, 20)))

  it('sends one pin for two clicks, and none until the refreshed list has loaded', async () => {
    const pin = deferred<WaybackRef>()
    const refreshed = deferred<WaybackRef[]>()
    wayback.pin.mockReturnValue(pin.promise)
    await renderWithResult()
    await settle()
    wayback.list.mockClear()
    wayback.list.mockReturnValue(refreshed.promise)

    fireEvent.click(pinControl(0))
    fireEvent.click(pinControl(0))
    await settle()
    expect(wayback.pin).toHaveBeenCalledTimes(1)

    pin.resolve(pinned('ref1', SNAPSHOTS[0]))
    await waitFor(() => expect(wayback.list).toHaveBeenCalledTimes(1))
    await settle()
    fireEvent.click(pinControl(0))
    await settle()
    expect(wayback.pin).toHaveBeenCalledTimes(1)

    refreshed.resolve([pinned('ref1', SNAPSHOTS[0])])
    fireEvent.click(await within(row(0)).findByLabelText('Unpin snapshot'))
    await waitFor(() => expect(wayback.unpin).toHaveBeenCalledExactlyOnceWith('ref1'))
    expect(wayback.pin).toHaveBeenCalledTimes(1)
  })

  it('sends one pin for a click and the "Pin to case" menu item', async () => {
    wayback.pin.mockReturnValue(deferred<WaybackRef>().promise)
    await renderWithResult()

    fireEvent.click(pinControl(0))
    fireEvent.contextMenu(row(0))
    fireEvent.click(await screen.findByRole('menuitem', { name: 'Pin to case' }))
    await settle()

    expect(wayback.pin).toHaveBeenCalledTimes(1)
  })

  it('sends a pin of another snapshot while the first is pending, and frees both', async () => {
    const first = deferred<WaybackRef>()
    wayback.pin.mockReturnValueOnce(first.promise)
    await renderWithResult()

    fireEvent.click(pinControl(0))
    fireEvent.click(pinControl(1))
    await waitFor(() => expect(wayback.pin).toHaveBeenCalledTimes(2))
    expect(wayback.pin.mock.calls.map(([params]) => params.snapshot)).toEqual([
      SNAPSHOTS[0],
      SNAPSHOTS[1]
    ])

    // The list is left empty, so a control that is free again sends another pin.
    first.resolve(pinned('ref1', SNAPSHOTS[0]))
    await settle()
    fireEvent.click(pinControl(0))
    fireEvent.click(pinControl(1))
    await waitFor(() => expect(wayback.pin).toHaveBeenCalledTimes(4))
  })

  it.each([
    ['a row in the lookup results', SNAPSHOTS[0], renderWithResult],
    ['a row in the pinned section', OLD_SNAPSHOT, async () => void renderPanel()]
  ])('sends one unpin for two clicks on %s', async (_, snapshot, open) => {
    const unpin = deferred<boolean>()
    const refreshed = deferred<WaybackRef[]>()
    wayback.unpin.mockReturnValue(unpin.promise)
    wayback.list.mockResolvedValue([pinned('ref1', snapshot)])
    await open()
    const control = await screen.findByLabelText('Unpin snapshot')
    wayback.list.mockClear()
    wayback.list.mockReturnValue(refreshed.promise)

    fireEvent.click(control)
    fireEvent.click(control)
    await settle()
    expect(wayback.unpin).toHaveBeenCalledExactlyOnceWith('ref1')

    unpin.resolve(true)
    await waitFor(() => expect(wayback.list).toHaveBeenCalledTimes(1))
    await settle()
    fireEvent.click(screen.getByLabelText('Unpin snapshot'))
    await settle()
    expect(wayback.unpin).toHaveBeenCalledTimes(1)

    refreshed.resolve([])
    await waitFor(() => expect(screen.queryByLabelText('Unpin snapshot')).toBeNull())
  })

  it('works again after a failed pin and a failed unpin, with no message of its own', async () => {
    const unhandled = vi.fn()
    process.on('unhandledRejection', unhandled)
    try {
      wayback.pin.mockRejectedValue(new Error('database is locked'))
      wayback.unpin.mockRejectedValue(new Error('database is locked'))
      wayback.list.mockResolvedValue([pinned('ref1', SNAPSHOTS[1])])
      await renderWithResult()
      const unpinControl = await screen.findByLabelText('Unpin snapshot')

      fireEvent.click(pinControl(0))
      fireEvent.click(unpinControl)
      await settle()
      fireEvent.click(pinControl(0))
      fireEvent.click(unpinControl)
      await settle()

      expect(wayback.pin).toHaveBeenCalledTimes(2)
      expect(wayback.unpin).toHaveBeenCalledTimes(2)
      expect(unhandled).not.toHaveBeenCalled()
      expect(notifyError).not.toHaveBeenCalled()
    } finally {
      process.off('unhandledRejection', unhandled)
    }
  })
})

describe('closing the panel ends its lookup and its replay (#888)', () => {
  const other: Capture = { ...capture, id: 'cap2' }

  // The two halves of the Wayback tab, keyed as the captures route keys the panel.
  function tab(shown: Capture) {
    return (
      <>
        <WaybackCompare capture={shown} />
        <WaybackPanel key={shown.id} capture={shown} onClose={onClose} />
      </>
    )
  }

  function openTab(client = new QueryClient({ defaultOptions: { queries: { retry: false } } })) {
    return { ...render(tab(capture), { wrapper: withClient(client) }), client }
  }

  function expectNotLookedUp() {
    expect(screen.getByTestId('wayback-idle')).toBeDefined()
    expect(screen.getByTestId('wayback-summary').textContent).toBe('Not looked up yet')
    expect(screen.getByTestId('wayback-compare-empty')).toBeDefined()
    expect(screen.queryByTestId('wayback-replay-webview')).toBeNull()
  }

  const settle = () => act(() => new Promise((resolve) => setTimeout(resolve, 20)))

  it('reopens at the not-looked-up state, with no replay and no second lookup', async () => {
    const { client, unmount } = openTab()
    fireEvent.click(screen.getByTestId('wayback-lookup-btn'))
    await screen.findByTestId('wayback-replay-webview')

    unmount()
    useAppStore.getState().setWaybackSelection(null)
    openTab(client)
    await settle()

    expectNotLookedUp()
    expect(wayback.lookup).toHaveBeenCalledTimes(1)
  })

  it('clears the selection itself, as leaving the captures route does', async () => {
    const { unmount } = openTab()
    fireEvent.click(screen.getByTestId('wayback-lookup-btn'))
    await screen.findByTestId('wayback-replay-webview')

    unmount()

    expect(useAppStore.getState().waybackSelection).toBeNull()
  })

  it('starts over after a move to another Capture and back', async () => {
    const { rerender } = openTab()
    fireEvent.click(screen.getByTestId('wayback-lookup-btn'))
    await screen.findByTestId('wayback-replay-webview')

    rerender(tab(other))
    await settle()
    expectNotLookedUp()
    rerender(tab(capture))
    await settle()

    expectNotLookedUp()
    expect(wayback.lookup).toHaveBeenCalledTimes(1)
  })

  it('leaves a reopened panel alone when a lookup from before it closed answers', async () => {
    let answer: (value: unknown) => void = () => {}
    wayback.lookup.mockReturnValueOnce(new Promise((resolve) => (answer = resolve)))
    const { client, unmount } = openTab()
    fireEvent.click(screen.getByTestId('wayback-lookup-btn'))
    await waitFor(() => expect(wayback.lookup).toHaveBeenCalledOnce())

    unmount()
    openTab(client)
    await settle()
    expectNotLookedUp()
    await act(async () => answer(LOOKUP_RESULT))
    await settle()

    expectNotLookedUp()
    expect(useAppStore.getState().waybackSelection).toBeNull()
  })

  it('pins with the checkedAt of the lookup on screen after a reopen', async () => {
    const { client, unmount } = openTab()
    fireEvent.click(screen.getByTestId('wayback-lookup-btn'))
    await screen.findByText(/snapshots? listed/)
    unmount()

    const checkedAt = '2026-06-20T08:00:00.000Z'
    wayback.lookup.mockResolvedValue({ ...LOOKUP_RESULT, checkedAt })
    openTab(client)
    fireEvent.click(await screen.findByTestId('wayback-compare-lookup'))
    await screen.findByText(/snapshots? listed/)
    fireEvent.click(screen.getAllByLabelText('Pin snapshot')[0])

    await waitFor(() =>
      expect(wayback.pin).toHaveBeenCalledExactlyOnceWith({
        captureId: 'cap1',
        snapshot: SNAPSHOTS[0],
        checkedAt
      })
    )
  })

  // StrictMode runs an effect's cleanup once on mount, so the two halves must still share a query.
  it('still fills the panel from the compare pane under StrictMode', async () => {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    render(<StrictMode>{tab(capture)}</StrictMode>, { wrapper: withClient(client) })

    fireEvent.click(screen.getByTestId('wayback-compare-lookup'))

    expect(await screen.findByTestId('wayback-replay-webview')).toBeDefined()
    expect(screen.getAllByTestId('wayback-snapshot-row')).toHaveLength(6)
  })
})
