import { sendEvent } from '@main/ipcWrap'
import { IPC_CHANNELS } from '@shared/ipc'

// `Ctrl+Shift+F` searches the pin notes from anywhere in an open Case (#2548), but a key pressed
// inside a <webview> never reaches the document that embeds it. The main process sees the guest's
// keys before the page does, so it tells the embedding renderer, which opens the search.

interface GuestKey {
  type: string
  key: string
  shift: boolean
  control: boolean
  alt: boolean
  meta: boolean
  isAutoRepeat: boolean
}

// Structural, not `WebContents`, so it is testable without a guest. A webview's WebContents
// satisfies it.
export interface FindPinsGuest {
  readonly id: number
  readonly hostWebContents: { send(channel: string, ...args: unknown[]): void } | null
  on(
    event: 'before-input-event',
    listener: (event: { preventDefault(): void }, input: GuestKey) => void
  ): unknown
}

/** Sends `event:guestFindPins` to the guest's host when the keys go down in the guest. */
export function forwardGuestFindPins(guest: FindPinsGuest): void {
  guest.on('before-input-event', (event, input) => {
    if (input.type !== 'keyDown' || input.key.toLowerCase() !== 'f') return
    if (!input.shift || input.alt || !(input.control || input.meta)) return
    event.preventDefault()
    const host = guest.hostWebContents
    if (!host || input.isAutoRepeat) return
    sendEvent(host, IPC_CHANNELS.GUEST_FIND_PINS, { guestWebContentsId: guest.id })
  })
}
