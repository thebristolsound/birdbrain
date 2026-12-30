import type { ElectronApplication, Page } from '@playwright/test'
import { join } from 'path'
import type { BirdbrainAPI } from '@shared/birdbrainApi'
import { MHTML_PARTITION } from '@shared/constants'
import { test, expect } from './fixtures/electronApp'
import { createCase, mhtmlPage, seedCapture, serverToken } from './fixtures/seed'

// What the main process does with a <webview> the renderer asks for (#866): `will-attach-webview`
// in src/main/index.ts refuses it, or rewrites its preferences and lets it attach. The decisions
// themselves are unit-tested in tests/main/webviewPolicy.test.ts; this spec proves that Electron
// takes them. The elements are made here, not by the app's viewers, which only ask for what is
// allowed. The replay guest is covered in wayback-replay.spec.ts.

const STORED_TITLE = 'Stored page'

/** Seeds one Capture and returns the file URL its viewer would load. */
async function storedPageUrl(page: Page): Promise<string> {
  const caseId = await createCase(page, 'Webview attach')
  const captureId = await seedCapture(page, caseId, await serverToken(page), {
    slug: 'stored',
    mhtml: mhtmlPage(
      'https://example.com/stored',
      `<html><head><title>${STORED_TITLE}</title></head><body>stored</body></html>`
    )
  })
  const url = await page.evaluate(
    (id) => (window as unknown as { birdbrain: BirdbrainAPI }).birdbrain.captures.getMhtmlUrl(id),
    captureId
  )
  if (!url) throw new Error('The seeded Capture has no stored page')
  return url
}

/** Adds a <webview> to the app's own page, as a renderer that asks for one does. */
async function askForGuest(page: Page, partition: string, src: string): Promise<void> {
  await page.evaluate(
    ({ partition, src }) => {
      const view = document.createElement('webview')
      view.setAttribute('partition', partition)
      view.setAttribute('src', src)
      document.body.append(view)
    },
    { partition, src }
  )
}

/** Counts every guest created from now on, so one that is gone again still counts. */
async function countCreatedGuests(app: ElectronApplication): Promise<() => Promise<number>> {
  await app.evaluate(({ app }) => {
    const seen = { created: 0 }
    Object.assign(globalThis, { guestsSeen: seen })
    app.on('web-contents-created', (_event, contents) => {
      if (contents.getType() === 'webview') seen.created += 1
    })
  })
  return () =>
    app.evaluate(
      () => (globalThis as unknown as { guestsSeen: { created: number } }).guestsSeen.created
    )
}

const refusalsLogged = (page: Page): Promise<number> =>
  page.evaluate(async () => {
    const { birdbrain } = window as unknown as { birdbrain: BirdbrainAPI }
    const entries = await birdbrain.diagnostics.recentEntries(500)
    return entries.filter((entry) => entry.code === 'app.webview_attach_refused').length
  })

/** The title, address and applied preferences of each live guest that has finished loading. */
const loadedGuests = (app: ElectronApplication) =>
  app.evaluate(({ webContents }) =>
    webContents
      .getAllWebContents()
      .filter((wc) => wc.getType() === 'webview' && !wc.isLoading())
      .map((wc) => {
        // Electron has this method and leaves it out of its types.
        const { nodeIntegration, javascript } = (
          wc as unknown as { getLastWebPreferences(): Electron.WebPreferences }
        ).getLastWebPreferences()
        return { title: wc.getTitle(), url: wc.getURL(), nodeIntegration, javascript }
      })
  )

test.describe('webview attach', () => {
  test('refuses an unknown partition and an address the partition does not allow', async ({
    electronApp,
    page
  }) => {
    const stored = await storedPageUrl(page)
    const createdGuests = await countCreatedGuests(electronApp)
    expect(await refusalsLogged(page)).toBe(0)

    // Each request is wrong in one way only: the partition here, the address in the next.
    await askForGuest(page, 'not-ours', stored)
    await expect.poll(() => refusalsLogged(page)).toBe(1)
    await askForGuest(page, MHTML_PARTITION, 'https://off-list.test/')
    await expect.poll(() => refusalsLogged(page)).toBe(2)

    // The control: the same element attaches once both are right, and it is the only guest.
    await askForGuest(page, MHTML_PARTITION, stored)
    await expect
      .poll(() => loadedGuests(electronApp))
      .toEqual([expect.objectContaining({ title: STORED_TITLE, url: stored })])
    expect(await createdGuests()).toBe(1)
    expect(await refusalsLogged(page)).toBe(2)
  })

  test('attaches the stored page with its preferences locked down', async ({
    electronApp,
    page
  }) => {
    const stored = await storedPageUrl(page)

    // Attributes alone would prove nothing: Electron takes `nodeIntegration`, context isolation
    // and the sandbox from the embedding window before the app's handler runs. So one listener puts
    // unsafe values in ahead of that handler, and one reads what the handler left.
    await electronApp.evaluate(
      ({ BrowserWindow }, preload) => {
        const attached: Record<string, unknown>[] = []
        Object.assign(globalThis, { attachedPreferences: attached })
        const [{ webContents: host }] = BrowserWindow.getAllWindows()
        host.prependListener('will-attach-webview', (_event, preferences) => {
          Object.assign(preferences, {
            preload,
            nodeIntegration: true,
            javascript: true,
            contextIsolation: false,
            sandbox: false
          })
        })
        host.on('will-attach-webview', (_event, preferences) => {
          const { nodeIntegration, javascript, contextIsolation, sandbox } = preferences
          attached.push({
            hasPreload: 'preload' in preferences,
            nodeIntegration,
            javascript,
            contextIsolation,
            sandbox
          })
        })
      },
      join(__dirname, '../out/preload/index.js')
    )
    await askForGuest(page, MHTML_PARTITION, stored)

    await expect
      .poll(() => loadedGuests(electronApp))
      .toEqual([{ title: STORED_TITLE, url: stored, nodeIntegration: false, javascript: false }])
    const attached = await electronApp.evaluate(
      () => (globalThis as unknown as { attachedPreferences: unknown[] }).attachedPreferences
    )
    expect(attached).toEqual([
      {
        hasPreload: false,
        nodeIntegration: false,
        javascript: false,
        contextIsolation: true,
        sandbox: true
      }
    ])
  })
})
