import { utilityProcess } from 'electron'
import type { StoredExifRefusal } from '@shared/ipc'
import type {
  ExifFileReply,
  ExifFileRequest,
  ExifFileResult
} from '@main/services/exifReader/handler'

// The main process's side of reading an image's EXIF data (#47), built as the PDF reader's is.
// Each image gets a process of its own, stopped when it answers, so one that never finishes or
// uses up its memory takes nothing else with it.

const EXIF_READ_TIMEOUT_MS = 30_000

// A process holds the whole file, and stepping through a list of images asks for one read after
// another, so the rest wait. The timeout measures a read from its own start.
export const MAX_EXIF_PROCESSES = 2

type ExifReadOutcome =
  ExifFileResult | Extract<StoredExifRefusal, { status: 'timeout' | 'crashed' }>

export interface ExifReader {
  // Rejects when the file cannot be read, and when the answer is not one the process gives.
  read: (request: ExifFileRequest) => Promise<ExifReadOutcome>
}

export interface ExifReaderProcess extends ExifReader {
  // Stops every running process and rejects its read, and every read waiting or still to come.
  dispose: () => void
}

// The part of Electron's UtilityProcess the client uses, so tests can pass a fake.
export interface ExifReaderChild {
  postMessage(message: ExifFileRequest): void
  on(event: 'message', listener: (reply: unknown) => void): unknown
  on(event: 'exit', listener: (code: number) => void): unknown
  on(event: 'error', listener: (type: string) => void): unknown
  kill: () => boolean
}

export interface ExifReaderDeps {
  // The built entry, out/main/exifReader.js.
  entryPath: string
  fork?: (entryPath: string) => ExifReaderChild
  timeoutMs?: number
}

function forkUtilityProcess(entryPath: string): ExifReaderChild {
  return utilityProcess.fork(entryPath, [], { serviceName: 'Birdbrain EXIF reader' })
}

function codedError(message: string, code: string): Error {
  return Object.assign(new Error(message), { code })
}

// A reading that lacks a field would show as an image that records none, so it counts as no answer.
function isResult(result: ExifFileResult | null | undefined): result is ExifFileResult {
  if (result?.status !== 'read') return typeof result?.status === 'string'
  const { make, model, taken, location, partial, fields, tiffPage } = result
  return [make, model, taken, location, partial, fields, tiffPage].every(
    (field) => field !== undefined
  )
}

// The result in an answer. Throws the error the process met, or one saying the answer is wrong.
function resultFrom(answer: unknown): ExifFileResult {
  const reply = answer as ExifFileReply | null | undefined
  if (reply?.ok === true && isResult(reply.result)) return reply.result
  if (reply?.ok === false && reply.error) {
    const { name, code, message } = reply.error
    throw Object.assign(new Error(message), { name }, code ? { code } : {})
  }
  throw codedError('The EXIF process gave an answer that is not a reading', 'EXIF_READER_BAD_REPLY')
}

export function createExifReader(deps: ExifReaderDeps): ExifReaderProcess {
  const fork = deps.fork ?? forkUtilityProcess
  const timeoutMs = deps.timeoutMs ?? EXIF_READ_TIMEOUT_MS
  const waiting: { start: () => void; reject: (error: Error) => void }[] = []
  // One entry for each running process: it stops the process and rejects its read.
  const running = new Set<(error: Error) => void>()
  let disposed = false

  function stopped(): Error {
    return codedError('EXIF reader stopped', 'EXIF_READER_STOPPED')
  }

  function startWaiting(): void {
    while (running.size < MAX_EXIF_PROCESSES) {
      const next = waiting.shift()
      if (!next) return
      next.start()
    }
  }

  function run(
    request: ExifFileRequest,
    resolve: (outcome: ExifReadOutcome) => void,
    reject: (error: Error) => void
  ): void {
    let child: ExifReaderChild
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
