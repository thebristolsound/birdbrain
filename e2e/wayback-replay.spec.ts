import type { ElectronApplication, Page } from '@playwright/test'
import { mkdtemp, rm } from 'fs/promises'
import { tmpdir } from 'os'
import { join } from 'path'
import type { BirdbrainAPI } from '@shared/birdbrainApi'
import { MHTML_PARTITION, WAYBACK_PARTITION } from '@shared/constants'
import { test as base, expect, launchBirdbrain } from './fixtures/electronApp'
import { createCase, mhtmlPage, seedCapture, serverToken } from './fixtures/seed'
import {
  archivedTitle,
  MOVES,
  replayUrl,
  SNAPSHOTS,
  startWaybackFixture,
  type WaybackFixture
} from './fixtures/waybackFixture'
// @ts-expect-error - build script with no type declarations; the tsconfigs exclude scripts/
import { prepareProfile } from '../scripts/dev-seed/profile.mjs'

// The archive.org lookup and the replay guest in the real app (#862), answered by a fixture on
// this machine (fixtures/waybackFixture.ts). Nothing here reaches the real web.archive.org, and
// the fixture having served a page is the proof that the guest loaded it. The panel's layout and
// the export of a pin are in wayback-panel.spec.ts.

const CAPTURED_URL = 'https://example.com/archived'
const STORED_TITLE = 'Stored page'
const OLDER = replayUrl(SNAPSHOTS.older, CAPTURED_URL)
const NEWER = replayUrl(SNAPSHOTS.newer, CAPTURED_URL)

const test = base.extend<{ archive: WaybackFixture }>({
  archive: async ({}, use) => {
    const archive = await startWaybackFixture()
    try {
      await use(archive)
    } finally {
      await archive.close()
    }
  },

  electronApp: async ({ archive }, use) => {
    const userData = await mkdtemp(join(tmpdir(), 'birdbrain-wayback-replay-'))
    await prepareProfile(userData, { operatorName: 'E2E Test Operator' })
    const app = await launchBirdbrain(
      userData,
      { BIRDBRAIN_E2E_SHARING_OFF: '1', BIRDBRAIN_E2E_CDX_BASE: archive.cdxBase },
      archive.chromiumArgs
    )
    try {
      await archive.trustIn(app)
      await use(app)
    } finally {
      await app.close().catch(() => {})
      await rm(userData, { recursive: true, force: true }).catch(() => {})
    }
  }
})

/** The title and address of the page in each live guest that has finished loading. */
async function liveGuests(app: ElectronApplication) {
  return app.evaluate(
    ({ webContents, session }, { stored, replay }) => {
      const guests = webContents.getAllWebContents().filter((wc) => wc.getType() === 'webview')
      const on = (partition: string) =>
        guests
          .filter((wc) => wc.session === session.fromPartition(partition) && !wc.isLoading())
          .map((wc) => ({ title: wc.getTitle(), url: wc.getURL() }))
      return { count: guests.length, stored: on(stored), replay: on(replay) }
    },
    { stored: MHTML_PARTITION, replay: WAYBACK_PARTITION }
  )
}

