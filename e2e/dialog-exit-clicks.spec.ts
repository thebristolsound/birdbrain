import { test, expect } from './fixtures/electronApp'
import { createCase } from './fixtures/seed'

type Page = import('@playwright/test').Page
type Locator = import('@playwright/test').Locator

// A closing dialog stays in the DOM through its exit animation, and a click on the page in that
// time must land (#2461), while a click on the page behind an open dialog must not.
//
// Every click on the page goes through page.mouse at coordinates read before the dialog opens.
// A locator click waits until nothing covers its target, so it would wait out a layer that
// swallows clicks and pass.

// Forgets the open-state click's record, so the next one is the closing click's own.
async function clearPointerdown(page: Page): Promise<void> {
  await page.evaluate(() => {
    delete document.body.dataset.dialogAtPointerdown
  })
}

async function center(locator: Locator): Promise<{ x: number; y: number }> {
  const box = await locator.boundingBox()
  if (!box) throw new Error('target has no box')
  return { x: box.x + box.width / 2, y: box.y + box.height / 2 }
}

// Counts the clicks that reach `target` in its data-clicks attribute, and records in the body's
// data-dialog-at-pointerdown whether a `dialog` element was still in the DOM at each pointerdown.
async function watchClicks(page: Page, target: Locator, dialog: string): Promise<void> {
  await target.evaluate((el) => {
    el.dataset.clicks = '0'
    el.addEventListener('click', () => {
      el.dataset.clicks = String(Number(el.dataset.clicks) + 1)
    })
  })
  await page.evaluate((selector) => {
    window.addEventListener(
      'pointerdown',
      () => {
        document.body.dataset.dialogAtPointerdown = String(!!document.querySelector(selector))
      },
      true
    )
  }, dialog)
}

test.describe('Clicks around a closing dialog', () => {
  test('a dialog built on the shared primitive blocks the page while open and not once closing', async ({
    page
  }) => {
    await page.evaluate(() => {
      window.location.hash = '/settings'
    })
    await page.getByRole('tab', { name: 'Database', exact: true }).click()
    await page.getByRole('button', { name: 'Utilities', exact: true }).click()
    // Found through its card: the open dialog has a button named Purge too.
    const purge = page
      .getByText('Permanently delete all archived cases and their captures from the database.')
      .locator('..')
      .getByRole('button', { name: 'Purge', exact: true })
    await expect(purge).toBeVisible()

    const stats = page.getByRole('button', { name: 'Stats', exact: true })
    await watchClicks(page, stats, '[role="dialog"][aria-labelledby="confirm-dialog-title"]')
    const at = await center(stats)
    const dialog = page.getByRole('dialog', { name: 'Purge Archived Cases' })

    await purge.click()
    await expect(dialog).toBeVisible()
    await page.mouse.click(at.x, at.y)
    await expect(dialog).toBeVisible()
    await expect(stats).toHaveAttribute('data-clicks', '0')
    await expect(purge).toBeVisible()

    await clearPointerdown(page)
    await page.keyboard.press('Escape')
    await page.mouse.click(at.x, at.y)
    await expect(page.locator('body')).toHaveAttribute('data-dialog-at-pointerdown', 'true')
    await expect(stats).toHaveAttribute('data-clicks', '1')
    await expect(page.getByRole('button', { name: 'Integrity check', exact: true })).toBeVisible()
  })

  test('the command palette blocks the page while open and not once closing', async ({ page }) => {
    await createCase(page, 'Exit Click Case')
    const notes = page.locator('button[aria-label="Notes"]')
    await watchClicks(page, notes, '[role="dialog"][aria-label="Command palette"]')
    const at = await center(notes)
    const palette = page.getByRole('dialog', { name: 'Command palette' })

    // A click on the backdrop closes the palette and goes no further.
    await page.keyboard.press('Control+k')
    await expect(palette).toBeVisible()
    await page.mouse.click(at.x, at.y)
    await expect(palette).toBeHidden()
    await expect(notes).toHaveAttribute('data-clicks', '0')
    expect(page.url()).toMatch(/#\/cases\/.+\/overview/)

    await page.keyboard.press('Control+k')
    await expect(palette).toBeVisible()
    await clearPointerdown(page)
    await page.keyboard.press('Escape')
    await page.mouse.click(at.x, at.y)
    await expect(page.locator('body')).toHaveAttribute('data-dialog-at-pointerdown', 'true')
    await expect(notes).toHaveAttribute('data-clicks', '1')
    await page.waitForURL(/#\/cases\/.+\/notes/)
  })
})
