import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs'
import { join } from 'path'
import { tmpdir } from 'os'
import { initStorage, ensureCaseDir } from '@main/services/storage'
import { initDatabase, closeDatabase, getDb } from '@main/services/db/core'
import { createCase } from '@main/services/db/caseRepo'
import { initManifest, readEntries, verifyManifestChain } from '@main/services/manifest'
import { initSettings, updateSettings } from '@main/services/settings'
import { initInstallationId, resetInstallationId } from '@main/services/installationId'
import { createCaptureLifecycle } from '@main/services/captureLifecycle'
import type { SelectorLifecycle } from '@main/services/selectorLifecycle'
import { ManifestEntrySchema } from '@shared/schemas'
import { MANIFEST_FILENAME } from '@shared/constants'
import { companionRequest } from '../../helpers/companionAdmission'

// The known answer for the signed entry and the row of a `companion` Capture (#2380; Companion
// design, D12), for one with every file taken while the Egress was Direct, and one with the
// screenshot turned off, the PDF failed and no scrolling asked for while it was not.
//
// The bodies are written out from D12, and the file hashes and the two entry hashes were computed
// outside this repository's code, over each body's JSON with its keys sorted. So a change to any
// field, or to which fields there are, fails here. The ids are fixed by the mock below; only the
// signature differs on every run, and the chain check covers it. Content is invented.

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

const CASE_ID = '00000000-0000-4000-8000-000000000001'
const COMPLETE_ID = '00000000-0000-4000-8000-000000000002'
const PARTIAL_ID = '00000000-0000-4000-8000-000000000003'
const INSTALLATION_ID = 'installation-known-answer-companion'

const CONTENT_HASH = 'df01a15593f060c250de831ed11cd66ba16e24c9aa7bd734a32fa6256ba07bbc'
const TEXT_HASH = 'e1d4f9a97806915250e33f536ee1e1be6dafdb15869bf96b4016ff755015795c'
const SCREENSHOT_HASH = 'a6a7811690f38da5260ff0af868428152bb4a787bb19e5c33f646428044d23a2'
const PDF_HASH = 'df1f4faf1861b8d24df1f59ff5a791018f916772b12fcf1b0fae57edfedb402f'
const COMPLETE_ENTRY_HASH = '2dcedefabde71e36e5bff0f4b9fa20e6c3c467585e28078f4f89f205da040c1c'
const PARTIAL_ENTRY_HASH = '50e99a26372e57620980aa38e8b5fa46afd36768e99f1752aba1c8948bc5c19a'

const TLS = {
  url: 'https://example.com/companion',
  refetchedAt: '2026-12-30T10:00:05.000Z',
  chain: [
    {
      subject: 'CN=example.com',
      issuer: 'CN=Example Issuing CA',
      validFrom: '2026-01-01T00:00:00.000Z',
      validTo: '2027-01-01T00:00:00.000Z',
      fingerprint256: 'AB:CD',
      serialNumber: '01',
      subjectAltNames: ['example.com']
    }
  ]
}
const SHARED = {
  type: 'capture',
  caseId: CASE_ID,
  url: 'https://example.com/companion',
  timestamp: '2026-12-30T10:00:00.000Z',
  contentHash: CONTENT_HASH,
  textHash: TEXT_HASH,
  method: 'companion',
  boundTlsAbsent: 'not-recorded',
  sizeBytes: 35,
  operatorId: INSTALLATION_ID,
  operatorName: 'Known Answer Operator',
  toolVersion: '0.0.0-known-answer',
  schemaVersion: 8,
  signature: expect.any(String)
}
const MHTML = { present: true, pinnedImages: 0, pinnedImagesNotLoaded: 0 }
const NO_RECORD = { present: false, reason: 'page-not-recorded' }

