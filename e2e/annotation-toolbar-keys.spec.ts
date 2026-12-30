import type { Page } from '@playwright/test'
import type { AnnotationShape } from '@shared/types'
import type { BirdbrainAPI } from '@shared/birdbrainApi'
import { test, expect } from './fixtures/electronApp'
import { createCase, seedTitledCapture } from './fixtures/seed'

// The toolbar and keys of the annotation overhaul (#2531, #2534, #2543, #2565), in the built app:
// where the tools sit, the color each tool keeps, and hiding the annotations.

// The seeded screenshot is 100 x 100, smaller than the viewer, so Fit draws it at full size in the
// middle of the stage.
const IMAGE_SIZE = 100

/** Seeds a Capture, opens it for reading, and returns its id. */
async function openCapture(page: Page, name: string) {
  const caseId = await createCase(page, name)
  const title = `${name} Page`
  const captureId = await seedTitledCapture(page, caseId, 'https://example.com/toolbar', title)
  await page.evaluate((id) => {
    window.location.hash = `/cases/${id}/captures`
  }, caseId)
  await page.getByTestId('capture-item').filter({ hasText: title }).first().click()
  await expect(page.locator('.konvajs-content').first()).toBeVisible({ timeout: 10000 })
  return { caseId, captureId, title }
}

/** A button of the annotation tools, wherever they sit. */
function tool(page: Page, name: string) {
  return page
    .getByRole('toolbar', { name: 'Annotation tools' })
    .getByRole('button', { name, exact: true })
}

async function startAnnotating(page: Page) {
  await page.getByTestId('annotate-button').click({ timeout: 10000 })
  await expect(page.getByRole('toolbar', { name: 'Annotation tools' })).toBeVisible()
  await page.getByRole('button', { name: 'Fit', exact: true }).click()
}

/** The hint steps aside for a toast, and the toasts that opening a Capture raises last 6 s. */
async function toastsGone(page: Page) {
  await expect(page.locator('[data-sonner-toast]')).toHaveCount(0, { timeout: 10000 })
}

/** Where the image is drawn: the middle of the stage, at full size. */
async function imageBox(page: Page) {
  const box = await page.locator('.konvajs-content').first().boundingBox()
  if (!box) throw new Error('Konva stage has no bounding box')
  return {
    stage: box,
    left: Math.floor(box.x + (box.width - IMAGE_SIZE) / 2),
    top: Math.floor(box.y + (box.height - IMAGE_SIZE) / 2)
  }
}

/**
 * How far, in CSS pixels and along the axis it is furthest, the drawn image's middle sits from the
 * stage's middle, read from the pixels of the image's layer, the stage's first canvas.
 */
async function imageOffCenter(page: Page): Promise<number> {
  const off = await page.evaluate(() => {
    const canvas = document.querySelectorAll('.konvajs-content canvas')[0] as HTMLCanvasElement
    const { width, height } = canvas
    const { data } = canvas.getContext('2d')!.getImageData(0, 0, width, height)
    let [minX, minY, maxX, maxY] = [width, height, -1, -1]
    for (let y = 0; y < height; y += 1) {
      for (let x = 0; x < width; x += 1) {
        if (data[(y * width + x) * 4 + 3] === 0) continue
        minX = Math.min(minX, x)
        maxX = Math.max(maxX, x)
        minY = Math.min(minY, y)
        maxY = Math.max(maxY, y)
      }
    }
    if (maxX < 0) throw new Error('the image layer draws nothing')
    const ratio = width / canvas.clientWidth
    return {
      x: Math.round(((minX + maxX + 1) / 2 - width / 2) / ratio),
      y: Math.round(((minY + maxY + 1) / 2 - height / 2) / ratio)
    }
  })
  // Rounding can leave 1 pixel either way, as the other position checks here allow.
  return Math.max(Math.abs(off.x), Math.abs(off.y))
}

async function drag(page: Page, from: [number, number], to: [number, number]) {
  await page.mouse.move(...from)
  await page.mouse.down()
  await page.mouse.move(...to, { steps: 8 })
  await page.mouse.up()
}

function storedShapes(page: Page, captureId: string): Promise<AnnotationShape[]> {
  return page.evaluate(async (id) => {
    const { birdbrain } = window as unknown as { birdbrain: BirdbrainAPI }
    const { annotations } = await birdbrain.annotations.get(id)
    return annotations?.shapes ?? []
  }, captureId)
}

