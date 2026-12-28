// A quit or a close of the main window saves its unsaved notes first (#650). The page refuses to
// unload while a note is unsaved, so a quit that closed the database before asking it left a window
// open over a closed database. Here a quit waits until the page has answered, and nothing is torn
// down before that: src/main/index.ts runs its quit steps only once quitRequested() says true.

// Structural, not `BrowserWindow`, for the reason src/main/windowReveal.ts gives.
export interface ClosingWindow {
  isDestroyed(): boolean
  close(): void
  destroy(): void
}

// How long the page may take to answer. Shorter than the 5 seconds that Windows and systemd-logind
// give an app when the session ends.
export const SAVE_ANSWER_MS = 3000
const SAVE_ANSWER_TICK_MS = 100

export type UnsavedChoice = 'lose' | 'stay'

export interface SaveBeforeQuitDeps<W extends ClosingWindow> {
  mainWindow: () => W | null
  // Asks the window's page to save its notes and to answer with the same id.
  requestSave: (win: W, requestId: number) => void
  // The dialog over a save that failed. `quits` is false when only the window would close.
  // `pageGone` is true when the page that held the text has crashed or been replaced. An abort takes
  // the dialog away, and its answer is then not read.
  ask: (
    win: W,
    options: { quits: boolean; pageGone: boolean; signal: AbortSignal }
  ) => Promise<UnsavedChoice>
  // Whether the app quits once its last window has closed.
  closingQuits: boolean
  quit: () => void
  // The app goes on without a change that could not be saved.
  changeLost: () => void
}

export interface SaveBeforeQuit<W extends ClosingWindow> {
  // before-quit: true when the quit may go on. Otherwise it must be cancelled, and `quit` is called
  // once the notes are saved or given up.
  quitRequested(): boolean
  // The window's close event, with the same answer for that window.
  closeRequested(win: W): boolean
  // Runs an update install, which starts the installer before it quits, after the save. The quit it
  // asks for saves again but opens no dialog: "Stay" would come too late.
  beforeInstall(install: () => void): void
  // A quit nobody can answer a dialog for: a termination signal or the end of the session.
  quitUnattended(): void
  // Saves with no quit to follow, for a session that may be about to end.
  saveNow(): void
  // Whether a page that refuses to unload is to be unloaded all the same.
  mayUnload(win: W | null): boolean
  // The page's side. It reports once when it starts, then on every change.
  reportUnsaved(unsaved: boolean): void
  answerSave(requestId: number, saved: boolean): void
  // The window has a new document, or none, and its page has not reported yet.
  rendererReplaced(win: W): void
}

interface Request<W> {
  kind: 'quit' | 'close' | 'install'
  win: W
  install?: () => void
  // The installer has started, so there is nothing left to ask.
  installing: boolean
  dialog: AbortController
}

// `lost`: a change is not known to be saved. `answered`: the page still responds. `pageGone`: the
// page that held the change no longer exists.
interface SaveResult {
  lost: boolean
  answered: boolean
  pageGone: boolean
}

export function createSaveBeforeQuit<W extends ClosingWindow>(
  deps: SaveBeforeQuitDeps<W>
): SaveBeforeQuit<W> {
  let quitting = false
  let unattended = false
  // Set while an install starts its quit.
  let installing = false
  let current: Request<W> | null = null
  // The page that has reported, and what it said last. A window with no page yet has nothing to
  // save and would not answer.
  let page: { win: W; unsaved: boolean } | null = null
  const released = new WeakSet<W>()
  const waiting = new Map<number, (result: SaveResult) => void>()
  let lastRequestId = 0

  function livePage(): W | null {
    const win = deps.mainWindow()
    return win && !win.isDestroyed() && page?.win === win ? win : null
  }

  // A page that does not answer has lost something only if it last said so.
  const silent = (pageGone: boolean): SaveResult => ({
    lost: page?.unsaved ?? false,
    answered: false,
    pageGone
  })

  function save(win: W): Promise<SaveResult> {
    const requestId = ++lastRequestId
    return new Promise((resolve) => {
      const finish = (result: SaveResult): void => {
        clearInterval(timer)
        waiting.delete(requestId)
        resolve(result)
      }
      // Counted in ticks, because this process can be blocked, for example by a database another
      // program holds. However long that took, it is one tick, and an answer that waited behind it
      // is read before the time is up.
      let ticks = SAVE_ANSWER_MS / SAVE_ANSWER_TICK_MS
      const timer = setInterval(() => {
        ticks -= 1
        if (ticks === 0) finish(silent(false))
      }, SAVE_ANSWER_TICK_MS)
      waiting.set(requestId, finish)
      deps.requestSave(win, requestId)
    })
  }

  // One request at a time. A later quit takes over a close that is still being decided, and an
  // unattended one takes over an install too.
  function begin(kind: Request<W>['kind'], win: W, install?: () => void): void {
    const request: Request<W> = { kind, win, install, installing, dialog: new AbortController() }
    current = request
    void decide(request)
  }

  async function decide(request: Request<W>): Promise<void> {
    const { win } = request
    const result = await save(win)
    if (result.lost && !unattended && !request.installing && !win.isDestroyed()) {
      const quits = request.kind !== 'close' || deps.closingQuits
      const choice = await deps
        .ask(win, { quits, pageGone: result.pageGone, signal: request.dialog.signal })
        .catch((): UnsavedChoice => 'stay')
      if (choice === 'stay' && !unattended) {
        current = null
        return
      }
    }
    if (result.lost) deps.changeLost()
    current = null
    goOn(request, result)
  }

  function goOn({ kind, win, install }: Request<W>, { lost, answered }: SaveResult): void {
    if (kind === 'install') {
      installing = true
      install?.()
      // electron-updater quits in a setImmediate of its own, which runs before this one. An
      // install that did not start leaves the next quit to ask again.
      setImmediate(() => {
        installing = false
      })
      // After the installer has started, because closing the last window quits.
      if (!answered) win.destroy()
      return
    }
    if (kind === 'quit' || (lost && deps.closingQuits)) quitting = true
    else released.add(win)
    // A page that did not answer may never answer its close either.
    if (!answered) win.destroy()
    else if (!quitting) win.close()
    if (quitting) deps.quit()
  }

  return {
    quitRequested() {
      if (quitting) return true
      if (current) {
        if (current.kind === 'close') current.kind = 'quit'
        return false
      }
      const win = livePage()
      if (win) {
        begin('quit', win)
        return false
      }
      quitting = true
      return true
    },

    closeRequested(win) {
      if (quitting || released.has(win) || livePage() !== win) return true
      if (!current) begin('close', win)
      return false
    },

    beforeInstall(install) {
      if (quitting || current) return
      const win = livePage()
      if (win) begin('install', win, install)
      else install()
    },

    quitUnattended() {
      unattended = true
      if (!current) {
        deps.quit()
        return
      }
      current.kind = 'quit'
      current.dialog.abort()
    },

    saveNow() {
      const win = livePage()
      if (win) void save(win)
    },

    mayUnload(win) {
      return quitting || (win !== null && released.has(win))
    },

    reportUnsaved(unsaved) {
      const win = deps.mainWindow()
      if (win) page = { win, unsaved }
    },

    answerSave(requestId, saved) {
      waiting.get(requestId)?.({ lost: !saved, answered: true, pageGone: false })
    },

    rendererReplaced(win) {
      if (page?.win !== win) return
      const result = silent(true)
      page = null
      for (const finish of [...waiting.values()]) finish(result)
    }
  }
}
