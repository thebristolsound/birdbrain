import { describe, it, expect } from 'vitest'
import sharp from 'sharp'
import { burnAnnotations } from '@main/services/burnAnnotations'
import type { RosterHue } from '@shared/memberHues'
import type { AnnotationShape, CaptureAnnotations } from '@shared/types'

async function makeWhitePng(width: number, height: number, level = 255): Promise<Buffer> {
  return sharp({
    create: { width, height, channels: 4, background: { r: level, g: level, b: level, alpha: 1 } }
  })
    .png()
    .toBuffer()
}

type Rgb = [number, number, number]

async function pixels(png: Buffer): Promise<(x: number, y: number) => Rgb> {
  const { data, info } = await sharp(png).raw().toBuffer({ resolveWithObject: true })
  return (x, y) => {
    const idx = (y * info.width + x) * info.channels
    return [data[idx], data[idx + 1], data[idx + 2]]
  }
}

const GREY: Rgb = [128, 128, 128]
const WHITE: Rgb = [255, 255, 255]

// A pin at 50, 60 on a 100 x 100 grey image: the head's center is at 50, 41.6.
async function burnPin(authorHue: RosterHue | undefined, number = 8) {
  const pin: AnnotationShape = { kind: 'pin', id: 'p', x: 50, y: 60, number, pinId: 'p' }
  const annotations: CaptureAnnotations = {
    captureId: 'cap-1',
    schemaVersion: 1,
    shapes: [pin],
    imageWidth: 100,
    imageHeight: 100,
    updatedAt: '2026-12-17T00:00:00.000Z',
    updatedBy: null,
    ...(authorHue === undefined ? {} : { authorHue })
  }
  return pixels(await burnAnnotations(await makeWhitePng(100, 100, 128), annotations))
}

describe('burnAnnotations', () => {
  it('burns three lines of white text on the label fill, including the wrapped line', async () => {
    const at = await pixels(
      await burnAnnotations(await makeWhitePng(100, 100), {
        captureId: 'cap',
        schemaVersion: 1,
        shapes: [
          {
            kind: 'label',
            id: 'l',
            x: 10,
            y: 10,
            text: 'WW WW\n<&"',
            size: 'M',
            color: '#18181b',
            wrapWidth: 60
          }
        ],
        imageWidth: 100,
        imageHeight: 100,
        updatedAt: '2026-12-18T00:00:00.000Z',
        updatedBy: null
      })
    )
    expect(at(14, 20)).toEqual([24, 24, 27])
    expect(at(71, 20)).toEqual(WHITE)
    for (const top of [14, 32, 50]) {
      let bright = 0
      for (let y = top; y < top + 17; y++)
        for (let x = 18; x < 57; x++) if (at(x, y)[0] > 128) bright++
      expect(bright).toBeGreaterThan(15)
    }
  })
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

  // Known answer (ADR-0004) for the pin marker #2542 approved, read from the report's pixels.
  describe('a pin', () => {
    it('is a 26 x 32 px teardrop whose tip is on its point', async () => {
      const at = await burnPin('accent')
      const drawn: [number, number][] = []
      for (let y = 0; y < 100; y++) {
        for (let x = 0; x < 100; x++) {
          if (at(x, y).some((v, i) => v !== GREY[i])) drawn.push([x, y])
        }
      }
      const xs = drawn.map(([x]) => x)
      const ys = drawn.map(([, y]) => y)
      // Columns 37 to 62 and rows 28 to 59: the tip ends at the row above y = 60.
      expect([Math.min(...xs), Math.max(...xs), Math.min(...ys), Math.max(...ys)]).toEqual([
        37, 62, 28, 59
      ])
      expect(at(50, 60)).toEqual(GREY)
    })

    it.each([
      ['accent', [0x43, 0x46, 0xd1]],
      [1, [0x02, 0x84, 0xc7]],
      [2, [0xb4, 0x53, 0x09]],
      [3, [0x04, 0x78, 0x57]],
      [4, [0xbe, 0x12, 0x3c]]
    ] as const)("takes its author's hue %s, inside a white border", async (hue, rgb) => {
      const at = await burnPin(hue)
      // Left of the number, inside the 11 px circle the color fills.
      expect(at(43, 41)).toEqual(rgb)
      // Pixel 38 spans 11 to 12 px left of the head's center: the 2 px border.
      expect(at(38, 41)).toEqual(WHITE)
    })

    it("takes this installation's accent from a layer with no hue", async () => {
      expect((await burnPin(undefined))(43, 41)).toEqual([0x43, 0x46, 0xd1])
    })

    it('centers a white number on the head', async () => {
      const at = await burnPin(1)
      const glyph: [number, number][] = []
      for (let y = 32; y < 52; y++) {
        for (let x = 40; x < 61; x++) {
          const [r, g, b] = at(x, y)
          // Brighter than the fill in every channel: the number, not the circle.
          if ((x - 50) ** 2 + (y + 0.5 - 41.6) ** 2 < 81 && r > 160 && g > 200 && b > 220) {
            glyph.push([x, y])
          }
        }
      }
      expect(glyph.length).toBeGreaterThan(0)
      const xs = glyph.map(([x]) => x)
      const ys = glyph.map(([, y]) => y)
      const middleX = (Math.min(...xs) + Math.max(...xs) + 1) / 2
      const middleY = (Math.min(...ys) + Math.max(...ys) + 1) / 2
      expect(Math.abs(middleX - 50)).toBeLessThanOrEqual(1)
      expect(Math.abs(middleY - 41.6)).toBeLessThanOrEqual(1)
    })
  })
})
