// #2516. The worker keeps a copy of the app's Active Case that the 30 s status
// alarm refreshes, and nothing tells it about a switch made in the app. Every
// click that files something into a Case (the right-click Capture and Selector
// items, and the selection bar's Tag, Quote and Selector buttons) asks the app
// again at the click, and is refused with a reason when the app cannot name one.
//
// Each test switches the app's status without running the alarm, so the
// worker's copy still names Case A when the click lands.
import { describe, it, expect, vi, beforeAll, beforeEach, afterEach } from 'vitest'
import type {
  ActiveSelectorsResult,
  CaptureServerStatus,
  CaptureServerUnpairedStatus,
  CaptureUploadResult,
  ExtensionNoteCreateResult,
  ExtensionTagApplyResult,
  UrlLookupResult
} from '@shared/schemas'
import type { SelectionActionResponse } from '@extension/messages'
import { NO_OPERATOR_NAME } from '@shared/constants'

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
type MenuListener = (
  info: { menuItemId: string; selectionText?: string },
  tab: typeof TAB
) => Promise<void>

const EXTENSION_ID = 'birdbrain-test'
const TAB = { id: 1, url: 'https://example.test/page', title: 'Example', active: true, windowId: 1 }
const CAPTURE_FULL_PAGE = { menuItemId: 'birdbrain-capture-full-page' }
const CREATE_SELECTOR = {
  menuItemId: 'birdbrain-create-selector',
  selectionText: 'evil@example.com'
}

const runtimeListeners: Listener[] = []
const menusEnabled: Record<string, boolean> = {}
let menuListener: MenuListener | undefined
// Every message the worker sends a tab, toasts included.
const tabMessages: Array<{ type: string; status?: string; message?: string }> = []

function status(overrides: Partial<CaptureServerStatus> = {}): CaptureServerStatus {
  return {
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
    theme: 'dark',
    ...overrides
  }
}

const CASE_A = status()
const CASE_B = status({ activeCase: { id: 'case-b', name: 'Case B' } })
const NO_CASE = status({ activeCase: null })
const NOT_PAIRED: CaptureServerUnpairedStatus = {
  running: true,
  paired: false,
  protocol: 1,
  theme: 'dark'
}

const UPLOAD_RESULT = {
  captureId: 'cap-manual',
  hash: 'deadbeef',
  status: 'ok',
  source: 'manual',
  screenshotStatus: 'saved'
} as unknown as CaptureUploadResult

const LOOKUP_HIT: UrlLookupResult = {
  found: true,
  canonicalUrl: TAB.url,
  capture: { id: 'cap-1', url: TAB.url, title: 'Example', timestamp: '2026-12-01T00:00:00.000Z' }
}

const TAG_RESULT: ExtensionTagApplyResult = {
  status: 'ok',
  captureId: 'cap-1',
  captured: false,
  screenshotStatus: 'none',
  tag: { id: 'tag-1', name: 'evil-example-com' }
}

const NOTE_RESULT = {
  status: 'ok',
  captureId: 'cap-1',
  captured: false,
  screenshotStatus: 'none',
  note: { id: 'note-1', caseId: 'case-b', title: 'Quote - Example' }
} as unknown as ExtensionNoteCreateResult

async function flush(turns = 8): Promise<void> {
  for (let i = 0; i < turns; i++) await new Promise((resolve) => setTimeout(resolve, 0))
}

function selectionAction(action: string, text = 'evil@example.com'): Promise<unknown> {
  return new Promise((resolve) => {
    for (const listener of runtimeListeners) {
      listener(
        { type: 'SELECTION_ACTION', action, text, rawText: text },
        { id: EXTENSION_ID, tab: TAB },
        resolve
      )
    }
  })
}

// What the app answers from here on; the worker's copy changes only when it asks.
type Answer = CaptureServerStatus | CaptureServerUnpairedStatus | Error
function appAnswers(answer: Answer): void {
  if (answer instanceof Error) vi.mocked(getStatus).mockRejectedValue(answer)
  else vi.mocked(getStatus).mockResolvedValue(answer)
}

