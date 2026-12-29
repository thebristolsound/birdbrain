import { test, expect } from './fixtures/electronApp'
import { createCase, seedCapture, serverToken } from './fixtures/seed'

type Page = import('@playwright/test').Page

// A captures list of more than 100 rows draws only the rows near its visible part (#812). The unit
// tests have no layout, so what depends on real heights is held here: every Capture can be reached,
// the scroll height stands for the whole list, and the rows in view stay where they are.

const COUNT = 130
const title = (n: number) => `Window ${String(n).padStart(3, '0')}`

const container = (page: Page) => page.getByTestId('capture-list-rows')
const row = (page: Page, n: number) =>
  page.getByTestId('capture-item').filter({ hasText: title(n) })

const titleButton = (page: Page, n: number) =>
  row(page, n).getByRole('button', { name: title(n), exact: true })

/** Moves the list and waits until the rows for its new position are drawn. */
async function scrollTo(page: Page, top: number) {
  await container(page).evaluate(async (el, top) => {
    el.scrollTop = top
    for (let i = 0; i < 4; i++) await new Promise((done) => requestAnimationFrame(done))
  }, top)
}

const metrics = (page: Page) =>
  container(page).evaluate((el) => ({
    top: el.scrollTop,
    height: el.scrollHeight,
    view: el.clientHeight
  }))

/** The title of the first row that is wholly in view, and how far below the list's top it is. */
function firstInView(page: Page) {
  return container(page).evaluate((el) => {
    const top = el.getBoundingClientRect().top
    const first = [...el.querySelectorAll('[data-testid="capture-item"]')]
      .map((item) => ({
        n: Number(/Window (\d{3})/.exec(item.textContent ?? '')?.[1]),
        y: item.getBoundingClientRect().top - top
      }))
      .filter(({ y }) => y >= 0)
      .sort((a, b) => a.y - b.y)[0]
    return first
  })
}

