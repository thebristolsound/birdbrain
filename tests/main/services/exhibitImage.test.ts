import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { createHash } from 'crypto'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs'
import { join } from 'path'
import { tmpdir } from 'os'
import { ensureCaseDir, initStorage } from '@main/services/storage'
import { closeDatabase, initDatabase } from '@main/services/db/core'
import { createCase } from '@main/services/db/caseRepo'
import { getExhibit } from '@main/services/db/exhibitRepo'
import { commitStagedFiles, uploadToStaging } from '@main/services/staging'
import { getCaseInventory, verifyExhibit } from '@main/services/exhibits'
import { initManifest } from '@main/services/manifest'
import { initInstallationId, resetInstallationId } from '@main/services/installationId'
import { initSettings, updateSettings } from '@main/services/settings'
import type { Exhibit } from '@shared/types'

// An image Exhibit's stored bytes (#2551). Uploaded files are the only image Exhibits this
// build makes; a synced or imported one is the same row read the same way.

const PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==',
  'base64'
)
const PNG_SHA256 = '6b7fa434f92a8b80aab02d9bf1a12e49ffcae424e4013a1c4f68b67e3d2bbcd0'

const after = (...head: number[]): Buffer => Buffer.concat([Buffer.from(head), Buffer.alloc(40)])
const TIFF = after(0x49, 0x49, 0x2a, 0x00)

// The first bytes each format starts with, which is all the kind is decided from.
const FORMATS: [name: string, bytes: Buffer][] = [
  ['a.png', PNG],
  ['b.jpg', after(0xff, 0xd8, 0xff, 0xe0)],
  ['c.gif', after(...Buffer.from('GIF89a'))],
  ['d.webp', after(...Buffer.from('RIFF....WEBPVP8 '))],
  ['e.bmp', after(0x42, 0x4d)],
  ['f.tif', TIFF],
  ['g.tif', after(0x4d, 0x4d, 0x00, 0x2a)]
]

const SVG = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><script>1</script></svg>')

describe('the stored bytes of an image Exhibit (#2551)', () => {
  let tempDir: string
  let storageRoot: string
  let uploads: string
  let caseId: string

  async function pool(name: string, bytes: Buffer): Promise<string> {
    const source = join(uploads, name)
    writeFileSync(source, bytes)
    const [row] = await uploadToStaging(caseId, [source])
    return row.id
  }

  async function commit(name: string, bytes: Buffer): Promise<Exhibit> {
    const { outcomes } = await commitStagedFiles(caseId, [await pool(name, bytes)])
    const [outcome] = outcomes
    if (outcome.status !== 'committed') throw new Error(`not committed: ${outcome.status}`)
    return getExhibit(outcome.exhibitId)!
  }

  const stored = (exhibit: Exhibit): string => join(storageRoot, exhibit.path!)

  beforeEach(async () => {
    tempDir = mkdtempSync(join(tmpdir(), 'birdbrain-exhibit-image-'))
    storageRoot = join(tempDir, 'captures')
    uploads = join(tempDir, 'uploads')
    mkdirSync(uploads)
    initStorage(storageRoot)
    await initDatabase(':memory:')
    initSettings(tempDir)
    updateSettings({ operatorName: 'Test Operator' })
    resetInstallationId()
    initInstallationId(tempDir)
    caseId = createCase({ name: 'Images' }).id
    ensureCaseDir(caseId)
    initManifest(join(storageRoot, caseId))
  })

  afterEach(() => {
    closeDatabase()
    resetInstallationId()
    rmSync(tempDir, { recursive: true, force: true })
  })

  // Known answer: the digest of the pinned PNG, as committed and as verified.
  it('stores the uploaded bytes unchanged, with the pinned SHA-256', async () => {
    const exhibit = await commit('pixel.png', PNG)

    expect(exhibit.contentHash).toBe(PNG_SHA256)
    expect(
      createHash('sha256')
        .update(readFileSync(stored(exhibit)))
        .digest('hex')
    ).toBe(PNG_SHA256)
    expect(await verifyExhibit(caseId, exhibit.id)).toMatchObject({ status: 'verified' })
  })

  it('classes PNG, JPEG, GIF, WebP, BMP and TIFF as image, and an SVG as attachment', async () => {
    for (const [name, bytes] of FORMATS) await commit(name, bytes)
    // The name says PNG; the bytes decide.
    await commit('drawing.png', SVG)

    const kinds = getCaseInventory(caseId).rows.map((row) =>
      row.entity === 'exhibit' ? [row.name, row.kind] : null
    )
    expect(kinds).toEqual([
      ...FORMATS.map(([name]) => [name, 'image']),
      ['drawing.png', 'attachment']
    ])
  })
})
