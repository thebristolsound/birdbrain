import { useEffect, useState } from 'react'

// Marks an element that focus can fall back to. It needs `tabIndex={-1}`.
const STOP = '[data-focus-stop]'

/**
 * Keeps keyboard focus in a list whose buttons go away when they are pressed (#2124): Cancel turns
 * into Retry, and Dismiss takes its row with it. The browser then drops focus to the document, and
 * the next Tab would start from the top of the window. Focus goes instead to the stop the button
 * was in, or where that is gone too, to the next stop, the one before, or the list itself.
 *
 * Returns the ref for the list's root, which needs `tabIndex={-1}` as well.
 */
export function useKeptFocus() {
  const [root, setRoot] = useState<HTMLElement | null>(null)

  useEffect(() => {
    if (!root) return
    let fallbacks: HTMLElement[] = []

    const remember = ({ target }: FocusEvent) => {
      const stops = [...root.querySelectorAll<HTMLElement>(STOP)]
      const at = stops.findIndex((stop) => stop.contains(target as Node))
      const near = at === -1 ? [] : [stops[at], stops[at + 1], stops[at - 1]]
      fallbacks = [...near.filter((stop) => stop !== undefined), root]
    }
    const observer = new MutationObserver(() => {
      if (document.activeElement !== document.body) return
      fallbacks.find((stop) => stop.isConnected)?.focus()
    })

    root.addEventListener('focusin', remember)
    observer.observe(root, { childList: true, subtree: true })
    return () => {
      root.removeEventListener('focusin', remember)
      observer.disconnect()
    }
  }, [root])

  return setRoot
}
