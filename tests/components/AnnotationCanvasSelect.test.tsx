// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { act, cleanup, fireEvent, render, waitFor } from '@testing-library/react'
import Konva from 'konva'
import type { AnnotationShape } from '@shared/types'
import { AnnotationCanvas } from '@renderer/components/captures/annotation/AnnotationCanvas'
import {
  useAnnotationEditor,
  type AnnotationTool
} from '@renderer/components/captures/annotation/useAnnotationEditor'

// Konva runs here, its drawing context stubbed. jsdom draws no hit canvas, so a
// press finds the annotation the test names through the stage's hit test.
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

// Two image pixels to one screen pixel.
const SCALE = 0.5

const RECT: AnnotationShape = {
  kind: 'rect',
  id: 'r',
  x: 100,
  y: 100,
  w: 200,
  h: 100,
  stroke: '#ef4444',
  strokeWidth: 4
}
const ARROW: AnnotationShape = {
  kind: 'arrow',
  id: 'a',
  x1: 600,
  y1: 600,
  x2: 800,
  y2: 700,
  stroke: '#ef4444',
  strokeWidth: 4
}
const REDACT: AnnotationShape = {
  kind: 'redact',
  id: 'x',
  x: 1200,
  y: 200,
  w: 200,
  h: 80,
  mode: 'solid'
}
const PIN: AnnotationShape = { kind: 'pin', id: 'p', pinId: 'pin-1', number: 1, x: 1500, y: 1000 }
const LAYER = [RECT, ARROW, REDACT, PIN]

let editor: ReturnType<typeof useAnnotationEditor>
let editable: boolean
const onPinClick = vi.fn()
const onReset = vi.fn()

function Harness() {
  editor = useAnnotationEditor({
    initialShapes: LAYER,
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
      editable={editable}
      tool={editor.tool}
      selectedIds={editor.selectedIds}
      onSelect={editor.selectMany}
      onMove={editor.moveSelected}
      onShapeChange={editor.updateShape}
      onPinClick={onPinClick}
      onResetView={onReset}
      onDraftBegin={editor.beginDraft}
      onDraftExtend={editor.extendDraft}
      onDraftCommit={editor.commitDraft}
      onDraftCancel={editor.cancelDraft}
      onLabelFinish={editor.finishLabel}
      labelSize={editor.labelSize}
      color={editor.drawColor}
      strokeWidth={editor.drawStroke}
      containerWidth={1000}
      containerHeight={800}
      scale={SCALE}
      panX={0}
      panY={0}
    />
  )
}

let rerender: (ui: React.ReactElement) => void
// The annotation the next press lands on, or none for empty space.
let under: string | null

beforeEach(() => {
  localStorage.clear()
  editable = true
  under = null
  onPinClick.mockReset()
  onReset.mockReset()
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockImplementation(function (
    this: HTMLCanvasElement
  ) {
    return stubContext(this) as unknown as RenderingContext
  } as HTMLCanvasElement['getContext'])
  vi.spyOn(Konva.Stage.prototype, 'getIntersection').mockImplementation(function (
    this: Konva.Stage
  ) {
    if (under === null) return null
    // A handle is hit itself; an annotation by any of its parts.
    if (under.startsWith('handle-')) return this.findOne<Konva.Shape>(`#${under}`) ?? null
    const slot = this.findOne(`#${under}`) as Konva.Group | undefined
    // As Konva does, a part that does not listen, such as a pin's ripple, is never hit.
    return (
      (slot?.findOne((n: Konva.Node) => n instanceof Konva.Shape && n.listening()) as
        Konva.Shape | undefined) ?? null
    )
  })
  ;({ rerender } = render(<Harness />))
})

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
})

function content(): Element {
  const el = document.querySelector('.konvajs-content')
  if (!el) throw new Error('the Konva stage is not mounted')
  return el
}

type Point = [number, number]
const at = ([x, y]: Point) => ({ clientX: x * SCALE, clientY: y * SCALE })

function press(p: Point, on: string | null = null, init: MouseEventInit = {}) {
  under = on
  fireEvent.mouseDown(content(), { ...at(p), button: 0, buttons: 1, ...init })
}
const move = (p: Point, init: MouseEventInit = {}) =>
  fireEvent.mouseMove(content(), { ...at(p), buttons: 1, ...init })
const release = (p: Point, init: MouseEventInit = {}) =>
  fireEvent.mouseUp(content(), { ...at(p), button: 0, ...init })

/** A press, one move and a release where the move ended. */
function drag(from: Point, to: Point, on: string | null = null, init: MouseEventInit = {}) {
  press(from, on, init)
  move(to)
  release(to)
}

function click(p: Point, on: string | null, init: MouseEventInit = {}) {
  press(p, on, init)
  release(p)
}

function pick(tool: AnnotationTool) {
  act(() => editor.setTool(tool))
}

const selectionBox = () => Konva.stages[0].findOne<Konva.Rect>('.selection-box')

describe('freehand strokes', () => {
  it('drops one and two samples, then selects a stroke and scales only its points', () => {
    pick('draw')
    click([10, 10], null)
    drag([10, 10], [30, 20])
    expect(editor.shapes).toEqual(LAYER)
    expect(editor.canUndo).toBe(false)
    press([10, 10])
    move([30, 20])
    move([50, 30])
    release([50, 30])
    const id = editor.selectedId!
    expect(editor.shapes.at(-1)).toEqual({
      id,
      kind: 'draw',
      points: [10, 10, 30, 20, 50, 30],
      stroke: '#a855f7',
      strokeWidth: 3
    })
    const stage = Konva.stages[0]
    stage.draw()
    expect(stage.find('.resize-handle')).toHaveLength(8)
    expect(stage.findOne<Konva.Shape>('.freehand')?.lineCap()).toBe('round')
    drag([60, 40], [100, 60], 'handle-se')
    expect(editor.shapes.at(-1)).toMatchObject({ points: [10, 10, 50, 30, 90, 50], strokeWidth: 3 })
    act(() => editor.undo())
    expect(editor.shapes.at(-1)).toMatchObject({ points: [10, 10, 30, 20, 50, 30] })
    pick('select')
    drag([30, 20], [60, 40], id)
    act(() => editor.setColor('#22c55e'))
    act(() => editor.setStrokeWidth(10))
    expect(editor.shapes.at(-1)).toMatchObject({
      points: [40, 30, 60, 40, 80, 50],
      stroke: '#22c55e',
      strokeWidth: 10
    })
    act(() => editor.selectMany(['r', id]))
    act(() => editor.moveSelected(1, 0))
    expect(editor.shapes[0]).toMatchObject({ x: 101 })
    expect(editor.shapes.at(-1)).toMatchObject({ points: [41, 30, 61, 40, 81, 50] })
    act(() => editor.removeSelected())
    expect(editor.shapes).toEqual(LAYER.slice(1))
    act(() => editor.undo())
    expect(editor.shapes.at(-1)?.id).toBe(id)
  })
})

