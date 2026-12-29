// @vitest-environment jsdom
// The VPN warning before Capture now (#2060, ADR-0032): outside a Capture Session the popup asks
// the app whether the warning is due before it sends anything, and shows it in place of the
// action row. The app's side of the check is pinned in captureServer.test.ts.
import { readFileSync } from 'fs'
import { join } from 'path'
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { render, screen, fireEvent, waitFor, cleanup, within, act } from '@testing-library/react'
import type { CaptureServerCase, CaptureServerStatus } from '@shared/schemas'
import type { VpnWarningCheck } from '@shared/ipc'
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

vi.mock('@extension/utils/pairing', () => ({ sessionToken: async () => 'popup-token' }))

import {
  getStatus,
  getCases,
  activateCase,
  stopSession,
  withdrawVpnAnswer,
  checkVpnWarning,
  answerVpnWarning
} from '@extension/utils/api'
import { Popup } from '@extension/popup/PopupApp'

const CASES: CaptureServerCase[] = [
  { id: 'case-a', name: 'Operation Nightjar', captureCount: 12, type: 'crypto' },
  { id: 'case-b', name: 'Kestrel', captureCount: 3, type: 'malware' }
]
const PAGE_URL = 'https://ferrylog.example/crew'
const TAB_ID = 7
const OPEN_WARNING_KEY = 'birdbrainOpenVpnWarning'

const WARNING_TEXT =
  'Sites may see this computer’s own connection. A VPN on your router or network does not show here.'
const NO_MUTE_TEXT = 'This network cannot be identified, so it cannot be muted.'
const UNANSWERED = 'Not captured. Birdbrain did not answer, so nothing was sent. Try again.'
const NOT_SENT = 'Not captured. Nothing was sent.'
const NOT_WITHDRAWN =
  'Birdbrain did not confirm that it withdrew your answer, so it may not warn again.'

const DUE: VpnWarningCheck = { caseId: 'case-a', warn: true, canMute: true, network: 'net-1' }
const QUIET: VpnWarningCheck = { caseId: 'case-a', warn: false, canMute: false }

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

const PAGE_STATUS: PopupPageStatus = {
  url: PAGE_URL,
  blocked: null,
  capturing: false,
  lastCapture: null,
  selectorSummary: null,
  activeSelectorCount: 0,
  rulesLoaded: true
}

const STARTED: ManualCaptureResponse = { started: true, blocked: null, notReady: false }

// What the popup asked the background and the app, in order, so a test can say which came first.
const calls: string[] = []
const sentMessages: Array<Record<string, unknown>> = []
let sessionStore: Record<string, unknown> = {}
// A test sets these to hold the answers to tab queries, or the background's reply to
// MANUAL_CAPTURE, until it runs them.
let heldTabQueries: Array<() => void> | null = null
let heldCaptureReplies: Array<() => void> | null = null
// The background's reply to MANUAL_CAPTURE.
let captureReply: ManualCaptureResponse | undefined = STARTED

function stubChrome(): void {
  vi.stubGlobal('chrome', {
    runtime: {
      lastError: undefined,
      getManifest: () => ({ version: '1.2.3' }),
      openOptionsPage: vi.fn(),
      sendMessage: (message: Record<string, unknown>, callback?: (response: unknown) => void) => {
        sentMessages.push(message)
        calls.push(message.type as string)
        const replies: Record<string, unknown> = {
          GET_PAGE_STATUS: PAGE_STATUS,
          MANUAL_CAPTURE: captureReply
        }
        const reply = () => callback?.(replies[message.type as string])
        if (message.type === 'MANUAL_CAPTURE' && heldCaptureReplies) heldCaptureReplies.push(reply)
        else reply()
      }
    },
    tabs: {
      query: (_query: unknown, callback: (tabs: unknown[]) => void) => {
        const answer = () => callback([{ id: TAB_ID, url: PAGE_URL }])
        if (heldTabQueries) heldTabQueries.push(answer)
        else answer()
      },
      create: vi.fn()
    },
    storage: {
      session: {
        get: async (key: string | null) => {
          if (key === null) return { ...sessionStore }
          return key in sessionStore ? { [key]: sessionStore[key] } : {}
        },
        set: async (items: Record<string, unknown>) => {
          Object.assign(sessionStore, items)
        },
        remove: async (key: string) => {
          delete sessionStore[key]
        }
      }
    }
  })
}

// The id each answer carried, and the ids the app was asked to withdraw, in order.
const answerIds = () => vi.mocked(answerVpnWarning).mock.calls.map(([answer]) => answer.answerId)
const withdrawnIds = () => vi.mocked(withdrawVpnAnswer).mock.calls.map(([answerId]) => answerId)

function expectOneAnswerWithdrawn(): void {
  expect(answerIds()).toEqual([expect.any(String)])
  expect(withdrawnIds()).toEqual(answerIds())
}

const manualCaptures = () => sentMessages.filter((m) => m.type === 'MANUAL_CAPTURE')

// Stop session shows only while a Capture Session runs, so a test that reads it opens the popup
// with one.
function openInSession(): void {
  vi.mocked(getStatus).mockResolvedValue(status({ sessionActive: true }))
}

async function pressCaptureNow(): Promise<void> {
  render(<Popup />)
  fireEvent.click(await screen.findByRole('button', { name: 'Capture now' }))
}

