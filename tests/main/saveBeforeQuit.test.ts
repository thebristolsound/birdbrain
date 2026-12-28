import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createMainWindowFocus, STUCK_QUIT_MS } from '@main/focusOrCreateWindow'
import {
  createSaveBeforeQuit,
  SAVE_ANSWER_MS,
  type ClosingWindow,
  type UnsavedChoice
} from '@main/saveBeforeQuit'

// Electron around the module, as src/main/index.ts wires it: app.quit() raises before-quit, a quit
// that goes on tears the services down and closes the window, and a page with unsaved text refuses
// to unload unless will-prevent-unload is prevented.
function fakeApp({ platform = 'linux' as 'linux' | 'darwin' } = {}) {
  const events: string[] = []
  const state = {
    destroyed: false,
    unsaved: false,
    tornDown: false,
    exited: false,
    quitBeganAt: null as number | null
  }
  const requests: number[] = []
  const dialogs: Array<{
    quits: boolean
    pageGone: boolean
    signal: AbortSignal
    answer: (choice: UnsavedChoice) => void
    fail: () => void
  }> = []
  const calls = { show: 0, focus: 0 }

  const closed = (): void => {
    state.destroyed = true
    if (platform !== 'darwin') app.quit()
  }
  const win = {
    isDestroyed: () => state.destroyed,
    isMinimized: () => false,
    restore: () => {},
    show: () => void calls.show++,
    focus: () => void calls.focus++,
    once: () => {},
    close: () => {
      if (state.destroyed || !gate.closeRequested(win)) return
      if (state.unsaved && !gate.mayUnload(win)) {
        events.push('refused to unload')
        return
      }
      events.push('closed')
      closed()
    },
    destroy: () => {
      if (state.destroyed) return
      events.push('destroyed')
      closed()
    }
  }
  const app = {
    quit: (): void => {
      if (state.tornDown) return
      if (!gate.quitRequested()) return
      state.tornDown = true
      state.quitBeganAt ??= performance.now()
      events.push('torn down')
      win.close()
      state.exited = state.destroyed
    }
  }
  const gate = createSaveBeforeQuit<ClosingWindow>({
    mainWindow: () => (state.destroyed ? null : win),
    requestSave: (_win, requestId) => void requests.push(requestId),
    ask: (_win, { quits, pageGone, signal }) =>
      new Promise((resolve, reject) => {
        const fail = (): void => reject(new Error('No dialog'))
        dialogs.push({ quits, pageGone, signal, answer: resolve, fail })
        signal.addEventListener('abort', () => resolve('stay'))
      }),
    closingQuits: platform !== 'darwin',
    quit: app.quit,
    changeLost: () => void events.push('change lost')
  })
  const restart = vi.fn()
  const focus = createMainWindowFocus({
    mainWindow: () => (state.destroyed ? null : win),
    recoveryWindow: () => null,
    startupFinished: () => true,
    quitBeganAt: () => state.quitBeganAt,
    now: () => performance.now(),
    create: () => win,
    navigate: () => {},
    restart
  })
  const settle = () => vi.advanceTimersByTimeAsync(0)
  return {
    app,
    calls,
    dialogs,
    events,
    focus,
    gate,
    requests,
    restart,
    settle,
    state,
    win,
    type: () => {
      state.unsaved = true
      gate.reportUnsaved(true)
    },
    // The page's answer to the newest request.
    answer: async (saved: boolean) => {
      if (saved) state.unsaved = false
      gate.answerSave(requests[requests.length - 1], saved)
      await settle()
    }
  }
}

beforeEach(() => {
  vi.useFakeTimers({
    toFake: [
      'setTimeout',
      'clearTimeout',
      'setInterval',
      'clearInterval',
      'setImmediate',
      'clearImmediate',
      'performance'
    ]
  })
})
afterEach(() => {
  vi.useRealTimers()
})

function withNote(options?: Parameters<typeof fakeApp>[0]) {
  const fake = fakeApp(options)
  fake.gate.reportUnsaved(false)
  fake.type()
  return fake
}

