// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { act, cleanup, fireEvent, render } from '@testing-library/react'
import Konva from 'konva'
import type { AnnotationShape } from '@shared/types'
import { AnnotationCanvas } from '@renderer/components/captures/annotation/AnnotationCanvas'
import {
  useAnnotationEditor,
  type AnnotationTool
} from '@renderer/components/captures/annotation/useAnnotationEditor'
import { useZoomPan } from '@renderer/components/captures/annotation/useZoomPan'
import { stubMatchMedia } from './matchMediaStub'

type Point = [x: number, y: number]
type BoxKind = 'rect' | 'highlight' | 'redact'
type Box = { x: number; y: number; w: number; h: number }

// Konva itself runs here, so a press goes through its own pointer and zoom
// arithmetic. Only the drawing context, which jsdom does not have, is a stub:
// every call does nothing, and an empty hit canvas means no shape is hit.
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

let editor: ReturnType<typeof useAnnotationEditor>
let zoomPan: ReturnType<typeof useZoomPan>

function Harness() {
  editor = useAnnotationEditor({
    initialShapes: [],
    onPinRemoved: () => undefined,
    onPinRestored: () => undefined
  })
  // An image wider than its container, so one screen pixel is two image pixels.
  zoomPan = useZoomPan({
    imageWidth: 2000,
    imageHeight: 1600,
    containerWidth: 1000,
    containerHeight: 800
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
      onDraftBegin={editor.beginDraft}
      onDraftExtend={editor.extendDraft}
      onDraftCommit={editor.commitDraft}
      containerWidth={1000}
      containerHeight={800}
      scale={zoomPan.scale}
      panX={zoomPan.panX}
      panY={zoomPan.panY}
      onZoomAt={zoomPan.zoomAt}
      onPan={zoomPan.setPan}
    />
  )
}

function content(): Element {
  const el = document.querySelector('.konvajs-content')
  if (!el) throw new Error('the Konva stage is not mounted')
  return el
}

/** Where an image point is on screen at the current zoom and pan. */
function at([x, y]: Point) {
  return { clientX: x * zoomPan.scale + zoomPan.panX, clientY: y * zoomPan.scale + zoomPan.panY }
}

// A move reports the buttons held in `buttons`, a bit each: 1 is the left
// button, 4 the middle. A browser sets it on every move during a drag.
const press = (p: Point) => fireEvent.mouseDown(content(), { ...at(p), button: 0, buttons: 1 })
const move = (p: Point) => fireEvent.mouseMove(content(), { ...at(p), buttons: 1 })
const hover = (p: Point) => fireEvent.mouseMove(content(), { ...at(p), buttons: 0 })
const release = (p: Point) => fireEvent.mouseUp(content(), { ...at(p), button: 0 })

function boxOf(shape: AnnotationShape | null | undefined): Box {
  if (!shape || !('w' in shape)) throw new Error('expected a box shape')
  const { x, y, w, h } = shape
  return { x, y, w, h }
}

/** The bounds of every box Konva has on the stage, in image pixels. */
function drawnBoxes(): Box[] {
  return Konva.stages[0]
    .find<Konva.Rect>('Rect')
    .map((r) => ({ x: r.x(), y: r.y(), w: r.width(), h: r.height() }))
}

/** Drags through the points and returns the draft after the last move. */
function drag([start, ...path]: Point[]): AnnotationShape | null {
  press(start)
  for (const p of path) move(p)
  const last = editor.draft
  release(path[path.length - 1])
  return last
}

function pickTool(tool: AnnotationTool) {
  act(() => editor.setTool(tool))
}

const BOX_KINDS: BoxKind[] = ['rect', 'highlight', 'redact']

beforeEach(() => {
  localStorage.clear()
  stubMatchMedia(false)
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockImplementation(function (
    this: HTMLCanvasElement
  ) {
    return stubContext(this) as unknown as RenderingContext
  } as HTMLCanvasElement['getContext'])
  render(<Harness />)
})

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
})

describe('dragging an arrow', () => {
  it.each<[string, Point[]]>([
    [
      'up and to the left',
      [
        [200, 200],
        [160, 170],
        [130, 120],
        [100, 100]
      ]
    ],
    [
      'down and to the left',
      [
        [200, 100],
        [160, 130],
        [130, 170],
        [100, 200]
      ]
    ]
  ])('keeps its start at the press point %s', (_direction, path) => {
    pickTool('arrow')
    drag(path)
    const [x1, y1] = path[0]
    const [x2, y2] = path[3]
    expect(editor.shapes).toHaveLength(1)
    expect(editor.shapes[0]).toMatchObject({ kind: 'arrow', x1, y1, x2, y2 })
  })
})

