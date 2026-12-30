// The worker's side of a page with no content script (#2890): one that was open before the
// extension was installed, updated or reloaded. The stand-in page below answers messages only while
// the script runs in it, and rejects them with Chrome's own text otherwise.
import { describe, it, expect, vi, beforeAll, beforeEach } from 'vitest'
import type { CaptureServerStatus, CaptureUploadResult } from '@shared/schemas'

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
  getCaptureCard
} from '@extension/utils/api'
import { removeInjectedBirdbrainUi } from '../../extension/src/captureHygiene'

const EXTENSION_ID = 'birdbrain-test'
const TAB = { id: 1, url: 'https://example.test/page', title: 'Example', active: true, windowId: 1 }
const FULL_PAGE = 'data:image/png;base64,ZnVsbC1wYWdl'
const VISIBLE_AREA = 'data:image/png;base64,dmlzaWJsZQ=='
const NO_RECEIVER = 'Could not establish connection. Receiving end does not exist.'

type Message = { type: string; status?: string; message?: string }
type MenuListener = (
  info: { menuItemId: string; selectionText?: string },
  tab: typeof TAB
) => Promise<void>

const page = {
  hasScript: true,
  /** False on a page that Chrome does not let the extension run its script in. */
  takesScript: true,
  /** When set, a start waits on it. */
  holdStart: undefined as Promise<void> | undefined,
  /** What a message is rejected with while the page has no script. */
  rejection: ''
}
/** Everything that reached the page, in order. */
let events: string[] = []
let toasts: Message[] = []
let icon: Record<string, unknown> = {}
let menuListener: MenuListener | undefined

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

const UPLOAD_RESULT: CaptureUploadResult = {
  captureId: 'cap-1',
  hash: 'deadbeef',
  status: 'ok',
  source: 'manual',
  screenshotStatus: 'saved'
}

async function flush(): Promise<void> {
  for (let i = 0; i < 12; i++) await new Promise((resolve) => setTimeout(resolve, 0))
}

async function captureFromMenu(): Promise<void> {
  await menuListener!({ menuItemId: 'birdbrain-capture-full-page' }, TAB)
  await flush()
}

async function storedScreenshot(): Promise<string | undefined> {
  return vi.mocked(sendMhtmlCapture).mock.lastCall?.[0].screenshot?.text()
}

const starts = (): number => events.filter((event) => event === 'run content.js').length

