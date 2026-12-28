import type { Readable, Writable } from 'stream'
import {
  LAUNCHED_BROWSER_COMMANDS,
  REFUSED_PARAMS,
  type CdpEventMap,
  type CdpEventName,
  type CdpMethod,
  type CdpParams,
  type CdpResult
} from '@main/services/launchedBrowser/commands'

// The launched browser's debugging connection. The routing below is shared by three transports.
// Two are the launched browser's: `--remote-debugging-pipe` (rulings 37 and 38b), where the
// browser reads commands on descriptor 3 and writes replies and events on descriptor 4, each a
// JSON message ended by a NUL byte; and, in port mode (ADR-0034, amended 2026-12-01), a WebSocket
// to the browser's endpoint on a loopback port, one message per text frame. Both send only the
// listed commands and refuse the same parameters. The third is the Companion relay
// (companionRelay.ts), which has a list of its own. Every target's flattened session shares the
// connection, and its messages carry its `sessionId`. Any end of the connection, or a message the
// client cannot read, fails every command still waiting and closes the connection.

// The stage-2 probe's client waited this long for a reply.
export const DEFAULT_COMMAND_TIMEOUT_MS = 20_000

export interface CdpSendOptions {
  timeoutMs?: number
}

export type CdpSend = <M extends CdpMethod>(
  method: M,
  params: CdpParams<M>,
  options?: CdpSendOptions
) => Promise<CdpResult<M>>

export type CdpSubscribe = <E extends CdpEventName>(
  event: E,
  handler: (params: CdpEventMap[E]) => void
) => () => void

export interface CdpSession {
  readonly sessionId: string
  send: CdpSend
  // This session's events only; returns the unsubscribe.
  on: CdpSubscribe
}

export interface CdpClient {
  // Commands to the browser itself, and events that carry no sessionId.
  send: CdpSend
  on: CdpSubscribe
  session: (sessionId: string) => CdpSession
  // Every method sent to the browser, in order.
  commandLog: () => CdpMethod[]
  // Resolves once, with the reason, when the connection ends for any cause.
  disconnected: Promise<Error>
  // Closes the connection from Birdbrain's side.
  close: () => void
}

export interface CdpClientOptions {
  toBrowser: Writable
  fromBrowser: Readable
  timeoutMs?: number
}

// What the routing hands a transport: each message's text as it arrived, and the reason the
// connection ended or became unreadable.
export interface TransportSink {
  message: (text: string) => void
  ended: (reason: string) => void
}

// A transport's two calls. `close` may be called more than once.
export interface Transport {
  write: (text: string) => void
  close: () => void
}

// Why a command may not be sent, or null when it may.
export type CommandRefusal = (method: CdpMethod, params: object) => Error | null

interface Pending {
  method: CdpMethod
  sessionId: string | undefined
  resolve: (result: unknown) => void
  reject: (error: Error) => void
  timer: ReturnType<typeof setTimeout>
}

interface Incoming {
  id?: unknown
  method?: unknown
  params?: unknown
  sessionId?: unknown
  result?: unknown
  error?: { message?: string }
}

type Handler = (params: unknown) => void

const LISTED: ReadonlySet<string> = new Set(LAUNCHED_BROWSER_COMMANDS)
// JSON escapes U+0000 and no other character's UTF-8 bytes include 0x00, so a 0x00 byte can only
// end a frame, and frames can be split before they are decoded.
const NUL = 0
const NUL_BYTE = Buffer.from([NUL])
// Browser-level events are filed under this key, beside each session's.
const BROWSER = ''

export function codedError(message: string, code: string): Error {
  return Object.assign(new Error(message), { code })
}

const launchedBrowserRefusal: CommandRefusal = (method, params) => {
  if (!LISTED.has(method)) {
    return codedError(`${method} is not on the launched browser's command list`, 'CDP_NOT_LISTED')
  }
  const refused = REFUSED_PARAMS[method]?.find((key) => key in params)
  return refused ? codedError(`${method} may not pass ${refused}`, 'CDP_PARAM_REFUSED') : null
}

function capitalized(text: string): string {
  return text.charAt(0).toUpperCase() + text.slice(1)
}

