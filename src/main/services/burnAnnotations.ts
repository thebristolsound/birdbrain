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
export async function measureLabelLines(shapes: AnnotationShape[]): Promise<DrawnLabelWidths> {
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

export async function burnAnnotations(
  pngBuffer: Buffer,
  annotations: CaptureAnnotations
): Promise<Buffer> {
  if (annotations.shapes.length === 0) return pngBuffer
  const svg = renderAnnotationsSvg(
    annotations.shapes,
    annotations.imageWidth,
    annotations.imageHeight,
    pinColorFor(annotations.authorHue),
    await measureLabelLines(annotations.shapes)
  )
  return sharp(pngBuffer)
    .composite([{ input: Buffer.from(svg), top: 0, left: 0 }])
    .png()
    .toBuffer()
}
