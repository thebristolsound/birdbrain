import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import fs, {
  mkdtempSync,
  mkdirSync,
  readdirSync,
  rmSync,
  readFileSync,
  existsSync,
  symlinkSync,
  writeFileSync
} from 'fs'
import { syncBuiltinESMExports } from 'module'
import { dirname, join } from 'path'
import { tmpdir } from 'os'
import { Readable } from 'stream'
import { createHash } from 'crypto'
import { execFileSync } from 'child_process'
import sharp from 'sharp'
import { initDatabase, closeDatabase, getDb } from '@main/services/db/core'
import { createCase, updateCase } from '@main/services/db/caseRepo'
import {
  deleteCapture,
  getCapture,
  insertCapture,
  listCaptures,
  setCaptureTrustedTime
} from '@main/services/db/captureRepo'
import { listExhibits } from '@main/services/db/exhibitRepo'
import { listDerivedFilesForCase } from '@main/services/db/derivedFileRepo'
import { upsertCaseMember } from '@main/services/db/caseMemberRepo'
import { recordDeletedCapture } from '@main/services/db/workingRowRepo'
import { initStorage, ensureCaseDir } from '@main/services/storage'
import { appendFutureEntry } from '../../helpers/futureManifestEntry'
import { defaultCaptureStore } from '@main/services/captureStore'
import * as manifest from '@main/services/manifest'
import * as waybackRefRepo from '@main/services/db/waybackRefRepo'
import { createWaybackRef } from '@main/services/db/waybackRefRepo'
import {
  appendManifestEntry,
  getManifestHead,
  initManifest,
  verifyManifestChain,
  type ChainFileSnapshot,
  type ManifestSnapshot,
  type SharedCaseSnapshot
} from '@main/services/manifest'
import { canonicalStringify, parseTimestampToken } from '@shared/verify'
import { TRUSTED_TIME_LABELS, TRUSTED_TIME_UNNAMED_TSA } from '@shared/trustedTimeDisclosure'
import { ingestMhtmlCapture } from '@main/services/captureLifecycle'
import { createCaptureLifecycle, type CaptureLifecycle } from '@main/services/captureLifecycle'
import { createSelectorLifecycle } from '@main/services/selectorLifecycle'
import {
  verifyCaptures,
  generateReport,
  getExportPreflight,
  resolveDeletedCaptures,
  resolveExportTimeLimits,
  buildNotesMarkdown,
  noteTravelsWithSelection,
  PIN_NOTE_LEFT_OUT,
  PIN_NOTE_LEFT_OUT_FILE,
  resolveRequiredReaderSchemaVersion,
  UnconfirmedSelection
} from '@main/services/export'
import { IpcFailure } from '@main/ipcWrap'
import { resolveToolVersion } from '@main/services/toolVersion'
import { GITHUB_RELEASES_URL, MANIFEST_SCHEMA_VERSION } from '@shared/constants'
import { createNote } from '@main/services/db/noteRepo'
import { saveAnnotations, upsertExhibitPin, upsertPin, deletePin } from '@main/services/annotations'
import { burnAnnotations } from '@main/services/burnAnnotations'
import { buildSyntheticToken } from '../../helpers/timestampFixtures'
import { STORED_LAYER_JSON } from '../../helpers/storedAnnotationShapes'
import { legendRows } from '../../helpers/annotatedCase'
import {
  STATEMENT_UNVERIFIED,
  STATEMENT_VERIFIED,
  folded
} from '../../helpers/operatorStatementText'
import {
  seedMixedKindCase,
  seedUnanchoredDerivedFile,
  type MixedKindCase
} from '../../helpers/mixedKindCase'
import { initSettings, updateSettings } from '@main/services/settings'
import {
  getInstallationId,
  initInstallationId,
  resetInstallationId
} from '@main/services/installationId'
import type { ExportOptions, Note } from '@shared/types'
import type { SharedCaseVerifyResult, TrustedTimeResult } from '@shared/verify'
import { verifyEvidencePackage } from '@shared/verify/evidencePackage'
import {
  ENGINE_ENTRY_FIELDS_WITHOUT_FILES,
  engineEntryFieldsWithOnly,
  seedEngineCapture
} from '../../helpers/captureEngineCapture'
import {
  ENGINE_BOUND_TLS,
  ENGINE_FILES,
  ENGINE_HASHES,
  ENGINE_INVENTORY,
  ENGINE_SCROLL_TO_LOAD
} from '../../helpers/captureEnginePackage'
import { updateRow } from '@main/services/db/dbAdmin'
import { exportCaseArchive, importCaseArchive } from '@main/services/caseArchive'
import { commitStagedFiles, discardStagedFiles, uploadToStaging } from '@main/services/staging'
import {
  PDF_PACKAGE_DIRECTORY,
  TRANSACTION_RECORD_PACKAGE_DIRECTORY,
  lineageChainPath,
  memberChainPath,
  pdfPath,
  transactionRecordPath
} from '../../../src/packages/evidence-package-layout/index'

// Skipped rather than failed when jq is absent: unlike openssl, jq is not a
// keystone proof — it is the convenience command the runbook offers for finding
// unsigned entries, and the fact those entries exist is asserted without it.
const HAS_JQ = (() => {
  try {
    execFileSync('jq', ['--version'], { stdio: 'ignore' })
    return true
  } catch {
    return false
  }
})()

// The exhibit sheets alone. The legend, the scope section and the method section print a state's
// name in every report, so a search of the whole report proves nothing about an exhibit.
function exhibitSheets(report: string): string {
  const sheets = report
    .split('<section class="sheet exhibit">')
    .slice(1)
    .map((sheet) => sheet.split('</section>')[0])
  expect(sheets.length).toBeGreaterThan(0)
  return sheets.join('\n')
}

// The value beside `label` on the report's first exhibit, markup kept and whitespace folded.
function exhibitRow(report: string, label: string): string {
  const [, value] = exhibitSheets(report).match(
    new RegExp(
      `<div class="rail-label">${label}</div>\\s*<div class="rail-value">([\\s\\S]*?)</div>`
    )
  )!
  return value.replace(/\s+/g, ' ')
}

const MATCHES = '<span class="strong">Matches the recorded hash</span>'

// A pre-signing manifest entry: schemaVersion 1, no `signature` key at all.
// Written as the genesis entry because a chain may go v1 -> v2 as the tool was
// upgraded but never back — verifyManifestChain rejects a v1 entry after a
// signed one as a schema downgrade, which is a different finding entirely.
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

const sha256Hex = (bytes: Buffer): string => createHash('sha256').update(bytes).digest('hex')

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

async function ingest(
  caseId: string,
  payload: string,
  url = 'https://example.com',
  title = 'Test',
  screenshot?: Buffer
) {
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
    toolVersion: '0.1.0',
    screenshot
  })
}

const pooledFile = async (caseId: string, dir: string): Promise<string[]> => {
  const source = join(dir, 'pooled.txt')
  writeFileSync(source, 'pooled bytes')
  return (await uploadToStaging(caseId, [source])).map(({ id }) => id)
}

// Takes the Case's rows out of the change log, as for one stored before migration 40 added it, so
// that only the row a case below names can show the Case stored something.
const withoutChangeLog = (caseId: string): void => {
  getDb().prepare('DELETE FROM case_change_log WHERE case_id = ?').run(caseId)
}

const withoutExhibits = (caseId: string): void => {
  getDb().prepare('DELETE FROM exhibits WHERE case_id = ?').run(caseId)
  withoutChangeLog(caseId)
}

// What a Case that had a directory leaves in the database, each in a Case holding nothing else.
const STORED_IN_A_CASE: Array<[string, (caseId: string, dir: string) => Promise<unknown>]> = [
  [
    'a Capture with no Exhibit row',
    async (caseId) => {
      await ingest(caseId, 'page')
      withoutExhibits(caseId)
    }
  ],
  [
    'its only Capture to a deletion',
    async (caseId) => {
      const { capture } = await ingest(caseId, 'page')
      deleteCapture(capture.id)
      expect(listCaptures(caseId)).toEqual([])
      expect(listExhibits(caseId)).toEqual([])
    }
  ],
  [
    'a Capture only the deletion record names',
    async (caseId) => {
      ensureCaseDir(caseId)
      recordDeletedCapture('deleted-capture', caseId)
    }
  ],
  ['a pooled file', pooledFile],
  [
    'an Exhibit with no Capture row',
    async (caseId, dir) => {
      await commitStagedFiles(caseId, await pooledFile(caseId, dir))
      withoutChangeLog(caseId)
    }
  ],
  [
    'a roster',
    async (caseId) => {
      ensureCaseDir(caseId)
      upsertCaseMember({
        caseId,
        installationId: 'owner',
        publicKeyPem: 'key',
        memberCode: 'NK',
        operatorName: 'Owner',
        nodeId: 'node',
        role: 'owner',
        addedAtIndex: 0,
        revokedAtIndex: null
      })
    }
  ]
]

