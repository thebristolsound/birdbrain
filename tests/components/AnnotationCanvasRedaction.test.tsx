// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { cleanup, fireEvent, render } from '@testing-library/react'
import Konva from 'konva'
import type { AnnotationShape } from '@shared/types'
import { AnnotationCanvas } from '@renderer/components/captures/annotation/AnnotationCanvas'
import { INK, STRIPE_STRENGTHS } from '@renderer/components/captures/annotation/redactionStyle'
import { PIN_UNDER_REDACTION } from '@renderer/components/captures/annotation/pinWarning'
import { stubMatchMedia } from './matchMediaStub'
import { LAYER, PRINTED_ORDER } from '../helpers/printedAnnotationOrder'

// The drawing context is a stub, as in AnnotationCanvas.test.tsx: Konva builds its node tree,
// which is what these tests read, and draws nothing.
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

const REDACTION: AnnotationShape = {
  kind: 'redact',
  id: 'r',
  x: 100,
  y: 100,
  w: 200,
  h: 80,
  mode: 'solid'
}
const RECT: AnnotationShape = {
  kind: 'rect',
  id: 'a',
  x: 120,
  y: 110,
  w: 50,
  h: 50,
  stroke: '#ef4444',
  strokeWidth: 3
}
const PIN: AnnotationShape = { kind: 'pin', id: 'p', pinId: 'pin-1', x: 200, y: 140, number: 1 }

function draw(
  shapes: AnnotationShape[],
  draft: AnnotationShape | null = null,
  extra: Partial<Parameters<typeof AnnotationCanvas>[0]> = {}
) {
  return render(
    <AnnotationCanvas
      imageUrl=""
      imageWidth={1000}
      imageHeight={800}
      shapes={shapes}
      draft={draft}
      editable
      containerWidth={1000}
      containerHeight={800}
      scale={0.5}
      panX={0}
      panY={0}
      {...extra}
    />
  )
}

const stage = () => Konva.stages[Konva.stages.length - 1]
const marks = () => stage().getLayers()[1]

/** The Redaction's own box: the one rectangle outlined in the ink. */
function redactionBox(): Konva.Rect {
  const found = stage()
    .find<Konva.Rect>('Rect')
    .filter((r) => r.stroke() === INK)
  expect(found).toHaveLength(1)
  return found[0]
}

/** Where the node sits among the marks layer's children, counted from the bottom. */
function drawnAt(node: Konva.Group | Konva.Shape): number {
  let top = node
  while (top.getParent() !== marks()) top = top.getParent() as Konva.Group
  return marks().getChildren().indexOf(top)
}

/** The kind of each mark on the marks layer, bottom first. The Redaction's tag is left out. */
function drawnKinds(): string[] {
  // Each mark is drawn in a group of its own (ShapeSlot); a pin's warning is left out.
  const has = (node: Konva.Node, test: (n: Konva.Node) => boolean) =>
    node instanceof Konva.Group && node.findOne(test) !== undefined
  return marks()
    .getChildren()
    .flatMap((node) => {
      if (has(node, (n) => n.hasName('pin-warning'))) return []
      if (has(node, (n) => n instanceof Konva.Arrow)) return ['arrow']
      if (has(node, (n) => n instanceof Konva.Path)) return ['pin']
      if (has(node, (n) => n instanceof Konva.Rect && n.stroke() === INK)) return ['redact']
      if (has(node, (n) => n instanceof Konva.Rect && n.fill() === '#facc15')) return ['highlight']
      if (has(node, (n) => n instanceof Konva.Rect)) return ['rect']
      return []
    })
}

const textOf = (value: string) =>
  stage()
    .find<Konva.Text>('Text')
    .filter((t) => t.text() === value)

