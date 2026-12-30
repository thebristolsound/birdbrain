import { describe, expect, it } from 'vitest'
import type {
  LaunchedBrowserNotice,
  LaunchedBrowserSummary,
  LaunchedBrowserTab
} from '@shared/types'
import {
  PANEL_WIDTH_PX,
  acceleratorLabel,
  captureTarget,
  extensionWarningTitle,
  formatElapsed,
  matchesNow,
  notChecked,
  noticeCard,
  panelView,
  passiveBadge,
  popOutTitle,
  railFits,
  routeChangeLine,
  tabCount,
  tabTitle
} from '@renderer/components/launchedBrowser/captureSessionPanelModel'

const SUMMARY: LaunchedBrowserSummary = {
  family: 'chrome',
  label: 'Google Chrome',
  caseId: 'case-1',
  version: '149.0.7827.55',
  connection: 'pipe',
  extensionWarnings: [],
  sessionStartedAt: 1_000,
  tabs: []
}

describe('panelView', () => {
  it('shows nothing before a launch, and nothing while one starts', () => {
    expect(panelView(undefined, null)).toEqual({ kind: 'none' })
    expect(panelView({ state: 'none' }, null)).toEqual({ kind: 'none' })
    expect(panelView({ state: 'starting', browser: SUMMARY, step: 'browser' }, null)).toEqual({
      kind: 'none'
    })
  })

  it.each(['open', 'closing', 'closed'] as const)('shows the browser while it is %s', (state) => {
    expect(panelView({ state, browser: SUMMARY }, null)).toEqual({ kind: state, browser: SUMMARY })
  })

  it('shows a notice until that notice is dismissed', () => {
    const notice: LaunchedBrowserNotice = { code: 'EGRESS_BYPASS', message: 'm' }
    expect(panelView({ state: 'none', notice }, null)).toEqual({ kind: 'notice', notice })
    expect(panelView({ state: 'none', notice }, notice)).toEqual({ kind: 'none' })
    expect(panelView({ state: 'none', notice: { ...notice } }, notice)).toEqual({
      kind: 'notice',
      notice
    })
  })
})

describe('railFits', () => {
  // The room beside the 72-pixel side rail: the Captures screen with its details panel folded
  // takes 240 + 7 + 360 + 40, and on the Wayback tab 360 + 436 + 40.
  it('docks the rail once the folded Captures screen and the rail both fit', () => {
    expect(PANEL_WIDTH_PX).toBe(320)
    expect(railFits(647 + 320 - 1, false)).toBe(false)
    expect(railFits(647 + 320, false)).toBe(true)
  })

  it("needs room for the Wayback tab's slide-out while that tab is up", () => {
    expect(railFits(836 + 320 - 1, true)).toBe(false)
    expect(railFits(836 + 320, true)).toBe(true)
  })
})

describe('noticeCard', () => {
  it('names a bypass by what was compared, with no tip', () => {
    expect(
      noticeCard({ code: 'EGRESS_BYPASS', message: 'A response in Google Chrome did not…' })
    ).toEqual({
      title:
        'Browser closed: a response did not come from an address and port Birdbrain found for the Egress proxy',
      detail: 'The Capture Session ended; earlier Captures are kept.'
    })
  })

  it('names a tab that could not be watched', () => {
    expect(
      noticeCard({ code: 'EGRESS_UNWATCHED', message: 'Birdbrain could not watch the responses…' })
    ).toEqual({
      title: 'Browser closed: a tab could not be watched',
      detail: 'The Capture Session ended; earlier Captures are kept.'
    })
  })

  it('names an Egress change', () => {
    expect(noticeCard({ code: 'EGRESS_CHANGED', message: 'The Egress changed, so…' })).toEqual({
      title: 'Browser closed: the Egress changed',
      detail: 'The Capture Session ended; earlier Captures are kept.'
    })
  })

  it('says a browser that did not exit may still be running', () => {
    expect(
      noticeCard({
        code: 'BROWSER_DID_NOT_EXIT',
        message: 'Google Chrome did not exit after Birdbrain killed it.'
      })
    ).toEqual({
      title: 'The launched browser may still be running',
      detail:
        'Google Chrome did not exit after Birdbrain killed it. If its window is open, close it.'
    })
  })

  it('shows any other notice as main wrote it', () => {
    expect(noticeCard({ code: 'SOMETHING', message: 'It closed.' })).toEqual({
      title: 'The launched browser closed',
      detail: 'It closed.'
    })
  })
})