describe('a quit with an unsaved note', () => {
  it('tears nothing down until the note is saved, then exits with no dialog', async () => {
    const { app, answer, dialogs, events, requests, state } = withNote()

    app.quit()
    expect(requests).toHaveLength(1)
    expect(events).toEqual([])

    await answer(true)
    expect(events).toEqual(['torn down', 'closed'])
    expect(state.exited).toBe(true)
    expect(dialogs).toEqual([])
  })

  it('asks the page even when it last reported nothing unsaved', async () => {
    const { app, answer, events, gate, requests, state } = fakeApp()
    gate.reportUnsaved(false)
    // Typed, and the report has not arrived yet.
    state.unsaved = true

    app.quit()
    expect(requests).toHaveLength(1)
    await answer(true)
    expect(events).toEqual(['torn down', 'closed'])
  })

  it('goes on at once while no page has reported', () => {
    const { app, events, requests } = fakeApp()
    app.quit()
    expect(requests).toEqual([])
    expect(events).toEqual(['torn down', 'closed'])
  })

  it('closes the window even when text was typed after the answer', async () => {
    const { app, events, gate, requests, settle, state } = withNote()
    app.quit()
    gate.answerSave(requests[0], true)
    await settle()
    expect(events).toEqual(['torn down', 'closed'])
    expect(state.exited).toBe(true)
  })

  it('exits without the change when the save fails and the Operator gives it up', async () => {
    const { app, answer, dialogs, events, settle, state } = withNote()
    app.quit()
    await answer(false)
    expect(dialogs).toHaveLength(1)
    expect(dialogs[0].quits).toBe(true)
    expect(events).toEqual([])

    dialogs[0].answer('lose')
    await settle()
    expect(events).toEqual(['change lost', 'torn down', 'closed'])
    expect(state.exited).toBe(true)
  })

  it('leaves everything as it was after Stay, and a later quit works', async () => {
    const { app, answer, dialogs, events, requests, settle, state } = withNote()
    app.quit()
    await answer(false)
    dialogs[0].answer('stay')
    await settle()
    await vi.advanceTimersByTimeAsync(60_000)

    expect(events).toEqual([])
    expect(state).toMatchObject({ destroyed: false, tornDown: false, quitBeganAt: null })

    app.quit()
    expect(requests).toHaveLength(2)
    await answer(true)
    expect(events).toEqual(['torn down', 'closed'])
  })

  it('asks the Operator when the page does not answer in time', async () => {
    const { app, dialogs, events, gate, requests, settle } = withNote()
    app.quit()
    await vi.advanceTimersByTimeAsync(SAVE_ANSWER_MS - 1)
    expect(dialogs).toEqual([])
    await vi.advanceTimersByTimeAsync(1)
    expect(dialogs).toHaveLength(1)
    // A page that hangs may come back, and still holds the text.
    expect(dialogs[0].pageGone).toBe(false)
    // Too late to count: the dialog is up.
    gate.answerSave(requests[0], true)
    await settle()
    expect(events).toEqual([])
  })

  // A process that was blocked past the limit runs one timer callback before it reads the answer.
  it('reads an answer that was held up while this process was blocked', async () => {
    const { answer, app, dialogs, state } = withNote()
    app.quit()
    await vi.advanceTimersToNextTimerAsync()
    expect(dialogs).toEqual([])
    await answer(true)
    expect(state.exited).toBe(true)
  })

  it('quits a page that hangs with nothing unsaved, with no dialog', async () => {
    const { app, dialogs, events, gate } = fakeApp()
    gate.reportUnsaved(false)
    app.quit()
    await vi.advanceTimersByTimeAsync(SAVE_ANSWER_MS)
    expect(dialogs).toEqual([])
    expect(events).toEqual(['destroyed', 'torn down'])
  })

  it('starts one save for a quit asked for twice', async () => {
    const { app, answer, dialogs, requests } = withNote()
    app.quit()
    app.quit()
    await answer(false)
    app.quit()
    expect(requests).toHaveLength(1)
    expect(dialogs).toHaveLength(1)
  })

  // Windows and systemd-logind end an app 5 seconds after they asked it to close.
  it('gives the page less time than a session that ends gives the app', () => {
    expect(SAVE_ANSWER_MS).toBeLessThan(5000)
  })

  it('stops waiting for a page that has crashed, and says that the page is gone', async () => {
    const { app, dialogs, gate, settle, win } = withNote()
    app.quit()
    gate.rendererReplaced(win)
    await settle()
    expect(dialogs).toHaveLength(1)
    expect(dialogs[0].pageGone).toBe(true)
  })

  it('takes a dialog that could not open as Stay, and a later quit works', async () => {
    const { app, answer, dialogs, events, settle, state } = withNote()
    app.quit()
    await answer(false)
    dialogs[0].fail()
    await settle()
    expect(events).toEqual([])
    expect(state.destroyed).toBe(false)

    app.quit()
    await answer(true)
    expect(events).toEqual(['torn down', 'closed'])
  })

  // A reload raises will-prevent-unload too, and must not drop the text.
  it('lets the page refuse to unload until the quit is decided, and after Stay', async () => {
    const { app, answer, dialogs, gate, settle, win } = withNote()
    expect(gate.mayUnload(win)).toBe(false)
    app.quit()
    expect(gate.mayUnload(win)).toBe(false)
    await answer(false)
    expect(gate.mayUnload(win)).toBe(false)
    dialogs[0].answer('stay')
    await settle()
    expect(gate.mayUnload(win)).toBe(false)
  })

  it('does not wait for the page of a reloaded window until it reports', () => {
    const { app, gate, requests, state, win } = withNote()
    state.unsaved = false
    gate.rendererReplaced(win)
    app.quit()
    expect(requests).toEqual([])
  })
})

