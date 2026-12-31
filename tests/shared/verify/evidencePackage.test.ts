import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import {
  mkdtempSync,
  rmSync,
  readFileSync,
  writeFileSync,
  mkdirSync,
  existsSync,
  symlinkSync
} from 'fs'
import { join, dirname } from 'path'
import { tmpdir } from 'os'
import { Readable } from 'stream'
import { createHash } from 'crypto'
import { initDatabase, closeDatabase } from '@main/services/db/core'
import { createCase } from '@main/services/db/caseRepo'
import { insertCapture } from '@main/services/db/captureRepo'
import { listExhibits } from '@main/services/db/exhibitRepo'
import { initStorage, ensureCaseDir } from '@main/services/storage'
import { appendManifestEntry, initManifest } from '@main/services/manifest'
import { ingestMhtmlCapture, createCaptureLifecycle } from '@main/services/captureLifecycle'
import * as captureLifecycleModule from '@main/services/captureLifecycle'
import { createSelectorLifecycle } from '@main/services/selectorLifecycle'
import { generateReport, UnconfirmedSelection } from '@main/services/export'
import { initSettings, updateSettings } from '@main/services/settings'
import { initInstallationId, resetInstallationId } from '@main/services/installationId'
import { getPublicKeyPem, signEntryHash } from '@main/services/signingKey'
import { verifyEvidencePackage } from '@shared/verify/evidencePackage'
import type { PackageCheck, PackageVerifyResult } from '@shared/verify/evidencePackage'
import { canonicalStringify } from '@shared/verify'
import { packageHash } from '@shared/verify/packageHash'
import {
  EVIDENCE_INDEX_SCHEMA_VERSION,
  EXPORT_ENTRY_REQUIRED_SCHEMA_VERSION,
  EvidencePackageSchema
} from '@shared/schemas'
import { importedChainWithUnknownKey, importedNewerChain } from '../../helpers/futureManifestEntry'
import { buildSyntheticToken } from '../../helpers/timestampFixtures'
import {
  chainText,
  dropExportEntry,
  dropTimestamps,
  firstFormCapture,
  forgeUnsignedCapture,
  makePreSigningPackage,
  readEntries,
  relinkExportEntry,
  resignExportEntry,
  writeManifest
} from '../../helpers/unsignedChain'
import { seedMixedKindCase, type MixedKindCase } from '../../helpers/mixedKindCase'
import {
  RECEIPT_MEMBER_ID,
  RECEIPT_TIME,
  RECEIPT_TSA,
  writeReceiptPackage
} from '../../helpers/receiptPackage'
import { MANIFEST_SCHEMA_VERSION } from '@shared/constants'
import type { ExportOptions } from '@shared/types'
import { defaultCaptureStore } from '@main/services/captureStore'
import {
  ENGINE_ENTRY_FIELDS_WITHOUT_FILES,
  seedEngineCapture,
  type EngineEntryFields
} from '../../helpers/captureEngineCapture'
import { ENGINE_HASHES } from '../../helpers/captureEnginePackage'
import { pdfPath, transactionRecordPath } from '../../../src/packages/evidence-package-layout/index'

// Parses a Birdbrain stored-ZIP (all entries STORE/method 0) into a name->bytes
// map, mirroring the export test's reader.
function readStoredZipEntries(path: string): Map<string, Buffer> {
  const zip = readFileSync(path)
  const entries = new Map<string, Buffer>()
  let offset = 0
  while (offset < zip.length && zip.readUInt32LE(offset) === 0x04034b50) {
    const method = zip.readUInt16LE(offset + 8)
    const compressedSize = zip.readUInt32LE(offset + 18)
    const nameLength = zip.readUInt16LE(offset + 26)
    const extraLength = zip.readUInt16LE(offset + 28)
    const nameStart = offset + 30
    const dataStart = nameStart + nameLength + extraLength
    const name = zip.subarray(nameStart, nameStart + nameLength).toString('utf-8')
    if (method !== 0) throw new Error(`Unexpected compressed ZIP entry in test: ${name}`)
    entries.set(name, zip.subarray(dataStart, dataStart + compressedSize))
    offset = dataStart + compressedSize
  }
  return entries
}

// Unzips a stored ZIP onto disk so verifyEvidencePackage(dir) can read it.
function unzipToDir(zipPath: string, destDir: string): void {
  for (const [name, bytes] of readStoredZipEntries(zipPath)) {
    const out = join(destDir, name)
    mkdirSync(dirname(out), { recursive: true })
    writeFileSync(out, bytes)
  }
}

function reasons(result: { checks: Array<{ reason?: string }> }): string[] {
  return result.checks.map((c) => c.reason ?? '').filter(Boolean)
}

function hasReason(result: { checks: Array<{ reason?: string }> }, needle: string): boolean {
  return reasons(result).some((r) => r.includes(needle))
}

const HEAD_MISMATCH =
  "evidence.json's head does not match the last entry this verifier read from manifest.jsonl"

interface EvidenceJson {
  schemaVersion: number
  captures: Array<{ id: string; timestampTokenPaths: string[] }>
  artifacts: Array<{ path: string; sha256?: string; sizeBytes?: number }>
}

// Reads evidence.json from the package, hands the parsed object to `mutate`, and
// writes it back — the read/mutate/write dance the tampering tests share.
function mutateEvidenceJson(pkgDir: string, mutate: (evidence: EvidenceJson) => void): void {
  const p = join(pkgDir, 'evidence.json')
  const evidence: EvidenceJson = JSON.parse(readFileSync(p, 'utf-8'))
  mutate(evidence)
  writeFileSync(p, JSON.stringify(evidence, null, 2))
}

// Re-signs export-entry.json with the packageHash recomputed from the CURRENT
// evidence.json artifact index, using the harness's real signing key. A test
// that legitimately changes the packaged artifact list (a dedup rename the
// packager would have produced itself) must reseal, or it hands the verifier a
// package whose signed statement of itself no longer matches its index — which
// the #836 binding rejects, correctly, for reasons unrelated to that test's
// subject.
function resealExportEntry(pkgDir: string): void {
  const p = join(pkgDir, 'export-entry.json')
  const entry = JSON.parse(readFileSync(p, 'utf-8')) as Record<string, unknown>
  const evidence: EvidenceJson = JSON.parse(readFileSync(join(pkgDir, 'evidence.json'), 'utf-8'))
  delete entry.entryHash
  delete entry.signature
  entry.packageHash = packageHash(
    evidence.artifacts as Array<{ path: string; sha256: string; sizeBytes: number }>
  )
  const entryHash = createHash('sha256').update(canonicalStringify(entry)).digest('hex')
  writeFileSync(p, JSON.stringify({ ...entry, entryHash, signature: signEntryHash(entryHash) }))
}

// A second name for the package folder, in `parent`. A junction needs no privilege on Windows, and
// the other systems ignore the type.
function linkTo(pkgDir: string, parent: string): string {
  const link = join(parent, 'package-link')
  symlinkSync(pkgDir, link, 'junction')
  return link
}