// After a press has ended: the action row is back as it was, and a press asks the app again.
async function pressAgain(): Promise<void> {
  const again = await screen.findByRole('button', { name: 'Capture now' })
  expect((again as HTMLButtonElement).disabled).toBe(false)
  expect(screen.queryByRole('button', { name: 'Checking' })).toBeNull()
  expect((screen.getByRole('button', { name: 'Stop session' }) as HTMLButtonElement).disabled).toBe(
    false
  )
  expect(screen.getByText('For a scrolling screenshot, right-click the page.')).toBeTruthy()

  fireEvent.click(again)
  await waitFor(() => expect(vi.mocked(checkVpnWarning)).toHaveBeenCalledTimes(2))
}

async function pickKestrel(): Promise<void> {
  fireEvent.click(screen.getByRole('button', { name: /Operation Nightjar/ }))
  fireEvent.click(screen.getByRole('menuitem', { name: /Kestrel/ }))
  await waitFor(() =>
    expect(vi.mocked(activateCase)).toHaveBeenCalledWith('case-b', expect.any(AbortSignal))
  )
}

// Runs every step the popup has waiting, so a test can then say what did not happen.
async function settle(): Promise<void> {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0))
  })
}

beforeEach(() => {
  calls.length = 0
  sentMessages.length = 0
  sessionStore = {}
  heldTabQueries = null
  heldCaptureReplies = null
  captureReply = STARTED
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
  vi.mocked(checkVpnWarning).mockImplementation(async () => {
    calls.push('check')
    return DUE
  })
  vi.mocked(answerVpnWarning).mockImplementation(async () => {
    calls.push('answer')
    return { ok: true }
  })
  vi.mocked(withdrawVpnAnswer).mockResolvedValue({ ok: true })
})

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
  vi.clearAllMocks()
})

