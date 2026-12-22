import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { mkdtempSync, readFileSync, rmSync } from 'fs'
import { basename, dirname, join } from 'path'
import { tmpdir } from 'os'
import { Readable } from 'stream'
import sharp from 'sharp'
import { closeDatabase, initDatabase } from '@main/services/db/core'
import { createCase } from '@main/services/db/caseRepo'
import { listExhibits } from '@main/services/db/exhibitRepo'
import { insertDerivedFile } from '@main/services/db/derivedFileRepo'
import { ensureCaseDir, initStorage } from '@main/services/storage'
import { initManifest } from '@main/services/manifest'
import { createCaptureLifecycle } from '@main/services/captureLifecycle'
import { exportCaseArchive, importCaseArchive } from '@main/services/caseArchive'
import { backfillCase, THUMBNAIL_DERIVATION } from '@main/services/exhibitBackfill'
import { verifyCaseDerivedFiles } from '@main/services/exhibits'
import { initInstallationId, resetInstallationId } from '@main/services/installationId'
import { initSettings, updateSettings } from '@main/services/settings'
import { logger } from '@main/services/logger'
import { IMPORT_ID_MAP_FILENAME } from '@shared/constants'
import type { SelectorLifecycle } from '@main/services/selectorLifecycle'
import { signDerivedFile } from '../../helpers/archiveDerivedFiles'

// The startup backfill runs before the window opens, on every Case, on every
// launch. On a renamed import each Capture row's signed id is resolved through
// the import's anchored id map, and reading that map once per row made a
// launch cost grow with the square of the renamed rows (#1814 review).

vi.mock('fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('fs')>()
  return { ...actual, default: actual, readFileSync: vi.fn(actual.readFileSync) }
})

vi.mock('@main/services/tlsCertChain', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@main/services/tlsCertChain')>()
  return { ...actual, fetchCertChain: vi.fn(async () => null) }
})

const TOOL_VERSION = '9.9.9-test'
const CAPTURES = 300

function idMapReads(): number {
  return vi
    .mocked(readFileSync)
    .mock.calls.filter(
      ([path]) => typeof path === 'string' && basename(path) === IMPORT_ID_MAP_FILENAME
    ).length
}

// Reads of the id maps an import received with its archive (#1017).
function carriedMapReads(): number {
  return vi
    .mocked(readFileSync)
    .mock.calls.filter(
      ([path]) => typeof path === 'string' && basename(dirname(path)) === 'import-id-maps'
    ).length
}

