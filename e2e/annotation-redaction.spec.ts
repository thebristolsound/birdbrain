import { mkdtemp, readFile, rm } from 'fs/promises'
import { tmpdir } from 'os'
import { join } from 'path'
import type { BirdbrainAPI } from '@shared/birdbrainApi'
import type { AnnotationShape } from '@shared/types'
import { test, expect } from './fixtures/electronApp'
import { createCase, seedCapture, serverToken } from './fixtures/seed'

type Page = import('@playwright/test').Page
type ElectronApplication = import('@playwright/test').ElectronApplication

// #2544: a Redaction is hatched and readable in the editor, and solid black over everything in
// the report, though a pin and a rectangle were made over it after it.
const IMAGE = { width: 600, height: 400 }
const REDACTION = { x: 100, y: 120, w: 300, h: 80 }
// A white strip inside the Redaction that no other mark and no text crosses.
const CLEAR_ROW = { y: 190, from: 300, to: 390 }
const INK = '#09090b'

// The Redaction's box and the marks drawn on the stage, read from Konva's tree.
function onScreen(page: Page) {
  return page.evaluate((ink) => {
    type Node = {
      className: string
      getParent: () => Node | null
      getLayer: () => Node | null
      getChildren: () => Node[]
      getAbsoluteTransform: () => { point: (p: { x: number; y: number }) => object }
      attrs: Record<string, unknown>
    }
    const w = window as unknown as {
      Konva: {
        stages: Array<{
          find: (q: string) => Node[]
          x: () => number
          y: () => number
          scaleX: () => number
        }>
      }
    }
    const stage = w.Konva.stages[w.Konva.stages.length - 1]
    const topOf = (node: Node) => {
      let top = node
      while (top.getParent() !== top.getLayer()) top = top.getParent()!
      return top.getLayer()!.getChildren().indexOf(top)
    }
    const boxes = stage.find('Rect').filter((r) => r.attrs.stroke === ink)
    const others = stage
      .find('Rect')
      .filter((r) => r.attrs.stroke === '#ef4444')
      .concat(stage.find('Text').filter((t) => t.attrs.text === '1'))
    return {
      view: { x: stage.x(), y: stage.y(), scale: stage.scaleX() },
      redactions: boxes.map((b) => ({
        hatched: b.attrs.fillPatternImage !== undefined,
        above: others.every((o) => topOf(b) > topOf(o))
      })),
      othersDrawn: others.length,
      tags: stage.find('Text').filter((t) => t.attrs.text === 'Hidden in report').length
    }
  }, INK)
}

/** The red, green and blue of each listed pixel of a PNG, decoded in the page. */
function readPixels(page: Page, png: string, points: [number, number][]) {
  return page.evaluate(
    async ({ png, points }) => {
      const img = new Image()
      img.src = png
      await img.decode()
      const canvas = document.createElement('canvas')
      canvas.width = img.width
      canvas.height = img.height
      const ctx = canvas.getContext('2d')!
      ctx.drawImage(img, 0, 0)
      const all = ctx.getImageData(0, 0, img.width, img.height).data
      return points.map(([x, y]) => {
        const i = (y * img.width + x) * 4
        return [all[i], all[i + 1], all[i + 2]]
      })
    },
    { png, points }
  )
}

/** Exports the Case and returns the screenshot report.html shows, as a PNG data URL. */
async function exportReportPng(electronApp: ElectronApplication, page: Page): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'birdbrain-redaction-'))
  try {
    const path = join(dir, 'redaction.zip')
    await electronApp.evaluate(({ dialog }, filePath) => {
      dialog.showSaveDialog = () => Promise.resolve({ canceled: false, filePath })
    }, path)
    await page.getByTestId('topbar-case-name').click()
    await page.getByRole('menuitem', { name: 'Export…', exact: true }).click()
    await page.getByTestId('export-submit').click()
    await expect(page.getByText(`· ${path}`)).toBeVisible({ timeout: 15000 })
    // The package stores its files uncompressed, so report.html reads as it was written.
    const written = (await readFile(path)).toString('latin1')
    const png = written.match(/class="plate-frame"><img src="(data:image\/png;base64,[^"]+)"/)?.[1]
    if (!png) throw new Error('the report holds no screenshot')
    return png
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}

