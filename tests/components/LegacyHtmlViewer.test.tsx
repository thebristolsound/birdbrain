// @vitest-environment jsdom
//
// The pre-v11 HTML evidence viewer (#906). What matters here is the shape of the
// mount rather than the denial itself: the denial is main-process
// (hardenWebviewSessions -> decideWebviewRequest, covered by
// tests/main/webviewPolicy.test.ts), and it only reaches this component through
// the partition the element declares. So the partition, the JavaScript setting and
// the absence of the presence-is-truth attributes are the answers this file keeps.
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { render, screen, cleanup, fireEvent, waitFor, act } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import type { ReactNode } from 'react'
import { LEGACY_HTML_PARTITION } from '@shared/constants'
import { LegacyHtmlViewer } from '@renderer/components/captures/LegacyHtmlViewer'
import { captureHtmlUrlQueryOptions } from '@renderer/lib/api/captures'
import { fakeBridge } from '../renderer/fakeBridge'

const FILE_URL = 'file:///store/case1/cap1.html'

function renderViewer(emptyLabel?: string) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  function Wrapper({ children }: { children: ReactNode }) {
    return <QueryClientProvider client={client}>{children}</QueryClientProvider>
  }
  return render(<LegacyHtmlViewer captureId="cap1" emptyLabel={emptyLabel} />, { wrapper: Wrapper })
}

beforeEach(() => {
  fakeBridge({ captures: { getHtmlUrl: vi.fn().mockResolvedValue(FILE_URL) } })
})

afterEach(() => {
  cleanup()
})

describe('LegacyHtmlViewer', () => {
  it('mounts the artefact as a guest on the no-network partition', async () => {
    const { container } = renderViewer()

    const guest = await screen.findByTestId('legacy-html-viewer')
    expect(guest.getAttribute('src')).toBe(FILE_URL)
    expect(guest.getAttribute('partition')).toBe(LEGACY_HTML_PARTITION)
    expect(guest.getAttribute('webpreferences')).toContain('javascript=no')
    expect(guest.getAttribute('webpreferences')).toContain('sandbox=yes')
    // Presence is truth for these two, so absence is the posture.
    expect(guest.getAttribute('nodeintegration')).toBeNull()
    expect(guest.getAttribute('allowpopups')).toBeNull()
    // The frame this replaced is gone rather than kept as a fallback.
    expect(container.querySelector('iframe')).toBeNull()
  })

  it('disables links in the guest once it is ready', async () => {
    renderViewer()
    const guest = await screen.findByTestId('legacy-html-viewer')
    const insertCSS = vi.fn()
    Object.assign(guest, { insertCSS })

    fireEvent(guest, new Event('dom-ready'))

    expect(insertCSS).toHaveBeenCalledOnce()
    expect(insertCSS.mock.calls[0][0]).toContain('pointer-events: none')
  })

  it('refuses a navigation the guest attempts anyway', async () => {
    renderViewer()
    const guest = await screen.findByTestId('legacy-html-viewer')

    for (const type of ['will-navigate', 'new-window']) {
      const event = new Event(type, { cancelable: true })
      fireEvent(guest, event)
      expect(event.defaultPrevented).toBe(true)
    }
  })

  it('words the missing-artefact state for the pane it is mounted in', async () => {
    fakeBridge({ captures: { getHtmlUrl: vi.fn().mockResolvedValue(null) } })
    renderViewer('No stored page archive available')

    expect(await screen.findByText('No stored page archive available')).toBeDefined()
    expect(screen.queryByTestId('legacy-html-viewer')).toBeNull()
  })

  // #951. The handler answers null once it has looked and found no file, so the
  // missing-artefact copy waits for that answer rather than showing while it is pending.
  it('shows a loading state while the URL is pending, then the missing copy', async () => {
    let resolve: (url: string | null) => void = () => {}
    fakeBridge({
      captures: {
        getHtmlUrl: vi.fn(() => new Promise<string | null>((done) => (resolve = done)))
      }
    })
    renderViewer()

    expect(screen.getByText('Loading HTML...')).toBeDefined()
    expect(screen.queryByText('No HTML available')).toBeNull()
    expect(screen.queryByTestId('legacy-html-viewer')).toBeNull()

    await act(async () => resolve(null))
    expect(await screen.findByText('No HTML available')).toBeDefined()
    expect(screen.queryByText('Loading HTML...')).toBeNull()
  })

  it('goes from the loading state to the guest when the artefact URL resolves', async () => {
    let resolve: (url: string | null) => void = () => {}
    fakeBridge({
      captures: {
        getHtmlUrl: vi.fn(() => new Promise<string | null>((done) => (resolve = done)))
      }
    })
    renderViewer()

    expect(screen.getByText('Loading HTML...')).toBeDefined()

    await act(async () => resolve(FILE_URL))
    expect(await screen.findByTestId('legacy-html-viewer')).toBeDefined()
    expect(screen.queryByText('Loading HTML...')).toBeNull()
  })

  it('surfaces a failure to resolve the artefact rather than rendering an empty guest', async () => {
    fakeBridge({
      captures: { getHtmlUrl: vi.fn().mockRejectedValue(new Error('EACCES')) }
    })
    renderViewer()

    await waitFor(() => expect(screen.getByText(/EACCES/)).toBeDefined())
    expect(screen.queryByTestId('legacy-html-viewer')).toBeNull()
  })

  // #896. The main process lets a guest read only the file it attached with, so another
  // Capture needs a guest of its own, even when its URL is already cached and nothing
  // passes through the loading state in between.
  it('mounts a new guest for another Capture rather than loading it into this one', async () => {
    const urlOf = (id: string) => `file:///store/case1/${id}.html`
    fakeBridge({ captures: { getHtmlUrl: vi.fn((id: string) => Promise.resolve(urlOf(id))) } })
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    await client.prefetchQuery(captureHtmlUrlQueryOptions('cap2'))
    const view = (captureId: string) => (
      <QueryClientProvider client={client}>
        <LegacyHtmlViewer captureId={captureId} />
      </QueryClientProvider>
    )
    const { rerender } = render(view('cap1'))
    const first = await screen.findByTestId('legacy-html-viewer')

    rerender(view('cap2'))

    const second = screen.getByTestId('legacy-html-viewer')
    expect(second.getAttribute('src')).toBe(urlOf('cap2'))
    expect(second).not.toBe(first)
    expect(first.isConnected).toBe(false)
  })
})
