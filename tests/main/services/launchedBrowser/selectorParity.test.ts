import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { mkdtempSync, rmSync } from 'fs'
import { createServer, type Server } from 'http'
import type { AddressInfo } from 'net'
import { tmpdir } from 'os'
import { join } from 'path'
import type { LaunchedBrowserTab, Selector } from '@shared/types'
import { closeDatabase, getDb, initDatabase } from '@main/services/db/core'
import { createCase } from '@main/services/db/caseRepo'
import { getCaptureTextContent } from '@main/services/db/captureRepo'
import { listActiveSelectors } from '@main/services/db/selectorRepo'
import { defaultCaptureStore } from '@main/services/captureStore'
import { initManifest } from '@main/services/manifest'
import { ensureCaseDir, initStorage } from '@main/services/storage'
import { initSettings, updateSettings } from '@main/services/settings'
import { initInstallationId, resetInstallationId } from '@main/services/installationId'
import { createCaptureLifecycle, type CaptureLifecycle } from '@main/services/captureLifecycle'
import { createSelectorLifecycle } from '@main/services/selectorLifecycle'
import { selectorMatchesText } from '@main/services/selectorMatch'
import { createExtractionProcess } from '@main/services/extraction/processClient'
import {
  createLaunchedCaptures,
  type LaunchedCaptures
} from '@main/services/launchedBrowser/captures'
import { launchBrowser, type LaunchedBrowser } from '@main/services/launchedBrowser/launcher'
import {
  buildSuiteLaunchArgs,
  PINNED_BROWSER,
  PINNED_VERSION,
  realBrowserSkipReason,
  suiteSpawn
} from '../../../helpers/launchedBrowserSuite'
import { fakeFork } from '../../../helpers/inProcessExtraction'

// Selector parity (#2423; launched-browser design, "Validation"): for each fixture page, the
// Selectors the live check lists for the tab are the ones `selectorMatchesText` finds in the
// Extracted Text of a clicked `launched` Capture of that page, whether the tab was in front or
// hidden when the check read it, and the check writes no Persisted Match before that Capture's
// ingest does. The pinned Chrome for Testing build runs under
// xvfb-run; the extraction process is the real client on a fork that answers through the
// process's handler in this process, since Electron run as Node cannot fork a utility process.

const skipReason = realBrowserSkipReason()

const html = (title: string, body: string): string =>
  `<!doctype html><meta charset="utf-8"><title>${title}</title>${body}`

