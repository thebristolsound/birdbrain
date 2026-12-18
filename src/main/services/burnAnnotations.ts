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

// Each line is drawn in its own band, from this far in, on a strip three times as wide as the
// line is in Inter: no font draws that much wider, and ink at the strip's edge fails the export.
const BAND = 48
const START = 8

/**
 * Draws every line of label text once, in the same font and engine as the report, and returns
 * how far right of its start each line puts ink. The report narrows a line wider than the box
 * was laid out for (renderAnnotationsSvg), since the rasteriser may not have Inter.
 */
export async function measureLabelLines(shapes: AnnotationShape[]): Promise<DrawnLabelWidths> {
  assertDrawable(shapes)
  const lines = new Map<string, { line: string; fontSize: number; width: number }>()
  for (const shape of shapes) {
    if (shape.kind !== 'label') continue
    const { lines: texts, widths, fontSize } = labelLayout(shape)
    texts.forEach((line, i) => {
      if (line.trim()) lines.set(labelLineKey(fontSize, line), { line, fontSize, width: widths[i] })
    })
  }
  const drawn = new Map<string, number>()
  if (lines.size === 0) return drawn
  const rows = [...lines.entries()]
  const width = Math.ceil(Math.max(...rows.map(([, row]) => row.width)) * 3) + 2 * START
  const height = rows.length * BAND
  const body = rows
    .map(
      ([, row], i) =>
        `<text x="${START}" y="${i * BAND + BAND * 0.7}" font-size="${row.fontSize}" xml:space="preserve">${labelTextXml(row.line)}</text>`
    )
    .join('')
  const svg =
    `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}">` +
    `<g ${LABEL_FONT_ATTRIBUTES} font-weight="600" fill="#000000">${body}</g></svg>`
  const { data, info } = await sharp(Buffer.from(svg))
    .ensureAlpha()
    .raw()
    .toBuffer({ resolveWithObject: true })
  rows.forEach(([key], i) => {
    let right = -1
    for (let y = i * BAND; y < (i + 1) * BAND; y++) {
      for (let x = info.width - 1; x > right; x--) {
        if (data[(y * info.width + x) * info.channels + info.channels - 1] > 0) {
          right = x
          break
        }
      }
    }
    if (right >= info.width - 1) {
      throw new Error('A label line is too wide for the report to measure.')
    }
    drawn.set(key, Math.max(0, right + 1 - START))
  })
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