describe('labels', () => {
  const field = () => document.querySelector('textarea')!
  const type = (value: string) => fireEvent.change(field(), { target: { value } })
  it('places a label on Escape, cancels an edit, and keeps or removes text in one step', () => {
    pick('label')
    click([20, 40], null)
    expect(document.activeElement).toBe(field())
    type('   ')
    fireEvent.keyDown(field(), { key: 'Enter' })
    expect(editor.shapes).toEqual(LAYER)
    click([20, 40], null)
    type('WW WW\n<&"')
    fireEvent.keyDown(field(), { key: 'Escape' })
    const label = editor.shapes.at(-1)!
    expect(label).toMatchObject({
      kind: 'label',
      x: 20,
      y: 40,
      color: '#ef4444',
      size: 'M',
      text: 'WW WW\n<&"'
    })
    expect(editor.selectedIds).toEqual([label.id])
    expect(Konva.stages[0].find('.resize-handle').map((h) => h.id())).toEqual([
      'handle-e',
      'handle-w'
    ])
    click([25, 45], label.id)
    expect(field().selectionEnd).toBe(field().value.length)
    type('discard')
    fireEvent.keyDown(field(), { key: 'Escape' })
    expect(editor.shapes.at(-1)).toEqual(label)
    click([25, 45], label.id)
    type('change')
    type('changed')
    fireEvent.keyDown(field(), { key: 'Enter' })
    expect(editor.shapes.at(-1)).toMatchObject({ text: 'changed' })
    act(() => editor.undo())
    expect(editor.shapes.at(-1)).toEqual(label)
    click([25, 45], label.id)
    type('')
    fireEvent.keyDown(field(), { key: 'Enter' })
    expect(editor.shapes).toEqual(LAYER)
    act(() => editor.undo())
    expect(editor.shapes.at(-1)).toEqual(label)
  })

  it('reopens a label on the platform double-click, not on two quick single clicks', () => {
    pick('label')
    click([20, 40], null)
    type('Gate')
    fireEvent.keyDown(field(), { key: 'Enter' })
    const id = editor.shapes.at(-1)!.id
    pick('select')
    click([25, 45], id, { detail: 1 })
    click([25, 45], id, { detail: 1 })
    expect(document.querySelector('textarea')).toBeNull()
    expect(editor.selectedIds).toEqual([id])
    // Konva pairs clicks, so the pair it hears as one double-click starts here.
    click([25, 45], id, { detail: 1 })
    press([25, 45], id, { detail: 2 })
    release([25, 45], { detail: 2 })
    expect(field().value).toBe('Gate')
    expect(editor.selectedIds).toEqual([])
  })

  it('keeps characters the report cannot draw out of a pasted label', () => {
    pick('label')
    click([20, 40], null)
    type('log\u001b[0m\fpage\u0000\r\nend￿')
    expect(field().value).toBe('log[0mpage\nend')
    fireEvent.blur(field())
    expect(editor.shapes.at(-1)).toMatchObject({ kind: 'label', text: 'log[0mpage\nend' })
  })

  it('places an open label after a drag that annotating ended before its release', () => {
    pick('rect')
    press([10, 10])
    move([40, 40])
    editable = false
    rerender(<Harness />)
    act(() => editor.cancelDraft())
    release([40, 40])
    editable = true
    rerender(<Harness />)
    pick('label')
    click([20, 40], null)
    expect(document.activeElement).toBe(field())
    expect(editor.shapes).toEqual(LAYER)
    expect(editor.canUndo).toBe(false)
  })

  it('wraps at 60 px, moves and restyles the selected label', () => {
    pick('label')
    act(() => editor.setSize('L'))
    click([20, 40], null)
    type('WW WW\n<&"')
    fireEvent.blur(field())
    pick('select')
    drag([110, 60], [30, 60], 'handle-e')
    expect(editor.shapes.at(-1)).toMatchObject({ x: 20, size: 'L', wrapWidth: 60 })
    const id = editor.selectedId!
    const node = Konva.stages[0].findOne<Konva.Group>('#' + id)!
    expect(node.findOne<Konva.Text>('Text')?.text()).toBe('WW\nWW\n<&"')
    drag([20, 60], [0, 60], 'handle-w')
    expect(editor.shapes.at(-1)).toMatchObject({ x: 0, wrapWidth: 80 })
    drag([20, 60], [40, 70], id)
    act(() => editor.setSize('S'))
    act(() => editor.setColor('#facc15'))
    expect(editor.shapes.at(-1)).toMatchObject({ x: 20, y: 50, size: 'S', color: '#facc15' })
    expect(node.findOne<Konva.Text>('Text')?.fill()).toBe('#09090b')
    expect(editor.showStroke).toBe(false)
    act(() => editor.selectMany([id, 'r']))
    expect(editor.showStroke).toBe(true)
    act(() => editor.setSize('M'))
    act(() => editor.setStrokeWidth(6))
    expect(editor.shapes[0]).toMatchObject({ strokeWidth: 6 })
    expect(editor.shapes.at(-1)).toMatchObject({ size: 'M' })
  })
})

