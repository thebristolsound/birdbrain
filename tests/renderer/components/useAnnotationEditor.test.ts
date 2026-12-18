// @vitest-environment happy-dom
import { StrictMode } from 'react'
import { describe, it, expect, beforeEach, vi } from 'vitest'
import { act, renderHook } from '@testing-library/react'
import type { AnnotationShape } from '@shared/types'
import { useAnnotationEditor } from '@renderer/components/captures/annotation/useAnnotationEditor'

describe('useAnnotationEditor', () => {
  const onPinRemoved = vi.fn()
  const onPinRestored = vi.fn()

  beforeEach(() => {
    onPinRemoved.mockReset()
    onPinRestored.mockReset()
    localStorage.clear()
  })

  it('initialises with select tool and given shapes', () => {
    const { result } = renderHook(() =>
      useAnnotationEditor({ initialShapes: [], onPinRemoved, onPinRestored })
    )
    expect(result.current.tool).toBe('select')
    expect(result.current.shapes).toEqual([])
    expect(result.current.dirty).toBe(false)
  })

  it('beginDraft + commitDraft adds a shape and pushes to undo stack', () => {
    const { result } = renderHook(() =>
      useAnnotationEditor({ initialShapes: [], onPinRemoved, onPinRestored })
    )
    act(() => result.current.setTool('rect'))
    act(() =>
      result.current.beginDraft({
        kind: 'rect',
        id: 's1',
        x: 5,
        y: 5,
        w: 0,
        h: 0,
        stroke: '#f00',
        strokeWidth: 2
      })
    )
    act(() => result.current.extendDraft({ w: 20, h: 30 }))
    act(() => result.current.commitDraft())
    expect(result.current.shapes).toHaveLength(1)
    expect(result.current.shapes[0]).toMatchObject({ w: 20, h: 30 })
    expect(result.current.dirty).toBe(true)
  })

  it('undo restores previous shape state, redo re-applies', () => {
    const { result } = renderHook(() =>
      useAnnotationEditor({ initialShapes: [], onPinRemoved, onPinRestored })
    )
    act(() =>
      result.current.beginDraft({
        kind: 'rect',
        id: 's1',
        x: 0,
        y: 0,
        w: 10,
        h: 10,
        stroke: '#000',
        strokeWidth: 1
      })
    )
    act(() => result.current.commitDraft())
    expect(result.current.shapes).toHaveLength(1)
    act(() => result.current.undo())
    expect(result.current.shapes).toHaveLength(0)
    act(() => result.current.redo())
    expect(result.current.shapes).toHaveLength(1)
  })

  it('keeps a color for each drawing tool and one shared stroke, across a remount', () => {
    const { result, unmount } = renderHook(() =>
      useAnnotationEditor({ initialShapes: [], onPinRemoved, onPinRestored })
    )
    expect(result.current.drawColor).toBe('#ef4444')
    act(() => result.current.setTool('arrow'))
    expect(result.current.drawColor).toBe('#f97316')
    act(() => result.current.setColor('#3b82f6'))
    act(() => result.current.setStrokeWidth(7))
    act(() => result.current.setTool('highlight'))
    expect(result.current.drawColor).toBe('#facc15')
    act(() => result.current.setTool('rect'))
    expect(result.current.drawColor).toBe('#ef4444')
    expect(result.current.drawStroke).toBe(7)
    unmount()

    const again = renderHook(() =>
      useAnnotationEditor({ initialShapes: [], onPinRemoved, onPinRestored })
    )
    act(() => again.result.current.setTool('arrow'))
    expect(again.result.current.drawColor).toBe('#3b82f6')
    expect(again.result.current.drawStroke).toBe(7)
  })

  it.each([
    ['#22c55e', '#22c55e', '#22c55e', '#22c55e'],
    // Amber and white are no longer offered, and black changed value.
    ['#f59e0b', '#ef4444', '#f97316', '#facc15'],
    ['#000000', '#ef4444', '#f97316', '#facc15']
  ])(
    'starts each tool from the earlier shared color %s only when it is still offered',
    (shared, rect, arrow, highlight) => {
      localStorage.setItem('birdbrain.annotation.color', shared)
      const { result } = renderHook(() =>
        useAnnotationEditor({ initialShapes: [], onPinRemoved, onPinRestored })
      )
      const drawn = (tool: 'rect' | 'arrow' | 'highlight') => {
        act(() => result.current.setTool(tool))
        return result.current.drawColor
      }
      expect([drawn('rect'), drawn('arrow'), drawn('highlight')]).toEqual([rect, arrow, highlight])
    }
  )

  it('keeps the color a tool has of its own over the earlier shared one', () => {
    localStorage.setItem('birdbrain.annotation.color', '#22c55e')
    localStorage.setItem('birdbrain.annotation.toolColors', JSON.stringify({ arrow: '#a855f7' }))
    const { result } = renderHook(() =>
      useAnnotationEditor({ initialShapes: [], onPinRemoved, onPinRestored })
    )
    act(() => result.current.setTool('arrow'))
    expect(result.current.drawColor).toBe('#a855f7')
    act(() => result.current.setTool('rect'))
    expect(result.current.drawColor).toBe('#22c55e')
  })

  it.each(['0', '11', '2.5', 'wide'])('reads a stored stroke of %s as the 3 px default', (raw) => {
    localStorage.setItem('birdbrain.annotation.strokeWidth', raw)
    const { result } = renderHook(() =>
      useAnnotationEditor({ initialShapes: [], onPinRemoved, onPinRestored })
    )
    expect(result.current.drawStroke).toBe(3)
  })

  it('offers no color while a pin or a Redaction is in hand', () => {
    const { result } = renderHook(() =>
      useAnnotationEditor({ initialShapes: [], onPinRemoved, onPinRestored })
    )
    for (const tool of ['pin', 'redact'] as const) {
      act(() => result.current.setTool(tool))
      expect(result.current.offersColor).toBe(false)
      act(() => result.current.setColor('#3b82f6'))
    }
    act(() => result.current.setTool('rect'))
    expect(result.current.drawColor).toBe('#ef4444')
  })

  it('recolors and restrokes the selected annotation, each as one undo step', () => {
    const rect: AnnotationShape = {
      kind: 'rect',
      id: 'r',
      x: 0,
      y: 0,
      w: 10,
      h: 10,
      stroke: '#f59e0b',
      strokeWidth: 2
    }
    const { result } = renderHook(() =>
      useAnnotationEditor({ initialShapes: [rect], onPinRemoved, onPinRestored })
    )
    act(() => result.current.select('r'))
    expect(result.current.color).toBe('#f59e0b')
    expect(result.current.strokeWidth).toBe(2)
    act(() => result.current.setColor('#22c55e'))
    // A slider drag sends every width it passes; the run is one step.
    for (const w of [3, 4, 5, 6]) act(() => result.current.setStrokeWidth(w))
    expect(result.current.shapes[0]).toMatchObject({ stroke: '#22c55e', strokeWidth: 6 })
    // The tools keep their own colors and the shared stroke.
    expect(result.current.drawColor).toBe('#ef4444')
    expect(result.current.drawStroke).toBe(3)

    act(() => result.current.undo())
    expect(result.current.shapes[0]).toMatchObject({ stroke: '#22c55e', strokeWidth: 2 })
    act(() => result.current.undo())
    expect(result.current.shapes[0]).toEqual(rect)
    expect(result.current.canUndo).toBe(false)
  })

  it('gives a pick to the drawing tool in hand, not to the shape still selected', () => {
    const rect: AnnotationShape = {
      kind: 'rect',
      id: 'r',
      x: 0,
      y: 0,
      w: 10,
      h: 10,
      stroke: '#22c55e',
      strokeWidth: 3
    }
    const { result } = renderHook(() =>
      useAnnotationEditor({ initialShapes: [rect], onPinRemoved, onPinRestored })
    )
    act(() => result.current.setTool('rect'))
    act(() => result.current.select('r'))
    expect(result.current.color).toBe(result.current.drawColor)
    act(() => result.current.setColor('#3b82f6'))
    act(() => result.current.setStrokeWidth(7))
    expect(result.current.shapes[0]).toEqual(rect)
    expect(result.current.selectedIds).toEqual(['r'])
    expect(result.current.drawColor).toBe('#3b82f6')
    expect(result.current.strokeWidth).toBe(7)
    act(() => result.current.setTool('select'))
    act(() => result.current.setColor('#ef4444'))
    expect(result.current.shapes[0]).toEqual({ ...rect, stroke: '#ef4444' })
  })

  it('makes each color pick on the selection its own undo step', () => {
    const rect: AnnotationShape = {
      kind: 'rect',
      id: 'r',
      x: 0,
      y: 0,
      w: 10,
      h: 10,
      stroke: '#ef4444',
      strokeWidth: 3
    }
    const { result } = renderHook(() =>
      useAnnotationEditor({ initialShapes: [rect], onPinRemoved, onPinRestored })
    )
    act(() => result.current.select('r'))
    act(() => result.current.setColor('#22c55e'))
    act(() => result.current.setColor('#3b82f6'))
    act(() => result.current.undo())
    expect(result.current.shapes[0]).toMatchObject({ stroke: '#22c55e' })
    act(() => result.current.undo())
    expect(result.current.shapes[0]).toEqual(rect)
  })

  it('offers no color for a selected Redaction, and leaves the tools alone', () => {
    const redact: AnnotationShape = {
      kind: 'redact',
      id: 'x',
      x: 0,
      y: 0,
      w: 9,
      h: 9,
      mode: 'solid'
    }
    const { result } = renderHook(() =>
      useAnnotationEditor({ initialShapes: [redact], onPinRemoved, onPinRestored })
    )
    act(() => result.current.select('x'))
    expect(result.current.offersColor).toBe(false)
    act(() => result.current.setColor('#3b82f6'))
    expect(result.current.shapes[0]).toEqual(redact)
    expect(result.current.drawColor).toBe('#ef4444')
  })

  it('removeShape pushes to undo and clears selection if the shape was selected', () => {
    const { result } = renderHook(() =>
      useAnnotationEditor({
        initialShapes: [
          { kind: 'rect', id: 's1', x: 0, y: 0, w: 1, h: 1, stroke: '#000', strokeWidth: 1 }
        ],
        onPinRemoved,
        onPinRestored
      })
    )
    act(() => result.current.select('s1'))
    act(() => result.current.removeShape('s1'))
    expect(result.current.shapes).toHaveLength(0)
    expect(result.current.selectedId).toBeNull()
    act(() => result.current.undo())
    expect(result.current.shapes).toHaveLength(1)
  })

  // #2538: a pin's record is kept when its marker goes, so removing a pin is an undo step like
  // any other, and undo or redo restores the record it had.
  it('removeShape takes a pin off as an undo step, and undo restores the same pin', () => {
    const keep = { kind: 'pin' as const, id: 'keep', pinId: 'p1', number: 1, x: 0, y: 0 }
    const gone = { kind: 'pin' as const, id: 'gone', pinId: 'p2', number: 2, x: 5, y: 5 }
    const { result } = renderHook(() =>
      useAnnotationEditor({ initialShapes: [keep], onPinRemoved, onPinRestored })
    )
    act(() => result.current.beginDraft(gone))
    act(() => result.current.commitDraft())
    act(() => result.current.updateShape({ ...gone, x: 9 }))
    act(() => result.current.select('gone'))
    act(() => result.current.removeShape('gone'))

    expect(onPinRemoved.mock.calls).toEqual([['p2']])
    expect(result.current.shapes).toEqual([keep])
    expect(result.current.selectedId).toBeNull()
    expect(result.current.dirty).toBe(true)

    act(() => result.current.undo())
    expect(result.current.shapes).toEqual([keep, { ...gone, x: 9 }])
    expect(onPinRestored.mock.calls).toEqual([['p2']])
    act(() => result.current.redo())
    expect(result.current.shapes).toEqual([keep])
    expect(onPinRemoved.mock.calls).toEqual([['p2'], ['p2']])
  })

  it('removeShape of a pin re-marks a saved editor dirty', () => {
    const keep = { kind: 'pin' as const, id: 'keep', pinId: 'p1', number: 1, x: 0, y: 0 }
    const gone = { kind: 'pin' as const, id: 'gone', pinId: 'p2', number: 2, x: 5, y: 5 }
    const { result } = renderHook(() =>
      useAnnotationEditor({ initialShapes: [keep, gone], onPinRemoved, onPinRestored })
    )
    act(() => result.current.clearDirty(result.current.shapes))
    act(() => result.current.removeShape('gone'))
    expect(result.current.dirty).toBe(true)
  })

  it('undoing a dropped pin removes its record once under StrictMode, and redo restores it once', () => {
    const keep = { kind: 'pin' as const, id: 'keep', pinId: 'p1', number: 1, x: 0, y: 0 }
    const gone = { kind: 'pin' as const, id: 'gone', pinId: 'p2', number: 2, x: 5, y: 5 }
    const { result } = renderHook(
      () => useAnnotationEditor({ initialShapes: [keep], onPinRemoved, onPinRestored }),
      { wrapper: StrictMode }
    )
    act(() => result.current.beginDraft(gone))
    act(() => result.current.commitDraft())
    act(() => result.current.select('gone'))
    // A save reads the layer back as copies.
    act(() => result.current.setShapes([{ ...keep }, { ...gone }]))
    expect(onPinRemoved).not.toHaveBeenCalled()
    expect(onPinRestored).not.toHaveBeenCalled()

    act(() => result.current.undo())
    expect(onPinRemoved.mock.calls).toEqual([['p2']])
    expect(result.current.shapes).toEqual([keep])
    expect(result.current.selectedId).toBeNull()
    expect(result.current.canRedo).toBe(true)

    act(() => result.current.redo())
    expect(onPinRestored.mock.calls).toEqual([['p2']])
    expect(result.current.shapes).toEqual([keep, gone])
  })

  it('an undo or redo that only moves a pin restores and removes no record', () => {
    const pin = { kind: 'pin' as const, id: 'p', pinId: 'p1', number: 1, x: 0, y: 0 }
    const { result } = renderHook(() =>
      useAnnotationEditor({ initialShapes: [pin], onPinRemoved, onPinRestored })
    )
    act(() => result.current.updateShape({ ...pin, x: 7 }))
    act(() => result.current.undo())
    act(() => result.current.redo())
    expect(result.current.shapes).toEqual([{ ...pin, x: 7 }])
    expect(onPinRemoved).not.toHaveBeenCalled()
    expect(onPinRestored).not.toHaveBeenCalled()
  })

  it('a dropped pin restores no record: it was just stored', () => {
    const gone = { kind: 'pin' as const, id: 'gone', pinId: 'p2', number: 2, x: 5, y: 5 }
    const { result } = renderHook(() =>
      useAnnotationEditor({ initialShapes: [], onPinRemoved, onPinRestored })
    )
    act(() => result.current.beginDraft(gone))
    act(() => result.current.commitDraft())
    expect(result.current.shapes).toEqual([gone])
    expect(onPinRestored).not.toHaveBeenCalled()
  })

  it('undoing a pin keeps another shape selected', () => {
    const box = { kind: 'highlight' as const, id: 'h', x: 1, y: 1, w: 20, h: 20, color: '#ff0' }
    const gone = { kind: 'pin' as const, id: 'gone', pinId: 'p2', number: 2, x: 5, y: 5 }
    const { result } = renderHook(() =>
      useAnnotationEditor({ initialShapes: [box], onPinRemoved, onPinRestored })
    )
    act(() => result.current.beginDraft(gone))
    act(() => result.current.commitDraft())
    act(() => result.current.select('h'))

    act(() => result.current.undo())
    expect(result.current.shapes).toEqual([box])
    expect(result.current.selectedId).toBe('h')
  })

  it('removing a pin is an edit, so it ends the redo of another shape', () => {
    const gone = { kind: 'pin' as const, id: 'gone', pinId: 'p2', number: 2, x: 5, y: 5 }
    const box = { kind: 'highlight' as const, id: 'h', x: 1, y: 1, w: 20, h: 20, color: '#ff0' }
    const { result } = renderHook(() =>
      useAnnotationEditor({ initialShapes: [gone], onPinRemoved, onPinRestored })
    )
    act(() => result.current.beginDraft(box))
    act(() => result.current.commitDraft())
    act(() => result.current.undo())
    act(() => result.current.removeShape('gone'))
    expect(result.current.shapes).toEqual([])
    expect(result.current.canRedo).toBe(false)

    act(() => result.current.undo())
    expect(result.current.shapes).toEqual([gone])
    expect(onPinRestored.mock.calls).toEqual([['p2']])
  })

  it('setShapes, which loads the stored layer, reports no pin as removed', () => {
    const pin = { kind: 'pin' as const, id: 'p', pinId: 'p1', number: 1, x: 0, y: 0 }
    const { result } = renderHook(() =>
      useAnnotationEditor({ initialShapes: [pin], onPinRemoved, onPinRestored })
    )
    act(() => result.current.setShapes([]))
    expect(result.current.shapes).toEqual([])
    expect(result.current.dirty).toBe(false)
    expect(onPinRemoved).not.toHaveBeenCalled()
  })

  it('cancelDraft clears the draft without committing', () => {
    const { result } = renderHook(() =>
      useAnnotationEditor({ initialShapes: [], onPinRemoved, onPinRestored })
    )
    act(() =>
      result.current.beginDraft({
        kind: 'rect',
        id: 's1',
        x: 0,
        y: 0,
        w: 5,
        h: 5,
        stroke: '#000',
        strokeWidth: 1
      })
    )
    expect(result.current.draft).not.toBeNull()
    act(() => result.current.cancelDraft())
    expect(result.current.draft).toBeNull()
    expect(result.current.shapes).toHaveLength(0)
    expect(result.current.dirty).toBe(false)
  })

  it('updateShape replaces a shape by id and pushes to undo', () => {
    const { result } = renderHook(() =>
      useAnnotationEditor({
        initialShapes: [
          { kind: 'rect', id: 's1', x: 0, y: 0, w: 10, h: 10, stroke: '#000', strokeWidth: 1 }
        ],
        onPinRemoved,
        onPinRestored
      })
    )
    act(() =>
      result.current.updateShape({
        kind: 'rect',
        id: 's1',
        x: 50,
        y: 60,
        w: 10,
        h: 10,
        stroke: '#000',
        strokeWidth: 1
      })
    )
    expect(result.current.shapes[0]).toMatchObject({ x: 50, y: 60 })
    expect(result.current.dirty).toBe(true)
    act(() => result.current.undo())
    expect(result.current.shapes[0]).toMatchObject({ x: 0, y: 0 })
  })

  it('canUndo and canRedo reflect stack state', () => {
    const { result } = renderHook(() =>
      useAnnotationEditor({ initialShapes: [], onPinRemoved, onPinRestored })
    )
    expect(result.current.canUndo).toBe(false)
    expect(result.current.canRedo).toBe(false)
    act(() =>
      result.current.beginDraft({
        kind: 'rect',
        id: 's1',
        x: 0,
        y: 0,
        w: 10,
        h: 10,
        stroke: '#000',
        strokeWidth: 1
      })
    )
    act(() => result.current.commitDraft())
    expect(result.current.canUndo).toBe(true)
    expect(result.current.canRedo).toBe(false)
    act(() => result.current.undo())
    expect(result.current.canUndo).toBe(false)
    expect(result.current.canRedo).toBe(true)
  })

  // The pin drop begins and commits its draft in one batch, so the commit runs
  // during render, where StrictMode calls state updaters twice.
  it('commits a draft begun in the same batch once under StrictMode', () => {
    const { result } = renderHook(
      () => useAnnotationEditor({ initialShapes: [], onPinRemoved, onPinRestored }),
      {
        wrapper: StrictMode
      }
    )
    act(() => {
      result.current.beginDraft({ kind: 'pin', id: 'p1', pinId: 'pin-1', x: 1, y: 1, number: 1 })
      result.current.commitDraft()
    })
    expect(result.current.shapes.map((s) => s.id)).toEqual(['p1'])
    act(() => result.current.undo())
    expect(result.current.shapes).toEqual([])
    expect(result.current.canUndo).toBe(false)
  })

  it('undo and redo walk drawn shapes and a moved pin back and forward exactly', () => {
    const pin = { kind: 'pin' as const, id: 'p', pinId: 'pin-1', number: 1, x: 1, y: 2 }
    const redact = {
      kind: 'redact' as const,
      id: 'x',
      x: 5,
      y: 6,
      w: 7,
      h: 8,
      mode: 'solid' as const
    }
    const box = { kind: 'highlight' as const, id: 'h', x: 1, y: 1, w: 20, h: 20, color: '#ff0' }
    const { result } = renderHook(() =>
      useAnnotationEditor({ initialShapes: [pin], onPinRemoved, onPinRestored })
    )
    const draw = (shape: AnnotationShape) =>
      act(() => {
        result.current.beginDraft(shape)
        result.current.commitDraft()
      })
    draw(redact)
    act(() => result.current.updateShape({ ...pin, x: 40 }))
    draw(box)
    act(() => result.current.removeShape('x'))

    const steps = [
      [pin],
      [pin, redact],
      [{ ...pin, x: 40 }, redact],
      [{ ...pin, x: 40 }, redact, box],
      [{ ...pin, x: 40 }, box]
    ]
    expect(result.current.shapes).toEqual(steps[4])
    for (const i of [3, 2, 1, 0]) {
      act(() => result.current.undo())
      expect(result.current.shapes).toEqual(steps[i])
    }
    expect(result.current.canUndo).toBe(false)
    for (const i of [1, 2, 3, 4]) {
      act(() => result.current.redo())
      expect(result.current.shapes).toEqual(steps[i])
    }
    expect(result.current.canRedo).toBe(false)
  })

  it('accepts the hand tool', () => {
    const { result } = renderHook(() =>
      useAnnotationEditor({ initialShapes: [], onPinRemoved, onPinRestored })
    )
    act(() => result.current.setTool('hand'))
    expect(result.current.tool).toBe('hand')
  })
})
