// @vitest-environment jsdom
// The rebuilt extension popup (#387): the "Active Case" select over the one
// global active case, the no-case single-row select, and the page-status block.
//
// Lives under tests/components/ because that is the only .tsx glob the jsdom
// vitest project runs — a tests/extension/*.test.tsx would be collected by no
// project at all.
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { render, screen, fireEvent, waitFor, cleanup, within, act } from '@testing-library/react'
import type { CaptureServerCase, CaptureServerStatus } from '@shared/schemas'
import type { ManualCaptureResponse, PopupPageStatus } from '@extension/messages'

vi.mock('@extension/utils/api', () => ({
  getStatus: vi.fn(),
  getCases: vi.fn(),
  activateCase: vi.fn(),
  stopSession: vi.fn(),
  withdrawVpnAnswer: vi.fn(),
  checkVpnWarning: vi.fn(),
  answerVpnWarning: vi.fn()
}))

import {
  getStatus,
  getCases,
  activateCase,
  stopSession,
  checkVpnWarning,
  answerVpnWarning
} from '@extension/utils/api'
import { Popup } from '@extension/popup/PopupApp'
import { NO_OPERATOR_NAME } from '@shared/constants'

const CASES: CaptureServerCase[] = [
  { id: 'case-a', name: 'Operation Nightjar', captureCount: 12, type: 'crypto' },
  { id: 'case-b', name: 'Kestrel', captureCount: 3, type: 'malware' }
]

const CLEAN_URL = 'https://cracked-forum.example.net/threads/88213'

function status(overrides: Partial<CaptureServerStatus> = {}): CaptureServerStatus {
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
    theme: 'dark',
    ...overrides
  }
}

function pageStatus(overrides: Partial<PopupPageStatus> = {}): PopupPageStatus {
  return {
    url: CLEAN_URL,
    blocked: null,
    capturing: false,
    lastCapture: null,
    selectorSummary: null,
    activeSelectorCount: 0,
    rulesLoaded: true,
    ...overrides
  }
}

const sentMessages: Array<Record<string, unknown>> = []
let backgroundReplies: Record<string, unknown> = {}
const createdTabs: string[] = []
const openOptionsPage = vi.fn()

function stubChrome(
  manifest: { version: string; version_name?: string } = { version: '1.2.3' }
): void {
  vi.stubGlobal('chrome', {
    runtime: {
      lastError: undefined,
      getManifest: () => manifest,
      openOptionsPage,
      sendMessage: (message: Record<string, unknown>, callback?: (response: unknown) => void) => {
        sentMessages.push(message)
        callback?.(backgroundReplies[message.type as string])
      }
    },
    tabs: {
      query: (_query: unknown, callback: (tabs: unknown[]) => void) =>
        callback([{ id: 7, url: CLEAN_URL }]),
      create: ({ url }: { url: string }) => createdTabs.push(url)
    }
  })
}

async function renderPopup(): Promise<void> {
  render(<Popup />)
  await waitFor(() => expect(vi.mocked(getStatus)).toHaveBeenCalled())
}

beforeEach(() => {
  sentMessages.length = 0
  createdTabs.length = 0
  backgroundReplies = { GET_PAGE_STATUS: pageStatus() }
  stubChrome()
  vi.mocked(getStatus).mockResolvedValue(status())
  vi.mocked(getCases).mockResolvedValue(CASES)
  // The app holds the Case it made active, so the status check after a switch names that one.
  vi.mocked(activateCase).mockImplementation(async (id: string) => {
    const activeCase = { id, name: CASES.find((entry) => entry.id === id)!.name }
    vi.mocked(getStatus).mockResolvedValue(status({ activeCase }))
    return { status: 'ok', case: activeCase }
  })
  vi.mocked(stopSession).mockResolvedValue({ status: 'ok', sessionActive: false })
  // Capture now asks the app first (#2060); popupVpnWarning.test.tsx covers a warning that is due.
  vi.mocked(checkVpnWarning).mockResolvedValue({ caseId: 'case-a', warn: false, canMute: false })
})

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
  vi.clearAllMocks()
})

describe('popup case select', () => {
  it('shows the full release string the build stamped into the manifest', async () => {
    stubChrome({ version: '1.0.1.26', version_name: '1.0.1-beta.26' })
    await renderPopup()

    expect(await screen.findByText('v1.0.1-beta.26')).toBeTruthy()
  })

  it('fronts with the active case and offers the full list under "Set active case"', async () => {
    await renderPopup()

    expect(await screen.findByText('Active Case')).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: /Operation Nightjar/ }))

    const menu = screen.getByRole('menu')
    expect(within(menu).getByText('Set active case')).toBeTruthy()
    expect(within(menu).getByRole('menuitem', { name: /Kestrel/ })).toBeTruthy()
    // The footnote is the whole reason per-tab binding was withdrawn: there is
    // one active case and the app follows it.
    expect(
      within(menu).getByText(
        "Also sets the app's Active Case, except while a launched browser is open."
      )
    ).toBeTruthy()
  })

  it('activates the picked case and shows it as the Active Case', async () => {
    await renderPopup()
    fireEvent.click(await screen.findByRole('button', { name: /Operation Nightjar/ }))
    fireEvent.click(screen.getByRole('menuitem', { name: /Kestrel/ }))

    await waitFor(() =>
      expect(vi.mocked(activateCase)).toHaveBeenCalledWith('case-b', expect.any(AbortSignal))
    )
    expect(await screen.findByRole('button', { name: /Kestrel/ })).toBeTruthy()
    expect(screen.queryByRole('menu')).toBeNull()
    // Selectors and the background's cached match summary follow the active
    // case, so it is told to re-poll before the page status is re-read —
    // otherwise the popup shows the previous case's counts for up to 30 s.
    const types = sentMessages.map((m) => m.type)
    expect(types).toContain('CASE_ACTIVATED')
    expect(types.lastIndexOf('GET_PAGE_STATUS')).toBeGreaterThan(types.indexOf('CASE_ACTIVATED'))
  })

  it('closes the case menu on Escape', async () => {
    await renderPopup()
    fireEvent.click(await screen.findByRole('button', { name: /Operation Nightjar/ }))
    expect(screen.getByRole('menu')).toBeTruthy()

    fireEvent.keyDown(document, { key: 'Escape' })

    expect(screen.queryByRole('menu')).toBeNull()
  })

  it('uses the single-row in-place select when no case is active', async () => {
    vi.mocked(getStatus).mockResolvedValue(status({ activeCase: null }))
    await renderPopup()

    expect(await screen.findByText('No case selected')).toBeTruthy()
    expect(screen.queryByText(/being logged/)).toBeNull()
    expect(
      screen.getByText(
        'The extension sends what you capture or select only to the Birdbrain app on this computer.'
      )
    ).toBeTruthy()
    // The prototype replaced the old link-out to the app with this control, so
    // there must be no "open the app to choose" escape hatch here.
    fireEvent.click(screen.getByRole('button', { name: /Select a case/ }))
    const list = screen.getByRole('listbox')
    expect(within(list).getByRole('option', { name: /Operation Nightjar/ })).toBeTruthy()
    expect(
      within(list).getByText(
        "Also sets the app's Active Case, except while a launched browser is open."
      )
    ).toBeTruthy()

    fireEvent.click(within(list).getByRole('option', { name: /Kestrel/ }))
    await waitFor(() =>
      expect(vi.mocked(activateCase)).toHaveBeenCalledWith('case-b', expect.any(AbortSignal))
    )
    expect(await screen.findByText('Active Case')).toBeTruthy()
  })

  it('says so plainly when the app has no cases yet', async () => {
    vi.mocked(getStatus).mockResolvedValue(status({ activeCase: null }))
    vi.mocked(getCases).mockResolvedValue([])
    await renderPopup()

    expect(await screen.findByText('No cases yet. Create one in the Birdbrain app.')).toBeTruthy()
    expect(screen.queryByRole('button', { name: /Select a case/ })).toBeNull()
  })

  it('points the gear at the extension options page and offers no session toggle', async () => {
    await renderPopup()
    await screen.findByText('Active Case')

    fireEvent.click(screen.getByRole('button', { name: 'Extension options' }))
    expect(openOptionsPage).toHaveBeenCalledTimes(1)
    // The deep link was replaced, not supplemented: app settings are reached
    // from the options page's own footnote now (#406).
    expect(createdTabs).toEqual([])
    expect(screen.queryByRole('button', { name: /session/i })).toBeNull()
  })

  it('stops an active session', async () => {
    vi.mocked(getStatus).mockResolvedValue(status({ sessionActive: true }))
    await renderPopup()

    fireEvent.click(await screen.findByRole('button', { name: 'Stop session' }))

    await waitFor(() => expect(sentMessages.some((m) => m.type === 'SESSION_STOPPED')).toBe(true))
    expect(vi.mocked(stopSession)).toHaveBeenCalledTimes(1)
    expect(sentMessages.some((m) => m.type === 'STOP_CAPTURE')).toBe(false)
    expect(screen.getByRole('status').getAttribute('aria-label')).toBe('Connected')
    expect(screen.queryByRole('button', { name: /^Stop/ })).toBeNull()
  })

  it('offers a retry when the desktop app is not running', async () => {
    vi.mocked(getStatus).mockRejectedValueOnce(new Error('ECONNREFUSED'))
    await renderPopup()

    expect(await screen.findByText("Can't reach the Birdbrain app")).toBeTruthy()
    expect(screen.getByText('Open the desktop app, then retry.')).toBeTruthy()
    vi.mocked(getStatus).mockResolvedValue(status())
    fireEvent.click(screen.getByRole('button', { name: 'Retry connection' }))

    expect(await screen.findByText('Active Case')).toBeTruthy()
  })
})

