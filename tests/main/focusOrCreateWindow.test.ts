import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, it, expect, vi } from 'vitest'
import { createMainWindowFocus, type FocusableWindow } from '@main/focusOrCreateWindow'

// Stands in for a BrowserWindow. `calls` records what the helper did to it, in order.
function fakeWindow({ minimized = false, loading = false } = {}) {
  const calls: string[] = []
  const state = { destroyed: false, minimized, loading }
  const onShow: Array<() => void> = []
  const win: FocusableWindow = {
    isDestroyed: () => state.destroyed,
    isMinimized: () => state.minimized,
    restore: () => {
      state.minimized = false
      calls.push('restore')
    },
    show: () => {
      calls.push('show')
    },
    focus: () => {
      calls.push('focus')
    },
    once(_event, listener) {
      onShow.push(listener)
      return win
    },
    webContents: { isLoading: () => state.loading }
  }
  return {
    win,
    calls,
    state,
    // What revealWhenReady's own show() does: Electron then emits 'show'.
    reveal: () => onShow.splice(0).forEach((listener) => listener())
  }
}

type FakeWindow = ReturnType<typeof fakeWindow>

// The app around the helper: which windows are open, and how far the app's life has got.
function fakeApp(
  options: {
    main?: FakeWindow
    recovery?: FakeWindow
    startupFinished?: boolean
    quitBegun?: boolean
  } = {}
) {
  const app = {
    main: options.main ?? null,
    recovery: options.recovery ?? null,
    startupFinished: options.startupFinished ?? true,
    quitBegun: options.quitBegun ?? false
  }
  const created: FakeWindow[] = []
  const navigate = vi.fn<(win: FocusableWindow, target: string) => void>()
  const focus = createMainWindowFocus<FocusableWindow, string>({
    mainWindow: () => app.main?.win ?? null,
    recoveryWindow: () => app.recovery?.win ?? null,
    startupFinished: () => app.startupFinished,
    quitBegun: () => app.quitBegun,
    create: () => {
      const next = fakeWindow({ loading: true })
      created.push(next)
      app.main = next
      return next.win
    },
    navigate
  })
  return { app, created, navigate, focus }
}

describe('focusOrCreate', () => {
  it('creates a window when the app is running with no main window', () => {
    const { focus, created } = fakeApp()

    focus.focusOrCreate()

    expect(created).toHaveLength(1)
  })

  it('creates a window when the main window has been destroyed', () => {
    const main = fakeWindow()
    main.state.destroyed = true
    const { focus, created } = fakeApp({ main })

    focus.focusOrCreate()

    expect(created).toHaveLength(1)
    expect(main.calls).toEqual([])
  })

  it('focuses the open main window and creates no second one', () => {
    const main = fakeWindow()
    const { focus, created } = fakeApp({ main })

    focus.focusOrCreate()

    expect(main.calls).toEqual(['show', 'focus'])
    expect(created).toHaveLength(0)
  })

  it('restores a minimized main window before it shows it', () => {
    const main = fakeWindow({ minimized: true })
    const { focus, created } = fakeApp({ main })

    focus.focusOrCreate()

    expect(main.calls).toEqual(['restore', 'show', 'focus'])
    expect(created).toHaveLength(0)
  })

  it('creates no window before startup has opened the main window', () => {
    const { focus, created } = fakeApp({ startupFinished: false })

    focus.focusOrCreate()

    expect(created).toHaveLength(0)
  })

  it('focuses the database recovery window before startup has finished', () => {
    const recovery = fakeWindow({ minimized: true })
    const { focus, created } = fakeApp({ recovery, startupFinished: false })

    focus.focusOrCreate()

    expect(recovery.calls).toEqual(['restore', 'show', 'focus'])
    expect(created).toHaveLength(0)
  })

  it('creates no window once a quit has begun', () => {
    const { focus, created } = fakeApp({ quitBegun: true })

    focus.focusOrCreate()

    expect(created).toHaveLength(0)
  })

  it('does not show a window it has just created on a second call', () => {
    const { focus, created } = fakeApp()

    focus.focusOrCreate()
    focus.focusOrCreate()

    expect(created).toHaveLength(1)
    expect(created[0].calls).toEqual([])
  })

  it('focuses a window it created once that window has been revealed', () => {
    const { focus, created } = fakeApp()

    focus.focusOrCreate()
    created[0].reveal()
    focus.focusOrCreate()

    expect(created).toHaveLength(1)
    expect(created[0].calls).toEqual(['show', 'focus'])
  })
})

