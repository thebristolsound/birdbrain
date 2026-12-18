// @vitest-environment happy-dom
import { describe, it, expect, beforeEach, vi } from 'vitest'
import { act, renderHook } from '@testing-library/react'
import type { AnnotationShape } from '@shared/types'
import {
  UNDO_LIMIT,
  useAnnotationEditor
} from '@renderer/components/captures/annotation/useAnnotationEditor'
import { useDeleteToast } from '@renderer/components/captures/annotation/DeleteToast'

const rect = (id: string, x = 10): AnnotationShape => ({
  kind: 'rect',
  id,
  x,
  y: 20,
  w: 30,
  h: 40,
  stroke: '#ef4444',
  strokeWidth: 3
})
const arrow: AnnotationShape = {
  kind: 'arrow',
  id: 'a',
  x1: 100,
  y1: 100,
  x2: 160,
  y2: 120,
  stroke: '#ef4444',
  strokeWidth: 3
}
const pin: AnnotationShape = { kind: 'pin', id: 'p', pinId: 'pin-1', number: 1, x: 50, y: 60 }

const onPinRemoved = vi.fn()

const onPinRestored = vi.fn()

function editorWith(shapes: AnnotationShape[]) {
  const hook = renderHook(() =>
    useAnnotationEditor({ initialShapes: [], onPinRemoved, onPinRestored })
  )
  act(() => hook.result.current.setShapes(shapes))
  return hook.result
}

beforeEach(() => {
  onPinRemoved.mockReset()
  onPinRestored.mockReset()
  localStorage.clear()
})

describe('selecting several annotations', () => {
  it('selects a list, all of them, and nothing', () => {
    const result = editorWith([rect('r1'), rect('r2'), arrow])
    act(() => result.current.selectMany(['r2', 'a']))
    expect(result.current.selectedIds).toEqual(['r2', 'a'])
    // Only one selected shape is "the" selected shape.
    expect(result.current.selectedId).toBeNull()
    act(() => result.current.selectAll())
    expect(result.current.selectedIds).toEqual(['r1', 'r2', 'a'])
    act(() => result.current.select('r1'))
    expect(result.current.selectedIds).toEqual(['r1'])
    expect(result.current.selectedId).toBe('r1')
    act(() => result.current.select(null))
    expect(result.current.selectedIds).toEqual([])
  })

  it('keeps the selection through the read-back of a save, less what it no longer holds', () => {
    const result = editorWith([rect('r1'), rect('r2', 200), arrow])
    act(() => result.current.selectMany(['r1', 'a']))
    // A save reads the layer back as copies.
    act(() => result.current.setShapes([{ ...rect('r1') }, { ...rect('r2', 200) }, { ...arrow }]))
    expect(result.current.selectedIds).toEqual(['r1', 'a'])
    // Another load without the arrow, as when a member's change arrives.
    act(() => result.current.setShapes([rect('r1'), rect('r2', 200)]))
    expect(result.current.selectedIds).toEqual(['r1'])
  })

  it('drops a shape from the selection when an undo takes it away', () => {
    const result = editorWith([rect('r1')])
    act(() => result.current.beginDraft(rect('r2', 90)))
    act(() => result.current.commitDraft())
    act(() => result.current.selectAll())
    act(() => result.current.undo())
    expect(result.current.selectedIds).toEqual(['r1'])
  })
})

describe('moving the selection', () => {
  it('moves every selected shape by the same distance and leaves the rest', () => {
    const result = editorWith([rect('r1'), rect('r2', 200), arrow, pin])
    act(() => result.current.selectMany(['r1', 'a', 'p']))
    act(() => result.current.moveSelected(5, -3))
    expect(result.current.shapes).toEqual([
      { ...rect('r1'), x: 15, y: 17 },
      rect('r2', 200),
      { ...arrow, x1: 105, y1: 97, x2: 165, y2: 117 },
      { ...pin, x: 55, y: 57 }
    ])
    expect(result.current.dirty).toBe(true)
  })

  it('is one undo step, whatever the number of shapes', () => {
    const shapes = [rect('r1'), rect('r2', 200), arrow]
    const result = editorWith(shapes)
    act(() => result.current.selectAll())
    act(() => result.current.moveSelected(1, 0))
    act(() => result.current.moveSelected(0, 10))
    act(() => result.current.undo())
    expect(
      result.current.shapes.map((s) => ('x' in s ? s.x : s.kind === 'draw' ? s.points[0] : s.x1))
    ).toEqual([11, 201, 101])
    act(() => result.current.undo())
    expect(result.current.shapes).toEqual(shapes)
    expect(result.current.canUndo).toBe(false)
  })

  it('adds no step for no distance or no selection', () => {
    const result = editorWith([rect('r1')])
    act(() => result.current.moveSelected(4, 4))
    act(() => result.current.select('r1'))
    act(() => result.current.moveSelected(0, 0))
    expect(result.current.canUndo).toBe(false)
    expect(result.current.shapes).toEqual([rect('r1')])
  })
})

