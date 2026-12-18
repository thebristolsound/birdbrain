import { test, expect, type Page } from '@playwright/test'
import { mkdtemp, rm } from 'fs/promises'
import { join } from 'path'
import { tmpdir } from 'os'
import type { BirdbrainAPI } from '@shared/birdbrainApi'
// @ts-expect-error - build script with no type declarations; the tsconfigs exclude scripts/
import { prepareProfile } from '../scripts/dev-seed/profile.mjs'
import { launchBirdbrain, readyPage } from './fixtures/electronApp'
import { createCase, seedTitledCapture } from './fixtures/seed'

// A deleted pin in a Case nobody shared keeps its record, and its note only for the sitting: Undo
// brings the note back until the app quits, and the next launch empties it (#2538, storage
// design "Deleted text must not travel because of that").

async function pinNote(page: Page, captureId: string, pinId: string): Promise<string> {
  // Restoring returns the record as it is held; the pin is deleted again after.
  return page.evaluate(
    async ([id, on]) => {
      const { birdbrain } = window as unknown as { birdbrain: BirdbrainAPI }
      const pin = await birdbrain.annotations.restorePin(id, on)
      await birdbrain.annotations.deletePin(id, on)
      return pin.body
    },
    [pinId, captureId]
  )
}

test('a deleted pin keeps its note for the sitting, and the next launch empties it', async () => {
  const userData = await mkdtemp(join(tmpdir(), 'birdbrain-pin-restart-'))
  await prepareProfile(userData, { operatorName: 'E2E Test Operator', completedOnboarding: false })
  let app = await launchBirdbrain(userData, { BIRDBRAIN_E2E_SHARING_OFF: '1' })
  try {
    let page = await readyPage(app)
    const caseId = await createCase(page, 'Pin restart')
    const captureId = await seedTitledCapture(page, caseId, 'https://example.com/pin', 'Pin Page')
    const gone = await page.evaluate(async (id) => {
      const { birdbrain } = window as unknown as { birdbrain: BirdbrainAPI }
      await birdbrain.annotations.upsertPin({ captureId: id, body: 'Kept note' })
      const pin = await birdbrain.annotations.upsertPin({ captureId: id, body: 'Deleted note' })
      await birdbrain.annotations.deletePin(pin.id, id)
      return pin.id
    }, captureId)

    // Within the sitting, Undo brings the note back.
    expect(await pinNote(page, captureId, gone)).toBe('Deleted note')

    await app.close()
    app = await launchBirdbrain(userData, { BIRDBRAIN_E2E_SHARING_OFF: '1' })
    page = await readyPage(app)

    // The next launch emptied it, kept the number retired and left the live pin alone.
    expect(await pinNote(page, captureId, gone)).toBe('')
    const read = await page.evaluate(async (id) => {
      const { birdbrain } = window as unknown as { birdbrain: BirdbrainAPI }
      const bundle = await birdbrain.annotations.get(id)
      return { pins: bundle.pins.map((p) => [p.number, p.body]), deleted: bundle.deletedPins }
    }, captureId)
    expect(read).toEqual({ pins: [[1, 'Kept note']], deleted: [2] })
  } finally {
    await app.close().catch(() => {})
    await rm(userData, { recursive: true, force: true }).catch(() => {})
  }
})