// The stored annotations have not loaded, or the Operator is reading.
describe('a canvas that is locked', () => {
  const lock = (locked: boolean) => {
    editable = !locked
    rerender(<Harness />)
  }
  const field = () => document.querySelector('textarea')
  const drawStroke = () => {
    press([10, 10])
    move([30, 20])
    move([50, 30])
    release([50, 30])
  }

  it('opens no label field with the Text label tool, and does once unlocked', () => {
    pick('label')
    lock(true)
    click([20, 40], null)
    expect(field()).toBeNull()
    expect(editor.draft).toBeNull()
    lock(false)
    click([20, 40], null)
    expect(field()).not.toBeNull()
  })

  it('reopens no placed label on a click with Text label or on a double-click', () => {
    pick('label')
    click([20, 40], null)
    fireEvent.change(field()!, { target: { value: 'Gate' } })
    fireEvent.keyDown(field()!, { key: 'Enter' })
    const { id } = editor.shapes.at(-1)!
    const doubleClick = () => {
      click([25, 45], id, { detail: 1 })
      press([25, 45], id, { detail: 2 })
      release([25, 45], { detail: 2 })
    }
    lock(true)
    click([25, 45], id)
    expect(field()).toBeNull()
    pick('select')
    doubleClick()
    expect(editor.draft).toBeNull()
    expect(field()).toBeNull()
    lock(false)
    doubleClick()
    expect(field()?.value).toBe('Gate')
  })

  it('draws no stroke, and does once unlocked', () => {
    pick('draw')
    lock(true)
    drawStroke()
    expect(editor.draft).toBeNull()
    expect(editor.shapes).toEqual(LAYER)
    expect(editor.canUndo).toBe(false)
    lock(false)
    drawStroke()
    expect(editor.shapes.at(-1)).toMatchObject({ kind: 'draw', points: [10, 10, 30, 20, 50, 30] })
  })
})

describe('clicking annotations', () => {
  it('selects one, and Shift-click adds and removes', () => {
    click([150, 100], 'r')
    expect(editor.selectedIds).toEqual(['r'])
    click([700, 650], 'a', { shiftKey: true })
    expect(editor.selectedIds).toEqual(['r', 'a'])
    click([1300, 240], 'x', { shiftKey: true })
    expect(editor.selectedIds).toEqual(['r', 'a', 'x'])
    click([150, 100], 'r', { shiftKey: true })
    expect(editor.selectedIds).toEqual(['a', 'x'])
  })

  it('narrows several to the one clicked, and empty space clears them', () => {
    act(() => editor.selectMany(['r', 'a', 'x']))
    click([700, 650], 'a')
    expect(editor.selectedIds).toEqual(['a'])
    click([1000, 1000], null)
    expect(editor.selectedIds).toEqual([])
  })

  it('opens a pin on a click, not after a drag', () => {
    click([1500, 990], 'p')
    expect(onPinClick.mock.calls).toEqual([['pin-1']])
    drag([1500, 990], [1540, 990], 'p')
    expect(onPinClick).toHaveBeenCalledTimes(1)
    expect(editor.shapes.find((s) => s.id === 'p')).toMatchObject({ x: 1540, y: 1000 })
  })

  it('selects nothing while reading', () => {
    editable = false
    rerender(<Harness />)
    click([150, 100], 'r')
    expect(editor.selectedIds).toEqual([])
  })
})

describe('dragging selected annotations', () => {
  it('moves every selected one by the same distance, as one undo step', () => {
    act(() => editor.selectMany(['r', 'a', 'p']))
    press([150, 100], 'r')
    move([160, 120])
    move([190, 140])
    // Drawn where they would land, and not yet stored.
    const drawn = Konva.stages[0].findOne<Konva.Group>('#r')?.findOne<Konva.Rect>('Rect')
    expect([drawn?.x(), drawn?.y()]).toEqual([140, 140])
    expect(editor.shapes).toEqual(LAYER)
    release([190, 140])
    expect(editor.selectedIds).toEqual(['r', 'a', 'p'])
    expect(editor.shapes).toEqual([
      { ...RECT, x: 140, y: 140 },
      { ...ARROW, x1: 640, y1: 640, x2: 840, y2: 740 },
      REDACT,
      { ...PIN, x: 1540, y: 1040 }
    ])
    act(() => editor.undo())
    expect(editor.shapes).toEqual(LAYER)
    expect(editor.canUndo).toBe(false)
  })

  it('selects and moves an annotation that was not selected', () => {
    act(() => editor.selectMany(['a']))
    drag([150, 100], [150, 140], 'r')
    expect(editor.selectedIds).toEqual(['r'])
    expect(editor.shapes[0]).toEqual({ ...RECT, y: 140 })
    expect(editor.shapes[1]).toEqual(ARROW)
  })

  it('ignores a press that moves less than 3 screen pixels', () => {
    drag([150, 100], [153, 102], 'r')
    expect(editor.shapes).toEqual(LAYER)
    expect(editor.canUndo).toBe(false)
  })

  it('stores the move when the release is outside the window', () => {
    act(() => editor.selectMany(['r']))
    press([150, 100], 'r')
    move([200, 100])
    fireEvent.mouseMove(document, { ...at([-100, -60]), buttons: 1 })
    fireEvent.mouseUp(document, { ...at([-100, -60]), button: 0 })
    expect(editor.shapes[0]).toEqual({ ...RECT, x: -150, y: -60 })
  })

  it('stores the move as last drawn when the release went unheard', () => {
    press([150, 100], 'r')
    move([250, 100])
    fireEvent.mouseMove(content(), { ...at([400, 400]), buttons: 0 })
    expect(editor.shapes[0]).toEqual({ ...RECT, x: 200 })
    fireEvent.mouseMove(content(), { ...at([500, 500]), buttons: 0 })
    expect(editor.shapes[0]).toEqual({ ...RECT, x: 200 })
  })

  it('stores nothing when annotating ends mid-drag', () => {
    press([150, 100], 'r')
    move([250, 100])
    editable = false
    rerender(<Harness />)
    release([250, 100])
    editable = true
    rerender(<Harness />)
    move([300, 300])
    release([300, 300])
    expect(editor.shapes).toEqual(LAYER)
  })

  it('moves the selection with any tool but the Hand', () => {
    pick('rect')
    drag([150, 100], [150, 200], 'r')
    expect(editor.shapes[0]).toEqual({ ...RECT, y: 200 })
    expect(editor.draft).toBeNull()
  })
})

