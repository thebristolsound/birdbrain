// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { act, cleanup, fireEvent, render } from '@testing-library/react'
import type { AnnotationShape } from '@shared/types'
import { AnnotationCanvas } from '@renderer/components/captures/annotation/AnnotationCanvas'
import { useAnnotationEditor } from '@renderer/components/captures/annotation/useAnnotationEditor'
import { useZoomPan } from '@renderer/components/captures/annotation/useZoomPan'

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
  editor = useAnnotationEditor({ initialShapes: [] })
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

function drag([start, ...path]: Point[]) {
  press(start)
  for (const p of path) move(p)
  release(path[path.length - 1])
}

function pickTool(tool: BoxKind | 'arrow') {
  act(() => editor.setTool(tool))
}

const BOX_KINDS: BoxKind[] = ['rect', 'highlight', 'redact']

beforeEach(() => {
  localStorage.clear()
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

describe('dragging down and to the right', () => {
  it.each(BOX_KINDS)('stores a %s with the bounds of the drag', (kind) => {
    pickTool(kind)
    drag([
      [100, 100],
      [130, 120],
      [170, 160],
      [200, 200]
    ])
    expect(editor.shapes).toHaveLength(1)
    expect(editor.shapes[0].kind).toBe(kind)
    expect(boxOf(editor.shapes[0])).toEqual({ x: 100, y: 100, w: 100, h: 100 })
  })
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
