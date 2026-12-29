import { useCallback, useLayoutEffect, useRef, useState, type RefObject } from 'react'

// Whether a stored page's guest failed to load it, for the two evidence viewers (#953). A page
// the main process refuses, or whose file cannot be read, otherwise leaves a white pane.
//
// What the <webview> element raises, from a run of the built app on Electron 45.8.2:
//   refused by main              `destroyed`, and nothing before it
//   file missing                 `did-fail-load` with -6, and no `did-navigate`
//   cancelled by request filter  `did-stop-loading` alone
//   loaded                       `did-navigate`, then `did-stop-loading`
// e2e/legacy-html-guard.spec.ts repeats the first three. A page that did load can still raise
// `did-fail-load` for its main frame when it is cut off part way, so nothing after
// `did-navigate` counts. -3 is a cancelled load, which is no failure.
const ERR_ABORTED = -3

// `fileUrl` is the address of the guest on screen, and null while the viewer shows none. A guest
// can come back under the address it had, so the address alone would not subscribe the new one.
export function useGuestLoadFailure(
  ref: RefObject<HTMLElement | null>,
  fileUrl: string | null | undefined
) {
  const [failed, setFailed] = useState(false)
  // What the load in progress has raised so far.
  const load = useRef({ committed: false, cancelled: false })

  // A layout effect: the refusal can arrive before a passive effect would subscribe, and the
  // reset has to land before a new Capture paints with the last one's message.
  useLayoutEffect(() => {
    load.current = { committed: false, cancelled: false }
    setFailed(false)
    const wv = ref.current
    if (!wv) return
    const onNavigate = () => {
      load.current.committed = true
      setFailed(false)
    }
    const onFailLoad = (e: Event) => {
      const { isMainFrame, errorCode } = e as Electron.DidFailLoadEvent
      if (!isMainFrame || load.current.committed) return
      if (errorCode === ERR_ABORTED) load.current.cancelled = true
      else setFailed(true)
    }
    const onStopLoading = () => {
      if (!load.current.committed && !load.current.cancelled) setFailed(true)
    }
    const onDestroyed = () => setFailed(true)
    wv.addEventListener('did-navigate', onNavigate)
    wv.addEventListener('did-fail-load', onFailLoad)
    wv.addEventListener('did-stop-loading', onStopLoading)
    wv.addEventListener('destroyed', onDestroyed)
    return () => {
      wv.removeEventListener('did-navigate', onNavigate)
      wv.removeEventListener('did-fail-load', onFailLoad)
      wv.removeEventListener('did-stop-loading', onStopLoading)
      wv.removeEventListener('destroyed', onDestroyed)
    }
  }, [ref, fileUrl])

  // Call before reloading the same guest: its earlier page no longer counts as this load's.
  const expectLoad = useCallback(() => {
    load.current = { committed: false, cancelled: false }
  }, [])

  return { failed, expectLoad }
}

// Covers the guest rather than replacing it: the element stays mounted for its listeners.
export function GuestLoadFailure() {
  return (
    <div
      role="status"
      data-testid="guest-load-failure"
      className="absolute inset-0 flex flex-col items-center justify-center gap-1 overflow-auto bg-canvas p-8 text-center"
    >
      <p className="text-sm text-text-muted">Couldn&apos;t open the stored page</p>
      <p className="max-w-[420px] text-xs text-text-faint">
        Birdbrain couldn&apos;t load its file. If the storage folder is on a network share, check
        that the share can be reached, then open the Capture again.
      </p>
    </div>
  )
}
