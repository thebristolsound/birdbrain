// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import Konva from 'konva'
import type { AnnotationPin, AnnotationShape, AnnotationsBundle } from '@shared/types'
import type { SaveAnnotationsParams } from '@shared/ipc'
import { ImageExhibitEditor, ImageTab } from '@renderer/components/data/ImageTab'
import { fakeBridge } from '../renderer/fakeBridge'
import { stubMatchMedia } from './matchMediaStub'
import { stubResizeObserver } from './resizeObserverStub'

// Text labels, freehand strokes and Redactions on an image Exhibit, as on a Capture (#2552, #2536,
// #2537, #1195).
// Konva runs here, its drawing context stubbed, as in AnnotationCanvasSelect.test.tsx: a press
// finds the annotation the test names.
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

const LABEL: AnnotationShape = {
  kind: 'label',
  id: 'label',
  x: 20,
  y: 40,
  text: 'Gate 4',
  color: '#ef4444',
  size: 'M'
}
const STROKE: AnnotationShape = {
  kind: 'draw',
  id: 'stroke',
  points: [10, 200, 30, 220, 50, 210],
  stroke: '#a855f7',
  strokeWidth: 3
}
const REDACTION: AnnotationShape = {
  kind: 'redact',
  id: 'box',
  x: 100,
  y: 200,
  w: 60,
  h: 40,
  mode: 'solid'
}
// What the schema refuses: drawn, either would throw.
const MALFORMED = [
  { kind: 'label', id: 'no-text', x: 1, y: 2, color: '#ef4444', size: 'M' },
  { kind: 'draw', id: 'no-points', stroke: '#a855f7', strokeWidth: 3 }
] as AnnotationShape[]

let layer: AnnotationShape[]
let pins: AnnotationPin[]
let under: string | null
const save = vi.fn()

beforeEach(() => {
  localStorage.clear()
  layer = []
  pins = []
  under = null
  stubMatchMedia(true)
  stubResizeObserver()
  vi.spyOn(Element.prototype, 'clientWidth', 'get').mockReturnValue(1000)
  vi.spyOn(Element.prototype, 'clientHeight', 'get').mockReturnValue(800)
  vi.stubGlobal(
    'Image',
    class {
      onload: (() => void) | null = null
      naturalWidth = 400
      naturalHeight = 600
      set src(_: string) {
        queueMicrotask(() => this.onload?.())
      }
    }
  )
  vi.stubGlobal(
    'ImageDecoder',
    class {
      decode = async () => ({ image: { close: () => {} } })
      close = () => {}
    }
  )
  Object.assign(Uint8Array, { fromBase64: () => new Uint8Array() })
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockImplementation(function (
    this: HTMLCanvasElement
  ) {
    return stubContext(this) as unknown as RenderingContext
  } as HTMLCanvasElement['getContext'])
  vi.spyOn(Konva.Stage.prototype, 'getIntersection').mockImplementation(function (
    this: Konva.Stage
  ) {
    if (under === null) return null
    if (under.startsWith('handle-')) return this.findOne<Konva.Shape>(`#${under}`) ?? null
    const slot = this.findOne(`#${under}`) as Konva.Group | undefined
    return (slot?.findOne((n: Konva.Node) => n instanceof Konva.Shape) as Konva.Shape) ?? null
  })
  const bundle = (): AnnotationsBundle => ({
    annotations: {
      captureId: 'img-a',
      schemaVersion: 1,
      shapes: layer,
      imageWidth: 400,
      imageHeight: 600,
      updatedAt: JSON.stringify(layer),
      updatedBy: null
    },
    pins,
    deletedPins: []
  })
  save.mockReset().mockImplementation(async ({ shapes }: SaveAnnotationsParams) => {
    layer = shapes
    return bundle().annotations
  })
  fakeBridge({
    exhibits: {
      readImage: vi.fn(async () => ({
        status: 'read' as const,
        dataUrl: 'data:image/jpeg;base64,AAAA'
      }))
    },
    annotations: { get: vi.fn(async () => bundle()), save }
  })
})

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

const show = (ui: React.ReactElement) =>
  render(
    <QueryClientProvider
      client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}
    >
      {ui}
    </QueryClientProvider>
  )

