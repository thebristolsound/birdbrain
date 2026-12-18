// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { act, cleanup, fireEvent, render } from '@testing-library/react'
import Konva from 'konva'
import type { AnnotationShape } from '@shared/types'
import { AnnotationCanvas } from '@renderer/components/captures/annotation/AnnotationCanvas'
import { useAnnotationEditor } from '@renderer/components/captures/annotation/useAnnotationEditor'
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
  editor = useAnnotationEditor({ initialShapes: [], onPinRemoved: () => undefined })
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

const press = (p: Point) => fireEvent.mouseDown(content(), { ...at(p), button: 0 })
const move = (p: Point) => fireEvent.mouseMove(content(), at(p))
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

function pickTool(tool: BoxKind | 'arrow') {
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

  it('stores no area for a drag that ends where it started', () => {
    drag([
      [200, 200],
      [150, 150],
      [100, 100],
      [200, 200]
    ])
    expect(boxOf(editor.shapes[0])).toEqual({ x: 200, y: 200, w: 0, h: 0 })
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
      fireEvent.mouseDown(content(), { clientX, clientY, button: 1 })
      fireEvent.mouseMove(content(), { clientX: clientX + 50, clientY: clientY + 30 })
      fireEvent.mouseUp(content(), { clientX: clientX + 50, clientY: clientY + 30, button: 1 })
    })
  })
})
