// The worker in a browser the app launched (#2951): the app pairs it by a call, takes every
// Capture there, and has it clear each page before one. Everything else the worker does is as in
// any browser, so the other suites cover it.
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import type {
  CaptureServerStatus,
  CaptureServerUnpairedStatus,
  ExtensionTagApplyResult
} from '@shared/schemas'
import type { LaunchedCompanionCalls } from '@shared/launchedCompanion'

vi.mock('@extension/utils/api', () => ({
  getStatus: vi.fn(),
  getActiveSelectors: vi.fn(async () => []),
  sendMhtmlCapture: vi.fn(),
  captureLaunchedTab: vi.fn(),
  createSelector: vi.fn(),
  lookupCaptureByUrl: vi.fn(),
  applyTagToUrl: vi.fn(),
  createNoteOnUrl: vi.fn(),
  getCaptureCard: vi.fn()
}))
vi.mock('@extension/utils/pairing', () => ({ storePairing: vi.fn(async () => {}) }))

import {
  applyTagToUrl,
  captureLaunchedTab,
  createNoteOnUrl,
  getCaptureCard,
  getStatus,
  lookupCaptureByUrl,
  sendMhtmlCapture
} from '@extension/utils/api'
import { storePairing } from '@extension/utils/pairing'

const EXTENSION_ID = 'birdbrain-test'
const TAB = { id: 1, url: 'https://example.test/page', title: 'Example', active: true, windowId: 1 }
const TARGET = 'TARGET-1'
const PAIRING = {
  pairingId: 'pairing-1',
  secret: 'secret',
  pairedAt: '2026-12-31T00:00:00.000Z',
  launched: true as const
}
const LAUNCHED: CaptureServerStatus = {
  running: true,
  paired: true,
  protocol: 1,
  launchedBrowser: true,
  activeCase: { id: 'case-a', name: 'Case A' },
  sessionActive: true,
  captureCount: 0,
  autoCaptureMode: 'notify',
  cases: [{ id: 'case-a', name: 'Case A' }],
  ignoredUrlPatterns: [],
  captureScreenshots: true,
  dedupeWindowSeconds: 60,
  theme: 'dark'
}
const NOT_PAIRED: CaptureServerUnpairedStatus = {
  running: true,
  paired: false,
  protocol: 1,
  theme: 'dark'
}
const STORED = { captureId: 'cap-1', url: TAB.url, title: 'Example' }

type Listener = (message: unknown, sender: unknown, sendResponse: (r?: unknown) => void) => unknown
type Sent = { type: string; status?: string; message?: string }

const listeners: Listener[] = []
let installed: () => void = () => {}
const menu: string[] = []
const items = new Map<string, boolean | undefined>()
// What the page was told, in order.
let page: Sent[] = []
// What `chrome.scripting.executeScript` does with each script in turn; a page takes the rest.
let scripts: Array<() => unknown> = []
let prepared: { ok: boolean } = { ok: true }
let targets: Array<{ id: string; type: string; tabId?: number }>

const calls = (): LaunchedCompanionCalls =>
  (globalThis as unknown as { birdbrainLaunched: LaunchedCompanionCalls }).birdbrainLaunched

const ask = (message: object): Promise<unknown> =>
  new Promise((resolve) => {
    for (const listener of listeners) listener(message, { id: EXTENSION_ID, tab: TAB }, resolve)
  })

const types = (): string[] => page.map(({ type }) => type)

