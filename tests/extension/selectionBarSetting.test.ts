// The service worker's half of the selection bar's setting (#2954): what a page is told to show,
// and Tag and Quote in the right-click menu while the page shows nothing.
import { describe, it, expect, vi, beforeAll, beforeEach } from 'vitest'
import type { CaptureServerStatus } from '@shared/schemas'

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
  applyTagToUrl,
  createNoteOnUrl,
  getActiveSelectors,
  getCaptureCard,
  getStatus,
  lookupCaptureByUrl
} from '@extension/utils/api'

type Listener = (message: unknown, sender: unknown, sendResponse: (r?: unknown) => void) => unknown
type MenuClick = { menuItemId: string; selectionText?: string; frameId?: number }
type Script = { target: { tabId: number; frameIds?: number[] } }

const EXTENSION_ID = 'birdbrain-test'
const TAB = { id: 1, url: 'https://example.test/page', title: 'Example', active: true, windowId: 1 }
const TAG = 'birdbrain-tag-selection'
const QUOTE = 'birdbrain-quote-selection'
const SELECTOR = 'birdbrain-create-selector'

const listeners: Listener[] = []
let clickMenu: (info: MenuClick, tab: unknown) => Promise<void>
let installed: () => void
let stored: Record<string, unknown> = {}
let storeFails = false
// The items the menu holds now, and whether each can be clicked.
const items = new Map<string, boolean>()
const tabMessages: Array<{ type: string; status?: string; message?: string }> = []
const scripts: Script[] = []
let readSelection: () => unknown = () => ''

const CASE_A = {
  running: true,
  paired: true,
  protocol: 1,
  activeCase: { id: 'case-a', name: 'Case A' },
  sessionActive: false,
  captureCount: 0,
  autoCaptureMode: 'off',
  cases: [{ id: 'case-a', name: 'Case A' }],
  ignoredUrlPatterns: [],
  captureScreenshots: false,
  dedupeWindowSeconds: 60,
  theme: 'dark'
} as unknown as CaptureServerStatus
const NO_CASE = { ...CASE_A, activeCase: null }

function send(message: unknown): Promise<unknown> {
  return new Promise((resolve) => {
    for (const listener of listeners) listener(message, { id: EXTENSION_ID, tab: TAB }, resolve)
  })
}

const choose = (mode: string) => send({ type: 'SET_SELECTION_BAR', mode })

const toasts = () =>
  tabMessages
    .filter(({ type }) => type === 'UPDATE_CAPTURE_TOAST')
    .map((m) => [m.status, m.message])

// The app now answers this, and the worker's copy is brought up to date with it.
async function appSays(answer: CaptureServerStatus): Promise<void> {
  vi.mocked(getStatus).mockResolvedValue(answer)
  await send({ type: 'CASE_ACTIVATED' })
}

beforeAll(async () => {
  // The check at import never answers: a worker that Chrome has just started.
  vi.mocked(getStatus).mockReturnValueOnce(new Promise(() => undefined))
  vi.mocked(getActiveSelectors).mockResolvedValue([])
  vi.mocked(getCaptureCard).mockRejectedValue(new Error('metadata unavailable'))
  const capture = { id: 'cap-1', url: TAB.url, title: 'Example', timestamp: '2026-12-01T00:00:00Z' }
  vi.mocked(lookupCaptureByUrl).mockResolvedValue({ found: true, canonicalUrl: TAB.url, capture })
  const attached = { status: 'ok', captureId: 'cap-1', captured: false, screenshotStatus: 'none' }
  vi.mocked(applyTagToUrl).mockResolvedValue({
    ...attached,
    tag: { id: 'tag-1', name: 'acme' }
  } as never)
  vi.mocked(createNoteOnUrl).mockResolvedValue({
    ...attached,
    note: { id: 'note-1', caseId: 'case-a', title: 'Quote - Example' }
  } as never)
  vi.spyOn(console, 'warn').mockImplementation(() => {})
  vi.spyOn(console, 'error').mockImplementation(() => {})

  const on = { addListener: () => {}, removeListener: () => {} }
  vi.stubGlobal('chrome', {
    runtime: {
      id: EXTENSION_ID,
      lastError: undefined,
      getManifest: () => ({ version: '0.0.0-test' }),
      onMessage: { addListener: (fn: Listener) => listeners.push(fn) },
      onInstalled: { addListener: (fn: () => void) => (installed = fn) }
    },
    storage: {
      local: {
        get: () => Promise.resolve(stored),
        set: (values: Record<string, unknown>) => {
          if (storeFails) return Promise.reject(new Error('disk full'))
          stored = { ...stored, ...values }
          return Promise.resolve()
        }
      }
    },
    webRequest: { onHeadersReceived: on, onBeforeRequest: on },
    tabs: {
      onRemoved: on,
      onUpdated: on,
      query: (_query: unknown, callback: (tabs: unknown[]) => void) => callback([]),
      get: (_tabId: number, callback?: (tab: unknown) => void) =>
        callback ? callback(TAB) : Promise.resolve(TAB),
      sendMessage: (_tabId: number, message: { type: string }) => {
        tabMessages.push(message)
        return Promise.resolve({ ok: true })
      }
    },
    scripting: {
      executeScript: async (script: Script) => {
        scripts.push(script)
        return [{ result: readSelection() }]
      }
    },
    action: {
      setIcon: () => Promise.resolve(),
      setBadgeText: () => {},
      setBadgeBackgroundColor: () => {},
      setTitle: () => {}
    },
    contextMenus: {
      create: ({ id, enabled }: { id: string; enabled: boolean }) => {
        if (items.has(id)) throw new Error(`duplicate id ${id}`)
        items.set(id, enabled)
      },
      update: (id: string, { enabled }: { enabled: boolean }) => {
        if (!items.has(id)) return Promise.reject(new Error(`no item ${id}`))
        items.set(id, enabled)
        return Promise.resolve()
      },
      removeAll: (done: () => void) => {
        items.clear()
        // Answers later, as Chrome does, so that two builds at once would each create the items.
        setTimeout(done)
      },
      onClicked: { addListener: (fn: typeof clickMenu) => (clickMenu = fn) }
    },
    alarms: { get: (_name: string, done: () => void) => done(), create: () => {}, onAlarm: on },
    windows: { WINDOW_ID_NONE: -1 }
  })
  await import('../../extension/src/background')
})

