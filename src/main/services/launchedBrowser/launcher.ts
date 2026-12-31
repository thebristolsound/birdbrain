import { spawn as nodeSpawn, type SpawnOptions } from 'child_process'
import { createServer } from 'net'
import type { Readable, Writable } from 'stream'
import {
  COMPANION_EXTENSION_ID,
  TRANSACTION_RECORD_RESOURCE_BYTES,
  TRANSACTION_RECORD_TOTAL_BYTES
} from '@shared/constants'
import type {
  BrowserConnection,
  BrowserFamily,
  KnownEgress,
  LaunchedBrowserTab
} from '@shared/types'
import {
  connectCdpSocket,
  createCdpClient,
  DEFAULT_COMMAND_TIMEOUT_MS,
  type CdpClient,
  type CdpSession
} from '@main/services/launchedBrowser/cdpClient'
import type { CdpEventMap, CdpResult, TargetInfo } from '@main/services/launchedBrowser/commands'
import {
  browserProcessIn,
  commandLineReader,
  killRefused,
  switchesRefusal,
  type KillProcess,
  type ReadCommandLine
} from '@main/services/launchedBrowser/commandLine'
import type { FoundBrowser } from '@main/services/launchedBrowser/discovery'
import { identifyBrowser, type BrowserIdentity } from '@main/services/launchedBrowser/identify'
import {
  buildLaunchArgs,
  START_URL,
  type LaunchArgsInput
} from '@main/services/launchedBrowser/launchArgs'
import {
  createSessionProfile,
  openPersonaProfile,
  removeSessionProfile,
  type PersonaProfile,
  type SessionProfile
} from '@main/services/launchedBrowser/profiles'

// Starting and stopping one launched browser (spec, "Browser discovery and launch" and "Attach
// before request"). The start order: spawn, `Browser.getVersion` within a timeout, on Linux the
// check that nothing added a switch (commandLine.ts), geolocation denied, auto-attach, then the
// Egress checks on the first tab while every other tab waits paused. The window is on screen from
// the spawn: minimizing it changed nothing under Xvfb, and on Wayland Chromium has no request that
// undoes a minimize. Every page target is recorded, since a popup attaches with no URL and a new
// tab at `chrome://newtab/`, before either loads.
//
// Port mode (ADR-0034, amended 2026-12-01) replaces the spawn's pipe with a fixed loopback port
// Birdbrain picks: the launcher waits for `/json/version` on it, connects to the WebSocket it
// names, and before any other command checks with `SystemInfo.getProcessInfo` that the browser
// process id the listener reports is the id of the process it spawned. The id comes from the
// listener's own answer, so this catches another browser on the port, not an impostor. Another
// program can hold the port, and then Chrome runs with no debugging server, so the wait times out.
// Either failure ends the spawned process. A listener whose command line holds every argument of
// this launch is closed too: the spawned process is a launcher that stayed as its parent.

export const LAUNCHER_TIMEOUTS = {
  connectMs: DEFAULT_COMMAND_TIMEOUT_MS,
  // Brave Origin shows its own startup page in a fresh profile and opens the first tab only once
  // the Operator has answered it.
  firstTabMs: 120_000,
  // After Browser.close, or after the browser closes its end of the pipe, before the kill.
  closeMs: 5_000,
  killMs: 5_000,
  // Chrome for Testing 149 and Chromium 154 send no Target.targetInfoChanged when a page sets its
  // title, so once the browser is open the tab list is read again this often.
  tabRefreshMs: 2_000,
  // Port mode: how often `/json/version` is asked again until it answers, and how long one ask
  // may take.
  portPollMs: 100,
  portAskMs: 1_000
}

// Extensions the browser builds in, measured in a fresh profile: Chrome for Testing 149 and
// Chromium 154 start this one. Any other extension target warns (D14).
export const COMPONENT_EXTENSION_IDS: readonly string[] = ['nkeimhogjdpnpccoofpliimaahmaaome']

// The panel shows one line of each; a page sets its own title and a data: URL can run to megabytes,
// and each change goes to every Birdbrain window.
export const TAB_TEXT_LIMIT = 2_048

const STDERR_TAIL_BYTES = 4_096
const AUTO_ATTACH = { autoAttach: true, waitForDebuggerOnStart: true, flatten: true } as const
const NETWORK_LIMITS = {
  maxTotalBufferSize: TRANSACTION_RECORD_TOTAL_BYTES,
  maxResourceBufferSize: TRANSACTION_RECORD_RESOURCE_BYTES
}
const EXTENSION_URL = /^chrome-extension:\/\/([a-p]{32})\//
// The browser's own toolbar pages, such as Chromium 154's omnibox popup, which it reports as pages.
const TOOLBAR_URL = /^chrome:\/\/[^/]+\.top-chrome\//
const COMPONENTS: ReadonlySet<string> = new Set(COMPONENT_EXTENSION_IDS)
// The targets recorded under a tab, as the first slice records them (spec, "Attach before
// request", step 4).
const RECORDED_UNDER_TAB: ReadonlySet<string> = new Set(['iframe', 'worker', 'service_worker'])

