import { createHash } from 'crypto'
import { copyFile, mkdtemp, readdir, readFile, rm, stat, writeFile } from 'fs/promises'
import { tmpdir } from 'os'
import { join } from 'path'
import type { ElectronApplication, Page } from '@playwright/test'
import type { BirdbrainAPI } from '@shared/birdbrainApi'
import { test, expect } from './fixtures/electronApp'
import { createCase } from './fixtures/seed'

// A tool report on the Data screen (#2299): committed in the built app, which reads it, stores its
// list as a file and signs that file's hash.

type Win = { birdbrain: BirdbrainAPI }

const FIXTURES = join(__dirname, '../src/packages/tool-report/tests/fixtures')

// SHA-256 of the list the Maigret fixture gives, the known answer of toolReportRecording.test.ts.
const MAIGRET_LIST = '23554289e20ce083ad250cd30975c233a95dcad529a34d65c64cbc446909107d'

const row = (page: Page, name: string) =>
  page.locator('[data-testid^="artifact-row-"]').filter({ hasText: name })

async function openNode(page: Page, key: string): Promise<void> {
  await page.getByTestId(`data-tree-node-${key}`).locator('button').last().click()
}

async function showReport(page: Page, name: string): Promise<void> {
  await row(page, name).getByText(name, { exact: true }).click()
  await expect(page.getByTestId('artifact-tabs')).toContainText(name)
  await page.getByTestId('artifact-tabs').getByRole('tab', { name: 'Tool report' }).click()
}

test.describe('Tool report Exhibit', () => {
  let dir: string

  test.beforeEach(async ({ page }) => {
    // Wide enough for a pooled row to show its name beside its buttons.
    await page.setViewportSize({ width: 1400, height: 900 })
    dir = await mkdtemp(join(tmpdir(), 'birdbrain-tool-report-e2e-'))
  })
  test.afterEach(async () => {
    await rm(dir, { recursive: true, force: true })
  })

  async function upload(app: ElectronApplication, page: Page, names: string[]): Promise<void> {
    await app.evaluate(
      ({ dialog }, filePaths) => {
        dialog.showOpenDialog = () => Promise.resolve({ canceled: false, filePaths })
      },
      names.map((name) => join(dir, name))
    )
    await page.getByRole('button', { name: 'Data', exact: true }).click()
    await openNode(page, 'staging')
    await page.getByTestId('staging-upload').click()
    for (const name of names) await expect(row(page, name)).toBeVisible()
  }

  /** The Case's own directory: every file in it, with its digest and modified time. */
  async function caseFiles(page: Page, caseId: string) {
    const { storage } = await page.evaluate(() =>
      (window as unknown as Win).birdbrain.diagnostics.get()
    )
    const entries = await readdir(join(storage.storageRoot, caseId), {
      recursive: true,
      withFileTypes: true
    })
    return Promise.all(
      entries
        .filter((entry) => entry.isFile())
        .map(async ({ parentPath, name }) => {
          const path = join(parentPath, name)
          const digest = createHash('sha256')
            .update(await readFile(path))
            .digest('hex')
          return { path, name, digest, modified: (await stat(path)).mtimeMs }
        })
    )
  }

  test('signs the list of a report at its commit, and says nothing of a file that is none', async ({
    electronApp,
    page
  }) => {
    test.setTimeout(60000)
    const caseId = await createCase(page, 'Tool Report E2E')
    // A trusted timestamp is its own manifest entry, added some time after the commit.
    await page.evaluate(() =>
      (window as unknown as Win).birdbrain.settings.update({ tsaEnabled: false })
    )
    await copyFile(join(FIXTURES, 'maigret-0.6.7-ndjson.json'), join(dir, 'maigret.json'))
    await writeFile(join(dir, 'ledger.csv'), 'date,amount\n2026-01-02,40\n')
    await upload(electronApp, page, ['ledger.csv', 'maigret.json'])
    const anchored = page.getByTestId('tool-report-anchored')
    const notices = page.locator('[data-sonner-toast]').filter({ hasText: /committed/i })

    // The list of a pooled report is a preview, and nothing of it is stored.
    await showReport(page, 'maigret.json')
    await expect(page.getByTestId('tool-report-not-anchored')).toBeVisible()
    await expect(page.getByTestId('tool-report-list')).toContainText('ExampleForum')
    expect((await caseFiles(page, caseId)).some(({ name }) => /records/.test(name))).toBe(false)

    await row(page, 'ledger.csv').locator('[data-testid^="staging-commit-"]').click()
    await expect(row(page, 'ledger.csv')).toHaveCount(0)
    await row(page, 'maigret.json').locator('[data-testid^="staging-commit-"]').click()
    await expect(notices).toContainText(['Committed maigret.json'])
    await expect(notices).toContainText(['read 3 records from it'])

    const before = await caseFiles(page, caseId)
    const stored = before.filter(({ name }) =>
      /^tool-report-[0-9a-f]{64}\.records\.json$/.test(name)
    )
    expect(stored.map(({ digest }) => digest)).toEqual([MAIGRET_LIST])
    const manifest = before.find(({ name }) => name === 'manifest.jsonl')!
    const entries = (await readFile(manifest.path, 'utf-8'))
      .split('\n')
      .filter(Boolean)
      .map((line) => JSON.parse(line) as Record<string, unknown>)
    expect(entries.map(({ type }) => type)).toEqual(['exhibit', 'exhibit', 'derivation'])
    expect(entries[2]).toMatchObject({
      derivation: 'transform:maigret-ndjson.v1',
      outputHash: MAIGRET_LIST
    })

    // The committed report shows as Stored, and showing it writes nothing.
    await openNode(page, 'kind:attachment')
    await showReport(page, 'maigret.json')
    await expect(anchored).toBeVisible()
    await expect(page.getByTestId('tool-report-adapter')).toContainText('Maigret report, 3 records')
    await expect(page.getByTestId('tool-report-list')).toContainText('ExampleForum')
    expect(await caseFiles(page, caseId)).toEqual(before)
    const { chain } = await page.evaluate(
      (id) => (window as unknown as Win).birdbrain.manifest.snapshot(id),
      caseId
    )
    expect(chain).toMatchObject({ valid: true })
  })
})
