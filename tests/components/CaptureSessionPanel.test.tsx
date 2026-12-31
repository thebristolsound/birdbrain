// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import type {
  Case,
  EgressSetting,
  LaunchedBrowserStatus,
  LaunchedBrowserSummary
} from '@shared/types'
import { queryKeys } from '@renderer/lib/api/keys'
import { useAppStore } from '@renderer/stores/appStore'
import { fakeBridge } from '../renderer/fakeBridge'

const navigate = vi.hoisted(() => vi.fn())
// The Case the route shows, or none where the screen has no Case.
const route = vi.hoisted(() => ({ caseId: 'case-1' as string | undefined }))

vi.mock('@tanstack/react-router', () => ({
  useNavigate: () => navigate,
  useParams: () => ({ caseId: route.caseId })
}))

import {
  CaptureSessionPanel,
  type PanelForm
} from '@renderer/components/launchedBrowser/CaptureSessionPanel'

const NOW = Date.UTC(2026, 10, 3, 14, 31, 0)
const FERRY: Case = {
  id: 'case-1',
  name: 'Ferry Line',
  isDemo: false,
  createdAt: '2026-11-01T10:00:00.000Z',
  updatedAt: '2026-11-01T10:00:00.000Z',
  archived: false
}
const PROXY: EgressSetting = {
  kind: 'proxy',
  proxyUrl: 'socks5://127.0.0.1:1080',
  label: 'Harbor relay'
}
const SUMMARY: LaunchedBrowserSummary = {
  family: 'chrome',
  label: 'Google Chrome',
  caseId: 'case-1',
  version: '149.0.7827.55',
  connection: 'pipe',
  extensionWarnings: [],
  sessionStartedAt: NOW - 42_000,
  tabs: [
    { targetId: 't1', title: 'Tuesday sailings', url: 'https://ferry.test/routes/tue' },
    { targetId: 't2', title: '', url: 'about:blank' }
  ]
}
const OPEN: LaunchedBrowserStatus = { state: 'open', browser: SUMMARY }
const HARBOR = { id: 'persona-harbor', label: 'Harbor Desk' }

interface MountOptions {
  status?: LaunchedBrowserStatus
  form?: PanelForm
  showOpenCase?: boolean
  tabbed?: boolean
  egress?: EgressSetting
  endSession?: () => Promise<LaunchedBrowserStatus>
  poppedOut?: boolean
}

function mount(options: MountOptions = {}) {
  const { status = OPEN, form = 'rail', showOpenCase = false, tabbed, egress = PROXY } = options
  const endSession = vi.fn(options.endSession ?? (async () => ({ state: 'none' as const })))
  const popOut = vi.fn(async () => true)
  const showPopOut = vi.fn(async () => {})
  const dock = vi.fn(async () => {})
  fakeBridge({
    cases: { list: vi.fn(async () => [FERRY]) },
    settings: { get: vi.fn(async () => ({ operatorName: 'A. Marsh', egress })) },
    launchedBrowser: {
      status: vi.fn(async () => status),
      endSession,
      popOutState: vi.fn(async () => options.poppedOut ?? false),
      popOut,
      showPopOut,
      dock
    }
  })
  const onDone = vi.fn()
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  render(
    <QueryClientProvider client={client}>
      <CaptureSessionPanel
        form={form}
        showOpenCase={showOpenCase}
        tabbed={tabbed}
        onDone={onDone}
      />
    </QueryClientProvider>
  )
  return { client, endSession, onDone, popOut, showPopOut, dock }
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date', 'setInterval', 'clearInterval'] })
  vi.setSystemTime(NOW)
  navigate.mockClear()
  route.caseId = 'case-1'
  useAppStore.setState({
    sessionActive: true,
    stopConfirmOpen: false,
    startDialogCaseId: null,
    dismissedLaunchNotice: null
  })
})

afterEach(() => {
  cleanup()
  vi.useRealTimers()
})