beforeAll(async () => {
  vi.spyOn(console, 'warn').mockImplementation(() => {})
  vi.spyOn(console, 'error').mockImplementation(() => {})
  vi.mocked(getStatus).mockResolvedValue(NOT_PAIRED)
  const ignore = { addListener: () => {} }
  vi.stubGlobal('chrome', {
    runtime: {
      id: EXTENSION_ID,
      getManifest: () => ({ version: '0.0.0-test' }),
      onMessage: { addListener: (listener: Listener) => listeners.push(listener) },
      onInstalled: { addListener: (listener: () => void) => (installed = listener) }
    },
    webRequest: { onHeadersReceived: ignore, onBeforeRequest: ignore },
    debugger: { getTargets: async () => targets },
    tabs: {
      onRemoved: ignore,
      onActivated: ignore,
      onUpdated: ignore,
      query: (_query: unknown, callback: (tabs: unknown[]) => void) => callback([]),
      get: (_tabId: number, callback?: (tab: unknown) => void) =>
        callback ? callback(TAB) : Promise.resolve(TAB),
      sendMessage: async (_tabId: number, message: Sent) => {
        page.push(message)
        if (message.type === 'PREPARE_FOR_CAPTURE') return prepared
        return message.type === 'CHECK_SELECTORS' ? [] : undefined
      }
    },
    scripting: { executeScript: async () => scripts.shift()?.() ?? [{ result: undefined }] },
    action: {
      setIcon: async () => {},
      setBadgeText: () => {},
      setBadgeBackgroundColor: () => {},
      setTitle: () => {}
    },
    contextMenus: {
      removeAll: (done: () => void) => {
        menu.push('removeAll')
        items.clear()
        done()
      },
      create: ({ id, enabled }: { id: string; enabled?: boolean }) => {
        menu.push(id)
        items.set(id, enabled)
      },
      update: async (id: string, { enabled }: { enabled: boolean }) => {
        if (!items.has(id)) throw new Error(`Cannot find menu item with id ${id}`)
        items.set(id, enabled)
      },
      onClicked: ignore
    },
    alarms: {
      get: (_name: string, callback: (alarm?: unknown) => void) => callback(undefined),
      create: () => {},
      onAlarm: ignore
    },
    windows: { WINDOW_ID_NONE: -1 }
  })
  await import('../../extension/src/background')
  await new Promise((resolve) => setTimeout(resolve, 0))
})

beforeEach(async () => {
  targets = [
    { id: 'worker', type: 'worker' },
    { id: TARGET, type: 'page', tabId: TAB.id }
  ]
  vi.mocked(getStatus).mockResolvedValue(LAUNCHED)
  vi.mocked(captureLaunchedTab).mockResolvedValue(STORED)
  vi.mocked(getCaptureCard).mockRejectedValue(new Error('metadata unavailable'))
  vi.mocked(lookupCaptureByUrl).mockResolvedValue({
    found: false,
    canonicalUrl: TAB.url,
    capture: null
  })
  await calls().pair(PAIRING)
  page = []
  scripts = []
  prepared = { ok: true }
})

afterEach(() => {
  // Neither this worker's own archive nor its upload has a place here.
  expect(sendMhtmlCapture).not.toHaveBeenCalled()
  vi.clearAllMocks()
})

describe('pairing by the app', () => {
  it('stores what the app hands it, and turns the menu on, whichever comes first', async () => {
    expect(storePairing).toHaveBeenCalledWith(PAIRING)
    installed()
    // A Persona's profile keeps the items of its last launch.
    await vi.waitFor(() => expect(items.get('birdbrain-create-selector')).toBe(true))
    expect(menu[0]).toBe('removeAll')
    expect(items.get('birdbrain-parent')).toBe(true)
  })

  it('rejects when the app does not know the pairing, so the app hears of it', async () => {
    vi.mocked(getStatus).mockResolvedValue(NOT_PAIRED)
    await expect(calls().pair(PAIRING)).rejects.toThrow('did not answer this pairing')
  })
})

describe('clearing a page for the app', () => {
  it('has the page cleared before it answers, and gives it back at the release', async () => {
    await calls().clear(TARGET)
    expect(types()).toEqual(['PREPARE_FOR_CAPTURE'])
    await calls().release(TARGET)
    await vi.waitFor(() => expect(types()).toContain('RELEASE_CAPTURE_UI'))
  })

  it('keeps a page clear when a second Capture follows before the first is let go', async () => {
    await calls().clear(TARGET)
    await calls().clear(TARGET)
    expect(types().filter((type) => type === 'PREPARE_FOR_CAPTURE')).toHaveLength(2)
    expect(types().at(-1)).toBe('PREPARE_FOR_CAPTURE')
    await calls().release(TARGET)
  })

  const refuses = (): never => {
    throw new Error('Cannot access contents of the page')
  }

  it('rejects when it could not clear a page that it can draw on', async () => {
    prepared = { ok: false }
    scripts = [refuses]
    await expect(calls().clear(TARGET)).rejects.toThrow()
  })

  it('answers for a page the browser lets no extension script, where it can draw nothing', async () => {
    prepared = { ok: false }
    scripts = [refuses, refuses]
    await expect(calls().clear(TARGET)).resolves.toBeUndefined()
    expect(scripts).toEqual([])
    await calls().release(TARGET)
  })

  it('rejects for a target that is no tab, and ignores a release it never cleared', async () => {
    await expect(calls().clear('worker')).rejects.toThrow('No tab has this debugging target')
    await calls().release('unknown')
    expect(types()).toEqual([])
  })
})

