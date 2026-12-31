import type {
  BirdbrainSettings,
  BrowserConnection,
  EgressSetting,
  KnownEgress,
  LaunchedBrowserLaunchOptions,
  LaunchedBrowserNotice,
  LaunchedBrowserStatus,
  LaunchedBrowserStep,
  LaunchedBrowserSummary,
  LaunchedCaptureProgress,
  LaunchedRouteChange,
  PassiveCaptureRule,
  Persona,
  PersonaProfileStore,
  PersonaProfilesResult
} from '@shared/types'
import { NO_OPERATOR_NAME } from '@shared/constants'
import * as personaRepo from '@main/services/db/personaRepo'
import { logger, type Logger } from '@main/services/logger'
import type { SessionService } from '@main/services/session'
import type { ImportedCookie } from '@main/services/persona/cookieFiles'
import { getSettings, onEgressChange, recordLaunchedBrowserVersion } from '@main/services/settings'
import type { FoundBrowser } from '@main/services/launchedBrowser/discovery'
import { prepareEgressChecks, type EgressGuard } from '@main/services/launchedBrowser/egressChecks'
import {
  launchBrowser,
  type LaunchedBrowser,
  type LaunchHooks,
  type LaunchRequest
} from '@main/services/launchedBrowser/launcher'
import {
  createLaunchedCaptures,
  type CaptureRequest,
  type LaunchedCaptures,
  type LaunchedCapturesDeps
} from '@main/services/launchedBrowser/captures'
import {
  createLaunchedCompanion,
  type LaunchedCompanion
} from '@main/services/launchedBrowser/companion'
import type { LaunchedPairingHandle } from '@main/services/companionPairing'
import {
  createSessionProfile,
  personaProfileDir,
  profileInUse,
  removeSessionProfile,
  type SessionProfile
} from '@main/services/launchedBrowser/profiles'
import {
  seedPersonaProfile,
  type SeedingRequest,
  type SeedingResult
} from '@main/services/launchedBrowser/seeding'
import {
  PASSIVE_SKIP_REASONS,
  type PassiveCaptureSink
} from '@main/services/launchedBrowser/passiveCapture'
import type { SelectorCheckDeps } from '@main/services/launchedBrowser/selectorCheck'
import { pickShortcutTab } from '@main/services/launchedBrowser/tabPicking'

// One launched browser at a time, inside a Capture Session (decisions D10 and D20). A launch
// needs an operator name and an Active Case, checks the Egress proxy before the browser starts,
// and starts the Capture Session, or joins the running one, only once the browser has passed
// its checks. Ending the Capture Session closes the browser; the browser closing leaves the
// Capture Session running. While the browser runs, opening another Case does not move the
// Capture Session (the session service's pin). The first launch in a Capture Session sets its
// connection, the pipe or port mode (ADR-0034, amended 2026-12-01), and its passive rule (#600),
// until the session ends; a launch that joins it must ask for the same. Without a Persona, each
// browser's throwaway profile lasts until the Capture Session ends or moves to another Case, or the
// Egress changes, so launching it again before that keeps its sign-ins (decision D9, #2349). A
// Persona's cookie import seeds its profiles through windowless seeding launches (#1833), which
// hold the same slot and start no Capture Session.

export type LaunchableBrowser = Pick<FoundBrowser, 'family' | 'label' | 'executablePath'>

export type LaunchedPersona = Pick<Persona, 'id' | 'label'>

export type SessionControl = Pick<
  SessionService,
  'snapshot' | 'start' | 'stop' | 'pinActiveCase' | 'unpinActiveCase'
>

export interface LaunchedBrowserServiceDeps {
  session: SessionControl
  // Electron's sessionData path, under which the throwaway profiles go.
  sessionDataPath: string
  readSettings?: () => Pick<BirdbrainSettings, 'operatorName' | 'egress'>
  saveVersion?: (executablePath: string, version: string) => void
  launch?: (request: LaunchRequest) => Promise<LaunchedBrowser>
  prepareEgress?: (egress: EgressSetting, label: string) => Promise<EgressGuard>
  subscribeEgressChange?: (listener: () => void) => () => void
  emitStatus?: (status: LaunchedBrowserStatus) => void
  // A live Persona by id, or undefined once it is deleted.
  readPersona?: (personaId: string) => LaunchedPersona | undefined
  // Whether a browser holds the profile folder (`profileInUse`).
  profileHeld?: (profileDir: string) => boolean
  // Removes a throwaway profile (`removeSessionProfile`).
  removeProfile?: (sessionDataPath: string, profile: SessionProfile) => void
  profileRemoval?: Partial<typeof PROFILE_REMOVAL>
  // One seeding launch (`seedPersonaProfile`).
  seed?: (request: SeedingRequest) => Promise<SeedingResult>
  log?: Pick<Logger, 'info' | 'warn' | 'error'>
  // Clicked Captures (#1832). Without it the browser launches and records nothing. Without
  // `selectorCheck` no page is checked against the Active Case's Selectors (#2423). Without
  // `passiveSink`, a launch that names a passive rule (#600) is refused.
  captures?: Pick<LaunchedCapturesDeps, 'sink' | 'birdbrainVersion' | 'citationOf' | 'timings'> &
    Partial<Pick<LaunchedCapturesDeps, 'capture'>> & {
      selectorCheck?: Omit<SelectorCheckDeps, 'caseId'>
      passiveSink?: PassiveCaptureSink
    }
  // Birdbrain's own extension in the browser (#2951). Without it none is loaded.
  companion?: {
    // The built extension's folder, or null when this install has none.
    extensionPath: () => string | null
    pair: () => LaunchedPairingHandle
  }
  platform?: NodeJS.Platform
  // Electron's globalShortcut, injected so the service stays testable. `register` answers
  // whether Electron accepted the accelerator; a desktop can still drop it silently (P17).
  shortcut?: {
    register: (accelerator: string, onPress: () => void) => boolean
    unregister: (accelerator: string) => void
  }
  // Asks the renderer to open the tab picker, when the shortcut finds more than one tab or none.
  emitPickTab?: () => void
}

