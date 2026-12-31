import { randomUUID } from 'crypto'
import { NO_OPERATOR_NAME } from '@shared/constants'
import type {
  BrowserConnection,
  KnownEgress,
  LaunchedBrowserTab,
  LaunchedCaptureProgress,
  LaunchedTabRefusal,
  Persona
} from '@shared/types'
import type {
  AdmissionOutcome,
  AdmissionRefusal,
  LaunchedAdmissionRequest
} from '@main/services/captureLifecycle'
import { captureEgressOf } from '@main/services/egress'
import type { Logger } from '@main/services/logger'
import type { LaunchedCompanion } from '@main/services/launchedBrowser/companion'
import type { CdpClient, CdpSession } from '@main/services/launchedBrowser/cdpClient'
import type { TargetInfo } from '@main/services/launchedBrowser/commands'
import type { BrowserIdentity } from '@main/services/launchedBrowser/identify'
import type { FirstTab, RecordedSession } from '@main/services/launchedBrowser/launcher'
import {
  CaptureAbandoned,
  captureTab,
  TabNotInFront,
  type TabCaptureArtifacts,
  type TabCaptureInput
} from '@main/services/launchedBrowser/captureTab'
import {
  createSelectorChecks,
  type CheckableTab,
  type SelectorCheckDeps
} from '@main/services/launchedBrowser/selectorCheck'
import {
  createPassiveScheduler,
  PASSIVE_SKIP_REASONS,
  type PassiveScheduler,
  type PassiveSchedulerOptions,
  type PassiveTake
} from '@main/services/launchedBrowser/passiveCapture'
import {
  createTabRecording,
  TAB_RECORDING_BUDGET,
  type TabRecording
} from '@main/services/launchedBrowser/tabRecording'
import type { TabFocusState } from '@main/services/launchedBrowser/tabPicking'

// Clicked Captures in one launched browser (#1832): a recording per tab from the moment it
// attaches, the flags the panel shows for each tab, and the Capture itself, which goes through
// the Capture Lifecycle's launched route. One Capture runs at a time. Each recorded tab's page is
// also checked against the Active Case's Selectors once it loads (#2423), for the panel and for
// passive capture, which takes pages under the launch's passive rule (#600, passiveCapture.ts).

// What the engine needs of the Capture Lifecycle.
export interface LaunchedCaptureSink {
  screenLaunched: (caseId: string, url: string, committedUrl?: string) => AdmissionRefusal | null
  admit: (request: LaunchedAdmissionRequest) => Promise<AdmissionOutcome>
  // The activity feed's event for a Capture the engine abandoned.
  abandonedLaunched: (url: string) => void
}

export interface LaunchedCapturesDeps {
  sink: LaunchedCaptureSink
  // The Capture Session's Active Case at the moment of the trigger.
  activeCaseId: () => string | null
  // The Persona the browser was launched under, which every Capture taken in it carries.
  persona?: Pick<Persona, 'id' | 'label'>
  birdbrainVersion: string
  // How the panel writes the stored Capture's Exhibit Number.
  citationOf: (captureId: string, exhibitNumber: number | undefined) => string
  onChange: () => void
  log: Pick<Logger, 'warn'>
  // The known-answer suite and the unit tests pass their own.
  capture?: (input: TabCaptureInput) => Promise<TabCaptureArtifacts>
  timings?: TabCaptureInput['timings']
  // Birdbrain's extension in this browser (#2951). Every Capture has it clear its highlights, bar and
  // messages off the page first, and put the highlights back once the page has been read.
  companion?: Pick<LaunchedCompanion, 'clearPage' | 'releasePage' | 'loaded'>
  // The live Selector check. Without it no page is read for one.
  selectorCheck?: SelectorCheckDeps
  // Passive capture under the launch's rule. Without it, or under `selector-match` without the
  // live check, the engine takes no page unclicked.
  passive?: Omit<PassiveSchedulerOptions, 'tab' | 'claim' | 'release' | 'take' | 'log'>
}

interface TabState {
  // Null for a tab the engine does not record: one outside the default browser context, one whose
  // context the browser did not name, and every tab when it did not name the first tab's.
  recording: TabRecording | null
  session: CdpSession
  browserContextId: string | undefined
  openerId: string | undefined
}

type RecordedTab = TabState & { recording: TabRecording }

