import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { createHash, createPublicKey, generateKeyPairSync } from 'crypto'
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  unlinkSync,
  writeFileSync
} from 'fs'
import { join } from 'path'
import { tmpdir } from 'os'
import { Readable } from 'stream'
import Database from 'better-sqlite3'
import sharp from 'sharp'
import { ensureCaseDir, getCaseStorageSize, initStorage } from '@main/services/storage'
import { closeDatabase, getDb, initDatabase, LATEST_SCHEMA_VERSION } from '@main/services/db/core'
import { createCase } from '@main/services/db/caseRepo'
import {
  getCapture,
  insertCapture,
  deleteCapture,
  listPendingTimestampCaptures,
  setCaptureTrustedTime
} from '@main/services/db/captureRepo'
import {
  addTagToCapture,
  createTag,
  getTagsForCapture,
  collectCaptureTagsForCase
} from '@main/services/db/tagRepo'
import { getExhibit, listExhibits } from '@main/services/db/exhibitRepo'
import { nextExhibitNumber } from '@main/services/exhibitNumbering'
import {
  getDerivedFile,
  hasDerivation,
  insertDerivedFile,
  listDerivedFilesForCase,
  listDerivedFilesForExhibit
} from '@main/services/db/derivedFileRepo'
import {
  deleteStagingFile,
  getStagingFile,
  insertStagingFile,
  listStagingFiles
} from '@main/services/db/stagingRepo'
import { cleanOrphans, findOrphans } from '@main/services/db/dbAdmin'
import { exportCaseArchive, importCaseArchive } from '@main/services/caseArchive'
import {
  backfillCase,
  runExhibitBackfill,
  runHeldSigningWork,
  THUMBNAIL_DERIVATION
} from '@main/services/exhibitBackfill'
import * as thumbnails from '@main/services/thumbnails'
import { getThumbnail, renderThumbnail } from '@main/services/thumbnails'
import { logger } from '@main/services/logger'
import {
  getCaseInventory,
  getManifestSnapshot,
  signerSegments,
  verifyCaseDerivedFiles
} from '@main/services/exhibits'
import { verifyCapture, createCaptureLifecycle } from '@main/services/captureLifecycle'
import { verifyExhibit } from '@main/services/exhibits'
import { appendManifestEntry, initManifest, verifyManifestChain } from '@main/services/manifest'
import { createCaptureStore, defaultCaptureStore } from '@main/services/captureStore'
import { initInstallationId, resetInstallationId } from '@main/services/installationId'
import { initSettings, updateSettings } from '@main/services/settings'
import { getPublicKeyPem, signEntryHash } from '@main/services/signingKey'
import { canonicalStringify } from '@shared/verify'
import { MANIFEST_FILENAME, MANIFEST_SCHEMA_VERSION } from '@shared/constants'
import type { SelectorLifecycle } from '@main/services/selectorLifecycle'
import type { InventoryExhibitRow, InventoryStagedRow } from '@shared/types'
import type { ManifestSnapshotEntry } from '@shared/manifestSnapshot'
import { ManifestEntrySchema } from '@shared/schemas'
import type { ManifestEntry } from '@shared/schemas'
import { windBackToV38 } from '../../helpers/windBackToV38'
import { downgradeToVersion10 } from '../../helpers/archiveDerivedFiles'

// Known-answer tests for the Exhibit model's tables, migrations and read paths
// (#1147, ADR-0023 / ADR-0024). Four answers are frozen here:
//
//   1. RENUMBER. Every existing Capture gets an `exhibits` row with the same id
//      and a sequential per-Case number, anchored Captures in Manifest order
//      and legacy ones after them in capture order (X41); one `renumber` entry
//      per Case records the assignment, and the chain still verifies with it.
//   2. THUMBNAILS. A thumbnail regenerated from a screenshot the SIGNED chain
//      vouches for is anchored by a `derivation` entry; one whose screenshot is
//      missing or fails verification is recorded and left unanchored (X34).
//   3. INVENTORY. Anchored and pooled rows come back in one list with a
//      discriminator, each carrying whether its bytes are on disk (X16).
//   4. SIGNERS. `manifest:snapshot` reports one fingerprint per signing
//      segment, so an imported Case's two keys are never collapsed into one
//      unspecified signer (X36), and entries nobody signed get no key (#2593).
//
// A failure in 1 or 2 means an Exhibit Number or a Derived File in an existing
// Case would change or lose its anchoring — that is the finding, not the test.

vi.mock('@main/services/tlsCertChain', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@main/services/tlsCertChain')>()
  return { ...actual, fetchCertChain: vi.fn(async () => null) }
})

const MHTML_BODY = 'From: <Saved by Chrome>\nContent-Type: multipart/related\n\nexhibit bytes'
const TOOL_VERSION = '9.9.9-test'

async function screenshotPng(colour: { r: number; g: number; b: number }): Promise<Buffer> {
  return sharp({
    create: { width: 32, height: 24, channels: 3, background: colour }
  })
    .png()
    .toBuffer()
}

// A `width`x`height` screenshot: white, with a dark band across its top third.
async function pagePng(width: number, height: number): Promise<Buffer> {
  const band = await sharp({
    create: {
      width,
      height: Math.floor(height / 3),
      channels: 3,
      background: { r: 20, g: 20, b: 60 }
    }
  })
    .png()
    .toBuffer()
  return sharp({ create: { width, height, channels: 3, background: { r: 255, g: 255, b: 255 } } })
    .composite([{ input: band, top: 0, left: 0 }])
    .png()
    .toBuffer()
}

function manifestLines(caseDir: string): Record<string, unknown>[] {
  return readFileSync(join(caseDir, MANIFEST_FILENAME), 'utf-8')
    .split('\n')
    .filter((line) => line.trim().length > 0)
    .map((line) => JSON.parse(line) as Record<string, unknown>)
}

// Appends one correctly linked, correctly signed line to a case manifest. Used
// to stand in for a writer from a schema this build does not have: reaching the
// verifier-too-old outcome costs the case's signing key, so an entry that is
// merely malformed would report as tampering instead.
function appendSignedLine(caseDir: string, body: Record<string, unknown>): void {
  const lines = manifestLines(caseDir)
  const previous = lines.at(-1)
  const full = {
    ...body,
    index: lines.length,
    prevHash: (previous?.entryHash as string | undefined) ?? ''
  }
  const entryHash = createHash('sha256').update(canonicalStringify(full)).digest('hex')
  appendFileSync(
    join(caseDir, MANIFEST_FILENAME),
    JSON.stringify({ ...full, entryHash, signature: signEntryHash(entryHash) }) + '\n'
  )
}

function spkiFingerprint(pem: string): string {
  return createHash('sha256')
    .update(createPublicKey(pem).export({ type: 'spki', format: 'der' }))
    .digest('hex')
}

// Appends one hash-linked schema-1 line, the form entries took before Birdbrain
// signed them. A `signature` in `body` stays out of the hash, as in verify-core.
function appendUnsignedLine(caseDir: string, body: Record<string, unknown>): void {
  const lines = manifestLines(caseDir)
  const { signature, ...hashed } = body
  const full = {
    ...hashed,
    schemaVersion: 1,
    index: lines.length,
    prevHash: (lines.at(-1)?.entryHash as string | undefined) ?? ''
  }
  const entryHash = createHash('sha256').update(canonicalStringify(full)).digest('hex')
  appendFileSync(
    join(caseDir, MANIFEST_FILENAME),
    JSON.stringify({ ...full, entryHash, signature }) + '\n'
  )
}

// Every ingest in this file goes through one helper so the required
// IngestParams fields stay in one place.
async function ingestInto(
  caseId: string,
  params: { url: string; title: string; timestamp: string; screenshot?: Buffer }
) {
  const lifecycle = createCaptureLifecycle({
    selectorLifecycle: { runActiveSelectorsForCapture: vi.fn() } as unknown as SelectorLifecycle
  })
  const result = await lifecycle.ingest({
    caseId,
    url: params.url,
    title: params.title,
    timestamp: params.timestamp,
    stream: Readable.from([Buffer.from(MHTML_BODY)]) as unknown as ReadableStream<Uint8Array>,
    textContent: 'exhibit text',
    headers: { server: 'nginx' },
    browserVersion: 'Chrome/120',
    userAgent: 'Mozilla/5.0',
    httpStatus: 200,
    operatorId: 'op-1',
    operatorName: 'Test Operator',
    toolVersion: TOOL_VERSION,
    ...(params.screenshot ? { screenshot: params.screenshot } : {})
  })
  if (!result.capture) throw new Error('ingest failed')
  return result.capture
}

// A Capture as a build before X46 left it: its `capture` entry carries no
// Exhibit Number, and its row took the number above the live rows. The
// one-time `renumber` entry is then the only place the chain records it.
function ingestPreX46(caseId: string, caseDir: string, n: number): string {
  const id = `pre-x46-${n}`
  const hash = createHash('sha256').update(`pre-x46 ${n}`).digest('hex')
  const timestamp = `2026-04-05T12:0${n}:00.000Z`
  const url = `https://example.com/pre-x46-${n}`
  const { index } = appendManifestEntry(caseDir, {
    type: 'capture',
    captureId: id,
    caseId,
    url,
    timestamp,
    contentHash: hash,
    sizeBytes: 1,
    operatorId: 'op-1',
    operatorName: 'Test Operator',
    toolVersion: TOOL_VERSION
  })
  insertCapture({ id, caseId, url, title: `Pre-X46 ${n}`, hash, timestamp, manifestIndex: index })
  return id
}