describe('the VPN warning in the popup', () => {
  it('warns before anything is sent, in place of the action row, with Continue focused', async () => {
    openInSession()
    await pressCaptureNow()

    const warning = await screen.findByRole('alertdialog', { name: 'Birdbrain did not see a VPN' })
    expect(vi.mocked(checkVpnWarning)).toHaveBeenCalledExactlyOnceWith('case-a')
    expect(within(warning).getByText(WARNING_TEXT)).toBeTruthy()
    expect(within(warning).queryByText(NO_MUTE_TEXT)).toBeNull()
    // An effect moves the focus, so it can land after the warning is found.
    await waitFor(() =>
      expect(document.activeElement).toBe(within(warning).getByRole('button', { name: 'Continue' }))
    )
    expect(screen.queryByRole('button', { name: 'Stop session' })).toBeNull()
    expect(screen.queryByRole('button', { name: 'Capture now' })).toBeNull()
    expect(screen.queryByText('For a scrolling screenshot, right-click the page.')).toBeNull()
    expect(manualCaptures()).toEqual([])
    expect(sessionStore[OPEN_WARNING_KEY]).toBe(TAB_ID)
  })

  // The popup's sentences are the app's dialog's, so the two surfaces cannot drift apart.
  it('says what the app warning says', async () => {
    const dialog = readFileSync(
      join(process.cwd(), 'src/renderer/components/status/VpnWarningDialog.tsx'),
      'utf-8'
    )
    const appText = dialog.replace(/&rsquo;/g, '’').replace(/\s+/g, ' ')
    expect(appText).toContain(WARNING_TEXT)
    expect(appText).toContain(NO_MUTE_TEXT)
  })

  it("sends nothing and records nothing on Don't capture, and says so", async () => {
    await pressCaptureNow()
    fireEvent.click(await screen.findByRole('button', { name: "Don't capture" }))

    expect(await screen.findByText('Not captured. Nothing was sent.')).toBeTruthy()
    expect(screen.queryByRole('alertdialog')).toBeNull()
    expect(screen.getByRole('button', { name: 'Capture now' })).toBeTruthy()
    expect(manualCaptures()).toEqual([])
    expect(vi.mocked(answerVpnWarning)).not.toHaveBeenCalled()
    expect(sessionStore[OPEN_WARNING_KEY]).toBeUndefined()
  })

  it('records Continue with the app, then sends the Capture', async () => {
    await pressCaptureNow()
    fireEvent.click(await screen.findByRole('button', { name: 'Continue' }))

    await waitFor(() => expect(manualCaptures()).toHaveLength(1))
    expect(vi.mocked(answerVpnWarning)).toHaveBeenCalledExactlyOnceWith({
      caseId: 'case-a',
      choice: 'continue',
      answerId: expect.any(String)
    })
    expect(manualCaptures()[0]).toEqual({ type: 'MANUAL_CAPTURE', tabId: TAB_ID, caseId: 'case-a' })
    expect(calls.filter((c) => c !== 'GET_PAGE_STATUS')).toEqual([
      'check',
      'answer',
      'MANUAL_CAPTURE'
    ])
    expect(sessionStore[OPEN_WARNING_KEY]).toBeUndefined()
  })

  it('mutes the network the warning was raised on, then sends the Capture', async () => {
    await pressCaptureNow()
    fireEvent.click(
      await screen.findByRole('button', { name: 'Continue, and stop warning on this network' })
    )

    await waitFor(() => expect(manualCaptures()).toHaveLength(1))
    expect(vi.mocked(answerVpnWarning)).toHaveBeenCalledExactlyOnceWith({
      caseId: 'case-a',
      choice: 'mute-network',
      network: 'net-1',
      answerId: expect.any(String)
    })
  })

  it('offers no mute on a network that cannot be identified, and says why', async () => {
    vi.mocked(checkVpnWarning).mockResolvedValue({ caseId: 'case-a', warn: true, canMute: false })
    await pressCaptureNow()

    const warning = await screen.findByRole('alertdialog')
    expect(within(warning).getByText(NO_MUTE_TEXT)).toBeTruthy()
    expect(
      within(warning)
        .getAllByRole('button')
        .map((b) => b.textContent)
    ).toEqual(["Don't capture", 'Continue'])
  })

  it('sends without a warning when none is due', async () => {
    vi.mocked(checkVpnWarning).mockResolvedValue(QUIET)
    await pressCaptureNow()

    await waitFor(() => expect(manualCaptures()).toHaveLength(1))
    expect(screen.queryByRole('alertdialog')).toBeNull()
    expect(vi.mocked(answerVpnWarning)).not.toHaveBeenCalled()
  })

  // The popup read the session when it opened. The app reads it at the press, so a session
  // stopped in the app since then is warned for, and one started since is not.
  it('asks the app at the press rather than trusting the session state it opened with', async () => {
    openInSession()
    await pressCaptureNow()

    expect(await screen.findByRole('alertdialog')).toBeTruthy()
    expect(vi.mocked(checkVpnWarning)).toHaveBeenCalledExactlyOnceWith('case-a')
    expect(manualCaptures()).toEqual([])
  })

  it('shows the check in flight on the action row and sends nothing meanwhile', async () => {
    openInSession()
    let answer!: (check: VpnWarningCheck) => void
    vi.mocked(checkVpnWarning).mockReturnValue(new Promise((resolve) => (answer = resolve)))
    await pressCaptureNow()

    const checking = await screen.findByRole('button', { name: 'Checking' })
    expect((checking as HTMLButtonElement).disabled).toBe(true)
    expect(
      (screen.getByRole('button', { name: 'Stop session' }) as HTMLButtonElement).disabled
    ).toBe(true)
    expect(manualCaptures()).toEqual([])

    answer(QUIET)
    await waitFor(() => expect(manualCaptures()).toHaveLength(1))
  })

  it('sends nothing when the app does not answer the check', async () => {
    vi.mocked(checkVpnWarning).mockRejectedValue(new Error('offline'))
    await pressCaptureNow()

    expect(
      await screen.findByText(
        'Not captured. Birdbrain did not answer, so nothing was sent. Try again.'
      )
    ).toBeTruthy()
    expect(manualCaptures()).toEqual([])
  })

  it('sends nothing when the app does not record the answer', async () => {
    vi.mocked(answerVpnWarning).mockRejectedValue(new Error('offline'))
    await pressCaptureNow()
    fireEvent.click(await screen.findByRole('button', { name: 'Continue' }))

    expect(
      await screen.findByText(
        'Not captured. Birdbrain did not answer, so nothing was sent. Try again.'
      )
    ).toBeTruthy()
    expect(manualCaptures()).toEqual([])
    await settle()
    expectOneAnswerWithdrawn()
  })

  it('offers Capture now again after the app did not answer the check', async () => {
    openInSession()
    vi.mocked(checkVpnWarning).mockRejectedValue(new Error('offline'))
    await pressCaptureNow()
    await screen.findByText(UNANSWERED)

    await pressAgain()
  })

  it('offers Capture now again after a Capture sent with no warning', async () => {
    openInSession()
    vi.mocked(checkVpnWarning).mockResolvedValue(QUIET)
    await pressCaptureNow()
    await waitFor(() => expect(manualCaptures()).toHaveLength(1))

    await pressAgain()
  })

  it('counts closing the popup as Don’t capture and says so when it opens again', async () => {
    await pressCaptureNow()
    await screen.findByRole('alertdialog')
    cleanup()

    render(<Popup />)

    expect(
      await screen.findByText(
        'Not captured. The popup closed before you chose, so nothing was sent.'
      )
    ).toBeTruthy()
    expect(sessionStore[OPEN_WARNING_KEY]).toBeUndefined()
    expect(manualCaptures()).toEqual([])
    expect(vi.mocked(answerVpnWarning)).not.toHaveBeenCalled()
  })

  it('says nothing of a warning closed on another tab', async () => {
    sessionStore[OPEN_WARNING_KEY] = TAB_ID + 1
    render(<Popup />)

    await screen.findByRole('button', { name: 'Capture now' })
    await waitFor(() => expect(sessionStore[OPEN_WARNING_KEY]).toBeUndefined())
    expect(screen.queryByRole('alert')).toBeNull()
  })

  it('ends the warning with nothing sent when another case is picked', async () => {
    await pressCaptureNow()
    await screen.findByRole('alertdialog')
    fireEvent.click(screen.getByRole('button', { name: /Operation Nightjar/ }))
    fireEvent.click(screen.getByRole('menuitem', { name: /Kestrel/ }))

    await waitFor(() =>
      expect(vi.mocked(activateCase)).toHaveBeenCalledWith('case-b', expect.any(AbortSignal))
    )
    expect(await screen.findByText('Not captured. Nothing was sent.')).toBeTruthy()
    expect(screen.queryByRole('alertdialog')).toBeNull()
    expect(manualCaptures()).toEqual([])
    expect(vi.mocked(answerVpnWarning)).not.toHaveBeenCalled()
  })
})

