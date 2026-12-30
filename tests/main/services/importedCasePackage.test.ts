import { describe, it, expect, beforeAll, beforeEach, afterAll, afterEach, vi } from 'vitest'
import { createHash, createSign, generateKeyPairSync, randomUUID } from 'crypto'
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync
} from 'fs'
import { dirname, join, resolve } from 'path'
import { tmpdir } from 'os'
import { Readable } from 'stream'
import sharp from 'sharp'
import { initDatabase, closeDatabase, getDb } from '@main/services/db/core'
import { createCase } from '@main/services/db/caseRepo'
import { listCaptures } from '@main/services/db/captureRepo'
import { listExhibits } from '@main/services/db/exhibitRepo'
import { deleteRow } from '@main/services/db/dbAdmin'
import { listDerivedFilesForCase } from '@main/services/db/derivedFileRepo'
import { createNote } from '@main/services/db/noteRepo'
import { commitStagedFiles, uploadToStaging } from '@main/services/staging'
import { initStorage, ensureCaseDir, getStorageRoot } from '@main/services/storage'
import { appendManifestEntry, initManifest } from '@main/services/manifest'
import {
  createCaptureLifecycle,
  ingestMhtmlCapture,
  type CaptureLifecycle,
  type CompanionAdmissionRequest,
  type LaunchedAdmissionRequest
} from '@main/services/captureLifecycle'
import { createSelectorLifecycle } from '@main/services/selectorLifecycle'
import { generateReport, UnconfirmedSelection } from '@main/services/export'
import { exportCaseArchive, importCaseArchive } from '@main/services/caseArchive'
import { backfillCase, THUMBNAIL_DERIVATION } from '@main/services/exhibitBackfill'
import { initSettings, updateSettings } from '@main/services/settings'
import { initInstallationId, resetInstallationId } from '@main/services/installationId'
import {
  getPublicKeyPem,
  initSigningKey,
  resetSigningKey,
  signEntryHash
} from '@main/services/signingKey'
import { KEY_COMPARISON } from '@main/services/verifyProcedure'
import { readStoredZip } from '@main/services/zipRead'
import { canonicalStringify } from '@shared/verify'
import { verifyEvidencePackage } from '@shared/verify/evidencePackage'
import {
  DEMO_CASE_ARCHIVE_FILENAME,
  DEMO_CASE_OPERATOR_NAME,
  IMPORT_ID_MAP_FILENAME
} from '@shared/constants'
import { CaptureInventorySchema, WORKING_COPY_MARKER_FILENAME } from '@shared/schemas'
import {
  CAPTURE_PACKAGE_DIRECTORY,
  PACKAGE_ROOT_FILES,
  capturePagePath,
  exhibitPackagePath,
  screenshotPath,
  timestampTokenPath
} from '../../../src/packages/evidence-package-layout/index'
import { HAS_OPENSSL } from '../../helpers/openssl'
import { HAS_JQ } from '../../helpers/jq'
import { companionRequest } from '../../helpers/companionAdmission'
import { LAUNCHED_INVENTORY } from '../../helpers/launchedBrowser'
import { createLocalTsa, type LocalTsa } from '../../helpers/localTsa'
import { extractRunbookBlocks, runRunbookBlocks } from '../../helpers/runbookBlocks'
import { runVerifyScript } from '../../helpers/verifyScript'
import {
  downgradeToVersion10,
  downgradeToVersion11,
  rewriteArchive
} from '../../helpers/archiveDerivedFiles'

// 60 s, not the 15 s in vitest.config.ts: this suite crosses 15 s when several agent
// sessions share the cores, and a timeout here turns a local preflight into a false fail.
vi.setConfig({ testTimeout: 60_000 })

// #1657: a Case that arrived through an import carries entries another
// installation signed, before its `import` entry. Its Evidence Package must
// pass the verify.sh it ships with and the package verifier, and its
// certification must say which key signed which entries. Both verifiers run
// for real here, on packages the real export path built from a real import.

const localRoot = vi.hoisted(() => ({ pem: '' }))

vi.mock('@main/services/tsaTrust', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@main/services/tsaTrust')>()
  return {
    ...actual,
    getTsaTrustBundle: (tsaUrl: string) =>
      localRoot.pem === ''
        ? actual.getTsaTrustBundle(tsaUrl)
        : { pem: localRoot.pem, bundled: true }
  }
})

vi.mock('@main/services/tlsCertChain', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@main/services/tlsCertChain')>()
  return { ...actual, fetchCertChain: vi.fn(async () => null) }
})

const RUNS = HAS_OPENSSL && HAS_JQ

// What the launched browser's engine hands the Capture Lifecycle for one click, with every file. The
// bytes are invented, because admission parses none of them.
function launchedRequest(caseId: string): LaunchedAdmissionRequest {
  return {
    route: 'launched',
    caseId,
    url: 'https://example.com/launched',
    title: 'Launched page',
    timestamp: '2026-12-30T10:00:00.000Z',
    captureId: randomUUID(),
    mhtml: Buffer.from('MIME-Version: 1.0\r\n\r\nlaunched page'),
    screenshot: Buffer.from('launched screenshot bytes'),
    textContent: 'launched text',
    httpStatus: 200,
    userAgent: 'Mozilla/5.0 (X11; Linux x86_64) Chrome/159.0.0.0',
    browser: {
      product: 'Chrome',
      version: '159.0.0.0',
      family: 'chrome-for-testing',
      connection: 'pipe'
    },
    inventory: CaptureInventorySchema.parse({
      ...LAUNCHED_INVENTORY,
      mhtml: { present: true, pinnedImages: 0, pinnedImagesNotLoaded: 0 }
    }),
    transactionRecord: Buffer.from('launched warc.gz bytes'),
    boundTlsAbsent: 'not-reported',
    pdf: Buffer.from('%PDF-1.7 launched bytes')
  }
}

const FIXTURE = resolve(__dirname, '../../../resources', DEMO_CASE_ARCHIVE_FILENAME)

/**
 * SHA-256 of the demo fixture's signing key, the key its three capture entries
 * were signed with. Frozen with the fixture: a regenerated fixture signed with
 * another key fails this test until the constant is updated with it.
 */
const DEMO_SIGNER_FINGERPRINT = '090c874007fcd7be652b70cec13d6fb3435f06c1f254829b7bd4b652fb220846'

const sha256 = (data: string | Buffer): string => createHash('sha256').update(data).digest('hex')

interface ChainLine {
  index: number
  type: string
  entryHash: string
  signature?: string
  sourcePublicKeyPem?: string
  [key: string]: unknown
}

const manifestPath = (dir: string): string => join(dir, PACKAGE_ROOT_FILES.manifest)

const chainLines = (dir: string): ChainLine[] =>
  readFileSync(manifestPath(dir), 'utf-8')
    .split('\n')
    .filter(Boolean)
    .map((line) => JSON.parse(line) as ChainLine)

const writeChain = (dir: string, lines: ChainLine[]): void => {
  writeFileSync(manifestPath(dir), lines.map((line) => JSON.stringify(line)).join('\n') + '\n')
}

const entriesLabel = (from: number, to: number, prefix = ''): string =>
  from === to ? `entry ${prefix}${from}` : `entries ${prefix}${from} to ${prefix}${to}`

/** report.html's signature step, with its line breaks folded to spaces. */
function signatureStep(dir: string): string {
  const report = readFileSync(join(dir, PACKAGE_ROOT_FILES.report), 'utf-8').replace(/\s+/g, ' ')
  const step = /<strong>Check the entry signatures\.<\/strong> (.*?)<\/li>/.exec(report)
  expect(step).not.toBeNull()
  return step![1]
}

// The step a chain with no `import` before its entries prints.
const NATIVE_SIGNATURE_STEP =
  'Verify each signed entry of <code>manifest.jsonl</code> against ' +
  '<code>signing-public-key.pem</code>. A pass shows that the holder of that key signed the ' +
  `entry, not who that was. ${KEY_COMPARISON}`

