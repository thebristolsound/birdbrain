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

function Harness() {
  editor = useAnnotationEditor({ initialShapes: LAYER, onPinRemoved: () => undefined })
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

let rerender: (ui: React.ReactElement) => void
// The annotation the next press lands on, or none for empty space.
let under: string | null

beforeEach(() => {
  localStorage.clear()
  editable = true
  under = null
  onPinClick.mockReset()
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
    return (slot?.findOne((n: Konva.Node) => n instanceof Konva.Shape) as Konva.Shape) ?? null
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
const release = (p: Point) => fireEvent.mouseUp(content(), { ...at(p), button: 0 })

function click(p: Point, on: string | null, init: MouseEventInit = {}) {
  press(p, on, init)
  release(p)
}

function pick(tool: AnnotationTool) {
  act(() => editor.setTool(tool))
}

const selectionBox = () => Konva.stages[0].findOne<Konva.Rect>('.selection-box')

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
    press([1500, 990], 'p')
    move([1540, 990])
    release([1540, 990])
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
    press([150, 100], 'r')
    move([150, 140])
    release([150, 140])
    expect(editor.selectedIds).toEqual(['r'])
    expect(editor.shapes[0]).toEqual({ ...RECT, y: 140 })
    expect(editor.shapes[1]).toEqual(ARROW)
  })

  it('ignores a press that moves less than 3 screen pixels', () => {
    press([150, 100], 'r')
    move([153, 102])
    release([153, 102])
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
    press([150, 100], 'r')
    move([150, 200])
    release([150, 200])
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
    press([1100, 150], null, { shiftKey: true })
    move([1450, 260])
    release([1450, 260])
    expect(editor.selectedIds).toEqual(['p', 'x'])
  })

  it('replaces the selection without Shift', () => {
    act(() => editor.selectMany(['p', 'r']))
    press([1100, 150])
    move([1450, 260])
    release([1450, 260])
    expect(editor.selectedIds).toEqual(['x'])
  })

  it('is drawn only with Select: another tool draws its shape, which is selected', () => {
    pick('redact')
    press([50, 50])
    move([1000, 650])
    release([1000, 650])
    expect(selectionBox()).toBeUndefined()
    expect(editor.shapes).toHaveLength(LAYER.length + 1)
    expect(editor.selectedIds).toEqual([editor.shapes[LAYER.length].id])
  })
})

describe('outlines', () => {
  it('outlines each selected annotation 4 screen pixels out, 1.5 wide, at any zoom', () => {
    act(() => editor.selectMany(['r', 'x']))
    const outlines = Konva.stages[0]
      .getLayers()[2]
      .find<Konva.Rect>('Rect')
      .map((r) => ({ x: r.x(), y: r.y(), w: r.width(), h: r.height(), line: r.strokeWidth() }))
    // At two image pixels a screen pixel, 4 px is 8 and 1.5 px is 3. The rectangle's stroke adds 2.
    expect(outlines).toEqual([
      { x: 90, y: 90, w: 220, h: 120, line: 3 },
      { x: 1192, y: 192, w: 216, h: 96, line: 3 }
    ])
    expect(
      new Set(
        Konva.stages[0]
          .getLayers()[2]
          .find<Konva.Rect>('Rect')
          .map((r) => r.stroke())
      )
    ).toEqual(new Set(['#4f52e0']))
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
    press([90, 90], 'handle-nw')
    move([900, 900])
    release([900, 900])
    expect(editor.shapes[0]).toEqual({ ...RECT, x: 294, y: 194, w: 6, h: 6 })
  })

  it('keeps a rectangle square with Shift', () => {
    press([310, 210], 'handle-se')
    move([410, 220], { shiftKey: true })
    release([410, 220])
    expect(editor.shapes[0]).toEqual({ ...RECT, w: 300, h: 300 })
  })

  it('moves one end of an arrow', () => {
    act(() => editor.select('a'))
    press([800, 700], 'handle-end')
    move([900, 640])
    release([900, 640])
    expect(editor.shapes[1]).toEqual({ ...ARROW, x2: 900, y2: 640 })
  })

  it('stores nothing for a press on a handle that does not move', () => {
    const step = editor.step
    click([310, 210], 'handle-se')
    expect(editor.step).toBe(step)
    expect(editor.shapes).toEqual(LAYER)
  })

  it('reads out the size in image pixels beside the pointer, until the release', () => {
    press([310, 210], 'handle-se')
    move([410, 260])
    const box = readoutText() as HTMLElement
    expect(box.textContent).toBe('300 × 150')
    // The pointer is at (205, 130) on screen; the readout sits 10 px below and right of it.
    expect([box.style.left, box.style.top]).toEqual(['215px', '140px'])
    release([410, 260])
    expect(readoutText()).toBeNull()
  })
})

describe('drawing', () => {
  it('discards a rectangle smaller than 4 by 4, and selects one that is kept', () => {
    pick('rect')
    press([50, 50])
    move([53, 90])
    release([53, 90])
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
    release([250, 100])
    expect(editor.shapes[LAYER.length]).toMatchObject({ x: 50, y: 50, w: 200, h: 200 })
  })

  it('snaps an arrow to 45 degree steps with Shift, and reads out its length and angle', () => {
    pick('arrow')
    press([100, 100])
    move([300, 300], { shiftKey: true })
    expect(readoutText()?.textContent).toBe('283 px · 315°')
    move([300, 110], { shiftKey: true })
    release([300, 110])
    const arrow = editor.shapes[LAYER.length] as typeof ARROW
    expect(arrow.x2).toBeCloseTo(100 + Math.hypot(200, 10))
    expect(arrow.y2).toBeCloseTo(100)
  })

  it('grows a thin highlight to 12 pixels tall', () => {
    pick('highlight')
    press([100, 100])
    move([300, 104])
    release([300, 104])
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
