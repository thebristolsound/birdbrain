// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { render, screen, cleanup, fireEvent, waitFor, act, within } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import type { ReactNode } from 'react'
import { toast } from 'sonner'
import type { CaptureEvent, EgressSetting } from '@shared/types'
import type { BackgroundBatch, RecaptureQueueStatus, VpnStatus } from '@shared/ipc'
import { queryKeys } from '@renderer/lib/api/keys'
import { useAppStore } from '@renderer/stores/appStore'
import { AppToaster } from '@renderer/components/ui/toaster'
import { announceBatchEnd } from '@renderer/components/status/announceBatchEnd'
import { useStatusStore } from '@renderer/stores/statusStore'
import { notify } from '@renderer/lib/notify'
import { settleVpnWarning, useVpnWarningStore } from '@renderer/lib/vpnWarning'
import { fakeBridge } from '../renderer/fakeBridge'
import { stubResizeObserver } from './resizeObserverStub'

const navigate = vi.hoisted(() => vi.fn())
const route = vi.hoisted(() => ({ pathname: '/' }))
vi.mock('@tanstack/react-router', () => ({
  useNavigate: () => navigate,
  useMatchRoute:
    () =>
    ({ to }: { to: string }) =>
      route.pathname === to ? {} : false
}))

import { StatusGroup } from '@renderer/components/status/StatusGroup'
import { VpnWarningDialog } from '@renderer/components/status/VpnWarningDialog'

const idleQueue: RecaptureQueueStatus = {
  pending: 0,
  queued: 0,
  running: 0,
  held: 0,
  heldBatches: [],
  concurrency: 1,
  activeUrl: null
}

function renderWith(
  egress: EgressSetting,
  vpnSeen: boolean | undefined,
  queueStatus = vi.fn(async (): Promise<RecaptureQueueStatus> => idleQueue)
) {
  return renderWithSettings(async () => ({ egress }), vpnSeen, queueStatus)
}

function renderWithSettings(
  getSettings: () => Promise<{ egress: EgressSetting }>,
  vpnSeen: boolean | undefined = undefined,
  queueStatus = vi.fn(async (): Promise<RecaptureQueueStatus> => idleQueue)
) {
  const vpnStatus = vi.fn(async () => ({ vpnSeen }))
  renderGroup(getSettings, vpnStatus, queueStatus)
  return vpnStatus
}

function renderGroup(
  getSettings: () => Promise<{ egress: EgressSetting }>,
  vpnStatus: () => Promise<Partial<VpnStatus>>,
  queueStatus = vi.fn(async (): Promise<RecaptureQueueStatus> => idleQueue),
  bridge: Record<string, unknown> = {}
) {
  fakeBridge({
    settings: { get: vi.fn(getSettings) },
    egress: { vpnStatus },
    recapture: { queueStatus, listBatches: vi.fn(async (): Promise<BackgroundBatch[]> => []) },
    ...bridge
  })
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  function Wrapper({ children }: { children: ReactNode }) {
    return <QueryClientProvider client={client}>{children}</QueryClientProvider>
  }
  render(<StatusGroup />, { wrapper: Wrapper })
  return client
}

beforeEach(() => {
  stubResizeObserver()
  route.pathname = '/'
  navigate.mockClear()
  useAppStore.setState({
    connectedToExtension: true,
    extensionVersions: null,
    sessionActive: false,
    captureEvents: [],
    captureStats: { successCount: 0, failCount: 0, skipCount: 0 }
  })
})

afterEach(cleanup)

// The dots sit in the order extension, Egress, Capture Health.
function egressDot(button: HTMLElement): HTMLElement {
  return button.querySelectorAll<HTMLElement>('[data-testid="status-dot"]')[1]
}

// The ring is hollow: an inset shadow and no fill, with a border where forced colours drop the
// shadow.
function expectRing(dot: HTMLElement) {
  expect(dot.className).toContain('shadow-[inset_0_0_0_1.5px_var(--color-warning-fg)]')
  expect(dot.className).toContain('forced-colors:border-2')
  expect(dot.className).not.toMatch(/(^| )bg-/)
}