// A killed browser can hold its profile, and its helper processes write to it, for a moment after
// the process Birdbrain started has gone. A removal is tried this often before the profile is left
// to the startup sweep: about five seconds.
export const PROFILE_REMOVAL = { tries: 50, pauseMs: 100 }

// The capture shortcut. Microsoft Edge binds Ctrl+Shift+S (the mock's note), and the probe
// registered this accelerator under X11 (P17).
export const CAPTURE_SHORTCUT = 'CommandOrControl+Shift+F9'

// The maintainer's ruling of 2026-11-05 on P7: no launched browser, and so no launched Capture,
// on macOS until a macOS run and the known-answer validation pass there.
export const MACOS_UNAVAILABLE = 'Birdbrain has not validated the launched browser on macOS.'

export interface LaunchedBrowserService {
  status: () => LaunchedBrowserStatus
  // The pipe when no connection is named. With a Persona's id, the browser runs on that Persona's
  // profile and every Capture taken in it carries the Persona as the launch read it (#1833).
  // Nothing changes it until the browser exits. With a passive rule, the browser also takes
  // passive Captures by it (#600) until the Capture Session stops or the browser exits; without
  // one, passive capture is off. A launch that joins a running Capture Session names its rule.
  launch: (
    browser: LaunchableBrowser,
    options?: LaunchedBrowserLaunchOptions
  ) => Promise<LaunchedBrowserStatus>
  // The Persona of the launch that holds the slot, from its start until its browser has exited.
  launchedPersona: () => LaunchedPersona | undefined
  // Refuses every launch under the Persona until the returned release runs. A deletion takes it
  // in the turn it checks the slot and releases it once it settles, so nothing can refuse the
  // deletion after its first change.
  holdForDeletion: (personaId: string) => () => void
  // The same hold for a cookie import, so the Persona's browser cannot open between the import's
  // check of the slot and its seeding launches.
  holdForImport: (personaId: string) => () => void
  // Fills the Persona's profile of each browser in `browsers` with `cookies`, one seeding launch
  // at a time (#1833). It starts none on macOS, with no browser, while a launched browser or
  // another import holds the slot, or when the Egress checks refuse, and holds the slot while it
  // runs. It checks the Egress before each browser and starts none after a refusal.
  seedPersonaProfiles: (
    personaId: string,
    browsers: readonly LaunchableBrowser[],
    cookies: readonly ImportedCookie[]
  ) => Promise<PersonaProfilesResult>
  // Stops the Capture Session and settles once the launched browser has exited, or Birdbrain
  // has given up on it.
  endCaptureSession: () => Promise<void>
  // Stops a launch that is still starting, which then fails as cancelled. A running Capture
  // Session keeps running, and an open browser stays open.
  cancelLaunch: () => void
  // The session service's onSessionEnded.
  sessionEnded: () => void
  // Called on each change the session service notifies, after its own.
  sessionChanged: () => void
  // SIGKILL with nothing to await, for quitting: Electron does not await before-quit.
  killForQuit: () => void
  // A clicked Capture of one tab (#1832). Resolves with the status that holds the progress the
  // panel shows, whatever became of the Capture; rejects only when no browser is open or the
  // platform offers no launched browser.
  capture: (targetId: string, request: CaptureRequest) => Promise<LaunchedBrowserStatus>
  // The same for the extension in the browser, which needs what became of its own click. Refuses,
  // where `capture` rejects, when no browser is open.
  captureForCompanion: (
    targetId: string,
    request: CaptureRequest
  ) => Promise<LaunchedCaptureProgress>
  // What the capture shortcut does: capture the one tab that is visible and focused, or ask for
  // the tab picker.
  shortcutPressed: () => Promise<void>
  dispose: () => void
}

type AbortReason = 'session' | 'egress' | 'quit' | 'cancel'

interface Attempt {
  controller: AbortController
  abortReason: AbortReason | null
  summary: LaunchedBrowserSummary
  step: LaunchedBrowserStep
  // Set once the launch resolves, until the process exits.
  browser: LaunchedBrowser | null
  closing: Promise<void> | null
  notice: LaunchedBrowserNotice | undefined
  // Settles when the launch has resolved or failed.
  settled: Promise<void>
  captures: LaunchedCaptures | null
  companion: LaunchedCompanion | null
  shortcutRegistered: boolean
  // The rule the launch takes passive Captures by, or undefined when passive capture is off.
  passive: PassiveCaptureRule | undefined
  // The throwaway profile the launch runs on, or undefined under a Persona.
  profile?: SessionProfile
}