describe('the panel’s words', () => {
  it('prints elapsed time as mm:ss, and with hours past the first', () => {
    expect(formatElapsed(0)).toBe('00:00')
    expect(formatElapsed(42_999)).toBe('00:42')
    expect(formatElapsed(59 * 60_000 + 59_000)).toBe('59:59')
    expect(formatElapsed(3_600_000 + 65_000)).toBe('1:01:05')
    expect(formatElapsed(-5_000)).toBe('00:00')
  })

  it('counts tabs', () => {
    expect(tabCount(0)).toBe('No tabs open')
    expect(tabCount(1)).toBe('1 tab')
    expect(tabCount(3)).toBe('3 tabs')
  })

  it('names a tab by its title, or by its URL when it has none', () => {
    expect(tabTitle({ targetId: 't', title: 'Harbor notices', url: 'https://f.test/' })).toBe(
      'Harbor notices'
    )
    expect(tabTitle({ targetId: 't', title: '  ', url: 'about:blank' })).toBe('about:blank')
  })

  it('counts the extensions a warning names', () => {
    expect(extensionWarningTitle(1)).toBe('An extension has run in this browser.')
    expect(extensionWarningTitle(2)).toBe('2 extensions have run in this browser.')
  })
})

describe('popOutTitle', () => {
  // The pop-out's title, which the window list and screen readers show (`1g`).
  it('names Birdbrain, the Case and the Capture Session', () => {
    expect(popOutTitle('Ferry Line')).toBe('Birdbrain · Ferry Line · Capture Session')
  })

  it('leaves the Case out until its name is known', () => {
    expect(popOutTitle('')).toBe('Birdbrain · Capture Session')
  })
})

describe('captureTarget (#1832)', () => {
  const tab = (targetId: string, extra: Partial<LaunchedBrowserTab> = {}): LaunchedBrowserTab => ({
    targetId,
    title: targetId,
    url: `https://a.test/${targetId}`,
    firstRequest: true,
    ...extra
  })

  it('takes the only tab that can be captured when none is picked', () => {
    expect(
      captureTarget(
        [tab('a'), tab('b', { refusal: 'private' }), tab('c', { refusal: 'not-http' })],
        null
      )?.targetId
    ).toBe('a')
  })

  it('takes no tab when several can be captured and none is picked', () => {
    expect(captureTarget([tab('a'), tab('b')], null)).toBeNull()
  })

  it('takes the picked tab while it can still be captured', () => {
    expect(captureTarget([tab('a'), tab('b')], 'b')?.targetId).toBe('b')
    expect(captureTarget([tab('a'), tab('b', { refusal: 'crashed' })], 'b')?.targetId).toBe('a')
  })

  it('takes no tab the engine does not record yet', () => {
    expect(captureTarget([tab('a', { firstRequest: undefined })], null)).toBeNull()
  })
})

describe('matchesNow (#2423)', () => {
  const tab = (extra: Partial<LaunchedBrowserTab> = {}): LaunchedBrowserTab => ({
    targetId: 't1',
    title: 'Order',
    url: 'https://acme.test/order',
    firstRequest: true,
    ...extra
  })

  it('names each Selector by its label, or by its pattern when it has none, in order', () => {
    const line = matchesNow(
      tab({
        matchesNow: [
          { id: 's1', pattern: 'acme widgets', label: 'Acme brand' },
          { id: 's2', pattern: 'ACME-\\d{4}' },
          { id: 's3', pattern: 'harbor', label: '' }
        ]
      })
    )
    expect(line).toMatchObject({
      label: 'matches now',
      selectors: [
        { id: 's1', name: 'Acme brand' },
        { id: 's2', name: 'ACME-\\d{4}' },
        { id: 's3', name: 'harbor' }
      ]
    })
  })

  it('reads as a reading of the page, and says the list saves nothing', () => {
    const line = matchesNow(tab({ matchesNow: [{ id: 's1', pattern: 'acme' }] }))
    expect(line?.tip).toBe(
      "The Case's Selectors found in this page's text after it loaded. This list saves nothing: " +
        "a Capture's matches come from the text the Capture stores."
    )
  })

  it('shows no list for a page that matched none, or that no check has answered for', () => {
    expect(matchesNow(tab({ matchesNow: [] }))).toBeNull()
    expect(matchesNow(tab())).toBeNull()
  })
})