describe('navigateWhenLoaded', () => {
  it('sends a deep link at once to a main window that has loaded', () => {
    const main = fakeWindow()
    const { focus, navigate } = fakeApp({ main })
    focus.rendererLoaded(main.win)

    focus.navigateWhenLoaded('case-1')

    expect(navigate.mock.calls).toEqual([[main.win, 'case-1']])
  })

  it('holds a deep link into a windowless app until the new window loads, then sends it once', () => {
    const { focus, created, navigate } = fakeApp()

    // The order of a second launch: its own focus, then the deep link's.
    focus.focusOrCreate()
    focus.focusOrCreate()
    focus.navigateWhenLoaded('case-1')

    expect(created).toHaveLength(1)
    expect(created[0].calls).toEqual([])
    expect(navigate).not.toHaveBeenCalled()

    created[0].state.loading = false
    focus.rendererLoaded(created[0].win)
    focus.rendererLoaded(created[0].win)

    expect(navigate.mock.calls).toEqual([[created[0].win, 'case-1']])
  })

  // isLoading() alone would answer false for a window whose load has not begun.
  it('holds a deep link for a window that has never finished a load', () => {
    const main = fakeWindow({ loading: false })
    const { focus, navigate } = fakeApp({ main })

    focus.navigateWhenLoaded('case-1')

    expect(navigate).not.toHaveBeenCalled()
  })

  it('holds a deep link while a loaded window reloads', () => {
    const main = fakeWindow()
    const { focus, navigate } = fakeApp({ main })
    focus.rendererLoaded(main.win)
    main.state.loading = true

    focus.navigateWhenLoaded('case-1')
    expect(navigate).not.toHaveBeenCalled()

    focus.rendererLoaded(main.win)
    expect(navigate).toHaveBeenCalledTimes(1)
  })

  it('keeps a deep link that arrives during startup for the cold-start window', () => {
    const { app, focus, created, navigate } = fakeApp({ startupFinished: false })

    focus.focusOrCreate()
    focus.navigateWhenLoaded('case-1')
    expect(created).toHaveLength(0)

    const main = fakeWindow()
    app.main = main
    focus.rendererLoaded(main.win)

    expect(navigate.mock.calls).toEqual([[main.win, 'case-1']])
  })
})

// `src/main/index.ts` is outside the unit runner, so its wiring is read from source, as
// tests/main/webviewBlockedRequests.test.ts does for the request filter.
describe('the main window wiring in index.ts', () => {
  const boot = readFileSync(join(process.cwd(), 'src/main/index.ts'), 'utf-8')

  // The text from `opening` to the line that closes it.
  function block(opening: string, closing: string): string {
    expect(boot.split(opening)).toHaveLength(2)
    const start = boot.indexOf(opening)
    return boot.slice(start, boot.indexOf(closing, start))
  }

  it('sends a second launch, a deep link and the dock click through the helper', () => {
    const focusCall = 'mainWindowFocus.focusOrCreate()'
    expect(block("app.on('second-instance'", '\n  })')).toContain(focusCall)
    expect(block("app.on('open-url'", '\n  })')).toContain('dispatchDeepLink(url)')
    const deepLink = block('function dispatchDeepLink(', '\n}')
    expect(deepLink).toContain(focusCall)
    expect(deepLink).toContain('mainWindowFocus.navigateWhenLoaded(target)')
    expect(block("app.on('activate'", '\n      })')).toContain(focusCall)
  })

  // A hidden background-render or PDF-export window is in getAllWindows(). The one call left
  // broadcasts an event.
  it('never picks a window to focus from every open window', () => {
    expect(boot.match(/BrowserWindow\.getAllWindows\(\)/g)).toHaveLength(1)
    expect(boot).toContain('for (const win of BrowserWindow.getAllWindows()) {')
  })

  it('opens and registers the main window in one place', () => {
    const open = block('function openMainWindow(', '\n}')
    expect(open).toContain('const win = createWindow()')
    expect(open).toContain('setMainWindow(win)')
    expect(open).toContain('setLoggerWindow(win)')
    for (const call of [/= createWindow\(\)/g, /\bsetMainWindow\(/g, /\bsetLoggerWindow\(/g]) {
      expect(boot.match(call)).toHaveLength(1)
    }
    expect(block('const mainWindowFocus =', '\n})')).toContain('create: openMainWindow')
  })

  it('leaves the reveal of a new main window to revealWhenReady', () => {
    const create = block('function createWindow(', '\n}')
    expect(create).toContain('revealWhenReady(win)')
    expect(create).toContain('mainWindowFocus.rendererLoaded(win)')
    expect(create).not.toContain('win.show()')
  })

  it('counts startup as finished only after the main window is open', () => {
    const opened = boot.indexOf('\n      openMainWindow()\n')
    expect(opened).toBeGreaterThan(-1)
    expect(boot.split('startupFinished = true')).toHaveLength(2)
    expect(boot.indexOf('startupFinished = true')).toBeGreaterThan(opened)
  })

  it('notes the quit before anything before-quit waits for', () => {
    const quit = block("app.on('before-quit', async () => {", '\n  })')
    expect(quit).toContain('quitBegun = true')
    expect(quit.indexOf('quitBegun = true')).toBeLessThan(quit.search(/^\s+await /m))
  })
})
