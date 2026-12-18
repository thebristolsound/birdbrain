import type { CDPSession, Page } from '@playwright/test'
import type { BirdbrainAPI } from '@shared/birdbrainApi'
import { test, expect } from './fixtures/electronApp'
import { createCase, seedTitledCapture } from './fixtures/seed'

// A touchscreen sends pointer and touch events, and mouse events only for some taps. Since the
// gestures moved onto the canvas (#2571), each listened for the mouse alone; these touches go in
// through the browser's own input pipeline, as a finger's do (#2571 review).

// The seeded screenshot is 100 x 100, drawn at full size in the middle of the stage after Fit.
const IMAGE_SIZE = 100

async function openForAnnotating(page: Page) {
  const caseId = await createCase(page, 'Touch')
  const captureId = await seedTitledCapture(page, caseId, 'https://example.com/touch', 'Touch Page')
  await page.evaluate((id) => {
    window.location.hash = `/cases/${id}/captures`
  }, caseId)
  await page.locator('[role="button"]', { hasText: 'Touch Page' }).first().click()
  await page.getByTestId('annotate-button').click({ timeout: 10000 })
  await expect(page.getByRole('button', { name: 'Redaction', exact: true })).toBeVisible({
    timeout: 10000
  })
  await page.getByRole('button', { name: 'Fit', exact: true }).click()
  const stage = page.locator('.konvajs-content').first()
  await expect(stage).toBeVisible()
  const box = await stage.boundingBox()
  if (!box) throw new Error('Konva stage has no bounding box')
  const left = Math.floor(box.x + (box.width - IMAGE_SIZE) / 2)
  const top = Math.floor(box.y + (box.height - IMAGE_SIZE) / 2)
  return { captureId, left, top }
}

/** One finger, at image points. */
function finger(cdp: CDPSession, origin: { left: number; top: number }) {
  const point = ([x, y]: [number, number]) => ({ x: origin.left + x, y: origin.top + y })
  const send = (type: 'touchStart' | 'touchMove' | 'touchEnd', at: [number, number] | null) =>
    cdp.send('Input.dispatchTouchEvent', { type, touchPoints: at ? [point(at)] : [] })
  return {
    tap: async (at: [number, number]) => {
      await send('touchStart', at)
      await send('touchEnd', null)
    },
    drag: async (from: [number, number], to: [number, number]) => {
      await send('touchStart', from)
      for (let i = 1; i <= 8; i++) {
        await send('touchMove', [
          from[0] + ((to[0] - from[0]) * i) / 8,
          from[1] + ((to[1] - from[1]) * i) / 8
        ])
      }
      await send('touchEnd', null)
    }
  }
}

function stored(page: Page, captureId: string) {
  return page.evaluate(async (id) => {
    const { birdbrain } = window as unknown as { birdbrain: BirdbrainAPI }
    const { annotations } = await birdbrain.annotations.get(id)
    return (annotations?.shapes ?? []).map((s) => {
      if (s.kind === 'pin') return [s.kind, Math.round(s.x), Math.round(s.y)]
      if (s.kind === 'arrow') return [s.kind, ...[s.x1, s.y1, s.x2, s.y2].map(Math.round)]
      if (s.kind === 'draw') return [s.kind, ...s.points.map(Math.round)]
      if (s.kind === 'label') return [s.kind, Math.round(s.x), Math.round(s.y)]
      return [s.kind, ...[s.x, s.y, s.w, s.h].map(Math.round)]
    })
  }, captureId)
}

type Stored = Awaited<ReturnType<typeof stored>>

// Within a pixel: a touch point is rounded on its way to the page, more on some displays.
const near = (got: Stored, want: Stored) =>
  got.length === want.length &&
  got.every(
    (shape, i) =>
      shape.length === want[i].length &&
      shape.every((v, j) =>
        typeof v === 'string' ? v === want[i][j] : Math.abs(v - (want[i][j] as number)) <= 1
      )
  )

test('a finger draws, selects and moves annotations, and a tap opens a pin', async ({ page }) => {
  const { captureId, ...origin } = await openForAnnotating(page)
  const cdp = await page.context().newCDPSession(page)
  const touch = finger(cdp, origin)
  const viewer = page.getByTestId('capture-viewer')
  const tool = (name: string) => viewer.getByRole('button', { name, exact: true })
  const deleteButton = tool('Delete selected shape')

  // A drag with the Rectangle draws one, which is selected.
  await tool('Rectangle').click()
  await touch.drag([20, 20], [60, 50])
  const settles = (want: Stored) =>
    expect.poll(async () => near(await stored(page, captureId), want), { timeout: 5000 }).toBe(true)
  await settles([['rect', 20, 20, 40, 30]])
  const [drawn] = await stored(page, captureId)
  const [, x, y, w, h] = drawn as [string, number, number, number, number]
  await expect(deleteButton).toBeEnabled()

  // With Select, a tap on empty space lets go of it, and a tap on its edge selects it.
  await tool('Select').click()
  await touch.tap([85, 85])
  await expect(deleteButton).toBeDisabled()
  await touch.tap([20, 35])
  await expect(deleteButton).toBeEnabled()

  // A drag from the selected rectangle moves it.
  await touch.drag([20, 35], [30, 45])
  await settles([['rect', x + 10, y + 10, w, h]])

  // A tap with the Pin drops one; a tap on its marker with Select opens its note.
  await tool('Pin').click()
  await touch.tap([75, 85])
  await page.getByPlaceholder('What does this pin mark?').fill('Touch note')
  await tool('Add pin').click()
  await expect(page.getByTestId('pin-popover')).toHaveCount(0)
  await settles([
    ['rect', x + 10, y + 10, w, h],
    ['pin', 75, 85]
  ])
  await tool('Select').click()
  // The marker stands above its point (#2542).
  await touch.tap([75, 85 - 18])
  await expect(page.getByTestId('pin-popover')).toContainText('Touch note')

  // Hidden, no touch changes what the Operator cannot see (#2565), as no click or key does.
  await page.keyboard.press('Escape')
  await expect(page.getByTestId('pin-popover')).toHaveCount(0)
  const before = await stored(page, captureId)
  await page.keyboard.press('Shift+A')
  await expect(page.getByTestId('annotation-hint')).toHaveText('Annotations hidden')
  await touch.tap([30, 45])
  await touch.drag([30, 45], [50, 65])
  await touch.drag([75, 85 - 18], [90, 95])
  await touch.tap([75, 85 - 18])
  await expect(page.getByTestId('pin-popover')).toHaveCount(0)
  await expect(deleteButton).toBeDisabled()
  await page.waitForTimeout(1200)
  expect(await stored(page, captureId)).toEqual(before)
  await page.keyboard.press('Shift+A')
  await expect(page.getByTestId('annotation-hint')).not.toHaveText('Annotations hidden')
  expect(await stored(page, captureId)).toEqual(before)
})
