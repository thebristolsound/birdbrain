// The background half of the capture-UI suppression protocol (#386). The
// content script produces `suppressionFailed`; this is the consumer that
// decides whether an image — and the MHTML collected beside it — ships. Every
// case here drives the real `manualCaptureTab` with screenshots enabled, which
// `manualCaptureConcurrency.test.ts` deliberately does not (`captureScreenshots`
// is false there, so no screenshot path runs at all).
import { describe, it, expect, vi, beforeAll, beforeEach } from 'vitest'
import type {
  ActiveSelectorsResult,
  CaptureServerStatus,
  CaptureUploadResult
} from '@shared/schemas'

vi.mock('@extension/utils/api', () => ({
  getStatus: vi.fn(),
  getActiveSelectors: vi.fn(),
  sendMhtmlCapture: vi.fn(),
  createSelector: vi.fn()
}))

import {
  getStatus,
  getActiveSelectors,
  sendMhtmlCapture,
  createSelector
} from '@extension/utils/api'
import { removeInjectedBirdbrainUi } from '../../extension/src/captureHygiene'

type SendResponse = (response?: unknown) => void
type Listener = (message: unknown, sender: unknown, sendResponse: SendResponse) => unknown

const EXTENSION_ID = 'birdbrain-test'
const TAB = { id: 1, url: 'https://example.test/page', title: 'Example', active: true, windowId: 1 }

const runtimeListeners: Listener[] = []
type ContextMenuListener = (info: { menuItemId: string }, tab: typeof TAB) => Promise<void>
let contextMenuListener: ContextMenuListener | undefined
// Every observable step of a capture, in order — the assertions are about
// ordering (suppression before the frame) as much as about what was called
const events: string[] = []
const toasts: Array<{ status?: string; message?: string }> = []
// The full capture-outcome messages, beyond the status/message slice `toasts`
// records — the card outcome carries the stored screenshot kind (#1769).
const outcomeMessages: Array<Record<string, unknown>> = []

// Per-test control over what each capture path answers. Each frame has its
// own data URL, and the fetch stub turns a URL into a blob of that text, so
// a test can tell which frame was uploaded.
const FULL_PAGE_FRAME = 'data:image/png;base64,AAAA'
const SCROLLING_FRAME = 'data:image/png;base64,SSSS'
const VIEWPORT_FRAME = 'data:image/png;base64,BBBB'
let fullPageResponse: Record<string, unknown> = { screenshot: FULL_PAGE_FRAME }
let scrollingResponse: Record<string, unknown> | 'throw' = { screenshot: SCROLLING_FRAME }
// How many archives come back unreadable, from the next one on
let archivesGone = 0
let viewportFails = false
let viewportError = ''
// Called while Chrome takes the visible-area frame, some time after it was asked for.
let duringFrame: () => void = () => {}
// What chrome.tabs.get answers
let tabNow = TAB
const activatedListeners = new Set<(active: { tabId: number; windowId: number }) => void>()
let prepareResponse: Record<string, unknown> | 'throw' = { ok: true }
let executeScriptFails = false
// What chrome.runtime.getManifest() answers: an unstamped manifest by default,
// the shape the extension build writes when a test sets one.
const UNSTAMPED_MANIFEST = { version: '0.0.0-test' }
let manifest: { version: string; version_name?: string } = UNSTAMPED_MANIFEST

function dispatch(message: unknown, sender: Record<string, unknown> = {}): void {
  for (const listener of runtimeListeners) {
    listener(message, { id: EXTENSION_ID, ...sender }, () => {})
  }
}

async function flush(turns = 8): Promise<void> {
  for (let i = 0; i < turns; i++) {
    await new Promise((resolve) => setTimeout(resolve, 0))
  }
}

