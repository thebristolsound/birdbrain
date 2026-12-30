import { test, expect } from './fixtures/electronApp'
import { mhtmlPage, seedCapture, serverToken } from './fixtures/seed'
import { mkdtemp, readFile, rm, writeFile } from 'fs/promises'
import { join } from 'path'
import { tmpdir } from 'os'
import { pathToFileURL } from 'url'
import { readStoredZip } from '@main/services/zipRead'
import { createStoredZip } from '@main/services/zip'
import { LEGACY_HTML_PARTITION, MHTML_PARTITION } from '@shared/constants'

type Page = import('@playwright/test').Page
type ElectronApplication = import('@playwright/test').ElectronApplication
type Bridge = {
  birdbrain: {
    cases: {
      exportArchive: (caseId: string) => Promise<unknown>
      importArchive: (path: string, overrideTamper: boolean) => Promise<{ newCaseId: string }>
    }
  }
}

// The pre-v11 HTML viewer's navigation guard (#1708). No producer writes a
// `format: 'html'` capture any more, so this spec makes one the way an Operator
// still can receive one: in a case archive from an older install. It exports a real
// case, rewrites its one capture into the legacy format, and imports the result with
// the tamper override, which records the rewrite in the imported case's manifest.

const LEGACY_PAGE = (fileTarget: string) =>
  '<html><head>' +
  `<meta http-equiv="refresh" content="1;url=${fileTarget}">` +
  '</head><body><p>legacy page</p>' +
  '<iframe src="data:text/html,%3Cp%3Einline%20frame%3C/p%3E"></iframe>' +
  '<iframe srcdoc="&lt;p&gt;srcdoc frame&lt;/p&gt;"></iframe>' +
  '<iframe src="sibling.html"></iframe>' +
  '</body></html>'

