import { useEffect } from 'react'
import { useRouter } from '@tanstack/react-router'
import { overlayOwnsKeys } from '@renderer/components/captures/annotation/keyboardShortcuts'

// Inputs that take no typed text, so the chord interrupts nothing while one has the focus.
const UNTYPED_INPUTS = new Set([
  'range',
  'checkbox',
  'radio',
  'button',
  'submit',
  'reset',
  'color',
  'file',
  'image'
])

function isEditable(target: EventTarget | null): boolean {
  if (!(target instanceof Element)) return false
  if (target instanceof HTMLInputElement) return !UNTYPED_INPUTS.has(target.type)
  // A mention chip is contenteditable="false" inside an editor, so look past it to the editor.
  return (
    target.closest('textarea, select, [contenteditable]:not([contenteditable="false"])') !== null
  )
}

/** Ctrl+N or Cmd+N opens the new-case wizard. Mounted once, in the root layout (#911). */
export function useNewCaseShortcut(): void {
  const router = useRouter()

  useEffect(() => {
    function onKeyDown(e: KeyboardEvent) {
      if (e.defaultPrevented || e.repeat) return
      if (!(e.ctrlKey || e.metaKey) || (e.key !== 'n' && e.key !== 'N')) return
      // AltGr reports Ctrl and Alt on Windows, and only its own modifier state elsewhere.
      if (e.shiftKey || e.altKey || e.getModifierState('AltGraph')) return
      if (isEditable(e.target) || overlayOwnsKeys()) return
      e.preventDefault()
      // The wizard keeps its step in the search, so navigating again would send it back to the start.
      if (router.state.location.pathname === '/cases/new') return
      void router.navigate({ to: '/cases/new' })
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [router])
}
