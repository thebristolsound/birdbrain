// @vitest-environment jsdom
//
// Known-answer test for capture hygiene (#379): after PREPARE_FOR_CAPTURE the
// serialisable DOM must be identical to the page before any Birdbrain UI was
// injected — this is the DOM that pageCapture.saveAsMHTML archives and that the
// screenshot passes render.
import { describe, it, expect, beforeAll, beforeEach, vi } from 'vitest'
import {
  showToast,
  TOAST_ID,
  TOAST_MARKER,
  TOAST_MARKER_VALUE,
  TOAST_SELECTOR,
  updateToast
} from '../../extension/src/toast'
import { removeInjectedBirdbrainUi } from '../../extension/src/captureHygiene'
import { releaseCaptureUiSuppression } from '../../extension/src/captureSuppression'
import {
  SELECTION_BAR_ID,
  SELECTION_BAR_MARKER,
  SELECTION_BAR_MARKER_VALUE,
  SELECTION_BAR_SELECTOR
} from '../../extension/src/selectionBar'
import type { ActiveCaseSelectors } from '@shared/types'
import type { CaptureCardDetails, SelectorMatchInfo } from '@shared/schemas'
import { installCustomHighlights, markedText } from './customHighlights'
import { installTrustedInput, operatorMouseUp } from './trustedInput'

type SendResponse = (response?: unknown) => void
type Listener = (message: unknown, sender: unknown, sendResponse: SendResponse) => unknown

const listeners: Listener[] = []
const sendMessageMock = vi.fn()

function dispatch(message: unknown): unknown[] {
  const responses: unknown[] = []
  for (const listener of listeners) {
    listener(message, {}, (r) => responses.push(r))
  }
  return responses
}

// Screenshot messages answer asynchronously; resolve on the first sendResponse
function dispatchAsync(message: unknown): Promise<unknown> {
  return new Promise((resolve) => {
    for (const listener of listeners) {
      listener(message, {}, resolve)
    }
  })
}

// The span is a page-owned decoy sharing the extension's id prefix: cleanup is
// constrained to the div shadow style host, so it must survive every path
const PAGE_HTML =
  '<main><p>Report abuse to evil@example.com immediately.</p><p>Unrelated text.</p>' +
  '<span id="birdbrain-styles-page">Page-owned decoy</span></main>'

const SELECTOR_GROUPS: ActiveCaseSelectors[] = [
  {
    caseId: 'case-1',
    caseName: 'Case One',
    selectors: [
      {
        id: 'sel-1',
        caseId: 'case-1',
        pattern: 'evil@example.com',
        isRegex: false,
        enabled: true,
        createdAt: '2026-08-11T00:00:00.000Z'
      }
    ]
  }
]

function setPageHtml(html: string): void {
  document.head.innerHTML = ''
  document.body.innerHTML = html
  // CHECK_SELECTORS reads body.innerText, which jsdom does not implement —
  // back it with textContent so the real matching path runs
  Object.defineProperty(document.body, 'innerText', {
    configurable: true,
    get: () => document.body.textContent ?? ''
  })
}

// Raises the real selection bar (#393) through its live mouseup path, so the
// known answer covers the bar's actual host markup rather than a stand-in
async function raiseSelectionBar(selectionBar: 'icon' | 'expanded' = 'expanded'): Promise<void> {
  sendMessageMock.mockImplementation(async (message: { type: string }) => {
    if (message.type === 'GET_STATE') {
      return { connected: true, activeCaseId: 'case-1', selectionBar }
    }
    return {}
  })
  const p = document.querySelector('p')!
  const range = document.createRange()
  range.selectNodeContents(p)
  const selection = window.getSelection()!
  selection.removeAllRanges()
  selection.addRange(range)
  operatorMouseUp()
  await new Promise((resolve) => setTimeout(resolve, 0))
  await new Promise((resolve) => setTimeout(resolve, 0))
  expect(document.querySelector(SELECTION_BAR_SELECTOR)).not.toBeNull()
  window.getSelection()?.removeAllRanges()
}

