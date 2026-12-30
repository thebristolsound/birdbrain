import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs'
import { join } from 'path'
import { tmpdir } from 'os'
import sharp from 'sharp'
import type { AnnotationPin, AnnotationShape } from '@shared/types'
import { closeDatabase, getDb, initDatabase } from '@main/services/db/core'
import { createCase } from '@main/services/db/caseRepo'
import { insertCapture } from '@main/services/db/captureRepo'
import { ensureCaseDir, getStorageRoot, initStorage } from '@main/services/storage'
import { defaultCaptureStore } from '@main/services/captureStore'
import { initManifest } from '@main/services/manifest'
import { createCaptureLifecycle } from '@main/services/captureLifecycle'
import { createSelectorLifecycle } from '@main/services/selectorLifecycle'
import { deletePin, getAnnotations, saveAnnotations, upsertPin } from '@main/services/annotations'
import { generateReport } from '@main/services/export'
import { readStoredZip } from '@main/services/zipRead'
import { initSettings, updateSettings } from '@main/services/settings'
import { initInstallationId, resetInstallationId } from '@main/services/installationId'
import { legendRows } from '../../helpers/annotatedCase'

// The known answer of a burned report around a removed pin (#2527): the editor's Undo and delete
// each call deletePin and save the canvas without the marker, and these are the exact legend and
// the pixels the report carries before and after that.

const SIZE = 100
const WHITE = [255, 255, 255]
// This installation's pins take the light-theme accent (#2542).
const PIN_ACCENT = [67, 70, 209]
// Inside the drawn pin, 10 px above its tip and clear of the number above that.
const OFFSET = 10