// Sets the worker's copy from one status check, as the alarm would.
async function poll(answer: Answer): Promise<void> {
  appAnswers(answer)
  await new Promise((resolve) => {
    for (const listener of runtimeListeners) {
      listener({ type: 'CASE_ACTIVATED' }, { id: EXTENSION_ID }, resolve)
    }
  })
}

const pollCaseA = () => poll(CASE_A)

const toasts = () =>
  tabMessages.filter((m) => m.type === 'UPDATE_CAPTURE_TOAST').map((m) => [m.status, m.message])

beforeAll(async () => {
  // The worker's first check, at import, never answers: the state of a worker
  // Chrome has just started for a click.
  vi.mocked(getStatus).mockReturnValueOnce(new Promise(() => undefined))
  vi.mocked(getActiveSelectors).mockResolvedValue([] as ActiveSelectorsResult)
  vi.mocked(getCaptureCard).mockRejectedValue(new Error('metadata unavailable'))
  vi.mocked(sendMhtmlCapture).mockResolvedValue(UPLOAD_RESULT)
  vi.mocked(lookupCaptureByUrl).mockResolvedValue(LOOKUP_HIT)
  vi.mocked(applyTagToUrl).mockResolvedValue(TAG_RESULT)
  vi.mocked(createNoteOnUrl).mockResolvedValue(NOTE_RESULT)
  vi.spyOn(console, 'warn').mockImplementation(() => {})
  vi.spyOn(console, 'error').mockImplementation(() => {})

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
      onUpdated: { addListener: () => {}, removeListener: () => {} },
      query: (_query: unknown, callback: (tabs: unknown[]) => void) => callback([]),
      get: (_tabId: unknown, callback?: (tab: unknown) => void) => {
        if (callback) return callback(TAB)
        return Promise.resolve(TAB)
      },
      sendMessage: (_tabId: number, message: { type: string }) => {
        tabMessages.push(message)
        if (message.type === 'PREPARE_FOR_CAPTURE') return Promise.resolve({ ok: true })
        return Promise.resolve(undefined)
      }
    },
    pageCapture: {
      saveAsMHTML: (_details: unknown, callback: (blob?: Blob) => void) =>
        callback(new Blob(['mhtml']))
    },
    scripting: { executeScript: () => Promise.resolve([{ result: 'page text' }]) },
    action: {
      setIcon: () => Promise.resolve(),
      setBadgeText: () => {},
      setBadgeBackgroundColor: () => {},
      setTitle: () => {}
    },
    contextMenus: {
      create: () => {},
      update: (id: string, { enabled }: { enabled: boolean }) => {
        menusEnabled[id] = enabled
        return Promise.resolve()
      },
      onClicked: { addListener: (fn: MenuListener) => (menuListener = fn) }
    },
    alarms: {
      get: (_name: string, callback: (alarm?: unknown) => void) => callback(undefined),
      create: () => {},
      onAlarm: { addListener: () => {} }
    },
    windows: { WINDOW_ID_NONE: -1 }
  })

  await import('../../extension/src/background')
  await flush()
})

beforeEach(() => {
  tabMessages.length = 0
  vi.mocked(sendMhtmlCapture).mockClear()
  vi.mocked(createSelector).mockClear()
  vi.mocked(lookupCaptureByUrl).mockClear()
  vi.mocked(applyTagToUrl).mockClear()
  vi.mocked(createNoteOnUrl).mockClear()
})

describe('a worker that has not heard from the app yet', () => {
  it('captures from the right-click menu into the Case the app names at the click', async () => {
    appAnswers(CASE_B)
    await menuListener?.(CAPTURE_FULL_PAGE, TAB)
    await flush()

    expect(vi.mocked(sendMhtmlCapture)).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ caseId: 'case-b', url: TAB.url })
    )
  })
})

