import type { EgressSetting } from '@shared/types'
import { egressIndicatorText } from '@renderer/components/status/egressText'

// The top bar's one status control (docs/design-handoff/2026-11-08-top-bar/, Option B): three
// app-wide signals, read together, in three tiers. Nominal is neutral. A problem (`danger`) gives
// the control its colour, its icon and one short word. An advisory (`warning`) marks its dot and
// prints no word: its text stays in the popover and the summary (ADR-0032 VPN rule 2, amended
// after that folder's notes, which still give an advisory a word). The other signals stay as faint
// dots. Ranking, from worst: an Egress that could not be read (nothing is sent, #1695), or whose
// settings read failed; capture failures; a Direct Egress with no VPN seen, or whose VPN check
// failed, which ADR-0032 keeps advisory. A disconnected extension is never a signal: it is the
// normal state for anyone using Launch browser, which needs none. A connected extension whose
// version differs from this app's is advisory: it still captures, from another copy than the
// one this app bundles (#631).

export type Severity = 'nominal' | 'warning' | 'danger'
export type SignalKey = 'extension' | 'egress' | 'health'

export interface Signal {
  key: SignalKey
  name: string
  /** The row's text in the popover and in the accessible summary. */
  text: string
  /** A shorter text for the capture control's 300-pixel menu, where `text` would not fit. */
  short?: string
  severity: Severity
}

export interface StatusInput {
  /** Undefined until the settings read returns one. */
  egress: EgressSetting | undefined
  /** The settings read failed: the Egress is unknown, which is not the same as still loading. */
  egressReadFailed: boolean
  /** Undefined while the Egress is not Direct, and until the VPN check answers. */
  vpnSeen: boolean | undefined
  /** The latest VPN check failed: whether a VPN is on the route is unknown, not still loading. */
  vpnReadFailed: boolean
  connectedToExtension: boolean
  /** The connected extension is another copy than the one this app bundles. */
  extensionVersionDiffers?: boolean
  successCount: number
  failCount: number
  sessionActive: boolean
  /** Background captures queued or running (recapture queue). */
  pending?: number
  /** Set until the queue is read: `pending` and `held` are then unknown, not 0 (#683). */
  queueUnread?: 'reading' | 'failed'
  /** Background captures an earlier session or a restore left queued, held until resumed. */
  held?: number
  /** Background captures that failed in Batches that ended since the popover was last open. */
  newFailures?: number
}

export interface StatusModel {
  signals: Signal[]
  /** The worst signal, or null while all is nominal. */
  worst: Signal | null
  severity: Severity
  /** The short word beside the dots while a problem is the worst signal, or null. */
  word: string | null
  /**
   * Captures stored since launch or since the capture log was cleared, not the Case's total.
   * Shown while a session runs so the Operator sees evidence landing.
   */
  count: number | null
  /** The background-capture line, or null while the queue is empty. */
  queued: string | null
  /** The held-capture line, or null while nothing is held. */
  held: string | null
  /** The line for Batches that ended with failures, or null once the popover has been opened. */
  newFailures: string | null
  /** The whole state, for the button's accessible name: a lead, then each signal's text. */
  summary: string
}

/** Where Chrome reloads an unpacked extension. */
export const EXTENSIONS_PAGE = 'chrome://extensions'

const RANK: Record<Severity, number> = { nominal: 0, warning: 1, danger: 2 }

// The version advice ends in its own full stop.
const sentence = (text: string): string => (text.endsWith('.') ? text : `${text}.`)

