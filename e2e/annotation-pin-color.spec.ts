import { mkdtemp, readFile, rm } from 'fs/promises'
import { tmpdir } from 'os'
import { join } from 'path'
import type { BirdbrainAPI } from '@shared/birdbrainApi'
import type { AnnotationShape } from '@shared/types'
import { test, expect } from './fixtures/electronApp'
import { createCase, seedCapture, serverToken } from './fixtures/seed'

type Page = import('@playwright/test').Page

// #2542: a pin is a teardrop in its author's color, with its tip on the point, on screen and in
// the report. This installation's pins take the light-theme accent.
const ACCENT: [number, number, number] = [0x43, 0x46, 0xd1]
const GREY: [number, number, number] = [128, 128, 128]
const IMAGE = { width: 600, height: 400 }
// One pin in the open, one at the top edge.
const MIDDLE = { x: 300, y: 200 }
const TOP = { x: 150, y: 3 }

// Each pin's outline on screen: its tip, and the box around it, in stage pixels.
function markers(page: Page) {
  return page.evaluate(() => {
    const w = window as unknown as {
      Konva: {
        stages: Array<{
          x: () => number
          y: () => number
          scaleX: () => number
          find: (q: string) => Array<{
            fill: () => string
            getAbsoluteTransform: () => { point: (p: { x: number; y: number }) => object }
            getClientRect: (o: object) => { x: number; y: number; width: number; height: number }
          }>
        }>
      }
    }
    const stage = w.Konva.stages[w.Konva.stages.length - 1]
    const paths = stage.find('Path')
    const view = { x: stage.x(), y: stage.y(), scale: stage.scaleX() }
    const pins = []
    for (let i = 0; i < paths.length; i += 2) {
      pins.push({
        tip: paths[i].getAbsoluteTransform().point({ x: 0, y: 0 }) as { x: number; y: number },
        box: paths[i].getClientRect({ skipShadow: true, skipStroke: true }),
        border: paths[i].fill(),
        fill: paths[i + 1].fill()
      })
    }
    return { view, pins }
  })
}

