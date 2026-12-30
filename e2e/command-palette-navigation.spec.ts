import type { BirdbrainAPI } from '@shared/birdbrainApi'
import { test, expect } from './fixtures/electronApp'
import { createCase } from './fixtures/seed'

type Page = import('@playwright/test').Page

// Moving around the app without the URL bar: the command palette's case
// switcher, the case sidebar, the dashboard's case cards, and a reload.
// onboarding-tour.spec.ts opens the palette only to replay the tour; nothing
// else drove its case list or its keyboard handling.

const palette = (page: Page) => page.getByRole('dialog', { name: 'Command palette' })

test.describe('Command palette', () => {
  test('filters cases, switches with the keyboard, and falls through to New Case', async ({
    page
  }) => {
    const alphaId = await createCase(page, 'Palette Alpha')
    const bravoId = await createCase(page, 'Palette Bravo')
    expect(page.url()).toContain(bravoId)

    await page.keyboard.press('Control+k')
    await expect(palette(page)).toBeVisible()
    const input = palette(page).getByPlaceholder('Switch case...')
    await expect(input).toBeFocused()

    // Typing filters by name, case-insensitively. A case row's name starts with the
    // case name; the open Case's sharing row ends with it, so the matches are anchored.
    await input.fill('alpha')
    await expect(palette(page).getByRole('button', { name: /^Palette Alpha/ })).toBeVisible()
    await expect(palette(page).getByRole('button', { name: /^Palette Bravo/ })).toHaveCount(0)

    // Enter opens the highlighted case on its Captures view and closes.
    await input.press('Enter')
    await expect(palette(page)).toBeHidden()
    await page.waitForURL(new RegExp(`#/cases/${alphaId}/captures`))
    await expect(page.getByTestId('topbar-case-name')).toContainText('Palette Alpha')

    // Escape closes without navigating.
    await page.keyboard.press('Control+k')
    await expect(palette(page)).toBeVisible()
    await page.keyboard.press('Escape')
    await expect(palette(page)).toBeHidden()
    expect(page.url()).toContain(`/cases/${alphaId}/captures`)

    // Ctrl+K toggles: a second press closes it.
    await page.keyboard.press('Control+k')
    await expect(palette(page)).toBeVisible()
    await page.keyboard.press('Control+k')
    await expect(palette(page)).toBeHidden()

    // A query that matches nothing says so, and Enter goes to the New Case start step.
    await page.keyboard.press('Control+k')
    await palette(page).getByPlaceholder('Switch case...').fill('zzz-no-such-case')
    await expect(palette(page)).toContainText('No cases match')
    await palette(page).getByPlaceholder('Switch case...').press('Enter')
    await expect(palette(page)).toBeHidden()
    await expect(page.getByTestId('case-start-step')).toBeVisible()
  })

  test('arrow keys move the highlight and clicking outside closes', async ({ page }) => {
    await createCase(page, 'Arrow One')
    await createCase(page, 'Arrow Two')

    await page.keyboard.press('Control+k')
    const input = palette(page).getByPlaceholder('Switch case...')
    await input.fill('Arrow')
    const options = palette(page).getByRole('button', { name: /^Arrow (One|Two)/ })
    await expect(options).toHaveCount(2)

    // Whichever case is listed second is the one ArrowDown then Enter opens.
    const second = (await options.nth(1).innerText()).match(/Arrow (One|Two)/)![0]
    await input.press('ArrowDown')
    await input.press('Enter')
    await expect(page.getByTestId('topbar-case-name')).toContainText(second)

    // A click on the backdrop dismisses the palette.
    await page.keyboard.press('Control+k')
    await expect(palette(page)).toBeVisible()
    await page.mouse.click(10, 10)
    await expect(palette(page)).toBeHidden()
  })

  test('ArrowDown walks past the last Case into the actions, and Enter runs one', async ({
    page
  }) => {
    const caseId = await createCase(page, 'Arrow Share')

    await page.keyboard.press('Control+k')
    const input = palette(page).getByPlaceholder('Switch case...')
    await input.fill('Arrow Share')
    await expect(palette(page).getByRole('button', { name: /^Arrow Share/ })).toHaveCount(1)

    // One Case listed: the next rows are Create new case, then Share this Case….
    const create = palette(page).getByRole('button', { name: 'Create new case' })
    const share = palette(page).getByTestId('palette-share-case')
    await input.press('ArrowDown')
    await expect(create).toHaveClass(/bg-accent-subtle/)
    await input.press('ArrowDown')
    await expect(share).toHaveClass(/bg-accent-subtle/)
    await input.press('ArrowUp')
    await expect(create).toHaveClass(/bg-accent-subtle/)
    await input.press('ArrowDown')

    await input.press('Enter')
    await expect(palette(page)).toBeHidden()
    await page.waitForURL(new RegExp(`#/cases/${caseId}/settings`))
    await expect(page.getByTestId('not-shared-card')).toBeVisible()
  })

  // The unit tests stub scrollIntoView and fire mouseenter by hand; this drives the real list
  // and the events Chromium sends a pointer resting over it (#2019).
  test('the Case list follows the arrow keys, and a wheel hands the highlight back to the pointer', async ({
    page
  }) => {
    await page.evaluate(async () => {
      const bb = (window as unknown as { birdbrain: BirdbrainAPI }).birdbrain
      for (let i = 1; i <= 10; i++) {
        await bb.cases.create({ name: `Scroll ${String(i).padStart(2, '0')}` })
      }
    })
    await page.reload()
    await page.waitForSelector('[data-testid="app-ready"]', { timeout: 15000 })

    await page.keyboard.press('Control+k')
    const input = palette(page).getByPlaceholder('Switch case...')
    await input.fill('Scroll')
    const list = palette(page).getByTestId('palette-case-list')
    const rows = list.getByRole('button')
    await expect(rows).toHaveCount(10)
    const listBox = (await list.boundingBox())!

    // Rest the pointer on the first row, where an Operator's hand on the mouse would leave it.
    const pointerY = listBox.y + 20
    await page.mouse.move(listBox.x + listBox.width / 2, pointerY)
    await expect(rows.nth(0)).toHaveClass(/bg-accent-subtle/)

    for (let i = 0; i < 9; i++) await input.press('ArrowDown')
    await expect(rows.nth(9)).toHaveClass(/bg-accent-subtle/)
    // Chromium sends the rows the scroll slid under the pointer their mouseenter after the
    // scroll settles, so give it time to do so before checking the keys kept the highlight.
    await page.waitForTimeout(500)
    await expect(rows.nth(9)).toHaveClass(/bg-accent-subtle/)
    const lastBox = (await rows.nth(9).boundingBox())!
    expect(lastBox.y).toBeGreaterThanOrEqual(listBox.y)
    expect(lastBox.y + lastBox.height).toBeLessThanOrEqual(listBox.y + listBox.height + 1)

    // A wheel scroll is the pointer's: the row it slides under the pointer takes the highlight,
    // so Enter still opens a row the Operator can see.
    await page.mouse.wheel(0, -120)
    const highlighted = list.locator('button.bg-accent-subtle')
    await expect
      .poll(async () => {
        const box = await highlighted.boundingBox()
        return box !== null && box.y <= pointerY && pointerY <= box.y + box.height
      })
      .toBe(true)
    await expect(rows.nth(9)).not.toHaveClass(/bg-accent-subtle/)
  })

  // Typing a name shortens the list, which slides the rows under it up to a pointer at rest.
  test('Enter opens the typed Case, whatever row slid under a resting pointer', async ({
    page
  }) => {
    const caseIds = await page.evaluate(async () => {
      const bb = (window as unknown as { birdbrain: BirdbrainAPI }).birdbrain
      const ids: Record<string, string> = {}
      for (const name of ['Rest 09', 'Rest 10', 'Rest 11', 'Rest 12', 'Rest 13']) {
        ids[name] = (await bb.cases.create({ name })).id
      }
      return ids
    })
    await page.reload()
    await page.waitForSelector('[data-testid="app-ready"]', { timeout: 15000 })
    const input = palette(page).getByPlaceholder('Switch case...')
    const match = palette(page).getByRole('button', { name: /^Rest 12/ })

    // Where Create new case comes to rest once the list holds the one match.
    await page.keyboard.press('Control+k')
    await input.fill('Rest 12')
    await expect(match).toHaveClass(/bg-accent-subtle/)
    await page.waitForTimeout(500)
    const box = (await palette(page)
      .getByRole('button', { name: 'Create new case' })
      .boundingBox())!
    await page.keyboard.press('Escape')
    await expect(palette(page)).toBeHidden()

    await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2)
    await page.keyboard.press('Control+k')
    await expect(input).toBeFocused()
    await input.pressSequentially('Rest 12', { delay: 60 })
    // A failure here prints what the palette held, or that it had closed.
    await expect(palette(page)).toContainText('Rest 12')
    await expect(input).toHaveValue('Rest 12')
    // Chromium sends the row its mouseenter after the layout settles.
    await page.waitForTimeout(500)
    await expect(match).toHaveClass(/bg-accent-subtle/)
    await input.press('Enter')
    await page.waitForURL(new RegExp(`#/cases/${caseIds['Rest 12']}/captures`))
  })
})

