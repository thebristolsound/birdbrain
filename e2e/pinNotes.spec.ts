import type { AnnotationsBundle } from '@shared/types'
import type { Page } from '@playwright/test'
import { test, expect } from './fixtures/electronApp'
import { createCase, seedCapture, serverToken } from './fixtures/seed'

// #2540: what the Operator writes on a pin is a Note in the Case, listed in Notes with a way back
// to the pin.

async function blankScreenshot(page: Page): Promise<string> {
  return page.evaluate(() => {
    const canvas = document.createElement('canvas')
    canvas.width = 600
    canvas.height = 400
    return canvas.toDataURL('image/png').split(',')[1]
  })
}

function storedPins(page: Page, captureId: string) {
  return page.evaluate(async (id) => {
    const w = window as unknown as {
      birdbrain: { annotations: { get: (captureId: string) => Promise<AnnotationsBundle> } }
    }
    const { pins } = await w.birdbrain.annotations.get(id)
    return pins.map((p) => ({ id: p.id, body: p.body, noteState: p.noteState }))
  }, captureId)
}

test.describe('A pin note', () => {
  test('is written on the pin, listed in Notes, and leads back to the pin', async ({ page }) => {
    // Wide enough to dock the details panel, where the Pins tab marks the chosen pin.
    await page.setViewportSize({ width: 1440, height: 900 })
    const caseId = await createCase(page, 'Pin notes')
    const captureId = await seedCapture(page, caseId, await serverToken(page), {
      slug: 'pin-notes',
      title: 'Pin Notes Page',
      screenshot: await blankScreenshot(page)
    })
    await page.evaluate((id) => {
      window.location.hash = `/cases/${id}/captures`
    }, caseId)
    await page.locator('[role="button"]', { hasText: 'Pin Notes Page' }).first().click()

    const viewer = page.getByTestId('capture-viewer')
    const tool = (name: string) => viewer.getByRole('button', { name, exact: true })
    await tool('Annotate').click({ timeout: 10000 })
    await tool('Pin').click()
    const box = await page.locator('.konvajs-content').first().boundingBox()
    if (!box) throw new Error('Konva stage has no bounding box')
    await page.mouse.click(box.x + box.width / 2, box.y + box.height * 0.3)

    // The note opens with the caret in it, and says where it saves.
    const field = page.getByTestId('pin-note-input')
    await expect(field).toBeFocused()
    await expect(page.getByTestId('pin-note-footer')).toHaveText('Saves as a Note in Pin notes')
    await page.keyboard.type('First line')
    await page.keyboard.press('Shift+Enter')
    await page.keyboard.type('Second line')
    await expect(page.getByTestId('pin-popover')).toHaveCount(1)
    await page.keyboard.press('Enter')
    await expect(page.getByTestId('pin-popover')).toHaveCount(0)

    // The Note and the pin's copy are written together.
    await expect
      .poll(() => storedPins(page, captureId))
      .toEqual([expect.objectContaining({ body: 'First line\nSecond line', noteState: 'note' })])
    const [{ id: pinId }] = await storedPins(page, captureId)
    await page.getByRole('button', { name: /^Done/ }).click()

    // Notes lists it by its pin and Capture, and the pin filter keeps it.
    await page.evaluate((id) => {
      window.location.hash = `/cases/${id}/notes`
    }, caseId)
    const row = page.getByTestId(`note-row-${pinId}`)
    await expect(row).toContainText('Pin 1 · Pin Notes Page')
    await page.getByRole('button', { name: 'Filter notes' }).click()
    await page.getByRole('menuitemcheckbox', { name: 'Pin notes' }).click()
    await expect(row).toBeVisible()
    await page.keyboard.press('Escape')
    await row.click()
    await expect(page.getByTestId('note-title')).toHaveText('Pin 1 · Pin Notes Page')

    // Show on screenshot opens the Capture with the pin chosen.
    await page.getByTestId('note-show-on-screenshot').click()
    await page.waitForURL(/\/captures/, { timeout: 10000 })
    await expect(
      page.locator(`[data-testid="pins-tab-row"][data-pin-id="${pinId}"]`)
    ).toHaveAttribute('aria-current', 'true', { timeout: 10000 })
  })

  test('shows the empty state when the Case has no pin notes', async ({ page }) => {
    const caseId = await createCase(page, 'No pin notes')
    await page.evaluate((id) => {
      window.location.hash = `/cases/${id}/notes`
    }, caseId)
    await page.getByRole('button', { name: 'Filter notes' }).click({ timeout: 10000 })
    await page.getByRole('menuitemcheckbox', { name: 'Pin notes' }).click()
    await expect(page.getByText('No pin notes yet')).toBeVisible()
    await expect(page.getByText('Drop a pin on a Capture to add one.')).toBeVisible()
  })
})
