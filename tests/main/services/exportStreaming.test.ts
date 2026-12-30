import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createHash } from 'crypto'
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'fs'
import { join } from 'path'
import { tmpdir } from 'os'
import { closeDatabase } from '@main/services/db/core'
import * as manifest from '@main/services/manifest'
import type { CaptureLifecycle } from '@main/services/captureLifecycle'
import { generateReport } from '@main/services/export'
import { PACKAGE_FILE_CHUNK_BYTES } from '@main/services/packageFile'
import { createStoredZip } from '@main/services/zip'
import { readStoredZip } from '@main/services/zipRead'
import { seededBytes } from '../../helpers/seededBytes'
import { annotatedCase, BLACK, pixelsOf, reportImages } from '../../helpers/annotatedCase'
import {
  ingestLargePage,
  openStreamedExportCase,
  streamedExportOptions
} from '../../helpers/streamedExportCase'

// The export writes its zip one chunk at a time (#932). These pin that what it writes is the
// zip the in-memory writer builds from the same members, for a page archive many chunks
// long, and that a file changed between the export's first read and the zip write stops it.
// So does the report with its screenshots (#2304): each is the base64 text of its file, a
// failure part way leaves nothing behind, and neither does an image drawn for the export.
// The export's peak memory is pinned in exportMemory.test.ts.

const EVIDENCE = { format: 'zip', exportClass: 'evidence' } as const
const WORKING_COPY = { format: 'zip', exportClass: 'working-copy' } as const
const HTML = { format: 'html', exportClass: 'evidence' } as const

const PAGE_BYTES = 5 * PACKAGE_FILE_CHUNK_BYTES + 4321