describe('a worker whose copy names no Case (#2516)', () => {
  const copies = [
    { copy: 'says the app is not running', answer: new TypeError('Failed to fetch') },
    { copy: 'has no Active Case', answer: NO_CASE },
    { copy: 'says this browser is not paired', answer: NOT_PAIRED }
  ]

  it.each(copies)(
    'creates a right-click Selector in the Case the app names when its copy $copy',
    async ({ answer }) => {
      await poll(answer)
      appAnswers(CASE_B)
      await menuListener?.(CREATE_SELECTOR, TAB)

      expect(vi.mocked(createSelector)).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ caseId: 'case-b', pattern: 'evil@example.com' })
      )
    }
  )

  it.each(copies)(
    'creates a selection bar Selector in the Case the app names when its copy $copy',
    async ({ answer }) => {
      await poll(answer)
      appAnswers(CASE_B)
      const response = (await selectionAction('selector')) as SelectionActionResponse

      expect(response).toMatchObject({ ok: true, detail: 'Selector created' })
      expect(vi.mocked(createSelector)).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ caseId: 'case-b' })
      )
    }
  )
})

describe('the right-click Capture after a switch in the app (#2516)', () => {
  beforeEach(pollCaseA)

  it('goes to the Case the app switched to', async () => {
    appAnswers(CASE_B)
    await menuListener?.(CAPTURE_FULL_PAGE, TAB)
    await flush()

    expect(vi.mocked(sendMhtmlCapture)).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ caseId: 'case-b' })
    )
  })

  it('takes nothing and says why when the app does not answer', async () => {
    appAnswers(new TypeError('Failed to fetch'))
    await menuListener?.(CAPTURE_FULL_PAGE, TAB)
    await flush()

    expect(vi.mocked(sendMhtmlCapture)).not.toHaveBeenCalled()
    expect(tabMessages.map((m) => m.type)).not.toContain('PREPARE_FOR_CAPTURE')
    expect(toasts()).toEqual([['error', 'Not captured — Birdbrain did not answer']])
  })

  it('takes nothing and says why when the app has no Active Case', async () => {
    appAnswers(NO_CASE)
    await menuListener?.(CAPTURE_FULL_PAGE, TAB)
    await flush()

    expect(vi.mocked(sendMhtmlCapture)).not.toHaveBeenCalled()
    expect(toasts()).toEqual([['error', 'Not captured — no case is active in Birdbrain']])
  })

  it("applies the new Case's ignore rules", async () => {
    appAnswers({ ...CASE_B, effectiveIgnoredUrlPatterns: ['example.test'] })
    await menuListener?.(CAPTURE_FULL_PAGE, TAB)
    await flush()

    expect(vi.mocked(sendMhtmlCapture)).not.toHaveBeenCalled()
    expect(tabMessages.map((m) => m.type)).not.toContain('PREPARE_FOR_CAPTURE')
    expect(toasts()).toEqual([])
  })

  describe('when the app takes too long', () => {
    afterEach(() => {
      vi.useRealTimers()
    })

    it('gives up after 10 s, takes nothing and says why', async () => {
      vi.mocked(getStatus).mockReturnValue(new Promise(() => undefined))
      vi.useFakeTimers()
      const clicked = menuListener?.(CAPTURE_FULL_PAGE, TAB)

      await vi.advanceTimersByTimeAsync(9_999)
      expect(toasts()).toEqual([])
      await vi.advanceTimersByTimeAsync(1)
      await clicked

      expect(vi.mocked(sendMhtmlCapture)).not.toHaveBeenCalled()
      expect(toasts()).toEqual([['error', 'Not captured — Birdbrain did not answer']])
    })

    it('captures into the Case the status named when only the selector list is late', async () => {
      appAnswers(CASE_B)
      vi.mocked(getActiveSelectors).mockReturnValueOnce(new Promise(() => undefined))
      vi.useFakeTimers()
      const clicked = menuListener?.(CAPTURE_FULL_PAGE, TAB)

      await vi.advanceTimersByTimeAsync(9_999)
      expect(vi.mocked(sendMhtmlCapture)).not.toHaveBeenCalled()
      await vi.advanceTimersByTimeAsync(1)
      await clicked
      vi.useRealTimers()
      await flush()

      expect(vi.mocked(sendMhtmlCapture)).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ caseId: 'case-b' })
      )
      expect(toasts().filter(([state]) => state === 'error')).toEqual([])
    })
  })
})