// docs/design-handoff/2026-11-08-top-bar/, Option B: one control for the three signals.
describe('StatusGroup', () => {
  it('reads the whole state in its accessible name and paints no background', async () => {
    renderWith({ kind: 'direct' }, false)
    const button = await screen.findByTestId('status-group')
    await waitFor(() => expect(button.dataset.severity).toBe('warning'))
    expect(button.getAttribute('aria-label')).toBe(
      'Status: a warning. Egress: Direct · VPN not seen. Extension: Connected. No captures logged.'
    )
    expect(button.className).not.toMatch(/bg-(warning|danger|success)-surface/)
    // An advisory brings no icon and no word into the bar: its ring reads without colour.
    expect(button.querySelector('svg')).toBeNull()
    expect(within(button).queryByTestId('status-word')).toBeNull()
  })

  it('keeps the Egress text where the VPN warning e2e reads it', async () => {
    renderWith({ kind: 'direct' }, false)
    await waitFor(() =>
      expect(screen.getByTestId('egress-indicator').getAttribute('title')).toBe(
        'Egress: Direct · VPN not seen'
      )
    )
  })

  it('is neutral with no icon while all is nominal', async () => {
    renderWith({ kind: 'direct' }, true)
    const button = await screen.findByTestId('status-group')
    await waitFor(() =>
      expect(button.getAttribute('aria-label')).toContain('Egress: Direct · VPN seen')
    )
    expect(button.getAttribute('aria-label')).toContain('all nominal')
    expect(button.dataset.severity).toBe('nominal')
    expect(button.querySelector('svg')).toBeNull()
  })

  it('does not read the route while the Egress is a Proxy', async () => {
    const vpnStatus = renderWith(
      { kind: 'proxy', proxyUrl: 'socks5://127.0.0.1:1080', label: 'Lab' },
      false
    )
    await waitFor(() =>
      expect(screen.getByTestId('egress-indicator').getAttribute('title')).toBe(
        'Egress: Proxy: Lab'
      )
    )
    expect(vpnStatus).not.toHaveBeenCalled()
  })

  it('keeps a long Egress label whole in the title and the accessible name', async () => {
    const label = 'Field office relay through the harbour authority gateway, floor three'
    renderWith({ kind: 'proxy', proxyUrl: 'socks5://127.0.0.1:1080', label }, undefined)
    await waitFor(() =>
      expect(screen.getByTestId('egress-indicator').getAttribute('title')).toBe(
        `Egress: Proxy: ${label}`
      )
    )
    expect(screen.getByTestId('egress-indicator').textContent).toBe(`Proxy: ${label}`)
    expect(screen.getByTestId('status-group').getAttribute('aria-label')).toContain(
      `Egress: Proxy: ${label}.`
    )
  })

  // In the popover the label gives way, not the row's name: it ends in an ellipsis and the
  // value's title holds it whole, the design's rule for a long name.
  it('keeps a long Egress label readable in its popover row', async () => {
    const label = 'Field office relay through the harbour authority gateway, floor three'
    renderWith({ kind: 'proxy', proxyUrl: 'socks5://127.0.0.1:1080', label }, undefined)
    fireEvent.click(await screen.findByTestId('status-group'))
    const row = await screen.findByTestId('status-row-egress')
    await waitFor(() => expect(row.textContent).toContain(`Proxy: ${label}`))
    const value = within(row).getByTitle(`Proxy: ${label}`)
    expect(within(value).getByText(`Proxy: ${label}`).className).toContain('truncate')
    // The name's column sizes to the name; only the value's column may shrink.
    expect(row.className).toContain('grid-cols-[18px_auto_minmax(0,1fr)]')
  })

  it('shows the count while a session runs, and failures always', async () => {
    useAppStore.setState({
      sessionActive: true,
      captureStats: { successCount: 23, failCount: 3, skipCount: 0 }
    })
    renderWith({ kind: 'direct' }, true)
    const button = await screen.findByTestId('status-group')
    await waitFor(() => expect(button.dataset.severity).toBe('danger'))
    expect(button.textContent).toContain('23')
    expect(within(button).getByTestId('status-word').textContent).toBe('3 failed')
  })

  // An advisory has no word, so a running session's count stands alone beside the ring.
  it('shows the count alone beside the ring while a session runs under an advisory', async () => {
    useAppStore.setState({
      sessionActive: true,
      captureStats: { successCount: 23, failCount: 0, skipCount: 0 }
    })
    renderWith({ kind: 'direct' }, false)
    const button = await screen.findByTestId('status-group')
    await waitFor(() => expect(button.dataset.severity).toBe('warning'))
    // The count's own line holds nothing else: no separator and no word.
    expect(within(button).getByText('23').parentElement?.textContent).toBe('23')
    expect(within(button).queryByTestId('status-word')).toBeNull()
    expectRing(egressDot(button))
  })

  it('opens the three rows and the capture log behind Capture log', async () => {
    renderWith({ kind: 'direct' }, true)
    fireEvent.click(await screen.findByTestId('status-group'))
    const popover = await screen.findByRole('dialog', { name: 'Status' })
    expect(popover.querySelector('[data-testid="status-row-extension"]')?.textContent).toContain(
      'Connected'
    )
    expect(popover.querySelector('[data-testid="status-row-egress"]')).toBeTruthy()
    expect(popover.querySelector('[data-testid="status-row-health"]')).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: 'Capture log' }))
    expect(await screen.findByTestId('capture-log')).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: 'Egress settings' }))
    expect(navigate).toHaveBeenCalledWith({
      to: '/settings',
      search: { section: 'egress' },
      replace: false
    })
  })

  // Settings' "Return to Birdbrain" goes back one history entry, which must not be Settings.
  it('replaces the history entry when Egress settings is used from Settings', async () => {
    route.pathname = '/settings'
    renderWith({ kind: 'direct' }, true)
    fireEvent.click(await screen.findByTestId('status-group'))
    fireEvent.click(await screen.findByRole('button', { name: 'Egress settings' }))
    expect(navigate).toHaveBeenCalledWith({
      to: '/settings',
      search: { section: 'egress' },
      replace: true
    })
    await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Status' })).toBeNull())
  })
})

