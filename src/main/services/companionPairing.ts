import { closeSync, fsyncSync, openSync, readFileSync, renameSync, writeSync } from 'fs'
import { randomBytes, randomUUID } from 'crypto'
import { z } from 'zod'
import {
  checkPairing,
  checkSession,
  createExchangeKeys,
  deriveCodeKey,
  derivePairingSecret,
  deriveSessionToken,
  importPairingSecret,
  PAIRING_CODE_LIFETIME_MS,
  PAIRING_MAX_WRONG_CODES,
  provePairing,
  proveSession,
  randomNonce,
  randomPairingCode,
  type PairingFinish,
  type PairingFinishAnswer,
  type PairingStart,
  type PairingStartAnswer,
  type PairingTranscript,
  type SessionOpen,
  type SessionOpenAnswer
} from '@shared/companionPairing'
import type { PairingState } from '@shared/ipc'
import type { LaunchedPairing } from '@shared/launchedCompanion'
import { logger } from '@main/services/logger'

// The app's half of pairing with the Companion (#2379). The message shapes and the reasons for
// them are in @shared/companionPairing; this file holds the code on show, the pairings, and the
// tokens of the sessions now open.

// A key is 88 characters in base64, a nonce and a proof 44 each.
const Base64Schema = z.string().min(1).max(100)

export const PairingStartSchema = z.object({ publicKey: Base64Schema, nonce: Base64Schema })
export const PairingFinishSchema = z.object({
  exchangeId: z.string().max(100),
  // Shown in Settings, so it is held to what a product name can be.
  browser: z.string().regex(/^[A-Za-z0-9 .-]{1,40}$/),
  proof: Base64Schema
})
export const SessionOpenSchema = z.object({
  protocol: z.number(),
  pairingId: z.string().max(100),
  nonce: Base64Schema,
  proof: Base64Schema
})

const PairingRecordSchema = z.object({
  id: z.string().min(1),
  browser: z.string(),
  pairedAt: z.string(),
  lastUsedAt: z.string(),
  // 32 bytes in base64.
  secret: z.string().regex(/^[A-Za-z0-9+/]{43}=$/)
})
export type PairingRecord = z.infer<typeof PairingRecordSchema>
const PairingFileSchema = z.object({
  version: z.literal(1),
  pairings: z.array(PairingRecordSchema)
})

export interface PairingStore {
  /** Null when there are records that could not be read, which is not the same as none. */
  read(): PairingRecord[] | null
  /**
   * Throws when the records did not reach the disk. Records the last read could not read are kept
   * aside, never written over.
   */
  write(records: PairingRecord[]): void
}

export const PAIRINGS_FILENAME = 'companion-pairings.json'

/**
 * The pairings on disk, in plain text beside the app's own token and for the same reason
 * (serverToken.ts, #1368). Not in the settings file, which the renderer reads whole.
 */
export function pairingFileStore(path: string): PairingStore {
  let unread = false
  return {
    read() {
      unread = false
      let text: string
      try {
        text = readFileSync(path, 'utf-8')
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code === 'ENOENT') return []
        logger.warn('companionPairing', 'companionPairing.read_failed', undefined, err)
        unread = true
        return null
      }
      try {
        return PairingFileSchema.parse(JSON.parse(text)).pairings
      } catch {
        // No error detail: a parse error can quote the text it failed on, and this text is secret.
        logger.warn('companionPairing', 'companionPairing.file_invalid')
        unread = true
        return null
      }
    },
    write(pairings) {
      const partial = `${path}.partial`
      const fd = openSync(partial, 'w', 0o600)
      try {
        writeSync(fd, JSON.stringify({ version: 1, pairings }, null, 2) + '\n')
        fsyncSync(fd)
      } finally {
        closeSync(fd)
      }
      if (unread) renameSync(path, `${path}.unread-${randomUUID()}`)
      renameSync(partial, path)
      unread = false
    }
  }
}

/** A pairing for one launch of a browser. `end` forgets it and ends its sessions. */
export interface LaunchedPairingHandle {
  pairing: LaunchedPairing
  end: () => void
}