// Each page's own case: two Selectors and a regex hit in visible text, nothing, matching words
// only where innerText does not reach, and case and partial-number differences.
const PAGES: Record<string, string> = {
  '/acme': html(
    'Acme Widgets order',
    '<h1>Acme Widgets</h1><p>Order ACME-4471 shipped on Tuesday by ferry.</p>'
  ),
  '/weather': html('Weather report', '<p>Weather: clear skies over the bay.</p>'),
  '/hidden': html(
    'Hidden text',
    '<p>Only this line shows.</p><p style="display:none">acme widgets ACME-1234 harbor</p>' +
      '<script>var note = "harbor ferry"</script>'
  ),
  '/harbor': html('Harbor log', '<p>HARBOR master: ferries at pier 4, ticket ACME-12345.</p>')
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

describe.skipIf(skipReason !== null)(
  `Selector parity of the live check, Chrome for Testing ${PINNED_VERSION}` +
    (skipReason ? ` (skipped: ${skipReason})` : ''),
  () => {
    let root: string
    let caseId: string
    let server: Server
    let origin: string
    let lifecycle: CaptureLifecycle
    let browser: LaunchedBrowser
    let captures: LaunchedCaptures
    let enabled: Selector[]
    const ingested = new Set<string>()
    const warnings: string[] = []
    // Each recorded page's session, by target id, for driving a tab the suite did not launch with.
    const sessions = new Map<string, Parameters<LaunchedCaptures['onRecordedSession']>[0]>()

    const tabId = (): string => browser.firstTab.targetId
    const row = (): LaunchedBrowserTab =>
      captures.decorate([{ targetId: tabId(), title: '', url: '' }])[0]
    const persisted = (): number =>
      (getDb().prepare('SELECT COUNT(*) AS n FROM selector_matches').get() as { n: number }).n
    const rowsOf = (captureId: string): Array<{ selector_id: string; match_origin: string }> =>
      getDb()
        .prepare(
          'SELECT selector_id, match_origin FROM selector_matches WHERE capture_id = ? ' +
            'ORDER BY selector_id'
        )
        .all(captureId) as Array<{ selector_id: string; match_origin: string }>
    // The Extracted Text as the Selector Lifecycle reads it back.
    const storedText = (captureId: string): string => {
      const text =
        defaultCaptureStore.readArtifact(caseId, captureId, 'txt')?.toString('utf-8') ??
        getCaptureTextContent(captureId)
      if (text === null) throw new Error(`no Extracted Text for ${captureId}`)
      return text
    }

    async function load(url: string): Promise<void> {
      await browser.firstTab.session.send('Runtime.evaluate', {
        expression: `location.href = ${JSON.stringify(url)}`
      })
    }

    // The tab leaves for a page the check never reads, so the list that shows next is the new
    // page's own.
    async function open(path: string): Promise<string[]> {
      await load('about:blank')
      await waitFor(() => row().refusal === 'not-http', 'about:blank to commit')
      expect(row()).not.toHaveProperty('matchesNow')
      await load(`${origin}${path}`)
      const listed = await waitFor(
        () => row().refusal === undefined && row().matchesNow,
        `the live check of ${path}`
      )
      return listed.map(({ id }) => id).sort()
    }

    async function visibility(): Promise<unknown> {
      const { result } = await browser.firstTab.session.send('Runtime.evaluate', {
        expression: 'document.visibilityState',
        returnByValue: true
      })
      return result.value
    }

    // The engine's command list has no Target.createTarget, so a `noopener` tab opened from the
    // first tab is the one put in front of it. It stays on about:blank with one history entry, so
    // its own script can close it, which puts the first tab in front again.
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

    // A clicked Capture of the page in the tab in front: the check listed the Selectors
    // `selectorMatchesText` finds in its Extracted Text, and its ingest stores exactly those.
    async function expectParity(path: string, names: string[], live: string[]): Promise<void> {
      const progress = await captures.capture(tabId(), { scrollToLoad: false })
      expect(progress).toMatchObject({ state: 'captured' })
      const { captureId } = progress as { captureId: string }
      const text = storedText(captureId)
      const expected = enabled
        .filter((selector) => selectorMatchesText(selector, text))
        .map(({ id }) => id)
        .sort()
      expect(live).toEqual(expected)
      // The fixture's own answer, so a parity that held on an empty list proves nothing.
      expect(
        enabled
          .filter(({ id }) => expected.includes(id))
          .map(({ label, pattern }) => label || pattern)
          .sort()
      ).toEqual([...names].sort())

      await waitFor(() => ingested.has(captureId), `the ingest of ${path}`)
      expect(rowsOf(captureId)).toEqual(
        expected.map((selector_id) => ({ selector_id, match_origin: 'capture-time' }))
      )
      expect(warnings.filter((w) => w.startsWith('launchedBrowser.selector_check'))).toEqual([])
    }

    beforeAll(async () => {
      root = mkdtempSync(join(tmpdir(), 'birdbrain-selector-parity-'))
      initStorage(join(root, 'captures'))
      await initDatabase(':memory:')
      resetInstallationId()
      initInstallationId(root)
      initSettings(root)
      updateSettings({ operatorName: 'Parity', operatorRole: '', operatorOrganization: '' })
      caseId = createCase({ name: 'Selector parity', description: '' }).id
      const other = createCase({ name: 'Another Case', description: '' }).id
      ensureCaseDir(caseId)
      initManifest(join(root, 'captures', caseId))

      const selectors = createSelectorLifecycle({ emitRematched: () => {} })
      selectors.createSelector({ caseId, pattern: 'acme widgets', label: 'Acme brand' })
      selectors.createSelector({ caseId, pattern: 'ACME-\\d{4}', isRegex: true })
      selectors.createSelector({ caseId, pattern: 'harbor' })
      selectors.createSelector({ caseId, pattern: '\\bfer+y\\b', isRegex: true, label: 'Ferry' })
      selectors.createSelector({ caseId, pattern: 'weather', enabled: false })
      selectors.createSelector({ caseId: other, pattern: 'clear skies' })
      enabled = listActiveSelectors(caseId).flatMap((group) => group.selectors)
      expect(enabled).toHaveLength(4)

      // One process for ingest's extraction and the live check, as the app runs them.
      const extraction = createExtractionProcess({
        entryPath: 'extraction.js',
        fork: fakeFork().fork
      })
      lifecycle = createCaptureLifecycle({
        selectorLifecycle: {
          ...selectors,
          runActiveSelectorsForCapture: (captureId, id, text) => {
            selectors.runActiveSelectorsForCapture(captureId, id, text)
            ingested.add(captureId)
          }
        },
        extraction,
        egressIsDirect: () => true,
        fetchTlsCertChain: async () => null,
        emitCaptureEvent: () => {}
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
        sink: {
          screenLaunched: (id, url, committedUrl) =>
            lifecycle.screenLaunched(id, url, committedUrl),
          abandonedLaunched: (url) => lifecycle.abandonedLaunched(url),
          admit: (request) => lifecycle.admit(request)
        },
        activeCaseId: () => caseId,
        birdbrainVersion: 'selector-parity',
        citationOf: () => '',
        onChange: () => {},
        log: {
          warn: (_source, code, _context, error) => {
            warnings.push(`${code}: ${String(error)}`)
            return code
          }
        },
        selectorCheck: { caseId: () => caseId, client: extraction }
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
      captures?.dispose()
      await browser?.stop()
      await new Promise((resolve) => server?.close(resolve))
      closeDatabase()
      rmSync(root, { recursive: true, force: true })
    }, 30_000)

    const FIXTURES: Array<[string, string[]]> = [
      ['/acme', ['Acme brand', 'ACME-\\d{4}', 'Ferry']],
      ['/weather', []],
      ['/hidden', []],
      ['/harbor', ['ACME-\\d{4}', 'harbor']]
    ]

    it.each(FIXTURES)(
      'lists for %s what ingest matches in its Extracted Text, and stores nothing before it',
      async (path, names) => {
        const before = persisted()
        const live = await open(path)
        expect(persisted()).toBe(before)
        await expectParity(path, names, live)
      },
      60_000
    )

    // The check reads a tab behind another where it is, and a clicked Capture brings that tab to the
    // front, so the list read while the tab is hidden is set against a Capture of the same page once
    // it is in front.
    it.each(FIXTURES)(
      'lists for %s in a hidden tab what a Capture of it in front stores',
      async (path, names) => {
        const before = persisted()
        const bringBack = await openTabInFront()
        const live = await open(path)
        expect(await visibility()).toBe('hidden')
        expect(persisted()).toBe(before)
        await bringBack()
        await expectParity(path, names, live)
      },
      60_000
    )
  }
)
