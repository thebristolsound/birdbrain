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

// An answer that takes longer is dropped, so the URL cannot replace something copied since.
const MAX_ANSWER_MS = 1000

// False when a copy in the guest's main document would copy something. Otherwise the element with
// the focus, or true when there is none. A focused frame hides its own selection from this
// document, so it counts as one. `isCollapsed` is true for a selection inside a shadow tree,
// which is why the text is read as well.
export const NOTHING_SELECTED = `(() => {
  const selection = getSelection()
  if (selection && (!selection.isCollapsed || String(selection) !== '')) return false
  let focused = document.activeElement
  while (focused?.shadowRoot?.activeElement) focused = focused.shadowRoot.activeElement
  if (!focused) return true
  if (focused.isContentEditable) return false
  return focused.matches('input, textarea, iframe, frame, object, embed') ? false : focused
})()`

// A page cannot see a closed shadow root, which may hold the field or frame that has the focus.
// The DevTools protocol can, and `DOM.describeNode` needs no domain enabled.
async function hasClosedRoot(dbg: GuestDebugger, objectId: string): Promise<boolean> {
  const { node } = (await dbg.sendCommand('DOM.describeNode', { objectId })) as {
    node: { shadowRoots?: { shadowRootType?: string }[] }
  }
  return node.shadowRoots?.some((root) => root.shadowRootType === 'closed') ?? false
}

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
      contextId: executionContextId
    })) as { result: { value?: unknown; objectId?: string } }
    if (result.objectId === undefined) return result.value === true
    return !(await hasClosedRoot(dbg, result.objectId))
  } finally {
    dbg.detach()
  }
}

/**
 * Sends `event:guestCopyUrl` to the guest's host when the copy keys go down in the guest with
 * nothing selected there. A selection that cannot be read, or not within a second, counts as one
 * and sends nothing.
 */
export function forwardGuestCopyUrl(guest: CopyUrlGuest): void {
  let reading = false
  guest.on('before-input-event', (_event, input) => {
    if (input.type !== 'keyDown' || input.isAutoRepeat || input.key.toLowerCase() !== 'c') return
    if (input.shift || input.alt || !(input.control || input.meta)) return
    // The debugger takes one session at a time, and the read in flight answers for both presses.
    if (reading) return
    reading = true
    const pressedAt = performance.now()
    void nothingSelected(guest.debugger)
      .catch(() => false)
      .then((nothing) => {
        reading = false
        if (!nothing || performance.now() - pressedAt > MAX_ANSWER_MS) return
        if (guest.isDestroyed()) return
        const host = guest.hostWebContents
        if (!host || host.isDestroyed()) return
        sendEvent(host, IPC_CHANNELS.GUEST_COPY_URL, { guestWebContentsId: guest.id })
      })
  })
}