// Missing input is its own state: an Egress nobody has read is not a nominal one.
describe('StatusGroup before the Egress is read', () => {
  it('does not say all nominal while the settings are loading', async () => {
    renderWithSettings(() => new Promise(() => {}))
    const button = await screen.findByTestId('status-group')
    expect(button.getAttribute('aria-label')).toMatch(/^Status: reading the Egress\. /)
    expect(button.getAttribute('aria-label')).not.toContain('all nominal')
  })

  it('gives the Egress row the unknown-Egress icon, not the Capture Health one, while loading', async () => {
    renderWithSettings(() => new Promise(() => {}))
    fireEvent.click(await screen.findByTestId('status-group'))
    const row = await screen.findByTestId('status-row-egress')
    expect(row.textContent).toContain('Reading…')
    expect(row.querySelector('svg')?.getAttribute('class')).toContain('shield-question')
    expect(row.querySelector('svg')?.getAttribute('class')).not.toContain('lucide-activity')
  })

  // Only the app changes the Egress, so a re-read that fails keeps the one read before it.
  it('keeps the Egress it read when a later settings read fails', async () => {
    let failing = false
    const client = renderGroup(
      async () => {
        if (failing) throw new Error('settings unreadable')
        return { egress: { kind: 'proxy', proxyUrl: 'socks5://127.0.0.1:1080', label: 'Lab' } }
      },
      async () => ({ vpnSeen: true })
    )
    const button = await screen.findByTestId('status-group')
    await waitFor(() => expect(button.getAttribute('aria-label')).toContain('Egress: Proxy: Lab'))
    failing = true
    await act(() => client.refetchQueries({ queryKey: queryKeys.settings }))
    expect(client.getQueryState(queryKeys.settings)?.status).toBe('error')
    expect(button.getAttribute('aria-label')).toMatch(
      /^Status: all nominal\. Egress: Proxy: Lab\. /
    )
    expect(button.dataset.severity).toBe('nominal')
  })

  it('shows a problem, with the unknown-Egress icon and word, when the settings read fails', async () => {
    renderWithSettings(async () => {
      throw new Error('settings unreadable')
    })
    const button = await screen.findByTestId('status-group')
    await waitFor(() => expect(button.dataset.severity).toBe('danger'))
    expect(button.getAttribute('aria-label')).toMatch(
      /^Status: a problem\. Egress: Egress unknown\. /
    )
    expect(within(button).getByTestId('status-word').textContent).toBe('Egress unknown')
    expect(button.querySelector('svg')?.getAttribute('class')).toContain('shield-question')
    expect(document.querySelector('[aria-live="polite"]')?.textContent).toBe(
      button.getAttribute('aria-label')
    )
  })
})

// The VPN check is an input too: a Direct Egress nobody has checked is not a nominal one.
describe('StatusGroup before the VPN check answers', () => {
  const direct = async () => ({ egress: { kind: 'direct' as const } })

  it('does not say all nominal while the check is in flight', async () => {
    renderGroup(direct, () => new Promise(() => {}))
    const button = await screen.findByTestId('status-group')
    await waitFor(() =>
      expect(button.getAttribute('aria-label')).toMatch(
        /^Status: checking for a VPN\. Egress: Direct\. /
      )
    )
    expect(button.dataset.severity).toBe('nominal')
  })

  it('warns, as a ring with no word or icon, when the check fails', async () => {
    renderGroup(direct, async () => {
      throw new Error('route unreadable')
    })
    const button = await screen.findByTestId('status-group')
    await waitFor(() => expect(button.dataset.severity).toBe('warning'))
    expect(button.getAttribute('aria-label')).toMatch(
      /^Status: a warning\. Egress: Direct · VPN check failed\. /
    )
    expect(within(button).queryByTestId('status-word')).toBeNull()
    expect(button.querySelector('svg')).toBeNull()
    expect(egressDot(button).dataset.severity).toBe('warning')
    expectRing(egressDot(button))
  })

  // A VPN drops outside Birdbrain, so the reading before a failed check says nothing.
  it('drops the last reading when a later check fails', async () => {
    let failing = false
    const client = renderGroup(direct, async () => {
      if (failing) throw new Error('route unreadable')
      return { vpnSeen: true }
    })
    const button = await screen.findByTestId('status-group')
    await waitFor(() =>
      expect(button.getAttribute('aria-label')).toContain('Egress: Direct · VPN seen')
    )
    failing = true
    await act(() => client.refetchQueries({ queryKey: queryKeys.vpnStatus }))
    await waitFor(() => expect(button.dataset.severity).toBe('warning'))
    expect(button.getAttribute('aria-label')).toContain('Egress: Direct · VPN check failed')
    expect(button.getAttribute('aria-label')).not.toContain('VPN seen')
    // The bar shows an advisory as a ring, with no icon. The popover's Egress row follows the
    // failed check: the plain shield, not the "VPN seen" one.
    expect(button.querySelector('svg')).toBeNull()
    fireEvent.click(button)
    const row = await screen.findByTestId('status-row-egress')
    expect(row.querySelector('svg')?.getAttribute('class')).toMatch(/lucide-shield( |$)/)
  })
})