// The pipe's framing: NUL-terminated UTF-8 frames on descriptor 4, and the same on descriptor 3.
export function createCdpClient(options: CdpClientOptions): CdpClient {
  const { toBrowser, fromBrowser, timeoutMs } = options
  return createRoutedClient(timeoutMs, launchedBrowserRefusal, (sink) => {
    const decoder = new TextDecoder('utf-8', { fatal: true })
    // The bytes of a frame whose NUL has not arrived yet.
    let partial: Buffer[] = []
    let closed = false

    function onFrame(bytes: Buffer): void {
      let text: string
      try {
        text = decoder.decode(bytes)
      } catch (err) {
        const why = err instanceof Error ? err.message : String(err)
        sink.ended(`the browser sent a debugging message Birdbrain could not read: ${why}`)
        return
      }
      sink.message(text)
    }

    function onData(chunk: Buffer): void {
      let start = 0
      let end = chunk.indexOf(NUL)
      while (end !== -1) {
        partial.push(chunk.subarray(start, end))
        const bytes = partial.length === 1 ? partial[0] : Buffer.concat(partial)
        partial = []
        onFrame(bytes)
        if (closed) return
        start = end + 1
        end = chunk.indexOf(NUL, start)
      }
      if (start < chunk.length) partial.push(chunk.subarray(start))
    }

    const closedByBrowser = (): void => sink.ended('the browser closed its debugging connection')
    const failed = (err: Error): void =>
      sink.ended(`the debugging connection failed: ${err.message}`)
    fromBrowser.on('data', onData)
    fromBrowser.on('end', closedByBrowser)
    fromBrowser.on('close', closedByBrowser)
    fromBrowser.on('error', failed)
    toBrowser.on('close', closedByBrowser)
    toBrowser.on('error', failed)

    return {
      write: (text) => {
        toBrowser.write(Buffer.concat([Buffer.from(text, 'utf8'), NUL_BYTE]))
      },
      close: () => {
        closed = true
        partial = []
        toBrowser.destroy()
        fromBrowser.destroy()
      }
    }
  })
}

// The part of a WebSocket the port connection uses: Electron's main-process global `WebSocket`
// (spec, "The CDP client", option B), or a test's stand-in. `data` is a string for a text frame.
export interface CdpSocket {
  readonly readyState: number
  send: (data: string) => void
  close: () => void
  addEventListener: (
    type: 'open' | 'message' | 'close' | 'error',
    listener: (event: { data?: unknown; message?: unknown }) => void
  ) => void
}

const SOCKET_OPEN = 1

// Port mode's connection to a socket that is already open: one CDP message per text frame.
export function createCdpSocketClient(socket: CdpSocket, timeoutMs?: number): CdpClient {
  return createRoutedClient(timeoutMs, launchedBrowserRefusal, (sink) => {
    let closed = false
    socket.addEventListener('message', ({ data }) => {
      if (closed) return
      if (typeof data !== 'string') {
        sink.ended('the browser sent a debugging message Birdbrain could not read: not text')
        return
      }
      sink.message(data)
    })
    socket.addEventListener('close', () =>
      sink.ended('the browser closed its debugging connection')
    )
    socket.addEventListener('error', ({ message }) =>
      sink.ended(
        `the debugging connection failed${typeof message === 'string' ? `: ${message}` : ''}`
      )
    )
    if (socket.readyState !== SOCKET_OPEN) {
      queueMicrotask(() => sink.ended('the debugging connection is not open'))
    }
    return {
      write: (text) => socket.send(text),
      close: () => {
        if (closed) return
        closed = true
        socket.close()
      }
    }
  })
}

export interface CdpSocketOptions {
  timeoutMs?: number
  // Electron's global `WebSocket` by default.
  createSocket?: (url: string) => CdpSocket
}

const defaultCreateSocket = (url: string): CdpSocket => new WebSocket(url) as unknown as CdpSocket

// Opens the WebSocket at `url`, and resolves with a client once it is open. Rejects with
// CDP_DISCONNECTED when it closes or fails first, and CDP_TIMEOUT when it has not opened in time.
export function connectCdpSocket(url: string, options: CdpSocketOptions = {}): Promise<CdpClient> {
  const { timeoutMs = DEFAULT_COMMAND_TIMEOUT_MS, createSocket = defaultCreateSocket } = options
  return new Promise<CdpClient>((resolve, reject) => {
    let socket: CdpSocket
    try {
      socket = createSocket(url)
    } catch (err) {
      const why = err instanceof Error ? err.message : String(err)
      reject(codedError(`The debugging connection could not open: ${why}`, 'CDP_DISCONNECTED'))
      return
    }
    let settled = false
    const timer = setTimeout(() => {
      if (settled) return
      settled = true
      socket.close()
      reject(
        codedError(`The debugging connection did not open within ${timeoutMs} ms`, 'CDP_TIMEOUT')
      )
    }, timeoutMs)
    const fail = (why: string): void => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      socket.close()
      reject(codedError(`The debugging connection could not open: ${why}`, 'CDP_DISCONNECTED'))
    }
    socket.addEventListener('open', () => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      resolve(createCdpSocketClient(socket, options.timeoutMs))
    })
    socket.addEventListener('close', () => fail('the browser closed it'))
    socket.addEventListener('error', ({ message }) =>
      fail(typeof message === 'string' ? message : 'it failed')
    )
  })
}