export interface PairingService {
  /** What the app may show. Carries no secret and no token. */
  state(): PairingState
  /** Puts a new code on show in place of any other. */
  showCode(): PairingState
  /** Forgets a pairing and ends its sessions. Throws, and changes nothing, when it cannot be saved. */
  remove(id: string): PairingState
  // The three answers to the extension. Null is a refusal, and does not say which check failed.
  start(request: PairingStart): Promise<PairingStartAnswer | null>
  /** Throws when the code was right and the pairing could not be saved. */
  finish(request: PairingFinish): Promise<PairingFinishAnswer | null>
  openSession(request: SessionOpen): Promise<SessionOpenAnswer | null>
  /** Whether the token belongs to an open session. Records the use when it does. */
  authenticate(token: string | undefined): boolean
  /**
   * Makes the pairing of a browser the app launches (#2951), which the app hands to the extension
   * itself. It is held in memory alone and is not in `state()`, since it ends with the browser.
   */
  openLaunched(): LaunchedPairingHandle
  /** `authenticate` for such a pairing's sessions, which `authenticate` refuses. */
  authenticateLaunched(token: string | undefined): boolean
  /**
   * The key a paired browser signs its relay messages with. Null once the pairing is removed, and
   * for a launched browser's, which the app drives over its own connection.
   */
  relayKey(pairingId: string): Promise<CryptoKey | null>
}

export interface PairingServiceOptions {
  store?: PairingStore
  now?: () => number
  onChange?: (state: PairingState) => void
}

// More exchanges than a person can have under way, so a caller that only ever starts them cannot
// fill the memory. The oldest goes first.
const MAX_OPEN_EXCHANGES = 8
// A browser opens one session for each popup, options page and service worker start.
const MAX_SESSIONS_PER_PAIRING = 16
// How far the last-used time on disk may trail the one in memory.
const LAST_USED_WRITE_MS = 10 * 60_000

interface CodeOnShow {
  digits: string
  expiresAt: number
  triesLeft: number
}

interface Exchange {
  transcript: PairingTranscript
  secret: string
}