export interface BrowserChild {
  readonly pid?: number
  // Node leaves this undefined when the spawn fails because no file descriptor is left.
  readonly stdio?: readonly (Readable | Writable | null | undefined)[]
  kill: (signal?: NodeJS.Signals) => boolean
  once(
    event: 'exit',
    listener: (code: number | null, signal: NodeJS.Signals | null) => void
  ): unknown
  on(event: 'error', listener: (error: Error) => void): unknown
}

export type SpawnBrowser = (
  command: string,
  args: readonly string[],
  options: SpawnOptions
) => BrowserChild

export interface FirstTab {
  targetId: string
  session: CdpSession
  // The default browser context: the first tab opens in it.
  browserContextId?: string
}

export interface LaunchHooks {
  // The Egress checks on the first tab. A throw refuses the launch and kills the browser.
  checkFirstTab?: (tab: FirstTab) => Promise<void>
  // A recorded target's session, before it is resumed, so its first response can be read.
  // `recording.tabId` is the page target the session belongs to, its own id for a page, and
  // `recording.setup` settles once every setup command has answered, or rejects with the first
  // that failed. `recording.firstTab` marks the first tab, which opens in the default context.
  onRecordedSession?: (session: CdpSession, target: TargetInfo, recording: RecordedSession) => void
  onTargetSetupFailed?: (target: TargetInfo, error: Error) => void
  // A recorded target still open after its Network or auto-attach setup failed: it browses, and
  // its responses go unseen. Not called for a target the browser confirms has closed.
  onTargetUnwatched?: (target: TargetInfo, error: Error) => void
  // An extension other than the browser's own components, while the Egress is not Direct.
  onExtensionWarning?: (extensionId: string) => void
  // The service worker of Birdbrain's own extension (#2951), before it is resumed, each time it
  // starts. A caller that passes this loads that extension, so the warning above leaves it out.
  onExtensionWorker?: (session: CdpSession) => void
  // The tab list, each time a tab opens, closes, or changes its title or URL.
  onTabsChanged?: (tabs: LaunchedBrowserTab[]) => void
}

export interface RecordedSession {
  tabId: string
  setup: Promise<unknown>
  firstTab: boolean
}

export interface LaunchRequest {
  browser: Pick<FoundBrowser, 'family' | 'label' | 'executablePath'>
  egress: KnownEgress
  // The pipe when absent.
  connection?: BrowserConnection
  sessionDataPath: string
  // The browser runs on this Persona's profile, which stays once it exits. Without one it runs
  // on a throwaway profile: `sessionProfile`, or else one the launcher makes and removes.
  personaId?: string
  // A throwaway profile the caller made, and the caller removes. Never given with `personaId`.
  sessionProfile?: SessionProfile
  signal?: AbortSignal
  hooks?: LaunchHooks
}

export interface LauncherDeps {
  spawn?: SpawnBrowser
  // The known-answer suite passes its own builder.
  buildArgs?: (input: LaunchArgsInput) => string[]
  // Reads the browser process's command line; null leaves it unchecked, as on Windows.
  readCommandLine?: ReadCommandLine | null
  // Ends a refused browser whose launcher takes the kill; `process.kill` by default.
  killProcess?: KillProcess
  createProfile?: (sessionDataPath: string, family: BrowserFamily) => SessionProfile
  removeProfile?: (sessionDataPath: string, profile: SessionProfile) => void
  openPersonaProfile?: (
    sessionDataPath: string,
    personaId: string,
    family: BrowserFamily
  ) => PersonaProfile
  timeouts?: Partial<typeof LAUNCHER_TIMEOUTS>
  // Port mode. A free loopback port; what `/json/version` on it answered, or a throw while
  // nothing answers; and the WebSocket connection to the URL it named.
  pickPort?: () => Promise<number>
  readEndpoint?: (port: number, timeoutMs: number) => Promise<unknown>
  connectSocket?: (url: string, timeoutMs: number) => Promise<CdpClient>
}

export interface BrowserExit {
  code: number | null
  signal: NodeJS.Signals | null
  // A throwaway profile the launcher made stays; the startup sweep removes it once no browser
  // holds it.
  profileError?: unknown
}

export interface LaunchedBrowser {
  pid: number | undefined
  // The connection the engine drove the browser over, which each Capture states.
  connection: BrowserConnection
  identity: BrowserIdentity
  profile: SessionProfile | PersonaProfile
  client: CdpClient
  firstTab: FirstTab
  // Settles once the process has exited, for any reason, and a throwaway profile the launcher
  // made is removed. One the caller made is the caller's to remove.
  exited: Promise<BrowserExit>
  stop: () => Promise<BrowserExit>
  // SIGKILL with nothing to await, for quitting: Electron does not await before-quit.
  kill: () => void
}