// The routing every transport shares: request ids, replies, events by session, timeouts, and the
// refusal of a command that is not listed.
export function createRoutedClient(
  timeoutMs: number | undefined,
  refusal: CommandRefusal,
  open: (sink: TransportSink) => Transport
): CdpClient {
  const defaultTimeoutMs = timeoutMs ?? DEFAULT_COMMAND_TIMEOUT_MS
  const pending = new Map<number, Pending>()
  const handlers = new Map<string, Map<string, Set<Handler>>>()
  const log: CdpMethod[] = []
  let nextId = 1
  let endedBecause: string | null = null
  let settleDisconnected: (reason: Error) => void = () => {}
  const disconnected = new Promise<Error>((resolve) => {
    settleDisconnected = resolve
  })
  // Assigned below; a transport that ends while it opens finds it unset.
  let transport: Transport | null = null

  function disconnect(reason: string): void {
    if (endedBecause !== null) return
    endedBecause = reason
    for (const { method, reject, timer } of pending.values()) {
      clearTimeout(timer)
      reject(codedError(`${method} was not answered: ${reason}`, 'CDP_DISCONNECTED'))
    }
    pending.clear()
    handlers.clear()
    transport?.close()
    settleDisconnected(codedError(capitalized(reason), 'CDP_DISCONNECTED'))
  }

  function dropSession(sessionId: unknown): void {
    if (typeof sessionId !== 'string') return
    handlers.delete(sessionId)
    for (const [id, { method, sessionId: owner, reject, timer }] of pending) {
      if (owner !== sessionId) continue
      pending.delete(id)
      clearTimeout(timer)
      reject(codedError(`${method} was not answered: its target detached`, 'CDP_SESSION_DETACHED'))
    }
  }

  function deliver(key: string, event: string, params: unknown): void {
    const subscribed = handlers.get(key)?.get(event)
    if (!subscribed) return
    for (const handler of [...subscribed]) handler(params)
  }

  function onMessage(text: string): void {
    if (endedBecause !== null) return
    let message: unknown
    try {
      message = JSON.parse(text)
    } catch (err) {
      const why = err instanceof Error ? err.message : String(err)
      disconnect(`the browser sent a debugging message Birdbrain could not read: ${why}`)
      return
    }
    if (typeof message !== 'object' || message === null) {
      disconnect('the browser sent a debugging message Birdbrain could not read: not an object')
      return
    }
    const { id, method, params, sessionId, result, error } = message as Incoming
    if (typeof id === 'number') {
      // A reply whose command already timed out finds nothing here.
      const waiting = pending.get(id)
      if (!waiting) return
      pending.delete(id)
      clearTimeout(waiting.timer)
      if (error) {
        waiting.reject(
          codedError(`${waiting.method} failed: ${error.message}`, 'CDP_COMMAND_FAILED')
        )
      } else {
        waiting.resolve(result)
      }
      return
    }
    if (typeof method !== 'string') return
    deliver(typeof sessionId === 'string' ? sessionId : BROWSER, method, params)
    if (method === 'Target.detachedFromTarget') {
      dropSession((params as { sessionId?: unknown } | undefined)?.sessionId)
    }
  }

  function send<M extends CdpMethod>(
    sessionId: string | undefined,
    method: M,
    params: CdpParams<M>,
    { timeoutMs = defaultTimeoutMs }: CdpSendOptions = {}
  ): Promise<CdpResult<M>> {
    const refused = refusal(method, params)
    if (refused) throw refused
    if (endedBecause !== null || transport === null) {
      return Promise.reject(
        codedError(`${method} was not sent: ${endedBecause ?? 'not connected'}`, 'CDP_DISCONNECTED')
      )
    }
    const id = nextId++
    const message =
      sessionId === undefined ? { id, method, params } : { id, method, params, sessionId }
    const connection = transport
    return new Promise<CdpResult<M>>((resolve, reject) => {
      const timer = setTimeout(() => {
        pending.delete(id)
        reject(codedError(`${method} was not answered within ${timeoutMs} ms`, 'CDP_TIMEOUT'))
      }, timeoutMs)
      pending.set(id, {
        method,
        sessionId,
        resolve: (value) => resolve(value as CdpResult<M>),
        reject,
        timer
      })
      log.push(method)
      connection.write(JSON.stringify(message))
    })
  }

  function subscribe(key: string, event: string, handler: Handler): () => void {
    const byEvent = handlers.get(key) ?? new Map<string, Set<Handler>>()
    handlers.set(key, byEvent)
    const subscribed = byEvent.get(event) ?? new Set<Handler>()
    byEvent.set(event, subscribed)
    subscribed.add(handler)
    return () => {
      subscribed.delete(handler)
    }
  }

  const opened = open({ message: onMessage, ended: disconnect })
  if (endedBecause !== null) opened.close()
  else transport = opened

  return {
    send: (method, params, sendOptions) => send(undefined, method, params, sendOptions),
    on: (event, handler) => subscribe(BROWSER, event, handler as Handler),
    session: (sessionId) => ({
      sessionId,
      send: (method, params, sendOptions) => send(sessionId, method, params, sendOptions),
      on: (event, handler) => subscribe(sessionId, event, handler as Handler)
    }),
    commandLog: () => [...log],
    disconnected,
    close: () => disconnect('Birdbrain closed the debugging connection')
  }
}
