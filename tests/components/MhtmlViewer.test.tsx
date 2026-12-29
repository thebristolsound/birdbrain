// @vitest-environment jsdom
//
// The MHTML evidence viewer: its guest's posture, its link menu, and its frame, which
// fills the pane whatever the window's size (#1941). Whether the guest's page lays out
// against that pane is only observable in Electron: e2e/page-tab-frame.spec.ts.
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { act, render, screen, cleanup, fireEvent, waitFor, within } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import type { ReactNode } from 'react'
import { MHTML_PARTITION } from '@shared/constants'
import { MhtmlViewer } from '@renderer/components/captures/MhtmlViewer'
import { captureMhtmlUrlQueryOptions } from '@renderer/lib/api/captures'
import { notify } from '@renderer/lib/notify'
import { useAppStore } from '@renderer/stores/appStore'
import { settleVpnWarning, useVpnWarningStore } from '@renderer/lib/vpnWarning'
import type { CaptureEvent } from '@shared/types'
import type { GuestMouseDownEvent, GuestMouseUpEvent } from '@shared/ipc'
import { fakeBridge, quietVpnWarning } from '../renderer/fakeBridge'

const FILE_URL = 'file:///store/case1/cap1.mhtml'

function renderViewer({ linkClicks = true } = {}) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  function Wrapper({ children }: { children: ReactNode }) {
    return <QueryClientProvider client={client}>{children}</QueryClientProvider>
  }
  return render(<MhtmlViewer captureId="cap1" caseId="case1" linkClicks={linkClicks} />, {
    wrapper: Wrapper
  })
}

// The guest's input as the main process reports it (#1735): a hover, a press and a
// release, each naming the guest, raised on whatever the viewer subscribed. `follow`
// is the guest's own attempt to follow a link, which Electron raises on the element.
function guestInput() {
  let down: (event: GuestMouseDownEvent) => void = () => {}
  let up: (event: GuestMouseUpEvent) => void = () => {}
  type Release = Partial<Omit<GuestMouseUpEvent, 'clickCount'>>
  const hover = (guest: HTMLElement, url: string) =>
    fireEvent(guest, Object.assign(new Event('update-target-url'), { url }))
  const press = ({ guestWebContentsId = 7, button = 'left' }: Release = {}) =>
    act(() => down({ guestWebContentsId, button }))
  const release = ({ guestWebContentsId = 7, button = 'left', modifiers = [] }: Release = {}) =>
    act(() => up({ guestWebContentsId, button, clickCount: 1, modifiers }))
  const follow = (guest: HTMLElement, url: string, type = 'did-start-navigation') =>
    fireEvent(guest, Object.assign(new Event(type), { url }))
  return {
    bridge: {
      onGuestMouseDown: (callback: typeof down) => {
        down = callback
        return () => {}
      },
      onGuestMouseUp: (callback: typeof up) => {
        up = callback
        return () => {}
      }
    },
    hover,
    press,
    release,
    follow,
    click: (guest: HTMLElement, url: string, input: Release = {}) => {
      hover(guest, url)
      press(input)
      release(input)
      follow(guest, url)
    }
  }
}

const VIEWED = { id: 'cap1', caseId: 'case1', url: 'https://news.example/story', title: 'Story' }
const HELD = {
  id: 'held',
  caseId: 'case1',
  url: 'https://other.example/a',
  title: 'Held',
  timestamp: '2026-02-01T00:00:00Z'
}

// What Electron raises on the <webview> element for a right-click in the guest: the
// data is on `params`, not on the event.
function guestContextMenu(guest: HTMLElement, params: Record<string, unknown>) {
  const event = Object.assign(new Event('context-menu', { cancelable: true }), {
    params: {
      x: 10,
      y: 20,
      linkText: '',
      srcURL: '',
      mediaType: 'none',
      selectionText: '',
      ...params
    }
  })
  fireEvent(guest, event)
  return event
}

function resizeWindowTo(width: number, height: number) {
  Object.assign(window, { innerWidth: width, innerHeight: height })
  fireEvent(window, new Event('resize'))
}

// What Electron raises on the <webview> element for its guest's load (#953). Four sequences were
// measured in the built app on Electron 45.8.2: `destroyed` alone for a page main refuses,
// `did-fail-load` with -6 and then `did-stop-loading` for a missing file, `did-stop-loading` with
// no failure for a request the filter cancels, and `did-navigate` before `did-stop-loading` for a
// page that loads. The others were not recorded there. They test the rule in the builder notes on
// #953: -3 with or without a -6 after it, a -20 for a part of the page, a -354 for the main frame
// after `did-navigate`, a `destroyed` after `did-navigate`, events from a guest already left, a
// reload that stops with nothing committed, and every load after a failed look-up. A -6 after
// `reload()` was measured on a bare <webview> on the legacy partition, not in this viewer.
function guestEvent(guest: HTMLElement, type: string, data: Record<string, unknown> = {}) {
  fireEvent(guest, Object.assign(new Event(type), data))
}
const failLoad = (guest: HTMLElement, errorCode: number, isMainFrame = true) =>
  guestEvent(guest, 'did-fail-load', { errorCode, isMainFrame, validatedURL: FILE_URL })
const loadFailure = () => screen.queryByTestId('guest-load-failure')

beforeEach(() => {
  fakeBridge({ captures: { getMhtmlUrl: vi.fn().mockResolvedValue(FILE_URL) } })
  Object.assign(window, { innerWidth: 1200, innerHeight: 800 })
})

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
})