type ProcessExit = Pick<BrowserExit, 'code' | 'signal'>

function codedError(message: string, code: string, extra: object = {}): Error {
  return Object.assign(new Error(message), { code }, extra)
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function seconds(ms: number): string {
  return `${Math.round(ms / 1000)} seconds`
}

// Resolves true if `promise` settles within `ms`, false otherwise.
export function within(promise: Promise<unknown>, ms: number): Promise<boolean> {
  let timer: ReturnType<typeof setTimeout> | undefined
  const late = new Promise<boolean>((resolve) => {
    timer = setTimeout(() => resolve(false), ms)
  })
  return Promise.race([promise.then(() => true), late]).finally(() => clearTimeout(timer))
}

// Asks a refused browser to close, and waits for its connection and the spawned process to end. A
// kill of the spawned process leaves the browser running when that process is a launcher that
// stayed as its parent, so `killBrowser` ends the browser process itself. Chrome for Testing 149
// can need that when Browser.close reaches it before its first page, in pipe or port mode: it
// answers, then runs on with no page, and ignores a second one. Once `signal` aborts,
// `killBrowser` runs at once instead of after the wait: Electron does not await before-quit.
export async function closeRefused(
  client: CdpClient,
  processExited: Promise<unknown>,
  closeMs: number,
  killBrowser: () => void,
  signal?: AbortSignal
): Promise<void> {
  if (signal?.aborted) {
    killBrowser()
    return
  }
  signal?.addEventListener('abort', killBrowser, { once: true })
  try {
    client.send('Browser.close', {}, { timeoutMs: closeMs }).catch(() => {})
    const ended = await within(Promise.all([client.disconnected, processExited]), closeMs)
    if (!ended && !signal?.aborted) killBrowser()
  } finally {
    signal?.removeEventListener('abort', killBrowser)
  }
}

// Closes Birdbrain's ends of the debugging pipe, which port mode does not open. Chrome exits when
// its pipe closes, and a kill of the spawned process does not reach a browser whose launcher
// stayed as its parent.
export function closePipe(child: BrowserChild): void {
  const [, , , toBrowser, fromBrowser] = child.stdio ?? []
  toBrowser?.destroy()
  fromBrowser?.destroy()
}

export function isWritable(stream: Readable | Writable | null | undefined): stream is Writable {
  return typeof (stream as Writable | undefined)?.write === 'function'
}

export function isReadable(stream: Readable | Writable | null | undefined): stream is Readable {
  return typeof (stream as Readable | undefined)?.read === 'function'
}

export const defaultSpawn: SpawnBrowser = (command, args, options) =>
  nodeSpawn(command, args, options)

// A port the system has free on the loopback address now. The browser takes it a moment later,
// and another program could take it first; the process check after connecting covers that.
export function pickFreePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = createServer()
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => {
      const address = server.address()
      const port = typeof address === 'object' && address !== null ? address.port : 0
      server.close(() =>
        port > 0
          ? resolve(port)
          : reject(codedError('No free loopback port was found.', 'BROWSER_PORT_INVALID'))
      )
    })
  })
}

// What answers on the port may be another program, so its `/json/version` reply is read only up
// to this many bytes.
export const JSON_VERSION_MAX_BYTES = 64 * 1024

export async function readJsonVersion(port: number, timeoutMs: number): Promise<unknown> {
  const response = await fetch(`http://127.0.0.1:${port}/json/version`, {
    signal: AbortSignal.timeout(timeoutMs)
  })
  if (!response.ok) throw new Error(`/json/version answered ${response.status}`)
  const reader = response.body?.getReader()
  if (!reader) throw new Error('/json/version answered with no body')
  const chunks: Uint8Array[] = []
  let size = 0
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    size += value.byteLength
    if (size > JSON_VERSION_MAX_BYTES) {
      await reader.cancel()
      throw new Error(`/json/version answered more than ${JSON_VERSION_MAX_BYTES} bytes`)
    }
    chunks.push(value)
  }
  return JSON.parse(Buffer.concat(chunks).toString('utf8'))
}

// The browser-level WebSocket `/json/version` names, if it is on this loopback port.
export function browserSocketUrl(endpoint: unknown, port: number): string | null {
  const url = (endpoint as { webSocketDebuggerUrl?: unknown } | null)?.webSocketDebuggerUrl
  if (typeof url !== 'string') return null
  let parsed: URL
  try {
    parsed = new URL(url)
  } catch {
    return null
  }
  const { protocol, hostname, port: urlPort, pathname } = parsed
  const onPort = protocol === 'ws:' && hostname === '127.0.0.1' && urlPort === String(port)
  return onPort && pathname.startsWith('/devtools/browser/') ? url : null
}

