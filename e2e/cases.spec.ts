import { test, expect } from './fixtures/electronApp'

// Helper: navigate to /cases/new via the hash router and wait for the form
async function goToNewCase(page: import('@playwright/test').Page) {
  await page.evaluate(() => {
    window.location.hash = '/cases/new?blank=true'
  })
  await page.waitForSelector('[data-testid="case-name-input"]', { timeout: 10000 })
}

// Helper: the active case name now lives in the global TopBar breadcrumb, which
// is present on every in-case route (including the Overview landing page).
async function waitForCaseLoaded(page: import('@playwright/test').Page, name: string) {
  await page.waitForURL(/#\/cases\/.+\/(overview|captures)/, { timeout: 10000 })
  await page.waitForSelector('[data-testid="topbar-case-name"]', { timeout: 10000 })
  await expect(page.locator('[data-testid="topbar-case-name"]')).toContainText(name)
}

test.describe('Cases CRUD', () => {
  // The smallest window the app allows is shorter than the form with its Operator Name field, so
  // the form has to scroll. The field shows only while no name is saved.
  test('Create Case is in reach of the mouse wheel at the minimum window size', async ({
    electronApp,
    page
  }) => {
    // The outer size, as the Operator sets it: a content size under the minimum is refused.
    await electronApp.evaluate(({ BrowserWindow }) =>
      BrowserWindow.getAllWindows()[0].setSize(900, 600)
    )
    await expect.poll(() => page.evaluate(() => innerWidth)).toBe(900)
    await expect.poll(() => page.evaluate(() => innerHeight)).toBeLessThanOrEqual(600)
    await page.evaluate(() =>
      (
        window as unknown as {
          birdbrain: { settings: { update: (p: object) => Promise<unknown> } }
        }
      ).birdbrain.settings.update({ operatorName: '' })
    )
    // The write goes past the renderer's cache, so the renderer has to read the settings again.
    await page.reload()
    await page.waitForSelector('[data-testid="app-ready"]', { timeout: 15000 })
    await goToNewCase(page)
    await expect(page.getByLabel('Operator Name')).toBeAttached()
    await page.fill('[data-testid="case-name-input"]', 'Small Window Case')

    const create = page.getByTestId('case-create-btn')
    await expect(create).not.toBeInViewport()

    await page.getByTestId('case-name-input').hover()
    await page.mouse.wheel(0, 1000)
    await expect(create).toBeInViewport({ ratio: 1 })
    await expect(page.getByRole('button', { name: 'Cancel' })).toBeInViewport({ ratio: 1 })

    // Only after the wheel has shown the button: a Playwright click scrolls its target into
    // view, even in a container the Operator cannot scroll.
    await create.click()
    await waitForCaseLoaded(page, 'Small Window Case')
    await expect(page).toHaveURL(/#\/cases\/.+\/overview/)
  })

  test('can create a new case', async ({ page }) => {
    await goToNewCase(page)

    // Fill in case details on the wizard page
    await page.fill('[data-testid="case-name-input"]', 'Test Investigation')
    await page.fill('[data-testid="case-description-input"]', 'A test case for E2E')

    // Submit
    await page.click('[data-testid="case-create-btn"]')

    // Verify case workspace loads with case name in header
    await waitForCaseLoaded(page, 'Test Investigation')
  })

  test('Enter in the name field creates the Case, and in the description adds a line', async ({
    page
  }) => {
    await goToNewCase(page)
    const name = page.getByTestId('case-name-input')
    const description = page.getByTestId('case-description-input')

    await name.press('Enter')
    await expect(page.getByText('Enter a case name.')).toBeVisible()
    await expect(name).toBeFocused()

    await description.fill('First line')
    await description.press('Enter')
    await expect(description).toHaveValue('First line\n')

    await name.fill('Entered Case')
    await name.press('Enter')
    await waitForCaseLoaded(page, 'Entered Case')
  })

  test('case lands on the overview page after creation', async ({ page }) => {
    await goToNewCase(page)
    await page.fill('[data-testid="case-name-input"]', 'Listed Case')
    await page.click('[data-testid="case-create-btn"]')

    // A freshly created case opens on its Overview landing page.
    await expect(page).toHaveURL(/#\/cases\/.+\/overview/)
    await expect(page.getByRole('heading', { name: 'Listed Case' })).toBeVisible()
  })

  test('can rename a case via the overview subhead', async ({ page }) => {
    await goToNewCase(page)
    await page.fill('[data-testid="case-name-input"]', 'Original Name')
    await page.click('[data-testid="case-create-btn"]')
    await waitForCaseLoaded(page, 'Original Name')

    // Editing now lives on the Overview landing page (CaseSubhead).
    await page.click('[data-testid="case-subhead-name-btn"]')

    // Type the new name and confirm with Enter
    await page.waitForSelector('[data-testid="case-subhead-name-input"]')
    await page.fill('[data-testid="case-subhead-name-input"]', 'Renamed Case')
    await page.press('[data-testid="case-subhead-name-input"]', 'Enter')

    // Verify the renamed case is visible in both the subhead and the TopBar.
    await expect(page.locator('[data-testid="case-subhead-name-btn"]')).toContainText(
      'Renamed Case'
    )
    await expect(page.locator('[data-testid="topbar-case-name"]')).toContainText('Renamed Case')
    await expect(page.locator('[data-testid="case-subhead-name-btn"]')).not.toContainText(
      'Original Name'
    )
  })

  test('can delete a case via IPC', async ({ page }) => {
    await goToNewCase(page)
    await page.fill('[data-testid="case-name-input"]', 'To Be Deleted')
    await page.click('[data-testid="case-create-btn"]')
    await waitForCaseLoaded(page, 'To Be Deleted')

    // Get the case ID from the URL
    const url = page.url()
    const caseIdMatch = url.match(/cases\/([^/]+)/)
    expect(caseIdMatch).toBeTruthy()
    const caseId = caseIdMatch![1]

    // Delete via IPC
    await page.evaluate((id: string) => {
      const w = window as unknown as {
        birdbrain: { cases: { delete: (id: string) => Promise<void> } }
      }
      return w.birdbrain.cases.delete(id)
    }, caseId)

    // Navigate back to root — should show the dashboard
    await page.evaluate(() => {
      window.location.hash = '/'
    })
    await expect(page.locator('[data-testid="dashboard"]')).toBeVisible()
  })
})
