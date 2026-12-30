import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { createHash } from 'crypto'
import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync
} from 'fs'
import { open } from 'fs/promises'
import { join } from 'path'
import { tmpdir } from 'os'
import { ensureCaseDir, initStorage } from '@main/services/storage'
import { closeDatabase, getDb, initDatabase } from '@main/services/db/core'
import { createCase } from '@main/services/db/caseRepo'
import { getExhibit, listExhibits } from '@main/services/db/exhibitRepo'
import { exportCaseArchive, importCaseArchive } from '@main/services/caseArchive'
import { initInstallationId, resetInstallationId } from '@main/services/installationId'
import { verifyManifestChain } from '@main/services/manifest'
import { initSettings, updateSettings } from '@main/services/settings'
import { signEntryHash } from '@main/services/signingKey'
import { commitStagedFiles, uploadToStaging } from '@main/services/staging'
import type { ExactRead, ReportFileHandle } from '@main/services/reportFile'
import { readCommittedReport } from '@main/services/toolReportReading'
import { MANIFEST_FILENAME, MANIFEST_SCHEMA_VERSION } from '@shared/constants'
import type { Exhibit } from '@shared/types'
import { canonicalStringify } from '@shared/verify'
import { MAX_REPORT_BYTES } from '../../../src/packages/tool-report/index'

// The read of a committed tool report (#2299): which bytes a committed attachment hands to the
// report reader. Every Exhibit here goes through the real upload and commit.

const FIXTURES = join(__dirname, '../../../src/packages/tool-report/tests/fixtures')
const fixture = (name: string): Buffer => readFileSync(join(FIXTURES, name))
const MAIGRET = fixture('maigret-0.6.7-ndjson.json')
const SHERLOCK = fixture('sherlock-0.16.2.csv')

const sha256 = (bytes: Uint8Array): string => createHash('sha256').update(bytes).digest('hex')
const refused = (reason: string) => ({ status: 'refused', reason })