describe('notChecked (#2433)', () => {
  const tab = (extra: Partial<LaunchedBrowserTab> = {}): LaunchedBrowserTab => ({
    targetId: 't1',
    title: 'Order',
    url: 'https://acme.test/order',
    firstRequest: true,
    ...extra
  })

  it('says a page was not checked, and that a Capture of it still stores its matches', () => {
    expect(notChecked(tab({ notChecked: true }))).toEqual({
      label: 'Not checked',
      tip:
        "Birdbrain did not check this page's text for the Case's Selectors. " +
        'If the page is captured, the Capture still stores its matches.'
    })
    expect(matchesNow(tab({ notChecked: true }))).toBeNull()
  })

  it('says nothing of a page that matched, matched none, or whose check has not ended', () => {
    expect(notChecked(tab({ matchesNow: [{ id: 's1', pattern: 'acme' }] }))).toBeNull()
    expect(notChecked(tab({ matchesNow: [] }))).toBeNull()
    expect(notChecked(tab())).toBeNull()
  })
})

describe('acceleratorLabel', () => {
  it('writes the primary modifier the platform names', () => {
    expect(acceleratorLabel('CommandOrControl+Shift+F9', 'Ctrl')).toBe('Ctrl+Shift+F9')
    expect(acceleratorLabel('CommandOrControl+Shift+F9', '⌘')).toBe('⌘+Shift+F9')
  })
})

// Passive capture (#600, ruling 2 of 2026-12-13).
describe('passiveBadge', () => {
  it('names the rule the open browser takes passive Captures by', () => {
    expect(passiveBadge({ kind: 'open', browser: { ...SUMMARY, passive: 'every-page' } })).toBe(
      'Capturing pages as they load'
    )
    expect(passiveBadge({ kind: 'open', browser: { ...SUMMARY, passive: 'selector-match' } })).toBe(
      'Capturing pages a Selector matches'
    )
  })

  it('names none for a launch that named none, or once passive capture has stopped', () => {
    expect(passiveBadge({ kind: 'open', browser: SUMMARY })).toBeNull()
    for (const kind of ['closing', 'closed'] as const) {
      expect(passiveBadge({ kind, browser: { ...SUMMARY, passive: 'every-page' } })).toBeNull()
    }
    expect(passiveBadge({ kind: 'none' })).toBeNull()
  })
})

describe('routeChangeLine', () => {
  const routed = (earlier: number) => ({
    ...SUMMARY,
    passive: 'every-page' as const,
    routeChange: { url: 'https://ferry.test/#b', earlier }
  })

  it('names the latest route change, and counts the earlier ones', () => {
    expect(routeChangeLine({ kind: 'open', browser: routed(0) })).toEqual({
      label: 'Route changed, not captured without a click:',
      url: 'https://ferry.test/#b',
      earlier: null
    })
    expect(routeChangeLine({ kind: 'open', browser: routed(3) })).toEqual({
      label: 'Route changed, not captured without a click:',
      url: 'https://ferry.test/#b',
      earlier: '3 earlier'
    })
  })

  it('keeps the line once the browser has closed, with its count', () => {
    expect(routeChangeLine({ kind: 'closed', browser: routed(2) })).toEqual({
      label: 'Route changed, not captured without a click:',
      url: 'https://ferry.test/#b',
      earlier: '2 earlier'
    })
  })

  // Closing is the Capture Session stopping, which clears the line.
  it('shows none before a route change, none while the browser closes, and none with no browser', () => {
    expect(routeChangeLine({ kind: 'open', browser: SUMMARY })).toBeNull()
    expect(routeChangeLine({ kind: 'closed', browser: SUMMARY })).toBeNull()
    expect(routeChangeLine({ kind: 'closing', browser: routed(1) })).toBeNull()
    expect(routeChangeLine({ kind: 'none' })).toBeNull()
    expect(
      routeChangeLine({ kind: 'notice', notice: { code: 'EGRESS_CHANGED', message: 'Changed.' } })
    ).toBeNull()
  })
})
