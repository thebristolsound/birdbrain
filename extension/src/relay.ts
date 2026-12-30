import { COMPANION_PROTOCOL, importPairingSecret, randomNonce } from '@shared/companionPairing'
import {
  checkRelay,
  createRelayGuard,
  proveRelay,
  RELAY_CLOSE_REASONS,
  RELAY_COMMANDS_MS,
  RELAY_OPTIONAL_COMMANDS,
  RELAY_OPTIONAL_MS,
  RELAY_PROOF_HEADER,
  RELAY_ROUTES,
  RELAY_WAIT_MS,
  sha256Hex,
  type RelayClose,
  type RelayCloseReason,
  type RelayCommand,
  type RelayEvent,
  type RelayOpen,
  type RelayOpenAnswer,
  type RelayResult,
  type RelayStep,
  type RelayTurn,
  type RelayTurnAnswer
} from '@shared/companionRelay'
import { ApiError, pairedFetch } from '@extension/utils/api'
import { readPairing } from '@extension/utils/pairing'

// The Companion's end of the relay (#2379): it attaches Chrome's debugger to one tab, runs the
// commands the app sends and returns what the browser answered. It chooses no command. It holds
// each one to the list in @shared/companionRelay, whatever the app asks for, and it attaches only
// after the app has proved it holds this browser's pairing.

// The version of the DevTools protocol asked for. Chrome refuses an attach that names an old one.
const CDP_VERSION = '1.3'

// What the browser says once the tab has left the page the session began on. Chrome does not report
// a detach then, and answers later commands from the new page (amendment A7).
const LEFT_THE_PAGE = ['Inspected target navigated or closed', 'Not attached to an active page']
// What it says to a command when the session is gone, just before it reports why.
const DETACHED = ['Detached while handling command', 'Debugger is not attached']
const DETACH_REPORT_MS = 1_000

/** Why no session ran, or how it ended when the app did not finish it. */
export type RelayEnding =
  | RelayCloseReason
  | 'not_paired'
  | 'protocol_mismatch'
  | 'app_unreachable'
  | 'app_refused'
  | 'app_unproven'

export interface RelayReport {
  ended: 'finished' | RelayEnding
  detail?: string
  url?: string
  title?: string
  /** Every command sent to the tab, in order. Names alone: a parameter can hold an address. */
  sent: string[]
}

class RelayEnded extends Error {
  constructor(
    readonly ending: RelayEnding,
    detail = ''
  ) {
    super(detail)
  }
}

const messageOf = (err: unknown): string => (err instanceof Error ? err.message : String(err))

// Chrome gives a failed command as a JSON object in the error's text.
function commandError(err: unknown): string {
  const text = messageOf(err)
  try {
    const { message } = JSON.parse(text) as { message?: unknown }
    return typeof message === 'string' ? message : text
  } catch {
    return text
  }
}

const startsWithAny = (text: string, starts: string[]): boolean =>
  starts.some((start) => text.startsWith(start))

// Sends one signed message and returns the app's answer once its proof is right.
async function exchange<T>(key: CryptoKey, turn: RelayTurn, message: object): Promise<T> {
  const body = JSON.stringify(message)
  let res: Response
  try {
    res = await pairedFetch(RELAY_ROUTES[turn.kind], {
      method: 'POST',
      headers: { [RELAY_PROOF_HEADER]: await proveRelay(key, 'companion', turn, body) },
      body,
      signal: AbortSignal.timeout(RELAY_WAIT_MS)
    })
  } catch (err) {
    if (!(err instanceof ApiError)) throw new RelayEnded('app_unreachable', messageOf(err))
    throw new RelayEnded(err.status === 401 ? 'not_paired' : 'protocol_mismatch', err.detail)
  }
  if (res.status === 409) throw new RelayEnded('protocol_mismatch')
  if (!res.ok) throw new RelayEnded('app_refused')
  const answer = await res.text()
  const proof = res.headers.get(RELAY_PROOF_HEADER) ?? ''
  if (!(await checkRelay(key, 'app', turn, answer, proof))) throw new RelayEnded('app_unproven')
  return JSON.parse(answer) as T
}

