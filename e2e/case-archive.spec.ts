import { test, expect, profileOf } from './fixtures/electronApp'
import { serverToken } from './fixtures/seed'
import { mkdtemp, readdir, readFile, rm, writeFile } from 'fs/promises'
import { join } from 'path'
import { tmpdir } from 'os'
import { CAPTURE_SERVER_BASE_URL } from '@shared/constants'
import type { BirdbrainAPI } from '@shared/birdbrainApi'
import type { ArchiveInspectReport } from '@shared/types'
import { decryptArchive } from '@main/services/archiveEncryption'

type Page = import('@playwright/test').Page
type ElectronApplication = import('@playwright/test').ElectronApplication
type Bridge = { birdbrain: BirdbrainAPI }

async function createCase(page: Page, name: string): Promise<string> {
  await page.evaluate(() => {
    window.location.hash = '/cases/new?blank=true'
  })
  await page.waitForSelector('[data-testid="case-name-input"]', { timeout: 10000 })
  await page.fill('[data-testid="case-name-input"]', name)
  await page.click('[data-testid="case-create-btn"]')
  // A freshly created case lands on its Overview page.
  await page.waitForURL(/#\/cases\/.+\/overview/, { timeout: 10000 })
  const match = page.url().match(/cases\/([^/]+)/)
  if (!match) throw new Error('case id not in url')
  return match[1]
}

async function seedCapture(page: Page, caseId: string, url: string, title: string): Promise<void> {
  const ok = await page.evaluate(
    async ({ caseId, url, title, baseUrl, token }) => {
      const form = new FormData()
      form.append('source', 'manual')
      form.append('caseId', caseId)
      form.append('url', url)
      form.append('title', title)
      form.append('timestamp', new Date().toISOString())
      form.append('textContent', title)
      form.append('extensionVersion', '0.1.0')
      form.append('browserVersion', 'Chrome/120')
      form.append('userAgent', 'Mozilla/5.0')
      form.append(
        'mhtml',
        new Blob([`<html><body>${title}</body></html>`], { type: 'multipart/related' }),
        'capture.mhtml'
      )
      const r = await fetch(`${baseUrl}/api/captures`, {
        method: 'POST',
        body: form,
        headers: { 'X-Birdbrain-Token': token }
      })
      const body = await r.json()
      return body.status === 'ok'
    },
    { caseId, url, title, baseUrl: CAPTURE_SERVER_BASE_URL, token: await serverToken(page) }
  )
  if (!ok) throw new Error(`capture upload failed for ${title}`)
}

// Stubs Electron's native save/open dialogs for the life of the Electron app —
// Playwright cannot drive OS file pickers, so the main process's `dialog`
// module is replaced directly per the documented ElectronApplication.evaluate
// pattern (see Playwright docs: "Mocking native dialogs").
async function stubSaveDialog(electronApp: ElectronApplication, filePath: string): Promise<void> {
  await electronApp.evaluate(({ dialog }, path) => {
    dialog.showSaveDialog = () => Promise.resolve({ canceled: false, filePath: path })
  }, filePath)
}

async function stubOpenDialog(electronApp: ElectronApplication, filePath: string): Promise<void> {
  await electronApp.evaluate(({ dialog }, path) => {
    dialog.showOpenDialog = () => Promise.resolve({ canceled: false, filePaths: [path] })
  }, filePath)
}

const FAILED_ARCHIVE: ArchiveInspectReport = {
  archivePath: '/e2e/failed.birdbrain',
  schemaVersion: 12,
  exportedAt: '2026-06-01T00:00:00.000Z',
  toolVersion: '1.0.1',
  caseName: 'Failed Archive Case',
  caseDescription: 'Investigation into shell companies',
  sourceInstallationId: '3f0c1f52-6f0e-4f59-9a36-0d2c5b1f7a11',
  sourceOperatorName: 'E2E Test Operator',
  counts: {
    captures: 42,
    notes: 3,
    tags: 5,
    selectors: 2,
    annotations: 1,
    extractedData: 7,
    archiveRefs: 0
  },
  verification: {
    overallValid: false,
    chainValid: false,
    chainReason: 'Chain link broken',
    artifactCount: 42,
    artifactFailureCount: 2,
    captureCount: 42,
    captureHashFailureCount: 1
  }
}

const LONG_FAILED_ARCHIVE: ArchiveInspectReport = {
  ...FAILED_ARCHIVE,
  caseDescription: 'Investigation into shell companies and their nominee directors. '.repeat(20),
  verification: {
    ...FAILED_ARCHIVE.verification,
    chainReason: 'entry 12 names a chain that is not present or did not verify; '.repeat(40)
  }
}

// A manifest from a newer build, under a description that is taller than the report's own space.
const TOO_NEW_ARCHIVE: ArchiveInspectReport = {
  ...LONG_FAILED_ARCHIVE,
  verification: { ...FAILED_ARCHIVE.verification, chainReason: undefined },
  verifierTooOld: { reason: 'Manifest entry at index 3 has schemaVersion 99' }
}

// Main answers the archive picker with `report`, so no broken archive has to be built.
async function standInForInspect(
  app: ElectronApplication,
  report: ArchiveInspectReport
): Promise<void> {
  await app.evaluate(({ ipcMain }, data) => {
    ipcMain.removeHandler('cases:inspectArchive')
    ipcMain.handle('cases:inspectArchive', () => ({ ok: true, data }))
  }, report)
}

// An import that reports its progress, waits for `failImport`, then fails with `error`.
async function standInForFailingImport(app: ElectronApplication, error: string): Promise<void> {
  await app.evaluate(({ ipcMain }, message) => {
    ipcMain.removeHandler('cases:importArchive')
    ipcMain.handle('cases:importArchive', async (event) => {
      event.sender.send('event:archiveProgress', { step: 'Writing captures', percent: 45 })
      await new Promise<void>((resolve) => {
        ;(globalThis as { e2eFailImport?: () => void }).e2eFailImport = resolve
      })
      return { ok: false, error: message }
    })
  }, error)
}

async function failImport(app: ElectronApplication): Promise<void> {
  await app.evaluate(() => (globalThis as { e2eFailImport?: () => void }).e2eFailImport?.())
}

// The import dialog at the smallest window the app allows, opened from the dashboard.
async function openImportAtMinimumSize(
  app: ElectronApplication,
  page: Page,
  report: ArchiveInspectReport
): Promise<import('@playwright/test').Locator> {
  // The outer size, as the Operator sets it: a content size under the minimum is refused.
  await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].setSize(900, 600))
  await expect.poll(() => page.evaluate(() => innerWidth)).toBe(900)
  await expect.poll(() => page.evaluate(() => innerHeight)).toBeLessThanOrEqual(600)
  await standInForInspect(app, report)
  await page.getByTestId('import-case-btn').click()
  const dialog = page.getByRole('dialog', { name: 'Import Case Archive' })
  await expect(dialog).toBeVisible()
  return dialog
}

