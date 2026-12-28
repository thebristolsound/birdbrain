import { utilityProcess } from 'electron'
import type { Selector } from '@shared/types'
import type { ExtractedDatum } from '@main/services/dataExtractor'
import type {
  ExtractionErrorInfo,
  ExtractionReplyMessage,
  ExtractionRequest,
  NoHtmlReason,
  ProcessReplyMessage,
  ProcessRequestMessage
} from '@main/services/extraction/processHandler'
import type { SafeRegexOutcome } from '@main/services/safeRegex'

// The main process's side of the extraction utility process (#598). Requests
// go to the process one at a time, so the timeout measures the extraction in
// hand, never the queue behind it. A process that exits, or does not answer
// in time, fails the request it held and is dropped; the next request forks a
// fresh one. The launched browser's Selector checks (#2423) share the queue.

export const EXTRACTION_TIMEOUT_MS = 60_000

export type ExtractionOutcome =
  | {
      ok: true
      rows: ExtractedDatum[]
      noHtml?: NoHtmlReason
      durationMs: number
      fieldBuild?: ExtractionReplyMessage['fieldBuild']
    }
  | {
      ok: false
      error: Error
      durationMs: number
      fieldBuild?: ExtractionReplyMessage['fieldBuild']
    }

// One outcome per Selector, in the order they were sent.
export type SelectorCheckOutcome =
  | { ok: true; outcomes: SafeRegexOutcome[]; durationMs: number }
  | { ok: false; error: Error; durationMs: number }

export interface ExtractionClient {
  // Never rejects: every failure is an `ok: false` outcome.
  extract: (request: ExtractionRequest) => Promise<ExtractionOutcome>
  // Stops the process and fails every request not yet answered.
  dispose: () => void
}

export interface SelectorCheckClient {
  // Every pattern is evaluated in the process, never here. Never rejects either.
  matchSelectors: (text: string, selectors: Selector[]) => Promise<SelectorCheckOutcome>
}

// The part of Electron's UtilityProcess the client uses, so tests can pass a fake.
export interface ExtractionChild {
  postMessage(message: ProcessRequestMessage): void
  on(event: 'message', listener: (reply: ProcessReplyMessage) => void): unknown
  on(event: 'exit', listener: (code: number) => void): unknown
  kill: () => boolean
}

export interface ExtractionProcessDeps {
  // The built entry, out/main/extraction.js.
  entryPath: string
  fork?: (entryPath: string) => ExtractionChild
  timeoutMs?: number
}

function forkUtilityProcess(entryPath: string): ExtractionChild {
  return utilityProcess.fork(entryPath, [], { serviceName: 'Birdbrain extraction' })
}

function codedError(message: string, code: string): Error {
  return Object.assign(new Error(message), { code })
}

function errorFrom({ name, code, message }: ExtractionErrorInfo): Error {
  const err = new Error(message)
  err.name = name
  return code ? Object.assign(err, { code }) : err
}

// The process's answer to a request, or the failure that stands in for one.
type Settlement = { reply: ProcessReplyMessage } | { error: Error; durationMs: number }

interface Pending {
  message: ProcessRequestMessage
  settle: (settlement: Settlement) => void
}

// An answer of the other request kind, or with an outcome missing, is a broken process.
function badReply(durationMs: number): { ok: false; error: Error; durationMs: number } {
  const error = codedError(
    'The extraction process answered with a reply that does not fit the request',
    'EXTRACTION_BAD_REPLY'
  )
  return { ok: false, error, durationMs }
}

function extractionOutcome(settlement: Settlement): ExtractionOutcome {
  if ('error' in settlement) return { ok: false, ...settlement }
  const { reply } = settlement
  if ('kind' in reply) return badReply(reply.durationMs)
  return reply.ok
    ? {
        ok: true,
        rows: reply.rows,
        ...(reply.noHtml ? { noHtml: reply.noHtml } : {}),
        durationMs: reply.durationMs,
        ...(reply.fieldBuild ? { fieldBuild: reply.fieldBuild } : {})
      }
    : {
        ok: false,
        error: errorFrom(reply.error),
        durationMs: reply.durationMs,
        ...(reply.fieldBuild ? { fieldBuild: reply.fieldBuild } : {})
      }
}

