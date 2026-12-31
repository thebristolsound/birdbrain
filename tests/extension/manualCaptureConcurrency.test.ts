// Regression test for the concurrent-capture race (#379, PR #407 review):
// two manual captures for different cases on one tab must not re-inject
// selector highlights (CHECK_SELECTORS) or show a toast while either capture
// is still collecting its MHTML/screenshot frames — the finishing capture's
// restore path would otherwise bake extension UI into the in-flight one.
import { describe, it, expect, vi, beforeAll, afterEach } from 'vitest'
import type {
  CaptureCardDetails,
  ActiveSelectorsResult,
  CaptureServerStatus,
  CaptureUploadResult
} from '@shared/schemas'
import { NO_OPERATOR_NAME } from '@shared/constants'

vi.mock('@extension/utils/api', () => ({
  getStatus: vi.fn(),
  getActiveSelectors: vi.fn(),
  sendMhtmlCapture: vi.fn(),
  createSelector: vi.fn(),
  getCaptureCard: vi.fn(),
  setCaptureCardTag: vi.fn()
}))

import {
  getStatus,
  getActiveSelectors,
  sendMhtmlCapture,
  createSelector,
  getCaptureCard,
  setCaptureCardTag
} from '@extension/utils/api'
import { removeInjectedBirdbrainUi } from '../../extension/src/captureHygiene'

type SendResponse = (response?: unknown) => void
type Listener = (message: unknown, sender: unknown, sendResponse: SendResponse) => unknown

const EXTENSION_ID = 'birdbrain-test'
const TAB = { id: 1, url: 'https://example.test/page', title: 'Example', active: true, windowId: 1 }
const TAB2 = {
  id: 2,
  url: 'https://example.test/other',
  title: 'Other',
  active: false,
  windowId: 1
}

// The webRequest main-frame listener the worker registers, so a test can feed
// it a response and watch what the next capture attests (#797).
type HeadersReceivedListener = (details: {
  tabId: number
  url: string
  statusCode?: number
  responseHeaders?: Array<{ name: string; value?: string }>
}) => unknown

let headersReceivedListener: HeadersReceivedListener | undefined
const runtimeListeners: Listener[] = []
let contextMenuListener:
  | ((info: { menuItemId: string; selectionText?: string }, tab: typeof TAB) => Promise<void>)
  | undefined
const sentMessages: Array<{
  tabId: number
  type: string
  status?: string
  message?: string
  card?: CaptureCardDetails
}> = []
let rejectPrepare = false
const executeScriptCalls: Array<{
  target: { tabId: number }
  func: () => unknown
  args?: unknown[]
}> = []
// What the page answers when its text is read. A test sets it to run the injected function over a
// page of its own, or to fail the read.
let readPageText: (func: () => unknown) => Promise<unknown> = async () => 'page text'
// One pending saveAsMHTML callback per in-flight capture, in start order —
// resolving one lets that capture finish while the other stays mid-frame
const mhtmlCallbacks: Array<(blob: Blob) => void> = []
const uploadResolvers: Array<(result: CaptureUploadResult) => void> = []
const uploadRejecters: Array<(err: unknown) => void> = []
// Simulates a mid-capture navigation: tabs.get reports this URL once set, so
// the finally-path re-read sees the navigated page, not the capture-time one
const tabUrlOverride = new Map<number, string>()
// When set, promise-form tabs.get reads wait on it, so a test can act while
// the capture's post-frame URL read is in flight (#982)
let holdTabRead: Promise<void> | undefined

function sentOfType(type: string): number {
  return sentMessages.filter((m) => m.type === type).length
}

function sentOfTypeTo(type: string, tabId: number): number {
  return sentMessages.filter((m) => m.type === type && m.tabId === tabId).length
}

function dispatch(message: unknown): void {
  for (const listener of runtimeListeners) {
    listener(message, { id: EXTENSION_ID }, () => {})
  }
}

function dispatchWithResponse(message: unknown): Promise<unknown> {
  return new Promise((resolve) => {
    for (const listener of runtimeListeners) listener(message, { id: EXTENSION_ID }, resolve)
  })
}

const ALREADY_RUNNING = 'Not captured: a capture, Tag or Quote in this tab is already running.'

const runningNotices = (tabId: number): number =>
  sentMessages.filter(
    (m) => m.tabId === tabId && m.type === 'UPDATE_CAPTURE_TOAST' && m.message === ALREADY_RUNNING
  ).length

// Flush enough macrotask turns for the capture pipeline's awaits to settle
async function flush(turns = 5): Promise<void> {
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
  cases: [
    { id: 'case-a', name: 'Case A' },
    { id: 'case-b', name: 'Case B' }
  ],
  ignoredUrlPatterns: [],
  captureScreenshots: false,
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
        createdAt: '2026-08-12T00:00:00.000Z'
      }
    ]
  }
]

const UPLOAD_RESULT: CaptureUploadResult = {
  captureId: 'cap-1',
  hash: 'deadbeef',
  status: 'ok',
  source: 'manual',
  screenshotStatus: 'none'
}