const STATUS: CaptureServerStatus = {
  running: true,
  paired: true,
  protocol: 1,
  activeCase: { id: 'case-a', name: 'Case A' },
  sessionActive: false,
  captureCount: 0,
  autoCaptureMode: 'notify',
  cases: [{ id: 'case-a', name: 'Case A' }],
  ignoredUrlPatterns: [],
  captureScreenshots: true,
  dedupeWindowSeconds: 60,
  theme: 'dark'
}

const SELECTOR_GROUPS: ActiveSelectorsResult = [
  {
    caseId: 'case-a',
    caseName: 'Case A',
    selectors: [
      {
        id: 'sel-1',
        caseId: 'case-a',
        pattern: 'evil@example.com',
        isRegex: false,
        enabled: true,
        createdAt: '2026-08-13T00:00:00.000Z'
      }
    ]
  }
]

const UPLOAD_RESULT: CaptureUploadResult = {
  captureId: 'cap-1',
  hash: 'deadbeef',
  status: 'ok',
  source: 'manual',
  screenshotStatus: 'saved'
}

/** The screenshot blob handed to the upload, or undefined when none shipped */
function uploadedScreenshot(): Blob | undefined {
  const call = vi.mocked(sendMhtmlCapture).mock.calls.at(-1)
  return call?.[0].screenshot
}

beforeAll(async () => {
  vi.mocked(getStatus).mockResolvedValue(STATUS)
  vi.mocked(getActiveSelectors).mockResolvedValue(SELECTOR_GROUPS)
  vi.mocked(sendMhtmlCapture).mockResolvedValue(UPLOAD_RESULT)
  vi.mocked(createSelector).mockResolvedValue({
    selector: {
      id: 'sel-created',
      caseId: 'case-1',
      pattern: 'x',
      isRegex: false,
      enabled: true,
      createdAt: '2026-01-01T00:00:00.000Z'
    },
    status: 'ok'
  })
  vi.spyOn(console, 'warn').mockImplementation(() => {})
  vi.spyOn(console, 'error').mockImplementation(() => {})

  vi.stubGlobal('fetch', async (url: string) => ({ blob: async () => new Blob([url]) }))
  vi.stubGlobal('chrome', {
    runtime: {
      id: EXTENSION_ID,
      lastError: undefined,
      getManifest: () => manifest,
      onMessage: { addListener: (fn: Listener) => runtimeListeners.push(fn) },
      onInstalled: { addListener: () => {} }
    },
    webRequest: {
      onHeadersReceived: { addListener: () => {} },
      onBeforeRequest: { addListener: () => {} }
    },
    tabs: {
      onRemoved: { addListener: () => {} },
      onUpdated: { addListener: () => {} },
      onActivated: {
        addListener: (fn: () => void) => activatedListeners.add(fn),
        removeListener: (fn: () => void) => activatedListeners.delete(fn)
      },
      query: (_query: unknown, callback: (tabs: unknown[]) => void) => callback([]),
      get: (tabId: number, callback?: (tab: typeof TAB) => void) => {
        if (callback) {
          callback(tabNow)
          return undefined
        }
        return Promise.resolve(tabNow)
      },
      captureVisibleTab: async () => {
        events.push('captureVisibleTab')
        await new Promise((resolve) => setTimeout(resolve, 0))
        duringFrame()
        if (viewportFails) throw new Error(viewportError)
        return VIEWPORT_FRAME
      },
      sendMessage: (
        _tabId: number,
        message: {
          type: string
          status?: string
          message?: string
          card?: unknown
          storedScreenshot?: unknown
        }
      ) => {
        events.push(message.type)
        if (message.type === 'PREPARE_FOR_CAPTURE') {
          return prepareResponse === 'throw'
            ? Promise.reject(new Error('Receiving end does not exist'))
            : Promise.resolve(prepareResponse)
        }
        if (message.type === 'CAPTURE_FULL_PAGE') return Promise.resolve(fullPageResponse)
        if (message.type === 'CAPTURE_FULL_PAGE_SCROLLING') {
          return scrollingResponse === 'throw'
            ? Promise.reject(new Error('Receiving end does not exist'))
            : Promise.resolve(scrollingResponse)
        }
        if (message.type === 'CHECK_SELECTORS') return Promise.resolve([])
        if (message.type === 'UPDATE_CAPTURE_TOAST' || message.type === 'SHOW_CAPTURE_TOAST') {
          toasts.push({ status: message.status, message: message.message })
          if (message.type === 'UPDATE_CAPTURE_TOAST') outcomeMessages.push({ ...message })
        }
        return Promise.resolve(undefined)
      }
    },
    pageCapture: {
      saveAsMHTML: (_details: unknown, callback: (blob: Blob) => void) => {
        events.push('saveAsMHTML')
        const gone = { arrayBuffer: () => Promise.reject(new Error('gone')) }
        const archive = new Blob(['mhtml'])
        callback(archivesGone-- > 0 ? Object.assign(archive, { slice: () => gone }) : archive)
      }
    },
    scripting: {
      executeScript: (details: { func: () => unknown }) => {
        if (details.func === removeInjectedBirdbrainUi) {
          events.push('executeScript:strip')
          if (executeScriptFails) return Promise.reject(new Error('Cannot access contents of url'))
          return Promise.resolve([{ result: undefined }])
        }
        return Promise.resolve([{ result: 'page text' }])
      }
    },
    action: {
      setIcon: () => Promise.resolve(),
      setBadgeText: () => {},
      setBadgeBackgroundColor: () => {},
      setTitle: () => {}
    },
    contextMenus: {
      create: () => {},
      update: () => Promise.resolve(),
      onClicked: {
        addListener: (listener: ContextMenuListener) => {
          contextMenuListener = listener
        }
      }
    },
    alarms: {
      get: (_name: string, callback: (alarm?: unknown) => void) => callback(undefined),
      create: () => {},
      onAlarm: { addListener: () => {} }
    },
    windows: { WINDOW_ID_NONE: -1 }
  })

  // Side-effecting import: registers listeners and runs the initial checkStatus
  await import('../../extension/src/background')
  await flush()
})