describe('dragging a box from empty space', () => {
  it('draws the box and selects every annotation it touches', () => {
    press([50, 50])
    move([500, 300])
    move([1000, 650])
    expect(selectionBox()?.size()).toEqual({ width: 950, height: 600 })
    expect(editor.selectedIds).toEqual([])
    release([1000, 650])
    // The rectangle lies inside, the arrow crosses the box's edge, the Redaction and the pin lie outside.
    expect(editor.selectedIds).toEqual(['r', 'a'])
    expect(selectionBox()).toBeUndefined()
  })

  it('adds to the selection with Shift', () => {
    act(() => editor.selectMany(['p']))
    drag([1100, 150], [1450, 260], null, { shiftKey: true })
    expect(editor.selectedIds).toEqual(['p', 'x'])
  })

  it('replaces the selection without Shift', () => {
    act(() => editor.selectMany(['p', 'r']))
    drag([1100, 150], [1450, 260])
    expect(editor.selectedIds).toEqual(['x'])
  })

  it('is drawn only with Select: another tool draws its shape, which is selected', () => {
    pick('redact')
    drag([50, 50], [1000, 650])
    expect(selectionBox()).toBeUndefined()
    expect(editor.shapes).toHaveLength(LAYER.length + 1)
    expect(editor.selectedIds).toEqual([editor.shapes[LAYER.length].id])
  })
})

describe('outlines', () => {
  it('outlines each selected annotation 4 screen pixels out, 1.5 wide, at any zoom', () => {
    act(() => editor.selectMany(['r', 'x']))
    const outlines = Konva.stages[0].getLayers()[2].find<Konva.Rect>('Rect')
    // At two image pixels a screen pixel, 4 px is 8 and 1.5 px is 3. The rectangle's stroke adds 2.
    expect(
      outlines.map((r) => ({
        x: r.x(),
        y: r.y(),
        w: r.width(),
        h: r.height(),
        line: r.strokeWidth()
      }))
    ).toEqual([
      { x: 90, y: 90, w: 220, h: 120, line: 3 },
      { x: 1192, y: 192, w: 216, h: 96, line: 3 }
    ])
    expect(new Set(outlines.map((r) => r.stroke()))).toEqual(new Set(['#4f52e0']))
  })

  it('rings a selected pin around its head', () => {
    act(() => editor.selectMany(['p']))
    const ring = Konva.stages[0].getLayers()[2].findOne<Konva.Circle>('Circle')
    expect([ring?.x(), ring?.y(), ring?.radius()]).toEqual([1500, 1000 - 36.8, 26 + 8])
  })
})

const handles = () => Konva.stages[0].find<Konva.Shape>('.resize-handle')
const readoutText = () => document.querySelector('[data-testid="annotation-size-readout"]')

describe('handles', () => {
  it('shows eight on the outline of the one selected box, 9 screen pixels square', () => {
    act(() => editor.select('r'))
    // The outline runs from (90, 90) to (310, 210) in image pixels; 9 px at this zoom is 18.
    expect(
      handles().map((h) => [h.getAttr('handle'), h.x(), h.y(), h.width(), h.height()])
    ).toEqual([
      ['nw', 90, 90, 18, 18],
      ['n', 200, 90, 18, 18],
      ['ne', 310, 90, 18, 18],
      ['e', 310, 150, 18, 18],
      ['se', 310, 210, 18, 18],
      ['s', 200, 210, 18, 18],
      ['sw', 90, 210, 18, 18],
      ['w', 90, 150, 18, 18]
    ])
  })

  it('shows two round ends on an arrow, none on a pin, and none on several', () => {
    act(() => editor.select('a'))
    expect(
      handles().map((h) => [h.getAttr('handle'), h.className, h.x(), h.y(), h.width()])
    ).toEqual([
      ['start', 'Circle', 600, 600, 22],
      ['end', 'Circle', 800, 700, 22]
    ])
    act(() => editor.select('p'))
    expect(handles()).toHaveLength(0)
    act(() => editor.selectMany(['r', 'x']))
    expect(handles()).toHaveLength(0)
  })

  it('hides while the selection is moved', () => {
    act(() => editor.select('r'))
    press([150, 100], 'r')
    move([200, 150])
    expect(handles()).toHaveLength(0)
    release([200, 150])
    expect(handles()).toHaveLength(8)
  })
})

describe('resizing from a handle', () => {
  beforeEach(() => act(() => editor.select('r')))

  it('stores the new size as one step, keeping the opposite corner', () => {
    press([310, 210], 'handle-se')
    move([410, 260])
    // Drawn at the new size before the release stores it.
    expect(editor.shapes[0]).toEqual(RECT)
    release([410, 260])
    expect(editor.shapes[0]).toEqual({ ...RECT, w: 300, h: 150 })
    expect(editor.selectedIds).toEqual(['r'])
    act(() => editor.undo())
    expect(editor.shapes[0]).toEqual(RECT)
  })

  it('stops at the minimum when dragged past the opposite corner', () => {
    drag([90, 90], [900, 900], 'handle-nw')
    expect(editor.shapes[0]).toEqual({ ...RECT, x: 294, y: 194, w: 6, h: 6 })
  })

  it('keeps a rectangle square with Shift', () => {
    press([310, 210], 'handle-se')
    move([410, 220], { shiftKey: true })
    release([410, 220], { shiftKey: true })
    expect(editor.shapes[0]).toEqual({ ...RECT, w: 300, h: 300 })
  })

  it('moves one end of an arrow', () => {
    act(() => editor.select('a'))
    drag([800, 700], [900, 640], 'handle-end')
    expect(editor.shapes[1]).toEqual({ ...ARROW, x2: 900, y2: 640 })
  })

  it('stores nothing for a press on a handle that does not move', () => {
    const step = editor.step
    click([310, 210], 'handle-se')
    expect(editor.step).toBe(step)
    expect(editor.shapes).toEqual(LAYER)
  })

  it('reads out the size in image pixels beside the dragged corner, until the release', () => {
    press([310, 210], 'handle-se')
    move([410, 260])
    const box = readoutText() as HTMLElement
    expect(box.textContent).toBe('300 × 150')
    // The corner is at (400, 250), (200, 125) on screen; the readout sits 10 px below and right.
    expect([box.style.left, box.style.top, box.style.transform]).toEqual([
      '210px',
      '135px',
      'translate(0, 0)'
    ])
    release([410, 260])
    expect(readoutText()).toBeNull()
  })
})