// One rule (#2337, #2427): a Capture goes to the Case the popup names at the press, and the popup
// names the Case the app holds, however the switch before it ended.
describe('a Case switch and the Capture after it', () => {
  type Reply = Awaited<ReturnType<typeof activateCase>>
  const NIGHTJAR = { id: 'case-a', name: 'Operation Nightjar' }
  const KESTREL = { id: 'case-b', name: 'Kestrel' }
  const REFUSED =
    'Not switched to Kestrel. Birdbrain stays in Operation Nightjar while a browser it launched is open.'
  const NOT_SWITCHED = 'Birdbrain did not switch to Kestrel.'

  const appHolds = (activeCase: CaptureServerStatus['activeCase']) =>
    vi.mocked(getStatus).mockResolvedValue(status({ activeCase }))
  const capturedInto = () =>
    sentMessages.filter((m) => m.type === 'MANUAL_CAPTURE').map((m) => m.caseId)
  const captureNow = () => screen.findByRole('button', { name: 'Capture now' })
  const trigger = (name: RegExp) => screen.getByRole('button', { name }) as HTMLButtonElement

  // Holds the app's reply to the switch until the test sends one.
  function holdReply(): { reply: (value: Reply) => void } {
    const held = {} as { reply: (value: Reply) => void }
    vi.mocked(activateCase).mockReturnValue(new Promise((resolve) => (held.reply = resolve)))
    return held
  }

  async function pickKestrel(): Promise<void> {
    fireEvent.click(await screen.findByRole('button', { name: /Operation Nightjar/ }))
    fireEvent.click(screen.getByRole('menuitem', { name: /Kestrel/ }))
  }

  beforeEach(() => {
    backgroundReplies.MANUAL_CAPTURE = {
      started: true,
      blocked: null,
      notReady: false
    } satisfies ManualCaptureResponse
    vi.mocked(checkVpnWarning).mockImplementation(async (caseId) => ({
      caseId,
      warn: false,
      canMute: false
    }))
    vi.mocked(answerVpnWarning).mockResolvedValue({ ok: true })
  })

  it.each([
    {
      outcome: 'is accepted',
      reply: { status: 'ok', case: KESTREL },
      holds: KESTREL,
      notice: null
    },
    {
      outcome: 'is refused for a launched browser',
      reply: { status: 'refused', case: NIGHTJAR },
      holds: NIGHTJAR,
      notice: REFUSED
    },
    {
      outcome: 'is refused by an app that only ever answers ok',
      reply: { status: 'ok', case: KESTREL },
      holds: NIGHTJAR,
      notice: NOT_SWITCHED
    },
    {
      outcome: 'fails',
      reply: new Error('Case not found'),
      holds: NIGHTJAR,
      notice: NOT_SWITCHED
    },
    {
      outcome: 'happens but its answer is lost',
      reply: new Error('connection reset'),
      holds: KESTREL,
      notice: null
    }
  ] as const)(
    'names the Case the app holds and captures into it when the switch $outcome',
    async ({ reply, holds, notice }) => {
      vi.mocked(activateCase).mockImplementation(async () => {
        appHolds(holds)
        if (reply instanceof Error) throw reply
        return reply
      })
      await renderPopup()
      await pickKestrel()

      // The background reads its Selectors and ignore rules again whichever Case the app holds.
      await waitFor(() => expect(sentMessages.some((m) => m.type === 'CASE_ACTIVATED')).toBe(true))
      expect(trigger(new RegExp(holds.name)).disabled).toBe(false)
      expect(screen.queryByRole('alert')?.textContent ?? null).toBe(notice)

      fireEvent.click(await captureNow())
      await waitFor(() => expect(capturedInto()).toEqual([holds.id]))
      expect(vi.mocked(checkVpnWarning)).toHaveBeenCalledExactlyOnceWith(holds.id)
      expect(screen.queryByRole('alert')).toBeNull()
    }
  )

  // The reviewer's sequence on #2427.
  it('starts nothing for a Capture now pressed before the switch is answered', async () => {
    vi.mocked(checkVpnWarning).mockImplementation(async (caseId) => ({
      caseId,
      warn: true,
      canMute: false
    }))
    const held = holdReply()
    await renderPopup()
    const press = await captureNow()
    await pickKestrel()

    await act(async () => void fireEvent.click(press))
    expect(vi.mocked(checkVpnWarning)).not.toHaveBeenCalled()
    expect((screen.getByRole('button', { name: 'Switching' }) as HTMLButtonElement).disabled).toBe(
      true
    )
    // The app has not said it switched, so the popup does not name Kestrel yet.
    expect(trigger(/Operation Nightjar/).disabled).toBe(true)

    appHolds(KESTREL)
    await act(async () => held.reply({ status: 'ok', case: KESTREL }))
    expect(screen.queryByRole('alertdialog')).toBeNull()

    fireEvent.click(await captureNow())
    fireEvent.click(await screen.findByRole('button', { name: 'Continue' }))
    await waitFor(() => expect(capturedInto()).toEqual(['case-b']))
    expect(trigger(/Kestrel/)).toBeTruthy()
    expect(vi.mocked(checkVpnWarning)).toHaveBeenCalledExactlyOnceWith('case-b')
    expect(vi.mocked(answerVpnWarning)).toHaveBeenCalledExactlyOnceWith({
      caseId: 'case-b',
      choice: 'continue',
      answerId: expect.any(String)
    })
  })

  // Each click lands before the popup draws again, so no button is disabled yet.
  it('starts one switch and no Capture for clicks made before the popup draws the first', async () => {
    const held = holdReply()
    await renderPopup()
    const press = await captureNow()
    fireEvent.click(trigger(/Operation Nightjar/))
    const [nightjar, kestrel] = screen.getAllByRole('menuitem')
    act(() => {
      kestrel.click()
      nightjar.click()
      press.click()
    })

    appHolds(KESTREL)
    await act(async () => held.reply({ status: 'ok', case: KESTREL }))
    expect(vi.mocked(activateCase)).toHaveBeenCalledTimes(1)
    expect(vi.mocked(checkVpnWarning)).not.toHaveBeenCalled()
    expect(await captureNow()).toBeTruthy()
    expect(trigger(/Kestrel/).disabled).toBe(false)
  })

  it('lets a Case be picked again after a refused switch', async () => {
    vi.mocked(activateCase).mockResolvedValueOnce({ status: 'refused', case: NIGHTJAR })
    await renderPopup()
    await pickKestrel()
    expect(await screen.findByText(REFUSED)).toBeTruthy()

    // The launched browser has closed, so the app accepts the next one.
    await pickKestrel()
    expect(await screen.findByRole('button', { name: /Kestrel/ })).toBeTruthy()
    expect(screen.queryByRole('alert')).toBeNull()
  })

  describe('with no Active Case yet', () => {
    beforeEach(() => appHolds(null))

    async function pickFromList(): Promise<void> {
      fireEvent.click(await screen.findByRole('button', { name: /Select a case/ }))
      fireEvent.click(screen.getByRole('option', { name: /Kestrel/ }))
    }

    it('holds the select until the app answers, then names the Case', async () => {
      const held = holdReply()
      await renderPopup()
      await pickFromList()
      expect(trigger(/Switching/).disabled).toBe(true)
      expect(screen.queryByText('Active Case')).toBeNull()

      appHolds(KESTREL)
      await act(async () => held.reply({ status: 'ok', case: KESTREL }))
      expect(await screen.findByText('Active Case')).toBeTruthy()
      expect(trigger(/Kestrel/)).toBeTruthy()
    })

    it('still names no Case when the switch fails, says so and offers the select again', async () => {
      vi.mocked(activateCase).mockRejectedValue(new Error('Case not found'))
      await renderPopup()
      await pickFromList()

      expect((await screen.findByRole('alert')).textContent).toBe(NOT_SWITCHED)
      expect(screen.getByText('No case selected')).toBeTruthy()
      expect(trigger(/Select a case/).disabled).toBe(false)
    })
  })

  describe('with no answer at all', () => {
    afterEach(() => {
      vi.useRealTimers()
    })

    it('names no Case after 10 s for each answer, and Retry reads the one the app holds', async () => {
      const held = holdReply()
      await renderPopup()
      fireEvent.click(await screen.findByRole('button', { name: /Operation Nightjar/ }))
      vi.mocked(getStatus).mockReturnValue(new Promise(() => undefined))
      vi.useFakeTimers()
      fireEvent.click(screen.getByRole('menuitem', { name: /Kestrel/ }))
      const [, signal] = vi.mocked(activateCase).mock.calls[0]

      await act(() => vi.advanceTimersByTimeAsync(9_999))
      expect(signal.aborted).toBe(false)
      await act(() => vi.advanceTimersByTimeAsync(1))
      // A request still waiting for its token cannot go out after the popup gives up on it.
      expect(signal.aborted).toBe(true)
      expect(screen.getByRole('button', { name: 'Switching' })).toBeTruthy()
      await act(() => vi.advanceTimersByTimeAsync(10_000))
      expect(screen.getByText("Can't reach the Birdbrain app")).toBeTruthy()
      expect(screen.queryByText('Operation Nightjar')).toBeNull()

      // A reply this late names nothing.
      await act(async () => held.reply({ status: 'ok', case: KESTREL }))
      expect(screen.queryByText('Kestrel')).toBeNull()

      vi.useRealTimers()
      appHolds(KESTREL)
      fireEvent.click(screen.getByRole('button', { name: 'Retry connection' }))
      fireEvent.click(await captureNow())
      await waitFor(() => expect(capturedInto()).toEqual(['case-b']))
      expect(trigger(/Kestrel/).disabled).toBe(false)
    })

    it('keeps the Case the app still holds when only the switch went unanswered', async () => {
      holdReply()
      await renderPopup()
      fireEvent.click(await screen.findByRole('button', { name: /Operation Nightjar/ }))
      vi.useFakeTimers()
      fireEvent.click(screen.getByRole('menuitem', { name: /Kestrel/ }))
      await act(() => vi.advanceTimersByTimeAsync(10_000))

      expect(screen.getByRole('alert').textContent).toBe(NOT_SWITCHED)
      expect(trigger(/Operation Nightjar/).disabled).toBe(false)
      expect(screen.getByRole('button', { name: 'Capture now' })).toBeTruthy()
    })
  })

  // #2516: the background's copy of the Active Case is read again only when the popup says so.
  it('tells the background on Retry after a switch whose status check failed', async () => {
    vi.mocked(activateCase).mockImplementation(async () => {
      vi.mocked(getStatus).mockRejectedValueOnce(new Error('ECONNRESET'))
      appHolds(KESTREL)
      return { status: 'ok', case: KESTREL }
    })
    await renderPopup()
    await pickKestrel()

    expect(await screen.findByText("Can't reach the Birdbrain app")).toBeTruthy()
    const types = () => sentMessages.map((m) => m.type)
    expect(types()).not.toContain('CASE_ACTIVATED')

    fireEvent.click(screen.getByRole('button', { name: 'Retry connection' }))
    expect(await screen.findByText('Active Case')).toBeTruthy()
    await waitFor(() => expect(types()).toContain('CASE_ACTIVATED'))
    // Asked after the background has read the app again, so it counts the new Case's Selectors.
    await waitFor(() =>
      expect(types().lastIndexOf('GET_PAGE_STATUS')).toBeGreaterThan(
        types().indexOf('CASE_ACTIVATED')
      )
    )
    expect(trigger(/Kestrel/).disabled).toBe(false)
  })
})

