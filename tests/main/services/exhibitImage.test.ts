import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { createHash } from 'crypto'
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  symlinkSync,
  unlinkSync,
  writeFileSync
} from 'fs'
import { join } from 'path'
import { tmpdir } from 'os'
import { ensureCaseDir, initStorage } from '@main/services/storage'
import { closeDatabase, getDb, initDatabase } from '@main/services/db/core'
import { createCase } from '@main/services/db/caseRepo'
import { getExhibit, insertExhibit } from '@main/services/db/exhibitRepo'
import { commitStagedFiles, detectExhibitKind, uploadToStaging } from '@main/services/staging'
import {
  getCaseInventory,
  MAX_VIEWED_IMAGE_BYTES,
  readStoredImage,
  verifyExhibit
} from '@main/services/exhibits'
import { defaultCaptureStore } from '@main/services/captureStore'
import { initManifest } from '@main/services/manifest'
import { initInstallationId, resetInstallationId } from '@main/services/installationId'
import { initSettings, updateSettings } from '@main/services/settings'
import type { Exhibit } from '@shared/types'

// An image Exhibit's stored bytes (#2551). Uploaded files are the only image Exhibits this
// build makes; a synced or imported one is the same row read the same way.

// The size an open file reports, for a test to make a file look as it did before it grew.
const reported = vi.hoisted(() => ({ size: null as number | null }))
vi.mock('fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('fs/promises')>()
  return {
    ...actual,
    open: async (...args: Parameters<typeof actual.open>) => {
      const handle = await actual.open(...args)
      const { size } = reported
      if (size !== null) vi.spyOn(handle, 'stat').mockResolvedValue({ size } as never)
      return handle
    }
  }
})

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

  const dataUrl = (type: string, bytes: Buffer) => ({
    status: 'read',
    dataUrl: `data:image/${type};base64,${bytes.toString('base64')}`
  })

  // Every file under the storage root with its bytes' digest and its modified time.
  function onDisk(dir = storageRoot): string[] {
    return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
      const path = join(dir, entry.name)
      if (entry.isDirectory()) return onDisk(path)
      const digest = createHash('sha256').update(readFileSync(path)).digest('hex')
      return [`${path} ${digest} ${statSync(path).mtimeMs}`]
    })
  }

  describe('readStoredImage', () => {
    it('returns the stored bytes of each displayable format under the type its bytes state', async () => {
      const types = ['png', 'jpeg', 'gif', 'webp', 'bmp']
      for (const [index, type] of types.entries()) {
        const [, bytes] = FORMATS[index]
        // Every name claims TIFF, so a type taken from the name would fail here.
        const exhibit = await commit(`claims-${type}.tif`, bytes)
        expect(await readStoredImage(caseId, exhibit.id)).toEqual(dataUrl(type, bytes))
      }
    })

    it('reads a pooled image before its commit, and an Exhibit that came by another route', async () => {
      const pooled = await pool('pixel.png', PNG)
      expect(await readStoredImage(caseId, pooled)).toEqual(dataUrl('png', PNG))

      const { rel, abs } = defaultCaptureStore.exhibitPaths(caseId, 'image', 'saved.png')
      mkdirSync(join(storageRoot, caseId, 'images'), { recursive: true })
      writeFileSync(abs, PNG)
      insertExhibit({
        id: 'saved',
        caseId,
        kind: 'image',
        origin: 'web-save',
        name: 'saved.png',
        contentHash: PNG_SHA256,
        path: rel,
        committedAt: '2026-12-17T00:00:00.000Z'
      })
      expect(await readStoredImage(caseId, 'saved')).toEqual(dataUrl('png', PNG))
    })

    it('writes nothing: files, manifest, rows and the digest are as they were', async () => {
      const exhibit = await commit('pixel.png', PNG)
      await commit('scan.tif', TIFF)
      const rows = () =>
        ['exhibits', 'staging_files', 'derived_files'].map((table) =>
          getDb().prepare(`SELECT * FROM ${table}`).all()
        )
      const changes = () => getDb().prepare('SELECT total_changes() AS n').get()
      const before = { files: onDisk(), rows: rows(), changes: changes() }
      expect(before.files.some((line) => line.includes('manifest.jsonl'))).toBe(true)

      for (const row of getCaseInventory(caseId).rows) await readStoredImage(caseId, row.id)

      expect({ files: onDisk(), rows: rows(), changes: changes() }).toEqual(before)
      expect(await verifyExhibit(caseId, exhibit.id)).toMatchObject({ status: 'verified' })
    })

    it('names TIFF, in both byte orders, as a format it cannot display', async () => {
      for (const [name, bytes] of FORMATS.slice(5)) {
        expect(await readStoredImage(caseId, (await commit(name, bytes)).id)).toEqual({
          status: 'refused',
          refusal: { reason: 'unsupported-format', format: 'TIFF' }
        })
      }
    })

    it('refuses bytes that are no image, an SVG or an empty file put in the place of one included', async () => {
      const refusal = { status: 'refused', refusal: { reason: 'not-an-image' } }
      const exhibit = await commit('pixel.png', PNG)
      for (const bytes of [SVG, Buffer.alloc(0), PNG.subarray(0, 7)]) {
        writeFileSync(stored(exhibit), bytes)
        expect(detectExhibitKind(bytes)).toBe('attachment')
        expect(await readStoredImage(caseId, exhibit.id)).toEqual(refusal)
      }
    })

    it('refuses an unknown id and a row of another Case', async () => {
      const exhibit = await commit('pixel.png', PNG)
      const other = createCase({ name: 'Other' }).id
      const refusal = { status: 'refused', refusal: { reason: 'not-found' } }
      expect(await readStoredImage(caseId, 'nope')).toEqual(refusal)
      expect(await readStoredImage(other, exhibit.id)).toEqual(refusal)
    })

    it('names the path of a missing file, and says when the row has none', async () => {
      const exhibit = await commit('pixel.png', PNG)
      unlinkSync(stored(exhibit))
      expect(await readStoredImage(caseId, exhibit.id)).toEqual({
        status: 'refused',
        refusal: { reason: 'missing', path: exhibit.path }
      })
      getDb().prepare('UPDATE exhibits SET path = NULL WHERE id = ?').run(exhibit.id)
      expect(await readStoredImage(caseId, exhibit.id)).toEqual({
        status: 'refused',
        refusal: { reason: 'missing', path: null }
      })
    })

    it.skipIf(process.platform === 'win32' || process.getuid?.() === 0)(
      'throws on a file it cannot read',
      async () => {
        const exhibit = await commit('pixel.png', PNG)
        chmodSync(stored(exhibit), 0o000)
        await expect(readStoredImage(caseId, exhibit.id)).rejects.toThrow('EACCES')
      }
    )

    it('reads a file of the limit and refuses one a byte over it', async () => {
      const exhibit = await commit('pixel.png', PNG)
      const read = (limit: number) =>
        readStoredImage(caseId, exhibit.id, defaultCaptureStore, limit)
      expect(await read(PNG.length)).toEqual(dataUrl('png', PNG))
      expect(await read(PNG.length - 1)).toEqual({
        status: 'refused',
        refusal: { reason: 'too-large', size: PNG.length, limit: PNG.length - 1 }
      })
      expect(MAX_VIEWED_IMAGE_BYTES).toBe(104_857_600)
    })

    it('throws on a file that changed length after it was measured', async () => {
      const exhibit = await commit('pixel.png', PNG)
      try {
        for (const size of [PNG.length - 10, PNG.length + 10]) {
          reported.size = size
          await expect(readStoredImage(caseId, exhibit.id)).rejects.toThrow('changed while')
        }
      } finally {
        reported.size = null
      }
    })

    // A row's path can come from an imported archive.
    it('reads no file outside the storage root, by `..` or by a symbolic link', async () => {
      const exhibit = await commit('pixel.png', PNG)
      const setPath = (path: string) =>
        getDb().prepare('UPDATE exhibits SET path = ? WHERE id = ?').run(path, exhibit.id)
      writeFileSync(join(tempDir, 'outside.png'), PNG)

      setPath(`${caseId}/../../outside.png`)
      await expect(readStoredImage(caseId, exhibit.id)).rejects.toThrow('outside the storage root')

      symlinkSync(join(tempDir, 'outside.png'), join(storageRoot, caseId, 'link.png'))
      setPath(`${caseId}/link.png`)
      await expect(readStoredImage(caseId, exhibit.id)).rejects.toThrow('outside the storage root')

      // The shape an old import left behind (#1610): the Case's own directory.
      setPath(caseId)
      await expect(readStoredImage(caseId, exhibit.id)).rejects.toThrow('is not a file')
    })
  })
})
