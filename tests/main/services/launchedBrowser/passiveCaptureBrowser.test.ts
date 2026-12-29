import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { mkdtempSync, readFileSync, rmSync } from 'fs'
import { createServer, type Server } from 'http'
import type { AddressInfo } from 'net'
import { tmpdir } from 'os'
import { join } from 'path'
import { MANIFEST_FILENAME } from '@shared/constants'
import type { CaptureEvent, PassiveCaptureRule } from '@shared/types'
import { closeDatabase, initDatabase } from '@main/services/db/core'
import { createCase } from '@main/services/db/caseRepo'
import { getCapture } from '@main/services/db/captureRepo'
import { initManifest, readEntries } from '@main/services/manifest'
import { ensureCaseDir, initStorage } from '@main/services/storage'
import { initSettings, updateSettings } from '@main/services/settings'
import { initInstallationId, resetInstallationId } from '@main/services/installationId'
import { createCaptureLifecycle, verifyCapture } from '@main/services/captureLifecycle'
import { createSelectorLifecycle } from '@main/services/selectorLifecycle'
import { createExtractionProcess } from '@main/services/extraction/processClient'
import {
  createLaunchedCaptures,
  type LaunchedCaptures
} from '@main/services/launchedBrowser/captures'
import { launchBrowser, type LaunchedBrowser } from '@main/services/launchedBrowser/launcher'
import { PASSIVE_SKIP_REASONS } from '@main/services/launchedBrowser/passiveCapture'
import {
  buildSuiteLaunchArgs,
  PINNED_BROWSER,
  PINNED_VERSION,
  realBrowserSkipReason,
  suiteSpawn
} from '../../../helpers/launchedBrowserSuite'
import { fakeFork } from '../../../helpers/inProcessExtraction'

// Passive capture (#600) in the pinned Chrome for Testing build under xvfb-run, once under each
// rule: the pages it takes are stored as `launched-passive` Captures whose signed entries verify,
// and the pages it does not take are reported on the activity feed with their reasons. The
// fixture pages are on loopback, which the production classifier skips, so the suite gives the
// scheduler a classifier, through its seam, that names one fixture path a private network.

const skipReason = realBrowserSkipReason()

const html = (title: string, body: string): string =>
  `<!doctype html><meta charset="utf-8"><title>${title}</title>${body}`

const PAGES: Record<string, string> = {
  '/acme': html('Acme Widgets order', '<h1>Acme Widgets</h1><p>Order ACME-4471 shipped.</p>'),
  '/weather': html('Weather report', '<p>Weather: clear skies over the bay.</p>'),
  '/app': html('Single-page app', '<p>Acme Widgets inbox</p>'),
  // A page that moves itself to another address as it loads, before its Capture.
  '/boot': html(
    'Single-page app that routes as it loads',
    `<p>Acme Widgets home</p><script>history.replaceState({}, '', '/boot/home')</script>`
  ),
  '/intranet': html('Intranet', '<p>Acme Widgets staff page</p>'),
  '/excluded': html('Excluded', '<p>Acme Widgets, excluded</p>')
}

type Found<T> = T | null | undefined | false