test.describe('Case workspace navigation', () => {
  test('the sidebar reaches every section and Home returns to the case card', async ({ page }) => {
    const caseId = await createCase(page, 'Sidebar Tour Case')
    await expect(page.getByTestId('case-overview')).toBeVisible()

    const sections: Array<{ label: string; path: string; testId: string }> = [
      { label: 'Captures', path: 'captures', testId: 'capture-list-empty-state' },
      { label: 'Notes', path: 'notes', testId: 'notes-workspace' },
      { label: 'Signals', path: 'signals', testId: 'signals-overview' },
      { label: 'Data', path: 'data', testId: 'data-explorer' },
      { label: 'Overview', path: 'overview', testId: 'case-overview' }
    ]
    for (const { label, path, testId } of sections) {
      const button = page.getByRole('button', { name: label, exact: true })
      await button.click()
      await page.waitForURL(new RegExp(`#/cases/${caseId}/${path}$`))
      await expect(page.getByTestId(testId)).toBeVisible()
      // The breadcrumb keeps naming the case on every section.
      await expect(page.getByTestId('topbar-case-name')).toContainText('Sidebar Tour Case')
    }

    // Home lands on the dashboard, where the case has a card that reopens it.
    await page.getByRole('button', { name: 'Home', exact: true }).click()
    await expect(page.getByTestId('dashboard')).toBeVisible()
    const card = page.getByTestId('case-card').filter({ hasText: 'Sidebar Tour Case' })
    await expect(card).toBeVisible()
    await card.click()
    await page.waitForURL(new RegExp(`#/cases/${caseId}/`))
    await expect(page.getByTestId('topbar-case-name')).toContainText('Sidebar Tour Case')
  })

  // The unit tests mount the hook themselves; this is what proves the root layout mounts it (#911).
  test('Ctrl+N opens the New Case start step from a Case and from the dashboard', async ({
    page
  }) => {
    await createCase(page, 'Shortcut Case')
    await expect(page.getByTestId('case-overview')).toBeVisible()
    await page.keyboard.press('Control+n')
    await expect(page.getByTestId('case-start-step')).toBeVisible()

    await page.getByRole('button', { name: 'Home', exact: true }).click()
    await expect(page.getByTestId('dashboard')).toBeVisible()
    await expect(page.getByTestId('case-start-step')).toHaveCount(0)
    await page.keyboard.press('Control+n')
    await expect(page.getByTestId('case-start-step')).toBeVisible()
  })

  test('a reload keeps the section and the case', async ({ page }) => {
    const caseId = await createCase(page, 'Reload Case')
    await page.getByRole('button', { name: 'Signals', exact: true }).click()
    await page.waitForURL(new RegExp(`#/cases/${caseId}/signals$`))

    await page.reload()
    await page.waitForSelector('[data-testid="app-ready"]', { timeout: 15000 })
    await expect(page.getByTestId('signals-overview')).toBeVisible()
    expect(page.url()).toMatch(new RegExp(`#/cases/${caseId}/signals$`))
    await expect(page.getByTestId('topbar-case-name')).toContainText('Reload Case')
  })
})
