import { queryOptions, type QueryClient } from '@tanstack/react-query'
import type {
  LaunchedBrowserLaunchOptions,
  LaunchedBrowserOption,
  LaunchedBrowserStatus,
  LogEntry
} from '@shared/types'
import { refusalCode } from '@shared/ipc'
import { queryKeys } from '@renderer/lib/api/keys'
import { birdbrain } from '@renderer/lib/birdbrain'

// The launched browser (#1831). Main pushes each status change, and useServerStatus writes it
// into this query, so the query fetches only to start from.
export const launchedBrowserStatusQueryOptions = queryOptions({
  queryKey: queryKeys.launchedBrowserStatus,
  queryFn: () => birdbrain.launchedBrowser.status()
})

// Main pushes each status change to every Birdbrain window, so the query is kept from the event,
// not refetched. An open browser has had its version saved, which the found-browsers list shows.
export function followLaunchedBrowserStatus(client: QueryClient): () => void {
  return window.birdbrain.onLaunchedBrowserStatus((status) => {
    client.setQueryData(queryKeys.launchedBrowserStatus, status)
    if (status.state === 'open') {
      void client.invalidateQueries({ queryKey: queryKeys.launchedBrowsers })
    }
  })
}

// Whether the panel is in its own window (`1g`). Main pushes each change, as it does the status.
export const launchedBrowserPopOutQueryOptions = queryOptions({
  queryKey: queryKeys.launchedBrowserPopOut,
  queryFn: () => birdbrain.launchedBrowser.popOutState()
})

export function followLaunchedBrowserPopOut(client: QueryClient): () => void {
  return window.birdbrain.onLaunchedBrowserPopOut(({ poppedOut }) => {
    client.setQueryData(queryKeys.launchedBrowserPopOut, poppedOut)
  })
}

// Discovery asks the file system and starts no browser.
export const launchedBrowsersQueryOptions = queryOptions({
  queryKey: queryKeys.launchedBrowsers,
  queryFn: () => birdbrain.launchedBrowser.list()
})

// Why the executable saved in Settings is not listed, when Birdbrain does not support it.
export const chosenBrowserRefusalQueryOptions = queryOptions({
  queryKey: queryKeys.chosenBrowserRefusal,
  queryFn: () => birdbrain.launchedBrowser.chosenRefusal()
})

// Browsers left running from an earlier run (state 13). The start dialog's card asks on each
// opening and on Check again. The opening is in the key, so an answer from the one before never
// shows, not even when the dialog opens again while it is still fading out.
export function leftoverBrowsersQueryOptions(opening: number) {
  return queryOptions({
    queryKey: [...queryKeys.leftoverBrowsers, opening],
    queryFn: () => birdbrain.launchedBrowser.checkLeftovers(),
    staleTime: 0,
    gcTime: 0
  })
}

// Main opens the file dialog and checks the file; null when the Operator cancels.
export function chooseBrowserExecutable(): Promise<LaunchedBrowserOption | null> {
  return birdbrain.launchedBrowser.chooseExecutable()
}

// Resolves once the browser is open and its Capture Session runs. A refusal rejects with an
// Error that keeps main's code, for the start dialog's cards. A Persona's id in the options
// launches the browser on that Persona's browser profile.
export function launchBrowser(
  executablePath: string,
  options: LaunchedBrowserLaunchOptions
): Promise<LaunchedBrowserStatus> {
  return birdbrain.launchedBrowser.launch(executablePath, options)
}

export interface LaunchLogWatch {
  // Hands over the id of the entry main logged for the launch that rejected with `error`: at once,
  // or when it arrives. Main logs none for a launch it refused before it started one.
  cite: (error: unknown, onEntry: (logEntryId: string) => void) => void
  stop: () => void
}

// Whether an entry's failure is the one the launch rejected with. A cookie import logs the same
// code for a browser profile it could not fill, so the entry's error is compared too. Main gives
// an unreadable Egress its code after it logs it.
function loggedFor({ error: logged }: LogEntry, error: unknown): boolean {
  const code = (error as { code?: unknown } | null)?.code ?? null
  const loggedCode = logged?.code ?? null
  return (
    loggedCode === code ||
    (loggedCode === null && refusalCode(error, 'launchedBrowser:launch') === 'EGRESS_UNAVAILABLE')
  )
}

// Follows main's log from just before a launch. Main logs a failure before the launch rejects, so
// the launch's own entry is the last one that came before the rejection. The two cross to the
// renderer apart, so where none did, it is the first one after.
export function watchLaunchLog(): LaunchLogWatch {
  const early: LogEntry[] = []
  let take = (entry: LogEntry): void => void early.push(entry)
  const stop = window.birdbrain.onLogEntry((entry) => {
    if (entry.code === 'launchedBrowser.launch_failed') take(entry)
  })
  return {
    stop,
    cite: (error, onEntry) => {
      take = (entry) => {
        if (!loggedFor(entry, error)) return
        stop()
        onEntry(entry.id)
      }
      const own = early.filter((entry) => loggedFor(entry, error)).pop()
      if (own) take(own)
    }
  }
}

// The launch then fails as BROWSER_LAUNCH_CANCELLED.
export function cancelBrowserLaunch(): Promise<LaunchedBrowserStatus> {
  return birdbrain.launchedBrowser.cancelLaunch()
}

// Settles once the launched browser has exited, or Birdbrain has given up on it.
export function endLaunchedBrowserSession(): Promise<LaunchedBrowserStatus> {
  return birdbrain.launchedBrowser.endSession()
}

// Opens the panel in a window of its own, or shows the open one. Main refuses, with false, unless
// the launched browser is open.
export function popOutPanel(): Promise<boolean> {
  return birdbrain.launchedBrowser.popOut()
}

// Calls show() on the pop-out; whether it comes in front of the browser is the desktop's decision.
export function showPopOutWindow(): Promise<void> {
  return birdbrain.launchedBrowser.showPopOut()
}

// Closes the pop-out; the panel returns to the main window.
export function dockPanel(): Promise<void> {
  return birdbrain.launchedBrowser.dock()
}

// How Birdbrain names the browser it launched, apart from the Operator's own (S4).
export function launchedBrowserName(label: string): string {
  return `Launched ${label}`
}

// A clicked Capture of one tab (#1832). Main pushes its progress with the status, and the
// resolved status carries the result; a refusal (no browser open, or macOS) rejects with main's
// code.
export function captureLaunchedTab(
  targetId: string,
  scrollToLoad: boolean
): Promise<LaunchedBrowserStatus> {
  return birdbrain.launchedBrowser.capture(targetId, { scrollToLoad })
}

// The capture shortcut found more than one tab it could take, or none.
export function followLaunchedBrowserPickTab(open: () => void): () => void {
  return window.birdbrain.onLaunchedBrowserPickTab(open)
}