const button = (name: string) => screen.getByRole('button', { name }) as HTMLButtonElement
const stage = () => Konva.stages.at(-1)!
const ids = () =>
  stage()
    .find('.annotation')
    .map((node) => node.id())

/** Opens the editor on the image, with `shapes` stored, once it draws `count` of them. */
async function openEditor(shapes: AnnotationShape[], count = shapes.length) {
  layer = shapes
  show(
    <ImageExhibitEditor
      caseId="case1"
      exhibitId="img-a"
      name="pier.jpg"
      overlayVisible
      setOverlayVisible={() => {}}
      onDone={() => {}}
    />
  )
  await waitFor(() => expect(button('Text label').disabled).toBe(false))
  await waitFor(() => expect(ids()).toHaveLength(count))
}

type Point = [number, number]
// Where an image pixel shows, at whatever place and zoom the editor gave the picture.
function at([x, y]: Point) {
  const p = stage().getAbsoluteTransform().point({ x, y })
  return { clientX: p.x, clientY: p.y }
}
const content = () => stage().container().querySelector('.konvajs-content')!
function drag(points: Point[], on: string | null = null) {
  under = on
  fireEvent.mouseDown(content(), { ...at(points[0]), button: 0, buttons: 1, detail: 1 })
  for (const p of points.slice(1)) fireEvent.mouseMove(content(), { ...at(p), buttons: 1 })
  fireEvent.mouseUp(content(), { ...at(points.at(-1)!), button: 0, detail: 1 })
}
const press = (key: string) => fireEvent.keyDown(window, { key })
const field = () => screen.getByRole('textbox', { name: 'Label text' }) as HTMLTextAreaElement
const stored = (shape: object) => waitFor(() => expect(layer).toEqual([shape]), { timeout: 3000 })

describe('the Text label tool on an image Exhibit', () => {
  it('places a label with T and stores it under the image, in image pixels', async () => {
    await openEditor([])
    press('t')
    expect(button('Text label').getAttribute('aria-pressed')).toBe('true')
    drag([[20, 40]])
    fireEvent.change(field(), { target: { value: 'Gate 4' } })
    fireEvent.keyDown(field(), { key: 'Enter' })
    await stored({ ...LABEL, id: expect.any(String) })
    expect(save.mock.calls[0][0]).toMatchObject({
      captureId: 'img-a',
      imageWidth: 400,
      imageHeight: 600
    })
  })

  it('loads a stored label, selects it, moves it and wraps it by its side handles', async () => {
    await openEditor([LABEL])
    press('v')
    drag([[25, 45]], 'label')
    expect(
      stage()
        .find('.resize-handle')
        .map((h) => h.id())
        .sort()
    ).toEqual(['handle-e', 'handle-w'])
    drag(
      [
        [25, 45],
        [35, 65]
      ],
      'label'
    )
    await stored({ ...LABEL, x: 30, y: 60 })
    drag(
      [
        [90, 70],
        [140, 70]
      ],
      'handle-e'
    )
    await stored({ ...LABEL, x: 30, y: 60, wrapWidth: expect.any(Number) })
  })
})

describe('the Free-draw tool on an image Exhibit', () => {
  it('draws a stroke with D and stores it under the image, in image pixels', async () => {
    await openEditor([])
    press('d')
    expect(button('Free-draw').getAttribute('aria-pressed')).toBe('true')
    drag([
      [10, 200],
      [30, 220],
      [50, 210]
    ])
    await stored({ ...STROKE, id: expect.any(String) })
  })

  it('loads a stored stroke, selects it, moves it and scales its points alone', async () => {
    await openEditor([STROKE])
    press('v')
    drag([[30, 215]], 'stroke')
    expect(stage().find('.resize-handle')).toHaveLength(8)
    drag(
      [
        [30, 215],
        [40, 215]
      ],
      'stroke'
    )
    await stored({ ...STROKE, points: [20, 200, 40, 220, 60, 210] })
    drag(
      [
        [60, 220],
        [100, 240]
      ],
      'handle-se'
    )
    await stored({ ...STROKE, points: [20, 200, 60, 240, 100, 220] })
  })
})

