import type { BirdbrainAPI } from '@shared/birdbrainApi'
import type { AnnotationShape } from '@shared/types'
import { test, expect } from './fixtures/electronApp'
import { createCase, seedTitledCapture } from './fixtures/seed'

type Page = import('@playwright/test').Page
type ElectronApplication = import('@playwright/test').ElectronApplication

// #2562 and #2535: the editor takes no change before the stored annotations load, and says
// whether each change is saved. Main's two annotation handlers stay in place behind a fault the
// test switches: while one is set, the channel answers with that refusal instead.
type Channel = 'annotations:get' | 'annotations:save'
interface Fault {
  error: string
  code: string
}

async function standInForAnnotations(app: ElectronApplication): Promise<void> {
  await app.evaluate(({ ipcMain }) => {
    type Handler = (event: unknown, ...args: unknown[]) => unknown
    const faults: Record<string, { error: string; code: string } | undefined> = {}
    ;(globalThis as { e2eAnnotationFaults?: typeof faults }).e2eAnnotationFaults = faults
    // Electron keeps each registered handler in this map, so the stand-in can call main's own.
    const handlers = (ipcMain as unknown as { _invokeHandlers: Map<string, Handler> })
      ._invokeHandlers
    for (const channel of ['annotations:get', 'annotations:save']) {
      const real = handlers.get(channel)
      if (!real) throw new Error(`no handler for ${channel}`)
      ipcMain.removeHandler(channel)
      ipcMain.handle(channel, (event, ...args) => {
        const fault = faults[channel]
        return fault ? { ok: false, ...fault } : real(event, ...args)
      })
    }
  })
}

async function fault(app: ElectronApplication, channel: Channel, value: Fault | null) {
  await app.evaluate(
    (_, { channel, value }) => {
      const faults = (globalThis as { e2eAnnotationFaults?: Record<string, unknown> })
        .e2eAnnotationFaults
      if (!faults) throw new Error('the annotation stand-in is not installed')
      faults[channel] = value ?? undefined
    },
    { channel, value }
  )
}

// What main stores for the Capture, read past the stand-in's faults.
function storedShapes(page: Page, captureId: string): Promise<string[]> {
  return page.evaluate(async (id) => {
    const { birdbrain } = window as unknown as { birdbrain: BirdbrainAPI }
    const bundle = await birdbrain.annotations.get(id)
    return (bundle.annotations?.shapes ?? []).map((shape) => shape.id)
  }, captureId)
}

async function openCapture(page: Page, name: string) {
  const caseId = await createCase(page, name)
  const captureId = await seedTitledCapture(page, caseId, 'https://example.com/a', `${name} Page`)
  return { caseId, captureId }
}

async function showCapture(page: Page, caseId: string, title: string) {
  await page.evaluate((id) => {
    window.location.hash = `/cases/${id}/captures`
  }, caseId)
  await page.getByTestId('capture-item').filter({ hasText: title }).first().click()
  await page.getByTestId('annotate-button').click({ timeout: 10000 })
}

async function drawRectangle(page: Page, at: number) {
  await page.getByTestId('annotation-bar').getByRole('button', { name: 'Rectangle' }).click()
  const stage = page.locator('.konvajs-content').first()
  const box = await stage.boundingBox()
  if (!box) throw new Error('Konva stage has no bounding box')
  await page.mouse.move(box.x + at, box.y + at)
  await page.mouse.down()
  await page.mouse.move(box.x + at + 40, box.y + at + 30, { steps: 10 })
  await page.mouse.up()
}

const banner = (page: Page) => page.getByTestId('annotation-banner')
const chip = (page: Page) => page.getByTestId('annotation-save-status')