/** Each stored shape's kind and color, in the order drawn. */
async function storedColors(page: Page, captureId: string) {
  return (await storedShapes(page, captureId)).map((s) =>
    s.kind === 'rect' || s.kind === 'arrow'
      ? `${s.kind} ${s.stroke}`
      : s.kind === 'highlight'
        ? `${s.kind} ${s.color}`
        : s.kind
  )
}

test.describe('docking the tools (#2531)', () => {
  test('docks the tools to a rail beside the image, and remembers it', async ({ page }) => {
    const { captureId } = await openCapture(page, 'Dock E2E')
    await startAnnotating(page)
    const bar = page.getByTestId('annotation-bar')
    const rail = page.getByTestId('annotation-rail')
    const hint = page.getByTestId('annotation-hint')

    // With the bar, the hint sits 74 pixels above the stage's bottom edge, once it has risen in.
    await toastsGone(page)
    const withBar = await imageBox(page)
    await expect
      .poll(async () => {
        const box = (await hint.boundingBox())!
        return Math.round(withBar.stage.y + withBar.stage.height - (box.y + box.height))
      })
      .toBe(74)

    await page.getByRole('button', { name: 'Dock tools to the side' }).click()
    await expect(bar).toHaveCount(0)
    await expect(rail).toBeVisible()
    // Let the rail finish taking its width, so the stage has its final size.
    await page.waitForTimeout(500)

    const railBox = (await rail.boundingBox())!
    expect(Math.round(railBox.width)).toBe(44)
    const docked = await imageBox(page)
    // The rail never covers the image: the stage starts where the rail ends.
    expect(docked.stage.x).toBeGreaterThanOrEqual(railBox.x + railBox.width)
    // The stage lost the rail's width, and the image is centered in what is left.
    expect(Math.round(withBar.stage.width - docked.stage.width)).toBe(44)
    await expect
      .poll(async () => {
        const box = (await hint.boundingBox())!
        return Math.round(docked.stage.y + docked.stage.height - (box.y + box.height))
      })
      .toBe(22)
    const dockedHint = (await hint.boundingBox())!
    expect(
      Math.abs(dockedHint.x + dockedHint.width / 2 - (docked.stage.x + docked.stage.width / 2))
    ).toBeLessThan(2)

    // A tool on the rail draws as it does on the bar, on the image refitted to the middle of what
    // is left: a drag 20 pixels in from the image's corner stores a shape 20 pixels in.
    await page.keyboard.press('r')
    await expect(tool(page, 'Rectangle')).toHaveAttribute('aria-pressed', 'true')
    await drag(page, [docked.left + 20, docked.top + 20], [docked.left + 80, docked.top + 80])
    await expect.poll(() => storedShapes(page, captureId), { timeout: 5000 }).toHaveLength(1)
    const [drawn] = await storedShapes(page, captureId)
    if (drawn.kind !== 'rect') throw new Error(`stored a ${drawn.kind}, not a rectangle`)
    expect(Math.abs(drawn.x - 20)).toBeLessThanOrEqual(1)
    expect(Math.abs(drawn.y - 20)).toBeLessThanOrEqual(1)

    // Leaving and starting again, and a restart, keep the rail. A view at Fit stays fitted, and so
    // centered, as Done gives the rail's width back and annotating again takes it.
    await page.getByRole('button', { name: /^Done/ }).click()
    await expect(rail).toHaveCount(0)
    await expect.poll(() => imageOffCenter(page)).toBeLessThanOrEqual(1)
    await page.keyboard.press('e')
    await expect(rail).toBeVisible()
    await expect.poll(() => imageOffCenter(page)).toBeLessThanOrEqual(1)
    await page.reload()
    await page.getByTestId('capture-item').filter({ hasText: 'Dock E2E Page' }).first().click()
    await startAnnotating(page)
    await expect(rail).toBeVisible()
    await expect(bar).toHaveCount(0)

    // The rail's last button brings the bar back.
    await page.getByRole('button', { name: 'Show tools as a bar' }).click()
    await expect(rail).toHaveCount(0)
    await expect(bar).toBeVisible()
  })
})

