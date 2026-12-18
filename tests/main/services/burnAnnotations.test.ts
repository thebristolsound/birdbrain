import { describe, it, expect } from 'vitest'
import sharp from 'sharp'
import { burnAnnotations } from '@main/services/burnAnnotations'
import type { AnnotationShape, CaptureAnnotations } from '@shared/types'

async function makeWhitePng(width: number, height: number): Promise<Buffer> {
  return sharp({
    create: { width, height, channels: 4, background: { r: 255, g: 255, b: 255, alpha: 1 } }
  })
    .png()
    .toBuffer()
}

describe('burnAnnotations', () => {
  it('returns the original PNG unchanged when there are no shapes', async () => {
    const orig = await makeWhitePng(100, 100)
    const annotations: CaptureAnnotations = {
      captureId: 'cap-1',
      schemaVersion: 1,
      shapes: [],
      imageWidth: 100,
      imageHeight: 100,
      updatedAt: new Date().toISOString(),
      updatedBy: null
    }
    const out = await burnAnnotations(orig, annotations)
    const outRaw = await sharp(out).raw().toBuffer()
    const origRaw = await sharp(orig).raw().toBuffer()
    expect(outRaw.equals(origRaw)).toBe(true)
  })

  it('burns a redact rect as solid black pixels', async () => {
    const orig = await makeWhitePng(100, 100)
    const annotations: CaptureAnnotations = {
      captureId: 'cap-1',
      schemaVersion: 1,
      shapes: [{ kind: 'redact', id: 'r', x: 20, y: 20, w: 40, h: 40, mode: 'solid' }],
      imageWidth: 100,
      imageHeight: 100,
      updatedAt: new Date().toISOString(),
      updatedBy: null
    }
    const out = await burnAnnotations(orig, annotations)
    const { data, info } = await sharp(out).raw().toBuffer({ resolveWithObject: true })
    const pixelAt = (x: number, y: number): [number, number, number] => {
      const idx = (y * info.width + x) * info.channels
      return [data[idx], data[idx + 1], data[idx + 2]]
    }
    expect(pixelAt(40, 40)).toEqual([0, 0, 0])
    expect(pixelAt(80, 80)).toEqual([255, 255, 255])
  })

  // Known answer (ADR-0004), written before #2544 against the renderer as it was: a Redaction
  // on whole pixels prints exactly those pixels black, on any image, and leaves the rest alone.
  describe('a Redaction on whole pixels', () => {
    const BACKGROUND: [number, number, number] = [200, 120, 40]

    async function burn(shapes: AnnotationShape[]) {
      const orig = await sharp({
        create: {
          width: 100,
          height: 100,
          channels: 4,
          background: { r: 200, g: 120, b: 40, alpha: 1 }
        }
      })
        .png()
        .toBuffer()
      const out = await burnAnnotations(orig, {
        captureId: 'cap-1',
        schemaVersion: 1,
        shapes,
        imageWidth: 100,
        imageHeight: 100,
        updatedAt: '2026-12-18T00:00:00.000Z',
        updatedBy: null
      })
      const { data, info } = await sharp(out).raw().toBuffer({ resolveWithObject: true })
      return (x: number, y: number): [number, number, number] => {
        const idx = (y * info.width + x) * info.channels
        return [data[idx], data[idx + 1], data[idx + 2]]
      }
    }

    /** Every pixel that is not what it should be, as "x,y". */
    function wrongPixels(
      at: (x: number, y: number) => [number, number, number],
      expected: (x: number, y: number) => [number, number, number] | null
    ): string[] {
      const wrong: string[] = []
      for (let y = 0; y < 100; y++) {
        for (let x = 0; x < 100; x++) {
          const want = expected(x, y)
          if (want && at(x, y).some((v, i) => v !== want[i])) wrong.push(`${x},${y}`)
        }
      }
      return wrong
    }

    const inside = (x: number, y: number) => x >= 20 && x < 60 && y >= 30 && y < 70
    const REDACTION: AnnotationShape = {
      kind: 'redact',
      id: 'r',
      x: 20,
      y: 30,
      w: 40,
      h: 40,
      mode: 'solid'
    }

    it('turns every pixel it covers black and leaves every other pixel as it was', async () => {
      const at = await burn([REDACTION])
      expect(wrongPixels(at, (x, y) => (inside(x, y) ? [0, 0, 0] : BACKGROUND))).toEqual([])
    })

    it('stays black where a rectangle stored before it crosses it', async () => {
      const rect: AnnotationShape = {
        kind: 'rect',
        id: 'a',
        x: 10,
        y: 40,
        w: 80,
        h: 20,
        stroke: '#ffffff',
        strokeWidth: 4
      }
      const at = await burn([rect, REDACTION])
      expect(wrongPixels(at, (x, y) => (inside(x, y) ? [0, 0, 0] : null))).toEqual([])
      // The rectangle is drawn where the Redaction does not cover it.
      expect(at(10, 50)).toEqual([255, 255, 255])
    })
  })

  // #2544, the ticket's known answer: a Redaction made first and a pin made over it second print
  // only black where the Redaction is, and so do its edge pixels.
  describe('a Redaction made before the marks over it', () => {
    async function burnOnWhite(shapes: AnnotationShape[]) {
      const out = await burnAnnotations(await makeWhitePng(100, 100), {
        captureId: 'cap-1',
        schemaVersion: 1,
        shapes,
        imageWidth: 100,
        imageHeight: 100,
        updatedAt: '2026-12-18T00:00:00.000Z',
        updatedBy: null
      })
      const { data, info } = await sharp(out).raw().toBuffer({ resolveWithObject: true })
      return (x: number, y: number): [number, number, number] => {
        const idx = (y * info.width + x) * info.channels
        return [data[idx], data[idx + 1], data[idx + 2]]
      }
    }

    /** Every pixel of the box that is not black, as "x,y". */
    function notBlack(
      at: (x: number, y: number) => [number, number, number],
      [x0, y0, x1, y1]: [number, number, number, number]
    ): string[] {
      const found: string[] = []
      for (let y = y0; y < y1; y++) {
        for (let x = x0; x < x1; x++) {
          if (at(x, y).some((v) => v !== 0)) found.push(`${x},${y}`)
        }
      }
      return found
    }

    it('prints only black where a pin made after it sits', async () => {
      const at = await burnOnWhite([
        { kind: 'redact', id: 'r', x: 20, y: 20, w: 60, h: 60, mode: 'solid' },
        { kind: 'pin', id: 'p', x: 50, y: 50, number: 3, pinId: 'pin-3' },
        { kind: 'rect', id: 'a', x: 30, y: 30, w: 30, h: 30, stroke: '#ef4444', strokeWidth: 4 }
      ])
      expect(notBlack(at, [20, 20, 80, 80])).toEqual([])
      expect(at(10, 10)).toEqual([255, 255, 255])
    })

    it('leaves no see-through pixel on an edge it only partly covers', async () => {
      const at = await burnOnWhite([
        { kind: 'redact', id: 'r', x: 20.5, y: 30.25, w: 40.25, h: 20.5, mode: 'solid' }
      ])
      expect(notBlack(at, [20, 30, 61, 51])).toEqual([])
      expect([at(19, 40), at(61, 40), at(40, 29), at(40, 51)]).toEqual([
        [255, 255, 255],
        [255, 255, 255],
        [255, 255, 255],
        [255, 255, 255]
      ])
    })

    it('prints black for a Redaction stored with a negative size', async () => {
      const at = await burnOnWhite([
        { kind: 'redact', id: 'r', x: 60, y: 60, w: -40, h: -40, mode: 'solid' }
      ])
      expect(notBlack(at, [20, 20, 60, 60])).toEqual([])
    })
  })
})