describe('the right-click Selector after a switch in the app (#2516)', () => {
  beforeEach(pollCaseA)

  it('goes to the Case the app switched to', async () => {
    appAnswers(CASE_B)
    await menuListener?.(CREATE_SELECTOR, TAB)

    expect(vi.mocked(createSelector)).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ caseId: 'case-b', pattern: 'evil@example.com' })
    )
  })

  it.each([
    {
      state: 'does not answer',
      answer: new TypeError('Failed to fetch'),
      why: 'Birdbrain did not answer'
    },
    { state: 'has no Active Case', answer: NO_CASE, why: 'no case is active in Birdbrain' },
    {
      state: 'does not know this browser',
      answer: NOT_PAIRED,
      why: 'this browser is not paired with Birdbrain'
    }
  ])('creates nothing and says why when the app $state', async ({ answer, why }) => {
    appAnswers(answer)
    await menuListener?.(CREATE_SELECTOR, TAB)

    expect(vi.mocked(createSelector)).not.toHaveBeenCalled()
    expect(toasts()).toEqual([
      ['capturing', 'Creating selector...'],
      ['error', `Selector not created — ${why}`]
    ])
  })
})

describe('the selection bar after a switch in the app (#2516)', () => {
  beforeEach(pollCaseA)

  it('creates a Selector in the Case the app switched to', async () => {
    appAnswers(CASE_B)
    const response = (await selectionAction('selector')) as SelectionActionResponse

    expect(response).toMatchObject({ ok: true, detail: 'Selector created' })
    expect(vi.mocked(createSelector)).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ caseId: 'case-b' })
    )
  })

  it('tags the page in the Case the app switched to', async () => {
    appAnswers(CASE_B)
    const response = (await selectionAction('tag')) as SelectionActionResponse

    expect(response).toMatchObject({ ok: true })
    expect(vi.mocked(lookupCaptureByUrl)).toHaveBeenCalledExactlyOnceWith({
      caseId: 'case-b',
      url: TAB.url
    })
    expect(vi.mocked(applyTagToUrl).mock.calls[0][0]).toMatchObject({ caseId: 'case-b' })
  })

  it('saves a Quote in the Case the app switched to', async () => {
    appAnswers(CASE_B)
    const response = (await selectionAction(
      'quote',
      'The quoted passage.'
    )) as SelectionActionResponse

    expect(response).toMatchObject({ ok: true })
    expect(vi.mocked(createNoteOnUrl).mock.calls[0][0]).toMatchObject({ caseId: 'case-b' })
  })

  it.each(['selector', 'tag', 'quote'])(
    'does nothing for %s and says why when the app does not answer',
    async (action) => {
      appAnswers(new TypeError('Failed to fetch'))
      const response = (await selectionAction(action)) as SelectionActionResponse

      expect(response).toEqual({ ok: false, error: 'Birdbrain did not answer; nothing was done' })
      expect(vi.mocked(createSelector)).not.toHaveBeenCalled()
      expect(vi.mocked(lookupCaptureByUrl)).not.toHaveBeenCalled()
    }
  )

  it('does nothing and says why when the app has no Active Case', async () => {
    appAnswers(NO_CASE)
    const response = (await selectionAction('tag')) as SelectionActionResponse

    expect(response).toEqual({ ok: false, error: 'Not connected to Birdbrain with an active case' })
    expect(vi.mocked(lookupCaptureByUrl)).not.toHaveBeenCalled()
  })
})