describe('dragging between the same two corners', () => {
  const directions: [string, Point[]][] = [
    [
      'down and to the right',
      [
        [100, 100],
        [130, 120],
        [170, 160],
        [200, 200]
      ]
    ],
    [
      'up and to the left',
      [
        [200, 200],
        [170, 160],
        [130, 120],
        [100, 100]
      ]
    ],
    [
      'down and to the left',
      [
        [200, 100],
        [170, 120],
        [130, 160],
        [100, 200]
      ]
    ],
    [
      'up and to the right',
      [
        [100, 200],
        [130, 160],
        [170, 120],
        [200, 100]
      ]
    ]
  ]
  const cases = BOX_KINDS.flatMap((kind) =>
    directions.map(([direction, path]) => [kind, direction, path] as const)
  )

  it.each(cases)('stores the same %s dragged %s', (kind, _direction, path) => {
    pickTool(kind)
    const draft = drag(path)
    expect(editor.shapes).toHaveLength(1)
    expect(editor.shapes[0].kind).toBe(kind)
    expect(boxOf(editor.shapes[0])).toEqual({ x: 100, y: 100, w: 100, h: 100 })
    expect(draft).toEqual(editor.shapes[0])
  })

  it.each(BOX_KINDS)('draws the %s from the press point at every move', (kind) => {
    pickTool(kind)
    press([200, 200])
    move([170, 160])
    expect(drawnBoxes()).toEqual([{ x: 170, y: 160, w: 30, h: 40 }])
    move([130, 120])
    expect(drawnBoxes()).toEqual([{ x: 130, y: 120, w: 70, h: 80 }])
    move([100, 100])
    const drawn = drawnBoxes()
    expect(drawn).toEqual([{ x: 100, y: 100, w: 100, h: 100 }])
    release([100, 100])
    expect(drawn).toEqual([boxOf(editor.shapes[0])])
  })
})

describe('changing course during a drag', () => {
  beforeEach(() => pickTool('redact'))

  it('measures from the press point after crossing it sideways', () => {
    drag([
      [200, 200],
      [150, 220],
      [100, 240],
      [250, 260],
      [300, 300]
    ])
    expect(boxOf(editor.shapes[0])).toEqual({ x: 200, y: 200, w: 100, h: 100 })
  })

  it('measures from the press point after crossing it both ways', () => {
    drag([
      [200, 200],
      [150, 150],
      [100, 100],
      [250, 250],
      [300, 300]
    ])
    expect(boxOf(editor.shapes[0])).toEqual({ x: 200, y: 200, w: 100, h: 100 })
  })

  it('stores nothing for a drag that ends where it started', () => {
    drag([
      [200, 200],
      [150, 150],
      [100, 100],
      [200, 200]
    ])
    expect(editor.shapes).toEqual([])
  })

  it('starts a second drag from its own press point', () => {
    drag([
      [200, 200],
      [150, 150],
      [100, 100]
    ])
    drag([
      [600, 500],
      [550, 450],
      [500, 400]
    ])
    expect(editor.shapes.map(boxOf)).toEqual([
      { x: 100, y: 100, w: 100, h: 100 },
      { x: 500, y: 400, w: 100, h: 100 }
    ])
  })
})

describe('moving the view during a drag', () => {
  beforeEach(() => pickTool('redact'))

  /** Runs the gesture halfway through a drag from (800, 800) to (400, 400). */
  function dragAround(gesture: () => void) {
    press([800, 800])
    move([700, 700])
    const before = at([0, 0])
    const { scale } = zoomPan
    gesture()
    // Proves the gesture reached the view, without which the case tests nothing.
    expect([at([0, 0]), zoomPan.scale]).not.toEqual([before, scale])
    move([600, 600])
    move([400, 400])
    release([400, 400])
    expect(boxOf(editor.shapes[0])).toEqual({ x: 400, y: 400, w: 400, h: 400 })
  }

  it('keeps the press point on the image when the wheel pans', () => {
    dragAround(() => fireEvent.wheel(content(), { ...at([700, 700]), deltaX: 40, deltaY: 60 }))
  })

  it('keeps the press point on the image when the wheel zooms', () => {
    dragAround(() =>
      fireEvent(
        content(),
        // A delta of ln 2 / ln 1.1 * 100 doubles the zoom, which keeps the sums exact.
        new WheelEvent('wheel', { ...at([700, 700]), ctrlKey: true, deltaY: -727.2540897341713 })
      )
    )
  })

  it('keeps the press point on the image when the middle button pans', () => {
    dragAround(() => {
      const { clientX, clientY } = at([700, 700])
      fireEvent.mouseDown(content(), { clientX, clientY, button: 1, buttons: 5 })
      fireEvent.mouseMove(content(), { clientX: clientX + 50, clientY: clientY + 30, buttons: 5 })
      fireEvent.mouseUp(content(), { clientX: clientX + 50, clientY: clientY + 30, button: 1 })
    })
  })
})