// The browser every Capture in it is taken from, once it has attached and its Egress is known.
interface Attached {
  identity: BrowserIdentity
  connection: BrowserConnection
  egress: KnownEgress
}

export interface CaptureRequest {
  scrollToLoad: boolean
}

export interface LaunchedCaptures {
  // The Egress the browser launched with, fixed for its life, once its proxy check passed.
  setEgress: (egress: KnownEgress) => void
  // The launcher's hook for each recorded session, composed with the Egress guard's.
  onRecordedSession: (session: CdpSession, target: TargetInfo, recorded: RecordedSession) => void
  // Once the launch has resolved: the browser's identity, its connection and its first tab.
  attach: (
    client: CdpClient,
    identity: BrowserIdentity,
    firstTab: FirstTab,
    connection: BrowserConnection
  ) => void
  // The panel's tab list, with each tab's flags.
  decorate: (tabs: readonly LaunchedBrowserTab[]) => LaunchedBrowserTab[]
  progress: () => LaunchedCaptureProgress | undefined
  capture: (targetId: string, request: CaptureRequest) => Promise<LaunchedCaptureProgress>
  // Visibility and focus of each tab that could be captured, for the shortcut.
  focusStates: () => Promise<TabFocusState[]>
  // Passive capture's `stop` (`PassiveScheduler.stop`). Settles at once without passive capture.
  stopPassive: () => Promise<void>
  dispose: () => void
}

// The `warcinfo` statement of the connection actually used. The pipe's is unchanged since the
// first launched Capture, so existing known answers hold.
const TRANSPORTS: Readonly<Record<BrowserConnection, string>> = {
  pipe:
    'Birdbrain launched this browser and recorded it over the Chrome DevTools Protocol on ' +
    '--remote-debugging-pipe.',
  port:
    'Birdbrain launched this browser and recorded it over the Chrome DevTools Protocol on ' +
    '--remote-debugging-port, a port on the loopback address that other programs on this ' +
    'computer could also connect to.'
}
const HTTP_CACHE =
  "The browser's HTTP cache was disabled with Network.setCacheDisabled on every recorded target " +
  'for the whole Capture Session. A service worker can still answer from its own storage.'
const REQUEST_BODIES =
  'Request bodies are not recorded (ADR-0051). A request record holds no body, even where its ' +
  'headers declare one; the inventory counts the withheld bodies.'

const EXTENSION =
  "Birdbrain's own extension was loaded in this browser. It is asked to take its Selector " +
  'highlights, selection bar and messages off the page before each Capture. Birdbrain found none ' +
  'of them on the page right before the first artifact, or after the last read of the page.'

const REFUSAL_MESSAGES: Readonly<Record<LaunchedTabRefusal, string>> = {
  private: 'Private windows are not captured.',
  'not-http': 'http and https pages only',
  crashed: 'This tab crashed. Reload it in the browser, then capture.'
}

function isHttp(url: string | undefined): boolean {
  return url !== undefined && /^https?:\/\//i.test(url)
}

function refusalMessage(refusal: AdmissionRefusal): string {
  switch (refusal.kind) {
    case 'excluded':
      return `Ignored by your rule ${refusal.pattern}`
    case 'operator_name_required':
      return NO_OPERATOR_NAME
    case 'case_not_found':
    case 'missing_case_id':
      return 'The Active Case no longer exists.'
    case 'case_archived':
      return 'The Active Case is archived.'
    case 'failed':
      return `Could not be stored: ${refusal.error instanceof Error ? refusal.error.message : String(refusal.error)}`
    default:
      return ''
  }
}

function refusedBy(targetId: string, refusal: AdmissionRefusal): LaunchedCaptureProgress {
  return {
    state: 'refused',
    targetId,
    message: refusalMessage(refusal),
    ...(refusal.kind === 'excluded' ? { excluded: true as const } : {})
  }
}

