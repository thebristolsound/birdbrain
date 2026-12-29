import type { HeadersReceivedResponse, OnHeadersReceivedListenerDetails } from 'electron'
import { join } from 'path'
import { pathToFileURL } from 'url'
import {
  sanitizeCallStack,
  tag,
  ValidatedError,
  type CallStackOutcome,
  type LogContext
} from '@main/services/logSafe'
import type { LogCode, LogSource } from '@shared/types'

// A record of a window that stopped responding (#2727). Electron raises `unresponsive` on a
// window or guest that is alive and stuck, which `render-process-gone` never sees.

// Chromium answers collectJavaScriptCallStack() only for a document served with this policy;
// without it the answer is a sentence saying the page did not opt in.
export const CALL_STACK_POLICY = 'include-js-call-stacks-in-crash-reports'
// Electron documents that the promise never settles when no JavaScript runs in the frame.
export const STACK_WAIT_MS = 3000

export interface HangLog {
  warn(source: LogSource, code: LogCode, context?: LogContext, err?: unknown): string
  flushSync(): void
}

export interface HangTarget {
  on(event: 'unresponsive' | 'responsive', listener: () => void): unknown
}

interface CommonOptions {
  log: HangLog
  now?: () => number
  stackWaitMs?: number
}

// Only the main window's call stack is collected: a guest runs a stored or archived page.
export type WatchHangsOptions = CommonOptions &
  (
    | {
        window: 'main'
        callStack: { collect: () => Promise<unknown>; urlRoots: readonly string[] }
      }
    | {
        window: 'guest'
        // One of WEBVIEW_PARTITIONS, or null when the guest runs on none of them.
        partition: string | null
      }
  )

// Each entry is flushed as it is written, not on the logger's one-second timer, so it is on disk
// when a hung app is ended from Task Manager straight away. The stack is a second entry, so
// waiting for it does not hold back the first.
export function watchForHangs(target: HangTarget, options: WatchHangsOptions): void {
  const { log, now = () => performance.now(), stackWaitMs = STACK_WAIT_MS } = options
  const callStack = options.window === 'main' ? options.callStack : null
  const context: LogContext = {
    window: tag(options.window, 'hungWindow'),
    ...(options.window === 'guest'
      ? { partition: options.partition ? tag(options.partition, 'webviewPartition') : null }
      : {})
  }
  let since: number | null = null

  const recordStack = (collect: () => Promise<unknown>, urlRoots: readonly string[]): void => {
    let settled = false
    const finish = (outcome: CallStackOutcome, stack: string | null): void => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      const err = stack
        ? new ValidatedError({ name: 'JavaScriptCallStack', code: null, stack })
        : undefined
      log.warn(
        'app',
        'app.window_call_stack',
        { ...context, callStack: tag(outcome, 'callStackOutcome') },
        err
      )
      log.flushSync()
    }
    const timer = setTimeout(() => finish('timeout', null), stackWaitMs)
    let pending: Promise<unknown>
    try {
      pending = Promise.resolve(collect())
    } catch {
      finish('failed', null)
      return
    }
    pending.then(
      (raw) => {
        const stack = sanitizeCallStack(raw, urlRoots)
        finish(stack ? 'collected' : 'none', stack)
      },
      () => finish('failed', null)
    )
  }

  target.on('unresponsive', () => {
    since ??= now()
    log.warn('app', 'app.window_unresponsive', context)
    log.flushSync()
    if (callStack) recordStack(callStack.collect, callStack.urlRoots)
  })

  // Measured from the `unresponsive` event, which Electron raises some seconds into the hang.
  target.on('responsive', () => {
    if (since === null) return
    const ms = Math.round(now() - since)
    since = null
    log.warn('app', 'app.window_responsive', { ...context, ms })
    log.flushSync()
  })
}

export interface MainWindowTarget extends HangTarget {
  webContents: { mainFrame: { collectJavaScriptCallStack(): Promise<unknown> } }
}

// The frame is read when the hang starts, not here: a reload or a crash gives the window a new
// main frame.
export function watchMainWindowForHangs(
  win: MainWindowTarget,
  log: HangLog,
  urlRoots: readonly string[]
): void {
  watchForHangs(win, {
    window: 'main',
    log,
    callStack: { collect: () => win.webContents.mainFrame.collectJavaScriptCallStack(), urlRoots }
  })
}

export interface GuestContents extends HangTarget {
  getType(): string
}

export interface ContentsSource<C> {
  on(event: 'web-contents-created', listener: (event: unknown, contents: C) => void): unknown
}

// Adds a listener of its own for every web contents the app creates; only a <webview> guest is
// watched.
export function watchGuestsForHangs<C extends GuestContents>(
  app: ContentsSource<C>,
  partitionOf: (contents: C) => string | null,
  log: HangLog
): void {
  app.on('web-contents-created', (_event, contents) => {
    if (contents.getType() !== 'webview') return
    watchForHangs(contents, { window: 'guest', partition: partitionOf(contents), log })
  })
}

export interface RendererSource {
  // is.dev, and the ELECTRON_RENDERER_URL the development server sets.
  dev: boolean
  devServerUrl: string | undefined
  // app.getAppPath(), and the folder the built renderer pages are in.
  appPath: string
  rendererDir: string
}

export interface AppPageLocations {
  // What createWindow loads: the development server's address, or the built index.html.
  mainPage: { url: string } | { file: string }
  // The roots the app's own documents load from, which get the call stack policy.
  pageRoots: string[]
  // The roots the main window's frames are made relative to.
  stackRoots: string[]
}

// One source for the address the main window loads and the two root lists.
export function appPageLocations(source: RendererSource): AppPageLocations {
  const { dev, devServerUrl, appPath, rendererDir } = source
  const serverUrl = dev && devServerUrl ? devServerUrl : null
  const appRootUrl = pathToFileURL(appPath).href
  if (serverUrl) {
    return {
      mainPage: { url: serverUrl },
      pageRoots: [serverUrl],
      stackRoots: [appRootUrl, serverUrl]
    }
  }
  return {
    mainPage: { file: join(rendererDir, 'index.html') },
    pageRoots: [pathToFileURL(rendererDir).href],
    stackRoots: [appRootUrl]
  }
}

export interface HeaderSession {
  webRequest: {
    onHeadersReceived(
      listener: (
        details: OnHeadersReceivedListenerDetails,
        callback: (response: HeadersReceivedResponse) => void
      ) => void
    ): void
  }
}

function isAppPage(details: OnHeadersReceivedListenerDetails, roots: readonly string[]): boolean {
  if (details.resourceType !== 'mainFrame') return false
  return roots.some((root) => details.url.startsWith(`${root.replace(/\/+$/, '')}/`))
}

// Set on the default session only, which loads the app's own pages and nothing a guest, a
// Persona, a background render or a launched browser runs on: each of those has a session of
// its own. Within it, only a top-level document under one of `appPageRoots` gets the header;
// any other response passes through unchanged.
export function allowCallStacksOnAppPages(
  electronSession: { defaultSession: HeaderSession },
  appPageRoots: readonly string[]
): void {
  electronSession.defaultSession.webRequest.onHeadersReceived((details, callback) => {
    if (!isAppPage(details, appPageRoots)) {
      callback({})
      return
    }
    callback({
      responseHeaders: { ...details.responseHeaders, 'Document-Policy': [CALL_STACK_POLICY] }
    })
  })
}