describe('a launch during the save step', () => {
  it('focuses the window however long the dialog is open, and after Stay', async () => {
    const { app, answer, calls, dialogs, focus, restart, settle } = withNote()
    app.quit()
    focus.focusOrCreate()
    expect(calls).toEqual({ show: 1, focus: 1 })

    await answer(false)
    await vi.advanceTimersByTimeAsync(STUCK_QUIT_MS * 3)
    focus.focusOrCreate()
    expect(calls).toEqual({ show: 2, focus: 2 })

    dialogs[0].answer('stay')
    await settle()
    await vi.advanceTimersByTimeAsync(STUCK_QUIT_MS * 3)
    focus.focusOrCreate()
    expect(calls).toEqual({ show: 3, focus: 3 })
    expect(restart).not.toHaveBeenCalled()
  })

  it('counts the 10 seconds from the end of the save step', async () => {
    const { app, answer, dialogs, settle, state } = withNote()
    app.quit()
    await answer(false)
    await vi.advanceTimersByTimeAsync(STUCK_QUIT_MS)
    const decided = performance.now()
    dialogs[0].answer('lose')
    await settle()
    expect(state.quitBeganAt).toBe(decided)
  })
})

describe('closing the window', () => {
  it('saves first, then closes and quits', async () => {
    const { answer, events, win } = withNote()
    win.close()
    expect(events).toEqual([])
    await answer(true)
    expect(events).toEqual(['closed', 'torn down'])
  })

  it('quits when the change is given up, and keeps the window after Stay', async () => {
    const { answer, dialogs, events, settle, win } = withNote()
    win.close()
    await answer(false)
    expect(dialogs[0].quits).toBe(true)
    dialogs[0].answer('stay')
    await settle()
    expect(events).toEqual([])

    win.close()
    await answer(false)
    dialogs[1].answer('lose')
    await settle()
    expect(events).toEqual(['change lost', 'torn down', 'closed'])
  })

  it('closes only the window on macOS, and says so', async () => {
    const { answer, dialogs, events, settle, win } = withNote({ platform: 'darwin' })
    win.close()
    await answer(false)
    expect(dialogs[0].quits).toBe(false)
    dialogs[0].answer('lose')
    await settle()
    expect(events).toEqual(['change lost', 'closed'])
  })

  it('asks once when the window is closed again meanwhile', async () => {
    const { answer, dialogs, requests, win } = withNote()
    win.close()
    win.close()
    expect(requests).toHaveLength(1)
    await answer(false)
    win.close()
    expect(requests).toHaveLength(1)
    expect(dialogs).toHaveLength(1)
  })

  it('becomes a quit when one is asked for meanwhile', async () => {
    const { app, answer, events, win } = withNote({ platform: 'darwin' })
    win.close()
    app.quit()
    await answer(true)
    expect(events).toEqual(['torn down', 'closed'])
  })
})