// Minimal stand-ins for the browser APIs the screenshot path needs: jsdom has
// no OffscreenCanvas, no scrolling and no layout, so the stitching step is given
// just enough to run with zero collected slices.
function stubScreenshotEnvironment(): void {
  vi.stubGlobal(
    'OffscreenCanvas',
    class {
      getContext(): { drawImage: () => void } {
        return { drawImage: () => {} }
      }
      convertToBlob(): Promise<Blob> {
        return Promise.resolve(new Blob(['png'], { type: 'image/png' }))
      }
    }
  )
  window.scrollTo = () => {}
  window.scrollBy = () => {}
  Object.defineProperty(document.documentElement, 'scrollHeight', {
    configurable: true,
    get: () => 2000
  })
}

beforeAll(async () => {
  vi.stubGlobal('chrome', {
    runtime: {
      onMessage: { addListener: (fn: Listener) => listeners.push(fn) },
      sendMessage: sendMessageMock
    }
  })
  if (typeof globalThis.requestAnimationFrame === 'undefined') {
    vi.stubGlobal('requestAnimationFrame', () => 0)
  }
  stubScreenshotEnvironment()
  // jsdom's Range does not implement getBoundingClientRect; the bar's
  // placement needs one
  Range.prototype.getBoundingClientRect = () =>
    ({
      top: 100,
      bottom: 120,
      left: 40,
      right: 200,
      width: 160,
      height: 20,
      x: 40,
      y: 100,
      toJSON: () => ({})
    }) as DOMRect
  installCustomHighlights()
  // Before the import below: the bar registers its mouseup listener once, at import
  installTrustedInput()
  // Side-effecting import: registers the content script's onMessage listener
  await import('../../extension/src/content')
})

beforeEach(() => {
  // The suppression latch (#393) is module state a previous test's strip
  // leaves raised; every test here starts with the page un-suppressed
  releaseCaptureUiSuppression()
  sendMessageMock.mockReset()
})

describe('capture toast messages', () => {
  it('relays the stored screenshot kind to the degraded card facts', () => {
    setPageHtml(PAGE_HTML)
    const card: CaptureCardDetails = {
      caseId: 'case-1',
      captureId: 'capture-1',
      caseName: 'Nightjar',
      title: 'Original evidence',
      format: 'mhtml',
      hash: 'a'.repeat(64),
      manifestIndex: 42,
      tags: []
    }

    dispatch({
      type: 'UPDATE_CAPTURE_TOAST',
      status: 'degraded',
      message: 'Captured (screenshot too large)',
      card,
      storedScreenshot: 'none'
    })

    const shadow = document.getElementById('birdbrain-capture-toast')!.shadowRoot!
    const facts = shadow.querySelector('.facts')!.textContent!
    expect(facts).toMatch(/^No screenshot stored/)
    expect(facts).not.toContain('Full page')
  })
})