async function openCaptures(page: Page, caseId: string, width: number) {
  // The list reads its stored width when its panel mounts, so leave the screen and come back.
  await page.evaluate(
    ({ id, width }) => {
      localStorage.setItem('listColumnWidth', String(width))
      window.location.hash = `/cases/${id}/overview`
    },
    { id: caseId, width }
  )
  await page.waitForURL(/#\/cases\/.+\/overview/, { timeout: 10000 })
  await page.evaluate((id) => {
    window.location.hash = `/cases/${id}/captures`
  }, caseId)
  await expect(row(page, COUNT)).toBeVisible({ timeout: 15000 })
}

test.describe('A long captures list', () => {
  test('draws the rows near the view and still reaches every Capture', async ({
    electronApp,
    page
  }) => {
    test.setTimeout(150_000)
    const caseId = await createCase(page, 'Window E2E')
    await page.evaluate(async (id) => {
      const { birdbrain } = window as unknown as {
        birdbrain: { selectors: { create: (p: object) => Promise<unknown> } }
      }
      await birdbrain.selectors.create({ caseId: id, pattern: 'acme', isRegex: false })
    }, caseId)
    const token = await serverToken(page)
    // Seeded oldest first, one after the other, so the highest number is at the top.
    for (let n = 1; n <= COUNT; n++) {
      await seedCapture(page, caseId, token, { slug: `w-${n}`, title: title(n) })
    }
    await electronApp.windows()[0].setViewportSize({ width: 1440, height: 900 })

    const items = page.getByTestId('capture-item')
    for (const width of [240, 316, 560]) {
      await openCaptures(page, caseId, width)
      for (const view of ['Detailed view', 'List view']) {
        await page.getByRole('button', { name: view }).click()
        await scrollTo(page, 0)
        await expect(row(page, COUNT)).toBeInViewport()
        await expect(page.getByText(`Showing ${COUNT} of ${COUNT} captures`)).toBeVisible()
        expect(await items.count()).toBeLessThan(COUNT)

        const pitch = await items.first().evaluate((el) => {
          const wrapper = el.closest('[data-row-id]') as HTMLElement
          return (wrapper.nextElementSibling as HTMLElement).offsetTop - wrapper.offsetTop
        })
        const start = await metrics(page)
        // Rows of the same height, the list's gaps, and its own padding.
        expect(Math.abs(start.height - COUNT * pitch)).toBeLessThan(pitch)
        const heights = [start.height]
        for (let top = 0; top < start.height; top += start.view) {
          await scrollTo(page, top)
          heights.push((await metrics(page)).height)
          // No empty part: a row is at the top of the view wherever the list is.
          expect((await firstInView(page)).y).toBeLessThan(pitch)
        }
        console.log(
          `list ${width}px, ${view}: pitch ${pitch}, scroll heights ${[...new Set(heights)].join(', ')}`
        )
        expect(Math.max(...heights) - Math.min(...heights)).toBeLessThan(pitch)

        await scrollTo(page, start.height)
        await expect(row(page, 1)).toBeInViewport()
        await expect(row(page, COUNT)).toHaveCount(0)
      }
    }

    await openCaptures(page, caseId, 316)
    await page.getByRole('button', { name: 'Detailed view' }).click()

    // Tab goes from a row through its checkbox, its title and its Favorite button to the next
    // row's checkbox, which is drawn although the list was scrolled away from both.
    await row(page, COUNT - 2).focus()
    await scrollTo(page, 6000)
    await expect(row(page, COUNT - 10)).toHaveCount(0)
    await expect(row(page, COUNT - 2)).toBeFocused()
    await page.keyboard.press('Tab')
    await expect(row(page, COUNT - 2).getByTestId('capture-select-checkbox')).toBeFocused()
    await page.keyboard.press('Tab')
    await expect(titleButton(page, COUNT - 2)).toBeFocused()
    await page.keyboard.press('Tab')
    const favorite = row(page, COUNT - 2).getByRole('button', { name: /^(Unf|F)avorite capture$/ })
    await expect(favorite).toBeFocused()
    await page.keyboard.press('Space')
    await expect(favorite).toHaveAttribute('aria-pressed', 'true')
    await page.keyboard.press('Enter')
    await expect(favorite).toHaveAttribute('aria-pressed', 'false')
    await page.keyboard.press('Tab')
    const nextCheckbox = row(page, COUNT - 3).getByTestId('capture-select-checkbox')
    await expect(nextCheckbox).toBeFocused()
    await expect(row(page, COUNT - 3)).toBeInViewport()

    // Real keys: on the checkbox they tick and open nothing, and on the title they act once (#685).
    const opened = page.locator('[data-testid="capture-list-rows"] [aria-current="true"]')
    await page.keyboard.press('Space')
    await expect(nextCheckbox).toHaveAttribute('aria-checked', 'true')
    await page.keyboard.press('Enter')
    await expect(nextCheckbox).toHaveAttribute('aria-checked', 'false')
    await expect(page.getByTestId('capture-details-aside')).toHaveCount(0)
    await expect(opened).toHaveCount(0)
    await page.keyboard.press('Tab')
    await expect(titleButton(page, COUNT - 3)).toBeFocused()
    // The browser clicks a button on Ctrl+Space too, so a key the title did not cancel would take
    // the tick off again. It sends no click on Ctrl+Enter, which shows only that the title acts.
    await page.keyboard.press('ControlOrMeta+Space')
    await expect(nextCheckbox).toHaveAttribute('aria-checked', 'true')
    await page.keyboard.press('ControlOrMeta+Enter')
    await expect(nextCheckbox).toHaveAttribute('aria-checked', 'false')
    await expect(opened).toHaveCount(0)
    await page.keyboard.press('Enter')
    await expect(page.getByTestId('capture-details-aside')).toBeVisible()
    await expect(titleButton(page, COUNT - 3)).toHaveAttribute('aria-current', 'true')
    await expect(opened).toHaveCount(1)

    // A Capture that arrives above the view leaves the rows in view where they were.
    await scrollTo(page, 4000)
    const pitch = await row(page, COUNT - 60).evaluate((el) => (el as HTMLElement).offsetHeight)
    const before = await firstInView(page)
    await seedCapture(page, caseId, token, { slug: 'w-new', title: 'Window new', text: 'acme' })
    await expect(page.getByText(`Showing ${COUNT + 1} of ${COUNT + 1} captures`)).toBeVisible()
    const after = await firstInView(page)
    const moved = (before.n - after.n) * pitch + after.y - before.y
    expect(Math.abs(moved)).toBeLessThanOrEqual(pitch + 4)
    expect((await metrics(page)).top).toBeGreaterThan(3000)

    // Its row has its Selector chip without leaving the screen.
    await scrollTo(page, 0)
    const arrived = items.filter({ hasText: 'Window new' })
    await expect(arrived.getByTestId('capture-item-selector-name')).toHaveText('acme')

    // Ctrl+A covers the rows that are not drawn.
    await page.keyboard.press('ControlOrMeta+a')
    await expect(
      page.getByTestId('capture-selection-bar').getByText(`${COUNT + 1} selected`)
    ).toBeVisible()
    expect(await items.count()).toBeLessThan(COUNT)
  })
})