describe('MhtmlViewer', () => {
  // #896. The main process lets a guest read only the file it attached with, so another
  // Capture needs a guest of its own, even when its URL is already cached and nothing
  // passes through the loading state in between.
  it('mounts a new guest for another Capture rather than loading it into this one', async () => {
    const urlOf = (id: string) => `file:///store/case1/${id}.mhtml`
    fakeBridge({ captures: { getMhtmlUrl: vi.fn((id: string) => Promise.resolve(urlOf(id))) } })
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    await client.prefetchQuery(captureMhtmlUrlQueryOptions('cap2'))
    const view = (captureId: string) => (
      <QueryClientProvider client={client}>
        <MhtmlViewer captureId={captureId} caseId="case1" linkClicks />
      </QueryClientProvider>
    )
    const { rerender } = render(view('cap1'))
    const first = await screen.findByTestId('mhtml-viewer')

    rerender(view('cap2'))

    const second = screen.getByTestId('mhtml-viewer')
    expect(second.getAttribute('src')).toBe(urlOf('cap2'))
    expect(second).not.toBe(first)
    expect(first.isConnected).toBe(false)
  })

  it('mounts the archive as a guest on the MHTML partition', async () => {
    renderViewer()

    const guest = await screen.findByTestId('mhtml-viewer')

    expect(guest.getAttribute('src')).toBe(FILE_URL)
    expect(guest.getAttribute('partition')).toBe(MHTML_PARTITION)
    expect(guest.getAttribute('webpreferences')).toContain('javascript=no')
    expect(guest.getAttribute('webpreferences')).toContain('sandbox=yes')
    // Presence is truth for these two, so absence is the posture.
    expect(guest.getAttribute('nodeintegration')).toBeNull()
    expect(guest.getAttribute('allowpopups')).toBeNull()
  })

  // Re-parenting or re-keying the element is the kind of edit that can
  // quietly drop these listeners, so both are asserted against the element as mounted.
  // They are kept as a second layer only: this test is no evidence that a navigation
  // is blocked, because the main process's frame guard is what blocks it (#1708).
  it('refuses a navigation the guest attempts anyway', async () => {
    renderViewer()
    const guest = await screen.findByTestId('mhtml-viewer')

    for (const type of ['will-navigate', 'new-window']) {
      const event = new Event(type, { cancelable: true })
      fireEvent(guest, event)
      expect(event.defaultPrevented).toBe(true)
    }
  })

  // The links in the guest have to take the pointer for a hover or a right-click to
  // find them, so the viewer no longer injects the stylesheet that switched them off.
  // What stops a click following one is the main-process guard, which no test of
  // this component can stand in for.
  it('leaves links in the guest live to the pointer', async () => {
    renderViewer()
    const guest = await screen.findByTestId('mhtml-viewer')
    const insertCSS = vi.fn()
    Object.assign(guest, { insertCSS })

    fireEvent(guest, new Event('dom-ready'))

    expect(insertCSS).not.toHaveBeenCalled()
  })

  // #1708 D4. The guest's right-click never reaches this document, so the menu is
  // opened by hand; this pins that the second right-click opens with its own target.
  it('opens the link menu with each right-click’s own target', async () => {
    renderViewer()
    const guest = await screen.findByTestId('mhtml-viewer')

    const first = guestContextMenu(guest, { linkURL: 'https://a.example/one', linkText: 'one' })
    expect(first.defaultPrevented).toBe(true)
    expect((await screen.findByRole('menu')).getAttribute('aria-label')).toBe(
      'Link actions: https://a.example/one'
    )

    guestContextMenu(guest, { linkURL: 'https://b.example/two', linkText: 'two' })
    await waitFor(() => {
      expect(screen.getByRole('menu').getAttribute('aria-label')).toBe(
        'Link actions: https://b.example/two'
      )
    })
    expect(screen.getAllByRole('menu')).toHaveLength(1)
  })

  // #1727: Electron leaves linkText empty when the link's content is an image.
  it.each([
    ['the link text', { linkText: 'Story', altText: 'Logo' }, 'Story'],
    ['the alternative text of an image link', { altText: 'Company logo' }, 'Company logo']
  ])('copies %s as the link text', async (_, params, copied) => {
    const writeText = vi.fn().mockResolvedValue(undefined)
    Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true })
    renderViewer()
    const guest = await screen.findByTestId('mhtml-viewer')

    guestContextMenu(guest, {
      linkURL: 'https://a.example/one',
      srcURL: 'https://a.example/logo.png',
      mediaType: 'image',
      ...params
    })
    fireEvent.click(await screen.findByTestId('context-menu-item-link-copy-text'))

    await waitFor(() => expect(writeText).toHaveBeenCalledWith(copied))
  })

  it('turns Copy link text off for an image link with no alternative text', async () => {
    renderViewer()
    const guest = await screen.findByTestId('mhtml-viewer')

    guestContextMenu(guest, {
      linkURL: 'https://a.example/one',
      srcURL: 'https://a.example/logo.png',
      mediaType: 'image'
    })

    const item = await screen.findByTestId('context-menu-item-link-copy-text')
    expect(item.getAttribute('aria-disabled')).toBe('true')
  })

  it('shows the hovered link’s destination in a bubble and clears it on an empty one', async () => {
    renderViewer()
    const guest = await screen.findByTestId('mhtml-viewer')
    const long = `https://example.com/${'x'.repeat(300)}/end`

    fireEvent(guest, Object.assign(new Event('update-target-url'), { url: long }))
    const bubble = await screen.findByTestId('link-status-bubble')
    expect(bubble.getAttribute('title')).toBe(long)
    expect(bubble.textContent).toHaveLength(120)
    expect(bubble.textContent?.endsWith('/end')).toBe(true)

    fireEvent(guest, Object.assign(new Event('update-target-url'), { url: '' }))
    await waitFor(() => expect(screen.queryByTestId('link-status-bubble')).toBeNull())
  })

  it('queues Capture link into the viewed Capture’s Case and reports a refusal', async () => {
    const enqueue = vi
      .fn()
      .mockResolvedValueOnce({ accepted: 1, rejected: [] })
      .mockResolvedValueOnce({
        accepted: 0,
        rejected: [{ url: 'https://a.example/one', reason: 'excluded by case policy' }]
      })
    fakeBridge({
      captures: {
        getMhtmlUrl: vi.fn().mockResolvedValue(FILE_URL),
        list: vi.fn().mockResolvedValue([])
      },
      recapture: { enqueue },
      egress: quietVpnWarning()
    })
    const success = vi.spyOn(notify, 'success')
    const warn = vi.spyOn(notify, 'warn')
    renderViewer()
    const guest = await screen.findByTestId('mhtml-viewer')

    for (let i = 0; i < 2; i++) {
      guestContextMenu(guest, { linkURL: 'https://a.example/one', linkText: 'one' })
      fireEvent.click(await screen.findByTestId('context-menu-item-link-capture'))
    }

    await waitFor(() => expect(warn).toHaveBeenCalled())
    expect(enqueue).toHaveBeenCalledTimes(2)
    // The job names the viewed Capture and the address as the menu read it (ADR-0040).
    expect(enqueue.mock.calls[0]).toStrictEqual([
      {
        urls: ['https://a.example/one'],
        caseId: 'case1',
        supersedesCaptureId: undefined,
        linkedFrom: { captureId: 'cap1', linkHref: 'https://a.example/one' }
      }
    ])
    expect(success).toHaveBeenCalledWith('Link capture queued', {
      description: 'https://a.example/one. Its source is checked before the link renders.'
    })
    expect(warn).toHaveBeenCalledWith('Link not captured: excluded by case policy')
    expect(warn).toHaveBeenCalledTimes(1)
  })

  // ADR-0040: the source is checked when the job runs, after the queued notice, so a
  // refusal then is raised as a notice of its own, not only as a Capture Health row.
  it('raises a notice when the queued job is refused, and none for another job or a stored one', async () => {
    const listeners: Array<(event: CaptureEvent) => void> = []
    const onCaptureActivity = vi.fn((callback: (event: CaptureEvent) => void) => {
      listeners.push(callback)
      return () => {
        listeners.splice(listeners.indexOf(callback), 1)
      }
    })
    const emit = (event: Partial<CaptureEvent>) =>
      act(() => {
        for (const listener of [...listeners]) {
          listener({ source: 'recapture', timestamp: '', type: 'skipped', url: '', ...event })
        }
      })
    const enqueue = vi.fn().mockResolvedValue({ accepted: 1, rejected: [] })
    fakeBridge({
      captures: {
        getMhtmlUrl: vi.fn().mockResolvedValue(FILE_URL),
        list: vi.fn().mockResolvedValue([])
      },
      recapture: { enqueue },
      egress: quietVpnWarning(),
      onCaptureActivity
    })
    const warn = vi.spyOn(notify, 'warn')
    renderViewer()
    const guest = await screen.findByTestId('mhtml-viewer')
    const captureLink = async (url: string) => {
      guestContextMenu(guest, { linkURL: url, linkText: 'link' })
      fireEvent.click(await screen.findByTestId('context-menu-item-link-capture'))
      await waitFor(() =>
        expect(enqueue).toHaveBeenCalledWith(expect.objectContaining({ urls: [url] }))
      )
    }

    const one = 'https://a.example/one'
    const job = (linkHref: string) => ({ linkedFrom: { captureId: 'cap1', linkHref } })
    await captureLink(one)
    emit({ type: 'queued', url: one, ...job(one) })
    emit({ type: 'received', url: one, ...job(one) })
    emit({ url: 'https://a.example/other', skipReason: 'Link source not found', ...job('other') })
    // Another job for the same address: a Recapture, a link from another stored page, or a
    // Capture by another route.
    emit({ type: 'failed', url: one, error: 'Timed out after 120 s' })
    emit({
      url: one,
      skipReason: 'Link source not found',
      linkedFrom: { captureId: 'cap2', linkHref: one }
    })
    emit({ source: 'auto', url: one, skipReason: 'Ignored by your rule a.example', ...job(one) })
    expect(warn).not.toHaveBeenCalled()
    emit({
      url: one,
      skipReason: 'Link source does not verify (Changed since capture)',
      ...job(one)
    })
    expect(warn).toHaveBeenCalledWith(
      'Link not captured: Link source does not verify (Changed since capture)'
    )
    expect(listeners).toHaveLength(0)

    // A redirect into an excluded address: the skip names the final address, not the link.
    await captureLink('https://a.example/two')
    emit({
      url: 'https://blocked.example/landing',
      skipReason: 'Ignored by your rule blocked.example',
      ...job('https://a.example/two')
    })
    expect(warn).toHaveBeenCalledWith('Link not captured: Ignored by your rule blocked.example')
    expect(listeners).toHaveLength(0)

    await captureLink('https://a.example/three')
    emit({ type: 'stored', url: 'https://a.example/three', ...job('https://a.example/three') })
    expect(warn).toHaveBeenCalledTimes(2)
    expect(listeners).toHaveLength(0)
  })

  // A source with no manifest entry is refused before the job's first await, so the refusal
  // can reach the viewer before the queue's reply does.
  it('raises no queued notice after a refusal that beat the reply, and stops listening on an error', async () => {
    const listeners: Array<(event: CaptureEvent) => void> = []
    const onCaptureActivity = vi.fn((callback: (event: CaptureEvent) => void) => {
      listeners.push(callback)
      return () => {
        listeners.splice(listeners.indexOf(callback), 1)
      }
    })
    let reply: (value: { accepted: number; rejected: [] }) => void = () => {}
    const enqueue = vi
      .fn()
      .mockReturnValueOnce(new Promise((resolve) => (reply = resolve)))
      .mockRejectedValueOnce(new Error('queue unavailable'))
    fakeBridge({
      captures: {
        getMhtmlUrl: vi.fn().mockResolvedValue(FILE_URL),
        list: vi.fn().mockResolvedValue([])
      },
      recapture: { enqueue },
      egress: quietVpnWarning(),
      onCaptureActivity
    })
    const success = vi.spyOn(notify, 'success')
    const warn = vi.spyOn(notify, 'warn')
    renderViewer()
    const guest = await screen.findByTestId('mhtml-viewer')
    const url = 'https://a.example/one'
    const captureLink = async () => {
      guestContextMenu(guest, { linkURL: url, linkText: 'one' })
      fireEvent.click(await screen.findByTestId('context-menu-item-link-capture'))
    }

    await captureLink()
    await waitFor(() => expect(enqueue).toHaveBeenCalledTimes(1))
    act(() => {
      for (const listener of [...listeners]) {
        listener({
          type: 'skipped',
          source: 'recapture',
          url,
          timestamp: '',
          skipReason: 'Link source has no manifest entry',
          linkedFrom: { captureId: 'cap1', linkHref: url }
        })
      }
    })
    await act(async () => reply({ accepted: 1, rejected: [] }))
    expect(warn).toHaveBeenCalledWith('Link not captured: Link source has no manifest entry')
    expect(success).not.toHaveBeenCalled()

    await captureLink()
    await waitFor(() => expect(enqueue).toHaveBeenCalledTimes(2))
    await waitFor(() => expect(listeners).toHaveLength(0))
    expect(warn).toHaveBeenCalledTimes(1)
  })

  // #1737, plan S6: the Page tab has no cell, so its answer is a toast.
  describe('Look up in Wayback', () => {
    const SNAPSHOT_URL = 'https://web.archive.org/web/20260729120000/https://a.example/one'

    function lookUpFrom(lookupLink: (...args: never[]) => unknown) {
      const openExternal = vi.fn(async () => undefined)
      fakeBridge({
        captures: {
          getMhtmlUrl: vi.fn().mockResolvedValue(FILE_URL),
          list: vi
            .fn()
            .mockResolvedValue([
              { id: 'cap1', url: 'https://news.example/', timestamp: '2026-08-01T12:00:00.000Z' }
            ]),
          openExternal
        },
        wayback: { lookupLink },
        egress: quietVpnWarning()
      })
      return openExternal
    }

    async function lookUp() {
      renderViewer()
      const guest = await screen.findByTestId('mhtml-viewer')
      guestContextMenu(guest, { linkURL: 'https://a.example/one', linkText: 'one' })
      fireEvent.click(await screen.findByTestId('context-menu-item-link-wayback'))
    }

    it('toasts the answer with an Open at archive.org action', async () => {
      const lookupLink = vi.fn(async () => ({
        snapshots: [
          {
            timestamp: '2026-07-29T12:00:00.000Z',
            snapshotUrl: SNAPSHOT_URL,
            originalUrl: 'https://a.example/one'
          }
        ],
        closestIndex: 0,
        checkedAt: '2026-10-26T00:00:00.000Z',
        countIsMinimum: false
      }))
      const openExternal = lookUpFrom(lookupLink)
      const success = vi.spyOn(notify, 'success')
      await lookUp()

      await waitFor(() => expect(success).toHaveBeenCalled())
      expect(lookupLink).toHaveBeenCalledExactlyOnceWith({
        captureId: 'cap1',
        url: 'https://a.example/one'
      })
      const [title, opts] = success.mock.calls[0]
      expect(title).toBe('archive.org: 1 version, closest 3d before this page was captured')
      expect(opts?.description).toBe('https://a.example/one')
      expect(opts?.action?.label).toBe('Open at archive.org')
      opts?.action?.onClick()
      expect(openExternal).toHaveBeenCalledWith(SNAPSHOT_URL)
    })

    it('sends nothing and toasts nothing when stopped at the VPN warning', async () => {
      useVpnWarningStore.setState({ open: false, request: null, settle: null })
      const lookupLink = vi.fn()
      lookUpFrom(lookupLink)
      window.birdbrain.egress.checkVpnWarning = vi.fn(async () => ({
        caseId: 'case1',
        warn: true,
        canMute: true
      }))
      const error = vi.spyOn(notify, 'error')
      await lookUp()

      await waitFor(() => expect(useVpnWarningStore.getState().open).toBe(true))
      act(() => settleVpnWarning('dismiss'))
      await waitFor(() => expect(useVpnWarningStore.getState().settle).toBeNull())
      await new Promise((resolve) => setTimeout(resolve, 0))
      expect(lookupLink).not.toHaveBeenCalled()
      expect(error).not.toHaveBeenCalled()
    })

    it('says so when archive.org has no successful snapshot', async () => {
      lookUpFrom(
        vi.fn(async () => ({
          snapshots: [],
          closestIndex: null,
          checkedAt: '',
          countIsMinimum: false
        }))
      )
      const info = vi.spyOn(notify, 'info')
      await lookUp()
      await waitFor(() =>
        expect(info).toHaveBeenCalledWith('archive.org: no successful snapshot of this link')
      )
    })

    it('reports a failed lookup', async () => {
      lookUpFrom(
        vi.fn(async () => {
          throw new Error('Wayback CDX responded 503 Unavailable')
        })
      )
      const error = vi.spyOn(notify, 'error').mockImplementation(() => {})
      await lookUp()
      await waitFor(() => expect(error).toHaveBeenCalled())
      expect(error.mock.calls[0][0]).toBe(
        'Wayback lookup failed: Wayback CDX responded 503 Unavailable'
      )
    })
  })

  it('offers Open captured copy when the Case holds the link, and selects that Capture', async () => {
    fakeBridge({
      captures: {
        getMhtmlUrl: vi.fn().mockResolvedValue(FILE_URL),
        list: vi.fn().mockResolvedValue([
          { id: 'old', url: 'https://a.example/one', timestamp: '2026-01-01T00:00:00Z' },
          { id: 'new', url: 'https://a.example/one#top', timestamp: '2026-02-01T00:00:00Z' }
        ])
      }
    })
    useAppStore.setState({ selectedCaptureId: 'cap1' })
    renderViewer()
    const guest = await screen.findByTestId('mhtml-viewer')

    guestContextMenu(guest, { linkURL: 'https://b.example/elsewhere' })
    await screen.findByRole('menu')
    expect(screen.queryByTestId('context-menu-item-link-open-captured')).toBeNull()
    fireEvent.keyDown(screen.getByRole('menu'), { key: 'Escape' })
    await waitFor(() => expect(screen.queryByRole('menu')).toBeNull())

    await waitFor(() => {
      guestContextMenu(guest, { linkURL: 'https://a.example/one' })
      expect(screen.getByTestId('context-menu-item-link-open-captured')).toBeDefined()
    })
    fireEvent.click(screen.getByTestId('context-menu-item-link-open-captured'))
    expect(useAppStore.getState().selectedCaptureId).toBe('new')
  })

  // #1708. The main process reports an iframe that swapped its stored document; the
  // pane says so and offers a reload, and the reload's main-frame commit clears it.
  it('flags a swapped frame in its own guest only, and clears it on reload', async () => {
    let report: (event: { guestWebContentsId: number }) => void = () => {}
    fakeBridge({
      captures: { getMhtmlUrl: vi.fn().mockResolvedValue(FILE_URL) },
      onGuestFrameReplaced: (callback: typeof report) => {
        report = callback
        return () => {}
      }
    })
    renderViewer()
    const guest = await screen.findByTestId('mhtml-viewer')
    const reload = vi.fn()
    Object.assign(guest, { getWebContentsId: () => 7, reload })

    act(() => report({ guestWebContentsId: 8 }))
    expect(screen.queryByTestId('frame-changed-notice')).toBeNull()

    act(() => report({ guestWebContentsId: 7 }))
    const notice = await screen.findByTestId('frame-changed-notice')
    expect(notice.textContent).toContain('A frame in this page changed after it loaded.')
    fireEvent.click(within(notice).getByRole('button', { name: 'Reload' }))
    expect(reload).toHaveBeenCalledOnce()

    fireEvent(guest, new Event('did-navigate'))
    await waitFor(() => expect(screen.queryByTestId('frame-changed-notice')).toBeNull())
  })

  // #1708. The main process reports a press in a guest; only this viewer's own closes it.
  it('closes the menu on a mouse press in its own guest', async () => {
    let press: (event: { guestWebContentsId: number }) => void = () => {}
    const stop = vi.fn()
    fakeBridge({
      captures: { getMhtmlUrl: vi.fn().mockResolvedValue(FILE_URL) },
      onGuestMouseDown: (callback: typeof press) => {
        press = callback
        return stop
      }
    })
    const { unmount } = renderViewer()
    const guest = await screen.findByTestId('mhtml-viewer')
    Object.assign(guest, { getWebContentsId: () => 7 })
    guestContextMenu(guest, { linkURL: 'https://a.example/one' })
    await screen.findByRole('menu')

    act(() => press({ guestWebContentsId: 8 }))
    expect(screen.getByRole('menu')).toBeDefined()

    act(() => press({ guestWebContentsId: 7 }))
    await waitFor(() => expect(screen.queryByRole('menu')).toBeNull())

    unmount()
    expect(stop).toHaveBeenCalledOnce()
  })

  // #1735, plan A2 and A3. The guest goes nowhere; the selection moves.
  it('opens the Case’s Capture of a clicked link and pushes the viewed one on the trail', async () => {
    const input = guestInput()
    fakeBridge({
      captures: {
        getMhtmlUrl: vi.fn().mockResolvedValue(FILE_URL),
        list: vi.fn().mockResolvedValue([VIEWED, HELD])
      },
      ...input.bridge
    })
    useAppStore.setState({ selectedCaptureId: 'cap1', captureTrail: [] })
    renderViewer()
    const guest = await screen.findByTestId('mhtml-viewer')
    Object.assign(guest, { getWebContentsId: () => 7 })

    await waitFor(() => {
      input.click(guest, 'https://other.example/a#section')
      expect(useAppStore.getState().selectedCaptureId).toBe('held')
    })
    expect(useAppStore.getState().captureTrail).toEqual(['cap1'])
    expect(screen.queryByTestId('link-not-in-case')).toBeNull()
  })

  it('does nothing for a middle, modified or dragged click, or one in another guest', async () => {
    const input = guestInput()
    fakeBridge({
      captures: {
        getMhtmlUrl: vi.fn().mockResolvedValue(FILE_URL),
        list: vi.fn().mockResolvedValue([VIEWED, HELD])
      },
      ...input.bridge
    })
    useAppStore.setState({ selectedCaptureId: 'cap1', captureTrail: [] })
    renderViewer()
    const guest = await screen.findByTestId('mhtml-viewer')
    Object.assign(guest, { getWebContentsId: () => 7 })
    // A plain click first, so the Case's Captures are known to have loaded.
    await waitFor(() => {
      input.click(guest, HELD.url)
      expect(useAppStore.getState().selectedCaptureId).toBe('held')
    })
    useAppStore.setState({ selectedCaptureId: 'cap1', captureTrail: [] })

    input.click(guest, HELD.url, { button: 'middle' })
    input.click(guest, HELD.url, { button: 'right' })
    for (const modifier of ['shift', 'control', 'alt', 'meta'] as const) {
      input.click(guest, HELD.url, { modifiers: [modifier] })
    }
    // Pressed on the link and released off it.
    input.hover(guest, HELD.url)
    input.press()
    input.hover(guest, '')
    input.release()
    // A press or a release in another guest pairs with nothing here.
    input.hover(guest, HELD.url)
    input.press({ guestWebContentsId: 8 })
    input.release()
    input.press()
    input.release({ guestWebContentsId: 8 })

    expect(useAppStore.getState().selectedCaptureId).toBe('cap1')
    expect(useAppStore.getState().captureTrail).toEqual([])
  })

  // #1735 review, finding 1. The press and release can arrive before the guest reports
  // the link the pointer moved onto, so they name the previous one; the guest's own
  // attempt to follow a link says which it clicked.
  it('acts on a click only when the guest then follows the link it named', async () => {
    const input = guestInput()
    fakeBridge({
      captures: {
        getMhtmlUrl: vi.fn().mockResolvedValue(FILE_URL),
        list: vi.fn().mockResolvedValue([VIEWED, HELD])
      },
      ...input.bridge
    })
    useAppStore.setState({ selectedCaptureId: 'cap1', captureTrail: [] })
    renderViewer()
    const guest = await screen.findByTestId('mhtml-viewer')
    Object.assign(guest, { getWebContentsId: () => 7 })
    await waitFor(() => {
      input.click(guest, HELD.url)
      expect(useAppStore.getState().selectedCaptureId).toBe('held')
    })
    useAppStore.setState({ selectedCaptureId: 'cap1', captureTrail: [] })

    // The hover still names the held link, but the guest follows another.
    input.hover(guest, HELD.url)
    input.press()
    input.release()
    input.follow(guest, 'https://elsewhere.example/b')
    // A click the guest does not follow, then a follow after the next press.
    input.press()
    input.release()
    input.press()
    input.follow(guest, HELD.url)

    expect(useAppStore.getState().selectedCaptureId).toBe('cap1')
    expect(screen.queryByTestId('link-not-in-case')).toBeNull()

    // A main-frame click raises will-frame-navigate too; either one confirms it.
    input.release()
    input.follow(guest, HELD.url, 'will-frame-navigate')
    expect(useAppStore.getState().selectedCaptureId).toBe('held')
  })

  it('says a clicked link is not in this Case and offers Capture link until the next press', async () => {
    const input = guestInput()
    const enqueue = vi.fn().mockResolvedValue({ accepted: 1, rejected: [] })
    fakeBridge({
      captures: {
        getMhtmlUrl: vi.fn().mockResolvedValue(FILE_URL),
        list: vi.fn().mockResolvedValue([VIEWED])
      },
      recapture: { enqueue },
      egress: quietVpnWarning(),
      ...input.bridge
    })
    useAppStore.setState({ selectedCaptureId: 'cap1', captureTrail: [] })
    renderViewer()
    const guest = await screen.findByTestId('mhtml-viewer')
    Object.assign(guest, { getWebContentsId: () => 7 })

    await waitFor(() => {
      input.click(guest, 'https://elsewhere.example/page')
      expect(screen.getByTestId('link-not-in-case')).toBeDefined()
    })
    const notice = screen.getByTestId('link-not-in-case')
    expect(notice.textContent).toContain('Not in this Case')
    expect(screen.queryByTestId('link-status-bubble')).toBeNull()
    fireEvent.click(within(notice).getByRole('button', { name: 'Capture link' }))
    await waitFor(() =>
      expect(enqueue).toHaveBeenCalledWith({
        urls: ['https://elsewhere.example/page'],
        caseId: 'case1',
        supersedesCaptureId: undefined,
        linkedFrom: { captureId: 'cap1', linkHref: 'https://elsewhere.example/page' }
      })
    )
    expect(useAppStore.getState().selectedCaptureId).toBe('cap1')

    input.click(guest, 'http://127.0.0.1:8080/admin')
    const refused = within(await screen.findByTestId('link-not-in-case')).getByRole('button')
    expect(refused.textContent).toBe('Capture link (Points at a loopback address)')
    expect((refused as HTMLButtonElement).disabled).toBe(true)

    input.click(guest, '')
    await waitFor(() => expect(screen.queryByTestId('link-not-in-case')).toBeNull())
  })

  it('does nothing for a link to the viewed Capture or a non-web scheme', async () => {
    const input = guestInput()
    fakeBridge({
      captures: {
        getMhtmlUrl: vi.fn().mockResolvedValue(FILE_URL),
        list: vi.fn().mockResolvedValue([VIEWED, HELD])
      },
      ...input.bridge
    })
    useAppStore.setState({ selectedCaptureId: 'cap1', captureTrail: [] })
    renderViewer()
    const guest = await screen.findByTestId('mhtml-viewer')
    Object.assign(guest, { getWebContentsId: () => 7 })
    await waitFor(() => {
      input.click(guest, HELD.url)
      expect(useAppStore.getState().selectedCaptureId).toBe('held')
    })
    useAppStore.setState({ selectedCaptureId: 'cap1', captureTrail: [] })

    for (const url of ['https://news.example/story#top', 'mailto:a@b.example']) {
      input.click(guest, url)
    }

    expect(useAppStore.getState().selectedCaptureId).toBe('cap1')
    expect(useAppStore.getState().captureTrail).toEqual([])
    expect(screen.queryByTestId('link-not-in-case')).toBeNull()
  })

  // #1735, plan A6. The Wayback compare pane mounts the viewer with link clicks off.
  it('does nothing on a link click with linkClicks off', async () => {
    const input = guestInput()
    fakeBridge({
      captures: {
        getMhtmlUrl: vi.fn().mockResolvedValue(FILE_URL),
        list: vi.fn().mockResolvedValue([VIEWED, HELD])
      },
      ...input.bridge
    })
    const onGuestMouseUp = vi.spyOn(window.birdbrain, 'onGuestMouseUp')
    useAppStore.setState({ selectedCaptureId: 'cap1', captureTrail: [] })
    renderViewer({ linkClicks: false })
    const guest = await screen.findByTestId('mhtml-viewer')
    Object.assign(guest, { getWebContentsId: () => 7 })

    input.click(guest, HELD.url)
    input.click(guest, 'https://elsewhere.example/page')

    expect(onGuestMouseUp).not.toHaveBeenCalled()
    expect(useAppStore.getState().selectedCaptureId).toBe('cap1')
    expect(screen.queryByTestId('link-not-in-case')).toBeNull()
  })

  it('opens no menu for a right-click on the pane around the guest', async () => {
    renderViewer()
    const pane = await screen.findByTestId('mhtml-viewer-pane')

    fireEvent.contextMenu(pane)

    expect(screen.queryByRole('menu')).toBeNull()
  })

  it('opens nothing for a right-click that hit no link, image or selection', async () => {
    renderViewer()
    const guest = await screen.findByTestId('mhtml-viewer')

    guestContextMenu(guest, { linkURL: '' })

    expect(screen.queryByRole('menu')).toBeNull()
  })

  it('fills its pane, and a window resize leaves the frame to its pane', async () => {
    renderViewer()
    const guest = await screen.findByTestId('mhtml-viewer')
    expect(guest.style.width).toBe('100%')
    expect(guest.style.height).toBe('100%')

    resizeWindowTo(900, 600)

    expect(guest.style.width).toBe('100%')
    expect(guest.style.height).toBe('100%')
  })

  it('shows a failed archive lookup in the danger token and mounts no guest', async () => {
    fakeBridge({
      captures: { getMhtmlUrl: vi.fn().mockRejectedValue(new Error('archive missing')) }
    })
    renderViewer()

    const message = await screen.findByText('Error: archive missing')
    expect(message.className).toContain('text-danger-fg')
    expect(screen.queryByTestId('mhtml-viewer')).toBeNull()
  })

  // #1128. The `captures:getMhtmlUrl` handler answers null once it has looked and found
  // no file, so null is a missing archive, not a lookup still in flight.
  it('reports a missing archive without mounting a guest', async () => {
    fakeBridge({ captures: { getMhtmlUrl: vi.fn().mockResolvedValue(null) } })
    renderViewer()

    expect(await screen.findByText('No MHTML available')).toBeDefined()
    expect(screen.queryByText('Loading MHTML...')).toBeNull()
    expect(screen.queryByTestId('mhtml-viewer')).toBeNull()
  })

  it('words the missing archive as its mount asks', async () => {
    fakeBridge({ captures: { getMhtmlUrl: vi.fn().mockResolvedValue(null) } })
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    render(
      <QueryClientProvider client={client}>
        <MhtmlViewer
          captureId="cap1"
          caseId="case1"
          linkClicks={false}
          emptyLabel="No stored page archive available"
        />
      </QueryClientProvider>
    )

    expect(await screen.findByText('No stored page archive available')).toBeDefined()
  })

  it('shows the loading state while the archive URL is still resolving', async () => {
    let resolve: (url: string | null) => void = () => {}
    fakeBridge({
      captures: {
        getMhtmlUrl: vi.fn(() => new Promise<string | null>((done) => (resolve = done)))
      }
    })
    renderViewer()

    expect(screen.getByText('Loading MHTML...')).toBeDefined()
    expect(screen.queryByText('No MHTML available')).toBeNull()
    expect(screen.queryByTestId('mhtml-viewer')).toBeNull()

    await act(async () => resolve(FILE_URL))
    expect(await screen.findByTestId('mhtml-viewer')).toBeDefined()
    expect(screen.queryByText('Loading MHTML...')).toBeNull()
  })

  // #953. A page the app refuses, or whose file cannot be loaded, was a white pane.
  describe('when the stored page does not load', () => {
    const MESSAGE =
      "Couldn't open the stored page" +
      "Birdbrain couldn't load its file. If the storage folder is on a network share, check " +
      'that the share can be reached, then open the Capture again.'

    it('says so when the file cannot be loaded, and keeps the guest mounted', async () => {
      renderViewer()
      const guest = await screen.findByTestId('mhtml-viewer')
      expect(loadFailure()).toBeNull()

      failLoad(guest, -6)
      expect(loadFailure()?.textContent).toBe(MESSAGE)
      // The error page Chromium puts in the guest finishes its own load.
      guestEvent(guest, 'did-stop-loading')

      expect(loadFailure()?.textContent).toBe(MESSAGE)
      expect(screen.getByTestId('mhtml-viewer')).toBe(guest)
    })

    it('says so when the main process refuses the guest', async () => {
      renderViewer()
      guestEvent(await screen.findByTestId('mhtml-viewer'), 'destroyed')

      expect(loadFailure()?.textContent).toBe(MESSAGE)
    })

    it('says so when the load stops with nothing committed, as a cancelled request does', async () => {
      renderViewer()
      guestEvent(await screen.findByTestId('mhtml-viewer'), 'did-stop-loading')

      expect(loadFailure()?.textContent).toBe(MESSAGE)
    })

    it('clears the message for another Capture, and on the way back to the first', async () => {
      const urlOf = (id: string) => `file:///store/case1/${id}.mhtml`
      fakeBridge({ captures: { getMhtmlUrl: vi.fn((id: string) => Promise.resolve(urlOf(id))) } })
      const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
      await client.prefetchQuery(captureMhtmlUrlQueryOptions('cap2'))
      const view = (captureId: string) => (
        <QueryClientProvider client={client}>
          <MhtmlViewer captureId={captureId} caseId="case1" linkClicks />
        </QueryClientProvider>
      )
      const { rerender } = render(view('cap1'))
      const first = await screen.findByTestId('mhtml-viewer')
      // The first page loaded before its guest went away, so neither may count for the next one.
      guestEvent(first, 'did-navigate')
      guestEvent(first, 'destroyed')
      expect(loadFailure()).not.toBeNull()

      rerender(view('cap2'))
      const second = screen.getByTestId('mhtml-viewer')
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
      expect(screen.getByTestId('mhtml-viewer').getAttribute('src')).toBe(urlOf('cap1'))
      expect(loadFailure()).toBeNull()
    })

    // The cache keeps the address beside a failed look-up, so the next answer mounts a new guest
    // under an address the viewer never saw change.
    it('says so for a guest that comes back under the same address after a failed look-up', async () => {
      const lookUp = vi.fn().mockResolvedValue(FILE_URL)
      fakeBridge({ captures: { getMhtmlUrl: lookUp } })
      const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
      const { queryKey } = captureMhtmlUrlQueryOptions('cap1')
      render(
        <QueryClientProvider client={client}>
          <MhtmlViewer captureId="cap1" caseId="case1" linkClicks />
        </QueryClientProvider>
      )
      const first = await screen.findByTestId('mhtml-viewer')

      lookUp.mockRejectedValueOnce(new Error('EIO'))
      await act(() => client.invalidateQueries({ queryKey }))
      expect(await screen.findByText(/EIO/)).toBeDefined()
      expect(screen.queryByTestId('mhtml-viewer')).toBeNull()
      expect(client.getQueryData(queryKey)).toBe(FILE_URL)

      await act(() => client.invalidateQueries({ queryKey }))
      const second = await screen.findByTestId('mhtml-viewer')
      expect(second).not.toBe(first)
      expect(second.getAttribute('src')).toBe(FILE_URL)
      expect(loadFailure()).toBeNull()

      failLoad(second, -6)
      expect(loadFailure()?.textContent).toBe(MESSAGE)
    })

    it('says so when a load fails after an earlier one was cancelled', async () => {
      renderViewer()
      const guest = await screen.findByTestId('mhtml-viewer')

      failLoad(guest, -3)
      failLoad(guest, -6)

      expect(loadFailure()?.textContent).toBe(MESSAGE)
    })

    it('stays quiet for a cancelled load', async () => {
      renderViewer()
      const guest = await screen.findByTestId('mhtml-viewer')

      failLoad(guest, -3)
      guestEvent(guest, 'did-stop-loading')

      expect(loadFailure()).toBeNull()
    })

    it('stays quiet for a part of the page that failed', async () => {
      renderViewer()
      failLoad(await screen.findByTestId('mhtml-viewer'), -20, false)

      expect(loadFailure()).toBeNull()
    })

    it('stays quiet for a page that loaded and was then cut off', async () => {
      renderViewer()
      const guest = await screen.findByTestId('mhtml-viewer')

      guestEvent(guest, 'did-navigate')
      failLoad(guest, -354)
      guestEvent(guest, 'did-stop-loading')

      expect(loadFailure()).toBeNull()
    })

    // The share can go away while a page is open: the Reload button then replaces a page
    // that did load with an empty error page.
    it('says so when the Reload button cannot load the page again, until a load succeeds', async () => {
      let report: (event: { guestWebContentsId: number }) => void = () => {}
      const input = guestInput()
      fakeBridge({
        captures: {
          getMhtmlUrl: vi.fn().mockResolvedValue(FILE_URL),
          list: vi.fn().mockResolvedValue([VIEWED])
        },
        onGuestFrameReplaced: (callback: typeof report) => {
          report = callback
          return () => {}
        },
        ...input.bridge
      })
      renderViewer()
      const guest = await screen.findByTestId('mhtml-viewer')
      Object.assign(guest, { getWebContentsId: () => 7, reload: vi.fn() })
      guestEvent(guest, 'did-navigate')
      // The Case's list arrives after the guest does, and a click before it names no Capture.
      await waitFor(() => {
        input.click(guest, 'https://unheld.example/')
        expect(screen.getByTestId('link-not-in-case')).toBeDefined()
      })
      act(() => report({ guestWebContentsId: 7 }))
      fireEvent.click(await screen.findByRole('button', { name: 'Reload' }))
      expect(loadFailure()).toBeNull()

      failLoad(guest, -6)

      expect(loadFailure()?.textContent).toBe(MESSAGE)
      // The message covers the pane, so no notice under it may keep a button in reach.
      expect(screen.queryByTestId('frame-changed-notice')).toBeNull()
      expect(screen.queryByTestId('link-not-in-case')).toBeNull()

      guestEvent(guest, 'did-navigate')
      expect(loadFailure()).toBeNull()

      // The rule also covers a reload that stops with nothing committed and no failure event.
      act(() => report({ guestWebContentsId: 7 }))
      fireEvent.click(await screen.findByRole('button', { name: 'Reload' }))
      expect(loadFailure()).toBeNull()
      guestEvent(guest, 'did-stop-loading')
      expect(loadFailure()?.textContent).toBe(MESSAGE)
    })
  })
})
