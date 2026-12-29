import { test, expect } from './fixtures/electronApp'
import { createCase, mhtmlPage, seedCapture, serverToken } from './fixtures/seed'
import { mkdtemp, rm, writeFile } from 'fs/promises'
import { createServer } from 'http'
import type { AddressInfo } from 'net'
import { tmpdir } from 'os'
import { join } from 'path'
import type { ElectronApplication, Page } from '@playwright/test'
import { MHTML_PARTITION } from '@shared/constants'

// What Chromium does by itself with an image that a stored MHTML page names and its archive does
// not hold, when the app's request filter is gone (#925, a question #904 left open).
//
// The answer: it issues no request for an `http:`, `https:` or `file://host/` image. Measured with
// Electron 45.8.2 on Linux.
//
// The limits of that answer:
// - It says whether Chromium issues a request, not which of its rules stops one. A `file:` image in
//   a page that is not a local file has a rule of its own.
// - "Chromium does not today" is not "our control refuses it". The control is the filter that
//   src/main/index.ts puts on the partition, and nothing here is a reason to loosen it.
// - An Electron upgrade runs this spec and so measures it again. If the last assertions
//   then fail, the answer above has changed, and only the filter still refuses these requests.

const PAGE_URL = 'http://mhtml-loader.invalid/page'
const HTTPS_IMAGE = 'https://https-image.mhtml-loader.invalid/outside.png'
const FILE_IMAGE = 'file://file-image.mhtml-loader.invalid/share/outside.png'

/** The images the archive does not hold, by scheme. */
function outsideImages(loopback: string): Record<string, string> {
  return {
    http: `${loopback}/outside.png`,
    https: HTTPS_IMAGE,
    // On Windows this address is a connection to a file server, so neither page names it there.
    ...(process.platform === 'win32' ? {} : { file: FILE_IMAGE })
  }
}

const INLINE_COLOUR = { r: 0, g: 128, b: 255 }
const INLINE_IMAGE = `data:image/svg+xml,${encodeURIComponent(
  '<svg xmlns="http://www.w3.org/2000/svg" width="200" height="200">' +
    `<rect width="200" height="200" fill="rgb(${Object.values(INLINE_COLOUR).join(',')})"/></svg>`
)}`

/** One page for the guest and for the control: an inline image in the corner, then the others. */
function pageHtml(title: string, images: Record<string, string>): string {
  return (
    `<!doctype html><html><head><title>${title}</title></head><body>` +
    `<img src="${INLINE_IMAGE}" style="position:absolute;left:0;top:0;width:200px;height:200px">` +
    Object.values(images)
      .map((src) => `<img src="${src}" width="20" height="20">`)
      .join('') +
    '</body></html>'
  )
}

