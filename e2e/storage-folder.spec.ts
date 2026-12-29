import { cp, mkdtemp, rm } from 'fs/promises'
import { readFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import type { ElectronApplication, Page } from '@playwright/test'
import { test, expect, launchBirdbrain, profileOf, readyPage } from './fixtures/electronApp'
import { createCase, seedTitledCapture } from './fixtures/seed'

// A change of storage folder (#2338): refused until the Case folders are in the new folder, then
// made at the next start, which checks the folder again.

async function chooseFolder(app: ElectronApplication, page: Page, folder: string): Promise<void> {
  await app.evaluate(({ dialog }, path) => {
    dialog.showOpenDialog = () => Promise.resolve({ canceled: false, filePaths: [path] })
  }, folder)
  await page.getByRole('button', { name: 'Browse...' }).click()
}

async function openStorageSettings(page: Page): Promise<void> {
  await page.evaluate(() => {
    window.location.hash = '/settings'
  })
  await page.getByRole('tab', { name: 'Storage', exact: true }).click()
  await expect(page.getByRole('heading', { name: 'Storage', level: 2 })).toBeVisible()
}

function savedFolders(userData: string): { storagePath: string; pendingStoragePath: string } {
  return JSON.parse(readFileSync(join(userData, 'settings.json'), 'utf-8'))
}

async function verdict(page: Page, captureId: string): Promise<string> {
  return page.evaluate(async (id) => {
    const w = window as unknown as {
      birdbrain: { captures: { verify: (id: string) => Promise<{ status: string }> } }
    }
    return (await w.birdbrain.captures.verify(id)).status
  }, captureId)
}

test('a new storage folder is refused, copied into, accepted and opened at the next start', async ({
  electronApp,
  page
}) => {
  const userData = profileOf(page)
  const folder = await mkdtemp(join(tmpdir(), 'birdbrain-storage-'))
  const captures = join(userData, 'captures')
  let running = electronApp

  try {
    // A trusted timestamp that arrives between the copy and the restart would change the Case.
    await page.evaluate(async () => {
      const w = window as unknown as {
        birdbrain: { settings: { update: (partial: { tsaEnabled: boolean }) => Promise<unknown> } }
      }
      await w.birdbrain.settings.update({ tsaEnabled: false })
    })
    const caseId = await createCase(page, 'Harbour lease')
    const captureId = await seedTitledCapture(
      page,
      caseId,
      'https://harbour.example.org/lease',
      'Harbour lease notice'
    )
    await openStorageSettings(page)

    await chooseFolder(running, page, folder)
    await expect(page.getByRole('alert')).toContainText(
      `Harbour lease (${caseId}): not in the new folder`
    )
    expect(savedFolders(userData).pendingStoragePath).toBe('')

    await cp(captures, folder, { recursive: true })
    await chooseFolder(running, page, folder)
    await expect(page.getByText('After a restart:')).toBeVisible()
    await expect(page.getByRole('alert')).toHaveCount(0)
    expect(savedFolders(userData)).toMatchObject({
      storagePath: captures,
      pendingStoragePath: folder
    })

    await running.close()
    running = await launchBirdbrain(userData, { BIRDBRAIN_E2E_SHARING_OFF: '1' })
    const again = await readyPage(running)
    expect(savedFolders(userData)).toMatchObject({ storagePath: folder, pendingStoragePath: '' })
    // Without the old folder, the Capture can only be read from the new one.
    await rm(captures, { recursive: true })
    expect(await verdict(again, captureId)).toBe('verified')
    await openStorageSettings(again)
    await expect(again.getByText(folder)).toBeVisible()
    await expect(again.getByText('After a restart:')).toHaveCount(0)
  } finally {
    await running.close().catch(() => {})
    await rm(folder, { recursive: true, force: true })
  }
})
