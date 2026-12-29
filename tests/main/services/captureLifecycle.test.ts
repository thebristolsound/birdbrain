import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import {
  mkdtempSync,
  rmSync,
  existsSync,
  readFileSync,
  chmodSync,
  mkdirSync,
  writeFileSync
} from 'fs'
import { join } from 'path'
import { tmpdir } from 'os'
import { Readable } from 'stream'
import { createHash, randomUUID } from 'crypto'
import { initStorage, ensureCaseDir, getStorageRoot } from '@main/services/storage'
import { initDatabase, closeDatabase, getDb } from '@main/services/db/core'
import { createCase } from '@main/services/db/caseRepo'
import * as caseRepoModule from '@main/services/db/caseRepo'
import * as captureRepo from '@main/services/db/captureRepo'
import { getCapture, insertCapture, listCaptures } from '@main/services/db/captureRepo'
import {
  initManifest,
  verifyManifestChain,
  appendManifestEntry,
  getManifestHead,
  type ManifestImportEntry
} from '@main/services/manifest'
import * as manifestModule from '@main/services/manifest'
import { createCaptureStore, StagedRestoreError } from '@main/services/captureStore'
import type { CaptureStore } from '@main/services/captureStore'
import type { BatchDeleteOutcome } from '@shared/ipc'
import type { Capture } from '@shared/types'
import { buildSyntheticToken } from '../../helpers/timestampFixtures'
import { memberChainPath } from '../../../src/packages/evidence-package-layout/index'
import { appendFutureEntry } from '../../helpers/futureManifestEntry'
import {
  ENGINE_BOUND_TLS,
  ENGINE_FILES,
  ENGINE_HASHES,
  ENGINE_INVENTORY
} from '../../helpers/captureEnginePackage'
import {
  ENGINE_ENTRY_FIELDS,
  ENGINE_ENTRY_FIELDS_WITHOUT_FILES,
  seedEngineCapture
} from '../../helpers/captureEngineCapture'
import { BoundTlsSchema, CaptureInventorySchema, ManifestEntrySchema } from '@shared/schemas'
import { canonicalStringify } from '@shared/verify'
import {
  acquiredIds,
  confirmedIdResolver,
  createCaptureLifecycle,
  BatchCrossCaseError,
  UnconfirmedExhibitIdError,
  verifyCapture
} from '@main/services/captureLifecycle'
import type { AdmissionRequest } from '@main/services/captureLifecycle'
import { createTimestampWorker } from '@main/services/timestampWorker'
import { OperatorNameRequiredError } from '@main/services/operatorName'
import { createSessionService } from '@main/services/session'
import type { SessionService } from '@main/services/session'
import { setAutoCapturePolicy, updateCase } from '@main/services/db/caseRepo'
import type { CaptureEvent } from '@shared/types'
import { IMPORT_ID_MAP_FILENAME, MAX_SCREENSHOT_SIZE } from '@shared/constants'
import { exportCaseArchive, importCaseArchive } from '@main/services/caseArchive'
import { scanUnreconciledDeletions } from '@main/services/deletionReconciliation'
import type { SelectorLifecycle } from '@main/services/selectorLifecycle'
import { initInstallationId, resetInstallationId } from '@main/services/installationId'
import { initSettings, updateSettings } from '@main/services/settings'
import {
  disposeLogger,
  flushSync as flushLogger,
  initLogger,
  readRecentEntries
} from '@main/services/logger'
import * as searchFieldRepo from '@main/services/db/searchFieldRepo'
import { getExhibitSearchBuild } from '@main/services/db/searchFieldRepo'
import { saveAnnotations, upsertPin } from '@main/services/annotations'
import { addTagToCapture, createTag } from '@main/services/db/tagRepo'
import { createNote, getNote } from '@main/services/db/noteRepo'

// Keep ingest tests hermetic: the corroboration-only TLS re-fetch (#123) would
// otherwise open a real socket to https://example.com on every ingest. Default
// it to "nothing to corroborate" (null); the dedicated #123 tests below inject
// their own stub via createCaptureLifecycle({ fetchTlsCertChain }).
vi.mock('@main/services/tlsCertChain', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@main/services/tlsCertChain')>()
  return { ...actual, fetchCertChain: vi.fn(async () => null) }
})

// Flushes the setImmediate queue so post-capture work scheduled by
// runPostCaptureWork has time to run before we assert.
function flushImmediate(): Promise<void> {
  return new Promise<void>((resolve) => setImmediate(resolve))
}

// Every key a `deletion` entry from the lifecycle carries, reason included.
const DELETION_ENTRY_KEYS = [
  'captureId',
  'caseId',
  'contentHash',
  'entryHash',
  'index',
  'operatorId',
  'operatorName',
  'prevHash',
  'reason',
  'schemaVersion',
  'signature',
  'timestamp',
  'toolVersion',
  'type'
]

function buildIngestParams(
  caseId: string,
  body: Buffer | Readable,
  overrides: Record<string, unknown> = {}
) {
  const stream = Buffer.isBuffer(body) ? Readable.from([body]) : body
  return {
    caseId,
    url: 'https://example.com',
    title: 'Example',
    timestamp: '2026-04-05T12:00:00.000Z',
    stream: stream as unknown as ReadableStream<Uint8Array>,
    textContent: 'hello extracted text',
    headers: { 'content-type': 'text/html' },
    browserVersion: 'Chrome/120',
    userAgent: 'Mozilla/5.0',
    httpStatus: 200,
    extensionVersion: '0.1.0',
    operatorId: 'op-1',
    operatorName: 'Smith',
    toolVersion: '0.1.0',
    ...overrides
  }
}