async function expectHeadingAndActionsInView(
  dialog: import('@playwright/test').Locator
): Promise<void> {
  await expect(dialog.getByRole('heading', { name: 'Import Case Archive' })).toBeInViewport({
    ratio: 1
  })
  await expect(dialog.getByRole('button', { name: 'Cancel' })).toBeInViewport({ ratio: 1 })
  await expect(dialog.getByRole('button', { name: /^Import/ })).toBeInViewport({ ratio: 1 })
}

test.describe('Import dialog at the minimum window size', () => {
  test('a failed archive scrolls to its override and leaves the buttons in view', async ({
    electronApp,
    page
  }) => {
    const dialog = await openImportAtMinimumSize(electronApp, page, FAILED_ARCHIVE)
    await expectHeadingAndActionsInView(dialog)
    await expect(dialog.getByText('Verification failed')).toBeInViewport({ ratio: 1 })
    await expect(dialog.getByRole('checkbox')).toBeInViewport({ ratio: 1 })
    await page.keyboard.press('Escape')
    await expect(dialog).toHaveCount(0)

    await openImportAtMinimumSize(electronApp, page, LONG_FAILED_ARCHIVE)
    await expectHeadingAndActionsInView(dialog)
    await expect(dialog.getByRole('button', { name: 'Cancel' })).toBeFocused()

    // The report opens on the verdict, with the override below the fold.
    const verdict = dialog.getByText('Verification failed')
    await expect(verdict).toBeInViewport({ ratio: 1 })
    const override = dialog.getByRole('checkbox')
    const importCase = dialog.getByRole('button', { name: 'Import case' })
    await expect(override).not.toBeInViewport()
    await expect(importCase).toBeDisabled()

    await verdict.hover()
    await expect(async () => {
      await page.mouse.wheel(0, 100)
      await expect(override).toBeInViewport({ ratio: 1, timeout: 250 })
    }).toPass({ timeout: 15_000 })
    await expectHeadingAndActionsInView(dialog)

    // Only after the wheel has shown it: a Playwright check scrolls its target into view.
    await override.check()
    await expect(importCase).toBeEnabled()
  })

  test('an archive from a newer build opens on the reason it cannot be imported', async ({
    electronApp,
    page
  }) => {
    const dialog = await openImportAtMinimumSize(electronApp, page, TOO_NEW_ARCHIVE)
    await expectHeadingAndActionsInView(dialog)
    await expect(dialog.getByText(/too old to read/)).toBeInViewport({ ratio: 1 })
    await expect(dialog.getByText('Update Birdbrain to verify')).toBeInViewport({ ratio: 1 })
    await expect(dialog.getByRole('button', { name: 'Import case' })).toBeDisabled()
  })

  test('a running and then failed import shows without scrolling', async ({
    electronApp,
    page
  }) => {
    await standInForFailingImport(electronApp, 'The archive could not be read. '.repeat(60))
    const dialog = await openImportAtMinimumSize(electronApp, page, LONG_FAILED_ARCHIVE)
    await expectHeadingAndActionsInView(dialog)
    const body = dialog.getByTestId('import-dialog-scroll')
    await dialog.getByRole('checkbox').check()
    await body.evaluate((el) => el.scrollTo(0, 0))

    await dialog.getByRole('button', { name: 'Import case' }).click()
    await expect(dialog.getByText('Writing captures')).toBeInViewport({ ratio: 1 })
    await expect(dialog.getByRole('progressbar')).toBeInViewport({ ratio: 1 })
    await expectHeadingAndActionsInView(dialog)

    await failImport(electronApp)
    const error = dialog.getByTestId('import-error')
    await expect(error).toBeInViewport({ ratio: 1 })
    expect(await body.evaluate((el) => el.scrollTop)).toBe(0)
    await expectHeadingAndActionsInView(dialog)

    // The toast that reports the same failure rests clear of the buttons.
    const toast = page.locator('[data-sonner-toast][data-mounted="true"]')
    await expect(toast).toContainText('import case archive')
    await toast.evaluate((el) => Promise.all(el.getAnimations().map((a) => a.finished)))
    const buttons = await dialog.getByRole('button', { name: 'Import case' }).boundingBox()
    const notice = await toast.boundingBox()
    expect(buttons!.y + buttons!.height).toBeLessThanOrEqual(notice!.y)

    // The error scrolls inside its own cap, so its last line is a wheel away.
    expect(await error.evaluate((el) => el.scrollHeight > el.clientHeight)).toBe(true)
    await error.hover()
    await page.mouse.wheel(0, 3000)
    await expect
      .poll(() => error.evaluate((el) => el.scrollHeight - el.clientHeight - el.scrollTop))
      .toBeLessThan(1)
    expect(await body.evaluate((el) => el.scrollTop)).toBe(0)

    // The keyboard reads the rest of it too: the error is the Tab stop before Cancel.
    await error.evaluate((el) => el.scrollTo(0, 0))
    await dialog.getByRole('button', { name: 'Cancel' }).focus()
    await page.keyboard.press('Shift+Tab')
    await expect(error).toBeFocused()
    await page.keyboard.press('End')
    await expect
      .poll(() => error.evaluate((el) => el.scrollHeight - el.clientHeight - el.scrollTop))
      .toBeLessThan(1)
  })
})