describe('a quit nobody can answer a dialog for', () => {
  it('saves and exits', async () => {
    const { answer, events, gate } = withNote()
    gate.quitUnattended()
    expect(events).toEqual([])
    await answer(true)
    expect(events).toEqual(['torn down', 'closed'])
  })

  it.each([
    ['fails', ['torn down', 'closed'], (fake: ReturnType<typeof withNote>) => fake.answer(false)],
    // The window goes first: a page that hangs would stay open over the closed database.
    ['has no answer', ['destroyed', 'torn down'], () => vi.advanceTimersByTimeAsync(SAVE_ANSWER_MS)]
  ])('exits without the change, and with no dialog, when the save %s', async (_, after, end) => {
    const fake = withNote()
    fake.gate.quitUnattended()
    await end(fake)
    expect(fake.dialogs).toEqual([])
    expect(fake.events).toEqual(['change lost', ...after])
  })

  it('takes away a dialog that is open', async () => {
    const { app, answer, dialogs, events, gate, settle } = withNote()
    app.quit()
    await answer(false)
    gate.quitUnattended()
    await settle()
    expect(dialogs[0].signal.aborted).toBe(true)
    expect(events).toEqual(['change lost', 'torn down', 'closed'])
  })

  it('quits the app on macOS when only its window was closing', async () => {
    const { answer, events, gate, win } = withNote({ platform: 'darwin' })
    win.close()
    gate.quitUnattended()
    await answer(true)
    expect(events).toEqual(['torn down', 'closed'])
  })

  it('saves without quitting when the session only may end', async () => {
    const { answer, events, gate, requests, state } = withNote()
    gate.saveNow()
    expect(requests).toHaveLength(1)
    await answer(true)
    expect(events).toEqual([])
    expect(state.destroyed).toBe(false)
  })
})