describe('the backfill on a renamed import of many Captures', () => {
  let tempDir: string

  beforeEach(async () => {
    tempDir = mkdtempSync(join(tmpdir(), 'birdbrain-backfill-idmap-'))
    initStorage(join(tempDir, 'captures'))
    await initDatabase(':memory:')
    initSettings(tempDir)
    updateSettings({ operatorName: 'Test Operator' })
    resetInstallationId()
    initInstallationId(tempDir)
  })

  afterEach(() => {
    closeDatabase()
    resetInstallationId()
    rmSync(tempDir, { recursive: true, force: true })
  })

  it('reads the id map at most once per run, and not for rows already recorded', async () => {
    const source = createCase({ name: 'Many' }).id
    ensureCaseDir(source)
    initManifest(join(tempDir, 'captures', source))
    const lifecycle = createCaptureLifecycle({
      selectorLifecycle: { runActiveSelectorsForCapture: vi.fn() } as unknown as SelectorLifecycle
    })
    // No screenshots: no row can be given a thumbnail, so every launch visits
    // every row, which is the most a launch can cost.
    for (let n = 0; n < CAPTURES; n++) {
      const body = `capture ${n}`
      await lifecycle.ingest({
        caseId: source,
        url: `https://example.com/${n}`,
        title: `Capture ${n}`,
        timestamp: '2026-04-05T12:00:00.000Z',
        stream: Readable.from([Buffer.from(body)]) as unknown as ReadableStream<Uint8Array>,
        textContent: body,
        headers: {},
        browserVersion: 'Chrome/120',
        userAgent: 'Mozilla/5.0',
        httpStatus: 200,
        operatorId: 'op-1',
        operatorName: 'Test Operator',
        toolVersion: TOOL_VERSION
      })
    }
    const archive = join(tempDir, 'many.birdbrain')
    await exportCaseArchive(source, archive)
    const { newCaseId } = await importCaseArchive(archive)
    const rows = listExhibits(newCaseId).filter((exhibit) => exhibit.kind === 'capture')
    expect(rows).toHaveLength(CAPTURES)
    expect(rows.every(({ id }) => !listExhibits(source).some((own) => own.id === id))).toBe(true)

    vi.mocked(readFileSync).mockClear()
    await backfillCase(newCaseId, { toolVersion: TOOL_VERSION })
    expect(idMapReads()).toBe(1)

    for (const { id } of rows) {
      insertDerivedFile({
        exhibitId: id,
        derivation: THUMBNAIL_DERIVATION,
        toolVersion: TOOL_VERSION,
        contentHash: 'recorded',
        path: `${newCaseId}/${id}_thumb.jpg`,
        createdAt: '2026-04-06T12:00:00.000Z'
      })
    }
    vi.mocked(readFileSync).mockClear()
    await backfillCase(newCaseId, { toolVersion: TOOL_VERSION })
    expect(idMapReads()).toBe(0)
  })

  it('reads the own map and each carried map once per backfill of a Case imported twice', async () => {
    const source = createCase({ name: 'Twice' }).id
    ensureCaseDir(source)
    initManifest(join(tempDir, 'captures', source))
    const lifecycle = createCaptureLifecycle({
      selectorLifecycle: { runActiveSelectorsForCapture: vi.fn() } as unknown as SelectorLifecycle
    })
    for (let n = 0; n < 30; n++) {
      const body = `twice ${n}`
      await lifecycle.ingest({
        caseId: source,
        url: `https://example.com/${n}`,
        title: `Capture ${n}`,
        timestamp: '2026-04-05T12:00:00.000Z',
        stream: Readable.from([Buffer.from(body)]) as unknown as ReadableStream<Uint8Array>,
        textContent: body,
        headers: {},
        browserVersion: 'Chrome/120',
        userAgent: 'Mozilla/5.0',
        httpStatus: 200,
        operatorId: 'op-1',
        operatorName: 'Test Operator',
        toolVersion: TOOL_VERSION
      })
    }
    // Both imports on this installation, so both rename every row.
    const once = join(tempDir, 'once.birdbrain')
    await exportCaseArchive(source, once)
    const { newCaseId: renamedCaseId } = await importCaseArchive(once)
    const twice = join(tempDir, 'twice.birdbrain')
    await exportCaseArchive(renamedCaseId, twice)
    const { newCaseId } = await importCaseArchive(twice)

    vi.mocked(readFileSync).mockClear()
    await backfillCase(newCaseId, { toolVersion: TOOL_VERSION })
    expect(idMapReads()).toBe(1)
    expect(carriedMapReads()).toBe(1)
  })

  // Each Exhibit's Derived Files are matched against every `derivation` entry
  // in the Case, so resolving the parent through the maps once per entry read
  // them, and the Case's rows, the square of the thumbnails times.
  it('reads the own map and each carried map once per Derived File pass of a Case imported twice', async () => {
    const source = createCase({ name: 'Thumbnails' }).id
    ensureCaseDir(source)
    initManifest(join(tempDir, 'captures', source))
    const lifecycle = createCaptureLifecycle({
      selectorLifecycle: { runActiveSelectorsForCapture: vi.fn() } as unknown as SelectorLifecycle
    })
    for (let n = 0; n < 12; n++) {
      const body = `thumbnailed ${n}`
      await lifecycle.ingest({
        caseId: source,
        url: `https://example.com/${n}`,
        title: `Capture ${n}`,
        timestamp: '2026-04-05T12:00:00.000Z',
        stream: Readable.from([Buffer.from(body)]) as unknown as ReadableStream<Uint8Array>,
        textContent: body,
        headers: {},
        browserVersion: 'Chrome/120',
        userAgent: 'Mozilla/5.0',
        httpStatus: 200,
        operatorId: 'op-1',
        operatorName: 'Test Operator',
        toolVersion: TOOL_VERSION
      })
    }
    for (const { id, contentHash } of listExhibits(source)) {
      signDerivedFile({
        caseId: source,
        parentExhibitId: id,
        parentContentHash: contentHash,
        bytes: Buffer.from(`thumbnail of ${id}`)
      })
    }
    const once = join(tempDir, 'once.birdbrain')
    await exportCaseArchive(source, once)
    const { newCaseId: renamedCaseId } = await importCaseArchive(once)
    const twice = join(tempDir, 'twice.birdbrain')
    await exportCaseArchive(renamedCaseId, twice)
    const { newCaseId } = await importCaseArchive(twice)

    vi.mocked(readFileSync).mockClear()
    const verified = await verifyCaseDerivedFiles(newCaseId)

    expect([...verified.values()].flat().map(({ status }) => status)).toEqual(
      Array(12).fill('verified')
    )
    expect(idMapReads()).toBe(1)
    expect(carriedMapReads()).toBe(1)
  })

  // Every `deletion` entry of a batch names its Capture by the id the signed
  // entry carries, which on a renamed row resolves through the maps.
  it('reads the own map and each carried map once per batch delete of a Case imported twice', async () => {
    const source = createCase({ name: 'Deleted' }).id
    ensureCaseDir(source)
    initManifest(join(tempDir, 'captures', source))
    const lifecycle = createCaptureLifecycle({
      selectorLifecycle: { runActiveSelectorsForCapture: vi.fn() } as unknown as SelectorLifecycle
    })
    for (let n = 0; n < 12; n++) {
      const body = `deleted ${n}`
      await lifecycle.ingest({
        caseId: source,
        url: `https://example.com/${n}`,
        title: `Capture ${n}`,
        timestamp: '2026-04-05T12:00:00.000Z',
        stream: Readable.from([Buffer.from(body)]) as unknown as ReadableStream<Uint8Array>,
        textContent: body,
        headers: {},
        browserVersion: 'Chrome/120',
        userAgent: 'Mozilla/5.0',
        httpStatus: 200,
        operatorId: 'op-1',
        operatorName: 'Test Operator',
        toolVersion: TOOL_VERSION
      })
    }
    const signedIds = listExhibits(source).map(({ id }) => id)
    const once = join(tempDir, 'once.birdbrain')
    await exportCaseArchive(source, once)
    const { newCaseId: renamedCaseId } = await importCaseArchive(once)
    const twice = join(tempDir, 'twice.birdbrain')
    await exportCaseArchive(renamedCaseId, twice)
    const { newCaseId } = await importCaseArchive(twice)
    const rows = listExhibits(newCaseId).map(({ id }) => id)
    expect(rows.some((id) => signedIds.includes(id))).toBe(false)

    vi.mocked(readFileSync).mockClear()
    const { deletedIds } = await lifecycle.deleteMany(newCaseId, rows)

    expect(deletedIds).toHaveLength(12)
    expect(idMapReads()).toBe(1)
    expect(carriedMapReads()).toBe(1)
    const deletions = readFileSync(join(tempDir, 'captures', newCaseId, 'manifest.jsonl'), 'utf-8')
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line))
      .filter(({ type }) => type === 'deletion')
    expect(deletions.map(({ captureId }) => captureId).sort()).toEqual([...signedIds].sort())
  })

  // #2283 as triage reproduced it: with the latest map gone, nothing confirms the renames, so a
  // batch refuses every row rather than sign their row ids (ADR-0059, rule 2).
  it('refuses every renamed Capture of a batch delete once the latest id map is gone', async () => {
    const lifecycle = createCaptureLifecycle({
      selectorLifecycle: { runActiveSelectorsForCapture: vi.fn() } as unknown as SelectorLifecycle
    })
    const source = await ingestCase(lifecycle, 'Unconfirmed', 12)
    const once = join(tempDir, 'once.birdbrain')
    await exportCaseArchive(source, once)
    const { newCaseId: renamedCaseId } = await importCaseArchive(once)
    const twice = join(tempDir, 'twice.birdbrain')
    await exportCaseArchive(renamedCaseId, twice)
    const { newCaseId } = await importCaseArchive(twice)
    const caseDir = join(tempDir, 'captures', newCaseId)
    rmSync(join(caseDir, IMPORT_ID_MAP_FILENAME))
    const before = readFileSync(join(caseDir, 'manifest.jsonl'))
    const rows = listExhibits(newCaseId).map(({ id }) => id)

    const { outcomes, deletedIds } = await lifecycle.deleteMany(newCaseId, rows)

    expect(deletedIds).toEqual([])
    expect(outcomes).toEqual(
      rows.map((captureId) => ({ captureId, status: 'rejected', reason: 'unconfirmed_id' }))
    )
    expect(readFileSync(join(caseDir, 'manifest.jsonl'))).toEqual(before)
    expect(listExhibits(newCaseId)).toHaveLength(12)
  })

  // ADR-0059, rule 2: the backfill signs no `derivation` entry under an unconfirmed id, and logs.
  // It records nothing either, so the next launch logs it again (the log bridge does not toast it).
  it('signs no thumbnail for a renamed Capture whose id map is gone', async () => {
    const lifecycle = createCaptureLifecycle({
      selectorLifecycle: { runActiveSelectorsForCapture: vi.fn() } as unknown as SelectorLifecycle
    })
    const screenshot = await sharp({
      create: { width: 8, height: 8, channels: 3, background: '#3366cc' }
    })
      .png()
      .toBuffer()
    const source = await ingestCase(lifecycle, 'Thumbless', 1, screenshot)
    const archive = join(tempDir, 'thumbless.birdbrain')
    await exportCaseArchive(source, archive)
    const { newCaseId } = await importCaseArchive(archive)
    const caseDir = join(tempDir, 'captures', newCaseId)
    rmSync(join(caseDir, IMPORT_ID_MAP_FILENAME))
    const [row] = listExhibits(newCaseId)
    const warned = vi.spyOn(logger, 'warn')

    const result = await backfillCase(newCaseId, { toolVersion: TOOL_VERSION })
    await backfillCase(newCaseId, { toolVersion: TOOL_VERSION })

    expect(result.thumbnailsAnchored).toBe(0)
    const unconfirmed = warned.mock.calls.filter(
      ([, code]) => code === 'exhibits.thumbnail_unconfirmed_id'
    )
    expect(unconfirmed).toEqual([
      ['exhibits', 'exhibits.thumbnail_unconfirmed_id', { caseId: newCaseId, exhibitId: row.id }],
      ['exhibits', 'exhibits.thumbnail_unconfirmed_id', { caseId: newCaseId, exhibitId: row.id }]
    ])
    const derivations = readFileSync(join(caseDir, 'manifest.jsonl'), 'utf-8')
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line))
      .filter(({ type }) => type === 'derivation')
    expect(derivations).toEqual([])
    warned.mockRestore()
  })

  // With no operator name, a thumbnail it would not sign holds nothing back (X47).
  it('does not hold the Case back for a renamed Capture whose id map is gone', async () => {
    const lifecycle = createCaptureLifecycle({
      selectorLifecycle: { runActiveSelectorsForCapture: vi.fn() } as unknown as SelectorLifecycle
    })
    const screenshot = await sharp({
      create: { width: 8, height: 8, channels: 3, background: '#3366cc' }
    })
      .png()
      .toBuffer()
    const source = await ingestCase(lifecycle, 'Nameless', 1, screenshot)
    const archive = join(tempDir, 'nameless.birdbrain')
    await exportCaseArchive(source, archive)
    const { newCaseId } = await importCaseArchive(archive)
    rmSync(join(tempDir, 'captures', newCaseId, IMPORT_ID_MAP_FILENAME))
    updateSettings({ operatorName: '' })

    const result = await backfillCase(newCaseId, { toolVersion: TOOL_VERSION })

    expect(result.skipped).toBeUndefined()
    expect(result.thumbnailsAnchored).toBe(0)
  })

  // The same Case with its map in place signs the thumbnail under the id the map confirms.
  it('signs the thumbnail of a renamed Capture under the id its id map confirms', async () => {
    const lifecycle = createCaptureLifecycle({
      selectorLifecycle: { runActiveSelectorsForCapture: vi.fn() } as unknown as SelectorLifecycle
    })
    const screenshot = await sharp({
      create: { width: 8, height: 8, channels: 3, background: '#3366cc' }
    })
      .png()
      .toBuffer()
    const source = await ingestCase(lifecycle, 'Thumbed', 1, screenshot)
    const [signed] = listExhibits(source)
    const archive = join(tempDir, 'thumbed.birdbrain')
    await exportCaseArchive(source, archive)
    const { newCaseId } = await importCaseArchive(archive)
    const caseDir = join(tempDir, 'captures', newCaseId)

    const result = await backfillCase(newCaseId, { toolVersion: TOOL_VERSION })

    expect(result.thumbnailsAnchored).toBe(1)
    const derivations = readFileSync(join(caseDir, 'manifest.jsonl'), 'utf-8')
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line))
      .filter(({ type }) => type === 'derivation')
    expect(derivations.map(({ parentExhibitId }) => parentExhibitId)).toEqual([signed.id])
  })

  async function ingestCase(
    lifecycle: ReturnType<typeof createCaptureLifecycle>,
    name: string,
    count: number,
    screenshot?: Buffer
  ): Promise<string> {
    const source = createCase({ name }).id
    ensureCaseDir(source)
    initManifest(join(tempDir, 'captures', source))
    for (let n = 0; n < count; n++) {
      const body = `${name} ${n}`
      await lifecycle.ingest({
        caseId: source,
        url: `https://example.com/${n}`,
        title: `Capture ${n}`,
        timestamp: '2026-04-05T12:00:00.000Z',
        stream: Readable.from([Buffer.from(body)]) as unknown as ReadableStream<Uint8Array>,
        textContent: body,
        ...(screenshot ? { screenshot } : {}),
        headers: {},
        browserVersion: 'Chrome/120',
        userAgent: 'Mozilla/5.0',
        httpStatus: 200,
        operatorId: 'op-1',
        operatorName: 'Test Operator',
        toolVersion: TOOL_VERSION
      })
    }
    return source
  }
})
