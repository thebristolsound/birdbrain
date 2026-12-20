// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { act, cleanup, fireEvent, render, renderHook } from '@testing-library/react'
import type { AnnotationShape } from '@shared/types'
import { AnnotationCanvas } from '@renderer/components/captures/annotation/AnnotationCanvas'
import {
  useAnnotationEditor,
  type AnnotationTool
} from '@renderer/components/captures/annotation/useAnnotationEditor'

// Known answers for what the editor stores, committed before #2532 and #2533
// change selection, moving and resizing (ADR-0064). The stored shapes are what
// the report draws, so these values must not move with that work: a drawn
// shape of each kind, a shape of each kind moved, and a delete undone.

function stubContext(canvas: HTMLCanvasElement) {
  return new Proxy({ canvas } as Record<string, unknown>, {
    get(target, key: string) {
      if (key in target) return target[key]
      if (key === 'getImageData') return () => ({ data: [0, 0, 0, 0] })
      if (key === 'measureText') return () => ({ width: 0 })
      return () => undefined
    },
    set(target, key: string, value) {
      target[key] = value
      return true
    }
  })
}

beforeEach(() => {
  localStorage.clear()
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockImplementation(function (
    this: HTMLCanvasElement
  ) {
    return stubContext(this) as unknown as RenderingContext
  } as HTMLCanvasElement['getContext'])
})

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
})

// Two image pixels to one screen pixel, with no pan.
const SCALE = 0.5

let editor: ReturnType<typeof useAnnotationEditor>

function Harness() {
  editor = useAnnotationEditor({
    initialShapes: [],
    onPinRemoved: () => undefined,
    onPinRestored: () => undefined
  })
  return (
    <AnnotationCanvas
      imageUrl=""
      imageWidth={2000}
      imageHeight={1600}
      shapes={editor.shapes}
      draft={editor.draft}
      editable
      tool={editor.tool}
      color={editor.color}
      strokeWidth={editor.strokeWidth}
      onDraftBegin={editor.beginDraft}
      onDraftExtend={editor.extendDraft}
      onDraftCommit={editor.commitDraft}
      containerWidth={1000}
      containerHeight={800}
      scale={SCALE}
      panX={0}
      panY={0}
    />
  )
}

function stage(): Element {
  const el = document.querySelector('.konvajs-content')
  if (!el) throw new Error('the Konva stage is not mounted')
  return el
}

const screenAt = (x: number, y: number) => ({ clientX: x * SCALE, clientY: y * SCALE })

/** Drags with the left button from one image point to another, in four moves. */
function drawWith(tool: AnnotationTool, from: [number, number], to: [number, number]) {
  act(() => editor.setTool(tool))
  fireEvent.mouseDown(stage(), { ...screenAt(...from), button: 0, buttons: 1 })
  for (let i = 1; i <= 4; i++) {
    const x = from[0] + ((to[0] - from[0]) * i) / 4
    const y = from[1] + ((to[1] - from[1]) * i) / 4
    fireEvent.mouseMove(stage(), { ...screenAt(x, y), buttons: 1 })
  }
  fireEvent.mouseUp(stage(), { ...screenAt(...to), button: 0 })
}

/** The stored shape without its generated id. */
function stored(index = 0) {
  return Object.fromEntries(Object.entries(editor.shapes[index]).filter(([key]) => key !== 'id'))
}

describe('known answers: drawing stores these values', () => {
  beforeEach(() => {
    render(<Harness />)
  })

  it('a rectangle', () => {
    drawWith('rect', [300, 200], [500, 360])
    expect(stored()).toEqual({
      kind: 'rect',
      x: 300,
      y: 200,
      w: 200,
      h: 160,
      stroke: '#ef4444',
      strokeWidth: 3
    })
  })

  it('a rectangle dragged up and to the left', () => {
    drawWith('rect', [500, 360], [300, 200])
    expect(stored()).toEqual({
      kind: 'rect',
      x: 300,
      y: 200,
      w: 200,
      h: 160,
      stroke: '#ef4444',
      strokeWidth: 3
    })
  })

  it('a highlight', () => {
    drawWith('highlight', [300, 200], [500, 240])
    // Each tool starts in its own color (#2534): a highlight in yellow.
    expect(stored()).toEqual({ kind: 'highlight', x: 300, y: 200, w: 200, h: 40, color: '#facc15' })
  })

  it('a Redaction', () => {
    drawWith('redact', [300, 200], [500, 360])
    expect(stored()).toEqual({ kind: 'redact', x: 300, y: 200, w: 200, h: 160, mode: 'solid' })
  })

  it('an arrow', () => {
    drawWith('arrow', [300, 200], [500, 360])
    expect(stored()).toEqual({
      kind: 'arrow',
      x1: 300,
      y1: 200,
      x2: 500,
      y2: 360,
      // An arrow starts in orange (#2534).
      stroke: '#f97316',
      strokeWidth: 3
    })
  })

  it('the picked color for the tool in hand, and the stroke for every tool', () => {
    act(() => editor.setTool('rect'))
    act(() => {
      editor.setColor('#3b82f6')
      editor.setStrokeWidth(5)
    })
    drawWith('rect', [300, 200], [500, 360])
    drawWith('arrow', [600, 600], [700, 650])
    drawWith('highlight', [100, 900], [400, 940])
    expect([stored(0), stored(1), stored(2)]).toEqual([
      { kind: 'rect', x: 300, y: 200, w: 200, h: 160, stroke: '#3b82f6', strokeWidth: 5 },
      // Each tool keeps its own color (#2534); the stroke is shared.
      { kind: 'arrow', x1: 600, y1: 600, x2: 700, y2: 650, stroke: '#f97316', strokeWidth: 5 },
      { kind: 'highlight', x: 100, y: 900, w: 300, h: 40, color: '#facc15' }
    ])
  })
})