describe('streamed export', () => {
  let tempDir: string
  let caseId: string
  let lifecycle: CaptureLifecycle

  beforeEach(async () => {
    tempDir = mkdtempSync(join(tmpdir(), 'bb-export-stream-'))
    ;({ caseId, lifecycle } = await openStreamedExportCase(tempDir))
  })

  afterEach(() => {
    vi.useRealTimers()
    vi.restoreAllMocks()
    closeDatabase()
    rmSync(tempDir, { recursive: true, force: true })
  })

  it('writes the zip the in-memory writer builds from the same members', async () => {
    const pages = [1, 2, 3].map((seed) => seededBytes(PAGE_BYTES, seed))
    for (const [n, bytes] of pages.entries()) await ingestLargePage(caseId, n, bytes)
    const outputPath = join(tempDir, 'large.zip')

    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(new Date(2026, 10, 28, 9, 30, 0))
    await generateReport(caseId, streamedExportOptions(outputPath), lifecycle)

    const written = readFileSync(outputPath)
    const members = readStoredZip(written)
    const enclosedPages = [...members].filter(([name]) => name.endsWith('.mhtml'))
    expect(enclosedPages.map(([, bytes]) => bytes.length)).toEqual([
      PAGE_BYTES,
      PAGE_BYTES,
      PAGE_BYTES
    ])
    // Each source page is enclosed once, whatever order the zip holds them in.
    const digests = (all: Buffer[]): string[] =>
      all.map((bytes) => createHash('sha256').update(bytes).digest('hex')).sort()
    expect(digests(enclosedPages.map(([, bytes]) => bytes))).toEqual(digests(pages))
    const rebuilt = createStoredZip([...members].map(([name, data]) => ({ name, data })))
    expect(written.equals(rebuilt)).toBe(true)
  })

  it('stops, writes no package and keeps no export entry when a page changes before the write', async () => {
    const { capture } = await ingestLargePage(caseId, 0, seededBytes(PAGE_BYTES, 1))
    const pagePath = join(tempDir, 'captures', capture.mhtmlPath!)
    const outputPath = join(tempDir, 'changed.zip')
    // The export entry is appended after the contents decision read every file and before
    // the zip is written, so a change made here is one only the zip write can see.
    const append = manifest.appendManifestEntry
    vi.spyOn(manifest, 'appendManifestEntry').mockImplementation((...args) => {
      const changed = readFileSync(pagePath)
      changed[2 * PACKAGE_FILE_CHUNK_BYTES] ^= 0xff
      writeFileSync(pagePath, changed)
      return append(...args)
    })

    await expect(
      generateReport(caseId, streamedExportOptions(outputPath), lifecycle)
    ).rejects.toThrow(
      `${pagePath} changed on disk after the export first read it; no package was written.`
    )

    expect(existsSync(outputPath)).toBe(false)
    expect(readdirSync(tempDir).filter((name) => name.endsWith('.partial'))).toEqual([])
    const entryTypes = manifest
      .readEntries(readFileSync(join(tempDir, 'captures', caseId, 'manifest.jsonl'), 'utf-8'))
      .map(({ type }) => type)
    expect(entryTypes).toContain('capture')
    expect(entryTypes).not.toContain('export')
  })

  const small = (n: number): Buffer => Buffer.from(`<html>${n}</html>`)
  const withScreenshots = (
    outputPath: string,
    form: typeof EVIDENCE | typeof WORKING_COPY | typeof HTML
  ) => streamedExportOptions(outputPath, { screenshots: true }, form)
  const manifestTypes = (): string[] =>
    manifest
      .readEntries(readFileSync(join(tempDir, 'captures', caseId, 'manifest.jsonl'), 'utf-8'))
      .map(({ type }) => String(type))

  // One read chunk is not a multiple of the three bytes base64 encodes together, so each size
  // here ends on a different remainder after crossing chunk edges.
  it('holds each long screenshot as the base64 text of its file', async () => {
    const screenshots = [0, 1, 2].map((extra) =>
      seededBytes(3 * PACKAGE_FILE_CHUNK_BYTES + 99 + extra, 10 + extra)
    )
    for (const [n, bytes] of screenshots.entries()) {
      await ingestLargePage(caseId, n, small(n), bytes)
    }
    const zipPath = join(tempDir, 'shown.zip')
    const htmlPath = join(tempDir, 'shown.html')
    await generateReport(caseId, withScreenshots(zipPath, EVIDENCE), lifecycle)
    await generateReport(caseId, withScreenshots(htmlPath, HTML), lifecycle)

    const members = readStoredZip(readFileSync(zipPath))
    const packaged = members.get('report.html')!
    for (const html of [packaged.toString('utf-8'), readFileSync(htmlPath, 'utf-8')]) {
      const shown = [...html.matchAll(/data:image\/png;base64,([^"]*)"/g)].map(([, text]) => text)
      expect(shown.length).toBe(3)
      for (const bytes of screenshots) {
        expect(shown.includes(bytes.toString('base64'))).toBe(true)
      }
    }
    const { artifacts } = JSON.parse(members.get('evidence.json')!.toString('utf-8'))
    expect(artifacts).toContainEqual({
      path: 'report.html',
      sha256: createHash('sha256').update(packaged).digest('hex'),
      sizeBytes: packaged.length
    })
  })

  it('counts an empty screenshot, skips a missing one, and shows an image for neither', async () => {
    await ingestLargePage(caseId, 0, small(0), Buffer.alloc(0))
    await ingestLargePage(caseId, 1, small(1))
    const htmlPath = join(tempDir, 'empty.html')
    const copyPath = join(tempDir, 'empty.zip')
    await generateReport(caseId, withScreenshots(htmlPath, HTML), lifecycle)
    await generateReport(caseId, withScreenshots(copyPath, WORKING_COPY), lifecycle)

    expect(readFileSync(htmlPath, 'utf-8')).not.toContain('data:image')
    const copy = readStoredZip(readFileSync(copyPath))
    const marker = JSON.parse(copy.get('WORKING-COPY.json')!.toString('utf-8'))
    expect(marker.contents.screenshotCount).toBe(1)
    expect(marker.captures.map((c: { screenshotPath: unknown }) => c.screenshotPath)).toEqual([
      null,
      null
    ])
  })

  it.each([
    ['an Evidence Package', EVIDENCE],
    ['a Working Copy', WORKING_COPY],
    ['an HTML report', HTML]
  ])('leaves the file at the chosen place as it was when %s stops part way', async (_, form) => {
    const captures: string[] = []
    for (const n of [0, 1]) {
      const bytes = seededBytes(2 * PACKAGE_FILE_CHUNK_BYTES, 20 + n)
      const { capture } = await ingestLargePage(caseId, n, small(n), bytes)
      captures.push(join(tempDir, 'captures', capture.screenshotPath!))
    }
    const outputPath = join(tempDir, `stopped.${form.format}`)
    writeFileSync(outputPath, 'an earlier export')
    // Runs after the export has hashed every screenshot. The change is in the last byte of the
    // second one, so the write has begun when it stops.
    const change = (): void => {
      const changed = readFileSync(captures[1])
      changed[changed.length - 1] ^= 0xff
      writeFileSync(captures[1], changed)
    }
    const append = manifest.appendManifestEntry
    vi.spyOn(manifest, 'appendManifestEntry').mockImplementation((...args) => {
      change()
      return append(...args)
    })

    await expect(
      generateReport(caseId, withScreenshots(outputPath, form), lifecycle, (step) => {
        if (form === HTML && step === 'Generating report...') change()
      })
    ).rejects.toThrow(`${captures[1]} changed on disk after the export first read it`)

    expect(readFileSync(outputPath, 'utf-8')).toBe('an earlier export')
    expect(readdirSync(tempDir).filter((name) => name.endsWith('.partial'))).toEqual([])
    expect(manifestTypes()).toEqual(['capture', 'capture'])
  })
})

describe('an image drawn for a streamed export', () => {
  let held: Awaited<ReturnType<typeof annotatedCase>>
  let captureId: string
  let drawnDir: string

  beforeEach(async () => {
    held = await annotatedCase()
    captureId = await held.addCapture('Drawn page')
    held.save(captureId, [{ kind: 'redact', id: 'r', x: 70, y: 70, w: 20, h: 20, mode: 'solid' }])
    drawnDir = mkdtempSync(join(tmpdir(), 'bb-export-drawn-'))
    for (const name of ['TMPDIR', 'TEMP', 'TMP']) vi.stubEnv(name, drawnDir)
  })

  afterEach(() => {
    vi.unstubAllEnvs()
    vi.restoreAllMocks()
    held.close()
    rmSync(drawnDir, { recursive: true, force: true })
  })

  const drawnFiles = (): string[] =>
    (readdirSync(drawnDir, { recursive: true }) as string[]).filter((name) => name.endsWith('.png'))

  it.each([
    ['an Evidence Package', EVIDENCE],
    ['a Working Copy', WORKING_COPY]
  ])('waits in one temporary file for %s, which goes when the export ends', async (_, form) => {
    await held.addCapture('Page with nothing drawn on it')
    const append = manifest.appendManifestEntry
    let during: string[] = []
    vi.spyOn(manifest, 'appendManifestEntry').mockImplementation((...args) => {
      during = drawnFiles()
      return append(...args)
    })
    const { zip } = await held.exportZip(form)

    const image =
      form === EVIDENCE
        ? reportImages(zip.get('report.html')!.toString('utf-8'))[0]
        : zip.get(`screenshots/${captureId}.png`)!
    expect((await pixelsOf(image))(80, 80)).toEqual(BLACK)
    expect(during).toHaveLength(1)
    expect(readdirSync(drawnDir)).toEqual([])
  })

  it('goes when the write fails', async () => {
    let during: string[] = []
    vi.spyOn(manifest, 'appendManifestEntry').mockImplementation(() => {
      during = drawnFiles()
      throw new Error('The entry failed.')
    })
    await expect(held.exportZip()).rejects.toThrow('The entry failed.')
    expect(during).toHaveLength(1)
    expect(readdirSync(drawnDir)).toEqual([])
  })

  it('goes after an HTML report', async () => {
    const html = await held.exportHtml()
    expect((await pixelsOf(reportImages(html)[0]))(80, 80)).toEqual(BLACK)
    expect(readdirSync(drawnDir)).toEqual([])
  })
})
