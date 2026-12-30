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
import {
  createPdfReader,
  type PdfHistoryReader,
  type PdfReader,
  type PdfReaderProcess
} from '@main/services/pdfReader/processClient'
import {
  MAX_VIEWED_PDF_BYTES,
  readStoredPdf,
  readStoredPdfFiles,
  readStoredPdfVersions
} from '@main/services/pdfReader/storedPdf'
import { fakePdfFork } from '../../../helpers/inProcessPdfReader'
import { makePdf, sha256, textPage } from '../../../helpers/makePdf'

const PDF = makePdf({ pages: [textPage('First')], info: '/Title (Ledger)' })

describe('readStoredPdf (#1190)', () => {
  let tempDir: string
  let storageRoot: string
  let caseId: string
  let reader: PdfReaderProcess

  async function pool(name: string, bytes: Buffer): Promise<string> {
    const source = join(tempDir, name)
    writeFileSync(source, bytes)
    const [row] = await uploadToStaging(caseId, [source])
    return row.id
  }

  async function commit(): Promise<string> {
    const { outcomes } = await commitStagedFiles(caseId, [await pool('a.pdf', PDF)])
    const [outcome] = outcomes
    if (outcome.status !== 'committed') throw new Error(`not committed: ${outcome.status}`)
    return outcome.exhibitId
  }

  const stored = (path: string): string => join(storageRoot, path)

  beforeEach(async () => {
    tempDir = mkdtempSync(join(tmpdir(), 'birdbrain-stored-pdf-'))
    storageRoot = join(tempDir, 'captures')
    mkdirSync(storageRoot)
    initStorage(storageRoot)
    await initDatabase(':memory:')
    initSettings(tempDir)
    updateSettings({ operatorName: 'Test Operator' })
    resetInstallationId()
    initInstallationId(tempDir)
    caseId = createCase({ name: 'PDFs' }).id
    ensureCaseDir(caseId)
    initManifest(join(storageRoot, caseId))
    reader = createPdfReader({ entryPath: 'x', fork: fakePdfFork().fork })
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

  it('reads a pooled PDF and a committed one, and adds no file, row or Manifest Entry', async () => {
    const ids = [await commit(), await pool('b.pdf', PDF)]
    const changes = () => getDb().prepare('SELECT total_changes() AS n').get()
    const before = { files: onDisk(), changes: changes() }
    expect(before.files.some((line) => line.includes('manifest.jsonl'))).toBe(true)

    for (const id of ids) {
      expect(await readStoredPdf(caseId, id, reader)).toMatchObject({
        status: 'read',
        pages: ['First'],
        metadata: { info: [{ name: 'Title', value: 'Ledger' }] }
      })
      expect(await readStoredPdfVersions(caseId, id, reader)).toMatchObject({
        status: 'read',
        found: 0
      })
      expect(await readStoredPdfFiles(caseId, id, reader)).toMatchObject({
        status: 'read',
        files: []
      })
    }
    expect({ files: onDisk(), changes: changes() }).toEqual(before)
  })

  it('asks for the recorded hash and the 100 MB limit', async () => {
    const id = await commit()
    const read = vi.fn<PdfReader['read']>(async () => ({ status: 'crashed' }))
    expect(await readStoredPdf(caseId, id, { read })).toEqual({ status: 'crashed' })
    expect(read).toHaveBeenCalledExactlyOnceWith({
      absolutePath: expect.stringMatching(/\.pdf$/),
      contentHash: sha256(PDF),
      maxFileBytes: MAX_VIEWED_PDF_BYTES
    })
    expect(MAX_VIEWED_PDF_BYTES).toBe(104_857_600)
  })

  it('asks for the versions and the files with the same hash and limit (#1191)', async () => {
    const id = await commit()
    const readVersions = vi.fn<PdfHistoryReader['readVersions']>(async () => ({
      status: 'crashed'
    }))
    const readFiles = vi.fn<PdfHistoryReader['readFiles']>(async () => ({ status: 'crashed' }))
    const history = { readVersions, readFiles }
    expect(await readStoredPdfVersions(caseId, id, history)).toEqual({ status: 'crashed' })
    expect(await readStoredPdfFiles(caseId, id, history)).toEqual({ status: 'crashed' })
    for (const read of [readVersions, readFiles]) {
      expect(read).toHaveBeenCalledExactlyOnceWith({
        absolutePath: expect.stringMatching(/\.pdf$/),
        contentHash: sha256(PDF),
        maxFileBytes: MAX_VIEWED_PDF_BYTES
      })
    }
    const other = createCase({ name: 'Other' }).id
    expect(await readStoredPdfVersions(other, id, history)).toEqual({ status: 'not-found' })
    expect(await readStoredPdfFiles(other, id, history)).toEqual({ status: 'not-found' })
  })

  it('says a file changed since its upload', async () => {
    const id = await pool('a.pdf', PDF)
    writeFileSync(stored(getStagingFile(id)!.path), makePdf({ pages: [textPage('Other')] }))
    expect(await readStoredPdf(caseId, id, reader)).toEqual({ status: 'changed' })
  })

  it('refuses an unknown id and a row of another Case', async () => {
    const id = await commit()
    const other = createCase({ name: 'Other' }).id
    expect(await readStoredPdf(caseId, 'nope', reader)).toEqual({ status: 'not-found' })
    expect(await readStoredPdf(other, id, reader)).toEqual({ status: 'not-found' })
  })

  it('names the path of a missing file, gone before the read or during it', async () => {
    const id = await commit()
    const { path } = getExhibit(id)!
    const gone: PdfReader = {
      read: async () => {
        throw Object.assign(new Error('gone'), { code: 'ENOENT' })
      }
    }
    expect(await readStoredPdf(caseId, id, gone)).toEqual({ status: 'missing', path })
    unlinkSync(stored(path!))
    expect(await readStoredPdf(caseId, id, reader)).toEqual({ status: 'missing', path })
    getDb().prepare('UPDATE exhibits SET path = NULL WHERE id = ?').run(id)
    expect(await readStoredPdf(caseId, id, reader)).toEqual({ status: 'missing', path: null })
  })

  // A row's path can come from an imported archive.
  it('reads no file outside the storage root', async () => {
    const id = await commit()
    writeFileSync(join(tempDir, 'outside.pdf'), PDF)
    symlinkSync(join(tempDir, 'outside.pdf'), join(storageRoot, caseId, 'link.pdf'))
    for (const path of [`${caseId}/../../outside.pdf`, `${caseId}/link.pdf`]) {
      getDb().prepare('UPDATE exhibits SET path = ? WHERE id = ?').run(path, id)
      await expect(readStoredPdf(caseId, id, reader)).rejects.toThrow('outside the storage root')
    }
  })
})