beforeEach(() => {
  events.length = 0
  toasts.length = 0
  outcomeMessages.length = 0
  fullPageResponse = { screenshot: FULL_PAGE_FRAME }
  scrollingResponse = { screenshot: SCROLLING_FRAME }
  viewportFails = false
  viewportError = 'Tab is not visible'
  duringFrame = () => {}
  tabNow = TAB
  archivesGone = 0
  prepareResponse = { ok: true }
  executeScriptFails = false
  manifest = UNSTAMPED_MANIFEST
  vi.mocked(sendMhtmlCapture).mockClear()
})

describe('background screenshot paths under suppression (#386)', () => {
  it('suppresses before the frame and ships the full-page screenshot', async () => {
    dispatch({ type: 'MANUAL_CAPTURE', tabId: TAB.id, caseId: 'case-a' })
    await flush()

    expect(events.indexOf('PREPARE_FOR_CAPTURE')).toBeLessThan(events.indexOf('CAPTURE_FULL_PAGE'))
    expect(events).not.toContain('captureVisibleTab')
    expect(vi.mocked(sendMhtmlCapture)).toHaveBeenCalledTimes(1)
    expect(uploadedScreenshot()).toBeInstanceOf(Blob)
  })

  it('re-suppresses immediately before the viewport frame it falls back to', async () => {
    fullPageResponse = { error: 'OffscreenCanvas is not available in this context' }

    dispatch({ type: 'MANUAL_CAPTURE', tabId: TAB.id, caseId: 'case-a' })
    await flush()

    // The frame must be preceded by its own strip, not only by the one the
    // boundary ran before the capture started
    const frame = events.indexOf('captureVisibleTab')
    expect(frame).toBeGreaterThan(-1)
    expect(events.lastIndexOf('PREPARE_FOR_CAPTURE')).toBeLessThan(frame)
    expect(events.filter((e) => e === 'PREPARE_FOR_CAPTURE')).toHaveLength(2)
    expect(uploadedScreenshot()).toBeInstanceOf(Blob)
  })

  it('aborts the whole capture — MHTML included — when the page cannot be cleared', async () => {
    fullPageResponse = { error: 'detached host', suppressionFailed: true }

    dispatch({ type: 'MANUAL_CAPTURE', tabId: TAB.id, caseId: 'case-a' })
    await flush()

    // No fallback frame of the same page, and nothing stored: the MHTML taken
    // in the same bracket is a snapshot of that same uncleaned page
    expect(events).not.toContain('captureVisibleTab')
    expect(vi.mocked(sendMhtmlCapture)).not.toHaveBeenCalled()
    expect(toasts.at(-1)).toEqual({
      status: 'error',
      message: 'Not captured: Birdbrain could not clear its own controls from the page.'
    })
  })

  it('aborts on the scrolling path too, without falling back to full-page', async () => {
    scrollingResponse = { error: 'detached host', suppressionFailed: true }

    // Only the context menu reaches the scrolling path
    await contextMenuListener?.({ menuItemId: 'birdbrain-capture-scrolling' }, TAB)
    await flush()

    expect(events).toContain('CAPTURE_FULL_PAGE_SCROLLING')
    expect(events).not.toContain('CAPTURE_FULL_PAGE')
    expect(events).not.toContain('captureVisibleTab')
    expect(vi.mocked(sendMhtmlCapture)).not.toHaveBeenCalled()
    expect(toasts.at(-1)?.status).toBe('error')
  })

  // The screenshot moves fixed elements, so an archive taken during it would store them moved
  it.each([
    ['birdbrain-capture-full-page', 'CAPTURE_FULL_PAGE'],
    ['birdbrain-capture-scrolling', 'CAPTURE_FULL_PAGE_SCROLLING']
  ])('takes both archives before the screenshot starts (%s)', async (menuItemId, screenshot) => {
    archivesGone = 1
    await contextMenuListener?.({ menuItemId }, TAB)
    await flush()

    expect(events.filter((e) => e === 'saveAsMHTML' || e === screenshot)).toEqual([
      'saveAsMHTML',
      'saveAsMHTML',
      screenshot
    ])
    expect(vi.mocked(sendMhtmlCapture)).toHaveBeenCalledTimes(1)
  })

  it('strips directly when the content script reports it could not clear itself', async () => {
    prepareResponse = { ok: false, failures: ['detached host'] }

    dispatch({ type: 'MANUAL_CAPTURE', tabId: TAB.id, caseId: 'case-a' })
    await flush()

    expect(events).toContain('executeScript:strip')
    expect(vi.mocked(sendMhtmlCapture)).toHaveBeenCalledTimes(1)
  })

  it('aborts when neither the content script nor the direct strip can clear the page', async () => {
    prepareResponse = 'throw'
    executeScriptFails = true

    dispatch({ type: 'MANUAL_CAPTURE', tabId: TAB.id, caseId: 'case-a' })
    await flush()

    expect(events).not.toContain('saveAsMHTML')
    expect(vi.mocked(sendMhtmlCapture)).not.toHaveBeenCalled()
    expect(toasts.at(-1)?.status).toBe('error')
  })
})