describe('the Redaction tool on an image Exhibit (#1195)', () => {
  it('draws a box with X and stores it under the image, in image pixels', async () => {
    await openEditor([])
    press('x')
    expect(button('Redaction').getAttribute('aria-pressed')).toBe('true')
    drag([
      [160, 240],
      [130, 220],
      [100, 200]
    ])
    await stored({ ...REDACTION, id: expect.any(String) })
    expect(save.mock.calls[0][0]).toMatchObject({
      captureId: 'img-a',
      imageWidth: 400,
      imageHeight: 600
    })
  })

  it('moves, resizes, deletes and brings back a stored box', async () => {
    await openEditor([REDACTION])
    press('v')
    drag([[120, 210]], 'box')
    expect(stage().find('.resize-handle')).toHaveLength(8)
    drag(
      [
        [120, 210],
        [130, 230]
      ],
      'box'
    )
    const moved = { ...REDACTION, x: 110, y: 220 }
    await stored(moved)
    drag(
      [
        [170, 260],
        [190, 300]
      ],
      'handle-se'
    )
    const resized = { ...moved, w: 80, h: 80 }
    await stored(resized)
    press('Delete')
    await waitFor(() => expect(layer).toEqual([]), { timeout: 3000 })
    fireEvent.keyDown(window, { key: 'z', ctrlKey: true })
    await stored(resized)
  })

  // The report prints no uploaded image, so the note must not name it.
  it('says in the note of a pin under a box what a Working Copy does with the pin', async () => {
    pins = [
      {
        id: 'pin-row',
        captureId: 'img-a',
        number: 1,
        body: 'The gate',
        createdAt: '2026-12-01T00:00:00Z',
        updatedAt: '2026-12-01T00:00:00Z'
      }
    ]
    const pin: AnnotationShape = {
      kind: 'pin',
      id: 'pin',
      x: 120,
      y: 220,
      number: 1,
      pinId: 'pin-row'
    }
    // Three: the badge on a covered pin has a slot of its own.
    await openEditor([REDACTION, pin], 3)
    press('v')
    drag([[120, 220]], 'pin')
    expect((await screen.findByTestId('pin-warning')).textContent).toBe(
      'Under a Redaction. A Working Copy leaves out the pin and keeps its note.'
    )
  })
})

describe('what an image Exhibit draws of a stored layer', () => {
  async function read(shapes: AnnotationShape[], dataUrl = 'data:image/jpeg;base64,AAAA') {
    layer = shapes
    show(
      <ImageTab
        name="pier.jpg"
        result={{ status: 'read', dataUrl }}
        annotations={{
          exhibitId: 'img-a',
          overlayVisible: true,
          toggleOverlay: () => {},
          onAnnotate: () => {}
        }}
      />
    )
    const img = screen.getByAltText('pier.jpg')
    Object.defineProperty(img, 'naturalWidth', { value: 400 })
    Object.defineProperty(img, 'naturalHeight', { value: 600 })
    fireEvent.load(img)
    await screen.findByTestId('image-tab-annotations')
  }

  it('draws labels and strokes while reading, with no field or handles', async () => {
    await read([LABEL, STROKE])
    expect(ids()).toEqual(['label', 'stroke'])
    expect(stage().findOne<Konva.Text>('Text')?.text()).toBe('Gate 4')
    expect(stage().find('.freehand')).toHaveLength(1)
    expect(stage().find('.resize-handle')).toHaveLength(0)
    expect(screen.queryByRole('textbox')).toBeNull()
  })

  it('says what a Working Copy does with a Redaction, and with one on a BMP', async () => {
    const words = () =>
      stage()
        .find<Konva.Text>('Text')
        .map((text) => text.text())
    await read([REDACTION])
    expect(words()).toEqual(['Hidden in a Working Copy'])
    cleanup()
    await read([REDACTION], 'data:image/bmp;base64,AAAA')
    expect(words()).toEqual(['Image left out of a Working Copy'])
  })

  it('leaves out a malformed label and stroke while reading, and draws the rest', async () => {
    await read([...MALFORMED, STROKE])
    expect(ids()).toEqual(['stroke'])
  })

  it('leaves them out of the editor too, and writes nothing by opening', async () => {
    await openEditor([...MALFORMED, STROKE], 1)
    expect(ids()).toEqual(['stroke'])
    await act(() => new Promise<void>((resolve) => setTimeout(resolve, 1000)))
    expect(save).not.toHaveBeenCalled()
  })
})