const RECT: AnnotationShape = {
  kind: 'rect',
  id: 'r',
  x: 300,
  y: 200,
  w: 200,
  h: 160,
  stroke: '#ef4444',
  strokeWidth: 3
}
const ARROW: AnnotationShape = {
  kind: 'arrow',
  id: 'a',
  x1: 600,
  y1: 600,
  x2: 700,
  y2: 650,
  stroke: '#22c55e',
  strokeWidth: 2
}
const HIGHLIGHT: AnnotationShape = {
  kind: 'highlight',
  id: 'h',
  x: 100,
  y: 900,
  w: 300,
  h: 40,
  color: '#f59e0b'
}
const REDACT: AnnotationShape = {
  kind: 'redact',
  id: 'x',
  x: 50,
  y: 50,
  w: 80,
  h: 30,
  mode: 'solid'
}
const PIN: AnnotationShape = { kind: 'pin', id: 'p', pinId: 'pin-1', number: 1, x: 900, y: 120 }
const LAYER = [RECT, ARROW, HIGHLIGHT, REDACT, PIN]

describe('known answers: an edit stores these values', () => {
  const onPinRemoved = vi.fn()
  const onPinRestored = vi.fn()

  function loaded() {
    onPinRemoved.mockReset()
    onPinRestored.mockReset()
    const hook = renderHook(() =>
      useAnnotationEditor({ initialShapes: [], onPinRemoved, onPinRestored })
    )
    act(() => hook.result.current.setShapes(LAYER))
    return hook.result
  }

  it('moves each kind by the same distance and changes nothing else', () => {
    const result = loaded()
    act(() => result.current.updateShape({ ...RECT, x: 307, y: 197 }))
    act(() => result.current.updateShape({ ...ARROW, x1: 607, y1: 597, x2: 707, y2: 647 }))
    act(() => result.current.updateShape({ ...HIGHLIGHT, x: 107, y: 897 }))
    act(() => result.current.updateShape({ ...REDACT, x: 57, y: 47 }))
    act(() => result.current.updateShape({ ...PIN, x: 907, y: 117 }))
    expect(result.current.shapes).toEqual([
      { kind: 'rect', id: 'r', x: 307, y: 197, w: 200, h: 160, stroke: '#ef4444', strokeWidth: 3 },
      {
        kind: 'arrow',
        id: 'a',
        x1: 607,
        y1: 597,
        x2: 707,
        y2: 647,
        stroke: '#22c55e',
        strokeWidth: 2
      },
      { kind: 'highlight', id: 'h', x: 107, y: 897, w: 300, h: 40, color: '#f59e0b' },
      { kind: 'redact', id: 'x', x: 57, y: 47, w: 80, h: 30, mode: 'solid' },
      { kind: 'pin', id: 'p', pinId: 'pin-1', number: 1, x: 907, y: 117 }
    ])
  })

  it('undoes each move back to the exact stored layer', () => {
    const result = loaded()
    act(() => result.current.updateShape({ ...RECT, x: 307, y: 197 }))
    act(() => result.current.updateShape({ ...PIN, x: 907, y: 117 }))
    act(() => result.current.undo())
    act(() => result.current.undo())
    expect(result.current.shapes).toEqual(LAYER)
    expect(result.current.canUndo).toBe(false)
  })

  it('deletes a shape, and undo puts it back in its place', () => {
    const result = loaded()
    act(() => result.current.removeShape('a'))
    expect(result.current.shapes).toEqual([RECT, HIGHLIGHT, REDACT, PIN])
    act(() => result.current.undo())
    expect(result.current.shapes).toEqual(LAYER)
    act(() => result.current.redo())
    expect(result.current.shapes).toEqual([RECT, HIGHLIGHT, REDACT, PIN])
  })

  // Changed by #2538, which keeps a deleted pin's record: undo now puts the marker back in its
  // place, with the same pin id and number, and restores the record.
  it('deletes a pin with its record, and undo puts the same pin back in its place', () => {
    const result = loaded()
    act(() => result.current.removeShape('p'))
    expect(result.current.shapes).toEqual([RECT, ARROW, HIGHLIGHT, REDACT])
    expect(onPinRemoved.mock.calls).toEqual([['pin-1']])
    act(() => result.current.undo())
    expect(result.current.shapes).toEqual(LAYER)
    expect(result.current.shapes[4]).toEqual({
      kind: 'pin',
      id: 'p',
      pinId: 'pin-1',
      number: 1,
      x: 900,
      y: 120
    })
    expect(onPinRestored.mock.calls).toEqual([['pin-1']])
  })
})

// Committed before #2540 gives a dropped pin its fall and ripple: those are drawn on screen only,
// and the point a drop reports, and so the pin the report draws, must not move with them.
describe('known answers: a pin drop reports this point', () => {
  it('the image point under the press, at any scale', () => {
    const drops: Array<[number, number]> = []
    render(
      <AnnotationCanvas
        imageUrl=""
        imageWidth={2000}
        imageHeight={1600}
        shapes={[]}
        draft={null}
        editable
        tool="pin"
        onPinDrop={(x, y) => drops.push([x, y])}
        containerWidth={1000}
        containerHeight={800}
        scale={SCALE}
        panX={0}
        panY={0}
      />
    )
    fireEvent.mouseDown(stage(), { ...screenAt(900, 120), button: 0, buttons: 1 })
    fireEvent.mouseUp(stage(), { ...screenAt(900, 120), button: 0 })
    expect(drops).toEqual([[900, 120]])
  })
})
