import type { Page } from '@playwright/test'
import type { BirdbrainAPI } from '@shared/birdbrainApi'
import { test, expect } from './fixtures/electronApp'
import { createCase, seedTitledCapture } from './fixtures/seed'

// Selecting, moving and resizing need a real browser's hit test on the stage,
// so these run in the built app (#2532, #2533).

// The seeded screenshot is 100 x 100, smaller than the viewer, so Fit draws it
// at full size in the middle of the stage: one screen pixel is one image pixel.
const IMAGE_SIZE = 100

/** Opens a seeded Capture for annotating, and returns where its image is on screen. */
async function openForAnnotating(page: Page, name: string) {
  const caseId = await createCase(page, name)
  const title = `${name} Page`
  const captureId = await seedTitledCapture(page, caseId, 'https://example.com/select', title)
  await page.evaluate((id) => {
    window.location.hash = `/cases/${id}/captures`
  }, caseId)
  await page.locator('[role="button"]', { hasText: title }).first().click()
  await page.getByTestId('annotate-button').click({ timeout: 10000 })
  await expect(page.getByRole('button', { name: 'Redaction', exact: true })).toBeVisible({
    timeout: 10000
  })
  await page.getByRole('button', { name: 'Fit', exact: true }).click()

  const stage = page.locator('.konvajs-content').first()
  await expect(stage).toBeVisible()
  const box = await stage.boundingBox()
  if (!box) throw new Error('Konva stage has no bounding box')
  // Down to the whole pixel a mouse event reports.
  const left = Math.floor(box.x + (box.width - IMAGE_SIZE) / 2)
  const top = Math.floor(box.y + (box.height - IMAGE_SIZE) / 2)
  return { captureId, title, left, top }
}

/** Drags with the left button between two image points. */
async function drag(
  page: Page,
  origin: { left: number; top: number },
  from: [number, number],
  to: [number, number]
) {
  await page.mouse.move(origin.left + from[0], origin.top + from[1])
  await page.mouse.down()
  await page.mouse.move(origin.left + to[0], origin.top + to[1], { steps: 8 })
  await page.mouse.up()
}

/** The stored shapes, each as its kind and its box or ends, rounded to whole pixels. */
function stored(page: Page, captureId: string) {
  return page.evaluate(async (id) => {
    const { birdbrain } = window as unknown as { birdbrain: BirdbrainAPI }
    const { annotations } = await birdbrain.annotations.get(id)
    return (annotations?.shapes ?? []).map((s) => {
      if (s.kind === 'arrow') return [s.kind, ...[s.x1, s.y1, s.x2, s.y2].map(Math.round)]
      if (s.kind === 'pin') return [s.kind, Math.round(s.x), Math.round(s.y)]
      return [s.kind, ...[s.x, s.y, s.w, s.h].map(Math.round)]
    })
  }, captureId)
}

// Saving waits 800 ms after the last change, so each check polls.
const settled = { timeout: 5000 }

type Stored = Awaited<ReturnType<typeof stored>>

/** The stored shapes once two are there, after the save that follows the last change. */
async function storedPair(page: Page, captureId: string, other?: Stored): Promise<Stored> {
  let last: Stored = []
  await expect
    .poll(async () => {
      last = await stored(page, captureId)
      return last.length === 2 && JSON.stringify(last) !== JSON.stringify(other)
    }, settled)
    .toBe(true)
  return last
}

/** Each shape's position minus where it was, x and y. */
function shift(before: Stored, after: Stored) {
  return after.map((s, i) => [
    Number(s[1]) - Number(before[i][1]),
    Number(s[2]) - Number(before[i][2])
  ])
}

test('selects two Redactions with a box, moves, nudges, deletes and undoes them', async ({
  page
}) => {
  const at = await openForAnnotating(page, 'Annotation select E2E')
  const { captureId } = at

  await page.getByRole('button', { name: 'Redaction', exact: true }).click()
  await drag(page, at, [10, 10], [30, 30])
  await drag(page, at, [50, 50], [80, 70])
  const drawn = await storedPair(page, captureId)

  // A box from empty space selects both.
  await page.getByRole('button', { name: 'Select', exact: true }).click()
  await drag(page, at, [2, 2], [90, 90])
  await expect(page.getByTestId('annotation-hint')).toHaveText(
    '2 selected. Drag to move. Delete removes.'
  )

  // Dragging one moves both by the same distance, and keeps their sizes.
  await drag(page, at, [20, 20], [40, 50])
  const moved = await storedPair(page, captureId, drawn)
  const [first, second] = shift(drawn, moved)
  expect(first).toEqual(second)
  // Within the pixel a scaled display can round a pointer position to.
  expect(Math.abs(first[0] - 20)).toBeLessThanOrEqual(1)
  expect(Math.abs(first[1] - 30)).toBeLessThanOrEqual(1)
  expect(moved.map((s) => s.slice(3))).toEqual(drawn.map((s) => s.slice(3)))

  // The arrow keys nudge 1 pixel, 10 with Shift, and stay on this Capture.
  await page.keyboard.press('ArrowRight')
  await page.keyboard.press('Shift+ArrowUp')
  const nudged = await storedPair(page, captureId, moved)
  expect(shift(moved, nudged)).toEqual([
    [1, -10],
    [1, -10]
  ])
  await expect(page.getByTestId('annotating-header')).toContainText(at.title)

  // Delete takes both, and the toast's Undo brings them back.
  await page.keyboard.press('Delete')
  const toastBox = page.getByTestId('annotation-delete-toast')
  await expect(toastBox).toContainText('2 annotations deleted')
  await expect.poll(() => stored(page, captureId), settled).toEqual([])
  await toastBox.getByRole('button', { name: /Undo/ }).click()
  await expect(toastBox).toBeHidden()
  await expect.poll(() => stored(page, captureId), settled).toEqual(nudged)
})

