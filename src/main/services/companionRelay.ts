import { createHash, randomUUID } from 'crypto'
import { z } from 'zod'
import type { ZodType } from 'zod'
import {
  checkRelay,
  createRelayGuard,
  proveRelay,
  RELAY_CLOSE_REASONS,
  RELAY_WAIT_MS,
  type RelayClose,
  type RelayCommand,
  type RelayOpen,
  type RelayOpenAnswer,
  type RelayOutcome,
  type RelayStep,
  type RelayTurn,
  type RelayTurnAnswer
} from '@shared/companionRelay'
import {
  codedError,
  createRoutedClient,
  type CdpClient,
  type CommandRefusal,
  type TransportSink
} from '@main/services/launchedBrowser/cdpClient'
import type { PairingService } from '@main/services/companionPairing'
import { logger } from '@main/services/logger'
import { code } from '@main/services/logSafe'

// The app's end of the relay (#2379). It drives a tab of the Operator's browser through the
// Companion, with the launched browser's CDP client over a third transport: a command waits here
// until the Companion's next request, whose answer carries it, and the request after that brings
// its result. The message shapes, the list of commands and the proofs are in
// @shared/companionRelay.
//
// A session asks for the tab's navigation history, which is every page in its back and forward list,
// and keeps the current page's address and title. It takes no Capture: this module writes no row, no
// file and no Manifest Entry, and no log line of it holds an address. The engine that takes one is
// companionCapture.ts, and no caller passes it as `task` yet.

const RelayOpenSchema: ZodType<RelayOpen> = z.object({
  protocol: z.number(),
  pairingId: z.string().max(100),
  nonce: z.string().min(1).max(100)
})
const RelayStepSchema: ZodType<RelayStep> = z.object({
  relayId: z.string().max(100),
  results: z.array(
    z.object({ id: z.number(), result: z.unknown().optional(), error: z.string().optional() })
  ),
  events: z.array(z.object({ method: z.string(), params: z.unknown().optional() }))
})
const RelayCloseSchema: ZodType<RelayClose> = z.object({
  relayId: z.string().max(100),
  reason: z.enum(RELAY_CLOSE_REASONS)
})

export function parseJson(text: string): unknown {
  try {
    return JSON.parse(text)
  } catch {
    return null
  }
}

/** An answer as it goes out, with the app's proof over exactly this text. */
export interface SignedAnswer {
  text: string
  proof: string
}

type Handler = (text: string, proof: string) => Promise<SignedAnswer | null>

/** The three messages. Null is a refusal, and does not say which check failed. */
export type CompanionRelay = Record<RelayTurn['kind'], Handler>

export interface CompanionRelayOptions {
  pairing: Pick<PairingService, 'relayKey'>
  /** What a session does with the tab. */
  task?: (client: CdpClient) => Promise<RelayOutcome>
  waitMs?: number
}

/** The current page's address and title, and what a session does with the tab by default. */
export async function readTab(client: CdpClient): Promise<{ url: string; title: string }> {
  const { currentIndex, entries } = await client.send('Page.getNavigationHistory', {})
  const entry = entries[currentIndex]
  if (typeof entry?.url !== 'string' || typeof entry.title !== 'string') {
    throw codedError('The tab named no current page', 'RELAY_NO_ENTRY')
  }
  return { url: entry.url, title: entry.title }
}

/** One tab's client, whose commands go out in turns. */
function startTurns(task: (client: CdpClient) => Promise<RelayOutcome>): {
  client: CdpClient
  deliver: (step: RelayStep) => void
  next: () => Promise<RelayTurnAnswer>
} {
  const guard = createRelayGuard()
  const methods = new Map<number, string>()
  let queue: RelayCommand[] = []
  let wake = (): void => {}
  const nextCommand = (): Promise<void> => new Promise((resolve) => (wake = resolve))
  let queued = nextCommand()
  let sink: TransportSink = { message: () => {}, ended: () => {} }

  const refusal: CommandRefusal = (method, params) => {
    const given = params as Record<string, unknown>
    const { expression } = given
    const hash =
      typeof expression === 'string' ? createHash('sha256').update(expression).digest('hex') : null
    const why = guard.refusal(method, given, hash)
    return why === null ? null : codedError(why, 'RELAY_NOT_LISTED')
  }
  // A command's time starts before the Companion has it, so it gets longer than the browser does.
  const client = createRoutedClient(RELAY_WAIT_MS, refusal, (opened) => {
    sink = opened
    return {
      write(text) {
        const command = JSON.parse(text) as RelayCommand
        methods.set(command.id, command.method)
        queue.push(command)
        wake()
      },
      close: () => {}
    }
  })

  const finished = task(client).then((outcome) => ({ outcome }))
  // A session that ends early leaves nobody waiting for this.
  finished.catch(() => {})

  return {
    client,
    deliver({ results, events }) {
      for (const { method, params } of events) sink.message(JSON.stringify({ method, params }))
      for (const { id, result, error } of results) {
        const message = error ?? (result === undefined ? 'the Companion sent no result' : null)
        if (message === null) guard.answered(methods.get(id) ?? '', result)
        sink.message(JSON.stringify({ id, result, error: message === null ? null : { message } }))
      }
    },
    // The commands the task has sent since the last turn, or its outcome once it has one. Rejects
    // when the task failed. The client's own limit on a command ends a wait for a result the
    // Companion never gave.
    async next() {
      const done = await Promise.race([finished, queued])
      if (done) return done
      const commands = queue
      queue = []
      queued = nextCommand()
      return { commands }
    }
  }
}

