import { queryOptions, type QueryClient } from '@tanstack/react-query'
import type { LaunchedBrowserOption, LaunchedBrowserStatus } from '@shared/types'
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

// Browsers left running from an earlier run (state 13). Read once at startup; Check again
// refetches it.
export const leftoverBrowsersQueryOptions = queryOptions({
  queryKey: queryKeys.leftoverBrowsers,
  queryFn: () => birdbrain.launchedBrowser.checkLeftovers(),
  staleTime: Infinity
})

// Main opens the file dialog and checks the file; null when the Operator cancels.
export function chooseBrowserExecutable(): Promise<LaunchedBrowserOption | null> {
  return birdbrain.launchedBrowser.chooseExecutable()
}

// Resolves once the browser is open and its Capture Session runs. A refusal rejects with an
// Error that keeps main's code, for the start dialog's cards. A Persona's id launches the browser
// on that Persona's browser profile.
export function launchBrowser(
  executablePath: string,
  personaId?: string
): Promise<LaunchedBrowserStatus> {
  return personaId === undefined
    ? birdbrain.launchedBrowser.launch(executablePath)
    : birdbrain.launchedBrowser.launch(executablePath, personaId)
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