describe('popup page status', () => {
  it('uses the shipped bitmap and type colors for both selected and other cases', async () => {
    await renderPopup()
    fireEvent.click(await screen.findByRole('button', { name: /Operation Nightjar/ }))
    expect(document.querySelector('img')?.getAttribute('src')).toBe('/icons/icon-48.png')
    const rows = screen.getAllByRole('menuitem')
    expect((rows[0].firstElementChild as HTMLElement).style.background).toBe('rgb(245, 158, 11)')
    expect((rows[1].firstElementChild as HTMLElement).style.background).toBe('rgb(14, 165, 233)')
  })

  it('hides Capture now in the just-captured state', async () => {
    vi.mocked(getStatus).mockResolvedValue(status({ sessionActive: true }))
    backgroundReplies = {
      GET_PAGE_STATUS: pageStatus({ lastCapture: { at: Date.now(), manifestIndex: 42 } })
    }
    await renderPopup()
    expect(await screen.findByText('Captured just now')).toBeTruthy()
    expect(screen.queryByRole('button', { name: 'Capture now' })).toBeNull()
    expect(screen.getByRole('button', { name: 'Stop session' })).toBeTruthy()
  })

  it('does not invent an uncaptured result when stored lookup fails', async () => {
    backgroundReplies = { GET_PAGE_STATUS: pageStatus({ lookupFailed: true }) }
    await renderPopup()
    expect(await screen.findByText('Capture status unavailable')).toBeTruthy()
    expect(screen.getByText('Reopen the popup to retry.')).toBeTruthy()
  })

  it('hides Capture now and says why when the page is ignored by an operator rule', async () => {
    backgroundReplies = {
      GET_PAGE_STATUS: pageStatus({ blocked: { reason: 'user', pattern: 'secret.example.*' } })
    }
    await renderPopup()

    expect(await screen.findByText("This page can't be captured")).toBeTruthy()
    expect(screen.getByText('Ignored by your rule secret.example.*')).toBeTruthy()
    expect(screen.getByText("Selectors don't run on ignored pages.")).toBeTruthy()
    expect(screen.queryByRole('button', { name: 'Capture now' })).toBeNull()
    expect(screen.getByText('For a scrolling screenshot, right-click the page.')).toBeTruthy()
    expect(screen.queryByRole('button', { name: /^Stop/ })).toBeNull()
  })

  it('names the built-in scheme list rather than a pattern for a chrome:// page', async () => {
    backgroundReplies = {
      GET_PAGE_STATUS: pageStatus({ blocked: { reason: 'default', pattern: null } })
    }
    await renderPopup()

    expect(await screen.findByText("This page can't be captured")).toBeTruthy()
    expect(
      screen.getByText('Browser pages, extension pages and local files are never captured.')
    ).toBeTruthy()
  })

  it('reports a stored capture with its manifest index', async () => {
    const at = Date.now() - 4 * 60 * 1000
    backgroundReplies = {
      GET_PAGE_STATUS: pageStatus({ lastCapture: { at, manifestIndex: 36 } })
    }
    await renderPopup()

    expect(await screen.findByText('Captured 4 min ago')).toBeTruthy()
    expect(screen.getByText('MHTML · sha256 recorded · index #36')).toBeTruthy()
  })

  it('invites a capture after the stored lookup finds none', async () => {
    await renderPopup()

    const text = await screen.findByText('Not captured yet')
    expect(screen.queryByText('Right-click to capture this page.')).toBeNull()
    expect(screen.getByRole('button', { name: 'Capture now' })).toBeTruthy()
    // No empty line between the page status and the selector summary.
    expect(text.parentElement!.nextElementSibling!.textContent).toBe(
      'No selectors set for this case.'
    )
  })

  it('names a tab with no page and draws no second line', async () => {
    backgroundReplies = { GET_PAGE_STATUS: pageStatus({ url: null }) }
    await renderPopup()

    const text = await screen.findByText('No page to capture')
    expect(screen.queryByText('Open a page in this tab first.')).toBeNull()
    expect(text.parentElement!.nextElementSibling!.textContent).toBe(
      'For a scrolling screenshot, right-click the page.'
    )
  })

  it('says the status is unavailable rather than inventing one when nothing answers', async () => {
    backgroundReplies = {}
    await renderPopup()

    expect(await screen.findByText('Page status unavailable')).toBeTruthy()
    expect(screen.queryByRole('button', { name: 'Capture now' })).toBeNull()
  })

  it('offers no capture and says why while the ignore rules are still loading', async () => {
    // The worker answers blocked: null here only because its pattern list is
    // empty. Offering Capture now would send a page the operator may have
    // excluded, which is the fail-open the pre-filter exists to close.
    backgroundReplies = {
      GET_PAGE_STATUS: pageStatus({ rulesLoaded: false })
    }
    await renderPopup()

    expect(await screen.findByText('Checking this page…')).toBeTruthy()
    expect(screen.getByText('Loading your ignore rules.')).toBeTruthy()
    expect(screen.queryByRole('button', { name: 'Capture now' })).toBeNull()
  })

  it('says nothing about selectors while the ignore rules are still loading', async () => {
    backgroundReplies = {
      GET_PAGE_STATUS: pageStatus({
        rulesLoaded: false,
        selectorSummary: { selectors: 2, hits: 3 },
        activeSelectorCount: 5
      })
    }
    await renderPopup()

    await screen.findByText('Checking this page…')
    expect(screen.queryByText('2 selectors matched · 3 hits on this page')).toBeNull()
  })

  it('summarises the last selector scan of this page', async () => {
    backgroundReplies = {
      GET_PAGE_STATUS: pageStatus({
        selectorSummary: { selectors: 2, hits: 3 },
        activeSelectorCount: 5
      })
    }
    await renderPopup()

    expect(await screen.findByText('2 selectors matched · 3 hits on this page')).toBeTruthy()
  })

  it('sends the capture through the background and reports a client-side block', async () => {
    backgroundReplies = {
      GET_PAGE_STATUS: pageStatus(),
      MANUAL_CAPTURE: {
        started: false,
        blocked: { reason: 'user', pattern: 'secret.example.*' },
        notReady: false
      } satisfies ManualCaptureResponse
    }
    await renderPopup()

    fireEvent.click(await screen.findByRole('button', { name: 'Capture now' }))

    // The popup asks; it never evaluates a pattern itself — that seam is what
    // keeps per-case exclusions (#400) a background-side change.
    await waitFor(() =>
      expect(sentMessages.some((m) => m.type === 'MANUAL_CAPTURE' && m.caseId === 'case-a')).toBe(
        true
      )
    )
    expect(
      await screen.findByText('Not captured: ignored by your rule secret.example.*')
    ).toBeTruthy()
  })

  it.each<[string, ManualCaptureResponse | undefined, string]>([
    [
      'the background does not answer',
      undefined,
      'Not captured: the extension did not answer. Try again.'
    ],
    [
      'the ignore rules are still loading',
      { started: false, blocked: null, notReady: true },
      'Not captured: your ignore rules are still loading. Try again.'
    ],
    [
      'the built-in list blocks the page',
      { started: false, blocked: { reason: 'default', pattern: null }, notReady: false },
      "This page can't be captured."
    ],
    [
      'the tab has no page',
      { started: false, blocked: null, notReady: false },
      'Not captured: this tab has no page.'
    ]
  ])('says why nothing was captured when %s', async (_why, reply, notice) => {
    backgroundReplies = { GET_PAGE_STATUS: pageStatus(), MANUAL_CAPTURE: reply }
    await renderPopup()

    fireEvent.click(await screen.findByRole('button', { name: 'Capture now' }))

    expect((await screen.findByRole('alert')).textContent).toBe(notice)
  })

  it('says so when a capture of the page is already running (#963)', async () => {
    backgroundReplies = {
      GET_PAGE_STATUS: pageStatus(),
      MANUAL_CAPTURE: {
        started: false,
        blocked: null,
        notReady: false,
        alreadyRunning: true
      } satisfies ManualCaptureResponse
    }
    await renderPopup()

    fireEvent.click(await screen.findByRole('button', { name: 'Capture now' }))

    expect(
      await screen.findByText(
        'Not captured: a capture, Tag or Quote in this tab is already running.'
      )
    ).toBeTruthy()
    expect(screen.queryByText('Not captured: this tab has no page.')).toBeNull()
  })

  it('shows the capture in flight once the background accepts it', async () => {
    backgroundReplies = {
      GET_PAGE_STATUS: pageStatus(),
      MANUAL_CAPTURE: {
        started: true,
        blocked: null,
        notReady: false
      } satisfies ManualCaptureResponse
    }
    await renderPopup()

    const button = await screen.findByRole('button', { name: 'Capture now' })
    backgroundReplies.GET_PAGE_STATUS = pageStatus({ capturing: true })
    fireEvent.click(button)

    expect(await screen.findByText('Capturing…')).toBeTruthy()
    expect(screen.queryByText('Serializing page and assets')).toBeNull()
    // A second click must not queue a second capture of the same page.
    expect(screen.queryByRole('button', { name: 'Capture now' })).toBeNull()
    expect(screen.getByRole('button', { name: 'Stop capture' })).toBeTruthy()
  })
})