test.describe('a color for each tool (#2534)', () => {
  test('each tool draws in its own color, and keeps it after a restart', async ({ page }) => {
    const { captureId, title } = await openCapture(page, 'Tool colors E2E')
    await startAnnotating(page)
    const { left, top } = await imageBox(page)

    // A fresh installation: the arrow starts orange and the highlight yellow.
    await tool(page, 'Arrow').click()
    await drag(page, [left + 10, top + 10], [left + 60, top + 40])
    await tool(page, 'Highlight').click()
    await drag(page, [left + 10, top + 50], [left + 60, top + 70])

    // Blue for the rectangle changes no other tool.
    await tool(page, 'Rectangle').click()
    await tool(page, 'Color and stroke').click()
    const panel = page.getByTestId('annotation-style-panel')
    await expect(panel.getByRole('button')).toHaveText(['', '', '', '', '', '', ''])
    await panel.getByRole('button', { name: 'Blue' }).click()
    await tool(page, 'Color and stroke').click()
    await drag(page, [left + 20, top + 20], [left + 80, top + 80])

    // The rectangle just drawn stays selected; with the tool in hand, a pick is still the tool's.
    await tool(page, 'Color and stroke').click()
    await panel.getByRole('button', { name: 'Green' }).click()
    await tool(page, 'Color and stroke').click()
    await drag(page, [left + 100, top + 90], [left + 150, top + 130])
    await tool(page, 'Arrow').click()
    await drag(page, [left + 70, top + 10], [left + 90, top + 60])

    await expect
      .poll(() => storedColors(page, captureId), { timeout: 5000 })
      .toEqual([
        'arrow #f97316',
        'highlight #facc15',
        'rect #3b82f6',
        'rect #22c55e',
        'arrow #f97316'
      ])

    await page.reload()
    await page.getByTestId('capture-item').filter({ hasText: title }).first().click()
    await startAnnotating(page)
    await tool(page, 'Rectangle').click()
    await tool(page, 'Color and stroke').click()
    await expect(panel.getByRole('button', { name: 'Green' })).toHaveAttribute(
      'aria-current',
      'true'
    )
  })
})

/** How many pixels the annotations' layer draws; Konva gives each layer a canvas of its own. */
function layerInk(page: Page): Promise<number> {
  return page.evaluate(() => {
    const layer = document.querySelectorAll('.konvajs-content canvas')[1] as HTMLCanvasElement
    const { data } = layer.getContext('2d')!.getImageData(0, 0, layer.width, layer.height)
    let ink = 0
    for (let i = 3; i < data.length; i += 4) if (data[i] > 0) ink += 1
    return ink
  })
}

test.describe('hiding the annotations (#2543, #2565)', () => {
  test('Shift+A and the eye hide and show them, and nothing hidden is changed', async ({
    page
  }) => {
    const { captureId } = await openCapture(page, 'Hide E2E')
    await startAnnotating(page)
    const { left, top } = await imageBox(page)
    await tool(page, 'Rectangle').click()
    await drag(page, [left + 20, top + 20], [left + 80, top + 80])
    await expect.poll(() => storedShapes(page, captureId), { timeout: 5000 }).toHaveLength(1)
    await tool(page, 'Select').click()
    await page.mouse.click(left + 20, top + 50)
    expect(await layerInk(page)).toBeGreaterThan(0)

    // Hidden, the layer draws nothing, the drawing tools are dimmed, and no key changes the shape.
    await page.keyboard.press('Shift+A')
    await expect.poll(() => layerInk(page)).toBe(0)
    await toastsGone(page)
    await expect(page.getByTestId('annotation-hint')).toHaveText('Annotations hidden')
    await expect(tool(page, 'Rectangle')).toHaveAttribute('aria-disabled', 'true')
    await page.keyboard.press('Control+z')
    await page.keyboard.press('Delete')
    await page.keyboard.press('r')
    await expect(tool(page, 'Select')).toHaveAttribute('aria-pressed', 'true')
    await page.waitForTimeout(1200)
    expect(await storedShapes(page, captureId)).toHaveLength(1)

    await page.keyboard.press('Shift+A')
    await expect.poll(() => layerInk(page)).toBeGreaterThan(0)
    expect(await storedShapes(page, captureId)).toHaveLength(1)

    // Reading: the header's eye and Shift+A do the same, at the default window size.
    await page.getByRole('button', { name: /^Done/ }).click()
    const eye = page.getByTestId('reading-eye-button')
    await expect(eye).toHaveAccessibleName('Hide annotations')
    await eye.click()
    await expect.poll(() => layerInk(page)).toBe(0)
    await expect(eye).toHaveAccessibleName('Show annotations')
    await page.keyboard.press('Shift+A')
    await expect(eye).toHaveAccessibleName('Hide annotations')
    await expect.poll(() => layerInk(page)).toBeGreaterThan(0)
    expect(await storedShapes(page, captureId)).toHaveLength(1)
  })
})

