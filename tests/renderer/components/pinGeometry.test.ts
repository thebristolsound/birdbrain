import { describe, expect, it } from 'vitest'
import {
  isPin,
  pinPopoverStyle,
  type PinAnnotation
} from '@renderer/components/captures/annotation/pinGeometry'

const pin = (x: number, y: number): PinAnnotation => ({
  kind: 'pin',
  id: 'p',
  pinId: 'p',
  x,
  y,
  number: 1
})

// A 1000 x 800 image in a 1200 px wide container, at the given zoom and pan.
const style = (shape: PinAnnotation, scale = 1, panX = 0, panY = 0) =>
  pinPopoverStyle(shape, { scale, panX, panY }, 800, 1200)

describe('pinPopoverStyle', () => {
  it('opens below a pin whose marker stands above it, clear of the tip', () => {
    expect(style(pin(500, 300))).toEqual({
      left: 500,
      top: 300,
      transform: 'translate(-50%, 6px)'
    })
  })

  it("opens above a pin low on the image, clear of the marker's 32 px", () => {
    expect(style(pin(500, 600)).transform).toBe('translate(-50%, calc(-100% - 38px))')
  })

  it('clears a marker that hangs below its point near the top edge', () => {
    expect(style(pin(500, 10)).transform).toBe('translate(-50%, 38px)')
  })

  it('keeps the same offset at every zoom, and follows the zoomed point', () => {
    for (const scale of [0.5, 2, 4]) {
      expect(style(pin(200, 600), scale, 100, 20)).toEqual({
        left: 200 * scale + 100,
        top: 600 * scale + 20,
        transform: 'translate(-50%, calc(-100% - 38px))'
      })
    }
  })

  it('keeps the popover off the sides of the container', () => {
    expect(style(pin(5, 300)).left).toBe(120)
    expect(style(pin(1195, 300)).left).toBe(1080)
  })

  it('tells a pin from the other kinds', () => {
    expect(isPin(pin(1, 1))).toBe(true)
    expect(isPin({ kind: 'redact', id: 'r', x: 0, y: 0, w: 1, h: 1, mode: 'solid' })).toBe(false)
  })
})
