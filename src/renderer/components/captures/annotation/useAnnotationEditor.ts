import { useCallback, useRef, useState } from 'react'
import type { AnnotationShape } from '@shared/types'
import { isPin } from '@renderer/components/captures/annotation/pinGeometry'
import {
  isColorTool,
  readToolColors,
  shapeColor,
  withColor,
  withStroke,
  writeToolColors,
  type ColorTool,
  type ToolColors
} from '@renderer/components/captures/annotation/toolColors'

export type AnnotationTool = 'select' | 'rect' | 'arrow' | 'highlight' | 'redact' | 'pin' | 'hand'

const STROKE_KEY = 'birdbrain.annotation.strokeWidth'
const DEFAULT_STROKE = 3

// Shared by rectangle and arrow, from 1 to 10 pixels.
function readStroke(): number {
  const raw = localStorage.getItem(STROKE_KEY)
  if (!raw) return DEFAULT_STROKE
  const n = Number(raw)
  return Number.isInteger(n) && n >= 1 && n <= 10 ? n : DEFAULT_STROKE
}

// By value, because the layer read back after a save holds copies of its shapes.
function sameShape(a: AnnotationShape, b: AnnotationShape): boolean {
  const fields = Object.entries(a)
  const other = new Map<string, unknown>(Object.entries(b))
  return fields.length === other.size && fields.every(([key, value]) => other.get(key) === value)
}

function sameShapes(a: AnnotationShape[], b: AnnotationShape[]): boolean {
  return a.length === b.length && a.every((s, i) => sameShape(s, b[i]))
}

// Taking a shape out of every snapshot can leave a snapshot equal to the step
// after it, or to the canvas, which would make an undo press that changes nothing.
function pruneHistory(stack: AnnotationShape[][], current: AnnotationShape[]) {
  return stack.filter((snap, i) => !sameShapes(snap, stack[i + 1] ?? current))
}

interface History {
  shapes: AnnotationShape[]
  undoStack: AnnotationShape[][]
  redoStack: AnnotationShape[][]
}

interface Options {
  initialShapes: AnnotationShape[]
  // Called for each pin an edit, undo or redo takes off the canvas, to delete its record.
  onPinRemoved: (pinId: string) => void
}

