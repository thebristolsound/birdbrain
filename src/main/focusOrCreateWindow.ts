// What a second launch, a deep link and the macOS dock click do to the main window (#642, #650):
// focus the one that is open, or open one when the app is running without it. A hidden
// background-render or PDF-export window can keep the app alive with no main window, so the
// helper asks only for the windows it is given and never searches BrowserWindow.getAllWindows().

// Structural, not `BrowserWindow`, for the reason src/main/windowReveal.ts gives.
export interface FocusableWindow {
  isDestroyed(): boolean
  isMinimized(): boolean
  restore(): void
  show(): void
  focus(): void
  once(event: 'show', listener: () => void): unknown
  webContents: { isLoading(): boolean }
}

export interface MainWindowFocusDeps<W extends FocusableWindow, T> {
  mainWindow: () => W | null
  // The database recovery window, which startup opens in place of the main window.
  recoveryWindow: () => FocusableWindow | null
  // False until startup has opened the main window: before that the database may not be open.
  startupFinished: () => boolean
  quitBegun: () => boolean
  // Opens the main window and registers it. The window shows itself (revealWhenReady).
  create: () => W
  navigate: (win: W, target: T) => void
}

export interface MainWindowFocus<W extends FocusableWindow, T> {
  focusOrCreate(): void
  // Sends the target to the main window, or holds it until that window's renderer has loaded.
  // The last target wins.
  navigateWhenLoaded(target: T): void
  // Called on each did-finish-load of a main window.
  rendererLoaded(win: W): void
}

export function createMainWindowFocus<W extends FocusableWindow, T>(
  deps: MainWindowFocusDeps<W, T>
): MainWindowFocus<W, T> {
  // A window opened here that has not been shown yet. show() on it would show an unpainted window.
  let unrevealed: W | null = null
  const loaded = new WeakSet<W>()
  let pendingNavigate: T | null = null

  function liveMainWindow(): W | null {
    const win = deps.mainWindow()
    return win && !win.isDestroyed() ? win : null
  }

  function openWindow(): FocusableWindow | null {
    const main = liveMainWindow()
    if (main) return main
    const recovery = deps.recoveryWindow()
    return recovery && !recovery.isDestroyed() ? recovery : null
  }

  return {
    focusOrCreate() {
      const open = openWindow()
      if (!open) {
        if (!deps.startupFinished() || deps.quitBegun()) return
        const created = deps.create()
        unrevealed = created
        created.once('show', () => {
          if (unrevealed === created) unrevealed = null
        })
        return
      }
      if (open === unrevealed) return
      if (open.isMinimized()) open.restore()
      open.show()
      open.focus()
    },

    navigateWhenLoaded(target) {
      const win = liveMainWindow()
      if (win && loaded.has(win) && !win.webContents.isLoading()) deps.navigate(win, target)
      else pendingNavigate = target
    },

    rendererLoaded(win) {
      loaded.add(win)
      if (pendingNavigate === null) return
      const target = pendingNavigate
      pendingNavigate = null
      deps.navigate(win, target)
    }
  }
}