describe('exhibit model', () => {
  let tempDir: string
  let storageRoot: string
  let caseId: string
  let caseDir: string

  beforeEach(async () => {
    tempDir = mkdtempSync(join(tmpdir(), 'birdbrain-exhibits-'))
    storageRoot = join(tempDir, 'captures')
    initStorage(storageRoot)
    await initDatabase(':memory:')
    initSettings(tempDir)
    updateSettings({ operatorName: 'Test Operator' })
    resetInstallationId()
    initInstallationId(tempDir)
    caseId = createCase({ name: 'Exhibits' }).id
    ensureCaseDir(caseId)
    caseDir = join(storageRoot, caseId)
    initManifest(caseDir)
  })

  afterEach(() => {
    closeDatabase()
    resetInstallationId()
    rmSync(tempDir, { recursive: true, force: true })
  })

  describe('schema v34', () => {
    it('creates the three tables, retargets the tag relation and drops the old one', () => {
      const db = getDb()
      const tables = (
        db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as Array<{
          name: string
        }>
      ).map((row) => row.name)
      expect(tables).toEqual(expect.arrayContaining(['exhibits', 'derived_files', 'staging_files']))
      expect(tables).toContain('exhibit_tags')
      expect(tables).not.toContain('capture_tags')
      expect(db.pragma('user_version', { simple: true })).toBe(LATEST_SCHEMA_VERSION)

      const columns = (name: string): string[] =>
        (db.pragma(`table_info(${name})`) as Array<{ name: string }>).map((c) => c.name)
      expect(columns('exhibits')).toEqual([
        'id',
        'case_id',
        'kind',
        'origin',
        'exhibit_number',
        'name',
        'content_hash',
        'path',
        'size_bytes',
        'committed_at',
        'manifest_seq',
        'member_code',
        'author_installation_id'
      ])
      expect(columns('derived_files')).toEqual([
        'id',
        'exhibit_id',
        'derivation',
        'tool_version',
        'content_hash',
        'path',
        'created_at',
        'manifest_seq'
      ])
      expect(columns('staging_files')).toEqual([
        'id',
        'case_id',
        'kind',
        'origin',
        'name',
        'content_hash',
        'path',
        'size_bytes',
        'arrived_at',
        'source_url',
        'source_claims'
      ])
      expect(columns('exhibit_tags')).toEqual([
        'exhibit_id',
        'tag_id',
        'author_installation_id',
        'version',
        'deleted_at',
        'row_signature'
      ])
    })

    it('refuses a second Exhibit with the same number in a case', () => {
      const capture = insertCapture({
        caseId,
        url: 'https://example.com/a',
        title: 'A',
        hash: 'a'.repeat(64),
        timestamp: '2026-04-05T12:00:00.000Z'
      })
      const exhibit = getExhibit(capture.id)!
      expect(() =>
        getDb()
          .prepare(
            `INSERT INTO exhibits (id, case_id, kind, origin, exhibit_number, name,
               content_hash, path, size_bytes, committed_at, manifest_seq)
             VALUES ('other', ?, 'capture', 'extension', ?, 'A', 'x', NULL, NULL, 'now', NULL)`
          )
          .run(caseId, exhibit.exhibitNumber)
      ).toThrow(/UNIQUE/i)
    })

    it('carries every capture_tags row across and keeps tag reads working', () => {
      const capture = insertCapture({
        caseId,
        url: 'https://example.com/tagged',
        title: 'Tagged',
        hash: 'b'.repeat(64),
        timestamp: '2026-04-05T12:00:00.000Z'
      })
      const tag = createTag({ name: 'relevant' })
      addTagToCapture({ captureId: capture.id, tagId: tag.id })

      expect(getTagsForCapture(capture.id).map((t) => t.name)).toEqual(['relevant'])
      // The archive payload keeps its `capture_id` key, the key every
      // .birdbrain since before the rename carries; the author and sync
      // columns joined it at archive schema 9 (#1512).
      // The application was written through the repo, which signs every
      // local write with a fresh version (#1512).
      const [application] = collectCaptureTagsForCase(caseId)
      expect(application).toMatchObject({
        capture_id: capture.id,
        tag_id: tag.id,
        author_installation_id: null,
        deleted_at: null
      })
      expect(application.version).toBeGreaterThan(0)
      expect(typeof application.row_signature).toBe('string')
      expect(collectCaptureTagsForCase(caseId)).toHaveLength(1)
    })
  })

  // The v34 block's SQL is what runs on a real upgrade, so it is exercised
  // against a real pre-v34 schema rather than a hand-written minimal one: the
  // database is migrated forward, then wound back to v33 exactly as v34 found
  // it (so every table a later migration creates is dropped too), then
  // reopened.
  describe('renumber migration (X18, X41)', () => {
    function windBackToV33(dbPath: string): void {
      const raw = new Database(dbPath)
      raw.pragma('foreign_keys = OFF')
      windBackToV38(raw)
      // v36 first (#1510): the roster table and the per-author columns, so
      // the v34 to v36 blocks all run again against a real v33 shape.
      raw.exec('DROP TABLE case_members')
      for (const table of ['notes', 'annotations', 'tags', 'note_tags']) {
        for (const column of ['author_installation_id', 'version', 'deleted_at', 'row_signature']) {
          raw.exec(`ALTER TABLE ${table} DROP COLUMN ${column}`)
        }
      }
      raw.exec('ALTER TABLE cases DROP COLUMN shared_at')
      raw.exec('ALTER TABLE cases DROP COLUMN owner_installation_id')
      raw.exec(`
        CREATE TABLE capture_tags (
          capture_id TEXT NOT NULL,
          tag_id TEXT NOT NULL,
          PRIMARY KEY (capture_id, tag_id),
          FOREIGN KEY (capture_id) REFERENCES captures(id) ON DELETE CASCADE,
          FOREIGN KEY (tag_id) REFERENCES tags(id) ON DELETE CASCADE
        );
        INSERT INTO capture_tags (capture_id, tag_id)
          SELECT exhibit_id, tag_id FROM exhibit_tags;
        DROP TABLE exhibit_tags;
        DROP TABLE derived_files;
        DROP TABLE staging_files;
        DROP TABLE exhibits;
        DROP TABLE personas;
        CREATE INDEX idx_capture_tags_tag_id ON capture_tags(tag_id);
      `)
      raw.pragma('user_version = 33')
      raw.close()
    }

    it('numbers anchored captures by manifest index and legacy ones last', async () => {
      closeDatabase()
      const dbPath = join(tempDir, 'renumber.db')
      await initDatabase(dbPath)
      const numbered = createCase({ name: 'Renumber' }).id

      // Manifest indices deliberately out of insertion order and non-contiguous
      // (the chain holds deletion and timestamp entries too), and one legacy
      // capture with no entry at all.
      const rows = [
        { id: 'cap-second', manifestIndex: 5, timestamp: '2026-01-03T00:00:00.000Z' },
        { id: 'cap-legacy', manifestIndex: undefined, timestamp: '2026-01-01T00:00:00.000Z' },
        { id: 'cap-first', manifestIndex: 2, timestamp: '2026-01-02T00:00:00.000Z' }
      ]
      for (const row of rows) {
        insertCapture({
          id: row.id,
          caseId: numbered,
          url: `https://example.com/${row.id}`,
          title: row.id,
          hash: createHash('sha256').update(row.id).digest('hex'),
          timestamp: row.timestamp,
          manifestIndex: row.manifestIndex
        })
      }
      closeDatabase()

      windBackToV33(dbPath)
      await initDatabase(dbPath)

      const assigned = listExhibits(numbered).map((e) => ({
        id: e.id,
        exhibitNumber: e.exhibitNumber,
        manifestSeq: e.manifestSeq,
        kind: e.kind,
        origin: e.origin
      }))
      expect(assigned).toEqual([
        { id: 'cap-first', exhibitNumber: 1, manifestSeq: 2, kind: 'capture', origin: 'extension' },
        {
          id: 'cap-second',
          exhibitNumber: 2,
          manifestSeq: 5,
          kind: 'capture',
          origin: 'extension'
        },
        {
          id: 'cap-legacy',
          exhibitNumber: 3,
          manifestSeq: null,
          kind: 'capture',
          origin: 'extension'
        }
      ])
      closeDatabase()
      rmSync(dbPath, { force: true })
    })
  })

  describe('backfill', () => {
    it('writes one renumber entry per case and the chain still verifies', async () => {
      const id = ingestPreX46(caseId, caseDir, 1)

      const result = await backfillCase(caseId, { toolVersion: TOOL_VERSION })

      expect(result.renumbered).toBe(true)
      const renumber = manifestLines(caseDir).filter((line) => line.type === 'renumber')
      expect(renumber).toHaveLength(1)
      expect(renumber[0].caseId).toBe(caseId)
      expect(renumber[0].schemaVersion).toBe(3)
      expect(renumber[0].assignments).toEqual([
        { exhibitId: id, exhibitNumber: 1, manifestIndex: 0 }
      ])
      expect(verifyManifestChain(caseDir).valid).toBe(true)
    })

    it('renumbers only the Exhibits whose own entry carries no number (X46)', async () => {
      const legacy = ingestPreX46(caseId, caseDir, 1)
      // Ingested since X46: the number is on its capture entry already.
      const numbered = await ingestInto(caseId, {
        url: 'https://example.com/numbered',
        title: 'Numbered',
        timestamp: '2026-04-05T12:10:00.000Z'
      })
      expect(getExhibit(numbered.id)?.exhibitNumber).toBe(2)

      await backfillCase(caseId, { toolVersion: TOOL_VERSION })

      const [renumber] = manifestLines(caseDir).filter((line) => line.type === 'renumber')
      expect(renumber.assignments).toEqual([
        { exhibitId: legacy, exhibitNumber: 1, manifestIndex: 0 }
      ])
    })

    it('writes no renumber entry when every Exhibit carries its number on its own entry', async () => {
      await ingestInto(caseId, {
        url: 'https://example.com/one',
        title: 'One',
        timestamp: '2026-04-05T12:00:00.000Z'
      })

      const result = await backfillCase(caseId, { toolVersion: TOOL_VERSION })

      expect(result.renumbered).toBe(false)
      expect(manifestLines(caseDir).map((line) => line.type)).toEqual(['capture'])
    })

    it('lists a capture with no manifest entry as unanchored in the renumber entry', async () => {
      insertCapture({
        id: 'legacy-1',
        caseId,
        url: 'https://example.com/legacy',
        title: 'Legacy',
        hash: 'c'.repeat(64),
        timestamp: '2026-01-01T00:00:00.000Z'
      })

      await backfillCase(caseId, { toolVersion: TOOL_VERSION })

      const [renumber] = manifestLines(caseDir).filter((line) => line.type === 'renumber')
      // Present-means-anchored: the key is OMITTED, never null, so the chain
      // states plainly that this number is a citation aid and not an anchoring
      // claim.
      expect(renumber.assignments).toEqual([{ exhibitId: 'legacy-1', exhibitNumber: 1 }])
      expect(getExhibit('legacy-1')?.manifestSeq).toBeNull()
    })

    it('anchors a regenerated thumbnail with a derivation entry', async () => {
      const capture = await ingestInto(caseId, {
        url: 'https://example.com/shot',
        title: 'Shot',
        timestamp: '2026-04-05T12:00:00.000Z',
        screenshot: await screenshotPng({ r: 10, g: 120, b: 200 })
      })

      const result = await backfillCase(caseId, { toolVersion: TOOL_VERSION })
      expect(result.thumbnailsAnchored).toBe(1)
      expect(result.thumbnailsUnanchored).toBe(0)

      const [derived] = listDerivedFilesForCase(caseId)
      expect(derived.exhibitId).toBe(capture.id)
      expect(derived.derivation).toBe(THUMBNAIL_DERIVATION)
      expect(derived.toolVersion).toBe(TOOL_VERSION)
      expect(derived.manifestSeq).not.toBeNull()

      const thumbAbs = defaultCaptureStore.thumbnailPaths(caseId, capture.id).abs
      const onDisk = createHash('sha256').update(readFileSync(thumbAbs)).digest('hex')
      expect(derived.contentHash).toBe(onDisk)

      // The anchored bytes are the ones `renderThumbnail` reproduces from the
      // same parent screenshot: the backfill and `getThumbnail` share one
      // pipeline, so a regenerated thumbnail still hashes to what was signed.
      const parentAbs = defaultCaptureStore.artifactPaths(caseId, capture.id, 'png').abs
      const { bytes: rerendered } = await renderThumbnail(readFileSync(parentAbs))
      expect(createHash('sha256').update(rerendered).digest('hex')).toBe(onDisk)

      const [entry] = manifestLines(caseDir).filter((line) => line.type === 'derivation')
      expect(entry).toMatchObject({
        caseId,
        parentExhibitId: capture.id,
        parentContentHash: capture.hash,
        derivation: THUMBNAIL_DERIVATION,
        derivationToolVersion: TOOL_VERSION,
        outputHash: onDisk,
        outputPath: derived.path,
        schemaVersion: 3
      })
      expect(entry.index).toBe(derived.manifestSeq)
      expect(verifyManifestChain(caseDir).valid).toBe(true)
    })

    it('records how a short and a tall page became their anchored thumbnails (#1319)', async () => {
      // 1280x260 scales short of the box and is padded; 1280x2400 scales past
      // it and is cropped.
      const shapes = { short: { width: 1280, height: 260 }, tall: { width: 1280, height: 2400 } }
      const ids: Record<string, string> = {}
      for (const [name, { width, height }] of Object.entries(shapes)) {
        const capture = await ingestInto(caseId, {
          url: `https://example.com/${name}`,
          title: name,
          timestamp: `2026-04-05T12:0${Object.keys(ids).length}:00.000Z`,
          screenshot: await pagePng(width, height)
        })
        ids[name] = capture.id
      }

      const result = await backfillCase(caseId, { toolVersion: TOOL_VERSION })
      expect(result.thumbnailsAnchored).toBe(2)

      const entries = manifestLines(caseDir).filter((line) => line.type === 'derivation')
      // The recorded geometry is checked against the bytes on disk: the anchored
      // thumbnail's own size, and the parent screenshot scaled to its width.
      const recorded = async (exhibitId: string): Promise<Record<string, unknown>> => {
        const entry = entries.find((line) => line.parentExhibitId === exhibitId)
        if (!entry) throw new Error(`no derivation entry for ${exhibitId}`)
        const thumb = await sharp(
          readFileSync(defaultCaptureStore.thumbnailPaths(caseId, exhibitId).abs)
        ).metadata()
        const parent = readFileSync(defaultCaptureStore.artifactPaths(caseId, exhibitId, 'png').abs)
        const { info: scaled } = await sharp(parent)
          .resize({ width: thumb.width })
          .toBuffer({ resolveWithObject: true })
        const parameters = entry.derivationParameters as Record<string, unknown>
        expect(Object.keys(parameters).sort()).toEqual([
          'jpegQuality',
          'libvipsVersion',
          'outputHeight',
          'outputWidth',
          'padMethod',
          'paddedRows',
          'scaledHeight',
          'scaledWidth',
          'sharpVersion'
        ])
        expect(parameters).toMatchObject({
          scaledWidth: thumb.width,
          scaledHeight: scaled.height,
          outputWidth: thumb.width,
          outputHeight: thumb.height,
          paddedRows: Math.max(0, thumb.height - scaled.height),
          padMethod: 'copy',
          sharpVersion: sharp.versions.sharp,
          libvipsVersion: sharp.versions.vips
        })
        // The app version stays beside the imaging build, not replaced by it.
        expect(entry.derivationToolVersion).toBe(TOOL_VERSION)
        expect(entry.schemaVersion).toBe(3)
        expect(ManifestEntrySchema.safeParse(entry).success).toBe(true)
        return parameters
      }

      const short = await recorded(ids.short)
      const tall = await recorded(ids.tall)
      expect(short.paddedRows).toBeGreaterThan(0)
      expect(tall.paddedRows).toBe(0)
      expect(tall.scaledHeight).toBeGreaterThan(tall.outputHeight as number)
      expect(verifyManifestChain(caseDir).valid).toBe(true)
    })

    it('leaves a thumbnail unanchored when the screenshot no longer verifies', async () => {
      const capture = await ingestInto(caseId, {
        url: 'https://example.com/swapped',
        title: 'Swapped',
        timestamp: '2026-04-05T12:00:00.000Z',
        screenshot: await screenshotPng({ r: 200, g: 30, b: 30 })
      })
      // Swap the screenshot AFTER ingest: hashing what is on disk now and
      // anchoring a thumbnail computed from it would put a swapped file's
      // derivative into the chain under this migration's signature (X34).
      writeFileSync(
        defaultCaptureStore.artifactPaths(caseId, capture.id, 'png').abs,
        await screenshotPng({ r: 30, g: 30, b: 200 })
      )
      const thumb = defaultCaptureStore.thumbnailPaths(caseId, capture.id)
      writeFileSync(thumb.abs, Buffer.from('legacy thumbnail bytes'))

      const result = await backfillCase(caseId, { toolVersion: TOOL_VERSION })

      expect(result.thumbnailsAnchored).toBe(0)
      expect(result.thumbnailsUnanchored).toBe(1)
      const [derived] = listDerivedFilesForCase(caseId)
      expect(derived.manifestSeq).toBeNull()
      expect(derived.contentHash).toBe(
        createHash('sha256').update('legacy thumbnail bytes').digest('hex')
      )
      expect(manifestLines(caseDir).filter((line) => line.type === 'derivation')).toHaveLength(0)
    })

    it('records nothing for a capture with neither a screenshot nor a thumbnail', async () => {
      await ingestInto(caseId, {
        url: 'https://example.com/bare',
        title: 'Bare',
        timestamp: '2026-04-05T12:00:00.000Z'
      })

      const result = await backfillCase(caseId, { toolVersion: TOOL_VERSION })

      expect(result.thumbnailsAnchored).toBe(0)
      expect(result.thumbnailsUnanchored).toBe(0)
      expect(listDerivedFilesForCase(caseId)).toEqual([])
    })

    it('binds the derivation entry to the chain content hash, not the editable mirror', async () => {
      const capture = await ingestInto(caseId, {
        url: 'https://example.com/mirror',
        title: 'Mirror',
        timestamp: '2026-04-05T12:00:00.000Z',
        screenshot: await screenshotPng({ r: 90, g: 40, b: 10 })
      })
      // `exhibits.content_hash` and `captures.hash` are mirrors of the signed
      // capture entry, and `captures` is in the Database Admin hatch's allowed
      // tables. Edit both before the backfill runs: an operator (or anything
      // with write access to the .db) can do exactly this before upgrading.
      const edited = 'de'.repeat(32)
      getDb().prepare('UPDATE exhibits SET content_hash = ? WHERE id = ?').run(edited, capture.id)
      getDb().prepare('UPDATE captures SET hash = ? WHERE id = ?').run(edited, capture.id)

      await backfillCase(caseId, { toolVersion: TOOL_VERSION })

      const [entry] = manifestLines(caseDir).filter((line) => line.type === 'derivation')
      // The signed entry states the parent hash the CHAIN attests, so an edited
      // mirror never gets a signature over a claim no capture entry supports.
      expect(entry.parentContentHash).toBe(capture.hash)
      expect(entry.parentContentHash).not.toBe(edited)
      const chain = verifyManifestChain(caseDir)
      expect(chain.valid).toBe(true)
      expect(chain.captureEntriesByIndex.get(0)?.contentHash).toBe(entry.parentContentHash)
    })

    it('serializes repeated blank-to-set backfills while rendering is held', async () => {
      const capture = await ingestInto(caseId, {
        url: 'https://example.com/overlap',
        title: 'Overlap',
        timestamp: '2026-04-05T12:00:00.000Z',
        screenshot: await screenshotPng({ r: 15, g: 90, b: 15 })
      })
      let release!: () => void
      const held = new Promise<void>((resolve) => {
        release = resolve
      })
      const original = thumbnails.renderThumbnail
      const render = vi.spyOn(thumbnails, 'renderThumbnail').mockImplementation(async (bytes) => {
        await held
        return original(bytes)
      })
      const deps = { toolVersion: TOOL_VERSION, processPendingTimestamps: async () => undefined }
      const first = runHeldSigningWork(deps)
      await vi.waitFor(() => expect(render).toHaveBeenCalledOnce())
      updateSettings({ operatorName: '' })
      updateSettings({ operatorName: 'Second Operator' })
      const second = runHeldSigningWork(deps)
      await new Promise((resolve) => setImmediate(resolve))
      release()
      await Promise.all([first, second])
      render.mockRestore()
      expect(listDerivedFilesForExhibit(capture.id)).toHaveLength(1)
      expect(manifestLines(caseDir).filter((line) => line.type === 'derivation')).toHaveLength(1)
      expect(verifyManifestChain(caseDir).valid).toBe(true)
    })

    it('leaves no thumbnail when its capture is deleted during rendering', async () => {
      const capture = await ingestInto(caseId, {
        url: 'https://example.com/deleted-while-rendering',
        title: 'Deleted',
        timestamp: '2026-04-05T12:00:00.000Z',
        screenshot: await screenshotPng({ r: 15, g: 90, b: 15 })
      })
      let release!: () => void
      const held = new Promise<void>((resolve) => {
        release = resolve
      })
      const original = thumbnails.renderThumbnail
      const render = vi.spyOn(thumbnails, 'renderThumbnail').mockImplementation(async (bytes) => {
        await held
        return original(bytes)
      })
      const pending = backfillCase(caseId, { toolVersion: TOOL_VERSION })
      await vi.waitFor(() => expect(render).toHaveBeenCalledOnce())
      const lifecycle = createCaptureLifecycle({
        selectorLifecycle: { runActiveSelectorsForCapture: vi.fn() } as unknown as SelectorLifecycle
      })
      await lifecycle.delete(capture.id, 'delete during held backfill')
      release()
      await pending
      render.mockRestore()
      expect(existsSync(defaultCaptureStore.thumbnailPaths(caseId, capture.id).abs)).toBe(false)
      expect(listDerivedFilesForExhibit(capture.id)).toEqual([])
      expect(manifestLines(caseDir).filter((line) => line.type === 'derivation')).toEqual([])
      expect(verifyManifestChain(caseDir).valid).toBe(true)
    })

    it('rolls the derivation entry back when its derived-file row cannot be written', async () => {
      await ingestInto(caseId, {
        url: 'https://example.com/rollback',
        title: 'Rollback',
        timestamp: '2026-04-05T12:00:00.000Z',
        screenshot: await screenshotPng({ r: 15, g: 90, b: 15 })
      })
      // Fails the INSERT while leaving the `hasDerivation` SELECT working, so
      // the throw lands between the append and the row exactly as a failed
      // write would.
      getDb().exec(
        `CREATE TRIGGER block_derived_insert BEFORE INSERT ON derived_files
         BEGIN SELECT RAISE(ABORT, 'no row for you'); END`
      )

      await expect(backfillCase(caseId, { toolVersion: TOOL_VERSION })).rejects.toThrow()

      expect(manifestLines(caseDir).filter((line) => line.type === 'derivation')).toHaveLength(0)
      expect(listDerivedFilesForCase(caseId)).toEqual([])
      expect(
        existsSync(defaultCaptureStore.thumbnailPaths(caseId, listExhibits(caseId)[0].id).abs)
      ).toBe(false)
      expect(verifyManifestChain(caseDir).valid).toBe(true)

      getDb().exec('DROP TRIGGER block_derived_insert')
      await backfillCase(caseId, { toolVersion: TOOL_VERSION })
      expect(manifestLines(caseDir).filter((line) => line.type === 'derivation')).toHaveLength(1)
    })

    it('records the row against a derivation entry a previous run already appended', async () => {
      const capture = await ingestInto(caseId, {
        url: 'https://example.com/killed',
        title: 'Killed',
        timestamp: '2026-04-05T12:00:00.000Z',
        screenshot: await screenshotPng({ r: 40, g: 40, b: 160 })
      })
      await backfillCase(caseId, { toolVersion: TOOL_VERSION })
      const [entry] = manifestLines(caseDir).filter((line) => line.type === 'derivation')
      // A kill between the signed append and its database row: the entry is on
      // the chain, the row never landed.
      getDb().prepare('DELETE FROM derived_files WHERE exhibit_id = ?').run(capture.id)

      const result = await backfillCase(caseId, { toolVersion: TOOL_VERSION })

      // One entry, not two. A second signed entry for the same Derived File
      // would leave two timestamps and two hashes for one file.
      expect(manifestLines(caseDir).filter((line) => line.type === 'derivation')).toHaveLength(1)
      expect(result.thumbnailsAnchored).toBe(1)
      const [derived] = listDerivedFilesForCase(caseId)
      expect(derived.manifestSeq).toBe(entry.index)
      expect(derived.contentHash).toBe(entry.outputHash)
    })

    it('leaves the row unanchored when the bytes no longer match the entry already appended', async () => {
      const capture = await ingestInto(caseId, {
        url: 'https://example.com/killed-swapped',
        title: 'Killed and swapped',
        timestamp: '2026-04-05T12:00:00.000Z',
        screenshot: await screenshotPng({ r: 160, g: 40, b: 40 })
      })
      await backfillCase(caseId, { toolVersion: TOOL_VERSION })
      getDb().prepare('DELETE FROM derived_files WHERE exhibit_id = ?').run(capture.id)
      writeFileSync(
        defaultCaptureStore.thumbnailPaths(caseId, capture.id).abs,
        Buffer.from('not the bytes the entry names')
      )

      const result = await backfillCase(caseId, { toolVersion: TOOL_VERSION })

      expect(manifestLines(caseDir).filter((line) => line.type === 'derivation')).toHaveLength(1)
      expect(result.thumbnailsAnchored).toBe(0)
      expect(result.thumbnailsUnanchored).toBe(1)
      expect(listDerivedFilesForCase(caseId)[0].manifestSeq).toBeNull()
    })

    it('appends nothing on a second run', async () => {
      await ingestInto(caseId, {
        url: 'https://example.com/idem',
        title: 'Idempotent',
        timestamp: '2026-04-05T12:00:00.000Z',
        screenshot: await screenshotPng({ r: 5, g: 5, b: 5 })
      })
      await backfillCase(caseId, { toolVersion: TOOL_VERSION })
      const after = manifestLines(caseDir)

      const second = await backfillCase(caseId, { toolVersion: TOOL_VERSION })

      expect(second).toEqual({
        caseId,
        exhibitsCreated: 0,
        renumbered: false,
        thumbnailsAnchored: 0,
        thumbnailsUnanchored: 0
      })
      expect(manifestLines(caseDir)).toEqual(after)
      expect(listDerivedFilesForCase(caseId)).toHaveLength(1)
    })

    // #1814. Exported and imported on this installation while the original is
    // still here, so the import renames the Capture's row. Unless a test says
    // otherwise the source Case is not backfilled first. `downgrade` rewrites
    // the archive as a Birdbrain before #1813 wrote it, carrying no Derived File.
    async function renamedImport(archiveName: string, sourceCaseId = caseId, downgrade = false) {
      const archivePath = join(tempDir, `${archiveName}.birdbrain`)
      await exportCaseArchive(sourceCaseId, archivePath)
      if (downgrade) downgradeToVersion10(archivePath)
      const { newCaseId } = await importCaseArchive(archivePath)
      const [row] = listExhibits(newCaseId).filter((exhibit) => exhibit.kind === 'capture')
      return { newCaseId, newCaseDir: join(storageRoot, newCaseId), row }
    }

    it("signs a renamed import's thumbnail under the id its capture entry carries", async () => {
      const capture = await ingestInto(caseId, {
        url: 'https://example.com/renamed',
        title: 'Renamed',
        timestamp: '2026-04-05T12:00:00.000Z',
        screenshot: await screenshotPng({ r: 70, g: 140, b: 70 })
      })
      const { newCaseId, newCaseDir, row } = await renamedImport('renamed')
      expect(row.id).not.toBe(capture.id)

      const result = await backfillCase(newCaseId, { toolVersion: TOOL_VERSION })

      expect(result.thumbnailsAnchored).toBe(1)
      const [derived] = listDerivedFilesForCase(newCaseId)
      expect(derived.exhibitId).toBe(row.id)
      expect(derived.path).toBe(defaultCaptureStore.thumbnailPaths(newCaseId, row.id).rel)
      const [entry] = manifestLines(newCaseDir).filter((line) => line.type === 'derivation')
      expect(entry).toMatchObject({
        caseId: newCaseId,
        parentExhibitId: capture.id,
        parentContentHash: capture.hash,
        outputHash: derived.contentHash,
        outputPath: derived.path
      })
      expect(entry.index).toBe(derived.manifestSeq)
      expect((await verifyCaseDerivedFiles(newCaseId)).get(row.id)).toEqual([
        expect.objectContaining({ derivedFileId: derived.id, status: 'verified' })
      ])

      const after = manifestLines(newCaseDir)
      const second = await backfillCase(newCaseId, { toolVersion: TOOL_VERSION })
      expect(second.thumbnailsAnchored).toBe(0)
      expect(manifestLines(newCaseDir)).toEqual(after)

      // A kill between the signed append and its row: the next run finds the
      // entry under the signed id and records the row against it.
      getDb().prepare('DELETE FROM derived_files WHERE exhibit_id = ?').run(row.id)
      const third = await backfillCase(newCaseId, { toolVersion: TOOL_VERSION })
      expect(third.thumbnailsAnchored).toBe(1)
      expect(manifestLines(newCaseDir)).toEqual(after)
      expect(listDerivedFilesForCase(newCaseId)[0].manifestSeq).toBe(entry.index)
    })

    // The usual shape: the source existed across a launch, so the import
    // inherits its thumbnail entry under the chain id, naming the source's
    // file. An archive from before #1813 carries no file for it, and that entry
    // must not stand in for the row's own thumbnail, whether or not the list
    // view has already drawn one at the row's path.
    it.each([
      ['no thumbnail on disk', false],
      ['a thumbnail the list view drew', true]
    ])(
      'signs a renamed import of a version-10 archive whose source was backfilled, with %s',
      async (_shape, drawn) => {
        const capture = await ingestInto(caseId, {
          url: 'https://example.com/source-backfilled',
          title: 'Source backfilled',
          timestamp: '2026-04-05T12:00:00.000Z',
          screenshot: await screenshotPng({ r: 40, g: 120, b: 160 })
        })
        await backfillCase(caseId, { toolVersion: TOOL_VERSION })
        const { newCaseId, newCaseDir, row } = await renamedImport(
          'source-backfilled',
          caseId,
          true
        )
        const [inherited] = manifestLines(newCaseDir).filter((line) => line.type === 'derivation')
        expect(inherited.parentExhibitId).toBe(capture.id)
        if (drawn) expect(await getThumbnail(newCaseId, row.id)).not.toBeNull()

        const result = await backfillCase(newCaseId, { toolVersion: TOOL_VERSION })

        expect(result.thumbnailsAnchored).toBe(1)
        const [derived] = listDerivedFilesForCase(newCaseId)
        expect(derived.path).toBe(defaultCaptureStore.thumbnailPaths(newCaseId, row.id).rel)
        const derivations = manifestLines(newCaseDir).filter((line) => line.type === 'derivation')
        expect(derivations).toHaveLength(2)
        expect(derivations[1]).toMatchObject({
          parentExhibitId: capture.id,
          outputHash: derived.contentHash,
          outputPath: derived.path
        })
        expect(derived.manifestSeq).toBe(derivations[1].index)
        expect((await verifyCaseDerivedFiles(newCaseId)).get(row.id)).toEqual([
          expect.objectContaining({ derivedFileId: derived.id, status: 'verified' })
        ])
      }
    )

    // The same source archived by this build (#1813): the archive carries the
    // source's thumbnail, the import restores it with its row under the name
    // its entry signed, and the backfill has nothing left to sign. A thumbnail
    // the list view draws at the row's own path is a preview with no row.
    it.each([
      ['no thumbnail on disk', false],
      ['a thumbnail the list view drew', true]
    ])(
      "restores a renamed import's backfilled source thumbnail, with %s",
      async (_shape, drawn) => {
        const capture = await ingestInto(caseId, {
          url: 'https://example.com/source-backfilled',
          title: 'Source backfilled',
          timestamp: '2026-04-05T12:00:00.000Z',
          screenshot: await screenshotPng({ r: 40, g: 120, b: 160 })
        })
        await backfillCase(caseId, { toolVersion: TOOL_VERSION })
        const { newCaseId, newCaseDir, row } = await renamedImport('source-carried')
        const [inherited] = manifestLines(newCaseDir).filter((line) => line.type === 'derivation')
        const [restored] = listDerivedFilesForCase(newCaseId)
        expect(restored).toMatchObject({
          exhibitId: row.id,
          path: join(newCaseId, `${capture.id}_thumb.jpg`),
          manifestSeq: inherited.index
        })
        if (drawn) expect(await getThumbnail(newCaseId, row.id)).not.toBeNull()
        const before = manifestLines(newCaseDir)

        const result = await backfillCase(newCaseId, { toolVersion: TOOL_VERSION })

        expect(result.thumbnailsAnchored).toBe(0)
        expect(manifestLines(newCaseDir)).toEqual(before)
        expect(before.filter((line) => line.type === 'derivation')).toHaveLength(1)
        expect(listDerivedFilesForCase(newCaseId)).toEqual([restored])
        expect((await verifyCaseDerivedFiles(newCaseId)).get(row.id)).toEqual([
          expect.objectContaining({ derivedFileId: restored.id, status: 'verified' })
        ])
        expect(existsSync(defaultCaptureStore.thumbnailPaths(newCaseId, row.id).abs)).toBe(drawn)
      }
    )

    it('keeps a restored source-named thumbnail out of the orphan report after the source Case is deleted', async () => {
      const capture = await ingestInto(caseId, {
        url: 'https://example.com/orphan-check',
        title: 'Orphan check',
        timestamp: '2026-04-05T12:00:00.000Z',
        screenshot: await screenshotPng({ r: 160, g: 40, b: 120 })
      })
      await backfillCase(caseId, { toolVersion: TOOL_VERSION })
      const { newCaseId } = await renamedImport('orphan-check')
      const restored = join(newCaseId, `${capture.id}_thumb.jpg`)
      getDb().prepare('DELETE FROM cases WHERE id = ?').run(caseId)
      rmSync(caseDir, { recursive: true, force: true })

      const report = findOrphans()
      expect(report.fileOrphans).not.toContain(restored)
      cleanOrphans(report)
      expect(existsSync(join(storageRoot, restored))).toBe(true)
    })

    it('records the row against an entry an earlier build signed under the renamed id', async () => {
      const screenshot = await screenshotPng({ r: 140, g: 70, b: 70 })
      const capture = await ingestInto(caseId, {
        url: 'https://example.com/earlier-build',
        title: 'Earlier build',
        timestamp: '2026-04-05T12:00:00.000Z',
        screenshot
      })
      const { newCaseId, newCaseDir, row } = await renamedImport('earlier-build')
      // What a build before #1814 appended for this row, killed before its row
      // landed: the entry names the row's new id.
      const { bytes, parameters } = await renderThumbnail(screenshot)
      const paths = defaultCaptureStore.thumbnailPaths(newCaseId, row.id)
      writeFileSync(paths.abs, bytes)
      const { index } = appendManifestEntry(newCaseDir, {
        type: 'derivation',
        caseId: newCaseId,
        parentExhibitId: row.id,
        parentContentHash: capture.hash,
        derivation: THUMBNAIL_DERIVATION,
        derivationToolVersion: TOOL_VERSION,
        derivationParameters: parameters,
        outputHash: createHash('sha256').update(bytes).digest('hex'),
        outputPath: paths.rel,
        timestamp: '2026-04-06T12:00:00.000Z',
        operatorId: 'op-1',
        operatorName: 'Test Operator',
        toolVersion: TOOL_VERSION
      })
      const before = manifestLines(newCaseDir)

      const result = await backfillCase(newCaseId, { toolVersion: TOOL_VERSION })

      expect(result.thumbnailsAnchored).toBe(1)
      expect(manifestLines(newCaseDir)).toEqual(before)
      expect(listDerivedFilesForCase(newCaseId)[0].manifestSeq).toBe(index)
    })

    // Renamed at both imports: the second import keeps the first one's id map
    // beside its own, so the entry names the id the capture entry signed (#1017).
    it("signs under the capture entry's id on a Case imported twice (#1017)", async () => {
      const capture = await ingestInto(caseId, {
        url: 'https://example.com/twice',
        title: 'Twice',
        timestamp: '2026-04-05T12:00:00.000Z',
        screenshot: await screenshotPng({ r: 70, g: 70, b: 140 })
      })
      const once = await renamedImport('once')
      const twice = await renamedImport('twice', once.newCaseId)

      const result = await backfillCase(twice.newCaseId, { toolVersion: TOOL_VERSION })

      expect(result.thumbnailsAnchored).toBe(1)
      const [entry] = manifestLines(twice.newCaseDir).filter((line) => line.type === 'derivation')
      expect(twice.row.id).not.toBe(once.row.id)
      expect(entry.parentExhibitId).toBe(capture.id)
    })

    it('does nothing for a case with no captures', async () => {
      const empty = createCase({ name: 'Empty' }).id
      ensureCaseDir(empty)

      const result = await backfillCase(empty, { toolVersion: TOOL_VERSION })

      expect(result.renumbered).toBe(false)
      expect(existsSync(join(storageRoot, empty, MANIFEST_FILENAME))).toBe(false)
    })

    it('fills exhibit rows a capture insert path missed, in manifest order', async () => {
      // Straight into `captures`, past insertCapture: the state the v34
      // migration exists to repair, and the reason the backfill re-checks
      // rather than trusting that it ran.
      //
      // `raw-dup` is shaped like a duplicate (#827) — it carries the source
      // page's earlier timestamp with a LATER manifest index — so insertion
      // order, timestamp order and chain order all disagree. The chain order is
      // the one X18 fixes, and it is what the numbers must follow.
      const insert = getDb().prepare(
        `INSERT INTO captures (id, case_id, url, title, hash, timestamp, created_at, format,
           method, manifest_index)
         VALUES (?, ?, ?, ?, 'aa', ?, '2026-03-01', 'mhtml', 'extension', ?)`
      )
      insert.run('raw-dup', caseId, 'https://example.com/dup', 'Dup', '2026-01-01', 4)
      insert.run('raw-first', caseId, 'https://example.com/first', 'First', '2026-02-01', 1)

      const result = await backfillCase(caseId, { toolVersion: TOOL_VERSION })

      expect(result.exhibitsCreated).toBe(2)
      expect(listExhibits(caseId).map((e) => [e.id, e.exhibitNumber])).toEqual([
        ['raw-first', 1],
        ['raw-dup', 2]
      ])
      expect(getExhibit('raw-first')).toMatchObject({ name: 'First' })
    })

    it('numbers every case and keeps going past one that fails', async () => {
      const archived = createCase({ name: 'Archived' }).id
      ensureCaseDir(archived)
      getDb().prepare('UPDATE cases SET archived = 1 WHERE id = ?').run(archived)
      insertCapture({
        caseId: archived,
        url: 'https://example.com/archived',
        title: 'Archived',
        hash: 'ab'.repeat(32),
        timestamp: '2026-04-05T12:00:00.000Z'
      })
      // No case directory on disk, so appending its renumber entry throws. An
      // archived Case is still evidence and still gets numbered, and one
      // unreadable directory must not stop the app from opening.
      const broken = createCase({ name: 'Broken' }).id
      insertCapture({
        caseId: broken,
        url: 'https://example.com/broken',
        title: 'Broken',
        hash: 'cd'.repeat(32),
        timestamp: '2026-04-05T12:00:00.000Z'
      })
      const logged = vi.spyOn(logger, 'error').mockImplementation(() => 'log-id')

      const results = await runExhibitBackfill({ toolVersion: TOOL_VERSION })

      expect(results.map((r) => r.caseId)).toEqual([caseId, archived])
      expect(results[1].renumbered).toBe(true)
      expect(logged).toHaveBeenCalledWith(
        'exhibits',
        'exhibits.backfill_failed',
        { caseId: expect.anything() },
        expect.anything()
      )
      logged.mockRestore()
    })
  })

  // Known-answer test for the deferred-then-saved sequence (X47, #1332): with no operator
  // name the backfill signs nothing for a Case that needs a `renumber` or a `derivation`
  // entry, the inventory says why those rows have no number, and once a name is saved the
  // same backfill numbers the Case under that name.
  describe('backfill without an operator name (X47)', () => {
    async function seedCaseNeedingBoth(): Promise<{ legacyId: string; shotId: string }> {
      const shot = await ingestInto(caseId, {
        url: 'https://example.com/unnamed-shot',
        title: 'Shot',
        timestamp: '2026-04-05T12:00:00.000Z',
        screenshot: await screenshotPng({ r: 40, g: 90, b: 160 })
      })
      return { legacyId: ingestPreX46(caseId, caseDir, 2), shotId: shot.id }
    }

    for (const blank of ['', '   ']) {
      it(`skips the Case, signs nothing and logs why (${JSON.stringify(blank)})`, async () => {
        await seedCaseNeedingBoth()
        updateSettings({ operatorName: blank })
        const before = readFileSync(join(caseDir, MANIFEST_FILENAME), 'utf-8')
        const warned = vi.spyOn(logger, 'warn').mockImplementation(() => 'log-id')

        const [result] = await runExhibitBackfill({ toolVersion: TOOL_VERSION })

        expect(result).toMatchObject({
          caseId,
          skipped: 'operator_name_required',
          renumbered: false,
          thumbnailsAnchored: 0,
          thumbnailsUnanchored: 0
        })
        expect(readFileSync(join(caseDir, MANIFEST_FILENAME), 'utf-8')).toBe(before)
        expect(listDerivedFilesForCase(caseId)).toEqual([])
        expect(warned).toHaveBeenCalledWith('exhibits', 'exhibits.backfill_deferred', {
          caseId: expect.anything()
        })
        warned.mockRestore()
      })
    }

    it('shows the rows awaiting a number as unnumbered for want of a name, and no others', async () => {
      const { legacyId, shotId } = await seedCaseNeedingBoth()
      updateSettings({ operatorName: '' })
      await backfillCase(caseId, { toolVersion: TOOL_VERSION })

      const reasons = (): Array<[string, string | undefined]> =>
        getCaseInventory(caseId)
          .rows.filter((row): row is InventoryExhibitRow => row.entity === 'exhibit')
          .map((row) => [row.id, row.unnumberedReason])

      // The ingested Capture carries its number on its own entry (X46); only the pre-X46 one
      // waits on the `renumber` entry the backfill could not sign.
      expect(reasons()).toEqual([
        [shotId, undefined],
        [legacyId, 'operator_name_required']
      ])
      updateSettings({ operatorName: 'Saved Operator' })
      expect(reasons()).toEqual([
        [shotId, undefined],
        [legacyId, undefined]
      ])
    })

    it('shows no row unnumbered once the renumber entry is signed, with the name cleared after', async () => {
      await seedCaseNeedingBoth()
      await backfillCase(caseId, { toolVersion: TOOL_VERSION })
      updateSettings({ operatorName: '' })

      const reasons = getCaseInventory(caseId)
        .rows.filter((row): row is InventoryExhibitRow => row.entity === 'exhibit')
        .map((row) => row.unnumberedReason)

      expect(reasons).toEqual([undefined, undefined])
    })

    it('skips and logs a Case whose only unsigned entry is a thumbnail derivation', async () => {
      await ingestInto(caseId, {
        url: 'https://example.com/unnamed-derivation-only',
        title: 'Shot',
        timestamp: '2026-04-05T12:00:00.000Z',
        screenshot: await screenshotPng({ r: 160, g: 90, b: 40 })
      })
      updateSettings({ operatorName: '' })
      const warned = vi.spyOn(logger, 'warn').mockImplementation(() => 'log-id')

      const result = await backfillCase(caseId, { toolVersion: TOOL_VERSION })

      expect(result.skipped).toBe('operator_name_required')
      expect(result.renumbered).toBe(false)
      expect(listDerivedFilesForCase(caseId)).toEqual([])
      expect(warned).toHaveBeenCalledWith('exhibits', 'exhibits.backfill_deferred', {
        caseId: expect.anything()
      })
      warned.mockRestore()
    })

    it('numbers the skipped Case under the name once one is saved', async () => {
      const { legacyId, shotId } = await seedCaseNeedingBoth()
      updateSettings({ operatorName: '' })
      await backfillCase(caseId, { toolVersion: TOOL_VERSION })

      updateSettings({ operatorName: '  Saved Operator  ' })
      const result = await backfillCase(caseId, { toolVersion: TOOL_VERSION })

      expect(result.skipped).toBeUndefined()
      expect(result.renumbered).toBe(true)
      expect(result.thumbnailsAnchored).toBe(1)
      const signed = manifestLines(caseDir).filter(
        (line) => line.type === 'renumber' || line.type === 'derivation'
      )
      expect(signed.map((line) => [line.type, line.operatorName])).toEqual([
        ['renumber', 'Saved Operator'],
        ['derivation', 'Saved Operator']
      ])
      expect(signed[0].assignments).toEqual([
        { exhibitId: legacyId, exhibitNumber: 2, manifestIndex: 1 }
      ])
      expect(signed[1].parentExhibitId).toBe(shotId)
      expect(verifyManifestChain(caseDir).valid).toBe(true)
    })

    it('neither skips nor logs a Case that has nothing left to sign', async () => {
      await seedCaseNeedingBoth()
      await backfillCase(caseId, { toolVersion: TOOL_VERSION })
      updateSettings({ operatorName: '' })
      const warned = vi.spyOn(logger, 'warn').mockImplementation(() => 'log-id')

      const result = await backfillCase(caseId, { toolVersion: TOOL_VERSION })

      expect(result.skipped).toBeUndefined()
      expect(warned).not.toHaveBeenCalled()
      warned.mockRestore()
    })

    // Neither row needs a signature: one re-records against an entry already signed, the
    // other has no parent the chain vouches for. A blank name holds neither back.
    it('still records the thumbnail rows that sign nothing', async () => {
      const killed = await ingestInto(caseId, {
        url: 'https://example.com/unnamed-killed',
        title: 'Killed',
        timestamp: '2026-04-05T12:00:00.000Z',
        screenshot: await screenshotPng({ r: 70, g: 20, b: 120 })
      })
      await backfillCase(caseId, { toolVersion: TOOL_VERSION })
      const [entry] = manifestLines(caseDir).filter((line) => line.type === 'derivation')
      getDb().prepare('DELETE FROM derived_files WHERE exhibit_id = ?').run(killed.id)
      const swapped = await ingestInto(caseId, {
        url: 'https://example.com/unnamed-swapped',
        title: 'Swapped',
        timestamp: '2026-04-05T12:01:00.000Z',
        screenshot: await screenshotPng({ r: 120, g: 70, b: 20 })
      })
      writeFileSync(
        defaultCaptureStore.artifactPaths(caseId, swapped.id, 'png').abs,
        await screenshotPng({ r: 20, g: 120, b: 70 })
      )
      writeFileSync(
        defaultCaptureStore.thumbnailPaths(caseId, swapped.id).abs,
        Buffer.from('legacy thumbnail bytes')
      )
      updateSettings({ operatorName: '' })
      const before = readFileSync(join(caseDir, MANIFEST_FILENAME), 'utf-8')

      const result = await backfillCase(caseId, { toolVersion: TOOL_VERSION })

      expect(result).toMatchObject({ thumbnailsAnchored: 1, thumbnailsUnanchored: 1 })
      expect(result.skipped).toBeUndefined()
      expect(readFileSync(join(caseDir, MANIFEST_FILENAME), 'utf-8')).toBe(before)
      const rows = new Map(listDerivedFilesForCase(caseId).map((row) => [row.exhibitId, row]))
      expect(rows.get(killed.id)?.manifestSeq).toBe(entry.index)
      expect(rows.get(swapped.id)?.manifestSeq).toBeNull()
    })

    // The pass reads each screenshot twice: once to decide whether the Case needs a
    // signature, once to render. One that verifies only on the second read signs nothing.
    it('signs nothing when a screenshot verifies again during a blank-name pass', async () => {
      const parked = await ingestInto(caseId, {
        url: 'https://example.com/unnamed-parked',
        title: 'Parked',
        timestamp: '2026-04-05T12:00:00.000Z',
        screenshot: await screenshotPng({ r: 200, g: 30, b: 30 })
      })
      writeFileSync(
        defaultCaptureStore.artifactPaths(caseId, parked.id, 'png').abs,
        await screenshotPng({ r: 30, g: 30, b: 200 })
      )
      writeFileSync(
        defaultCaptureStore.thumbnailPaths(caseId, parked.id).abs,
        Buffer.from('legacy thumbnail bytes')
      )
      const signedScreenshot = await screenshotPng({ r: 10, g: 200, b: 10 })
      const restored = await ingestInto(caseId, {
        url: 'https://example.com/unnamed-restored',
        title: 'Restored',
        timestamp: '2026-04-05T12:01:00.000Z',
        screenshot: signedScreenshot
      })
      const restoredPng = defaultCaptureStore.artifactPaths(caseId, restored.id, 'png').abs
      writeFileSync(restoredPng, await screenshotPng({ r: 1, g: 2, b: 3 }))
      updateSettings({ operatorName: '' })
      const before = readFileSync(join(caseDir, MANIFEST_FILENAME), 'utf-8')
      const warned = vi.spyOn(logger, 'warn').mockImplementation(() => 'log-id')

      const pass = backfillCase(caseId, { toolVersion: TOOL_VERSION })
      // Microtasks only: the pass makes its blank-name check, finds nothing to sign and parks
      // on the first thumbnail's file read. The signed screenshot then comes back on disk.
      for (let i = 0; i < 5; i += 1) await Promise.resolve()
      writeFileSync(restoredPng, signedScreenshot)
      const result = await pass

      expect(readFileSync(join(caseDir, MANIFEST_FILENAME), 'utf-8')).toBe(before)
      // The unanchored row proves the pass was past its blank-name check when the file changed.
      expect(result).toMatchObject({
        skipped: 'operator_name_required',
        thumbnailsAnchored: 0,
        thumbnailsUnanchored: 1
      })
      expect(
        listDerivedFilesForCase(caseId).map((row) => [row.exhibitId, row.manifestSeq])
      ).toEqual([[parked.id, null]])
      expect(existsSync(defaultCaptureStore.thumbnailPaths(caseId, restored.id).abs)).toBe(false)
      expect(warned).toHaveBeenCalledWith('exhibits', 'exhibits.backfill_deferred', {
        caseId: expect.anything()
      })
      warned.mockRestore()

      updateSettings({ operatorName: 'Saved Operator' })
      const named = await backfillCase(caseId, { toolVersion: TOOL_VERSION })

      expect(named.skipped).toBeUndefined()
      expect(named.thumbnailsAnchored).toBe(1)
      const derivations = manifestLines(caseDir).filter((line) => line.type === 'derivation')
      expect(derivations.map((line) => [line.parentExhibitId, line.operatorName])).toEqual([
        [restored.id, 'Saved Operator']
      ])
      expect(verifyManifestChain(caseDir).valid).toBe(true)
    })
  })

  describe('inventory', () => {
    it('returns anchored and staged rows in one list with on-disk existence', async () => {
      const capture = await ingestInto(caseId, {
        url: 'https://example.com/inventory',
        title: 'Inventory',
        timestamp: '2026-04-05T12:00:00.000Z',
        screenshot: await screenshotPng({ r: 1, g: 2, b: 3 })
      })
      await backfillCase(caseId, { toolVersion: TOOL_VERSION })
      insertStagingFile({
        caseId,
        kind: 'attachment',
        origin: 'manual-upload',
        name: 'statement.pdf',
        contentHash: 'e'.repeat(64),
        path: join(caseId, 'staging', 'statement.pdf'),
        sizeBytes: 12,
        arrivedAt: '2026-04-06T09:00:00.000Z',
        sourceUrl: 'https://example.com/statement.pdf'
      })
      // The missing-file case: the row stays, the existence column tells the
      // truth about it.
      unlinkSync(defaultCaptureStore.resolveAbsolute(capture.mhtmlPath!))

      const { rows } = getCaseInventory(caseId)

      expect(rows.map((row) => `${row.rowType}:${row.entity}`)).toEqual([
        'anchored:exhibit',
        'anchored:derived-file',
        'staged:staged-file'
      ])
      const exhibit = rows[0] as InventoryExhibitRow
      expect(exhibit).toMatchObject({
        id: capture.id,
        kind: 'capture',
        origin: 'extension',
        exhibitNumber: 1,
        name: 'Inventory',
        contentHash: capture.hash,
        anchored: true,
        exists: false
      })
      expect(rows[1]).toMatchObject({
        entity: 'derived-file',
        parentExhibitId: capture.id,
        derivation: THUMBNAIL_DERIVATION,
        anchored: true,
        exists: true
      })
      const staged = rows[2] as InventoryStagedRow
      expect(staged).toMatchObject({
        name: 'statement.pdf',
        kind: 'attachment',
        sourceUrl: 'https://example.com/statement.pdf',
        exists: false
      })
    })

    it('drops the exhibit, its tags and its derived files when the capture goes', async () => {
      const capture = insertCapture({
        caseId,
        url: 'https://example.com/doomed',
        title: 'Doomed',
        hash: 'f'.repeat(64),
        timestamp: '2026-04-05T12:00:00.000Z'
      })
      const tag = createTag({ name: 'gone' })
      addTagToCapture({ captureId: capture.id, tagId: tag.id })

      expect(deleteCapture(capture.id)).toBe(true)

      expect(getExhibit(capture.id)).toBeUndefined()
      expect(getCaseInventory(caseId).rows).toEqual([])
      expect(
        getDb().prepare('SELECT COUNT(*) AS n FROM exhibit_tags').get() as { n: number }
      ).toEqual({ n: 0 })
    })

    it('continues numbering above the highest number the case has used', () => {
      const first = insertCapture({
        caseId,
        url: 'https://example.com/1',
        title: '1',
        hash: '1'.repeat(64),
        timestamp: '2026-04-05T12:00:00.000Z'
      })
      const second = insertCapture({
        caseId,
        url: 'https://example.com/2',
        title: '2',
        hash: '2'.repeat(64),
        timestamp: '2026-04-05T12:01:00.000Z'
      })
      expect(getExhibit(first.id)?.exhibitNumber).toBe(1)
      expect(getExhibit(second.id)?.exhibitNumber).toBe(2)
      expect(nextExhibitNumber(caseId)).toBe(3)
    })
  })

  describe('manifest snapshot', () => {
    it('types the entries, reports the chain verdict and one local signer', async () => {
      // A pre-X46 Capture, so the backfill writes a `renumber` for the
      // snapshot to type beside the `capture`.
      ingestPreX46(caseId, caseDir, 1)
      await backfillCase(caseId, { toolVersion: TOOL_VERSION })

      const snapshot = getManifestSnapshot(caseId)

      expect(snapshot.caseId).toBe(caseId)
      expect(
        snapshot.entries.map((entry) => (entry.parsed ? entry.entry.type : 'unparsed'))
      ).toEqual(['capture', 'renumber'])
      expect(snapshot.chain).toEqual({ valid: true })
      expect(snapshot.head?.index).toBe(1)
      expect(snapshot.signers).toEqual([
        {
          fromIndex: 0,
          toIndex: 1,
          fingerprint: spkiFingerprint(getPublicKeyPem()),
          source: 'local'
        }
      ])
    })

    it('passes the broken-chain verdict through with its position and reason', async () => {
      await ingestInto(caseId, {
        url: 'https://example.com/tamper',
        title: 'Tamper',
        timestamp: '2026-04-05T12:00:00.000Z'
      })
      const path = join(caseDir, MANIFEST_FILENAME)
      writeFileSync(
        path,
        readFileSync(path, 'utf-8').replace('example.com/tamper', 'example.com/edited')
      )

      const snapshot = getManifestSnapshot(caseId)

      expect(snapshot.chain.valid).toBe(false)
      expect(snapshot.chain.brokenAt).toBe(0)
      expect(snapshot.chain.reason).toBe('Entry hash mismatch')
      expect(snapshot.chain.unsupported).toBeUndefined()
    })

    it('names an unparseable line instead of dropping it', () => {
      writeFileSync(join(caseDir, MANIFEST_FILENAME), '{"type":"capture"}\n')

      const snapshot = getManifestSnapshot(caseId)

      expect(snapshot.entries).toEqual([
        { index: 0, parsed: false, reason: 'Entry does not match the manifest schema' }
      ])
      expect(snapshot.chain.valid).toBe(false)
    })

    it('reports a newer-schema entry as verifier-too-old and never as tampering', async () => {
      await ingestInto(caseId, {
        url: 'https://example.com/newer',
        title: 'Newer',
        timestamp: '2026-04-05T12:00:00.000Z'
      })
      appendSignedLine(caseDir, {
        type: 'annotation-burn',
        caseId,
        timestamp: '2026-04-05T12:30:00.000Z',
        operatorId: 'op-1',
        operatorName: 'Test Operator',
        toolVersion: TOOL_VERSION,
        schemaVersion: MANIFEST_SCHEMA_VERSION + 1
      })

      const snapshot = getManifestSnapshot(caseId)

      // The whole point of X25: a chain this build is too old to read is its own
      // outcome, and a caller must never render it as a tamper verdict.
      expect(snapshot.chain.unsupported).toEqual({
        index: 1,
        entryType: 'annotation-burn',
        schemaVersionSeen: MANIFEST_SCHEMA_VERSION + 1,
        supportedSchemaVersion: MANIFEST_SCHEMA_VERSION
      })
      expect(snapshot.chain.brokenAt).toBeUndefined()
      expect(snapshot.chain.reason).toContain('verifier too old')
    })

    it('reports no signer segments for a chain that did not verify', async () => {
      await ingestInto(caseId, {
        url: 'https://example.com/unsigned-signers',
        title: 'Unsigned',
        timestamp: '2026-04-05T12:00:00.000Z'
      })
      const path = join(caseDir, MANIFEST_FILENAME)
      writeFileSync(path, readFileSync(path, 'utf-8').replace('unsigned-signers', 'something-else'))

      const snapshot = getManifestSnapshot(caseId)

      // The keys segments are cut on come out of `import` lines. On a chain
      // that did not verify those are a forger's lines, and attributing custody
      // to them would be taking their word for who signed what.
      expect(snapshot.chain.valid).toBe(false)
      expect(snapshot.signers).toEqual([])
    })

    it('segments a real imported case at its import boundary', async () => {
      await ingestInto(caseId, {
        url: 'https://example.com/exported',
        title: 'Exported',
        timestamp: '2026-04-05T12:00:00.000Z'
      })
      await backfillCase(caseId, { toolVersion: TOOL_VERSION })
      const archivePath = join(tempDir, 'round-trip.birdbrain')
      await exportCaseArchive(caseId, archivePath)
      const { newCaseId } = await importCaseArchive(archivePath)

      const snapshot = getManifestSnapshot(newCaseId)

      // Exercised through a real export/import rather than a hand-built entry,
      // so the wiring from the manifest on disk to the segments is covered.
      // Both fingerprints are this installation's: a same-process round trip
      // signs the source entries and the `import` entry with one key, so this
      // pins the boundaries and the `embedded`/`local` split, not two distinct
      // keys — that answer stays with the synthetic case below.
      expect(snapshot.chain.valid).toBe(true)
      const importIndex = snapshot.entries.findIndex(
        (entry) => entry.parsed && entry.entry.type === 'import'
      )
      expect(importIndex).toBeGreaterThan(0)
      expect(snapshot.signers).toEqual([
        {
          fromIndex: 0,
          toIndex: importIndex - 1,
          fingerprint: spkiFingerprint(getPublicKeyPem()),
          source: 'embedded'
        },
        {
          fromIndex: importIndex,
          toIndex: snapshot.entries.length - 1,
          fingerprint: spkiFingerprint(getPublicKeyPem()),
          source: 'local'
        }
      ])
    })

    it('reports one fingerprint per signing segment for an imported chain', () => {
      // Two hops of custody: entries 0-1 signed by the source key the `import`
      // entry at 2 embeds, entries 2-3 by the local key. Reporting one signer
      // here would describe the first segment with a key that never signed it.
      const sourcePem = generateKeyPairSync('rsa', {
        modulusLength: 2048,
        publicKeyEncoding: { type: 'spki', format: 'pem' },
        privateKeyEncoding: { type: 'pkcs8', format: 'pem' }
      }).publicKey
      const entries: ManifestSnapshotEntry[] = [0, 1, 2, 3].map((index) => ({
        index,
        parsed: false,
        reason: 'placeholder'
      }))
      entries[2] = {
        index: 2,
        parsed: true,
        // Only `type` and `sourcePublicKeyPem` are read; the rest of the entry
        // is irrelevant to segmentation.
        entry: { type: 'import', sourcePublicKeyPem: sourcePem } as unknown as ManifestEntry
      }

      expect(signerSegments(entries, getPublicKeyPem())).toEqual([
        { fromIndex: 0, toIndex: 1, fingerprint: spkiFingerprint(sourcePem), source: 'embedded' },
        {
          fromIndex: 2,
          toIndex: 3,
          fingerprint: spkiFingerprint(getPublicKeyPem()),
          source: 'local'
        }
      ])
    })

    it('gives unsigned entries their own segment on a verified chain (#2593)', async () => {
      const operator = {
        caseId,
        operatorId: 'op-1',
        operatorName: 'Test Operator',
        toolVersion: TOOL_VERSION
      }
      appendUnsignedLine(caseDir, {
        type: 'capture',
        captureId: 'v1-capture',
        url: 'https://example.com/v1',
        timestamp: '2026-04-05T12:00:00.000Z',
        contentHash: 'a'.repeat(64),
        sizeBytes: 1,
        ...operator
      })
      appendUnsignedLine(caseDir, {
        type: 'deletion',
        captureId: 'v1-capture',
        timestamp: '2026-04-05T12:01:00.000Z',
        contentHash: 'a'.repeat(64),
        // verify-core never checks a v1 entry's signature, so carrying one must
        // not earn it a key.
        signature: 'never checked',
        ...operator
      })
      for (const n of [2, 3]) {
        await ingestInto(caseId, {
          url: `https://example.com/signed-${n}`,
          title: `Signed ${n}`,
          timestamp: `2026-04-05T12:0${n}:00.000Z`
        })
      }

      const snapshot = getManifestSnapshot(caseId)

      expect(snapshot.chain).toEqual({ valid: true })
      expect(
        snapshot.entries.map((line) =>
          line.parsed ? [line.entry.type, line.entry.schemaVersion > 1] : 'unparsed'
        )
      ).toEqual([
        ['capture', false],
        ['deletion', false],
        ['capture', true],
        ['capture', true]
      ])
      expect(snapshot.signers).toEqual([
        { fromIndex: 0, toIndex: 1, fingerprint: null, source: 'unsigned' },
        {
          fromIndex: 2,
          toIndex: 3,
          fingerprint: spkiFingerprint(getPublicKeyPem()),
          source: 'local'
        }
      ])
    })

    describe('signerSegments with unsigned entries (#2593)', () => {
      const sourcePem = generateKeyPairSync('rsa', {
        modulusLength: 2048,
        publicKeyEncoding: { type: 'spki', format: 'pem' },
        privateKeyEncoding: { type: 'pkcs8', format: 'pem' }
      }).publicKey

      // Only `type`, `schemaVersion` and `sourcePublicKeyPem` are read.
      function chainOf(...kinds: Array<'v1' | 'signed' | 'import'>): ManifestSnapshotEntry[] {
        return kinds.map((kind, index) => ({
          index,
          parsed: true,
          entry: (kind === 'import'
            ? { type: 'import', schemaVersion: 2, sourcePublicKeyPem: sourcePem }
            : { type: 'capture', schemaVersion: kind === 'v1' ? 1 : 2 }) as unknown as ManifestEntry
        }))
      }
      const unsigned = (fromIndex: number, toIndex: number) => ({
        fromIndex,
        toIndex,
        fingerprint: null,
        source: 'unsigned'
      })
      const embedded = (fromIndex: number, toIndex: number) => ({
        fromIndex,
        toIndex,
        fingerprint: spkiFingerprint(sourcePem),
        source: 'embedded'
      })
      const local = (fromIndex: number, toIndex: number) => ({
        fromIndex,
        toIndex,
        fingerprint: spkiFingerprint(getPublicKeyPem()),
        source: 'local'
      })

      it('gives the import key only the signed entries before its boundary', () => {
        expect(
          signerSegments(
            chainOf('v1', 'v1', 'signed', 'signed', 'import', 'signed'),
            getPublicKeyPem()
          )
        ).toEqual([unsigned(0, 1), embedded(2, 3), local(4, 5)])
      })

      it('reports no embedded segment when every entry before the import is unsigned', () => {
        expect(signerSegments(chainOf('v1', 'v1', 'import', 'signed'), getPublicKeyPem())).toEqual([
          unsigned(0, 1),
          local(2, 3)
        ])
      })

      // verify-core refuses this shape as a downgrade, so no verified chain holds
      // it and only a direct call can cover it.
      it('gives the local key none of the unsigned entries after the import', () => {
        expect(
          signerSegments(chainOf('signed', 'import', 'v1', 'v1', 'signed'), getPublicKeyPem())
        ).toEqual([embedded(0, 0), local(1, 1), unsigned(2, 3), local(4, 4)])
      })

      it('reports one unsigned segment and no key for an all-unsigned chain', () => {
        expect(signerSegments(chainOf('v1', 'v1', 'v1'), getPublicKeyPem())).toEqual([
          unsigned(0, 2)
        ])
      })
    })

    it('reports no signer for an empty manifest and a null fingerprint for an unreadable key', () => {
      expect(signerSegments([], getPublicKeyPem())).toEqual([])
      expect(signerSegments([{ index: 0, parsed: false, reason: 'x' }], 'not a pem')).toEqual([
        { fromIndex: 0, toIndex: 0, fingerprint: null, source: 'local' }
      ])
    })
  })

  describe('exhibits:verify', () => {
    it('returns the same result as captures:verify for the same capture', async () => {
      const capture = await ingestInto(caseId, {
        url: 'https://example.com/verify',
        title: 'Verify',
        timestamp: '2026-04-05T12:00:00.000Z'
      })

      const direct = await verifyCapture(capture.id)
      const viaExhibit = await verifyExhibit(caseId, capture.id)

      expect(viaExhibit.capture).toEqual(direct)
      expect(viaExhibit.status).toBe(direct.status)
      expect(viaExhibit.kind).toBe('capture')
    })

    it("carries a capture's verifier-too-old status through unchanged (X25)", async () => {
      const capture = await ingestInto(caseId, {
        url: 'https://example.com/newer-verify',
        title: 'Newer verify',
        timestamp: '2026-04-05T12:00:00.000Z'
      })
      appendSignedLine(caseDir, {
        type: 'annotation-burn',
        caseId,
        timestamp: '2026-04-05T12:30:00.000Z',
        operatorId: 'op-1',
        operatorName: 'Test Operator',
        toolVersion: TOOL_VERSION,
        schemaVersion: MANIFEST_SCHEMA_VERSION + 1
      })

      const result = await verifyExhibit(caseId, capture.id)

      expect(result.status).toBe('verifier-too-old')
      expect(result.capture?.status).toBe('verifier-too-old')
      expect(result.reason).toContain('verifier too old')
    })

    it('reports an unknown exhibit as missing rather than throwing', async () => {
      expect(await verifyExhibit(caseId, 'no-such-exhibit')).toEqual({
        exhibitId: 'no-such-exhibit',
        caseId,
        kind: 'unknown',
        status: 'missing',
        reason: 'Exhibit not found in this case'
      })
    })

    // Every kind has a verify path since #1148; a row that records no stored
    // file is reported missing, by the row's own claim, before any hashing.
    it('reports a non-capture exhibit with no recorded file as missing', async () => {
      getDb()
        .prepare(
          `INSERT INTO exhibits (id, case_id, kind, origin, exhibit_number, name,
             content_hash, path, size_bytes, committed_at, manifest_seq)
           VALUES ('att-1', ?, 'attachment', 'manual-upload', 1, 'brief.pdf', 'aa', NULL, NULL,
                   '2026-04-05T12:00:00.000Z', NULL)`
        )
        .run(caseId)

      const result = await verifyExhibit(caseId, 'att-1')

      expect(result.status).toBe('missing')
      expect(result.reason).toBe('No stored file recorded for this exhibit')
      expect(result.kind).toBe('attachment')
    })
  })

  describe('repositories', () => {
    it('reads a derived file back by id and by parent', () => {
      const capture = insertCapture({
        caseId,
        url: 'https://example.com/derived',
        title: 'Derived',
        hash: '3'.repeat(64),
        timestamp: '2026-04-05T12:00:00.000Z'
      })
      expect(hasDerivation(capture.id, THUMBNAIL_DERIVATION)).toBe(false)

      const created = insertDerivedFile({
        exhibitId: capture.id,
        derivation: 'text',
        toolVersion: TOOL_VERSION,
        contentHash: '4'.repeat(64),
        path: join(caseId, `${capture.id}.txt`),
        createdAt: '2026-04-05T12:05:00.000Z'
      })

      expect(getDerivedFile(created.id)).toEqual(created)
      expect(listDerivedFilesForExhibit(capture.id)).toEqual([created])
      expect(hasDerivation(capture.id, 'text')).toBe(true)
      // Unanchored by default: a Derived File is only anchored once a
      // `derivation` entry carries it.
      expect(created.manifestSeq).toBeNull()
    })

    it('reads, lists and discards a pooled file', () => {
      const staged = insertStagingFile({
        caseId,
        kind: 'attachment',
        origin: 'manual-upload',
        name: 'pooled.pdf',
        contentHash: '5'.repeat(64),
        path: join(caseId, 'staging', 'pooled.pdf'),
        sizeBytes: 7,
        arrivedAt: '2026-04-06T09:00:00.000Z'
      })

      expect(getStagingFile(staged.id)).toEqual(staged)
      expect(staged.sourceUrl).toBeNull()
      expect(staged.sourceClaims).toBeNull()
      expect(listStagingFiles(caseId)).toEqual([staged])
      // Discard writes nothing to the chain — the pool is outside it (X29).
      expect(deleteStagingFile(staged.id)).toBe(true)
      expect(deleteStagingFile(staged.id)).toBe(false)
      expect(listStagingFiles(caseId)).toEqual([])
      expect(existsSync(join(caseDir, MANIFEST_FILENAME))).toBe(true)
      expect(readFileSync(join(caseDir, MANIFEST_FILENAME), 'utf-8')).toBe('')
    })
  })

  describe('storage layout', () => {
    it('places each kind in its own directory and captures flat', () => {
      const store = createCaptureStore({ getRoot: () => storageRoot })
      expect(store.exhibitPaths(caseId, 'capture', 'a.mhtml').rel).toBe(join(caseId, 'a.mhtml'))
      expect(store.exhibitPaths(caseId, 'attachment', 'a.pdf').rel).toBe(
        join(caseId, 'attachments', 'a.pdf')
      )
      expect(store.exhibitPaths(caseId, 'image', 'a.jpg').rel).toBe(join(caseId, 'images', 'a.jpg'))
      expect(store.exhibitPaths(caseId, 'document', 'a.pdf').rel).toBe(
        join(caseId, 'documents', 'a.pdf')
      )
      expect(store.stagingPaths(caseId, 'a.pdf').rel).toBe(join(caseId, 'staging', 'a.pdf'))
      expect(store.existsRelative(null)).toBe(false)
      expect(store.existsRelative('')).toBe(false)
    })

    it('counts the subdirectories in the case storage size', () => {
      const flat = join(storageRoot, caseId, 'flat.mhtml')
      writeFileSync(flat, Buffer.alloc(10))
      const before = getCaseStorageSize(caseId)

      const pooled = defaultCaptureStore.stagingPaths(caseId, 'pooled.pdf')
      mkdirSync(join(storageRoot, caseId, 'staging'), { recursive: true })
      writeFileSync(pooled.abs, Buffer.alloc(25))

      expect(before).toBe(10)
      expect(getCaseStorageSize(caseId)).toBe(35)
    })

    it('reports a stray pooled file as an orphan and leaves a recorded one alone', () => {
      mkdirSync(join(storageRoot, caseId, 'staging'), { recursive: true })
      const known = defaultCaptureStore.stagingPaths(caseId, 'known.pdf')
      const stray = defaultCaptureStore.stagingPaths(caseId, 'stray.pdf')
      writeFileSync(known.abs, 'known')
      writeFileSync(stray.abs, 'stray')
      insertStagingFile({
        caseId,
        kind: 'attachment',
        origin: 'manual-upload',
        name: 'known.pdf',
        contentHash: 'd'.repeat(64),
        path: known.rel,
        sizeBytes: 5,
        arrivedAt: '2026-04-06T09:00:00.000Z'
      })

      const { fileOrphans } = findOrphans()

      expect(fileOrphans).toContain(stray.rel)
      expect(fileOrphans).not.toContain(known.rel)
    })

    it('drops the exhibit row when orphan cleanup removes its capture', async () => {
      const capture = await ingestInto(caseId, {
        url: 'https://example.com/orphaned',
        title: 'Orphaned',
        timestamp: '2026-04-05T12:00:00.000Z'
      })
      unlinkSync(defaultCaptureStore.artifactPaths(caseId, capture.id, 'mhtml').abs)

      const report = findOrphans()
      expect(report.dbOrphans.map((orphan) => orphan.id)).toContain(capture.id)
      const { dbRecordsRemoved } = cleanOrphans(report)

      // A row left behind would keep a deleted Capture's tags alive and list it
      // in the inventory: `exhibits` hangs off `cases`, so nothing cascades.
      expect(dbRecordsRemoved).toBe(1)
      expect(getCapture(capture.id)).toBeUndefined()
      expect(getExhibit(capture.id)).toBeUndefined()
    })
  })

  it('gives a capture created after the migration an exhibit row at ingest', () => {
    const capture = insertCapture({
      caseId,
      url: 'https://example.com/after',
      title: '',
      hash: '9'.repeat(64),
      timestamp: '2026-04-05T12:00:00.000Z',
      mhtmlPath: join(caseId, 'after.mhtml'),
      sizeBytes: 42,
      manifestIndex: 7,
      method: 'background'
    })

    expect(getExhibit(capture.id)).toMatchObject({
      id: capture.id,
      caseId,
      kind: 'capture',
      origin: 'background',
      // No title, so the URL is the recorded display name — never the storage
      // path (X35).
      name: 'https://example.com/after',
      contentHash: '9'.repeat(64),
      path: join(caseId, 'after.mhtml'),
      sizeBytes: 42,
      manifestSeq: 7
    })
    expect(getCapture(capture.id)?.id).toBe(capture.id)
  })

  describe("another member's rows (#1811)", () => {
    const author = { installationId: 'inst-alice', memberCode: 'AL' }
    const received = {
      url: 'https://example.com/received',
      title: 'Received page',
      hash: '7'.repeat(64),
      timestamp: '2026-04-05T12:00:00.000Z'
    }

    it('refuses an author without an Exhibit Number', () => {
      expect(() => insertCapture({ caseId, ...received, author })).toThrow(/no Exhibit Number/)
      expect(listExhibits(caseId)).toEqual([])
    })

    it('refuses an author whose Member Code the roster rule would refuse', () => {
      expect(() =>
        insertCapture({
          caseId,
          ...received,
          exhibitNumber: 1,
          author: { ...author, memberCode: 'alice' }
        })
      ).toThrow(/invalid Member Code/)
    })

    it("writes the author onto the Exhibit and cites the author's code", () => {
      const capture = insertCapture({
        caseId,
        ...received,
        exhibitNumber: 3,
        author,
        committedAt: received.timestamp
      })
      expect(getExhibit(capture.id)).toMatchObject({
        exhibitNumber: 3,
        memberCode: 'AL',
        authorInstallationId: 'inst-alice',
        committedAt: received.timestamp
      })
      expect(getCapture(capture.id)?.exhibitCitation).toBe('AL-3')
    })

    it("leaves another member's Capture out of the pending timestamp list", () => {
      const own = insertCapture({ caseId, ...received, hash: '8'.repeat(64) })
      const theirs = insertCapture({ caseId, ...received, exhibitNumber: 1, author })
      setCaptureTrustedTime(own.id, 'pending')
      setCaptureTrustedTime(theirs.id, 'pending')
      expect(listPendingTimestampCaptures().map(({ id }) => id)).toEqual([own.id])
    })
  })
})