export function createLaunchedCaptures(deps: LaunchedCapturesDeps): LaunchedCaptures {
  const { sink, onChange, log, capture: take = captureTab } = deps
  const tabs = new Map<string, TabState>()
  let client: CdpClient | null = null
  let identity: BrowserIdentity | null = null
  let connection: BrowserConnection | null = null
  let launchedEgress: KnownEgress | null = null
  let defaultContextId: string | undefined
  let firstTabSeen = false
  // Pages attached before the first tab, held unrecorded until the default context is known. The
  // launcher holds them paused until its checks pass, so they have loaded nothing yet.
  const unclassified: Array<{ session: CdpSession; target: TargetInfo; setup: Promise<unknown> }> =
    []
  let progress: LaunchedCaptureProgress | undefined
  // The engine's one Capture slot, which clicked and passive Captures share.
  let running = false
  const freed: Array<() => void> = []
  const unsubscribes: Array<() => void> = []
  // Under `selector-match` a page waits for the live check, so without one there is none.
  const passive: PassiveScheduler | null =
    deps.passive && (deps.passive.rule === 'every-page' || deps.selectorCheck)
      ? createPassiveScheduler({
          ...deps.passive,
          tab: checkable,
          claim,
          release: free,
          take: takePassive,
          log
        })
      : null
  const checks = deps.selectorCheck
    ? createSelectorChecks({
        ...deps.selectorCheck,
        tab: checkable,
        onChange,
        log,
        ...(passive ? { onSettled: passive.settled } : {})
      })
    : null

  function setProgress(next: LaunchedCaptureProgress): LaunchedCaptureProgress {
    progress = next
    onChange()
    return next
  }

  function free(): void {
    running = false
    for (const resolve of freed.splice(0)) resolve()
  }

  // Waits for the slot and takes it, with nothing awaited between finding it free and taking it,
  // so a click in between cannot take it too.
  async function claim(): Promise<void> {
    while (running) await new Promise<void>((resolve) => freed.push(resolve))
    running = true
  }

  // Spec, "Tabs, windows, and browser contexts": a tab in another context is never recorded.
  function addTab(session: CdpSession, target: TargetInfo, setup: Promise<unknown>): void {
    const { targetId, browserContextId, openerId } = target
    const inDefault =
      firstTabSeen && defaultContextId !== undefined && browserContextId === defaultContextId
    const recording = inDefault
      ? createTabRecording({
          tabId: targetId,
          onChange: () => {
            onChange()
            // Before the check, so a page is waiting when the check its commit queues ends.
            passive?.changed(targetId)
            checks?.changed(targetId)
          },
          onSameDocument: (url) => passive?.sameDocument(targetId, url)
        })
      : null
    tabs.set(targetId, { recording, session, browserContextId, openerId })
    recording?.addSession(session, 'page', setup)
  }

  function onRecordedSession(
    session: CdpSession,
    target: TargetInfo,
    { tabId, setup, firstTab }: RecordedSession
  ): void {
    if (target.type === 'page' && target.targetId === tabId) {
      if (firstTab) {
        firstTabSeen = true
        defaultContextId = target.browserContextId
        addTab(session, target, setup)
        for (const held of unclassified.splice(0)) addTab(held.session, held.target, held.setup)
        return
      }
      if (!firstTabSeen) unclassified.push({ session, target, setup })
      addTab(session, target, setup)
      return
    }
    tabs.get(tabId)?.recording?.addSession(session, target.type, setup)
  }

  function refusalOf(targetId: string): LaunchedTabRefusal | undefined {
    const tab = tabs.get(targetId)
    if (!tab) return undefined
    if (!tab.recording) return 'private'
    if (tab.recording.isCrashed()) return 'crashed'
    if (!isHttp(tab.recording.committedUrl())) return 'not-http'
    return undefined
  }

  // A tab the live Selector check may read: one the engine records and does not refuse.
  function checkable(targetId: string): CheckableTab | undefined {
    const tab = tabs.get(targetId)
    if (!tab?.recording || refusalOf(targetId)) return undefined
    return { session: tab.session, recording: tab.recording }
  }

  function decorate(list: readonly LaunchedBrowserTab[]): LaunchedBrowserTab[] {
    return list.map((tab) => {
      const state = tabs.get(tab.targetId)
      if (!state) return tab
      const refusal = refusalOf(tab.targetId)
      const matchesNow = checks?.matchesNow(tab.targetId)
      return {
        ...tab,
        firstRequest: state.recording?.fromFirstRequest() ?? false,
        ...(refusal ? { refusal } : {}),
        ...(matchesNow ? { matchesNow } : {}),
        ...(checks?.notChecked(tab.targetId) ? { notChecked: true } : {})
      }
    })
  }

  async function captureOne(
    targetId: string,
    { scrollToLoad }: CaptureRequest
  ): Promise<LaunchedCaptureProgress> {
    const tab = tabs.get(targetId)
    if (!tab || !client || !identity || !connection || !launchedEgress) {
      return setProgress({ state: 'refused', targetId, message: 'That tab has closed.' })
    }
    if (running) {
      return {
        state: 'refused',
        targetId,
        message: 'A Capture is already running. Wait for it to finish.'
      }
    }
    const refusal = refusalOf(targetId)
    if (refusal || !tab.recording)
      return setProgress({
        state: 'refused',
        targetId,
        message: REFUSAL_MESSAGES[refusal ?? 'private']
      })
    const caseId = deps.activeCaseId()
    if (!caseId) {
      return setProgress({ state: 'refused', targetId, message: 'No Active Case.' })
    }
    const url = tab.recording.pageUrl() ?? ''
    const screened = sink.screenLaunched(caseId, url, tab.recording.committedUrl())
    if (screened) return setProgress(refusedBy(targetId, screened))

    running = true
    const facts: Attached = { identity, connection, egress: launchedEgress }
    const recorded = { ...tab, recording: tab.recording }
    const captureId = randomUUID()
    try {
      setProgress({ state: 'capturing', targetId, title: url })
      const artifacts = await takeClean(
        sequenceInput(facts, targetId, recorded, captureId, { scrollToLoad })
      )
      const outcome = await sink.admit({
        route: 'launched',
        caseId,
        ...admissionOf(facts, captureId, artifacts),
        ...(artifacts.scrollToLoad ? { scrollToLoad: artifacts.scrollToLoad } : {}),
        ...(artifacts.pdf ? { pdf: artifacts.pdf } : {})
      })
      if (!outcome.ok) return setProgress(refusedBy(targetId, outcome.refusal))
      // Logged once admission stored the Capture, which is what the log's label says.
      for (const error of artifacts.errors) {
        log.warn('launchedBrowser', 'launchedBrowser.capture_part_failed', undefined, error)
      }
      const { capture } = outcome
      return setProgress({
        state: 'captured',
        targetId,
        captureId: capture.id,
        citation: deps.citationOf(capture.id, capture.exhibitNumber)
      })
    } catch (error) {
      if (error instanceof CaptureAbandoned) {
        sink.abandonedLaunched(url)
        return setProgress({ state: 'abandoned', targetId })
      }
      if (error instanceof TabNotInFront) {
        return setProgress({ state: 'refused', targetId, message: error.message })
      }
      log.warn('launchedBrowser', 'launchedBrowser.capture_failed', undefined, error)
      const message = error instanceof Error ? error.message : String(error)
      return setProgress({ state: 'failed', targetId, message })
    } finally {
      free()
    }
  }

  // The Capture sequence, with the extension's own drawings off the page for as long as it reads it.
  async function takeClean(input: TabCaptureInput): Promise<TabCaptureArtifacts> {
    const { companion } = deps
    if (!companion) return take(input)
    try {
      await companion.clearPage(input.tabId)
      const { writer } = input
      const warcinfo = companion.loaded()
        ? { ...writer.warcinfo, 'browser-extension': EXTENSION }
        : writer.warcinfo
      // Checked without the extension too: one the Operator took out leaves what it drew behind.
      return await take({ ...input, checkBirdbrainUi: true, writer: { ...writer, warcinfo } })
    } finally {
      companion.releasePage(input.tabId)
    }
  }

  // What the Capture sequence takes a clicked or a passive Capture of the tab with.
  function sequenceInput(
    { identity: { product, version, family, userAgent }, connection: via, egress }: Attached,
    targetId: string,
    { session, recording, openerId }: RecordedTab,
    captureId: string,
    mode: Pick<TabCaptureInput, 'scrollToLoad' | 'passive' | 'atCut'>
  ): TabCaptureInput {
    return {
      session,
      recording,
      tabId: targetId,
      ...mode,
      captureId,
      recordingBudget: TAB_RECORDING_BUDGET,
      timings: deps.timings,
      writer: {
        birdbrainVersion: deps.birdbrainVersion,
        browserVersion: `${product}/${version}`,
        userAgent,
        egress: egress.kind,
        warcinfo: {
          transport: TRANSPORTS[via],
          'http-cache': HTTP_CACHE,
          'request-bodies': REQUEST_BODIES,
          'browser-family': family,
          'tab-target-id': targetId,
          ...(openerId ? { 'tab-opener-target-id': openerId } : {})
        }
      }
    }
  }

  // What admission takes from a clicked or a passive Capture's artifacts alike.
  function admissionOf(
    {
      identity: { product, version, family, userAgent },
      connection: via,
      egress: launched
    }: Attached,
    captureId: string,
    artifacts: TabCaptureArtifacts
  ): PassiveTake['admission'] {
    const egress = captureEgressOf(launched)
    return {
      url: artifacts.url,
      ...(artifacts.committedUrl ? { committedUrl: artifacts.committedUrl } : {}),
      title: artifacts.title,
      timestamp: artifacts.capturedAt,
      captureId,
      mhtml: artifacts.mhtml,
      screenshot: artifacts.screenshot,
      textContent: artifacts.text,
      httpStatus: artifacts.httpStatus,
      userAgent,
      browser: { product, version, family, connection: via },
      ...(deps.persona ? { persona: deps.persona } : {}),
      ...(egress ? { egress } : {}),
      inventory: artifacts.inventory,
      ...(artifacts.transactionRecord ? { transactionRecord: artifacts.transactionRecord } : {}),
      ...(artifacts.boundTls ? { boundTls: artifacts.boundTls } : {}),
      ...(artifacts.boundTlsAbsent ? { boundTlsAbsent: artifacts.boundTlsAbsent } : {})
    }
  }

  // A passive Capture of the tab, in the Capture slot the scheduler claimed, which it frees once
  // the sequence ends. The scheduler hands the admission to the passive route itself.
  async function takePassive(
    targetId: string,
    atCut: TabCaptureInput['atCut']
  ): Promise<PassiveTake> {
    try {
      const tab = tabs.get(targetId)
      if (!tab?.recording || !identity || !connection || !launchedEgress) {
        throw new Error('That tab has closed.')
      }
      const facts: Attached = { identity, connection, egress: launchedEgress }
      const captureId = randomUUID()
      const recorded = { ...tab, recording: tab.recording }
      const mode = { scrollToLoad: false, passive: true, atCut }
      const artifacts = await takeClean(sequenceInput(facts, targetId, recorded, captureId, mode))
      return { artifacts, admission: admissionOf(facts, captureId, artifacts) }
    } finally {
      free()
    }
  }

  async function focusOf(targetId: string, { session }: TabState): Promise<TabFocusState> {
    try {
      const { executionContextId } = await session.send('Page.createIsolatedWorld', {
        frameId: targetId,
        worldName: 'birdbrain-shortcut'
      })
      const { result } = await session.send('Runtime.evaluate', {
        expression:
          '({ visible: document.visibilityState === "visible", focused: document.hasFocus() })',
        contextId: executionContextId,
        returnByValue: true
      })
      const value = (result.value ?? {}) as { visible?: unknown; focused?: unknown }
      return { targetId, visible: value.visible === true, focused: value.focused === true }
    } catch {
      return { targetId, visible: false, focused: false }
    }
  }

  return {
    setEgress: (egress) => {
      launchedEgress = egress
    },
    onRecordedSession,
    // The default context comes from the first tab's session, before the launch resolves.
    attach: (connected, browserIdentity, _firstTab, browserConnection) => {
      client = connected
      identity = browserIdentity
      connection = browserConnection
      unsubscribes.push(
        connected.on('Target.targetCrashed', ({ targetId }) =>
          tabs.get(targetId)?.recording?.crashed()
        ),
        connected.on('Target.targetDestroyed', ({ targetId }) => {
          const tab = tabs.get(targetId)
          if (!tab) return
          tab.recording?.discard()
          tabs.delete(targetId)
          checks?.closed(targetId)
          passive?.closed(targetId)
        })
      )
      onChange()
    },
    decorate,
    progress: () => progress,
    capture: captureOne,
    focusStates: async () => {
      const candidates = [...tabs.entries()].filter(([targetId]) => !refusalOf(targetId))
      return Promise.all(candidates.map(([targetId, tab]) => focusOf(targetId, tab)))
    },
    stopPassive: () => passive?.stop() ?? Promise.resolve(),
    dispose: () => {
      // A page still waiting goes with the browser, unless the Capture Session's stop dropped it.
      void passive?.stop(PASSIVE_SKIP_REASONS.browserClosed)
      checks?.dispose()
      for (const unsubscribe of unsubscribes.splice(0)) unsubscribe()
      for (const { recording } of tabs.values()) recording?.discard()
      tabs.clear()
    }
  }
}