// Stop capture used to end the Capture Session too, which closes the browser it launched (#2335).
describe('Stop capture and Stop session', () => {
  const STOPPING = 'Stopping capture before saving.'
  const CAPTURE_NOT_STOPPED = 'Could not stop the capture. Try again.'
  const SESSION_NOT_STOPPED = 'Could not stop the session. Try again.'

  const button = (name: string) => screen.queryByRole('button', { name })
  const stops = () => screen.queryAllByRole('button', { name: /^Stop/ }).map((b) => b.textContent)
  const sent = (type: string) => sentMessages.filter((m) => m.type === type)
  const alerts = () => screen.queryAllByRole('alert').map((a) => a.textContent)
  const dot = () => screen.getByRole('status').getAttribute('aria-label')
  const click = (name: string) =>
    act(async () => void fireEvent.click(screen.getByRole('button', { name })))

  async function openPopup(on: { session: boolean; capture: boolean }): Promise<void> {
    vi.mocked(getStatus).mockResolvedValue(status({ sessionActive: on.session }))
    backgroundReplies = {
      GET_PAGE_STATUS: pageStatus({ capturing: on.capture }),
      STOP_CAPTURE: { message: STOPPING }
    }
    await renderPopup()
    await screen.findByText(on.capture ? 'Capturing…' : 'Not captured yet')
  }

  it.each([
    { session: true, capture: true, offered: ['Stop capture', 'Stop session'] },
    { session: true, capture: false, offered: ['Stop session'] },
    { session: false, capture: true, offered: ['Stop capture'] },
    { session: false, capture: false, offered: [] }
  ])(
    'offers $offered with session: $session and Capture: $capture',
    async ({ offered, ...running }) => {
      await openPopup(running)
      expect(stops()).toEqual(offered)
    }
  )

  // A pointer press counts one click, and a key press on the focused button none.
  it.each([
    ['a pointer', 1],
    ['a key', 0]
  ])(
    'stops the Capture alone on one press from %s, leaving the session running',
    async (_from, detail) => {
      await openPopup({ session: true, capture: true })
      await act(
        async () =>
          void fireEvent.click(screen.getByRole('button', { name: 'Stop capture' }), { detail })
      )

      expect(sent('STOP_CAPTURE')).toEqual([{ type: 'STOP_CAPTURE', tabId: 7 }])
      expect(alerts()).toEqual([STOPPING])
      expect(vi.mocked(stopSession)).not.toHaveBeenCalled()
      expect(sent('SESSION_STOPPED')).toEqual([])
      expect(dot()).toBe('Session running')
      expect(button('Stop session')).toBeTruthy()
    }
  )

  it('stops the session alone and leaves the Capture running', async () => {
    await openPopup({ session: true, capture: true })
    await click('Stop session')

    expect(vi.mocked(stopSession)).toHaveBeenCalledTimes(1)
    expect(sent('SESSION_STOPPED')).toHaveLength(1)
    expect(sent('STOP_CAPTURE')).toEqual([])
    expect(dot()).toBe('Connected')
    expect(stops()).toEqual(['Stop capture'])
  })

  // jsdom lays nothing out, so this pins what the places follow from: Stop capture has its own
  // container, and Stop session keeps its element and its column whatever else is on screen.
  it('does not move Stop session to where Stop capture was when the Capture ends', async () => {
    await openPopup({ session: true, capture: false })
    const stopSessionButton = button('Stop session')!
    const { className } = stopSessionButton
    const row = stopSessionButton.parentElement!
    expect(row.className).toContain('grid-cols-2')
    expect(button('Capture now')!.className).toContain('col-start-2')
    const unmoved = () => {
      expect(button('Stop session')).toBe(stopSessionButton)
      expect(row.firstElementChild).toBe(stopSessionButton)
      expect(stopSessionButton.className).toBe(className)
    }

    vi.useFakeTimers()
    try {
      backgroundReplies.MANUAL_CAPTURE = { started: true, blocked: null, notReady: false }
      backgroundReplies.GET_PAGE_STATUS = pageStatus({ capturing: true })
      await click('Capture now')
      const stopCapture = button('Stop capture')!
      const place = stopCapture.parentElement!
      expect(place.contains(row) || row.contains(place)).toBe(false)
      expect(row.childElementCount).toBe(1)
      unmoved()

      await click('Stop capture')
      backgroundReplies.GET_PAGE_STATUS = pageStatus()
      await act(() => vi.advanceTimersByTimeAsync(800))
      expect(button('Stop capture')).toBeNull()
      expect(place.isConnected).toBe(true)
      expect(place.querySelector('button')).toBeNull()
      unmoved()

      // The second click of a double press, on what is left of the button it was meant for.
      await act(async () => {
        fireEvent.click(stopCapture)
        fireEvent.click(place)
      })
      expect(sent('STOP_CAPTURE')).toHaveLength(1)
      expect(vi.mocked(stopSession)).not.toHaveBeenCalled()
    } finally {
      vi.useRealTimers()
    }
  })

  it('asks again, and only for the Capture, when Stop capture is pressed twice', async () => {
    await openPopup({ session: true, capture: true })
    await click('Stop capture')
    await click('Stop capture')

    expect(sent('STOP_CAPTURE')).toHaveLength(2)
    expect(alerts()).toEqual([STOPPING])
    expect(vi.mocked(stopSession)).not.toHaveBeenCalled()
    expect(dot()).toBe('Session running')
  })

  // #2556: the first Case menu row lies over Stop capture until a pick closes the menu, and Retry
  // connection is where Stop capture is drawn once the popup reconnects. The second click of a
  // double click reaches what is under the pointer then with a count of two. jsdom lays nothing
  // out, so each test sends both clicks itself.
  describe('the second click of a double click', () => {
    const press = (target: HTMLElement, detail: number) =>
      act(async () => void fireEvent.click(target, { detail }))
    const second = () => press(screen.getByRole('button', { name: 'Stop capture' }), 2)

    it('picks the Case from a menu row and leaves the Capture running on a triple click', async () => {
      const KESTREL = { id: 'case-b', name: 'Kestrel' }
      vi.mocked(activateCase).mockImplementation(async () => {
        vi.mocked(getStatus).mockResolvedValue(status({ activeCase: KESTREL, sessionActive: true }))
        return { status: 'ok', case: KESTREL }
      })
      await openPopup({ session: true, capture: true })
      fireEvent.click(screen.getByRole('button', { name: /Operation Nightjar/ }))
      await press(screen.getByRole('menuitem', { name: /Kestrel/ }), 1)
      expect(screen.queryByRole('menu')).toBeNull()
      await second()
      await press(screen.getByRole('button', { name: 'Stop capture' }), 3)

      expect(vi.mocked(activateCase)).toHaveBeenCalledWith('case-b', expect.any(AbortSignal))
      expect(await screen.findByRole('button', { name: /Kestrel/ })).toBeTruthy()
      expect(sent('STOP_CAPTURE')).toEqual([])
      expect(alerts()).toEqual([])
      expect(stops()).toEqual(['Stop capture', 'Stop session'])
    })

    it('reconnects from Retry connection and leaves the Capture running', async () => {
      vi.mocked(getStatus).mockResolvedValue(status({ sessionActive: true }))
      vi.mocked(getStatus).mockRejectedValueOnce(new Error('ECONNREFUSED'))
      backgroundReplies = {
        GET_PAGE_STATUS: pageStatus({ capturing: true }),
        STOP_CAPTURE: { message: STOPPING }
      }
      await renderPopup()
      await press(await screen.findByRole('button', { name: 'Retry connection' }), 1)
      await screen.findByRole('button', { name: 'Stop capture' })
      await second()

      expect(sent('STOP_CAPTURE')).toEqual([])
      expect(alerts()).toEqual([])
      expect(stops()).toEqual(['Stop capture', 'Stop session'])
    })

    it('asks once when the double click is on Stop capture itself', async () => {
      await openPopup({ session: true, capture: true })
      await press(screen.getByRole('button', { name: 'Stop capture' }), 1)
      await second()

      expect(sent('STOP_CAPTURE')).toEqual([{ type: 'STOP_CAPTURE', tabId: 7 }])
      expect(vi.mocked(stopSession)).not.toHaveBeenCalled()
    })

    // The menu lies over the action row too. The refusal it leaves on screen would be cleared by
    // either button, so a click that got past the guard shows there as well.
    it.each(['Stop session', 'Capture now'])(
      'picks the Case from a menu row and does nothing on %s',
      async (name) => {
        const REFUSED =
          'Not switched to Kestrel. Birdbrain stays in Operation Nightjar while a browser it launched is open.'
        vi.mocked(activateCase).mockResolvedValue({
          status: 'refused',
          case: { id: 'case-a', name: 'Operation Nightjar' }
        })
        await openPopup({ session: true, capture: false })
        fireEvent.click(screen.getByRole('button', { name: /Operation Nightjar/ }))
        await press(screen.getByRole('menuitem', { name: /Kestrel/ }), 1)
        expect(alerts()).toEqual([REFUSED])
        const before = [...sentMessages]
        await press(screen.getByRole('button', { name }), 2)

        expect(sentMessages).toEqual(before)
        expect(vi.mocked(stopSession)).not.toHaveBeenCalled()
        expect(vi.mocked(checkVpnWarning)).not.toHaveBeenCalled()
        expect(alerts()).toEqual([REFUSED])
        expect(dot()).toBe('Session running')
        expect((button(name) as HTMLButtonElement).disabled).toBe(false)
      }
    )
  })

  it.each([
    ['a pointer', 1],
    ['a key', 0]
  ])('stops the session once on one press from %s', async (_from, detail) => {
    await openPopup({ session: true, capture: false })
    await act(async () => void fireEvent.click(button('Stop session')!, { detail }))

    expect(vi.mocked(stopSession)).toHaveBeenCalledTimes(1)
    expect(sent('SESSION_STOPPED')).toHaveLength(1)
    expect(dot()).toBe('Connected')
    expect(button('Stop session')).toBeNull()
  })

  it.each([
    ['a pointer', 1],
    ['a key', 0]
  ])('captures the page once on one press of Capture now from %s', async (_from, detail) => {
    await openPopup({ session: true, capture: false })
    backgroundReplies.MANUAL_CAPTURE = { started: true, blocked: null, notReady: false }
    await act(async () => void fireEvent.click(button('Capture now')!, { detail }))

    expect(vi.mocked(checkVpnWarning)).toHaveBeenCalledTimes(1)
    expect(sent('MANUAL_CAPTURE')).toEqual([{ type: 'MANUAL_CAPTURE', tabId: 7, caseId: 'case-a' }])
    expect(alerts()).toEqual([])
  })

  it.each([
    ['the background does not answer', () => delete backgroundReplies.STOP_CAPTURE],
    [
      'the tab cannot be read',
      () => void (chrome.tabs.query = ((_q: unknown, cb: (t: []) => void) => cb([])) as never)
    ]
  ])('says the Capture could not be stopped when %s', async (_why, breakStop) => {
    await openPopup({ session: true, capture: true })
    breakStop()
    await click('Stop capture')

    expect(alerts()).toEqual([CAPTURE_NOT_STOPPED])
    expect(vi.mocked(stopSession)).not.toHaveBeenCalled()
    expect(dot()).toBe('Session running')
  })

  it('shows the session running after a failed Stop session, until one succeeds', async () => {
    vi.mocked(stopSession).mockRejectedValueOnce(new Error('offline'))
    await openPopup({ session: true, capture: true })
    await click('Stop session')
    expect(alerts()).toEqual([SESSION_NOT_STOPPED])
    expect(sent('SESSION_STOPPED')).toEqual([])
    expect(dot()).toBe('Session running')
    expect((button('Stop session') as HTMLButtonElement).disabled).toBe(false)

    // Each action keeps its own message.
    await click('Stop capture')
    expect(alerts()).toEqual([STOPPING, SESSION_NOT_STOPPED])

    await click('Stop session')
    expect(alerts()).toEqual([STOPPING])
    expect(dot()).toBe('Connected')
  })

  describe('around a Case switch', () => {
    const NIGHTJAR = { id: 'case-a', name: 'Operation Nightjar' }
    const REFUSED =
      'Not switched to Kestrel. Birdbrain stays in Operation Nightjar while a browser it launched is open.'
    const NOT_SWITCHED = 'Birdbrain did not switch to Kestrel.'

    function held<T>(): { promise: Promise<T>; answer: (value: T) => void } {
      let answer!: (value: T) => void
      const promise = new Promise<T>((resolve) => (answer = resolve))
      return { promise, answer }
    }

    const pickKestrel = () =>
      act(async () => {
        fireEvent.click(screen.getByRole('button', { name: /Operation Nightjar/ }))
        fireEvent.click(await screen.findByRole('menuitem', { name: /Kestrel/ }))
      })

    beforeEach(() => {
      vi.mocked(activateCase).mockResolvedValue({ status: 'refused', case: NIGHTJAR })
    })

    it('drops the launched-browser refusal once Stop session has closed that browser', async () => {
      await openPopup({ session: true, capture: false })
      await pickKestrel()
      expect(alerts()).toEqual([REFUSED])

      vi.mocked(stopSession).mockRejectedValueOnce(new Error('offline'))
      await click('Stop session')
      expect(alerts()).toEqual([REFUSED, SESSION_NOT_STOPPED])

      await click('Stop session')
      expect(alerts()).toEqual([])
    })

    it('keeps the session stopped when the status the switch waits for arrives after it', async () => {
      await openPopup({ session: true, capture: false })
      const late = held<CaptureServerStatus>()
      vi.mocked(getStatus).mockReturnValue(late.promise)
      await pickKestrel()

      await click('Stop session')
      expect(dot()).toBe('Connected')
      // Written before the app stopped the session.
      await act(async () => late.answer(status({ sessionActive: true })))

      expect(dot()).toBe('Connected')
      expect(stops()).toEqual([])
      // The browser that held the Case has closed, so the refusal no longer names it.
      expect(alerts()).toEqual([NOT_SWITCHED])
    })

    it('stops the session while the switch is unanswered, then follows the switch', async () => {
      const reply = held<Awaited<ReturnType<typeof activateCase>>>()
      vi.mocked(activateCase).mockReturnValue(reply.promise)
      await openPopup({ session: true, capture: false })
      await pickKestrel()

      await click('Stop session')
      expect(vi.mocked(stopSession)).toHaveBeenCalledTimes(1)
      expect(dot()).toBe('Connected')

      const KESTREL = { id: 'case-b', name: 'Kestrel' }
      vi.mocked(getStatus).mockResolvedValue(status({ activeCase: KESTREL }))
      await act(async () => reply.answer({ status: 'ok', case: KESTREL }))
      expect(screen.getByRole('button', { name: /Kestrel/ })).toBeTruthy()
      expect(alerts()).toEqual([])
      expect(stops()).toEqual([])
    })

    it('keeps the session stopped when the answer to Retry arrives after it', async () => {
      await openPopup({ session: true, capture: false })
      const stop = held<Awaited<ReturnType<typeof stopSession>>>()
      vi.mocked(stopSession).mockReturnValue(stop.promise)
      await click('Stop session')
      vi.mocked(getStatus).mockRejectedValue(new Error('offline'))
      await pickKestrel()

      const late = held<CaptureServerStatus>()
      vi.mocked(getStatus).mockReturnValue(late.promise)
      await click('Retry connection')
      await act(async () => stop.answer({ status: 'ok', sessionActive: false }))
      await act(async () => late.answer(status({ sessionActive: true })))

      expect(dot()).toBe('Connected')
      expect(stops()).toEqual([])
    })

    it('offers Stop session for a session the switch finds was started in the app', async () => {
      await openPopup({ session: false, capture: false })
      vi.mocked(getStatus).mockResolvedValue(status({ sessionActive: true }))
      await pickKestrel()

      expect(stops()).toEqual(['Stop session'])
    })
  })
})

