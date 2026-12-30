import type { BirdbrainAPI } from '@shared/birdbrainApi'
import type { Page } from '@playwright/test'
import { test, expect } from './fixtures/electronApp'
import { createCase, seedTitledCapture } from './fixtures/seed'

// Stored Redactions in image pixels, once `count` of them are saved.
async function storedRedactions(page: Page, captureId: string, count: number) {
  const read = () =>
    page.evaluate(async (id) => {
      const { birdbrain } = window as unknown as { birdbrain: BirdbrainAPI }
      const { annotations } = await birdbrain.annotations.get(id)
      return (annotations?.shapes ?? []).flatMap((s) =>
        s.kind === 'redact' ? [[s.x, s.y, s.w, s.h].map(Math.round)] : []
      )
    }, captureId)
  await expect.poll(async () => (await read()).length, { timeout: 5000 }).toBe(count)
  return read()
}

// Konva reads two releases within 400 ms as a double click, which used to reset the view (#2584).
for (const gapMs of [0, 600]) {
  test(`Redactions drawn ${gapMs} ms apart land where they are aimed`, async ({ page }) => {
    const caseId = await createCase(page, `View stays ${gapMs}`)
    const title = `View stays ${gapMs} Page`
    const captureId = await seedTitledCapture(page, caseId, 'https://example.com/view', title)
    await page.evaluate((id) => {
      window.location.hash = `/cases/${id}/captures`
    }, caseId)
    await page.getByTestId('capture-item').filter({ hasText: title }).first().click()
    await page.getByTestId('annotate-button').click({ timeout: 10000 })
    await page.getByRole('button', { name: 'Redaction' }).click()

    const stage = page.locator('.konvajs-content').first()
    await expect(stage).toBeVisible()
    const box = await page.locator('.konvajs-content canvas').first().boundingBox()
    if (!box) throw new Error('Konva stage has no bounding box')

    // The 100 x 100 screenshot opens at the top left of the stage, at full size.
    for (const y of [10, 40, 70]) {
      await page.mouse.move(Math.ceil(box.x) + 20, Math.ceil(box.y) + y)
      await page.mouse.down()
      await page.mouse.move(Math.ceil(box.x) + 80, Math.ceil(box.y) + y + 20, { steps: 3 })
      await page.mouse.up()
      if (gapMs) await page.waitForTimeout(gapMs)
    }

    // Within 3 pixels: the stage starts on a fraction of a screen pixel.
    const starts = (await storedRedactions(page, captureId, 3)).map(([x, y]) => [x, y])
    const aimed = [10, 40, 70].map((y) => [20, y])
    const drift = starts.map(([x, y], i) => Math.hypot(x - aimed[i][0], y - aimed[i][1]))
    expect(Math.max(...drift), JSON.stringify(starts)).toBeLessThan(3)
  })
}

test('a double click with Select still fits the screenshot', async ({ page }) => {
  const caseId = await createCase(page, 'View fits')
  const title = 'View fits Page'
  const captureId = await seedTitledCapture(page, caseId, 'https://example.com/fit', title)
  await page.evaluate((id) => {
    window.location.hash = `/cases/${id}/captures`
  }, caseId)
  await page.getByTestId('capture-item').filter({ hasText: title }).first().click()
  await page.getByTestId('annotate-button').click({ timeout: 10000 })
  await expect(page.getByRole('button', { name: 'Redaction' })).toBeEnabled()

  const box = await page.locator('.konvajs-content').first().boundingBox()
  if (!box) throw new Error('Konva stage has no bounding box')
  const middle = { x: box.x + box.width / 2, y: box.y + box.height / 2 }
  await page.mouse.dblclick(middle.x, middle.y)

  // Fit centers the 100 x 100 screenshot, so its middle is now the middle of the stage.
  await page.getByRole('button', { name: 'Redaction' }).click()
  await page.mouse.move(middle.x - 20, middle.y - 10)
  await page.mouse.down()
  await page.mouse.move(middle.x + 20, middle.y + 10, { steps: 3 })
  await page.mouse.up()
  const [[x, y]] = await storedRedactions(page, captureId, 1)
  expect(Math.hypot(x - 30, y - 40), `${x}, ${y}`).toBeLessThan(3)
})
