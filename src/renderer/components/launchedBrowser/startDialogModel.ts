import type {
  BrowserConnection,
  KnownEgress,
  LaunchedBrowserStatus,
  LaunchedBrowserStep,
  PassiveCaptureRule
} from '@shared/types'
import { refusalCode } from '@shared/ipc'

// What the start dialog (S2) says about a launch: the refusals drawn as states 1 to 4 (`1j`),
// and the checklist while the browser starts (`1e`). Where main's message names what a browser
// reported or which proxy failed, the card keeps it.

export interface LaunchRefusal {
  // The canvas's state number, for the four refusals it draws.
  state?: 1 | 2 | 3 | 4
  title: string
  detail?: string
  // The section of Settings that mends it, which the card then opens.
  settings?: 'capture'
}

const EGRESS_KINDS: Readonly<Record<KnownEgress['kind'], string>> = {
  direct: 'Direct',
  proxy: 'Proxy',
  tor: 'Tor'
}

function egressKindName({ kind }: KnownEgress): string {
  return EGRESS_KINDS[kind]
}

// "Proxy · Harbor relay", "Proxy" where the label was left empty, or "Direct".
export function egressName(egress: KnownEgress): string {
  const kind = egressKindName(egress)
  return egress.kind === 'direct' || !egress.label ? kind : `${kind} · ${egress.label}`
}

export const NO_BROWSER_REFUSAL: LaunchRefusal = {
  state: 1,
  title: 'No supported browser found',
  detail: 'Choose one in Settings → Capture.',
  settings: 'capture'
}

// Opened with no Case on screen, on an installation that holds none.
export const NO_CASE_REFUSAL: LaunchRefusal = {
  title: 'No Case to capture into',
  detail: 'Create a Case first.'
}

// Opened with no Case on screen, and the list of Cases could not be read. That is not an
// installation with no Case, so it does not say to create one.
export const CASES_UNREAD_REFUSAL: LaunchRefusal = {
  title: 'The Cases could not be read',
  detail: 'Close this dialog and open it again.'
}

const BUSY_TITLES: Readonly<Record<'starting' | 'open' | 'closing', string>> = {
  starting: 'A launched browser is starting',
  open: 'A launched browser is already open',
  closing: 'A launched browser is closing'
}

// State 4 before a launch. A browser that has closed leaves its Capture Session running, and a
// launch joins it.
export function busyRefusal(status: LaunchedBrowserStatus | undefined): LaunchRefusal | null {
  if (!status || status.state === 'none' || status.state === 'closed') return null
  return { state: 4, title: BUSY_TITLES[status.state] }
}

// Before a launch, on a platform where main offers none. Main's message says why.
export function unavailableRefusal(
  status: LaunchedBrowserStatus | undefined
): LaunchRefusal | null {
  if (status?.state !== 'none' || !status.launchUnavailable) return null
  return { title: 'Launch not available', detail: status.launchUnavailable }
}

// Behind the "i" beside the title, over the pipe: a site reads `navigator.webdriver` as true.
export const AUTOMATION_TIP = 'Sites can tell that software drives this browser.'

// What the version beside a browser is: the one saved after its latest launch that passed the
// checks. An update since, or a launch Birdbrain refused, can have run another.
export const LAST_VERSION_LABEL = 'Last version recorded'

// Port mode's control and warning, drawn as state 17 (`1t`), with the hint and warning the
// maintainer gave on 2026-12-01 (ADR-0034's amendment of that date). The tooltip drops the
// drawn clause "port mode changes which signal, not whether", which the feasibility assessment
// cut: no source says another signal takes the place of `navigator.webdriver`. The warning names
// a Persona's profile whether or not one is picked: the mode holds for the whole Capture Session,
// and each later launch in it may pick a Persona.
export const PORT_MODE_LABEL = 'Use a loopback port for this Capture Session'
export const PORT_MODE_HINT = 'Use when a site refuses to sign you in over the default connection.'
export const PORT_MODE_WARNING =
  'For the whole Capture Session, other programs on this computer, under any user account, ' +
  'could take over the browser and read its cookies. That includes every account already ' +
  "signed in on a Persona's profile, not only the accounts you sign in to."
export const PORT_MODE_TIP =
  'Another process on this machine could connect to the port and take over the browser. The ' +
  'panel header shows ‘Port mode’ for the whole Capture Session.'

export interface PortModeControl {
  checked: boolean
  // The launch joins a Capture Session whose connection is already set.
  joined: boolean
}

// The connection of the running Capture Session, once a launch in it has opened a browser.
export function sessionConnectionOf(
  status: LaunchedBrowserStatus | undefined
): BrowserConnection | undefined {
  if (!status) return undefined
  return status.state === 'none' ? status.sessionConnection : status.browser.connection
}

// Off by default. A launch that joins a running Capture Session shows the session's mode and
// cannot change it; main refuses a launch that asks for another.
export function portModeControl(
  status: LaunchedBrowserStatus | undefined,
  sessionActive: boolean,
  chosen: boolean
): PortModeControl {
  const held = sessionActive ? sessionConnectionOf(status) : undefined
  if (held !== undefined) return { checked: held === 'port', joined: true }
  return { checked: chosen, joined: false }
}

// What the Capture Session captures without a click (#600), in the design's order. The words for
// `selector-match` are the revision brief's (the maintainer's ruling 1 of 2026-12-13), and those
// for `every-page` are now those of the list of 2026-12-23 on #2361. The rule a launch sends is
// signed onto each `launched-passive` Capture's entry as `passiveRule`.
export type PassiveChoice = PassiveCaptureRule | 'none'

