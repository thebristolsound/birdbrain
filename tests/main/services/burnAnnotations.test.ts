import { describe, it, expect } from 'vitest'
import sharp from 'sharp'
import { burnAnnotations, measureLabelLines } from '@main/services/burnAnnotations'
import { LABEL_FONT_ATTRIBUTES, labelLineKey } from '@main/services/renderAnnotationsSvg'
import type { RosterHue } from '@shared/memberHues'
import type { AnnotationShape, CaptureAnnotations } from '@shared/types'
import { labelLayout, type Label } from '@shared/annotationLabel'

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
  it('keeps digit-heavy label text inside its fill in any font the report draws with', async () => {
    const labels: Label[] = [
      { kind: 'label', id: 'a', x: 10, y: 6, text: '111.111.111.111', size: 'L', color: '#ef4444' },
      {
        kind: 'label',
        id: 'b',
        x: 10,
        y: 40,
        text: '1111 1111 1111 1111',
        size: 'M',
        color: '#ef4444'
      }
    ]
    const at = await pixels(
      await burnAnnotations(await makeWhitePng(240, 70, 128), {
        captureId: 'cap',
        schemaVersion: 1,
        shapes: labels,
        imageWidth: 240,
        imageHeight: 70,
        updatedAt: '2026-12-18T00:00:00.000Z',
        updatedBy: null
      })
    )
    for (const label of labels) {
      const { w, h } = labelLayout(label)
      let ink = 0
      for (let y = label.y; y < label.y + h; y++) {
        for (let x = label.x + w; x < 240; x++) expect(at(x, y)).toEqual(GREY)
        for (let x = label.x; x < label.x + w; x++) if (at(x, y)[1] > 200) ink++
      }
      expect(ink).toBeGreaterThan(40)
    }
  })

  // The spaces hang past the box, which is no room for the text before them (#2549).
  it.each([
    { name: 'many spaces', end: ' '.repeat(40) },
    { name: 'a tab', end: '\t\t' }
  ])('keeps a nearly full line that ends in $name inside its fill', async ({ end }) => {
    const label: Label = {
      kind: 'label',
      id: 'l',
      x: 10,
      y: 6,
      text: `${'1'.repeat(13)}${end}`,
      size: 'L',
      color: '#ef4444',
      wrapWidth: 108
    }
    expect(labelLayout(label).lines).toHaveLength(1)
    const at = await pixels(
      await burnAnnotations(await makeWhitePng(400, 40, 128), {
        captureId: 'cap',
        schemaVersion: 1,
        shapes: [label],
        imageWidth: 400,
        imageHeight: 40,
        updatedAt: '2026-12-18T00:00:00.000Z',
        updatedBy: null
      })
    )
    for (let y = 0; y < 40; y++) {
      for (let x = label.x + 108; x < 400; x++) expect(at(x, y)).toEqual(GREY)
    }
  })

  // Each of these passed the schema and once stopped the export.
  it.each([
    { name: 'one line of 2,000 characters', text: 'Wi 1'.repeat(500) },
    { name: '700 different lines', text: Array.from({ length: 700 }, (_, i) => `${i}`).join('\n') },
    { name: 'one character drawn many times wider than it is reserved', text: '\uFDFD' },
    {
      name: 'an emoji sequence no font draws as one',
      text: '👩\u200D🚀\u200D🌂\u200D🚗\u200D🎈\u200D🧊'
    }
  ])('burns a label holding $name, inside its fill', async ({ text }) => {
    const label: Label = { kind: 'label', id: 'l', x: 10, y: 6, text, size: 'L', color: '#ef4444' }
    const at = await pixels(
      await burnAnnotations(await makeWhitePng(400, 40, 128), {
        captureId: 'cap',
        schemaVersion: 1,
        shapes: [label],
        imageWidth: 400,
        imageHeight: 40,
        updatedAt: '2026-12-18T00:00:00.000Z',
        updatedBy: null
      })
    )
    const right = label.x + labelLayout(label).w
    expect(at(12, 20)).toEqual([239, 68, 68])
    for (let y = 0; y < 40; y++) {
      for (let x = right; x < 400; x++) expect(at(x, y)).toEqual(GREY)
    }
  })

  it('measures a line as wide as the report draws it', async () => {
    const text = 'Illinois 1111'
    const label: Label = { kind: 'label', id: 'l', x: 0, y: 0, text, size: 'L', color: '#ef4444' }
    const width = (await measureLabelLines([label])).get(labelLineKey(16, text))!
    const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="400" height="40"><text x="0" y="20" ${LABEL_FONT_ATTRIBUTES} font-weight="600" font-size="16">${text}</text></svg>`
    const { data, info } = await sharp(Buffer.from(svg))
      .ensureAlpha()
      .raw()
      .toBuffer({ resolveWithObject: true })
    let right = 0
    for (let i = 0; i < info.width * info.height; i++) {
      if (data[i * info.channels + 3] > 0) right = Math.max(right, (i % info.width) + 1)
    }
    expect(right).toBeGreaterThan(50)
    expect(Math.abs(width - right)).toBeLessThanOrEqual(1)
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