describe('createCaptureLifecycle.ingest', () => {
  let tempDir: string
  let caseId: string
  let selectorStub: SelectorLifecycle
  let runActive: ReturnType<typeof vi.fn>

  beforeEach(async () => {
    tempDir = mkdtempSync(join(tmpdir(), 'birdbrain-lifecycle-'))
    initStorage(join(tempDir, 'captures'))
    // Ingest reads the Egress to decide the TLS re-fetch (ADR-0032).
    initSettings(tempDir)
    await initDatabase(':memory:')
    caseId = createCase({ name: 'Lifecycle' }).id
    ensureCaseDir(caseId)
    initManifest(join(tempDir, 'captures', caseId))
    runActive = vi.fn()
    // Minimal SelectorLifecycle stub — captureLifecycle only ever calls
    // runActiveSelectorsForCapture on it; other methods are unused here.
    selectorStub = { runActiveSelectorsForCapture: runActive } as unknown as SelectorLifecycle
    initLogger(tempDir, 'capture-lifecycle-test-session')
  })

  afterEach(() => {
    disposeLogger()
    closeDatabase()
    rmSync(tempDir, { recursive: true, force: true })
    vi.restoreAllMocks()
  })

  it('returns the ingested capture and inserts a manifest entry + DB row', async () => {
    const lifecycle = createCaptureLifecycle({ selectorLifecycle: selectorStub })
    const body = Buffer.from('From: <Saved by Chrome>\nContent-Type: multipart/related\n\nhello')
    const result = await lifecycle.ingest(buildIngestParams(caseId, body))

    expect(result.capture.format).toBe('mhtml')
    expect(result.capture.hash).toBe(result.contentHash)
    expect(getCapture(result.capture.id)?.id).toBe(result.capture.id)
    expect(verifyManifestChain(join(tempDir, 'captures', caseId)).valid).toBe(true)
  })

  it('records screenshotHash + textHash in the manifest body and DB, and the chain still verifies (#118)', async () => {
    const { createHash } = await import('crypto')
    const { readFileSync } = await import('fs')
    const lifecycle = createCaptureLifecycle({ selectorLifecycle: selectorStub })
    const screenshot = Buffer.from('PNG-screenshot-bytes')
    const textContent = 'hello extracted text'
    const { capture } = await lifecycle.ingest(
      buildIngestParams(caseId, Buffer.from('mhtml-body'), { screenshot, textContent })
    )

    const expectedScreenshotHash = createHash('sha256').update(screenshot).digest('hex')
    const expectedTextHash = createHash('sha256')
      .update(Buffer.from(textContent, 'utf-8'))
      .digest('hex')

    // DB mirror
    expect(getCapture(capture.id)?.screenshotHash).toBe(expectedScreenshotHash)
    expect(getCapture(capture.id)?.textHash).toBe(expectedTextHash)

    // Manifest body carries the same hashes and the chain verifies (entryHash +
    // signature cover the v2 body including the new fields).
    const manifestPath = join(tempDir, 'captures', caseId, 'manifest.jsonl')
    const lines = readFileSync(manifestPath, 'utf-8')
      .split('\n')
      .filter((l) => l.trim().length > 0)
    const captureEntry = JSON.parse(lines[lines.length - 1])
    expect(captureEntry.screenshotHash).toBe(expectedScreenshotHash)
    expect(captureEntry.textHash).toBe(expectedTextHash)
    expect(verifyManifestChain(join(tempDir, 'captures', caseId)).valid).toBe(true)
  })

  it('OMITS screenshotHash/textHash from the manifest body when absent (#118 backward-compat)', async () => {
    const { readFileSync } = await import('fs')
    const lifecycle = createCaptureLifecycle({ selectorLifecycle: selectorStub })
    const { capture } = await lifecycle.ingest(
      buildIngestParams(caseId, Buffer.from('mhtml-body'), { textContent: '' })
    )

    const manifestPath = join(tempDir, 'captures', caseId, 'manifest.jsonl')
    const lines = readFileSync(manifestPath, 'utf-8')
      .split('\n')
      .filter((l) => l.trim().length > 0)
    const captureEntry = JSON.parse(lines[lines.length - 1])
    // OMITTED, not '' / null — so legacy/no-artifact canonical bodies are unchanged.
    expect('screenshotHash' in captureEntry).toBe(false)
    expect('textHash' in captureEntry).toBe(false)
    expect(getCapture(capture.id)?.screenshotHash).toBeUndefined()
    expect(getCapture(capture.id)?.textHash).toBeUndefined()
    expect(verifyManifestChain(join(tempDir, 'captures', caseId)).valid).toBe(true)
  })

  it('persists headers to the DB and anchors them in the manifest body, chain still verifies (#119)', async () => {
    const { readFileSync } = await import('fs')
    const lifecycle = createCaptureLifecycle({ selectorLifecycle: selectorStub })
    const headers = { server: 'nginx', date: 'Wed, 21 Jun 2026 12:00:00 GMT' }
    const { capture } = await lifecycle.ingest(
      buildIngestParams(caseId, Buffer.from('mhtml-body'), { headers })
    )

    // (a) DB mirror
    expect(JSON.parse(getCapture(capture.id)!.headers!)).toEqual(headers)

    // (b) Manifest body carries the headers
    const manifestPath = join(tempDir, 'captures', caseId, 'manifest.jsonl')
    const lines = readFileSync(manifestPath, 'utf-8')
      .split('\n')
      .filter((l) => l.trim().length > 0)
    const captureEntry = JSON.parse(lines[lines.length - 1])
    expect(captureEntry.headers).toEqual(headers)
    // (d) specific keys survive server→lifecycle→manifest
    expect(captureEntry.headers.server).toBe('nginx')
    expect(captureEntry.headers.date).toBe('Wed, 21 Jun 2026 12:00:00 GMT')

    // (c) chain re-verifies (recomputed entryHash + signature cover the headers)
    expect(verifyManifestChain(join(tempDir, 'captures', caseId)).valid).toBe(true)
  })

  it('OMITS headers from the manifest body when empty, keeping v1-equivalent entries (#119)', async () => {
    const { readFileSync } = await import('fs')
    const lifecycle = createCaptureLifecycle({ selectorLifecycle: selectorStub })
    const { capture } = await lifecycle.ingest(
      buildIngestParams(caseId, Buffer.from('mhtml-body'), { headers: {} })
    )

    const manifestPath = join(tempDir, 'captures', caseId, 'manifest.jsonl')
    const lines = readFileSync(manifestPath, 'utf-8')
      .split('\n')
      .filter((l) => l.trim().length > 0)
    const captureEntry = JSON.parse(lines[lines.length - 1])
    // OMITTED from the signed body, not {} / null — so headerless canonical
    // bodies (and their chain hashes) are unchanged from v1.
    expect('headers' in captureEntry).toBe(false)
    expect(capture.id).toBeTruthy()
    expect(verifyManifestChain(join(tempDir, 'captures', caseId)).valid).toBe(true)
  })

  it('signs the inventory and Scroll-to-load record it is given, at schema 6, and mirrors both', async () => {
    const lifecycle = createCaptureLifecycle({ selectorLifecycle: selectorStub })
    const { inventory, scrollToLoad } = ENGINE_ENTRY_FIELDS_WITHOUT_FILES
    const { capture } = await lifecycle.ingest(
      buildIngestParams(caseId, Buffer.from('mhtml-body'), {
        screenshot: Buffer.from('PNG-screenshot-bytes'),
        method: 'background',
        inventory,
        scrollToLoad
      })
    )

    const lines = readFileSync(join(tempDir, 'captures', caseId, 'manifest.jsonl'), 'utf-8')
      .split('\n')
      .filter((l) => l.trim().length > 0)
    const captureEntry = JSON.parse(lines[lines.length - 1])
    expect(captureEntry).toMatchObject({ inventory, scrollToLoad, schemaVersion: 6 })
    expect(ManifestEntrySchema.safeParse(captureEntry).success).toBe(true)
    const row = getCapture(capture.id)!
    expect(row.inventory).toEqual(inventory)
    expect(row.scrollToLoad).toEqual(scrollToLoad)
    expect(verifyManifestChain(join(tempDir, 'captures', caseId)).valid).toBe(true)
  })

  // Step 9 of docs/plans/2026-10-10-capture-engine-first-slice.md.
  it('stores the Transaction Record under the id it is given, signs its hash and Bound TLS Details, and mirrors them', async () => {
    const lifecycle = createCaptureLifecycle({ selectorLifecycle: selectorStub })
    const inventory = CaptureInventorySchema.parse({
      ...ENGINE_INVENTORY,
      pdf: { present: false, reason: 'not-taken' }
    })
    const boundTls = BoundTlsSchema.parse(ENGINE_BOUND_TLS)
    const { capture } = await lifecycle.ingest(
      buildIngestParams(caseId, Buffer.from('mhtml-body'), {
        captureId: 'named-by-the-render',
        screenshot: Buffer.from('PNG-screenshot-bytes'),
        method: 'background',
        inventory,
        scrollToLoad: ENGINE_ENTRY_FIELDS.scrollToLoad,
        transactionRecord: ENGINE_FILES.transactionRecord,
        boundTls
      })
    )

    expect(capture.id).toBe('named-by-the-render')
    const lines = readFileSync(join(tempDir, 'captures', caseId, 'manifest.jsonl'), 'utf-8')
      .split('\n')
      .filter((l) => l.trim().length > 0)
    const captureEntry = JSON.parse(lines[lines.length - 1])
    const parsed = ManifestEntrySchema.safeParse(captureEntry)
    expect(parsed.success ? [] : parsed.error.issues).toEqual([])
    expect(captureEntry).toMatchObject({
      captureId: 'named-by-the-render',
      transactionRecordHash: ENGINE_HASHES.transactionRecord,
      boundTls,
      schemaVersion: 6
    })
    expect(
      readFileSync(join(tempDir, 'captures', caseId, 'named-by-the-render.warc.gz')).equals(
        ENGINE_FILES.transactionRecord
      )
    ).toBe(true)
    const row = getCapture(capture.id)!
    expect(row.transactionRecordHash).toBe(ENGINE_HASHES.transactionRecord)
    expect(row.boundTls).toEqual(boundTls)
    expect(row.boundTlsAbsent).toBeUndefined()
    await expect(lifecycle.verify(capture.id)).resolves.toMatchObject({ status: 'verified' })
  })

  // Step 10 of docs/plans/2026-10-10-capture-engine-first-slice.md.
  it('stores the PDF under the Capture id, signs its hash, and mirrors it', async () => {
    const lifecycle = createCaptureLifecycle({ selectorLifecycle: selectorStub })
    const inventory = CaptureInventorySchema.parse({
      ...ENGINE_INVENTORY,
      transactionRecord: { present: false, reason: 'failed' }
    })
    const { capture } = await lifecycle.ingest(
      buildIngestParams(caseId, Buffer.from('mhtml-body'), {
        captureId: 'printed-by-the-render',
        screenshot: Buffer.from('PNG-screenshot-bytes'),
        method: 'background',
        inventory,
        scrollToLoad: ENGINE_ENTRY_FIELDS.scrollToLoad,
        boundTlsAbsent: 'not-recorded',
        pdf: ENGINE_FILES.pdf
      })
    )

    const lines = readFileSync(join(tempDir, 'captures', caseId, 'manifest.jsonl'), 'utf-8')
      .split('\n')
      .filter((l) => l.trim().length > 0)
    const captureEntry = JSON.parse(lines[lines.length - 1])
    const parsed = ManifestEntrySchema.safeParse(captureEntry)
    expect(parsed.success ? [] : parsed.error.issues).toEqual([])
    expect(captureEntry).toMatchObject({
      captureId: 'printed-by-the-render',
      pdfHash: ENGINE_HASHES.pdf,
      inventory: { pdf: { present: true, afterCollection: true } },
      schemaVersion: 6
    })
    expect(captureEntry).not.toHaveProperty('transactionRecordHash')
    expect(
      readFileSync(join(tempDir, 'captures', caseId, 'printed-by-the-render.pdf')).equals(
        ENGINE_FILES.pdf
      )
    ).toBe(true)
    expect(getCapture(capture.id)!.pdfHash).toBe(ENGINE_HASHES.pdf)
    await expect(lifecycle.verify(capture.id)).resolves.toMatchObject({ status: 'verified' })
  })

  // Finding 6 of the review of #2000: ingest signed what it was given, so a pair the strict
  // schema refuses reached the chain and broke it.
  it('refuses, and writes nothing, an entry the strict schema refuses, before signing it', async () => {
    const lifecycle = createCaptureLifecycle({ selectorLifecycle: selectorStub })
    const manifestPath = join(tempDir, 'captures', caseId, 'manifest.jsonl')
    const before = existsSync(manifestPath) ? readFileSync(manifestPath, 'utf-8') : ''
    // A PDF the inventory says is absent: `pdfHash` without `inventory.pdf.present`.
    const inventory = CaptureInventorySchema.parse({
      ...ENGINE_INVENTORY,
      transactionRecord: { present: false, reason: 'failed' },
      pdf: { present: false, reason: 'failed' }
    })
    await expect(
      lifecycle.ingest(
        buildIngestParams(caseId, Buffer.from('mhtml-body'), {
          captureId: 'mismatched',
          screenshot: Buffer.from('PNG-screenshot-bytes'),
          method: 'background',
          inventory,
          scrollToLoad: ENGINE_ENTRY_FIELDS.scrollToLoad,
          boundTlsAbsent: 'not-recorded',
          pdf: ENGINE_FILES.pdf
        })
      )
    ).rejects.toThrow(/The capture entry fails the strict schema, so it was not signed: pdfHash/)
    expect(existsSync(manifestPath) ? readFileSync(manifestPath, 'utf-8') : '').toBe(before)
    expect(getCapture('mismatched')).toBeUndefined()
    for (const type of ['mhtml', 'png', 'pdf', 'txt']) {
      expect(existsSync(join(tempDir, 'captures', caseId, `mismatched.${type}`)), type).toBe(false)
    }
  })

  it('writes no PDF file and signs no hash when given no PDF', async () => {
    const lifecycle = createCaptureLifecycle({ selectorLifecycle: selectorStub })
    const { capture } = await lifecycle.ingest(
      buildIngestParams(caseId, Buffer.from('mhtml-body'), { captureId: 'not-printed' })
    )
    expect(existsSync(join(tempDir, 'captures', caseId, 'not-printed.pdf'))).toBe(false)
    expect(getCapture(capture.id)!.pdfHash).toBeUndefined()
    const lines = readFileSync(join(tempDir, 'captures', caseId, 'manifest.jsonl'), 'utf-8')
      .split('\n')
      .filter((l) => l.trim().length > 0)
    expect(JSON.parse(lines[lines.length - 1])).not.toHaveProperty('pdfHash')
  })

  it('OMITS the inventory and Scroll-to-load record when given neither, below schema 6', async () => {
    const lifecycle = createCaptureLifecycle({ selectorLifecycle: selectorStub })
    const { capture } = await lifecycle.ingest(buildIngestParams(caseId, Buffer.from('mhtml-body')))

    const lines = readFileSync(join(tempDir, 'captures', caseId, 'manifest.jsonl'), 'utf-8')
      .split('\n')
      .filter((l) => l.trim().length > 0)
    const captureEntry = JSON.parse(lines[lines.length - 1])
    expect('inventory' in captureEntry).toBe(false)
    expect('scrollToLoad' in captureEntry).toBe(false)
    expect(captureEntry.schemaVersion).toBeLessThan(6)
    const row = getDb()
      .prepare('SELECT inventory, scroll_to_load FROM captures WHERE id = ?')
      .get(capture.id)
    expect(row).toEqual({ inventory: null, scroll_to_load: null })
  })

  it('anchors the HTTP status in the manifest body and mirrors it on the row (#797)', async () => {
    const { readFileSync } = await import('fs')
    const lifecycle = createCaptureLifecycle({ selectorLifecycle: selectorStub })
    const { capture } = await lifecycle.ingest(
      buildIngestParams(caseId, Buffer.from('mhtml-body'), { httpStatus: 404 })
    )

    // The row and the entry come from ONE derivation, so for a capture this
    // build ingests the report prints exactly what the chain attests. Rows
    // written before R7 are outside that guarantee (src/shared/httpStatus.ts).
    expect(getCapture(capture.id)!.httpStatus).toBe(404)
    const manifestPath = join(tempDir, 'captures', caseId, 'manifest.jsonl')
    const lines = readFileSync(manifestPath, 'utf-8')
      .split('\n')
      .filter((l) => l.trim().length > 0)
    const captureEntry = JSON.parse(lines[lines.length - 1])
    expect(captureEntry.httpStatus).toBe(404)
    expect(verifyManifestChain(join(tempDir, 'captures', caseId)).valid).toBe(true)
  })

  it('OMITS an unrecorded HTTP status from both the entry and the row (#797)', async () => {
    const { readFileSync } = await import('fs')
    const lifecycle = createCaptureLifecycle({ selectorLifecycle: selectorStub })
    // 0 is what the wire schema coerces a missing httpStatus field to, and 900
    // is not a status at all. Neither is written as a claim: the entry keeps
    // its pre-R7 canonical body and the row records nothing to display.
    for (const httpStatus of [0, 900]) {
      const { capture } = await lifecycle.ingest(
        buildIngestParams(caseId, Buffer.from('mhtml-body'), { httpStatus })
      )
      expect(getCapture(capture.id)!.httpStatus).toBeUndefined()
      const lines = readFileSync(join(tempDir, 'captures', caseId, 'manifest.jsonl'), 'utf-8')
        .split('\n')
        .filter((l) => l.trim().length > 0)
      const captureEntry = JSON.parse(lines[lines.length - 1])
      expect('httpStatus' in captureEntry).toBe(false)
    }
    expect(verifyManifestChain(join(tempDir, 'captures', caseId)).valid).toBe(true)
  })

  it('anchors a final URL only when the acquiring path supplies one (#797)', async () => {
    const { readFileSync } = await import('fs')
    const lifecycle = createCaptureLifecycle({ selectorLifecycle: selectorStub })
    const entryAfter = async (overrides: Record<string, unknown>) => {
      await lifecycle.ingest(buildIngestParams(caseId, Buffer.from('mhtml-body'), overrides))
      const lines = readFileSync(join(tempDir, 'captures', caseId, 'manifest.jsonl'), 'utf-8')
        .split('\n')
        .filter((l) => l.trim().length > 0)
      return JSON.parse(lines[lines.length - 1])
    }

    expect((await entryAfter({ finalUrl: 'https://example.com/landing' })).finalUrl).toBe(
      'https://example.com/landing'
    )
    // No final URL, and the empty string a caller might pass for "none": the
    // entry must carry no claim at all rather than an empty one.
    expect('finalUrl' in (await entryAfter({}))).toBe(false)
    expect('finalUrl' in (await entryAfter({ finalUrl: '' }))).toBe(false)
    expect(verifyManifestChain(join(tempDir, 'captures', caseId)).valid).toBe(true)
  })

  it('persists the TLS cert chain on the DB row, anchors it in the manifest body, and the chain still verifies (#123)', async () => {
    const { readFileSync } = await import('fs')
    const tls = {
      url: 'https://example.com',
      refetchedAt: '2026-04-05T12:00:05.000Z',
      chain: [
        {
          subject: 'CN=example.com',
          issuer: 'CN=Example CA',
          validFrom: 'Jan  1 00:00:00 2026 GMT',
          validTo: 'Jan  1 00:00:00 2027 GMT',
          fingerprint256: 'AA:BB:CC',
          serialNumber: '01',
          subjectAltNames: ['DNS:example.com', 'DNS:www.example.com']
        }
      ]
    }
    const fetchTlsCertChain = vi.fn(async () => tls)
    const lifecycle = createCaptureLifecycle({ selectorLifecycle: selectorStub, fetchTlsCertChain })
    const { capture } = await lifecycle.ingest(buildIngestParams(caseId, Buffer.from('mhtml-body')))

    // (a) re-fetcher was invoked with the captured URL
    expect(fetchTlsCertChain).toHaveBeenCalledWith('https://example.com')

    // (b) DB mirror carries the parsed chain
    expect(getCapture(capture.id)?.tlsCertChain).toEqual(tls)

    // (c) manifest body anchors the chain and the signed chain still verifies
    const manifestPath = join(tempDir, 'captures', caseId, 'manifest.jsonl')
    const lines = readFileSync(manifestPath, 'utf-8')
      .split('\n')
      .filter((l) => l.trim().length > 0)
    const captureEntry = JSON.parse(lines[lines.length - 1])
    expect(captureEntry.tls).toEqual(tls)
    expect(verifyManifestChain(join(tempDir, 'captures', caseId)).valid).toBe(true)
  })

  it('records a fail-soft TLS error marker without failing the capture (#123)', async () => {
    const tls = {
      url: 'https://example.com',
      refetchedAt: '2026-04-05T12:00:05.000Z',
      error: 'connect ECONNREFUSED'
    }
    const fetchTlsCertChain = vi.fn(async () => tls)
    const lifecycle = createCaptureLifecycle({ selectorLifecycle: selectorStub, fetchTlsCertChain })
    const { capture } = await lifecycle.ingest(buildIngestParams(caseId, Buffer.from('mhtml-body')))

    expect(getCapture(capture.id)?.tlsCertChain).toEqual(tls)
    expect(verifyManifestChain(join(tempDir, 'captures', caseId)).valid).toBe(true)
  })

  it('never fails the capture when the TLS re-fetcher itself throws (#123 fail-soft)', async () => {
    const fetchTlsCertChain = vi.fn(async () => {
      throw new Error('boom')
    })
    const lifecycle = createCaptureLifecycle({ selectorLifecycle: selectorStub, fetchTlsCertChain })
    const { capture } = await lifecycle.ingest(buildIngestParams(caseId, Buffer.from('mhtml-body')))

    expect(capture.id).toBeTruthy()
    expect(getCapture(capture.id)?.tlsCertChain).toBeUndefined()
    expect(verifyManifestChain(join(tempDir, 'captures', caseId)).valid).toBe(true)
  })

  describe('under an Egress that is not Direct (ADR-0032)', () => {
    function lastEntry(): Record<string, unknown> {
      const lines = readFileSync(join(tempDir, 'captures', caseId, 'manifest.jsonl'), 'utf-8')
        .split('\n')
        .filter((l) => l.trim().length > 0)
      return JSON.parse(lines[lines.length - 1])
    }

    it('records the kind, label and user agent of a rendered capture, and skips the re-fetch', async () => {
      const fetchTlsCertChain = vi.fn(async () => null)
      const lifecycle = createCaptureLifecycle({
        selectorLifecycle: selectorStub,
        fetchTlsCertChain,
        egressIsDirect: () => false
      })
      await lifecycle.ingest(
        buildIngestParams(caseId, Buffer.from('mhtml-body'), {
          method: 'background',
          egress: { kind: 'proxy', label: 'Lab tunnel' }
        })
      )

      expect(fetchTlsCertChain).not.toHaveBeenCalled()
      const entry = lastEntry()
      expect(entry).toMatchObject({
        egressKind: 'proxy',
        egressLabel: 'Lab tunnel',
        userAgent: 'Mozilla/5.0',
        tlsSkipped: 'egress-not-direct',
        schemaVersion: 5
      })
      expect(entry).not.toHaveProperty('tls')
      expect(verifyManifestChain(join(tempDir, 'captures', caseId)).valid).toBe(true)
    })

    it('records only the skipped re-fetch for a capture whose page did not go through it', async () => {
      const fetchTlsCertChain = vi.fn(async () => null)
      const lifecycle = createCaptureLifecycle({
        selectorLifecycle: selectorStub,
        fetchTlsCertChain,
        egressIsDirect: () => false
      })
      await lifecycle.ingest(buildIngestParams(caseId, Buffer.from('mhtml-body')))

      expect(fetchTlsCertChain).not.toHaveBeenCalled()
      const entry = lastEntry()
      expect(entry.tlsSkipped).toBe('egress-not-direct')
      for (const field of ['egressKind', 'egressLabel', 'userAgent', 'tls']) {
        expect(entry).not.toHaveProperty(field)
      }
      expect(verifyManifestChain(join(tempDir, 'captures', caseId)).valid).toBe(true)
    })

    it('records no skip for a page the re-fetch would not have reached', async () => {
      const lifecycle = createCaptureLifecycle({
        selectorLifecycle: selectorStub,
        egressIsDirect: () => false
      })
      await lifecycle.ingest(
        buildIngestParams(caseId, Buffer.from('mhtml-body'), { url: 'http://example.com/' })
      )
      expect(lastEntry()).not.toHaveProperty('tlsSkipped')
    })

    it('reads the installation setting when no Egress check is injected', async () => {
      updateSettings({
        egress: { kind: 'tor', proxyUrl: 'socks5://127.0.0.1:9150', label: '' }
      })
      const fetchTlsCertChain = vi.fn(async () => null)
      const lifecycle = createCaptureLifecycle({
        selectorLifecycle: selectorStub,
        fetchTlsCertChain
      })
      await lifecycle.ingest(buildIngestParams(caseId, Buffer.from('mhtml-body')))

      expect(fetchTlsCertChain).not.toHaveBeenCalled()
      expect(lastEntry().tlsSkipped).toBe('egress-not-direct')
    })

    it('skips the re-fetch while the saved Egress cannot be read', async () => {
      writeFileSync(join(tempDir, 'settings.json'), 'not json', 'utf-8')
      const fetchTlsCertChain = vi.fn(async () => null)
      const lifecycle = createCaptureLifecycle({
        selectorLifecycle: selectorStub,
        fetchTlsCertChain
      })
      await lifecycle.ingest(buildIngestParams(caseId, Buffer.from('mhtml-body')))

      expect(fetchTlsCertChain).not.toHaveBeenCalled()
      expect(lastEntry().tlsSkipped).toBe('egress-not-direct')
    })

    it('leaves a Direct capture exactly as before: the re-fetch runs and no Egress field is written', async () => {
      const fetchTlsCertChain = vi.fn(async () => null)
      const lifecycle = createCaptureLifecycle({
        selectorLifecycle: selectorStub,
        fetchTlsCertChain,
        egressIsDirect: () => true
      })
      await lifecycle.ingest(buildIngestParams(caseId, Buffer.from('mhtml-body')))

      expect(fetchTlsCertChain).toHaveBeenCalledWith('https://example.com')
      const entry = lastEntry()
      for (const field of ['egressKind', 'egressLabel', 'userAgent', 'tlsSkipped']) {
        expect(entry).not.toHaveProperty(field)
      }
      expect(entry.schemaVersion).not.toBe(5)
    })
  })

  it('OMITS the tls field from the manifest body when no cert chain is recorded (#123 backward-compat)', async () => {
    const { readFileSync } = await import('fs')
    // Default mocked fetcher returns null → nothing to corroborate.
    const lifecycle = createCaptureLifecycle({ selectorLifecycle: selectorStub })
    const { capture } = await lifecycle.ingest(buildIngestParams(caseId, Buffer.from('mhtml-body')))

    const manifestPath = join(tempDir, 'captures', caseId, 'manifest.jsonl')
    const lines = readFileSync(manifestPath, 'utf-8')
      .split('\n')
      .filter((l) => l.trim().length > 0)
    const captureEntry = JSON.parse(lines[lines.length - 1])
    // OMITTED, not null — so cert-less canonical bodies (and chain hashes) are
    // identical to pre-#123 entries.
    expect('tls' in captureEntry).toBe(false)
    expect(getCapture(capture.id)?.tlsCertChain).toBeUndefined()
    expect(verifyManifestChain(join(tempDir, 'captures', caseId)).valid).toBe(true)
  })

  it('records background method and supersedes link end-to-end', async () => {
    const lifecycle = createCaptureLifecycle({ selectorLifecycle: selectorStub })
    const original = await lifecycle.ingest(buildIngestParams(caseId, Buffer.from('original')))
    const params = buildIngestParams(caseId, Buffer.from('recaptured'), {
      method: 'background',
      supersedesCaptureId: original.capture.id,
      extensionVersion: undefined
    })
    const result = await lifecycle.ingest(params)
    expect(result.capture.method).toBe('background')
    expect(result.capture.supersedesCaptureId).toBe(original.capture.id)
    expect(result.capture.extensionVersion).toBeUndefined()
    expect(verifyManifestChain(join(tempDir, 'captures', caseId)).valid).toBe(true)
  })

  it('enqueues the ingested capture for trusted timestamping', async () => {
    const enqueueTimestamp = vi.fn()
    const lifecycle = createCaptureLifecycle({ selectorLifecycle: selectorStub, enqueueTimestamp })
    const body = Buffer.from('mhtml-body')
    const { capture } = await lifecycle.ingest(buildIngestParams(caseId, body))

    expect(enqueueTimestamp).toHaveBeenCalledWith(capture.id)
  })

  it('invokes selectorLifecycle.runActiveSelectorsForCapture on the next tick when textContent is provided', async () => {
    const lifecycle = createCaptureLifecycle({ selectorLifecycle: selectorStub })
    const body = Buffer.from('mhtml-body')
    const { capture } = await lifecycle.ingest(buildIngestParams(caseId, body))

    // The hook is scheduled via setImmediate — must not have fired synchronously.
    expect(runActive).not.toHaveBeenCalled()

    await flushImmediate()

    expect(runActive).toHaveBeenCalledTimes(1)
    expect(runActive).toHaveBeenCalledWith(capture.id, caseId, 'hello extracted text')
  })

  // #2164: a page with no text is not a page whose text is empty.
  it('does NOT invoke selectorLifecycle when no text was read, and records that', async () => {
    const lifecycle = createCaptureLifecycle({ selectorLifecycle: selectorStub })
    const body = Buffer.from('mhtml-body')
    const { capture } = await lifecycle.ingest(
      buildIngestParams(caseId, body, { textContent: undefined })
    )

    await flushImmediate()
    expect(runActive).not.toHaveBeenCalled()
    expect(getCapture(capture.id)?.textRead).toBe(false)
  })

  it('invokes selectorLifecycle with empty text that was read, and records that', async () => {
    const lifecycle = createCaptureLifecycle({ selectorLifecycle: selectorStub })
    const body = Buffer.from('mhtml-body')
    const { capture } = await lifecycle.ingest(buildIngestParams(caseId, body, { textContent: '' }))

    await flushImmediate()
    expect(runActive).toHaveBeenCalledTimes(1)
    expect(runActive).toHaveBeenCalledWith(capture.id, caseId, '')
    expect(getCapture(capture.id)?.textRead).toBe(true)
  })

  // The column is this installation's own record: nothing signed and no file says which it was.
  it('signs the same entry and writes no .txt file for empty text as for no text', async () => {
    const lifecycle = createCaptureLifecycle({ selectorLifecycle: selectorStub })
    const signed: Array<Record<string, unknown>> = []
    for (const textContent of ['', undefined]) {
      const { capture } = await lifecycle.ingest(
        buildIngestParams(caseId, Buffer.from('mhtml-body'), { textContent })
      )
      expect(existsSync(join(tempDir, 'captures', caseId, `${capture.id}.txt`))).toBe(false)
      const lines = readFileSync(join(tempDir, 'captures', caseId, 'manifest.jsonl'), 'utf-8')
      const entry = JSON.parse(lines.trim().split('\n').at(-1)!) as Record<string, unknown>
      expect(entry.captureId).toBe(capture.id)
      signed.push(entry)
    }
    const DIFFERS = ['captureId', 'index', 'exhibitNumber', 'prevHash', 'entryHash', 'signature']
    const [empty, none] = signed.map((entry) =>
      Object.fromEntries(Object.entries(entry).filter(([key]) => !DIFFERS.includes(key)))
    )
    expect(Object.keys(signed[0]).sort()).toEqual(Object.keys(signed[1]).sort())
    expect(Object.keys(signed[0]).filter((key) => /text/i.test(key))).toEqual([])
    expect(empty).toEqual(none)
    expect(empty).toMatchObject({ type: 'capture', url: 'https://example.com' })
  })

  it('swallows a throwing selectorLifecycle and does not unhandled-reject ingest', async () => {
    runActive.mockImplementation(() => {
      throw new Error('selector engine exploded')
    })
    const lifecycle = createCaptureLifecycle({ selectorLifecycle: selectorStub })
    const body = Buffer.from('mhtml-body')

    const result = await lifecycle.ingest(buildIngestParams(caseId, body))
    await flushImmediate()

    expect(result.capture.id).toBeTruthy()
    expect(getCapture(result.capture.id)?.id).toBe(result.capture.id)
    flushLogger()
    const entries = readRecentEntries(10)
    expect(
      entries.some(
        (e) =>
          e.source === 'captureLifecycle' && e.code === 'captureLifecycle.selector_match_failed'
      )
    ).toBe(true)
  })

  // Case search field records (docs/plans/2026-10-09-case-retrieval-first-slice.md, D5).
  it('builds the Case search field records from the stored files on the next tick', async () => {
    const lifecycle = createCaptureLifecycle({ selectorLifecycle: selectorStub })
    const body = Buffer.from(
      [
        'MIME-Version: 1.0',
        'Content-Type: multipart/related; type="text/html"; boundary="B"',
        '',
        '--B',
        'Content-Type: text/html',
        'Content-Location: https://example.com',
        '',
        '<a href="https://larkspur-relay.example.net/x">x</a>',
        '--B--',
        ''
      ].join('\r\n')
    )
    const textContent = 'From: Ada Pell <ada@pell.example.org>\nMessage-ID: <m1@pell>\n'
    const { capture, contentHash } = await lifecycle.ingest(
      buildIngestParams(caseId, body, { textContent })
    )
    expect(getExhibitSearchBuild(capture.id)).toBeUndefined()

    await flushImmediate()

    expect(getExhibitSearchBuild(capture.id)).toMatchObject({
      outcome: 'built',
      contentHash,
      textHash: createHash('sha256').update(Buffer.from(textContent, 'utf-8')).digest('hex')
    })
    const norms = getDb()
      .prepare('SELECT field, norm FROM exhibit_search_fields WHERE exhibit_id = ? ORDER BY id')
      .all(capture.id)
    expect(norms).toEqual([
      { field: 'header.from', norm: 'ada@pell.example.org' },
      { field: 'header.message-id', norm: '<m1@pell>' },
      { field: 'link.href', norm: 'https://larkspur-relay.example.net/x' },
      { field: 'text.address', norm: 'ada@pell.example.org' }
    ])
  })

  it('logs a field build the database refuses, and the ingest still stands', async () => {
    vi.spyOn(searchFieldRepo, 'replaceExhibitFields').mockImplementation(() => {
      throw new Error('database is locked')
    })
    const lifecycle = createCaptureLifecycle({ selectorLifecycle: selectorStub })

    const result = await lifecycle.ingest(buildIngestParams(caseId, Buffer.from('mhtml-body')))
    await flushImmediate()

    expect(getCapture(result.capture.id)?.id).toBe(result.capture.id)
    flushLogger()
    expect(
      readRecentEntries(10).some(
        (e) => e.source === 'captureLifecycle' && e.code === 'searchFields.build_failed'
      )
    ).toBe(true)
  })

  it('reprocessing a Case builds the field records its Captures lack', async () => {
    const lifecycle = createCaptureLifecycle({ selectorLifecycle: selectorStub })
    const { capture } = await lifecycle.ingest(buildIngestParams(caseId, Buffer.from('mhtml-body')))
    await flushImmediate()
    getDb().prepare('DELETE FROM exhibit_search_builds WHERE exhibit_id = ?').run(capture.id)

    expect(await lifecycle.reprocessCase(caseId)).toEqual({ processed: 1, failed: [] })

    expect(getExhibitSearchBuild(capture.id)?.outcome).toBe('built')
  })

  it('reprocessing a Case retries a field build that failed', async () => {
    const lifecycle = createCaptureLifecycle({ selectorLifecycle: selectorStub })
    const { capture } = await lifecycle.ingest(buildIngestParams(caseId, Buffer.from('mhtml-body')))
    await flushImmediate()
    getDb()
      .prepare("UPDATE exhibit_search_builds SET outcome = 'failed' WHERE exhibit_id = ?")
      .run(capture.id)

    await lifecycle.reprocessCase(caseId)

    expect(getExhibitSearchBuild(capture.id)?.outcome).toBe('built')
  })

  it('logs a field pass reprocess cannot start, and reprocess still reports its Captures', async () => {
    const lifecycle = createCaptureLifecycle({ selectorLifecycle: selectorStub })
    await lifecycle.ingest(buildIngestParams(caseId, Buffer.from('mhtml-body')))
    await flushImmediate()
    vi.spyOn(searchFieldRepo, 'listCaseCaptureExhibits').mockImplementationOnce(() => {
      throw new Error('database is locked')
    })

    expect(await lifecycle.reprocessCase(caseId)).toEqual({ processed: 1, failed: [] })

    flushLogger()
    expect(
      readRecentEntries(10).some(
        (e) => e.source === 'captureLifecycle' && e.code === 'searchFields.ensure_failed'
      )
    ).toBe(true)
  })

  it('rejects and leaves no DB row, manifest entry, or file on disk when the upload stream errors mid-read', async () => {
    const lifecycle = createCaptureLifecycle({ selectorLifecycle: selectorStub })

    async function* erroringStream() {
      yield new Uint8Array(Buffer.from('partial-bytes-'))
      throw new Error('simulated network drop')
    }
    const stream = Readable.from(erroringStream())

    await expect(lifecycle.ingest(buildIngestParams(caseId, stream))).rejects.toThrow(
      /simulated network drop/
    )

    expect(listCaptures(caseId)).toHaveLength(0)
    expect(verifyManifestChain(join(tempDir, 'captures', caseId)).valid).toBe(true)
    expect(verifyManifestChain(join(tempDir, 'captures', caseId)).trustedTimes.size).toBe(0)

    // No mhtml file should exist for any capture id in the case dir.
    const caseDir = join(getStorageRoot(), caseId)
    expect(existsSync(caseDir)).toBe(true)
    const { readdirSync } = await import('fs')
    const files = readdirSync(caseDir).filter((f) => f.endsWith('.mhtml'))
    expect(files).toEqual([])
  })
})

