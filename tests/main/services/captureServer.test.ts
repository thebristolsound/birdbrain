import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'fs'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { join } from 'path'
import { tmpdir } from 'os'
import { initDatabase, closeDatabase } from '@main/services/db/core'
import {
  createCase,
  deleteCase,
  listCases,
  setAutoCapturePolicy,
  updateCase
} from '@main/services/db/caseRepo'
import { listCaptures } from '@main/services/db/captureRepo'
import { createTag, getTagsForCapture, listTags } from '@main/services/db/tagRepo'
import * as tagRepo from '@main/services/db/tagRepo'
import { listNotes } from '@main/services/db/noteRepo'
import * as noteRepo from '@main/services/db/noteRepo'
import {
  createSelector,
  listSelectors,
  getSelectorMatchCounts
} from '@main/services/db/selectorRepo'
import { initStorage } from '@main/services/storage'
import { initSettings, updateSettings } from '@main/services/settings'
import { initInstallationId, resetInstallationId } from '@main/services/installationId'
import {
  CaptureServerBindError,
  createApp,
  getCaptureServerPort,
  startCaptureServer,
  stopCaptureServer
} from '@main/services/captureServer'
import { logger } from '@main/services/logger'
import { sanitizeError } from '@main/services/logSafe'
import { createCaptureLifecycle } from '@main/services/captureLifecycle'
import { matchCaseExclusion } from '@main/services/exclusionPolicy'
import { createSessionService, type SessionService } from '@main/services/session'
import { createPairingService, type PairingService } from '@main/services/companionPairing'
import type { LaunchedBrowserService } from '@main/services/launchedBrowser/service'
import { createSelectorLifecycle } from '@main/services/selectorLifecycle'
import { getManifestHead } from '@main/services/manifest'
import { fetchCertChain } from '@main/services/tlsCertChain'
import {
  createVpnWarningService,
  networkHash,
  type VpnWarningService
} from '@main/services/vpnWarning'
import {
  COMPANION_EXTENSION_ID,
  MAX_SCREENSHOT_SIZE,
  MANIFEST_FILENAME,
  NO_OPERATOR_NAME
} from '@shared/constants'
import { PAIRING_ROUTES, type SessionOpenAnswer } from '@shared/companionPairing'
import { RELAY_PROOF_HEADER, RELAY_ROUTES } from '@shared/companionRelay'
import type { LaunchedCaptureRequest } from '@shared/schemas'
import { LAUNCHED_CAPTURE_ROUTE } from '@shared/launchedCompanion'
import { openCompanionSession, pairCompanion, type AppSide } from '../../helpers/companionPairing'
import { openRelay, stepRelay, type AppRelay } from '../../helpers/companionRelay'

// Keep ingest hermetic: the corroboration-only TLS re-fetch (#123) would
// otherwise open a real socket to https://example.com on every captured upload.
vi.mock('@main/services/tlsCertChain', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@main/services/tlsCertChain')>()
  return { ...actual, fetchCertChain: vi.fn(async () => null) }
})

let sessionService: SessionService
let captureLifecycle: ReturnType<typeof createCaptureLifecycle>
let pairing: PairingService
// What the launched browser answers a Capture that its extension asks for (#2951).
const captureLaunched = vi.fn<LaunchedBrowserService['captureForCompanion']>()
const TEST_TOKEN = 'test-server-token'
const COMPANION_ORIGIN = `chrome-extension://${COMPANION_EXTENSION_ID}`

// The server's JSON payloads are ad-hoc shapes asserted field by field, and
// undici types Response.json() as unknown. Funnel every read through one
// loosely-keyed helper rather than casting at 50 call sites.
// eslint-disable-next-line @typescript-eslint/no-explicit-any -- untyped HTTP payloads read by key in assertions
type JsonBody = Record<string, any>
const readJson = async (res: Response): Promise<JsonBody> => (await res.json()) as JsonBody

