import { parseProxyUrl } from '@shared/schemas'
import type { KnownEgress } from '@shared/types'

// The launched browser's whole argument list, owned by Birdbrain (spec, "Browser discovery and
// launch"): the switches the spec marks "always", and while the Egress is not Direct the proxy
// with no `direct://` fallback and the WebRTC policy. No excluded switch and no proxy bypass
// list; launchArgs.test.ts pins the lists. Port mode (ADR-0034, amended 2026-12-01) passes a
// fixed `--remote-debugging-port` in place of the pipe and changes no other switch. Port 0 is
// refused: Chrome turns on the automation flag for it, as it does for the pipe. A seeding launch
// (#1833) takes the same list with `--no-startup-window` in place of the start page.

export const START_URL = 'about:blank'

export const NO_STARTUP_WINDOW = '--no-startup-window'

// How Birdbrain will connect to the browser: the pipe, or a fixed loopback port it chose.
export type LaunchConnection = { kind: 'pipe' } | { kind: 'port'; port: number }

export const PIPE_CONNECTION: LaunchConnection = { kind: 'pipe' }

export interface LaunchArgsInput {
  profileDir: string
  egress: KnownEgress
  // The pipe when absent.
  connection?: LaunchConnection
  // A seeding launch: no window and no page.
  windowless?: boolean
}

function codedError(message: string, code: string): Error {
  return Object.assign(new Error(message), { code })
}

function connectionSwitch(connection: LaunchConnection): string {
  if (connection.kind === 'pipe') return '--remote-debugging-pipe'
  const { port } = connection
  if (!Number.isInteger(port) || port < 1 || port > 65_535) {
    throw codedError(`The debugging port ${String(port)} is not usable.`, 'BROWSER_PORT_INVALID')
  }
  return `--remote-debugging-port=${port}`
}

export function buildLaunchArgs({
  profileDir,
  egress,
  connection = PIPE_CONNECTION,
  windowless
}: LaunchArgsInput): string[] {
  const args = [
    `--user-data-dir=${profileDir}`,
    connectionSwitch(connection),
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-sync'
  ]
  if (egress.kind !== 'direct') {
    // The settings loader stores only addresses parseProxyUrl accepts; this refuses one that
    // reached here another way.
    const proxy = parseProxyUrl(egress.proxyUrl)
    if (!proxy.ok) {
      throw codedError(
        `The Egress proxy address is not usable: ${proxy.reason}`,
        'EGRESS_PROXY_INVALID'
      )
    }
    args.push(`--proxy-server=${proxy.url}`, '--webrtc-ip-handling-policy=disable_non_proxied_udp')
  }
  args.push(windowless ? NO_STARTUP_WINDOW : START_URL)
  return args
}