// Admission policy (the capture server's former POST /api/captures body),
// exercised with no HTTP in the loop: every refusal kind, the manual dedup
// window, the screenshot cap, the session count and the activity events. The
// status codes those become are pinned in captureServer.test.ts; the policy
// is pinned here.
describe('createCaptureLifecycle.admit', () => {
  let tempDir: string
  let caseId: string
  let sessionService: SessionService
  let events: CaptureEvent[]
  let newCaptures: Capture[]

  function buildLifecycle() {
    const selectorStub = {
      runActiveSelectorsForCapture: vi.fn()
    } as unknown as SelectorLifecycle
    return createCaptureLifecycle({
      selectorLifecycle: selectorStub,
      sessionService,
      emitCaptureEvent: (event) => events.push(event),
      emitNewCapture: (capture) => newCaptures.push(capture)
    })
  }

  function request(overrides: Partial<AdmissionRequest> = {}): AdmissionRequest {
    return {
      route: 'manual',
      caseId,
      url: 'https://example.com/page',
      title: 'Example',
      timestamp: '2026-04-05T12:00:00.000Z',
      stream: Readable.from([
        Buffer.from('<html>admitted</html>')
      ]) as unknown as ReadableStream<Uint8Array>,
      textContent: 'admitted text',
      headers: {},
      browserVersion: 'Chrome/120',
      userAgent: 'Mozilla/5.0',
      httpStatus: 200,
      extensionVersion: '0.1.0',
      ...overrides
    }
  }

  async function startSessionOn(id: string): Promise<void> {
    sessionService.activateCase(id)
    sessionService.start()
  }

  beforeEach(async () => {
    tempDir = mkdtempSync(join(tmpdir(), 'birdbrain-admit-'))
    initStorage(join(tempDir, 'captures'))
    initSettings(tempDir)
    updateSettings({ operatorName: 'Test Operator', ignoredUrlPatterns: [] })
    resetInstallationId()
    initInstallationId(tempDir)
    await initDatabase(':memory:')
    caseId = createCase({ name: 'Admit' }).id
    ensureCaseDir(caseId)
    initManifest(join(tempDir, 'captures', caseId))
    sessionService = createSessionService()
    events = []
    newCaptures = []
    initLogger(tempDir, 'capture-admit-test-session')
  })

  afterEach(() => {
    disposeLogger()
    closeDatabase()
    rmSync(tempDir, { recursive: true, force: true })
    vi.restoreAllMocks()
  })

  it('admits a manual request: stores the capture, broadcasts it, and reports received then stored', async () => {
    const lifecycle = buildLifecycle()
    const outcome = await lifecycle.admit(request())
    expect(outcome.ok).toBe(true)
    if (!outcome.ok) return
    expect(outcome.contentHash).toMatch(/^[0-9a-f]{64}$/)
    expect(outcome.screenshotStatus).toBe('none')
    expect(outcome.screenshotWarning).toBeUndefined()
    expect(listCaptures(caseId)).toHaveLength(1)
    expect(listCaptures(caseId)[0].id).toBe(outcome.capture.id)
    expect(newCaptures.map((c) => c.id)).toEqual([outcome.capture.id])
    expect(events.map((e) => e.type)).toEqual(['received', 'stored'])
    expect(events[1].captureId).toBe(outcome.capture.id)
    expect(events[1].source).toBe('manual')
    expect(events[1].durationMs).toBeGreaterThanOrEqual(0)
    expect(sessionService.snapshot().captureCount).toBe(0)
  })

  it('fills the title and timestamp from the URL and the clock when the request leaves them empty', async () => {
    const lifecycle = buildLifecycle()
    const before = Date.now()
    const outcome = await lifecycle.admit(request({ title: '', timestamp: '' }))
    expect(outcome.ok).toBe(true)
    if (!outcome.ok) return
    expect(outcome.capture.title).toBe('https://example.com/page')
    expect(Date.parse(outcome.capture.timestamp)).toBeGreaterThanOrEqual(before)
  })

  // The fallback timestamp is what the manifest entry signs, so it is taken
  // when the request arrives, not after the policy checks and the screenshot
  // read have run (Codex review of #1565).
  it('takes the fallback timestamp at entry, before the screenshot is read', async () => {
    const lifecycle = buildLifecycle()
    const entered = new Date('2026-04-05T12:00:00.000Z')
    const later = new Date('2026-04-05T12:00:05.000Z')
    // Only Date is faked: the ingest streams to disk on real timers.
    vi.useFakeTimers({ toFake: ['Date'], now: entered })
    try {
      const slowScreenshot = {
        size: 4,
        arrayBuffer: async () => {
          vi.setSystemTime(later)
          return Buffer.from('png!').buffer
        }
      } as unknown as Blob
      const outcome = await lifecycle.admit(request({ timestamp: '', screenshot: slowScreenshot }))
      expect(outcome.ok).toBe(true)
      if (!outcome.ok) return
      expect(outcome.capture.timestamp).toBe(entered.toISOString())
      // And the duration covers the whole admission, screenshot read included.
      expect(events.find((e) => e.type === 'stored')!.durationMs).toBe(5000)
    } finally {
      vi.useRealTimers()
    }
  })

  it('records the operator, installation and tool version on the row', async () => {
    const lifecycle = buildLifecycle()
    const outcome = await lifecycle.admit(request())
    expect(outcome.ok).toBe(true)
    if (!outcome.ok) return
    const row = getCapture(outcome.capture.id)!
    expect(row.operatorName).toBe('Test Operator')
    expect(row.operatorId).toBeTruthy()
    expect(row.toolVersion).toBeTruthy()
    expect(row.method).toBe('extension')
  })

  it('refuses every route when the operator name is blank or whitespace, and reports the failure', async () => {
    const lifecycle = buildLifecycle()
    await startSessionOn(caseId)
    for (const operatorName of ['', '   ']) {
      updateSettings({ operatorName })
      for (const route of ['auto', 'manual', 'selector', 'attach'] as const) {
        events.length = 0
        const outcome = await lifecycle.admit(request({ route }))
        expect(outcome).toEqual({ ok: false, refusal: { kind: 'operator_name_required' } })
        expect(events).toHaveLength(1)
        expect(events[0].type).toBe('failed')
        expect(events[0].error).toBe('Operator name required')
        expect(events[0].source).toBe(route === 'attach' ? 'manual' : route)
      }
    }
    expect(listCaptures(caseId)).toHaveLength(0)
  })

  it('auto takes the Active Case from the session and counts into it', async () => {
    const lifecycle = buildLifecycle()
    await startSessionOn(caseId)
    const first = await lifecycle.admit(request({ route: 'auto', caseId: undefined }))
    const second = await lifecycle.admit(
      request({ route: 'auto', caseId: undefined, url: 'https://example.com/other' })
    )
    expect(first.ok && second.ok).toBe(true)
    expect(listCaptures(caseId)).toHaveLength(2)
    expect(sessionService.snapshot().captureCount).toBe(2)
    expect(events.filter((e) => e.type === 'stored').map((e) => e.source)).toEqual(['auto', 'auto'])
  })

  it('auto refuses without a running session, then without an Active Case', async () => {
    const lifecycle = buildLifecycle()
    sessionService.activateCase(caseId)
    expect(await lifecycle.admit(request({ route: 'auto' }))).toEqual({
      ok: false,
      refusal: { kind: 'no_active_session' }
    })
    sessionService.deactivateCase()
    sessionService.start()
    expect(await lifecycle.admit(request({ route: 'auto' }))).toEqual({
      ok: false,
      refusal: { kind: 'no_active_case' }
    })
    expect(events).toEqual([])
    expect(listCaptures(caseId)).toHaveLength(0)
  })

  it('manual, selector and attach refuse a missing, unknown or archived case without an event', async () => {
    const lifecycle = buildLifecycle()
    const archived = createCase({ name: 'Archived' })
    updateCase({ id: archived.id, archived: true })
    for (const route of ['manual', 'selector', 'attach'] as const) {
      expect(await lifecycle.admit(request({ route, caseId: '' }))).toEqual({
        ok: false,
        refusal: { kind: 'missing_case_id' }
      })
      expect(await lifecycle.admit(request({ route, caseId: undefined }))).toEqual({
        ok: false,
        refusal: { kind: 'missing_case_id' }
      })
      expect(await lifecycle.admit(request({ route, caseId: 'no-such-case' }))).toEqual({
        ok: false,
        refusal: { kind: 'case_not_found' }
      })
      expect(await lifecycle.admit(request({ route, caseId: archived.id }))).toEqual({
        ok: false,
        refusal: { kind: 'case_archived' }
      })
    }
    expect(events).toEqual([])
  })

  it('refuses an excluded URL on every route, naming the pattern and emitting one skipped event', async () => {
    const lifecycle = buildLifecycle()
    await startSessionOn(caseId)
    updateSettings({ ignoredUrlPatterns: ['facebook.com'] })
    for (const route of ['auto', 'manual', 'selector', 'attach'] as const) {
      events.length = 0
      const outcome = await lifecycle.admit(
        request({ route, url: 'https://facebook.com/some-page' })
      )
      expect(outcome).toEqual({ ok: false, refusal: { kind: 'excluded', pattern: 'facebook.com' } })
      expect(events).toHaveLength(1)
      expect(events[0].type).toBe('skipped')
      expect(events[0].skipReason).toBe('Ignored by your rule facebook.com')
      expect(events[0].source).toBe(route === 'attach' ? 'manual' : route)
    }
    expect(listCaptures(caseId)).toHaveLength(0)
    expect(getManifestHead(join(tempDir, 'captures', caseId)).nextIndex).toBe(0)
  })

  it('admits a URL the list does not match', async () => {
    const lifecycle = buildLifecycle()
    updateSettings({ ignoredUrlPatterns: ['facebook.com'] })
    const outcome = await lifecycle.admit(request({ url: 'https://example.com/fine' }))
    expect(outcome.ok).toBe(true)
  })

  // The composed rule (`matchCaseExclusion`) is what runs here, so the
  // per-case list and its mode apply the same way they do to a recapture.
  it('reads the case list under its mode: override bypasses the global list, still blocks its own', async () => {
    const lifecycle = buildLifecycle()
    updateSettings({ ignoredUrlPatterns: ['global.com'] })
    setAutoCapturePolicy(caseId, { exclusions: ['caseonly.com'], mode: 'override' })
    expect((await lifecycle.admit(request({ url: 'https://global.com/x' }))).ok).toBe(true)
    expect(await lifecycle.admit(request({ url: 'https://caseonly.com/x' }))).toEqual({
      ok: false,
      refusal: { kind: 'excluded', pattern: 'caseonly.com' }
    })
  })

  it('matches regex and glob patterns, including the single-character wildcard', async () => {
    const lifecycle = buildLifecycle()
    updateSettings({ ignoredUrlPatterns: ['/.*\\.pdf$/i', '*.facebook.com*', 'example.com/user?'] })
    const refused = async (url: string) =>
      lifecycle.admit(request({ route: 'selector', url })).then((o) => !o.ok && o.refusal.kind)
    expect(await refused('https://example.com/document.pdf')).toBe('excluded')
    expect(await refused('https://www.facebook.com/some/page')).toBe('excluded')
    expect(await refused('https://example.com/userA')).toBe('excluded')
    // 'users' ends with 's', which the '?' matches — still excluded.
    expect(await refused('https://example.com/users')).toBe('excluded')
    expect(await refused('https://example.com/page.html')).toBe(false)
  })

  // #400 moved the exclusion check to AFTER case resolution, because a case's
  // 'override' mode has to be able to bypass the global list and the mode is
  // unknown until the case is. These pin what that reordering changed: an
  // excluded URL with no usable case answers the case refusal, not the
  // exclusion one, and leaves no skipped event.
  it('resolves the case before the exclusion list: an excluded URL with no usable case is a case refusal', async () => {
    const lifecycle = buildLifecycle()
    updateSettings({ ignoredUrlPatterns: ['blocked-site.com'] })
    const archived = createCase({ name: 'Archived' })
    updateCase({ id: archived.id, archived: true })
    const url = 'https://blocked-site.com/page'
    expect(await lifecycle.admit(request({ caseId: '', url }))).toEqual({
      ok: false,
      refusal: { kind: 'missing_case_id' }
    })
    expect(await lifecycle.admit(request({ caseId: 'no-such-case', url }))).toEqual({
      ok: false,
      refusal: { kind: 'case_not_found' }
    })
    expect(await lifecycle.admit(request({ caseId: archived.id, url }))).toEqual({
      ok: false,
      refusal: { kind: 'case_archived' }
    })
    expect(events).toEqual([])
  })

  it('refuses a second manual capture of the same case and URL inside the dedup window', async () => {
    const lifecycle = buildLifecycle()
    expect((await lifecycle.admit(request())).ok).toBe(true)
    const second = await lifecycle.admit(request())
    expect(second).toEqual({ ok: false, refusal: { kind: 'duplicate' } })
    expect(listCaptures(caseId)).toHaveLength(1)
    const skipped = events.filter((e) => e.type === 'skipped')
    expect(skipped).toHaveLength(1)
    expect(skipped[0].skipReason).toBe('Duplicate manual capture')
  })

  it('admits the same URL again once the dedup window has passed', async () => {
    const lifecycle = buildLifecycle()
    expect((await lifecycle.admit(request())).ok).toBe(true)
    const realNow = Date.now
    vi.spyOn(Date, 'now').mockImplementation(() => realNow() + 6000)
    expect((await lifecycle.admit(request())).ok).toBe(true)
    expect(listCaptures(caseId)).toHaveLength(2)
  })

  it('keys the dedup window on case and URL together', async () => {
    const lifecycle = buildLifecycle()
    const other = createCase({ name: 'Other' }).id
    ensureCaseDir(other)
    initManifest(join(tempDir, 'captures', other))
    expect((await lifecycle.admit(request())).ok).toBe(true)
    expect((await lifecycle.admit(request({ url: 'https://example.com/page-b' }))).ok).toBe(true)
    expect((await lifecycle.admit(request({ caseId: other }))).ok).toBe(true)
    expect(listCaptures(caseId)).toHaveLength(2)
    expect(listCaptures(other)).toHaveLength(1)
  })

  it('does not dedup auto, selector or attach captures', async () => {
    const lifecycle = buildLifecycle()
    await startSessionOn(caseId)
    for (const route of ['auto', 'selector', 'attach'] as const) {
      const url = `https://example.com/${route}`
      expect((await lifecycle.admit(request({ route, url }))).ok).toBe(true)
      expect((await lifecycle.admit(request({ route, url }))).ok).toBe(true)
    }
    expect(listCaptures(caseId)).toHaveLength(6)
  })

  it('a manual capture inside the window does not shadow an attach of the same URL', async () => {
    const lifecycle = buildLifecycle()
    expect((await lifecycle.admit(request({ route: 'manual' }))).ok).toBe(true)
    const attach = await lifecycle.admit(request({ route: 'attach' }))
    expect(attach.ok).toBe(true)
    if (!attach.ok) return
    expect(events.filter((e) => e.type === 'stored').map((e) => e.source)).toEqual([
      'manual',
      'manual'
    ])
  })

  it('a fresh lifecycle starts with an empty dedup window', async () => {
    expect((await buildLifecycle().admit(request())).ok).toBe(true)
    expect((await buildLifecycle().admit(request())).ok).toBe(true)
    expect(listCaptures(caseId)).toHaveLength(2)
  })

  it('stores a screenshot under the cap, as a Blob or a Buffer', async () => {
    const lifecycle = buildLifecycle()
    const asBlob = await lifecycle.admit(
      request({ screenshot: new Blob([Buffer.from('png-bytes')], { type: 'image/png' }) })
    )
    const asBuffer = await lifecycle.admit(
      request({ url: 'https://example.com/buffer', screenshot: Buffer.from('png-bytes') })
    )
    for (const outcome of [asBlob, asBuffer]) {
      expect(outcome.ok).toBe(true)
      if (!outcome.ok) return
      expect(outcome.screenshotStatus).toBe('saved')
      expect(getCapture(outcome.capture.id)!.screenshotPath).toContain('.png')
    }
  })

  it('drops an oversized screenshot, stores the capture, and says so on the outcome and the event', async () => {
    const lifecycle = buildLifecycle()
    const oversized = Buffer.alloc(MAX_SCREENSHOT_SIZE + 1, 0x42)
    const outcome = await lifecycle.admit(request({ screenshot: oversized }))
    expect(outcome.ok).toBe(true)
    if (!outcome.ok) return
    expect(outcome.screenshotStatus).toBe('dropped')
    expect(outcome.screenshotWarning).toBe(
      'Screenshot not stored: 100.0 MB is over the 100 MB limit'
    )
    expect(getCapture(outcome.capture.id)!.screenshotPath).toBeFalsy()
    const stored = events.find((e) => e.type === 'stored')!
    expect(stored.screenshotWarning).toBe(outcome.screenshotWarning)
    expect(listCaptures(caseId)).toHaveLength(1)
  })

  it('reports a failed ingest as an outcome with the error, emits failed, and leaves nothing behind', async () => {
    const lifecycle = buildLifecycle()
    const broken = new Readable({
      read() {
        this.destroy(new Error('upload cut'))
      }
    })
    const outcome = await lifecycle.admit(
      request({ stream: broken as unknown as ReadableStream<Uint8Array> })
    )
    expect(outcome.ok).toBe(false)
    if (outcome.ok) return
    expect(outcome.refusal.kind).toBe('failed')
    expect(outcome.refusal.kind === 'failed' && String(outcome.refusal.error)).toContain(
      'upload cut'
    )
    expect(events.map((e) => e.type)).toEqual(['received', 'failed'])
    expect(events[1].error).toBe('upload cut')
    expect(newCaptures).toEqual([])
    expect(listCaptures(caseId)).toHaveLength(0)
    expect(getManifestHead(join(tempDir, 'captures', caseId)).nextIndex).toBe(0)
  })

  it('without a session or emitters, auto is refused and the other routes stay silent', async () => {
    const selectorStub = {
      runActiveSelectorsForCapture: vi.fn()
    } as unknown as SelectorLifecycle
    const headless = createCaptureLifecycle({ selectorLifecycle: selectorStub })
    expect(await headless.admit(request({ route: 'auto' }))).toEqual({
      ok: false,
      refusal: { kind: 'no_active_session' }
    })
    expect((await headless.admit(request({ route: 'selector' }))).ok).toBe(true)
    expect(events).toEqual([])
  })
})