/** A loopback server that records what reaches it. */
async function startImageServer() {
  const requests: string[] = []
  const server = createServer((req, res) => {
    requests.push(req.url ?? '')
    res.writeHead(404, { 'Cache-Control': 'no-store' }).end()
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  return {
    origin: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    requests,
    stop: () => new Promise((resolve) => server.close(resolve))
  }
}

type Recorded = { url: string; webContentsId?: number }

/**
 * Takes the app's request filter off the partition. Electron keeps one `onBeforeRequest` listener
 * per session, so setting this one, which records every URL and allows it, removes the app's.
 */
async function replaceFilter(app: ElectronApplication): Promise<void> {
  await app.evaluate(({ session }, partition) => {
    const recorded: Recorded[] = []
    Object.assign(globalThis, { recorded })
    session.fromPartition(partition).webRequest.onBeforeRequest((details, callback) => {
      recorded.push({ url: details.url, webContentsId: details.webContentsId })
      callback({})
    })
  }, MHTML_PARTITION)
}

/** The URLs one page asked for, in order. */
async function requestsOf(app: ElectronApplication, webContentsId: number): Promise<string[]> {
  const recorded = await app.evaluate(
    () => (globalThis as unknown as { recorded: Recorded[] }).recorded
  )
  return recorded.filter((entry) => entry.webContentsId === webContentsId).map(({ url }) => url)
}

/** The viewer's guest once it has loaded: its page, and the colour where the inline image sits. */
async function guestPage(app: ElectronApplication) {
  return app.evaluate(async ({ webContents }) => {
    const guest = webContents.getAllWebContents().find((wc) => wc.getType() === 'webview')
    if (!guest || guest.isLoading()) return null
    const corner = await guest.capturePage({ x: 100, y: 100, width: 1, height: 1 })
    const [b, g, r] = corner.toBitmap()
    return { id: guest.id, url: guest.getURL(), title: guest.getTitle(), colour: { r, g, b } }
  })
}

/** Loads a plain HTML file on the guest's partition, with scripts off as they are in the guest. */
async function loadControl(app: ElectronApplication, file: string) {
  return app.evaluate(
    async ({ BrowserWindow }, { file, partition }) => {
      const win = new BrowserWindow({
        show: false,
        webPreferences: {
          sandbox: true,
          contextIsolation: true,
          nodeIntegration: false,
          javascript: false,
          partition
        }
      })
      await win.loadFile(file)
      return { id: win.webContents.id, title: win.webContents.getTitle() }
    },
    { file, partition: MHTML_PARTITION }
  )
}

async function openPageTab(page: Page, caseId: string): Promise<void> {
  await page.evaluate((id) => {
    window.location.hash = `/cases/${id}/captures`
  }, caseId)
  const rows = page.getByTestId('capture-item')
  await expect(rows).toHaveCount(1, { timeout: 15000 })
  await rows.first().click()
  await page.getByRole('tab', { name: 'Page', exact: true }).click()
  await expect(page.getByTestId('mhtml-viewer')).toBeVisible({ timeout: 15000 })
}

test.describe('an image outside the archive of a stored MHTML page, with no request filter', () => {
  let dir: string
  let server: Awaited<ReturnType<typeof startImageServer>>

  test.beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'birdbrain-mhtml-loader-'))
    server = await startImageServer()
  })

  test.afterEach(async () => {
    await server.stop()
    await rm(dir, { recursive: true, force: true })
  })

  test('Chromium issues no request for it, and does for the same image in a plain page', async ({
    electronApp,
    page
  }) => {
    test.setTimeout(120000)
    const images = outsideImages(server.origin)
    const caseId = await createCase(page, 'MHTML loader')
    // The page's own address is `http:`, so mixed-content blocking cannot stop the `http:` image.
    await seedCapture(page, caseId, await serverToken(page), {
      slug: 'mhtml-loader',
      url: PAGE_URL,
      mhtml: mhtmlPage(PAGE_URL, pageHtml('stored page', images))
    })
    await replaceFilter(electronApp)

    await openPageTab(page, caseId)
    await expect
      .poll(() => guestPage(electronApp), {
        message: 'the stored page loads in the guest and paints its inline image',
        timeout: 15000
      })
      .toMatchObject({ title: 'stored page', colour: INLINE_COLOUR })
    const guest = (await guestPage(electronApp))!
    // A late request would arrive before the control's, which come next, or in this wait.
    await page.waitForTimeout(2000)
    const reachedFromGuest = [...server.requests]

    // The control. A zero for the guest counts only beside these requests, which the same listener
    // records on the same partition in the same launch.
    const controlFile = join(dir, 'control.html')
    await writeFile(controlFile, pageHtml('control page', images))
    const control = await loadControl(electronApp, controlFile)
    expect(control.title).toBe('control page')
    const fromControl = await requestsOf(electronApp, control.id)
    for (const [scheme, url] of Object.entries(images)) {
      expect(fromControl, `the control asks for the ${scheme} image`).toContain(url)
    }
    expect(server.requests.slice(reachedFromGuest.length)).toEqual(['/outside.png'])

    // The answer. The listener did see this guest: it recorded the load of the stored file.
    const fromGuest = await requestsOf(electronApp, guest.id)
    expect(fromGuest, 'the listener records the load of the stored page').toContain(guest.url)
    const issued = Object.entries(images).map(([scheme, url]) => [scheme, fromGuest.includes(url)])
    expect(Object.fromEntries(issued), 'the images the guest asked for').toEqual({
      http: false,
      https: false,
      ...(process.platform === 'win32' ? {} : { file: false })
    })
    expect(reachedFromGuest, 'what reached the loopback server from the guest').toEqual([])
  })
})
