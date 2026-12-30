import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs'
import { request as httpRequest } from 'node:http'
import { join } from 'path'
import { tmpdir } from 'os'
import { closeDatabase, getDb, initDatabase } from '@main/services/db/core'
import { createCase } from '@main/services/db/caseRepo'
import { listCaptures } from '@main/services/db/captureRepo'
import { ensureCaseDir, initStorage } from '@main/services/storage'
import { initSettings, updateSettings } from '@main/services/settings'
import { initInstallationId, resetInstallationId } from '@main/services/installationId'
import {
  getCaptureServerPort,
  startCaptureServer,
  stopCaptureServer
} from '@main/services/captureServer'
import { createCaptureLifecycle, type CaptureLifecycle } from '@main/services/captureLifecycle'
import { createSelectorLifecycle } from '@main/services/selectorLifecycle'
import { createSessionService } from '@main/services/session'
import { readEntries, verifyManifestChain } from '@main/services/manifest'
import { MANIFEST_FILENAME } from '@shared/constants'
import { canonicalizeUrl } from '@shared/urlCanonicalize'

// The capture time of a page the extension uploads is Birdbrain's own (#931): the moment the
// Capture Server had the whole request. The `timestamp` a caller sends is read by nothing, so no
// value of it reaches the signed entry or the row, and none refuses the upload.
//
// The ids are fixed by the mock below, for the known answer at the end. Content is invented.

const ids = vi.hoisted(() => {
  let count = 0
  return {
    reset: (): void => {
      count = 0
    },
    next: (): string => `00000000-0000-4000-8000-${String(++count).padStart(12, '0')}`
  }
})
vi.mock('uuid', async (importOriginal) => ({
  ...(await importOriginal<typeof import('uuid')>()),
  v4: () => ids.next()
}))
vi.mock('crypto', async (importOriginal) => ({
  ...(await importOriginal<typeof import('crypto')>()),
  randomUUID: () => ids.next()
}))
vi.mock('@main/services/toolVersion', () => ({ resolveToolVersion: () => '0.0.0-known-answer' }))
vi.mock('@main/services/tlsCertChain', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@main/services/tlsCertChain')>()),
  fetchCertChain: vi.fn(async () => null)
}))
// Called once for each Tag or Note request, in the turn it arrives.
vi.mock('@shared/urlCanonicalize', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@shared/urlCanonicalize')>()
  return { ...actual, canonicalizeUrl: vi.fn(actual.canonicalizeUrl) }
})

const TOKEN = 'test-server-token'
const CASE_ID = '00000000-0000-4000-8000-000000000001'
const INSTALLATION_ID = 'installation-known-answer-receive-time'
const PAGE = '<html><body>Invented page</body></html>'
const PAGE_URL = 'https://example.com/received'
const CONTENT_HASH = 'cb0a2ddd2a9aa3834c5ae22b6bb2ff8fdc2237727a5e5a4930cc218de05123aa'
const ENTRY_HASH = '55c690225d617d71c70df1bd65b2afa5595641c4bf4417b8f57809268952d097'

const UPLOAD = { path: '/api/captures', fields: { source: 'manual' } }
const TAG = { path: '/api/tags/apply', fields: { tagName: 'Evidence' } }
const NOTE = { path: '/api/notes', fields: { noteTitle: 'Note', noteText: 'Seen live' } }
const ROUTES = [UPLOAD, TAG, NOTE]

const SENT_TIMES = [
  { sent: 'a word', times: ['banana'] },
  { sent: 'an old time', times: ['1999-01-01T00:00:00Z'] },
  { sent: 'a far-off time', times: ['9999-12-31T23:59:59.999Z'] },
  { sent: 'an empty time', times: [''] },
  { sent: 'no time', times: [] },
  { sent: 'two times', times: ['banana', '1999-01-01T00:00:00Z'] },
  { sent: 'a file', times: [new Blob(['banana'])] }
]

function formOf(fields: Record<string, string>, times: Array<string | Blob>): FormData {
  const form = new FormData()
  for (const [name, value] of Object.entries({ caseId: CASE_ID, url: PAGE_URL, ...fields })) {
    form.append(name, value)
  }
  for (const time of times) form.append('timestamp', time as string)
  form.append('mhtml', new Blob([PAGE], { type: 'multipart/related' }), 'page.mhtml')
  return form
}

