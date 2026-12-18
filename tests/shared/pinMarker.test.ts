import { describe, expect, it } from 'vitest'
import {
  PIN_FILL_PATH,
  PIN_HEIGHT,
  PIN_NUMBER_DISTANCE,
  PIN_OUTLINE_PATH,
  PIN_WIDTH,
  pinHangsBelow,
  pinNumberCenter,
  pinTilt
} from '@shared/pinMarker'

// The outline path of a circle of radius r with one square corner, pointing
// down at 0, -tipY, written to hundredths as the marker's paths are.
function teardrop(r: number, tipY: number): string {
  const side = (r / Math.SQRT2).toFixed(2)
  const y = (-(tipY + r / Math.SQRT2)).toFixed(2)
  const tip = tipY === 0 ? 'M0 0' : `M0-${tipY.toFixed(2)}`
  return `${tip}L-${side}${y}A${r} ${r} 0 1 1 ${side}${y}Z`
}

describe('the pin marker', () => {
  it('is a circle of radius 13 with its square corner on the tip', () => {
    expect(PIN_OUTLINE_PATH).toBe(teardrop(13, 0))
    // The corner of the circle's square: 13 times the square root of 2 above the tip.
    expect(PIN_NUMBER_DISTANCE).toBe(Number((13 * Math.SQRT2).toFixed(1)))
    expect(PIN_WIDTH).toBe(26)
    expect(PIN_HEIGHT).toBe(Math.ceil(13 + 13 * Math.SQRT2))
  })

  it('fills the color 2 px inside the outline, leaving the border', () => {
    // A 90 degree corner moved 2 px inward moves 2 times the square root of 2 along its bisector.
    expect(PIN_FILL_PATH).toBe(teardrop(11, 2 * Math.SQRT2))
  })

  it.each([
    [0, 0, -18.4],
    [45, 13.01, -13.01],
    [-45, -13.01, -13.01],
    [180, 0, 18.4],
    [135, 13.01, 13.01],
    [-135, -13.01, 13.01]
  ] as const)('centers the number of a marker turned %s degrees at %s, %s', (tilt, x, y) => {
    expect(pinNumberCenter(tilt)).toEqual({ x, y })
  })

  it('turns down near the top edge, and leans in near a side', () => {
    expect(pinTilt(100, 100, 200, 150, 1)).toBe(0)
    expect(pinTilt(100, 10, 200, 150, 1)).toBe(180)
    expect(pinTilt(5, 100, 200, 150, 1)).toBe(45)
    expect(pinTilt(195, 100, 200, 150, 1)).toBe(-45)
    expect(pinTilt(5, 10, 200, 150, 1)).toBe(135)
    expect(pinTilt(195, 10, 200, 150, 1)).toBe(-135)
  })

  it('measures the edges in screen pixels, so zooming in moves them closer', () => {
    // 20 image px from the top is 20 screen px at 100% and 40 at 200%.
    expect(pinTilt(100, 20, 200, 150, 1)).toBe(180)
    expect(pinTilt(100, 20, 200, 150, 2)).toBe(0)
    expect(pinHangsBelow(20, 150, 1)).toBe(true)
    expect(pinHangsBelow(20, 150, 2)).toBe(false)
  })

  it('stays upright where no turn keeps it on the image', () => {
    expect(pinTilt(10, 10, 20, 20, 1)).toBe(0)
  })

  it.each([
    [200, 150],
    [52, 64]
  ])('keeps the whole marker on a %s x %s image, wherever the point is', (width, height) => {
    const radius = PIN_WIDTH / 2
    // Rounding the number's center to hundredths can carry the circle that far past an edge.
    const slack = 0.02
    for (let y = 0; y <= height; y += 0.5) {
      for (let x = 0; x <= width; x += 0.5) {
        const head = pinNumberCenter(pinTilt(x, y, width, height, 1))
        const [cx, cy] = [x + head.x, y + head.y]
        const inside =
          cx - radius >= -slack &&
          cx + radius <= width + slack &&
          cy - radius >= -slack &&
          cy + radius <= height + slack
        if (!inside) throw new Error(`the marker at ${x}, ${y} crosses an edge`)
      }
    }
  })
})