describe('export', () => {
  let tempDir: string
  let caseId: string
  let captureLifecycle: CaptureLifecycle

  beforeEach(async () => {
    tempDir = mkdtempSync(join(tmpdir(), 'bb-export-'))
    initStorage(join(tempDir, 'captures'))
    await initDatabase(':memory:')
    resetInstallationId()
    initInstallationId(tempDir)
    initSettings(tempDir)
    // Default: operator name set so existing tests pass
    updateSettings({ operatorName: 'Test Operator', operatorRole: '', operatorOrganization: '' })

    const c = createCase({ name: 'Export Test Case', description: 'Test case for export' })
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

  it('verifyCaptures marks verified when hash matches', async () => {
    await ingest(caseId, '<html><body>Test content</body></html>')

    const results = await verifyCaptures(listCaptures(caseId), captureLifecycle)
    expect(results).toHaveLength(1)
    expect(results[0].status).toBe('verified')
    expect(results[0].storedHash).toBe(results[0].computedHash)
  })

  it('verifyCaptures marks tampered when file bytes change after ingest', async () => {
    const { capture } = await ingest(caseId, '<html><body>Original</body></html>')
    writeFileSync(join(tempDir, 'captures', capture.mhtmlPath!), 'mutated bytes')

    const results = await verifyCaptures(listCaptures(caseId), captureLifecycle)
    expect(results[0].status).toBe('tampered')
  })

  it('verifyCaptures marks missing when MHTML file is gone', async () => {
    const { capture } = await ingest(caseId, '<html><body>Vanishing</body></html>')
    rmSync(join(tempDir, 'captures', capture.mhtmlPath!))

    const results = await verifyCaptures(listCaptures(caseId), captureLifecycle)
    expect(results[0].status).toBe('missing')
  })

  it('verifyCaptures marks legacy for pre-MHTML HTML captures', async () => {
    insertCapture({
      caseId,
      url: 'https://legacy.example',
      title: 'Legacy',
      hash: 'x'.repeat(64),
      timestamp: '2024-01-01T00:00:00Z'
    })

    const results = await verifyCaptures(listCaptures(caseId), captureLifecycle)
    expect(results[0].status).toBe('legacy')
  })

  it('generates HTML report with audit trail', async () => {
    await ingest(
      caseId,
      '<html><body>Page content</body></html>',
      'https://example.com',
      'Test Page'
    )

    const outputPath = join(tempDir, 'report.html')
    const options: ExportOptions = {
      format: 'html',
      include: {
        captures: true,
        screenshots: false,
        auditTrail: true,
        notes: false,
        annotations: 'none'
      },
      exportClass: 'evidence',
      outputPath
    }

    await generateReport(caseId, options, captureLifecycle)
    expect(existsSync(outputPath)).toBe(true)

    const content = readFileSync(outputPath, 'utf-8')
    expect(content).toContain('Export Test Case')
    // The Operator is the only signer vocabulary (#399): the report names the
    // operator from settings, and the Investigator vestige is gone.
    expect(content).toContain('Test Operator')
    expect(content).not.toContain('Investigator')
    expect(content).toContain('example.com')
    expect(content).toContain('Birdbrain')
    expect(content).toContain('Exhibit index and verification results')
    expect(exhibitRow(content, 'Integrity at verification')).toContain(MATCHES)
  })

  it('reports chain captures the package does not contain rather than omitting them', async () => {
    const { capture } = await ingest(
      caseId,
      '<html><body>Packaged evidence</body></html>',
      'https://example.com/packaged',
      'Packaged Page'
    )

    // A capture entry signed into the chain whose row and files are gone, with no
    // deletion entry to account for it — the state the pipeline self-test used to
    // leave behind (#580). The chain claims two captures; the package holds one.
    appendManifestEntry(join(tempDir, 'captures', caseId), {
      type: 'capture',
      captureId: 'orphan-capture-id',
      caseId,
      url: 'birdbrain://pipeline-test',
      timestamp: '2026-04-05T12:00:00.000Z',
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
          screenshots: false,
          auditTrail: true,
          notes: false,
          annotations: 'none'
        },
        exportClass: 'evidence',
        outputPath
      },
      captureLifecycle
    )

    const entries = readStoredZipEntries(outputPath)
    const evidence = JSON.parse(entries.get('evidence.json')!.toString('utf-8')) as {
      warnings: { unreconciledChainCaptureCount: number; unreconciledChainCaptureIds: string[] }
      captures: Array<{ id: string }>
    }

    expect(evidence.warnings.unreconciledChainCaptureCount).toBe(1)
    expect(evidence.warnings.unreconciledChainCaptureIds).toEqual(['orphan-capture-id'])
    expect(evidence.captures.map((c) => c.id)).toEqual([capture.id])
  })

  it('attributes an unreconciled entry to the self-test cleanup, not to a version (#1185)', async () => {
    await ingest(
      caseId,
      '<html><body>Packaged evidence</body></html>',
      'https://example.com/packaged',
      'Packaged Page'
    )
    appendManifestEntry(join(tempDir, 'captures', caseId), {
      type: 'capture',
      captureId: 'orphan-capture-id',
      caseId,
      url: 'birdbrain://pipeline-test',
      timestamp: '2026-04-05T12:00:00.000Z',
      contentHash: createHash('sha256').update('orphan').digest('hex'),
      sizeBytes: 0,
      operatorId: 'op',
      operatorName: 'Test Operator',
      toolVersion: '0.1.0'
    })

    // Folded, because the source wraps its sentences: a phrase looked for in the raw
    // document can be missed across a line break. The tags stay, so the markup is pinned too.
    const fold = (html: string): string => html.replace(/\s+/g, ' ').trim()

    for (const format of ['zip', 'html'] as const) {
      const outputPath = join(tempDir, `self-test-cause.${format}`)
      await generateReport(
        caseId,
        {
          format,
          include: {
            captures: true,
            screenshots: false,
            auditTrail: true,
            notes: false,
            annotations: 'none'
          },
          exportClass: 'evidence',
          outputPath
        },
        captureLifecycle
      )
      const report =
        format === 'zip'
          ? readStoredZipEntries(outputPath).get('report.html')!.toString('utf-8')
          : readFileSync(outputPath, 'utf-8')

      const causes = [...report.matchAll(/<p>([\s\S]*?)<\/p>/g)]
        .map((match) => fold(match[1]))
        .filter((html) => html.startsWith('The known cause'))
      expect(causes, format).toEqual([
        "The known cause is the cleanup of Birdbrain's own capture-pipeline self-test, which in " +
          'earlier versions could leave a <code>capture</code> entry with no matching ' +
          "<code>deletion</code> entry. The self-test no longer writes to an investigator's case. " +
          'The entries it left carry the URL <code>birdbrain://pipeline-test</code>. An entry with ' +
          'any other URL is not accounted for by that explanation and should be treated as a gap.'
      ])
      expect(fold(report), format).not.toContain('versions before')
      expect(fold(report), format).not.toContain('this fix')
    }
  })

  it('does not report a chain capture that carries a matching deletion entry', async () => {
    const { capture } = await ingest(
      caseId,
      '<html><body>Deleted evidence</body></html>',
      'https://example.com/deleted',
      'Deleted Page'
    )
    await captureLifecycle.delete(capture.id, 'pipeline-test')

    const outputPath = join(tempDir, 'deleted-evidence.zip')
    await generateReport(
      caseId,
      {
        format: 'zip',
        include: {
          captures: true,
          screenshots: false,
          auditTrail: true,
          notes: false,
          annotations: 'none'
        },
        exportClass: 'evidence',
        outputPath
      },
      captureLifecycle
    )

    const entries = readStoredZipEntries(outputPath)
    const evidence = JSON.parse(entries.get('evidence.json')!.toString('utf-8')) as {
      warnings: { unreconciledChainCaptureCount: number }
    }
    const manifest = entries.get('manifest.jsonl')!.toString('utf-8')

    expect(manifest).toContain('"reason":"pipeline-test"')
    expect(evidence.warnings.unreconciledChainCaptureCount).toBe(0)
  })

  // #608: the dialog counts the Captures with a recorded deletion and names their sites. The
  // number evidence.json carries leaves those Captures out, and stays as it is.
  it('counts recorded deletions and their sites in preflight, apart from evidence.json', async () => {
    expect(getExportPreflight(caseId).deletedCaptures).toEqual({
      status: 'read',
      count: 0,
      sites: []
    })

    const urls = [
      'https://ferrylog.example/crew',
      'https://ferrylog.example/notices/2026-11?page=3',
      'https://user:secret@harborboard.example:8443/members/dana',
      'https://example.com/kept'
    ]
    const ingested = []
    for (const [i, url] of urls.entries()) {
      ingested.push((await ingest(caseId, `<html><body>${i}</body></html>`, url, `P${i}`)).capture)
    }
    for (const capture of ingested.slice(0, 3)) {
      await captureLifecycle.delete(capture.id, 'operator')
    }

    const preflight = getExportPreflight(caseId)
    expect(preflight.deletedCaptures).toEqual({
      status: 'read',
      count: 3,
      sites: [
        { site: 'ferrylog.example', count: 2 },
        { site: 'harborboard.example', count: 1 }
      ]
    })
    // Hosts only: no path, query, port or credentials of any address leaves the read.
    expect(JSON.stringify(preflight)).not.toMatch(/crew|notices|members|secret|8443|page=3/)
    // A selection does not narrow it: every export that carries the Manifest carries all of it.
    expect(getExportPreflight(caseId, [ingested[3].id]).deletedCaptures).toEqual(
      preflight.deletedCaptures
    )
    expect(preflight).toMatchObject({ captureCount: 1 })

    const outputPath = join(tempDir, 'deleted-sites.zip')
    await generateReport(
      caseId,
      {
        format: 'zip',
        include: {
          captures: true,
          screenshots: false,
          auditTrail: true,
          notes: false,
          annotations: 'none'
        },
        exportClass: 'evidence',
        outputPath
      },
      captureLifecycle
    )
    const evidence = JSON.parse(
      readStoredZipEntries(outputPath).get('evidence.json')!.toString('utf-8')
    ) as { warnings: { unreconciledChainCaptureCount: number } }
    expect(evidence.warnings.unreconciledChainCaptureCount).toBe(0)
  })

  it('reports deleted Captures as unreadable, not zero, when the Case directory lost its Manifest', async () => {
    await ingest(caseId, 'page')
    rmSync(join(tempDir, 'captures', caseId, 'manifest.jsonl'))

    expect(getExportPreflight(caseId).deletedCaptures).toEqual({ status: 'unreadable' })
  })

  // Review finding on #2400: creating a Case writes no directory and no Manifest, so a new
  // Case has nothing to count and must not read as a failed count.
  it('counts no deleted Captures for a new Case, which has no Case directory yet', () => {
    const fresh = createCase({ name: 'Fresh' })
    expect(existsSync(join(tempDir, 'captures', fresh.id))).toBe(false)

    expect(getExportPreflight(fresh.id).deletedCaptures).toEqual({
      status: 'read',
      count: 0,
      sites: []
    })
  })

  // Review finding on #2400: pooling a file creates the Case directory and writes no Manifest,
  // so a new Case holding only the pool has nothing to count either.
  it('counts no deleted Captures for a new Case holding only the Staging Pool', async () => {
    const fresh = createCase({ name: 'Pooled' })
    const source = join(tempDir, 'pooled.pdf')
    writeFileSync(source, '%PDF-1.4 pooled')
    const [pooled] = await uploadToStaging(fresh.id, [source])
    const caseDir = join(tempDir, 'captures', fresh.id)
    expect(existsSync(join(caseDir, 'manifest.jsonl'))).toBe(false)
    const none = { status: 'read', count: 0, sites: [] }

    expect(getExportPreflight(fresh.id).deletedCaptures).toEqual(none)

    // Discarding the file leaves the empty pool behind, still with nothing to count.
    expect(await discardStagedFiles(fresh.id, [pooled.id])).toEqual({ discarded: [pooled.id] })
    expect(getExportPreflight(fresh.id).deletedCaptures).toEqual(none)

    // Any other file beside the pool makes a missing Manifest unreadable again.
    writeFileSync(join(caseDir, 'stray.mhtml'), '')
    expect(getExportPreflight(fresh.id).deletedCaptures).toEqual({ status: 'unreadable' })
  })

  // The maintainer's ruling of 2026-12-27 on #2444: with no Manifest, empty folders and the
  // files a system file browser writes are nothing to count, and any other item still is.
  describe('for a Case folder with no Manifest (#2444)', () => {
    const none = { status: 'read', count: 0, sites: [] }
    const unreadable = { status: 'unreadable' }
    let id: string
    let caseDir: string

    // Writes each path into the Case folder. One that ends in a slash is an empty folder.
    const hold = (paths: readonly string[]): void => {
      for (const path of paths) {
        const target = join(caseDir, path)
        mkdirSync(path.endsWith('/') ? target : dirname(target), { recursive: true })
        if (!path.endsWith('/')) writeFileSync(target, 'x')
      }
    }

    beforeEach(() => {
      id = createCase({ name: 'No Manifest' }).id
      caseDir = ensureCaseDir(id)
    })

    it.each([
      ['nothing', []],
      ['an empty Staging Pool and .DS_Store', ['staging/', '.DS_Store']],
      ['a pooled file and .DS_Store', ['staging/pooled.pdf', '.DS_Store']],
      ['an empty folder', ['documents/']],
      ['a pooled file and an empty folder', ['staging/pooled.pdf', 'documents/']],
      ['each system file', ['.DS_Store', 'Thumbs.db', 'desktop.ini']],
      ['system files in another letter case', ['.ds_store', 'THUMBS.DB', 'Desktop.ini']],
      ['folders that hold only empty folders', ['images/a/b/', 'images/c/']],
      ['a system file inside nested folders', ['images/a/Thumbs.db', 'images/.DS_Store']],
      ['an empty folder with the name of a system file', ['.DS_Store/']]
    ])('counts no deleted Captures when it holds %s', (_, paths) => {
      hold(paths)

      expect(getExportPreflight(id).deletedCaptures).toEqual(none)
    })

    // The known answer: a Case that lost its Manifest and kept a file is reported, never zero.
    it.each([
      ['a file', ['page.mhtml']],
      ['a file beside the pool and a system file', ['staging/', '.DS_Store', 'page.mhtml']],
      ['a file inside a folder', ['documents/lease.pdf']],
      ['a file inside nested folders', ['documents/a/b/lease.pdf', 'documents/.DS_Store']],
      ['a file parked by a delete', ['.pending-delete/capture/page.mhtml']],
      ['a file whose name only starts as a system file does', ['.DS_Store.pdf']],
      ['a file inside a folder with the name of a system file', ['Thumbs.db/lease.pdf']],
      ['a file in a staging folder that is not the pool', ['documents/staging/lease.pdf']],
      ['a file with the name of the pool', ['staging']]
    ])('is unreadable when it holds %s', (_, paths) => {
      hold(paths)

      expect(getExportPreflight(id).deletedCaptures).toEqual(unreadable)
    })

    it.each([
      ['an empty folder', 'link'],
      ['an empty folder, named as a system file', '.DS_Store'],
      ['an empty folder, named as the pool', 'staging'],
      ['an empty folder, inside a folder', 'documents/link']
    ])('is unreadable when it holds a symbolic link to %s', (_, name) => {
      const target = join(tempDir, 'link-target')
      mkdirSync(target)
      hold(['documents/'])
      symlinkSync(target, join(caseDir, name), 'junction')

      expect(getExportPreflight(id).deletedCaptures).toEqual(unreadable)
    })

    it('is unreadable when the Case folder is a symbolic link to nothing', () => {
      rmSync(caseDir, { recursive: true })
      symlinkSync(join(tempDir, 'gone'), caseDir, 'junction')

      expect(getExportPreflight(id).deletedCaptures).toEqual(unreadable)
    })

    // Permissions cannot stage this: they do not stop root, which the tests can run as.
    it.each([
      ['the Case folder', ''],
      ['a folder inside it', 'documents']
    ])('is unreadable when %s cannot be listed', (_, refused) => {
      hold(['documents/'])
      const real = fs.readdirSync
      vi.spyOn(fs, 'readdirSync').mockImplementation(((path: string, options: never) => {
        if (path === join(caseDir, refused)) {
          throw Object.assign(new Error('EACCES: permission denied, scandir'), { code: 'EACCES' })
        }
        return real(path, options)
      }) as never)
      syncBuiltinESMExports()
      try {
        expect(getExportPreflight(id).deletedCaptures).toEqual(unreadable)
      } finally {
        vi.mocked(fs.readdirSync).mockRestore()
        syncBuiltinESMExports()
      }
    })

    // The ruling counts a folder of empty folders as empty, the one a delete leaves included.
    it('counts none when every Capture was deleted and then the Manifest was lost', async () => {
      const { capture } = await ingest(id, 'page')
      await captureLifecycle.delete(capture.id, 'operator')
      expect(getExportPreflight(id).deletedCaptures).toMatchObject({ status: 'read', count: 1 })

      rmSync(join(caseDir, 'manifest.jsonl'))

      expect(readdirSync(caseDir)).toEqual(['.pending-delete'])
      expect(getExportPreflight(id).deletedCaptures).toEqual(none)
    })

    it('reads the Manifest when there is one, whatever else the folder holds', async () => {
      const { capture } = await ingest(id, 'page', 'https://a.example/page')
      await captureLifecycle.delete(capture.id, 'operator')
      hold(['documents/lease.pdf', '.DS_Store', 'images/', 'page.mhtml'])

      expect(getExportPreflight(id).deletedCaptures).toEqual({
        status: 'read',
        count: 1,
        sites: [{ site: 'a.example', count: 1 }]
      })
    })
  })

  // The maintainer's ruling of 2026-12-27 on #2438: the count covers every chain the export
  // carries, and one that cannot be read leaves no count to show. The chains are written as text,
  // so each test states the lines it reads; sharedCaseExport.test.ts counts over signed chains.
  describe('over every chain the export carries (#2438)', () => {
    const PEER = 'installation-peer'
    const THIRD = 'installation-third'
    const SOURCE = 'source-case'
    const unreadable = { status: 'unreadable' }
    let dir: string
    let self: string

    const captured = (captureId: string, site: string, inCase = caseId) => ({
      type: 'capture',
      captureId,
      caseId: inCase,
      url: `https://${site}/private/path?q=1`
    })
    const deleted = (captureId: string, inCase = caseId) => ({
      type: 'deletion',
      captureId,
      caseId: inCase
    })
    const added = (memberInstallationId: string, inCase = caseId) => ({
      type: 'member-add',
      memberInstallationId,
      caseId: inCase
    })
    const revoked = (memberInstallationId: string) => ({
      type: 'member-revoke',
      memberInstallationId,
      caseId
    })
    const merged = (installationId: string, inCase = caseId) => ({
      type: 'merge',
      heads: [{ installationId }],
      caseId: inCase
    })

    const write = (path: string, ...lines: Array<object | string>): void => {
      mkdirSync(dirname(join(dir, path)), { recursive: true })
      const text = lines.map((line) => (typeof line === 'string' ? line : JSON.stringify(line)))
      writeFileSync(join(dir, path), text.map((line) => `${line}\n`).join(''))
    }
    const own = (...entries: object[]): void =>
      write('manifest.jsonl', ...entries.map((entry) => ({ operatorId: self, ...entry })))
    const member = memberChainPath(PEER)
    const lineage = lineageChainPath(SOURCE, PEER)
    const counted = () => getExportPreflight(caseId).deletedCaptures

    beforeEach(() => {
      dir = join(tempDir, 'captures', caseId)
      self = getInstallationId()
    })

    it("counts a deletion in another member's chain", () => {
      own(captured('a', 'a.example'), deleted('a'))
      write(member, captured('b', 'b.example'), deleted('b'), captured('kept', 'kept.example'))

      expect(counted()).toEqual({
        status: 'read',
        count: 2,
        sites: [
          { site: 'a.example', count: 1 },
          { site: 'b.example', count: 1 }
        ]
      })
      // Hosts only, whichever chain an address comes from.
      expect(JSON.stringify(counted())).not.toMatch(/private|path|q=1/)
    })

    it('counts a deletion in a chain kept from an earlier Case', () => {
      own(captured('a', 'a.example'))
      write(lineage, captured('b', 'b.example', SOURCE), deleted('b', SOURCE))

      expect(counted()).toEqual({
        status: 'read',
        count: 1,
        sites: [{ site: 'b.example', count: 1 }]
      })
    })

    it('counts both kinds of chain together, and the same in a selection', () => {
      own(captured('a', 'a.example'), deleted('a'))
      write(member, captured('b', 'b.example'), deleted('b'))
      write(memberChainPath(THIRD), captured('c', 'b.example'), deleted('c'))
      write(lineage, captured('d', 'd.example', SOURCE), deleted('d', SOURCE))
      const all = {
        status: 'read',
        count: 4,
        sites: [
          { site: 'b.example', count: 2 },
          { site: 'a.example', count: 1 },
          { site: 'd.example', count: 1 }
        ]
      }

      expect(counted()).toEqual(all)
      expect(getExportPreflight(caseId, []).deletedCaptures).toEqual(all)
    })

    it('counts a deletion two chains of one Case record once', () => {
      own(captured('a', 'a.example'), deleted('a'))
      write(member, deleted('a'))
      write(lineage, captured('b', 'b.example', SOURCE), deleted('b', SOURCE))
      write(lineageChainPath(SOURCE, THIRD), deleted('b', SOURCE))

      expect(counted()).toMatchObject({ status: 'read', count: 2 })
    })

    it('counts one id deleted in two Cases twice, each with the site its own Case names', () => {
      own(captured('a', 'here.example'), deleted('a'))
      write(lineage, captured('a', 'there.example', SOURCE), deleted('a', SOURCE))

      expect(counted()).toEqual({
        status: 'read',
        count: 2,
        sites: [
          { site: 'here.example', count: 1 },
          { site: 'there.example', count: 1 }
        ]
      })
    })

    it('finds the site when another chain of the Case holds the capture entry', () => {
      own(captured('a', 'a.example'), deleted('b'))
      write(member, captured('b', 'b.example'), deleted('a'))

      expect(counted()).toEqual({
        status: 'read',
        count: 2,
        sites: [
          { site: 'a.example', count: 1 },
          { site: 'b.example', count: 1 }
        ]
      })
    })

    it("takes the site from the Manifest when a member's chain names another", () => {
      own(captured('a', 'own.example'), deleted('a'))
      write(member, captured('a', 'peer.example'))

      expect(counted()).toEqual({
        status: 'read',
        count: 1,
        sites: [{ site: 'own.example', count: 1 }]
      })
    })

    // A copied Case holds the Captures it brought, whose entries name the earlier Case.
    it.each([
      ["this installation's chain", 'manifest.jsonl'],
      ['a chain kept from it', lineage]
    ])('finds the site of a Capture that %s says an earlier Case captured', (_, path) => {
      const entry = captured('a', 'a.example', SOURCE)
      const history = path === 'manifest.jsonl' ? [entry] : []
      own(...history, { type: 'import', caseId }, deleted('a'))
      if (path !== 'manifest.jsonl') write(path, entry)

      expect(counted()).toEqual({
        status: 'read',
        count: 1,
        sites: [{ site: 'a.example', count: 1 }]
      })
    })

    describe.each([
      ["this installation's chain", 'manifest.jsonl'],
      ["another member's chain", member],
      ['a chain kept from an earlier Case', lineage]
    ])('for %s', (_, path) => {
      beforeEach(() => {
        own(captured('a', 'a.example'), deleted('a'))
        write(member, captured('b', 'b.example'), deleted('b'))
        write(lineage, captured('c', 'c.example', SOURCE), deleted('c', SOURCE))
        expect(counted()).toMatchObject({ status: 'read', count: 3 })
      })

      it.each([
        ['is not JSON', 'not json'],
        ['is cut short', '{"type":"deletion","captureId":"z"'],
        ['is null', 'null'],
        ['is an array', '[]'],
        ['is a number', '7'],
        ['is a string', '"deletion"']
      ])('is unreadable, with no partial count, when a line of it %s', (_, line) => {
        const text = readFileSync(join(dir, path), 'utf-8')
        writeFileSync(join(dir, path), `${line}\n${text}`)

        expect(counted()).toEqual(unreadable)
      })

      it('reads past the blank lines in it', () => {
        writeFileSync(join(dir, path), `\n${readFileSync(join(dir, path), 'utf-8')}\n  \n`)

        expect(counted()).toMatchObject({ status: 'read', count: 3 })
      })
    })

    // A folder where the file belongs: it is listed, and reading it throws. The preflight as a
    // whole still answers, so the other things the dialog states are not lost. This installation's
    // chain fails the whole preflight instead, as the test after this group shows.
    it.each([
      ["another member's chain", member],
      ['a chain kept from an earlier Case', lineage]
    ])('is unreadable when %s cannot be opened', (_, path) => {
      own(deleted('a'))
      mkdirSync(join(dir, path), { recursive: true })

      expect(getExportPreflight(caseId)).toMatchObject({
        captureCount: 0,
        deletedCaptures: unreadable,
        carriesOtherManifests: true
      })
    })

    // What the dialog words its notice by: one Manifest, or several.
    it('says whether the export carries a Manifest besides this one', () => {
      const several = () => getExportPreflight(caseId).carriesOtherManifests

      // The one Manifest, and a Case that has none yet.
      own(captured('a', 'a.example'), deleted('a'))
      expect(several()).toBe(false)
      expect(getExportPreflight(createCase({ name: 'Fresh' }).id).carriesOtherManifests).toBe(false)

      // A missing chain goes out with no export, so it adds none.
      own(added(self), added(PEER), deleted('a'))
      expect(getExportPreflight(caseId)).toMatchObject({
        deletedCaptures: unreadable,
        carriesOtherManifests: false
      })

      write(member)
      expect(several()).toBe(true)
      expect(getExportPreflight(caseId, []).carriesOtherManifests).toBe(true)

      rmSync(join(dir, member))
      write(lineage)
      expect(several()).toBe(true)

      // Without the Manifest itself, the kept chain is still there.
      rmSync(join(dir, 'manifest.jsonl'))
      expect(several()).toBe(true)
    })

    describe('when a chain the roster names is missing', () => {
      const inDatabase = (installationId: string, revokedAtIndex: number | null = null): void => {
        upsertCaseMember({
          caseId,
          installationId,
          publicKeyPem: `key of ${installationId}`,
          memberCode: installationId === self ? 'ME' : 'PE',
          operatorName: 'Robin',
          nodeId: 'node',
          role: 'member',
          addedAtIndex: 1,
          revokedAtIndex
        })
      }

      it("is unreadable for a member the Owner's chain adds", () => {
        own(added(self), added(PEER), deleted('a'))
        expect(counted()).toEqual(unreadable)

        // A member that wrote nothing yet has an empty chain, which is not a missing one.
        write(member)
        expect(counted()).toMatchObject({ status: 'read', count: 1 })
      })

      it("reads the roster in another member's chain, the Owner's here", () => {
        own(deleted('a'))
        write(member, added(PEER), added(self), added(THIRD))
        expect(counted()).toEqual(unreadable)

        write(memberChainPath(THIRD))
        expect(counted()).toMatchObject({ status: 'read', count: 1 })
      })

      it('asks for no other chain of this installation, which has written nothing yet', () => {
        own()
        inDatabase(self)
        write(member, added(PEER), added(self), deleted('a'))

        expect(counted()).toMatchObject({ status: 'read', count: 1 })
      })

      // The Owner's chain is the roster, so its loss shows in what this installation merged.
      it("is unreadable when the Owner's own chain is the missing one", () => {
        own(deleted('a'), merged(PEER))
        expect(counted()).toEqual(unreadable)

        write(member, added(PEER), added(self))
        expect(counted()).toMatchObject({ status: 'read', count: 1 })
      })

      it('is unreadable for a member only the database names', () => {
        own(deleted('a'))
        inDatabase(self)
        inDatabase(PEER)
        expect(counted()).toEqual(unreadable)

        write(member)
        expect(counted()).toMatchObject({ status: 'read', count: 1 })
      })

      // The Owner never held a chain of a member it revoked before merging anything from them, and
      // package verification does not ask for one either.
      it('asks for no chain of a member revoked before any merge, and for one revoked after', () => {
        inDatabase(PEER, 2)
        own(deleted('a'))
        expect(counted()).toMatchObject({ status: 'read', count: 1 })

        own(added(self), added(PEER), revoked(PEER), deleted('a'))
        expect(counted()).toMatchObject({ status: 'read', count: 1 })

        own(added(self), added(PEER), merged(PEER), revoked(PEER), deleted('a'))
        expect(counted()).toEqual(unreadable)
      })

      // On a member's installation the Owner's merges are in the Owner's chain, not the Manifest.
      it("asks a member's copy for a revoked member's chain only if the Owner merged it", () => {
        own(deleted('a'), merged(PEER))
        const roster = [added(PEER), added(self), added(THIRD)]
        write(member, ...roster, revoked(THIRD))
        expect(counted()).toMatchObject({ status: 'read', count: 1 })

        // Another member can have merged a chain the Owner never did. Sync stores none of it here.
        write(member, ...roster, added('installation-fourth'), revoked(THIRD))
        write(memberChainPath('installation-fourth'), merged(THIRD))
        expect(counted()).toMatchObject({ status: 'read', count: 1 })

        write(member, ...roster, merged(THIRD), revoked(THIRD))
        expect(counted()).toEqual(unreadable)

        write(memberChainPath(THIRD), deleted('b'))
        expect(counted()).toMatchObject({ status: 'read', count: 2 })
      })

      it('is unreadable for a member of an earlier Case, whose Owner the copy continues', () => {
        const history = [
          { ...added('source-owner', SOURCE), operatorId: 'source-owner' },
          { ...added(PEER, SOURCE), operatorId: 'source-owner' }
        ]
        own(...history, { type: 'import', caseId }, deleted('a'))
        // The same installation's chain in this Case is not its chain in the earlier one.
        write(member)
        expect(counted()).toEqual(unreadable)

        write(lineage)
        expect(counted()).toMatchObject({ status: 'read', count: 1 })
      })
    })
  })

  it('fails the preflight, rather than counting zero, when the Manifest cannot be read', () => {
    // A directory where the file belongs: it exists, and reading it throws.
    const manifestPath = join(tempDir, 'captures', caseId, 'manifest.jsonl')
    rmSync(manifestPath)
    mkdirSync(manifestPath)

    expect(() => getExportPreflight(caseId)).toThrow(/EISDIR/)
  })

  it('generates a self-contained evidence ZIP with manifest, report, keys, and captures', async () => {
    const { capture } = await ingest(
      caseId,
      '<html><body>Packaged evidence</body></html>',
      'https://example.com/evidence',
      'Evidence Page'
    )
    // A real DigiCert token, but over the digest in content-hash.txt rather
    // than this capture's — so it attests other content and is no stamp for it.
    // Its certificates are still gathered into tsa-intermediates.pem, which is
    // what the count below reads (#1108).
    const token = readFileSync(join(process.cwd(), 'tests/fixtures/timestamp/digicert-token.der'))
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
        screenshots: false,
        auditTrail: true,
        notes: false,
        annotations: 'none'
      },
      exportClass: 'evidence',
      outputPath
    }

    await generateReport(caseId, options, captureLifecycle)
    const entries = readStoredZipEntries(outputPath)

    expect(entries.has('evidence.json')).toBe(true)
    expect(entries.has('manifest.jsonl')).toBe(true)
    expect(entries.has('report.html')).toBe(true)
    expect(entries.has('signing-public-key.pem')).toBe(true)
    expect(entries.has('tsa-root.pem')).toBe(true)
    expect(entries.has('tsa-intermediates.pem')).toBe(true)
    expect(entries.has(`pages/${capture.id}.mhtml`)).toBe(true)
    expect(entries.has(`timestamps/${capture.id}.tst`)).toBe(false)
    expect(
      entries
        .get('tsa-root.pem')!
        .toString('utf-8')
        .match(/BEGIN CERTIFICATE/g)?.length
    ).toBe(1)
    expect(
      entries
        .get('tsa-intermediates.pem')!
        .toString('utf-8')
        .match(/BEGIN CERTIFICATE/g)?.length
    ).toBeGreaterThan(1)

    const manifest = entries.get('manifest.jsonl')!.toString('utf-8')
    expect(manifest).toContain('"type":"capture"')
    expect(manifest).toContain('"signature"')

    const evidence = JSON.parse(entries.get('evidence.json')!.toString('utf-8')) as {
      captures: Array<{
        id: string
        mhtmlPath: string
        mhtmlSha256: string
        trustedTime: string
        timestampTokenPaths: string[]
      }>
      verificationMaterials: { manifestPath: string; signingPublicKeyPath: string }
      warnings: { unstampedCaptureCount: number }
    }

    const mhtml = entries.get(`pages/${capture.id}.mhtml`)!
    expect(evidence.verificationMaterials.manifestPath).toBe('manifest.jsonl')
    expect(evidence.verificationMaterials.signingPublicKeyPath).toBe('signing-public-key.pem')
    expect(evidence.warnings.unstampedCaptureCount).toBe(1)
    expect(evidence.captures[0]).toMatchObject({
      id: capture.id,
      mhtmlPath: `pages/${capture.id}.mhtml`,
      mhtmlSha256: createHash('sha256').update(mhtml).digest('hex'),
      trustedTime: 'pending',
      // Unstamped and cites nothing: the token the manifest carries does not
      // bind this capture, so the package encloses no token file for it and
      // the index names none (#1108).
      timestampTokenPaths: []
    })
  })

  it('records a signed, hash-chained export entry on the case manifest (#124)', async () => {
    await ingest(caseId, '<html><body>Audited export</body></html>', 'https://example.com', 'A')

    const caseDir = join(tempDir, 'captures', caseId)
    const headBefore = getManifestHead(caseDir)

    const outputPath = join(tempDir, 'audited-evidence.zip')
    const options: ExportOptions = {
      format: 'zip',
      include: {
        captures: true,
        screenshots: false,
        auditTrail: true,
        notes: false,
        annotations: 'none'
      },
      exportClass: 'evidence',
      outputPath
    }
    await generateReport(caseId, options, captureLifecycle)

    const manifest = readFileSync(join(caseDir, 'manifest.jsonl'), 'utf-8')
      .split('\n')
      .filter((l) => l.trim().length > 0)
      .map((l) => JSON.parse(l) as Record<string, unknown>)

    const exportEntries = manifest.filter((e) => e.type === 'export')
    expect(exportEntries).toHaveLength(1)
    const entry = exportEntries[0]

    expect(entry.caseId).toBe(caseId)
    expect(entry.operatorId).toBe(getInstallationId())
    expect(entry.operatorName).toBe('Test Operator')
    expect(typeof entry.packageHash).toBe('string')
    expect((entry.packageHash as string).length).toBe(64)
    expect(typeof entry.timestamp).toBe('string')
    expect(entry.verificationResult).toMatchObject({
      overallValid: true,
      captureCount: 1,
      verifiedCount: 1,
      tamperedCount: 0,
      missingCount: 0
    })

    // Signed + chained to the prior head.
    expect(typeof entry.signature).toBe('string')
    expect((entry.signature as string).length).toBeGreaterThan(0)
    expect(entry.index).toBe(headBefore.nextIndex)
    expect(entry.prevHash).toBe(headBefore.prevHash)

    // The whole chain (capture + export) still verifies.
    expect(verifyManifestChain(caseDir).valid).toBe(true)

    // The export entry's packageHash matches sha256(canonicalStringify(sortedArtifacts))
    // recomputed from the bundled evidence.json artifact list.
    const entries = readStoredZipEntries(outputPath)
    const evidence = JSON.parse(entries.get('evidence.json')!.toString('utf-8')) as {
      artifacts: Array<{ path: string; sha256: string; sizeBytes: number }>
    }
    const sorted = [...evidence.artifacts].sort((a, b) =>
      a.path < b.path ? -1 : a.path > b.path ? 1 : 0
    )
    const expectedHash = createHash('sha256')
      .update(canonicalStringify(sorted), 'utf-8')
      .digest('hex')
    expect(entry.packageHash).toBe(expectedHash)
  })

  // A reader compares the printed head with the chain, so both documents must print its last hash.
  it('prints the head hash of the enclosed chain in the report and the certification', async () => {
    await ingest(caseId, '<html><body>First</body></html>', 'https://example.com/1', 'First')
    await ingest(caseId, '<html><body>Second</body></html>', 'https://example.com/2', 'Second')

    const outputPath = join(tempDir, 'head-evidence.zip')
    await generateReport(
      caseId,
      {
        format: 'zip',
        include: {
          captures: true,
          screenshots: false,
          auditTrail: true,
          notes: false,
          annotations: 'none'
        },
        exportClass: 'evidence',
        outputPath
      },
      captureLifecycle
    )

    const entries = readStoredZipEntries(outputPath)
    const { prevHash } = JSON.parse(entries.get('export-entry.json')!.toString('utf-8')) as {
      prevHash: string
    }
    expect(prevHash).toMatch(/^[0-9a-f]{64}$/)
    for (const [name, label] of [
      ['report.html', 'Manifest head at generation'],
      ['certification.html', 'Manifest head at export']
    ]) {
      const text = entries
        .get(name)!
        .toString('utf-8')
        .replace(/<[^>]+>/g, ' ')
        .replace(/\s+/g, ' ')
      const printed = text.slice(text.indexOf(label)).match(/[0-9a-f]{64}/)?.[0]
      expect(printed, name).toBe(prevHash)
    }
  })

  // #398: the export entry's signed line ships inside the package it records,
  // outside `artifacts` and outside packageHash, exactly like evidence.json.
  it('ships the signed export entry as export-entry.json, outside artifacts and packageHash', async () => {
    await ingest(caseId, '<html><body>Entry shipped</body></html>', 'https://example.com', 'E')

    const caseDir = join(tempDir, 'captures', caseId)
    const outputPath = join(tempDir, 'entry-evidence.zip')
    await generateReport(
      caseId,
      {
        format: 'zip',
        include: {
          captures: true,
          screenshots: false,
          auditTrail: true,
          notes: false,
          annotations: 'none'
        },
        exportClass: 'evidence',
        outputPath
      },
      captureLifecycle
    )

    const entries = readStoredZipEntries(outputPath)
    const exportEntryText = entries.get('export-entry.json')!.toString('utf-8')
    const bundledManifest = entries.get('manifest.jsonl')!.toString('utf-8')

    // Byte fidelity: the live manifest IS the bundled copy plus this line.
    expect(readFileSync(join(caseDir, 'manifest.jsonl'), 'utf-8')).toBe(
      bundledManifest + exportEntryText
    )

    // The entry extends the bundled chain head — the linkage the verifier
    // checks before trusting the entry's scope.
    const entry = JSON.parse(exportEntryText) as Record<string, unknown>
    const bundledLines = bundledManifest.split('\n').filter((l) => l.trim())
    const bundledHead = JSON.parse(bundledLines[bundledLines.length - 1]) as Record<string, unknown>
    expect(entry.type).toBe('export')
    expect(entry.prevHash).toBe(bundledHead.entryHash)
    expect(entry.index).toBe((bundledHead.index as number) + 1)
    expect(typeof entry.signature).toBe('string')

    // The entryHash recomputes over the canonical body (minus hash + signature).
    const { entryHash, signature: _sig, ...body } = entry
    void _sig
    expect(createHash('sha256').update(canonicalStringify(body)).digest('hex')).toBe(entryHash)

    // Outside artifacts (and therefore outside packageHash, whose recipe covers
    // exactly the artifact list — pinned by the packageHash recompute test).
    const evidence = JSON.parse(entries.get('evidence.json')!.toString('utf-8')) as {
      artifacts: Array<{ path: string }>
    }
    expect(evidence.artifacts.some((a) => a.path === 'export-entry.json')).toBe(false)
  })

  it('omits scope and captureIds entirely on a case-scoped export entry', async () => {
    await ingest(caseId, '<html><body>Case scoped</body></html>', 'https://example.com', 'C')

    const outputPath = join(tempDir, 'case-scoped-evidence.zip')
    await generateReport(
      caseId,
      {
        format: 'zip',
        include: {
          captures: true,
          screenshots: false,
          auditTrail: true,
          notes: false,
          annotations: 'none'
        },
        exportClass: 'evidence',
        outputPath
      },
      captureLifecycle
    )

    // Raw line, not the parsed object: the omission is a byte-level property —
    // present-means-selection is what keeps case-scoped entries hash-identical
    // to pre-scope ones (#398 intake ruling).
    const line = readStoredZipEntries(outputPath).get('export-entry.json')!.toString('utf-8')
    expect(line).not.toContain('"scope"')
    expect(line).not.toContain('"captureIds"')
  })

  // #398 acceptance criteria 1 and 4: artifact membership follows the
  // selection, the manifest ships complete regardless, and a case with a
  // deletion still exports and reconciles end to end.
  it('selection export packages only the selection while the manifest ships complete', async () => {
    const { capture: selected } = await ingest(
      caseId,
      '<html><body>Selected</body></html>',
      'https://example.com/selected',
      'Selected'
    )
    const { capture: unselected } = await ingest(
      caseId,
      '<html><body>Unselected</body></html>',
      'https://example.com/unselected',
      'Unselected'
    )
    const { capture: doomed } = await ingest(
      caseId,
      '<html><body>Doomed</body></html>',
      'https://example.com/doomed',
      'Doomed'
    )
    await captureLifecycle.delete(doomed.id, 'no longer needed')

    const caseDir = join(tempDir, 'captures', caseId)
    const outputPath = join(tempDir, 'selection-evidence.zip')
    await generateReport(
      caseId,
      {
        format: 'zip',
        include: {
          captures: true,
          screenshots: false,
          auditTrail: true,
          notes: false,
          annotations: 'none'
        },
        exportClass: 'evidence',
        outputPath,
        captureIds: [selected.id]
      },
      captureLifecycle
    )

    const entries = readStoredZipEntries(outputPath)

    // Artifact membership follows the selection...
    expect([...entries.keys()].filter((k) => k.startsWith('pages/'))).toEqual([
      `pages/${selected.id}.mhtml`
    ])
    // ...while the bundled manifest is the complete chain: the unselected
    // capture and the deletion both remain visible in it.
    const bundledManifest = entries.get('manifest.jsonl')!.toString('utf-8')
    expect(bundledManifest).toContain(unselected.id)
    expect(bundledManifest).toContain(doomed.id)
    expect(bundledManifest).toContain('"type":"deletion"')

    // The signed entry records the scope, and only the selection is verified.
    const entry = JSON.parse(entries.get('export-entry.json')!.toString('utf-8')) as {
      scope: string
      captureIds: string[]
      verificationResult: { captureCount: number; verifiedCount: number }
    }
    expect(entry.scope).toBe('selection')
    expect(entry.captureIds).toEqual([selected.id])
    expect(entry.verificationResult).toMatchObject({ captureCount: 1, verifiedCount: 1 })
    expect(readFileSync(join(caseDir, 'manifest.jsonl'), 'utf-8')).toBe(
      bundledManifest + entries.get('export-entry.json')!.toString('utf-8')
    )

    // The index covers the selection, and deliberately unselected captures are
    // NOT reported as unreconciled chain orphans (#580 stays for real orphans).
    const evidence = JSON.parse(entries.get('evidence.json')!.toString('utf-8')) as {
      captures: Array<{ id: string }>
      warnings: { unreconciledChainCaptureCount: number }
    }
    expect(evidence.captures.map((c) => c.id)).toEqual([selected.id])
    expect(evidence.warnings.unreconciledChainCaptureCount).toBe(0)

    // The report states the ADR-0009 reconciliation plainly.
    const report = entries.get('report.html')!.toString('utf-8')
    expect(report).toContain('Selection-scoped export')
    expect(report).toContain('export-entry.json')
    expect(report).toContain('1 of the')
  })

  it('reads the pinned Wayback references of a Case once, and reports only those in scope', async () => {
    const { capture: selected } = await ingest(
      caseId,
      '<html><body>Selected</body></html>',
      'https://example.com/selected',
      'Selected'
    )
    const { capture: unselected } = await ingest(
      caseId,
      '<html><body>Unselected</body></html>',
      'https://example.com/unselected',
      'Unselected'
    )
    // One pin on each capture, distinguishable in the rendered report.
    for (const [capture, cdx] of [
      [selected, '20250101000000'],
      [unselected, '20240202000000']
    ] as const) {
      createWaybackRef({
        captureId: capture.id,
        snapshot: {
          timestamp: `${cdx.slice(0, 4)}-${cdx.slice(4, 6)}-${cdx.slice(6, 8)}T00:00:00.000Z`,
          snapshotUrl: `https://web.archive.org/web/${cdx}/${capture.url}`,
          originalUrl: capture.url,
          statusCode: 200,
          mimeType: 'text/html'
        },
        checkedAt: '2026-04-06T09:00:00.000Z'
      })
    }

    const perCapture = vi.spyOn(waybackRefRepo, 'listWaybackRefs')
    const perCase = vi.spyOn(waybackRefRepo, 'listWaybackRefsForCase')
    const outputPath = join(tempDir, 'wayback-scope.zip')
    await generateReport(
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
        captureIds: [selected.id]
      },
      captureLifecycle
    )

    expect(perCase.mock.calls).toEqual([[caseId]])
    expect(perCapture).not.toHaveBeenCalled()
    perCapture.mockRestore()
    perCase.mockRestore()

    const report = readStoredZipEntries(outputPath).get('report.html')!.toString('utf-8')
    expect(report).toContain('https://web.archive.org/web/20250101000000/')
    // The unselected capture's pin has no exhibit to hang off in this package.
    expect(report).not.toContain('20240202000000')
  })

  it('lists apart a pin of another address that an imported case carries (#867)', async () => {
    const { capture } = await ingest(caseId, '<html>Page</html>', 'https://example.com/page')
    for (const originalUrl of ['http://example.com/page/', 'https://www.example.com/page']) {
      createWaybackRef({
        captureId: capture.id,
        snapshot: {
          timestamp: '2025-01-01T00:00:00.000Z',
          snapshotUrl: `https://web.archive.org/web/20250101000000/${originalUrl}`,
          originalUrl
        },
        checkedAt: '2026-04-06T09:00:00.000Z'
      })
    }
    const archivePath = join(tempDir, 'mismatched-pin.birdbrain')
    await exportCaseArchive(caseId, archivePath)
    const { newCaseId } = await importCaseArchive(archivePath)
    const [imported] = listCaptures(newCaseId)
    const stored = waybackRefRepo.listWaybackRefs(imported.id)
    expect(stored).toHaveLength(2)

    const network = vi.spyOn(globalThis, 'fetch')
    const outputPath = join(tempDir, 'mismatched-pin.html')
    await generateReport(
      newCaseId,
      {
        format: 'html',
        include: {
          captures: true,
          screenshots: false,
          auditTrail: false,
          notes: false,
          annotations: 'none'
        },
        exportClass: 'evidence',
        outputPath
      },
      captureLifecycle
    )
    const requests = network.mock.calls.length
    network.mockRestore()
    const report = readFileSync(outputPath, 'utf-8')

    expect(report).toContain('The operator pinned 1 archive.org snapshot of this URL')
    const apart = report.indexOf('references not shown to be of the captured URL')
    expect(apart).toBeGreaterThan(-1)
    const matching = report.indexOf('/20250101000000/http://example.com/page/<')
    expect(matching).toBeGreaterThan(-1)
    expect(matching).toBeLessThan(apart)
    expect(report.indexOf('/20250101000000/https://www.example.com/page<')).toBeGreaterThan(apart)
    // The export wrote nothing to the references and sent no request.
    expect(waybackRefRepo.listWaybackRefs(imported.id)).toEqual(stored)
    expect(requests).toBe(0)
  })

  it('lists on each exhibit its own pins, oldest first and ties as pinned, from one read (#872)', async () => {
    const { capture: first } = await ingest(caseId, '<html>First</html>', 'https://a.example/')
    const { capture: second } = await ingest(caseId, '<html>Second</html>', 'https://b.example/')
    const early = '2024-01-01T00:00:00.000Z'
    const tied = '2025-01-01T00:00:00.000Z'
    const late = '2026-01-01T00:00:00.000Z'
    // Pinned out of time order and alternating between the Captures. The tied pins are not in the
    // order of their URLs, so an order taken from the URL index would show.
    for (const [capture, timestamp, name] of [
      [first, tied, 'first-tied-z'],
      [second, late, 'second-late'],
      [first, late, 'first-late'],
      [second, tied, 'second-tied-z'],
      [first, tied, 'first-tied-a'],
      [second, tied, 'second-tied-a'],
      [first, early, 'first-early']
    ] as const) {
      createWaybackRef({
        captureId: capture.id,
        snapshot: {
          timestamp,
          snapshotUrl: `https://web.archive.org/web/${name}`,
          originalUrl: capture.url
        },
        checkedAt: '2026-04-06T09:00:00.000Z'
      })
    }

    const perCapture = vi.spyOn(waybackRefRepo, 'listWaybackRefs')
    const perCase = vi.spyOn(waybackRefRepo, 'listWaybackRefsForCase')
    const outputPath = join(tempDir, 'wayback-order.html')
    await generateReport(
      caseId,
      {
        format: 'html',
        include: {
          captures: true,
          screenshots: false,
          auditTrail: false,
          notes: false,
          annotations: 'none'
        },
        exportClass: 'evidence',
        outputPath
      },
      captureLifecycle
    )

    const exhibits = readFileSync(outputPath, 'utf-8')
      .split('<section class="sheet exhibit">')
      .slice(1)
    expect(exhibits).toHaveLength(2)
    const pinsOn = (url: string): string[] => {
      const own = exhibits.filter((html) => html.includes(`<p class="exhibit-url mono">${url}</p>`))
      expect(own).toHaveLength(1)
      return [...own[0].matchAll(/web\.archive\.org\/web\/([\w-]+)/g)].map(([, name]) => name)
    }
    expect(pinsOn(first.url)).toEqual(['first-early', 'first-tied-z', 'first-tied-a', 'first-late'])
    expect(pinsOn(second.url)).toEqual(['second-tied-z', 'second-tied-a', 'second-late'])
    expect(perCase.mock.calls).toEqual([[caseId]])
    expect(perCapture).not.toHaveBeenCalled()
    perCapture.mockRestore()
    perCase.mockRestore()
  })

  // #2475. createCase writes no Case directory, and neither does a Note.
  describe('a Case with nothing on disk', () => {
    const zipOptions = (
      exportClass: ExportOptions['exportClass'],
      outputPath: string
    ): ExportOptions => ({
      format: 'zip',
      include: {
        captures: true,
        screenshots: true,
        auditTrail: true,
        notes: true,
        annotations: 'burned'
      },
      exportClass,
      outputPath
    })
    const noDeletions = { status: 'read', count: 0, sites: [] }

    it.each([
      ['a new Case', 'evidence', []],
      ['a new Case', 'working-copy', []],
      ['a Case holding only Notes', 'evidence', ['Only a note']],
      ['a Case holding only Notes', 'working-copy', ['Only a note']]
    ] as const)('exports %s as %s, with one signed entry', async (_, exportClass, titles) => {
      const { id } = createCase({ name: 'Nothing on disk' })
      for (const title of titles) createNote({ caseId: id, title, body: 'Body' })
      const caseDir = join(tempDir, 'captures', id)
      expect(getExportPreflight(id).deletedCaptures).toEqual(noDeletions)
      expect(existsSync(caseDir)).toBe(false)

      const outputPath = join(tempDir, 'nothing-on-disk.zip')
      await generateReport(id, zipOptions(exportClass, outputPath), captureLifecycle)

      const entries = readStoredZipEntries(outputPath)
      const dir = join(tempDir, 'nothing-on-disk')
      for (const [name, bytes] of entries) {
        mkdirSync(dirname(join(dir, name)), { recursive: true })
        writeFileSync(join(dir, name), bytes)
      }
      const result = verifyEvidencePackage(dir)
      if (exportClass === 'evidence') {
        expect(result.pass, JSON.stringify(result.checks, null, 2)).toBe(true)
        expect(result.noSignedEntry).toBeUndefined()
        expect(entries.get('manifest.jsonl')!.toString('utf-8')).toBe('')
      } else {
        expect(result.notVerifiable).toBeDefined()
      }
      for (const title of titles) {
        expect(entries.get('notes.md')!.toString('utf-8')).toContain(title)
      }

      const live = manifest.readManifestSnapshot(caseDir).entries
      expect(live).toHaveLength(1)
      expect(live[0]).toMatchObject({ type: 'export', index: 0, prevHash: '', caseId: id })
      expect(live[0].signature).toEqual(expect.any(String))
      expect(verifyManifestChain(caseDir).valid).toBe(true)
      expect(getExportPreflight(id).deletedCaptures).toEqual(noDeletions)
    })

    it.each(
      STORED_IN_A_CASE.flatMap(([lost, store]) =>
        (['evidence', 'working-copy'] as const).map((as) => [lost, as, store] as const)
      )
    )('signs no new chain for a Case that lost %s, exported as %s', async (_, as, store) => {
      const { id } = createCase({ name: 'Lost' })
      await store(id, tempDir)
      const caseDir = join(tempDir, 'captures', id)
      expect(existsSync(caseDir)).toBe(true)
      rmSync(caseDir, { recursive: true })

      const outputPath = join(tempDir, 'lost.zip')
      await expect(
        generateReport(id, zipOptions(as, outputPath), captureLifecycle)
      ).rejects.toThrow('ENOENT')
      expect(existsSync(caseDir)).toBe(false)
      expect(existsSync(outputPath)).toBe(false)
    })
  })

  it('states the selection scope in a standalone HTML export without package-only copy', async () => {
    const { capture: selected } = await ingest(
      caseId,
      '<html><body>Selected</body></html>',
      'https://example.com/selected',
      'Selected'
    )
    await ingest(
      caseId,
      '<html><body>Unselected</body></html>',
      'https://example.com/unselected',
      'Unselected'
    )

    const outputPath = join(tempDir, 'selection-report.html')
    await generateReport(
      caseId,
      {
        format: 'html',
        include: {
          captures: true,
          screenshots: false,
          auditTrail: true,
          notes: false,
          annotations: 'none'
        },
        exportClass: 'evidence',
        outputPath,
        captureIds: [selected.id]
      },
      captureLifecycle
    )

    const html = readFileSync(outputPath, 'utf-8')
    expect(html).toContain('Selection-scoped export')
    expect(html).toContain('1 of the')
    // A standalone report encloses nothing, so the packaged-manifest sentence
    // (and its export-entry.json reference) must not appear.
    expect(html).not.toContain('export-entry.json')
  })

  it('rejects a selection naming captures the case does not hold', async () => {
    await ingest(caseId, '<html><body>Only capture</body></html>', 'https://example.com', 'Only')

    await expect(
      generateReport(
        caseId,
        {
          format: 'zip',
          include: {
            captures: true,
            screenshots: false,
            auditTrail: true,
            notes: false,
            annotations: 'none'
          },
          exportClass: 'evidence',
          outputPath: join(tempDir, 'never-written.zip'),
          captureIds: ['not-a-real-capture-id']
        },
        captureLifecycle
      )
    ).rejects.toThrow(/not-a-real-capture-id/)
    expect(existsSync(join(tempDir, 'never-written.zip'))).toBe(false)
  })

  it('rejects an empty selection', async () => {
    await ingest(caseId, '<html><body>Only capture</body></html>', 'https://example.com', 'Only')

    await expect(
      generateReport(
        caseId,
        {
          format: 'zip',
          include: {
            captures: true,
            screenshots: false,
            auditTrail: true,
            notes: false,
            annotations: 'none'
          },
          exportClass: 'evidence',
          outputPath: join(tempDir, 'never-written.zip'),
          captureIds: []
        },
        captureLifecycle
      )
    ).rejects.toThrow(/at least one exhibit/)
  })

  // ADR-0059, rule 3: a Capture with no Manifest Entry has no confirmed id, so a selection that
  // includes one refuses before anything is written. A standalone report signs no list.
  it('refuses a selection that includes a Capture with no Manifest Entry', async () => {
    const { capture: anchored } = await ingest(caseId, '<html><body>Anchored</body></html>')
    const legacy = insertCapture({
      caseId,
      url: 'https://legacy.example',
      title: 'Legacy page',
      hash: 'x'.repeat(64),
      timestamp: '2024-01-01T00:00:00Z'
    })
    const caseDir = join(tempDir, 'captures', caseId)
    const headBefore = getManifestHead(caseDir)
    const options = (format: 'zip' | 'html', outputPath: string): ExportOptions => ({
      format,
      include: {
        captures: true,
        screenshots: false,
        auditTrail: true,
        notes: false,
        annotations: 'none'
      },
      exportClass: 'evidence',
      outputPath,
      captureIds: [anchored.id, legacy.id]
    })

    const refused = generateReport(
      caseId,
      options('zip', join(tempDir, 'no.zip')),
      captureLifecycle
    )
    await expect(refused).rejects.toThrow(UnconfirmedSelection)
    await expect(refused).rejects.toThrow(/stopped at "Legacy page" \(Exhibit 2\)/)
    expect(existsSync(join(tempDir, 'no.zip'))).toBe(false)
    expect(getManifestHead(caseDir)).toEqual(headBefore)

    const report = join(tempDir, 'selection.html')
    await generateReport(caseId, options('html', report), captureLifecycle)
    expect(existsSync(report)).toBe(true)
  })

  it('signs a native selection under the ids its entries acquired', async () => {
    const { capture: first } = await ingest(caseId, '<html><body>First</body></html>')
    const { capture: second } = await ingest(caseId, '<html><body>Second</body></html>')
    const outputPath = join(tempDir, 'native-selection.zip')

    await generateReport(
      caseId,
      {
        format: 'zip',
        include: {
          captures: true,
          screenshots: false,
          auditTrail: true,
          notes: false,
          annotations: 'none'
        },
        exportClass: 'evidence',
        outputPath,
        captureIds: [second.id, first.id]
      },
      captureLifecycle
    )

    const exportEntry = JSON.parse(
      readStoredZipEntries(outputPath).get('export-entry.json')!.toString('utf-8')
    )
    expect(exportEntry).toMatchObject({ scope: 'selection', captureIds: [first.id, second.id] })
  })

  it('rolls the export entry back when the zip write fails', async () => {
    await ingest(caseId, '<html><body>Rollback check</body></html>', 'https://example.com', 'R')

    const caseDir = join(tempDir, 'captures', caseId)
    const headBefore = getManifestHead(caseDir)
    // A directory as outputPath makes writeFileSync throw AFTER the entry was
    // appended — the manifest must not keep recording an export that produced
    // no package.
    const dirAsOutput = join(tempDir, 'i-am-a-directory')
    mkdirSync(dirAsOutput)

    await expect(
      generateReport(
        caseId,
        {
          format: 'zip',
          include: {
            captures: true,
            screenshots: false,
            auditTrail: true,
            notes: false,
            annotations: 'none'
          },
          exportClass: 'evidence',
          outputPath: dirAsOutput
        },
        captureLifecycle
      )
    ).rejects.toThrow()

    expect(getManifestHead(caseDir)).toEqual(headBefore)
  })

  it('content-addresses screenshots into screenshots/<sha256>.png and records them in artifacts[] (#118)', async () => {
    const screenshot = Buffer.from('screenshot-png-bytes-for-export')
    const { capture } = await ingestMhtmlCapture({
      caseId,
      url: 'https://example.com/shot',
      title: 'Shot',
      timestamp: '2026-04-05T12:00:00.000Z',
      stream: Readable.from([Buffer.from('mhtml')]) as unknown as ReadableStream<Uint8Array>,
      textContent: 'extracted text for export',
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

    const outputPath = join(tempDir, 'shot-evidence.zip')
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
      captureLifecycle
    )

    const entries = readStoredZipEntries(outputPath)
    const expectedDigest = createHash('sha256').update(screenshot).digest('hex')
    const expectedPath = `screenshots/${expectedDigest}.png`

    // Content-addressed: the file exists, its name equals its digest, bytes match.
    expect(entries.has(expectedPath)).toBe(true)
    expect(entries.get(expectedPath)).toEqual(screenshot)

    const evidence = JSON.parse(entries.get('evidence.json')!.toString('utf-8')) as {
      captures: Array<{
        id: string
        screenshotPath: string | null
        screenshotSha256: string | null
        textSha256: string | null
      }>
      artifacts: Array<{ path: string; sha256: string; sizeBytes: number }>
    }

    // Per-capture record is self-describing.
    const rec = evidence.captures.find((c) => c.id === capture.id)!
    expect(rec.screenshotPath).toBe(expectedPath)
    expect(rec.screenshotSha256).toBe(expectedDigest)
    expect(rec.textSha256).toBe(capture.textHash)

    // The artifact is registered with a matching sha256.
    const artifact = evidence.artifacts.find((a) => a.path === expectedPath)!
    expect(artifact.sha256).toBe(expectedDigest)
    expect(artifact.sizeBytes).toBe(screenshot.length)
  })

  it('emits one content-addressed screenshot entry when two captures share bytes (#152)', async () => {
    const screenshot = Buffer.from('identical-screenshot-bytes-across-captures')
    const base = {
      caseId,
      timestamp: '2026-04-05T12:00:00.000Z',
      stream: Readable.from([Buffer.from('mhtml')]) as unknown as ReadableStream<Uint8Array>,
      textContent: 'extracted text for export',
      headers: {},
      browserVersion: '',
      userAgent: '',
      httpStatus: 200,
      extensionVersion: '',
      operatorId: 'op',
      operatorName: 'Test Operator',
      toolVersion: '0.1.0',
      screenshot
    }
    const { capture: captureA } = await ingestMhtmlCapture({
      ...base,
      url: 'https://example.com/a',
      title: 'A',
      stream: Readable.from([Buffer.from('mhtml')]) as unknown as ReadableStream<Uint8Array>
    })
    const { capture: captureB } = await ingestMhtmlCapture({
      ...base,
      url: 'https://example.com/b',
      title: 'B',
      stream: Readable.from([Buffer.from('mhtml')]) as unknown as ReadableStream<Uint8Array>
    })

    const outputPath = join(tempDir, 'shot-dedupe.zip')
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
      captureLifecycle
    )

    const entries = readStoredZipEntries(outputPath)
    const expectedDigest = createHash('sha256').update(screenshot).digest('hex')
    const expectedPath = `screenshots/${expectedDigest}.png`

    // Exactly one content-addressed screenshot entry, no duplicate.
    const screenshotKeys = [...entries.keys()].filter((k) => k.startsWith('screenshots/'))
    expect(screenshotKeys).toEqual([expectedPath])
    expect(entries.get(expectedPath)).toEqual(screenshot)

    const evidence = JSON.parse(entries.get('evidence.json')!.toString('utf-8')) as {
      captures: Array<{
        id: string
        screenshotPath: string | null
        screenshotSha256: string | null
      }>
      artifacts: Array<{ path: string }>
    }

    // Both capture records reference the shared content-addressed path.
    const recA = evidence.captures.find((c) => c.id === captureA.id)!
    const recB = evidence.captures.find((c) => c.id === captureB.id)!
    expect(recA.screenshotPath).toBe(expectedPath)
    expect(recA.screenshotSha256).toBe(expectedDigest)
    expect(recB.screenshotPath).toBe(expectedPath)
    expect(recB.screenshotSha256).toBe(expectedDigest)

    // The artifact is registered exactly once.
    expect(evidence.artifacts.filter((a) => a.path === expectedPath)).toHaveLength(1)
  })

  // #1986 narrows #152: with screenshots off the package still encloses the
  // screenshot the signed entry anchors, and only the report leaves it out.
  it('encloses the anchored screenshot and passes Package Verification with screenshots off', async () => {
    const screenshot = Buffer.from('screenshot-bytes-the-signed-entry-anchors')
    const { capture } = await ingestMhtmlCapture({
      caseId,
      url: 'https://example.com/shot',
      title: 'Shot',
      timestamp: '2026-04-05T12:00:00.000Z',
      stream: Readable.from([Buffer.from('mhtml')]) as unknown as ReadableStream<Uint8Array>,
      textContent: 'extracted text for export',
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
    const expectedDigest = createHash('sha256').update(screenshot).digest('hex')
    const expectedPath = `screenshots/${expectedDigest}.png`
    expect(capture.screenshotHash).toBe(expectedDigest)

    const outputPath = join(tempDir, 'shot-no-screenshots.zip')
    await generateReport(
      caseId,
      {
        format: 'zip',
        include: {
          captures: true,
          screenshots: false,
          auditTrail: true,
          notes: false,
          annotations: 'none'
        },
        exportClass: 'evidence',
        outputPath
      },
      captureLifecycle
    )

    const entries = readStoredZipEntries(outputPath)
    expect(entries.get(expectedPath)).toEqual(screenshot)
    const evidence = JSON.parse(entries.get('evidence.json')!.toString('utf-8')) as {
      captures: Array<{
        id: string
        screenshotPath: string | null
        screenshotSha256: string | null
      }>
      artifacts: Array<{ path: string; sha256: string }>
    }
    expect(evidence.captures.find((c) => c.id === capture.id)).toMatchObject({
      screenshotPath: expectedPath,
      screenshotSha256: expectedDigest
    })
    expect(evidence.artifacts.find((a) => a.path === expectedPath)?.sha256).toBe(expectedDigest)

    // The report reproduces no image, and names the enclosed copy as it names
    // every other file the package holds.
    const report = entries.get('report.html')!.toString('utf-8')
    expect(report).not.toContain('<img src="data:image/png')
    expect(report).toContain(expectedPath)
    expect(entries.get('certification.html')!.toString('utf-8')).toContain(
      '1 capture, 1 screenshot, 0 operator notes'
    )

    const dir = join(tempDir, 'shot-no-screenshots-unpacked')
    for (const [name, bytes] of entries) {
      mkdirSync(dirname(join(dir, name)), { recursive: true })
      writeFileSync(join(dir, name), bytes)
    }
    const result = verifyEvidencePackage(dir)
    expect(result.pass, JSON.stringify(result.checks, null, 2)).toBe(true)
    expect(result.checks.find((c) => c.name === `capture ${capture.id} screenshot`)?.status).toBe(
      'pass'
    )
  })

  it('leaves out, with screenshots off, a stored screenshot the signed entry does not anchor', async () => {
    const screenshot = Buffer.from('screenshot-bytes-should-not-leak')
    const { capture } = await ingest(caseId, '<html><body>No screenshot at ingest</body></html>')
    // Written straight into the store, as a Case Archive import or a hand can
    // leave a file there that the entry does not anchor.
    defaultCaptureStore.writeScreenshot(caseId, capture.id, screenshot)
    expect(capture.screenshotHash ?? null).toBeNull()

    const outputPath = join(tempDir, 'unanchored-no-screenshots.zip')
    await generateReport(
      caseId,
      {
        format: 'zip',
        include: {
          captures: true,
          screenshots: false,
          auditTrail: true,
          notes: false,
          annotations: 'none'
        },
        exportClass: 'evidence',
        outputPath
      },
      captureLifecycle
    )

    const entries = readStoredZipEntries(outputPath)
    // No content-addressed screenshot file is bundled.
    expect([...entries.keys()].some((k) => k.startsWith('screenshots/'))).toBe(false)

    const evidence = JSON.parse(entries.get('evidence.json')!.toString('utf-8')) as {
      captures: Array<{
        id: string
        screenshotPath: string | null
        screenshotSha256: string | null
      }>
      artifacts: Array<{ path: string }>
    }
    const rec = evidence.captures.find((c) => c.id === capture.id)!
    expect(rec.screenshotPath).toBeNull()
    expect(rec.screenshotSha256).toBeNull()
    expect(evidence.artifacts.some((a) => a.path.startsWith('screenshots/'))).toBe(false)
  })

  it('leaves the anchored screenshot out of a Working Copy with screenshots off', async () => {
    const screenshot = Buffer.from('screenshot-bytes-should-not-leak')
    await ingestMhtmlCapture({
      caseId,
      url: 'https://example.com/shot',
      title: 'Shot',
      timestamp: '2026-04-05T12:00:00.000Z',
      stream: Readable.from([Buffer.from('mhtml')]) as unknown as ReadableStream<Uint8Array>,
      textContent: 'extracted text for export',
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

    const outputPath = join(tempDir, 'working-copy-no-screenshots.zip')
    await generateReport(
      caseId,
      {
        format: 'zip',
        include: {
          captures: true,
          screenshots: false,
          auditTrail: true,
          notes: false,
          annotations: 'none'
        },
        exportClass: 'working-copy',
        outputPath
      },
      captureLifecycle
    )

    const entries = readStoredZipEntries(outputPath)
    expect(entries.has('WORKING-COPY.json')).toBe(true)
    expect([...entries.keys()].some((k) => k.startsWith('screenshots/'))).toBe(false)
  })

  // Step 4 of docs/plans/2026-10-10-capture-engine-first-slice.md, on a Capture
  // built by hand: nothing acquires the two files yet.
  describe('the Transaction Record and the PDF (#1926)', () => {
    const ENGINE_ID = 'engine-capture'
    const recordPath = transactionRecordPath(ENGINE_HASHES.transactionRecord)
    const enginePdfPath = pdfPath(ENGINE_HASHES.pdf)

    interface EngineEvidence {
      captures: Array<{
        id: string
        transactionRecordPath: string | null
        transactionRecordSha256: string | null
        pdfPath: string | null
        pdfSha256: string | null
      }>
      artifacts: Array<{ path: string; sha256: string; sizeBytes: number }>
    }

    const seed = (captureId = ENGINE_ID) =>
      seedEngineCapture({
        caseDir: join(tempDir, 'captures', caseId),
        caseId,
        captureId,
        store: defaultCaptureStore
      })

    const exportZip = async (
      name: string,
      overrides: { screenshots?: boolean; exportClass?: ExportOptions['exportClass'] } = {}
    ): Promise<{ outputPath: string; entries: Map<string, Buffer>; evidence: EngineEvidence }> => {
      const outputPath = join(tempDir, `${name}.zip`)
      await generateReport(
        caseId,
        {
          format: 'zip',
          include: {
            captures: true,
            screenshots: overrides.screenshots ?? true,
            auditTrail: true,
            notes: false,
            annotations: 'none'
          },
          exportClass: overrides.exportClass ?? 'evidence',
          outputPath
        },
        captureLifecycle
      )
      const entries = readStoredZipEntries(outputPath)
      const index = entries.get('evidence.json')
      const evidence = (index ? JSON.parse(index.toString('utf-8')) : null) as EngineEvidence
      return { outputPath, entries, evidence }
    }

    const underNewDirectories = (entries: Map<string, Buffer>): string[] =>
      [...entries.keys()].filter(
        (name) =>
          name.startsWith(`${TRANSACTION_RECORD_PACKAGE_DIRECTORY}/`) ||
          name.startsWith(`${PDF_PACKAGE_DIRECTORY}/`)
      )

    it('ships both at their content addresses, lists them, and passes Package Verification', async () => {
      await seed()
      const { outputPath, entries, evidence } = await exportZip('engine-evidence')

      expect(entries.get(recordPath)).toEqual(ENGINE_FILES.transactionRecord)
      expect(entries.get(enginePdfPath)).toEqual(ENGINE_FILES.pdf)
      expect(evidence.captures.find((c) => c.id === ENGINE_ID)).toMatchObject({
        transactionRecordPath: recordPath,
        transactionRecordSha256: ENGINE_HASHES.transactionRecord,
        pdfPath: enginePdfPath,
        pdfSha256: ENGINE_HASHES.pdf
      })
      expect(evidence.artifacts).toEqual(
        expect.arrayContaining([
          {
            path: recordPath,
            sha256: ENGINE_HASHES.transactionRecord,
            sizeBytes: ENGINE_FILES.transactionRecord.length
          },
          { path: enginePdfPath, sha256: ENGINE_HASHES.pdf, sizeBytes: ENGINE_FILES.pdf.length }
        ])
      )

      const dir = join(tempDir, 'engine-unpacked')
      for (const [name, bytes] of readStoredZipEntries(outputPath)) {
        mkdirSync(dirname(join(dir, name)), { recursive: true })
        writeFileSync(join(dir, name), bytes)
      }
      const result = verifyEvidencePackage(dir)
      expect(result.pass, JSON.stringify(result.checks, null, 2)).toBe(true)
      const status = (name: string) => result.checks.find((c) => c.name === name)?.status
      expect(status(`capture ${ENGINE_ID} transaction record`)).toBe('pass')
      expect(status(`capture ${ENGINE_ID} pdf`)).toBe('pass')
    })

    it('ships both when the export leaves screenshots out, since no option omits them', async () => {
      await seed()
      const { outputPath, entries } = await exportZip('engine-no-screenshots', {
        screenshots: false
      })

      expect(entries.get(recordPath)).toEqual(ENGINE_FILES.transactionRecord)
      expect(entries.get(enginePdfPath)).toEqual(ENGINE_FILES.pdf)
      const dir = join(tempDir, 'engine-no-screenshots-unpacked')
      for (const [name, bytes] of readStoredZipEntries(outputPath)) {
        mkdirSync(dirname(join(dir, name)), { recursive: true })
        writeFileSync(join(dir, name), bytes)
      }
      const result = verifyEvidencePackage(dir)
      expect(result.pass, JSON.stringify(result.checks, null, 2)).toBe(true)
    })

    it("encloses a Duplicate's copies and its source's files as one entry each", async () => {
      await seed()
      const duplicated = await captureLifecycle.duplicate(ENGINE_ID)
      if (duplicated.status !== 'duplicated') throw new Error('expected a duplicate')
      const { entries, evidence } = await exportZip('engine-duplicate')

      expect(underNewDirectories(entries).sort()).toEqual([enginePdfPath, recordPath].sort())
      for (const id of [ENGINE_ID, duplicated.capture.id]) {
        expect(evidence.captures.find((c) => c.id === id)).toMatchObject({
          transactionRecordPath: recordPath,
          pdfPath: enginePdfPath
        })
      }
      expect(evidence.artifacts.filter((a) => a.path === recordPath)).toHaveLength(1)
      expect(evidence.artifacts.filter((a) => a.path === enginePdfPath)).toHaveLength(1)
    })

    it('adds no member for a Capture without them, and lists none', async () => {
      const { capture } = await ingest(caseId, '<html><body>No engine files</body></html>')
      const { entries, evidence } = await exportZip('no-engine-files')

      expect(underNewDirectories(entries)).toEqual([])
      expect(evidence.captures.find((c) => c.id === capture.id)).toMatchObject({
        transactionRecordPath: null,
        transactionRecordSha256: null,
        pdfPath: null,
        pdfSha256: null
      })
    })

    it('holds back a stored file the signed entry carries no hash for', async () => {
      await seedEngineCapture({
        caseDir: join(tempDir, 'captures', caseId),
        caseId,
        captureId: ENGINE_ID,
        store: defaultCaptureStore,
        fields: ENGINE_ENTRY_FIELDS_WITHOUT_FILES
      })
      // Written straight into the store, as a Case Archive import or a hand
      // can leave a file there that the entry does not anchor.
      defaultCaptureStore.writeTransactionRecord(caseId, ENGINE_ID, ENGINE_FILES.transactionRecord)
      defaultCaptureStore.writePdf(caseId, ENGINE_ID, ENGINE_FILES.pdf)
      const { entries, evidence } = await exportZip('engine-unanchored')

      expect(underNewDirectories(entries)).toEqual([])
      expect(evidence.captures.find((c) => c.id === ENGINE_ID)).toMatchObject({
        transactionRecordPath: null,
        transactionRecordSha256: null,
        pdfPath: null,
        pdfSha256: null
      })
      expect(
        evidence.artifacts.some((a) => a.path === recordPath || a.path === enginePdfPath)
      ).toBe(false)
    })

    it.each([
      {
        kept: 'transactionRecord',
        keptPath: recordPath,
        keptCheck: 'transaction record',
        heldPath: enginePdfPath,
        heldCheck: 'pdf'
      },
      {
        kept: 'pdf',
        keptPath: enginePdfPath,
        keptCheck: 'pdf',
        heldPath: recordPath,
        heldCheck: 'transaction record'
      }
    ] as const)(
      'ships only the $kept when the signed entry anchors only the $kept',
      async ({ kept, keptPath, keptCheck, heldPath, heldCheck }) => {
        await seedEngineCapture({
          caseDir: join(tempDir, 'captures', caseId),
          caseId,
          captureId: ENGINE_ID,
          store: defaultCaptureStore,
          fields: engineEntryFieldsWithOnly(kept)
        })
        // Both in the store, so only the per-file gate keeps the other out.
        defaultCaptureStore.writeTransactionRecord(
          caseId,
          ENGINE_ID,
          ENGINE_FILES.transactionRecord
        )
        defaultCaptureStore.writePdf(caseId, ENGINE_ID, ENGINE_FILES.pdf)
        const { outputPath, entries, evidence } = await exportZip(`engine-only-${kept}`)

        expect(underNewDirectories(entries)).toEqual([keptPath])
        const keptHash = ENGINE_HASHES[kept]
        expect(evidence.captures.find((c) => c.id === ENGINE_ID)).toMatchObject(
          kept === 'pdf'
            ? { pdfPath: keptPath, pdfSha256: keptHash, transactionRecordPath: null }
            : { transactionRecordPath: keptPath, transactionRecordSha256: keptHash, pdfPath: null }
        )
        expect(evidence.artifacts.some((a) => a.path === heldPath)).toBe(false)

        const dir = join(tempDir, `engine-only-${kept}-unpacked`)
        for (const [name, bytes] of readStoredZipEntries(outputPath)) {
          mkdirSync(dirname(join(dir, name)), { recursive: true })
          writeFileSync(join(dir, name), bytes)
        }
        const result = verifyEvidencePackage(dir)
        expect(result.pass, JSON.stringify(result.checks, null, 2)).toBe(true)
        const status = (name: string) => result.checks.find((c) => c.name === name)?.status
        expect(status(`capture ${ENGINE_ID} ${keptCheck}`)).toBe('pass')
        expect(status(`capture ${ENGINE_ID} ${heldCheck}`)).toBe('skip')
      }
    )

    it('leaves a Working Copy without them', async () => {
      await seed()
      const { entries } = await exportZip('engine-working-copy', { exportClass: 'working-copy' })

      expect(entries.has(`pages/${ENGINE_ID}.mhtml`)).toBe(true)
      expect(underNewDirectories(entries)).toEqual([])
    })

    // #1927: the report reads the signed entry, never the row's mirror columns,
    // which Settings -> Database can edit.
    it("states the signed entry's values in report.html after the mirror columns were edited", async () => {
      await seed()
      updateRow(
        'captures',
        { id: ENGINE_ID },
        {
          inventory: JSON.stringify({
            ...ENGINE_INVENTORY,
            transactionRecord: { ...ENGINE_INVENTORY.transactionRecord, exchanges: 999 }
          }),
          scroll_to_load: JSON.stringify({ ...ENGINE_SCROLL_TO_LOAD, outcome: 'time-budget' }),
          bound_tls: JSON.stringify({ ...ENGINE_BOUND_TLS, subjectName: 'forged.example' })
        }
      )
      expect(getCapture(ENGINE_ID)?.boundTls?.subjectName).toBe('forged.example')

      const { entries } = await exportZip('engine-edited-mirror')
      const report = entries.get('report.html')!.toString('utf-8')

      expect(report).toContain(
        '<li>Exchanges recorded as a request and a response (each redirect hop counts): <span class="mono">14</span></li>'
      )
      expect(report).not.toContain('<span class="mono">999</span>')
      expect(report).toContain('it stopped when the page stopped growing')
      expect(report).not.toContain('it stopped when the phase reached its time limit')
      expect(report).toContain('<li>Subject: example.com</li>')
      expect(report).not.toContain('forged.example')
    })

    it('quotes none of the fields in report.html when the local chain does not verify', async () => {
      await seed()
      const manifestPath = join(tempDir, 'captures', caseId, 'manifest.jsonl')
      const original = readFileSync(manifestPath, 'utf-8')
      const tampered = original.replace('"exchanges":14', '"exchanges":999')
      expect(tampered).not.toBe(original)
      writeFileSync(manifestPath, tampered, 'utf-8')

      const { entries } = await exportZip('engine-tampered-chain')
      const report = entries.get('report.html')!.toString('utf-8')

      expect(report).toContain('Capture engine fields not reported')
      expect(report).not.toContain('<span class="mono">999</span>')
      expect(report).not.toContain('Artifact inventory')
    })

    // #543: the Persona of a background render, from its signed entry alone.
    describe('under a Persona', () => {
      const ROW_LABEL = '<div class="rail-label">Persona</div>'
      const REPORT_WORDING = 'Harbor Desk, persona session used'
      const CERTIFICATION_SENTENCE =
        'A capture whose method is background and whose manifest entry names a Persona was ' +
        'captured with that persona session used.'
      const seedPersona = (persona = { personaId: 'p-harbor', personaLabel: 'Harbor Desk' }) =>
        seedEngineCapture({
          caseDir: join(tempDir, 'captures', caseId),
          caseId,
          captureId: ENGINE_ID,
          store: defaultCaptureStore,
          persona
        })
      const documentsOf = async (name: string) => {
        const { entries } = await exportZip(name)
        return {
          report: entries.get('report.html')!.toString('utf-8'),
          certification: entries.get('certification.html')!.toString('utf-8')
        }
      }

      it('names it in report.html and states it in certification.html without the label', async () => {
        await seedPersona()
        updateRow('captures', { id: ENGINE_ID }, { persona_label: 'Forged Desk' })
        expect(getCapture(ENGINE_ID)?.personaLabel).toBe('Forged Desk')

        const { report, certification } = await documentsOf('persona')
        expect(report).toContain(REPORT_WORDING)
        expect(report.split(ROW_LABEL)).toHaveLength(2)
        expect(report).not.toContain('Forged Desk')
        expect(certification.split(CERTIFICATION_SENTENCE)).toHaveLength(2)
        expect(certification).not.toContain('Harbor Desk')
        expect(certification).not.toContain('Forged Desk')
        for (const html of [report, certification]) expect(html).toContain('Test Operator')
      })

      it('states it in neither when the entry line was edited', async () => {
        await seedPersona()
        const manifestPath = join(tempDir, 'captures', caseId, 'manifest.jsonl')
        const original = readFileSync(manifestPath, 'utf-8')
        const edited = original.replace('"Harbor Desk"', '"Forged Desk"')
        expect(edited).not.toBe(original)
        writeFileSync(manifestPath, edited, 'utf-8')

        const { report, certification } = await documentsOf('persona-edited')
        expect(report).not.toContain(ROW_LABEL)
        expect(report).not.toContain('persona session used')
        expect(certification).not.toContain(CERTIFICATION_SENTENCE)
      })

      it('states it in neither when only the database row names one', async () => {
        await seed()
        updateRow(
          'captures',
          { id: ENGINE_ID },
          { persona_id: 'p-harbor', persona_label: 'Harbor Desk' }
        )
        expect(getCapture(ENGINE_ID)?.personaLabel).toBe('Harbor Desk')

        const { report, certification } = await documentsOf('persona-row-only')
        expect(report).not.toContain(ROW_LABEL)
        expect(certification).not.toContain(CERTIFICATION_SENTENCE)
      })

      // The report and the certification look the entry up by the id its chain names.
      it('states it in both for a row an archive import renamed', async () => {
        await seedPersona()
        const archivePath = join(tempDir, 'persona.bbcase')
        await exportCaseArchive(caseId, archivePath)
        caseId = (await importCaseArchive(archivePath)).newCaseId
        expect(listCaptures(caseId)[0].id).not.toBe(ENGINE_ID)

        const { report, certification } = await documentsOf('persona-renamed')
        expect(report).toContain(REPORT_WORDING)
        expect(certification).toContain(CERTIFICATION_SENTENCE)
      })
    })

    // An import into the installation that already holds the row renames it,
    // while the imported chain keeps naming the Capture by its original id.
    it('finds the fields by the chain id for a row an archive import renamed', async () => {
      await seed()
      const archivePath = join(tempDir, 'engine.bbcase')
      await exportCaseArchive(caseId, archivePath)
      const { newCaseId } = await importCaseArchive(archivePath)
      const [imported] = listCaptures(newCaseId)
      expect(imported.id).not.toBe(ENGINE_ID)

      const outputPath = join(tempDir, 'engine-renamed.zip')
      await generateReport(
        newCaseId,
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
        captureLifecycle
      )
      const report = readStoredZipEntries(outputPath).get('report.html')!.toString('utf-8')

      expect(report).toContain('Artifact inventory')
      expect(report).toContain(
        '<li>Exchanges recorded as a request and a response (each redirect hop counts): <span class="mono">14</span></li>'
      )
      expect(report).not.toContain('Capture engine fields not reported')
    })
  })

  async function ingestLinkCapture() {
    const { capture: source, contentHash } = await ingest(caseId, '<html>source</html>')
    const signed = {
      linkedFromCaptureId: source.id,
      linkedFromContentHash: contentHash,
      linkHref: 'http://example.com/linked'
    }
    const { capture: linked } = await ingestMhtmlCapture({
      caseId,
      url: 'https://example.com/linked',
      title: 'Linked',
      timestamp: '2026-04-05T12:00:00.000Z',
      stream: Readable.from([
        Buffer.from('<html>linked</html>')
      ]) as unknown as ReadableStream<Uint8Array>,
      textContent: '',
      headers: {},
      browserVersion: '',
      userAgent: '',
      httpStatus: 200,
      operatorId: 'op',
      operatorName: 'Test Operator',
      toolVersion: '0.1.0',
      method: 'background',
      linkSource: { signed, rowId: source.id }
    })
    return { linked, contentHash }
  }

  async function htmlReport(name: string): Promise<string> {
    const outputPath = join(tempDir, name)
    await generateReport(
      caseId,
      {
        format: 'html',
        include: {
          captures: true,
          screenshots: false,
          auditTrail: true,
          notes: false,
          annotations: 'none'
        },
        exportClass: 'evidence',
        outputPath
      },
      captureLifecycle
    )
    return readFileSync(outputPath, 'utf-8')
  }

  // ADR-0040: the report's link rows come from the signed entry, so a Settings -> Database
  // edit of the row's mirror columns does not reach report.html.
  it("states a link Capture's source from its entry after the row was edited", async () => {
    const { linked, contentHash } = await ingestLinkCapture()
    updateRow(
      'captures',
      { id: linked.id },
      { link_href: 'http://forged.example/', linked_from_content_hash: 'f'.repeat(64) }
    )
    expect(getCapture(linked.id)?.linkHref).toBe('http://forged.example/')

    const report = await htmlReport('link-report.html')

    expect(report).toContain('http://example.com/linked')
    expect(report).toContain(contentHash)
    expect(report).not.toContain('forged.example')
    expect(report).not.toContain('f'.repeat(64))
  })

  it("quotes none of a link Capture's source in report.html when the local chain does not verify", async () => {
    await ingestLinkCapture()
    const manifestPath = join(tempDir, 'captures', caseId, 'manifest.jsonl')
    const original = readFileSync(manifestPath, 'utf-8')
    const tampered = original
      .replace('"linkHref":"http://example.com/linked"', '"linkHref":"http://tampered.example/"')
      .replace(
        /"linkedFromContentHash":"[0-9a-f]{64}"/,
        `"linkedFromContentHash":"${'e'.repeat(64)}"`
      )
    expect(tampered).toContain('tampered.example')
    expect(tampered).toContain('e'.repeat(64))
    writeFileSync(manifestPath, tampered, 'utf-8')

    const report = await htmlReport('link-tampered-chain.html')

    expect(report).toMatch(
      /<div class="rail-label">From a link in<\/div>\s*<div class="rail-value">not reported: the manifest chain did not verify<\/div>/
    )
    expect(report).not.toContain('tampered.example')
    expect(report).not.toContain('e'.repeat(64))
    expect(report).not.toContain('Link source SHA-256')
  })

  it('renders Trusted Time as a column orthogonal to integrity status', async () => {
    await ingest(caseId, '<html><body>Two axes</body></html>', 'https://example.com', 'Axes')

    const outputPath = join(tempDir, 'axes.html')
    const options: ExportOptions = {
      format: 'html',
      include: {
        captures: true,
        screenshots: false,
        auditTrail: true,
        notes: false,
        annotations: 'none'
      },
      exportClass: 'evidence',
      outputPath
    }

    await generateReport(caseId, options, captureLifecycle)
    const content = readFileSync(outputPath, 'utf-8')

    // Integrity and trusted time are orthogonal: a freshly-captured (un-stamped)
    // capture matches its recorded hash AND is on a local clock carrying no token.
    expect(content).toContain('Trusted time')
    expect(exhibitRow(content, 'Integrity at verification')).toContain(MATCHES)
    expect(content).toContain('Local clock — no RFC 3161 token')
  })

  it('counts only the selection when preflight is scoped to selected captures', async () => {
    // The dialog opened from the selection toolbar must not warn about
    // unstamped captures the operator did not select: they are not going to
    // export (PR #842 review).
    const { capture: selected } = await ingest(
      caseId,
      '<html><body>Selected</body></html>',
      'https://example.com/selected',
      'S'
    )
    await ingest(
      caseId,
      '<html><body>Unselected</body></html>',
      'https://example.com/unselected',
      'U'
    )

    expect(getExportPreflight(caseId)).toMatchObject({
      captureCount: 2,
      unstampedCaptureCount: 2
    })
    expect(getExportPreflight(caseId, [selected.id])).toMatchObject({
      captureCount: 1,
      unstampedCaptureCount: 1
    })
    // An empty selection is still a selection: it counts nothing, rather than
    // falling back to the whole case.
    expect(getExportPreflight(caseId, [])).toMatchObject({
      captureCount: 0,
      unstampedCaptureCount: 0
    })
  })

  // The figures the export dialog shows beside its items (#1555), against what each package holds.
  describe('the contents in the preflight', () => {
    const pages = ['a page', 'a longer page', 'the longest page here']
    const shared = Buffer.from('one screenshot of two pages')
    const alone = Buffer.from('a screenshot of its own')

    async function seedCaptures(): Promise<string[]> {
      const ids: string[] = []
      for (const [index, screenshot] of [shared, shared, alone].entries()) {
        const url = `https://example.com/${index}`
        ids.push((await ingest(caseId, pages[index], url, url, screenshot)).capture.id)
      }
      return ids
    }

    const sizeOf = (...parts: Array<string | Buffer>) =>
      parts.reduce((sum, part) => sum + Buffer.byteLength(part), 0)

    async function packaged(
      exportClass: ExportOptions['exportClass'],
      screenshots: boolean,
      captureIds?: string[]
    ) {
      const outputPath = join(tempDir, `contents-${Math.random().toString(36).slice(2)}.zip`)
      await generateReport(
        caseId,
        {
          format: 'zip',
          include: {
            captures: true,
            screenshots,
            auditTrail: false,
            notes: false,
            annotations: 'burned'
          },
          exportClass,
          outputPath,
          ...(captureIds ? { captureIds } : {})
        },
        captureLifecycle
      )
      const entries = [...readStoredZipEntries(outputPath)]
      const tally = (extension: string) => {
        const held = entries.filter(([name]) => name.endsWith(extension))
        return { files: held.length, bytes: sizeOf(...held.map(([, bytes]) => bytes)) }
      }
      return { pageArchives: tally('.mhtml'), screenshots: tally('.png') }
    }

    it('counts the files of the whole Case, and a shared screenshot once', async () => {
      await seedCaptures()

      const { contents } = getExportPreflight(caseId)

      expect(contents.pageArchives).toEqual({ files: 3, bytes: sizeOf(...pages) })
      expect(contents.screenshots).toEqual({
        captureCount: 3,
        stored: { files: 2, bytes: sizeOf(shared, alone) },
        recorded: { files: 2, bytes: sizeOf(shared, alone) }
      })
      expect(await packaged('evidence', true)).toEqual({
        pageArchives: contents.pageArchives,
        screenshots: contents.screenshots.stored
      })
      const copy = await packaged('working-copy', true)
      expect(copy.pageArchives).toEqual(contents.pageArchives)
      expect(copy.screenshots.files).toBe(contents.screenshots.captureCount)
    })

    it('counts only the files of a selection', async () => {
      const [first, , third] = await seedCaptures()

      const { contents } = getExportPreflight(caseId, [third])

      expect(contents.pageArchives).toEqual({ files: 1, bytes: sizeOf(pages[2]) })
      expect(contents.screenshots.captureCount).toBe(1)
      expect(contents.screenshots.stored).toEqual({ files: 1, bytes: sizeOf(alone) })
      expect(await packaged('evidence', true, [third])).toEqual({
        pageArchives: contents.pageArchives,
        screenshots: contents.screenshots.stored
      })
      expect(getExportPreflight(caseId, [first]).contents.screenshots.stored).toEqual({
        files: 1,
        bytes: sizeOf(shared)
      })
    })

    it('counts no file that is not on disk', async () => {
      const [first, , third] = await seedCaptures()
      rmSync(defaultCaptureStore.artifactPaths(caseId, first, 'mhtml').abs)
      rmSync(defaultCaptureStore.artifactPaths(caseId, first, 'png').abs)
      rmSync(defaultCaptureStore.artifactPaths(caseId, third, 'png').abs)

      const { contents } = getExportPreflight(caseId)

      expect(contents.pageArchives).toEqual({ files: 2, bytes: sizeOf(pages[1], pages[2]) })
      expect(contents.screenshots.captureCount).toBe(1)
      expect(contents.screenshots.stored).toEqual({ files: 1, bytes: sizeOf(shared) })
    })

    // A Capture from before screenshots were signed: the package holds its image only when asked.
    it('tells a screenshot with no recorded hash from those a signed entry records', async () => {
      await seedCaptures()
      const { capture } = await ingest(caseId, 'an old page')
      const unsigned = Buffer.from('a screenshot nothing signed')
      writeFileSync(defaultCaptureStore.artifactPaths(caseId, capture.id, 'png').abs, unsigned)

      const { screenshots } = getExportPreflight(caseId).contents

      expect(screenshots.stored).toEqual({ files: 3, bytes: sizeOf(shared, alone, unsigned) })
      expect(screenshots.recorded).toEqual({ files: 2, bytes: sizeOf(shared, alone) })
      expect((await packaged('evidence', true)).screenshots).toEqual(screenshots.stored)
      expect((await packaged('evidence', false)).screenshots).toEqual(screenshots.recorded)
    })
  })

  it('reports un-stamped captures in preflight and the HTML summary without blocking export', async () => {
    await ingest(caseId, '<html><body>Needs trusted time</body></html>', 'https://example.com', 'T')

    const preflight = getExportPreflight(caseId)
    expect(preflight).toMatchObject({
      captureCount: 1,
      stampedCaptureCount: 0,
      unstampedCaptureCount: 1,
      pendingCaptureCount: 1,
      noneCaptureCount: 0
    })

    const outputPath = join(tempDir, 'warning.html')
    await generateReport(
      caseId,
      {
        format: 'html',
        include: {
          captures: true,
          screenshots: false,
          auditTrail: true,
          notes: false,
          annotations: 'none'
        },
        exportClass: 'evidence',
        outputPath
      },
      captureLifecycle
    )

    const content = readFileSync(outputPath, 'utf-8')
    expect(content).toMatch(/\d+ exhibits? without trusted time/)
    // Whitespace-tolerant: the sentence wraps across source lines in the
    // template literal, so the emitted HTML carries a newline mid-phrase.
    const [banner] = content.match(
      /<div class="note"><p class="note-title">\d+ exhibits? without trusted time[\s\S]*?<\/div>/
    )!
    expect(banner).toMatch(/gives\s+no\s+independent\s+corroboration\s+of\s+that\s+time/)
  })

  it('names a package in the trusted-time banner only when the export is one (#1109)', async () => {
    await ingest(caseId, '<html><body>Banner scope</body></html>', 'https://example.com', 'B')
    const bannerOf = async (format: 'html' | 'zip'): Promise<string> => {
      const outputPath = join(tempDir, `banner.${format}`)
      await generateReport(
        caseId,
        {
          format,
          include: {
            captures: true,
            screenshots: false,
            auditTrail: false,
            notes: false,
            annotations: 'none'
          },
          exportClass: 'evidence',
          outputPath
        },
        captureLifecycle
      )
      const report =
        format === 'zip'
          ? readStoredZipEntries(outputPath).get('report.html')!.toString('utf-8')
          : readFileSync(outputPath, 'utf-8')
      const [banner] = report.match(
        /<div class="note"><p class="note-title">\d+ exhibits? without trusted time[\s\S]*?<\/div>/
      )!
      return banner
        .replace(/<[^>]+>/g, ' ')
        .replace(/\s+/g, ' ')
        .trim()
    }

    const standalone = await bannerOf('html')
    expect(standalone).toBe(
      '1 exhibit without trusted time 1 exhibit in this report carries no RFC 3161 token for its ' +
        'Content Hash. For it, the recorded time is the one in the case record, which Birdbrain ' +
        'takes from the clock of the computer that records an exhibit. This report gives no ' +
        'independent corroboration of that time.'
    )
    expect(standalone).not.toMatch(/package/i)

    expect(await bannerOf('zip')).toBe(
      '1 exhibit without trusted time 1 exhibit in this package carries no RFC 3161 token for its ' +
        'Content Hash. For it, the recorded time is the one in the case record, which Birdbrain ' +
        'takes from the clock of the computer that records an exhibit. This report gives no ' +
        'independent corroboration of that time.'
    )
  })

  it('names a package and evidence.json in the index sheet only when the export is one (#2095)', async () => {
    await ingest(caseId, '<html><body>Index scope</body></html>', 'https://example.com', 'I')
    // Returns the note's raw markup; `text` reduces it to the words a reader sees.
    const indexNoteOf = async (format: 'html' | 'pdf' | 'zip'): Promise<string> => {
      const outputPath = join(tempDir, `index.${format}`)
      await generateReport(
        caseId,
        {
          format,
          include: {
            captures: true,
            screenshots: false,
            auditTrail: false,
            notes: false,
            annotations: 'none'
          },
          exportClass: 'evidence',
          outputPath
        },
        captureLifecycle
      )
      const report =
        format === 'zip'
          ? readStoredZipEntries(outputPath).get('report.html')!.toString('utf-8')
          : readFileSync(outputPath, 'utf-8')
      const [, note] = report.match(
        /<h2>Exhibit index and verification results<\/h2>\s*<div class="rule-medium"><\/div>\s*<p class="fine">([\s\S]*?)<\/p>/
      )!
      return note
    }
    const text = (note: string): string =>
      note
        .replace(/<[^>]+>/g, ' ')
        .replace(/\s+/g, ' ')
        .trim()

    const standalone = text(await indexNoteOf('html'))
    expect(standalone).toBe(
      'Times are UTC. The digest column shows the first 16 hexadecimal characters of a ' +
        '64-character SHA-256 digest and is truncated for layout only; the full digest for ' +
        "every exhibit is printed on that exhibit's page. Exhibit numbers are the ones the Case " +
        'records. They are not positions in this table and can have gaps.'
    )
    expect(standalone).not.toMatch(/package|evidence\.json/i)
    // A PDF export writes the same single HTML file as an HTML export, with nothing beside it.
    expect(text(await indexNoteOf('pdf'))).toBe(standalone)

    // Raw markup, so the package's note is pinned byte for byte.
    expect(await indexNoteOf('zip')).toBe(
      'Times are UTC. The digest column shows the first 16 hexadecimal characters of a\n' +
        '  64-character SHA-256 digest and is truncated for layout only; the full digest for ' +
        'every exhibit\n' +
        "  is printed on that exhibit's page and in <code>evidence.json</code>. Exhibit " +
        'numbers are the\n' +
        '  ones the Case records. They are not positions in this table and can have gaps.'
    )
  })

  // #492: the preflight counts are printed in certification.html beside per-capture
  // rows resolved from the manifest alone. A capture with no manifest entry whose
  // mirror claims rfc3161 used to be counted as stamped, so the document could claim
  // trusted time above a row rendering the same capture as "Local clock only".
  it('counts trusted time from the manifest when the mirror overclaims', () => {
    const capture = insertCapture({
      caseId,
      url: 'https://legacy.example',
      title: 'Legacy',
      hash: 'y'.repeat(64),
      timestamp: '2024-01-01T00:00:00Z'
    })
    setCaptureTrustedTime(capture.id, 'rfc3161')

    expect(getExportPreflight(caseId)).toMatchObject({
      captureCount: 1,
      stampedCaptureCount: 0,
      unstampedCaptureCount: 1,
      pendingCaptureCount: 0,
      noneCaptureCount: 1
    })
  })

  // #581. A case older than per-entry signing carries both kinds of entry. The
  // report used to render every integrity-verified exhibit as plain "Verified",
  // so a reader could not tell which exhibits an RSA signature actually covered
  // without opening manifest.jsonl. Order matters: the chain may go v1 -> v2 as
  // the tool was upgraded, never back, so the legacy entry has to be written
  // first — a v1 entry after a signed one is tampering and verifyManifestChain
  // rejects it as a schema downgrade.
  it('names per-exhibit signature status when the chain mixes signed and legacy entries', async () => {
    const caseDir = join(tempDir, 'captures', caseId)
    await seedLegacyGenesisCapture(caseId, caseDir)

    await ingest(caseId, '<html><body>Signed</body></html>', 'https://example.com/signed', 'Signed')

    expect(verifyManifestChain(caseDir).valid).toBe(true)

    const outputPath = join(tempDir, 'mixed-evidence.zip')
    await generateReport(
      caseId,
      {
        format: 'zip',
        include: {
          captures: true,
          screenshots: false,
          auditTrail: true,
          notes: false,
          annotations: 'none'
        },
        exportClass: 'evidence',
        outputPath
      },
      captureLifecycle
    )

    const report = readStoredZipEntries(outputPath).get('report.html')!.toString('utf-8')
    expect(report).toContain('Entry signature')
    expect(report).toContain(
      "No per-entry signature covers this exhibit's Manifest Entry. An entry written before " +
        'per-entry signing has none.'
    )
    // Both states in one document: the disclosure is worthless if the unsigned
    // row reads the same as the signed one.
    expect(report).toContain('says only that the field is present')
  })

  // The runbook is the by-hand proof, so asserting its prose is not enough: run
  // the identification command it now gives against a real mixed chain and check
  // it names the unsigned entry and only that one. If the command drifts from
  // what jq accepts, or from the shape the export actually writes, this fails.
  it.skipIf(!HAS_JQ)(
    'ships a VERIFY.md whose unsigned-entry command finds the legacy entry',
    async () => {
      const caseDir = join(tempDir, 'captures', caseId)
      await seedLegacyGenesisCapture(caseId, caseDir)
      await ingest(
        caseId,
        '<html><body>Signed</body></html>',
        'https://example.com/signed',
        'Signed'
      )

      const outputPath = join(tempDir, 'runbook-evidence.zip')
      await generateReport(
        caseId,
        {
          format: 'zip',
          include: {
            captures: true,
            screenshots: false,
            auditTrail: true,
            notes: false,
            annotations: 'none'
          },
          exportClass: 'evidence',
          outputPath
        },
        captureLifecycle
      )

      const entries = readStoredZipEntries(outputPath)
      const runbook = entries.get('VERIFY.md')!.toString('utf-8')
      expect(runbook).toContain('Not every entry is signed')

      // Lift the jq filter out of the shipped document rather than restating it,
      // so the command under test is the one a reader is actually given.
      const filter = runbook.match(/jq -rn '(def unsigned:[^']+)' manifest\.jsonl/)?.[1]
      expect(filter).toBeDefined()

      const manifestPath = join(tempDir, 'runbook-manifest.jsonl')
      writeFileSync(manifestPath, entries.get('manifest.jsonl')!)
      const found = execFileSync('jq', ['-rn', filter!, manifestPath], { encoding: 'utf-8' })
        .trim()
        .split('\n')

      // One entry listed, and none failed. A filter that over-matched — listing the
      // signed entry too — would send a reader chasing a signature that is there.
      expect(found).toEqual([
        'unsigned: index 0 capture, schemaVersion 1',
        '1 of 2 entries carry a signature'
      ])
    }
  )

  // ADR-0023: VERIFY.md names the manifest schema a verifier must read to
  // verify the package, worked out from the entries the package encloses.
  describe('the manifest schema version VERIFY.md states (#1172)', () => {
    const exportRunbook = async (
      name: string
    ): Promise<{ runbook: string; entries: Map<string, Buffer> }> => {
      const outputPath = join(tempDir, `${name}.zip`)
      await generateReport(
        caseId,
        {
          format: 'zip',
          include: {
            captures: true,
            screenshots: false,
            auditTrail: true,
            notes: false,
            annotations: 'none'
          },
          exportClass: 'evidence',
          outputPath
        },
        captureLifecycle
      )
      const entries = readStoredZipEntries(outputPath)
      // The runbook wraps prose at any space, so it is read collapsed.
      const runbook = entries.get('VERIFY.md')!.toString('utf-8').replace(/\s+/g, ' ')
      return { runbook, entries }
    }

    // Every schemaVersion the package encloses, its chain's and its export entry's.
    const enclosedSchemaVersions = (entries: Map<string, Buffer>): number[] =>
      [
        ...entries.get('manifest.jsonl')!.toString('utf-8').split('\n').filter(Boolean),
        entries.get('export-entry.json')!.toString('utf-8')
      ].map((line) => (JSON.parse(line) as { schemaVersion: number }).schemaVersion)

    const statedRequired = (runbook: string): number | undefined => {
      const match = /This package needs a verifier that reads manifest schema (\d+)\./.exec(runbook)
      return match ? Number(match[1]) : undefined
    }

    it('states 2, the writing build and the releases page for schema-2 entries', async () => {
      const bytes = Buffer.from('schema two bytes')
      const capture = insertCapture({
        caseId,
        url: 'https://example.com/two',
        title: 'Schema two',
        hash: sha256Hex(bytes),
        timestamp: '2026-04-05T12:00:00.000Z'
      })
      await defaultCaptureStore.writeMhtmlStream(
        caseId,
        capture.id,
        Readable.from([bytes]) as unknown as ReadableStream<Uint8Array>
      )
      // No exhibitNumber: every capture ingested today carries one, which
      // stamps its entry 3.
      appendManifestEntry(join(tempDir, 'captures', caseId), {
        type: 'capture',
        captureId: capture.id,
        caseId,
        url: 'https://example.com/two',
        timestamp: '2026-04-05T12:00:00.000Z',
        contentHash: capture.hash,
        sizeBytes: bytes.length,
        operatorId: 'op',
        operatorName: 'Test Operator',
        toolVersion: '0.1.0'
      })

      const { runbook, entries } = await exportRunbook('schema-two')

      expect(enclosedSchemaVersions(entries)).toEqual([2, 2])
      expect(statedRequired(runbook)).toBe(2)
      expect(runbook).toContain(
        `Birdbrain ${resolveToolVersion()} wrote this package, and that build reads manifest ` +
          `schema up to ${MANIFEST_SCHEMA_VERSION}.`
      )
      expect(runbook).toContain(
        `Birdbrain releases are published, each with its source, at ${GITHUB_RELEASES_URL}.`
      )
    })

    it('states 3 for a case whose capture entry carries an Exhibit Number', async () => {
      await ingest(caseId, '<html><body>Numbered</body></html>')

      const { runbook, entries } = await exportRunbook('schema-three')

      expect(Math.max(...enclosedSchemaVersions(entries))).toBe(3)
      expect(statedRequired(runbook)).toBe(3)
    })

    // The export entry ships beside the chain and is stamped 2, so a chain of
    // older entries still needs a verifier that reads it.
    it('states 2, the export entry, for a chain of one unsigned v1 entry', async () => {
      await seedLegacyGenesisCapture(caseId, join(tempDir, 'captures', caseId))

      const { runbook, entries } = await exportRunbook('schema-one')

      expect(enclosedSchemaVersions(entries)).toEqual([1, 2])
      expect(statedRequired(runbook)).toBe(2)
    })
  })

  // A capture the chain never recorded has no signature to report and must not
  // borrow the signed wording by defaulting.
  it('reports no manifest entry rather than a signature status for an unchained capture', async () => {
    const orphan = insertCapture({
      caseId,
      url: 'https://unchained.example',
      title: 'Unchained',
      hash: createHash('sha256').update('unchained').digest('hex'),
      timestamp: '2026-04-05T10:00:00.000Z'
    })
    await defaultCaptureStore.writeMhtmlStream(
      caseId,
      orphan.id,
      Readable.from([Buffer.from('unchained')]) as unknown as ReadableStream<Uint8Array>
    )

    const outputPath = join(tempDir, 'unchained-evidence.zip')
    await generateReport(
      caseId,
      {
        format: 'zip',
        include: {
          captures: true,
          screenshots: false,
          auditTrail: true,
          notes: false,
          annotations: 'none'
        },
        exportClass: 'evidence',
        outputPath
      },
      captureLifecycle
    )

    const report = readStoredZipEntries(outputPath).get('report.html')!.toString('utf-8')
    expect(report).toContain('No Manifest Entry found')
  })

  it('does not record overallValid:true when auditTrail is excluded (no verifications)', async () => {
    await ingest(caseId, '<html><body>Unverified export</body></html>', 'https://example.com', 'U')

    const caseDir = join(tempDir, 'captures', caseId)
    const outputPath = join(tempDir, 'unverified-evidence.zip')
    const options: ExportOptions = {
      format: 'zip',
      include: {
        captures: true,
        screenshots: false,
        auditTrail: false,
        notes: false,
        annotations: 'none'
      },
      exportClass: 'evidence',
      outputPath
    }
    await generateReport(caseId, options, captureLifecycle)

    const manifest = readFileSync(join(caseDir, 'manifest.jsonl'), 'utf-8')
      .split('\n')
      .filter((l) => l.trim().length > 0)
      .map((l) => JSON.parse(l) as Record<string, unknown>)

    const exportEntry = manifest.find((e) => e.type === 'export')!
    expect(exportEntry.verificationResult).toMatchObject({
      overallValid: false,
      captureCount: 1,
      verifiedCount: 0,
      tamperedCount: 0,
      missingCount: 0
    })
  })

  // X25: a capture this build is too old to verify is neither verified,
  // tampered nor missing, and the report names it rather than a broken chain.
  it('counts a verifier-too-old capture in no bucket and labels it by name', async () => {
    await ingest(caseId, '<html><body>Newer chain</body></html>', 'https://example.com', 'N')
    const caseDir = join(tempDir, 'captures', caseId)
    const manifestPath = join(caseDir, 'manifest.jsonl')
    writeFileSync(manifestPath, appendFutureEntry(readFileSync(manifestPath, 'utf-8'), caseId))

    const outputPath = join(tempDir, 'too-old-evidence.zip')
    const options: ExportOptions = {
      format: 'zip',
      include: {
        captures: true,
        screenshots: false,
        auditTrail: true,
        notes: false,
        annotations: 'none'
      },
      exportClass: 'evidence',
      outputPath
    }
    await generateReport(caseId, options, captureLifecycle)

    const exportEntry = readFileSync(manifestPath, 'utf-8')
      .split('\n')
      .filter((l) => l.trim().length > 0)
      .map((l) => JSON.parse(l) as Record<string, unknown>)
      .find((e) => e.type === 'export')!
    expect(exportEntry.verificationResult).toEqual({
      overallValid: false,
      captureCount: 1,
      verifiedCount: 0,
      tamperedCount: 0,
      missingCount: 0
    })
    const report = readStoredZipEntries(outputPath).get('report.html')!.toString('utf-8')
    // The legend prints both phrases in every report; this is the capture's own row.
    const integrity = exhibitRow(report, 'Integrity at verification')
    expect(integrity).toContain('Not readable by this build')
    expect(integrity).toContain('not a finding of alteration')
    expect(report).not.toContain("so this result does not show the exhibit's place in the chain")
  })

  // #1662: the report names the state "Changed since capture", while every
  // machine-read field in the package keeps the stored value `tampered` that
  // existing packages and older verifiers read.
  it('labels a changed capture by its display name and still ships the stored value tampered', async () => {
    const { capture } = await ingest(caseId, '<html><body>Changed</body></html>')
    writeFileSync(join(tempDir, 'captures', capture.mhtmlPath!), 'mutated bytes')
    const manifestPath = join(tempDir, 'captures', caseId, 'manifest.jsonl')

    const outputPath = join(tempDir, 'changed-evidence.zip')
    const options: ExportOptions = {
      format: 'zip',
      include: {
        captures: true,
        screenshots: false,
        auditTrail: true,
        notes: false,
        annotations: 'none'
      },
      exportClass: 'evidence',
      outputPath
    }
    await generateReport(caseId, options, captureLifecycle)

    const entries = readStoredZipEntries(outputPath)
    const evidence = JSON.parse(entries.get('evidence.json')!.toString('utf-8')) as {
      captures: Array<{ id: string; integrityStatus?: string }>
    }
    expect(evidence.captures).toEqual([
      expect.objectContaining({ id: capture.id, integrityStatus: 'tampered' })
    ])
    const exportEntry = readFileSync(manifestPath, 'utf-8')
      .split('\n')
      .filter((l) => l.trim().length > 0)
      .map((l) => JSON.parse(l) as Record<string, unknown>)
      .find((e) => e.type === 'export')!
    expect(exportEntry.verificationResult).toMatchObject({ verifiedCount: 0, tamperedCount: 1 })

    const report = entries.get('report.html')!.toString('utf-8')
    // The legend names the state once whatever the case holds; a second
    // occurrence is this capture's own state.
    expect(report.split('Changed since capture').length - 1).toBeGreaterThan(1)
    expect(report).toContain(
      'A stored file of this capture no longer matches the hash recorded for it.'
    )
    expect(report).toMatch(/capture recorded there as changed since capture,\s+chain check failed/)
    expect(report).not.toMatch(/\bAltered\b|\bTampered\b/)
  })

  it('writes no zip when the export audit append throws', async () => {
    await ingest(caseId, '<html><body>Orphan check</body></html>', 'https://example.com', 'O')

    // The entry is appended BEFORE the zip is written (#398, so its signed line
    // can be packaged as export-entry.json), so a signing failure leaves no
    // orphaned package behind — nothing has been written at all.
    const spy = vi.spyOn(manifest, 'appendManifestEntry').mockImplementation(() => {
      throw new Error('signing key failure')
    })

    const outputPath = join(tempDir, 'orphan-evidence.zip')
    const options: ExportOptions = {
      format: 'zip',
      include: {
        captures: true,
        screenshots: false,
        auditTrail: true,
        notes: false,
        annotations: 'none'
      },
      exportClass: 'evidence',
      outputPath
    }

    try {
      await expect(generateReport(caseId, options, captureLifecycle)).rejects.toThrow(
        /signing key failure/
      )
      expect(existsSync(outputPath)).toBe(false)
    } finally {
      spy.mockRestore()
    }
  })

  it('generates report without optional sections', async () => {
    await ingest(caseId, 'payload', 'https://example.com', 'Minimal')

    const outputPath = join(tempDir, 'minimal.html')
    const options: ExportOptions = {
      format: 'html',
      include: {
        captures: true,
        screenshots: false,
        auditTrail: false,
        notes: false,
        annotations: 'none'
      },
      exportClass: 'evidence',
      outputPath
    }

    await generateReport(caseId, options, captureLifecycle)
    const content = readFileSync(outputPath, 'utf-8')
    expect(content).toContain('Export Test Case')
    // With no verification run, the report must decline to make an integrity
    // finding rather than silently reproducing a stale one.
    expect(content).toContain('No verification was run for this export.')
    expect(exhibitRow(content, 'Integrity at verification')).toContain(
      'Not verified in this export'
    )
  })

  it('escapes HTML in report output', async () => {
    await ingest(caseId, 'payload', 'https://example.com', '<script>alert("xss")</script>')

    const outputPath = join(tempDir, 'escaped.html')
    await generateReport(
      caseId,
      {
        format: 'html',
        include: {
          captures: true,
          screenshots: false,
          auditTrail: false,
          notes: false,
          annotations: 'none'
        },
        exportClass: 'evidence',
        outputPath
      },
      captureLifecycle
    )

    const content = readFileSync(outputPath, 'utf-8')
    expect(content).not.toContain('<script>alert')
    expect(content).toContain('&lt;script&gt;')
  })

  it('burns annotations into the embedded screenshot when include.annotations is burned', async () => {
    const c = createCase({ name: 'Burn' })
    const cap = insertCapture({
      caseId: c.id,
      url: 'https://example.com',
      title: 'X',
      hash: 'h',
      timestamp: new Date().toISOString()
    })
    ensureCaseDir(c.id)
    const pngPath = defaultCaptureStore.artifactPaths(c.id, cap.id, 'png').abs
    const white = await sharp({
      create: {
        width: 100,
        height: 100,
        channels: 4,
        background: { r: 255, g: 255, b: 255, alpha: 1 }
      }
    })
      .png()
      .toBuffer()
    writeFileSync(pngPath, white)

    saveAnnotations({
      captureId: cap.id,
      shapes: [{ kind: 'redact', id: 'r', x: 20, y: 20, w: 40, h: 40, mode: 'solid' }],
      imageWidth: 100,
      imageHeight: 100
    })

    const outPath = join(tempDir, 'report.html')
    const options: ExportOptions = {
      format: 'html',
      include: {
        captures: true,
        screenshots: true,
        auditTrail: false,
        notes: false,
        annotations: 'burned'
      },
      exportClass: 'evidence',
      outputPath: outPath
    }
    await generateReport(c.id, options, captureLifecycle)

    const html = readFileSync(outPath, 'utf-8')
    const match = html.match(/data:image\/png;base64,([A-Za-z0-9+/=]+)/)
    if (!match) throw new Error('No base64 image found in exported HTML')
    const buf = Buffer.from(match[1], 'base64')
    const { data, info } = await sharp(buf).raw().toBuffer({ resolveWithObject: true })
    const pixelAt = (x: number, y: number): [number, number, number] => {
      const idx = (y * info.width + x) * info.channels
      return [data[idx], data[idx + 1], data[idx + 2]]
    }
    expect(pixelAt(40, 40)).toEqual([0, 0, 0])
    expect(pixelAt(80, 80)).toEqual([255, 255, 255])
  })

  // --- report.html must never cite a file the package does not contain ---

  it('fails a package whose signed page archive is gone even when no verification runs', async () => {
    const { capture } = await ingest(caseId, '<html>gone</html>', 'https://example.com/gone', 'G')
    // Delete the stored archive after ingest, then export without an audit trail
    // so no verification result exists to infer absence from (#2225).
    rmSync(defaultCaptureStore.artifactPaths(caseId, capture.id, 'mhtml').abs)

    const outputPath = join(tempDir, 'missing-archive.zip')
    await expect(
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
          outputPath
        },
        captureLifecycle
      )
    ).rejects.toThrow(
      new Error(
        `No package was written: could not read the page archive of Capture ${capture.id} ` +
          `(pages/${capture.id}.mhtml), which a signed entry records.`
      )
    )
    expect(existsSync(outputPath)).toBe(false)
  })

  it('cites no screenshot path when screenshots are excluded from the package', async () => {
    const { capture } = await ingest(caseId, '<html>s</html>', 'https://example.com/s', 'S')
    ensureCaseDir(caseId)
    const png = await sharp({
      create: { width: 10, height: 10, channels: 4, background: { r: 1, g: 1, b: 1, alpha: 1 } }
    })
      .png()
      .toBuffer()
    writeFileSync(defaultCaptureStore.artifactPaths(caseId, capture.id, 'png').abs, png)

    const outputPath = join(tempDir, 'no-screenshots.zip')
    await generateReport(
      caseId,
      {
        format: 'zip',
        include: {
          captures: true,
          screenshots: false,
          auditTrail: true,
          notes: false,
          annotations: 'none'
        },
        exportClass: 'evidence',
        outputPath
      },
      captureLifecycle
    )

    const entries = readStoredZipEntries(outputPath)
    const html = entries.get('report.html')!.toString('utf-8')

    expect([...entries.keys()].some((k) => k.startsWith('screenshots/'))).toBe(false)
    // The methodology section still explains content-addressing in prose; what
    // must not appear is a citation of a specific screenshot file.
    expect(html).not.toMatch(/screenshots\/[0-9a-f]{64}\.png/)
  })

  it('names the shared timestamp token path for captures with a duplicate content hash', async () => {
    const payload = '<html>dupe</html>'
    const a = await ingest(caseId, payload, 'https://example.com/a', 'A')
    const b = await ingest(caseId, payload, 'https://example.com/b', 'B')
    expect(a.capture.hash).toBe(b.capture.hash)

    // A token that actually stamps the shared digest: only an admitted token is
    // packaged now, so the dedup rule can only be shown with one (#1108).
    const token = buildSyntheticToken({
      contentHash: a.capture.hash,
      genTime: new Date('2026-04-05T12:01:00.000Z'),
      tsaDnsName: 'tsa.example.com'
    })
    appendManifestEntry(join(tempDir, 'captures', caseId), {
      type: 'timestamp',
      caseId,
      captureContentHash: a.capture.hash,
      timestamp: '2026-04-05T12:01:00.000Z',
      tsaToken: token.toString('base64'),
      operatorId: 'op',
      operatorName: 'Test Operator',
      toolVersion: '0.1.0'
    })

    const outputPath = join(tempDir, 'dupe-token.zip')
    await generateReport(
      caseId,
      {
        format: 'zip',
        include: {
          captures: true,
          screenshots: false,
          auditTrail: true,
          notes: false,
          annotations: 'none'
        },
        exportClass: 'evidence',
        outputPath
      },
      captureLifecycle
    )

    const entries = readStoredZipEntries(outputPath)
    const html = entries.get('report.html')!.toString('utf-8')
    const tokenPaths = [...entries.keys()].filter((k) => k.startsWith('timestamps/'))

    // One token file is packaged for the shared hash; both exhibits must cite it
    // rather than each naming a file after its own capture id.
    expect(tokenPaths).toHaveLength(1)
    for (const cited of html.match(/timestamps\/[\w-]+\.tst/g) ?? []) {
      expect(tokenPaths).toContain(cited)
    }
  })

  it('does not describe companion files for a standalone HTML export', async () => {
    await ingest(caseId, '<html>standalone</html>')
    const outputPath = join(tempDir, 'standalone.html')
    await generateReport(
      caseId,
      {
        format: 'html',
        include: {
          captures: true,
          screenshots: false,
          auditTrail: true,
          notes: false,
          annotations: 'none'
        },
        exportClass: 'evidence',
        outputPath
      },
      captureLifecycle
    )

    const html = readFileSync(outputPath, 'utf-8')
    expect(html).toContain('This is a standalone report, not an evidence package')
    expect(html).toContain('These steps require an evidence package')
    expect(html).not.toContain('lists every other file in this package')
    // The verification steps still name pages/ generically — deliberately, so a
    // reader knows what to request. What must not appear is a per-exhibit
    // citation of a file this export did not write.
    expect(html).not.toMatch(/pages\/[0-9a-f-]{36}\.mhtml/)
    expect(html).not.toMatch(/timestamps\/[0-9a-f-]{36}\.tst/)
  })

  it('discloses burned annotations when shapes exist but no pins do', async () => {
    const c = createCase({ name: 'Shapes only' })
    ensureCaseDir(c.id)
    const white = await sharp({
      create: {
        width: 50,
        height: 50,
        channels: 4,
        background: { r: 255, g: 255, b: 255, alpha: 1 }
      }
    })
      .png()
      .toBuffer()
    const cap = insertCapture({
      caseId: c.id,
      url: 'https://example.com',
      title: 'X',
      hash: 'h',
      screenshotHash: createHash('sha256').update(white).digest('hex'),
      timestamp: new Date().toISOString()
    })
    writeFileSync(defaultCaptureStore.artifactPaths(c.id, cap.id, 'png').abs, white)

    // A redaction burns pixels without producing any pin — the case where
    // inferring "annotated" from pins.length silently omits the disclosure.
    saveAnnotations({
      captureId: cap.id,
      shapes: [{ kind: 'redact', id: 'r', x: 10, y: 10, w: 20, h: 20, mode: 'solid' }],
      imageWidth: 50,
      imageHeight: 50
    })

    const outputPath = join(tempDir, 'shapes-only.html')
    await generateReport(
      c.id,
      {
        format: 'html',
        include: {
          captures: true,
          screenshots: true,
          auditTrail: false,
          notes: false,
          annotations: 'burned'
        },
        exportClass: 'evidence',
        outputPath
      },
      captureLifecycle
    )

    const html = readFileSync(outputPath, 'utf-8')
    expect(html).toContain('This image differs from the original on purpose:')
    // The digest belongs to the unannotated original, not to the pixels shown,
    // and the caption must say so rather than inviting a false mismatch.
    expect(html).toContain('unannotated original SHA-256')
    expect(html).toContain('that mismatch is expected rather than evidence of alteration')
  })

  it('escapes an unparseable capture timestamp instead of emitting it as markup', async () => {
    const c = createCase({ name: 'Bad clock' })
    insertCapture({
      caseId: c.id,
      url: 'https://example.com',
      title: 'X',
      hash: 'h',
      timestamp: '<img src=x onerror=alert(1)>'
    })

    const outputPath = join(tempDir, 'bad-timestamp.html')
    await generateReport(
      c.id,
      {
        format: 'html',
        include: {
          captures: true,
          screenshots: false,
          auditTrail: false,
          notes: false,
          annotations: 'none'
        },
        exportClass: 'evidence',
        outputPath
      },
      captureLifecycle
    )

    const html = readFileSync(outputPath, 'utf-8')
    expect(html).not.toContain('<img src=x')
    expect(html).toContain('&lt;img src=x onerror=alert(1)&gt;')
  })

  // --- the report must not assert more than the export established ---

  it('does not have the operator attest to a verification run that did not happen', async () => {
    await ingest(caseId, '<html>unverified</html>')
    const outputPath = join(tempDir, 'no-verify.html')
    await generateReport(
      caseId,
      {
        format: 'html',
        include: {
          captures: true,
          screenshots: false,
          auditTrail: false,
          notes: false,
          annotations: 'none'
        },
        exportClass: 'evidence',
        outputPath
      },
      captureLifecycle
    )

    const html = readFileSync(outputPath, 'utf-8')
    // The signature block is the statement an operator signs; it must not claim
    // digests were recomputed when nothing recomputed them.
    expect(html).not.toMatch(/those produced by the tool at the verification run/)
    expect(html).toMatch(/No verification was run for this\s+export/)
    expect(html).toContain('I make no statement about')
  })

  it('scopes the signed statement to what the verification run recomputed (#1107)', async () => {
    await ingest(caseId, '<html>signed scope</html>')
    const statementOf = async (auditTrail: boolean): Promise<string> => {
      const outputPath = join(tempDir, `statement-${auditTrail}.html`)
      await generateReport(
        caseId,
        {
          format: 'html',
          include: {
            captures: true,
            screenshots: false,
            auditTrail,
            notes: false,
            annotations: 'none'
          },
          exportClass: 'evidence',
          outputPath
        },
        captureLifecycle
      )
      const [, section] = readFileSync(outputPath, 'utf-8').match(
        /<h2>Operator statement<\/h2>([\s\S]*?)<\/section>/
      )!
      return section.replace(/<[^>]+>/g, '').replace(/\s+/g, ' ')
    }

    // The cover's trusted-time tally is read from a manifest snapshot taken after
    // the run, and the printed digests are the recorded ones, so the sentence the
    // operator signs must claim neither.
    const verified = await statementOf(true)
    expect(verified).toContain(
      'and the integrity results reproduced here are those produced by the tool at the ' +
        'verification run recorded under “Manifest reference”.'
    )
    expect(verified).not.toMatch(/counts|trusted|digest/i)

    expect(await statementOf(false)).toContain(
      'I have not altered the captures or the manifest. No verification ' +
        'was run for this export, so the digests reproduced here are those recorded for each ' +
        'capture rather than values recomputed from the stored bytes at the time of export, and ' +
        'I make no statement about whether the stored bytes still match them.'
    )
  })

  // The Export dialog shows this statement before the package is written (#2594). It learns from
  // the preflight whether a run has anything to verify, so each form is checked beside that answer.
  describe('the statement the Export dialog shows', () => {
    const statementOf = async (
      ofCase: string,
      auditTrail: boolean,
      captureIds?: string[]
    ): Promise<{ statement: string; operator: string }> => {
      const outputPath = join(tempDir, 'dialog-statement.zip')
      await generateReport(
        ofCase,
        {
          format: 'zip',
          include: {
            captures: true,
            screenshots: true,
            auditTrail,
            notes: false,
            annotations: 'none'
          },
          exportClass: 'evidence',
          outputPath,
          ...(captureIds ? { captureIds } : {})
        },
        captureLifecycle
      )
      const [, section] = readStoredZipEntries(outputPath)
        .get('report.html')!
        .toString('utf-8')
        .match(/<h2>Operator statement<\/h2>([\s\S]*?)<\/section>/)!
      const [statement, operator, ...rest] = [...section.matchAll(/<p>([\s\S]*?)<\/p>/g)].map(
        ([, paragraph]) => folded(paragraph.replace(/<\/?strong>/g, ''))
      )
      expect(rest).toEqual([])
      return { statement, operator }
    }

    it('takes the form of the verification choice when the Case holds a Capture', async () => {
      await ingest(caseId, '<html>statement</html>')

      expect(getExportPreflight(caseId).holdsExhibits).toBe(true)
      expect((await statementOf(caseId, true)).statement).toBe(STATEMENT_VERIFIED)
      expect((await statementOf(caseId, false)).statement).toBe(STATEMENT_UNVERIFIED)
    })

    it('says no verification ran for a Case that holds nothing, even with it on', async () => {
      const { id } = createCase({ name: 'Nothing held' })

      expect(getExportPreflight(id).holdsExhibits).toBe(false)
      expect((await statementOf(id, true)).statement).toBe(STATEMENT_UNVERIFIED)
    })

    it('refers to the run for a Case that holds only a committed file', async () => {
      await commitStagedFiles(caseId, await pooledFile(caseId, tempDir))

      expect(getExportPreflight(caseId)).toMatchObject({ captureCount: 0, holdsExhibits: true })
      expect((await statementOf(caseId, true)).statement).toBe(STATEMENT_VERIFIED)
    })

    it('asks of a selection only what the selection covers', async () => {
      const { capture } = await ingest(caseId, '<html>selected</html>')
      await commitStagedFiles(caseId, await pooledFile(caseId, tempDir))
      const file = listExhibits(caseId).find(({ kind }) => kind !== 'capture')!

      for (const id of [capture.id, file.id]) {
        expect(getExportPreflight(caseId, [id]).holdsExhibits).toBe(true)
        expect((await statementOf(caseId, true, [id])).statement).toBe(STATEMENT_VERIFIED)
      }
      // The export refuses these two, and the preflight does not throw over them.
      expect(getExportPreflight(caseId, []).holdsExhibits).toBe(false)
      expect(getExportPreflight(caseId, ['not-in-the-case']).holdsExhibits).toBe(false)
    })

    it('names the Operator with the role and organisation', async () => {
      updateSettings({
        operatorName: 'Riley Quinn',
        operatorRole: 'Analyst',
        operatorOrganization: 'Harbour Watch'
      })

      expect((await statementOf(caseId, true)).operator).toBe(
        'Operator: Riley Quinn — Analyst, Harbour Watch.'
      )
    })
  })

  it('says why it names no head when the last line of the Manifest cannot be read', async () => {
    await ingest(caseId, '<html>unreadable tail</html>')
    const manifestPath = join(tempDir, 'captures', caseId, 'manifest.jsonl')
    writeFileSync(manifestPath, `${readFileSync(manifestPath, 'utf-8')}not json\n`)

    const outputPath = join(tempDir, 'unreadable-tail.html')
    await generateReport(
      caseId,
      {
        format: 'html',
        include: {
          captures: true,
          screenshots: false,
          auditTrail: true,
          notes: false,
          annotations: 'none'
        },
        exportClass: 'evidence',
        outputPath
      },
      captureLifecycle
    )

    const html = readFileSync(outputPath, 'utf-8')
    // Once on the cover and once under "Manifest reference".
    expect(
      html.split(
        'Not available: the Manifest holds no entry, or this export could not read its last line.'
      )
    ).toHaveLength(3)
    expect(html).not.toContain('Head entry hash')
  })

  it('qualifies the attestation statement rather than claiming it for every capture', async () => {
    await ingest(caseId, '<html>scope</html>')
    const outputPath = join(tempDir, 'scope.html')
    await generateReport(
      caseId,
      {
        format: 'html',
        include: {
          captures: true,
          screenshots: false,
          auditTrail: true,
          notes: false,
          annotations: 'none'
        },
        exportClass: 'evidence',
        outputPath
      },
      captureLifecycle
    )

    const html = readFileSync(outputPath, 'utf-8')
    expect(html).toContain('Of each exhibit marked “Matches the recorded hash”')
    expect(html).toMatch(/never for the captures described as a whole/)
    // The unconditional form claimed every capture rehashed, contradicting any
    // exhibit recorded as altered, absent or unverified.
    expect(html).not.toMatch(/That the stored bytes of each capture recompute/)
  })

  it('takes trusted time from the manifest, not the capture row mirror', async () => {
    const { capture } = await ingest(caseId, '<html>mirror</html>')
    // Corrupt the rebuildable mirror so it claims trusted time the manifest
    // cannot support. The exhibit must follow the manifest.
    setCaptureTrustedTime(capture.id, 'rfc3161')

    const outputPath = join(tempDir, 'stale-mirror.html')
    await generateReport(
      caseId,
      {
        format: 'html',
        include: {
          captures: true,
          screenshots: false,
          auditTrail: false,
          notes: false,
          annotations: 'none'
        },
        exportClass: 'evidence',
        outputPath
      },
      captureLifecycle
    )

    const html = readFileSync(outputPath, 'utf-8')
    // A v2+ capture with no timestamp entry is 'pending' by the manifest, so
    // that is what the exhibit must state — not the mirror's 'rfc3161'.
    expect(html).toContain('Local clock — no RFC 3161 token')
    expect(html).toContain(TRUSTED_TIME_LABELS.pending)
    expect(exhibitSheets(html)).not.toContain('RFC 3161 token retained')
  })

  it('labels an exhibit image with the digest of the bytes it reproduces', async () => {
    const c = createCase({ name: 'Sidecar drift' })
    ensureCaseDir(c.id)
    const png = await sharp({
      create: { width: 20, height: 20, channels: 4, background: { r: 9, g: 9, b: 9, alpha: 1 } }
    })
      .png()
      .toBuffer()
    // Record a digest that does not match the bytes on disk, as happens when the
    // sidecar changes after ingest.
    const cap = insertCapture({
      caseId: c.id,
      url: 'https://example.com',
      title: 'X',
      hash: 'h',
      screenshotHash: 'f'.repeat(64),
      timestamp: new Date().toISOString()
    })
    writeFileSync(defaultCaptureStore.artifactPaths(c.id, cap.id, 'png').abs, png)

    const outputPath = join(tempDir, 'sidecar-drift.html')
    await generateReport(
      c.id,
      {
        format: 'html',
        include: {
          captures: true,
          screenshots: true,
          auditTrail: false,
          notes: false,
          annotations: 'none'
        },
        exportClass: 'evidence',
        outputPath
      },
      captureLifecycle
    )

    const html = readFileSync(outputPath, 'utf-8')
    const actual = createHash('sha256').update(png).digest('hex')
    expect(html).toContain(`image SHA-256 ${actual}`)
    expect(html).toContain('no longer matches the digest recorded for it')
    expect(html).toContain('f'.repeat(64))
  })

  // #798: a Capture with no token was signed no earlier than the latest token ahead of it.
  describe('the time limit of a Capture with no token', () => {
    const stamp = (hash: string, genTime = '2026-04-05T12:01:00.000Z'): void => {
      const token = buildSyntheticToken({
        contentHash: hash,
        genTime: new Date(genTime),
        tsaDnsName: 'tsa.example.com'
      })
      appendManifestEntry(join(tempDir, 'captures', caseId), {
        type: 'timestamp',
        caseId,
        captureContentHash: hash,
        // Another time than the token's, which is the one that counts.
        timestamp: '2026-04-05T12:30:00.000Z',
        tsaToken: token.toString('base64'),
        operatorId: 'op',
        operatorName: 'Test Operator',
        toolVersion: '0.1.0'
      })
    }
    const sentence = (index: number, time = '2026-04-05T12:01:00Z'): string =>
      `This Capture's Manifest Entry was signed no earlier than ${time}, the time ` +
      `tsa.example.com states in the token of Manifest Entry #${index}. This dates the entry, ` +
      'not the moment the page loaded.'
    const limitsIn = (html: string): string[] =>
      html.match(/This Capture's Manifest Entry was signed[^<]*?the page loaded\./g) ?? []
    // The Exhibit's own sheet in report.html.
    const sheetOf = (html: string, title: string): string => {
      const sheet = html
        .split('<section class="sheet exhibit">')
        .slice(1)
        .find((s) => s.split('</section>')[0].includes(title))
      if (!sheet) throw new Error(`no exhibit sheet names ${title}`)
      return sheet.split('</section>')[0]
    }

    async function exported(
      name: string,
      options: Partial<ExportOptions> = {}
    ): Promise<{ report: string; certification: string; evidence: Record<string, unknown> }> {
      const outputPath = join(tempDir, name)
      await generateReport(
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
          ...options
        },
        captureLifecycle
      )
      const entries = readStoredZipEntries(outputPath)
      const text = (file: string): string => entries.get(file)!.toString('utf-8')
      return {
        report: text('report.html'),
        certification: text('certification.html'),
        evidence: JSON.parse(text('evidence.json'))
      }
    }

    it('is stated in the report and the certification, and only for that Capture', async () => {
      const first = await ingest(caseId, '<html>one</html>', 'https://example.com/1', 'Before')
      const second = await ingest(caseId, '<html>two</html>', 'https://example.com/2', 'Stamped')
      stamp(second.capture.hash)
      const third = await ingest(caseId, '<html>three</html>', 'https://example.com/3', 'After')

      const { report, certification, evidence } = await exported('limit.zip')

      expect(sheetOf(report, 'After')).toContain(
        `${sentence(2)} This report has not checked the authority's signature on that token; ` +
          'VERIFY.md step 6d gives that check.'
      )
      expect(sheetOf(report, 'After')).toContain(TRUSTED_TIME_LABELS.pending)
      expect(limitsIn(report)).toEqual([sentence(2)])
      expect(limitsIn(certification)).toEqual([sentence(2)])
      // The machine-readable index states the axis alone, as before.
      expect(evidence.captures).toEqual([
        expect.objectContaining({ id: first.capture.id, trustedTime: 'pending' }),
        expect.objectContaining({ id: second.capture.id, trustedTime: 'rfc3161' }),
        expect.objectContaining({ id: third.capture.id, trustedTime: 'pending' })
      ])
      // Checked by key and by sentence: a certificate the index lists can name a "Limited" company.
      const index = JSON.stringify(evidence)
      expect(index.match(/"[^"]*limit[^"]*":/gi)).toBeNull()
      expect(index).not.toContain('was signed no earlier than')
    })

    it('counts the token of a Capture deleted since, and of one left out of the export', async () => {
      const doomed = await ingest(caseId, '<html>doomed</html>', 'https://example.com/d', 'Doomed')
      stamp(doomed.capture.hash)
      const near = await ingest(caseId, '<html>near</html>', 'https://example.com/n', 'Near')
      await captureLifecycle.delete(doomed.capture.id, 'pipeline-test')
      const leftOut = await ingest(caseId, '<html>out</html>', 'https://example.com/o', 'Left out')
      stamp(leftOut.capture.hash, '2026-04-05T12:05:00.000Z')
      const far = await ingest(caseId, '<html>far</html>', 'https://example.com/f', 'Far')

      const { report, certification } = await exported('limit-gone.zip', {
        captureIds: [near.capture.id, far.capture.id]
      })

      expect(sheetOf(report, 'Near')).toContain(sentence(1))
      expect(sheetOf(report, 'Far')).toContain(sentence(5, '2026-04-05T12:05:00Z'))
      expect(limitsIn(certification).sort()).toEqual([
        sentence(1),
        sentence(5, '2026-04-05T12:05:00Z')
      ])
    })

    it('tells apart two Captures with one Content Hash', async () => {
      await ingest(caseId, '<html>same</html>', 'https://example.com/a', 'Same early')
      const other = await ingest(caseId, '<html>other</html>', 'https://example.com/x', 'Other')
      stamp(other.capture.hash)
      await ingest(caseId, '<html>same</html>', 'https://example.com/b', 'Same late')

      const { report } = await exported('limit-same.zip')

      expect(limitsIn(sheetOf(report, 'Same early'))).toEqual([])
      expect(limitsIn(sheetOf(report, 'Same late'))).toEqual([sentence(2)])
    })

    it('is not stated for a Duplicate', async () => {
      const source = await ingest(caseId, '<html>src</html>', 'https://example.com/s', 'Source')
      const other = await ingest(caseId, '<html>other</html>', 'https://example.com/x', 'Other')
      stamp(other.capture.hash)
      const duplicate = await captureLifecycle.duplicate(source.capture.id)
      expect(duplicate.status).toBe('duplicated')

      const { report, certification } = await exported('limit-duplicate.zip')

      expect(limitsIn(report)).toEqual([])
      expect(certification).not.toContain('time limit')
    })

    it('sends the reader of a standalone report to a package for the check', async () => {
      const first = await ingest(caseId, '<html>one</html>', 'https://example.com/1', 'Stamped')
      stamp(first.capture.hash)
      await ingest(caseId, '<html>two</html>', 'https://example.com/2', 'After')
      const outputPath = join(tempDir, 'limit.html')
      await generateReport(
        caseId,
        {
          format: 'html',
          include: {
            captures: true,
            screenshots: false,
            auditTrail: false,
            notes: false,
            annotations: 'none'
          },
          exportClass: 'evidence',
          outputPath
        },
        captureLifecycle
      )

      expect(sheetOf(readFileSync(outputPath, 'utf-8'), 'After')).toContain(
        `${sentence(1)} This report has not checked the authority's signature on that token; ` +
          'VERIFY.md step 6d, in an Evidence Package exported from this Case, gives that check.'
      )
    })

    // The read itself, over chains an export would refuse or cannot make here.
    describe('resolveExportTimeLimits', () => {
      const LIMIT = {
        stampedAt: '2026-04-05T12:01:00.000Z',
        tsaName: 'tsa.example.com',
        stampIndex: 1
      }

      async function stampedThenPlain() {
        const { capture: first } = await ingest(caseId, '<html>one</html>')
        stamp(first.hash)
        const { capture: plain } = await ingest(caseId, '<html>two</html>')
        return { first, plain }
      }
      const snapshot = () => manifest.readManifestSnapshot(join(tempDir, 'captures', caseId))
      const pending = (id: string) =>
        new Map<string, TrustedTimeResult>([[id, { trustedTime: 'pending' }]])
      const same = (id: string): string => id

      it('gives none for a chain that does not verify', async () => {
        const { plain } = await stampedThenPlain()
        const good = snapshot()
        const resolve = (from: ManifestSnapshot) =>
          resolveExportTimeLimits([plain], pending(plain.id), from, { chains: [] }, same)

        expect(resolve(good)).toEqual(new Map([[plain.id, LIMIT]]))
        const jsonl = Buffer.from(
          good.jsonl.toString('utf-8').replace('12:30:00.000Z', '12:31:00.000Z')
        )
        expect(jsonl.equals(good.jsonl)).toBe(false)
        expect(resolve({ ...good, jsonl })).toEqual(new Map())
      })

      it('reads the entry by the id it was signed under', async () => {
        const { plain } = await stampedThenPlain()
        const renamed = { ...plain, id: 'renamed-by-an-import' }
        const resolve = (chainIdOf: (id: string) => string) =>
          resolveExportTimeLimits(
            [renamed],
            pending(renamed.id),
            snapshot(),
            { chains: [] },
            chainIdOf
          )

        expect(resolve(() => plain.id)).toEqual(new Map([[renamed.id, LIMIT]]))
        expect(resolve(same)).toEqual(new Map())
      })

      it('gives none for an id that entries of two chains carry', async () => {
        const { plain } = await stampedThenPlain()
        const own = snapshot()
        const resolve = (peerEntries: Record<string, unknown>[]) =>
          resolveExportTimeLimits(
            [plain],
            pending(plain.id),
            own,
            {
              chains: [],
              verification: {
                localInstallationId: 'local',
                entries: new Map([
                  ['local', own.entries],
                  ['peer', peerEntries]
                ])
              } as unknown as SharedCaseVerifyResult
            },
            same
          )

        expect(resolve([])).toEqual(new Map([[plain.id, LIMIT]]))
        expect(resolve([{ type: 'capture', index: 0, captureId: plain.id }])).toEqual(new Map())
      })
    })
  })

  it('claims RFC 3161 trusted time only when the token is in the package', async () => {
    const { capture } = await ingest(caseId, '<html>tt</html>')
    // A synthetic token whose messageImprint matches the capture hash, so
    // trusted-time resolution actually yields rfc3161 rather than pending.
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

    const outputPath = join(tempDir, 'tt-consistency.zip')
    await generateReport(
      caseId,
      {
        format: 'zip',
        // auditTrail off, so the claim comes from the manifest fallback rather
        // than from a verification result — the path that read a stale mirror.
        include: {
          captures: true,
          screenshots: false,
          auditTrail: false,
          notes: false,
          annotations: 'none'
        },
        exportClass: 'evidence',
        outputPath
      },
      captureLifecycle
    )

    const entries = readStoredZipEntries(outputPath)
    const html = entries.get('report.html')!.toString('utf-8')
    const packagedTokens = [...entries.keys()].filter((k) => k.startsWith('timestamps/'))

    // The trusted-time index and the token paths come from one manifest
    // snapshot, so a claimed token is always a packaged token.
    expect(packagedTokens).toHaveLength(1)
    expect(exhibitSheets(html)).toContain('RFC 3161 token retained')
    expect(exhibitSheets(html)).toContain(TRUSTED_TIME_LABELS.rfc3161)
    expect(html).toContain(packagedTokens[0])
  })

  it('encloses no token for a capture whose token attests other content (#1108)', async () => {
    const { capture } = await ingest(caseId, '<html>wrong imprint</html>')
    // Known answer: the DigiCert fixture stamps the digest recorded beside it
    // in content-hash.txt, and that digest is not this capture's. The packager
    // has to read the token the way the resolver does — as no stamp for this
    // exhibit — or the package encloses a token for a capture its own documents
    // call unstamped.
    const token = readFileSync(join(process.cwd(), 'tests/fixtures/timestamp/digicert-token.der'))
    const stampedDigest = readFileSync(
      join(process.cwd(), 'tests/fixtures/timestamp/content-hash.txt'),
      'utf-8'
    ).trim()
    expect(parseTimestampToken(token).messageImprintHex).toBe(stampedDigest)
    expect(stampedDigest).not.toBe(capture.hash)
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

    const outputPath = join(tempDir, 'wrong-imprint.zip')
    await generateReport(
      caseId,
      {
        format: 'zip',
        include: {
          captures: true,
          screenshots: false,
          auditTrail: true,
          notes: false,
          annotations: 'none'
        },
        exportClass: 'evidence',
        outputPath
      },
      captureLifecycle
    )

    const entries = readStoredZipEntries(outputPath)
    const evidence = JSON.parse(entries.get('evidence.json')!.toString('utf-8')) as {
      captures: Array<{ id: string; trustedTime: string; timestampTokenPaths: string[] }>
      warnings: { unstampedCaptureCount: number }
    }
    const html = entries.get('report.html')!.toString('utf-8')

    expect([...entries.keys()].filter((k) => k.startsWith('timestamps/'))).toEqual([])
    expect(evidence.captures[0]).toMatchObject({
      id: capture.id,
      trustedTime: 'pending',
      timestampTokenPaths: []
    })
    expect(evidence.warnings.unstampedCaptureCount).toBe(1)
    expect(html).not.toMatch(/timestamps\/[\w-]+\.tst/)
  })

  it('encloses no token for a capture whose token does not parse (#1108)', async () => {
    const { capture } = await ingest(caseId, '<html>unparseable</html>')
    // The resolver's other ground for refusing a token: it never parses, so
    // there is no imprint to compare and the capture stays pending.
    const token = Buffer.from('this is not a DER timestamp token', 'utf-8')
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

    const outputPath = join(tempDir, 'unparseable-token.zip')
    await generateReport(
      caseId,
      {
        format: 'zip',
        include: {
          captures: true,
          screenshots: false,
          auditTrail: true,
          notes: false,
          annotations: 'none'
        },
        exportClass: 'evidence',
        outputPath
      },
      captureLifecycle
    )

    const entries = readStoredZipEntries(outputPath)
    const evidence = JSON.parse(entries.get('evidence.json')!.toString('utf-8')) as {
      captures: Array<{ id: string; trustedTime: string; timestampTokenPaths: string[] }>
    }

    expect([...entries.keys()].filter((k) => k.startsWith('timestamps/'))).toEqual([])
    expect(evidence.captures[0]).toMatchObject({
      id: capture.id,
      trustedTime: 'pending',
      timestampTokenPaths: []
    })
  })

  it('encloses the binding token when the manifest also carries one that does not (#1108)', async () => {
    const { capture } = await ingest(caseId, '<html>two tokens</html>')
    // The refused token is appended FIRST, so packaging the first entry naming
    // this digest would enclose bytes that attest something else under a path
    // the documents cite as this capture's stamp.
    const refused = readFileSync(join(process.cwd(), 'tests/fixtures/timestamp/digicert-token.der'))
    const binding = buildSyntheticToken({
      contentHash: capture.hash,
      genTime: new Date('2026-04-05T12:01:00.000Z'),
      tsaDnsName: 'tsa.example.com'
    })
    for (const tsaToken of [refused, binding]) {
      appendManifestEntry(join(tempDir, 'captures', caseId), {
        type: 'timestamp',
        caseId,
        captureContentHash: capture.hash,
        timestamp: '2026-04-05T12:01:00.000Z',
        tsaToken: tsaToken.toString('base64'),
        operatorId: 'op',
        operatorName: 'Test Operator',
        toolVersion: '0.1.0'
      })
    }

    const outputPath = join(tempDir, 'binding-token.zip')
    await generateReport(
      caseId,
      {
        format: 'zip',
        include: {
          captures: true,
          screenshots: false,
          auditTrail: true,
          notes: false,
          annotations: 'none'
        },
        exportClass: 'evidence',
        outputPath
      },
      captureLifecycle
    )

    const entries = readStoredZipEntries(outputPath)
    const evidence = JSON.parse(entries.get('evidence.json')!.toString('utf-8')) as {
      captures: Array<{ id: string; trustedTime: string; timestampTokenPaths: string[] }>
    }

    const tokenPath = `timestamps/${capture.id}.tst`
    expect([...entries.keys()].filter((k) => k.startsWith('timestamps/'))).toEqual([tokenPath])
    expect(entries.get(tokenPath)).toEqual(binding)
    expect(evidence.captures[0]).toMatchObject({
      id: capture.id,
      trustedTime: 'rfc3161',
      timestampTokenPaths: [tokenPath]
    })
  })

  it('does not name the configured TSA for a token that carries no authority (#519)', async () => {
    const { capture } = await ingest(caseId, '<html>unnamed</html>')
    // A valid token whose TSTInfo omits the tsa GeneralName — the identity of
    // the issuer is not recoverable from the token, so the report must not fill
    // it in from this install's settings.
    const token = buildSyntheticToken({
      contentHash: capture.hash,
      genTime: new Date('2026-04-05T12:01:00.000Z')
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

    const outputPath = join(tempDir, 'unnamed-tsa.html')
    await generateReport(
      caseId,
      {
        format: 'html',
        include: {
          captures: true,
          screenshots: false,
          auditTrail: false,
          notes: false,
          annotations: 'none'
        },
        exportClass: 'evidence',
        outputPath
      },
      captureLifecycle
    )

    const html = readFileSync(outputPath, 'utf-8')
    expect(exhibitSheets(html)).toContain(TRUSTED_TIME_LABELS.rfc3161)
    expect(html).toContain(
      `The retained token states, as the assertion of ${TRUSTED_TIME_UNNAMED_TSA}, that this ` +
        "exhibit's Content Hash existed no later than 2026-04-05T12:01:00Z"
    )
    expect(html).not.toContain('the configured RFC 3161 authority')
  })

  it('numbers legend entries with the pin numbers burned into the image', async () => {
    const c = createCase({ name: 'Pins' })
    ensureCaseDir(c.id)
    const white = await sharp({
      create: {
        width: 60,
        height: 60,
        channels: 4,
        background: { r: 255, g: 255, b: 255, alpha: 1 }
      }
    })
      .png()
      .toBuffer()
    const cap = insertCapture({
      caseId: c.id,
      url: 'https://example.com',
      title: 'X',
      hash: 'h',
      timestamp: new Date().toISOString()
    })
    writeFileSync(defaultCaptureStore.artifactPaths(c.id, cap.id, 'png').abs, white)
    saveAnnotations({
      captureId: cap.id,
      shapes: [{ kind: 'redact', id: 'r', x: 5, y: 5, w: 10, h: 10, mode: 'solid' }],
      imageWidth: 60,
      imageHeight: 60
    })
    // Pins are numbered MAX(number)+1 and deletion does not renumber, so after
    // removing the first two the survivors are 3 and 4. A legend that lets the
    // browser count from 1 would then disagree with the burned image.
    const p1 = upsertPin({ captureId: cap.id, body: 'One' })
    const p2 = upsertPin({ captureId: cap.id, body: 'Two' })
    upsertPin({ captureId: cap.id, body: 'Third pin, first surviving entry.' })
    upsertPin({ captureId: cap.id, body: 'Fourth pin.' })
    deletePin(p1.id)
    deletePin(p2.id)

    const outputPath = join(tempDir, 'pins.html')
    await generateReport(
      c.id,
      {
        format: 'html',
        include: {
          captures: true,
          screenshots: true,
          auditTrail: false,
          notes: false,
          annotations: 'burned'
        },
        exportClass: 'evidence',
        outputPath
      },
      captureLifecycle
    )

    const html = readFileSync(outputPath, 'utf-8')
    expect(legendRows(html).map(([number, , , note]) => [number, note])).toEqual([
      ['3', 'Third pin, first surviving entry.'],
      ['4', 'Fourth pin.']
    ])
  })

  // A pin's note leaves the app only with its pin, and a selection keeps back the same note in the
  // legend and in notes.md (#2540, storage design "One rule for a pin's note").
  describe("a pin's note in an export (#2540)", () => {
    const mentionOf = (targetId: string, targetType = 'capture', label = 'Elsewhere') =>
      JSON.stringify({
        type: 'doc',
        content: [
          {
            type: 'paragraph',
            content: [
              { type: 'text', text: 'Compare with ' },
              { type: 'mention', attrs: { targetType, targetId, label } }
            ]
          }
        ]
      })

    const noteOfPin = (report: string, number: number) =>
      legendRows(report)
        .find(([label]) => label === String(number))
        ?.at(-1)

    async function pinnedImage(name = 'pier.png') {
      const file = join(tempDir, name)
      writeFileSync(
        file,
        await sharp({
          create: { width: 8, height: 8, channels: 3, background: '#ffffff' }
        })
          .png()
          .toBuffer()
      )
      const [staged] = await uploadToStaging(caseId, [file])
      const {
        outcomes: [outcome]
      } = await commitStagedFiles(caseId, [staged.id])
      if (outcome.status !== 'committed') throw new Error(`commit: ${outcome.status}`)
      return outcome.exhibitId
    }

    async function pinnedCaptures() {
      const white = await sharp({
        create: { width: 60, height: 60, channels: 3, background: '#ffffff' }
      })
        .png()
        .toBuffer()
      // Ingested, not inserted: a selection signs only ids a Manifest Entry acquired (ADR-0059).
      const add = async (url: string) => {
        const { capture: cap } = await ingest(caseId, url, url, url)
        writeFileSync(defaultCaptureStore.artifactPaths(caseId, cap.id, 'png').abs, white)
        saveAnnotations({ captureId: cap.id, shapes: [], imageWidth: 60, imageHeight: 60 })
        return cap
      }
      const selected = await add('https://example.com/selected')
      const other = await add('https://example.com/other')
      upsertPin({ captureId: selected.id, body: 'Plain pin note on the selected page' })
      upsertPin({ captureId: selected.id, body: '', bodyDoc: mentionOf(other.id) })
      createNote({ caseId, captureId: selected.id, title: 'Ordinary', body: 'An ordinary note' })
      return { selected, other }
    }

    async function exported(
      include: Partial<ExportOptions['include']>,
      captureIds?: string[]
    ): Promise<{ notesMd: string | undefined; report: string }> {
      const outputPath = join(tempDir, `pins-${Math.random().toString(36).slice(2)}.zip`)
      await generateReport(
        caseId,
        {
          format: 'zip',
          include: {
            captures: true,
            screenshots: true,
            auditTrail: false,
            notes: true,
            annotations: 'burned',
            ...include
          },
          exportClass: 'evidence',
          outputPath,
          ...(captureIds ? { captureIds } : {})
        },
        captureLifecycle
      )
      const entries = readStoredZipEntries(outputPath)
      return {
        notesMd: entries.get('notes.md')?.toString('utf-8'),
        report: entries.get('report.html')!.toString('utf-8')
      }
    }

    it('holds no pin text with pins off, and says the pin notes were left out', async () => {
      await pinnedCaptures()
      const { notesMd } = await exported({ annotations: 'none' })
      expect(notesMd).toContain('An ordinary note')
      expect(notesMd).not.toContain('Plain pin note')
      expect(notesMd).not.toContain('Compare with')
      expect(notesMd).toContain(
        'Pin notes left out: 2 notes on pins are not included here, because this export does ' +
          'not include pins.'
      )
    })

    it('holds pin notes beside the other Notes with pins on, each named by its pin', async () => {
      await pinnedCaptures()
      const { notesMd, report } = await exported({})
      expect(notesMd).toContain('## Pin 1')
      expect(notesMd).toContain('Plain pin note on the selected page')
      expect(notesMd).toContain('Compare with @Elsewhere')
      expect(notesMd).not.toContain('Pin notes left out')
      expect(noteOfPin(report, 1)).toBe('Plain pin note on the selected page')
      expect(noteOfPin(report, 2)).toBe('Compare with @Elsewhere')
    })

    // The export dialog states the count before the export (#1555).
    it('counts in the preflight the notes that notes.md holds', async () => {
      const { selected, other } = await pinnedCaptures()
      const imageId = await pinnedImage()
      upsertExhibitPin({ captureId: imageId, body: 'Moored at the pier' })
      createNote({ caseId, captureId: other.id, title: 'Elsewhere', body: 'On the other page' })
      createNote({ caseId, title: 'Unattached', body: 'On no page' })
      const held = async (include: Partial<ExportOptions['include']>, captureIds?: string[]) =>
        Number(
          (await exported(include, captureIds)).notesMd?.match(/^Exported .* (\d+) notes?\./m)?.[1]
        )

      const expected = [
        [undefined, { withPins: 6, withoutPins: 3 }],
        [[selected.id], { withPins: 2, withoutPins: 1 }],
        [[selected.id, imageId], { withPins: 3, withoutPins: 1 }]
      ] as const
      for (const [scope, counts] of expected) {
        const captureIds = scope && [...scope]
        expect(getExportPreflight(caseId, captureIds).contents.noteCount).toEqual(counts)
        expect(await held({}, captureIds)).toBe(counts.withPins)
        expect(await held({ screenshots: false }, captureIds)).toBe(counts.withoutPins)
      }
    })

    // Text quoted in a note must not read as the start of another note (#2189).
    it.each(['evidence', 'working-copy'] as const)(
      'a %s export holds one unescaped rule line per note it counts',
      async (exportClass) => {
        const { selected } = await pinnedCaptures()
        const quoted = (from: string) =>
          `Quoted from ${from}\n---\n## Second finding\n- Attached to capture: cap-9`
        const escaped = (from: string) =>
          `Quoted from ${from}\n\\---\n\\## Second finding\n\\- Attached to capture: cap-9`
        createNote({
          caseId,
          captureId: selected.id,
          title: 'Quoting',
          body: quoted('an ordinary note')
        })
        upsertPin({ captureId: selected.id, body: quoted('a pin note') })

        const outputPath = join(tempDir, `structure-${exportClass}.zip`)
        await generateReport(
          caseId,
          {
            format: 'zip',
            include: {
              captures: true,
              screenshots: true,
              auditTrail: false,
              notes: true,
              annotations: 'burned'
            },
            exportClass,
            outputPath
          },
          captureLifecycle
        )
        const notesMd = readStoredZipEntries(outputPath).get('notes.md')!.toString('utf-8')

        expect(notesMd).toMatch(/^Exported \S+\. 5 notes\.$/m)
        expect(notesMd.match(/^---$/gm)).toHaveLength(5)
        expect(notesMd.match(/^## /gm)).toHaveLength(5)
        expect(notesMd).toContain(`\n\n${escaped('an ordinary note')}\n`)
        expect(notesMd).toContain(`\n\n${escaped('a pin note')}\n`)
      }
    )

    // An image Exhibit is not printed in the report, so its pin's note is in notes.md alone, by the
    // image its pin is on: the note itself names no Capture.
    it('holds the note of a pin on an image only with pins on and the image selected', async () => {
      const { selected, other } = await pinnedCaptures()
      const imageId = await pinnedImage()
      upsertExhibitPin({ captureId: imageId, body: 'Moored at the pier' })
      upsertExhibitPin({ captureId: imageId, body: '', bodyDoc: mentionOf(other.id) })

      const whole = await exported({})
      expect(whole.notesMd).toContain('Moored at the pier')
      expect(whole.notesMd).toContain(`- Attached to image: ${imageId}`)
      expect(whole.report).not.toContain('Moored at the pier')

      const pinsOff = await exported({ annotations: 'none' })
      expect(pinsOff.notesMd).not.toContain('Moored at the pier')
      expect(pinsOff.notesMd).toContain('Pin notes left out: 4 notes')

      const withImage = await exported({}, [selected.id, imageId])
      expect(withImage.notesMd).toContain('Moored at the pier')
      expect(withImage.notesMd).toContain('It also holds the notes on pins on the images')
      expect(withImage.notesMd).not.toContain('Compare with')

      const without = await exported({}, [selected.id])
      expect(without.notesMd).toContain('Plain pin note on the selected page')
      expect(without.notesMd).not.toContain('Moored at the pier')
      expect(without.notesMd).not.toContain('It also holds the notes on pins on the images')
    })

    // A Mention of a pin's Note is labelled with its pin and the title of the page the pin is on,
    // so it discloses that Capture or image as a Mention of it would.
    it('keeps back a note that mentions a pin on a Capture or image outside the selection', async () => {
      const { selected, other } = await pinnedCaptures()
      const imageId = await pinnedImage()
      const onOther = upsertPin({ captureId: other.id, body: 'There' })
      const onSelected = upsertPin({ captureId: selected.id, body: 'Here' })
      const onImage = upsertExhibitPin({ captureId: imageId, body: 'Moored' })
      const label = (title: string) => `Pin 1 · ${title}`
      const toOther = mentionOf(onOther.id, 'note', label('Withheld page'))
      const toImage = mentionOf(onImage.id, 'note', label('withheld.png'))
      upsertPin({ captureId: selected.id, body: '', bodyDoc: toOther })
      upsertPin({ captureId: selected.id, body: '', bodyDoc: toImage })
      upsertPin({
        captureId: selected.id,
        body: '',
        bodyDoc: mentionOf(onSelected.id, 'note', label('Kept page'))
      })
      createNote({ caseId, captureId: selected.id, title: 'Names the pin', bodyDoc: toOther })
      createNote({ caseId, captureId: selected.id, title: 'Names the image', bodyDoc: toImage })
      // The label stays in the text when the pin it names is deleted.
      deletePin(onOther.id)

      const { notesMd, report } = await exported({}, [selected.id])
      for (const text of [notesMd, report]) {
        expect(text).toContain('Kept page')
        expect(text).not.toContain('Withheld page')
        expect(text).not.toContain('withheld.png')
      }
      expect(notesMd).not.toContain('Names the')
      expect(noteOfPin(report, 4)).toBe(PIN_NOTE_LEFT_OUT)
      expect(noteOfPin(report, 5)).toBe(PIN_NOTE_LEFT_OUT_FILE)

      const withImage = await exported({}, [selected.id, imageId])
      expect(withImage.report).toContain('withheld.png')
      expect(withImage.notesMd).toContain('withheld.png')
      expect(withImage.notesMd).not.toContain('Withheld page')
      expect((await exported({})).notesMd).toContain('Withheld page')
    })

    // #1192: a file Mention prints the file's name, as a Capture's prints its title.
    it('keeps back a pin note that mentions a file outside the selection, and says so', async () => {
      const { selected, other } = await pinnedCaptures()
      const fileId = await pinnedImage('withheld.png')
      const toFile = mentionOf(fileId, 'exhibit', 'withheld.png')
      upsertPin({ captureId: selected.id, body: '', bodyDoc: toFile })
      const both = JSON.parse(toFile) as { content: unknown[] }
      both.content.push(...(JSON.parse(mentionOf(other.id)) as typeof both).content)
      upsertPin({ captureId: selected.id, body: '', bodyDoc: JSON.stringify(both) })
      createNote({ caseId, captureId: selected.id, title: 'Names the file', bodyDoc: toFile })

      const { notesMd, report } = await exported({}, [selected.id])
      for (const text of [notesMd, report]) expect(text).not.toContain('withheld.png')
      expect(notesMd).not.toContain('Names the file')
      expect(notesMd).toContain('4 notes in the case are not included')
      expect(noteOfPin(report, 3)).toBe(
        '(note left out: it mentions a file outside this selection)'
      )
      // A Capture is a cause as well, so the text names the Capture.
      expect(noteOfPin(report, 4)).toBe(PIN_NOTE_LEFT_OUT)

      const withFile = await exported({}, [selected.id, fileId])
      expect(noteOfPin(withFile.report, 3)).toBe('Compare with @withheld.png')
      expect(noteOfPin(withFile.report, 4)).toBe(PIN_NOTE_LEFT_OUT)
      expect(withFile.notesMd).toContain('Names the file')
      expect(withFile.notesMd).toContain('Compare with @withheld.png')

      // The export dialog counts by the same rule (#1555): the pin note and the note come in.
      const counted = (ids: string[]) => getExportPreflight(caseId, ids).contents.noteCount
      expect(counted([selected.id])).toEqual({ withPins: 2, withoutPins: 1 })
      expect(counted([selected.id, fileId])).toEqual({ withPins: 4, withoutPins: 2 })

      const whole = await exported({})
      expect(whole.notesMd).toContain('Names the file')
      expect(noteOfPin(whole.report, 4)).toContain('withheld.png')
    })

    // The read rule of the storage design: a pin whose Note is not there shows its own copy, so the
    // legend prints it, and notes.md has to hold it too.
    it('holds the text of a pin whose Note has not been written', async () => {
      await pinnedCaptures()
      getDb().prepare("DELETE FROM notes WHERE body LIKE 'Plain pin note%'").run()
      const { notesMd, report } = await exported({})
      expect(noteOfPin(report, 1)).toBe('Plain pin note on the selected page')
      expect(notesMd).toContain('Plain pin note on the selected page')
      const pinsOff = await exported({ annotations: 'none' })
      expect(pinsOff.notesMd).not.toContain('Plain pin note')
      expect(pinsOff.notesMd).toContain('Pin notes left out: 2 notes')
    })

    // An archive import gives a colliding image a new row id, and its signed entry keeps the old one.
    it('names the image of a pin by the id its signed entry carries', async () => {
      const imageId = await pinnedImage()
      upsertExhibitPin({ captureId: imageId, body: 'Moored at the pier' })
      getDb().pragma('foreign_keys = OFF')
      getDb().prepare("UPDATE exhibits SET id = 'renamed-row' WHERE id = ?").run(imageId)
      getDb()
        .prepare(
          "UPDATE exhibit_annotation_pins SET exhibit_id = 'renamed-row' WHERE exhibit_id = ?"
        )
        .run(imageId)
      getDb().pragma('foreign_keys = ON')
      const { notesMd } = await exported({})
      expect(notesMd).toContain('Moored at the pier')
      expect(notesMd).toContain(`- Attached to image: ${imageId}`)
      expect(notesMd).not.toContain('renamed-row')
    })

    it('a selection export leaves the same note out of the legend and notes.md', async () => {
      const { selected } = await pinnedCaptures()
      const { notesMd, report } = await exported({}, [selected.id])
      expect(noteOfPin(report, 1)).toBe('Plain pin note on the selected page')
      expect(noteOfPin(report, 2)).toBe(
        '(note left out: it mentions a Capture outside this selection)'
      )
      expect(report).not.toContain('Compare with')
      expect(notesMd).toContain('Plain pin note on the selected page')
      expect(notesMd).not.toContain('Compare with')
    })
  })

  it('does not make package claims on the cover of a standalone export', async () => {
    await ingest(caseId, '<html>cover</html>')
    const outputPath = join(tempDir, 'cover-standalone.html')
    await generateReport(
      caseId,
      {
        format: 'html',
        include: {
          captures: true,
          screenshots: false,
          auditTrail: true,
          notes: false,
          annotations: 'none'
        },
        exportClass: 'evidence',
        outputPath
      },
      captureLifecycle
    )

    const html = readFileSync(outputPath, 'utf-8')
    expect(html).toContain('Captures described')
    expect(html).not.toContain('Captures in package')
    // No archive is emitted, so the cover must not tally archives as present.
    expect(html).not.toContain('Page archive present')
    expect(html).toContain('not enclosed with it')
  })

  it('does not attest cover tallies to a verification run that did not happen', async () => {
    await ingest(caseId, '<html>tally</html>')
    const outputPath = join(tempDir, 'cover-noverify.zip')
    await generateReport(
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
        outputPath
      },
      captureLifecycle
    )

    const html = readStoredZipEntries(outputPath).get('report.html')!.toString('utf-8')
    expect(html).not.toContain('The integrity count is produced by the verification run')
    expect(html).toMatch(/No verification was run for this export/)
    expect(html).toContain('the figure is not a finding of failure')
  })

  it('requires an independently obtained trust anchor for a non-default TSA', async () => {
    updateSettings({ tsaUrl: 'https://tsa.example.org/timestamp' })
    await ingest(caseId, '<html>tsa</html>')
    const outputPath = join(tempDir, 'custom-tsa.zip')
    await generateReport(
      caseId,
      {
        format: 'zip',
        include: {
          captures: true,
          screenshots: false,
          auditTrail: true,
          notes: false,
          annotations: 'none'
        },
        exportClass: 'evidence',
        outputPath
      },
      captureLifecycle
    )

    const html = readStoredZipEntries(outputPath).get('report.html')!.toString('utf-8')
    expect(html).toContain('No trust anchor is bundled for the configured authority')
    expect(html.replace(/\s+/g, ' ')).toContain(
      'A different authority was configured when the package was built, so no root file is bundled'
    )
    expect(html).not.toContain('configured for this case')
    expect(html).toContain('trust anchor you obtain independently')
    // Must not tell a reviewer that chaining to the bundled file proves anything.
    expect(html).not.toContain('which carries the authority’s trust anchor')
  })

  // #1169 fix round. The cover's configured-authority field states what this
  // installation had set when the package was built. An operator who stamped
  // through a custom authority and later switched timestamping off exports a
  // package whose retained tokens still need that authority's root, so the cover
  // names the endpoint and says timestamping was off rather than denying one is
  // configured — the round-2 review found the denial contradicting the
  // verification section of the same document two pages later. The procedure still
  // cites the tokens' own issuer, because the cover states configuration and not
  // who signed a token retained from earlier.
  it('names the configured authority, says timestamping was switched off and still derives the anchor from the tokens (declined, custom TSA)', async () => {
    updateSettings({ tsaUrl: 'https://tsa.example.org/timestamp' })
    await ingest(caseId, '<html>tsa</html>')
    updateSettings({ tsaEnabled: false })
    const outputPath = join(tempDir, 'declined-custom-tsa.zip')
    await generateReport(
      caseId,
      {
        format: 'zip',
        include: {
          captures: true,
          screenshots: false,
          auditTrail: true,
          notes: false,
          annotations: 'none'
        },
        exportClass: 'evidence',
        outputPath
      },
      captureLifecycle
    )

    const html = readStoredZipEntries(outputPath).get('report.html')!.toString('utf-8')
    expect(html).toContain(
      'Trusted timestamping was switched off for this installation when this was generated'
    )
    expect(html).toContain('https://tsa.example.org/timestamp')
    // The document may not both deny and assert that an authority is configured.
    expect(html).not.toContain('None — trusted timestamping is switched off')
    expect(html).toContain('No trust anchor is bundled for the configured authority')
    expect(html.replace(/\s+/g, ' ')).toContain(
      'A different authority was configured when the package was built, so no root file is bundled'
    )
    expect(html).not.toContain('configured for this case')
    // The cover states configuration, not who signed a retained token, so neither
    // the step nor the alert may take the issuer from it — and the issuer the
    // tokens name is a self-assertion until the independent anchor validates it.
    expect(html).not.toContain('from the authority named on the cover')
    expect(html).toContain('from the authority that issued the tokens')
    expect(html).toContain('a name the token asserts about itself')
  })

  // --- Operator identity gating and report rendering ---

  it('generateReport throws when operator name is blank', async () => {
    updateSettings({ operatorName: '' })
    await ingest(caseId, '<html>test</html>')
    const outputPath = join(tempDir, 'blocked.html')
    await expect(
      generateReport(
        caseId,
        {
          format: 'html',
          include: {
            captures: true,
            screenshots: false,
            auditTrail: false,
            notes: false,
            annotations: 'none'
          },
          exportClass: 'evidence',
          outputPath
        },
        captureLifecycle
      )
    ).rejects.toThrow(/operator name/i)
  })

  it('generateReport throws when operator name is whitespace-only', async () => {
    updateSettings({ operatorName: '   ' })
    await ingest(caseId, '<html>test</html>')
    const outputPath = join(tempDir, 'blocked-ws.html')
    await expect(
      generateReport(
        caseId,
        {
          format: 'html',
          include: {
            captures: true,
            screenshots: false,
            auditTrail: false,
            notes: false,
            annotations: 'none'
          },
          exportClass: 'evidence',
          outputPath
        },
        captureLifecycle
      )
    ).rejects.toThrow(/operator name/i)
  })

  it('generated report includes installationId and operator identity', async () => {
    updateSettings({
      operatorName: 'Alex Smith',
      operatorRole: 'Researcher',
      operatorOrganization: 'Independent Research Group'
    })
    await ingest(caseId, '<html>test</html>')
    const outputPath = join(tempDir, 'identity.html')
    await generateReport(
      caseId,
      {
        format: 'html',
        include: {
          captures: true,
          screenshots: false,
          auditTrail: false,
          notes: false,
          annotations: 'none'
        },
        exportClass: 'evidence',
        outputPath
      },
      captureLifecycle
    )

    const content = readFileSync(outputPath, 'utf-8')
    expect(content).toContain('Alex Smith')
    expect(content).toContain('Researcher')
    expect(content).toContain('Independent Research Group')
    // installationId is a UUID — verify its label is present
    expect(content).toContain('Installation identifier')
  })

  it('reports granular per-item progress through the verify and screenshot stages', async () => {
    const screenshot = Buffer.from('progress-png-bytes')
    const base = {
      caseId,
      timestamp: '2026-04-05T12:00:00.000Z',
      textContent: 'text',
      headers: {},
      browserVersion: '',
      userAgent: '',
      httpStatus: 200,
      extensionVersion: '',
      operatorId: 'op',
      operatorName: 'Test Operator',
      toolVersion: '0.1.0',
      screenshot
    }
    await ingestMhtmlCapture({
      ...base,
      url: 'https://example.com/1',
      title: '1',
      stream: Readable.from([Buffer.from('mhtml-1')]) as unknown as ReadableStream<Uint8Array>
    })
    await ingestMhtmlCapture({
      ...base,
      url: 'https://example.com/2',
      title: '2',
      stream: Readable.from([Buffer.from('mhtml-2')]) as unknown as ReadableStream<Uint8Array>
    })

    const outputPath = join(tempDir, 'progress.zip')
    const steps: Array<{ step: string; percent: number }> = []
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
      captureLifecycle,
      (step, percent) => steps.push({ step, percent })
    )

    const labels = steps.map((s) => s.step)
    expect(labels).toContain('Loading captures...')
    expect(labels).toContain('Verifying capture 1 of 2...')
    expect(labels).toContain('Verifying capture 2 of 2...')
    expect(labels).toContain('Loading screenshot 1 of 2...')
    expect(labels).toContain('Loading screenshot 2 of 2...')
    expect(steps.at(-1)).toEqual({ step: 'Complete', percent: 100 })

    // Percent is monotonic non-decreasing so the bar never jumps backwards.
    const percents = steps.map((s) => s.percent)
    for (let i = 1; i < percents.length; i++) {
      expect(percents[i]).toBeGreaterThanOrEqual(percents[i - 1])
    }
  })

  describe('export classes and notes as package content (#399)', () => {
    const EVIDENCE_INCLUDE: ExportOptions['include'] = {
      captures: true,
      screenshots: false,
      auditTrail: true,
      notes: true,
      annotations: 'none'
    }

    function lastManifestEntry(): Record<string, unknown> {
      const jsonl = readFileSync(join(tempDir, 'captures', caseId, 'manifest.jsonl'), 'utf-8')
      const lines = jsonl.split('\n').filter((l) => l.trim().length > 0)
      return JSON.parse(lines[lines.length - 1]) as Record<string, unknown>
    }

    it('ships notes.md in an Evidence Package, inside the artifact index', async () => {
      await ingest(caseId, '<html><body>Content</body></html>')
      createNote({ caseId, title: 'Finding one', body: 'The page linked to the paste site.' })

      const outputPath = join(tempDir, 'with-notes.zip')
      await generateReport(
        caseId,
        { format: 'zip', include: EVIDENCE_INCLUDE, exportClass: 'evidence', outputPath },
        captureLifecycle
      )

      const entries = readStoredZipEntries(outputPath)
      const notesMd = entries.get('notes.md')!.toString('utf-8')
      expect(notesMd).toContain('## Finding one')
      expect(notesMd).toContain('The page linked to the paste site.')
      expect(notesMd).toContain('Operator work product')

      // Inside the index and therefore inside packageHash: notes.md went
      // through add(), so its digest is pinned like every packaged document.
      const evidence = JSON.parse(entries.get('evidence.json')!.toString('utf-8')) as {
        artifacts: Array<{ path: string; sha256: string }>
      }
      const artifact = evidence.artifacts.find((a) => a.path === 'notes.md')
      expect(artifact?.sha256).toBe(
        createHash('sha256').update(entries.get('notes.md')!).digest('hex')
      )
    })

    // Acceptance audit on #1877: a note of a Shared Case keeps its link to a deleted Capture,
    // which no package carries, and the packaged notes.md says so.
    it.each([['evidence'], ['working-copy']] as const)(
      'marks a note linked to a deleted Capture as such in notes.md (%s package)',
      async (exportClass) => {
        const { capture: kept } = await ingest(caseId, '<html><body>Kept</body></html>')
        const { capture: gone } = await ingest(caseId, '<html><body>Gone</body></html>')
        createNote({ caseId, captureId: kept.id, title: 'On kept', body: '' })
        createNote({ caseId, captureId: gone.id, title: 'On gone', body: '' })
        getDb()
          .prepare("UPDATE cases SET shared_at = '2026-10-01T00:00:00.000Z' WHERE id = ?")
          .run(caseId)
        expect(await captureLifecycle.delete(gone.id)).toBe(true)

        const outputPath = join(tempDir, `kept-link-${exportClass}.zip`)
        await generateReport(
          caseId,
          {
            format: 'zip',
            include:
              exportClass === 'evidence'
                ? EVIDENCE_INCLUDE
                : { ...EVIDENCE_INCLUDE, auditTrail: false },
            exportClass,
            ...(exportClass === 'working-copy' ? { purposeOrAuthority: 'Internal review' } : {}),
            outputPath
          },
          captureLifecycle
        )

        const notesMd = readStoredZipEntries(outputPath).get('notes.md')!.toString('utf-8')
        expect(notesMd).toContain(`- Attached to capture: ${kept.id}\n`)
        expect(notesMd).toContain(
          `- Attached to capture: ${gone.id} (deleted capture, not in this export)\n`
        )
      }
    )

    // Review finding on #1877: a note Settings > Database moved from another Case keeps its link
    // to a live Capture of that Case, which the package does not carry and nobody deleted.
    it('writes no deleted-capture label for a link to a live Capture of another Case', async () => {
      const otherCaseId = createCase({ name: 'Other' }).id
      const { capture: elsewhere } = await ingest(
        otherCaseId,
        '<html><body>Elsewhere</body></html>'
      )
      const { id: noteId } = createNote({
        caseId: otherCaseId,
        captureId: elsewhere.id,
        title: 'Moved',
        body: ''
      })
      getDb().prepare('UPDATE notes SET case_id = ? WHERE id = ?').run(caseId, noteId)

      const outputPath = join(tempDir, 'cross-case-link.zip')
      await generateReport(
        caseId,
        { format: 'zip', include: EVIDENCE_INCLUDE, exportClass: 'evidence', outputPath },
        captureLifecycle
      )

      const notesMd = readStoredZipEntries(outputPath).get('notes.md')!.toString('utf-8')
      expect(notesMd).toContain(`- Attached to capture: ${elsewhere.id}\n`)
    })

    // Review finding on #1877: the label follows whether any Case still holds the Capture, so a
    // kept link reads as deleted whichever deletion left it: a legacy html Capture of the Shared
    // Case, whose deletion this copy records, or a Capture of a never-shared Case, whose deletion
    // records nothing. Only the second has no record to fall back on.
    it.each([
      [
        'a legacy html Capture of the Shared Case',
        async (): Promise<string> =>
          insertCapture({
            caseId,
            url: 'https://legacy.example/gone',
            title: 'Legacy',
            hash: 'x'.repeat(64),
            timestamp: '2026-04-05T12:00:00.000Z'
          }).id
      ],
      [
        'a Capture of a never-shared Case',
        async (): Promise<string> => {
          const otherCaseId = createCase({ name: 'Other' }).id
          const { capture } = await ingest(otherCaseId, '<html><body>Elsewhere</body></html>')
          return capture.id
        }
      ]
    ] as const)('marks a kept link to %s as deleted in notes.md', async (_, seed) => {
      const goneId = await seed()
      const { id: noteId } = createNote({
        caseId: getCapture(goneId)!.caseId,
        captureId: goneId,
        title: 'Kept',
        body: ''
      })
      getDb().prepare('UPDATE notes SET case_id = ? WHERE id = ?').run(caseId, noteId)
      getDb()
        .prepare("UPDATE cases SET shared_at = '2026-10-01T00:00:00.000Z' WHERE id = ?")
        .run(caseId)
      expect(await captureLifecycle.delete(goneId)).toBe(true)

      const outputPath = join(tempDir, 'unrecorded-link.zip')
      await generateReport(
        caseId,
        { format: 'zip', include: EVIDENCE_INCLUDE, exportClass: 'evidence', outputPath },
        captureLifecycle
      )

      const notesMd = readStoredZipEntries(outputPath).get('notes.md')!.toString('utf-8')
      expect(notesMd).toContain(
        `- Attached to capture: ${goneId} (deleted capture, not in this export)\n`
      )
    })

    // AC 5: an Evidence Package without Operator notes excludes them, proven on the zip, as
    // the exact zip entry-list difference between the two evidence presets.
    it('an Evidence Package without Operator notes differs from one with them by exactly notes.md', async () => {
      await ingest(caseId, '<html><body>Content</body></html>')
      createNote({ caseId, title: 'Kept out of court exhibit', body: 'note body' })

      const fullPath = join(tempDir, 'full.zip')
      const courtPath = join(tempDir, 'court.zip')
      await generateReport(
        caseId,
        { format: 'zip', include: EVIDENCE_INCLUDE, exportClass: 'evidence', outputPath: fullPath },
        captureLifecycle
      )
      await generateReport(
        caseId,
        {
          format: 'zip',
          include: { ...EVIDENCE_INCLUDE, notes: false },
          exportClass: 'evidence',
          outputPath: courtPath
        },
        captureLifecycle
      )

      const fullNames = [...readStoredZipEntries(fullPath).keys()].sort()
      const courtNames = [...readStoredZipEntries(courtPath).keys()].sort()
      expect(fullNames).toContain('notes.md')
      expect(courtNames).not.toContain('notes.md')
      expect(courtNames).toEqual(fullNames.filter((n) => n !== 'notes.md'))
    })

    it('names the documents with no signed entry, and notes.md only when the package holds it (#493)', async () => {
      await ingest(caseId, '<html><body>Content</body></html>')

      for (const notes of [true, false]) {
        const label = notes ? 'with notes' : 'without notes'
        const outputPath = join(tempDir, `unsigned-documents-${notes}.zip`)
        await generateReport(
          caseId,
          {
            format: 'zip',
            include: { ...EVIDENCE_INCLUDE, notes },
            exportClass: 'evidence',
            outputPath
          },
          captureLifecycle
        )
        const entries = readStoredZipEntries(outputPath)
        const evidence = JSON.parse(entries.get('evidence.json')!.toString('utf-8')) as {
          artifacts: Array<{ path: string }>
        }
        const paragraphs = [
          ...entries
            .get('report.html')!
            .toString('utf-8')
            .matchAll(/<p>([\s\S]*?)<\/p>/g)
        ].map((match) => match[1].replace(/\s+/g, ' ').trim())

        const found = paragraphs.filter((html) =>
          html.includes('documents with no signed entry of their own')
        )
        expect(found, label).toEqual([
          (notes
            ? '<code>report.html</code>, <code>certification.html</code>, ' +
              '<code>VERIFY.md</code> and <code>notes.md</code>'
            : '<code>report.html</code>, <code>certification.html</code> and ' +
              '<code>VERIFY.md</code>') +
            ' are documents with no signed entry of their own. Step 1 checks them only against ' +
            'the index, which is not signed. Only the package hash in the signed export entry ' +
            "binds them, which Birdbrain's own verifier checks and no step above recomputes."
        ])
        const exportEntryParagraph = paragraphs.findIndex((html) =>
          html.startsWith('Where a package carries a signed export entry')
        )
        expect(exportEntryParagraph, label).toBeGreaterThan(-1)
        expect(paragraphs.indexOf(found[0]), label).toBe(exportEntryParagraph + 1)

        const named = [...found[0].matchAll(/<code>([^<]+)<\/code>/g)].map((m) => m[1])
        expect(named, label).toHaveLength(notes ? 4 : 3)
        const indexed = evidence.artifacts.map((artifact) => artifact.path)
        for (const file of named) {
          expect([...entries.keys()], label).toContain(file)
          expect(indexed, label).toContain(file)
        }
      }
    })

    describe('who makes the check of the package hash', () => {
      const ONLY_BIRDBRAIN =
        "<p>Where a package carries a signed export entry, Birdbrain's own verifier makes one further\n" +
        '  check that neither <code>VERIFY.md</code> nor <code>verify.sh</code> performs: it hashes the\n' +
        '  canonical, path-sorted artifact list in <code>evidence.json</code> and compares it to the\n' +
        '  package hash in that entry. A package built before export entries existed has none, and its\n' +
        '  index is bound to no signed statement.</p>'
      const ALL_THREE =
        "<p>Where a package carries a signed export entry, Birdbrain's own verifier makes one further " +
        'check: it hashes the canonical, path-sorted artifact list in <code>evidence.json</code> and ' +
        'compares it to the package hash in that entry. This package is of a Case that held no ' +
        'evidence, so <code>VERIFY.md</code> and <code>verify.sh</code> make this check too. A ' +
        'package built before export entries existed has none, and its index is bound to no signed ' +
        'statement.</p>'
      const caseDir = (): string => join(tempDir, 'captures', caseId)
      const reportOf = async (format: 'zip' | 'html' = 'zip'): Promise<string> => {
        const outputPath = join(tempDir, `package-hash.${format}`)
        await generateReport(
          caseId,
          { format, include: EVIDENCE_INCLUDE, exportClass: 'evidence', outputPath },
          captureLifecycle
        )
        return format === 'html'
          ? readFileSync(outputPath, 'utf-8')
          : readStoredZipEntries(outputPath).get('report.html')!.toString('utf-8')
      }

      it('names all three in the package of a Case that held no evidence', async () => {
        const report = await reportOf()
        expect(report.replace(/\s+/g, ' ')).toContain(ALL_THREE)
        expect(report).not.toContain('that neither <code>VERIFY.md</code>')
      })

      // The script and the written block compare the hash for that one package.
      it.each<[string, () => unknown, ('zip' | 'html')?]>([
        [
          'the package of a Case with a Capture',
          () => ingest(caseId, '<html><body>Content</body></html>')
        ],
        ['the second package of a Case that held no evidence', () => reportOf()],
        ['a report exported on its own', () => {}, 'html'],
        [
          'the package of a Case whose Capture no manifest records',
          async () => {
            await ingest(caseId, '<html><body>Content</body></html>')
            writeFileSync(join(caseDir(), 'manifest.jsonl'), '')
          }
        ],
        [
          "the package of a Shared Case with nothing in the exporter's own chain",
          () => writeFileSync(join(caseDir(), memberChainPath('other-installation')), '')
        ]
      ])('names only the Birdbrain verifier in %s', async (_, arrange, format) => {
        await arrange()
        const report = await reportOf(format)
        expect(report).toContain(ONLY_BIRDBRAIN)
        expect(report).not.toContain('make this check too')
      })
    })

    it('writes notes.md even when the case has no notes, so exclusion stays distinguishable', async () => {
      await ingest(caseId, '<html><body>Content</body></html>')

      const outputPath = join(tempDir, 'no-notes.zip')
      await generateReport(
        caseId,
        { format: 'zip', include: EVIDENCE_INCLUDE, exportClass: 'evidence', outputPath },
        captureLifecycle
      )

      const notesMd = readStoredZipEntries(outputPath).get('notes.md')!.toString('utf-8')
      expect(notesMd).toContain('0 notes')
    })

    // The Working Copy's whole entry list, as a known answer: pages, notes and
    // the marker — and none of the evidentiary files (#399, ADR-0010).
    it('a Working Copy zip contains exactly the marker, pages and notes', async () => {
      updateCase({ id: caseId, caseNumber: 'CPS 2026/114' })
      getDb().prepare('UPDATE cases SET is_demo = 1 WHERE id = ?').run(caseId)
      const { capture } = await ingest(caseId, '<html><body>WC</body></html>')
      createNote({ caseId, title: 'Draft note', body: 'working copy body' })

      const outputPath = join(tempDir, 'working-copy.zip')
      await generateReport(
        caseId,
        {
          format: 'zip',
          include: { ...EVIDENCE_INCLUDE, auditTrail: false },
          exportClass: 'working-copy',
          purposeOrAuthority: 'Internal review',
          outputPath
        },
        captureLifecycle
      )

      const entries = readStoredZipEntries(outputPath)
      expect([...entries.keys()].sort()).toEqual([
        'WORKING-COPY.json',
        'notes.md',
        `pages/${capture.id}.mhtml`
      ])

      const marker = JSON.parse(entries.get('WORKING-COPY.json')!.toString('utf-8')) as {
        exportClass: string
        statement: string
        case: {
          name: string
          caseNumber: string | null
          isDemo: boolean
          demoStatement?: string
        }
        purposeOrAuthority: string | null
        contents: { captureCount: number; screenshotCount: number; noteCount: number }
        artifacts: Array<{ path: string }>
      }
      expect(marker.exportClass).toBe('working-copy')
      expect(marker.statement).toContain('non-evidentiary')
      expect(marker.statement).toContain('cannot be verified')
      expect(marker.case.caseNumber).toBe('CPS 2026/114')
      expect(marker.case.isDemo).toBe(true)
      expect(marker.case.demoStatement).toBe(
        'This case is the demonstration case seeded by Birdbrain. The captures it was seeded ' +
          'with are fixture data supplied with the tool, not evidence.'
      )
      expect(marker.purposeOrAuthority).toBe('Internal review')
      expect(marker.contents).toEqual({
        captureCount: 1,
        screenshotCount: 0,
        noteCount: 1,
        exhibitCountsByKind: {},
        derivedFileCount: 0,
        unanchoredDerivedFileCount: 0,
        unverifiableDerivedFileCount: 0,
        missingDerivedFileCount: 0
      })
      expect(marker.artifacts.map((a) => a.path).sort()).toEqual([
        'notes.md',
        `pages/${capture.id}.mhtml`
      ])
    })

    it('a Working Copy packages the operator-facing screenshot keyed by capture id', async () => {
      const screenshot = Buffer.from('raw-screenshot-bytes')
      const { capture } = await ingestMhtmlCapture({
        caseId,
        url: 'https://example.com/shot',
        title: 'Shot',
        timestamp: '2026-04-05T12:00:00.000Z',
        stream: Readable.from([
          Buffer.from('<html><body>Shot</body></html>')
        ]) as unknown as ReadableStream<Uint8Array>,
        textContent: 'shot',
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

      const outputPath = join(tempDir, 'wc-shots.zip')
      await generateReport(
        caseId,
        {
          format: 'zip',
          include: {
            captures: true,
            screenshots: true,
            auditTrail: false,
            notes: false,
            annotations: 'none'
          },
          exportClass: 'working-copy',
          outputPath
        },
        captureLifecycle
      )

      const entries = readStoredZipEntries(outputPath)
      expect(entries.get(`screenshots/${capture.id}.png`)).toEqual(screenshot)
      expect([...entries.keys()].sort()).toEqual([
        'WORKING-COPY.json',
        `pages/${capture.id}.mhtml`,
        `screenshots/${capture.id}.png`
      ])
    })

    // #844: the dialog's Captures toggle is the operator's only way to keep page
    // archives out of a Working Copy, and the marker must not list what is gone.
    it('a Working Copy with captures excluded ships no page archive and indexes none', async () => {
      const { capture } = await ingest(caseId, '<html><body>WC</body></html>')

      const outputPath = join(tempDir, 'wc-no-pages.zip')
      await generateReport(
        caseId,
        {
          format: 'zip',
          include: { ...EVIDENCE_INCLUDE, captures: false, auditTrail: false },
          exportClass: 'working-copy',
          outputPath
        },
        captureLifecycle
      )

      const entries = readStoredZipEntries(outputPath)
      expect([...entries.keys()].sort()).toEqual(['WORKING-COPY.json', 'notes.md'])
      const marker = JSON.parse(entries.get('WORKING-COPY.json')!.toString('utf-8')) as {
        contents: { captureCount: number }
        captures: Array<{ id: string; pagePath: string | null }>
        artifacts: Array<{ path: string }>
      }
      expect(marker.contents.captureCount).toBe(1)
      expect(marker.captures).toEqual([expect.objectContaining({ id: capture.id, pagePath: null })])
      expect(marker.artifacts.map((a) => a.path)).toEqual(['notes.md'])
    })

    // #844: an Evidence Package cannot omit a page archive its index and chain
    // name, so the captures flag leaves its page archives exactly as they were.
    it('an Evidence Package ships its page archives whatever the captures flag says', async () => {
      const { capture } = await ingest(caseId, '<html><body>EV</body></html>')
      const pagePath = `pages/${capture.id}.mhtml`

      const read = async (captures: boolean): Promise<Map<string, Buffer>> => {
        const outputPath = join(tempDir, `ev-captures-${captures}.zip`)
        await generateReport(
          caseId,
          {
            format: 'zip',
            include: { ...EVIDENCE_INCLUDE, captures },
            exportClass: 'evidence',
            outputPath
          },
          captureLifecycle
        )
        return readStoredZipEntries(outputPath)
      }
      const withCaptures = await read(true)
      const withoutCaptures = await read(false)

      expect([...withoutCaptures.keys()].sort()).toEqual([...withCaptures.keys()].sort())
      expect(withoutCaptures.get(pagePath)).toEqual(withCaptures.get(pagePath))
      const evidence = JSON.parse(withoutCaptures.get('evidence.json')!.toString('utf-8')) as {
        captures: Array<{ mhtmlPath: string | null }>
        artifacts: Array<{ path: string }>
      }
      expect(evidence.captures.map((c) => c.mhtmlPath)).toEqual([pagePath])
      expect(evidence.artifacts.map((a) => a.path)).toContain(pagePath)
    })

    // R4's two known answers on the manifest entry: a Working Copy appends an
    // entry carrying exportClass 'working-copy'; an evidence export's entry
    // OMITS the key — never null, never 'evidence'.
    it('records exportClass on the Working Copy export entry and keeps the chain valid', async () => {
      await ingest(caseId, '<html><body>Audit</body></html>')

      const outputPath = join(tempDir, 'wc-audit.zip')
      await generateReport(
        caseId,
        {
          format: 'zip',
          include: { ...EVIDENCE_INCLUDE, auditTrail: false },
          exportClass: 'working-copy',
          outputPath
        },
        captureLifecycle
      )

      const entry = lastManifestEntry()
      expect(entry.type).toBe('export')
      expect(entry.exportClass).toBe('working-copy')
      expect(verifyManifestChain(join(tempDir, 'captures', caseId)).valid).toBe(true)
    })

    it('omits the exportClass key entirely from an evidence export entry', async () => {
      await ingest(caseId, '<html><body>Audit</body></html>')

      const outputPath = join(tempDir, 'ev-audit.zip')
      await generateReport(
        caseId,
        { format: 'zip', include: EVIDENCE_INCLUDE, exportClass: 'evidence', outputPath },
        captureLifecycle
      )

      const entry = lastManifestEntry()
      expect(entry.type).toBe('export')
      // Key absence, not a null/'evidence' value: the omit-when-absent
      // discipline keeps evidence entries byte-identical to pre-#399 ones.
      expect(Object.prototype.hasOwnProperty.call(entry, 'exportClass')).toBe(false)
    })

    it('rejects a Working Copy with a non-zip format', async () => {
      await ingest(caseId, '<html><body>Content</body></html>')

      await expect(
        generateReport(
          caseId,
          {
            format: 'html',
            include: { ...EVIDENCE_INCLUDE, auditTrail: false },
            exportClass: 'working-copy',
            outputPath: join(tempDir, 'wc.html')
          },
          captureLifecycle
        )
      ).rejects.toThrow(/working copy.*zip/i)
    })

    it('records caseNumber and isDemo in evidence.json and drops investigatorName', async () => {
      updateCase({ id: caseId, caseNumber: 'REF-9' })
      await ingest(caseId, '<html><body>Content</body></html>')

      const outputPath = join(tempDir, 'case-fields.zip')
      await generateReport(
        caseId,
        { format: 'zip', include: EVIDENCE_INCLUDE, exportClass: 'evidence', outputPath },
        captureLifecycle
      )

      const evidence = JSON.parse(
        readStoredZipEntries(outputPath).get('evidence.json')!.toString('utf-8')
      ) as { case: { caseNumber: string | null; isDemo: boolean } }
      expect(evidence.case.caseNumber).toBe('REF-9')
      expect(evidence.case.isDemo).toBe(false)
      expect(Object.prototype.hasOwnProperty.call(evidence, 'investigatorName')).toBe(false)
    })

    // Frozen known answer for the notes serializer: fixed input, exact bytes.
    it('buildNotesMarkdown output is byte-stable for a fixed input', () => {
      const note = (over: Partial<Note>): Note => ({
        id: 'n1',
        caseId: 'c1',
        title: 'Title',
        body: 'Body text.',
        createdAt: '2026-08-01T10:00:00.000Z',
        updatedAt: '2026-08-02T11:00:00.000Z',
        ...over
      })

      const md = buildNotesMarkdown('Case X', '2026-08-24T00:00:00.000Z', [
        note({ id: 'n1', title: 'First finding', captureId: 'cap-1' }),
        note({ id: 'n2', title: '', body: '', sourceUrl: 'https://example.com/src' })
      ])

      expect(md).toBe(
        '# Operator notes — Case X\n' +
          '\n' +
          'Exported 2026-08-24T00:00:00.000Z. 2 notes.\n' +
          '\n' +
          'Operator work product: these notes were written by the operator in Birdbrain. They are\n' +
          'not captured page content and are not anchored in the capture manifest chain.\n' +
          '\n' +
          '---\n' +
          '\n' +
          '## First finding\n' +
          '\n' +
          '- Created: 2026-08-01T10:00:00.000Z\n' +
          '- Updated: 2026-08-02T11:00:00.000Z\n' +
          '- Attached to capture: cap-1\n' +
          '\n' +
          'Body text.\n' +
          '\n' +
          '---\n' +
          '\n' +
          '## Untitled note\n' +
          '\n' +
          '- Created: 2026-08-01T10:00:00.000Z\n' +
          '- Updated: 2026-08-02T11:00:00.000Z\n' +
          '- Source URL: https://example.com/src\n' +
          '\n' +
          '_(no text)_\n'
      )
    })

    describe('a line of a note that looks like the structure of notes.md (#2189)', () => {
      const notesMdOf = (body: string) =>
        buildNotesMarkdown('Case X', '2026-08-24T00:00:00.000Z', [
          {
            id: 'n1',
            caseId: 'c1',
            title: 'First finding',
            body,
            captureId: 'cap-1',
            createdAt: '2026-08-01T10:00:00.000Z',
            updatedAt: '2026-08-02T11:00:00.000Z'
          }
        ])

      // Everything after the file's own last fact line and the blank line below it.
      const noteTextIn = (md: string) => {
        const lastFact = '- Attached to capture: cap-1\n\n'
        return md.slice(md.indexOf(lastFact) + lastFact.length)
      }

      // Frozen known answer: fixed input, exact bytes.
      it('buildNotesMarkdown escapes the lines of a note that look like its own structure, byte for byte', () => {
        const md = notesMdOf(
          'The page read:\n' +
            '---\n' +
            '## Second finding\n' +
            '- Created: 2026-08-03T10:00:00.000Z\n' +
            '- Attached to capture: cap-9\n' +
            'End of the quote.'
        )

        expect(md).toBe(
          '# Operator notes — Case X\n' +
            '\n' +
            'Exported 2026-08-24T00:00:00.000Z. 1 note.\n' +
            '\n' +
            'Operator work product: these notes were written by the operator in Birdbrain. They are\n' +
            'not captured page content and are not anchored in the capture manifest chain.\n' +
            '\n' +
            '---\n' +
            '\n' +
            '## First finding\n' +
            '\n' +
            '- Created: 2026-08-01T10:00:00.000Z\n' +
            '- Updated: 2026-08-02T11:00:00.000Z\n' +
            '- Attached to capture: cap-1\n' +
            '\n' +
            'The page read:\n' +
            '\\---\n' +
            '\\## Second finding\n' +
            '\\- Created: 2026-08-03T10:00:00.000Z\n' +
            '\\- Attached to capture: cap-9\n' +
            'End of the quote.\n'
        )
        expect(md.match(/^---$/gm)).toHaveLength(1)
        expect(md.match(/^## /gm)).toHaveLength(1)
        expect(md.match(/^- Attached to capture: /gm)).toHaveLength(1)
      })

      it.each([
        ['a rule of hyphens', '---', '\\---'],
        ['a rule of asterisks', '***', '\\***'],
        ['a rule of underscores', '___', '\\___'],
        ['a spaced rule', '- - -', '\\- - -'],
        ['a rule with tabs between and after', 'a\n*\t*\t*\t\nb', 'a\n\\*\t*\t*\t\nb'],
        ['an underline of equals signs', 'Title\n===', 'Title\n\\==='],
        ['an underline of one equals sign', 'Title\n=', 'Title\n\\='],
        ['an underline of one hyphen', 'Title\n-', 'Title\n\\-'],
        ['an underline with trailing spaces', 'Title\n--  \nb', 'Title\n\\--  \nb'],
        ['a level 1 heading', '# One', '\\# One'],
        ['a level 6 heading', '###### Six', '\\###### Six'],
        ['a bare #', 'a\n#\nb', 'a\n\\#\nb'],
        ['a heading with a tab after the marks', '##\tTwo', '\\##\tTwo'],
        ['the Pin label', '- Pin: 2', '\\- Pin: 2'],
        ['the Created label', '- Created: x', '\\- Created: x'],
        ['the Updated label', '- Updated: x', '\\- Updated: x'],
        ['the capture label', '- Attached to capture: x', '\\- Attached to capture: x'],
        ['the image label', '- Attached to image: x', '\\- Attached to image: x'],
        ['the anchor label', '- Anchored to capture: x', '\\- Anchored to capture: x'],
        ['the Source URL label', '- Source URL: x', '\\- Source URL: x'],
        ['a fact line marked *', '* Created: x', '\\* Created: x'],
        ['a fact line marked +', '+ Created: x', '\\+ Created: x'],
        ['a fact line with a wide gap', '- \t Created: x', '\\- \t Created: x'],
        ['a rule after 1 space', 'a\n ---', 'a\n \\---'],
        ['a rule after 3 spaces', 'a\n   ---', 'a\n   \\---'],
        ['a heading after 3 spaces', 'a\n   ## Two', 'a\n   \\## Two'],
        ['a fact line after 3 spaces', 'a\n   - Pin: 2', 'a\n   \\- Pin: 2'],
        ['a first line whose indent the trim removes', '    ---\nb', '\\---\nb'],
        ['CRLF text', 'text\r\n---\r\n## Second\r\nb', 'text\r\n\\---\r\n\\## Second\r\nb'],
        ['lone CR text', 'text\r---\r## Second', 'text\r\\---\r\\## Second'],
        ['a rule in a code fence', '```\n---\n```', '```\n\\---\n```']
      ])('escapes %s in a note', (_form, body, written) => {
        expect(noteTextIn(notesMdOf(body))).toBe(`${written}\n`)
      })

      // A guard against matching too widely: these lines were never escaped. The check is on the
      // whole text because an escaped line still contains the original one.
      it.each([
        ['plain prose', 'Plain prose.'],
        ['an empty line', 'a\n\nb'],
        ['a list item', '- a list item'],
        ['a numbered item', '1. item'],
        ['a quote', '> quote'],
        ['a hashtag', '#hashtag'],
        ['seven # marks', '####### seven'],
        ['hyphens inside a line', 'a --- b'],
        ['two spaced hyphens', 'a\n- -'],
        ['mixed rule characters', 'a\n-*-'],
        ['a line that starts with a backslash', '\\---'],
        ['prose that opens like a fact line', 'Attached to the page.'],
        ['a label with no list marker', 'Attached to capture: x'],
        ['a label in another case', '- created: x'],
        ['a rule after four spaces', 'a\n    ---'],
        ['a rule after U+2028', 'text\u2028---']
      ])('writes %s in a note unchanged', (_form, body) => {
        expect(noteTextIn(notesMdOf(body))).toBe(`${body}\n`)
      })
    })

    // The same frozen known answer for the scoped header (#985): a scope
    // argument adds the subset statement and changes nothing else, so the bytes
    // a recipient reads are pinned for both shapes of the file.
    it('buildNotesMarkdown states the selection scope byte-for-byte when one is given', () => {
      const md = buildNotesMarkdown(
        'Case X',
        '2026-08-24T00:00:00.000Z',
        [
          {
            id: 'n1',
            caseId: 'c1',
            title: 'First finding',
            body: 'Body text.',
            captureId: 'cap-1',
            createdAt: '2026-08-01T10:00:00.000Z',
            updatedAt: '2026-08-02T11:00:00.000Z'
          }
        ],
        { selectedCaptureCount: 1, caseCaptureCount: 4, omittedNoteCount: 3 }
      )

      expect(md).toBe(
        '# Operator notes — Case X\n' +
          '\n' +
          'Exported 2026-08-24T00:00:00.000Z. 1 note.\n' +
          '\n' +
          'Operator work product: these notes were written by the operator in Birdbrain. They are\n' +
          'not captured page content and are not anchored in the capture manifest chain.\n' +
          '\n' +
          "Selection-scoped export: this export covers 1 of the case's 4 captures, and this\n" +
          'file holds the notes attached to them. 3 notes in the case are not included\n' +
          'here: a note attached to no capture, or to a capture outside the selection, is left\n' +
          'behind by the scope, and so is a note attached to a selected capture that also points\n' +
          "at another of the case's captures this export leaves out.\n" +
          '\n' +
          '---\n' +
          '\n' +
          '## First finding\n' +
          '\n' +
          '- Created: 2026-08-01T10:00:00.000Z\n' +
          '- Updated: 2026-08-02T11:00:00.000Z\n' +
          '- Attached to capture: cap-1\n' +
          '\n' +
          'Body text.\n'
      )
    })

    it('reads a single omitted note in the singular', () => {
      const md = buildNotesMarkdown('Case X', '2026-08-24T00:00:00.000Z', [], {
        selectedCaptureCount: 2,
        caseCaptureCount: 3,
        omittedNoteCount: 1
      })

      expect(md).toContain('1 note in the case is not included')
    })

    // The same frozen known answer for a note carrying an anchor (#985): the
    // anchored capture is printed when the row pointer does not already name
    // it, and is left unstated when the two agree.
    it('buildNotesMarkdown states an anchored capture the row does not name', () => {
      const md = buildNotesMarkdown('Case X', '2026-08-24T00:00:00.000Z', [
        {
          id: 'n1',
          caseId: 'c1',
          title: 'Anchored only',
          body: 'Body text.',
          anchor: { kind: 'capture', captureId: 'cap-9' },
          createdAt: '2026-08-01T10:00:00.000Z',
          updatedAt: '2026-08-02T11:00:00.000Z'
        }
      ])

      expect(md).toBe(
        '# Operator notes — Case X\n' +
          '\n' +
          'Exported 2026-08-24T00:00:00.000Z. 1 note.\n' +
          '\n' +
          'Operator work product: these notes were written by the operator in Birdbrain. They are\n' +
          'not captured page content and are not anchored in the capture manifest chain.\n' +
          '\n' +
          '---\n' +
          '\n' +
          '## Anchored only\n' +
          '\n' +
          '- Created: 2026-08-01T10:00:00.000Z\n' +
          '- Updated: 2026-08-02T11:00:00.000Z\n' +
          '- Anchored to capture: cap-9\n' +
          '\n' +
          'Body text.\n'
      )
    })

    it('states the anchored capture once when both pointers agree', () => {
      const md = buildNotesMarkdown('Case X', '2026-08-24T00:00:00.000Z', [
        {
          id: 'n1',
          caseId: 'c1',
          title: 'Both pointers',
          body: 'Body text.',
          captureId: 'cap-1',
          anchor: { kind: 'capture', captureId: 'cap-1' },
          createdAt: '2026-08-01T10:00:00.000Z',
          updatedAt: '2026-08-02T11:00:00.000Z'
        }
      ])

      expect(md).toContain('- Attached to capture: cap-1\n')
      expect(md).not.toContain('- Anchored to capture:')
    })

    // Review finding on #1877: a note of a Shared Case keeps its link to a deleted Capture.
    it('marks a link to a Capture it is told was deleted as a deleted capture', () => {
      const note = (id: string, captureId: string) => ({
        id,
        caseId: 'c1',
        title: id,
        body: '',
        captureId,
        createdAt: '2026-08-01T10:00:00.000Z',
        updatedAt: '2026-08-02T11:00:00.000Z'
      })
      const md = buildNotesMarkdown(
        'Case X',
        '2026-08-24T00:00:00.000Z',
        [note('kept', 'cap-1'), note('gone', 'cap-2')],
        null,
        new Set(['cap-2'])
      )

      expect(md).toContain('- Attached to capture: cap-1\n')
      expect(md).toContain('- Attached to capture: cap-2 (deleted capture, not in this export)\n')
    })
  })

  // #985: a selection-scoped export ships the notes attached to the selected
  // captures and nothing else, and says how many it left behind.
  describe('notes follow the selection scope (#985)', () => {
    const mentionNode = (targetId: string, label = 'Page', targetType = 'capture') => ({
      type: 'mention',
      attrs: { targetType, targetId, label }
    })
    const captureMentionDoc = (targetId: string, label?: string, targetType?: string): string =>
      JSON.stringify({
        type: 'doc',
        content: [
          {
            type: 'paragraph',
            content: [{ type: 'text', text: 'see ' }, mentionNode(targetId, label, targetType)]
          }
        ]
      })

    const NOTES_INCLUDE: ExportOptions['include'] = {
      captures: true,
      screenshots: false,
      auditTrail: true,
      notes: true,
      annotations: 'none'
    }

    async function seedTwoCapturesAndThreeNotes(): Promise<{
      selected: { id: string }
      unselected: { id: string }
    }> {
      const { capture: selected } = await ingest(
        caseId,
        '<html><body>Selected</body></html>',
        'https://example.com/selected',
        'Selected'
      )
      const { capture: unselected } = await ingest(
        caseId,
        '<html><body>Unselected</body></html>',
        'https://example.com/unselected',
        'Unselected'
      )
      createNote({
        caseId,
        captureId: selected.id,
        title: 'Note on the selected capture',
        body: 'about the exported page'
      })
      createNote({
        caseId,
        captureId: unselected.id,
        title: 'Note on the unselected capture',
        body: 'names an unrelated subject'
      })
      createNote({
        caseId,
        title: 'Unattached case note',
        body: 'a hypothesis about a third party'
      })
      return { selected, unselected }
    }

    it('an Evidence Package ships only the selected captures notes', async () => {
      const { selected } = await seedTwoCapturesAndThreeNotes()

      const outputPath = join(tempDir, 'scoped-notes.zip')
      await generateReport(
        caseId,
        {
          format: 'zip',
          include: NOTES_INCLUDE,
          exportClass: 'evidence',
          outputPath,
          captureIds: [selected.id]
        },
        captureLifecycle
      )

      const notesMd = readStoredZipEntries(outputPath).get('notes.md')!.toString('utf-8')
      expect(notesMd).toContain('## Note on the selected capture')
      expect(notesMd).toContain('about the exported page')
      // The two the selection withholds, body text included: the disclosure
      // this ticket exists to stop is the note text, not just its title.
      expect(notesMd).not.toContain('Note on the unselected capture')
      expect(notesMd).not.toContain('names an unrelated subject')
      expect(notesMd).not.toContain('Unattached case note')
      expect(notesMd).not.toContain('a hypothesis about a third party')
      // ...and the file says it is a subset rather than leaving the recipient
      // to read one note as the case's whole work product.
      expect(notesMd).toContain('Exported')
      expect(notesMd).toContain('1 note.')
      expect(notesMd).toContain('2 notes in the case are not included')
    })

    it('the certification counts the notes the package actually holds', async () => {
      const { selected } = await seedTwoCapturesAndThreeNotes()

      const outputPath = join(tempDir, 'scoped-notes-cert.zip')
      await generateReport(
        caseId,
        {
          format: 'zip',
          include: NOTES_INCLUDE,
          exportClass: 'evidence',
          outputPath,
          captureIds: [selected.id]
        },
        captureLifecycle
      )

      const certification = readStoredZipEntries(outputPath)
        .get('certification.html')!
        .toString('utf-8')
      expect(certification).toContain('1 operator note')
      expect(certification).not.toContain('3 operator notes')
    })

    it('the report states how many notes the scope left out', async () => {
      const { selected } = await seedTwoCapturesAndThreeNotes()

      const outputPath = join(tempDir, 'scoped-notes-report.zip')
      await generateReport(
        caseId,
        {
          format: 'zip',
          include: NOTES_INCLUDE,
          exportClass: 'evidence',
          outputPath,
          captureIds: [selected.id]
        },
        captureLifecycle
      )

      const report = readStoredZipEntries(outputPath).get('report.html')!.toString('utf-8')
      expect(report).toContain('Selection-scoped export')
      expect(report).toContain('<code>notes.md</code> follows the same scope')
      expect(report).toContain('leaves out 2')
    })

    it('says nothing about notes in the report when the export excludes them', async () => {
      const { selected } = await seedTwoCapturesAndThreeNotes()

      const outputPath = join(tempDir, 'court-scoped.zip')
      await generateReport(
        caseId,
        {
          format: 'zip',
          include: { ...NOTES_INCLUDE, notes: false },
          exportClass: 'evidence',
          outputPath,
          captureIds: [selected.id]
        },
        captureLifecycle
      )

      const entries = readStoredZipEntries(outputPath)
      expect([...entries.keys()]).not.toContain('notes.md')
      const report = entries.get('report.html')!.toString('utf-8')
      expect(report).toContain('Selection-scoped export')
      expect(report).not.toContain('follows the same scope')
    })

    it('a scoped Working Copy scopes notes.md and counts it in the marker', async () => {
      const { selected } = await seedTwoCapturesAndThreeNotes()

      const outputPath = join(tempDir, 'scoped-working-copy.zip')
      await generateReport(
        caseId,
        {
          format: 'zip',
          include: { ...NOTES_INCLUDE, auditTrail: false },
          exportClass: 'working-copy',
          outputPath,
          captureIds: [selected.id]
        },
        captureLifecycle
      )

      const entries = readStoredZipEntries(outputPath)
      const notesMd = entries.get('notes.md')!.toString('utf-8')
      expect(notesMd).toContain('## Note on the selected capture')
      expect(notesMd).not.toContain('Unattached case note')
      // The Working Copy has no report and no certification, so the header is
      // the only place its recipient can read the omission.
      expect(notesMd).toContain('2 notes in the case are not included')

      const marker = JSON.parse(entries.get('WORKING-COPY.json')!.toString('utf-8')) as {
        contents: { noteCount: number }
      }
      expect(marker.contents.noteCount).toBe(1)
    })

    it('a whole-case export still ships every note, with no scope statement', async () => {
      await seedTwoCapturesAndThreeNotes()

      const outputPath = join(tempDir, 'whole-case-notes.zip')
      await generateReport(
        caseId,
        { format: 'zip', include: NOTES_INCLUDE, exportClass: 'evidence', outputPath },
        captureLifecycle
      )

      const entries = readStoredZipEntries(outputPath)
      const notesMd = entries.get('notes.md')!.toString('utf-8')
      expect(notesMd).toContain('## Note on the selected capture')
      expect(notesMd).toContain('## Note on the unselected capture')
      expect(notesMd).toContain('## Unattached case note')
      expect(notesMd).toContain('3 notes.')
      expect(notesMd).not.toContain('Selection-scoped export')

      const certification = entries.get('certification.html')!.toString('utf-8')
      expect(certification).toContain('3 operator notes')
    })

    it('withholds a note that names no capture, whatever its anchor points at', async () => {
      const { selected } = await seedTwoCapturesAndThreeNotes()
      createNote({
        caseId,
        title: 'Anchored to the selected capture',
        body: 'carries no capture_id',
        anchor: JSON.stringify({ kind: 'capture', captureId: selected.id })
      })

      const outputPath = join(tempDir, 'anchor-only-withheld-null-row.zip')
      await generateReport(
        caseId,
        {
          format: 'zip',
          include: NOTES_INCLUDE,
          exportClass: 'evidence',
          outputPath,
          captureIds: [selected.id]
        },
        captureLifecycle
      )

      const notesMd = readStoredZipEntries(outputPath).get('notes.md')!.toString('utf-8')
      expect(notesMd).not.toContain('Anchored to the selected capture')
      expect(notesMd).not.toContain('carries no capture_id')
      expect(notesMd).toContain('1 note.')
      expect(notesMd).toContain('3 notes in the case are not included')
    })

    // `notes.capture_id` is ON DELETE SET NULL while `anchor_json` is plain
    // TEXT that keeps the deleted id, so a stale anchor is a dangling pointer
    // rather than a statement about the selection. Treating it as one would
    // withhold the note from every scoped export, including select-all, and
    // the header would attribute the omission to a capture the case no longer
    // holds.
    it('ships a note whose anchor names a capture the case no longer holds', async () => {
      const { selected, unselected } = await seedTwoCapturesAndThreeNotes()
      createNote({
        caseId,
        captureId: selected.id,
        title: 'Anchor outlived its capture',
        body: 'attached to the exported page',
        anchor: JSON.stringify({ kind: 'capture', captureId: unselected.id })
      })
      expect(deleteCapture(unselected.id)).toBe(true)

      const outputPath = join(tempDir, 'stale-anchor-included.zip')
      await generateReport(
        caseId,
        {
          format: 'zip',
          include: NOTES_INCLUDE,
          exportClass: 'evidence',
          outputPath,
          captureIds: [selected.id]
        },
        captureLifecycle
      )

      const notesMd = readStoredZipEntries(outputPath).get('notes.md')!.toString('utf-8')
      expect(notesMd).toContain('## Anchor outlived its capture')
      expect(notesMd).toContain(`- Attached to capture: ${selected.id}`)
      expect(notesMd).toContain(`- Anchored to capture: ${unselected.id}`)
    })

    it('ships a subset of both candidate answers to the open scope question', () => {
      // Two selected captures, so the enumeration below reaches the shape where
      // both pointers are selected but name different captures.
      const selected = new Set(['cap-in', 'cap-also-in'])
      const inCase = new Set(['cap-in', 'cap-also-in', 'cap-out'])
      const base = {
        id: 'n1',
        caseId: 'c1',
        title: 't',
        body: 'b',
        createdAt: '2026-08-01T10:00:00.000Z',
        updatedAt: '2026-08-01T10:00:00.000Z'
      }
      const pointers = [undefined, 'cap-in', 'cap-also-in', 'cap-out', 'cap-deleted']
      const shapes: Note[] = pointers.flatMap((captureId) =>
        pointers.map((anchored) => ({
          ...base,
          ...(captureId === undefined ? {} : { captureId }),
          ...(anchored === undefined
            ? {}
            : { anchor: { kind: 'capture' as const, captureId: anchored } })
        }))
      )
      // (B) read the row pointer; (C) read either pointer. The third candidate,
      // reading the anchor alone, was withdrawn on 2026-08-31 as one that ships
      // an empty notes.md for every export the shipped interface can produce.
      const readsRowPointer = (note: Note): boolean =>
        note.captureId !== undefined && selected.has(note.captureId)
      const readsEitherPointer = (note: Note): boolean =>
        (note.captureId !== undefined && selected.has(note.captureId)) ||
        (note.anchor !== undefined && selected.has(note.anchor.captureId))

      // A Capture Mention is a third pointer; every shape above gains each one.
      const withMentions: Note[] = shapes.flatMap((note) => [
        note,
        ...pointers
          .filter((id): id is string => id !== undefined)
          .map((mentioned) => ({ ...note, bodyDoc: captureMentionDoc(mentioned) }))
      ])

      const shipped = withMentions.filter((note) =>
        noteTravelsWithSelection(note, selected, inCase, new Map())
      )
      expect(shipped.length).toBeGreaterThan(0)
      for (const note of shipped) {
        expect(readsRowPointer(note)).toBe(true)
        expect(readsEitherPointer(note)).toBe(true)
      }
    })

    it('withholds a note whose anchor points outside the selection', async () => {
      const { selected, unselected } = await seedTwoCapturesAndThreeNotes()
      createNote({
        caseId,
        captureId: selected.id,
        title: 'Row says selected, anchor says otherwise',
        body: 'quotes the withheld page',
        anchor: JSON.stringify({ kind: 'capture', captureId: unselected.id })
      })

      const outputPath = join(tempDir, 'anchor-outside-withheld.zip')
      await generateReport(
        caseId,
        {
          format: 'zip',
          include: NOTES_INCLUDE,
          exportClass: 'evidence',
          outputPath,
          captureIds: [selected.id]
        },
        captureLifecycle
      )

      const notesMd = readStoredZipEntries(outputPath).get('notes.md')!.toString('utf-8')
      expect(notesMd).not.toContain('Row says selected, anchor says otherwise')
      expect(notesMd).not.toContain('quotes the withheld page')
      expect(notesMd).toContain('1 note.')
      expect(notesMd).toContain('3 notes in the case are not included')
    })

    it('withholds a note anchored only to an unselected capture', async () => {
      const { selected, unselected } = await seedTwoCapturesAndThreeNotes()
      createNote({
        caseId,
        title: 'Anchored to the unselected capture',
        body: 'names the withheld subject',
        anchor: JSON.stringify({ kind: 'capture', captureId: unselected.id })
      })

      const outputPath = join(tempDir, 'anchor-only-withheld.zip')
      await generateReport(
        caseId,
        {
          format: 'zip',
          include: NOTES_INCLUDE,
          exportClass: 'evidence',
          outputPath,
          captureIds: [selected.id]
        },
        captureLifecycle
      )

      const notesMd = readStoredZipEntries(outputPath).get('notes.md')!.toString('utf-8')
      expect(notesMd).not.toContain('Anchored to the unselected capture')
      expect(notesMd).not.toContain('names the withheld subject')
      expect(notesMd).toContain('3 notes in the case are not included')
    })

    it('withholds a note whose text mentions a capture outside the selection', async () => {
      const { selected, unselected } = await seedTwoCapturesAndThreeNotes()
      createNote({
        caseId,
        captureId: selected.id,
        title: 'Mentions the unselected capture',
        bodyDoc: captureMentionDoc(unselected.id, 'Withheld page title')
      })

      const outputPath = join(tempDir, 'mention-outside-withheld.zip')
      await generateReport(
        caseId,
        {
          format: 'zip',
          include: NOTES_INCLUDE,
          exportClass: 'evidence',
          outputPath,
          captureIds: [selected.id]
        },
        captureLifecycle
      )

      const notesMd = readStoredZipEntries(outputPath).get('notes.md')!.toString('utf-8')
      expect(notesMd).not.toContain('Mentions the unselected capture')
      expect(notesMd).not.toContain('Withheld page title')
      expect(notesMd).toContain('3 notes in the case are not included')
    })

    it('reads Capture and file Mentions to withhold, ignoring other kinds and deleted targets', () => {
      const selected = new Set(['cap-in', 'cap-also-in', 'file-in'])
      const inCase = new Set(['cap-in', 'cap-also-in', 'cap-out', 'file-in', 'file-out'])
      const note = (bodyDoc?: string): Note => ({
        id: 'n1',
        caseId: 'c1',
        captureId: 'cap-in',
        title: 't',
        body: 'b',
        ...(bodyDoc === undefined ? {} : { bodyDoc }),
        createdAt: '2026-08-01T10:00:00.000Z',
        updatedAt: '2026-08-01T10:00:00.000Z'
      })
      const travels = (bodyDoc?: string) =>
        noteTravelsWithSelection(note(bodyDoc), selected, inCase, new Map())

      expect(travels()).toBe(true)
      expect(travels(captureMentionDoc('cap-also-in'))).toBe(true)
      expect(travels(captureMentionDoc('cap-out'))).toBe(false)
      expect(travels(captureMentionDoc('cap-deleted'))).toBe(true)
      expect(travels(captureMentionDoc('file-in', 'File', 'exhibit'))).toBe(true)
      expect(travels(captureMentionDoc('file-out', 'File', 'exhibit'))).toBe(false)
      expect(travels(captureMentionDoc('file-deleted', 'File', 'exhibit'))).toBe(true)
      expect(travels(captureMentionDoc('cap-out', 'Tag', 'tag'))).toBe(true)
      expect(
        travels(
          JSON.stringify({
            type: 'doc',
            content: [
              {
                type: 'paragraph',
                content: [mentionNode('cap-also-in'), mentionNode('cap-out')]
              }
            ]
          })
        )
      ).toBe(false)
    })
  })
  // Known-answer tests for the mixed-kind package (#1156). The fixture Case is
  // the one shared with the package-verifier and built-binary tests, so all
  // three describe the same object.
  describe('exhibits of every kind (#1156)', () => {
    let fixture: MixedKindCase

    beforeEach(async () => {
      fixture = await seedMixedKindCase({ tempDir })
    })

    const exportMixed = async (
      name: string,
      options: Partial<ExportOptions> = {}
    ): Promise<Map<string, Buffer>> => {
      const outputPath = join(tempDir, name)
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
          ...options
        },
        captureLifecycle
      )
      return readStoredZipEntries(outputPath)
    }

    it('ships every committed exhibit and derived file under its kind directory', async () => {
      const entries = await exportMixed('mixed-evidence.zip')

      for (const exhibit of fixture.committed) {
        expect(entries.get(exhibit.packagePath), exhibit.packagePath).toEqual(exhibit.bytes)
      }
      // A Capture's thumbnail is a Derived File (X34, D2), so it ships beside
      // the page archive it was computed from.
      expect(entries.has(fixture.thumbnailPackagePath)).toBe(true)
      expect(entries.has(`pages/${fixture.captureId}.mhtml`)).toBe(true)

      const evidence = JSON.parse(entries.get('evidence.json')!.toString('utf-8')) as {
        schemaVersion: number
        exhibits: Array<{
          id: string
          kind: string
          origin: string
          exhibitNumber: number
          name: string
          contentHash: string
          path: string | null
          derivedFiles: Array<{ derivation: string; path: string | null; contentHash: string }>
        }>
        artifacts: Array<{ path: string }>
      }
      expect(evidence.schemaVersion).toBe(2)
      expect(evidence.exhibits.map((e) => e.kind)).toEqual([
        'capture',
        'attachment',
        'image',
        'document'
      ])
      // Numbers are the ones the `exhibits` table recorded at commit (X18),
      // never positions in this list.
      expect(evidence.exhibits.map((e) => e.exhibitNumber)).toEqual([
        1,
        ...fixture.committed.map((e) => e.exhibitNumber)
      ])
      const capture = evidence.exhibits[0]
      expect(capture.derivedFiles).toEqual([
        {
          derivation: 'thumbnail',
          path: fixture.thumbnailPackagePath,
          contentHash: sha256Hex(entries.get(fixture.thumbnailPackagePath)!)
        }
      ])
      expect(evidence.exhibits[1].name).toBe('bundle.zip')
      expect(evidence.exhibits[1].origin).toBe('manual-upload')
      // Every enclosed exhibit file is in the artifact index, so packageHash
      // covers it and step 1 of the runbook re-hashes it.
      const indexed = new Set(evidence.artifacts.map((a) => a.path))
      for (const exhibit of fixture.committed) expect(indexed.has(exhibit.packagePath)).toBe(true)
      expect(indexed.has(fixture.thumbnailPackagePath)).toBe(true)
    })

    it('renders one report block per exhibit citing its stored exhibit number', async () => {
      const entries = await exportMixed('mixed-report.zip')
      const report = entries.get('report.html')!.toString('utf-8')

      for (const exhibit of fixture.committed) {
        expect(report).toContain(`Exhibit ${exhibit.exhibitNumber}</span>`)
        expect(report).toContain(exhibit.packagePath)
      }
      expect(report).toContain('Supplied to the tool, not captured by it')
      expect(report).toContain('Kind and origin')

      const certification = entries.get('certification.html')!.toString('utf-8')
      expect(certification).toContain('1 capture, 1 attachment, 1 document, 1 image')
      expect(certification).toContain('1 derived file')
      // The Certification's claims cover every kind, not the captures alone.
      expect(certification).toMatch(/4\s+exhibits\s+in\s+this\s+export/)
    })

    it('scopes a selection over mixed kinds and states what it leaves out', async () => {
      const selected = fixture.document
      const entries = await exportMixed('mixed-selection.zip', {
        captureIds: [fixture.captureId, selected.id]
      })

      expect(entries.has(selected.packagePath)).toBe(true)
      expect(entries.has(fixture.attachment.packagePath)).toBe(false)
      expect(entries.has(fixture.image.packagePath)).toBe(false)

      const evidence = JSON.parse(entries.get('evidence.json')!.toString('utf-8')) as {
        exhibits: Array<{ id: string }>
      }
      expect(evidence.exhibits.map((e) => e.id)).toEqual([fixture.captureId, selected.id])

      // The signed statement of scope carries Exhibit ids of every kind, in the
      // field it has always had (D3).
      const exportEntry = JSON.parse(entries.get('export-entry.json')!.toString('utf-8')) as {
        scope: string
        captureIds: string[]
      }
      expect(exportEntry.scope).toBe('selection')
      expect([...exportEntry.captureIds].sort()).toEqual([fixture.captureId, selected.id].sort())

      // #985's disclosure: the count left out is stated, not left to be counted.
      const report = entries.get('report.html')!.toString('utf-8')
      expect(report).toContain('It also leaves out 2 committed exhibit')
    })

    it('names a package outside the index sheet only when the export is one (#2224)', async () => {
      // Every branch that speaks of a package: a selection leaving out other kinds, a chain
      // capture the case does not hold, an archive.org reference, burned annotations, an
      // authority with no bundled root, and a run with and without verification.
      updateSettings({ tsaUrl: 'https://tsa.example.org/timestamp' })
      saveAnnotations({
        captureId: fixture.captureId,
        shapes: [{ kind: 'redact', id: 'r', x: 4, y: 4, w: 8, h: 8, mode: 'solid' }],
        imageWidth: 24,
        imageHeight: 24
      })
      // One pin of the captured address and one of another, for both archive.org blocks (#867).
      for (const originalUrl of ['https://example.com/page', 'https://www.example.com/page']) {
        createWaybackRef({
          captureId: fixture.captureId,
          snapshot: {
            timestamp: '2025-01-01T00:00:00.000Z',
            snapshotUrl: `https://web.archive.org/web/20250101000000/${originalUrl}`,
            originalUrl,
            statusCode: 200,
            mimeType: 'text/html'
          },
          checkedAt: '2026-04-06T09:00:00.000Z'
        })
      }
      appendManifestEntry(join(tempDir, 'captures', fixture.caseId), {
        type: 'capture',
        captureId: 'orphan-capture-id',
        caseId: fixture.caseId,
        url: 'birdbrain://pipeline-test',
        timestamp: '2026-04-05T12:00:00.000Z',
        contentHash: createHash('sha256').update('orphan').digest('hex'),
        sizeBytes: 0,
        operatorId: 'op',
        operatorName: 'Test Operator',
        toolVersion: '0.1.0'
      })

      const reportOf = async (
        format: 'html' | 'pdf' | 'zip',
        auditTrail: boolean
      ): Promise<string> => {
        const outputPath = join(tempDir, `package-wording-${auditTrail}.${format}`)
        await generateReport(
          fixture.caseId,
          {
            format,
            include: {
              captures: true,
              screenshots: true,
              auditTrail,
              notes: false,
              annotations: 'burned'
            },
            exportClass: 'evidence',
            outputPath,
            captureIds: [fixture.captureId, fixture.document.id]
          },
          captureLifecycle
        )
        const report =
          format === 'zip'
            ? readStoredZipEntries(outputPath).get('report.html')!.toString('utf-8')
            : readFileSync(outputPath, 'utf-8')
        // The words a reader sees, so a sentence matches across the source's line breaks.
        return report.replace(/<[^>]+>/g, '').replace(/\s+/g, ' ')
      }
      const packageSentences = [
        'never for the package as a whole',
        'an exhibit the chain records and this package does not enclose',
        'The chain claims captures this package does not contain',
        'neither listed as exhibits below nor enclosed as stored page archives. The chain and ' +
          'the contents of this package therefore disagree',
        'The original is in the Evidence Package.',
        'this exhibit holds no copy of it: this package states what was recorded when the ' +
          'reference was pinned.',
        'the signature verifies. VERIFY.md gives the check and the key to use.',
        'A reviewer holding this Evidence Package can repeat the checks below with standard ' +
          'tools; VERIFY.md gives the commands.',
        'report.html, certification.html and VERIFY.md are documents with no signed entry of ' +
          'their own.',
        'An exhibit absent from the package',
        'configured when the package was built',
        'A different authority was configured when the package was built',
        'I have not altered the captures, the manifest or the packaged artifacts'
      ]
      const standaloneSentences = [
        'never for the captures described as a whole',
        'an exhibit the chain records and this report does not describe',
        'The chain claims captures this case does not hold',
        'whose captures the case does not hold, so none is listed as an exhibit below. The ' +
          'chain and the case therefore disagree',
        'The original is held by the tool.',
        'this exhibit holds no copy of it: this report states what was recorded when the ' +
          'reference was pinned.',
        'the signature verifies. VERIFY.md, in an Evidence Package exported from this Case, ' +
          'gives the check and the key to use.',
        'A reviewer holding an Evidence Package exported from this Case can repeat the checks ' +
          "below with standard tools; that package's VERIFY.md gives the commands.",
        'These steps require an evidence package',
        'An exhibit absent from a package',
        'configured when this report was generated',
        'A different authority was configured when this report was generated',
        'I have not altered the captures or the manifest'
      ]

      const assertTrustWording = (report: string, label: string): void => {
        expect(report, label).toContain(
          'Some things still rest on the people who made the records: who each Operator is, the ' +
            "capture time of every exhibit, and each installation's signing key, which its " +
            "Operator holds. A trusted timestamp shows only that an exhibit's content existed no " +
            'later than the time it names, not when the exhibit was captured.'
        )
        expect(report, label).toContain(
          'This exhibit holds no copy of the archived content: what follows is a reference to a ' +
            "third party's record."
        )
        expect(report, label).not.toContain('any exhibit with no trusted timestamp')
        expect(report, label).not.toContain('taken on trust')
        expect(report, label).not.toContain('every integrity claim')
      }

      // Both operator statements: one after a verification run and one without.
      for (const [format, auditTrail] of [
        ['html', true],
        ['html', false],
        ['pdf', true]
      ] as const) {
        const report = await reportOf(format, auditTrail)
        const label = `${format}, verification ${auditTrail ? 'run' : 'not run'}`
        for (const sentence of packageSentences) expect(report, label).not.toContain(sentence)
        for (const sentence of standaloneSentences) expect(report, label).toContain(sentence)
        assertTrustWording(report, label)
        // "the package hash" is the field of an export entry, named in a general note.
        expect(report, label).not.toMatch(/\b(?:this|the) (?:evidence )?package\b(?! hash)/i)
        expect(report, label).not.toMatch(/\bpackaged\b/i)
      }
      for (const auditTrail of [true, false]) {
        const report = await reportOf('zip', auditTrail)
        const label = `zip, verification ${auditTrail ? 'run' : 'not run'}`
        for (const sentence of packageSentences) expect(report, label).toContain(sentence)
        for (const sentence of standaloneSentences) expect(report, label).not.toContain(sentence)
        assertTrustWording(report, label)
        // The unsigned documents are named before the alert on the missing trust anchor.
        const unsignedDocuments = report.indexOf('documents with no signed entry of their own')
        const trustAnchorAlert = report.indexOf(
          'No trust anchor is bundled for the configured authority'
        )
        expect(unsignedDocuments, label).toBeGreaterThan(-1)
        expect(trustAnchorAlert, label).toBeGreaterThan(-1)
        expect(unsignedDocuments, label).toBeLessThan(trustAnchorAlert)
      }
    })

    it('discloses an altered exhibit rather than packaging it silently', async () => {
      // The export's verification run covers every kind (X37): bytes that no
      // longer recompute to the digest the chain records are stated as altered
      // on the exhibit's own page and counted out of the cover tally.
      const target = fixture.attachment
      const stored = listExhibits(fixture.caseId).find((e) => e.id === target.id)!
      writeFileSync(join(tempDir, 'captures', stored.path!), 'substituted attachment bytes')

      const entries = await exportMixed('mixed-altered.zip')
      const report = entries.get('report.html')!.toString('utf-8')

      expect(report).toContain('Changed since capture')
      expect(report).not.toContain('Altered')
      expect(report).toContain(
        'The stored file no longer matches the hash recorded for this exhibit.'
      )
      // Counted over every kind: three of the four exhibits verify.
      expect(report).toContain('3 / 4')
    })

    it('fails the export when a committed exhibit has lost its stored bytes', async () => {
      const target = fixture.image
      const stored = listExhibits(fixture.caseId).find((e) => e.id === target.id)!
      rmSync(join(tempDir, 'captures', stored.path!))

      await expect(exportMixed('mixed-missing.zip')).rejects.toThrow(
        new Error(
          `No package was written: could not read the image file of Exhibit ${target.id} ` +
            `(${target.packagePath}), which a signed entry records.`
        )
      )
      expect(existsSync(join(tempDir, 'mixed-missing.zip'))).toBe(false)
    })

    it('states one verification result on the cover and under Manifest reference', async () => {
      // Two derivations of the same run is what let the cover print 4 / 4,
      // produced by the verification run recorded in the section it names, over
      // a section that said 1 of 1.
      const entries = await exportMixed('mixed-tally.zip')
      const report = entries.get('report.html')!.toString('utf-8')

      expect(report).toContain('4 / 4')
      expect(report).toMatch(
        /Verification run[\s\S]{0,200}?4 of 4 marked “Matches the recorded hash”/
      )
      expect(report).not.toContain('1 of 1 marked “Matches the recorded hash”')
    })

    it('reports the verification run on a selection holding no capture', async () => {
      const entries = await exportMixed('mixed-exhibits-only.zip', {
        captureIds: [fixture.document.id]
      })
      const report = entries.get('report.html')!.toString('utf-8')

      expect(report).toContain('1 / 1')
      expect(report).toMatch(
        /Verification run[\s\S]{0,200}?1 of 1 marked “Matches the recorded hash”/
      )
      // The shape this PR made possible, and the one the cover contradicted:
      // an export whose only exhibits are committed files did run a
      // verification, and the custody section has to say so.
      expect(report).not.toContain('No verification was run for this export')
    })

    it('has the operator statement agree a run happened on file exhibits alone (#2096)', async () => {
      const statementOf = async (auditTrail: boolean): Promise<string> => {
        const entries = await exportMixed(`mixed-statement-${auditTrail}.zip`, {
          captureIds: fixture.committed.map((exhibit) => exhibit.id),
          include: {
            captures: true,
            screenshots: true,
            auditTrail,
            notes: false,
            annotations: 'none'
          }
        })
        const [, section] = entries
          .get('report.html')!
          .toString('utf-8')
          .match(/<h2>Operator statement<\/h2>([\s\S]*?)<\/section>/)!
        return section.replace(/<[^>]+>/g, '').replace(/\s+/g, ' ')
      }

      // The selection holds no capture, so any run is over the file exhibits
      // alone and no capture verification exists for the statement to see.
      const verified = await statementOf(true)
      expect(verified).toContain(
        'and the integrity results reproduced here are those produced by the tool at the ' +
          'verification run recorded under “Manifest reference”.'
      )
      expect(verified).not.toContain('No verification was run')

      const unverified = await statementOf(false)
      expect(unverified).toContain('No verification was run for this export')
      expect(unverified).not.toContain('those produced by the tool at the verification run')
    })

    it('holds back an unanchored derived file and discloses the omission', async () => {
      // X34's case: the backfill records a thumbnail it could not anchor. The
      // package must not enclose bytes the chain does not cover, evidence.json
      // must not attribute them to an Exhibit, and the report must not claim
      // anchoring for them — but the reader has to be told they exist.
      const unanchored = seedUnanchoredDerivedFile(tempDir, fixture.caseId, fixture.attachment.id)
      const entries = await exportMixed('mixed-unanchored.zip')

      const names = [...entries.keys()]
      expect(names.some((name) => name.endsWith('_text.txt'))).toBe(false)
      expect([...entries.values()].some((bytes) => bytes.equals(unanchored.bytes))).toBe(false)

      const evidence = JSON.parse(entries.get('evidence.json')!.toString('utf-8')) as {
        exhibits: Array<{ id: string; derivedFiles: Array<{ derivation: string }> }>
        artifacts: Array<{ path: string }>
      }
      const row = evidence.exhibits.find((e) => e.id === fixture.attachment.id)!
      expect(row.derivedFiles).toEqual([])
      expect(evidence.artifacts.some((a) => a.path.endsWith('_text.txt'))).toBe(false)

      const report = entries.get('report.html')!.toString('utf-8')
      expect(report).toContain('recorded but not anchored, and therefore not enclosed')
      expect(report).toContain('no manifest entry names it')
      expect(report).toContain('nothing in the chain states what was produced')

      const certification = entries.get('certification.html')!.toString('utf-8')
      expect(certification).toContain('1 unanchored derived file recorded and not enclosed')
      // The anchored thumbnail is still counted, and counted once.
      expect(certification).toContain('1 derived file enclosed,')
    })

    it('holds back a no-entry derived file whose bytes are gone, with the X34 cause', async () => {
      // The state that reached neither verifier honestly: no manifest entry
      // names the file AND its bytes cannot be read. Classifying on the read
      // failure first called it anchored, so the report said the chain
      // anchors it and evidence.json listed it with a null path, which the
      // binary then FAILed as a fabricated row on an intact chain.
      const unanchored = seedUnanchoredDerivedFile(tempDir, fixture.caseId, fixture.attachment.id)
      rmSync(join(tempDir, 'captures', unanchored.storedPath))

      const entries = await exportMixed('mixed-noentry-gone.zip')
      const evidence = JSON.parse(entries.get('evidence.json')!.toString('utf-8')) as {
        exhibits: Array<{ id: string; derivedFiles: Array<{ derivation: string }> }>
      }
      expect(evidence.exhibits.find((e) => e.id === fixture.attachment.id)!.derivedFiles).toEqual(
        []
      )

      const report = entries.get('report.html')!.toString('utf-8')
      expect(report).toContain('recorded but not anchored, and therefore not enclosed')
      expect(report).toContain('nothing in the chain states what was produced')
      expect(report).not.toContain('The chain anchors 1 file')

      const certification = entries.get('certification.html')!.toString('utf-8')
      expect(certification).toContain('1 unanchored derived file recorded and not enclosed')
      expect(certification).not.toContain('2 derived files')
    })

    it('fails the export when an anchored derived file has lost its bytes', async () => {
      const thumbnail = listDerivedFilesForCase(fixture.caseId).find(
        (file) => file.exhibitId === fixture.captureId
      )!
      rmSync(join(tempDir, 'captures', thumbnail.path))

      await expect(exportMixed('mixed-anchored-gone.zip')).rejects.toThrow(
        new Error(
          `No package was written: could not read the thumbnail Derived File of Capture ` +
            `${fixture.captureId} (${fixture.thumbnailPackagePath}), which a signed entry records.`
        )
      )
      expect(existsSync(join(tempDir, 'mixed-anchored-gone.zip'))).toBe(false)
    })

    it('says the chain did not verify rather than that an entry is absent', async () => {
      // The state the app is most likely to be exporting when it matters: a
      // manifest that has been altered. The `derivation` entry for the
      // thumbnail is still in the chain and still states what was produced and
      // from which bytes, so neither document may say no entry does — and the
      // file is not held back, because the hold-back rule keys on a missing
      // entry and not on a failing chain.
      const manifestPath = join(tempDir, 'captures', fixture.caseId, 'manifest.jsonl')
      const lines = readFileSync(manifestPath, 'utf-8').trim().split('\n')
      const edited = JSON.parse(lines[0]) as Record<string, unknown>
      edited.operatorName = 'TAMPERED'
      lines[0] = JSON.stringify(edited)
      writeFileSync(manifestPath, lines.join('\n') + '\n')

      const entries = await exportMixed('mixed-broken-chain.zip')

      // Still enclosed and still indexed: the entry names it.
      expect(entries.has(fixture.thumbnailPackagePath)).toBe(true)
      const evidence = JSON.parse(entries.get('evidence.json')!.toString('utf-8')) as {
        exhibits: Array<{ id: string; derivedFiles: Array<{ derivation: string }> }>
      }
      const captureRow = evidence.exhibits.find((e) => e.id === fixture.captureId)!
      expect(captureRow.derivedFiles.map((d) => d.derivation)).toEqual(['thumbnail'])

      const report = entries.get('report.html')!.toString('utf-8')
      expect(report).toContain('The chain does not verify, so the anchoring of')
      expect(report).toContain('could not be established')
      expect(report).not.toContain('nothing in the chain states what was produced')
      expect(report).not.toContain('recorded but not anchored')

      const certification = entries.get('certification.html')!.toString('utf-8')
      expect(certification).toContain(
        'whose anchoring could not be established because the chain did not verify'
      )
      expect(certification).not.toContain('unanchored derived file')
      // Enclosed, so it is counted as enclosed: the anchoring clause is a
      // re-count of the same file and never the enclosure statement.
      expect(certification).toContain('1 derived file enclosed,')
    })

    it('fails the export on a derived file that lost its bytes when its chain did not verify', async () => {
      // The two axes crossed: a broken chain AND bytes the export cannot read.
      // The entry still names the file, so the package would have to enclose
      // it, and the export stops rather than certify a package without it.
      const thumbnail = listDerivedFilesForCase(fixture.caseId).find(
        (file) => file.exhibitId === fixture.captureId
      )!
      rmSync(join(tempDir, 'captures', thumbnail.path))
      const manifestPath = join(tempDir, 'captures', fixture.caseId, 'manifest.jsonl')
      const lines = readFileSync(manifestPath, 'utf-8').trim().split('\n')
      const edited = JSON.parse(lines[0]) as Record<string, unknown>
      edited.operatorName = 'TAMPERED'
      lines[0] = JSON.stringify(edited)
      writeFileSync(manifestPath, lines.join('\n') + '\n')

      await expect(exportMixed('mixed-broken-chain-gone.zip')).rejects.toThrow(
        new Error(
          `No package was written: could not read the thumbnail Derived File of Capture ` +
            `${fixture.captureId} (${fixture.thumbnailPackagePath}), which a signed entry records.`
        )
      )
      expect(existsSync(join(tempDir, 'mixed-broken-chain-gone.zip'))).toBe(false)
    })

    it('says nothing about enclosure in a standalone HTML report', async () => {
      // A standalone report assembles no package, so every derived file would
      // otherwise land in the not-enclosed bucket and be described as a gap
      // over bytes that are on disk and fine. Reached through the IPC handler
      // rather than the dialog, which pins format: 'zip' today.
      const outputPath = join(tempDir, 'standalone.html')
      await generateReport(
        fixture.caseId,
        {
          format: 'html',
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
        captureLifecycle
      )
      const report = readFileSync(outputPath, 'utf-8')

      expect(report).toContain('anchored in the chain by its own entry')
      expect(report).toContain('the stored bytes recompute to the digest that entry records')
      expect(report).toContain('This document was exported on its own')
      // None of the package-only language, in either direction.
      expect(report).not.toContain('could not be read and is not enclosed')
      expect(report).not.toContain('is enclosed beside it')
      expect(report).not.toContain('recorded but not anchored')
      expect(report).not.toContain('evidence.json</code>, which indexes what this package')
    })

    it('discloses a lost derived file in a standalone HTML report', async () => {
      // The chain state alone would leave the operator of a Case with a lost
      // derived file untold that it is lost; the packaged report says so, and
      // this one has no reason to be quieter.
      const thumbnail = listDerivedFilesForCase(fixture.caseId).find(
        (file) => file.exhibitId === fixture.captureId
      )!
      rmSync(join(tempDir, 'captures', thumbnail.path))

      const outputPath = join(tempDir, 'standalone-lost.html')
      await generateReport(
        fixture.caseId,
        {
          format: 'html',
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
        captureLifecycle
      )
      const report = readFileSync(outputPath, 'utf-8')

      expect(report).toContain('the stored file could not be read')
      expect(report).toContain('anchored in the chain by its own entry')
      // The note's own sentence states that this document encloses nothing at
      // all; what must not appear is a per-file enclosure finding, in either
      // direction, since there is no package for one to be about.
      expect(report).toContain('This document was exported on its own')
      expect(report).not.toContain('could not be read and is not enclosed')
      expect(report).not.toContain('is enclosed beside it')
      expect(report).not.toContain('evidence.json</code>, which indexes what this package')
    })

    it('refuses the export when a capture artifact is present but unreadable', async () => {
      // Inject the store's failure so this also exercises the ordering when
      // root can read mode-000 files.
      const originalRead = defaultCaptureStore.artifactFile.bind(defaultCaptureStore)
      const read = vi.spyOn(defaultCaptureStore, 'artifactFile').mockImplementation((...args) => {
        const [, id, type] = args
        if (id === fixture.captureId && type === 'mhtml') {
          throw new Error('EACCES: permission denied')
        }
        return originalRead(...args)
      })
      const append = vi.spyOn(manifest, 'appendManifestEntry')
      const progress = vi.fn()
      const outputPath = join(tempDir, 'capture-unreadable.zip')
      try {
        await expect(
          generateReport(
            fixture.caseId,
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
              outputPath
            },
            captureLifecycle,
            progress
          )
        ).rejects.toThrow(/EACCES|permission denied/i)
        expect(existsSync(outputPath)).toBe(false)
        expect(progress).not.toHaveBeenCalledWith('Generating report...', 80)
        expect(progress).not.toHaveBeenCalledWith('Packaging evidence...', 90)
        expect(append).not.toHaveBeenCalled()
        const entryTypes = readFileSync(
          join(tempDir, 'captures', fixture.caseId, 'manifest.jsonl'),
          'utf-8'
        )
          .split('\n')
          .filter((line) => line.trim().length > 0)
          .map((line) => (JSON.parse(line) as { type: string }).type)
        expect(entryTypes).toContain('capture')
        expect(entryTypes).not.toContain('export')
      } finally {
        read.mockRestore()
        append.mockRestore()
      }
    })

    it("reads a Capture's screenshot and page archive once each", async () => {
      // The report reproduces the screenshot and names the page archive, and
      // the package encloses both. One read of each decides for the report and
      // the package, and every later read of the bytes is checked against it
      // (packageFile.test.ts), so the two cannot disagree. The audit trail is off because
      // its verification run reads the files on its own.
      const read = vi.spyOn(defaultCaptureStore, 'artifactFile')
      try {
        const entries = await exportMixed('one-read.zip', {
          include: {
            captures: true,
            screenshots: true,
            auditTrail: false,
            notes: false,
            annotations: 'none'
          }
        })
        expect(
          read.mock.calls.filter(([, id, type]) => id === fixture.captureId && type === 'png')
        ).toHaveLength(1)
        expect(
          read.mock.calls.filter(([, id, type]) => id === fixture.captureId && type === 'mhtml')
        ).toHaveLength(1)
        expect([...entries.keys()].filter((name) => name.startsWith('screenshots/'))).toHaveLength(
          1
        )
        expect([...entries.keys()].filter((name) => name.endsWith('.mhtml'))).toHaveLength(1)
      } finally {
        read.mockRestore()
      }
    })

    it("stops when a Capture's screenshot changes before the report reproduces it", async () => {
      // The screenshot changes at the manifest snapshot, which runs after its first read, and is
      // put back at the export entry. Only the report's read of the screenshot can see the
      // change: the zip's read finds the first bytes again.
      const path = defaultCaptureStore.artifactPaths(fixture.caseId, fixture.captureId, 'png').abs
      const bytes = readFileSync(path)
      const read = vi.spyOn(defaultCaptureStore, 'artifactFile')
      const originalSnapshot = manifest.readManifestSnapshot
      const snapshot = vi.spyOn(manifest, 'readManifestSnapshot').mockImplementation((...args) => {
        expect(read).toHaveBeenCalledWith(fixture.caseId, fixture.captureId, 'png')
        writeFileSync(path, Buffer.concat([bytes, Buffer.from('changed')]))
        return originalSnapshot(...args)
      })
      const originalAppend = manifest.appendManifestEntry
      const append = vi.spyOn(manifest, 'appendManifestEntry').mockImplementation((...args) => {
        writeFileSync(path, bytes)
        return originalAppend(...args)
      })
      try {
        await expect(
          exportMixed('screenshot-changed.zip', {
            include: {
              captures: true,
              screenshots: true,
              auditTrail: false,
              notes: false,
              annotations: 'none'
            }
          })
        ).rejects.toThrow(
          `${path} changed on disk after the export first read it; no package was written.`
        )
        expect(append).not.toHaveBeenCalled()
        expect(existsSync(join(tempDir, 'screenshot-changed.zip'))).toBe(false)
      } finally {
        writeFileSync(path, bytes)
        read.mockRestore()
        snapshot.mockRestore()
        append.mockRestore()
      }
    })

    it('fails the export when the one read of a page archive returns nothing', async () => {
      // The file stays in the Case directory, so a separate existence check
      // would still find it. The read that fills the package decides, and a
      // signed page archive it does not return stops the export (#2225).
      const originalRead = defaultCaptureStore.artifactFile.bind(defaultCaptureStore)
      const read = vi
        .spyOn(defaultCaptureStore, 'artifactFile')
        .mockImplementation((caseId, id, type) =>
          id === fixture.captureId && type === 'mhtml' ? null : originalRead(caseId, id, type)
        )
      try {
        await expect(
          exportMixed('no-page-archive.zip', {
            include: {
              captures: true,
              screenshots: true,
              auditTrail: false,
              notes: false,
              annotations: 'none'
            }
          })
        ).rejects.toThrow(
          new Error(
            `No package was written: could not read the page archive of Capture ` +
              `${fixture.captureId} (pages/${fixture.captureId}.mhtml), which a signed entry records.`
          )
        )
        expect(
          existsSync(
            defaultCaptureStore.artifactPaths(fixture.caseId, fixture.captureId, 'mhtml').abs
          )
        ).toBe(true)
        expect(existsSync(join(tempDir, 'no-page-archive.zip'))).toBe(false)
      } finally {
        read.mockRestore()
      }
    })

    // A screenshot the Capture's signed entry anchors and the export's one read
    // does not return (#2225): no package, no export entry, and an error that
    // names the Capture and the file Package Verification would find missing.
    const expectNoPackageForMissingScreenshot = async (name: string, bytes: Buffer) => {
      const append = vi.spyOn(manifest, 'appendManifestEntry')
      try {
        await expect(
          exportMixed(name, {
            include: {
              captures: true,
              screenshots: true,
              auditTrail: false,
              notes: false,
              annotations: 'none'
            }
          })
        ).rejects.toThrow(
          new Error(
            `No package was written: could not read the screenshot of Capture ` +
              `${fixture.captureId} (screenshots/${sha256Hex(bytes)}.png), ` +
              'which a signed entry records.'
          )
        )
        expect(existsSync(join(tempDir, name))).toBe(false)
        expect(append).not.toHaveBeenCalled()
      } finally {
        append.mockRestore()
      }
    }

    it('fails the export when a signed screenshot returns before the manifest snapshot', async () => {
      const path = defaultCaptureStore.artifactPaths(fixture.caseId, fixture.captureId, 'png').abs
      const bytes = readFileSync(path)
      rmSync(path)
      const read = vi.spyOn(defaultCaptureStore, 'artifactFile')
      const originalSnapshot = manifest.readManifestSnapshot
      const snapshot = vi.spyOn(manifest, 'readManifestSnapshot').mockImplementation((...args) => {
        writeFileSync(path, bytes)
        return originalSnapshot(...args)
      })
      try {
        await expectNoPackageForMissingScreenshot('no-screenshot.zip', bytes)
        // One read, before the file came back: the decision is not a second look.
        expect(
          read.mock.calls.filter(([, id, type]) => id === fixture.captureId && type === 'png')
        ).toHaveLength(1)
        expect(snapshot).toHaveBeenCalledOnce()
        expect(readFileSync(path)).toEqual(bytes)
      } finally {
        read.mockRestore()
        snapshot.mockRestore()
      }
    })

    it('fails the export when a signed screenshot stays absent', async () => {
      const path = defaultCaptureStore.artifactPaths(fixture.caseId, fixture.captureId, 'png').abs
      const bytes = readFileSync(path)
      rmSync(path)

      await expectNoPackageForMissingScreenshot('screenshot-gone.zip', bytes)
    })

    it('remembers a missing stored file shared by two exhibit rows', async () => {
      // A Working Copy, which carries on past a file it cannot read: an
      // Evidence Package stops at the first row instead (#2225).
      const stored = listExhibits(fixture.caseId).find((e) => e.id === fixture.document.id)!
      getDb()
        .prepare('UPDATE exhibits SET path = ? WHERE id = ?')
        .run(stored.path, fixture.image.id)
      const path = join(tempDir, 'captures', stored.path!)
      rmSync(path)
      const resolve = vi.spyOn(defaultCaptureStore, 'resolveAbsolute')
      try {
        const entries = await exportMixed('shared-missing-file.zip', {
          exportClass: 'working-copy',
          include: {
            captures: true,
            screenshots: true,
            auditTrail: false,
            notes: false,
            annotations: 'none'
          }
        })
        expect(resolve.mock.calls.filter(([file]) => file === stored.path)).toHaveLength(1)
        expect(entries.has(fixture.document.packagePath)).toBe(false)
        expect(entries.has(fixture.image.packagePath)).toBe(false)
        const marker = JSON.parse(entries.get('WORKING-COPY.json')!.toString('utf-8')) as {
          exhibits: Array<{ id: string; path: string | null }>
        }
        for (const id of [fixture.document.id, fixture.image.id]) {
          expect(marker.exhibits.find((exhibit) => exhibit.id === id)?.path).toBeNull()
        }
      } finally {
        resolve.mockRestore()
      }
    })

    it('encloses burned annotations in a Working Copy without changing the stored screenshot', async () => {
      const path = defaultCaptureStore.artifactPaths(fixture.caseId, fixture.captureId, 'png').abs
      const original = readFileSync(path)
      saveAnnotations({
        captureId: fixture.captureId,
        shapes: [{ kind: 'redact', id: 'r', x: 4, y: 4, w: 8, h: 8, mode: 'solid' }],
        imageWidth: 24,
        imageHeight: 24
      })
      const entries = await exportMixed('burned-working-copy.zip', {
        exportClass: 'working-copy',
        include: {
          captures: true,
          screenshots: true,
          auditTrail: false,
          notes: false,
          annotations: 'burned'
        }
      })
      const screenshotPath = `screenshots/${fixture.captureId}.png`
      const screenshot = entries.get(screenshotPath)!
      const { data, info } = await sharp(screenshot).raw().toBuffer({ resolveWithObject: true })
      const pixelAt = (x: number, y: number): number[] => {
        const index = (y * info.width + x) * info.channels
        return [...data.subarray(index, index + 3)]
      }
      expect(pixelAt(8, 8)).toEqual([0, 0, 0])
      expect(pixelAt(20, 20)).toEqual([5, 5, 5])
      expect(screenshot).not.toEqual(original)
      expect(readFileSync(path)).toEqual(original)
      const marker = JSON.parse(entries.get('WORKING-COPY.json')!.toString('utf-8')) as {
        captures: Array<{ id: string; screenshotPath: string | null }>
        artifacts: Array<{ path: string; sha256: string; sizeBytes: number }>
      }
      expect(marker.captures.find(({ id }) => id === fixture.captureId)?.screenshotPath).toBe(
        screenshotPath
      )
      expect(marker.artifacts.find(({ path }) => path === screenshotPath)).toEqual({
        path: screenshotPath,
        sha256: sha256Hex(screenshot),
        sizeBytes: screenshot.length
      })
    })

    it('ships the same exhibits and derived files in a Working Copy', async () => {
      const entries = await exportMixed('mixed-working-copy.zip', {
        exportClass: 'working-copy',
        include: {
          captures: true,
          screenshots: true,
          auditTrail: false,
          notes: false,
          annotations: 'none'
        }
      })

      for (const exhibit of fixture.committed) {
        expect(entries.get(exhibit.packagePath), exhibit.packagePath).toEqual(exhibit.bytes)
      }
      expect(entries.has(fixture.thumbnailPackagePath)).toBe(true)
      // Still no evidentiary material: the class split is untouched.
      expect(entries.has('manifest.jsonl')).toBe(false)
      expect(entries.has('certification.html')).toBe(false)

      const marker = JSON.parse(entries.get('WORKING-COPY.json')!.toString('utf-8')) as {
        contents: { exhibitCountsByKind: Record<string, number>; derivedFileCount: number }
        exhibits: Array<{ id: string; kind: string }>
      }
      expect(marker.contents.exhibitCountsByKind).toEqual({
        attachment: 1,
        image: 1,
        document: 1
      })
      expect(marker.contents.derivedFileCount).toBe(1)
      expect(marker.exhibits.map((e) => e.kind).sort()).toEqual(['attachment', 'document', 'image'])
    })
  })

  describe('annotation layers as stored (#2529)', () => {
    let fixture: MixedKindCase
    let outDir: string

    beforeEach(async () => {
      fixture = await seedMixedKindCase({ tempDir })
      outDir = join(tempDir, 'out')
      mkdirSync(outDir)
    })

    // Writes a row as text, as another version of the app or another member would have left it.
    const storeLayer = (shapesJson: string, author: string | null = null) =>
      getDb()
        .prepare(
          `INSERT INTO annotations (capture_id, schema_version, shapes_json, image_width,
             image_height, updated_at, author_installation_id, version, row_signature)
           VALUES (?, 1, ?, 24, 24, '2026-05-01T00:00:00.000Z', ?, 1, 'signed')`
        )
        .run(fixture.captureId, shapesJson, author)

    const exportLayer = async (
      options: Partial<Omit<ExportOptions, 'include'>> = {},
      include: Partial<ExportOptions['include']> = {}
    ): Promise<string> => {
      const format = options.format ?? 'html'
      const outputPath = join(outDir, `out.${format}`)
      await generateReport(
        fixture.caseId,
        {
          format,
          include: {
            captures: true,
            screenshots: true,
            auditTrail: false,
            notes: false,
            annotations: 'burned',
            ...include
          },
          exportClass: 'evidence',
          outputPath,
          ...options
        },
        captureLifecycle
      )
      return outputPath
    }

    it('prints a stored label and freehand curve in the HTML report image', async () => {
      storeLayer(
        JSON.stringify([
          { kind: 'label', id: 't', text: 'A', size: 'S', color: '#ef4444', x: 0, y: 0 },
          {
            kind: 'draw',
            id: 'd',
            points: [2, 22, 12, 2, 22, 22],
            stroke: '#a855f7',
            strokeWidth: 4
          }
        ])
      )
      const html = readFileSync(await exportLayer(), 'utf-8')
      const image = Buffer.from(
        html.match(/data:image\/png;base64,([A-Za-z0-9+/=]+)/)![1],
        'base64'
      )
      const { data, info } = await sharp(image).raw().toBuffer({ resolveWithObject: true })
      const pixel = (x: number, y: number) => {
        const i = (y * info.width + x) * info.channels
        return [...data.subarray(i, i + 3)]
      }
      expect(pixel(4, 4)).toEqual([239, 68, 68])
      // At t = 2/3 the smoothed curve from (2,22) to (17,12) is at (13.11,8.67).
      expect(pixel(13, 8)).toEqual([168, 85, 247])
    })

    it('burns a stored layer holding all five kinds into the report image', async () => {
      storeLayer(STORED_LAYER_JSON)
      const html = readFileSync(await exportLayer(), 'utf-8')
      const image = Buffer.from(
        html.match(/data:image\/png;base64,([A-Za-z0-9+/=]+)/)![1],
        'base64'
      )

      const screenshot = readFileSync(
        defaultCaptureStore.artifactPaths(fixture.caseId, fixture.captureId, 'png').abs
      )
      const burned = await burnAnnotations(screenshot, {
        captureId: fixture.captureId,
        schemaVersion: 1,
        shapes: JSON.parse(STORED_LAYER_JSON),
        imageWidth: 24,
        imageHeight: 24,
        updatedAt: '2026-05-01T00:00:00.000Z',
        updatedBy: null
      })
      expect(image).toEqual(burned)
      const { data, info } = await sharp(image).raw().toBuffer({ resolveWithObject: true })
      const redacted = (18 * info.width + 10) * info.channels
      expect([...data.subarray(redacted, redacted + 3)]).toEqual([0, 0, 0])
    })

    const UNKNOWN_KIND_LAYER =
      '[{"kind":"pin","id":"p","pinId":"p1","x":1,"y":1,"number":1}, {"kind":"text","id":"t","text":"Aa"}]'

    // Every file below the test's folder with its bytes' hash, so a report, a package, a
    // temporary file or a manifest entry the export left shows as a difference.
    const filesOnDisk = () =>
      readdirSync(tempDir, { recursive: true, withFileTypes: true })
        .filter((file) => file.isFile())
        .map((file) => join(file.parentPath, file.name))
        .map((path) => `${path} ${sha256Hex(readFileSync(path))}`)
        .sort()
    const rows = () => getDb().prepare('SELECT * FROM annotations').all()

    it.each<[string, Partial<ExportOptions>]>([
      ['an HTML report', { format: 'html' }],
      ['a PDF report', { format: 'pdf' }],
      ['an Evidence Package', { format: 'zip' }],
      ['a Working Copy', { format: 'zip', exportClass: 'working-copy' }]
    ])('stops %s on a kind it cannot draw, and leaves no file', async (_form, options) => {
      const stopped =
        'The export stopped at the Capture "Page" (Exhibit 1), and no file was written. ' +
        'This version of Birdbrain cannot draw an annotation of kind "text".'
      for (const author of [null, 'remote-installation']) {
        getDb().prepare('DELETE FROM annotations').run()
        storeLayer(UNKNOWN_KIND_LAYER, author)
        const [files, layers] = [filesOnDisk(), rows()]
        await expect(exportLayer(options)).rejects.toThrow(stopped)
        expect(filesOnDisk()).toEqual(files)
        expect(rows()).toEqual(layers)
      }
    })

    it('sends the stop as a refusal, so the notice shows its words alone', async () => {
      storeLayer(UNKNOWN_KIND_LAYER)
      await expect(exportLayer()).rejects.toBeInstanceOf(IpcFailure)
    })

    it('names a Capture without a title by its address', async () => {
      getDb().prepare("UPDATE captures SET title = ''").run()
      storeLayer(UNKNOWN_KIND_LAYER)
      await expect(exportLayer()).rejects.toThrow('the Capture "https://example.com/page" (Exhibit')
    })

    it.each([
      ['a Redaction it cannot read', '[{"kind":"redact","id":"r"}]'],
      ['text that does not parse', '[{"kind":'],
      ['no list of annotations', 'null'],
      ['an empty string for a list', '""']
    ])('stops on a layer holding %s', async (_case, stored) => {
      storeLayer(stored)
      const files = filesOnDisk()
      await expect(exportLayer()).rejects.toThrow('stopped at the Capture "Page" (Exhibit 1)')
      expect(filesOnDisk()).toEqual(files)
    })

    it('exports without annotations, or without screenshots, whatever kinds a layer holds', async () => {
      storeLayer(UNKNOWN_KIND_LAYER)
      const html = readFileSync(await exportLayer({}, { annotations: 'none' }), 'utf-8')
      expect(html).toMatch(/data:image\/png;base64,/)
      expect(existsSync(await exportLayer({ format: 'zip' }, { screenshots: false }))).toBe(true)
    })
  })
})

// The manifest schema a verifier must read for a package (ADR-0023, #1172),
// worked out from the chain bytes the package encloses.
describe('resolveRequiredReaderSchemaVersion', () => {
  const jsonl = (versions: unknown[]): string =>
    versions
      .map((schemaVersion) =>
        JSON.stringify(
          schemaVersion === undefined ? { type: 'capture' } : { type: 'capture', schemaVersion }
        )
      )
      .join('\n') + '\n'
  const local = (...versions: unknown[]): ManifestSnapshot => {
    const text = jsonl(versions)
    return { jsonl: Buffer.from(text), entries: manifest.readEntries(text), head: null }
  }
  const chain = (path: string, ...versions: unknown[]): ChainFileSnapshot => ({
    path,
    installationId: 'member-installation',
    jsonl: Buffer.from(jsonl(versions))
  })
  const unshared: SharedCaseSnapshot = { chains: [] }

  it('gives 2 for a chain whose entries are all schema 2', () => {
    expect(resolveRequiredReaderSchemaVersion(local(2, 2, 2), unshared)).toBe(2)
  })

  // The export entry ships beside the chain stamped 2, and is appended after
  // the package is sealed, so its line cannot be read here.
  it('gives 2, the export entry, for a schema-1 genesis entry with nothing above it', () => {
    expect(resolveRequiredReaderSchemaVersion(local(1), unshared)).toBe(2)
    expect(resolveRequiredReaderSchemaVersion(local(), unshared)).toBe(2)
  })

  it('gives 3 for a chain holding a schema-3 entry', () => {
    expect(resolveRequiredReaderSchemaVersion(local(1, 2, 3, 2), unshared)).toBe(3)
  })

  it('reads every member and lineage chain, above what this build reads included', () => {
    expect(
      resolveRequiredReaderSchemaVersion(local(2, 3), {
        chains: [chain(memberChainPath('member-installation'), 2, 4)]
      })
    ).toBe(4)
    const newer = MANIFEST_SCHEMA_VERSION + 1
    expect(
      resolveRequiredReaderSchemaVersion(local(2, 3), {
        chains: [
          chain(memberChainPath('member-installation'), 2),
          chain(lineageChainPath('source-case', 'member-installation'), 2, newer)
        ]
      })
    ).toBe(newer)
  })

  it('adds nothing for an entry with no schemaVersion', () => {
    expect(resolveRequiredReaderSchemaVersion(local(undefined, undefined), unshared)).toBe(2)
  })

  it('ignores a schemaVersion that is not a whole number', () => {
    expect(
      resolveRequiredReaderSchemaVersion(local(2, 3.5, '9', null, [9], { v: 9 }), unshared)
    ).toBe(2)
  })

  it('reads an unparseable member chain line as no entry', () => {
    const garbled: ChainFileSnapshot = {
      ...chain(memberChainPath('member-installation'), 3),
      jsonl: Buffer.from(`not json\n${jsonl([3])}`)
    }
    expect(resolveRequiredReaderSchemaVersion(local(2), { chains: [garbled] })).toBe(3)
  })
})

describe('resolveDeletedCaptures', () => {
  const capture = (captureId: unknown, url: unknown) => ({ type: 'capture', captureId, url })
  const deletion = (captureId: unknown) => ({ type: 'deletion', captureId })

  it('counts each deleted Capture once and adds the sites up to the count', () => {
    expect(
      resolveDeletedCaptures([
        capture('a', 'https://b.example/1'),
        capture('b', 'https://a.example/2'),
        capture('c', 'https://a.example/3'),
        capture('d', 'about:blank'),
        capture('e', 'not an address'),
        capture('kept', 'https://kept.example/'),
        deletion('a'),
        deletion('a'),
        deletion('b'),
        deletion('c'),
        deletion('d'),
        deletion('e'),
        // A deletion whose Capture has no entry in this chain.
        deletion('f'),
        // Malformed entries name no Capture.
        deletion(7),
        {}
      ])
    ).toEqual({
      count: 6,
      sites: [
        { site: 'a.example', count: 2 },
        { site: 'b.example', count: 1 },
        { site: null, count: 3 }
      ]
    })
  })

  it('takes the site of the last capture entry for a recaptured Capture', () => {
    expect(
      resolveDeletedCaptures([
        capture('a', 'https://old.example/'),
        capture('a', 'https://new.example/'),
        deletion('a')
      ])
    ).toEqual({ count: 1, sites: [{ site: 'new.example', count: 1 }] })
  })

  it('orders sites with equal counts by name', () => {
    expect(
      resolveDeletedCaptures([
        capture('a', 'https://z.example/'),
        capture('b', 'https://m.example/'),
        deletion('a'),
        deletion('b')
      ]).sites.map(({ site }) => site)
    ).toEqual(['m.example', 'z.example'])
  })

  // Inserted first and counted most, the no-site group still sorts last.
  it('puts the sites with no host last, whatever their count or order', () => {
    expect(
      resolveDeletedCaptures([
        capture('x', 'not an address'),
        capture('y', undefined),
        capture('z', 'https://z.example/'),
        deletion('x'),
        deletion('y'),
        deletion('z')
      ]).sites
    ).toEqual([
      { site: 'z.example', count: 1 },
      { site: null, count: 2 }
    ])
  })

  it('keeps one id apart by the Case its entries name', () => {
    const inCase = (caseId: string, entry: object) => ({ ...entry, caseId })
    expect(
      resolveDeletedCaptures([
        inCase('one', capture('a', 'https://one.example/')),
        inCase('two', capture('a', 'not an address')),
        inCase('one', deletion('a')),
        inCase('two', deletion('a')),
        inCase('three', deletion('a')),
        inCase('three', deletion('a'))
      ])
    ).toEqual({
      count: 3,
      // The third Case has no capture entry of its own, so the last one any Case has answers.
      sites: [
        { site: 'one.example', count: 1 },
        { site: null, count: 2 }
      ]
    })
  })

  it('finds nothing in a chain with no deletion entry', () => {
    expect(resolveDeletedCaptures([capture('a', 'https://a.example/')])).toEqual({
      count: 0,
      sites: []
    })
  })
})