describe('createCaptureLifecycle.delete', () => {
  let tempDir: string
  let caseId: string
  let selectorStub: SelectorLifecycle

  beforeEach(async () => {
    tempDir = mkdtempSync(join(tmpdir(), 'birdbrain-lifecycle-del-'))
    initStorage(join(tempDir, 'captures'))
    await initDatabase(':memory:')
    initSettings(tempDir)
    updateSettings({ operatorName: 'Test Operator' })
    resetInstallationId()
    initInstallationId(tempDir)
    caseId = createCase({ name: 'Del' }).id
    ensureCaseDir(caseId)
    initManifest(join(tempDir, 'captures', caseId))
    selectorStub = { runActiveSelectorsForCapture: vi.fn() } as unknown as SelectorLifecycle
  })

  afterEach(() => {
    closeDatabase()
    resetInstallationId()
    rmSync(tempDir, { recursive: true, force: true })
    vi.restoreAllMocks()
  })

  // A Case nobody shared, as before v41 (#1877): the rows on the Capture go
  // with it, in application code now rather than by the foreign keys.
  it("deletes an MHTML capture's annotation layer, pins and tag applications with it and clears its notes' link", async () => {
    const lifecycle = createCaptureLifecycle({ selectorLifecycle: selectorStub })
    const { capture } = await lifecycle.ingest(buildIngestParams(caseId, Buffer.from('mhtml-body')))
    saveAnnotations({ captureId: capture.id, shapes: [], imageWidth: 4, imageHeight: 3 })
    upsertPin({ captureId: capture.id, body: 'pin' })
    addTagToCapture({ captureId: capture.id, tagId: createTag({ name: 'Evidence' }).id })
    const note = createNote({ caseId, captureId: capture.id, title: 'Linked', body: '' })

    expect(await lifecycle.delete(capture.id)).toBe(true)

    for (const [table, column] of [
      ['annotations', 'capture_id'],
      ['annotation_pins', 'capture_id'],
      ['exhibit_tags', 'exhibit_id']
    ]) {
      expect(getDb().prepare(`SELECT * FROM ${table} WHERE ${column} = ?`).all(capture.id)).toEqual(
        []
      )
    }
    expect(getNote(note.id)?.captureId).toBeUndefined()
    expect(getDb().prepare('SELECT * FROM deleted_captures').all()).toEqual([])
  })

  it('returns false when the capture does not exist (no manifest activity)', async () => {
    const lifecycle = createCaptureLifecycle({ selectorLifecycle: selectorStub })
    const result = await lifecycle.delete('does-not-exist')
    expect(result).toBe(false)
    expect(verifyManifestChain(join(tempDir, 'captures', caseId)).valid).toBe(true)
  })

  it('deletes legacy (non-mhtml) captures via the plain DB path and bypasses the deletion-manifest wrapper', async () => {
    const legacy = insertCapture({
      caseId,
      url: 'https://legacy.example.com',
      title: 'Legacy',
      hash: 'x'.repeat(64),
      timestamp: '2026-04-05T12:00:00.000Z'
    })
    const lifecycle = createCaptureLifecycle({ selectorLifecycle: selectorStub })

    const result = await lifecycle.delete(legacy.id)

    expect(result).toBe(true)
    expect(getCapture(legacy.id)).toBeUndefined()
    // No deletion entry should have been appended to the manifest.
    expect(verifyManifestChain(join(tempDir, 'captures', caseId)).valid).toBe(true)
  })

  it('deletes an MHTML capture end-to-end, removing files and appending a deletion manifest entry', async () => {
    const lifecycle = createCaptureLifecycle({ selectorLifecycle: selectorStub })
    const { capture } = await lifecycle.ingest(buildIngestParams(caseId, Buffer.from('mhtml-body')))
    expect(existsSync(join(getStorageRoot(), capture.mhtmlPath!))).toBe(true)

    const result = await lifecycle.delete(capture.id)

    expect(result).toBe(true)
    expect(getCapture(capture.id)).toBeUndefined()
    expect(existsSync(join(getStorageRoot(), capture.mhtmlPath!))).toBe(false)
    expect(verifyManifestChain(join(tempDir, 'captures', caseId)).valid).toBe(true)
  })

  function lastEntry(): Record<string, unknown> {
    const lines = readFileSync(join(tempDir, 'captures', caseId, 'manifest.jsonl'), 'utf-8')
      .split('\n')
      .filter(Boolean)
    return JSON.parse(lines.at(-1)!)
  }

  // #1815 resolves a renamed import's Capture to its signed id. A Capture no
  // import renamed keeps the entry it was always given: these keys, these values.
  it('signs a Capture no import renamed under its own id, with the same fields', async () => {
    const lifecycle = createCaptureLifecycle({ selectorLifecycle: selectorStub })
    const { capture } = await lifecycle.ingest(buildIngestParams(caseId, Buffer.from('mhtml-body')))

    expect(await lifecycle.delete(capture.id, 'operator cleanup')).toBe(true)

    const entry = lastEntry()
    expect(Object.keys(entry).sort()).toEqual(DELETION_ENTRY_KEYS)
    expect(entry).toMatchObject({
      type: 'deletion',
      captureId: capture.id,
      caseId,
      contentHash: capture.hash,
      operatorName: 'Test Operator',
      reason: 'operator cleanup'
    })
  })

  // The stored index is editable; only an import's anchored id map may name
  // the row by another entry's id, and a native Case has none.
  it('signs under the row id when an edited index lands on another Capture entry', async () => {
    const lifecycle = createCaptureLifecycle({ selectorLifecycle: selectorStub })
    const { capture: a } = await lifecycle.ingest(buildIngestParams(caseId, Buffer.from('a')))
    const { capture: b } = await lifecycle.ingest(buildIngestParams(caseId, Buffer.from('b')))
    getDb()
      .prepare('UPDATE captures SET manifest_index = ? WHERE id = ?')
      .run(a.manifestIndex, b.id)

    expect(await lifecycle.delete(b.id)).toBe(true)

    expect(lastEntry()).toMatchObject({ type: 'deletion', captureId: b.id })
  })

  // Exported and imported on this installation while the source is still
  // here, so the import gives the Capture row a new id.
  async function renamedImport(lifecycle: ReturnType<typeof createCaptureLifecycle>) {
    const { capture: signed } = await lifecycle.ingest(
      buildIngestParams(caseId, Buffer.from('renamed'))
    )
    const archive = join(tempDir, 'renamed.birdbrain')
    await exportCaseArchive(caseId, archive)
    const { newCaseId } = await importCaseArchive(archive)
    const [row] = listCaptures(newCaseId)
    expect(row.id).not.toBe(signed.id)
    return { signed, row, caseDir: join(tempDir, 'captures', newCaseId) }
  }

  it('signs a renamed import under the id its capture entry carries (#1815)', async () => {
    const lifecycle = createCaptureLifecycle({ selectorLifecycle: selectorStub })
    const { signed, row, caseDir } = await renamedImport(lifecycle)

    expect(await lifecycle.delete(row.id)).toBe(true)

    const lines = readFileSync(join(caseDir, 'manifest.jsonl'), 'utf-8').split('\n')
    const entry = JSON.parse(lines.filter(Boolean).at(-1)!)
    expect(Object.keys(entry).sort()).toEqual(DELETION_ENTRY_KEYS.filter((k) => k !== 'reason'))
    expect(entry).toMatchObject({
      type: 'deletion',
      captureId: signed.id,
      caseId: row.caseId,
      contentHash: row.hash
    })
    expect(verifyManifestChain(caseDir).valid).toBe(true)
  })

  function manifestLines(caseDir: string): Record<string, unknown>[] {
    return readFileSync(join(caseDir, 'manifest.jsonl'), 'utf-8')
      .split('\n')
      .filter(Boolean)
      .map((line) => JSON.parse(line))
  }

  // ADR-0059, rule 2: no `deletion` entry names a Capture by an id no signed record confirms.
  // The Capture stays, with its row, its files and the chain as they were.
  async function expectRefused(
    lifecycle: ReturnType<typeof createCaptureLifecycle>,
    row: Capture,
    caseDir: string
  ): Promise<void> {
    const before = readFileSync(join(caseDir, 'manifest.jsonl'))
    await expect(lifecycle.delete(row.id)).rejects.toEqual(new UnconfirmedExhibitIdError(row.id))
    expect(readFileSync(join(caseDir, 'manifest.jsonl'))).toEqual(before)
    expect(getCapture(row.id)).toBeDefined()
    expect(existsSync(join(getStorageRoot(), row.mhtmlPath!))).toBe(true)
  }

  it.each([
    ['deleted', (path: string): void => rmSync(path)],
    [
      'edited so it no longer matches its anchor',
      (path: string): void =>
        writeFileSync(path, readFileSync(path, 'utf-8').replace('{', '{"edited":true,'))
    ]
  ])('refuses to delete a renamed import when its id map is %s', async (_label, damage) => {
    const lifecycle = createCaptureLifecycle({ selectorLifecycle: selectorStub })
    const { row, caseDir } = await renamedImport(lifecycle)
    damage(join(caseDir, IMPORT_ID_MAP_FILENAME))

    await expectRefused(lifecycle, row, caseDir)
  })

  // Only a `capture` or `exhibit` entry acquires an id: an earlier deletion naming the row id,
  // as a build before this one signed, confirms nothing.
  it('refuses when only an earlier deletion names the row id', async () => {
    const lifecycle = createCaptureLifecycle({ selectorLifecycle: selectorStub })
    const { row, caseDir } = await renamedImport(lifecycle)
    rmSync(join(caseDir, IMPORT_ID_MAP_FILENAME))
    appendManifestEntry(caseDir, {
      type: 'deletion',
      captureId: row.id,
      caseId: row.caseId,
      timestamp: '2026-04-06T12:00:00.000Z',
      contentHash: row.hash,
      operatorId: 'op-1',
      operatorName: 'Test Operator',
      toolVersion: '0.1.0'
    })
    expect(verifyManifestChain(caseDir).valid).toBe(true)

    await expectRefused(lifecycle, row, caseDir)
  })

  // A member chain that fails while the local Manifest verifies does not bring rule 6 into play.
  it('refuses when a member chain fails and the local Manifest verifies', async () => {
    const lifecycle = createCaptureLifecycle({ selectorLifecycle: selectorStub })
    const { row, caseDir } = await renamedImport(lifecycle)
    rmSync(join(caseDir, IMPORT_ID_MAP_FILENAME))
    writeFileSync(join(caseDir, memberChainPath(randomUUID())), '{"not":"an entry"}\n')
    expect(verifyManifestChain(caseDir).valid).toBe(true)

    await expectRefused(lifecycle, row, caseDir)
  })

  // The stored index is editable; the anchored id map, not the index, confirms the rename.
  it('signs a renamed import under its confirmed id when its index lands on another entry', async () => {
    const lifecycle = createCaptureLifecycle({ selectorLifecycle: selectorStub })
    const { signed, row, caseDir } = await renamedImport(lifecycle)
    const importEntry = manifestLines(caseDir).find((entry) => entry.type === 'import')!
    getDb()
      .prepare('UPDATE captures SET manifest_index = ? WHERE id = ?')
      .run(importEntry.index, row.id)

    expect(await lifecycle.delete(row.id)).toBe(true)

    expect(manifestLines(caseDir).at(-1)).toMatchObject({
      type: 'deletion',
      captureId: signed.id
    })
  })

  // ADR-0059, rule 6: a delete on a Case whose local Manifest does not verify signs the row id.
  it.each([
    ['present', (): void => {}],
    ['deleted', (caseDir: string): void => rmSync(join(caseDir, IMPORT_ID_MAP_FILENAME))]
  ])(
    'signs a renamed import under the row id when its chain does not verify and its id map is %s',
    async (_label, damage) => {
      const lifecycle = createCaptureLifecycle({ selectorLifecycle: selectorStub })
      const { row, caseDir } = await renamedImport(lifecycle)
      damage(caseDir)
      const path = join(caseDir, 'manifest.jsonl')
      const tampered = manifestLines(caseDir).map((entry) =>
        entry.type === 'capture' ? { ...entry, url: 'https://tampered.example' } : entry
      )
      writeFileSync(path, tampered.map((entry) => JSON.stringify(entry)).join('\n') + '\n')
      expect(verifyManifestChain(caseDir).valid).toBe(false)

      expect(await lifecycle.delete(row.id)).toBe(true)

      expect(manifestLines(caseDir).at(-1)).toMatchObject({ type: 'deletion', captureId: row.id })
    }
  )

  it('verifies the chain once for a renamed delete', async () => {
    const lifecycle = createCaptureLifecycle({ selectorLifecycle: selectorStub })
    const { signed, row } = await renamedImport(lifecycle)
    const chainReads = vi.spyOn(manifestModule, 'readCaseChains')

    expect(await lifecycle.delete(row.id)).toBe(true)

    expect(chainReads).toHaveBeenCalledTimes(1)
    expect(lastEntryOf(row.caseId)).toMatchObject({ captureId: signed.id })
  })

  function lastEntryOf(id: string): Record<string, unknown> | undefined {
    return manifestLines(join(tempDir, 'captures', id)).at(-1)
  }
})

