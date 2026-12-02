/* global AbortSignal */
import { spawn } from 'node:child_process'
import { setTimeout } from 'node:timers/promises'
import { chromium } from '/work/node_modules/@playwright/test/index.mjs'

const [side] = process.argv.slice(2)
if (!['before', 'after'].includes(side)) throw new Error('missing capture side')
const server = spawn(
  '/runtime/node',
  [
    '/modules/mint/index.js',
    'dev',
    '--no-open',
    '--telemetry=false',
    '--port',
    '3000',
    '--disable-prefetch'
  ],
  {
    cwd: '/work/website/content',
    detached: true,
    stdio: ['ignore', 'pipe', 'pipe']
  }
)
let log = ''
for (const stream of [server.stdout, server.stderr])
  stream.on('data', (bytes) => {
    log = (log + bytes).slice(-16_384)
  })
let browser
function stopServer() {
  // Mint starts another server process. Close its group and pipes before leaving this namespace.
  try {
    process.kill(-server.pid, 'SIGKILL')
  } catch (error) {
    if (error.code !== 'ESRCH') throw error
  }
  server.stdout.destroy()
  server.stderr.destroy()
  server.unref()
}
try {
  let ready = false
  for (let attempt = 0; attempt < 60; attempt++) {
    if (server.exitCode !== null) throw new Error(`Mintlify exited: ${log}`)
    // A connection refusal is expected before the server listens; an HTTP error is not ready.
    const response = await fetch('http://127.0.0.1:3000/docs/index', {
      signal: AbortSignal.timeout(1000)
    }).catch(() => null)
    if (response?.ok) {
      ready = true
      break
    }
    await setTimeout(1000)
  }
  if (!ready) throw new Error(`offline Mintlify preview did not become ready: ${log}`)
  browser = await chromium.launch({
    executablePath: '/usr/bin/chromium',
    headless: false,
    args: ['--no-sandbox', '--disable-gpu', '--disable-dev-shm-usage']
  })
  const page = await browser.newPage({
    viewport: { width: 1440, height: 900 },
    colorScheme: 'dark'
  })
  await page.goto('http://127.0.0.1:3000/docs/index')
  await page.getByRole('heading', { name: 'Overview', exact: true }).waitFor()
  await page.screenshot({ path: `/output/overview-${side}.png`, animations: 'disabled' })
} finally {
  try {
    if (browser) await browser.close()
  } finally {
    stopServer()
  }
}
