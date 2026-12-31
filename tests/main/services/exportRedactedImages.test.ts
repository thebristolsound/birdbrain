import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { readFileSync, rmSync } from 'fs'
import { dirname, join } from 'path'
import { crc32 } from 'zlib'
import sharp from 'sharp'
import type { AnnotationShape, Exhibit, ExportOptions } from '@shared/types'
import {
  findUndrawnAnnotations,
  getExportPreflight,
  UndrawnAnnotations
} from '@main/services/export'
import { getDb } from '@main/services/db/core'
import { listExhibits } from '@main/services/db/exhibitRepo'
import { recordDerivations } from '@main/services/derivationRecorder'
import { getStorageRoot } from '@main/services/storage'
import { getAnnotationsOf, saveAnnotationsOf } from '@main/services/annotations'
import { getInstallationId } from '@main/services/installationId'
import {
  annotatedCase,
  BLACK,
  pixelsOf,
  reportImages,
  WHITE,
  type AnnotatedCase
} from '../../helpers/annotatedCase'

// #1195: a Working Copy holds a redacted copy of an uploaded image that has a Redaction, and never
// the image itself or a file made from it. Most layers here are the ones a Shared Case or an
// archive leaves; the last tests save theirs as the app's editor does.

// Runs once, while the next picture is drawn.
const burn = vi.hoisted(() => ({ during: undefined as (() => void) | undefined }))
vi.mock('@main/services/burnAnnotations', async (original) => {
  const real = await original<typeof import('@main/services/burnAnnotations')>()
  return {
    ...real,
    burnAnnotations: (...args: Parameters<typeof real.burnAnnotations>) => {
      const { during } = burn
      burn.during = undefined
      during?.()
      return real.burnAnnotations(...args)
    }
  }
})

const MEMBER = 'B-member'

const box = (x: number, y: number, w: number, h: number, id = 'r'): AnnotationShape => ({
  kind: 'redact',
  id,
  x,
  y,
  w,
  h,
  mode: 'solid'
})
// Covers the red square of `picture`.
const BOX = box(20, 20, 30, 30)
const RECT: AnnotationShape = {
  kind: 'rect',
  id: 'a',
  x: 60,
  y: 60,
  w: 20,
  h: 20,
  stroke: '#22c55e',
  strokeWidth: 6
}

/** A white picture with a red square at 20,20 to 50,50: what the box is there to hide. */
const picture = (width = 100, height = 100) =>
  sharp({ create: { width, height, channels: 3, background: '#ffffff' } }).composite([
    {
      input: { create: { width: 30, height: 30, channels: 3, background: '#ff0000' } },
      left: 20,
      top: 20
    }
  ])

const isRed = ([r, g]: number[]): boolean => r > 150 && g < 100

interface MarkedExhibit {
  id: string
  path: string | null
  redactedCopy?: { redactions: number; statement: string }
  imageLeftOut?: string
  derivedFilesLeftOut?: string
  derivedFiles: Array<{ derivation: string }>
}