// Every field the manual path sends to the app. A fallback changes what the
// operator is told and nothing the app receives: no field names the kind of
// screenshot requested or taken (#1667 leaves that to the record-side work).
const UPLOAD_FIELDS = [
  'browserVersion',
  'caseId',
  'extensionVersion',
  'mhtml',
  'screenshot',
  'source',
  'textContent',
  'timestamp',
  'title',
  'url',
  'userAgent'
]

function uploadedFields(): string[] {
  const payload = vi.mocked(sendMhtmlCapture).mock.calls.at(-1)?.[0] ?? {}
  return Object.keys(payload).sort()
}

async function captureScrolling(): Promise<void> {
  await contextMenuListener?.({ menuItemId: 'birdbrain-capture-scrolling' }, TAB)
  await flush()
}

async function captureFullPage(): Promise<void> {
  dispatch({ type: 'MANUAL_CAPTURE', tabId: TAB.id, caseId: 'case-a' })
  await flush()
}

describe('a screenshot fallback is reported to the operator (#1667)', () => {
  it.each([
    { name: 'a full-page capture with no fallback', run: captureFullPage, frame: FULL_PAGE_FRAME },
    { name: 'a scrolling capture with no fallback', run: captureScrolling, frame: SCROLLING_FRAME }
  ])('reports $name as a plain success', async ({ run, frame }) => {
    await run()

    expect(toasts.at(-1)).toEqual({ status: 'success', message: undefined })
    expect(await uploadedScreenshot()?.text()).toBe(frame)
    expect(uploadedFields()).toEqual(UPLOAD_FIELDS)
  })

  it.each([
    { name: 'answers with an error', response: { error: 'scroll phase timed out' } },
    { name: 'throws', response: 'throw' as const }
  ])(
    'reports a scrolling capture whose content script $name as degraded to full-page',
    async ({ response }) => {
      scrollingResponse = response

      await captureScrolling()

      expect(toasts.at(-1)).toEqual({
        status: 'degraded',
        message: 'Captured (scrolling screenshot failed; full-page screenshot taken)'
      })
      expect(await uploadedScreenshot()?.text()).toBe(FULL_PAGE_FRAME)
      expect(uploadedFields()).toEqual(UPLOAD_FIELDS)
    }
  )

  it('reports a full-page capture that fell back to the viewport', async () => {
    fullPageResponse = { error: 'OffscreenCanvas is not available in this context' }

    await captureFullPage()

    expect(toasts.at(-1)).toEqual({
      status: 'degraded',
      message: 'Captured (full-page screenshot failed; visible part of the page only)'
    })
    expect(await uploadedScreenshot()?.text()).toBe(VIEWPORT_FRAME)
    expect(uploadedFields()).toEqual(UPLOAD_FIELDS)
  })

  it('reports the viewport outcome when a scrolling capture falls back twice', async () => {
    scrollingResponse = { error: 'scroll phase timed out' }
    fullPageResponse = { error: 'OffscreenCanvas is not available in this context' }

    await captureScrolling()

    expect(toasts.at(-1)).toEqual({
      status: 'degraded',
      message: 'Captured (scrolling screenshot failed; visible part of the page only)'
    })
    expect(await uploadedScreenshot()?.text()).toBe(VIEWPORT_FRAME)
    expect(uploadedFields()).toEqual(UPLOAD_FIELDS)
  })

  it('reports a capture whose every screenshot path failed as having none', async () => {
    fullPageResponse = { error: 'OffscreenCanvas is not available in this context' }
    viewportFails = true

    await captureFullPage()

    expect(toasts.at(-1)).toEqual({
      status: 'degraded',
      message: 'Captured (full-page screenshot failed; no screenshot taken)'
    })
    expect(uploadedScreenshot()).toBeUndefined()
    expect(uploadedFields()).toEqual(UPLOAD_FIELDS)
  })

  it('keeps the dropped-screenshot message when a fallback also happened', async () => {
    scrollingResponse = { error: 'scroll phase timed out' }
    vi.mocked(sendMhtmlCapture).mockResolvedValueOnce({
      ...UPLOAD_RESULT,
      screenshotStatus: 'dropped'
    })

    await captureScrolling()

    expect(toasts.at(-1)).toEqual({
      status: 'degraded',
      message: 'Captured (screenshot too large)'
    })
    expect(await uploadedScreenshot()?.text()).toBe(FULL_PAGE_FRAME)
    expect(uploadedFields()).toEqual(UPLOAD_FIELDS)
  })

  it('fails the capture rather than report a fallback when its frame cannot be cleared', async () => {
    scrollingResponse = { error: 'scroll phase timed out' }
    fullPageResponse = { error: 'detached host', suppressionFailed: true }

    await captureScrolling()

    expect(vi.mocked(sendMhtmlCapture)).not.toHaveBeenCalled()
    expect(toasts.at(-1)).toEqual({
      status: 'error',
      message: 'Not captured: Birdbrain could not clear its own controls from the page.'
    })
  })

  it('carries the stored screenshot kind on the card outcome of a fallback capture', async () => {
    fullPageResponse = { error: 'OffscreenCanvas is not available in this context' }

    await captureFullPage()

    // The card outcome is the background → toast contract: what it names as
    // stored must be the screenshot the upload actually carried (the viewport
    // frame here), so the card renders that instead of the requested mode.
    expect(outcomeMessages.at(-1)).toMatchObject({
      type: 'UPDATE_CAPTURE_TOAST',
      status: 'degraded',
      message: 'Captured (full-page screenshot failed; visible part of the page only)',
      storedScreenshot: 'viewport'
    })
    expect(await uploadedScreenshot()?.text()).toBe(VIEWPORT_FRAME)
    expect(outcomeMessages.at(-1)?.card).toBeDefined()
  })

  it('names no screenshot on the card when the visible area was refused too (#2510)', async () => {
    // What the page script answers when Chrome refused every frame of the full-page screenshot.
    fullPageResponse = { error: 'Error: No frame of the full-page screenshot could be taken' }
    viewportFails = true

    await captureFullPage()

    expect(outcomeMessages.at(-1)).toMatchObject({
      status: 'degraded',
      message: 'Captured (full-page screenshot failed; no screenshot taken)',
      storedScreenshot: 'none'
    })
    expect(uploadedScreenshot()).toBeUndefined()
  })

  it('carries no stored screenshot kind on the outcome whose upload was dropped', async () => {
    vi.mocked(sendMhtmlCapture).mockResolvedValueOnce({
      ...UPLOAD_RESULT,
      screenshotStatus: 'dropped'
    })

    await captureFullPage()

    expect(outcomeMessages.at(-1)).toMatchObject({
      status: 'degraded',
      message: 'Captured (screenshot too large)',
      storedScreenshot: 'none'
    })
  })

  it('carries the requested kind on a plain-success outcome', async () => {
    await captureFullPage()

    expect(outcomeMessages.at(-1)).toMatchObject({
      status: 'success',
      storedScreenshot: 'full-page'
    })
  })
})

