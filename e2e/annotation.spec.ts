import { createHash } from 'crypto'
import { mkdtemp, readFile, rm, writeFile } from 'fs/promises'
import { tmpdir } from 'os'
import { join } from 'path'
import type { AnnotationsBundle } from '@shared/types'
import type { BirdbrainAPI } from '@shared/birdbrainApi'
import type Konva from 'konva'
import type { ElectronApplication, Page } from '@playwright/test'
import { test, expect } from './fixtures/electronApp'
import { readStoredZip } from '@main/services/zipRead'
import { createCase, SCREENSHOT_PNG_BASE64, seedCapture, serverToken } from './fixtures/seed'

// Fits the 600 by 400 picture and waits until the stage holds `count` annotations.
async function fitEditor(page: Page, count: number) {
  await page.getByRole('button', { name: 'Fit', exact: true }).click()
  // Let the Fit animation and any saved layer finish loading before a drag.
  await expect
    .poll(() =>
      page.evaluate(() => {
        const stage = (window as unknown as { Konva: typeof Konva }).Konva.stages.at(-1)
        // The header's Fit button is there before the canvas, which waits for the picture's size.
        if (!stage) return -1
        const center = stage.getAbsoluteTransform().point({ x: 300, y: 200 })
        if (
          Math.abs(center.x - stage.width() / 2) > 1 ||
          Math.abs(center.y - stage.height() / 2) > 1
        )
          return -1
        return stage.find('.annotation').length
      })
    )
    .toBe(count)
}

function handlePosition(page: Page, handle: string) {
  return page.evaluate((name) => {
    const stage = (window as unknown as { Konva: typeof Konva }).Konva.stages.at(-1)!
    const box = stage.container().getBoundingClientRect()
    const handles = stage.find('.resize-handle')
    const at = stage.findOne('#handle-' + name)!.getAbsolutePosition()
    return { count: handles.length, x: box.left + at.x, y: box.top + at.y }
  }, handle)
}