describe('the Capture Session panel while the browser is open', () => {
  it('names the browser and its Egress under a running clock', async () => {
    mount()
    expect(await screen.findByText('Launched Google Chrome')).toBeTruthy()
    expect(await screen.findByText('Proxy · Harbor relay')).toBeTruthy()
    expect(screen.getByRole('timer').textContent).toBe('00:42')
    act(() => {
      vi.advanceTimersByTime(1_000)
    })
    expect(screen.getByRole('timer').textContent).toBe('00:43')
  })

  it.each(['rail', 'overlay'] as const)(
    'says "Into this Case" in the %s on the Case the browser captures into',
    async (form) => {
      const { client } = mount({ form })
      expect(await screen.findByText('Into this Case')).toBeTruthy()
      // With the Cases loaded, the name is still not repeated.
      await act(() => client.refetchQueries({ queryKey: queryKeys.cases }))
      expect(client.getQueryData(queryKeys.cases)).toEqual([FERRY])
      expect(screen.queryByText(/Ferry Line/)).toBeNull()
    }
  )

  it("names the Case on another Case's screen", async () => {
    route.caseId = 'case-2'
    mount()
    expect(await screen.findByText('Into Ferry Line')).toBeTruthy()
    expect(screen.queryByText('Into this Case')).toBeNull()
  })

  // "Launched Chrome · Harbor Desk" (`1f`, #1833).
  it('names the Persona the browser was launched under after the browser', async () => {
    mount({ status: { state: 'open', browser: { ...SUMMARY, persona: HARBOR } } })
    const name = await screen.findByText('Launched Google Chrome')
    expect(name.parentElement?.textContent).toMatch(/^Launched Google Chrome·Harbor Desk/)
    expect(screen.getByTestId('launched-persona').textContent).toBe('Harbor Desk')
  })

  it('names no Persona for a browser launched without one', async () => {
    mount()
    await screen.findByText('Launched Google Chrome')
    expect(screen.queryByTestId('launched-persona')).toBeNull()
  })

  it('names a Direct Egress', async () => {
    mount({ egress: { kind: 'direct' } })
    expect(await screen.findByText('Direct')).toBeTruthy()
  })

  it('names an Egress with no label by its kind alone', async () => {
    mount({ egress: { ...PROXY, label: '' } as EgressSetting })
    expect(await screen.findByText('Proxy')).toBeTruthy()
  })

  it('lists the tabs with title and URL, naming an untitled tab by its URL', async () => {
    mount()
    const list = await screen.findByRole('list', { name: 'Tabs' })
    const rows = within(list).getAllByRole('listitem')
    expect(rows.map((row) => row.textContent)).toEqual([
      'Tuesday sailingshttps://ferry.test/routes/tue',
      'about:blankabout:blank'
    ])
    expect(screen.getByText('2 tabs')).toBeTruthy()
  })

  it('says no tabs are open when the browser reports none', async () => {
    mount({ status: { state: 'open', browser: { ...SUMMARY, tabs: [] } } })
    expect(await screen.findByText('No tabs open')).toBeTruthy()
    expect(screen.queryByRole('list', { name: 'Tabs' })).toBeNull()
  })

  it('warns of an extension, naming none, and says what the warning means', async () => {
    mount({
      status: {
        state: 'open',
        browser: { ...SUMMARY, extensionWarnings: ['abcdefghijklmnopabcdefghijklmnop'] }
      }
    })
    await screen.findByText('Proxy · Harbor relay')
    const card = screen.getByText('An extension has run in this browser.')
    expect(screen.getByText('It could change how traffic leaves this browser.')).toBeTruthy()
    const tip = within(card.parentElement as HTMLElement).getByRole('img')
    expect(tip.getAttribute('aria-label')).toBe(
      'Shown only while the Egress is not Direct. With the Egress on Proxy · Harbor relay, an ' +
        'extension can replace the proxy setting, and Birdbrain cannot check what it does. The ' +
        'Capture Session continues; the warning refuses nothing. Remove it in the browser if you ' +
        'did not add it.'
    )
    expect(screen.queryByText(/abcdefghijklmnop/)).toBeNull()
  })

  it("says when Birdbrain's extension did not load, and that Captures still work", async () => {
    mount({ status: { state: 'open', browser: { ...SUMMARY, extensionMissing: true } } })
    const title = await screen.findByText("Birdbrain's extension did not load")
    expect(title.closest('[role="status"]')?.textContent).toContain(
      'This browser has no right-click menu, Quote, Tag or Selector highlights. Captures still ' +
        'work. To try again, close the browser and launch it again.'
    )
    cleanup()
    mount()
    await screen.findByText('Launched Google Chrome')
    expect(screen.queryByText("Birdbrain's extension did not load")).toBeNull()
  })

  it('shows no extension warning while none appeared', async () => {
    mount()
    await screen.findByText('Launched Google Chrome')
    expect(screen.queryByText(/extension/)).toBeNull()
  })

  it('opens the stop confirmation from Stop…, and lets its own form close first', async () => {
    const { onDone } = mount()
    fireEvent.click(await screen.findByRole('button', { name: 'Stop…' }))
    expect(onDone).toHaveBeenCalledTimes(1)
    expect(useAppStore.getState().stopConfirmOpen).toBe(true)
  })

  it('holds Stop… while the browser closes, and says so', async () => {
    mount({ status: { state: 'closing', browser: SUMMARY } })
    expect(await screen.findByText('Closing Launched Google Chrome…')).toBeTruthy()
    expect((screen.getByRole('button', { name: 'Stop…' }) as HTMLButtonElement).disabled).toBe(true)
  })

  it('shows no clock before main has given the start of the Capture Session', async () => {
    mount({ status: { state: 'open', browser: { ...SUMMARY, sessionStartedAt: null } } })
    await screen.findByText('Launched Google Chrome')
    expect(screen.queryByRole('timer')).toBeNull()
  })
})

