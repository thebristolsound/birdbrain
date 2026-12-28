// @vitest-environment jsdom
// The popup's theme before and after it reaches the app (#671): theme-preinit.js paints from the
// stored app theme when there is one and from the browser's light or dark preference when there
// is not, and the popup keeps that until a status fetch brings the app's theme.
//
// Lives under tests/components/ because that is the only folder under tests/ whose .tsx files the
// jsdom vitest project runs.
import { readFileSync } from 'fs'
import { join } from 'path'
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { render, screen, waitFor, cleanup } from '@testing-library/react'
import type { CaptureServerStatus } from '@shared/schemas'
import type { PopupPageStatus } from '@extension/messages'

vi.mock('@extension/utils/api', () => ({
  getStatus: vi.fn(),
  getCases: vi.fn(),
  activateCase: vi.fn(),
  stopSession: vi.fn(),
  checkVpnWarning: vi.fn()
}))

import { getStatus, getCases } from '@extension/utils/api'
import { Popup } from '@extension/popup/PopupApp'

const PREINIT = readFileSync(join(__dirname, '../../../extension/theme-preinit.js'), 'utf-8')
const PAGE_URL = 'https://ferrylog.example/crew'

const PAGE_STATUS: PopupPageStatus = {
  url: PAGE_URL,
  blocked: null,
  capturing: false,
  lastCapture: null,
  selectorSummary: null,
  activeSelectorCount: 0,
  rulesLoaded: true
}

function status(theme: CaptureServerStatus['theme']): CaptureServerStatus {
  return {
    running: true,
    paired: true,
    protocol: 1,
    activeCase: { id: 'case-a', name: 'Operation Nightjar' },
    sessionActive: false,
    captureCount: 12,
    autoCaptureMode: 'notify',
    cases: [],
    ignoredUrlPatterns: [],
    captureScreenshots: true,
    dedupeWindowSeconds: 60,
    theme
  }
}

function stubSystemTheme(dark: boolean): void {
  vi.stubGlobal('matchMedia', (query: string) => ({
    matches: query === '(prefers-color-scheme: dark)' && dark
  }))
}

function stubChrome(): void {
  vi.stubGlobal('chrome', {
    runtime: {
      lastError: undefined,
      getManifest: () => ({ version: '1.2.3' }),
      openOptionsPage: vi.fn(),
      sendMessage: (message: Record<string, unknown>, callback?: (response: unknown) => void) =>
        callback?.(message.type === 'GET_PAGE_STATUS' ? PAGE_STATUS : undefined)
    },
    tabs: {
      query: (_query: unknown, callback: (tabs: unknown[]) => void) =>
        callback([{ id: 7, url: PAGE_URL }]),
      create: vi.fn()
    }
  })
}

// Runs the shipped script as the popup page does, before anything renders.
function preinit(): void {
  new Function(PREINIT)()
}

const isDark = (): boolean => document.documentElement.classList.contains('dark')

beforeEach(() => {
  document.documentElement.classList.remove('dark')
  localStorage.clear()
  stubChrome()
  vi.mocked(getCases).mockResolvedValue([])
})

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  vi.clearAllMocks()
})

describe('theme-preinit.js', () => {
  it('follows a light browser preference on a profile that has never reached the app', () => {
    stubSystemTheme(false)
    preinit()
    expect(isDark()).toBe(false)
  })

  it('follows a dark browser preference on a profile that has never reached the app', () => {
    stubSystemTheme(true)
    preinit()
    expect(isDark()).toBe(true)
  })

  it('lets a stored app theme win over the browser preference, in both directions', () => {
    stubSystemTheme(true)
    localStorage.setItem('bb-theme', 'light')
    preinit()
    expect(isDark()).toBe(false)

    stubSystemTheme(false)
    localStorage.setItem('bb-theme', 'dark')
    preinit()
    expect(isDark()).toBe(true)
  })

  it.each([false, true])(
    'treats an unrecognised stored value as no stored theme (browser dark: %s)',
    (dark) => {
      stubSystemTheme(dark)
      localStorage.setItem('bb-theme', 'sepia')
      preinit()
      expect(isDark()).toBe(dark)
    }
  )

  it.each([false, true])(
    'falls back to the browser preference when storage cannot be read (browser dark: %s)',
    (dark) => {
      stubSystemTheme(dark)
      vi.spyOn(Storage.prototype, 'getItem').mockImplementation(() => {
        throw new Error('storage unavailable')
      })
      preinit()
      expect(isDark()).toBe(dark)
    }
  )
})

describe('the popup theme around the status fetch', () => {
  it.each([false, true])(
    'keeps the browser preference while the app is unreachable, and stores nothing (browser dark: %s)',
    async (dark) => {
      stubSystemTheme(dark)
      vi.mocked(getStatus).mockRejectedValue(new Error('connection refused'))
      preinit()
      render(<Popup />)

      expect(await screen.findByText("Can't reach the Birdbrain app")).toBeTruthy()
      expect(isDark()).toBe(dark)
      expect(localStorage.getItem('bb-theme')).toBeNull()
    }
  )

  it.each([
    { browserDark: false, app: 'dark' as const },
    { browserDark: true, app: 'light' as const }
  ])(
    "applies and stores the app's theme once the status fetch answers (browser dark: $browserDark, app: $app)",
    async ({ browserDark, app }) => {
      const appDark = app === 'dark'
      stubSystemTheme(browserDark)
      vi.mocked(getStatus).mockResolvedValue(status(app))
      preinit()
      expect(isDark()).toBe(browserDark)
      render(<Popup />)

      await waitFor(() => expect(isDark()).toBe(appDark))
      expect(localStorage.getItem('bb-theme')).toBe(app)

      // The next open paints the stored app theme, not the browser preference.
      document.documentElement.classList.remove('dark')
      preinit()
      expect(isDark()).toBe(appDark)
    }
  )
})