/** The attached tab: what it has sent, and why it went away when it did. */
function watchTab(tabId: number) {
  const guard = createRelayGuard()
  const sent: string[] = []
  let events: RelayEvent[] = []
  let attached = false
  let left: RelayEnded | null = null
  let reportLeft = (): void => {}
  const leaving = new Promise<void>((resolve) => (reportLeft = resolve))

  const onEvent = (source: chrome.debugger.Debuggee, method: string, params?: object): void => {
    if (attached && source.tabId === tabId) events.push({ method, params })
  }
  const onDetach = (source: chrome.debugger.Debuggee, reason: string): void => {
    if (!attached || source.tabId !== tabId) return
    attached = false
    left ??= new RelayEnded(reason === 'canceled_by_user' ? reason : 'target_closed')
    reportLeft()
  }
  chrome.debugger.onEvent.addListener(onEvent)
  chrome.debugger.onDetach.addListener(onDetach)

  const within = async <T>(ms: number, work: Promise<T>): Promise<T | 'time up'> => {
    let timer: ReturnType<typeof setTimeout> | undefined
    const timeUp = new Promise<'time up'>((resolve) => {
      timer = setTimeout(() => resolve('time up'), ms)
    })
    return Promise.race([work, timeUp]).finally(() => clearTimeout(timer))
  }

  async function runOne({ id, method, params }: RelayCommand): Promise<RelayResult> {
    const { expression } = params
    const hash = typeof expression === 'string' ? await sha256Hex(expression) : null
    const refusal = guard.refusal(method, params, hash)
    if (refusal !== null) {
      console.warn(`[Birdbrain] Relay command refused: ${refusal}`)
      throw new RelayEnded('command_refused', refusal)
    }
    // Also once the turn ran out of time, so nothing more of it reaches the tab.
    if (!attached) throw left ?? new RelayEnded('failed', 'The tab is no longer attached')
    sent.push(method)
    try {
      const answer = chrome.debugger.sendCommand({ tabId }, method, params)
      const result = await (RELAY_OPTIONAL_COMMANDS.includes(method)
        ? within(RELAY_OPTIONAL_MS, answer)
        : answer)
      if (result === 'time up') {
        return { id, error: `The browser took over ${RELAY_OPTIONAL_MS} ms for ${method}` }
      }
      guard.answered(method, result)
      return { id, result }
    } catch (err) {
      const error = commandError(err)
      if (startsWithAny(error, LEFT_THE_PAGE)) throw new RelayEnded('navigated', error)
      if (startsWithAny(error, DETACHED)) {
        await within(DETACH_REPORT_MS, leaving)
        throw left ?? new RelayEnded('failed', error)
      }
      return { id, error }
    }
  }

  return {
    sent,
    /** Throws when the tab went away while nothing was being asked of it. */
    stillThere(): void {
      if (left) throw left
    },
    async attach(): Promise<void> {
      try {
        await chrome.debugger.attach({ tabId }, CDP_VERSION)
        attached = true
      } catch (err) {
        throw new RelayEnded('attach_refused', messageOf(err))
      }
    },
    async run(commands: RelayCommand[]): Promise<Pick<RelayStep, 'results' | 'events'>> {
      const inOrder = async (): Promise<RelayResult[]> => {
        const results: RelayResult[] = []
        for (const command of commands) results.push(await runOne(command))
        return results
      }
      const results = await within(RELAY_COMMANDS_MS, inOrder())
      if (results === 'time up') throw new RelayEnded('browser_timeout')
      const turn = { results, events }
      events = []
      return turn
    },
    async release(): Promise<void> {
      chrome.debugger.onEvent.removeListener(onEvent)
      chrome.debugger.onDetach.removeListener(onDetach)
      if (!attached) return
      attached = false
      await chrome.debugger.detach({ tabId }).catch(() => {})
    }
  }
}

/** Runs one relay session on the tab. Never rejects: the report says how it ended. */
export async function runRelay(tabId: number): Promise<RelayReport> {
  const tab = watchTab(tabId)
  let key: CryptoKey | null = null
  let relayId = ''
  let seq = 0
  try {
    const pairing = await readPairing()
    if (!pairing) throw new RelayEnded('not_paired')
    key = await importPairingSecret(pairing.secret)
    const nonce = randomNonce()
    const opening: RelayOpen = {
      protocol: COMPANION_PROTOCOL,
      pairingId: pairing.pairingId,
      nonce
    }
    const opened = await exchange<RelayOpenAnswer>(key, { kind: 'open', id: nonce, seq }, opening)
    relayId = opened.relayId
    let answer: RelayTurnAnswer = opened
    if ('commands' in answer) await tab.attach()
    while ('commands' in answer) {
      const step: RelayStep = { relayId, ...(await tab.run(answer.commands)) }
      answer = await exchange<RelayTurnAnswer>(key, { kind: 'step', id: relayId, seq: ++seq }, step)
      tab.stillThere()
    }
    relayId = ''
    const { outcome } = answer
    if ('error' in outcome) throw new RelayEnded('failed', outcome.error)
    return { ended: 'finished', ...outcome, sent: tab.sent }
  } catch (err) {
    const end = err instanceof RelayEnded ? err : new RelayEnded('failed', messageOf(err))
    await tab.release()
    const reason = RELAY_CLOSE_REASONS.find((known) => known === end.ending)
    if (key && relayId && reason) {
      const closing: RelayClose = { relayId, reason }
      // The app gives up on the session by itself when this does not reach it.
      await exchange(key, { kind: 'close', id: relayId, seq: seq + 1 }, closing).catch(() => {})
    }
    return { ended: end.ending, detail: end.message || undefined, sent: tab.sent }
  } finally {
    await tab.release()
  }
}

/** The same, on the tab in front of the browser window last in use. */
export async function relayFrontTab(): Promise<RelayReport> {
  const window = await chrome.windows.getLastFocused({ populate: true, windowTypes: ['normal'] })
  const tab = window.tabs?.find(({ active }) => active)
  if (tab?.id === undefined) return { ended: 'attach_refused', detail: 'No tab', sent: [] }
  return runRelay(tab.id)
}