// The viewer is 1000 by 800 screen pixels at the top left of the page, so an
// image point past 2000 across or 1600 down, or below zero, is off the stage.
describe('releasing a drag outside the viewer', () => {
  const moveOff = (p: Point) => fireEvent.mouseMove(document.body, { ...at(p), buttons: 1 })
  const releaseOff = (p: Point) => fireEvent.mouseUp(document.body, { ...at(p), button: 0 })

  it.each(BOX_KINDS)('stores the %s as drawn past the edge', (kind) => {
    pickTool(kind)
    press([1800, 1200])
    move([1900, 1300])
    moveOff([2100, 1500])
    const drawn = editor.draft
    releaseOff([2100, 1500])
    expect(editor.draft).toBeNull()
    expect(editor.shapes).toEqual([drawn])
    expect(boxOf(editor.shapes[0])).toEqual({ x: 1800, y: 1200, w: 300, h: 300 })
    expect(drawnBoxes()).toEqual([boxOf(editor.shapes[0])])
  })

  it('stores the arrow as drawn past the edge', () => {
    pickTool('arrow')
    press([1800, 1200])
    move([1900, 1300])
    moveOff([2100, 1500])
    releaseOff([2100, 1500])
    expect(editor.draft).toBeNull()
    expect(editor.shapes).toHaveLength(1)
    expect(editor.shapes[0]).toMatchObject({
      kind: 'arrow',
      x1: 1800,
      y1: 1200,
      x2: 2100,
      y2: 1500
    })
  })

  it('stores the shape when the release is outside the window', () => {
    pickTool('redact')
    press([400, 400])
    move([100, 100])
    fireEvent.mouseMove(document, { ...at([-200, -100]), buttons: 1 })
    fireEvent.mouseUp(document, { ...at([-200, -100]), button: 0 })
    expect(editor.draft).toBeNull()
    expect(editor.shapes.map(boxOf)).toEqual([{ x: -200, y: -100, w: 600, h: 500 }])
  })

  it('changes no shape when the pointer comes back with no button held', () => {
    pickTool('redact')
    press([1800, 1200])
    moveOff([2100, 1500])
    releaseOff([2100, 1500])
    const stored = editor.shapes.map(boxOf)
    hover([1000, 1000])
    hover([600, 500])
    expect(editor.draft).toBeNull()
    expect(editor.shapes.map(boxOf)).toEqual(stored)
    expect(drawnBoxes()).toEqual(stored)
    // A press on an empty part starts a second shape and keeps the first.
    drag([
      [600, 500],
      [500, 400]
    ])
    expect(editor.shapes.map(boxOf)).toEqual([...stored, { x: 500, y: 400, w: 100, h: 100 }])
  })
})

describe('releasing a pan outside the viewer', () => {
  it.each<[string, AnnotationTool, number, number]>([
    ['the middle button', 'select', 1, 4],
    ['the Hand tool', 'hand', 0, 1]
  ])('ends a pan with %s', (_how, tool, button, buttons) => {
    pickTool(tool)
    fireEvent.mouseDown(content(), { clientX: 500, clientY: 400, button, buttons })
    // Past the right and bottom edges of the 1000 by 800 viewer.
    fireEvent.mouseMove(document.body, { clientX: 1100, clientY: 850, buttons })
    const panned = at([0, 0])
    expect(panned).toEqual({ clientX: 600, clientY: 450 })
    fireEvent.mouseUp(document.body, { clientX: 1100, clientY: 850, button })
    fireEvent.mouseMove(content(), { clientX: 300, clientY: 200 })
    expect(at([0, 0])).toEqual(panned)
  })
})

