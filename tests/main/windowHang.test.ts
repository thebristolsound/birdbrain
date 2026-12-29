import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import type { HeadersReceivedResponse, OnHeadersReceivedListenerDetails } from 'electron'
import { WEBVIEW_PARTITIONS } from '@main/webviewPolicy'
import { MHTML_PARTITION } from '@shared/constants'
import type { DiagnosticsSnapshot, LogCode, LogEntry } from '@shared/types'

// bugReport reads the live snapshot through this module, which this file passes in instead.
vi.mock('@main/services/diagnostics', () => ({ diagnosticsService: { snapshot: () => ({}) } }))

import {
  allowCallStacksOnAppPages,
  appPageLocations,
  CALL_STACK_POLICY,
  STACK_WAIT_MS,
  watchForHangs,
  watchGuestsForHangs,
  watchMainWindowForHangs,
  type HangLog,
  type HangTarget,
  type HeaderSession
} from '@main/windowHang'
import { isValidatedError, sanitizeCallStack, type LogContext } from '@main/services/logSafe'
import { createLogger } from '@main/services/logger'
import { buildBugReport } from '@main/services/bugReport'

const APP_ROOT_URL = 'file:///opt/Birdbrain/resources/app.asar'

function fakeWindow(): HangTarget & { emit(event: 'unresponsive' | 'responsive'): void } {
  const listeners = new Map<string, Array<() => void>>()
  return {
    on(event, listener) {
      listeners.set(event, [...(listeners.get(event) ?? []), listener])
      return this
    },
    emit(event) {
      for (const listener of listeners.get(event) ?? []) listener()
    }
  }
}

interface Written {
  code: LogCode
  context?: LogContext
  err?: unknown
}

// `calls` keeps writes and flushes in the order they happened.
function fakeLog(): { log: HangLog; calls: string[]; written: Written[] } {
  const calls: string[] = []
  const written: Written[] = []
  const log: HangLog = {
    warn: (_source, code, context, err) => {
      calls.push(`warn ${code}`)
      written.push({ code, context, err })
      return 'id'
    },
    flushSync: () => {
      calls.push('flush')
    }
  }
  return { log, calls, written }
}