export function useAnnotationEditor({ initialShapes, onPinRemoved }: Options) {
  const [tool, setToolState] = useState<AnnotationTool>('select')
  const [toolColors, setToolColors] = useState<ToolColors>(() => readToolColors())
  // The swatch speaks for this tool while Select, Hand, a pin or a Redaction is in hand.
  const [lastColorTool, setLastColorTool] = useState<ColorTool>('rect')
  const [strokeWidth, setStrokeWidthState] = useState<number>(() => readStroke())
  const setTool = useCallback((next: AnnotationTool) => {
    setToolState(next)
    if (isColorTool(next)) setLastColorTool(next)
  }, [])
  const [history, setHistoryState] = useState<History>({
    shapes: initialShapes,
    undoStack: [],
    redoStack: []
  })
  // Mirrors `history`, so a pin whose record was still being stored when the
  // canvas changed is added to the canvas as it is now, not as it was at the drop.
  const historyRef = useRef(history)
  const setHistory = useCallback((next: History) => {
    historyRef.current = next
    setHistoryState(next)
  }, [])
  const setShapes = useCallback(
    (shapes: AnnotationShape[]) => setHistory({ ...historyRef.current, shapes }),
    [setHistory]
  )
  const [selectedId, setSelectedId] = useState<string | null>(null)
  const [draft, setDraftState] = useState<AnnotationShape | null>(null)
  // Mirrors `draft` so commitDraft can read a draft begun in the same batch
  // without reaching into a state updater, which StrictMode runs twice.
  const draftRef = useRef<AnnotationShape | null>(null)
  const setDraft = useCallback((d: AnnotationShape | null) => {
    draftRef.current = d
    setDraftState(d)
  }, [])
  const [dirty, setDirty] = useState(false)

  const setToolColor = useCallback((target: ColorTool, c: string) => {
    setToolColors((prev) => {
      const next = { ...prev, [target]: c }
      writeToolColors(next)
      return next
    })
  }, [])
  const setSharedStroke = useCallback((w: number) => {
    setStrokeWidthState(w)
    localStorage.setItem(STROKE_KEY, String(w))
  }, [])

  const beginDraft = useCallback((shape: AnnotationShape) => setDraft(shape), [setDraft])
  const extendDraft = useCallback(
    (patch: Partial<Omit<AnnotationShape, 'kind' | 'id'>>) => {
      const d = draftRef.current
      if (d) setDraft({ ...d, ...patch } as AnnotationShape)
    },
    [setDraft]
  )
  const cancelDraft = useCallback(() => setDraft(null), [setDraft])

  // Every change the Operator makes to the canvas goes through here. A pin's
  // record is deleted with its marker, so a pin that `next` no longer shows also
  // leaves both stacks: no undo or redo can show a marker whose record is gone.
  const show = useCallback(
    (next: History) => {
      const kept = new Set(next.shapes.map((s) => s.id))
      const lost = historyRef.current.shapes.filter(isPin).filter((s) => !kept.has(s.id))
      setDirty(true)
      if (lost.length === 0) {
        setHistory(next)
        return
      }
      const lostIds = new Set(lost.map((s) => s.id))
      const without = (stack: AnnotationShape[][]) =>
        pruneHistory(
          stack.map((shapes) => shapes.filter((s) => !lostIds.has(s.id))),
          next.shapes
        )
      setHistory({
        shapes: next.shapes,
        undoStack: without(next.undoStack),
        redoStack: without(next.redoStack)
      })
      setSelectedId((prev) => (prev !== null && lostIds.has(prev) ? null : prev))
      for (const { pinId } of lost) onPinRemoved(pinId)
    },
    [setHistory, onPinRemoved]
  )

  // The last edit that later ones of the same run fold into, such as one drag of the stroke slider.
  const runRef = useRef<string | null>(null)

  // An edit the Operator can undo. Edits of one run make one undo step.
  const edit = useCallback(
    (shapes: AnnotationShape[], run: string | null = null) => {
      const { shapes: before, undoStack, redoStack } = historyRef.current
      const fold = run !== null && runRef.current === run
      runRef.current = run
      if (fold) show({ shapes, undoStack, redoStack })
      else show({ shapes, undoStack: [...undoStack, before], redoStack: [] })
    },
    [show]
  )

  const commitDraft = useCallback(() => {
    const d = draftRef.current
    if (!d) return
    setDraft(null)
    edit([...historyRef.current.shapes, d])
  }, [edit, setDraft])

  const updateShape = useCallback(
    (next: AnnotationShape) =>
      edit(historyRef.current.shapes.map((s) => (s.id === next.id ? next : s))),
    [edit]
  )

  const removeShape = useCallback(
    (id: string) => {
      const { shapes, ...stacks } = historyRef.current
      const next = shapes.filter((s) => s.id !== id)
      setSelectedId((prev) => (prev === id ? null : prev))
      // Undo cannot bring a pin back, so removing one is not an undo step.
      if (shapes.some((s) => s.id === id && isPin(s))) show({ shapes: next, ...stacks })
      else edit(next)
    },
    [edit, show]
  )

  const undo = useCallback(() => {
    const { shapes, undoStack, redoStack } = historyRef.current
    const prev = undoStack.at(-1)
    runRef.current = null
    if (!prev) return
    show({ shapes: prev, undoStack: undoStack.slice(0, -1), redoStack: [...redoStack, shapes] })
  }, [show])

  const redo = useCallback(() => {
    const { shapes, undoStack, redoStack } = historyRef.current
    const next = redoStack.at(-1)
    runRef.current = null
    if (!next) return
    show({ shapes: next, undoStack: [...undoStack, shapes], redoStack: redoStack.slice(0, -1) })
  }, [show])

  const select = useCallback((id: string | null) => {
    runRef.current = null
    setSelectedId(id)
  }, [])

  // With annotations selected, the swatch speaks for them; otherwise for the tool in hand.
  const selected = history.shapes.filter((s) => s.id === selectedId)
  const selectedColors = selected.map(shapeColor).filter((c): c is string => c !== null)
  const selectedStrokes = selected.flatMap((s) =>
    s.kind === 'rect' || s.kind === 'arrow' ? [s.strokeWidth] : []
  )
  const colorTarget: ColorTool = isColorTool(tool) ? tool : lastColorTool
  const offersColor =
    selected.length > 0
      ? selectedColors.length > 0
      : isColorTool(tool) || tool === 'select' || tool === 'hand'

  // A change to the selected annotations is one undo step. Each color pick is its own; stroke
  // changes in a row on the same annotations, as one drag of the slider makes, fold into one.
  const restyleSelected = useCallback(
    (change: (s: AnnotationShape) => AnnotationShape, run: string | null) => {
      const ids = new Set(selectedId === null ? [] : [selectedId])
      const { shapes } = historyRef.current
      const next = shapes.map((s) => (ids.has(s.id) ? change(s) : s))
      if (next.every((s, i) => s === shapes[i] || sameShape(s, shapes[i]))) return
      edit(next, run === null ? null : `${run}:${[...ids].join(',')}`)
    },
    [selectedId, edit]
  )

  const setColor = useCallback(
    (c: string) => {
      if (selectedColors.length > 0) restyleSelected((s) => withColor(s, c), null)
      else if (offersColor) setToolColor(colorTarget, c)
    },
    [selectedColors.length, offersColor, colorTarget, restyleSelected, setToolColor]
  )
  const setStrokeWidth = useCallback(
    (w: number) => {
      if (selectedStrokes.length > 0) restyleSelected((s) => withStroke(s, w), 'stroke')
      else setSharedStroke(w)
    },
    [selectedStrokes.length, restyleSelected, setSharedStroke]
  )
  // Takes the shapes that were saved: a change made during the save still has to
  // be saved, even one React has not drawn yet.
  const clearDirty = useCallback((saved: AnnotationShape[]) => {
    if (historyRef.current.shapes === saved) setDirty(false)
  }, [])

  // Note: there is intentionally no `useEffect` that resets state when
  // `initialShapes` changes. Reset-on-prop-change is a footgun because callers
  // often pass a new array reference on every render. Instead, the parent must
  // remount this hook by giving the owning component a stable `key` (e.g.
  // `key={captureId}`). See Task 12 — `<AnnotationEditor key={captureId} ... />`.

  return {
    tool,
    setTool,
    // What the swatch shows and changes: the selected annotations' style, or the tool's.
    color: selectedColors[0] ?? toolColors[colorTarget],
    setColor,
    offersColor,
    strokeWidth: selectedStrokes[0] ?? strokeWidth,
    setStrokeWidth,
    // What the tool in hand draws with.
    drawColor: toolColors[colorTarget],
    drawStroke: strokeWidth,
    shapes: history.shapes,
    setShapes,
    selectedId,
    select,
    draft,
    beginDraft,
    extendDraft,
    cancelDraft,
    commitDraft,
    updateShape,
    removeShape,
    undo,
    redo,
    canUndo: history.undoStack.length > 0,
    canRedo: history.redoStack.length > 0,
    dirty,
    clearDirty
  }
}
