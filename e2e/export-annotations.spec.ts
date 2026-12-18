import { existsSync } from 'fs'
import { mkdtemp, readFile, rm } from 'fs/promises'
import { tmpdir } from 'os'
import { join } from 'path'
import type { BirdbrainAPI } from '@shared/birdbrainApi'
import type { AnnotationShape } from '@shared/types'
import type { ElectronApplication, Page } from '@playwright/test'
import { test, expect } from './fixtures/electronApp'
import { createCase, SCREENSHOT_PNG_BASE64, seedCapture, serverToken } from './fixtures/seed'

// #2550: the export dialog's switches decide what the report draws, and an export that cannot
// draw an annotation asks before it writes anything.
const IMAGE = { width: 600, height: 400 }
const ON_RECTANGLE: [number, number] = [60, 60]
const IN_REDACTION: [number, number] = [400, 300]
const WHITE = [255, 255, 255]
const BLACK = [0, 0, 0]
const RED = [239, 68, 68]

let dir: string
test.beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'birdbrain-export-annotations-'))
})
test.afterEach(() => rm(dir, { recursive: true, force: true }))

const whitePage = (page: Page) =>
  page.evaluate(({ width, height }) => {
    const canvas = document.createElement('canvas')
    canvas.width = width
    canvas.height = height
    const ctx = canvas.getContext('2d')!
    ctx.fillStyle = '#ffffff'
    ctx.fillRect(0, 0, width, height)
    return canvas.toDataURL('image/png').split(',')[1]
  }, IMAGE)

/** A rectangle whose outline crosses ON_RECTANGLE, a pin, and a Redaction over IN_REDACTION. */
const annotate = (page: Page, captureId: string) =>
  page.evaluate(
    async ({ id, image }) => {
      const { birdbrain } = window as unknown as { birdbrain: BirdbrainAPI }
      const pin = await birdbrain.annotations.upsertPin({
        captureId: id,
        body: 'Timetable changed'
      })
      const shapes: AnnotationShape[] = [
        { kind: 'rect', id: 'a', x: 60, y: 40, w: 80, h: 60, stroke: '#ef4444', strokeWidth: 8 },
        { kind: 'pin', id: pin.id, pinId: pin.id, x: 250, y: 150, number: pin.number },
        { kind: 'redact', id: 'r', mode: 'solid', x: 350, y: 250, w: 100, h: 100 }
      ]
      await birdbrain.annotations.save({
        captureId: id,
        shapes,
        imageWidth: image.width,
        imageHeight: image.height
      })
    },
    { id: captureId, image: IMAGE }
  )

async function saveTo(electronApp: ElectronApplication, name: string): Promise<string> {
  const path = join(dir, name)
  await electronApp.evaluate(({ dialog }, filePath) => {
    dialog.showSaveDialog = () => Promise.resolve({ canceled: false, filePath })
  }, path)
  return path
}

async function openExport(page: Page) {
  await page.getByTestId('topbar-case-name').click()
  await page.getByRole('menuitem', { name: 'Export…', exact: true }).click()
  await expect(page.getByTestId('export-annotations')).toBeVisible()
}

/** The package stores its files uncompressed, so report.html reads as it was written. */
async function written(page: Page, path: string): Promise<string> {
  await expect(page.getByText(`· ${path}`)).toBeVisible({ timeout: 15000 })
  // The closed dialog fades out, and the next step opens another.
  await expect(page.getByTestId('export-annotations')).toHaveCount(0)
  return (await readFile(path)).toString('latin1')
}

/** The color of each point of the first image in the report, decoded in the page. */
function reportPixels(page: Page, report: string, points: [number, number][]) {
  const png = report.match(/class="plate-frame"><img src="(data:image\/png;base64,[^"]+)"/)?.[1]
  if (!png) throw new Error('the report holds no screenshot')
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
      return points.map(([x, y]) => [...ctx.getImageData(x, y, 1, 1).data].slice(0, 3))
    },
    { png, points }
  )
}

test('the export draws only the groups whose switches are on', async ({ electronApp, page }) => {
  const caseId = await createCase(page, 'Export switches')
  const captureId = await seedCapture(page, caseId, await serverToken(page), {
    slug: 'export-switches',
    title: 'Export Switches Page',
    screenshot: await whitePage(page)
  })
  await annotate(page, captureId)

  await test.step('all on', async () => {
    const path = await saveTo(electronApp, 'all.zip')
    await openExport(page)
    await expect(page.getByTestId('export-annotations').getByRole('heading')).toHaveText(
      'Annotations in the report · 1 of 1 Capture'
    )
    await expect(page.getByTestId('export-annotations-redactions')).toHaveText('1 on 1 Capture')
    await page.getByTestId('export-submit').click()
    const report = await written(page, path)
    expect(report).toContain('<table class="pins">')
    expect(await reportPixels(page, report, [ON_RECTANGLE, IN_REDACTION])).toEqual([RED, BLACK])
  })

  await test.step('rectangles and pins off', async () => {
    const path = await saveTo(electronApp, 'without.zip')
    await openExport(page)
    await page.getByRole('switch', { name: 'Rectangles and arrows' }).click()
    await page.getByRole('switch', { name: 'Pins and notes' }).click()
    await expect(page.getByRole('switch', { name: 'Redactions' })).toBeChecked()
    await page.getByTestId('export-submit').click()
    const report = await written(page, path)
    expect(report).not.toContain('<table class="pins">')
    expect(report).not.toContain('Timetable changed')
    expect(await reportPixels(page, report, [ON_RECTANGLE, IN_REDACTION])).toEqual([WHITE, BLACK])
  })

  await test.step('Redactions off, by their own switch', async () => {
    const path = await saveTo(electronApp, 'unredacted.zip')
    await openExport(page)
    await page.getByRole('switch', { name: 'Redactions' }).click()
    await page.getByTestId('export-submit').click()
    const report = await written(page, path)
    expect(await reportPixels(page, report, [ON_RECTANGLE, IN_REDACTION])).toEqual([RED, WHITE])
  })
})

test('an export that cannot draw a Redaction asks, and Cancel writes nothing', async ({
  electronApp,
  page
}) => {
  const caseId = await createCase(page, 'Export undrawn')
  // Chromium shows this picture; the drawing step refuses to decode it.
  const captureId = await seedCapture(page, caseId, await serverToken(page), {
    slug: 'export-undrawn',
    title: 'Export Undrawn Page',
    screenshot: SCREENSHOT_PNG_BASE64
  })
  await annotate(page, captureId)
  const path = await saveTo(electronApp, 'undrawn.zip')

  await openExport(page)
  await page.getByTestId('export-submit').click()
  const prompt = page.getByTestId('export-undrawn')
  await expect(prompt.getByRole('heading')).toHaveText(
    "Couldn't draw annotations on 1 Capture. Export without them?"
  )
  await expect(prompt).toContainText('Export Undrawn Page')
  await expect(page.getByTestId('export-undrawn-redactions')).toBeVisible()

  await prompt.getByRole('button', { name: 'Cancel' }).click()
  await expect(page.getByTestId('export-submit')).toBeVisible()
  expect(existsSync(path)).toBe(false)

  await page.getByTestId('export-submit').click()
  await prompt.getByRole('button', { name: 'Export without' }).click()
  const report = await written(page, path)
  expect(report).toContain('The image is left out, because a Redaction on it could not be drawn')
  expect(report).not.toContain('class="plate-frame"><img')
})