describe('createCaptureLifecycle.deleteMany (#394)', () => {
  let tempDir: string
  let caseId: string
  let caseDir: string
  let selectorStub: SelectorLifecycle

  beforeEach(async () => {
    tempDir = mkdtempSync(join(tmpdir(), 'birdbrain-lifecycle-batch-'))
    initStorage(join(tempDir, 'captures'))
    await initDatabase(':memory:')
    initSettings(tempDir)
    updateSettings({ operatorName: 'Test Operator' })
    resetInstallationId()
    initInstallationId(tempDir)
    caseId = createCase({ name: 'Batch' }).id
    ensureCaseDir(caseId)
    caseDir = join(tempDir, 'captures', caseId)
    initManifest(caseDir)
    selectorStub = { runActiveSelectorsForCapture: vi.fn() } as unknown as SelectorLifecycle
  })

  afterEach(() => {
    closeDatabase()
    resetInstallationId()
    rmSync(tempDir, { recursive: true, force: true })
    vi.restoreAllMocks()
  })

  // Parsed manifest lines, for asserting chain length and entry order.
  function manifestEntries(): Array<{ type: string; captureId?: string; index: number }> {
    return readFileSync(join(caseDir, 'manifest.jsonl'), 'utf-8')
      .split('\n')
      .filter((l) => l.trim().length > 0)
      .map((l) => JSON.parse(l))
  }

  async function ingestN(
    lifecycle: ReturnType<typeof createCaptureLifecycle>,
    n: number
  ): Promise<Capture[]> {
    const out: Capture[] = []
    for (let i = 0; i < n; i++) {
      const { capture } = await lifecycle.ingest(
        buildIngestParams(caseId, Buffer.from(`mhtml-body-${i}`), {
          url: `https://example.com/${i}`
        })
      )
      out.push(capture)
    }
    return out
  }

  function mhtmlExists(capture: Capture): boolean {
    return existsSync(join(getStorageRoot(), capture.mhtmlPath!))
  }

  // A store whose stageArtifacts throws for one capture id, before moving
  // anything, and otherwise delegates to a real store rooted in this test's
  // temp dir.
  function storeFailingOn(failId: string): CaptureStore {
    const real = createCaptureStore({ getRoot: getStorageRoot })
    return {
      ...real,
      stageArtifacts: (cid, capId) => {
        if (capId === failId) {
          // Shaped like a real fs error: message carries the absolute path,
          // `code` carries the errno.
          const err: NodeJS.ErrnoException = new Error(
            `EACCES: simulated unlink failure, unlink '${join(getStorageRoot(), cid, capId)}'`
          )
          err.code = 'EACCES'
          throw err
        }
        real.stageArtifacts(cid, capId)
      }
    }
  }

  it('deletes every capture in input order: N ordinary deletion entries, chain valid, proof fields match', async () => {
    const lifecycle = createCaptureLifecycle({ selectorLifecycle: selectorStub })
    const caps = await ingestN(lifecycle, 3)
    const baseIndex = getManifestHead(caseDir).nextIndex
    expect(baseIndex).toBe(3)

    const result = await lifecycle.deleteMany(
      caseId,
      caps.map((c) => c.id)
    )

    expect(result.outcomes).toEqual(caps.map((c) => ({ captureId: c.id, status: 'deleted' })))
    expect(result.deletedIds).toEqual(caps.map((c) => c.id))
    expect(result.failedIds).toEqual([])
    expect(result.haltedAt).toBeUndefined()
    expect(result.manifest).toEqual({ baseIndex, committedEntries: 3 })

    // ADR-0004 "what is proven": entries baseIndex..baseIndex+committedEntries-1
    // are ordinary deletion entries, one per deleted capture, in order.
    const entries = manifestEntries()
    expect(entries).toHaveLength(baseIndex + result.manifest.committedEntries)
    const batch = entries.slice(baseIndex)
    expect(batch.map((e) => e.type)).toEqual(['deletion', 'deletion', 'deletion'])
    expect(batch.map((e) => e.captureId)).toEqual(caps.map((c) => c.id))
    expect(verifyManifestChain(caseDir).valid).toBe(true)

    for (const c of caps) {
      expect(getCapture(c.id)).toBeUndefined()
      expect(mhtmlExists(c)).toBe(false)
    }
  })

  // #1815: the id each `deletion` entry names comes from one read per batch.
  // A native row's own id is acquired by its own entry, read from the raw
  // lines once, so a native batch verifies no chain.
  it('verifies no chain for a native batch', async () => {
    const lifecycle = createCaptureLifecycle({ selectorLifecycle: selectorStub })
    const captures = await ingestN(lifecycle, 3)
    const chainReads = vi.spyOn(manifestModule, 'readCaseChains')
    const wholeReads = vi.spyOn(manifestModule, 'readManifestSnapshot')

    const { deletedIds } = await lifecycle.deleteMany(
      caseId,
      captures.map(({ id }) => id)
    )

    expect(deletedIds).toEqual(captures.map(({ id }) => id))
    expect(chainReads).not.toHaveBeenCalled()
    expect(wholeReads).toHaveBeenCalledTimes(1)
  })

  // ADR-0059, rule 2: a batch refuses each renamed Capture no signed record confirms, as an
  // outcome, and goes on to the rest.
  it('refuses the renamed Captures of a batch whose id map is gone and deletes the others', async () => {
    const lifecycle = createCaptureLifecycle({ selectorLifecycle: selectorStub })
    await ingestN(lifecycle, 2)
    const archive = join(tempDir, 'renamed.birdbrain')
    await exportCaseArchive(caseId, archive)
    const { newCaseId } = await importCaseArchive(archive)
    const newDir = join(tempDir, 'captures', newCaseId)
    rmSync(join(newDir, IMPORT_ID_MAP_FILENAME))
    const renamed = listCaptures(newCaseId)
    const { capture: native } = await lifecycle.ingest(
      buildIngestParams(newCaseId, Buffer.from('native after the import'))
    )
    const ids = [...renamed.map(({ id }) => id), native.id]
    const baseIndex = getManifestHead(newDir).nextIndex

    const result = await lifecycle.deleteMany(newCaseId, ids)

    expect(result.outcomes).toEqual([
      ...renamed.map(({ id }) => ({ captureId: id, status: 'rejected', reason: 'unconfirmed_id' })),
      { captureId: native.id, status: 'deleted' }
    ])
    expect(result.deletedIds).toEqual([native.id])
    expect(result.failedIds).toEqual([])
    expect(result.manifest).toEqual({ baseIndex, committedEntries: 1 })
    const deletions = readFileSync(join(newDir, 'manifest.jsonl'), 'utf-8')
      .split('\n')
      .filter(Boolean)
      .map((line) => JSON.parse(line))
      .filter((entry) => entry.type === 'deletion')
    expect(deletions.map(({ captureId }) => captureId)).toEqual([native.id])
    for (const { id } of renamed) expect(getCapture(id)).toBeDefined()
  })

  it('verifies the chain once for a batch of renamed Captures', async () => {
    const lifecycle = createCaptureLifecycle({ selectorLifecycle: selectorStub })
    const signed = await ingestN(lifecycle, 3)
    const archive = join(tempDir, 'renamed.birdbrain')
    await exportCaseArchive(caseId, archive)
    const { newCaseId } = await importCaseArchive(archive)
    const rows = listCaptures(newCaseId)
    const signedIdOf = new Map(signed.map(({ id, hash }) => [hash, id]))
    const expected = rows.map(({ hash }) => signedIdOf.get(hash))
    expect(rows.some(({ id }, i) => id === expected[i])).toBe(false)
    const chainReads = vi.spyOn(manifestModule, 'readCaseChains')

    const { deletedIds } = await lifecycle.deleteMany(
      newCaseId,
      rows.map(({ id }) => id)
    )

    expect(deletedIds).toHaveLength(3)
    expect(chainReads).toHaveBeenCalledTimes(1)
    const deletions = readFileSync(join(tempDir, 'captures', newCaseId, 'manifest.jsonl'), 'utf-8')
      .split('\n')
      .filter(Boolean)
      .map((line) => JSON.parse(line))
      .filter((entry) => entry.type === 'deletion')
    expect(deletions.map((entry) => entry.captureId)).toEqual(expected)
  })

  it('returns an empty result for an empty id list without touching the manifest', async () => {
    const lifecycle = createCaptureLifecycle({ selectorLifecycle: selectorStub })
    await ingestN(lifecycle, 1)
    const result = await lifecycle.deleteMany(caseId, [])
    expect(result).toEqual({
      outcomes: [],
      deletedIds: [],
      failedIds: [],
      manifest: { baseIndex: 1, committedEntries: 0 }
    })
    expect(manifestEntries()).toHaveLength(1)
  })

  it('rolls back at the k-th capture when its unlink throws: prefix committed, stage=artifacts, rest untouched', async () => {
    const probe = createCaptureLifecycle({ selectorLifecycle: selectorStub })
    const caps = await ingestN(probe, 4)
    const failing = caps[1]
    const lifecycle = createCaptureLifecycle({
      selectorLifecycle: selectorStub,
      store: storeFailingOn(failing.id)
    })
    const baseIndex = getManifestHead(caseDir).nextIndex

    const result = await lifecycle.deleteMany(
      caseId,
      caps.map((c) => c.id)
    )

    expect(result.outcomes.map((o) => o.status)).toEqual([
      'deleted',
      'rolled_back',
      'not_attempted',
      'not_attempted'
    ])
    const rolled = result.outcomes[1] as Extract<BatchDeleteOutcome, { status: 'rolled_back' }>
    expect(rolled.stage).toBe('artifacts')
    // Name + errno only: the fs message's absolute path must not cross the bridge.
    expect(rolled.error).toBe('Error (EACCES)')
    expect(rolled.error).not.toContain(tempDir)
    expect(result.haltedAt).toBe(failing.id)
    expect(result.deletedIds).toEqual([caps[0].id])
    expect(result.failedIds).toEqual([failing.id, caps[2].id, caps[3].id])
    expect(result.manifest).toEqual({ baseIndex, committedEntries: 1 })

    // Chain: exactly one new entry, and it is the committed deletion; the
    // rolled-back entry is not in the chain.
    const entries = manifestEntries()
    expect(entries).toHaveLength(baseIndex + 1)
    expect(entries.at(-1)?.captureId).toBe(caps[0].id)
    expect(verifyManifestChain(caseDir).valid).toBe(true)

    // artifacts stage: files + row for k intact, k+1..N untouched.
    expect(getCapture(caps[0].id)).toBeUndefined()
    for (const c of caps.slice(1)) {
      expect(getCapture(c.id)).toBeDefined()
      expect(mhtmlExists(c)).toBe(true)
    }

    // The retry payload, through a healthy store, finishes the job.
    const retry = await probe.deleteMany(caseId, result.failedIds)
    expect(retry.outcomes.every((o) => o.status === 'deleted')).toBe(true)
    expect(retry.manifest).toEqual({ baseIndex: baseIndex + 1, committedEntries: 3 })
    expect(verifyManifestChain(caseDir).valid).toBe(true)
    expect(listCaptures(caseId)).toHaveLength(0)
  })

  it('rolls back at the k-th capture when its row delete fails: stage=db, files restored, row remains', async () => {
    const lifecycle = createCaptureLifecycle({ selectorLifecycle: selectorStub })
    const caps = await ingestN(lifecycle, 3)
    const failing = caps[1]
    const realDelete = captureRepo.deleteCapture
    vi.spyOn(captureRepo, 'deleteCapture').mockImplementation((id: string) =>
      id === failing.id ? false : realDelete(id)
    )
    const baseIndex = getManifestHead(caseDir).nextIndex

    const result = await lifecycle.deleteMany(
      caseId,
      caps.map((c) => c.id)
    )

    expect(result.outcomes.map((o) => o.status)).toEqual([
      'deleted',
      'rolled_back',
      'not_attempted'
    ])
    const rolled = result.outcomes[1] as Extract<BatchDeleteOutcome, { status: 'rolled_back' }>
    expect(rolled.stage).toBe('db')
    expect(rolled.error).toBe('ManifestRollback')
    expect(result.haltedAt).toBe(failing.id)
    expect(result.failedIds).toEqual([failing.id, caps[2].id])
    expect(result.manifest).toEqual({ baseIndex, committedEntries: 1 })
    expect(manifestEntries()).toHaveLength(baseIndex + 1)
    expect(verifyManifestChain(caseDir).valid).toBe(true)

    // db stage: k's staged files went back before the rollback (#1786), so
    // row and files are both intact; k+1 untouched.
    expect(getCapture(failing.id)).toBeDefined()
    expect(mhtmlExists(failing)).toBe(true)
    expect(existsSync(join(caseDir, '.pending-delete', failing.id))).toBe(false)
    expect(getCapture(caps[2].id)).toBeDefined()
    expect(mhtmlExists(caps[2])).toBe(true)

    // Retry through the same path once the row delete works again: the
    // rolled-back entry left no trace, so the retry's entry is the only
    // committed deletion entry for k.
    vi.spyOn(captureRepo, 'deleteCapture').mockImplementation(realDelete)
    const retry = await lifecycle.deleteMany(caseId, result.failedIds)
    expect(retry.outcomes.map((o) => o.status)).toEqual(['deleted', 'deleted'])
    expect(retry.manifest).toEqual({ baseIndex: baseIndex + 1, committedEntries: 2 })
    const entries = manifestEntries()
    expect(entries).toHaveLength(baseIndex + 3)
    expect(entries.slice(baseIndex).map((e) => e.captureId)).toEqual(caps.map((c) => c.id))
    expect(entries.filter((e) => e.captureId === failing.id && e.type === 'deletion')).toHaveLength(
      1
    )
    expect(verifyManifestChain(caseDir).valid).toBe(true)
    expect(listCaptures(caseId)).toHaveLength(0)
  })

  it('throws BATCH_CROSS_CASE before any write when an id belongs to another case', async () => {
    const lifecycle = createCaptureLifecycle({ selectorLifecycle: selectorStub })
    const caps = await ingestN(lifecycle, 2)
    const otherCaseId = createCase({ name: 'Other' }).id
    ensureCaseDir(otherCaseId)
    initManifest(join(tempDir, 'captures', otherCaseId))
    const { capture: foreign } = await lifecycle.ingest(
      buildIngestParams(otherCaseId, Buffer.from('foreign-body'))
    )
    const before = manifestEntries().length

    await expect(
      lifecycle.deleteMany(caseId, [caps[0].id, foreign.id, caps[1].id])
    ).rejects.toBeInstanceOf(BatchCrossCaseError)

    expect(manifestEntries()).toHaveLength(before)
    expect(verifyManifestChain(caseDir).valid).toBe(true)
    for (const c of [...caps, foreign]) {
      expect(getCapture(c.id)).toBeDefined()
      expect(mhtmlExists(c)).toBe(true)
    }
  })

  it('reports stale ids as rejected{not_found} and repeats as rejected{duplicate}, in input order', async () => {
    const lifecycle = createCaptureLifecycle({ selectorLifecycle: selectorStub })
    const [a, b] = await ingestN(lifecycle, 2)

    const result = await lifecycle.deleteMany(caseId, [a.id, 'ghost', a.id, b.id])

    expect(result.outcomes).toEqual([
      { captureId: a.id, status: 'deleted' },
      { captureId: 'ghost', status: 'rejected', reason: 'not_found' },
      { captureId: a.id, status: 'rejected', reason: 'duplicate' },
      { captureId: b.id, status: 'deleted' }
    ])
    expect(result.deletedIds).toEqual([a.id, b.id])
    // Rejected ids are not a retry payload.
    expect(result.failedIds).toEqual([])
    expect(result.manifest.committedEntries).toBe(2)
    expect(verifyManifestChain(caseDir).valid).toBe(true)
  })

  it('deletes legacy html captures as deleted_unmanifested, excluded from committedEntries', async () => {
    const lifecycle = createCaptureLifecycle({ selectorLifecycle: selectorStub })
    const [mhtml] = await ingestN(lifecycle, 1)
    const legacy = insertCapture({
      caseId,
      url: 'https://legacy.example.com',
      title: 'Legacy',
      hash: 'x'.repeat(64),
      timestamp: '2026-04-05T12:00:00.000Z'
    })
    const baseIndex = getManifestHead(caseDir).nextIndex

    const result = await lifecycle.deleteMany(caseId, [legacy.id, mhtml.id])

    expect(result.outcomes).toEqual([
      { captureId: legacy.id, status: 'deleted_unmanifested' },
      { captureId: mhtml.id, status: 'deleted' }
    ])
    expect(result.deletedIds).toEqual([legacy.id, mhtml.id])
    expect(result.manifest).toEqual({ baseIndex, committedEntries: 1 })
    expect(manifestEntries()).toHaveLength(baseIndex + 1)
    expect(getCapture(legacy.id)).toBeUndefined()
    expect(verifyManifestChain(caseDir).valid).toBe(true)
  })

  it('a legacy html unlink fault is a rolled_back outcome, not a throw: earlier outcomes survive, row intact', async () => {
    const probe = createCaptureLifecycle({ selectorLifecycle: selectorStub })
    const [mhtml, after] = await ingestN(probe, 2)
    const legacy = insertCapture({
      caseId,
      url: 'https://legacy.example.com',
      title: 'Legacy',
      hash: 'x'.repeat(64),
      timestamp: '2026-04-05T12:00:00.000Z'
    })
    const lifecycle = createCaptureLifecycle({
      selectorLifecycle: selectorStub,
      store: storeFailingOn(legacy.id)
    })
    const baseIndex = getManifestHead(caseDir).nextIndex

    const result = await lifecycle.deleteMany(caseId, [mhtml.id, legacy.id, after.id])

    expect(result.outcomes).toEqual([
      { captureId: mhtml.id, status: 'deleted' },
      { captureId: legacy.id, status: 'rolled_back', stage: 'artifacts', error: 'Error (EACCES)' },
      { captureId: after.id, status: 'not_attempted' }
    ])
    expect(result.deletedIds).toEqual([mhtml.id])
    expect(result.failedIds).toEqual([legacy.id, after.id])
    expect(result.haltedAt).toBe(legacy.id)
    expect(result.manifest).toEqual({ baseIndex, committedEntries: 1 })
    expect(manifestEntries()).toHaveLength(baseIndex + 1)
    expect(verifyManifestChain(caseDir).valid).toBe(true)
    // Files first, row second: the legacy row is still there to retry from.
    expect(getCapture(legacy.id)).toBeDefined()
    expect(getCapture(after.id)).toBeDefined()
    expect(mhtmlExists(after)).toBe(true)

    // Retry through a healthy store finishes the job without a second entry for the legacy row.
    const retry = await probe.deleteMany(caseId, result.failedIds)
    expect(retry.outcomes.map((o) => o.status)).toEqual(['deleted_unmanifested', 'deleted'])
    expect(retry.manifest).toEqual({ baseIndex: baseIndex + 1, committedEntries: 1 })
    expect(listCaptures(caseId)).toHaveLength(0)
  })

  it('single delete of a legacy html capture still surfaces an unlink fault as a throw, row intact', async () => {
    const legacy = insertCapture({
      caseId,
      url: 'https://legacy.example.com',
      title: 'Legacy',
      hash: 'x'.repeat(64),
      timestamp: '2026-04-05T12:00:00.000Z'
    })
    const lifecycle = createCaptureLifecycle({
      selectorLifecycle: selectorStub,
      store: storeFailingOn(legacy.id)
    })

    await expect(lifecycle.delete(legacy.id)).rejects.toThrow('EACCES')
    expect(getCapture(legacy.id)).toBeDefined()
  })

  // truncateSync on a read-only file fails for an unprivileged user only.
  it.skipIf(process.getuid?.() === 0)(
    'throws rather than report rolled_back when the rollback truncate itself fails and the entry stays in the chain',
    async () => {
      const probe = createCaptureLifecycle({ selectorLifecycle: selectorStub })
      const [a, b] = await ingestN(probe, 2)
      const manifestPath = join(caseDir, 'manifest.jsonl')
      const real = createCaptureStore({ getRoot: getStorageRoot })
      // The unlink fault lands after the entry is appended; making the manifest
      // read-only at that moment makes the seam's rollback truncate fail too.
      const lifecycle = createCaptureLifecycle({
        selectorLifecycle: selectorStub,
        store: {
          ...real,
          stageArtifacts: (cid, capId) => {
            if (capId === b.id) {
              chmodSync(manifestPath, 0o444)
              throw new Error('EBUSY: simulated unlink failure')
            }
            real.stageArtifacts(cid, capId)
          }
        }
      })
      const baseIndex = getManifestHead(caseDir).nextIndex

      try {
        await expect(lifecycle.deleteMany(caseId, [a.id, b.id])).rejects.toThrow()
      } finally {
        chmodSync(manifestPath, 0o644)
      }

      // The #622 artefact: a's entry committed, b's entry still in the chain
      // with b's files and row intact. No result claimed otherwise.
      const entries = manifestEntries()
      expect(entries).toHaveLength(baseIndex + 2)
      expect(entries.slice(baseIndex).map((e) => e.captureId)).toEqual([a.id, b.id])
      expect(verifyManifestChain(caseDir).valid).toBe(true)
      expect(getCapture(a.id)).toBeUndefined()
      expect(getCapture(b.id)).toBeDefined()
      expect(mhtmlExists(b)).toBe(true)
    }
  )

  it('serialises two overlapping batches on one case: each id deleted exactly once, the other sees not_found', async () => {
    const lifecycle = createCaptureLifecycle({ selectorLifecycle: selectorStub })
    const caps = await ingestN(lifecycle, 4)
    const ids = caps.map((c) => c.id)
    const baseIndex = getManifestHead(caseDir).nextIndex

    // Overlapping id sets, started without awaiting between them.
    const [first, second] = await Promise.all([
      lifecycle.deleteMany(caseId, [ids[0], ids[1], ids[2]]),
      lifecycle.deleteMany(caseId, [ids[1], ids[2], ids[3]])
    ])

    expect(first.outcomes.map((o) => o.status)).toEqual(['deleted', 'deleted', 'deleted'])
    expect(second.outcomes).toEqual([
      { captureId: ids[1], status: 'rejected', reason: 'not_found' },
      { captureId: ids[2], status: 'rejected', reason: 'not_found' },
      { captureId: ids[3], status: 'deleted' }
    ])
    expect(first.manifest).toEqual({ baseIndex, committedEntries: 3 })
    expect(second.manifest).toEqual({ baseIndex: baseIndex + 3, committedEntries: 1 })

    const entries = manifestEntries()
    expect(entries).toHaveLength(baseIndex + 4)
    expect(entries.slice(baseIndex).map((e) => e.captureId)).toEqual(ids)
    expect(verifyManifestChain(caseDir).valid).toBe(true)
    expect(listCaptures(caseId)).toHaveLength(0)
  })

  it('single delete shares the per-case slot with deleteMany and still verifies', async () => {
    const lifecycle = createCaptureLifecycle({ selectorLifecycle: selectorStub })
    const caps = await ingestN(lifecycle, 3)
    const ids = caps.map((c) => c.id)

    const [batch, single, stale] = await Promise.all([
      lifecycle.deleteMany(caseId, [ids[0], ids[1]]),
      lifecycle.delete(ids[2]),
      // Queued behind the batch that removes it: resolves false, no entry.
      lifecycle.delete(ids[0])
    ])

    expect(batch.deletedIds).toEqual([ids[0], ids[1]])
    expect(single).toBe(true)
    expect(stale).toBe(false)
    expect(
      manifestEntries()
        .slice(3)
        .map((e) => e.captureId)
    ).toEqual(ids)
    expect(verifyManifestChain(caseDir).valid).toBe(true)
  })

  // #639: a timestamp worker whose TSA answer arrives mid-batch. The token is released from inside
  // the first item's staging, after the batch's first deletion entry is on disk; without the
  // shared slot the worker's entry lands between two of the batch's entries.
  describe('with the timestamp worker answering mid-batch (#639)', () => {
    function workerReleasedMidBatch(): {
      worker: ReturnType<typeof createTimestampWorker>
      store: CaptureStore
    } {
      let release: () => void = () => {}
      const answered = new Promise<void>((resolve) => {
        release = resolve
      })
      const worker = createTimestampWorker({
        requestToken: async (contentHash) => {
          await answered
          return buildSyntheticToken({ contentHash, genTime: new Date('2026-05-30T09:05:00Z') })
        }
      })
      const real = createCaptureStore({ getRoot: getStorageRoot })
      let staged = 0
      const store: CaptureStore = {
        ...real,
        stageArtifacts: (cid, capId, names) => {
          if (++staged === 1) release()
          real.stageArtifacts(cid, capId, names)
        }
      }
      return { worker, store }
    }

    it("appends the worker's entry after the batch's last entry, and both finish", async () => {
      const probe = createCaptureLifecycle({ selectorLifecycle: selectorStub })
      const caps = await ingestN(probe, 4)
      const batchIds = caps.slice(0, 3).map(({ id }) => id)
      const { worker, store } = workerReleasedMidBatch()
      const lifecycle = createCaptureLifecycle({ selectorLifecycle: selectorStub, store })

      const stamping = worker.stampCapture(caps[3].id)
      const [stamped, batch] = await Promise.all([stamping, lifecycle.deleteMany(caseId, batchIds)])

      expect(stamped).toBe(true)
      expect(batch.manifest).toEqual({ baseIndex: 4, committedEntries: 3 })
      const tail = manifestEntries().slice(4)
      expect(tail.map(({ type }) => type)).toEqual([
        'deletion',
        'deletion',
        'deletion',
        'timestamp'
      ])
      expect(tail.slice(0, 3).map(({ captureId }) => captureId)).toEqual(batchIds)
      expect(verifyManifestChain(caseDir).valid).toBe(true)
      expect(getCapture(caps[3].id)?.trustedTimeStatus).toBe('rfc3161')
    })

    it('appends no stamp for a Capture the batch it waited behind deleted', async () => {
      const probe = createCaptureLifecycle({ selectorLifecycle: selectorStub })
      const caps = await ingestN(probe, 2)
      const ids = caps.map(({ id }) => id)
      const { worker, store } = workerReleasedMidBatch()
      const lifecycle = createCaptureLifecycle({ selectorLifecycle: selectorStub, store })

      const [stamped, batch] = await Promise.all([
        worker.stampCapture(ids[1]),
        lifecycle.deleteMany(caseId, ids)
      ])

      expect(stamped).toBe(false)
      expect(batch.deletedIds).toEqual(ids)
      expect(manifestEntries().map(({ type }) => type)).toEqual([
        'capture',
        'capture',
        'deletion',
        'deletion'
      ])
      expect(verifyManifestChain(caseDir).valid).toBe(true)
    })
  })

  it('single delete still surfaces an unlink fault as a throw, with the entry rolled back (#394 hoist keeps delete() semantics)', async () => {
    const probe = createCaptureLifecycle({ selectorLifecycle: selectorStub })
    const [cap] = await ingestN(probe, 1)
    const lifecycle = createCaptureLifecycle({
      selectorLifecycle: selectorStub,
      store: storeFailingOn(cap.id)
    })

    await expect(lifecycle.delete(cap.id)).rejects.toThrow('EACCES')
    expect(manifestEntries()).toHaveLength(1)
    expect(getCapture(cap.id)).toBeDefined()
    expect(verifyManifestChain(caseDir).valid).toBe(true)
  })

  it('single delete returns false when the row delete fails, entry rolled back (unchanged behaviour)', async () => {
    const lifecycle = createCaptureLifecycle({ selectorLifecycle: selectorStub })
    const [cap] = await ingestN(lifecycle, 1)
    vi.spyOn(captureRepo, 'deleteCapture').mockReturnValue(false)

    expect(await lifecycle.delete(cap.id)).toBe(false)
    expect(manifestEntries()).toHaveLength(1)
    expect(verifyManifestChain(caseDir).valid).toBe(true)
  })

  it('crash mid-item leaves a valid trailing deletion entry with a live row, and a later batch proceeds past it', async () => {
    // Simulate the write-ahead crash window: the deletion entry landed, the
    // process died before unlink/row delete ran. The artefact is a valid chain
    // whose tail is a deletion entry for a capture that still exists. #394
    // asserts that state; surfacing it is #622.
    const lifecycle = createCaptureLifecycle({ selectorLifecycle: selectorStub })
    const [a, b] = await ingestN(lifecycle, 2)
    appendManifestEntry(caseDir, {
      type: 'deletion',
      captureId: a.id,
      caseId,
      timestamp: new Date().toISOString(),
      contentHash: a.hash,
      operatorId: 'op',
      operatorName: 'Crash',
      toolVersion: '0.0.0'
    })
    expect(verifyManifestChain(caseDir).valid).toBe(true)
    expect(manifestEntries().at(-1)).toMatchObject({ type: 'deletion', captureId: a.id })
    expect(getCapture(a.id)).toBeDefined()
    expect(mhtmlExists(a)).toBe(true)

    // A subsequent batch treats the row as live: it appends its own deletion
    // entry (the chain now carries two for `a`) and actually removes it.
    const result = await lifecycle.deleteMany(caseId, [a.id, b.id])
    expect(result.outcomes.map((o) => o.status)).toEqual(['deleted', 'deleted'])
    expect(result.manifest).toEqual({ baseIndex: 3, committedEntries: 2 })
    expect(
      manifestEntries().filter((e) => e.captureId === a.id && e.type === 'deletion')
    ).toHaveLength(2)
    expect(verifyManifestChain(caseDir).valid).toBe(true)
    expect(listCaptures(caseId)).toHaveLength(0)
  })

  // #622 recovery path. The artefact is not repairable from the manifest — it
  // holds the claim, not the data — so the documented remedy is to run the
  // delete again. This asserts that remedy works from the worst version of the
  // state (files already unlinked before the crash) and that it clears the
  // finding the Diagnostics panel raises.
  it('re-running delete over the crash artefact appends a clean entry and clears the finding', async () => {
    const lifecycle = createCaptureLifecycle({ selectorLifecycle: selectorStub })
    const [a] = await ingestN(lifecycle, 1)
    appendManifestEntry(caseDir, {
      type: 'deletion',
      captureId: a.id,
      caseId,
      timestamp: new Date().toISOString(),
      contentHash: a.hash,
      operatorId: 'op',
      operatorName: 'Crash',
      toolVersion: '0.0.0'
    })
    // The crash landed after the unlink, before the row delete: files gone, row
    // live. deleteArtifacts guards each unlink with existsSync, so the retry
    // must not throw over the missing files.
    createCaptureStore({ getRoot: getStorageRoot }).deleteArtifacts(caseId, a.id)
    expect(mhtmlExists(a)).toBe(false)
    expect(scanUnreconciledDeletions().findings.map((f) => f.captureId)).toEqual([a.id])

    expect(await lifecycle.delete(a.id)).toBe(true)

    // Two deletion entries for the same capture: the stale one stays, because
    // the manifest is append-only. The chain still verifies over both.
    expect(
      manifestEntries().filter((e) => e.type === 'deletion' && e.captureId === a.id)
    ).toHaveLength(2)
    expect(verifyManifestChain(caseDir).valid).toBe(true)
    expect(getCapture(a.id)).toBeUndefined()
    expect(scanUnreconciledDeletions().findings).toEqual([])
  })

  describe('staged delete (#1786)', () => {
    function stagedDir(captureId: string): string {
      return join(caseDir, '.pending-delete', captureId)
    }

    // Gives the capture a screenshot, then puts a non-empty directory where
    // that screenshot would be staged: the mhtml moves aside, the png rename
    // then fails. Real files, no fs mock.
    function obstructPngStaging(capture: Capture): string {
      const store = createCaptureStore({ getRoot: getStorageRoot })
      const png = store.writeScreenshot(caseId, capture.id, Buffer.from('png-bytes')).abs
      mkdirSync(join(stagedDir(capture.id), `${capture.id}.png`, 'obstruction'), {
        recursive: true
      })
      return png
    }

    function expectIntact(capture: Capture, png: string): void {
      expect(getCapture(capture.id)).toBeDefined()
      expect(mhtmlExists(capture)).toBe(true)
      expect(readFileSync(png, 'utf-8')).toBe('png-bytes')
      expect(existsSync(join(stagedDir(capture.id), `${capture.id}.mhtml`))).toBe(false)
    }

    it('deleteMany: a fault after the mhtml moved puts it back and reports rolled_back truthfully', async () => {
      const lifecycle = createCaptureLifecycle({ selectorLifecycle: selectorStub })
      const [a] = await ingestN(lifecycle, 1)
      const png = obstructPngStaging(a)
      const baseIndex = getManifestHead(caseDir).nextIndex

      const result = await lifecycle.deleteMany(caseId, [a.id])

      expect(result.outcomes).toMatchObject([
        { captureId: a.id, status: 'rolled_back', stage: 'artifacts' }
      ])
      expectIntact(a, png)
      expect(manifestEntries()).toHaveLength(baseIndex)
      expect(verifyManifestChain(caseDir).valid).toBe(true)
    })

    it('delete: the same fault surfaces as a throw with row, files and manifest intact', async () => {
      const lifecycle = createCaptureLifecycle({ selectorLifecycle: selectorStub })
      const [a] = await ingestN(lifecycle, 1)
      const png = obstructPngStaging(a)
      const baseIndex = getManifestHead(caseDir).nextIndex

      await expect(lifecycle.delete(a.id)).rejects.toThrow()

      expectIntact(a, png)
      expect(manifestEntries()).toHaveLength(baseIndex)
    })

    it('throws rather than report rolled_back when the staged files cannot be moved back', async () => {
      const real = createCaptureStore({ getRoot: getStorageRoot })
      const lifecycle = createCaptureLifecycle({
        selectorLifecycle: selectorStub,
        store: {
          ...real,
          restoreStaged: (_cid, capId) => {
            throw new StagedRestoreError(capId, new Error('EBUSY: simulated'))
          }
        }
      })
      const [a] = await ingestN(lifecycle, 1)
      vi.spyOn(captureRepo, 'deleteCapture').mockReturnValue(false)
      const baseIndex = getManifestHead(caseDir).nextIndex

      await expect(lifecycle.deleteMany(caseId, [a.id])).rejects.toThrow(StagedRestoreError)

      // Nothing lost: the row is live, the entry rolled back, and the mhtml is
      // parked where recovery will find it.
      expect(getCapture(a.id)).toBeDefined()
      expect(manifestEntries()).toHaveLength(baseIndex)
      expect(existsSync(join(stagedDir(a.id), `${a.id}.mhtml`))).toBe(true)

      vi.restoreAllMocks()
      await createCaptureLifecycle({ selectorLifecycle: selectorStub }).recoverPendingDeletes()
      expect(mhtmlExists(a)).toBe(true)
      expect(existsSync(stagedDir(a.id))).toBe(false)
    })

    it('a purge fault after the commit still reports deleted, and recovery sweeps the leftovers', async () => {
      const real = createCaptureStore({ getRoot: getStorageRoot })
      const lifecycle = createCaptureLifecycle({
        selectorLifecycle: selectorStub,
        store: {
          ...real,
          purgeStaged: () => {
            throw new Error('EBUSY: simulated purge failure')
          }
        }
      })
      const [a] = await ingestN(lifecycle, 1)

      const result = await lifecycle.deleteMany(caseId, [a.id])

      expect(result.outcomes).toEqual([{ captureId: a.id, status: 'deleted' }])
      expect(getCapture(a.id)).toBeUndefined()
      expect(existsSync(stagedDir(a.id))).toBe(true)

      await createCaptureLifecycle({ selectorLifecycle: selectorStub }).recoverPendingDeletes()
      expect(existsSync(stagedDir(a.id))).toBe(false)
    })

    it('the startup sweep also restores staged files in an archived Case', async () => {
      const lifecycle = createCaptureLifecycle({ selectorLifecycle: selectorStub })
      const [a] = await ingestN(lifecycle, 1)
      createCaptureStore({ getRoot: getStorageRoot }).stageArtifacts(caseId, a.id)
      updateCase({ id: caseId, archived: true })

      await lifecycle.recoverPendingDeletes()

      expect(mhtmlExists(a)).toBe(true)
      expect(existsSync(stagedDir(a.id))).toBe(false)
    })

    it('recovery after a crash before the commit restores the files of a live row', async () => {
      const lifecycle = createCaptureLifecycle({ selectorLifecycle: selectorStub })
      const [a, b] = await ingestN(lifecycle, 2)
      // The crash window: files staged, row never deleted.
      createCaptureStore({ getRoot: getStorageRoot }).stageArtifacts(caseId, a.id)
      expect(mhtmlExists(a)).toBe(false)

      await lifecycle.recoverPendingDeletes()

      expect(mhtmlExists(a)).toBe(true)
      expect(existsSync(stagedDir(a.id))).toBe(false)
      expect(mhtmlExists(b)).toBe(true)
    })

    it('a throwing row delete puts the mhtml back before the rollback', async () => {
      const lifecycle = createCaptureLifecycle({ selectorLifecycle: selectorStub })
      const [a] = await ingestN(lifecycle, 1)
      vi.spyOn(captureRepo, 'deleteCapture').mockImplementation(() => {
        throw new Error('SQLITE_BUSY: simulated')
      })
      const baseIndex = getManifestHead(caseDir).nextIndex

      const result = await lifecycle.deleteMany(caseId, [a.id])

      expect(result.outcomes).toMatchObject([{ status: 'rolled_back', stage: 'db' }])
      expect(mhtmlExists(a)).toBe(true)
      expect(existsSync(stagedDir(a.id))).toBe(false)
      expect(manifestEntries()).toHaveLength(baseIndex)
    })

    describe('legacy html capture', () => {
      function legacyWithFile(): { id: string; html: string } {
        const legacy = insertCapture({
          caseId,
          url: 'https://legacy.example.com',
          title: 'Legacy',
          hash: 'x'.repeat(64),
          timestamp: '2026-04-05T12:00:00.000Z'
        })
        const html = createCaptureStore({ getRoot: getStorageRoot }).artifactPaths(
          caseId,
          legacy.id,
          'html'
        ).abs
        writeFileSync(html, '<html>legacy</html>')
        return { id: legacy.id, html }
      }

      it('a throwing row delete restores the html and surfaces the error', async () => {
        const lifecycle = createCaptureLifecycle({ selectorLifecycle: selectorStub })
        const legacy = legacyWithFile()
        vi.spyOn(captureRepo, 'deleteCapture').mockImplementation(() => {
          throw new Error('SQLITE_BUSY: simulated')
        })

        await expect(lifecycle.delete(legacy.id)).rejects.toThrow('SQLITE_BUSY')

        expect(readFileSync(legacy.html, 'utf-8')).toBe('<html>legacy</html>')
        expect(existsSync(stagedDir(legacy.id))).toBe(false)
      })

      it('a row gone at delete time restores the html and reports not_found', async () => {
        const lifecycle = createCaptureLifecycle({ selectorLifecycle: selectorStub })
        const legacy = legacyWithFile()
        vi.spyOn(captureRepo, 'deleteCapture').mockReturnValue(false)

        const result = await lifecycle.deleteMany(caseId, [legacy.id])

        expect(result.outcomes).toEqual([
          { captureId: legacy.id, status: 'rejected', reason: 'not_found' }
        ])
        expect(readFileSync(legacy.html, 'utf-8')).toBe('<html>legacy</html>')
        expect(existsSync(stagedDir(legacy.id))).toBe(false)
      })
    })

    it('a recovery that cannot list staged deletes logs and lets the delete proceed', async () => {
      const real = createCaptureStore({ getRoot: getStorageRoot })
      const lifecycle = createCaptureLifecycle({
        selectorLifecycle: selectorStub,
        store: {
          ...real,
          listStagedDeletes: () => {
            throw new Error('EACCES: simulated')
          }
        }
      })
      const [a] = await ingestN(lifecycle, 1)

      expect(await lifecycle.delete(a.id)).toBe(true)
      expect(getCapture(a.id)).toBeUndefined()
    })

    it('the startup sweep resolves without throwing when the case list cannot be read', async () => {
      const lifecycle = createCaptureLifecycle({ selectorLifecycle: selectorStub })
      vi.spyOn(caseRepoModule, 'listCases').mockImplementation(() => {
        throw new Error('SQLITE_CORRUPT: simulated')
      })

      await expect(lifecycle.recoverPendingDeletes()).resolves.toBeUndefined()
    })

    it('a delete in the Case runs the same recovery first', async () => {
      const lifecycle = createCaptureLifecycle({ selectorLifecycle: selectorStub })
      const [a, b] = await ingestN(lifecycle, 2)
      createCaptureStore({ getRoot: getStorageRoot }).stageArtifacts(caseId, a.id)

      expect(await lifecycle.delete(b.id)).toBe(true)

      expect(mhtmlExists(a)).toBe(true)
      expect(existsSync(stagedDir(a.id))).toBe(false)
    })
  })

  it('throws before the loop when the manifest head is unreadable, writing nothing', async () => {
    const lifecycle = createCaptureLifecycle({ selectorLifecycle: selectorStub })
    const [a] = await ingestN(lifecycle, 1)
    const { appendFileSync } = await import('fs')
    appendFileSync(join(caseDir, 'manifest.jsonl'), 'not json\n')

    await expect(lifecycle.deleteMany(caseId, [a.id])).rejects.toThrow()
    expect(getCapture(a.id)).toBeDefined()
    expect(mhtmlExists(a)).toBe(true)
  })
})