beforeAll(async () => {
  vi.mocked(getCaptureCard).mockRejectedValue(new Error('metadata unavailable'))
  vi.mocked(getStatus).mockResolvedValue(STATUS)
  vi.mocked(getActiveSelectors).mockResolvedValue([])
  vi.mocked(sendMhtmlCapture).mockResolvedValue(UPLOAD_RESULT)
  vi.mocked(createSelector).mockRejectedValue({ status: 404, detail: 'gone' })

  const listenable = { addListener: () => {} }
  const setOnIcon = (details: { tabId?: number; text?: string }): Promise<void> => {
    if (details.tabId === TAB.id) icon = { ...icon, ...details }
    return Promise.resolve()
  }
  vi.stubGlobal('chrome', {
    runtime: {
      id: EXTENSION_ID,
      lastError: undefined,
      getManifest: () => ({ name: 'Birdbrain Capture', version: '0.0.0-test' }),
      onMessage: listenable,
      onInstalled: listenable
    },
    webRequest: { onHeadersReceived: listenable, onBeforeRequest: listenable },
    windows: { WINDOW_ID_NONE: -1 },
    tabs: {
      onRemoved: listenable,
      onActivated: { ...listenable, removeListener: () => {} },
      onUpdated: listenable,
      query: (_query: unknown, callback: (tabs: unknown[]) => void) => callback([]),
      get: () => Promise.resolve(TAB),
      captureVisibleTab: () => Promise.resolve(VISIBLE_AREA),
      sendMessage: async (_tabId: number, message: Message) => {
        if (!page.hasScript) throw new Error(page.rejection)
        events.push(message.type)
        if (message.type === 'PREPARE_FOR_CAPTURE') return { ok: true }
        if (message.type === 'CAPTURE_FULL_PAGE') return { screenshot: FULL_PAGE }
        if (message.type.endsWith('_CAPTURE_TOAST')) toasts.push(message)
        return undefined
      }
    },
    pageCapture: {
      saveAsMHTML: (_details: unknown, callback: (blob: Blob) => void) => {
        events.push('archive')
        callback(new Blob(['mhtml']))
      }
    },
    scripting: {
      executeScript: async (details: { func?: unknown; args?: unknown[]; files?: string[] }) => {
        if (details.func === removeInjectedBirdbrainUi) {
          events.push(details.args?.[0] === true ? 'strip, selection kept' : 'strip')
        }
        if (String(details.func).includes('birdbrainStartedLate')) {
          const world = globalThis as { birdbrainStartedLate?: boolean }
          ;(details.func as () => void)()
          if (world.birdbrainStartedLate === true) events.push('mark as late')
          delete world.birdbrainStartedLate
        }
        if (details.files) {
          await page.holdStart
          if (!page.takesScript) throw new Error('Cannot access contents of the page')
          events.push(`run ${details.files.join()}`)
          page.hasScript = true
        }
        return [{ result: 'page text' }]
      }
    },
    action: {
      setIcon: () => Promise.resolve(),
      setBadgeText: ({ tabId, text }: { tabId?: number; text?: string }) =>
        setOnIcon({ tabId, text }),
      setBadgeBackgroundColor: setOnIcon,
      setTitle: setOnIcon
    },
    contextMenus: {
      create: () => {},
      update: () => Promise.resolve(),
      onClicked: { addListener: (listener: MenuListener) => (menuListener = listener) }
    },
    alarms: { get: () => {}, create: () => {}, onAlarm: listenable }
  })

  await import('../../extension/src/background')
  await flush()
})

beforeEach(() => {
  Object.assign(page, {
    hasScript: true,
    takesScript: true,
    holdStart: undefined,
    rejection: NO_RECEIVER
  })
  events = []
  toasts = []
  icon = {}
  vi.mocked(getStatus).mockResolvedValue(STATUS)
  vi.mocked(sendMhtmlCapture).mockClear()
})

// Known answer, committed before the change for #2890: a page whose content script runs is asked
// for exactly this, in this order, and nothing is run in it.
describe('a page with its content script', () => {
  it('is captured by the same messages as before', async () => {
    await captureFromMenu()

    expect(events).toEqual([
      'PREPARE_FOR_CAPTURE',
      'archive',
      'CAPTURE_FULL_PAGE',
      'SHOW_CAPTURE_TOAST',
      'RELEASE_CAPTURE_UI',
      'UPDATE_CAPTURE_TOAST'
    ])
    expect(await storedScreenshot()).toBe('full-page')
  })
})

