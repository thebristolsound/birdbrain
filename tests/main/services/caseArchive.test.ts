import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import fs, {
  copyFileSync,
  mkdtempSync,
  mkdirSync,
  rmSync,
  readFileSync,
  writeFileSync,
  existsSync,
  readdirSync
} from 'fs'
import { syncBuiltinESMExports } from 'module'
import { join } from 'path'
import { tmpdir } from 'os'
import { createHash } from 'crypto'
import { Readable } from 'stream'
import { initDatabase, closeDatabase } from '@main/services/db/core'
import { createCase, deleteCase } from '@main/services/db/caseRepo'
import {
  deleteCapture,
  getCapture,
  insertCapture,
  toggleFavorite,
  listCaptures,
  listFavorites,
  searchCaptures
} from '@main/services/db/captureRepo'
import {
  collectExtractedDataForCase,
  insertExtractedData
} from '@main/services/db/extractedDataRepo'
import { createWaybackRef, listWaybackRefs } from '@main/services/db/waybackRefRepo'
import {
  createTag,
  addTagToCapture,
  addTagToNote,
  listTags,
  getTagsForCapture,
  getTagsForNote
} from '@main/services/db/tagRepo'
import {
  collectSelectorMatchesForCase,
  createSelector,
  finishSelectorRescan,
  getLatestSelectorRescan,
  getSelectorMatchCounts,
  listSelectors,
  matchSelectorAgainstCaptures,
  startSelectorRescan
} from '@main/services/db/selectorRepo'
import { createNote, getNote, listNotes, updateNote } from '@main/services/db/noteRepo'
import { createTodo, listTodos } from '@main/services/db/todoRepo'
import { insertWithheldFlag, listWithheldFlags } from '@main/services/db/exhibitMarkRepo'
import { referencesForNote } from '@main/services/db/noteReferenceRepo'
import { getDb } from '@main/services/db/core'
import { upsertCaseMember } from '@main/services/db/caseMemberRepo'
import { recordDeletedCapture } from '@main/services/db/workingRowRepo'
import { initStorage, ensureCaseDir, getStorageRoot } from '@main/services/storage'
import { defaultCaptureStore } from '@main/services/captureStore'
import {
  initManifest,
  appendManifestEntry,
  readEntries,
  verifyManifestChain
} from '@main/services/manifest'
import { initSettings, updateSettings } from '@main/services/settings'
import { initInstallationId, resetInstallationId } from '@main/services/installationId'
import { getPublicKeyPem, initSigningKey, resetSigningKey } from '@main/services/signingKey'
import { readStoredZip } from '@main/services/zipRead'
import { createStoredZip, storedZipSize } from '@main/services/zip'
import {
  collectCaseData,
  exportCaseArchive,
  inspectCaseArchive,
  inspectEncryptedCaseArchive,
  importCaseArchive,
  CASE_ARCHIVE_SCHEMA_VERSION
} from '@main/services/caseArchive'
import { decryptArchive, encryptArchive } from '@main/services/archiveEncryption'
import { UNDATED_TAG_CREATED_AT } from '@main/services/db/migrations'
import { canonicalStringify } from '@shared/verify'
import type { AnnotationShape } from '@shared/types'
import {
  createCaptureLifecycle,
  ingestMhtmlCapture,
  UnconfirmedExhibitIdError,
  verifyCapture
} from '@main/services/captureLifecycle'
import { createSelectorLifecycle } from '@main/services/selectorLifecycle'
import { deleteRow, findOrphans } from '@main/services/db/dbAdmin'
import { deletePin, getAnnotations, upsertPin } from '@main/services/annotations'
import { ensureCaseFields } from '@main/services/search/fieldIndex'
import { getExhibitSearchBuild } from '@main/services/db/searchFieldRepo'
import { appendFutureEntry } from '../../helpers/futureManifestEntry'
import { insertDerivedFile, listDerivedFilesForCase } from '@main/services/db/derivedFileRepo'
import { verifyCaseDerivedFiles, verifyExhibit } from '@main/services/exhibits'
import { deleteExhibit, getExhibit, listExhibits } from '@main/services/db/exhibitRepo'
import {
  deletePinOf,
  getAnnotationsOf,
  saveAnnotationsOf,
  upsertPinOf
} from '@main/services/annotations'
import { commitStagedFiles, uploadToStaging } from '@main/services/staging'
import {
  downgradeToVersion10,
  downgradeToVersion11,
  rewriteArchive,
  signDerivedFile
} from '../../helpers/archiveDerivedFiles'

const artifactPath = (caseId: string, captureId: string, type: 'mhtml' | 'html' | 'png' | 'txt') =>
  defaultCaptureStore.artifactPaths(caseId, captureId, type).abs

// The real functions, with the calls to decryptArchive counted.
vi.mock('@main/services/archiveEncryption', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@main/services/archiveEncryption')>()
  return { ...actual, decryptArchive: vi.fn(actual.decryptArchive) }
})

// The real functions, unless a test makes storedZipSize answer for a Case too large to build here.
vi.mock('@main/services/zip', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@main/services/zip')>()
  return {
    ...actual,
    createStoredZip: vi.fn(actual.createStoredZip),
    storedZipSize: vi.fn(actual.storedZipSize)
  }
})

// Reads the archive, mutates one entry's bytes, and rewrites the zip WITHOUT
// touching package.json — this is what makes it tampered: the recorded
// artifact hash/packageHash no longer matches the entry's actual bytes.
function tamperZipEntry(archivePath: string, entryName: string): void {
  const entries = readStoredZip(readFileSync(archivePath))
  const buf = entries.get(entryName)
  if (!buf) throw new Error(`Entry not found: ${entryName}`)
  const tampered = Buffer.from(buf)
  tampered[0] = tampered[0] ^ 0xff
  entries.set(entryName, tampered)
  const rebuilt = [...entries.entries()].map(([name, data]) => ({ name, data }))
  writeFileSync(archivePath, createStoredZip(rebuilt))
}

// Reads package.json, applies `mutate`, and rewrites the zip with only that
// entry replaced — used to simulate a header claiming a newer schema version.
function rewritePackageJson(
  archivePath: string,
  mutate: (header: Record<string, unknown>) => Record<string, unknown>
): void {
  const entries = readStoredZip(readFileSync(archivePath))
  const header = JSON.parse(entries.get('package.json')!.toString('utf-8'))
  const mutated = mutate(header)
  entries.set('package.json', Buffer.from(JSON.stringify(mutated, null, 2)))
  const rebuilt = [...entries.entries()].map(([name, data]) => ({ name, data }))
  writeFileSync(archivePath, createStoredZip(rebuilt))
}

// Rewrites data.json's parsed content via `mutate`, then repairs the header so
// verification still passes: updates data.json's artifact hash/size and
// re-derives packageHash. Used to force an import DB failure WITHOUT tripping
// tamper detection — the point of the "cleanup on failure" test.
function rewriteDataJson(
  archivePath: string,
  mutate: (data: Record<string, unknown>) => Record<string, unknown>
): void {
  const entries = readStoredZip(readFileSync(archivePath))
  const data = JSON.parse(entries.get('data.json')!.toString('utf-8'))
  const mutatedBuf = Buffer.from(JSON.stringify(mutate(data), null, 2))
  entries.set('data.json', mutatedBuf)

  const header = JSON.parse(entries.get('package.json')!.toString('utf-8'))
  const newHash = createHash('sha256').update(mutatedBuf).digest('hex')
  header.artifacts = header.artifacts.map((a: { path: string }) =>
    a.path === 'data.json'
      ? { path: 'data.json', sha256: newHash, sizeBytes: mutatedBuf.length }
      : a
  )
  const sorted = [...header.artifacts].sort((a: { path: string }, b: { path: string }) =>
    a.path < b.path ? -1 : a.path > b.path ? 1 : 0
  )
  header.packageHash = createHash('sha256')
    .update(Buffer.from(canonicalStringify(sorted), 'utf-8'))
    .digest('hex')
  entries.set('package.json', Buffer.from(JSON.stringify(header, null, 2)))

  const rebuilt = [...entries.entries()].map(([name, data]) => ({ name, data }))
  writeFileSync(archivePath, createStoredZip(rebuilt))
}

const mentionOfNote = (targetId: string): string =>
  JSON.stringify({
    type: 'doc',
    content: [
      {
        type: 'paragraph',
        content: [{ type: 'mention', attrs: { targetType: 'note', targetId, label: '' } }]
      }
    ]
  })

const pooledFile = async (caseId: string, dir: string): Promise<string[]> => {
  const source = join(dir, 'pooled.txt')
  writeFileSync(source, 'pooled bytes')
  return (await uploadToStaging(caseId, [source])).map(({ id }) => id)
}