test('Shift-click adds and removes, and Ctrl+A selects every annotation', async ({ page }) => {
  const at = await openForAnnotating(page, 'Annotation shift E2E')
  const { captureId } = at
  await page.getByRole('button', { name: 'Redaction', exact: true }).click()
  await drag(page, at, [10, 10], [30, 30])
  await drag(page, at, [50, 50], [80, 70])
  await expect.poll(() => stored(page, captureId), settled).toHaveLength(2)
  await page.getByRole('button', { name: 'Select', exact: true }).click()

  const hint = page.getByTestId('annotation-hint')
  await page.mouse.click(at.left + 20, at.top + 20)
  await page.keyboard.down('Shift')
  await page.mouse.click(at.left + 60, at.top + 60)
  await page.keyboard.up('Shift')
  await expect(hint).toHaveText('2 selected. Drag to move. Delete removes.')
  await page.keyboard.down('Shift')
  await page.mouse.click(at.left + 20, at.top + 20)
  await page.keyboard.up('Shift')
  await expect(hint).toHaveText('Click to select. Drag to move.')

  await page.mouse.click(at.left + 95, at.top + 95)
  await page.keyboard.press('Control+a')
  await expect(hint).toHaveText('2 selected. Drag to move. Delete removes.')
  // The Capture list behind the editor selects no Captures.
  await expect(page.getByText(/^\d+ selected$/)).toHaveCount(0)
})

/** The last stored shape, once the save after the last change has a new one. */
async function storedLast(page: Page, captureId: string, before: Stored, count: number) {
  let last: Stored = []
  await expect
    .poll(async () => {
      last = await stored(page, captureId)
      return last.length === count && JSON.stringify(last) !== JSON.stringify(before)
    }, settled)
    .toBe(true)
  return last[last.length - 1]
}

test('resizes a rectangle from its corner, square with Shift, and reads out its size', async ({
  page
}) => {
  const at = await openForAnnotating(page, 'Annotation resize E2E')
  const { captureId } = at
  await page.getByRole('button', { name: 'Rectangle', exact: true }).click()

  // A drag shorter than 4 pixels draws nothing.
  await drag(page, at, [80, 10], [82, 11])
  await drag(page, at, [20, 20], [50, 40])
  const drawn = await storedLast(page, captureId, [], 1)
  const [, x, y, w, h] = drawn.map(Number)
  expect(await stored(page, captureId)).toHaveLength(1)

  // The rectangle just drawn is selected: its corner handle sits on the outline, 4 pixels
  // outside the 3 pixel stroke.
  const corner = { x: at.left + x + w + 5.5, y: at.top + y + h + 5.5 }
  await page.mouse.move(corner.x, corner.y)
  await page.mouse.down()
  await page.mouse.move(corner.x + 20, corner.y + 10, { steps: 6 })
  const readout = page.getByTestId('annotation-size-readout')
  await expect(readout).toHaveText(/^\d+ × \d+$/)
  const shown = (await readout.textContent())!.split(' × ').map(Number)
  await page.mouse.up()
  await expect(readout).toBeHidden()

  const resized = await storedLast(page, captureId, [drawn], 1)
  // The opposite corner stays; the size is what the readout showed.
  expect(resized.slice(0, 3)).toEqual(drawn.slice(0, 3))
  expect(resized.slice(3)).toEqual(shown)
  expect(Math.abs(Number(resized[3]) - (w + 20))).toBeLessThanOrEqual(1)
  expect(Math.abs(Number(resized[4]) - (h + 10))).toBeLessThanOrEqual(1)

  // With Shift the corner keeps it square, the larger side winning.
  const [, , , w2, h2] = resized.map(Number)
  const next = { x: at.left + x + w2 + 5.5, y: at.top + y + h2 + 5.5 }
  await page.mouse.move(next.x, next.y)
  await page.mouse.down()
  await page.keyboard.down('Shift')
  await page.mouse.move(next.x + 4, next.y - 6, { steps: 6 })
  await page.mouse.up()
  await page.keyboard.up('Shift')
  const squared = await storedLast(page, captureId, [resized], 1)
  expect(squared[3]).toEqual(squared[4])
  expect(squared.slice(0, 3)).toEqual(drawn.slice(0, 3))
})

test('snaps an arrow to 45 degrees with Shift, and drags its end', async ({ page }) => {
  const at = await openForAnnotating(page, 'Annotation arrow E2E')
  const { captureId } = at
  await page.getByRole('button', { name: 'Arrow', exact: true }).click()

  await page.mouse.move(at.left + 10, at.top + 80)
  await page.mouse.down()
  await page.keyboard.down('Shift')
  await page.mouse.move(at.left + 60, at.top + 86, { steps: 8 })
  await expect(page.getByTestId('annotation-size-readout')).toHaveText(/^\d+ px · 0°$/)
  await page.mouse.up()
  await page.keyboard.up('Shift')
  const drawn = await storedLast(page, captureId, [], 1)
  // Level: the end is on the tail's row.
  expect(drawn[4]).toEqual(drawn[2])

  // The arrow is selected; its end handle moves the point and leaves the tail.
  const [, x1, y1, x2, y2] = drawn.map(Number)
  await drag(page, at, [x2, y2], [x2 + 10, y2 - 30])
  const moved = await storedLast(page, captureId, [drawn], 1)
  expect(moved.slice(0, 3)).toEqual(['arrow', x1, y1])
  expect(Math.abs(Number(moved[3]) - (x2 + 10))).toBeLessThanOrEqual(1)
  expect(Math.abs(Number(moved[4]) - (y2 - 30))).toBeLessThanOrEqual(1)
})