describe('StatusGroup announcements and popover', () => {
  const liveRegion = () => document.querySelector('[aria-live="polite"]')!
  async function renderNominal() {
    renderWith({ kind: 'direct' }, true)
    const button = await screen.findByTestId('status-group')
    await waitFor(() =>
      expect(button.getAttribute('aria-label')).toContain('Egress: Direct · VPN seen')
    )
    return button
  }

  it('announces a change of severity in the polite live region', async () => {
    const button = await renderNominal()
    expect(liveRegion().textContent).toBe('')

    act(() =>
      useAppStore.setState({ captureStats: { successCount: 4, failCount: 2, skipCount: 0 } })
    )
    await waitFor(() => expect(button.dataset.severity).toBe('danger'))
    expect(liveRegion().textContent).toBe(button.getAttribute('aria-label'))
  })

  it('does not announce a new count at the same severity', async () => {
    await renderNominal()
    act(() =>
      useAppStore.setState({ captureStats: { successCount: 5, failCount: 0, skipCount: 0 } })
    )
    await waitFor(() =>
      expect(screen.getByTestId('status-group').getAttribute('aria-label')).toContain('5 captured')
    )
    expect(liveRegion().textContent).toBe('')
  })

  it('closes the capture log with the popover', async () => {
    const button = await renderNominal()
    fireEvent.click(button)
    fireEvent.click(await screen.findByRole('button', { name: 'Capture log' }))
    expect(await screen.findByTestId('capture-log')).toBeTruthy()

    fireEvent.keyDown(screen.getByRole('dialog', { name: 'Status' }), { key: 'Escape' })
    await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Status' })).toBeNull())
    fireEvent.click(button)
    await screen.findByRole('dialog', { name: 'Status' })
    expect(screen.queryByTestId('capture-log')).toBeNull()
  })

  // The log unmounts with the popover, so a test started in it reports to the group.
  it('shows a self-test result that arrived while the popover was closed', async () => {
    let finish: (result: { success: boolean; durationMs: number }) => void = () => {}
    const testHttp = vi.fn(
      () => new Promise<{ success: boolean; durationMs: number }>((resolve) => (finish = resolve))
    )
    renderGroup(
      async () => ({ egress: { kind: 'direct' } }),
      async () => ({ vpnSeen: true }),
      undefined,
      { testHttp }
    )
    const button = await screen.findByTestId('status-group')
    fireEvent.click(button)
    fireEvent.click(await screen.findByRole('button', { name: 'Capture log' }))
    fireEvent.click(await screen.findByRole('button', { name: 'Test HTTP' }))
    expect(testHttp).toHaveBeenCalledTimes(1)

    fireEvent.keyDown(screen.getByRole('dialog', { name: 'Status' }), { key: 'Escape' })
    await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Status' })).toBeNull())
    await act(async () => finish({ success: true, durationMs: 12 }))

    fireEvent.click(button)
    fireEvent.click(await screen.findByRole('button', { name: 'Capture log' }))
    expect((await screen.findByRole('status')).textContent).toBe('HTTP passed in 12ms')
  })

  // The event menu renders in a portal of its own: choosing one of its items leaves the status
  // popover and the log it was opened from on screen.
  it('stays open when an item of a capture event menu is chosen', async () => {
    const writeText = vi.fn(async () => undefined)
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText } })
    const event: CaptureEvent = {
      type: 'stored',
      captureId: 'saved-capture',
      source: 'manual',
      url: 'https://example.org/page',
      timestamp: '2026-11-09T03:48:00Z'
    }
    useAppStore.setState({ captureEvents: [event] })
    const button = await renderNominal()
    fireEvent.click(button)
    fireEvent.click(await screen.findByRole('button', { name: 'Capture log' }))
    fireEvent.contextMenu(await screen.findByText(event.url))
    await screen.findByRole('menu')
    const item = screen.getByTestId('context-menu-item-event-copy-url')
    fireEvent.pointerDown(item)
    fireEvent.mouseDown(item)
    fireEvent.click(item)
    await waitFor(() => expect(writeText).toHaveBeenCalledWith(event.url))
    expect(screen.getByRole('dialog', { name: 'Status' })).toBeTruthy()
    expect(screen.getByTestId('capture-log')).toBeTruthy()

    // The control: the same press outside both does close the popover.
    await waitFor(() => expect(screen.queryByRole('menu')).toBeNull())
    fireEvent.pointerDown(document.body)
    fireEvent.click(document.body)
    await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Status' })).toBeNull())
  })

  // Design rule "No fills in the chrome": in the bar a dot takes a colour only for the worst
  // signal. The dots sit in the order extension, Egress, Capture Health.
  it("colours only the worst signal's dot when two signals are off nominal", async () => {
    useAppStore.setState({ captureStats: { successCount: 1, failCount: 1, skipCount: 0 } })
    renderWith({ kind: 'direct' }, false)
    const button = await screen.findByTestId('status-group')
    await waitFor(() =>
      expect(button.getAttribute('aria-label')).toContain('Egress: Direct · VPN not seen')
    )
    const dots = [...button.querySelectorAll('[data-testid="status-dot"]')].map((d) => d.className)
    expect(dots).toHaveLength(3)
    expect(dots[0]).toContain('bg-text-faint')
    expect(dots[1]).toContain('bg-text-faint')
    expect(dots[2]).toContain('bg-danger-fg')
  })

  // The advisory differs from nominal by shape as well as colour: a hollow ring, drawn by an
  // inset shadow with no fill, where the nominal dots are filled.
  it('draws the Egress dot as a hollow ring when the VPN warning is the only signal off nominal', async () => {
    renderWith({ kind: 'direct' }, false)
    const button = await screen.findByTestId('status-group')
    await waitFor(() => expect(button.dataset.severity).toBe('warning'))
    const dots = [...button.querySelectorAll('[data-testid="status-dot"]')].map((d) => d.className)
    expect(dots[0]).toContain('bg-text-faint')
    expectRing(egressDot(button))
    expect(dots[2]).toContain('bg-text-faint')
    expect(within(button).queryByTestId('status-word')).toBeNull()
    expect(button.querySelector('svg')).toBeNull()
  })

  // Below xl the word used to hide, leaving a problem to colour and a small icon. It shows at
  // every width now, so no width-dependent class hides it.
  it("shows a problem's word at every width, with its icon", async () => {
    useAppStore.setState({ captureStats: { successCount: 0, failCount: 2, skipCount: 0 } })
    renderWith({ kind: 'direct' }, true)
    const button = await screen.findByTestId('status-group')
    await waitFor(() => expect(button.dataset.severity).toBe('danger'))
    const word = within(button).getByTestId('status-word')
    expect(word.textContent).toBe('2 failed')
    expect(word.className).not.toMatch(/sr-only|hidden/)
    expect(button.querySelector('svg')?.getAttribute('class')).toContain('lucide-activity')
  })

  // The advisory behind a problem stays a faint filled dot, as before.
  it('keeps an advisory behind a problem as a faint dot, not a ring', async () => {
    useAppStore.setState({ captureStats: { successCount: 1, failCount: 1, skipCount: 0 } })
    renderWith({ kind: 'direct' }, false)
    const button = await screen.findByTestId('status-group')
    // The failure is a problem from the first render, so wait for the advisory itself.
    await waitFor(() =>
      expect(button.getAttribute('aria-label')).toContain('Egress: Direct · VPN not seen')
    )
    expect(button.dataset.severity).toBe('danger')
    expect(egressDot(button).dataset.severity).toBe('nominal')
    expect(egressDot(button).className).toContain('bg-text-faint')
  })

  // The popover's rows keep their own state, so the advisory row carries the ring and its words.
  it('keeps the words and the ring in the popover row of an advisory', async () => {
    renderWith({ kind: 'direct' }, false)
    const button = await screen.findByTestId('status-group')
    await waitFor(() => expect(button.dataset.severity).toBe('warning'))
    fireEvent.click(button)
    const row = await screen.findByTestId('status-row-egress')
    expect(row.textContent).toContain('Direct · VPN not seen')
    expect(within(row).getByTestId('status-dot').dataset.severity).toBe('warning')
    expectRing(within(row).getByTestId('status-dot'))
  })

  // #631: an extension from another release rings its own dot, and its popover row keeps the
  // whole advice, wrapped rather than cut by an ellipsis, with the page's address in code.
  it('rings the extension and wraps its advice when its version differs from the app', async () => {
    useAppStore.setState({ extensionVersions: { version: '0.9.2', appVersion: '0.9.4' } })
    renderWith({ kind: 'direct' }, true)
    const button = await screen.findByTestId('status-group')
    await waitFor(() => expect(button.dataset.severity).toBe('warning'))
    expectRing(button.querySelectorAll<HTMLElement>('[data-testid="status-dot"]')[0])
    expect(within(button).queryByTestId('status-word')).toBeNull()
    fireEvent.click(button)
    const row = await screen.findByTestId('status-row-extension')
    expect(row.textContent).toBe(
      'ExtensionConnected · version differs from this app. Reload it at chrome://extensions.'
    )
    expect(within(row).getByText('chrome://extensions').className).toContain('font-mono')
    expect(row.querySelector('.truncate')).toBeNull()
    expectRing(within(row).getByTestId('status-dot'))
  })

  it('keeps a matching extension nominal', async () => {
    useAppStore.setState({ extensionVersions: { version: '0.9.4', appVersion: '0.9.4' } })
    renderWith({ kind: 'direct' }, true)
    const button = await screen.findByTestId('status-group')
    await waitFor(() => expect(button.getAttribute('aria-label')).toMatch(/^Status: all nominal/))
    fireEvent.click(button)
    const row = await screen.findByTestId('status-row-extension')
    expect(row.textContent).toBe('ExtensionConnected')
  })

  // Both are off nominal here, so the icon has an Egress icon to lose to.
  it('shows the Capture Health icon, not the Egress icon, when failures are the worst', async () => {
    useAppStore.setState({ captureStats: { successCount: 1, failCount: 1, skipCount: 0 } })
    renderWith({ kind: 'direct' }, false)
    const button = await screen.findByTestId('status-group')
    await waitFor(() =>
      expect(button.getAttribute('aria-label')).toContain('Egress: Direct · VPN not seen')
    )
    expect(button.dataset.severity).toBe('danger')
    const icons = button.querySelectorAll('svg')
    expect(icons).toHaveLength(1)
    expect(icons[0].getAttribute('class')).toContain('lucide-activity')
  })
})