describe('captureServer', () => {
  let tempDir: string
  let baseUrl: string

  beforeEach(async () => {
    tempDir = mkdtempSync(join(tmpdir(), 'birdbrain-server-test-'))
    await initDatabase(':memory:')
    initStorage(join(tempDir, 'captures'))
    initSettings(tempDir)
    // Default operator name set so existing tests pass; operator-gating tests override as needed
    updateSettings({ operatorName: 'Test Operator' })
    resetInstallationId()
    initInstallationId(tempDir)
    sessionService = createSessionService()
    pairing = createPairingService()
    const selectorLifecycle = createSelectorLifecycle({ emitRematched: () => {} })
    // The lifecycle admits every route, so it shares the server's session:
    // 'auto' takes the Active Case from it and counts into it.
    captureLifecycle = createCaptureLifecycle({ selectorLifecycle, sessionService })
    // Port 0 takes an OS-assigned port, read back through
    // getCaptureServerPort(), so a foreign listener can never collide with
    // the suite (#948).
    await startCaptureServer(
      {
        selectorLifecycle,
        captureLifecycle,
        token: TEST_TOKEN,
        sessionService,
        pairing,
        captureLaunched
      },
      0
    )
    baseUrl = `http://127.0.0.1:${getCaptureServerPort()}`
  })

  afterEach(async () => {
    await stopCaptureServer()
    closeDatabase()
    rmSync(tempDir, { recursive: true, force: true })
  })

  function serverPost(path: string, init?: RequestInit): Promise<Response> {
    return fetch(`${baseUrl}${path}`, {
      ...init,
      method: 'POST',
      headers: { 'X-Birdbrain-Token': TEST_TOKEN, ...(init?.headers as Record<string, string>) }
    })
  }

  function serverGet(path: string): Promise<Response> {
    return fetch(`${baseUrl}${path}`, { headers: { 'X-Birdbrain-Token': TEST_TOKEN } })
  }

  function postCapture(
    fields: Record<string, string>,
    mhtmlContent = '<html>test</html>'
  ): Promise<Response> {
    const form = new FormData()
    for (const [k, v] of Object.entries(fields)) form.append(k, v)
    form.append('mhtml', new Blob([mhtmlContent], { type: 'multipart/related' }), 'capture.mhtml')
    return fetch(`${baseUrl}/api/captures`, {
      method: 'POST',
      body: form,
      headers: { 'X-Birdbrain-Token': TEST_TOKEN }
    })
  }

  it('returns stored capture card facts and toggles tags on that exact capture only', async () => {
    const caseData = createCase({ name: 'Card case', type: 'malware' })
    const otherCase = createCase({ name: 'Other' })
    const tag = createTag({ name: 'Evidence', color: '#f59e0b' })
    createTag({ name: 'Review' })
    const result = await readJson(
      await postCapture(
        {
          source: 'manual',
          caseId: caseData.id,
          url: 'https://example.com/card',
          title: 'Saved title'
        },
        '<html>Known answer</html>'
      )
    )
    const payload = { caseId: caseData.id, captureId: result.captureId }
    const post = (path: string, body: unknown) =>
      serverPost(path, {
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body)
      })
    const card = await readJson(await post('/api/captures/card', payload))
    expect(card).toMatchObject({
      ...payload,
      caseName: 'Card case',
      title: 'Saved title',
      format: 'mhtml',
      hash: result.hash,
      manifestIndex: result.manifestIndex
    })
    expect(card.tags).toContainEqual({ ...tag, applied: false })
    expect(
      (await post('/api/captures/card/tag', { ...payload, tagId: tag.id, applied: true })).status
    ).toBe(200)
    expect(getTagsForCapture(result.captureId)).toEqual([tag])
    const applied = await readJson(await post('/api/captures/card', payload))
    expect(applied.tags[0].applied).toBe(true)
    expect(
      (await post('/api/captures/card/tag', { ...payload, tagId: tag.id, applied: false })).status
    ).toBe(200)
    expect(getTagsForCapture(result.captureId)).toEqual([])
    const lookup = await readJson(
      await post('/api/captures/lookup', { caseId: caseData.id, url: 'https://example.com/card' })
    )
    expect(lookup.capture.manifestIndex).toBe(result.manifestIndex)
    expect(lookup.capture.format).toBe('mhtml')
    const cases = await readJson(await serverGet('/api/cases'))
    expect(cases).toContainEqual(expect.objectContaining({ id: caseData.id, type: 'malware' }))
    for (const path of ['/api/captures/card', '/api/captures/card/tag']) {
      expect(
        (await post(path, { ...payload, caseId: otherCase.id, tagId: tag.id, applied: true }))
          .status
      ).toBe(404)
      expect((await post(path, {})).status).toBe(400)
      expect(
        (
          await fetch(`${baseUrl}${path}`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(payload)
          })
        ).status
      ).toBe(401)
    }
    expect(
      (await post('/api/captures/card/tag', { ...payload, tagId: 'missing', applied: true })).status
    ).toBe(404)
    expect(listCaptures(caseData.id)).toHaveLength(1)
  })

  it('GET /api/status returns running state', async () => {
    const res = await serverGet('/api/status')
    const data = await readJson(res)
    expect(data.running).toBe(true)
    expect(data.activeCase).toBeNull()
    expect(data.sessionActive).toBe(false)
  })

  it('GET /api/status exposes the app theme', async () => {
    updateSettings({ theme: 'light' })
    const light = await readJson(await serverGet('/api/status'))
    expect(light.theme).toBe('light')

    updateSettings({ theme: 'dark' })
    const dark = await readJson(await serverGet('/api/status'))
    expect(dark.theme).toBe('dark')
  })

  it('POST endpoints reject requests without a valid token', async () => {
    const testCase = createCase({ name: 'Auth Test' })
    const missing = await fetch(`${baseUrl}/api/cases/${testCase.id}/activate`, { method: 'POST' })
    expect(missing.status).toBe(401)

    const wrong = await fetch(`${baseUrl}/api/cases/${testCase.id}/activate`, {
      method: 'POST',
      headers: { 'X-Birdbrain-Token': 'not-the-right-token' }
    })
    expect(wrong.status).toBe(401)
  })

  it('GET /api/cases returns empty list initially', async () => {
    const res = await serverGet('/api/cases')
    const data = await readJson(res)
    expect(data).toEqual([])
  })

  it('GET /api/cases returns cases with capture counts', async () => {
    createCase({ name: 'Test Case' })
    const res = await serverGet('/api/cases')
    const data = await readJson(res)
    expect(data).toHaveLength(1)
    expect(data[0].name).toBe('Test Case')
    expect(data[0].captureCount).toBe(0)
  })

  it('POST /api/cases/:id/activate sets active case', async () => {
    const testCase = createCase({ name: 'Active Case' })
    const res = await serverPost(`/api/cases/${testCase.id}/activate`)
    const data = await readJson(res)
    expect(data.status).toBe('ok')
    expect(data.case.name).toBe('Active Case')

    const state = sessionService.snapshot()
    expect(state.activeCaseId).toBe(testCase.id)
  })

  // The known answer for #2337: the Case the answer names, the app's Active Case and the Case a
  // Capture is stored in are one Case, whether or not a launched browser pins it.
  it.each([
    { pinned: true, status: 'refused', holds: 'Nightjar' },
    { pinned: false, status: 'ok', holds: 'Kestrel' }
  ])(
    'answers a switch to another Case with $status and the Case held when pinned is $pinned',
    async ({ pinned, status, holds }) => {
      const ids: Record<string, string> = {
        Nightjar: createCase({ name: 'Nightjar' }).id,
        Kestrel: createCase({ name: 'Kestrel' }).id
      }
      const other = holds === 'Nightjar' ? 'Kestrel' : 'Nightjar'
      await serverPost(`/api/cases/${ids.Nightjar}/activate`)
      sessionService.start()
      if (pinned) sessionService.pinActiveCase()

      const res = await serverPost(`/api/cases/${ids.Kestrel}/activate`)
      const answer = await readJson(res)

      // A popup from before the refusal throws on any other status, and reads `case` on this one.
      expect(res.status).toBe(200)
      expect(answer).toEqual({ status, case: { id: ids[holds], name: holds } })
      const read = await readJson(await serverGet('/api/status'))
      expect(read.activeCase).toEqual(answer.case)

      const sent = await postCapture({
        source: 'manual',
        caseId: answer.case.id,
        url: 'https://example.com/crew'
      })
      expect(sent.status).toBe(200)
      expect(listCaptures(ids[holds])).toHaveLength(1)
      expect(listCaptures(ids[other])).toHaveLength(0)
    }
  )

  it('answers a refused switch with no Case when the pinned one is gone', async () => {
    const { id } = createCase({ name: 'Kestrel' })
    sessionService.activateCase('gone')
    sessionService.pinActiveCase()

    const answer = await readJson(await serverPost(`/api/cases/${id}/activate`))

    expect(answer).toEqual({ status: 'refused', case: null })
  })

  it('POST /api/cases/:id/activate returns 404 for unknown case', async () => {
    const res = await serverPost('/api/cases/nonexistent/activate')
    expect(res.status).toBe(404)
  })

  it('POST /api/session/start fails without active case', async () => {
    const res = await serverPost('/api/session/start')
    expect(res.status).toBe(400)
    expect(await readJson(res)).toEqual({ error: 'No Active Case' })
  })

  it('POST /api/session/start and /stop manage session state', async () => {
    const testCase = createCase({ name: 'Session Test' })
    await serverPost(`/api/cases/${testCase.id}/activate`)

    const startRes = await serverPost('/api/session/start')
    const startData = await readJson(startRes)
    expect(startData.sessionActive).toBe(true)

    const statusRes = await serverGet('/api/status')
    const statusData = await readJson(statusRes)
    expect(statusData.sessionActive).toBe(true)

    const stopRes = await serverPost('/api/session/stop')
    const stopData = await readJson(stopRes)
    expect(stopData.sessionActive).toBe(false)
  })

  // --- Unified capture endpoint tests ---

  it('source=auto stores capture when session active', async () => {
    const testCase = createCase({ name: 'Capture Test' })
    await serverPost(`/api/cases/${testCase.id}/activate`)
    await serverPost('/api/session/start')

    const res = await postCapture(
      {
        source: 'auto',
        url: 'https://example.com',
        title: 'Example Page',
        timestamp: new Date().toISOString(),
        textContent: 'Hello World'
      },
      '<html><body>Hello World</body></html>'
    )

    const data = await readJson(res)
    expect(data.status).toBe('ok')
    expect(data.captureId).toBeDefined()
    expect(data.hash).toHaveLength(64)
    expect(data.source).toBe('auto')

    const captures = listCaptures(testCase.id)
    expect(captures).toHaveLength(1)
    expect(captures[0].url).toBe('https://example.com')
  })

  it('source=auto rejects without active session', async () => {
    const testCase = createCase({ name: 'No Session' })
    await serverPost(`/api/cases/${testCase.id}/activate`)

    const res = await postCapture({
      source: 'auto',
      url: 'https://example.com'
    })
    expect(res.status).toBe(400)
    const data = await readJson(res)
    expect(data.error).toContain('session')
  })

  it('source=auto rejects without active case', async () => {
    const res = await postCapture({
      source: 'auto',
      url: 'https://example.com'
    })
    expect(res.status).toBe(400)
  })

  it('source=manual stores capture without active session', async () => {
    const testCase = createCase({ name: 'Manual Test' })

    const res = await postCapture(
      {
        source: 'manual',
        caseId: testCase.id,
        url: 'https://example.com/manual',
        title: 'Manual Page',
        timestamp: new Date().toISOString(),
        textContent: 'Manual capture'
      },
      '<html><body>Manual capture</body></html>'
    )

    const data = await readJson(res)
    expect(res.status).toBe(200)
    expect(data.status).toBe('ok')
    expect(data.captureId).toBeDefined()
    expect(data.hash).toHaveLength(64)
    expect(data.source).toBe('manual')

    const captures = listCaptures(testCase.id)
    expect(captures).toHaveLength(1)
    expect(captures[0].url).toBe('https://example.com/manual')

    // Should NOT increment session capture count
    const state = sessionService.snapshot()
    expect(state.captureCount).toBe(0)
  })

  it('source=manual returns 400 without caseId', async () => {
    const res = await postCapture({
      source: 'manual',
      url: 'https://example.com'
    })
    expect(res.status).toBe(400)
    const data = await readJson(res)
    expect(data.error).toContain('caseId')
  })

  it('source=manual returns 404 for unknown case', async () => {
    const res = await postCapture({
      source: 'manual',
      caseId: 'nonexistent-id',
      url: 'https://example.com'
    })
    expect(res.status).toBe(404)
  })

  it('source=manual returns 400 for archived case', async () => {
    const testCase = createCase({ name: 'Archived Case' })
    updateCase({ id: testCase.id, archived: true })

    const res = await postCapture({
      source: 'manual',
      caseId: testCase.id,
      url: 'https://example.com'
    })
    expect(res.status).toBe(400)
    const data = await readJson(res)
    expect(data.error).toContain('archived')
  })

  it('source=selector requires caseId', async () => {
    // Missing caseId
    const res = await postCapture({
      source: 'selector',
      url: 'https://example.com'
    })
    expect(res.status).toBe(400)
    const data = await readJson(res)
    expect(data.error).toContain('caseId')
  })

  it('source=selector stores capture', async () => {
    const testCase = createCase({ name: 'Selector Capture' })

    const res = await postCapture(
      {
        source: 'selector',
        caseId: testCase.id,
        url: 'https://example.com/selector',
        title: 'Selector Page',
        textContent: 'Selector content'
      },
      '<html><body>Selector content</body></html>'
    )

    const data = await readJson(res)
    expect(res.status).toBe(200)
    expect(data.status).toBe('ok')
    expect(data.source).toBe('selector')

    const captures = listCaptures(testCase.id)
    expect(captures).toHaveLength(1)

    // Should NOT increment session capture count
    const state = sessionService.snapshot()
    expect(state.captureCount).toBe(0)
  })

  it('rejects when mhtml field is missing', async () => {
    const testCase = createCase({ name: 'Validation Test' })
    await serverPost(`/api/cases/${testCase.id}/activate`)
    await serverPost('/api/session/start')

    const form = new FormData()
    form.append('source', 'auto')
    form.append('url', 'https://example.com')
    const res = await fetch(`${baseUrl}/api/captures`, {
      method: 'POST',
      body: form,
      headers: { 'X-Birdbrain-Token': TEST_TOKEN }
    })
    expect(res.status).toBe(400)
  })

  it('returns 400 with structured error when url is missing', async () => {
    const testCase = createCase({ name: 'Missing URL' })
    await serverPost(`/api/cases/${testCase.id}/activate`)
    await serverPost('/api/session/start')

    const form = new FormData()
    form.append('source', 'auto')
    form.append(
      'mhtml',
      new Blob(['<html>test</html>'], { type: 'multipart/related' }),
      'capture.mhtml'
    )
    const res = await fetch(`${baseUrl}/api/captures`, {
      method: 'POST',
      body: form,
      headers: { 'X-Birdbrain-Token': TEST_TOKEN }
    })
    expect(res.status).toBe(400)
    const data = await readJson(res)
    expect(data.error).toContain('url')
  })

  it('returns 400 for unknown source value', async () => {
    const testCase = createCase({ name: 'Unknown Source Test' })
    await serverPost(`/api/cases/${testCase.id}/activate`)
    await serverPost('/api/session/start')

    const form = new FormData()
    form.append('source', 'typoed-source')
    form.append('url', 'https://example.com')
    form.append(
      'mhtml',
      new Blob(['<html>test</html>'], { type: 'multipart/related' }),
      'capture.mhtml'
    )
    const res = await fetch(`${baseUrl}/api/captures`, {
      method: 'POST',
      body: form,
      headers: { 'X-Birdbrain-Token': TEST_TOKEN }
    })
    expect(res.status).toBe(400)
    const data = await readJson(res)
    expect(data.error).toContain('Invalid source')
  })

  // #600, criterion 2: the everyday browser takes no Capture without a click, so its upload cannot
  // name either route of the browser Birdbrain launched.
  it.each(['launched', 'launched-passive'])(
    'refuses an upload whose source is %s, and stores nothing',
    async (source) => {
      const testCase = createCase({ name: `Upload as ${source}` })
      const res = await postCapture({ source, caseId: testCase.id, url: 'https://example.com/' })
      expect(res.status).toBe(400)
      expect((await readJson(res)).error).toContain('Invalid source')
      expect(listCaptures(testCase.id)).toEqual([])
    }
  )

  it('answers 500 when the lifecycle reports a failed ingest', async () => {
    const testCase = createCase({ name: 'Failed Ingest' })
    // Rebind the server to a lifecycle whose admission fails — the injection
    // seam the server exposes for exactly this kind of test.
    await stopCaptureServer()
    const selectorLifecycle = createSelectorLifecycle({ emitRematched: () => {} })
    const realLifecycle = createCaptureLifecycle({ selectorLifecycle, sessionService })
    const failingLifecycle = {
      ...realLifecycle,
      admit: async (): ReturnType<typeof realLifecycle.admit> => ({
        ok: false,
        refusal: { kind: 'failed', error: new Error('ingest exploded') }
      })
    }
    await startCaptureServer(
      { selectorLifecycle, captureLifecycle: failingLifecycle, token: TEST_TOKEN, sessionService },
      0
    )
    baseUrl = `http://127.0.0.1:${getCaptureServerPort()}`
    const res = await postCapture({
      source: 'manual',
      caseId: testCase.id,
      url: 'https://example.com/fails'
    })
    expect(res.status).toBe(500)
    expect((await readJson(res)).error).toBe('Failed to process capture')
    expect(listCaptures(testCase.id)).toHaveLength(0)
  })

  // --- Status endpoint ---

  it('GET /api/status gives the app’s own token the whole answer, and counts it as no extension', async () => {
    const data = await readJson(await serverGet('/api/status?extensionVersion=1.0.1'))
    expect(data).toMatchObject({ running: true, paired: true, protocol: 1, cases: [] })
    expect(sessionService.snapshot().extensionLastSeen).toBe(0)
  })

  it('GET /api/status returns cases and ignoredUrlPatterns', async () => {
    createCase({ name: 'Case A' })
    createCase({ name: 'Case B' })

    const res = await serverGet('/api/status')
    const data = await readJson(res)
    expect(data.running).toBe(true)
    expect(data.cases).toHaveLength(2)
    expect(data.cases[0]).toHaveProperty('id')
    expect(data.cases[0]).toHaveProperty('name')
    expect(data.ignoredUrlPatterns).toEqual([])
    // Always published (#400) so the extension mirrors what is actually in
    // force. The per-case matrix lives in perCaseExclusions.test.ts.
    expect(data.effectiveIgnoredUrlPatterns).toEqual([])
    expect(data.captureScreenshots).toBe(true)
    expect(data.dedupeWindowSeconds).toBe(60)
  })

  it.each([
    ['a saved', 'Dana Whitlock', true],
    ['an empty', '', false],
    ['a spaces-only', '   ', false]
  ])(
    'GET /api/status says whether %s Operator name is saved, and never the name (#2748)',
    async (_what, operatorName, saved) => {
      updateSettings({ operatorName })
      const text = await (await serverGet('/api/status')).text()
      expect(JSON.parse(text).operatorNameSaved).toBe(saved)
      expect(text).not.toContain('Dana')
      expect(text).not.toContain('Whitlock')
      expect(text).not.toContain('"operatorName"')
    }
  )

  // --- Blacklist tests ---

  it('source=auto blocks blacklisted URL with 403', async () => {
    const testCase = createCase({ name: 'Blacklist Test' })
    await serverPost(`/api/cases/${testCase.id}/activate`)
    await serverPost('/api/session/start')

    updateSettings({ ignoredUrlPatterns: ['facebook.com'] })

    const res = await postCapture(
      {
        source: 'auto',
        url: 'https://facebook.com/some-page',
        title: 'Facebook'
      },
      '<html>fb</html>'
    )

    expect(res.status).toBe(403)
    const data = await readJson(res)
    expect(data.error).toBe('Ignored by your rule facebook.com')
    expect(data.pattern).toBe('facebook.com')
  })

  it('POST /api/captures/test returns pipeline health', async () => {
    createCase({ name: 'Pipeline Test Case' })

    const res = await serverPost('/api/captures/test')
    const data = await readJson(res)
    expect(data.success).toBe(true)
    expect(data.durationMs).toBeGreaterThanOrEqual(0)
    expect(data.error).toBeUndefined()
  })

  // The self-test used to ingest into `listCases()[0]` and needed a case to
  // exist; since #614 it makes its own sandbox, so an operator can prove the
  // pipeline works before opening their first investigation.
  it('POST /api/captures/test succeeds with no case in the database', async () => {
    const res = await serverPost('/api/captures/test')
    const data = await readJson(res)
    expect(data.success).toBe(true)
    expect(data.error).toBeUndefined()
    // And it left no case behind to hold what it ingested.
    expect(listCases()).toHaveLength(0)
  })

  it('POST /api/captures/test leaves the real case chain untouched', async () => {
    const testCase = createCase({ name: 'Pipeline Chain Case' })

    const res = await serverPost('/api/captures/test')
    expect((await readJson(res)).success).toBe(true)

    // Nothing was appended, so nothing was created: before #614 this ingested
    // into the case and the directory existed with a two-entry manifest in it.
    const caseDir = join(tempDir, 'captures', testCase.id)
    expect(existsSync(join(caseDir, MANIFEST_FILENAME))).toBe(false)
    expect(getManifestHead(caseDir).nextIndex).toBe(0)
    expect(listCaptures(testCase.id)).toHaveLength(0)
  })

  // The pipeline self-test is the deliberate exception to the per-case
  // exclusion list (#400, #766): it acquires nothing — fixed sentinel URL,
  // literal body — so a policy written about web pages must not be able to
  // disable the operator's proof that the capture pipeline works.
  it('POST /api/captures/test runs even when the case excludes its sentinel URL', async () => {
    const testCase = createCase({ name: 'Excluding Everything' })
    setAutoCapturePolicy(testCase.id, { exclusions: ['/./'], mode: 'override' })
    // Self-proving: without this the test would pass on a pattern that never
    // matched the sentinel, and pin nothing.
    expect(matchCaseExclusion('birdbrain://pipeline-test', testCase.id)).toBe('/./')

    const res = await serverPost('/api/captures/test')
    const data = await readJson(res)
    expect(data.success).toBe(true)
    // Since #614 the run is invisible to the case either way, so the exemption
    // shows up only as the route still succeeding under a pattern that matches
    // its sentinel — and as the case chain staying empty regardless.
    expect(existsSync(join(tempDir, 'captures', testCase.id, MANIFEST_FILENAME))).toBe(false)
    expect(listCaptures(testCase.id)).toHaveLength(0)
  })

  it('POST /api/captures/test rejects unauthenticated requests and writes nothing', async () => {
    const testCase = createCase({ name: 'Auth Test Case' })
    const caseDir = join(tempDir, 'captures', testCase.id)
    // Sanity: the case dir is created lazily by ingestMhtmlCapture, so it
    // must not exist before any request to /api/captures/test.
    expect(existsSync(caseDir)).toBe(false)

    const missing = await fetch(`${baseUrl}/api/captures/test`, { method: 'POST' })
    expect(missing.status).toBe(401)

    const wrong = await fetch(`${baseUrl}/api/captures/test`, {
      method: 'POST',
      headers: { 'X-Birdbrain-Token': 'not-the-right-token' }
    })
    expect(wrong.status).toBe(401)

    // An unauthenticated request is rejected before the handler runs at all, so
    // nothing is ingested and nothing is cleaned up. Assert the persistent
    // signals: the case dir was never created and no manifest entry appended.
    // (When the handler does run, cleanup writes a deletion entry — see the
    // preceding test.)
    expect(existsSync(caseDir)).toBe(false)
    expect(getManifestHead(caseDir).nextIndex).toBe(0)
  })

  // --- Manual capture dedup tests ---

  it('source=manual rejects duplicate within 5s window', async () => {
    const testCase = createCase({ name: 'Dedup Test' })
    const url = 'https://example.com/page'

    const first = await postCapture({
      source: 'manual',
      caseId: testCase.id,
      url,
      title: 'Test',
      timestamp: new Date().toISOString()
    })
    expect(first.status).toBe(200)

    const second = await postCapture({
      source: 'manual',
      caseId: testCase.id,
      url,
      title: 'Test',
      timestamp: new Date().toISOString()
    })
    expect(second.status).toBe(409)
    const data = await readJson(second)
    expect(data.error).toContain('Duplicate')

    const captures = listCaptures(testCase.id)
    expect(captures).toHaveLength(1)
  })

  // --- MHTML-specific test ---

  it('stores a manual MHTML capture with forensic fields', async () => {
    const c = createCase({ name: 'MHTML Test' })
    const mhtmlBytes = '<html><body>mhtml test</body></html>'
    const res = await postCapture(
      {
        source: 'manual',
        caseId: c.id,
        url: 'https://example.com/mhtml',
        title: 'MHTML Page',
        timestamp: new Date().toISOString(),
        textContent: 'mhtml test',
        extensionVersion: '0.1.0',
        browserVersion: 'Chrome/120',
        userAgent: 'Mozilla/5.0'
      },
      mhtmlBytes
    )

    expect(res.status).toBe(200)
    const data = await readJson(res)
    expect(data.captureId).toBeDefined()
    expect(data.hash).toMatch(/^[0-9a-f]{64}$/)
    expect(data.manifestIndex).toBe(0)

    const rows = listCaptures(c.id)
    expect(rows).toHaveLength(1)
    expect(rows[0].format).toBe('mhtml')
  })

  it('stores the extension version the upload carries, release string and all (#726)', async () => {
    const c = createCase({ name: 'Version Test' })
    const res = await postCapture(
      {
        source: 'manual',
        caseId: c.id,
        url: 'https://example.com/version',
        title: 'Version Page',
        timestamp: new Date().toISOString(),
        textContent: 'version test',
        extensionVersion: '1.0.1-beta.26'
      },
      '<html><body>version test</body></html>'
    )

    expect(res.status).toBe(200)
    expect(listCaptures(c.id)[0].extensionVersion).toBe('1.0.1-beta.26')
  })

  it('round-trips a headers form field into the stored capture (#119)', async () => {
    const c = createCase({ name: 'Headers Test' })
    const headers = { server: 'nginx', date: 'Wed, 21 Jun 2026 12:00:00 GMT' }
    const res = await postCapture({
      source: 'manual',
      caseId: c.id,
      url: 'https://example.com/headers',
      title: 'Headers Page',
      timestamp: new Date().toISOString(),
      headers: JSON.stringify(headers)
    })
    expect(res.status).toBe(200)

    const rows = listCaptures(c.id)
    expect(rows).toHaveLength(1)
    expect(JSON.parse(rows[0].headers!)).toEqual(headers)
  })

  it('does not 500 when headers is malformed or absent (#119)', async () => {
    const c = createCase({ name: 'Bad Headers Test' })
    const malformed = await postCapture({
      source: 'manual',
      caseId: c.id,
      url: 'https://example.com/bad-headers',
      title: 'Bad Headers',
      timestamp: new Date().toISOString(),
      headers: 'not-json{{{'
    })
    expect(malformed.status).toBe(200)

    const absent = await postCapture({
      source: 'manual',
      caseId: c.id,
      url: 'https://example.com/no-headers',
      title: 'No Headers',
      timestamp: new Date().toISOString()
    })
    expect(absent.status).toBe(200)
  })

  // An extension from before the `textRead` field sends an empty text for a page it could not read
  // too, so an empty text alone does not show that the page had none (#2164).
  it.each<{ fields: Record<string, string>; text: string | undefined; sent: string }>([
    { fields: {}, text: undefined, sent: 'no text field' },
    { fields: { textContent: '' }, text: undefined, sent: 'an empty text alone' },
    { fields: { textRead: 'true' }, text: undefined, sent: 'textRead with no text' },
    { fields: { textContent: '', textRead: 'no' }, text: undefined, sent: 'an unknown textRead' },
    { fields: { textContent: '', textRead: 'true' }, text: '', sent: 'an empty text it read' },
    { fields: { textContent: 'words' }, text: 'words', sent: 'text alone' },
    { fields: { textContent: 'words', textRead: 'true' }, text: 'words', sent: 'text it read' }
  ])('admits $sent as text $text on both upload routes', async ({ fields, text }) => {
    const c = createCase({ name: 'Text Case' })
    await serverPost(`/api/cases/${c.id}/activate`)
    const ingest = vi.spyOn(captureLifecycle, 'ingest')

    const upload = await postCapture({
      source: 'manual',
      caseId: c.id,
      url: 'https://example.com/upload',
      ...fields
    })
    expect(upload.status).toBe(200)
    expect(ingest).toHaveBeenCalledTimes(1)
    expect(ingest.mock.lastCall?.[0].textContent).toBe(text)

    const form = new FormData()
    const attach = { caseId: c.id, url: 'https://example.com/attach', tagName: 'Tag', ...fields }
    for (const [k, v] of Object.entries(attach)) form.append(k, v)
    form.append('mhtml', new Blob(['<html>page</html>']), 'page.mhtml')
    const attached = await serverPost('/api/tags/apply', { body: form })
    expect(attached.status).toBe(200)
    expect(ingest).toHaveBeenCalledTimes(2)
    expect(ingest.mock.lastCall?.[0].textContent).toBe(text)
  })

  it('stores screenshot alongside MHTML capture', async () => {
    const c = createCase({ name: 'Screenshot Test' })
    const screenshotData = Buffer.from('fake-png-screenshot-data')

    const form = new FormData()
    form.append('source', 'manual')
    form.append('caseId', c.id)
    form.append('url', 'https://example.com/with-screenshot')
    form.append('title', 'Screenshot Page')
    form.append('timestamp', new Date().toISOString())
    form.append('textContent', 'page text')
    form.append(
      'mhtml',
      new Blob(['<html>ss</html>'], { type: 'multipart/related' }),
      'capture.mhtml'
    )
    form.append('screenshot', new Blob([screenshotData], { type: 'image/png' }), 'screenshot.png')

    const res = await fetch(`${baseUrl}/api/captures`, {
      method: 'POST',
      body: form,
      headers: { 'X-Birdbrain-Token': TEST_TOKEN }
    })
    expect(res.status).toBe(200)
    const data = await readJson(res)
    expect(data.screenshotStatus).toBe('saved')

    const captures = listCaptures(c.id)
    expect(captures).toHaveLength(1)
    expect(captures[0].screenshotPath).toContain('.png')
  })

  it('returns screenshotStatus "dropped" when screenshot exceeds size limit', async () => {
    const c = createCase({ name: 'Large Screenshot Test' })
    const oversized = Buffer.alloc(MAX_SCREENSHOT_SIZE + 1, 0x42)

    const form = new FormData()
    form.append('source', 'manual')
    form.append('caseId', c.id)
    form.append('url', 'https://example.com/large-screenshot')
    form.append('title', 'Large Screenshot Page')
    form.append('timestamp', new Date().toISOString())
    form.append('textContent', 'page text')
    form.append(
      'mhtml',
      new Blob(['<html>large</html>'], { type: 'multipart/related' }),
      'capture.mhtml'
    )
    form.append('screenshot', new Blob([oversized], { type: 'image/png' }), 'screenshot.png')

    const res = await fetch(`${baseUrl}/api/captures`, {
      method: 'POST',
      body: form,
      headers: { 'X-Birdbrain-Token': TEST_TOKEN }
    })
    expect(res.status).toBe(200)
    const data = await readJson(res)
    expect(data.screenshotStatus).toBe('dropped')
    expect(data.screenshotWarning).toBe('Screenshot not stored: 100.0 MB is over the 100 MB limit')

    const captures = listCaptures(c.id)
    expect(captures).toHaveLength(1)
    expect(captures[0].screenshotPath).toBeFalsy()
    // 15s rather than the 5s default because this streams a 100MB oversized
    // screenshot through the multipart parser. On a 2-core CI runner it costs
    // ~0.9s idle, ~1.0s under coverage and ~4.6s at 3.5x CPU oversubscription,
    // rising roughly linearly from there: ~9.8s at 8x, so 15s is reachable near
    // 12x. At the ~3x contention #555 reports the budget is ample; the port
    // collision #948 described is gone (the suite binds port 0), so look for
    // load headroom before raising this again.
  }, 15000)

  it('returns screenshotStatus "none" when no screenshot is sent', async () => {
    const c = createCase({ name: 'No Screenshot Test' })

    const res = await postCapture({
      source: 'manual',
      caseId: c.id,
      url: 'https://example.com/no-screenshot',
      title: 'No Screenshot Page',
      timestamp: new Date().toISOString(),
      textContent: 'page text'
    })
    expect(res.status).toBe(200)
    const data = await readJson(res)
    expect(data.screenshotStatus).toBe('none')
    expect(data.screenshotWarning).toBeUndefined()
  })

  // --- POST /api/selectors (create selector from extension) ---

  async function activateSessionForCase(caseId: string) {
    await serverPost(`/api/cases/${caseId}/activate`)
    await serverPost('/api/session/start')
  }

  it('POST /api/selectors creates a literal selector', async () => {
    const testCase = createCase({ name: 'Selector Create Test' })
    await activateSessionForCase(testCase.id)

    const res = await serverPost('/api/selectors', {
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        caseId: testCase.id,
        pattern: 'suspicious transaction',
        label: 'from example.com'
      })
    })

    expect(res.status).toBe(200)
    const data = await readJson(res)
    expect(data.status).toBe('ok')
    expect(data.selector).toBeDefined()
    expect(data.selector.pattern).toBe('suspicious transaction')
    expect(data.selector.isRegex).toBe(false)
    expect(data.selector.enabled).toBe(true)
    expect(data.selector.label).toBe('from example.com')
    expect(data.selector.caseId).toBe(testCase.id)
    expect(data.selector.origin).toBe('extension')
    expect(data.selector.id).toBeDefined()
    expect(data.selector.createdAt).toBeDefined()

    // Verify it persisted in the database
    const selectors = listSelectors(testCase.id)
    expect(selectors).toHaveLength(1)
    expect(selectors[0].pattern).toBe('suspicious transaction')
    expect(selectors[0].origin).toBe('extension')
  })

  it('POST /api/selectors stamps origin server-side, ignoring any supplied value', async () => {
    const testCase = createCase({ name: 'Origin Is Server Stamped' })
    await activateSessionForCase(testCase.id)

    const res = await serverPost('/api/selectors', {
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        caseId: testCase.id,
        pattern: 'forged provenance',
        origin: 'manual'
      })
    })

    // Provenance is a claim about how a selector entered the case, so it is
    // never taken from the request body — anything that can reach the loopback
    // port could otherwise assert a false one.
    expect(res.status).toBe(200)
    const data = await readJson(res)
    expect(data.selector.origin).toBe('extension')
    expect(listSelectors(testCase.id)[0].origin).toBe('extension')
  })

  it('POST /api/selectors returns 400 without active case', async () => {
    const testCase = createCase({ name: 'No Session Selector' })

    const res = await serverPost('/api/selectors', {
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        caseId: testCase.id,
        pattern: 'test pattern'
      })
    })

    expect(res.status).toBe(400)
    const data = await readJson(res)
    expect(data.error).toBe('No Active Case')
  })

  it('POST /api/selectors returns 400 for empty pattern', async () => {
    const testCase = createCase({ name: 'Empty Pattern' })
    await activateSessionForCase(testCase.id)

    const res = await serverPost('/api/selectors', {
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        caseId: testCase.id,
        pattern: ''
      })
    })

    expect(res.status).toBe(400)
    const data = await readJson(res)
    expect(data.error).toContain('pattern')
  })

  it('POST /api/selectors returns 400 for missing pattern', async () => {
    const testCase = createCase({ name: 'Missing Pattern' })
    await activateSessionForCase(testCase.id)

    const res = await serverPost('/api/selectors', {
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        caseId: testCase.id
      })
    })

    expect(res.status).toBe(400)
  })

  it('POST /api/selectors returns 400 for missing caseId', async () => {
    const testCase = createCase({ name: 'Missing CaseId' })
    await activateSessionForCase(testCase.id)

    const res = await serverPost('/api/selectors', {
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        pattern: 'test'
      })
    })

    expect(res.status).toBe(400)
    const data = await readJson(res)
    expect(data.error).toContain('caseId')
  })

  it('POST /api/selectors returns 400 for caseId not matching active case', async () => {
    const testCase = createCase({ name: 'Unknown Case Selector' })
    await activateSessionForCase(testCase.id)

    const res = await serverPost('/api/selectors', {
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        caseId: 'nonexistent-case-id',
        pattern: 'test'
      })
    })

    expect(res.status).toBe(400)
    const data = await readJson(res)
    expect(data.error).toBe('This is no longer the Active Case in Birdbrain.')
  })

  it('POST /api/selectors returns 400 for archived case', async () => {
    const testCase = createCase({ name: 'Archived Selector' })
    updateCase({ id: testCase.id, archived: true })
    await activateSessionForCase(testCase.id)

    const res = await serverPost('/api/selectors', {
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        caseId: testCase.id,
        pattern: 'test pattern'
      })
    })

    expect(res.status).toBe(400)
    const data = await readJson(res)
    expect(data.error).toContain('archived')
  })

  it('POST /api/selectors returns 400 when caseId does not match active case', async () => {
    const activeCase = createCase({ name: 'Active Case Mismatch' })
    const otherCase = createCase({ name: 'Other Case' })
    await activateSessionForCase(activeCase.id)

    const res = await serverPost('/api/selectors', {
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        caseId: otherCase.id,
        pattern: 'test pattern'
      })
    })

    expect(res.status).toBe(400)
    const data = await readJson(res)
    expect(data.error).toBe('This is no longer the Active Case in Birdbrain.')
  })

  it('POST /api/selectors schedules retroactive matching', async () => {
    const testCase = createCase({ name: 'Retro Match Test' })
    await activateSessionForCase(testCase.id)

    // Create a capture with text content that contains the pattern
    await postCapture(
      {
        source: 'auto',
        url: 'https://example.com/page1',
        title: 'Page 1',
        timestamp: new Date().toISOString(),
        textContent: 'suspicious transaction detected here'
      },
      '<html><body>suspicious transaction detected here</body></html>'
    )

    // Create another capture without the pattern
    await postCapture(
      {
        source: 'auto',
        url: 'https://example.com/page2',
        title: 'Page 2',
        timestamp: new Date().toISOString(),
        textContent: 'nothing interesting'
      },
      '<html><body>nothing interesting</body></html>'
    )

    // Now create a selector that matches the first capture
    const res = await serverPost('/api/selectors', {
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        caseId: testCase.id,
        pattern: 'suspicious transaction'
      })
    })

    expect(res.status).toBe(200)
    const data = await readJson(res)

    // Poll for retroactive matching to complete (chunked processing may need multiple ticks)
    let matchCounts = getSelectorMatchCounts(testCase.id)
    const deadline = Date.now() + 2000
    while (matchCounts[data.selector.id] !== 1 && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 20))
      matchCounts = getSelectorMatchCounts(testCase.id)
    }
    expect(matchCounts[data.selector.id]).toBe(1)
  })

  it('POST /api/selectors ignores non-string label', async () => {
    const testCase = createCase({ name: 'Bad Label Type' })
    await activateSessionForCase(testCase.id)

    const res = await serverPost('/api/selectors', {
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        caseId: testCase.id,
        pattern: 'test',
        label: 12345
      })
    })

    expect(res.status).toBe(200)
    const data = await readJson(res)
    expect(data.selector.label).toBeUndefined()
  })

  it('POST /api/selectors trims whitespace-only label to undefined', async () => {
    const testCase = createCase({ name: 'Whitespace Label' })
    await activateSessionForCase(testCase.id)

    const res = await serverPost('/api/selectors', {
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        caseId: testCase.id,
        pattern: 'test',
        label: '   '
      })
    })

    expect(res.status).toBe(200)
    const data = await readJson(res)
    expect(data.selector.label).toBeUndefined()
  })

  it('POST /api/selectors creates selector without label', async () => {
    const testCase = createCase({ name: 'No Label' })
    await activateSessionForCase(testCase.id)

    const res = await serverPost('/api/selectors', {
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        caseId: testCase.id,
        pattern: 'test pattern'
      })
    })

    expect(res.status).toBe(200)
    const data = await readJson(res)
    expect(data.selector.label).toBeUndefined()
  })

  it('GET /api/selectors/active returns only selectors for active case', async () => {
    const case1 = createCase({ name: 'Active Case' })
    const case2 = createCase({ name: 'Other Case' })
    createSelector({ caseId: case1.id, pattern: 'target-person' })
    createSelector({ caseId: case2.id, pattern: 'other-person' })

    // Activate case1
    await serverPost(`/api/cases/${case1.id}/activate`)

    const res = await serverGet('/api/selectors/active')
    const data = await readJson(res)
    expect(data).toHaveLength(1)
    expect(data[0].caseId).toBe(case1.id)
    expect(data[0].selectors).toHaveLength(1)
    expect(data[0].selectors[0].pattern).toBe('target-person')
  })

  it('GET /api/selectors/active returns empty when no case active', async () => {
    const case1 = createCase({ name: 'Some Case' })
    createSelector({ caseId: case1.id, pattern: 'some-pattern' })

    // Don't activate any case
    const res = await serverGet('/api/selectors/active')
    const data = await readJson(res)
    expect(data).toEqual([])
  })

  // --- Operator identity gating ---

  it('POST /api/captures returns 400 with clear message when operator name is blank', async () => {
    updateSettings({ operatorName: '' })
    const testCase = createCase({ name: 'Blank Operator' })
    const res = await postCapture({
      source: 'manual',
      caseId: testCase.id,
      url: 'https://example.com',
      title: 'Test'
    })
    expect(res.status).toBe(400)
    const data = await readJson(res)
    expect(data.error).toBe(NO_OPERATOR_NAME)
  })

  it('POST /api/captures/test returns 400 when operator name is blank', async () => {
    updateSettings({ operatorName: '' })
    createCase({ name: 'Pipeline Test Case' })
    // Send the token so the request reaches the operator-name precondition.
    const res = await fetch(`${baseUrl}/api/captures/test`, {
      method: 'POST',
      headers: { 'X-Birdbrain-Token': TEST_TOKEN }
    })
    expect(res.status).toBe(400)
    const data = await readJson(res)
    expect(data.error).toBe(NO_OPERATOR_NAME)
  })

  describe('what a caller with no token reads (#2379)', () => {
    const UNPAIRED = { running: true, paired: false, protocol: 1, theme: 'dark' }

    beforeEach(() => {
      updateSettings({ theme: 'dark', ignoredUrlPatterns: ['private.example'] })
      sessionService.activateCase(createCase({ name: 'Operation Nightjar' }).id)
    })

    // The Origin header buys nothing: a local program can write any of these, and Chrome leaves it
    // off the extension's own reads.
    it.each([
      undefined,
      COMPANION_ORIGIN,
      'http://localhost:5173',
      'http://127.0.0.1:5173',
      'http://localhost.attacker.com',
      'https://evil.example.com',
      'file:///Users/foo/page.html',
      'null'
    ])('is running, protocol and theme, and no Case, for Origin %s', async (origin) => {
      const res = await fetch(`${baseUrl}/api/status?extensionVersion=1.0.1`, {
        headers: origin ? { Origin: origin } : {}
      })
      expect(await readJson(res)).toEqual(UNPAIRED)
      expect(sessionService.snapshot().extensionLastSeen).toBe(0)
    })

    it('is the same for a wrong token', async () => {
      const headers = { 'X-Birdbrain-Token': 'not-the-right-token' }
      const res = await fetch(`${baseUrl}/api/status`, { headers })
      expect(await readJson(res)).toEqual(UNPAIRED)
    })

    it.each(['/api/cases', '/api/selectors/active'])('is nothing at %s', async (path) => {
      const res = await fetch(`${baseUrl}${path}`, { headers: { Origin: COMPANION_ORIGIN } })
      expect(res.status).toBe(401)
      expect((await serverGet(path)).status).toBe(200)
    })

    // #D3: a rebound hostname resolving to 127.0.0.1 reaches us as same-origin
    // (no Origin header, so CORS never fires) but carries its own hostname in
    // Host. The guard rejects it before the token or any route is reachable.
    it('rejects a non-loopback Host header (DNS-rebinding guard)', async () => {
      const { request } = await import('http')
      const url = new URL(baseUrl)
      const status = await new Promise<number>((resolve, reject) => {
        const req = request(
          {
            hostname: url.hostname,
            port: Number(url.port),
            path: '/api/status',
            method: 'GET',
            headers: { Host: 'evil.example.com' }
          },
          (res) => {
            res.resume()
            resolve(res.statusCode ?? 0)
          }
        )
        req.on('error', reject)
        req.end()
      })
      expect(status).toBe(403)
    })
  })

  describe('token guard coverage (#817)', () => {
    // PROPFIND stands for a method nobody thought of: Node's HTTP parser accepts it and no route
    // uses it, so it answers 401 only while the guard refuses by default.
    it('answers 401 to PUT, DELETE, PATCH and PROPFIND on an existing route without a token', async () => {
      const answers: Record<string, number> = {}
      for (const method of ['PUT', 'DELETE', 'PATCH', 'PROPFIND']) {
        answers[method] = (await fetch(`${baseUrl}/api/captures/lookup`, { method })).status
      }
      expect(answers).toEqual({ PUT: 401, DELETE: 401, PATCH: 401, PROPFIND: 401 })
    })

    // The table comes from the app itself, so a new write route is probed without editing this
    // test. Hono runs middleware only for routes registered after it, so a write route registered
    // above the guard answers something other than 401 here. Two kinds of route escape the probe:
    // a write registered as a GET, and one whose constrained parameter does not match 'probe'.
    it("every write route in the app's route table refuses a request without a token", async () => {
      const selectorLifecycle = createSelectorLifecycle({ emitRematched: () => {} })
      const captureLifecycle = createCaptureLifecycle({ selectorLifecycle, sessionService })
      const app = createApp({
        selectorLifecycle,
        captureLifecycle,
        token: TEST_TOKEN,
        sessionService
      })
      const readMethods = ['GET', 'HEAD', 'OPTIONS']
      const isAppWide = ({ method, path }: { method: string; path: string }): boolean =>
        method === 'ALL' && path === '/*'
      // A catch-all handler (app.all('*')) looks the same in the table as middleware, which the
      // probe skips. The count is the Host check, the body limit, CORS and the token guard.
      expect(app.routes.filter(isAppWide), 'app-wide entries in the route table').toHaveLength(4)
      // Hono lists each validator and handler of a route as its own entry, hence the Set.
      const writeRoutes = new Set(
        app.routes
          .filter((route) => !isAppWide(route))
          .filter(({ method }) => !readMethods.includes(method))
          .map(({ method, path }) => `${method === 'ALL' ? 'PUT' : method} ${path}`)
      )
      expect(writeRoutes.size, 'write routes found in the route table').toBeGreaterThan(0)

      const answers: Record<string, number> = {}
      for (const route of writeRoutes) {
        const [method, path] = route.split(' ')
        const res = await app.request(path.replace(/:[^/]+/g, 'probe'), {
          method,
          headers: { Host: '127.0.0.1' }
        })
        answers[route] = res.status
      }
      // The three that hand out a token cannot ask for one, and refuse this caller themselves.
      const pairingRoutes = Object.values(PAIRING_ROUTES).map((path) => `POST ${path}`)
      expect([...writeRoutes]).toEqual(expect.arrayContaining(pairingRoutes))
      expect(answers).toEqual(
        Object.fromEntries(
          [...writeRoutes].map((route) => [route, pairingRoutes.includes(route) ? 403 : 401])
        )
      )
    })

    it('answers 401 to a read without a token, but for the status check', async () => {
      const answers: Record<string, number> = {}
      for (const path of ['/api/status', '/api/cases', '/api/selectors/active']) {
        for (const method of ['GET', 'HEAD']) {
          answers[`${method} ${path}`] = (await fetch(`${baseUrl}${path}`, { method })).status
        }
      }
      expect(answers).toEqual({
        'GET /api/status': 200,
        'HEAD /api/status': 200,
        'GET /api/cases': 401,
        'HEAD /api/cases': 401,
        'GET /api/selectors/active': 401,
        'HEAD /api/selectors/active': 401
      })
    })
  })

  describe('the Companion (#2379, #930)', () => {
    const posted =
      <A>(path: string, headers: Record<string, string> = { Origin: COMPANION_ORIGIN }) =>
      async (body: unknown): Promise<A | null> => {
        const res = await fetch(`${baseUrl}${path}`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', ...headers },
          body: JSON.stringify(body)
        })
        if (res.status !== 403) expect(res.status).toBe(200)
        return res.ok ? ((await res.json()) as A) : null
      }
    const overHttp: AppSide = {
      start: posted(PAIRING_ROUTES.start),
      finish: posted(PAIRING_ROUTES.finish),
      openSession: posted(PAIRING_ROUTES.session)
    }

    async function pairedToken(): Promise<string> {
      const code = pairing.showCode().code?.digits ?? ''
      const companion = await pairCompanion(overHttp, code)
      const token = companion && (await openCompanionSession(overHttp, companion))
      if (!token) throw new Error('The server refused the pairing')
      return token
    }

    it('pairs with the code on show, then reads and writes with its own token', async () => {
      const token = await pairedToken()
      const { id } = createCase({ name: 'Operation Nightjar' })
      const headers = { 'X-Birdbrain-Token': token }

      const activated = await fetch(`${baseUrl}/api/cases/${id}/activate`, {
        method: 'POST',
        headers: { ...headers, Origin: COMPANION_ORIGIN }
      })
      expect(activated.status).toBe(200)
      const status = await readJson(await fetch(`${baseUrl}/api/status`, { headers }))
      expect(status).toMatchObject({
        paired: true,
        activeCase: { name: 'Operation Nightjar' },
        operatorNameSaved: true
      })
    })

    it('loses its reads and writes when its pairing is removed', async () => {
      const headers = { 'X-Birdbrain-Token': await pairedToken() }
      pairing.remove(pairing.state().pairings[0].id)

      const status = await readJson(await fetch(`${baseUrl}/api/status`, { headers }))
      expect(status.paired).toBe(false)
      const start = await fetch(`${baseUrl}/api/session/start`, { method: 'POST', headers })
      expect(start.status).toBe(401)
    })

    // #631: the status check carries the extension's version, so the app can flag a stale copy
    // when it connects. One that sends none, or an empty one, is passed on as reporting none. The
    // check has no Origin header, as Chrome sends it.
    it.each([
      ['?extensionVersion=1.0.1-beta.20', '1.0.1-beta.20'],
      ['?includeCases=0&extensionVersion=1.0.1', '1.0.1'],
      ['', null],
      ['?extensionVersion=', null]
    ])('counts as connected on GET /api/status%s, with version %s', async (query, version) => {
      const headers = { 'X-Birdbrain-Token': await pairedToken() }
      const touch = vi.spyOn(sessionService, 'touchExtension')
      await fetch(`${baseUrl}/api/status${query}`, { headers })
      expect(touch).toHaveBeenCalledExactlyOnceWith(version)
      expect(sessionService.snapshot().extensionLastSeen).toBeGreaterThan(0)
    })

    // One answer for every refusal, so it does not tell a caller which check failed.
    it('refuses pairing with one and the same answer', async () => {
      const ask = async (path: string, body: string, headers: Record<string, string> = {}) => {
        const res = await fetch(`${baseUrl}${path}`, {
          method: 'POST',
          headers: { Origin: COMPANION_ORIGIN, 'Content-Type': 'application/json', ...headers },
          body
        })
        return { status: res.status, body: await res.json() }
      }
      const session = JSON.stringify({
        protocol: 1,
        pairingId: 'none',
        nonce: 'AA==',
        proof: 'AA=='
      })
      const start = JSON.stringify({ publicKey: 'AA==', nonce: 'AA==' })
      const finish = JSON.stringify({ exchangeId: 'none', browser: 'Chrome', proof: 'AA==' })

      const noCode = await ask(PAIRING_ROUTES.start, start)
      pairing.showCode()
      const answers = [
        noCode,
        await ask(PAIRING_ROUTES.start, start),
        await ask(PAIRING_ROUTES.finish, finish),
        await ask(PAIRING_ROUTES.session, session),
        await ask(PAIRING_ROUTES.session, '{"protocol":1}'),
        await ask(PAIRING_ROUTES.start, ''),
        await ask(PAIRING_ROUTES.start, 'null'),
        await ask(PAIRING_ROUTES.start, '{}')
      ]
      expect(answers).toEqual(
        Array(answers.length).fill({ status: 403, body: { error: 'Pairing refused' } })
      )
    })

    // D4: the version is read first, so a message of another shape gets this answer too.
    it.each(['', 'null', '{}', '{"protocol":2,"pairing":"other shape"}'])(
      'gives a Companion of another version no session and no relay: %j',
      async (body) => {
        for (const path of [PAIRING_ROUTES.session, RELAY_ROUTES.open]) {
          const res = await serverPost(path, { headers: { Origin: COMPANION_ORIGIN }, body })
          expect(res.status, path).toBe(409)
          expect(await res.json()).toEqual({
            error: "The Companion's version does not match Birdbrain",
            protocol: 1
          })
        }
      }
    )

    describe('the relay', () => {
      const relayWith = (token: string): AppRelay => {
        const post = (path: string) => async (body: string, proof: string) => {
          const res = await fetch(`${baseUrl}${path}`, {
            method: 'POST',
            headers: {
              Origin: COMPANION_ORIGIN,
              'X-Birdbrain-Token': token,
              [RELAY_PROOF_HEADER]: proof
            },
            body
          })
          if (!res.ok) return null
          expect(res.headers.get('Access-Control-Expose-Headers')).toContain(RELAY_PROOF_HEADER)
          return { text: await res.text(), proof: res.headers.get(RELAY_PROOF_HEADER) ?? '' }
        }
        return {
          open: post(RELAY_ROUTES.open),
          step: post(RELAY_ROUTES.step),
          close: post(RELAY_ROUTES.close)
        }
      }

      async function paired() {
        const companion = await pairCompanion(overHttp, pairing.showCode().code?.digits ?? '')
        const token = companion && (await openCompanionSession(overHttp, companion))
        if (!companion || !token) throw new Error('The server refused the pairing')
        return { companion, app: relayWith(token) }
      }

      it('reads a tab over HTTP and stores nothing', async () => {
        const { id } = createCase({ name: 'Operation Nightjar' })
        sessionService.activateCase(id)
        const files = () => readdirSync(tempDir, { recursive: true }).sort()
        const before = files()
        const head = getManifestHead(id)
        const { companion, app } = await paired()

        const opened = await openRelay(app, companion)
        const entry = { url: 'https://example.test/', title: 'Example' }
        const result = { currentIndex: 0, entries: [entry] }
        expect(
          await stepRelay(app, companion, 1, opened?.relayId ?? '', [{ id: 1, result }])
        ).toEqual({ outcome: entry })

        expect(listCaptures(id)).toEqual([])
        expect(getManifestHead(id)).toEqual(head)
        expect(files()).toEqual(before)
        expect(sessionService.snapshot().captureCount).toBe(0)
      })

      it('needs a token as well as a proof, and stops when the pairing is removed', async () => {
        const { companion, app } = await paired()
        expect(await openRelay(relayWith('not-a-token'), companion)).toBeNull()
        const opened = await openRelay(app, companion)
        pairing.remove(companion.pairingId)
        expect(await stepRelay(app, companion, 1, opened?.relayId ?? '', [])).toBeNull()
        expect(await openRelay(relayWith(TEST_TOKEN), companion)).toBeNull()
      })
    })

    it('starts no pairing for a caller that does not name the pinned extension', async () => {
      const code = pairing.showCode().code?.digits ?? ''
      const callers: Record<string, string>[] = [
        {},
        { Origin: 'http://localhost:5173' },
        { Origin: 'null' }
      ]
      for (const headers of callers) {
        const app = { ...overHttp, start: posted<never>(PAIRING_ROUTES.start, headers) }
        await expect(pairCompanion(app, code)).rejects.toThrow('refused to start')
      }
      expect(await pairCompanion(overHttp, code)).not.toBeNull()
    })

    it('refuses a pairing message over 4 KB', async () => {
      const res = await fetch(`${baseUrl}${PAIRING_ROUTES.start}`, {
        method: 'POST',
        headers: { Origin: COMPANION_ORIGIN },
        body: 'x'.repeat(4097)
      })
      expect(res.status).toBe(413)
    })

    it('answers 500 when the pairing could not be saved, and logs it', async () => {
      const logged = vi.spyOn(logger, 'error')
      const finish = vi.fn().mockRejectedValue(new Error('disk full'))
      const selectorLifecycle = createSelectorLifecycle({ emitRematched: () => {} })
      const app = createApp({
        selectorLifecycle,
        captureLifecycle: createCaptureLifecycle({ selectorLifecycle, sessionService }),
        pairing: { ...pairing, finish }
      })
      const res = await app.request(PAIRING_ROUTES.finish, {
        method: 'POST',
        headers: { Host: '127.0.0.1', Origin: COMPANION_ORIGIN },
        body: JSON.stringify({ exchangeId: 'one', browser: 'Chrome', proof: 'AA==' })
      })
      expect(res.status).toBe(500)
      expect(logged.mock.calls.map(([, code]) => code)).toEqual(['companionPairing.request_failed'])
    })

    it('turns away any other extension, whatever it asks and whatever token it holds', async () => {
      const other = 'chrome-extension://abcdefghijklmnopabcdefghijklmnop'
      const headers = { Origin: other, 'X-Birdbrain-Token': TEST_TOKEN }
      for (const [method, path] of [
        ['GET', '/api/status'],
        ['POST', '/api/session/stop'],
        ['POST', PAIRING_ROUTES.start],
        ['OPTIONS', '/api/captures']
      ]) {
        const res = await fetch(`${baseUrl}${path}`, { method, headers })
        expect(res.status, `${method} ${path}`).toBe(403)
        expect(res.headers.get('Access-Control-Allow-Origin')).toBeNull()
      }
    })

    it('answers the pinned extension’s preflight', async () => {
      const preflight = await fetch(`${baseUrl}/api/captures`, {
        method: 'OPTIONS',
        headers: {
          Origin: COMPANION_ORIGIN,
          'Access-Control-Request-Method': 'POST',
          'Access-Control-Request-Headers': 'X-Birdbrain-Token'
        }
      })
      expect(preflight.status).toBe(204)
      expect(preflight.headers.get('Access-Control-Allow-Origin')).toBe(COMPANION_ORIGIN)
      expect(preflight.headers.get('Access-Control-Allow-Headers')).toContain('X-Birdbrain-Token')
    })
  })

  // The extension the app puts in a browser it launched (#2951). It takes no Capture itself, and
  // hears of no Case but the Active Case.
  describe('the extension in a launched browser', () => {
    const PAGE_URL = 'https://example.com/page'
    const overHttp = {
      openSession: async (body: unknown) => {
        const res = await fetch(`${baseUrl}${PAIRING_ROUTES.session}`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Origin: COMPANION_ORIGIN },
          body: JSON.stringify(body)
        })
        return res.ok ? ((await res.json()) as SessionOpenAnswer) : null
      }
    }

    async function launched() {
      const handle = pairing.openLaunched()
      const token = await openCompanionSession(overHttp, handle.pairing)
      if (!token) throw new Error('The server refused the session')
      const headers = { 'X-Birdbrain-Token': token, Origin: COMPANION_ORIGIN }
      const send = (method: string, path: string, body?: unknown): Promise<Response> =>
        fetch(`${baseUrl}${path}`, {
          method,
          headers: { ...headers, ...(body ? { 'Content-Type': 'application/json' } : {}) },
          ...(body ? { body: JSON.stringify(body) } : {})
        })
      const attach = (path: string, fields: Record<string, string>): Promise<Response> => {
        const form = new FormData()
        for (const [key, value] of Object.entries(fields)) form.append(key, value)
        form.append('mhtml', new Blob(['<html>theirs</html>']), 'page.mhtml')
        return fetch(`${baseUrl}${path}`, { method: 'POST', headers, body: form })
      }
      return { handle, send, attach }
    }

    function twoCases() {
      const active = createCase({ name: 'Operation Nightjar' })
      const other = createCase({ name: 'Operation Wren' })
      sessionService.activateCase(active.id)
      return { active, other }
    }

    it('may ask for these routes and no other', async () => {
      const { send } = await launched()
      const { routes } = createApp({
        selectorLifecycle: createSelectorLifecycle({ emitRematched: () => {} }),
        captureLifecycle
      })
      const open = new Set<string>()
      for (const { method, path } of routes) {
        // Pairing needs no token, so what a token may ask does not apply to it.
        if (method === 'ALL' || Object.values<string>(PAIRING_ROUTES).includes(path)) continue
        const res = await send(method, path.replace(/:\w+/g, 'any'))
        const refused =
          res.status === 403 &&
          (await readJson(res)).error === 'Not available in a browser Birdbrain launched'
        if (!refused) open.add(`${method} ${path}`)
      }
      expect([...open].sort()).toEqual([
        'GET /api/cases',
        'GET /api/selectors/active',
        'GET /api/status',
        'POST /api/captures/card',
        'POST /api/captures/card/tag',
        'POST /api/captures/lookup',
        'POST /api/launched-browser/capture',
        'POST /api/notes',
        'POST /api/selectors',
        'POST /api/session/stop',
        'POST /api/tags/apply',
        'POST /api/vpn-warning/check'
      ])
    })

    it('reads the Active Case alone, and does not count as the browser the Operator paired', async () => {
      const { active } = twoCases()
      const { send, handle } = await launched()
      const touch = vi.spyOn(sessionService, 'touchExtension')
      expect(await readJson(await send('GET', '/api/status'))).toMatchObject({
        paired: true,
        launchedBrowser: true,
        activeCase: { id: active.id },
        cases: [{ id: active.id }]
      })
      expect(await readJson(await send('GET', '/api/cases'))).toEqual([
        expect.objectContaining({ id: active.id })
      ])
      expect(touch).not.toHaveBeenCalled()
      expect(await readJson(await serverGet('/api/cases'))).toHaveLength(2)
      expect(await readJson(await serverGet('/api/status'))).not.toHaveProperty('launchedBrowser')

      handle.end()
      expect((await send('GET', '/api/cases')).status).toBe(401)
    })

    it('writes to the Active Case and to no other', async () => {
      const { active, other } = twoCases()
      const { send } = await launched()
      const create = (caseId: string) =>
        send('POST', '/api/selectors', { caseId, pattern: 'evil@example.com' })
      expect((await create(active.id)).status).toBe(200)
      expect(listSelectors(active.id)).toHaveLength(1)

      const refused = await create(other.id)
      expect(refused.status).toBe(400)
      expect((await readJson(refused)).error).toBe(
        'This is no longer the Active Case in Birdbrain.'
      )
      expect(listSelectors(other.id)).toHaveLength(0)
      expect(
        (await send('POST', '/api/captures/lookup', { caseId: other.id, url: PAGE_URL })).status
      ).toBe(400)
    })

    it('attaches to a Capture the app holds, and never stores the one it sends', async () => {
      const { active } = twoCases()
      const { attach } = await launched()
      const tag = { caseId: active.id, url: PAGE_URL, tagName: 'Evidence' }
      const note = { caseId: active.id, url: PAGE_URL, noteTitle: 'Quote', noteText: 'words' }
      expect((await attach('/api/tags/apply', tag)).status).toBe(422)
      expect((await attach('/api/notes', note)).status).toBe(422)
      expect(listCaptures(active.id)).toEqual([])

      const { captureId } = await readJson(
        await postCapture({ source: 'manual', caseId: active.id, url: PAGE_URL })
      )
      expect(await readJson(await attach('/api/tags/apply', tag))).toMatchObject({
        captureId,
        captured: false
      })
      expect(await readJson(await attach('/api/notes', note))).toMatchObject({ captureId })
      expect(listCaptures(active.id)).toHaveLength(1)
    })

    describe('asking the app for a Capture', () => {
      let ask: LaunchedCaptureRequest
      const at = { targetId: 'TAB' }

      beforeEach(() => {
        captureLaunched.mockReset()
        ask = { caseId: twoCases().active.id, targetId: 'TAB', scrollToLoad: true }
      })

      it('answers with the Capture that was stored', async () => {
        const { send } = await launched()
        const { captureId } = await readJson(
          await postCapture({
            source: 'manual',
            caseId: ask.caseId,
            url: PAGE_URL,
            title: 'Example'
          })
        )
        captureLaunched.mockResolvedValue({ state: 'captured', ...at, captureId, citation: 'N-1' })
        const res = await send('POST', LAUNCHED_CAPTURE_ROUTE, ask)
        expect(res.status).toBe(200)
        expect(await res.json()).toEqual({ captureId, url: PAGE_URL, title: 'Example' })
        expect(captureLaunched).toHaveBeenCalledExactlyOnceWith('TAB', { scrollToLoad: true })
      })

      // The page can read what the extension shows on it, so neither the Operator's rule nor a
      // failure's own text goes out.
      it.each([
        [
          { state: 'refused', ...at, message: 'Ignored by your rule a.test', unshown: 'rule' },
          403,
          'Ignored by one of your rules'
        ],
        [{ state: 'refused', ...at, message: 'Not visible.' }, 409, 'Not visible.'],
        [
          {
            state: 'refused',
            ...at,
            message: 'Could not be stored: ENOSPC: /home/op/captures',
            unshown: 'error'
          },
          500,
          'The Capture failed. Birdbrain says why.'
        ],
        [
          { state: 'failed', ...at, message: 'ENOSPC: /home/op/captures' },
          500,
          'The Capture failed. Birdbrain says why.'
        ],
        [
          { state: 'captured', ...at, captureId: 'gone', citation: 'N-1' },
          409,
          'The Capture was deleted.'
        ]
      ] as const)('answers %o with %i', async (outcome, status, error) => {
        const { send } = await launched()
        captureLaunched.mockResolvedValue(outcome)
        const res = await send('POST', LAUNCHED_CAPTURE_ROUTE, ask)
        expect(res.status).toBe(status)
        expect(await res.json()).toEqual({ error })
      })

      it('is refused to every other caller', async () => {
        const res = await serverPost(LAUNCHED_CAPTURE_ROUTE, {
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(ask)
        })
        expect(res.status).toBe(403)
        expect(captureLaunched).not.toHaveBeenCalled()
      })
    })
  })

  describe('extension write endpoints (#392)', () => {
    const PAGE_URL = 'https://example.com/page'

    function activateCase(id: string): Promise<Response> {
      return serverPost(`/api/cases/${id}/activate`)
    }

    function postAttach(
      path: string,
      fields: Record<string, string>,
      mhtmlContent?: string,
      screenshot?: Blob
    ): Promise<Response> {
      const form = new FormData()
      for (const [k, v] of Object.entries(fields)) form.append(k, v)
      if (mhtmlContent !== undefined) {
        form.append('mhtml', new Blob([mhtmlContent], { type: 'multipart/related' }), 'page.mhtml')
      }
      if (screenshot !== undefined) {
        form.append('screenshot', screenshot, 'screenshot.png')
      }
      return fetch(`${baseUrl}${path}`, {
        method: 'POST',
        body: form,
        headers: { 'X-Birdbrain-Token': TEST_TOKEN }
      })
    }

    function postLookup(body: unknown): Promise<Response> {
      return serverPost('/api/captures/lookup', {
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body)
      })
    }

    // The token guard covers every method except GET, HEAD and OPTIONS, and Hono
    // runs middleware only for routes registered after it. This pins that these
    // routes inherit the guard (R23), for a missing token and a wrong one. The
    // route-table test above covers every write route, for a missing token.
    it('answers 401 on every new route without a valid token', async () => {
      for (const path of ['/api/captures/lookup', '/api/tags/apply', '/api/notes']) {
        const missing = await fetch(`${baseUrl}${path}`, { method: 'POST' })
        expect(missing.status).toBe(401)
        const wrong = await fetch(`${baseUrl}${path}`, {
          method: 'POST',
          headers: { 'X-Birdbrain-Token': 'not-the-right-token' }
        })
        expect(wrong.status).toBe(401)
      }
    })

    describe('POST /api/captures/lookup', () => {
      it('returns 404 for an unknown case', async () => {
        const res = await postLookup({ caseId: 'nope', url: PAGE_URL })
        expect(res.status).toBe(404)
      })

      it('rejects a non-http(s) url', async () => {
        const testCase = createCase({ name: 'Lookup Case' })
        const res = await postLookup({ caseId: testCase.id, url: 'ftp://example.com/x' })
        expect(res.status).toBe(400)
        expect((await readJson(res)).error).toContain('url')
      })

      it('reports found=false when the case holds no capture of the URL', async () => {
        const testCase = createCase({ name: 'Lookup Case' })
        const res = await postLookup({ caseId: testCase.id, url: PAGE_URL })
        const data = await readJson(res)
        expect(res.status).toBe(200)
        expect(data.found).toBe(false)
        expect(data.capture).toBeNull()
        expect(data.canonicalUrl).toBe(PAGE_URL)
      })

      it('finds a capture across fragment and trailing-slash differences', async () => {
        const testCase = createCase({ name: 'Lookup Case' })
        const stored = await readJson(
          await postCapture({ source: 'manual', caseId: testCase.id, url: `${PAGE_URL}/` })
        )
        const res = await postLookup({ caseId: testCase.id, url: `${PAGE_URL}#section` })
        const data = await readJson(res)
        expect(data.found).toBe(true)
        expect(data.capture.id).toBe(stored.captureId)
        expect(data.canonicalUrl).toBe(PAGE_URL)
      })
    })

    describe('POST /api/tags/apply', () => {
      it('attaches to the existing capture without ingesting again', async () => {
        const testCase = createCase({ name: 'Tag Case' })
        await activateCase(testCase.id)
        const stored = await readJson(
          await postCapture({ source: 'manual', caseId: testCase.id, url: `${PAGE_URL}/` })
        )
        const res = await postAttach('/api/tags/apply', {
          caseId: testCase.id,
          url: `${PAGE_URL}#section`,
          tagName: 'Evidence'
        })
        const data = await readJson(res)
        expect(res.status).toBe(200)
        expect(data.status).toBe('ok')
        expect(data.captured).toBe(false)
        expect(data.captureId).toBe(stored.captureId)
        expect(getTagsForCapture(stored.captureId).map((t) => t.name)).toEqual(['Evidence'])
        expect(listCaptures(testCase.id)).toHaveLength(1)
      })

      it('prefers the exactly-named tag when case variants coexist', async () => {
        const testCase = createCase({ name: 'Tag Case' })
        await activateCase(testCase.id)
        // `tags.name` is case-sensitive and the IPC path permits both, so the
        // insensitive lookup alone could attach either identity (#835 review).
        const lower = createTag({ name: 'evidence' })
        const upper = createTag({ name: 'Evidence' })
        const stored = await readJson(
          await postCapture({ source: 'manual', caseId: testCase.id, url: PAGE_URL })
        )
        const res = await postAttach('/api/tags/apply', {
          caseId: testCase.id,
          url: PAGE_URL,
          tagName: 'Evidence'
        })
        const data = await readJson(res)
        expect(data.tag.id).toBe(upper.id)
        expect(data.tag.name).toBe('Evidence')
        expect(getTagsForCapture(stored.captureId).map((t) => t.id)).toEqual([upper.id])
        expect(listTags()).toHaveLength(2)
        expect(lower.id).not.toBe(upper.id)
      })

      it('reports the screenshot outcome on both attach paths', async () => {
        const testCase = createCase({ name: 'Shot Case' })
        await activateCase(testCase.id)
        // Auto-capture carrying an oversized screenshot: stored, but the
        // caller is told the artifact was dropped rather than getting an
        // unqualified success (#835 review).
        const oversized = new Blob([new Uint8Array(MAX_SCREENSHOT_SIZE + 1)], { type: 'image/png' })
        const dropped = await readJson(
          await postAttach(
            '/api/tags/apply',
            { caseId: testCase.id, url: PAGE_URL, tagName: 'Evidence' },
            '<html>page</html>',
            oversized
          )
        )
        expect(dropped.captured).toBe(true)
        expect(dropped.screenshotStatus).toBe('dropped')
        expect(dropped.screenshotWarning).toBe(
          'Screenshot not stored: 100.0 MB is over the 100 MB limit'
        )

        // Attaching to that existing capture acquires nothing at all.
        const note = await readJson(
          await postAttach('/api/notes', {
            caseId: testCase.id,
            url: PAGE_URL,
            noteTitle: 'Note',
            noteText: 'attached'
          })
        )
        expect(note.captured).toBe(false)
        expect(note.screenshotStatus).toBe('none')
        expect(note.screenshotWarning).toBeUndefined()
      })

      it('reuses an existing tag by case-insensitive name', async () => {
        const testCase = createCase({ name: 'Tag Case' })
        await activateCase(testCase.id)
        const existing = createTag({ name: 'Evidence' })
        const stored = await readJson(
          await postCapture({ source: 'manual', caseId: testCase.id, url: PAGE_URL })
        )
        const res = await postAttach('/api/tags/apply', {
          caseId: testCase.id,
          url: PAGE_URL,
          tagName: 'evidence'
        })
        const data = await readJson(res)
        expect(data.tag.id).toBe(existing.id)
        expect(data.tag.name).toBe('Evidence')
        expect(listTags()).toHaveLength(1)
        expect(getTagsForCapture(stored.captureId)).toHaveLength(1)
      })

      it('auto-captures the supplied payload first when no capture exists', async () => {
        const testCase = createCase({ name: 'Tag Case' })
        await activateCase(testCase.id)
        const res = await postAttach(
          '/api/tags/apply',
          { caseId: testCase.id, url: PAGE_URL, tagName: 'Evidence', title: 'Example Page' },
          '<html>tagged page</html>'
        )
        const data = await readJson(res)
        expect(res.status).toBe(200)
        expect(data.captured).toBe(true)
        const captures = listCaptures(testCase.id)
        expect(captures).toHaveLength(1)
        expect(captures[0].id).toBe(data.captureId)
        expect(captures[0].url).toBe(PAGE_URL)
        // Operator-witnessed, honestly (R2): the row defaults to 'extension'.
        expect(captures[0].method).toBe('extension')
        expect(getTagsForCapture(data.captureId).map((t) => t.name)).toEqual(['Evidence'])
      })

      it('says on the 500 whether the failed apply had freshly ingested the capture', async () => {
        const testCase = createCase({ name: 'Tag Case' })
        await activateCase(testCase.id)
        // The 500 names real evidence either way; `captured` is what lets the
        // extension distinguish "captured just now" from a capture the case
        // already held (#961 review).
        const spy = vi.spyOn(tagRepo, 'addTagToCapture').mockImplementation(() => {
          throw new Error('tag apply exploded')
        })
        try {
          const res = await postAttach(
            '/api/tags/apply',
            { caseId: testCase.id, url: PAGE_URL, tagName: 'Evidence' },
            '<html>tagged page</html>'
          )
          expect(res.status).toBe(500)
          const data = await readJson(res)
          expect(data.error).toBe('Failed to apply tag')
          expect(data.captured).toBe(true)
          const captures = listCaptures(testCase.id)
          expect(captures).toHaveLength(1)
          expect(data.captureId).toBe(captures[0].id)
        } finally {
          spy.mockRestore()
        }
      })

      it('refuses without a payload when no capture exists, leaving no orphan', async () => {
        const testCase = createCase({ name: 'Tag Case' })
        await activateCase(testCase.id)
        const res = await postAttach('/api/tags/apply', {
          caseId: testCase.id,
          url: PAGE_URL,
          tagName: 'Evidence'
        })
        expect(res.status).toBe(422)
        expect(listTags()).toHaveLength(0)
        expect(listCaptures(testCase.id)).toHaveLength(0)
      })

      it('saves a size-conformant screenshot with the auto-capture', async () => {
        const testCase = createCase({ name: 'Tag Case' })
        await activateCase(testCase.id)
        const res = await postAttach(
          '/api/tags/apply',
          { caseId: testCase.id, url: PAGE_URL, tagName: 'Evidence' },
          '<html>page</html>',
          new Blob([new Uint8Array(64)], { type: 'image/png' })
        )
        expect(res.status).toBe(200)
        const captures = listCaptures(testCase.id)
        expect(captures).toHaveLength(1)
        expect(captures[0].screenshotPath).toBeTruthy()
      })

      it('drops an oversized screenshot but keeps the auto-capture', async () => {
        const testCase = createCase({ name: 'Tag Case' })
        await activateCase(testCase.id)
        const res = await postAttach(
          '/api/tags/apply',
          { caseId: testCase.id, url: PAGE_URL, tagName: 'Evidence' },
          '<html>page</html>',
          new Blob([new Uint8Array(MAX_SCREENSHOT_SIZE + 1)], { type: 'image/png' })
        )
        expect(res.status).toBe(200)
        const captures = listCaptures(testCase.id)
        expect(captures).toHaveLength(1)
        expect(captures[0].screenshotPath).toBeFalsy()
      })

      it('resolves several captures of one URL to the one the app received last', async () => {
        const testCase = createCase({ name: 'Tag Case' })
        await activateCase(testCase.id)
        const postAt = async (now: string, url: string, timestamp: string): Promise<JsonBody> => {
          // Only Date is faked: the server and the ingest run on real timers.
          vi.useFakeTimers({ toFake: ['Date'], now: new Date(now) })
          try {
            return await readJson(
              await postCapture({ source: 'manual', caseId: testCase.id, url, timestamp })
            )
          } finally {
            vi.useRealTimers()
          }
        }
        // The times the requests send say the opposite, and decide nothing (#931).
        const [january, february] = ['2026-01-01T00:00:00.000Z', '2026-02-01T00:00:00.000Z']
        await postAt(january, PAGE_URL, february)
        const newer = await postAt(february, `${PAGE_URL}/`, january)
        const res = await postAttach('/api/tags/apply', {
          caseId: testCase.id,
          url: PAGE_URL,
          tagName: 'Evidence'
        })
        const data = await readJson(res)
        expect(data.captureId).toBe(newer.captureId)
        expect(getTagsForCapture(newer.captureId)).toHaveLength(1)
      })

      it('refuses an auto-capture of an excluded URL (#400)', async () => {
        updateSettings({ ignoredUrlPatterns: ['blocked-site.com'] })
        const testCase = createCase({ name: 'Tag Case' })
        await activateCase(testCase.id)
        const res = await postAttach(
          '/api/tags/apply',
          { caseId: testCase.id, url: 'https://blocked-site.com/x', tagName: 'Evidence' },
          '<html>blocked</html>'
        )
        expect(res.status).toBe(403)
        expect((await readJson(res)).error).toBe('Ignored by your rule blocked-site.com')
        expect(listCaptures(testCase.id)).toHaveLength(0)
        expect(listTags()).toHaveLength(0)
      })

      it('requires an operator name before an auto-capture, leaving no orphan', async () => {
        updateSettings({ operatorName: '' })
        const testCase = createCase({ name: 'Tag Case' })
        await activateCase(testCase.id)
        const res = await postAttach(
          '/api/tags/apply',
          { caseId: testCase.id, url: PAGE_URL, tagName: 'Evidence' },
          '<html>page</html>'
        )
        expect(res.status).toBe(400)
        expect(listCaptures(testCase.id)).toHaveLength(0)
        expect(listTags()).toHaveLength(0)
      })

      it('requires an active case, and the matching one', async () => {
        const testCase = createCase({ name: 'Tag Case' })
        const noActive = await postAttach('/api/tags/apply', {
          caseId: testCase.id,
          url: PAGE_URL,
          tagName: 'Evidence'
        })
        expect(noActive.status).toBe(400)
        expect((await readJson(noActive)).error).toBe('No Active Case')

        const other = createCase({ name: 'Other Case' })
        await activateCase(other.id)
        const mismatch = await postAttach('/api/tags/apply', {
          caseId: testCase.id,
          url: PAGE_URL,
          tagName: 'Evidence'
        })
        expect(mismatch.status).toBe(400)
        expect((await readJson(mismatch)).error).toBe(
          'This is no longer the Active Case in Birdbrain.'
        )
      })

      it('rejects a missing tagName with a field-specific error', async () => {
        const testCase = createCase({ name: 'Tag Case' })
        await activateCase(testCase.id)
        const res = await postAttach('/api/tags/apply', { caseId: testCase.id, url: PAGE_URL })
        expect(res.status).toBe(400)
        expect((await readJson(res)).error).toBe('Missing or empty required field: tagName')
      })

      it('reports a failed ingest and attaches nothing', async () => {
        const testCase = createCase({ name: 'Fail Case' })
        await activateCase(testCase.id)
        // Rebind the server to a lifecycle whose ingest throws — the injection
        // seam the server already exposes for exactly this kind of test.
        await stopCaptureServer()
        const selectorLifecycle = createSelectorLifecycle({ emitRematched: () => {} })
        const realLifecycle = createCaptureLifecycle({ selectorLifecycle, sessionService })
        const failingLifecycle = {
          ...realLifecycle,
          admit: async (): ReturnType<typeof realLifecycle.admit> => ({
            ok: false,
            refusal: { kind: 'failed', error: new Error('ingest exploded') }
          })
        }
        await startCaptureServer(
          {
            selectorLifecycle,
            captureLifecycle: failingLifecycle,
            token: TEST_TOKEN,
            sessionService
          },
          0
        )
        baseUrl = `http://127.0.0.1:${getCaptureServerPort()}`
        const res = await postAttach(
          '/api/tags/apply',
          { caseId: testCase.id, url: PAGE_URL, tagName: 'Evidence' },
          '<html>page</html>'
        )
        expect(res.status).toBe(500)
        expect((await readJson(res)).error).toBe('Failed to capture page; nothing was attached')
        expect(listCaptures(testCase.id)).toHaveLength(0)
        expect(listTags()).toHaveLength(0)
      })
    })

    describe('concurrent attach requests (#835 review)', () => {
      it('serializes same-URL requests so a race never ingests twice', async () => {
        const testCase = createCase({ name: 'Race Case' })
        await activateCase(testCase.id)
        // Rebind the server to a lifecycle whose ingest blocks on a gate, so
        // the first request is provably inside ingest — past its candidate
        // lookup — while the second arrives. Unserialized, the second passes
        // its own lookup too and ingest runs twice.
        await stopCaptureServer()
        const selectorLifecycle = createSelectorLifecycle({ emitRematched: () => {} })
        const realLifecycle = createCaptureLifecycle({ selectorLifecycle, sessionService })
        let release!: () => void
        const gate = new Promise<void>((resolve) => {
          release = resolve
        })
        let ingestEntries = 0
        const gatedLifecycle = {
          ...realLifecycle,
          admit: async (args: Parameters<typeof realLifecycle.admit>[0]) => {
            ingestEntries++
            await gate
            return realLifecycle.admit(args)
          }
        }
        await startCaptureServer(
          {
            selectorLifecycle,
            captureLifecycle: gatedLifecycle,
            token: TEST_TOKEN,
            sessionService
          },
          0
        )
        baseUrl = `http://127.0.0.1:${getCaptureServerPort()}`

        const first = postAttach(
          '/api/tags/apply',
          { caseId: testCase.id, url: PAGE_URL, tagName: 'Evidence' },
          '<html>tagged page</html>'
        )
        await vi.waitFor(() => expect(ingestEntries).toBe(1))
        const second = postAttach(
          '/api/notes',
          { caseId: testCase.id, url: PAGE_URL, noteTitle: 'Note', noteText: 'seen live' },
          '<html>noted page</html>'
        )
        // Long enough for the second request to reach the server and, were
        // the chain missing, enter ingest as a second entry.
        await new Promise((resolve) => setTimeout(resolve, 150))
        release()
        const [tagRes, noteRes] = await Promise.all([first, second])
        const tagData = await readJson(tagRes)
        const noteData = await readJson(noteRes)

        expect(tagRes.status).toBe(200)
        expect(noteRes.status).toBe(200)
        expect(ingestEntries).toBe(1)
        expect(tagData.captured).toBe(true)
        expect(noteData.captured).toBe(false)
        expect(noteData.captureId).toBe(tagData.captureId)
        const captures = listCaptures(testCase.id)
        expect(captures).toHaveLength(1)
        expect(captures[0].id).toBe(tagData.captureId)
        expect(getTagsForCapture(tagData.captureId).map((t) => t.name)).toEqual(['Evidence'])
        expect(listNotes(testCase.id)).toHaveLength(1)
        expect(listNotes(testCase.id)[0].captureId).toBe(tagData.captureId)
      })
    })

    describe('POST /api/notes', () => {
      it('creates a note on the existing capture, born on the document schema', async () => {
        const testCase = createCase({ name: 'Note Case' })
        await activateCase(testCase.id)
        const stored = await readJson(
          await postCapture({ source: 'manual', caseId: testCase.id, url: `${PAGE_URL}/` })
        )
        const res = await postAttach('/api/notes', {
          caseId: testCase.id,
          url: `${PAGE_URL}#quote`,
          noteTitle: 'From the page',
          noteText: 'first line\nsecond line'
        })
        const data = await readJson(res)
        expect(res.status).toBe(200)
        expect(data.captured).toBe(false)
        expect(data.captureId).toBe(stored.captureId)
        const notes = listNotes(testCase.id)
        expect(notes).toHaveLength(1)
        expect(notes[0].id).toBe(data.note.id)
        expect(notes[0].title).toBe('From the page')
        expect(notes[0].captureId).toBe(stored.captureId)
        expect(notes[0].sourceUrl).toBe(`${PAGE_URL}#quote`)
        // Born Mention-capable (#389): body_doc holds the document and the
        // plain body is derived from it, block-per-line.
        expect(notes[0].bodyDoc).toBeDefined()
        expect(JSON.parse(notes[0].bodyDoc!).type).toBe('doc')
        expect(notes[0].body).toBe('first line\nsecond line')
      })

      it('auto-captures the supplied payload first when no capture exists', async () => {
        const testCase = createCase({ name: 'Note Case' })
        await activateCase(testCase.id)
        const res = await postAttach(
          '/api/notes',
          { caseId: testCase.id, url: PAGE_URL, noteText: 'observed content' },
          '<html>noted page</html>'
        )
        const data = await readJson(res)
        expect(res.status).toBe(200)
        expect(data.captured).toBe(true)
        const captures = listCaptures(testCase.id)
        expect(captures).toHaveLength(1)
        expect(captures[0].id).toBe(data.captureId)
        const notes = listNotes(testCase.id)
        expect(notes).toHaveLength(1)
        expect(notes[0].captureId).toBe(data.captureId)
      })

      it('marks the pre-existing capture as not captured on the 500 a failed note raises', async () => {
        const testCase = createCase({ name: 'Note Case' })
        await activateCase(testCase.id)
        const stored = await readJson(
          await postCapture({ source: 'manual', caseId: testCase.id, url: PAGE_URL })
        )
        // The resolve branch acquired nothing: the named capture is old
        // evidence, and `captured: false` is what keeps the extension from
        // reporting it as captured just now (#961 review).
        const spy = vi.spyOn(noteRepo, 'createNote').mockImplementation(() => {
          throw new Error('note create exploded')
        })
        try {
          const res = await postAttach('/api/notes', {
            caseId: testCase.id,
            url: PAGE_URL,
            noteText: 'never lands'
          })
          expect(res.status).toBe(500)
          const data = await readJson(res)
          expect(data.error).toBe('Failed to create note')
          expect(data.captured).toBe(false)
          expect(data.captureId).toBe(stored.captureId)
        } finally {
          spy.mockRestore()
        }
      })

      it('refuses without a payload when no capture exists, leaving no orphan', async () => {
        const testCase = createCase({ name: 'Note Case' })
        await activateCase(testCase.id)
        const res = await postAttach('/api/notes', {
          caseId: testCase.id,
          url: PAGE_URL,
          noteText: 'orphan-to-be'
        })
        expect(res.status).toBe(422)
        expect((await readJson(res)).error).toBe('The Capture of this page was deleted. Try again.')
        expect(listNotes(testCase.id)).toHaveLength(0)
        expect(listCaptures(testCase.id)).toHaveLength(0)
      })

      it('rejects a missing noteText with a field-specific error', async () => {
        const testCase = createCase({ name: 'Note Case' })
        await activateCase(testCase.id)
        const res = await postAttach('/api/notes', { caseId: testCase.id, url: PAGE_URL })
        expect(res.status).toBe(400)
        expect((await readJson(res)).error).toBe('Missing or empty required field: noteText')
      })
    })
  })
})