describe('drawing', () => {
  it('discards a rectangle smaller than 4 by 4, and selects one that is kept', () => {
    pick('rect')
    drag([50, 50], [53, 90])
    expect(editor.shapes).toEqual(LAYER)
    expect(editor.selectedIds).toEqual([])
    press([50, 50])
    move([250, 150])
    expect(readoutText()?.textContent).toBe('200 × 100')
    release([250, 150])
    expect(editor.shapes).toHaveLength(LAYER.length + 1)
    expect(editor.selectedIds).toEqual([editor.shapes[LAYER.length].id])
    expect(handles()).toHaveLength(8)
  })

  it('draws a square with Shift', () => {
    pick('rect')
    press([50, 50])
    move([250, 100], { shiftKey: true })
    release([250, 100], { shiftKey: true })
    expect(editor.shapes[LAYER.length]).toMatchObject({ x: 50, y: 50, w: 200, h: 200 })
  })

  it('snaps an arrow to 45 degree steps with Shift, and reads out its length and angle', () => {
    pick('arrow')
    press([100, 100])
    move([300, 300], { shiftKey: true })
    expect(readoutText()?.textContent).toBe('283 px · 315°')
    move([300, 110], { shiftKey: true })
    release([300, 110], { shiftKey: true })
    const arrow = editor.shapes[LAYER.length] as typeof ARROW
    expect(arrow.x2).toBeCloseTo(100 + Math.hypot(200, 10))
    expect(arrow.y2).toBeCloseTo(100)
  })

  it('grows a thin highlight to 12 pixels tall', () => {
    pick('highlight')
    drag([100, 100], [300, 104])
    expect(editor.shapes[LAYER.length]).toMatchObject({ x: 100, y: 96, w: 200, h: 12 })
  })
})

describe('the entrance of a shape just drawn', () => {
  const slotOf = (id: string) => Konva.stages[0].findOne<Konva.Group>(`#${id}`)!

  it('shows a highlight wet while drawn, and dries it to 40 percent', async () => {
    pick('highlight')
    press([100, 100])
    move([300, 140])
    const id = editor.draft!.id
    expect(slotOf(id).findOne('Rect')!.opacity()).toBe(0.8)
    release([300, 140])
    await waitFor(() => expect(slotOf(id).findOne('Rect')!.opacity()).toBe(0.4))
  })

  it('settles a rectangle to its size, and puts it back where it was drawn', async () => {
    pick('rect')
    press([100, 100])
    move([300, 200])
    const id = editor.draft!.id
    release([300, 200])
    const group = slotOf(id)
    expect(group.scaleX()).toBe(0.97)
    await waitFor(() => expect(group.scaleX()).toBe(1))
    expect([group.x(), group.y(), group.offsetX(), group.offsetY()]).toEqual([0, 0, 0, 0])
  })

  it('pops an arrow head and leaves it at its size', async () => {
    pick('arrow')
    press([100, 100])
    move([300, 200])
    const id = editor.draft!.id
    release([300, 200])
    const head = slotOf(id).findOne<Konva.Arrow>('Arrow')!
    // The head of a 3 px arrow is 12 long; it starts at 0.4 of that.
    expect(head.pointerLength()).toBeCloseTo(4.8)
    await waitFor(() => expect(head.pointerLength()).toBe(12))
  })

  it('stands still under reduced motion', () => {
    localStorage.setItem('reduceMotion', 'true')
    pick('rect')
    press([100, 100])
    move([300, 200])
    const id = editor.draft!.id
    release([300, 200])
    expect(slotOf(id).scaleX()).toBe(1)
  })
})