// #2379: the app is running, and it takes nothing from a browser it does not know.
describe('a browser that is not paired', () => {
  beforeEach(pollCaseA)

  it('turns the menu items off and forgets the Case until it is paired', async () => {
    const state = () =>
      new Promise((resolve) => {
        for (const listener of runtimeListeners) {
          listener({ type: 'GET_STATE' }, { id: EXTENSION_ID }, resolve)
        }
      })
    expect(new Set(Object.values(menusEnabled))).toEqual(new Set([true]))
    await poll(NOT_PAIRED)
    expect(new Set(Object.values(menusEnabled))).toEqual(new Set([false]))
    expect(await state()).toMatchObject({
      connected: false,
      sessionActive: false,
      activeCaseId: null,
      availableCases: []
    })

    await pollCaseA()
    expect(new Set(Object.values(menusEnabled))).toEqual(new Set([true]))
  })

  it('does nothing from the selection bar and says why', async () => {
    appAnswers(NOT_PAIRED)
    expect(await selectionAction('tag')).toEqual({
      ok: false,
      error: 'This browser is not paired with Birdbrain; nothing was done'
    })
    expect(vi.mocked(lookupCaptureByUrl)).not.toHaveBeenCalled()
  })
})

// D4 (#2379): an app of another version answers this copy of the Companion nothing.
describe('when the app speaks another version', () => {
  const MISMATCHED = { ...NOT_PAIRED, protocol: 2 }

  it('captures nothing, creates no Selector, and asks for a reload', async () => {
    appAnswers(MISMATCHED)
    await menuListener?.(CAPTURE_FULL_PAGE, TAB)
    await menuListener?.(CREATE_SELECTOR, TAB)
    expect(vi.mocked(sendMhtmlCapture)).not.toHaveBeenCalled()
    expect(vi.mocked(createSelector)).not.toHaveBeenCalled()
    const errors = tabMessages.filter(({ status }) => status === 'error')
    expect(errors).toHaveLength(2)
    for (const { message } of errors) {
      expect(message).toContain(
        "the Companion's version does not match Birdbrain. " +
          'Reload Birdbrain Capture at chrome://extensions'
      )
    }
    expect(new Set(Object.values(menusEnabled))).toEqual(new Set([false]))
  })

  it('does nothing from the selection bar and says the same', async () => {
    appAnswers(MISMATCHED)
    expect(await selectionAction('tag')).toEqual({
      ok: false,
      error:
        "Nothing was done: the Companion's version does not match Birdbrain. " +
        'Reload Birdbrain Capture at chrome://extensions'
    })
  })
})

describe('the Operator name at the click (#2748)', () => {
  it('honours a name saved after the last status check', async () => {
    await poll({ ...CASE_A, operatorNameSaved: false })
    appAnswers({ ...CASE_A, operatorNameSaved: true })
    await menuListener?.(CAPTURE_FULL_PAGE, TAB)
    await flush()

    expect(vi.mocked(sendMhtmlCapture)).toHaveBeenCalledOnce()
  })

  it('stops for a name removed after the last status check', async () => {
    await poll({ ...CASE_A, operatorNameSaved: true })
    appAnswers({ ...CASE_A, operatorNameSaved: false })
    await menuListener?.(CAPTURE_FULL_PAGE, TAB)
    await flush()

    expect(vi.mocked(sendMhtmlCapture)).not.toHaveBeenCalled()
    expect(toasts()).toEqual([['error', NO_OPERATOR_NAME]])
  })

  it('creates a right-click Selector with no name saved', async () => {
    await poll({ ...CASE_A, operatorNameSaved: false })
    await menuListener?.(CREATE_SELECTOR, TAB)

    expect(vi.mocked(createSelector)).toHaveBeenCalledOnce()
  })
})
