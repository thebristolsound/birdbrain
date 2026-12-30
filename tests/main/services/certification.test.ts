import { describe, it, expect, expectTypeOf, beforeEach, afterEach } from 'vitest'
import { mkdtempSync, rmSync, readFileSync, writeFileSync } from 'fs'
import { join } from 'path'
import { tmpdir } from 'os'
import { Readable } from 'stream'
import { createHash } from 'crypto'
import { initDatabase, closeDatabase, getDb } from '@main/services/db/core'
import { createCase, updateCase } from '@main/services/db/caseRepo'
import { createNote } from '@main/services/db/noteRepo'
import { getPublicKeyPem } from '@main/services/signingKey'
import { initStorage, ensureCaseDir } from '@main/services/storage'
import { appendManifestEntry, initManifest } from '@main/services/manifest'
import {
  ingestMhtmlCapture,
  createCaptureLifecycle,
  type CaptureLifecycle
} from '@main/services/captureLifecycle'
import { createSelectorLifecycle } from '@main/services/selectorLifecycle'
import { generateReport, pairCapturesWithTrustedTime } from '@main/services/export'
import {
  buildCertification,
  buildCertificationFields,
  type CertificationInput,
  type SigningKeyRange
} from '@main/services/certification'
import { resolveToolVersion } from '@main/services/toolVersion'
import { KEY_COMPARISON, VERIFY_STEPS } from '@main/services/verifyProcedure'
import type { EntrySignatureStatus } from '@main/services/reportHtml'
import { insertCapture, setCaptureTrustedTime } from '@main/services/db/captureRepo'
import { defaultCaptureStore } from '@main/services/captureStore'
import { canonicalStringify } from '@shared/verify'
import {
  TRUSTED_TIME_LABELS,
  TRUSTED_TIME_UNNAMED_TSA,
  TRUSTED_TIME_UNRECORDED_STAMPED_AT
} from '@shared/trustedTimeDisclosure'
import { initSettings, updateSettings } from '@main/services/settings'
import { initInstallationId, resetInstallationId } from '@main/services/installationId'
import { buildSyntheticToken } from '../../helpers/timestampFixtures'
import type { Capture, ExportOptions } from '@shared/types'
import type { EntryTimeLimit, TrustedTimeResult } from '@shared/verify'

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

