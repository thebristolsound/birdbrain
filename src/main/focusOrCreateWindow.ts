// What a second launch, a deep link and the macOS dock click do to the main window (#642, #650):
// focus the one that is open, or open one when the app is running without it. A hidden
// background-render or PDF-export window can keep the app alive with no main window, so the
// helper asks only for the windows it is given and never searches BrowserWindow.getAllWindows().
// A copy whose quit has begun opens nothing. Stuck in that quit, it still holds the single-instance
// lock, so every launch would end in silence: a late one replaces it with a fresh copy instead.

import { DEEP_LINK_SCHEME } from '@main/services/deepLink'

// Structural, not `BrowserWindow`, for the reason src/main/windowReveal.ts gives.
export interface FocusableWindow {
  isDestroyed(): boolean
  isMinimized(): boolean
  restore(): void
  show(): void
  focus(): void
  once(event: 'show', listener: () => void): unknown
}

// How long a quit may take before a launch treats the copy as stuck in it.
export const STUCK_QUIT_MS = 10_000

// How long a window opened here may stay unshown before a launch shows it anyway.
const REVEAL_WAIT_MS = 5000

export interface MainWindowFocusDeps<W extends FocusableWindow, T> {
  mainWindow: () => W | null
  // The database recovery window, which startup opens in place of the main window.
  recoveryWindow: () => FocusableWindow | null
  // False until startup has opened the main window: before that the database may not be open.
  startupFinished: () => boolean
  // When the quit began, on the clock of `now`, or null while none has.
  quitBeganAt: () => number | null
  now: () => number
  // Opens the main window and registers it. The window shows itself (revealWhenReady).
  create: () => W
  navigate: (win: W, target: T) => void
  // Starts a fresh copy, which opens on the deep link, and ends this one.
  restart: (deepLink: string | null) => void
}

export interface MainWindowFocus<W extends FocusableWindow, T> {
  // `deepLink` is the birdbrain:// URL the launch carried, if any.
  focusOrCreate(deepLink?: string | null): void
  // Sends the target to the main window, or holds it until that window's renderer asks for it.
  // The last target wins. Once a quit has begun it does neither: a fresh copy gets the link through
  // `restart`.
  navigateWhenReady(target: T): void
  // The main window's renderer asks for the held target, once it has restored its start route. A
  // target sent before that is lost: the renderer opens the start route over it.
  takeTarget(): T | null
  // The window has a new document, whose renderer has not asked yet.
  rendererReplaced(win: W): void
}

// Every argument this copy was started with but its own deep link, which it has already followed,
// and then the new one.
export function restartArguments(argv: string[], deepLink: string | null): string[] {
  const kept = argv.slice(1).filter((arg) => !arg.startsWith(`${DEEP_LINK_SCHEME}://`))
  return deepLink === null ? kept : [...kept, deepLink]
}

// The AppImage file this process runs from, or null when it runs from anywhere else. APPIMAGE alone
// does not say so: a process started from another AppImage inherits that one's.
export function runningAppImage(env: NodeJS.ProcessEnv, execPath: string): string | null {
  const { APPIMAGE, APPDIR } = env
  return APPIMAGE && APPDIR && execPath.startsWith(`${APPDIR}/`) ? APPIMAGE : null
}

// Starts an AppImage once this copy is gone, as `sh -c START_AFTER_EXIT <file> <args>` with a pipe
// from this copy as its input: `read` ends when the pipe closes. app.relaunch cannot do it. It
// waits in a process started from the AppImage's mount, which goes away with this copy.
// The fresh copy inherits descriptors this one had open in the old mount, so that mount stays until
// the fresh copy ends.
export const START_AFTER_EXIT = 'read -r _; exec "$0" "$@" </dev/null'

export function createMainWindowFocus<W extends FocusableWindow, T>(
  deps: MainWindowFocusDeps<W, T>
): MainWindowFocus<W, T> {
  // A window opened here that has not been shown yet. show() on it would show an unpainted window.
  // A renderer that never paints never shows it, so this holds only for REVEAL_WAIT_MS.
  let unrevealed: { win: W; since: number } | null = null
  // Windows whose renderer has asked for its target, and so follows one that is sent.
  const ready = new WeakSet<W>()
  let pendingNavigate: T | null = null
  let restarted = false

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
    focusOrCreate(deepLink = null) {
      const quitBeganAt = deps.quitBeganAt()
      if (quitBeganAt !== null) {
        if (restarted || deps.now() - quitBeganAt <= STUCK_QUIT_MS) return
        restarted = true
        deps.restart(deepLink)
        return
      }
      const open = openWindow()
      if (!open) {
        if (!deps.startupFinished()) return
        const created = deps.create()
        unrevealed = { win: created, since: deps.now() }
        created.once('show', () => {
          if (unrevealed?.win === created) unrevealed = null
        })
        return
      }
      if (open === unrevealed?.win && deps.now() - unrevealed.since <= REVEAL_WAIT_MS) return
      if (open.isMinimized()) open.restore()
      open.show()
      open.focus()
    },

    navigateWhenReady(target) {
      if (deps.quitBeganAt() !== null) return
      const win = liveMainWindow()
      if (win && ready.has(win)) deps.navigate(win, target)
      else pendingNavigate = target
    },

    takeTarget() {
      const win = liveMainWindow()
      if (win) ready.add(win)
      const target = pendingNavigate
      pendingNavigate = null
      return target
    },

    rendererReplaced(win) {
      ready.delete(win)
    }
  }
}
