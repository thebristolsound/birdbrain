import { appendPoint } from '@shared/freehand'
import { useCallback, useRef, useState } from 'react'
import type { AnnotationShape, LabelSize } from '@shared/types'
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
import { finishDrawn, translateShape } from '@renderer/components/captures/annotation/shapeGeometry'

export type AnnotationTool = AnnotationShape['kind'] | 'select' | 'hand'
export type DraftPatch =
  | Partial<{ x: number; y: number; w: number; h: number; x2: number; y2: number }>
  | { point: { x: number; y: number } }

const STROKE_KEY = 'birdbrain.annotation.strokeWidth'
const DEFAULT_STROKE = 3
// The undo steps the editor keeps; the oldest goes when a new one would pass it.
export const UNDO_LIMIT = 50

// Shared by rectangles, arrows and freehand strokes, from 1 to 10 pixels.
function readStroke(): number {
  const raw = localStorage.getItem(STROKE_KEY)
  if (!raw) return DEFAULT_STROKE
  const n = Number(raw)
  return Number.isInteger(n) && n >= 1 && n <= 10 ? n : DEFAULT_STROKE
}

// By value, because the layer read back after a save holds copies of its shapes.
function sameShape(a: AnnotationShape, b: AnnotationShape): boolean {
  if (a === b) return true
  if (a.kind === 'draw')
    return (
      b.kind === 'draw' &&
      a.id === b.id &&
      a.stroke === b.stroke &&
      a.strokeWidth === b.strokeWidth &&
      a.points.length === b.points.length &&
      a.points.every((n, i) => n === b.points[i])
    )
  const fields = Object.entries(a)
  const other = new Map<string, unknown>(Object.entries(b))
  return fields.length === other.size && fields.every(([key, value]) => other.get(key) === value)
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
  // The editor's step after the delete. Any later change ends the toast's offer of Undo.
  step: number
}

interface Options {
  initialShapes: AnnotationShape[]
  // Called for each pin an edit, undo or redo takes off the canvas, to delete its record. The
  // record is kept, marked deleted, so the pin's number is never used again (#2538).
  onPinRemoved: (pinId: string) => void
  // Called for each pin an undo or redo puts back on the canvas, to bring its record back.
  onPinRestored: (pinId: string) => void
}

