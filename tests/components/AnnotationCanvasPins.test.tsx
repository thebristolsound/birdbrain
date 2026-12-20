// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { cleanup, render } from '@testing-library/react'
import Konva from 'konva'
import type { RosterHue } from '@shared/memberHues'
import type { AnnotationShape } from '@shared/types'
import { AnnotationCanvas } from '@renderer/components/captures/annotation/AnnotationCanvas'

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

const pin = (x: number, y: number): AnnotationShape => ({
  kind: 'pin',
  id: `p-${x}-${y}`,
  pinId: `p-${x}-${y}`,
  x,
  y,
  number: 1
})

// A 2000 x 1600 image drawn at half size, 40 px in from the stage's corner.
function drawPins(shapes: AnnotationShape[], pinHue?: RosterHue) {
  render(
    <AnnotationCanvas
      imageUrl=""
      imageWidth={2000}
      imageHeight={1600}
      shapes={shapes}
      draft={null}
      pinHue={pinHue}
      containerWidth={1100}
      containerHeight={900}
      scale={0.5}
      panX={40}
      panY={40}
    />
  )
  const stage = Konva.stages[Konva.stages.length - 1]
  const paths = stage.find<Konva.Path>('Path')
  // Each pin draws its white outline, then its fill.
  return shapes.map((_, i) => ({ outline: paths[2 * i], fill: paths[2 * i + 1] }))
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

describe('AnnotationCanvas pins', () => {
  it("draws every pin in the author's color at screen size, tip on its point", () => {
    const [middle] = drawPins([pin(1000, 800)], 3)
    expect(middle.fill.fill()).toBe('#047857')
    const rect = bounds(middle.outline)
    expect(rect.width).toBeCloseTo(26, 0)
    expect(rect.x + rect.width / 2).toBeCloseTo(40 + 500, 1)
    expect(rect.y + rect.height).toBeCloseTo(40 + 400, 1)
  })

  it("draws a layer with no hue in this installation's accent", () => {
    expect(drawPins([pin(1000, 800)])[0].fill.fill()).toBe('#4346d1')
  })

  it('turns a pin at the top edge to hang below its point, inside the image', () => {
    const [top] = drawPins([pin(1000, 4)], 1)
    const rect = bounds(top.outline)
    expect(rect.y).toBeCloseTo(40 + 2, 1)
    expect(rect.y + rect.height).toBeLessThanOrEqual(40 + 800)
  })
})