// The closed button carries queued background captures, as the Capture Health pill did (#2122).
describe('StatusGroup background captures', () => {
  const queued = (pending: number) =>
    vi.fn(async (): Promise<RecaptureQueueStatus> => ({
      ...idleQueue,
      pending,
      queued: Math.max(pending - 1, 0),
      running: Math.min(pending, 1),
      activeUrl: pending ? 'https://example.org/queued' : null
    }))
  const started: CaptureEvent = {
    type: 'received',
    source: 'recapture',
    url: 'https://example.org/queued',
    timestamp: '2026-11-09T03:48:00Z'
  }

  it('shows a spinner with the pending count on the closed button', async () => {
    renderWith({ kind: 'direct' }, true, queued(3))

    const indicator = await screen.findByTestId('recapture-pending-indicator')
    expect(indicator.textContent).toBe('3')
    expect(indicator.getAttribute('title')).toBe('3 background captures queued or running')
    expect(indicator.querySelector('svg')?.getAttribute('class')).toContain('animate-spin')
    expect(screen.getByTestId('status-group').getAttribute('aria-label')).toContain(
      '3 background captures queued or running.'
    )
    expect(screen.queryByRole('dialog', { name: 'Status' })).toBeNull()
  })

  it('shows no pending indicator when the queue is empty', async () => {
    const queueStatus = queued(0)
    renderWith({ kind: 'direct' }, true, queueStatus)

    await waitFor(() => expect(queueStatus).toHaveBeenCalled())
    expect(screen.queryByTestId('recapture-pending-indicator')).toBeNull()
  })

  it('re-reads the queue when a background capture starts or finishes', async () => {
    const queueStatus = queued(0)
    renderWith({ kind: 'direct' }, true, queueStatus)
    await waitFor(() => expect(queueStatus).toHaveBeenCalledTimes(1))

    queueStatus.mockResolvedValue({ ...idleQueue, pending: 1, running: 1, activeUrl: started.url })
    act(() => useAppStore.getState().addCaptureEvent(started))
    expect((await screen.findByTestId('recapture-pending-indicator')).textContent).toBe('1')

    queueStatus.mockResolvedValue(idleQueue)
    act(() =>
      useAppStore
        .getState()
        .addCaptureEvent({ ...started, type: 'stored', timestamp: '2026-11-09T03:48:12Z' })
    )
    await waitFor(() => expect(screen.queryByTestId('recapture-pending-indicator')).toBeNull())
  })

  // The last capture's stored event can arrive before the queue drops it, so the
  // button relies on the poll to clear.
  it('polls while a capture is pending and stops once the queue empties', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] })
    try {
      const queueStatus = queued(1)
      renderWith({ kind: 'direct' }, true, queueStatus)
      expect((await screen.findByTestId('recapture-pending-indicator')).textContent).toBe('1')

      queueStatus.mockResolvedValue(idleQueue)
      await act(() => vi.advanceTimersByTimeAsync(2000))
      await waitFor(() => expect(screen.queryByTestId('recapture-pending-indicator')).toBeNull())

      const calls = queueStatus.mock.calls.length
      await act(() => vi.advanceTimersByTimeAsync(6000))
      expect(queueStatus).toHaveBeenCalledTimes(calls)
    } finally {
      vi.useRealTimers()
    }
  })

  it('does not re-read the queue for a capture from another source', async () => {
    const queueStatus = queued(0)
    renderWith({ kind: 'direct' }, true, queueStatus)
    await waitFor(() => expect(queueStatus).toHaveBeenCalledTimes(1))

    act(() => useAppStore.getState().addCaptureEvent({ ...started, source: 'auto' }))

    await new Promise((resolve) => setTimeout(resolve, 50))
    expect(queueStatus).toHaveBeenCalledTimes(1)
  })
})

