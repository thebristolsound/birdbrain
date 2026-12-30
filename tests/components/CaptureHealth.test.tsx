// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { render, screen, fireEvent, waitFor, cleanup } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import type { ReactNode } from 'react'
import type { Capture, CaptureEvent } from '@shared/types'
import { useAppStore } from '@renderer/stores/appStore'
import { notify } from '@renderer/lib/notify'
import { CaptureLog, useSelfTest } from '@renderer/components/status/CaptureHealth'
import { fakeBridge, quietVpnWarning } from '../renderer/fakeBridge'

const navigate = vi.hoisted(() => vi.fn())
vi.mock('@tanstack/react-router', () => ({ useNavigate: () => navigate }))
vi.mock('@renderer/lib/notify', () => ({
  notify: { success: vi.fn(), warn: vi.fn(), error: vi.fn() }
}))

const capture: Capture = {
  id: 'saved-capture',
  caseId: 'original-case',
  url: 'https://example.org/page',
  title: 'Saved page',
  hash: 'hash',
  timestamp: '2026-09-23T12:00:00Z',
  createdAt: '2026-09-23T12:00:00Z',
  format: 'mhtml',
  method: 'extension'
}
const storedEvent: CaptureEvent = {
  type: 'stored',
  captureId: capture.id,
  source: 'manual',
  url: capture.url,
  timestamp: capture.timestamp
}

const showJobs = vi.fn()

async function openEvent(event: CaptureEvent = storedEvent) {
  const rowText = event.url.length > 40 ? event.url.slice(0, 40) + '...' : event.url
  fireEvent.contextMenu(screen.getByText(rowText))
  return screen.findByRole('menu')
}

function renderHealth() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  function Wrapper({ children }: { children: ReactNode }) {
    return <QueryClientProvider client={client}>{children}</QueryClientProvider>
  }
  // The status group owns the self-test state; this stands in for it.
  function Log() {
    return <CaptureLog selfTest={useSelfTest()} onShowJobs={showJobs} />
  }
  return render(<Log />, { wrapper: Wrapper })
}

beforeEach(() => {
  vi.clearAllMocks()
  localStorage.clear()
  useAppStore.setState({
    captureEvents: [],
    selectedCaptureId: null,
    selectedCaptureIds: new Set(),
    captureStats: { successCount: 0, failCount: 0, skipCount: 0 }
  })
  fakeBridge()
})

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
})

describe('CaptureLog', () => {
  // The log knows only that a Capture Session is active, not that anything is recorded.
  it.each([
    [true, 'Session running'],
    [false, 'Idle']
  ])('states the Capture Session when active is %s', (sessionActive, words) => {
    useAppStore.setState({ sessionActive })
    renderHealth()
    expect(screen.getByText(words)).toBeDefined()
    const log = screen.getByTestId('capture-log')
    expect(log.textContent).not.toMatch(/Recording/)
    expect(log.textContent?.includes('Session running')).toBe(sessionActive)
  })

  it('shows pending background captures', async () => {
    fakeBridge({ recapture: { queueStatus: vi.fn(async () => ({ pending: 2, inFlight: 1 })) } })

    renderHealth()

    expect(await screen.findByTestId('recapture-pending-badge')).toBeDefined()
    expect(screen.getByTestId('recapture-pending-badge').textContent).toContain(
      '2 background captures pending'
    )
  })

  // The Background Jobs list has a row for each job, and the log one for each thing that happened.
  it('links to the jobs, and gives a job no line until it has ended', () => {
    const line = (type: CaptureEvent['type'], jobId?: string): CaptureEvent => ({
      ...storedEvent,
      type,
      jobId,
      url: `https://example.org/${type}${jobId ? '-job' : ''}`
    })
    useAppStore.setState({
      captureEvents: [
        line('received'),
        line('queued', 'a'),
        line('received', 'b'),
        line('failed', 'c'),
        line('stored', 'd'),
        line('skipped', 'e')
      ]
    })
    renderHealth()
    expect(screen.getAllByText(/^https:/).map(({ textContent }) => textContent)).toEqual([
      'https://example.org/received',
      'https://example.org/failed-job',
      'https://example.org/stored-job',
      'https://example.org/skipped-job'
    ])
    fireEvent.click(screen.getByRole('button', { name: 'Background Jobs' }))
    expect(showJobs).toHaveBeenCalledTimes(1)
  })

  it('reports a successful pipeline test', async () => {
    fakeBridge({
      recapture: { queueStatus: vi.fn(async () => ({ pending: 0, inFlight: 0 })) },
      testPipeline: vi.fn(async () => ({ success: true, durationMs: 42 }))
    })

    renderHealth()
    fireEvent.click(screen.getByText('Test pipeline'))

    expect(await screen.findByText('Pipeline passed in 42ms')).toBeDefined()
  })

  it('surfaces a rejected http test as a failure rather than swallowing it', async () => {
    fakeBridge({
      recapture: { queueStatus: vi.fn(async () => ({ pending: 0, inFlight: 0 })) },
      testHttp: vi.fn(async () => Promise.reject(new Error('ECONNREFUSED')))
    })

    renderHealth()
    fireEvent.click(screen.getByText('Test HTTP'))

    expect(await screen.findByText(/^HTTP failed: /)).toBeDefined()
    expect(screen.getByRole('status').textContent).toMatch(/^HTTP failed: /)
  })
})