describe('popping the panel out (`1g`)', () => {
  it.each(['rail', 'overlay', 'popover'] as const)(
    'pops out from the %s header, letting its own form close first',
    async (form) => {
      const { onDone, popOut } = mount({ form })
      fireEvent.click(await screen.findByRole('button', { name: 'Pop out' }))
      await waitFor(() => expect(popOut).toHaveBeenCalledTimes(1))
      expect(onDone).toHaveBeenCalledTimes(1)
    }
  )

  it('holds Pop out while the browser closes', async () => {
    mount({ status: { state: 'closing', browser: SUMMARY } })
    const button = (await screen.findByRole('button', { name: 'Pop out' })) as HTMLButtonElement
    expect(button.disabled).toBe(true)
  })

  it.each(['rail', 'overlay', 'popover'] as const)(
    'leaves the stub in the %s while the panel is out',
    async (form) => {
      mount({ form, poppedOut: true })
      expect(await screen.findByText('Panel popped out')).toBeTruthy()
      expect(screen.queryByText('Launched Google Chrome')).toBeNull()
      expect(screen.queryByRole('list', { name: 'Tabs' })).toBeNull()
    }
  )

  it('shows the window and docks it from the stub', async () => {
    const { showPopOut, dock, onDone } = mount({ poppedOut: true })
    fireEvent.click(await screen.findByRole('button', { name: 'Show window' }))
    await waitFor(() => expect(showPopOut).toHaveBeenCalledTimes(1))
    fireEvent.click(screen.getByRole('button', { name: 'Dock' }))
    await waitFor(() => expect(dock).toHaveBeenCalledTimes(1))
    expect(onDone).toHaveBeenCalledTimes(2)
  })

  it('shows the closed browser rather than the stub', async () => {
    mount({ status: CLOSED, poppedOut: true })
    expect(await screen.findByText('Launched Google Chrome closed.')).toBeTruthy()
    expect(screen.queryByText('Panel popped out')).toBeNull()
  })

  it('is not offered in the pop-out itself', async () => {
    mount({ form: 'window', poppedOut: true })
    expect(await screen.findByText('Launched Google Chrome')).toBeTruthy()
    expect(screen.queryByRole('button', { name: 'Pop out' })).toBeNull()
    expect(screen.queryByText('Panel popped out')).toBeNull()
  })
})

