import { test, expect, type ElectronApplication, type Page } from '@playwright/test'
import { mkdtemp, readFile, rm } from 'fs/promises'
import { createServer, type AddressInfo } from 'net'
import { join } from 'path'
import { tmpdir } from 'os'
import type { BirdbrainAPI } from '@shared/birdbrainApi'
import type { AnnotationShape } from '@shared/types'
import { launchBirdbrain, readyPage } from './fixtures/electronApp'
import { createCase, mhtmlPage, seedCapture, serverToken } from './fixtures/seed'
// @ts-expect-error - build script with no type declarations; the tsconfigs exclude scripts/
import { prepareProfile } from '../scripts/dev-seed/profile.mjs'

// #2546 and #2547: in a Shared Case each member sees the others' annotations dimmed, named and
// read-only, and can switch a member's annotations off in Layers, which changes only their own
// view: the report still prints them. Two copies of the built app share the Case over the
// loopback bridge, as in shared-case-sync.spec.ts.

const CASE_NAME = 'Members e2e Case'
const OWNER = 'Owner Operator'
const JOINER = 'Joiner Operator'
const IMAGE = { width: 600, height: 400 }
const OWNER_NOTE = 'Owner finding'
const JOINER_NOTE = 'Joiner finding'

type Win = Window & { birdbrain: BirdbrainAPI }

async function freePort(): Promise<number> {
  const server = createServer()
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const { port } = server.address() as AddressInfo
  await new Promise<void>((resolve) => server.close(() => resolve()))
  return port
}

// Another member's annotations on the stage: how many groups are drawn, the strength of each,
// and the screen box of the first Redaction among them.
function memberNodes(page: Page) {
  return page.evaluate(() => {
    type Node = {
      opacity: () => number
      getClientRect: () => { x: number; y: number; width: number; height: number }
      findOne: (q: string) => Node | undefined
      getAttr: (name: string) => unknown
    }
    const w = window as unknown as {
      Konva: {
        stages: Array<{ find: (q: string) => Node[]; container: () => HTMLElement }>
      }
    }
    const stage = w.Konva.stages[w.Konva.stages.length - 1]
    const groups = stage.find('.member-annotation')
    const origin = stage.container().getBoundingClientRect()
    const redaction = groups.find((g) => String(g.getAttr('id')).includes('owner-redaction'))
    const box = redaction?.getClientRect()
    return {
      count: groups.length,
      opacities: groups.map((g) => Math.round(g.opacity() * 100) / 100),
      redaction: box
        ? { x: origin.x + box.x + box.width / 2, y: origin.y + box.y + box.height / 2 }
        : null
    }
  })
}