describe('an update install', () => {
  // electron-updater starts the installer and quits in a setImmediate.
  const installer = (fake: ReturnType<typeof withNote>, starts = true) =>
    vi.fn(() => {
      fake.events.push('installer')
      if (starts) setImmediate(fake.app.quit)
    })

  it('starts the installer only once the note is saved', async () => {
    const fake = withNote()
    const install = installer(fake)
    fake.gate.beforeInstall(install)
    expect(install).not.toHaveBeenCalled()
    await fake.answer(true)
    await fake.answer(true)
    expect(fake.events).toEqual(['installer', 'torn down', 'closed'])
  })

  it('does not start it after Stay', async () => {
    const fake = withNote()
    const install = installer(fake)
    fake.gate.beforeInstall(install)
    await fake.answer(false)
    fake.dialogs[0].answer('stay')
    await fake.settle()
    expect(install).not.toHaveBeenCalled()
    expect(fake.events).toEqual([])
  })

  it('saves again at the quit of the installer once the change was given up', async () => {
    const fake = withNote()
    fake.gate.beforeInstall(installer(fake))
    await fake.answer(false)
    fake.dialogs[0].answer('lose')
    await fake.settle()
    expect(fake.requests).toHaveLength(2)
    expect(fake.events).toEqual(['change lost', 'installer'])
    await fake.answer(true)
    expect(fake.dialogs).toHaveLength(1)
    expect(fake.events).toEqual(['change lost', 'installer', 'torn down', 'closed'])
  })

  it('opens no dialog when the save fails at the quit of the installer', async () => {
    const fake = withNote()
    fake.gate.beforeInstall(installer(fake))
    await fake.answer(true)
    fake.type()
    await fake.answer(false)
    expect(fake.dialogs).toEqual([])
    expect(fake.events).toEqual(['installer', 'change lost', 'torn down', 'closed'])
    expect(fake.state.exited).toBe(true)
  })

  it('closes the window of a page that hangs before anything is torn down', async () => {
    const fake = withNote()
    fake.gate.beforeInstall(installer(fake))
    await vi.advanceTimersByTimeAsync(SAVE_ANSWER_MS)
    fake.dialogs[0].answer('lose')
    await fake.settle()
    expect(fake.requests).toHaveLength(1)
    expect(fake.events).toEqual(['change lost', 'installer', 'destroyed', 'torn down'])
  })

  it('does not start over a quit that is still being decided', async () => {
    const fake = withNote()
    const install = installer(fake)
    fake.app.quit()
    fake.gate.beforeInstall(install)
    expect(fake.requests).toHaveLength(1)
    await fake.answer(true)
    expect(install).not.toHaveBeenCalled()
    expect(fake.events).toEqual(['torn down', 'closed'])
  })

  it('gives way to a signal, which quits without the installer', async () => {
    const fake = withNote()
    const install = installer(fake)
    fake.gate.beforeInstall(install)
    fake.gate.quitUnattended()
    await fake.answer(true)
    expect(install).not.toHaveBeenCalled()
    expect(fake.events).toEqual(['torn down', 'closed'])
  })

  it('asks again at the next quit when the installer did not start', async () => {
    const fake = withNote()
    fake.gate.beforeInstall(installer(fake, false))
    await fake.answer(false)
    fake.dialogs[0].answer('lose')
    await fake.settle()
    await fake.settle()
    fake.app.quit()
    expect(fake.requests).toHaveLength(2)
    await fake.answer(false)
    expect(fake.dialogs).toHaveLength(2)
    expect(fake.events).toEqual(['change lost', 'installer'])
  })
})

