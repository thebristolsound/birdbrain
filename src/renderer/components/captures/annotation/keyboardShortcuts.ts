import { useEffect, useRef } from 'react'
import type { AnnotationTool } from '@renderer/components/captures/annotation/useAnnotationEditor'
import { useAppStore } from '@renderer/stores/appStore'

interface Bindings {
  // Every key below E works only while annotating.
  annotating: boolean
  start: () => void
  // Takes one step back: an open menu or pin note, then the selection, then annotating itself.
  escape: () => void
  setTool: (t: AnnotationTool) => void
  getTool: () => AnnotationTool
  // A drawing tool is disabled while annotations are hidden.
  canUseTool: (t: AnnotationTool) => boolean
  removeSelected: () => void
  undo: () => void
  redo: () => void
  zoomIn: () => void
  zoomOut: () => void
  resetView: () => void
  oneToOne: () => void
}

export const TOOL_KEYS: Record<string, AnnotationTool> = {
  v: 'select',
  r: 'rect',
  a: 'arrow',
  h: 'highlight',
  x: 'redact',
  p: 'pin'
}

function isTypingTarget(target: EventTarget | null): boolean {
  const el = target as HTMLElement | null
  if (!el) return false
  const tag = el.tagName
  return tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || el.isContentEditable
}

// A dialog, the command palette, or a menu or popover that carries the guard attribute owns the
// keyboard while it is open, Escape included: Escape closes it before it leaves the editor. Read
// from the store and the DOM, as the Capture list's Escape does, so the answer does not depend on
// which listener runs first.
function overlayOwnsKeys(): boolean {
  const { openDialogCount, commandPaletteOpen } = useAppStore.getState()
  if (openDialogCount > 0 || commandPaletteOpen) return true
  return document.querySelector('[data-selection-escape-guard]') !== null
}

export function useAnnotationKeyboardShortcuts(b: Bindings): void {
  const ref = useRef(b)
  ref.current = b

  useEffect(() => {
    let toolBeforeSpace: AnnotationTool | null = null

    const onKeyDown = (e: KeyboardEvent) => {
      if (e.defaultPrevented || isTypingTarget(e.target) || overlayOwnsKeys()) return
      const c = ref.current
      const plain = !e.ctrlKey && !e.metaKey && !e.altKey

      if (!c.annotating) {
        if (plain && !e.repeat && (e.key === 'e' || e.key === 'E')) {
          c.start()
          e.preventDefault()
        }
        return
      }

      if (e.key === 'Escape') {
        c.escape()
        // The Capture list clears its own selection on an Escape nobody handled.
        e.preventDefault()
        return
      }
      if (e.key === 'Delete' || e.key === 'Backspace') {
        c.removeSelected()
        e.preventDefault()
        return
      }
      if ((e.ctrlKey || e.metaKey) && (e.key === 'z' || e.key === 'Z')) {
        if (e.shiftKey) c.redo()
        else c.undo()
        e.preventDefault()
        return
      }
      if (e.key === ' ' && !e.repeat) {
        if (toolBeforeSpace === null) {
          toolBeforeSpace = c.getTool()
          c.setTool('hand')
        }
        e.preventDefault()
        return
      }
      if (e.key === '+' || e.key === '=') {
        c.zoomIn()
        e.preventDefault()
        return
      }
      if (e.key === '-') {
        c.zoomOut()
        e.preventDefault()
        return
      }
      if (e.key === '0') {
        c.resetView()
        e.preventDefault()
        return
      }
      if (e.key === '1') {
        c.oneToOne()
        e.preventDefault()
        return
      }
      const tool = TOOL_KEYS[e.key.toLowerCase()]
      if (tool && plain && c.canUseTool(tool)) c.setTool(tool)
    }

    const onKeyUp = (e: KeyboardEvent) => {
      if (e.key === ' ' && toolBeforeSpace !== null) {
        ref.current.setTool(toolBeforeSpace)
        toolBeforeSpace = null
        e.preventDefault()
      }
    }

    // In the capture phase, so the editor's Escape is seen and marked handled before the Capture
    // list's listener on `window` would clear the list's selection with it.
    window.addEventListener('keydown', onKeyDown, true)
    window.addEventListener('keyup', onKeyUp, true)
    return () => {
      window.removeEventListener('keydown', onKeyDown, true)
      window.removeEventListener('keyup', onKeyUp, true)
    }
  }, [])
}
