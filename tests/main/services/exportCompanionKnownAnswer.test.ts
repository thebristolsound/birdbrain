import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { createHash } from 'crypto'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs'
import { dirname, join, sep } from 'path'
import { tmpdir } from 'os'
import { closeDatabase, initDatabase } from '@main/services/db/core'
import { createCase } from '@main/services/db/caseRepo'
import { ensureCaseDir, getStorageRoot, initStorage } from '@main/services/storage'
import { initManifest } from '@main/services/manifest'
import { createCaptureLifecycle } from '@main/services/captureLifecycle'
import type { CompanionAdmissionRequest } from '@main/services/captureLifecycle'
import { createSelectorLifecycle } from '@main/services/selectorLifecycle'
import { generateReport } from '@main/services/export'
import { initSettings, updateSettings } from '@main/services/settings'
import { initInstallationId, resetInstallationId } from '@main/services/installationId'
import * as signingKey from '@main/services/signingKey'
import { readStoredZip } from '@main/services/zipRead'
import { verifyEvidencePackage } from '@shared/verify/evidencePackage'
import * as entrySignature from '@shared/verify/signature'
import { PACKAGE_ROOT_FILES } from '../../../src/packages/evidence-package-layout/index'
import { companionRequest } from '../../helpers/companionAdmission'

// The known answer of an Evidence Package holding `companion` Captures (#2380): the SHA-256 of its
// VERIFY.md, report.html and certification.html, which say what that method means. The packages
// exportKnownAnswer.test.ts and exportPassiveKnownAnswer.test.ts pin hold no such Capture and stay
// as they were. Nothing in the app takes a `companion` Capture yet, so the Capture Lifecycle admits
// what the Companion's engine would hand it. One Capture has every file it can have; the other has
// its screenshot turned off, its PDF failed and no scrolling asked for; the third is a Duplicate of
// the first.
//
// The inputs are fixed as exportPassiveKnownAnswer.test.ts fixes them. A change that moves a digest
// prints the new one in the failure; the pull request that moves it accounts for it.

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

vi.mock('@main/services/toolVersion', () => ({ resolveToolVersion: () => '0.0.0-known-answer' }))

vi.setConfig({ testTimeout: 60_000 })

const PUBLIC_KEY = readFileSync(
  join(process.cwd(), 'tests/fixtures/export-known-answer/installation-public-key.pem'),
  'utf-8'
)

const sha256 = (bytes: Buffer | string): string => createHash('sha256').update(bytes).digest('hex')

// What stands in for an RSA signature, as in exportKnownAnswer.test.ts.
const standInSignature = (entryHash: string): string =>
  createHash('sha256').update(`${PUBLIC_KEY}\n${entryHash}`).digest('base64')

const ANSWERS = {
  verifyRunbook: '47b997ffb897a5c4469b6c716f24ae40875cdf767d1d403d1986c44b7cd1c613',
  report: '804a9647002690b02f6138b7e62ba6064b6e8f1b8f32b840365ead8a81bc4109',
  certification: '73f3eb26241fabe47f317c83d39306369cd83e3329482bdf39216edcb033b41d'
}