async function waitFor<T>(
  read: () => Found<T> | Promise<Found<T>>,
  what: string,
  timeoutMs = 20_000
): Promise<T> {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    const value = await read()
    if (value) return value
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`)
    await new Promise((resolve) => setTimeout(resolve, 50))
  }
}

function passiveSuite(rule: PassiveCaptureRule): void {
  describe.skipIf(skipReason !== null)(
    `passive capture under ${rule}, Chrome for Testing ${PINNED_VERSION}` +
      (skipReason ? ` (skipped: ${skipReason})` : ''),
    () => {
      let root: string
      let caseId: string
      let server: Server
      let origin: string
      let browser: LaunchedBrowser
      let captures: LaunchedCaptures
      const events: CaptureEvent[] = []
      const sessions = new Map<string, Parameters<LaunchedCaptures['onRecordedSession']>[0]>()

      const send = (expression: string) =>
        browser.firstTab.session.send('Runtime.evaluate', { expression, returnByValue: true })

      async function visibility(): Promise<unknown> {
        return (await send('document.visibilityState')).result.value
      }

      // The passive events for `url` from the `from`th event on.
      const passiveEvents = (url: string, from: number): CaptureEvent[] =>
        events.slice(from).filter((e) => e.source === 'launched-passive' && e.url === url)

      // Loads `path` in the first tab and waits for passive capture's last word on it.
      async function visit(
        path: string,
        navigate = (url: string) => send(`location.href = ${JSON.stringify(url)}`)
      ): Promise<CaptureEvent> {
        const url = `${origin}${path}`
        const from = events.length
        await navigate(url)
        return waitFor(
          () =>
            passiveEvents(url, from).find(({ type }) =>
              ['stored', 'skipped', 'failed'].includes(type)
            ),
          `passive capture's outcome for ${path}`
        )
      }

      function signedEntryOf(captureId: string): Record<string, unknown> {
        const jsonl = readFileSync(join(root, 'captures', caseId, MANIFEST_FILENAME), 'utf8')
        const entry = readEntries(jsonl).find(
          (e) => e.type === 'capture' && e.captureId === captureId
        )
        if (!entry) throw new Error(`no capture entry for ${captureId}`)
        return entry
      }

      // The stored Capture's signed entry: a passive one taken by this rule, which verifies.
      async function expectPassiveCapture(event: CaptureEvent, url: string): Promise<void> {
        expect(event).toMatchObject({ type: 'stored', url })
        const captureId = event.captureId!
        expect(getCapture(captureId)?.method).toBe('launched-passive')
        const entry = signedEntryOf(captureId)
        expect(entry).toMatchObject({
          method: 'launched-passive',
          passiveRule: rule,
          url,
          browserProduct: browser.identity.product,
          browserVersion: browser.identity.version,
          browserFamily: 'chrome-for-testing',
          browserConnection: 'pipe',
          inventory: expect.objectContaining({
            transactionRecord: expect.objectContaining({ present: true }),
            pdf: { present: false, reason: 'not-taken-passive' }
          }),
          schemaVersion: 8
        })
        expect(entry).toHaveProperty('transactionRecordHash')
        expect(entry).not.toHaveProperty('pdfHash')
        expect(entry).not.toHaveProperty('scrollToLoad')
        expect((await verifyCapture(captureId)).status).toBe('verified')
      }

      // A `noopener` tab opened from the first tab is put in front of it; its own script closes
      // it, which puts the first tab in front again (as the Selector parity suite does).
      async function openTabInFront(): Promise<() => Promise<void>> {
        const known = new Set(sessions.keys())
        await browser.firstTab.session.send('Runtime.evaluate', {
          expression: "window.open('about:blank', '_blank', 'noopener')",
          userGesture: true
        } as never)
        const front = await waitFor(
          () => [...sessions.keys()].find((id) => !known.has(id)),
          'the second tab to attach'
        )
        await waitFor(async () => (await visibility()) === 'hidden', 'the first tab to be hidden')
        return async () => {
          await sessions.get(front)?.send('Runtime.evaluate', { expression: 'window.close()' })
          await waitFor(async () => (await visibility()) === 'visible', 'the first tab in front')
        }
      }

      beforeAll(async () => {
        root = mkdtempSync(join(tmpdir(), `birdbrain-passive-${rule}-`))
        initStorage(join(root, 'captures'))
        await initDatabase(':memory:')
        resetInstallationId()
        initInstallationId(root)
        initSettings(root)
        updateSettings({
          operatorName: 'Passive',
          operatorRole: '',
          operatorOrganization: '',
          ignoredUrlPatterns: ['/excluded']
        })
        caseId = createCase({ name: `Passive ${rule}`, description: '' }).id
        ensureCaseDir(caseId)
        initManifest(join(root, 'captures', caseId))

        const selectors = createSelectorLifecycle({ emitRematched: () => {} })
        selectors.createSelector({ caseId, pattern: 'acme widgets', label: 'Acme brand' })
        const extraction = createExtractionProcess({
          entryPath: 'extraction.js',
          fork: fakeFork().fork
        })
        const lifecycle = createCaptureLifecycle({
          selectorLifecycle: selectors,
          extraction,
          egressIsDirect: () => true,
          fetchTlsCertChain: async () => null,
          emitCaptureEvent: (event) => events.push(event)
        })

        server = createServer((request, response) => {
          const page = PAGES[(request.url ?? '/').split('?')[0]]
          request.resume()
          if (page === undefined) {
            response.writeHead(404)
            response.end()
            return
          }
          response.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
          response.end(page)
        })
        await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
        origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`

        captures = createLaunchedCaptures({
          sink: lifecycle,
          activeCaseId: () => caseId,
          birdbrainVersion: `passive-${rule}`,
          citationOf: () => '',
          onChange: () => {},
          log: { warn: (_source, code) => code },
          selectorCheck: { caseId: () => caseId, client: extraction },
          passive: {
            rule,
            sink: lifecycle,
            caseId: () => caseId,
            // The seam: loopback passes, and one fixture path stands for a private network.
            addressKind: (url) => (url.includes('/intranet') ? 'private-name' : null)
          }
        })
        captures.setEgress({ kind: 'direct' })
        browser = await launchBrowser(
          {
            browser: {
              family: 'chrome-for-testing',
              label: 'Google Chrome for Testing',
              executablePath: PINNED_BROWSER ?? ''
            },
            egress: { kind: 'direct' },
            sessionDataPath: join(root, 'sessionData'),
            hooks: {
              onRecordedSession: (session, target, recorded) => {
                sessions.set(target.targetId, session)
                captures.onRecordedSession(session, target, recorded)
              }
            }
          },
          { spawn: suiteSpawn, buildArgs: buildSuiteLaunchArgs }
        )
        captures.attach(browser.client, browser.identity, browser.firstTab, browser.connection)
      }, 60_000)

      afterAll(async () => {
        await captures?.stopPassive()
        captures?.dispose()
        await browser?.stop()
        await new Promise((resolve) => server?.close(resolve))
        closeDatabase()
        rmSync(root, { recursive: true, force: true })
      }, 30_000)

      it('takes a page an enabled Selector matches, and signs it by the rule at schema 8', async () => {
        const event = await visit('/acme')
        await expectPassiveCapture(event, `${origin}/acme`)
      }, 60_000)

      it('takes a reload of the page again', async () => {
        const event = await visit('/acme', () => send('location.reload()'))
        await expectPassiveCapture(event, `${origin}/acme`)
      }, 60_000)

      it(
        rule === 'every-page'
          ? 'takes a page no Selector matches'
          : 'skips a page no Selector matches',
        async () => {
          const event = await visit('/weather')
          if (rule === 'every-page') await expectPassiveCapture(event, `${origin}/weather`)
          else {
            expect(event).toMatchObject({
              type: 'skipped',
              skipReason: PASSIVE_SKIP_REASONS.noMatch
            })
          }
        },
        60_000
      )

      it('reports a route change inside the page as not captured, and takes nothing for it', async () => {
        await expectPassiveCapture(await visit('/app'), `${origin}/app`)
        const event = await visit('/app/inbox', (url) =>
          send(`history.pushState({}, '', ${JSON.stringify(url)})`)
        )
        expect(event).toMatchObject({
          type: 'skipped',
          skipReason: PASSIVE_SKIP_REASONS.sameDocument
        })
      }, 60_000)

      it('skips a page a route change moved before its Capture, and reports the new address', async () => {
        const from = events.length
        const event = await visit('/boot')
        expect(event).toMatchObject({ type: 'skipped', skipReason: PASSIVE_SKIP_REASONS.moved })
        expect(passiveEvents(`${origin}/boot/home`, from)).toEqual([
          expect.objectContaining({
            type: 'skipped',
            skipReason: PASSIVE_SKIP_REASONS.sameDocument
          })
        ])
        // Nothing more is taken or reported for it by the time the tab has moved on.
        await visit('/weather')
        expect(events.slice(from).filter(({ url }) => url.startsWith(`${origin}/boot`))).toEqual([
          expect.objectContaining({ url: `${origin}/boot` }),
          expect.objectContaining({ url: `${origin}/boot/home` })
        ])
      }, 60_000)

      it('skips a page the address classifier names local, before anything is collected', async () => {
        const event = await visit('/intranet')
        expect(event).toMatchObject({ type: 'skipped', skipReason: 'Points at a private network' })
      }, 60_000)

      it('skips a page the Case excludes', async () => {
        const event = await visit('/excluded')
        expect(event).toMatchObject({
          type: 'skipped',
          skipReason: 'Ignored by your rule /excluded'
        })
      }, 60_000)

      it('skips a page that loads in a tab behind another, and brings no tab to the front', async () => {
        const bringBack = await openTabInFront()
        const event = await visit('/acme')
        expect(event).toMatchObject({
          type: 'skipped',
          skipReason: PASSIVE_SKIP_REASONS.notInFront
        })
        expect(await visibility()).toBe('hidden')
        await bringBack()
      }, 60_000)
    }
  )
}

passiveSuite('every-page')
passiveSuite('selector-match')