describe('the Persona on a line', () => {
  const GONE =
    'Harbor Desk was deleted, so this attempt was stopped before it sent anything to the site.'
  const NO_ROW =
    "This job's Persona is no longer in the database, so this attempt was stopped before it sent anything to the site."
  const time = new Date(storedEvent.timestamp).toLocaleTimeString()

  // The text of each element on the line under the address, in order.
  function lineOf(event: Partial<CaptureEvent>): Array<string | null> {
    useAppStore.setState({ captureEvents: [{ ...storedEvent, ...event }] })
    renderHealth()
    return [...screen.getByText(capture.url).nextElementSibling!.children].map(
      ({ textContent }) => textContent
    )
  }

  it('shows the name after the source, in its own element', () => {
    expect(
      lineOf({ source: 'recapture', jobId: 'job-1', personaLabel: 'Harbor Desk', durationMs: 42 })
    ).toEqual(['recapture', 'Harbor Desk', time, '42ms'])
  })

  it('names a job whose Persona was gone before it started by its sentence alone', () => {
    expect(
      lineOf({
        type: 'skipped',
        source: 'recapture',
        jobId: 'job-1',
        personaLabel: 'Harbor Desk',
        personaGone: true,
        skipReason: GONE
      })
    ).toEqual(['Recapture with Persona', time, GONE])
  })

  it('reads the same for a Persona with no row, whose sentence has no name', () => {
    expect(
      lineOf({
        type: 'skipped',
        source: 'recapture',
        jobId: 'job-1',
        personaGone: true,
        skipReason: NO_ROW
      })
    ).toEqual(['Recapture with Persona', time, NO_ROW])
  })

  // The sentence alone never decides the line.
  it('keeps the source and the name on a skipped job that carries no mark', () => {
    expect(
      lineOf({
        type: 'skipped',
        source: 'recapture',
        jobId: 'job-1',
        personaLabel: 'Harbor Desk',
        skipReason: GONE
      })
    ).toEqual(['recapture', 'Harbor Desk', time, GONE])
  })

  it.each(['recapture', 'manual', 'auto', 'selector', 'launched', 'launched-passive'] as const)(
    'shows only the source and the time for a %s capture with no Persona',
    (source) => {
      expect(lineOf({ source })).toEqual([source, time])
    }
  )
})

describe('pipeline event colors', () => {
  // The light theme's raw palette text fell under 4.5:1, so each state draws from a
  // theme token. A skip reason reads as plain text with the amber left on its icon; a
  // stored event's warnings keep the warning token because its icon is the green check.
  it('draws each event state in its theme token', () => {
    const event = (type: CaptureEvent['type'], extra: Partial<CaptureEvent> = {}) => ({
      ...storedEvent,
      type,
      url: `https://example.org/${type}`,
      ...extra
    })
    useAppStore.setState({
      captureEvents: [
        event('stored'),
        event('stored', {
          url: 'https://example.org/login-wall',
          warning: 'Page looks like a login wall',
          screenshotWarning: 'Screenshot dropped'
        }),
        event('failed', { error: 'server refused' }),
        event('skipped', { skipReason: 'ignored host' }),
        event('received'),
        event('queued')
      ]
    })
    renderHealth()

    const iconClass = (type: string) =>
      screen
        .getByText(`https://example.org/${type}`)
        .closest('.items-start')
        ?.querySelector('svg')
        ?.getAttribute('class')
    expect(iconClass('stored')).toContain('text-success-fg')
    expect(iconClass('failed')).toContain('text-danger-fg')
    expect(iconClass('skipped')).toContain('text-warning-fg')
    expect(iconClass('received')).toContain('text-accent')
    // A job waiting its turn: no spinner, as nothing is running for it yet.
    expect(iconClass('queued')).toContain('text-text-muted')
    expect(iconClass('queued')).not.toContain('animate-spin')
    expect(screen.getByText('server refused').className).toBe('text-danger-fg')
    expect(screen.getByText('ignored host').className).toBe('text-text-secondary')
    expect(screen.getByText('Page looks like a login wall').className).toBe('text-warning-fg')
    expect(screen.getByText('Screenshot dropped').className).toBe('text-warning-fg')
  })
})

