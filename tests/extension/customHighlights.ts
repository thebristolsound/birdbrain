// jsdom has no CSS Custom Highlight API, which the content script marks Selector matches with. This
// stand-in keeps what the script registers and paints nothing: relayBrowser.test.ts runs it in Chrome.
import { vi } from 'vitest'

export const HIGHLIGHT_NAME = 'birdbrain-selector-highlight'

export function installCustomHighlights(): void {
  Object.defineProperty(CSS, 'highlights', { value: new Map<string, Set<Range>>() })
  vi.stubGlobal('Highlight', class extends Set<Range> {})
}

/** The text under each mark, in page order. */
export function markedText(): string[] {
  return Array.from(CSS.highlights.get(HIGHLIGHT_NAME) ?? [], String)
}