beforeEach(() => {
  stored = {}
  storeFails = false
  tabMessages.length = 0
  scripts.length = 0
  readSelection = () => ''
  vi.mocked(applyTagToUrl).mockClear()
  vi.mocked(createNoteOnUrl).mockClear()
})

describe('what the worker tells a page to show', () => {
  // First in the file, while the worker still has no answer from the app.
  it('asks the app before it says that no Case is active', async () => {
    vi.mocked(getStatus).mockResolvedValue(CASE_A)
    expect(await send({ type: 'GET_STATE' })).toMatchObject({
      connected: true,
      activeCaseId: 'case-a',
      selectionBar: 'icon'
    })
  })

  it('follows a Case activated or closed, and an app closed, since its last check', async () => {
    await appSays(NO_CASE)
    vi.mocked(getStatus).mockResolvedValue(CASE_A)
    expect(await send({ type: 'GET_STATE' })).toMatchObject({ activeCaseId: 'case-a' })
    vi.mocked(getStatus).mockResolvedValue(NO_CASE)
    expect(await send({ type: 'GET_STATE' })).toMatchObject({ activeCaseId: null })

    await appSays(CASE_A)
    vi.mocked(getStatus).mockRejectedValue(new TypeError('Failed to fetch'))
    expect(await send({ type: 'GET_STATE' })).toMatchObject({ connected: false })
  })

  it('says not connected when the app does not answer in time', async () => {
    await appSays(CASE_A)
    vi.mocked(getStatus).mockReturnValue(new Promise(() => undefined))
    vi.useFakeTimers()
    try {
      const answer = send({ type: 'GET_STATE' })
      await vi.advanceTimersByTimeAsync(10_000)
      expect(await answer).toMatchObject({ connected: false })
    } finally {
      vi.useRealTimers()
    }
  })

  it('passes on a choice made while the app is asked', async () => {
    let answerStatus: (status: CaptureServerStatus) => void = () => {}
    vi.mocked(getStatus).mockReturnValue(new Promise((resolve) => (answerStatus = resolve)))
    vi.mocked(getStatus).mockClear()
    const answer = send({ type: 'GET_STATE' })
    await vi.waitFor(() => expect(getStatus).toHaveBeenCalled())
    await choose('off')
    answerStatus(CASE_A)
    expect(await answer).toMatchObject({ selectionBar: 'off' })
  })

  it('does not ask the app while the bar is off', async () => {
    await appSays(NO_CASE)
    await choose('off')
    vi.mocked(getStatus).mockClear()
    expect(await send({ type: 'GET_STATE' })).toMatchObject({ selectionBar: 'off' })
    expect(getStatus).not.toHaveBeenCalled()
  })

  it.each(['icon', 'expanded', 'off'])('passes on the stored choice "%s"', async (mode) => {
    expect(await choose(mode)).toEqual({ ok: true })
    expect(await send({ type: 'GET_STATE' })).toMatchObject({ selectionBar: mode })
  })

  it('falls back to the icon for a stored value it does not know', async () => {
    stored = { birdbrainSelectionBar: 'sideways' }
    expect(await send({ type: 'GET_STATE' })).toMatchObject({ selectionBar: 'icon' })
  })

  it('says so when the choice could not be stored, and keeps the old one', async () => {
    storeFails = true
    expect(await choose('off')).toEqual({ ok: false })
    expect(await send({ type: 'GET_STATE' })).toMatchObject({ selectionBar: 'icon' })
  })
})