/** The stage as drawn, and where an image pixel lands on it. */
async function stageNow(page: Page) {
  const { png, x, y, scale } = await page.evaluate(() => {
    const w = window as unknown as {
      Konva: {
        stages: Array<{
          toDataURL: (o: object) => string
          x: () => number
          y: () => number
          scaleX: () => number
        }>
      }
    }
    const stage = w.Konva.stages[w.Konva.stages.length - 1]
    return {
      png: stage.toDataURL({ pixelRatio: 1 }),
      x: stage.x(),
      y: stage.y(),
      scale: stage.scaleX()
    }
  })
  const at = (ix: number, iy: number): [number, number] => [
    Math.round(x + ix * scale),
    Math.round(y + iy * scale)
  ]
  return { png, at, x, y, scale }
}

test('a Redaction is hatched in the editor and prints black over the pin made after it', async ({
  electronApp,
  page
}) => {
  const caseId = await createCase(page, 'Redaction')
  // A white page with a line of dark body text across the Redaction.
  const screenshot = await page.evaluate(({ width, height }) => {
    const canvas = document.createElement('canvas')
    canvas.width = width
    canvas.height = height
    const ctx = canvas.getContext('2d')!
    ctx.fillStyle = '#ffffff'
    ctx.fillRect(0, 0, width, height)
    ctx.fillStyle = '#1e293b'
    ctx.font = '20px sans-serif'
    ctx.fillText('Crew told 10 Dec, notice posted 12 Dec', 110, 160)
    return canvas.toDataURL('image/png').split(',')[1]
  }, IMAGE)
  const captureId = await seedCapture(page, caseId, await serverToken(page), {
    slug: 'redaction',
    title: 'Redaction Page',
    screenshot
  })
  // The Redaction is stored first, the pin and the rectangle over it after.
  await page.evaluate(
    async ({ id, box, image }) => {
      const { birdbrain } = window as unknown as { birdbrain: BirdbrainAPI }
      const pin = await birdbrain.annotations.upsertPin({ captureId: id, body: 'Under it' })
      const shapes: AnnotationShape[] = [
        { kind: 'redact', id: 'r', mode: 'solid', ...box },
        { kind: 'pin', id: pin.id, pinId: pin.id, x: 250, y: 150, number: pin.number },
        {
          kind: 'rect',
          id: 'a',
          x: 120,
          y: 130,
          w: 60,
          h: 40,
          stroke: '#ef4444',
          strokeWidth: 4
        }
      ]
      await birdbrain.annotations.save({
        captureId: id,
        shapes,
        imageWidth: image.width,
        imageHeight: image.height
      })
    },
    { id: captureId, box: REDACTION, image: IMAGE }
  )
  await page.evaluate((id) => {
    window.location.hash = `/cases/${id}/captures`
  }, caseId)
  await page.getByTestId('capture-item').filter({ hasText: 'Redaction Page' }).first().click()
  // The Screenshot view opens for reading; Annotate brings the tools (#2530).
  await page.getByTestId('annotate-button').click({ timeout: 10000 })
  await expect(page.locator('.konvajs-content').first()).toBeVisible()

  // On screen: hatched, over the pin and the rectangle, and tagged.
  await expect
    .poll(async () => {
      const { redactions, othersDrawn, tags } = await onScreen(page)
      return { redactions, othersDrawn, tags }
    })
    .toEqual({ redactions: [{ hatched: true, above: true }], othersDrawn: 2, tags: 1 })

  // The white under the hatching shows through in two strengths, and none of it is black.
  const { view } = await onScreen(page)
  const stagePng = await page.evaluate(() => {
    const w = window as unknown as {
      Konva: { stages: Array<{ toDataURL: (o: object) => string }> }
    }
    return w.Konva.stages[w.Konva.stages.length - 1].toDataURL({ pixelRatio: 1 })
  })
  const row: [number, number][] = []
  for (let x = CLEAR_ROW.from; x < CLEAR_ROW.to; x++) {
    row.push([Math.round(view.x + x * view.scale), Math.round(view.y + CLEAR_ROW.y * view.scale)])
  }
  const levels = (await readPixels(page, stagePng, row)).map(([r]) => r)
  // White under 50% and 30% of the ink is 132 and 181.
  expect(Math.min(...levels)).toBeGreaterThan(120)
  expect(levels.some((v) => Math.abs(v - 132) <= 8)).toBe(true)
  expect(levels.some((v) => Math.abs(v - 181) <= 8)).toBe(true)

  // A Redaction dragged out with the tool is stored and tagged too.
  await page
    .getByTestId('capture-viewer')
    .getByRole('button', { name: 'Redaction', exact: true })
    .click()
  const box = await page.locator('.konvajs-content').first().boundingBox()
  if (!box) throw new Error('Konva stage has no bounding box')
  const toScreen = (x: number, y: number) => [
    box.x + view.x + x * view.scale,
    box.y + view.y + y * view.scale
  ]
  const [sx, sy] = toScreen(100, 260)
  const [ex, ey] = toScreen(300, 330)
  await page.mouse.move(sx, sy)
  await page.mouse.down()
  await page.mouse.move(ex, ey, { steps: 8 })
  await page.mouse.up()
  const storedKinds = () =>
    page.evaluate(async (id) => {
      const { birdbrain } = window as unknown as { birdbrain: BirdbrainAPI }
      const { annotations } = await birdbrain.annotations.get(id)
      return (annotations?.shapes ?? []).map((s) => s.kind)
    }, captureId)
  await expect.poll(storedKinds).toEqual(['redact', 'pin', 'rect', 'redact'])
  await expect.poll(async () => (await onScreen(page)).tags).toBe(2)

  // The report: every pixel the first Redaction covers is black, the pin's included.
  const png = await exportReportPng(electronApp, page)
  const inside: [number, number][] = []
  for (let y = REDACTION.y; y < REDACTION.y + REDACTION.h; y++) {
    for (let x = REDACTION.x; x < REDACTION.x + REDACTION.w; x++) inside.push([x, y])
  }
  const pixels = await readPixels(page, png, inside)
  const notBlack = inside.filter((_, i) => pixels[i].some((v) => v !== 0))
  expect(notBlack).toEqual([])
  // Outside it the page is untouched.
  expect(await readPixels(page, png, [[20, 20]])).toEqual([[255, 255, 255]])
})

