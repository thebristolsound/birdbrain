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

// What Electron raises on the <webview> element for its guest's load (#953). Four sequences were
// measured in the built app on Electron 45.8.2: `destroyed` alone for a page main refuses,
// `did-fail-load` with -6 and then `did-stop-loading` for a missing file, `did-stop-loading` with
// no failure for a request the filter cancels, and `did-navigate` before `did-stop-loading` for a
// page that loads. The others were not recorded there. They test the rule in the builder notes on
// #953: -3 with or without a -6 after it, a -20 for a part of the page, a -354 for the main frame
// after `did-navigate`, a `destroyed` after `did-navigate`, events from a guest already left, and
// every load after a failed look-up.
function guestEvent(guest: HTMLElement, type: string, data: Record<string, unknown> = {}) {
  fireEvent(guest, Object.assign(new Event(type), data))
}
const failLoad = (guest: HTMLElement, errorCode: number, isMainFrame = true) =>
  guestEvent(guest, 'did-fail-load', { errorCode, isMainFrame, validatedURL: FILE_URL })
const loadFailure = () => screen.queryByTestId('guest-load-failure')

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

  // #953. A page the app refuses, or whose file cannot be loaded, was a white pane.
  describe('when the stored page does not load', () => {
    const MESSAGE =
      "Couldn't open the stored page" +
      "Birdbrain couldn't load its file. If the storage folder is on a network share, check " +
      'that the share can be reached, then open the Capture again.'

    it('says so when the file cannot be loaded, and keeps the guest mounted', async () => {
      renderViewer()
      const guest = await screen.findByTestId('legacy-html-viewer')
      expect(loadFailure()).toBeNull()

      failLoad(guest, -6)
      expect(loadFailure()?.textContent).toBe(MESSAGE)
      // The error page Chromium puts in the guest finishes its own load.
      guestEvent(guest, 'did-stop-loading')

      expect(loadFailure()?.textContent).toBe(MESSAGE)
      expect(screen.getByTestId('legacy-html-viewer')).toBe(guest)
    })

    it('says so when the main process refuses the guest', async () => {
      renderViewer()
      guestEvent(await screen.findByTestId('legacy-html-viewer'), 'destroyed')

      expect(loadFailure()?.textContent).toBe(MESSAGE)
    })

    it('says so when the load stops with nothing committed, as a cancelled request does', async () => {
      renderViewer()
      guestEvent(await screen.findByTestId('legacy-html-viewer'), 'did-stop-loading')

      expect(loadFailure()?.textContent).toBe(MESSAGE)
    })

    it('clears the message for another Capture, and on the way back to the first', async () => {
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
      // The first page loaded before its guest went away, so neither may count for the next one.
      guestEvent(first, 'did-navigate')
      guestEvent(first, 'destroyed')
      expect(loadFailure()).not.toBeNull()

      rerender(view('cap2'))
      const second = screen.getByTestId('legacy-html-viewer')
      expect(second.getAttribute('src')).toBe(urlOf('cap2'))
      expect(loadFailure()).toBeNull()
      // Whatever the guest left behind raises late says nothing about this one.
      failLoad(first, -6)
      expect(loadFailure()).toBeNull()
      guestEvent(first, 'did-stop-loading')
      expect(loadFailure()).toBeNull()
      guestEvent(first, 'destroyed')
      expect(loadFailure()).toBeNull()

      failLoad(second, -6)
      expect(loadFailure()?.textContent).toBe(MESSAGE)

      rerender(view('cap1'))
      expect(screen.getByTestId('legacy-html-viewer').getAttribute('src')).toBe(urlOf('cap1'))
      expect(loadFailure()).toBeNull()
    })

    // The cache keeps the address beside a failed look-up, so the next answer mounts a new guest
    // under an address the viewer never saw change.
    it('says so for a guest that comes back under the same address after a failed look-up', async () => {
      const lookUp = vi.fn().mockResolvedValue(FILE_URL)
      fakeBridge({ captures: { getHtmlUrl: lookUp } })
      const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
      const { queryKey } = captureHtmlUrlQueryOptions('cap1')
      render(
        <QueryClientProvider client={client}>
          <LegacyHtmlViewer captureId="cap1" />
        </QueryClientProvider>
      )
      const first = await screen.findByTestId('legacy-html-viewer')

      lookUp.mockRejectedValueOnce(new Error('EIO'))
      await act(() => client.invalidateQueries({ queryKey }))
      expect(await screen.findByText(/EIO/)).toBeDefined()
      expect(screen.queryByTestId('legacy-html-viewer')).toBeNull()
      expect(client.getQueryData(queryKey)).toBe(FILE_URL)

      await act(() => client.invalidateQueries({ queryKey }))
      const second = await screen.findByTestId('legacy-html-viewer')
      expect(second).not.toBe(first)
      expect(second.getAttribute('src')).toBe(FILE_URL)
      expect(loadFailure()).toBeNull()

      failLoad(second, -6)
      expect(loadFailure()?.textContent).toBe(MESSAGE)
    })

    it('says so when a load fails after an earlier one was cancelled', async () => {
      renderViewer()
      const guest = await screen.findByTestId('legacy-html-viewer')

      failLoad(guest, -3)
      failLoad(guest, -6)

      expect(loadFailure()?.textContent).toBe(MESSAGE)
    })

    it('stays quiet for a cancelled load', async () => {
      renderViewer()
      const guest = await screen.findByTestId('legacy-html-viewer')

      failLoad(guest, -3)
      guestEvent(guest, 'did-stop-loading')

      expect(loadFailure()).toBeNull()
    })

    it('stays quiet for a part of the page that failed', async () => {
      renderViewer()
      failLoad(await screen.findByTestId('legacy-html-viewer'), -20, false)

      expect(loadFailure()).toBeNull()
    })

    it('stays quiet for a page that loaded and was then cut off', async () => {
      renderViewer()
      const guest = await screen.findByTestId('legacy-html-viewer')

      guestEvent(guest, 'did-navigate')
      failLoad(guest, -354)
      guestEvent(guest, 'did-stop-loading')

      expect(loadFailure()).toBeNull()
    })
  })
})