beforeAll(async () => {
  vi.mocked(getCaptureCard).mockRejectedValue(new Error('metadata unavailable'))
  vi.mocked(getStatus).mockResolvedValue(STATUS)
  vi.mocked(getActiveSelectors).mockResolvedValue(SELECTOR_GROUPS)
  vi.mocked(sendMhtmlCapture).mockImplementation(
    () =>
      new Promise((resolve, reject) => {
        uploadResolvers.push(resolve)
        uploadRejecters.push(reject)
      })
  )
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

  vi.stubGlobal('chrome', {
    runtime: {
      id: EXTENSION_ID,
      lastError: undefined,
      getManifest: () => ({ version: '0.0.0-test' }),
      onMessage: { addListener: (fn: Listener) => runtimeListeners.push(fn) },
      onInstalled: { addListener: () => {} }
    },
    webRequest: {
      onHeadersReceived: {
        addListener: (fn: HeadersReceivedListener) => {
          headersReceivedListener = fn
        }
      },
      onBeforeRequest: { addListener: () => {} }
    },
    tabs: {
      create: vi.fn().mockResolvedValue(TAB),
      onRemoved: { addListener: () => {} },
      onUpdated: { addListener: () => {} },
      query: (_query: unknown, callback: (tabs: unknown[]) => void) => callback([]),
      get: (tabId: number, callback?: (tab: typeof TAB) => void) => {
        const base = tabId === TAB2.id ? TAB2 : TAB
        const override = tabUrlOverride.get(tabId)
        const tab = override ? { ...base, url: override } : base
        if (callback) {
          callback(tab)
          return undefined
        }
        return holdTabRead ? holdTabRead.then(() => tab) : Promise.resolve(tab)
      },
      sendMessage: (
        tabId: number,
        message: { type: string; status?: string; card?: CaptureCardDetails }
      ) => {
        sentMessages.push({ tabId, ...message })
        if (message.type === 'PREPARE_FOR_CAPTURE') {
          return rejectPrepare
            ? Promise.reject(new Error('Receiving end does not exist'))
            : Promise.resolve({ ok: true })
        }
        if (message.type === 'CHECK_SELECTORS') return Promise.resolve([])
        return Promise.resolve(undefined)
      }
    },
    pageCapture: {
      saveAsMHTML: (_details: unknown, callback: (blob: Blob) => void) => {
        mhtmlCallbacks.push(callback)
      }
    },
    scripting: {
      executeScript: (details: { target: { tabId: number }; func: () => unknown }) => {
        executeScriptCalls.push(details)
        return readPageText(details.func).then((result) => [{ result }])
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
        addListener: (
          listener: (
            info: { menuItemId: string; selectionText?: string },
            tab: typeof TAB
          ) => Promise<void>
        ) => {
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

// #963. One capture per tab: a second capture that overlaps a running one,
// from any route and for any case, refuses and says so rather than storing a
// second Capture of the page or being dropped without a word.
describe('one capture per tab (#379, #963)', () => {
  it('refuses a second capture of the tab, and injects nothing while the first collects frames', async () => {
    // Capture 1 (case-a) starts and blocks on saveAsMHTML
    dispatch({ type: 'MANUAL_CAPTURE', tabId: TAB.id, caseId: 'case-a' })
    await flush()
    expect(sentOfType('PREPARE_FOR_CAPTURE')).toBe(1)
    expect(mhtmlCallbacks.length).toBe(1)

    // The popup asks for the same page again: refused, and the popup is told why
    expect(
      await dispatchWithResponse({ type: 'MANUAL_CAPTURE', tabId: TAB.id, caseId: 'case-a' })
    ).toEqual({ started: false, blocked: null, notReady: false, alreadyRunning: true })
    // The context menu asks too. Its notice is an in-page toast, which would
    // be in capture 1's frames if it were shown now.
    await contextMenuListener?.({ menuItemId: 'birdbrain-capture-full-page' }, TAB)
    await flush()
    expect(sentOfType('PREPARE_FOR_CAPTURE')).toBe(1)
    expect(mhtmlCallbacks.length).toBe(1)

    // Creating a selector is another in-page toast route. It must remain
    // suppressed while the capture is collecting evidence.
    await contextMenuListener?.(
      { menuItemId: 'birdbrain-create-selector', selectionText: 'evil@example.com' },
      TAB
    )
    expect(vi.mocked(createSelector)).toHaveBeenCalledTimes(1)
    expect(sentOfType('SHOW_CAPTURE_TOAST')).toBe(0)
    expect(sentOfType('UPDATE_CAPTURE_TOAST')).toBe(0)

    // Frames in: the held notice reaches the page while the upload runs
    mhtmlCallbacks[0](new Blob(['mhtml-1']))
    await flush()
    expect(sentOfType('SHOW_CAPTURE_TOAST')).toBe(1)
    expect(runningNotices(TAB.id)).toBe(1)
    expect(sentOfType('CHECK_SELECTORS')).toBe(0)

    uploadResolvers[0](UPLOAD_RESULT)
    await flush()
    expect(sentOfType('UPDATE_CAPTURE_TOAST')).toBe(2)
    expect(sentOfType('CHECK_SELECTORS')).toBe(1)
    expect(vi.mocked(sendMhtmlCapture)).toHaveBeenCalledTimes(1)
  })

  it('falls back to direct DOM cleanup when an orphaned content script cannot be messaged', async () => {
    const cb = mhtmlCallbacks.length
    const up = uploadResolvers.length
    const uploadCalls = vi.mocked(sendMhtmlCapture).mock.calls.length
    rejectPrepare = true
    dispatch({ type: 'MANUAL_CAPTURE', tabId: TAB.id, caseId: 'case-a' })
    await flush()

    // The strip before a new content script is started keeps the selection (#2890) and is not it.
    const fallbackCalls = executeScriptCalls.filter(
      (call) => call.func === removeInjectedBirdbrainUi && !call.args
    )
    expect(fallbackCalls).toHaveLength(1)
    expect(fallbackCalls[0].target.tabId).toBe(TAB.id)
    expect(mhtmlCallbacks.length).toBe(cb + 1)

    mhtmlCallbacks[cb](new Blob(['mhtml-3']))
    await flush()
    uploadResolvers[up](UPLOAD_RESULT)
    await flush()
    expect(vi.mocked(sendMhtmlCapture)).toHaveBeenCalledTimes(uploadCalls + 1)
    rejectPrepare = false
  })

  it('gates per tab: an in-flight capture on one tab does not suppress another tab', async () => {
    // Counts to TAB accumulate across the tests above; assert on deltas.
    // Callback/resolver indices are baseline-relative for the same reason.
    const baselineShow = sentOfTypeTo('SHOW_CAPTURE_TOAST', TAB.id)
    const baselineCheck = sentOfTypeTo('CHECK_SELECTORS', TAB.id)
    const cbBase = mhtmlCallbacks.length
    const upBase = uploadResolvers.length

    // A capture on tab 1 starts and stays mid-frame throughout
    dispatch({ type: 'MANUAL_CAPTURE', tabId: TAB.id, caseId: 'case-a' })
    await flush()
    // A capture on tab 2 starts and finishes while tab 1 is still collecting
    dispatch({ type: 'MANUAL_CAPTURE', tabId: TAB2.id, caseId: 'case-a' })
    await flush()
    expect(mhtmlCallbacks.length).toBe(cbBase + 2)

    // Tab 2 dispatched second, so its frame callback is second past baseline
    mhtmlCallbacks[cbBase + 1](new Blob(['mhtml-tab2']))
    await flush()
    // Tab 2's frames are done and it is the only capture on that tab — a
    // global in-flight count would wrongly suppress this toast until tab 1
    // finished, which is exactly the regression this case pins down
    expect(sentOfTypeTo('SHOW_CAPTURE_TOAST', TAB2.id)).toBe(1)

    // Tab 2 reaches upload first, so its resolver is first past baseline
    expect(uploadResolvers.length).toBe(upBase + 1)
    uploadResolvers[upBase](UPLOAD_RESULT)
    await flush()
    expect(sentOfTypeTo('UPDATE_CAPTURE_TOAST', TAB2.id)).toBe(1)
    expect(sentOfTypeTo('CHECK_SELECTORS', TAB2.id)).toBe(1)
    // Tab 1 is still collecting frames: nothing may be injected there
    expect(sentOfTypeTo('SHOW_CAPTURE_TOAST', TAB.id)).toBe(baselineShow)
    expect(sentOfTypeTo('CHECK_SELECTORS', TAB.id)).toBe(baselineCheck)

    // Tab 1 finishes normally with its own toast and highlight restore
    mhtmlCallbacks[cbBase](new Blob(['mhtml-tab1']))
    await flush()
    expect(sentOfTypeTo('SHOW_CAPTURE_TOAST', TAB.id)).toBe(baselineShow + 1)
    expect(uploadResolvers.length).toBe(upBase + 2)
    uploadResolvers[upBase + 1](UPLOAD_RESULT)
    await flush()
    expect(sentOfTypeTo('CHECK_SELECTORS', TAB.id)).toBe(baselineCheck + 1)
  })

  it('refuses a capture for another case while one runs, and runs both when they do not overlap', async () => {
    const cbBase = mhtmlCallbacks.length
    const upBase = uploadResolvers.length
    const uploadCalls = vi.mocked(sendMhtmlCapture).mock.calls.length
    const baselineNotices = runningNotices(TAB.id)
    const baselineRelease = sentOfTypeTo('RELEASE_CAPTURE_UI', TAB.id)

    dispatch({ type: 'MANUAL_CAPTURE', tabId: TAB.id, caseId: 'case-a' })
    await flush()
    mhtmlCallbacks[cbBase](new Blob(['mhtml-a']))
    await flush()

    // Case A's capture is uploading, so no frames are being taken: the
    // notice for a context-menu capture is shown at once
    await contextMenuListener?.({ menuItemId: 'birdbrain-capture-full-page' }, TAB)
    await flush()
    expect(runningNotices(TAB.id)).toBe(baselineNotices + 1)
    // The guard is the tab's, not the case's: case B is refused as well
    expect(
      await dispatchWithResponse({ type: 'MANUAL_CAPTURE', tabId: TAB.id, caseId: 'case-b' })
    ).toEqual({ started: false, blocked: null, notReady: false, alreadyRunning: true })
    expect(mhtmlCallbacks.length).toBe(cbBase + 1)

    // A failed upload settles the capture and frees the tab
    uploadRejecters[upBase](new Error('server exploded'))
    await flush()
    expect(sentOfTypeTo('RELEASE_CAPTURE_UI', TAB.id)).toBe(baselineRelease + 1)

    // Case B, asked again after A settled, runs
    expect(
      await dispatchWithResponse({ type: 'MANUAL_CAPTURE', tabId: TAB.id, caseId: 'case-b' })
    ).toEqual({ started: true, blocked: null, notReady: false })
    await flush()
    mhtmlCallbacks[cbBase + 1](new Blob(['mhtml-b']))
    await flush()
    uploadResolvers[upBase + 1](UPLOAD_RESULT)
    await flush()
    expect(vi.mocked(sendMhtmlCapture)).toHaveBeenCalledTimes(uploadCalls + 2)
    expect(vi.mocked(sendMhtmlCapture).mock.calls[uploadCalls + 1][0]).toMatchObject({
      caseId: 'case-b'
    })
    expect(runningNotices(TAB.id)).toBe(baselineNotices + 1)
  })

  it('skips highlight restore when the tab navigated to an ignored URL mid-capture', async () => {
    const baselineCheck = sentOfTypeTo('CHECK_SELECTORS', TAB2.id)
    const baselineUpdate = sentOfTypeTo('UPDATE_CAPTURE_TOAST', TAB2.id)
    const cbBase = mhtmlCallbacks.length
    const upBase = uploadResolvers.length

    dispatch({ type: 'MANUAL_CAPTURE', tabId: TAB2.id, caseId: 'case-a' })
    await flush()
    expect(mhtmlCallbacks.length).toBe(cbBase + 1)

    // The tab navigates to an ignored URL while the capture is mid-frame: the
    // restore path must re-read the URL and run the ignore checks against it,
    // not against the capture-time URL (#379 post-merge review round)
    tabUrlOverride.set(TAB2.id, 'chrome://newtab/')
    mhtmlCallbacks[cbBase](new Blob(['mhtml-navigated']))
    await flush()

    // The capture itself is refused for the navigation (#982) and says so...
    expect(uploadResolvers.length).toBe(upBase)
    expect(sentOfTypeTo('UPDATE_CAPTURE_TOAST', TAB2.id)).toBe(baselineUpdate + 1)
    // ...and no highlights were re-injected into the ignored page
    expect(sentOfTypeTo('CHECK_SELECTORS', TAB2.id)).toBe(baselineCheck)
    tabUrlOverride.delete(TAB2.id)
  })
})

// #982. The URL a manual capture is stored under is read before the frames
// are taken; the MHTML, text and screenshot describe whatever the tab shows
// while they are. A navigation in between must abandon the capture, never
// upload one page's bytes under another page's URL.
describe('a tab that navigates mid-capture (#982)', () => {
  const NAVIGATED = 'https://example.test/elsewhere'

  const lastToastTo = (tabId: number): (typeof sentMessages)[number] | undefined =>
    sentMessages.filter((m) => m.tabId === tabId && m.type === 'UPDATE_CAPTURE_TOAST').at(-1)

  function expectRefused(uploadCalls: number, tabId: number): void {
    expect(vi.mocked(sendMhtmlCapture)).toHaveBeenCalledTimes(uploadCalls)
    expect(lastToastTo(tabId)).toMatchObject({
      status: 'error',
      message: 'Not captured: the page navigated during capture.'
    })
  }

  it('refuses when the tab has left the page by the time the frames settle', async () => {
    const cb = mhtmlCallbacks.length
    const uploadCalls = vi.mocked(sendMhtmlCapture).mock.calls.length
    const baselineRelease = sentOfTypeTo('RELEASE_CAPTURE_UI', TAB.id)

    dispatch({ type: 'MANUAL_CAPTURE', tabId: TAB.id, caseId: 'case-a' })
    await flush()
    tabUrlOverride.set(TAB.id, NAVIGATED)
    mhtmlCallbacks[cb](new Blob(['the navigated page']))
    await flush()
    tabUrlOverride.delete(TAB.id)

    expectRefused(uploadCalls, TAB.id)
    // The bracket settled: the page-side latch is released...
    expect(sentOfTypeTo('RELEASE_CAPTURE_UI', TAB.id)).toBe(baselineRelease + 1)
    // ...and the tab and case are free for the next capture
    dispatch({ type: 'MANUAL_CAPTURE', tabId: TAB.id, caseId: 'case-a' })
    await flush()
    expect(mhtmlCallbacks).toHaveLength(cb + 2)
    mhtmlCallbacks[cb + 1](new Blob(['mhtml-after']))
    await flush()
    uploadResolvers[uploadResolvers.length - 1](UPLOAD_RESULT)
    await flush()
    expect(vi.mocked(sendMhtmlCapture)).toHaveBeenCalledTimes(uploadCalls + 1)
  })

  it('refuses when the tab had already left the caller-read URL as frames began', async () => {
    const cb = mhtmlCallbacks.length
    const uploadCalls = vi.mocked(sendMhtmlCapture).mock.calls.length

    // The context menu hands over the URL it was opened on; the tab has moved
    // on before the bracket reads it, then comes back before the frames settle.
    tabUrlOverride.set(TAB.id, NAVIGATED)
    await contextMenuListener?.({ menuItemId: 'birdbrain-capture-full-page' }, TAB)
    await flush()
    tabUrlOverride.delete(TAB.id)
    mhtmlCallbacks[cb](new Blob(['the navigated page']))
    await flush()

    expectRefused(uploadCalls, TAB.id)
  })

  it('uploads under the original URL when only the fragment changed', async () => {
    const cb = mhtmlCallbacks.length
    const up = uploadResolvers.length
    const uploadCalls = vi.mocked(sendMhtmlCapture).mock.calls.length

    dispatch({ type: 'MANUAL_CAPTURE', tabId: TAB.id, caseId: 'case-a' })
    await flush()
    tabUrlOverride.set(TAB.id, `${TAB.url}#section-2`)
    mhtmlCallbacks[cb](new Blob(['same page, new anchor']))
    await flush()
    tabUrlOverride.delete(TAB.id)

    expect(vi.mocked(sendMhtmlCapture)).toHaveBeenCalledTimes(uploadCalls + 1)
    expect(vi.mocked(sendMhtmlCapture).mock.calls[uploadCalls][0]).toMatchObject({
      url: TAB.url
    })
    uploadResolvers[up](UPLOAD_RESULT)
    await flush()
    expect(lastToastTo(TAB.id)).toMatchObject({ status: 'success' })
  })

  it('honours a stop sent while the settled URL read is in flight', async () => {
    const cb = mhtmlCallbacks.length
    const uploadCalls = vi.mocked(sendMhtmlCapture).mock.calls.length
    let releaseRead = (): void => {}

    dispatch({ type: 'MANUAL_CAPTURE', tabId: TAB.id, caseId: 'case-a' })
    await flush()
    holdTabRead = new Promise((resolve) => {
      releaseRead = resolve
    })
    mhtmlCallbacks[cb](new Blob(['must not be stored']))
    await flush()
    dispatch({ type: 'STOP_CAPTURE', tabId: TAB.id })
    holdTabRead = undefined
    releaseRead()
    await flush()

    expect(vi.mocked(sendMhtmlCapture)).toHaveBeenCalledTimes(uploadCalls)
    expect(lastToastTo(TAB.id)).toMatchObject({
      status: 'skipped',
      message: 'Capture stopped. Nothing saved.'
    })
  })
})

// R7 (#797). Until this change every capture request carried a hard-coded
// httpStatus of 200, and the app now anchors what it is sent into the signed
// manifest entry — so the status the request builder sends has to be the one
// webRequest reported for the page being captured, or nothing at all.
describe('the status a manual capture attests (#797)', () => {
  const lastUploadPayload = (): Record<string, unknown> => {
    const calls = vi.mocked(sendMhtmlCapture).mock.calls
    return calls[calls.length - 1][0] as unknown as Record<string, unknown>
  }

  async function captureTab(tabId: number): Promise<void> {
    const cbBase = mhtmlCallbacks.length
    const upBase = uploadResolvers.length
    dispatch({ type: 'MANUAL_CAPTURE', tabId, caseId: 'case-a' })
    await flush()
    mhtmlCallbacks[cbBase](new Blob(['mhtml-status']))
    await flush()
    uploadResolvers[upBase](UPLOAD_RESULT)
    await flush()
  }

  it('sends the status and headers webRequest reported for that page', async () => {
    expect(headersReceivedListener).toBeDefined()
    headersReceivedListener?.({
      tabId: TAB.id,
      url: TAB.url,
      statusCode: 451,
      responseHeaders: [{ name: 'Server', value: 'nginx' }]
    })

    await captureTab(TAB.id)
    const payload = lastUploadPayload()
    expect(payload.httpStatus).toBe(451)
    expect(payload.headers).toEqual({ server: 'nginx' })
  })

  it('sends no status at all when the response belongs to another page', async () => {
    headersReceivedListener?.({
      tabId: TAB.id,
      url: 'https://example.test/somewhere-else',
      statusCode: 500,
      responseHeaders: []
    })

    await captureTab(TAB.id)
    const payload = lastUploadPayload()
    // Absent, not 200: an invented status would be anchored into the chain as
    // if the origin had sent it.
    expect('httpStatus' in payload).toBe(false)
    expect('headers' in payload).toBe(false)
  })
})

describe('capture card acquisition boundary', () => {
  function askCard(
    message: Record<string, unknown>,
    tabId = TAB.id
  ): Promise<{ ok: boolean; error?: string }> {
    return new Promise((resolve) => {
      for (const listener of runtimeListeners)
        listener(
          { captureId: 'cap-card', ...message },
          { id: EXTENSION_ID, tab: { ...TAB, id: tabId } },
          (r) => resolve(r as { ok: boolean })
        )
    })
  }

  it('delivers card only after upload and release, then persists tag changes against the saved capture', async () => {
    const cb = mhtmlCallbacks.length
    const up = uploadResolvers.length
    const start = sentMessages.length
    const card: CaptureCardDetails = {
      caseId: 'case-a',
      captureId: 'cap-card',
      caseName: 'Case A',
      title: 'Example',
      format: 'mhtml',
      hash: 'abc',
      manifestIndex: 42,
      tags: [{ id: 'tag-1', name: 'Evidence', color: '#f59e0b', applied: false }]
    }
    vi.mocked(getCaptureCard).mockResolvedValueOnce(card)
    dispatch({ type: 'MANUAL_CAPTURE', tabId: TAB.id, caseId: 'case-a' })
    await flush()
    expect(sentMessages.slice(start).some((message) => message.card)).toBe(false)
    mhtmlCallbacks[cb](new Blob(['known MHTML']))
    await flush()
    expect(sentMessages.slice(start).some((message) => message.card)).toBe(false)
    dispatch({ type: 'STOP_CAPTURE', tabId: TAB.id })
    uploadResolvers[up]({ ...UPLOAD_RESULT, captureId: 'cap-card' })
    await flush()
    const messages = sentMessages.slice(start)
    const cardIndex = messages.findIndex((message) => message.card)
    expect(cardIndex).toBeGreaterThan(
      messages.findIndex((message) => message.type === 'RELEASE_CAPTURE_UI')
    )
    expect(messages[cardIndex].card).toEqual(card)
    expect(await askCard({ type: 'CAPTURE_CARD_ACTION', action: 'view' })).toEqual({ ok: true })
    expect(chrome.tabs.create).toHaveBeenCalledWith({
      url: 'birdbrain://capture?caseId=case-a&captureId=cap-card'
    })
    expect(
      (await askCard({ type: 'CAPTURE_CARD_ACTION', captureId: 'stale-card', action: 'view' })).ok
    ).toBe(false)
    vi.mocked(setCaptureCardTag).mockResolvedValueOnce({ ok: true })
    expect(
      await askCard({ type: 'CAPTURE_CARD_ACTION', action: 'tag', tagId: 'tag-1', applied: true })
    ).toEqual({ ok: true })
    expect(setCaptureCardTag).toHaveBeenCalledWith({
      caseId: 'case-a',
      captureId: 'cap-card',
      tagId: 'tag-1',
      applied: true
    })
    vi.mocked(setCaptureCardTag).mockRejectedValueOnce(new Error('offline'))
    expect(
      (
        await askCard({
          type: 'CAPTURE_CARD_ACTION',
          action: 'tag',
          tagId: 'tag-1',
          applied: false
        })
      ).error
    ).toBe('Could not update this tag. Try again.')

    expect(
      (await askCard({ type: 'CAPTURE_CARD_ACTION', action: 'tag', tagId: 'other', applied: true }))
        .ok
    ).toBe(false)
    expect((await askCard({ type: 'CAPTURE_CARD_ACTION', action: 'view' }, 999)).ok).toBe(false)
  })

  it('stops during acquisition without uploading any acquired bytes', async () => {
    const cb = mhtmlCallbacks.length
    const uploads = uploadResolvers.length
    dispatch({ type: 'MANUAL_CAPTURE', tabId: TAB.id, caseId: 'case-a' })
    await flush()
    dispatch({ type: 'STOP_CAPTURE', tabId: TAB.id })
    mhtmlCallbacks[cb](new Blob(['must not be stored']))
    await flush()
    expect(uploadResolvers).toHaveLength(uploads)
    expect(sentMessages.at(-1)).toMatchObject({
      type: 'UPDATE_CAPTURE_TOAST',
      status: 'skipped',
      message: 'Capture stopped. Nothing saved.'
    })
  })
})

// Text the page has not is not text that is empty (#2164): the app must be able to tell them apart.
describe('the page text a manual capture sends (#2164)', () => {
  const overPage = (body: unknown) => async (func: () => unknown) => {
    vi.stubGlobal('document', { body })
    try {
      return func()
    } finally {
      vi.stubGlobal('document', undefined)
    }
  }

  afterEach(() => {
    readPageText = async () => 'page text'
  })

  it.each([
    { page: 'has text', read: overPage({ innerText: 'Order 12' }), sent: 'Order 12' },
    { page: 'has a body with no text', read: overPage({ innerText: '' }), sent: '' },
    { page: 'has no body', read: overPage(null), sent: undefined },
    {
      page: 'cannot be read',
      read: () => Promise.reject(new Error('Cannot access contents of the page')),
      sent: undefined
    }
  ])('sends $sent for a page that $page', async ({ read, sent }) => {
    readPageText = read
    const archive = mhtmlCallbacks.length
    const upload = uploadResolvers.length
    dispatch({ type: 'MANUAL_CAPTURE', tabId: TAB.id, caseId: 'case-a' })
    await flush()
    mhtmlCallbacks[archive](new Blob(['mhtml-text']))
    await flush()
    uploadResolvers[upload](UPLOAD_RESULT)
    await flush()
    expect(vi.mocked(sendMhtmlCapture).mock.lastCall?.[0].textContent).toBe(sent)
  })
})

describe('the notice of an upload that fails', () => {
  const REFUSED = 'Not captured: the app refused the page. Check your ignore rules.'

  async function failUpload(error: unknown): Promise<void> {
    const archive = mhtmlCallbacks.length
    const upload = uploadRejecters.length
    dispatch({ type: 'MANUAL_CAPTURE', tabId: TAB.id, caseId: 'case-a' })
    await flush()
    mhtmlCallbacks[archive](new Blob(['refused']))
    await flush()
    uploadRejecters[upload](error)
    await flush()
  }

  // The notice is drawn in an open shadow root, which the visited page can read.
  it('keeps the ignore rule out of the notice when the app refuses the page', async () => {
    await failUpload({ status: 403, detail: 'Ignored by your rule *secret-target*' })

    const notice = sentMessages.at(-1)
    expect(notice).toMatchObject({
      type: 'UPDATE_CAPTURE_TOAST',
      status: 'error',
      message: REFUSED
    })
    expect(JSON.stringify(notice)).not.toContain('secret-target')
  })

  it.each([
    {
      failure: 'a request the app forbids',
      error: { status: 403, detail: 'Forbidden' },
      message: REFUSED
    },
    {
      failure: 'a page an app from before #2753 refuses',
      error: { status: 403, detail: 'URL blocked by ignored pattern' },
      message: REFUSED
    },
    {
      failure: 'a capture the app rejects, with its reason',
      error: { status: 400, detail: 'Case is archived' },
      message: 'Capture rejected: Case is archived'
    },
    {
      failure: 'a Case the app does not have',
      error: { status: 404, detail: 'Case not found' },
      message: 'Case not found'
    },
    {
      failure: 'any other refusal only as a failure',
      error: { status: 401, detail: 'This browser is not paired with Birdbrain' },
      message: 'Capture failed'
    },
    {
      failure: 'a repeat inside the double-click window',
      error: { status: 409, detail: 'Duplicate capture' },
      message:
        'Not captured: Birdbrain received this page less than 5 seconds ago. Check the Case, then try again.'
    },
    {
      failure: 'a page the app could not store',
      error: { status: 500, detail: 'Failed to process capture' },
      message: 'Not captured: the app could not store the page.'
    },
    {
      failure: 'an app that does not answer',
      error: new TypeError('Failed to fetch'),
      message: "Can't reach the Birdbrain app. Is it running?"
    }
  ])('names $failure', async ({ error, message }) => {
    await failUpload(error)

    expect(sentMessages.at(-1)).toMatchObject({
      type: 'UPDATE_CAPTURE_TOAST',
      status: 'error',
      message
    })
  })
})

// Chrome can hand over the first archive after a start with its file already gone
describe('a page archive that cannot be read', () => {
  function goneArchive(): Blob {
    const gone = (): Promise<never> => Promise.reject(new DOMException('gone', 'NotFoundError'))
    return Object.assign(new Blob(['gone']), { slice: () => ({ arrayBuffer: gone }) })
  }

  async function startCapture(): Promise<{ archives: number; uploads: number; sent: number }> {
    const before = {
      archives: mhtmlCallbacks.length,
      uploads: uploadResolvers.length,
      sent: sentMessages.length
    }
    dispatch({ type: 'MANUAL_CAPTURE', tabId: TAB.id, caseId: 'case-a' })
    await flush()
    return before
  }

  it('is taken once more, before anything is injected again, and the second is uploaded', async () => {
    const { archives, uploads, sent } = await startCapture()
    mhtmlCallbacks[archives](goneArchive())
    await flush()
    expect(mhtmlCallbacks).toHaveLength(archives + 2)
    expect(uploadResolvers).toHaveLength(uploads)
    // The page is still being archived, so no Birdbrain element may return to it
    expect(sentMessages.slice(sent).map((m) => m.type)).toEqual(['PREPARE_FOR_CAPTURE'])

    const second = new Blob(['second archive'])
    mhtmlCallbacks[archives + 1](second)
    await flush()
    expect(uploadResolvers).toHaveLength(uploads + 1)
    expect(vi.mocked(sendMhtmlCapture).mock.lastCall?.[0].mhtml).toBe(second)
    uploadResolvers[uploads](UPLOAD_RESULT)
    await flush()
  })

  it('is not taken a third time, and the capture fails when the upload cannot read it', async () => {
    const { archives, uploads } = await startCapture()
    mhtmlCallbacks[archives](goneArchive())
    await flush()
    mhtmlCallbacks[archives + 1](goneArchive())
    await flush()
    // fetch rejects with a TypeError, before it sends anything, when a part cannot be read
    uploadRejecters[uploads](new TypeError('Failed to fetch'))
    await flush()
    expect(mhtmlCallbacks).toHaveLength(archives + 2)
    expect(uploadResolvers).toHaveLength(uploads + 1)
    expect(sentMessages.at(-1)).toMatchObject({ type: 'UPDATE_CAPTURE_TOAST', status: 'error' })
  })

  it('is the only reason for a second archive', async () => {
    const readable = await startCapture()
    const only = new Blob(['only archive'])
    mhtmlCallbacks[readable.archives](only)
    await flush()
    expect(mhtmlCallbacks).toHaveLength(readable.archives + 1)
    expect(vi.mocked(sendMhtmlCapture).mock.lastCall?.[0].mhtml).toBe(only)
    uploadResolvers[readable.uploads](UPLOAD_RESULT)
    await flush()

    // Chrome refusing to archive the page at all still fails the capture at once
    const refused = await startCapture()
    mhtmlCallbacks[refused.archives](undefined as unknown as Blob)
    await flush()
    expect(mhtmlCallbacks).toHaveLength(refused.archives + 1)
    expect(uploadResolvers).toHaveLength(refused.uploads)
    expect(sentMessages.at(-1)).toMatchObject({ type: 'UPDATE_CAPTURE_TOAST', status: 'error' })
  })
})
// #2748. The status is asked for again at each click, and a no stops the Capture before the page
// is stripped or archived.
describe('no Operator name saved', () => {
  const NAMELESS: CaptureServerStatus = { ...STATUS, operatorNameSaved: false }
  // Its own tab, so the card is this suite's alone.
  const CARD_TAB = { ...TAB, id: 77 }

  const taken = () => ({
    archives: mhtmlCallbacks.length,
    prepared: sentOfType('PREPARE_FOR_CAPTURE')
  })

  function recapture(url = TAB.url): Promise<unknown> {
    return new Promise((resolve) => {
      for (const listener of runtimeListeners)
        listener(
          {
            type: 'CAPTURE_CARD_ACTION',
            captureId: 'cap-1',
            action: 'recapture',
            scrolling: false
          },
          { id: EXTENSION_ID, tab: { ...CARD_TAB, url } },
          resolve
        )
    })
  }

  // Lets the Capture that is mid-frame finish, so its card is on the page.
  async function finish(): Promise<void> {
    mhtmlCallbacks[mhtmlCallbacks.length - 1](new Blob(['mhtml']))
    await flush()
    uploadResolvers[uploadResolvers.length - 1](UPLOAD_RESULT)
    await flush()
  }

  // Holds each status asked for from here on until the test answers it.
  function holdStatus(): Array<(status: CaptureServerStatus) => void> {
    const held: Array<(status: CaptureServerStatus) => void> = []
    vi.mocked(getStatus).mockImplementation(() => new Promise((resolve) => held.push(resolve)))
    return held
  }

  beforeAll(async () => {
    dispatch({ type: 'MANUAL_CAPTURE', tabId: CARD_TAB.id, caseId: 'case-b' })
    await flush()
    await finish()
  })

  afterEach(async () => {
    tabUrlOverride.clear()
    vi.mocked(getStatus).mockReset().mockResolvedValue(STATUS)
    // The worker keeps the ignore rules of the last status it read, so it reads one more.
    dispatch({ type: 'CASE_ACTIVATED' })
    await flush()
  })

  it.each(['birdbrain-capture-full-page', 'birdbrain-capture-scrolling'])(
    'takes no archive for %s and says so',
    async (menuItemId) => {
      vi.mocked(getStatus).mockResolvedValue(NAMELESS)
      const before = taken()
      await contextMenuListener?.({ menuItemId }, TAB)
      await flush()

      expect(taken()).toEqual(before)
      expect(sentMessages.at(-1)).toMatchObject({
        type: 'UPDATE_CAPTURE_TOAST',
        status: 'error',
        message: NO_OPERATOR_NAME
      })
    }
  )

  it("answers the card's Recapture with the sentence and takes no archive", async () => {
    vi.mocked(getStatus).mockResolvedValue(NAMELESS)
    const before = taken()
    expect(await recapture()).toEqual({ ok: false, error: NO_OPERATOR_NAME })
    await flush()
    expect(taken()).toEqual(before)
  })

  it.each<[string, () => void, string]>([
    [
      'does not answer',
      () => vi.mocked(getStatus).mockRejectedValue(new TypeError('Failed to fetch')),
      'Not captured — Birdbrain did not answer'
    ],
    [
      'is no longer paired',
      () =>
        vi
          .mocked(getStatus)
          .mockResolvedValue({ running: true, paired: false, protocol: 1, theme: 'dark' }),
      'Not captured — this browser is not paired with Birdbrain'
    ]
  ])('recaptures nothing when the app %s', async (_what, answer, error) => {
    answer()
    const before = taken()
    expect(await recapture()).toEqual({ ok: false, error })
    await flush()
    expect(taken()).toEqual(before)
  })

  it('recaptures nothing when the page navigated while the app was asked', async () => {
    const held = holdStatus()
    const before = taken()
    const answered = recapture()
    tabUrlOverride.set(CARD_TAB.id, 'https://example.test/elsewhere')
    held.forEach((answer) => answer(STATUS))

    expect(await answered).toEqual({ ok: false, error: 'This page cannot be captured now.' })
    await flush()
    expect(taken()).toEqual(before)
  })

  it('recaptures nothing when the answer brings an ignore rule for the page', async () => {
    const held = holdStatus()
    const before = taken()
    const answered = recapture()
    // Asked at all: the rules from before the click did not refuse the page.
    expect(held).toHaveLength(1)
    held[0]({ ...STATUS, effectiveIgnoredUrlPatterns: ['example.test'] })

    expect(await answered).toEqual({ ok: false, error: 'This page cannot be captured now.' })
    await flush()
    expect(taken()).toEqual(before)
  })

  it("starts one Capture, in the card's own Case, for two quick clicks on Recapture", async () => {
    const held = holdStatus()
    const before = taken()
    const answers = [recapture(), recapture()]
    held.forEach((answer) => answer(STATUS))

    expect(await Promise.all(answers)).toEqual([
      { ok: true },
      { ok: false, error: ALREADY_RUNNING }
    ])
    await flush()
    expect(taken()).toEqual({ archives: before.archives + 1, prepared: before.prepared + 1 })
    await finish()
    expect(vi.mocked(sendMhtmlCapture).mock.lastCall?.[0].caseId).toBe('case-b')
  })

  it('recaptures nothing for a card that a newer Capture replaced while the app was asked', async () => {
    const held = holdStatus()
    const answered = recapture()
    dispatch({ type: 'MANUAL_CAPTURE', tabId: CARD_TAB.id, caseId: 'case-b' })
    await flush()
    await finish()
    const before = taken()
    held.forEach((answer) => answer(STATUS))

    expect(await answered).toEqual({ ok: false, error: 'This capture card has expired.' })
    await flush()
    expect(taken()).toEqual(before)
  })
})