describe('the report around a removed pin', () => {
  let tempDir: string
  let caseId: string
  let captureId: string
  const lifecycle = createCaptureLifecycle({
    selectorLifecycle: createSelectorLifecycle({ emitRematched: () => {} })
  })

  beforeEach(async () => {
    tempDir = mkdtempSync(join(tmpdir(), 'bb-export-pin-legend-'))
    initStorage(join(tempDir, 'captures'))
    await initDatabase(':memory:')
    resetInstallationId()
    initInstallationId(tempDir)
    initSettings(tempDir)
    updateSettings({ operatorName: 'Test Operator', operatorRole: '', operatorOrganization: '' })
    caseId = createCase({ name: 'Removed pins' }).id
    ensureCaseDir(caseId)
    initManifest(join(getStorageRoot(), caseId))
    captureId = insertCapture({
      caseId,
      url: 'https://example.com/pins',
      title: 'Pins',
      hash: 'h',
      timestamp: '2026-12-17T09:00:00.000Z'
    }).id
    const white = await sharp({
      create: { width: SIZE, height: SIZE, channels: 3, background: '#ffffff' }
    })
      .png()
      .toBuffer()
    writeFileSync(defaultCaptureStore.artifactPaths(caseId, captureId, 'png').abs, white)
  })

  afterEach(() => {
    closeDatabase()
    resetInstallationId()
    rmSync(tempDir, { recursive: true, force: true })
  })

  const marker = (pin: AnnotationPin, x: number): AnnotationShape => ({
    kind: 'pin',
    id: `shape-${pin.number}`,
    pinId: pin.id,
    number: pin.number,
    x,
    y: 50
  })
  const save = (shapes: AnnotationShape[]) =>
    saveAnnotations({ captureId, shapes, imageWidth: SIZE, imageHeight: SIZE })

  async function report() {
    const outputPath = join(tempDir, 'package.zip')
    await generateReport(
      caseId,
      {
        format: 'zip',
        exportClass: 'evidence',
        include: {
          captures: true,
          screenshots: true,
          auditTrail: false,
          notes: false,
          annotations: 'burned'
        },
        outputPath
      },
      lifecycle
    )
    const html = readStoredZip(readFileSync(outputPath)).get('report.html')!.toString('utf-8')
    const image = html.match(/data:image\/png;base64,([A-Za-z0-9+/=]+)" alt="Exhibit/)
    if (!image) throw new Error('no exhibit image in the report')
    const { data, info } = await sharp(Buffer.from(image[1], 'base64'))
      .removeAlpha()
      .raw()
      .toBuffer({ resolveWithObject: true })
    return {
      html,
      legend: legendRows(html).map(([number, , , note]) => [number, note]),
      pixel: (x: number, y: number) => {
        const at = (y * info.width + x) * info.channels
        return [...data.subarray(at, at + 3)]
      }
    }
  }

  it('prints and draws both pins while both are held', async () => {
    const first = upsertPin({ captureId, body: 'First note' })
    const second = upsertPin({ captureId, body: 'Second note' })
    save([marker(first, 25), marker(second, 75)])

    const { legend, pixel } = await report()
    expect(legend).toEqual([
      ['1', 'First note'],
      ['2', 'Second note']
    ])
    expect(pixel(25, 50 - OFFSET)).toEqual(PIN_ACCENT)
    expect(pixel(75, 50 - OFFSET)).toEqual(PIN_ACCENT)
  })

  it('prints and draws the other pin alone once one is removed', async () => {
    const first = upsertPin({ captureId, body: 'First note' })
    const second = upsertPin({ captureId, body: 'Second note' })
    save([marker(first, 25), marker(second, 75)])

    deletePin(second.id)
    save([marker(first, 25)])

    const { html, legend, pixel } = await report()
    expect(legend).toEqual([['1', 'First note']])
    expect(html).not.toContain('Second note')
    expect(pixel(25, 50 - OFFSET)).toEqual(PIN_ACCENT)
    expect(pixel(75, 50 - OFFSET)).toEqual(WHITE)
  })

  // A known answer for the pin notes of #2540: a pin an earlier release wrote has its text in its
  // own row and no Note, and the legend prints that text.
  it('prints the text of a pin an earlier release wrote, which has no Note', async () => {
    getDb()
      .prepare(
        `INSERT INTO annotation_pins (id, capture_id, number, body, created_at, updated_at)
         VALUES ('older-pin', ?, 1, 'Older text', '2026-11-01T00:00:00.000Z', '2026-11-01T00:00:00.000Z')`
      )
      .run(captureId)
    save([marker(getAnnotations(captureId).pins[0], 25)])

    const { legend } = await report()
    expect(legend).toEqual([['1', 'Older text']])
  })

  it('prints no legend once the only pin is removed', async () => {
    const only = upsertPin({ captureId, body: 'Only note' })
    save([marker(only, 25)])

    deletePin(only.id)
    save([])

    expect(getAnnotations(captureId).pins).toEqual([])
    const { html, legend, pixel } = await report()
    expect(legend).toEqual([])
    expect(html).not.toContain('Annotation legend')
    expect(html).not.toContain('Only note')
    expect(pixel(25, 50 - OFFSET)).toEqual(WHITE)
  })

  // #2538 keeps a deleted pin's record in every Case, as a Shared Case already does: the record
  // is kept, marked deleted, and neither the pin nor its note prints.
  it('prints and draws neither a deleted pin nor its note in a Shared Case, whose record is kept', async () => {
    getDb()
      .prepare("UPDATE cases SET shared_at = '2026-10-01T00:00:00.000Z' WHERE id = ?")
      .run(caseId)
    const first = upsertPin({ captureId, body: 'First note' })
    const second = upsertPin({ captureId, body: 'Second note' })
    save([marker(first, 25), marker(second, 75)])

    deletePin(second.id)
    save([marker(first, 25)])

    expect(getDb().prepare('SELECT COUNT(*) FROM annotation_pins').pluck().get()).toBe(2)
    const { html, legend, pixel } = await report()
    expect(legend).toEqual([['1', 'First note']])
    expect(html).not.toContain('Second note')
    expect(pixel(25, 50 - OFFSET)).toEqual(PIN_ACCENT)
    expect(pixel(75, 50 - OFFSET)).toEqual(WHITE)
  })
})
