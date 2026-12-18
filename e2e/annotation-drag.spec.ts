import type { BirdbrainAPI } from '@shared/birdbrainApi'
import { test, expect } from './fixtures/electronApp'
import { createCase, seedTitledCapture } from './fixtures/seed'

// The seeded screenshot is 100 x 100, smaller than the viewer, so Fit draws it
// at full size in the middle of the stage.
const IMAGE_SIZE = 100

test('a Redaction dragged up and to the left covers the whole drag', async ({ page }) => {
  const caseId = await createCase(page, 'Annotation drag E2E')
  const title = 'Annotation drag E2E Page'
  const captureId = await seedTitledCapture(page, caseId, 'https://example.com/drag', title)
  await page.evaluate((id) => {
    window.location.hash = `/cases/${id}/captures`
  }, caseId)
  await page.locator('[role="button"]', { hasText: title }).first().click()

  // The Screenshot view opens for reading; Annotate brings the tools (#2530).
  await page.getByRole('button', { name: 'Annotate', exact: true }).click({ timeout: 10000 })
  const redactTool = page.getByRole('button', { name: 'Redaction' })
  await expect(redactTool).toBeVisible()
  await page.getByRole('button', { name: 'Fit', exact: true }).click()
  await redactTool.click()

  const stage = page.locator('.konvajs-content').first()
  await expect(stage).toBeVisible()
  const box = await stage.boundingBox()
  if (!box) throw new Error('Konva stage has no bounding box')
  const left = box.x + (box.width - IMAGE_SIZE) / 2
  const top = box.y + (box.height - IMAGE_SIZE) / 2

  await page.mouse.move(left + 80, top + 70)
  await page.mouse.down()
  await page.mouse.move(left + 20, top + 30, { steps: 10 })
  await page.mouse.up()

  // Saving waits 800 ms after the last change, so poll for the stored shape.
  await expect
    .poll(
      () =>
        page.evaluate(async (id) => {
          const { birdbrain } = window as unknown as { birdbrain: BirdbrainAPI }
          const { annotations } = await birdbrain.annotations.get(id)
          return (annotations?.shapes ?? []).map((s) =>
            s.kind === 'redact' ? [s.x, s.y, s.w, s.h].map(Math.round) : s.kind
          )
        }, captureId),
      { timeout: 5000 }
    )
    .toEqual([[20, 30, 60, 40]])
})