describe('committed read of a tool report (#2299)', () => {
  let tempDir: string
  let storageRoot: string
  let uploads: string
  let caseId: string

  async function commit(name: string, bytes: Buffer, intoCase = caseId): Promise<Exhibit> {
    const source = join(uploads, name)
    writeFileSync(source, bytes)
    const [staged] = await uploadToStaging(intoCase, [source])
    const { outcomes } = await commitStagedFiles(intoCase, [staged.id])
    if (outcomes[0].status !== 'committed') throw new Error('commit failed')
    return getExhibit(outcomes[0].exhibitId)!
  }

  const storedPath = (exhibit: Exhibit): string => join(storageRoot, exhibit.path!)
  const manifestPath = (id = caseId): string => join(storageRoot, id, MANIFEST_FILENAME)
  const setColumn = (exhibit: Exhibit, column: string, value: unknown) =>
    getDb().prepare(`UPDATE exhibits SET ${column} = ? WHERE id = ?`).run(value, exhibit.id)

  // Counts what the real bounded read does through the real file system.
  function countingOpen(statSize?: number) {
    const counts = { opens: 0, reads: 0, bytesRead: 0, closes: 0 }
    const openReportFile = async (path: string): Promise<ReportFileHandle> => {
      counts.opens += 1
      const handle = await open(path, 'r')
      return {
        stat: async () => (statSize === undefined ? handle.stat() : { size: statSize }),
        read: async (buffer, offset, length, position) => {
          counts.reads += 1
          const result = await handle.read(buffer, offset, length, position)
          counts.bytesRead += result.bytesRead
          return result
        },
        close: () => {
          counts.closes += 1
          return handle.close()
        }
      }
    }
    return { counts, openReportFile }
  }

  // Appends one well-signed line of a schema this build does not know.
  function appendNewerLine(): void {
    const lines = readFileSync(manifestPath(), 'utf-8').trim().split('\n')
    const full = {
      type: 'exhibit-review',
      caseId,
      timestamp: '2026-12-30T12:00:00.000Z',
      operatorId: 'op-1',
      operatorName: 'Test Operator',
      toolVersion: '99.0.0',
      schemaVersion: MANIFEST_SCHEMA_VERSION + 1,
      index: lines.length,
      prevHash: (JSON.parse(lines.at(-1)!) as { entryHash: string }).entryHash
    }
    const entryHash = sha256(Buffer.from(canonicalStringify(full)))
    lines.push(JSON.stringify({ ...full, entryHash, signature: signEntryHash(entryHash) }))
    writeFileSync(manifestPath(), lines.join('\n') + '\n')
  }

  beforeEach(async () => {
    tempDir = mkdtempSync(join(tmpdir(), 'birdbrain-committed-read-'))
    storageRoot = join(tempDir, 'captures')
    uploads = join(tempDir, 'uploads')
    mkdirSync(uploads)
    initStorage(storageRoot)
    initSettings(tempDir)
    updateSettings({ operatorName: 'Test Operator' })
    resetInstallationId()
    initInstallationId(tempDir)
    await initDatabase(':memory:')
    caseId = createCase({ name: 'Committed' }).id
    ensureCaseDir(caseId)
  })

  afterEach(() => {
    closeDatabase()
    resetInstallationId()
    rmSync(tempDir, { recursive: true, force: true })
  })

  // Known-answer test: the pinned digest is the one the package pins for the bytes Maigret wrote.
  it('returns the bytes of an unchanged report, read once, with the pinned SHA-256', async () => {
    const exhibit = await commit('report.json', MAIGRET)
    const { counts, openReportFile } = countingOpen()

    const read = await readCommittedReport(caseId, exhibit.id, { openReportFile })

    if (read.status !== 'read') throw new Error(`expected bytes, got ${JSON.stringify(read)}`)
    expect(sha256(read.bytes)).toBe(
      '08ab025ea4ab40308f512d7717c2fdb7ab67ee34d7ec0aa8ab633ab3aec3f1a7'
    )
    expect(counts).toMatchObject({ opens: 1, bytesRead: MAIGRET.length, closes: 1 })
  })

  it('asks for the signed size once, and returns the very buffer it hashed', async () => {
    const exhibit = await commit('report.json', MAIGRET)
    // What is on disk no longer matters once the one read has answered.
    writeFileSync(storedPath(exhibit), SHERLOCK)
    const readExact = vi.fn<ExactRead>(async () => ({ status: 'read', bytes: MAIGRET }))

    const read = await readCommittedReport(caseId, exhibit.id, { readExact })

    expect(readExact.mock.calls).toEqual([[storedPath(exhibit), MAIGRET.length]])
    if (read.status !== 'read') throw new Error(`expected bytes, got ${JSON.stringify(read)}`)
    expect(read.bytes).toBe(MAIGRET)
  })

  it('refuses an unknown id, a pooled id and an id of another Case as not_found', async () => {
    const other = createCase({ name: 'Other' }).id
    ensureCaseDir(other)
    const foreign = await commit('foreign.csv', SHERLOCK, other)
    const source = join(uploads, 'pooled.csv')
    writeFileSync(source, SHERLOCK)
    const [pooled] = await uploadToStaging(caseId, [source])

    for (const id of ['nope', foreign.id, pooled.id]) {
      expect(await readCommittedReport(caseId, id)).toEqual(refused('not_found'))
    }
  })

  describe('the stored file', () => {
    it('refuses one changed byte, with no bytes returned', async () => {
      const exhibit = await commit('report.json', MAIGRET)
      const edited = Buffer.from(MAIGRET)
      edited[10] ^= 0x01
      writeFileSync(storedPath(exhibit), edited)

      expect(await readCommittedReport(caseId, exhibit.id)).toEqual(refused('changed'))
    })

    it.each([
      ['longer', Buffer.concat([SHERLOCK, Buffer.from('\n')])],
      ['shorter', SHERLOCK.subarray(0, -1)]
    ])('refuses a %s file than the signed one with zero byte reads', async (_, bytes) => {
      const exhibit = await commit('report.csv', SHERLOCK)
      writeFileSync(storedPath(exhibit), bytes)
      const { counts, openReportFile } = countingOpen()

      expect(await readCommittedReport(caseId, exhibit.id, { openReportFile })).toEqual(
        refused('changed')
      )
      expect(counts).toEqual({ opens: 1, reads: 0, bytesRead: 0, closes: 1 })
    })

    it('refuses a file that grows after its size check, one byte past the signed size', async () => {
      const exhibit = await commit('report.csv', SHERLOCK)
      writeFileSync(storedPath(exhibit), Buffer.concat([SHERLOCK, SHERLOCK]))
      const { counts, openReportFile } = countingOpen(SHERLOCK.length)

      expect(await readCommittedReport(caseId, exhibit.id, { openReportFile })).toEqual(
        refused('changed')
      )
      expect(counts).toMatchObject({ opens: 1, bytesRead: SHERLOCK.length + 1, closes: 1 })
    })

    it('refuses a file that shrinks after its size check', async () => {
      const exhibit = await commit('report.csv', SHERLOCK)
      writeFileSync(storedPath(exhibit), SHERLOCK.subarray(0, 40))
      const { openReportFile } = countingOpen(SHERLOCK.length)

      expect(await readCommittedReport(caseId, exhibit.id, { openReportFile })).toEqual(
        refused('changed')
      )
    })

    it('refuses a deleted file, and a row that records no path, as missing', async () => {
      const gone = await commit('gone.csv', SHERLOCK)
      unlinkSync(storedPath(gone))
      expect(await readCommittedReport(caseId, gone.id)).toEqual(refused('missing'))

      const pathless = await commit('pathless.json', MAIGRET)
      setColumn(pathless, 'path', null)
      expect(await readCommittedReport(caseId, pathless.id)).toEqual(refused('missing'))
    })

    it('refuses a file deleted between its lookup and its open as missing', async () => {
      const exhibit = await commit('report.csv', SHERLOCK)
      const openReportFile = async (path: string): Promise<ReportFileHandle> => {
        unlinkSync(path)
        return open(path, 'r')
      }

      expect(await readCommittedReport(caseId, exhibit.id, { openReportFile })).toEqual(
        refused('missing')
      )
    })

    // The signed bytes themselves, so only the place decides.
    it('fails on a path that leaves the storage root, and opens nothing', async () => {
      const exhibit = await commit('report.csv', SHERLOCK)
      const outside = join(tempDir, 'outside.csv')
      writeFileSync(outside, SHERLOCK)
      const { counts, openReportFile } = countingOpen()

      setColumn(exhibit, 'path', '../outside.csv')
      await expect(readCommittedReport(caseId, exhibit.id, { openReportFile })).rejects.toThrow(
        'is outside the storage root'
      )
      unlinkSync(storedPath(exhibit))
      symlinkSync(outside, storedPath(exhibit))
      setColumn(exhibit, 'path', exhibit.path)
      await expect(readCommittedReport(caseId, exhibit.id, { openReportFile })).rejects.toThrow(
        'is outside the storage root'
      )
      expect(counts.opens).toBe(0)
    })

    it('throws an error from opening the file that is not a missing file', async () => {
      const exhibit = await commit('report.csv', SHERLOCK)
      const denied = Object.assign(new Error('permission denied'), { code: 'EACCES' })

      await expect(
        readCommittedReport(caseId, exhibit.id, {
          openReportFile: async () => Promise.reject(denied)
        })
      ).rejects.toBe(denied)
    })
  })

  describe('the signed entry', () => {
    // The Database screen edits rows, so a row that agrees with the changed bytes proves nothing.
    it('refuses changed bytes whose row was edited to match them', async () => {
      const exhibit = await commit('report.csv', SHERLOCK)
      writeFileSync(storedPath(exhibit), MAIGRET)
      setColumn(exhibit, 'size_bytes', MAIGRET.length)
      expect(await readCommittedReport(caseId, exhibit.id)).toEqual(refused('changed'))

      setColumn(exhibit, 'content_hash', sha256(MAIGRET))
      expect(await readCommittedReport(caseId, exhibit.id)).toEqual(refused('unverified'))
    })

    it('reads a file whose row records another size', async () => {
      const exhibit = await commit('report.csv', SHERLOCK)
      setColumn(exhibit, 'size_bytes', MAX_REPORT_BYTES + 1)

      expect(await readCommittedReport(caseId, exhibit.id)).toMatchObject({ status: 'read' })
    })

    it('opens no file for a row that no entry, or another entry, stands behind', async () => {
      const exhibit = await commit('report.csv', SHERLOCK)
      // The same bytes, so only the entry's id tells the two apart.
      const twin = await commit('twin.csv', SHERLOCK)
      const { counts, openReportFile } = countingOpen()

      for (const seq of [null, 99, twin.manifestSeq]) {
        setColumn(exhibit, 'manifest_seq', seq)
        expect(await readCommittedReport(caseId, exhibit.id, { openReportFile })).toEqual(
          refused('unverified')
        )
      }
      expect(counts.opens).toBe(0)
    })

    it('refuses a report on a broken chain as unverified, and one on a newer chain as unsupported', async () => {
      const exhibit = await commit('report.csv', SHERLOCK)
      const intact = readFileSync(manifestPath(), 'utf-8')
      const { counts, openReportFile } = countingOpen()
      const read = () => readCommittedReport(caseId, exhibit.id, { openReportFile })

      writeFileSync(manifestPath(), intact.replace('report.csv', 'edited.csv'))
      expect(await read()).toEqual(refused('unverified'))

      writeFileSync(manifestPath(), intact)
      appendNewerLine()
      expect(await read()).toEqual(refused('unsupported'))
      expect(counts.opens).toBe(0)
    })

    it('refuses a signed size over the limit and opens no file', async () => {
      const exhibit = await commit('over.bin', Buffer.alloc(33_554_433, 0x61))
      setColumn(exhibit, 'size_bytes', 10)
      const { counts, openReportFile } = countingOpen()

      const read = await readCommittedReport(caseId, exhibit.id, { openReportFile })

      // First, so that a file read after all does not print its 32 MB as a difference.
      expect(counts.opens).toBe(0)
      expect(read).toEqual({
        status: 'report',
        report: {
          ok: false,
          refusal: {
            kind: 'size-limit',
            message: 'The file is over the 33554432 bytes a tool report may be.'
          }
        }
      })
    })

    it('reads a signed size of exactly the limit', async () => {
      const exhibit = await commit('exact.bin', Buffer.alloc(33_554_432, 0x61))

      const read = await readCommittedReport(caseId, exhibit.id)

      if (read.status !== 'read') throw new Error(`expected bytes, got ${JSON.stringify(read)}`)
      expect(read.bytes.length).toBe(33_554_432)
    })

    // The source Case is still here, so the import gives its Exhibit a new id, and only the id
    // map the `import` entry anchors ties that row to the entry.
    it('reads a report whose id a Case Archive import changed', async () => {
      const source = await commit('report.json', MAIGRET)
      const archive = join(tempDir, 'case.birdbrain')
      await exportCaseArchive(caseId, archive)
      const { newCaseId } = await importCaseArchive(archive)
      const [imported] = listExhibits(newCaseId)
      expect(imported.id).not.toBe(source.id)

      const read = await readCommittedReport(newCaseId, imported.id)

      if (read.status !== 'read') throw new Error(`expected bytes, got ${JSON.stringify(read)}`)
      expect(read.bytes.equals(MAIGRET)).toBe(true)
      expect(await readCommittedReport(newCaseId, source.id)).toEqual(refused('not_found'))
    })
  })

  it('changes no file, table or Manifest byte, and needs no Operator name', async () => {
    const exhibit = await commit('report.json', MAIGRET)
    updateSettings({ operatorName: '' })
    const state = () => {
      const db = getDb()
      const tables = db
        .prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name")
        .all() as { name: string }[]
      return {
        tables: tables.map(({ name }) => [name, db.prepare(`SELECT * FROM "${name}"`).all()]),
        files: readdirSync(storageRoot, { recursive: true, withFileTypes: true })
          .filter((entry) => entry.isFile())
          .map((entry) => join(entry.parentPath, entry.name))
          .sort()
          .map((path) => [path, sha256(readFileSync(path))])
      }
    }
    const before = state()

    expect(await readCommittedReport(caseId, exhibit.id)).toMatchObject({ status: 'read' })

    expect(state()).toEqual(before)
    expect(verifyManifestChain(join(storageRoot, caseId)).valid).toBe(true)
  })
})