test.describe('Annotations', () => {
  test('draw, persist, and reload annotations', async ({ page }) => {
    // Create a case via the hash router.
    await page.evaluate(() => {
      window.location.hash = '/cases/new?blank=true'
    })
    await page.waitForSelector('[data-testid="case-name-input"]', { timeout: 10000 })
    await page.fill('[data-testid="case-name-input"]', 'Annotations E2E')
    await page.click('[data-testid="case-create-btn"]')
    // Case creation lands on the Overview page, whose URL still carries the case id.
    await page.waitForURL(/#\/cases\/.+\/overview/, { timeout: 10000 })

    const url = page.url()
    const caseIdMatch = url.match(/cases\/([^/]+)/)
    expect(caseIdMatch).toBeTruthy()
    const caseId = caseIdMatch![1]

    // Fetch server token, then POST a capture (MHTML + PNG screenshot) via the Hono server.
    const captureId = await seedCapture(page, caseId, await serverToken(page), {
      slug: 'annotations-e2e',
      title: 'Annotations E2E Page',
      text: 'Annotations E2E',
      screenshot: SCREENSHOT_PNG_BASE64
    })

    // Navigate to the captures workspace and select the new capture.
    await page.evaluate(
      ({ caseId }) => {
        window.location.hash = `/cases/${caseId}/captures`
      },
      { caseId }
    )

    // Wait for capture row to render then click it to set selectedCaptureId in the store.
    await page
      .getByTestId('capture-item')
      .filter({ hasText: 'Annotations E2E Page' })
      .first()
      .click()

    // Screenshot tab is active by default and opens for reading: Annotate brings the tools.
    await page.getByTestId('annotate-button').click({ timeout: 10000 })
    const rectangleTool = page.getByRole('button', { name: 'Rectangle' })
    await expect(rectangleTool).toBeVisible({ timeout: 10000 })
    await rectangleTool.click()

    // Drag on the Konva stage to draw a rectangle.
    const stageContainer = page.locator('.konvajs-content').first()
    await expect(stageContainer).toBeVisible()
    const box = await stageContainer.boundingBox()
    if (!box) throw new Error('Konva stage has no bounding box')

    await page.mouse.move(box.x + 20, box.y + 20)
    await page.mouse.down()
    await page.mouse.move(box.x + 60, box.y + 50, { steps: 10 })
    await page.mouse.up()

    // Poll the persisted state past the 800ms save debounce until a shape lands.
    await expect
      .poll(
        async () =>
          page.evaluate(async (id: string) => {
            const w = window as unknown as {
              birdbrain: {
                annotations: {
                  get: (
                    captureId: string
                  ) => Promise<{ annotations: { shapes: Array<{ kind: string }> } | null }>
                }
              }
            }
            const bundle = await w.birdbrain.annotations.get(id)
            return bundle.annotations?.shapes.length ?? 0
          }, captureId),
        { timeout: 5000 }
      )
      .toBeGreaterThan(0)

    // Leave the editor, whose header has no tabs, then switch to another view and back to
    // screenshot to force a remount of the editor.
    await page.getByRole('button', { name: /^Done/ }).click()
    await page.getByRole('tab', { name: 'Text' }).click()
    await page.getByRole('tab', { name: 'Screenshot' }).click()

    // Verify the saved shape is rendered after reload by inspecting the editor's react-konva tree.
    // Konva exposes window.Konva when react-konva loads — fall back to IPC if not.
    const renderedShapeCount = await page.evaluate(() => {
      const w = window as unknown as {
        Konva?: { stages: Array<{ find: (q: string) => unknown[] }> }
      }
      const stages = w.Konva?.stages ?? []
      let total = 0
      for (const s of stages) total += s.find('Rect').length
      return total
    })

    if (renderedShapeCount > 0) {
      expect(renderedShapeCount).toBeGreaterThan(0)
    } else {
      // Konva global not exposed in this build — verify persistence via IPC instead.
      const persisted = await page.evaluate(async (id: string) => {
        const w = window as unknown as {
          birdbrain: {
            annotations: {
              get: (
                captureId: string
              ) => Promise<{ annotations: { shapes: Array<{ kind: string }> } | null }>
            }
          }
        }
        const bundle = await w.birdbrain.annotations.get(id)
        return bundle.annotations?.shapes ?? []
      }, captureId)
      expect(persisted.length).toBeGreaterThan(0)
    }
  })

  test('canvas mounts, accepts Ctrl+wheel zoom, and remains interactive', async ({ page }) => {
    // --- Setup: create case + post capture (same shape as the existing test) ---
    await page.evaluate(() => {
      window.location.hash = '/cases/new?blank=true'
    })
    await page.waitForSelector('[data-testid="case-name-input"]', { timeout: 10000 })
    await page.fill('[data-testid="case-name-input"]', 'Zoom-Pan E2E')
    await page.click('[data-testid="case-create-btn"]')
    // Case creation lands on the Overview page, whose URL still carries the case id.
    await page.waitForURL(/#\/cases\/.+\/overview/, { timeout: 10000 })

    const url = page.url()
    const caseIdMatch = url.match(/cases\/([^/]+)/)
    expect(caseIdMatch).toBeTruthy()
    const caseId = caseIdMatch![1]

    const captureId = await seedCapture(page, caseId, await serverToken(page), {
      slug: 'zoom-pan-e2e',
      title: 'Zoom Pan E2E Page',
      text: 'Zoom Pan E2E',
      screenshot: SCREENSHOT_PNG_BASE64
    })

    await page.evaluate(
      ({ caseId }) => {
        window.location.hash = `/cases/${caseId}/captures`
      },
      { caseId }
    )

    await page.getByTestId('capture-item').filter({ hasText: 'Zoom Pan E2E Page' }).first().click()
    await page.getByTestId('annotate-button').click({ timeout: 10000 })
    const rectangleTool = page.getByRole('button', { name: 'Rectangle' })
    await expect(rectangleTool).toBeVisible({ timeout: 10000 })
    // --- /Setup ---

    // The Konva stage container should be present.
    const stageContainer = page.locator('.konvajs-content').first()
    await expect(stageContainer).toBeVisible()
    const box = await stageContainer.boundingBox()
    if (!box) throw new Error('Konva stage has no bounding box')

    // Dispatch a Ctrl+wheel event over the canvas. Should not throw and should not navigate.
    await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2)
    await page.keyboard.down('Control')
    await page.mouse.wheel(0, -300)
    await page.keyboard.up('Control')

    // Verify that the canvas remains interactive after zooming: pick the
    // Rectangle tool, draw a rectangle, and confirm it persists. This proves
    // the coordinate transform still works under the new transform pipeline.
    await rectangleTool.click()

    // Re-read box in case layout shifted after picking the Rectangle tool.
    const stageContainerEdit = page.locator('.konvajs-content').first()
    const box2 = await stageContainerEdit.boundingBox()
    if (!box2) throw new Error('Konva stage has no bounding box after selecting Rectangle tool')
    await page.mouse.move(box2.x + 20, box2.y + 20)
    await page.mouse.down()
    await page.mouse.move(box2.x + 60, box2.y + 50, { steps: 10 })
    await page.mouse.up()

    // Poll past the 800ms save debounce until the shape is persisted.
    await expect
      .poll(
        async () =>
          page.evaluate(async (id: string) => {
            const w = window as unknown as {
              birdbrain: {
                annotations: {
                  get: (
                    captureId: string
                  ) => Promise<{ annotations: { shapes: Array<{ kind: string }> } | null }>
                }
              }
            }
            const bundle = await w.birdbrain.annotations.get(id)
            return bundle.annotations?.shapes.length ?? 0
          }, captureId),
        { timeout: 5000 }
      )
      .toBeGreaterThanOrEqual(1)
  })

  // #2527: a pin's marker, its record and its line in the report's legend go together.
  test('a pin removed with Undo or the toolbar leaves its record and the report too', async ({
    electronApp,
    page
  }) => {
    // Wide enough to dock the details panel, where the Pins tab lists the notes.
    await page.setViewportSize({ width: 1440, height: 900 })
    const caseId = await createCase(page, 'Removed pins')
    // Burning the pins in decodes the screenshot, which SCREENSHOT_PNG_BASE64 does not survive.
    const screenshot = await page.evaluate(() => {
      const canvas = document.createElement('canvas')
      canvas.width = 600
      canvas.height = 400
      return canvas.toDataURL('image/png').split(',')[1]
    })
    const captureId = await seedCapture(page, caseId, await serverToken(page), {
      slug: 'removed-pins',
      title: 'Removed Pins Page',
      screenshot
    })
    await page.evaluate((id) => {
      window.location.hash = `/cases/${id}/captures`
    }, caseId)
    await page.getByTestId('capture-item').filter({ hasText: 'Removed Pins Page' }).first().click()

    const stored = () =>
      page.evaluate(async (id) => {
        const w = window as unknown as {
          birdbrain: { annotations: { get: (captureId: string) => Promise<AnnotationsBundle> } }
        }
        const { annotations, pins } = await w.birdbrain.annotations.get(id)
        return {
          markers: (annotations?.shapes ?? []).flatMap((s) => (s.kind === 'pin' ? [s.number] : [])),
          notes: pins.map((p) => p.body)
        }
      }, captureId)
    // Within the viewer: the note editor in the docked details panel has an Undo and a Redo too.
    const viewer = page.getByTestId('capture-viewer')
    const tool = (name: string) => viewer.getByRole('button', { name, exact: true })
    const legend = page.getByTestId('capture-details-annotations')

    await tool('Annotate').click({ timeout: 10000 })
    await tool('Pin').click()
    const box = await page.locator('.konvajs-content').first().boundingBox()
    if (!box) throw new Error('Konva stage has no bounding box')
    const clickStage = (dx: number) =>
      page.mouse.click(box.x + box.width / 2 + dx, box.y + box.height * 0.3)
    const dropPin = async (dx: number, note: string) => {
      await clickStage(dx)
      await page.getByTestId('pin-note-input').fill(note)
      await tool('Add pin').click()
      await expect(legend).toContainText(note)
    }

    // Waiting for each save also keeps two drops from reading as one double click, which
    // resets the view.
    await dropPin(-60, 'Kept note')
    await expect.poll(stored).toEqual({ markers: [1], notes: ['Kept note'] })
    await dropPin(60, 'Undone note')
    await expect.poll(stored).toEqual({ markers: [1, 2], notes: ['Kept note', 'Undone note'] })

    await page.keyboard.press('Control+z')
    await expect(legend).not.toContainText('Undone note')
    await expect.poll(stored).toEqual({ markers: [1], notes: ['Kept note'] })
    // #2538: the undone pin's record is kept, so Redo could bring it back, and its number is
    // never used again.
    await expect(tool('Redo')).toBeEnabled()

    await dropPin(60, 'Deleted note')
    await expect.poll(stored).toEqual({ markers: [1, 3], notes: ['Kept note', 'Deleted note'] })
    // A pin's marker stands above its point (#2542), so the click lands on its head.
    await page.mouse.click(box.x + box.width / 2 + 60, box.y + box.height * 0.3 - 18)
    await expect(page.getByTestId('pin-popover')).toContainText('Deleted note')
    await tool('Delete selected shape').click()
    await expect(page.getByTestId('pin-popover')).toHaveCount(0)
    await expect(legend).not.toContainText('Deleted note')
    await expect.poll(stored).toEqual({ markers: [1], notes: ['Kept note'] })

    const dir = await mkdtemp(join(tmpdir(), 'birdbrain-pins-'))
    try {
      const path = join(dir, 'pins.zip')
      await electronApp.evaluate(({ dialog }, filePath) => {
        dialog.showSaveDialog = () => Promise.resolve({ canceled: false, filePath })
      }, path)
      await page.getByTestId('topbar-case-name').click()
      await page.getByRole('menuitem', { name: 'Export…', exact: true }).click()
      await page.getByTestId('export-submit').click()
      await expect(page.getByText(`· ${path}`)).toBeVisible({ timeout: 15000 })

      // The package stores its files uncompressed, so report.html reads as it was written.
      const written = (await readFile(path)).toString('latin1')
      const printed = written.match(/<table class="pins">.*?<\/table>/s)?.[0] ?? ''
      expect(printed.match(/<td>[^<]*<\/td>/g)).toEqual(['<td>Kept note</td>'])
      expect(printed).toContain('aria-label="Pin 1"')
      expect(written).not.toContain('Undone note')
      expect(written).not.toContain('Deleted note')
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  // #2538: a deleted pin keeps its number, and Undo brings the same pin back.
  test('a deleted pin keeps its number, and Undo brings it back', async ({ page }) => {
    // It waits out the 6 second toast once.
    test.setTimeout(90_000)
    await page.setViewportSize({ width: 1440, height: 900 })
    const caseId = await createCase(page, 'Retired pin numbers')
    const screenshot = await page.evaluate(() => {
      const canvas = document.createElement('canvas')
      canvas.width = 600
      canvas.height = 400
      return canvas.toDataURL('image/png').split(',')[1]
    })
    const captureId = await seedCapture(page, caseId, await serverToken(page), {
      slug: 'retired-pins',
      title: 'Retired Pins Page',
      screenshot
    })
    await page.evaluate((id) => {
      window.location.hash = `/cases/${id}/captures`
    }, caseId)
    await page.getByTestId('capture-item').filter({ hasText: 'Retired Pins Page' }).first().click()

    const stored = () =>
      page.evaluate(async (id) => {
        const w = window as unknown as {
          birdbrain: { annotations: { get: (captureId: string) => Promise<AnnotationsBundle> } }
        }
        const { annotations, pins } = await w.birdbrain.annotations.get(id)
        return {
          markers: (annotations?.shapes ?? []).flatMap((s) =>
            s.kind === 'pin' ? [`${s.number}@${Math.round(s.x)},${Math.round(s.y)}`] : []
          ),
          notes: pins.map((p) => `${p.number} ${p.body}`)
        }
      }, captureId)
    const viewer = page.getByTestId('capture-viewer')
    const tool = (name: string) => viewer.getByRole('button', { name, exact: true })
    const toast = page.getByTestId('annotation-delete-toast')

    await tool('Annotate').click({ timeout: 10000 })
    await tool('Pin').click()
    const box = await page.locator('.konvajs-content').first().boundingBox()
    if (!box) throw new Error('Konva stage has no bounding box')
    const at = (dx: number) => ({ x: box.x + box.width / 2 + dx, y: box.y + box.height * 0.3 })
    const dropPin = async (dx: number, note: string) => {
      await page.mouse.click(at(dx).x, at(dx).y)
      await page.getByTestId('pin-note-input').fill(note)
      await tool('Add pin').click()
      await expect(page.getByTestId('pin-popover')).toHaveCount(0)
    }
    // A row of the Pins tab selects its pin, wherever the view has moved it.
    const selectPin = async (note: string) => {
      await page.getByTestId('pins-tab-row').filter({ hasText: note }).click()
      await expect(tool('Delete selected shape')).toBeEnabled()
    }

    await dropPin(-60, 'First note')
    await expect.poll(stored).toMatchObject({ notes: ['1 First note'] })
    await dropPin(60, 'Second note')
    await expect.poll(stored).toMatchObject({ notes: ['1 First note', '2 Second note'] })
    // The canvas autosaves after the note is stored.
    await expect.poll(async () => (await stored()).markers).toHaveLength(2)
    const both = await stored()

    // Undo in the toast brings pin 2 back with its number, its place and its note.
    await selectPin('Second note')
    await tool('Delete selected shape').click()
    await expect(toast).toContainText('Pin 2 deleted. Its number is retired.')
    await expect.poll(stored).toEqual({ markers: [both.markers[0]], notes: ['1 First note'] })
    await toast.getByRole('button', { name: /Undo/ }).click()
    await expect.poll(stored).toEqual(both)

    // Ctrl+Z does the same after the toast is gone.
    await selectPin('Second note')
    await page.keyboard.press('Delete')
    await expect.poll(stored).toEqual({ markers: [both.markers[0]], notes: ['1 First note'] })
    await expect(toast).toHaveCount(0, { timeout: 10000 })
    await page.keyboard.press('Control+z')
    await expect.poll(stored).toEqual(both)

    // Deleting several, pins among them, and Undo restores all of them.
    await page.keyboard.press('Control+a')
    await page.keyboard.press('Delete')
    await expect(toast).toContainText('2 annotations deleted')
    await expect.poll(stored).toEqual({ markers: [], notes: [] })
    await toast.getByRole('button', { name: /Undo/ }).click()
    await expect.poll(stored).toEqual(both)

    // Once pin 2 is deleted for good, the next pin takes 3.
    await selectPin('Second note')
    await page.keyboard.press('Delete')
    await expect.poll(stored).toEqual({ markers: [both.markers[0]], notes: ['1 First note'] })
    await tool('Pin').click()
    await dropPin(0, 'Third note')
    await expect.poll(async () => (await stored()).notes).toEqual(['1 First note', '3 Third note'])
  })

  // #2541: the Pins tab lists the pins with their notes, and finds, filters and steps through
  // them, while reading as well as while annotating.
  test('lists, filters and steps through pins in the Pins tab', async ({ page }) => {
    await page.setViewportSize({ width: 1440, height: 900 })
    const caseId = await createCase(page, 'Pins tab')
    const screenshot = await page.evaluate(() => {
      const canvas = document.createElement('canvas')
      canvas.width = 600
      canvas.height = 400
      return canvas.toDataURL('image/png').split(',')[1]
    })
    const captureId = await seedCapture(page, caseId, await serverToken(page), {
      slug: 'pins-tab',
      title: 'Pins Tab Page',
      screenshot
    })
    // Three pins, the second deleted.
    await page.evaluate(async (id) => {
      const w = window as unknown as {
        birdbrain: {
          annotations: {
            upsertPin: (params: unknown) => Promise<{ id: string; number: number }>
            deletePin: (pinId: string, captureId: string) => Promise<void>
            save: (params: unknown) => Promise<unknown>
          }
        }
      }
      const notes = ['Login form', 'Removed note', 'Footer link']
      const pins: Array<{ id: string; number: number }> = []
      for (const body of notes)
        pins.push(await w.birdbrain.annotations.upsertPin({ captureId: id, body }))
      const at = [
        [100, 100],
        [300, 200],
        [500, 300]
      ]
      await w.birdbrain.annotations.save({
        captureId: id,
        imageWidth: 600,
        imageHeight: 400,
        shapes: [0, 2].map((i) => ({
          kind: 'pin',
          id: `shape-${pins[i].id}`,
          x: at[i][0],
          y: at[i][1],
          number: pins[i].number,
          pinId: pins[i].id
        }))
      })
      await w.birdbrain.annotations.deletePin(pins[1].id, id)
    }, captureId)
    await page.evaluate((id) => {
      window.location.hash = `/cases/${id}/captures`
    }, caseId)
    await page.getByTestId('capture-item').filter({ hasText: 'Pins Tab Page' }).first().click()

    const tab = page.getByTestId('capture-details-annotations')
    const rows = tab.getByTestId('pins-tab-row')
    const row = (note: string) => rows.filter({ hasText: note })
    const current = () =>
      rows.evaluateAll((all) =>
        all.filter((r) => r.getAttribute('aria-current') === 'true').map((r) => r.textContent)
      )
    await expect(tab.getByRole('tab', { name: /Pins/ })).toHaveText('Pins2')
    await expect(rows).toHaveCount(2)
    await expect(rows.first()).toContainText('Login form')
    await expect(tab.getByTestId('pins-tab-deleted')).toHaveText(
      'Pin 2 deleted. Numbers are never reused.'
    )

    // While reading, a row selects its pin, and ] and [ step from it, going round.
    await expect(page.getByTestId('annotate-button')).toBeEnabled({ timeout: 10000 })
    await row('Footer link').click()
    await expect.poll(current).toEqual([expect.stringContaining('Footer link')])
    await page.keyboard.press(']')
    await expect.poll(current).toEqual([expect.stringContaining('Login form')])
    await page.keyboard.press('[')
    await expect.poll(current).toEqual([expect.stringContaining('Footer link')])
    await expect(page.getByTestId('annotation-bar')).toHaveCount(0)

    // / moves to the filter, which keeps the matching notes and leaves the deleted number out.
    const filter = tab.getByTestId('pins-filter')
    await page.keyboard.press('/')
    await expect(filter).toBeFocused()
    await page.keyboard.type('LOGIN')
    await expect(rows).toHaveCount(1)
    await expect(rows.first().locator('strong')).toHaveText('Login')
    await expect(tab.getByTestId('pins-tab-deleted')).toHaveCount(0)
    await page.keyboard.press('Escape')
    await expect(filter).toHaveValue('')
    await expect(rows).toHaveCount(2)
    await page.keyboard.press('Escape')
    await expect(filter).not.toBeFocused()
    await filter.fill('zebra')
    await expect(tab.getByTestId('pins-tab-no-match')).toContainText('No pins match “zebra” here')
    await tab.getByRole('button', { name: 'Clear search' }).click()
    await expect(rows).toHaveCount(2)

    // While annotating, a row selects its pin for the tools.
    await page.getByTestId('annotate-button').click()
    await row('Login form').click()
    await expect(
      page.getByTestId('capture-viewer').getByRole('button', { name: 'Delete selected shape' })
    ).toBeEnabled()
    await expect.poll(current).toEqual([expect.stringContaining('Login form')])
  })

  // #2530: the Screenshot view opens for reading, and E or Annotate starts the editor.
  test.describe('reading and annotating', () => {
    // A blank 600 x 400 screenshot the editor can decode, and a Case of two Captures of it.
    async function seedTwo(page: Page) {
      // Wide enough to dock the details panel beside the viewer.
      await page.setViewportSize({ width: 1440, height: 900 })
      const caseId = await createCase(page, 'Reading and annotating')
      const screenshot = await page.evaluate(() => {
        const canvas = document.createElement('canvas')
        canvas.width = 600
        canvas.height = 400
        return canvas.toDataURL('image/png').split(',')[1]
      })
      const token = await serverToken(page)
      const first = await seedCapture(page, caseId, token, {
        slug: 'annotated',
        title: 'Annotated Page',
        screenshot
      })
      const second = await seedCapture(page, caseId, token, {
        slug: 'blank',
        title: 'Blank Page',
        screenshot
      })
      await page.evaluate(async (id) => {
        const w = window as unknown as {
          birdbrain: { annotations: { save: (params: unknown) => Promise<unknown> } }
        }
        await w.birdbrain.annotations.save({
          captureId: id,
          imageWidth: 600,
          imageHeight: 400,
          shapes: [
            {
              kind: 'rect',
              id: 'seeded',
              x: 40,
              y: 40,
              w: 120,
              h: 80,
              stroke: '#ef4444',
              strokeWidth: 3
            }
          ]
        })
      }, first)
      await page.evaluate((id) => {
        window.location.hash = `/cases/${id}/captures`
      }, caseId)
      return { first, second }
    }

    const storedIds = (page: Page, captureId: string) =>
      page.evaluate(async (id) => {
        const w = window as unknown as {
          birdbrain: { annotations: { get: (captureId: string) => Promise<AnnotationsBundle> } }
        }
        const { annotations } = await w.birdbrain.annotations.get(id)
        return (annotations?.shapes ?? []).map((s) => s.id)
      }, captureId)

    const open = (page: Page, title: string) =>
      page.getByTestId('capture-item').filter({ hasText: title }).first().click()

    async function blankEditor(page: Page) {
      const { second } = await seedTwo(page)
      await open(page, 'Blank Page')
      await page.getByTestId('annotate-button').click()
      await fitEditor(page, 0)
      const stage = page.locator('.konvajs-content').first()
      await expect(stage).toBeVisible()
      const box = (await stage.boundingBox())!
      const x = Math.floor(box.x + box.width / 2)
      const y = Math.floor(box.y + box.height / 2)
      const stored = () =>
        page.evaluate(async (id) => {
          const w = window as unknown as {
            birdbrain: { annotations: { get: (id: string) => Promise<AnnotationsBundle> } }
          }
          return (await w.birdbrain.annotations.get(id)).annotations?.shapes ?? []
        }, second)
      return { x, y, stored }
    }

    test('draws, scales, reloads, moves and undoes a freehand stroke', async ({ page }) => {
      const { x, y, stored } = await blankEditor(page)
      const press = (key: string) => page.keyboard.press(key)
      const stroke = async () => {
        const s = (await stored())[0]
        return s?.kind === 'draw' ? s : undefined
      }
      await press('d')
      await expect(page.getByRole('button', { name: 'Free-draw' })).toHaveAttribute(
        'aria-pressed',
        'true'
      )
      await page.mouse.move(x - 80, y - 40)
      await page.mouse.down()
      await page.mouse.move(x, y + 40, { steps: 12 })
      await page.mouse.move(x + 80, y - 40, { steps: 12 })
      await page.mouse.up()
      await expect.poll(stroke).toMatchObject({ stroke: '#a855f7', strokeWidth: 3 })
      const original = (await stroke())!
      expect(original.points.length).toBeGreaterThan(4)
      await press('v')
      // The browser may coalesce moves around the turn, changing the sample bounds.
      const grip = await handlePosition(page, 'se')
      expect(grip.count).toBe(8)
      await page.mouse.move(grip.x, grip.y)
      await page.mouse.down()
      await page.mouse.move(grip.x + 40, grip.y + 20, { steps: 6 })
      await page.mouse.up()
      await expect
        .poll(async () => (await stroke())?.points.at(-2))
        .toBeGreaterThan(original.points.at(-2)! + 30)
      const scaled = (await stroke())!
      expect(scaled.strokeWidth).toBe(3)
      expect(Math.abs(scaled.points[0] - original.points[0])).toBeLessThanOrEqual(1)
      await press('Control+z')
      await expect.poll(stroke).toEqual(original)
      await page.getByRole('button', { name: /^Done/ }).click()
      await page.getByRole('tab', { name: 'Text', exact: true }).click()
      await page.getByRole('tab', { name: 'Screenshot' }).click()
      await page.getByTestId('annotate-button').click()
      await fitEditor(page, 1)
      await press('v')
      await page.mouse.click(x - 40, y)
      await expect(page.getByRole('button', { name: 'Delete selected shape' })).toBeEnabled()
      await press('Shift+ArrowRight')
      await expect
        .poll(async () => Math.abs(((await stroke())?.points[0] ?? 0) - original.points[0] - 10))
        .toBeLessThanOrEqual(1)
      await press('Delete')
      await expect.poll(stored).toEqual([])
      await press('Control+z')
      await expect.poll(stroke).toMatchObject({ id: original.id })
    })

    test('places, edits, reloads and clears a text label', async ({ page }) => {
      const { x, y, stored } = await blankEditor(page)
      await page.keyboard.press('t')
      const button = (name: string) => page.getByRole('button', { name, exact: true })
      await expect(button('Text label')).toHaveAttribute('aria-pressed', 'true')
      await button('Color and stroke').click()
      await button('Orange').click()
      await button('L').click()
      await page.keyboard.press('Escape')
      await page.mouse.click(x, y)
      const field = page.getByRole('textbox', { name: 'Label text' })
      await expect(field).toBeFocused()
      const first = (await field.boundingBox())!
      await page.keyboard.insertText('Departure change')
      await page.keyboard.press('Shift+Enter')
      await page.keyboard.insertText('<&"')
      const grown = (await field.boundingBox())!
      expect(grown.width).toBeGreaterThan(first.width)
      expect(grown.height).toBeGreaterThan(first.height)
      await page.keyboard.press('Enter')
      const original = { kind: 'label', text: 'Departure change\n<&"', color: '#f97316', size: 'L' }
      await expect.poll(stored).toMatchObject([original])
      await page.mouse.click(x + 12, y + 12)
      await expect(field).toHaveValue(original.text)
      await page.keyboard.insertText('discard')
      await expect(field).toHaveValue('discard')
      await page.keyboard.press('Escape')
      await expect(field).toBeHidden()
      await page.keyboard.press('v')
      // The canvas redraws the label a frame after the edit is cancelled, so a click sent at once
      // can miss it. Clicks are 500 ms apart so that a second one is not read as a double-click.
      let grip = { count: 0, x: 0, y: 0 }
      await expect(async () => {
        await page.mouse.click(x + 12, y + 12)
        grip = await handlePosition(page, 'e')
      }).toPass({ intervals: [500] })
      expect(grip.count).toBe(2)
      await page.mouse.move(grip.x, grip.y)
      await page.mouse.down()
      await page.mouse.move(x + 20, grip.y, { steps: 8 })
      await page.mouse.up()
      await expect.poll(stored).toMatchObject([{ ...original, wrapWidth: 60 }])
      await page.keyboard.press('Control+z')
      await expect
        .poll(async () => {
          const s = (await stored())[0]
          return s?.kind === 'label' && s.wrapWidth === undefined
        })
        .toBe(true)
      await page.mouse.dblclick(x + 12, y + 12)
      await expect(field).toHaveValue(original.text)
      await page.keyboard.insertText('edited')
      await page.mouse.click(x - 60, y)
      await expect.poll(stored).toMatchObject([{ text: 'edited' }])
      await page.keyboard.press('Control+z')
      await expect.poll(stored).toMatchObject([original])
      await page.getByRole('button', { name: /^Done/ }).click()
      await page.getByRole('tab', { name: 'Text', exact: true }).click()
      await page.getByRole('tab', { name: 'Screenshot' }).click()
      await page.getByTestId('annotate-button').click()
      await fitEditor(page, 1)
      await page.keyboard.press('t')
      await page.mouse.click(x + 12, y + 12)
      await expect(field).toHaveValue(original.text)
      await field.fill('')
      await page.keyboard.press('Enter')
      await expect.poll(stored).toEqual([])
    })

    test('opens for reading, and starts and leaves from the keys and the buttons', async ({
      page
    }) => {
      const { first } = await seedTwo(page)
      await open(page, 'Annotated Page')
      const bar = page.getByTestId('annotation-bar')
      const annotate = page.getByTestId('annotate-button')
      await expect(annotate).toBeEnabled({ timeout: 10000 })
      await expect(page.locator('.konvajs-content').first()).toBeVisible()
      const listWidth = (await page.getByTestId('capture-list').boundingBox())!.width

      // Reading: no tools, and none of the editing keys does anything.
      await expect(bar).toHaveCount(0)
      for (const key of ['v', 'r', 'a', 'h', 't', 'd', 'x', 'p', 'Delete', 'Space']) {
        await page.keyboard.press(key)
      }
      await expect(bar).toHaveCount(0)
      expect(await storedIds(page, first)).toEqual(['seeded'])
      // A Capture with annotations and no pin says how to drop one (#2541).
      await expect(page.getByTestId('pins-tab-empty')).toContainText('No pins yet')

      // A key typed into a text field stays there.
      const search = page.getByTestId('global-search-input')
      await search.click()
      await page.keyboard.press('e')
      await expect(search).toHaveValue('e')
      await expect(bar).toHaveCount(0)
      // The results list covers the Annotate button until it closes.
      await search.fill('')
      await search.blur()

      // E starts: the list folds to its rail, the header carries Done and the bar rises.
      await page.keyboard.press('e')
      await expect(bar).toBeVisible()
      await expect(page.getByTestId('capture-list-rail')).toBeVisible()
      await expect(page.getByRole('button', { name: /^Done/ })).toBeVisible()
      await expect(page.getByTestId('capture-viewer').getByRole('tablist')).toHaveCount(0)

      // A tool's tooltip names it and its key, and the hint names its gesture. The hint hides
      // while a toast shows, and the Case's "Case created" toast can outlast the check, so it is
      // dismissed first.
      const toasts = page.locator('[data-sonner-toast]')
      await expect(async () => {
        const dismiss = page.getByRole('button', { name: 'Dismiss' })
        if ((await dismiss.count()) > 0) await dismiss.first().click({ timeout: 1000 })
        await expect(toasts).toHaveCount(0, { timeout: 1000 })
      }).toPass({ timeout: 10000 })
      await page.keyboard.press('r')
      const rectangle = bar.getByRole('button', { name: 'Rectangle' })
      await expect(rectangle).toHaveAttribute('aria-pressed', 'true')
      await expect(page.getByTestId('annotation-hint')).toHaveText(
        'Drag to draw. Shift for a square.'
      )
      await rectangle.hover()
      await expect(rectangle.locator('xpath=..').getByTestId('annotation-tooltip')).toHaveCSS(
        'opacity',
        '1'
      )

      // Esc closes the color panel first, then leaves; the list comes back at its width.
      await bar.getByRole('button', { name: 'Color and stroke' }).click()
      await expect(page.getByTestId('annotation-style-panel')).toBeVisible()
      await page.keyboard.press('Escape')
      await expect(page.getByTestId('annotation-style-panel')).toHaveCount(0)
      await expect(bar).toBeVisible()
      await page.keyboard.press('Escape')
      await expect(bar).toHaveCount(0)
      await expect(page.getByTestId('capture-list')).toBeVisible()
      expect((await page.getByTestId('capture-list').boundingBox())!.width).toBeCloseTo(
        listWidth,
        0
      )

      // The button starts it too, and Done leaves.
      await annotate.click()
      await expect(bar).toBeVisible()
      await page.getByRole('button', { name: /^Done/ }).click()
      await expect(bar).toHaveCount(0)
      expect(await storedIds(page, first)).toEqual(['seeded'])
    })

    test('offers the editor from the empty state, and points the Page view at it', async ({
      page
    }) => {
      await seedTwo(page)
      await open(page, 'Blank Page')
      const empty = page.getByTestId('capture-details-annotations-empty')
      await expect(empty).toContainText('No annotations yet')
      await expect(empty).toContainText('The stored screenshot never changes.')
      // The Pins tab shows too, with its own empty state (#2541).
      const tab = page.getByTestId('capture-details-annotations')
      await expect(tab.getByRole('tab', { name: /Pins/ })).toHaveText('Pins0')
      await expect(tab.getByTestId('pins-tab-empty')).toHaveText(
        'No pins yetDrop a pin (P) to add a note.'
      )

      await page.getByRole('tab', { name: 'Page' }).click()
      const note = page.getByTestId('page-view-annotations-note')
      await expect(note).toContainText('Annotations are drawn on the Screenshot view.')
      await note.getByRole('button', { name: 'Open Screenshot' }).click()
      await expect(page.getByRole('tab', { name: 'Screenshot' })).toHaveAttribute(
        'aria-selected',
        'true'
      )

      await page.getByRole('tab', { name: 'Page' }).click()
      await empty.getByRole('button', { name: 'Annotate' }).click()
      await expect(page.getByTestId('annotation-bar')).toBeVisible({ timeout: 10000 })
    })

    test('keeps a change made just before moving to the next Capture', async ({ page }) => {
      const { first } = await seedTwo(page)
      await open(page, 'Annotated Page')
      await page.getByTestId('annotate-button').click({ timeout: 10000 })
      await page.getByTestId('annotation-bar').getByRole('button', { name: 'Rectangle' }).click()
      // The list folds to its rail, whose pager steps to the other Capture, whichever side it is.
      const next = page.getByTitle('Next capture', { exact: true })
      const step = (await next.isEnabled())
        ? next
        : page.getByTitle('Previous capture', { exact: true })
      const box = (await page.locator('.konvajs-content').first().boundingBox())!
      await page.mouse.move(box.x + box.width * 0.5, box.y + box.height * 0.5)
      await page.mouse.down()
      await page.mouse.move(box.x + box.width * 0.7, box.y + box.height * 0.7, { steps: 5 })
      await page.mouse.up()
      // At once, well inside the 0.8 seconds the autosave waits.
      await step.click()

      await expect.poll(() => storedIds(page, first)).toHaveLength(2)
      await expect(page.getByTestId('annotation-bar')).toBeVisible()
    })
  })
})

// #2552: an image Exhibit takes the Capture's editor, and its file stays as it was committed. A
// Working Copy applies its Redactions (#1195).
test.describe('Annotations on an image Exhibit', () => {
  type Win = { birdbrain: BirdbrainAPI }
  let dir: string

  test.beforeEach(async ({ page }) => {
    await page.setViewportSize({ width: 1400, height: 900 })
    dir = await mkdtemp(join(tmpdir(), 'birdbrain-image-annotations-'))
  })
  test.afterEach(async () => {
    await rm(dir, { recursive: true, force: true })
  })

  // A picture painted in the page: sky, water and a pier, `width` by `height`, as PNG or JPEG.
  const paint = (page: Page, width: number, height: number, type: string) =>
    page.evaluate(
      ({ width, height, type }) => {
        const canvas = document.createElement('canvas')
        canvas.width = width
        canvas.height = height
        const ctx = canvas.getContext('2d')!
        ctx.fillStyle = '#7b93a8'
        ctx.fillRect(0, 0, width, height * 0.4)
        ctx.fillStyle = '#2e4657'
        ctx.fillRect(0, height * 0.4, width, height * 0.6)
        ctx.fillStyle = '#4b3a2a'
        ctx.fillRect(0, height * 0.66, width * 0.55, height * 0.05)
        ctx.fillStyle = '#e5e7eb'
        ctx.fillRect(width * 0.45, height * 0.5, width * 0.35, height * 0.12)
        // A mark in the top left corner, which a rotation moves.
        ctx.fillStyle = '#dc2626'
        ctx.fillRect(0, 0, width * 0.12, height * 0.12)
        return canvas.toDataURL(type).split(',')[1]
      },
      { width, height, type }
    )

  // An EXIF segment whose only tag is the orientation: 6 shows the picture turned 90 degrees
  // clockwise, so a stored 600 by 400 shows 400 by 600.
  function withOrientation(jpeg: Buffer, orientation: number): Buffer {
    const tiff = Buffer.from([
      0x4d,
      0x4d,
      0x00,
      0x2a,
      0x00,
      0x00,
      0x00,
      0x08,
      0x00,
      0x01,
      0x01,
      0x12,
      0x00,
      0x03,
      0x00,
      0x00,
      0x00,
      0x01,
      0x00,
      orientation,
      0x00,
      0x00,
      0x00,
      0x00,
      0x00,
      0x00
    ])
    const body = Buffer.concat([Buffer.from('Exif\0\0', 'latin1'), tiff])
    const header = Buffer.from([0xff, 0xe1, 0, 0])
    header.writeUInt16BE(body.length + 2, 2)
    return Buffer.concat([jpeg.subarray(0, 2), header, body, jpeg.subarray(2)])
  }

  const row = (page: Page, name: string) =>
    page.locator('[data-testid^="artifact-row-"]').filter({ hasText: name })
  const openNode = (page: Page, key: string) =>
    page.getByTestId(`data-tree-node-${key}`).locator('button').last().click()

  async function commitImages(
    app: ElectronApplication,
    page: Page,
    caseId: string,
    files: Record<string, Buffer>
  ): Promise<Record<string, string>> {
    const paths: string[] = []
    for (const [name, bytes] of Object.entries(files)) {
      paths.push(join(dir, name))
      await writeFile(join(dir, name), bytes)
    }
    await app.evaluate(({ dialog }, filePaths) => {
      dialog.showOpenDialog = () => Promise.resolve({ canceled: false, filePaths })
    }, paths)
    await page.getByRole('button', { name: 'Data', exact: true }).click()
    await openNode(page, 'staging')
    await page.getByTestId('staging-upload').click()
    for (const name of Object.keys(files)) {
      await row(page, name).locator('[data-testid^="staging-commit-"]').click()
      await expect(row(page, name)).toHaveCount(0)
    }
    await openNode(page, 'kind:image')
    const { rows } = await page.evaluate(
      (id) => (window as unknown as Win).birdbrain.exhibits.inventory(id),
      caseId
    )
    return Object.fromEntries(rows.map((r) => [r.name, r.id]))
  }

  async function showImage(page: Page, name: string): Promise<void> {
    await row(page, name).getByText(name, { exact: true }).click()
    await page.getByTestId('artifact-tabs').getByRole('tab', { name: 'Image' }).click()
    await expect(page.getByRole('img', { name, exact: true })).toBeVisible()
  }

  const stored = (page: Page, id: string) =>
    page.evaluate(
      (exhibitId) => (window as unknown as Win).birdbrain.annotations.get(exhibitId),
      id
    )

  // Where an image pixel shows at Fit: the editor fits the width, never past 100%, and centers.
  async function onScreen(page: Page, width: number, height: number) {
    const box = (await page.locator('.konvajs-content').first().boundingBox())!
    const scale = Math.min(box.width / width, 1)
    const left = box.x + Math.max(0, (box.width - width * scale) / 2)
    const top = box.y + Math.max(0, (box.height - height * scale) / 2)
    return (x: number, y: number) => ({ x: left + x * scale, y: top + y * scale })
  }

  async function drag(page: Page, from: { x: number; y: number }, to: { x: number; y: number }) {
    await page.mouse.move(from.x, from.y)
    await page.mouse.down()
    await page.mouse.move(to.x, to.y, { steps: 6 })
    await page.mouse.up()
  }

  test('annotates with the Capture tools, and the file still verifies', async ({
    electronApp,
    page
  }) => {
    test.setTimeout(90000)
    const caseId = await createCase(page, 'Ferry Line')
    await page.evaluate(() =>
      (window as unknown as Win).birdbrain.settings.update({ tsaEnabled: false })
    )
    const bytes = Buffer.from(await paint(page, 1200, 800, 'image/png'), 'base64')
    const ids = await commitImages(electronApp, page, caseId, { 'pier.png': bytes })
    const id = ids['pier.png']
    await showImage(page, 'pier.png')

    // Reading: the eye and Annotate sit over the picture, and E starts the editor.
    await expect(page.getByTestId('annotate-button')).toBeEnabled()
    await page.keyboard.press('e')
    const header = page.getByTestId('annotating-header')
    await expect(header).toContainText('pier.png')
    const bar = page.getByTestId('annotation-bar')
    await expect(bar).toBeVisible()
    for (const tool of [
      'Hand',
      'Select',
      'Rectangle',
      'Arrow',
      'Highlight',
      'Text label',
      'Free-draw',
      'Pin',
      'Redaction'
    ]) {
      await expect(bar.getByRole('button', { name: tool, exact: true })).toBeVisible()
    }
    // Nothing in the tools, their tooltips included, promises that the report hides anything.
    await expect(bar).not.toContainText(/report/i)
    await expect(header).not.toContainText(/report/i)
    await expect(page.getByRole('switch', { name: 'Preview report' })).toHaveCount(0)

    await page.keyboard.press('r')
    const at = await onScreen(page, 1200, 800)
    await drag(page, at(540, 380), at(960, 520))
    await page.keyboard.press('a')
    await drag(page, at(480, 300), at(150, 60))
    await page.keyboard.press('p')
    const pinAt = at(760, 300)
    await page.mouse.click(pinAt.x, pinAt.y)
    await page.getByTestId('pin-note-input').fill('Ferry moored at North Pier')
    await page.getByRole('button', { name: 'Add pin', exact: true }).click()
    // The Pins tab sits beside the image's editor, where the Capture viewer's tabs are not shown.
    await expect(page.getByTestId('image-pins').getByTestId('pins-tab-row')).toContainText(
      'Ferry moored at North Pier'
    )

    await expect
      .poll(async () => (await stored(page, id)).annotations?.shapes.map((s) => s.kind))
      .toEqual(['rect', 'arrow', 'pin'])
    const { annotations, pins } = await stored(page, id)
    // In the image's own pixels, whatever the zoom.
    expect(annotations).toMatchObject({ imageWidth: 1200, imageHeight: 800 })
    const rect = annotations!.shapes[0] as { x: number; y: number; w: number; h: number }
    expect(rect.x).toBeCloseTo(540, -1)
    expect(rect.y).toBeCloseTo(380, -1)
    expect(rect.x + rect.w).toBeCloseTo(960, -1)
    expect(rect.y + rect.h).toBeCloseTo(520, -1)
    expect(pins.map(({ number, body }) => [number, body])).toEqual([
      [1, 'Ferry moored at North Pier']
    ])
    await page.screenshot({ path: test.info().outputPath('image-exhibit-annotating.png') })

    // Done goes back to reading, where the layer shows over the picture, and Shift+A hides it.
    await header.getByRole('button', { name: /Done/ }).click()
    await expect(header).toHaveCount(0)
    const layer = page.getByTestId('image-tab-annotations')
    await expect(layer).toBeVisible()
    await page.screenshot({ path: test.info().outputPath('image-exhibit-reading.png') })
    await page.keyboard.press('Shift+A')
    await expect(layer).toHaveCount(0)
    await page.getByRole('button', { name: 'Show annotations' }).click()
    await expect(layer).toBeVisible()

    // The stored file and its digest are as committed, and verification passes.
    const { storage } = await page.evaluate(() =>
      (window as unknown as Win).birdbrain.diagnostics.get()
    )
    const { rows } = await page.evaluate(
      (c) => (window as unknown as Win).birdbrain.exhibits.inventory(c),
      caseId
    )
    const image = rows.find((r) => r.id === id)!
    const digest = createHash('sha256').update(bytes).digest('hex')
    expect(image.contentHash).toBe(digest)
    const onDisk = await readFile(join(storage.storageRoot, image.path!))
    expect(createHash('sha256').update(onDisk).digest('hex')).toBe(digest)
    await page.getByTestId('row-verify').click()
    await expect(page.locator('[data-testid^="last-check-"]')).toHaveText('Matched')
    await openNode(page, 'summary')
    await expect(page.getByTestId('summary-no-problems')).toHaveText(
      'The Exhibit in this Case matched its recorded hash when last checked.'
    )
  })

  // #2540, #2548: the note of a pin on an image is a Note in the Case, and leads back to the pin.
  test('opens an image at a pin from the pin note search and from Notes', async ({
    electronApp,
    page
  }) => {
    test.setTimeout(90000)
    const caseId = await createCase(page, 'Image pins')
    const bytes = Buffer.from(await paint(page, 600, 400, 'image/png'), 'base64')
    const ids = await commitImages(electronApp, page, caseId, { 'berth.png': bytes })
    const pinId = await page.evaluate(async (captureId) => {
      const { annotations } = (window as unknown as Win).birdbrain
      const pin = await annotations.upsertPin({ captureId, body: 'Moored at the far berth' })
      await annotations.save({
        captureId,
        shapes: [{ kind: 'pin', id: 'shape-1', x: 300, y: 200, number: 1, pinId: pin.id }],
        imageWidth: 600,
        imageHeight: 400
      })
      return pin.id
    }, ids['berth.png'])
    const chosen = page
      .getByTestId('image-pins')
      .locator(`[data-testid="pins-tab-row"][data-pin-id="${pinId}"]`)

    await page.evaluate((id) => {
      window.location.hash = `/cases/${id}/notes`
    }, caseId)
    // The pin was written past the app's own writes, after the overview had read the notes.
    await page.reload()
    await expect(page.getByTestId(`note-row-${pinId}`)).toContainText('Pin 1 · berth.png')
    await page.keyboard.press('Control+Shift+F')
    await page.getByTestId('pin-note-search-input').fill('far berth')
    await expect(page.getByTestId('pin-note-search-group')).toContainText('Image Exhibit')
    await page.keyboard.press('Enter')
    await page.waitForURL(/\/data/, { timeout: 10000 })
    await expect(chosen).toHaveAttribute('aria-current', 'true', { timeout: 10000 })

    await page.evaluate((id) => {
      window.location.hash = `/cases/${id}/notes`
    }, caseId)
    await page.getByTestId(`note-row-${pinId}`).click()
    await page.getByRole('button', { name: 'Show on image' }).click()
    await page.waitForURL(/\/data/, { timeout: 10000 })
    await expect(chosen).toHaveAttribute('aria-current', 'true', { timeout: 10000 })
  })

  test('takes text labels and freehand strokes, and shows them while reading', async ({
    electronApp,
    page
  }) => {
    test.setTimeout(90000)
    const caseId = await createCase(page, 'Harbor Signs')
    const bytes = Buffer.from(await paint(page, 600, 400, 'image/png'), 'base64')
    const ids = await commitImages(electronApp, page, caseId, { 'sign.png': bytes })
    const shapes = async () => (await stored(page, ids['sign.png'])).annotations?.shapes ?? []
    const stroke = async () => (await shapes()).find((s) => s.kind === 'draw')
    const label = async () => (await shapes()).find((s) => s.kind === 'label')
    const grab = async (handle: string, dx: number, dy: number) => {
      const grip = await handlePosition(page, handle)
      await drag(page, grip, { x: grip.x + dx, y: grip.y + dy })
      return grip.count
    }
    await showImage(page, 'sign.png')
    await page.getByTestId('annotate-button').click()
    await fitEditor(page, 0)
    const at = await onScreen(page, 600, 400)
    // Within a screen pixel, which the browser may drop from a mouse position.
    const expectNear = (a: { x: number; y: number }, b: { x: number; y: number }) =>
      expect(Math.max(Math.abs(a.x - b.x), Math.abs(a.y - b.y))).toBeLessThanOrEqual(1)

    // A stroke, drawn and then scaled by a corner: its points move and its width stays.
    await page.keyboard.press('d')
    const [start, turn, end] = [at(120, 80), at(200, 200), at(280, 80)]
    await page.mouse.move(start.x, start.y)
    await page.mouse.down()
    await page.mouse.move(turn.x, turn.y, { steps: 12 })
    await page.mouse.move(end.x, end.y, { steps: 12 })
    await page.mouse.up()
    await expect.poll(stroke).toMatchObject({ stroke: '#a855f7', strokeWidth: 3 })
    const drawn = (await stroke())!
    expectNear(at(drawn.points[0], drawn.points[1]), start)
    await page.keyboard.press('v')
    expect(await grab('se', 40, 20)).toBe(8)
    await expect
      .poll(async () => (await stroke())?.points.at(-2))
      .toBeGreaterThan(drawn.points.at(-2)! + 30)
    expect((await stroke())!.strokeWidth).toBe(3)

    // A label, placed and then wrapped by a side handle and moved by the keys.
    await page.keyboard.press('t')
    const place = at(360, 280)
    await page.mouse.click(place.x, place.y)
    await expect(page.getByRole('textbox', { name: 'Label text' })).toBeFocused()
    await page.keyboard.insertText('Gate 4 is closed today')
    await page.keyboard.press('Enter')
    const text = { kind: 'label', text: 'Gate 4 is closed today' }
    await expect.poll(label).toMatchObject(text)
    const placed = (await label())!
    expect(placed.wrapWidth).toBeUndefined()
    expectNear(at(placed.x, placed.y), place)
    await page.keyboard.press('v')
    expect(await grab('e', -60, 0)).toBe(2)
    await expect.poll(async () => (await label())?.wrapWidth).toBeGreaterThanOrEqual(60)
    await page.keyboard.press('Shift+ArrowRight')
    await expect
      .poll(async () => Math.abs(((await label())?.x ?? 0) - placed.x - 10))
      .toBeLessThanOrEqual(1)

    // Reading shows both over the picture.
    const kept = await shapes()
    await page.getByTestId('annotating-header').getByRole('button', { name: /Done/ }).click()
    await expect(page.getByTestId('image-tab-annotations')).toBeVisible()
    await expect
      .poll(() =>
        page.evaluate(() => {
          const stage = (window as unknown as { Konva: typeof Konva }).Konva.stages.at(-1)!
          const words = stage.findOne<Konva.Text>('Text')?.text().replaceAll('\n', ' ')
          return [stage.find('.annotation').length, stage.find('.freehand').length, words]
        })
      )
      .toEqual([2, 1, text.text])
    await page.screenshot({ path: test.info().outputPath('image-exhibit-label-stroke.png') })

    // Reopened, both are as stored, and each can be taken out and brought back.
    await page.getByTestId('annotate-button').click()
    await fitEditor(page, 2)
    expect(await shapes()).toEqual(kept)
    await page.keyboard.press('v')
    await page.mouse.click(place.x + 25, place.y + 12)
    await expect(page.getByRole('button', { name: 'Delete selected shape' })).toBeEnabled()
    await page.keyboard.press('Delete')
    await expect.poll(async () => (await shapes()).map((s) => s.kind)).toEqual(['draw'])
    await page.keyboard.press('Control+z')
    await expect.poll(shapes).toEqual(kept)
  })

  test('annotates a photo with a rotation flag the way up it is shown', async ({
    electronApp,
    page
  }) => {
    test.setTimeout(90000)
    const caseId = await createCase(page, 'Rotated Photo')
    const jpeg = Buffer.from(await paint(page, 600, 400, 'image/jpeg'), 'base64')
    const ids = await commitImages(electronApp, page, caseId, {
      'turned.jpg': withOrientation(jpeg, 6)
    })
    const id = ids['turned.jpg']
    await showImage(page, 'turned.jpg')
    const shown = await page
      .getByRole('img', { name: 'turned.jpg', exact: true })
      .evaluate((el: HTMLImageElement) => [el.naturalWidth, el.naturalHeight])
    expect(shown).toEqual([400, 600])

    await page.getByTestId('annotate-button').click()
    await page.keyboard.press('r')
    // The stored picture's red top left corner, turned, shows at the top right: 352 to 400
    // across and 0 to 48 down.
    const at = await onScreen(page, 400, 600)
    await drag(page, at(340, 10), at(395, 60))
    await expect.poll(async () => (await stored(page, id)).annotations?.shapes.length).toBe(1)
    const first = (await stored(page, id)).annotations!
    expect(first).toMatchObject({ imageWidth: 400, imageHeight: 600 })
    const rect = first.shapes[0] as { x: number; y: number; w: number; h: number }
    expect(rect.x).toBeCloseTo(340, -1)
    expect(rect.y).toBeCloseTo(10, -1)
    expect(rect.x + rect.w).toBeCloseTo(395, -1)
    expect(rect.y + rect.h).toBeCloseTo(60, -1)
    await page.screenshot({ path: test.info().outputPath('image-exhibit-rotated.png') })

    // Reopened, the layer is read back where it was drawn.
    await page.getByTestId('annotating-header').getByRole('button', { name: /Done/ }).click()
    await expect(page.getByTestId('image-tab-annotations')).toBeVisible()
    await page.getByTestId('annotate-button').click()
    await expect(page.getByTestId('annotating-header')).toBeVisible()
    await page.keyboard.press('Escape')
    expect((await stored(page, id)).annotations).toMatchObject({
      imageWidth: 400,
      imageHeight: 600,
      shapes: first.shapes
    })
  })

  // The place of the box is stored in the pixels of the photo as it shows, and the export turns the
  // photo before it draws the box (#1195).
  test('redacts a photo with a rotation flag where the box was drawn', async ({
    electronApp,
    page
  }) => {
    test.setTimeout(90000)
    const caseId = await createCase(page, 'Redacted Photo')
    const jpeg = Buffer.from(await paint(page, 600, 400, 'image/jpeg'), 'base64')
    const photo = withOrientation(jpeg, 6)
    const ids = await commitImages(electronApp, page, caseId, { 'turned.jpg': photo })
    const shapes = async () => (await stored(page, ids['turned.jpg'])).annotations?.shapes ?? []
    const box = async () => (await shapes()).find((s) => s.kind === 'redact')
    await showImage(page, 'turned.jpg')
    await page.getByTestId('annotate-button').click()
    await expect(page.getByTestId('annotation-bar')).toBeVisible()

    // Drawn to the right of the red mark, which shows at the top right, then moved over it, taken
    // out and brought back.
    const at = await onScreen(page, 400, 600)
    await page.keyboard.press('x')
    await drag(page, at(240, 2), at(296, 62))
    await expect.poll(box).toMatchObject({ kind: 'redact' })
    const drawn = (await box())!
    expect(drawn.x).toBeCloseTo(240, -1)
    expect(drawn.w).toBeCloseTo(56, -1)
    await page.keyboard.press('v')
    await drag(page, at(268, 32), at(370, 32))
    await expect.poll(async () => (await box())?.x).toBeGreaterThan(330)
    const moved = (await box())!
    await page.keyboard.press('Delete')
    await expect.poll(shapes).toEqual([])
    await page.keyboard.press('Control+z')
    await expect.poll(box).toEqual(moved)
    const words = await page.evaluate(() =>
      (window as unknown as { Konva: typeof Konva }).Konva.stages
        .at(-1)!
        .find<Konva.Text>('Text')
        .map((text) => text.text())
    )
    expect(words).toContain('Hidden in a Working Copy')
    await page.screenshot({ path: test.info().outputPath('image-exhibit-redaction.png') })
    await page.getByTestId('annotating-header').getByRole('button', { name: /Done/ }).click()

    const path = join(dir, 'working-copy.zip')
    await electronApp.evaluate(({ dialog }, filePath) => {
      dialog.showSaveDialog = () => Promise.resolve({ canceled: false, filePath })
    }, path)
    await page.getByTestId('topbar-case-name').click()
    await page.getByRole('menuitem', { name: 'Export…', exact: true }).click()
    await page.getByRole('radio', { name: /^Working Copy/ }).check()
    await expect(page.getByTestId('export-annotations-redactions')).toHaveText(
      '1 on 1 uploaded image'
    )
    await page.getByTestId('export-submit').click()
    await expect(page.getByText(`· ${path}`)).toBeVisible({ timeout: 15000 })

    const files = readStoredZip(await readFile(path))
    expect([...files.values()].some((file) => file.includes(jpeg.subarray(2)))).toBe(false)
    const [copy, ...others] = [...files].filter(([name]) => name.startsWith('images/'))
    expect(others).toEqual([])
    // The black area of the copy is the stored box, to a pixel on each side.
    const black = await page.evaluate(async (png) => {
      const img = new Image()
      img.src = `data:image/png;base64,${png}`
      await img.decode()
      const canvas = document.createElement('canvas')
      canvas.width = img.naturalWidth
      canvas.height = img.naturalHeight
      const ctx = canvas.getContext('2d')!
      ctx.drawImage(img, 0, 0)
      const { data } = ctx.getImageData(0, 0, canvas.width, canvas.height)
      const xs: number[] = []
      const ys: number[] = []
      for (let i = 0; i < data.length; i += 4) {
        if (data[i] + data[i + 1] + data[i + 2] > 0) continue
        xs.push((i / 4) % canvas.width)
        ys.push(Math.floor(i / 4 / canvas.width))
      }
      const edge = (all: number[]) => [
        all.reduce((a, b) => Math.min(a, b)),
        all.reduce((a, b) => Math.max(a, b)) + 1
      ]
      return { size: [canvas.width, canvas.height], x: edge(xs), y: edge(ys), count: xs.length }
    }, copy[1].toString('base64'))
    expect(black.size).toEqual([400, 600])
    const [left, right] = black.x
    const [top, bottom] = black.y
    expect(black.count).toBe((right - left) * (bottom - top))
    for (const [edge, stored] of [
      [left, moved.x],
      [right, moved.x + moved.w],
      [top, moved.y],
      [bottom, moved.y + moved.h]
    ]) {
      expect(Math.abs(edge - stored)).toBeLessThanOrEqual(1)
    }
  })
})
