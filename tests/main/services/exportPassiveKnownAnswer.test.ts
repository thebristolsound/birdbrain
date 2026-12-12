import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { createHash } from 'crypto'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs'
import { dirname, join, sep } from 'path'
import { tmpdir } from 'os'
import { closeDatabase, initDatabase } from '@main/services/db/core'
import { createCase } from '@main/services/db/caseRepo'
import { insertCapture } from '@main/services/db/captureRepo'
import { ensureCaseDir, getStorageRoot, initStorage } from '@main/services/storage'
import { defaultCaptureStore } from '@main/services/captureStore'
import { initManifest, withManifestEntry } from '@main/services/manifest'
import { createCaptureLifecycle } from '@main/services/captureLifecycle'
import { createSelectorLifecycle } from '@main/services/selectorLifecycle'
import { generateReport } from '@main/services/export'
import { initSettings, updateSettings } from '@main/services/settings'
import { initInstallationId, resetInstallationId } from '@main/services/installationId'
import * as signingKey from '@main/services/signingKey'
import { readStoredZip } from '@main/services/zipRead'
import { BoundTlsSchema, CaptureInventorySchema } from '@shared/schemas'
import type { PassiveCaptureRule } from '@shared/types'
import { verifyEvidencePackage } from '@shared/verify/evidencePackage'
import * as entrySignature from '@shared/verify/signature'
import { PACKAGE_ROOT_FILES } from '../../../src/packages/evidence-package-layout/index'
import { ENGINE_BOUND_TLS } from '../../helpers/captureEnginePackage'
import { PASSIVE_INVENTORY, PERSONA_FIELDS } from '../../helpers/launchedBrowser'

// The known answer of an Evidence Package holding `launched-passive` Captures (#600): the
// SHA-256 of its VERIFY.md, report.html and certification.html, which name such a Capture as
// taken without a click. The packages exportKnownAnswer.test.ts pins hold no launched Capture
// and stay as they were. Nothing in the app writes `launched-passive` yet, so each entry is
// written here with PASSIVE_CAPTURE_BODY's shape (tests/helpers/launchedBrowser.ts), signed
// through the app's own manifest writer. One Capture names a Persona and was taken by a
// Selector match, the other names none and was taken under "every page that loads".
//
// The inputs are fixed as exportKnownAnswer.test.ts fixes them: a stand-in signer over its
// installation key, the installation id, a fake `Date`, the `uuid` and `crypto.randomUUID`
// mocks, the tool version, the time zone and the operator-local date text. A change that moves
// a digest prints the new one in the failure; the pull request that moves it accounts for it.

