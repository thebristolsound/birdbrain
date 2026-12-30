import { createHash } from 'crypto'
import { createServer } from 'http'
import type { AddressInfo } from 'net'
import { mkdtemp, readdir, readFile, rm, stat, truncate, unlink, writeFile } from 'fs/promises'
import { tmpdir } from 'os'
import { join } from 'path'
import { crc32, deflateSync } from 'zlib'
import type { ElectronApplication, Page } from '@playwright/test'
import type { BirdbrainAPI } from '@shared/birdbrainApi'
import { test, expect } from './fixtures/electronApp'
import { createCase } from './fixtures/seed'
import { makeExif, PHOTO, TAG } from '../tests/helpers/makeExif'

// An image Exhibit on the Data screen (#2551): real files, read and decoded by the built app.

// 8 by 6 pixels each, from one picture through sharp. The BMP is uncompressed.
const IMAGES = {
  jpeg:
    '/9j/2wBDABALDA4MChAODQ4SERATGCgaGBYWGDEjJR0oOjM9PDkzODdASFxOQERXRTc4UG1RV19iZ2hn' +
    'Pk1xeXBkeFxlZ2P/2wBDARESEhgVGC8aGi9jQjhCY2NjY2NjY2NjY2NjY2NjY2NjY2NjY2NjY2NjY2Nj' +
    'Y2NjY2NjY2NjY2NjY2NjY2NjY2P/wAARCAAGAAgDASIAAhEBAxEB/8QAFQABAQAAAAAAAAAAAAAAAAAA' +
    'AAT/xAAZEAEAAgMAAAAAAAAAAAAAAAAAAwUGITL/xAAVAQEBAAAAAAAAAAAAAAAAAAABA//EABwRAAIA' +
    'BwAAAAAAAAAAAAAAAAADAQQFEhMiMf/aAAwDAQACEQMRAD8Aqrccg1yAg57LujT5l2CGx//Z',
  gif:
    'R0lGODlhCAAGAIUAAExpcQAAoCQAoEgAoAAyoCQyoEgyoACWoABkoCRkoGwAoADIoCSWoEhkoGwyoJAA' +
    'oAD6oCTIoEiWoGxkoJAyoLQAoCT6oEj6oGz6oEjIoPyWoNhkoPxkoLQyoNgyoPwyoNgAoPwAoGyWoJBk' +
    'oJD6oGzIoJCWoNj6oLTIoPz6oPzIoLSWoNiWoLRkoLT6oJDIoNjIoAAAAAAAAAAAAAAAAAAAAAAAAAAA' +
    'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAACH5BAUAAAAALAAAAAAIAAYAAAYswIBgoHhUQCFCweCgdDwf' +
    'RKIxGbU2nANDIjKtWJpFJFN6oWAqiOWCIblOqSAAOw==',
  webp:
    'UklGRlwAAABXRUJQVlA4IFAAAAAQAgCdASoIAAYAAUAmJbACdEyAAdXF1NdAAP72+t1av+Gyc+KW+X9Q' +
    'Yc9vKaQeW3wg/U7jybc//3/+U8HnnLf9/z94YOST/2n/3i428AAAAA==',
  tiff:
    'SUkqADwAAACAAAAKASQKCgCDwmDQuBDKCQyFQiIQIAGSHxKMRGIgBLReNROMABkR6QR+BPqSRmSwKAgA' +
    'EAAAAQMAAQAAAAgAAAABAQMAAQAAAAYAAAACAQMAAwAAABIBAAADAQMAAQAAAAUAAAAGAQMAAQAAAAIA' +
    'AAARAQQAAQAAAAgAAAASAQMAAQAAAAEAAAAVAQMAAQAAAAMAAAAWAQMAAQAAAAABAAAXAQQAAQAAADMA' +
    'AAAaAQUAAQAAAAIBAAAbAQUAAQAAAAoBAAAcAQMAAQAAAAEAAAAoAQMAAQAAAAIAAAA9AQMAAQAAAAIA' +
    'AABTAQMAAwAAABgBAAAAAAAAMzPLAAAACAAzM8sAAAAIAAgACAAIAAEAAQABAA=='
}
const decoded = (name: keyof typeof IMAGES) => Buffer.from(IMAGES[name], 'base64')

function chunk(type: string, data: Buffer): Buffer {
  const body = Buffer.concat([Buffer.from(type, 'latin1'), data])
  const out = Buffer.alloc(body.length + 8)
  out.writeUInt32BE(data.length, 0)
  body.copy(out, 4)
  out.writeUInt32BE(crc32(body), body.length + 4)
  return out
}

const SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])

// A gray PNG of any size, which compresses to almost nothing.
function png(width: number, height: number, idat?: Buffer): Buffer {
  const header = Buffer.alloc(13)
  header.writeUInt32BE(width, 0)
  header.writeUInt32BE(height, 4)
  header[8] = 8
  const rows = Buffer.alloc((width + 1) * height, 0x80)
  for (let y = 0; y < height; y += 1) rows[y * (width + 1)] = 0
  return Buffer.concat([
    SIGNATURE,
    chunk('IHDR', header),
    chunk('IDAT', idat ?? deflateSync(rows)),
    chunk('IEND', Buffer.alloc(0))
  ])
}

function bmp(width: number, height: number): Buffer {
  const row = Math.ceil((width * 3) / 4) * 4
  const out = Buffer.alloc(54 + row * height, 0x80)
  out.fill(0, 0, 54)
  out.write('BM', 0, 'latin1')
  out.writeUInt32LE(out.length, 2)
  out.writeUInt32LE(54, 10)
  out.writeUInt32LE(40, 14)
  out.writeInt32LE(width, 18)
  out.writeInt32LE(height, 22)
  out.writeUInt16LE(1, 26)
  out.writeUInt16LE(24, 28)
  return out
}

type Win = { birdbrain: BirdbrainAPI }

const tabs = (page: Page) => page.getByTestId('artifact-tabs')
const notice = (page: Page) => page.getByTestId('image-tab-notice')
const row = (page: Page, name: string) =>
  page.locator('[data-testid^="artifact-row-"]').filter({ hasText: name })

async function openNode(page: Page, key: string): Promise<void> {
  await page.getByTestId(`data-tree-node-${key}`).locator('button').last().click()
}

async function showRow(page: Page, name: string): Promise<void> {
  // The name, because a pooled row's middle can be its Discard button.
  await row(page, name).getByText(name, { exact: true }).click()
  await expect(tabs(page)).toContainText(name)
  await tabs(page).getByRole('tab', { name: 'Image' }).click()
}

/** Reads the picture as the app drew it: shown, and at which place and size. */
async function picture(page: Page, name: string) {
  const img = page.getByRole('img', { name, exact: true })
  await expect(img).toBeVisible()
  await expect(page.getByTestId('image-tab-scale')).toBeVisible()
  const box = (await img.boundingBox())!
  const room = (await page.getByTestId('image-tab-surface').boundingBox())!
  return { box, room }
}