describe('fixes from review', () => {
  const step = () => editor.step

  it('keeps the readout inside the viewer at its right and bottom edges', () => {
    act(() => editor.select('r'))
    press([310, 210], 'handle-se')
    move([1900, 1560])
    const box = readoutText() as HTMLElement
    // The corner is at (1890, 1550), (945, 775) on a 1000 by 800 viewer, so the readout sits
    // above and to the left of it.
    expect([box.style.left, box.style.top, box.style.transform]).toEqual([
      '935px',
      '765px',
      'translate(-100%, -100%)'
    ])
    release([1900, 1560])
  })

  it('follows Shift pressed or let go with the pointer still, while resizing', () => {
    act(() => editor.select('r'))
    press([310, 210], 'handle-se')
    move([410, 220])
    fireEvent.keyDown(window, { key: 'Shift', shiftKey: true })
    expect(readoutText()?.textContent).toBe('300 × 300')
    release([410, 220], { shiftKey: true })
    expect(editor.shapes[0]).toEqual({ ...RECT, w: 300, h: 300 })

    press([410, 410], 'handle-se')
    move([500, 410], { shiftKey: true })
    fireEvent.keyUp(window, { key: 'Shift', shiftKey: false })
    release([500, 410])
    expect(editor.shapes[0]).toEqual({ ...RECT, w: 390, h: 300 })
  })

  it('changes nothing for Shift pressed on a handle before the pointer moves', () => {
    act(() => editor.select('r'))
    // An earlier resize leaves its last pointer position behind.
    drag([310, 210], [900, 900], 'handle-se')
    act(() => editor.undo())
    act(() => editor.select('r'))
    press([310, 210], 'handle-se')
    fireEvent.keyDown(window, { key: 'Shift', shiftKey: true })
    expect(readoutText()).toBeNull()
    release([310, 210], { shiftKey: true })
    expect(editor.shapes[0]).toEqual(RECT)
  })

  it('follows Shift pressed with the pointer still, while drawing', () => {
    pick('rect')
    press([50, 50])
    move([250, 100])
    fireEvent.keyDown(window, { key: 'Shift', shiftKey: true })
    expect(readoutText()?.textContent).toBe('200 × 200')
    release([250, 100], { shiftKey: true })
    expect(editor.shapes[LAYER.length]).toMatchObject({ x: 50, y: 50, w: 200, h: 200 })
  })

  it('stores nothing for a handle that slips less than 3 screen pixels', () => {
    act(() => editor.select('r'))
    const before = step()
    press([310, 210], 'handle-se')
    move([312, 212])
    release([312, 212])
    expect(step()).toBe(before)
    expect(editor.shapes).toEqual(LAYER)
  })

  it('stores nothing when the shape is let go, deleted, undone or annotating ends mid-resize', () => {
    act(() => editor.select('r'))
    press([310, 210], 'handle-se')
    move([410, 260])
    act(() => editor.select(null))
    release([410, 260])
    expect(editor.shapes).toEqual(LAYER)

    act(() => editor.select('r'))
    press([310, 210], 'handle-se')
    move([410, 260])
    act(() => editor.removeSelected())
    const afterDelete = step()
    release([410, 260])
    expect(step()).toBe(afterDelete)
    act(() => editor.undo())
    expect(editor.shapes).toEqual(LAYER)

    act(() => editor.select('r'))
    press([310, 210], 'handle-se')
    move([410, 260])
    editable = false
    rerender(<Harness />)
    release([410, 260])
    editable = true
    rerender(<Harness />)
    expect(editor.shapes).toEqual(LAYER)

    // Undo during a second resize takes back the first, and the release leaves the undo be.
    act(() => editor.select('r'))
    drag([310, 210], [410, 260], 'handle-se')
    press([410, 260], 'handle-se')
    move([510, 310])
    act(() => editor.undo())
    release([510, 310])
    expect(editor.shapes).toEqual(LAYER)
    expect(editor.canRedo).toBe(true)
  })

  it('stores nothing for a handle dragged away and back to where it was', () => {
    act(() => editor.select('r'))
    const before = step()
    press([310, 210], 'handle-se')
    move([410, 260])
    move([310, 210])
    release([310, 210])
    expect(step()).toBe(before)
    expect(editor.shapes).toEqual(LAYER)
  })

  it('rings a pin the Pins tab selects while reading, with no handles', () => {
    editable = false
    rerender(<Harness />)
    act(() => editor.select('p'))
    const ring = Konva.stages[0].getLayers()[2].findOne<Konva.Circle>('Circle')
    expect([ring?.x(), ring?.y(), ring?.radius()]).toEqual([1500, 1000 - 36.8, 26 + 8])
    act(() => editor.select('r'))
    expect(handles()).toHaveLength(0)
  })
})

describe('where the readout sits', () => {
  const placed = () => {
    const box = readoutText() as HTMLElement
    return [box.style.left, box.style.top, box.style.transform]
  }

  it('stays by the middle of the edge a side handle drags', () => {
    act(() => editor.select('r'))
    press([310, 150], 'handle-e')
    // The right edge runs from y 100 to 200, so 149 and 151 are either side of its middle.
    move([410, 149])
    const first = placed()
    move([410, 151])
    // The handle is at (400, 150), (200, 75) on screen; the readout sits 10 px below and right.
    expect(first).toEqual(['210px', '85px', 'translate(0, 0)'])
    expect(placed()).toEqual(first)
    release([410, 151])
  })

  it('sits by the corner Shift drags, and by the corner across from the press', () => {
    pick('rect')
    press([50, 50])
    move([250, 100], { shiftKey: true })
    // The square's far corner is (250, 250), (125, 125) on screen.
    expect(placed()).toEqual(['135px', '135px', 'translate(0, 0)'])
    release([250, 100], { shiftKey: true })

    pick('redact')
    press([400, 400])
    move([200, 300])
    expect(placed()).toEqual(['110px', '160px', 'translate(0, 0)'])
    release([200, 300])
  })

  it('stays inside the viewer when the handle is off screen', () => {
    act(() => editor.select('r'))
    press([310, 210], 'handle-se')
    // The corner goes to (2490, 1990), (1245, 995) on screen, past a 1000 by 800 viewer.
    move([2500, 2000])
    expect(placed()).toEqual(['1000px', '800px', 'translate(-100%, -100%)'])
    release([2500, 2000])

    press([100, 100], 'handle-nw')
    move([-490, -490])
    // The corner goes to (-490, -490), (-245, -245) on screen, before the viewer starts.
    expect(placed()).toEqual(['0px', '0px', 'translate(0, 0)'])
    release([-490, -490])
  })
})