describe('deleting the selection', () => {
  it('removes every selected shape in one undo step, and reports the delete', () => {
    const shapes = [rect('r1'), rect('r2', 200), arrow]
    const result = editorWith(shapes)
    act(() => result.current.selectMany(['r1', 'a']))
    act(() => result.current.removeSelected())
    expect(result.current.shapes).toEqual([rect('r2', 200)])
    expect(result.current.selectedIds).toEqual([])
    expect(result.current.deletion).toMatchObject({
      gone: [rect('r1'), arrow],
      count: 2,
      step: result.current.step
    })
    act(() => result.current.undo())
    expect(result.current.shapes).toEqual(shapes)
  })

  // #2538: the record is kept, so Undo brings the pin back with the rest of the delete.
  it('deletes a selected pin with its record, and undo restores all of them', () => {
    const result = editorWith([rect('r1'), pin])
    act(() => result.current.selectAll())
    act(() => result.current.removeSelected())
    expect(result.current.shapes).toEqual([])
    expect(onPinRemoved.mock.calls).toEqual([['pin-1']])
    expect(result.current.deletion).toMatchObject({ gone: [rect('r1'), pin], count: 2 })
    act(() => result.current.undo())
    expect(result.current.shapes).toEqual([rect('r1'), pin])
    expect(onPinRestored.mock.calls).toEqual([['pin-1']])
  })

  it('reports a pin deleted alone, for the toast that names its number', () => {
    const result = editorWith([rect('r1'), pin])
    act(() => result.current.deleteShape(pin.id))
    expect(result.current.shapes).toEqual([rect('r1')])
    expect(result.current.deletion).toMatchObject({ gone: [pin], count: 1 })
  })

  it('reports nothing when nothing is selected', () => {
    const result = editorWith([rect('r1')])
    act(() => result.current.removeSelected())
    expect(result.current.shapes).toEqual([rect('r1')])
    expect(result.current.deletion).toBeNull()
    expect(result.current.canUndo).toBe(false)
  })

  it('counts a later change as a new step, which the delete is not', () => {
    const result = editorWith([rect('r1'), rect('r2', 200)])
    act(() => result.current.select('r1'))
    act(() => result.current.removeSelected())
    const deleted = result.current.deletion
    expect(deleted?.step).toBe(result.current.step)
    act(() => result.current.select('r2'))
    act(() => result.current.moveSelected(1, 1))
    expect(result.current.step).toBe((deleted?.step ?? 0) + 1)
  })
})

describe('the undo history', () => {
  it(`keeps the last ${UNDO_LIMIT} steps`, () => {
    expect(UNDO_LIMIT).toBe(50)
    const result = editorWith([rect('r1', 0)])
    act(() => result.current.select('r1'))
    for (let i = 0; i < UNDO_LIMIT + 5; i++) act(() => result.current.moveSelected(1, 0))
    let undone = 0
    while (result.current.canUndo) {
      act(() => result.current.undo())
      undone++
    }
    expect(undone).toBe(UNDO_LIMIT)
    // The five oldest moves can no longer be undone.
    expect(result.current.shapes).toEqual([rect('r1', 5)])
    for (let i = 0; i < UNDO_LIMIT; i++) act(() => result.current.redo())
    expect(result.current.shapes).toEqual([rect('r1', UNDO_LIMIT + 5)])
  })
})

describe('the delete toast', () => {
  it('undoes its delete once, however often a toast fading out is clicked', () => {
    const { result } = renderHook(() => {
      const editor = useAnnotationEditor({
        initialShapes: [rect('r1'), rect('r2', 100)],
        onPinRemoved: () => undefined,
        onPinRestored: () => undefined
      })
      return { editor, toast: useDeleteToast(editor, true) }
    })
    act(() => result.current.editor.updateShape(rect('r2', 150)))
    act(() => result.current.editor.select('r1'))
    act(() => result.current.editor.removeSelected())
    // The toast fading out keeps the Undo it was drawn with.
    const fadingUndo = result.current.toast.undo
    act(() => fadingUndo())
    act(() => fadingUndo())
    expect(result.current.editor.shapes).toEqual([rect('r1'), rect('r2', 150)])
  })

  it('undoes nothing from a toast fading out after its offer ended', () => {
    // As Preview report does: the offer ends while the toast still fades out.
    const { result, rerender } = renderHook(
      ({ offered }) => {
        const editor = useAnnotationEditor({
          initialShapes: [rect('r1'), rect('r2', 100)],
          onPinRemoved: () => undefined,
          onPinRestored: () => undefined
        })
        return { editor, toast: useDeleteToast(editor, offered) }
      },
      { initialProps: { offered: true } }
    )
    act(() => result.current.editor.select('r1'))
    act(() => result.current.editor.removeSelected())
    const fadingUndo = result.current.toast.undo
    rerender({ offered: false })
    act(() => fadingUndo())
    expect(result.current.editor.shapes).toEqual([rect('r2', 100)])
  })
})