test.describe('Image Exhibit', () => {
  let dir: string

  test.beforeEach(async ({ page }) => {
    // Wide enough for a pooled row to show its name beside its buttons.
    await page.setViewportSize({ width: 1400, height: 900 })
    dir = await mkdtemp(join(tmpdir(), 'birdbrain-image-e2e-'))
  })
  test.afterEach(async () => {
    await rm(dir, { recursive: true, force: true })
  })

  async function upload(
    app: ElectronApplication,
    page: Page,
    files: Record<string, Buffer>
  ): Promise<void> {
    const paths: string[] = []
    for (const [name, bytes] of Object.entries(files)) {
      paths.push(join(dir, name))
      await writeFile(join(dir, name), bytes)
    }
    await app.evaluate(({ dialog }, filePaths) => {
      dialog.showOpenDialog = () => Promise.resolve({ canceled: false, filePaths })
    }, paths)
    await page.getByRole('button', { name: 'Data', exact: true }).click()
    await openNode(page, 'staging')
    await page.getByTestId('staging-upload').click()
    for (const name of Object.keys(files)) await expect(row(page, name)).toBeVisible()
  }

  async function commitAll(page: Page, names: string[]): Promise<void> {
    for (const name of names) {
      await row(page, name).locator('[data-testid^="staging-commit-"]').click()
      await expect(row(page, name)).toHaveCount(0)
    }
  }

  /** The Case's own directory: every file in it, with its digest and modified time. */
  async function caseFiles(page: Page, caseId: string) {
    const { storage } = await page.evaluate(() =>
      (window as unknown as Win).birdbrain.diagnostics.get()
    )
    const entries = await readdir(join(storage.storageRoot, caseId), {
      recursive: true,
      withFileTypes: true
    })
    const files = entries.filter((entry) => entry.isFile())
    return Promise.all(
      files.map(async ({ parentPath, name }) => {
        const path = join(parentPath, name)
        const digest = createHash('sha256')
          .update(await readFile(path))
          .digest('hex')
        return { path, name, digest, modified: (await stat(path)).mtimeMs }
      })
    )
  }

  test('shows each format the app displays, fitted, and says which it does not', async ({
    electronApp,
    page
  }) => {
    test.setTimeout(90000)
    await createCase(page, 'Image Exhibit E2E')
    const files = {
      'wide.png': png(3000, 900),
      'tall.png': png(700, 2800),
      'photo.jpg': decoded('jpeg'),
      'loop.gif': decoded('gif'),
      'saved.webp': decoded('webp'),
      'paint.bmp': bmp(8, 6),
      'scan.tif': decoded('tiff')
    }
    const names = Object.keys(files)
    await upload(electronApp, page, files)

    // A pooled image shows before it is committed.
    await showRow(page, 'photo.jpg')
    await expect(page.getByTestId('artifact-tabs-subtitle')).toContainText('staging')
    await picture(page, 'photo.jpg')

    await commitAll(page, names)
    await openNode(page, 'kind:image')

    for (const name of names.filter((n) => n !== 'scan.tif')) {
      await showRow(page, name)
      const { box, room } = await picture(page, name)
      // Inside the viewer on every side, in its middle, and its own shape.
      expect(box.x).toBeGreaterThanOrEqual(room.x - 0.5)
      expect(box.y).toBeGreaterThanOrEqual(room.y - 0.5)
      expect(box.width).toBeLessThanOrEqual(room.width + 0.5)
      expect(box.height).toBeLessThanOrEqual(room.height + 0.5)
      expect(Math.abs(box.x + box.width / 2 - (room.x + room.width / 2))).toBeLessThan(1)
      expect(Math.abs(box.y + box.height / 2 - (room.y + room.height / 2))).toBeLessThan(1)
      const natural = await page
        .getByRole('img', { name, exact: true })
        .evaluate((el: HTMLImageElement) => el.naturalWidth / el.naturalHeight)
      expect(box.width / box.height).toBeCloseTo(natural, 1)
      await expect(page.getByTestId('image-tab-incomplete')).toHaveCount(0)
    }

    await showRow(page, 'scan.tif')
    await expect(notice(page)).toHaveText(
      "Birdbrain cannot display TIFF images. The file's details are in Properties."
    )
    await tabs(page).getByRole('tab', { name: 'Properties' }).click()
    await expect(page.getByTestId('properties-tab')).toContainText(
      createHash('sha256').update(files['scan.tif']).digest('hex')
    )
  })

  test('zooms and pans, and leaves the file, its digest and the manifest as they were', async ({
    electronApp,
    page
  }) => {
    test.setTimeout(60000)
    const caseId = await createCase(page, 'Image View E2E')
    // A trusted timestamp is its own manifest entry, added some time after the commit.
    await page.evaluate(() =>
      (window as unknown as Win).birdbrain.settings.update({ tsaEnabled: false })
    )
    await upload(electronApp, page, { 'tall.png': png(700, 2800) })
    await commitAll(page, ['tall.png'])
    await openNode(page, 'kind:image')
    await expect(row(page, 'tall.png')).toBeVisible()
    const before = await caseFiles(page, caseId)
    expect(before.some(({ name }) => name === 'manifest.jsonl')).toBe(true)

    await showRow(page, 'tall.png')
    const fitted = await picture(page, 'tall.png')
    const scale = page.getByTestId('image-tab-scale')
    const atFit = await scale.textContent()
    await page.getByRole('button', { name: 'Zoom in' }).click()
    const zoomed = await picture(page, 'tall.png')
    expect(zoomed.box.width).toBeCloseTo(fitted.box.width * 1.25, 0)

    const { room } = zoomed
    const middle = { x: room.x + room.width / 2, y: room.y + 40 }
    await page.mouse.move(middle.x, middle.y)
    await page.mouse.down()
    await page.mouse.move(middle.x + 120, middle.y + 30, { steps: 4 })
    await page.mouse.up()
    const dragged = await picture(page, 'tall.png')
    expect(dragged.box.x - zoomed.box.x).toBeCloseTo(120, 0)
    expect(dragged.box.y - zoomed.box.y).toBeCloseTo(30, 0)

    await page.mouse.wheel(0, 50)
    await expect
      .poll(async () => (await picture(page, 'tall.png')).box.y)
      .toBeCloseTo(dragged.box.y - 50, 0)

    await page.getByRole('button', { name: '1:1' }).click()
    await expect(scale).toHaveText('100%')
    await page.keyboard.press('0')
    await expect(scale).toHaveText(atFit!)
    expect((await picture(page, 'tall.png')).box).toEqual(fitted.box)

    expect(await caseFiles(page, caseId)).toEqual(before)
    await page.getByTestId('row-verify').click()
    await openNode(page, 'integrity-exceptions')
    await expect(page.getByTestId('bucket-verified')).toHaveText('1 matched when last checked')
  })

  // The unit tests call the EXIF reader in-process (#47). Here the app forks its process for it.
  test('states the camera, date and location of a photo, and signs a file of them at its commit', async ({
    electronApp,
    page
  }) => {
    test.setTimeout(60000)
    const caseId = await createCase(page, 'Image EXIF E2E')
    // A trusted timestamp is its own manifest entry, added some time after the commit.
    await page.evaluate(() =>
      (window as unknown as Win).birdbrain.settings.update({ tsaEnabled: false })
    )
    const block = makeExif(PHOTO)
    const plain = decoded('jpeg')
    // After the two bytes every JPEG starts with.
    const withExif = (exif: Buffer) => {
      const head = Buffer.from([0xff, 0xe1, 0, 0, ...Buffer.from('Exif\0\0', 'latin1')])
      head.writeUInt16BE(exif.length + 8, 2)
      return Buffer.concat([plain.subarray(0, 2), head, exif, plain.subarray(2)])
    }
    await upload(electronApp, page, {
      'photo.jpg': withExif(block),
      'plain.jpg': plain,
      'broken.jpg': withExif(block.subarray(0, 30)),
      'undated.jpg': withExif(makeExif({ photo: { [TAG.taken]: '0000:00:00 00:00:00' } }))
    })
    const exif = page.getByTestId('exif-data')
    const showExif = async (name: string) => {
      await showRow(page, name)
      await tabs(page).getByRole('tab', { name: 'Properties' }).click()
    }
    const stated = [
      'Acme',
      'Model One',
      '2024:05:01 10:20:30, offset +02:00',
      '51° 28′ 40.12″ N, 0° 0′ 5.31″ W (51.477811, -0.001475)'
    ]

    // A pooled image states them before it is committed.
    await showExif('photo.jpg')
    for (const text of stated) await expect(exif).toContainText(text)
    await showExif('plain.jpg')
    await expect(exif).toContainText('No EXIF data was found in this file.')
    await showExif('broken.jpg')
    await expect(exif).toContainText('could not be read')
    await showExif('undated.jpg')
    await expect(exif).toContainText('recorded, not a valid date')

    const signed = async () => {
      const files = await caseFiles(page, caseId)
      const manifest = await readFile(files.find((f) => f.name === 'manifest.jsonl')!.path, 'utf-8')
      const entries = manifest
        .split('\n')
        .filter(Boolean)
        .map((line) => JSON.parse(line) as Record<string, unknown>)
      return { files, entries: entries.filter(({ type }) => type === 'derivation') }
    }
    const toasts = page.locator('[data-sonner-toast]')
    // The toast that creating the Case raised lasts six seconds, longer than a fast machine takes here.
    await expect(toasts).toHaveCount(0, { timeout: 10000 })
    await commitAll(page, ['plain.jpg'])
    await commitAll(page, ['photo.jpg'])
    await expect.poll(async () => (await signed()).entries.length).toBe(1)
    await expect(toasts).toHaveCount(0)
    await commitAll(page, ['broken.jpg'])
    await expect(toasts).toContainText('The EXIF data of broken.jpg was not recorded')
    await expect(toasts).toContainText('The image is committed.')
    await openNode(page, 'kind:image')
    await expect(row(page, 'photo.jpg')).toBeVisible()

    const { files: before, entries } = await signed()
    expect(entries).toMatchObject([{ derivation: 'exif' }])
    const derived = before.filter(({ name }) => name.endsWith('_exif.json'))
    expect(derived.map(({ digest }) => digest)).toEqual([entries[0].outputHash])
    expect(JSON.parse(await readFile(derived[0].path, 'utf-8'))).toMatchObject({
      format: 'birdbrain-exif',
      fields: {
        Make: 'Acme',
        DateTimeOriginal: '2024:05:01 10:20:30',
        OffsetTimeOriginal: '+02:00'
      }
    })
    await showExif('photo.jpg')
    for (const text of stated) await expect(exif).toContainText(text)
    expect(await caseFiles(page, caseId)).toEqual(before)
  })

  test('shows an error for a missing, damaged, oversized or replaced file', async ({
    electronApp,
    page
  }) => {
    test.setTimeout(90000)
    const caseId = await createCase(page, 'Image Errors E2E')
    const whole = png(400, 300)
    const files = {
      'header-only.png': whole.subarray(0, 33),
      'bad-pixels.png': png(400, 300, Buffer.from('not compressed pixels')),
      'replaced.png': png(401, 300),
      'heavy.png': png(402, 300),
      // 20,000 by 20,000: 1.6 GB decoded, from a file under half a megabyte.
      'huge.png': png(20000, 20000),
      // After the first row, whose image is read as the list opens and before this file goes.
      'gone.png': whole
    }
    await upload(electronApp, page, files)
    await commitAll(page, Object.keys(files))
    await openNode(page, 'kind:image')
    await expect(row(page, 'huge.png')).toBeVisible()

    const stored = await caseFiles(page, caseId)
    const pathOf = (name: keyof typeof files) => {
      const digest = createHash('sha256').update(files[name]).digest('hex')
      return stored.find((file) => file.digest === digest)!.path
    }
    await unlink(pathOf('gone.png'))
    await writeFile(pathOf('replaced.png'), '<svg xmlns="http://www.w3.org/2000/svg"/>')
    await truncate(pathOf('heavy.png'), 100 * 1024 * 1024 + 1)

    const expected: Record<string, string> = {
      'gone.png': 'The stored file is not on disk at',
      'header-only.png': 'The stored file could not be decoded as an image.',
      'replaced.png': 'The stored file does not start as any image format Birdbrain knows.',
      'heavy.png': 'The stored file is 104,857,601 bytes, over the 104,857,600-byte limit',
      'huge.png': 'The image is 20,000 by 20,000 pixels, over the 100,000,000-pixel limit'
    }
    for (const [name, text] of Object.entries(expected)) {
      await showRow(page, name)
      await expect(notice(page)).toContainText(text)
      await tabs(page).getByRole('tab', { name: 'Properties' }).click()
      await expect(page.getByTestId('properties-tab')).toContainText('SHA-256')
    }
    // Chromium reports this one as loaded and paints nothing.
    await showRow(page, 'bad-pixels.png')
    await expect(page.getByTestId('image-tab-incomplete')).toContainText(
      'The stored file could not be decoded in full.'
    )
  })

  test('loads nothing a file refers to, and runs none of its script', async ({
    electronApp,
    page
  }) => {
    test.setTimeout(60000)
    const hits: string[] = []
    const server = createServer((request, response) => {
      hits.push(request.url ?? '')
      response.end()
    })
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
    const requested: string[] = []
    page.on('request', (request) => {
      if (/^https?:/.test(request.url())) requested.push(request.url())
    })

    try {
      const script = `<script>document.title='ran';new Image().src='${origin}/script'</script>`
      const svg = `<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink" width="40" height="30">${script}<image width="40" height="30" href="${origin}/image" xlink:href="${origin}/xlink"/></svg>`
      await createCase(page, 'Image Network E2E')
      await upload(electronApp, page, {
        // A whole picture with markup after it, and markup behind an image's first bytes.
        'trailing.png': Buffer.concat([png(400, 300), Buffer.from(script + svg)]),
        'trailing.gif': Buffer.concat([decoded('gif'), Buffer.from(script + svg)]),
        'masked.png': Buffer.concat([SIGNATURE, Buffer.from(svg)]),
        'masked.gif': Buffer.from(`GIF89a${svg}`),
        'drawing.svg': Buffer.from(svg),
        // An SVG under an image's name.
        'drawing.png': Buffer.from(svg)
      })
      requested.length = 0

      for (const name of ['trailing.png', 'trailing.gif']) {
        await showRow(page, name)
        await picture(page, name)
      }
      for (const name of ['masked.png', 'masked.gif']) {
        await showRow(page, name)
        await expect(page.getByRole('alert').first()).toBeVisible()
      }
      for (const name of ['drawing.svg', 'drawing.png']) {
        await row(page, name).getByText(name, { exact: true }).click()
        await expect(page.getByTestId('properties-tab')).toContainText('Attachment (not anchored)')
        await expect(tabs(page).getByRole('tab', { name: 'Image' })).toHaveCount(0)
      }
      await page.waitForTimeout(500)
      expect(requested).toEqual([])
      expect(hits).toEqual([])
      expect(await page.title()).not.toBe('ran')

      // The server does record a request that reaches it.
      await fetch(`${origin}/control`)
      expect(hits).toEqual(['/control'])
    } finally {
      await new Promise((resolve) => server.close(resolve))
    }
  })
})
