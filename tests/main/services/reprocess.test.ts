import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { mkdtempSync, rmSync, mkdirSync, unlinkSync, writeFileSync } from 'fs'
import { basename, join } from 'path'
import { tmpdir } from 'os'

import { initDatabase, closeDatabase, getDb } from '@main/services/db/core'
import { createCase } from '@main/services/db/caseRepo'
import { deleteCapture, insertCapture } from '@main/services/db/captureRepo'
import {
  collectExtractedDataForCase,
  getExtractedDataCountForCase,
  insertExtractedData
} from '@main/services/db/extractedDataRepo'
import * as extractedDataRepo from '@main/services/db/extractedDataRepo'
import { initStorage } from '@main/services/storage'
import { createCaptureLifecycle, type CaptureLifecycle } from '@main/services/captureLifecycle'
import { createSelectorLifecycle } from '@main/services/selectorLifecycle'
import { disposeLogger, initLogger, readRecentEntries } from '@main/services/logger'
import { inProcessExtraction } from '../../helpers/inProcessExtraction'

function writeHtml(root: string, caseId: string, captureId: string, html: string): void {
  const dir = join(root, caseId)
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, `${captureId}.html`), html, 'utf-8')
}

function writeMhtml(root: string, caseId: string, captureId: string, mhtml: string): void {
  const dir = join(root, caseId)
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, `${captureId}.mhtml`), mhtml, 'utf-8')
}

function storedValues(caseId: string): unknown[] {
  return collectExtractedDataForCase(caseId).map(({ value }) => value)
}

// What Chromium saves for an address that serves an image: a valid MHTML with no text/html part.
const IMAGE_MHTML = [
  'MIME-Version: 1.0',
  'Content-Type: multipart/related; type="image/png"; boundary="B"',
  '',
  '--B',
  'Content-Type: image/png',
  'Content-Transfer-Encoding: base64',
  'Content-Location: https://a/photo.png',
  '',
  'iVBORw0KGgo=',
  '--B--',
  ''
].join('\r\n')

