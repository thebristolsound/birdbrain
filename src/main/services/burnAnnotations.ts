import sharp from 'sharp'
import type { AnnotationShape, CaptureAnnotations } from '@shared/types'
import {
  assertDrawable,
  LABEL_FONT_ATTRIBUTES,
  labelLineKey,
  labelTextXml,
  renderAnnotationsSvg,
  type DrawnLabelWidths
} from '@main/services/renderAnnotationsSvg'
import { labelLayout } from '@shared/annotationLabel'
import { pinColorFor } from '@shared/memberHues'

// Measured at eight times the size, because the engine reports whole pixels.
const FINE = 8

// How far right of its start a line puts ink. The engine lays the text out to size an SVG that
// states no size of its own, and draws nothing, so a line of any length can be measured.
async function inkedWidth(line: string, fontSize: number): Promise<number> {
  const svg =
    `<svg xmlns="http://www.w3.org/2000/svg"><g transform="scale(${FINE})" ${LABEL_FONT_ATTRIBUTES} font-weight="600">` +
    // Holds the left edge at the text's start, whatever the first letter's own edge.
    '<rect width="1" height="1" />' +
    `<text x="0" y="20" font-size="${fontSize}" xml:space="preserve">${labelTextXml(line)}</text></g></svg>`
  const { width } = await sharp(Buffer.from(svg), { limitInputPixels: false }).metadata()
  return (width + 1) / FINE
}

/**
 * Measures every line of label text once, in the same font and engine as the report. The report
 * narrows a line wider than the box was laid out for (renderAnnotationsSvg), since the
 * rasteriser may not have Inter.
 */
export async function measureLabelLines(
  shapes: readonly AnnotationShape[]
): Promise<DrawnLabelWidths> {
  assertDrawable(shapes)
  const drawn = new Map<string, number>()
  for (const shape of shapes) {
    if (shape.kind !== 'label') continue
    const { lines, fontSize } = labelLayout(shape)
    for (const line of lines) {
      const key = labelLineKey(fontSize, line)
      if (line.trim() && !drawn.has(key)) drawn.set(key, await inkedWidth(line, fontSize))
    }
  }
  return drawn
}

/** One author's annotations, whose pins take the author's color. */
export type DrawnLayer = Partial<Omit<CaptureAnnotations, 'shapes'>> & {
  shapes: readonly AnnotationShape[]
}

/**
 * Draws every author's annotations into the screenshot, a later layer over an earlier one, and
 * then every Redaction of every author, so no annotation shows over what any of them hides.
 */
export async function burnAnnotations(png: Buffer, ...layers: DrawnLayer[]): Promise<Buffer> {
  const shapes = layers.flatMap((layer) => layer.shapes)
  if (shapes.length === 0) return png
  const drawn = await measureLabelLines(shapes)
  const colors = new Map<AnnotationShape, string>(
    layers.flatMap(({ shapes, authorHue }) =>
      shapes.map((shape) => [shape, pinColorFor(authorHue)] as const)
    )
  )
  // The screenshot's own size, since the size a layer records is its author's to state.
  const { width, height } = await sharp(png).metadata()
  const svg = renderAnnotationsSvg(shapes, width, height, (pin) => colors.get(pin)!, drawn)
  return sharp(png)
    .composite([{ input: Buffer.from(svg), top: 0, left: 0 }])
    .png()
    .toBuffer()
}

/**
 * An uploaded image as a PNG, the way up the app displays it, at that size: the pixels a layer on
 * it is drawn over. A photo's rotation flag is applied to the pixels and dropped, and so is every
 * other record in the file, such as its EXIF data. The flag of a WebP is only dropped: Chromium
 * does not apply it, so the layer was drawn on the stored pixels. Of an animation it is the first
 * picture. Throws for a file the drawing library cannot read.
 */
export async function uprightPng(
  image: Buffer
): Promise<{ png: Buffer; width: number; height: number }> {
  const { format } = await sharp(image).metadata()
  const upright = format === 'webp' ? sharp(image) : sharp(image).autoOrient()
  const { data, info } = await upright.png().toBuffer({ resolveWithObject: true })
  return { png: data, width: info.width, height: info.height }
}