// A press is for the case the header named when it was made, and runs once.
describe('one Capture now at a time, for the case it was pressed in', () => {
  it.each([
    ['answers that a warning is due', DUE],
    ['answers that no warning is due', QUIET],
    ['fails', new Error('offline')]
  ])(
    'sends nothing when another case is picked during the check and the check then %s',
    async (_outcome, outcome) => {
      let answer!: (check: VpnWarningCheck) => void
      let fail!: (error: Error) => void
      vi.mocked(checkVpnWarning).mockReturnValue(
        new Promise((resolve, reject) => {
          answer = resolve
          fail = reject
        })
      )
      await pressCaptureNow()
      await screen.findByRole('button', { name: 'Checking' })

      await pickKestrel()
      await act(async () => (outcome instanceof Error ? fail(outcome) : answer(outcome)))
      await settle()

      expect(screen.getByRole('button', { name: /Kestrel/ })).toBeTruthy()
      expect(screen.getByRole('alert').textContent).toBe(NOT_SENT)
      expect(screen.queryByRole('alertdialog')).toBeNull()
      expect(manualCaptures()).toEqual([])
      expect(sessionStore[OPEN_WARNING_KEY]).toBeUndefined()
    }
  )

  it('sends nothing when another case is picked before the press has read its tab', async () => {
    render(<Popup />)
    const press = await screen.findByRole('button', { name: 'Capture now' })
    const queries: Array<() => void> = []
    heldTabQueries = queries
    fireEvent.click(press)

    heldTabQueries = null
    await pickKestrel()
    await act(async () => queries.forEach((answer) => answer()))
    await settle()

    expect(vi.mocked(checkVpnWarning)).not.toHaveBeenCalled()
    expect(screen.getByText(NOT_SENT)).toBeTruthy()
    expect(manualCaptures()).toEqual([])
  })

  it.each([
    ['records it', { ok: true as const }],
    ['fails', new Error('offline')]
  ])(
    'sends nothing when another case is picked while Continue is recorded and the app then %s',
    async (_outcome, outcome) => {
      let recorded!: (value: { ok: true }) => void
      let fail!: (error: Error) => void
      vi.mocked(answerVpnWarning).mockReturnValue(
        new Promise((resolve, reject) => {
          recorded = resolve
          fail = reject
        })
      )
      await pressCaptureNow()
      fireEvent.click(await screen.findByRole('button', { name: 'Continue' }))
      await screen.findByRole('button', { name: 'Checking' })

      await pickKestrel()
      // Withdrawn at once, before the app has said anything about the answer.
      expectOneAnswerWithdrawn()
      await act(async () => (outcome instanceof Error ? fail(outcome) : recorded(outcome)))
      await settle()

      expect(screen.getByRole('alert').textContent).toBe(NOT_SENT)
      expect(manualCaptures()).toEqual([])
      expectOneAnswerWithdrawn()
    }
  )

  it('does not say nothing was sent when the case is picked after the Capture went out', async () => {
    vi.mocked(checkVpnWarning).mockResolvedValue(QUIET)
    const replies: Array<() => void> = []
    heldCaptureReplies = replies
    await pressCaptureNow()
    await waitFor(() => expect(manualCaptures()).toHaveLength(1))

    await pickKestrel()
    await act(async () => replies.forEach((reply) => reply()))
    await settle()

    expect(screen.queryByText(NOT_SENT)).toBeNull()
    expect(manualCaptures()).toEqual([{ type: 'MANUAL_CAPTURE', tabId: TAB_ID, caseId: 'case-a' }])
  })

  it('starts one check for two presses made before the first has read its tab', async () => {
    vi.mocked(checkVpnWarning).mockResolvedValue(QUIET)
    render(<Popup />)
    const press = await screen.findByRole('button', { name: 'Capture now' })
    const queries: Array<() => void> = []
    heldTabQueries = queries

    fireEvent.click(press)
    fireEvent.click(press)
    // The second press starts nothing, not even a read of the tab.
    expect(queries).toHaveLength(1)
    heldTabQueries = null
    await act(async () => queries.forEach((answer) => answer()))
    await waitFor(() => expect(manualCaptures()).toHaveLength(1))
    await settle()

    expect(vi.mocked(checkVpnWarning)).toHaveBeenCalledTimes(1)
    expect(manualCaptures()).toHaveLength(1)
  })

  it('records one answer and sends one Capture for two clicks on Continue', async () => {
    await pressCaptureNow()
    const proceed = await screen.findByRole('button', { name: 'Continue' })

    // Both clicks land before the popup draws again, so only the press ref turns the second away.
    act(() => {
      proceed.click()
      proceed.click()
    })
    await waitFor(() => expect(manualCaptures()).toHaveLength(1))
    await settle()

    expect(vi.mocked(answerVpnWarning)).toHaveBeenCalledTimes(1)
    expect(manualCaptures()).toHaveLength(1)
  })
})

