// Known-answer test for #2377. The background captures only on a click: a page
// load never sends a capture, whatever auto-capture mode /api/status reports,
// and a stopped session resets the worker's count and selectors. Both answers
// are fixed here so the removal of the unused auto-capture code can be shown
// to change neither.
import { describe, it, expect, vi, beforeAll } from 'vitest'
import type { ActiveSelectorsResult, CaptureServerStatus, SelectorMatchInfo } from '@shared/schemas'

vi.mock('@extension/utils/api', () => ({
  getStatus: vi.fn(),
  getActiveSelectors: vi.fn(),
  sendMhtmlCapture: vi.fn(),
  createSelector: vi.fn()
}))

import { getStatus, getActiveSelectors, sendMhtmlCapture } from '@extension/utils/api'

type SendResponse = (response?: unknown) => void
type Listener = (message: unknown, sender: unknown, sendResponse: SendResponse) => unknown
type UpdatedListener = (
  tabId: number,
  changeInfo: { status?: string },
  tab: { id: number; url: string }
) => void

interface WorkerState {
  sessionActive: boolean
  captureCount: number
  activeSelectorCount: number
  activeCaseCount: number
}

const EXTENSION_ID = 'birdbrain-test'
const TAB_ID = 7
const OTHER_TAB_ID = 8
const TAB_URL = 'https://acme.example.test/dossier'

const runtimeListeners: Listener[] = []
const updatedListeners: UpdatedListener[] = []
const tabMessages: Array<{ tabId: number; type: string }> = []
const saveAsMHTML = vi.fn()
const captureVisibleTab = vi.fn()

const SELECTOR_GROUPS: ActiveSelectorsResult = [
  {
    caseId: 'case-a',
    caseName: 'Case A',
    selectors: [
      {
        id: 'sel-1',
        caseId: 'case-a',
        pattern: 'acme',
        isRegex: false,
        enabled: true,
        createdAt: '2026-09-01T00:00:00.000Z'
      }
    ]
  }
]

const MATCHES: SelectorMatchInfo[] = [
  {
    selectorId: 'sel-1',
    caseId: 'case-a',
    caseName: 'Case A',
    pattern: 'acme',
    matchText: 'acme',
    context: 'context',
    index: 0
  }
]

// The mode the removed code would have captured under.
const STATUS: CaptureServerStatus = {
  running: true,
  paired: true,
  protocol: 1,
  activeCase: { id: 'case-a', name: 'Case A' },
  sessionActive: true,
  captureCount: 4,
  autoCaptureMode: 'auto',
  cases: [{ id: 'case-a', name: 'Case A' }],
  ignoredUrlPatterns: [],
  captureScreenshots: true,
  dedupeWindowSeconds: 60,
  theme: 'dark'
}

function tabFor(tabId: number): { id: number; url: string; title: string; active: boolean } {
  return { id: tabId, url: TAB_URL, title: 'Dossier', active: tabId === TAB_ID }
}

async function flush(turns = 5): Promise<void> {
  for (let i = 0; i < turns; i++) {
    await new Promise((resolve) => setTimeout(resolve, 0))
  }
}

async function ask<T>(message: unknown): Promise<T | undefined> {
  let captured: T | undefined
  for (const listener of runtimeListeners) {
    listener(message, { id: EXTENSION_ID }, (response?: unknown) => {
      if (response !== undefined) captured = response as T
    })
  }
  await flush()
  return captured
}

beforeAll(async () => {
  vi.mocked(getStatus).mockResolvedValue(STATUS)
  vi.mocked(getActiveSelectors).mockResolvedValue(SELECTOR_GROUPS)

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
      onUpdated: { addListener: (fn: UpdatedListener) => updatedListeners.push(fn) },
      query: (_query: unknown, callback: (tabs: unknown[]) => void) =>
        callback([tabFor(TAB_ID), tabFor(OTHER_TAB_ID)]),
      get: (tabId: number, callback?: (tab: ReturnType<typeof tabFor>) => void) => {
        if (callback) {
          callback(tabFor(tabId))
          return undefined
        }
        return Promise.resolve(tabFor(tabId))
      },
      captureVisibleTab,
      sendMessage: (tabId: number, message: { type: string }) => {
        tabMessages.push({ tabId, type: message.type })
        return Promise.resolve(message.type === 'CHECK_SELECTORS' ? MATCHES : undefined)
      }
    },
    pageCapture: { saveAsMHTML },
    scripting: { executeScript: () => Promise.resolve([{ result: '' }]) },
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
    // With the bar off, GET_STATE answers from the worker's own copy, which these tests read.
    storage: { local: { get: () => Promise.resolve({ birdbrainSelectionBar: 'off' }) } },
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

describe('the background captures nothing without a click (#2377)', () => {
  it('scans a loaded page for selectors and sends no capture in auto mode', async () => {
    tabMessages.length = 0

    for (const listener of updatedListeners) {
      listener(TAB_ID, { status: 'complete' }, { id: TAB_ID, url: TAB_URL })
    }
    await flush()

    expect(tabMessages).toEqual([{ tabId: TAB_ID, type: 'CHECK_SELECTORS' }])
    expect(sendMhtmlCapture).not.toHaveBeenCalled()
    expect(saveAsMHTML).not.toHaveBeenCalled()
    expect(captureVisibleTab).not.toHaveBeenCalled()

    const state = await ask<WorkerState>({ type: 'GET_STATE' })
    expect(state).toMatchObject({
      sessionActive: true,
      captureCount: 4,
      activeSelectorCount: 1,
      activeCaseCount: 1
    })
  })

  it('resets the count and selectors and clears highlights when the session stops', async () => {
    tabMessages.length = 0

    await ask({ type: 'SESSION_STOPPED' })

    expect(tabMessages).toEqual([
      { tabId: TAB_ID, type: 'CLEAR_HIGHLIGHTS' },
      { tabId: OTHER_TAB_ID, type: 'CLEAR_HIGHLIGHTS' }
    ])
    const state = await ask<WorkerState>({ type: 'GET_STATE' })
    expect(state).toMatchObject({ captureCount: 0, activeSelectorCount: 0, activeCaseCount: 0 })
  })
})
