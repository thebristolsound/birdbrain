import { parseProxyUrl } from '@shared/schemas'
import type { KnownEgress } from '@shared/types'

// The launched browser's whole argument list, owned by Birdbrain (spec, "Browser discovery and
// launch"): the switches the spec marks "always", and while the Egress is not Direct the proxy
// with no `direct://` fallback and the WebRTC policy. No excluded switch, no debugging port and
// no proxy bypass list; launchArgs.test.ts pins both lists. A seeding launch (#1833) takes the
// same list with `--no-startup-window` in place of the start page.

export const START_URL = 'about:blank'

export const NO_STARTUP_WINDOW = '--no-startup-window'

export interface LaunchArgsInput {
  profileDir: string
  egress: KnownEgress
  // A seeding launch: no window and no page.
  windowless?: boolean
}

function codedError(message: string, code: string): Error {
  return Object.assign(new Error(message), { code })
}

export function buildLaunchArgs({ profileDir, egress, windowless }: LaunchArgsInput): string[] {
  const args = [
    `--user-data-dir=${profileDir}`,
    '--remote-debugging-pipe',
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