export function useAnnotationEditor({ initialShapes, onPinRemoved, onPinRestored }: Options) {
  const [tool, setToolState] = useState<AnnotationTool>('select')
  const [toolColors, setToolColors] = useState<ToolColors>(() => readToolColors())
  // The swatch speaks for this tool while Select, Hand, a pin or a Redaction is in hand.
  const [lastColorTool, setLastColorTool] = useState<ColorTool>('rect')
  const [labelSize, setLabelSize] = useState<LabelSize>('M')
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
  // The last edit that later ones of the same run fold into, such as one drag of the stroke slider.
  const runRef = useRef<string | null>(null)
  const selectedIdsRef = useRef(selectedIds)
  const selectMany = useCallback((ids: string[]) => {
    runRef.current = null
    selectedIdsRef.current = ids
    setSelectedIds(ids)
  }, [])
  const select = useCallback(
    (id: string | null) => selectMany(id === null ? [] : [id]),
    [selectMany]
  )
  const setTool = useCallback((next: AnnotationTool) => {
    setToolState(next)
    if (isColorTool(next)) setLastColorTool(next)
  }, [])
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
    (patch: DraftPatch) => {
      const d = draftRef.current
      if ('point' in patch) {
        if (d?.kind === 'draw')
          setDraft({ ...d, points: appendPoint(d.points, patch.point.x, patch.point.y) })
      } else if (d) setDraft({ ...d, ...patch })
    },
    [setDraft]
  )
  const cancelDraft = useCallback(() => setDraft(null), [setDraft])
  // Whether a label is being typed now, for a caller that has waited since it last drew.
  const typingLabel = useCallback(() => draftRef.current?.kind === 'label', [])

  // Every change the Operator makes to the canvas goes through here. A pin that `next` no longer
  // shows has its record deleted, and one an undo or redo puts back has its record restored: the
  // record is kept, so the pin comes back with its number and its note.
  const show = useCallback(
    (next: History, restoring = false) => {
      const ids = (shapes: AnnotationShape[]) => new Set(shapes.map((s) => s.id))
      const before = historyRef.current.shapes
      const kept = ids(next.shapes)
      const held = ids(before)
      const lost = before.filter(isPin).filter((s) => !kept.has(s.id))
      const back = restoring ? next.shapes.filter(isPin).filter((s) => !held.has(s.id)) : []
      setDirty(true)
      stepRef.current += 1
      setStep(stepRef.current)
      keepSelected(next.shapes)
      setHistory(next)
      for (const { pinId } of lost) onPinRemoved(pinId)
      for (const { pinId } of back) onPinRestored(pinId)
    },
    [setHistory, keepSelected, onPinRemoved, onPinRestored]
  )

  // An edit the Operator can undo. Edits of one run make one undo step.
  const edit = useCallback(
    (shapes: AnnotationShape[], run: string | null = null) => {
      const { shapes: before, undoStack, redoStack } = historyRef.current
      const fold = run !== null && runRef.current === run
      runRef.current = run
      if (fold) show({ shapes, undoStack, redoStack })
      else show({ shapes, undoStack: [...undoStack, before].slice(-UNDO_LIMIT), redoStack: [] })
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

  // Stores a finished shape beside whatever is being drawn: a pin whose record was slow to save
  // leaves a label opened meanwhile as it is.
  const addShape = useCallback(
    (shape: AnnotationShape) => edit([...historyRef.current.shapes, shape]),
    [edit]
  )

  const updateShape = useCallback(
    (next: AnnotationShape) =>
      edit(historyRef.current.shapes.map((s) => (s.id === next.id ? next : s))),
    [edit]
  )

  // Takes the shapes out in one undo step, pins included.
  const remove = useCallback(
    (ids: ReadonlySet<string>) => {
      const { shapes } = historyRef.current
      const gone = shapes.filter((s) => ids.has(s.id))
      if (gone.length === 0) return null
      edit(shapes.filter((s) => !ids.has(s.id)))
      return gone
    },
    [edit]
  )

  // Takes the shapes out with no toast, as cancelling a new pin's note does.
  const removeShape = useCallback((id: string) => void remove(new Set([id])), [remove])

  // Keystrokes stay in the field. A label enters the history once, on finish.
  const finishLabel = useCallback(
    (text: string) => {
      const d = draftRef.current
      if (d?.kind !== 'label') return
      setDraft(null)
      const { shapes } = historyRef.current
      const original = shapes.find((s) => s.id === d.id)
      if (!text.trim()) {
        if (original) removeShape(d.id)
        return
      }
      if (!original) edit([...shapes, { ...d, text }])
      else if (original.kind === 'label' && original.text !== text)
        updateShape({ ...original, text })
      select(d.id)
    },
    [setDraft, removeShape, edit, updateShape, select]
  )

  // Takes the shapes out and raises the toast that offers Undo.
  const removeReported = useCallback(
    (ids: ReadonlySet<string>) => {
      const gone = remove(ids)
      if (gone) setDeletion({ gone, count: gone.length, step: stepRef.current })
    },
    [remove]
  )
  const removeSelected = useCallback(
    () => removeReported(new Set(selectedIdsRef.current)),
    [removeReported]
  )
  const deleteShape = useCallback((id: string) => removeReported(new Set([id])), [removeReported])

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
    runRef.current = null
    if (!prev) return
    show(
      { shapes: prev, undoStack: undoStack.slice(0, -1), redoStack: [...redoStack, shapes] },
      true
    )
  }, [show])

  const redo = useCallback(() => {
    const { shapes, undoStack, redoStack } = historyRef.current
    const next = redoStack.at(-1)
    runRef.current = null
    if (!next) return
    show(
      { shapes: next, undoStack: [...undoStack, shapes], redoStack: redoStack.slice(0, -1) },
      true
    )
  }, [show])

  // With annotations selected and no drawing tool in hand, the swatch speaks for them; otherwise
  // for the tool. A drawn shape stays selected, so a pick right after drawing goes to the tool.
  const styling = tool === 'select' || tool === 'hand'
  const selected = styling ? history.shapes.filter((s) => selectedIds.includes(s.id)) : []
  const selectedColors = selected.map(shapeColor).filter((c): c is string => c !== null)
  const selectedStrokes = selected.flatMap((s) => ('strokeWidth' in s ? [s.strokeWidth] : []))
  const colorTarget: ColorTool = isColorTool(tool) ? tool : lastColorTool
  const offersColor =
    selected.length > 0
      ? selectedColors.length > 0
      : isColorTool(tool) || tool === 'select' || tool === 'hand'

  // A change to the selected annotations is one undo step. Each color pick is its own; stroke
  // changes in a row on the same annotations, as one drag of the slider makes, fold into one.
  const restyleSelected = useCallback(
    (change: (s: AnnotationShape) => AnnotationShape, run: string | null) => {
      const ids = new Set(selectedIdsRef.current)
      const { shapes } = historyRef.current
      const next = shapes.map((s) => (ids.has(s.id) ? change(s) : s))
      if (next.every((s, i) => s === shapes[i] || sameShape(s, shapes[i]))) return
      edit(next, run === null ? null : `${run}:${[...ids].join(',')}`)
    },
    [edit]
  )

  const selectedLabel = selected.find((s) => s.kind === 'label')
  const setSize = (size: LabelSize) => {
    if (selectedLabel) restyleSelected((s) => (s.kind === 'label' ? { ...s, size } : s), null)
    else setLabelSize(size)
  }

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
    showStroke: selectedStrokes.length > 0 || (!selectedLabel && tool !== 'label'),
    setStrokeWidth,
    // What the tool in hand draws with.
    finishLabel,
    labelSize,
    size: selectedLabel?.size ?? (tool === 'label' ? labelSize : undefined),
    setSize,
    drawColor: toolColors[colorTarget],
    drawStroke: strokeWidth,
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
    deleteShape,
    deletion,
    step,
    draft,
    beginDraft,
    extendDraft,
    cancelDraft,
    typingLabel,
    commitDraft,
    addShape,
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