// #2571 review: a touchscreen sends pointer events, and mouse events only for some taps. Each
// gesture a mouse makes, a finger makes the same way.
describe('touch', () => {
  const touch = (p: Point, init: PointerEventInit = {}) => ({
    ...at(p),
    pointerType: 'touch',
    pointerId: 7,
    isPrimary: true,
    button: 0,
    buttons: 1,
    ...init
  })
  // The value fireEvent returns: false when the handler cancelled the event.
  const touchDown = (p: Point, on: string | null = null, init: PointerEventInit = {}) => {
    under = on
    return fireEvent.pointerDown(content(), touch(p, init))
  }
  const touchMove = (p: Point, init: PointerEventInit = {}) =>
    fireEvent.pointerMove(content(), touch(p, init))
  const touchUp = (p: Point, init: PointerEventInit = {}) =>
    fireEvent.pointerUp(content(), touch(p, { buttons: 0, ...init }))
  const tap = (p: Point, on: string | null) => {
    touchDown(p, on)
    touchUp(p)
  }

  it('selects an annotation on a tap, and clears the selection on a tap on empty space', () => {
    tap([150, 100], 'r')
    expect(editor.selectedIds).toEqual(['r'])
    tap([1000, 1000], null)
    expect(editor.selectedIds).toEqual([])
  })

  it('moves the selection with a drag, as one undo step', () => {
    act(() => editor.selectMany(['r', 'a']))
    touchDown([150, 100], 'r')
    touchMove([170, 120])
    touchMove([190, 140])
    expect(editor.shapes).toEqual(LAYER)
    touchUp([190, 140])
    expect(editor.shapes.slice(0, 2)).toEqual([
      { ...RECT, x: 140, y: 140 },
      { ...ARROW, x1: 640, y1: 640, x2: 840, y2: 740 }
    ])
    act(() => editor.undo())
    expect(editor.shapes).toEqual(LAYER)
  })

  it('opens a pin on a tap, and moves it on a drag', () => {
    tap([1500, 990], 'p')
    expect(onPinClick.mock.calls).toEqual([['pin-1']])
    touchDown([1500, 990], 'p')
    touchMove([1540, 990])
    touchUp([1540, 990])
    expect(onPinClick).toHaveBeenCalledTimes(1)
    expect(editor.shapes.find((s) => s.id === 'p')).toMatchObject({ x: 1540, y: 1000 })
  })

  it('draws a shape with a drag', () => {
    pick('rect')
    touchDown([50, 50])
    touchMove([250, 150])
    touchUp([250, 150])
    expect(editor.shapes[LAYER.length]).toMatchObject({
      kind: 'rect',
      x: 50,
      y: 50,
      w: 200,
      h: 100
    })
  })

  it('draws a freehand stroke with a drag, through every sample', () => {
    pick('draw')
    touchDown([50, 50])
    touchMove([90, 70])
    touchMove([130, 60])
    touchUp([130, 60])
    expect(editor.shapes[LAYER.length]).toMatchObject({
      kind: 'draw',
      points: [50, 50, 90, 70, 130, 60],
      strokeWidth: 3
    })
    expect(editor.selectedIds).toEqual([editor.shapes[LAYER.length].id])
  })

  it('places a label on a tap, keeps its field open past the release, and reopens it on a tap', () => {
    const field = () => document.querySelector('textarea')
    pick('label')
    tap([60, 80], null)
    expect(document.activeElement).toBe(field())
    expect(editor.shapes).toEqual(LAYER)
    fireEvent.change(field()!, { target: { value: 'Gate 4' } })
    fireEvent.keyDown(field()!, { key: 'Enter' })
    const label = editor.shapes.at(-1)!
    expect(label).toMatchObject({ kind: 'label', x: 60, y: 80, text: 'Gate 4' })
    tap([65, 85], label.id)
    expect(field()?.value).toBe('Gate 4')
  })

  it.each(['touch', 'pen'])('finishes an open label on a %s tap away from it', (pointerType) => {
    pick('label')
    touchDown([60, 80], null, { pointerType })
    touchUp([60, 80], { pointerType })
    const field = document.querySelector('textarea')!
    fireEvent.change(field, { target: { value: 'Gate 4' } })
    touchDown([400, 400], null, { pointerType })
    touchUp([400, 400], { pointerType })
    expect(document.querySelector('textarea')).toBeNull()
    expect(editor.draft).toBeNull()
    expect(editor.shapes).toHaveLength(LAYER.length + 1)
    expect(editor.shapes.at(-1)).toMatchObject({ kind: 'label', x: 60, y: 80, text: 'Gate 4' })
  })

  it('reopens a label on a double tap with Select, and not while reading', () => {
    const field = () => document.querySelector('textarea')
    pick('label')
    tap([60, 80], null)
    fireEvent.change(field()!, { target: { value: 'Gate 4' } })
    fireEvent.keyDown(field()!, { key: 'Enter' })
    const { id } = editor.shapes.at(-1)!
    pick('select')
    tap([65, 85], id)
    expect(field()).toBeNull()
    expect(editor.selectedIds).toEqual([id])
    tap([65, 85], id)
    expect(field()?.value).toBe('Gate 4')
    expect(editor.selectedIds).toEqual([])
    fireEvent.keyDown(field()!, { key: 'Escape' })
    editable = false
    rerender(<Harness />)
    tap([65, 85], id)
    tap([65, 85], id)
    expect(field()).toBeNull()
  })

  it('opens no label field and draws no stroke on a locked canvas', () => {
    editable = false
    rerender(<Harness />)
    pick('label')
    tap([60, 80], null)
    expect(document.querySelector('textarea')).toBeNull()
    pick('draw')
    touchDown([50, 50])
    touchMove([90, 70])
    touchMove([130, 60])
    touchUp([130, 60])
    expect(editor.draft).toBeNull()
    expect(editor.shapes).toEqual(LAYER)
  })

  it('draws a box from empty space that selects what it touches', () => {
    touchDown([50, 50])
    touchMove([700, 650])
    touchUp([700, 650])
    expect(editor.selectedIds).toEqual(['r', 'a'])
  })

  it('cancels the press, so the mouse events a browser sends after a tap press nothing', () => {
    expect(touchDown([150, 100], 'r')).toBe(false)
    touchUp([150, 100])
    expect(touchDown([1000, 1000], null)).toBe(false)
    touchUp([1000, 1000])
  })

  it('keeps a touch drag going when the mouse moves with no button held', () => {
    touchDown([150, 100], 'r')
    touchMove([150, 120])
    fireEvent.mouseMove(window, { ...at([400, 400]), buttons: 0 })
    fireEvent.mouseUp(window, { ...at([400, 400]), button: 0 })
    touchMove([150, 140])
    expect(editor.shapes[0]).toEqual(RECT)
    touchUp([150, 140])
    expect(editor.shapes[0]).toEqual({ ...RECT, y: 140 })
  })

  it('ends a move on a cancelled touch, as a release does', () => {
    touchDown([150, 100], 'r')
    touchMove([150, 140])
    fireEvent.pointerCancel(content(), touch([150, 140], { buttons: 0, button: -1 }))
    expect(editor.shapes[0]).toEqual({ ...RECT, y: 140 })
    // The next touch starts a gesture of its own.
    tap([700, 650], 'a')
    expect(editor.selectedIds).toEqual(['a'])
  })

  it('follows one finger at a time', () => {
    touchDown([150, 100], 'r')
    touchDown([700, 650], 'a', { pointerId: 8, isPrimary: false })
    touchMove([150, 140], { pointerId: 8 })
    touchUp([700, 650], { pointerId: 8 })
    expect(editor.selectedIds).toEqual(['r'])
    touchMove([150, 140])
    touchUp([150, 140])
    expect(editor.shapes[0]).toEqual({ ...RECT, y: 140 })
  })

  it('ends a touch whose release went unheard when a first finger presses again', () => {
    touchDown([150, 100], 'r')
    touchMove([150, 140])
    // No release, then a new first finger.
    touchDown([700, 650], 'a', { pointerId: 9 })
    expect(editor.shapes[0]).toEqual({ ...RECT, y: 140 })
    touchUp([700, 650], { pointerId: 9 })
    expect(editor.selectedIds).toEqual(['a'])
  })

  it('leaves a mouse to its mouse events, and a pen draws as a finger does', () => {
    const mouse = fireEvent.pointerDown(content(), { ...at([150, 100]), pointerType: 'mouse' })
    expect(mouse).toBe(true)
    expect(editor.selectedIds).toEqual([])
    click([1500, 990], 'p')
    expect(onPinClick).toHaveBeenCalledTimes(1)

    tap([150, 100], 'r')
    touchDown([150, 100], 'r', { pointerType: 'pen' })
    touchMove([150, 140], { pointerType: 'pen' })
    touchUp([150, 140], { pointerType: 'pen' })
    expect(editor.shapes[0]).toEqual({ ...RECT, y: 140 })
  })

  it('clears a selection on a tap on empty space while reading, and keeps the page scrollable', () => {
    const stageBox = () => content().parentElement as HTMLElement
    expect(stageBox().style.touchAction).toBe('none')
    editable = false
    rerender(<Harness />)
    expect(stageBox().style.touchAction).toBe('')
    act(() => editor.select('p'))
    tap([1000, 1000], null)
    expect(editor.selectedIds).toEqual([])
  })
})

