import { createServer as createHttpsServer, type Server } from 'https'
import { createHash, X509Certificate } from 'crypto'
import { mkdtempSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import type { Page } from '@playwright/test'
import { test, expect } from './fixtures/electronApp'
import { createCase, seedCapture, serverToken } from './fixtures/seed'
import { startSocks5Proxy, type Socks5Proxy } from './fixtures/socks5Proxy'
import { makeTestCertificate } from './fixtures/testCertificate'

test.describe('Forensics tab', () => {
  test('renders chain sections for mhtml and legacy banner for html', async ({
    electronApp,
    page
  }) => {
    await page.evaluate(() => {
      window.location.hash = '/cases/new?blank=true'
    })
    await page.waitForSelector('[data-testid="case-name-input"]', { timeout: 10000 })
    await page.fill('[data-testid="case-name-input"]', 'Forensics E2E')
    await page.click('[data-testid="case-create-btn"]')
    // Case creation lands on the Overview page, whose URL still carries the case id.
    await page.waitForURL(/#\/cases\/.+\/overview/, { timeout: 10000 })

    const caseIdMatch = page.url().match(/cases\/([^/]+)/)
    expect(caseIdMatch).toBeTruthy()
    const caseId = caseIdMatch![1]

    // Seed an MHTML capture with forensic fields.
    await seedCapture(page, caseId, await serverToken(page), {
      slug: 'forensics-mhtml',
      title: 'Forensics MHTML',
      text: 'mhtml body',
      mhtml: '<html><body>mhtml</body></html>'
    })

    // Seed a legacy HTML capture directly. The Hono server only ingests MHTML,
    // so we insert a `format='html'` row via better-sqlite3 against the same
    // user-data DB. The renderer's first read of the capture list happens after
    // the navigate below, so React Query sees both rows on its initial fetch.
    await electronApp.evaluate(
      async ({ app }, { caseId }) => {
        // The evaluate callback runs in the main process global scope where
        // top-level `require` and dynamic import are unavailable. Build a
        // require via `process.getBuiltinModule('module').createRequire`,
        // anchored at the running electron binary so node_modules resolve.
        const proc = process as NodeJS.Process & {
          getBuiltinModule: (name: string) => unknown
        }
        const moduleApi = proc.getBuiltinModule('module') as {
          createRequire: (filename: string) => NodeRequire
        }
        const req = moduleApi.createRequire(process.execPath)
        const Database = req('better-sqlite3') as typeof import('better-sqlite3')
        const path = req('path') as typeof import('path')
        const userData = process.env.BIRDBRAIN_USER_DATA || app.getPath('userData')
        const db = new Database(path.join(userData, 'birdbrain.db'))
        try {
          const id = 'legacy-' + Math.random().toString(36).slice(2, 10)
          const now = new Date().toISOString()
          db.prepare(
            `INSERT INTO captures (
               id, case_id, url, title, html_path, screenshot_path, hash, timestamp, headers, created_at,
               format, mhtml_path, size_bytes, manifest_index, prev_hash, entry_hash,
               tool_version, extension_version, browser_version, user_agent, http_status,
               operator_id, operator_name
             ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
          ).run(
            id,
            caseId,
            'https://example.com/forensics-html',
            'Legacy HTML',
            null,
            null,
            Array.from({ length: 64 }, () => Math.floor(Math.random() * 16).toString(16)).join(''),
            now,
            null,
            now,
            'html',
            null,
            null,
            null,
            null,
            null,
            null,
            null,
            null,
            null,
            null,
            null,
            null
          )
        } finally {
          db.close()
        }
      },
      { caseId }
    )

    const win = electronApp.windows()[0]
    await win.setViewportSize({ width: 1400, height: 900 })

    await page.evaluate((caseId) => {
      window.location.hash = `/cases/${caseId}/captures`
    }, caseId)

    await page.getByTestId('capture-item').first().waitFor({ timeout: 10000 })

    // MHTML path. Forensics content lives in the inspector's Chain of custody
    // section, which starts closed: the header chip states the status, and
    // Re-verify sits on the section's heading.
    const mhtmlItem = page.getByTestId('capture-item').filter({ hasText: 'Forensics MHTML' })
    await mhtmlItem.click()

    const custody = page.getByTestId('custody-section-toggle')
    const custodyBody = page.getByTestId('custody-section-body')
    await expect(custody).toHaveAttribute('aria-expanded', 'false')
    await expect(custodyBody).toHaveCount(0)
    await expect(page.getByTestId('forensics-reverify-btn')).toBeVisible()
    await expect(page.getByTestId('capture-details-provenance-label')).toHaveText('Not verified')
    const headerTime = page.getByTestId('capture-details-last-verification')
    const custodyTime = page.getByTestId('forensics-last-verification')
    await expect(headerTime).toHaveCount(0)

    await custody.click()
    await expect(custodyBody).toBeVisible()
    await expect(page.getByText(/^Hash chain$/i)).toBeVisible()
    await expect(page.getByText(/^Identity$/i)).toBeVisible()
    await expect(page.getByText(/^Capture environment$/i)).toBeVisible()
    await expect(page.getByText(/^Headers$/i)).toHaveCount(0)
    await expect(page.getByTestId('forensics-legacy-banner')).toHaveCount(0)
    await expect(page.getByTestId('forensics-chain-status-label')).toHaveText('Not verified')
    await expect(custodyTime).toHaveCount(0)

    // Re-verify needs no open section: the chip takes the new status while it is closed.
    await custody.click()
    await expect(custodyBody).toHaveCount(0)
    await page.getByTestId('forensics-reverify-btn').click()
    await expect(page.getByTestId('forensics-reverify-btn')).toBeEnabled({ timeout: 5000 })
    await expect(page.getByTestId('capture-details-provenance-label')).toHaveText(
      'Matches the recorded hash'
    )
    await expect(headerTime).toHaveText(/^Last verification: .+ UTC$/)
    await expect(custodyBody).toHaveCount(0)

    await custody.click()
    await expect(page.getByTestId('forensics-chain-status-label')).toHaveText(
      'Matches the recorded hash'
    )
    await expect(custodyTime).toHaveText((await headerTime.textContent())!)

    // Legacy path. The section stays as it was left, open, for the next Capture.
    const legacyItem = page.getByTestId('capture-item').filter({ hasText: 'Legacy HTML' })
    await legacyItem.click()

    await expect(custody).toHaveAttribute('aria-expanded', 'true')
    await expect(page.getByTestId('forensics-legacy-banner')).toBeVisible()
    await expect(page.getByText(/^Hash chain$/i)).toHaveCount(0)
    await expect(page.getByText(/^Identity$/i)).toBeVisible()
    await expect(headerTime).toHaveCount(0)
    await expect(custodyTime).toHaveCount(0)
  })
})

// How a Capture was taken (#1816), under a real Electron: a background capture of an HTTPS page
// sent through a SOCKS5 proxy signs every fact the section shows, and an extension capture taken
// while the Egress was Direct signs none of them. The target and the proxy both run on
// 127.0.0.1, through the e2e loopback switch (#1726) and the test certificate allowance.
const LONG_LABEL = 'HarborProxyAmsterdamExitRotatingResidentialPoolSecondFloorRack'.repeat(2)

interface ActivityEvent {
  type: string
  url: string
  captureId?: string
}

async function recaptureThrough(page: Page, caseId: string, url: string): Promise<ActivityEvent> {
  await page.evaluate(() => {
    const w = window as unknown as {
      activity: ActivityEvent[]
      birdbrain: { onCaptureActivity: (cb: (event: ActivityEvent) => void) => () => void }
    }
    w.activity = []
    w.birdbrain.onCaptureActivity((event) => w.activity.push(event))
  })
  await page.evaluate(
    async ({ id, target }) => {
      const w = window as unknown as {
        birdbrain: {
          recapture: { enqueue: (p: { caseId: string; urls: string[] }) => Promise<unknown> }
        }
      }
      await w.birdbrain.recapture.enqueue({ caseId: id, urls: [target] })
    },
    { id: caseId, target: url }
  )
  const handle = await page.waitForFunction(
    (target) => {
      const w = window as unknown as { activity: ActivityEvent[] }
      return (
        w.activity.find((e) => e.url === target && e.type !== 'queued' && e.type !== 'received') ??
        null
      )
    },
    url,
    { timeout: 140000 }
  )
  return (await handle.jsonValue()) as ActivityEvent
}

async function setEgress(page: Page, egress: object): Promise<void> {
  await page.evaluate(async (value) => {
    const w = window as unknown as {
      birdbrain: { settings: { update: (partial: object) => Promise<unknown> } }
    }
    await w.birdbrain.settings.update({ egress: value })
  }, egress)
}

test.describe('How it was taken', () => {
  let target: Server
  let targetUrl: string
  let proxy: Socks5Proxy
  let caDir: string
  const previousExtraCaCerts = process.env.NODE_EXTRA_CA_CERTS

  test.beforeAll(async () => {
    const { key, cert, ca } = makeTestCertificate()
    caDir = mkdtempSync(join(tmpdir(), 'birdbrain-method-ca-'))
    const caPath = join(caDir, 'ca.pem')
    writeFileSync(caPath, ca)
    process.env.NODE_EXTRA_CA_CERTS = caPath
    target = createHttpsServer({ key, cert }, (_req, res) => {
      res.writeHead(200, { 'content-type': 'text/html', 'cache-control': 'no-store' })
      res.end('<!doctype html><title>Method Fixture</title><p>method fixture page</p>')
    })
    await new Promise<void>((resolve) => target.listen(0, '127.0.0.1', resolve))
    const address = target.address()
    const port = typeof address === 'object' && address ? address.port : 0
    targetUrl = `https://127.0.0.1:${port}/method`
    proxy = await startSocks5Proxy((host, to) => host === '127.0.0.1' && to === port)
    process.env.BIRDBRAIN_E2E_ALLOW_LOOPBACK = '1'
    process.env.BIRDBRAIN_E2E_TRUST_CERT_SHA256 = createHash('sha256')
      .update(new X509Certificate(cert).raw)
      .digest('hex')
  })

  test.afterAll(async () => {
    delete process.env.BIRDBRAIN_E2E_ALLOW_LOOPBACK
    delete process.env.BIRDBRAIN_E2E_TRUST_CERT_SHA256
    if (previousExtraCaCerts === undefined) delete process.env.NODE_EXTRA_CA_CERTS
    else process.env.NODE_EXTRA_CA_CERTS = previousExtraCaCerts
    await proxy.close()
    await new Promise<void>((resolve) => target.close(() => resolve()))
    rmSync(caDir, { recursive: true, force: true })
  })

  test('shows every fact a background capture signed, and none for an extension capture', async ({
    electronApp,
    page
  }) => {
    test.setTimeout(180000)
    const caseId = await createCase(page, 'How It Was Taken E2E')
    // Taken while the Egress is Direct, so its entry carries none of the facts.
    await seedCapture(page, caseId, await serverToken(page), {
      slug: 'method-extension',
      title: 'Extension Method',
      mhtml: '<html><body>extension</body></html>'
    })
    await setEgress(page, {
      kind: 'proxy',
      proxyUrl: `socks5://127.0.0.1:${proxy.port}`,
      label: LONG_LABEL
    })
    const end = await recaptureThrough(page, caseId, targetUrl)
    expect(end.type).toBe('stored')

    await electronApp.windows()[0].setViewportSize({ width: 1400, height: 900 })
    await page.evaluate((id) => {
      window.location.hash = `/cases/${id}/captures`
    }, caseId)
    await page.getByTestId('capture-item').filter({ hasText: 'Method Fixture' }).click()
    // The details panel at its narrowest: its separator dragged past the 320 pixel minimum.
    const separator = page.getByRole('separator').nth(1)
    const handle = (await separator.boundingBox())!
    await page.mouse.move(handle.x + handle.width / 2, handle.y + handle.height / 2)
    await page.mouse.down()
    await page.mouse.move(handle.x + 600, handle.y + handle.height / 2, { steps: 12 })
    await page.mouse.up()
    const aside = (await page.getByTestId('capture-details').boundingBox())!
    expect(aside.width).toBeLessThan(330)

    const section = page.getByTestId('capture-method-section')
    const summary = section.getByTestId('capture-method-summary')
    await expect(summary).not.toHaveText(/Reading the signed record/, { timeout: 15000 })
    await expect(summary).not.toHaveAttribute('data-tone', 'quiet')
    await section.getByTestId('capture-method-toggle').click()
    const body = section.getByTestId('capture-method-body')
    await expect(body.getByTestId('capture-method-row-page-archive')).toContainText('Present')
    await expect(body.getByTestId('capture-method-row-transaction-record')).toContainText('Present')
    await expect(body.getByTestId('capture-method-row-scroll-to-load')).toContainText(
      /^Scroll-to-load(Ran|Did not run)/
    )
    await expect(body.getByTestId('capture-method-row-connection')).toContainText(/TLS 1\.[23]/)
    const egress = body.getByTestId('capture-method-row-egress')
    await expect(egress).toContainText(
      `Birdbrain asked the browser to use the proxy "${LONG_LABEL}"`
    )
    await expect(egress).toContainText('user agent sent: Mozilla/5.0')
    await expect(body.getByTestId('capture-method-row-certificate-refetch')).toContainText(
      'Skipped · the Egress was not Direct'
    )
    await expect(body.getByTestId('fact-not-recorded')).toHaveCount(0)
    // The long label wraps inside the panel rather than running past it.
    const panel = await section.boundingBox()
    const value = await egress.getByTestId('fact-recorded').boundingBox()
    expect(panel && value && value.x + value.width <= panel.x + panel.width).toBe(true)
    expect(
      await egress.evaluate((element) => {
        const range = document.createRange()
        const value = element.querySelector('[data-testid="fact-recorded"]')
        if (!value) throw new Error('The Egress value is missing')
        range.selectNodeContents(value)
        const bounds = element.getBoundingClientRect()
        return Array.from(range.getClientRects()).every(
          (rect) => rect.right <= bounds.right + 1 && rect.left >= bounds.left - 1
        )
      })
    ).toBe(true)

    // The extension capture records none of them.
    await page.getByTestId('capture-item').filter({ hasText: 'Extension Method' }).click()
    await expect(section.getByTestId('capture-method-summary')).toHaveText(
      'Extension Captures do not record how they were taken.',
      { timeout: 15000 }
    )
    await section.getByTestId('capture-method-toggle').click()
    await expect(section.getByTestId('fact-recorded')).toHaveCount(0)
    await expect(section.getByTestId('fact-not-recorded').first()).toBeVisible()

    // Bound TLS Details sit in the Headers & TLS tab, apart from the site certificate.
    await page.getByRole('button', { name: 'Data', exact: true }).click()
    await page.waitForURL(/#\/cases\/.+\/data/)
    await page.getByRole('treeitem', { name: /^Files/ }).click()
    const rows = page.getByRole('grid', { name: 'Files' }).locator('[data-testid^="artifact-row-"]')
    await rows.filter({ hasText: 'Method Fixture' }).click()
    const tabs = page.getByTestId('artifact-tabs')
    await tabs.getByRole('tab', { name: 'Headers & TLS' }).click()
    const bound = page.getByTestId('bound-tls-details')
    await expect(bound).toContainText('127.0.0.1', { timeout: 15000 })
    await expect(bound).toContainText('Birdbrain Test CA')
    await expect(page.getByTestId('tls-section')).toContainText(
      'No site certificate was fetched for this Capture.'
    )
  })

  test('keeps bound connection values out of a real re-fetched certificate chain', async ({
    page
  }) => {
    test.setTimeout(180000)
    const caseId = await createCase(page, 'Direct TLS Method E2E')
    const end = await recaptureThrough(page, caseId, targetUrl)
    expect(end.type).toBe('stored')
    await page.getByRole('button', { name: 'Data', exact: true }).click()
    await page.waitForURL(/#\/cases\/.+\/data/)
    await page.getByRole('treeitem', { name: /^Files/ }).click()
    await page
      .getByRole('grid', { name: 'Files' })
      .locator('[data-testid^="artifact-row-"]')
      .filter({ hasText: 'Method Fixture' })
      .click()
    await page.getByTestId('artifact-tabs').getByRole('tab', { name: 'Headers & TLS' }).click()
    const bound = page.getByTestId('bound-tls-details')
    await expect(bound).toContainText(/TLS 1\.[23]/)
    await expect(bound).toContainText('Birdbrain Test CA')
    const chain = page.getByTestId('tls-section')
    await expect(chain.getByTestId('tls-cert-0')).toContainText('Birdbrain Test CA')
    await expect(chain).toContainText('It does not show which certificate the captured page used.')
    await expect(chain).not.toContainText(/TLS 1\.[23]/)
    await expect(chain.getByText('Key exchange', { exact: true })).toHaveCount(0)
    await expect(chain.getByText('Cipher', { exact: true })).toHaveCount(0)
    await expect(chain.getByTestId('bound-tls-details')).toHaveCount(0)
    await expect(page.getByTestId('bound-tls')).not.toContainText('separate connection')
  })
})