// No unit test can run src/main/index.ts, so its use of the module is read.
describe('src/main/index.ts', () => {
  const boot = readFileSync(join(process.cwd(), 'src/main/index.ts'), 'utf-8')

  function block(opening: string, closing: string): string {
    expect(boot.split(opening)).toHaveLength(2)
    const start = boot.indexOf(opening)
    const end = boot.indexOf(closing, start)
    // Without this, a closing text that is gone would hand back most of the file.
    expect(end).toBeGreaterThan(start)
    return boot.slice(start, end)
  }

  it('runs no quit step before the save step has decided', () => {
    const quit = block("  app.on('before-quit', async (event) => {", '\n  })')
    const code = quit
      .split('\n')
      .slice(1)
      .map((line) => line.trim())
      .filter((line) => line && !line.startsWith('//'))
    expect(code.slice(0, 5)).toEqual([
      'if (!saveBeforeQuit.quitRequested()) {',
      'event.preventDefault()',
      'return',
      '}',
      'markCleanExit(sessionLogDir())'
    ])
    expect(quit).toContain('setTimeout(destroyWindowsLeftOpen, QUIT_CLOSE_MS)')
  })

  it('destroys every window that a quit leaves open for 2 seconds', () => {
    expect(boot).toContain('const QUIT_CLOSE_MS = 2000\n')
    expect(block('function destroyWindowsLeftOpen(', '\n}')).toBe(
      'function destroyWindowsLeftOpen(): void {\n' +
        '  for (const contents of electronWebContents.getAllWebContents()) {\n' +
        '    BrowserWindow.fromWebContents(contents)?.destroy()\n' +
        '  }'
    )
  })

  it('asks the page to save, and hears its reports, its answers and its end', () => {
    const gate = block('const saveBeforeQuit = createSaveBeforeQuit', '\n})')
    expect(gate).toContain('sendEvent(win.webContents, IPC_CHANNELS.SAVE_NOTES, { requestId })')
    expect(gate).toContain('ask: askAboutUnsavedNote,')
    expect(gate).toContain("closingQuits: process.platform !== 'darwin',")
    expect(block('      registerIpcHandlers({', '\n      })')).toContain(
      '\n        noteSaves: saveBeforeQuit,'
    )
    expect(block("  win.webContents.on('did-navigate'", '\n  })')).toContain(
      '\n    saveBeforeQuit.rendererReplaced(win)'
    )
    expect(boot).toContain(
      "\n  win.webContents.on('render-process-gone', () => saveBeforeQuit.rendererReplaced(win))\n"
    )
  })

  it('asks before the main window closes, and unloads a page that the quit has released', () => {
    expect(block("  win.on('close', (event) => {\n    if (!save", '\n  })')).toContain(
      'if (!saveBeforeQuit.closeRequested(win)) event.preventDefault()'
    )
    expect(block("  contents.on('will-prevent-unload'", '\n  })')).toContain(
      'if (saveBeforeQuit.mayUnload(BrowserWindow.fromWebContents(contents))) event.preventDefault()'
    )
    // Below it, the handler would be set for the guests and not for the window's own page.
    const created = block("app.on('web-contents-created'", '\n})')
    const guestsOnly = created.indexOf("if (contents.getType() !== 'webview') return")
    expect(guestsOnly).toBeGreaterThan(-1)
    expect(created.indexOf("contents.on('will-prevent-unload'")).toBeLessThan(guestsOnly)
  })

  it('offers to lose the change or stay, with Stay as the default and for Escape', () => {
    const ask = block('async function askAboutUnsavedNote(', '\n}')
    expect(ask).toContain(
      "buttons: [quits ? 'Quit and lose the change' : 'Close and lose the change', 'Stay']"
    )
    expect(ask).toContain('defaultId: 1')
    expect(ask).toContain('cancelId: 1')
    expect(ask).toContain("return response === 0 ? 'lose' : 'stay'")
    expect(ask).toContain("\n    message: 'This note has changes that could not be saved',")
    // Without it a signal could not take the dialog away.
    expect(ask).toContain('\n    signal\n  })')
  })

  it('says that the note keeps the text only while its page is there', () => {
    const ask = block('async function askAboutUnsavedNote(', '\n}')
    expect(ask).toContain('detail: pageGone ? lost : `${lost} ${stay}`,')
    const [lost, stay] = ask.slice(ask.indexOf('const lost =')).split('const stay =')
    expect(lost).not.toContain('keeps your text')
    expect(stay.match(/keeps your text/g)).toHaveLength(2)
  })

  it('takes a signal and the end of the session as quits nobody can answer', () => {
    const ready = boot.indexOf('.whenReady()')
    const signals = boot.indexOf("for (const name of ['SIGTERM', 'SIGINT', 'SIGHUP'] as const) {")
    expect(signals).toBeGreaterThan(ready)
    expect(boot).toContain('process.once(name, () => saveBeforeQuit.quitUnattended())')
    expect(boot).toContain("win.on('query-session-end', () => saveBeforeQuit.saveNow())")
    expect(boot).toContain("win.on('session-end', () => saveBeforeQuit.quitUnattended())")
    const shutdown = block('const onShutdown =', "\n      powerMonitor.on('shutdown'")
    expect(shutdown).toContain('event.preventDefault()')
    expect(shutdown).toContain('saveBeforeQuit.quitUnattended()')
    expect(boot).toContain("\n      powerMonitor.on('shutdown', onShutdown as () => void)\n")
  })

  it('saves before an update installs', () => {
    expect(block('      registerIpcHandlers({', '\n      })')).toContain(
      'install: () => saveBeforeQuit.beforeInstall(updater.install)'
    )
  })
})
