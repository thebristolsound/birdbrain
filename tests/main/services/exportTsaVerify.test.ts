import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { spawnSync } from 'child_process'
import { mkdirSync, mkdtempSync, rmSync, readFileSync, writeFileSync } from 'fs'
import { dirname, join } from 'path'
import { tmpdir } from 'os'
import { Readable } from 'stream'
import { initDatabase, closeDatabase } from '@main/services/db/core'
import { createCase } from '@main/services/db/caseRepo'
import { updateCaptureHash } from '@main/services/db/captureRepo'
import { initStorage, ensureCaseDir } from '@main/services/storage'
import { appendManifestEntry, initManifest } from '@main/services/manifest'
import { ingestMhtmlCapture } from '@main/services/captureLifecycle'
import { createCaptureLifecycle, type CaptureLifecycle } from '@main/services/captureLifecycle'
import { createSelectorLifecycle } from '@main/services/selectorLifecycle'
import { generateReport } from '@main/services/export'
import { initSettings, updateSettings } from '@main/services/settings'
import { initInstallationId, resetInstallationId } from '@main/services/installationId'
import { HAS_OPENSSL } from '../../helpers/openssl'
import { HAS_JQ } from '../../helpers/jq'
import { extractRunbookBlocks } from '../../helpers/runbookBlocks'
import { runVerifyScript } from '../../helpers/verifyScript'
import { verifyEvidencePackage } from '@shared/verify/evidencePackage'
import { KNOWN_TSA_SERVICES } from '@shared/verify/tsaServices'
import type { ExportOptions } from '@shared/types'

const FIXTURES = join(process.cwd(), 'tests/fixtures/timestamp')
const [DIGICERT, FREETSA] = KNOWN_TSA_SERVICES

// Read stored (uncompressed) ZIP local-file entries — same minimal reader the
// sibling export test uses, kept self-contained here.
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

async function ingest(caseId: string, payload: string | Buffer) {
  const stream = Readable.from([Buffer.from(payload)])
  return ingestMhtmlCapture({
    caseId,
    url: 'https://example.com/evidence',
    title: 'Evidence Page',
    timestamp: '2026-04-05T12:00:00.000Z',
    stream: stream as unknown as ReadableStream<Uint8Array>,
    textContent: String(payload),
    headers: {},
    browserVersion: '',
    userAgent: '',
    httpStatus: 200,
    extensionVersion: '',
    operatorId: 'op',
    operatorName: 'Test Operator',
    toolVersion: '0.1.0'
  })
}

