import type { AnnotationsBundle } from '@shared/types'
import type { BirdbrainAPI } from '@shared/birdbrainApi'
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
    await page.getByTestId('capture-item').filter({ hasText: 'Pin Notes Page' }).first().click()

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

// #2548: the search over every pin note in the Case.
test.describe('The pin note search', () => {
  // A Capture with one pin on its screenshot, written as the editor writes them.
  async function captureWithPin(page: Page, caseId: string, slug: string, note: string) {
    const captureId = await seedCapture(page, caseId, await serverToken(page), {
      slug,
      title: `Page ${slug}`,
      screenshot: await blankScreenshot(page)
    })
    const pinId = await page.evaluate(
      async ({ captureId, note }) => {
        const { annotations } = (window as unknown as { birdbrain: BirdbrainAPI }).birdbrain
        const pin = await annotations.upsertPin({ captureId, body: note })
        await annotations.save({
          captureId,
          shapes: [
            { kind: 'pin', id: `shape-${pin.id}`, x: 300, y: 200, number: 1, pinId: pin.id }
          ],
          imageWidth: 600,
          imageHeight: 400
        })
        return pin.id
      },
      { captureId, note }
    )
    return { captureId, pinId }
  }

  test('finds pins across the Case and opens one at its pin, from the keyboard', async ({
    page
  }) => {
    await page.setViewportSize({ width: 1440, height: 900 })
    const caseId = await createCase(page, 'Pin search')
    const first = await captureWithPin(page, caseId, 'first', 'Failed inspection on 9 Dec')
    const second = await captureWithPin(page, caseId, 'second', 'The Inspection notice')
    await captureWithPin(page, caseId, 'third', 'On time')
    // Another screen of the Case than Captures, read afresh: the pins were written past the app's
    // own writes, after the overview had read the notes.
    await page.evaluate((id) => {
      window.location.hash = `/cases/${id}/notes`
    }, caseId)
    await page.reload()
    await expect(page.getByTestId(`note-row-${first.pinId}`)).toBeVisible({ timeout: 10000 })

    // Ctrl+F is the Case's own search, and Ctrl+Shift+F this one alone.
    await page.keyboard.press('Control+f')
    await expect(page.getByTestId('global-search-input')).toBeFocused()
    await page.keyboard.press('Control+Shift+F')
    const dialog = page.getByRole('dialog', { name: 'Search pin notes' })
    await expect(page.getByTestId('pin-note-search-input')).toBeFocused()
    await expect(page.getByTestId('global-search-input')).not.toBeFocused()

    // 640 px wide, centered and 112 px from the top, each within a pixel, once the opening motion
    // has settled.
    const offBy = async () => {
      const box = await dialog.boundingBox()
      if (!box) return Infinity
      return Math.max(Math.abs(box.x - 400), Math.abs(box.y - 112), Math.abs(box.width - 640))
    }
    await expect.poll(offBy).toBeLessThanOrEqual(1)

    await page.keyboard.type('inspection')
    const rows = page.getByTestId('pin-note-search-row')
    await expect(rows).toHaveCount(2)
    await expect(page.getByTestId('pin-note-search-group')).toHaveCount(2)
    await expect(page.getByTestId('pin-note-search-summary')).toHaveText('2 pins in 2 Captures')
    await expect(rows.nth(0)).toHaveAttribute('data-pin-id', second.pinId)
    await page.keyboard.press('ArrowDown')
    await expect(rows.nth(1)).toHaveAttribute('aria-selected', 'true')
    await page.keyboard.press('Enter')

    await page.waitForURL(/\/captures/, { timeout: 10000 })
    await expect(dialog).toHaveCount(0)
    await expect(
      page.locator(`[data-testid="pins-tab-row"][data-pin-id="${first.pinId}"]`)
    ).toHaveAttribute('aria-current', 'true', { timeout: 10000 })
  })

  // The stored page is a guest, so its keys never reach the app's own document.
  test('opens from the keys pressed inside a stored page', async ({ electronApp, page }) => {
    const caseId = await createCase(page, 'Pin search in a page')
    await seedCapture(page, caseId, await serverToken(page), { slug: 'guest', title: 'Page guest' })
    await page.evaluate((id) => {
      window.location.hash = `/cases/${id}/captures`
    }, caseId)
    await page.getByTestId('capture-item').filter({ hasText: 'Page guest' }).first().click()
    await page.getByRole('tab', { name: 'Page' }).click()

    const pressInGuest = () =>
      electronApp.evaluate(({ webContents }) => {
        const guest = webContents.getAllWebContents().find((wc) => wc.getType() === 'webview')
        if (!guest || guest.isLoading()) return false
        guest.focus()
        guest.sendInputEvent({ type: 'keyDown', keyCode: 'F', modifiers: ['control', 'shift'] })
        guest.sendInputEvent({ type: 'keyUp', keyCode: 'F', modifiers: ['control', 'shift'] })
        return true
      })
    await expect.poll(pressInGuest, { timeout: 10000 }).toBe(true)
    await expect(page.getByTestId('pin-note-search-input')).toBeFocused({ timeout: 10000 })
  })

  test('opens from the Pins tab, and hands its text to the Case search', async ({ page }) => {
    await page.setViewportSize({ width: 1440, height: 900 })
    const caseId = await createCase(page, 'Pin search handover')
    await captureWithPin(page, caseId, 'only', 'On time')
    await page.evaluate((id) => {
      window.location.hash = `/cases/${id}/captures`
    }, caseId)
    await page.getByTestId('capture-item').filter({ hasText: 'Page only' }).first().click()
    await page.getByTestId('pins-filter').fill('tern refit')
    await page.getByTestId('pins-tab-search-case').click()

    await expect(page.getByTestId('pin-note-search-input')).toHaveValue('tern refit')
    const empty = page.getByTestId('pin-note-search-empty')
    await expect(empty).toContainText('No pin notes match “tern refit”')
    await expect(empty).toContainText('Only pin notes are searched.')
    await empty.getByRole('button', { name: /^Search the whole case/ }).click()
    await expect(page.getByTestId('global-search-input')).toHaveValue('tern refit')
    await expect(page.getByTestId('global-search-input')).toBeFocused()
    await expect(
      page.getByText("No matches in this case's capture text, links or notes")
    ).toBeVisible()
  })
})
