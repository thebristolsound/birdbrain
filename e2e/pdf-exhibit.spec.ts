import { createHash } from 'crypto'
import { mkdtemp, readdir, readFile, rm, stat, writeFile } from 'fs/promises'
import { createServer, type AddressInfo } from 'net'
import { tmpdir } from 'os'
import { join } from 'path'
import type { ElectronApplication, Page } from '@playwright/test'
import type { BirdbrainAPI } from '@shared/birdbrainApi'
import {
  attachmentList,
  FIRST_CONTENT,
  flate,
  japaneseFont,
  makePdf,
  pdfStream,
  savedAgain,
  textPage
} from '../tests/helpers/makePdf'
import { test, expect } from './fixtures/electronApp'
import { createCase } from './fixtures/seed'

// A PDF on the Data screen (#1190), read by the built app in the process it forks for the file.
// The unit tests call the reader in-process, under a runtime pdf.js takes for Node; in the app's
// own utility process it takes another path.

type Win = { birdbrain: BirdbrainAPI }

const row = (page: Page, name: string) =>
  page.locator('[data-testid^="artifact-row-"]').filter({ hasText: name })

async function openNode(page: Page, key: string): Promise<void> {
  await page.getByTestId(`data-tree-node-${key}`).locator('button').last().click()
}

async function showRow(page: Page, name: string): Promise<void> {
  await row(page, name).getByText(name, { exact: true }).click()
  await expect(page.getByTestId('artifact-tabs')).toContainText(name)
}