describe('a screenshot cut short at the size limit is reported as partial (#2508)', () => {
  const CUT = { reachedHeight: 20_000, pageHeight: 30_000 }
  const CUT_NOTE =
    'partial screenshot: cut at the size limit, 20,000 pixels down a 30,000-pixel page'

  function uploadedWithoutTimestamp(): Record<string, unknown> {
    const payload = vi.mocked(sendMhtmlCapture).mock.calls.at(-1)?.[0]
    return { ...payload, timestamp: undefined }
  }

  it.each([
    { route: 'full-page', run: captureFullPage, frame: FULL_PAGE_FRAME },
    { route: 'scrolling', run: captureScrolling, frame: SCROLLING_FRAME }
  ])('says so on the $route route and uploads what it always has', async ({ run, frame }) => {
    await run()
    const completeUpload = uploadedWithoutTimestamp()
    fullPageResponse = { screenshot: FULL_PAGE_FRAME, cut: CUT }
    scrollingResponse = { screenshot: SCROLLING_FRAME, cut: CUT }

    await run()

    expect(outcomeMessages.at(-1)).toMatchObject({
      status: 'degraded',
      message: `Captured (${CUT_NOTE})`,
      storedScreenshot: 'partial'
    })
    expect(outcomeMessages.at(-1)?.card).toBeDefined()
    expect(vi.mocked(sendMhtmlCapture)).toHaveBeenCalledTimes(2)
    expect(uploadedFields()).toEqual(UPLOAD_FIELDS)
    expect(uploadedWithoutTimestamp()).toEqual(completeUpload)
    expect(await uploadedScreenshot()?.text()).toBe(frame)
  })

  it.each([
    { route: 'full-page', run: captureFullPage },
    { route: 'scrolling', run: captureScrolling }
  ])('says so on the $route route when a frame failed (#2896)', async ({ run }) => {
    await run()
    const completeUpload = uploadedWithoutTimestamp()
    fullPageResponse = { screenshot: FULL_PAGE_FRAME, cut: { ...CUT, frameFailed: true } }
    scrollingResponse = { screenshot: SCROLLING_FRAME, cut: { ...CUT, frameFailed: true } }

    await run()

    expect(outcomeMessages.at(-1)).toMatchObject({
      status: 'degraded',
      message:
        'Captured (partial screenshot: cut where a picture failed, 20,000 pixels down a 30,000-pixel page)',
      storedScreenshot: 'partial'
    })
    expect(uploadedFields()).toEqual(UPLOAD_FIELDS)
    expect(uploadedWithoutTimestamp()).toEqual(completeUpload)
  })

  it('names both shortfalls when a scrolling capture fell back to a cut full-page one', async () => {
    scrollingResponse = { error: 'scroll phase timed out' }
    fullPageResponse = { screenshot: FULL_PAGE_FRAME, cut: CUT }

    await captureScrolling()

    expect(outcomeMessages.at(-1)).toMatchObject({
      status: 'degraded',
      message: `Captured (scrolling screenshot failed; ${CUT_NOTE})`,
      storedScreenshot: 'partial'
    })
    expect(uploadedFields()).toEqual(UPLOAD_FIELDS)
  })

  it('reports a cut screenshot the server dropped as none stored', async () => {
    fullPageResponse = { screenshot: FULL_PAGE_FRAME, cut: CUT }
    vi.mocked(sendMhtmlCapture).mockResolvedValueOnce({
      ...UPLOAD_RESULT,
      screenshotStatus: 'dropped'
    })

    await captureFullPage()

    expect(outcomeMessages.at(-1)).toMatchObject({
      status: 'degraded',
      message: 'Captured (screenshot too large)',
      storedScreenshot: 'none'
    })
  })

  it("reports the cut again after the card's Capture again", async () => {
    scrollingResponse = { screenshot: SCROLLING_FRAME, cut: CUT }
    await captureScrolling()
    outcomeMessages.length = 0

    dispatch(
      {
        type: 'CAPTURE_CARD_ACTION',
        captureId: UPLOAD_RESULT.captureId,
        action: 'recapture',
        scrolling: true
      },
      { tab: TAB }
    )
    await flush()

    expect(outcomeMessages).toHaveLength(1)
    expect(outcomeMessages[0]).toMatchObject({
      status: 'degraded',
      message: `Captured (${CUT_NOTE})`,
      storedScreenshot: 'partial'
    })
  })

  it('puts the card on the page only after every frame and the saved page are taken', async () => {
    fullPageResponse = { screenshot: FULL_PAGE_FRAME, cut: CUT }

    await captureFullPage()

    const outcome = events.indexOf('UPDATE_CAPTURE_TOAST')
    expect(events.filter((e) => e === 'UPDATE_CAPTURE_TOAST')).toHaveLength(1)
    expect(outcome).toBeGreaterThan(events.lastIndexOf('CAPTURE_FULL_PAGE'))
    expect(outcome).toBeGreaterThan(events.lastIndexOf('saveAsMHTML'))
    expect(outcome).toBeGreaterThan(events.lastIndexOf('RELEASE_CAPTURE_UI'))
  })
})