// A held port is the one startup failure an operator can cause by hand — a
// second copy of the app, or the exploratory harness against a throwaway
// profile — and before #513 it arrived as an unhandled 'error' event rather
// than a rejection boot could report.
describe('startCaptureServer bind failure', () => {
  let tempDir: string

  beforeEach(async () => {
    tempDir = mkdtempSync(join(tmpdir(), 'birdbrain-bind-test-'))
    await initDatabase(':memory:')
    initStorage(join(tempDir, 'captures'))
    initSettings(tempDir)
    resetInstallationId()
    initInstallationId(tempDir)
    sessionService = createSessionService()
  })

  afterEach(async () => {
    await stopCaptureServer()
    closeDatabase()
    rmSync(tempDir, { recursive: true, force: true })
  })

  function startOn(port: number): Promise<void> {
    const selectorLifecycle = createSelectorLifecycle({ emitRematched: () => {} })
    const captureLifecycle = createCaptureLifecycle({ selectorLifecycle })
    return startCaptureServer(
      { selectorLifecycle, captureLifecycle, token: TEST_TOKEN, sessionService },
      port
    )
  }

  // Port 0 lets the OS pick the held port, so the suite never reaches for a
  // predictable one (#948).
  async function occupy(): Promise<{ port: number; release: () => Promise<void> }> {
    const blocker = createServer()
    await new Promise<void>((resolve) => blocker.listen(0, '127.0.0.1', resolve))
    return {
      port: (blocker.address() as AddressInfo).port,
      release: () => new Promise<void>((resolve) => blocker.close(() => resolve()))
    }
  }

  it('rejects with CaptureServerBindError when the port is already held', async () => {
    const { port, release } = await occupy()
    try {
      const err = await startOn(port).catch((e: unknown) => e)
      expect(err).toBeInstanceOf(CaptureServerBindError)
      const bindError = err as CaptureServerBindError
      expect(bindError.code).toBe('EADDRINUSE')
      expect(bindError.port).toBe(port)
      expect(bindError.message).toContain(`127.0.0.1:${port}`)
      // Nothing was published, so the port lookup the app resolves its own
      // server through still says "not running" rather than naming a port the
      // other process answers on.
      expect(getCaptureServerPort()).toBeNull()
    } finally {
      await release()
    }
  })

  it('leaves the server startable on another port after a failed bind', async () => {
    const { port: held, release } = await occupy()
    try {
      await expect(startOn(held)).rejects.toBeInstanceOf(CaptureServerBindError)
    } finally {
      await release()
    }
    await startOn(0)
    // The lookup reads back the OS-assigned port the successful bind got, and
    // the status answer proves a server is serving on it.
    const port = getCaptureServerPort()
    expect(port).toBeGreaterThan(0)
    const status = await readJson(await fetch(`http://127.0.0.1:${port}/api/status`))
    expect(status.running).toBe(true)
  })

  // The durable app.startup_failed entry is all an operator sends in, and
  // sanitizeError flattens any name outside ERROR_NAMES to 'UnknownError' —
  // which would leave a bind failure indistinguishable from every other fatal
  // boot error in that log.
  it('survives log sanitizing with its own name and errno', async () => {
    const { port, release } = await occupy()
    try {
      const err = await startOn(port).catch((e: unknown) => e)
      const logged = sanitizeError(err)
      expect(logged.name).toBe('CaptureServerBindError')
      expect(logged.code).toBe('EADDRINUSE')
    } finally {
      await release()
    }
  })
})