const COMPLETE_ENTRY = {
  ...SHARED,
  captureId: COMPLETE_ID,
  screenshotHash: SCREENSHOT_HASH,
  pdfHash: PDF_HASH,
  tls: TLS,
  exhibitNumber: 1,
  inventory: {
    mhtml: MHTML,
    transactionRecord: NO_RECORD,
    screenshot: {
      present: true,
      scaled: false,
      truncated: true,
      trimmed: false,
      contentWidth: 1184,
      contentHeight: 40000,
      width: 1184,
      height: 16384
    },
    pdf: { present: true, afterCollection: true }
  },
  scrollToLoad: {
    requested: true,
    ran: true,
    outcome: 'stopped-growing',
    endHeight: 40000,
    scrollLockLifted: false
  },
  index: 0,
  prevHash: '',
  entryHash: COMPLETE_ENTRY_HASH
}
const PARTIAL_ENTRY = {
  ...SHARED,
  captureId: PARTIAL_ID,
  tlsSkipped: 'egress-not-direct',
  exhibitNumber: 2,
  inventory: {
    mhtml: MHTML,
    transactionRecord: NO_RECORD,
    screenshot: { present: false, reason: 'turned-off' },
    pdf: { present: false, reason: 'failed' }
  },
  scrollToLoad: { requested: false, ran: false, scrollLockLifted: false },
  index: 1,
  prevHash: COMPLETE_ENTRY_HASH,
  entryHash: PARTIAL_ENTRY_HASH
}

// The columns a `companion` row sets that no other column repeats, and those it must leave empty.
const SHARED_ROW = {
  method: 'companion',
  hash: CONTENT_HASH,
  text_hash: TEXT_HASH,
  bound_tls_absent: 'not-recorded',
  browser_version: 'Chrome/159.0.0.0',
  user_agent: 'Mozilla/5.0 (X11; Linux x86_64) Chrome/159.0.0.0',
  extension_version: '1.4.0',
  http_status: null,
  headers: '{}',
  bound_tls: null,
  transaction_record_hash: null,
  persona_id: null
}

describe('the signed entry and row of a companion Capture', () => {
  let tempDir: string

  beforeEach(async () => {
    ids.reset()
    tempDir = mkdtempSync(join(tmpdir(), 'birdbrain-companion-entry-'))
    writeFileSync(join(tempDir, 'installation-id'), INSTALLATION_ID)
    initStorage(join(tempDir, 'captures'))
    initSettings(tempDir)
    updateSettings({ operatorName: 'Known Answer Operator', ignoredUrlPatterns: [] })
    resetInstallationId()
    initInstallationId(tempDir)
    await initDatabase(':memory:')
    expect(createCase({ name: 'Companion' }).id).toBe(CASE_ID)
    ensureCaseDir(CASE_ID)
    initManifest(join(tempDir, 'captures', CASE_ID))
  })

  afterEach(() => {
    closeDatabase()
    resetInstallationId()
    rmSync(tempDir, { recursive: true, force: true })
  })

  it('match the answers written from the design', async () => {
    let egressIsDirect = true
    const lifecycle = createCaptureLifecycle({
      selectorLifecycle: { runActiveSelectorsForCapture: vi.fn() } as unknown as SelectorLifecycle,
      fetchTlsCertChain: async () => TLS,
      egressIsDirect: () => egressIsDirect
    })
    const complete = await lifecycle.admit(companionRequest(CASE_ID))
    egressIsDirect = false
    const { inventory } = companionRequest(CASE_ID)
    const partial = await lifecycle.admit(
      companionRequest(CASE_ID, {
        screenshot: undefined,
        pdf: undefined,
        inventory: {
          ...inventory,
          screenshot: { present: false, reason: 'turned-off' },
          pdf: { present: false, reason: 'failed' }
        },
        scrollToLoad: { requested: false, ran: false, scrollLockLifted: false }
      })
    )
    expect([complete.ok, partial.ok]).toEqual([true, true])

    const caseDir = join(tempDir, 'captures', CASE_ID)
    const entries = readEntries(readFileSync(join(caseDir, MANIFEST_FILENAME), 'utf8'))
    expect(entries).toStrictEqual([COMPLETE_ENTRY, PARTIAL_ENTRY])
    for (const entry of entries) expect(ManifestEntrySchema.safeParse(entry).success).toBe(true)
    expect(verifyManifestChain(caseDir).valid).toBe(true)

    const row = getDb().prepare('SELECT * FROM captures WHERE id = ?')
    expect(row.get(COMPLETE_ID)).toMatchObject({
      ...SHARED_ROW,
      screenshot_hash: SCREENSHOT_HASH,
      screenshot_path: `${CASE_ID}/${COMPLETE_ID}.png`,
      pdf_hash: PDF_HASH,
      entry_hash: COMPLETE_ENTRY_HASH
    })
    expect(row.get(PARTIAL_ID)).toMatchObject({
      ...SHARED_ROW,
      screenshot_hash: null,
      screenshot_path: null,
      pdf_hash: null,
      tls_cert_chain: null,
      entry_hash: PARTIAL_ENTRY_HASH
    })
  })
})
