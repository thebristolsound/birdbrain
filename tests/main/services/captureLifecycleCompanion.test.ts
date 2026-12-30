import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { mkdtempSync, readFileSync, readdirSync, rmSync } from 'fs'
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
  type AdmissionRequest,
  type CaptureLifecycle,
  type CompanionAdmissionRequest
} from '@main/services/captureLifecycle'
import type { SelectorLifecycle } from '@main/services/selectorLifecycle'
import { CaptureInventorySchema, ManifestEntrySchema } from '@shared/schemas'
import { MANIFEST_FILENAME, MANUAL_DEDUPE_WINDOW_MS } from '@shared/constants'
import type { Capture, CaptureEvent } from '@shared/types'
import { ENGINE_INVENTORY } from '../../helpers/captureEnginePackage'
import { companionRequest } from '../../helpers/companionAdmission'

// The Capture Lifecycle's companion route (#2380; Companion design, D5 and D12): the checks before
// the attach, and the admission of what the engine took. Nothing calls either yet.

const URL_A = 'https://example.com/companion'
const EXCLUDED = 'https://excluded.example/page'
// The fields D12 keeps off the signed entry, with the launched browser's identity, which only an
// engine that asked the browser may sign.
const NEVER_SIGNED = [
  'headers',
  'httpStatus',
  'finalUrl',
  'egressKind',
  'egressLabel',
  'userAgent',
  'browserProduct',
  'browserVersion',
  'browserFamily',
  'browserConnection',
  'boundTls',
  'transactionRecordHash'
]