// The VPN warning before a Capture from the popup (#2060, ADR-0032). The routes run the app's own
// VpnWarningService for the site occasion; what the popup does with the answer is pinned in
// tests/components/extension/popupVpnWarning.test.tsx.
describe('the VPN warning routes', () => {
  const NETWORK = { name: 'Example Network', routerMac: '00:00:5e:00:53:02' }
  const OTHER_NETWORK = { name: 'Harbour Wi-Fi', routerMac: '00:00:5e:00:53:03' }
  let tempDir: string
  let baseUrl: string
  let vpnWarning: VpnWarningService
  let muted: string[]
  // The network the next reading sees.
  let network: typeof NETWORK

  beforeEach(async () => {
    tempDir = mkdtempSync(join(tmpdir(), 'birdbrain-vpn-route-test-'))
    await initDatabase(':memory:')
    initStorage(join(tempDir, 'captures'))
    initSettings(tempDir)
    updateSettings({ operatorName: 'Test Operator' })
    resetInstallationId()
    initInstallationId(tempDir)
    sessionService = createSessionService()
    muted = []
    network = NETWORK
    vpnWarning = createVpnWarningService({
      detect: async () => ({ vpnSeen: false, network }),
      egressKind: () => 'direct',
      mutedNetworks: () => muted,
      muteNetwork: (hash) => {
        muted.push(hash)
      },
      unmuteNetwork: (hash) => {
        muted = muted.filter((held) => held !== hash)
      }
    })
    const selectorLifecycle = createSelectorLifecycle({ emitRematched: () => {} })
    const captureLifecycle = createCaptureLifecycle({ selectorLifecycle, sessionService })
    await startCaptureServer(
      { selectorLifecycle, captureLifecycle, token: TEST_TOKEN, sessionService, vpnWarning },
      0
    )
    baseUrl = `http://127.0.0.1:${getCaptureServerPort()}`
  })

  afterEach(async () => {
    await stopCaptureServer()
    closeDatabase()
    rmSync(tempDir, { recursive: true, force: true })
  })

  function postJson(path: string, body: unknown): Promise<Response> {
    return fetch(`${baseUrl}${path}`, {
      method: 'POST',
      headers: { 'X-Birdbrain-Token': TEST_TOKEN, 'Content-Type': 'application/json' },
      body: JSON.stringify(body)
    })
  }

  const check = async (caseId: string): Promise<JsonBody> =>
    readJson(await postJson('/api/vpn-warning/check', { caseId }))

  it('warns once per Case, recording the answer in the service the app shares', async () => {
    const { id } = createCase({ name: 'Ferry Line' })

    expect(await check(id)).toEqual({
      caseId: id,
      warn: true,
      canMute: true,
      network: networkHash(NETWORK)
    })
    const answered = await postJson('/api/vpn-warning/answer', { caseId: id, choice: 'continue' })
    expect(answered.status).toBe(200)
    expect(await readJson(answered)).toEqual({ ok: true })

    expect(await check(id)).toMatchObject({ warn: false })
    // Main hands this instance to the IPC handlers too, so the app's own warning is quiet.
    expect(await vpnWarning.check(id, 'site')).toMatchObject({ warn: false })
    // The popup answers the site warning only; a Capture Session start still warns (rule 3).
    expect(await vpnWarning.check(id, 'session')).toMatchObject({ warn: true })
    expect(muted).toEqual([])
  })

  it('stops warning on the network the warning was raised on', async () => {
    const first = createCase({ name: 'Ferry Line' })
    const second = createCase({ name: 'Harbour' })

    const { network } = await check(first.id)
    await postJson('/api/vpn-warning/answer', {
      caseId: first.id,
      choice: 'mute-network',
      network
    })

    expect(muted).toEqual([networkHash(NETWORK)])
    expect(await check(second.id)).toMatchObject({ warn: false })
  })

  // A second check for the Case, after the network changed, replaces the network the app holds
  // for its warning. The mute names the network the Operator was shown, so it mutes neither.
  it('mutes nothing when the network shown is not the one a later check holds', async () => {
    const { id } = createCase({ name: 'Ferry Line' })

    const shown = await check(id)
    network = OTHER_NETWORK
    expect(await check(id)).toMatchObject({ warn: true, network: networkHash(OTHER_NETWORK) })
    const answered = await postJson('/api/vpn-warning/answer', {
      caseId: id,
      choice: 'mute-network',
      network: shown.network
    })

    expect(answered.status).toBe(200)
    expect(muted).toEqual([])
  })

  const answer = async (body: Record<string, unknown>): Promise<JsonBody> =>
    readJson(await postJson('/api/vpn-warning/answer', body))
  const withdraw = (answerId: string): Promise<Response> =>
    postJson('/api/vpn-warning/withdraw', { answerId })

  // The popup withdraws an answer whose press sent nothing (#2428).
  it('warns again in a Case whose answer was withdrawn', async () => {
    const { id } = createCase({ name: 'Ferry Line' })
    await check(id)
    expect(await answer({ caseId: id, choice: 'continue', answerId: 'one' })).toEqual({ ok: true })
    expect(await check(id)).toMatchObject({ warn: false })

    const withdrawn = await withdraw('one')
    expect(withdrawn.status).toBe(200)
    expect(await readJson(withdrawn)).toEqual({ ok: true })
    expect(await check(id)).toMatchObject({ warn: true })
  })

  it('lifts the mute of an answer that was withdrawn', async () => {
    const { id } = createCase({ name: 'Ferry Line' })
    const { network } = await check(id)
    await answer({ caseId: id, choice: 'mute-network', network, answerId: 'one' })
    expect(muted).toEqual([networkHash(NETWORK)])

    await withdraw('one')
    expect(muted).toEqual([])
    expect(await check(id)).toMatchObject({ warn: true })
  })

  it('does not record an answer that arrives after its withdrawal', async () => {
    const { id } = createCase({ name: 'Ferry Line' })
    await check(id)
    expect((await withdraw('late')).status).toBe(200)
    expect(await answer({ caseId: id, choice: 'continue', answerId: 'late' })).toEqual({
      ok: false
    })
    expect(await check(id)).toMatchObject({ warn: true })
  })

  // An older extension sends no id.
  it('keeps an answer that carried no id when another is withdrawn', async () => {
    const { id } = createCase({ name: 'Ferry Line' })
    await check(id)
    expect(await answer({ caseId: id, choice: 'continue' })).toEqual({ ok: true })
    expect((await withdraw('other')).status).toBe(200)
    expect(await check(id)).toMatchObject({ warn: false })
  })

  it('refuses a withdrawal with no id, and needs no Case for one with an id', async () => {
    expect((await postJson('/api/vpn-warning/withdraw', {})).status).toBe(400)
    expect((await postJson('/api/vpn-warning/withdraw', { answerId: '' })).status).toBe(400)

    const { id } = createCase({ name: 'Ferry Line' })
    const { network } = await check(id)
    await answer({ caseId: id, choice: 'mute-network', network, answerId: 'one' })
    deleteCase(id)
    expect((await withdraw('one')).status).toBe(200)
    expect(muted).toEqual([])
  })

  it('answers that no warning is due inside a Capture Session recording into the Case', async () => {
    const recorded = createCase({ name: 'Ferry Line' })
    const other = createCase({ name: 'Harbour' })
    sessionService.activateCase(recorded.id)
    sessionService.start()

    expect(await check(recorded.id)).toEqual({ caseId: recorded.id, warn: false, canMute: false })
    // A session recording into another Case was not warned for this one.
    expect(await check(other.id)).toMatchObject({ warn: true })

    // Read at each check, so a session stopped after the popup opened is honoured.
    sessionService.stop()
    expect(await check(recorded.id)).toMatchObject({ warn: true })
  })

  // ADR-0032 rule 4: the warning is not evidence. A check and an answer write no Capture and no
  // Manifest Entry, and contact no site; the Capture the popup sends afterwards is the contact.
  it('leaves no Capture, no Manifest Entry and no certificate fetch', async () => {
    const { id } = createCase({ name: 'Ferry Line' })
    vi.mocked(fetchCertChain).mockClear()

    await check(id)
    await postJson('/api/vpn-warning/answer', { caseId: id, choice: 'continue' })

    expect(listCaptures(id)).toHaveLength(0)
    expect(existsSync(join(tempDir, 'captures', id, MANIFEST_FILENAME))).toBe(false)
    expect(fetchCertChain).not.toHaveBeenCalled()

    // Self-proving: the Capture sent after Continue does fetch, through the mock watched above.
    const form = new FormData()
    form.append('source', 'manual')
    form.append('caseId', id)
    form.append('url', 'https://example.com/crew')
    form.append('mhtml', new Blob(['<html>crew</html>'], { type: 'multipart/related' }), 'c.mhtml')
    const sent = await fetch(`${baseUrl}/api/captures`, {
      method: 'POST',
      body: form,
      headers: { 'X-Birdbrain-Token': TEST_TOKEN }
    })
    expect(sent.status).toBe(200)
    expect(listCaptures(id)).toHaveLength(1)
    expect(fetchCertChain).toHaveBeenCalledExactlyOnceWith('https://example.com/crew')
  })

  it('refuses an unknown Case, a malformed request and a request without the token', async () => {
    const { id } = createCase({ name: 'Ferry Line' })

    expect((await postJson('/api/vpn-warning/check', { caseId: 'missing' })).status).toBe(404)
    const unknown = { caseId: 'missing', choice: 'continue' }
    expect((await postJson('/api/vpn-warning/answer', unknown)).status).toBe(404)
    expect((await postJson('/api/vpn-warning/check', {})).status).toBe(400)
    const stop = { caseId: id, choice: 'stop' }
    expect((await postJson('/api/vpn-warning/answer', stop)).status).toBe(400)
    const anonymous = await fetch(`${baseUrl}/api/vpn-warning/check`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ caseId: id })
    })
    expect(anonymous.status).toBe(401)

    // None of the refusals reached the service.
    expect(await check(id)).toMatchObject({ warn: true })
  })
})