export function statusModel(input: StatusInput): StatusModel {
  const { egress, egressReadFailed, vpnSeen, connectedToExtension, successCount, failCount } = input

  const versionDiffers = connectedToExtension && (input.extensionVersionDiffers ?? false)
  const extension: Signal = {
    key: 'extension',
    name: 'Extension',
    text: !connectedToExtension
      ? 'Not connected'
      : versionDiffers
        ? `Connected · version differs from this app. Reload it at ${EXTENSIONS_PAGE}.`
        : 'Connected',
    ...(versionDiffers && { short: `Connected · version differs. Reload at ${EXTENSIONS_PAGE}.` }),
    severity: versionDiffers ? 'warning' : 'nominal'
  }

  const egressUnknown = egress ? egress.kind === 'unavailable' : egressReadFailed
  // Only a Direct Egress asks whether a VPN is on the route. A failed check outranks whatever
  // was read before it, and a check still in flight is neither a warning nor a pass.
  const direct = egress?.kind === 'direct'
  const vpnUnknown = direct && input.vpnReadFailed
  const vpnPending = direct && !vpnUnknown && vpnSeen === undefined
  const egressSignal: Signal = {
    key: 'egress',
    name: 'Egress',
    text: egress
      ? vpnUnknown
        ? 'Direct · VPN check failed'
        : egressIndicatorText(egress, vpnSeen)
      : egressReadFailed
        ? 'Egress unknown'
        : 'Reading…',
    severity: egressUnknown
      ? 'danger'
      : vpnUnknown || (direct && vpnSeen === false)
        ? 'warning'
        : 'nominal'
  }

  const health: Signal = {
    key: 'health',
    name: 'Capture Health',
    text:
      failCount > 0
        ? `${successCount} captured · ${failCount} failed`
        : successCount > 0
          ? `${successCount} captured`
          : // The counters restart with the app and with Clear, so this is not "none yet".
            'No captures logged',
    severity: failCount > 0 ? 'danger' : 'nominal'
  }

  // Ranked worst first; ties keep the order Egress, health, extension.
  const ranked = [egressSignal, health, extension]
  const worst = ranked.reduce<Signal | null>(
    (acc, s) =>
      s.severity !== 'nominal' && (!acc || RANK[s.severity] > RANK[acc.severity]) ? s : acc,
    null
  )

  // An Egress is a problem only when it is unknown; its other off-nominal states are advisory.
  const word =
    worst?.severity !== 'danger'
      ? null
      : worst.key === 'egress'
        ? 'Egress unknown'
        : `${failCount} failed`

  const count = input.sessionActive && successCount > 0 ? successCount : null

  const issues = ranked.filter((s) => s.severity !== 'nominal')
  // An Egress or a VPN check still being read is no issue yet, and no pass either.
  const lead =
    issues.length === 0
      ? !egress
        ? 'reading the Egress'
        : vpnPending
          ? 'checking for a VPN'
          : 'all nominal'
      : issues
          .map((s) => (s.severity === 'danger' ? 'a problem' : 'a warning'))
          .filter((v, i, a) => a.indexOf(v) === i)
          .join(' and ')
  const pending = input.pending ?? 0
  const queued =
    pending > 0
      ? `${pending} background capture${pending === 1 ? '' : 's'} queued or running`
      : null
  // Held is a state to act on, not a fault: it colours nothing and joins the summary.
  const heldCount = input.held ?? 0
  const held =
    heldCount > 0
      ? `${heldCount} background capture${heldCount === 1 ? ' is' : 's are'} held`
      : null
  // The failures count towards Capture Health already, so they colour nothing a second time.
  const failures = input.newFailures ?? 0
  const newFailures =
    failures > 0 ? `${failures} new background capture failure${failures === 1 ? '' : 's'}` : null
  const summary =
    `Status: ${lead}. Egress: ${egressSignal.text}. Extension: ${sentence(extension.text)} ` +
    `${health.text}.` +
    (queued ? ` ${queued}.` : '') +
    (held ? ` ${held}.` : '') +
    (newFailures ? ` ${newFailures}.` : '') +
    (input.queueUnread === 'failed' ? ' Background captures not read.' : '') +
    (input.queueUnread === 'reading' ? ' Reading background captures.' : '')

  return {
    signals: [extension, egressSignal, health],
    worst,
    severity: worst?.severity ?? 'nominal',
    word,
    count,
    queued,
    held,
    newFailures,
    summary
  }
}
