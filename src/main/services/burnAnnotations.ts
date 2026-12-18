import sharp from 'sharp'
import type { CaptureAnnotations } from '@shared/types'
import { renderAnnotationsSvg } from '@main/services/renderAnnotationsSvg'
import { pinColorFor } from '@shared/memberHues'

export async function burnAnnotations(
  pngBuffer: Buffer,
  annotations: CaptureAnnotations
): Promise<Buffer> {
  if (annotations.shapes.length === 0) return pngBuffer
  const svg = renderAnnotationsSvg(
    annotations.shapes,
    annotations.imageWidth,
    annotations.imageHeight,
    pinColorFor(annotations.authorHue)
  )
  return sharp(pngBuffer)
    .composite([{ input: Buffer.from(svg), top: 0, left: 0 }])
    .png()
    .toBuffer()
}