describe('a page with no content script (#2890)', () => {
  beforeEach(() => {
    page.hasScript = false
  })

  it('gets the script once, and three captures in a row each show both toasts', async () => {
    for (let i = 0; i < 3; i++) await captureFromMenu()

    expect(starts()).toBe(1)
    expect(toasts.map((toast) => `${toast.type} ${toast.status ?? ''}`)).toEqual(
      Array(3).fill(['SHOW_CAPTURE_TOAST ', 'UPDATE_CAPTURE_TOAST success']).flat()
    )
  })

  it('is cleared of an earlier copy, gets the script, and only then is archived', async () => {
    await captureFromMenu()

    expect(events.slice(0, 6)).toEqual([
      'strip, selection kept',
      'mark as late',
      'run content.js',
      'PREPARE_FOR_CAPTURE',
      'archive',
      'CAPTURE_FULL_PAGE'
    ])
  })

  it('is stored with a full-page screenshot, not the visible area', async () => {
    await captureFromMenu()

    expect(await storedScreenshot()).toBe('full-page')
  })

  it('gets no script after a message fails for another reason', async () => {
    page.rejection = 'The message port closed before a response was received.'
    await captureFromMenu()

    expect(starts()).toBe(0)
  })

  it('shows once, and not again with the next Capture, why a click captured nothing', async () => {
    vi.mocked(getStatus).mockResolvedValueOnce({ ...STATUS, activeCase: null })
    await captureFromMenu()

    expect(sendMhtmlCapture).not.toHaveBeenCalled()
    expect(toasts.map((toast) => toast.message)).toEqual([
      'Not captured — no case is active in Birdbrain'
    ])
    await captureFromMenu()
    expect(toasts.filter((toast) => toast.status === 'error')).toHaveLength(1)
  })

  it('shows toasts in the order they were sent while the script starts', async () => {
    let finishStart = (): void => {}
    page.holdStart = new Promise((resolve) => (finishStart = resolve))
    const selector = menuListener!(
      { menuItemId: 'birdbrain-create-selector', selectionText: 'Marisol' },
      TAB
    )
    await flush()
    finishStart()
    await selector
    await flush()

    expect(starts()).toBe(1)
    expect(toasts.map((toast) => toast.message)).toEqual([
      'Creating selector...',
      'Creating selector...',
      'Case not found'
    ])
  })

  it('holds a refusal whose script start a capture overtook, out of that capture', async () => {
    let finishStart = (): void => {}
    page.holdStart = new Promise((resolve) => (finishStart = resolve))
    vi.mocked(getStatus).mockResolvedValueOnce({ ...STATUS, activeCase: null })
    await captureFromMenu()
    await captureFromMenu()
    finishStart()
    await flush()

    expect(starts()).toBe(1)
    const refusal = events.indexOf('UPDATE_CAPTURE_TOAST')
    expect(events.indexOf('CAPTURE_FULL_PAGE')).toBeGreaterThan(-1)
    expect(refusal).toBeGreaterThan(events.indexOf('CAPTURE_FULL_PAGE'))
    expect(toasts.filter((toast) => toast.status === 'error')).toHaveLength(1)
    expect(toasts.at(-1)?.status).toBe('success')
  })
})

describe('a refusal that waits for a script while a newer one is held', () => {
  it('does not replace the newer one', async () => {
    page.hasScript = false
    let finishStart = (): void => {}
    page.holdStart = new Promise((resolve) => (finishStart = resolve))
    vi.mocked(getStatus).mockResolvedValueOnce({ ...STATUS, activeCase: null })
    await captureFromMenu()
    await captureFromMenu()
    // The Capture just started waits for the same script, and this one is refused because of it.
    await captureFromMenu()
    finishStart()
    await flush()

    const refusals = toasts.filter((toast) => ['error', 'skipped'].includes(toast.status ?? ''))
    expect(refusals.map((toast) => toast.message)).toEqual([
      'Not captured: a capture, Tag or Quote in this tab is already running.'
    ])
  })
})

describe('a page that takes no content script (#2890)', () => {
  beforeEach(() => {
    Object.assign(page, { hasScript: false, takesScript: false })
  })

  it('is still captured, and the toolbar icon names the case and the smaller screenshot', async () => {
    await captureFromMenu()

    expect(await storedScreenshot()).toBe('visible')
    expect(events).toContain('strip')
    expect(icon).toMatchObject({
      text: '!',
      title:
        'Captured to Case A. Captured (full-page screenshot failed; visible part of the page only)'
    })
  })

  it('has a failure named on the toolbar icon', async () => {
    vi.mocked(sendMhtmlCapture).mockRejectedValueOnce({ status: 404, detail: 'gone' })
    await captureFromMenu()

    expect(icon).toMatchObject({ text: '!', title: 'Case not found' })
  })

  it('loses the icon message once a page there shows its own', async () => {
    await captureFromMenu()
    page.takesScript = true
    await captureFromMenu()

    expect(toasts.at(-1)?.status).toBe('success')
    expect(icon).toMatchObject({ text: undefined, title: 'Birdbrain Capture' })
  })
})
