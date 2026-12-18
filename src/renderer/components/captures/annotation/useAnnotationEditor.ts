import { useCallback, useRef, useState } from 'react'
import type { AnnotationShape } from '@shared/types'
import { isPin } from '@renderer/components/captures/annotation/pinGeometry'
import { finishDrawn, translateShape } from '@renderer/components/captures/annotation/shapeGeometry'

export type AnnotationTool = 'select' | 'rect' | 'arrow' | 'highlight' | 'redact' | 'pin' | 'hand'

const COLOR_KEY = 'birdbrain.annotation.color'
const STROKE_KEY = 'birdbrain.annotation.strokeWidth'
const DEFAULT_COLOR = '#ef4444'
const DEFAULT_STROKE = 3
// The undo steps the editor keeps; the oldest goes when a new one would pass it.
export const UNDO_LIMIT = 50

function readColor(): string {
  return localStorage.getItem(COLOR_KEY) ?? DEFAULT_COLOR
}
function readStroke(): number {
  const raw = localStorage.getItem(STROKE_KEY)
  if (!raw) return DEFAULT_STROKE
  const n = Number(raw)
  return Number.isFinite(n) && n > 0 ? n : DEFAULT_STROKE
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

// A delete of the selection, for the toast that reports it.
export interface Deletion {
  // The shapes it took away.
  gone: AnnotationShape[]
  count: number
  // Undo cannot bring a pin back (#2538 changes that), so the toast offers it only without one.
  undoable: boolean
  // The editor's step after the delete. Any later change ends the toast's offer of Undo.
  step: number
}

interface Options {
  initialShapes: AnnotationShape[]
  // Called for each pin an edit, undo or redo takes off the canvas, to delete its record.
  onPinRemoved: (pinId: string) => void
}

export function useAnnotationEditor({ initialShapes, onPinRemoved }: Options) {
  const [tool, setTool] = useState<AnnotationTool>('select')
  const [color, setColorState] = useState<string>(() => readColor())
  const [strokeWidth, setStrokeWidthState] = useState<number>(() => readStroke())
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
  const [selectedIds, setSelectedIds] = useState<string[]>([])
  const [deletion, setDeletion] = useState<Deletion | null>(null)
  // Mirrors `selectedIds`, so a key pressed right after a click acts on what it selected.
  // Only selectMany sets either.
  const selectedIdsRef = useRef(selectedIds)
  const selectMany = useCallback((ids: string[]) => {
    selectedIdsRef.current = ids
    setSelectedIds(ids)
  }, [])
  const select = useCallback(
    (id: string | null) => selectMany(id === null ? [] : [id]),
    [selectMany]
  )
  const selectAll = useCallback(
    () => selectMany(historyRef.current.shapes.map((s) => s.id)),
    [selectMany]
  )
  // A shape the canvas no longer holds leaves the selection with it.
  const keepSelected = useCallback(
    (shapes: AnnotationShape[]) => {
      const kept = new Set(shapes.map((s) => s.id))
      const selected = selectedIdsRef.current
      if (!selected.every((id) => kept.has(id))) selectMany(selected.filter((id) => kept.has(id)))
    },
    [selectMany]
  )
  // Loads the stored layer. A save reads back the shapes it stored, so the selection stays.
  const setShapes = useCallback(
    (shapes: AnnotationShape[]) => {
      setHistory({ ...historyRef.current, shapes })
      keepSelected(shapes)
    },
    [setHistory, keepSelected]
  )
  const [draft, setDraftState] = useState<AnnotationShape | null>(null)
  // Mirrors `draft` so commitDraft can read a draft begun in the same batch
  // without reaching into a state updater, which StrictMode runs twice.
  const draftRef = useRef<AnnotationShape | null>(null)
  const setDraft = useCallback((d: AnnotationShape | null) => {
    draftRef.current = d
    setDraftState(d)
  }, [])
  const [dirty, setDirty] = useState(false)
  // Counts the Operator's changes, the stored layer loading in not among them.
  const [step, setStep] = useState(0)
  const stepRef = useRef(0)

  const setColor = useCallback((c: string) => {
    setColorState(c)
    localStorage.setItem(COLOR_KEY, c)
  }, [])
  const setStrokeWidth = useCallback((w: number) => {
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
      stepRef.current += 1
      setStep(stepRef.current)
      keepSelected(next.shapes)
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
      for (const { pinId } of lost) onPinRemoved(pinId)
    },
    [setHistory, keepSelected, onPinRemoved]
  )

  // An edit the Operator can undo.
  const edit = useCallback(
    (shapes: AnnotationShape[]) => {
      const { shapes: before, undoStack } = historyRef.current
      show({ shapes, undoStack: [...undoStack, before].slice(-UNDO_LIMIT), redoStack: [] })
    },
    [show]
  )

  // Stores the draft as release leaves it, and returns what was stored: a shape
  // too small to mean anything is discarded.
  const commitDraft = useCallback((): AnnotationShape | null => {
    const d = draftRef.current
    if (!d) return null
    setDraft(null)
    const drawn = finishDrawn(d)
    if (drawn) edit([...historyRef.current.shapes, drawn])
    return drawn
  }, [edit, setDraft])

  const updateShape = useCallback(
    (next: AnnotationShape) =>
      edit(historyRef.current.shapes.map((s) => (s.id === next.id ? next : s))),
    [edit]
  )

  // Takes the shapes out in one undo step. Undo cannot bring a pin back, so
  // removing only pins is not an undo step.
  const remove = useCallback(
    (ids: ReadonlySet<string>) => {
      const { shapes, ...stacks } = historyRef.current
      const gone = shapes.filter((s) => ids.has(s.id))
      if (gone.length === 0) return null
      const next = shapes.filter((s) => !ids.has(s.id))
      if (gone.every(isPin)) show({ shapes: next, ...stacks })
      else edit(next)
      return gone
    },
    [edit, show]
  )

  const removeShape = useCallback((id: string) => void remove(new Set([id])), [remove])

  const removeSelected = useCallback(() => {
    const gone = remove(new Set(selectedIdsRef.current))
    if (!gone) return
    setDeletion({
      gone,
      count: gone.length,
      undoable: !gone.some(isPin),
      step: stepRef.current
    })
  }, [remove])

  // Moves every selected shape by the same distance, as one undo step.
  const moveSelected = useCallback(
    (dx: number, dy: number) => {
      const ids = new Set(selectedIdsRef.current)
      const { shapes } = historyRef.current
      if ((dx === 0 && dy === 0) || !shapes.some((s) => ids.has(s.id))) return
      edit(shapes.map((s) => (ids.has(s.id) ? translateShape(s, dx, dy) : s)))
    },
    [edit]
  )

  const undo = useCallback(() => {
    const { shapes, undoStack, redoStack } = historyRef.current
    const prev = undoStack.at(-1)
    if (!prev) return
    show({ shapes: prev, undoStack: undoStack.slice(0, -1), redoStack: [...redoStack, shapes] })
  }, [show])

  const redo = useCallback(() => {
    const { shapes, undoStack, redoStack } = historyRef.current
    const next = redoStack.at(-1)
    if (!next) return
    show({ shapes: next, undoStack: [...undoStack, shapes], redoStack: redoStack.slice(0, -1) })
  }, [show])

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
    color,
    setColor,
    strokeWidth,
    setStrokeWidth,
    shapes: history.shapes,
    setShapes,
    // The one selected shape, when exactly one is.
    selectedId: selectedIds.length === 1 ? selectedIds[0] : null,
    selectedIds,
    select,
    selectMany,
    selectAll,
    moveSelected,
    removeSelected,
    deletion,
    step,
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