describe('Capture Lifecycle: the companion route', () => {
  let tempDir: string
  let caseId: string
  let events: CaptureEvent[]
  let newCaptures: Capture[]
  let enqueueTimestamp: ReturnType<typeof vi.fn<(captureId: string) => void>>

  function buildLifecycle(egressIsDirect = true): CaptureLifecycle {
    return createCaptureLifecycle({
      selectorLifecycle: { runActiveSelectorsForCapture: vi.fn() } as unknown as SelectorLifecycle,
      emitCaptureEvent: (event) => events.push(event),
      emitNewCapture: (capture) => newCaptures.push(capture),
      enqueueTimestamp,
      fetchTlsCertChain: async (url) => ({
        url,
        refetchedAt: '2026-12-30T10:00:05.000Z',
        chain: []
      }),
      egressIsDirect: () => egressIsDirect
    })
  }

  const caseDir = (): string => join(tempDir, 'captures', caseId)
  const captureEntries = (): Record<string, unknown>[] =>
    readEntries(readFileSync(join(caseDir(), MANIFEST_FILENAME), 'utf8')).filter(
      (entry) => entry.type === 'capture'
    )
  const seen = (): string[] => events.map(({ type, source, url }) => `${type}:${source}:${url}`)

  function expectNothingStored(): void {
    expect(listCaptures(caseId)).toEqual([])
    expect(captureEntries()).toEqual([])
    expect(readdirSync(caseDir())).toEqual([MANIFEST_FILENAME])
    expect(newCaptures).toEqual([])
    expect(enqueueTimestamp).not.toHaveBeenCalled()
  }

  beforeEach(async () => {
    tempDir = mkdtempSync(join(tmpdir(), 'birdbrain-companion-admit-'))
    initStorage(join(tempDir, 'captures'))
    initSettings(tempDir)
    updateSettings({
      operatorName: 'Test Operator',
      ignoredUrlPatterns: ['excluded.example']
    })
    resetInstallationId()
    initInstallationId(tempDir)
    await initDatabase(':memory:')
    caseId = createCase({ name: 'Companion' }).id
    ensureCaseDir(caseId)
    initManifest(caseDir())
    events = []
    newCaptures = []
    enqueueTimestamp = vi.fn()
  })

  afterEach(() => {
    vi.restoreAllMocks()
    closeDatabase()
    rmSync(tempDir, { recursive: true, force: true })
  })

  describe('the checks before the attach', () => {
    it.each(['manual', 'attach'] as const)(
      'passes a page the Case takes on the %s route, and reports and stores nothing',
      (route) => {
        expect(buildLifecycle().screenCompanion(route, caseId, URL_A)).toBeNull()
        expect(events).toEqual([])
        expectNothingStored()
      }
    )

    it.each(['manual', 'attach'] as const)(
      'refuses the %s route without an operator name, with a failed event',
      (route) => {
        updateSettings({ operatorName: '  ' })
        expect(buildLifecycle().screenCompanion(route, caseId, URL_A)).toEqual({
          kind: 'operator_name_required'
        })
        expect(seen()).toEqual([`failed:manual:${URL_A}`])
        expect(events[0].error).toBe('Operator name required')
        expectNothingStored()
      }
    )

    it.each(['manual', 'attach'] as const)(
      'refuses the %s route when the Case is not named, unknown or archived, with no event',
      (route) => {
        const archived = createCase({ name: 'Archived' })
        updateCase({ id: archived.id, archived: true })
        const lifecycle = buildLifecycle()
        const refusals = ['', 'no-such-case', archived.id].map((id) =>
          lifecycle.screenCompanion(route, id, URL_A)
        )
        expect(refusals).toEqual([
          { kind: 'missing_case_id' },
          { kind: 'case_not_found' },
          { kind: 'case_archived' }
        ])
        expect(events).toEqual([])
        expectNothingStored()
      }
    )

    it.each(['manual', 'attach'] as const)(
      'refuses an excluded address on the %s route, with a skipped event',
      (route) => {
        expect(buildLifecycle().screenCompanion(route, caseId, EXCLUDED)).toEqual({
          kind: 'excluded',
          pattern: 'excluded.example'
        })
        expect(seen()).toEqual([`skipped:manual:${EXCLUDED}`])
        expect(events[0].skipReason).toBe('Ignored by your rule excluded.example')
        expectNothingStored()
      }
    )

    it('refuses a second click on the page within the window, and admits one after it', () => {
      const lifecycle = buildLifecycle()
      const clock = vi.spyOn(Date, 'now').mockReturnValue(1_800_000_000_000)
      expect(lifecycle.screenCompanion('manual', caseId, URL_A)).toBeNull()
      clock.mockReturnValue(1_800_000_000_000 + MANUAL_DEDUPE_WINDOW_MS - 1)
      expect(lifecycle.screenCompanion('manual', caseId, URL_A)).toEqual({ kind: 'duplicate' })
      expect(seen()).toEqual([`skipped:manual:${URL_A}`])
      expect(events[0].skipReason).toBe('Duplicate manual capture')
      expect(lifecycle.screenCompanion('manual', caseId, `${URL_A}/other`)).toBeNull()
      clock.mockReturnValue(1_800_000_000_000 + MANUAL_DEDUPE_WINDOW_MS)
      expect(lifecycle.screenCompanion('manual', caseId, URL_A)).toBeNull()
    })

    it('starts no window for a click it refused', () => {
      const lifecycle = buildLifecycle()
      updateSettings({ operatorName: '' })
      expect(lifecycle.screenCompanion('manual', caseId, URL_A)).not.toBeNull()
      updateSettings({ operatorName: 'Test Operator' })
      expect(lifecycle.screenCompanion('manual', caseId, URL_A)).toBeNull()
    })

    it('neither refuses capture-then-attach within the window nor lets it start one', () => {
      const lifecycle = buildLifecycle()
      expect(lifecycle.screenCompanion('attach', caseId, URL_A)).toBeNull()
      expect(lifecycle.screenCompanion('attach', caseId, URL_A)).toBeNull()
      expect(lifecycle.screenCompanion('manual', caseId, URL_A)).toBeNull()
      expect(lifecycle.screenCompanion('attach', caseId, URL_A)).toBeNull()
      expect(events).toEqual([])
    })

    it('shares the window with a click the extension uploads', async () => {
      const upload: AdmissionRequest = {
        route: 'manual',
        caseId,
        url: URL_A,
        title: '',
        receivedAt: new Date(),
        stream: new Blob([Buffer.from('MIME-Version: 1.0\r\n\r\npage')]).stream(),
        textContent: '',
        headers: {},
        browserVersion: '',
        userAgent: '',
        httpStatus: 0,
        extensionVersion: ''
      }
      const lifecycle = buildLifecycle()
      expect((await lifecycle.admit(upload)).ok).toBe(true)
      expect(lifecycle.screenCompanion('manual', caseId, URL_A)).toEqual({ kind: 'duplicate' })
    })
  })

  describe('admission of what the engine took', () => {
    it('admits the Capture whose click the checks let through a moment before', async () => {
      const lifecycle = buildLifecycle()
      expect(lifecycle.screenCompanion('manual', caseId, URL_A)).toBeNull()
      const outcome = await lifecycle.admit(companionRequest(caseId))
      expect(outcome).toMatchObject({ ok: true, screenshotStatus: 'saved' })
      if (!outcome.ok) return
      expect(seen()).toEqual([`received:manual:${URL_A}`, `stored:manual:${URL_A}`])
      expect(events[1].captureId).toBe(outcome.capture.id)
      expect(newCaptures.map(({ id }) => id)).toEqual([outcome.capture.id])
      expect(enqueueTimestamp).toHaveBeenCalledExactlyOnceWith(outcome.capture.id)
      await expect(lifecycle.verify(outcome.capture.id)).resolves.toMatchObject({
        status: 'verified'
      })
    })

    it('starts and reads no click window of its own', async () => {
      const lifecycle = buildLifecycle()
      expect((await lifecycle.admit(companionRequest(caseId))).ok).toBe(true)
      expect((await lifecycle.admit(companionRequest(caseId))).ok).toBe(true)
      expect(lifecycle.screenCompanion('manual', caseId, URL_A)).toBeNull()
    })

    // What a `companion` entry leaves out, whatever the Egress is (D12).
    it.each([
      ['Direct', true, { tls: expect.anything() }, ['tlsSkipped']],
      ['not Direct', false, { tlsSkipped: 'egress-not-direct' }, ['tls']]
    ] as const)(
      'signs method companion at schema 8, and no status, headers or Egress, while the Egress is %s',
      async (_name, egressIsDirect, tls, absent) => {
        const outcome = await buildLifecycle(egressIsDirect).admit(companionRequest(caseId))
        expect(outcome.ok).toBe(true)
        const [entry] = captureEntries()
        expect(entry).toMatchObject({
          method: 'companion',
          schemaVersion: 8,
          boundTlsAbsent: 'not-recorded',
          operatorName: 'Test Operator',
          ...tls
        })
        for (const field of [...NEVER_SIGNED, ...absent]) expect(entry).not.toHaveProperty(field)
        expect(ManifestEntrySchema.safeParse(entry).success).toBe(true)
        expect(ManifestEntrySchema.safeParse({ ...entry, schemaVersion: 7 }).success).toBe(false)
        expect(verifyManifestChain(caseDir()).valid).toBe(true)
      }
    )

    it('keeps the browser, the user agent and the extension version on the row only', async () => {
      const outcome = await buildLifecycle(false).admit(companionRequest(caseId))
      expect(outcome.ok).toBe(true)
      if (!outcome.ok) return
      const row = getCapture(outcome.capture.id)
      expect(row).toMatchObject({
        method: 'companion',
        browserVersion: 'Chrome/159.0.0.0',
        userAgent: 'Mozilla/5.0 (X11; Linux x86_64) Chrome/159.0.0.0',
        extensionVersion: '1.4.0'
      })
      expect(row?.httpStatus).toBeUndefined()
      const entry = JSON.stringify(captureEntries()[0])
      expect(entry).not.toContain('159.0.0.0')
      expect(entry).not.toContain('1.4.0')
    })

    it.each(['failed', 'turned-off'] as const)(
      'stores a Capture whose screenshot is absent as %s',
      async (reason) => {
        const { inventory } = companionRequest(caseId)
        const outcome = await buildLifecycle().admit(
          companionRequest(caseId, {
            screenshot: undefined,
            inventory: { ...inventory, screenshot: { present: false, reason } }
          })
        )
        expect(outcome).toMatchObject({ ok: true, screenshotStatus: 'none' })
        const [entry] = captureEntries()
        expect(entry.inventory).toMatchObject({ screenshot: { present: false, reason } })
        expect(entry).not.toHaveProperty('screenshotHash')
        expect(ManifestEntrySchema.safeParse(entry).success).toBe(true)
        expect(readdirSync(caseDir()).filter((name) => name.endsWith('.png'))).toEqual([])
      }
    )

    it('names the page by its address when it has no title', async () => {
      const outcome = await buildLifecycle().admit(companionRequest(caseId, { title: '' }))
      expect(outcome.ok && outcome.capture.title).toBe(URL_A)
    })

    // The checks before the attach read the address the click named; these read the one at the cut.
    it.each<[string, () => Partial<CompanionAdmissionRequest>, object, string[]]>([
      [
        'the operator name is gone',
        () => {
          updateSettings({ operatorName: '' })
          return {}
        },
        { kind: 'operator_name_required' },
        [`failed:manual:${URL_A}`]
      ],
      [
        'the Case was archived',
        () => {
          updateCase({ id: caseId, archived: true })
          return {}
        },
        { kind: 'case_archived' },
        []
      ],
      [
        'the address at the cut is excluded',
        () => ({ url: EXCLUDED }),
        { kind: 'excluded', pattern: 'excluded.example' },
        [`skipped:manual:${EXCLUDED}`]
      ]
    ])('refuses, and stores nothing, when %s', async (_name, change, refusal, reported) => {
      const lifecycle = buildLifecycle()
      expect(lifecycle.screenCompanion('manual', caseId, URL_A)).toBeNull()
      const outcome = await lifecycle.admit(companionRequest(caseId, change()))
      expect(outcome).toEqual({ ok: false, refusal })
      expect(seen()).toEqual(reported)
      expectNothingStored()
    })

    // The inventory says what the files are, so files that say otherwise are not signed.
    it.each<[string, Partial<CompanionAdmissionRequest>]>([
      ['a screenshot the inventory marks present is missing', { screenshot: undefined }],
      ['a PDF the inventory marks present is missing', { pdf: undefined }],
      [
        'the inventory claims a Transaction Record',
        {
          inventory: {
            ...companionRequest('').inventory,
            transactionRecord: CaptureInventorySchema.parse(ENGINE_INVENTORY).transactionRecord
          }
        }
      ],
      [
        'the record says that a scroll lock was lifted',
        {
          scrollToLoad: {
            requested: true,
            ran: true,
            outcome: 'stopped-growing',
            endHeight: 900,
            scrollLockLifted: true
          }
        }
      ]
    ])('refuses as failed, and stores nothing, when %s', async (_name, change) => {
      const outcome = await buildLifecycle().admit(companionRequest(caseId, change))
      expect(outcome).toMatchObject({ ok: false, refusal: { kind: 'failed' } })
      expect(events.at(-1)).toMatchObject({
        type: 'failed',
        source: 'manual',
        error: expect.stringMatching(/^The capture entry fails the strict schema/)
      })
      expectNothingStored()
    })
  })
})