describe('a Capture asked for in the launched browser', () => {
  const capture = (scrolling = false) =>
    ask({ type: 'MANUAL_CAPTURE', tabId: TAB.id, caseId: 'case-a', scrolling })
  const outcome = () =>
    vi.waitFor(() => {
      const last = page.filter(({ type }) => type === 'UPDATE_CAPTURE_TOAST').at(-1)
      expect(last?.status).toMatch(/success|error/)
      return last
    })

  it('is taken by the app, by the tab the browser knows', async () => {
    await capture()
    expect(await outcome()).toMatchObject({ status: 'success', message: 'Captured' })
    expect(captureLaunchedTab).toHaveBeenCalledExactlyOnceWith({
      caseId: 'case-a',
      targetId: TARGET,
      scrollToLoad: false
    })
  })

  it("shows the app's own words when it refused", async () => {
    vi.mocked(captureLaunchedTab).mockRejectedValue({
      status: 409,
      detail: 'This tab is not visible.'
    })
    await capture()
    expect(await outcome()).toMatchObject({
      status: 'error',
      message: 'Not captured: This tab is not visible.'
    })
  })

  it('says so when the browser gives the tab no target', async () => {
    targets = []
    await capture()
    expect(await outcome()).toMatchObject({ status: 'error' })
    expect(captureLaunchedTab).not.toHaveBeenCalled()
  })
})

describe('Tag and Quote on a page the Case holds no Capture of', () => {
  const tag = () => ask({ type: 'SELECTION_ACTION', action: 'tag', text: 'evil@example.com' })

  it('attach to the Capture the app takes, and send no archive', async () => {
    vi.mocked(applyTagToUrl).mockResolvedValue({
      status: 'ok',
      captureId: 'cap-1',
      captured: false,
      tag: { id: 'tag-1', name: 'evil-example-com' }
    } as ExtensionTagApplyResult)
    expect(await tag()).toMatchObject({ ok: true, captured: true })
    expect(captureLaunchedTab).toHaveBeenCalledExactlyOnceWith({
      caseId: 'case-a',
      targetId: TARGET,
      scrollToLoad: false
    })
    expect(vi.mocked(applyTagToUrl).mock.calls[0][0]).not.toHaveProperty('mhtml')

    vi.mocked(createNoteOnUrl).mockResolvedValue({
      status: 'ok',
      captureId: 'cap-1',
      captured: false,
      note: { id: 'note-1' }
    } as never)
    expect(
      await ask({ type: 'SELECTION_ACTION', action: 'quote', text: 'words', rawText: 'words' })
    ).toMatchObject({
      ok: true,
      captured: true
    })
    expect(createNoteOnUrl).toHaveBeenCalledTimes(1)
  })

  it('attach nothing when the app captured another page', async () => {
    vi.mocked(captureLaunchedTab).mockResolvedValue({
      ...STORED,
      url: 'https://example.test/next'
    })
    expect(await tag()).toMatchObject({
      ok: false,
      error: expect.stringContaining('Nothing attached: the page navigated first.')
    })
    expect(applyTagToUrl).not.toHaveBeenCalled()
  })

  it('say that the page was captured when attaching to it then failed', async () => {
    vi.mocked(applyTagToUrl).mockRejectedValue({ status: 500, detail: 'Failed to apply tag' })
    expect(await tag()).toMatchObject({ ok: false, captureId: 'cap-1' })
  })
})