test.describe('Case archive export/import round-trip', () => {
  test('exports a case to .birdbrain and imports it as a new case', async ({
    electronApp,
    page
  }) => {
    const tempDir = await mkdtemp(join(tmpdir(), 'birdbrain-archive-'))
    const archivePath = join(tempDir, 'roundtrip.birdbrain')

    try {
      // Seed a case with a capture, a note, a tag and an auto-capture exclusion
      // so the archive round-trip exercises more than just the empty-case path.
      const caseId = await createCase(page, 'Archive Roundtrip Case')
      await seedCapture(page, caseId, 'https://example.com/roundtrip', 'Roundtrip Capture')

      await page.click('button[aria-label="Notes"]')
      await page.waitForURL(/#\/cases\/.+\/notes/)
      await page.getByTestId('notes-new-button').click()
      await page.getByTestId('note-title-input').fill('Roundtrip note')
      await page.getByTestId('note-body-input').fill('Note body for archive round-trip')
      await page.getByTestId('note-body-input').blur()
      await expect(page.getByRole('status').filter({ hasText: 'Saved just now' })).toBeVisible()
      await expect(page.getByText('Roundtrip note')).toBeVisible()

      await page.click('button[aria-label="Signals"]')
      await page.waitForURL(/#\/cases\/.+\/signals/)
      const tagInput = page.getByTestId('add-tag-input')
      await tagInput.fill('roundtrip-tag')
      await tagInput.press('Enter')
      await expect(page.getByTestId('signals-tag-list')).toContainText('roundtrip-tag')

      // And a per-case auto-capture exclusion (#400), so the round-trip covers
      // the two columns migration v30 adds to the case row. An exclusion that
      // did not survive export would let a re-imported case capture pages the
      // operator had excluded, with nothing on screen to say the rule was lost.
      await page.getByTestId('exclusions-summary').click()
      const exclusionInput = page.getByTestId('exclusion-input')
      await exclusionInput.fill('*.roundtrip-excluded.test')
      await exclusionInput.press('Enter')
      await expect(page.getByTestId('exclusion-chip')).toContainText('*.roundtrip-excluded.test')
      await page.getByRole('radio', { name: 'Override global' }).click()
      await expect(page.getByTestId('exclusions-summary')).toContainText(
        '1 exclusion · overrides global'
      )

      // Back to Overview, where the export button lives.
      await page.click('button[aria-label="Overview"]')
      await page.waitForURL(/#\/cases\/.+\/overview/)

      await stubSaveDialog(electronApp, archivePath)
      // The Case Archive is a choice of the one export dialog, with nothing to set but itself.
      await page.getByTestId('topbar-case-name').click()
      await page.getByRole('menuitem', { name: 'Export…', exact: true }).click()
      await page.getByRole('radio', { name: /^Case Archive/ }).check()
      await expect(page.getByRole('button', { name: 'Customise contents' })).toHaveCount(0)
      await page.getByTestId('export-submit').click()
      await expect(page.getByText('Case Archive saved')).toBeVisible({ timeout: 15000 })
      await expect(page.getByRole('dialog', { name: /^Export / })).toHaveCount(0)

      // Navigate to the dashboard to trigger the import flow.
      await page.evaluate(() => {
        window.location.hash = '/'
      })
      await expect(page.locator('[data-testid="dashboard"]')).toBeVisible()

      await stubOpenDialog(electronApp, archivePath)
      await page.getByTestId('import-case-btn').click()

      // The import dialog shows the verification report before committing.
      await expect(page.getByRole('heading', { name: 'Import Case Archive' })).toBeVisible({
        timeout: 10000
      })
      await expect(page.getByTestId('archive-checks-passed')).toBeVisible()
      await expect(
        page.getByRole('paragraph').filter({ hasText: 'Archive Roundtrip Case' })
      ).toBeVisible()

      await page.getByRole('button', { name: 'Import case', exact: true }).click()

      // Navigation lands on the newly created case (a different id than the source).
      await page.waitForURL(/#\/cases\/.+\/overview/, { timeout: 15000 })
      const newCaseIdMatch = page.url().match(/cases\/([^/]+)/)
      expect(newCaseIdMatch).toBeTruthy()
      const newCaseId = newCaseIdMatch![1]
      expect(newCaseId).not.toBe(caseId)
      await expect(page.getByRole('heading', { name: 'Archive Roundtrip Case' })).toBeVisible()

      // The imported case carries over its capture, note, tag and exclusions.
      await page.click('button[aria-label="Captures"]')
      await page.waitForURL(/#\/cases\/.+\/captures/)
      await expect(page.getByTestId('capture-item').first()).toBeVisible({ timeout: 10000 })
      await expect(page.getByText('Roundtrip Capture')).toBeVisible()

      await page.click('button[aria-label="Notes"]')
      await page.waitForURL(/#\/cases\/.+\/notes/)
      await expect(page.getByText('Roundtrip note')).toBeVisible()

      await page.click('button[aria-label="Signals"]')
      await page.waitForURL(/#\/cases\/.+\/signals/)
      await expect(page.getByTestId('signals-tag-list')).toContainText('roundtrip-tag')

      // The exclusion list and its mode survived the round-trip, so the
      // imported case enforces the policy it was exported under.
      await expect(page.getByTestId('exclusions-summary')).toContainText(
        '1 exclusion · overrides global'
      )
      await page.getByTestId('exclusions-summary').click()
      await expect(page.getByTestId('exclusion-chip')).toContainText('*.roundtrip-excluded.test')

      // Dashboard now lists both the source case and the imported one.
      await page.evaluate(() => {
        window.location.hash = '/'
      })
      await expect(page.locator('[data-testid="dashboard"]')).toBeVisible()
      await expect(page.getByTestId('case-card')).toHaveCount(2)
    } finally {
      await rm(tempDir, { recursive: true, force: true }).catch(() => {})
    }
  })
})

// Closes the app and reads every file of its profile: the database, the settings, the Case's
// Manifest and the log among them. Closed first, so that no file changes or goes away meanwhile.
async function expectNotInProfile(app: ElectronApplication, words: string): Promise<void> {
  await app.close()
  const profile = await readdir(profileOf(app), { recursive: true, withFileTypes: true })
  const files = profile.filter((entry) => entry.isFile())
  expect(files.map((entry) => entry.name)).toContain('manifest.jsonl')
  for (const file of files) {
    const bytes = await readFile(join(file.parentPath, file.name))
    expect(bytes.includes(words), file.name).toBe(false)
  }
}

test.describe('Case archive encrypted with a passphrase (#418)', () => {
  test('goes from the export dialog to a file and back in by its passphrase', async ({
    electronApp,
    page
  }) => {
    const passphrase = '  brass anchor  tidal maple '
    const tempDir = await mkdtemp(join(tmpdir(), 'birdbrain-archive-'))
    // Named as an ordinary archive, since only the first bytes say that a file is encrypted.
    const archivePath = join(tempDir, 'locked.birdbrain')

    try {
      const caseId = await createCase(page, 'Encrypted Import Case')
      await seedCapture(page, caseId, 'https://example.com/locked', 'Locked Capture')
      await stubSaveDialog(electronApp, archivePath)
      await page.getByTestId('topbar-case-name').click()
      await page.getByRole('menuitem', { name: 'Export…', exact: true }).click()
      const form = page.getByRole('dialog', { name: 'Export Encrypted Import Case' })
      await form.getByRole('radio', { name: /^Case Archive/ }).check()
      await form.getByRole('switch', { name: 'Encrypt with a passphrase' }).click()
      await form.getByLabel('Passphrase', { exact: true }).fill(passphrase)
      await form.getByLabel('Repeat the passphrase').fill(passphrase.trim())
      await form.getByTestId('export-submit').click()
      await expect(form.getByRole('alert')).toHaveText('The two passphrases do not match.')
      await form.getByLabel('Repeat the passphrase').fill(passphrase)
      await form.getByTestId('export-submit').click()
      // The dialog first: as it closes it says the same words as the notice.
      await expect(form).toHaveCount(0, { timeout: 15000 })
      await expect(page.getByText('Case Archive saved')).toBeVisible()
      const written = await readFile(archivePath)
      expect(written.toString('latin1', 0, 22)).toBe('age-encryption.org/v1\n')

      await page.evaluate(() => {
        window.location.hash = '/'
      })
      await stubOpenDialog(electronApp, archivePath)
      await page.getByTestId('import-case-btn').click()
      const dialog = page.getByRole('dialog', { name: 'Import Case Archive' })
      await expect(dialog.getByText('This file is encrypted')).toBeVisible()
      await expect(dialog.getByText('Encrypted Import Case')).toHaveCount(0)

      const field = dialog.getByLabel('Passphrase')
      await expect(field).toBeFocused()
      await field.fill(passphrase.trim())
      await field.press('Enter')
      await expect(dialog.getByRole('alert')).toHaveText(
        'The passphrase is wrong, or the file is damaged.'
      )
      await expect(dialog.getByRole('button', { name: 'Import case' })).toHaveCount(0)

      await field.fill(passphrase)
      await dialog.getByRole('button', { name: 'Open archive' }).click()
      await expect(dialog.getByTestId('archive-checks-passed')).toBeVisible()
      await dialog.getByRole('button', { name: 'Import case' }).click()
      await page.waitForURL(/#\/cases\/.+\/overview/, { timeout: 15000 })
      expect(page.url()).not.toContain(caseId)
      await page.click('button[aria-label="Captures"]')
      await expect(page.getByText('Locked Capture')).toBeVisible()

      await expectNotInProfile(electronApp, passphrase.trim())
    } finally {
      await rm(tempDir, { recursive: true, force: true }).catch(() => {})
    }
  })

  test('writes an age file that decrypts to an archive the app accepts', async ({
    electronApp,
    page
  }) => {
    const passphrase = '  brass anchor  tidal maple '
    const tempDir = await mkdtemp(join(tmpdir(), 'birdbrain-archive-'))
    const encryptedPath = join(tempDir, 'locked.birdbrain.age')
    const decryptedPath = join(tempDir, 'opened.birdbrain')

    try {
      const caseId = await createCase(page, 'Encrypted Archive Case')
      await seedCapture(page, caseId, 'https://example.com/locked', 'Locked Capture')
      await stubSaveDialog(electronApp, encryptedPath)
      const result = await page.evaluate(
        ({ id, words }) => (window as unknown as Bridge).birdbrain.cases.exportArchive(id, words),
        { id: caseId, words: passphrase }
      )
      expect(result).toEqual({ canceled: false, filePath: encryptedPath })

      const encrypted = await readFile(encryptedPath)
      expect(encrypted.toString('latin1', 0, 22)).toBe('age-encryption.org/v1\n')
      await writeFile(decryptedPath, await decryptArchive(encrypted, passphrase))

      await stubOpenDialog(electronApp, decryptedPath)
      const report = await page.evaluate(() =>
        (window as unknown as Bridge).birdbrain.cases.inspectArchive()
      )
      expect(report).toMatchObject({
        caseName: 'Encrypted Archive Case',
        counts: { captures: 1 },
        verification: { overallValid: true }
      })

      await expectNotInProfile(electronApp, passphrase.trim())
    } finally {
      await rm(tempDir, { recursive: true, force: true }).catch(() => {})
    }
  })
})