beforeEach(() => {
  localStorage.clear()
  stubMatchMedia(false)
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

// The pin's own group, which holds its place and size, and the marker turned inside it. The group
// between them moves the marker as a dropped pin falls into place (#2540).
function drawnPin(): { pin: Konva.Group; marker: Konva.Group } {
  const moving = textOf('1')[0].getParent() as Konva.Group
  return {
    pin: moving.getParent() as unknown as Konva.Group,
    marker: moving.getChildren()[0] as Konva.Group
  }
}

describe('a Redaction in the editor', () => {
  it('is drawn over every other mark, though it was stored first', () => {
    draw([REDACTION, RECT, PIN])
    const box = drawnAt(redactionBox())
    const rect = stage()
      .find<Konva.Rect>('Rect')
      .find((r) => r.stroke() === '#ef4444')
    const pin = textOf('1')[0]
    expect(rect).toBeDefined()
    expect(pin).toBeDefined()
    expect(box).toBeGreaterThan(drawnAt(rect!))
    expect(box).toBeGreaterThan(drawnAt(pin))
  })

  it('is drawn over every other mark while it is dragged out', () => {
    draw([RECT, PIN], REDACTION)
    const box = drawnAt(redactionBox())
    expect(box).toBeGreaterThan(drawnAt(textOf('1')[0]))
  })

  it('has a 1.5 px outline in the ink at every zoom, and the tag Hidden in report', () => {
    draw([REDACTION])
    const box = redactionBox()
    expect([box.strokeWidth(), box.strokeScaleEnabled(), box.dash()]).toEqual([
      1.5,
      false,
      undefined
    ])
    expect(textOf('Hidden in report')).toHaveLength(1)
  })

  // The report prints no uploaded image, so there the tag says what a Working Copy does (#1195).
  it('says on an uploaded image what a Working Copy does with it', () => {
    draw([REDACTION], null, { redactionScope: 'working-copy' })
    expect(textOf('Hidden in a Working Copy')).toHaveLength(1)
    expect(textOf('Hidden in report')).toHaveLength(0)
    cleanup()
    draw([REDACTION], null, { redactionScope: 'image-left-out' })
    expect(textOf('Image left out of a Working Copy')).toHaveLength(1)
  })

  it('is a dashed outline over a 20% fill while dragged out, with no tag', () => {
    draw([], REDACTION)
    const box = redactionBox()
    expect([box.fill(), box.dash()]).toEqual(['rgba(9, 9, 11, 0.2)', [4, 3]])
    expect(box.fillPatternImage()).toBeUndefined()
    expect(textOf('Hidden in report')).toHaveLength(0)
  })

  it('puts the tag 4 screen pixels below it, at its screen size', () => {
    draw([REDACTION])
    const tag = textOf('Hidden in report')[0].getParent() as Konva.Group
    // The stage is at half size, so 4 screen pixels are 8 image pixels.
    expect([tag.x(), tag.y(), tag.scaleX()]).toEqual([100, 188, 2])
    expect(tag.listening()).toBe(false)
  })
})

describe('what the editor draws', () => {
  const ARROW: AnnotationShape = {
    kind: 'arrow',
    id: 'w',
    x1: 400,
    y1: 400,
    x2: 500,
    y2: 450,
    stroke: '#3b82f6',
    strokeWidth: 3
  }
  const HIGHLIGHT: AnnotationShape = {
    kind: 'highlight',
    id: 'h',
    x: 400,
    y: 500,
    w: 100,
    h: 20,
    color: '#facc15'
  }
  // Clear of the Redaction.
  const PIN_CLEAR: AnnotationShape = { ...PIN, id: 'p2', x: 600, y: 600 }

  it('draws the markup as stored, then the pins, then the Redactions', () => {
    draw([REDACTION, ARROW, PIN_CLEAR, HIGHLIGHT, RECT])
    expect(drawnKinds()).toEqual(['arrow', 'highlight', 'rect', 'pin', 'redact'])
  })

  it('draws a pin at its screen size, turned for that size', () => {
    // At 50% a marker is 64 image pixels tall, so one 40 pixels below the top edge hangs down.
    draw([{ ...PIN_CLEAR, y: 40 }])
    const { pin, marker } = drawnPin()
    expect([pin.scaleX(), marker.rotation()]).toEqual([2, 180])
  })
})

describe('releasing a Redaction', () => {
  function canvas(shapes: AnnotationShape[], draft: AnnotationShape | null) {
    return (
      <AnnotationCanvas
        imageUrl=""
        imageWidth={1000}
        imageHeight={800}
        shapes={shapes}
        draft={draft}
        editable
        tool="redact"
        containerWidth={1000}
        containerHeight={800}
        scale={0.5}
        panX={0}
        panY={0}
      />
    )
  }

  /** Drags a Redaction out, ends the drag with `end`, and stores it as the editor does. */
  function release(reduceMotion: boolean, end: () => void) {
    stubMatchMedia(reduceMotion)
    const view = render(canvas([], null))
    const content = document.querySelector('.konvajs-content')!
    fireEvent.mouseDown(content, { clientX: 50, clientY: 50, button: 0 })
    view.rerender(canvas([], REDACTION))
    end()
    view.rerender(canvas([REDACTION], null))
    const clip = redactionBox().getParent() as Konva.Group
    const tag = textOf('Hidden in report')[0].getParent() as Konva.Group
    return { clipWidth: clip.clipWidth(), tagOpacity: tag.opacity() }
  }
  const releaseButton = () => fireEvent.mouseUp(window, { button: 0 })
  // A move with no button held, after the window missed the release.
  const missedRelease = () => fireEvent.mouseMove(window, { buttons: 0 })

  it('wipes the hatching in from the left, and the tag fades in after it', () => {
    expect(release(false, releaseButton)).toEqual({ clipWidth: 0, tagOpacity: 0 })
  })

  it('wipes in too when the window missed the release', () => {
    expect(release(false, missedRelease)).toEqual({ clipWidth: 0, tagOpacity: 0 })
  })

  it('shows the hatching and the tag at once when motion is reduced', () => {
    expect(release(true, releaseButton)).toEqual({ clipWidth: undefined, tagOpacity: 1 })
  })
})

describe('the hatching', () => {
  // WCAG relative luminance of an sRGB color.
  function luminance([r, g, b]: number[]): number {
    const [lr, lg, lb] = [r, g, b].map((c) => {
      const v = c / 255
      return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4
    })
    return 0.2126 * lr + 0.7152 * lg + 0.0722 * lb
  }
  const rgb = (hex: string) => [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16))
  const under = (strength: number, hex: string) =>
    rgb(INK).map((ink, i) => ink * strength + rgb(hex)[i] * (1 - strength))
  function contrast(text: string, page: string, strength: number): number {
    const [a, b] = [luminance(under(strength, text)), luminance(under(strength, page))]
    return (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05)
  }

  it.each([
    ['dark body text on a white page', '#1e293b', '#ffffff', [4.71, 8.05]],
    ['light text on a dark page', '#f8fafc', '#0f172a', [4.91, 8.71]]
  ])('leaves %s readable under both stripes', (_case, text, page, expected) => {
    const measured = STRIPE_STRENGTHS.map((s) => Math.round(contrast(text, page, s) * 100) / 100)
    expect(measured).toEqual(expected)
    for (const ratio of measured) expect(ratio).toBeGreaterThanOrEqual(4.5)
  })
})

describe('Preview report', () => {
  const preview = (shapes: AnnotationShape[], extra = {}) =>
    draw(shapes, null, { preview: true, editable: false, ...extra })
  const printedBlack = () =>
    stage()
      .find<Konva.Rect>('Rect')
      .filter((r) => r.fill() === '#000000')

  it('draws every mark in the order the report prints it', () => {
    preview(LAYER)
    expect(drawnKinds()).toEqual(PRINTED_ORDER)
  })

  it('draws a pin at the size and turn the report prints it, at any zoom', () => {
    // In the report a marker is 32 image pixels tall, so one 40 pixels below the top stays up.
    preview([{ ...PIN, y: 40 }])
    const { pin, marker } = drawnPin()
    expect([pin.scaleX(), marker.rotation()]).toEqual([1, 0])
  })

  it('prints a Redaction solid black over the whole pixels the report covers', () => {
    stubMatchMedia(true)
    preview([{ ...REDACTION, x: 100.4, y: 99.6, w: 199.2, h: -79.2 }])
    const [black] = printedBlack()
    expect([black.x(), black.y(), black.width(), black.height(), black.opacity()]).toEqual([
      100, 20, 200, 80, 1
    ])
  })

  it('shows no outline, tag or warning, and takes no click', () => {
    stubMatchMedia(true)
    preview([REDACTION, PIN])
    const box = redactionBox()
    expect([box.strokeEnabled(), box.listening()]).toEqual([false, false])
    expect(textOf('Hidden in report')).toHaveLength(0)
    expect(stage().find('.pin-warning')).toHaveLength(0)
    expect(drawnPin().pin.listening()).toBe(false)
  })

  it('fades the hatching to black, and shows it at once when motion is reduced', () => {
    const view = draw([REDACTION])
    view.rerender(
      <AnnotationCanvas
        imageUrl=""
        imageWidth={1000}
        imageHeight={800}
        shapes={[REDACTION]}
        draft={null}
        preview
        containerWidth={1000}
        containerHeight={800}
        scale={0.5}
        panX={0}
        panY={0}
      />
    )
    expect(printedBlack()[0].opacity()).toBe(0)
    cleanup()
    stubMatchMedia(true)
    preview([REDACTION])
    expect(printedBlack()[0].opacity()).toBe(1)
  })
})

describe('a pin under a Redaction', () => {
  const badges = () => stage().find<Konva.Group>('.pin-warning')

  it('carries a warning drawn over the Redaction, where the hatching cannot hide it', () => {
    draw([PIN, REDACTION, { ...PIN, id: 'p2', pinId: 'pin-2', x: 600, y: 600, number: 2 }])
    expect(badges()).toHaveLength(1)
    expect([badges()[0].x(), badges()[0].y()]).toEqual([PIN.x, PIN.y])
    expect(drawnAt(badges()[0])).toBeGreaterThan(drawnAt(redactionBox()))
  })

  it('loses the warning when the pin or the Redaction moves off, or the Redaction goes', () => {
    draw([PIN, REDACTION])
    expect(badges()).toHaveLength(1)
    cleanup()
    draw([{ ...PIN, x: 320 }, REDACTION])
    expect(badges()).toHaveLength(0)
    cleanup()
    draw([PIN, { ...REDACTION, y: 150 }])
    expect(badges()).toHaveLength(0)
    cleanup()
    draw([PIN])
    expect(badges()).toHaveLength(0)
  })

  it('says why on hover, and takes the words away when it goes from under the pointer', () => {
    const view = draw([PIN, REDACTION])
    const container = stage().container()
    badges()[0].fire('mouseenter')
    expect(container.title).toBe(PIN_UNDER_REDACTION)
    // The pin is nudged off the Redaction by a key, so the pointer never leaves the warning.
    view.rerender(
      <AnnotationCanvas
        imageUrl=""
        imageWidth={1000}
        imageHeight={800}
        shapes={[{ ...PIN, x: 320 }, REDACTION]}
        draft={null}
        editable
        containerWidth={1000}
        containerHeight={800}
        scale={0.5}
        panX={0}
        panY={0}
      />
    )
    expect(badges()).toHaveLength(0)
    expect(container.title).toBe('')
  })

  it('says on an uploaded image what a Working Copy does with the pin', () => {
    draw([PIN, REDACTION], null, { redactionScope: 'working-copy' })
    badges()[0].fire('mouseenter')
    expect(stage().container().title).toBe(
      'Under a Redaction. A Working Copy leaves out the pin and keeps its note.'
    )
  })

  it('opens the covered pin when its warning is pressed', () => {
    const onSelect = vi.fn()
    const onPinClick = vi.fn()
    draw([PIN, REDACTION], null, { onSelect, onPinClick })
    // The press lands on the warning, drawn over the Redaction, as hit detection would find it.
    const warning = badges()[0].findOne<Konva.Circle>('Circle')!
    vi.spyOn(Konva.Stage.prototype, 'getIntersection').mockReturnValue(warning)
    fireEvent.mouseDown(document.querySelector('.konvajs-content')!, { button: 0, buttons: 1 })
    fireEvent.mouseUp(window, { button: 0 })
    expect(onSelect).toHaveBeenCalledWith(['p'])
    expect(onPinClick).toHaveBeenCalledWith('pin-1')
  })
})