// A promise and the means to settle it from the test.
function deferred(): {
  promise: Promise<unknown>
  resolve: (value: unknown) => void
  reject: (reason: unknown) => void
} {
  let resolve: (value: unknown) => void = () => {}
  let reject: (reason: unknown) => void = () => {}
  const promise = new Promise<unknown>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

beforeEach(() => {
  vi.useFakeTimers()
})

afterEach(() => {
  vi.useRealTimers()
})

describe('watchForHangs on the main window', () => {
  function watchMain(collect: () => Promise<unknown>, now: () => number = () => 0) {
    const win = fakeWindow()
    const fake = fakeLog()
    watchForHangs(win, {
      window: 'main',
      log: fake.log,
      callStack: { collect, urlRoots: [APP_ROOT_URL] },
      now
    })
    return { win, ...fake }
  }

  it('writes and flushes the hang before the stack promise settles', () => {
    const stack = deferred()
    const { win, calls, written } = watchMain(() => stack.promise)
    win.emit('unresponsive')
    expect(calls).toEqual(['warn app.window_unresponsive', 'flush'])
    expect(written[0].context).toEqual({ window: 'main' })
  })

  it('records the call stack it collects, in a second flushed entry', async () => {
    const stack = deferred()
    const { win, calls, written } = watchMain(() => stack.promise)
    win.emit('unresponsive')
    stack.resolve(`\n    at spin (${APP_ROOT_URL}/out/renderer/assets/index.js:8:9)`)
    await vi.advanceTimersByTimeAsync(0)
    expect(calls).toEqual([
      'warn app.window_unresponsive',
      'flush',
      'warn app.window_call_stack',
      'flush'
    ])
    expect(written[1].context).toEqual({ window: 'main', callStack: 'collected' })
    const { err } = written[1]
    expect(isValidatedError(err) && err.error).toEqual({
      name: 'JavaScriptCallStack',
      code: null,
      stack: '    at spin (out/renderer/assets/index.js:8:9)'
    })
    // The wait ends with the answer, so no timer outlives it.
    expect(vi.getTimerCount()).toBe(0)
  })

  it('records a stack that never arrives as absent once the wait is over', async () => {
    const { win, calls, written } = watchMain(() => new Promise(() => {}))
    win.emit('unresponsive')
    await vi.advanceTimersByTimeAsync(STACK_WAIT_MS - 1)
    expect(calls).toHaveLength(2)
    await vi.advanceTimersByTimeAsync(1)
    expect(written[1]).toEqual({
      code: 'app.window_call_stack',
      context: { window: 'main', callStack: 'timeout' },
      err: undefined
    })
    expect(calls.at(-1)).toBe('flush')
  })

  it('ignores a stack that arrives after the wait', async () => {
    const stack = deferred()
    const { win, written } = watchMain(() => stack.promise)
    win.emit('unresponsive')
    await vi.advanceTimersByTimeAsync(STACK_WAIT_MS)
    stack.resolve(`\n    at spin (${APP_ROOT_URL}/out/x.js:1:2)`)
    await vi.advanceTimersByTimeAsync(0)
    expect(written.map((w) => w.context?.callStack ?? null)).toEqual([null, 'timeout'])
  })

  it('records "none" for an answer with no frame, and logs none of its text', async () => {
    const { win, written } = watchMain(() =>
      Promise.resolve('Website owner has not opted in for JS call stacks in crash reports.')
    )
    win.emit('unresponsive')
    await vi.advanceTimersByTimeAsync(0)
    expect(written[1]).toEqual({
      code: 'app.window_call_stack',
      context: { window: 'main', callStack: 'none' },
      err: undefined
    })
  })

  it('records "failed" when the collection throws or rejects', async () => {
    const thrown = watchMain(() => {
      throw new Error('frame disposed')
    })
    thrown.win.emit('unresponsive')
    const rejected = watchMain(() => Promise.reject(new Error('frame disposed')))
    rejected.win.emit('unresponsive')
    await vi.advanceTimersByTimeAsync(0)
    for (const { written } of [thrown, rejected]) {
      expect(written[1].context).toEqual({ window: 'main', callStack: 'failed' })
      expect(written[1].err).toBeUndefined()
    }
  })

  it('writes how long the window was unresponsive when it responds again', () => {
    let clock = 1000
    const { win, calls, written } = watchMain(
      () => new Promise(() => {}),
      () => clock
    )
    win.emit('unresponsive')
    clock = 1000 + 23_456.4
    win.emit('responsive')
    expect(written.at(-1)).toEqual({
      code: 'app.window_responsive',
      context: { window: 'main', ms: 23_456 },
      err: undefined
    })
    expect(calls.slice(-2)).toEqual(['warn app.window_responsive', 'flush'])
  })

  it('measures from the first unresponsive event of a hang', () => {
    let clock = 0
    const { win, written } = watchMain(
      () => new Promise(() => {}),
      () => clock
    )
    win.emit('unresponsive')
    clock = 5000
    win.emit('unresponsive')
    clock = 9000
    win.emit('responsive')
    expect(written.at(-1)?.context).toEqual({ window: 'main', ms: 9000 })
  })

  it('writes nothing when the window responds without having hung', () => {
    const { win, calls } = watchMain(() => new Promise(() => {}))
    win.emit('responsive')
    expect(calls).toEqual([])
  })
})

describe('watchForHangs on a webview guest', () => {
  it('tells the guest apart from the main window and collects no stack', async () => {
    const guest = fakeWindow()
    const { log, written } = fakeLog()
    watchForHangs(guest, { window: 'guest', partition: MHTML_PARTITION, log, now: () => 0 })
    guest.emit('unresponsive')
    await vi.advanceTimersByTimeAsync(STACK_WAIT_MS)
    guest.emit('responsive')
    expect(written).toEqual([
      {
        code: 'app.window_unresponsive',
        context: { window: 'guest', partition: MHTML_PARTITION },
        err: undefined
      },
      {
        code: 'app.window_responsive',
        context: { window: 'guest', partition: MHTML_PARTITION, ms: 0 },
        err: undefined
      }
    ])
  })

  it('records a guest on no known partition as null', () => {
    const guest = fakeWindow()
    const { log, written } = fakeLog()
    watchForHangs(guest, { window: 'guest', partition: null, log })
    guest.emit('unresponsive')
    expect(written[0].context).toEqual({ window: 'guest', partition: null })
  })
})

describe('watchMainWindowForHangs', () => {
  it('collects the stack from the main frame the window has when it hangs', async () => {
    const before = vi.fn(() => Promise.resolve('\n    at old (x.js:1:1)'))
    const after = vi.fn(() => Promise.resolve(`\n    at spin (${APP_ROOT_URL}/out/x.js:1:2)`))
    const win = Object.assign(fakeWindow(), {
      webContents: { mainFrame: { collectJavaScriptCallStack: before } }
    })
    const { log, written } = fakeLog()
    watchMainWindowForHangs(win, log, [APP_ROOT_URL])
    // A reload or a crash replaces the main frame.
    win.webContents.mainFrame = { collectJavaScriptCallStack: after }
    win.emit('unresponsive')
    await vi.advanceTimersByTimeAsync(0)
    expect(before).not.toHaveBeenCalled()
    expect(after).toHaveBeenCalledOnce()
    expect(written[0].context).toEqual({ window: 'main' })
    expect(written[1].context).toEqual({ window: 'main', callStack: 'collected' })
    const { err } = written[1]
    expect(isValidatedError(err) && err.error.stack).toBe('    at spin (out/x.js:1:2)')
  })
})

describe('watchGuestsForHangs', () => {
  type Contents = ReturnType<typeof contentsOfType>

  function contentsOfType(type: string) {
    const target = fakeWindow()
    const on = vi.spyOn(target, 'on')
    return { ...target, on, getType: () => type, emit: target.emit }
  }

  // The app, as far as the helper uses it: one listener for each created web contents.
  function watchApp(partitionOf: (contents: Contents) => string | null) {
    const created: Array<(event: unknown, contents: Contents) => void> = []
    const fake = fakeLog()
    watchGuestsForHangs<Contents>(
      { on: (_event, listener) => created.push(listener) },
      partitionOf,
      fake.log
    )
    const create = (contents: Contents): void => {
      for (const listener of created) listener({}, contents)
    }
    return { created, create, ...fake }
  }

  it('watches a webview guest under the partition its resolver names', () => {
    const partitionOf = vi.fn(() => MHTML_PARTITION)
    const { created, create, written } = watchApp(partitionOf)
    expect(created).toHaveLength(1)
    const guest = contentsOfType('webview')
    create(guest)
    expect(partitionOf).toHaveBeenCalledWith(guest)
    guest.emit('unresponsive')
    expect(written).toEqual([
      {
        code: 'app.window_unresponsive',
        context: { window: 'guest', partition: MHTML_PARTITION },
        err: undefined
      }
    ])
  })

  it('leaves every other kind of web contents alone', () => {
    const partitionOf = vi.fn(() => null)
    const { create } = watchApp(partitionOf)
    for (const type of ['window', 'browserView', 'backgroundPage', 'offscreen']) {
      const contents = contentsOfType(type)
      create(contents)
      expect(contents.on).not.toHaveBeenCalled()
    }
    expect(partitionOf).not.toHaveBeenCalled()
  })
})

describe('the record on disk', () => {
  let dir: string

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'bb-window-hang-'))
  })

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true })
  })

  function lines(): LogEntry[] {
    return readFileSync(join(dir, 'birdbrain.log'), 'utf8')
      .split('\n')
      .filter(Boolean)
      .map((line) => JSON.parse(line) as LogEntry)
  }

  // Fake timers hold back the logger's own flush, so only watchForHangs's flush writes, and
  // the hung session is never disposed, as when the app is ended from Task Manager.
  it('reaches the bug report a later session exports, at warn', async () => {
    const hung = createLogger({ logDir: dir, sessionId: 'hung-session' })
    const win = fakeWindow()
    watchForHangs(win, {
      window: 'main',
      log: hung,
      callStack: {
        collect: () => Promise.resolve(`\n    at spin (${APP_ROOT_URL}/out/x.js:1:2)`),
        urlRoots: [APP_ROOT_URL]
      }
    })
    win.emit('unresponsive')
    expect(lines().map((e) => [e.code, e.level])).toEqual([['app.window_unresponsive', 'warn']])
    await vi.advanceTimersByTimeAsync(0)
    expect(lines()[1]).toMatchObject({
      code: 'app.window_call_stack',
      level: 'warn',
      error: { name: 'JavaScriptCallStack', stack: '    at spin (out/x.js:1:2)' }
    })

    const next = createLogger({ logDir: dir, sessionId: 'next-session' })
    next.info('app', 'app.session_start')
    next.flushSync()
    const snapshot = {
      app: {},
      storage: { storageRoot: '', dbPath: '' },
      slowOps: []
    } as unknown as DiagnosticsSnapshot
    const zip = buildBugReport(
      { whatYouDid: '', whatYouExpected: '', whatHappened: '' },
      {
        snapshot: () => snapshot,
        sessions: () => [],
        installationId: () => 'install',
        readLog: (name) => (name === 'birdbrain.log' ? readFileSync(join(dir, name), 'utf8') : null)
      }
    ).toString('utf8')
    const hungEntries = lines().filter((e) => e.sessionId === 'hung-session')
    expect(hungEntries).toHaveLength(2)
    for (const entry of hungEntries) expect(zip).toContain(JSON.stringify(entry))
  })
})