describe('the right-click menu', () => {
  beforeEach(async () => {
    items.clear()
    await appSays(CASE_A)
  })

  it('offers Tag and Quote only while the bar is off', async () => {
    installed()
    await vi.waitFor(() => expect(items.has(SELECTOR)).toBe(true))
    expect(items.has(TAG)).toBe(false)
    expect(items.has(QUOTE)).toBe(false)

    await choose('off')
    expect([SELECTOR, TAG, QUOTE].map((id) => items.get(id))).toEqual([true, true, true])

    await choose('expanded')
    expect(items.has(SELECTOR)).toBe(true)
    expect(items.has(TAG)).toBe(false)
    expect(items.has(QUOTE)).toBe(false)
  })

  it('has them at a new install of a profile that kept the choice', async () => {
    stored = { birdbrainSelectionBar: 'off' }
    installed()
    await vi.waitFor(() => expect(items.has(QUOTE)).toBe(true))
  })

  it('builds the menu once per change when two changes come together', async () => {
    const answers = await Promise.all([choose('expanded'), choose('off')])
    expect(answers).toEqual([{ ok: true }, { ok: true }])
    expect([SELECTOR, TAG, QUOTE].map((id) => items.has(id))).toEqual([true, true, true])
  })

  it('turns them off with the rest when no Case is active', async () => {
    await choose('off')
    await appSays(NO_CASE)
    expect([SELECTOR, TAG, QUOTE].map((id) => items.get(id))).toEqual([false, false, false])
  })
})

describe('Tag and Quote from the right-click menu', () => {
  beforeEach(() => appSays(CASE_A))

  it('tags the page with the selected text, and says how it ended', async () => {
    await clickMenu({ menuItemId: TAG, selectionText: 'Acme Holdings' }, TAB)
    expect(applyTagToUrl).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ caseId: 'case-a', url: TAB.url })
    )
    expect(createNoteOnUrl).not.toHaveBeenCalled()
    expect(tabMessages[0]).toEqual({
      type: 'SHOW_CAPTURE_TOAST',
      status: 'capturing',
      message: 'Tagging page...'
    })
    expect(toasts()[0]).toEqual(['capturing', 'Tagging page...'])
    expect(toasts().at(-1)![0]).toBe('success')
  })

  it("keeps the page's line breaks in a Quote, read from the frame of the click", async () => {
    readSelection = () => 'Acme Holdings Ltd\n12 Harbour Road'
    await clickMenu(
      { menuItemId: QUOTE, selectionText: 'Acme Holdings Ltd 12 Harbour Road', frameId: 7 },
      TAB
    )
    expect(scripts[0].target).toEqual({ tabId: TAB.id, frameIds: [7] })
    expect(JSON.stringify(vi.mocked(createNoteOnUrl).mock.calls)).toContain(
      'Acme Holdings Ltd\\n12 Harbour Road'
    )
    expect(applyTagToUrl).not.toHaveBeenCalled()
    expect(toasts()[0]).toEqual(['capturing', 'Saving quote...'])
    expect(toasts().at(-1)![0]).toBe('success')
  })

  it.each([
    ['the selection changed since the click', () => 'Something else'],
    ['nothing is selected any more', () => undefined],
    [
      'the frame lets no script run',
      () => {
        throw new Error('Cannot access contents of the page')
      }
    ]
  ])('quotes the text of the click when %s', async (_when, read) => {
    readSelection = read
    await clickMenu({ menuItemId: QUOTE, selectionText: 'Acme Holdings Ltd' }, TAB)
    const sent = JSON.stringify(vi.mocked(createNoteOnUrl).mock.calls)
    expect(sent).toContain('Acme Holdings Ltd')
    expect(sent).not.toContain('Something else')
  })

  it.each([
    ['too short', 'ab'],
    ['too long', 'a'.repeat(161)],
    ['only punctuation', '...'],
    ['missing', undefined]
  ])('attaches nothing when the text is %s, and says what it takes', async (_why, text) => {
    await clickMenu({ menuItemId: TAG, selectionText: text }, TAB)
    await clickMenu({ menuItemId: QUOTE, selectionText: text }, TAB)
    expect(applyTagToUrl).not.toHaveBeenCalled()
    expect(createNoteOnUrl).not.toHaveBeenCalled()
    const refusal = ['error', 'Nothing attached: select 3 to 160 characters, not only punctuation.']
    expect(toasts()).toEqual([refusal, refusal])
  })

  it('says why when the app has no active Case at the click', async () => {
    vi.mocked(getStatus).mockResolvedValue(NO_CASE)
    await clickMenu({ menuItemId: TAG, selectionText: 'Acme Holdings' }, TAB)
    expect(applyTagToUrl).not.toHaveBeenCalled()
    expect(toasts().at(-1)).toEqual(['error', 'Not connected to Birdbrain with an active case'])
  })
})