// The step a chain that continues an import prints: the rule verify.sh step 2 applies.
const IMPORTED_SIGNATURE_STEP =
  'Verify each signed manifest entry against the key that signed it. This chain holds an ' +
  '<code>import</code> entry, so the key depends on where an entry sits: an entry verifies ' +
  'under the key in the <code>sourcePublicKeyPem</code> field of the first <code>import</code> ' +
  'entry after it, or under <code>signing-public-key.pem</code> when no <code>import</code> ' +
  'entry follows it. <code>VERIFY.md</code> step 2 gives the commands for one entry and ' +
  '<code>verify.sh</code> step 2 runs the same check over every signed entry. A key an ' +
  "<code>import</code> entry carries is only as trustworthy as that entry's signature, which " +
  'is checked under the next key along. A pass shows that the holder of the key in ' +
  '<code>signing-public-key.pem</code> signed the entries from the last <code>import</code> ' +
  'entry on, and that the holder of each carried key signed the signed entries checked under ' +
  `it, not who any of them was. ${KEY_COMPARISON}`

describe('an Evidence Package exported from an imported Case (#1657)', () => {
  let tsa: LocalTsa | null = null
  let tempDir = ''
  let lifecycle: CaptureLifecycle

  beforeAll(() => {
    if (!RUNS) return
    tsa = createLocalTsa()
    localRoot.pem = tsa.rootPem
  })

  afterAll(() => {
    tsa?.dispose()
    localRoot.pem = ''
  })

  // One installation: its own key, id, database and Case store, the way two
  // machines hold them.
  async function useInstallation(name: string): Promise<void> {
    const dir = join(tempDir, name)
    mkdirSync(dir, { recursive: true })
    closeDatabase()
    await initDatabase(':memory:')
    initStorage(join(dir, 'captures'))
    resetSigningKey()
    await initSigningKey(dir, { confirmUnprotectedKey: () => true })
    resetInstallationId()
    initInstallationId(dir)
    initSettings(dir)
    updateSettings({ operatorName: `Operator ${name}` })
  }

  beforeEach(async () => {
    if (!RUNS) return
    tempDir = mkdtempSync(join(tmpdir(), 'bb-imported-package-'))
    lifecycle = createCaptureLifecycle({
      selectorLifecycle: createSelectorLifecycle({ emitRematched: () => {} })
    })
    await useInstallation('local')
  })

  afterEach(() => {
    closeDatabase()
    if (tempDir) rmSync(tempDir, { recursive: true, force: true })
  })

  async function exportPackage(
    caseId: string,
    name: string,
    {
      captureIds,
      notes = false,
      exportClass = 'evidence'
    }: { captureIds?: string[]; notes?: boolean; exportClass?: 'evidence' | 'working-copy' } = {}
  ): Promise<string> {
    const outputPath = join(tempDir, `${name}.zip`)
    await generateReport(
      caseId,
      {
        format: 'zip',
        include: {
          captures: true,
          screenshots: true,
          auditTrail: true,
          notes,
          annotations: 'none'
        },
        exportClass,
        outputPath,
        ...(captureIds ? { captureIds } : {})
      },
      lifecycle
    )
    const dir = join(tempDir, name)
    for (const [entry, bytes] of readStoredZip(readFileSync(outputPath))) {
      mkdirSync(dirname(join(dir, entry)), { recursive: true })
      writeFileSync(join(dir, entry), bytes)
    }
    return dir
  }

  // A Case on a SOURCE installation: one capture and a timestamp over it, both
  // signed by the source key, exported as a Case Archive and imported on the
  // local installation. The source Case is on the other machine, so nothing
  // collides and no id is remapped.
  async function importFromAnotherInstallation(): Promise<{
    caseId: string
    sourcePem: string
  }> {
    await useInstallation('source')
    const sourcePem = getPublicKeyPem()
    const source = createCase({ name: 'Imported', description: 'from another installation' })
    ensureCaseDir(source.id)
    const caseDir = join(getStorageRoot(), source.id)
    initManifest(caseDir)
    const payload = '<html><body>captured on the source installation</body></html>'
    const { capture } = await ingestMhtmlCapture({
      caseId: source.id,
      url: 'https://example.com/source',
      title: 'Source Page',
      timestamp: '2026-09-01T10:00:00.000Z',
      stream: Readable.from([Buffer.from(payload)]) as unknown as ReadableStream<Uint8Array>,
      textContent: payload,
      headers: {},
      browserVersion: '',
      userAgent: '',
      httpStatus: 200,
      extensionVersion: '',
      operatorId: 'op',
      operatorName: 'Operator source',
      toolVersion: '0.1.0'
    })
    appendManifestEntry(caseDir, {
      type: 'timestamp',
      caseId: source.id,
      captureContentHash: capture.hash,
      timestamp: '2026-09-01T10:01:00.000Z',
      tsaToken: tsa!.issueToken(capture.hash).toString('base64'),
      operatorId: 'op',
      operatorName: 'Operator source',
      toolVersion: '0.1.0'
    })
    const archive = join(tempDir, 'source.birdbrain')
    await exportCaseArchive(source.id, archive)

    await useInstallation('local')
    expect(getPublicKeyPem()).not.toBe(sourcePem)
    const { newCaseId } = await importCaseArchive(archive)
    return { caseId: newCaseId, sourcePem }
  }

  // The same Case carried on to a third installation: exported again as a Case
  // Archive from where it was imported, and imported on `name`.
  // `edit` rewrites the archive before the import.
  async function importAgain(
    caseId: string,
    name: string,
    edit?: (archive: string) => void
  ): Promise<string> {
    const archive = join(tempDir, `${name}.birdbrain`)
    await exportCaseArchive(caseId, archive)
    edit?.(archive)
    await useInstallation(name)
    const { newCaseId } = await importCaseArchive(archive)
    return newCaseId
  }

  // A Case begun on the current installation: a capture with a screenshot and a
  // timestamp, a committed PDF, a note attached to the capture and one anchored
  // to it. The screenshot is placeholder bytes unless a test needs a real image.
  async function nativeCase(
    name: string,
    screenshot: Buffer = Buffer.from(`screenshot of ${name}`)
  ): Promise<{
    caseId: string
    captureId: string
    exhibitId: string
  }> {
    const created = createCase({ name, description: 'begun on this installation' })
    ensureCaseDir(created.id)
    const caseDir = join(getStorageRoot(), created.id)
    initManifest(caseDir)
    const payload = `<html><body>${name}</body></html>`
    const { capture } = await ingestMhtmlCapture({
      caseId: created.id,
      url: 'https://example.com/native',
      title: 'Native Page',
      timestamp: '2026-09-02T10:00:00.000Z',
      stream: Readable.from([Buffer.from(payload)]) as unknown as ReadableStream<Uint8Array>,
      textContent: payload,
      screenshot,
      headers: {},
      browserVersion: '',
      userAgent: '',
      httpStatus: 200,
      extensionVersion: '',
      operatorId: 'op',
      operatorName: 'Operator local',
      toolVersion: '0.1.0'
    })
    appendManifestEntry(caseDir, {
      type: 'timestamp',
      caseId: created.id,
      captureContentHash: capture.hash,
      timestamp: '2026-09-02T10:01:00.000Z',
      tsaToken: tsa!.issueToken(capture.hash).toString('base64'),
      operatorId: 'op',
      operatorName: 'Operator local',
      toolVersion: '0.1.0'
    })
    const pdf = join(tempDir, `${name}.pdf`)
    writeFileSync(pdf, `%PDF-1.7\n% ${name}\n%%EOF\n`)
    const [staged] = await uploadToStaging(created.id, [pdf])
    const {
      outcomes: [outcome]
    } = await commitStagedFiles(created.id, [staged.id])
    if (outcome.status !== 'committed') throw new Error(`commit ${outcome.status}`)
    createNote({ caseId: created.id, captureId: capture.id, title: 'Seen', body: 'On the page.' })
    createNote({
      caseId: created.id,
      title: 'Pinned',
      body: 'Anchored, not attached.',
      anchor: JSON.stringify({ kind: 'capture', captureId: capture.id })
    })
    return { caseId: created.id, captureId: capture.id, exhibitId: outcome.exhibitId }
  }

  // A native Case exported as a Case Archive and imported back onto the same
  // installation while the original is still there, so every id collides and
  // the import gives each row a new one. The inherited entries keep the ids
  // they were signed under: the `chain` ids below.
  // `before` runs on the source Case ahead of its export.
  async function remappedCase({
    screenshot,
    before
  }: { screenshot?: Buffer; before?: (caseId: string) => Promise<void> } = {}): Promise<{
    caseId: string
    chainCaptureId: string
    rowCaptureId: string
    chainExhibitId: string
    rowExhibitId: string
  }> {
    const original = await nativeCase('Remapped', screenshot)
    await before?.(original.caseId)
    const archive = join(tempDir, 'remapped.birdbrain')
    await exportCaseArchive(original.caseId, archive)
    const { newCaseId } = await importCaseArchive(archive)
    const [capture] = listCaptures(newCaseId)
    const exhibit = listExhibits(newCaseId).find((row) => row.kind !== 'capture')!
    expect(capture.id).not.toBe(original.captureId)
    expect(exhibit.id).not.toBe(original.exhibitId)
    return {
      caseId: newCaseId,
      chainCaptureId: original.captureId,
      rowCaptureId: capture.id,
      chainExhibitId: original.exhibitId,
      rowExhibitId: exhibit.id
    }
  }

  // Every file of an unpacked package, by package path.
  function packageFiles(dir: string, prefix = ''): Map<string, Buffer> {
    const files = new Map<string, Buffer>()
    for (const entry of readdirSync(join(dir, prefix), { withFileTypes: true })) {
      const path = prefix ? `${prefix}/${entry.name}` : entry.name
      if (entry.isDirectory()) {
        for (const [nested, bytes] of packageFiles(dir, path)) files.set(nested, bytes)
      } else {
        files.set(path, readFileSync(join(dir, path)))
      }
    }
    return files
  }

  const exhibitEntryPath = (dir: string, exhibitId: string): string =>
    exhibitPackagePath(
      chainLines(dir).find((line) => line.type === 'exhibit' && line.exhibitId === exhibitId)!
        .path as string
    )

  function expectInAppPass(dir: string): void {
    const result = verifyEvidencePackage(dir)
    expect(
      result.checks.filter((c) => c.status === 'fail'),
      JSON.stringify(result.checks, null, 2)
    ).toEqual([])
    expect(result.pass).toBe(true)
  }

  /** The two runs of a once-imported chain, as verify.sh and the certification state them. */
  function expectKeyRuns(
    dir: string,
    output: string,
    { sourceFingerprint, localFingerprint }: { sourceFingerprint: string; localFingerprint: string }
  ): void {
    const lines = chainLines(dir)
    const at = lines.findIndex((line) => line.type === 'import')
    const last = lines.length - 1
    expect(at).toBeGreaterThan(0)
    expect(lines.filter((line) => line.type === 'import')).toHaveLength(1)

    expect(output).toContain(
      `${entriesLabel(0, at - 1)}: ${at} signed entr(ies) verified under the key import ` +
        `entry ${at} carries (SHA-256 ${sourceFingerprint})`
    )
    expect(output).toContain(
      `${entriesLabel(at, last)}: ${last - at + 1} signed entr(ies) verified under ` +
        `signing-public-key.pem (SHA-256 ${localFingerprint})`
    )
    // The carried key belongs to another installation, so only the enclosed key is compared.
    expect(output.split(KEY_COMPARISON)).toHaveLength(2)

    const certification = readFileSync(join(dir, PACKAGE_ROOT_FILES.certification), 'utf-8')
    const field = (label: string, fingerprint: string): string =>
      `<div class="field-label">${label}</div>\n      <div class="field-value">` +
      `<span class="mono break">${fingerprint}</span>`
    expect(certification).toContain(
      field(
        `Signing key for ${entriesLabel(0, at - 1, '#')} (SHA-256 of the key import entry ` +
          `#${at} carries)`,
        sourceFingerprint
      )
    )
    expect(certification).toContain(
      field(
        `Signing key for ${entriesLabel(at, last, '#')} (SHA-256 of signing-public-key.pem)`,
        localFingerprint
      )
    )
    expect(certification).not.toContain('Signing key (SHA-256 of signing-public-key.pem)')
  }

  it.skipIf(!RUNS)('passes both shipped verifiers on a plain imported Case', async () => {
    const { caseId, sourcePem } = await importFromAnotherInstallation()
    const dir = await exportPackage(caseId, 'plain-import')

    expectInAppPass(dir)
    const run = runVerifyScript(dir)
    expect(run.status, run.output).toBe(0)
    expect(run.output).toContain('verify.sh: PASS')
    // The timestamp entry is one the source installation signed.
    expect(run.output).toContain('TSA signature verifies to tsa-root.pem')
    expectKeyRuns(dir, run.output, {
      sourceFingerprint: sha256(sourcePem),
      localFingerprint: sha256(getPublicKeyPem())
    })
  })

  it.skipIf(!RUNS)('names a key per installation on a Case imported twice', async () => {
    const { caseId, sourcePem } = await importFromAnotherInstallation()
    const middlePem = getPublicKeyPem()
    const dir = await exportPackage(await importAgain(caseId, 'final'), 'twice-imported')

    const lines = chainLines(dir)
    expect(lines.map((line) => line.type)).toEqual(['capture', 'timestamp', 'import', 'import'])
    expectInAppPass(dir)
    const run = runVerifyScript(dir)
    expect(run.status, run.output).toBe(0)

    // Each import's own entry is signed by the installation that imported,
    // so it sits in the run of the next key along, not its own.
    const certification = readFileSync(join(dir, PACKAGE_ROOT_FILES.certification), 'utf-8')
    const runs = [
      { from: 0, to: 1, carriedBy: 2, pem: sourcePem },
      { from: 2, to: 2, carriedBy: 3, pem: middlePem },
      { from: 3, to: 3, carriedBy: null, pem: getPublicKeyPem() }
    ]
    for (const { from, to, carriedBy, pem } of runs) {
      const key = (prefix: string): string =>
        carriedBy === null
          ? 'signing-public-key.pem'
          : `the key import entry ${prefix}${carriedBy} carries`
      expect(run.output).toContain(
        `${entriesLabel(from, to)}: ${to - from + 1} signed entr(ies) verified under ${key('')} ` +
          `(SHA-256 ${sha256(pem)})`
      )
      expect(certification).toContain(
        `Signing key for ${entriesLabel(from, to, '#')} (SHA-256 of ${key('#')})</div>\n` +
          `      <div class="field-value"><span class="mono break">${sha256(pem)}</span>`
      )
    }
  })

  it.skipIf(!RUNS)('passes both shipped verifiers on the demo Case', async () => {
    const header = JSON.parse(readStoredZip(readFileSync(FIXTURE)).get('package.json')!.toString())
    expect(sha256(header.signingPublicKeyPem)).toBe(DEMO_SIGNER_FINGERPRINT)

    const { newCaseId } = await importCaseArchive(FIXTURE, {
      operatorName: DEMO_CASE_OPERATOR_NAME
    })
    const dir = await exportPackage(newCaseId, 'demo')

    // Known answer: the fixture's three captures, then the import naming its key.
    const lines = chainLines(dir)
    expect(lines.map((line) => line.type)).toEqual(['capture', 'capture', 'capture', 'import'])
    expect(sha256(lines[3].sourcePublicKeyPem!)).toBe(DEMO_SIGNER_FINGERPRINT)

    expectInAppPass(dir)
    const run = runVerifyScript(dir)
    expect(run.status, run.output).toBe(0)
    expect(run.output).toContain('verify.sh: PASS')
    expect(run.output).toContain(
      `entries 0 to 2: 3 signed entr(ies) verified under the key import entry 3 carries ` +
        `(SHA-256 ${DEMO_SIGNER_FINGERPRINT})`
    )
    expectKeyRuns(dir, run.output, {
      sourceFingerprint: DEMO_SIGNER_FINGERPRINT,
      localFingerprint: sha256(getPublicKeyPem())
    })
    // The report's signature step states the rule step 2 just applied.
    expect(signatureStep(dir)).toBe(IMPORTED_SIGNATURE_STEP)
  })

  it.skipIf(!RUNS)("verifies an imported entry with VERIFY.md's step 2 recipe", async () => {
    const { newCaseId } = await importCaseArchive(FIXTURE, {
      operatorName: DEMO_CASE_OPERATOR_NAME
    })
    const dir = await exportPackage(newCaseId, 'demo-by-hand')

    // Step 2 as the package's own VERIFY.md writes it, on its first line: an
    // entry the fixture's key signed. Step 3 runs after it on the same line.
    const runbook = readFileSync(join(dir, PACKAGE_ROOT_FILES.verifyRunbook), 'utf-8')
    const blocks = extractRunbookBlocks(runbook).filter((b) => /^Step [23] /.test(b.section))
    expect(blocks.length).toBeGreaterThanOrEqual(2)
    const run = runRunbookBlocks(blocks, { cwd: dir })
    expect(run.ok, `${run.failedBlock}\n${run.stdout}\n${run.stderr}`).toBe(true)
    expect(run.stdout).toContain(`${DEMO_SIGNER_FINGERPRINT}  entry-key.pem`)
    expect(run.stdout).toContain('Verified OK')
  })

  it.skipIf(!RUNS)('fails an entry before the import signed by the enclosed key', async () => {
    const { caseId } = await importFromAnotherInstallation()
    const dir = await exportPackage(caseId, 'resigned-by-importer')
    const damaged = join(tempDir, 'resigned-copy')
    cpSync(dir, damaged, { recursive: true })

    // The importing installation's own signature over a source entry: valid
    // under signing-public-key.pem, and still not the key that entry is under.
    const lines = chainLines(damaged)
    const at = lines.findIndex((line) => line.type === 'import')
    lines[0] = { ...lines[0], signature: signEntryHash(lines[0].entryHash) }
    writeChain(damaged, lines)

    const run = runVerifyScript(damaged)
    expect(run.status, run.output).toBe(1)
    expect(run.output).toContain(
      `FAIL [step 2] entry 0: signature does not verify under the key import entry ${at} carries`
    )
    expect(verifyEvidencePackage(damaged).pass).toBe(false)
  })

  it.skipIf(!RUNS)('fails the import entry when the key it carries is swapped', async () => {
    const { caseId } = await importFromAnotherInstallation()
    const dir = await exportPackage(caseId, 'swapped-key')
    const damaged = join(tempDir, 'swapped-copy')
    cpSync(dir, damaged, { recursive: true })

    // Everything before the import re-signed with a key of the attacker's own,
    // and the import rewritten to carry it, its hash recomputed so step 3 is
    // satisfied. Only the importing installation can re-sign that entry.
    const attacker = generateKeyPairSync('rsa', {
      modulusLength: 2048,
      publicKeyEncoding: { type: 'spki', format: 'pem' },
      privateKeyEncoding: { type: 'pkcs8', format: 'pem' }
    })
    const lines = chainLines(damaged)
    const at = lines.findIndex((line) => line.type === 'import')
    for (let i = 0; i < at; i++) {
      lines[i] = {
        ...lines[i],
        signature: createSign('sha256')
          .update(lines[i].entryHash)
          .sign(attacker.privateKey, 'base64')
      }
    }
    const { signature } = lines[at]
    const body: Record<string, unknown> = { ...lines[at], sourcePublicKeyPem: attacker.publicKey }
    delete body.entryHash
    delete body.signature
    lines[at] = { ...body, entryHash: sha256(canonicalStringify(body)), signature } as ChainLine
    writeChain(damaged, lines)

    const run = runVerifyScript(damaged)
    expect(run.status, run.output).toBe(1)
    expect(run.output).not.toContain('FAIL [step 2] entry 0:')
    expect(run.output).not.toContain('FAIL [step 3]')
    expect(run.output).toContain(
      `FAIL [step 2] entry ${at}: signature does not verify under signing-public-key.pem`
    )
    expect(verifyEvidencePackage(damaged).pass).toBe(false)
  })

  it.skipIf(!RUNS)('names the files of a native Case by its own ids', async () => {
    const native = await nativeCase('Native')
    const dir = await exportPackage(native.caseId, 'native', { notes: true })

    expectInAppPass(dir)
    const run = runVerifyScript(dir)
    expect(run.status, run.output).toBe(0)
    expect(run.output).toContain('verify.sh: PASS')

    // Known answer: the chain's ids are the rows' ids, and every name follows them.
    const files = packageFiles(dir)
    expect(files.has(capturePagePath(native.captureId))).toBe(true)
    expect(files.has(timestampTokenPath(native.captureId))).toBe(true)
    expect(files.has(exhibitEntryPath(dir, native.exhibitId))).toBe(true)
    const evidence = JSON.parse(files.get(PACKAGE_ROOT_FILES.evidenceIndex)!.toString())
    expect(evidence.captures.map((row: { id: string }) => row.id)).toEqual([native.captureId])
    expect(evidence.exhibits.map((row: { id: string }) => row.id).sort()).toEqual(
      [native.captureId, native.exhibitId].sort()
    )
    const notesMd = files.get(PACKAGE_ROOT_FILES.notes)!.toString()
    expect(notesMd).toContain(`- Attached to capture: ${native.captureId}`)
    expect(notesMd).toContain(`- Anchored to capture: ${native.captureId}`)
    // No `import` entry, so the signature step reads as it always has.
    expect(signatureStep(dir)).toBe(NATIVE_SIGNATURE_STEP)
  })

  // A duplicate holds the original's bytes, so a stored index edited to point
  // at the original's entry (the Database screen allows it) lands on an entry
  // for the same bytes under another id. The duplicate's own id is signed, so
  // it is not a renamed row and keeps its name.
  it.skipIf(!RUNS)('keeps a native duplicate its own name when its index is edited', async () => {
    const native = await nativeCase('Edited')
    const duplicated = await lifecycle.duplicate(native.captureId)
    if (duplicated.status !== 'duplicated') throw new Error(duplicated.status)
    const copy = duplicated.capture
    const original = listCaptures(native.caseId).find(({ id }) => id === native.captureId)!
    expect(copy.hash).toBe(original.hash)
    getDb()
      .prepare('UPDATE captures SET manifest_index = ? WHERE id = ?')
      .run(original.manifestIndex, copy.id)

    const dir = await exportPackage(native.caseId, 'edited-index')
    expectInAppPass(dir)
    const run = runVerifyScript(dir)
    expect(run.status, run.output).toBe(0)
    const files = packageFiles(dir)
    expect(files.has(capturePagePath(native.captureId))).toBe(true)
    expect(files.has(capturePagePath(copy.id))).toBe(true)
    const evidence = JSON.parse(files.get(PACKAGE_ROOT_FILES.evidenceIndex)!.toString())
    expect(evidence.captures.map((row: { id: string }) => row.id).sort()).toEqual(
      [native.captureId, copy.id].sort()
    )
  })

  it.skipIf(!RUNS)('passes both shipped verifiers on a Case an import renamed', async () => {
    const screenshot = await sharp({
      create: { width: 32, height: 24, channels: 3, background: { r: 10, g: 120, b: 200 } }
    })
      .png()
      .toBuffer()
    const remapped = await remappedCase({ screenshot })
    // The startup backfill, as the next launch runs it on the imported Case
    // (#1814). The source Case was never backfilled, so its archive carries no
    // thumbnail and the import's own backfill signs one. A source that was
    // backfilled is the case further down, whose archive carries it (#1813).
    const backfill = await backfillCase(remapped.caseId, { toolVersion: '0.1.0' })
    expect(backfill.thumbnailsAnchored).toBe(1)
    const dir = await exportPackage(remapped.caseId, 'remapped', { notes: true })

    expectInAppPass(dir)
    const run = runVerifyScript(dir)
    expect(run.status, run.output).toBe(0)
    expect(run.output).toContain('verify.sh: PASS')
    expect(run.output).toContain('1 derived file(s) bound to the signed chain')

    // The thumbnail's entry names its parent by the id the capture entry
    // signed, and the package lists the thumbnail under that id. Its file
    // keeps the name the row's stored path gives it.
    const thumbnail = `${remapped.rowCaptureId}_thumb.jpg`
    const [derivation] = chainLines(dir).filter((line) => line.type === 'derivation')
    expect(derivation).toMatchObject({
      caseId: remapped.caseId,
      parentExhibitId: remapped.chainCaptureId,
      derivation: THUMBNAIL_DERIVATION
    })
    expect(derivation.outputPath).toContain(thumbnail)

    // Known answer: every file and index row is named by the id the chain signed.
    const files = packageFiles(dir)
    expect(files.has(capturePagePath(remapped.chainCaptureId))).toBe(true)
    expect(files.has(timestampTokenPath(remapped.chainCaptureId))).toBe(true)
    expect(exhibitEntryPath(dir, remapped.chainExhibitId)).toContain(remapped.chainExhibitId)
    expect(files.has(exhibitEntryPath(dir, remapped.chainExhibitId))).toBe(true)
    const evidence = JSON.parse(files.get(PACKAGE_ROOT_FILES.evidenceIndex)!.toString())
    expect(evidence.captures.map((row: { id: string }) => row.id)).toEqual([
      remapped.chainCaptureId
    ])
    expect(evidence.exhibits.map((row: { id: string }) => row.id).sort()).toEqual(
      [remapped.chainCaptureId, remapped.chainExhibitId].sort()
    )
    expect(evidence.warnings.unreconciledChainCaptureIds).toEqual([])
    const thumbnailPath = `${CAPTURE_PACKAGE_DIRECTORY}/${thumbnail}`
    expect(files.has(thumbnailPath)).toBe(true)
    const listed = evidence.exhibits.find(
      (row: { id: string }) => row.id === remapped.chainCaptureId
    )
    expect(listed.derivedFiles).toEqual([
      expect.objectContaining({ derivation: THUMBNAIL_DERIVATION, path: thumbnailPath })
    ])
    const notesMd = files.get(PACKAGE_ROOT_FILES.notes)!.toString()
    expect(notesMd).toContain(`- Attached to capture: ${remapped.chainCaptureId}`)
    expect(notesMd).toContain(`- Anchored to capture: ${remapped.chainCaptureId}`)
    expect(files.get(PACKAGE_ROOT_FILES.report)!.toString()).toContain(remapped.chainCaptureId)
    expect(signatureStep(dir)).toBe(IMPORTED_SIGNATURE_STEP)

    // The ids the import gave the rows are named by no file in the package,
    // except as the thumbnail's file name, which its signed entry records.
    for (const [path, bytes] of files) {
      const text = bytes.toString('latin1').replaceAll(thumbnail, '')
      expect(text.includes(remapped.rowCaptureId), path).toBe(false)
      expect(text.includes(remapped.rowExhibitId), path).toBe(false)
    }
  })

  // Settings > Database leaves the Exhibit of the Capture it deletes, and an archive from before
  // schema 6 carries no Exhibits, so the clash shows only among the Exhibits held here.
  it.skipIf(!RUNS)(
    'passes both verifiers when an archive with no Exhibits brings back a deleted Capture',
    async () => {
      const first = await importFromAnotherInstallation()
      const [held] = listCaptures(first.caseId)
      expect(deleteRow('captures', { id: held.id })).toBe(true)
      const archive = join(tempDir, 'source.birdbrain')
      rewriteArchive(archive, (entries, header) => {
        const data = JSON.parse(entries.get('data.json')!.toString())
        delete data.exhibits
        entries.set('data.json', Buffer.from(JSON.stringify(data)))
        header.schemaVersion = 5
      })

      const { newCaseId } = await importCaseArchive(archive)

      const dir = await exportPackage(newCaseId, 'brought-back')
      expectInAppPass(dir)
      const run = runVerifyScript(dir)
      expect(run.status, run.output).toBe(0)
      expect(run.output).toContain('verify.sh: PASS')
      // Known answer: the package names the Capture by the id its chain signed.
      expect(packageFiles(dir).has(capturePagePath(held.id))).toBe(true)
    }
  )

  // #1472: report.html and certification.html read each renamed row's entry
  // signature under the id its chain carries, so the renamed Case's package
  // states what the source Case's own package states.
  it.skipIf(!RUNS)(
    'states the inherited entry signatures of a Case an import renamed',
    async () => {
      let sourceCaseId = ''
      const remapped = await remappedCase({
        before: async (caseId) => {
          sourceCaseId = caseId
        }
      })
      const dir = await exportPackage(remapped.caseId, 'renamed-signatures')
      const sourceDir = await exportPackage(sourceCaseId, 'source-signatures')

      const report = readFileSync(join(dir, PACKAGE_ROOT_FILES.report), 'utf-8')
      for (const exhibitId of [remapped.chainCaptureId, remapped.chainExhibitId]) {
        const sections = report
          .split('<section class="sheet exhibit">')
          .slice(1)
          .filter((section) => section.includes(exhibitId))
        expect(sections, exhibitId).toHaveLength(1)
        expect(sections[0], exhibitId).toMatch(
          /Entry signature<\/div>\s*<div class="rail-value"><span class="strong">Present</
        )
      }

      const entrySignatureProse = (packageDir: string): string => {
        const certification = readFileSync(
          join(packageDir, PACKAGE_ROOT_FILES.certification),
          'utf-8'
        ).replace(/\s+/g, ' ')
        const prose = /<h2[^>]*>Entry signatures<\/h2>(.*?)<h2/.exec(certification)
        expect(prose).not.toBeNull()
        return prose![1]
      }
      expect(entrySignatureProse(dir)).toBe(entrySignatureProse(sourceDir))
      expect(entrySignatureProse(dir)).toContain(
        'A signature is present on the manifest entry for every exhibit in this export (2 of 2).'
      )
    }
  )

  // #1815. The deleted Capture's page, screenshot and token leave the package,
  // so both verifiers pass only if the `deletion` entry names the Capture as
  // its signed `capture` entry does.
  function expectDeletedFromPackage(
    dir: string,
    remapped: { caseId: string; chainCaptureId: string; rowCaptureId: string }
  ): void {
    expectInAppPass(dir)
    const run = runVerifyScript(dir)
    expect(run.status, run.output).toBe(0)
    expect(run.output).toContain('verify.sh: PASS')
    expect(run.output).toContain(
      `capture ${remapped.chainCaptureId}: a later deletion entry accounts for it`
    )

    const capture = chainLines(dir).find(
      (line) => line.type === 'capture' && line.captureId === remapped.chainCaptureId
    )!
    const deletions = chainLines(dir).filter((line) => line.type === 'deletion')
    expect(deletions.at(-1)).toMatchObject({
      captureId: remapped.chainCaptureId,
      caseId: remapped.caseId,
      contentHash: capture.contentHash
    })
    expect(deletions.some((line) => line.captureId === remapped.rowCaptureId)).toBe(false)

    const files = packageFiles(dir)
    for (const id of [remapped.chainCaptureId, remapped.rowCaptureId]) {
      expect(files.has(capturePagePath(id))).toBe(false)
      expect(files.has(timestampTokenPath(id))).toBe(false)
    }
    expect(files.has(screenshotPath(sha256('screenshot of Remapped')))).toBe(false)
    const evidence = JSON.parse(files.get(PACKAGE_ROOT_FILES.evidenceIndex)!.toString())
    expect(evidence.captures).toEqual([])
    expect(evidence.warnings.unreconciledChainCaptureIds).toEqual([])
  }

  it.skipIf(!RUNS)('passes both verifiers after a renamed Capture is deleted', async () => {
    const remapped = await remappedCase()
    expect(await lifecycle.delete(remapped.rowCaptureId)).toBe(true)

    expectDeletedFromPackage(await exportPackage(remapped.caseId, 'renamed-delete'), remapped)
  })

  it.skipIf(!RUNS)('passes both verifiers after a batch deletes a renamed Capture', async () => {
    const remapped = await remappedCase()
    const { outcomes } = await lifecycle.deleteMany(remapped.caseId, [remapped.rowCaptureId])
    expect(outcomes).toEqual([{ captureId: remapped.rowCaptureId, status: 'deleted' }])

    expectDeletedFromPackage(await exportPackage(remapped.caseId, 'renamed-batch'), remapped)
  })

  // The source Case signed a `deletion` of its own before the export, so the
  // imported chain inherits one. Neither the inherited entry nor the new one
  // may stand for the other.
  it.skipIf(!RUNS)(
    'passes both verifiers when the source Case already holds a deletion',
    async () => {
      let sourceDeletedId = ''
      const remapped = await remappedCase({
        before: async (caseId) => {
          const payload = '<html><body>deleted at the source</body></html>'
          const { capture } = await ingestMhtmlCapture({
            caseId,
            url: 'https://example.com/deleted-at-source',
            title: 'Deleted at source',
            timestamp: '2026-09-02T11:00:00.000Z',
            stream: Readable.from([Buffer.from(payload)]) as unknown as ReadableStream<Uint8Array>,
            textContent: payload,
            headers: {},
            browserVersion: '',
            userAgent: '',
            httpStatus: 200,
            extensionVersion: '',
            operatorId: 'op',
            operatorName: 'Operator local',
            toolVersion: '0.1.0'
          })
          sourceDeletedId = capture.id
          expect(await lifecycle.delete(capture.id)).toBe(true)
        }
      })
      expect(await lifecycle.delete(remapped.rowCaptureId)).toBe(true)

      const dir = await exportPackage(remapped.caseId, 'renamed-after-source-delete')
      expectDeletedFromPackage(dir, remapped)
      expect(
        chainLines(dir)
          .filter((line) => line.type === 'deletion')
          .map((line) => line.captureId)
      ).toEqual([sourceDeletedId, remapped.chainCaptureId])
      expect(packageFiles(dir).has(capturePagePath(sourceDeletedId))).toBe(false)
    }
  )

  // A real image, so the backfill can render and anchor a thumbnail from it.
  const pngOf = (background: { r: number; g: number; b: number }): Promise<Buffer> =>
    sharp({ create: { width: 32, height: 24, channels: 3, background } })
      .png()
      .toBuffer()

  // A source Case backfilled before its archive was exported: its chain
  // anchors a thumbnail, and its archive carries the file (#1813).
  async function backfilledArchive(name: string): Promise<{
    archive: string
    original: { caseId: string; captureId: string; exhibitId: string }
  }> {
    const original = await nativeCase(name, await pngOf({ r: 200, g: 120, b: 10 }))
    const backfill = await backfillCase(original.caseId, { toolVersion: '0.1.0' })
    expect(backfill.thumbnailsAnchored).toBe(1)
    const archive = join(tempDir, `${name}.birdbrain`)
    await exportCaseArchive(original.caseId, archive)
    return { archive, original }
  }

  const caseChain = (caseId: string): ChainLine[] => chainLines(join(getStorageRoot(), caseId))

  it.skipIf(!RUNS)(
    'passes both shipped verifiers on a renamed import whose source was backfilled',
    async () => {
      const { archive, original } = await backfilledArchive('Backfilled')
      const [sourceRow] = listDerivedFilesForCase(original.caseId)
      const { newCaseId } = await importCaseArchive(archive)
      const [row] = listCaptures(newCaseId)
      expect(row.id).not.toBe(original.captureId)

      // The next launch's backfill finds the restored row and signs nothing.
      const before = readFileSync(manifestPath(join(getStorageRoot(), newCaseId)))
      const backfill = await backfillCase(newCaseId, { toolVersion: '0.1.0' })
      expect(backfill.thumbnailsAnchored).toBe(0)
      expect(readFileSync(manifestPath(join(getStorageRoot(), newCaseId)))).toEqual(before)
      const derivations = caseChain(newCaseId).filter((line) => line.type === 'derivation')
      expect(derivations).toHaveLength(1)
      const [restored] = listDerivedFilesForCase(newCaseId)
      expect(restored).toMatchObject({
        exhibitId: row.id,
        path: join(newCaseId, `${original.captureId}_thumb.jpg`),
        contentHash: sourceRow.contentHash,
        manifestSeq: derivations[0].index
      })

      const dir = await exportPackage(newCaseId, 'backfilled')
      expectInAppPass(dir)
      const run = runVerifyScript(dir)
      expect(run.status, run.output).toBe(0)
      expect(run.output).toContain('verify.sh: PASS')
      expect(run.output).toContain('1 derived file(s) bound to the signed chain')

      // The file keeps the name its signed entry gives it, under the id the
      // capture entry signed.
      const files = packageFiles(dir)
      const thumbnailPath = `${CAPTURE_PACKAGE_DIRECTORY}/${original.captureId}_thumb.jpg`
      expect(sha256(files.get(thumbnailPath)!)).toBe(derivations[0].outputHash)
      const evidence = JSON.parse(files.get(PACKAGE_ROOT_FILES.evidenceIndex)!.toString())
      const listed = evidence.exhibits.find(
        (entry: { id: string }) => entry.id === original.captureId
      )
      expect(listed.derivedFiles).toEqual([
        expect.objectContaining({ derivation: THUMBNAIL_DERIVATION, path: thumbnailPath })
      ])
      for (const [path, bytes] of files) {
        expect(bytes.toString('latin1').includes(row.id), path).toBe(false)
      }
    }
  )

  // Both shipped verifiers pass on a package and bind its one derived file.
  function expectBothPass(dir: string): void {
    expectInAppPass(dir)
    const run = runVerifyScript(dir)
    expect(run.status, run.output).toBe(0)
    expect(run.output).toContain('verify.sh: PASS')
    expect(run.output).toContain('1 derived file(s) bound to the signed chain')
  }

  // The report's integrity statement on the one Exhibit its package names by
  // `exhibitId`, the id its entry signed. A row whose entry the binding could
  // not resolve reads "Chain check failed" here.
  function expectVerifiedInReport(dir: string, exhibitId: string): void {
    const report = readFileSync(join(dir, PACKAGE_ROOT_FILES.report), 'utf-8')
    const sections = report
      .split('<section class="sheet exhibit">')
      .slice(1)
      .filter((section) => section.includes(exhibitId))
    expect(sections).toHaveLength(1)
    expect(sections[0]).toMatch(
      /Integrity at verification<\/div>\s*<div class="rail-value"><span class="strong">Matches the recorded hash</
    )
  }

  // #1017: the renamed import archived again and imported on a third
  // installation. The archive carries the first import's id map, which anchors
  // the source's thumbnail to the renamed row, so the thumbnail travels and
  // binds, and the third installation's backfill signs nothing.
  it.skipIf(!RUNS)(
    'passes both shipped verifiers on a renamed import archived again (#1017)',
    async () => {
      const { archive, original } = await backfilledArchive('Twice')
      const { newCaseId: renamedCaseId } = await importCaseArchive(archive)
      const [renamed] = listCaptures(renamedCaseId)
      expect(renamed.id).not.toBe(original.captureId)

      const newCaseId = await importAgain(renamedCaseId, 'third')
      const [row] = listCaptures(newCaseId)
      expect(row.id).toBe(renamed.id)
      expect(listDerivedFilesForCase(newCaseId)).toEqual([
        expect.objectContaining({
          exhibitId: row.id,
          path: join(newCaseId, `${original.captureId}_thumb.jpg`)
        })
      ])
      const backfill = await backfillCase(newCaseId, { toolVersion: '0.1.0' })
      expect(backfill.thumbnailsAnchored).toBe(0)

      const dir = await exportPackage(newCaseId, 'twice')
      expectBothPass(dir)
      expectVerifiedInReport(dir, original.exhibitId)
    }
  )

  // Both imports on this installation, so each renames every row again, and
  // the file and the document bind only through the two maps composed.
  it.skipIf(!RUNS)(
    'passes both shipped verifiers on a Case renamed at both imports (#1017)',
    async () => {
      const { archive, original } = await backfilledArchive('Both')
      const { newCaseId: renamedCaseId } = await importCaseArchive(archive)
      const [renamed] = listCaptures(renamedCaseId)
      const renamedDoc = listExhibits(renamedCaseId).find((row) => row.kind !== 'capture')!
      const again = join(tempDir, 'both-again.birdbrain')
      await exportCaseArchive(renamedCaseId, again)

      const { newCaseId } = await importCaseArchive(again)

      const [row] = listCaptures(newCaseId)
      const doc = listExhibits(newCaseId).find((exhibit) => exhibit.kind !== 'capture')!
      expect(new Set([original.captureId, renamed.id, row.id]).size).toBe(3)
      expect(new Set([original.exhibitId, renamedDoc.id, doc.id]).size).toBe(3)
      expect(listDerivedFilesForCase(newCaseId)).toEqual([
        expect.objectContaining({
          exhibitId: row.id,
          path: join(newCaseId, `${original.captureId}_thumb.jpg`)
        })
      ])
      const backfill = await backfillCase(newCaseId, { toolVersion: '0.1.0' })
      expect(backfill.thumbnailsAnchored).toBe(0)
      const dir = await exportPackage(newCaseId, 'both')
      expectBothPass(dir)
      expectVerifiedInReport(dir, original.exhibitId)
      const evidence = JSON.parse(
        readFileSync(join(dir, PACKAGE_ROOT_FILES.evidenceIndex), 'utf-8')
      )
      expect(evidence.exhibits.map(({ id }: { id: string }) => id).sort()).toEqual(
        [original.captureId, original.exhibitId].sort()
      )
    }
  )

  // A thumbnail the renamed Case backfilled itself: signed under the capture
  // entry's id, named for the row.
  it.skipIf(!RUNS)(
    'passes both shipped verifiers on a renamed import backfilled before it was archived again (#1017)',
    async () => {
      const original = await nativeCase('Between', await pngOf({ r: 30, g: 60, b: 200 }))
      const archive = join(tempDir, 'between.birdbrain')
      await exportCaseArchive(original.caseId, archive)
      const { newCaseId: renamedCaseId } = await importCaseArchive(archive)
      const [renamed] = listCaptures(renamedCaseId)
      expect(renamed.id).not.toBe(original.captureId)
      const first = await backfillCase(renamedCaseId, { toolVersion: '0.1.0' })
      expect(first.thumbnailsAnchored).toBe(1)

      const newCaseId = await importAgain(renamedCaseId, 'third')
      const [row] = listCaptures(newCaseId)
      expect(listDerivedFilesForCase(newCaseId)).toEqual([
        expect.objectContaining({
          exhibitId: row.id,
          path: join(newCaseId, `${renamed.id}_thumb.jpg`)
        })
      ])
      const backfill = await backfillCase(newCaseId, { toolVersion: '0.1.0' })
      expect(backfill.thumbnailsAnchored).toBe(0)

      expectBothPass(await exportPackage(newCaseId, 'between'))
    }
  )

  // An archive from before id maps travelled holds no map and no thumbnail
  // only a map anchors, so it imports as it did: the package fails on the
  // source's thumbnail. Nothing confirms the row's rename, so the third
  // installation's backfill signs no thumbnail for it (ADR-0059).
  it.skipIf(!RUNS)(
    'still fails on the source thumbnail for a version-11 archive of a renamed import archived again (#1017)',
    async () => {
      const { archive, original } = await backfilledArchive('Twice')
      const { newCaseId: renamedCaseId } = await importCaseArchive(archive)
      const [renamed] = listCaptures(renamedCaseId)
      expect(renamed.id).not.toBe(original.captureId)

      const newCaseId = await importAgain(renamedCaseId, 'third', downgradeToVersion11)
      const [row] = listCaptures(newCaseId)
      expect(row.id).toBe(renamed.id)
      expect(listDerivedFilesForCase(newCaseId)).toEqual([])
      const backfill = await backfillCase(newCaseId, { toolVersion: '0.1.0' })
      expect(backfill.thumbnailsAnchored).toBe(0)
      const dir = await exportPackage(newCaseId, 'twice')

      const source = `${CAPTURE_PACKAGE_DIRECTORY}/${original.captureId}_thumb.jpg`
      const failures = verifyEvidencePackage(dir)
        .checks.filter((check) => check.status === 'fail')
        .map((check) => check.reason)
      expect(failures).toEqual([
        expect.stringContaining(`${source} is missing from the package`),
        expect.stringContaining(`omits derived file \`thumbnail\` of exhibit ${original.captureId}`)
      ])
      expect(
        chainLines(dir).filter(
          (line) => line.type === 'derivation' && line.parentExhibitId === row.id
        )
      ).toEqual([])
      const run = runVerifyScript(dir)
      expect(run.status, run.output).toBe(1)
      expect(run.output).toContain(
        `FAIL [step 5] Exhibit 1, derivation thumbnail: ${source} is missing`
      )
      expect(run.output).toContain('0 derived file(s) bound to the signed chain')
      expect(run.output).toContain('verify.sh: FAIL - 1 check(s) failed, in step(s): 5')
    }
  )

  it.skipIf(!RUNS)(
    'passes both shipped verifiers on a Case imported from another installation that backfilled it',
    async () => {
      await useInstallation('source')
      const { archive, original } = await backfilledArchive('Elsewhere')

      await useInstallation('local')
      const { newCaseId } = await importCaseArchive(archive)
      const [restored] = listDerivedFilesForCase(newCaseId)
      expect(restored).toMatchObject({
        exhibitId: original.captureId,
        path: join(newCaseId, `${original.captureId}_thumb.jpg`)
      })

      const dir = await exportPackage(newCaseId, 'elsewhere')
      expectInAppPass(dir)
      const run = runVerifyScript(dir)
      expect(run.status, run.output).toBe(0)
      expect(run.output).toContain('verify.sh: PASS')
      expect(run.output).toContain('1 derived file(s) bound to the signed chain')
    }
  )

  // An archive from before Derived Files travelled still imports, and its
  // package still fails on the source's thumbnail, which it never carried.
  // The row's own thumbnail binds; only the source's is reported.
  it.skipIf(!RUNS)(
    'still fails only on the source thumbnail for a version-10 archive of a backfilled source',
    async () => {
      const { archive, original } = await backfilledArchive('Version 10')
      downgradeToVersion10(archive)
      const { newCaseId, report } = await importCaseArchive(archive)
      expect(report.schemaVersion).toBe(10)
      expect(report.verification.overallValid).toBe(true)
      expect(listDerivedFilesForCase(newCaseId)).toEqual([])
      const backfill = await backfillCase(newCaseId, { toolVersion: '0.1.0' })
      expect(backfill.thumbnailsAnchored).toBe(1)
      const dir = await exportPackage(newCaseId, 'version-10')

      const source = `${CAPTURE_PACKAGE_DIRECTORY}/${original.captureId}_thumb.jpg`
      const failures = verifyEvidencePackage(dir)
        .checks.filter((check) => check.status === 'fail')
        .map((check) => check.reason)
      expect(failures).toEqual([
        expect.stringContaining(`${source} is missing from the package`),
        expect.stringContaining(`omits derived file \`thumbnail\` of exhibit ${original.captureId}`)
      ])
      const run = runVerifyScript(dir)
      expect(run.status, run.output).toBe(1)
      expect(run.output).toContain(
        `FAIL [step 5] Exhibit 1, derivation thumbnail: ${source} is missing`
      )
      expect(run.output).toContain('1 derived file(s) bound to the signed chain')
      expect(run.output).toContain('verify.sh: FAIL - 1 check(s) failed, in step(s): 5')
    }
  )

  it.skipIf(!RUNS)(
    "leaves a native Case's packaged Exhibit and Derived File bytes unchanged by archiving it",
    async () => {
      const native = await nativeCase('Archived native', await pngOf({ r: 10, g: 200, b: 120 }))
      await backfillCase(native.caseId, { toolVersion: '0.1.0' })
      const before = packageFiles(await exportPackage(native.caseId, 'before-archive'))
      await exportCaseArchive(native.caseId, join(tempDir, 'native.birdbrain'))
      const after = packageFiles(await exportPackage(native.caseId, 'after-archive'))

      const exhibitBytes = (files: Map<string, Buffer>): Map<string, Buffer> =>
        new Map([...files].filter(([path]) => /^(pages|documents)\//.test(path)))
      expect([...exhibitBytes(before).keys()].sort()).toEqual(
        [
          capturePagePath(native.captureId),
          `${CAPTURE_PACKAGE_DIRECTORY}/${native.captureId}_thumb.jpg`,
          exhibitEntryPath(join(tempDir, 'before-archive'), native.exhibitId)
        ].sort()
      )
      expect(exhibitBytes(after)).toEqual(exhibitBytes(before))
      const derivedFiles = (files: Map<string, Buffer>): unknown =>
        JSON.parse(files.get(PACKAGE_ROOT_FILES.evidenceIndex)!.toString()).exhibits.map(
          (entry: { id: string; derivedFiles: unknown }) => [entry.id, entry.derivedFiles]
        )
      expect(derivedFiles(after)).toEqual(derivedFiles(before))
    }
  )

  it.skipIf(!RUNS)('passes both shipped verifiers on a selection from a renamed Case', async () => {
    const remapped = await remappedCase()
    const dir = await exportPackage(remapped.caseId, 'remapped-selection', {
      captureIds: [remapped.rowCaptureId]
    })

    expectInAppPass(dir)
    const run = runVerifyScript(dir)
    expect(run.status, run.output).toBe(0)
    expect(run.output).toContain('verify.sh: PASS')

    // The signed selection names the capture as the chain does, and the PDF
    // it leaves out is expected absent under the chain's id too.
    const entry = JSON.parse(readFileSync(join(dir, PACKAGE_ROOT_FILES.exportEntry), 'utf-8'))
    expect(entry.scope).toBe('selection')
    expect(entry.captureIds).toEqual([remapped.chainCaptureId])
    expect(existsSync(join(dir, exhibitEntryPath(dir, remapped.chainExhibitId)))).toBe(false)
  })

  // ADR-0059, rule 3: a selection signs confirmed ids only. With the id map gone nothing confirms
  // the renamed Capture's Chain Id, so both kinds of selection refuse and write nothing; a full
  // export signs no list and still goes ahead.
  it.skipIf(!RUNS)(
    'refuses a selection from a renamed Case whose id map is gone, and writes nothing',
    async () => {
      const remapped = await remappedCase()
      const caseDir = join(getStorageRoot(), remapped.caseId)
      rmSync(join(caseDir, IMPORT_ID_MAP_FILENAME))
      const before = readFileSync(join(caseDir, 'manifest.jsonl'))

      for (const exportClass of ['evidence', 'working-copy'] as const) {
        for (const captureIds of [[remapped.rowCaptureId], [remapped.rowExhibitId]]) {
          const name = `unconfirmed-${exportClass}-${captureIds[0]}`
          await expect(
            exportPackage(remapped.caseId, name, { captureIds, exportClass })
          ).rejects.toThrow(UnconfirmedSelection)
          expect(existsSync(join(tempDir, `${name}.zip`))).toBe(false)
        }
      }
      expect(readFileSync(join(caseDir, 'manifest.jsonl'))).toEqual(before)

      const whole = await exportPackage(remapped.caseId, 'unconfirmed-whole')
      const entry = JSON.parse(readFileSync(join(whole, PACKAGE_ROOT_FILES.exportEntry), 'utf-8'))
      expect(entry.scope).toBeUndefined()
      expect(entry.captureIds).toBeUndefined()
    }
  )

  // ADR-0059, rule 6: on a Case whose local Manifest does not verify no rename is confirmed, so a
  // selection of a renamed row refuses with its id map in place, and a row whose own id an entry
  // acquired is signed as before.
  it.skipIf(!RUNS)(
    'refuses a renamed row and signs a native one in a selection from a Case whose Manifest does not verify',
    async () => {
      const remapped = await remappedCase()
      const caseDir = join(getStorageRoot(), remapped.caseId)
      const { capture: native } = await lifecycle.ingest({
        caseId: remapped.caseId,
        url: 'https://example.com/after-import',
        title: 'After the import',
        timestamp: '2026-09-03T10:00:00.000Z',
        stream: Readable.from([
          Buffer.from('<html><body>after the import</body></html>')
        ]) as unknown as ReadableStream<Uint8Array>,
        textContent: 'after the import',
        headers: {},
        browserVersion: '',
        userAgent: '',
        httpStatus: 200,
        operatorId: 'op',
        operatorName: 'Operator local',
        toolVersion: '0.1.0'
      })
      writeChain(
        caseDir,
        chainLines(caseDir).map((line) =>
          line.type === 'timestamp' ? { ...line, timestamp: '2026-09-09T00:00:00.000Z' } : line
        )
      )
      expect(existsSync(join(caseDir, IMPORT_ID_MAP_FILENAME))).toBe(true)

      await expect(
        exportPackage(remapped.caseId, 'broken-renamed', { captureIds: [remapped.rowCaptureId] })
      ).rejects.toThrow(UnconfirmedSelection)
      const dir = await exportPackage(remapped.caseId, 'broken-native', {
        captureIds: [native.id]
      })
      const entry = JSON.parse(readFileSync(join(dir, PACKAGE_ROOT_FILES.exportEntry), 'utf-8'))
      expect(entry.captureIds).toEqual([native.id])
    }
  )

  it.skipIf(!RUNS)(
    'names the Exhibits of a renamed Case in a Working Copy as its package does',
    async () => {
      const remapped = await remappedCase()
      const dir = await exportPackage(remapped.caseId, 'remapped-working-copy', {
        notes: true,
        exportClass: 'working-copy'
      })

      const files = packageFiles(dir)
      const marker = JSON.parse(files.get(WORKING_COPY_MARKER_FILENAME)!.toString())
      expect(marker.captures.map((row: { id: string }) => row.id)).toEqual([
        remapped.chainCaptureId
      ])
      expect(marker.captures[0].pagePath).toBe(capturePagePath(remapped.chainCaptureId))
      expect(files.has(capturePagePath(remapped.chainCaptureId))).toBe(true)
      expect(marker.exhibits.map((row: { id: string }) => row.id)).toEqual([
        remapped.chainExhibitId
      ])
      expect(files.has(marker.exhibits[0].path)).toBe(true)
      for (const [path, bytes] of files) {
        const text = bytes.toString('latin1')
        expect(text.includes(remapped.rowCaptureId), path).toBe(false)
        expect(text.includes(remapped.rowExhibitId), path).toBe(false)
      }
    }
  )

  // A Case that holds one Capture, archived and imported beside itself, so the import gives the
  // Capture's row an id no signed entry carries. A Duplicate made after it names its source by that
  // row id.
  async function importedDuplicate(
    name: string,
    requestFor: (caseId: string) => CompanionAdmissionRequest | LaunchedAdmissionRequest
  ): Promise<{ caseId: string; sourceId: string }> {
    const source = createCase({ name, description: 'imported onto itself' })
    ensureCaseDir(source.id)
    initManifest(join(getStorageRoot(), source.id))
    const admitted = await lifecycle.admit(requestFor(source.id))
    if (!admitted.ok) throw new Error(JSON.stringify(admitted))
    const archive = join(tempDir, `${name}.birdbrain`)
    await exportCaseArchive(source.id, archive)
    const { newCaseId } = await importCaseArchive(archive)
    const [imported] = listCaptures(newCaseId)
    expect(imported.id).not.toBe(admitted.capture.id)
    expect((await lifecycle.duplicate(imported.id)).status).toBe('duplicated')
    return { caseId: newCaseId, sourceId: imported.id }
  }

  // With the source deleted, no row of the Case leads from its row id to its entry.
  async function deleteSource(caseId: string, sourceId: string): Promise<void> {
    await lifecycle.delete(sourceId)
    expect(listCaptures(caseId)).toHaveLength(1)
  }

  // A package document on one read of line-wrapped prose.
  const readFolded = (dir: string, name: string): string =>
    readFileSync(join(dir, name), 'utf-8').replace(/\s+/g, ' ')

  const countInReport = (dir: string, texts: string[]): number[] =>
    texts.map((text) => readFolded(dir, PACKAGE_ROOT_FILES.report).split(text).length - 1)

  // #2380
  it.skipIf(!RUNS)('words an imported companion Capture and a Duplicate of it', async () => {
    const { caseId, sourceId } = await importedDuplicate('Companion', companionRequest)
    const dir = await exportPackage(caseId, 'imported-companion')
    expectInAppPass(dir)
    expect(readFolded(dir, PACKAGE_ROOT_FILES.verifyRunbook)).toContain('has `method: "companion"`')
    for (const name of [PACKAGE_ROOT_FILES.report, PACKAGE_ROOT_FILES.certification]) {
      expect(readFolded(dir, name)).toContain('The method companion names a capture taken through')
    }
    const texts = [
      'taken through the Companion, so no image was pinned',
      'printed after the other files were taken',
      'no network recording ran, because the page had loaded',
      'offered as a set of sources and pinned',
      'printed after network collection stopped',
      'the network recording did not cover this page'
    ]
    expect(countInReport(dir, texts)).toEqual([2, 2, 2, 0, 0, 0])

    await deleteSource(caseId, sourceId)
    const alone = await exportPackage(caseId, 'companion-duplicate-alone')
    expect(countInReport(alone, texts)).toEqual([1, 1, 1, 0, 0, 0])
  })

  it.skipIf(!RUNS)('words an imported launched Capture and a Duplicate of it', async () => {
    const { caseId, sourceId } = await importedDuplicate('Launched', launchedRequest)
    const dir = await exportPackage(caseId, 'imported-launched')
    expectInAppPass(dir)
    const texts = [
      'taken in a browser Birdbrain launched, so no image was pinned',
      'every body the launched browser returned as text',
      'printed after network collection stopped',
      'offered as a set of sources and pinned',
      'or had not arrived when the capture engine stopped waiting for it',
      'the report does not say whether Image Source Pinning ran'
    ]
    expect(countInReport(dir, texts)).toEqual([2, 2, 2, 0, 0, 0])

    await deleteSource(caseId, sourceId)
    const alone = await exportPackage(caseId, 'launched-duplicate-alone')
    expectInAppPass(alone)
    expect(countInReport(alone, texts)).toEqual([1, 1, 1, 0, 0, 0])
  })
})