// #2379, frame 5 of the accepted drawing on #1500.
describe('a browser that is not paired', () => {
  const NOT_PAIRED = { running: true, paired: false, protocol: 1, theme: 'light' } as const

  it('shows how to pair, and nothing of any Case', async () => {
    vi.mocked(getStatus).mockResolvedValue(NOT_PAIRED)
    await renderPopup()

    expect(await screen.findByText('Pair with Birdbrain')).toBeTruthy()
    expect(
      screen.getByText(
        /In Birdbrain, open Settings, Browser extension, and enter the code it shows/
      )
    ).toBeTruthy()
    expect(screen.getByRole('status', { name: 'Not paired' })).toBeTruthy()
    expect(vi.mocked(getCases)).not.toHaveBeenCalled()
    expect(document.documentElement.classList.contains('dark')).toBe(false)

    fireEvent.click(screen.getByRole('button', { name: 'Open options' }))
    expect(openOptionsPage).toHaveBeenCalledOnce()
  })

  it('shows it too when the pairing is removed while the popup is open', async () => {
    await renderPopup()
    fireEvent.click(await screen.findByRole('button', { name: /Operation Nightjar/ }))
    vi.mocked(activateCase).mockRejectedValue(new Error('not paired'))
    vi.mocked(getStatus).mockResolvedValue(NOT_PAIRED)
    fireEvent.click(await screen.findByText('Kestrel'))

    expect(await screen.findByText('Pair with Birdbrain')).toBeTruthy()
  })
})

