import { useCallback, useEffect, useId, useRef, useState } from 'react'
import {
  getStatus,
  getCases,
  activateCase,
  stopSession,
  withdrawVpnAnswer,
  checkVpnWarning,
  answerVpnWarning,
  type StatusAnswer,
  type StatusOptions
} from '@extension/utils/api'
import { openInApp } from '@extension/utils/appLink'
import { applyExtensionTheme } from '@extension/utils/theme'
import type { CaptureServerCase, CaptureServerCaseRef } from '@shared/schemas'
import type { VpnWarningCheck, VpnWarningChoice } from '@shared/ipc'
import { NO_OPERATOR_NAME } from '@shared/constants'
import { protocolDiffers } from '@shared/companionPairing'
import { extensionVersionOf } from '@shared/extensionVersion'
import type { ManualCaptureResponse, PopupPageStatus } from '@extension/messages'
import { derivePageStatus, deriveMatchSummary } from '@extension/popup/pageStatus'

function currentTab(): Promise<chrome.tabs.Tab | undefined> {
  return new Promise((resolve) => {
    chrome.tabs.query({ active: true, currentWindow: true }, (tabs) => resolve(tabs[0]))
  })
}

// The popup asks the background for everything it cannot know itself. A service
// worker that is starting up (or gone) answers with lastError rather than a
// value; reading it is what stops Chrome logging the unchecked-error warning,
// and the null it resolves to is the popup's cue to show neutral copy.
function askBackground<T>(message: Record<string, unknown>): Promise<T | null> {
  return new Promise((resolve) => {
    try {
      chrome.runtime.sendMessage(message, (response: unknown) => {
        void chrome.runtime.lastError
        resolve((response as T | undefined) ?? null)
      })
    } catch {
      resolve(null)
    }
  })
}

const POLL_WHILE_CAPTURING_MS = 800

// The VPN warning before Capture now sends anything (#2060, ADR-0032): the app decides whether
// it is due, and the popup shows it in place of the action row until the Operator chooses.
type VpnPrompt =
  | { step: 'checking' }
  | { step: 'warning'; tabId: number; caseId: string; canMute: boolean; network?: string }

// How far a Capture now has got. Until it is sending, picking a case ends it with nothing sent.
interface Press {
  step: 'checking' | 'warning' | 'answering' | 'sending'
  // The answer to its warning, until its Capture has started or the answer is withdrawn (#2428).
  answerId?: string
}

const NOT_SENT = 'Not captured. Nothing was sent.'
const CHECK_UNANSWERED = 'Not captured. Birdbrain did not answer, so nothing was sent. Try again.'
const CLOSED_UNANSWERED = 'Not captured. The popup closed before you chose, so nothing was sent.'
const NOT_WITHDRAWN =
  'Birdbrain did not confirm that it withdrew your answer, so it may not warn again.'

const CASE_MENU_NOTE = "Also sets the app's Active Case, except while a launched browser is open."

// How long the popup waits for the app to answer the check or record the choice, token refresh
// included: past the app's slowest network reading, four commands that each stop at 5 s
// (vpnDetection.ts).
const APP_ANSWER_MS = 30_000

// How long the popup waits for an answer the app reads no network for: each of the two a Case
// switch needs, and the status Capture now asks for. The popup offers no Capture meanwhile.
const QUICK_ANSWER_MS = 10_000

// Rejects when the app has not answered in time, as no answer does. An answer that comes later
// settles nothing, so it cannot send a Capture.
function withinAnswerTime<T>(answer: Promise<T>, ms = APP_ANSWER_MS): Promise<T> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('No answer in time')), ms)
    answer.then(resolve, reject).finally(() => clearTimeout(timer))
  })
}

// Holds the tab id while the warning shows. Closing the popup counts as Don't capture, as
// closing the app's warning does, and its next open on that tab says so.
const OPEN_WARNING_KEY = 'birdbrainOpenVpnWarning'

// One key for each answer whose Capture has not been sent, so that the next open withdraws the
// answer of a popup that closed on it (#2428).
const ANSWER_KEY_PREFIX = 'birdbrainVpnAnswer:'

// Whether the app no longer holds the answer. The key stays in the store until the app confirms.
async function withdrawAnswer(answerId: string): Promise<boolean> {
  const store = chrome.storage?.session
  const key = ANSWER_KEY_PREFIX + answerId
  let stored = false
  try {
    if (store) {
      await store.set({ [key]: true })
      stored = true
    }
  } catch {
    //
  }
  try {
    await withinAnswerTime(withdrawVpnAnswer(answerId))
  } catch {
    // A stored key that has gone means another attempt got through meanwhile. A key that was
    // never stored, or cannot be read, says nothing.
    if (!store || !stored) return false
    try {
      return !(key in (await store.get(key)))
    } catch {
      return false
    }
  }
  try {
    await store?.remove(key)
  } catch {
    // The app confirmed. The next open asks again, which changes nothing.
  }
  return true
}

// Whether every answer in the store was withdrawn. With no store, none was kept there.
async function withdrawStoredAnswers(): Promise<boolean> {
  const store = chrome.storage?.session
  if (!store) return true
  try {
    const keys = Object.keys(await store.get(null)).filter((k) => k.startsWith(ANSWER_KEY_PREFIX))
    const withdrawn = await Promise.all(
      keys.map((key) => withdrawAnswer(key.slice(ANSWER_KEY_PREFIX.length)))
    )
    return withdrawn.every(Boolean)
  } catch {
    return false
  }
}