// An answer whose press sent nothing is withdrawn, so the Case warns again (#2428). That the app
// then warns is pinned in captureServer.test.ts.
describe('an answer whose press sent nothing', () => {
  const REFUSED: ManualCaptureResponse = { started: false, blocked: null, notReady: false }

  async function answerContinue(): Promise<void> {
    await pressCaptureNow()
    fireEvent.click(await screen.findByRole('button', { name: 'Continue' }))
  }

  // Answers Continue and picks Kestrel while the answer is on its way, which ends the press.
  async function endWhileAnswering(): Promise<void> {
    vi.mocked(answerVpnWarning).mockReturnValue(new Promise(() => {}))
    await answerContinue()
    await screen.findByRole('button', { name: 'Checking' })
    await pickKestrel()
  }

  function holdWithdrawals(): { confirm: () => void; fail: () => void } {
    const held: Array<{ resolve: (value: { ok: true }) => void; reject: (error: Error) => void }> =
      []
    vi.mocked(withdrawVpnAnswer).mockImplementation(
      () => new Promise((resolve, reject) => held.push({ resolve, reject }))
    )
    return {
      confirm: () => held.forEach(({ resolve }) => resolve({ ok: true })),
      fail: () => held.forEach(({ reject }) => reject(new Error('offline')))
    }
  }

  it.each<[string, ManualCaptureResponse | undefined, string]>([
    [
      'an ignore rule',
      { ...REFUSED, blocked: { reason: 'user', pattern: '*.example' } },
      'Not captured: ignored by your rule *.example'
    ],
    [
      'a built-in rule',
      { ...REFUSED, blocked: { reason: 'default', pattern: null } },
      "This page can't be captured."
    ],
    [
      'rules still loading',
      { ...REFUSED, notReady: true },
      'Not captured: your ignore rules are still loading. Try again.'
    ],
    [
      'a Capture already running',
      { ...REFUSED, alreadyRunning: true },
      'Not captured: a capture, Tag or Quote on this page is already running.'
    ],
    ['a tab with no page', REFUSED, 'Not captured: this tab has no page.'],
    ['no reply', undefined, 'Not captured: the extension did not answer. Try again.']
  ])('is withdrawn when the background refuses with %s', async (_reason, reply, notice) => {
    captureReply = reply
    await answerContinue()

    expect(await screen.findByText(notice)).toBeTruthy()
    await settle()
    expect(manualCaptures()).toHaveLength(1)
    expectOneAnswerWithdrawn()
    expect(sessionStore).toEqual({})
    expect(screen.queryByText(NOT_WITHDRAWN)).toBeNull()
  })

  it('is withdrawn for the mute as for Continue', async () => {
    captureReply = REFUSED
    await pressCaptureNow()
    fireEvent.click(
      await screen.findByRole('button', { name: 'Continue, and stop warning on this network' })
    )

    await screen.findByText('Not captured: this tab has no page.')
    await settle()
    expectOneAnswerWithdrawn()
  })

  it('is kept once the Capture has started', async () => {
    await answerContinue()
    await waitFor(() => expect(manualCaptures()).toHaveLength(1))
    await settle()

    expect(answerIds()).toHaveLength(1)
    expect(vi.mocked(withdrawVpnAnswer)).not.toHaveBeenCalled()
    expect(sessionStore).toEqual({})
  })

  it('is kept when the popup closes after the Capture went out and opens again', async () => {
    heldCaptureReplies = []
    await answerContinue()
    await waitFor(() => expect(manualCaptures()).toHaveLength(1))
    cleanup()

    render(<Popup />)
    await screen.findByRole('button', { name: 'Capture now' })
    await settle()
    expect(answerIds()).toHaveLength(1)
    expect(vi.mocked(withdrawVpnAnswer)).not.toHaveBeenCalled()
  })

  // The reply is never released: cleanup() does not stop the closed popup's code as Chrome does.
  it('is withdrawn at the next open when the popup closed while it was on its way', async () => {
    vi.mocked(answerVpnWarning).mockReturnValue(new Promise(() => {}))
    await answerContinue()
    await waitFor(() => expect(vi.mocked(answerVpnWarning)).toHaveBeenCalledTimes(1))
    cleanup()
    expect(vi.mocked(withdrawVpnAnswer)).not.toHaveBeenCalled()

    render(<Popup />)
    await screen.findByRole('button', { name: 'Capture now' })
    await settle()
    expectOneAnswerWithdrawn()
    expect(sessionStore).toEqual({})
    expect(screen.queryByText(NOT_WITHDRAWN)).toBeNull()
  })

  it('stays in the store for the next open when the app does not confirm the withdrawal', async () => {
    captureReply = REFUSED
    vi.mocked(withdrawVpnAnswer).mockRejectedValue(new Error('offline'))
    await answerContinue()
    await screen.findByText(NOT_WITHDRAWN)
    cleanup()

    render(<Popup />)
    expect(await screen.findByText(NOT_WITHDRAWN)).toBeTruthy()
    expect(withdrawnIds()).toEqual([answerIds()[0], answerIds()[0]])

    // The next press asks once more, and a confirmed withdrawal takes the sentence away.
    vi.mocked(withdrawVpnAnswer).mockResolvedValue({ ok: true })
    fireEvent.click(await screen.findByRole('button', { name: 'Capture now' }))
    await screen.findByRole('alertdialog')
    expect(screen.queryByText(NOT_WITHDRAWN)).toBeNull()
    expect(withdrawnIds()).toHaveLength(3)
    expect(sessionStore).toEqual({ [OPEN_WARNING_KEY]: TAB_ID })
  })

  it.each([
    ['is confirmed', 'confirm' as const],
    ['fails', 'fail' as const]
  ])('holds the next check until its withdrawal %s', async (_outcome, end) => {
    captureReply = REFUSED
    const withdrawals = holdWithdrawals()
    await answerContinue()
    await screen.findByText('Not captured: this tab has no page.')

    fireEvent.click(await screen.findByRole('button', { name: 'Capture now' }))
    await settle()
    expect(vi.mocked(checkVpnWarning)).toHaveBeenCalledTimes(1)

    await act(async () => withdrawals[end]())
    await waitFor(() => expect(vi.mocked(checkVpnWarning)).toHaveBeenCalledTimes(2))
    expect(await screen.findByRole('alertdialog')).toBeTruthy()
    expect(screen.queryByText(NOT_WITHDRAWN) !== null).toBe(end === 'fail')
  })

  it('carries a new id at each press', async () => {
    captureReply = REFUSED
    await answerContinue()
    await screen.findByText('Not captured: this tab has no page.')
    fireEvent.click(await screen.findByRole('button', { name: 'Capture now' }))
    fireEvent.click(await screen.findByRole('button', { name: 'Continue' }))
    await waitFor(() => expect(manualCaptures()).toHaveLength(2))
    await settle()

    expect(new Set(answerIds()).size).toBe(2)
    expect(withdrawnIds()).toEqual(answerIds())
  })

  it('is withdrawn at the next open with any other the app has not confirmed', async () => {
    captureReply = REFUSED
    vi.mocked(withdrawVpnAnswer).mockRejectedValue(new Error('offline'))
    await answerContinue()
    await screen.findByText(NOT_WITHDRAWN)
    fireEvent.click(screen.getByRole('button', { name: 'Capture now' }))
    fireEvent.click(await screen.findByRole('button', { name: 'Continue' }))
    await waitFor(() => expect(manualCaptures()).toHaveLength(2))
    await screen.findByText(NOT_WITHDRAWN)
    await settle()
    expect(Object.keys(sessionStore)).toHaveLength(2)
    cleanup()

    vi.mocked(withdrawVpnAnswer).mockClear()
    vi.mocked(withdrawVpnAnswer).mockResolvedValue({ ok: true })
    render(<Popup />)
    await screen.findByRole('button', { name: 'Capture now' })
    await settle()
    expect(withdrawnIds()).toHaveLength(2)
    expect(new Set(withdrawnIds())).toEqual(new Set(answerIds()))
    expect(sessionStore).toEqual({})
  })

  // The popup can close while it reads the page status again, so the withdrawal goes out first.
  it('is withdrawn before the popup reads the page status after a refusal', async () => {
    captureReply = REFUSED
    await pressCaptureNow()
    const proceed = await screen.findByRole('button', { name: 'Continue' })
    const queries: Array<() => void> = []
    heldTabQueries = queries
    fireEvent.click(proceed)

    await screen.findByText('Not captured: this tab has no page.')
    await settle()
    expect(queries).toHaveLength(1)
    expectOneAnswerWithdrawn()
  })

  it('takes the sentence away at the next press, before the withdrawal is settled', async () => {
    captureReply = REFUSED
    vi.mocked(withdrawVpnAnswer).mockRejectedValue(new Error('offline'))
    await answerContinue()
    await screen.findByText(NOT_WITHDRAWN)

    holdWithdrawals()
    fireEvent.click(await screen.findByRole('button', { name: 'Capture now' }))
    await settle()
    expect(screen.queryByText(NOT_WITHDRAWN)).toBeNull()
  })

  it('says nothing of a first attempt that fails after a second one was confirmed', async () => {
    captureReply = REFUSED
    let failFirst!: (error: Error) => void
    vi.mocked(withdrawVpnAnswer).mockReturnValueOnce(
      new Promise((_resolve, reject) => (failFirst = reject))
    )
    await answerContinue()
    await screen.findByText('Not captured: this tab has no page.')
    fireEvent.click(await screen.findByRole('button', { name: 'Capture now' }))
    await screen.findByRole('alertdialog')
    expect(withdrawnIds()).toEqual([answerIds()[0], answerIds()[0]])

    await act(async () => failFirst(new Error('offline')))
    await settle()
    expect(screen.queryByText(NOT_WITHDRAWN)).toBeNull()
  })

  it('sends no check for a press that ended while it waited for the withdrawal', async () => {
    captureReply = REFUSED
    const withdrawals = holdWithdrawals()
    await answerContinue()
    await screen.findByText('Not captured: this tab has no page.')
    fireEvent.click(await screen.findByRole('button', { name: 'Capture now' }))
    await settle()

    await pickKestrel()
    await act(async () => withdrawals.confirm())
    await settle()
    expect(vi.mocked(checkVpnWarning)).toHaveBeenCalledTimes(1)
    expect(screen.getByText(NOT_SENT)).toBeTruthy()
  })

  it.each([
    ['says so when the app does not confirm its withdrawal', false],
    ['adds nothing when the app confirms its withdrawal', true]
  ])('%s', async (_title, confirmed) => {
    if (!confirmed) vi.mocked(withdrawVpnAnswer).mockRejectedValue(new Error('offline'))
    await endWhileAnswering()
    await settle()

    expect(screen.getByText(NOT_SENT)).toBeTruthy()
    expect(screen.queryByText(NOT_WITHDRAWN) !== null).toBe(!confirmed)
    expect(Object.keys(sessionStore)).toHaveLength(confirmed ? 0 : 1)
  })

  it('says so in the offline view when the app has quit', async () => {
    vi.mocked(withdrawVpnAnswer).mockRejectedValue(new Error('offline'))
    vi.mocked(answerVpnWarning).mockReturnValue(new Promise(() => {}))
    await answerContinue()
    await screen.findByRole('button', { name: 'Checking' })
    vi.mocked(activateCase).mockRejectedValue(new Error('offline'))
    vi.mocked(getStatus).mockRejectedValue(new Error('offline'))
    await pickKestrel()

    expect(await screen.findByText("Can't reach the Birdbrain app")).toBeTruthy()
    expect(await screen.findByText(NOT_WITHDRAWN)).toBeTruthy()
  })

  it('says so in the view with no Case selected', async () => {
    vi.mocked(withdrawVpnAnswer).mockRejectedValue(new Error('offline'))
    vi.mocked(answerVpnWarning).mockReturnValue(new Promise(() => {}))
    await answerContinue()
    await screen.findByRole('button', { name: 'Checking' })
    vi.mocked(activateCase).mockRejectedValue(new Error('gone'))
    vi.mocked(getStatus).mockResolvedValue(status({ activeCase: null }))
    await pickKestrel()

    expect(await screen.findByText('No case selected')).toBeTruthy()
    expect(await screen.findByText(NOT_WITHDRAWN)).toBeTruthy()
  })

  // A store that is missing, cannot be written or cannot be read is not a finished withdrawal.
  it.each<[string, () => void]>([
    ['is missing', () => Reflect.deleteProperty(chrome, 'storage')],
    [
      'cannot be written',
      () => {
        chrome.storage.session.set = () => Promise.reject(new Error('quota'))
      }
    ],
    [
      'cannot be read',
      () => {
        chrome.storage.session.get = () => Promise.reject(new Error('unreadable'))
      }
    ]
  ])('is still withdrawn, and a failure still said, when the store %s', async (_what, breakIt) => {
    await pressCaptureNow()
    const proceed = await screen.findByRole('button', { name: 'Continue' })
    breakIt()
    captureReply = REFUSED
    vi.mocked(withdrawVpnAnswer).mockRejectedValue(new Error('offline'))
    fireEvent.click(proceed)

    expect(await screen.findByText(NOT_WITHDRAWN)).toBeTruthy()
    expectOneAnswerWithdrawn()
  })

  it('says so when the popup opens on a store it cannot read', async () => {
    const readOne = chrome.storage.session.get
    chrome.storage.session.get = ((key: string | null) => {
      if (key === null) return Promise.reject(new Error('unreadable'))
      return readOne<Record<string, unknown>>(key)
    }) as typeof readOne
    render(<Popup />)

    expect(await screen.findByText(NOT_WITHDRAWN)).toBeTruthy()
  })

  it("does not exist after Don't capture, or after the popup closed before a choice", async () => {
    await pressCaptureNow()
    fireEvent.click(await screen.findByRole('button', { name: "Don't capture" }))
    await screen.findByText(NOT_SENT)
    fireEvent.click(screen.getByRole('button', { name: 'Capture now' }))
    await screen.findByRole('alertdialog')
    cleanup()
    render(<Popup />)
    await screen.findByText('Not captured. The popup closed before you chose, so nothing was sent.')
    await settle()

    expect(vi.mocked(withdrawVpnAnswer)).not.toHaveBeenCalled()
  })
})

