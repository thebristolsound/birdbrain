import { useEffect, useRef } from 'react'
import type { AnnotationTool } from '@renderer/components/captures/annotation/useAnnotationEditor'
import { useAppStore } from '@renderer/stores/appStore'

interface Bindings {
  // Every key below E and Shift+A works only while annotating.
  annotating: boolean
  start: () => void
  // Shift+A hides and shows the annotations, while reading and while annotating.
  toggleOverlay: () => void
  // Takes one step back: an open menu or pin note, then the selection, then annotating itself.
  escape: () => void
  setTool: (t: AnnotationTool) => void
  getTool: () => AnnotationTool
  // A drawing tool is disabled while annotations are hidden; its key nudges the eye instead.
  canUseTool: (t: AnnotationTool) => boolean
  // A tool this surface leaves out, such as Redaction on an image Exhibit (#2552): its key does
  // nothing. Every tool is offered when this is absent.
  offersTool?: (t: AnnotationTool) => boolean
  nudgeHidden: () => void
  removeSelected: () => void
  selectAll: () => void
  // Moves the selection by this many image pixels.
  nudge: (dx: number, dy: number) => void
  undo: () => void
  redo: () => void
  zoomIn: () => void
  zoomOut: () => void
  resetView: () => void
  oneToOne: () => void
  // ] and [, while reading too: select the next or the previous pin (#2541).
  stepPin: (direction: 1 | -1) => void
  // /, while reading too: moves to the Pins tab's filter, and says whether there was one.
  focusPinFilter: () => boolean
}

// A control that works with keys the editor also takes, such as the Pins and Layers tabs and a
// member's switch, names the ones it keeps while it holds the focus.
export const KEEPS_KEYS_ATTRIBUTE = 'data-keeps-keys'

function keptByControl(e: KeyboardEvent): boolean {
  const control = (e.target as Element | null)?.closest?.(`[${KEEPS_KEYS_ATTRIBUTE}]`)
  const key = e.key === ' ' ? 'Space' : e.key
  return control?.getAttribute(KEEPS_KEYS_ATTRIBUTE)?.split(' ').includes(key) ?? false
}

export const TOOL_KEYS: Record<string, AnnotationTool> = {
  v: 'select',
  r: 'rect',
  a: 'arrow',
  h: 'highlight',
  t: 'label',
  d: 'draw',
  x: 'redact',
  p: 'pin'
}

// Each arrow key's direction. A press moves the selection 1 image pixel, or 10 with Shift.
const NUDGES: Record<string, [number, number]> = {
  ArrowLeft: [-1, 0],
  ArrowRight: [1, 0],
  ArrowUp: [0, -1],
  ArrowDown: [0, 1]
}
const NUDGE_SHIFT = 10

// Inputs that take no typing. The stroke width's slider is one, so Escape on it still closes its
// panel.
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

function isTypingTarget(target: EventTarget | null): boolean {
  const el = target as HTMLElement | null
  if (!el) return false
  const tag = el.tagName
  if (tag === 'INPUT') return !UNTYPED_INPUTS.has((el as HTMLInputElement).type)
  return tag === 'TEXTAREA' || tag === 'SELECT' || el.isContentEditable
}

// A dialog that holds the focus, such as the pin note, closes itself on Escape, so one press
// closes one layer.
function insideDialog(target: EventTarget | null): boolean {
  return target instanceof Element && target.closest('[role="dialog"]') !== null
}

// A dialog, the command palette, or a menu or popover that carries the guard attribute owns the
// keyboard while it is open, Escape included: Escape closes it before it leaves the editor. Read
// from the store and the DOM, as the Capture list's Escape does, so the answer does not depend on
// which listener runs first.
export function overlayOwnsKeys(): boolean {
  const { openDialogCount, commandPaletteOpen } = useAppStore.getState()
  if (openDialogCount > 0 || commandPaletteOpen) return true
  return document.querySelector('[data-selection-escape-guard]') !== null
}

export function useAnnotationKeyboardShortcuts(b: Bindings): void {
  const ref = useRef(b)
  ref.current = b
  // The tool a held Space puts back when it is released.
  const toolBeforeSpace = useRef<AnnotationTool | null>(null)
  // Leaving puts the tool down, so a Space still held then has nothing to put back.
  useEffect(() => {
    if (!b.annotating) toolBeforeSpace.current = null
  }, [b.annotating])

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.defaultPrevented || isTypingTarget(e.target) || overlayOwnsKeys()) return
      if (keptByControl(e)) return
      const c = ref.current
      const plain = !e.ctrlKey && !e.metaKey && !e.altKey
      // A character typed with AltGr, as [ and ] are on a German keyboard, reports Ctrl and Alt.
      const typed = plain || (e.getModifierState?.('AltGraph') && !e.metaKey)

      if (plain && e.shiftKey && (e.key === 'A' || e.key === 'a')) {
        if (!e.repeat) c.toggleOverlay()
        e.preventDefault()
        return
      }
      // The Pins tab's keys work while reading as well as while annotating.
      if (typed && (e.key === ']' || e.key === '[')) {
        c.stepPin(e.key === ']' ? 1 : -1)
        e.preventDefault()
        return
      }
      if (typed && !e.repeat && e.key === '/') {
        if (c.focusPinFilter()) e.preventDefault()
        return
      }

      if (!c.annotating) {
        if (plain && !e.repeat && (e.key === 'e' || e.key === 'E')) {
          c.start()
          e.preventDefault()
        }
        return
      }

      if (e.key === 'Escape') {
        if (insideDialog(e.target)) return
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
      // Marked handled, so the Capture list behind the editor does not select its Captures.
      if ((e.ctrlKey || e.metaKey) && !e.shiftKey && !e.altKey && e.key.toLowerCase() === 'a') {
        c.selectAll()
        e.preventDefault()
        return
      }
      const nudge = NUDGES[e.key]
      // A slider, such as the stroke width, keeps its own arrow keys.
      if (nudge && e.target instanceof HTMLInputElement && e.target.type === 'range') return
      if (nudge) {
        // Annotating keeps the arrow keys, with or without a selection: they never page to
        // another Capture.
        e.preventDefault()
        if (!plain) return
        const step = e.shiftKey ? NUDGE_SHIFT : 1
        c.nudge(nudge[0] * step, nudge[1] * step)
        return
      }
      if ((e.ctrlKey || e.metaKey) && (e.key === 'z' || e.key === 'Z')) {
        if (e.shiftKey) c.redo()
        else c.undo()
        e.preventDefault()
        return
      }
      if (e.key === ' ' && !e.repeat) {
        if (toolBeforeSpace.current === null) {
          toolBeforeSpace.current = c.getTool()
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
      // Shift+A, taken above, is not the Arrow; Shift with any other tool's letter still picks it.
      const tool = TOOL_KEYS[e.key.toLowerCase()]
      if (!tool || !plain || c.offersTool?.(tool) === false) return
      if (c.canUseTool(tool)) c.setTool(tool)
      else c.nudgeHidden()
    }

    const onKeyUp = (e: KeyboardEvent) => {
      const held = toolBeforeSpace.current
      if (e.key !== ' ' || held === null) return
      toolBeforeSpace.current = null
      // Hiding the annotations while Space was held disabled a drawing tool.
      if (ref.current.canUseTool(held)) ref.current.setTool(held)
      e.preventDefault()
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