// On Captures the panel is a tab of the right panel, whose tab row names it and holds Pop out.
describe('the panel as a tab of the right panel', () => {
  it('names the browser with its version, and the Egress with the Case on one line', async () => {
    mount({ tabbed: true })
    expect(await screen.findByText('Proxy · Harbor relay · Into this Case')).toBeTruthy()
    const version = screen.getByText('149.0.7827.55')
    expect(version.previousElementSibling?.textContent).toBe('Launched Google Chrome')
    expect(screen.getByRole('list', { name: 'Tabs' })).toBeTruthy()
  })

  it('leaves the title, the clock and Pop out to the tab row and the top bar', async () => {
    mount({ tabbed: true })
    await screen.findByText('Proxy · Harbor relay · Into this Case')
    expect(screen.queryByText('Capture Session')).toBeNull()
    expect(screen.queryByRole('timer')).toBeNull()
    expect(screen.queryByRole('button', { name: 'Pop out' })).toBeNull()
  })

  it("names the Case on another Case's screen", async () => {
    route.caseId = 'case-2'
    mount({ tabbed: true })
    expect(await screen.findByText('Proxy · Harbor relay · Into Ferry Line')).toBeTruthy()
  })

  it('says where Captures go with no Egress to name', async () => {
    const { client } = mount({ tabbed: true, egress: { kind: 'unavailable' } })
    await screen.findByText('Launched Google Chrome')
    await act(() => client.refetchQueries({ queryKey: queryKeys.settings }))
    expect(client.getQueryData(queryKeys.settings)).toMatchObject({
      egress: { kind: 'unavailable' }
    })
    expect(screen.getByText('Into this Case')).toBeTruthy()
  })

  it('names the Persona the browser was launched under between the browser and its version', async () => {
    mount({ tabbed: true, status: { state: 'open', browser: { ...SUMMARY, persona: HARBOR } } })
    const name = await screen.findByText('Launched Google Chrome')
    expect(name.parentElement?.textContent).toBe('Launched Google Chrome·Harbor Desk149.0.7827.55')
    expect(screen.getByTestId('launched-persona').textContent).toBe('Harbor Desk')
  })

  it('shows no version before the browser has given one', async () => {
    mount({ tabbed: true, status: { state: 'open', browser: { ...SUMMARY, version: null } } })
    const name = await screen.findByText('Launched Google Chrome')
    expect(name.parentElement?.textContent).toBe('Launched Google Chrome')
  })

  it('opens the stop confirmation from Stop…', async () => {
    const { onDone } = mount({ tabbed: true })
    fireEvent.click(await screen.findByRole('button', { name: 'Stop…' }))
    expect(onDone).toHaveBeenCalledTimes(1)
    expect(useAppStore.getState().stopConfirmOpen).toBe(true)
  })

  it('holds Stop… while the browser closes, and says so', async () => {
    mount({ tabbed: true, status: { state: 'closing', browser: SUMMARY } })
    expect(await screen.findByText('Closing Launched Google Chrome…')).toBeTruthy()
    expect((screen.getByRole('button', { name: 'Stop…' }) as HTMLButtonElement).disabled).toBe(true)
  })

  it('shows a closed browser with no title and no clock', async () => {
    mount({ tabbed: true, status: CLOSED })
    expect(await screen.findByText('Launched Google Chrome closed.')).toBeTruthy()
    expect(screen.getByRole('button', { name: 'Stop Capture Session' })).toBeTruthy()
    expect(screen.queryByText('Capture Session')).toBeNull()
    expect(screen.queryByRole('timer')).toBeNull()
  })
})

describe('the popover form', () => {
  it('names the Case, since no Case is on screen where it shows', async () => {
    route.caseId = undefined
    mount({ form: 'popover' })
    expect(await screen.findByText('Into Ferry Line')).toBeTruthy()
  })

  it('names the Case whatever the route says', async () => {
    mount({ form: 'popover' })
    expect(await screen.findByText('Into Ferry Line')).toBeTruthy()
    expect(screen.queryByText('Into this Case')).toBeNull()
  })

  it('counts the tabs instead of listing them', async () => {
    mount({ form: 'popover' })
    expect(await screen.findByText('2 tabs')).toBeTruthy()
    expect(screen.queryByRole('list', { name: 'Tabs' })).toBeNull()
    expect(screen.queryByRole('button', { name: 'Open Ferry Line' })).toBeNull()
  })

  it('offers to open the Case where it is asked to', async () => {
    const { onDone } = mount({ form: 'popover', showOpenCase: true })
    fireEvent.click(await screen.findByRole('button', { name: 'Open Ferry Line' }))
    expect(navigate).toHaveBeenCalledWith({ to: '/cases/$caseId', params: { caseId: 'case-1' } })
    expect(onDone).toHaveBeenCalled()
  })
})

// Two tabs the engine checked (#2423): one page matched two Selectors, the other none.
const MATCHING: LaunchedBrowserStatus = {
  state: 'open',
  browser: {
    ...SUMMARY,
    tabs: [
      {
        targetId: 't1',
        title: 'Tuesday sailings',
        url: 'https://ferry.test/routes/tue',
        firstRequest: true,
        matchesNow: [
          { id: 's1', pattern: 'tuesday', label: 'Sailing day' },
          { id: 's2', pattern: 'ferry\\.test' }
        ]
      },
      {
        targetId: 't2',
        title: 'Fares',
        url: 'https://ferry.test/fares',
        firstRequest: true,
        matchesNow: []
      }
    ]
  }
}