// Focus can leave the window mid-drag, and the release then goes unheard. The
// next move shows the button up, and the gesture ends before that move counts.
describe('a release the window did not hear', () => {
  it.each<[string, number, number]>([
    ['left', 0, 1],
    ['right', 2, 2]
  ])('stores the draft as last drawn when the %s button is up', (_name, button, buttons) => {
    pickTool('redact')
    fireEvent.mouseDown(content(), { ...at([400, 400]), button, buttons })
    fireEvent.mouseMove(content(), { ...at([300, 300]), buttons })
    const drawn = editor.draft
    hover([100, 100])
    hover([50, 50])
    expect(editor.draft).toBeNull()
    expect(editor.shapes).toEqual([drawn])
    expect(boxOf(editor.shapes[0])).toEqual({ x: 300, y: 300, w: 100, h: 100 })
    expect(drawnBoxes()).toEqual([boxOf(editor.shapes[0])])
  })

  it('ends a pan when the middle button is up', () => {
    fireEvent.mouseDown(content(), { clientX: 500, clientY: 400, button: 1, buttons: 4 })
    fireEvent.mouseMove(document.body, { clientX: 600, clientY: 450, buttons: 4 })
    const panned = at([0, 0])
    expect(panned).toEqual({ clientX: 100, clientY: 50 })
    fireEvent.mouseMove(content(), { clientX: 300, clientY: 200, buttons: 0 })
    fireEvent.mouseMove(content(), { clientX: 200, clientY: 100, buttons: 4 })
    expect(at([0, 0])).toEqual(panned)
  })
})

describe('releasing one button while another is held', () => {
  beforeEach(() => pickTool('redact'))

  it('stores the draft on its own release and keeps the middle button panning', () => {
    press([800, 800])
    move([700, 700])
    const drawn = editor.draft
    fireEvent.mouseDown(content(), { clientX: 500, clientY: 400, button: 1, buttons: 5 })
    fireEvent.mouseMove(document.body, { clientX: 520, clientY: 410, buttons: 5 })
    fireEvent.mouseUp(document.body, { clientX: 520, clientY: 410, button: 0, buttons: 4 })
    expect(editor.draft).toBeNull()
    expect(editor.shapes).toEqual([drawn])
    const panned = at([0, 0])
    fireEvent.mouseMove(document.body, { clientX: 560, clientY: 430, buttons: 4 })
    expect(at([0, 0])).toEqual({ clientX: panned.clientX + 40, clientY: panned.clientY + 20 })
    fireEvent.mouseUp(document.body, { clientX: 560, clientY: 430, button: 1 })
    const stopped = at([0, 0])
    fireEvent.mouseMove(document.body, { clientX: 600, clientY: 450, buttons: 0 })
    expect(at([0, 0])).toEqual(stopped)
    expect(editor.shapes).toEqual([drawn])
  })

  it('keeps drawing a Redaction through a right button release', () => {
    press([400, 400])
    move([300, 300])
    fireEvent.mouseUp(document.body, { ...at([300, 300]), button: 2, buttons: 1 })
    expect(editor.draft).not.toBeNull()
    expect(editor.shapes).toEqual([])
    move([200, 200])
    release([200, 200])
    expect(editor.shapes.map(boxOf)).toEqual([{ x: 200, y: 200, w: 200, h: 200 }])
  })
})

describe('unmounting the viewer', () => {
  it('stops panning and drawing from window events', () => {
    const onPan = vi.fn()
    const onDraftBegin = vi.fn()
    const onDraftCommit = vi.fn()
    const props = {
      imageUrl: '',
      imageWidth: 2000,
      imageHeight: 1600,
      shapes: [],
      editable: true,
      tool: 'redact' as const,
      onDraftBegin,
      onDraftCommit,
      containerWidth: 1000,
      containerHeight: 800,
      scale: 0.5,
      panX: 0,
      panY: 0,
      onPan
    }
    const { container, rerender, unmount } = render(<AnnotationCanvas {...props} draft={null} />)
    const stage = container.querySelector('.konvajs-content')
    if (!stage) throw new Error('the Konva stage is not mounted')
    fireEvent.mouseDown(stage, { clientX: 100, clientY: 100, button: 0, buttons: 1 })
    expect(onDraftBegin).toHaveBeenCalledTimes(1)
    const [draft] = onDraftBegin.mock.calls[0] as [AnnotationShape]
    rerender(<AnnotationCanvas {...props} draft={draft} />)
    fireEvent.mouseDown(stage, { clientX: 100, clientY: 100, button: 1, buttons: 5 })
    fireEvent.mouseMove(document.body, { clientX: 120, clientY: 110, buttons: 5 })
    expect(onPan).toHaveBeenCalledTimes(1)
    unmount()
    fireEvent.mouseMove(document.body, { clientX: 140, clientY: 120, buttons: 5 })
    fireEvent.mouseUp(document.body, { clientX: 140, clientY: 120, button: 0 })
    expect(onPan).toHaveBeenCalledTimes(1)
    expect(onDraftCommit).not.toHaveBeenCalled()
  })
})