/**
 * Every button and slider in `scope` lies wholly inside the viewer and is what a click at its middle
 * lands on, so a mouse can reach it.
 */
async function expectReachable(page: Page, scope: string) {
  const viewer = (await page.getByTestId('capture-viewer').boundingBox())!
  const controls = page.locator(`${scope} :is(button, input)`)
  const count = await controls.count()
  expect(count).toBeGreaterThan(0)
  for (let i = 0; i < count; i++) {
    const control = controls.nth(i)
    const name =
      (await control.getAttribute('aria-label')) ||
      (await control.textContent())?.trim() ||
      (await control.getAttribute('type'))
    const box = (await control.boundingBox())!
    expect.soft(box.x, `${name} starts inside the viewer`).toBeGreaterThanOrEqual(viewer.x)
    expect
      .soft(box.x + box.width, `${name} ends inside the viewer`)
      .toBeLessThanOrEqual(viewer.x + viewer.width)
    expect
      .soft(box.y + box.height, `${name} is above the viewer's bottom edge`)
      .toBeLessThanOrEqual(viewer.y + viewer.height)
    const hit = await control.evaluate(
      (el, [x, y]) => {
        const top = document.elementFromPoint(x, y)
        return top !== null && (el === top || el.contains(top))
      },
      [box.x + box.width / 2, box.y + box.height / 2]
    )
    expect.soft(hit, `a click at the middle of ${name} reaches it`).toBe(true)
  }
}

test.describe('the viewer at its minimum size (#2531)', () => {
  test('every annotation control stays in reach at a 360 pixel viewer', async ({ page }) => {
    // The window's least height, at a width that keeps the details panel open. Annotating folds the
    // Capture list, so the details panel is widened until the viewer stops at its narrowest.
    await page.setViewportSize({ width: 1140, height: 600 })
    await openCapture(page, 'Narrow E2E')
    // A toast rises over the tools for a while; this checks the tools, not the toast.
    for (const dismiss of await page.getByRole('button', { name: 'Dismiss' }).all()) {
      await dismiss.click()
    }
    await startAnnotating(page)
    const viewer = page.getByTestId('capture-viewer')
    const separator = (await page.getByRole('separator').last().boundingBox())!
    const x = separator.x + separator.width / 2
    const y = separator.y + separator.height / 2
    await drag(page, [x, y], [x - 500, y])
    await expect.poll(async () => Math.round((await viewer.boundingBox())!.width)).toBe(360)
    await page.waitForTimeout(400)

    await expectReachable(page, '[data-testid="annotating-header"]')
    await expectReachable(page, '[data-testid="annotation-bar"]')
    // The bar wraps to a second row here, and the hint stays 12 pixels above its top.
    const bar = (await page.getByTestId('annotation-bar').boundingBox())!
    expect(bar.height).toBeGreaterThan(46)
    await expect
      .poll(async () => {
        const hint = (await page.getByTestId('annotation-hint').boundingBox())!
        return Math.round(bar.y - (hint.y + hint.height))
      })
      .toBe(12)
    await tool(page, 'Color and stroke').click()
    await expectReachable(page, '[data-testid="annotation-style-panel"]')
    await tool(page, 'Color and stroke').click()

    await page.getByRole('button', { name: 'Dock tools to the side' }).click()
    await expect(page.getByTestId('annotation-rail')).toBeVisible()
    await page.waitForTimeout(500)
    await expectReachable(page, '[data-testid="annotation-rail"]')
    await tool(page, 'Color and stroke').click()
    await expectReachable(page, '[data-testid="annotation-style-panel"]')
  })
})
