/**
 * What a synthetic evaluation Case needs whatever it evaluates: a throwaway
 * profile, and pages served to a real Chromium window, saved as MHTML and
 * ingested by the product's own pipeline. The caller owns the page list, the
 * profile folder, the Case and everything written beside the pages.
 *
 * Importing this module starts nothing, so a runner other than `build.ts` can
 * use it. It needs a ready Electron `app`.
 */

import { app, BrowserWindow, session } from 'electron'
import { mkdirSync, readFileSync, rmSync } from 'fs'
import { join } from 'path'
import { initDatabase } from '@main/services/db/core'
import * as extractedDataRepo from '@main/services/db/extractedDataRepo'
import { buildExhibitFields } from '@main/services/search/fieldIndex'
import { initSettings, updateSettings } from '@main/services/settings'
import { getInstallationId, initInstallationId } from '@main/services/installationId'
import { initSigningKey } from '@main/services/signingKey'
import { initStorage } from '@main/services/storage'
import { ingestMhtmlCapture } from '@main/services/captureLifecycle'
import { readExtractionHtml } from '@main/services/extraction/extractionSource'
import { extractData } from '@main/services/dataExtractor'

/** Opens the profile in `dir`, emptying the folder first when `fresh`. */
export async function openProfile(opts: {
  dir: string
  operatorName: string
  fresh: boolean
}): Promise<void> {
  const { dir, operatorName, fresh } = opts
  if (fresh) rmSync(dir, { recursive: true, force: true })
  mkdirSync(dir, { recursive: true })
  await initDatabase(join(dir, 'birdbrain.db'))
  initSettings(dir)
  updateSettings({ operatorName, operatorRole: '', operatorOrganization: '' })
  initInstallationId(dir)
  // A throwaway profile under out/, so there is nothing for the OS credential
  // store to protect and the run stays non-interactive.
  initSigningKey(dir, {
    isEncryptionAvailable: () => false,
    confirmUnprotectedKey: () => true
  })
  initStorage(join(dir, 'captures'))
}

// A request carries no fragment, so a page at a hash route is served at the URL before it.
function servedAt(url: string): string {
  return url.replace(/#.*$/, '').replace(/\/$/, '')
}

function bufferStream(buf: Buffer): ReadableStream<Uint8Array> {
  return new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(new Uint8Array(buf))
      controller.close()
    }
  })
}

interface EvalPage {
  url: string
  html: string
  /** The status the page is served and recorded with; 200 when absent. */
  httpStatus?: number
}

/** Answers every https request in `partition` from `pages`, and any other URL with a 404. */
function servePages(partition: string, pages: readonly EvalPage[]): void {
  const pageByUrl = new Map(pages.map((page) => [servedAt(page.url), page]))
  session.fromPartition(partition).protocol.handle('https', (request) => {
    const page = pageByUrl.get(servedAt(request.url))
    if (page === undefined) return new Response('Not found', { status: 404 })
    return new Response(page.html, {
      status: page.httpStatus ?? 200,
      headers: { 'content-type': 'text/html; charset=utf-8' }
    })
  })
}

interface Rendered {
  mhtml: Buffer
  text: string
  title: string
  userAgent: string
}

async function render(win: BrowserWindow, url: string, scratch: string): Promise<Rendered> {
  await win.loadURL(url)
  const mhtmlPath = join(scratch, 'page.mhtml')
  await win.webContents.savePage(mhtmlPath, 'MHTML')
  const text = (await win.webContents.executeJavaScript('document.body.innerText')) as string
  return {
    mhtml: readFileSync(mhtmlPath),
    text,
    title: win.webContents.getTitle(),
    userAgent: win.webContents.getUserAgent()
  }
}

async function ingestPage(
  page: EvalPage,
  rendered: Rendered,
  caseId: string,
  operatorName: string
): Promise<string> {
  const { capture } = await ingestMhtmlCapture(
    {
      caseId,
      url: page.url,
      title: rendered.title,
      timestamp: new Date().toISOString(),
      stream: bufferStream(rendered.mhtml),
      textContent: rendered.text,
      headers: { 'content-type': 'text/html; charset=utf-8' },
      browserVersion: process.versions.chrome,
      userAgent: rendered.userAgent,
      httpStatus: page.httpStatus ?? 200,
      operatorId: getInstallationId(),
      operatorName,
      toolVersion: app.getVersion()
    },
    // Fictional hosts have no certificate to fetch.
    async () => null
  )
  // What runDataExtraction does after an app ingest.
  const html = readExtractionHtml(caseId, capture.id)
  if (html) {
    extractedDataRepo.insertExtractedData(capture.id, caseId, page.url, extractData(html))
  }
  // What runFieldBuild does next.
  buildExhibitFields(capture.id)
  return capture.id
}

interface IngestedPage<Page> {
  page: Page
  index: number
  captureId: string
  /** The page's visible text, as the Capture stores it. */
  text: string
}

/**
 * Serves `pages`, renders each in turn and ingests it into the Case, calling
 * `onIngested` after each one and before the next is rendered. The profile must
 * be open. Call it once per `partition`: Electron refuses a second handler.
 */
export async function ingestPages<Page extends EvalPage>(opts: {
  caseId: string
  operatorName: string
  pages: readonly Page[]
  partition: string
  /** An existing folder for the saved MHTML, which each page overwrites. */
  scratchDir: string
  onIngested: (ingested: IngestedPage<Page>) => void
}): Promise<void> {
  const { caseId, operatorName, pages, partition, scratchDir, onIngested } = opts
  servePages(partition, pages)
  // One hidden window for every page: the pages carry no scripts, and neither
  // savePage nor innerText needs the window on a display.
  const win = new BrowserWindow({
    show: false,
    width: 1280,
    height: 900,
    webPreferences: {
      sandbox: true,
      contextIsolation: true,
      nodeIntegration: false,
      partition
    }
  })
  try {
    for (const [index, page] of pages.entries()) {
      const rendered = await render(win, page.url, scratchDir)
      const captureId = await ingestPage(page, rendered, caseId, operatorName)
      onIngested({ page, index, captureId, text: rendered.text })
    }
  } finally {
    win.destroy()
  }
}
