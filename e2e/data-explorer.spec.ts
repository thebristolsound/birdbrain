import { join } from 'node:path'
import { test, expect } from './fixtures/electronApp'
import { createCase, mhtmlPage, seedCapture, serverToken } from './fixtures/seed'

// The Data screen: the case's files as a tree, a table and a detail pane.
// search-dropdown.spec.ts only uses this screen as a backdrop; this spec reads
// what it says about two seeded captures.

test.describe('Data screen', () => {
  test('opens on the summary, lists captures, filters, and shows each detail tab', async ({
    electronApp,
    page
  }) => {
    test.setTimeout(60000)
    const caseId = await createCase(page, 'Data Screen E2E')
    const token = await serverToken(page)
    const alphaId = await seedCapture(page, caseId, token, {
      slug: 'alpha',
      title: 'Alpha listing',
      text: 'alpha extracted text line'
    })
    await seedCapture(page, caseId, token, {
      slug: 'bravo',
      title: 'Bravo listing',
      text: 'bravo extracted text line'
    })

    await electronApp.windows()[0].setViewportSize({ width: 1400, height: 900 })
    await page.getByRole('button', { name: 'Data', exact: true }).click()
    await page.waitForURL(/#\/cases\/.+\/data/)

    // The tree counts what the case holds.
    const tree = page.getByRole('tree', { name: 'Case data' })
    await expect(tree.getByRole('treeitem', { name: /^Captures\s*2$/ })).toBeVisible({
      timeout: 15000
    })
    await expect(tree.getByRole('treeitem', { name: /^Problems$/ })).toBeVisible()

    // The screen opens on the Summary, which says what was not checked and lists no file.
    const summary = page.getByTestId('summary-view')
    await expect(summary).toContainText('2 Exhibits have no check result')
    await expect(page.getByRole('grid', { name: 'Files' })).toHaveCount(0)
    await tree.getByRole('treeitem', { name: /^Files\s*2$/ }).click()

    // One table row per capture, each with an Exhibit number and what its last check found.
    const grid = page.getByRole('grid', { name: 'Files' })
    const rows = grid.locator('[data-testid^="artifact-row-"]')
    await expect(rows).toHaveCount(2)
    const alphaRow = rows.filter({ hasText: 'Alpha listing' })
    await expect(alphaRow).toContainText(/Alpha listing\d/)
    await expect(alphaRow).toContainText('No result')

    // The search box narrows the table by name.
    const search = page.getByRole('textbox', {
      name: 'Search files by name, kind, Exhibit number or SHA-256'
    })
    await search.fill('bravo')
    await expect(rows).toHaveCount(1)
    await expect(rows.first()).toContainText('Bravo listing')
    await search.fill('no-such-artifact')
    await expect(rows).toHaveCount(0)
    await page.getByRole('button', { name: 'Clear search' }).click()
    await expect(rows).toHaveCount(2)

    // Selecting a row drives the detail pane.
    await alphaRow.click()
    const tabs = page.getByTestId('artifact-tabs')
    await expect(tabs).toContainText('Alpha listing')

    await tabs.getByRole('tab', { name: 'Text', exact: true }).click()
    await expect(page.getByTestId('extracted-text-tab')).toContainText('alpha extracted text line')

    await tabs.getByRole('tab', { name: 'Details' }).click()
    const props = page.getByTestId('properties-tab')
    await expect(props).toContainText(/SHA-256[0-9a-f]{64}/)
    // The stored path names the case and the capture it belongs to. It
    // is built with path.join, so the separator follows the platform.
    await props.getByText('More details', { exact: true }).click()
    await expect(props).toContainText(join(caseId, `${alphaId}.mhtml`))
    await expect(props).toContainText('browser Chrome/120')
    await expect(props).toContainText('Mozilla/5.0')

    // The ledger tab verifies the hash chain for this case.
    await tabs.getByRole('tab', { name: 'Manifest', exact: true }).click()
    const ledger = page.getByTestId('manifest-ledger-tab')
    await expect(ledger.getByTestId('chain-verdict')).toContainText('Manifest check passed', {
      timeout: 15000
    })
    await expect(ledger).toContainText('https://example.com/alpha')
    await expect(ledger).not.toContainText('https://example.com/bravo')
    await ledger.getByTestId('ledger-show-all').click()
    await expect(page.getByTestId('manifest-ledger-view')).toContainText(
      'https://example.com/bravo'
    )
  })

  // The MHTML parts tab (#991) lists what main read from the stored file, over IPC.
  test('lists the parts of a stored MHTML, and says when the file is not one', async ({
    electronApp,
    page
  }) => {
    test.setTimeout(60000)
    const caseId = await createCase(page, 'MHTML Parts E2E')
    const token = await serverToken(page)
    const url = 'https://example.com/charlie'
    await seedCapture(page, caseId, token, {
      slug: 'charlie',
      url,
      title: 'Charlie listing',
      text: 'charlie extracted text line',
      mhtml: mhtmlPage(url, '<html><body><p>charlie</p></body></html>')
    })
    // The default seed body is a bare HTML page, with no MIME header block.
    await seedCapture(page, caseId, token, { slug: 'alpha', title: 'Alpha listing' })

    await electronApp.windows()[0].setViewportSize({ width: 1400, height: 900 })
    await page.getByRole('button', { name: 'Data', exact: true }).click()
    await page.waitForURL(/#\/cases\/.+\/data/)

    await page.getByRole('treeitem', { name: /^Files\s*2$/ }).click({ timeout: 15000 })
    const rows = page.getByRole('grid', { name: 'Files' }).locator('[data-testid^="artifact-row-"]')
    await expect(rows).toHaveCount(2)
    const tabs = page.getByTestId('artifact-tabs')

    await rows.filter({ hasText: 'Charlie listing' }).click()
    await expect(tabs).toContainText('Charlie listing')
    await tabs.getByRole('tab', { name: 'MHTML parts' }).click()
    const table = page.getByTestId('mhtml-parts-table')
    await page.getByTestId('mhtml-parts-technical').click()
    await expect(table.getByRole('columnheader', { name: 'SHA-256 (computed now)' })).toBeVisible()
    await expect(table.locator('tbody tr')).toHaveCount(1)
    const parts = table.getByTestId('mhtml-part-1')
    await expect(parts.getByTestId('mhtml-part-location')).toHaveText(`${url}main page`)
    await expect(parts).toContainText('text/html')
    await expect(parts).toContainText('binary')
    await expect(parts.getByTestId('mhtml-part-html')).toHaveText('part 0')
    await expect(parts.getByTestId('mhtml-part-sha256')).toHaveText(/^[0-9a-f]{64}$/)

    await rows.filter({ hasText: 'Alpha listing' }).click()
    await expect(tabs).toContainText('Alpha listing')
    await tabs.getByRole('tab', { name: 'MHTML parts' }).click()
    const refused = page.getByTestId('mhtml-parts-refused')
    await expect(refused).toHaveText(
      'This file is not a multipart MHTML file, so it has no parts to list.'
    )
    await expect(refused).toHaveAttribute('data-reason', 'no-mime-header')
  })
})