describe('the Selectors a tab matches now (#2423)', () => {
  it.each([
    ['rail', false],
    ['overlay', false],
    ['rail', true]
  ] as const)(
    'lists them on the row in the %s (tabbed: %s), and no list where none matched',
    async (form, tabbed) => {
      mount({ status: MATCHING, form, tabbed })
      const list = await screen.findByRole('list', { name: 'Tabs' })
      const [matching, other] = within(list).getAllByRole('listitem')
      expect(within(matching).getByText('matches now')).toBeTruthy()
      expect(within(matching).getByText('Sailing day')).toBeTruthy()
      expect(within(matching).getByText('ferry\\.test')).toBeTruthy()
      expect(within(matching).queryByText('tuesday')).toBeNull()
      expect(within(matching).getByRole('img', { name: /This list saves nothing/ })).toBeTruthy()
      // A title around a mark would show as a second tooltip over the mark's own.
      for (const mark of within(list).getAllByRole('img')) {
        expect(mark.closest('[title]')).toBeNull()
      }
      expect(within(matching).getByText('Tuesday sailings').title).toBe(
        'https://ferry.test/routes/tue'
      )
      expect(within(other).queryByText('matches now')).toBeNull()
      expect(other.textContent).toBe('Faresfrom first requestihttps://ferry.test/fares')
    }
  )

  it.each(['popover', 'window'] as const)(
    'lists none in the %s, which counts the tabs',
    async (form) => {
      mount({ status: MATCHING, form })
      expect(await screen.findByText('2 tabs')).toBeTruthy()
      expect(screen.queryByText('matches now')).toBeNull()
      expect(screen.queryByText('Sailing day')).toBeNull()
    }
  )
})

describe('a tab whose page was not checked (#2433)', () => {
  const NOT_CHECKED: LaunchedBrowserStatus = {
    state: 'open',
    browser: {
      ...SUMMARY,
      tabs: [
        ...(MATCHING.state === 'open' ? MATCHING.browser.tabs : []),
        {
          targetId: 't3',
          title: 'Harbor notices',
          url: 'https://ferry.test/notices',
          firstRequest: true,
          notChecked: true
        }
      ]
    }
  }

  it.each(['rail', 'overlay'] as const)(
    'reads apart from one that matched and one that matched none, in the %s',
    async (form) => {
      mount({ status: NOT_CHECKED, form })
      const list = await screen.findByRole('list', { name: 'Tabs' })
      const [matching, unmatched, unchecked] = within(list).getAllByRole('listitem')
      expect(within(unchecked).getByText('Not checked')).toBeTruthy()
      expect(within(unchecked).getByRole('img', { name: /still stores its matches/ })).toBeTruthy()
      expect(within(unchecked).queryByText('matches now')).toBeNull()
      expect(within(matching).getByText('matches now')).toBeTruthy()
      for (const row of [matching, unmatched]) {
        expect(within(row).queryByText('Not checked')).toBeNull()
      }
    }
  )
})

const CLOSED: LaunchedBrowserStatus = { state: 'closed', browser: { ...SUMMARY, tabs: [] } }

describe('the window form, in the pop-out', () => {
  it('counts the tabs and leaves the Case to its title bar', async () => {
    mount({ form: 'window' })
    expect(await screen.findByText('Proxy · Harbor relay')).toBeTruthy()
    expect(screen.getByText('Capture Session')).toBeTruthy()
    expect(screen.getByText('Launched Google Chrome')).toBeTruthy()
    expect(screen.getByText('2 tabs')).toBeTruthy()
    expect(screen.getByRole('timer').textContent).toBe('00:42')
    expect(screen.getByRole('button', { name: 'Stop…' })).toBeTruthy()
    expect(screen.queryByRole('list', { name: 'Tabs' })).toBeNull()
    expect(screen.queryByText(/^Into /)).toBeNull()
  })

  it('offers no Launch again…, since the start dialog is the main window’s', async () => {
    mount({ form: 'window', status: CLOSED })
    expect(await screen.findByText('Launched Google Chrome closed.')).toBeTruthy()
    expect(screen.getByRole('button', { name: 'Stop Capture Session' })).toBeTruthy()
    expect(screen.queryByRole('button', { name: 'Launch again…' })).toBeNull()
  })
})

