import { spawn } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, it, expect, vi } from 'vitest'
import {
  createMainWindowFocus,
  restartArguments,
  runningAppImage,
  START_AFTER_EXIT,
  STUCK_QUIT_MS,
  type FocusableWindow
} from '@main/focusOrCreateWindow'
import { findDeepLinkInArgv } from '@main/services/deepLink'

// Stands in for a BrowserWindow. `calls` records what the helper did to it, in order.
function fakeWindow({ minimized = false } = {}) {
  const calls: string[] = []
  const state = { destroyed: false, minimized }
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
    }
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
  } = {}
) {
  const app = {
    main: options.main ?? null,
    recovery: options.recovery ?? null,
    startupFinished: options.startupFinished ?? true,
    quitBeganAt: null as number | null,
    now: 50_000
  }
  const created: FakeWindow[] = []
  const navigate = vi.fn<(win: FocusableWindow, target: string) => void>()
  const restart = vi.fn<(deepLink: string | null) => void>()
  const focus = createMainWindowFocus<FocusableWindow, string>({
    mainWindow: () => app.main?.win ?? null,
    recoveryWindow: () => app.recovery?.win ?? null,
    startupFinished: () => app.startupFinished,
    quitBeganAt: () => app.quitBeganAt,
    now: () => app.now,
    create: () => {
      const next = fakeWindow()
      created.push(next)
      app.main = next
      return next.win
    },
    navigate,
    restart
  })
  return { app, created, navigate, restart, focus }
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

  it('does not show a window it has just created on a second call', () => {
    const { focus, created } = fakeApp()

    focus.focusOrCreate()
    focus.focusOrCreate()

    expect(created).toHaveLength(1)
    expect(created[0].calls).toEqual([])
  })

  // A renderer that never paints never raises 'show', and would leave every relaunch without effect.
  it('shows a window it created that is still unrevealed after five seconds', () => {
    const { app, focus, created } = fakeApp()

    focus.focusOrCreate()
    app.now += 5000
    focus.focusOrCreate()
    expect(created[0].calls).toEqual([])

    app.now += 1
    focus.focusOrCreate()
    expect(created[0].calls).toEqual(['show', 'focus'])
    expect(created).toHaveLength(1)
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

describe('focusOrCreate once a quit has begun', () => {
  it('does nothing in the first ten seconds, even with the window still open', () => {
    const main = fakeWindow()
    for (const options of [{}, { main }]) {
      const { app, focus, created, restart } = fakeApp(options)
      app.quitBeganAt = app.now

      focus.focusOrCreate('birdbrain://settings')
      app.now += STUCK_QUIT_MS
      focus.focusOrCreate('birdbrain://settings')

      expect(created).toHaveLength(0)
      expect(restart).not.toHaveBeenCalled()
    }
    expect(STUCK_QUIT_MS).toBe(10_000)
    expect(main.calls).toEqual([])
  })

  it('restarts a copy stuck for longer, once, with the deep link of that launch', () => {
    const { app, focus, created, restart } = fakeApp()
    app.quitBeganAt = app.now
    app.now += STUCK_QUIT_MS + 1

    focus.focusOrCreate('birdbrain://settings')
    focus.focusOrCreate('birdbrain://open')
    app.now += STUCK_QUIT_MS
    focus.focusOrCreate()

    expect(restart.mock.calls).toEqual([['birdbrain://settings']])
    expect(created).toHaveLength(0)
  })

  it('restarts with no deep link when the launch carried none', () => {
    const { app, focus, restart } = fakeApp()
    app.quitBeganAt = app.now
    app.now += STUCK_QUIT_MS + 1

    focus.focusOrCreate()

    expect(restart.mock.calls).toEqual([[null]])
  })

  // A quit that was refused leaves the window up over a closed database.
  it('restarts a stuck copy whose window is still open', () => {
    const main = fakeWindow()
    const { app, focus, restart } = fakeApp({ main })
    app.quitBeganAt = app.now
    app.now += STUCK_QUIT_MS + 1

    focus.focusOrCreate()

    expect(restart).toHaveBeenCalledTimes(1)
    expect(main.calls).toEqual([])
  })
})

describe('restartArguments', () => {
  it('keeps the arguments of the stuck copy and hands on only the new deep link', () => {
    const argv = ['/opt/Birdbrain/birdbrain', '--no-sandbox', 'birdbrain://open']
    expect(restartArguments(argv, 'birdbrain://settings')).toEqual([
      '--no-sandbox',
      'birdbrain://settings'
    ])
    expect(restartArguments(argv, null)).toEqual(['--no-sandbox'])
  })

  it('leaves the new deep link where the fresh copy looks for it at startup', () => {
    const argv = ['/opt/Birdbrain/birdbrain', 'birdbrain://open']
    const fresh = [argv[0], ...restartArguments(argv, 'birdbrain://settings')]
    expect(findDeepLinkInArgv(fresh)).toBe('birdbrain://settings')
  })
})

describe('runningAppImage', () => {
  const env = { APPIMAGE: '/home/op/Birdbrain.AppImage', APPDIR: '/tmp/.mount_Birdbr1' }

  it('names the file this process was mounted from', () => {
    expect(runningAppImage(env, '/tmp/.mount_Birdbr1/birdbrain')).toBe(env.APPIMAGE)
  })

  // A terminal that is an AppImage hands its own variables to what it starts.
  it('is null for an installed copy, whatever variables it inherited', () => {
    expect(runningAppImage({}, '/opt/Birdbrain/birdbrain')).toBeNull()
    expect(runningAppImage(env, '/opt/Birdbrain/birdbrain')).toBeNull()
  })
})

describe.skipIf(process.platform === 'win32')('START_AFTER_EXIT', () => {
  it('starts the file with its arguments only once the other end of its input is gone', async () => {
    const args = ['--flag=a b', 'birdbrain://capture?caseId=1&captureId=$HOME']
    const child = spawn('/bin/sh', ['-c', START_AFTER_EXIT, '/usr/bin/printf', '%s\\n', ...args])
    let out = ''
    child.stdout.on('data', (chunk) => (out += chunk))
    const ended = new Promise((resolve) => child.on('close', resolve))

    await new Promise((resolve) => setTimeout(resolve, 200))
    expect(out).toBe('')

    child.stdin.end()
    expect(await ended).toBe(0)
    expect(out).toBe(args.join('\n') + '\n')
  })
})

describe('navigateWhenReady', () => {
  it('sends a deep link at once to a main window whose renderer has asked', () => {
    const main = fakeWindow()
    const { focus, navigate } = fakeApp({ main })
    expect(focus.takeTarget()).toBeNull()

    focus.navigateWhenReady('case-1')

    expect(navigate.mock.calls).toEqual([[main.win, 'case-1']])
  })

  it('holds a deep link into a windowless app until the new window asks, then gives it once', () => {
    const { focus, created, navigate } = fakeApp()

    // The order of a second launch: its own focus, then the deep link's.
    focus.focusOrCreate()
    focus.focusOrCreate()
    focus.navigateWhenReady('case-1')

    expect(created).toHaveLength(1)
    expect(created[0].calls).toEqual([])

    expect(focus.takeTarget()).toBe('case-1')
    expect(focus.takeTarget()).toBeNull()
    expect(navigate).not.toHaveBeenCalled()
  })

  it('gives the last of several deep links that arrive before the window asks', () => {
    const { focus } = fakeApp({ main: fakeWindow() })

    focus.navigateWhenReady('case-1')
    focus.navigateWhenReady('case-2')

    expect(focus.takeTarget()).toBe('case-2')
  })

  it('holds a deep link for a reloaded window until its new renderer asks', () => {
    const main = fakeWindow()
    const { focus, navigate } = fakeApp({ main })
    focus.takeTarget()
    focus.rendererReplaced(main.win)

    focus.navigateWhenReady('case-1')

    expect(navigate).not.toHaveBeenCalled()
    expect(focus.takeTarget()).toBe('case-1')
  })

  // The renderer of a window that is still open would follow it, over a database being closed.
  it('drops a deep link that arrives once a quit has begun', () => {
    const main = fakeWindow()
    const { app, focus, navigate } = fakeApp({ main })
    focus.takeTarget()
    app.quitBeganAt = app.now

    focus.navigateWhenReady('case-1')
    app.now += STUCK_QUIT_MS + 1
    focus.navigateWhenReady('case-2')

    expect(navigate).not.toHaveBeenCalled()
    expect(focus.takeTarget()).toBeNull()
  })

  it('keeps a deep link that arrives during startup for the cold-start window', () => {
    const { app, focus, created } = fakeApp({ startupFinished: false })

    focus.focusOrCreate()
    focus.navigateWhenReady('case-1')
    expect(created).toHaveLength(0)

    app.main = fakeWindow()
    expect(focus.takeTarget()).toBe('case-1')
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
    const end = boot.indexOf(closing, start)
    // Without this, a closing text that is gone would hand back most of the file.
    expect(end).toBeGreaterThan(start)
    return boot.slice(start, end)
  }

  it('sends a second launch, a deep link and the dock click through the helper', () => {
    const secondLaunch = block("app.on('second-instance'", '\n  })')
    expect(secondLaunch).toContain('const deepLink = findDeepLinkInArgv(argv)')
    expect(secondLaunch).toContain('mainWindowFocus.focusOrCreate(deepLink)')
    expect(secondLaunch).toContain('dispatchDeepLink(deepLink)')
    expect(block("app.on('open-url'", '\n  })')).toContain('dispatchDeepLink(url)')
    const deepLink = block('function dispatchDeepLink(', '\n}')
    expect(deepLink).toContain('mainWindowFocus.focusOrCreate(url)')
    expect(deepLink).toContain('mainWindowFocus.navigateWhenReady(target)')
    expect(block("app.on('activate'", '\n      })')).toContain('mainWindowFocus.focusOrCreate()')
  })

  // Focusing the main window with others on screen would put it over a popped-out panel.
  it('leaves a dock click with a window on screen to macOS', () => {
    expect(block("app.on('activate'", '\n      })')).toBe(
      "app.on('activate', (_event, hasVisibleWindows) => {\n" +
        '        if (!hasVisibleWindows) mainWindowFocus.focusOrCreate()'
    )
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
    expect(create).not.toContain('win.show()')
  })

  // The renderer's side is in tests/renderer/hooks/useSessionRestore.test.ts.
  it('gives a held deep link to the renderer that asks, and asks again after a reload', () => {
    expect(block("  win.webContents.on('did-navigate'", '\n  })')).toContain(
      'mainWindowFocus.rendererReplaced(win)'
    )
    expect(block('      registerIpcHandlers({', '\n      })')).toContain(
      'takeDeepLink: mainWindowFocus.takeTarget'
    )
  })

  // The six spaces are the level of the startup steps: inside a check of the platform the line would
  // stand deeper, and a restarted copy on macOS would drop its link.
  it('reads a deep link from its own arguments at startup on every platform', () => {
    const line = '\n      dispatchDeepLink(findDeepLinkInArgv(process.argv))\n'
    expect(boot.split('findDeepLinkInArgv(process.argv)')).toHaveLength(2)
    expect(boot.indexOf(line)).toBeGreaterThan(boot.indexOf('startupFinished = true'))
  })

  it('counts startup as finished only after the main window is open', () => {
    const opened = boot.indexOf('\n      openMainWindow()\n')
    expect(opened).toBeGreaterThan(-1)
    expect(boot.split('startupFinished = true')).toHaveLength(2)
    expect(boot.indexOf('startupFinished = true')).toBeGreaterThan(opened)
  })

  it('notes the quit before anything before-quit waits for', () => {
    const quit = block("app.on('before-quit', async (event) => {", '\n  })')
    const noted = quit.indexOf('quitBeganAt ??= performance.now()')
    expect(noted).toBeGreaterThan(-1)
    expect(noted).toBeLessThan(quit.search(/^\s+await /m))
  })

  // app.quit would run into whatever holds the quit up.
  it('ends a stuck copy with app.exit once its replacement is asked for', () => {
    const restart = block('function restartStuckCopy(', '\n}')
    expect(restart).toContain('const args = restartArguments(process.argv, deepLink)')
    expect(restart).toContain('const appImage = runningAppImage(process.env, process.execPath)')
    expect(restart).toContain("spawn('/bin/sh', ['-c', START_AFTER_EXIT, appImage, ...args]")
    // The pipe is what START_AFTER_EXIT waits on: with 'ignore' its read ends at once, and the
    // fresh copy starts while this one still holds the lock.
    expect(restart).toContain("stdio: ['pipe', 'ignore', 'ignore']")
    expect(restart).toContain('else app.relaunch({ args })')
    // Deferred, so that the launching process has its answer and does not take the lock itself.
    // How long that takes is a matter between two Electron processes, so only the value is pinned.
    expect(boot).toContain('const LAUNCHER_ANSWER_MS = 200\n')
    const exit = 'setTimeout(() => app.exit(0), LAUNCHER_ANSWER_MS)'
    expect(restart.indexOf(exit)).toBeGreaterThan(restart.indexOf('app.relaunch('))
    expect(restart).not.toContain('app.quit(')
    // electron-updater installs a downloaded update on an exit with code 0, which would replace the
    // file the fresh copy starts from. tests/main/services/updater.test.ts has the service's side.
    const skip = restart.indexOf('updaterService?.skipInstallOnQuit()')
    expect(skip).toBeGreaterThan(-1)
    expect(skip).toBeLessThan(restart.indexOf(exit))
    expect(block('const mainWindowFocus =', '\n})')).toContain('restart: restartStuckCopy')
  })
})
