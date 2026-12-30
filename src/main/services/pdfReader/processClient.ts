import { utilityProcess } from 'electron'
import type { StoredPdfRefusal } from '@shared/ipc'
import type { PdfFileReply, PdfFileRequest, PdfFileResult } from '@main/services/pdfReader/handler'

// The main process's side of reading a PDF (#1190). Each PDF gets a process of its own, stopped
// when it answers, so one that never finishes or uses up its memory takes nothing else with it:
// not the next PDF, and not the extraction process's queue.

const PDF_READ_TIMEOUT_MS = 60_000

// A process can hold the whole file and more, and stepping through a list of PDFs asks for one
// read after another, so the rest wait. The timeout measures a read from its own start.
export const MAX_PDF_PROCESSES = 2

type PdfReadOutcome = PdfFileResult | Extract<StoredPdfRefusal, { status: 'timeout' | 'crashed' }>

export interface PdfReader {
  // Rejects when the file cannot be read, and when the answer is not one the process gives.
  read: (request: PdfFileRequest) => Promise<PdfReadOutcome>
}

export interface PdfReaderProcess extends PdfReader {
  // Stops every running process and rejects its read, and every read waiting or still to come.
  dispose: () => void
}

// The part of Electron's UtilityProcess the client uses, so tests can pass a fake.
export interface PdfReaderChild {
  postMessage(message: PdfFileRequest): void
  on(event: 'message', listener: (reply: unknown) => void): unknown
  on(event: 'exit', listener: (code: number) => void): unknown
  on(event: 'error', listener: (type: string) => void): unknown
  kill: () => boolean
}

export interface PdfReaderDeps {
  // The built entry, out/main/pdfReader.js.
  entryPath: string
  fork?: (entryPath: string) => PdfReaderChild
  timeoutMs?: number
}

function forkUtilityProcess(entryPath: string): PdfReaderChild {
  return utilityProcess.fork(entryPath, [], { serviceName: 'Birdbrain PDF reader' })
}

function codedError(message: string, code: string): Error {
  return Object.assign(new Error(message), { code })
}

// A reading without pages would show as a PDF without text, so it counts as no answer.
function isResult(result: PdfFileResult | null | undefined): result is PdfFileResult {
  if (result?.status !== 'read') return typeof result?.status === 'string'
  const { pages, pageCount } = result
  return Array.isArray(pages) && pages.length > 0 && pages.length <= pageCount
}

// The result in an answer. Throws the error the process met, or one saying the answer is wrong.
function resultFrom(answer: unknown): PdfFileResult {
  const reply = answer as PdfFileReply | null | undefined
  if (reply?.ok === true && isResult(reply.result)) return reply.result
  if (reply?.ok === false && reply.error) {
    const { name, code, message } = reply.error
    throw Object.assign(new Error(message), { name }, code ? { code } : {})
  }
  throw codedError('The PDF process gave an answer that is not a reading', 'PDF_READER_BAD_REPLY')
}

export function createPdfReader(deps: PdfReaderDeps): PdfReaderProcess {
  const fork = deps.fork ?? forkUtilityProcess
  const timeoutMs = deps.timeoutMs ?? PDF_READ_TIMEOUT_MS
  const waiting: { start: () => void; reject: (error: Error) => void }[] = []
  // One entry for each running process: it stops the process and rejects its read.
  const running = new Set<(error: Error) => void>()
  let disposed = false

  function stopped(): Error {
    return codedError('PDF reader stopped', 'PDF_READER_STOPPED')
  }

  function startWaiting(): void {
    while (running.size < MAX_PDF_PROCESSES) {
      const next = waiting.shift()
      if (!next) return
      next.start()
    }
  }

  function run(
    request: PdfFileRequest,
    resolve: (outcome: PdfReadOutcome) => void,
    reject: (error: Error) => void
  ): void {
    let child: PdfReaderChild
    try {
      child = fork(deps.entryPath)
    } catch (err) {
      reject(err as Error)
      return
    }

    // The first of the answer, the exit, the timeout and dispose settles the read.
    function settle(outcome: () => void): void {
      if (!running.delete(fail)) return
      clearTimeout(timer)
      child.kill()
      outcome()
      startWaiting()
    }
    function fail(error: Error): void {
      settle(() => reject(error))
    }
    const crashed = (): void => settle(() => resolve({ status: 'crashed' }))

    running.add(fail)
    const timer = setTimeout(
      () => settle(() => resolve({ status: 'timeout', seconds: timeoutMs / 1000 })),
      timeoutMs
    )
    timer.unref?.()
    child.on('message', (answer) => {
      try {
        const result = resultFrom(answer)
        settle(() => resolve(result))
      } catch (err) {
        fail(err as Error)
      }
    })
    child.on('exit', crashed)
    // V8 ran out of memory or met another error it cannot continue from. With no listener the
    // event itself would throw in the main process.
    child.on('error', crashed)
    try {
      child.postMessage(request)
    } catch (err) {
      fail(err as Error)
    }
  }

  return {
    read(request) {
      if (disposed) return Promise.reject(stopped())
      return new Promise((resolve, reject) => {
        waiting.push({ start: () => run(request, resolve, reject), reject })
        startWaiting()
      })
    },
    dispose() {
      disposed = true
      for (const { reject } of waiting.splice(0)) reject(stopped())
      for (const fail of running) fail(stopped())
    }
  }
}