test.describe('PDF Exhibit', () => {
  let dir: string

  test.beforeEach(async ({ page }) => {
    // Wide enough for a pooled row to show its name beside its buttons.
    await page.setViewportSize({ width: 1400, height: 900 })
    dir = await mkdtemp(join(tmpdir(), 'birdbrain-pdf-e2e-'))
  })
  test.afterEach(async () => {
    await rm(dir, { recursive: true, force: true })
  })

  async function upload(app: ElectronApplication, page: Page, files: Record<string, Buffer>) {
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
    for (const name of Object.keys(files)) await expect(row(page, name)).toBeVisible()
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
          return { name, digest, modified: (await stat(path)).mtimeMs }
        })
    )
  }

  test('shows an earlier version and a packed file, and stores neither (#1191)', async ({
    electronApp,
    page
  }) => {
    const packed = 'date,amount'
    const caseId = await createCase(page, 'PDF History E2E')
    await upload(electronApp, page, {
      'saved-twice.pdf': savedAgain(
        makePdf({
          pages: [textPage('Amount 100')],
          catalog: attachmentList(['ledger.csv', 6]),
          objects: [pdfStream(packed)]
        }),
        { [FIRST_CONTENT]: pdfStream(textPage('Amount 900')) }
      )
    })
    const before = await caseFiles(page, caseId)

    await showRow(page, 'saved-twice.pdf')
    await expect(page.getByTestId('pdf-page-1')).toContainText('Amount 900')
    await page.getByTestId('pdf-versions').getByRole('button', { name: 'Version 1 of 2' }).click()
    await expect(page.getByTestId('pdf-page-1')).toContainText('Amount 100')
    await expect(page.getByTestId('pdf-version-scope')).toContainText('This is version 1 of 2')
    const file = page.getByTestId('pdf-file')
    await expect(file).toContainText('ledger.csv')
    await expect(file).toContainText(createHash('sha256').update(packed).digest('hex'))
    // The built app holds a copy of the PDF library, whose own lists the reader has to find.
    await expect(page.getByTestId('pdf-files-notice')).toHaveCount(0)
    expect(await caseFiles(page, caseId)).toEqual(before)
  })

  test('shows a pooled and a committed PDF, and signs its text and metadata at the commit only', async ({
    electronApp,
    page
  }) => {
    test.setTimeout(90000)
    // The address the file names in every place this test knows a PDF can hold one.
    const contacts: string[] = []
    const server = createServer((socket) => {
      contacts.push('a connection')
      socket.destroy()
    })
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/asked`
    const script = `<< /S /JavaScript /JS (app.launchURL\\("${url}"\\)) >>`

    try {
      const caseId = await createCase(page, 'PDF Exhibit E2E')
      // A trusted timestamp is its own manifest entry, added some time after the commit.
      await page.evaluate(() =>
        (window as unknown as Win).birdbrain.settings.update({ tsaEnabled: false })
      )
      await upload(electronApp, page, {
        'ledger.pdf': makePdf({
          pages: [textPage('Opening balance', 'Second line'), textPage('Closing balance')],
          info: "/Title (Ledger) /CreationDate (D:20260102030405+01'00') /CaseRef (X-1)",
          catalog: `/OpenAction ${script} /URI << /Base (${url}) >>`,
          page: `/AA << /O ${script} >>`
        }),
        'japanese.pdf': makePdf({
          pages: ['BT /F2 12 Tf 72 700 Td <65E5672C> Tj ET'],
          font: japaneseFont('UniJIS-UTF16-H')
        }),
        'damaged.pdf': makePdf({
          pages: [flate(textPage('Lost'), (bytes) => bytes.fill(0, 0, 2))]
        }),
        'broken.pdf': Buffer.from('%PDF-1.7\nnothing more')
      })

      // A pooled PDF shows before it is committed.
      await showRow(page, 'ledger.pdf')
      await expect(page.getByTestId('pdf-page-1')).toContainText('Opening balance\nSecond line')
      await row(page, 'ledger.pdf').locator('[data-testid^="staging-commit-"]').click()
      await expect(row(page, 'ledger.pdf')).toHaveCount(0)
      const before = await caseFiles(page, caseId)
      const signed = await page.evaluate(async (id) => {
        const { entries } = await (window as unknown as Win).birdbrain.manifest.snapshot(id)
        return entries.map((line) => (line.parsed ? line.entry.type : 'unread'))
      }, caseId)
      expect(signed).toEqual(['exhibit', 'derivation', 'derivation'])
      const text = before.find(({ name }) => name.endsWith('_text.txt'))
      expect(text?.digest).toBe(
        createHash('sha256').update('Opening balance\nSecond line\fClosing balance').digest('hex')
      )
      expect(before.filter(({ name }) => name.endsWith('_metadata.json'))).toHaveLength(1)

      await showRow(page, 'broken.pdf')
      await expect(page.getByTestId('pdf-refused')).toContainText('could not be opened')
      await showRow(page, 'japanese.pdf')
      await expect(page.getByTestId('pdf-notice')).toContainText('UniJIS-UTF16-H')
      await expect(page.getByTestId('pdf-no-text')).toHaveCount(0)
      await showRow(page, 'damaged.pdf')
      await expect(page.getByTestId('pdf-notice')).toContainText('on page 1,')
      await expect(page.getByTestId('pdf-no-text')).toHaveCount(0)

      await openNode(page, 'kind:document')
      await showRow(page, 'ledger.pdf')
      await expect(page.getByTestId('artifact-tabs')).toContainText('Page 2 of 2')
      await expect(page.getByTestId('pdf-page-2')).toContainText('Closing balance')
      await expect(page.getByTestId('pdf-notice')).toHaveCount(0)
      await expect(page.getByTestId('pdf-stated')).toContainText("D:20260102030405+01'00'")
      await expect(page.getByTestId('pdf-stated')).toContainText('CaseRef')
      await expect(page.getByTestId('pdf-facts')).toContainText('1.7')

      expect(await caseFiles(page, caseId)).toEqual(before)

      // A PDF the reader met damage on commits, and says that its text was not signed.
      await openNode(page, 'staging')
      await row(page, 'damaged.pdf').locator('[data-testid^="staging-commit-"]').click()
      await expect(page.getByText('The text of damaged.pdf was not recorded')).toBeVisible()
      expect(contacts).toEqual([])
    } finally {
      await new Promise((resolve) => server.close(resolve))
    }
  })
})