describe('allowCallStacksOnAppPages', () => {
  const APP_PAGES = 'file:///opt/Birdbrain/resources/app.asar/out/renderer'

  function install(roots: readonly string[]) {
    let listener:
      | ((
          details: OnHeadersReceivedListenerDetails,
          callback: (response: HeadersReceivedResponse) => void
        ) => void)
      | null = null
    const session: HeaderSession = {
      webRequest: {
        onHeadersReceived: (l) => {
          listener = l
        }
      }
    }
    // The guests' sessions, as Electron's fromPartition would hand them out.
    const guestListeners = new Map(WEBVIEW_PARTITIONS.map((p) => [p, vi.fn()]))
    const fromPartition = (partition: string): HeaderSession => ({
      webRequest: { onHeadersReceived: guestListeners.get(partition) ?? vi.fn() }
    })
    allowCallStacksOnAppPages({ defaultSession: session, fromPartition } as never, roots)
    const respond = (url: string, resourceType = 'mainFrame'): HeadersReceivedResponse => {
      let answer: HeadersReceivedResponse | null = null
      listener?.(
        {
          url,
          resourceType,
          responseHeaders: { 'Content-Type': ['text/html'] }
        } as unknown as OnHeadersReceivedListenerDetails,
        (response) => {
          answer = response
        }
      )
      if (!answer) throw new Error('the listener did not answer')
      return answer
    }
    return { respond, guestListeners, hasListener: () => listener !== null }
  }

  it("adds the policy to the app's own pages and keeps their headers", () => {
    const { respond } = install([APP_PAGES])
    expect(respond(`${APP_PAGES}/index.html`)).toEqual({
      responseHeaders: { 'Content-Type': ['text/html'], 'Document-Policy': [CALL_STACK_POLICY] }
    })
    expect(respond(`${APP_PAGES}/pop-out.html`).responseHeaders).toHaveProperty('Document-Policy')
  })

  it('adds it to the development server page', () => {
    const { respond } = install(['http://localhost:5173'])
    expect(respond('http://localhost:5173/').responseHeaders).toHaveProperty('Document-Policy')
  })

  it('leaves every other response unchanged', () => {
    const { respond } = install([APP_PAGES])
    for (const url of [
      'file:///home/tester/Birdbrain/captures/case/capture.mhtml',
      'file:///opt/Birdbrain/resources/app.asar/out/rendererX/index.html',
      'https://target.example/',
      'http://localhost:5173/'
    ]) {
      expect(respond(url)).toEqual({})
    }
    expect(respond(`${APP_PAGES}/assets/index.js`, 'script')).toEqual({})
  })

  it('sets its listener on the default session and on no webview partition', () => {
    const { guestListeners, hasListener } = install([APP_PAGES])
    expect(hasListener()).toBe(true)
    expect(guestListeners.size).toBe(3)
    for (const onHeadersReceived of guestListeners.values()) {
      expect(onHeadersReceived).not.toHaveBeenCalled()
    }
  })
})

