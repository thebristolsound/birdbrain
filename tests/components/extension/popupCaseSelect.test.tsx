// @vitest-environment jsdom
// The rebuilt extension popup (#387): the "Logging to" case select over the one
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

const CASES: CaptureServerCase[] = [
  { id: 'case-a', name: 'Operation Nightjar', captureCount: 12, type: 'crypto' },
  { id: 'case-b', name: 'Kestrel', captureCount: 3, type: 'malware' }
]

const CLEAN_URL = 'https://cracked-forum.example.net/threads/88213'

function status(overrides: Partial<CaptureServerStatus> = {}): CaptureServerStatus {
  return {
    running: true,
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

    expect(await screen.findByText('Logging to')).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: /Operation Nightjar/ }))

    const menu = screen.getByRole('menu')
    expect(within(menu).getByText('Set active case')).toBeTruthy()
    expect(within(menu).getByRole('menuitem', { name: /Kestrel/ })).toBeTruthy()
    // The footnote is the whole reason per-tab binding was withdrawn: there is
    // one active case and the app follows it.
    expect(
      within(menu).getByText('One active case — switching here switches the Birdbrain app too.')
    ).toBeTruthy()
  })

  it('activates the picked case and shows it as the one being logged to', async () => {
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
    // The prototype replaced the old link-out to the app with this control, so
    // there must be no "open the app to choose" escape hatch here.
    fireEvent.click(screen.getByRole('button', { name: /Select a case/ }))
    const list = screen.getByRole('listbox')
    expect(within(list).getByRole('option', { name: /Operation Nightjar/ })).toBeTruthy()

    fireEvent.click(within(list).getByRole('option', { name: /Kestrel/ }))
    await waitFor(() =>
      expect(vi.mocked(activateCase)).toHaveBeenCalledWith('case-b', expect.any(AbortSignal))
    )
    expect(await screen.findByText('Logging to')).toBeTruthy()
  })

  it('says so plainly when the app has no cases yet', async () => {
    vi.mocked(getStatus).mockResolvedValue(status({ activeCase: null }))
    vi.mocked(getCases).mockResolvedValue([])
    await renderPopup()

    expect(await screen.findByText(/No cases yet/)).toBeTruthy()
    expect(screen.queryByRole('button', { name: /Select a case/ })).toBeNull()
  })

  it('points the gear at the extension options page and offers no session toggle', async () => {
    await renderPopup()
    await screen.findByText('Logging to')

    fireEvent.click(screen.getByRole('button', { name: 'Extension options' }))
    expect(openOptionsPage).toHaveBeenCalledTimes(1)
    // The deep link was replaced, not supplemented: app settings are reached
    // from the options page's own footnote now (#406).
    expect(createdTabs).toEqual([])
    expect(screen.getByRole('button', { name: 'Stop session' })).toBeTruthy()
  })

  it('stops an active session', async () => {
    vi.mocked(getStatus).mockResolvedValue(status({ sessionActive: true }))
    await renderPopup()

    fireEvent.click(await screen.findByRole('button', { name: 'Stop session' }))

    await waitFor(() => expect(vi.mocked(stopSession)).toHaveBeenCalled())
    expect(sentMessages.some((m) => m.type === 'SESSION_STOPPED')).toBe(true)
  })

  it('offers a retry when the desktop app is not running', async () => {
    vi.mocked(getStatus).mockRejectedValueOnce(new Error('ECONNREFUSED'))
    await renderPopup()

    expect(await screen.findByText("Birdbrain isn't running")).toBeTruthy()
    vi.mocked(getStatus).mockResolvedValue(status())
    fireEvent.click(screen.getByRole('button', { name: 'Retry connection' }))

    expect(await screen.findByText('Logging to')).toBeTruthy()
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
      choice: 'continue'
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
      expect(screen.queryByText('Logging to')).toBeNull()

      appHolds(KESTREL)
      await act(async () => held.reply({ status: 'ok', case: KESTREL }))
      expect(await screen.findByText('Logging to')).toBeTruthy()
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
      expect(screen.getByText("Birdbrain isn't running")).toBeTruthy()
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
  })

  it('shows stop failures to the operator', async () => {
    vi.mocked(stopSession).mockRejectedValueOnce(new Error('offline'))
    await renderPopup()
    fireEvent.click(await screen.findByRole('button', { name: 'Stop session' }))
    expect(await screen.findByRole('alert')).toBeTruthy()
  })

  it('hides Capture now and says why when the page is ignored by an operator rule', async () => {
    backgroundReplies = {
      GET_PAGE_STATUS: pageStatus({ blocked: { reason: 'user', pattern: 'secret.example.*' } })
    }
    await renderPopup()

    expect(await screen.findByText("This page can't be captured")).toBeTruthy()
    expect(screen.getByText('Ignored by your rule: secret.example.*')).toBeTruthy()
    expect(screen.getByText("Selectors don't run on ignored pages.")).toBeTruthy()
    expect(screen.queryByRole('button', { name: 'Capture now' })).toBeNull()
    expect(screen.getByText(/Right-click the page to capture/)).toBeTruthy()
    expect(screen.getByRole('button', { name: 'Stop session' })).toBeTruthy()
  })

  it('names the built-in scheme list rather than a pattern for a chrome:// page', async () => {
    backgroundReplies = {
      GET_PAGE_STATUS: pageStatus({ blocked: { reason: 'default', pattern: null } })
    }
    await renderPopup()

    expect(await screen.findByText("This page can't be captured")).toBeTruthy()
    expect(screen.getByText('Browser, extension and local pages are always ignored.')).toBeTruthy()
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

    expect(await screen.findByText('Not captured yet')).toBeTruthy()
    expect(screen.getByText('Right-click to capture this page.')).toBeTruthy()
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
      await screen.findByText('Not captured — ignored by your rule: secret.example.*')
    ).toBeTruthy()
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
      await screen.findByText('Not captured — a capture of this page is already running.')
    ).toBeTruthy()
    expect(screen.queryByText('Not captured — this tab has no page to capture.')).toBeNull()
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
    expect(screen.getByText('Serializing page and assets')).toBeTruthy()
    // A second click must not queue a second capture of the same page.
    expect(screen.queryByRole('button', { name: 'Capture now' })).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: 'Stop capture' }))
    await waitFor(() =>
      expect(sentMessages.some((m) => m.type === 'STOP_CAPTURE' && m.tabId === 7)).toBe(true)
    )
  })
})