function selectorOutcome(settlement: Settlement, sent: number): SelectorCheckOutcome {
  if ('error' in settlement) return { ok: false, ...settlement }
  const { reply } = settlement
  if (!('kind' in reply) || reply.outcomes.length !== sent) return badReply(reply.durationMs)
  return { ok: true, outcomes: reply.outcomes, durationMs: reply.durationMs }
}

export function createExtractionProcess(
  deps: ExtractionProcessDeps
): ExtractionClient & SelectorCheckClient {
  const fork = deps.fork ?? forkUtilityProcess
  const timeoutMs = deps.timeoutMs ?? EXTRACTION_TIMEOUT_MS
  const queue: Pending[] = []
  let child: ExtractionChild | null = null
  let inFlight: { pending: Pending; sentAt: number; timer: ReturnType<typeof setTimeout> } | null =
    null
  let nextId = 1
  let disposed = false

  function settleInFlight(settlement: (sentAt: number) => Settlement): void {
    if (!inFlight) return
    const { pending, sentAt, timer } = inFlight
    clearTimeout(timer)
    inFlight = null
    pending.settle(settlement(sentAt))
  }

  function failInFlight(error: Error): void {
    settleInFlight((sentAt) => ({ error, durationMs: performance.now() - sentAt }))
  }

  function start(): ExtractionChild {
    const forked = fork(deps.entryPath)
    forked.on('message', (reply) => {
      if (forked !== child || inFlight?.pending.message.id !== reply.id) return
      settleInFlight(() => ({ reply }))
      pump()
    })
    forked.on('exit', (code) => {
      if (forked !== child) return
      child = null
      failInFlight(codedError(`Extraction process exited with code ${code}`, 'EXTRACTION_EXITED'))
      pump()
    })
    return forked
  }

  function onTimeout(): void {
    const stuck = child
    child = null
    stuck?.kill()
    failInFlight(
      codedError(`Extraction did not answer within ${timeoutMs} ms`, 'EXTRACTION_TIMEOUT')
    )
    pump()
  }

  function pump(): void {
    while (!inFlight && !disposed) {
      const pending = queue.shift()
      if (!pending) return
      const sentAt = performance.now()
      try {
        child ??= start()
        child.postMessage(pending.message)
      } catch (err) {
        // A process that took the fork but not the message is dropped like a stuck one.
        child?.kill()
        child = null
        pending.settle({
          error: err instanceof Error ? err : new Error(String(err)),
          durationMs: performance.now() - sentAt
        })
        continue
      }
      const timer = setTimeout(onTimeout, timeoutMs)
      timer.unref?.()
      inFlight = { pending, sentAt, timer }
    }
  }

  function send<T>(
    message: (id: number) => ProcessRequestMessage,
    outcome: (settlement: Settlement) => T
  ): Promise<T> {
    if (disposed) {
      const error = codedError('Extraction process stopped', 'EXTRACTION_STOPPED')
      return Promise.resolve(outcome({ error, durationMs: 0 }))
    }
    return new Promise<T>((resolve) => {
      queue.push({
        message: message(nextId++),
        settle: (settlement) => resolve(outcome(settlement))
      })
      pump()
    })
  }

  return {
    extract: (request) => send((id) => ({ ...request, id }), extractionOutcome),

    matchSelectors: (text, selectors) =>
      send(
        (id) => ({ kind: 'selectors', text, selectors, id }),
        (settlement) => selectorOutcome(settlement, selectors.length)
      ),

    dispose() {
      disposed = true
      const stopping = child
      child = null
      stopping?.kill()
      const stopped = codedError('Extraction process stopped', 'EXTRACTION_STOPPED')
      failInFlight(stopped)
      for (const { settle } of queue.splice(0)) settle({ error: stopped, durationMs: 0 })
    }
  }
}