test('a pin is drawn in its author color with its tip on the point, on screen and in the report', async ({
  electronApp,
  page
}) => {
  const caseId = await createCase(page, 'Pin color')
  // A grey screenshot, so the white border shows against it in the report.
  const screenshot = await page.evaluate(({ width, height }) => {
    const canvas = document.createElement('canvas')
    canvas.width = width
    canvas.height = height
    const ctx = canvas.getContext('2d')!
    ctx.fillStyle = '#808080'
    ctx.fillRect(0, 0, width, height)
    return canvas.toDataURL('image/png').split(',')[1]
  }, IMAGE)
  const captureId = await seedCapture(page, caseId, await serverToken(page), {
    slug: 'pin-color',
    title: 'Pin Color Page',
    screenshot
  })
  await page.evaluate(
    async ({ id, spots, image }) => {
      const { birdbrain } = window as unknown as { birdbrain: BirdbrainAPI }
      const shapes: AnnotationShape[] = []
      for (const { x, y } of spots) {
        const pin = await birdbrain.annotations.upsertPin({ captureId: id, body: `At ${x}, ${y}` })
        shapes.push({ kind: 'pin', id: pin.id, pinId: pin.id, x, y, number: pin.number })
      }
      await birdbrain.annotations.save({
        captureId: id,
        shapes,
        imageWidth: image.width,
        imageHeight: image.height
      })
    },
    { id: captureId, spots: [MIDDLE, TOP], image: IMAGE }
  )
  await page.evaluate((id) => {
    window.location.hash = `/cases/${id}/captures`
  }, caseId)
  await page.getByTestId('capture-item').filter({ hasText: 'Pin Color Page' }).first().click()
  const stage = page.locator('.konvajs-content').first()
  await expect(stage).toBeVisible({ timeout: 10000 })
  await expect.poll(async () => (await markers(page)).pins.length).toBe(2)

  const check = async () => {
    const { view, pins } = await markers(page)
    const [middle, top] = pins
    for (const pin of pins) {
      expect([pin.border, pin.fill]).toEqual(['#ffffff', '#4346d1'])
      expect(pin.box.width).toBeCloseTo(26, 0)
    }
    // The tip on the point at this zoom, and the outline standing above it at full size.
    expect(middle.tip.x).toBeCloseTo(view.x + MIDDLE.x * view.scale, 1)
    expect(middle.tip.y).toBeCloseTo(view.y + MIDDLE.y * view.scale, 1)
    expect(middle.box.height).toBeCloseTo(31.4, 0)
    expect(middle.box.y + middle.box.height).toBeCloseTo(middle.tip.y, 1)
    // The pin at the top edge hangs below its point, so none of it is above the image.
    expect(top.tip.y).toBeCloseTo(view.y + TOP.y * view.scale, 1)
    expect(top.box.y).toBeGreaterThanOrEqual(view.y - 0.05)
    return view.scale
  }
  const fitted = await check()

  // Zoom in on the stage: the marker keeps its size and its tip follows the point.
  const box = await stage.boundingBox()
  if (!box) throw new Error('Konva stage has no bounding box')
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2)
  await page.keyboard.down('Control')
  await page.mouse.wheel(0, -300)
  await page.keyboard.up('Control')
  await expect.poll(async () => (await markers(page)).view.scale).toBeGreaterThan(fitted)
  await check()

  // The report draws the same marker into the image.
  const dir = await mkdtemp(join(tmpdir(), 'birdbrain-pin-color-'))
  try {
    const path = join(dir, 'pins.zip')
    await electronApp.evaluate(({ dialog }, filePath) => {
      dialog.showSaveDialog = () => Promise.resolve({ canceled: false, filePath })
    }, path)
    await page.getByTestId('topbar-case-name').click()
    await page.getByRole('menuitem', { name: 'Export…', exact: true }).click()
    await page.getByTestId('export-submit').click()
    await expect(page.getByText(`· ${path}`)).toBeVisible({ timeout: 15000 })

    // The package stores its files uncompressed, so report.html reads as it was written.
    const written = (await readFile(path)).toString('latin1')
    const png = written.match(/class="plate-frame"><img src="data:image\/png;base64,([^"]+)"/)?.[1]
    if (!png) throw new Error('the report holds no screenshot')
    const probe = {
      // Inside the fill, beside the number, and on the line from the tip.
      middleFill: [MIDDLE.x - 7, MIDDLE.y - 18],
      middleStem: [MIDDLE.x, MIDDLE.y - 8],
      // Past the tip, and past the top of the marker.
      belowTip: [MIDDLE.x, MIDDLE.y + 2],
      aboveHead: [MIDDLE.x, MIDDLE.y - 34],
      // The top pin hangs below its point, and ends above 36 px down.
      topFill: [TOP.x - 7, TOP.y + 18],
      belowTop: [TOP.x, TOP.y + 36]
    }
    const read = await page.evaluate(
      async ({ data, points }) => {
        const img = new Image()
        img.src = `data:image/png;base64,${data}`
        await img.decode()
        const canvas = document.createElement('canvas')
        canvas.width = img.width
        canvas.height = img.height
        const ctx = canvas.getContext('2d')!
        ctx.drawImage(img, 0, 0)
        const out: Record<string, number[]> = {}
        for (const [name, [x, y]] of Object.entries(points)) {
          out[name] = Array.from(ctx.getImageData(x, y, 1, 1).data.slice(0, 3))
        }
        return { size: [img.width, img.height], out }
      },
      { data: png, points: probe }
    )
    expect(read.size).toEqual([IMAGE.width, IMAGE.height])
    expect(read.out).toEqual({
      middleFill: ACCENT,
      middleStem: ACCENT,
      belowTip: GREY,
      aboveHead: GREY,
      topFill: ACCENT,
      belowTop: GREY
    })
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})
