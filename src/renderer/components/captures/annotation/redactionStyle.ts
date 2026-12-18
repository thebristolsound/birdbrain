// How a Redaction looks in the editor. The report draws it solid black instead.

export const INK = '#09090b'
export const DRAFT_FILL = 'rgba(9, 9, 11, 0.2)'
export const OUTLINE_WIDTH = 1.5
// Two stripes of 5 screen pixels, at 50% and 30% of the ink. Stronger stripes leave dark body
// text on a white page below 4.5 to 1, so the Operator could no longer read what is hidden.
export const STRIPE = 5
export const STRIPE_STRENGTHS = [0.5, 0.3] as const
// Vertical stripes turned 45 degrees clockwise run from lower left to upper right, the 135
// degree hatching of the design.
export const HATCH_ROTATION = 45

// One tile of the hatching, drawn at the screen's pixel density so it stays sharp.
export function hatchTileUrl(density: number): string {
  const stripe = STRIPE * density
  const [strong, light] = STRIPE_STRENGTHS
  const svg =
    `<svg xmlns="http://www.w3.org/2000/svg" width="${stripe * 2}" height="${stripe * 2}">` +
    `<rect width="${stripe}" height="${stripe * 2}" fill="${INK}" fill-opacity="${strong}"/>` +
    `<rect x="${stripe}" width="${stripe}" height="${stripe * 2}" fill="${INK}" fill-opacity="${light}"/>` +
    `</svg>`
  return `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`
}