// Known-answer test for the refused deletion (X47, #1332): with no operator name, a delete
// signs nothing and removes nothing, and once a name is saved the same delete signs under it.
describe('createCaptureLifecycle deletion without an operator name (X47)', () => {
  let tempDir: string
  let caseId: string
  let caseDir: string
  let selectorStub: SelectorLifecycle

  beforeEach(async () => {
    tempDir = mkdtempSync(join(tmpdir(), 'birdbrain-lifecycle-unnamed-'))
    initStorage(join(tempDir, 'captures'))
    await initDatabase(':memory:')
    initSettings(tempDir)
    updateSettings({ operatorName: 'Test Operator' })
    resetInstallationId()
    initInstallationId(tempDir)
    caseId = createCase({ name: 'Unnamed' }).id
    ensureCaseDir(caseId)
    caseDir = join(tempDir, 'captures', caseId)
    initManifest(caseDir)
    selectorStub = { runActiveSelectorsForCapture: vi.fn() } as unknown as SelectorLifecycle
  })

  afterEach(() => {
    closeDatabase()
    resetInstallationId()
    rmSync(tempDir, { recursive: true, force: true })
    vi.restoreAllMocks()
  })

  function chainBytes(): string {
    return readFileSync(join(caseDir, 'manifest.jsonl'), 'utf-8')
  }

  async function ingestOne(
    lifecycle: ReturnType<typeof createCaptureLifecycle>,
    n: number
  ): Promise<Capture> {
    const { capture } = await lifecycle.ingest(
      buildIngestParams(caseId, Buffer.from(`unnamed-body-${n}`), {
        url: `https://example.com/unnamed-${n}`
      })
    )
    return capture
  }

  for (const blank of ['', '   ']) {
    it(`deleteMany refuses with operator_name_required and appends nothing (${JSON.stringify(blank)})`, async () => {
      const lifecycle = createCaptureLifecycle({ selectorLifecycle: selectorStub })
      const a = await ingestOne(lifecycle, 1)
      const b = await ingestOne(lifecycle, 2)
      updateSettings({ operatorName: blank })
      const before = chainBytes()

      const result = await lifecycle.deleteMany(caseId, [a.id, b.id])

      expect(result.outcomes).toEqual([
        { captureId: a.id, status: 'rejected', reason: 'operator_name_required' },
        { captureId: b.id, status: 'rejected', reason: 'operator_name_required' }
      ])
      expect(result.deletedIds).toEqual([])
      expect(result.failedIds).toEqual([])
      expect(result.manifest.committedEntries).toBe(0)
      expect(chainBytes()).toBe(before)
      for (const capture of [a, b]) {
        expect(getCapture(capture.id)).toBeDefined()
        expect(existsSync(join(getStorageRoot(), capture.mhtmlPath!))).toBe(true)
      }
    })

    it(`delete refuses with OperatorNameRequiredError and appends nothing (${JSON.stringify(blank)})`, async () => {
      const lifecycle = createCaptureLifecycle({ selectorLifecycle: selectorStub })
      const a = await ingestOne(lifecycle, 1)
      updateSettings({ operatorName: blank })
      const before = chainBytes()

      await expect(lifecycle.delete(a.id)).rejects.toBeInstanceOf(OperatorNameRequiredError)

      expect(chainBytes()).toBe(before)
      expect(getCapture(a.id)).toBeDefined()
      expect(existsSync(join(getStorageRoot(), a.mhtmlPath!))).toBe(true)
    })
  }

  it('signs the deletion under the name once one is saved, trimmed as ingest trims it', async () => {
    const lifecycle = createCaptureLifecycle({ selectorLifecycle: selectorStub })
    const a = await ingestOne(lifecycle, 1)
    const b = await ingestOne(lifecycle, 2)
    updateSettings({ operatorName: '' })
    await expect(lifecycle.delete(a.id)).rejects.toBeInstanceOf(OperatorNameRequiredError)

    updateSettings({ operatorName: '  Saved Operator  ' })
    expect(await lifecycle.delete(a.id)).toBe(true)
    const batch = await lifecycle.deleteMany(caseId, [b.id])

    expect(batch.deletedIds).toEqual([b.id])
    const deletions = chainBytes()
      .split('\n')
      .filter(Boolean)
      .map((line) => JSON.parse(line) as Record<string, unknown>)
      .filter((entry) => entry.type === 'deletion')
    expect(deletions.map((entry) => [entry.captureId, entry.operatorName])).toEqual([
      [a.id, 'Saved Operator'],
      [b.id, 'Saved Operator']
    ])
    expect(verifyManifestChain(caseDir).valid).toBe(true)
  })

  it('still removes a legacy html capture, which signs no entry', async () => {
    const legacy = insertCapture({
      caseId,
      url: 'https://legacy.example.com',
      title: 'Legacy',
      hash: 'y'.repeat(64),
      timestamp: '2026-04-05T12:00:00.000Z'
    })
    updateSettings({ operatorName: '' })
    const lifecycle = createCaptureLifecycle({ selectorLifecycle: selectorStub })

    expect(await lifecycle.delete(legacy.id)).toBe(true)
    expect(getCapture(legacy.id)).toBeUndefined()
  })
})