describe('pipeline event context menu', () => {
  const get = vi.fn()
  const enqueueCaptures = vi.fn()
  const writeText = vi.fn()

  beforeEach(() => {
    get.mockReset().mockResolvedValue(capture)
    enqueueCaptures.mockReset().mockResolvedValue({ accepted: 1, rejected: [] })
    writeText.mockReset().mockResolvedValue(undefined)
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: { writeText }
    })
    fakeBridge({
      captures: { get },
      recapture: { enqueueCaptures, queueStatus: vi.fn(async () => ({ pending: 0, inFlight: 0 })) },
      egress: quietVpnWarning()
    })
    useAppStore.setState({ captureEvents: [storedEvent] })
  })

  it('opens the exact saved capture in its original case through the route handoff', async () => {
    renderHealth()
    const menu = await openEvent()
    expect(menu.getAttribute('aria-label')).toBe('Event actions: example.org')
    fireEvent.click(screen.getByTestId('context-menu-item-event-open'))
    await waitFor(() =>
      expect(navigate).toHaveBeenCalledWith({
        to: '/cases/$caseId/captures',
        params: { caseId: 'original-case' },
        search: { captureId: 'saved-capture' }
      })
    )
    expect(get).toHaveBeenCalledWith('saved-capture')
  })

  it('copies the full event URL and keeps the log on screen when a portal item is chosen', async () => {
    const event = { ...storedEvent, url: 'https://example.org/a/very/long/path/that/is/truncated' }
    useAppStore.setState({ captureEvents: [event] })
    renderHealth()
    await openEvent(event)
    const item = screen.getByTestId('context-menu-item-event-copy-url')
    fireEvent.mouseDown(item)
    fireEvent.click(item)
    await waitFor(() => expect(writeText).toHaveBeenCalledWith(event.url))
    expect(screen.getByText('Capture log')).toBeDefined()
    expect(get).not.toHaveBeenCalled()
  })

  it('recaptures the clicked capture and never guesses a case from the visible route or URL', async () => {
    renderHealth()
    await openEvent()
    fireEvent.click(screen.getByTestId('context-menu-item-event-recapture'))
    await waitFor(() =>
      expect(enqueueCaptures).toHaveBeenCalledWith({
        caseId: 'original-case',
        captureIds: ['saved-capture']
      })
    )
    expect(notify.success).toHaveBeenCalledWith('Recapture queued — 1 capture')
  })

  it('reports an admission rejection without claiming recapture was queued', async () => {
    enqueueCaptures.mockResolvedValue({
      accepted: 0,
      rejected: [{ captureId: capture.id, reason: 'excluded' }]
    })
    renderHealth()
    await openEvent()
    fireEvent.click(screen.getByTestId('context-menu-item-event-recapture'))
    await waitFor(() => expect(notify.warn).toHaveBeenCalledWith('Recapture rejected: excluded'))
    expect(notify.success).not.toHaveBeenCalled()
  })

  it.each(['open', 'recapture'])(
    'does not %s a capture deleted since its pipeline event',
    async (action) => {
      get.mockResolvedValue(null)
      renderHealth()
      await openEvent()
      fireEvent.click(screen.getByTestId(`context-menu-item-event-${action}`))
      await waitFor(() =>
        expect(notify.warn).toHaveBeenCalledWith('This capture is no longer available')
      )
      expect(navigate).not.toHaveBeenCalled()
      expect(enqueueCaptures).not.toHaveBeenCalled()
    }
  )

  it.each(['open', 'recapture'])(
    'reports a bridge failure when attempting to %s',
    async (action) => {
      const cause = new Error('bridge unavailable')
      if (action === 'open') get.mockRejectedValue(cause)
      else enqueueCaptures.mockRejectedValue(cause)
      renderHealth()
      await openEvent()
      fireEvent.click(screen.getByTestId(`context-menu-item-event-${action}`))
      await waitFor(() =>
        expect(notify.error).toHaveBeenCalledWith(
          action === 'open' ? "Couldn't open capture" : "Couldn't queue recapture",
          { cause }
        )
      )
    }
  )

  it('clears only the clicked event and retains the session counters', async () => {
    const other = { ...storedEvent, captureId: 'other', url: 'https://other.example/' }
    useAppStore.setState({
      captureEvents: [storedEvent, other],
      captureStats: { successCount: 2, failCount: 0, skipCount: 0 }
    })
    renderHealth()
    await openEvent()
    fireEvent.click(screen.getByTestId('context-menu-item-event-clear'))
    expect(useAppStore.getState().captureEvents).toEqual([other])
    expect(useAppStore.getState().captureStats.successCount).toBe(2)
  })

  it('keeps unavailable capture actions disabled while preserving copy and clear for failures', async () => {
    const event: CaptureEvent = {
      ...storedEvent,
      type: 'failed',
      captureId: undefined,
      url: 'invalid URL',
      error: 'Unavailable'
    }
    useAppStore.setState({ captureEvents: [event] })
    renderHealth()
    const menu = await openEvent(event)
    expect(menu.getAttribute('aria-label')).toBe('Event actions: invalid URL')
    for (const action of ['open', 'recapture']) {
      const item = screen.getByTestId(`context-menu-item-event-${action}`)
      expect(item.getAttribute('data-disabled')).not.toBeNull()
      fireEvent.click(item)
    }
    expect(get).not.toHaveBeenCalled()
    expect(enqueueCaptures).not.toHaveBeenCalled()
    fireEvent.click(screen.getByTestId('context-menu-item-event-copy-url'))
    await waitFor(() => expect(writeText).toHaveBeenCalledWith('invalid URL'))
  })
})