// The popup waits 30 s for the app, then reads the silence as no answer.
describe('an app that does not answer in time', () => {
  afterEach(() => {
    vi.useRealTimers()
  })

  it('stops waiting on the check at 30 s, and a check that comes later sends nothing', async () => {
    let answer!: (check: VpnWarningCheck) => void
    vi.mocked(checkVpnWarning).mockReturnValue(new Promise((resolve) => (answer = resolve)))
    render(<Popup />)
    const press = await screen.findByRole('button', { name: 'Capture now' })
    vi.useFakeTimers()

    fireEvent.click(press)
    await act(() => vi.advanceTimersByTimeAsync(29_999))
    expect(screen.getByRole('button', { name: 'Checking' })).toBeTruthy()
    await act(() => vi.advanceTimersByTimeAsync(1))
    expect(screen.getByText(UNANSWERED)).toBeTruthy()

    await act(async () => answer(QUIET))
    await act(() => vi.advanceTimersByTimeAsync(0))
    expect(manualCaptures()).toEqual([])
    expect(screen.getByRole('button', { name: 'Capture now' })).toBeTruthy()
  })

  it('stops waiting on the answer at 30 s, and an answer that comes later sends nothing', async () => {
    let recorded!: (value: { ok: true }) => void
    vi.mocked(answerVpnWarning).mockReturnValue(new Promise((resolve) => (recorded = resolve)))
    await pressCaptureNow()
    const proceed = await screen.findByRole('button', { name: 'Continue' })
    vi.useFakeTimers()

    fireEvent.click(proceed)
    await act(() => vi.advanceTimersByTimeAsync(29_999))
    expect(screen.getByRole('button', { name: 'Checking' })).toBeTruthy()
    await act(() => vi.advanceTimersByTimeAsync(1))
    expect(screen.getByText(UNANSWERED)).toBeTruthy()

    await act(() => vi.advanceTimersByTimeAsync(0))
    expectOneAnswerWithdrawn()

    await act(async () => recorded({ ok: true }))
    await act(() => vi.advanceTimersByTimeAsync(0))
    expect(manualCaptures()).toEqual([])
    expectOneAnswerWithdrawn()
    expect(screen.getByRole('button', { name: 'Capture now' })).toBeTruthy()
  })

  it('stops waiting at 30 s on a withdrawal that holds the check, and sends no check', async () => {
    captureReply = { started: false, blocked: null, notReady: false }
    vi.mocked(withdrawVpnAnswer).mockReturnValue(new Promise(() => {}))
    await pressCaptureNow()
    fireEvent.click(await screen.findByRole('button', { name: 'Continue' }))
    await screen.findByText('Not captured: this tab has no page.')
    const press = await screen.findByRole('button', { name: 'Capture now' })
    vi.useFakeTimers()

    fireEvent.click(press)
    await act(() => vi.advanceTimersByTimeAsync(29_999))
    expect(screen.getByRole('button', { name: 'Checking' })).toBeTruthy()
    await act(() => vi.advanceTimersByTimeAsync(1))
    expect(screen.getByText(UNANSWERED)).toBeTruthy()

    await act(() => vi.advanceTimersByTimeAsync(0))
    expect(vi.mocked(checkVpnWarning)).toHaveBeenCalledTimes(1)
    expect(manualCaptures()).toHaveLength(1)
  })

  it('stops waiting on a withdrawal at 30 s, and says it was not confirmed', async () => {
    vi.mocked(answerVpnWarning).mockReturnValue(new Promise(() => {}))
    vi.mocked(withdrawVpnAnswer).mockReturnValue(new Promise(() => {}))
    await pressCaptureNow()
    fireEvent.click(await screen.findByRole('button', { name: 'Continue' }))
    await screen.findByRole('button', { name: 'Checking' })
    vi.useFakeTimers()

    // Picking another Case ends the press.
    fireEvent.click(screen.getByRole('button', { name: /Operation Nightjar/ }))
    fireEvent.click(screen.getByRole('menuitem', { name: /Kestrel/ }))
    await act(() => vi.advanceTimersByTimeAsync(29_999))
    expect(screen.getByText(NOT_SENT)).toBeTruthy()
    expect(screen.queryByText(NOT_WITHDRAWN)).toBeNull()
    await act(() => vi.advanceTimersByTimeAsync(1))
    expect(screen.getByText(NOT_WITHDRAWN)).toBeTruthy()
    expectOneAnswerWithdrawn()
  })
})

