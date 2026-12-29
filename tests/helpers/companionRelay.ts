// Either side of the relay, signed as the real one signs it (#2379), so a test can play the
// Companion to the app, or an app that asks for what it must not to the Companion.
import { COMPANION_PROTOCOL, importPairingSecret, randomNonce } from '@shared/companionPairing'
import {
  checkRelay,
  proveRelay,
  type RelayCommand,
  type RelayOpenAnswer,
  type RelayOutcome,
  type RelayResult,
  type RelayTurn,
  type RelayTurnAnswer
} from '@shared/companionRelay'
import type { PairedCompanion } from './companionPairing'

export interface SignedText {
  text: string
  proof: string
}

/** The app's three routes, over whatever carries the messages. */
export type AppRelay = Record<
  RelayTurn['kind'],
  (text: string, proof: string) => Promise<SignedText | null>
>

/** Signs a message, sends it and checks the answer's proof. Null when the app refused it. */
export async function askRelay<T>(
  app: AppRelay,
  secret: string,
  turn: RelayTurn,
  message: object
): Promise<T | null> {
  const key = await importPairingSecret(secret)
  const text = JSON.stringify(message)
  const answer = await app[turn.kind](text, await proveRelay(key, 'companion', turn, text))
  if (!answer) return null
  if (!(await checkRelay(key, 'app', turn, answer.text, answer.proof))) {
    throw new Error('The answer carries no proof that the app made it')
  }
  return JSON.parse(answer.text) as T
}

export function openRelay(
  app: AppRelay,
  { pairingId, secret }: PairedCompanion
): Promise<RelayOpenAnswer | null> {
  const nonce = randomNonce()
  const message = { protocol: COMPANION_PROTOCOL, pairingId, nonce }
  return askRelay(app, secret, { kind: 'open', id: nonce, seq: 0 }, message)
}

export function stepRelay(
  app: AppRelay,
  { secret }: PairedCompanion,
  seq: number,
  relayId: string,
  results: object[],
  events: object[] = []
): Promise<RelayTurnAnswer | null> {
  const turn: RelayTurn = { kind: 'step', id: relayId, seq }
  return askRelay(app, secret, turn, { relayId, results, events })
}

/** One turn's commands, or how to make them from the results of the turn before. */
export type ScriptedTurn = RelayCommand[] | ((results: RelayResult[]) => RelayCommand[])

/** An app that holds the pairing and sends exactly these commands, a list for each turn. */
export function scriptedApp(
  secretOf: () => string,
  turns: ScriptedTurn[],
  outcome: RelayOutcome = { url: 'about:blank', title: '' }
): AppRelay & { received: { kind: string; body: Record<string, unknown> }[] } {
  const received: { kind: string; body: Record<string, unknown> }[] = []
  const relayId = 'scripted'
  let seq = 0
  const answer =
    (kind: RelayTurn['kind']) =>
    async (text: string): Promise<SignedText> => {
      const body = JSON.parse(text) as Record<string, unknown>
      received.push({ kind, body })
      const scripted = turns[seq]
      const commands =
        typeof scripted === 'function' ? scripted(body.results as RelayResult[]) : scripted
      const next: RelayTurnAnswer = commands ? { commands } : { outcome }
      const turn: RelayTurn = { kind, id: kind === 'open' ? String(body.nonce) : relayId, seq }
      seq += 1
      const key = await importPairingSecret(secretOf())
      const answered = JSON.stringify(kind === 'open' ? { relayId, ...next } : next)
      return { text: answered, proof: await proveRelay(key, 'app', turn, answered) }
    }
  return { received, open: answer('open'), step: answer('step'), close: answer('close') }
}
