import { test, expect, type ElectronApplication, type Page } from '@playwright/test'
import { mkdtemp, rm } from 'fs/promises'
import { join } from 'path'
import { tmpdir } from 'os'
import type { BirdbrainAPI } from '@shared/birdbrainApi'
// @ts-expect-error - build script with no type declarations; the tsconfigs exclude scripts/
import { prepareProfile } from '../scripts/dev-seed/profile.mjs'
import { launchBirdbrain, readyPage } from './fixtures/electronApp'
import { createCase, seedTitledCapture } from './fixtures/seed'

// A quit saves the text typed just before it (#650). Only a running app shows that the page, its
// IPC channels and src/main/saveBeforeQuit.ts are connected: with any of them cut off, the app
// either loses the text or is still open when it should be gone.

// Shorter than the 3 seconds a page has to answer. Main waits that long when its request never
// arrives, and the editor's own timer would save the text meanwhile.
const EXIT_MS = 2500

const launch = (userData: string) => launchBirdbrain(userData, { BIRDBRAIN_E2E_SHARING_OFF: '1' })

async function quitAtOnce(app: ElectronApplication): Promise<void> {
  const exited = app.waitForEvent('close', { timeout: EXIT_MS })
  // The answer to this call may be lost with the process.
  await Promise.all([exited, app.evaluate(({ app }) => app.quit()).catch(() => {})])
}

// Types in an editor that `open` has brought up, quits before the editor saves by itself, and reads
// the note in the next launch.
async function typeQuitAndRead(
  open: (page: Page, caseId: string) => Promise<ReturnType<Page['getByTestId']>>
): Promise<string[]> {
  const userData = await mkdtemp(join(tmpdir(), 'birdbrain-quit-note-'))
  await prepareProfile(userData, { operatorName: 'E2E Test Operator', completedOnboarding: false })
  let app = await launch(userData)
  try {
    const page = await readyPage(app)
    const caseId = await createCase(page, 'Quit with a note')
    const editor = await open(page, caseId)
    await editor.click()
    await page.keyboard.insertText('typed just before the quit')
    await expect(editor).toHaveText('typed just before the quit')
    await quitAtOnce(app)

    app = await launch(userData)
    return await (
      await readyPage(app)
    ).evaluate(async (id) => {
      const { birdbrain } = window as unknown as { birdbrain: BirdbrainAPI }
      return (await birdbrain.notes.list(id)).map((note) => note.body)
    }, caseId)
  } finally {
    // Not close(): a quit that failed has a dialog open, which would hold it up.
    app.process().kill('SIGKILL')
    await rm(userData, { recursive: true, force: true }).catch(() => {})
  }
}

test('a quit saves the text just typed in the note workspace', async () => {
  const bodies = await typeQuitAndRead(async (page, caseId) => {
    const noteId = await page.evaluate(async (id) => {
      const { birdbrain } = window as unknown as { birdbrain: BirdbrainAPI }
      return (await birdbrain.notes.create({ caseId: id, title: 'Quit', body: '' })).id
    }, caseId)
    await page.evaluate((id) => {
      window.location.hash = `/cases/${id}/notes`
    }, caseId)
    await page.getByTestId(`note-row-${noteId}`).click()
    return page.getByTestId('note-body-input')
  })
  expect(bodies).toEqual(['typed just before the quit'])
})

test("a quit saves the text just typed in a Capture's note", async () => {
  const bodies = await typeQuitAndRead(async (page, caseId) => {
    await seedTitledCapture(page, caseId, 'https://example.com/quit', 'Quit Page')
    await page.setViewportSize({ width: 1400, height: 900 })
    await page.evaluate((id) => {
      window.location.hash = `/cases/${id}/captures`
    }, caseId)
    await page.getByTestId('capture-item').first().click()
    return page.getByTestId('inline-note-editor')
  })
  expect(bodies).toEqual(['typed just before the quit'])
})
