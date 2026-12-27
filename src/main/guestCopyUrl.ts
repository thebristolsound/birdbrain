import { sendEvent } from '@main/ipcWrap'
import { IPC_CHANNELS } from '@shared/ipc'

// `Ctrl+C` with nothing selected copies the Capture's stored URL, but a key pressed inside a
// <webview> never reaches the document that embeds it (#915). The main process sees the guest's
// keys, so it reads what is selected in the guest and tells the embedding renderer when that is
// nothing. The key itself is left alone, so Chromium still copies a selection.

interface GuestKey {
  type: string
  key: string
  shift: boolean
  control: boolean
  alt: boolean
  meta: boolean
  isAutoRepeat: boolean
}

interface GuestDebugger {
  attach(protocolVersion: string): void
  detach(): void
  sendCommand(method: string, params?: object): Promise<unknown>
}

// Structural, not `WebContents`, so it is testable without a guest. A webview's WebContents
// satisfies it.
export interface CopyUrlGuest {
  readonly id: number
  readonly hostWebContents: {
    isDestroyed(): boolean
    send(channel: string, ...args: unknown[]): void
  } | null
  readonly debugger: GuestDebugger
  isDestroyed(): boolean
  on(event: 'before-input-event', listener: (event: unknown, input: GuestKey) => void): unknown
}

// True only when a copy in the guest's main document would copy nothing. A focused frame hides
// its own selection from this document, so it counts as one. `isCollapsed` is true for a
// selection inside a shadow tree, which is why the text is read as well. A focused element that
// cannot itself take focus holds a closed shadow tree, where the field with the focus is unknown.
export const NOTHING_SELECTED = `(() => {
  const selection = getSelection()
  if (selection && (!selection.isCollapsed || String(selection) !== '')) return false
  let focused = document.activeElement
  while (focused?.shadowRoot?.activeElement) focused = focused.shadowRoot.activeElement
  if (!focused) return true
  if (focused.isContentEditable) return false
  if (focused === document.body) return true
  if (focused.tabIndex < 0 && !focused.hasAttribute('tabindex')) return false
  return !focused.matches('input, textarea, iframe, frame, object, embed')
})()`

// Scripting is off in the evidence viewers, which also blocks `executeJavaScript`; evaluation
// over the DevTools protocol is exempt (see pdfExport.ts). The Wayback guest runs the page's own
// scripts, so the read happens in an isolated world, where they cannot replace `getSelection`.
async function nothingSelected(dbg: GuestDebugger): Promise<boolean> {
  dbg.attach('1.3')
  try {
    const { frameTree } = (await dbg.sendCommand('Page.getFrameTree')) as {
      frameTree: { frame: { id: string } }
    }
    const { executionContextId } = (await dbg.sendCommand('Page.createIsolatedWorld', {
      frameId: frameTree.frame.id,
      worldName: 'birdbrain-copy-url'
    })) as { executionContextId: number }
    const { result } = (await dbg.sendCommand('Runtime.evaluate', {
      expression: NOTHING_SELECTED,
      contextId: executionContextId,
      returnByValue: true
    })) as { result: { value?: unknown } }
    return result.value === true
  } finally {
    dbg.detach()
  }
}

/**
 * Sends `event:guestCopyUrl` to the guest's host when the copy keys go down in the guest with
 * nothing selected there. A selection that cannot be read counts as one, and sends nothing.
 */
export function forwardGuestCopyUrl(guest: CopyUrlGuest): void {
  let reading = false
  guest.on('before-input-event', (_event, input) => {
    if (input.type !== 'keyDown' || input.isAutoRepeat || input.key.toLowerCase() !== 'c') return
    if (input.shift || input.alt || !(input.control || input.meta)) return
    // The debugger takes one session at a time, and the read in flight answers for both presses.
    if (reading) return
    reading = true
    void nothingSelected(guest.debugger)
      .catch(() => false)
      .then((nothing) => {
        reading = false
        if (!nothing || guest.isDestroyed()) return
        const host = guest.hostWebContents
        if (!host || host.isDestroyed()) return
        sendEvent(host, IPC_CHANNELS.GUEST_COPY_URL, { guestWebContentsId: guest.id })
      })
  })
}
