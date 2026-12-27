import { test, expect } from './fixtures/electronApp'
import { createCase, seedCapture, serverToken } from './fixtures/seed'
import {
  WAYBACK_PANEL_MIN_WIDTH_PX,
  WAYBACK_PANEL_WIDTH_PX
} from '@renderer/components/captures/waybackPanelModel'
import type { BirdbrainAPI } from '@shared/birdbrainApi'

type Page = import('@playwright/test').Page
type Locator = import('@playwright/test').Locator

// The three-column Captures rework (#397): the tab set, the drag-resizable
// columns and their bounds, the 40px rails, and the Wayback tab's own layout
// (compare panes plus the archive.org slide-out, #401).

async function widthOf(page: Page, testId: string): Promise<number> {
  const box = await page.getByTestId(testId).boundingBox()
  expect(box).not.toBeNull()
  return box!.width
}

// Expects the whole of `inner` within `outer` on all four sides, to within half a pixel.
async function expectInside(inner: Locator, outer: Locator, name: string): Promise<void> {
  const box = await inner.boundingBox()
  const bounds = await outer.boundingBox()
  expect(box, name).not.toBeNull()
  expect(bounds, name).not.toBeNull()
  expect(box!.width, name).toBeGreaterThan(0)
  expect(box!.height, name).toBeGreaterThan(0)
  expect(box!.x, `${name}, left edge`).toBeGreaterThanOrEqual(bounds!.x - 0.5)
  expect(box!.x + box!.width, `${name}, right edge`).toBeLessThanOrEqual(
    bounds!.x + bounds!.width + 0.5
  )
  expect(box!.y, `${name}, top edge`).toBeGreaterThanOrEqual(bounds!.y - 0.5)
  expect(box!.y + box!.height, `${name}, bottom edge`).toBeLessThanOrEqual(
    bounds!.y + bounds!.height + 0.5
  )
}

// Drags the separator by `dx` from its own centre.
async function dragSeparator(page: Page, index: number, dx: number) {
  const separator = page.getByRole('separator').nth(index)
  const box = (await separator.boundingBox())!
  const y = box.y + box.height / 2
  await page.mouse.move(box.x + box.width / 2, y)
  await page.mouse.down()
  await page.mouse.move(box.x + box.width / 2 + dx, y, { steps: 12 })
  await page.mouse.up()
}

