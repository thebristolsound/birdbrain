// The Companion's side of pairing and of a session, over whatever carries the messages (#2379): the
// service itself, or a real request to the Capture Server.
import {
  COMPANION_PROTOCOL,
  createExchangeKeys,
  deriveCodeKey,
  derivePairingSecret,
  deriveSessionToken,
  importPairingSecret,
  provePairing,
  proveSession,
  randomNonce,
  type PairingFinish,
  type PairingFinishAnswer,
  type PairingStart,
  type PairingStartAnswer,
  type SessionOpen,
  type SessionOpenAnswer
} from '@shared/companionPairing'

export interface AppSide {
  start(request: PairingStart): Promise<PairingStartAnswer | null>
  finish(request: PairingFinish): Promise<PairingFinishAnswer | null>
  openSession(request: SessionOpen): Promise<SessionOpenAnswer | null>
}

export interface PairedCompanion {
  pairingId: string
  secret: string
}

/** Everything up to the last message, so a test can hold several finishes and send them together. */
export async function preparePairing(
  app: Pick<AppSide, 'start'>,
  code: string,
  browser = 'Chrome'
): Promise<{ finish: PairingFinish; secret: string }> {
  const keys = await createExchangeKeys()
  const start = { publicKey: keys.publicKey, nonce: randomNonce() }
  const answer = await app.start(start)
  if (!answer) throw new Error('The app refused to start a pairing')
  const transcript = {
    exchangeId: answer.exchangeId,
    companionKey: start.publicKey,
    companionNonce: start.nonce,
    appKey: answer.publicKey,
    appNonce: answer.nonce
  }
  const codeKey = await deriveCodeKey(code, transcript)
  return {
    secret: await derivePairingSecret(keys.privateKey, answer.publicKey, transcript),
    finish: {
      exchangeId: answer.exchangeId,
      browser,
      proof: await provePairing(codeKey, 'companion', browser)
    }
  }
}

/** Pairs with the code on show. Null when the app refused it. */
export async function pairCompanion(
  app: AppSide,
  code: string,
  browser?: string
): Promise<PairedCompanion | null> {
  const { finish, secret } = await preparePairing(app, code, browser)
  const answer = await app.finish(finish)
  return answer && { pairingId: answer.pairingId, secret }
}

/** Opens a session and returns its token. Null when the app refused it. */
export async function openCompanionSession(
  app: Pick<AppSide, 'openSession'>,
  { pairingId, secret }: PairedCompanion
): Promise<string | null> {
  const key = await importPairingSecret(secret)
  const opening = { pairingId, companionNonce: randomNonce(), appNonce: '' }
  const answer = await app.openSession({
    protocol: COMPANION_PROTOCOL,
    pairingId,
    nonce: opening.companionNonce,
    proof: await proveSession(key, 'companion', opening)
  })
  return answer && deriveSessionToken(key, { ...opening, appNonce: answer.nonce })
}