describe('a double-click on empty space (#2584)', () => {
  const doubleClick = (p: Point) => {
    click(p, null)
    press(p, null, { detail: 2 })
    release(p, { detail: 2 })
  }

  it.each(['rect', 'arrow', 'highlight', 'label', 'draw', 'redact', 'pin'] as const)(
    'never moves the view under the %s tool',
    (tool) => {
      pick(tool)
      doubleClick([1000, 1000])
      expect(onReset).not.toHaveBeenCalled()
    }
  )

  it.each(['select', 'hand'] as const)('resets the view under the %s tool', (tool) => {
    pick(tool)
    doubleClick([1000, 1000])
    expect(onReset).toHaveBeenCalledTimes(1)
  })

  it.each(['redact', 'select', 'hand'] as const)(
    'is not two quick drags in different places under the %s tool',
    (tool) => {
      pick(tool)
      press([900, 900], null, { detail: 1 })
      move([1000, 1000])
      release([1000, 1000], { detail: 1 })
      press([400, 1200], null, { detail: 1 })
      move([500, 1300])
      release([500, 1300], { detail: 1 })
      expect(onReset).not.toHaveBeenCalled()
    }
  )

  it('resets the view while reading, but not for two quick clicks in different places', () => {
    editable = false
    rerender(<Harness />)
    click([900, 900], null, { detail: 1 })
    click([400, 1200], null, { detail: 1 })
    expect(onReset).not.toHaveBeenCalled()
    doubleClick([900, 900])
    expect(onReset).toHaveBeenCalledTimes(1)
  })

  it('resets the view right after a click somewhere else', () => {
    // Konva pairs the first two clicks as its double-click, and hears none on the third.
    click([400, 1200], null, { detail: 1 })
    doubleClick([1000, 1000])
    expect(onReset).toHaveBeenCalledTimes(1)
  })

  it.each([
    ['both presses drag', [1100, 1000], [1100, 1000]],
    ['only the first drags', [1100, 1000], [1000, 1000]],
    ['only the second drags', [1000, 1000], [1100, 1000]]
  ] as Array<[string, Point, Point]>)(
    'is not two presses at one place when %s',
    (_name, firstEnd, secondEnd) => {
      // The platform counts presses by place and time, whatever the pointer did between them.
      pick('hand')
      for (const [detail, end] of [
        [1, firstEnd],
        [2, secondEnd]
      ] as Array<[number, Point]>) {
        press([1000, 1000], null, { detail })
        move(end)
        release(end, { detail })
      }
      expect(onReset).not.toHaveBeenCalled()
    }
  )

  it('is not a pan out and back followed by a click', () => {
    pick('hand')
    press([1000, 1000], null, { detail: 1 })
    move([1100, 1000])
    move([1000, 1000])
    release([1000, 1000], { detail: 1 })
    press([1000, 1000], null, { detail: 2 })
    release([1000, 1000], { detail: 2 })
    expect(onReset).not.toHaveBeenCalled()
  })

  it('needs both clicks on empty space', () => {
    click([150, 100], 'r', { detail: 1 })
    press([150, 98], null, { detail: 2 })
    release([150, 98], { detail: 2 })
    expect(onReset).not.toHaveBeenCalled()
  })
})