describe('PREPARE_FOR_CAPTURE (#379)', () => {
  it.each([
    ['the icon', 'icon'],
    ['the whole bar', 'expanded']
  ] as const)(
    'strips toast, highlights and %s so the serialised DOM matches the pre-injection page',
    async (_what, selectionBar) => {
      setPageHtml(PAGE_HTML)
      const baseline = document.documentElement.outerHTML

      // Inject real highlights through the live CHECK_SELECTORS path
      const [matches] = dispatch({ type: 'CHECK_SELECTORS', selectors: SELECTOR_GROUPS }) as [
        SelectorMatchInfo[]
      ]
      expect(matches.length).toBeGreaterThan(0)
      expect(markedText()).toEqual(['evil@example.com'])
      expect(document.querySelectorAll('style[data-birdbrain-highlight]').length).toBeGreaterThan(0)

      // Inject the real capture toast and raise the real selection bar (#393)
      showToast({ status: 'capturing' })
      expect(document.getElementById('birdbrain-capture-toast')).not.toBeNull()
      await raiseSelectionBar(selectionBar)

      const responses = dispatch({ type: 'PREPARE_FOR_CAPTURE' })
      expect(responses).toContainEqual({ ok: true })

      expect(document.getElementById('birdbrain-capture-toast')).toBeNull()
      expect(document.querySelector(SELECTION_BAR_SELECTOR)).toBeNull()
      expect(CSS.highlights.size).toBe(0)
      expect(document.querySelectorAll('style[data-birdbrain-highlight]').length).toBe(0)
      // Only the page-owned decoy may survive cleanup
      const remaining = Array.from(document.querySelectorAll('[id^="birdbrain-"]'), (n) => n.id)
      expect(remaining).toEqual(['birdbrain-styles-page'])
      // Known answer: what saveAsMHTML would serialise is the original page
      expect(document.documentElement.outerHTML).toBe(baseline)
    }
  )

  it('leaves a page-owned element carrying the bar id in the serialised DOM', async () => {
    // The strip runs before saveAsMHTML and before every screenshot slice, so
    // matching the bar host on its id alone would delete a page's own element
    // out of the record the capture exists to preserve. Ownership is the
    // marker attribute render() sets, and nothing else carries it.
    setPageHtml(
      '<main><p>Report abuse to evil@example.com immediately.</p>' +
        `<div id="${SELECTION_BAR_ID}">Page-owned, not ours</div></main>`
    )
    const baseline = document.documentElement.outerHTML

    showToast({ status: 'capturing' })
    await raiseSelectionBar()
    expect(document.querySelector(SELECTION_BAR_SELECTOR)).not.toBeNull()

    expect(dispatch({ type: 'PREPARE_FOR_CAPTURE' })).toContainEqual({ ok: true })

    // Known answer: the extension's own bar is gone, the page's node is not,
    // and what saveAsMHTML would serialise is the original page
    expect(document.querySelector(SELECTION_BAR_SELECTOR)).toBeNull()
    expect(document.documentElement.outerHTML).toBe(baseline)

    // The executeScript fallback an orphaned script gets is held to the same
    // answer — it is a separate hand-maintained list, not the same code path.
    // The latch the strip raised has to come down first, or nothing re-raises.
    releaseCaptureUiSuppression()
    await raiseSelectionBar()
    removeInjectedBirdbrainUi()
    expect(document.documentElement.outerHTML).toBe(baseline)
  })

  it('leaves a page-owned element carrying the toast id in the serialised DOM', () => {
    // Same defect as the bar's (#981): the toast host was matched on its id,
    // so a page node sharing it was deleted before the bytes were taken.
    setPageHtml(
      '<main><p>Report abuse to evil@example.com immediately.</p>' +
        `<div id="${TOAST_ID}">Page-owned, not ours</div></main>`
    )
    const baseline = document.documentElement.outerHTML

    showToast({ status: 'capturing' })
    expect(document.querySelector(TOAST_SELECTOR)?.shadowRoot).toBeInstanceOf(ShadowRoot)

    expect(dispatch({ type: 'PREPARE_FOR_CAPTURE' })).toContainEqual({ ok: true })

    expect(document.querySelector(TOAST_SELECTOR)).toBeNull()
    expect(document.documentElement.outerHTML).toBe(baseline)

    // The executeScript fallback is a separate hand-maintained list
    releaseCaptureUiSuppression()
    showToast({ status: 'capturing' })
    expect(document.querySelector(TOAST_SELECTOR)?.shadowRoot).toBeInstanceOf(ShadowRoot)
    removeInjectedBirdbrainUi()
    expect(document.querySelector(TOAST_SELECTOR)).toBeNull()
    expect(document.documentElement.outerHTML).toBe(baseline)
  })

  it('strips the same nodes but leaves the selection when told to keep it (#2890)', async () => {
    setPageHtml(PAGE_HTML)
    const baseline = document.documentElement.outerHTML
    dispatch({ type: 'CHECK_SELECTORS', selectors: SELECTOR_GROUPS })
    showToast({ status: 'capturing' })
    await raiseSelectionBar()
    window.getSelection()!.selectAllChildren(document.querySelectorAll('p')[1])

    removeInjectedBirdbrainUi(true)
    expect(document.documentElement.outerHTML).toBe(baseline)
    expect(window.getSelection()!.toString()).toBe('Unrelated text.')

    removeInjectedBirdbrainUi()
    expect(window.getSelection()!.rangeCount).toBe(0)
  })

  it('strips a toast host a pre-marker extension version left, in the fallback', () => {
    // After an extension update the old content script is orphaned and its toast
    // host stays in the tab; that host was built with the id and no marker.
    setPageHtml(
      '<main><p>Report abuse to evil@example.com immediately.</p>' +
        `<div id="${TOAST_ID}">Page-owned, not ours</div></main>`
    )
    const baseline = document.documentElement.outerHTML

    const legacy = document.createElement('div')
    legacy.id = TOAST_ID
    legacy.attachShadow({ mode: 'open' }).innerHTML =
      '<div class="toast capturing visible"><span class="message">Capturing</span></div>'
    document.body.appendChild(legacy)

    removeInjectedBirdbrainUi()
    expect(legacy.isConnected).toBe(false)
    expect(document.documentElement.outerHTML).toBe(baseline)
  })

  it('removes the real toast when a page forges its marker earlier in the document', () => {
    // The residual limit toast.ts documents: the forged node goes too, but it
    // must not be the only one that goes and leave the real toast in the frame.
    setPageHtml(`<main><div ${TOAST_MARKER}="${TOAST_MARKER_VALUE}">Forged</div></main>`)

    showToast({ status: 'capturing' })
    expect(document.querySelectorAll(TOAST_SELECTOR)).toHaveLength(2)

    expect(dispatch({ type: 'PREPARE_FOR_CAPTURE' })).toContainEqual({ ok: true })
    expect(document.querySelectorAll(TOAST_SELECTOR)).toHaveLength(0)
  })

  it('removes a toast that is mid-dismissal without waiting for its timer', () => {
    setPageHtml(PAGE_HTML)
    updateToast({ status: 'success' })
    expect(document.getElementById('birdbrain-capture-toast')).not.toBeNull()

    dispatch({ type: 'PREPARE_FOR_CAPTURE' })
    expect(document.getElementById('birdbrain-capture-toast')).toBeNull()
  })

  it('responds ok and leaves the DOM untouched when nothing was injected', () => {
    setPageHtml(PAGE_HTML)
    const baseline = document.documentElement.outerHTML

    const responses = dispatch({ type: 'PREPARE_FOR_CAPTURE' })
    expect(responses).toContainEqual({ ok: true })
    expect(document.documentElement.outerHTML).toBe(baseline)
  })

  it('reports which teardown failed instead of claiming a clean page', () => {
    setPageHtml(PAGE_HTML)
    const host = document.createElement('div')
    host.id = TOAST_ID
    host.setAttribute(TOAST_MARKER, TOAST_MARKER_VALUE)
    document.body.appendChild(host)
    // Simulate a teardown that cannot complete: the node refuses to be removed
    const remove = vi.spyOn(host, 'remove').mockImplementation(() => {
      throw new Error('detached host')
    })

    const [response] = dispatch({ type: 'PREPARE_FOR_CAPTURE' }) as [
      { ok: boolean; failures?: string[] }
    ]
    expect(response.ok).toBe(false)
    expect(response.failures?.[0]).toContain('detached host')

    remove.mockRestore()
    host.remove()
  })

  it('supports direct cleanup when an orphaned content script cannot receive messages', async () => {
    setPageHtml(PAGE_HTML)
    const baseline = document.documentElement.outerHTML
    dispatch({ type: 'CHECK_SELECTORS', selectors: SELECTOR_GROUPS })
    showToast({ status: 'capturing' })
    await raiseSelectionBar()

    removeInjectedBirdbrainUi()

    // The page-owned prefix-colliding decoy survives the fallback cleanup too
    expect(document.getElementById('birdbrain-styles-page')).not.toBeNull()
    expect(document.documentElement.outerHTML).toBe(baseline)
  })
})