test('an edit waits for the stored annotations, which a failed load leaves unchanged', async ({
  electronApp,
  page
}) => {
  const { caseId, captureId } = await openCapture(page, 'Load first')
  const stored: AnnotationShape = {
    kind: 'rect',
    id: '3d6f1c2a-8b4e-4f7a-9c1d-5e2b7a9f0c34',
    x: 5,
    y: 5,
    w: 20,
    h: 20,
    stroke: '#ef4444',
    strokeWidth: 3
  }
  await page.evaluate(
    async ({ id, shape }) => {
      const { birdbrain } = window as unknown as { birdbrain: BirdbrainAPI }
      await birdbrain.annotations.save({
        captureId: id,
        shapes: [shape],
        imageWidth: 400,
        imageHeight: 300
      })
    },
    { id: captureId, shape: stored }
  )
  await standInForAnnotations(electronApp)
  await fault(electronApp, 'annotations:get', { error: 'database is locked', code: 'SQLITE_BUSY' })

  await showCapture(page, caseId, 'Load first Page')
  await expect(banner(page)).toContainText(
    'Annotations not loaded. The stored ones are unchanged. Retry to see and edit them.'
  )
  const rectangle = page.getByTestId('annotation-bar').getByRole('button', { name: 'Rectangle' })
  await expect(rectangle).toBeDisabled()
  await expect(banner(page).getByRole('button', { name: 'Copy details' })).toBeVisible()

  // Retry reads the stored layer, and the next change is saved beside it.
  await fault(electronApp, 'annotations:get', null)
  await banner(page).getByRole('button', { name: 'Retry now' }).click()
  await expect(banner(page)).toBeHidden()
  await expect(rectangle).toBeEnabled()
  await drawRectangle(page, 80)
  await expect(chip(page)).toHaveText('Saved', { timeout: 5000 })
  await expect.poll(() => storedShapes(page, captureId)).toHaveLength(2)
  expect(await storedShapes(page, captureId)).toContain(stored.id)
})

test('a failed save says why, holds the editor open, and a retry stores the change', async ({
  electronApp,
  page
}) => {
  const { caseId, captureId } = await openCapture(page, 'Save state')
  await standInForAnnotations(electronApp)
  await showCapture(page, caseId, 'Save state Page')

  await fault(electronApp, 'annotations:save', {
    error: 'attempt to write a readonly database',
    code: 'SQLITE_READONLY'
  })
  await drawRectangle(page, 40)
  await expect(banner(page)).toContainText(
    "Not saved. Birdbrain's data folder is read-only. Retrying every 30 seconds."
  )
  await expect(chip(page)).toContainText('Not saved')
  const done = page.getByRole('button', { name: /^Done/ })
  await expect(done).toBeDisabled()
  // Esc does not leave while the change is not stored.
  await page.keyboard.press('Escape')
  await expect(page.getByTestId('annotation-bar')).toBeVisible()
  expect(await storedShapes(page, captureId)).toEqual([])

  // A full disk says to free space, and offers no details to copy.
  await fault(electronApp, 'annotations:save', {
    error: 'database or disk is full',
    code: 'SQLITE_FULL'
  })
  await banner(page).getByRole('button', { name: 'Retry now' }).click()
  await expect(banner(page)).toContainText(
    'Not saved. The disk is full. Free some space, then retry.'
  )
  await expect(banner(page).getByRole('button', { name: 'Copy details' })).toHaveCount(0)

  // Once a save can be stored, the chip's Retry stores it and the editor can be left.
  await fault(electronApp, 'annotations:save', null)
  await chip(page).getByRole('button', { name: 'Retry' }).click()
  await expect(chip(page)).toHaveText('Saved')
  await expect(banner(page)).toBeHidden()
  await expect.poll(() => storedShapes(page, captureId)).toHaveLength(1)
  await expect(done).toBeEnabled()
  await done.click()
  await expect(page.getByTestId('annotation-bar')).toBeHidden()
})

test('a save on a Capture another member deleted names them and offers Notes', async ({
  electronApp,
  page
}) => {
  const { caseId } = await openCapture(page, 'Deleted')
  await standInForAnnotations(electronApp)
  await showCapture(page, caseId, 'Deleted Page')

  await fault(electronApp, 'annotations:save', { error: 'R. Vance', code: 'CAPTURE_DELETED' })
  await drawRectangle(page, 40)
  await expect(banner(page)).toContainText('Not saved. R. Vance deleted this Capture.')
  await expect(chip(page)).toHaveText('Not saved')
  await banner(page).getByRole('button', { name: 'Open Notes' }).click()
  await page.waitForURL(new RegExp(`#/cases/${caseId}/notes`))
})
