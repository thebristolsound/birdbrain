import type { Logger } from '@main/services/logger'
import {
  codedError,
  type CdpClient,
  type CdpSession
} from '@main/services/launchedBrowser/cdpClient'
import { COMPANION_EXTENSION_ID } from '@shared/constants'
import {
  LAUNCHED_COMPANION_CALLS,
  type LaunchedCompanionCalls,
  type LaunchedPairing
} from '@shared/launchedCompanion'

// Birdbrain's own extension in one launched browser (#2951; ADR-0034, amended 2026-12-31). It gives
// the browser the right-click menu, Quote, Tag and the Selector highlights, and takes no Capture:
// the app does, after `clearPage` has had the extension take everything it drew off the page.
//
// `Extensions.loadUnpacked` loads it once the launch has resolved, with no switch on the command
// line. Before that the launcher holds each target paused. The app then pairs it by a call into its
// service worker, so the Operator types no code. A browser the extension does not load in works as
// one did before: its Captures lose nothing.

const TIMINGS = {
  // One of twelve launches on Windows gave no worker within 1.2 s.
  workerMs: 10_000,
  pollMs: 100,
  // For `clear`, which waits for a selection bar or message being drawn to be taken off again.
  callMs: 10_000
}

export interface LaunchedCompanionDeps {
  // The folder of the built extension, or null when this install has none.
  extensionPath: string | null
  pairing: { pairing: LaunchedPairing; end: () => void }
  // Each time `missing()` changes.
  onChange: () => void
  log: Pick<Logger, 'warn'>
  timings?: Partial<typeof TIMINGS>
}

export interface LaunchedCompanion {
  // The launcher's hook: the extension's service worker, each time it starts.
  onWorker: (session: CdpSession) => void
  // Loads and pairs the extension. Never rejects, and `clearPage` waits for it.
  start: (client: CdpClient) => Promise<void>
  // Whether the browser has held the extension at any moment, one the Operator or an earlier launch
  // left in the profile included. Its Captures' records then state it and have the page checked.
  loaded: () => boolean
  // Whether the Operator is without it now.
  missing: () => boolean
  // Resolves once the extension has taken what it drew off the tab's page, or there is nothing to
  // ask. It proves nothing about the page, which the Capture sequence reads for itself. Rejects when
  // an extension that is running does not answer or cannot clear the page: it could still draw.
  clearPage: (targetId: string) => Promise<void>
  releasePage: (targetId: string) => void
  // Ends the pairing. The browser is closing, or its launch failed.
  dispose: () => void
}

type Call = keyof LaunchedCompanionCalls

export function createLaunchedCompanion(deps: LaunchedCompanionDeps): LaunchedCompanion {
  const { extensionPath, pairing, onChange, log } = deps
  const timings = { ...TIMINGS, ...deps.timings }
  let worker: CdpSession | null = null
  let ready = false
  let failed = false
  let wasInBrowser = false
  let disposed = false
  let started: Promise<void> = Promise.resolve()

  // Whether the worker did what it was asked. False when it answered with an error, whose text goes
  // nowhere: an expression here can hold the pairing's secret. Rejects when it did not answer.
  async function call(session: CdpSession, name: Call, argument: unknown): Promise<boolean> {
    const { exceptionDetails } = await session.send(
      'Runtime.evaluate',
      {
        expression: `globalThis.${LAUNCHED_COMPANION_CALLS}.${name}(${JSON.stringify(argument)})`,
        awaitPromise: true
      },
      { timeoutMs: timings.callMs }
    )
    return exceptionDetails === undefined
  }

  const pause = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, timings.pollMs))

  // The worker attaches before its script has run, so its calls are waited for.
  async function pair(session: CdpSession): Promise<void> {
    const deadline = Date.now() + timings.workerMs
    const expression = `typeof globalThis.${LAUNCHED_COMPANION_CALLS}`
    for (;;) {
      const { result } = await session.send('Runtime.evaluate', { expression })
      if (worker !== session || disposed) return
      if (result.value === 'object') break
      if (Date.now() >= deadline) {
        throw codedError("Birdbrain's extension did not start", 'COMPANION_NOT_READY')
      }
      await pause()
    }
    if (!(await call(session, 'pair', pairing.pairing))) {
      throw codedError("Birdbrain's extension could not be paired", 'COMPANION_NOT_PAIRED')
    }
    if (worker !== session || disposed) return
    ready = true
    settle(false)
  }

  function settle(isFailed: boolean, error?: unknown): void {
    if (disposed) return
    if (isFailed) log.warn('launchedBrowser', 'launchedBrowser.extension_failed', undefined, error)
    if (failed === isFailed) return
    failed = isFailed
    onChange()
  }

  // Each start of the worker, so an extension the Operator reloaded is usable again. Pairing twice
  // with one pairing changes nothing.
  function onWorker(session: CdpSession): void {
    wasInBrowser = true
    worker = session
    ready = false
    pair(session).catch((error: unknown) => {
      if (worker === session) settle(true, error)
    })
  }

  async function load(client: CdpClient): Promise<void> {
    client.on('Target.detachedFromTarget', ({ sessionId }) => {
      if (worker?.sessionId !== sessionId) return
      worker = null
      ready = false
    })
    if (extensionPath === null) {
      throw codedError('This copy of Birdbrain has no extension folder', 'COMPANION_NOT_FOUND')
    }
    const { id } = await client.send('Extensions.loadUnpacked', { path: extensionPath })
    wasInBrowser = true
    try {
      await untilReady(id)
    } catch (error) {
      // One left in the browser unpaired would offer to pair by a code, and then take Captures of its
      // own there.
      await client.send('Extensions.uninstall', { id }).catch(() => {})
      throw error
    }
  }

  async function untilReady(id: string): Promise<void> {
    if (id !== COMPANION_EXTENSION_ID) {
      throw codedError("The extension folder does not hold Birdbrain's", 'COMPANION_WRONG_ID')
    }
    const deadline = Date.now() + timings.workerMs
    while (!ready && !disposed) {
      if (Date.now() >= deadline) {
        throw codedError("Birdbrain's extension did not start", 'COMPANION_NOT_READY')
      }
      await pause()
    }
  }

  async function clearPage(targetId: string): Promise<void> {
    await started
    const session = worker
    if (!session || !ready) return
    let isClear: boolean
    try {
      isClear = await call(session, 'clear', targetId)
    } catch (error) {
      // Gone, by the Operator's own hand in the browser's extensions page: it draws nothing more.
      if (worker !== session) return
      const why = "Birdbrain's extension did not answer, so the Capture was abandoned. Try again."
      throw Object.assign(codedError(why, 'COMPANION_NO_ANSWER'), { cause: error })
    }
    // Then nothing keeps it from drawing between two counts of the page either.
    if (!isClear) {
      throw codedError(
        "Birdbrain's extension could not clear the page, so the Capture was abandoned. Reload the " +
          'page, then try again.',
        'COMPANION_NOT_CLEAR'
      )
    }
  }

  return {
    onWorker,
    start: (client) => {
      started = load(client).catch((error: unknown) => settle(true, error))
      return started
    },
    loaded: () => wasInBrowser,
    missing: () => failed,
    clearPage,
    releasePage: (targetId) => {
      if (worker && ready) call(worker, 'release', targetId).catch(() => {})
    },
    dispose: () => {
      disposed = true
      pairing.end()
    }
  }
}
