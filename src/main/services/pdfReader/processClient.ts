import { utilityProcess } from 'electron'
import type { StoredPdfRefusal } from '@shared/ipc'
import type {
  PdfFileReply,
  PdfFileRequest,
  PdfFileResult,
  PdfPart,
  PdfPartRequest
} from '@main/services/pdfReader/handler'

// The main process's side of reading a PDF (#1190). Each PDF gets a process of its own, stopped
// when it answers, so one that never finishes or uses up its memory takes nothing else with it:
// not the next PDF, and not the extraction process's queue.

const PDF_READ_TIMEOUT_MS = 60_000

// A process can hold the whole file and more, and stepping through a list of PDFs asks for one
// read after another, so the rest wait. The timeout measures a read from its own start.
export const MAX_PDF_PROCESSES = 2

type PdfReadOutcome<Part extends PdfPart = 'text'> =
  PdfFileResult<Part> | Extract<StoredPdfRefusal, { status: 'timeout' | 'crashed' }>

export interface PdfReader {
  // Rejects when the file cannot be read, and when the answer is not one the process gives.
  read: (request: PdfFileRequest) => Promise<PdfReadOutcome>
}

// The earlier versions a PDF holds and the files packed in it (#1191), each read in a process of
// its own, so that one that is slow or fails costs neither the other nor the text.
export interface PdfHistoryReader {
  readVersions: (request: PdfFileRequest) => Promise<PdfReadOutcome<'versions'>>
  readFiles: (request: PdfFileRequest) => Promise<PdfReadOutcome<'files'>>
}

export interface PdfReaderProcess extends PdfReader, PdfHistoryReader {
  // Stops every running process and rejects its read, and every read waiting or still to come.
  dispose: () => void
}

// The part of Electron's UtilityProcess the client uses, so tests can pass a fake.
export interface PdfReaderChild {
  postMessage(message: PdfPartRequest): void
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

// A reading without its pages would show as a PDF without text, and one without its list as a PDF
// that holds no version or file, so either counts as no answer.
const IS_READING: Record<PdfPart, (reading: Record<string, unknown>) => boolean> = {
  text: ({ pages, pageCount }) =>
    Array.isArray(pages) && pages.length > 0 && pages.length <= Number(pageCount),
  versions: ({ versions, found }) => Array.isArray(versions) && versions.length <= Number(found),
  files: ({ files }) => Array.isArray(files)
}

function isResult<Part extends PdfPart>(
  part: Part,
  result: PdfFileResult<PdfPart> | null | undefined
): result is PdfFileResult<Part> {
  if (result?.status !== 'read') return typeof result?.status === 'string'
  return IS_READING[part]({ ...result })
}

// The result in an answer. Throws the error the process met, or one saying the answer is wrong.
function resultFrom<Part extends PdfPart>(part: Part, answer: unknown): PdfFileResult<Part> {
  const reply = answer as PdfFileReply | null | undefined
  if (reply?.ok === true && isResult(part, reply.result)) return reply.result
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

  function run<Part extends PdfPart>(
    request: PdfPartRequest & { part: Part },
    resolve: (outcome: PdfReadOutcome<Part>) => void,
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
        const result = resultFrom(request.part, answer)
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

  function read<Part extends PdfPart>(
    part: Part,
    request: PdfFileRequest
  ): Promise<PdfReadOutcome<Part>> {
    if (disposed) return Promise.reject(stopped())
    return new Promise((resolve, reject) => {
      waiting.push({ start: () => run({ ...request, part }, resolve, reject), reject })
      startWaiting()
    })
  }

  return {
    read: (request) => read('text', request),
    readVersions: (request) => read('versions', request),
    readFiles: (request) => read('files', request),
    dispose() {
      disposed = true
      for (const { reject } of waiting.splice(0)) reject(stopped())
      for (const fail of running) fail(stopped())
    }
  }
}