// A throwaway profile the running Capture Session keeps, with the browser it was made for and the
// Case that browser was launched into.
interface KeptProfile {
  executablePath: string
  caseId: string
  profile: SessionProfile
}

const BUSY: Readonly<Record<'starting' | 'open' | 'closing', string>> = {
  starting: 'still starting',
  open: 'already open',
  closing: 'still closing'
}

const CONNECTION_NAMES: Readonly<Record<BrowserConnection, string>> = {
  pipe: 'the default connection',
  port: 'port mode'
}

const PASSIVE_NAMES: Readonly<Record<PassiveCaptureRule | 'none', string>> = {
  none: 'nothing',
  'every-page': 'pages as they load',
  'selector-match': 'the pages a Selector matches'
}

// The launcher's code for a launch its signal cancelled.
const CANCELLED = 'BROWSER_LAUNCH_CANCELLED'

function codedError(message: string, code: string): Error {
  return Object.assign(new Error(message), { code })
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

// A counted hold per Persona, since two of one kind can overlap. Returns its release.
function hold(holds: Map<string, number>, personaId: string): () => void {
  holds.set(personaId, (holds.get(personaId) ?? 0) + 1)
  return () => {
    const left = (holds.get(personaId) ?? 1) - 1
    if (left > 0) holds.set(personaId, left)
    else holds.delete(personaId)
  }
}

function noticeOf(error: unknown): LaunchedBrowserNotice {
  const { code, message } = error as { code?: unknown; message?: unknown }
  return { code: String(code), message: String(message) }
}

function livePersona(personaId: string): LaunchedPersona | undefined {
  const persona = personaRepo.getPersona(personaId)
  return persona && { id: persona.id, label: persona.label }
}

export function createLaunchedBrowserService(
  deps: LaunchedBrowserServiceDeps
): LaunchedBrowserService {
  const {
    session,
    sessionDataPath,
    readSettings = getSettings,
    saveVersion = recordLaunchedBrowserVersion,
    launch = launchBrowser,
    prepareEgress = prepareEgressChecks,
    subscribeEgressChange = onEgressChange,
    emitStatus,
    readPersona = livePersona,
    profileHeld = (profileDir: string) => profileInUse(profileDir),
    removeProfile = removeSessionProfile,
    seed = (request: SeedingRequest) => seedPersonaProfile(request),
    log = logger,
    platform = process.platform,
    shortcut,
    emitPickTab
  } = deps
  const removal = { ...PROFILE_REMOVAL, ...deps.profileRemoval }
  const unavailable = platform === 'darwin' ? MACOS_UNAVAILABLE : undefined

  // Where no launch starts, the status never leaves this one.
  let current: LaunchedBrowserStatus = unavailable
    ? { state: 'none', launchUnavailable: unavailable }
    : { state: 'none' }
  let active: Attempt | null = null
  // Set by the first launch that opens a browser in a Capture Session; cleared when it ends. The
  // passive rule is set and cleared with the connection, and is undefined for a launch that named
  // none.
  let sessionConnection: BrowserConnection | null = null
  let sessionPassive: PassiveCaptureRule | undefined
  // The throwaway profiles of the running Capture Session, one per executable unless a browser
  // still held the last one. A launch adds its own once its browser has opened.
  let keptProfiles: KeptProfile[] = []
  // Each launch whose browser opened and has not exited. A browser that survived its kill stays
  // here after its launch gave up the slot.
  const running = new Set<Attempt>()
  // The latest route change passive capture reported in the Capture Session, and the Case it was
  // reported in; cleared when the session ends or moves to another Case.
  let routeChange: LaunchedRouteChange | undefined
  let routeChangeCaseId: string | null = null
  // The seeding run that holds the slot; an Egress change or a quit stops it.
  let seeding: { controller: AbortController; egressChanged: boolean } | null = null
  // Holds per Persona being deleted, or importing, counted because two deletions of one Persona
  // can overlap.
  const deleting = new Map<string, number>()
  const importing = new Map<string, number>()

  function setStatus(next: LaunchedBrowserStatus): void {
    current =
      next.state === 'none' && sessionConnection !== null
        ? { ...next, sessionConnection, ...(sessionPassive ? { sessionPassive } : {}) }
        : next
    emitStatus?.(current)
  }

  // Never rejects, and settles once the profile is gone or given up. The first try is made before
  // this returns. A profile that stays, because a browser holds it or its removal failed each time,
  // is left to the startup sweep.
  async function discardProfile(profile: SessionProfile): Promise<void> {
    for (let left = removal.tries - 1; ; left -= 1) {
      try {
        if (profileHeld(profile.profileDir)) {
          throw new Error('A browser still holds the throwaway profile.')
        }
        removeProfile(sessionDataPath, profile)
        return
      } catch (error) {
        if (left <= 0) {
          log.warn('launchedBrowser', 'launchedBrowser.profile_remove_failed', undefined, error)
          return
        }
      }
      await new Promise((resolve) => setTimeout(resolve, removal.pauseMs))
    }
  }

  // Once the attempt's browser is gone: a profile the running Capture Session keeps stays.
  async function discardUnkept({ profile }: Attempt): Promise<void> {
    if (profile && !keptProfiles.some((kept) => kept.profile === profile)) {
      await discardProfile(profile)
    }
  }

  // No later launch gets a kept profile, and each is removed: now, or, for one that the launch in
  // the slot or a running browser is on, once that launch has failed or that browser has exited.
  function forgetProfiles(): void {
    const forgotten = keptProfiles
    keptProfiles = []
    for (const { profile } of forgotten) {
      const inUse = [active, ...running].some((attempt) => attempt?.profile === profile)
      if (!inUse) void discardProfile(profile)
    }
  }

  // A fresh Capture Session holds nothing of an earlier one.
  function forgetSession(): void {
    sessionConnection = null
    sessionPassive = undefined
    routeChange = undefined
    routeChangeCaseId = null
    forgetProfiles()
  }

  // The first kept profile of this browser that no running browser of this service is on and that
  // does not read as held, or else a new one. On Windows no profile reads as held.
  function throwawayProfile({ executablePath, family }: LaunchableBrowser): SessionProfile {
    const free = keptProfiles.find(
      (kept) =>
        kept.executablePath === executablePath &&
        ![...running].some((attempt) => attempt.profile === kept.profile) &&
        !profileHeld(kept.profile.profileDir)
    )
    return free?.profile ?? createSessionProfile(sessionDataPath, family)
  }

  function runningCaseId(): string | null {
    const { sessionActive, activeCaseId } = session.snapshot()
    return sessionActive ? activeCaseId : null
  }

  // The summary with each tab's recording flags and the last Capture's progress.
  function summaryOf(attempt: Attempt): LaunchedBrowserSummary {
    const { summary, captures, companion, shortcutRegistered } = attempt
    const progress = captures?.progress()
    return {
      ...summary,
      tabs: captures ? captures.decorate(summary.tabs) : summary.tabs,
      ...(routeChange ? { routeChange } : {}),
      ...(progress ? { capture: progress } : {}),
      ...(companion?.missing() ? { extensionMissing: true as const } : {}),
      ...(unavailable ? { captureUnavailable: unavailable } : {}),
      ...(captures && !unavailable && summary.version !== null
        ? {
            shortcut: {
              accelerator: CAPTURE_SHORTCUT,
              state: shortcutRegistered ? ('unknown' as const) : ('failed' as const)
            }
          }
        : {})
    }
  }

  function show(attempt: Attempt, state: 'starting' | 'open' | 'closing'): void {
    if (active !== attempt) return
    const { step } = attempt
    const browser = summaryOf(attempt)
    setStatus(state === 'starting' ? { state, browser, step } : { state, browser })
  }

  function stopCaptures(attempt: Attempt): void {
    if (attempt.shortcutRegistered) {
      shortcut?.unregister(CAPTURE_SHORTCUT)
      attempt.shortcutRegistered = false
    }
    attempt.captures?.dispose()
    attempt.companion?.dispose()
  }

  function reach(attempt: Attempt, step: LaunchedBrowserStep): void {
    if (attempt.step === step) return
    attempt.step = step
    if (current.state === 'starting') show(attempt, 'starting')
  }

  // The attempt gives up the slot and the pin. `closed` keeps its summary for the panel.
  function release(attempt: Attempt, next: LaunchedBrowserStatus): void {
    if (active !== attempt) return
    stopCaptures(attempt)
    active = null
    session.unpinActiveCase()
    setStatus(next)
  }

  function abort(attempt: Attempt, reason: AbortReason): void {
    attempt.abortReason ??= reason
    attempt.controller.abort()
  }

  function failed(attempt: Attempt, error: unknown): unknown {
    release(attempt, { state: 'none' })
    const { abortReason, summary } = attempt
    if ((error as { code?: unknown } | null)?.code !== CANCELLED) {
      log.warn('launchedBrowser', 'launchedBrowser.launch_failed', undefined, error)
      return error
    }
    if (abortReason !== 'session' && abortReason !== 'egress') return error
    const what = abortReason === 'session' ? 'The Capture Session ended' : 'The Egress changed'
    return codedError(
      `${what} while ${summary.label} was starting, so Birdbrain stopped the launch.`,
      CANCELLED
    )
  }

  function onExit(attempt: Attempt): void {
    running.delete(attempt)
    void discardUnkept(attempt)
    attempt.browser = null
    // Closed by the Operator, or gone on its own: its Capture Session runs on, and so does its
    // route change line (ruling 2 of 2026-12-13).
    if (!attempt.closing) {
      const browser = { ...attempt.summary, tabs: [], ...(routeChange ? { routeChange } : {}) }
      release(attempt, { state: 'closed', browser })
    }
  }

  // Settles with the error a stop failed with, once logged, or undefined.
  function stopBrowser(browser: LaunchedBrowser): Promise<unknown> {
    return browser.stop().then(
      () => undefined,
      (error: unknown) => {
        log.error('launchedBrowser', 'launchedBrowser.stop_failed', undefined, error)
        return error
      }
    )
  }

  // Passive capture stops at once. A passive Capture past its cut finishes before the browser
  // closes, since its moment of Capture fell inside the Capture Session (#600), unless
  // `finishPassive` is false; one that has not reached its cut is dropped there.
  function closeBrowser(attempt: Attempt, finishPassive = true): Promise<void> {
    const { browser } = attempt
    if (attempt.closing || !browser) return attempt.closing ?? Promise.resolve()
    show(attempt, 'closing')
    const passiveStopped = attempt.captures?.stopPassive() ?? Promise.resolve()
    const closing = finishPassive ? passiveStopped : Promise.resolve()
    attempt.closing = closing
      .then(() => stopBrowser(browser))
      .then((error) => {
        if (error !== undefined) attempt.notice = noticeOf(error)
        const { notice } = attempt
        release(attempt, notice ? { state: 'none', notice } : { state: 'none' })
      })
    return attempt.closing
  }

  // Birdbrain ends the Capture Session, so the Operator is told why. The browser closes without
  // waiting for a passive Capture, whose traffic the Egress may no longer hold.
  function endSession(attempt: Attempt, notice: LaunchedBrowserNotice): void {
    attempt.notice ??= notice
    void closeBrowser(attempt, false)
    session.stop()
  }

  function sessionEnded(): void {
    forgetSession()
    if (current.state === 'closed') {
      setStatus({ state: 'none' })
      return
    }
    if (current.state === 'none' && current.sessionConnection !== undefined) {
      const { notice, launchUnavailable } = current
      setStatus({
        state: 'none',
        ...(notice ? { notice } : {}),
        ...(launchUnavailable ? { launchUnavailable } : {})
      })
    }
    const attempt = active
    if (!attempt) return
    if (attempt.browser) void closeBrowser(attempt)
    else abort(attempt, 'session')
  }

  // No throwaway profile carries sign-ins from one Egress to another (ruling of 2026-12-28).
  function egressChanged(): void {
    forgetProfiles()
    if (seeding) {
      seeding.egressChanged = true
      seeding.controller.abort()
    }
    const attempt = active
    if (!attempt || attempt.closing) return
    if (!attempt.browser) {
      abort(attempt, 'egress')
      return
    }
    log.info('launchedBrowser', 'launchedBrowser.egress_changed')
    endSession(attempt, {
      code: 'EGRESS_CHANGED',
      message:
        'The Egress changed, so Birdbrain ended the Capture Session and closed ' +
        `${attempt.summary.label}.`
    })
  }

  // The passive sink, also holding each route change the scheduler reports as not captured for
  // the panel's status, with the Case the browser launched into. The status reaches the pop-out,
  // which gets no capture activity.
  function notingRouteChanges(
    sink: PassiveCaptureSink,
    launchedCaseId: string,
    refresh: () => void
  ): PassiveCaptureSink {
    return {
      screenPassive: (caseId, url, committedUrl) => sink.screenPassive(caseId, url, committedUrl),
      admit: (request) => sink.admit(request),
      failedPassive: (url, error) => sink.failedPassive(url, error),
      skippedPassive: (url, skipReason) => {
        sink.skippedPassive(url, skipReason)
        if (skipReason !== PASSIVE_SKIP_REASONS.sameDocument) return
        routeChange = { url, earlier: routeChange ? routeChange.earlier + 1 : 0 }
        routeChangeCaseId = launchedCaseId
        refresh()
      }
    }
  }

  // Once no browser pins the Active Case, opening another Case moves the running Capture Session
  // there. The earlier Case's throwaway profiles go (ruling of 2026-12-28), and so does a route
  // change from it, from a closed browser's panel too.
  function sessionChanged(): void {
    const caseId = runningCaseId()
    if (caseId === null) return
    if (keptProfiles.some((kept) => kept.caseId !== caseId)) forgetProfiles()
    if (!routeChange || caseId === routeChangeCaseId) return
    routeChange = undefined
    routeChangeCaseId = null
    if (current.state !== 'closed') return
    const browser = { ...current.browser }
    delete browser.routeChange
    setStatus({ state: 'closed', browser })
  }

  async function startBrowser(
    attempt: Attempt,
    found: LaunchableBrowser,
    egress: EgressSetting
  ): Promise<LaunchedBrowserStatus> {
    const { label } = found
    const { caseId, persona } = attempt.summary
    const refresh = (): void => {
      if (current.state === 'starting' || current.state === 'open') show(attempt, current.state)
    }
    if (deps.companion) {
      attempt.companion = createLaunchedCompanion({
        extensionPath: deps.companion.extensionPath(),
        pairing: deps.companion.pair(),
        onChange: refresh,
        log
      })
    }
    if (deps.captures) {
      const { selectorCheck, passiveSink, ...captures } = deps.captures
      const { passive: rule } = attempt
      attempt.captures = createLaunchedCaptures({
        ...captures,
        ...(persona ? { persona } : {}),
        ...(attempt.companion ? { companion: attempt.companion } : {}),
        activeCaseId: () => session.snapshot().activeCaseId,
        // The check reads no page, and passive capture takes none, once the Capture Session has
        // stopped, while the browser closes.
        ...(selectorCheck ? { selectorCheck: { ...selectorCheck, caseId: runningCaseId } } : {}),
        ...(rule && passiveSink
          ? {
              passive: {
                rule,
                sink: notingRouteChanges(passiveSink, caseId, refresh),
                caseId: runningCaseId
              }
            }
          : {}),
        onChange: refresh,
        log
      })
    }
    const hooks: LaunchHooks = {
      onExtensionWarning: (extensionId) => {
        const { extensionWarnings } = attempt.summary
        attempt.summary = {
          ...attempt.summary,
          extensionWarnings: [...extensionWarnings, extensionId]
        }
        if (current.state === 'starting' || current.state === 'open') show(attempt, current.state)
      },
      onTargetSetupFailed: (_target, error) => {
        log.warn('launchedBrowser', 'launchedBrowser.target_setup_failed', undefined, error)
      },
      onTabsChanged: (tabs) => {
        attempt.summary = { ...attempt.summary, tabs }
        if (current.state === 'starting' || current.state === 'open') show(attempt, current.state)
      }
    }

    if (attempt.companion) hooks.onExtensionWorker = attempt.companion.onWorker

    let guard: EgressGuard
    let launched: LaunchedBrowser
    try {
      guard = await prepareEgress(egress, label)
      reach(attempt, 'browser')
      const { captures } = attempt
      if (captures) {
        captures.setEgress(guard.egress)
        const guardSession = guard.hooks.onRecordedSession
        hooks.onRecordedSession = (cdpSession, target, recording) => {
          guardSession?.(cdpSession, target, recording)
          captures.onRecordedSession(cdpSession, target, recording)
        }
      }
      const { checkFirstTab } = guard.hooks
      const firstTab: LaunchHooks = checkFirstTab
        ? {
            checkFirstTab: (tab) => {
              reach(attempt, 'first-tab')
              return checkFirstTab(tab)
            }
          }
        : {}
      if (!persona) attempt.profile = throwawayProfile(found)
      launched = await launch({
        browser: found,
        egress: guard.egress,
        connection: attempt.summary.connection,
        sessionDataPath,
        ...(persona ? { personaId: persona.id } : {}),
        ...(attempt.profile ? { sessionProfile: attempt.profile } : {}),
        signal: attempt.controller.signal,
        hooks: { ...guard.hooks, ...hooks, ...firstTab }
      })
    } catch (error) {
      // The slot and the pin go first. The Operator does not wait for them, and a Capture Session
      // that ends during the wait finds no launch on a kept profile, so it removes that profile.
      const failure = failed(attempt, error)
      // Before the launch fails, so that a refused browser leaves no profile behind it.
      await discardUnkept(attempt)
      throw failure
    }
    attempt.browser = launched
    running.add(attempt)
    void launched.exited.then(() => onExit(attempt))

    // The pin holds the Case against everything but its deletion. A cancel can also land after
    // the launcher's last look at its signal.
    const deleted = session.snapshot().activeCaseId !== caseId
    if (deleted || attempt.abortReason !== null) {
      attempt.closing = stopBrowser(launched).then(() => {})
      await attempt.closing
      throw failed(
        attempt,
        deleted
          ? codedError(
              `The Active Case was deleted while ${label} was starting, so Birdbrain closed ` +
                'the browser.',
              'ACTIVE_CASE_DELETED'
            )
          : codedError('The launch was cancelled.', CANCELLED)
      )
    }

    if (!session.snapshot().sessionActive) session.start()
    sessionConnection = launched.connection
    sessionPassive = attempt.passive
    const { profile } = attempt
    if (profile && !keptProfiles.some((kept) => kept.profile === profile)) {
      keptProfiles.push({ executablePath: found.executablePath, caseId, profile })
    }
    const { version } = launched.identity
    attempt.summary = {
      ...attempt.summary,
      version,
      sessionStartedAt: session.snapshot().startedAt
    }
    try {
      saveVersion(found.executablePath, version)
    } catch (error) {
      log.warn('launchedBrowser', 'launchedBrowser.version_save_failed', undefined, error)
    }
    if (attempt.captures) {
      attempt.captures.attach(
        launched.client,
        launched.identity,
        launched.firstTab,
        launched.connection
      )
      if (!unavailable && shortcut) {
        let registered = false
        try {
          registered = shortcut.register(CAPTURE_SHORTCUT, () => void shortcutPressed())
        } catch (error) {
          log.warn('launchedBrowser', 'launchedBrowser.shortcut_failed', undefined, error)
        }
        attempt.shortcutRegistered = registered
      }
    }
    guard.enforce(launched, (error) => {
      const unwatched = (error as { code?: unknown }).code === 'EGRESS_UNWATCHED'
      log.warn(
        'launchedBrowser',
        unwatched ? 'launchedBrowser.target_unwatched' : 'launchedBrowser.egress_bypass',
        undefined,
        error
      )
      endSession(
        attempt,
        unwatched
          ? {
              code: 'EGRESS_UNWATCHED',
              message:
                `Birdbrain could not watch the responses of a tab in ${label}, so it ended ` +
                'the Capture Session and closed the browser.'
            }
          : {
              code: 'EGRESS_BYPASS',
              message:
                `A response in ${label} did not come from an address and port Birdbrain found ` +
                'for the Egress proxy, so Birdbrain ended the Capture Session and closed the ' +
                'browser.'
            }
      )
    })
    show(attempt, 'open')
    // The browser is usable while the extension loads. A Capture waits for it.
    void attempt.companion?.start(launched.client)
    return current
  }

  // Read in the same turn as the attempt takes the slot. A Persona's deletion checks the slot
  // (`launchedPersona`) and takes its hold in one turn, so either it refuses or this launch does.
  function personaFor(found: LaunchableBrowser, personaId: string): LaunchedPersona {
    if (deleting.has(personaId)) {
      throw codedError(
        'That Persona is being deleted. Choose another Persona, or none.',
        'PERSONA_NOT_FOUND'
      )
    }
    if (importing.has(personaId)) {
      throw codedError(
        'Birdbrain is importing cookies for that Persona. Launch again once the import ends.',
        'PERSONA_IMPORTING'
      )
    }
    const persona = readPersona(personaId)
    if (!persona) {
      throw codedError(
        'That Persona was deleted. Choose another Persona, or none.',
        'PERSONA_NOT_FOUND'
      )
    }
    // A launch on a profile another browser holds exits without answering (probe spike, P14).
    if (profileHeld(personaProfileDir(sessionDataPath, persona.id, found.family))) {
      throw codedError(
        `${persona.label}'s browser profile looks to be in use by a ${found.label} from an ` +
          'earlier launch. Close it if it is open, then launch again.',
        'PERSONA_PROFILE_IN_USE'
      )
    }
    return persona
  }

  async function launchOne(
    found: LaunchableBrowser,
    { connection, personaId, passive }: LaunchedBrowserLaunchOptions = { connection: 'pipe' }
  ): Promise<LaunchedBrowserStatus> {
    if (unavailable) throw codedError(unavailable, 'LAUNCHED_BROWSER_UNAVAILABLE')
    // A passive rule with nothing to take it by is refused, never run as off: `selector-match`
    // waits on the live Selector check.
    const { passiveSink, selectorCheck } = deps.captures ?? {}
    if (passive && (!passiveSink || (passive === 'selector-match' && !selectorCheck))) {
      throw codedError(
        'Passive capture is not available in this build.',
        'PASSIVE_CAPTURE_UNAVAILABLE'
      )
    }
    if (current.state === 'starting' || current.state === 'open' || current.state === 'closing') {
      throw codedError(
        `Birdbrain runs one launched browser at a time, and ${current.browser.label} is ` +
          `${BUSY[current.state]}.`,
        'BROWSER_ALREADY_RUNNING'
      )
    }
    if (seeding) {
      throw codedError(
        "Birdbrain is filling a Persona's browser profiles from a cookie import. Launch again " +
          'once the import ends.',
        'BROWSER_SEEDING'
      )
    }
    if (!session.snapshot().sessionActive) forgetSession()
    if (sessionConnection !== null && connection !== sessionConnection) {
      const held = CONNECTION_NAMES[sessionConnection]
      throw codedError(
        `This Capture Session uses ${held}, so a browser that joins it must use ${held} too. ` +
          'Stop the Capture Session to change the connection.',
        'BROWSER_CONNECTION_MISMATCH'
      )
    }
    if (sessionConnection !== null && passive !== sessionPassive) {
      const held = PASSIVE_NAMES[sessionPassive ?? 'none']
      throw codedError(
        `This Capture Session captures ${held} without a click, so a browser that joins it must ` +
          'do the same. Stop the Capture Session to change what it captures without a click.',
        'PASSIVE_RULE_MISMATCH'
      )
    }
    // Read the way the Capture Lifecycle's operator gate reads it (trimmedOperatorName).
    const { operatorName, egress } = readSettings()
    if (!(operatorName?.trim() ?? '')) {
      throw codedError(NO_OPERATOR_NAME, 'NO_OPERATOR_NAME')
    }
    const { activeCaseId: caseId } = session.snapshot()
    if (!caseId) {
      throw codedError(
        'No active case selected. Open a Case before launching a browser.',
        'NO_ACTIVE_CASE'
      )
    }
    const persona = personaId === undefined ? undefined : personaFor(found, personaId)

    let settle: () => void = () => {}
    const attempt: Attempt = {
      controller: new AbortController(),
      abortReason: null,
      summary: {
        family: found.family,
        label: found.label,
        caseId,
        connection,
        ...(persona ? { persona } : {}),
        ...(passive ? { passive } : {}),
        version: null,
        extensionWarnings: [],
        sessionStartedAt: null,
        tabs: []
      },
      step: egress.kind === 'direct' ? 'browser' : 'proxy',
      browser: null,
      closing: null,
      notice: undefined,
      captures: null,
      companion: null,
      shortcutRegistered: false,
      passive,
      settled: new Promise<void>((resolve) => {
        settle = resolve
      })
    }
    active = attempt
    session.pinActiveCase()
    show(attempt, 'starting')
    try {
      return await startBrowser(attempt, found, egress)
    } finally {
      settle()
    }
  }

  async function seedProfiles(
    personaId: string,
    browsers: readonly LaunchableBrowser[],
    cookies: readonly ImportedCookie[]
  ): Promise<PersonaProfilesResult> {
    if (unavailable) return { state: 'not-seeded', reason: 'not-started', message: unavailable }
    if (browsers.length === 0) return { state: 'not-seeded', reason: 'no-browser' }
    if (active) return { state: 'not-seeded', reason: 'browser-running' }
    if (seeding) {
      return {
        state: 'not-seeded',
        reason: 'not-started',
        message:
          "Birdbrain was filling another Persona's browser profiles. Import again once that " +
          'import ends.'
      }
    }
    const run = { controller: new AbortController(), egressChanged: false }
    seeding = run
    try {
      const personaLabel = readPersona(personaId)?.label ?? 'The Persona'
      const { signal } = run.controller
      const stopped = (): string =>
        run.egressChanged
          ? 'The Egress changed while Birdbrain filled browser profiles, so it stopped.'
          : 'Birdbrain stopped filling browser profiles.'
      const stores: PersonaProfileStore[] = []
      for (const browser of browsers) {
        const { family, label } = browser
        if (signal.aborted) {
          stores.push({ family, label, state: 'failed', message: stopped() })
          continue
        }
        // A seeding launch follows the Egress and fails closed, as every launch does (ADR-0034),
        // so the check runs before each browser: the proxy can stop between two.
        let egress: KnownEgress
        try {
          egress = (await prepareEgress(readSettings().egress, label)).egress
        } catch (error) {
          log.warn('launchedBrowser', 'launchedBrowser.launch_failed', undefined, error)
          const message = messageOf(error)
          if (stores.length === 0) return { state: 'not-seeded', reason: 'not-started', message }
          for (const rest of browsers.slice(stores.length)) {
            stores.push({ family: rest.family, label: rest.label, state: 'failed', message })
          }
          break
        }
        // A launch on a profile another browser holds exits without answering (P14).
        if (profileHeld(personaProfileDir(sessionDataPath, personaId, family))) {
          stores.push({
            family,
            label,
            state: 'failed',
            message:
              `${personaLabel}'s browser profile looks to be in use by a ${label} from an ` +
              'earlier launch. Close it if it is open, then import again.'
          })
          continue
        }
        try {
          const { accepted, rejected } = await seed({
            browser,
            egress,
            sessionDataPath,
            personaId,
            cookies,
            signal
          })
          stores.push({ family, label, state: 'seeded', accepted, rejected })
        } catch (error) {
          log.warn('launchedBrowser', 'launchedBrowser.launch_failed', undefined, error)
          const message = signal.aborted ? stopped() : messageOf(error)
          stores.push({ family, label, state: 'failed', message })
        }
      }
      return { state: 'seeded', stores }
    } finally {
      seeding = null
    }
  }

  async function captureTabOf(
    targetId: string,
    request: CaptureRequest
  ): Promise<LaunchedBrowserStatus> {
    const attempt = active
    if (unavailable) {
      throw codedError(unavailable, 'LAUNCHED_CAPTURE_UNAVAILABLE')
    }
    if (!attempt || current.state !== 'open' || !attempt.captures) {
      throw codedError('No launched browser is open.', 'BROWSER_NOT_OPEN')
    }
    await attempt.captures.capture(targetId, request)
    return current
  }

  async function captureForCompanion(
    targetId: string,
    request: CaptureRequest
  ): Promise<LaunchedCaptureProgress> {
    const captures = current.state === 'open' && !unavailable ? active?.captures : null
    if (!captures) return { state: 'refused', targetId, message: 'No launched browser is open.' }
    return captures.capture(targetId, request)
  }

  async function shortcutPressed(): Promise<void> {
    const attempt = active
    if (!attempt?.captures || current.state !== 'open' || unavailable) return
    const choice = pickShortcutTab(await attempt.captures.focusStates())
    if ('pick' in choice) {
      emitPickTab?.()
      return
    }
    await attempt.captures.capture(choice.capture, { scrollToLoad: false })
  }

  const unsubscribe = subscribeEgressChange(egressChanged)

  return {
    status: () => current,
    launch: launchOne,
    launchedPersona: () => active?.summary.persona,
    holdForDeletion: (personaId) => hold(deleting, personaId),
    holdForImport: (personaId) => hold(importing, personaId),
    seedPersonaProfiles: seedProfiles,
    endCaptureSession: async () => {
      const attempt = active
      session.stop()
      sessionEnded()
      if (attempt) await (attempt.closing ?? attempt.settled)
    },
    cancelLaunch: () => {
      const attempt = active
      if (attempt && !attempt.browser) abort(attempt, 'cancel')
    },
    sessionEnded,
    sessionChanged,
    capture: captureTabOf,
    captureForCompanion,
    shortcutPressed,
    killForQuit: () => {
      seeding?.controller.abort()
      const attempt = active
      if (attempt?.browser) attempt.browser.kill()
      else if (attempt) abort(attempt, 'quit')
    },
    dispose: unsubscribe
  }
}
