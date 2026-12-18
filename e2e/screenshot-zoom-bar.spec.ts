import { test, expect } from './fixtures/electronApp'
import { SCREENSHOT_PNG_BASE64, seedCapture, serverToken } from './fixtures/seed'

async function seedCaseAndCapture(page: import('@playwright/test').Page, caseName: string) {
  await page.evaluate(() => {
    window.location.hash = '/cases/new?blank=true'
  })
  await page.waitForSelector('[data-testid="case-name-input"]', { timeout: 10000 })
  await page.fill('[data-testid="case-name-input"]', caseName)
  await page.click('[data-testid="case-create-btn"]')
  // Case creation lands on the Overview page, whose URL still carries the case id.
  await page.waitForURL(/#\/cases\/.+\/overview/, { timeout: 10000 })

  const caseIdMatch = page.url().match(/cases\/([^/]+)/)
  if (!caseIdMatch) throw new Error('case id not in url')
  const caseId = caseIdMatch[1]

  const captureId = await seedCapture(page, caseId, await serverToken(page), {
    slug: 'zoom-bar-e2e',
    title: 'Zoom Bar E2E Page',
    text: 'Zoom bar e2e',
    screenshot: SCREENSHOT_PNG_BASE64
  })

  await page.evaluate(
    ({ caseId }) => {
      window.location.hash = `/cases/${caseId}/captures`
    },
    { caseId }
  )

  await page.getByTestId('capture-item').filter({ hasText: 'Zoom Bar E2E Page' }).first().click()

  return { caseId, captureId }
}

// The zoom sits in the viewer's header and the tools in the bar, both while annotating (#2530).
test.describe('ScreenshotZoomBar', () => {
  test('zoom in/out and fit, hand toggle, and eye visibility', async ({ page }) => {
    await seedCaseAndCapture(page, 'Zoom Bar Basics')
    await page.getByTestId('annotate-button').click({ timeout: 10000 })

    // The percentage is the Fit button's text.
    const zoomLabel = page.getByRole('button', { name: 'Fit', exact: true })
    await expect(zoomLabel).toHaveText(/^\d+%$/, { timeout: 10000 })
    const fitted = await zoomLabel.textContent()

    await page.getByRole('button', { name: 'Zoom in' }).click()
    await expect(zoomLabel).not.toHaveText(fitted!)

    await page.getByRole('button', { name: 'Zoom out' }).click()
    await page.getByRole('button', { name: 'Zoom out' }).click()
    // After two zoom-outs from a single zoom-in we should be below the fitted scale.
    await expect(zoomLabel).not.toHaveText(fitted!)

    await zoomLabel.click()
    await expect(zoomLabel).toHaveText(fitted!)

    // 1 is actual size; accept any percentage here, just confirm no crash.
    await page.keyboard.press('1')
    await expect(zoomLabel).toHaveText(/^\d+%$/)

    // Hand tool persistent toggle
    const hand = page.getByRole('button', { name: 'Hand', exact: true })
    await expect(hand).toHaveAttribute('aria-pressed', 'false')
    await hand.click()
    await expect(hand).toHaveAttribute('aria-pressed', 'true')
    await hand.click()
    await expect(hand).toHaveAttribute('aria-pressed', 'false')

    // Eye toggle hides annotations (overlay state) — pressed=true means hidden.
    const hide = page.getByRole('button', { name: 'Hide annotations' })
    await expect(hide).toBeVisible()
    await hide.click()
    await expect(page.getByRole('button', { name: 'Show annotations' })).toBeVisible()
  })

  test('hiding the annotations puts the drawing tools down until they show', async ({ page }) => {
    await seedCaseAndCapture(page, 'Zoom Bar Draw Hidden')
    await page.getByTestId('annotate-button').click({ timeout: 10000 })

    const rectangle = page.getByRole('button', { name: 'Rectangle' })
    await rectangle.click()
    await expect(rectangle).toHaveAttribute('aria-pressed', 'true')

    // Hide: the drawing tool goes down to Select and every drawing tool is disabled.
    await page.getByRole('button', { name: 'Hide annotations' }).click()
    await expect(page.getByRole('button', { name: 'Select', exact: true })).toHaveAttribute(
      'aria-pressed',
      'true'
    )
    await expect(rectangle).toBeDisabled()
    // The hint steps aside for a toast, and the toasts that creating the Case raised last six
    // seconds. They clear the bar, so nothing above has waited for them (#2531).
    await expect(page.locator('[data-sonner-toast]')).toHaveCount(0, { timeout: 10000 })
    await expect(page.getByTestId('annotation-hint')).toHaveText('Annotations hidden')

    // Show them again and the drawing tools come back.
    await page.getByRole('button', { name: 'Show annotations' }).click()
    await expect(rectangle).toBeEnabled()
  })
})