export function createPairingService(options: PairingServiceOptions = {}): PairingService {
  const { store, now = Date.now, onChange = () => {} } = options
  let pairings: PairingRecord[] = []
  let unread = false
  load()
  let codeOnShow: CodeOnShow | null = null
  let lastCode: PairingState['lastCode'] = null
  const exchanges = new Map<string, Exchange>()
  const sessions = new Map<string, string>()
  // The secrets of the launched browsers' pairings, by pairing id.
  const launched = new Map<string, string>()
  const lastUsedWrites = new Map<string, number>()

  function load(): void {
    const stored = store ? store.read() : []
    unread = stored === null
    if (stored) pairings = stored
  }

  /** Puts the change on disk, then in memory. Throws, without the change, when it cannot. */
  function save(change: (stored: PairingRecord[]) => PairingRecord[]): void {
    // What kept the file from being read at the start may have passed, and this write would leave
    // out the pairings in it.
    if (unread) load()
    const changed = change(pairings)
    store?.write(changed)
    pairings = changed
    unread = false
  }

  const isoNow = (): string => new Date(now()).toISOString()

  function currentCode(): CodeOnShow | null {
    if (codeOnShow && now() >= codeOnShow.expiresAt) codeOnShow = null
    return codeOnShow
  }

  function state(): PairingState {
    const code = currentCode()
    return {
      code: code && {
        digits: code.digits,
        expiresAt: new Date(code.expiresAt).toISOString()
      },
      lastCode,
      pairings: pairings.map(({ id, browser, pairedAt, lastUsedAt }) => ({
        id,
        browser,
        pairedAt,
        lastUsedAt
      }))
    }
  }

  const secretOf = (pairingId: string): string | undefined =>
    launched.get(pairingId) ?? pairings.find(({ id }) => id === pairingId)?.secret

  function endSessions(pairingId: string): void {
    for (const [token, id] of sessions) if (id === pairingId) sessions.delete(token)
  }

  function noteUse(record: PairingRecord): void {
    record.lastUsedAt = isoNow()
    if (now() - (lastUsedWrites.get(record.id) ?? 0) < LAST_USED_WRITE_MS) return
    lastUsedWrites.set(record.id, now())
    try {
      store?.write(pairings)
    } catch (err) {
      // Only the time shown in Settings is behind; the pairing itself is already on disk.
      logger.warn('companionPairing', 'companionPairing.last_used_write_failed', undefined, err)
    }
  }

  return {
    state,

    showCode() {
      codeOnShow = {
        digits: randomPairingCode(),
        expiresAt: now() + PAIRING_CODE_LIFETIME_MS,
        triesLeft: PAIRING_MAX_WRONG_CODES
      }
      lastCode = null
      onChange(state())
      return state()
    },

    remove(id) {
      // One still in the file would be back at the next start, so a removal that could not be saved
      // leaves the browser in the list to be removed again.
      save((stored) => stored.filter((record) => record.id !== id))
      endSessions(id)
      onChange(state())
      return state()
    },

    async start({ publicKey, nonce }) {
      if (!currentCode()) return null
      const keys = await createExchangeKeys()
      const answer = { exchangeId: randomUUID(), publicKey: keys.publicKey, nonce: randomNonce() }
      const transcript: PairingTranscript = {
        exchangeId: answer.exchangeId,
        companionKey: publicKey,
        companionNonce: nonce,
        appKey: answer.publicKey,
        appNonce: answer.nonce
      }
      let secret: string
      try {
        secret = await derivePairingSecret(keys.privateKey, publicKey, transcript)
      } catch {
        return null
      }
      if (exchanges.size >= MAX_OPEN_EXCHANGES) {
        exchanges.delete(exchanges.keys().next().value as string)
      }
      exchanges.set(answer.exchangeId, { transcript, secret })
      return answer
    },

    async finish({ exchangeId, browser, proof }) {
      const code = currentCode()
      const exchange = exchanges.get(exchangeId)
      // One finish for each exchange, and the try is taken before the slow derivation, so requests
      // sent together cannot test more codes than requests sent one by one.
      exchanges.delete(exchangeId)
      if (!code || !exchange || code.triesLeft === 0) return null
      code.triesLeft -= 1

      const codeKey = await deriveCodeKey(code.digits, exchange.transcript)
      const right = await checkPairing(codeKey, 'companion', browser, proof)
      if (!right) {
        if (code.triesLeft === 0 && codeOnShow === code) {
          codeOnShow = null
          lastCode = { outcome: 'refused' }
          onChange(state())
        }
        return null
      }
      const id = randomUUID()
      const answer = { pairingId: id, proof: await provePairing(codeKey, 'app', id) }

      // From here to the end nothing awaits, so two right answers cannot both use the code.
      if (currentCode() !== code) return null
      codeOnShow = null
      const at = isoNow()
      const record = { id, browser, pairedAt: at, lastUsedAt: at, secret: exchange.secret }
      try {
        save((stored) => [...stored, record])
      } catch (err) {
        onChange(state())
        throw err
      }
      lastUsedWrites.set(id, now())
      lastCode = { outcome: 'used', browser, at }
      onChange(state())
      return answer
    },

    async openSession({ pairingId, nonce, proof }) {
      const secret = secretOf(pairingId)
      if (secret === undefined) return null
      const key = await importPairingSecret(secret)
      const opening = { pairingId, companionNonce: nonce, appNonce: '' }
      if (!(await checkSession(key, 'companion', opening, proof))) return null
      const nonces = { ...opening, appNonce: randomNonce() }
      const answer = { nonce: nonces.appNonce, proof: await proveSession(key, 'app', nonces) }
      const token = await deriveSessionToken(key, nonces)

      // The pairing may have been removed while the proofs were made.
      if (secretOf(pairingId) !== secret) return null
      const open = [...sessions].filter(([, id]) => id === pairingId)
      if (open.length >= MAX_SESSIONS_PER_PAIRING) sessions.delete(open[0][0])
      sessions.set(token, pairingId)
      return answer
    },

    authenticate(token) {
      const pairingId = token === undefined ? undefined : sessions.get(token)
      const record = pairings.find(({ id }) => id === pairingId)
      if (!record) return false
      noteUse(record)
      return true
    },

    openLaunched() {
      const pairing: LaunchedPairing = {
        pairingId: randomUUID(),
        secret: randomBytes(32).toString('base64'),
        pairedAt: isoNow(),
        launched: true
      }
      launched.set(pairing.pairingId, pairing.secret)
      return {
        pairing,
        end: () => {
          launched.delete(pairing.pairingId)
          endSessions(pairing.pairingId)
        }
      }
    },

    authenticateLaunched(token) {
      const pairingId = token === undefined ? undefined : sessions.get(token)
      return pairingId !== undefined && launched.has(pairingId)
    },

    async relayKey(pairingId) {
      const record = pairings.find(({ id }) => id === pairingId)
      return record ? importPairingSecret(record.secret) : null
    }
  }
}