test.describe('Captures three-column layout', () => {
  test('resizes, collapses and re-tabs the columns', async ({ electronApp, page }) => {
    test.setTimeout(120000)

    await page.evaluate(() => {
      window.location.hash = '/cases/new?blank=true'
    })
    await page.waitForSelector('[data-testid="case-name-input"]', { timeout: 10000 })
    await page.fill('[data-testid="case-name-input"]', 'Layout E2E')
    await page.click('[data-testid="case-create-btn"]')
    await page.waitForURL(/#\/cases\/.+\/overview/, { timeout: 10000 })
    const caseId = page.url().match(/cases\/([^/]+)/)![1]

    const token = await serverToken(page)
    for (const slug of ['alpha', 'bravo']) {
      await seedCapture(page, caseId, token, {
        slug,
        title: `Layout ${slug}`,
        text: `layout ${slug}`,
        mhtml: `<html><body>${slug}</body></html>`
      })
    }

    await electronApp.windows()[0].setViewportSize({ width: 1400, height: 900 })
    await page.evaluate((id) => {
      window.location.hash = `/cases/${id}/captures`
    }, caseId)

    const rows = page.getByTestId('capture-item')
    await expect(rows).toHaveCount(2, { timeout: 15000 })
    await rows.first().click()
    await expect(page.getByTestId('capture-details-aside')).toBeVisible()

    // 1. Tab set: exactly Screenshot / Page / Text / Links / Wayback, and no Source.
    await expect(page.getByRole('tab')).toHaveCount(5)
    for (const name of ['Screenshot', 'Page', 'Text', 'Links', 'Wayback']) {
      await expect(page.getByRole('tab', { name, exact: true })).toBeVisible()
    }
    await expect(page.getByRole('tab', { name: 'Source' })).toHaveCount(0)

    // 2. Both columns are drag-resizable, and both clamp at their bounds.
    const listStart = await widthOf(page, 'capture-list')
    expect(listStart).toBeGreaterThan(280)
    expect(listStart).toBeLessThan(360)

    await dragSeparator(page, 0, 60)
    const listWider = await widthOf(page, 'capture-list')
    expect(listWider).toBeGreaterThan(listStart + 30)

    await dragSeparator(page, 0, 600)
    expect(await widthOf(page, 'capture-list')).toBeLessThanOrEqual(561)

    await dragSeparator(page, 0, -900)
    expect(await widthOf(page, 'capture-list')).toBeGreaterThanOrEqual(239)

    const detailsStart = await widthOf(page, 'capture-details')
    await dragSeparator(page, 1, 600)
    expect(await widthOf(page, 'capture-details')).toBeLessThan(detailsStart)
    expect(await widthOf(page, 'capture-details')).toBeGreaterThanOrEqual(319)

    // 3. The list collapses to a 40px rail and comes back.
    await page.getByTestId('capture-list-collapse').click()
    const rail = page.getByTestId('capture-list-rail')
    await expect(rail).toBeVisible()
    expect((await rail.boundingBox())!.width).toBe(40)
    await expect(rows).toHaveCount(0)

    await page.getByTestId('capture-list-rail-expand').click()
    await expect(rows).toHaveCount(2)
    await expect(rail).toHaveCount(0)

    // 4. Wayback takes the width: no list, no details, no list rail — the
    //    compare panes plus the 436px archive.org slide-out instead (#401). The
    //    lookup control kept its testid when it moved into the panel header.
    await page.getByRole('tab', { name: 'Wayback', exact: true }).click()
    await expect(page.getByTestId('wayback-panel')).toBeVisible()
    await expect(page.getByTestId('wayback-lookup-btn')).toBeVisible()
    await expect(page.getByTestId('wayback-compare')).toBeVisible()
    await expect(rows).toHaveCount(0)
    await expect(page.getByTestId('capture-list-rail')).toHaveCount(0)
    await expect(page.getByTestId('capture-details-aside')).toHaveCount(0)

    await page.getByRole('tab', { name: 'Screenshot', exact: true }).click()
    await expect(rows).toHaveCount(2)
    await expect(page.getByTestId('capture-details-aside')).toBeVisible()

    // 5. The dragged widths survive a reload. The layout is saved per panel
    // set, so the same three columns have to be on screen to compare against —
    // hence re-selecting a row before measuring.
    const listBeforeReload = await widthOf(page, 'capture-list')
    await page.reload()
    await expect(page.getByTestId('capture-item')).toHaveCount(2, { timeout: 15000 })
    await page.getByTestId('capture-item').first().click()
    await expect(page.getByTestId('capture-details-aside')).toBeVisible()
    expect(Math.abs((await widthOf(page, 'capture-list')) - listBeforeReload)).toBeLessThan(4)

    // 6. The Notes screen opens its list at the width the Captures list was dragged to.
    await page.evaluate((id) => {
      window.location.hash = `/cases/${id}/notes`
    }, caseId)
    await expect(page.getByTestId('notes-list-panel')).toBeVisible()
    expect(Math.abs((await widthOf(page, 'notes-list-panel')) - listBeforeReload)).toBeLessThan(2)
  })

  // Design review of 2026-11-04: beside the docked rail the viewer title had shortened to "C.".
  test('shortens the viewer title to about eight characters, then hides it', async ({
    electronApp,
    page
  }) => {
    test.setTimeout(120000)

    await page.evaluate(() => {
      window.location.hash = '/cases/new?blank=true'
    })
    await page.waitForSelector('[data-testid="case-name-input"]', { timeout: 10000 })
    await page.fill('[data-testid="case-name-input"]', 'Viewer title E2E')
    await page.click('[data-testid="case-create-btn"]')
    await page.waitForURL(/#\/cases\/.+\/overview/, { timeout: 10000 })
    const caseId = page.url().match(/cases\/([^/]+)/)![1]
    await seedCapture(page, caseId, await serverToken(page), {
      slug: 'long-title',
      title: 'Example evidence page with a long title about subject accounts',
      text: 'long title',
      mhtml: '<html><body>long title</body></html>'
    })

    await electronApp.windows()[0].setViewportSize({ width: 1350, height: 900 })
    await page.evaluate((id) => {
      window.location.hash = `/cases/${id}/captures`
    }, caseId)
    await expect(page.getByTestId('capture-item')).toHaveCount(1, { timeout: 15000 })
    await page.getByTestId('capture-item').first().click()

    // Widening the list narrows the viewer until the title has no room left.
    const title = page.getByTestId('capture-viewer-title')
    const seen = { shortened: false, hidden: false }
    for (let step = 0; step < 14; step++) {
      const { shown, width, cut, textOverflow, whiteSpace } = await title.evaluate((el) => {
        const { display, textOverflow, whiteSpace } = getComputedStyle(el)
        return {
          shown: display !== 'none',
          width: el.getBoundingClientRect().width,
          cut: el.scrollWidth > el.clientWidth,
          textOverflow,
          whiteSpace
        }
      })
      if (shown) {
        expect(width).toBeGreaterThanOrEqual(64)
        if (cut) {
          expect(textOverflow).toBe('ellipsis')
          expect(whiteSpace).toBe('nowrap')
          seen.shortened = true
        }
      } else {
        seen.hidden = true
      }
      await dragSeparator(page, 0, 20)
    }
    expect(seen).toEqual({ shortened: true, hidden: true })
  })

  // #920: 900px is the app's minimum window width, and the panel beside the viewer used to clip
  // the toolbar's right-hand controls there.
  test('keeps every viewer toolbar control reachable beside the Wayback panel at 900px', async ({
    electronApp,
    page
  }) => {
    test.setTimeout(120000)

    const caseId = await createCase(page, 'Narrow Wayback E2E')
    const token = await serverToken(page)
    for (const slug of ['alpha', 'bravo']) await seedCapture(page, caseId, token, { slug })

    const appWindow = electronApp.windows()[0]
    await appWindow.setViewportSize({ width: 900, height: 600 })
    await page.evaluate((id) => {
      window.location.hash = `/cases/${id}/captures`
    }, caseId)
    const rows = page.getByTestId('capture-item')
    await expect(rows).toHaveCount(2, { timeout: 15000 })
    // A pinned reference puts a row in the panel with no lookup, so nothing contacts archive.org.
    await page.evaluate(async (id) => {
      const { captures, wayback } = (window as unknown as { birdbrain: BirdbrainAPI }).birdbrain
      for (const { id: captureId, url } of await captures.list(id)) {
        const timestamp = '2026-01-02T03:04:05.000Z'
        const snapshotUrl = `https://web.archive.org/web/20260102030405/${url}`
        const snapshot = { timestamp, snapshotUrl, originalUrl: url, statusCode: 200 }
        await wayback.pin({ captureId, snapshot, checkedAt: timestamp })
      }
    }, caseId)
    await rows.first().click()
    const wayback = page.getByRole('tab', { name: 'Wayback', exact: true })
    await wayback.click()
    const panel = page.getByTestId('wayback-panel')
    await expect(panel).toBeVisible()

    // 1. Every toolbar control lies wholly inside the viewer's own box.
    const viewer = page.locator('#capture-viewer')
    const next = viewer.getByTitle('Next capture (→)')
    const count = viewer.getByTestId('capture-pager-count')
    const controls: [string, Locator][] = [
      ...['Screenshot', 'Page', 'Text', 'Links', 'Wayback'].map((name): [string, Locator] => [
        name,
        viewer.getByRole('tab', { name, exact: true })
      ]),
      ['Annotate', viewer.getByRole('button', { name: 'Annotate' })],
      ['Download', viewer.getByRole('button', { name: 'Download' })],
      ['Previous', viewer.getByTitle('Previous capture (←)')],
      ['Count', count],
      ['Next', next]
    ]
    for (const [name, control] of controls) {
      await expectInside(control, viewer, name)
      // A trial click fails when something else would take the click.
      if (await control.isEnabled()) await control.click({ trial: true })
    }
    await expect(next).toBeEnabled()

    // 2. The panel is at or above its floor, and its own controls lie inside it.
    const panelWidth = await widthOf(page, 'wayback-panel')
    expect(panelWidth).toBeGreaterThanOrEqual(WAYBACK_PANEL_MIN_WIDTH_PX)
    expect(panelWidth).toBeLessThan(WAYBACK_PANEL_WIDTH_PX)
    const panelControls: [string, Locator][] = [
      ...[
        'wayback-lookup-btn',
        'wayback-panel-close',
        'wayback-calendar-toggle',
        'wayback-jump-closest',
        'wayback-prev-page',
        'wayback-next-page',
        'wayback-snapshot-row'
      ].map((id): [string, Locator] => [id, panel.getByTestId(id)]),
      ...['Filter snapshots', 'Unpin snapshot', 'Open snapshot'].map((label): [string, Locator] => [
        label,
        panel.getByLabel(label)
      ]),
      // The last preset is named for the year the Capture was taken. The calendar button also reads
      // "All time", but it has no pressed state.
      ...['All time', '±30 days of capture', /^\d{4}$/].map((name): [string, Locator] => [
        `preset ${name}`,
        panel.getByRole('button', { name, exact: true, pressed: name === 'All time' })
      ])
    ]
    for (const [name, control] of panelControls) {
      await expect(control, name).toHaveCount(1)
      await expectInside(control, panel, name)
      if (await control.isEnabled()) await control.click({ trial: true })
    }

    // 3. Neither the screen nor the toolbar scrolls sideways, and the compare's own scroll still
    //    reaches the snapshot pane.
    const overflow = (locator: Locator) => locator.evaluate((el) => el.scrollWidth - el.clientWidth)
    expect(await overflow(panel.locator('..'))).toBe(0)
    expect(await overflow(viewer.getByRole('tablist').locator('..'))).toBe(0)
    expect(await overflow(panel)).toBe(0)
    await expectInside(viewer.getByText('Your capture'), viewer, 'stored pane')
    const lookup = page.getByTestId('wayback-compare-lookup')
    // A scripted scroll also moves a box whose overflow is hidden; the operator cannot.
    const compareScroll = page.getByTestId('wayback-compare').locator('> div')
    await expect(compareScroll).toHaveCSS('overflow-x', 'auto')
    await lookup.scrollIntoViewIfNeeded()
    await expectInside(lookup, viewer, 'compare lookup')

    // 4. The enabled ones answer a click: Next moves to the other Capture.
    await expect(count).toHaveText('1 / 2')
    await next.click()
    await expect(count).toHaveText('2 / 2')

    // 5. From the default window up the panel has its full width.
    await wayback.click()
    for (const width of [1200, 1400]) {
      await appWindow.setViewportSize({ width, height: 800 })
      await expect.poll(() => widthOf(page, 'wayback-panel')).toBe(WAYBACK_PANEL_WIDTH_PX)
    }
  })
})