test.describe("another member's annotations", () => {
  // Two launches, a join and an export take longer than one spec's default.
  test.setTimeout(240_000)

  let ownerDir: string
  let joinerDir: string
  let bridgeDir: string
  let exportDir: string
  let owner: ElectronApplication | undefined
  let joiner: ElectronApplication | undefined

  test.beforeEach(async () => {
    ownerDir = await mkdtemp(join(tmpdir(), 'birdbrain-owner-'))
    joinerDir = await mkdtemp(join(tmpdir(), 'birdbrain-joiner-'))
    bridgeDir = await mkdtemp(join(tmpdir(), 'birdbrain-bridge-'))
    exportDir = await mkdtemp(join(tmpdir(), 'birdbrain-members-export-'))
    await prepareProfile(ownerDir, { operatorName: OWNER })
    await prepareProfile(joinerDir, { operatorName: JOINER })
  })

  test.afterEach(async () => {
    await owner?.close().catch(() => {})
    await joiner?.close().catch(() => {})
    for (const dir of [ownerDir, joinerDir, bridgeDir, exportDir]) {
      await rm(dir, { recursive: true, force: true }).catch(() => {})
    }
  })

  test('are read-only, can be switched off in Layers, and still print in the report', async () => {
    const joinerPort = await freePort()
    const sharingEnv = { BIRDBRAIN_E2E_SHARING_OFF: '0', BIRDBRAIN_E2E_SHARING_BRIDGE: bridgeDir }
    owner = await launchBirdbrain(ownerDir, sharingEnv)
    const ownerPage = await readyPage(owner)
    joiner = await launchBirdbrain(joinerDir, {
      ...sharingEnv,
      BIRDBRAIN_CAPTURE_SERVER_PORT: String(joinerPort)
    })
    const joinerPage = await readyPage(joiner)

    // The Owner's Capture, with a grey screenshot, a Redaction and a pin with a note.
    const caseId = await createCase(ownerPage, CASE_NAME)
    const screenshot = await ownerPage.evaluate(({ width, height }) => {
      const canvas = document.createElement('canvas')
      canvas.width = width
      canvas.height = height
      const ctx = canvas.getContext('2d')!
      ctx.fillStyle = '#808080'
      ctx.fillRect(0, 0, width, height)
      return canvas.toDataURL('image/png').split(',')[1]
    }, IMAGE)
    const url = 'https://example.com/members-page'
    const captureId = await seedCapture(ownerPage, caseId, await serverToken(ownerPage), {
      slug: 'members-page',
      url,
      title: 'Members page',
      mhtml: mhtmlPage(
        url,
        '<html><head><title>Members page</title></head><body>Members page</body></html>'
      ),
      screenshot
    })
    await ownerPage.evaluate(
      async ({ id, image, note }) => {
        const { birdbrain } = window as unknown as Win
        const pin = await birdbrain.annotations.upsertPin({ captureId: id, body: note })
        const shapes: AnnotationShape[] = [
          { kind: 'redact', id: 'owner-redaction', x: 100, y: 100, w: 160, h: 120, mode: 'solid' },
          { kind: 'pin', id: 'owner-pin', pinId: pin.id, x: 420, y: 200, number: pin.number }
        ]
        await birdbrain.annotations.save({
          captureId: id,
          shapes,
          imageWidth: image.width,
          imageHeight: image.height
        })
      },
      { id: captureId, image: IMAGE, note: OWNER_NOTE }
    )

    // The share: the Owner invites, the second instance joins, the Owner approves.
    const { invite } = await ownerPage.evaluate(
      ([id, code]) => (window as unknown as Win).birdbrain.sharing.createInvite(id, code),
      [caseId, 'AB'] as const
    )
    const joining = joinerPage.evaluate(
      (text) => (window as unknown as Win).birdbrain.sharing.join(text),
      invite
    )
    await expect
      .poll(
        async () =>
          (
            await ownerPage.evaluate(
              (id) => (window as unknown as Win).birdbrain.sharing.getMembers(id),
              caseId
            )
          ).pendingJoins.length,
        { timeout: 30000 }
      )
      .toBe(1)
    const pending = await ownerPage.evaluate(
      (id) => (window as unknown as Win).birdbrain.sharing.getMembers(id),
      caseId
    )
    await ownerPage.evaluate(
      ([id, requestId]) =>
        (window as unknown as Win).birdbrain.sharing.approveJoin(id, requestId, 'CD'),
      [caseId, pending.pendingJoins[0].requestId] as const
    )
    expect(await joining).toEqual({ caseId, caseName: CASE_NAME })

    // The Owner's annotations reach the joiner, signed, as another member's.
    await expect
      .poll(
        async () => {
          await joinerPage.evaluate(
            (id) => (window as unknown as Win).birdbrain.sharing.syncNow(id),
            caseId
          )
          const bundle = await joinerPage.evaluate(
            (id) => (window as unknown as Win).birdbrain.annotations.get(id),
            captureId
          )
          return bundle.others?.map((o) => [o.authorName, o.verified, o.layer?.shapes.length])
        },
        { timeout: 60000 }
      )
      .toEqual([[OWNER, true, 2]])

    // The joiner reads them: dimmed on the screenshot, and under the Owner's name in Pins.
    await joinerPage.evaluate((id) => {
      window.location.hash = `/cases/${id}/captures`
    }, caseId)
    await joinerPage.getByTestId('capture-item').filter({ hasText: 'Members page' }).first().click()
    await expect(joinerPage.locator('.konvajs-content').first()).toBeVisible({ timeout: 15000 })
    await joinerPage.mouse.move(1, 1)
    await expect.poll(async () => (await memberNodes(joinerPage)).count).toBe(2)
    expect((await memberNodes(joinerPage)).opacities).toEqual([0.45, 0.45])
    const section = joinerPage.getByTestId('capture-details-annotations')
    await expect(section.getByTestId('pins-tab-group')).toHaveCount(1)
    await expect(section.getByTestId('pins-tab-group')).toContainText(`${OWNER}Read-only`)
    await expect(section.getByTestId('pins-tab-row')).toContainText(OWNER_NOTE)

    // Pressing the Owner's Redaction changes nothing, says who can, and points at Layers.
    await joinerPage.getByTestId('annotate-button').click()
    await expect(joinerPage.getByRole('button', { name: 'Rectangle' })).toBeVisible()
    const { redaction } = await memberNodes(joinerPage)
    if (!redaction) throw new Error("the Owner's Redaction is not on the stage")
    await joinerPage.mouse.click(redaction.x, redaction.y)
    const toast = joinerPage.getByTestId('annotation-read-only-toast')
    await expect(toast).toContainText(`Only ${OWNER} can change this. You can hide it in Layers.`)
    await toast.getByRole('button', { name: 'Open Layers' }).click()

    // Layers lists the joiner first, then the Owner, with a switch.
    const panel = joinerPage.getByTestId('layers-panel')
    await expect(panel).toBeVisible()
    await expect(panel).toContainText('Yours at full strength. Others dimmed, with a name.')
    await expect(panel).toContainText('Hiding changes only your view, not the report.')
    const rows = panel.getByTestId('layers-row')
    await expect(rows).toHaveCount(2)
    await expect(rows.nth(0)).toContainText(JOINER)
    await expect(rows.nth(0)).toContainText('No annotations here')
    await expect(rows.nth(1)).toContainText(OWNER)
    await expect(rows.nth(1)).toContainText('1 annotation · 1 pin')

    // Switched off, the Owner's annotations leave the screenshot, and the choice is kept.
    const toggle = panel.getByRole('switch', { name: `Show ${OWNER}'s annotations` })
    await toggle.click()
    await expect(toggle).toHaveAttribute('aria-checked', 'false')
    await expect(rows.nth(1)).toContainText('1 annotation · 1 pin · hidden')
    await expect.poll(async () => (await memberNodes(joinerPage)).count).toBe(0)
    await joinerPage.keyboard.press('Escape')
    await joinerPage.reload()
    await joinerPage
      .getByTestId('capture-item')
      .filter({ hasText: 'Members page' })
      .first()
      .click({ timeout: 15000 })
    await expect(joinerPage.locator('.konvajs-content').first()).toBeVisible({ timeout: 15000 })
    await joinerPage
      .getByTestId('capture-details-annotations')
      .getByRole('tab', { name: /Layers/ })
      .click()
    await expect(
      joinerPage.getByRole('switch', { name: `Show ${OWNER}'s annotations` })
    ).toHaveAttribute('aria-checked', 'false')
    expect((await memberNodes(joinerPage)).count).toBe(0)

    // The pin note search finds the Owner's note, and opening it switches the Owner back on (#2548).
    await joinerPage.keyboard.press('Control+Shift+F')
    await joinerPage.getByTestId('pin-note-search-input').fill(OWNER_NOTE)
    const hit = joinerPage.getByTestId('pin-note-search-row')
    await expect(hit).toHaveCount(1)
    await expect(hit).toContainText(OWNER)
    await joinerPage.keyboard.press('Enter')
    await expect.poll(async () => (await memberNodes(joinerPage)).count).toBe(2)

    // While annotating, the Owner's pin opens its note read-only, and leads to it in Notes (#2540).
    await joinerPage.getByTestId('annotate-button').click()
    await expect(joinerPage.getByRole('button', { name: 'Rectangle' })).toBeVisible()
    await section.getByRole('tab', { name: /Pins/ }).click()
    await section.getByTestId('pins-tab-row').click()
    const popover = joinerPage.getByTestId('pin-popover')
    await expect(popover.getByTestId('pin-note-read-only')).toHaveText(OWNER_NOTE)
    await expect(popover.getByRole('button', { name: 'Delete pin' })).toHaveCount(0)
    await popover.getByRole('button', { name: 'Open in Notes' }).click()
    await expect(joinerPage.getByTestId('note-read-only')).toBeVisible({ timeout: 15000 })
    await expect(joinerPage.getByTestId('note-body-input')).toHaveText(OWNER_NOTE)

    // The report ignores Layers: the joiner's export prints the Owner's pin and note beside the
    // joiner's own, each under its author's name.
    await joinerPage.evaluate(
      async ({ id, image, note }) => {
        const { birdbrain } = window as unknown as Win
        const pin = await birdbrain.annotations.upsertPin({ captureId: id, body: note })
        await birdbrain.annotations.save({
          captureId: id,
          shapes: [
            { kind: 'pin', id: 'joiner-pin', pinId: pin.id, x: 520, y: 200, number: pin.number }
          ],
          imageWidth: image.width,
          imageHeight: image.height
        })
      },
      { id: captureId, image: IMAGE, note: JOINER_NOTE }
    )
    const path = join(exportDir, 'members.zip')
    await joiner.evaluate(({ dialog }, filePath) => {
      dialog.showSaveDialog = () => Promise.resolve({ canceled: false, filePath })
    }, path)
    await joinerPage.getByTestId('topbar-case-name').click()
    await joinerPage.getByRole('menuitem', { name: 'Export…', exact: true }).click()
    await joinerPage.getByTestId('export-submit').click()
    await expect(joinerPage.getByText(`· ${path}`)).toBeVisible({ timeout: 30000 })
    // The package stores its files uncompressed, so report.html reads as it was written.
    const written = (await readFile(path)).toString('latin1')
    const legend = written.match(/<table class="pins">[\s\S]*?<\/table>/)?.[0] ?? ''
    expect(
      [...legend.matchAll(/<\/span>([^<]*)<\/td><td>([^<]*)<\/td>/g)].map((row) => row.slice(1))
    ).toEqual([
      [JOINER, JOINER_NOTE],
      [OWNER, OWNER_NOTE]
    ])
    expect(written).toContain('2 annotations and 1 Redaction were drawn for this report.')
  })
})
