import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { mkdtempSync, readFileSync, readdirSync, rmSync } from 'fs'
import { createHash } from 'crypto'
import { join } from 'path'
import { tmpdir } from 'os'
import { initStorage, ensureCaseDir } from '@main/services/storage'
import { initDatabase, closeDatabase } from '@main/services/db/core'
import { createCase, updateCase } from '@main/services/db/caseRepo'
import { getCapture, listCaptures } from '@main/services/db/captureRepo'
import { initManifest, readEntries, verifyManifestChain } from '@main/services/manifest'
import { initSettings, updateSettings } from '@main/services/settings'
import { initInstallationId, resetInstallationId } from '@main/services/installationId'
import {
  createCaptureLifecycle,
  verifyCapture,
  type LaunchedAdmissionRequest,
  type PassiveAdmissionRequest
} from '@main/services/captureLifecycle'
import type { SelectorLifecycle } from '@main/services/selectorLifecycle'
import { ManifestEntrySchema } from '@shared/schemas'
import { safeRegexOutcome } from '@main/services/safeRegex'
import { MANIFEST_FILENAME } from '@shared/constants'
import type { CaptureEvent, PassiveCaptureRule } from '@shared/types'

// A 1 ms budget for every pattern in this file, so a pattern that backtracks runs out of it on any
// machine, as tests/shared/urlPatterns.test.ts injects its budget. Production keeps 200 ms.
vi.mock('@main/services/safeRegex', async (importOriginal) => {
  const real = await importOriginal<typeof import('@main/services/safeRegex')>()
  return {
    ...real,
    safeRegexTest: (pattern: string, flags: string, text: string, budgetMs?: number) =>
      real.safeRegexTest(pattern, flags, text, budgetMs ?? 1),
    safeRegexOutcome: (pattern: string, flags: string, text: string, budgetMs?: number) =>
      real.safeRegexOutcome(pattern, flags, text, budgetMs ?? 1)
  }
})

// The Capture Lifecycle's passive route (#600): a `launched-passive` Capture the launched browser
// took under the Capture Session's passive rule, signed with the rule and the connection.

const BROWSER = {
  product: 'Chrome',
  version: '149.0.7827.55',
  family: 'chrome-for-testing' as const,
  connection: 'pipe' as const
}
const RECORD = Buffer.from('invented warc.gz bytes of a passive capture')
// A URL `(a+)+b` matches, which that pattern takes far longer than 1 ms to find.
const TIMED_OUT_URL = `https://example.com/${'a'.repeat(23)}/x/aaab`

const sha = (bytes: Buffer): string => createHash('sha256').update(bytes).digest('hex')

function passiveRequest(
  caseId: string,
  overrides: Partial<PassiveAdmissionRequest> = {}
): PassiveAdmissionRequest {
  return {
    route: 'launched-passive',
    passiveRule: 'selector-match',
    caseId,
    url: 'https://example.com/passive',
    committedUrl: 'https://example.com/passive',
    title: 'Passive page',
    timestamp: '2026-12-11T12:00:00.000Z',
    captureId: crypto.randomUUID(),
    mhtml: Buffer.from('MIME-Version: 1.0\r\n\r\npassive page'),
    screenshot: Buffer.from('png bytes'),
    textContent: 'passive text',
    httpStatus: 200,
    userAgent: 'Mozilla/5.0 passive',
    browser: BROWSER,
    inventory: {
      mhtml: { present: true, pinnedImages: 0, pinnedImagesNotLoaded: 0 },
      transactionRecord: {
        present: true,
        exchanges: 3,
        cached: 0,
        cancelled: 0,
        failed: 0,
        inFlight: 0,
        finishedWithoutResponse: 0,
        bodiesOmitted: 1,
        incompleteRequestBodies: 0,
        webSockets: 0,
        recordedTargets: 1,
        unrecordedTargets: 0,
        replacedHeaders: ['cookie'],
        budget: { totalBytes: 50_000_000, resourceBytes: 10_000_000 },
        servedByServiceWorker: 0,
        requestBodiesWithheld: 1,
        httpCacheDisabled: true
      },
      screenshot: {
        present: true,
        scaled: false,
        truncated: false,
        trimmed: false,
        contentWidth: 1,
        contentHeight: 1,
        width: 1,
        height: 1
      },
      pdf: { present: false, reason: 'not-taken-passive' }
    },
    transactionRecord: RECORD,
    boundTlsAbsent: 'not-reported',
    ...overrides
  }
}