// ---------- Icons ----------
// Geometry copied from the prototype's symbol set so the popup and the app
// draw the same shapes at the same stroke weight.

function Icon({
  size,
  strokeWidth = 2,
  className,
  children
}: {
  size: number
  strokeWidth?: number
  className?: string
  children: React.ReactNode
}) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={strokeWidth}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      className={className}
    >
      {children}
    </svg>
  )
}

const ChevronDown = ({ className }: { className?: string }) => (
  <Icon size={11} className={className}>
    <path d="m6 9 6 6 6-6" />
  </Icon>
)

const Check = ({ className }: { className?: string }) => (
  <Icon size={11} strokeWidth={2.6} className={className}>
    <path d="M20 6 9 17l-5-5" />
  </Icon>
)

const Clock = ({ className }: { className?: string }) => (
  <Icon size={13} strokeWidth={2.2} className={className}>
    <circle cx="12" cy="12" r="10" />
    <polyline points="12 6 12 12 16 14" />
  </Icon>
)

const Spinner = ({ className }: { className?: string }) => (
  <Icon size={13} className={className}>
    <path d="M21 12a9 9 0 1 1-6.219-8.56" />
  </Icon>
)

const CheckCircle = ({ className }: { className?: string }) => (
  <Icon size={13} strokeWidth={2.2} className={className}>
    <path d="M21.801 10A10 10 0 1 1 17 3.335" />
    <path d="m9 11 3 3L22 4" />
  </Icon>
)

const Ban = ({ className }: { className?: string }) => (
  <Icon size={13} strokeWidth={2.2} className={className}>
    <circle cx="12" cy="12" r="10" />
    <path d="m4.9 4.9 14.2 14.2" />
  </Icon>
)

const Lock = ({ className }: { className?: string }) => (
  <Icon size={12} className={className}>
    <rect x="3" y="11" width="18" height="11" rx="2" />
    <path d="M7 11V7a5 5 0 0 1 10 0v4" />
  </Icon>
)

const ShieldAlert = ({ className }: { className?: string }) => (
  <Icon size={14} strokeWidth={2.2} className={className}>
    <path d="M20 13c0 5-3.5 7.5-7.66 8.95a1 1 0 0 1-.67-.01C7.5 20.5 4 18 4 13V6a1 1 0 0 1 1-1c2 0 4.5-1.2 6.24-2.72a1.17 1.17 0 0 1 1.52 0C14.51 3.81 17 5 19 5a1 1 0 0 1 1 1z" />
    <path d="M12 8v4" />
    <path d="M12 16h.01" />
  </Icon>
)

const Gear = ({ className }: { className?: string }) => (
  <Icon size={12} className={className}>
    <circle cx="12" cy="12" r="3" />
    <path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 0 1 0 2.83 2 2 0 0 1-2.83 0l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 0 1-2 2 2 2 0 0 1-2-2v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 0 1-2.83 0 2 2 0 0 1 0-2.83l.06-.06A1.65 1.65 0 0 0 4.6 15a1.65 1.65 0 0 0-1.51-1H3a2 2 0 0 1-2-2 2 2 0 0 1 2-2h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 0 1 0-2.83 2 2 0 0 1 2.83 0l.06.06A1.65 1.65 0 0 0 9 4.6a1.65 1.65 0 0 0 1-1.51V3a2 2 0 0 1 2-2 2 2 0 0 1 2 2v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 0 1 2.83 0 2 2 0 0 1 0 2.83l-.06.06A1.65 1.65 0 0 0 19.4 9a1.65 1.65 0 0 0 1.51 1H21a2 2 0 0 1 2 2 2 2 0 0 1-2 2h-.09a1.65 1.65 0 0 0-1.51 1z" />
  </Icon>
)

const Logo = () => (
  <img src="/icons/icon-48.png" alt="" className="h-[21px] w-[21px] shrink-0 rounded" />
)

const CASE_COLORS = { crypto: '#f59e0b', malware: '#0ea5e9', fraud: '#ec4899', custom: '#94a3b8' }

// ---------- Chrome ----------

type ConnectionState = 'offline' | 'mismatched' | 'unpaired' | 'nocase' | 'recording' | 'connected'

const DOT: Record<ConnectionState, { label: string; className: string }> = {
  offline: { label: 'Offline', className: 'bg-text-faint' },
  mismatched: { label: 'Reload needed', className: 'bg-amber-500' },
  unpaired: { label: 'Not paired', className: 'bg-text-faint' },
  nocase: { label: 'No case', className: 'bg-amber-500' },
  recording: { label: 'Session running', className: 'bg-red-500 status-recording' },
  connected: { label: 'Connected', className: 'bg-emerald-500' }
}

function Shell({ state, children }: { state: ConnectionState; children: React.ReactNode }) {
  const { label, className } = DOT[state]
  return (
    <div className="flex w-[320px] flex-col bg-canvas font-body text-text-primary">
      <header className="flex shrink-0 items-center justify-between gap-2 border-b border-border bg-surface px-[13px] py-[10px]">
        <div className="flex min-w-0 items-center gap-2">
          <Logo />
          <span className="font-display text-xs font-bold text-text-primary">Birdbrain</span>
        </div>
        <span
          role="status"
          title={label}
          aria-label={label}
          className={`h-[7px] w-[7px] shrink-0 rounded-full ${className}`}
        />
      </header>
      {children}
    </div>
  )
}