async function ingest(caseId: string, payload: string, url: string, title: string) {
  const stream = Readable.from([Buffer.from(payload)])
  return ingestMhtmlCapture({
    caseId,
    url,
    title,
    timestamp: '2026-04-05T12:00:00.000Z',
    stream: stream as unknown as ReadableStream<Uint8Array>,
    textContent: payload,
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

// A pre-signing manifest entry: schemaVersion 1, with no `signature` key at all,
// which resolveEntrySignatures reports as 'unsigned-legacy'. Written as the
// genesis entry because a chain may go v1 -> v2 as the tool was upgraded but
// never back — verifyManifestChain rejects a v1 entry after a signed one as a
// schema downgrade, which is a different finding entirely.
async function seedLegacyGenesisCapture(caseId: string, caseDir: string) {
  const bytes = 'legacy bytes'
  const capture = insertCapture({
    caseId,
    url: 'https://legacy.example/page',
    title: 'Legacy Page',
    hash: createHash('sha256').update(bytes).digest('hex'),
    timestamp: '2026-04-05T11:00:00.000Z'
  })
  await defaultCaptureStore.writeMhtmlStream(
    caseId,
    capture.id,
    Readable.from([Buffer.from(bytes)]) as unknown as ReadableStream<Uint8Array>
  )

  const body = {
    type: 'capture',
    captureId: capture.id,
    caseId,
    url: 'https://legacy.example/page',
    timestamp: '2026-04-05T11:00:00.000Z',
    contentHash: capture.hash,
    sizeBytes: Buffer.byteLength(bytes),
    operatorId: 'op',
    operatorName: '',
    toolVersion: '0.0.1',
    index: 0,
    prevHash: '',
    schemaVersion: 1
  }
  writeFileSync(
    join(caseDir, 'manifest.jsonl'),
    JSON.stringify({
      ...body,
      entryHash: createHash('sha256').update(canonicalStringify(body)).digest('hex')
    }) + '\n'
  )

  return capture
}

// A capture the DB holds and the chain never recorded, which
// resolveEntrySignatures reports as 'no-entry'. Bytes are written so the export
// can package it; only the manifest entry is missing.
async function seedUnchainedCapture(caseId: string) {
  const bytes = 'unchained bytes'
  const capture = insertCapture({
    caseId,
    url: 'https://unchained.example/page',
    title: 'Unchained Page',
    hash: createHash('sha256').update(bytes).digest('hex'),
    timestamp: '2026-04-05T11:30:00.000Z'
  })
  await defaultCaptureStore.writeMhtmlStream(
    caseId,
    capture.id,
    Readable.from([Buffer.from(bytes)]) as unknown as ReadableStream<Uint8Array>
  )
  return capture
}

// The per-exhibit 'Entry signature' rail labels report.html prints, which the
// certification's summary counts must reconcile against.
const REPORT_SIGNATURE_LABELS = {
  signed: 'Present',
  'unsigned-legacy': 'Absent',
  'no-entry': 'No Manifest Entry found'
} as const

function countReportSignatureRows(report: string, status: keyof typeof REPORT_SIGNATURE_LABELS) {
  const label = REPORT_SIGNATURE_LABELS[status]
  const pattern = new RegExp(
    `Entry signature[\\s\\S]{0,200}?<span class="strong">${label.replace(
      /[.*+?^${}()|[\]\\]/g,
      '\\$&'
    )}</span>`,
    'g'
  )
  return report.match(pattern)?.length ?? 0
}

// The template wraps its sentences over lines, so a test on a whole sentence
// reads the document with every run of whitespace as one space.
const collapse = (html: string): string => html.replace(/\s+/g, ' ')

// The Entry signatures section alone, so a negative assertion is not satisfied
// or tripped by wording elsewhere in the certificate.
function entrySignatureSection(cert: string) {
  const start = cert.indexOf('Entry signatures</h2>')
  const end = cert.indexOf('Operator</h2>', start)
  expect(start).toBeGreaterThan(-1)
  expect(end).toBeGreaterThan(start)
  return cert.slice(start, end)
}

// The package-level fields a direct buildCertification call must supply since
// #399; the trusted-time tests using this spread do not read any of them.
const DIRECT_INPUT_EXTRAS = {
  isDemo: false,
  manifestHead: null,
  signingKeyFingerprint: 'f'.repeat(64),
  contents: { captureCount: 1, screenshotCount: 0, noteCount: 0 },
  exhibitCitationByCaptureId: new Map<string, string>()
}

const ZIP_OPTIONS: ExportOptions = {
  format: 'zip',
  include: {
    captures: true,
    screenshots: false,
    auditTrail: true,
    notes: false,
    annotations: 'none'
  },
  exportClass: 'evidence',
  outputPath: ''
}

describe('certification', () => {
  let tempDir: string
  let caseId: string
  let captureLifecycle: CaptureLifecycle

  beforeEach(async () => {
    tempDir = mkdtempSync(join(tmpdir(), 'bb-cert-'))
    initStorage(join(tempDir, 'captures'))
    await initDatabase(':memory:')
    resetInstallationId()
    initInstallationId(tempDir)
    initSettings(tempDir)
    updateSettings({
      operatorName: 'Alex Smith',
      operatorRole: 'Researcher',
      operatorOrganization: 'Independent Research Group',
      tsaUrl: 'https://tsa.example/timestamp'
    })

    const c = createCase({ name: 'Cert Case', description: 'Certification test case' })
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

  async function exportZip(overrides: Partial<ExportOptions> = {}): Promise<Map<string, Buffer>> {
    const outputPath = join(tempDir, 'evidence.zip')
    await generateReport(caseId, { ...ZIP_OPTIONS, ...overrides, outputPath }, captureLifecycle)
    return readStoredZipEntries(outputPath)
  }

  // Stands in for the timestamp worker's tick. verify() computes its result first
  // and appends the token afterwards, so the HashVerification carries the state
  // before the append and the manifest snapshot generateReport takes later carries
  // the state after it — the two disagreeing reads any artifact could pick from.
  function stampAfterVerify(contentHash: string, token: Buffer): CaptureLifecycle {
    return {
      ...captureLifecycle,
      verify: async (captureId: string) => {
        const result = await captureLifecycle.verify(captureId)
        appendManifestEntry(join(tempDir, 'captures', caseId), {
          type: 'timestamp',
          caseId,
          captureContentHash: contentHash,
          timestamp: '2026-04-05T12:01:00.000Z',
          tsaToken: token.toString('base64'),
          operatorId: 'op',
          operatorName: 'Alex Smith',
          toolVersion: '0.1.0'
        })
        return result
      }
    }
  }

  it('emits certification.html in the ZIP and lists it in evidence.json artifacts', async () => {
    await ingest(caseId, '<html><body>One</body></html>', 'https://example.com/a', 'Page A')
    const entries = await exportZip()

    expect(entries.has('certification.html')).toBe(true)

    const cert = entries.get('certification.html')!
    const evidence = JSON.parse(entries.get('evidence.json')!.toString('utf-8')) as {
      artifacts: Array<{ path: string; sha256: string }>
    }
    const artifact = evidence.artifacts.find((a) => a.path === 'certification.html')
    expect(artifact).toBeDefined()
    expect(artifact!.sha256).toBe(createHash('sha256').update(cert).digest('hex'))
  })

  it('holds no nowrap rule for the exhibit tag, which only the report prints', async () => {
    await ingest(caseId, '<html><body>One</body></html>', 'https://example.com/a', 'Page A')
    const cert = (await exportZip()).get('certification.html')!.toString('utf-8')
    expect(cert).toMatch(/\.exhibit-tag\s*\{/)
    expect(cert).not.toMatch(/\.exhibit-tag\s*\{[^}]*white-space:\s*nowrap/)
  })

  it('populates certifier fields, tool name/version, hash algorithm, and TSA url', async () => {
    await ingest(caseId, '<html><body>One</body></html>', 'https://example.com/a', 'Page A')
    const entries = await exportZip()
    const html = entries.get('certification.html')!.toString('utf-8')

    expect(html).toContain('Alex Smith')
    expect(html).toContain('Researcher')
    expect(html).toContain('Independent Research Group')
    expect(html).toContain('Birdbrain')
    expect(html).toContain('SHA-256')
    expect(html).toContain('https://tsa.example/timestamp')
    expect(html).toContain('Installation identifier')
  })

  it('carries no legal placeholder, rule citation or signature line (#848)', async () => {
    await ingest(caseId, '<html><body>One</body></html>', 'https://example.com/a', 'Page A')
    const entries = await exportZip()
    const html = entries.get('certification.html')!.toString('utf-8')

    expect(html).not.toContain('TO BE SUPPLIED BY COUNSEL')
    expect(html).not.toContain('LAWYER-TBD')
    expect(html).not.toContain('FRE 902')
    expect(html).not.toContain('Certificate of authenticity')
    expect(html).not.toContain('sig-grid')
    expect(html).toContain('not a legal declaration')
  })

  it('includes the F6 self-asserted identity statement', async () => {
    await ingest(caseId, '<html><body>One</body></html>', 'https://example.com/a', 'Page A')
    const entries = await exportZip()
    const html = entries.get('certification.html')!.toString('utf-8')

    expect(html).toMatch(/self-asserted/i)
    expect(html).toMatch(/not[\s\S]*cryptographically[\s\S]*authenticated/i)
  })

  it('asserts RFC 3161 trusted time only for the stamped capture in a mixed case', async () => {
    const { capture: stamped } = await ingest(
      caseId,
      '<html><body>Stamped</body></html>',
      'https://example.com/stamped',
      'Stamped Page'
    )
    await ingest(
      caseId,
      '<html><body>Pending</body></html>',
      'https://example.com/pending',
      'Pending Page'
    )

    // Stamp only the first capture with a synthetic token whose messageImprint
    // matches its content hash, so trusted-time resolution yields rfc3161.
    const token = buildSyntheticToken({
      contentHash: stamped.hash,
      genTime: new Date('2026-04-05T12:01:00.000Z'),
      tsaDnsName: 'tsa.example.com'
    })
    appendManifestEntry(join(tempDir, 'captures', caseId), {
      type: 'timestamp',
      caseId,
      captureContentHash: stamped.hash,
      timestamp: '2026-04-05T12:01:00.000Z',
      tsaToken: token.toString('base64'),
      operatorId: 'op',
      operatorName: 'Alex Smith',
      toolVersion: '0.1.0'
    })

    const entries = await exportZip()
    const html = entries.get('certification.html')!.toString('utf-8')

    // No global "all captures trusted-timed" claim when an unstamped capture exists.
    expect(html).not.toMatch(/All \d+ exhibits? in this export carry an/i)
    // Honest scoped assertion + explicit no-trusted-time statement.
    expect(html).toMatch(/asserted\s+<strong>only<\/strong>/i)
    // Whitespace-tolerant: the sentence wraps across source lines inside the
    // template literal, so the emitted HTML carries newlines mid-phrase.
    expect(html).toMatch(/no\s+trusted\s+timestamp\s+is\s+asserted/i)

    // The stamped page appears in the timestamped table; the pending page does not.
    expect(html).toContain('Timestamped exhibits')
    expect(html).toContain('https://example.com/stamped')
    expect(html).toContain('Exhibits without trusted time')
    expect(html).toContain('https://example.com/pending')
  })

  // #492: unchecking Audit Trail skips verification, so data.verifications is
  // empty and the per-capture rows fall through. They must fall through to the
  // manifest snapshot — the same source the preflight counts printed in the same
  // document come from — not to the rebuildable captures.trustedTimeStatus
  // mirror, which can disagree with the tokens actually retained.
  it('resolves per-capture trusted time from the manifest, not the mirror, without an audit trail', async () => {
    const { capture } = await ingest(
      caseId,
      '<html><body>Stamped</body></html>',
      'https://example.com/stamped',
      'Stamped Page'
    )

    // Manifest says rfc3161; the mirror disagrees and says none.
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
      operatorName: 'Alex Smith',
      toolVersion: '0.1.0'
    })
    setCaptureTrustedTime(capture.id, 'none')

    const entries = await exportZip({
      include: { ...ZIP_OPTIONS.include, auditTrail: false }
    })
    const html = entries.get('certification.html')!.toString('utf-8')

    expect(html).toContain('Timestamped exhibits')
    expect(html).toContain('https://example.com/stamped')
    // The mirror's verdict must not surface anywhere in the document.
    expect(html).not.toContain('Exhibits without trusted time')
    expect(html).not.toContain('Local clock only')

    // #492's second consequence: a manifest-sourced stamped row must still name
    // the authority and the time it asserted. Those were parsed out of the token
    // during resolution, so a row that prints the generic placeholder instead is
    // discarding evidence the package already holds.
    expect(html).toContain('tsa.example.com')
    expect(html).toContain('2026-04-05T12:01:00Z')
    expect(html).not.toContain(TRUSTED_TIME_UNNAMED_TSA)
  })

  // #492: the summary counts and the rows beneath them are one resolution taken
  // from the manifest snapshot the package is built from — the same snapshot that
  // becomes the bundled manifest.jsonl. What this pins is that both read that
  // snapshot and nothing earlier. Run against 31b1c43 the document rendered "No
  // trusted timestamps are asserted for any of the 1 capture in this export (1
  // pending, 0 none)" above a "Token pending" row: internally consistent, but an
  // under-claim, because the packaged manifest already carried the token and the
  // rows were still reading the verification computed before it arrived.
  it('asserts the token the packaged manifest carries when it lands mid-export', async () => {
    const { capture } = await ingest(
      caseId,
      '<html><body>Raced</body></html>',
      'https://example.com/raced',
      'Raced Page'
    )

    const token = buildSyntheticToken({
      contentHash: capture.hash,
      genTime: new Date('2026-04-05T12:01:00.000Z'),
      tsaDnsName: 'tsa.example.com'
    })

    const outputPath = join(tempDir, 'raced.zip')
    await generateReport(
      caseId,
      { ...ZIP_OPTIONS, outputPath },
      stampAfterVerify(capture.hash, token)
    )
    const html = readStoredZipEntries(outputPath).get('certification.html')!.toString('utf-8')

    expect(html).toMatch(/All 1 exhibit in this export carry an/i)
    expect(html).toContain('Timestamped exhibits')
    expect(html).toContain('tsa.example.com')
    expect(html).not.toContain('Exhibits without trusted time')
    expect(html).not.toMatch(/remaining exhibit/i)
  })

  // #492/#498: the three artifacts are read side by side out of one zip, and the
  // package verifier re-derives the axis from the bundled manifest.jsonl — which
  // is that same snapshot (src/shared/verify/evidencePackage.ts:191). So an
  // artifact that prefers HashVerification.trustedTime, a live manifest read taken
  // at verify time, contradicts both the other two and the manifest it ships
  // beside. This interleaving separates the two reads: the verification predates
  // the token, the snapshot follows it.
  it('ships one trusted-time answer across certification, report and evidence.json', async () => {
    const { capture } = await ingest(
      caseId,
      '<html><body>Raced</body></html>',
      'https://example.com/raced',
      'Raced Page'
    )

    const token = buildSyntheticToken({
      contentHash: capture.hash,
      genTime: new Date('2026-04-05T12:01:00.000Z'),
      tsaDnsName: 'tsa.example.com'
    })

    const outputPath = join(tempDir, 'agree.zip')
    await generateReport(
      caseId,
      { ...ZIP_OPTIONS, outputPath },
      stampAfterVerify(capture.hash, token)
    )
    const entries = readStoredZipEntries(outputPath)
    const cert = entries.get('certification.html')!.toString('utf-8')
    const report = entries.get('report.html')!.toString('utf-8')
    const evidence = JSON.parse(entries.get('evidence.json')!.toString('utf-8')) as {
      captures: Array<{ id: string; trustedTime: string; tsaName?: string; stampedAt?: string }>
    }

    expect(cert).toMatch(/All 1 exhibit in this export carry an/i)
    expect(cert).toContain('tsa.example.com')
    expect(cert).not.toContain('Local clock — no RFC 3161 token')

    // The scope section prints the label in every report, so read the exhibit's sheet.
    const [, sheet] = report.match(/<section class="sheet exhibit">([\s\S]*?)<\/section>/)!
    expect(sheet).toContain('RFC 3161 token retained')
    expect(report).not.toContain('Local clock — no RFC 3161 token')

    expect(evidence.captures).toHaveLength(1)
    expect(evidence.captures[0]).toMatchObject({
      id: capture.id,
      trustedTime: 'rfc3161',
      tsaName: 'tsa.example.com',
      stampedAt: '2026-04-05T12:01:00.000Z'
    })
  })

  it('lets the manifest override a mirror that overclaims trusted time', async () => {
    const { capture } = await ingest(
      caseId,
      '<html><body>Unstamped</body></html>',
      'https://example.com/unstamped',
      'Unstamped Page'
    )
    setCaptureTrustedTime(capture.id, 'rfc3161')

    // No timestamp entry was appended, so the manifest snapshot resolves 'pending': a
    // capture entry of schema version 2 or later with no matching token.
    const entries = await exportZip({
      include: { ...ZIP_OPTIONS.include, auditTrail: false }
    })
    const html = entries.get('certification.html')!.toString('utf-8')

    expect(html).toContain('Exhibits without trusted time')
    expect(html).toContain(TRUSTED_TIME_LABELS.pending)
    expect(html).not.toContain('Timestamped exhibits')
    expect(html).not.toContain(TRUSTED_TIME_LABELS.none)
    expect(html).not.toMatch(/All \d+ exhibits? in this export carry an/i)
  })

  // The summary sentence is folded out of the rows it introduces, so the
  // document has no second count to contradict them with (#492).
  it('counts the trusted-time summary from the rows it prints', async () => {
    const { capture: stamped } = await ingest(
      caseId,
      '<html><body>Stamped</body></html>',
      'https://example.com/stamped',
      'Stamped Page'
    )
    const { capture: pending } = await ingest(
      caseId,
      '<html><body>Pending</body></html>',
      'https://example.com/pending',
      'Pending Page'
    )

    const html = buildCertification(
      {
        caseName: 'Cert Case',
        ...DIRECT_INPUT_EXTRAS,
        exportTimestamp: '2026-04-05T13:00:00.000Z',
        installationId: 'install-1',
        operatorName: 'Alex Smith',
        operatorRole: 'Researcher',
        operatorOrganization: 'Independent Research Group',
        tsaUrl: 'https://tsa.example/timestamp',
        captures: [
          {
            capture: stamped,
            trustedTime: {
              trustedTime: 'rfc3161',
              tsaName: 'tsa.example.com',
              stampedAt: '2026-04-05T12:01:00.000Z'
            }
          },
          { capture: pending, trustedTime: { trustedTime: 'pending' } }
        ],
        entrySignatureByCaptureId: new Map<string, EntrySignatureStatus>([
          [stamped.id, 'signed'],
          [pending.id, 'signed']
        ])
      },
      resolveToolVersion()
    )

    expect(html).toMatch(/only<\/strong>\s+for\s+the\s+1\s+exhibit/i)
    expect(html).toMatch(
      /1\s+remaining\s+exhibit,\s+<strong>no\s+trusted\s+timestamp\s+is\s+asserted<\/strong>/
    )
    expect(html).not.toContain('eligible')
    expect(html).toContain('tsa.example.com')
    expect(html).toContain('2026-04-05T12:01:00Z')
  })

  // #1169. An operator who declined trusted timestamping still has a configured
  // authority, so every packaged document that names it must say that timestamping
  // was switched off when the package was generated.
  describe('an installation that declined trusted timestamping', () => {
    it('names the configured authority and says timestamping was switched off', async () => {
      await ingest(
        caseId,
        '<html><body>Declined</body></html>',
        'https://example.com/declined',
        'Declined Page'
      )
      updateSettings({ tsaEnabled: false })

      const entries = await exportZip()
      const certification = entries.get('certification.html')!.toString('utf-8')
      const report = entries.get('report.html')!.toString('utf-8')

      for (const html of [certification, report]) {
        expect(html).toContain('Time-stamping authority (configured)')
        expect(html).toContain(
          'Trusted timestamping was switched off for this installation when this was generated'
        )
        // The endpoint stays on the page (#1169 round-2 review): the same document
        // tells a reader to obtain a trust anchor from the authority that issued
        // the retained tokens, so a cover that denied one was configured made the
        // document contradict itself.
        expect(html).toContain('https://tsa.example/timestamp')
        expect(html).not.toContain('None — trusted timestamping is switched off')
      }
    })

    it('still names the authority when timestamping is left on', async () => {
      await ingest(
        caseId,
        '<html><body>Enabled</body></html>',
        'https://example.com/enabled',
        'Enabled Page'
      )

      const entries = await exportZip()
      const certification = entries.get('certification.html')!.toString('utf-8')
      const report = entries.get('report.html')!.toString('utf-8')

      for (const html of [certification, report]) {
        expect(html).toContain('https://tsa.example/timestamp')
        expect(html).not.toContain('switched off for this installation')
      }
    })

    it('does not tell a reader that a timestamp was requested for an unstamped exhibit', async () => {
      // The manifest records tokens, not requests. With timestamping declined no
      // request was made at all, so prose asserting one is simply false — and it
      // was already unsupported before the opt-out existed.
      await ingest(
        caseId,
        '<html><body>Unstamped</body></html>',
        'https://example.com/unstamped',
        'Unstamped Page'
      )
      updateSettings({ tsaEnabled: false })

      const report = (await exportZip()).get('report.html')!.toString('utf-8')

      expect(report).toContain("No RFC 3161 token attesting this exhibit's Content Hash")
      expect(report).not.toMatch(/timestamp was requested but/i)
    })

    // The fix round's finding: the detail sentences were reworded but the axis
    // LABELS were not, so the certification told a court each exhibit's token was
    // "pending" from an authority the same document, two fields above, reports as
    // switched off. Every packaged document is checked, because the label is
    // shared and a divergence between two of them is the defect.
    it('never calls an exhibit pending in any packaged document', async () => {
      await ingest(
        caseId,
        '<html><body>Declined</body></html>',
        'https://example.com/declined-pending',
        'Declined Page'
      )
      updateSettings({ tsaEnabled: false })

      const entries = await exportZip()
      const certification = entries.get('certification.html')!.toString('utf-8')
      const report = entries.get('report.html')!.toString('utf-8')

      for (const html of [certification, report]) {
        expect(html).toContain('Local clock — no RFC 3161 token')
        expect(html).not.toMatch(/token pending/i)
        expect(html).not.toMatch(/\d+ pending,/i)
      }
    })

    // The configured-authority field carries the endpoint and a note under it, so
    // the monospace run that exists to make an endpoint transcribable must cover
    // the endpoint and not the note. report.html sets the same pair the same way.
    it('sets the switched-off note as prose, not as a monospaced endpoint', async () => {
      await ingest(
        caseId,
        '<html><body>Declined</body></html>',
        'https://example.com/declined-mono',
        'Declined Page'
      )
      updateSettings({ tsaEnabled: false })

      const certification = (await exportZip()).get('certification.html')!.toString('utf-8')

      expect(certification).toContain(
        '<span class="mono break">https://tsa.example/timestamp</span><br>Trusted timestamping was switched off for this installation when this was generated'
      )
      expect(certification).not.toContain(
        '<span class="mono break">Trusted timestamping was switched off'
      )
    })
  })

  // #611. The signature axis gets the #492 treatment the trusted-time axis has:
  // one map in, summary folded out of the same rows report.html states per
  // exhibit. A package cannot then say "all signed" over a report that names a
  // legacy entry.
  describe('entry signature counts (#611)', () => {
    it('counts signed, legacy and unchained captures and reconciles them with report.html', async () => {
      const caseDir = join(tempDir, 'captures', caseId)
      await seedLegacyGenesisCapture(caseId, caseDir)
      await ingest(
        caseId,
        '<html><body>Signed</body></html>',
        'https://example.com/signed',
        'Signed'
      )
      await seedUnchainedCapture(caseId)

      const entries = await exportZip()
      const cert = entries.get('certification.html')!.toString('utf-8')
      const report = entries.get('report.html')!.toString('utf-8')

      expect(cert).toContain('Entry signatures')
      expect(cert).toMatch(
        /A\s+signature\s+is\s+present\s+on\s+the\s+manifest\s+entry\s+for\s+1\s+of\s+the\s+3/
      )
      expect(cert).toMatch(
        /remaining\s+2\s+exhibits\s+\(1\s+with\s+an\s+unsigned\s+entry,\s+1\s+with\s+no\s+manifest\s+entry\)/
      )
      expect(cert).toMatch(/no\s+entry\s+signature\s+is\s+asserted/i)

      // AC3: the summary is the per-exhibit disclosure, counted. A second
      // aggregation path would be free to disagree with these rows.
      expect(countReportSignatureRows(report, 'signed')).toBe(1)
      expect(countReportSignatureRows(report, 'unsigned-legacy')).toBe(1)
      expect(countReportSignatureRows(report, 'no-entry')).toBe(1)
    })

    // Every coverage claim this section once made (chain linkage, the export
    // entry's packageHash, "and by nothing else") was false for some capture
    // class, so the section states counts and no claim about what covers the rest.
    it('makes no coverage claim for any unsigned class', async () => {
      const caseDir = join(tempDir, 'captures', caseId)
      await seedLegacyGenesisCapture(caseId, caseDir)
      await ingest(
        caseId,
        '<html><body>Signed</body></html>',
        'https://example.com/signed',
        'Signed'
      )
      await seedUnchainedCapture(caseId)

      const entries = await exportZip()
      const section = entrySignatureSection(entries.get('certification.html')!.toString('utf-8'))

      expect(section).not.toMatch(/chain\s+linkage/)
      expect(section).not.toMatch(/covered\s+by/)
      expect(section).not.toMatch(/nothing\s+else/)
      expect(section).not.toMatch(/packageHash|export-entry\.json/)
    })

    // AC4: absence of legacy entries is unremarkable, so it is stated as an
    // all-clear rather than as a row of zeroes a reader has to interpret.
    it('states an all-clear with no zero counts when every entry is signed', async () => {
      await ingest(caseId, '<html><body>One</body></html>', 'https://example.com/1', 'One')
      await ingest(caseId, '<html><body>Two</body></html>', 'https://example.com/2', 'Two')

      const entries = await exportZip()
      const cert = entries.get('certification.html')!.toString('utf-8')

      expect(cert).toMatch(
        /present\s+on\s+the\s+manifest\s+entry\s+for\s+every\s+exhibit\s+in\s+this\s+export\s+\(2\s+of\s+2\)/
      )
      expect(cert).not.toMatch(/no\s+entry\s+signature\s+is\s+asserted/i)
      expect(cert).not.toMatch(/with\s+an\s+unsigned\s+entry/)
      expect(cert).not.toMatch(/with\s+no\s+manifest\s+entry/)
      expect(
        countReportSignatureRows(entries.get('report.html')!.toString('utf-8'), 'signed')
      ).toBe(2)
    })

    // resolveEntrySignatures reports 'signed' for any string in `signature`, so
    // the all-clear can assert presence and must not assert that it verifies, or
    // against which key: an entry inherited across an import verifies against the
    // key in the import entry, not the enclosed signing-public-key.pem.
    it('asserts signature presence and not verifiability when every entry is signed', async () => {
      await ingest(caseId, '<html><body>One</body></html>', 'https://example.com/1', 'One')

      const entries = await exportZip()
      const section = entrySignatureSection(entries.get('certification.html')!.toString('utf-8'))

      expect(section).toMatch(/A\s+signature\s+is\s+present/)
      // The file name of the runbook is the only word with that root it may hold.
      expect(section).not.toMatch(/verif(?!y\.md)/i)
      expect(section).toContain(
        'This document counts signatures; it does not check them. VERIFY.md step 2 does.'
      )
      expect(section).not.toMatch(/public\s+key|signing-public-key\.pem/)
    })

    it('makes no signature claim at all when the chain holds only a legacy entry', async () => {
      await seedLegacyGenesisCapture(caseId, join(tempDir, 'captures', caseId))

      const entries = await exportZip()
      const cert = entries.get('certification.html')!.toString('utf-8')

      expect(cert).toMatch(
        /No\s+entry\s+signature\s+is\s+asserted<\/strong>\s+for\s+any\s+of\s+the\s+1\s+exhibit\s+in\s+this\s+export\s+\(1\s+with\s+an\s+unsigned\s+entry,\s+0\s+with\s+no\s+manifest\s+entry\)/
      )
      expect(cert).not.toMatch(/signature\s+is\s+present/)
    })

    // AC4 at the other edge: with no captures the none-signed branch would
    // print a bolded negative finding, a row of zeroes and a coverage claim
    // about the empty set.
    it('prints no finding at all for an export containing no captures', () => {
      const html = buildCertification(
        {
          caseName: 'Cert Case',
          ...DIRECT_INPUT_EXTRAS,
          contents: { captureCount: 0, screenshotCount: 0, noteCount: 0 },
          exportTimestamp: '2026-04-05T13:00:00.000Z',
          installationId: 'install-1',
          operatorName: 'Det. Smith',
          operatorRole: 'Detective',
          operatorOrganization: 'Metro PD',
          tsaUrl: 'https://tsa.example/timestamp',
          captures: [],
          entrySignatureByCaptureId: new Map<string, EntrySignatureStatus>()
        },
        resolveToolVersion()
      )

      expect(html).toMatch(/This\s+export\s+contains\s+no\s+exhibits/)
      expect(html).not.toMatch(/No\s+entry\s+signature\s+is\s+asserted/)
      expect(html).not.toMatch(/written\s+before\s+per-entry\s+signing/)
      expect(html).not.toMatch(/manifest\s+chain\s+linkage/)
    })

    // AC5. resolveEntrySignatures backfills a capture with no entry of its own
    // from the entry under its chain name, else with 'no-entry', so a missing
    // key is a broken invariant, not a legacy capture. Defaulting one
    // would understate the unsigned share silently — the #1110 failure on the
    // trusted-time axis. Refusing is loud.
    it('refuses to certify a capture the signature resolution never saw', async () => {
      const { capture } = await ingest(
        caseId,
        '<html><body>One</body></html>',
        'https://example.com/1',
        'One'
      )

      expect(() =>
        buildCertification(
          {
            caseName: 'Cert Case',
            ...DIRECT_INPUT_EXTRAS,
            exportTimestamp: '2026-04-05T13:00:00.000Z',
            installationId: 'install-1',
            operatorName: 'Det. Smith',
            operatorRole: 'Detective',
            operatorOrganization: 'Metro PD',
            tsaUrl: 'https://tsa.example/timestamp',
            captures: [{ capture, trustedTime: { trustedTime: 'none' } }],
            entrySignatureByCaptureId: new Map<string, EntrySignatureStatus>()
          },
          resolveToolVersion()
        )
      ).toThrow(new RegExp(`no entry signature resolved for capture ${capture.id}`))
    })
  })

  describe('extended certification (#399)', () => {
    async function exportCert(overrides: Partial<ExportOptions> = {}): Promise<string> {
      const entries = await exportZip(overrides)
      return entries.get('certification.html')!.toString('utf-8')
    }

    it('renders case number, contents, manifest head and the signing key fingerprint', async () => {
      updateCase({ id: caseId, caseNumber: 'CPS 2026/114' })
      await ingest(caseId, '<html><body>One</body></html>', 'https://example.com/1', 'One')
      createNote({ caseId, title: 'N', body: 'note body' })

      const cert = await exportCert({
        include: {
          captures: true,
          screenshots: false,
          auditTrail: true,
          notes: true,
          annotations: 'none'
        },
        purposeOrAuthority: 'Disclosure under CPS request 2026/114'
      })

      expect(cert).toContain('Case number (self-asserted)')
      expect(cert).toContain('CPS 2026/114')
      expect(cert).toContain('1 capture, 0 screenshots, 1 operator note')
      // The head cited is the same single snapshot the package was built from.
      expect(cert).toMatch(/Manifest head at export[\s\S]*?entry #\d+ · [0-9a-f]{64}/)
      expect(cert).toContain('Signing key (SHA-256 of signing-public-key.pem)')
      expect(cert).toContain(
        createHash('sha256').update(Buffer.from(getPublicKeyPem(), 'utf-8')).digest('hex')
      )
      expect(cert).toContain('Purpose or authority (self-asserted)')
      expect(cert).toContain('Disclosure under CPS request 2026/114')
    })

    it("renders 'not stated' for an absent case number and purpose", async () => {
      await ingest(caseId, '<html><body>One</body></html>', 'https://example.com/1', 'One')

      const cert = await exportCert()

      // Two 'not stated' cells beyond the existing role/organization ones —
      // absent values are stated as absent, never rendered as empty cells.
      expect(cert).toMatch(
        /Case number \(self-asserted\)<\/div>\s*<div class="field-value">not stated/
      )
      expect(cert).toMatch(
        /Purpose or authority \(self-asserted\)<\/div>\s*<div class="field-value">not stated/
      )
    })

    it('states the demonstration case prominently, and only for a demo case', async () => {
      getDb().prepare('UPDATE cases SET is_demo = 1 WHERE id = ?').run(caseId)
      await ingest(caseId, '<html><body>Demo</body></html>', 'https://example.com/d', 'Demo')

      const demoCert = await exportCert()
      expect(demoCert).toContain('Demonstration case')
      expect(collapse(demoCert)).toContain(
        'This case is the demonstration case seeded by Birdbrain. The captures it was seeded ' +
          'with are <strong>fixture data</strong> supplied with the tool, not evidence. This ' +
          'export must not be presented as collected evidence.'
      )
      expect(demoCert).toContain('must not be presented as collected evidence')

      getDb().prepare('UPDATE cases SET is_demo = 0 WHERE id = ?').run(caseId)
      const plainCert = await exportCert()
      expect(plainCert).not.toContain('Demonstration case')
      expect(plainCert).not.toContain('fixture data')
    })

    it('uses Operator vocabulary only — never Examiner, never analyst', async () => {
      await ingest(caseId, '<html><body>One</body></html>', 'https://example.com/1', 'One')

      const cert = await exportCert({
        include: {
          captures: true,
          screenshots: false,
          auditTrail: true,
          notes: true,
          annotations: 'none'
        }
      })

      expect(cert).not.toMatch(/examiner/i)
      expect(cert).not.toMatch(/analyst/i)
      expect(cert).not.toMatch(/investigator/i)
    })

    // #1015, through the export: the contents count and the row's citation come
    // from the Case's own records, not from the literal input the KAT supplies.
    it('counts a Duplicate apart and cites the Exhibit it copies', async () => {
      const { capture: source } = await ingest(
        caseId,
        '<html><body>One</body></html>',
        'https://example.com/1',
        'One'
      )
      const result = await captureLifecycle.duplicate(source.id)
      if (result.status !== 'duplicated') throw new Error('expected a duplicate')

      const cert = await exportCert()

      expect(cert).toContain('1 capture, 1 duplicate, 0 screenshots, 0 operator notes')
      // The source is the Case's first Exhibit.
      expect(cert).toContain('<td>Duplicate of Exhibit 1</td>')
      expect(cert).toContain('observed nothing themselves')
    })

    it('cites the source of a Duplicate that a selection export leaves out', async () => {
      const { capture: source } = await ingest(
        caseId,
        '<html><body>One</body></html>',
        'https://example.com/1',
        'One'
      )
      const result = await captureLifecycle.duplicate(source.id)
      if (result.status !== 'duplicated') throw new Error('expected a duplicate')

      const cert = await exportCert({ captureIds: [result.capture.id] })

      expect(cert).toContain('0 captures, 1 duplicate, 0 screenshots')
      expect(cert).toContain('<td>Duplicate of Exhibit 1</td>')
      expect(cert).toContain('Every exhibit in this export is a Duplicate')
    })

    it('counts excluded notes as zero in the contents summary', async () => {
      await ingest(caseId, '<html><body>One</body></html>', 'https://example.com/1', 'One')
      createNote({ caseId, title: 'N', body: 'excluded from this export' })

      const cert = await exportCert()

      // ZIP_OPTIONS has notes off: the summary states the exclusion plainly.
      expect(cert).toContain('1 capture, 0 screenshots, 0 operator notes')
    })
  })

  // #1657: a chain that continues an imported one was signed by more than one
  // key, and the certification names the key for each run of entries.
  describe('signing key per run of entries', () => {
    const certify = (signingKeyRanges?: SigningKeyRange[]): string =>
      buildCertification(
        {
          caseName: 'Cert Case',
          ...DIRECT_INPUT_EXTRAS,
          contents: { captureCount: 0, screenshotCount: 0, noteCount: 0 },
          ...(signingKeyRanges ? { signingKeyRanges } : {}),
          exportTimestamp: '2026-04-05T13:00:00.000Z',
          installationId: 'install-1',
          operatorName: 'Det. Smith',
          operatorRole: 'Detective',
          operatorOrganization: 'Metro PD',
          tsaUrl: 'https://tsa.example/timestamp',
          captures: [],
          entrySignatureByCaptureId: new Map<string, EntrySignatureStatus>()
        },
        '1.0.0'
      )
    const field = (label: string, fingerprint: string): string =>
      `<div class="field wide"><div class="field-label">${label}</div>\n` +
      `      <div class="field-value"><span class="mono break">${fingerprint}</span></div></div>`

    it('keeps the single key field, byte for byte, for a chain one key signed', () => {
      const single = certify([
        { fromIndex: 0, toIndex: 4, fingerprint: 'f'.repeat(64), carriedByImportAt: null }
      ])
      expect(single).toBe(certify())
      expect(single).toContain(
        `</div></div>\n    ${field('Signing key (SHA-256 of signing-public-key.pem)', 'f'.repeat(64))}\n  </div>`
      )
    })

    it('names the key for each run of a twice-imported chain', () => {
      const cert = certify([
        { fromIndex: 0, toIndex: 2, fingerprint: 'a'.repeat(64), carriedByImportAt: 3 },
        { fromIndex: 3, toIndex: 3, fingerprint: 'b'.repeat(64), carriedByImportAt: 4 },
        { fromIndex: 4, toIndex: 6, fingerprint: 'f'.repeat(64), carriedByImportAt: null }
      ])
      expect(cert).toContain(
        field(
          'Signing key for entries #0 to #2 (SHA-256 of the key import entry #3 carries)',
          'a'.repeat(64)
        )
      )
      expect(cert).toContain(
        field(
          'Signing key for entry #3 (SHA-256 of the key import entry #4 carries)',
          'b'.repeat(64)
        )
      )
      expect(cert).toContain(
        field(
          'Signing key for entries #4 to #6 (SHA-256 of signing-public-key.pem)',
          'f'.repeat(64)
        )
      )
      expect(cert).not.toContain('Signing key (SHA-256 of signing-public-key.pem)')
    })
  })
})

describe('certification from a literal input', () => {
  const capture = (id: string, title: string, url: string): Capture => ({
    id,
    caseId: 'case-kat',
    url,
    title,
    hash: id.slice(-1).repeat(64),
    timestamp: '2026-04-05T12:00:00.000Z',
    createdAt: '2026-04-05T12:00:00.000Z',
    format: 'mhtml',
    method: 'extension'
  })
  const stamped = capture('cap-kat-a', 'Stamped <Page> & "co"', 'https://example.com/a?x=1&y=2')
  const anonymous = capture('cap-kat-b', 'Stamped, no authority name', 'https://example.com/b')
  const pending = capture('cap-kat-c', 'Pending Page', 'https://example.com/c')
  const unstamped = capture('cap-kat-d', 'Unstamped Page', 'https://example.com/d')
  // The resolution the export's map form carries, which the frozen input below
  // passed beside the captures before #1110.
  const trustedTimeByCaptureId = new Map<string, TrustedTimeResult>([
    [
      stamped.id,
      { trustedTime: 'rfc3161', tsaName: 'tsa.example.com', stampedAt: '2026-04-05T12:01:00.000Z' }
    ],
    [anonymous.id, { trustedTime: 'rfc3161' }],
    [pending.id, { trustedTime: 'pending' }],
    [unstamped.id, { trustedTime: 'none' }]
  ])
  const LIMIT: EntryTimeLimit = {
    stampedAt: '2026-04-05T12:01:00.000Z',
    tsaName: 'tsa.example.com',
    stampIndex: 4
  }

  // #1110: a capture absent from a separate trusted-time map rendered as 'none'.
  // Paired, the absent resolution is a compile error, so typecheck runs this test.
  it('cannot carry a capture without its trusted-time resolution', () => {
    expectTypeOf<CertificationInput>().not.toHaveProperty('trustedTimeByCaptureId')
    const unresolved: CertificationInput['captures'] = [
      // @ts-expect-error -- the resolution is required beside the capture
      { capture: stamped }
    ]
    expect(unresolved).toHaveLength(1)
  })

  it('pairs each capture with its resolution, in capture order', () => {
    expect(
      pairCapturesWithTrustedTime(
        [pending, stamped],
        trustedTimeByCaptureId,
        new Map([[pending.id, LIMIT]])
      )
    ).toEqual([
      { capture: pending, trustedTime: { trustedTime: 'pending' }, timeLimit: LIMIT },
      { capture: stamped, trustedTime: trustedTimeByCaptureId.get(stamped.id) }
    ])
  })

  // The export resolves every capture it packages, so an absent entry is a
  // broken invariant. Pairing it with 'none' would be the #1110 under-claim
  // moved one call up.
  it('refuses to pair a capture the trusted-time resolution never saw', () => {
    const partial = new Map([...trustedTimeByCaptureId].filter(([id]) => id !== pending.id))
    expect(() => pairCapturesWithTrustedTime([stamped, pending], partial, new Map())).toThrow(
      `certification: no trusted time resolved for capture ${pending.id}`
    )
  })

  // The same facts must render the same bytes, so a reshape that changes a byte
  // of the document fails here. The hash last moved with ticket W3.4 of #2361,
  // which changed the document's sentences and labels and none of its facts.
  it('renders the frozen document for a mixed trusted-time and signature package', () => {
    const html = buildCertification(
      {
        caseName: 'KAT <Case>',
        caseNumber: 'CPS 2026/114',
        isDemo: false,
        purposeOrAuthority: 'Disclosure & review',
        manifestHead: { index: 7, entryHash: 'e'.repeat(64) },
        signingKeyFingerprint: 'f'.repeat(64),
        contents: {
          captureCount: 4,
          screenshotCount: 1,
          noteCount: 2,
          exhibitCountsByKind: { attachment: 1 }
        },
        exportTimestamp: '2026-04-05T13:00:00.000Z',
        installationId: 'install-kat',
        operatorName: 'Det. Smith',
        operatorRole: 'Detective',
        operatorOrganization: 'Metro PD',
        tsaUrl: 'https://tsa.example/timestamp',
        tsaEnabled: true,
        captures: pairCapturesWithTrustedTime(
          [stamped, anonymous, pending, unstamped],
          trustedTimeByCaptureId,
          new Map()
        ),
        entrySignatureByCaptureId: new Map<string, EntrySignatureStatus>([
          [stamped.id, 'signed'],
          [anonymous.id, 'signed'],
          [pending.id, 'unsigned-legacy'],
          [unstamped.id, 'no-entry']
        ]),
        exhibitCitationByCaptureId: new Map<string, string>(),
        exhibits: [
          {
            id: 'exh-kat-1',
            kind: 'attachment',
            name: 'statement.pdf',
            exhibitNumber: 5,
            trustedTime: { trustedTime: 'none' },
            entrySignature: 'signed'
          }
        ]
      },
      '1.0.0'
    )

    expect(createHash('sha256').update(html, 'utf-8').digest('hex')).toBe(
      '3573223eacb9b16013414dbeaaa97ace87966f8ea74afa1fac3b4613530fe00d'
    )
    expect(html).not.toContain(DUPLICATE_SENTENCE)
    expect(html).not.toContain('Duplicate')
  })

  // W3.4 of #2361: the document says what the package shows and which step of the
  // enclosed instructions checks it, and claims no check of its own.
  describe('what the document says of the evidence', () => {
    const certify = (
      rows: Array<[Capture, TrustedTimeResult]>,
      overrides: Partial<CertificationInput> = {}
    ): string =>
      collapse(
        buildCertification(
          {
            caseName: 'KAT Case',
            isDemo: false,
            manifestHead: { index: 1, entryHash: 'e'.repeat(64) },
            signingKeyFingerprint: 'f'.repeat(64),
            contents: { captureCount: rows.length, screenshotCount: 0, noteCount: 0 },
            exportTimestamp: '2026-04-05T13:00:00.000Z',
            installationId: 'install-kat',
            operatorName: 'Det. Smith',
            operatorRole: 'Detective',
            operatorOrganization: 'Metro PD',
            tsaUrl: 'https://tsa.example/timestamp',
            captures: rows.map(([c, trustedTime]) => ({ capture: c, trustedTime })),
            entrySignatureByCaptureId: new Map<string, EntrySignatureStatus>(
              rows.map(([{ id }]) => [id, 'signed'])
            ),
            exhibitCitationByCaptureId: new Map<string, string>(),
            ...overrides
          },
          '1.0.0'
        )
      )
    const named: TrustedTimeResult = {
      trustedTime: 'rfc3161',
      tsaName: 'tsa.example.com',
      stampedAt: '2026-04-05T12:01:00.000Z'
    }
    const none: TrustedTimeResult = { trustedTime: 'none' }

    it('says what a change to the Manifest shows and what it misses', () => {
      const html = certify([[stamped, named]])

      expect(html).toContain(
        '<p>Each web page was saved as an MHTML archive; a Capture made by an older version may ' +
          'be an HTML page instead. The saved page was hashed with SHA-256. The hash-chained ' +
          "Manifest records that hash, and the hash of each other file an exhibit's Manifest " +
          'Entry names. A Capture made before the Manifest existed has no entry, and report.html ' +
          'says which. An entry written since per-entry signing began is signed with the key of ' +
          'the installation that wrote it. Editing, removing or reordering an entry breaks the ' +
          'chain at that point, and a changed file no longer matches the hash its entry records. ' +
          'Removing entries from the end leaves a shorter chain that still reconciles, which is ' +
          'why the Manifest head, where this document has one, is printed above and signed into ' +
          'export-entry.json. A chain rewritten whole with no signatures can reconcile too. The ' +
          "Operator, who holds this installation's key, could write a new, consistent chain. " +
          'Where an exhibit has an RFC 3161 token, Birdbrain sent its Content Hash to a ' +
          'Time-Stamping Authority and kept the token it returned.</p>'
      )
      expect(html).not.toMatch(/append-only/i)
    })

    it('says what a token asserts and which step checks it when every exhibit has one', () => {
      expect(certify([[stamped, named]])).toContain(
        "<p>All 1 exhibit in this export carry an RFC 3161 token asserting that the exhibit's " +
          'Content Hash existed no later than the time in the token. This document does not ' +
          "check the tokens' signatures; VERIFY.md step 6 does.</p>"
      )
    })

    it('says the same, and where the other times come from, when some exhibits have a token', () => {
      expect(
        certify([
          [stamped, named],
          [unstamped, none]
        ])
      ).toContain(
        'for the 1 exhibit listed as timestamped below. Each token asserts that the ' +
          "exhibit's Content Hash existed no later than the time in the token. This document " +
          "does not check the tokens' signatures; VERIFY.md step 6 does. For the 1 remaining " +
          'exhibit, <strong>no trusted timestamp is asserted</strong>; the recorded time is the ' +
          'one in the case record, which Birdbrain takes from the clock of the computer that ' +
          'records an exhibit. This document gives no independent corroboration of that time.</p>'
      )
    })

    it('says where the times come from when no exhibit has a token, and says once that none has', () => {
      const html = certify([
        [pending, { trustedTime: 'pending' }],
        [unstamped, none]
      ])

      expect(html).toContain(
        '<p><strong>No trusted timestamps are asserted</strong> for any of the 2 exhibits in ' +
          'this export. The recorded time is the one in the case record, which Birdbrain takes ' +
          'from the clock of the computer that records an exhibit. This document gives no ' +
          'independent corroboration of that time.</p>'
      )
      expect(html).not.toContain('eligible')
      expect(html).toContain(
        '<td><span class="state-primary">Local clock — no RFC 3161 token</span></td>'
      )
      expect(html).not.toContain('No trusted timestamp asserted')
    })

    // #798
    describe('the time limit of a Capture with no token', () => {
      const withLimits = (
        rows: Array<[Capture, TrustedTimeResult, EntryTimeLimit | undefined]>
      ): string =>
        certify([], {
          captures: rows.map(([c, trustedTime, timeLimit]) => ({
            capture: c,
            trustedTime,
            timeLimit
          })),
          entrySignatureByCaptureId: new Map<string, EntrySignatureStatus>(
            rows.map(([{ id }]) => [id, 'signed'])
          )
        })
      const NOTE =
        "<p>This document has not checked the authority's signature on the token a time limit " +
        'above rests on; VERIFY.md step 6d gives that check.</p>'

      it('prints the limit under the label of each row that has one, and one note', () => {
        const html = withLimits([
          [pending, { trustedTime: 'pending' }, LIMIT],
          [unstamped, none, { stampedAt: '2026-04-05T12:03:00.000Z', stampIndex: 9 }]
        ])

        expect(html).toContain(
          `<td><span class="state-primary">${TRUSTED_TIME_LABELS.pending}</span> ` +
            '<span class="state-secondary">This Capture\'s Manifest Entry was signed no ' +
            'earlier than 2026-04-05T12:01:00Z, the time tsa.example.com states in the token of ' +
            'Manifest Entry #4. This dates the entry, not the moment the page loaded.</span></td>'
        )
        expect(html).toContain(
          `the time ${TRUSTED_TIME_UNNAMED_TSA} states in the token of Manifest Entry #9.`
        )
        expect(html.split(NOTE)).toHaveLength(2)
      })

      // #587
      it('states every time, and says so in the note, where services differ', () => {
        const later = { ...LIMIT, stampedAt: '2026-04-05T13:01:00.000Z', stampIndex: 5 }
        const html = withLimits([
          [unstamped, none, { ...LIMIT, group: { targetIndex: 3, times: [LIMIT, later] } }]
        ])

        expect(html).toContain('states 2026-04-05T12:01:00Z in the token of Manifest Entry #4')
        expect(html).toContain('states 2026-04-05T13:01:00Z in the token of Manifest Entry #5')
        expect(html).not.toContain('signed no earlier than')
        expect(html).not.toContain(NOTE)
        expect(html).toContain("the authorities' signatures on the tokens whose times are stated")
      })

      it('changes nothing else in the document', () => {
        const rows = (limit?: EntryTimeLimit): string =>
          withLimits([
            [stamped, named, undefined],
            [unstamped, none, limit]
          ])
        const added = / <span class="state-secondary">This Capture's Manifest Entry[^<]*<\/span>/

        expect(rows(LIMIT)).toMatch(added)
        expect(
          rows(LIMIT).replace(added, '').replace(` ${NOTE}`, '').replace(' style="width:50%"', '')
        ).toBe(rows())
      })

      it('prints nothing for a stamped Capture or one with no limit', () => {
        const html = withLimits([
          [stamped, named, LIMIT],
          [unstamped, none, undefined]
        ])

        expect(html).not.toContain('signed no earlier than')
        expect(html).not.toContain('time limit')
      })
    })

    it('says so when a token names no issuer, an empty name included, or no time', () => {
      for (const tsaName of [undefined, '']) {
        expect(certify([[anonymous, { trustedTime: 'rfc3161', tsaName }]])).toContain(
          `<td class="mono break">${TRUSTED_TIME_UNNAMED_TSA}<br>` +
            `${TRUSTED_TIME_UNRECORDED_STAMPED_AT}</td>`
        )
      }
    })

    it('says that it counts signatures and which step checks them', () => {
      expect(certify([[stamped, named]])).toContain(
        'report.html states the signature status of each exhibit. This document counts ' +
          'signatures; it does not check them. VERIFY.md step 2 does.</p>'
      )
    })

    // stepRef returns the number it is given, whatever that step does, so the numbers cited
    // are read from the document and tied here to the steps that check each subject.
    it('cites the steps whose titles are the signatures and the tokens', () => {
      const html = certify([[stamped, named]])
      const citedTitle = (sentence: RegExp): string | undefined => {
        const cited = html.match(sentence)?.[1]
        return VERIFY_STEPS.find(({ number }) => String(number) === cited)?.scriptTitle
      }

      expect(
        citedTitle(/counts signatures; it does not check them\. VERIFY\.md step (\w+) does\./)
      ).toBe('entry signatures')
      expect(
        citedTitle(/does not check the tokens' signatures; VERIFY\.md step (\w+) does\./)
      ).toBe('timestamps, the signature of the authority')
    })

    // Known wording: with no exhibits it speaks of a recorded time that does not exist.
    // It is pinned as it stands and left for a later ticket.
    it('pins what the trusted-time section says for an export with no exhibits', () => {
      const html = certify([])
      const start = html.indexOf('Trusted time</h2>')
      const end = html.indexOf('<h2', start)
      expect(start).toBeGreaterThan(-1)
      expect(end).toBeGreaterThan(start)

      expect(html.slice(start, end).trim()).toBe(
        'Trusted time</h2> <div class="rule-medium"></div> ' +
          '<p><strong>No trusted timestamps are asserted</strong> for any of the 0 exhibits in ' +
          'this export. The recorded time is the one in the case record, which Birdbrain takes ' +
          'from the clock of the computer that records an exhibit. This document gives no ' +
          'independent corroboration of that time.</p>'
      )
    })

    it('gives both reasons the Manifest head can be missing', () => {
      expect(certify([], { manifestHead: null })).toContain(
        'Manifest head at export</div> <div class="field-value">not available: the Manifest ' +
          'holds no entry, or this export could not read its last line.</div>'
      )
    })

    it('heads the tool fields with the tool that wrote the export, not one that captured', () => {
      const html = certify([[stamped, named]])

      expect(html).toContain('<p class="eyebrow spaced">Tool that wrote this export</p>')
      expect(html).not.toContain('Capturing tool')
    })

    it('says what a signature shows and how to compare the enclosed key', () => {
      const html = certify([[stamped, named]])
      const operator = html.slice(html.indexOf('Operator</h2>'))

      expect(operator).toContain('Organization (self-asserted)')
      expect(operator).toContain('name, role and organization')
      expect(operator).not.toMatch(/organisation/i)
      expect(operator).toContain(
        'A signature shows which key signed a Manifest Entry, not who held the key. The ' +
          `SHA-256 of signing-public-key.pem is printed above. ${KEY_COMPARISON}</p>`
      )
      expect(operator).not.toContain('bind to the installation identifier')
    })
  })

  // #1015: a Duplicate observed nothing, so the statement names it as one, cites
  // the Exhibit it copies, and keeps it out of the counts of captured pages.
  describe('a package holding a Duplicate', () => {
    const source = capture('cap-kat-s', 'Observed Page', 'https://example.com/s')
    const duplicate: Capture = {
      ...capture('cap-kat-t', 'Observed Page', 'https://example.com/s'),
      hash: source.hash,
      method: 'duplicate',
      duplicateOfCaptureId: source.id
    }
    const token: TrustedTimeResult = {
      trustedTime: 'rfc3161',
      tsaName: 'tsa.example.com',
      stampedAt: '2026-04-05T12:01:00.000Z'
    }
    const input = (
      captures: Capture[],
      citations: Array<[string, string]>,
      trustedTime: TrustedTimeResult = token
    ): CertificationInput => ({
      caseName: 'KAT Case',
      isDemo: false,
      manifestHead: { index: 1, entryHash: 'e'.repeat(64) },
      signingKeyFingerprint: 'f'.repeat(64),
      contents: {
        captureCount: captures.filter(({ method }) => method !== 'duplicate').length,
        duplicateCount: captures.filter(({ method }) => method === 'duplicate').length,
        screenshotCount: 0,
        noteCount: 0
      },
      exportTimestamp: '2026-04-05T13:00:00.000Z',
      installationId: 'install-kat',
      operatorName: 'Det. Smith',
      operatorRole: 'Detective',
      operatorOrganization: 'Metro PD',
      tsaUrl: 'https://tsa.example/timestamp',
      tsaEnabled: true,
      captures: captures.map((c) => ({ capture: c, trustedTime })),
      entrySignatureByCaptureId: new Map<string, EntrySignatureStatus>(
        captures.map(({ id }) => [id, 'signed'])
      ),
      exhibitCitationByCaptureId: new Map(citations)
    })
    const certify = (
      captures: Capture[],
      citations: Array<[string, string]>,
      trustedTime?: TrustedTimeResult
    ): string => buildCertification(input(captures, citations, trustedTime), '1.0.0')
    const section = (html: string, from: string, to: string): string => {
      const start = html.indexOf(from)
      const end = html.indexOf(to, start)
      expect(start).toBeGreaterThan(-1)
      expect(end).toBeGreaterThan(start)
      return html.slice(start, end)
    }

    it('renders the known-answer text for one Duplicate and one ordinary capture', () => {
      const html = certify(
        [source, duplicate],
        [
          [source.id, '3'],
          [duplicate.id, '4']
        ]
      )

      expect(html).toContain(
        '<div class="field-value">1 capture, 1 duplicate, 0 screenshots, 0 operator notes</div>'
      )
      expect(section(html, 'Process</h2>', 'Trusted time</h2>')).toContain(
        `kept the token it returned. ${DUPLICATE_SENTENCE}</p>`
      )
      // The shared token is counted once, for the observation that earned it.
      const trustedTime = section(html, 'Trusted time</h2>', 'Entry signatures</h2>')
      expect(trustedTime).toMatch(
        /<p>All 1 exhibit in this export that is not a Duplicate carry an RFC 3161/
      )
      const timestamped = section(trustedTime, 'Timestamped exhibits', '</table>')
      expect(timestamped.match(/<tr>/g)).toHaveLength(2)
      expect(timestamped).not.toContain('Duplicate')
      expect(section(trustedTime, '<p class="micro-heading">Duplicates</p>', '</table>')).toBe(
        '<p class="micro-heading">Duplicates</p>\n' +
          '  <table class="index"><thead><tr><th>Title and URL</th>\n' +
          '  <th>Source</th></tr></thead><tbody><tr>\n' +
          '        <td><span class="ex-title">Observed Page</span>\n' +
          '        <span class="ex-url mono">https://example.com/s</span></td>\n' +
          '        <td>Duplicate of Exhibit 3</td>\n' +
          '      </tr></tbody>'
      )
      // The Duplicate's manifest entry is its own and carries its own signature.
      expect(section(html, 'Entry signatures</h2>', 'Operator</h2>')).toContain('(2 of 2)')
      expect(createHash('sha256').update(html, 'utf-8').digest('hex')).toBe(
        '140f8684d7ece141c9b2e5f8a9225cda827f94a4c1cea56eb9368ea772f5eba9'
      )
    })

    it('carries the method and the source on the row, and counts no trusted time for it', () => {
      const fields = buildCertificationFields(
        input(
          [source, duplicate],
          [
            [source.id, '3'],
            [duplicate.id, '4']
          ]
        ),
        '1.0.0'
      )

      expect(fields.exhibits.map(({ method }) => method)).toEqual(['extension', 'duplicate'])
      expect(fields.exhibits[1]).toMatchObject({
        duplicateOfCaptureId: source.id,
        duplicateOfCitation: '3'
      })
      expect(fields.exhibits[0]).not.toHaveProperty('duplicateOfCaptureId')
      expect(fields.trustedTime).toMatchObject({ stampedCount: 1, allStamped: true })
      // Nothing observed, so nothing is all-stamped, though the copied token is present.
      expect(buildCertificationFields(input([duplicate], []), '1.0.0').trustedTime).toMatchObject({
        stampedCount: 0,
        allStamped: false
      })
    })

    it('counts neither a Duplicate nor its unstamped row among the observations', () => {
      const html = certify(
        [source, duplicate],
        [
          [source.id, '3'],
          [duplicate.id, '4']
        ],
        { trustedTime: 'none' }
      )

      const trustedTime = section(html, 'Trusted time</h2>', 'Entry signatures</h2>')
      expect(collapse(trustedTime)).toContain(
        'for any of the 1 exhibit in this export that is not a Duplicate. The recorded time is'
      )
      const unstamped = section(trustedTime, 'Exhibits without trusted time', '</table>')
      expect(unstamped.match(/<tr>/g)).toHaveLength(2)
      expect(unstamped).not.toContain('Duplicate')
      expect(trustedTime).toContain('<td>Duplicate of Exhibit 3</td>')
    })

    // The Duplicate shares its source's content hash and so its token, so the scope
    // comes before "only": after it, "only" would still deny the Duplicate that token.
    it('scopes "only" to the observations when stamped and unstamped pages sit beside a Duplicate', () => {
      const other = capture('cap-kat-u', 'Other Page', 'https://example.com/u')
      const mixed = input(
        [source, other, duplicate],
        [
          [source.id, '3'],
          [other.id, '5'],
          [duplicate.id, '4']
        ]
      )
      mixed.captures = [
        { capture: source, trustedTime: token },
        { capture: other, trustedTime: { trustedTime: 'none' } },
        { capture: duplicate, trustedTime: token }
      ]
      const html = buildCertification(mixed, '1.0.0')

      const trustedTime = section(html, 'Trusted time</h2>', 'Entry signatures</h2>')
      expect(collapse(trustedTime)).toContain(
        '<p>Of the exhibits that are not Duplicates, RFC 3161 trusted time is asserted ' +
          '<strong>only</strong> for the 1 listed as timestamped below. ' +
          "Each token asserts that the exhibit's Content Hash existed no later than the time in " +
          "the token. This document does not check the tokens' signatures; VERIFY.md step 6 " +
          'does. For the 1 remaining exhibit that is not a Duplicate, ' +
          '<strong>no trusted timestamp is asserted</strong>;'
      )
    })

    it('says so when the copied Exhibit has no recorded number', () => {
      const html = certify([duplicate], [])

      expect(html).toContain('<td>Duplicate of Exhibit (number not recorded)</td>')
      expect(html).toContain(DUPLICATE_SENTENCE)
      // Only Duplicates, so there is no observation to count, stamped or not.
      const trustedTime = section(html, 'Trusted time</h2>', 'Entry signatures</h2>')
      expect(trustedTime).toContain(
        '<p>Every exhibit in this export is a Duplicate, listed below, so none is counted\n' +
          '      here.</p>'
      )
      expect(trustedTime).not.toMatch(/\d+ exhibit/)
      expect(trustedTime).not.toContain('Timestamped exhibits')
      expect(trustedTime).not.toContain('Exhibits without trusted time')
    })

    it('omits the sentence and the list for a package with no Duplicate', () => {
      const html = certify([source], [[source.id, '3']])

      expect(html).not.toContain(DUPLICATE_SENTENCE)
      expect(html).not.toContain('Duplicate')
      expect(html).toContain('1 capture, 0 screenshots, 0 operator notes')
    })

    // A Recapture goes back to the page and observes it again, so its row is an
    // ordinary captured page.
    it('renders a background Recapture exactly as any other capture', () => {
      const recapture: Capture = { ...source, method: 'background' }

      expect(certify([recapture], [[source.id, '3']])).toBe(certify([source], [[source.id, '3']]))
    })
  })

  // Ruling 47 of #1833: one sentence in the process paragraph, printed only for a package
  // holding a `launched` Capture with a Persona, as the Duplicate sentence is for a Duplicate.
  describe('a package holding a launched Capture with a Persona', () => {
    const withoutPersona: Capture = {
      ...capture('cap-kat-l', 'Ferry schedule', 'https://ferrylog.example/schedule'),
      method: 'launched'
    }
    const launched: Capture = {
      ...withoutPersona,
      personaId: 'p-harbor',
      personaLabel: 'Harbor Desk'
    }
    const token: TrustedTimeResult = { trustedTime: 'none' }
    const certify = (
      captures: Capture[],
      over: { holdsBackgroundPersona?: boolean; holdsCompanionCapture?: boolean } = {}
    ): string =>
      buildCertification(
        {
          caseName: 'KAT Case',
          isDemo: false,
          manifestHead: { index: 1, entryHash: 'e'.repeat(64) },
          signingKeyFingerprint: 'f'.repeat(64),
          contents: {
            captureCount: captures.filter(({ method }) => method !== 'duplicate').length,
            duplicateCount: captures.filter(({ method }) => method === 'duplicate').length,
            screenshotCount: 0,
            noteCount: 0
          },
          exportTimestamp: '2026-04-05T13:00:00.000Z',
          installationId: 'install-kat',
          operatorName: 'Det. Smith',
          operatorRole: 'Detective',
          operatorOrganization: 'Metro PD',
          tsaUrl: 'https://tsa.example/timestamp',
          tsaEnabled: true,
          captures: captures.map((c) => ({ capture: c, trustedTime: token })),
          entrySignatureByCaptureId: new Map<string, EntrySignatureStatus>(
            captures.map(({ id }) => [id, 'signed'])
          ),
          exhibitCitationByCaptureId: new Map(),
          ...over
        },
        '1.0.0'
      )
    const TSA_SENTENCE_END = 'kept the token it returned.'

    it('renders the known-answer text with the sentence after the timestamp sentence', () => {
      const html = certify([launched])

      expect(html).toContain(`${TSA_SENTENCE_END} ${LAUNCHED_PERSONA_SENTENCE}</p>`)
      expect(html.split(LAUNCHED_PERSONA_SENTENCE)).toHaveLength(2)
      // The sentence quotes no label.
      expect(html).not.toContain('Harbor Desk')
      expect(createHash('sha256').update(html, 'utf-8').digest('hex')).toBe(
        '477f2b51cc49287ca2390e0cdead205af27d4b19c9a4736f0a703de4c785fa03'
      )
    })

    it('puts the Duplicate sentence after it, so a package with both reads in that order', () => {
      const duplicate: Capture = {
        ...capture('cap-kat-m', 'Ferry schedule', 'https://ferrylog.example/schedule'),
        method: 'duplicate',
        duplicateOfCaptureId: launched.id,
        personaId: 'p-harbor',
        personaLabel: 'Harbor Desk'
      }

      expect(certify([launched, duplicate])).toContain(
        `${TSA_SENTENCE_END} ${LAUNCHED_PERSONA_SENTENCE} ${DUPLICATE_SENTENCE}</p>`
      )
    })

    it('omits the sentence for a launched Capture with no Persona', () => {
      expect(certify([withoutPersona])).not.toContain(LAUNCHED_PERSONA_SENTENCE)
    })

    // Only the launched methods have a sentence here: a Duplicate copies its source's Persona
    // fields.
    it('renders any other method carrying a Persona as it renders it without one', () => {
      for (const method of ['background', 'duplicate', 'extension', 'companion'] as const) {
        const other = { ...launched, method }
        const html = certify([other])
        expect(html, method).not.toContain(LAUNCHED_PERSONA_SENTENCE)
        expect(html, method).toBe(certify([{ ...withoutPersona, method }]))
      }
    })

    // #543: this one is printed for what the signed entries say, which the export reads, and
    // never for the Capture rows this document receives.
    describe('and a background Capture', () => {
      const background: Capture = { ...launched, id: 'cap-kat-b', method: 'background' }
      const held = { holdsBackgroundPersona: true }

      it('says it was captured with a persona session, without the label', () => {
        const html = certify([background], held)
        expect(html).toContain(`${TSA_SENTENCE_END} ${BACKGROUND_PERSONA_SENTENCE}</p>`)
        expect(html).not.toContain('Harbor Desk')
        expect(html).not.toContain('launched browser')
      })

      it('prints the sentence once, after the launched ones and before the Duplicate one', () => {
        const passive: Capture = { ...launched, id: 'cap-kat-p', method: 'launched-passive' }
        const duplicate: Capture = {
          ...background,
          id: 'cap-kat-d',
          method: 'duplicate',
          duplicateOfCaptureId: background.id
        }
        const html = certify(
          [background, { ...background, id: 'cap-kat-c' }, launched, passive, duplicate],
          held
        )
        expect(html).toContain(
          `${TSA_SENTENCE_END} ${LAUNCHED_PERSONA_SENTENCE} ${LAUNCHED_PASSIVE_PERSONA_SENTENCE} ` +
            `${BACKGROUND_PERSONA_SENTENCE} ${DUPLICATE_SENTENCE}</p>`
        )
        expect(html.split(BACKGROUND_PERSONA_SENTENCE)).toHaveLength(2)
      })

      it('omits the sentence when only the Capture row names a Persona', () => {
        for (const over of [{}, { holdsBackgroundPersona: false }]) {
          const html = certify([background], over)
          expect(html).not.toContain(BACKGROUND_PERSONA_SENTENCE)
          expect(html).toContain(`${TSA_SENTENCE_END}</p>`)
        }
      })
    })

    // #2380, the Companion design's D13: what the method means, once, for a package holding one.
    describe('and a companion Capture', () => {
      const companion: Capture = { ...withoutPersona, id: 'cap-kat-n', method: 'companion' }
      const held = { holdsCompanionCapture: true }

      it('says what the method means, once, before the Duplicate sentence', () => {
        const duplicate: Capture = {
          ...companion,
          id: 'cap-kat-d',
          method: 'duplicate',
          duplicateOfCaptureId: companion.id
        }
        const html = certify([companion, { ...companion, id: 'cap-kat-o' }, duplicate], held)
        expect(html).toContain(
          `${TSA_SENTENCE_END} ${COMPANION_SENTENCES} ${DUPLICATE_SENTENCE}</p>`
        )
        expect(html.split(COMPANION_SENTENCES)).toHaveLength(2)
      })

      it('says nothing about it when only the Capture row names the method', () => {
        for (const over of [{}, { holdsCompanionCapture: false }]) {
          expect(certify([companion], over)).toContain(`${TSA_SENTENCE_END}</p>`)
        }
      })
    })

    // #600, ruling 47: a Capture nobody clicked to take is named on this document, with a
    // Persona or without one.
    describe('and a launched-passive Capture', () => {
      const passive: Capture = { ...launched, id: 'cap-kat-p', method: 'launched-passive' }
      const passiveWithoutPersona: Capture = {
        ...withoutPersona,
        id: 'cap-kat-q',
        method: 'launched-passive'
      }

      it("says one with a Persona was taken without a click in the Persona's browser", () => {
        const html = certify([passive])
        expect(html).toContain(`${TSA_SENTENCE_END} ${LAUNCHED_PASSIVE_PERSONA_SENTENCE}</p>`)
        expect(html).not.toContain(LAUNCHED_PERSONA_SENTENCE)
        expect(html).not.toContain(LAUNCHED_PASSIVE_SENTENCE)
        expect(html).not.toContain('Harbor Desk')
      })

      it('says one with no Persona was taken without a click in the launched browser', () => {
        const html = certify([passiveWithoutPersona])
        expect(html).toContain(`${TSA_SENTENCE_END} ${LAUNCHED_PASSIVE_SENTENCE}</p>`)
        expect(html).not.toContain(LAUNCHED_PASSIVE_PERSONA_SENTENCE)
      })

      it('prints each sentence once, launched first and the Duplicate sentence last', () => {
        const duplicate: Capture = {
          ...passive,
          id: 'cap-kat-d',
          method: 'duplicate',
          duplicateOfCaptureId: passive.id
        }
        const html = certify([
          passiveWithoutPersona,
          passive,
          launched,
          duplicate,
          { ...passive, id: 'cap-kat-r' }
        ])
        expect(html).toContain(
          `${TSA_SENTENCE_END} ${LAUNCHED_PERSONA_SENTENCE} ${LAUNCHED_PASSIVE_PERSONA_SENTENCE} ` +
            `${LAUNCHED_PASSIVE_SENTENCE} ${DUPLICATE_SENTENCE}</p>`
        )
        for (const sentence of [LAUNCHED_PASSIVE_PERSONA_SENTENCE, LAUNCHED_PASSIVE_SENTENCE]) {
          expect(html.split(sentence)).toHaveLength(2)
        }
      })

      // #599 criterion 1.
      it('never calls it witnessed', () => {
        const html = certify([passive, passiveWithoutPersona])
        expect(html).not.toMatch(/witness/i)
      })
    })
  })
})

const DUPLICATE_SENTENCE =
  'Duplicates copy an earlier capture and observed nothing themselves, so they are left out ' +
  'of the trusted-time counts below and listed separately.'

const LAUNCHED_PERSONA_SENTENCE =
  "A capture whose method is launched and whose manifest entry names a Persona was captured in the Persona's launched browser."

const LAUNCHED_PASSIVE_PERSONA_SENTENCE =
  'A capture whose method is launched-passive and whose manifest entry names a Persona was ' +
  "taken without a click in the Persona's launched browser."

const LAUNCHED_PASSIVE_SENTENCE =
  'A capture whose method is launched-passive and whose manifest entry names no Persona was ' +
  'taken without a click in the launched browser.'

const BACKGROUND_PERSONA_SENTENCE =
  'A capture whose method is background and whose manifest entry names a Persona was captured with that persona session used.'

const COMPANION_SENTENCES =
  "The method companion names a capture taken through the Birdbrain Companion in the Operator's " +
  'own browser, after the page had loaded. Such a capture is operator-witnessed. It holds no ' +
  'Transaction Record and no Bound TLS Details and records no HTTP status, and the page was not ' +
  'sent through the Egress.'