const ids = vi.hoisted(() => {
  let count = 0
  return {
    reset: (): void => {
      count = 0
    },
    next: (): string => {
      count += 1
      return `00000000-0000-4000-8000-${count.toString(16).padStart(12, '0')}`
    }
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

const TOOL_VERSION = '0.0.0-known-answer'

vi.mock('@main/services/toolVersion', () => ({ resolveToolVersion: () => TOOL_VERSION }))

vi.setConfig({ testTimeout: 60_000 })

const PUBLIC_KEY = readFileSync(
  join(process.cwd(), 'tests/fixtures/export-known-answer/installation-public-key.pem'),
  'utf-8'
)
const INSTALLATION_ID = 'installation-known-answer-passive'

const sha256 = (bytes: Buffer | string): string => createHash('sha256').update(bytes).digest('hex')

// What stands in for an RSA signature, as in exportKnownAnswer.test.ts.
const standInSignature = (entryHash: string): string =>
  createHash('sha256').update(`${PUBLIC_KEY}\n${entryHash}`).digest('base64')

const ANSWERS = {
  verifyRunbook: '400495fba1c0d4be4e755c783423cd24483b63feb054e600a95c8e36fed0bb32',
  report: '370fb385fd2e827b7697b7e8cca66f3886fc0d775b780336c8b583b3a13f2ae1',
  certification: 'be46d51dd3189f1d547ed027856e8397372801a1078c58dc4ab6e81ac10f49bc'
}

describe.skipIf(sep !== '/')(
  'export known answer of a package holding launched-passive Captures',
  () => {
    let tempDir: string
    const zone = process.env.TZ
    const lifecycle = createCaptureLifecycle({
      selectorLifecycle: createSelectorLifecycle({ emitRematched: () => {} })
    })

    beforeAll(() => {
      process.env.TZ = 'UTC'
    })

    afterAll(() => {
      if (zone === undefined) delete process.env.TZ
      else process.env.TZ = zone
    })

    beforeEach(async () => {
      vi.useFakeTimers({ toFake: ['Date'], now: new Date('2026-12-11T09:00:00.000Z') })
      vi.spyOn(Date.prototype, 'toLocaleString').mockImplementation(function (this: Date) {
        return `local time of ${this.toISOString()}`
      })
      ids.reset()
      tempDir = mkdtempSync(join(tmpdir(), 'bb-export-passive-known-answer-'))
      vi.spyOn(signingKey, 'getPublicKeyPem').mockReturnValue(PUBLIC_KEY)
      vi.spyOn(signingKey, 'signEntryHash').mockImplementation(standInSignature)
      vi.spyOn(entrySignature, 'verifyEntrySignature').mockImplementation(
        (entryHash, signature, publicKeyPem) =>
          publicKeyPem === PUBLIC_KEY && signature === standInSignature(entryHash)
      )
      writeFileSync(join(tempDir, 'installation-id'), INSTALLATION_ID)
      resetInstallationId()
      initInstallationId(tempDir)
      initStorage(join(tempDir, 'captures'))
      await initDatabase(':memory:')
      initSettings(tempDir)
      updateSettings({
        operatorName: 'Known Answer Operator',
        operatorRole: 'Analyst',
        operatorOrganization: 'Known Answer Unit'
      })
    })

    afterEach(() => {
      closeDatabase()
      resetInstallationId()
      vi.restoreAllMocks()
      vi.useRealTimers()
      rmSync(tempDir, { recursive: true, force: true })
    })

    // One `launched-passive` Capture with every file its entry anchors, its entry written through
    // the manifest writer and its row through the repository, as seedEngineCapture writes one.
    async function seedPassiveCapture(params: {
      caseId: string
      slug: string
      timestamp: string
      passiveRule: PassiveCaptureRule
      persona: { personaId: string; personaLabel: string } | null
    }): Promise<void> {
      const { caseId, slug, timestamp, passiveRule, persona } = params
      vi.setSystemTime(new Date(timestamp))
      const captureId = ids.next()
      const url = `https://ferrylog.example/${slug}`
      const page = Buffer.from(`<html><body>Passive ${slug}</body></html>`)
      const screenshot = Buffer.from(`passive ${slug} screenshot bytes`)
      const record = Buffer.from(`passive ${slug} Transaction Record bytes`)
      const store = defaultCaptureStore
      const mhtml = store.artifactPaths(caseId, captureId, 'mhtml')
      writeFileSync(mhtml.abs, page)
      const shot = store.writeScreenshot(caseId, captureId, screenshot)
      store.writeTransactionRecord(caseId, captureId, record)
      const operator = {
        operatorId: INSTALLATION_ID,
        operatorName: 'Known Answer Operator',
        toolVersion: TOOL_VERSION
      }
      await withManifestEntry(
        join(getStorageRoot(), caseId),
        {
          type: 'capture',
          captureId,
          caseId,
          url,
          timestamp,
          contentHash: sha256(page),
          screenshotHash: sha256(screenshot),
          method: 'launched-passive',
          passiveRule,
          inventory: CaptureInventorySchema.parse(PASSIVE_INVENTORY),
          transactionRecordHash: sha256(record),
          boundTls: BoundTlsSchema.parse(ENGINE_BOUND_TLS),
          browserProduct: 'Chrome',
          browserVersion: '150.0.7871.181',
          browserFamily: 'chrome-for-testing',
          ...(persona ?? {}),
          sizeBytes: page.length,
          ...operator
        },
        ({ index, prevHash, entryHash }) =>
          insertCapture({
            id: captureId,
            caseId,
            url,
            title: `Passive ${slug}`,
            hash: sha256(page),
            timestamp,
            format: 'mhtml',
            mhtmlPath: mhtml.rel,
            screenshotPath: shot.rel,
            screenshotHash: sha256(screenshot),
            method: 'launched-passive',
            ...(persona ?? {}),
            sizeBytes: page.length,
            manifestIndex: index,
            prevHash,
            entryHash,
            ...operator
          })
      )
    }

    async function exportPassiveCase(): Promise<Map<string, Buffer>> {
      const { id: caseId } = createCase({ name: 'Ferry Line', description: 'Passive Captures' })
      ensureCaseDir(caseId)
      initManifest(join(getStorageRoot(), caseId))
      await seedPassiveCapture({
        caseId,
        slug: 'schedule',
        timestamp: '2026-12-11T09:01:00.000Z',
        passiveRule: 'selector-match',
        persona: PERSONA_FIELDS
      })
      await seedPassiveCapture({
        caseId,
        slug: 'notices',
        timestamp: '2026-12-11T09:02:00.000Z',
        passiveRule: 'every-page',
        persona: null
      })
      vi.setSystemTime(new Date('2026-12-11T10:00:00.000Z'))
      const outputPath = join(tempDir, 'export.zip')
      await generateReport(
        caseId,
        {
          format: 'zip',
          exportClass: 'evidence',
          include: {
            captures: true,
            screenshots: true,
            auditTrail: true,
            notes: false,
            annotations: 'none'
          },
          outputPath
        },
        lifecycle
      )
      return readStoredZip(readFileSync(outputPath))
    }

    const text = (zip: Map<string, Buffer>, name: string): string => {
      const bytes = zip.get(name)
      expect(bytes, `no ${name} in the package`).toBeDefined()
      return bytes!.toString('utf-8')
    }

    it('pins VERIFY.md, report.html and certification.html', async () => {
      const zip = await exportPassiveCase()
      expect({
        verifyRunbook: sha256(zip.get(PACKAGE_ROOT_FILES.verifyRunbook)!),
        report: sha256(zip.get(PACKAGE_ROOT_FILES.report)!),
        certification: sha256(zip.get(PACKAGE_ROOT_FILES.certification)!)
      }).toEqual(ANSWERS)
    })

    // The released verifier already reads the method and its rule (#1830). What it skips is what
    // these Captures lack: a PDF, a timestamp token, and the replaced header values.
    it('verifies, with no check failing', async () => {
      const zip = await exportPassiveCase()
      const dir = join(tempDir, 'unpacked')
      for (const [name, bytes] of zip) {
        mkdirSync(dirname(join(dir, name)), { recursive: true })
        writeFileSync(join(dir, name), bytes)
      }
      const verified = verifyEvidencePackage(dir)
      expect(verified.checks.filter(({ status }) => status === 'fail')).toEqual([])
      expect(verified.checks.find(({ name }) => name === 'manifest chain')?.status).toBe('pass')
      expect(verified.notVerifiable || verified.unsupported).toBeFalsy()
      expect(verified.pass).toBe(true)
    })

    it('names each Capture as taken without a click in all three documents', async () => {
      const zip = await exportPassiveCase()
      const flat = (name: string): string => text(zip, name).replace(/\s+/g, ' ')
      const runbook = flat(PACKAGE_ROOT_FILES.verifyRunbook)
      expect(runbook).toContain('**Captures taken without a click.**')
      const report = flat(PACKAGE_ROOT_FILES.report)
      expect(report).toContain(
        "Research account, taken without a click in the Persona's launched browser"
      )
      expect(report).toContain(
        'taken without a click, under the rule “pages a Selector matches” (selector-match)'
      )
      expect(report).toContain(
        'taken without a click, under the rule “every page that loads” (every-page)'
      )
      expect(report.split('<div class="rail-label">Capture Scope</div>')).toHaveLength(3)
      const certification = flat(PACKAGE_ROOT_FILES.certification)
      expect(certification).toContain(
        "names a Persona was taken without a click in the Persona's launched browser."
      )
      expect(certification).toContain(
        'names no Persona was taken without a click in the launched browser.'
      )
    })

    // #599 criterion 1: no document calls a launched-passive Capture operator-witnessed. The
    // runbook uses the word once, to say it never is.
    it('calls no Capture witnessed but to say it never is', async () => {
      const zip = await exportPassiveCase()
      const witnessed = (name: string): string[] =>
        text(zip, name)
          .replace(/\s+/g, ' ')
          .match(/[^ ]+ [^ ]*witness[^ ]*/gi) ?? []
      expect(witnessed(PACKAGE_ROOT_FILES.verifyRunbook)).toEqual(['never operator-witnessed.'])
      expect(witnessed(PACKAGE_ROOT_FILES.report)).toEqual([])
      expect(witnessed(PACKAGE_ROOT_FILES.certification)).toEqual([])
    })
  }
)
