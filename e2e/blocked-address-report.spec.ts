import type { ElectronApplication, Page } from '@playwright/test'
import { mkdir, mkdtemp, readFile, rm } from 'fs/promises'
import { tmpdir } from 'os'
import { join } from 'path'
import type { BirdbrainAPI } from '@shared/birdbrainApi'
import { WAYBACK_PARTITION } from '@shared/constants'
import type { LogEntry } from '@shared/types'
import { readStoredZip } from '@main/services/zipRead'
import { test, expect, launchBirdbrain, readyPage } from './fixtures/electronApp'
import { createCase, seedTitledCapture } from './fixtures/seed'
import {
  archivedTitle,
  replayUrl,
  SNAPSHOTS,
  startWaybackFixture,
  type WaybackFixture
} from './fixtures/waybackFixture'
// @ts-expect-error - build script with no type declarations; the tsconfigs exclude scripts/
import { prepareProfile } from '../scripts/dev-seed/profile.mjs'

// An address the archive.org pane's allow-list refuses is kept nowhere (ruled on #1140), and a
// problem report is made to be shared. So the report is checked as the app writes it: the pane's
// own guest makes the request, the filter in src/main/index.ts refuses it, and
// `diagnostics:createReport` saves the file.

const CAPTURED_URL = 'https://example.com/archived'

// Made up. The filter refuses it before any lookup, so nothing has to answer for the name.
const BLOCKED_URL = 'https://pixel.madeup-tracker-1140.example/beacon/blackbird-1140.gif?id=q1140'
// Each part on its own, so that a shortened form of the address is found too.
const BLOCKED_PARTS = ['pixel.madeup', 'madeup-tracker-1140', 'beacon', 'blackbird-1140', 'q1140']

/** Opens a Capture's Wayback panel, looks it up, and waits for the replay of the newer snapshot. */
async function openReplay(app: ElectronApplication, page: Page): Promise<void> {
  const caseId = await createCase(page, 'Blocked address')
  await seedTitledCapture(page, caseId, CAPTURED_URL, 'Stored page')
  await page.evaluate((id) => {
    window.location.hash = `/cases/${id}/captures`
  }, caseId)
  await page.getByTestId('capture-item').first().click()
  await page.getByRole('tab', { name: 'Wayback', exact: true }).click()
  await page.getByTestId('wayback-lookup-btn').click()

  const loadedTitle = () =>
    app.evaluate(({ webContents, session }, partition) => {
      const replay = session.fromPartition(partition)
      const guest = webContents
        .getAllWebContents()
        .find((wc) => wc.getType() === 'webview' && wc.session === replay)
      return guest && !guest.isLoading() ? guest.getTitle() : null
    }, WAYBACK_PARTITION)
  await expect
    .poll(loadedTitle, { timeout: 15000 })
    .toBe(archivedTitle(replayUrl(SNAPSHOTS.newer, CAPTURED_URL)))
}

/** Has the archived page ask for `url` as an image, and returns the error the request ended on. */
async function requestFromReplay(app: ElectronApplication, url: string): Promise<string> {
  return app.evaluate(
    async ({ webContents, session }, { partition, url }) => {
      const replay = session.fromPartition(partition)
      const guest = webContents
        .getAllWebContents()
        .find((wc) => wc.getType() === 'webview' && wc.session === replay)
      if (!guest) throw new Error('No replay guest')
      // The app sets no such listener on this session, so this one replaces nothing.
      const ended = new Promise<string>((resolve) => {
        replay.webRequest.onErrorOccurred((details) => {
          if (details.url === url) resolve(details.error)
        })
      })
      await guest.executeJavaScript(`void (new Image().src = ${JSON.stringify(url)})`)
      return ended
    },
    { partition: WAYBACK_PARTITION, url }
  )
}

/** Saves a problem report to `path` through the app's own channel, and returns its bytes. */
async function saveReport(app: ElectronApplication, page: Page, path: string): Promise<Buffer> {
  await app.evaluate(({ dialog, shell }, filePath) => {
    dialog.showSaveDialog = () => Promise.resolve({ canceled: false, filePath })
    shell.showItemInFolder = () => {}
  }, path)
  const saved = await page.evaluate(() =>
    (window as unknown as { birdbrain: BirdbrainAPI }).birdbrain.diagnostics.createReport({
      whatYouDid: 'Opened an archived page',
      whatYouExpected: 'All of its images',
      whatHappened: 'One was missing'
    })
  )
  expect(saved).toEqual({ path })
  return readFile(path)
}

/** Searches the names and the text of the report's files, which the zip stores uncompressed. */
function expectNoBlockedAddress(report: Buffer): void {
  const files = readStoredZip(report)
  expect([...files.keys()]).toEqual(
    expect.arrayContaining(['report.md', 'diagnostics.json', 'sessions.json', 'birdbrain.log'])
  )
  expect(files.get('report.md')?.toString()).toContain('Opened an archived page')
  for (const [name, bytes] of [['the whole zip', report] as const, ...files]) {
    const text = bytes.toString('utf8').toLowerCase()
    expect(
      BLOCKED_PARTS.filter((part) => text.includes(part)),
      name
    ).toEqual([])
  }
}

test('a problem report made after a block holds no part of the blocked address', async () => {
  test.setTimeout(120000)
  const dir = await mkdtemp(join(tmpdir(), 'birdbrain-blocked-address-'))
  const userData = join(dir, 'profile')
  let archive: WaybackFixture | null = null
  let app: ElectronApplication | null = null
  try {
    await mkdir(userData)
    await prepareProfile(userData, { operatorName: 'E2E Test Operator' })
    archive = await startWaybackFixture()
    const env = { BIRDBRAIN_E2E_SHARING_OFF: '1', BIRDBRAIN_E2E_CDX_BASE: archive.cdxBase }
    app = await launchBirdbrain(userData, env, archive.chromiumArgs)
    await archive.trustIn(app)
    let page = await readyPage(app)
    await openReplay(app, page)

    expect(await requestFromReplay(app, BLOCKED_URL)).toBe('net::ERR_BLOCKED_BY_CLIENT')
    await expect(page.getByTestId('wayback-blocked-count')).toContainText('Birdbrain blocked')
    expectNoBlockedAddress(await saveReport(app, page, join(dir, 'same-session.zip')))

    // The log line that counts the refusals is written at quit when the session is shorter than a
    // minute, so the next session's report is the one that is sure to hold it.
    await app.close()
    app = await launchBirdbrain(userData, env, archive.chromiumArgs)
    page = await readyPage(app)
    const report = await saveReport(app, page, join(dir, 'next-session.zip'))
    expectNoBlockedAddress(report)

    // The line is in the report that was searched, and counts this block.
    const log = readStoredZip(report).get('birdbrain.log')?.toString() ?? ''
    const counted = log
      .split('\n')
      .filter(Boolean)
      .map((line) => JSON.parse(line) as LogEntry)
      .filter((entry) => entry.code === 'app.webview_requests_blocked')
    // The image each archived page of the fixture names on another host, and the one above.
    expect(counted.map((entry) => entry.context)).toEqual([
      { partition: WAYBACK_PARTITION, count: 2 }
    ])
  } finally {
    await app?.close().catch(() => {})
    await archive?.close()
    await rm(dir, { recursive: true, force: true }).catch(() => {})
  }
})