describe('appPageLocations', () => {
  const appPath = join('/opt', 'Birdbrain', 'resources', 'app.asar')
  const rendererDir = join(appPath, 'out', 'renderer')
  const appRootUrl = pathToFileURL(appPath).href
  const built = { dev: false, devServerUrl: undefined, appPath, rendererDir }

  // What allowCallStacksOnAppPages answers for a page, with the roots appPageLocations gives.
  function headerFor(url: string, roots: readonly string[]): HeadersReceivedResponse {
    const seen: {
      listener?: Parameters<HeaderSession['webRequest']['onHeadersReceived']>[0]
      answer?: HeadersReceivedResponse
    } = {}
    allowCallStacksOnAppPages(
      { defaultSession: { webRequest: { onHeadersReceived: (l) => (seen.listener = l) } } },
      roots
    )
    const details = { url, resourceType: 'mainFrame', responseHeaders: {} }
    seen.listener?.(details as unknown as OnHeadersReceivedListenerDetails, (response) => {
      seen.answer = response
    })
    if (!seen.answer) throw new Error('the listener did not answer')
    return seen.answer
  }

  it('loads the built index page, which gets the policy, in a built app', () => {
    const { mainPage, pageRoots, stackRoots } = appPageLocations(built)
    expect(mainPage).toEqual({ file: join(rendererDir, 'index.html') })
    expect(pageRoots).toEqual([pathToFileURL(rendererDir).href])
    expect(stackRoots).toEqual([appRootUrl])
    const loaded = 'file' in mainPage ? pathToFileURL(mainPage.file).href : ''
    expect(headerFor(loaded, pageRoots).responseHeaders).toEqual({
      'Document-Policy': [CALL_STACK_POLICY]
    })
  })

  it('makes a built page frame relative to the app root', () => {
    const { stackRoots } = appPageLocations(built)
    const frame = `    at spin (${pathToFileURL(join(rendererDir, 'assets', 'index.js')).href}:8:9)`
    expect(sanitizeCallStack(`\n${frame}`, stackRoots)).toBe(
      '    at spin (out/renderer/assets/index.js:8:9)'
    )
  })

  it('loads the development server, which gets the policy, in a development run', () => {
    const { mainPage, pageRoots, stackRoots } = appPageLocations({
      ...built,
      dev: true,
      devServerUrl: 'http://localhost:5173'
    })
    expect(mainPage).toEqual({ url: 'http://localhost:5173' })
    expect(pageRoots).toEqual(['http://localhost:5173'])
    expect(stackRoots).toEqual([appRootUrl, 'http://localhost:5173'])
    // Chromium requests the address with its path, which URL adds.
    const loaded = 'url' in mainPage ? new URL(mainPage.url).href : ''
    expect(headerFor(loaded, pageRoots).responseHeaders).toHaveProperty('Document-Policy')
  })

  it('uses the built pages when a development run has no server, or a built app is given one', () => {
    for (const source of [
      { ...built, dev: true },
      { ...built, devServerUrl: 'http://localhost:5173' }
    ]) {
      expect(appPageLocations(source)).toEqual(appPageLocations(built))
    }
  })
})