export async function launchBrowser(
  request: LaunchRequest,
  deps: LauncherDeps = {}
): Promise<LaunchedBrowser> {
  const {
    browser,
    egress,
    sessionDataPath,
    personaId,
    sessionProfile,
    signal,
    hooks = {},
    connection = 'pipe'
  } = request
  const {
    spawn = defaultSpawn,
    buildArgs = buildLaunchArgs,
    readCommandLine = commandLineReader(),
    killProcess,
    createProfile = (path: string, family: BrowserFamily) => createSessionProfile(path, family),
    removeProfile = removeSessionProfile,
    openPersonaProfile: openPersona = openPersonaProfile,
    pickPort = pickFreePort,
    readEndpoint = readJsonVersion,
    connectSocket = (url: string, timeoutMs: number) => connectCdpSocket(url, { timeoutMs })
  } = deps
  const timeouts = { ...LAUNCHER_TIMEOUTS, ...deps.timeouts }
  const { label } = browser
  const cancelled = (): Error => codedError('The launch was cancelled.', 'BROWSER_LAUNCH_CANCELLED')
  if (signal?.aborted) throw cancelled()

  const port = connection === 'port' ? await pickPort() : null
  if (signal?.aborted) throw cancelled()
  let profile: SessionProfile | PersonaProfile
  let discardProfile = (): void => {}
  if (personaId !== undefined) {
    profile = openPersona(sessionDataPath, personaId, browser.family)
  } else if (sessionProfile) {
    profile = sessionProfile
  } else {
    const throwaway = createProfile(sessionDataPath, browser.family)
    profile = throwaway
    discardProfile = () => removeProfile(sessionDataPath, throwaway)
  }
  let args: string[]
  let child: BrowserChild
  try {
    args = buildArgs({
      profileDir: profile.profileDir,
      egress,
      connection: port === null ? { kind: 'pipe' } : { kind: 'port', port }
    })
    // Port mode hands the browser no pipe descriptors; stderr is read in both.
    child = spawn(browser.executablePath, args, {
      stdio:
        port === null ? ['ignore', 'ignore', 'pipe', 'pipe', 'pipe'] : ['ignore', 'ignore', 'pipe'],
      detached: false
    })
  } catch (error) {
    discardProfile()
    throw error
  }

  const state: { exit: ProcessExit | null } = { exit: null }
  let failStart: (error: Error) => void = () => {}
  const startFailed = new Promise<never>((_, reject) => {
    failStart = reject
  })
  startFailed.catch(() => {})
  const processExited = new Promise<ProcessExit>((resolve) => {
    child.once('exit', (code, exitSignal) => {
      state.exit = { code, signal: exitSignal }
      resolve(state.exit)
    })
    // A child that never started has no exit to wait for.
    child.on('error', (error) => {
      if (child.pid !== undefined) return
      state.exit = { code: null, signal: null }
      resolve(state.exit)
      failStart(
        codedError(`${label} could not be started: ${error.message}`, 'BROWSER_SPAWN_FAILED')
      )
    })
  })
  const exited = processExited.then((exit): BrowserExit => {
    try {
      discardProfile()
      return exit
    } catch (profileError) {
      return { ...exit, profileError }
    }
  })
  // Killed now, not after the next await: quitting cancels a launch, and Electron does not await
  // before-quit.
  const onAbort = (): void => {
    child.kill('SIGKILL')
    failStart(cancelled())
  }
  signal?.addEventListener('abort', onAbort, { once: true })

  // Kept until the start succeeds, to say why a browser did not open its connection.
  let stderrTail: Buffer | null = Buffer.alloc(0)
  const [, , stderr, toBrowser, fromBrowser] = child.stdio ?? []
  if (isReadable(stderr)) {
    stderr.on('data', (chunk: Buffer) => {
      if (stderrTail === null) return
      const joined = Buffer.concat([stderrTail, chunk])
      stderrTail = joined.subarray(Math.max(0, joined.length - STDERR_TAIL_BYTES))
    })
  }

  let abandoned = false
  // Kills the process and closes its pipe during the start, waits for it to go, and returns the
  // error to throw.
  async function abandon(error: Error): Promise<Error> {
    abandoned = true
    signal?.removeEventListener('abort', onAbort)
    child.kill('SIGKILL')
    closePipe(child)
    if (await within(processExited, timeouts.killMs)) await exited
    return error
  }

  if (child.pid === undefined) {
    // Node reports a failed spawn with an 'error' event on a later tick.
    throw await abandon(await startFailed.catch((error: Error) => error))
  }
  if (port === null && (!isWritable(toBrowser) || !isReadable(fromBrowser))) {
    throw await abandon(
      codedError(`${label} could not be started: no debugging pipe.`, 'BROWSER_SPAWN_FAILED')
    )
  }

  const during = <T>(promise: Promise<T>): Promise<T> => Promise.race([promise, startFailed])

  // The error for a browser that never answered on its connection, once it is closed.
  function noConnection(code: unknown): Error {
    const { exit } = state
    const exitText = exit
      ? `exit code ${exit.code ?? 'none'}, signal ${exit.signal ?? 'none'}`
      : 'no exit'
    const waited = seconds(timeouts.connectMs)
    const late =
      port === null
        ? `${label} did not answer within ${waited}, so Birdbrain closed it.`
        : `${label} did not answer on port ${port} within ${waited}, so Birdbrain closed it. ` +
          'Another program on this computer may be using that port.'
    return codedError(
      code === 'CDP_TIMEOUT' ? late : `${label} quit before it answered Birdbrain.`,
      'BROWSER_NO_CONNECTION',
      { diagnostic: `${exitText}; stderr: ${(stderrTail ?? Buffer.alloc(0)).toString('utf8')}` }
    )
  }

  // Port mode: asks `/json/version` until it answers with a browser socket on this port, then
  // connects. Rejects with CDP_TIMEOUT once the connect timeout passes, and CDP_DISCONNECTED once
  // the process has exited.
  async function openPort(onPort: number): Promise<CdpClient> {
    let late = false
    const deadline = setTimeout(() => {
      late = true
    }, timeouts.connectMs)
    try {
      for (;;) {
        if (abandoned) throw cancelled()
        if (state.exit !== null) {
          throw codedError('The browser exited before answering.', 'CDP_DISCONNECTED')
        }
        let endpoint: unknown = null
        try {
          endpoint = await readEndpoint(onPort, timeouts.portAskMs)
        } catch {
          // Nothing listens yet, or what listens is not an HTTP server.
        }
        if (endpoint !== null) {
          const url = browserSocketUrl(endpoint, onPort)
          if (url === null) {
            throw codedError(
              `${label} could not be confirmed on port ${onPort}: what answered there named no ` +
                'browser connection on that port, so Birdbrain stopped the launch.',
              'BROWSER_PORT_NOT_OURS'
            )
          }
          return await connectSocket(url, timeouts.connectMs)
        }
        if (late) throw codedError('No answer on the port.', 'CDP_TIMEOUT')
        await within(processExited, timeouts.portPollMs)
      }
    } finally {
      clearTimeout(deadline)
    }
  }

  let client: CdpClient
  if (port === null) {
    client = createCdpClient({
      toBrowser: toBrowser as Writable,
      fromBrowser: fromBrowser as Readable
    })
  } else {
    try {
      client = await during(openPort(port))
    } catch (error) {
      await abandon(error as Error)
      const code = (error as { code?: unknown }).code
      if (code !== 'CDP_TIMEOUT' && code !== 'CDP_DISCONNECTED') throw error
      throw noConnection(code)
    }
  }

  client.disconnected.then(async () => {
    if (!(await within(processExited, timeouts.closeMs))) child.kill('SIGKILL')
  })

  let processInfo: CdpResult<'SystemInfo.getProcessInfo'>['processInfo'] | undefined
  const askProcesses = async (): Promise<unknown> => {
    const reply = await client.send(
      'SystemInfo.getProcessInfo',
      {},
      { timeoutMs: timeouts.connectMs }
    )
    processInfo = reply.processInfo
    return processInfo
  }

  // Null for a browser that runs with the spawn's arguments and no other, and where the command
  // line is not read. Port mode has asked for the processes already.
  async function checkSwitches(): Promise<Error | null> {
    if (!readCommandLine) return null
    return switchesRefusal({
      label,
      args,
      askProcesses: async () => processInfo ?? askProcesses(),
      readCommandLine
    })
  }

  // Closes a refused browser, and returns the error to throw.
  async function refuse(refusal: Error): Promise<Error> {
    const killBrowser = (): void => {
      if (readCommandLine) killRefused(refusal, args, readCommandLine, killProcess)
    }
    await closeRefused(client, processExited, timeouts.closeMs, killBrowser, signal)
    return abandon(signal?.aborted ? cancelled() : refusal)
  }

  if (port !== null) {
    // Before any other command: the listener must report the pid of the browser Birdbrain spawned.
    let why = ''
    try {
      await during(askProcesses())
    } catch (error) {
      if (isStartError(error)) {
        client.close()
        throw await abandon(error as Error)
      }
      why = messageOf(error)
    }
    const browserProcess = browserProcessIn(processInfo)
    if (browserProcess === undefined || browserProcess.id !== child.pid) {
      const unconfirmed = (reason: string, outcome: string, extra?: object): Error =>
        codedError(
          `${label} could not be confirmed on port ${port}: ${reason}, so Birdbrain ${outcome}.`,
          'BROWSER_PORT_NOT_OURS',
          extra
        )
      const reason = why
        ? `the process check failed (${why})`
        : browserProcess === undefined
          ? 'the listener named no browser process'
          : `the listener is process ${browserProcess.id}, not the browser Birdbrain started ` +
            `(process ${child.pid})`
      // A launcher can stay as the browser's parent. A process that holds every argument of the
      // spawn runs on this launch's profile and port, so it is this launch's to close. With no
      // reader, a null from checkSwitches means unchecked, not clean.
      if (browserProcess && readCommandLine) {
        const refusal = await checkSwitches()
        if (refusal === null) {
          throw await refuse(unconfirmed(reason, 'closed it', { browserPid: browserProcess.id }))
        }
        if ((refusal as { code?: unknown }).code === 'BROWSER_SWITCHES_ADDED') {
          throw await refuse(refusal)
        }
      }
      // Closed from this side only: the browser behind the socket may be another program's.
      client.close()
      throw await abandon(unconfirmed(reason, 'stopped the launch'))
    }
  }

  let version: CdpResult<'Browser.getVersion'>
  try {
    version = await during(client.send('Browser.getVersion', {}, { timeoutMs: timeouts.connectMs }))
  } catch (error) {
    await abandon(error as Error)
    const code = (error as { code?: unknown }).code
    if (code !== 'CDP_TIMEOUT' && code !== 'CDP_DISCONNECTED') throw error
    throw noConnection(code)
  }

  const identification = identifyBrowser(browser, version)
  if (!identification.ok) {
    const code =
      identification.code === 'unrecognized' ? 'BROWSER_UNRECOGNIZED' : 'BROWSER_BELOW_FLOOR'
    throw await abandon(codedError(identification.message, code))
  }

  let refusal: Error | null
  try {
    refusal = await during(checkSwitches())
  } catch (error) {
    throw await abandon(error as Error)
  }
  if (refusal) throw await refuse(refusal)

  // Tabs other than the first wait paused until the checks pass.
  let released = false
  const held: Array<{ session: CdpSession; target: TargetInfo }> = []
  let resolveFirstTab: (tab: { tab: FirstTab; ready: Promise<unknown> }) => void = () => {}
  const firstTabFound = new Promise<{ tab: FirstTab; ready: Promise<unknown> }>((resolve) => {
    resolveFirstTab = resolve
  })
  let firstTabTaken = false

  function errorOf(error: unknown): Error {
    return error instanceof Error ? error : new Error(String(error))
  }

  // The browser reported the target gone, alone or with the browser, before it answered.
  function hasGone(error: unknown): boolean {
    const code = (error as { code?: unknown } | null)?.code
    return code === 'CDP_SESSION_DETACHED' || code === 'CDP_DISCONNECTED'
  }

  // A target that went before it answered its setup or its resume did not fail: a page can remove
  // a frame, or stop a worker, moments after making it.
  function reportFailure(target: TargetInfo, error: unknown): void {
    if (!hasGone(error)) hooks.onTargetSetupFailed?.(target, errorOf(error))
  }

  // The setup is pipelined with the resume, so a target whose Network.enable or auto-attach
  // failed may already be browsing with no response events. The browser's target list says
  // whether it is still open; a list that cannot be read counts it as open (fail closed).
  async function reportUnwatched(target: TargetInfo, error: unknown): Promise<void> {
    reportFailure(target, error)
    const { onTargetUnwatched } = hooks
    if (!onTargetUnwatched || hasGone(error)) return
    try {
      const { targetInfos } = await client.send('Target.getTargets', {})
      if (!targetInfos.some(({ targetId }) => targetId === target.targetId)) return
    } catch (listError) {
      if ((listError as { code?: unknown } | null)?.code === 'CDP_DISCONNECTED') return
    }
    onTargetUnwatched(target, errorOf(error))
  }

  function resume(
    session: CdpSession,
    target: TargetInfo,
    waiting: boolean,
    now: boolean
  ): Promise<unknown> {
    if (!waiting) return Promise.resolve()
    if (!now && !released) {
      held.push({ session, target })
      return Promise.resolve()
    }
    return session.send('Runtime.runIfWaitingForDebugger', {})
  }

  // A held target that goes before the checks pass has nothing left to resume. A resume sent to its
  // ended session is refused, which would read as a failed setup.
  function dropHeld({ sessionId }: CdpEventMap['Target.detachedFromTarget']): void {
    const index = held.findIndex(({ session }) => session.sessionId === sessionId)
    if (index !== -1) held.splice(index, 1)
  }

  // The setup of a recorded target, in the spec's order ("Attach before request", step 2):
  // `Network.enable`, `Network.setCacheDisabled` (D6), `Page.enable` on a page (the commit
  // signal), `Target.setAutoAttach`, then the resume, all written together so the resume never
  // waits on an answer (probe P4). `watched` covers what the Egress checks need, the response
  // events of the target and of the frames it starts; `setup` covers every command, which the
  // recording needs.
  function record(
    session: CdpSession,
    target: TargetInfo,
    waiting: boolean,
    tabId: string,
    isFirstTab: boolean
  ): { watched: Promise<unknown>; resumed: Promise<unknown> } {
    const { type } = target
    const watchesFrames = type === 'page' || type === 'iframe'
    const attaches = watchesFrames || type === 'worker' || type === 'service_worker'
    // The hook subscribes before the first command is written.
    let settleSetup: (commands: Promise<unknown>) => void = () => {}
    const setup = new Promise<unknown>((resolve) => {
      settleSetup = resolve
    })
    setup.catch(() => {})
    hooks.onRecordedSession?.(session, target, { tabId, setup, firstTab: isFirstTab })
    if (attaches) {
      session.on('Target.attachedToTarget', (params) => onAttached(params, tabId))
      session.on('Target.detachedFromTarget', dropHeld)
    }
    const enabled = session.send('Network.enable', NETWORK_LIMITS)
    const cacheDisabled = session.send('Network.setCacheDisabled', { cacheDisabled: true })
    const pageEnabled = type === 'page' ? session.send('Page.enable', {}) : Promise.resolve()
    const autoAttached = attaches
      ? session.send('Target.setAutoAttach', AUTO_ATTACH)
      : Promise.resolve()
    settleSetup(Promise.all([enabled, cacheDisabled, pageEnabled, autoAttached]))
    const watched = Promise.all([enabled, ...(watchesFrames ? [autoAttached] : [])])
    const resumed = resume(session, target, waiting, isFirstTab)
    return { watched, resumed }
  }

  // `ownerTab` is the page a nested session attached under, null on the browser connection. A
  // service worker attaches on both; only its session under the page is recorded (probe P9).
  function onAttached(
    { sessionId, targetInfo, waitingForDebugger }: CdpEventMap['Target.attachedToTarget'],
    ownerTab: string | null
  ): void {
    const session = client.session(sessionId)
    const { type, url } = targetInfo
    const recorded = ownerTab !== null ? RECORDED_UNDER_TAB.has(type) : type === 'page'
    if (!recorded) {
      if (ownerTab === null && type === 'service_worker' && isCompanion(url)) {
        hooks.onExtensionWorker?.(session)
      }
      resume(session, targetInfo, waitingForDebugger, false).catch((error) =>
        reportFailure(targetInfo, error)
      )
      return
    }
    const isFirstTab = ownerTab === null && !firstTabTaken && url === START_URL
    if (isFirstTab) firstTabTaken = true
    const { watched, resumed } = record(
      session,
      targetInfo,
      waitingForDebugger,
      ownerTab ?? targetInfo.targetId,
      isFirstTab
    )
    if (isFirstTab) {
      const ready = Promise.all([watched, resumed])
      ready.catch(() => {})
      const { targetId, browserContextId } = targetInfo
      resolveFirstTab({ tab: { targetId, session, browserContextId }, ready })
    } else {
      watched.catch((error) => void reportUnwatched(targetInfo, error))
      resumed.catch((error) => reportFailure(targetInfo, error))
    }
  }

  const warned = new Set<string>()
  function watchExtension({ targetInfo }: { targetInfo: TargetInfo }): void {
    const id = EXTENSION_URL.exec(targetInfo.url)?.[1]
    if (!id || COMPONENTS.has(id) || warned.has(id)) return
    if (id === COMPANION_EXTENSION_ID && hooks.onExtensionWorker) return
    warned.add(id)
    hooks.onExtensionWarning?.(id)
  }

  let tabs = new Map<string, LaunchedBrowserTab>()
  function reportTabs(): void {
    hooks.onTabsChanged?.([...tabs.values()])
  }
  function trackTab({ targetInfo }: { targetInfo: TargetInfo }): void {
    const tab = tabOf(targetInfo)
    if (!tab || sameTab(tabs.get(tab.targetId), tab)) return
    tabs.set(tab.targetId, tab)
    reportTabs()
  }
  // The browser's whole list: known tabs keep their place, and new ones go after them.
  function syncTabs(targetInfos: readonly TargetInfo[]): void {
    const listed = new Map<string, LaunchedBrowserTab>()
    for (const info of targetInfos) {
      const tab = tabOf(info)
      if (tab) listed.set(tab.targetId, tab)
    }
    const next = new Map<string, LaunchedBrowserTab>()
    for (const id of tabs.keys()) {
      const tab = listed.get(id)
      if (tab) next.set(id, tab)
    }
    for (const [id, tab] of listed) if (!next.has(id)) next.set(id, tab)
    const before = [...tabs.values()]
    const after = [...next.values()]
    if (before.length === after.length && before.every((tab, i) => sameTab(tab, after[i]))) return
    tabs = next
    reportTabs()
  }

  client.on('Target.attachedToTarget', (params) => onAttached(params, null))
  client.on('Target.detachedFromTarget', dropHeld)
  client.on('Target.targetCreated', trackTab)
  client.on('Target.targetInfoChanged', trackTab)
  client.on('Target.targetDestroyed', ({ targetId }) => {
    if (tabs.delete(targetId)) reportTabs()
  })
  if (egress.kind !== 'direct') {
    client.on('Target.targetCreated', watchExtension)
    client.on('Target.targetInfoChanged', watchExtension)
  }

  const setupFailed = (error: unknown): Error =>
    codedError(`Birdbrain could not set up ${label}: ${messageOf(error)}`, 'BROWSER_SETUP_FAILED')

  let firstTab: FirstTab
  try {
    await during(
      client.send('Browser.setPermission', {
        permission: { name: 'geolocation' },
        setting: 'denied'
      })
    )
    await during(client.send('Target.setDiscoverTargets', { discover: true }))
    await during(client.send('Target.setAutoAttach', AUTO_ATTACH))
  } catch (error) {
    throw await abandon(isStartError(error) ? (error as Error) : setupFailed(error))
  }

  try {
    let timer: ReturnType<typeof setTimeout> | undefined
    const tooLate = new Promise<never>((_, reject) => {
      timer = setTimeout(
        () =>
          reject(
            codedError(
              `${label} did not open its first tab at ${START_URL} within ` +
                `${seconds(timeouts.firstTabMs)}, so Birdbrain closed it.`,
              'BROWSER_NO_FIRST_TAB'
            )
          ),
        timeouts.firstTabMs
      )
    })
    // No command is waiting here, so nothing else notices the browser going.
    const gone = client.disconnected.then((): never => {
      throw codedError(`${label} closed before it opened its first tab.`, 'BROWSER_NO_FIRST_TAB')
    })
    const found = await during(Promise.race([firstTabFound, tooLate, gone])).finally(() =>
      clearTimeout(timer)
    )
    firstTab = found.tab
    await during(found.ready)
  } catch (error) {
    throw await abandon(isStartError(error) ? (error as Error) : setupFailed(error))
  }

  try {
    await during(hooks.checkFirstTab?.(firstTab) ?? Promise.resolve())
  } catch (error) {
    throw await abandon(error as Error)
  }

  signal?.removeEventListener('abort', onAbort)
  stderrTail = null
  released = true
  for (const { session, target } of held.splice(0)) {
    session
      .send('Runtime.runIfWaitingForDebugger', {})
      .catch((error) => reportFailure(target, error))
  }

  let refreshing = false
  const refresh = setInterval(() => {
    if (refreshing) return
    refreshing = true
    client
      .send('Target.getTargets', {})
      .then(({ targetInfos }) => syncTabs(targetInfos))
      .catch(() => {})
      .finally(() => {
        refreshing = false
      })
  }, timeouts.tabRefreshMs)
  refresh.unref?.()
  void client.disconnected.then(() => clearInterval(refresh))

  let stopping: Promise<BrowserExit> | null = null
  async function stopOnce(): Promise<BrowserExit> {
    if (state.exit === null) {
      // The exit is the answer that counts; the reply may never come once the browser goes.
      client.send('Browser.close', {}, { timeoutMs: timeouts.closeMs }).catch(() => {})
      if (!(await within(processExited, timeouts.closeMs))) {
        child.kill('SIGKILL')
        if (!(await within(processExited, timeouts.killMs))) {
          throw codedError(
            `${label} did not exit after Birdbrain killed it.`,
            'BROWSER_DID_NOT_EXIT'
          )
        }
      }
    }
    return exited
  }

  return {
    pid: child.pid,
    connection,
    identity: identification.identity,
    profile,
    client,
    firstTab,
    exited,
    stop: () => {
      stopping ??= stopOnce()
      return stopping
    },
    kill: () => {
      child.kill('SIGKILL')
    }
  }
}

function isCompanion(url: string): boolean {
  return EXTENSION_URL.exec(url)?.[1] === COMPANION_EXTENSION_ID
}

// A tab the panel lists: a page target, not one prerendered, not the browser's toolbar and not the
// extension's popup, which the browser reports as a page.
function tabOf({ targetId, type, subtype, title, url }: TargetInfo): LaunchedBrowserTab | null {
  if (type !== 'page' || subtype !== undefined || TOOLBAR_URL.test(url)) return null
  if (isCompanion(url) && new URL(url).pathname === '/popup.html') return null
  return { targetId, title: title.slice(0, TAB_TEXT_LIMIT), url: url.slice(0, TAB_TEXT_LIMIT) }
}

function sameTab(a: LaunchedBrowserTab | undefined, b: LaunchedBrowserTab): boolean {
  return a?.targetId === b.targetId && a.title === b.title && a.url === b.url
}

const START_ERROR_CODES: ReadonlySet<unknown> = new Set([
  'BROWSER_LAUNCH_CANCELLED',
  'BROWSER_SPAWN_FAILED',
  'BROWSER_NO_FIRST_TAB'
])

function isStartError(error: unknown): boolean {
  return START_ERROR_CODES.has((error as { code?: unknown } | null)?.code)
}