describe('an uploaded image with a Redaction in a Working Copy (#1195)', () => {
  let held: AnnotatedCase
  let image: Exhibit
  let bytes: Buffer

  beforeEach(async () => {
    held = await annotatedCase()
    bytes = await picture().png().toBuffer()
    image = await held.addImage('street.png', bytes)
  })

  afterEach(() => held.close())

  const workingCopy = async (options: Partial<ExportOptions> = {}) => {
    const { zip } = await held.exportZip({ exportClass: 'working-copy', ...options })
    const marker = JSON.parse(zip.get('WORKING-COPY.json')!.toString('utf-8')) as {
      exhibits: MarkedExhibit[]
      artifacts: unknown[]
      contents: { derivedFileCount: number; missingDerivedFileCount: number }
    }
    const row = (id: string) => marker.exhibits.find((exhibit) => exhibit.id === id)!
    return { zip, marker, row }
  }
  const originalPath = ({ path }: Exhibit) => path!.split(/[\\/]/).slice(1).join('/')
  const copyPath = ({ id }: Exhibit) => `images/${id}-redacted.png`
  const imagesIn = (zip: Map<string, Buffer>) =>
    [...zip.keys()].filter((name) => name.startsWith('images/'))
  const holds = (zip: Map<string, Buffer>, needle: Buffer | string) =>
    [...zip.values()].some((member) => member.includes(needle))
  /** Signs a Derived File of the image, under a name this version of the app gives none. */
  const derive = async (exhibit: Exhibit, derivation: string, content: string) => {
    const [[outcome]] = await recordDerivations(held.caseId, [
      {
        exhibitId: exhibit.id,
        contentHash: exhibit.contentHash,
        outputs: [
          {
            derivation,
            fileName: `${exhibit.id}_${derivation}.json`,
            bytes: Buffer.from(content),
            parameters: {}
          }
        ]
      }
    ])
    expect(outcome.status).toBe('recorded')
  }

  it('ships as a PNG copy with the box burned in, and the original nowhere', async () => {
    held.receiveOnImage(image.id, null, [BOX])
    const { zip, marker, row } = await workingCopy()

    expect(imagesIn(zip)).toEqual([copyPath(image)])
    expect(holds(zip, bytes)).toBe(false)
    const copy = zip.get(copyPath(image))!
    expect(await sharp(copy).metadata()).toMatchObject({ format: 'png', width: 100, height: 100 })
    const at = await pixelsOf(copy)
    expect([at(20, 20), at(35, 35), at(49, 49), at(19, 19), at(50, 50)]).toEqual([
      BLACK,
      BLACK,
      BLACK,
      WHITE,
      WHITE
    ])
    expect(row(image.id)).toMatchObject({
      path: copyPath(image),
      redactedCopy: { redactions: 1, statement: expect.stringContaining('PNG copy') }
    })
    expect(row(image.id)).not.toHaveProperty('imageLeftOut')
    expect(row(image.id)).not.toHaveProperty('derivedFilesLeftOut')
    // The original's hash would say which file it was.
    expect(JSON.stringify(marker)).not.toContain(image.contentHash)
    // The stored file and the Case are as they were.
    expect(readFileSync(join(getStorageRoot(), image.path!))).toEqual(bytes)
  })

  it('draws the Redactions alone, of every member, and counts them', async () => {
    held.share({ id: MEMBER, name: 'J. Lind' })
    held.receiveOnImage(image.id, null, [BOX, RECT])
    held.receiveOnImage(image.id, MEMBER, [box(80, 0, 10, 10, 'r2')])
    const { zip, row } = await workingCopy()
    const at = await pixelsOf(zip.get(copyPath(image))!)
    expect([at(35, 35), at(85, 5), at(60, 70)]).toEqual([BLACK, BLACK, WHITE])
    expect(row(image.id).redactedCopy?.redactions).toBe(2)
  })

  it('leaves out every Derived File of it, whatever its name, and says so', async () => {
    const other = await held.addImage('sign.png', await picture(40, 60).png().toBuffer())
    for (const exhibit of [image, other]) {
      await derive(exhibit, 'thumbnail', `small ${exhibit.id}`)
      await derive(exhibit, 'a-name-of-a-later-version', `taken at 51.5, -0.1 ${exhibit.id}`)
    }
    held.receiveOnImage(image.id, null, [BOX])
    const { zip, marker, row } = await workingCopy()

    expect(holds(zip, `small ${image.id}`)).toBe(false)
    expect(holds(zip, `taken at 51.5, -0.1 ${image.id}`)).toBe(false)
    expect(row(image.id)).toMatchObject({
      derivedFiles: [],
      derivedFilesLeftOut: expect.stringContaining('left out')
    })
    expect(marker.contents).toMatchObject({ derivedFileCount: 2, missingDerivedFileCount: 0 })
    // The image beside it has no Redaction and keeps everything.
    expect(
      row(other.id)
        .derivedFiles.map(({ derivation }) => derivation)
        .sort()
    ).toEqual(['a-name-of-a-later-version', 'thumbnail'])
    expect(row(other.id)).not.toHaveProperty('derivedFilesLeftOut')
    expect(zip.has(originalPath(other))).toBe(true)
  })

  // The entry of the file stands, and its row and its bytes are gone (#2299).
  it('says the same of a Derived File that is lost, and counts it as missing only without a Redaction', async () => {
    await derive(image, 'exif', 'the camera')
    getDb().prepare('DELETE FROM derived_files').run()
    rmSync(join(getStorageRoot(), dirname(image.path!), `${image.id}_exif.json`))
    const plain = await workingCopy()
    expect(plain.marker.contents.missingDerivedFileCount).toBe(1)

    held.receiveOnImage(image.id, null, [BOX])
    const { marker, row } = await workingCopy()
    expect(marker.contents.missingDerivedFileCount).toBe(0)
    expect(row(image.id)).toMatchObject({
      derivedFiles: [],
      derivedFilesLeftOut: expect.stringContaining('left out')
    })
  })

  it('turns a photo with a rotation flag first, and carries none of its own data', async () => {
    // Stored lying on its side: 90 x 60 pixels that every viewer shows as 60 x 90, with the red
    // square at 10,20 to 40,50 there.
    const photo = await picture(90, 60)
      .jpeg({ quality: 100, chromaSubsampling: '4:4:4' })
      .withMetadata({ orientation: 6 })
      .withExifMerge({ IFD0: { Make: 'SECRETCAM' }, IFD3: { GPSLatitudeRef: 'N' } })
      .toBuffer()
    expect(await sharp(photo).metadata()).toMatchObject({ orientation: 6, width: 90, height: 60 })
    expect(photo.includes('SECRETCAM')).toBe(true)
    const exhibit = await held.addImage('photo.jpg', photo)
    held.receiveOnImage(exhibit.id, null, [box(8, 18, 34, 34)], { width: 60, height: 90 })
    const { zip } = await workingCopy()

    const copy = zip.get(copyPath(exhibit))!
    const { width, height, orientation, exif, xmp, icc, comments } = await sharp(copy).metadata()
    expect({ width, height, orientation, exif, xmp, icc, comments }).toEqual({
      width: 60,
      height: 90
    })
    expect(holds(zip, 'SECRETCAM')).toBe(false)
    const at = await pixelsOf(copy)
    const red = Array.from({ length: 60 * 90 }, (_, i) => at(i % 60, Math.floor(i / 60)))
    expect(red.filter(isRed)).toEqual([])
    expect(at(25, 35)).toEqual(BLACK)
    expect(at(50, 80)[2]).toBeGreaterThan(240)
  })

  it.each([3, 6])('leaves a WebP with rotation flag %i as the app shows it', async (flag) => {
    // Chromium turns a JPEG or a PNG by its flag and never a WebP, so the box was drawn on the
    // stored pixels. Turned by 180 degrees the copy would have the same size and the box would
    // cover the wrong corner.
    const webp = await picture()
      .webp({ lossless: true })
      .withMetadata({ orientation: flag })
      .toBuffer()
    expect(await sharp(webp).metadata()).toMatchObject({ format: 'webp', orientation: flag })
    const exhibit = await held.addImage('photo.webp', webp)
    held.receiveOnImage(exhibit.id, null, [box(18, 18, 34, 34)], { width: 100, height: 100 })
    const { zip } = await workingCopy()

    const copy = zip.get(copyPath(exhibit))!
    expect(await sharp(copy).metadata()).not.toHaveProperty('orientation')
    const at = await pixelsOf(copy)
    const all = Array.from({ length: 100 * 100 }, (_, i) => at(i % 100, Math.floor(i / 100)))
    expect(all.filter(isRed)).toEqual([])
    expect(at(35, 35)).toEqual(BLACK)
  })

  it('carries none of the text a PNG holds', async () => {
    const text = Buffer.from('tEXtComment\0SECRETNOTE', 'latin1')
    const length = Buffer.alloc(4)
    length.writeUInt32BE(text.length - 4)
    const crc = Buffer.alloc(4)
    crc.writeUInt32BE(crc32(text))
    // After the signature and the IHDR chunk.
    const noted = Buffer.concat([bytes.subarray(0, 33), length, text, crc, bytes.subarray(33)])
    const exhibit = await held.addImage('noted.png', noted)
    held.receiveOnImage(exhibit.id, null, [BOX])
    const { zip } = await workingCopy()
    expect(zip.has(copyPath(exhibit))).toBe(true)
    expect(holds(zip, 'SECRETNOTE')).toBe(false)
  })

  it('keeps the first picture of an animated GIF', async () => {
    const frame = (background: string) =>
      sharp({ create: { width: 100, height: 100, channels: 3, background } })
        .png()
        .toBuffer()
    const gif = await sharp([await picture().png().toBuffer(), await frame('#0000ff')], {
      join: { animated: true }
    })
      .gif({ loop: 0, delay: [100, 100] })
      .toBuffer()
    expect((await sharp(gif).metadata()).pages).toBe(2)
    const exhibit = await held.addImage('clip.gif', gif)
    held.receiveOnImage(exhibit.id, null, [BOX])
    const { zip } = await workingCopy()
    const copy = zip.get(copyPath(exhibit))!
    expect(await sharp(copy).metadata()).toMatchObject({ format: 'png', width: 100, height: 100 })
    const at = await pixelsOf(copy)
    expect([at(35, 35), at(90, 90)]).toEqual([BLACK, WHITE])
  })

  it('is redacted when its Redaction arrives while another image is drawn', async () => {
    const other = await held.addImage('sign.png', await picture(60, 60).png().toBuffer())
    held.receiveOnImage(other.id, null, [BOX], { width: 60, height: 60 })
    burn.during = () => held.receiveOnImage(image.id, null, [BOX])
    const { zip } = await workingCopy()
    expect(burn.during).toBeUndefined()
    expect(imagesIn(zip).sort()).toEqual([copyPath(image), copyPath(other)].sort())
  })

  describe('when a Capture gets a Redaction after its screenshot was read', () => {
    const LATER_MEMBER = 'C-member'
    let captureId: string
    const screenshotPath = () => `screenshots/${captureId}.png`

    beforeEach(async () => {
      held.share({ id: MEMBER, name: 'J. Lind' }, { id: LATER_MEMBER, name: 'K. Moe' })
      captureId = await held.addCapture('First')
    })

    const expectHidden = async (zip: Map<string, Buffer>) => {
      const at = await pixelsOf(zip.get(screenshotPath())!)
      expect([at(35, 35), at(70, 70)]).toEqual([BLACK, WHITE])
      expect(holds(zip, held.screenshot)).toBe(false)
      expect([...zip.keys()].filter((name) => name.endsWith('.mhtml'))).toEqual([])
    }

    it('ships the screenshot with it when it comes while an image is drawn', async () => {
      held.receiveOnImage(image.id, null, [BOX])
      burn.during = () => held.receive(captureId, MEMBER, [BOX])
      const { zip } = await workingCopy()
      expect(burn.during).toBeUndefined()
      await expectHidden(zip)
      expect(imagesIn(zip)).toEqual([copyPath(image)])
    })

    it('ships the screenshot with it when it comes while another screenshot is drawn', async () => {
      const other = await held.addCapture('Second')
      for (const id of [captureId, other]) held.receive(id, MEMBER, [RECT])
      const drawn: string[] = []
      burn.during = () => {
        drawn.push('first')
        // One of the two is drawn already, whichever comes first.
        burn.during = () => {
          drawn.push('second')
          for (const id of [captureId, other]) held.receive(id, LATER_MEMBER, [BOX])
        }
      }
      const { zip } = await workingCopy()
      expect(drawn).toEqual(['first', 'second'])
      await expectHidden(zip)
      expect((await pixelsOf(zip.get(`screenshots/${other}.png`)!))(35, 35)).toEqual(BLACK)
    })

    // The package holds the original either way: the report alone shows the box.
    it('shows it in the report of an Evidence Package too', async () => {
      const other = await held.addCapture('Second')
      for (const id of [captureId, other]) held.receive(id, MEMBER, [RECT])
      burn.during = () => {
        burn.during = () => {
          for (const id of [captureId, other]) held.receive(id, LATER_MEMBER, [BOX])
        }
      }
      const { zip, verified } = await held.exportZip()
      const shown = reportImages(zip.get('report.html')!.toString('utf-8'))
      expect(shown).toHaveLength(2)
      for (const png of shown) expect((await pixelsOf(png))(35, 35)).toEqual(BLACK)
      expect(zip.get(`screenshots/${held.screenshotHash}.png`)).toEqual(held.screenshot)
      expect(verified.pass).toBe(true)
    })

    it('asks about the Capture when it cannot be drawn', async () => {
      held.receiveOnImage(image.id, null, [BOX])
      burn.during = () => held.receive(captureId, MEMBER, '{}')
      await expect(workingCopy()).rejects.toMatchObject({ captures: [{ captureId }] })
    })
  })

  describe('when a second Redaction arrives after its own copy was begun', () => {
    // A square in the corner, which the first box leaves white.
    const LATER = box(80, 80, 15, 15, 'later')

    beforeEach(() => {
      held.share({ id: MEMBER, name: 'J. Lind' })
      held.receiveOnImage(image.id, null, [BOX])
    })

    const expectBoth = async (zip: Map<string, Buffer>) => {
      const at = await pixelsOf(zip.get(copyPath(image))!)
      expect([at(35, 35), at(85, 85), at(70, 70)]).toEqual([BLACK, BLACK, WHITE])
    }

    it('is drawn again with both when it comes during its own drawing', async () => {
      burn.during = () => held.receiveOnImage(image.id, MEMBER, [LATER])
      const { zip, row } = await workingCopy()
      expect(burn.during).toBeUndefined()
      await expectBoth(zip)
      expect(row(image.id).redactedCopy?.redactions).toBe(2)
    })

    it('is drawn again with both when it comes while a later image is drawn', async () => {
      const other = await held.addImage('sign.png', await picture(60, 60).png().toBuffer())
      held.receiveOnImage(other.id, null, [BOX], { width: 60, height: 60 })
      // Nothing for the first drawing, which is of the first image.
      const drawn: string[] = []
      burn.during = () => {
        drawn.push('first')
        burn.during = () => {
          drawn.push('second')
          held.receiveOnImage(image.id, MEMBER, [LATER])
        }
      }
      const { zip, row } = await workingCopy()
      expect(drawn).toEqual(['first', 'second'])
      expect(imagesIn(zip).sort()).toEqual([copyPath(image), copyPath(other)].sort())
      await expectBoth(zip)
      expect(row(image.id).redactedCopy?.redactions).toBe(2)
      expect(row(other.id).redactedCopy?.redactions).toBe(1)
    })

    it('keeps the copy it has when its Redaction is taken off meanwhile', async () => {
      burn.during = () =>
        getDb().prepare('DELETE FROM exhibit_annotations WHERE exhibit_id = ?').run(image.id)
      const { zip, row } = await workingCopy()
      expect(burn.during).toBeUndefined()
      expect(imagesIn(zip)).toEqual([copyPath(image)])
      expect(row(image.id).redactedCopy?.redactions).toBe(1)
    })

    it('asks about the image when the second cannot be drawn', async () => {
      burn.during = () => held.receiveOnImage(image.id, MEMBER, '{}')
      await expect(workingCopy()).rejects.toMatchObject({
        captures: [{ captureId: image.id, image: true, redaction: true }]
      })
    })

    it('asks no more about an image whose Redaction can be drawn by then', async () => {
      const other = await held.addImage('sign.png', await picture(60, 60).png().toBuffer())
      const drawnOn = (width: number) => {
        getDb().prepare('DELETE FROM exhibit_annotations WHERE exhibit_id = ?').run(image.id)
        held.receiveOnImage(image.id, null, [BOX], { width, height: 100 })
      }
      drawnOn(101)
      held.receiveOnImage(other.id, null, [BOX], { width: 60, height: 60 })
      burn.during = () => drawnOn(100)
      const { zip } = await workingCopy()
      expect(burn.during).toBeUndefined()
      expect((await pixelsOf(zip.get(copyPath(image))!))(35, 35)).toEqual(BLACK)
    })
  })

  it('ships as it is, with its Derived Files, when Redactions are switched off', async () => {
    held.receiveOnImage(image.id, null, [BOX])
    await derive(image, 'exif', 'the camera')
    const { zip, row } = await workingCopy({ withoutAnnotations: ['redactions'] })
    expect(zip.get(originalPath(image))).toEqual(bytes)
    expect(row(image.id).derivedFiles).toHaveLength(1)
    expect(row(image.id)).not.toHaveProperty('redactedCopy')
  })

  it('ships as it is when no layer on it holds a Redaction', async () => {
    held.receiveOnImage(image.id, null, [RECT])
    const { zip, row } = await workingCopy()
    expect(zip.get(originalPath(image))).toEqual(bytes)
    expect(row(image.id)).not.toHaveProperty('redactedCopy')
  })

  it('is redacted with screenshots left out, and in a selection that names it', async () => {
    held.receiveOnImage(image.id, null, [BOX])
    const include = {
      captures: false,
      screenshots: false,
      auditTrail: false,
      notes: false,
      annotations: 'burned' as const
    }
    for (const options of [{ include }, { captureIds: [image.id] }]) {
      const { zip } = await workingCopy(options)
      expect(imagesIn(zip)).toEqual([copyPath(image)])
    }
  })

  it('is redacted in a Case an archive brought, whose rows the import renamed', async () => {
    held.receiveOnImage(image.id, null, [BOX])
    await held.arrive({ elsewhere: true })
    const { zip } = await workingCopy()
    // Named by the id its signed entry carries, as every other file of the export is.
    expect(imagesIn(zip)).toEqual([copyPath(image)])
    expect(holds(zip, bytes)).toBe(false)
    expect((await pixelsOf(zip.get(copyPath(image))!))(35, 35)).toEqual(BLACK)
  })

  it('leaves an Evidence Package with the original and every Derived File, which verifies', async () => {
    held.receiveOnImage(image.id, null, [BOX])
    await derive(image, 'exif', 'the camera')
    const { zip, verified } = await held.exportZip()
    expect(zip.get(originalPath(image))).toEqual(bytes)
    expect(holds(zip, 'the camera')).toBe(true)
    expect(zip.has(copyPath(image))).toBe(false)
    expect(verified.pass).toBe(true)
  })

  describe('when a Redaction cannot be drawn', () => {
    const agreed = (captureId: string) => ({ undrawnAccepted: [{ captureId, redaction: true }] })
    const stoppedAt = async () => {
      const error: unknown = await held.exportZip({ exportClass: 'working-copy' }).catch((e) => e)
      if (!(error instanceof UndrawnAnnotations)) throw error
      return error
    }
    const foundBefore = (exportClass: ExportOptions['exportClass'], over = {}) =>
      findUndrawnAnnotations(held.caseId, {
        format: 'zip',
        exportClass,
        include: {
          captures: true,
          screenshots: false,
          auditTrail: false,
          notes: false,
          annotations: 'burned'
        },
        outputPath: '',
        ...over
      })

    it('asks about a file the drawing library cannot read, then leaves the image out', async () => {
      const broken = await held.addImage('scan.bmp', Buffer.from('BM but no picture follows'))
      held.receiveOnImage(broken.id, null, [BOX])
      await derive(broken, 'exif', 'the camera')
      const error = await stoppedAt()
      expect(error.captures).toEqual([
        expect.objectContaining({
          captureId: broken.id,
          title: 'scan.bmp',
          image: true,
          redaction: true,
          reason: 'Birdbrain could not draw on the image file.'
        })
      ])
      expect(error.message).toContain('stopped at the image "scan.bmp"')

      const { zip, row } = await workingCopy(agreed(broken.id))
      expect(holds(zip, 'BM but no picture')).toBe(false)
      expect(holds(zip, 'the camera')).toBe(false)
      expect(row(broken.id)).toMatchObject({
        path: null,
        derivedFiles: [],
        imageLeftOut:
          'The image is left out, because a Redaction on it could not be drawn and the image ' +
          'would show what the Redaction hides. Birdbrain could not draw on the image file.',
        derivedFilesLeftOut: expect.any(String)
      })
      expect(row(broken.id)).not.toHaveProperty('redactedCopy')
      // The other image has no Redaction and stays.
      expect(zip.get(originalPath(image))).toEqual(bytes)
    })

    it.each([
      ['a Redaction it cannot read', [{ kind: 'redact', id: 'b', x: 1 }]],
      ['a kind that could be one', [{ kind: 'stamp', id: 'u' }]],
      ['a layer it cannot read', '{}']
    ])('asks about %s before the file is chosen, and the export agrees', async (_, shapes) => {
      held.receiveOnImage(image.id, null, shapes)
      const found = foundBefore('working-copy')
      expect(found).toEqual([
        expect.objectContaining({ captureId: image.id, image: true, redaction: true })
      ])
      expect((await stoppedAt()).captures).toEqual(found)
      expect(foundBefore('working-copy', agreed(image.id))).toEqual([])
      const { zip } = await workingCopy(agreed(image.id))
      expect(imagesIn(zip)).toEqual([])
    })

    it('asks about a member’s Redaction whose signature does not verify', async () => {
      held.share({ id: MEMBER, name: 'J. Lind' })
      held.receiveOnImage(image.id, MEMBER, [BOX])
      getDb().prepare("UPDATE exhibit_annotations SET row_signature = 'AAAA'").run()
      expect((await stoppedAt()).captures).toEqual([
        expect.objectContaining({
          captureId: image.id,
          reason: 'The signature of a Redaction by J. Lind does not verify.'
        })
      ])
    })

    it('asks when the box was drawn on an image of another size', async () => {
      held.receiveOnImage(image.id, null, [BOX], { width: 100, height: 101 })
      expect((await stoppedAt()).captures).toEqual([
        expect.objectContaining({
          reason: 'A Redaction was drawn on an image of another size, so its place is not known.'
        })
      ])
    })

    it('asks nothing for an Evidence Package or with Redactions switched off', () => {
      held.receiveOnImage(image.id, null, '{}')
      expect(foundBefore('evidence')).toEqual([])
      expect(foundBefore('working-copy', { withoutAnnotations: ['redactions'] })).toEqual([])
    })
  })

  it('holds back the Derived Files of an image whose file is gone, and asks nothing', async () => {
    held.receiveOnImage(image.id, null, [BOX])
    await derive(image, 'exif', 'the camera')
    getDb().prepare('UPDATE exhibits SET path = ? WHERE id = ?').run('gone/images/x.png', image.id)
    const { zip, row } = await workingCopy()
    expect(holds(zip, 'the camera')).toBe(false)
    expect(row(image.id)).toMatchObject({ path: null, derivedFiles: [] })
    expect(row(image.id)).not.toHaveProperty('imageLeftOut')
  })

  it('is counted for the dialog, where the export covers it', async () => {
    await held.addImage('clean.png', await picture(40, 60).png().toBuffer())
    held.receiveOnImage(image.id, null, [BOX, box(0, 0, 5, 5, 'r2'), RECT])
    const unreadable = await held.addImage('other.png', await picture(60, 60).png().toBuffer())
    held.receiveOnImage(unreadable.id, null, '{}')
    const counted = (captureIds?: string[]) => {
      const { imageRedactions, redactedImageCount, originalImagesLeftOutCount, captureCount } =
        getExportPreflight(held.caseId, captureIds).annotations
      return [imageRedactions, redactedImageCount, originalImagesLeftOutCount, captureCount]
    }
    // Both Redactions are on one image. The original of the unreadable one is left out too.
    expect(counted()).toEqual([2, 1, 2, 0])
    expect(counted([])).toEqual([0, 0, 0, 0])
    expect(listExhibits(held.caseId)).toHaveLength(3)
  })

  describe('drawn in the app', () => {
    const save = (shapes: AnnotationShape[], on: Exhibit = image, width = 100, height = 100) =>
      saveAnnotationsOf({ captureId: on.id, shapes, imageWidth: width, imageHeight: height })
    const shown = () => getAnnotationsOf(image.id, getStorageRoot()).annotations?.shapes

    it('is redacted where the box is, moved with it, and ships as it is once it is deleted', async () => {
      save([BOX, RECT])
      const first = await pixelsOf((await workingCopy()).zip.get(copyPath(image))!)
      expect([first(35, 35), first(85, 85)]).toEqual([BLACK, WHITE])

      save([box(70, 70, 20, 20), RECT])
      const moved = await pixelsOf((await workingCopy()).zip.get(copyPath(image))!)
      expect(isRed(moved(35, 35))).toBe(true)
      expect(moved(85, 85)).toEqual(BLACK)

      save([RECT])
      const { zip } = await workingCopy()
      expect(zip.get(originalPath(image))).toEqual(bytes)
      expect(zip.has(copyPath(image))).toBe(false)
    })

    it('leaves out the image where the copy cannot be drawn, once the Operator agrees', async () => {
      const scan = await held.addImage('scan.bmp', Buffer.from('BM but no picture follows'))
      save([box(1, 1, 5, 5)], scan, 8, 8)
      const undrawnAccepted = [{ captureId: scan.id, redaction: true }]
      const { zip, row } = await workingCopy({ undrawnAccepted })
      expect(holds(zip, 'BM but no picture')).toBe(false)
      expect(row(scan.id)).toMatchObject({ path: null, imageLeftOut: expect.any(String) })
    })

    // An archive a colleague exported brings the Operator's own layer back under this
    // installation's id. The Image tab opens it as theirs.
    describe('on a layer an archive brought back', () => {
      it('replaces it, so a box taken off is off in the Working Copy too', async () => {
        held.share()
        held.receiveOnImage(image.id, getInstallationId(), [BOX])
        expect(shown()).toEqual([BOX])
        save([])
        expect(shown()).toEqual([])
        const { zip } = await workingCopy()
        expect(zip.get(originalPath(image))).toEqual(bytes)
      })

      it('keeps it when the tab showed the layer of another member', async () => {
        held.share({ id: '0-member', name: 'J. Lind' })
        held.receiveOnImage(image.id, getInstallationId(), [BOX])
        held.receiveOnImage(image.id, '0-member', [RECT])
        expect(shown()).toEqual([RECT])
        save([])
        const at = await pixelsOf((await workingCopy()).zip.get(copyPath(image))!)
        expect(at(35, 35)).toEqual(BLACK)
      })
    })

    it('keeps the box of another member that this Operator took off their own layer', async () => {
      held.share({ id: MEMBER, name: 'J. Lind' })
      held.receiveOnImage(image.id, MEMBER, [BOX])
      // With no layer of their own, the tab opens the member's, and stores a copy.
      expect(shown()).toEqual([BOX])
      save([])
      const { zip, row } = await workingCopy()
      expect((await pixelsOf(zip.get(copyPath(image))!))(35, 35)).toEqual(BLACK)
      expect(row(image.id).redactedCopy?.redactions).toBe(1)
    })
  })
})
