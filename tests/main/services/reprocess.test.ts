import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { mkdtempSync, rmSync, mkdirSync, writeFileSync } from 'fs'
import { join } from 'path'
import { tmpdir } from 'os'

import { initDatabase, closeDatabase } from '@main/services/db/core'
import { createCase } from '@main/services/db/caseRepo'
import { insertCapture } from '@main/services/db/captureRepo'
import {
  getExtractedDataCountForCase,
  insertExtractedData
} from '@main/services/db/extractedDataRepo'
import * as extractedDataRepo from '@main/services/db/extractedDataRepo'
import { initStorage } from '@main/services/storage'
import { createCaptureLifecycle, type CaptureLifecycle } from '@main/services/captureLifecycle'
import { createSelectorLifecycle } from '@main/services/selectorLifecycle'
import { inProcessExtraction } from '../../helpers/inProcessExtraction'

function writeHtml(root: string, caseId: string, captureId: string, html: string): void {
  const dir = join(root, caseId)
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, `${captureId}.html`), html, 'utf-8')
}

describe('captureLifecycle.reprocessCase', () => {
  let tempDir: string
  let captureLifecycle: CaptureLifecycle

  beforeEach(async () => {
    tempDir = mkdtempSync(join(tmpdir(), 'birdbrain-reprocess-'))
    initStorage(tempDir)
    await initDatabase(':memory:')
    const selectorLifecycle = createSelectorLifecycle({ emitRematched: () => {} })
    captureLifecycle = createCaptureLifecycle({
      selectorLifecycle,
      extraction: inProcessExtraction()
    })
  })

  afterEach(() => {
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

    expect(getExtractedDataCountForCase(c.id)).toBeGreaterThan(0)
    expect(result.failed).toEqual([cap.id])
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
      insertCapture({
        caseId: c.id,
        url: `https://a${i}`,
        title: `A${i}`,
        hash: `h${i}`,
        timestamp: new Date().toISOString()
      })
    }

    const spy = vi.spyOn(global, 'setImmediate')

    await captureLifecycle.reprocessCase(c.id)

    // reprocessCase awaits setImmediate once per capture: 5 captures -> 5 calls.
    // The field build arrives with each capture's extraction reply, so there is
    // no second pass over the Case to yield in; the fake child answers on a
    // timer, never on setImmediate, so these are the lifecycle's own.
    expect(spy).toHaveBeenCalledTimes(5)
    spy.mockRestore()
  })
})