describe('the capture time of an uploaded page', () => {
  let tempDir: string
  let lifecycle: CaptureLifecycle

  beforeEach(async () => {
    ids.reset()
    tempDir = mkdtempSync(join(tmpdir(), 'birdbrain-receive-time-'))
    writeFileSync(join(tempDir, 'installation-id'), INSTALLATION_ID)
    await initDatabase(':memory:')
    initStorage(join(tempDir, 'captures'))
    initSettings(tempDir)
    updateSettings({ operatorName: 'Known Answer Operator', ignoredUrlPatterns: [] })
    resetInstallationId()
    initInstallationId(tempDir)
    expect(createCase({ name: 'Received' }).id).toBe(CASE_ID)
    ensureCaseDir(CASE_ID)
    const sessionService = createSessionService()
    sessionService.activateCase(CASE_ID)
    const selectorLifecycle = createSelectorLifecycle({ emitRematched: () => {} })
    lifecycle = createCaptureLifecycle({ selectorLifecycle, sessionService })
    await startCaptureServer(
      { selectorLifecycle, captureLifecycle: lifecycle, token: TOKEN, sessionService },
      0
    )
  })

  afterEach(async () => {
    vi.useRealTimers()
    vi.restoreAllMocks()
    await stopCaptureServer()
    closeDatabase()
    resetInstallationId()
    rmSync(tempDir, { recursive: true, force: true })
  })

  const caseDir = (): string => join(tempDir, 'captures', CASE_ID)
  const manifestText = (): string => readFileSync(join(caseDir(), MANIFEST_FILENAME), 'utf8')
  const signedTimes = (): string[] =>
    readEntries(manifestText()).map((entry) => String(entry.timestamp))
  const post = (path: string, form: FormData): Promise<Response> =>
    fetch(`http://127.0.0.1:${getCaptureServerPort()}${path}`, {
      method: 'POST',
      body: form,
      headers: { 'X-Birdbrain-Token': TOKEN }
    })

  describe.each(ROUTES)('through $path', ({ path, fields }) => {
    it.each(SENT_TIMES)('is the app’s own when the request sends $sent', async ({ times }) => {
      const before = new Date().toISOString()
      const res = await post(path, formOf(fields, times))
      const after = new Date().toISOString()

      expect(res.status).toBe(200)
      const [signed, ...others] = signedTimes()
      expect(others).toEqual([])
      expect(new Date(signed).toISOString()).toBe(signed)
      expect(signed >= before && signed <= after).toBe(true)
      expect(listCaptures(CASE_ID).map((capture) => capture.timestamp)).toEqual([signed])
      expect(manifestText()).not.toMatch(/banana|1999-01-01|9999-12-31/)
    })
  })

  // The request's end, not its start: a caller that opened a request, waited and only then sent
  // the page would otherwise get a signed time from before the page existed.
  it('is read once the whole page has arrived', async () => {
    const opened = new Date('2026-04-05T12:00:00.000Z')
    const finished = new Date('2026-04-05T12:01:00.000Z')
    vi.useFakeTimers({ toFake: ['Date'], now: opened })
    const encoded = new Response(formOf(UPLOAD.fields, []))
    const body = Buffer.from(await encoded.arrayBuffer())
    const status = await new Promise<number | undefined>((resolve, reject) => {
      const req = httpRequest(
        {
          host: '127.0.0.1',
          port: getCaptureServerPort(),
          path: UPLOAD.path,
          method: 'POST',
          headers: {
            'Content-Type': encoded.headers.get('content-type')!,
            'Content-Length': body.length,
            'X-Birdbrain-Token': TOKEN
          }
        },
        (res) => {
          res.resume()
          resolve(res.statusCode)
        }
      )
      req.on('error', reject)
      req.write(body.subarray(0, 200))
      setTimeout(() => {
        vi.setSystemTime(finished)
        req.end(body.subarray(200))
      }, 150)
    })

    expect(status).toBe(200)
    expect(signedTimes()).toEqual([finished.toISOString()])
  })

  // Two requests for one page run in turn. The second takes its own Capture only when the first
  // stored none, and its time is still when it arrived, not when its turn came.
  it('does not move while a Tag or Note waits for another on the same page', async () => {
    const arrived = new Date('2026-04-05T12:00:00.000Z')
    const itsTurn = new Date('2026-04-05T12:00:30.000Z')
    vi.useFakeTimers({ toFake: ['Date'], now: arrived })
    let failFirst!: () => void
    const admit = vi.spyOn(lifecycle, 'admit').mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          failFirst = () =>
            resolve({ ok: false, refusal: { kind: 'failed', error: new Error('no room') } })
        })
    )

    // Not `vi.waitFor`, which moves a faked clock at each check.
    const called = async (spy: { mock: { calls: unknown[] } }, times: number): Promise<void> => {
      while (spy.mock.calls.length < times) await new Promise((resolve) => setTimeout(resolve, 5))
    }
    const arrivals = vi.mocked(canonicalizeUrl)
    arrivals.mockClear()

    const first = post(TAG.path, formOf(TAG.fields, []))
    await called(admit, 1)
    const second = post(NOTE.path, formOf(NOTE.fields, []))
    await called(arrivals, 2)
    vi.setSystemTime(itsTurn)
    failFirst()

    expect((await first).status).toBe(500)
    expect((await second).status).toBe(200)
    expect(signedTimes()).toEqual([arrived.toISOString()])
  })

  // The known answer for the signed entry. The body is written out here, and the content hash and
  // the entry hash were computed outside this repository's code, the second over the body's JSON
  // with its keys sorted and no signature. Only the signature differs on every run, and the chain
  // check covers it. The entry keeps schema 3, the number such an upload had before #931, so every
  // verifier that read these Captures still does.
  it('gives the entry its known answer, whatever time the request sends', async () => {
    vi.useFakeTimers({ toFake: ['Date'], now: new Date('2026-12-30T10:00:00.000Z') })
    expect((await post(UPLOAD.path, formOf(UPLOAD.fields, ['banana']))).status).toBe(200)

    expect(readEntries(manifestText())).toStrictEqual([
      {
        type: 'capture',
        captureId: '00000000-0000-4000-8000-000000000002',
        caseId: CASE_ID,
        url: PAGE_URL,
        timestamp: '2026-12-30T10:00:00.000Z',
        contentHash: CONTENT_HASH,
        sizeBytes: PAGE.length,
        exhibitNumber: 1,
        operatorId: INSTALLATION_ID,
        operatorName: 'Known Answer Operator',
        toolVersion: '0.0.0-known-answer',
        schemaVersion: 3,
        index: 0,
        prevHash: '',
        entryHash: ENTRY_HASH,
        signature: expect.any(String)
      }
    ])
    expect(verifyManifestChain(caseDir()).valid).toBe(true)
    expect(getDb().prepare('SELECT timestamp, entry_hash FROM captures').all()).toEqual([
      { timestamp: '2026-12-30T10:00:00.000Z', entry_hash: ENTRY_HASH }
    ])
  })

  // A build before #931 signed whatever the extension sent, and nothing rewrites those entries.
  it('leaves a chain that already holds an invented time verifying', async () => {
    await lifecycle.ingest({
      caseId: CASE_ID,
      url: 'https://example.com/earlier',
      title: 'Earlier',
      timestamp: 'banana',
      stream: new Blob([PAGE]).stream() as ReadableStream<Uint8Array>,
      textContent: '',
      headers: {},
      browserVersion: '',
      userAgent: '',
      httpStatus: 0,
      operatorId: INSTALLATION_ID,
      operatorName: 'Known Answer Operator',
      toolVersion: '0.0.0-known-answer'
    })
    expect((await post(UPLOAD.path, formOf(UPLOAD.fields, ['banana']))).status).toBe(200)

    expect(signedTimes()[0]).toBe('banana')
    expect(signedTimes()[1]).not.toBe('banana')
    expect(verifyManifestChain(caseDir()).valid).toBe(true)
  })
})