describe('createCaptureLifecycle.verify', () => {
  let tempDir: string
  let caseId: string
  let selectorStub: SelectorLifecycle

  beforeEach(async () => {
    tempDir = mkdtempSync(join(tmpdir(), 'birdbrain-lifecycle-verify-'))
    initStorage(join(tempDir, 'captures'))
    // Ingest reads the Egress to decide the TLS re-fetch (ADR-0032).
    initSettings(tempDir)
    await initDatabase(':memory:')
    caseId = createCase({ name: 'Verify' }).id
    ensureCaseDir(caseId)
    initManifest(join(tempDir, 'captures', caseId))
    selectorStub = { runActiveSelectorsForCapture: vi.fn() } as unknown as SelectorLifecycle
  })

  afterEach(() => {
    closeDatabase()
    rmSync(tempDir, { recursive: true, force: true })
    vi.restoreAllMocks()
  })

  it('returns missing for an unknown capture id', async () => {
    const lifecycle = createCaptureLifecycle({ selectorLifecycle: selectorStub })
    const result = await lifecycle.verify('does-not-exist')
    expect(result.status).toBe('missing')
  })

  it('returns verified for an intact freshly-ingested capture', async () => {
    const lifecycle = createCaptureLifecycle({ selectorLifecycle: selectorStub })
    const { capture } = await lifecycle.ingest(buildIngestParams(caseId, Buffer.from('verify-me')))

    const result = await lifecycle.verify(capture.id)

    expect(result.status).toBe('verified')
    expect(result.storedHash).toBe(result.computedHash)
  })

  it('reports the trusted-time axis orthogonally to integrity (pending before stamping)', async () => {
    const lifecycle = createCaptureLifecycle({ selectorLifecycle: selectorStub })
    const { capture } = await lifecycle.ingest(
      buildIngestParams(caseId, Buffer.from('not-stamped'))
    )

    const result = await lifecycle.verify(capture.id)

    // Integrity is verified even though no trusted timestamp exists yet — the
    // axes are independent; lacking a timestamp is NOT "not verified".
    expect(result.status).toBe('verified')
    expect(result.trustedTime).toBe('pending')
  })

  it('reports rfc3161 with TSA identity once a timestamp entry anchors the capture', async () => {
    const lifecycle = createCaptureLifecycle({ selectorLifecycle: selectorStub })
    const { capture } = await lifecycle.ingest(buildIngestParams(caseId, Buffer.from('stamp-me')))

    const caseDir = join(tempDir, 'captures', caseId)
    const token = buildSyntheticToken({
      contentHash: capture.hash,
      genTime: new Date('2026-05-30T09:05:00.000Z'),
      tsaDnsName: 'tsa.example.com'
    })
    appendManifestEntry(caseDir, {
      type: 'timestamp',
      caseId,
      captureContentHash: capture.hash,
      timestamp: '2026-05-30T09:05:00.000Z',
      tsaToken: token.toString('base64'),
      operatorId: 'op-1',
      operatorName: 'Op',
      toolVersion: '0.1.0'
    })

    const result = await lifecycle.verify(capture.id)

    expect(result.status).toBe('verified')
    expect(result.trustedTime).toBe('rfc3161')
    expect(result.tsaName).toBe('tsa.example.com')
    expect(result.stampedAt).toBe('2026-05-30T09:05:00.000Z')
  })

  it('returns the same verdict without writing when record is false (ADR-0038)', async () => {
    const lifecycle = createCaptureLifecycle({ selectorLifecycle: selectorStub })
    const { capture } = await lifecycle.ingest(buildIngestParams(caseId, Buffer.from('read-only')))
    await flushImmediate()
    // A stamp the mirror has not caught up with: the recording path would
    // reconcile trusted_time_status, so an unchanged row proves nothing ran.
    const token = buildSyntheticToken({
      contentHash: capture.hash,
      genTime: new Date('2026-05-30T09:05:00.000Z'),
      tsaDnsName: 'tsa.example.com'
    })
    appendManifestEntry(join(tempDir, 'captures', caseId), {
      type: 'timestamp',
      caseId,
      captureContentHash: capture.hash,
      timestamp: '2026-05-30T09:05:00.000Z',
      tsaToken: token.toString('base64'),
      operatorId: 'op-1',
      operatorName: 'Op',
      toolVersion: '0.1.0'
    })
    const before = getCapture(capture.id)

    const result = await verifyCapture(capture.id, undefined, { record: false })

    expect(result.status).toBe('verified')
    expect(result.trustedTime).toBe('rfc3161')
    expect(getCapture(capture.id)).toEqual(before)
    expect(before?.lastVerifiedStatus).toBeUndefined()
  })

  // #943. A lifecycle on a second root beside the storage root, with no timestamp worker.
  function lifecycleAtOtherRoot() {
    const otherRoot = join(tempDir, 'other-captures')
    const store = createCaptureStore({ getRoot: () => otherRoot })
    mkdirSync(store.caseDir(caseId), { recursive: true })
    initManifest(store.caseDir(caseId))
    expect(store.caseDir(caseId)).not.toBe(join(getStorageRoot(), caseId))
    return { store, lifecycle: createCaptureLifecycle({ selectorLifecycle: selectorStub, store }) }
  }

  function appendStamp(caseDir: string, contentHash: string): void {
    const token = buildSyntheticToken({
      contentHash,
      genTime: new Date('2026-05-30T09:05:00.000Z'),
      tsaDnsName: 'tsa.example.com'
    })
    appendManifestEntry(caseDir, {
      type: 'timestamp',
      caseId,
      captureContentHash: contentHash,
      timestamp: '2026-05-30T09:05:00.000Z',
      tsaToken: token.toString('base64'),
      operatorId: 'op-1',
      operatorName: 'Op',
      toolVersion: '0.1.0'
    })
  }

  it("resolves trusted time from the injected store's manifest", async () => {
    const { store, lifecycle } = lifecycleAtOtherRoot()
    const { capture } = await lifecycle.ingest(buildIngestParams(caseId, Buffer.from('elsewhere')))
    appendStamp(store.caseDir(caseId), capture.hash)

    expect(await lifecycle.verify(capture.id)).toMatchObject({
      status: 'verified',
      trustedTime: 'rfc3161',
      tsaName: 'tsa.example.com',
      stampedAt: '2026-05-30T09:05:00.000Z'
    })
    expect(getCapture(capture.id)?.trustedTimeStatus).toBe('rfc3161')
  })

  it('takes no stamp from the storage root for a Capture in another store', async () => {
    const { store, lifecycle } = lifecycleAtOtherRoot()
    const { capture } = await lifecycle.ingest(buildIngestParams(caseId, Buffer.from('unstamped')))
    appendStamp(join(getStorageRoot(), caseId), capture.hash)

    const recorded = await lifecycle.verify(capture.id)
    expect(recorded).toMatchObject({ status: 'verified', trustedTime: 'pending' })
    expect(recorded.tsaName).toBeUndefined()
    const row = getCapture(capture.id)
    expect(row?.trustedTimeStatus).toBe('pending')

    const readOnly = await verifyCapture(capture.id, store, { record: false })
    expect(readOnly).toMatchObject({ status: 'verified', trustedTime: 'pending' })
    expect(getCapture(capture.id)).toEqual(row)
  })

  it('FAILS verify with a screenshot-specific reason when the on-disk .png is overwritten (#118 AC#5)', async () => {
    const { writeFileSync } = await import('fs')
    const lifecycle = createCaptureLifecycle({ selectorLifecycle: selectorStub })
    const { capture } = await lifecycle.ingest(
      buildIngestParams(caseId, Buffer.from('mhtml-body'), {
        screenshot: Buffer.from('original-screenshot')
      })
    )

    // Unchanged screenshot verifies.
    expect((await lifecycle.verify(capture.id)).status).toBe('verified')

    // Tamper the screenshot bytes on disk; MHTML is untouched.
    writeFileSync(join(getStorageRoot(), capture.screenshotPath!), Buffer.from('tampered-bytes'))

    const result = await lifecycle.verify(capture.id)
    expect(result.status).toBe('tampered')
    expect(result.reason).toMatch(/screenshot/i)
  })

  it('FAILS verify with a text-specific reason when the on-disk .txt is overwritten (#118 AC#5 mirror)', async () => {
    const { writeFileSync } = await import('fs')
    const lifecycle = createCaptureLifecycle({ selectorLifecycle: selectorStub })
    const { capture } = await lifecycle.ingest(
      buildIngestParams(caseId, Buffer.from('mhtml-body'), { textContent: 'original text' })
    )

    expect((await lifecycle.verify(capture.id)).status).toBe('verified')

    const txtPath = join(getStorageRoot(), caseId, `${capture.id}.txt`)
    writeFileSync(txtPath, 'tampered text', 'utf-8')

    const result = await lifecycle.verify(capture.id)
    expect(result.status).toBe('tampered')
    expect(result.reason).toMatch(/text/i)
  })

  // #234: the defect being closed. Before this fix, verifySidecars trusted
  // captures.text_hash / captures.screenshot_hash -- a DB mirror an attacker
  // (or a bug) can edit right alongside the sidecar file. Editing BOTH
  // together, so they agree with each other, must still be caught because the
  // SIGNED manifest entry -- which neither edit touches -- still holds the
  // original digest. Proven non-vacuous below by reintroducing the defect.
  it('FAILS verify when the .txt sidecar AND its DB mirror are edited together (#234)', async () => {
    const lifecycle = createCaptureLifecycle({ selectorLifecycle: selectorStub })
    const { capture } = await lifecycle.ingest(
      buildIngestParams(caseId, Buffer.from('mhtml-body'), { textContent: 'original text' })
    )
    expect((await lifecycle.verify(capture.id)).status).toBe('verified')

    const tampered = 'tampered text, and the mirror now agrees'
    const { writeFileSync } = await import('fs')
    const txtPath = join(getStorageRoot(), caseId, `${capture.id}.txt`)
    writeFileSync(txtPath, tampered, 'utf-8')
    // The mirror is edited to MATCH the tampered sidecar -- exactly the
    // scenario migrations.ts:369 says the manifest, not this column, must
    // arbitrate.
    const matchingHash = createHash('sha256').update(tampered).digest('hex')
    getDb().prepare('UPDATE captures SET text_hash = ? WHERE id = ?').run(matchingHash, capture.id)
    expect(getCapture(capture.id)?.textHash).toBe(matchingHash) // fixture check: mirror really did move

    const result = await lifecycle.verify(capture.id)
    expect(result.status).toBe('tampered')
    expect(result.reason).toMatch(/text/i)
  })

  it('FAILS verify when the .png sidecar AND its DB mirror are edited together (#234)', async () => {
    const lifecycle = createCaptureLifecycle({ selectorLifecycle: selectorStub })
    const { capture } = await lifecycle.ingest(
      buildIngestParams(caseId, Buffer.from('mhtml-body'), {
        screenshot: Buffer.from('original-screenshot')
      })
    )
    expect((await lifecycle.verify(capture.id)).status).toBe('verified')

    const tamperedBytes = Buffer.from('tampered-bytes, mirror now agrees too')
    const { writeFileSync } = await import('fs')
    writeFileSync(join(getStorageRoot(), capture.screenshotPath!), tamperedBytes)
    const matchingHash = createHash('sha256').update(tamperedBytes).digest('hex')
    getDb()
      .prepare('UPDATE captures SET screenshot_hash = ? WHERE id = ?')
      .run(matchingHash, capture.id)
    expect(getCapture(capture.id)?.screenshotHash).toBe(matchingHash)

    const result = await lifecycle.verify(capture.id)
    expect(result.status).toBe('tampered')
    expect(result.reason).toMatch(/screenshot/i)
  })

  // #1661: an absent file shows nothing about whether any bytes changed, so it
  // is reported as missing, the status an unreadable page file already gets.
  const sha256 = (data: string): string => createHash('sha256').update(data).digest('hex')
  const textPathOf = (id: string): string => join(getStorageRoot(), caseId, `${id}.txt`)

  it('reports missing, not tampered, when the recorded screenshot file is absent (#1661)', async () => {
    const lifecycle = createCaptureLifecycle({ selectorLifecycle: selectorStub })
    const { capture } = await lifecycle.ingest(
      buildIngestParams(caseId, Buffer.from('mhtml-body'), { screenshot: Buffer.from('shot') })
    )
    expect((await lifecycle.verify(capture.id)).status).toBe('verified')

    rmSync(join(getStorageRoot(), capture.screenshotPath!))

    const result = await lifecycle.verify(capture.id)
    expect(result.status).toBe('missing')
    expect(result.reason).toBe(
      'Screenshot missing: expected ' + sha256('shot').slice(0, 12) + '...'
    )
    expect(result.chainValid).toBe(true)
    expect(getCapture(capture.id)?.lastVerifiedStatus).toBe('missing')
  })

  it('reports missing, not tampered, when the recorded extracted-text file is absent (#1661)', async () => {
    const lifecycle = createCaptureLifecycle({ selectorLifecycle: selectorStub })
    const { capture } = await lifecycle.ingest(
      buildIngestParams(caseId, Buffer.from('mhtml-body'), { textContent: 'original text' })
    )
    expect((await lifecycle.verify(capture.id)).status).toBe('verified')

    rmSync(textPathOf(capture.id))

    const result = await lifecycle.verify(capture.id)
    expect(result.status).toBe('missing')
    expect(result.reason).toBe(
      'Extracted text missing: expected ' + sha256('original text').slice(0, 12) + '...'
    )
    expect(result.chainValid).toBe(true)
    expect(getCapture(capture.id)?.lastVerifiedStatus).toBe('missing')
  })

  it('reports an altered file as tampered even when the other recorded file is absent (#1661)', async () => {
    const { writeFileSync } = await import('fs')
    const lifecycle = createCaptureLifecycle({ selectorLifecycle: selectorStub })
    const params = { screenshot: Buffer.from('shot'), textContent: 'original text' }

    const { capture: textAltered } = await lifecycle.ingest(
      buildIngestParams(caseId, Buffer.from('first-body'), params)
    )
    rmSync(join(getStorageRoot(), textAltered.screenshotPath!))
    writeFileSync(textPathOf(textAltered.id), 'altered text', 'utf-8')
    const first = await lifecycle.verify(textAltered.id)
    expect(first.status).toBe('tampered')
    expect(first.reason).toBe(
      'Extracted text hash mismatch: expected ' +
        sha256('original text') +
        ', got ' +
        sha256('altered text')
    )

    const { capture: shotAltered } = await lifecycle.ingest(
      buildIngestParams(caseId, Buffer.from('second-body'), params)
    )
    writeFileSync(join(getStorageRoot(), shotAltered.screenshotPath!), 'altered shot')
    rmSync(textPathOf(shotAltered.id))
    const second = await lifecycle.verify(shotAltered.id)
    expect(second.status).toBe('tampered')
    expect(second.reason).toBe(
      'Screenshot hash mismatch: expected ' + sha256('shot') + ', got ' + sha256('altered shot')
    )
  })

  it('does not check a file with no recorded hash, including after an absent one (#1661)', async () => {
    const { writeFileSync } = await import('fs')
    const lifecycle = createCaptureLifecycle({ selectorLifecycle: selectorStub })

    // No screenshot recorded and none on disk: not reported as missing.
    const { capture: noShot } = await lifecycle.ingest(
      buildIngestParams(caseId, Buffer.from('first-body'))
    )
    expect(getCapture(noShot.id)?.screenshotHash).toBeUndefined()
    expect((await lifecycle.verify(noShot.id)).status).toBe('verified')

    // No text recorded: the absent screenshot lets the scan continue, and a
    // stray text file still yields no finding of its own.
    const { capture: noText } = await lifecycle.ingest(
      buildIngestParams(caseId, Buffer.from('second-body'), {
        screenshot: Buffer.from('shot'),
        textContent: ''
      })
    )
    expect(getCapture(noText.id)?.textHash).toBeUndefined()
    writeFileSync(textPathOf(noText.id), 'stray text', 'utf-8')
    rmSync(join(getStorageRoot(), noText.screenshotPath!))
    const result = await lifecycle.verify(noText.id)
    expect(result.status).toBe('missing')
    expect(result.reason).toBe(
      'Screenshot missing: expected ' + sha256('shot').slice(0, 12) + '...'
    )
  })

  // The capture engine's two files are bound to the signed entry as the
  // screenshot is: a changed file is tampered, an absent one missing (#1661).
  describe('the Transaction Record and the PDF', () => {
    const ENGINE_ID = 'engine-capture'
    const cases = [
      {
        type: 'warc.gz',
        label: 'Transaction Record',
        column: 'transaction_record_hash',
        hash: ENGINE_HASHES.transactionRecord
      },
      { type: 'pdf', label: 'PDF', column: 'pdf_hash', hash: ENGINE_HASHES.pdf }
    ] as const

    async function seeded(): Promise<Capture> {
      const store = createCaptureStore({ getRoot: getStorageRoot })
      const caseDir = join(getStorageRoot(), caseId)
      return seedEngineCapture({ caseDir, caseId, captureId: ENGINE_ID, store })
    }
    const pathOf = (type: string): string => join(getStorageRoot(), caseId, `${ENGINE_ID}.${type}`)

    it('verifies a Capture whose files match the hashes its entry signs', async () => {
      const lifecycle = createCaptureLifecycle({ selectorLifecycle: selectorStub })
      await seeded()
      await expect(lifecycle.verify(ENGINE_ID)).resolves.toMatchObject({ status: 'verified' })
    })

    it('streams both files instead of reading either whole', async () => {
      const real = createCaptureStore({ getRoot: getStorageRoot })
      const store: CaptureStore = {
        ...real,
        readArtifact: (c, id, type) => {
          if (type === 'warc.gz' || type === 'pdf') throw new Error(`read ${type} whole`)
          return real.readArtifact(c, id, type)
        }
      }
      const lifecycle = createCaptureLifecycle({ selectorLifecycle: selectorStub, store })
      await seeded()
      await expect(lifecycle.verify(ENGINE_ID)).resolves.toMatchObject({ status: 'verified' })
    })

    it.each(cases)(
      'reports a changed $label as tampered, even when the row agrees with it',
      async ({ type, label, column, hash }) => {
        const lifecycle = createCaptureLifecycle({ selectorLifecycle: selectorStub })
        await seeded()
        const altered = Buffer.from(`altered ${label}`)
        writeFileSync(pathOf(type), altered)
        const alteredHash = createHash('sha256').update(altered).digest('hex')
        getDb()
          .prepare(`UPDATE captures SET ${column} = ? WHERE id = ?`)
          .run(alteredHash, ENGINE_ID)

        const result = await lifecycle.verify(ENGINE_ID)

        expect(result.status).toBe('tampered')
        expect(result.reason).toBe(`${label} hash mismatch: expected ${hash}, got ${alteredHash}`)
      }
    )

    it.each(cases)('reports an absent $label as missing', async ({ type, label, hash }) => {
      const lifecycle = createCaptureLifecycle({ selectorLifecycle: selectorStub })
      await seeded()
      rmSync(pathOf(type))

      const result = await lifecycle.verify(ENGINE_ID)

      expect(result.status).toBe('missing')
      expect(result.reason).toBe(`${label} missing: expected ${hash.slice(0, 12)}...`)
      expect(result.chainValid).toBe(true)
      expect(getCapture(ENGINE_ID)?.lastVerifiedStatus).toBe('missing')
    })
  })

  it('FAILS verify when the capture is truncated out of the manifest chain (#X-2)', async () => {
    const { readFileSync, writeFileSync } = await import('fs')
    const { MANIFEST_FILENAME } = await import('@shared/constants')
    const lifecycle = createCaptureLifecycle({ selectorLifecycle: selectorStub })

    const { capture: first } = await lifecycle.ingest(
      buildIngestParams(caseId, Buffer.from('first-body'))
    )
    const { capture: second } = await lifecycle.ingest(
      buildIngestParams(caseId, Buffer.from('second-body'))
    )
    expect((await lifecycle.verify(second.id)).status).toBe('verified')

    // Truncate the manifest suffix so the second capture's entry (and anything
    // after it) is gone. The remaining prefix is a shorter, still-internally-
    // valid chain — the MHTML bytes on disk are untouched — but the second
    // capture is no longer anchored.
    const manifestPath = join(getStorageRoot(), caseId, MANIFEST_FILENAME)
    const lines = readFileSync(manifestPath, 'utf-8')
      .split('\n')
      .filter((l) => l.trim())
    const cut = lines.findIndex(
      (l) => (JSON.parse(l) as { captureId?: string }).captureId === second.id
    )
    writeFileSync(manifestPath, lines.slice(0, cut).join('\n') + '\n', 'utf-8')

    // The surviving prefix still verifies the first capture...
    expect((await lifecycle.verify(first.id)).status).toBe('verified')
    // ...but the orphaned second capture must NOT report verified.
    const result = await lifecycle.verify(second.id)
    expect(result.status).toBe('chain-broken')
    expect(result.chainValid).toBe(true)
    expect(result.reason).toMatch(/anchor/i)
  })

  // KAT for the fourth outcome (X25): a chain holding a signed entry from a
  // newer schema is reported as such, never as a broken chain or as tampering.
  it('reports verifier-too-old for a chain with a newer-schema entry, and persists it', async () => {
    const { writeFileSync } = await import('fs')
    const { MANIFEST_FILENAME } = await import('@shared/constants')
    const lifecycle = createCaptureLifecycle({ selectorLifecycle: selectorStub })
    const { capture } = await lifecycle.ingest(buildIngestParams(caseId, Buffer.from('mhtml-body')))
    const manifestPath = join(getStorageRoot(), caseId, MANIFEST_FILENAME)
    writeFileSync(manifestPath, appendFutureEntry(readFileSync(manifestPath, 'utf-8'), caseId))

    const result = await lifecycle.verify(capture.id)
    expect(result.status).toBe('verifier-too-old')
    expect(result.chainValid).toBe(false)
    expect(result.reason).toContain("Entry type 'annotation-burn' from a newer schema")
    expect(result.reason).toContain('verifier too old')
    expect(getCapture(capture.id)?.lastVerifiedStatus).toBe('verifier-too-old')
  })

  it('makes no byte-level claim on a chain this build cannot read', async () => {
    // The same precedence chain-broken has: a stored-hash comparison is only
    // meaningful against a chain that verified, so it is never reached here.
    const { writeFileSync } = await import('fs')
    const { MANIFEST_FILENAME } = await import('@shared/constants')
    const lifecycle = createCaptureLifecycle({ selectorLifecycle: selectorStub })
    const { capture } = await lifecycle.ingest(buildIngestParams(caseId, Buffer.from('mhtml-body')))
    const manifestPath = join(getStorageRoot(), caseId, MANIFEST_FILENAME)
    writeFileSync(manifestPath, appendFutureEntry(readFileSync(manifestPath, 'utf-8'), caseId))
    writeFileSync(join(getStorageRoot(), capture.mhtmlPath!), 'changed bytes')

    expect((await lifecycle.verify(capture.id)).status).toBe('verifier-too-old')
  })

  it('still reports chain-broken when the edited entry also claims a newer schema', async () => {
    const { writeFileSync } = await import('fs')
    const { MANIFEST_FILENAME } = await import('@shared/constants')
    const lifecycle = createCaptureLifecycle({ selectorLifecycle: selectorStub })
    const { capture } = await lifecycle.ingest(buildIngestParams(caseId, Buffer.from('mhtml-body')))
    const manifestPath = join(getStorageRoot(), caseId, MANIFEST_FILENAME)
    const lines = readFileSync(manifestPath, 'utf-8')
      .split('\n')
      .filter((l) => l.trim())
    const at = lines.findIndex(
      (l) => (JSON.parse(l) as { captureId?: string }).captureId === capture.id
    )
    // Editing the body and bumping its version in one go: the entry's own hash
    // is checked before the too-old outcome is reported, so the bump buys nothing.
    const edited = { ...JSON.parse(lines[at]), url: 'https://elsewhere.example', schemaVersion: 99 }
    lines[at] = JSON.stringify(edited)
    writeFileSync(manifestPath, lines.join('\n') + '\n', 'utf-8')

    const result = await lifecycle.verify(capture.id)
    expect(result.status).toBe('chain-broken')
    expect(result.reason).toBe('Entry hash mismatch')
  })

  it('verifies a legacy capture with no recorded sidecar hashes (#118 grandfathering)', async () => {
    // No screenshot, empty textContent → no recorded hashes → not sidecar-checked.
    const lifecycle = createCaptureLifecycle({ selectorLifecycle: selectorStub })
    const { capture } = await lifecycle.ingest(
      buildIngestParams(caseId, Buffer.from('mhtml-body'), { textContent: '' })
    )

    const stored = getCapture(capture.id)
    expect(stored?.screenshotHash).toBeUndefined()
    expect(stored?.textHash).toBeUndefined()
    expect((await lifecycle.verify(capture.id)).status).toBe('verified')
  })
})