// Jobs an earlier session or a restore left queued wait for the Operator (#2129): the count on
// the closed button, and one Resume per Batch in the popover, without opening the capture log.
describe('StatusGroup held background captures', () => {
  const counts = { queued: 0, running: 0, stored: 0, skipped: 0, failed: 0, cancelled: 0 }
  const batches: BackgroundBatch[] = [
    {
      batchId: 'batch-a',
      caseId: 'case-a',
      caseName: 'Harbour Lane',
      kind: 'pasted',
      counts: { ...counts, held: 2 },
      heldSince: 'close'
    },
    {
      batchId: 'batch-b',
      caseId: 'case-b',
      caseName: 'Quay Street',
      kind: 'pasted',
      counts: { ...counts, held: 3 },
      heldSince: 'restore'
    }
  ]
  const heldQueue: RecaptureQueueStatus = {
    ...idleQueue,
    held: 5,
    heldBatches: batches.map(({ batchId, caseId, caseName, counts: { held } }) => ({
      batchId,
      caseId,
      caseName,
      held
    }))
  }
  const RESUME = { name: /^Resume · / }

  function renderHeld(warn = false) {
    const queueStatus = vi.fn(async (): Promise<RecaptureQueueStatus> => heldQueue)
    const listBatches = vi.fn(async (): Promise<BackgroundBatch[]> => batches)
    const resume = vi.fn(async (): Promise<{ resumed: number; reason?: string }> => ({
      resumed: 1
    }))
    const checkVpnWarning = vi.fn(async (target: { caseId: string }) => ({
      caseId: target.caseId,
      warn,
      canMute: false
    }))
    renderGroup(
      async () => ({ egress: { kind: 'direct' } }),
      vi.fn(async () => ({ vpnSeen: true })),
      queueStatus,
      {
        egress: { vpnStatus: vi.fn(async () => ({ vpnSeen: true })), checkVpnWarning },
        recapture: { queueStatus, listBatches, resume }
      }
    )
    return { queueStatus, resume, checkVpnWarning }
  }

  it('shows the held count on the closed button and names it in the accessible name', async () => {
    renderHeld()

    const indicator = await screen.findByTestId('recapture-held-indicator')
    expect(indicator.textContent).toBe('5')
    expect(indicator.getAttribute('title')).toBe('5 background captures are held')
    expect(indicator.querySelector('svg')?.getAttribute('class')).not.toContain('animate-spin')
    const button = screen.getByTestId('status-group')
    expect(button.getAttribute('aria-label')).toMatch(/ 5 background captures are held\.$/)
    // Held work is no fault: it colours nothing.
    expect(button.dataset.severity).toBe('nominal')
    expect(screen.queryByTestId('recapture-pending-indicator')).toBeNull()
    expect(screen.queryByRole('dialog', { name: 'Status' })).toBeNull()
  })

  it('lists each held Batch with its Case in the popover and resumes only the one chosen', async () => {
    const { queueStatus, resume, checkVpnWarning } = renderHeld()
    fireEvent.click(await screen.findByTestId('status-group'))

    const list = await screen.findByRole('region', { name: 'Background Jobs' })
    await within(list).findByText('Batch of 2 · Harbour Lane · held since Birdbrain last closed')
    expect(within(list).getByText('Batch of 3 · Quay Street · held after a restore')).toBeDefined()
    expect(within(list).getAllByText('Nothing is sent until you resume it.')).toHaveLength(2)
    // In the popover itself: the capture log stays closed.
    expect(screen.queryByTestId('capture-log')).toBeNull()
    const reads = queueStatus.mock.calls.length

    const buttons = within(list).getAllByRole('button', RESUME)
    expect(buttons).toHaveLength(2)
    fireEvent.click(buttons[1])

    await waitFor(() => expect(resume).toHaveBeenCalledWith({ batchId: 'batch-b' }))
    expect(resume).toHaveBeenCalledTimes(1)
    expect(checkVpnWarning).toHaveBeenCalledWith({ caseId: 'case-b' }, 'site')
    await waitFor(() => expect(queueStatus.mock.calls.length).toBeGreaterThan(reads))
  })

  // Enter repeats while it is held down, and a press on Resume or Cancel acts at once.
  it('opens with focus on the popover, not on a control of the list', async () => {
    renderHeld()
    const button = await screen.findByTestId('status-group')
    fireEvent.click(button)
    await screen.findAllByRole('button', RESUME)
    fireEvent.keyDown(document.activeElement!, { key: 'Escape' })
    await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Status' })).toBeNull())

    // The second opening has the list from the first, so its controls are there at once.
    fireEvent.click(button)
    const popover = await screen.findByRole('dialog', { name: 'Status' })
    expect(within(popover).getAllByRole('button', RESUME)).toHaveLength(2)
    expect(document.activeElement).toBe(popover)
  })

  it('sends no resume when the Operator stops at the VPN warning', async () => {
    const { resume, checkVpnWarning } = renderHeld(true)
    fireEvent.click(await screen.findByTestId('status-group'))
    fireEvent.click((await screen.findAllByRole('button', RESUME))[0])

    await waitFor(() => expect(useVpnWarningStore.getState().open).toBe(true))
    // The warning lies over the popover, and Escape there answers the warning alone.
    fireEvent.keyDown(document.body, { key: 'Escape' })
    act(() => settleVpnWarning('dismiss'))
    await waitFor(() =>
      expect(screen.getAllByRole('button', RESUME)[0].hasAttribute('aria-disabled')).toBe(false)
    )
    expect(checkVpnWarning).toHaveBeenCalledWith({ caseId: 'case-a' }, 'site')
    expect(resume).not.toHaveBeenCalled()
  })

  // The warning lies outside the popover, so the focus it takes and a press beside it would each close
  // the popover, and the button that raised the warning would be gone when focus comes back.
  it('stays open while the VPN warning has focus and a press lands beside it, and takes focus back', async () => {
    const { resume } = renderHeld(true)
    render(<VpnWarningDialog />)
    fireEvent.click(await screen.findByTestId('status-group'))
    const button = (await screen.findAllByRole('button', RESUME))[0]
    // Radix starts to listen for presses outside a moment after the popover opens.
    await act(() => new Promise((resolve) => setTimeout(resolve, 0)))
    button.focus()
    fireEvent.click(button)

    const warning = await screen.findByTestId('vpn-warning-dialog')
    await waitFor(() => expect(warning.contains(document.activeElement)).toBe(true))
    await act(async () => {})
    expect(screen.queryByRole('dialog', { name: 'Status' })).not.toBeNull()

    // The warning stops a click on its own box, so press the layer beside it.
    const beside = warning.parentElement!
    fireEvent.pointerDown(beside)
    fireEvent.click(beside)
    await act(async () => {})
    expect(screen.queryByRole('dialog', { name: 'Status' })).not.toBeNull()

    fireEvent.keyDown(document.activeElement!, { key: 'Escape' })
    await waitFor(() => expect(useVpnWarningStore.getState().open).toBe(false))
    await waitFor(() => expect(document.activeElement).toBe(button))
    expect(screen.queryByRole('dialog', { name: 'Status' })).not.toBeNull()
    expect(resume).not.toHaveBeenCalled()
  })

  // The queue refuses a resume while no operator name is set, as it refuses a new Batch.
  it('shows the refusal when the queue refuses a resume, and keeps the Batch listed', async () => {
    const warn = vi.spyOn(notify, 'warn').mockImplementation(() => {})
    const { resume } = renderHeld()
    resume.mockResolvedValueOnce({ resumed: 0, reason: 'Operator name required' })
    fireEvent.click(await screen.findByTestId('status-group'))
    fireEvent.click((await screen.findAllByRole('button', RESUME))[0])

    await waitFor(() =>
      expect(warn).toHaveBeenCalledWith('Resume rejected: Operator name required')
    )
    expect(screen.getAllByRole('button', RESUME)).toHaveLength(2)
    warn.mockRestore()
  })

  it('shows no held count when nothing is held, and says that there are no jobs', async () => {
    const queueStatus = vi.fn(async (): Promise<RecaptureQueueStatus> => idleQueue)
    renderWith({ kind: 'direct' }, true, queueStatus)
    fireEvent.click(await screen.findByTestId('status-group'))

    const list = await screen.findByRole('region', { name: 'Background Jobs' })
    await within(list).findByText('No background jobs.')
    await waitFor(() => expect(queueStatus).toHaveBeenCalled())
    expect(screen.queryByTestId('recapture-held-indicator')).toBeNull()
  })
})

