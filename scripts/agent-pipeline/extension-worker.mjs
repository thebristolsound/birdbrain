/* global document */
import { URL } from 'node:url'
import { chromium } from '/work/node_modules/@playwright/test/index.mjs'

const [side] = process.argv.slice(2)
if (!['before', 'after'].includes(side)) throw new Error('missing capture side')
const context = await chromium.launchPersistentContext('/tmp/extension-profile', {
  executablePath: '/usr/bin/chromium',
  headless: false,
  ignoreDefaultArgs: ['--disable-extensions'],
  timeout: 30_000,
  viewport: { width: 480, height: 700 },
  args: [
    '--no-sandbox',
    '--disable-gpu',
    '--disable-dev-shm-usage',
    '--disable-extensions-except=/work/extension/dist',
    '--load-extension=/work/extension/dist'
  ]
})
try {
  const worker =
    context.serviceWorkers()[0] ??
    (await context.waitForEvent('serviceworker', { timeout: 15_000 }))
  const id = new URL(worker.url()).host
  for (const scenario of ['popup', 'options']) {
    const page = await context.newPage()
    await page.goto(`chrome-extension://${id}/${scenario}.html`)
    if (scenario === 'popup')
      await page.getByRole('button', { name: 'Retry connection', exact: true }).waitFor()
    else await page.getByRole('heading', { name: 'Birdbrain', exact: true }).waitFor()
    await page.evaluate(() => document.documentElement.classList.add('dark'))
    await page.screenshot({ path: `/output/${scenario}-${side}.png`, animations: 'disabled' })
    await page.close()
  }
} finally {
  await context.close()
}