describe('captureLifecycle.reprocessCase', () => {
  let tempDir: string
  let captureLifecycle: CaptureLifecycle

  beforeEach(async () => {
    tempDir = mkdtempSync(join(tmpdir(), 'birdbrain-reprocess-'))
    initStorage(tempDir)
    await initDatabase(':memory:')
    initLogger(tempDir, 'reprocess-test-session')
    const selectorLifecycle = createSelectorLifecycle({ emitRematched: () => {} })
    captureLifecycle = createCaptureLifecycle({
      selectorLifecycle,
      extraction: inProcessExtraction()
    })
  })

  afterEach(() => {
    disposeLogger()
    closeDatabase()
    rmSync(tempDir, { recursive: true, force: true })
  })

  it('returns processed count = number of captures (including skipped)', async () => {
    const c = createCase({ name: 'C' })
    insertCapture({
      caseId: c.id,
      url: 'https://a',
      title: 'A',
      hash: 'h1',
      timestamp: new Date().toISOString()
    })
    insertCapture({
      caseId: c.id,
      url: 'https://b',
      title: 'B',
      hash: 'h2',
      timestamp: new Date().toISOString()
    })
    // No source files written — both should be counted but extract nothing
    const result = await captureLifecycle.reprocessCase(c.id)
    expect(result.processed).toBe(2)
    expect(result.failed).toHaveLength(2)
  })

  it('returns processed: 0 when the case has no captures', async () => {
    const c = createCase({ name: 'Empty' })
    const result = await captureLifecycle.reprocessCase(c.id)
    expect(result).toEqual({ processed: 0, failed: [] })
  })

  it('clears legacy extracted rows even when the source file is missing now', async () => {
    const c = createCase({ name: 'C' })
    const cap = insertCapture({
      caseId: c.id,
      url: 'https://a',
      title: 'A',
      hash: 'h1',
      timestamp: new Date().toISOString()
    })

    // Pre-seed a stale extracted row
    insertExtractedData(cap.id, c.id, 'https://a', [
      { category: 'ioc', subcategory: 'email', value: 'legacy@example.com' }
    ])
    expect(getExtractedDataCountForCase(c.id)).toBeGreaterThan(0)

    await captureLifecycle.reprocessCase(c.id)

    // No source file → re-extraction inserts nothing → the count is now 0
    expect(getExtractedDataCountForCase(c.id)).toBe(0)
  })

  it('keeps the existing extracted rows when the new extraction fails', async () => {
    const c = createCase({ name: 'C' })
    const cap = insertCapture({
      caseId: c.id,
      url: 'https://a',
      title: 'A',
      hash: 'h1',
      timestamp: new Date().toISOString()
    })
    insertExtractedData(cap.id, c.id, 'https://a', [
      { category: 'ioc', subcategory: 'email', value: 'kept@example.com' }
    ])

    // A directory where the .html file is expected makes the read throw, so the
    // new extraction fails and the old rows must survive.
    mkdirSync(join(tempDir, c.id, `${cap.id}.html`), { recursive: true })

    const result = await captureLifecycle.reprocessCase(c.id)

    expect(storedValues(c.id)).toEqual(['kept@example.com'])
    expect(result.failed).toEqual([cap.id])
  })

  for (const [name, mhtml] of [
    ['is empty', ''],
    ['has headers and no HTML part', IMAGE_MHTML]
  ]) {
    it(`keeps the extracted rows of a stored page that ${name}, and reports it`, async () => {
      const c = createCase({ name: 'C' })
      const cap = insertCapture({
        caseId: c.id,
        url: 'https://a',
        title: 'A',
        hash: 'h1',
        timestamp: new Date().toISOString()
      })
      insertExtractedData(cap.id, c.id, 'https://a', [
        { category: 'ioc', subcategory: 'email', value: 'kept@example.com' }
      ])
      writeMhtml(tempDir, c.id, cap.id, mhtml)

      const result = await captureLifecycle.reprocessCase(c.id)

      expect(storedValues(c.id)).toEqual(['kept@example.com'])
      expect(result).toEqual({ processed: 1, failed: [cap.id] })
    })
  }

  it('reports an empty stored page whose Capture has no extracted rows', async () => {
    const c = createCase({ name: 'C' })
    const cap = insertCapture({
      caseId: c.id,
      url: 'https://a',
      title: 'A',
      hash: 'h1',
      timestamp: new Date().toISOString()
    })
    writeMhtml(tempDir, c.id, cap.id, '')

    expect(await captureLifecycle.reprocessCase(c.id)).toEqual({ processed: 1, failed: [cap.id] })
    expect(storedValues(c.id)).toEqual([])
  })

  it('keeps the extracted rows of an empty legacy .html page, and reports it', async () => {
    const c = createCase({ name: 'C' })
    const cap = insertCapture({
      caseId: c.id,
      url: 'https://a',
      title: 'A',
      hash: 'h1',
      timestamp: new Date().toISOString()
    })
    insertExtractedData(cap.id, c.id, 'https://a', [
      { category: 'ioc', subcategory: 'email', value: 'kept@example.com' }
    ])
    writeHtml(tempDir, c.id, cap.id, '')

    expect(await captureLifecycle.reprocessCase(c.id)).toEqual({ processed: 1, failed: [cap.id] })
    expect(storedValues(c.id)).toEqual(['kept@example.com'])
  })

  it('logs which Capture kept its rows, and why', async () => {
    const c = createCase({ name: 'C' })
    const [empty, image] = ['02', '01'].map((day) => {
      const cap = insertCapture({
        caseId: c.id,
        url: `https://a/${day}`,
        title: day,
        hash: `h${day}`,
        timestamp: `2026-12-${day}T00:00:00.000Z`
      })
      insertExtractedData(cap.id, c.id, cap.url, [
        { category: 'ioc', subcategory: 'email', value: `kept-${day}@example.com` }
      ])
      return cap
    })
    writeMhtml(tempDir, c.id, empty.id, '')
    writeMhtml(tempDir, c.id, image.id, IMAGE_MHTML)

    await captureLifecycle.reprocessCase(c.id)

    const logged = readRecentEntries(50)
      .filter(({ code }) => code === 'capture.extraction_failed')
      .map(({ context, error }) => [context?.captureId, error?.code])
    expect(logged).toHaveLength(2)
    expect(logged).toContainEqual([empty.id, 'EXTRACTION_PAGE_UNREADABLE'])
    expect(logged).toContainEqual([image.id, 'EXTRACTION_PAGE_NO_HTML'])
  })

  it('does not report a Capture of an image, which never had extracted rows', async () => {
    const c = createCase({ name: 'C' })
    const cap = insertCapture({
      caseId: c.id,
      url: 'https://a/photo.png',
      title: 'A',
      hash: 'h1',
      timestamp: new Date().toISOString()
    })
    writeMhtml(tempDir, c.id, cap.id, IMAGE_MHTML)
    // Another Capture's rows, in the same Case, do not count as the image's own.
    const other = insertCapture({
      caseId: c.id,
      url: 'https://b',
      title: 'B',
      hash: 'h2',
      timestamp: new Date().toISOString()
    })
    insertExtractedData(other.id, c.id, 'https://b', [
      { category: 'ioc', subcategory: 'email', value: 'stale@example.com' }
    ])
    writeHtml(tempDir, c.id, other.id, '<html><body>other@desk.example.net</body></html>')

    expect(await captureLifecycle.reprocessCase(c.id)).toEqual({ processed: 2, failed: [] })
    const rows = collectExtractedDataForCase(c.id)
    expect(rows.map(({ value }) => value)).toContain('other@desk.example.net')
    expect(rows.filter((row) => row.capture_id === cap.id)).toEqual([])
  })

  it('reports a Capture whose page disappears before the process reads it', async () => {
    const c = createCase({ name: 'C' })
    const cap = insertCapture({
      caseId: c.id,
      url: 'https://a',
      title: 'A',
      hash: 'h1',
      timestamp: new Date().toISOString()
    })
    insertExtractedData(cap.id, c.id, 'https://a', [
      { category: 'ioc', subcategory: 'email', value: 'kept@example.com' }
    ])
    writeHtml(tempDir, c.id, cap.id, '<html><body>foo@example.com</body></html>')
    const client = inProcessExtraction()
    const extract = vi.fn<typeof client.extract>((request) => {
      unlinkSync(request.htmlPath)
      return client.extract(request)
    })
    const lifecycle = createCaptureLifecycle({
      selectorLifecycle: createSelectorLifecycle({ emitRematched: () => {} }),
      extraction: { ...client, extract }
    })

    expect(await lifecycle.reprocessCase(c.id)).toEqual({ processed: 1, failed: [cap.id] })
    expect(extract).toHaveBeenCalledTimes(1)
    // Cleared, as for a page that was already missing when the reprocess reached it.
    expect(storedValues(c.id)).toEqual([])
  })

  it('leaves a Capture deleted while the reprocess runs out of both counts', async () => {
    const c = createCase({ name: 'C' })
    // Listed newest first, so `first` is read before the other two. `first` is deleted
    // while its own page is being read, `waiting` before its turn comes.
    const [first, waiting, kept] = ['03', '02', '01'].map((day) =>
      insertCapture({
        caseId: c.id,
        url: `https://a/${day}`,
        title: day,
        hash: `h${day}`,
        timestamp: `2026-12-${day}T00:00:00.000Z`
      })
    )
    writeHtml(tempDir, c.id, first.id, '<html><body>first@example.com</body></html>')
    writeHtml(tempDir, c.id, waiting.id, '<html><body>waiting@example.com</body></html>')
    writeHtml(tempDir, c.id, kept.id, '<html><body>kept@desk.example.net</body></html>')
    const client = inProcessExtraction()
    const read: string[] = []
    const lifecycle = createCaptureLifecycle({
      selectorLifecycle: createSelectorLifecycle({ emitRematched: () => {} }),
      extraction: {
        ...client,
        extract: (request) => {
          read.push(request.htmlPath)
          if (request.htmlPath.includes(first.id)) {
            unlinkSync(request.htmlPath)
            deleteCapture(first.id)
            deleteCapture(waiting.id)
          }
          return client.extract(request)
        }
      }
    })

    expect(await lifecycle.reprocessCase(c.id)).toEqual({ processed: 1, failed: [] })
    expect(read.map((path) => basename(path, '.html'))).toEqual([first.id, kept.id])
    expect(storedValues(c.id)).toContain('kept@desk.example.net')
  })

  it('keeps the old rows when writing the new ones fails after the delete', async () => {
    const c = createCase({ name: 'C' })
    const cap = insertCapture({
      caseId: c.id,
      url: 'https://a',
      title: 'A',
      hash: 'h1',
      timestamp: new Date().toISOString()
    })
    insertExtractedData(cap.id, c.id, 'https://a', [
      { category: 'ioc', subcategory: 'email', value: 'kept@example.com' }
    ])
    writeHtml(tempDir, c.id, cap.id, '<html><body>new@desk.example.net</body></html>')
    getDb().exec(`
      CREATE TRIGGER refuse_extracted_insert BEFORE INSERT ON extracted_data
      BEGIN SELECT RAISE(ABORT, 'insert refused'); END`)

    const result = await captureLifecycle.reprocessCase(c.id)

    expect(storedValues(c.id)).toEqual(['kept@example.com'])
    expect(result).toEqual({ processed: 1, failed: [cap.id] })
  })

  it('re-extracts from the source HTML when present', async () => {
    const c = createCase({ name: 'C' })
    const cap = insertCapture({
      caseId: c.id,
      url: 'https://a',
      title: 'A',
      hash: 'h1',
      timestamp: new Date().toISOString()
    })
    writeHtml(
      tempDir,
      c.id,
      cap.id,
      '<html><body>contact: foo@example.com and visit https://target.example</body></html>'
    )

    await captureLifecycle.reprocessCase(c.id)

    expect(getExtractedDataCountForCase(c.id)).toBeGreaterThan(0)
  })

  it('continues past a capture whose extraction throws', async () => {
    const c = createCase({ name: 'C' })
    const cap1 = insertCapture({
      caseId: c.id,
      url: 'https://a',
      title: 'A',
      hash: 'h1',
      timestamp: new Date().toISOString()
    })
    const cap2 = insertCapture({
      caseId: c.id,
      url: 'https://b',
      title: 'B',
      hash: 'h2',
      timestamp: new Date().toISOString()
    })

    // cap1: write a directory where the .html file is expected so the read throws.
    // (the extraction process falls back to reading <captureId>.html as a buffer; if a
    // directory of that name exists, the read raises EISDIR.)
    const caseDir = join(tempDir, c.id)
    mkdirSync(caseDir, { recursive: true })
    mkdirSync(join(caseDir, `${cap1.id}.html`), { recursive: true })

    // cap2: a normal HTML source
    writeHtml(tempDir, c.id, cap2.id, '<html><body>email me at b@example.com</body></html>')

    const result = await captureLifecycle.reprocessCase(c.id)
    expect(result).toEqual({ processed: 2, failed: [cap1.id] })
    // cap2 should still have produced extracted rows
    expect(getExtractedDataCountForCase(c.id)).toBeGreaterThan(0)
  })

  it('continues past a capture whose deleteExtractedDataForCapture throws', async () => {
    const c = createCase({ name: 'C' })
    const cap1 = insertCapture({
      caseId: c.id,
      url: 'https://a',
      title: 'A',
      hash: 'h1',
      timestamp: new Date().toISOString()
    })
    const cap2 = insertCapture({
      caseId: c.id,
      url: 'https://b',
      title: 'B',
      hash: 'h2',
      timestamp: new Date().toISOString()
    })

    writeHtml(tempDir, c.id, cap2.id, '<html><body>email me at b@example.com</body></html>')

    // Throw only for cap1; cap2 should still get processed.
    const spy = vi
      .spyOn(extractedDataRepo, 'deleteExtractedDataForCapture')
      .mockImplementation((id: string) => {
        if (id === cap1.id) throw new Error('boom')
        return 0
      })

    const result = await captureLifecycle.reprocessCase(c.id)
    expect(result).toEqual({ processed: 2, failed: [cap1.id] })
    // cap2 should still have produced extracted rows despite cap1 throwing.
    expect(getExtractedDataCountForCase(c.id)).toBeGreaterThan(0)

    spy.mockRestore()
  })

  it('yields to the event loop between captures', async () => {
    const c = createCase({ name: 'C' })
    for (let i = 0; i < 5; i++) {
      const cap = insertCapture({
        caseId: c.id,
        url: `https://a${i}`,
        title: `A${i}`,
        hash: `h${i}`,
        timestamp: new Date().toISOString()
      })
      writeHtml(tempDir, c.id, cap.id, `<html><body>a${i}@example.com</body></html>`)
    }

    const spy = vi.spyOn(global, 'setImmediate')

    expect(await captureLifecycle.reprocessCase(c.id)).toEqual({ processed: 5, failed: [] })

    // reprocessCase awaits setImmediate once per capture: 5 captures -> 5 calls.
    // The field build arrives with each capture's extraction reply, so there is
    // no second pass over the Case to yield in; the fake child answers on a
    // timer, never on setImmediate, so these are the lifecycle's own.
    expect(spy).toHaveBeenCalledTimes(5)
    spy.mockRestore()
  })
})