// `src/main/index.ts` is outside the unit runner, so its wiring is read from source. The IPC
// handlers and the capture server must share one VpnWarningService: with two, a Case answered in
// the popup would be warned again in the app this run, and the other way round (#2060).
describe('the VPN warning service at launch', () => {
  const boot = readFileSync(join(process.cwd(), 'src/main/index.ts'), 'utf-8')

  function objectArgumentOf(call: string): string {
    expect(boot.split(call)).toHaveLength(2)
    const open = boot.indexOf('{', boot.indexOf(call))
    let depth = 0
    for (let at = open; at < boot.length; at++) {
      if (boot[at] === '{') depth++
      else if (boot[at] === '}' && --depth === 0) return boot.slice(open, at + 1)
    }
    throw new Error(`no object argument after ${call}`)
  }

  it('is created once and handed to both the IPC handlers and the capture server', () => {
    expect(boot.match(/createVpnWarningService\(/g)).toHaveLength(1)
    const created = /const (\w+) = createVpnWarningService\(\)/.exec(boot)
    expect(created).not.toBeNull()
    const handedOver = new RegExp(`\\bvpnWarning(: ${created![1]})?[,\\s}]`)

    expect(objectArgumentOf('registerIpcHandlers({')).toMatch(handedOver)
    expect(objectArgumentOf('await startCaptureServer(')).toMatch(handedOver)
  })
})