// #683: an unread queue is not an empty one.
// Frame 4 of the accepted drawing in #2124.
describe('StatusGroup after a Batch ended with failures', () => {
  const ended = (batchId: string, failed: number, caseId = 'case-a'): BackgroundBatch => ({
    batchId,
    caseId,
    caseName: 'Ferry Line',
    kind: 'pasted',
    counts: { queued: 0, held: 0, running: 0, stored: 22, skipped: 0, failed, cancelled: 0 },
    endedAt: '2026-12-30T10:12:00.000Z'
  })

  beforeEach(() => useStatusStore.setState({ newFailures: {} }))
  // sonner removes a dismissed toast on timers it never clears.
  afterEach(async () => {
    act(() => void toast.dismiss())
    await waitFor(() => expect(document.querySelector('[data-sonner-toast]')).toBeNull())
  })

  async function renderClosed() {
    renderWith({ kind: 'direct' }, true)
    render(<AppToaster />)
    const button = await screen.findByTestId('status-group')
    await waitFor(() => expect(button.dataset.severity).toBe('nominal'))
    return button
  }
  const indicator = () => screen.queryByTestId('new-failures-indicator')
  const popover = () => screen.queryByRole('dialog', { name: 'Status' })

  it('says so, and keeps a ring and the count on the control until the popover is opened', async () => {
    const button = await renderClosed()
    expect(indicator()).toBeNull()
    act(() => announceBatchEnd(ended('a', 3)))

    await screen.findByText('Batch of 25 ended with 3 failures')
    expect(indicator()!.textContent).toBe('3')
    expect(indicator()!.querySelector('span')!.className).toContain('border-warning-fg')
    expect(button.getAttribute('aria-label')).toMatch(/ 3 new background capture failures\.$/)
    expect(popover()).toBeNull()

    fireEvent.click(button)
    await screen.findByRole('dialog', { name: 'Status' })
    expect(indicator()).toBeNull()
    fireEvent.keyDown(popover()!, { key: 'Escape' })
    await waitFor(() => expect(popover()).toBeNull())
    expect(indicator()).toBeNull()
    expect(button.getAttribute('aria-label')).not.toContain('new background')
  })

  it('opens the popover from Show, with focus in it', async () => {
    const button = await renderClosed()
    button.focus()
    act(() => announceBatchEnd(ended('a', 3)))
    const show = await screen.findByRole('button', { name: 'Show' })
    // A press moves focus to the button, and the toaster wants to give it back.
    act(() => show.focus())
    fireEvent.click(show)

    await waitFor(() => expect(popover()).not.toBeNull())
    await waitFor(() => expect(document.activeElement).toBe(popover()))
    expect(indicator()).toBeNull()
  })

  it('adds up the Batches, and marks nothing for one that ends while the popover is open', async () => {
    const button = await renderClosed()
    act(() => announceBatchEnd(ended('a', 3)))
    // The same words, for another Batch.
    act(() => announceBatchEnd(ended('b', 3)))
    expect(indicator()!.textContent).toBe('6')
    await waitFor(() => expect(screen.getAllByRole('button', { name: 'Show' })).toHaveLength(2))

    fireEvent.click(button)
    await screen.findByRole('dialog', { name: 'Status' })
    act(() => announceBatchEnd(ended('c', 4)))
    await screen.findByText('Batch of 26 ended with 4 failures')
    fireEvent.keyDown(popover()!, { key: 'Escape' })
    await waitFor(() => expect(popover()).toBeNull())
    expect(indicator()).toBeNull()
  })

  it('leads from Capture Health and from the capture log to the list', async () => {
    fireEvent.click(await renderClosed())
    const health = await screen.findByTestId('status-row-health')
    const list = screen.getByRole('region', { name: 'Background Jobs' })
    fireEvent.click(within(health).getByRole('button', { name: 'Background Jobs' }))
    expect(document.activeElement).toBe(list)

    act(() => popover()!.focus())
    fireEvent.click(screen.getByRole('button', { name: 'Capture log' }))
    const log = await screen.findByTestId('capture-log')
    fireEvent.click(within(log).getByRole('button', { name: 'Background Jobs' }))
    expect(document.activeElement).toBe(list)
    expect(screen.queryByTestId('capture-log')).toBeNull()
  })
})