// G2 (epic #146): prove the SHIPPED evidence bundle — not just the raw fixture —
// chains to its service's root under `openssl ts -verify`. The export path is seeded
// with a REAL token so the produced `timestamps/<id>.tst` and
// `tsa-intermediates.pem` are cryptographically genuine.
describe('exported evidence bundle verifies under openssl ts -verify', () => {
  let tempDir: string
  let caseId: string
  let captureLifecycle: CaptureLifecycle

  beforeEach(async () => {
    tempDir = mkdtempSync(join(tmpdir(), 'bb-export-tsverify-'))
    initStorage(join(tempDir, 'captures'))
    await initDatabase(':memory:')
    resetInstallationId()
    initInstallationId(tempDir)
    initSettings(tempDir)
    updateSettings({ operatorName: 'Test Operator', operatorRole: '', operatorOrganization: '' })

    const c = createCase({ name: 'TS Verify Case', description: 'Export TSA verify' })
    caseId = c.id
    ensureCaseDir(caseId)
    initManifest(join(tempDir, 'captures', caseId))
    const selectorLifecycle = createSelectorLifecycle({ emitRematched: () => {} })
    captureLifecycle = createCaptureLifecycle({ selectorLifecycle })
  })

  afterEach(() => {
    closeDatabase()
    rmSync(tempDir, { recursive: true, force: true })
  })

  const OPTIONS = {
    format: 'zip',
    include: {
      captures: true,
      screenshots: false,
      auditTrail: true,
      notes: false,
      annotations: 'none'
    },
    exportClass: 'evidence'
  } as const

  const stamp = (imprint: string, token: Buffer, timestamp: string): void => {
    appendManifestEntry(join(tempDir, 'captures', caseId), {
      type: 'timestamp',
      caseId,
      captureContentHash: imprint,
      timestamp,
      tsaToken: token.toString('base64'),
      operatorId: 'op',
      operatorName: 'Test Operator',
      toolVersion: '0.1.0'
    })
  }

  /** Exports the Case and unpacks it. */
  const exported = async (): Promise<{ dir: string; entries: Map<string, Buffer> }> => {
    const outputPath = join(tempDir, 'evidence.zip')
    await generateReport(caseId, { ...OPTIONS, outputPath } as ExportOptions, captureLifecycle)
    const entries = readStoredZipEntries(outputPath)
    const dir = join(tempDir, 'package')
    for (const [name, data] of entries) {
      mkdirSync(dirname(join(dir, name)), { recursive: true })
      writeFileSync(join(dir, name), data)
    }
    return { dir, entries }
  }

  // Runs the blocks out of the shipped runbook rather than restating them, so a runbook
  // that cannot be executed as written (#578) fails here and not in front of a reader.
  const runBlock = (entries: Map<string, Buffer>, dir: string, marker: string, name = '') => {
    const runbook = entries.get('VERIFY.md')!.toString('utf-8')
    const blocks = extractRunbookBlocks(runbook).filter(({ code }) => code.includes(marker))
    expect(blocks, marker).toHaveLength(1)
    const [imprint, id] = name.split(' ')
    const code = blocks[0].code.replace('<contentHash>', imprint).replace('<token>', id)
    return spawnSync('sh', ['-c', code], { cwd: dir, encoding: 'utf-8' })
  }

  const certBlocks = (pem: Buffer) => pem.toString('utf-8').match(/BEGIN CERTIFICATE/g) ?? []

  it.skipIf(!HAS_OPENSSL)(
    'openssl verifies the exported DigiCert token with exactly the blocks VERIFY.md documents',
    async () => {
      // The fixture token stamps the digest in content-hash.txt, whose preimage
      // was never kept, so no bytes this test can ingest hash to it. Since the
      // packager encloses a token only where the imprint binds the exhibit
      // (#1108), the capture is recorded as holding exactly that digest — the
      // only way that commercial token reaches the package, which is what
      // this test needs to run the documented command against what shipped.
      const { capture } = await ingest(caseId, '<html><body>Packaged evidence</body></html>')
      const token = readFileSync(join(FIXTURES, 'digicert-token.der'))
      const imprint = readFileSync(join(FIXTURES, 'content-hash.txt'), 'utf-8').trim()
      updateCaptureHash(capture.id, imprint)
      // Two timestamp entries for one token: the intermediates file must still
      // carry each certificate once (#579).
      stamp(imprint, token, '2026-04-05T12:01:00.000Z')
      stamp(imprint, token, '2026-04-05T12:02:00.000Z')

      const { dir, entries } = await exported()
      expect(entries.has('tsa-root-freetsa.pem')).toBe(false)
      expect(certBlocks(entries.get('tsa-root.pem')!)).toHaveLength(1)
      const embedded = readFileSync(join(FIXTURES, 'embedded-chain.pem'))
      expect(certBlocks(entries.get('tsa-intermediates.pem')!)).toHaveLength(
        certBlocks(embedded).length
      )

      const checked = runBlock(entries, dir, 'TOKEN OK', `${imprint} ${capture.id}`)
      expect(checked.stdout, checked.stderr).toBe('TOKEN OK: DigiCert, tsa-root.pem\n')
      expect(checked.status).toBe(0)

      const roots = runBlock(entries, dir, 'subject and issuer must be identical')
      const [file, subject, issuer, fingerprint] = roots.stdout.trim().split('\n')
      expect(roots.status).toBe(0)
      expect(file).toBe('tsa-root.pem')
      expect(subject.replace(/^subject=/, '')).toBe(issuer.replace(/^issuer=/, ''))
      expect(fingerprint.split('=')[1]).toBe(DIGICERT.rootSha256)
    }
  )

  // The bytes behind this token were kept, so the whole package is genuine (#587).
  it.skipIf(!HAS_OPENSSL || !HAS_JQ)(
    'verify.sh passes a package whose only token is a genuine one of FreeTSA',
    async () => {
      const { capture } = await ingest(caseId, readFileSync(join(FIXTURES, 'freetsa-data.bin')))
      const token = readFileSync(join(FIXTURES, 'freetsa-token.der'))
      stamp(capture.hash, token, '2026-12-30T17:43:10.000Z')

      const { dir, entries } = await exported()
      expect(entries.has('tsa-root.pem')).toBe(false)
      expect(entries.get('tsa-root-freetsa.pem')!.toString('utf-8')).toBe(FREETSA.rootPem)
      const index = JSON.parse(entries.get('evidence.json')!.toString('utf-8'))
      expect(index.schemaVersion).toBe(3)
      expect(index.verificationMaterials).toMatchObject({
        tsaRootPath: null,
        tsaRootSha256: null,
        tsaRoots: [
          { service: 'FreeTSA', path: 'tsa-root-freetsa.pem', sha256: FREETSA.rootSha256 }
        ],
        tsaCaChainBundled: true
      })

      const { status, output } = runVerifyScript(dir)
      expect(status, output).toBe(0)
      expect(output).toContain(
        `timestamps/${capture.id}.tst: TSA signature verifies to tsa-root-freetsa.pem over ` +
          `imprint ${capture.hash} (FreeTSA)`
      )
      expect(output).toContain(`tsa-root-freetsa.pem: SHA-256 fingerprint ${FREETSA.rootSha256}`)
      const checked = runBlock(entries, dir, 'TOKEN OK', `${capture.hash} ${capture.id}`)
      expect(checked.stdout, checked.stderr).toBe('TOKEN OK: FreeTSA, tsa-root-freetsa.pem\n')
      expect(verifyEvidencePackage(dir)).toMatchObject({ pass: true })
    }
  )
})
