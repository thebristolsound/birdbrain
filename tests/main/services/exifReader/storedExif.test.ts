import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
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
import { tmpdir } from 'os'
import { join } from 'path'
import { ensureCaseDir, initStorage } from '@main/services/storage'
import { closeDatabase, getDb, initDatabase } from '@main/services/db/core'
import { createCase } from '@main/services/db/caseRepo'
import { getExhibit } from '@main/services/db/exhibitRepo'
import { getStagingFile } from '@main/services/db/stagingRepo'
import { commitStagedFiles, uploadToStaging } from '@main/services/staging'
import { initManifest } from '@main/services/manifest'
import { initInstallationId, resetInstallationId } from '@main/services/installationId'
import { initSettings, updateSettings } from '@main/services/settings'
import { createExifReader, type ExifReader } from '@main/services/exifReader/processClient'
import { MAX_EXIF_IMAGE_BYTES, readStoredExif } from '@main/services/exifReader/storedExif'
import { fakeExifFork } from '../../../helpers/inProcessExifReader'
import { jpegWith, makeExif, PHOTO } from '../../../helpers/makeExif'
import { sha256 } from '../../../helpers/makePdf'

const IMAGE = jpegWith(makeExif(PHOTO))

describe('readStoredExif (#47)', () => {
  let tempDir: string
  let storageRoot: string
  let caseId: string
  let reader: ExifReader

  async function pool(name: string, bytes: Buffer): Promise<string> {
    const source = join(tempDir, name)
    writeFileSync(source, bytes)
    const [row] = await uploadToStaging(caseId, [source])
    return row.id
  }

  async function commit(): Promise<string> {
    const { outcomes } = await commitStagedFiles(caseId, [await pool('a.jpg', IMAGE)])
    const [outcome] = outcomes
    if (outcome.status !== 'committed') throw new Error(`not committed: ${outcome.status}`)
    return outcome.exhibitId
  }

  const stored = (path: string): string => join(storageRoot, path)

  beforeEach(async () => {
    tempDir = mkdtempSync(join(tmpdir(), 'birdbrain-stored-exif-'))
    storageRoot = join(tempDir, 'captures')
    mkdirSync(storageRoot)
    initStorage(storageRoot)
    await initDatabase(':memory:')
    initSettings(tempDir)
    updateSettings({ operatorName: 'Test Operator' })
    resetInstallationId()
    initInstallationId(tempDir)
    caseId = createCase({ name: 'Images' }).id
    ensureCaseDir(caseId)
    initManifest(join(storageRoot, caseId))
    reader = createExifReader({ entryPath: 'x', fork: fakeExifFork().fork })
  })

  afterEach(() => {
    closeDatabase()
    resetInstallationId()
    rmSync(tempDir, { recursive: true, force: true })
  })

  // Every file under the storage root with its bytes' digest and its modified time.
  function onDisk(dir = storageRoot): string[] {
    return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
      const path = join(dir, entry.name)
      if (entry.isDirectory()) return onDisk(path)
      return [`${path} ${sha256(readFileSync(path))} ${statSync(path).mtimeMs}`]
    })
  }

  it('reads a pooled image and a committed one, and adds no file, row or Manifest Entry', async () => {
    const ids = [await commit(), await pool('b.jpg', IMAGE)]
    const changes = () => getDb().prepare('SELECT total_changes() AS n').get()
    const before = { files: onDisk(), changes: changes() }
    expect(before.files.some((line) => line.includes('manifest.jsonl'))).toBe(true)

    for (const id of ids) {
      expect(await readStoredExif(caseId, id, reader)).toMatchObject({
        status: 'read',
        make: 'Acme',
        taken: { text: '2024:05:01 10:20:30', standard: true, offset: { text: '+02:00' } }
      })
    }
    expect({ files: onDisk(), changes: changes() }).toEqual(before)
  })

  it('asks for the recorded hash and the 100 MB limit', async () => {
    const id = await commit()
    const read = vi.fn<ExifReader['read']>(async () => ({ status: 'crashed' }))
    expect(await readStoredExif(caseId, id, { read })).toEqual({ status: 'crashed' })
    expect(read).toHaveBeenCalledExactlyOnceWith({
      absolutePath: expect.stringMatching(/\.jpg$/),
      contentHash: sha256(IMAGE),
      maxFileBytes: MAX_EXIF_IMAGE_BYTES
    })
    expect(MAX_EXIF_IMAGE_BYTES).toBe(104_857_600)
  })

  it('says a file changed since its upload', async () => {
    const id = await pool('a.jpg', IMAGE)
    writeFileSync(stored(getStagingFile(id)!.path), jpegWith(null))
    expect(await readStoredExif(caseId, id, reader)).toEqual({ status: 'changed' })
  })

  it('refuses an unknown id and a row of another Case', async () => {
    const id = await commit()
    const other = createCase({ name: 'Other' }).id
    expect(await readStoredExif(caseId, 'nope', reader)).toEqual({ status: 'not-found' })
    expect(await readStoredExif(other, id, reader)).toEqual({ status: 'not-found' })
  })

  it('names the path of a missing file, gone before the read or during it', async () => {
    const id = await commit()
    const { path } = getExhibit(id)!
    const gone: ExifReader = {
      read: async () => {
        throw Object.assign(new Error('gone'), { code: 'ENOENT' })
      }
    }
    expect(await readStoredExif(caseId, id, gone)).toEqual({ status: 'missing', path })
    unlinkSync(stored(path!))
    expect(await readStoredExif(caseId, id, reader)).toEqual({ status: 'missing', path })
    getDb().prepare('UPDATE exhibits SET path = NULL WHERE id = ?').run(id)
    expect(await readStoredExif(caseId, id, reader)).toEqual({ status: 'missing', path: null })
  })

  // A row's path can come from an imported archive.
  it('reads no file outside the storage root', async () => {
    const id = await commit()
    writeFileSync(join(tempDir, 'outside.jpg'), IMAGE)
    symlinkSync(join(tempDir, 'outside.jpg'), join(storageRoot, caseId, 'link.jpg'))
    for (const path of [`${caseId}/../../outside.jpg`, `${caseId}/link.jpg`]) {
      getDb().prepare('UPDATE exhibits SET path = ? WHERE id = ?').run(path, id)
      await expect(readStoredExif(caseId, id, reader)).rejects.toThrow('outside the storage root')
    }
  })
})