interface RelaySession extends ReturnType<typeof startTurns> {
  pairingId: string
  /** The number the Companion's next message must be signed with. */
  seq: number
  idle?: ReturnType<typeof setTimeout>
}

interface Admitted<T> {
  message: T
  session: RelaySession
  key: CryptoKey
  turn: RelayTurn
}

export function createCompanionRelay(options: CompanionRelayOptions): CompanionRelay {
  const { pairing, task = readTab, waitMs = RELAY_WAIT_MS } = options
  const sessions = new Map<string, RelaySession>()
  // Every opening taken since the app started, so a copy of one opens nothing.
  const openings = new Set<string>()

  function end(relayId: string, session: RelaySession): void {
    clearTimeout(session.idle)
    sessions.delete(relayId)
    session.client.close()
  }

  async function signed(key: CryptoKey, turn: RelayTurn, body: object): Promise<SignedAnswer> {
    const text = JSON.stringify(body)
    return { text, proof: await proveRelay(key, 'app', turn, text) }
  }

  async function nextTurn(relayId: string, session: RelaySession): Promise<RelayTurnAnswer> {
    let answer: RelayTurnAnswer
    try {
      answer = await session.next()
      if ('outcome' in answer) logger.info('companionRelay', 'companionRelay.finished')
    } catch (err) {
      logger.warn('companionRelay', 'companionRelay.failed', undefined, err)
      answer = { outcome: { error: err instanceof Error ? err.message : String(err) } }
    }
    if ('outcome' in answer) {
      end(relayId, session)
      return answer
    }
    session.idle = setTimeout(() => {
      logger.warn('companionRelay', 'companionRelay.timed_out')
      end(relayId, session)
    }, waitMs)
    session.idle.unref()
    return answer
  }

  // A later message of a session. The pairing is looked up each time, so removing it ends the
  // session at the next message.
  async function admit<T extends { relayId: string }>(
    kind: RelayTurn['kind'],
    schema: ZodType<T>,
    text: string,
    proof: string
  ): Promise<Admitted<T> | null> {
    const parsed = schema.safeParse(parseJson(text))
    const session = parsed.success ? sessions.get(parsed.data.relayId) : undefined
    if (!parsed.success || !session) return null
    const turn = { kind, id: parsed.data.relayId, seq: session.seq }
    const key = await pairing.relayKey(session.pairingId)
    if (!key || !(await checkRelay(key, 'companion', turn, text, proof))) return null
    // From here nothing awaits, so of two copies sent together only the first is taken.
    if (session.seq !== turn.seq || !sessions.has(turn.id)) return null
    session.seq += 1
    clearTimeout(session.idle)
    return { message: parsed.data, session, key, turn }
  }

  return {
    async open(text, proof) {
      const parsed = RelayOpenSchema.safeParse(parseJson(text))
      if (!parsed.success) return null
      const { pairingId, nonce } = parsed.data
      const turn: RelayTurn = { kind: 'open', id: nonce, seq: 0 }
      const key = await pairing.relayKey(pairingId)
      if (!key || !(await checkRelay(key, 'companion', turn, text, proof))) return null
      if (openings.has(nonce)) return null
      openings.add(nonce)
      const relayId = randomUUID()
      const session: RelaySession = { ...startTurns(task), pairingId, seq: 1 }
      sessions.set(relayId, session)
      const answer: RelayOpenAnswer = { relayId, ...(await nextTurn(relayId, session)) }
      return signed(key, turn, answer)
    },

    async step(text, proof) {
      const admitted = await admit('step', RelayStepSchema, text, proof)
      if (!admitted) return null
      const { message, session, key, turn } = admitted
      session.deliver(message)
      return signed(key, turn, await nextTurn(turn.id, session))
    },

    async close(text, proof) {
      const admitted = await admit('close', RelayCloseSchema, text, proof)
      if (!admitted) return null
      const { message, session, key, turn } = admitted
      logger.info('companionRelay', 'companionRelay.closed_by_companion', {
        errorCode: code(message.reason.toUpperCase())
      })
      end(turn.id, session)
      return signed(key, turn, {})
    }
  }
}