describe('Capture Lifecycle: the passive route', () => {
  let tempDir: string
  let caseId: string
  let events: CaptureEvent[]

  function buildLifecycle() {
    return createCaptureLifecycle({
      selectorLifecycle: { runActiveSelectorsForCapture: vi.fn() } as unknown as SelectorLifecycle,
      emitCaptureEvent: (event) => events.push(event),
      fetchTlsCertChain: async () => null,
      egressIsDirect: () => true
    })
  }

  function caseDir(): string {
    return join(tempDir, 'captures', caseId)
  }

  function captureEntries(): Record<string, unknown>[] {
    return readEntries(readFileSync(join(caseDir(), MANIFEST_FILENAME), 'utf8')).filter(
      (entry) => entry.type === 'capture'
    )
  }

  beforeEach(async () => {
    tempDir = mkdtempSync(join(tmpdir(), 'birdbrain-passive-admit-'))
    initStorage(join(tempDir, 'captures'))
    initSettings(tempDir)
    updateSettings({ operatorName: 'Test Operator', ignoredUrlPatterns: [] })
    resetInstallationId()
    initInstallationId(tempDir)
    await initDatabase(':memory:')
    caseId = createCase({ name: 'Passive' }).id
    ensureCaseDir(caseId)
    initManifest(caseDir())
    events = []
  })

  afterEach(() => {
    closeDatabase()
    rmSync(tempDir, { recursive: true, force: true })
  })

  it.each<[PassiveCaptureRule, 'pipe' | 'port']>([
    ['selector-match', 'pipe'],
    ['every-page', 'port']
  ])(
    'signs method launched-passive, the rule %s and the %s connection at schema 8',
    async (passiveRule, connection) => {
      const outcome = await buildLifecycle().admit(
        passiveRequest(caseId, { passiveRule, browser: { ...BROWSER, connection } })
      )
      expect(outcome.ok).toBe(true)
      if (!outcome.ok) return
      expect(getCapture(outcome.capture.id)?.method).toBe('launched-passive')
      const [entry] = captureEntries()
      expect(entry).toMatchObject({
        captureId: outcome.capture.id,
        method: 'launched-passive',
        passiveRule,
        browserProduct: 'Chrome',
        browserVersion: '149.0.7827.55',
        browserFamily: 'chrome-for-testing',
        browserConnection: connection,
        transactionRecordHash: sha(RECORD),
        inventory: expect.objectContaining({
          pdf: { present: false, reason: 'not-taken-passive' }
        }),
        schemaVersion: 8
      })
      // No Selector (decision D12), and nothing a passive Capture does not take.
      for (const key of [
        'selectorId',
        'selectorName',
        'selectorPattern',
        'pdfHash',
        'scrollToLoad'
      ]) {
        expect(entry, key).not.toHaveProperty(key)
      }
      expect(JSON.stringify(entry)).not.toMatch(/selector(Id|Name|Pattern)/)
      expect(ManifestEntrySchema.safeParse(entry).success).toBe(true)
      expect(verifyManifestChain(caseDir()).valid).toBe(true)
      expect((await verifyCapture(outcome.capture.id)).status).toBe('verified')
      expect(events.map(({ type, source }) => `${type}:${source}`)).toEqual([
        'received:launched-passive',
        'stored:launched-passive'
      ])
    }
  )

  it('refuses an excluded page with a skipped event, on the committed URL too, and writes nothing', async () => {
    updateSettings({ ignoredUrlPatterns: ['example.com/inbox'] })
    const lifecycle = buildLifecycle()
    const committedUrl = 'https://example.com/inbox'
    const url = 'https://example.com/settings'
    const refusal = { kind: 'excluded', pattern: 'example.com/inbox' }
    expect(lifecycle.screenPassive(caseId, url)).toBeNull()
    expect(lifecycle.screenPassive(caseId, url, committedUrl)).toEqual(refusal)
    const outcome = await lifecycle.admit(passiveRequest(caseId, { url, committedUrl }))
    expect(outcome).toEqual({ ok: false, refusal })
    expect(events).toEqual([
      expect.objectContaining({
        type: 'skipped',
        source: 'launched-passive',
        url: committedUrl,
        skipReason: 'Ignored by your rule example.com/inbox'
      }),
      expect.objectContaining({ type: 'skipped', source: 'launched-passive', url: committedUrl })
    ])
    expect(listCaptures(caseId)).toEqual([])
    expect(captureEntries()).toEqual([])
    expect(readdirSync(caseDir())).toEqual([MANIFEST_FILENAME])
  })

  // Ruling 49 (D13): the same pattern, run out of its budget, skips a passive page and admits a
  // clicked Capture, as the clicked route always has.
  it('skips a passive page whose exclusion pattern timed out, and admits a clicked Capture under it', async () => {
    expect(safeRegexOutcome('(a+)+b', '', TIMED_OUT_URL, 30_000)).toBe('match')
    expect(safeRegexOutcome('(a+)+b', '', TIMED_OUT_URL)).toBe('timeout')
    updateSettings({ ignoredUrlPatterns: ['/(a+)+b/'] })
    const lifecycle = buildLifecycle()
    const refusal = { kind: 'excluded', pattern: '/(a+)+b/' }
    const skipped = expect.objectContaining({
      type: 'skipped',
      source: 'launched-passive',
      url: TIMED_OUT_URL,
      skipReason: 'Exclusion pattern timed out: /(a+)+b/'
    })

    expect(lifecycle.screenPassive(caseId, TIMED_OUT_URL)).toEqual(refusal)
    const passive = await lifecycle.admit(
      passiveRequest(caseId, { url: TIMED_OUT_URL, committedUrl: TIMED_OUT_URL })
    )
    expect(passive).toEqual({ ok: false, refusal })
    expect(events).toEqual([skipped, skipped])
    expect(listCaptures(caseId)).toEqual([])

    const clickedRequest: LaunchedAdmissionRequest = {
      ...passiveRequest(caseId, { url: TIMED_OUT_URL, committedUrl: TIMED_OUT_URL }),
      route: 'launched'
    }
    expect(lifecycle.screenLaunched(caseId, TIMED_OUT_URL)).toBeNull()
    const clicked = await lifecycle.admit(clickedRequest)
    expect(clicked.ok).toBe(true)
    expect(listCaptures(caseId).map(({ method }) => method)).toEqual(['launched'])
    expect(events.slice(2).map(({ type, source }) => `${type}:${source}`)).toEqual([
      'received:launched',
      'stored:launched'
    ])
  })

  it('reports a page whose Case is archived or gone with a skipped event, at the screen and at admission', async () => {
    const lifecycle = buildLifecycle()
    const url = 'https://example.com/passive'
    updateCase({ id: caseId, archived: true })
    expect(lifecycle.screenPassive(caseId, url)).toEqual({ kind: 'case_archived' })
    expect(await lifecycle.admit(passiveRequest(caseId))).toEqual({
      ok: false,
      refusal: { kind: 'case_archived' }
    })
    expect(lifecycle.screenPassive('no-such-case', url)).toEqual({ kind: 'case_not_found' })
    expect(events).toEqual(
      ['Case is archived', 'Case is archived', 'Case not found'].map((skipReason) =>
        expect.objectContaining({ type: 'skipped', source: 'launched-passive', url, skipReason })
      )
    )
    // The clicked route answers its caller and leaves the feed alone.
    expect(lifecycle.screenLaunched(caseId, url)).toEqual({ kind: 'case_archived' })
    expect(events).toHaveLength(3)
    expect(listCaptures(caseId)).toEqual([])
  })

  it('reports a page passive capture did not take, and one it could not store', () => {
    const lifecycle = buildLifecycle()
    lifecycle.skippedPassive('https://example.com/a', 'No Selector matched')
    lifecycle.failedPassive('https://example.com/b', 'The Transaction Record could not be written')
    expect(events).toEqual([
      {
        type: 'skipped',
        source: 'launched-passive',
        url: 'https://example.com/a',
        timestamp: expect.any(String),
        skipReason: 'No Selector matched'
      },
      {
        type: 'failed',
        source: 'launched-passive',
        url: 'https://example.com/b',
        timestamp: expect.any(String),
        error: 'The Transaction Record could not be written'
      }
    ])
    expect(listCaptures(caseId)).toEqual([])
  })

  it('refuses as failed, with a failed event, an entry the strict schema would refuse', async () => {
    const outcome = await buildLifecycle().admit(
      passiveRequest(caseId, { passiveRule: 'some-rule' as PassiveCaptureRule })
    )
    expect(outcome).toMatchObject({ ok: false, refusal: { kind: 'failed' } })
    expect(events.at(-1)).toMatchObject({ type: 'failed', source: 'launched-passive' })
    expect(listCaptures(caseId)).toEqual([])
  })
})
