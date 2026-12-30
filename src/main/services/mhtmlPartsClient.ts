import { utilityProcess } from 'electron'
import type { MhtmlPartsListing } from '@shared/types'
import type { MhtmlPartsRequest } from '@main/services/mhtmlParts'
import type { MhtmlPartsReply } from '@main/services/mhtmlPartsHandler'

// The main process's side of listing an archive's parts (#2183). Each read gets a process of its
// own, stopped when it answers, so a slow archive holds up no other read and nothing in the
// extraction process's queue, and what the walk kept in memory goes with the process.

export const MHTML_PARTS_TIMEOUT_MS = 60_000

export interface MhtmlPartsReader {
  // Rejects when the file cannot be read, and when the process gives no whole answer.
  read: (request: MhtmlPartsRequest) => Promise<MhtmlPartsListing>
}

export interface MhtmlPartsProcess extends MhtmlPartsReader {
  // Stops every running process and rejects its read, and every read after it.
  dispose: () => void
}

// The part of Electron's UtilityProcess the client uses, so tests can pass a fake.
export interface MhtmlPartsChild {
  postMessage(message: MhtmlPartsRequest): void
  on(event: 'message', listener: (reply: unknown) => void): unknown
  on(event: 'exit', listener: (code: number) => void): unknown
  on(event: 'error', listener: (type: string) => void): unknown
  kill: () => boolean
}

export interface MhtmlPartsProcessDeps {
  // The built entry, out/main/mhtmlParts.js.
  entryPath: string
  fork?: (entryPath: string) => MhtmlPartsChild
  timeoutMs?: number
}

function forkUtilityProcess(entryPath: string): MhtmlPartsChild {
  return utilityProcess.fork(entryPath, [], { serviceName: 'Birdbrain MHTML parts' })
}

function codedError(message: string, code: string): Error {
  return Object.assign(new Error(message), { code })
}

// A listing is whole when it holds every part it counted, up to the row ceiling, and at least
// one: an archive with none is a refusal.
function isWhole(listing: MhtmlPartsListing | null | undefined, maxRows: number): boolean {
  if (listing?.status === 'refused') return typeof listing.refusal?.reason === 'string'
  if (listing?.status !== 'listed') return false
  const { totalParts, parts } = listing
  return totalParts > 0 && Array.isArray(parts) && parts.length === Math.min(totalParts, maxRows)
}

// The listing in an answer. Throws the error the process met, or one saying the answer is wrong.
function listingFrom(answer: unknown, maxRows: number): MhtmlPartsListing {
  const reply = answer as MhtmlPartsReply | null | undefined
  if (reply?.ok === true && isWhole(reply.listing, maxRows)) return reply.listing
  if (reply?.ok === false && reply.error) {
    const { name, code, message } = reply.error
    throw Object.assign(new Error(message), { name }, code ? { code } : {})
  }
  throw codedError(
    'The MHTML parts process answered with something other than a whole listing',
    'MHTML_PARTS_BAD_REPLY'
  )
}

export function createMhtmlPartsProcess(deps: MhtmlPartsProcessDeps): MhtmlPartsProcess {
  const fork = deps.fork ?? forkUtilityProcess
  const timeoutMs = deps.timeoutMs ?? MHTML_PARTS_TIMEOUT_MS
  // One entry for each read not yet settled: it stops the read's process and rejects the read.
  const running = new Set<(error: Error) => void>()
  let disposed = false

  function stopped(): Error {
    return codedError('MHTML parts process stopped', 'MHTML_PARTS_STOPPED')
  }

  function read(request: MhtmlPartsRequest): Promise<MhtmlPartsListing> {
    return new Promise((resolve, reject) => {
      if (disposed) throw stopped()
      const child = fork(deps.entryPath)

      // The first of the answer, the exit, the timeout and dispose settles the read.
      function settle(outcome: () => void): void {
        if (!running.delete(fail)) return
        clearTimeout(timer)
        child.kill()
        outcome()
      }
      function fail(error: Error): void {
        settle(() => reject(error))
      }

      running.add(fail)
      const timer = setTimeout(
        () =>
          fail(
            codedError(
              `Listing the MHTML parts did not finish within ${timeoutMs} ms`,
              'MHTML_PARTS_TIMEOUT'
            )
          ),
        timeoutMs
      )
      timer.unref?.()
      child.on('message', (answer) => {
        try {
          const listing = listingFrom(answer, request.limits.maxRows)
          settle(() => resolve(listing))
        } catch (err) {
          fail(err as Error)
        }
      })
      child.on('exit', (code) =>
        fail(codedError(`MHTML parts process exited with code ${code}`, 'MHTML_PARTS_EXITED'))
      )
      // V8 ran out of memory or met another error it cannot continue from. With no listener the
      // event itself would throw in the main process.
      child.on('error', (type) =>
        fail(codedError(`MHTML parts process failed with ${type}`, 'MHTML_PARTS_EXITED'))
      )
      try {
        child.postMessage(request)
      } catch (err) {
        fail(err as Error)
      }
    })
  }

  return {
    read,
    dispose() {
      disposed = true
      for (const fail of running) fail(stopped())
    }
  }
}