// ADR-0059, rule 1, on a Case no import created: a row's own id is confirmed when a `capture` or
// `exhibit` entry of any of the Case's chains acquired it, and by nothing else. The member and
// lineage chains are read only when the local Manifest does not answer.
describe('confirmedIdResolver', () => {
  const row = { id: 'row', caseId: 'case' }
  const custody = { entries: [], imports: [] }

  it.each([
    ['the local Manifest acquired it', ['row'], [], 'row'],
    ['a member or lineage chain acquired it', [], ['row'], 'row'],
    ['no chain acquired it', ['other'], ['another'], undefined]
  ])('answers when %s', (_label, local, others, expected) => {
    const confirmed = confirmedIdResolver('/nowhere', () => custody, {
      local: new Set(local),
      others: () => new Set(others)
    })
    expect(confirmed(row)).toBe(expected)
  })

  it('reads the other chains only when the local Manifest does not answer', () => {
    const others = vi.fn(() => new Set<string>())
    const confirmed = confirmedIdResolver('/nowhere', () => custody, {
      local: new Set(['row']),
      others
    })
    expect(confirmed(row)).toBe('row')
    expect(others).not.toHaveBeenCalled()
  })

  it('confirms an acquired own id on a Case whose local Manifest does not verify', () => {
    const confirmed = confirmedIdResolver('/nowhere', () => undefined, {
      local: new Set(),
      others: () => new Set(['row'])
    })
    expect(confirmed(row)).toBe('row')
    expect(confirmed({ id: 'renamed', caseId: 'case' })).toBeUndefined()
  })

  // Rule 1 accepts the one Chain Id the anchored id map renames to a row. Two leave the row
  // unconfirmed, whichever chains acquired them and whether or not one acquired the row's own id.
  it('confirms one id the anchored map renames to the row, and none when it renames two', () => {
    const dir = mkdtempSync(join(tmpdir(), 'bb-resolver-'))
    try {
      const map = { sourceCaseId: 'source', caseId: 'case', remapped: { a: 'row', b: 'row' } }
      writeFileSync(join(dir, IMPORT_ID_MAP_FILENAME), canonicalStringify(map))
      const idMapSha256 = createHash('sha256').update(canonicalStringify(map)).digest('hex')
      // Only the fields `readAnchoredIdMap` reads of the import that anchored the map.
      const imports = [{ caseId: 'case', idMapSha256 }] as unknown as ManifestImportEntry[]
      const resolver = (local: string[], others: string[]) =>
        confirmedIdResolver(dir, () => ({ entries: [], imports }), {
          local: new Set(local),
          others: () => new Set(others)
        })

      expect(resolver(['a'], [])(row)).toBe('a')
      expect(resolver([], ['b'])(row)).toBe('b')
      expect(resolver(['a'], ['b', 'row'])(row)).toBeUndefined()
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('counts only capture and exhibit entries as acquiring an id', () => {
    expect([
      ...acquiredIds([
        { type: 'capture', captureId: 'a' },
        { type: 'exhibit', exhibitId: 'b' },
        { type: 'deletion', captureId: 'c' },
        { type: 'derivation', parentExhibitId: 'd' },
        { type: 'renumber', assignments: [{ exhibitId: 'e' }] }
      ])
    ]).toEqual(['a', 'b'])
  })
})
