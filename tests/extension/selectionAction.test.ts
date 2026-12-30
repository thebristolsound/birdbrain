// The background half of the in-page selection bar (#393): SELECTION_ACTION
// relays every server call for the content script (which never fetches), and
// the Tag/Quote auto-capture rides the same suppression bracket as every
// other capture — strip before frames, attach only after ingest material is
// collected, release the page-side latch once the frames are in (#1002) and
// when the bracket settles, on the failure path too.
import { describe, it, expect, vi, beforeAll, beforeEach, afterEach } from 'vitest'
import type {
  ActiveSelectorsResult,
  CaptureServerStatus,
  ExtensionNoteCreateResult,
  ExtensionTagApplyResult,
  UrlLookupResult
} from '@shared/schemas'
import type { PopupPageStatus, SelectionActionResponse } from '@extension/messages'
import { plainTextToNoteDoc } from '@shared/noteDoc'
import { NO_OPERATOR_NAME } from '@shared/constants'
import { SELECTION_QUOTE_MAX_LENGTH } from '@shared/selectionKind'

vi.mock('@extension/utils/api', () => ({
  getStatus: vi.fn(),
  getActiveSelectors: vi.fn(),
  sendMhtmlCapture: vi.fn(),
  createSelector: vi.fn(),
  lookupCaptureByUrl: vi.fn(),
  applyTagToUrl: vi.fn(),
  createNoteOnUrl: vi.fn(),
  getCaptureCard: vi.fn()
}))

import {
  getStatus,
  getActiveSelectors,
  sendMhtmlCapture,
  createSelector,
  lookupCaptureByUrl,
  applyTagToUrl,
  createNoteOnUrl,
  getCaptureCard
} from '@extension/utils/api'

type SendResponse = (response?: unknown) => void
type Listener = (message: unknown, sender: unknown, sendResponse: SendResponse) => unknown

const EXTENSION_ID = 'birdbrain-test'
const TAB = { id: 1, url: 'https://example.test/page', title: 'Example', active: true, windowId: 1 }

const runtimeListeners: Listener[] = []
// Every observable step in order — the assertions are about ordering
// (suppression before frames, attach before release) as much as about calls.
const events: string[] = []

let prepareResponse: Record<string, unknown> = { ok: true }
let mhtmlFails = false
// How many archives come back unreadable, from the next one on
let archivesGone = 0
// Makes captureVisibleTab reject, as Chrome does when it refuses the visible-area frame.
let viewportRefused = false
// What the page answers when its text is read, given the injected function.
const PAGE_TEXT = async (): Promise<unknown> => 'page text'
let readPageText: (func: () => unknown) => Promise<unknown> = PAGE_TEXT
const FULL_PAGE_SHOT = { screenshot: 'data:image/png;base64,AAAA' }
let fullPageResponse: Record<string, unknown> = FULL_PAGE_SHOT
// What chrome.tabs.get answers once the frames are in — the navigation cases
// re-point it so the collected bytes belong to a page other than the sender's.
let tabAfterFrames: typeof TAB = TAB
// Answers promise-shape tabs.get reads in order before falling back to
// tabAfterFrames, so a test can hand the concurrent frame-collection sample
// one page and the post-settle re-read another.
let tabGetQueue: (typeof TAB)[] = []
type TabUpdatedListener = (tabId: number, changeInfo: { url?: string; status?: string }) => void
const tabUpdatedListeners = new Set<TabUpdatedListener>()
type TabUpdate = { tabId: number; url: string }
// Tab updates fired while the page is being stripped or the MHTML serialised,
// so a test can move the tab and move it back inside the suppression bracket,
// where no tabs.get sample sees it.
let updatesDuringPrepare: TabUpdate[] = []
let updatesDuringMhtml: TabUpdate[] = []

function fireTabUpdates(updates: TabUpdate[]): void {
  for (const { tabId, url } of updates) {
    for (const listener of [...tabUpdatedListeners]) listener(tabId, { url })
  }
}

