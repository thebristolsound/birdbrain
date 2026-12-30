/**
 * Records every connection attempt and name lookup made while a task runs (engine plan, E18 and
 * open question 17). It watches two interfaces of the main process, because a request can leave
 * through either:
 *
 * - Node's `async_hooks`. The runtime reports each native handle it makes, so `net`, `tls`,
 *   `http`, `https`, `http2`, `dgram`, `dns` and the global `fetch` and `WebSocket` all show,
 *   whichever copy of the function was called. A child process or a worker thread is recorded as
 *   an attempt of its own, since the hook does not see into it.
 * - Chromium's `netLog`. It covers Electron's `net` and every session: requests, `resolveHost`,
 *   `preconnect`, windows, and what Chromium asks for by itself.
 *
 * It does not see a native module that opens its own socket, an Electron utility process, a child
 * process run with a `Sync` function, or a request started more than `SETTLE_MS` after the task
 * ends. It records and does not block. A request that a protocol handler answers inside the app
 * reaches neither interface.
 *
 * It fails closed: after each task it makes one harmless probe on each interface and throws when
 * a probe is not in the record, so a blind guard never reads as a quiet run.
 */

import { createHook } from 'async_hooks'
import { createSocket } from 'dgram'
import { net, netLog } from 'electron'
import { readFileSync, rmSync } from 'fs'
import { setTimeout as delay } from 'timers/promises'

const WATCHED = new Set([
  'TCPCONNECTWRAP',
  'PIPECONNECTWRAP',
  'UDPWRAP',
  'GETADDRINFOREQWRAP',
  'GETNAMEINFOREQWRAP',
  'QUERYWRAP',
  'PROCESSWRAP',
  'WORKER'
])
// Chromium resolves any name under localhost by itself, so this one never leaves the machine.
const PROBE_HOST = 'engine-eval-probe.localhost'
// Chromium receives an unawaited request a few milliseconds after the call that made it.
const SETTLE_MS = 50

/** Runs `task` and returns its value with what it tried to reach. `logFile` is scratch space. */
export async function guarded<T>(
  logFile: string,
  task: () => Promise<T>
): Promise<{ value: T; attempts: string[] }> {
  const node = watchNode()
  try {
    await netLog.startLogging(logFile)
    let value: T
    try {
      value = await task()
      await delay(SETTLE_MS)
    } finally {
      await net.resolveHost(PROBE_HOST).catch(() => {})
      await netLog.stopLogging()
    }
    return {
      value,
      attempts: [...node.stop(), ...chromiumAttempts(readFileSync(logFile, 'utf-8'))]
    }
  } finally {
    node.disable()
    rmSync(logFile, { force: true })
  }
}

/** Watches Node's side until `stop()`, which returns the attempts. */
export function watchNode(): { stop: () => string[]; disable: () => void } {
  const seen: { type: string; resource: object }[] = []
  const hook = createHook({
    init(_id, type, _trigger, resource) {
      if (WATCHED.has(type)) seen.push({ type, resource })
    }
  }).enable()
  return {
    disable: () => void hook.disable(),
    stop() {
      const attempts = seen.splice(0).map(({ type, resource }) => {
        // Node fills these in after the hook has run, and only for some of the types.
        const { hostname, address, port } = resource as Record<string, unknown>
        return ['node', type, hostname ?? address, port].filter((part) => part != null).join(' ')
      })
      // An unbound socket sends nothing.
      createSocket('udp4').close()
      hook.disable()
      if (seen.length === 0) throw new Error("The network guard does not see Node's handles")
      return attempts
    }
  }
}

/** Every URL, host and address one Chromium network log names, without the probe's. */
export function chromiumAttempts(log: string): string[] {
  const { events } = JSON.parse(log) as { events: { params?: Record<string, unknown> }[] }
  const named = new Set(
    events.flatMap(({ params }) =>
      [params?.url, params?.host, params?.address].filter((name) => typeof name === 'string')
    )
  )
  const probe = [...named].filter((name) => name.split(':')[0] === PROBE_HOST)
  if (probe.length === 0) throw new Error("The network guard does not see Chromium's requests")
  for (const name of probe) named.delete(name)
  return [...named].map((name) => `chromium ${name}`)
}