// #2379, frame 3 of the accepted drawing on #1500.
describe('an app of another version', () => {
  const MISMATCHED = { running: true, paired: false, protocol: 2, theme: 'light' } as const

  it('asks for a reload, ahead of pairing, and offers no Capture', async () => {
    vi.mocked(getStatus).mockResolvedValue(MISMATCHED)
    await renderPopup()

    expect(await screen.findByText('Reload Birdbrain Capture')).toBeTruthy()
    expect(document.body.textContent).toContain(
      "The Companion's version does not match Birdbrain. " +
        'Reload Birdbrain Capture at chrome://extensions. Captures are refused until then.'
    )
    expect(screen.getByRole('status', { name: 'Reload needed' })).toBeTruthy()
    expect(screen.queryByText('Pair with Birdbrain')).toBeNull()
    expect(screen.queryByRole('button', { name: 'Capture now' })).toBeNull()
    expect(vi.mocked(getCases)).not.toHaveBeenCalled()
  })

  it('does so too when the app changed while the popup was open', async () => {
    await renderPopup()
    fireEvent.click(await screen.findByRole('button', { name: /Operation Nightjar/ }))
    vi.mocked(activateCase).mockRejectedValue(new Error('another version'))
    vi.mocked(getStatus).mockResolvedValue(MISMATCHED)
    fireEvent.click(await screen.findByText('Kestrel'))
    expect(await screen.findByText('Reload Birdbrain Capture')).toBeTruthy()
  })
})

