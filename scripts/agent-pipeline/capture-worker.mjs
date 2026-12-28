/* global window, document, FormData, Blob, atob */
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { Buffer } from 'node:buffer'
import { _electron } from '/work/node_modules/@playwright/test/index.mjs'
import { prepareProfile, profileLaunch } from '/work/scripts/dev-seed/profile.mjs'
import sharp from '/work/node_modules/sharp/dist/index.cjs'

const [side] = process.argv.slice(2)
if (!['before', 'after'].includes(side)) throw new Error('missing capture side')
const profile = await mkdtemp('/tmp/birdbrain-visual-')
await prepareProfile(profile, { operatorName: 'Screenshot Example', completedOnboarding: true })
const env = {
  ...process.env,
  ...profileLaunch(profile).env,
  BIRDBRAIN_E2E_VPN: 'seen',
  BIRDBRAIN_E2E_SHARING_OFF: '1'
}
delete env.ELECTRON_RUN_AS_NODE
const app = await _electron.launch({
  cwd: '/work',
  args: ['.', ...profileLaunch(profile).args, '--no-sandbox', '--disable-dev-shm-usage'],
  env
})
try {
  const page = await app.firstWindow()
  await page.waitForSelector('[data-testid="app-ready"]', { timeout: 30_000 })
  await page.setViewportSize({ width: 1440, height: 900 })
  await page.emulateMedia({ reducedMotion: 'reduce', colorScheme: 'dark' })
  const shot = async (scenario) => {
    await page.evaluate(() => document.documentElement.classList.add('dark'))
    await page.screenshot({ path: `/output/${scenario}-${side}.png`, animations: 'disabled' })
  }
  await page.getByTestId('dashboard').waitFor()
  await shot('dashboard')
  await page.evaluate(() => {
    window.location.hash = '/cases/new?blank=true'
  })
  await page.getByTestId('case-name-input').fill('Fictional screenshot case')
  await page.getByTestId('case-create-btn').click()
  await page.waitForURL(/#\/cases\/.+\/overview/)
  const caseId = page.url().match(/cases\/([^/]+)/)?.[1]
  if (!caseId) throw new Error('new case not ready')
  const screenshot = await sharp({
    create: { width: 900, height: 600, channels: 3, background: '#e5e7eb' }
  })
    .composite([
      {
        input: Buffer.from(
          '<svg width="900" height="600"><text x="80" y="150" font-size="28">Invented capture fixture</text></svg>'
        )
      }
    ])
    .png()
    .toBuffer()
  // No route hands out the installation's token, so it is read from its file (#2379).
  const token = (await readFile(`${profile}/server-token`, 'utf-8')).trim()
  await page.evaluate(
    async ({ id, screenshot, token }) => {
      const base = 'http://127.0.0.1:19845'
      const form = new FormData()
      for (const [key, value] of Object.entries({
        source: 'manual',
        caseId: id,
        url: 'https://example.invalid/screenshot',
        title: 'Fictional capture',
        timestamp: '2026-01-01T00:00:00.000Z',
        textContent: 'Invented screenshot fixture',
        extensionVersion: '0.1.0',
        browserVersion: 'Fixture',
        userAgent: 'Screenshot fixture'
      })) {
        form.append(key, value)
      }
      form.append(
        'mhtml',
        new Blob(['<html><body>Invented screenshot fixture</body></html>'], {
          type: 'multipart/related'
        }),
        'capture.mhtml'
      )
      form.append(
        'screenshot',
        new Blob([Uint8Array.from(atob(screenshot), (ch) => ch.charCodeAt(0))], {
          type: 'image/png'
        }),
        'screenshot.png'
      )
      const response = await fetch(`${base}/api/captures`, {
        method: 'POST',
        body: form,
        headers: { 'X-Birdbrain-Token': token }
      })
      const result = await response.json()
      if (!response.ok || result.status !== 'ok') throw new Error('fixture capture failed')
      window.location.hash = `/cases/${id}/captures`
    },
    { id: caseId, screenshot: screenshot.toString('base64'), token }
  )
  await page.getByTestId('capture-item').first().click()
  await page.getByTestId('forensics-reverify-btn').waitFor()
  await page
    .locator('img')
    .evaluateAll((images) => Promise.all(images.map((image) => image.decode())))
  await shot('capture')
  await page.evaluate(() => {
    window.location.hash = '/settings'
  })
  await page.getByRole('tab', { name: 'Capture', exact: true }).waitFor()
  await shot('settings')
} finally {
  await app.close()
  await rm(profile, { recursive: true })
}