describe('StatusGroup when the background-capture queue cannot be read', () => {
  it('says so in its name and in the popover, with a Retry', async () => {
    const queueStatus = vi.fn(async (): Promise<RecaptureQueueStatus> => ({
      ...idleQueue,
      pending: 2,
      queued: 2
    }))
    queueStatus.mockRejectedValueOnce(new Error('database is locked'))
    renderWith({ kind: 'direct' }, true, queueStatus)
    const button = await screen.findByTestId('status-group')
    await waitFor(() =>
      expect(button.getAttribute('aria-label')).toContain('Background captures not read.')
    )

    fireEvent.click(button)
    const notice = await screen.findByTestId('read-failed')
    expect(notice.textContent).toContain('Failed to load background captures: database is locked')

    fireEvent.click(within(notice).getByRole('button', { name: 'Retry' }))
    await waitFor(() =>
      expect(button.getAttribute('aria-label')).toContain(
        '2 background captures queued or running.'
      )
    )
    expect(button.getAttribute('aria-label')).not.toContain('not read')
    expect(screen.queryByTestId('read-failed')).toBeNull()
  })

  it('says it is reading the queue until the read answers, not that nothing is queued', async () => {
    let answer = () => {}
    const queueStatus = vi.fn(
      () => new Promise<RecaptureQueueStatus>((resolve) => (answer = () => resolve(idleQueue)))
    )
    renderWith({ kind: 'direct' }, true, queueStatus)
    const button = await screen.findByTestId('status-group')
    expect(button.getAttribute('aria-label')).toContain('Reading background captures.')
    fireEvent.click(button)
    expect(await screen.findByText('Reading background captures…')).toBeTruthy()

    await act(async () => answer())
    await waitFor(() =>
      expect(button.getAttribute('aria-label')).not.toContain('background captures')
    )
    expect(screen.queryByText('Reading background captures…')).toBeNull()
  })
})