export const PASSIVE_LABEL = 'Capture without a click'
export const PASSIVE_CHOICES: ReadonlyArray<{ value: PassiveChoice; label: string }> = [
  { value: 'none', label: 'Nothing' },
  { value: 'every-page', label: 'Pages as they load, in the tab in front' },
  { value: 'selector-match', label: 'Pages a Selector matches' }
]

export interface PassiveControl {
  choice: PassiveChoice
  // The launch joins a Capture Session whose rule is already set.
  joined: boolean
}

// The running Capture Session's passive rule, read where its connection is: none when that launch
// named none.
function sessionPassiveOf(status: LaunchedBrowserStatus): PassiveCaptureRule | undefined {
  return status.state === 'none' ? status.sessionPassive : status.browser.passive
}

// Nothing by default, as in main. A launch that joins a running Capture Session shows the
// session's rule and offers no choice (ruling 4 of 2026-12-13); main refuses a launch that names
// another.
export function passiveControl(
  status: LaunchedBrowserStatus | undefined,
  sessionActive: boolean,
  chosen: PassiveChoice
): PassiveControl {
  if (status && sessionActive && sessionConnectionOf(status) !== undefined) {
    return { choice: sessionPassiveOf(status) ?? 'none', joined: true }
  }
  return { choice: chosen, joined: false }
}

// The rule a launch sends: none for Nothing, so such a launch sends what every launch did before.
export function passiveRuleOf(choice: PassiveChoice): PassiveCaptureRule | undefined {
  return choice === 'none' ? undefined : choice
}

export const UNREADABLE_EGRESS_REFUSAL: LaunchRefusal = {
  title: 'Birdbrain could not read the Egress setting',
  detail: 'Choose an Egress in Settings → Network.'
}

function messageOf(error: unknown): string {
  const message = (error as { message?: unknown } | null)?.message
  return typeof message === 'string' ? message : String(error)
}

// A launch that main refused or that failed, as a card.
export function refusalFor(error: unknown, label: string, egress: KnownEgress): LaunchRefusal {
  const message = messageOf(error)
  switch (refusalCode(error, 'launchedBrowser:launch')) {
    case 'BROWSER_NOT_FOUND':
      return { state: 1, title: 'Browser not found', detail: message, settings: 'capture' }
    case 'BROWSER_UNRECOGNIZED':
    case 'BROWSER_BELOW_FLOOR':
      return { state: 1, title: `Birdbrain closed ${label}`, detail: message }
    case 'BROWSER_NO_CONNECTION':
      return {
        state: 2,
        title: `${label} didn't respond`,
        detail: `${message} A setting on this computer may be blocking it.`
      }
    case 'EGRESS_PROXY_UNREACHABLE':
    case 'EGRESS_PROXY_INVALID':
      return {
        state: 3,
        title: `Can't reach ${egressName(egress)}`,
        detail: `${message} Check the proxy in Settings → Network.`
      }
    case 'BROWSER_ALREADY_RUNNING':
      return { state: 4, title: BUSY_TITLES.open }
    case 'BROWSER_PORT_NOT_OURS':
    case 'BROWSER_SWITCHES_ADDED':
    case 'BROWSER_SWITCHES_UNCHECKED':
      return { title: `Birdbrain closed ${label}`, detail: message }
    case 'BROWSER_CONNECTION_MISMATCH':
      return { title: 'The Capture Session uses another connection', detail: message }
    case 'PERSONA_NOT_FOUND':
      return { title: 'Persona not found', detail: message }
    case 'PERSONA_PROFILE_IN_USE':
      return { title: "The Persona's browser profile looks to be in use", detail: message }
    case 'EGRESS_WEBRTC_CANDIDATE':
    case 'EGRESS_WEBRTC_UNCHECKED':
    case 'EGRESS_BYPASS':
    case 'EGRESS_UNWATCHED':
      return { title: 'Browser closed by a connection check', detail: message }
    case 'EGRESS_UNAVAILABLE':
      return UNREADABLE_EGRESS_REFUSAL
    default:
      return { title: 'The launch failed', detail: message }
  }
}

export type StepProgress = 'done' | 'current' | 'pending'

export interface LaunchStepLine {
  step: LaunchedBrowserStep
  progress: StepProgress
  text: string
}

const ROUTED_STEPS: readonly LaunchedBrowserStep[] = ['proxy', 'browser', 'first-tab']
const DIRECT_STEPS: readonly LaunchedBrowserStep[] = ['browser']

function stepText(step: LaunchedBrowserStep, progress: StepProgress, egress: string): string {
  const texts: Record<LaunchedBrowserStep, Record<StepProgress, string>> = {
    proxy: {
      pending: `Reach ${egress}`,
      current: `Reaching ${egress}`,
      done: `${egress} is reachable`
    },
    browser: {
      pending: 'Start the browser',
      current: 'Starting the browser',
      done: 'Browser started'
    },
    'first-tab': {
      pending: 'Check the connection on the first tab',
      current: 'Checking the connection on the first tab',
      done: 'First tab checked'
    }
  }
  return texts[step][progress]
}

// The checklist: the proxy and the first tab are checked only while the Egress is not Direct.
export function launchSteps(
  egress: KnownEgress,
  at: LaunchedBrowserStep | 'open'
): LaunchStepLine[] {
  const steps = egress.kind === 'direct' ? DIRECT_STEPS : ROUTED_STEPS
  const reached = at === 'open' ? steps.length : Math.max(steps.indexOf(at), 0)
  return steps.map((step, index) => {
    const progress: StepProgress =
      index < reached ? 'done' : index === reached ? 'current' : 'pending'
    return { step, progress, text: stepText(step, progress, egressName(egress)) }
  })
}
