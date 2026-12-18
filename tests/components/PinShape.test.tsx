// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { cleanup, render } from '@testing-library/react'
import Konva from 'konva'
import { Layer, Stage } from 'react-konva'
import type { AnnotationShape } from '@shared/types'
import { PinShape } from '@renderer/components/captures/annotation/shapes/PinShape'

type Pin = Extract<AnnotationShape, { kind: 'pin' }>

// Konva computes a path's bounds from its data, so only the drawing context,
// which jsdom does not have, is a stub.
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

const IMAGE = { width: 400, height: 300 }

function draw(
  pin: Partial<Pin>,
  scale: number,
  extra: Partial<Parameters<typeof PinShape>[0]> = {}
) {
  const shape: Pin = { kind: 'pin', id: 'p', pinId: 'p', x: 100, y: 100, number: 7, ...pin }
  render(
    <Stage width={800} height={600} scaleX={scale} scaleY={scale}>
      <Layer>
        <PinShape
          shape={shape}
          hue={2}
          scale={scale}
          imageWidth={IMAGE.width}
          imageHeight={IMAGE.height}
          {...extra}
        />
      </Layer>
    </Stage>
  )
  const stage = Konva.stages[Konva.stages.length - 1]
  const [outline, fill] = stage.find<Konva.Path>('Path')
  const label = stage.findOne<Konva.Text>('Text')
  if (!outline || !fill || !label) throw new Error('the pin drew no marker')
  return { stage, outline, fill, label }
}

const bounds = (node: Konva.Node) => node.getClientRect({ skipShadow: true, skipStroke: true })

beforeEach(() => {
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

describe('PinShape', () => {
  it.each([0.5, 1, 2, 8])(
    'draws a 26 x 32 px teardrop with its tip on the point at %s times',
    (scale) => {
      const { outline } = draw({}, scale)
      const rect = bounds(outline)
      const tip = { x: 100 * scale, y: 100 * scale }
      expect(rect.width).toBeCloseTo(26, 0)
      expect(rect.height).toBeCloseTo(31.4, 0)
      expect(rect.x + rect.width / 2).toBeCloseTo(tip.x, 1)
      expect(rect.y + rect.height).toBeCloseTo(tip.y, 1)
    }
  )

  it("fills the marker in the author's color inside a white border, with a soft shadow", () => {
    const { outline, fill } = draw({}, 1)
    expect(outline.fill()).toBe('#ffffff')
    expect([outline.shadowOpacity(), outline.shadowBlur(), outline.shadowOffsetY()]).toEqual([
      0.3, 4, 1
    ])
    expect(fill.fill()).toBe('#b45309')
    expect(fill.shadowBlur()).toBe(0)
  })

  it("fills a layer with no hue in this installation's accent", () => {
    expect(draw({}, 1, { hue: undefined }).fill.fill()).toBe('#4346d1')
  })

  it('centers a white 11 px bold number on the head, upright', () => {
    const { label } = draw({}, 2)
    expect([label.text(), label.fontSize(), label.fontStyle(), label.fill()]).toEqual([
      '7',
      11,
      'bold',
      '#ffffff'
    ])
    const rect = bounds(label)
    expect(rect.x + rect.width / 2).toBeCloseTo(200, 1)
    expect(rect.y + rect.height / 2).toBeCloseTo(200 - 18.4, 1)
    expect(label.getAbsoluteRotation()).toBeCloseTo(0, 6)
  })

  it('shows an ellipsis for a pin that has no number yet', () => {
    expect(draw({ number: 0 }, 1).label.text()).toBe('…')
  })

  it.each([
    ['top left corner', 2, 2],
    ['top edge', 200, 3],
    ['left edge', 1, 150],
    ['right edge', 399, 150],
    ['top right corner', 398, 1]
  ])('turns a pin at the %s so it is drawn whole on the image', (_where, x, y) => {
    const scale = 1.5
    const { outline } = draw({ x, y }, scale)
    // The outline is its tip and the circle it rounds, so those points, carried
    // through every transform Konva draws it with, bound it on screen.
    const head = 13 * Math.SQRT2
    const points = [{ x: 0, y: 0 }]
    for (let a = 0; a < 360; a += 5) {
      const r = (a * Math.PI) / 180
      points.push({ x: 13 * Math.cos(r), y: -head + 13 * Math.sin(r) })
    }
    const onScreen = points.map((p) => outline.getAbsoluteTransform().point(p))
    for (const p of onScreen) {
      expect(p.x).toBeGreaterThanOrEqual(-0.05)
      expect(p.y).toBeGreaterThanOrEqual(-0.05)
      expect(p.x).toBeLessThanOrEqual(IMAGE.width * scale + 0.05)
      expect(p.y).toBeLessThanOrEqual(IMAGE.height * scale + 0.05)
    }
    // The tip stays on the point.
    expect(onScreen[0].x).toBeCloseTo(x * scale, 6)
    expect(onScreen[0].y).toBeCloseTo(y * scale, 6)
  })

  it('rings the head when selected', () => {
    const { stage } = draw({}, 1, { selected: true })
    const ring = stage.findOne<Konva.Circle>('Circle')
    expect(ring?.getAbsolutePosition()).toEqual({ x: 100, y: 100 - 18.4 })
  })

  it('reports where a dragged pin lands, in image pixels', () => {
    const onChange = vi.fn()
    const { stage } = draw({}, 2, { onChange, draggable: true })
    const group = stage.findOne<Konva.Group>('Group')
    if (!group) throw new Error('no pin group')
    group.position({ x: 140, y: 90 })
    group.fire('dragend')
    expect(onChange).toHaveBeenCalledWith(expect.objectContaining({ kind: 'pin', x: 140, y: 90 }))
  })
})
