import { useCallback, useEffect } from 'react'
import type { Capture } from '@shared/types'
import { writeClipboardText } from '@renderer/lib/api/system'
import { notify } from '@renderer/lib/notify'

/**
 * Puts a capture's source URL on the clipboard.
 *
 * A plain function rather than a hook so the per-kind context-menu registry
 * (#701) can invoke it for whichever row was right-clicked, without mounting
 * anything per capture.
 *
 * `write` is the browser's clipboard unless the caller names another.
 */
export async function copyCaptureUrl(
  url: string,
  write = (text: string) => navigator.clipboard.writeText(text)
): Promise<void> {
  // Silence here would let the operator paste the previous clipboard as this
  // capture's URL (#945).
  if (url === '') {
    notify.warn('Nothing was copied: the stored URL is empty')
    return
  }
  try {
    await write(url)
    notify.success('Copied URL')
  } catch (cause) {
    // A denied clipboard permission rejects, and saying nothing reads as
    // success — the operator would paste whatever was on the clipboard before
    // and never know the URL was not it.
    notify.error("Couldn't copy the URL to your clipboard", { cause })
  }
}

/**
 * The keyboard route for {@link copyCaptureUrl}, plus the callback the capture
 * actions menu invokes. Mount once per surface: the listener is on `window`,
 * so a second mount would copy twice.
 */
export function useCopyCaptureUrl(capture: Capture | null): () => void {
  const url = capture?.url

  const copyUrl = useCallback(() => {
    if (url !== undefined) void copyCaptureUrl(url)
  }, [url])

  useEffect(() => {
    function onKeyDown(e: KeyboardEvent) {
      if (e.defaultPrevented || e.repeat || url === undefined) return
      // Cmd on macOS, Ctrl elsewhere — the same pair every other accelerator in
      // the app accepts (useCommandPalette, useCaptureSelection). Shift and Alt
      // belong to other accelerators, so they must not fall through to this one.
      if (!(e.metaKey || e.ctrlKey) || e.shiftKey || e.altKey) return
      if (e.key !== 'c' && e.key !== 'C') return
      const target = e.target as HTMLElement | null
      const tag = target?.tagName
      if (tag === 'INPUT' || tag === 'TEXTAREA' || target?.isContentEditable) return
      // Text the operator has selected on screen — a passage of the captured
      // page, a hash in the custody panel — is what they meant to copy. The URL
      // is only the fallback for the gesture that would otherwise copy nothing.
      const selection = window.getSelection()
      if (selection && !selection.isCollapsed) return
      e.preventDefault()
      void copyCaptureUrl(url)
    }
    window.addEventListener('keydown', onKeyDown)
    // A key pressed inside a page viewer's guest never reaches this window. The main process
    // sees it there, and sends this event when nothing is selected in the guest (#915). It also
    // does the write: the guest has the focus, and the browser refuses a document without it.
    const stopGuest = window.birdbrain.onGuestCopyUrl(() => {
      if (url !== undefined) void copyCaptureUrl(url, writeClipboardText)
    })
    return () => {
      window.removeEventListener('keydown', onKeyDown)
      stopGuest()
    }
  }, [url])

  return copyUrl
}