describe.skipIf(sep !== '/')('export known answer of a package holding companion Captures', () => {
  let tempDir: string
  let zip: Map<string, Buffer>
  const zone = process.env.TZ
  const lifecycle = createCaptureLifecycle({
    selectorLifecycle: createSelectorLifecycle({ emitRematched: () => {} }),
    fetchTlsCertChain: async (url) => ({
      url,
      refetchedAt: '2026-12-30T10:00:05.000Z',
      error: 'no network in this test'
    }),
    egressIsDirect: () => true
  })

  beforeAll(() => {
    process.env.TZ = 'UTC'
  })

  afterAll(() => {
    if (zone === undefined) delete process.env.TZ
    else process.env.TZ = zone
  })

  beforeEach(async () => {
    vi.useFakeTimers({ toFake: ['Date'], now: new Date('2026-12-30T09:00:00.000Z') })
    vi.spyOn(Date.prototype, 'toLocaleString').mockImplementation(function (this: Date) {
      return `local time of ${this.toISOString()}`
    })
    ids.reset()
    tempDir = mkdtempSync(join(tmpdir(), 'bb-export-companion-known-answer-'))
    vi.spyOn(signingKey, 'getPublicKeyPem').mockReturnValue(PUBLIC_KEY)
    vi.spyOn(signingKey, 'signEntryHash').mockImplementation(standInSignature)
    vi.spyOn(entrySignature, 'verifyEntrySignature').mockImplementation(
      (entryHash, signature, publicKeyPem) =>
        publicKeyPem === PUBLIC_KEY && signature === standInSignature(entryHash)
    )
    writeFileSync(join(tempDir, 'installation-id'), 'installation-known-answer-companion')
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
    zip = await exportCompanionCase()
  })

  afterEach(() => {
    closeDatabase()
    resetInstallationId()
    vi.restoreAllMocks()
    vi.useRealTimers()
    rmSync(tempDir, { recursive: true, force: true })
  })

  async function admit(
    caseId: string,
    slug: string,
    overrides: Partial<CompanionAdmissionRequest> = {}
  ): Promise<string> {
    const outcome = await lifecycle.admit(
      companionRequest(caseId, {
        url: `https://ferrylog.example/${slug}`,
        title: `Companion ${slug}`,
        ...overrides
      })
    )
    if (!outcome.ok) throw new Error(`the Capture was refused: ${JSON.stringify(outcome)}`)
    return outcome.capture.id
  }

  async function exportCompanionCase(): Promise<Map<string, Buffer>> {
    const { id: caseId } = createCase({ name: 'Ferry Line', description: 'Companion Captures' })
    ensureCaseDir(caseId)
    initManifest(join(getStorageRoot(), caseId))
    const complete = await admit(caseId, 'schedule')
    await admit(caseId, 'notices', {
      timestamp: '2026-12-30T10:02:00.000Z',
      screenshot: undefined,
      pdf: undefined,
      inventory: {
        ...companionRequest(caseId).inventory,
        screenshot: { present: false, reason: 'turned-off' },
        pdf: { present: false, reason: 'failed' }
      },
      scrollToLoad: { requested: false, ran: false, scrollLockLifted: false }
    })
    vi.setSystemTime(new Date('2026-12-30T10:03:00.000Z'))
    expect((await lifecycle.duplicate(complete)).status).toBe('duplicated')
    vi.setSystemTime(new Date('2026-12-30T11:00:00.000Z'))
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

  const flat = (name: string): string => {
    const bytes = zip.get(name)
    if (!bytes) throw new Error(`no ${name} in the package`)
    return bytes.toString('utf-8').replace(/\s+/g, ' ')
  }

  it('pins VERIFY.md, report.html and certification.html', () => {
    expect({
      verifyRunbook: sha256(zip.get(PACKAGE_ROOT_FILES.verifyRunbook)!),
      report: sha256(zip.get(PACKAGE_ROOT_FILES.report)!),
      certification: sha256(zip.get(PACKAGE_ROOT_FILES.certification)!)
    }).toEqual(ANSWERS)
  })

  it('verifies, with no check failing', () => {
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

  it('says once in each of the three documents what the method means', () => {
    const report = flat(PACKAGE_ROOT_FILES.report)
    const meaning =
      "taken through the Birdbrain Companion in the Operator's own browser, after the page had loaded"
    expect(flat(PACKAGE_ROOT_FILES.verifyRunbook).split('has `method: "companion"`')).toHaveLength(
      2
    )
    expect(report.split(meaning)).toHaveLength(2)
    expect(flat(PACKAGE_ROOT_FILES.certification).split(meaning)).toHaveLength(2)
    expect(report).toContain('<strong>Screenshot:</strong> not taken: the setting for screenshots')
    expect(report).not.toContain('offered as a set of sources and pinned')
  })
})
