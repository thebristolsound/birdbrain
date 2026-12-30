import { test, expect } from './fixtures/electronApp'
import { createServer, type Server } from 'http'
import { type AddressInfo } from 'net'

// The Background Jobs list in the status popover (#2124): what became of a pasted Batch, and what
// the Operator can do with each of its pages. All three pages are on one site, so they run one
// after another, and the first never answers.

test.describe('Batch view', () => {
  let server: Server
  let port: number

  test.beforeEach(async () => {
    process.env.BIRDBRAIN_E2E_ALLOW_LOOPBACK = '1'
    server = createServer((req, res) => {
      if (req.url === '/hangs') return
      res.writeHead(200, { 'content-type': 'text/html' })
      res.end('<!doctype html><title>Batch page</title><h1>Batch page</h1>')
    })
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    ;({ port } = server.address() as AddressInfo)
  })

  test.afterEach(async () => {
    delete process.env.BIRDBRAIN_E2E_ALLOW_LOOPBACK
    server.closeAllConnections()
    await new Promise<void>((resolve) => server.close(() => resolve()))
  })

  test('follows a pasted Batch, and cancels, dismisses and retries its pages', async ({ page }) => {
    test.setTimeout(120_000)
    const site = `127.0.0.1:${port}`
    await page.evaluate(() => {
      window.location.hash = '/cases/new?blank=true'
    })
    await page.getByTestId('case-name-input').fill('Ferry Line')
    await page.getByTestId('case-create-btn').click()
    await page.waitForURL(/#\/cases\/.+\/overview/, { timeout: 10_000 })
    await page.evaluate(() => {
      window.location.hash = window.location.hash.replace(/overview$/, 'captures')
    })
    await page.getByTestId('capture-menu-btn').click()
    await page
      .getByTestId('add-urls-input')
      .fill(['hangs', 'crew', 'fares'].map((path) => `http://${site}/${path}`).join('\n'))
    await page.getByTestId('add-urls-submit').click()
    await expect(page.getByTestId('add-urls-input')).toBeHidden()

    await page.getByTestId('status-group').click()
    const popover = page.getByRole('dialog', { name: 'Status' })
    const list = popover.getByRole('region', { name: 'Background Jobs' })
    const row = (path: string) => list.getByRole('listitem').filter({ hasText: `${site}/${path}` })
    const button = (action: string, path: string) =>
      list.getByRole('button', { name: `${action} ${site}/${path}`, exact: true })
    await expect(list.getByRole('group', { name: 'Batch of 3 · Ferry Line' })).toContainText(
      '1 running · 2 waiting'
    )
    await expect(row('hangs')).toContainText('Loading')
    await expect(row('crew')).toContainText('Waiting for 127.0.0.1 · 1 ahead on this site')
    await expect(row('fares')).toContainText('2 ahead on this site')

    // By keyboard: the row keeps the focus its button had.
    await button('Cancel', 'fares').press('Enter')
    await expect(row('fares')).toContainText('Cancelled')
    await expect(row('fares')).toBeFocused()
    await page.keyboard.press('Tab')
    await expect(button('Retry', 'fares')).toBeFocused()
    await button('Dismiss', 'fares').press('Enter')
    await expect(row('fares')).toHaveCount(0)
    await expect(list.getByRole('group', { name: 'Batch of 2 · Ferry Line' })).toBeVisible()

    // The running page gives its turn to the one behind it, which is stored.
    await button('Cancel', 'hangs').click()
    await expect(row('hangs')).toContainText('Cancelled')
    await expect(row('crew')).toContainText('Stored', { timeout: 60_000 })
    await expect(row('crew').getByRole('button')).toHaveCount(0)
    await expect(list.getByText(/^ended /)).toBeVisible()

    await button('Retry', 'hangs').click()
    await expect(row('hangs')).toContainText('Loading')
    await button('Cancel', 'hangs').click()
    await expect(row('hangs')).toContainText('Cancelled')
    await expect(popover).toBeVisible()
  })
})
