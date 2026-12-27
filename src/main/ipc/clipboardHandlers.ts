import { IpcFailure } from '@main/ipcWrap'
import type { IpcHandlers } from '@main/ipc/handlers'

export interface ClipboardPort {
  // Resolves once the text is on the clipboard.
  writeText(text: string): Promise<void>
}

// The longest URL Chromium loads, so any page that could be captured fits.
export const MAX_CLIPBOARD_TEXT_CHARS = 2 * 1024 * 1024

// For the renderer's one copy that starts in a page viewer (#915). `navigator.clipboard` refuses
// a document without the focus, and there the viewer's guest holds it.
export function clipboardHandlers(clipboard: ClipboardPort): IpcHandlers<'clipboard:writeText'> {
  return {
    'clipboard:writeText': async (_, text) => {
      // The contract's type does not survive the hop from the renderer.
      if (typeof text !== 'string' || text === '' || text.length > MAX_CLIPBOARD_TEXT_CHARS) {
        throw new IpcFailure('Text to copy is missing or too long', 'INVALID_TEXT')
      }
      await clipboard.writeText(text)
    }
  }
}
