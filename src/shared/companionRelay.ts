// The channel the app drives a tab of the Operator's browser through (#2379, Companion design D1
// to D4). The Companion opens a relay session with one POST and sends one more for each step, with
// the results of the last commands; the app answers each with its next commands or the outcome.
//
// Both sides run this one file. It holds the fixed list of what may cross the relay, and how each
// message is signed. The Companion holds to the list whatever the app asks for, so a program that
// answered in the app's place could still not read a cookie, run a script of its own or navigate.

import { checkFields, signFields, type Side } from '@shared/companionPairing'

export const RELAY_ROUTES = {
  open: '/api/relay/open',
  step: '/api/relay/step',
  close: '/api/relay/close'
} as const

export const RELAY_PROOF_HEADER = 'X-Birdbrain-Proof'

/** How long the Companion gives the browser to answer the commands of one turn. */
export const RELAY_COMMANDS_MS = 20_000
/** How long the browser gets for a screenshot, which can be slow or never come for a tab that is not
 *  in view, and for a PDF, which waits on every frame of the page. Shorter, so that the turn goes on
 *  and the Capture keeps everything else. */
export const RELAY_OPTIONAL_MS = 15_000
/** The commands with that limit: those a Capture can do without. */
export const RELAY_OPTIONAL_COMMANDS: readonly string[] = [
  'Page.captureScreenshot',
  'Page.printToPDF'
] satisfies RelayMethod[]
/** How long each side waits for the other's next message. Longer, so a slow tab is told as one. */
export const RELAY_WAIT_MS = 30_000

/**
 * Every command that may cross, with every parameter it may carry. One left out here is refused by
 * both sides. No command that returns a cookie value, navigates, types or clicks belongs here, and
 * neither does `Runtime.enable`, `Debugger.enable` or `Log.enable` (D3).
 */
export const RELAY_COMMANDS = {
  'Page.getFrameTree': [],
  'Page.createIsolatedWorld': ['frameId', 'worldName'],
  'Runtime.evaluate': ['contextId', 'expression', 'returnByValue'],
  'Page.getNavigationHistory': [],
  'Page.getLayoutMetrics': [],
  'Page.captureScreenshot': ['format', 'fromSurface', 'captureBeyondViewport', 'clip'],
  'Page.captureSnapshot': ['format'],
  'Page.printToPDF': []
} as const satisfies Record<string, readonly string[]>

export type RelayMethod = keyof typeof RELAY_COMMANDS

const ALLOWED_PARAMS: ReadonlyMap<string, readonly string[]> = new Map(
  Object.entries(RELAY_COMMANDS)
)

/**
 * The scripts `Runtime.evaluate` may run, by the SHA-256 of their text, in hex, each with what it
 * reads or does. The texts are in src/main/services/companionCapture.ts, and those of Scroll-to-load
 * in backgroundRenderer.ts.
 */
export const RELAY_SCRIPTS: ReadonlyMap<string, string> = new Map([
  ['465e148293992545a90603c885cf1fbfe716a4a809f0382d6182c908b5458ea5', 'device pixel ratio'],
  ['c5c4aa78e1eec03701552549fa179bc23adfda37f20a54684676f13af0ce0cb2', 'content type'],
  ['b443ba1f6332d4884c6c38e7df41e13c2efd83761e93cf6ea261353c0e95dd71', 'finished loads'],
  ['b3a956b6558344525d945b93031c1cf6696b92fdffe823e61d0d6bb1e3721b06', 'Birdbrain nodes'],
  ['76e212837cd1c547729e10f6c19e81b148e069dab190837a921798d6e1157639', 'page text'],
  ['ad98e9a1dfcb2011ed4da514769699edd278d7e7ae43f167bcdffd3fe696f63f', 'scroll step'],
  ['bb58f7e72347b94fa8c7c308cbf4a5582d4ac7bedce1382437847f4f32ced490', 'scroll reset']
])

export interface RelayGuard {
  /**
   * Why the command may not be sent, or null when it may. `scriptHash` is the SHA-256 of its
   * `expression`, which each side computes with what it has.
   */
  refusal(method: string, params: Record<string, unknown>, scriptHash: string | null): string | null
  /** Notes an isolated world the browser made in this session. */
  answered(method: string, result: unknown): void
}

/** The list applied to one session, which has to remember the isolated worlds it made. */
export function createRelayGuard(): RelayGuard {
  const worlds = new Set<unknown>()
  return {
    refusal(method, params, scriptHash) {
      const allowed = ALLOWED_PARAMS.get(method)
      if (!allowed) return `${method} is not on the relay's command list`
      const extra = Object.keys(params).find((name) => !allowed.includes(name))
      if (extra !== undefined) return `${method} may not pass ${extra}`
      if (method !== 'Runtime.evaluate') return null
      if (scriptHash === null || !RELAY_SCRIPTS.has(scriptHash)) {
        return `${method} may not run a script that is not on the relay's list`
      }
      return worlds.has(params.contextId)
        ? null
        : `${method} may only run in an isolated world this session made`
    },
    answered(method, result) {
      if (method !== 'Page.createIsolatedWorld') return
      const { executionContextId } = (result ?? {}) as { executionContextId?: unknown }
      if (typeof executionContextId === 'number') worlds.add(executionContextId)
    }
  }
}

export interface RelayOpen {
  protocol: number
  pairingId: string
  nonce: string
}

export interface RelayCommand {
  id: number
  method: string
  params: Record<string, unknown>
}

/** What the browser answered a command with: `error` is its text when the command failed. */
export interface RelayResult {
  id: number
  result?: unknown
  error?: string
}

export interface RelayEvent {
  method: string
  params?: unknown
}

export interface RelayStep {
  relayId: string
  results: RelayResult[]
  events: RelayEvent[]
}

// Why the Companion ended a session. The first two are Chrome's own detach reasons.
export const RELAY_CLOSE_REASONS = [
  'canceled_by_user',
  'target_closed',
  'navigated',
  'attach_refused',
  'command_refused',
  'browser_timeout',
  'failed'
] as const
export type RelayCloseReason = (typeof RELAY_CLOSE_REASONS)[number]

export interface RelayClose {
  relayId: string
  reason: RelayCloseReason
}

export type RelayOutcome = { url: string; title: string } | { error: string }
export type RelayTurnAnswer = { commands: RelayCommand[] } | { outcome: RelayOutcome }
export type RelayOpenAnswer = RelayTurnAnswer & { relayId: string }

/**
 * Which message of which session a proof is for. An opening has no session id yet, so its `id` is
 * the Companion's nonce. After it `id` is the session's, and `seq` counts up from 1.
 */
export interface RelayTurn {
  kind: keyof typeof RELAY_ROUTES
  id: string
  seq: number
}

// The side, the turn and the whole body are in the proof, so a message cannot be changed, sent
// again, moved to another session, or handed back to the side that made it.
async function relayFields(side: Side, turn: RelayTurn, body: string): Promise<string[]> {
  return ['relay', side, turn.kind, turn.id, String(turn.seq), await sha256Hex(body)]
}

export async function sha256Hex(text: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text))
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, '0')).join('')
}

export const proveRelay = async (
  key: CryptoKey,
  side: Side,
  turn: RelayTurn,
  body: string
): Promise<string> => signFields(key, await relayFields(side, turn, body))

export const checkRelay = async (
  key: CryptoKey,
  side: Side,
  turn: RelayTurn,
  body: string,
  proof: string
): Promise<boolean> => checkFields(key, proof, await relayFields(side, turn, body))