describe('the extension version a capture records (#726)', () => {
  it('sends the full release string the build stamped into the manifest', async () => {
    manifest = { version: '1.0.1.26', version_name: '1.0.1-beta.26' }

    await captureFullPage()

    expect(vi.mocked(sendMhtmlCapture).mock.calls.at(-1)?.[0].extensionVersion).toBe(
      '1.0.1-beta.26'
    )
  })

  it('sends the manifest version when the manifest carries no release string', async () => {
    await captureFullPage()

    expect(vi.mocked(sendMhtmlCapture).mock.calls.at(-1)?.[0].extensionVersion).toBe('0.0.0-test')
  })
})

// Chrome takes a picture of whatever tab is in front, so one taken while the operator switches tabs
// can be of another page.
describe('a frame of another tab is refused', () => {
  const OTHER_TAB = 2
  const NOT_PERMITTED = "Either the '<all_urls>' or 'activeTab' permission is required."
  const bringToFront = (tabId: number, windowId = TAB.windowId): void => {
    if (windowId === TAB.windowId) tabNow = { ...TAB, active: tabId === TAB.id }
    for (const listener of activatedListeners) listener({ tabId, windowId })
  }
  const switchAway = (): void => bringToFront(OTHER_TAB)
  const switchAwayAndBack = (): void => {
    bringToFront(OTHER_TAB)
    bringToFront(TAB.id)
  }
  // Chrome reported the switch before this frame was asked for.
  const switchedJustBefore = (): void => {
    tabNow = { ...TAB, active: false }
  }
  const moveToAnotherWindow = (): void => {
    tabNow = { ...TAB, windowId: 7 }
  }

  const requestFrame = (): Promise<{ dataUrl?: string; error?: string }> =>
    new Promise((resolve) => {
      for (const listener of runtimeListeners) {
        listener(
          { type: 'REQUEST_VIEWPORT_CAPTURE' },
          { id: EXTENSION_ID, tab: TAB },
          resolve as SendResponse
        )
      }
    })

  it.each([
    ['the operator switched to another tab', switchAway],
    ['the operator switched to another tab and back', switchAwayAndBack],
    ['the operator had just switched to another tab', switchedJustBefore],
    ['the tab moved to another window', moveToAnotherWindow]
  ])('gives the page script no frame when %s', async (_what, change) => {
    duringFrame = change

    expect(await requestFrame()).toEqual({
      error: 'Error: Another tab came to the front; the picture may be of that tab'
    })
    expect(activatedListeners.size).toBe(0)
  })

  // The page script asks no more after this error, and here this tab may soon be back.
  it.each([
    [switchAway, 'Another tab came to the front; the picture may be of that tab'],
    [() => {}, NOT_PERMITTED]
  ])('says whether a frame Chrome does not permit was of this tab (%#)', async (change, error) => {
    viewportFails = true
    viewportError = NOT_PERMITTED
    duringFrame = change

    expect(await requestFrame()).toEqual({ error: `Error: ${error}` })
    expect(activatedListeners.size).toBe(0)
  })

  it('gives the frame when only another window switched tabs', async () => {
    duringFrame = () => bringToFront(OTHER_TAB, 7)

    expect(await requestFrame()).toEqual({ dataUrl: VIEWPORT_FRAME })
    expect(activatedListeners.size).toBe(0)
  })

  it('stores no visible-area screenshot of it either', async () => {
    fullPageResponse = { error: 'OffscreenCanvas is not available in this context' }
    duringFrame = switchAwayAndBack

    dispatch({ type: 'MANUAL_CAPTURE', tabId: TAB.id, caseId: 'case-a' })
    await flush()

    expect(events).toContain('captureVisibleTab')
    expect(vi.mocked(sendMhtmlCapture)).toHaveBeenCalledTimes(1)
    expect(uploadedScreenshot()).toBeUndefined()
    expect(toasts.at(-1)).toEqual({
      status: 'degraded',
      message: 'Captured (full-page screenshot failed; no screenshot taken)'
    })
  })
})
