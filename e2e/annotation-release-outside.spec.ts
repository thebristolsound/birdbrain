import type { Page } from '@playwright/test'
import type { BirdbrainAPI } from '@shared/birdbrainApi'
import { test, expect } from './fixtures/electronApp'
import { createCase, seedTitledCapture } from './fixtures/seed'

// Only a real browser decides which element hears a release past the stage's
// edge, so these drags run in the built app.

// The seeded screenshot is 100 x 100, smaller than the viewer, so Fit draws it
// at full size in the middle of the stage.
const IMAGE_SIZE = 100

/** Opens a seeded Capture with the Redact tool picked, and returns where its image is. */
async function openWithRedactTool(page: Page, name: string) {
  const caseId = await createCase(page, name)
  const title = `${name} Page`
  const captureId = await seedTitledCapture(page, caseId, 'https://example.com/release', title)
  await page.evaluate((id) => {
    window.location.hash = `/cases/${id}/captures`
  }, caseId)
  await page.getByTestId('capture-item').filter({ hasText: title }).first().click()

  await page.getByTestId('annotate-button').click({ timeout: 10000 })
  const redactTool = page.getByRole('button', { name: 'Redact' })
  await expect(redactTool).toBeVisible({ timeout: 10000 })
  await page.getByRole('button', { name: 'Fit', exact: true }).click()
  await redactTool.click()

  const stage = page.locator('.konvajs-content').first()
  await expect(stage).toBeVisible()
  const box = await stage.boundingBox()
  if (!box) throw new Error('Konva stage has no bounding box')
  // Down to the whole pixel a mouse event reports: an odd stage, which annotating leaves at some
  // window sizes, centers the image on half of one.
  const left = Math.floor(box.x + (box.width - IMAGE_SIZE) / 2)
  const top = Math.floor(box.y + (box.height - IMAGE_SIZE) / 2)
  return { captureId, box, left, top }
}

/** The stored Redactions, rounded to whole pixels. */
function storedRedactions(page: Page, captureId: string) {
  return page.evaluate(async (id) => {
    const { birdbrain } = window as unknown as { birdbrain: BirdbrainAPI }
    const { annotations } = await birdbrain.annotations.get(id)
    return (annotations?.shapes ?? []).map((s) =>
      s.kind === 'redact' ? [s.x, s.y, s.w, s.h].map(Math.round) : s.kind
    )
  }, captureId)
}

test('a Redaction released outside the viewer is stored as drawn', async ({ page }) => {
  const { captureId, box, left, top } = await openWithRedactTool(page, 'Annotation release E2E')

  // Past the viewer's left edge, over the Capture list.
  const outsideX = box.x - 20
  await page.mouse.move(left + 80, top + 70)
  await page.mouse.down()
  await page.mouse.move(outsideX, top + 30, { steps: 10 })
  await page.mouse.up()
  // Back over the image with no button held: the stored shape must not follow.
  await page.mouse.move(left + 50, top + 50, { steps: 5 })

  // Saving waits 800 ms after the last change, so poll for the stored shape.
  const x = outsideX - left
  await expect
    .poll(() => storedRedactions(page, captureId), { timeout: 5000 })
    .toEqual([[Math.round(x), 30, Math.round(80 - x), 40]])
})

test('a Redaction released outside the window is stored as drawn', async ({ page }) => {
  const { captureId, left, top } = await openWithRedactTool(page, 'Annotation window E2E')

  // Above the window's top edge.
  const outsideY = -40
  await page.mouse.move(left + 80, top + 70)
  await page.mouse.down()
  await page.mouse.move(left + 20, outsideY, { steps: 10 })
  await page.mouse.up()
  await page.mouse.move(left + 50, top + 50, { steps: 5 })

  const y = outsideY - top
  await expect
    .poll(() => storedRedactions(page, captureId), { timeout: 5000 })
    .toEqual([[20, Math.round(y), 60, Math.round(70 - y)]])
})