/** Waits until the compare shows the stored page and the replay of `url`, in two live guests. */
async function expectCompared(app: ElectronApplication, url: string): Promise<void> {
  await expect
    .poll(() => liveGuests(app), { timeout: 15000 })
    .toEqual({
      count: 2,
      stored: [{ title: STORED_TITLE, url: expect.stringMatching(/^file:\/\/\//) }],
      replay: [{ title: archivedTitle(url), url }]
    })
}

/** Looks the seeded Capture up from the panel and selects the older of its two snapshots. */
async function selectOlderSnapshot(
  app: ElectronApplication,
  page: Page,
  archive: WaybackFixture
): Promise<{ captureId: string }> {
  const caseId = await createCase(page, 'Wayback replay')
  const captureId = await seedCapture(page, caseId, await serverToken(page), {
    slug: 'archived',
    url: CAPTURED_URL,
    title: STORED_TITLE,
    mhtml: mhtmlPage(
      CAPTURED_URL,
      `<html><head><title>${STORED_TITLE}</title></head><body>stored</body></html>`
    )
  })
  await page.evaluate((id) => {
    window.location.hash = `/cases/${id}/captures`
  }, caseId)
  await page.getByTestId('capture-item').first().click()
  await page.getByRole('tab', { name: 'Wayback', exact: true }).click()

  // Opening the panel asks archive.org for nothing.
  await expect(page.getByTestId('wayback-idle')).toBeVisible()
  expect(archive.lookups).toEqual([])
  expect(archive.pageRequests).toEqual([])

  await page.getByTestId('wayback-lookup-btn').click()
  await expect(page.getByTestId('wayback-snapshot-row')).toHaveCount(2)
  expect(archive.lookups).toEqual([CAPTURED_URL])

  // The snapshot closest to the Capture opens by itself; the other one is the operator's choice.
  await expectCompared(app, NEWER)
  expect(archive.pageRequests).not.toContain(OLDER)
  await olderRow(page).click()
  await expectCompared(app, OLDER)
  expect(archive.pageRequests).toContain(OLDER)
  await expect(page.getByTestId('wayback-replay-webview')).toBeVisible()
  await expect(page.getByTestId('mhtml-viewer')).toBeVisible()
  return { captureId }
}

const olderRow = (page: Page) =>
  page.getByTestId('wayback-snapshot-row').filter({ hasText: '03:04:05 UTC' })

/**
 * Clicks a control on the archived page and returns the first `event` its guest then raises:
 * where it was going, and whether the app refused it. The app's own listener was added when the
 * guest was created, so it has decided before this one runs.
 */
async function clickInReplay(
  app: ElectronApplication,
  control: keyof typeof MOVES,
  event: 'will-navigate' | 'will-redirect' = 'will-navigate'
): Promise<{ url: string; refused: boolean }> {
  return app.evaluate(
    async ({ webContents, session }, { partition, control, event }) => {
      const replay = session.fromPartition(partition)
      const guest = webContents
        .getAllWebContents()
        .find((wc) => wc.getType() === 'webview' && wc.session === replay)
      if (!guest) throw new Error('No replay guest')
      const raised = new Promise<{ url: string; refused: boolean }>((resolve) => {
        const report = (details: Electron.Event<{ url: string }>) =>
          resolve({ url: details.url, refused: details.defaultPrevented })
        if (event === 'will-navigate') guest.once('will-navigate', report)
        else guest.once('will-redirect', report)
      })
      await guest.executeJavaScript(`document.getElementById('${control}').click()`)
      return raised
    },
    { partition: WAYBACK_PARTITION, control, event }
  )
}

test.describe('Wayback lookup and replay', () => {
  test('looks up, compares two live guests and pins the chosen snapshot', async ({
    electronApp,
    page,
    archive
  }) => {
    test.setTimeout(90000)
    const { captureId } = await selectOlderSnapshot(electronApp, page, archive)

    await olderRow(page).getByRole('button', { name: 'Pin snapshot' }).click()
    await expect(olderRow(page).getByRole('button', { name: 'Unpin snapshot' })).toBeVisible()

    // The pin outlives the panel, which forgets the lookup when it closes.
    await page.getByTestId('wayback-panel-close').click()
    await expect(page.getByTestId('wayback-panel')).toHaveCount(0)
    const pins = await page.evaluate(
      (id) => (window as unknown as { birdbrain: BirdbrainAPI }).birdbrain.wayback.list(id),
      captureId
    )
    expect(pins).toHaveLength(1)
    expect(pins[0]).toMatchObject({
      captureId,
      snapshotUrl: OLDER,
      originalUrl: CAPTURED_URL,
      snapshotTimestamp: '2024-01-02T03:04:05.000Z',
      statusCode: 200,
      mimeType: 'text/html',
      digest: SNAPSHOTS.older
    })
  })

  test('keeps the replay guest inside the archived pages', async ({
    electronApp,
    page,
    archive
  }) => {
    test.setTimeout(90000)
    await selectOlderSnapshot(electronApp, page, archive)

    for (const control of ['scriptToOtherHost', 'linkToOtherHost', 'linkOutsideReplay'] as const) {
      expect(await clickInReplay(electronApp, control), control).toEqual({
        url: MOVES[control],
        refused: true
      })
      await expectCompared(electronApp, OLDER)
    }
    expect(await clickInReplay(electronApp, 'linkToRedirect', 'will-redirect')).toEqual({
      url: MOVES.linkOutsideReplay,
      refused: true
    })
    expect(archive.pageRequests).toContain(MOVES.linkToRedirect)
    await expectCompared(electronApp, OLDER)
    await expect(page.getByTestId('wayback-moved')).toHaveCount(0)

    // The same guest can still move to another archived page, and the header says that it did.
    expect(await clickInReplay(electronApp, 'linkInsideReplay')).toEqual({
      url: MOVES.linkInsideReplay,
      refused: false
    })
    await expectCompared(electronApp, MOVES.linkInsideReplay)
    await expect(page.getByTestId('wayback-moved')).toContainText(MOVES.linkInsideReplay)

    // Nothing outside was asked for, the image on another host that each page names included. Any
    // such request would have arrived at the fixture, which answers for both hosts.
    const outside = archive.pageRequests.filter(
      (url) => !url.startsWith('https://web.archive.org/web/') && !url.endsWith('/favicon.ico')
    )
    expect(outside).toEqual([])
  })
})