describe('state 10: the browser closed while its Capture Session runs', () => {
  it('says the Capture Session keeps running', async () => {
    mount({ status: CLOSED })
    expect(await screen.findByText('Launched Google Chrome closed.')).toBeTruthy()
    expect(screen.getByText('The Capture Session keeps running until you stop it.')).toBeTruthy()
    expect(screen.getByRole('timer').textContent).toBe('00:42')
    expect(screen.queryByRole('button', { name: 'Stop…' })).toBeNull()
  })

  it('launches again from the start dialog for the same Case', async () => {
    const { onDone } = mount({ status: CLOSED })
    fireEvent.click(await screen.findByRole('button', { name: 'Launch again…' }))
    expect(useAppStore.getState().startDialogCaseId).toBe('case-1')
    expect(onDone).toHaveBeenCalled()
  })

  it('stops the Capture Session with no confirmation, since no browser is left to close', async () => {
    const { endSession } = mount({ status: CLOSED })
    fireEvent.click(await screen.findByRole('button', { name: 'Stop Capture Session' }))
    await waitFor(() => expect(endSession).toHaveBeenCalledTimes(1))
    expect(useAppStore.getState().stopConfirmOpen).toBe(false)
  })

  it('says so when the Capture Session could not be stopped', async () => {
    mount({
      status: CLOSED,
      endSession: async () => {
        throw new Error('gone')
      }
    })
    fireEvent.click(await screen.findByRole('button', { name: 'Stop Capture Session' }))
    expect(await screen.findByRole('alert')).toBeTruthy()
    expect(screen.getByRole('alert').textContent).toBe('The Capture Session could not be stopped.')
  })

  it('offers to open the Case in the popover where asked', async () => {
    mount({ status: CLOSED, form: 'popover', showOpenCase: true })
    expect(await screen.findByRole('button', { name: 'Open Ferry Line' })).toBeTruthy()
  })
})

describe('state 11 and the other notices', () => {
  it('names a bypass without an "i", until it is dismissed', async () => {
    const notice = {
      code: 'EGRESS_BYPASS',
      message:
        'A response in Google Chrome did not come through the Egress proxy, so Birdbrain ended ' +
        'the Capture Session and closed the browser.'
    }
    mount({ status: { state: 'none', notice } })
    const status = await screen.findByRole('status')
    expect(
      within(status).getByText(
        'Browser closed: a response did not come from an address and port Birdbrain found for the Egress proxy'
      )
    ).toBeTruthy()
    expect(
      within(status).getByText('The Capture Session ended; earlier Captures are kept.')
    ).toBeTruthy()
    expect(within(status).queryByRole('img')).toBeNull()
    await waitFor(() => expect(screen.queryByText(/^Into /)).toBeNull())
    fireEvent.click(within(status).getByRole('button', { name: 'Dismiss' }))
    expect(useAppStore.getState().dismissedLaunchNotice).toEqual(notice)
    expect(screen.queryByRole('status')).toBeNull()
  })

  it('shows a browser that would not exit without an "i"', async () => {
    mount({
      status: {
        state: 'none',
        notice: {
          code: 'BROWSER_DID_NOT_EXIT',
          message: 'Google Chrome did not exit after Birdbrain killed it.'
        }
      }
    })
    const status = await screen.findByRole('status')
    expect(within(status).getByText('The launched browser may still be running')).toBeTruthy()
    expect(within(status).queryByRole('img')).toBeNull()
  })

  it('shows nothing with no browser and no notice', async () => {
    const { client } = mount({ status: { state: 'none' } })
    // setInterval is faked here, so waitFor would poll only on a DOM change, and there is none.
    await act(() => new Promise((resolve) => setTimeout(resolve, 0)))
    expect(client.getQueryState(['launchedBrowser', 'status'])?.status).toBe('success')
    expect(document.body.textContent).toBe('')
  })
})