const storeCapture = (caseId: string): string => {
  ensureCaseDir(caseId)
  return insertCapture({
    caseId,
    url: 'https://example.com',
    title: 'Page',
    hash: 'a'.repeat(64),
    timestamp: '2026-04-05T12:00:00.000Z'
  }).id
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
      storeCapture(caseId)
      withoutExhibits(caseId)
    }
  ],
  [
    'its only Capture to a deletion',
    async (caseId) => {
      deleteCapture(storeCapture(caseId))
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

describe('caseArchive export', () => {
  let tempDir: string
  let caseId: string
  let mhtmlCaptureId: string

  beforeEach(async () => {
    tempDir = mkdtempSync(join(tmpdir(), 'bb-case-archive-'))
    initStorage(join(tempDir, 'captures'))
    await initDatabase(':memory:')
    resetInstallationId()
    initInstallationId(tempDir)
    resetSigningKey()
    await initSigningKey(tempDir, { confirmUnprotectedKey: () => true })
    initSettings(tempDir)
    updateSettings({ operatorName: 'Test Operator', operatorRole: '', operatorOrganization: '' })

    const c = createCase({ name: 'Archive Test Case', description: 'A case for archive export' })
    caseId = c.id
    ensureCaseDir(caseId)
    const caseDir = join(getStorageRoot(), caseId)
    initManifest(caseDir)

    // Capture 1: mhtml + png + txt, backed by a real manifest capture entry.
    mhtmlCaptureId = 'capture-mhtml-1'
    const mhtmlBuf = Buffer.from('<html>mhtml content</html>')
    const pngBuf = Buffer.from('fake-png-bytes')
    const txtBuf = Buffer.from('extracted text')
    writeFileSync(artifactPath(caseId, mhtmlCaptureId, 'mhtml'), mhtmlBuf)
    writeFileSync(artifactPath(caseId, mhtmlCaptureId, 'png'), pngBuf)
    writeFileSync(artifactPath(caseId, mhtmlCaptureId, 'txt'), txtBuf)
    const contentHash = createHash('sha256').update(mhtmlBuf).digest('hex')
    const { entryHash } = appendManifestEntry(caseDir, {
      type: 'capture',
      captureId: mhtmlCaptureId,
      caseId,
      url: 'https://example.com/mhtml',
      timestamp: '2026-04-05T12:00:00.000Z',
      contentHash,
      sizeBytes: mhtmlBuf.length,
      operatorId: 'op-1',
      operatorName: 'Test Operator',
      toolVersion: '0.1.0'
    })
    insertCapture({
      id: mhtmlCaptureId,
      caseId,
      url: 'https://example.com/mhtml',
      title: 'MHTML Capture',
      hash: contentHash,
      timestamp: '2026-04-05T12:00:00.000Z',
      format: 'mhtml',
      mhtmlPath: `${mhtmlCaptureId}.mhtml`,
      sizeBytes: mhtmlBuf.length,
      manifestIndex: 0,
      entryHash,
      operatorId: 'op-1',
      operatorName: 'Test Operator'
    })

    // Capture 2: legacy html-only capture, no manifest entry.
    const legacyCapture = insertCapture({
      caseId,
      url: 'https://legacy.example.com',
      title: 'Legacy Capture',
      hash: 'y'.repeat(64),
      timestamp: '2026-04-04T12:00:00.000Z'
    })

    createNote({ caseId, captureId: mhtmlCaptureId, title: 'Note 1', body: 'Body text' })

    const tag = createTag({ name: 'important' })
    addTagToCapture({ captureId: mhtmlCaptureId, tagId: tag.id })

    createSelector({ caseId, pattern: 'foo', isRegex: false, label: 'Foo selector' })

    toggleFavorite(mhtmlCaptureId)

    const now = new Date().toISOString()
    getDb()
      .prepare(
        `INSERT INTO annotations (capture_id, schema_version, shapes_json, image_width, image_height, updated_at, updated_by)
         VALUES (?, ?, ?, ?, ?, ?, ?)`
      )
      .run(mhtmlCaptureId, 1, '[]', 100, 100, now, null)
    getDb()
      .prepare(
        `INSERT INTO annotation_pins (id, capture_id, number, body, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?)`
      )
      .run('pin-1', mhtmlCaptureId, 1, 'Pin body', now, now)

    void legacyCapture
  })

  afterEach(() => {
    closeDatabase()
    rmSync(tempDir, { recursive: true, force: true })
  })

  // Pinned as a literal, deliberately, and only here, so a bump is an act
  // rather than drift.
  //
  // 5 since #827: duplicate provenance travels in the archive, and a pre-#827
  // Birdbrain hits both bump arms — its strict manifest schema reports the
  // `method: 'duplicate'` entry as failed verification (a false tamper
  // reading), and an override import silently drops duplicate_of_capture_id.
  // 4 since #391: data.json carries a `noteTags` table, and a pre-v32
  // Birdbrain has no `note_tags` table to import it into — every tag raised
  // from a note would be silently dropped, which is exactly what the
  // constant's doc comment says to bump for. Contrast #400, where the
  // maintainer ruled no bump on 2026-08-19 for two added case columns; that
  // tension was recorded here and is preserved by this comment.
  // 6 since #1148: `exhibits` and `stagingFiles` in data.json, non-Capture
  // Exhibit bytes and `staged` pooled bytes in the zip, which a pre-v34 build
  // has no table or directory for.
  // 8 since Shared Cases (#1511): a pre-8 build would import the exporter's
  // chain alone and drop every other member's.
  // 9 since per-author working-layer keys (#1512): a pre-9 build would drop
  // the author columns, merge two members' same-name tags into one, and fail
  // the import outright on two members' annotation layers on one Capture.
  // 10 since the investigation records (#1909): a pre-10 build would import
  // the Case without its decisions, marks and run records.
  // 11 since Derived Files travel (#1813): a pre-11 build passes the checks
  // and then rejects the nested files/derived/ entry, abandoning the import.
  // 12 since id maps travel (#1017): a pre-12 build drops the carried maps
  // without an error and fails an honest archive on a Derived File only a
  // carried map anchors.
  // 13 since the capture engine's columns and files (#1925): a pre-13 build
  // drops the six columns and leaves a remapped Capture's Transaction Record
  // under the source id.
  // 14 since link Capture provenance (ADR-0040): a pre-14 build drops the three columns.
  // 15 since the Persona columns (#1498): a pre-15 build drops persona_id and persona_label.
  // 16 since selector match provenance (#1069): a pre-16 build drops matched_at and match_origin.
  // 17 since manifest schema 8 (#2378): a pre-17 build reports a schema-8 entry in an imported
  // part of the chain as tampering (#1199, shape 1).
  // 18 since annotations on image Exhibits (#2552): a pre-18 build drops both tables.
  // 19 since a note can mention a file (#1192): a pre-19 build rejects the Mention's type and
  // abandons the import.
  // 20 since whether a Capture's text was read (#2164): a pre-20 build drops text_read.
  it('keeps CASE_ARCHIVE_SCHEMA_VERSION at 20 since text_read travels', () => {
    expect(CASE_ARCHIVE_SCHEMA_VERSION).toBe(20)
  })

  // #2538: the record of a deleted pin travels marked deleted, so its number stays retired.
  it('restores a Case whose pin was deleted with that number still retired', async () => {
    const second = upsertPin({ captureId: mhtmlCaptureId, body: 'Second' })
    expect(second.number).toBe(2)
    deletePin(second.id)
    const path = join(tempDir, 'deleted-pin.birdbrain')
    await exportCaseArchive(caseId, path)
    deleteCase(caseId)

    const { newCaseId } = await importCaseArchive(path)
    const imported = listCaptures(newCaseId).find((c) => c.url === 'https://example.com/mhtml')!
    expect(getAnnotations(imported.id).pins.map((p) => [p.number, p.body])).toEqual([
      [1, 'Pin body']
    ])
    // The Case was never shared, so its deleted pin travels with no note (storage design).
    expect(
      getDb()
        .prepare(
          'SELECT number, body FROM annotation_pins WHERE capture_id = ? AND deleted_at IS NOT NULL'
        )
        .all(imported.id)
    ).toEqual([{ number: 2, body: '' }])
    expect(upsertPin({ captureId: imported.id, body: 'Third' }).number).toBe(3)
  })

  it('exports a .birdbrain archive with header, data, manifest, and files', async () => {
    const out = join(tempDir, 'case.birdbrain')
    await exportCaseArchive(caseId, out)
    const entries = readStoredZip(readFileSync(out))

    const header = JSON.parse(entries.get('package.json')!.toString('utf-8'))
    expect(header.schemaVersion).toBe(CASE_ARCHIVE_SCHEMA_VERSION)
    expect(header.generatedBy).toBe('Birdbrain')
    expect(header.signingPublicKeyPem).toContain('BEGIN PUBLIC KEY')
    expect(header.case).toMatchObject({
      id: caseId,
      name: 'Archive Test Case',
      description: 'A case for archive export'
    })
    expect(header.counts.captures).toBe(2)
    expect(header.counts.notes).toBe(1)
    expect(header.counts.tags).toBe(1)
    expect(header.counts.selectors).toBe(1)

    const data = JSON.parse(entries.get('data.json')!.toString('utf-8'))
    expect(data.case.id).toBe(caseId)
    expect(data.captures).toHaveLength(2)
    expect(data.notes).toHaveLength(1)
    expect(data.tags).toHaveLength(1)
    expect(data.captureTags).toHaveLength(1)
    expect(data.selectors).toHaveLength(1)
    expect(data.captureFavorites).toHaveLength(1)
    expect(data.annotations).toHaveLength(1)
    expect(data.annotationPins).toHaveLength(1)
    expect(data.selectorMatches).toHaveLength(0)
    expect(data.captureAnalyses).toHaveLength(0)
    expect(data.extractedData).toHaveLength(0)
    expect(data.captureArchiveRefs).toHaveLength(0)

    expect(entries.get('manifest.jsonl')).toBeDefined()
    expect(entries.get(`files/${mhtmlCaptureId}.mhtml`)).toBeDefined()
    expect(entries.get(`files/${mhtmlCaptureId}.png`)).toBeDefined()
    expect(entries.get(`files/${mhtmlCaptureId}.txt`)).toBeDefined()

    // every artifact hash in the header is correct
    for (const a of header.artifacts) {
      const buf = entries.get(a.path)!
      expect(createHash('sha256').update(buf).digest('hex')).toBe(a.sha256)
      expect(buf.length).toBe(a.sizeBytes)
    }
    // package.json itself is excluded from the artifact list (same rationale as evidence.json)
    expect(header.artifacts.some((a: { path: string }) => a.path === 'package.json')).toBe(false)

    // live manifest gained a signed archive-export entry and still verifies
    const chain = verifyManifestChain(join(getStorageRoot(), caseId))
    expect(chain.valid).toBe(true)
    const lines = readFileSync(join(getStorageRoot(), caseId, 'manifest.jsonl'), 'utf-8')
      .trim()
      .split('\n')
    const lastEntry = JSON.parse(lines.at(-1)!)
    expect(lastEntry.type).toBe('archive-export')
    expect(lastEntry.caseId).toBe(caseId)
    expect(lastEntry.packageHash).toBe(header.packageHash)
    expect(typeof lastEntry.signature).toBe('string')
  })

  // AI analysis was removed. Rows an older release left in capture_analyses stay
  // in the database but no longer travel; the key is written empty because a
  // release from before the removal iterates it unguarded on import.
  it('writes an empty captureAnalyses table even when analysis rows exist', async () => {
    const now = new Date().toISOString()
    getDb()
      .prepare(
        `INSERT INTO capture_analyses (id, capture_id, case_id, content, model, token_usage, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run('analysis-1', mhtmlCaptureId, caseId, 'stored analysis', 'test/model', '{}', now, now)
    const out = join(tempDir, 'case.birdbrain')
    await exportCaseArchive(caseId, out)
    const entries = readStoredZip(readFileSync(out))
    const data = JSON.parse(entries.get('data.json')!.toString('utf-8'))
    expect(data.captureAnalyses).toEqual([])
    expect(entries.get('data.json')!.toString('utf-8')).not.toContain('stored analysis')
  })

  it('refuses to export without an operator name', async () => {
    updateSettings({ operatorName: '' })
    await expect(exportCaseArchive(caseId, join(tempDir, 'x.birdbrain'))).rejects.toThrow(
      /operator name/i
    )
  })

  it('throws when the case does not exist', async () => {
    await expect(
      exportCaseArchive('does-not-exist', join(tempDir, 'missing.birdbrain'))
    ).rejects.toThrow(/case not found/i)
  })

  it('reports progress through collection, files, and completion', async () => {
    const out = join(tempDir, 'progress.birdbrain')
    const steps: Array<{ step: string; percent: number }> = []
    await exportCaseArchive(caseId, out, (step, percent) => steps.push({ step, percent }))

    expect(steps.length).toBeGreaterThan(0)
    expect(steps.at(-1)).toEqual({ step: 'Complete', percent: 100 })
    const percents = steps.map((s) => s.percent)
    for (let i = 1; i < percents.length; i++) {
      expect(percents[i]).toBeGreaterThanOrEqual(percents[i - 1])
    }
  })

  it.each([
    ['without a passphrase', undefined],
    ['with a passphrase', 'brass anchor']
  ])('refuses a Case over 2 GB before it builds the archive, %s', async (_, passphrase) => {
    const manifestPath = join(getStorageRoot(), caseId, 'manifest.jsonl')
    const before = readFileSync(manifestPath)
    const out = join(tempDir, 'large.birdbrain')
    writeFileSync(out, 'an earlier archive')
    vi.mocked(createStoredZip).mockClear()
    vi.mocked(storedZipSize).mockReturnValueOnce(2 ** 31 - 2 ** 22 + 1)

    await expect(exportCaseArchive(caseId, out, undefined, passphrase)).rejects.toThrow(
      new Error(
        'This Case is too large for a Case Archive, which can hold up to 2 GB. ' +
          'Select the captures you need and export them as an Evidence Package instead.'
      )
    )
    expect(createStoredZip).not.toHaveBeenCalled()
    expect(readFileSync(out, 'utf-8')).toBe('an earlier archive')
    expect(readFileSync(manifestPath).equals(before)).toBe(true)
  })

  it('exports a Case at the size limit, measured with everything the archive holds', async () => {
    const out = join(tempDir, 'at-limit.birdbrain')
    vi.mocked(storedZipSize)
      .mockClear()
      .mockReturnValueOnce(2 ** 31 - 2 ** 22)

    await exportCaseArchive(caseId, out)

    const [[measured]] = vi.mocked(storedZipSize).mock.calls
    expect(storedZipSize(measured)).toBe(readFileSync(out).length)
  })

  it('does not leave a partial archive on disk when the manifest append fails', async () => {
    const out = join(tempDir, 'orphan.birdbrain')
    // Corrupt the manifest file so appendManifestEntry's read of the head throws.
    const caseDir = join(getStorageRoot(), caseId)
    writeFileSync(join(caseDir, 'manifest.jsonl'), 'not valid json\n')

    await expect(exportCaseArchive(caseId, out)).rejects.toThrow()
    expect(existsSync(out)).toBe(false)
  })

  // #2475. createCase writes no Case directory, and neither does a Note.
  it.each([
    ['a new Case', []],
    ['a Case holding only Notes', ['Only a note']]
  ])('exports %s, with one signed entry, and the archive imports', async (_, titles) => {
    const { id } = createCase({ name: 'Nothing on disk' })
    for (const title of titles) createNote({ caseId: id, title, body: 'Body' })
    const caseDir = join(getStorageRoot(), id)
    expect(existsSync(caseDir)).toBe(false)

    const out = join(tempDir, 'nothing-on-disk.birdbrain')
    await exportCaseArchive(id, out)

    const live = readEntries(readFileSync(join(caseDir, 'manifest.jsonl'), 'utf-8'))
    expect(live).toHaveLength(1)
    expect(live[0]).toMatchObject({ type: 'archive-export', index: 0, prevHash: '', caseId: id })
    expect(live[0].signature).toEqual(expect.any(String))
    expect(verifyManifestChain(caseDir).valid).toBe(true)

    expect(inspectCaseArchive(out).verification.overallValid).toBe(true)
    const { newCaseId } = await importCaseArchive(out)
    expect(newCaseId).not.toBe(id)
    expect(listNotes(newCaseId).map(({ title }) => title)).toEqual(titles)
    expect(verifyManifestChain(join(getStorageRoot(), newCaseId)).valid).toBe(true)
  })

  it.each(STORED_IN_A_CASE)('signs no new chain for a Case that lost %s', async (_, store) => {
    const { id } = createCase({ name: 'Lost' })
    await store(id, tempDir)
    const caseDir = join(getStorageRoot(), id)
    expect(existsSync(caseDir)).toBe(true)
    rmSync(caseDir, { recursive: true })
    const out = join(tempDir, 'lost.birdbrain')

    await expect(exportCaseArchive(id, out)).rejects.toThrow('ENOENT')
    expect(existsSync(caseDir)).toBe(false)
    expect(existsSync(out)).toBe(false)
  })

  // A key derivation takes about ten seconds on a busy CI runner, and the first test needs two.
  describe('with a passphrase (#418)', { timeout: 60_000 }, () => {
    const PASSPHRASE = '  brass anchor  tidal maple '
    const manifestPath = (): string => join(getStorageRoot(), caseId, 'manifest.jsonl')

    afterEach(() => {
      vi.useRealTimers()
      vi.restoreAllMocks()
      syncBuiltinESMExports()
    })

    it('encrypts the archive it would have written, and signs the same entry', async () => {
      vi.useFakeTimers({ toFake: ['Date'], now: new Date('2026-04-06T12:00:00.000Z') })
      const before = readFileSync(manifestPath())
      const plain = join(tempDir, 'plain.birdbrain')
      await exportCaseArchive(caseId, plain)
      const signed = readFileSync(manifestPath())

      // The same Case at the same moment, with the first export's entry taken off its chain.
      writeFileSync(manifestPath(), before)
      const locked = join(tempDir, 'locked.birdbrain.age')
      await exportCaseArchive(caseId, locked, undefined, PASSPHRASE)

      const written = readFileSync(locked)
      expect(written.toString('latin1', 0, 22)).toBe('age-encryption.org/v1\n')
      expect((await decryptArchive(written, PASSPHRASE)).equals(readFileSync(plain))).toBe(true)
      expect(readFileSync(manifestPath()).equals(signed)).toBe(true)
    })

    it('hands no unencrypted archive to the disk, and leaves the passphrase nowhere', async () => {
      const writes: Buffer[] = []
      const real = fs.writeFileSync
      vi.spyOn(fs, 'writeFileSync').mockImplementation((file, data, options) => {
        writes.push(Buffer.from(data as Buffer))
        real(file, data, options)
      })
      syncBuiltinESMExports()
      const steps: string[] = []
      const locked = join(tempDir, 'locked.birdbrain.age')
      await exportCaseArchive(caseId, locked, (step) => steps.push(step), PASSPHRASE)

      // The archive is a zip that names package.json, which its encrypted form does not show.
      expect(writes.some((bytes) => bytes.equals(readFileSync(locked)))).toBe(true)
      const onDisk = readdirSync(tempDir, { recursive: true, withFileTypes: true })
        .filter((entry) => entry.isFile())
        .map((entry) => readFileSync(join(entry.parentPath, entry.name)))
      for (const bytes of [...writes, ...onDisk]) {
        expect(bytes.includes('package.json')).toBe(false)
        expect(bytes.includes(PASSPHRASE.trim())).toBe(false)
      }
      expect(getDb().serialize().includes(PASSPHRASE.trim())).toBe(false)
      expect(steps.join()).not.toContain(PASSPHRASE.trim())
    })

    it('refuses an empty passphrase, writing no file and no entry', async () => {
      const before = readFileSync(manifestPath())
      const out = join(tempDir, 'empty.birdbrain.age')
      await expect(exportCaseArchive(caseId, out, undefined, '')).rejects.toThrow(
        'Enter a passphrase to encrypt the Case Archive.'
      )
      expect(existsSync(out)).toBe(false)
      expect(readFileSync(manifestPath()).equals(before)).toBe(true)
    })

    it('leaves no file and no entry when the write fails', async () => {
      const before = readFileSync(manifestPath())
      const out = join(tempDir, 'no-such-folder', 'locked.birdbrain.age')
      await expect(exportCaseArchive(caseId, out, undefined, PASSPHRASE)).rejects.toThrow('ENOENT')
      expect(existsSync(out)).toBe(false)
      expect(readFileSync(manifestPath()).equals(before)).toBe(true)
    })

    it('removes the encrypted file when the manifest append fails', async () => {
      const out = join(tempDir, 'orphan.birdbrain.age')
      writeFileSync(manifestPath(), 'not valid json\n')

      await expect(exportCaseArchive(caseId, out, undefined, PASSPHRASE)).rejects.toThrow()
      expect(existsSync(out)).toBe(false)
    })

    it('writes nothing for a Case deleted while its archive was being encrypted', async () => {
      const out = join(tempDir, 'deleted.birdbrain.age')
      const exporting = exportCaseArchive(caseId, out, undefined, PASSPHRASE)
      // In this same turn: with today's package no other request gets in before the export ends.
      deleteCase(caseId)
      rmSync(join(getStorageRoot(), caseId), { recursive: true })

      await expect(exporting).rejects.toThrow('Case not found')
      expect(existsSync(out)).toBe(false)
      expect(existsSync(join(getStorageRoot(), caseId))).toBe(false)
    })
  })
})

// Replaces the manifest with `mutate`'s output and repairs the header the way
// a genuine export would have written it, so only the chain decides the verdict.
function rewriteManifest(archivePath: string, mutate: (jsonl: string) => string): void {
  const entries = readStoredZip(readFileSync(archivePath))
  const manifest = Buffer.from(mutate(entries.get('manifest.jsonl')!.toString('utf-8')))
  entries.set('manifest.jsonl', manifest)

  const header = JSON.parse(entries.get('package.json')!.toString('utf-8'))
  const sha256 = createHash('sha256').update(manifest).digest('hex')
  header.artifacts = header.artifacts.map((a: { path: string }) =>
    a.path === 'manifest.jsonl' ? { path: a.path, sha256, sizeBytes: manifest.length } : a
  )
  const sorted = [...header.artifacts].sort((a: { path: string }, b: { path: string }) =>
    a.path < b.path ? -1 : a.path > b.path ? 1 : 0
  )
  header.packageHash = createHash('sha256')
    .update(Buffer.from(canonicalStringify(sorted), 'utf-8'))
    .digest('hex')
  entries.set('package.json', Buffer.from(JSON.stringify(header, null, 2)))

  const rebuilt = [...entries.entries()].map(([name, data]) => ({ name, data }))
  writeFileSync(archivePath, createStoredZip(rebuilt))
}

describe('caseArchive inspect', () => {
  let tempDir: string
  let caseId: string
  let mhtmlCaptureId: string
  let archivePath: string

  beforeEach(async () => {
    tempDir = mkdtempSync(join(tmpdir(), 'bb-case-archive-inspect-'))
    initStorage(join(tempDir, 'captures'))
    await initDatabase(':memory:')
    resetInstallationId()
    initInstallationId(tempDir)
    resetSigningKey()
    await initSigningKey(tempDir, { confirmUnprotectedKey: () => true })
    initSettings(tempDir)
    updateSettings({ operatorName: 'Test Operator', operatorRole: '', operatorOrganization: '' })

    const c = createCase({ name: 'Test Case', description: 'A case for archive inspection' })
    caseId = c.id
    ensureCaseDir(caseId)
    const caseDir = join(getStorageRoot(), caseId)
    initManifest(caseDir)

    mhtmlCaptureId = 'capture-mhtml-1'
    const mhtmlBuf = Buffer.from('<html>mhtml content</html>')
    writeFileSync(artifactPath(caseId, mhtmlCaptureId, 'mhtml'), mhtmlBuf)
    const contentHash = createHash('sha256').update(mhtmlBuf).digest('hex')
    const { entryHash } = appendManifestEntry(caseDir, {
      type: 'capture',
      captureId: mhtmlCaptureId,
      caseId,
      url: 'https://example.com/mhtml',
      timestamp: '2026-04-05T12:00:00.000Z',
      contentHash,
      sizeBytes: mhtmlBuf.length,
      operatorId: 'op-1',
      operatorName: 'Test Operator',
      toolVersion: '0.1.0'
    })
    insertCapture({
      id: mhtmlCaptureId,
      caseId,
      url: 'https://example.com/mhtml',
      title: 'MHTML Capture',
      hash: contentHash,
      timestamp: '2026-04-05T12:00:00.000Z',
      format: 'mhtml',
      mhtmlPath: `${mhtmlCaptureId}.mhtml`,
      sizeBytes: mhtmlBuf.length,
      manifestIndex: 0,
      entryHash,
      operatorId: 'op-1',
      operatorName: 'Test Operator'
    })

    const legacyBuf = Buffer.from('<html>legacy content</html>')
    const legacyCaptureId = 'capture-legacy-1'
    writeFileSync(artifactPath(caseId, legacyCaptureId, 'html'), legacyBuf)
    insertCapture({
      id: legacyCaptureId,
      caseId,
      url: 'https://legacy.example.com',
      title: 'Legacy Capture',
      hash: createHash('sha256').update(legacyBuf).digest('hex'),
      timestamp: '2026-04-04T12:00:00.000Z'
    })

    archivePath = join(tempDir, 'case.birdbrain')
    await exportCaseArchive(caseId, archivePath)
  })

  afterEach(() => {
    closeDatabase()
    rmSync(tempDir, { recursive: true, force: true })
  })

  it('inspects a clean archive as valid', () => {
    const report = inspectCaseArchive(archivePath)
    expect(report.verification.overallValid).toBe(true)
    expect(report.verification.chainValid).toBe(true)
    expect(report.verification.artifactFailureCount).toBe(0)
    expect(report.verification.captureHashFailureCount).toBe(0)
    expect(report.caseName).toBe('Test Case')
    expect(report.caseDescription).toBe('A case for archive inspection')
    expect(report.schemaVersion).toBe(CASE_ARCHIVE_SCHEMA_VERSION)
    expect(report.sourceOperatorName).toBe('Test Operator')
    expect(typeof report.sourceInstallationId).toBe('string')
    expect(typeof report.exportedAt).toBe('string')
    expect(typeof report.toolVersion).toBe('string')
    expect(report.archivePath).toBe(archivePath)
    expect(report.counts.captures).toBe(2)
  })

  it('detects a tampered capture file', () => {
    tamperZipEntry(archivePath, `files/${mhtmlCaptureId}.mhtml`)
    const report = inspectCaseArchive(archivePath)
    expect(report.verification.overallValid).toBe(false)
    expect(report.verification.artifactFailureCount).toBeGreaterThan(0)
    expect(report.verification.captureHashFailureCount).toBeGreaterThan(0)
  })

  it('detects a tampered manifest', () => {
    tamperZipEntry(archivePath, 'manifest.jsonl')
    const report = inspectCaseArchive(archivePath)
    expect(report.verification.overallValid).toBe(false)
    expect(report.verification.chainValid).toBe(false)
  })

  // KAT (X25): a signed entry from a newer schema is reported as its own
  // outcome, never as an invalid custody chain.
  it('reports a chain holding a newer-schema entry as verifier too old', () => {
    rewriteManifest(archivePath, (jsonl) => appendFutureEntry(jsonl, caseId))
    const report = inspectCaseArchive(archivePath)
    expect(report.verifierTooOld?.reason).toContain("Entry type 'annotation-burn'")
    expect(report.verifierTooOld?.reason).toContain('verifier too old')
    expect(report.verification.chainValid).toBe(false)
    expect(report.verification.overallValid).toBe(false)
    expect(report.verification.artifactFailureCount).toBe(0)
    expect(report.verification.captureHashFailureCount).toBe(0)
  })

  it('reports an edited entry that also claims a newer schema as a broken chain', () => {
    rewriteManifest(archivePath, (jsonl) => {
      const lines = jsonl.split('\n').filter((l) => l.trim())
      lines[0] = JSON.stringify({
        ...JSON.parse(lines[0]),
        url: 'https://elsewhere.example',
        schemaVersion: 99
      })
      return lines.join('\n') + '\n'
    })
    const report = inspectCaseArchive(archivePath)
    expect(report.verifierTooOld).toBeUndefined()
    expect(report.verification.chainValid).toBe(false)
    expect(report.verification.chainReason).toBe('Entry hash mismatch')
  })

  it('leaves the too-old field off a clean archive', () => {
    expect(inspectCaseArchive(archivePath).verifierTooOld).toBeUndefined()
  })

  it('refuses newer schema versions', () => {
    rewritePackageJson(archivePath, (h) => ({ ...h, schemaVersion: 99 }))
    expect(() => inspectCaseArchive(archivePath)).toThrow(/newer version/i)
  })

  // The gate is the whole point of the #389 bump: a Birdbrain one version
  // behind must refuse a mention-bearing archive with the worded message
  // rather than fail opaquely mid-import on a node type it cannot parse. An
  // off-by-one here (>= vs >) would let exactly that archive through.
  it('refuses an archive exactly one version newer, and accepts its own version', () => {
    rewritePackageJson(archivePath, (h) => ({
      ...h,
      schemaVersion: CASE_ARCHIVE_SCHEMA_VERSION + 1
    }))
    expect(() => inspectCaseArchive(archivePath)).toThrow(/newer version/i)

    rewritePackageJson(archivePath, (h) => ({ ...h, schemaVersion: CASE_ARCHIVE_SCHEMA_VERSION }))
    expect(inspectCaseArchive(archivePath).schemaVersion).toBe(CASE_ARCHIVE_SCHEMA_VERSION)
  })

  it('does not write to disk or mutate the archive file', () => {
    const before = readFileSync(archivePath)
    inspectCaseArchive(archivePath)
    const after = readFileSync(archivePath)
    expect(after.equals(before)).toBe(true)
  })

  it('throws a clean error when package.json is corrupted JSON', () => {
    const entries = readStoredZip(readFileSync(archivePath))
    entries.set('package.json', Buffer.from('{ not valid json'))
    const rebuilt = [...entries.entries()].map(([name, data]) => ({ name, data }))
    writeFileSync(archivePath, createStoredZip(rebuilt))

    expect(() => inspectCaseArchive(archivePath)).toThrow(/Not a valid Birdbrain archive/)
  })

  it('throws a clean error when data.json is missing', () => {
    const entries = readStoredZip(readFileSync(archivePath))
    entries.delete('data.json')
    // remove data.json's declared artifact entry too so this isn't conflated
    // with the "extraneous/missing artifact" check — we want to isolate the
    // "data.json itself is absent" path.
    const header = JSON.parse(entries.get('package.json')!.toString('utf-8'))
    header.artifacts = header.artifacts.filter((a: { path: string }) => a.path !== 'data.json')
    entries.set('package.json', Buffer.from(JSON.stringify(header, null, 2)))
    const rebuilt = [...entries.entries()].map(([name, data]) => ({ name, data }))
    writeFileSync(archivePath, createStoredZip(rebuilt))

    expect(() => inspectCaseArchive(archivePath)).toThrow(/Not a valid Birdbrain archive/)
  })

  it('throws a clean error when data.json is corrupted JSON', () => {
    const entries = readStoredZip(readFileSync(archivePath))
    entries.set('data.json', Buffer.from('{ not valid json'))
    const rebuilt = [...entries.entries()].map(([name, data]) => ({ name, data }))
    writeFileSync(archivePath, createStoredZip(rebuilt))

    expect(() => inspectCaseArchive(archivePath)).toThrow(/Not a valid Birdbrain archive/)
  })

  it('detects a tampered packageHash field', () => {
    rewritePackageJson(archivePath, (h) => ({ ...h, packageHash: 'f'.repeat(64) }))
    const report = inspectCaseArchive(archivePath)
    expect(report.verification.overallValid).toBe(false)
    expect(report.verification.artifactFailureCount).toBeGreaterThan(0)
  })

  it('detects an extraneous undeclared zip entry', () => {
    const entries = readStoredZip(readFileSync(archivePath))
    entries.set('files/extra.bin', Buffer.from('undeclared content'))
    const rebuilt = [...entries.entries()].map(([name, data]) => ({ name, data }))
    writeFileSync(archivePath, createStoredZip(rebuilt))

    const report = inspectCaseArchive(archivePath)
    expect(report.verification.overallValid).toBe(false)
    expect(report.verification.artifactFailureCount).toBeGreaterThan(0)
  })
})

describe('caseArchive import', () => {
  let tempDir: string
  let caseId: string
  let mhtmlCaptureId: string
  let legacyCaptureId: string
  let archivePath: string
  let originalCaptureIds: string[]
  let originalHashes: string[]
  let mentionNoteId: string
  let plainNoteId: string
  const noteOnlyTagName = 'Analyst note'
  const taggedCaptureUrl = 'https://example.com/mhtml'
  // Single FTS5 token (no hyphens — those parse as column filters in MATCH).
  const distinctiveText = 'distinctivetextfromtxtsidecar'

  beforeEach(async () => {
    tempDir = mkdtempSync(join(tmpdir(), 'bb-case-archive-import-'))
    initStorage(join(tempDir, 'captures'))
    await initDatabase(':memory:')
    resetInstallationId()
    initInstallationId(tempDir)
    resetSigningKey()
    await initSigningKey(tempDir, { confirmUnprotectedKey: () => true })
    initSettings(tempDir)
    updateSettings({ operatorName: 'Test Operator', operatorRole: '', operatorOrganization: '' })

    const c = createCase({ name: 'Import Source Case', description: 'Source for import' })
    caseId = c.id
    ensureCaseDir(caseId)
    const caseDir = join(getStorageRoot(), caseId)
    initManifest(caseDir)

    // Capture 1: mhtml + png + txt (with distinctive text), manifest-backed.
    // Modeled as a background recapture superseding the legacy capture, so the
    // round-trip exercises the v23 method/supersedes columns and the FK remap.
    mhtmlCaptureId = 'capture-mhtml-1'
    legacyCaptureId = 'capture-legacy-1'
    const mhtmlBuf = Buffer.from('<html>mhtml content</html>')
    const pngBuf = Buffer.from('fake-png-bytes')
    const txtBuf = Buffer.from(distinctiveText)
    writeFileSync(artifactPath(caseId, mhtmlCaptureId, 'mhtml'), mhtmlBuf)
    writeFileSync(artifactPath(caseId, mhtmlCaptureId, 'png'), pngBuf)
    writeFileSync(artifactPath(caseId, mhtmlCaptureId, 'txt'), txtBuf)
    const contentHash = createHash('sha256').update(mhtmlBuf).digest('hex')
    const { entryHash } = appendManifestEntry(caseDir, {
      type: 'capture',
      captureId: mhtmlCaptureId,
      caseId,
      url: taggedCaptureUrl,
      timestamp: '2026-04-05T12:00:00.000Z',
      contentHash,
      sizeBytes: mhtmlBuf.length,
      operatorId: 'op-1',
      operatorName: 'Test Operator',
      toolVersion: '0.1.0'
    })
    insertCapture({
      id: mhtmlCaptureId,
      caseId,
      url: taggedCaptureUrl,
      title: 'MHTML Capture',
      hash: contentHash,
      timestamp: '2026-04-05T12:00:00.000Z',
      format: 'mhtml',
      mhtmlPath: `${caseId}/${mhtmlCaptureId}.mhtml`,
      sizeBytes: mhtmlBuf.length,
      manifestIndex: 0,
      entryHash,
      operatorId: 'op-1',
      operatorName: 'Test Operator',
      method: 'background',
      supersedesCaptureId: legacyCaptureId
    })

    // Capture 2: legacy html-only capture, no manifest entry.
    const legacyBuf = Buffer.from('<html>legacy content</html>')
    const legacyHash = createHash('sha256').update(legacyBuf).digest('hex')
    writeFileSync(artifactPath(caseId, legacyCaptureId, 'html'), legacyBuf)
    insertCapture({
      id: legacyCaptureId,
      caseId,
      url: 'https://legacy.example.com',
      title: 'Legacy Capture',
      hash: legacyHash,
      timestamp: '2026-04-04T12:00:00.000Z'
    })

    originalCaptureIds = [mhtmlCaptureId, legacyCaptureId]
    originalHashes = [contentHash, legacyHash]

    const plainNote = createNote({
      caseId,
      captureId: mhtmlCaptureId,
      title: 'Note 1',
      body: 'Body text'
    })

    const tag = createTag({ name: 'Evidence', color: '#00ff00' })
    addTagToCapture({ captureId: mhtmlCaptureId, tagId: tag.id })

    const selector = createSelector({
      caseId,
      pattern: 'foo',
      isRegex: false,
      label: 'Foo selector'
    })

    // A note carrying one Mention of each target type (#389). Re-import lands
    // in this same database with the source rows still present, so every
    // remappable id collides and the round-trip below sees the remap rather
    // than a lucky pass-through.
    mentionNoteId = createNote({
      caseId,
      title: 'Mentions',
      bodyDoc: JSON.stringify({
        type: 'doc',
        content: [
          {
            type: 'paragraph',
            content: [
              { type: 'text', text: 'links: ' },
              {
                type: 'mention',
                attrs: { targetType: 'capture', targetId: mhtmlCaptureId, label: 'stale' }
              },
              {
                type: 'mention',
                attrs: { targetType: 'selector', targetId: selector.id, label: '' }
              },
              { type: 'mention', attrs: { targetType: 'tag', targetId: tag.id, label: '' } },
              { type: 'mention', attrs: { targetType: 'note', targetId: plainNote.id, label: '' } }
            ]
          }
        ]
      })
    }).id

    toggleFavorite(mhtmlCaptureId)

    // Note-level tags (#391). `Evidence` also hangs off a capture, so it would
    // reach the archive through capture_tags regardless; the note-only tag is
    // carried by nothing but this note, which is the case that fails if
    // collectTagsForCase ignores the note_tags relation.
    plainNoteId = plainNote.id
    addTagToNote({ noteId: plainNote.id, tagId: tag.id })
    addTagToNote({ noteId: plainNote.id, tagId: createTag({ name: noteOnlyTagName }).id })

    const now = new Date().toISOString()
    getDb()
      .prepare(
        `INSERT INTO annotations (capture_id, schema_version, shapes_json, image_width, image_height, updated_at, updated_by)
         VALUES (?, ?, ?, ?, ?, ?, ?)`
      )
      .run(mhtmlCaptureId, 1, '[]', 100, 100, now, null)
    getDb()
      .prepare(
        `INSERT INTO annotation_pins (id, capture_id, number, body, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?)`
      )
      .run('pin-1', mhtmlCaptureId, 1, 'Pin body', now, now)

    archivePath = join(tempDir, 'case.birdbrain')
    await exportCaseArchive(caseId, archivePath)
  })

  afterEach(() => {
    closeDatabase()
    rmSync(tempDir, { recursive: true, force: true })
  })

  it('round-trips a case: every table, files, and a verifying chain', async () => {
    const { newCaseId } = await importCaseArchive(archivePath)
    expect(newCaseId).not.toBe(caseId)

    const imported = listCaptures(newCaseId)
    expect(imported).toHaveLength(2)
    expect(imported.map((c) => c.hash).sort()).toEqual([...originalHashes].sort())
    // The two notes, and the Note the import writes for the archive's pin (#2540).
    expect(listNotes(newCaseId)).toHaveLength(3)
    expect(listSelectors(newCaseId)).toHaveLength(1)

    // files landed under the new case dir, named by each capture's (possibly
    // remapped) id — the source case is still present here so ids collide.
    const importedMhtml = imported.find((c) => c.url === taggedCaptureUrl)!
    expect(existsSync(join(getStorageRoot(), newCaseId, `${importedMhtml.id}.mhtml`))).toBe(true)

    // v23 provenance survives the round-trip; the supersedes FK is remapped to
    // the imported sibling's (possibly remapped) id, not the source id.
    const importedLegacy = imported.find((c) => c.url === 'https://legacy.example.com')!
    expect(importedMhtml.method).toBe('background')
    expect(importedMhtml.supersedesCaptureId).toBe(importedLegacy.id)

    // chain: source entries + import entry all verify (single instance: same key)
    const chain = verifyManifestChain(join(getStorageRoot(), newCaseId))
    expect(chain.valid).toBe(true)
    const lines = readFileSync(join(getStorageRoot(), newCaseId, 'manifest.jsonl'), 'utf-8')
      .trim()
      .split('\n')
    const last = JSON.parse(lines.at(-1)!)
    expect(last.type).toBe('import')
    expect(last.caseId).toBe(newCaseId)

    // FTS works for imported content (from the staged .txt sidecar)
    expect(searchCaptures(distinctiveText).length).toBeGreaterThan(0)
  })

  // Version 17 changed no archive content, so the version before it imports unchanged.
  // A known answer for the pin notes of #2540: the archive above is what the release before them
  // writes, a pin with its text in its own row and no Note, and the restored pin shows that text.
  it("restores an earlier release's pin with its text", async () => {
    const { newCaseId } = await importCaseArchive(archivePath)

    const restored = listCaptures(newCaseId).find((c) => c.url === taggedCaptureUrl)!
    expect(getAnnotations(restored.id).pins.map((p) => [p.number, p.body])).toEqual([
      [1, 'Pin body']
    ])
  })

  // #2540: a pin and its Note keep one id, so the import looks for a pin's id among Notes too. Here
  // the pin is gone from this database and a Note that outlived it holds its id in another Case.
  it('restores an earlier archive beside a Case that still has a Note under the pin id', async () => {
    getDb().prepare("DELETE FROM annotation_pins WHERE id = 'pin-1'").run()
    const elsewhere = createCase({ name: 'Elsewhere' }).id
    getDb()
      .prepare(
        `INSERT INTO notes (id, case_id, title, body, created_at, updated_at)
         VALUES ('pin-1', ?, '', 'The note that outlived its pin', ?, ?)`
      )
      .run(elsewhere, '2026-11-01T00:00:00.000Z', '2026-11-01T00:00:00.000Z')

    const { newCaseId } = await importCaseArchive(archivePath)

    const restored = listCaptures(newCaseId).find((c) => c.url === taggedCaptureUrl)!
    const [pin] = getAnnotations(restored.id).pins
    expect(pin.id).not.toBe('pin-1')
    expect([pin.body, pin.noteState]).toEqual(['Pin body', 'note'])
    expect(getNote(pin.id)).toMatchObject({ caseId: newCaseId, body: 'Pin body' })
    expect(getNote('pin-1')).toMatchObject({
      caseId: elsewhere,
      body: 'The note that outlived its pin'
    })
  })

  // The drawing names its pin by id (#2578). Left naming the old one on an imported copy, the note
  // and Delete on the copy would act on the pin of the Case it was copied from.
  it('points the drawn pin of a restored Capture at the pin the import renamed', async () => {
    const drawn = { kind: 'pin', id: 'drawn', pinId: 'pin-1', x: 3, y: 4, number: 1 }
    // A pin the archive draws and carries no row for, under the id of a pin held here.
    const elsewhere = insertCapture({
      caseId: createCase({ name: 'Elsewhere' }).id,
      url: 'https://example.com',
      title: 'Page',
      hash: 'a'.repeat(64),
      timestamp: '2026-12-18T00:00:00.000Z'
    })
    const held = upsertPin({ captureId: elsewhere.id, body: 'Held elsewhere' })
    const orphan = { kind: 'pin', id: 'orphan', pinId: held.id, x: 5, y: 6, number: 2 }
    rewriteDataJson(archivePath, (data) => ({
      ...data,
      annotations: (data.annotations as Record<string, unknown>[]).map((row) => ({
        ...row,
        shapes_json: JSON.stringify([drawn, orphan])
      }))
    }))

    const { newCaseId } = await importCaseArchive(archivePath)

    const restored = listCaptures(newCaseId).find((c) => c.url === taggedCaptureUrl)!
    const copy = getAnnotations(restored.id)
    expect(copy.pins).toHaveLength(1)
    expect(copy.pins[0].id).not.toBe('pin-1')
    expect(copy.annotations?.shapes).toEqual([
      { ...drawn, pinId: copy.pins[0].id },
      { ...orphan, pinId: expect.any(String) }
    ])
    const { pinId } = copy.annotations!.shapes[1] as typeof orphan
    expect(pinId).not.toBe(held.id)
    upsertPin({ captureId: restored.id, id: pinId, body: 'On the copy' })
    expect(getAnnotations(elsewhere.id).pins).toEqual([held])
  })

  // The column travels as 0 or 1. Any other value makes no claim this build can read, so the
  // import writes NULL for it, unknown, as it does for an archive with no such column (#2164).
  it.each([
    { held: 0, imported: 0 },
    { held: 1, imported: 1 },
    { held: null, imported: null },
    { held: 2, imported: null },
    { held: -1, imported: null },
    { held: '1', imported: null },
    { held: true, imported: null },
    { held: undefined, imported: null }
  ])('imports text_read $held as $imported', async ({ held, imported }) => {
    rewriteDataJson(archivePath, (data) => ({
      ...data,
      captures: (data.captures as Record<string, unknown>[]).map((row) => {
        expect(row).toHaveProperty('text_read')
        return { ...row, text_read: held }
      })
    }))

    const { newCaseId, report } = await importCaseArchive(archivePath)

    expect(report.verification.overallValid).toBe(true)
    const stored = getDb()
      .prepare('SELECT text_read FROM captures WHERE case_id = ?')
      .pluck()
      .all(newCaseId)
    expect(stored).toEqual([imported, imported])
  })

  it('imports a version-18 archive, whose Captures have no text_read, as unknown', async () => {
    rewriteDataJson(archivePath, (data) => ({
      ...data,
      captures: (data.captures as Record<string, unknown>[]).map((row) => {
        const rest = { ...row }
        delete rest.text_read
        return rest
      })
    }))
    rewritePackageJson(archivePath, (header) => ({ ...header, schemaVersion: 18 }))

    const { newCaseId, report } = await importCaseArchive(archivePath)

    expect(report.schemaVersion).toBe(18)
    expect(report.verification.overallValid).toBe(true)
    const captures = listCaptures(newCaseId)
    expect(captures.map((c) => c.hash).sort()).toEqual([...originalHashes].sort())
    expect(captures.map((c) => c.textRead)).toEqual([undefined, undefined])
    expect(verifyManifestChain(join(getStorageRoot(), newCaseId)).valid).toBe(true)
  })

  it('imports a version-16 archive as it did before the bump to 17', async () => {
    rewritePackageJson(archivePath, (header) => ({ ...header, schemaVersion: 16 }))

    const { newCaseId, report } = await importCaseArchive(archivePath)

    expect(report.schemaVersion).toBe(16)
    expect(report.verification.overallValid).toBe(true)
    expect(
      listCaptures(newCaseId)
        .map((c) => c.hash)
        .sort()
    ).toEqual([...originalHashes].sort())
    expect(verifyManifestChain(join(getStorageRoot(), newCaseId)).valid).toBe(true)
  })

  // An archive written at 17 carries no table of annotations on image Exhibits (#2552). It
  // still restores, with the annotation layer and pin of its Capture.
  it('restores a version-17 archive with its annotation layer and pin', async () => {
    rewriteDataJson(archivePath, (data) => {
      const rest = { ...data }
      delete rest.exhibitAnnotations
      delete rest.exhibitAnnotationPins
      return rest
    })
    rewritePackageJson(archivePath, (header) => ({ ...header, schemaVersion: 17 }))

    const { newCaseId, report } = await importCaseArchive(archivePath)

    expect(report.schemaVersion).toBe(17)
    expect(report.verification.overallValid).toBe(true)
    const [captureId] = listCaptures(newCaseId)
      .filter((c) => c.hash === originalHashes[0])
      .map((c) => c.id)
    const layers = getDb()
      .prepare('SELECT shapes_json, image_width FROM annotations WHERE capture_id = ?')
      .all(captureId)
    const pins = getDb()
      .prepare('SELECT number, body FROM annotation_pins WHERE capture_id = ?')
      .all(captureId)
    expect(layers).toEqual([{ shapes_json: '[]', image_width: 100 }])
    expect(pins).toEqual([{ number: 1, body: 'Pin body' }])
    expect(verifyManifestChain(join(getStorageRoot(), newCaseId)).valid).toBe(true)
  })

  // The record stays on this computer (#1136): an archive holds no key or value for it.
  it('carries nothing about a rescan the Operator started', async () => {
    const [selector] = listSelectors(caseId)
    const before = collectCaseData(caseId)
    startSelectorRescan('rescan-pass-id', selector)
    finishSelectorRescan('rescan-pass-id', {
      capturesChecked: 2,
      capturesSkipped: 0,
      newMatches: 0
    })
    expect(getLatestSelectorRescan(selector.id)?.finished).not.toBeNull()

    expect(collectCaseData(caseId)).toEqual(before)
    const path = join(tempDir, 'rescanned.birdbrain')
    await exportCaseArchive(caseId, path)
    for (const [name, bytes] of readStoredZip(readFileSync(path))) {
      expect(bytes.toString('utf-8'), name).not.toMatch(/rescan/i)
    }

    const { newCaseId } = await importCaseArchive(path)
    expect(getLatestSelectorRescan(listSelectors(newCaseId)[0].id)).toBeNull()
  })

  // To-do items stay on this computer (#41): an archive holds no key or value for one.
  it('carries nothing about a to-do item', async () => {
    const before = collectCaseData(caseId)
    createTodo({ caseId, text: 'Ask the harbour master' })
    expect(collectCaseData(caseId)).toEqual(before)

    const path = join(tempDir, 'with-todo.birdbrain')
    await exportCaseArchive(caseId, path)
    const files = readStoredZip(readFileSync(path))
    expect(files.size).toBeGreaterThan(0)
    for (const [name, bytes] of files) {
      expect(bytes.toString('utf-8'), name).not.toMatch(/todo|harbour master/i)
    }

    const { newCaseId } = await importCaseArchive(path)
    expect(listTodos(newCaseId)).toEqual([])
    expect(listTodos(caseId)).toHaveLength(1)
  })

  // #1069. Back-dated, so a match the import stamped with its own time would show.
  describe('selector match provenance', () => {
    const FOUND_AT = '2026-04-06T09:30:00.000Z'
    let withMatch: string

    beforeEach(async () => {
      const [{ id: selectorId }] = listSelectors(caseId)
      matchSelectorAgainstCaptures(
        selectorId,
        [{ captureId: mhtmlCaptureId, text: 'foo' }],
        'rescan'
      )
      getDb().prepare('UPDATE selector_matches SET matched_at = ?').run(FOUND_AT)
      withMatch = join(tempDir, 'with-match.birdbrain')
      await exportCaseArchive(caseId, withMatch)
    })

    const archivedMatches = (path: string): Array<Record<string, unknown>> =>
      JSON.parse(readStoredZip(readFileSync(path)).get('data.json')!.toString('utf-8'))
        .selectorMatches

    it('carries when and how each match was found, and the import keeps both', async () => {
      expect(archivedMatches(withMatch)).toEqual([
        {
          selector_id: listSelectors(caseId)[0].id,
          capture_id: mhtmlCaptureId,
          matched_at: FOUND_AT,
          match_origin: 'rescan'
        }
      ])

      const { newCaseId } = await importCaseArchive(withMatch)

      expect(collectSelectorMatchesForCase(newCaseId)).toEqual([
        {
          selector_id: listSelectors(newCaseId)[0].id,
          capture_id: listCaptures(newCaseId).find((c) => c.url === taggedCaptureUrl)!.id,
          matched_at: FOUND_AT,
          match_origin: 'rescan'
        }
      ])
    })

    it('imports a version-15 archive, which records neither, with both null', async () => {
      rewriteArchive(withMatch, (entries, header) => {
        const data = JSON.parse(entries.get('data.json')!.toString('utf-8'))
        data.selectorMatches = data.selectorMatches.map(
          ({ selector_id, capture_id }: Record<string, unknown>) => ({ selector_id, capture_id })
        )
        entries.set('data.json', Buffer.from(JSON.stringify(data, null, 2)))
        header.schemaVersion = 15
      })

      const { newCaseId, report } = await importCaseArchive(withMatch)

      expect(report.schemaVersion).toBe(15)
      expect(collectSelectorMatchesForCase(newCaseId)).toEqual([
        expect.objectContaining({ matched_at: null, match_origin: null })
      ])
    })
  })

  // Case search field records are a cache outside the archive (ADR-0044): the export
  // leaves them out, and the imported Case builds its own from the imported files.
  it('leaves the search field records out of the archive, and the import builds them again', async () => {
    writeFileSync(
      artifactPath(caseId, legacyCaptureId, 'txt'),
      'From: Odile Marsh <odile@marsh-post.example.org>\nMessage-ID: <z9@marsh>\n'
    )
    expect(await ensureCaseFields(caseId)).toEqual({ indexed: 2, noSource: 0, failed: 0 })
    const withFields = join(tempDir, 'with-fields.birdbrain')
    await exportCaseArchive(caseId, withFields)

    const data = readStoredZip(readFileSync(withFields)).get('data.json')!.toString('utf-8')
    expect(data).not.toMatch(/exhibit_search|header\.from|header\.message-id|text\.address/)

    const { newCaseId } = await importCaseArchive(withFields)
    const imported = listCaptures(newCaseId)
    expect(imported.map((c) => getExhibitSearchBuild(c.id))).toEqual([undefined, undefined])

    expect(await ensureCaseFields(newCaseId)).toEqual({ indexed: 2, noSource: 0, failed: 0 })
    const legacy = imported.find((c) => c.url === 'https://legacy.example.com')!
    expect(getExhibitSearchBuild(legacy.id)).toMatchObject({
      caseId: newCaseId,
      contentHash: legacy.hash,
      outcome: 'built'
    })
    expect(
      getDb()
        .prepare('SELECT field, norm FROM exhibit_search_fields WHERE exhibit_id = ? ORDER BY id')
        .all(legacy.id)
    ).toEqual([
      { field: 'header.from', norm: 'odile@marsh-post.example.org' },
      { field: 'header.message-id', norm: '<z9@marsh>' },
      { field: 'text.address', norm: 'odile@marsh-post.example.org' }
    ])
  })

  it('keeps original ids when free (source rows absent)', async () => {
    // Simulate importing into a clean instance: drop the source case so ids are
    // free. The cascade (captures → capture_texts → trigger) cleans the index.
    // Through deleteCase rather than a raw DELETE: since v41 (#1877) nothing
    // cascades from cases to annotations, pins or tag applications, and
    // deleteCase removes them as every app path does.
    deleteCase(caseId)

    const { newCaseId } = await importCaseArchive(archivePath)
    const imported = listCaptures(newCaseId)
    expect(imported.map((c) => c.id).sort()).toEqual([...originalCaptureIds].sort())
    // tag still attached to the mhtml capture
    expect(getTagsForCapture(mhtmlCaptureId)).toHaveLength(1)
  })

  it('imports an annotation layer holding a kind it does not know as it is (#2529)', async () => {
    const stored = '[{"kind":"text","id":"t", "text":"Aa"}]'
    getDb().prepare('UPDATE annotations SET shapes_json = ?').run(stored)
    const path = join(tempDir, 'unknown-kind.birdbrain')
    await exportCaseArchive(caseId, path)
    closeDatabase()
    await initDatabase(':memory:')
    await importCaseArchive(path)
    expect(getDb().prepare('SELECT shapes_json FROM annotations').pluck().all()).toEqual([stored])
  })

  // Rows on a deleted Capture (#1877). Marks the source Case shared, gives the
  // MHTML Capture another member's annotation layer, and deletes the Capture
  // there, which keeps that layer as signed and records the deletion.
  function deleteInSharedCase(): Record<string, unknown> {
    getDb()
      .prepare("UPDATE cases SET shared_at = '2026-10-01T00:00:00.000Z' WHERE id = ?")
      .run(caseId)
    getDb()
      .prepare(
        `INSERT INTO annotations (capture_id, schema_version, shapes_json, image_width,
           image_height, updated_at, author_installation_id, version, row_signature)
         VALUES (?, 1, '[]', 640, 480, '2026-10-01T09:00:00.000Z', 'installation-remote', 3,
                 'sig-remote')`
      )
      .run(mhtmlCaptureId)
    expect(deleteCapture(mhtmlCaptureId)).toBe(true)
    return getDb()
      .prepare("SELECT * FROM annotations WHERE author_installation_id = 'installation-remote'")
      .get() as Record<string, unknown>
  }

  it('remaps an archived Capture whose id names a Capture this database deleted', async () => {
    const kept = deleteInSharedCase()

    const { newCaseId } = await importCaseArchive(archivePath)
    const imported = listCaptures(newCaseId).find((c) => c.url === taggedCaptureUrl)!
    expect(imported.id).not.toBe(mhtmlCaptureId)
    expect(
      getDb()
        .prepare("SELECT * FROM annotations WHERE author_installation_id = 'installation-remote'")
        .all()
    ).toEqual([kept])
    expect(getDb().prepare('SELECT id FROM deleted_captures').all()).toEqual([
      { id: mhtmlCaptureId }
    ])
  })

  // Settings > Database deletes a Capture's row and leaves its Exhibit, so the Capture's id is free
  // among Captures and taken among Exhibits. An archive from before schema 6 names it as a Capture
  // only, and carries no Exhibit whose own clash would rename it.
  describe("an archive from before Exhibits, once a Capture's row was deleted", () => {
    const withoutExhibitRows = (path: string, drop: Record<string, unknown> = {}): void => {
      // JSON leaves an undefined value out, so the archive has no such list.
      rewriteDataJson(path, (data) => ({ ...data, exhibits: undefined, ...drop }))
      rewritePackageJson(path, (header) => ({ ...header, schemaVersion: 5 }))
    }
    const deleteFromDatabaseView = (): void => {
      expect(deleteRow('captures', { id: mhtmlCaptureId })).toBe(true)
      expect(getExhibit(mhtmlCaptureId)?.caseId).toBe(caseId)
    }

    it.each([
      ['with', {}, 1],
      ['without', { captureTags: [] }, 0]
    ])(
      'gives each Capture %s a tag an Exhibit of its own Case',
      async (_tagged, drop, tagCount) => {
        withoutExhibitRows(archivePath, drop)
        deleteFromDatabaseView()

        const { newCaseId } = await importCaseArchive(archivePath)

        const captures = listCaptures(newCaseId)
        expect(captures).toHaveLength(2)
        const exhibits = listExhibits(newCaseId)
        expect(exhibits.map((e) => e.id).sort()).toEqual(captures.map((c) => c.id).sort())
        expect(exhibits.map((e) => e.exhibitNumber).sort()).toEqual([1, 2])
        expect(getExhibit(mhtmlCaptureId)?.caseId).toBe(caseId)

        const imported = captures.find((c) => c.url === taggedCaptureUrl)!
        expect(imported.id).not.toBe(mhtmlCaptureId)
        expect(getTagsForCapture(imported.id)).toHaveLength(tagCount)
        expect(await verifyCapture(imported.id)).toMatchObject({ status: 'verified' })

        // The rename is in the id map that the signed import entry names by digest.
        const caseDir = join(getStorageRoot(), newCaseId)
        const idMap = JSON.parse(readFileSync(join(caseDir, 'import-id-map.json'), 'utf-8'))
        expect(idMap.remapped[mhtmlCaptureId]).toBe(imported.id)
        const manifest = readFileSync(join(caseDir, 'manifest.jsonl'), 'utf-8')
        expect(readEntries(manifest).at(-1)).toMatchObject({
          type: 'import',
          idMapSha256: createHash('sha256').update(canonicalStringify(idMap)).digest('hex')
        })
      }
    )

    it('names no Capture of the second import in the Notes of the first', async () => {
      createNote({
        caseId,
        title: 'Anchored',
        anchor: JSON.stringify({ kind: 'capture', captureId: mhtmlCaptureId })
      })
      withoutExhibitRows(archivePath, { captureTags: [] })
      deleteFromDatabaseView()
      const laterPath = join(tempDir, 'after-deletion.birdbrain')
      await exportCaseArchive(caseId, laterPath)
      closeDatabase()
      await initDatabase(':memory:')

      const first = await importCaseArchive(laterPath)
      const second = await importCaseArchive(archivePath)

      const titled = (title: string) => listNotes(first.newCaseId).find((n) => n.title === title)!
      const { captureId } = titled('Anchored').anchor!
      expect(captureId).toBe(mhtmlCaptureId)
      expect(getCapture(mhtmlCaptureId)).toBeUndefined()
      expect(getExhibit(mhtmlCaptureId)?.caseId).toBe(first.newCaseId)
      expect(referencesForNote(titled('Mentions').id)[0]).toMatchObject({
        targetType: 'capture',
        targetId: mhtmlCaptureId,
        resolved: false
      })
      expect(
        listExhibits(second.newCaseId)
          .map((e) => e.id)
          .sort()
      ).toEqual(
        listCaptures(second.newCaseId)
          .map((c) => c.id)
          .sort()
      )
    })
  })

  // Acceptance audit on #1877: a release at schema v40 inserts a note's link under the key v41
  // dropped, so a link to a Capture the archive does not carry would refuse its
  // whole import. The archive writes the link empty and the database keeps it as signed.
  it('an archive of a Shared Case after a Capture deletion carries the notes linked to it, with the link empty, and none of the rows on it, and imports', async () => {
    deleteInSharedCase()
    const data = collectCaseData(caseId)
    expect(data.annotations).toEqual([])
    expect(data.annotationPins).toEqual([])
    expect(data.captureTags).toEqual([])
    expect(data.notes.find((n) => n.id === plainNoteId)?.capture_id).toBeNull()
    const carried = new Set(data.captures.map((c) => c.id))
    expect(
      data.notes.filter((n) => n.capture_id !== null && !carried.has(n.capture_id as string))
    ).toEqual([])
    expect(getNote(plainNoteId)?.captureId).toBe(mhtmlCaptureId)
    const afterPath = join(tempDir, 'after-deletion.birdbrain')
    await exportCaseArchive(caseId, afterPath)
    closeDatabase()
    await initDatabase(':memory:')

    const { newCaseId } = await importCaseArchive(afterPath)
    const note = listNotes(newCaseId).find((n) => n.title === 'Note 1')!
    expect(note.captureId).toBeUndefined()
    expect(listCaptures(newCaseId).map((c) => c.id)).toEqual([legacyCaptureId])
  })

  it("clears an archived note's link to a Capture the archive does not carry", async () => {
    const path = join(tempDir, 'dangling-note-link.birdbrain')
    copyFileSync(archivePath, path)
    rewriteDataJson(path, (data) => ({
      ...data,
      notes: (data.notes as Array<Record<string, unknown>>).map((n) =>
        n.id === plainNoteId ? { ...n, capture_id: 'not-carried' } : n
      )
    }))

    const { newCaseId } = await importCaseArchive(path)
    expect(listNotes(newCaseId).find((n) => n.title === 'Note 1')?.captureId).toBeUndefined()
  })

  it("clears an archived note's link to a Capture another Case of this database holds", async () => {
    const elsewhere = insertCapture({
      caseId: createCase({ name: 'Elsewhere' }).id,
      url: 'https://example.com/elsewhere',
      title: 'Elsewhere',
      hash: 'h',
      timestamp: '2026-01-01T00:00:00.000Z'
    }).id
    const path = join(tempDir, 'cross-case-note-link.birdbrain')
    copyFileSync(archivePath, path)
    rewriteDataJson(path, (data) => ({
      ...data,
      notes: (data.notes as Array<Record<string, unknown>>).map((n) =>
        n.id === plainNoteId ? { ...n, capture_id: elsewhere } : n
      )
    }))

    const { newCaseId } = await importCaseArchive(path)
    expect(listNotes(newCaseId).find((n) => n.title === 'Note 1')?.captureId).toBeUndefined()
  })

  // Review finding on #1877: the collision remap covers only the ids an archive carries, so a
  // kept link to a deleted Capture would cite whatever this installation holds under that id.
  it.each([
    ['a Shared Case', 'an earlier archive is imported first', true, true],
    ['a Shared Case', 'an earlier archive is imported after it', true, false],
    ['a Case nobody shared', 'an earlier archive is imported first', false, true],
    ['a Case nobody shared', 'an earlier archive is imported after it', false, false]
  ])(
    "in %s, an imported note's link, Mention and anchor of a deleted Capture name none of another Case's Captures when %s",
    async (_case, _order, shared, earlierFirst) => {
      createNote({
        caseId,
        title: 'Anchored',
        anchor: JSON.stringify({ kind: 'capture', captureId: mhtmlCaptureId })
      })
      if (shared) deleteInSharedCase()
      else expect(deleteCapture(mhtmlCaptureId)).toBe(true)
      const afterPath = join(tempDir, 'after-deletion.birdbrain')
      await exportCaseArchive(caseId, afterPath)
      closeDatabase()
      await initDatabase(':memory:')

      const earlier = earlierFirst ? await importCaseArchive(archivePath) : undefined
      const { newCaseId } = await importCaseArchive(afterPath)
      const later = earlierFirst ? earlier! : await importCaseArchive(archivePath)

      expect(getCapture(mhtmlCaptureId)?.caseId).toBe(later.newCaseId)
      const noteTitled = (title: string) => listNotes(newCaseId).find((n) => n.title === title)!
      const note = noteTitled('Note 1')
      expect(note.captureId).toBeUndefined()

      // #690: the Mention is kept as unresolved, under an id no row holds, and the note's other
      // Mentions resolve in its own Case.
      const mentions = noteTitled('Mentions')
      const [missing, ...held] = referencesForNote(mentions.id)
      expect(missing).toMatchObject({ targetType: 'capture', resolved: false, label: null })
      expect(missing.targetId).not.toBe(mhtmlCaptureId)
      expect(mentions.bodyDoc).toContain(
        `{"targetType":"capture","targetId":"${missing.targetId}","label":"stale"}`
      )
      expect(mentions.body).toContain('stale')
      expect(held.map((r) => [r.targetType, r.targetId, r.resolved])).toEqual([
        ['selector', listSelectors(newCaseId)[0].id, true],
        ['tag', listTags().find((t) => t.name === 'Evidence')!.id, true],
        ['note', note.id, true]
      ])
      expect(noteTitled('Anchored').anchor).toEqual({
        kind: 'capture',
        captureId: missing.targetId
      })

      // The signed id map lists what the archive carries, so not the missing Capture.
      const idMap = readFileSync(join(getStorageRoot(), newCaseId, 'import-id-map.json'), 'utf-8')
      expect(idMap).not.toContain(mhtmlCaptureId)
      expect(idMap).not.toContain(missing.targetId)
    }
  )

  // #1827: the MCP server finds the Notes on a withheld Capture by the id in the flag. Settings >
  // Database leaves the Exhibit of the Capture it deletes, and the flag and the Notes follow that.
  it.each([
    ['the Capture list', () => deleteCapture(mhtmlCaptureId), false],
    ['Settings > Database', () => deleteRow('captures', { id: mhtmlCaptureId }), true]
  ])(
    'gives the flag, Mention and anchor of a Capture deleted from %s one id in each import',
    async (_from, remove, keepsExhibit) => {
      createNote({
        caseId,
        title: 'Anchored',
        anchor: JSON.stringify({ kind: 'capture', captureId: mhtmlCaptureId })
      })
      const flag = { caseId, actedAt: '2026-12-01T00:00:00.000Z', operatorId: 'op' }
      for (const exhibitId of originalCaptureIds) {
        insertWithheldFlag({ ...flag, operatorName: 'Operator', exhibitId, action: 'set' })
      }
      expect(remove()).toBe(true)
      const path = join(tempDir, 'withheld.birdbrain')
      await exportCaseArchive(caseId, path)

      const seen = new Set([mhtmlCaptureId])
      for (let round = 0; round < 2; round++) {
        const { newCaseId } = await importCaseArchive(path)
        const titled = (title: string) => listNotes(newCaseId).find((n) => n.title === title)!
        const { captureId } = titled('Anchored').anchor!
        expect(seen).not.toContain(captureId)
        seen.add(captureId)
        expect(referencesForNote(titled('Mentions').id)[0].targetId).toBe(captureId)
        const [kept] = listCaptures(newCaseId)
        expect(
          listWithheldFlags(newCaseId)
            .map((row) => row.exhibitId)
            .sort()
        ).toEqual([captureId, kept.id].sort())
        expect(getCapture(captureId)).toBeUndefined()
        expect(listExhibits(newCaseId).some((row) => row.id === captureId)).toBe(keepsExhibit)
      }
    }
  )

  // A flag names its Exhibit without the kind, and a note mentions a file by a type of its own.
  it.each([
    ['holds', true],
    ['lacks', false]
  ])('gives the flag and Mention of a file the archive %s one id', async (_state, held) => {
    const pdf = join(tempDir, 'withheld.pdf')
    writeFileSync(pdf, '%PDF-1.7\n% withheld\n%%EOF\n')
    const [staged] = await uploadToStaging(caseId, [pdf])
    const {
      outcomes: [outcome]
    } = await commitStagedFiles(caseId, [staged.id])
    if (outcome.status !== 'committed') throw new Error(`commit: ${outcome.status}`)
    const { exhibitId } = outcome
    const attrs = { targetType: 'exhibit', targetId: exhibitId, label: 'withheld.pdf' }
    const content = [{ type: 'paragraph', content: [{ type: 'mention', attrs }] }]
    createNote({ caseId, title: 'File', bodyDoc: JSON.stringify({ type: 'doc', content }) })
    insertWithheldFlag({
      caseId,
      exhibitId,
      action: 'set',
      actedAt: '2026-12-01T00:00:00.000Z',
      operatorId: 'op',
      operatorName: 'Operator'
    })
    if (!held) expect(deleteExhibit(exhibitId)).toBe(true)
    const path = join(tempDir, 'withheld-file.birdbrain')
    await exportCaseArchive(caseId, path)

    const { newCaseId } = await importCaseArchive(path)

    const [flag] = listWithheldFlags(newCaseId)
    const note = listNotes(newCaseId).find((n) => n.title === 'File')!
    expect(referencesForNote(note.id)).toMatchObject([
      { targetType: 'exhibit', targetId: flag.exhibitId, resolved: held }
    ])
    expect(flag.exhibitId).not.toBe(exhibitId)
    expect(getExhibit(flag.exhibitId)?.caseId).toBe(held ? newCaseId : undefined)
  })

  it.each([null, ''])('gives no new id to a flag that names no Exhibit (%j)', async (id) => {
    insertWithheldFlag({
      caseId,
      exhibitId: mhtmlCaptureId,
      action: 'set',
      actedAt: '2026-12-01T00:00:00.000Z',
      operatorId: 'op',
      operatorName: 'Operator'
    })
    const path = join(tempDir, 'malformed.birdbrain')
    await exportCaseArchive(caseId, path)
    rewriteDataJson(path, (data) => ({
      ...data,
      withheldFlags: (data.withheldFlags as object[]).map((row) => ({ ...row, exhibit_id: id }))
    }))
    if (id === null) {
      await expect(importCaseArchive(path)).rejects.toThrow(/NOT NULL.*withheld_flags.exhibit_id/)
      return
    }
    const { newCaseId } = await importCaseArchive(path)
    expect(listWithheldFlags(newCaseId).map((row) => row.exhibitId)).toEqual([id])
  })

  // A pin and its Note keep one id, and an earlier archive carries a pin with no Note, which the
  // import writes after the notes. A Mention of that id names something the archive carries (#690).
  it('resolves a Mention of a pin the archive carries without its Note', async () => {
    createNote({ caseId, title: 'On the pin', bodyDoc: mentionOfNote('pin-1') })
    const path = join(tempDir, 'pin-mention.birdbrain')
    await exportCaseArchive(caseId, path)
    const { notes } = JSON.parse(
      readStoredZip(readFileSync(path)).get('data.json')!.toString('utf-8')
    )
    expect(notes.map((n: { id: string }) => n.id)).not.toContain('pin-1')

    const { newCaseId } = await importCaseArchive(path)

    const restored = listCaptures(newCaseId).find((c) => c.url === taggedCaptureUrl)!
    const [pin] = getAnnotations(restored.id).pins
    const note = listNotes(newCaseId).find((n) => n.title === 'On the pin')!
    expect(referencesForNote(note.id)).toMatchObject([{ targetId: pin.id, resolved: true }])
  })

  // The archive carries a file when it holds the file's Exhibit row (#1192). A row can be missing in
  // a Shared Case, where a note can arrive before the file it mentions.
  it.each([
    ['before', true],
    ['after', false]
  ])(
    "an imported note's Mention of a file names none of another Case's files when an archive that holds the missing one is imported %s it",
    async (_order, holderFirst) => {
      const commitPdf = async (name: string): Promise<string> => {
        const pdf = join(tempDir, name)
        writeFileSync(pdf, `%PDF-1.7\n% ${name}\n%%EOF\n`)
        const [staged] = await uploadToStaging(caseId, [pdf])
        const {
          outcomes: [outcome]
        } = await commitStagedFiles(caseId, [staged.id])
        if (outcome.status !== 'committed') throw new Error(`commit: ${outcome.status}`)
        return outcome.exhibitId
      }
      const carriedId = await commitPdf('ledger.pdf')
      const noBytesId = await commitPdf('no-bytes.pdf')
      const missingId = await commitPdf('missing.pdf')
      const holderPath = join(tempDir, 'holder.birdbrain')
      await exportCaseArchive(caseId, holderPath)

      const file = (targetId: string) => ({
        type: 'mention',
        attrs: { targetType: 'exhibit', targetId, label: 'stored label' }
      })
      const targets = [carriedId, noBytesId, missingId, mhtmlCaptureId, missingId]
      createNote({
        caseId,
        title: 'Files',
        bodyDoc: JSON.stringify({
          type: 'doc',
          content: [{ type: 'paragraph', content: targets.map(file) }]
        })
      })
      rmSync(join(getStorageRoot(), getExhibit(noBytesId)!.path!))
      expect(deleteExhibit(missingId)).toBe(true)
      const path = join(tempDir, 'files.birdbrain')
      await exportCaseArchive(caseId, path)
      const carriedNames = [...readStoredZip(readFileSync(path)).keys()].join()
      expect(carriedNames).toContain(carriedId)
      expect(carriedNames).not.toContain(noBytesId)

      const importHolder = async () => (await importCaseArchive(holderPath)).newCaseId
      const early = holderFirst ? await importHolder() : undefined
      // Twice, beside the original.
      const imported = [await importCaseArchive(path), await importCaseArchive(path)]
      const holder = early ?? (await importHolder())

      expect(getExhibit(missingId)?.caseId).toBe(holder)
      const missing = imported.map(({ newCaseId }) => {
        const idOf = (name: string) => listExhibits(newCaseId).find((e) => e.name === name)!.id
        const note = listNotes(newCaseId).find((n) => n.title === 'Files')!
        const references = referencesForNote(note.id)
        const { targetId } = references[2]
        expect(references.map((r) => [r.targetId, r.label, r.resolved])).toEqual([
          [idOf('ledger.pdf'), 'ledger.pdf', true],
          [idOf('no-bytes.pdf'), 'no-bytes.pdf', true],
          [targetId, null, false],
          // A Capture is mentioned as a Capture, so this stays missing, and stays in its own Case.
          [listCaptures(newCaseId).find((c) => c.url === taggedCaptureUrl)!.id, null, false],
          [targetId, null, false]
        ])
        expect(note.bodyDoc).toContain(
          `{"targetType":"exhibit","targetId":"${targetId}","label":"stored label"}`
        )
        const idMap = readFileSync(join(getStorageRoot(), newCaseId, 'import-id-map.json'), 'utf-8')
        expect(idMap).toContain(carriedId)
        expect(idMap).not.toContain(missingId)
        expect(idMap).not.toContain(targetId)
        return targetId
      })
      expect(new Set([missingId, ...missing]).size).toBe(3)
    }
  )

  it('refuses an archive whose annotations, pins or tag applications name a Capture it does not carry', async () => {
    const rows: Record<string, (data: Record<string, unknown>) => Record<string, unknown>> = {
      annotations: (data) => ({
        ...data,
        annotations: [
          {
            capture_id: 'not-carried',
            schema_version: 1,
            shapes_json: '[]',
            image_width: 1,
            image_height: 1,
            updated_at: '2026-01-01T00:00:00.000Z',
            updated_by: null
          }
        ]
      }),
      annotationPins: (data) => ({
        ...data,
        annotationPins: [
          {
            id: 'pin-not-carried',
            capture_id: 'not-carried',
            number: 1,
            body: 'x',
            created_at: '2026-01-01T00:00:00.000Z',
            updated_at: '2026-01-01T00:00:00.000Z'
          }
        ]
      }),
      captureTags: (data) => ({
        ...data,
        captureTags: [
          { capture_id: 'not-carried', tag_id: (data.tags as Array<{ id: string }>)[0].id }
        ]
      })
    }
    for (const [table, mutate] of Object.entries(rows)) {
      const path = join(tempDir, `dangling-${table}.birdbrain`)
      copyFileSync(archivePath, path)
      rewriteDataJson(path, mutate)
      await expect(importCaseArchive(path), table).rejects.toThrow(/FOREIGN KEY/)
    }
  })

  // #883: the collision remap passes an id the archive does not carry through unchanged, so a
  // tag application naming a row of another Case of this database would land on that row.
  it('refuses an archive whose tag applications name a note or Capture of another Case', async () => {
    const elsewhereCase = createCase({ name: 'Elsewhere' }).id
    const elsewhereNote = createNote({ caseId: elsewhereCase, title: 'Not in the archive' }).id
    const elsewhereCapture = insertCapture({
      caseId: elsewhereCase,
      url: 'https://example.com/elsewhere',
      title: 'Elsewhere',
      hash: 'h',
      timestamp: '2026-01-01T00:00:00.000Z'
    }).id
    const rows: Record<string, (data: Record<string, unknown>) => Record<string, unknown>> = {
      noteTags: (data) => ({
        ...data,
        noteTags: [{ note_id: elsewhereNote, tag_id: (data.tags as Array<{ id: string }>)[0].id }]
      }),
      captureTags: (data) => ({
        ...data,
        captureTags: [
          { capture_id: elsewhereCapture, tag_id: (data.tags as Array<{ id: string }>)[0].id }
        ]
      })
    }
    for (const [table, mutate] of Object.entries(rows)) {
      const path = join(tempDir, `elsewhere-${table}.birdbrain`)
      copyFileSync(archivePath, path)
      rewriteDataJson(path, mutate)
      await expect(importCaseArchive(path), table).rejects.toThrow(
        /which the archive does not carry/
      )
    }
    expect(getTagsForNote(elsewhereNote)).toEqual([])
    expect(getTagsForCapture(elsewhereCapture)).toEqual([])
  })

  it.each(['annotations', 'annotationPins'])(
    'refuses an archive whose %s name a Capture of another Case, and writes nothing there',
    async (key) => {
      const elsewhere = insertCapture({
        caseId: createCase({ name: 'Elsewhere' }).id,
        url: 'https://example.com/elsewhere',
        title: 'Elsewhere',
        hash: 'h',
        timestamp: '2026-01-01T00:00:00.000Z'
      }).id
      const at = '2026-01-01T00:00:00.000Z'
      const row = {
        annotations: { shapes_json: '[]', schema_version: 1, image_width: 1, image_height: 1 },
        annotationPins: { id: 'pin-elsewhere', number: 1, body: 'x', created_at: at }
      }[key]
      const path = join(tempDir, `elsewhere-${key}.birdbrain`)
      copyFileSync(archivePath, path)
      rewriteDataJson(path, (data) => ({
        ...data,
        [key]: [{ ...row, capture_id: elsewhere, updated_at: at }]
      }))
      await expect(importCaseArchive(path)).rejects.toThrow(
        `names Capture ${elsewhere}, which the archive does not carry`
      )
      expect(getAnnotations(elsewhere)).toEqual({ annotations: null, pins: [], deletedPins: [] })
    }
  )

  // #2585: each of these rows names its Capture by id, which the collision remap leaves as it is
  // when the archive does not carry it, so a row naming another Case's Capture landed on it.
  describe('favorites, selector matches, extracted data and Wayback references', () => {
    const at = '2026-01-02T03:04:05.000Z'
    const snapshot = {
      timestamp: '2025-12-31T00:00:00.000Z',
      snapshotUrl: 'https://web.archive.org/web/20251231000000/https://example.com/mhtml',
      originalUrl: taggedCaptureUrl,
      statusCode: 200,
      mimeType: 'text/html',
      digest: 'SHA1DIGEST'
    }
    let otherCaseId: string
    let elsewhere: string

    // The other Case's Capture holds a row of each kind but a favorite, whose key is the Capture
    // alone: a favorite there already would refuse the archive's whether or not it is checked.
    beforeEach(() => {
      otherCaseId = createCase({ name: 'Elsewhere' }).id
      elsewhere = insertCapture({
        caseId: otherCaseId,
        url: 'https://example.com/elsewhere',
        title: 'Elsewhere',
        hash: 'h',
        timestamp: '2026-01-01T00:00:00.000Z'
      }).id
      const otherSelector = createSelector({ caseId: otherCaseId, pattern: 'bar' }).id
      matchSelectorAgainstCaptures(otherSelector, [{ captureId: elsewhere, text: 'bar' }], 'rescan')
      insertExtractedData(elsewhere, otherCaseId, 'https://example.com/elsewhere', [
        { category: 'email', subcategory: 'address', value: 'held@example.com' }
      ])
      createWaybackRef({ captureId: elsewhere, snapshot, checkedAt: at })
    })

    const heldElsewhere = (): Record<string, unknown> => ({
      ...Object.fromEntries(
        ['capture_favorites', 'selector_matches', 'extracted_data', 'capture_archive_refs'].map(
          (table) => [
            table,
            getDb()
              .prepare(`SELECT * FROM ${table} WHERE capture_id = ? ORDER BY rowid`)
              .all(elsewhere)
          ]
        )
      ),
      matchCounts: getSelectorMatchCounts(otherCaseId)
    })

    const rowOf: Record<string, (data: Record<string, unknown>) => Record<string, unknown>> = {
      captureFavorites: () => ({ created_at: at }),
      selectorMatches: (data) => ({
        selector_id: (data.selectors as Array<{ id: string }>)[0].id,
        matched_at: at,
        match_origin: 'rescan'
      }),
      extractedData: () => ({
        id: 'datum-elsewhere',
        category: 'email',
        subcategory: 'address',
        value: 'archived@example.com',
        source_url: 'https://example.com/elsewhere',
        created_at: at
      }),
      captureArchiveRefs: () => ({
        id: 'ref-elsewhere',
        snapshot_timestamp: snapshot.timestamp,
        snapshot_url: snapshot.snapshotUrl,
        original_url: snapshot.originalUrl,
        digest: null,
        status_code: 200,
        mime_type: 'text/html',
        checked_at: at,
        pinned_at: at
      })
    }

    it.each(Object.keys(rowOf))(
      'refuses an archive whose %s name a Capture of another Case, and that Case keeps its rows',
      async (key) => {
        const before = heldElsewhere()
        const path = join(tempDir, `elsewhere-${key}.birdbrain`)
        copyFileSync(archivePath, path)
        rewriteDataJson(path, (data) => ({
          ...data,
          [key]: [{ ...rowOf[key](data), capture_id: elsewhere }]
        }))

        await expect(importCaseArchive(path)).rejects.toThrow(
          `names Capture ${elsewhere}, which the archive does not carry`
        )
        expect(heldElsewhere()).toEqual(before)
      }
    )

    it.each([
      ['beside the Case it came from, under new ids', false],
      ['into a database without that Case, under the ids it carries', true]
    ])('restores a row of each kind on the Capture the archive carries, %s', async (_, gone) => {
      // The outer fixture favorites the MHTML Capture; one row of each other kind joins it.
      const [{ id: selectorId }] = listSelectors(caseId)
      matchSelectorAgainstCaptures(
        selectorId,
        [{ captureId: mhtmlCaptureId, text: 'foo' }],
        'create'
      )
      insertExtractedData(mhtmlCaptureId, caseId, taggedCaptureUrl, [
        { category: 'email', subcategory: 'address', value: 'carried@example.com' }
      ])
      const ref = createWaybackRef({ captureId: mhtmlCaptureId, snapshot, checkedAt: at })
      const [match] = collectSelectorMatchesForCase(caseId)
      const [datum] = collectExtractedDataForCase(caseId)
      const path = join(tempDir, 'carried-rows.birdbrain')
      await exportCaseArchive(caseId, path)
      if (gone) deleteCase(caseId)
      const before = heldElsewhere()

      const { newCaseId } = await importCaseArchive(path)

      const restored = listCaptures(newCaseId).find((c) => c.url === taggedCaptureUrl)!.id
      expect(restored === mhtmlCaptureId).toBe(gone)
      expect(listFavorites(newCaseId)).toEqual([restored])
      expect(collectSelectorMatchesForCase(newCaseId)).toEqual([
        { ...match, selector_id: listSelectors(newCaseId)[0].id, capture_id: restored }
      ])
      const [restoredDatum] = collectExtractedDataForCase(newCaseId)
      expect(restoredDatum).toEqual({
        ...datum,
        id: restoredDatum.id,
        capture_id: restored,
        case_id: newCaseId
      })
      expect(restoredDatum.id === datum.id).toBe(gone)
      const [restoredRef] = listWaybackRefs(restored)
      expect(restoredRef).toEqual({ ...ref, id: restoredRef.id, captureId: restored })
      expect(restoredRef.id === ref.id).toBe(gone)
      expect(heldElsewhere()).toEqual(before)
      if (!gone) {
        expect(listFavorites(caseId)).toEqual([mhtmlCaptureId])
        expect(collectSelectorMatchesForCase(caseId)).toEqual([match])
        expect(collectExtractedDataForCase(caseId)).toEqual([datum])
        expect(listWaybackRefs(mhtmlCaptureId)).toEqual([ref])
      }
    })

    it('restores a reference to another address with its fields unchanged (#867)', async () => {
      const row = {
        ...rowOf.captureArchiveRefs({}),
        id: 'ref-other-address',
        capture_id: mhtmlCaptureId,
        snapshot_url: 'https://web.archive.org/web/20251231000000/https://www.example.com/other',
        original_url: 'https://www.example.com/other'
      }
      const path = join(tempDir, 'mismatched-reference.birdbrain')
      copyFileSync(archivePath, path)
      rewriteDataJson(path, (data) => ({ ...data, captureArchiveRefs: [row] }))

      const { newCaseId } = await importCaseArchive(path)

      const restored = listCaptures(newCaseId).find((c) => c.url === taggedCaptureUrl)!.id
      const stored = getDb()
        .prepare('SELECT * FROM capture_archive_refs WHERE capture_id = ?')
        .all(restored) as Array<{ id: string }>
      expect(stored).toHaveLength(1)
      expect(stored[0]).toMatchObject({ ...row, id: stored[0].id, capture_id: restored })
    })

    // #913: an earlier release stored a snapshot once per pin, and its archive carries each row.
    it('verifies an archive that repeats a reference, and restores the earliest', async () => {
      const row = { ...rowOf.captureArchiveRefs({}), capture_id: mhtmlCaptureId }
      const path = join(tempDir, 'repeated-reference.birdbrain')
      copyFileSync(archivePath, path)
      rewriteDataJson(path, (data) => ({
        ...data,
        captureArchiveRefs: [
          { ...row, id: 'late', checked_at: '2026-02-02T00:00:00.000Z', pinned_at: '2026-02-03' },
          { ...row, id: 'early', checked_at: '2026-01-02T00:00:00.000Z', pinned_at: '2026-01-03' }
        ]
      }))
      expect(inspectCaseArchive(path).verification.overallValid).toBe(true)

      const { newCaseId, report } = await importCaseArchive(path)

      expect(report.verification.overallValid).toBe(true)
      const restored = listCaptures(newCaseId).find((c) => c.url === taggedCaptureUrl)!.id
      expect(
        getDb().prepare('SELECT * FROM capture_archive_refs WHERE capture_id = ?').all(restored)
      ).toEqual([
        {
          ...row,
          id: 'early',
          capture_id: restored,
          checked_at: '2026-01-02T00:00:00.000Z',
          pinned_at: '2026-01-03'
        }
      ])
    })

    it('exports no status_code text that an earlier archive brought in (#871)', async () => {
      const hostile = '<script>alert(871)</script>'
      const row = { ...rowOf.captureArchiveRefs({}), capture_id: mhtmlCaptureId }
      const poisoned = join(tempDir, 'text-status.birdbrain')
      copyFileSync(archivePath, poisoned)
      rewriteDataJson(poisoned, (data) => ({
        ...data,
        captureArchiveRefs: [{ ...row, status_code: hostile }]
      }))
      const { newCaseId } = await importCaseArchive(poisoned)
      const restored = listCaptures(newCaseId).find((c) => c.url === taggedCaptureUrl)!.id
      const stored = getDb()
        .prepare('SELECT * FROM capture_archive_refs WHERE capture_id = ?')
        .get(restored) as Record<string, unknown>
      expect(stored.status_code).toBe(hostile)

      const next = join(tempDir, 'next.birdbrain')
      await exportCaseArchive(newCaseId, next)

      const dataJson = readStoredZip(readFileSync(next)).get('data.json')!.toString('utf-8')
      expect(JSON.parse(dataJson).captureArchiveRefs).toEqual([{ ...stored, status_code: null }])
      expect(dataJson).not.toContain(hostile)
      expect(inspectCaseArchive(next).verification.overallValid).toBe(true)
    })
  })

  // The Capture's id is free among Captures and taken among Exhibits, so the import gives the
  // Capture a new one.
  it('restores the layer and pin of a Capture whose Exhibit row another Case holds', async () => {
    const exhibit = getDb().prepare('SELECT * FROM exhibits WHERE id = ?').get(mhtmlCaptureId)
    deleteCase(caseId)
    const held = { ...(exhibit as Record<string, unknown>), case_id: createCase({ name: 'B' }).id }
    const columns = Object.keys(held)
    getDb()
      .prepare(
        `INSERT INTO exhibits (${columns.join(', ')}) VALUES (${columns.map((c) => `@${c}`).join(', ')})`
      )
      .run(held)
    rewriteDataJson(archivePath, (data) => ({
      ...data,
      exhibits: (data.exhibits as Array<{ id: string }>).filter((row) => row.id !== mhtmlCaptureId),
      captureTags: []
    }))

    const { newCaseId } = await importCaseArchive(archivePath)

    const capture = listCaptures(newCaseId).find((c) => c.url === taggedCaptureUrl)!
    expect(capture.id).not.toBe(mhtmlCaptureId)
    expect(getExhibit(capture.id)?.caseId).toBe(newCaseId)
    expect(getAnnotations(capture.id)).toMatchObject({
      annotations: { imageWidth: 100 },
      pins: [{ body: 'Pin body' }]
    })
  })

  it('re-import remaps colliding capture ids consistently and records the map', async () => {
    const first = await importCaseArchive(archivePath)
    const second = await importCaseArchive(archivePath)
    const captures2 = listCaptures(second.newCaseId)
    expect(captures2).toHaveLength(2)
    // ids differ from the originals now (source case rows already occupy them)
    expect(captures2.map((c) => c.id).sort()).not.toEqual([...originalCaptureIds].sort())
    // FKs intact: tag still attached to the remapped capture
    const remappedTagged = captures2.find((c) => c.url === taggedCaptureUrl)!
    expect(getTagsForCapture(remappedTagged.id)).toHaveLength(1)
    // id map file written
    const mapPath = join(getStorageRoot(), second.newCaseId, 'import-id-map.json')
    expect(existsSync(mapPath)).toBe(true)
    // and files are named by the NEW ids
    expect(existsSync(join(getStorageRoot(), second.newCaseId, `${remappedTagged.id}.mhtml`))).toBe(
      true
    )
    void first
  })

  // #1592: the import writes each file under the new case and id, so the row
  // must name that file. Left verbatim, it named the source case's file: on
  // this same install verify hashed the source's bytes, and elsewhere it found
  // nothing.
  it("re-import points each capture at its own file, not the source case's", async () => {
    const { newCaseId } = await importCaseArchive(archivePath)
    const imported = listCaptures(newCaseId).find((c) => c.url === taggedCaptureUrl)!
    expect(imported.id).not.toBe(mhtmlCaptureId)
    expect(imported.mhtmlPath).toBe(`${newCaseId}/${imported.id}.mhtml`)

    writeFileSync(artifactPath(caseId, mhtmlCaptureId, 'mhtml'), 'source bytes changed')
    const verification = await verifyCapture(imported.id)
    expect(verification.computedHash).toBe(originalHashes[0])
  })

  // #1523 known-answer: the exporter's saved verification result travels in
  // data.json and the import writes null over it, so the imported Capture has
  // no lastVerifiedStatus, which the Overview counts as unverified
  // (tests/renderer/overviewModel.test.ts). The signed import entry is built
  // from the inspection, not the rows, so clearing them leaves it as it was.
  it('imports a Capture the exporter verified as unverified, with the import entry unchanged', async () => {
    expect((await verifyCapture(mhtmlCaptureId)).status).toBe('verified')
    const verifiedArchive = join(tempDir, 'verified.birdbrain')
    await exportCaseArchive(caseId, verifiedArchive)
    const data = JSON.parse(
      readStoredZip(readFileSync(verifiedArchive)).get('data.json')!.toString('utf-8')
    ) as { captures: Array<Record<string, unknown>> }
    const exported = data.captures.find((row) => row.id === mhtmlCaptureId)!
    expect(exported.last_verified_status).toBe('verified')
    expect(exported.last_verified_at).toEqual(expect.any(String))
    expect(exported.last_verified_hash).toBe(originalHashes[0])

    const report = inspectCaseArchive(verifiedArchive)
    const { newCaseId } = await importCaseArchive(verifiedArchive)

    const entry = readEntries(
      readFileSync(join(getStorageRoot(), newCaseId, 'manifest.jsonl'), 'utf-8')
    ).find((e) => e.type === 'import')!
    expect(Object.keys(entry).sort()).toEqual([
      'caseId',
      'entryHash',
      'idMapSha256',
      'index',
      'operatorId',
      'operatorName',
      'packageHash',
      'prevHash',
      'schemaVersion',
      'signature',
      'sourceCaseId',
      'sourceInstallationId',
      'sourcePublicKeyPem',
      'timestamp',
      'toolVersion',
      'type',
      'verificationResult'
    ])
    expect(entry.verificationResult).toEqual(report.verification)
    expect(entry.verificationResult).toEqual({
      overallValid: true,
      chainValid: true,
      artifactCount: report.verification.artifactCount,
      artifactFailureCount: 0,
      captureCount: 2,
      captureHashFailureCount: 0
    })

    const imported = listCaptures(newCaseId)
    expect(imported).toHaveLength(2)
    for (const capture of imported) {
      expect(capture.lastVerifiedStatus).toBeUndefined()
      expect(capture.lastVerifiedAt).toBeUndefined()
      expect(capture.lastVerifiedHash).toBeUndefined()
    }
  })

  // #391 known-answer: export a case whose note carries two tags — one shared
  // with a capture, one reachable only through note_tags — and import it back
  // into the database that still holds the source rows, so every note id
  // collides and both tags merge by name. The imported note must carry the
  // same two tags, resolved to the LOCAL merged tag rows.
  it('carries note tags through import with note ids remapped and tags merged by name', async () => {
    const before = getTagsForNote(plainNoteId)
      .map((t) => t.name)
      .sort()
    expect(before).toEqual(['Analyst note', 'Evidence'])

    const { newCaseId } = await importCaseArchive(archivePath)

    const importedNote = listNotes(newCaseId).find((n) => n.title === 'Note 1')!
    expect(importedNote.id).not.toBe(plainNoteId) // remapped: the source row still holds that id
    const importedTags = getTagsForNote(importedNote.id)
    expect(importedTags.map((t) => t.name).sort()).toEqual(['Analyst note', 'Evidence'])
    // Merged, not duplicated: the imported links point at the local tag rows.
    expect(importedTags.map((t) => t.id).sort()).toEqual(
      getTagsForNote(plainNoteId)
        .map((t) => t.id)
        .sort()
    )
    expect(listTags().filter((t) => t.name === noteOnlyTagName)).toHaveLength(1)
  })

  // A .birdbrain written before schemaVersion 4 has no `noteTags` key at all.
  // It must import as a case whose notes carry no tags — which is what it is —
  // rather than throwing on the missing table.
  it('imports a pre-noteTags archive as a case whose notes carry no tags', async () => {
    const entries = readStoredZip(readFileSync(archivePath))
    const data = JSON.parse(entries.get('data.json')!.toString('utf-8')) as Record<string, unknown>
    delete data.noteTags
    entries.set('data.json', Buffer.from(JSON.stringify(data, null, 2)))
    const rebuilt = [...entries.entries()].map(([name, buf]) => ({ name, data: buf }))
    writeFileSync(archivePath, createStoredZip(rebuilt))

    // The rewrite invalidates the recorded artifact hash, so this is an
    // override-tamper import; the assertion is about the missing key, not the
    // verification result.
    const { newCaseId } = await importCaseArchive(archivePath, { overrideTamper: true })
    const importedNote = listNotes(newCaseId).find((n) => n.title === 'Note 1')!
    expect(getTagsForNote(importedNote.id)).toEqual([])
  })

  // An archive written while AI analysis existed carries its rows. It still
  // verifies and imports, and the rows are dropped rather than inserted.
  it('imports an archive carrying analysis rows and drops them', async () => {
    const now = new Date().toISOString()
    rewriteDataJson(archivePath, (d) => ({
      ...d,
      captureAnalyses: [
        {
          id: 'analysis-1',
          capture_id: mhtmlCaptureId,
          case_id: caseId,
          content: 'stored analysis',
          model: 'test/model',
          token_usage: '{"prompt":1,"completion":1,"total":2}',
          created_at: now,
          updated_at: now
        }
      ]
    }))

    const { newCaseId, report } = await importCaseArchive(archivePath)
    expect(report.verification.overallValid).toBe(true)
    expect(listCaptures(newCaseId)).toHaveLength(2)
    // The two notes, and the Note the import writes for the archive's pin (#2540).
    expect(listNotes(newCaseId)).toHaveLength(3)
    const analyses = getDb()
      .prepare('SELECT COUNT(*) AS n FROM capture_analyses WHERE case_id = ?')
      .get(newCaseId) as { n: number }
    expect(analyses.n).toBe(0)
  })

  it('merges tags by name instead of duplicating', async () => {
    // 'Evidence' already exists locally (created in the source fixture).
    const { newCaseId } = await importCaseArchive(archivePath)
    const all = listTags().filter((t) => t.name.toLowerCase() === 'evidence')
    expect(all).toHaveLength(1)
    void newCaseId
  })

  // #389 known-answer: export a mention-bearing case, import it back into the
  // database that still holds the source rows (so every remappable id
  // collides and the tag merges by name), and require the resolved references
  // to be the same set of targets — pointing at the IMPORTED rows. The index
  // itself never travels; this is what proves re-extraction reproduced it.
  it('carries note Mentions through import with ids remapped and references re-extracted', async () => {
    const pdf = join(tempDir, 'ledger.pdf')
    writeFileSync(pdf, '%PDF-1.7\n% ledger\n%%EOF\n')
    const [staged] = await uploadToStaging(caseId, [pdf])
    const {
      outcomes: [outcome]
    } = await commitStagedFiles(caseId, [staged.id])
    if (outcome.status !== 'committed') throw new Error(`commit: ${outcome.status}`)
    const withFile = JSON.parse(getNote(mentionNoteId)!.bodyDoc!) as {
      content: Array<{ content: unknown[] }>
    }
    withFile.content[0].content.push({
      type: 'mention',
      attrs: { targetType: 'exhibit', targetId: outcome.exhibitId, label: 'ledger.pdf' }
    })
    updateNote({ id: mentionNoteId, bodyDoc: JSON.stringify(withFile) })
    archivePath = join(tempDir, 'mentions.birdbrain')
    await exportCaseArchive(caseId, archivePath)

    const before = referencesForNote(mentionNoteId)
    expect(before.map((r) => r.targetType)).toEqual([
      'capture',
      'selector',
      'tag',
      'note',
      'exhibit'
    ])

    const { newCaseId } = await importCaseArchive(archivePath)

    const importedMentionNote = listNotes(newCaseId).find((n) => n.title === 'Mentions')!
    const importedCapture = listCaptures(newCaseId).find((c) => c.url === taggedCaptureUrl)!
    const importedSelector = listSelectors(newCaseId)[0]
    const importedPlainNote = listNotes(newCaseId).find((n) => n.title === 'Note 1')!
    const mergedTag = listTags().find((t) => t.name.toLowerCase() === 'evidence')!
    const importedFile = listExhibits(newCaseId).find((e) => e.kind !== 'capture')!

    const after = referencesForNote(importedMentionNote.id)
    expect(after).toEqual([
      {
        noteId: importedMentionNote.id,
        ord: 0,
        targetType: 'capture',
        targetId: importedCapture.id,
        label: 'MHTML Capture',
        resolved: true
      },
      {
        noteId: importedMentionNote.id,
        ord: 1,
        targetType: 'selector',
        targetId: importedSelector.id,
        label: 'Foo selector',
        resolved: true
      },
      {
        noteId: importedMentionNote.id,
        ord: 2,
        targetType: 'tag',
        targetId: mergedTag.id,
        label: mergedTag.name,
        resolved: true
      },
      {
        noteId: importedMentionNote.id,
        ord: 3,
        targetType: 'note',
        targetId: importedPlainNote.id,
        label: 'Note 1',
        resolved: true
      },
      {
        noteId: importedMentionNote.id,
        ord: 4,
        targetType: 'exhibit',
        targetId: importedFile.id,
        label: 'ledger.pdf',
        resolved: true
      }
    ])
    // The remap actually happened for the collision-remapped types: the
    // imported references cite the new rows, not the source ones.
    expect(importedCapture.id).not.toBe(mhtmlCaptureId)
    expect(importedFile.id).not.toBe(outcome.exhibitId)
    expect(after.map((r) => ({ ord: r.ord, targetType: r.targetType, label: r.label }))).toEqual(
      before.map((r) => ({ ord: r.ord, targetType: r.targetType, label: r.label }))
    )

    // Derived state stays derived: no reference rows travel in the archive.
    const data = JSON.parse(
      readStoredZip(readFileSync(archivePath)).get('data.json')!.toString('utf-8')
    )
    expect(Object.keys(data)).not.toContain('noteReferences')
    expect(JSON.stringify(data)).not.toContain('note_references')
  })

  it('blocks tampered archives unless overridden, and records the override', async () => {
    tamperZipEntry(archivePath, `files/${mhtmlCaptureId}.mhtml`)
    await expect(importCaseArchive(archivePath)).rejects.toThrow(/failed verification/i)
    const { newCaseId } = await importCaseArchive(archivePath, { overrideTamper: true })
    const lines = readFileSync(join(getStorageRoot(), newCaseId, 'manifest.jsonl'), 'utf-8')
      .trim()
      .split('\n')
    const last = JSON.parse(lines.at(-1)!)
    expect(last.type).toBe('import')
    expect(last.verificationResult.overallValid).toBe(false)
  })

  // A key derivation takes ten to twenty seconds on a CI runner under coverage. The tests share what
  // `lock` made, so that none of them derives a key more than twice.
  describe('an archive encrypted with a passphrase (#418)', { timeout: 60_000 }, () => {
    const PASSPHRASE = '  brass anchor  tidal maple '
    const HEADER_PROBLEM = 'The passphrase is wrong, or the file is damaged.'
    const CONTENTS_PROBLEM = 'The passphrase is right, but the file is damaged.'
    let lockedPath: string
    const made: Partial<Record<'whole' | 'tampered', { plain: Buffer; locked: Buffer }>> = {}

    // Writes a locked archive, and the archive inside it at `archivePath`. Each kind is locked once,
    // for the first test that asks. Named as an ordinary archive on purpose: only the first bytes
    // say what a file is.
    const lock = async (kind: 'whole' | 'tampered' = 'whole'): Promise<void> => {
      if (!made[kind]) {
        if (kind === 'tampered') tamperZipEntry(archivePath, `files/${mhtmlCaptureId}.mhtml`)
        const plain = readFileSync(archivePath)
        made[kind] = { plain, locked: await encryptArchive(plain, PASSPHRASE) }
      }
      lockedPath = join(tempDir, 'locked.birdbrain')
      writeFileSync(lockedPath, made[kind].locked)
      writeFileSync(archivePath, made[kind].plain)
    }
    const flipLastByte = (path: string): void => {
      const bytes = readFileSync(path)
      bytes[bytes.length - 1] ^= 0x01
      writeFileSync(path, bytes)
    }
    const caseCount = (): unknown =>
      getDb().prepare('SELECT COUNT(*) AS n FROM cases').pluck().get()

    afterEach(() => {
      vi.restoreAllMocks()
      syncBuiltinESMExports()
    })

    it('is not opened without its passphrase, whatever the file is called', async () => {
      await lock()
      const notOpened = {
        problem: 'not-opened',
        message: 'This file is encrypted. Enter its passphrase to open it.'
      }
      expect(() => inspectCaseArchive(lockedPath)).toThrow(expect.objectContaining(notOpened))
      await expect(importCaseArchive(lockedPath, { overrideTamper: true })).rejects.toMatchObject(
        notOpened
      )

      const plainNamedAge = join(tempDir, 'plain.birdbrain.age')
      copyFileSync(archivePath, plainNamedAge)
      expect(inspectCaseArchive(plainNamedAge).caseName).toBe('Import Source Case')
    })

    it('gives the same report once opened as the archive inside it', async () => {
      await lock()
      expect(await inspectEncryptedCaseArchive(lockedPath, PASSPHRASE)).toEqual({
        ...inspectCaseArchive(archivePath),
        archivePath: lockedPath
      })
    })

    describe.each([
      ['a wrong passphrase', PASSPHRASE.trim(), false, 'passphrase-or-header', HEADER_PROBLEM],
      ['its last byte changed', PASSPHRASE, true, 'contents', CONTENTS_PROBLEM]
    ])('with %s', (_, passphrase, damaged, problem, message) => {
      it.each([
        ['inspects nothing', () => inspectEncryptedCaseArchive(lockedPath, passphrase)],
        [
          'imports nothing, even with the tamper override',
          () => importCaseArchive(lockedPath, { passphrase, overrideTamper: true })
        ]
      ])('%s', async (_what, attempt) => {
        await lock()
        if (damaged) flipLastByte(lockedPath)
        const before = { dirs: readdirSync(getStorageRoot()).sort(), cases: caseCount() }

        await expect(attempt()).rejects.toMatchObject({ problem, message })
        expect({ dirs: readdirSync(getStorageRoot()).sort(), cases: caseCount() }).toEqual(before)
      })
    })

    it('imports from one read and one decryption, and writes no decrypted copy', async () => {
      await lock()
      const plain = readFileSync(archivePath)
      rmSync(archivePath)
      vi.mocked(decryptArchive).mockClear()
      const writes: Buffer[] = []
      const realWrite = fs.writeFileSync
      vi.spyOn(fs, 'writeFileSync').mockImplementation((file, data, options) => {
        writes.push(Buffer.from(data as Buffer))
        realWrite(file, data, options)
      })
      // Gone after the first read, so a second one could not find other bytes to import.
      const realRead = fs.readFileSync
      vi.spyOn(fs, 'readFileSync').mockImplementation(((path: string, options: BufferEncoding) => {
        const bytes = realRead(path, options)
        if (path === lockedPath) rmSync(lockedPath)
        return bytes
      }) as typeof fs.readFileSync)
      syncBuiltinESMExports()

      const steps: string[] = []
      const { newCaseId, report } = await importCaseArchive(
        lockedPath,
        { passphrase: PASSPHRASE },
        (step) => steps.push(step)
      )

      expect(vi.mocked(decryptArchive)).toHaveBeenCalledTimes(1)
      expect(report.verification.overallValid).toBe(true)
      expect(listCaptures(newCaseId)).toHaveLength(2)
      const chain = readEntries(
        realRead(join(getStorageRoot(), newCaseId, 'manifest.jsonl'), 'utf-8')
      )
      const header = JSON.parse(readStoredZip(plain).get('package.json')!.toString('utf-8'))
      expect(chain.at(-1)).toMatchObject({
        type: 'import',
        packageHash: header.packageHash,
        verificationResult: { overallValid: true }
      })

      // The decrypted archive is a zip that names package.json. No imported file does.
      const onDisk = readdirSync(tempDir, { recursive: true, withFileTypes: true })
        .filter((entry) => entry.isFile())
        .map((entry) => realRead(join(entry.parentPath, entry.name)))
      expect(writes.length).toBeGreaterThan(0)
      for (const bytes of [...writes, ...onDisk]) {
        expect(bytes.includes('package.json')).toBe(false)
        expect(bytes.includes(PASSPHRASE.trim())).toBe(false)
      }
      expect(getDb().serialize().includes(PASSPHRASE.trim())).toBe(false)
      expect(steps[0]).toBe('Decrypting archive...')
      expect(steps.join()).not.toContain(PASSPHRASE.trim())
    })

    it('blocks a tampered archive inside it', async () => {
      await lock('tampered')
      await expect(importCaseArchive(lockedPath, { passphrase: PASSPHRASE })).rejects.toThrow(
        /failed verification/i
      )
    })

    it('imports a tampered archive inside it when overridden, and records the override', async () => {
      await lock('tampered')
      const { newCaseId } = await importCaseArchive(lockedPath, {
        passphrase: PASSPHRASE,
        overrideTamper: true
      })
      const chain = readEntries(
        readFileSync(join(getStorageRoot(), newCaseId, 'manifest.jsonl'), 'utf-8')
      )
      expect(chain.at(-1)).toMatchObject({
        type: 'import',
        verificationResult: { overallValid: false }
      })
    })

    // The file at that path can be replaced after the Operator opened it in the dialog.
    it('refuses an unencrypted archive that arrives with a passphrase', async () => {
      await expect(
        importCaseArchive(archivePath, { passphrase: PASSPHRASE })
      ).rejects.toMatchObject({ problem: 'unsupported-lock' })
    })
  })

  it('requires an operator name', async () => {
    updateSettings({ operatorName: '' })
    await expect(importCaseArchive(archivePath)).rejects.toThrow(/operator name/i)
  })

  // The explicit synthetic attribution the bundled demo case is seeded with
  // (#405, R7). It is an alternative NAME, never an exemption: an empty one
  // still fails the gate, a supplied one is what the custody entry records, and
  // the operator's own name is used whenever no override is given.
  it('records an explicitly supplied operator name on the import custody entry', async () => {
    updateSettings({ operatorName: '' })

    const { newCaseId } = await importCaseArchive(archivePath, {
      operatorName: 'Birdbrain demo fixture'
    })

    const entries = readEntries(
      readFileSync(join(getStorageRoot(), newCaseId, 'manifest.jsonl'), 'utf-8')
    )
    expect(entries.find((e) => e.type === 'import')?.operatorName).toBe('Birdbrain demo fixture')
  })

  it('refuses a blank explicit operator name just as it refuses a blank setting', async () => {
    updateSettings({ operatorName: '' })
    await expect(importCaseArchive(archivePath, { operatorName: '   ' })).rejects.toThrow(
      /operator name/i
    )
  })

  it('still records the local operator when no explicit name is supplied', async () => {
    const { newCaseId } = await importCaseArchive(archivePath)

    const entries = readEntries(
      readFileSync(join(getStorageRoot(), newCaseId, 'manifest.jsonl'), 'utf-8')
    )
    expect(entries.find((e) => e.type === 'import')?.operatorName).toBe('Test Operator')
  })

  it('cleans up staging and the moved case dir on failure', async () => {
    // Null out the case row's NOT NULL name so the cases INSERT fails inside the
    // transaction — which runs AFTER renameSync(stagingDir → caseDir), so this
    // exercises the post-move rmSync(caseDir) cleanup, not just staging removal.
    rewriteDataJson(archivePath, (d) => ({
      ...d,
      case: { ...(d.case as Record<string, unknown>), name: null }
    }))
    const dirsBefore = [...readdirSync(getStorageRoot())].sort()
    await expect(importCaseArchive(archivePath)).rejects.toThrow()
    // Neither an orphaned staging dir nor the renamed case dir survives.
    expect([...readdirSync(getStorageRoot())].sort()).toEqual(dirsBefore)
  })

  it('rejects an archive with a path-traversal file entry (zip-slip)', async () => {
    const entries = readStoredZip(readFileSync(archivePath))
    entries.set('files/../evil.txt', Buffer.from('pwned'))
    const rebuilt = [...entries.entries()].map(([name, data]) => ({ name, data }))
    writeFileSync(archivePath, createStoredZip(rebuilt))
    await expect(importCaseArchive(archivePath)).rejects.toThrow(/not a valid Birdbrain archive/i)
  })

  // #1512: per-author working-layer rows. A teammate (REMOTE) tagged the same
  // Capture with their own `Evidence`, annotated it, pinned it and wrote a
  // note carrying that tag, each row at its own version. The archive is
  // imported into a fresh database, where every id is free, so each row must
  // come back column for column apart from the Case id.
  describe('per-author working-layer rows (#1512)', () => {
    const REMOTE = 'installation-remote-0001'
    let remoteNoteId: string

    beforeEach(async () => {
      const db = getDb()
      db.prepare(
        `INSERT INTO tags (id, name, color, author_installation_id, version, created_at)
         VALUES ('remote-evidence', 'Evidence', '#0000ff', ?, 4, '2026-10-01T09:00:00.000Z')`
      ).run(REMOTE)
      db.prepare(
        `INSERT INTO exhibit_tags (exhibit_id, tag_id, author_installation_id, version, row_signature)
         VALUES (?, 'remote-evidence', ?, 5, 'sig-exhibit-tag')`
      ).run(mhtmlCaptureId, REMOTE)
      db.prepare(
        `INSERT INTO annotations (
           capture_id, schema_version, shapes_json, image_width, image_height, updated_at,
           updated_by, author_installation_id, version
         ) VALUES (?, 1, '[]', 640, 480, '2026-10-01T09:00:00.000Z', 'Marcus B', ?, 6)`
      ).run(mhtmlCaptureId, REMOTE)
      db.prepare(
        `INSERT INTO annotation_pins (
           id, capture_id, number, body, created_at, updated_at, author_installation_id,
           version, deleted_at
         ) VALUES ('remote-pin', ?, 2, 'Remote pin', '2026-10-01T09:00:00.000Z',
                   '2026-10-01T09:00:00.000Z', ?, 7, '2026-10-02T00:00:00.000Z')`
      ).run(mhtmlCaptureId, REMOTE)
      remoteNoteId = createNote({ caseId, title: 'Remote note', body: 'theirs' }).id
      db.prepare('UPDATE notes SET author_installation_id = ?, version = 8 WHERE id = ?').run(
        REMOTE,
        remoteNoteId
      )
      db.prepare(
        `INSERT INTO note_tags (note_id, tag_id, author_installation_id, version)
         VALUES (?, 'remote-evidence', ?, 9)`
      ).run(remoteNoteId, REMOTE)
      await exportCaseArchive(caseId, archivePath)
    })

    const sorted = (rows: Record<string, unknown>[] = []) =>
      [...rows].sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b)))
    const syncColumns = (rows: Record<string, unknown>[]) =>
      sorted(
        rows.map(({ id, author_installation_id, version, deleted_at, row_signature }) => ({
          id,
          author_installation_id,
          version,
          deleted_at,
          row_signature
        }))
      )

    it('keeps both same-name tags, every author and the new columns', async () => {
      const source = collectCaseData(caseId)
      expect(source.tags.filter((t) => t.name === 'Evidence')).toHaveLength(2)
      closeDatabase()
      await initDatabase(':memory:')

      const { newCaseId, report } = await importCaseArchive(archivePath)
      expect(report.verification.overallValid).toBe(true)
      const imported = collectCaseData(newCaseId)

      expect(sorted(imported.tags)).toEqual(sorted(source.tags))
      expect(
        sorted(imported.tags.filter((t) => t.name === 'Evidence')).map((t) => [
          t.author_installation_id,
          t.color,
          t.created_at
        ])
      ).toEqual(
        sorted(source.tags.filter((t) => t.name === 'Evidence')).map((t) => [
          t.author_installation_id,
          t.color,
          t.created_at
        ])
      )
      expect(
        getTagsForCapture(mhtmlCaptureId)
          .map((t) => t.id)
          .sort()
      ).toEqual(
        [
          'remote-evidence',
          source.tags.find((t) => t.name === 'Evidence' && !t.author_installation_id)!.id
        ].sort()
      )
      expect(sorted(imported.captureTags)).toEqual(sorted(source.captureTags))
      expect(sorted(imported.noteTags)).toEqual(sorted(source.noteTags))
      expect(sorted(imported.annotations)).toEqual(sorted(source.annotations))
      expect(sorted(imported.annotationPins)).toEqual(sorted(source.annotationPins))
      // The archive's pin-1 has no Note, as an earlier release wrote it, and the import gives it one,
      // unsigned (#2540).
      expect(syncColumns(imported.notes)).toEqual(
        syncColumns([
          ...source.notes,
          {
            id: 'pin-1',
            author_installation_id: null,
            version: 0,
            deleted_at: null,
            row_signature: null
          }
        ])
      )
      expect(imported.annotations.map((a) => a.author_installation_id).sort()).toEqual([
        REMOTE,
        null
      ])
    })

    it('merges each tag only into a same-author tag already in the database', async () => {
      const { newCaseId } = await importCaseArchive(archivePath)
      const evidence = getDb()
        .prepare("SELECT id, author_installation_id FROM tags WHERE lower(name) = 'evidence'")
        .all() as Array<{ id: string; author_installation_id: string | null }>
      // Still one tag per author: the import reused each, rather than adding
      // a third or folding the teammate's into the local one.
      expect(evidence.map((t) => t.author_installation_id).sort()).toEqual([REMOTE, null])
      const importedCapture = listCaptures(newCaseId).find((c) => c.url === taggedCaptureUrl)!
      expect(
        getTagsForCapture(importedCapture.id)
          .map((t) => t.id)
          .sort()
      ).toEqual(evidence.map((t) => t.id).sort())
    })

    // What a Birdbrain at Case Archive schema 8 wrote: no `created_at` on tags,
    // tag applications reduced to their two ids, pins without the sync columns.
    // The columns it lacks are filled as migration 39 fills them.
    it('still imports a version-8 archive, filling the columns it lacks', async () => {
      const without = (rows: unknown, keys: string[]) =>
        (rows as Record<string, unknown>[]).map((row) =>
          Object.fromEntries(Object.entries(row).filter(([key]) => !keys.includes(key)))
        )
      rewriteDataJson(archivePath, (d) => ({
        ...d,
        tags: without(d.tags, ['created_at']),
        captureTags: without(d.captureTags, [
          'author_installation_id',
          'version',
          'deleted_at',
          'row_signature'
        ]),
        annotationPins: without(d.annotationPins, [
          'author_installation_id',
          'version',
          'deleted_at',
          'row_signature'
        ])
      }))
      rewritePackageJson(archivePath, (h) => ({ ...h, schemaVersion: 8 }))
      closeDatabase()
      await initDatabase(':memory:')

      const { newCaseId, report } = await importCaseArchive(archivePath)
      expect(report.schemaVersion).toBe(8)
      expect(report.verification.overallValid).toBe(true)
      const imported = collectCaseData(newCaseId)
      expect(imported.tags.map((t) => t.created_at)).toEqual(
        imported.tags.map(() => UNDATED_TAG_CREATED_AT)
      )
      expect(
        sorted(imported.captureTags).map((r) => [r.author_installation_id, r.version])
      ).toEqual([
        [null, 0],
        [null, 0]
      ])
      expect(
        imported.annotationPins.map((p) => [p.author_installation_id, p.version, p.deleted_at])
      ).toEqual([
        [null, 0, null],
        [null, 0, null]
      ])
    })
  })
})

// #1813: a Case Archive carries a Derived File a verified chain signs for a
// parent row it holds, and the import restores it only when its bytes hash to
// the signed `outputHash`. Every derivation here is signed by hand over
// arbitrary bytes.
describe('caseArchive Derived Files (#1813)', () => {
  let tempDir: string
  let storageRoot: string
  let caseId: string
  let caseDir: string
  let archivePath: string
  let contentHash: string
  const captureId = 'capture-mhtml-1'
  const legacyId = 'capture-legacy-1'
  const documentId = 'document-1'
  const thumbnail = Buffer.from('thumbnail bytes the chain anchors')
  const thumbName = `files/derived/${captureId}_thumb.jpg`
  const mhtmlBuf = Buffer.from('<html>derived source</html>')

  beforeEach(async () => {
    tempDir = mkdtempSync(join(tmpdir(), 'bb-case-archive-derived-'))
    storageRoot = join(tempDir, 'captures')
    initStorage(storageRoot)
    await initDatabase(':memory:')
    resetInstallationId()
    initInstallationId(tempDir)
    resetSigningKey()
    await initSigningKey(tempDir, { confirmUnprotectedKey: () => true })
    initSettings(tempDir)
    updateSettings({ operatorName: 'Test Operator', operatorRole: '', operatorOrganization: '' })

    caseId = createCase({ name: 'Derived Case', description: '' }).id
    ensureCaseDir(caseId)
    caseDir = join(getStorageRoot(), caseId)
    initManifest(caseDir)
    writeFileSync(artifactPath(caseId, captureId, 'mhtml'), mhtmlBuf)
    contentHash = createHash('sha256').update(mhtmlBuf).digest('hex')
    const { index, entryHash } = appendManifestEntry(caseDir, {
      type: 'capture',
      captureId,
      caseId,
      url: 'https://example.com/derived',
      timestamp: '2026-04-05T12:00:00.000Z',
      contentHash,
      sizeBytes: mhtmlBuf.length,
      exhibitNumber: 1,
      operatorId: 'op-1',
      operatorName: 'Test Operator',
      toolVersion: '0.1.0'
    })
    insertCapture({
      id: captureId,
      caseId,
      url: 'https://example.com/derived',
      title: 'Derived',
      hash: contentHash,
      timestamp: '2026-04-05T12:00:00.000Z',
      format: 'mhtml',
      mhtmlPath: `${caseId}/${captureId}.mhtml`,
      sizeBytes: mhtmlBuf.length,
      manifestIndex: index,
      entryHash,
      exhibitNumber: 1
    })
    createNote({ caseId, captureId, title: 'Seen', body: 'On the page.' })
    archivePath = join(tempDir, 'derived.birdbrain')
  })

  afterEach(() => {
    closeDatabase()
    rmSync(tempDir, { recursive: true, force: true })
  })

  const sign = (params: Partial<Parameters<typeof signDerivedFile>[0]> = {}) =>
    signDerivedFile({
      caseId,
      parentExhibitId: captureId,
      parentContentHash: contentHash,
      bytes: thumbnail,
      ...params
    })

  const zipNames = (path = archivePath): string[] => [...readStoredZip(readFileSync(path)).keys()]

  // An archive with `name` holding `bytes`, its header repaired.
  const plant = (name: string, bytes: Buffer): void =>
    rewriteArchive(archivePath, (entries) => {
      entries.set(name, bytes)
    })

  const importEntry = (newCaseId: string): Record<string, unknown> =>
    readEntries(readFileSync(join(storageRoot, newCaseId, 'manifest.jsonl'), 'utf-8')).find(
      (e) => e.type === 'import'
    )!

  // What an override import of a hostile archive must leave behind: no
  // Derived File, and none of the import's own files replaced.
  function expectNothingRestored(newCaseId: string): void {
    const newCaseDir = join(storageRoot, newCaseId)
    expect(listDerivedFilesForCase(newCaseId)).toEqual([])
    const [row] = listCaptures(newCaseId).filter((capture) => capture.hash === contentHash)
    expect(readFileSync(join(newCaseDir, `${row.id}.mhtml`))).toEqual(mhtmlBuf)
    expect(verifyManifestChain(newCaseDir).valid).toBe(true)
    const idMap = JSON.parse(readFileSync(join(newCaseDir, 'import-id-map.json'), 'utf-8'))
    expect(
      createHash('sha256')
        .update(Buffer.from(canonicalStringify(idMap), 'utf-8'))
        .digest('hex')
    ).toBe(importEntry(newCaseId).idMapSha256)
  }

  it("restores a renamed Capture's thumbnail under the name its signed entry gives it", async () => {
    sign()
    await exportCaseArchive(caseId, archivePath)

    const { newCaseId } = await importCaseArchive(archivePath)

    const [row] = listCaptures(newCaseId)
    expect(row.id).not.toBe(captureId)
    const [restored] = listDerivedFilesForCase(newCaseId)
    expect(restored.exhibitId).toBe(row.id)
    expect(restored.path).toBe(join(newCaseId, `${captureId}_thumb.jpg`))
    expect(readFileSync(join(storageRoot, restored.path))).toEqual(thumbnail)
    expect((await verifyCaseDerivedFiles(newCaseId)).get(row.id)).toEqual([
      expect.objectContaining({ derivedFileId: restored.id, status: 'verified' })
    ])
  })

  // The thumbnail backfill re-records a row lost to a kill against the latest
  // entry for its file, so that is the one the source row names.
  it('restores a row against the latest of two entries that sign the same bytes', async () => {
    sign({ recordRow: false })
    const { index } = sign()
    await exportCaseArchive(caseId, archivePath)

    const { newCaseId } = await importCaseArchive(archivePath)

    const [row] = listCaptures(newCaseId)
    const [restored] = listDerivedFilesForCase(newCaseId)
    expect(restored.manifestSeq).toBe(index)
    expect(restored.manifestSeq).toBe(listDerivedFilesForCase(caseId)[0].manifestSeq)
    expect((await verifyCaseDerivedFiles(newCaseId)).get(row.id)).toEqual([
      expect.objectContaining({ derivedFileId: restored.id, status: 'verified' })
    ])
  })

  const idMapNames = (path = archivePath): string[] =>
    zipNames(path).filter((name) => name.startsWith('import-id-maps/'))

  // An archive of a renamed import carries that import's id map, which anchors
  // the restored thumbnail to the renamed row (#1017).
  it("carries a renamed Capture's restored thumbnail in an archive of that Case (#1017)", async () => {
    sign()
    await exportCaseArchive(caseId, archivePath)
    const { newCaseId: renamedCaseId } = await importCaseArchive(archivePath)
    expect(listDerivedFilesForCase(renamedCaseId)).toHaveLength(1)
    const again = join(tempDir, 'again.birdbrain')
    await exportCaseArchive(renamedCaseId, again)
    expect(zipNames(again)).toContain(thumbName)
    expect(idMapNames(again)).toEqual([
      `import-id-maps/${importEntry(renamedCaseId).idMapSha256}.json`
    ])
    const [renamed] = listCaptures(renamedCaseId)
    closeDatabase()
    await initDatabase(':memory:')

    const { newCaseId, report } = await importCaseArchive(again)

    expect(report.verification.overallValid).toBe(true)
    const [row] = listCaptures(newCaseId)
    expect(row.id).toBe(renamed.id)
    const [restored] = listDerivedFilesForCase(newCaseId)
    expect(restored).toMatchObject({
      exhibitId: row.id,
      path: join(newCaseId, `${captureId}_thumb.jpg`)
    })
    expect((await verifyCaseDerivedFiles(newCaseId)).get(row.id)).toEqual([
      expect.objectContaining({ derivedFileId: restored.id, status: 'verified' })
    ])
    const idMap = JSON.parse(
      readFileSync(join(storageRoot, newCaseId, 'import-id-map.json'), 'utf-8')
    )
    expect(idMap.remapped).toEqual({})
  })

  // A thumbnail the renamed Case signed itself names the row in its file name
  // and the capture entry's id as its parent, which is how the backfill signs
  // after a rename.
  it("carries a thumbnail signed after a rename under the capture entry's id (#1017)", async () => {
    await exportCaseArchive(caseId, archivePath)
    const { newCaseId: renamedCaseId } = await importCaseArchive(archivePath)
    const [row] = listCaptures(renamedCaseId)
    expect(row.id).not.toBe(captureId)
    signDerivedFile({
      caseId: renamedCaseId,
      parentExhibitId: captureId,
      parentContentHash: contentHash,
      bytes: thumbnail,
      outputPath: `${renamedCaseId}/${row.id}_thumb.jpg`,
      recordRow: false
    })
    const rowThumb = `files/derived/${row.id}_thumb.jpg`
    let archive = join(tempDir, 'hop-1.birdbrain')
    await exportCaseArchive(renamedCaseId, archive)
    expect(zipNames(archive)).toContain(rowThumb)

    for (const hop of [2, 3]) {
      closeDatabase()
      await initDatabase(':memory:')
      const { newCaseId, report } = await importCaseArchive(archive)
      expect(report.verification.overallValid).toBe(true)
      const [restored] = listDerivedFilesForCase(newCaseId)
      expect(restored).toMatchObject({
        exhibitId: row.id,
        path: join(newCaseId, `${row.id}_thumb.jpg`)
      })
      expect((await verifyCaseDerivedFiles(newCaseId)).get(row.id)).toEqual([
        expect.objectContaining({ derivedFileId: restored.id, status: 'verified' })
      ])
      archive = join(tempDir, `hop-${hop}.birdbrain`)
      await exportCaseArchive(newCaseId, archive)
      expect(zipNames(archive)).toContain(rowThumb)
    }
  })

  // The same thumbnail when every import runs on this installation, so the
  // next import renames the row again and the file keeps a name that is
  // neither the signed id nor the final row id.
  it('carries a thumbnail named for a row id a later import renamed again (#1017)', async () => {
    await exportCaseArchive(caseId, archivePath)
    const { newCaseId: renamedCaseId } = await importCaseArchive(archivePath)
    const [row] = listCaptures(renamedCaseId)
    signDerivedFile({
      caseId: renamedCaseId,
      parentExhibitId: captureId,
      parentContentHash: contentHash,
      bytes: thumbnail,
      outputPath: `${renamedCaseId}/${row.id}_thumb.jpg`,
      recordRow: false
    })
    const rowThumb = `files/derived/${row.id}_thumb.jpg`
    const second = join(tempDir, 'second.birdbrain')
    await exportCaseArchive(renamedCaseId, second)
    const { newCaseId: againCaseId } = await importCaseArchive(second)
    const [again] = listCaptures(againCaseId)
    expect(again.id).not.toBe(row.id)
    const third = join(tempDir, 'third.birdbrain')

    await exportCaseArchive(againCaseId, third)

    expect(zipNames(third)).toContain(rowThumb)
    closeDatabase()
    await initDatabase(':memory:')
    const { newCaseId, report } = await importCaseArchive(third)
    expect(report.verification.overallValid).toBe(true)
    const [restored] = listDerivedFilesForCase(newCaseId)
    expect(restored).toMatchObject({
      exhibitId: again.id,
      path: join(newCaseId, `${row.id}_thumb.jpg`)
    })
    expect((await verifyCaseDerivedFiles(newCaseId)).get(again.id)).toEqual([
      expect.objectContaining({ derivedFileId: restored.id, status: 'verified' })
    ])
  })

  // Only a carried map anchors that file, so without one it is unclaimed.
  it("fails a renamed thumbnail's archive whose carried maps were stripped", async () => {
    sign()
    await exportCaseArchive(caseId, archivePath)
    const { newCaseId: renamedCaseId } = await importCaseArchive(archivePath)
    const again = join(tempDir, 'again.birdbrain')
    await exportCaseArchive(renamedCaseId, again)
    rewriteArchive(again, (entries) => {
      for (const name of idMapNames(again)) entries.delete(name)
    })

    const { verification } = inspectCaseArchive(again)

    expect(verification).toMatchObject({
      chainValid: true,
      overallValid: false,
      artifactFailureCount: 1
    })
  })

  it("deletes a renamed Capture's restored thumbnail with it, and the source's stays", async () => {
    const { outputPath } = sign()
    await exportCaseArchive(caseId, archivePath)
    const { newCaseId } = await importCaseArchive(archivePath)
    const [row] = listCaptures(newCaseId)
    const restored = join(storageRoot, newCaseId, `${captureId}_thumb.jpg`)
    expect(existsSync(restored)).toBe(true)
    const lifecycle = createCaptureLifecycle({
      selectorLifecycle: createSelectorLifecycle({ emitRematched: () => {} })
    })

    expect(await lifecycle.delete(row.id)).toBe(true)

    expect(existsSync(restored)).toBe(false)
    expect(listDerivedFilesForCase(newCaseId)).toEqual([])
    expect(readFileSync(join(storageRoot, outputPath))).toEqual(thumbnail)
    expect(listDerivedFilesForCase(caseId)).toHaveLength(1)
    expect(findOrphans().fileOrphans).toEqual([])
  })

  // Both rules on one delete: the restored file goes with the renamed Capture
  // (#1813), and another member's row on it stays as signed (#1877).
  it("deletes a renamed Capture's restored thumbnail in a Shared Case, and keeps another member's row", async () => {
    sign()
    await exportCaseArchive(caseId, archivePath)
    const { newCaseId } = await importCaseArchive(archivePath)
    const [row] = listCaptures(newCaseId)
    const restored = join(storageRoot, newCaseId, `${captureId}_thumb.jpg`)
    expect(existsSync(restored)).toBe(true)
    getDb()
      .prepare("UPDATE cases SET shared_at = '2026-10-01T00:00:00.000Z' WHERE id = ?")
      .run(newCaseId)
    getDb()
      .prepare(
        `INSERT INTO annotations (capture_id, schema_version, shapes_json, image_width,
           image_height, updated_at, author_installation_id, version, row_signature)
         VALUES (?, 1, '[]', 640, 480, '2026-10-01T09:00:00.000Z', 'installation-remote', 3,
                 'sig-remote')`
      )
      .run(row.id)
    const lifecycle = createCaptureLifecycle({
      selectorLifecycle: createSelectorLifecycle({ emitRematched: () => {} })
    })

    expect(await lifecycle.delete(row.id)).toBe(true)

    expect(existsSync(restored)).toBe(false)
    expect(listDerivedFilesForCase(newCaseId)).toEqual([])
    expect(listDerivedFilesForCase(caseId)).toHaveLength(1)
    expect(
      getDb()
        .prepare(
          'SELECT capture_id, row_signature FROM annotations WHERE author_installation_id = ?'
        )
        .all('installation-remote')
    ).toEqual([{ capture_id: row.id, row_signature: 'sig-remote' }])
    expect(getDb().prepare('SELECT id, case_id FROM deleted_captures').all()).toEqual([
      { id: row.id, case_id: newCaseId }
    ])
  })

  // The same delete when only the first of two imports renamed the Capture: the
  // `deletion` entry names it through the carried map (#1017), and the rows on
  // it settle as on any Capture before the last import (#1877).
  it('deletes a Capture renamed at the first of two imports in a Shared Case (#1017, #1877)', async () => {
    sign()
    await exportCaseArchive(caseId, archivePath)
    const { newCaseId: renamedCaseId } = await importCaseArchive(archivePath)
    const [renamed] = listCaptures(renamedCaseId)
    expect(renamed.id).not.toBe(captureId)
    const again = join(tempDir, 'again.birdbrain')
    await exportCaseArchive(renamedCaseId, again)
    closeDatabase()
    await initDatabase(':memory:')
    const { newCaseId } = await importCaseArchive(again)
    const [row] = listCaptures(newCaseId)
    expect(row.id).toBe(renamed.id)
    const restored = join(storageRoot, newCaseId, `${captureId}_thumb.jpg`)
    expect(existsSync(restored)).toBe(true)
    getDb()
      .prepare("UPDATE cases SET shared_at = '2026-10-01T00:00:00.000Z' WHERE id = ?")
      .run(newCaseId)
    getDb()
      .prepare(
        `INSERT INTO annotations (capture_id, schema_version, shapes_json, image_width,
           image_height, updated_at, author_installation_id, version, row_signature)
         VALUES (?, 1, '[]', 640, 480, '2026-10-01T09:00:00.000Z', 'installation-remote', 3,
                 'sig-remote')`
      )
      .run(row.id)
    const lifecycle = createCaptureLifecycle({
      selectorLifecycle: createSelectorLifecycle({ emitRematched: () => {} })
    })

    expect(await lifecycle.delete(row.id)).toBe(true)

    expect(existsSync(restored)).toBe(false)
    const deletions = readEntries(
      readFileSync(join(storageRoot, newCaseId, 'manifest.jsonl'), 'utf-8')
    ).filter((entry) => entry.type === 'deletion')
    expect(deletions.map((entry) => entry.captureId)).toEqual([captureId])
    expect(
      getDb()
        .prepare(
          'SELECT capture_id, row_signature FROM annotations WHERE author_installation_id = ?'
        )
        .all('installation-remote')
    ).toEqual([{ capture_id: row.id, row_signature: 'sig-remote' }])
    expect(getDb().prepare('SELECT id, case_id FROM deleted_captures').all()).toEqual([
      { id: row.id, case_id: newCaseId }
    ])
  })

  // The id a Shared Case recorded as deleted counts as held (#1877), so the
  // import renames the row again, and the carried map composes with that
  // rename (#1017).
  it('composes a carried map with a rename onto an id a Shared Case deleted', async () => {
    sign()
    await exportCaseArchive(caseId, archivePath)
    const { newCaseId: renamedCaseId } = await importCaseArchive(archivePath)
    const [renamed] = listCaptures(renamedCaseId)
    const again = join(tempDir, 'again.birdbrain')
    await exportCaseArchive(renamedCaseId, again)
    getDb()
      .prepare("UPDATE cases SET shared_at = '2026-10-01T00:00:00.000Z' WHERE id = ?")
      .run(renamedCaseId)
    const lifecycle = createCaptureLifecycle({
      selectorLifecycle: createSelectorLifecycle({ emitRematched: () => {} })
    })
    expect(await lifecycle.delete(renamed.id)).toBe(true)

    const { newCaseId, report } = await importCaseArchive(again)

    expect(report.verification.overallValid).toBe(true)
    const [row] = listCaptures(newCaseId)
    expect([captureId, renamed.id]).not.toContain(row.id)
    const [restored] = listDerivedFilesForCase(newCaseId)
    expect(restored).toMatchObject({
      exhibitId: row.id,
      path: join(newCaseId, `${captureId}_thumb.jpg`)
    })
    expect((await verifyCaseDerivedFiles(newCaseId)).get(row.id)).toEqual([
      expect.objectContaining({ derivedFileId: restored.id, status: 'verified' })
    ])
  })

  // A derived_files row names a file the delete then moves, so a row's path
  // must not be able to reach a file this Capture does not own.
  describe("a delete leaves files its rows name but it doesn't own", () => {
    const lifecycle = () =>
      createCaptureLifecycle({
        selectorLifecycle: createSelectorLifecycle({ emitRematched: () => {} })
      })
    const strayBytes = Buffer.from('not this capture')
    const recordRow = (path: string): void => {
      insertDerivedFile({
        exhibitId: captureId,
        derivation: 'thumbnail',
        toolVersion: '0.1.0-derive',
        contentHash: 'f'.repeat(64),
        path,
        createdAt: '2026-10-01T09:00:00.000Z'
      })
    }

    it.each([
      ['in a subdirectory of the Case', (id: string) => `${id}/nested/stray-1_thumb.jpg`],
      ['in another Case', () => 'other-case/stray-1_thumb.jpg']
    ])('a path %s, whose name matches a flat file here', async (_, path) => {
      const stray = join(caseDir, 'stray-1_thumb.jpg')
      writeFileSync(stray, strayBytes)
      recordRow(path(caseId))

      expect(await lifecycle().delete(captureId)).toBe(true)

      expect(readFileSync(stray)).toEqual(strayBytes)
    })

    it('a name that is another Capture of this Case', async () => {
      const otherId = 'capture-other-1'
      writeFileSync(artifactPath(caseId, otherId, 'mhtml'), mhtmlBuf)
      insertCapture({
        id: otherId,
        caseId,
        url: 'https://example.com/other',
        title: 'Other',
        hash: contentHash,
        timestamp: '2026-04-05T12:05:00.000Z',
        format: 'mhtml',
        mhtmlPath: `${caseId}/${otherId}.mhtml`,
        sizeBytes: mhtmlBuf.length,
        exhibitNumber: 2
      })
      const otherThumb = join(caseDir, `${otherId}_thumb.jpg`)
      writeFileSync(otherThumb, strayBytes)
      recordRow(`${caseId}/${otherId}_thumb.jpg`)

      expect(await lifecycle().delete(captureId)).toBe(true)

      expect(readFileSync(otherThumb)).toEqual(strayBytes)
      expect(readFileSync(join(caseDir, `${otherId}.mhtml`))).toEqual(mhtmlBuf)
    })
  })

  it('still imports a version-10 archive, which carries no Derived Files', async () => {
    sign()
    await exportCaseArchive(caseId, archivePath)
    downgradeToVersion10(archivePath)
    expect(zipNames().some((name) => name.startsWith('files/derived/'))).toBe(false)
    closeDatabase()
    await initDatabase(':memory:')

    const { newCaseId, report } = await importCaseArchive(archivePath)

    expect(report.schemaVersion).toBe(10)
    expect(report.verification.overallValid).toBe(true)
    expect(listDerivedFilesForCase(newCaseId)).toEqual([])
    expect(existsSync(join(storageRoot, newCaseId, `${captureId}_thumb.jpg`))).toBe(false)
    expect(listCaptures(newCaseId).map((c) => c.id)).toEqual([captureId])
    expect(listNotes(newCaseId).map((n) => n.title)).toEqual(['Seen'])
  })

  it('fails a derived file whose bytes do not match its signed outputHash even with the header repaired, and restores nothing on override', async () => {
    sign()
    await exportCaseArchive(caseId, archivePath)
    plant(thumbName, Buffer.from('swapped thumbnail bytes'))

    const { verification } = inspectCaseArchive(archivePath)
    expect([verification.chainValid, verification.artifactFailureCount]).toEqual([true, 1])
    await expect(importCaseArchive(archivePath)).rejects.toThrow(/failed verification/i)

    const { newCaseId } = await importCaseArchive(archivePath, { overrideTamper: true })
    expectNothingRestored(newCaseId)
    expect(existsSync(join(storageRoot, newCaseId, `${captureId}_thumb.jpg`))).toBe(false)
    expect(importEntry(newCaseId).verificationResult).toMatchObject({
      overallValid: false,
      artifactFailureCount: 1
    })
  })

  it('fails a files/derived/ entry no verified derivation names', async () => {
    await exportCaseArchive(caseId, archivePath)
    plant('files/derived/stray.jpg', thumbnail)

    const { verification } = inspectCaseArchive(archivePath)
    expect([verification.chainValid, verification.artifactFailureCount]).toEqual([true, 1])

    const { newCaseId } = await importCaseArchive(archivePath, { overrideTamper: true })
    expectNothingRestored(newCaseId)
    expect(existsSync(join(storageRoot, newCaseId, 'stray.jpg'))).toBe(false)
  })

  it('does not carry a derived file no entry anchors', async () => {
    const path = `${caseId}/${captureId}_thumb.jpg`
    writeFileSync(join(storageRoot, path), thumbnail)
    insertDerivedFile({
      exhibitId: captureId,
      derivation: 'thumbnail',
      toolVersion: '0.1.0',
      contentHash: createHash('sha256').update(thumbnail).digest('hex'),
      path,
      createdAt: '2026-10-01T09:00:00.000Z',
      manifestSeq: null
    })
    await exportCaseArchive(caseId, archivePath)
    expect(zipNames()).not.toContain(thumbName)

    const { newCaseId } = await importCaseArchive(archivePath)
    expect(listDerivedFilesForCase(newCaseId)).toEqual([])
  })

  // The break is on the capture entry, so the derivation entry and the
  // thumbnail bytes still match and only the chain verdict refuses the file.
  it('restores no derived file from a chain that does not verify, even on override', async () => {
    sign()
    await exportCaseArchive(caseId, archivePath)
    expect(zipNames()).toContain(thumbName)
    rewriteArchive(archivePath, (entries) => {
      const lines = entries.get('manifest.jsonl')!.toString('utf-8').trim().split('\n')
      const edited = lines.map((line) => {
        const entry = JSON.parse(line)
        return entry.type === 'capture'
          ? JSON.stringify({ ...entry, url: 'https://example.com/edited' })
          : line
      })
      entries.set('manifest.jsonl', Buffer.from(edited.join('\n') + '\n'))
    })
    expect(inspectCaseArchive(archivePath).verification.chainValid).toBe(false)

    const { newCaseId } = await importCaseArchive(archivePath, { overrideTamper: true })
    expect(listDerivedFilesForCase(newCaseId)).toEqual([])
    expect(existsSync(join(storageRoot, newCaseId, `${captureId}_thumb.jpg`))).toBe(false)
  })

  it.each([
    ['the id map', (id: string) => `${id}/import-id-map.json`, 'import-id-map.json'],
    [
      'a carried id map',
      (id: string) => `${id}/import-id-maps/${'a'.repeat(64)}.json`,
      `import-id-maps/${'a'.repeat(64)}.json`
    ],
    ['the manifest', (id: string) => `${id}/manifest.jsonl`, 'manifest.jsonl'],
    [
      "a member's chain",
      (id: string) => `${id}/manifest.installation-peer-0001.jsonl`,
      'manifest.installation-peer-0001.jsonl'
    ],
    [
      'a lineage chain',
      (id: string) => `${id}/lineage/source/manifest.installation-peer-0001.jsonl`,
      'lineage/source/manifest.installation-peer-0001.jsonl'
    ],
    ['the Staging Pool', (id: string) => `${id}/staging/x.png`, 'staging/x.png'],
    ['the roster', (id: string) => `${id}/members.json`, 'members.json'],
    ["a Capture's bytes", (id: string) => `${id}/${captureId}.mhtml`, `${captureId}.mhtml`],
    ['a single segment', () => `${captureId}_thumb.jpg`, `${captureId}_thumb.jpg`],
    ['the storage root', () => `/${captureId}_thumb.jpg`, `${captureId}_thumb.jpg`],
    ['the working directory', () => `./${captureId}_thumb.jpg`, `${captureId}_thumb.jpg`],
    [
      'an NTFS stream of another name',
      (id: string) => `${id}/${legacyId}_thumb.jpg::$DATA`,
      `${legacyId}_thumb.jpg::$DATA`
    ]
  ])('never writes a derived file a signed path aims at %s', async (_, outputPath, planted) => {
    sign({ outputPath: outputPath(caseId), writeFile: false, recordRow: false })
    await exportCaseArchive(caseId, archivePath)
    expect(zipNames().some((name) => name.startsWith('files/derived/'))).toBe(false)
    plant(`files/derived/${planted}`, thumbnail)

    const { verification } = inspectCaseArchive(archivePath)
    expect([verification.chainValid, verification.artifactFailureCount]).toEqual([true, 1])

    const { newCaseId } = await importCaseArchive(archivePath, { overrideTamper: true })
    expectNothingRestored(newCaseId)
    expect(existsSync(join(storageRoot, 'outside.jpg'))).toBe(false)
    expect(existsSync(join(tempDir, 'outside.jpg'))).toBe(false)
    expect(existsSync(join(storageRoot, newCaseId, `${captureId}_thumb.jpg`))).toBe(false)
  })

  // The archive reader refuses an entry name that climbs, so a climb is only
  // reachable here, from the source's own chain.
  it.each([
    ['a parent directory', (id: string) => `${id}/../outside.jpg`],
    ['a backslash climb', (id: string) => `${id}\\..\\outside.jpg`]
  ])(
    'exports a readable archive when a signed derivation path climbs out of the Case through %s',
    async (_, outputPath) => {
      writeFileSync(join(storageRoot, 'outside.jpg'), thumbnail)
      sign({ outputPath: outputPath(caseId), writeFile: false, recordRow: false })

      await exportCaseArchive(caseId, archivePath)

      expect(zipNames().some((name) => name.startsWith('files/derived/'))).toBe(false)
      expect(inspectCaseArchive(archivePath).verification.overallValid).toBe(true)
    }
  )

  it.each([
    ['missing', false],
    ['a directory', true]
  ])('carries nothing for an anchored path that is %s at the source', async (_, directory) => {
    const { outputPath } = sign({ writeFile: false, recordRow: false })
    if (directory) mkdirSync(join(storageRoot, outputPath))

    await exportCaseArchive(caseId, archivePath)

    expect(zipNames()).not.toContain(thumbName)
    const { newCaseId, report } = await importCaseArchive(archivePath)
    expect(report.verification.overallValid).toBe(true)
    expect(listDerivedFilesForCase(newCaseId)).toEqual([])
  })

  it('restores no derived file for a parent the archive does not carry', async () => {
    const outputPath = `${caseId}/not-in-archive_thumb.jpg`
    sign({ parentExhibitId: 'not-in-archive', outputPath, recordRow: false })
    await exportCaseArchive(caseId, archivePath)
    expect(zipNames().some((name) => name.startsWith('files/derived/'))).toBe(false)
    expect(inspectCaseArchive(archivePath).verification.overallValid).toBe(true)
    plant('files/derived/not-in-archive_thumb.jpg', thumbnail)

    expect(inspectCaseArchive(archivePath).verification.artifactFailureCount).toBe(1)
    const { newCaseId } = await importCaseArchive(archivePath, { overrideTamper: true })
    expectNothingRestored(newCaseId)
    expect(existsSync(join(storageRoot, newCaseId, 'not-in-archive_thumb.jpg'))).toBe(false)
  })

  it.each([
    ['two parents', [captureId, legacyId], ['sub/shared_thumb.jpg', 'sub/shared_thumb.jpg']],
    [
      "two parents, at one parent's thumbnail name",
      [captureId, legacyId],
      [`${captureId}_thumb.jpg`, `${captureId}_thumb.jpg`]
    ],
    [
      'two spellings differing only in case',
      [captureId, captureId],
      ['sub/Thumb.jpg', 'sub/thumb.jpg']
    ]
  ])('refuses a derived path claimed by %s', async (_, parents, names) => {
    insertCapture({
      id: legacyId,
      caseId,
      url: 'https://legacy.example.com',
      title: 'Legacy',
      hash: 'y'.repeat(64),
      timestamp: '2026-04-04T12:00:00.000Z'
    })
    for (const [i, parent] of parents.entries()) {
      sign({ parentExhibitId: parent, outputPath: `${caseId}/${names[i]}`, recordRow: false })
    }
    await exportCaseArchive(caseId, archivePath)
    expect(zipNames().some((name) => name.startsWith('files/derived/'))).toBe(false)
    plant(`files/derived/${names[1]}`, thumbnail)

    expect(inspectCaseArchive(archivePath).verification.artifactFailureCount).toBe(1)
    const { newCaseId } = await importCaseArchive(archivePath, { overrideTamper: true })
    expectNothingRestored(newCaseId)
  })

  // That name is the other Capture's: its backfill would write over the file,
  // under any spelling on a filesystem that folds case.
  it.each([
    ['its own spelling', (id: string) => `${id}_thumb.jpg`],
    ['another case', (id: string) => `${id.toUpperCase()}_THUMB.JPG`]
  ])(
    "neither carries nor restores a derived file named as another Capture's thumbnail, in %s",
    async (_, spell) => {
      insertCapture({
        id: legacyId,
        caseId,
        url: 'https://legacy.example.com',
        title: 'Legacy',
        hash: 'y'.repeat(64),
        timestamp: '2026-04-04T12:00:00.000Z'
      })
      const name = spell(legacyId)
      sign({ outputPath: `${caseId}/${name}`, recordRow: false })
      await exportCaseArchive(caseId, archivePath)
      expect(zipNames()).not.toContain(`files/derived/${name}`)
      expect(inspectCaseArchive(archivePath).verification.overallValid).toBe(true)
      plant(`files/derived/${name}`, thumbnail)

      expect(inspectCaseArchive(archivePath).verification.artifactFailureCount).toBe(1)
      const { newCaseId } = await importCaseArchive(archivePath, { overrideTamper: true })
      expectNothingRestored(newCaseId)
      expect(existsSync(join(storageRoot, newCaseId, name))).toBe(false)
    }
  )

  it('neither carries nor restores a derived file at the thumbnail of a Capture whose id differs only in case', async () => {
    const upperId = captureId.toUpperCase()
    insertCapture({
      id: upperId,
      caseId,
      url: 'https://upper.example.com',
      title: 'Upper',
      hash: 'y'.repeat(64),
      timestamp: '2026-04-04T12:00:00.000Z'
    })
    const name = `${captureId}_thumb.jpg`
    sign({ parentExhibitId: upperId, outputPath: `${caseId}/${name}`, recordRow: false })
    await exportCaseArchive(caseId, archivePath)
    expect(zipNames()).not.toContain(`files/derived/${name}`)
    expect(inspectCaseArchive(archivePath).verification.overallValid).toBe(true)
    plant(`files/derived/${name}`, thumbnail)

    expect(inspectCaseArchive(archivePath).verification.artifactFailureCount).toBe(1)
    const { newCaseId } = await importCaseArchive(archivePath, { overrideTamper: true })
    expectNothingRestored(newCaseId)
    expect(existsSync(join(storageRoot, newCaseId, name))).toBe(false)
  })

  it('leaves behind a source derived file whose bytes no longer match, and the archive still verifies', async () => {
    const { outputPath } = sign()
    writeFileSync(join(storageRoot, outputPath), 'redrawn by another build')

    await exportCaseArchive(caseId, archivePath)

    expect(zipNames()).not.toContain(thumbName)
    expect(inspectCaseArchive(archivePath).verification.overallValid).toBe(true)
    const { newCaseId } = await importCaseArchive(archivePath)
    expect(listDerivedFilesForCase(newCaseId)).toEqual([])
  })

  it('rejects a truncated archive that carries derived files before writing anything', async () => {
    sign()
    await exportCaseArchive(caseId, archivePath)
    expect(zipNames()).toContain(thumbName)
    const bytes = readFileSync(archivePath)
    writeFileSync(archivePath, bytes.subarray(0, bytes.length - 40))
    const dirsBefore = readdirSync(storageRoot).sort()
    const casesBefore = getDb().prepare('SELECT id FROM cases').all()

    expect(() => inspectCaseArchive(archivePath)).toThrow(/not a valid Birdbrain archive/i)
    await expect(importCaseArchive(archivePath)).rejects.toThrow(/not a valid Birdbrain archive/i)

    expect(readdirSync(storageRoot).sort()).toEqual(dirsBefore)
    expect(getDb().prepare('SELECT id FROM cases').all()).toEqual(casesBefore)
  })

  it('aborts and cleans up when a derived path collides with a file the import staged', async () => {
    const pdf = Buffer.from('%PDF-1.7 statement')
    mkdirSync(join(caseDir, 'documents'), { recursive: true })
    writeFileSync(join(caseDir, 'documents', `${documentId}.pdf`), pdf)
    getDb()
      .prepare(
        `INSERT INTO exhibits (id, case_id, kind, origin, exhibit_number, name, content_hash,
           path, size_bytes, committed_at) VALUES (?, ?, 'document', 'manual-upload', 2, ?, ?, ?, ?, ?)`
      )
      .run(
        documentId,
        caseId,
        'statement.pdf',
        createHash('sha256').update(pdf).digest('hex'),
        `${caseId}/documents/${documentId}.pdf`,
        pdf.length,
        '2026-04-05T12:00:00.000Z'
      )
    // Signed over the document's own path, so the exporter refuses to carry it.
    sign({
      outputPath: `${caseId}/documents/${documentId}.pdf`,
      bytes: pdf,
      writeFile: false,
      recordRow: false
    })
    await exportCaseArchive(caseId, archivePath)
    expect(zipNames().some((name) => name.startsWith('files/derived/'))).toBe(false)
    // A data.json path that disagrees with where the zip name stages the file
    // takes the document's own path out of the import's owned set.
    rewriteArchive(archivePath, (entries) => {
      const data = JSON.parse(entries.get('data.json')!.toString('utf-8'))
      data.exhibits = data.exhibits.map((row: Record<string, unknown>) =>
        row.id === documentId ? { ...row, path: `${caseId}/documents/elsewhere.pdf` } : row
      )
      entries.set('data.json', Buffer.from(JSON.stringify(data, null, 2)))
      entries.set(`files/derived/documents/${documentId}.pdf`, pdf)
    })
    expect(inspectCaseArchive(archivePath).verification.overallValid).toBe(true)
    // Another installation, so the document keeps its id and its staged name.
    closeDatabase()
    await initDatabase(':memory:')
    const dirsBefore = readdirSync(storageRoot).sort()
    const casesBefore = getDb().prepare('SELECT id FROM cases').all()

    await expect(importCaseArchive(archivePath)).rejects.toThrow(
      /derived file path collides with an imported file/
    )

    expect(readdirSync(storageRoot).sort()).toEqual(dirsBefore)
    expect(getDb().prepare('SELECT id FROM cases').all()).toEqual(casesBefore)
  })
})

// The import's id map holds exactly this import's own renames (#1813 review).
// Reading an earlier import's rename off unsigned data.json rows would change
// what an old archive verifies as, and would let two same-hash rows trade
// signed provenance. An earlier import's renames travel only as that import's
// own map, carried in the archive and checked against its signed entry (#1017).
describe("an import's id map holds only its own renames", () => {
  let tempDir: string
  let storageRoot: string

  beforeEach(async () => {
    tempDir = mkdtempSync(join(tmpdir(), 'bb-case-archive-id-map-'))
    storageRoot = join(tempDir, 'captures')
    initStorage(storageRoot)
    await initDatabase(':memory:')
    resetInstallationId()
    initInstallationId(tempDir)
    resetSigningKey()
    await initSigningKey(tempDir, { confirmUnprotectedKey: () => true })
    initSettings(tempDir)
    updateSettings({ operatorName: 'Test Operator', operatorRole: '', operatorOrganization: '' })
  })

  afterEach(() => {
    closeDatabase()
    rmSync(tempDir, { recursive: true, force: true })
  })

  const lifecycle = () =>
    createCaptureLifecycle({
      selectorLifecycle: createSelectorLifecycle({ emitRematched: () => {} }),
      fetchTlsCertChain: async () => null
    })
  const remappedIn = (caseId: string): unknown =>
    JSON.parse(readFileSync(join(storageRoot, caseId, 'import-id-map.json'), 'utf-8')).remapped
  const freshCase = (name: string): string => {
    const id = createCase({ name, description: '' }).id
    ensureCaseDir(id)
    initManifest(join(getStorageRoot(), id))
    return id
  }
  const sha = (bytes: Buffer | string): string => createHash('sha256').update(bytes).digest('hex')
  const chainOf = (caseId: string): Record<string, unknown>[] =>
    readEntries(readFileSync(join(storageRoot, caseId, 'manifest.jsonl'), 'utf-8'))
  const importsOf = (caseId: string): Record<string, unknown>[] =>
    chainOf(caseId).filter((entry) => entry.type === 'import')
  const carriedDir = (caseId: string): string => join(storageRoot, caseId, 'import-id-maps')
  const carriedName = (digest: string): string => `import-id-maps/${digest}.json`
  const idMapEntries = (archive: string): Map<string, Buffer> =>
    new Map(
      [...readStoredZip(readFileSync(archive))].filter(([name]) =>
        name.startsWith('import-id-maps/')
      )
    )
  const freshDatabase = async (): Promise<void> => {
    closeDatabase()
    await initDatabase(':memory:')
  }

  async function ingest(caseId: string, name = 'origin'): Promise<string> {
    const payload = `<html><body>${name}</body></html>`
    const { capture } = await ingestMhtmlCapture({
      caseId,
      url: `https://example.com/${name}`,
      title: name,
      timestamp: '2026-09-02T10:00:00.000Z',
      stream: Readable.from([Buffer.from(payload)]) as unknown as ReadableStream<Uint8Array>,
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
    return capture.id
  }

  // A Capture and a PDF begun here, exported and imported on this installation
  // while the original is still here, so the import renames both rows, then
  // that renamed Case exported again.
  async function renamedTwice(): Promise<{
    captureId: string
    renamedCaseId: string
    renamedCaptureId: string
    renamedDocumentId: string
    archive: string
  }> {
    const caseId = freshCase('Origin')
    const captureId = await ingest(caseId)
    const pdf = join(tempDir, 'doc.pdf')
    writeFileSync(pdf, '%PDF-1.7\n% doc\n%%EOF\n')
    const [staged] = await uploadToStaging(caseId, [pdf])
    const {
      outcomes: [outcome]
    } = await commitStagedFiles(caseId, [staged.id])
    if (outcome.status !== 'committed') throw new Error(`commit: ${outcome.status}`)
    const first = join(tempDir, 'first.birdbrain')
    await exportCaseArchive(caseId, first)
    const { newCaseId: renamedCaseId } = await importCaseArchive(first)
    const [renamed] = listCaptures(renamedCaseId)
    const renamedDoc = listExhibits(renamedCaseId).find((row) => row.kind !== 'capture')!
    expect(renamed.id).not.toBe(captureId)
    expect(renamedDoc.id).not.toBe(outcome.exhibitId)
    const archive = join(tempDir, 'second.birdbrain')
    await exportCaseArchive(renamedCaseId, archive)
    return {
      captureId,
      renamedCaseId,
      renamedCaptureId: renamed.id,
      renamedDocumentId: renamedDoc.id,
      archive
    }
  }

  const deletionIn = (caseId: string): Record<string, unknown> =>
    chainOf(caseId).find((entry) => entry.type === 'deletion')!

  // What main gives a Case imported twice: the first import's renames are
  // lost, so the renamed document and Capture are refused their entries, and
  // a delete of the Capture refuses rather than sign its row id (ADR-0059).
  async function expectBoundAsMain(
    newCaseId: string,
    { renamedCaptureId, renamedDocumentId }: { renamedCaptureId: string; renamedDocumentId: string }
  ): Promise<void> {
    expect(remappedIn(newCaseId)).toEqual({})
    expect(existsSync(carriedDir(newCaseId))).toBe(false)
    const doc = listExhibits(newCaseId).find((row) => row.kind !== 'capture')!
    expect(doc.id).toBe(renamedDocumentId)
    expect(await verifyExhibit(newCaseId, doc.id, undefined, { record: false })).toMatchObject({
      status: 'chain-broken',
      reason: 'Exhibit not anchored in manifest chain'
    })
    const [row] = listCaptures(newCaseId)
    expect(row.id).toBe(renamedCaptureId)
    expect(await lifecycle().duplicate(row.id)).toEqual({
      status: 'rejected',
      reason: 'not_verified',
      detail: 'entry-mismatch'
    })
    await expect(lifecycle().delete(row.id)).rejects.toEqual(new UnconfirmedExhibitIdError(row.id))
    expect(chainOf(newCaseId).some((entry) => entry.type === 'deletion')).toBe(false)
  }

  // A row renamed at the first import binds to its entries after the second.
  async function expectBoundThroughCarriedMap(newCaseId: string, captureId: string): Promise<void> {
    const doc = listExhibits(newCaseId).find((row) => row.kind !== 'capture')!
    expect(await verifyExhibit(newCaseId, doc.id, undefined, { record: false })).toMatchObject({
      status: 'verified'
    })
    const [row] = listCaptures(newCaseId)
    expect(await lifecycle().duplicate(row.id)).toMatchObject({ status: 'duplicated' })
    expect(await lifecycle().delete(row.id)).toBe(true)
    expect(deletionIn(newCaseId).captureId).toBe(captureId)
  }

  it('binds a Case imported twice through the id map its archive carries (#1017)', async () => {
    const { captureId, renamedCaseId, renamedCaptureId, archive } = await renamedTwice()
    const [first] = importsOf(renamedCaseId)
    const name = carriedName(first.idMapSha256 as string)
    expect([...idMapEntries(archive).keys()]).toEqual([name])
    await freshDatabase()

    const { newCaseId, report } = await importCaseArchive(archive)

    expect(report.schemaVersion).toBe(CASE_ARCHIVE_SCHEMA_VERSION)
    expect(report.verification.overallValid).toBe(true)
    expect(remappedIn(newCaseId)).toEqual({})
    expect(readFileSync(join(storageRoot, newCaseId, name))).toEqual(
      idMapEntries(archive).get(name)
    )
    expect(listCaptures(newCaseId)[0].id).toBe(renamedCaptureId)
    await expectBoundThroughCarriedMap(newCaseId, captureId)
  })

  it('imports a version-11 archive of a Case imported twice as main does', async () => {
    const renamed = await renamedTwice()
    downgradeToVersion11(renamed.archive)
    expect(idMapEntries(renamed.archive).size).toBe(0)
    await freshDatabase()

    const { newCaseId, report } = await importCaseArchive(renamed.archive)

    expect(report.schemaVersion).toBe(11)
    expect(report.verification.overallValid).toBe(true)
    await expectBoundAsMain(newCaseId, renamed)
  })

  it('imports a version-10 archive of a Case imported twice as main does', async () => {
    const renamed = await renamedTwice()
    downgradeToVersion10(renamed.archive)
    await freshDatabase()

    const { newCaseId, report } = await importCaseArchive(renamed.archive)

    expect(report.schemaVersion).toBe(10)
    expect(report.verification.overallValid).toBe(true)
    await expectBoundAsMain(newCaseId, renamed)
  })

  // A version-11 archive carries no map, so the first import's renames are
  // lost, but a Capture only the newest import renamed still binds through
  // that import's own map, as on main.
  it('binds a Capture only the newest import renamed, from a version-11 archive', async () => {
    const caseId = freshCase('Origin')
    await ingest(caseId)
    const first = join(tempDir, 'first.birdbrain')
    await exportCaseArchive(caseId, first)
    const { newCaseId: renamedCaseId } = await importCaseArchive(first)
    const later = await ingest(renamedCaseId, 'later')
    const archive = join(tempDir, 'second.birdbrain')
    await exportCaseArchive(renamedCaseId, archive)
    downgradeToVersion11(archive)

    const { newCaseId } = await importCaseArchive(archive)

    const row = listCaptures(newCaseId).find((c) => c.url === 'https://example.com/later')!
    expect(row.id).not.toBe(later)
    expect(remappedIn(newCaseId)).toMatchObject({ [later]: row.id })
    expect(await lifecycle().duplicate(row.id)).toMatchObject({ status: 'duplicated' })
  })

  // The header is unsigned, so neither its version nor its Case id may change
  // which maps count or what they compose to.
  it('composes the same rename whatever the unsigned header says', async () => {
    const { captureId, renamedCaseId, archive } = await renamedTwice()
    const [origin] = importsOf(renamedCaseId)
    for (const edit of [
      (header: Record<string, unknown>) => ({ ...header, schemaVersion: 11 }),
      (header: Record<string, unknown>) => ({
        ...header,
        case: { ...(header.case as object), id: origin.sourceCaseId }
      }),
      (header: Record<string, unknown>) => ({
        ...header,
        case: { ...(header.case as object), id: 'a-case-nobody-signed' }
      })
    ]) {
      rewritePackageJson(archive, edit)
      await freshDatabase()

      const { newCaseId, report } = await importCaseArchive(archive)

      expect(report.verification.overallValid).toBe(true)
      expect(readdirSync(carriedDir(newCaseId))).toHaveLength(1)
      await expectBoundThroughCarriedMap(newCaseId, captureId)
    }
  })

  it('carries the own id map as the canonical bytes its import entry hashes', async () => {
    const { renamedCaseId, archive } = await renamedTwice()
    const [[name, bytes]] = [...idMapEntries(archive)]
    const [own] = importsOf(renamedCaseId)

    expect(name).toBe(carriedName(own.idMapSha256 as string))
    expect(sha(bytes)).toBe(own.idMapSha256)
    const onDisk = readFileSync(join(storageRoot, renamedCaseId, 'import-id-map.json'), 'utf-8')
    expect(bytes.toString('utf-8')).toBe(canonicalStringify(JSON.parse(onDisk)))
  })

  it("carries an imported Case's own and received id maps", async () => {
    const { archive } = await renamedTwice()
    await freshDatabase()
    const { newCaseId } = await importCaseArchive(archive)
    const again = join(tempDir, 'third.birdbrain')

    await exportCaseArchive(newCaseId, again)

    const carried = idMapEntries(again)
    const digests = importsOf(newCaseId).map((entry) => entry.idMapSha256 as string)
    expect(digests).toHaveLength(2)
    expect([...carried.keys()].sort()).toEqual(digests.map(carriedName).sort())
    for (const [name, bytes] of carried) expect(carriedName(sha(bytes))).toBe(name)
    expect(inspectCaseArchive(again).verification.overallValid).toBe(true)
  })

  it('exports no id map for a Case no import created', async () => {
    const caseId = freshCase('Native')
    await ingest(caseId)
    const archive = join(tempDir, 'native.birdbrain')

    await exportCaseArchive(caseId, archive)

    expect(idMapEntries(archive).size).toBe(0)
    await freshDatabase()
    const { newCaseId } = await importCaseArchive(archive)
    expect(existsSync(carriedDir(newCaseId))).toBe(false)
  })

  it('leaves behind an id map file its own check refuses', async () => {
    const { renamedCaseId } = await renamedTwice()
    const unsigned = canonicalStringify({ sourceCaseId: 'a', caseId: 'b', remapped: {} })
    mkdirSync(carriedDir(renamedCaseId))
    writeFileSync(join(carriedDir(renamedCaseId), `${sha(unsigned)}.json`), unsigned)
    writeFileSync(join(carriedDir(renamedCaseId), `${'0'.repeat(64)}.json`), unsigned)
    mkdirSync(join(carriedDir(renamedCaseId), `${'1'.repeat(64)}.json`))
    const archive = join(tempDir, 'planted.birdbrain')

    await exportCaseArchive(renamedCaseId, archive)

    expect([...idMapEntries(archive).keys()]).toEqual([
      carriedName(importsOf(renamedCaseId)[0].idMapSha256 as string)
    ])
    expect(inspectCaseArchive(archive).verification.overallValid).toBe(true)
  })

  it('stages no carried id map from an archive whose chain does not verify', async () => {
    const { archive } = await renamedTwice()
    rewriteArchive(archive, (entries) => {
      const lines = entries.get('manifest.jsonl')!.toString('utf-8').trim().split('\n')
      const edited = lines.map((line) => {
        const entry = JSON.parse(line)
        return entry.type === 'capture'
          ? JSON.stringify({ ...entry, url: 'https://example.com/edited' })
          : line
      })
      entries.set('manifest.jsonl', Buffer.from(edited.join('\n') + '\n'))
    })
    expect(inspectCaseArchive(archive).verification.chainValid).toBe(false)
    await freshDatabase()

    const { newCaseId } = await importCaseArchive(archive, { overrideTamper: true })

    expect(existsSync(carriedDir(newCaseId))).toBe(false)
  })

  // Captures with identical bytes, each with its own signed entry.
  function sameHashCase(name: string, ids: string[]): { caseId: string; caseDir: string } {
    const caseId = freshCase(name)
    const caseDir = join(getStorageRoot(), caseId)
    for (const id of ids) appendCapture(caseId, caseDir, id, id)
    return { caseId, caseDir }
  }

  const samePage = Buffer.from('<html>same bytes</html>')

  // A signed `capture` entry naming `entryId`, and a row `rowId` at its index.
  function appendCapture(caseId: string, caseDir: string, entryId: string, rowId: string): number {
    const hash = sha(samePage)
    const url = `https://${entryId}.example`
    writeFileSync(join(caseDir, `${rowId}.mhtml`), samePage)
    const { index, entryHash } = appendManifestEntry(caseDir, {
      type: 'capture',
      captureId: entryId,
      caseId,
      url,
      timestamp: '2026-04-05T12:00:00.000Z',
      contentHash: hash,
      sizeBytes: samePage.length,
      operatorId: 'op-1',
      operatorName: 'Test Operator',
      toolVersion: '0.1.0'
    })
    insertCapture({
      id: rowId,
      caseId,
      url,
      title: url,
      hash,
      timestamp: '2026-04-05T12:00:00.000Z',
      format: 'mhtml',
      mhtmlPath: `${caseId}/${rowId}.mhtml`,
      sizeBytes: samePage.length,
      manifestIndex: index,
      entryHash
    })
    return index
  }

  // An `import` entry signed with this installation's key over any map bytes,
  // as a hostile exporter holding every key before the real import can sign.
  function signImport(
    caseDir: string,
    text: string,
    { caseId = 'c-forged', sourceCaseId = 's-forged' } = {}
  ): [string, string] {
    appendManifestEntry(caseDir, {
      type: 'import',
      caseId,
      sourceCaseId,
      sourceInstallationId: 'installation-forged',
      sourcePublicKeyPem: getPublicKeyPem(),
      packageHash: 'f'.repeat(64),
      idMapSha256: sha(text),
      verificationResult: {
        overallValid: true,
        chainValid: true,
        artifactCount: 1,
        artifactFailureCount: 0,
        captureCount: 1,
        captureHashFailureCount: 0
      },
      timestamp: '2026-04-05T12:30:00.000Z',
      operatorId: 'op-1',
      operatorName: 'Forger',
      toolVersion: '0.1.0'
    })
    return [carriedName(sha(text)), text]
  }

  const mapText = (
    remapped: Record<string, string>,
    caseId = 'c-forged',
    sourceCaseId = 's-forged'
  ): string => canonicalStringify({ sourceCaseId, caseId, remapped })

  // Moves data.json's rows: `edit` gets each capture and exhibit row by id.
  const editRows = (
    entries: Map<string, Buffer>,
    edit: (rows: Array<Record<string, unknown>>, kind: 'captures' | 'exhibits') => unknown[]
  ): void => {
    const data = JSON.parse(entries.get('data.json')!.toString('utf-8'))
    data.captures = edit(data.captures, 'captures')
    data.exhibits = edit(data.exhibits, 'exhibits')
    entries.set('data.json', Buffer.from(JSON.stringify(data, null, 2)))
  }
  const indexField = (kind: 'captures' | 'exhibits'): string =>
    kind === 'captures' ? 'manifest_index' : 'manifest_seq'

  it('accepts and stages a self-signed map that renames only ids no entry signs', async () => {
    const { caseId, caseDir } = sameHashCase('Fresh', ['x1'])
    const [name, text] = signImport(caseDir, mapText({ gone: 'fresh-id' }))
    const archive = join(tempDir, 'fresh.birdbrain')
    await exportCaseArchive(caseId, archive)
    rewriteArchive(archive, (entries) => {
      entries.set(name, Buffer.from(text))
    })
    expect(inspectCaseArchive(archive).verification.overallValid).toBe(true)
    await freshDatabase()

    const { newCaseId } = await importCaseArchive(archive)

    expect(readFileSync(join(storageRoot, newCaseId, name), 'utf-8')).toBe(text)
  })

  it.each<[string, (caseDir: string) => Array<[string, string]>, number, { truncate?: boolean }?]>([
    ['matches no signed import entry', () => [[carriedName(sha(mapText({}))), mapText({})]], 1],
    [
      'is a second map for an import that has one',
      (caseDir) => {
        const other = mapText({ b: 'fresh-2' })
        return [signImport(caseDir, mapText({ a: 'fresh-1' })), [carriedName(sha(other)), other]]
      },
      2
    ],
    [
      'is named for bytes it does not hold',
      (caseDir) => [[signImport(caseDir, mapText({ a: 'fresh-1' }))[0], mapText({ a: 'other' })]],
      1
    ],
    [
      'is pretty JSON, whose canonical form its entry does not hash',
      (caseDir) => [
        signImport(
          caseDir,
          JSON.stringify({ sourceCaseId: 's-forged', caseId: 'c-forged', remapped: {} }, null, 2)
        )
      ],
      1
    ],
    [
      'names another case than its entry',
      (caseDir) => [signImport(caseDir, mapText({}, 'c-other'))],
      1
    ],
    [
      'renames two ids onto one',
      (caseDir) => [signImport(caseDir, mapText({ a: 'v', b: 'v' }))],
      1
    ],
    [
      'renames onto a key of its own map',
      (caseDir) => [signImport(caseDir, mapText({ a: 'b', b: 'c' }))],
      1
    ],
    [
      "renames onto a signed capture's id",
      (caseDir) => [signImport(caseDir, mapText({ a: 'x1' }))],
      1
    ],
    [
      'repeats a value another carried map holds',
      (caseDir) => [
        signImport(caseDir, mapText({ a: 'v' }, 'c-1'), { caseId: 'c-1' }),
        signImport(caseDir, mapText({ b: 'v' }, 'c-2', 'c-1'), {
          caseId: 'c-2',
          sourceCaseId: 'c-1'
        })
      ],
      2
    ],
    [
      'belongs to an import a truncated chain no longer holds',
      (caseDir) => [signImport(caseDir, mapText({ a: 'fresh-1' }))],
      1,
      { truncate: true }
    ]
  ])('fails a carried id map that %s, and stages none', async (_, plant, count, opts) => {
    const { caseId, caseDir } = sameHashCase('Forged', ['x1'])
    const planted = plant(caseDir)
    const archive = join(tempDir, 'forged.birdbrain')
    await exportCaseArchive(caseId, archive)
    rewriteArchive(archive, (entries) => {
      for (const [name, text] of planted) entries.set(name, Buffer.from(text))
      if (!opts?.truncate) return
      const lines = entries.get('manifest.jsonl')!.toString('utf-8').trim().split('\n')
      entries.set('manifest.jsonl', Buffer.from(lines.slice(0, -1).join('\n') + '\n'))
    })

    const { verification } = inspectCaseArchive(archive)

    expect(verification).toMatchObject({
      chainValid: true,
      overallValid: false,
      artifactFailureCount: count
    })
    await freshDatabase()
    const { newCaseId } = await importCaseArchive(archive, { overrideTamper: true })
    expect(existsSync(carriedDir(newCaseId))).toBe(false)
  })

  // The #827 attack through a carried map: x1's signed url would reach x2's
  // row. x1's row is gone, so only the rule that no value is a signed id
  // refuses it.
  it("refuses a map that renames a Capture onto another Capture's signed id", async () => {
    const { caseId, caseDir } = sameHashCase('Onto', ['x1', 'x2'])
    const [name, text] = signImport(caseDir, mapText({ x1: 'x2' }))
    const archive = join(tempDir, 'onto.birdbrain')
    await exportCaseArchive(caseId, archive)
    rewriteArchive(archive, (entries) => {
      entries.set(name, Buffer.from(text))
      entries.delete('files/x1.mhtml')
      editRows(entries, (rows, kind) => {
        const x1 = rows.find((row) => row.id === 'x1')!
        return rows
          .filter((row) => row.id !== 'x1')
          .map((row) =>
            row.id === 'x2' ? { ...row, [indexField(kind)]: x1[indexField(kind)] } : row
          )
      })
    })
    expect(inspectCaseArchive(archive).verification).toMatchObject({
      chainValid: true,
      overallValid: false,
      artifactFailureCount: 1
    })
    await freshDatabase()

    await importCaseArchive(archive, { overrideTamper: true })

    expect(await lifecycle().duplicate('x2')).toEqual({
      status: 'rejected',
      reason: 'not_verified',
      detail: 'entry-mismatch'
    })
  })

  // Two rows would bind x1's entry: x1 by its own id and r1 through the map.
  it('refuses a map whose renamed-away id data.json still holds', async () => {
    const { caseId, caseDir } = sameHashCase('Kept', ['x1', 'x2'])
    const [name, text] = signImport(caseDir, mapText({ x1: 'r1' }))
    const archive = join(tempDir, 'kept.birdbrain')
    await exportCaseArchive(caseId, archive)
    rewriteArchive(archive, (entries) => {
      entries.set(name, Buffer.from(text))
      entries.set('files/r1.mhtml', entries.get('files/x2.mhtml')!)
      entries.delete('files/x2.mhtml')
      editRows(entries, (rows, kind) => {
        const x1 = rows.find((row) => row.id === 'x1')!
        return rows.map((row) =>
          row.id === 'x2'
            ? {
                ...row,
                id: 'r1',
                [indexField(kind)]: x1[indexField(kind)],
                ...(kind === 'captures' ? { mhtml_path: `${caseId}/r1.mhtml` } : {})
              }
            : row
        )
      })
    })
    expect(inspectCaseArchive(archive).verification).toMatchObject({
      chainValid: true,
      overallValid: false,
      artifactFailureCount: 1
    })
    await freshDatabase()

    const { newCaseId } = await importCaseArchive(archive, { overrideTamper: true })

    expect(existsSync(carriedDir(newCaseId))).toBe(false)
    expect(await lifecycle().duplicate('r1')).toEqual({
      status: 'rejected',
      reason: 'not_verified',
      detail: 'entry-mismatch'
    })
    expect(await lifecycle().duplicate('x1')).toMatchObject({ status: 'duplicated' })
  })

  // The two tests above with the map left out of the archive, so nothing
  // refuses it at import, and written into the new Case directory afterwards.
  // The binding applies the archive's rules to whatever map it reads.
  async function importThenPlant(
    archive: string,
    [name, text]: [string, string],
    { fresh = true }: { fresh?: boolean } = {}
  ): Promise<string> {
    expect(idMapEntries(archive).size).toBe(0)
    expect(inspectCaseArchive(archive).verification.overallValid).toBe(true)
    if (fresh) await freshDatabase()
    const { newCaseId } = await importCaseArchive(archive)
    mkdirSync(carriedDir(newCaseId))
    writeFileSync(join(storageRoot, newCaseId, name), text)
    return newCaseId
  }

  it("binds nothing through a planted map that renames a Capture onto another Capture's signed id", async () => {
    const { caseId, caseDir } = sameHashCase('Planted onto', ['x1', 'x2'])
    const planted = signImport(caseDir, mapText({ x1: 'x2' }))
    const archive = join(tempDir, 'planted-onto.birdbrain')
    await exportCaseArchive(caseId, archive)
    rewriteArchive(archive, (entries) => {
      entries.delete('files/x1.mhtml')
      editRows(entries, (rows, kind) => {
        const x1 = rows.find((row) => row.id === 'x1')!
        return rows
          .filter((row) => row.id !== 'x1')
          .map((row) =>
            row.id === 'x2' ? { ...row, [indexField(kind)]: x1[indexField(kind)] } : row
          )
      })
    })
    await importThenPlant(archive, planted)

    expect(await lifecycle().duplicate('x2')).toEqual({
      status: 'rejected',
      reason: 'not_verified',
      detail: 'entry-mismatch'
    })
  })

  it('binds nothing through a planted map whose renamed-away id the Case still holds', async () => {
    const { caseId, caseDir } = sameHashCase('Planted kept', ['x1', 'x2'])
    const planted = signImport(caseDir, mapText({ x1: 'r1' }))
    const archive = join(tempDir, 'planted-kept.birdbrain')
    await exportCaseArchive(caseId, archive)
    rewriteArchive(archive, (entries) => {
      entries.set('files/r1.mhtml', entries.get('files/x2.mhtml')!)
      entries.delete('files/x2.mhtml')
      editRows(entries, (rows, kind) => {
        const x1 = rows.find((row) => row.id === 'x1')!
        return rows.map((row) =>
          row.id === 'x2'
            ? {
                ...row,
                id: 'r1',
                [indexField(kind)]: x1[indexField(kind)],
                ...(kind === 'captures' ? { mhtml_path: `${caseId}/r1.mhtml` } : {})
              }
            : row
        )
      })
    })
    await importThenPlant(archive, planted)

    expect(await lifecycle().duplicate('r1')).toEqual({
      status: 'rejected',
      reason: 'not_verified',
      detail: 'entry-mismatch'
    })
    expect(await lifecycle().duplicate('x1')).toMatchObject({ status: 'duplicated' })
  })

  // The test above, imported beside the source Case, so the import renames x1
  // on collision. The Case keeps x1's row under the id the import gave it, and
  // only that id shows the renamed-away x1 is still held.
  it('binds nothing through a planted map whose renamed-away id the import renamed again', async () => {
    const { caseId, caseDir } = sameHashCase('Planted renamed', ['x1', 'x2'])
    const planted = signImport(caseDir, mapText({ x1: 'r1' }))
    const archive = join(tempDir, 'planted-renamed.birdbrain')
    await exportCaseArchive(caseId, archive)
    rewriteArchive(archive, (entries) => {
      entries.set('files/r1.mhtml', entries.get('files/x2.mhtml')!)
      entries.delete('files/x2.mhtml')
      editRows(entries, (rows, kind) => {
        const x1 = rows.find((row) => row.id === 'x1')!
        return rows.map((row) =>
          row.id === 'x2'
            ? {
                ...row,
                id: 'r1',
                [indexField(kind)]: x1[indexField(kind)],
                ...(kind === 'captures' ? { mhtml_path: `${caseId}/r1.mhtml` } : {})
              }
            : row
        )
      })
    })
    const newCaseId = await importThenPlant(archive, planted, { fresh: false })
    const kept = (remappedIn(newCaseId) as Record<string, string>).x1
    expect(kept).toBeDefined()
    expect(listCaptures(newCaseId).map(({ id }) => id)).toEqual(
      expect.arrayContaining([kept, 'r1'])
    )

    expect(await lifecycle().duplicate('r1')).toEqual({
      status: 'rejected',
      reason: 'not_verified',
      detail: 'entry-mismatch'
    })
    expect(await lifecycle().duplicate(kept)).toMatchObject({ status: 'duplicated' })
  })

  // An honest first import renamed z to v. A forged later map renames x, coined
  // after it, onto v as well. Carried together they repeat v; with the honest
  // map dropped, the forged one alone must not bind x's entry to v.
  it('binds nothing through a forged later map when an earlier map was dropped', async () => {
    const caseId = freshCase('Dropped')
    const caseDir = join(getStorageRoot(), caseId)
    appendCapture(caseId, caseDir, 'z', 'v')
    const honest = signImport(caseDir, mapText({ z: 'v' }, 'c-1', 's-0'), {
      caseId: 'c-1',
      sourceCaseId: 's-0'
    })
    const xIndex = appendCapture(caseId, caseDir, 'x', 'x')
    const forged = signImport(caseDir, mapText({ x: 'v' }, 'c-2', 'c-1'), {
      caseId: 'c-2',
      sourceCaseId: 'c-1'
    })
    const both = join(tempDir, 'both.birdbrain')
    await exportCaseArchive(caseId, both)
    const dropped = join(tempDir, 'dropped.birdbrain')
    writeFileSync(dropped, readFileSync(both))
    rewriteArchive(both, (entries) => {
      for (const [name, text] of [honest, forged]) entries.set(name, Buffer.from(text))
    })
    expect(inspectCaseArchive(both).verification).toMatchObject({
      chainValid: true,
      overallValid: false,
      artifactFailureCount: 2
    })
    rewriteArchive(dropped, (entries) => {
      entries.set(forged[0], Buffer.from(forged[1]))
      editRows(entries, (rows, kind) =>
        rows.map((row) => (row.id === 'v' ? { ...row, [indexField(kind)]: xIndex } : row))
      )
    })
    expect(inspectCaseArchive(dropped).verification.overallValid).toBe(true)
    await freshDatabase()

    const { newCaseId } = await importCaseArchive(dropped)

    expect(existsSync(join(storageRoot, newCaseId, forged[0]))).toBe(true)
    expect(await lifecycle().duplicate('v')).toEqual({
      status: 'rejected',
      reason: 'not_verified',
      detail: 'entry-mismatch'
    })
  })

  // Two Captures with identical bytes, renamed in data.json with their indexes
  // swapped and the header repaired. Every hash still matches, so only the id
  // map keeps one Capture's signed url off the other's duplicate.
  it('signs no rename for same-hash rows whose indexes data.json swapped', async () => {
    const { caseId } = sameHashCase('Swap', ['x1', 'x2'])
    const archive = join(tempDir, 'swap.birdbrain')
    await exportCaseArchive(caseId, archive)
    const rename: Record<string, string> = { x1: 'r1', x2: 'r2' }
    const other: Record<string, string> = { x1: 'x2', x2: 'x1' }
    rewriteArchive(archive, (entries) => {
      const data = JSON.parse(entries.get('data.json')!.toString('utf-8'))
      const index = Object.fromEntries(
        (data.captures as Array<{ id: string; manifest_index: number }>).map((c) => [
          c.id,
          c.manifest_index
        ])
      )
      data.captures = data.captures.map((c: { id: string }) => ({
        ...c,
        id: rename[c.id],
        manifest_index: index[other[c.id]],
        mhtml_path: `${caseId}/${rename[c.id]}.mhtml`
      }))
      data.exhibits = data.exhibits.map((e: { id: string }) =>
        rename[e.id] ? { ...e, id: rename[e.id], manifest_seq: index[other[e.id]] } : e
      )
      entries.set('data.json', Buffer.from(JSON.stringify(data, null, 2)))
      for (const [from, to] of Object.entries(rename)) {
        entries.set(`files/${to}.mhtml`, entries.get(`files/${from}.mhtml`)!)
        entries.delete(`files/${from}.mhtml`)
      }
    })
    expect(inspectCaseArchive(archive).verification.overallValid).toBe(true)
    await freshDatabase()

    const { newCaseId } = await importCaseArchive(archive)

    expect(remappedIn(newCaseId)).toEqual({})
    expect(await lifecycle().duplicate('r1')).toEqual({
      status: 'rejected',
      reason: 'not_verified',
      detail: 'entry-mismatch'
    })
  })

  // The same swap on a Case an import honestly renamed: its carried map binds
  // each entry to the row it renamed, not to the row data.json now points at.
  it('signs no rename for same-hash rows whose indexes data.json swapped, with maps carried', async () => {
    const { caseId } = sameHashCase('Swap carried', ['x1', 'x2'])
    const first = join(tempDir, 'swap-first.birdbrain')
    await exportCaseArchive(caseId, first)
    const { newCaseId: renamedCaseId } = await importCaseArchive(first)
    const r1 = listCaptures(renamedCaseId).find((c) => c.url === 'https://x1.example')!
    const r2 = listCaptures(renamedCaseId).find((c) => c.url === 'https://x2.example')!
    expect([r1.id, r2.id]).not.toContain('x1')
    const archive = join(tempDir, 'swap-carried.birdbrain')
    await exportCaseArchive(renamedCaseId, archive)
    expect(idMapEntries(archive).size).toBe(1)
    rewriteArchive(archive, (entries) => {
      editRows(entries, (rows, kind) => {
        const at = new Map(rows.map((row) => [row.id, row[indexField(kind)]]))
        return rows.map((row) =>
          row.id === r1.id
            ? { ...row, [indexField(kind)]: at.get(r2.id) }
            : row.id === r2.id
              ? { ...row, [indexField(kind)]: at.get(r1.id) }
              : row
        )
      })
    })
    expect(inspectCaseArchive(archive).verification.overallValid).toBe(true)
    await freshDatabase()

    await importCaseArchive(archive)

    expect(await lifecycle().duplicate(r1.id)).toEqual({
      status: 'rejected',
      reason: 'not_verified',
      detail: 'entry-mismatch'
    })
  })
})

// The layer and pins of an image Exhibit travel in data.json beside the file, which the archive
// carries as it was committed (#2552).
describe('annotations on an image Exhibit in a Case Archive (#2552)', () => {
  let tempDir: string
  let storageRoot: string

  const PNG = Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==',
    'base64'
  )
  const SHAPES = [
    { kind: 'rect', id: 's1', x: 0, y: 0, w: 1, h: 1, stroke: '#ef4444', strokeWidth: 1 },
    { kind: 'label', id: 's3', x: 1, y: 2, text: 'Gate <4>', color: '#ef4444', size: 'S' },
    { kind: 'draw', id: 's4', points: [1, 3, 4, 0, 6, 8], stroke: '#a855f7', strokeWidth: 4 }
  ] satisfies AnnotationShape[]

  beforeEach(async () => {
    tempDir = mkdtempSync(join(tmpdir(), 'bb-case-archive-image-annotations-'))
    storageRoot = join(tempDir, 'captures')
    initStorage(storageRoot)
    await initDatabase(':memory:')
    resetInstallationId()
    initInstallationId(tempDir)
    resetSigningKey()
    await initSigningKey(tempDir, { confirmUnprotectedKey: () => true })
    initSettings(tempDir)
    updateSettings({ operatorName: 'Test Operator', operatorRole: '', operatorOrganization: '' })
  })

  afterEach(() => {
    closeDatabase()
    rmSync(tempDir, { recursive: true, force: true })
  })

  async function commitImage(): Promise<{ caseId: string; exhibitId: string }> {
    const caseId = createCase({ name: 'Images', description: '' }).id
    ensureCaseDir(caseId)
    initManifest(join(getStorageRoot(), caseId))
    return { caseId, exhibitId: await addImage(caseId, PNG) }
  }

  async function addImage(caseId: string, bytes: Buffer): Promise<string> {
    const file = join(tempDir, 'pier.png')
    writeFileSync(file, bytes)
    const [staged] = await uploadToStaging(caseId, [file])
    const {
      outcomes: [outcome]
    } = await commitStagedFiles(caseId, [staged.id])
    if (outcome.status !== 'committed') throw new Error(`commit: ${outcome.status}`)
    return outcome.exhibitId
  }

  async function annotatedImage(): Promise<{ caseId: string; exhibitId: string; hash: string }> {
    const { caseId, exhibitId } = await commitImage()
    saveAnnotationsOf({
      captureId: exhibitId,
      shapes: [...SHAPES],
      imageWidth: 1,
      imageHeight: 1
    })
    upsertPinOf({ captureId: exhibitId, body: 'Moored' })
    upsertPinOf({ captureId: exhibitId, body: 'Gangway' })
    return { caseId, exhibitId, hash: createHash('sha256').update(PNG).digest('hex') }
  }

  it('exports and restores the layer and pins, and the image still verifies', async () => {
    const { caseId, exhibitId, hash } = await annotatedImage()
    const archive = join(tempDir, 'images.birdbrain')
    await exportCaseArchive(caseId, archive)
    const data = JSON.parse(
      readStoredZip(readFileSync(archive)).get('data.json')!.toString('utf-8')
    )
    expect(data.exhibitAnnotations).toHaveLength(1)
    expect(data.exhibitAnnotationPins).toHaveLength(2)
    closeDatabase()
    await initDatabase(':memory:')

    const { newCaseId, report } = await importCaseArchive(archive)

    expect(report.schemaVersion).toBe(CASE_ARCHIVE_SCHEMA_VERSION)
    expect(report.verification.overallValid).toBe(true)
    const image = listExhibits(newCaseId).find((row) => row.kind === 'image')!
    expect(image.id).toBe(exhibitId)
    expect(image.contentHash).toBe(hash)
    const { annotations, pins } = getAnnotationsOf(image.id, storageRoot)
    expect(annotations?.shapes).toEqual(SHAPES)
    expect(pins.map(({ number, body }) => [number, body])).toEqual([
      [1, 'Moored'],
      [2, 'Gangway']
    ])
    expect(await verifyExhibit(newCaseId, image.id, undefined, { record: false })).toMatchObject({
      status: 'verified'
    })
    expect(verifyManifestChain(join(getStorageRoot(), newCaseId)).valid).toBe(true)
  })

  it('moves the layer and pins to the renamed image when the original is still here', async () => {
    const { caseId, exhibitId } = await annotatedImage()
    const archive = join(tempDir, 'images.birdbrain')
    await exportCaseArchive(caseId, archive)

    const { newCaseId } = await importCaseArchive(archive)

    const image = listExhibits(newCaseId).find((row) => row.kind === 'image')!
    expect(image.id).not.toBe(exhibitId)
    expect(getAnnotationsOf(image.id, storageRoot).pins.map(({ body }) => body)).toEqual([
      'Moored',
      'Gangway'
    ])
    expect(getAnnotationsOf(exhibitId, storageRoot).pins.map(({ body }) => body)).toEqual([
      'Moored',
      'Gangway'
    ])
  })

  // #2540: an id is looked for in `notes` and in both pin tables, and one map moves the pin, its
  // Note and the shape that draws it. The Note of a pin on an image never links it as a Capture.
  it('keeps each pin and its Note under one id, with a Note holding the old id elsewhere', async () => {
    const { caseId, exhibitId } = await annotatedImage()
    const [moored, gangway] = getAnnotationsOf(exhibitId, tempDir).pins
    const archive = join(tempDir, 'images.birdbrain')
    await exportCaseArchive(caseId, archive)
    closeDatabase()
    await initDatabase(':memory:')
    const elsewhere = createCase({ name: 'Elsewhere' }).id
    getDb()
      .prepare(
        `INSERT INTO notes (id, case_id, title, body, created_at, updated_at)
         VALUES (?, ?, '', 'Outlived its pin', '2026-12-01', '2026-12-01')`
      )
      .run(moored.id, elsewhere)

    const { newCaseId } = await importCaseArchive(archive)

    const { pins } = getAnnotationsOf(exhibitId, tempDir)
    expect(pins[0].id).not.toBe(moored.id)
    expect(pins[1].id).toBe(gangway.id)
    expect(pins.map(({ body, noteState }) => [body, noteState])).toEqual([
      ['Moored', 'note'],
      ['Gangway', 'note']
    ])
    for (const { id, body } of pins) {
      const note = getNote(id)
      expect(note).toMatchObject({ caseId: newCaseId, body })
      expect(note?.captureId).toBeUndefined()
    }
    expect(getNote(moored.id)).toMatchObject({ caseId: elsewhere, body: 'Outlived its pin' })
  })

  it('gives each pin of an archive that carries no Notes one, with its text', async () => {
    const { caseId, exhibitId } = await annotatedImage()
    const archive = join(tempDir, 'images.birdbrain')
    await exportCaseArchive(caseId, archive)
    rewriteDataJson(archive, (data) => ({ ...data, notes: [] }))
    closeDatabase()
    await initDatabase(':memory:')

    await importCaseArchive(archive)

    const { pins } = getAnnotationsOf(exhibitId, tempDir)
    expect(pins.map(({ id, noteState }) => [getNote(id)?.body, noteState])).toEqual([
      ['Moored', 'note'],
      ['Gangway', 'note']
    ])
  })

  // The layer's shape names its pin by id. Left naming the original's, the note's editor and Delete
  // on the copy would act on the Case it was copied from.
  it('points the pins of the restored layer at the renamed pins, and leaves the original alone', async () => {
    const { caseId, exhibitId } = await annotatedImage()
    const [moored] = getAnnotationsOf(exhibitId, storageRoot).pins
    const drawn = { kind: 'pin', id: 's2', pinId: moored.id, x: 0, y: 0, number: 1 } as const
    saveAnnotationsOf({
      captureId: exhibitId,
      shapes: [...SHAPES, drawn],
      imageWidth: 1,
      imageHeight: 1
    })
    const archive = join(tempDir, 'images.birdbrain')
    await exportCaseArchive(caseId, archive)

    const { newCaseId } = await importCaseArchive(archive)

    const copy = getAnnotationsOf(
      listExhibits(newCaseId).find((row) => row.kind === 'image')!.id,
      storageRoot
    )
    expect(copy.pins[0].id).not.toBe(moored.id)
    expect(copy.annotations?.shapes).toEqual([...SHAPES, { ...drawn, pinId: copy.pins[0].id }])
    deletePinOf(copy.pins[0].id, copy.pins[0].captureId)
    expect(getAnnotationsOf(exhibitId, storageRoot).pins.map(({ body }) => body)).toEqual([
      'Moored',
      'Gangway'
    ])
    expect(getAnnotationsOf(exhibitId, storageRoot).annotations?.shapes).toEqual([...SHAPES, drawn])
  })

  it('resolves a Mention of an image pin the archive carries without its Note (#690)', async () => {
    const { caseId, exhibitId } = await annotatedImage()
    const [{ id: pinId, body }] = getAnnotationsOf(exhibitId, storageRoot).pins
    createNote({ caseId, title: 'On the pin', bodyDoc: mentionOfNote(pinId) })
    const archive = join(tempDir, 'images.birdbrain')
    await exportCaseArchive(caseId, archive)
    rewriteArchive(archive, (entries) => {
      const data = JSON.parse(entries.get('data.json')!.toString('utf-8'))
      data.notes = data.notes.filter((n: { id: string }) => n.id !== pinId)
      entries.set('data.json', Buffer.from(JSON.stringify(data, null, 2)))
    })

    const { newCaseId } = await importCaseArchive(archive)

    const image = listExhibits(newCaseId).find((row) => row.kind === 'image')!
    const pin = getAnnotationsOf(image.id, storageRoot).pins.find((p) => p.body === body)!
    const note = listNotes(newCaseId).find((n) => n.title === 'On the pin')!
    expect(referencesForNote(note.id)).toMatchObject([{ targetId: pin.id, resolved: true }])
  })

  // A layer can draw a pin whose row a sync refused, so the archive restores. Kept as it is, the id
  // would let the note's editor and Delete on the copy act on whatever pin is held under it.
  it.each(['a Capture', 'an image'])(
    'gives a pin shape a new id when the archive lacks its row and %s of another Case holds the id',
    async (surface) => {
      const { caseId, exhibitId } = await annotatedImage()
      const other = await commitImage()
      const held = upsertPinOf({
        captureId:
          surface === 'an image'
            ? other.exhibitId
            : insertCapture({
                caseId: other.caseId,
                url: 'https://example.com',
                title: 'Page',
                hash: 'a'.repeat(64),
                timestamp: '2026-12-18T00:00:00.000Z'
              }).id,
        body: 'Held elsewhere'
      })
      const drawn = { kind: 'pin', id: 's2', pinId: held.id, x: 0, y: 0, number: 1 } as const
      saveAnnotationsOf({
        captureId: exhibitId,
        shapes: [...SHAPES, drawn],
        imageWidth: 1,
        imageHeight: 1
      })
      const archive = join(tempDir, 'images.birdbrain')
      await exportCaseArchive(caseId, archive)

      const { newCaseId } = await importCaseArchive(archive)

      const image = listExhibits(newCaseId).find((row) => row.kind === 'image')!
      const shape = getAnnotationsOf(image.id, storageRoot).annotations!.shapes.at(
        -1
      ) as typeof drawn
      expect(shape).toEqual({ ...drawn, pinId: expect.any(String) })
      expect(shape.pinId).not.toBe(held.id)
      upsertPinOf({ captureId: image.id, id: shape.pinId, body: 'On the copy' })
      deletePinOf(shape.pinId, image.id)
      expect(getAnnotationsOf(held.captureId, storageRoot).pins).toEqual([held])
    }
  )

  it("gives a pin shape a new id when it names another image's pin in the same Case", async () => {
    const { caseId, exhibitId } = await annotatedImage()
    const second = await addImage(caseId, Buffer.concat([PNG, Buffer.from('second')]))
    const held = upsertPinOf({ captureId: second, body: 'On the second image' })
    const drawn = { kind: 'pin', id: 's2', pinId: held.id, x: 0, y: 0, number: 1 } as const
    saveAnnotationsOf({ captureId: exhibitId, shapes: [drawn], imageWidth: 1, imageHeight: 1 })
    const archive = join(tempDir, 'images.birdbrain')
    await exportCaseArchive(caseId, archive)

    const { newCaseId } = await importCaseArchive(archive)

    const copies = listExhibits(newCaseId).map((row) => getAnnotationsOf(row.id, storageRoot))
    const layer = copies.find((copy) => copy.annotations !== null)!.annotations!
    const pins = copies.flatMap((copy) => copy.pins)
    expect(pins.map((pin) => pin.body).sort()).toEqual(['Gangway', 'Moored', 'On the second image'])
    expect(layer.shapes).toEqual([{ ...drawn, pinId: expect.any(String) }])
    expect([held.id, ...pins.map((pin) => pin.id)]).not.toContain(
      (layer.shapes[0] as typeof drawn).pinId
    )
  })

  // #2577: an id in both pin tables would make Delete on one pin act on the other.
  describe('a pin id this installation holds in the other pin table', () => {
    function pinnedCapture(): { captureId: string; pinId: string } {
      const held = createCase({ name: 'Held', description: '' }).id
      const captureId = insertCapture({
        caseId: held,
        url: 'https://example.com',
        title: 'Page',
        hash: 'a'.repeat(64),
        timestamp: '2026-12-18T00:00:00.000Z'
      }).id
      return { captureId, pinId: upsertPinOf({ captureId, body: 'Held pin' }).id }
    }

    it('is renamed when an archive brings it on an image', async () => {
      const { caseId } = await annotatedImage()
      const archive = join(tempDir, 'images.birdbrain')
      await exportCaseArchive(caseId, archive)
      const { captureId, pinId } = pinnedCapture()
      rewriteDataJson(archive, (data) => ({
        ...data,
        exhibitAnnotationPins: (data.exhibitAnnotationPins as Record<string, unknown>[])
          .slice(0, 1)
          .map((row) => ({ ...row, id: pinId }))
      }))

      const { newCaseId } = await importCaseArchive(archive)

      const image = listExhibits(newCaseId).find((row) => row.kind === 'image')!
      const [imported] = getAnnotationsOf(image.id, storageRoot).pins
      expect(imported).toMatchObject({ body: 'Moored' })
      expect(imported.id).not.toBe(pinId)
      deletePinOf(pinId, captureId)
      expect(getAnnotationsOf(captureId, storageRoot).pins).toEqual([])
      expect(getAnnotationsOf(image.id, storageRoot).pins).toHaveLength(1)
    })

    it('is renamed when an archive brings it on a Capture', async () => {
      const { captureId, pinId } = pinnedCapture()
      const { case_id: held } = getDb()
        .prepare('SELECT case_id FROM captures WHERE id = ?')
        .get(captureId) as { case_id: string }
      ensureCaseDir(held)
      initManifest(join(getStorageRoot(), held))
      const { exhibitId } = await annotatedImage()
      const [moored] = getAnnotationsOf(exhibitId, storageRoot).pins
      const archive = join(tempDir, 'held.birdbrain')
      await exportCaseArchive(held, archive)
      rewriteDataJson(archive, (data) => ({
        ...data,
        annotationPins: (data.annotationPins as Record<string, unknown>[]).map((row) => ({
          ...row,
          id: moored.id
        }))
      }))

      const { newCaseId } = await importCaseArchive(archive)

      const [copy] = listCaptures(newCaseId)
      const [imported] = getAnnotationsOf(copy.id, storageRoot).pins
      expect(imported).toMatchObject({ body: 'Held pin' })
      expect([moored.id, pinId]).not.toContain(imported.id)
      deletePinOf(moored.id, exhibitId)
      expect(getAnnotationsOf(exhibitId, storageRoot).pins.map(({ body }) => body)).toEqual([
        'Gangway'
      ])
      expect(getAnnotationsOf(copy.id, storageRoot).pins).toHaveLength(1)
    })

    it('is refused when one archive brings it on both a Capture and an image', async () => {
      const { caseId, exhibitId } = await annotatedImage()
      const captureId = insertCapture({
        caseId,
        url: 'https://example.com',
        title: 'Page',
        hash: 'a'.repeat(64),
        timestamp: '2026-12-18T00:00:00.000Z'
      }).id
      upsertPinOf({ captureId, body: 'On the page' })
      const [moored] = getAnnotationsOf(exhibitId, storageRoot).pins
      const archive = join(tempDir, 'images.birdbrain')
      await exportCaseArchive(caseId, archive)
      rewriteDataJson(archive, (data) => ({
        ...data,
        annotationPins: (data.annotationPins as Record<string, unknown>[]).map((row) => ({
          ...row,
          id: moored.id
        }))
      }))
      const cases = () => getDb().prepare('SELECT COUNT(*) FROM cases').pluck().get()
      const before = cases()

      await expect(importCaseArchive(archive)).rejects.toThrow(/one pin id on a Capture and/)
      expect(cases()).toBe(before)
    })
  })

  it.each(['exhibitAnnotations', 'exhibitAnnotationPins'])(
    'refuses an archive whose %s name an image it does not carry',
    async (key) => {
      const { caseId } = await annotatedImage()
      const archive = join(tempDir, 'images.birdbrain')
      await exportCaseArchive(caseId, archive)
      rewriteDataJson(archive, (data) => ({
        ...data,
        [key]: (data[key] as Record<string, unknown>[]).map((row) => ({
          ...row,
          exhibit_id: 'not-carried'
        }))
      }))
      closeDatabase()
      await initDatabase(':memory:')

      await expect(importCaseArchive(archive)).rejects.toThrow(/not-carried/)
      expect(getDb().prepare('SELECT COUNT(*) FROM exhibit_annotation_pins').pluck().get()).toBe(0)
    }
  )

  // The id map leaves an id the archive does not carry as it is, so the row would land on the
  // image another Case holds under it.
  it.each(['exhibitAnnotations', 'exhibitAnnotationPins'])(
    'refuses an archive whose %s name an image of another Case here, and writes nothing there',
    async (key) => {
      const { caseId } = await annotatedImage()
      const archive = join(tempDir, 'images.birdbrain')
      await exportCaseArchive(caseId, archive)
      const other = await commitImage()
      rewriteDataJson(archive, (data) => ({
        ...data,
        exhibitAnnotations: [],
        exhibitAnnotationPins: [],
        [key]: (data[key] as Record<string, unknown>[]).map((row) => ({
          ...row,
          exhibit_id: other.exhibitId
        }))
      }))
      const held = () =>
        ['cases', 'exhibits', 'exhibit_annotations', 'exhibit_annotation_pins'].map((table) =>
          JSON.stringify(getDb().prepare(`SELECT * FROM ${table} ORDER BY rowid`).all())
        )
      const before = held()

      await expect(importCaseArchive(archive)).rejects.toThrow(
        new RegExp(`names Exhibit ${other.exhibitId}, which the archive does not carry`)
      )
      expect(held()).toEqual(before)
      expect(getAnnotationsOf(other.exhibitId, storageRoot)).toEqual({
        annotations: null,
        pins: [],
        deletedPins: []
      })
    }
  )

  it('refuses an archive whose layer names a Capture as its image', async () => {
    const { caseId } = await annotatedImage()
    const captureId = insertCapture({
      caseId,
      url: 'https://example.com',
      title: 'Page',
      hash: 'a'.repeat(64),
      timestamp: '2026-12-18T00:00:00.000Z'
    }).id
    const archive = join(tempDir, 'images.birdbrain')
    await exportCaseArchive(caseId, archive)
    rewriteDataJson(archive, (data) => ({
      ...data,
      exhibitAnnotations: (data.exhibitAnnotations as Record<string, unknown>[]).map((row) => ({
        ...row,
        exhibit_id: captureId
      }))
    }))
    closeDatabase()
    await initDatabase(':memory:')

    await expect(importCaseArchive(archive)).rejects.toThrow(/is not an image|is a Capture/)
    expect(getDb().prepare('SELECT COUNT(*) FROM exhibit_annotations').pluck().get()).toBe(0)
  })
})