// `senderTab` lets a test act from its own tab id: lastCaptureByTab persists
// across tests, so stamped/not-stamped assertions need a tab no other test
// has written to.
function dispatchWithResponse(message: unknown, senderTab: typeof TAB = TAB): Promise<unknown> {
  return new Promise((resolve) => {
    for (const listener of runtimeListeners) {
      listener(message, { id: EXTENSION_ID, tab: senderTab }, resolve)
    }
  })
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

const LOOKUP_MISS: UrlLookupResult = {
  found: false,
  canonicalUrl: 'https://example.test/page',
  capture: null
}

const LOOKUP_HIT: UrlLookupResult = {
  found: true,
  canonicalUrl: 'https://example.test/page',
  capture: {
    id: 'cap-1',
    url: TAB.url,
    title: 'Example',
    timestamp: '2026-08-25T00:00:00.000Z'
  }
}

const TAG_RESULT: ExtensionTagApplyResult = {
  status: 'ok',
  captureId: 'cap-1',
  captured: true,
  screenshotStatus: 'saved',
  tag: { id: 'tag-1', name: 'evil-example-com' }
}

const NOTE_RESULT = {
  status: 'ok',
  captureId: 'cap-1',
  captured: true,
  screenshotStatus: 'saved',
  note: { id: 'note-1', caseId: 'case-a', title: 'Quote - Example' }
} as unknown as ExtensionNoteCreateResult

/** Re-point the background's polled state and wait for the re-poll to land. */
async function activateStatus(status: CaptureServerStatus): Promise<void> {
  vi.mocked(getStatus).mockResolvedValue(status)
  await dispatchWithResponse({ type: 'CASE_ACTIVATED' })
}

beforeAll(async () => {
  vi.mocked(getStatus).mockResolvedValue(STATUS)
  vi.mocked(getCaptureCard).mockRejectedValue(new Error('metadata unavailable'))
  vi.mocked(getActiveSelectors).mockResolvedValue([] as ActiveSelectorsResult)
  vi.mocked(createSelector).mockResolvedValue({
    selector: {
      id: 'sel-created',
      caseId: 'case-a',
      pattern: 'x',
      isRegex: false,
      enabled: true,
      createdAt: '2026-01-01T00:00:00.000Z'
    },
    status: 'ok'
  })
  vi.mocked(lookupCaptureByUrl).mockImplementation(async () => {
    events.push('lookup')
    return LOOKUP_MISS
  })
  vi.mocked(applyTagToUrl).mockImplementation(async () => {
    events.push('applyTag')
    return TAG_RESULT
  })
  vi.mocked(createNoteOnUrl).mockImplementation(async () => {
    events.push('createNote')
    return NOTE_RESULT
  })
  vi.spyOn(console, 'warn').mockImplementation(() => {})
  vi.spyOn(console, 'error').mockImplementation(() => {})

  vi.stubGlobal('fetch', async () => ({ blob: async () => new Blob(['png']) }))
  vi.stubGlobal('chrome', {
    runtime: {
      id: EXTENSION_ID,
      lastError: undefined,
      getManifest: () => ({ version: '0.0.0-test' }),
      onMessage: { addListener: (fn: Listener) => runtimeListeners.push(fn) },
      onInstalled: { addListener: () => {} }
    },
    webRequest: {
      onHeadersReceived: { addListener: () => {} },
      onBeforeRequest: { addListener: () => {} }
    },
    tabs: {
      onRemoved: { addListener: () => {} },
      onActivated: { addListener: () => {}, removeListener: () => {} },
      onUpdated: {
        addListener: (fn: TabUpdatedListener) => tabUpdatedListeners.add(fn),
        removeListener: (fn: TabUpdatedListener) => tabUpdatedListeners.delete(fn)
      },
      query: (_query: unknown, callback: (tabs: unknown[]) => void) => callback([]),
      // Both call shapes: the capture paths await the promise, GET_PAGE_STATUS
      // passes a callback
      get: (_tabId?: unknown, callback?: (tab: unknown) => void) => {
        if (callback) return callback(tabAfterFrames)
        return Promise.resolve(tabGetQueue.length > 0 ? tabGetQueue.shift() : tabAfterFrames)
      },
      captureVisibleTab: () => {
        events.push('captureVisibleTab')
        if (viewportRefused) return Promise.reject(new Error('Cannot access contents of the page'))
        return Promise.resolve('data:image/png;base64,BBBB')
      },
      sendMessage: (_tabId: number, message: { type: string }) => {
        events.push(message.type)
        if (message.type === 'PREPARE_FOR_CAPTURE') {
          fireTabUpdates(updatesDuringPrepare)
          return Promise.resolve(prepareResponse)
        }
        if (message.type === 'CAPTURE_FULL_PAGE') return Promise.resolve(fullPageResponse)
        if (message.type === 'CHECK_SELECTORS') return Promise.resolve([])
        return Promise.resolve(undefined)
      }
    },
    pageCapture: {
      saveAsMHTML: (_details: unknown, callback: (blob?: Blob) => void) => {
        events.push('saveAsMHTML')
        fireTabUpdates(updatesDuringMhtml)
        if (mhtmlFails) return callback(undefined)
        const gone = { arrayBuffer: () => Promise.reject(new Error('gone')) }
        const archive = new Blob(['mhtml'])
        callback(archivesGone-- > 0 ? Object.assign(archive, { slice: () => gone }) : archive)
      }
    },
    scripting: {
      executeScript: ({ func }: { func: () => unknown }) =>
        readPageText(func).then((result) => [{ result }])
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
      onClicked: { addListener: () => {} }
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
  await new Promise((resolve) => setTimeout(resolve, 0))
})

beforeEach(() => {
  events.length = 0
  prepareResponse = { ok: true }
  archivesGone = 0
  mhtmlFails = false
  viewportRefused = false
  readPageText = PAGE_TEXT
  fullPageResponse = FULL_PAGE_SHOT
  tabAfterFrames = TAB
  tabGetQueue = []
  updatesDuringPrepare = []
  updatesDuringMhtml = []
  vi.mocked(createSelector).mockClear()
  vi.mocked(getActiveSelectors).mockClear()
  vi.mocked(lookupCaptureByUrl).mockClear()
  vi.mocked(applyTagToUrl).mockClear()
  vi.mocked(createNoteOnUrl).mockClear()
})

describe('SELECTION_ACTION: selector (R8, after the confirm step)', () => {
  it('creates the selector exactly like the context-menu path and re-scans', async () => {
    const response = (await dispatchWithResponse({
      type: 'SELECTION_ACTION',
      action: 'selector',
      text: 'evil@example.com'
    })) as SelectionActionResponse

    expect(response).toEqual({ ok: true, detail: 'Selector created', captured: false })
    expect(vi.mocked(createSelector)).toHaveBeenCalledWith({
      caseId: 'case-a',
      pattern: 'evil@example.com',
      label: 'from example.test'
    })
    // The refetch that keeps highlights current, same as the context menu
    expect(vi.mocked(getActiveSelectors)).toHaveBeenCalled()
    // One click creates a watcher, never a capture
    expect(events).not.toContain('saveAsMHTML')
  })

  it('maps a server rejection to the context-menu wording', async () => {
    vi.mocked(createSelector).mockRejectedValueOnce({ status: 400, detail: 'Pattern too short' })

    const response = (await dispatchWithResponse({
      type: 'SELECTION_ACTION',
      action: 'selector',
      text: 'evil@example.com'
    })) as SelectionActionResponse

    expect(response).toEqual({ ok: false, error: 'Selector rejected: Pattern too short' })
  })
})

describe('SELECTION_ACTION: tag and quote ride the #392 attach endpoints', () => {
  it('attaches to an existing Capture without opening a suppression bracket', async () => {
    vi.mocked(lookupCaptureByUrl).mockResolvedValueOnce(LOOKUP_HIT)

    const response = (await dispatchWithResponse({
      type: 'SELECTION_ACTION',
      action: 'tag',
      text: 'evil@example.com'
    })) as SelectionActionResponse

    expect(response).toEqual({ ok: true, detail: 'Tagged "evil-example-com"', captured: true })
    // Nothing is acquired, so nothing is stripped and no frames are taken
    expect(events).not.toContain('PREPARE_FOR_CAPTURE')
    expect(events).not.toContain('saveAsMHTML')
    expect(events).not.toContain('RELEASE_CAPTURE_UI')
    const call = vi.mocked(applyTagToUrl).mock.calls[0][0]
    expect(call.tagName).toBe('evil-example-com')
    expect(call.payload.mhtml).toBeUndefined()
  })

  it('titles a quote from the resolved capture when the tab navigates during the lookup (#1007)', async () => {
    vi.mocked(lookupCaptureByUrl).mockImplementationOnce(async () => {
      tabAfterFrames = { ...TAB, url: 'https://example.test/somewhere-else', title: 'Elsewhere' }
      return { ...LOOKUP_HIT, capture: { ...LOOKUP_HIT.capture!, title: 'Captured Example' } }
    })

    const response = (await dispatchWithResponse({
      type: 'SELECTION_ACTION',
      action: 'quote',
      text: 'The quoted passage.',
      rawText: 'The quoted passage.'
    })) as SelectionActionResponse

    expect(response.ok).toBe(true)
    const call = vi.mocked(createNoteOnUrl).mock.calls[0][0]
    expect(call.noteTitle).toBe('Quote - Captured Example')
    expect(call.url).toBe(TAB.url)
  })

  it('falls back to the URL when the resolved capture has no title (#1007)', async () => {
    vi.mocked(lookupCaptureByUrl).mockResolvedValueOnce({
      ...LOOKUP_HIT,
      capture: { ...LOOKUP_HIT.capture!, title: '' }
    })

    await dispatchWithResponse({
      type: 'SELECTION_ACTION',
      action: 'quote',
      text: 'The quoted passage.',
      rawText: 'The quoted passage.'
    })

    expect(vi.mocked(createNoteOnUrl).mock.calls[0][0].noteTitle).toBe(`Quote - ${TAB.url}`)
  })

  it('auto-captures inside the suppression bracket, attaching only after the frames', async () => {
    const response = (await dispatchWithResponse({
      type: 'SELECTION_ACTION',
      action: 'tag',
      text: 'evil@example.com'
    })) as SelectionActionResponse

    expect(response).toEqual({ ok: true, detail: 'Tagged "evil-example-com"', captured: true })
    // Strip before any frame; attach strictly after the frames; latch released
    // once the frames are in, so the bar shows progress during the attach (#1002)
    const prepare = events.indexOf('PREPARE_FOR_CAPTURE')
    const mhtml = events.indexOf('saveAsMHTML')
    const attach = events.indexOf('applyTag')
    const release = events.indexOf('RELEASE_CAPTURE_UI')
    expect(prepare).toBeGreaterThan(-1)
    expect(prepare).toBeLessThan(mhtml)
    expect(mhtml).toBeLessThan(release)
    expect(events.lastIndexOf('CAPTURE_FULL_PAGE')).toBeGreaterThan(prepare)
    expect(events.lastIndexOf('CAPTURE_FULL_PAGE')).toBeLessThan(release)
    expect(release).toBeLessThan(attach)
    const call = vi.mocked(applyTagToUrl).mock.calls[0][0]
    expect(call.payload.mhtml).toBeInstanceOf(Blob)
    expect(call.payload.screenshot).toBeInstanceOf(Blob)
    expect(call.payload.title).toBe('Example')
  })

  const overPage = (body: unknown) => async (func: () => unknown) => {
    vi.stubGlobal('document', { body })
    try {
      return func()
    } finally {
      vi.stubGlobal('document', undefined)
    }
  }

  it.each([
    { page: 'has text', read: overPage({ innerText: 'Order 12' }), sent: 'Order 12' },
    { page: 'has a body with no text', read: overPage({ innerText: '' }), sent: '' },
    { page: 'has no body', read: overPage(null), sent: undefined },
    {
      page: 'cannot be read',
      read: () => Promise.reject(new Error('Cannot access contents of the page')),
      sent: undefined
    }
  ])('attaches $sent as the text of a page that $page (#2164)', async ({ read, sent }) => {
    readPageText = read
    const response = (await dispatchWithResponse({
      type: 'SELECTION_ACTION',
      action: 'tag',
      text: 'evil@example.com'
    })) as SelectionActionResponse
    expect(response.ok).toBe(true)
    expect(vi.mocked(applyTagToUrl).mock.calls[0][0].payload.textContent).toBe(sent)
  })

  it('takes both archives before the screenshot starts when the first cannot be read', async () => {
    archivesGone = 1
    await dispatchWithResponse({
      type: 'SELECTION_ACTION',
      action: 'tag',
      text: 'evil@example.com'
    })
    expect(events.filter((e) => e === 'saveAsMHTML' || e === 'CAPTURE_FULL_PAGE')).toEqual([
      'saveAsMHTML',
      'saveAsMHTML',
      'CAPTURE_FULL_PAGE'
    ])
  })

  it('creates a quote Note titled after the page with the selection as body', async () => {
    const response = (await dispatchWithResponse({
      type: 'SELECTION_ACTION',
      action: 'quote',
      text: '  The quoted passage.  ',
      rawText: '  The quoted passage.  '
    })) as SelectionActionResponse

    expect(response).toEqual({ ok: true, detail: 'Quote saved to case notes', captured: true })
    const call = vi.mocked(createNoteOnUrl).mock.calls[0][0]
    expect(call.noteTitle).toBe('Quote - Example')
    expect(call.noteText).toBe('The quoted passage.')
    expect(call.payload.mhtml).toBeInstanceOf(Blob)
  })

  it("keeps a multi-line quote's lines, which the note stores as separate blocks (#1003)", async () => {
    const response = (await dispatchWithResponse({
      type: 'SELECTION_ACTION',
      action: 'quote',
      text: 'Acme Holdings Ltd 12 Harbour Road Bristol BS1 4AA',
      rawText: 'Acme Holdings Ltd\n12 Harbour Road\n\nBristol BS1 4AA'
    })) as SelectionActionResponse

    expect(response.ok).toBe(true)
    const { noteText } = vi.mocked(createNoteOnUrl).mock.calls[0][0]
    expect(noteText).toBe('Acme Holdings Ltd\n12 Harbour Road\n\nBristol BS1 4AA')
    expect(plainTextToNoteDoc(noteText).content).toEqual([
      { type: 'paragraph', content: [{ type: 'text', text: 'Acme Holdings Ltd' }] },
      { type: 'paragraph', content: [{ type: 'text', text: '12 Harbour Road' }] },
      { type: 'paragraph' },
      { type: 'paragraph', content: [{ type: 'text', text: 'Bristol BS1 4AA' }] }
    ])
  })

  it.each([
    ['is missing', undefined],
    ['is a different passage', 'Acme Holdings Ltd\nSomewhere else'],
    ['is over the cap', `Acme${'\n'.repeat(SELECTION_QUOTE_MAX_LENGTH)}Holdings`]
  ])('refuses a quote whose line-kept text %s, creating nothing', async (_case, rawText) => {
    const response = (await dispatchWithResponse({
      type: 'SELECTION_ACTION',
      action: 'quote',
      text: 'Acme Holdings',
      rawText
    })) as SelectionActionResponse

    expect(response).toEqual({
      ok: false,
      error: 'Could not read the selected passage; select it again'
    })
    expect(vi.mocked(lookupCaptureByUrl)).not.toHaveBeenCalled()
    expect(vi.mocked(createNoteOnUrl)).not.toHaveBeenCalled()
  })

  it('derives tag and selector identity from the collapsed passage, not the line-kept one', async () => {
    vi.mocked(lookupCaptureByUrl)
      .mockResolvedValueOnce(LOOKUP_HIT)
      .mockResolvedValueOnce(LOOKUP_HIT)
    const send = (action: string, rawText?: string): Promise<unknown> =>
      dispatchWithResponse({
        type: 'SELECTION_ACTION',
        action,
        text: 'wire transfer 4471',
        rawText
      })

    await send('tag')
    await send('tag', 'wire\n  transfer\n4471')
    await send('selector')
    await send('selector', 'wire\n  transfer\n4471')

    const [flat, multiLine] = vi.mocked(applyTagToUrl).mock.calls.map(([call]) => call.tagName)
    expect(multiLine).toBe(flat)
    expect(flat).toBe('wire-transfer-4471')
    const patterns = vi.mocked(createSelector).mock.calls.map(([call]) => call.pattern)
    expect(patterns).toEqual(['wire transfer 4471', 'wire transfer 4471'])
  })

  it('a failed auto-capture creates nothing and still releases the latch', async () => {
    mhtmlFails = true

    const response = (await dispatchWithResponse({
      type: 'SELECTION_ACTION',
      action: 'tag',
      text: 'evil@example.com'
    })) as SelectionActionResponse

    expect(response.ok).toBe(false)
    // No attach ever ran: nothing was created on the failure path
    expect(vi.mocked(applyTagToUrl)).not.toHaveBeenCalled()
    expect(vi.mocked(createNoteOnUrl)).not.toHaveBeenCalled()
    // The failure path restores too — the page-side latch is released
    expect(events).toContain('RELEASE_CAPTURE_UI')
  })

  it('surfaces the server refusal verbatim when the attach itself fails', async () => {
    vi.mocked(applyTagToUrl).mockRejectedValueOnce({
      status: 500,
      detail: 'Failed to capture page; nothing was attached'
    })

    const response = (await dispatchWithResponse({
      type: 'SELECTION_ACTION',
      action: 'tag',
      text: 'evil@example.com'
    })) as SelectionActionResponse

    expect(response).toEqual({
      ok: false,
      error: 'Failed to capture page; nothing was attached'
    })
    expect(events).toContain('RELEASE_CAPTURE_UI')
  })

  it('refuses to attach when the tab navigated while the page was being captured', async () => {
    // The frames describe whatever the tab shows now; `url` came from the
    // sender. Attaching across that gap would store one page's bytes under
    // another page's URL, so the action is refused rather than corrected.
    tabAfterFrames = { ...TAB, url: 'https://example.test/somewhere-else', title: 'Elsewhere' }

    const response = (await dispatchWithResponse({
      type: 'SELECTION_ACTION',
      action: 'tag',
      text: 'evil@example.com'
    })) as SelectionActionResponse

    expect(response).toEqual({
      ok: false,
      error: 'Nothing attached: the page navigated during capture.'
    })
    expect(vi.mocked(applyTagToUrl)).not.toHaveBeenCalled()
    expect(vi.mocked(createNoteOnUrl)).not.toHaveBeenCalled()
    // The refusal is inside the bracket, so the latch still comes down
    expect(events).toContain('RELEASE_CAPTURE_UI')
  })

  it('refuses when the navigation lands after the concurrent tab read, before frames settle', async () => {
    // The tabs.get inside the frame Promise.all resolves at t=0 while the
    // MHTML and a long screenshot stitch keep running; only the fresh re-read
    // taken after every frame settled can see a navigation in that window.
    tabGetQueue = [TAB, { ...TAB, url: 'https://example.test/somewhere-else', title: 'Elsewhere' }]

    const response = (await dispatchWithResponse({
      type: 'SELECTION_ACTION',
      action: 'tag',
      text: 'evil@example.com'
    })) as SelectionActionResponse

    expect(response).toEqual({
      ok: false,
      error: 'Nothing attached: the page navigated during capture.'
    })
    expect(vi.mocked(applyTagToUrl)).not.toHaveBeenCalled()
    expect(events).toContain('RELEASE_CAPTURE_UI')
  })

  it('attaches when only the fragment moved: the same page under the lookup rule', async () => {
    // The comparison is the server's own canonical identity, not string
    // equality — an in-page anchor click must not read as a navigation.
    tabAfterFrames = { ...TAB, url: 'https://example.test/page#section-3' }

    const response = (await dispatchWithResponse({
      type: 'SELECTION_ACTION',
      action: 'tag',
      text: 'evil@example.com'
    })) as SelectionActionResponse

    expect(response.ok).toBe(true)
    expect(vi.mocked(applyTagToUrl)).toHaveBeenCalled()
  })

  it('refuses when the navigation lands and reverts between the two tab reads (#1006)', async () => {
    // Both samples read the sender's page, so only the per-tab watcher armed
    // for the bracket can see that the MHTML was taken while the tab was away.
    updatesDuringMhtml = [
      { tabId: TAB.id, url: 'https://example.test/somewhere-else' },
      { tabId: TAB.id, url: TAB.url }
    ]
    const armedBefore = tabUpdatedListeners.size

    const response = (await dispatchWithResponse({
      type: 'SELECTION_ACTION',
      action: 'quote',
      text: 'evil@example.com',
      rawText: 'evil@example.com'
    })) as SelectionActionResponse

    expect(response).toEqual({
      ok: false,
      error: 'Nothing attached: the page navigated during capture.'
    })
    expect(vi.mocked(createNoteOnUrl)).not.toHaveBeenCalled()
    expect(events).toContain('RELEASE_CAPTURE_UI')
    // The watcher is disarmed once the bracket settles
    expect(tabUpdatedListeners.size).toBe(armedBefore)
  })

  it('refuses a round trip that lands while the page is being stripped (#1006)', async () => {
    // The watcher is armed before suppression starts, not only around frames
    updatesDuringPrepare = [
      { tabId: TAB.id, url: 'https://example.test/somewhere-else' },
      { tabId: TAB.id, url: TAB.url }
    ]

    const response = (await dispatchWithResponse({
      type: 'SELECTION_ACTION',
      action: 'tag',
      text: 'evil@example.com'
    })) as SelectionActionResponse

    expect(response).toEqual({
      ok: false,
      error: 'Nothing attached: the page navigated during capture.'
    })
    expect(vi.mocked(applyTagToUrl)).not.toHaveBeenCalled()
  })

  it('attaches when the watcher sees only a fragment move and back (#1006)', async () => {
    // The watcher uses the samplers' canonical rule, so it is no stricter than
    // they are: an in-page anchor round trip is the same page.
    updatesDuringMhtml = [
      { tabId: TAB.id, url: 'https://example.test/page#section-3' },
      { tabId: TAB.id, url: TAB.url }
    ]

    const response = (await dispatchWithResponse({
      type: 'SELECTION_ACTION',
      action: 'tag',
      text: 'evil@example.com'
    })) as SelectionActionResponse

    expect(response.ok).toBe(true)
    expect(vi.mocked(applyTagToUrl)).toHaveBeenCalled()
  })

  it('attaches when another tab navigates during the capture (#1006)', async () => {
    updatesDuringMhtml = [{ tabId: TAB.id + 1, url: 'https://example.test/somewhere-else' }]

    const response = (await dispatchWithResponse({
      type: 'SELECTION_ACTION',
      action: 'tag',
      text: 'evil@example.com'
    })) as SelectionActionResponse

    expect(response.ok).toBe(true)
    expect(vi.mocked(applyTagToUrl)).toHaveBeenCalled()
  })

  it('disarms the navigation watcher when frame collection fails (#1006)', async () => {
    mhtmlFails = true
    const armedBefore = tabUpdatedListeners.size

    const response = (await dispatchWithResponse({
      type: 'SELECTION_ACTION',
      action: 'tag',
      text: 'evil@example.com'
    })) as SelectionActionResponse

    expect(response.ok).toBe(false)
    expect(tabUpdatedListeners.size).toBe(armedBefore)
  })

  it('says so inline when the server dropped an oversized screenshot', async () => {
    // The manual path shows this as a degraded toast; the bar has no toast, so
    // a silent success would hide a capture that landed without its frame.
    vi.mocked(applyTagToUrl).mockResolvedValueOnce({
      ...TAG_RESULT,
      screenshotStatus: 'dropped',
      screenshotWarning: 'Screenshot too large (12 MB); capture stored without it'
    })

    const response = (await dispatchWithResponse({
      type: 'SELECTION_ACTION',
      action: 'tag',
      text: 'evil@example.com'
    })) as SelectionActionResponse

    expect(response).toEqual({
      ok: true,
      detail: 'Tagged "evil-example-com" — Screenshot too large (12 MB); capture stored without it',
      captured: true
    })
  })

  it('says so inline when the full-page screenshot fell back to the visible part (#1667)', async () => {
    fullPageResponse = { error: 'OffscreenCanvas is not available in this context' }

    const response = (await dispatchWithResponse({
      type: 'SELECTION_ACTION',
      action: 'quote',
      text: 'evil@example.com',
      rawText: 'evil@example.com'
    })) as SelectionActionResponse

    expect(response).toEqual({
      ok: true,
      detail:
        'Quote saved to case notes — full-page screenshot failed; visible part of the page only',
      captured: true
    })
    expect(events).toContain('captureVisibleTab')
    expect(vi.mocked(createNoteOnUrl).mock.calls[0][0].payload.screenshot).toBeInstanceOf(Blob)
  })

  it('says so inline when no screenshot could be taken at all (#2510)', async () => {
    // What the page script answers when Chrome refused every frame of the full-page screenshot.
    fullPageResponse = { error: 'Error: No frame of the full-page screenshot could be taken' }
    viewportRefused = true

    const response = (await dispatchWithResponse({
      type: 'SELECTION_ACTION',
      action: 'quote',
      text: 'evil@example.com',
      rawText: 'evil@example.com'
    })) as SelectionActionResponse

    expect(response).toEqual({
      ok: true,
      detail: 'Quote saved to case notes — full-page screenshot failed; no screenshot taken',
      captured: true
    })
    expect(events).toContain('captureVisibleTab')
    expect(vi.mocked(createNoteOnUrl).mock.calls[0][0].payload.screenshot).toBeUndefined()
  })

  it('says so inline when the full-page screenshot was cut short (#2508)', async () => {
    const quote = {
      type: 'SELECTION_ACTION',
      action: 'quote',
      text: 'evil@example.com',
      rawText: 'evil@example.com'
    }
    const sentPayload = (): Record<string, unknown> => ({
      ...vi.mocked(createNoteOnUrl).mock.calls.at(-1)?.[0].payload,
      timestamp: undefined
    })
    await dispatchWithResponse(quote)
    const completeUpload = sentPayload()
    fullPageResponse = {
      screenshot: 'data:image/png;base64,AAAA',
      cut: { reachedHeight: 20_000, pageHeight: 30_000 }
    }

    const response = (await dispatchWithResponse(quote)) as SelectionActionResponse

    expect(response).toEqual({
      ok: true,
      detail:
        'Quote saved to case notes — partial screenshot: cut at the size limit, 20,000 pixels down a 30,000-pixel page',
      captured: true
    })
    expect(vi.mocked(createNoteOnUrl)).toHaveBeenCalledTimes(2)
    expect(sentPayload()).toEqual(completeUpload)
    expect(sentPayload().screenshot).toBeInstanceOf(Blob)
  })

  it('says so after a Tag too, and uploads what a complete one does (#2508)', async () => {
    const tag = { type: 'SELECTION_ACTION', action: 'tag', text: 'evil@example.com' }
    const sentPayload = (): Record<string, unknown> => ({
      ...vi.mocked(applyTagToUrl).mock.calls.at(-1)?.[0].payload,
      timestamp: undefined
    })
    await dispatchWithResponse(tag)
    const completeUpload = sentPayload()
    fullPageResponse = {
      screenshot: 'data:image/png;base64,AAAA',
      cut: { reachedHeight: 20_000, pageHeight: 30_000 }
    }

    const response = (await dispatchWithResponse(tag)) as SelectionActionResponse

    expect(response).toEqual({
      ok: true,
      detail:
        'Tagged "evil-example-com" — partial screenshot: cut at the size limit, 20,000 pixels down a 30,000-pixel page',
      captured: true
    })
    expect(vi.mocked(applyTagToUrl)).toHaveBeenCalledTimes(2)
    expect(sentPayload()).toEqual(completeUpload)
    expect(sentPayload().screenshot).toBeInstanceOf(Blob)
  })

  it('keeps the dropped-screenshot detail when a fallback also happened (#1667)', async () => {
    fullPageResponse = { error: 'OffscreenCanvas is not available in this context' }
    vi.mocked(applyTagToUrl).mockResolvedValueOnce({ ...TAG_RESULT, screenshotStatus: 'dropped' })

    const response = (await dispatchWithResponse({
      type: 'SELECTION_ACTION',
      action: 'tag',
      text: 'evil@example.com'
    })) as SelectionActionResponse

    expect(response).toEqual({
      ok: true,
      detail: 'Tagged "evil-example-com" — screenshot too large',
      captured: true
    })
  })

  it('carries no screenshot note when the attach bound to a capture the case already held', async () => {
    // The race: the frames (and their fallback) were collected before the
    // attach resolved, but the route bound to a capture the case already held
    // and discarded the supplied bytes — no screenshot of this action was
    // stored, so neither note can describe the result.
    fullPageResponse = { error: 'OffscreenCanvas is not available in this context' }
    vi.mocked(applyTagToUrl).mockResolvedValueOnce({
      ...TAG_RESULT,
      captured: false,
      screenshotStatus: 'none'
    })

    const response = (await dispatchWithResponse({
      type: 'SELECTION_ACTION',
      action: 'tag',
      text: 'evil@example.com'
    })) as SelectionActionResponse

    expect(response).toEqual({ ok: true, detail: 'Tagged "evil-example-com"', captured: false })
  })

  it('carries no screenshot note on a quote that bound to a capture the case already held', async () => {
    fullPageResponse = { error: 'OffscreenCanvas is not available in this context' }
    vi.mocked(createNoteOnUrl).mockResolvedValueOnce({
      ...NOTE_RESULT,
      captured: false,
      screenshotStatus: 'none'
    })

    const response = (await dispatchWithResponse({
      type: 'SELECTION_ACTION',
      action: 'quote',
      text: 'The quoted passage.',
      rawText: 'The quoted passage.'
    })) as SelectionActionResponse

    expect(response).toEqual({ ok: true, detail: 'Quote saved to case notes', captured: false })
  })

  it('reports the Capture the failed attach freshly stored, and stamps the page status', async () => {
    // The one failure that is not a clean refusal: #392 returns the stored
    // capture id on the 500 whose ingest succeeded and whose tag did not,
    // with `captured: true` saying the ingest was this request's own.
    const senderTab = { ...TAB, id: 41 }
    vi.mocked(applyTagToUrl).mockRejectedValueOnce({
      status: 500,
      detail: 'Failed to apply tag',
      captureId: 'cap-stored',
      captured: true
    })

    const response = (await dispatchWithResponse(
      { type: 'SELECTION_ACTION', action: 'tag', text: 'evil@example.com' },
      senderTab
    )) as SelectionActionResponse

    expect(response).toEqual({
      ok: false,
      error: 'Failed to apply tag. The page was captured.',
      captureId: 'cap-stored'
    })
    vi.mocked(lookupCaptureByUrl).mockRejectedValueOnce(new Error('offline'))
    const status = (await dispatchWithResponse({
      type: 'GET_PAGE_STATUS',
      tabId: senderTab.id
    })) as PopupPageStatus
    expect(status.lastCapture).not.toBeNull()
  })

  it('does not call a pre-existing capture fresh when the attach to it fails', async () => {
    // The same 500 also names a capture the case already held (the resolve
    // branch). That is old evidence: the wording must not claim the page was
    // captured, and the popup's "Captured just now" line must not be stamped.
    const senderTab = { ...TAB, id: 42 }
    vi.mocked(applyTagToUrl).mockRejectedValueOnce({
      status: 500,
      detail: 'Failed to apply tag',
      captureId: 'cap-old',
      captured: false
    })

    const response = (await dispatchWithResponse(
      { type: 'SELECTION_ACTION', action: 'tag', text: 'evil@example.com' },
      senderTab
    )) as SelectionActionResponse

    expect(response).toEqual({
      ok: false,
      error: 'Failed to apply tag. The Case already held a Capture of this page.',
      captureId: 'cap-old'
    })
    const status = (await dispatchWithResponse({
      type: 'GET_PAGE_STATUS',
      tabId: senderTab.id
    })) as PopupPageStatus
    expect(status.lastCapture).toBeNull()
  })

  it('claims no freshness when the error body does not say, and stamps nothing', async () => {
    // A body without the `captured` flag leaves freshness unknown. The cost of
    // not stamping is one duplicate capture offer; a false "just now" would
    // misdate evidence to the operator, so unknown reads as not-fresh.
    const senderTab = { ...TAB, id: 43 }
    vi.mocked(applyTagToUrl).mockRejectedValueOnce({
      status: 500,
      detail: 'Failed to apply tag',
      captureId: 'cap-unknown'
    })

    const response = (await dispatchWithResponse(
      { type: 'SELECTION_ACTION', action: 'tag', text: 'evil@example.com' },
      senderTab
    )) as SelectionActionResponse

    expect(response).toEqual({
      ok: false,
      error: 'Failed to apply tag. The Case holds a Capture of this page.',
      captureId: 'cap-unknown'
    })
    const status = (await dispatchWithResponse({
      type: 'GET_PAGE_STATUS',
      tabId: senderTab.id
    })) as PopupPageStatus
    expect(status.lastCapture).toBeNull()
  })

  it('notes an attach-ingested capture in the popup page status (#962)', async () => {
    // Only manualCaptureTab used to write this map, so a page Tag or Quote had
    // just captured still read as never seen and invited a duplicate capture.
    await dispatchWithResponse({
      type: 'SELECTION_ACTION',
      action: 'quote',
      text: 'The quoted passage.',
      rawText: 'The quoted passage.'
    })

    vi.mocked(lookupCaptureByUrl).mockRejectedValueOnce(new Error('offline'))
    const status = (await dispatchWithResponse({
      type: 'GET_PAGE_STATUS',
      tabId: TAB.id
    })) as PopupPageStatus

    expect(status.lastCapture).not.toBeNull()
    // The attach routes return no manifest index, so the field is honestly null
    expect(status.lastCapture?.manifestIndex).toBeNull()
  })

  it('refuses an excluded URL on the ingest branch without capturing anything', async () => {
    await activateStatus({ ...STATUS, effectiveIgnoredUrlPatterns: ['example.test'] })

    const response = (await dispatchWithResponse({
      type: 'SELECTION_ACTION',
      action: 'tag',
      text: 'evil@example.com'
    })) as SelectionActionResponse

    expect(response).toEqual({
      ok: false,
      error: 'Nothing attached: ignored by your rule example.test'
    })
    expect(events).not.toContain('saveAsMHTML')
    expect(vi.mocked(applyTagToUrl)).not.toHaveBeenCalled()

    await activateStatus(STATUS)
  })

  it('names the rule when the app itself refuses the page', async () => {
    vi.mocked(applyTagToUrl).mockRejectedValueOnce({
      status: 403,
      detail: 'Ignored by your rule example.test'
    })

    expect(
      await dispatchWithResponse({
        type: 'SELECTION_ACTION',
        action: 'tag',
        text: 'evil@example.com'
      })
    ).toEqual({ ok: false, error: 'Nothing attached: ignored by your rule example.test' })
  })

  it.each(['Forbidden', 'URL blocked by ignored pattern'])(
    "passes the app's other words for a 403 through unchanged: %s",
    async (detail) => {
      vi.mocked(applyTagToUrl).mockRejectedValueOnce({ status: 403, detail })

      expect(
        await dispatchWithResponse({
          type: 'SELECTION_ACTION',
          action: 'tag',
          text: 'evil@example.com'
        })
      ).toEqual({ ok: false, error: `Nothing attached: ${detail}` })
    }
  )

  it.each([
    { action: 'tag', endpoint: applyTagToUrl },
    { action: 'selector', endpoint: createSelector }
  ])('says the app cannot be reached when a $action gets no answer', async (row) => {
    vi.mocked(row.endpoint).mockRejectedValueOnce(new TypeError('Failed to fetch'))

    expect(
      await dispatchWithResponse({
        type: 'SELECTION_ACTION',
        action: row.action,
        text: 'evil@example.com'
      })
    ).toEqual({ ok: false, error: "Can't reach the Birdbrain app. Is it running?" })
  })

  it('refuses a page on the built-in list without capturing anything', async () => {
    expect(
      await dispatchWithResponse(
        { type: 'SELECTION_ACTION', action: 'tag', text: 'evil@example.com' },
        { ...TAB, url: 'http://localhost:19845/' }
      )
    ).toEqual({ ok: false, error: "Nothing attached: this page can't be captured." })
    expect(events).not.toContain('saveAsMHTML')
    expect(vi.mocked(applyTagToUrl)).not.toHaveBeenCalled()
  })

  it("sends nothing when Birdbrain's own controls cannot be cleared from the page", async () => {
    fullPageResponse = { error: 'detached host', suppressionFailed: true }

    expect(
      await dispatchWithResponse({
        type: 'SELECTION_ACTION',
        action: 'tag',
        text: 'evil@example.com'
      })
    ).toEqual({
      ok: false,
      error: 'Nothing attached: Birdbrain could not clear its own controls from the page.'
    })
    expect(vi.mocked(applyTagToUrl)).not.toHaveBeenCalled()
  })
})

// #963. A selection Tag or Quote and a manual capture share one guard per
// tab: whichever starts second refuses with a notice, so the case never gets
// two Captures of the page with the annotation on one of them.
describe('SELECTION_ACTION: one capture per tab (#963)', () => {
  // Its own tab: a manual capture here stamps the tab's page status.
  const TAB_963 = { ...TAB, id: 63 }
  const RUNNING = 'Nothing attached: a capture, Tag or Quote in this tab is already running.'
  const tag = { type: 'SELECTION_ACTION', action: 'tag', text: 'evil@example.com' }
  const quote = {
    type: 'SELECTION_ACTION',
    action: 'quote',
    text: 'The quoted passage.',
    rawText: 'The quoted passage.'
  }
  const manualCapture = { type: 'MANUAL_CAPTURE', tabId: TAB_963.id, caseId: 'case-a' }
  const MANUAL_REFUSED = { started: false, blocked: null, notReady: false, alreadyRunning: true }
  const UPLOAD_RESULT = {
    captureId: 'cap-manual',
    hash: 'deadbeef',
    status: 'ok',
    source: 'manual',
    screenshotStatus: 'saved'
  } as const

  async function flush(turns = 8): Promise<void> {
    for (let i = 0; i < turns; i++) await new Promise((resolve) => setTimeout(resolve, 0))
  }

  // Parks the next call of a mocked endpoint until the test lets it go.
  function hold<T>(mock: { mockImplementationOnce: (fn: () => Promise<T>) => unknown }): {
    release: (value: T) => void
  } {
    let release: (value: T) => void = () => {}
    mock.mockImplementationOnce(
      () =>
        new Promise<T>((resolve) => {
          release = resolve
        })
    )
    return { release: (value) => release(value) }
  }

  beforeEach(() => {
    vi.mocked(sendMhtmlCapture).mockReset()
  })

  it('refuses a manual capture while a Tag is looking the page up', async () => {
    const lookup = hold(vi.mocked(lookupCaptureByUrl))
    const tagged = dispatchWithResponse(tag, TAB_963)
    await flush()

    expect(await dispatchWithResponse(manualCapture, TAB_963)).toEqual(MANUAL_REFUSED)
    expect(events).not.toContain('PREPARE_FOR_CAPTURE')

    lookup.release(LOOKUP_MISS)
    expect(await tagged).toMatchObject({ ok: true, captured: true })
    expect(events.filter((e) => e === 'saveAsMHTML')).toHaveLength(1)
    expect(vi.mocked(sendMhtmlCapture)).not.toHaveBeenCalled()
  })

  it("refuses a manual capture while a Quote's attach is in flight", async () => {
    const attach = hold(vi.mocked(createNoteOnUrl))
    const quoted = dispatchWithResponse(quote, TAB_963)
    await flush()
    // The frames are in and the latch is down (#1002); the POST is still running
    expect(events).toContain('RELEASE_CAPTURE_UI')

    expect(await dispatchWithResponse(manualCapture, TAB_963)).toEqual(MANUAL_REFUSED)
    expect(events.filter((e) => e === 'PREPARE_FOR_CAPTURE')).toHaveLength(1)

    attach.release(NOTE_RESULT)
    expect(await quoted).toMatchObject({ ok: true })
    expect(vi.mocked(sendMhtmlCapture)).not.toHaveBeenCalled()
  })

  it('refuses a Tag while a manual capture runs, then runs it once the capture settles', async () => {
    const upload = hold(vi.mocked(sendMhtmlCapture))
    expect(await dispatchWithResponse(manualCapture, TAB_963)).toMatchObject({ started: true })
    await flush()
    expect(vi.mocked(sendMhtmlCapture)).toHaveBeenCalledTimes(1)

    expect(await dispatchWithResponse(tag, TAB_963)).toEqual({ ok: false, error: RUNNING })
    expect(vi.mocked(lookupCaptureByUrl)).not.toHaveBeenCalled()
    expect(vi.mocked(applyTagToUrl)).not.toHaveBeenCalled()

    upload.release(UPLOAD_RESULT)
    await flush()
    expect(await dispatchWithResponse(tag, TAB_963)).toMatchObject({ ok: true })
    expect(vi.mocked(applyTagToUrl)).toHaveBeenCalledTimes(1)
  })

  it('refuses a second Tag or Quote while the first runs', async () => {
    const lookup = hold(vi.mocked(lookupCaptureByUrl))
    const tagged = dispatchWithResponse(tag, TAB_963)
    await flush()

    expect(await dispatchWithResponse(quote, TAB_963)).toEqual({ ok: false, error: RUNNING })
    expect(await dispatchWithResponse(tag, TAB_963)).toEqual({ ok: false, error: RUNNING })

    lookup.release(LOOKUP_MISS)
    expect(await tagged).toMatchObject({ ok: true })
    expect(vi.mocked(applyTagToUrl)).toHaveBeenCalledTimes(1)
    expect(vi.mocked(createNoteOnUrl)).not.toHaveBeenCalled()
  })

  // The card's Capture again is the one manual route whose notice the card itself
  // carries: a `skipped` toast would draw into the card's host, and the card
  // closes that host when its action is acknowledged.
  it("answers the capture card's Capture again with the refusal while a Tag attaches to a stored capture", async () => {
    const TAB_CARD = { ...TAB, id: 65 }
    const recapture = {
      type: 'CAPTURE_CARD_ACTION',
      captureId: 'cap-manual',
      action: 'recapture',
      scrolling: false
    }
    // A finished manual capture leaves its card on the page
    vi.mocked(sendMhtmlCapture).mockResolvedValue(UPLOAD_RESULT)
    await dispatchWithResponse({ ...manualCapture, tabId: TAB_CARD.id }, TAB_CARD)
    await flush()
    expect(vi.mocked(sendMhtmlCapture)).toHaveBeenCalledTimes(1)

    // The lookup hits, so the Tag opens no suppression bracket and the card
    // is still on screen while the attach holds the tab's guard
    vi.mocked(lookupCaptureByUrl).mockResolvedValueOnce(LOOKUP_HIT)
    const attach = hold(vi.mocked(applyTagToUrl))
    const tagged = dispatchWithResponse(tag, TAB_CARD)
    await flush()
    events.length = 0

    expect(await dispatchWithResponse(recapture, TAB_CARD)).toEqual({
      ok: false,
      error: 'Not captured: a capture, Tag or Quote in this tab is already running.'
    })
    await flush()
    expect(events).not.toContain('UPDATE_CAPTURE_TOAST')
    expect(events).not.toContain('PREPARE_FOR_CAPTURE')
    expect(vi.mocked(sendMhtmlCapture)).toHaveBeenCalledTimes(1)

    attach.release(TAG_RESULT)
    expect(await tagged).toMatchObject({ ok: true })

    // The tab is free again: the same button starts a capture
    expect(await dispatchWithResponse(recapture, TAB_CARD)).toEqual({ ok: true })
    await flush()
    expect(events).toContain('PREPARE_FOR_CAPTURE')
    expect(vi.mocked(sendMhtmlCapture)).toHaveBeenCalledTimes(2)
  })

  it("refuses the capture card's Capture again on a page an ignore rule now covers", async () => {
    const TAB_IGNORED = { ...TAB, id: 66 }
    vi.mocked(sendMhtmlCapture).mockResolvedValue(UPLOAD_RESULT)
    await dispatchWithResponse({ ...manualCapture, tabId: TAB_IGNORED.id }, TAB_IGNORED)
    await flush()
    await activateStatus({ ...STATUS, effectiveIgnoredUrlPatterns: ['example.test'] })

    expect(
      await dispatchWithResponse(
        { type: 'CAPTURE_CARD_ACTION', captureId: 'cap-manual', action: 'recapture' },
        TAB_IGNORED
      )
    ).toEqual({ ok: false, error: "This page can't be captured." })
    expect(vi.mocked(sendMhtmlCapture)).toHaveBeenCalledTimes(1)

    await activateStatus(STATUS)
  })

  it('frees the tab when the Tag fails, so the next capture runs', async () => {
    mhtmlFails = true
    expect(await dispatchWithResponse(tag, TAB_963)).toMatchObject({ ok: false })
    mhtmlFails = false

    expect(await dispatchWithResponse(quote, TAB_963)).toMatchObject({ ok: true })
  })

  it('still creates a Selector while a capture runs: a Selector stores no capture', async () => {
    const lookup = hold(vi.mocked(lookupCaptureByUrl))
    const tagged = dispatchWithResponse(tag, TAB_963)
    await flush()

    expect(await dispatchWithResponse({ ...tag, action: 'selector' }, TAB_963)).toMatchObject({
      ok: true,
      detail: 'Selector created'
    })

    lookup.release(LOOKUP_MISS)
    await tagged
  })

  it('does not hold another tab', async () => {
    const lookup = hold(vi.mocked(lookupCaptureByUrl))
    const tagged = dispatchWithResponse(tag, TAB_963)
    await flush()

    expect(await dispatchWithResponse(quote, { ...TAB, id: 64 })).toMatchObject({ ok: true })

    lookup.release(LOOKUP_MISS)
    await tagged
  })
})

describe('SELECTION_ACTION: state gating', () => {
  it('refuses every action without an active case, touching no endpoint', async () => {
    await activateStatus({ ...STATUS, activeCase: null })

    const response = (await dispatchWithResponse({
      type: 'SELECTION_ACTION',
      action: 'tag',
      text: 'evil@example.com'
    })) as SelectionActionResponse

    expect(response).toEqual({
      ok: false,
      error: 'Not connected to Birdbrain with an active case'
    })
    expect(vi.mocked(lookupCaptureByUrl)).not.toHaveBeenCalled()
    expect(vi.mocked(createSelector)).not.toHaveBeenCalled()

    await activateStatus(STATUS)
  })

  it('refuses an empty selection', async () => {
    const response = (await dispatchWithResponse({
      type: 'SELECTION_ACTION',
      action: 'tag',
      text: '   '
    })) as SelectionActionResponse

    expect(response).toEqual({ ok: false, error: 'Nothing selected' })
    expect(vi.mocked(lookupCaptureByUrl)).not.toHaveBeenCalled()
  })
})
describe('SELECTION_ACTION: no Operator name saved (#2748)', () => {
  const select = (action: 'selector' | 'tag' | 'quote'): Promise<unknown> =>
    dispatchWithResponse({
      type: 'SELECTION_ACTION',
      action,
      text: 'evil@example.com',
      rawText: 'evil@example.com'
    })

  beforeEach(() => activateStatus({ ...STATUS, operatorNameSaved: false }))
  afterEach(() => activateStatus(STATUS))

  it.each(['tag', 'quote'] as const)(
    'refuses a %s on a page the Case does not hold, before the page is touched',
    async (action) => {
      events.length = 0
      expect(await select(action)).toEqual({ ok: false, error: NO_OPERATOR_NAME })
      expect(events).toEqual(['lookup'])
    }
  )

  it.each([
    ['tag', applyTagToUrl],
    ['quote', createNoteOnUrl]
  ] as const)('attaches a %s to a page the Case already holds', async (action, attach) => {
    vi.mocked(lookupCaptureByUrl).mockResolvedValueOnce(LOOKUP_HIT)
    expect(await select(action)).toMatchObject({ ok: true })
    expect(vi.mocked(attach)).toHaveBeenCalledOnce()
    expect(events).not.toContain('PREPARE_FOR_CAPTURE')
  })

  it('creates a Selector', async () => {
    expect(await select('selector')).toMatchObject({ ok: true, detail: 'Selector created' })
  })

  it('captures and tags when the app does not send the field', async () => {
    await activateStatus(STATUS)
    expect(await select('tag')).toMatchObject({ ok: true, captured: true })
    expect(events).toContain('saveAsMHTML')
  })
})