function Notice({ children }: { children: string }) {
  return (
    <p role="alert" className="mt-2 break-words text-[11px] leading-[1.5] text-amber-500">
      {children}
    </p>
  )
}

function Footer({ version }: { version: string }) {
  return (
    <div className="flex shrink-0 items-center justify-between border-t border-border bg-canvas px-[13px] py-[7px]">
      <button
        type="button"
        onClick={() => openInApp('open')}
        className="cursor-pointer border-none bg-transparent p-0 font-body text-[11px] text-text-muted hover:text-text-primary"
      >
        Open in Birdbrain
      </button>
      <span className="flex items-center gap-2">
        <button
          type="button"
          onClick={() => {
            void chrome.runtime.openOptionsPage()
          }}
          title="Extension options"
          aria-label="Extension options"
          className="flex h-5 w-5 cursor-pointer items-center justify-center rounded border-none bg-transparent text-text-faint hover:bg-surface hover:text-text-secondary"
        >
          <Gear />
        </button>
        <span className="text-[10px] text-text-faint">v{version}</span>
      </span>
    </div>
  )
}

// ---------- Case menu ----------

function CaseMenu({
  cases,
  activeCaseId,
  role,
  footnote,
  onPick,
  className
}: {
  cases: CaptureServerCase[]
  activeCaseId: string | null
  role: 'menu' | 'listbox'
  footnote: string
  onPick: (id: string) => void
  className: string
}) {
  const itemsRef = useRef<HTMLDivElement | null>(null)

  useEffect(() => {
    const first = itemsRef.current?.querySelector<HTMLButtonElement>('button')
    first?.focus()
  }, [])

  function handleKeyDown(event: React.KeyboardEvent<HTMLDivElement>): void {
    if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp') return
    const buttons = Array.from(itemsRef.current?.querySelectorAll('button') ?? [])
    if (buttons.length === 0) return
    event.preventDefault()
    const at = buttons.indexOf(document.activeElement as HTMLButtonElement)
    const step = event.key === 'ArrowDown' ? 1 : -1
    const next = (at + step + buttons.length) % buttons.length
    buttons[next]?.focus()
  }

  return (
    <div
      role={role}
      ref={itemsRef}
      onKeyDown={handleKeyDown}
      className={`pop absolute top-full z-40 mt-1 rounded-md border border-border-strong bg-card py-1 shadow-overlay ${className}`}
    >
      <div className="px-3 pb-1 pt-[5px] text-[10px] font-semibold uppercase tracking-[0.05em] text-text-faint">
        Set active case
      </div>
      {cases.map((entry) => {
        const current = entry.id === activeCaseId
        return (
          <button
            key={entry.id}
            type="button"
            role={role === 'menu' ? 'menuitem' : 'option'}
            aria-selected={role === 'listbox' ? current : undefined}
            onClick={() => onPick(entry.id)}
            className="flex w-full cursor-pointer items-center gap-2 border-none bg-transparent px-3 py-1.5 text-left font-body hover:bg-surface"
          >
            <span
              className="h-1.5 w-1.5 shrink-0 rounded-full"
              style={{ background: CASE_COLORS[entry.type ?? 'custom'] }}
            />
            <span className="min-w-0 flex-1 truncate text-xs text-text-secondary">
              {entry.name}
            </span>
            {current && <Check className="shrink-0 text-accent" />}
          </button>
        )
      })}
      <div className="mt-[3px] border-t border-border px-3 pb-1 pt-1.5 text-[10px] leading-[1.5] text-text-faint">
        {footnote}
      </div>
    </div>
  )
}

// ---------- VPN warning ----------

// The app's warning in the app's words (VpnWarningDialog), with Don't capture for its close and
// no proxy link. Focus starts on Continue.
function VpnWarningPanel({
  canMute,
  onChoose
}: {
  canMute: boolean
  onChoose: (choice: VpnWarningChoice | null) => void
}) {
  const titleId = useId()
  const textId = useId()
  const continueRef = useRef<HTMLButtonElement | null>(null)

  useEffect(() => {
    continueRef.current?.focus()
  }, [])

  return (
    <div
      role="alertdialog"
      aria-labelledby={titleId}
      aria-describedby={textId}
      className="flex shrink-0 flex-col gap-[10px] border-t border-border bg-card px-[13px] py-3"
    >
      <div id={titleId} className="flex items-center gap-2 text-xs font-semibold text-text-primary">
        <span className="h-2 w-2 shrink-0 rounded-full border-[1.5px] border-amber-500" />
        Birdbrain did not see a VPN
      </div>
      <p id={textId} className="m-0 text-[11px] leading-4 text-text-secondary">
        Sites may see this computer&rsquo;s own connection. A VPN on your router or network does not
        show here.
      </p>
      {!canMute && (
        <p className="m-0 text-[11px] leading-4 text-text-muted">
          This network cannot be identified, so it cannot be muted.
        </p>
      )}
      <div className="flex gap-[7px]">
        <button
          type="button"
          onClick={() => onChoose(null)}
          className="h-7 flex-1 cursor-pointer rounded border border-border-strong bg-transparent font-body text-xs font-medium text-text-primary hover:bg-surface"
        >
          Don&apos;t capture
        </button>
        <button
          type="button"
          ref={continueRef}
          onClick={() => onChoose('continue')}
          className="h-7 flex-1 cursor-pointer rounded border-none bg-accent font-body text-xs font-medium text-white hover:bg-accent-hover"
        >
          Continue
        </button>
      </div>
      {canMute && (
        <button
          type="button"
          onClick={() => onChoose('mute-network')}
          className="cursor-pointer self-start border-none bg-transparent p-0 text-left font-body text-[11px] text-accent underline underline-offset-2 hover:text-accent-hover"
        >
          Continue, and stop warning on this network
        </button>
      )}
    </div>
  )
}