async function createCase(page: Page, name: string): Promise<string> {
  await page.evaluate(() => {
    window.location.hash = '/cases/new?blank=true'
  })
  await page.waitForSelector('[data-testid="case-name-input"]', { timeout: 10000 })
  await page.fill('[data-testid="case-name-input"]', name)
  await page.click('[data-testid="case-create-btn"]')
  await page.waitForURL(/#\/cases\/.+\/overview/, { timeout: 10000 })
  return page.url().match(/cases\/([^/]+)/)![1]
}

async function seedMhtmlCapture(page: Page, caseId: string) {
  const result = await page.evaluate(
    async ({ caseId, token }) => {
      const body = [
        'MIME-Version: 1.0',
        'Content-Type: multipart/related; type="text/html"; boundary="B"',
        '',
        '--B',
        'Content-Type: text/html',
        'Content-Location: https://legacy.example/page',
        '',
        '<html><body>placeholder</body></html>',
        '--B--',
        ''
      ].join('\r\n')
      const form = new FormData()
      form.append('source', 'manual')
      form.append('caseId', caseId)
      form.append('url', 'https://legacy.example/page')
      form.append('title', 'Legacy page')
      form.append('timestamp', new Date().toISOString())
      form.append('textContent', 'legacy')
      form.append('extensionVersion', '0.1.0')
      form.append('browserVersion', 'Chrome/120')
      form.append('userAgent', 'Mozilla/5.0')
      form.append('mhtml', new Blob([body], { type: 'multipart/related' }), 'capture.mhtml')
      const r = await fetch('http://127.0.0.1:19845/api/captures', {
        method: 'POST',
        body: form,
        headers: { 'X-Birdbrain-Token': token }
      })
      return r.json()
    },
    { caseId, token: await serverToken(page) }
  )
  expect(result.status).toBe('ok')
}

// Turns the archive's one MHTML capture into a pre-v11 HTML capture, and adds a
// file beside it that a relative iframe in the page would resolve to once imported.
async function rewriteAsLegacy(
  archivePath: string,
  page: string,
  extra: { name: string; data: Buffer }[] = []
): Promise<void> {
  const entries = readStoredZip(await readFile(archivePath))
  const data = JSON.parse(entries.get('data.json')!.toString('utf-8'))
  const [capture] = data.captures as Record<string, unknown>[]
  capture.format = 'html'
  capture.mhtml_path = null
  capture.html_path = null
  const out = [...entries]
    .filter(([name]) => name !== `files/${capture.id}.mhtml`)
    .map(([name, buf]) => ({
      name,
      data: name === 'data.json' ? JSON.stringify(data, null, 2) : buf
    }))
  out.push({ name: `files/${capture.id}.html`, data: page })
  out.push({ name: 'files/sibling.html', data: '<p>a local file beside the capture</p>' })
  out.push(...extra)
  await writeFile(archivePath, createStoredZip(out))
}

async function guestState(electronApp: ElectronApplication) {
  return electronApp.evaluate(({ webContents }) => {
    const guest = webContents.getAllWebContents().find((wc) => wc.getType() === 'webview')
    if (!guest) return null
    return { url: guest.getURL(), frames: guest.mainFrame.framesInSubtree.map((f) => f.url) }
  })
}

// How each `file:` request on a partition ended: its error, or null when it loaded. The
// guest runs with JavaScript off, so the test reads its image requests rather than its page.
// The app sets no completion listener on the evidence partitions, so these two replace none.
type FileRequest = { url: string; error: string | null }

async function recordFileRequests(electronApp: ElectronApplication, partition: string) {
  await electronApp.evaluate(({ session }, partition) => {
    const settled: FileRequest[] = []
    Object.assign(globalThis, { fileRequests: settled })
    const { webRequest } = session.fromPartition(partition)
    webRequest.onCompleted((d) => {
      if (d.url.startsWith('file:')) settled.push({ url: d.url, error: null })
    })
    webRequest.onErrorOccurred((d) => {
      if (d.url.startsWith('file:')) settled.push({ url: d.url, error: d.error })
    })
  }, partition)
}

async function fileRequests(electronApp: ElectronApplication): Promise<FileRequest[]> {
  return electronApp.evaluate(
    () => (globalThis as unknown as { fileRequests: FileRequest[] }).fileRequests
  )
}

// One-pixel PNGs in single colours, for the local-file test below.
const PNG = {
  red: 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGP4z8AAAAMBAQDJ/pLvAAAAAElFTkSuQmCC',
  green:
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGNg+M8AAAICAQB7CYF4AAAAAElFTkSuQmCC',
  blue: 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGNgYPgPAAEDAQAIicLsAAAAAElFTkSuQmCC'
}

// Pixels inside the viewer that are mostly green, and mostly red or blue, read from the window
// cropped to the viewer's box: capturing the guest itself fails with `UnknownVizError`. The
// bitmap's channel order is the platform's, and green is the middle byte in either, so red and
// blue are counted together.
async function viewerColours(electronApp: ElectronApplication, page: Page) {
  const box = await page.getByTestId('legacy-html-viewer').boundingBox()
  if (!box) return null
  const rect = {
    x: Math.ceil(box.x),
    y: Math.ceil(box.y),
    width: Math.floor(box.width),
    height: Math.floor(box.height)
  }
  return electronApp.evaluate(async ({ BrowserWindow }, rect) => {
    const image = await BrowserWindow.getAllWindows()[0].webContents.capturePage(rect)
    const bitmap = image.toBitmap()
    let green = 0
    let redOrBlue = 0
    for (let i = 0; i + 3 < bitmap.length; i += 4) {
      const [a, b, c] = [bitmap[i], bitmap[i + 1], bitmap[i + 2]]
      if (b > 200 && a < 60 && c < 60) green += 1
      if (b < 60 && ((a > 200 && c < 60) || (c > 200 && a < 60))) redOrBlue += 1
    }
    return { green, redOrBlue }
  }, rect)
}

test.describe('legacy HTML viewer guard', () => {
  test('a stored page cannot move the guest to a local file; local-scheme iframes render', async ({
    electronApp,
    page
  }) => {
    test.setTimeout(180000)
    const dir = await mkdtemp(join(tmpdir(), 'birdbrain-legacy-'))
    try {
      const target = join(dir, 'local-target.html')
      await writeFile(target, '<html><body>a local file outside the capture</body></html>')
      const fileTarget = pathToFileURL(target).toString()
      const archivePath = join(dir, 'legacy.birdbrain')

      const sourceCaseId = await createCase(page, 'Legacy source')
      await seedMhtmlCapture(page, sourceCaseId)
      await electronApp.evaluate(({ dialog }, path) => {
        dialog.showSaveDialog = () => Promise.resolve({ canceled: false, filePath: path })
      }, archivePath)
      await page.evaluate(
        (id) => (window as unknown as Bridge).birdbrain.cases.exportArchive(id),
        sourceCaseId
      )
      await rewriteAsLegacy(archivePath, LEGACY_PAGE(fileTarget))
      const { newCaseId } = await page.evaluate(
        (path) => (window as unknown as Bridge).birdbrain.cases.importArchive(path, true),
        archivePath
      )

      // The import went round the dialog, so the renderer's caches have not heard of
      // the new case; a reload reads it fresh.
      await page.reload()
      await page.waitForSelector('[data-testid="app-ready"]', { timeout: 15000 })
      await page.evaluate((id) => {
        window.location.hash = `/cases/${id}/captures`
      }, newCaseId)
      const rows = page.getByTestId('capture-item')
      await expect(rows).toHaveCount(1, { timeout: 15000 })
      await rows.first().click()
      await page.getByRole('tab', { name: 'Page', exact: true }).click()
      await expect(page.getByTestId('legacy-html-viewer')).toBeVisible({ timeout: 15000 })

      // The data: and srcdoc frames have committed, so the page has laid out.
      await expect
        .poll(async () => (await guestState(electronApp))?.frames ?? [], { timeout: 15000 })
        .toEqual(
          expect.arrayContaining(['data:text/html,%3Cp%3Einline%20frame%3C/p%3E', 'about:srcdoc'])
        )
      const loaded = (await guestState(electronApp))!
      expect(loaded.url).toMatch(/^file:\/\/\/.*\.html$/)
      // Past the meta refresh's one second, with room to spare.
      await page.waitForTimeout(2500)
      const after = (await guestState(electronApp))!
      expect(after.url).toBe(loaded.url)
      expect(after.frames.filter((url) => url.startsWith('file:'))).toEqual([loaded.url])

      // #915: the copy keys work in this viewer too. The click puts the focus in its guest.
      const viewer = (await page.getByTestId('legacy-html-viewer').boundingBox())!
      await page.mouse.click(viewer.x + 200, viewer.y + 20)
      await electronApp.evaluate(({ clipboard, webContents }) => {
        clipboard.writeText('from before')
        const guest = webContents.getAllWebContents().find((wc) => wc.getType() === 'webview')
        if (!guest) throw new Error('no guest webContents')
        guest.sendInputEvent({ type: 'keyDown', keyCode: 'C', modifiers: ['control'] })
        guest.sendInputEvent({ type: 'keyUp', keyCode: 'C', modifiers: ['control'] })
      })
      await expect
        .poll(() => electronApp.evaluate(({ clipboard }) => clipboard.readText()))
        .toBe('https://legacy.example/page')
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  // #896: a stored page reads no file but its own. One image is a file elsewhere on the
  // machine, one sits beside the capture in its case folder, and a third is inline data,
  // which proves the guest's own pixels are what was read. Each is a single colour.
  test('a stored page shows no local file but its own', async ({ electronApp, page }) => {
    test.setTimeout(180000)
    const dir = await mkdtemp(join(tmpdir(), 'birdbrain-legacy-'))
    try {
      const elsewhere = join(dir, 'elsewhere.png')
      await writeFile(elsewhere, Buffer.from(PNG.red, 'base64'))
      const archivePath = join(dir, 'legacy.birdbrain')
      const legacyPage =
        '<html><body style="margin:0">' +
        `<img src="${pathToFileURL(elsewhere)}" width="120" height="120">` +
        '<img src="sibling.png" width="120" height="120">' +
        `<img src="data:image/png;base64,${PNG.green}" width="120" height="120">` +
        '</body></html>'

      const sourceCaseId = await createCase(page, 'Legacy local files')
      await seedMhtmlCapture(page, sourceCaseId)
      await electronApp.evaluate(({ dialog }, path) => {
        dialog.showSaveDialog = () => Promise.resolve({ canceled: false, filePath: path })
      }, archivePath)
      await page.evaluate(
        (id) => (window as unknown as Bridge).birdbrain.cases.exportArchive(id),
        sourceCaseId
      )
      await rewriteAsLegacy(archivePath, legacyPage, [
        { name: 'files/sibling.png', data: Buffer.from(PNG.blue, 'base64') }
      ])
      const { newCaseId } = await page.evaluate(
        (path) => (window as unknown as Bridge).birdbrain.cases.importArchive(path, true),
        archivePath
      )

      await page.reload()
      await page.waitForSelector('[data-testid="app-ready"]', { timeout: 15000 })
      await page.evaluate((id) => {
        window.location.hash = `/cases/${id}/captures`
      }, newCaseId)
      const rows = page.getByTestId('capture-item')
      await expect(rows).toHaveCount(1, { timeout: 15000 })
      await recordFileRequests(electronApp, LEGACY_HTML_PARTITION)
      await rows.first().click()
      await page.getByRole('tab', { name: 'Page', exact: true }).click()
      await expect(page.getByTestId('legacy-html-viewer')).toBeVisible({ timeout: 15000 })

      // Both forbidden images have settled, refused, so neither can paint after the read below.
      const forbidden = async () =>
        (await fileRequests(electronApp)).filter(({ url }) => url.endsWith('.png'))
      await expect.poll(async () => (await forbidden()).length, { timeout: 15000 }).toBe(2)
      for (const { error } of await forbidden()) expect(error).toBe('net::ERR_BLOCKED_BY_CLIENT')
      // The inline image has painted, so the page loaded and its pixels are on screen.
      await expect
        .poll(async () => (await viewerColours(electronApp, page))?.green ?? 0, { timeout: 15000 })
        .toBeGreaterThan(0)
      expect((await guestState(electronApp))!.url).toMatch(/^file:\/\/\/.*\.html$/)
      expect((await viewerColours(electronApp, page))!.redOrBlue).toBe(0)
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  // #953: a stored page the app refuses, or whose file cannot be loaded, says so in both evidence
  // viewers. Main answers the renderer with an address of the test's choosing, so what the guest
  // then raises is Electron's own. The page's own file comes first: its blocked image and frame
  // must not raise the message.
  for (const { title, viewer, channel, partition } of [
    {
      title: 'MHTML page',
      viewer: 'mhtml-viewer',
      channel: 'captures:getMhtmlUrl',
      partition: MHTML_PARTITION
    },
    {
      title: 'Legacy page',
      viewer: 'legacy-html-viewer',
      channel: 'captures:getHtmlUrl',
      partition: LEGACY_HTML_PARTITION
    }
  ]) {
    test(`${title}: a page that is refused or cannot be loaded says so`, async ({
      electronApp,
      page
    }) => {
      test.setTimeout(180000)
      const dir = await mkdtemp(join(tmpdir(), 'birdbrain-legacy-'))
      try {
        const archivePath = join(dir, 'legacy.birdbrain')
        const parts =
          '<html><body><p>stored page</p><img src="file:///elsewhere.png">' +
          '<iframe src="sibling.html"></iframe><iframe src="data:text/html,inline"></iframe>' +
          '</body></html>'

        const sourceCaseId = await createCase(page, 'Unopenable pages')
        await seedMhtmlCapture(page, sourceCaseId)
        await electronApp.evaluate(({ dialog }, path) => {
          dialog.showSaveDialog = () => Promise.resolve({ canceled: false, filePath: path })
        }, archivePath)
        await page.evaluate(
          (id) => (window as unknown as Bridge).birdbrain.cases.exportArchive(id),
          sourceCaseId
        )
        await rewriteAsLegacy(archivePath, parts)
        const { newCaseId } = await page.evaluate(
          (path) => (window as unknown as Bridge).birdbrain.cases.importArchive(path, true),
          archivePath
        )
        await seedCapture(page, newCaseId, await serverToken(page), {
          slug: 'mhtml',
          title: 'MHTML page',
          mhtml: mhtmlPage('https://example.com/mhtml', parts)
        })

        const message = page.getByTestId('guest-load-failure')
        // In the tree is not enough: a message laid out below the guest would leave a white pane.
        const expectMessage = async () => {
          await expect(message).toContainText("Couldn't open the stored page")
          await expect(message).toBeVisible()
          const pane = await page.getByTestId(viewer).boundingBox()
          expect(pane).not.toBeNull()
          expect(await message.boundingBox()).toEqual(pane)
        }
        const open = async () => {
          // The renderer keeps the address it was given, so a reload is what asks main again.
          await page.reload()
          await page.waitForSelector('[data-testid="app-ready"]', { timeout: 15000 })
          await page.evaluate((id) => {
            window.location.hash = `/cases/${id}/captures`
          }, newCaseId)
          await page.getByTestId('capture-item').filter({ hasText: title }).click()
          await page.getByRole('tab', { name: 'Page', exact: true }).click()
          await expect(page.getByTestId(viewer)).toBeVisible({ timeout: 15000 })
        }
        const answerWith = (url: string) =>
          electronApp.evaluate(
            ({ ipcMain }, { channel, url }) => {
              ipcMain.removeHandler(channel)
              ipcMain.handle(channel, () => ({ ok: true, data: url }))
            },
            { channel, url }
          )

        await open()
        await expect
          .poll(async () => (await guestState(electronApp))?.frames ?? [], { timeout: 15000 })
          .toContain('data:text/html,inline')
        await expect
          .poll(() =>
            electronApp.evaluate(({ webContents }) =>
              webContents
                .getAllWebContents()
                .some((wc) => wc.getType() === 'webview' && wc.isLoading())
            )
          )
          .toBe(false)
        const ownFile = (await guestState(electronApp))!.url
        await expect(message).toHaveCount(0)

        // The default storage root does not cover a share, so main refuses the guest.
        await answerWith('file://nas/share/page')
        await open()
        await expectMessage()

        await answerWith(pathToFileURL(join(dir, 'missing.mhtml')).toString())
        await open()
        await expectMessage()

        // The page's own file again, with every request on the partition cancelled.
        await answerWith(ownFile)
        await electronApp.evaluate(({ session }, partition) => {
          session
            .fromPartition(partition)
            .webRequest.onBeforeRequest((_details, callback) => callback({ cancel: true }))
        }, partition)
        await open()
        await expectMessage()
      } finally {
        await rm(dir, { recursive: true, force: true })
      }
    })
  }
})