describe('verifyEvidencePackage', () => {
  let tempDir: string
  let caseId: string
  let pkgDir: string
  let captureId: string

  // Builds one good evidence package on disk and unzips it into pkgDir. The
  // capture carries a screenshot; a synthetic RFC 3161 token is appended whose
  // imprint equals the capture's content hash so the structural timestamp check
  // PASSes.
  beforeEach(async () => {
    tempDir = mkdtempSync(join(tmpdir(), 'bb-pkgverify-'))
    initStorage(join(tempDir, 'captures'))
    await initDatabase(':memory:')
    resetInstallationId()
    initInstallationId(tempDir)
    initSettings(tempDir)
    updateSettings({ operatorName: 'Test Operator', operatorRole: '', operatorOrganization: '' })

    const c = createCase({ name: 'Pkg Verify Case', description: 'verifier fixture' })
    caseId = c.id
    ensureCaseDir(caseId)
    initManifest(join(tempDir, 'captures', caseId))
    const selectorLifecycle = createSelectorLifecycle({ emitRematched: () => {} })
    const captureLifecycle = createCaptureLifecycle({ selectorLifecycle })

    const screenshot = Buffer.from('screenshot-png-bytes-for-pkg-verify')
    const { capture } = await ingestMhtmlCapture({
      caseId,
      url: 'https://example.com/page',
      title: 'Page',
      timestamp: '2026-04-05T12:00:00.000Z',
      stream: Readable.from([
        Buffer.from('<html><body>Packaged</body></html>')
      ]) as unknown as ReadableStream<Uint8Array>,
      textContent: 'extracted text',
      headers: {},
      browserVersion: '',
      userAgent: '',
      httpStatus: 200,
      extensionVersion: '',
      operatorId: 'op',
      operatorName: 'Test Operator',
      toolVersion: '0.1.0',
      screenshot
    })
    captureId = capture.id

    // Synthetic token bound to THIS capture's content hash so imprint matches.
    const token = buildSyntheticToken({
      contentHash: capture.hash,
      genTime: new Date('2026-04-05T12:01:00.000Z'),
      tsaDnsName: 'tsa.example.com'
    })
    appendManifestEntry(join(tempDir, 'captures', caseId), {
      type: 'timestamp',
      caseId,
      captureContentHash: capture.hash,
      timestamp: '2026-04-05T12:01:00.000Z',
      tsaToken: token.toString('base64'),
      operatorId: 'op',
      operatorName: 'Test Operator',
      toolVersion: '0.1.0'
    })

    const outputPath = join(tempDir, 'evidence.zip')
    const options: ExportOptions = {
      format: 'zip',
      include: {
        captures: true,
        screenshots: true,
        auditTrail: true,
        notes: false,
        annotations: 'none'
      },
      exportClass: 'evidence',
      outputPath
    }
    await generateReport(caseId, options, captureLifecycle)

    pkgDir = mkdtempSync(join(tmpdir(), 'bb-pkg-'))
    unzipToDir(outputPath, pkgDir)
  })

  afterEach(() => {
    closeDatabase()
    rmSync(tempDir, { recursive: true, force: true })
    if (pkgDir && existsSync(pkgDir)) rmSync(pkgDir, { recursive: true, force: true })
  })

  // #580. A `capture` entry with no matching `deletion` entry is a standing claim
  // that the case still holds that capture. The reviewed alpha package had three
  // of them — self-test entries removed without a deletion record — while
  // report.html asserted "15/15 integrity verified". The verifier must not call
  // such a package PASS, and its reasons must name the capture so a reader can
  // find it in the chain rather than being told only that a count disagrees.
  it('fails a package whose chain claims a capture the package does not contain', async () => {
    const caseDir = join(tempDir, 'captures', caseId)
    appendManifestEntry(caseDir, {
      type: 'capture',
      captureId: 'orphan-capture-id',
      caseId,
      url: 'birdbrain://pipeline-test',
      timestamp: '2026-04-05T12:02:00.000Z',
      contentHash: createHash('sha256').update('orphan').digest('hex'),
      sizeBytes: 0,
      operatorId: 'op',
      operatorName: 'Test Operator',
      toolVersion: '0.1.0'
    })

    const outputPath = join(tempDir, 'orphan-evidence.zip')
    await generateReport(
      caseId,
      {
        format: 'zip',
        include: {
          captures: true,
          screenshots: true,
          auditTrail: true,
          notes: false,
          annotations: 'none'
        },
        exportClass: 'evidence',
        outputPath
      },
      createCaptureLifecycle({
        selectorLifecycle: createSelectorLifecycle({ emitRematched: () => {} })
      })
    )

    const orphanDir = mkdtempSync(join(tmpdir(), 'bb-pkg-orphan-'))
    try {
      unzipToDir(outputPath, orphanDir)
      const result = verifyEvidencePackage(orphanDir)

      expect(result.pass, JSON.stringify(result.checks, null, 2)).toBe(false)
      expect(hasReason(result, 'orphan-capture-id')).toBe(true)

      // report.html must disclose the same gap rather than leaving the verifier
      // to be the only place it surfaces — a reader may never run the verifier.
      const report = readFileSync(join(orphanDir, 'report.html'), 'utf-8')
      expect(report).toContain('this package does not contain')
      expect(report).toContain('orphan-capture-id')
      expect(report).toContain('birdbrain://pipeline-test')

      // And evidence.json's count must agree with the document — both are folded
      // out of one resolution, so a disagreement means that stopped being true.
      // Read raw rather than through EvidencePackageSchema: that schema models
      // only the fields the verifier consumes, and strips `warnings`.
      const evidence = JSON.parse(readFileSync(join(orphanDir, 'evidence.json'), 'utf-8')) as {
        warnings: { unreconciledChainCaptureCount: number; unreconciledChainCaptureIds: string[] }
      }
      expect(evidence.warnings.unreconciledChainCaptureCount).toBe(1)
      expect(evidence.warnings.unreconciledChainCaptureIds).toEqual(['orphan-capture-id'])
    } finally {
      rmSync(orphanDir, { recursive: true, force: true })
    }
  })

  it('verifies a good package as PASS with the runbook present', () => {
    const result = verifyEvidencePackage(pkgDir)
    expect(result.pass, JSON.stringify(result.checks, null, 2)).toBe(true)
    expect(result.checks.some((c) => c.status === 'fail')).toBe(false)
    // The structural timestamp check passed and points to the runbook.
    expect(hasReason(result, 'openssl ts -verify')).toBe(true)
    expect(existsSync(join(pkgDir, 'VERIFY.md'))).toBe(true)
    // A case-scoped package ships export-entry.json too (#398): validated when
    // present, conferring no selection scope.
    expect(result.checks.find((c) => c.name === 'export entry')?.status).toBe('pass')
    expect(result.checks.find((c) => c.name === 'export scope')).toBeUndefined()
  })

  it('reports the resolved trusted-time axis (rfc3161 + TSA identity) in the timestamp check', () => {
    const result = verifyEvidencePackage(pkgDir)
    const ts = result.checks.find((c) => c.name === `capture ${captureId} timestamp`)
    expect(ts?.status).toBe('pass')
    expect(ts?.reason).toContain('rfc3161')
    expect(ts?.reason).toContain('tsa.example.com')
  })

  it('reports a pending axis when an eligible capture has no timestamp token', () => {
    // Drop the timestamp token from the signed entry: the capture is still a v2
    // capture (eligible) but now unstamped → pending, reported as a SKIP.
    const p = join(pkgDir, 'manifest.jsonl')
    const lines = readFileSync(p, 'utf-8')
      .split('\n')
      .filter((l) => l.trim())
    const kept = lines.filter((l) => JSON.parse(l).type !== 'timestamp')
    writeFileSync(p, kept.join('\n') + '\n')
    const result = verifyEvidencePackage(pkgDir)
    const ts = result.checks.find((c) => c.name === `capture ${captureId} timestamp`)
    expect(ts?.status).toBe('skip')
    expect(ts?.reason).toContain('pending')
  })

  it('FAILs with content-binding reason when an mhtml byte is mutated', () => {
    const p = join(pkgDir, 'pages', `${captureId}.mhtml`)
    const bytes = readFileSync(p)
    bytes[0] = bytes[0] ^ 0xff
    writeFileSync(p, bytes)
    const result = verifyEvidencePackage(pkgDir)
    expect(result.pass).toBe(false)
    expect(hasReason(result, 'content hash does not match manifest')).toBe(true)
  })

  it('FAILs with "Entry hash mismatch" when a manifest body field is mutated', () => {
    const p = join(pkgDir, 'manifest.jsonl')
    const lines = readFileSync(p, 'utf-8')
      .split('\n')
      .filter((l) => l.trim())
    const entry = JSON.parse(lines[0])
    entry.url = 'https://tampered.example.com'
    lines[0] = JSON.stringify(entry)
    writeFileSync(p, lines.join('\n') + '\n')
    const result = verifyEvidencePackage(pkgDir)
    expect(result.pass).toBe(false)
    expect(hasReason(result, 'Entry hash mismatch')).toBe(true)
  })

  it('FAILs with "Invalid signature" when a signature is stripped', () => {
    const p = join(pkgDir, 'manifest.jsonl')
    const lines = readFileSync(p, 'utf-8')
      .split('\n')
      .filter((l) => l.trim())
    const entry = JSON.parse(lines[0])
    delete entry.signature
    lines[0] = JSON.stringify(entry)
    writeFileSync(p, lines.join('\n') + '\n')
    const result = verifyEvidencePackage(pkgDir)
    expect(result.pass).toBe(false)
    expect(hasReason(result, 'Invalid signature')).toBe(true)
  })

  it('FAILs with timestamp byte-binding reason when the .tst token is mutated', () => {
    const tstPath = join(pkgDir, 'timestamps', `${captureId}.tst`)
    const bytes = readFileSync(tstPath)
    bytes[bytes.length - 1] = bytes[bytes.length - 1] ^ 0xff
    writeFileSync(tstPath, bytes)
    const result = verifyEvidencePackage(pkgDir)
    expect(result.pass).toBe(false)
    expect(result.checks.find((c) => c.name === `capture ${captureId} timestamp`)?.reason).toBe(
      `capture ${captureId}: timestamp token does not match the signed manifest`
    )
  })

  it('FAILs with screenshot-binding reason when the screenshot is swapped', () => {
    // Swap the screenshot bytes AND its evidence.json artifact record so the
    // §7.5 sweep passes — proving the chained screenshotHash is what catches it.
    const evidence = JSON.parse(readFileSync(join(pkgDir, 'evidence.json'), 'utf-8'))
    const rec = evidence.captures.find((c: { id: string }) => c.id === captureId)
    const shotPath = join(pkgDir, rec.screenshotPath)
    const swapped = Buffer.from('totally-different-screenshot-bytes')
    writeFileSync(shotPath, swapped)
    const newDigest = createHash('sha256').update(swapped).digest('hex')
    const artifact = evidence.artifacts.find((a: { path: string }) => a.path === rec.screenshotPath)
    artifact.sha256 = newDigest
    artifact.sizeBytes = swapped.length
    writeFileSync(join(pkgDir, 'evidence.json'), JSON.stringify(evidence, null, 2))
    const result = verifyEvidencePackage(pkgDir)
    expect(result.pass).toBe(false)
    expect(hasReason(result, 'screenshot hash does not match manifest')).toBe(true)
    // The artifact sweep was NOT the thing that caught it (it was kept consistent).
    expect(hasReason(result, 'sha256 does not match evidence.json')).toBe(false)
  })

  it('FAILs reconciliation (chain still PASS) when only evidence.json is edited', () => {
    const evidence = JSON.parse(readFileSync(join(pkgDir, 'evidence.json'), 'utf-8'))
    evidence.captures = []
    evidence.verificationMaterials.manifestHeadIndex = 999
    writeFileSync(join(pkgDir, 'evidence.json'), JSON.stringify(evidence, null, 2))
    const result = verifyEvidencePackage(pkgDir)
    expect(result.pass).toBe(false)
    // Chain itself is untouched and still verifies.
    expect(result.checks.find((c) => c.name === 'manifest chain')?.status).toBe('pass')
    expect(hasReason(result, 'evidence.json omits verified capture')).toBe(true)
    expect(result.checks.find((c) => c.name === 'evidence.json head')?.reason).toBe(HEAD_MISMATCH)
  })

  it('names the last entry it read when a line of manifest.jsonl cannot be read', () => {
    // evidence.json is untouched here, so the reason must not say that it was edited.
    const p = join(pkgDir, 'manifest.jsonl')
    const lines = readFileSync(p, 'utf-8')
      .split('\n')
      .filter((l) => l.trim())
    expect(lines.length).toBeGreaterThan(1)
    lines[lines.length - 2] = '{'
    writeFileSync(p, lines.join('\n') + '\n')

    const head = verifyEvidencePackage(pkgDir).checks.find((c) => c.name === 'evidence.json head')
    expect(head).toEqual({ name: 'evidence.json head', status: 'fail', reason: HEAD_MISMATCH })
  })

  it('FAILs with "path escapes package" when an artifact path traverses outside the package', () => {
    // Plant a secret file outside the package dir and point an artifact at it via
    // a traversal path. The sweep must reject it rather than read/verify it.
    const outsidePath = join(tempDir, 'escape.txt')
    const secret = Buffer.from('outside-the-package-secret')
    writeFileSync(outsidePath, secret)
    const evidence = JSON.parse(readFileSync(join(pkgDir, 'evidence.json'), 'utf-8'))
    evidence.artifacts.push({
      path: '../../escape.txt',
      sha256: createHash('sha256').update(secret).digest('hex'),
      sizeBytes: secret.length
    })
    writeFileSync(join(pkgDir, 'evidence.json'), JSON.stringify(evidence, null, 2))
    const result = verifyEvidencePackage(pkgDir)
    expect(result.pass).toBe(false)
    expect(hasReason(result, 'path escapes package')).toBe(true)
  })

  it('reads a package through a link as it reads the folder itself', () => {
    const direct = verifyEvidencePackage(pkgDir)
    expect(direct.pass, JSON.stringify(direct.checks, null, 2)).toBe(true)
    expect(verifyEvidencePackage(linkTo(pkgDir, tempDir))).toEqual(direct)
  })

  it.each([
    ['above the package', '../outside.txt'],
    ['in a folder whose name starts with the name of the package', '../package-link-2/outside.txt'],
    ['above the package, through a folder of it', 'pages/../../outside.txt']
  ])('refuses a listed file %s, read through a link', (_, path) => {
    const link = linkTo(pkgDir, tempDir)
    const bytes = Buffer.from('outside the package')
    mkdirSync(join(tempDir, 'package-link-2'))
    writeFileSync(join(link, path), bytes)
    // The row is sealed and its digest is right, so only the refusal can fail the package.
    mutateEvidenceJson(pkgDir, (evidence) => {
      const sha256 = createHash('sha256').update(bytes).digest('hex')
      evidence.artifacts.push({ path, sha256, sizeBytes: bytes.length })
    })
    resealExportEntry(pkgDir)

    const result = verifyEvidencePackage(link)
    expect(result.pass).toBe(false)
    expect(result.checks.filter((c) => c.status === 'fail')).toEqual([
      {
        name: 'evidence.json artifact sweep',
        status: 'fail',
        reason: `artifact ${path}: path escapes package`
      }
    ])
  })

  it('never reads a listed absolute path outside the package, through a link or not', () => {
    const bytes = Buffer.from('outside the package')
    const outside = join(tempDir, 'outside.txt')
    writeFileSync(outside, bytes)
    mutateEvidenceJson(pkgDir, (evidence) => {
      const sha256 = createHash('sha256').update(bytes).digest('hex')
      evidence.artifacts.push({ path: outside, sha256, sizeBytes: bytes.length })
    })
    resealExportEntry(pkgDir)

    for (const dir of [pkgDir, linkTo(pkgDir, tempDir)]) {
      const failed = verifyEvidencePackage(dir).checks.filter((c) => c.status === 'fail')
      expect(failed.map((c) => c.reason)).toEqual([`artifact ${outside}: file missing`])
    }
  })

  // Outside timestamps/, where only the index can find the token: the scan of that folder would
  // hide a refusal of the indexed path.
  function moveTokenTo(path: string, from: string): void {
    const own = join(pkgDir, 'timestamps', `${captureId}.tst`)
    mkdirSync(dirname(join(from, path)), { recursive: true })
    writeFileSync(join(from, path), readFileSync(own))
    rmSync(own)
    mutateEvidenceJson(pkgDir, (evidence) => {
      evidence.captures.find((c) => c.id === captureId)!.timestampTokenPaths = [path]
      evidence.artifacts = evidence.artifacts.filter(
        (a) => a.path !== `timestamps/${captureId}.tst`
      )
    })
    resealExportEntry(pkgDir)
  }

  it('finds a timestamp token by its indexed path through a link', () => {
    moveTokenTo('tokens/shared.tst', pkgDir)
    const direct = verifyEvidencePackage(pkgDir)
    expect(direct.checks.find((c) => c.name === `capture ${captureId} timestamp`)?.status).toBe(
      'pass'
    )
    expect(verifyEvidencePackage(linkTo(pkgDir, tempDir))).toEqual(direct)
  })

  it('does not take a timestamp token from an indexed path above the package, through a link', () => {
    const link = linkTo(pkgDir, tempDir)
    moveTokenTo('../outside.tst', link)
    const timestamp = verifyEvidencePackage(link).checks.find(
      (c) => c.name === `capture ${captureId} timestamp`
    )
    expect(timestamp?.status).toBe('fail')
  })

  it('FAILs the artifact sweep when an indexed artifact file is missing from the package', () => {
    // Point evidence.json at an in-package artifact path that does not exist on
    // disk. safeJoin resolves it (no traversal), so the sweep reaches the
    // existsSync branch and reports the file as missing.
    mutateEvidenceJson(pkgDir, (evidence) => {
      evidence.artifacts.push({
        path: 'pages/does-not-exist.mhtml',
        sha256: 'a'.repeat(64),
        sizeBytes: 42
      })
    })
    const result = verifyEvidencePackage(pkgDir)
    expect(result.pass).toBe(false)
    expect(hasReason(result, 'pages/does-not-exist.mhtml: file missing')).toBe(true)
  })

  it('locates a dedup-renamed .tst via the evidence.json timestampTokenPaths index', () => {
    // buildEvidenceZip names a shared token after the FIRST capture holding it,
    // so a capture is not guaranteed timestamps/{ownId}.tst. Rename the file away
    // from the own-id path and point the index at the new name: the verifier must
    // still find + byte-bind it and PASS the structural timestamp check.
    const ownRel = join('timestamps', `${captureId}.tst`)
    const newRel = join('timestamps', 'shared-token.tst')
    const bytes = readFileSync(join(pkgDir, ownRel))
    writeFileSync(join(pkgDir, newRel), bytes)
    rmSync(join(pkgDir, ownRel))

    mutateEvidenceJson(pkgDir, (evidence) => {
      const rec = evidence.captures.find((c) => c.id === captureId)
      rec!.timestampTokenPaths = ['timestamps/shared-token.tst']
      // Keep the artifact sweep consistent: the token file moved, so its recorded
      // path must move with it (bytes and thus sha256 are unchanged).
      const artifact = evidence.artifacts.find((a) => a.path === `timestamps/${captureId}.tst`)
      expect(artifact).toBeDefined()
      artifact!.path = 'timestamps/shared-token.tst'
    })
    // The packager itself would have written this path into the index before
    // sealing, so the coherent fixture is a resealed one (#836).
    resealExportEntry(pkgDir)

    const result = verifyEvidencePackage(pkgDir)
    const ts = result.checks.find((c) => c.name === `capture ${captureId} timestamp`)
    expect(ts?.status, JSON.stringify(result.checks, null, 2)).toBe('pass')
    expect(result.pass).toBe(true)
  })

  it('locates a dedup-renamed .tst by scanning timestamps/ when the index omits it', () => {
    // Neither the own-id path nor the untrusted index point at the token; the
    // verifier falls back to scanning timestamps/ for bytes matching the signed
    // token. This is the last resolution tier in locateTimestampFile.
    const ownRel = join('timestamps', `${captureId}.tst`)
    const newRel = join('timestamps', 'orphan-token.tst')
    const bytes = readFileSync(join(pkgDir, ownRel))
    writeFileSync(join(pkgDir, newRel), bytes)
    rmSync(join(pkgDir, ownRel))

    mutateEvidenceJson(pkgDir, (evidence) => {
      const rec = evidence.captures.find((c) => c.id === captureId)
      rec!.timestampTokenPaths = [] // index gives no help → force the disk scan
      const artifact = evidence.artifacts.find((a) => a.path === `timestamps/${captureId}.tst`)
      expect(artifact).toBeDefined()
      artifact!.path = 'timestamps/orphan-token.tst'
    })
    resealExportEntry(pkgDir)

    const result = verifyEvidencePackage(pkgDir)
    const ts = result.checks.find((c) => c.name === `capture ${captureId} timestamp`)
    expect(ts?.status, JSON.stringify(result.checks, null, 2)).toBe('pass')
    expect(result.pass).toBe(true)
  })

  it('FAILs with token-file-missing when no .tst can be located anywhere', () => {
    // Remove the token file and every index pointer to it. The signed manifest
    // still asserts a token, so there is nothing to byte-bind → FAIL.
    rmSync(join(pkgDir, 'timestamps', `${captureId}.tst`))
    mutateEvidenceJson(pkgDir, (evidence) => {
      const rec = evidence.captures.find((c) => c.id === captureId)
      rec!.timestampTokenPaths = []
      evidence.artifacts = evidence.artifacts.filter(
        (a) => a.path !== `timestamps/${captureId}.tst`
      )
    })
    const result = verifyEvidencePackage(pkgDir)
    expect(result.pass).toBe(false)
    expect(hasReason(result, 'timestamp token file missing')).toBe(true)
  })

  // #622 known-answer test. A package exported while the database still held a
  // row for a capture its own chain records as deleted. The verdict is
  // unchanged by the ruling — this is still the section 7.5 coverage FAIL, not
  // a new check and not a warning. The reason names the one fact the chain
  // establishes, that the id is recorded as deleted, and stops there. It must
  // not name a cause: the tamper test below reaches this same branch.
  it('explains an unreconciled deletion in the coverage FAIL reason, keeping the FAIL', () => {
    const caseDir = join(tempDir, 'captures', caseId)
    const firstEntry = JSON.parse(
      readFileSync(join(caseDir, 'manifest.jsonl'), 'utf-8')
        .split('\n')
        .filter((l) => l.trim())[0]
    )
    appendManifestEntry(caseDir, {
      type: 'deletion',
      captureId,
      caseId,
      contentHash: firstEntry.contentHash,
      timestamp: '2026-04-05T13:00:00.000Z',
      operatorId: 'op',
      operatorName: 'Test Operator',
      toolVersion: '0.1.0'
    })

    // Sync the package's manifest and head to the appended entry, but leave
    // evidence.json's capture list and files alone: that IS the unreconciled
    // state — the exporting database never removed the row.
    const freshManifest = readFileSync(join(caseDir, 'manifest.jsonl'))
    writeFileSync(join(pkgDir, 'manifest.jsonl'), freshManifest)
    const lines = freshManifest
      .toString('utf-8')
      .split('\n')
      .filter((l) => l.trim())
    const head = JSON.parse(lines[lines.length - 1])
    mutateEvidenceJson(pkgDir, (evidence) => {
      const materials = (
        evidence as unknown as {
          verificationMaterials: { manifestHeadIndex: number; manifestHeadHash: string }
        }
      ).verificationMaterials
      materials.manifestHeadIndex = head.index
      materials.manifestHeadHash = head.entryHash
      const manArtifact = evidence.artifacts.find((a) => a.path === 'manifest.jsonl')
      if (manArtifact) {
        manArtifact.sha256 = createHash('sha256').update(freshManifest).digest('hex')
        manArtifact.sizeBytes = freshManifest.length
      }
    })

    const result = verifyEvidencePackage(pkgDir)

    expect(result.pass).toBe(false)
    const coverage = result.checks.filter((c) => c.name === 'evidence.json coverage')
    expect(coverage.map((c) => c.status)).toEqual(['fail'])
    expect(coverage[0].reason).toContain(captureId)
    expect(coverage[0].reason).toContain('absent from the verified manifest')
    expect(coverage[0].reason).toContain('the chain records it as deleted')
    // Deliberately absent. Verification never establishes the cause, and the
    // tamper case below is indistinguishable from this one at this branch.
    expect(coverage[0].reason).not.toContain('interrupted')
    // The chain itself is untouched and still verifies — the disagreement is
    // between the signed manifest and the unsigned index, not within the chain.
    expect(result.checks.find((c) => c.name === 'manifest chain')?.status).toBe('pass')
    // Ruling pinned: no new check name and no status outside the existing union.
    expect(result.checks.every((c) => ['pass', 'fail', 'skip'].includes(c.status))).toBe(true)
  })

  it('does NOT claim a deletion for an index entry the chain never mentions', () => {
    // The other way to reach the same line: an id invented in evidence.json.
    // The reason must stay bare rather than blaming an interrupted delete.
    mutateEvidenceJson(pkgDir, (evidence) => {
      evidence.captures.push({ id: 'never-in-the-chain', timestampTokenPaths: [] })
    })

    const result = verifyEvidencePackage(pkgDir)
    const coverage = result.checks.filter((c) => c.name === 'evidence.json coverage')

    expect(result.pass).toBe(false)
    expect(coverage.map((c) => c.status)).toEqual(['fail'])
    expect(coverage[0].reason).toContain('never-in-the-chain')
    expect(coverage[0].reason).not.toContain('deleted')
  })

  // The tamper this branch cannot tell apart from the #622 crash window, and
  // the reason the reason stays bare. An operator hands over a package with a
  // capture removed on the record; someone re-adds that id to evidence.json to
  // make the package look as though it still contained the capture. The chain
  // still records the deletion, so `deletedIds.has(id)` is true and this is the
  // same branch the honest case takes. `evidence.json head` compares only the
  // head index and hash, and the artifact sweep walks evidence.json's own list,
  // so neither fires — coverage is the only check that catches this.
  it('does NOT blame a crash when a deleted id is re-added to the index', () => {
    const caseDir = join(tempDir, 'captures', caseId)
    const firstEntry = JSON.parse(
      readFileSync(join(caseDir, 'manifest.jsonl'), 'utf-8')
        .split('\n')
        .filter((l) => l.trim())[0]
    )
    appendManifestEntry(caseDir, {
      type: 'deletion',
      captureId,
      caseId,
      contentHash: firstEntry.contentHash,
      timestamp: '2026-04-05T13:00:00.000Z',
      operatorId: 'op',
      operatorName: 'Test Operator',
      toolVersion: '0.1.0'
    })

    const freshManifest = readFileSync(join(caseDir, 'manifest.jsonl'))
    writeFileSync(join(pkgDir, 'manifest.jsonl'), freshManifest)
    const lines = freshManifest
      .toString('utf-8')
      .split('\n')
      .filter((l) => l.trim())
    const head = JSON.parse(lines[lines.length - 1])
    const evidence = JSON.parse(readFileSync(join(pkgDir, 'evidence.json'), 'utf-8'))
    const rec = evidence.captures.find((c: { id: string }) => c.id === captureId)

    // Honest hard-delete first: the index and artifacts reflect the removal.
    for (const rel of [rec.mhtmlPath, rec.screenshotPath, ...rec.timestampTokenPaths]) {
      if (rel && existsSync(join(pkgDir, rel))) rmSync(join(pkgDir, rel))
    }
    evidence.captures = []
    evidence.artifacts = evidence.artifacts.filter(
      (a: { path: string }) =>
        a.path !== rec.mhtmlPath &&
        a.path !== rec.screenshotPath &&
        !rec.timestampTokenPaths.includes(a.path)
    )
    evidence.verificationMaterials.manifestHeadIndex = head.index
    evidence.verificationMaterials.manifestHeadHash = head.entryHash
    const manArtifact = evidence.artifacts.find(
      (a: { path: string }) => a.path === 'manifest.jsonl'
    )
    if (manArtifact) {
      manArtifact.sha256 = createHash('sha256').update(freshManifest).digest('hex')
      manArtifact.sizeBytes = freshManifest.length
    }
    // Now the tamper: put the deleted capture back into the unsigned index.
    evidence.captures.push({ id: captureId, timestampTokenPaths: [] })
    writeFileSync(join(pkgDir, 'evidence.json'), JSON.stringify(evidence, null, 2))

    const result = verifyEvidencePackage(pkgDir)
    const coverage = result.checks.filter((c) => c.name === 'evidence.json coverage')

    expect(result.pass).toBe(false)
    expect(coverage.map((c) => c.status)).toEqual(['fail'])
    expect(coverage[0].reason).toContain(captureId)
    expect(coverage[0].reason).toContain('the chain records it as deleted')
    // The whole point. A tamperer must not be handed an innocent explanation.
    expect(coverage[0].reason).not.toContain('interrupted')
    expect(coverage[0].reason).not.toContain('had not reconciled')
    // The head check does not catch this, which is why coverage must not soften.
    expect(result.checks.find((c) => c.name === 'evidence.json head')?.status).toBe('pass')
  })

  // #798: the row of a Capture with no token names the latest token ahead of its entry.
  describe('the time limit of a Capture with no token', () => {
    const NO_TOKEN = 'pending — no timestamp token in the manifest'
    const lifecycle = createCaptureLifecycle({
      selectorLifecycle: createSelectorLifecycle({ emitRematched: () => {} })
    })
    const rowOf = (result: PackageVerifyResult, id: string): PackageCheck | undefined =>
      result.checks.find(({ name }) => name === `capture ${id} timestamp`)

    // Exports the Case again, over the package the outer hook unpacked.
    async function exportAgain(): Promise<void> {
      const outputPath = join(tempDir, 'limit.zip')
      await generateReport(
        caseId,
        {
          format: 'zip',
          include: {
            captures: true,
            screenshots: true,
            auditTrail: true,
            notes: false,
            annotations: 'none'
          },
          exportClass: 'evidence',
          outputPath
        },
        lifecycle
      )
      rmSync(pkgDir, { recursive: true, force: true })
      unzipToDir(outputPath, pkgDir)
    }

    async function captureAfterTheToken(): Promise<string> {
      const { capture } = await ingestMhtmlCapture({
        caseId,
        url: 'https://example.com/later',
        title: 'Later',
        timestamp: '2026-04-05T12:10:00.000Z',
        stream: Readable.from([
          Buffer.from('<html><body>Later</body></html>')
        ]) as unknown as ReadableStream<Uint8Array>,
        textContent: 'later text',
        headers: {},
        browserVersion: '',
        userAgent: '',
        httpStatus: 200,
        extensionVersion: '',
        operatorId: 'op',
        operatorName: 'Test Operator',
        toolVersion: '0.1.0'
      })
      return capture.id
    }

    it('is stated in the detail of its row, which stays a skip', async () => {
      const id = await captureAfterTheToken()
      await exportAgain()

      const result = verifyEvidencePackage(pkgDir)

      expect(rowOf(result, id)).toEqual({
        name: `capture ${id} timestamp`,
        status: 'skip',
        reason:
          `${NO_TOKEN}. This Capture's Manifest Entry was signed no earlier than ` +
          '2026-04-05T12:01:00.000Z, the time tsa.example.com states in the token of Manifest ' +
          'Entry #1. This dates the entry, not the moment the page loaded. Structural (imprint ' +
          "only); run `openssl ts -verify` on that entry's token for TSA authenticity"
      })
      expect(rowOf(result, captureId)?.reason).not.toContain('signed no earlier than')
      expect(result.pass).toBe(true)
    })

    // A later entry holds a token over another hash than the one it names.
    it('comes only from a token that attests the hash its entry names', async () => {
      const id = await captureAfterTheToken()
      appendManifestEntry(join(tempDir, 'captures', caseId), {
        type: 'timestamp',
        caseId,
        captureContentHash: '0'.repeat(64),
        timestamp: '2026-04-05T12:20:00.000Z',
        tsaToken: buildSyntheticToken({
          contentHash: '1'.repeat(64),
          genTime: new Date('2026-04-05T12:20:00.000Z'),
          tsaDnsName: 'tsa.example.com'
        }).toString('base64'),
        operatorId: 'op',
        operatorName: 'Test Operator',
        toolVersion: '0.1.0'
      })
      const last = await captureAfterTheToken()
      await exportAgain()

      const result = verifyEvidencePackage(pkgDir)

      for (const each of [id, last]) {
        expect(rowOf(result, each)?.reason).toContain('the token of Manifest Entry #1.')
      }
    })

    it('is not stated for a Duplicate', async () => {
      const duplicate = await lifecycle.duplicate(await captureAfterTheToken())
      if (duplicate.status !== 'duplicated') throw new Error(`duplicate ${duplicate.status}`)
      await exportAgain()

      expect(rowOf(verifyEvidencePackage(pkgDir), duplicate.capture.id)?.reason).toBe(NO_TOKEN)
    })

    it('is not stated for a chain that breaks after the Capture', async () => {
      const id = await captureAfterTheToken()
      await lifecycle.delete(captureId, 'pipeline-test')
      await exportAgain()
      expect(rowOf(verifyEvidencePackage(pkgDir), id)?.reason).toContain('signed no earlier than')

      const path = join(pkgDir, 'manifest.jsonl')
      const lines = readFileSync(path, 'utf-8').trim().split('\n')
      const last = lines.length - 1
      lines[last] = JSON.stringify({
        ...JSON.parse(lines[last]),
        signature: signEntryHash('f'.repeat(64))
      })
      writeFileSync(path, lines.join('\n') + '\n')

      const result = verifyEvidencePackage(pkgDir)
      expect(result.checks.find(({ name }) => name === 'manifest chain')?.reason).toContain(
        `Invalid signature (at index ${last})`
      )
      expect(rowOf(result, id)).toMatchObject({
        status: 'skip',
        reason: 'none — no timestamp token in the manifest'
      })
    })
  })

  // #691 known-answer tests. `parseManifestEntries` stops only on a line it
  // cannot read, while the chain walk also breaks on an index gap, a linkage or
  // hash mismatch, a schema downgrade and an invalid signature. For those
  // reasons every line after the break is still schema-valid, and the verifier
  // used to derive `deletedIds`, `activeCaptures` and their check rows from them
  // — reporting per-capture results for entries the same report had just called
  // untrustworthy. The pair below fixes the answer: the same appended entries
  // contribute nothing past a break and everything when the chain is intact, so
  // what excludes them is where they sit, not what they are.
  describe('entries past a chain break', () => {
    const APPENDED_ID = 'appended-past-the-break'

    // Appends one entry to the package manifest, correctly linked to its current
    // head and validly signed by the harness key — a line beyond reproach on its
    // own terms.
    function appendSignedLine(body: Record<string, unknown>): void {
      const p = join(pkgDir, 'manifest.jsonl')
      const lines = readFileSync(p, 'utf-8')
        .split('\n')
        .filter((l) => l.trim())
      const head = JSON.parse(lines[lines.length - 1]) as { index: number; entryHash: string }
      const full = { ...body, index: head.index + 1, prevHash: head.entryHash, schemaVersion: 2 }
      const entryHash = createHash('sha256').update(canonicalStringify(full)).digest('hex')
      lines.push(JSON.stringify({ ...full, entryHash, signature: signEntryHash(entryHash) }))
      writeFileSync(p, lines.join('\n') + '\n')
    }

    // A deletion for the packaged capture and a capture entry of the attacker's
    // own, appended in that order after whatever the manifest already holds.
    function appendDeletionAndCapture(): void {
      const first = JSON.parse(
        readFileSync(join(pkgDir, 'manifest.jsonl'), 'utf-8')
          .split('\n')
          .filter((l) => l.trim())[0]
      )
      appendSignedLine({
        type: 'deletion',
        captureId,
        caseId,
        contentHash: first.contentHash,
        timestamp: '2026-04-05T13:00:00.000Z',
        operatorId: 'op',
        operatorName: 'Test Operator',
        toolVersion: '0.1.0'
      })
      appendSignedLine({
        type: 'capture',
        captureId: APPENDED_ID,
        caseId,
        url: 'https://attacker.example.com/added',
        timestamp: '2026-04-05T13:01:00.000Z',
        contentHash: createHash('sha256').update('appended').digest('hex'),
        sizeBytes: 0,
        operatorId: 'op',
        operatorName: 'Test Operator',
        toolVersion: '0.1.0'
      })
    }

    // Replaces the signature at `index` with a real signature over the WRONG
    // hash: syntactically valid and verifiable against nothing, so the walk
    // reaches its second pass and breaks on the signature rather than the shape
    // — a break `parseManifestEntries` does not see. The entryHash is untouched
    // (it excludes `signature`), so the lines appended after it still link.
    function forgeSignatureAt(index: number): void {
      const p = join(pkgDir, 'manifest.jsonl')
      const lines = readFileSync(p, 'utf-8')
        .split('\n')
        .filter((l) => l.trim())
      const entry = JSON.parse(lines[index])
      entry.signature = signEntryHash('f'.repeat(64))
      lines[index] = JSON.stringify(entry)
      writeFileSync(p, lines.join('\n') + '\n')
    }

    it('derives no check row, active capture or deletion from entries past a forged signature', () => {
      const lines = readFileSync(join(pkgDir, 'manifest.jsonl'), 'utf-8')
        .split('\n')
        .filter((l) => l.trim())
      const breakIndex = lines.findIndex((l) => JSON.parse(l).type === 'timestamp')
      expect(breakIndex).toBeGreaterThan(0)
      forgeSignatureAt(breakIndex)
      appendDeletionAndCapture()

      const result = verifyEvidencePackage(pkgDir)

      // The chain reports the break, and the verdict is FAIL on that ground.
      expect(result.pass).toBe(false)
      const chain = result.checks.find((c) => c.name === 'manifest chain')
      expect(chain?.status).toBe('fail')
      expect(chain?.reason).toContain(`Invalid signature (at index ${breakIndex})`)

      // Nothing the appended capture entry claims appears anywhere in the report.
      expect(result.checks.some((c) => c.name.includes(APPENDED_ID))).toBe(false)
      expect(hasReason(result, APPENDED_ID)).toBe(false)

      // Nor does the appended deletion: the packaged capture is still active, so
      // it keeps its own rows and evidence.json still reconciles against it.
      expect(hasReason(result, 'the chain records it as deleted')).toBe(false)
      expect(result.checks.find((c) => c.name === `capture ${captureId} content`)?.status).toBe(
        'pass'
      )
      const coverage = result.checks.filter((c) => c.name === 'evidence.json coverage')
      expect(coverage.map((c) => c.status)).toEqual(['pass'])

      // The broken entry itself is past the break too, so the token it carries
      // no longer satisfies the capture's timestamp check. The SKIP says that,
      // and does not say the manifest holds no token — it holds one, on a line
      // this report has just called untrustworthy.
      const ts = result.checks.find((c) => c.name === `capture ${captureId} timestamp`)
      expect(ts?.status).toBe('skip')
      expect(ts?.reason).toBe(
        `no trustworthy timestamp: the manifest's token for this capture is at or past ` +
          `the chain break at index ${breakIndex}`
      )
    })

    it('keeps the no-token SKIP reason for a capture the manifest never timestamped', () => {
      // A second capture with no timestamp entry of its own, then a filler
      // deletion after it whose signature is forged. The break therefore sits
      // past the appended capture, which stays active and untimestamped — the
      // discriminator for the reason above is where a token is, not whether the
      // chain is broken.
      appendSignedLine({
        type: 'capture',
        captureId: APPENDED_ID,
        caseId,
        url: 'https://example.com/untimestamped',
        timestamp: '2026-04-05T13:01:00.000Z',
        contentHash: createHash('sha256').update('untimestamped').digest('hex'),
        sizeBytes: 0,
        operatorId: 'op',
        operatorName: 'Test Operator',
        toolVersion: '0.1.0'
      })
      appendSignedLine({
        type: 'deletion',
        captureId: 'a-capture-this-manifest-never-recorded',
        caseId,
        contentHash: createHash('sha256').update('filler').digest('hex'),
        timestamp: '2026-04-05T13:02:00.000Z',
        operatorId: 'op',
        operatorName: 'Test Operator',
        toolVersion: '0.1.0'
      })
      const breakIndex =
        readFileSync(join(pkgDir, 'manifest.jsonl'), 'utf-8')
          .split('\n')
          .filter((l) => l.trim()).length - 1
      forgeSignatureAt(breakIndex)

      const result = verifyEvidencePackage(pkgDir)

      expect(result.checks.find((c) => c.name === 'manifest chain')?.status).toBe('fail')
      const ts = result.checks.find((c) => c.name === `capture ${APPENDED_ID} timestamp`)
      expect(ts?.status).toBe('skip')
      expect(ts?.reason).toBe('none — no timestamp token in the manifest')
      // The packaged capture's own token is before the break and still binds.
      expect(result.checks.find((c) => c.name === `capture ${captureId} timestamp`)?.status).toBe(
        'pass'
      )
    })

    it('derives those same rows from the same entries when the chain is intact', () => {
      appendDeletionAndCapture()

      const result = verifyEvidencePackage(pkgDir)

      expect(result.checks.find((c) => c.name === 'manifest chain')?.status).toBe('pass')
      // The deletion now counts: the packaged capture is inactive and its
      // presence in the unsigned index is the §7.5 disagreement.
      expect(hasReason(result, 'the chain records it as deleted')).toBe(true)
      expect(result.checks.some((c) => c.name === `capture ${captureId} content`)).toBe(false)
      // And the appended capture is an active capture the package does not hold.
      expect(result.checks.find((c) => c.name === `capture ${APPENDED_ID} content`)?.status).toBe(
        'fail'
      )
      expect(hasReason(result, `evidence.json omits verified capture ${APPENDED_ID}`)).toBe(true)
    })
  })

  it('PASSes a package whose capture was deleted (artifacts absent)', () => {
    // Append a deletion entry for the active capture, drop its artifacts and its
    // evidence.json record + artifacts so the package reflects a hard-delete.
    const caseDir = join(tempDir, 'captures', caseId)
    const capHash = readFileSync(join(pkgDir, 'evidence.json'), 'utf-8') // read before regen
    void capHash
    appendManifestEntry(caseDir, {
      type: 'deletion',
      captureId,
      caseId,
      contentHash: JSON.parse(
        readFileSync(join(caseDir, 'manifest.jsonl'), 'utf-8')
          .split('\n')
          .filter((l) => l.trim())[0]
      ).contentHash,
      timestamp: '2026-04-05T13:00:00.000Z',
      operatorId: 'op',
      operatorName: 'Test Operator',
      toolVersion: '0.1.0'
    })

    // Rebuild the package directory from the now-updated manifest, dropping the
    // deleted capture's content/screenshot/timestamp files and index entries.
    // The packaged export-entry.json extended the ORIGINAL bundled head, so the
    // hand-rebuilt manifest orphans it; drop it too — the rebuilt package takes
    // the pre-scope layout, which must keep verifying without one (#398). The
    // index is put back to schema 1 in the same breath, because that layout IS
    // the pre-scope era and since #853 the index is what states which era a
    // package belongs to: a post-scope index with no entry beside it is a
    // stripped package, which the test below pins.
    const freshManifest = readFileSync(join(caseDir, 'manifest.jsonl'))
    writeFileSync(join(pkgDir, 'manifest.jsonl'), freshManifest)
    rmSync(join(pkgDir, 'export-entry.json'))
    const evidence = JSON.parse(readFileSync(join(pkgDir, 'evidence.json'), 'utf-8'))
    evidence.schemaVersion = 1
    const rec = evidence.captures.find((c: { id: string }) => c.id === captureId)
    // Remove the deleted capture's files.
    for (const rel of [rec.mhtmlPath, rec.screenshotPath, ...rec.timestampTokenPaths]) {
      if (rel && existsSync(join(pkgDir, rel))) rmSync(join(pkgDir, rel))
    }
    // Reflect the hard-delete in the unsigned index and refresh the head.
    const lines = freshManifest
      .toString('utf-8')
      .split('\n')
      .filter((l) => l.trim())
    const head = JSON.parse(lines[lines.length - 1])
    evidence.captures = []
    // The Exhibit list drops the same row: a Capture is an Exhibit (X35), so an
    // index that still listed it would disagree with the chain in the second
    // place the verifier reconciles (#1156).
    evidence.exhibits = []
    evidence.verificationMaterials.manifestHeadIndex = head.index
    evidence.verificationMaterials.manifestHeadHash = head.entryHash
    evidence.artifacts = evidence.artifacts.filter(
      (a: { path: string }) =>
        a.path !== rec.mhtmlPath &&
        a.path !== rec.screenshotPath &&
        !rec.timestampTokenPaths.includes(a.path)
    )
    // The manifest.jsonl artifact digest changed (we appended a deletion entry).
    const manArtifact = evidence.artifacts.find(
      (a: { path: string }) => a.path === 'manifest.jsonl'
    )
    if (manArtifact) {
      manArtifact.sha256 = createHash('sha256').update(freshManifest).digest('hex')
      manArtifact.sizeBytes = freshManifest.length
    }
    writeFileSync(join(pkgDir, 'evidence.json'), JSON.stringify(evidence, null, 2))

    const result = verifyEvidencePackage(pkgDir)
    expect(result.pass, JSON.stringify(result.checks, null, 2)).toBe(true)
  })

  // #853. `pkgDir` is a CASE-scoped evidence package: every chain capture is
  // packaged, so stripping export-entry.json produces no absence for §7.3 to
  // fire on the way a selection package's unselected captures do. Before the
  // era gate that strip silently skipped the #836 packageHash binding and the
  // package still PASSed.
  describe('export-entry era gate (#853)', () => {
    const eraCheck = (result: PackageVerifyResult): PackageCheck | undefined =>
      result.checks.find((c) => c.name === 'export entry')

    it('stamps the post-scope index version into a package it sealed with an entry', () => {
      // The writer half of the gate: the FAIL below is only sound because every
      // evidence package this build writes carries both the entry and the
      // version that says so.
      const evidence = JSON.parse(readFileSync(join(pkgDir, 'evidence.json'), 'utf-8')) as {
        schemaVersion: number
      }
      expect(evidence.schemaVersion).toBe(EVIDENCE_INDEX_SCHEMA_VERSION)
      expect(existsSync(join(pkgDir, 'export-entry.json'))).toBe(true)
    })

    it('names the version that the index declares when its exhibits list is gone', () => {
      const path = join(pkgDir, 'evidence.json')
      const evidence = JSON.parse(readFileSync(path, 'utf-8')) as Record<string, unknown>
      delete evidence.exhibits
      writeFileSync(path, JSON.stringify(evidence, null, 2))

      const result = verifyEvidencePackage(pkgDir)

      expect(result.pass).toBe(false)
      expect(result.checks.find((c) => c.name === 'evidence.json exhibits')?.reason).toBe(
        `evidence.json declares schemaVersion ${EVIDENCE_INDEX_SCHEMA_VERSION} but carries no exhibits list`
      )
    })

    it('FAILs a case-scoped package whose export-entry.json was stripped', () => {
      rmSync(join(pkgDir, 'export-entry.json'))

      const result = verifyEvidencePackage(pkgDir)

      expect(result.pass).toBe(false)
      expect(eraCheck(result)?.status).toBe('fail')
      expect(hasReason(result, 'export-entry.json missing from package')).toBe(true)
      expect(hasReason(result, 'sealed with a signed export entry')).toBe(true)
      // Nothing else caught it: the chain is untouched, every packaged file
      // still matches, and the binding the strip was reaching for never ran.
      expect(result.checks.find((c) => c.name === 'manifest chain')?.status).toBe('pass')
      expect(result.checks.find((c) => c.name === 'evidence.json artifact sweep')?.status).toBe(
        'pass'
      )
      expect(result.checks.find((c) => c.name === 'package hash')).toBeUndefined()
    })

    it('reports the pre-scope era as a visible SKIP rather than silence', () => {
      // A v1 index with no entry keeps verifying (#398) — but the report now
      // says the verifier cannot tell an old package from a stripped one, and
      // which binding that cost it, instead of omitting the row.
      rmSync(join(pkgDir, 'export-entry.json'))
      mutateEvidenceJson(pkgDir, (evidence) => {
        evidence.schemaVersion = 1
      })

      const result = verifyEvidencePackage(pkgDir)

      expect(result.pass, JSON.stringify(result.checks, null, 2)).toBe(true)
      expect(eraCheck(result)?.status).toBe('skip')
      expect(eraCheck(result)?.reason).toContain('cannot tell which')
      expect(eraCheck(result)?.reason).toContain('before export entries and after')
      expect(eraCheck(result)?.reason).not.toMatch(/#\d/)
      expect(eraCheck(result)?.reason).toContain('not bound to a signed statement')
      // #2614: with every signature kept, the last entries can still be gone.
      expect(eraCheck(result)?.reason).toContain(
        'entries may have been removed from the end of the chain'
      )
    })

    // The residual, stated as a known answer rather than left to be discovered:
    // evidence.json is unsigned, so the era claim is the tamperer's to rewrite.
    // The test above is byte-identical to this tamper — which is the point. The
    // gate makes the one-file strip of a v2 package loud and forces the second
    // edit; a v1 package sealed with an entry needs no second edit at all. It
    // does not make the index trustworthy, and no part of this PR claims it does.
    it('still PASSes when the strip also rewrites the unsigned era claim', () => {
      rmSync(join(pkgDir, 'export-entry.json'))
      mutateEvidenceJson(pkgDir, (evidence) => {
        evidence.schemaVersion = 1
      })

      const result = verifyEvidencePackage(pkgDir)

      expect(result.pass).toBe(true)
      expect(result.checks.find((c) => c.name === 'package hash')).toBeUndefined()
    })

    // Codex review of #1495. The cutoff is a separate frozen constant, not the
    // writer's current version, and this is the known answer that keeps it that
    // way: bumping the index to v3 must not carry the cutoff to 3, because a v2
    // package stripped of its entry would then land in the lenient branch and
    // get back exactly the silence the gate closed. Only the writer constant
    // moves with the index shape.
    it('pins the era cutoff below the writer version, so an index bump cannot lift it', () => {
      expect(EXPORT_ENTRY_REQUIRED_SCHEMA_VERSION).toBe(2)
      expect(EVIDENCE_INDEX_SCHEMA_VERSION).toBeGreaterThanOrEqual(
        EXPORT_ENTRY_REQUIRED_SCHEMA_VERSION
      )
    })

    it('FAILs a stripped package stamped at the cutoff even from a later writer', () => {
      // The same strip as above, but with the index stating exactly the cutoff
      // rather than whatever this build happens to stamp — the shape a v2
      // package takes once the writer has moved on to v3.
      rmSync(join(pkgDir, 'export-entry.json'))
      mutateEvidenceJson(pkgDir, (evidence) => {
        evidence.schemaVersion = EXPORT_ENTRY_REQUIRED_SCHEMA_VERSION
      })

      const result = verifyEvidencePackage(pkgDir)

      expect(result.pass).toBe(false)
      expect(eraCheck(result)?.status).toBe('fail')
      expect(hasReason(result, 'export-entry.json missing from package')).toBe(true)
    })

    it('leaves the era ungraded when evidence.json itself is gone', () => {
      // The era is the index's statement to make. With no index there is no
      // claim to grade, and the missing-index FAIL is the honest report.
      rmSync(join(pkgDir, 'export-entry.json'))
      rmSync(join(pkgDir, 'evidence.json'))

      const result = verifyEvidencePackage(pkgDir)

      expect(result.pass).toBe(false)
      expect(eraCheck(result)).toBeUndefined()
      expect(hasReason(result, 'evidence.json missing from package')).toBe(true)
    })
  })

  // #2475: an empty manifest is the chain of a Case that held no evidence only when a
  // verified export entry is its first entry.
  describe('an empty manifest', () => {
    const rowsOf = (dir: string) =>
      verifyEvidencePackage(dir).checks.filter((c) => c.name === 'export entry')

    it('passes beside a first export entry, whose row says the Case held no evidence', async () => {
      const { id } = createCase({ name: 'No evidence', description: '' })
      const outputPath = join(tempDir, 'no-evidence.zip')
      await generateReport(
        id,
        {
          format: 'zip',
          include: {
            captures: true,
            screenshots: true,
            auditTrail: true,
            notes: false,
            annotations: 'none'
          },
          exportClass: 'evidence',
          outputPath
        },
        createCaptureLifecycle({
          selectorLifecycle: createSelectorLifecycle({ emitRematched: () => {} })
        })
      )
      const dir = join(tempDir, 'no-evidence')
      unzipToDir(outputPath, dir)
      const entry = JSON.parse(readFileSync(join(dir, 'export-entry.json'), 'utf-8')) as {
        timestamp: string
      }
      const said = {
        name: 'export entry',
        status: 'pass',
        reason:
          'the Case held no evidence at export. The signed entry names Case ' +
          `${id} and the time ${entry.timestamp}`
      }

      expect(readFileSync(join(dir, 'manifest.jsonl'), 'utf-8')).toBe('')
      const result = verifyEvidencePackage(dir)
      expect(result.pass).toBe(true)
      expect(result.noSignedEntry).toBeUndefined()
      expect(rowsOf(dir)).toEqual([said])
      expect(rowsOf(pkgDir)).toEqual([{ name: 'export entry', status: 'pass' }])

      // The entry still verifies, but the index row of an enclosed file was edited.
      const path = join(dir, 'evidence.json')
      const index = JSON.parse(readFileSync(path, 'utf-8')) as { artifacts: unknown[] }
      writeFileSync(path, JSON.stringify({ ...index, artifacts: index.artifacts.slice(1) }))
      expect(verifyEvidencePackage(dir).pass).toBe(false)
      expect(rowsOf(dir)).toEqual([{ name: 'export entry', status: 'pass' }])

      // With no chain, only the Case both files name ties the entry to this package.
      const failing = (index: unknown, reason: string): void => {
        writeFileSync(path, JSON.stringify(index))
        expect(rowsOf(dir)).toEqual([{ name: 'export entry', status: 'fail', reason }])
      }
      failing(
        { ...index, case: { id: 'another-case' } },
        `export-entry.json names Case ${id}, but evidence.json names Case another-case`
      )
      for (const named of [undefined, null, {}, { id: '' }, { id: 5 }, id]) {
        failing({ ...index, case: named }, 'evidence.json names no Case')
      }
      failing(null, 'evidence.json names no Case')
      const pages = ['pages/c1.mhtml', 'screenshots/s1.png'].map((path) => ({
        path,
        sha256: 'e'.repeat(64),
        sizeBytes: 1
      }))
      const enclosed =
        'manifest.jsonl holds no entries, but evidence.json lists files in a subfolder: ' +
        'pages/c1.mhtml, screenshots/s1.png'
      failing({ ...index, artifacts: [...index.artifacts, ...pages] }, enclosed)
      failing(
        { ...index, case: undefined, artifacts: pages },
        `${enclosed}; evidence.json names no Case`
      )
      rmSync(path)
      expect(rowsOf(dir)).toEqual([
        { name: 'export entry', status: 'fail', reason: 'evidence.json names no Case' }
      ])
      writeFileSync(path, JSON.stringify(index))
      expect(rowsOf(dir)).toEqual([said])
      resignExportEntry(dir, { caseId: '' })
      expect(rowsOf(dir)).toEqual([
        { name: 'export entry', status: 'fail', reason: 'export-entry.json names no Case' }
      ])
      resignExportEntry(dir, { caseId: id, timestamp: '' })
      expect(rowsOf(dir)).toEqual([
        { name: 'export entry', status: 'fail', reason: 'export-entry.json states no time' }
      ])
    })

    it('fails with no export entry at index version 1, instead of reporting no signed entry', () => {
      dropExportEntry(pkgDir)
      dropTimestamps(pkgDir)
      writeManifest(pkgDir, '', 1)
      const result = verifyEvidencePackage(pkgDir)
      expect(result.pass).toBe(false)
      expect(result.noSignedEntry).toBeUndefined()
      expect(result.checks.filter((c) => c.status === 'fail')).toEqual([
        {
          name: 'export entry',
          status: 'fail',
          reason:
            'manifest.jsonl holds no entries and the package has no export-entry.json, so ' +
            'nothing signed states what the Case held at export'
        }
      ])
      expect(rowsOf(pkgDir)).toHaveLength(1)
    })
  })

  // #2614. Only a `capture` or `deletion` entry at version 1 may be unsigned,
  // so a chain of nothing else needs no key to write. A genuine Case from
  // before signing looks exactly the same, so the two get the same outcome.
  describe('a chain with no signed entry', () => {
    const NO_SIGNED_ENTRY = {
      reason:
        'no check failed, but no entry in manifest.jsonl is signed, so anyone could have ' +
        'written the chain'
    }

    const UNSIGNED_PACKAGES = [
      { name: 'a forged package', make: forgeUnsignedCapture },
      { name: 'a genuine package from before signing', make: makePreSigningPackage }
    ]
    for (const { name, make } of UNSIGNED_PACKAGES) {
      it(`reports a chain with no signed entry as its own outcome: ${name}`, () => {
        make(pkgDir)
        const result = verifyEvidencePackage(pkgDir)
        expect(result.checks.filter(({ status }) => status === 'fail')).toEqual([])
        expect(result.pass).toBe(true)
        expect(result.noSignedEntry).toEqual(NO_SIGNED_ENTRY)
        expect(JSON.stringify(result)).not.toMatch(/tamper|alter/i)
      })
    }

    // The schema admits the field at version 1, where nothing checks it.
    it('does not read a signature field on a version 1 entry as a signature', () => {
      const line = JSON.parse(chainText([firstFormCapture(pkgDir)])) as Record<string, unknown>
      rmSync(join(pkgDir, 'export-entry.json'))
      dropTimestamps(pkgDir)
      writeManifest(pkgDir, `${JSON.stringify({ ...line, signature: 'bm90IGE=' })}\n`, 1)
      const result = verifyEvidencePackage(pkgDir)
      expect(result.pass, JSON.stringify(result.checks, null, 2)).toBe(true)
      expect(result.noSignedEntry).toEqual(NO_SIGNED_ENTRY)
    })

    it('is not the outcome when a verified export entry binds the chain head', () => {
      dropTimestamps(pkgDir)
      writeManifest(pkgDir, chainText([firstFormCapture(pkgDir)]))
      relinkExportEntry(pkgDir)
      const result = verifyEvidencePackage(pkgDir)
      expect(result.checks.find((c) => c.name === 'export entry')).toEqual({
        name: 'export entry',
        status: 'pass'
      })
      expect(result.pass, JSON.stringify(result.checks, null, 2)).toBe(true)
      expect(result.noSignedEntry).toBeUndefined()
    })

    it('is not the outcome when a later entry is signed, or when a check failed', () => {
      expect(verifyEvidencePackage(pkgDir).noSignedEntry).toBeUndefined()

      const bodies = readEntries(pkgDir)
      bodies[0] = firstFormCapture(pkgDir)
      const text = chainText(bodies, (body) => body !== bodies[0])
      rmSync(join(pkgDir, 'export-entry.json'))
      writeManifest(pkgDir, text, 1)
      const mixed = verifyEvidencePackage(pkgDir)
      expect(mixed.pass, JSON.stringify(mixed.checks, null, 2)).toBe(true)
      expect(mixed.noSignedEntry).toBeUndefined()

      dropTimestamps(pkgDir)
      writeManifest(pkgDir, chainText([bodies[0]]), 1)
      writeFileSync(join(pkgDir, 'pages', `${captureId}.mhtml`), 'substituted')
      const failed = verifyEvidencePackage(pkgDir)
      expect(failed.pass).toBe(false)
      expect(failed.noSignedEntry).toBeUndefined()
    })
  })

  // #398 selection scope, built on the outer fixture: capture A (the outer
  // captureId) plus B and C, with C deleted, then a selection export of [A].
  // The chain in the selection package therefore holds captures A/B/C, a
  // timestamp, C's deletion and the outer case export's entry — and the
  // package must PASS with B reported as designed absence, while every edit
  // that could smuggle a capture out keeps FAILing.
  describe('selection-scoped packages', () => {
    let selDir: string
    let selZipPath: string
    let captureB: string
    let lifecycle: ReturnType<typeof createCaptureLifecycle>

    const ingestPlain = async (url: string, body: string) => {
      const { capture } = await ingestMhtmlCapture({
        caseId,
        url,
        title: 'Page',
        timestamp: '2026-04-05T12:05:00.000Z',
        stream: Readable.from([Buffer.from(body)]) as unknown as ReadableStream<Uint8Array>,
        textContent: 'text',
        headers: {},
        browserVersion: '',
        userAgent: '',
        httpStatus: 200,
        extensionVersion: '',
        operatorId: 'op',
        operatorName: 'Test Operator',
        toolVersion: '0.1.0'
      })
      return capture
    }

    beforeEach(async () => {
      lifecycle = createCaptureLifecycle({
        selectorLifecycle: createSelectorLifecycle({ emitRematched: () => {} })
      })
      const b = await ingestPlain('https://example.com/unselected', '<html><body>B</body></html>')
      const c = await ingestPlain('https://example.com/deleted', '<html><body>C</body></html>')
      captureB = b.id
      await lifecycle.delete(c.id, 'fixture deletion')

      selZipPath = join(tempDir, 'selection-evidence.zip')
      await generateReport(
        caseId,
        {
          format: 'zip',
          include: {
            captures: true,
            screenshots: true,
            auditTrail: true,
            notes: false,
            annotations: 'none'
          },
          exportClass: 'evidence',
          outputPath: selZipPath,
          captureIds: [captureId]
        },
        lifecycle
      )
      selDir = mkdtempSync(join(tmpdir(), 'bb-selpkg-'))
      unzipToDir(selZipPath, selDir)
    })

    afterEach(() => {
      if (selDir && existsSync(selDir)) rmSync(selDir, { recursive: true, force: true })
    })

    it('PASSes, reporting unselected captures as designed absence with the deletion intact', () => {
      const result = verifyEvidencePackage(selDir)
      expect(result.pass, JSON.stringify(result.checks, null, 2)).toBe(true)
      expect(result.checks.find((c) => c.name === 'export entry')?.status).toBe('pass')
      expect(result.checks.find((c) => c.name === 'export scope')?.status).toBe('pass')
      const skip = result.checks.find((c) => c.name === `capture ${captureB}`)
      expect(skip?.status).toBe('skip')
      expect(skip?.reason).toContain('outside the signed export selection')
      // The selected capture kept the full strict checks.
      expect(result.checks.find((c) => c.name === `capture ${captureId} content`)?.status).toBe(
        'pass'
      )
      // The chain ships complete: the unselected capture and the deletion are
      // both in the bundled manifest, and the chain still verifies.
      const manifest = readFileSync(join(selDir, 'manifest.jsonl'), 'utf-8')
      expect(manifest).toContain(captureB)
      expect(manifest).toContain('"type":"deletion"')
      expect(result.checks.find((c) => c.name === 'manifest chain')?.status).toBe('pass')
    })

    it('still FAILs when a SELECTED capture content file is missing', () => {
      rmSync(join(selDir, 'pages', `${captureId}.mhtml`))
      const result = verifyEvidencePackage(selDir)
      expect(result.pass).toBe(false)
      expect(hasReason(result, `capture ${captureId}: content file missing`)).toBe(true)
    })

    // The #580 detection class the R1 ruling exists to close: a tamperer pads
    // captureIds to explain away a capture they removed. The scope is SIGNED,
    // so the edit breaks the entry hash — and with no trusted scope, every
    // unselected capture's absence FAILs loudly again.
    it('FAILs when captureIds is padded to cover an absent capture', () => {
      const p = join(selDir, 'export-entry.json')
      const entry = JSON.parse(readFileSync(p, 'utf-8')) as { captureIds: string[] }
      entry.captureIds.push(captureB)
      writeFileSync(p, JSON.stringify(entry))
      const result = verifyEvidencePackage(selDir)
      expect(result.pass).toBe(false)
      expect(hasReason(result, 'export-entry.json entry hash mismatch')).toBe(true)
      expect(hasReason(result, `capture ${captureB}: content file missing`)).toBe(true)
    })

    it('FAILs when export-entry.json is stripped from a selection package', () => {
      // Deleting the scope proof must not quietly widen trust: with no signed
      // selection, the unselected captures' absences are unexplained again.
      rmSync(join(selDir, 'export-entry.json'))
      const result = verifyEvidencePackage(selDir)
      expect(result.pass).toBe(false)
      expect(hasReason(result, `capture ${captureB}: content file missing`)).toBe(true)
      // And since #853 the strip is named for what it is, on both scopes.
      expect(hasReason(result, 'export-entry.json missing from package')).toBe(true)
    })

    // Rebuilds export-entry.json with the harness's real signing key after
    // mutating the body, so every check BEFORE the targeted one passes and the
    // targeted branch is provably what fired.
    const forgeExportEntry = (mutate: (entry: Record<string, unknown>) => void): void => {
      const p = join(selDir, 'export-entry.json')
      const entry = JSON.parse(readFileSync(p, 'utf-8')) as Record<string, unknown>
      delete entry.entryHash
      delete entry.signature
      mutate(entry)
      const entryHash = createHash('sha256').update(canonicalStringify(entry)).digest('hex')
      writeFileSync(p, JSON.stringify({ ...entry, entryHash, signature: signEntryHash(entryHash) }))
    }

    it('FAILs without crashing when export-entry.json is unreadable (a directory)', () => {
      // existsSync passes for a directory, and readFileSync then throws EISDIR;
      // verification must complete and record the failure, not abort (#838).
      const p = join(selDir, 'export-entry.json')
      rmSync(p)
      mkdirSync(p)
      const result = verifyEvidencePackage(selDir)
      expect(result.pass).toBe(false)
      expect(hasReason(result, 'export-entry.json unreadable')).toBe(true)
      // The rest of the run still executed: with no trusted scope, the
      // unselected capture's absence FAILs as usual.
      expect(hasReason(result, `capture ${captureB}: content file missing`)).toBe(true)
    })

    it('FAILs when export-entry.json is not valid JSON', () => {
      writeFileSync(join(selDir, 'export-entry.json'), 'not-json{')
      const result = verifyEvidencePackage(selDir)
      expect(result.pass).toBe(false)
      expect(hasReason(result, 'export-entry.json is not valid JSON')).toBe(true)
    })

    it('FAILs when export-entry.json is not a manifest entry shape', () => {
      writeFileSync(join(selDir, 'export-entry.json'), '{}')
      const result = verifyEvidencePackage(selDir)
      expect(result.pass).toBe(false)
      expect(hasReason(result, 'export-entry.json is not a valid manifest entry')).toBe(true)
    })

    it('FAILs when export-entry.json holds a non-export entry', () => {
      // A perfectly valid SIGNED line — just the wrong kind: the chain's own
      // first capture entry.
      const captureLine = readFileSync(join(selDir, 'manifest.jsonl'), 'utf-8')
        .split('\n')
        .filter((l) => l.trim())[0]
      writeFileSync(join(selDir, 'export-entry.json'), captureLine)
      const result = verifyEvidencePackage(selDir)
      expect(result.pass).toBe(false)
      expect(hasReason(result, "is a 'capture' entry, not an export entry")).toBe(true)
    })

    it('FAILs when export-entry.json comes from a different chain state', async () => {
      // A genuinely signed, hash-valid export entry from a LATER export cannot
      // vouch for this package: its prevHash extends a head the bundled
      // manifest does not end at.
      const secondZip = join(tempDir, 'second-selection.zip')
      await generateReport(
        caseId,
        {
          format: 'zip',
          include: {
            captures: true,
            screenshots: true,
            auditTrail: true,
            notes: false,
            annotations: 'none'
          },
          exportClass: 'evidence',
          outputPath: secondZip,
          captureIds: [captureId]
        },
        lifecycle
      )
      const swapped = readStoredZipEntries(secondZip).get('export-entry.json')!
      writeFileSync(join(selDir, 'export-entry.json'), swapped)
      const result = verifyEvidencePackage(selDir)
      expect(result.pass).toBe(false)
      expect(
        hasReason(result, 'export-entry.json prevHash does not match the bundled manifest head')
      ).toBe(true)
      // No trusted scope: the unselected capture's absence FAILs again.
      expect(hasReason(result, `capture ${captureB}: content file missing`)).toBe(true)
    })

    it('FAILs when the export entry signature is stripped', () => {
      const p = join(selDir, 'export-entry.json')
      const entry = JSON.parse(readFileSync(p, 'utf-8')) as Record<string, unknown>
      delete entry.signature
      writeFileSync(p, JSON.stringify(entry))
      const result = verifyEvidencePackage(selDir)
      expect(result.pass).toBe(false)
      expect(hasReason(result, 'export-entry.json signature invalid')).toBe(true)
    })

    it('FAILs when the index does not continue the bundled chain', () => {
      forgeExportEntry((entry) => {
        entry.index = (entry.index as number) + 1
        // Keep prevHash intact so the index check — not the link check — fires.
      })
      const result = verifyEvidencePackage(selDir)
      expect(result.pass).toBe(false)
      expect(
        hasReason(result, 'export-entry.json index does not continue the bundled manifest')
      ).toBe(true)
    })

    it('FAILs when scope and captureIds are inconsistent, conferring no scope', () => {
      forgeExportEntry((entry) => {
        delete entry.captureIds
      })
      const result = verifyEvidencePackage(selDir)
      expect(result.pass).toBe(false)
      expect(hasReason(result, 'export-entry.json scope and captureIds are inconsistent')).toBe(
        true
      )
      expect(hasReason(result, `capture ${captureB}: content file missing`)).toBe(true)
    })

    // #836: the signed packageHash must bind the artifact index, or a
    // tamperer edits a packaged file AND its row and both prior checks stay
    // silent. That gap matters most for notes.md (#399), which unlike a
    // capture has no manifest entry of its own.
    it('FAILs when a packaged file and its evidence.json row are edited together', () => {
      const target = JSON.parse(readFileSync(join(selDir, 'evidence.json'), 'utf-8'))
        .artifacts[0] as { path: string }
      const tampered = Buffer.from('fabricated after sealing\n')
      writeFileSync(join(selDir, target.path), tampered)
      const digest = createHash('sha256').update(tampered).digest('hex')
      mutateEvidenceJson(selDir, (evidence) => {
        const row = evidence.artifacts.find((a) => a.path === target.path)!
        row.sha256 = digest
        row.sizeBytes = tampered.length
      })
      const result = verifyEvidencePackage(selDir)
      expect(result.pass).toBe(false)
      // The row-versus-bytes sweep is satisfied by the coordinated edit, so
      // the packageHash binding is provably the check that fires.
      expect(result.checks.find((c) => c.name === 'evidence.json artifact sweep')?.status).toBe(
        'pass'
      )
      expect(
        hasReason(
          result,
          "evidence.json's artifact index does not match the packageHash in the signed export entry"
        )
      ).toBe(true)
    })

    it('FAILs when a packaged notes.md and its row are removed together', async () => {
      // Built with notes:true so the file under test is the one #399 adds and
      // no manifest entry covers.
      const notesZip = join(tempDir, 'notes-selection.zip')
      await generateReport(
        caseId,
        {
          format: 'zip',
          include: {
            captures: true,
            screenshots: true,
            auditTrail: true,
            notes: true,
            annotations: 'none'
          },
          exportClass: 'evidence',
          outputPath: notesZip,
          captureIds: [captureId]
        },
        lifecycle
      )
      const dir = mkdtempSync(join(tmpdir(), 'bb-notespkg-'))
      try {
        unzipToDir(notesZip, dir)
        const notesRow = (
          JSON.parse(readFileSync(join(dir, 'evidence.json'), 'utf-8')).artifacts as Array<{
            path: string
          }>
        ).find((a) => a.path.endsWith('notes.md'))
        expect(notesRow, 'a notes:true export must package notes.md').toBeTruthy()
        expect(verifyEvidencePackage(dir).pass).toBe(true)

        rmSync(join(dir, notesRow!.path))
        mutateEvidenceJson(dir, (evidence) => {
          evidence.artifacts = evidence.artifacts.filter((a) => a.path !== notesRow!.path)
        })
        const result = verifyEvidencePackage(dir)
        expect(result.pass).toBe(false)
        expect(result.checks.find((c) => c.name === 'evidence.json artifact sweep')?.status).toBe(
          'pass'
        )
        expect(result.checks.find((c) => c.name === 'package hash')?.status).toBe('fail')
      } finally {
        rmSync(dir, { recursive: true, force: true })
      }
    })

    it('PASSes the package hash check on an untampered package', () => {
      const result = verifyEvidencePackage(selDir)
      expect(result.checks.find((c) => c.name === 'package hash')?.status).toBe('pass')
    })

    // #851: a Working Copy's entry is a genuine signed line continuing the same
    // chain head, so every structural check above passes — the class itself
    // must disqualify it from standing as an evidence package's scope proof.
    it('FAILs when a working-copy export entry is supplied as the package entry', () => {
      forgeExportEntry((entry) => {
        entry.exportClass = 'working-copy'
      })
      const result = verifyEvidencePackage(selDir)
      expect(result.pass).toBe(false)
      expect(
        hasReason(
          result,
          'export-entry.json declares a working-copy export, not an evidence package'
        )
      ).toBe(true)
      // Rejected outright, so it confers no scope: the unselected capture's
      // absence FAILs again rather than being explained away.
      expect(hasReason(result, `capture ${captureB}: content file missing`)).toBe(true)
    })

    it('FAILs coverage when evidence.json lists a capture outside the signed selection', () => {
      mutateEvidenceJson(selDir, (evidence) => {
        evidence.captures.push({ id: captureB, timestampTokenPaths: [] })
      })
      const result = verifyEvidencePackage(selDir)
      expect(result.pass).toBe(false)
      expect(
        hasReason(
          result,
          `evidence.json lists capture ${captureB} outside the signed export selection`
        )
      ).toBe(true)
    })

    it('FAILs the scope check when the signed selection names a capture with no chain entry', async () => {
      // A DB row with no manifest entry (the legacy no-entry shape). This
      // build's writer refuses to sign a selection containing it (ADR-0059);
      // an earlier one signed it under its row id, and the verifier must
      // refuse to treat a capture the chain cannot bind as a verifiable member.
      const orphan = insertCapture({
        caseId,
        url: 'https://unchained.example',
        title: 'Unchained',
        hash: createHash('sha256').update('unchained').digest('hex'),
        timestamp: '2026-04-05T10:00:00.000Z'
      })
      const outputPath = join(tempDir, 'unchained-selection.zip')
      const exportSelection = (): Promise<void> =>
        generateReport(
          caseId,
          {
            format: 'zip',
            include: {
              captures: true,
              screenshots: false,
              auditTrail: false,
              notes: false,
              annotations: 'none'
            },
            exportClass: 'evidence',
            outputPath,
            captureIds: [orphan.id]
          },
          lifecycle
        )
      await expect(exportSelection()).rejects.toThrow(UnconfirmedSelection)
      expect(existsSync(outputPath)).toBe(false)
      // The package an earlier writer made: every selected row named by its own id.
      const earlierWriter = vi
        .spyOn(captureLifecycleModule, 'confirmedIdResolver')
        .mockReturnValue(({ id }) => id)
      try {
        await exportSelection()
      } finally {
        earlierWriter.mockRestore()
      }
      const dir = mkdtempSync(join(tmpdir(), 'bb-unchained-'))
      try {
        unzipToDir(outputPath, dir)
        const result = verifyEvidencePackage(dir)
        expect(result.pass).toBe(false)
        expect(
          hasReason(
            result,
            `selection names exhibit ${orphan.id} with no active capture or exhibit entry`
          )
        ).toBe(true)
      } finally {
        rmSync(dir, { recursive: true, force: true })
      }
    })

    // #1197, X25 for the package's own manifest line: an export entry a newer
    // Birdbrain wrote is reported as verifier too old, not as a malformed entry,
    // and only once the checks the chain applies to an unreadable line hold.
    describe('an export entry from a newer schema (#1197)', () => {
      const fromNewerSchema = (entry: Record<string, unknown>): void => {
        entry.schemaVersion = MANIFEST_SCHEMA_VERSION + 1
        entry.fieldFromALaterBuild = 'not in this build'
      }
      const failed = (result: PackageVerifyResult): PackageCheck[] =>
        result.checks.filter((c) => c.status === 'fail')

      it('reports verifier too old with no failed check and no later check run', () => {
        forgeExportEntry(fromNewerSchema)
        const result = verifyEvidencePackage(selDir)
        expect(result.pass).toBe(false)
        expect(failed(result)).toEqual([])
        expect(result.unsupported?.reason).toContain('export-entry.json: Entry from a newer schema')
        expect(result.unsupported?.reason).toContain(
          `states schema version ${MANIFEST_SCHEMA_VERSION + 1}`
        )
        expect(result.checks.find((c) => c.name === 'manifest chain')?.status).toBe('pass')
        // The entry carries the scope, so nothing that depends on it ran, and
        // the row that stopped verification says why.
        const last = result.checks.at(-1)
        expect(last?.name).toBe('export entry')
        expect(last?.status).toBe('skip')
        expect(last?.reason).toContain("It states the package's scope, so no later check ran")
        expect(result.checks.some((c) => c.name.startsWith(`capture ${captureB}`))).toBe(false)
      })

      it('reports an unknown entry type with no schema version as verifier too old', () => {
        forgeExportEntry((entry) => {
          entry.type = 'export-from-a-later-build'
          delete entry.schemaVersion
        })
        const result = verifyEvidencePackage(selDir)
        expect(failed(result)).toEqual([])
        expect(result.unsupported?.reason).toContain(
          "export-entry.json: Entry type 'export-from-a-later-build' from a newer schema"
        )
      })

      const tampers: Array<{
        name: string
        tamper: (entry: Record<string, unknown>) => void
        reason: string
      }> = [
        {
          name: 'a signature by another key',
          tamper: (entry) => {
            entry.signature = signEntryHash('f'.repeat(64))
          },
          reason: 'Invalid signature'
        },
        {
          name: 'a broken prevHash',
          tamper: (entry) => {
            entry.prevHash = 'a'.repeat(64)
          },
          reason: 'Chain link broken'
        },
        {
          name: 'an index that does not continue the chain',
          tamper: (entry) => {
            entry.index = (entry.index as number) + 1
          },
          reason: 'Index mismatch'
        },
        {
          name: 'a body edited after hashing',
          tamper: (entry) => {
            entry.fieldFromALaterBuild = 'edited'
          },
          reason: 'Entry hash mismatch'
        }
      ]
      for (const { name, tamper, reason } of tampers) {
        it(`FAILs ${name}, conferring no scope`, () => {
          forgeExportEntry(fromNewerSchema)
          const p = join(selDir, 'export-entry.json')
          const entry = JSON.parse(readFileSync(p, 'utf-8')) as Record<string, unknown>
          tamper(entry)
          writeFileSync(p, JSON.stringify(entry))
          const result = verifyEvidencePackage(selDir)
          expect(result.pass).toBe(false)
          expect(result.unsupported).toBeUndefined()
          expect(
            hasReason(
              result,
              `export-entry.json claims a newer schema, but fails a check: ${reason}`
            )
          ).toBe(true)
          expect(hasReason(result, `capture ${captureB}: content file missing`)).toBe(true)
        })
      }

      it('FAILs an unknown entry type whose signature does not verify', () => {
        forgeExportEntry((entry) => {
          entry.type = 'export-from-a-later-build'
          delete entry.schemaVersion
        })
        const p = join(selDir, 'export-entry.json')
        const entry = JSON.parse(readFileSync(p, 'utf-8')) as Record<string, unknown>
        delete entry.signature
        writeFileSync(p, JSON.stringify(entry))
        const result = verifyEvidencePackage(selDir)
        expect(result.unsupported).toBeUndefined()
        expect(
          hasReason(result, 'export-entry.json claims a newer schema, but fails a check: Invalid')
        ).toBe(true)
      })

      it('FAILs a body nested past the bound before canonicalizing it', () => {
        forgeExportEntry(fromNewerSchema)
        const p = join(selDir, 'export-entry.json')
        const entry = JSON.parse(readFileSync(p, 'utf-8')) as Record<string, unknown>
        let deep: unknown = 'leaf'
        for (let i = 0; i < 300; i++) deep = [deep]
        entry.fieldFromALaterBuild = deep
        writeFileSync(p, JSON.stringify(entry))
        const result = verifyEvidencePackage(selDir)
        expect(result.unsupported).toBeUndefined()
        expect(hasReason(result, 'fails a check: Entry too deeply nested')).toBe(true)
      })

      // A known type is the same kind of line in every schema, so a newer
      // `capture` line cannot stand as the package's export entry.
      it('FAILs a known non-export type that claims a newer schema', () => {
        forgeExportEntry((entry) => {
          fromNewerSchema(entry)
          entry.type = 'capture'
        })
        const result = verifyEvidencePackage(selDir)
        expect(result.unsupported).toBeUndefined()
        expect(
          hasReason(result, "export-entry.json is a 'capture' entry, not an export entry")
        ).toBe(true)
      })

      // Not for sale: a definite failure before the export entry stays the
      // verdict, and the export entry is reported as what it is beside it.
      it('keeps the FAIL of a chain that broke before the export entry', () => {
        forgeExportEntry(fromNewerSchema)
        const manifestPath = join(selDir, 'manifest.jsonl')
        const lines = readFileSync(manifestPath, 'utf-8').trim().split('\n')
        const first = JSON.parse(lines[0]) as Record<string, unknown>
        // The signature sits outside the hashed body, so the head is unchanged
        // and the export entry still continues it.
        first.signature = signEntryHash('f'.repeat(64))
        lines[0] = JSON.stringify(first)
        writeFileSync(manifestPath, lines.join('\n') + '\n')
        const result = verifyEvidencePackage(selDir)
        expect(result.pass).toBe(false)
        expect(result.unsupported).toBeUndefined()
        expect(result.checks.find((c) => c.name === 'manifest chain')?.status).toBe('fail')
        expect(result.checks.find((c) => c.name === 'export entry')?.status).toBe('skip')
      })
    })
  })

  // The third outcome (#399, ADR-0010): a self-identified Working Copy is
  // reported as "not a verifiable object" — never PASS, never FAIL — and the
  // unsigned marker must not be able to mask or soften anything else.
  describe('working copy detection (#399)', () => {
    const MARKER = 'WORKING-COPY.json'

    async function exportWorkingCopy(): Promise<string> {
      const outputPath = join(tempDir, 'working-copy.zip')
      await generateReport(
        caseId,
        {
          format: 'zip',
          include: {
            captures: true,
            screenshots: true,
            auditTrail: false,
            notes: true,
            annotations: 'none'
          },
          exportClass: 'working-copy',
          outputPath
        },
        createCaptureLifecycle({
          selectorLifecycle: createSelectorLifecycle({ emitRematched: () => {} })
        })
      )
      const dir = mkdtempSync(join(tmpdir(), 'bb-wc-'))
      unzipToDir(outputPath, dir)
      return dir
    }

    it('reports a real Working Copy export as not a verifiable object', async () => {
      const dir = await exportWorkingCopy()
      try {
        const result = verifyEvidencePackage(dir)

        expect(result.notVerifiable?.reason).toContain('Working Copy')
        expect(result.notVerifiable?.reason).toContain('non-evidentiary')
        // No integrity claim in either direction: pass stays false, and no
        // checks ran to be misread as findings.
        expect(result.pass).toBe(false)
        expect(result.checks).toEqual([])
      } finally {
        rmSync(dir, { recursive: true, force: true })
      }
    })

    it('still FAILs — not not-verifiable — for an evidence package whose manifest was deleted', () => {
      rmSync(join(pkgDir, 'manifest.jsonl'))

      const result = verifyEvidencePackage(pkgDir)

      expect(result.notVerifiable).toBeUndefined()
      expect(result.pass).toBe(false)
      expect(hasReason(result, 'manifest.jsonl missing from package')).toBe(true)
    })

    it('a planted marker cannot silence a present manifest', () => {
      // A tamperer drops a valid marker into a genuine evidence package: the
      // chain is still there, so it is still verified — and still PASSes here,
      // because the package itself is intact.
      writeFileSync(join(pkgDir, MARKER), JSON.stringify({ exportClass: 'working-copy' }))

      const result = verifyEvidencePackage(pkgDir)

      expect(result.notVerifiable).toBeUndefined()
      expect(result.pass, JSON.stringify(result.checks, null, 2)).toBe(true)
    })

    it('an invalid marker falls through to the missing-manifest FAIL', () => {
      rmSync(join(pkgDir, 'manifest.jsonl'))

      for (const bad of ['not json at all', JSON.stringify({ exportClass: 'evidence' })]) {
        writeFileSync(join(pkgDir, MARKER), bad)
        const result = verifyEvidencePackage(pkgDir)
        expect(result.notVerifiable).toBeUndefined()
        expect(hasReason(result, 'manifest.jsonl missing from package')).toBe(true)
      }
    })

    it('an evidence package whose bundled chain contains a Working Copy entry still verifies', async () => {
      // The WC export appended a marked `export` entry to the live chain; the
      // next evidence package bundles that chain, so the strict verifier
      // schema must accept the exportClass key and the chain must still walk.
      const wcDir = await exportWorkingCopy()
      rmSync(wcDir, { recursive: true, force: true })

      const outputPath = join(tempDir, 'after-wc.zip')
      await generateReport(
        caseId,
        {
          format: 'zip',
          include: {
            captures: true,
            screenshots: true,
            auditTrail: true,
            notes: false,
            annotations: 'none'
          },
          exportClass: 'evidence',
          outputPath
        },
        createCaptureLifecycle({
          selectorLifecycle: createSelectorLifecycle({ emitRematched: () => {} })
        })
      )
      const dir = mkdtempSync(join(tmpdir(), 'bb-after-wc-'))
      try {
        unzipToDir(outputPath, dir)
        const manifest = readFileSync(join(dir, 'manifest.jsonl'), 'utf-8')
        expect(manifest).toContain('"exportClass":"working-copy"')

        const result = verifyEvidencePackage(dir)
        expect(result.notVerifiable).toBeUndefined()
        expect(result.pass, JSON.stringify(result.checks, null, 2)).toBe(true)
      } finally {
        rmSync(dir, { recursive: true, force: true })
      }
    })

    it('a stripped evidence package with a planted valid marker reads as not verifiable, never PASS', () => {
      // The residual channel, stated as a known answer: remove the manifest
      // AND plant a marker and the result is indistinguishable from a real
      // Working Copy — which confers no integrity claim, so the tamper gains
      // no PASS from it.
      rmSync(join(pkgDir, 'manifest.jsonl'))
      writeFileSync(join(pkgDir, MARKER), JSON.stringify({ exportClass: 'working-copy' }))

      const result = verifyEvidencePackage(pkgDir)

      expect(result.notVerifiable).toBeDefined()
      expect(result.pass).toBe(false)
    })
  })
})

describe('EvidencePackageSchema', () => {
  it('accepts a real evidence.json shape', () => {
    const valid = {
      schemaVersion: 1,
      generatedBy: 'Birdbrain',
      verificationMaterials: {
        manifestPath: 'manifest.jsonl',
        manifestHeadIndex: 1,
        manifestHeadHash: 'abc',
        signingPublicKeyPath: 'signing-public-key.pem',
        tsaRootPath: 'tsa-root.pem',
        tsaIntermediatesPath: 'tsa-intermediates.pem',
        extraInfoKey: 'ignored'
      },
      captures: [
        {
          id: 'cap1',
          mhtmlPath: 'pages/cap1.mhtml',
          mhtmlSha256: 'deadbeef',
          screenshotPath: null,
          screenshotSha256: null,
          textSha256: null,
          timestampTokenPaths: []
        }
      ],
      artifacts: [{ path: 'manifest.jsonl', sha256: 'cafe', sizeBytes: 10 }]
    }
    expect(EvidencePackageSchema.safeParse(valid).success).toBe(true)
  })

  it('rejects a malformed evidence.json', () => {
    const bad = {
      schemaVersion: 1,
      verificationMaterials: { manifestPath: 'manifest.jsonl' },
      captures: 'not-an-array',
      artifacts: []
    }
    expect(EvidencePackageSchema.safeParse(bad).success).toBe(false)
  })
})

// Known-answer tests over the shared mixed-kind fixture Case (#1156, D14): the
// same Case the export tests and the built-binary tests build their packages
// from, so the three surfaces describe one object rather than three.
describe('verifyEvidencePackage — exhibits of every kind (#1156)', () => {
  let tempDir: string
  let pkgDir: string
  let fixture: MixedKindCase

  beforeEach(async () => {
    tempDir = mkdtempSync(join(tmpdir(), 'bb-mixedverify-'))
    initStorage(join(tempDir, 'captures'))
    await initDatabase(':memory:')
    resetInstallationId()
    initInstallationId(tempDir)
    initSettings(tempDir)
    updateSettings({ operatorName: 'Test Operator', operatorRole: '', operatorOrganization: '' })
    fixture = await seedMixedKindCase({ tempDir })

    const outputPath = join(tempDir, 'mixed-evidence.zip')
    await generateReport(
      fixture.caseId,
      {
        format: 'zip',
        include: {
          captures: true,
          screenshots: true,
          auditTrail: true,
          notes: false,
          annotations: 'none'
        },
        exportClass: 'evidence',
        outputPath
      },
      createCaptureLifecycle({
        selectorLifecycle: createSelectorLifecycle({ emitRematched: () => {} })
      })
    )
    pkgDir = mkdtempSync(join(tmpdir(), 'bb-mixedpkg-'))
    unzipToDir(outputPath, pkgDir)
  })

  afterEach(() => {
    closeDatabase()
    rmSync(tempDir, { recursive: true, force: true })
    if (pkgDir && existsSync(pkgDir)) rmSync(pkgDir, { recursive: true, force: true })
  })

  const checkNamed = (result: PackageVerifyResult, name: string) =>
    result.checks.find((c) => c.name === name)

  it('passes a mixed-kind package and binds every exhibit and derived file', () => {
    const result = verifyEvidencePackage(pkgDir)
    expect(result.pass, JSON.stringify(result.checks, null, 2)).toBe(true)

    for (const exhibit of fixture.committed) {
      const check = checkNamed(result, `exhibit ${exhibit.id}`)
      expect(check?.status, exhibit.kind).toBe('pass')
      expect(check?.reason).toContain(`Exhibit ${exhibit.exhibitNumber}`)
      expect(check?.reason).toContain(exhibit.packagePath)
    }
    const thumbnail = checkNamed(result, `derivation thumbnail of ${fixture.captureId}`)
    expect(thumbnail?.status).toBe('pass')
    expect(checkNamed(result, 'evidence.json exhibits')?.status).toBe('pass')
  })

  it('reads every exhibit and derived file through a link as in the folder itself', () => {
    const direct = verifyEvidencePackage(pkgDir)
    expect(direct.pass, JSON.stringify(direct.checks, null, 2)).toBe(true)
    expect(verifyEvidencePackage(linkTo(pkgDir, tempDir))).toEqual(direct)
  })

  it('still fails an altered exhibit and derived file read through a link', () => {
    writeFileSync(join(pkgDir, fixture.document.packagePath), Buffer.from('%PDF-1.7 substituted'))
    writeFileSync(join(pkgDir, fixture.thumbnailPackagePath), Buffer.from('not the thumbnail'))
    const direct = verifyEvidencePackage(pkgDir)
    const linked = verifyEvidencePackage(linkTo(pkgDir, tempDir))
    for (const name of [
      `exhibit ${fixture.document.id}`,
      `derivation thumbnail of ${fixture.captureId}`
    ]) {
      expect(checkNamed(linked, name)?.reason).toContain('in its signed entry')
    }
    expect(linked).toEqual(direct)
  })

  it('fails a tampered derived file as its parent exhibit and derivation (AC 5)', () => {
    // The Capture's thumbnail, which is the only Derived File that exists at
    // head (X34) and the one AC 5 names.
    writeFileSync(join(pkgDir, fixture.thumbnailPackagePath), Buffer.from('not the thumbnail'))

    const result = verifyEvidencePackage(pkgDir)
    expect(result.pass).toBe(false)
    const check = checkNamed(result, `derivation thumbnail of ${fixture.captureId}`)
    expect(check?.status).toBe('fail')
    expect(check?.reason).toContain('derivation `thumbnail`')
    expect(check?.reason).toContain('does not match the outputHash in its signed entry')
    // A Capture's Exhibit Number comes off the chain's `renumber` entry, so the
    // finding cites it rather than the file's position anywhere.
    expect(check?.reason).toContain('Exhibit 1,')
  })

  it('fails a tampered non-capture exhibit by its exhibit number (AC 2)', () => {
    const target = fixture.document
    writeFileSync(join(pkgDir, target.packagePath), Buffer.from('%PDF-1.7 substituted'))

    const result = verifyEvidencePackage(pkgDir)
    expect(result.pass).toBe(false)
    const check = checkNamed(result, `exhibit ${target.id}`)
    expect(check?.status).toBe('fail')
    expect(check?.reason).toContain(`Exhibit ${target.exhibitNumber}`)
    expect(check?.reason).toContain('does not match the contentHash in its signed entry')
  })

  it('fails an exhibit the chain anchors and the package does not enclose', () => {
    rmSync(join(pkgDir, fixture.attachment.packagePath))

    const result = verifyEvidencePackage(pkgDir)
    expect(result.pass).toBe(false)
    expect(checkNamed(result, `exhibit ${fixture.attachment.id}`)?.reason).toContain(
      'is missing from the package'
    )
  })

  it('binds a committed exhibit timestamp token, and fails a tampered or missing one', async () => {
    // X26: committing an Exhibit runs the same RFC 3161 path ingesting a
    // Capture does, so its token is bound the same way. The exporter ships it
    // and the certification asserts a trusted time off it; a verifier that
    // never looks leaves those two claims unchecked.
    const target = fixture.document
    const stored = listExhibits(fixture.caseId).find((e) => e.id === target.id)!
    const token = buildSyntheticToken({
      contentHash: stored.contentHash,
      genTime: new Date('2026-04-05T12:01:00.000Z'),
      tsaDnsName: 'tsa.example.com'
    })
    appendManifestEntry(join(tempDir, 'captures', fixture.caseId), {
      type: 'timestamp',
      caseId: fixture.caseId,
      captureContentHash: stored.contentHash,
      timestamp: '2026-04-05T12:01:00.000Z',
      tsaToken: token.toString('base64'),
      operatorId: 'op',
      operatorName: 'Test Operator',
      toolVersion: '0.1.0'
    })

    const outputPath = join(tempDir, 'mixed-stamped.zip')
    await generateReport(
      fixture.caseId,
      {
        format: 'zip',
        include: {
          captures: true,
          screenshots: true,
          auditTrail: true,
          notes: false,
          annotations: 'none'
        },
        exportClass: 'evidence',
        outputPath
      },
      createCaptureLifecycle({
        selectorLifecycle: createSelectorLifecycle({ emitRematched: () => {} })
      })
    )
    const dir = mkdtempSync(join(tmpdir(), 'bb-mixedstamp-'))
    try {
      unzipToDir(outputPath, dir)
      const tokenPath = join(dir, 'timestamps', `${target.id}.tst`)
      expect(existsSync(tokenPath)).toBe(true)

      const pass = verifyEvidencePackage(dir)
      const check = pass.checks.find((c) => c.name === `exhibit ${target.id} timestamp`)
      expect(check?.status).toBe('pass')
      expect(check?.reason).toContain(`Exhibit ${target.exhibitNumber}`)
      expect(check?.reason).toContain('structural (imprint + bytes)')
      expect(pass.pass, JSON.stringify(pass.checks, null, 2)).toBe(true)

      // A token swapped for one the signed entry does not carry.
      writeFileSync(
        tokenPath,
        buildSyntheticToken({
          contentHash: stored.contentHash,
          genTime: new Date('2026-04-05T13:00:00.000Z'),
          tsaDnsName: 'other.example.com'
        })
      )
      const swapped = verifyEvidencePackage(dir)
      const swappedCheck = swapped.checks.find((c) => c.name === `exhibit ${target.id} timestamp`)
      expect(swappedCheck?.status).toBe('fail')
      expect(swappedCheck?.reason).toBe(
        `Exhibit ${target.exhibitNumber} (${stored.kind}): ` +
          'timestamp token does not match the signed manifest'
      )

      // And the token removed entirely.
      rmSync(tokenPath)
      const missing = verifyEvidencePackage(dir)
      const missingCheck = missing.checks.find((c) => c.name === `exhibit ${target.id} timestamp`)
      expect(missingCheck?.status).toBe('fail')
      expect(missingCheck?.reason).toContain('timestamp token file missing')
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  // #1517: the packager encloses the first token that attests the exhibit, and
  // this verifier once looked for the first one that names it.
  for (const kind of ['capture', 'committed exhibit'] as const) {
    it(`binds the first timestamp token that attests a ${kind}, past ones that do not`, async () => {
      const [id, contentHash] =
        kind === 'capture'
          ? [fixture.captureId, fixture.captureHash]
          : [
              fixture.document.id,
              listExhibits(fixture.caseId).find((e) => e.id === fixture.document.id)!.contentHash
            ]
      const tokenOver = (hash: string): Buffer =>
        buildSyntheticToken({
          contentHash: hash,
          genTime: new Date('2026-04-05T12:01:00.000Z'),
          tsaDnsName: 'tsa.example.com'
        })
      const binding = tokenOver(contentHash)
      for (const token of [tokenOver('f'.repeat(64)), Buffer.from('not a token'), binding]) {
        appendManifestEntry(join(tempDir, 'captures', fixture.caseId), {
          type: 'timestamp',
          caseId: fixture.caseId,
          captureContentHash: contentHash,
          timestamp: '2026-04-05T12:01:00.000Z',
          tsaToken: token.toString('base64'),
          operatorId: 'op',
          operatorName: 'Test Operator',
          toolVersion: '0.1.0'
        })
      }

      const outputPath = join(tempDir, 'refused-first.zip')
      await generateReport(
        fixture.caseId,
        {
          format: 'zip',
          include: {
            captures: true,
            screenshots: true,
            auditTrail: true,
            notes: false,
            annotations: 'none'
          },
          exportClass: 'evidence',
          outputPath
        },
        createCaptureLifecycle({
          selectorLifecycle: createSelectorLifecycle({ emitRematched: () => {} })
        })
      )
      const dir = join(tempDir, 'refused-first')
      unzipToDir(outputPath, dir)
      expect(readFileSync(join(dir, 'timestamps', `${id}.tst`)).equals(binding)).toBe(true)

      const result = verifyEvidencePackage(dir)
      const name = `${kind === 'capture' ? 'capture' : 'exhibit'} ${id} timestamp`
      const check = checkNamed(result, name)
      expect(check?.status, check?.reason).toBe('pass')
      expect(result.pass, JSON.stringify(result.checks, null, 2)).toBe(true)
    })
  }

  it('fails a fabricated derived-file row in evidence.json', () => {
    // The row is a provenance claim: it says the tool computed this file from
    // this Exhibit. Nothing in the chain says so, so the index and the chain
    // disagree and the package must not pass.
    const path = join(pkgDir, 'evidence.json')
    const evidence = JSON.parse(readFileSync(path, 'utf-8')) as {
      exhibits: Array<{
        id: string
        derivedFiles: Array<{ derivation: string; contentHash: string; path: string }>
      }>
      artifacts: Array<{ path: string; sha256: string; sizeBytes: number }>
    }
    const bytes = Buffer.from('forged derivation output')
    const forgedPath = `documents/forged.txt`
    writeFileSync(join(pkgDir, forgedPath), bytes)
    const row = evidence.exhibits.find((e) => e.id === fixture.document.id)!
    row.derivedFiles.push({
      derivation: 'text',
      contentHash: createHash('sha256').update(bytes).digest('hex'),
      path: forgedPath
    })
    // Indexed too, so the artifact sweep is satisfied and only the chain
    // reconciliation can catch it.
    evidence.artifacts.push({
      path: forgedPath,
      sha256: createHash('sha256').update(bytes).digest('hex'),
      sizeBytes: bytes.length
    })
    writeFileSync(path, JSON.stringify(evidence, null, 2))

    const result = verifyEvidencePackage(pkgDir)
    expect(result.pass).toBe(false)
    const check = result.checks.find((c) => c.name === 'evidence.json derived files')
    expect(check?.status).toBe('fail')
    expect(check?.reason).toContain('which the verified manifest does not anchor at that path')
  })

  it('fails an evidence.json row whose derived-file digest is not the signed one', () => {
    const path = join(pkgDir, 'evidence.json')
    const evidence = JSON.parse(readFileSync(path, 'utf-8')) as {
      exhibits: Array<{ id: string; derivedFiles: Array<{ contentHash: string }> }>
    }
    const row = evidence.exhibits.find((e) => e.derivedFiles.length > 0)!
    row.derivedFiles[0].contentHash = 'c'.repeat(64)
    writeFileSync(path, JSON.stringify(evidence, null, 2))

    const result = verifyEvidencePackage(pkgDir)
    expect(result.pass).toBe(false)
    const check = result.checks.find((c) => c.name === 'evidence.json derived files')
    expect(check?.status).toBe('fail')
    expect(check?.reason).toContain('records a different digest for derived file')
  })

  it('fails an evidence.json that omits a derived file the chain anchors', () => {
    const path = join(pkgDir, 'evidence.json')
    const evidence = JSON.parse(readFileSync(path, 'utf-8')) as {
      exhibits: Array<{ id: string; derivedFiles: unknown[] }>
    }
    const row = evidence.exhibits.find((e) => e.derivedFiles.length > 0)!
    row.derivedFiles = []
    writeFileSync(path, JSON.stringify(evidence, null, 2))

    const result = verifyEvidencePackage(pkgDir)
    expect(result.pass).toBe(false)
    const check = result.checks.find((c) => c.name === 'evidence.json derived files')
    expect(check?.status).toBe('fail')
    expect(check?.reason).toContain('which the verified manifest anchors')
  })

  it('fails a schemaVersion downgraded to hide the exhibits list', () => {
    // `schemaVersion` lives in the same unsigned file as the list it would
    // gate, so the chain is what decides the index owes one.
    const path = join(pkgDir, 'evidence.json')
    const evidence = JSON.parse(readFileSync(path, 'utf-8')) as Record<string, unknown>
    evidence.schemaVersion = 1
    delete evidence.exhibits
    writeFileSync(path, JSON.stringify(evidence, null, 2))

    const result = verifyEvidencePackage(pkgDir)
    expect(result.pass).toBe(false)
    const check = result.checks.find((c) => c.name === 'evidence.json exhibits')
    expect(check?.status).toBe('fail')
    expect(check?.reason).toContain('the verified manifest anchors exhibits or derived files')
  })

  it('fails an evidence.json that lists an exhibit the chain does not hold', () => {
    const path = join(pkgDir, 'evidence.json')
    const evidence = JSON.parse(readFileSync(path, 'utf-8')) as {
      exhibits: Array<{ id: string; kind: string }>
    }
    evidence.exhibits.push({ ...evidence.exhibits[1], id: 'planted-exhibit-id' })
    writeFileSync(path, JSON.stringify(evidence, null, 2))

    const result = verifyEvidencePackage(pkgDir)
    expect(result.pass).toBe(false)
    const check = result.checks.find((c) => c.name === 'evidence.json exhibits')
    expect(check?.status).toBe('fail')
    expect(check?.reason).toContain('planted-exhibit-id')
  })

  it('fails an exhibit row whose signed fields were rewritten under a kept id', () => {
    // The whole row is fabricated except the id, which is what the coverage
    // loops compare. evidence.json is unsigned and is what report.html and the
    // certification render, so every field it keeps is a field the chain has to
    // answer for; `artifacts` is untouched, so the package hash still binds and
    // nothing else in the verifier can catch this.
    const path = join(pkgDir, 'evidence.json')
    const evidence = JSON.parse(readFileSync(path, 'utf-8')) as {
      exhibits: Array<{
        id: string
        kind: string
        origin: string
        exhibitNumber: number
        name: string
        contentHash: string
        path: string | null
      }>
    }
    const row = evidence.exhibits.find((e) => e.id === fixture.document.id)!
    row.contentHash = 'f'.repeat(64)
    row.exhibitNumber = 99
    row.kind = 'attachment'
    row.origin = 'capture'
    row.name = 'Forged Exhibit'
    row.path = 'attachments/forged.zip'
    writeFileSync(path, JSON.stringify(evidence, null, 2))

    const result = verifyEvidencePackage(pkgDir)
    expect(result.pass).toBe(false)
    const failures = result.checks.filter(
      (c) => c.name === 'evidence.json exhibits' && c.status === 'fail'
    )
    for (const field of ['contentHash', 'exhibitNumber', 'kind', 'origin', 'name', 'path']) {
      expect(
        failures.some((c) => c.reason?.includes(field) && c.reason.includes(fixture.document.id)),
        `${field} is reconciled and named in the finding`
      ).toBe(true)
    }
    // The package hash still binds: the index's artifact list was not touched,
    // which is exactly why the fabricated row needed its own check.
    expect(result.checks.find((c) => c.name === 'package hash')?.status).toBe('pass')
  })

  it('fails a capture row in the exhibits list whose signed fields were rewritten', () => {
    const path = join(pkgDir, 'evidence.json')
    const evidence = JSON.parse(readFileSync(path, 'utf-8')) as {
      exhibits: Array<{ id: string; kind: string; contentHash: string; path: string | null }>
    }
    const row = evidence.exhibits.find((e) => e.id === fixture.captureId)!
    row.contentHash = 'a'.repeat(64)
    row.kind = 'document'
    row.path = 'documents/not-the-capture.pdf'
    writeFileSync(path, JSON.stringify(evidence, null, 2))

    const result = verifyEvidencePackage(pkgDir)
    expect(result.pass).toBe(false)
    const failures = result.checks.filter(
      (c) => c.name === 'evidence.json exhibits' && c.status === 'fail'
    )
    for (const field of ['contentHash', 'kind', 'path']) {
      expect(
        failures.some((c) => c.reason?.includes(field) && c.reason.includes(fixture.captureId)),
        `${field} is reconciled for a capture row`
      ).toBe(true)
    }
  })

  it('passes a selection scoped over mixed kinds and skips what it leaves out', async () => {
    const outputPath = join(tempDir, 'mixed-selection.zip')
    await generateReport(
      fixture.caseId,
      {
        format: 'zip',
        include: {
          captures: true,
          screenshots: true,
          auditTrail: true,
          notes: false,
          annotations: 'none'
        },
        exportClass: 'evidence',
        outputPath,
        captureIds: [fixture.captureId, fixture.image.id]
      },
      createCaptureLifecycle({
        selectorLifecycle: createSelectorLifecycle({ emitRematched: () => {} })
      })
    )
    const selDir = mkdtempSync(join(tmpdir(), 'bb-mixedsel-'))
    try {
      unzipToDir(outputPath, selDir)
      const result = verifyEvidencePackage(selDir)
      expect(result.pass, JSON.stringify(result.checks, null, 2)).toBe(true)
      expect(checkNamed(result, 'export scope')?.status).toBe('pass')
      expect(checkNamed(result, `exhibit ${fixture.image.id}`)?.status).toBe('pass')
      for (const absent of [fixture.attachment, fixture.document]) {
        const check = checkNamed(result, `exhibit ${absent.id}`)
        expect(check?.status).toBe('skip')
        expect(check?.reason).toContain('outside the signed export selection')
      }
    } finally {
      rmSync(selDir, { recursive: true, force: true })
    }
  })
})

// Step 4 of docs/plans/2026-10-10-capture-engine-first-slice.md, on a package
// the export path wrote from a Capture built by hand: nothing acquires the
// Transaction Record or the PDF yet.
describe('verifyEvidencePackage — the Transaction Record and the PDF (#1926)', () => {
  const ENGINE_ID = 'engine-capture'
  const FILES = [
    {
      label: 'Transaction Record',
      check: 'transaction record',
      path: transactionRecordPath(ENGINE_HASHES.transactionRecord)
    },
    { label: 'PDF', check: 'pdf', path: pdfPath(ENGINE_HASHES.pdf) }
  ]
  let tempDir: string
  let pkgDir: string

  const exportEngineCapture = async (fields?: EngineEntryFields): Promise<void> => {
    const { id: caseId } = createCase({ name: 'Engine Case', description: 'capture engine' })
    ensureCaseDir(caseId)
    const caseDir = join(tempDir, 'captures', caseId)
    initManifest(caseDir)
    await seedEngineCapture({
      caseDir,
      caseId,
      captureId: ENGINE_ID,
      store: defaultCaptureStore,
      fields
    })
    const outputPath = join(tempDir, 'engine-evidence.zip')
    await generateReport(
      caseId,
      {
        format: 'zip',
        include: {
          captures: true,
          screenshots: true,
          auditTrail: true,
          notes: false,
          annotations: 'none'
        },
        exportClass: 'evidence',
        outputPath
      },
      createCaptureLifecycle({
        selectorLifecycle: createSelectorLifecycle({ emitRematched: () => {} })
      })
    )
    unzipToDir(outputPath, pkgDir)
  }

  const row = (result: PackageVerifyResult, check: string): PackageCheck | undefined =>
    result.checks.find((c) => c.name === `capture ${ENGINE_ID} ${check}`)

  beforeEach(async () => {
    tempDir = mkdtempSync(join(tmpdir(), 'bb-engineverify-'))
    pkgDir = mkdtempSync(join(tmpdir(), 'bb-enginepkg-'))
    initStorage(join(tempDir, 'captures'))
    await initDatabase(':memory:')
    resetInstallationId()
    initInstallationId(tempDir)
    initSettings(tempDir)
    updateSettings({ operatorName: 'Test Operator', operatorRole: '', operatorOrganization: '' })
  })

  afterEach(() => {
    closeDatabase()
    rmSync(tempDir, { recursive: true, force: true })
    rmSync(pkgDir, { recursive: true, force: true })
  })

  it('passes an exported package and binds both files', async () => {
    await exportEngineCapture()
    const result = verifyEvidencePackage(pkgDir)
    expect(result.pass, JSON.stringify(result.checks, null, 2)).toBe(true)
    for (const { check } of FILES) expect(row(result, check)?.status).toBe('pass')
  })

  it.each(FILES)('fails a changed byte in the $label', async ({ label, check, path }) => {
    await exportEngineCapture()
    const file = join(pkgDir, path)
    const bytes = readFileSync(file)
    bytes[0] ^= 0xff
    writeFileSync(file, bytes)
    const result = verifyEvidencePackage(pkgDir)
    expect(result.pass).toBe(false)
    expect(row(result, check)).toMatchObject({
      status: 'fail',
      reason: `capture ${ENGINE_ID}: ${label} hash does not match manifest`
    })
  })

  it.each(FILES)('fails a missing $label', async ({ label, check, path }) => {
    await exportEngineCapture()
    rmSync(join(pkgDir, path))
    const result = verifyEvidencePackage(pkgDir)
    expect(result.pass).toBe(false)
    expect(row(result, check)).toMatchObject({
      status: 'fail',
      reason: `capture ${ENGINE_ID}: ${label} file missing`
    })
  })

  it('skips both for an entry that anchors neither, and the package encloses neither', async () => {
    await exportEngineCapture(ENGINE_ENTRY_FIELDS_WITHOUT_FILES)
    const result = verifyEvidencePackage(pkgDir)
    expect(result.pass, JSON.stringify(result.checks, null, 2)).toBe(true)
    for (const { check, path } of FILES) {
      expect(row(result, check)?.status).toBe('skip')
      expect(existsSync(join(pkgDir, path))).toBe(false)
    }
  })
})

// Receipt stamps (#1515, design decision 15): one row per receipt stamp over
// the chains the Exhibit Number rows walk, structural like the content rows.
// The package is written by hand (helpers/receiptPackage.ts), as the Egress
// one is, so the built binary reads the same bytes in tests/verifier.
describe('verifyEvidencePackage — receipt stamps on merge entries (#1515)', () => {
  let dir: string

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'bb-receipt-pkg-'))
  })

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true })
  })

  const receiptRows = (result: PackageVerifyResult): PackageCheck[] =>
    result.checks.filter((c) => c.name.includes('receipt timestamp'))
  const otherRows = (result: PackageVerifyResult): PackageCheck[] =>
    result.checks.filter((c) => !c.name.includes('receipt timestamp'))

  it('passes, with one row per receipt stamp naming the TSA and the merge it anchors', () => {
    const { mergeIndex, receiptIndex } = writeReceiptPackage(dir)
    const result = verifyEvidencePackage(dir)
    expect(result.pass, JSON.stringify(result.checks, null, 2)).toBe(true)
    expect(receiptRows(result)).toEqual([
      {
        name: `merge ${mergeIndex} receipt timestamp`,
        status: 'pass',
        reason:
          `rfc3161 at ${RECEIPT_TIME.toISOString()}; the token names ${RECEIPT_TSA}, which this ` +
          `verifier does not confirm — the token at index ${receiptIndex} anchors the Entry Hash of merge entry ${mergeIndex} and no Exhibit's ` +
          'content; structural (imprint only); run `openssl ts -verify` for TSA authenticity'
      }
    ])
  })

  // #587: tests/shared/verify/stampNotes.test.ts holds every wording.
  it('gives each of several stamps over one merge a row, and fails none for its time', () => {
    const early = new Date(RECEIPT_TIME.getTime() - 60 * 60 * 1000)
    const { mergeIndex, receiptIndex } = writeReceiptPackage(dir, {
      moreReceipts: [
        { tsaDnsName: 'timestamp.digicert.example', genTime: RECEIPT_TIME },
        { tsaDnsName: 'www.freetsa.example', genTime: early }
      ]
    })
    const result = verifyEvidencePackage(dir)
    expect(result.pass, JSON.stringify(result.checks, null, 2)).toBe(true)
    const rows = receiptRows(result)
    const name = `merge ${mergeIndex} receipt timestamp`
    expect(rows.map((row) => [row.name, row.status])).toEqual([
      [name, 'pass'],
      [`${name}, entry ${receiptIndex! + 1}`, 'pass'],
      [`${name}, entry ${receiptIndex! + 2}`, 'pass']
    ])
    expect(rows[0].reason).toContain('; not fully checked, so its time does not count. The times')
    expect(rows[1].reason).toContain(`rfc3161 per timestamp.digicert.example at `)
    expect(rows[1].reason).toMatch(/; the token at index \d+ states an earlier time$/)
    expect(rows[2].reason).toMatch(/; the earliest of the 2 times stated over this entry; .*$/)
  })

  it('changes no other row against the same package without the receipt stamp', () => {
    writeReceiptPackage(dir)
    const withReceipt = verifyEvidencePackage(dir)
    const plain = mkdtempSync(join(tmpdir(), 'bb-receipt-plain-'))
    try {
      writeReceiptPackage(plain, { withoutReceipt: true })
      const without = verifyEvidencePackage(plain)
      expect(without.pass).toBe(true)
      expect(receiptRows(without)).toEqual([])
      expect(otherRows(withReceipt)).toEqual(otherRows(without))
    } finally {
      rmSync(plain, { recursive: true, force: true })
    }
  })

  it('fails the row and the package when the token attests another hash', () => {
    const { mergeIndex, receiptIndex } = writeReceiptPackage(dir, { wrongImprint: true })
    const result = verifyEvidencePackage(dir)
    expect(result.pass).toBe(false)
    expect(receiptRows(result)).toEqual([
      {
        name: `merge ${mergeIndex} receipt timestamp`,
        status: 'fail',
        reason:
          `the receipt token at index ${receiptIndex} names merge entry ${mergeIndex} but does ` +
          'not parse or attests another hash'
      }
    ])
    expect(result.checks.filter((c) => c.status === 'fail')).toHaveLength(1)
  })

  it('fails the row, naming the missing token, when the receipt stamp carries none', () => {
    const { mergeIndex, receiptIndex } = writeReceiptPackage(dir, { withoutToken: true })
    const result = verifyEvidencePackage(dir)
    expect(result.pass).toBe(false)
    expect(receiptRows(result)).toEqual([
      {
        name: `merge ${mergeIndex} receipt timestamp`,
        status: 'fail',
        reason:
          `the receipt timestamp entry at index ${receiptIndex} names merge entry ` +
          `${mergeIndex} but carries no token`
      }
    ])
    expect(result.checks.filter((c) => c.status === 'fail')).toHaveLength(1)
  })

  const anchorRows = (result: PackageVerifyResult): PackageCheck[] =>
    result.checks.filter((c) => c.name.startsWith('chain anchor'))

  it('fails a stamp naming a hash its chain does not have', () => {
    const { receiptIndex } = writeReceiptPackage(dir, { namesNoMerge: true })
    const result = verifyEvidencePackage(dir)
    expect(result.pass).toBe(false)
    expect(receiptRows(result)).toEqual([])
    expect(result.checks.filter((c) => c.status === 'fail')).toEqual([
      {
        name: `chain anchor ${receiptIndex}`,
        status: 'fail',
        reason: `names no earlier entry of its chain (hash ${'b'.repeat(12)})`
      }
    ])
  })

  // #586: an entry stamp over an entry that is no `merge`.
  it('passes a chain anchor in a row of its own, and leaves the merge row as it was', () => {
    writeReceiptPackage(dir)
    const before = verifyEvidencePackage(dir)
    expect(anchorRows(before)).toEqual([])
    const { anchorIndex, anchoredIndex } = writeReceiptPackage(dir, { anchor: 'sound' })
    const result = verifyEvidencePackage(dir)
    expect(result.pass, JSON.stringify(result.checks, null, 2)).toBe(true)
    expect(anchorRows(result)).toEqual([
      {
        name: `chain anchor ${anchorIndex}`,
        status: 'pass',
        reason:
          `rfc3161 at ${RECEIPT_TIME.toISOString()}; the token names ${RECEIPT_TSA}, which this ` +
          'verifier does not confirm — the token anchors the ' +
          `Entry Hash of entry ${anchoredIndex}, which fixes every entry up to it, and no ` +
          "Exhibit's content; structural (imprint only); run `openssl ts -verify` for TSA " +
          'authenticity'
      }
    ])
    expect(receiptRows(result)).toEqual(receiptRows(before))
  })

  it.each([
    ['names a hash its chain does not have', 'foreign-hash', () => /^names no earlier entry of/],
    ['carries no token', 'no-token', (at: number) => `names entry ${at} but carries no token`],
    [
      'carries a token over another hash',
      'wrong-imprint',
      (at: number) => `names entry ${at} but its token does not parse or attests another hash`
    ]
  ] as const)('fails a chain anchor that %s', (_name, anchor, reason) => {
    const { anchorIndex, anchoredIndex } = writeReceiptPackage(dir, { anchor })
    const result = verifyEvidencePackage(dir)
    expect(result.pass).toBe(false)
    const failed = result.checks.filter((c) => c.status === 'fail')
    expect(failed.map((c) => c.name)).toEqual([`chain anchor ${anchorIndex}`])
    expect(failed[0].reason).toMatch(reason(anchoredIndex!))
    expect(receiptRows(result).map((c) => c.status)).toEqual(['pass'])
  })

  it("names the member's chain for a receipt stamp in it", () => {
    const { mergeIndex, memberMergeIndex } = writeReceiptPackage(dir, { memberReceipt: true })
    const result = verifyEvidencePackage(dir)
    expect(result.pass, JSON.stringify(result.checks, null, 2)).toBe(true)
    expect(receiptRows(result).map((c) => [c.name, c.status])).toEqual([
      [`merge ${mergeIndex} receipt timestamp`, 'pass'],
      [`merge ${memberMergeIndex} receipt timestamp in the chain of ${RECEIPT_MEMBER_ID}`, 'pass']
    ])
  })

  it('adds no row for a receipt stamp past a break in the exporter’s chain', () => {
    const { receiptIndex } = writeReceiptPackage(dir, { breakAtReceipt: true })
    const result = verifyEvidencePackage(dir)
    expect(result.pass).toBe(false)
    expect(result.checks.find((c) => c.name === 'manifest chain')?.reason).toContain(
      `(at index ${receiptIndex})`
    )
    expect(receiptRows(result)).toEqual([])
  })
})

// #1199: a newer entry inside imported history, whose key only the import after
// it carries, or whose import carries no key this build can use. Builds up to
// v1.0.1-beta.27 failed the "manifest chain" row on both.
describe('verifyEvidencePackage on a newer entry inside imported history', () => {
  let dir: string

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'birdbrain-imported-newer-'))
  })

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true })
  })

  it.each([
    ['carries its key', importedNewerChain],
    ['carries no key this build can use', importedChainWithUnknownKey]
  ])('is unsupported with no failed check when its import %s', (_label, chain) => {
    writeFileSync(join(dir, 'manifest.jsonl'), chain('case-dst').join('\n') + '\n')
    writeFileSync(join(dir, 'signing-public-key.pem'), getPublicKeyPem())
    const result = verifyEvidencePackage(dir)
    expect(result.pass).toBe(false)
    expect(result.unsupported?.reason).toContain('verifier too old')
    expect(result.unsupported?.reason).toContain(
      `supports up to schema version ${MANIFEST_SCHEMA_VERSION}`
    )
    expect(result.checks.filter((check) => check.status === 'fail')).toEqual([])
  })
})