// ---------- Popup ----------

const STOP_BUTTON =
  'h-7 cursor-pointer rounded border border-red-500/35 bg-transparent font-body text-xs font-semibold text-red-400 hover:bg-red-500/10'

export function Popup(): React.JSX.Element {
  const [loading, setLoading] = useState(true)
  const [connected, setConnected] = useState(false)
  const [paired, setPaired] = useState(true)
  const [mismatched, setMismatched] = useState(false)
  const [sessionActive, setSessionActive] = useState(false)
  const [activeCase, setActiveCase] = useState<CaptureServerCaseRef | null>(null)
  const [cases, setCases] = useState<CaptureServerCase[]>([])
  // True only when the app says that no Operator name is saved. An app from before #2748 says
  // nothing, so Capture now stays and the app decides.
  const [noOperatorName, setNoOperatorName] = useState(false)
  const [pageStatus, setPageStatus] = useState<PopupPageStatus | null>(null)
  const [menuOpen, setMenuOpen] = useState(false)
  const [blockedNotice, setBlockedNotice] = useState<string | null>(null)
  const [vpnPrompt, setVpnPrompt] = useState<VpnPrompt | null>(null)
  const [notWithdrawn, setNotWithdrawn] = useState(false)
  // The Capture now in progress, from the press until its Capture is sent or nothing is. A ref
  // set before the first await, so a second press or a second click on the warning starts
  // nothing, and each step goes on only while its press is still this one.
  const pressRef = useRef<Press | null>(null)
  // True from a pick until the popup knows which Case the app holds (#2427). The ref is set before
  // the first await, so a press or a second pick made before the popup draws again starts nothing.
  const switchingRef = useRef(false)
  const [switching, setSwitching] = useState(false)
  const [switchNotice, setSwitchNotice] = useState<string | null>(null)
  const [sessionNotice, setSessionNotice] = useState<string | null>(null)
  // How many times Stop session has been confirmed. An answer asked for before the latest of them
  // may describe the session, or the launched browser, that it closed.
  const sessionStopsRef = useRef(0)
  const [now, setNow] = useState(() => Date.now())
  const menuRef = useRef<HTMLDivElement | null>(null)
  const triggerRef = useRef<HTMLButtonElement | null>(null)

  const version = extensionVersionOf(chrome.runtime.getManifest())

  const refreshPageStatus = useCallback(async (): Promise<void> => {
    const tab = await currentTab()
    setNow(Date.now())
    if (tab?.id === undefined) {
      setPageStatus(null)
      return
    }
    setPageStatus(await askBackground<PopupPageStatus>({ type: 'GET_PAGE_STATUS', tabId: tab.id }))
  }, [])

  // A status asked for before Stop session was confirmed cannot bring the session back.
  const readStatus = useCallback(async (options?: StatusOptions): Promise<StatusAnswer> => {
    const stops = sessionStopsRef.current
    const status = await getStatus(options)
    if (!status.paired || stops === sessionStopsRef.current) return status
    return { ...status, sessionActive: false }
  }, [])

  const checkStatus = useCallback(
    async (tellBackground = false): Promise<void> => {
      try {
        const status = await readStatus()
        setConnected(status.running)
        setPaired(status.paired)
        setMismatched(protocolDiffers(status))
        if (status.theme) applyExtensionTheme(status.theme)
        if (!status.paired) return
        setSessionActive(status.sessionActive)
        setActiveCase(status.activeCase)
        setNoOperatorName(status.operatorNameSaved === false)
        if (status.running) {
          setCases(await getCases())
          if (tellBackground) await askBackground({ type: 'CASE_ACTIVATED' })
          await refreshPageStatus()
        }
      } catch {
        setConnected(false)
      } finally {
        setLoading(false)
      }
    },
    [readStatus, refreshPageStatus]
  )

  useEffect(() => {
    checkStatus()
  }, [checkStatus])

  const withdrawStored = useCallback(async (): Promise<void> => {
    setNotWithdrawn(!(await withdrawStoredAnswers()))
  }, [])

  useEffect(() => {
    const store = chrome.storage?.session
    if (!store) return
    void withdrawStored()
    void (async () => {
      const { [OPEN_WARNING_KEY]: openOnTab } = await store.get(OPEN_WARNING_KEY)
      if (openOnTab === undefined) return
      await store.remove(OPEN_WARNING_KEY)
      const tab = await currentTab()
      if (tab?.id !== undefined && tab.id === openOnTab) setBlockedNotice(CLOSED_UNANSWERED)
    })()
  }, [withdrawStored])

  // A capture in flight is the one thing that changes without the operator
  // touching the popup, so it is also the only thing worth polling for.
  const capturing = pageStatus?.capturing ?? false
  useEffect(() => {
    if (!capturing) return
    const timer = setInterval(() => {
      refreshPageStatus()
    }, POLL_WHILE_CAPTURING_MS)
    return () => clearInterval(timer)
  }, [capturing, refreshPageStatus])

  const lastCapturedAt = pageStatus?.lastCapture?.at
  useEffect(() => {
    if (lastCapturedAt == null) return
    const delay = lastCapturedAt + 60_000 - Date.now()
    if (delay <= 0) return
    const timer = setTimeout(() => setNow(Date.now()), delay)
    return () => clearTimeout(timer)
  }, [lastCapturedAt])

  useEffect(() => {
    if (!menuOpen) return
    function onPointerDown(event: MouseEvent): void {
      if (!menuRef.current?.contains(event.target as Node)) setMenuOpen(false)
    }
    function onKeyDown(event: KeyboardEvent): void {
      if (event.key !== 'Escape') return
      setMenuOpen(false)
      triggerRef.current?.focus()
    }
    document.addEventListener('mousedown', onPointerDown)
    document.addEventListener('keydown', onKeyDown)
    return () => {
      document.removeEventListener('mousedown', onPointerDown)
      document.removeEventListener('keydown', onKeyDown)
    }
  }, [menuOpen])

  // The header keeps the Case it names until the app says which one it holds. That is read from
  // the app after every switch, however it ended: a refused one leaves the app where it was, an
  // app from before #2337 answers a refused one `ok`, and one that got no answer may have happened.
  async function handlePickCase(id: string): Promise<void> {
    if (switchingRef.current) return
    switchingRef.current = true
    setSwitching(true)
    setSwitchNotice(null)
    setMenuOpen(false)
    // A Capture now not yet sent was pressed for the case shown then, so picking a case ends it
    // with nothing sent, whether it is being checked, warned for or answered.
    if (pressRef.current && pressRef.current.step !== 'sending') endPress(NOT_SENT)
    const stops = sessionStopsRef.current
    let refused = false
    const request = new AbortController()
    try {
      const reply = await withinAnswerTime(activateCase(id, request.signal), QUICK_ANSWER_MS)
      refused = reply.status === 'refused'
    } catch {
      request.abort()
    }
    let status: StatusAnswer
    try {
      status = await withinAnswerTime(readStatus({ includeCases: false }), QUICK_ANSWER_MS)
    } catch {
      // Nothing says which Case the app holds, so the popup names none until Retry reads it.
      setConnected(false)
      return
    } finally {
      switchingRef.current = false
      setSwitching(false)
    }
    setPaired(status.paired)
    setMismatched(protocolDiffers(status))
    if (!status.paired) return
    const held = status.activeCase
    setActiveCase(held)
    setSessionActive(status.sessionActive)
    setNoOperatorName(status.operatorNameSaved === false)
    if (held?.id !== id) {
      const picked = cases.find((entry) => entry.id === id)?.name
      setSwitchNotice(
        refused && held && stops === sessionStopsRef.current
          ? `Not switched to ${picked}. Birdbrain stays in ${held.name} while a browser it launched is open.`
          : `Birdbrain did not switch to ${picked}.`
      )
    }
    // Selectors and the background's cached match summary follow the active
    // case, so the background is told to re-poll before the page status is
    // re-read — otherwise the popup shows the previous case's counts until the
    // 30 s status alarm catches up.
    await askBackground({ type: 'CASE_ACTIVATED' })
    await refreshPageStatus()
  }

  // Stops this tab's Capture and leaves the Capture Session, and the browser it launched, open.
  // A click whose count is past one ends a double click begun on a control that was over this
  // spot until the first click, a Case menu row or Retry connection, so it stops nothing (#2556).
  // A first click counts one and a key press zero. Stop session and Capture now have the same
  // guard, because the open Case menu can reach over them too.
  async function handleStopCapture({ detail }: React.MouseEvent): Promise<void> {
    if (detail > 1) return
    const tab = await currentTab()
    const reply =
      tab?.id === undefined
        ? null
        : await askBackground<{ message: string }>({ type: 'STOP_CAPTURE', tabId: tab.id })
    setBlockedNotice(reply?.message ?? 'Could not stop the capture. Try again.')
  }

  async function handleStopSession({ detail }: React.MouseEvent): Promise<void> {
    if (detail > 1) return
    setSessionNotice(null)
    try {
      await stopSession()
    } catch {
      setSessionNotice('Could not stop the session. Try again.')
      return
    }
    sessionStopsRef.current += 1
    setSessionActive(false)
    // Stopping the session closes the launched browser a refused switch was put down to.
    setSwitchNotice(null)
    chrome.runtime.sendMessage({ type: 'SESSION_STOPPED' })
  }

  // Withdraws the answer a press still holds when it ends with nothing sent. The app may record
  // the answer later than this, and then refuses it.
  function withdrawAnswerOf(press: Press | null): void {
    if (press?.answerId === undefined) return
    const { answerId } = press
    press.answerId = undefined
    void withdrawAnswer(answerId).then((withdrawn) => {
      if (!withdrawn) setNotWithdrawn(true)
    })
  }

  // Ends the press in progress: the action row comes back, with the notice when there is one.
  function endPress(notice: string | null): void {
    withdrawAnswerOf(pressRef.current)
    pressRef.current = null
    void chrome.storage?.session?.remove(OPEN_WARNING_KEY)
    setVpnPrompt(null)
    if (notice) setBlockedNotice(notice)
  }

  async function handleCaptureNow({ detail }: React.MouseEvent): Promise<void> {
    if (detail > 1) return
    if (!activeCase || capturing || pressRef.current || switchingRef.current) return
    const press: Press = { step: 'checking' }
    pressRef.current = press
    const caseId = activeCase.id
    setBlockedNotice(null)
    setNotWithdrawn(false)
    setSessionNotice(null)
    setSwitchNotice(null)
    const tab = await currentTab()
    if (pressRef.current !== press) return
    if (tab?.id === undefined) {
      endPress(null)
      return
    }
    const tabId = tab.id
    // Asked at every press, so a Capture Session started or stopped in the app while the popup
    // was open is the one the app answers for.
    setVpnPrompt({ step: 'checking' })
    // Ahead of the VPN check, so no answer to its warning is recorded for a Capture that cannot
    // start (#2748).
    let status: StatusAnswer
    try {
      status = await withinAnswerTime(readStatus({ includeCases: false }), QUICK_ANSWER_MS)
    } catch {
      if (pressRef.current === press) endPress(CHECK_UNANSWERED)
      return
    }
    if (pressRef.current !== press) return
    setPaired(status.paired)
    setMismatched(protocolDiffers(status))
    const nameless = status.paired && status.operatorNameSaved === false
    setNoOperatorName(nameless)
    if (!status.paired || nameless) {
      endPress(null)
      return
    }
    let check: VpnWarningCheck
    try {
      // After what is stored is withdrawn, so the app does not answer from the old record. A
      // withdrawal that fails holds nothing up, and a press that ended meanwhile asks nothing.
      check = await withinAnswerTime(
        withdrawStored().then(() => {
          if (pressRef.current !== press) throw new Error('The press has ended')
          return checkVpnWarning(caseId)
        })
      )
    } catch {
      if (pressRef.current === press) endPress(CHECK_UNANSWERED)
      return
    }
    if (pressRef.current !== press) return
    if (!check.warn) {
      await sendCapture(press, tabId, caseId)
      return
    }
    press.step = 'warning'
    void chrome.storage?.session?.set({ [OPEN_WARNING_KEY]: tabId })
    const { canMute, network } = check
    setVpnPrompt({ step: 'warning', tabId, caseId, canMute, network })
  }

  // null is Don't capture: nothing is sent and nothing is recorded, so the Case warns again at
  // the next Capture now, as the app's warning does when it is closed.
  async function handleWarningChoice(choice: VpnWarningChoice | null): Promise<void> {
    const press = pressRef.current
    if (press?.step !== 'warning' || vpnPrompt?.step !== 'warning') return
    if (choice === null) {
      endPress(NOT_SENT)
      return
    }
    const { tabId, caseId, network } = vpnPrompt
    press.step = 'answering'
    void chrome.storage?.session?.remove(OPEN_WARNING_KEY)
    const answerId = crypto.randomUUID()
    press.answerId = answerId
    // A failed write is withdrawAnswer's to meet: it writes the key again.
    chrome.storage?.session?.set({ [ANSWER_KEY_PREFIX + answerId]: true }).catch(() => {})
    setVpnPrompt({ step: 'checking' })
    try {
      // The mute names the network this warning was raised on.
      const mute = choice === 'mute-network' ? { network } : {}
      await withinAnswerTime(answerVpnWarning({ caseId, choice, ...mute, answerId }))
    } catch {
      if (pressRef.current === press) endPress(CHECK_UNANSWERED)
      return
    }
    if (pressRef.current !== press) return
    await sendCapture(press, tabId, caseId)
  }

  async function sendCapture(press: Press, tabId: number, caseId: string): Promise<void> {
    press.step = 'sending'
    // Before the send and in the same turn, so a popup that closes after it cannot withdraw the
    // answer of a Capture that went out.
    if (press.answerId !== undefined) {
      void chrome.storage?.session?.remove(ANSWER_KEY_PREFIX + press.answerId)
    }
    // The background owns the decision: it re-reads the tab's URL and runs the
    // same ignore rules the context-menu route runs, so the popup never matches
    // patterns itself and a capture it cannot make is never sent.
    const response = await askBackground<ManualCaptureResponse>({
      type: 'MANUAL_CAPTURE',
      tabId,
      caseId
    })
    if (!response) {
      setBlockedNotice('Not captured: the extension did not answer. Try again.')
    } else if (response.notReady) {
      setBlockedNotice('Not captured: your ignore rules are still loading. Try again.')
    } else if (response.blocked) {
      setBlockedNotice(
        response.blocked.reason === 'user' && response.blocked.pattern
          ? `Not captured: ignored by your rule ${response.blocked.pattern}`
          : "This page can't be captured."
      )
    } else if (response.alreadyRunning) {
      setBlockedNotice('Not captured: a capture, Tag or Quote in this tab is already running.')
    } else if (!response.started) {
      setBlockedNotice('Not captured: this tab has no page.')
    }
    if (response?.started === true) press.answerId = undefined
    else withdrawAnswerOf(press)
    await refreshPageStatus()
    endPress(null)
  }

  if (loading) {
    return (
      <div className="flex w-[320px] flex-col items-center justify-center bg-canvas py-16 font-body">
        <span className="animate-pulse">
          <Logo />
        </span>
        <span className="sr-only">Connecting to Birdbrain</span>
      </div>
    )
  }

  if (!connected) {
    return (
      <Shell state="offline">
        <div className="min-h-0 flex-1 px-[13px] py-[15px]">
          <div className="flex items-center gap-[7px]">
            <ShieldAlert className="shrink-0 text-red-400" />
            <span className="text-xs font-semibold text-text-primary">
              Can&apos;t reach the Birdbrain app
            </span>
          </div>
          <p className="mt-1 text-[11px] leading-[1.5] text-text-muted">
            Open the desktop app, then retry.
          </p>
          <button
            type="button"
            // A switch whose status read failed lands here without telling the background (#2516).
            onClick={() => void checkStatus(true)}
            className="mt-[11px] h-7 w-full cursor-pointer rounded border-none bg-accent font-body text-xs font-semibold text-white hover:bg-accent-hover"
          >
            Retry connection
          </button>
          {notWithdrawn && <Notice>{NOT_WITHDRAWN}</Notice>}
        </div>
        <Footer version={version} />
      </Shell>
    )
  }

  // Ahead of pairing: a pairing with an app of another version would not hold.
  if (mismatched) {
    return (
      <Shell state="mismatched">
        <div className="min-h-0 flex-1 px-[13px] py-[15px]">
          <div className="flex items-center gap-[7px]">
            <span
              aria-hidden="true"
              className="h-2 w-2 shrink-0 rounded-full border-[1.5px] border-amber-500"
            />
            <span className="text-xs font-semibold text-text-primary">
              Reload Birdbrain Capture
            </span>
          </div>
          <p className="mt-1 text-[11px] leading-[16px] text-text-secondary">
            The Companion&apos;s version does not match Birdbrain. Reload Birdbrain Capture at{' '}
            <span className="font-mono">chrome://extensions</span>. Captures are refused until then.
          </p>
        </div>
        <Footer version={version} />
      </Shell>
    )
  }

  if (!paired) {
    return (
      <Shell state="unpaired">
        <div className="min-h-0 flex-1 px-[13px] py-[15px]">
          <div className="text-xs font-semibold text-text-primary">Pair with Birdbrain</div>
          <p className="mt-1 text-[11px] leading-[1.5] text-text-muted">
            This browser is not paired with the Birdbrain app on this computer. In Birdbrain, open
            Settings, Browser extension, and enter the code it shows in the Companion&apos;s
            options.
          </p>
          <button
            type="button"
            onClick={() => {
              void chrome.runtime.openOptionsPage()
            }}
            className="mt-[11px] h-7 w-full cursor-pointer rounded border-none bg-accent font-body text-xs font-semibold text-white hover:bg-accent-hover"
          >
            Open options
          </button>
        </div>
        <Footer version={version} />
      </Shell>
    )
  }

  if (!activeCase) {
    return (
      <Shell state="nocase">
        <div className="min-h-0 flex-1 px-[13px] py-[15px]">
          <div className="text-xs font-semibold text-text-primary">No case selected</div>
          {cases.length === 0 ? (
            <p className="mt-[11px] text-[11px] leading-[1.5] text-text-faint">
              No cases yet. Create one in the Birdbrain app.
            </p>
          ) : (
            <div className="relative mt-[11px]" ref={menuRef}>
              <button
                type="button"
                ref={triggerRef}
                onClick={() => setMenuOpen((open) => !open)}
                disabled={switching}
                aria-haspopup="listbox"
                aria-expanded={menuOpen}
                className="flex h-7 w-full cursor-pointer items-center gap-2 rounded border border-border-strong bg-canvas px-[10px] font-body hover:border-text-faint disabled:cursor-default disabled:opacity-45"
              >
                <span className="min-w-0 flex-1 truncate text-left text-xs text-text-muted">
                  {switching ? 'Switching' : 'Select a case…'}
                </span>
                <ChevronDown className="shrink-0 text-text-muted" />
              </button>
              {menuOpen && (
                <CaseMenu
                  cases={cases}
                  activeCaseId={null}
                  role="listbox"
                  footnote={CASE_MENU_NOTE}
                  onPick={handlePickCase}
                  className="left-0 right-0"
                />
              )}
            </div>
          )}
          {switchNotice && <Notice>{switchNotice}</Notice>}
          {notWithdrawn && <Notice>{NOT_WITHDRAWN}</Notice>}
          <div className="mt-[9px] flex items-start gap-[7px] rounded-md border border-border bg-canvas px-[10px] py-2">
            <Lock className="mt-px shrink-0 text-text-faint" />
            <span className="text-[11px] leading-[1.5] text-text-faint">
              The extension sends what you capture or select only to the Birdbrain app on this
              computer.
            </span>
          </div>
        </div>
        <Footer version={version} />
      </Shell>
    )
  }

  const status = derivePageStatus(pageStatus, now)
  const matchSummary = deriveMatchSummary(pageStatus)
  // `rulesLoaded` is part of the condition, not a detail: until the operator's
  // ignore rules reach the worker, `blocked === null` only means the empty list
  // matched nothing.
  const capturable =
    pageStatus !== null &&
    pageStatus.url !== null &&
    pageStatus.rulesLoaded &&
    pageStatus.blocked === null
  const justCaptured = pageStatus?.lastCapture != null && now - pageStatus.lastCapture.at < 60_000
  const StatusIcon =
    status.tone === 'captured' ? CheckCircle : status.tone === 'blocked' ? Ban : Clock
  const checking = vpnPrompt?.step === 'checking'
  const offersCapture = capturable && !capturing && !justCaptured

  return (
    <Shell state={sessionActive ? 'recording' : 'connected'}>
      <div className="flex shrink-0 items-center justify-between gap-2 border-b border-border px-[13px] py-[9px]">
        <div className="relative min-w-0" ref={menuRef}>
          <div className="text-[10px] font-semibold uppercase tracking-[0.05em] text-text-faint">
            Active Case
          </div>
          <button
            type="button"
            ref={triggerRef}
            onClick={() => setMenuOpen((open) => !open)}
            disabled={switching}
            aria-haspopup="menu"
            aria-expanded={menuOpen}
            className="mt-0.5 flex max-w-full cursor-pointer items-center gap-[5px] border-none bg-transparent p-0 font-body disabled:cursor-default disabled:opacity-45"
          >
            <span className="truncate text-xs font-semibold text-text-primary">
              {activeCase.name}
            </span>
            <ChevronDown className="shrink-0 text-text-muted" />
          </button>
          {menuOpen && (
            <CaseMenu
              cases={cases}
              activeCaseId={activeCase.id}
              role="menu"
              footnote={CASE_MENU_NOTE}
              onPick={handlePickCase}
              className="left-0 w-[228px]"
            />
          )}
        </div>
        <button
          type="button"
          onClick={() => openInApp('open')}
          title="Open Birdbrain"
          className="shrink-0 cursor-pointer border-none bg-transparent p-0 font-body text-[11px] font-semibold text-accent hover:text-accent-hover"
        >
          Switch in app
        </button>
      </div>

      <div className="min-h-0 flex-1 px-[13px] py-[11px]">
        <div className="flex items-center gap-[7px]">
          <StatusIcon className="shrink-0 text-text-faint" />
          <span className="min-w-0 flex-1 text-xs font-semibold text-text-primary">
            {status.text}
          </span>
          {/* Here and not in the action row: the Capture can end just before a second click, and
              Stop session must not be what that click lands on. */}
          {capturing && (
            <button
              type="button"
              onClick={handleStopCapture}
              className={`${STOP_BUTTON} shrink-0 px-3`}
            >
              Stop capture
            </button>
          )}
        </div>
        {status.sub && (
          <div className="mt-[3px] break-words pl-5 text-[11px] text-text-muted">{status.sub}</div>
        )}
        {matchSummary && (
          <div className="mt-3 border-t border-border pt-[9px] text-[11px] text-text-muted">
            {matchSummary}
          </div>
        )}
        {!vpnPrompt && (
          <p className="mt-2 text-[11px] leading-[1.6] text-text-faint">
            For a scrolling screenshot, right-click the page.
          </p>
        )}
        {offersCapture && noOperatorName && <Notice>{NO_OPERATOR_NAME}</Notice>}
        {switchNotice && <Notice>{switchNotice}</Notice>}
        {blockedNotice && <Notice>{blockedNotice}</Notice>}
        {notWithdrawn && <Notice>{NOT_WITHDRAWN}</Notice>}
        {sessionActive && sessionNotice && <Notice>{sessionNotice}</Notice>}
      </div>

      {vpnPrompt?.step === 'warning' ? (
        <VpnWarningPanel canMute={vpnPrompt.canMute} onChoose={handleWarningChoice} />
      ) : (
        (sessionActive || offersCapture) && (
          // Two fixed columns, so Stop session does not widen over Capture now when that goes.
          <div className="grid shrink-0 grid-cols-2 gap-[7px] border-t border-border px-[13px] py-[10px]">
            {sessionActive && (
              <button
                type="button"
                onClick={handleStopSession}
                disabled={checking}
                className={`${STOP_BUTTON} disabled:cursor-default disabled:opacity-45`}
              >
                Stop session
              </button>
            )}
            {offersCapture && noOperatorName && (
              <button
                type="button"
                // The guard handleStopCapture describes: a double click on Capture now can end here.
                onClick={({ detail }) => {
                  if (detail <= 1) openInApp('settings?section=operator')
                }}
                className="col-start-2 h-7 cursor-pointer rounded border border-border-strong bg-transparent px-3 font-body text-xs font-medium text-text-primary hover:bg-surface"
              >
                Set Operator name
              </button>
            )}
            {offersCapture && !noOperatorName && (
              <button
                type="button"
                onClick={handleCaptureNow}
                disabled={checking || switching}
                className="col-start-2 flex h-7 cursor-pointer items-center justify-center gap-1.5 rounded border border-border-strong bg-transparent px-3 font-body text-xs font-medium text-text-primary hover:bg-surface disabled:cursor-default disabled:opacity-45"
              >
                {(checking || switching) && (
                  <Spinner className="animate-spin motion-reduce:animate-none" />
                )}
                {checking ? 'Checking' : switching ? 'Switching' : 'Capture now'}
              </button>
            )}
          </div>
        )
      )}

      <Footer version={version} />
    </Shell>
  )
}