// #2545: Preview report draws what the report prints, and a pin under a Redaction warns that the
// report hides it.
test('Preview report matches the report, and a pin under a Redaction warns', async ({
  electronApp,
  page
}) => {
  const caseId = await createCase(page, 'Preview')
  const screenshot = await page.evaluate(({ width, height }) => {
    const canvas = document.createElement('canvas')
    canvas.width = width
    canvas.height = height
    const ctx = canvas.getContext('2d')!
    ctx.fillStyle = '#ffffff'
    ctx.fillRect(0, 0, width, height)
    return canvas.toDataURL('image/png').split(',')[1]
  }, IMAGE)
  const captureId = await seedCapture(page, caseId, await serverToken(page), {
    slug: 'preview',
    title: 'Preview Page',
    screenshot
  })
  // Pin 1 is under the Redaction. Pin 2 is clear of it, with a rectangle stored after it whose
  // top edge crosses the pin's head at (480, 290): the report prints the rectangle over the pin.
  await page.evaluate(
    async ({ id, box, image }) => {
      const { birdbrain } = window as unknown as { birdbrain: BirdbrainAPI }
      const under = await birdbrain.annotations.upsertPin({ captureId: id, body: 'Under it' })
      const clear = await birdbrain.annotations.upsertPin({ captureId: id, body: 'Clear' })
      const shapes: AnnotationShape[] = [
        { kind: 'redact', id: 'r', mode: 'solid', ...box },
        { kind: 'pin', id: under.id, pinId: under.id, x: 250, y: 150, number: under.number },
        { kind: 'pin', id: clear.id, pinId: clear.id, x: 480, y: 300, number: clear.number },
        {
          kind: 'rect',
          id: 'a',
          x: 450,
          y: 290,
          w: 60,
          h: 40,
          stroke: '#ef4444',
          strokeWidth: 4
        }
      ]
      await birdbrain.annotations.save({
        captureId: id,
        shapes,
        imageWidth: image.width,
        imageHeight: image.height
      })
    },
    { id: captureId, box: REDACTION, image: IMAGE }
  )
  await page.evaluate((id) => {
    window.location.hash = `/cases/${id}/captures`
  }, caseId)
  await page.getByTestId('capture-item').filter({ hasText: 'Preview Page' }).first().click()
  await page.getByTestId('annotate-button').click({ timeout: 10000 })
  await expect(page.locator('.konvajs-content').first()).toBeVisible()

  const marks = () =>
    page.evaluate(() => {
      type Node = {
        getParent: () => Node | null
        getLayer: () => Node | null
        getChildren: () => Node[]
        attrs: Record<string, unknown>
        opacity: () => number
      }
      const w = window as unknown as { Konva: { stages: Array<{ find: (q: string) => Node[] }> } }
      const stage = w.Konva.stages[w.Konva.stages.length - 1]
      const topOf = (node: Node) => {
        let top = node
        while (top.getParent() !== top.getLayer()) top = top.getParent()!
        return top.getLayer()!.getChildren().indexOf(top)
      }
      const box = stage.find('Rect').find((r) => r.attrs.stroke === '#09090b')
      const warnings = stage.find('.pin-warning')
      return {
        warnings: warnings.length,
        warningOverRedaction: !!box && warnings.every((n) => topOf(n) > topOf(box)),
        outlined: box?.attrs.strokeEnabled !== false,
        black: stage
          .find('Rect')
          .filter((r) => r.attrs.fill === '#000000')
          .map((r) => r.opacity()),
        tags: stage.find('Text').filter((t) => t.attrs.text === 'Hidden in report').length
      }
    })

  // Editing: pin 1 carries the warning, drawn over the hatching; pin 2 is drawn over the
  // rectangle, as the editor keeps pins over the markup.
  await expect
    .poll(marks)
    .toEqual({ warnings: 1, warningOverRedaction: true, outlined: true, black: [], tags: 1 })
  const editing = await stageNow(page)
  const [[edR, edG, edB]] = await readPixels(page, editing.png, [editing.at(480, 290)])
  expect(edR > 200 && edG < 100 && edB < 100).toBe(false)

  // The warning opens the pin it is on, whose note carries the warning in full.
  const box = await page.locator('.konvajs-content').first().boundingBox()
  if (!box) throw new Error('Konva stage has no bounding box')
  const [tipX, tipY] = editing.at(250, 150)
  await page.mouse.move(box.x + tipX + 10, box.y + tipY - 28.4)
  await expect
    // On the stage's container, which holds the canvas: the native tooltip.
    .poll(() => page.locator('.konvajs-content').first().locator('..').getAttribute('title'))
    .toBe('Under a Redaction. The report hides the pin and keeps its note.')
  await page.mouse.click(box.x + tipX + 10, box.y + tipY - 28.4)
  await expect(page.getByTestId('pin-warning')).toHaveText(
    'Under a Redaction. The report hides the pin and keeps its note.'
  )
  await expect(page.getByTestId('pin-popover')).toContainText('Under it')
  await page.keyboard.press('Escape')
  await expect(page.getByTestId('pin-popover')).toHaveCount(0)

  // Preview report: solid black, no outline, tag or warning, and drawing off.
  await page.getByRole('switch', { name: 'Preview report' }).click()
  await expect
    .poll(marks)
    .toEqual({ warnings: 0, warningOverRedaction: true, outlined: false, black: [1], tags: 0 })
  await expect(page.getByRole('button', { name: 'Rectangle', exact: true })).toBeDisabled()
  const preview = await stageNow(page)
  const [previewPin2, previewPin1] = await readPixels(page, preview.png, [
    preview.at(480, 290),
    preview.at(250, 148)
  ])

  // The report prints the same: the rectangle over pin 2, and black over pin 1.
  const report = await exportReportPng(electronApp, page)
  const [reportPin2, reportPin1] = await readPixels(page, report, [
    [480, 290],
    [250, 148]
  ])
  expect(reportPin1).toEqual([0, 0, 0])
  expect(previewPin1).toEqual([0, 0, 0])
  const red = ([r, g, b]: number[]) => r > 200 && g < 100 && b < 100
  expect([red(reportPin2), red(previewPin2)]).toEqual([true, true])
})