// The header badge for a Capture Session in port mode (ADR-0034, amended 2026-12-01).
describe('port mode', () => {
  const PORT = { ...SUMMARY, connection: 'port' as const }

  it.each([
    ['the rail', { form: 'rail' as const }],
    ['the tabbed panel', { form: 'rail' as const, tabbed: true }],
    ['the pop-out', { form: 'window' as const }]
  ])('shows "Port mode" on the danger tokens in %s', async (_, form) => {
    mount({ ...form, status: { state: 'open', browser: PORT } })
    const badge = await screen.findByTestId('capture-session-port-mode')
    expect(badge.textContent).toBe('Port mode')
    expect(badge.className).toContain('bg-danger-surface')
    expect(badge.className).toContain('text-danger-fg')
  })

  it('keeps the badge once the browser closes, while the Capture Session runs', async () => {
    mount({ status: { state: 'closed', browser: { ...PORT, tabs: [] } } })
    expect((await screen.findByTestId('capture-session-port-mode')).textContent).toBe('Port mode')
  })

  it('shows no badge over the default connection', async () => {
    mount()
    await screen.findByText('Launched Google Chrome')
    expect(screen.queryByTestId('capture-session-port-mode')).toBeNull()
    expect(screen.queryByText('Port mode')).toBeNull()
  })
})

// Passive capture in the panel (#600, ruling 2 of 2026-12-13): the rule in force beside the port
// mode badge, and one line for the Capture Session's route changes, which take no Capture.
describe('passive capture', () => {
  const EVERY_PAGE = { ...SUMMARY, passive: 'every-page' as const }
  const ROUTED = { url: 'https://ferry.test/routes/wed', earlier: 2 }
  const FORMS = [
    ['the rail', { form: 'rail' as const }],
    ['the tabbed panel', { form: 'rail' as const, tabbed: true }],
    ['the pop-out', { form: 'window' as const }]
  ] as const

  it.each(FORMS)('names the rule in force beside the port mode badge in %s', async (_, form) => {
    mount({ ...form, status: { state: 'open', browser: { ...EVERY_PAGE, connection: 'port' } } })
    const badge = await screen.findByTestId('capture-session-passive')
    expect(badge.textContent).toBe('Capturing pages as they load')
    expect(badge.previousElementSibling).toBe(screen.getByTestId('capture-session-port-mode'))
  })

  it('names the Selector rule in its own words', async () => {
    mount({ status: { state: 'open', browser: { ...SUMMARY, passive: 'selector-match' } } })
    expect((await screen.findByTestId('capture-session-passive')).textContent).toBe(
      'Capturing pages a Selector matches'
    )
  })

  it('names no rule for a launch that named none, and shows no route change line', async () => {
    mount()
    await screen.findByText('Launched Google Chrome')
    expect(screen.queryByTestId('capture-session-passive')).toBeNull()
    expect(screen.queryByTestId('capture-session-route-change')).toBeNull()
  })

  // Passive capture stops with the browser, but the route change line clears only when the
  // Capture Session stops (ruling 2 of 2026-12-13).
  it.each(FORMS)(
    'names no rule once the browser has closed, and keeps the route change line, in %s',
    async (_, form) => {
      mount({
        ...form,
        status: { state: 'closed', browser: { ...EVERY_PAGE, tabs: [], routeChange: ROUTED } }
      })
      await screen.findByRole('button', { name: 'Stop Capture Session' })
      expect(screen.queryByTestId('capture-session-passive')).toBeNull()
      expect(document.body.textContent).not.toContain('Capturing')
      expect(screen.getByTestId('capture-session-route-change').textContent).toBe(
        'Route changed, not captured without a click:https://ferry.test/routes/wed· 2 earlier'
      )
    }
  )

  it.each(FORMS)(
    'shows the latest route change as not captured, counting the earlier ones, in %s',
    async (_, form) => {
      mount({ ...form, status: { state: 'open', browser: { ...EVERY_PAGE, routeChange: ROUTED } } })
      const line = await screen.findByTestId('capture-session-route-change')
      expect(line.textContent).toBe(
        'Route changed, not captured without a click:https://ferry.test/routes/wed· 2 earlier'
      )
      expect(screen.getAllByTestId('capture-session-route-change')).toHaveLength(1)
    }
  )

  it('shows the first route change with no count', async () => {
    mount({
      status: {
        state: 'open',
        browser: { ...EVERY_PAGE, routeChange: { url: 'https://ferry.test/#map', earlier: 0 } }
      }
    })
    expect((await screen.findByTestId('capture-session-route-change')).textContent).toBe(
      'Route changed, not captured without a click:https://ferry.test/#map'
    )
  })
})