// The real calls over a stubbed fetch, so the popup reads each body as it would read the app's.
describe('a body the app does not send', () => {
  async function appAnswers(bodies: { check: unknown; answer: unknown }): Promise<void> {
    const actual =
      await vi.importActual<typeof import('@extension/utils/api')>('@extension/utils/api')
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string) => {
        const path = new URL(url).pathname
        const body = path === '/api/vpn-warning/check' ? bodies.check : bodies.answer
        return { ok: true, status: 200, statusText: 'OK', json: async () => body } as Response
      })
    )
    vi.mocked(checkVpnWarning).mockImplementation(actual.checkVpnWarning)
    vi.mocked(answerVpnWarning).mockImplementation(actual.answerVpnWarning)
  }

  // Self-proving: the same calls with the app's own bodies do send.
  it('sends the Capture when both bodies are the app’s', async () => {
    await appAnswers({ check: DUE, answer: { ok: true } })
    await pressCaptureNow()
    fireEvent.click(await screen.findByRole('button', { name: 'Continue' }))

    await waitFor(() => expect(manualCaptures()).toHaveLength(1))
  })

  it.each([
    ['an empty body', {}],
    ['null', null],
    ['warn as text', { ...QUIET, warn: 'false' }],
    ['no canMute', { caseId: 'case-a', warn: false }],
    ['another case', { ...QUIET, caseId: 'case-b' }]
  ])('sends nothing when the check comes back with %s', async (_shape, check) => {
    await appAnswers({ check, answer: { ok: true } })
    await pressCaptureNow()

    expect(await screen.findByText(UNANSWERED)).toBeTruthy()
    expect(screen.queryByRole('alertdialog')).toBeNull()
    expect(manualCaptures()).toEqual([])
  })

  it.each([
    ['an empty body', {}],
    ['null', null],
    ['ok false', { ok: false }]
  ])('sends nothing when the answer comes back with %s', async (_shape, answer) => {
    await appAnswers({ check: DUE, answer })
    await pressCaptureNow()
    fireEvent.click(await screen.findByRole('button', { name: 'Continue' }))

    expect(await screen.findByText(UNANSWERED)).toBeTruthy()
    expect(manualCaptures()).toEqual([])
    await settle()
    expectOneAnswerWithdrawn()
  })
})