describe('no Operator name saved in the app (#2748)', () => {
  const UNANSWERED = 'Not captured. Birdbrain did not answer, so nothing was sent. Try again.'
  const NAMELESS = status({ operatorNameSaved: false })
  const setName = () => screen.findByRole('button', { name: 'Set Operator name' })
  const captureNow = () => screen.findByRole('button', { name: 'Capture now' })
  const captures = () => sentMessages.filter((m) => m.type === 'MANUAL_CAPTURE')

  function expectNothingSent(): void {
    expect(captures()).toEqual([])
    expect(vi.mocked(checkVpnWarning)).not.toHaveBeenCalled()
  }

  it('shows the sentence and a button to the setting in place of Capture now', async () => {
    vi.mocked(getStatus).mockResolvedValue(NAMELESS)
    await renderPopup()

    fireEvent.click(await setName())
    expect(createdTabs).toEqual(['birdbrain://settings?section=operator'])
    expect(screen.getByRole('alert').textContent).toBe(NO_OPERATOR_NAME)
    expect(screen.queryByRole('button', { name: 'Capture now' })).toBeNull()
    // The page status and the Case menu are as before.
    expect(screen.getByText('Not captured yet')).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: /Operation Nightjar/ }))
    expect(screen.getByRole('menuitem', { name: /Kestrel/ })).toBeTruthy()
  })

  it.each([
    ['blocked', { blocked: { reason: 'user', pattern: 'example.net' } as const }],
    ['being captured', { capturing: true }],
    ['just captured', { lastCapture: { at: Date.now(), manifestIndex: 1 } }]
  ])('says nothing on a page that is %s, where Capture now would not show', async (_s, page) => {
    backgroundReplies.GET_PAGE_STATUS = pageStatus(page)
    vi.mocked(getStatus).mockResolvedValue(NAMELESS)
    await renderPopup()
    await screen.findByText('Active Case')

    expect(screen.queryByText(NO_OPERATOR_NAME)).toBeNull()
    expect(screen.queryByRole('button', { name: 'Set Operator name' })).toBeNull()
  })

  it.each([
    ['says a name is saved', status({ operatorNameSaved: true })],
    ['does not send the field', status()]
  ])('keeps Capture now and sends the Capture when the app %s', async (_what, answer) => {
    vi.mocked(getStatus).mockResolvedValue(answer)
    await renderPopup()
    fireEvent.click(await captureNow())

    await waitFor(() => expect(captures()).toHaveLength(1))
    expect(screen.queryByText(NO_OPERATOR_NAME)).toBeNull()
  })

  it('still stops a session', async () => {
    vi.mocked(getStatus).mockResolvedValue({ ...NAMELESS, sessionActive: true })
    await renderPopup()
    await setName()
    fireEvent.click(screen.getByRole('button', { name: 'Stop session' }))

    await waitFor(() => expect(vi.mocked(stopSession)).toHaveBeenCalledOnce())
  })

  it('sends nothing, not even the VPN check, when the press finds the name gone', async () => {
    await renderPopup()
    const press = await captureNow()
    vi.mocked(getStatus).mockResolvedValue(NAMELESS)
    fireEvent.click(press)

    // The second click of a double click lands on the button that took Capture now's place.
    fireEvent.click(await setName(), { detail: 2 })
    expect(createdTabs).toEqual([])
    expect(screen.getByRole('alert').textContent).toBe(NO_OPERATOR_NAME)
    expectNothingSent()
  })

  it('follows the name through a Case switch', async () => {
    vi.mocked(getStatus).mockResolvedValue(NAMELESS)
    await renderPopup()
    await setName()
    // activateCase's mock leaves the app with a status that no longer says no.
    fireEvent.click(screen.getByRole('button', { name: /Operation Nightjar/ }))
    fireEvent.click(screen.getByRole('menuitem', { name: /Kestrel/ }))

    expect(await captureNow()).toBeTruthy()
    expect(screen.queryByText(NO_OPERATOR_NAME)).toBeNull()
  })

  describe('when the status a press asks for', () => {
    afterEach(() => {
      vi.useRealTimers()
    })

    it('fails, sends nothing and says so', async () => {
      await renderPopup()
      const press = await captureNow()
      vi.mocked(getStatus).mockRejectedValue(new Error('offline'))
      fireEvent.click(press)

      expect(await screen.findByText(UNANSWERED)).toBeTruthy()
      expect(await captureNow()).toBeTruthy()
      expectNothingSent()
    })

    it('says the pairing is gone, shows how to pair', async () => {
      await renderPopup()
      const press = await captureNow()
      vi.mocked(getStatus).mockResolvedValue({
        running: true,
        paired: false,
        protocol: 1,
        theme: 'dark'
      })
      fireEvent.click(press)

      expect(await screen.findByText('Pair with Birdbrain')).toBeTruthy()
      expectNothingSent()
    })

    it('is late, gives up at 10 s and sends nothing when it then comes', async () => {
      await renderPopup()
      const press = await captureNow()
      let answer!: (value: CaptureServerStatus) => void
      vi.mocked(getStatus).mockReturnValue(new Promise((resolve) => (answer = resolve)))
      vi.useFakeTimers()

      fireEvent.click(press)
      await act(() => vi.advanceTimersByTimeAsync(9_999))
      expect(screen.getByRole('button', { name: 'Checking' })).toBeTruthy()
      await act(() => vi.advanceTimersByTimeAsync(1))
      expect(screen.getByText(UNANSWERED)).toBeTruthy()

      await act(async () => answer(status()))
      await act(() => vi.advanceTimersByTimeAsync(0))
      expectNothingSent()
    })

    it('comes after another Case is picked, sends nothing', async () => {
      await renderPopup()
      const press = await captureNow()
      let answer!: (value: CaptureServerStatus) => void
      vi.mocked(getStatus).mockReturnValueOnce(new Promise((resolve) => (answer = resolve)))
      fireEvent.click(press)
      await screen.findByRole('button', { name: 'Checking' })

      fireEvent.click(screen.getByRole('button', { name: /Operation Nightjar/ }))
      fireEvent.click(screen.getByRole('menuitem', { name: /Kestrel/ }))
      expect(await screen.findByText('Not captured. Nothing was sent.')).toBeTruthy()
      await act(async () => answer(NAMELESS))

      // The late answer describes the app before the switch, so it changes nothing shown.
      expect(await captureNow()).toBeTruthy()
      expect(screen.queryByText(NO_OPERATOR_NAME)).toBeNull()
      expectNothingSent()
    })
  })
})