// Known-answer test for #386: the DOM at the instant a frame is requested is
// the pre-injection page, on every screenshot path — the background having
// suppressed earlier is not what the guarantee rests on.
describe('screenshot paths suppress before any frame (#386)', () => {
  /** Injects the toast and live highlights, returning the pre-injection DOM */
  function injectAllExtensionUi(): string {
    setPageHtml(PAGE_HTML)
    const baseline = document.documentElement.outerHTML
    dispatch({ type: 'CHECK_SELECTORS', selectors: SELECTOR_GROUPS })
    showToast({ status: 'capturing' })
    expect(document.getElementById('birdbrain-capture-toast')).not.toBeNull()
    expect(markedText()).toEqual(['evil@example.com'])
    return baseline
  }

  /** The page a frame shows: its DOM, and the highlights painted over it. */
  const pageInFrame = (): string =>
    document.documentElement.outerHTML + [...CSS.highlights.keys()].join()

  function recordDomAtEachFrame(): string[] {
    const framesSeen: string[] = []
    sendMessageMock.mockImplementation(async (message: { type: string }) => {
      if (message.type === 'REQUEST_VIEWPORT_CAPTURE') {
        framesSeen.push(pageInFrame())
      }
      return {}
    })
    return framesSeen
  }

  it('takes no full-page frame while extension UI is on the page', async () => {
    const baseline = injectAllExtensionUi()
    const framesSeen = recordDomAtEachFrame()

    await dispatchAsync({ type: 'CAPTURE_FULL_PAGE' })

    expect(framesSeen.length).toBeGreaterThan(0)
    for (const dom of framesSeen) {
      expect(dom).not.toContain('birdbrain-capture-toast')
      expect(dom).not.toContain('birdbrain-selector-highlight')
      expect(dom).not.toContain('data-birdbrain-highlight')
      expect(dom).toBe(baseline)
    }
  })

  it('re-strips UI injected between slices, not only before the first frame', async () => {
    const baseline = injectAllExtensionUi()
    const framesSeen: string[] = []
    // A toast arriving mid-capture is the live case: the background holds
    // toasts for a tab that is collecting frames, but an orphaned content
    // script or a concurrent capture's restore can still inject between slices
    sendMessageMock.mockImplementation(async (message: { type: string }) => {
      if (message.type === 'REQUEST_VIEWPORT_CAPTURE') {
        framesSeen.push(pageInFrame())
        showToast({ status: 'capturing' })
        expect(document.getElementById('birdbrain-capture-toast')).not.toBeNull()
        // An orphaned content script's selection bar: the live bar is latched
        // out mid-capture, but a stale script that never saw the strip could
        // still hold its host in the DOM when a slice comes due
        const orphanBar = document.createElement('div')
        orphanBar.id = SELECTION_BAR_ID
        orphanBar.setAttribute(SELECTION_BAR_MARKER, SELECTION_BAR_MARKER_VALUE)
        document.body.appendChild(orphanBar)
      }
      return {}
    })

    await dispatchAsync({ type: 'CAPTURE_FULL_PAGE' })

    // More than one slice, or the injection never gets a later frame to reach
    expect(framesSeen.length).toBeGreaterThan(1)
    for (const dom of framesSeen) {
      expect(dom).not.toContain('birdbrain-capture-toast')
      expect(dom).not.toContain(SELECTION_BAR_ID)
      expect(dom).toBe(baseline)
    }
  })

  it('takes no scrolling-capture frame while extension UI is on the page', async () => {
    injectAllExtensionUi()
    const framesSeen = recordDomAtEachFrame()

    await dispatchAsync({ type: 'CAPTURE_FULL_PAGE_SCROLLING', scrollTimeoutMs: 1 })

    expect(framesSeen.length).toBeGreaterThan(0)
    for (const dom of framesSeen) {
      expect(dom).not.toContain('birdbrain-capture-toast')
      expect(dom).not.toContain('birdbrain-selector-highlight')
      expect(dom).not.toContain('data-birdbrain-highlight')
    }
  })

  it('aborts the frame rather than capturing a page it cannot clear', async () => {
    injectAllExtensionUi()
    const toastHost = document.getElementById('birdbrain-capture-toast')!
    const remove = vi.spyOn(toastHost, 'remove').mockImplementation(() => {
      throw new Error('detached host')
    })
    const framesSeen = recordDomAtEachFrame()

    const response = (await dispatchAsync({ type: 'CAPTURE_FULL_PAGE' })) as {
      error?: string
      suppressionFailed?: boolean
    }

    expect(framesSeen).toEqual([])
    expect(response.suppressionFailed).toBe(true)
    expect(response.error).toContain('detached host')

    remove.mockRestore()
  })
})
