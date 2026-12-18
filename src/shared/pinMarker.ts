// The pin marker, drawn the same on screen and in the report (#2542): a circle
// of radius 13 with one square corner, turned so that the corner points down
// onto the pinned point. Lengths are pixels with the tip at 0, 0: screen
// pixels on screen, where the marker keeps its size at every zoom, and image
// pixels in the report.

export const PIN_WIDTH = 26
export const PIN_HEIGHT = 32

// The approved outline. It is filled white, and the color fills the same
// outline 2 px inside it, so the white border sits inside the 26 px.
export const PIN_OUTLINE_PATH = 'M0 0L-9.19-9.19A13 13 0 1 1 9.19-9.19Z'
export const PIN_FILL_PATH = 'M0-2.83L-7.78-10.61A11 11 0 1 1 7.78-10.61Z'
export const PIN_BORDER_COLOR = '#ffffff'

// From the tip to the center of the circle, where the number is centered.
export const PIN_NUMBER_DISTANCE = 18.4
export const PIN_NUMBER_SIZE = 11
export const PIN_NUMBER_COLOR = '#ffffff'

// Degrees the marker turns clockwise about its tip. The number stays upright.
export type PinTilt = 0 | 45 | -45 | 180 | 135 | -135

// A marker that would cross an edge of the image turns about its tip, so the
// whole of it stays on any image at least 52 x 64 px: downward near the top
// edge, and leaning in near a side. On a smaller image it stays upright.
// `scale` is screen pixels per image pixel, 1 in the report.
export function pinTilt(
  x: number,
  y: number,
  imageWidth: number,
  imageHeight: number,
  scale: number
): PinTilt {
  const half = PIN_WIDTH / 2 / scale
  const down = pinHangsBelow(y, imageHeight, scale)
  const leanRight = x < half && imageWidth - x >= 2 * half
  const leanLeft = !leanRight && imageWidth - x < half && x >= 2 * half
  if (down) return leanRight ? 135 : leanLeft ? -135 : 180
  return leanRight ? 45 : leanLeft ? -45 : 0
}

// Whether pinTilt turns the marker to hang below its point: near the top edge,
// when the image has room below.
export function pinHangsBelow(y: number, imageHeight: number, scale: number): boolean {
  const height = PIN_HEIGHT / scale
  return y < height && imageHeight - y >= height
}

// The center of the number from the tip, rounded to hundredths of a pixel.
export function pinNumberCenter(tilt: PinTilt): { x: number; y: number } {
  const radians = (tilt * Math.PI) / 180
  const round = (v: number) => Math.round(v * 100) / 100 + 0
  return {
    x: round(PIN_NUMBER_DISTANCE * Math.sin(radians)),
    y: round(-PIN_NUMBER_DISTANCE * Math.cos(radians))
  }
}
